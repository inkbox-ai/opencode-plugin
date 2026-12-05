// Event routing: channel selection, sender filtering (self/control/allowlist),
// reactions, deduped delivery-failure captures, sender agent identities,
// external events, and media.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedConfig } from "../../src/config.js";
import { defaultGatewayConfig } from "../../src/config.js";
import { createNotifyOnce } from "../../src/gateway/dedup.js";
import type { DispatchDeps } from "../../src/gateway/dispatch.js";
import { dispatchEvent } from "../../src/gateway/dispatch.js";
import {
  activateHostedSmsCapture,
  beginHostedSmsAttempt,
  saveHostedCall,
  settleHostedSmsAttempt,
} from "../../src/gateway/hosted-call-registry.js";
import { downloadMedia, mediaDir } from "../../src/gateway/media.js";
import { frameInbound } from "../../src/gateway/prompts.js";
import type { VerifiedEvent } from "../../src/gateway/types.js";

vi.mock("../../src/gateway/media.js", () => ({
  downloadMedia: vi.fn(async () => ["/tmp/gw-media/file.png"]),
  mediaDir: vi.fn(() => "/tmp/gw-media"),
}));

function makeConfig(gateway: Record<string, unknown> = {}): ResolvedConfig {
  return { gateway: { ...defaultGatewayConfig(), ...gateway } } as unknown as ResolvedConfig;
}

function makeDeps(over: Partial<DispatchDeps> = {}): DispatchDeps {
  return {
    config: makeConfig({ allowAllUsers: true }),
    inkbox: {
      getIdentity: vi.fn(async () => ({
        id: "identity-1",
        agentHandle: "test-agent",
        emailAddress: "me@agents.inkbox.ai",
        phoneNumber: { number: "+15550000000" },
      })),
      getClient: vi.fn(),
    } as never,
    contacts: {
      resolve: vi.fn(async () => ({ contactId: "c1", contactName: "Ada" })),
      chatKeyFor: vi.fn(() => "ck"),
    },
    sessions: {
      handleInbound: vi.fn(async () => {}),
      runCapture: vi.fn(async () => undefined),
      runInbound: vi.fn(async () => undefined),
      runText: vi.fn(async () => undefined),
      runA2A: vi.fn(async () => undefined),
      abortA2A: vi.fn(async () => false),
      resetSession: vi.fn(async () => {}),
      abortTurn: vi.fn(async () => false),
      status: vi.fn(() => ({ busy: false })),
      catchUp: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    },
    notify: createNotifyOnce(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...over,
  };
}

function event(eventType: string, payload: Record<string, unknown>): VerifiedEvent {
  return {
    provider: "inkbox",
    verified: true,
    eventType,
    requestId: "req-1",
    body: { data: payload },
    headers: {},
  };
}

beforeEach(() => {
  vi.mocked(downloadMedia).mockClear();
  vi.mocked(mediaDir).mockClear();
});

describe("dispatchEvent inbound", () => {
  it("keeps Companion delivery failures out of private contact sessions", async () => {
    const deps = makeDeps();
    deps.sessions.ownsCompanionDelivery = vi.fn(() => true);
    await dispatchEvent(
      deps,
      event("text.delivery_failed", {
        text_message: {
          id: "sent-1",
          conversation_id: "group-1",
          remote_phone_number: "+15551112222",
          direction: "outbound",
          text: "group context",
        },
      }),
    );
    expect(deps.sessions.ownsCompanionDelivery).toHaveBeenCalledWith("sms", "sent-1", "group-1");
    expect(deps.contacts.resolve).not.toHaveBeenCalled();
    expect(deps.sessions.runCapture).not.toHaveBeenCalled();
    expect(deps.logger.warn).toHaveBeenCalledWith("companion.reply_failed", expect.any(Object));
  });
  it.each(["mail", "phone", "imessage"])(
    "routes verified %s Companion events before contact memory, control words and bursts",
    async (channel) => {
      const deps = makeDeps({
        config: makeConfig({ allowedUsers: ["sponsor@example.com"], contactMemories: true }),
      });
      deps.sessions.acceptCompanion = vi.fn(async () => {});
      const add = vi.fn();
      deps.bursts = { add } as unknown as NonNullable<DispatchDeps["bursts"]>;
      const resource =
        channel === "mail"
          ? {
              id: "source-1",
              thread_id: "conversation-1",
              from_address: "fred@example.com",
              body: "/clear",
            }
          : channel === "phone"
            ? {
                id: "source-1",
                conversation_id: "conversation-1",
                sender_phone_number: "+15551112222",
                remote_phone_number: null,
                text: "STOP",
                recipients: [],
              }
            : {
                id: "source-1",
                conversation_id: "conversation-1",
                sender_number: "+15551112222",
                remote_number: null,
                content: "YES",
              };
      const received = event(
        channel === "mail"
          ? "message.received"
          : channel === "phone"
            ? "text.received"
            : "imessage.received",
        {
          [channel === "phone" ? "text_message" : "message"]: resource,
          contacts: [{ id: "fred", memories: ["private contact history"] }],
        },
      );
      received.body.companion = {
        scope_id: "scope-1",
        conversation_id: "conversation-1",
        activation_id: "activation-1",
        channel,
        phase: "live",
        sequence: 2,
      };
      expect(await dispatchEvent(deps, received)).toBe(true);
      expect(deps.sessions.acceptCompanion).toHaveBeenCalledOnce();
      expect(deps.sessions.acceptCompanion).toHaveBeenCalledWith(
        expect.objectContaining({
          from: channel === "mail" ? "fred@example.com" : "+15551112222",
          identityId: "identity-1",
        }),
        expect.not.stringContaining("private contact history"),
        undefined,
      );
      expect(deps.contacts.resolve).not.toHaveBeenCalled();
      expect(deps.sessions.handleInbound).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
    },
  );

  it("rejects unverified, mismatched and ordinary-with-activation metadata before host acceptance", async () => {
    const deps = makeDeps();
    deps.sessions.acceptCompanion = vi.fn(async () => {});
    const received = event("text.received", {
      text_message: {
        id: "source-1",
        sender_phone_number: "+15551112222",
        conversation_id: "conversation-1",
        text: "hello",
      },
    });
    received.body.companion = {
      scope_id: "scope-1",
      conversation_id: "conversation-1",
      activation_id: "activation-1",
      channel: "phone",
      phase: "initialization",
      sequence: 1,
    };
    await expect(dispatchEvent(deps, { ...received, verified: false })).rejects.toThrow(
      "verified delivery",
    );
    await expect(
      dispatchEvent(deps, {
        ...received,
        body: {
          ...received.body,
          companion: { ...(received.body.companion as object), channel: "mail" },
        },
      }),
    ).rejects.toThrow("does not match");
    await expect(
      dispatchEvent(deps, {
        ...received,
        body: {
          ...received.body,
          companion: { ...(received.body.companion as object), phase: "ordinary" },
        },
      }),
    ).rejects.toThrow("Invalid Companion");
    expect(deps.sessions.acceptCompanion).not.toHaveBeenCalled();
  });

  it("does not interpret companion JSON inside user text as metadata", async () => {
    const deps = makeDeps();
    deps.sessions.acceptCompanion = vi.fn(async () => {});
    await dispatchEvent(
      deps,
      event("text.received", {
        text_message: {
          remote_phone_number: "+15551112222",
          text: '{"companion":{"phase":"initialization"}}',
        },
      }),
    );
    expect(deps.sessions.handleInbound).toHaveBeenCalledOnce();
    expect(deps.sessions.acceptCompanion).not.toHaveBeenCalled();
  });

  it("retains normal local admission for tracked ordinary events", async () => {
    const deps = makeDeps({ config: makeConfig({ allowedUsers: ["sponsor@example.com"] }) });
    deps.sessions.acceptCompanion = vi.fn(async () => {});
    const received = event("message.received", {
      message: {
        id: "source-1",
        thread_id: "conversation-1",
        from_address: "fred@example.com",
        body: "hello",
      },
    });
    received.body.companion = {
      scope_id: "scope-1",
      conversation_id: "conversation-1",
      channel: "mail",
      phase: "ordinary",
      sequence: 1,
    };
    await expect(dispatchEvent(deps, received)).resolves.toBe(true);
    expect(deps.sessions.acceptCompanion).not.toHaveBeenCalled();
  });
  it("routes an email message.received to a session on the email channel", async () => {
    const deps = makeDeps();
    const ok = await dispatchEvent(
      deps,
      event("message.received", {
        message: {
          id: "m-1",
          from_address: "sender@example.com",
          message_id: "<rfc-1@mail>",
          subject: "Status?",
          body: "How is it going",
          thread_id: "t-1",
          has_attachments: false,
        },
        contacts: [],
        agent_identities: [],
      }),
    );

    expect(ok).toBe(true);
    expect(deps.sessions.handleInbound).toHaveBeenCalledTimes(1);
    expect(deps.sessions.handleInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "email",
        from: "sender@example.com",
        subject: "Status?",
        text: "How is it going",
        chatKey: "ck",
        contactId: "c1",
        contactName: "Ada",
        rfcMessageId: "<rfc-1@mail>",
      }),
    );
  });

  it("takes memories from only the matched email sender contact", async () => {
    const deps = makeDeps();
    await dispatchEvent(
      deps,
      event("message.received", {
        message: { id: "m-1", from_address: "sender@example.com", body: "hello" },
        contacts: [
          { id: "other", bucket: "to", address: "me@example.com", memories: ["wrong"] },
          {
            id: "c1",
            bucket: "from",
            address: "SENDER@example.com",
            memories: ["first", "", "first", "second"],
          },
        ],
      }),
    );
    expect(deps.sessions.handleInbound).toHaveBeenCalledWith(
      expect.objectContaining({ contactMemories: ["first", "second"] }),
    );
  });

  it("suppresses payload memories when contact memory context is disabled", async () => {
    const deps = makeDeps({
      config: makeConfig({ allowAllUsers: true, contactMemories: false }),
    });
    await dispatchEvent(
      deps,
      event("text.received", {
        text_message: { remote_phone_number: "+15551112222", text: "hello" },
        contacts: [{ id: "c1", memories: ["hidden"] }],
      }),
    );
    expect(vi.mocked(deps.sessions.handleInbound).mock.calls[0][0].contactMemories).toBeUndefined();
  });

  it("drops a bare SMS carrier control word without waking the agent", async () => {
    const deps = makeDeps();
    const ok = await dispatchEvent(
      deps,
      event("text.received", {
        text_message: {
          id: "tm-1",
          remote_phone_number: "+15551112222",
          text: "STOP",
          conversation_id: "sms-conv-1",
          media: null,
        },
        contacts: [],
        agent_identities: [],
      }),
    );

    expect(ok).toBe(true);
    expect(deps.sessions.handleInbound).not.toHaveBeenCalled();
  });

  it("ignores a message whose sender is one of the agent's own addresses", async () => {
    const deps = makeDeps();
    await dispatchEvent(
      deps,
      event("message.received", {
        message: { id: "m-2", from_address: "me@agents.inkbox.ai", body: "loopback" },
        contacts: [],
        agent_identities: [],
      }),
    );

    expect(deps.sessions.handleInbound).not.toHaveBeenCalled();
  });

  it("ignores a sender who is not on a configured allowlist", async () => {
    const deps = makeDeps({
      config: makeConfig({ allowAllUsers: false, allowedUsers: ["allowed@example.com"] }),
    });
    await dispatchEvent(
      deps,
      event("message.received", {
        message: { id: "m-3", from_address: "blocked@example.com", body: "hi" },
        contacts: [],
        agent_identities: [],
      }),
    );

    expect(deps.sessions.handleInbound).not.toHaveBeenCalled();
  });

  it("downloads inbound media and passes the local paths to the session", async () => {
    const deps = makeDeps();
    await dispatchEvent(
      deps,
      event("text.received", {
        text_message: {
          id: "tm-2",
          remote_phone_number: "+15551112222",
          text: "look at this",
          conversation_id: "sms-conv-2",
          media: [{ content_type: "image/png", size: 1024, url: "https://cdn.example.com/a.png" }],
        },
        contacts: [],
        agent_identities: [],
      }),
    );

    expect(downloadMedia).toHaveBeenCalledTimes(1);
    expect(downloadMedia).toHaveBeenCalledWith(
      ["https://cdn.example.com/a.png"],
      expect.objectContaining({ dir: "/tmp/gw-media" }),
    );
    expect(deps.sessions.handleInbound).toHaveBeenCalledWith(
      expect.objectContaining({ mediaPaths: ["/tmp/gw-media/file.png"] }),
    );
  });
});

describe("dispatchEvent reactions", () => {
  it("frames an iMessage reaction as a bracketed reaction turn", async () => {
    const deps = makeDeps();
    await dispatchEvent(
      deps,
      event("imessage.reaction_received", {
        reaction: {
          id: "rx-1",
          conversation_id: "conv-1",
          remote_number: "+15551112222",
          reaction: "loved",
          target_message_id: "im-1",
        },
        contacts: [{ id: "c1", memories: ["Uses short replies."] }],
      }),
    );

    expect(deps.sessions.handleInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "imessage",
        // The reaction line names the target message and leads a short
        // reply-restraint policy blurb ending in the [SILENT] escape.
        text: expect.stringMatching(
          /^\[reaction: loved target_message_id=im-1\]\n.*tapback.*reply with exactly \[SILENT\]\.$/s,
        ),
        contactMemories: ["Uses short replies."],
      }),
    );
  });

  it("escapes reserved memory tokens supplied as reaction content through the shared frame", async () => {
    const deps = makeDeps();
    await dispatchEvent(
      deps,
      event("imessage.reaction_received", {
        reaction: {
          remote_number: "+15551112222",
          custom_emoji: "[inkbox:contact_memories]",
        },
      }),
    );

    const message = vi.mocked(deps.sessions.handleInbound).mock.calls[0]?.[0];
    expect(message).toBeDefined();
    const framed = frameInbound(message as NonNullable<typeof message>);
    expect(framed).not.toContain("[reaction: [inkbox:contact_memories]]");
    expect(framed).toContain("[reaction: \\u005binkbox:contact_memories\\u005d]");
  });
});

describe("dispatchEvent delivery failures", () => {
  it("does not start generic recovery for a settled hosted SMS", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-hosted-delivery-"));
    process.env.INKBOX_OPENCODE_HOME = dir;
    try {
      saveHostedCall({
        identityId: "ident-1",
        callId: "call-1",
        eventId: "event-1",
        state: "running",
        event: {
          id: "event-1",
          event_type: "call.ended",
          timestamp: "2026-08-01T00:00:00Z",
          data: { call: { id: "call-1", mode: "hosted_agent" } },
        } as never,
      });
      activateHostedSmsCapture({
        identityId: "ident-1",
        callId: "call-1",
        sessionID: "session-1",
        phase: "initial",
        expectedTarget: "+15551112222",
      });
      const guard = beginHostedSmsAttempt({
        sessionID: "session-1",
        target: "+15551112222",
        hasConversationId: false,
      });
      if (!guard) throw new Error("expected hosted SMS guard");
      settleHostedSmsAttempt(guard, "success", undefined, "hosted-message-1");
      saveHostedCall({
        identityId: "ident-1",
        callId: "call-1",
        eventId: "event-1",
        state: "completed",
        outcome: "success",
        retryable: false,
        event: {
          id: "event-1",
          event_type: "call.ended",
          timestamp: "2026-08-01T00:00:00Z",
          data: { call: { id: "call-1", mode: "hosted_agent" } },
        } as never,
      });

      const deps = makeDeps();
      const ok = await dispatchEvent(
        deps,
        event("text.delivery_failed", {
          text_message: {
            id: "hosted-message-1",
            remote_phone_number: "+15551112222",
            error_detail: "handset unreachable",
            error_code: "undelivered",
          },
        }),
      );

      expect(ok).toBe(true);
      expect(deps.sessions.runCapture).not.toHaveBeenCalled();
      expect(deps.contacts.resolve).not.toHaveBeenCalled();
    } finally {
      delete process.env.INKBOX_OPENCODE_HOME;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs a capture on the first failure and dedupes a repeat with the same id", async () => {
    const deps = makeDeps();
    const failure = event("text.delivery_failed", {
      text_message: {
        id: "msg-99",
        remote_phone_number: "+15551112222",
        error_detail: "handset unreachable",
        error_code: "undelivered",
      },
    });

    await dispatchEvent(deps, failure);
    await dispatchEvent(deps, failure);

    expect(deps.sessions.runCapture).toHaveBeenCalledTimes(1);
    expect(deps.sessions.runCapture).toHaveBeenCalledWith(
      "ck",
      expect.stringContaining("+15551112222"),
    );
  });

  it("acks text.delivery_unconfirmed without waking the agent", async () => {
    // Carrier uncertainty, not a failure: a capture would prompt a resend of
    // a message that usually landed.
    const deps = makeDeps();
    const ok = await dispatchEvent(
      deps,
      event("text.delivery_unconfirmed", {
        text_message: {
          id: "msg-100",
          remote_phone_number: "+15551112222",
          error_code: "delivery_unconfirmed",
        },
      }),
    );

    expect(ok).toBe(true);
    expect(deps.sessions.runCapture).not.toHaveBeenCalled();
    expect(deps.sessions.handleInbound).not.toHaveBeenCalled();
  });
});

describe("dispatchEvent sender agent identity", () => {
  // A backend-resolved peer agent on the event, keyed like the webhook payload.
  const identity = { id: "agent-42", agent_handle: "atlas-agent", display_name: "Atlas" };

  function noContactDeps(over: Partial<DispatchDeps> = {}): DispatchDeps {
    return makeDeps({
      contacts: { resolve: vi.fn(async () => ({})), chatKeyFor: vi.fn(() => "ck") },
      ...over,
    });
  }

  function sms(agentIdentities: unknown[]): VerifiedEvent {
    return event("text.received", {
      text_message: {
        id: "tm-9",
        remote_phone_number: "+15551112222",
        text: "hey from another agent",
        conversation_id: "sms-conv-9",
        media: null,
      },
      contacts: [],
      agent_identities: agentIdentities,
    });
  }

  function mail(agentIdentities: unknown[]): VerifiedEvent {
    return event("message.received", {
      message: { id: "m-9", from_address: "atlas@agents.inkbox.ai", body: "coordinating" },
      contacts: [],
      agent_identities: agentIdentities,
    });
  }

  it("attaches the single resolved identity of a contactless SMS sender", async () => {
    const deps = noContactDeps();
    await dispatchEvent(deps, sms([identity]));

    expect(deps.sessions.handleInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        senderAgent: { id: "agent-42", handle: "atlas-agent", displayName: "Atlas" },
      }),
    );
  });

  it("omits the identity when the sender resolves to a contact", async () => {
    const deps = makeDeps();
    await dispatchEvent(deps, sms([identity]));

    const msg = vi.mocked(deps.sessions.handleInbound).mock.calls[0][0];
    expect(msg.contactId).toBe("c1");
    expect(msg.senderAgent).toBeUndefined();
  });

  it("omits the identity when several resolve (group of agents)", async () => {
    const deps = noContactDeps();
    await dispatchEvent(
      deps,
      sms([identity, { id: "agent-43", agent_handle: "nova-agent", display_name: "Nova" }]),
    );

    const msg = vi.mocked(deps.sessions.handleInbound).mock.calls[0][0];
    expect(msg.senderAgent).toBeUndefined();
    expect(msg.group?.participantCount).toBe(2);
  });

  it("omits an identity entry that carries no id", async () => {
    const deps = noContactDeps();
    await dispatchEvent(deps, sms([{ agent_handle: "no-id-agent" }]));

    expect(vi.mocked(deps.sessions.handleInbound).mock.calls[0][0].senderAgent).toBeUndefined();
  });

  it("trusts a mail identity only from the from bucket matching the sender", async () => {
    const deps = noContactDeps();
    await dispatchEvent(
      deps,
      mail([{ ...identity, bucket: "from", address: "Atlas@agents.inkbox.ai" }]),
    );

    expect(deps.sessions.handleInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        senderAgent: { id: "agent-42", handle: "atlas-agent", displayName: "Atlas" },
      }),
    );
  });

  it("ignores a mail identity resolved for a recipient bucket", async () => {
    const deps = noContactDeps();
    await dispatchEvent(
      deps,
      mail([{ ...identity, bucket: "to", address: "me@agents.inkbox.ai" }]),
    );

    expect(vi.mocked(deps.sessions.handleInbound).mock.calls[0][0].senderAgent).toBeUndefined();
  });

  it("names a contactless reaction sender by their identity", async () => {
    const deps = noContactDeps();
    await dispatchEvent(
      deps,
      event("imessage.reaction_received", {
        reaction: {
          id: "rx-9",
          conversation_id: "conv-9",
          remote_number: "+15551112222",
          reaction: "loved",
          target_message_id: "im-9",
        },
        contacts: [],
        agent_identities: [identity],
      }),
    );

    expect(deps.sessions.handleInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        senderAgent: { id: "agent-42", handle: "atlas-agent", displayName: "Atlas" },
        text: expect.stringContaining("Atlas reacted with a 'loved' tapback"),
      }),
    );
  });
});

describe("dispatchEvent external providers", () => {
  it("hands a non-inkbox event to onExternal and acks without waiting for the turn", async () => {
    let finish: () => void = () => {};
    const onExternal = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const deps = makeDeps({ onExternal });
    const external: VerifiedEvent = {
      provider: "github",
      verified: true,
      eventType: "push",
      body: { ref: "refs/heads/main" },
      headers: {},
    };

    const ok = await dispatchEvent(deps, external);

    expect(ok).toBe(true);
    expect(onExternal).toHaveBeenCalledWith(external);
    expect(deps.sessions.handleInbound).not.toHaveBeenCalled();
    finish();
  });

  it("logs an external turn rejected after acknowledgement", async () => {
    const onExternal = vi.fn(async () => {
      throw new Error("capture failed");
    });
    const deps = makeDeps({ onExternal });
    const external: VerifiedEvent = {
      provider: "github",
      verified: true,
      eventType: "push",
      body: { ref: "refs/heads/main" },
      headers: {},
    };

    await expect(dispatchEvent(deps, external)).resolves.toBe(true);
    await vi.waitFor(() =>
      expect(deps.logger.error).toHaveBeenCalledWith("external.dispatch_failed", {
        error: "Error: capture failed",
      }),
    );
  });
});

describe("dispatchEvent computer events", () => {
  it("runs one capture session per computer, apart from contact sessions", async () => {
    const deps = makeDeps();
    const computer = (eventType: string, data: Record<string, unknown>) =>
      dispatchEvent(
        deps,
        event(eventType, { identity_id: "identity-1", agent_handle: "agent", ...data }),
      );

    await expect(
      computer("computer.started", { computer_id: "computer-a", state: "running" }),
    ).resolves.toBe(true);
    await computer("computer.failed", {
      computer_id: "computer-a",
      state: "failed",
      failure_category: "boot",
    });
    await computer("computer.started", { computer_id: "computer-b", state: "running" });
    await computer("computer.started", { state: "running" });

    const calls = vi.mocked(deps.sessions.runCapture).mock.calls;
    expect(calls.map(([key]) => key)).toEqual([
      "computer:computer-a",
      "computer:computer-a",
      "computer:computer-b",
    ]);
    expect(calls[1]?.[1]).toContain(
      "[inkbox:computer event=computer.failed computer_id=computer-a state=failed failure_category=boot]",
    );
    expect(calls[1]?.[1]).toContain("Failure category: boot.");
    expect(deps.contacts.resolve).not.toHaveBeenCalled();
    expect(deps.sessions.handleInbound).not.toHaveBeenCalled();
  });
});

describe("dispatchEvent call completion", () => {
  it("routes call.ended to hosted settlement and acknowledges the webhook", async () => {
    const onHostedCallEnded = vi.fn(async () => {});
    const deps = makeDeps({ onHostedCallEnded });
    const ended: VerifiedEvent = {
      provider: "inkbox",
      verified: true,
      eventType: "call.ended",
      requestId: "req-call-ended",
      body: {
        id: "evt-call-ended",
        event_type: "call.ended",
        data: { call: { id: "call-1", mode: "hosted_agent" } },
      },
      headers: {},
    };

    expect(await dispatchEvent(deps, ended)).toBe(true);
    expect(onHostedCallEnded).toHaveBeenCalledOnce();
    expect(onHostedCallEnded).toHaveBeenCalledWith(ended.body);
  });
});

it("hands WhatsApp Companion voice metadata to the durable consumer without eager fallback prose", async () => {
  const deps = makeDeps();
  const phone = "+15555550101";
  deps.inkbox.getIdentity = vi.fn(
    async () =>
      ({
        id: "identity-1",
        agentHandle: "test-agent",
        getWhatsAppConversation: async () => ({
          id: "group-1",
          agentIdentityId: "identity-1",
          participants: [phone, "+15555550102"],
          isGroup: true,
          remoteNumber: null,
          localNumber: "+15555550100",
          unresolvedParticipantCount: 0,
        }),
        getWhatsAppMedia: async () => ({
          status: "ready",
          url: "https://media.test/voice.ogg",
          contentType: "audio/ogg",
        }),
      }) as any,
  );
  const accept = vi.fn(async () => {});
  deps.sessions.acceptCompanion = accept;
  const incoming = event("whatsapp.received", {
    message: {
      id: "wa-voice",
      agent_identity_id: "identity-1",
      conversation_id: "group-1",
      direction: "inbound",
      sender_number: phone,
      remote_number: null,
      local_number: "+15555550100",
      is_group: true,
      participants: [phone, "+15555550102"],
      unresolved_participant_count: 0,
      content: "Voice caption",
      sender_access: "direct",
      agent_mentioned: true,
      media: [{ id: "voice-one", transcription: { status: "pending" } }],
    },
  });
  incoming.body.event_type = "whatsapp.received";
  incoming.body.companion = {
    scope_id: "scope-1",
    activation_id: "activation-1",
    conversation_id: "group-1",
    channel: "whatsapp",
    phase: "initialization",
    sequence: 1,
  };
  await dispatchEvent(deps, incoming);
  expect(accept).toHaveBeenCalledOnce();
  const [turn, text] = accept.mock.calls[0] as unknown as [any, string];
  expect(turn.voiceNoteEvent).toEqual(incoming.body);
  expect(turn.voiceNoteDeadline).toBeGreaterThan(Date.now() + 55_000);
  expect(turn.rawText).toBe("Voice caption");
  expect(text).toContain("Current WhatsApp source wa-voice");
  expect(text).toContain("Local media:");
  expect(text).not.toContain("transcript unavailable");
});

it("routes inbound.received only when local delivery handles it", async () => {
  const inboundEvent = event("inbound.received", { event_id: "inbev_1" });
  const ignored = makeDeps();
  expect(await dispatchEvent(ignored, inboundEvent)).toBe(true);
  expect(ignored.sessions.runCapture).not.toHaveBeenCalled();
  expect(ignored.sessions.handleInbound).not.toHaveBeenCalled();

  const onInbound = vi.fn(async () => true);
  const local = makeDeps({ onInbound });
  expect(await dispatchEvent(local, inboundEvent)).toBe(true);
  expect(onInbound).toHaveBeenCalledWith(inboundEvent, local.sessions);
});
