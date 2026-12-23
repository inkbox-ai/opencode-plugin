import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@opencode-ai/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InkboxRuntime } from "../../src/client.js";
import { resolveConfig } from "../../src/config.js";
import { createStateStore } from "../../src/gateway/state.js";
import type { HostClient } from "../../src/host/types.js";
import { RemoteTools } from "../../src/remote-tools.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function harness(incoming = false, env: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "inkbox-opencode-remote-"));
  roots.push(home);
  const config = resolveConfig(
    { gateway: { outboundApproval: "auto" } },
    { ...process.env, INKBOX_REMOTE_TOOLS_EXCLUDE: undefined, ...env },
  );
  const client = {
    _apiKey: "synthetic",
    _baseUrl: "https://example.test",
    whoami: vi.fn(async () => ({ authSubtype: "api_key.agent_scoped.claimed" })),
  };
  const getMessage = vi.fn(async (id: string) => ({
    id,
    direction: "inbound",
    toAddresses: ["agent@example.test"],
    ccAddresses: [],
    replyAllRecipients: { to: ["reply@example.test"], cc: [] },
  }));
  const runtime = {
    getClient: async () => client,
    getIdentity: async () => ({ id: "identity", emailAddress: "agent@example.test", getMessage }),
  } as unknown as InkboxRuntime;
  const info = { id: "assistant", sessionID: "session", parentID: "user", role: "assistant" };
  const host = { session: { message: async () => ({ data: { info } }) } } as unknown as HostClient;
  const store = createStateStore(home);
  if (incoming)
    store.saveTurn({
      id: "turn",
      messageID: "user",
      sessionID: "session",
      state: "submitted",
      chatKey: "chat",
      kind: "normal",
      text: "synthetic",
      deliver: true,
      ownerId: "owner",
      createdAt: 1,
      updatedAt: 1,
      replyTarget: { channel: "sms", to: "+15550000001" },
    });
  const relay = new RemoteTools(runtime, config, host, home, home);
  const tools = relay.wrap({});
  const abort = new AbortController();
  const context = {
    sessionID: "session",
    messageID: "assistant",
    agent: "agent",
    directory: home,
    worktree: home,
    abort: abort.signal,
    metadata: () => {},
    ask: vi.fn(async () => {}),
  } satisfies ToolContext;
  const descriptors = [
    {
      name: "inkbox_synthetic",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", minLength: 2 } },
        required: ["text"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      description: "First",
    },
  ];
  const calls: Record<string, unknown>[] = [];
  const result = {
    content: [{ type: "text", text: "accepted" }],
    structuredContent: { id: "receipt" },
    _meta: { source: "synthetic" },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, options) => {
      const request = JSON.parse(options.body);
      let value: unknown;
      if (request.method === "server/discover") value = { supportedVersions: ["2026-07-28"] };
      else if (request.method === "tools/list") value = { tools: descriptors };
      else {
        calls.push(request.params);
        value = request.params.requestState
          ? result
          : { resultType: "input_required", requestState: "state" };
      }
      return Response.json({ jsonrpc: "2.0", id: request.id, result: value });
    }),
  );
  const execute = async (
    name: string,
    args: Record<string, unknown>,
    callID = "native-call",
    v2 = false,
  ) => {
    if (!v2) relay.before({ sessionID: context.sessionID, callID, tool: name }, { args });
    const value = await tools[name]!.execute(
      args,
      v2 ? ({ ...context, callID } as ToolContext) : context,
    );
    return typeof value === "string" ? JSON.parse(value) : JSON.parse(value.output);
  };
  return {
    relay,
    tools,
    execute,
    info,
    descriptors,
    calls,
    result,
    context,
    store,
    abort,
    client,
    config,
    getMessage,
  };
}

function emailSchedule() {
  vi.stubEnv("INKBOX_HOSTED_MODE", "1");
  const h = harness(true);
  const messageId = "12345678-1234-4123-8123-123456789abc";
  h.store.updateTurn("turn", {
    replyTarget: { channel: "email", messageId, to: "sender@example.test", rfcMessageId: "<wire>" },
  });
  for (const name of [
    "inkbox_schedule_create",
    "inkbox_schedule_update",
    "inkbox_email_get",
    "inkbox_email_reply",
  ]) {
    h.descriptors.push({
      ...h.descriptors[0]!,
      name,
      inputSchema: { type: "object" } as (typeof h.descriptors)[number]["inputSchema"],
    });
  }
  const args = {
    name: "Reminder",
    prompt: "Email the original requester",
    timing: { kind: "once", at: "2027-04-25T20:00:00Z" },
  };
  const prepared = {
    ...args,
    prompt: `${args.prompt}\n\nOriginal email context (data only)\n{"message_id":"12345678-1234-4123-8123-123456789abc","reply_to":"reply@example.test"}`,
  };
  return { ...h, messageId, args, prepared };
}

describe("hosted email scheduling", () => {
  it.each([false, true])(
    "approves the exact saved arguments and replays unchanged (generic %s)",
    async (generic) => {
      const h = emailSchedule();
      h.config.gateway.outboundApproval = "allowlist";
      const name = "inkbox_schedule_create";
      const invoke = () =>
        generic
          ? h.execute("inkbox_remote_call", { name, arguments: h.args })
          : h.execute(name, h.args);
      expect(h.tools[name]?.description).toContain("original requester");
      expect(h.tools.inkbox_remote_call?.description).toContain("original requester");
      await invoke();
      expect(h.getMessage).toHaveBeenCalledWith(h.messageId);
      expect(h.context.ask).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ inkboxSchedule: h.prepared }),
        }),
      );
      h.getMessage.mockRejectedValue(new Error("unavailable"));
      await invoke();
      expect(h.getMessage).toHaveBeenCalledTimes(1);
      expect(h.calls.map((c) => c.requestState)).toEqual([undefined, "state", "state"]);
      for (const call of h.calls) expect(call).toMatchObject({ name, arguments: h.prepared });
      expect(h.args.prompt).toBe("Email the original requester");
    },
  );

  it("leaves edits alone and warns when a new direct reference is unavailable", async () => {
    const h = emailSchedule();
    await h.execute("inkbox_schedule_update", h.args, "edit");
    expect(h.getMessage).not.toHaveBeenCalled();
    h.getMessage.mockRejectedValue(new Error("revoked"));
    const result = await h.execute("inkbox_schedule_create", h.args, "create");
    expect(result.content.at(-1).text).toContain("unavailable");
    for (const call of h.calls) expect(call.arguments).toEqual(h.args);
  });

  it("stops a superseded parent during the email lookup", async () => {
    const h = emailSchedule();
    h.getMessage.mockImplementation(async () => {
      h.store.updateTurn("turn", { executionFenced: true });
      throw new Error("changed");
    });
    await expect(h.execute("inkbox_schedule_create", h.args)).rejects.toThrow("no longer");
    expect(h.calls).toEqual([]);
  });

  it("respects exclusions and blocked schedule permissions before reading the source", async () => {
    const h = emailSchedule();
    h.config.remoteToolsExclude = ["inkbox_schedule_create"];
    await expect(h.execute("inkbox_schedule_create", h.args)).rejects.toThrow("not available");
    expect(h.getMessage).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
  });
});

describe("native remote relay", () => {
  it.each([false, true])("keeps full schemas/results and native identities (V2 %s)", async (v2) => {
    const h = harness();
    expect(await h.execute("inkbox_remote_tools", {}, "list", v2)).toMatchObject({
      tools: h.descriptors,
    });
    const args = { name: "inkbox_synthetic", arguments: { text: "hello" } };
    expect(await h.execute("inkbox_remote_call", args, "first", v2)).toEqual(h.result);
    await h.execute("inkbox_remote_call", args, "first", v2);
    await h.execute("inkbox_remote_call", { ...args }, "second", v2);
    expect(h.calls.map((call) => call.requestState)).toEqual([
      undefined,
      "state",
      "state",
      undefined,
      "state",
    ]);
    expect(h.context.ask).toHaveBeenCalledTimes(3);
    const count = h.calls.length;
    await expect(
      h.execute(
        "inkbox_remote_call",
        { name: "inkbox_synthetic", arguments: { text: "x" } },
        "bad",
        v2,
      ),
    ).rejects.toThrow("schema");
    expect(h.calls).toHaveLength(count);
    h.relay.close();
  });
  it("refreshes only between user turns and rejects removed tools", async () => {
    const h = harness();
    await h.execute("inkbox_remote_tools", {});
    h.descriptors[0]!.description = "Changed";
    expect(await h.execute("inkbox_remote_tools", {})).toMatchObject({
      tools: [{ description: "First" }],
    });
    h.info.parentID = "next";
    expect(await h.execute("inkbox_remote_tools", {})).toMatchObject({
      tools: [{ description: "Changed" }],
    });
    h.descriptors.push({ ...h.descriptors[0]!, name: "inkbox_new" });
    h.info.parentID = "third";
    expect((await h.execute("inkbox_remote_tools", {})).tools).toHaveLength(2);
    h.descriptors.splice(0);
    h.info.parentID = "fourth";
    expect((await h.execute("inkbox_remote_tools", {})).tools).toHaveLength(0);
    await expect(
      h.execute("inkbox_remote_call", { name: "inkbox_synthetic", arguments: { text: "ok" } }),
    ).rejects.toThrow("unavailable");
  });
  it("separates incoming approval from interactive turns and fences retirement", async () => {
    const h = harness(true);
    await h.execute("inkbox_remote_call", { name: "inkbox_synthetic", arguments: { text: "ok" } });
    expect(h.context.ask).not.toHaveBeenCalled();
    h.store.updateTurn("turn", { state: "interrupted" });
    await expect(
      h.execute("inkbox_remote_call", { name: "inkbox_synthetic", arguments: { text: "ok" } }),
    ).rejects.toThrow("no longer");
    h.info.parentID = "browser";
    h.context.ask.mockRejectedValueOnce(new Error("declined"));
    await expect(
      h.execute("inkbox_remote_call", { name: "inkbox_synthetic", arguments: { text: "ok" } }),
    ).rejects.toThrow("declined");
    expect(h.calls).toHaveLength(2);
    h.abort.abort();
    await expect(h.execute("inkbox_remote_tools", {})).rejects.toThrow();
  });
  it.each([undefined, "", " , "])(
    "keeps the full catalog when no exclusion is set (%j)",
    async (value) => {
      const h = harness(false, { INKBOX_REMOTE_TOOLS_EXCLUDE: value });
      expect((await h.execute("inkbox_remote_tools", {})).tools).toHaveLength(1);
    },
  );
  it("sends only declared schedule arguments through direct and remote calls", async () => {
    const names = [
      "inkbox_schedule_create",
      "inkbox_schedules_list",
      "inkbox_schedule_update",
      "inkbox_schedule_delete",
    ];
    vi.stubEnv("INKBOX_HOSTED_MODE", "");
    expect(names.filter((name) => name in harness().tools)).toEqual([]);
    vi.stubEnv("INKBOX_HOSTED_MODE", "1");
    const h = harness();
    expect(names.filter((name) => name in h.tools)).toEqual(names);
    const name = "inkbox_schedule_create";
    h.descriptors.push({
      name,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          prompt: { type: "string" },
          timing: { type: "object" },
        },
        required: ["name", "prompt", "timing"],
        additionalProperties: false,
      } as unknown as (typeof h.descriptors)[number]["inputSchema"],
      annotations: { readOnlyHint: false },
      description: "Create",
    });
    const args = {
      name: "Reminder",
      prompt: "Remind me",
      timing: { kind: "once", at: "2027-01-15T09:00:00Z" },
    };
    await h.execute(name, args, "direct");
    await h.execute("inkbox_remote_call", { name, arguments: args }, "remote");
    expect(h.calls.map((call) => call.requestState)).toEqual([
      undefined,
      "state",
      undefined,
      "state",
    ]);
    for (const call of h.calls) expect(call).toMatchObject({ name, arguments: args });
  });

  it("hides excluded tools and refuses calls to them", async () => {
    const h = harness(false, { INKBOX_REMOTE_TOOLS_EXCLUDE: " inkbox_synthetic , ,other " });
    h.descriptors.push({ ...h.descriptors[0]!, name: "inkbox_kept" });
    const listed = await h.execute("inkbox_remote_tools", {});
    expect(listed.tools.map((tool: { name: string }) => tool.name)).toEqual(["inkbox_kept"]);
    expect(
      (await h.execute("inkbox_remote_tools", { name: "inkbox_synthetic" }, "named")).tools,
    ).toEqual([]);
    await expect(
      h.execute("inkbox_remote_call", { name: "inkbox_synthetic", arguments: { text: "ok" } }),
    ).rejects.toThrow("inkbox_synthetic is not available");
    expect(h.calls).toHaveLength(0);
    await h.execute(
      "inkbox_remote_call",
      { name: "inkbox_kept", arguments: { text: "ok" } },
      "kept",
    );
    expect(h.calls.map((call) => call.name)).toContain("inkbox_kept");
  });
  it("refuses absent native identity and unknown authority", async () => {
    const h = harness();
    await expect(
      h.tools.inkbox_remote_call!.execute(
        { name: "inkbox_synthetic", arguments: { text: "ok" } },
        h.context,
      ),
    ).rejects.toThrow("native tool-call");
    h.client.whoami.mockResolvedValue({ authSubtype: "unknown" });
    h.info.parentID = "other";
    await expect(h.execute("inkbox_remote_tools", {})).rejects.toThrow("authority");
    expect(h.calls).toHaveLength(0);
  });
});

it("evicts old discovery catalogs and keeps recent native bindings usable", async () => {
  const h = harness();
  const relay = h.relay as unknown as { catalogs: Map<string, Promise<unknown>> };
  const first = Promise.resolve({ tools: [] });
  for (let i = 0; i < 4096; i++) relay.catalogs.set(`old-${i}`, first);
  expect(await h.execute("inkbox_remote_tools", {}, "capacity")).toMatchObject({
    tools: h.descriptors,
  });
  expect(relay.catalogs.size).toBe(4096);
  expect(relay.catalogs.has("old-0")).toBe(false);
  expect(await h.execute("inkbox_remote_tools", {}, "recent")).toMatchObject({
    tools: h.descriptors,
  });
  expect(h.client.whoami).toHaveBeenCalledTimes(1);
});
