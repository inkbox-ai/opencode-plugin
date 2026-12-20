import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { persistentConversation, runIsolated } from "../src/conversation.js";
import { refreshBackground } from "../src/gateway/background.js";

// Conversation delivery requires the optional SDK entry point.
const sdk = "@inkbox/sdk/conversation";
const conversationTest = await import(sdk).then(
  () => test,
  (error) => {
    if (
      error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ||
      /Missing ".\/conversation" specifier/.test(error.message)
    )
      return test.skip;
    throw error;
  },
);

const binding = {
  activation_id: "active",
  execution_id: "run",
  identity_id: "agent",
  organization_id: "org",
  scope_revision: "one",
};
const externalTool = "mcp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_bbbbbbbbbbbbbbbb";
const catalog = [
  "task_read",
  "task_reply",
  "reply",
  "private_reply",
  "schedule",
  "history",
  "inkbox_a2a_call",
  "inkbox_a2a_reply",
  "mcp",
  "recent_executions",
  externalTool,
];
function fixture() {
  const message = {
    id: "prior",
    revision: "rev",
    speaker: "Alex",
    at: "2026-01-01T00:00:00Z",
    text: "old",
    direction: "outbound",
  };
  return {
    id: "event",
    event_type: "imessage.received",
    data: {
      message: { id: "live", conversation_id: "thread", direction: "inbound", content: "hello" },
    },
    hosted_delivery: {
      version: 1,
      activation_id: "active",
      event_id: "event",
      starts_agent: true,
      conversation: {
        ...binding,
        version: 1,
        mode: "ephemeral",
        channel: "imessage",
        conversation_id: "thread",
        trigger_id: "event",
        live_ids: ["live", "fragment"],
        history: [
          message,
          { ...message, id: "fragment", text: "skip" },
          { ...message, id: "live", text: "skip" },
        ],
        truncated: false,
        facts: ["temporary"],
        memories: [],
        recent: [],
      },
    },
  };
}

test("only matching hosted scope may start a turn", async () => {
  let called = false;
  const fail = async () => {
    called = true;
  };
  for (const key of Object.keys(binding)) {
    await assert.rejects(
      runIsolated(fixture(), { ...binding, [key]: "other", broker: fail, run_turn: fail }),
    );
  }
  for (const patch of [
    { id: "swapped" },
    { event_type: "a2a.sent_task.updated" },
    { event_type: "chat" },
  ]) {
    await assert.rejects(
      runIsolated({ ...fixture(), ...patch }, { ...binding, broker: fail, run_turn: fail }),
    );
  }
  const quiet = fixture();
  quiet.hosted_delivery.starts_agent = false;
  await assert.rejects(runIsolated(quiet, { ...binding, broker: fail, run_turn: fail }));
  assert.equal(called, false);
});

conversationTest("one live input, read-only history, selected tools", async () => {
  const ids = new Set();
  let turns = 0;
  let after!: () => Promise<unknown>;
  await runIsolated(fixture(), {
    ...binding,
    async broker(id, operation, args) {
      assert.match(id, /^[a-f0-9-]{36}$/);
      assert(!ids.has(id));
      ids.add(id);
      if (operation === "mcp" && !args.name) return { tools: catalog.map((name) => ({ name })) };
      return operation;
    },
    async run_turn(request, invoke) {
      turns++;
      assert.match(request.context, /Alex.*old/);
      assert.match(request.context, /temporary/);
      assert.doesNotMatch(request.context, /skip/);
      assert.deepEqual(request.live, {
        id: "event",
        event_type: "imessage.received",
        data: fixture().data,
      });
      assert.deepEqual(request.tools, ["reply", "private_reply", "history", externalTool]);
      await assert.rejects(invoke("bad", "inkbox_a2a_reply", {}));
      await assert.rejects(invoke("bad", "mcp", { name: "task_reply" }));
      await assert.rejects(
        invoke("bad", "private_reply", {
          source_message_id: "prior",
          text: "hello",
          channel: "sms",
        }),
      );
      await assert.rejects(invoke("bad", "schedule", {}));
      assert.equal(await invoke("other", externalTool, {}), "mcp");
      await assert.rejects(invoke("other", externalTool, {}));
      after = () => invoke("late", externalTool, {});
    },
  });
  assert.equal(turns, 1);
  assert.equal(ids.size, 2);
  await assert.rejects(after());
});

conversationTest(
  "a discovered task must recover the current caller's message before dispatch",
  async () => {
    vi.stubEnv("INKBOX_DELIVERY_MODE", "local");
    vi.stubEnv("INKBOX_HOSTED_ACTIVATION_ID", "active");
    try {
      const event = fixture();
      const task = {
        taskId: "task",
        messageId: "external",
        contextId: "context",
        replyIntentCommitted: false,
      };
      const caller = { identity_id: "peer", organization_id: "other" };
      event.event_type = "a2a.task.message";
      Object.assign(event.data, {
        caller,
        sender: caller,
        task_id: task.taskId,
        context_id: task.contextId,
        message_id: task.messageId,
        state: "working",
      });
      Object.assign(event.hosted_delivery.conversation, {
        mode: "persistent",
        channel: "a2a",
        conversation_id: task.taskId,
        live_ids: ["source"],
      });
      const identity = { id: "agent", refreshHostedConversation: vi.fn(async () => event) };
      const deps = {
        config: { gateway: { localDelivery: true } },
        inkbox: { getIdentity: async () => identity },
      };
      const refresh = () => refreshBackground(deps as any, { a2aContext: task });
      assert.match((await refresh())?.context ?? "", /temporary/);
      assert.deepEqual(identity.refreshHostedConversation.mock.calls[0], [
        {
          activationId: "active",
          taskId: "task",
          messageId: "external",
        },
      ]);
      identity.refreshHostedConversation.mockRejectedValueOnce(new Error("unavailable"));
      await assert.rejects(refresh(), /source unavailable/);
      Object.assign(event.data, { message_id: "other" });
      await assert.rejects(refresh(), /source unavailable/);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

conversationTest(
  "rotate on newly visible sources without dropping identical text or changed revisions",
  async () => {
    vi.stubEnv("INKBOX_HOSTED_ACTIVATION_ID", "active");
    try {
      const event = fixture();
      const bundle = event.hosted_delivery.conversation;
      bundle.mode = "persistent";
      const prepare = () => persistentConversation(event, "agent");
      const first = await prepare();
      bundle.facts = ["new hint"];
      assert.equal((await prepare()).session_key, first.session_key);
      bundle.history.unshift({ ...bundle.history[0]!, id: "delivered" });
      const next = await prepare();
      assert.notEqual(next.session_key, first.session_key);
      assert.equal(next.context.split('"text":"old"').length, 3);
      bundle.history[0]!.revision = "edited";
      bundle.history[0]!.text = "corrected";
      assert.match((await prepare()).context, /corrected/);
      assert.notEqual((await prepare()).session_key, next.session_key);
      bundle.truncated = true;
      assert.notEqual((await prepare()).session_key, next.session_key);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
