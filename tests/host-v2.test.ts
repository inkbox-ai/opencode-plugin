import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@opencode/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configuredPackages, installWrapper, wrapperSource } from "../src/cli/wrappers.js";
import { resolveConfig } from "../src/config.js";
import * as backgroundModule from "../src/gateway/background.js";
import { classifyModelFailure } from "../src/gateway/model-failure.js";
import { createStateStore } from "../src/gateway/state.js";
import { registerGatewayOwner } from "../src/host/gateway-owner.js";
import { bindHostState } from "../src/host/state.js";
import * as hostModule from "../src/host/v2-client.js";
import { createV2Host } from "../src/host/v2-client.js";
import type { V2Client } from "../src/host/v2-connection.js";
import * as connection from "../src/host/v2-connection.js";
import { normalizeHistory, projectHistory, readHistory } from "../src/host/v2-history.js";
import { configurationKey } from "../src/host/v2-rpc.js";
import { RemoteTools } from "../src/remote-tools.js";
import plugin from "../src/v2.js";

const dirs: string[] = [];
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), "inkbox-host-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("V2 history", () => {
  it("returns JSON-safe remote results without optional titles or attachment names", async () => {
    vi.stubEnv("INKBOX_OPENCODE_HOME", temporary());
    const result = {
      output: "Remote result",
      metadata: { inkboxRemote: { content: [], structuredContent: { accepted: true } } },
      attachments: [{ url: "https://example.test/file", mime: "text/plain" }],
    };
    vi.spyOn(RemoteTools.prototype, "wrap").mockReturnValue({
      remote_fixture: { description: "Synthetic tool", args: {}, execute: async () => result },
    } as any);
    let tool: any;
    try {
      await plugin.setup({
        options: {},
        location: { directory: "/fixture" },
        storage: { get: async () => undefined, set: async () => {} },
        tool: {
          transform: async (register: any) =>
            register({
              add: (value: any) => {
                tool = value;
              },
            }),
          list: async () => [],
          hook: async () => {},
        },
        session: {
          get: async () => ({ location: { directory: "/fixture" } }),
          hook: async () => {},
        },
        rpc: { register: async () => {} },
      } as any);
      const output = await tool.execute({}, { signal: new AbortController().signal });
      expect(output.metadata.inkboxRemote).toEqual(result.metadata.inkboxRemote);
      expect(JSON.parse(JSON.stringify(output))).toStrictEqual(output);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
  it("returns JSON-safe hello output before the first gateway startup", async () => {
    vi.stubEnv("INKBOX_OPENCODE_HOME", temporary());
    let methods: any;
    try {
      await plugin.setup({
        options: {},
        location: { directory: "/fixture" },
        storage: { get: async () => undefined, set: async () => {} },
        tool: { transform: async () => {}, list: async () => [], hook: async () => {} },
        session: { hook: async () => {} },
        rpc: {
          register: async (_contract: unknown, handlers: unknown) => {
            methods = handlers;
          },
        },
      } as any);
      const result = await methods.hello();
      expect(result).not.toHaveProperty("stateProbe");
      expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("preserves completed tool text for delivery detection", () => {
    const messages = normalizeHistory(
      [
        {
          id: "msg_answer",
          type: "assistant",
          time: { created: 2 },
          content: [
            {
              type: "tool",
              id: "call_send",
              name: "inkbox_send_email",
              state: {
                status: "completed",
                input: {},
                content: [{ type: "text", text: "Sent email id=sent" }],
              },
            },
          ],
        },
      ] as any,
      "ses_test",
    );
    expect(messages[0].parts[0].state.output).toBe("Sent email id=sent");
  });
  const user = (id: string) => ({ id, type: "user", text: id, time: { created: 1 } });
  const assistant = (id: string, finish: string) => ({
    id,
    type: "assistant",
    finish,
    content: [{ type: "text", text: id }],
    time: { created: 2 },
  });
  it("retains turn linkage through compaction and tool continuations", () => {
    const history = normalizeHistory(
      [
        user("msg_first"),
        assistant("msg_tool", "tool-calls"),
        { id: "msg_checkpoint", type: "compaction" },
        assistant("msg_answer", "stop"),
        user("msg_second"),
        assistant("msg_second_answer", "stop"),
      ] as any,
      "ses_test",
    );
    expect(history.filter((m) => m.info.role === "assistant").map((m) => m.info.parentID)).toEqual([
      "msg_first",
      "msg_first",
      "msg_second",
    ]);
  });
  it("does not assign ambiguous merged input to either source", () => {
    const history = normalizeHistory(
      [user("msg_first"), user("msg_second"), assistant("msg_answer", "stop")] as any,
      "ses_test",
    );
    expect(history.at(-1)?.info.parentID).toBeUndefined();
  });
  it.each(["synthetic", "shell", "skill", "compaction"])(
    "does not attribute a later %s run to an earlier input",
    (type) => {
      const projection = projectHistory(
        [
          user("msg_first"),
          assistant("msg_answer", "stop"),
          { id: "msg_notice", type },
          assistant("msg_background", "stop"),
        ] as any,
        "ses_test",
      );
      expect(projection.messages.at(-1)?.info.parentID).toBeUndefined();
      expect(projection.parentID).toBeUndefined();
    },
  );
  it("reports a failed merged run to its waiting inputs without assigning its output", () => {
    const history = normalizeHistory(
      [
        user("msg_first"),
        user("msg_second"),
        { id: "msg_idle", type: "idle", outcome: "failed" },
      ] as any,
      "ses_test",
    );
    expect(history.filter((m) => m.info.error).map((m) => m.info.parentID)).toEqual([
      "msg_first",
      "msg_second",
    ]);
  });
  it("keeps the run's provider error on the failed record so refusals still classify", () => {
    const refused = {
      ...assistant("msg_refused", "error"),
      error: { name: "APIError", data: { statusCode: 402, message: "Payment Required" } },
    };
    const history = normalizeHistory(
      [user("msg_first"), refused, { id: "msg_idle", type: "idle", outcome: "failed" }] as any,
      "ses_test",
    );
    const last = history.filter((m) => m.info.parentID === "msg_first").at(-1);
    expect(classifyModelFailure(last?.info.error)).toBe("model_quota_exceeded");
    const next = normalizeHistory(
      [
        user("msg_first"),
        refused,
        { id: "msg_idle", type: "idle", outcome: "failed" },
        user("msg_second"),
        { id: "msg_idle2", type: "idle", outcome: "failed" },
      ] as any,
      "ses_test",
    );
    expect(next.at(-1)?.info.error).toEqual({ message: "OpenCode session failed." });
  });
  it("keeps a failed compaction's provider error and reads V2 response bodies", () => {
    const history = normalizeHistory(
      [
        user("msg_first"),
        {
          id: "msg_compaction",
          type: "compaction",
          status: "failed",
          error: { type: "provider", message: "Payment Required", status: 402 },
        },
        { id: "msg_idle", type: "idle", outcome: "failed" },
      ] as any,
      "ses_test",
    );
    const last = history.filter((m) => m.info.parentID === "msg_first").at(-1);
    expect(classifyModelFailure(last?.info.error)).toBe("model_quota_exceeded");
    expect(
      classifyModelFailure({
        type: "provider",
        message: "Too Many Requests",
        status: 429,
        response: { body: '{"error":{"code":"insufficient_quota"}}' },
      }),
    ).toBe("model_quota_exceeded");
  });
  it("reads beyond the first history page without repeating order with a cursor", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: [user("msg_old")], cursor: { next: "page2" } })
      .mockResolvedValueOnce({ data: [assistant("msg_answer", "stop")], cursor: { next: "end" } })
      .mockResolvedValueOnce({ data: [], cursor: {} });
    expect(await readHistory({ message: { list } } as any, "ses_test")).toHaveLength(2);
    expect(list.mock.calls[1][0]).toEqual({ sessionID: "ses_test", limit: 200, cursor: "page2" });
  });
});

describe("host migration", () => {
  it("retains unfinished records when switching hosts", () => {
    const state = createStateStore(temporary());
    state.setSession("contact", "ses_old");
    state.saveTurn({ id: "turn", sessionID: "ses_old", state: "submitted" } as any);
    expect(() => bindHostState(state, 2, "new")).toThrow("another OpenCode host");
    expect(state.getSession("contact")).toBe("ses_old");
    expect(state.getTurn("turn")?.state).toBe("submitted");
  });
  it("archives completed session mappings on upgrade and downgrade", () => {
    const state = createStateStore(temporary());
    state.setSession("contact", "ses_old");
    bindHostState(state, 2, "new");
    expect(state.read().previousHostSessions).toEqual({ contact: "ses_old" });
    state.setSession("contact", "ses_new");
    bindHostState(state, 1);
    expect(state.getSession("contact")).toBeUndefined();
    expect(state.read().previousHostSessions).toEqual({ contact: "ses_new" });
  });
  it("allows finished captures and settled failures to move hosts", () => {
    const state = createStateStore(temporary());
    state.setSession("contact", "ses_old");
    state.saveTurn({
      id: "capture",
      sessionID: "ses_old",
      state: "completed",
      deliver: false,
    } as any);
    state.saveTurn({
      id: "failed",
      sessionID: "ses_old",
      state: "failed",
      executionFenced: true,
    } as any);
    bindHostState(state, 2, "new");
    expect(state.getTurn("capture")?.state).toBe("completed");
    expect(state.getTurn("failed")?.state).toBe("failed");
  });
  it("retains unconfirmed submissions even without a session mapping", () => {
    const state = createStateStore(temporary());
    state.saveTurn({
      id: "failed",
      sessionID: "ses_old",
      state: "failed",
      uncertainStage: "submission",
    } as any);
    expect(() => bindHostState(state, 2, "new")).toThrow("another OpenCode host");
  });
});

describe("wrapper upgrades", () => {
  it("migrates the generated wrapper in both directions", () => {
    const file = join(temporary(), "inkbox.ts");
    writeFileSync(file, wrapperSource(1));
    expect(installWrapper(file, 2)).toBe("updated");
    expect(readFileSync(file, "utf8")).toBe(wrapperSource(2));
    expect(installWrapper(file, 2)).toBe("unchanged");
    expect(installWrapper(file, 1)).toBe("updated");
    expect(readFileSync(file, "utf8")).toBe(wrapperSource(1));
  });
  it("preserves custom options rather than replacing the wrapper", () => {
    const file = join(temporary(), "inkbox.ts");
    const source = wrapperSource(1).replace("inkbox_place_call", "inkbox_credentials_get_secret");
    writeFileSync(file, source);
    expect(installWrapper(file, 2)).toBe("custom");
    expect(readFileSync(file, "utf8")).toBe(source);
  });
  it("does not rewrite custom comments or whitespace inside option values", () => {
    const file = join(temporary(), "inkbox.ts");
    for (const source of [
      `// Custom setup notes\n${wrapperSource(1)}`,
      wrapperSource(1).replace("inkbox_place_call", "inkbox_ place_call"),
    ]) {
      writeFileSync(file, source);
      expect(installWrapper(file, 2)).toBe("custom");
      expect(readFileSync(file, "utf8")).toBe(source);
    }
  });
  it("recognizes explicit package entries in JSONC without matching comments", () => {
    const dir = temporary();
    const file = join(dir, "opencode.jsonc");
    writeFileSync(file, '{ // @inkbox/opencode-plugin\n "plugins": [] }');
    expect(configuredPackages(dir)).toEqual([]);
    writeFileSync(
      file,
      '{ "plugins": [{ "package": "@inkbox/opencode-plugin/v2", "options": {} }], }',
    );
    expect(configuredPackages(dir)).toEqual([file]);
  });
});

describe("V2 cancellation", () => {
  it("cancels admitted input as well as active execution", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const interrupt = vi.fn().mockResolvedValue({ interrupted: false });
    const native = {
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
      shell: { list: vi.fn().mockResolvedValue({ data: [] }) },
      session: {
        get: vi.fn().mockResolvedValue({ location: { directory: "/fixture" } }),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        inbox: {
          list: vi
            .fn()
            .mockResolvedValueOnce([{ id: "msg_pending", payload: {} }])
            .mockResolvedValueOnce([{ id: "msg_pending", payload: {} }])
            .mockResolvedValue([]),
          cancel,
        },
        interrupt,
        wait: vi.fn().mockResolvedValue(undefined),
        active: vi.fn().mockResolvedValue({}),
      },
    } as unknown as V2Client;
    const host = createV2Host({ get: async () => native, invalidate() {} }, resolveConfig({}, {}));
    expect((await host.session.abort({ path: { id: "ses_test" } })).data).toBe(true);
    expect(cancel).toHaveBeenCalledWith({ sessionID: "ses_test", inboxID: "msg_pending" });
    expect(interrupt).toHaveBeenCalledWith({ sessionID: "ses_test", resume: false });
  });
  it("does not acknowledge stop while admitted input remains", async () => {
    const native = {
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
      shell: { list: vi.fn().mockResolvedValue({ data: [] }) },
      session: {
        get: vi.fn().mockResolvedValue({ location: { directory: "/fixture" } }),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        inbox: { list: vi.fn().mockResolvedValue([{ id: "msg_pending" }]), cancel: vi.fn() },
        interrupt: vi.fn(),
        wait: vi.fn(),
        active: vi.fn().mockResolvedValue({}),
      },
    } as unknown as V2Client;
    const host = createV2Host({ get: async () => native, invalidate() {} }, resolveConfig({}, {}));
    await expect(host.session.abort({ path: { id: "ses_test" } })).rejects.toThrow(
      "has not confirmed",
    );
  });
});

describe("gateway location ownership", () => {
  it("keeps one gateway and transfers ownership only after close", async () => {
    const closeFirst = vi.fn().mockResolvedValue(undefined);
    const closeSecond = vi.fn().mockResolvedValue(undefined);
    const first = { directory: "first", start: vi.fn().mockResolvedValue({ close: closeFirst }) };
    const second = {
      directory: "second",
      start: vi.fn().mockResolvedValue({ close: closeSecond }),
    };
    const report = vi.fn();
    const key = temporary();
    const disposeFirst = registerGatewayOwner(key, first, report);
    await vi.waitFor(() => expect(first.start).toHaveBeenCalledTimes(1));
    const disposeSecond = registerGatewayOwner(key, second, report);
    await disposeSecond();
    expect(closeFirst).not.toHaveBeenCalled();
    expect(second.start).not.toHaveBeenCalled();
    const disposeReplacement = registerGatewayOwner(key, second, report);
    await disposeFirst();
    expect(closeFirst).toHaveBeenCalledTimes(1);
    expect(second.start).toHaveBeenCalledTimes(1);
    await disposeReplacement();
    expect(closeSecond).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
  });
  it("waits for startup before disposing its handle", async () => {
    let started!: (handle: { close(): Promise<void> }) => void;
    const start = vi.fn(
      () =>
        new Promise<{ close(): Promise<void> }>((resolve) => {
          started = resolve;
        }),
    );
    const close = vi.fn().mockResolvedValue(undefined);
    const dispose = registerGatewayOwner(temporary(), { directory: "first", start }, vi.fn());
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const disposed = dispose();
    expect(close).not.toHaveBeenCalled();
    started({ close });
    await disposed;
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("V2 reconnection", () => {
  it("waits for location plugin registration before the read-only handshake", async () => {
    const config = resolveConfig({}, {});
    const hello = vi
      .fn()
      .mockRejectedValueOnce({ type: "rpc.unavailable" })
      .mockResolvedValue({ configuration: configurationKey(config), tools: ["fixture"] });
    const native = { rpc: () => ({ hello }) } as unknown as V2Client;
    const host = createV2Host({ get: async () => native, invalidate() {} }, config);
    expect((await host.tool.ids({ query: { directory: "/fixture" } })).data).toEqual(["fixture"]);
    expect(hello).toHaveBeenCalledTimes(2);
    expect(hello.mock.calls[0][1].signal).toBe(hello.mock.calls[1][1].signal);
  });

  it("does not retry a rejected readiness handshake", async () => {
    const hello = vi.fn().mockRejectedValue({ type: "permission.denied" });
    const native = { rpc: () => ({ hello }) } as unknown as V2Client;
    const host = createV2Host({ get: async () => native, invalidate() {} }, resolveConfig({}, {}));
    await expect(host.tool.ids({ query: { directory: "/fixture" } })).rejects.toMatchObject({
      type: "permission.denied",
    });
    expect(hello).toHaveBeenCalledTimes(1);
  });

  it("stops readiness polling when its deadline expires", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const hello = vi.fn().mockRejectedValue({ type: "rpc.unavailable" });
    const native = { rpc: () => ({ hello }) } as unknown as V2Client;
    const host = createV2Host({ get: async () => native, invalidate() {} }, resolveConfig({}, {}));
    try {
      const pending = host.tool.ids({ query: { directory: "/fixture" } });
      const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(hello).toHaveBeenCalled());
      controller.abort();
      await rejected;
      expect(timeout).toHaveBeenCalledWith(5000);
    } finally {
      timeout.mockRestore();
    }
  });

  it("refreshes the connection for a failed read", async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce({ reason: "Transport" })
      .mockResolvedValue({ id: "ses_test", location: { directory: "/fixture" } });
    const invalidate = vi.fn();
    const native = { session: { get } } as unknown as V2Client;
    const host = createV2Host({ get: async () => native, invalidate }, resolveConfig({}, {}));
    expect((await host.session.get({ path: { id: "ses_test" } })).data?.id).toBe("ses_test");
    expect(get).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
  it("does not retry an ambiguous prompt submission", async () => {
    const config = resolveConfig({}, {});
    const prompt = vi.fn().mockRejectedValue({ reason: "Transport" });
    const native = {
      rpc: () => ({
        hello: async () => ({ configuration: configurationKey(config) }),
        prepare: async () => ({ ready: true }),
      }),
      agent: { list: async () => ({ data: [{ id: "build", mode: "primary", hidden: false }] }) },
      session: { prompt, switchAgent: vi.fn() },
    } as unknown as V2Client;
    const host = createV2Host({ get: async () => native, invalidate() {} }, config);
    await expect(
      host.session.promptAsync({
        path: { id: "ses_test" },
        query: { directory: "/fixture" },
        body: { parts: [{ type: "text", text: "Synthetic question" }] },
      }),
    ).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(prompt).toHaveBeenCalledTimes(1);
  });
});

describe("V2 policy handshake", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function fixture(fresh = false) {
    let methods: any;
    vi.stubEnv("INKBOX_OPENCODE_HOME", temporary());
    const list = vi.fn().mockResolvedValue({ data: [{ type: "user", id: "msg_1" }], cursor: {} });
    const first = vi.fn();
    const next = vi.fn();
    const client = (hello: typeof first) =>
      ({ rpc: () => ({ hello }), message: { list } }) as unknown as V2Client;
    const get = vi.fn().mockResolvedValueOnce(client(first)).mockResolvedValue(client(next));
    const invalidate = vi.fn();
    vi.spyOn(connection, "createV2Connection").mockReturnValue({ get, invalidate });
    const set = vi.fn().mockResolvedValue(undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = vi.spyOn(hostModule, "createV2Host");
    let before!: (event: any) => Promise<void>;
    let context!: (event: any) => Promise<void>;
    let http!: (event: any) => Promise<void>;
    await plugin.setup({
      options: {},
      location: { directory: "/fixture" },
      storage: {
        get: async (key: string) =>
          key === "turn/ses_1/msg_1"
            ? fresh
              ? set.mock.calls.find(([k]) => k === key)?.[1]
              : {
                  sessionID: "ses_1",
                  messageID: "msg_1",
                  system: "Test policy",
                  tools: { allowed: true },
                }
            : undefined,
        set,
      },
      tool: {
        transform: async () => {},
        list: async () => [],
        hook: async (name: string, fn: typeof before) => {
          if (name === "execute.before") before = fn;
        },
      },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({
          metadata: { inkboxHost: 1 },
          location: { directory: sessionID === "moved" ? "/other" : "/fixture" },
          parentID:
            sessionID === "nested"
              ? "child"
              : ["child", "moved"].includes(sessionID)
                ? "ses_1"
                : undefined,
        }),
        hook: async (name: string, fn: typeof context) => {
          if (name === "context") context = fn;
          if (name === "http.request") http = fn;
        },
      },
      rpc: {
        register: async (_contract: unknown, handlers: any) => {
          methods = handlers;
          next.mockImplementation(handlers.hello);
        },
      },
    } as any);
    const checked = host.mock.calls[0]?.[0];
    if (!checked) throw new Error("Missing host connection");
    const event = { sessionID: "ses_1", system: [], tools: {} };
    return {
      first,
      next,
      get,
      invalidate,
      list,
      event,
      set,
      warn,
      before,
      checked,
      methods,
      http,
      prepare: () => context(event),
    };
  }

  it("isolates model keys by session and retires only the matching message", async () => {
    const f = await fixture(true);
    const baseURL = "http://127.0.0.1:9012/v1";
    const modelAccess = {
      key: "synthetic-turn",
      baseURL,
      providerID: "turn-openai",
      modelID: "gpt",
    };
    const policy = { sessionID: "ses_1", messageID: "msg_1" };
    await f.methods.prepare({ ...policy, modelAccess });
    expect(JSON.stringify(f.set.mock.calls)).not.toContain(modelAccess.key);
    const request = async (sessionID = policy.sessionID, url = baseURL, id = "gpt") => {
      const event = {
        sessionID,
        model: { providerID: modelAccess.providerID, id },
        request: new Request(`${url}/responses`),
      };
      await f.http(event);
      return event.request.headers.get("authorization");
    };
    await expect(request()).resolves.toBe("Bearer synthetic-turn");
    await expect(request("ses_2")).resolves.toBeNull();
    await expect(request("child")).resolves.toBe("Bearer synthetic-turn");
    await expect(request("nested")).resolves.toBe("Bearer synthetic-turn");
    await expect(request("moved")).resolves.toBeNull();
    await expect(request("child", baseURL, "other")).rejects.toThrow("Unapproved");
    await expect(request("ses_1", "http://127.0.0.1:9023/v1")).rejects.toThrow("Unapproved");
    await expect(request("ses_1", baseURL, "other")).rejects.toThrow("Unapproved");
    await f.methods.releaseModel({ ...policy, messageID: "older" });
    await expect(request()).resolves.toBe("Bearer synthetic-turn");
    await f.methods.releaseModel(policy);
    await expect(request("child")).resolves.toBeNull();
    await expect(request()).resolves.toBeNull();
  });

  it("passes temporary context once per request without recording it in the message policy", async () => {
    const f = await fixture(true);
    f.first.mockImplementation(f.methods.hello);
    const policy = { sessionID: "ses_1", messageID: "msg_1", requiresBackground: true };
    await expect(f.methods.prepare(policy)).rejects.toThrow();
    const background = { reference: "source", sessionKey: "scope" };
    const fresh = {
      task: false,
      reference: "source",
      session_key: "scope",
      context: "one-turn fact",
    };
    const refresh = vi
      .spyOn(backgroundModule, "refreshBackground")
      .mockResolvedValueOnce(fresh)
      .mockResolvedValueOnce({ ...fresh, context: "" })
      .mockResolvedValueOnce({ ...fresh, session_key: "other" })
      .mockRejectedValueOnce(new Error("revoked"));
    expect(await f.methods.prepare({ ...policy, background })).toMatchObject({
      backgroundReady: true,
    });
    await f.prepare();
    expect(f.event.system).toEqual([{ type: "text", text: "one-turn fact" }]);
    await f.prepare();
    expect(f.event.system).toEqual([]);
    await expect(f.prepare()).rejects.toThrow("unavailable");
    await expect(f.prepare()).rejects.toThrow("revoked");
    expect(refresh).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(f.set.mock.calls)).not.toMatch(/one-turn fact|source/);
  });

  it("reconnects once and applies the saved policy once", async () => {
    const f = await fixture();
    f.first.mockRejectedValue(
      new ClientError("Transport", { cause: new Error("private details") }),
    );
    await f.prepare();
    expect(f.set).toHaveBeenLastCalledWith(
      "diagnostics/lastPolicyHandshakeRecoveryMs",
      expect.any(Number),
    );
    expect(f.warn.mock.calls).toEqual([
      ["[inkbox] OpenCode policy handshake recovered after one retry."],
    ]);
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.invalidate).toHaveBeenCalledTimes(1);
    expect(f.next).toHaveBeenCalledWith(
      {},
      { signal: f.first.mock.calls[0]?.[1].signal, location: { directory: "/fixture" } },
    );
    expect(f.list).toHaveBeenCalledTimes(1);
    expect(f.event.system).toEqual([{ type: "text", text: "Test policy" }]);
  });

  it("enforces tool policy after reconnecting in execute.before", async () => {
    const f = await fixture();
    f.set.mockRejectedValueOnce(new Error("Diagnostic storage unavailable"));
    f.list.mockResolvedValue({
      data: [
        { type: "user", id: "msg_1" },
        { type: "assistant", id: "msg_2", content: [] },
      ],
      cursor: {},
    });
    f.first.mockRejectedValue(new ClientError("Transport"));
    await expect(
      f.before({ sessionID: "ses_1", messageID: "msg_2", tool: "blocked" }),
    ).rejects.toThrow("This tool is unavailable");
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.list).toHaveBeenCalledTimes(1);
  });

  it("does not add a retry for gateway or approval callers", async () => {
    const f = await fixture();
    const error = new ClientError("Transport");
    f.first.mockRejectedValue(error);
    await expect(f.checked.get()).rejects.toBe(error);
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(f.set).toHaveBeenCalledTimes(1); // installation only
    expect(f.warn).not.toHaveBeenCalled();
  });

  it("aborts a stalled handshake at the deadline without retrying", async () => {
    const f = await fixture();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const error = new ClientError("Transport");
    f.first.mockImplementation(
      (_input, { signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(error), { once: true });
          deadline.abort();
        }),
    );
    await expect(f.prepare()).rejects.toBe(error);
    expect(timeout).toHaveBeenCalledWith(5000);
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(f.set).toHaveBeenCalledTimes(1); // installation only
    expect(f.warn).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
  });

  it("stops after a second transport failure", async () => {
    const f = await fixture();
    const last = new ClientError("Transport");
    f.first.mockRejectedValue(new ClientError("Transport"));
    f.next.mockRejectedValue(last);
    await expect(f.prepare()).rejects.toBe(last);
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.set).toHaveBeenCalledTimes(1); // installation only
    expect(f.warn).not.toHaveBeenCalled();
    expect(f.invalidate).toHaveBeenCalledTimes(2);
    expect(f.list).not.toHaveBeenCalled();
  });

  it("still rejects a different instance after reconnecting", async () => {
    const f = await fixture();
    f.first.mockRejectedValue(new ClientError("Transport"));
    f.next.mockResolvedValue({ instance: "different" });
    await expect(f.prepare()).rejects.toThrow("does not match this plugin instance");
    expect(f.set).toHaveBeenCalledTimes(1); // installation only
    expect(f.warn).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
  });

  it.each([
    new ClientError("UnexpectedStatus"),
    new ClientError("MalformedResponse"),
    new ClientError("Transport", { cause: new DOMException("Cancelled", "AbortError") }),
    new ClientError("Transport", { cause: new DOMException("Expired", "TimeoutError") }),
    new Error("Transport"),
  ])("propagates %s without retrying", async (error) => {
    const f = await fixture();
    f.first.mockRejectedValue(error);
    await expect(f.prepare()).rejects.toBe(error);
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(f.list).not.toHaveBeenCalled();
  });
});
