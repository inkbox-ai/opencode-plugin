import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteMcp, type RemoteToolResult } from "@inkbox/sdk/remote-mcp";
import { afterEach, expect, it, vi } from "vitest";
import type { InkboxRuntime } from "../../src/client.js";
import type { DurableTurn } from "../../src/gateway/state.js";
import { replyState, sendTerminalReply } from "../../src/terminal-reply.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function setup() {
  const stateDir = await mkdtemp(join(tmpdir(), "inkbox-terminal-"));
  roots.push(stateDir);
  const remote = new RemoteMcp({
    apiKey: "synthetic",
    baseUrl: "https://example.test",
    identity: "synthetic",
    journalPath: join(stateDir, "calls"),
  });
  const runtime = {
    config: { stateDir },
    getClient: async () => ({ _apiKey: "synthetic", _baseUrl: "https://example.test" }),
    getIdentity: async () => ({ id: "synthetic" }),
  } as unknown as InkboxRuntime;
  const event: DurableTurn = {
    id: "event",
    messageID: "message",
    chatKey: "route",
    state: "submitted",
    kind: "normal",
    text: "",
    deliver: true,
    createdAt: 1,
    updatedAt: 1,
    replyTarget: { channel: "sms", to: "+15550000001" },
  };

  return { remote, runtime, event, stateDir };
}

it("reconciles the same terminal operation and keeps unrelated sources independent", async () => {
  const { remote, runtime, event, stateDir } = await setup();
  const calls: string[] = [];
  const execute = async (
    _name: string,
    _args: Record<string, unknown>,
    operation: string,
    _journal: string,
    submit: () => Promise<void>,
  ): Promise<RemoteToolResult> => {
    await submit();
    calls.push(operation);
    if (calls.length === 1) throw new Error("Synthetic lost response");
    return {
      content: [],
      structuredContent: {
        message_id: "accepted",
        delivery_status: "sent",
        recipients: ["+15550000001"],
      },
    };
  };
  await expect(
    sendTerminalReply(remote, runtime, event, "Finished", async () => {}, stateDir, execute),
  ).rejects.toThrow("lost response");
  expect(await replyState(runtime, event, stateDir)).toBe("uncertain");
  await expect(
    sendTerminalReply(remote, runtime, event, "Changed", async () => {}, stateDir, execute),
  ).rejects.toThrow();
  await sendTerminalReply(remote, runtime, event, "Finished", async () => {}, stateDir, execute);
  expect(calls[0]).toBe(calls[1]);
  expect(await replyState(runtime, event, stateDir)).toBe("accepted");
  await sendTerminalReply(remote, runtime, event, "Finished", async () => {}, stateDir, execute);
  expect(calls).toHaveLength(2);
  expect(await replyState(runtime, { ...event, id: "another" }, stateDir)).toBe("none");
});

it("permits a different operation after rejection before execution", async () => {
  const { remote, runtime, event, stateDir } = await setup();
  const rejected = async (): Promise<RemoteToolResult> => ({ content: [], isError: true });
  await sendTerminalReply(remote, runtime, event, "First", async () => {}, stateDir, rejected);
  expect(await replyState(runtime, event, stateDir)).toBe("none");
  const accepted = async (
    _name: string,
    _args: Record<string, unknown>,
    _operation: string,
    _journal: string,
    submit: () => Promise<void>,
  ): Promise<RemoteToolResult> => {
    await submit();
    return {
      content: [],
      structuredContent: {
        message_id: "accepted",
        delivery_status: "sent",
        recipients: ["+15550000001"],
      },
    };
  };
  await sendTerminalReply(remote, runtime, event, "Second", async () => {}, stateDir, accepted);
  expect(await replyState(runtime, event, stateDir)).toBe("accepted");
});

it.each([
  { delivery_status: "blocked_spam_filter" },
  { delivery_status: "sending_failed" },
  { message_id: "" },
  { recipients: ["+15550000002"] },
  { error: "synthetic_failure" },
])("requires canonical accepted SMS receipt %j", async (changes) => {
  const { remote, runtime, event, stateDir } = await setup();
  const execute = async (
    _name: string,
    _args: Record<string, unknown>,
    _operation: string,
    _path: string,
    submit: () => void | Promise<void>,
  ): Promise<RemoteToolResult> => {
    await submit();
    return {
      content: [],
      structuredContent: {
        message_id: "accepted",
        recipients: ["+15550000001"],
        delivery_status: "queued",
        ...changes,
      },
    };
  };
  await expect(
    sendTerminalReply(remote, runtime, event, "Finished", async () => {}, stateDir, execute),
  ).rejects.toThrow();
  expect(await replyState(runtime, event, stateDir)).toBe("uncertain");
});

it("submits terminal SMS through the real SDK schema and durable continuation", async () => {
  const { remote, runtime, event, stateDir } = await setup();
  const calls: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, options) => {
      const request = JSON.parse(options.body);
      let result: unknown;
      if (request.method === "server/discover") result = { supportedVersions: ["2026-07-28"] };
      else if (request.method === "tools/list")
        result = {
          tools: [
            {
              name: "inkbox_text_send",
              inputSchema: {
                type: "object",
                properties: { to: { type: "array" }, text: { type: "string" } },
                required: ["to", "text"],
                additionalProperties: false,
              },
            },
          ],
        };
      else {
        calls.push(request.params);
        result = request.params.requestState
          ? {
              content: [],
              structuredContent: {
                message_id: "accepted",
                recipients: ["+15550000001"],
                delivery_status: "queued",
              },
            }
          : { resultType: "input_required", requestState: "prepared", inputRequests: {} };
      }
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    }),
  );
  await remote.refresh();
  const execute = (
    name: string,
    args: Record<string, unknown>,
    operation: string,
    path: string,
    submit: () => void | Promise<void>,
  ) =>
    remote.call(name, args, { callIdentity: operation, journalPath: path, beforeSubmit: submit });
  await sendTerminalReply(remote, runtime, event, "Done", async () => {}, stateDir, execute);
  expect(calls).toHaveLength(2);
  expect(calls[0].arguments).toEqual({ to: ["+15550000001"], text: "Done" });
  expect(calls[1].requestState).toBe("prepared");
});

it.each(["sender", undefined])("delivers one final email with audience %s", async (audience) => {
  const { remote, runtime, event, stateDir } = await setup();
  Object.assign(event, { replyTarget: { channel: "email", messageId: "parent" } });
  const author = "author@example.test";
  const copies = ["copy@example.test"];
  Object.assign(runtime, {
    getIdentity: async () => ({
      id: "synthetic",
      getMessage: async () => ({
        id: "parent",
        direction: "inbound",
        fromAddress: "from@example.test",
        replyTo: author,
        replyAllRecipients: { to: [author], cc: copies },
      }),
    }),
  });
  const cc = audience === "sender" ? [] : copies;
  const execute = vi.fn(
    async (
      _name: string,
      args: Record<string, unknown>,
      _key: string,
      _path: string,
      submit: () => void,
    ) => {
      await submit();
      expect(args).toMatchObject({
        message_id: "parent",
        reply_all: !audience,
        approved_recipients: { to: [author], cc, bcc: [] },
      });
      return {
        content: [],
        structuredContent: {
          id: "sent",
          direction: "outbound",
          to_addresses: [author],
          cc_addresses: cc,
        },
      };
    },
  );
  for (let i = 0; i < 2; i++)
    await sendTerminalReply(
      remote,
      runtime,
      event,
      "Done",
      async () => {},
      stateDir,
      execute,
      audience,
    );
  expect(execute).toHaveBeenCalledOnce();
});

it("renews a rejected private reply and reuses an uncertain attempt", async () => {
  const { remote, runtime, event, stateDir } = await setup();
  Object.assign(event, { replyTarget: { channel: "email", messageId: "parent" } });
  Object.assign(runtime, {
    getIdentity: async () => ({
      id: "synthetic",
      getMessage: async () => ({
        id: "parent",
        direction: "inbound",
        replyAllRecipients: { to: ["sender@example.test"], cc: ["copy@example.test"] },
      }),
    }),
  });
  const keys: string[] = [];
  const execute = async (
    _name: string,
    _args: Record<string, unknown>,
    key: string,
    _path: string,
    submit: () => void,
  ) => {
    await submit();
    keys.push(key);
    if (keys.length === 1)
      return {
        content: [],
        isError: true,
        _meta: { "inkbox/error": { code: "temporarily_unavailable" } },
      };
    if (keys.length === 2) throw new Error("timeout");
    return {
      content: [],
      structuredContent: {
        id: "sent",
        direction: "outbound",
        to_addresses: ["sender@example.test"],
      },
    };
  };
  const send = () =>
    sendTerminalReply(
      remote,
      runtime,
      event,
      "Private",
      async () => {},
      stateDir,
      execute,
      "sender",
    );
  await send();
  expect(await replyState(runtime, event, stateDir)).toBe("withheld");
  await expect(send()).rejects.toThrow("timeout");
  await send();
  expect(keys[0]).not.toBe(keys[1]);
  expect(keys[1]).toBe(keys[2]);
});
