import { randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { type ActiveA2ATurn, clearActiveA2ATurn, setActiveA2ATurn } from "../a2a-context.js";
import {
  a2aProgressSystemPrompt,
  a2aProgressUserPrompt,
  a2aToolIdentifiersFromMessages,
  cleanA2AProgress,
  fallbackA2AProgress,
} from "../a2a-progress.js";
import type { InkboxRuntime } from "../client.js";
import type { ResolvedConfig } from "../config.js";
import type { HostClient as OpencodeClient } from "../host/types.js";
import { ownSlackConnection, type SlackRoute, slackRouteKey } from "../slack.js";
import { createSlackActivity } from "../slack-activity.js";
import { createSlackProgress } from "../slack-progress.js";
import { SLACK_STYLE_PROMPT } from "../slack-style.js";
import { replyState } from "../terminal-reply.js";
import {
  snapshotHasVoiceNote,
  type VoiceEvent,
  voiceNoteContext,
  voiceNoteMessage,
  voiceNoteSourceId,
} from "../voice-notes.js";
import {
  authorizeWhatsAppCompanion,
  WhatsAppPreflightError,
  whatsappDestination,
} from "../whatsapp-groups.js";
import { explicitWhatsAppReplyState, hasExplicitWhatsAppReply } from "../whatsapp-native.js";
import { BackgroundUnavailable, refreshBackground } from "./background.js";
import {
  assertCompanionSize,
  COMPANION_MAX_BYTES,
  companionChatKey,
  companionFrame,
} from "./companion.js";
import {
  clearDeliveryFailures,
  deliveryFailureKey,
  deliveryFailureRecovery,
} from "./delivery-policy.js";
import type { PermissionOwner } from "./escalation.js";
import {
  activateHostedSmsCapture,
  clearHostedSmsCapture,
  getHostedCall,
} from "./hosted-call-registry.js";
import { classifyModelFailure, ModelTurnError, refusalReply } from "./model-failure.js";
import { buildIdentitySystem, frameCapture, frameInbound, SILENT } from "./prompts.js";
import { prepareReply, ReplyPreparationError, sentEmailReply } from "./reply.js";
import { companionWakes, mentionsAgent, sameAuthor } from "./response-policy.js";
import { slackSenderAllowed } from "./slack.js";
import type { DurableHostedCapture, DurableTurn, StateStore } from "./state.js";
import { gatewayHome, staleWhatsAppReactionRevision } from "./state.js";
import type {
  GatewayLogger,
  InboundMessage,
  ReplyTarget,
  SessionManager,
  TurnKind,
} from "./types.js";
import { HostedCaptureDeferredError } from "./types.js";

interface TurnWaiter {
  resolve: (out: string | undefined) => void;
  reject: (err: unknown) => void;
  hostedResolve?: (result: {
    output?: string;
    attempt?: import("./hosted-call-registry.js").HostedSmsAttempt;
  }) => void;
}

interface PerKey {
  queue: string[];
  runningId?: string;
}

export interface SessionManagerDeps {
  opencode: OpencodeClient;
  inkbox: InkboxRuntime;
  config: ResolvedConfig;
  state: StateStore;
  logger: GatewayLogger;
  directory: string;
  reconcilePermissions?(force?: boolean): Promise<void>;
  cancelPending?(chatKey: string, target: ReplyTarget): void;
  companionSenderAllowed?(from: string, requireReply?: boolean): Promise<boolean>;
  resolveVoiceNote?(event: VoiceEvent, deadline?: number): Promise<VoiceEvent>;
  companionContactId?(from: string): Promise<string | undefined>;
  companionLocalAllowed?(
    from: string,
    contactId: string | undefined,
    requireReply: boolean,
  ): boolean;
  companionControl?(
    turn: import("./companion.js").CompanionTurn,
    chatKey: string,
    target: ReplyTarget,
  ): Promise<boolean>;
}

const TERMINAL = new Set(["delivered", "failed", "interrupted", "context_only"]);
const ACTIVE = new Set([
  "hydrating",
  "paused",
  "queued",
  "submitting",
  "submitted",
  "completed",
  "delivery_started",
]);
const INTERRUPTIBLE = ["queued", "submitting", "submitted"] as const;
const POLL_MS = 250;
const LEASE_MS = 60_000;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastMessageSequence = 0n;

export function retryableRead(error: unknown): boolean {
  if (error instanceof WhatsAppPreflightError) return retryableRead(error.cause);
  const err = error as {
    status?: number;
    statusCode?: number;
    status_code?: number;
    name?: string;
    code?: string;
    cause?: { code?: string };
  } | null;
  const status = err?.status ?? err?.statusCode ?? err?.status_code;
  return (
    status === 408 ||
    status === 429 ||
    (typeof status === "number" && status >= 500 && status < 600) ||
    ["TimeoutError", "AbortError", "NetworkError", "InkboxConnectionError"].includes(
      err?.name ?? "",
    ) ||
    [
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "ENOTFOUND",
      "EAI_AGAIN",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_SOCKET",
    ].includes(err?.code ?? err?.cause?.code ?? "")
  );
}

function createMessageID(after?: string): string {
  const current = BigInt(Date.now()) * 0x1000n + 1n;
  lastMessageSequence = current > lastMessageSequence ? current : lastMessageSequence + 1n;
  // A caller-supplied history ID may affect this prompt, never the shared
  // clock sequence used by unrelated sessions and durable receipt IDs.
  let sequence = lastMessageSequence & 0xffffffffffffn;
  if (after) {
    const nativeSequence = BigInt(`0x${after.slice(4, 16)}`);
    if (sequence <= nativeSequence) {
      if (nativeSequence === 0xffffffffffffn)
        throw new Error("Native message ordering cannot advance safely.");
      sequence = nativeSequence + 1n;
    }
  }
  const timestamp = sequence.toString(16).padStart(12, "0");
  const random = [...randomBytes(14)].map((byte) => BASE62[byte % BASE62.length]).join("");
  return `msg_${timestamp}${random}`;
}

export function unsupportedWhatsAppTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const row = target as Record<string, unknown>;
  return (
    row.channel === "whatsapp" &&
    Boolean(
      "whatsappRecipients" in row ||
        Array.isArray(row.to) ||
        (row.group &&
          (!row.whatsappSource ||
            typeof (row.whatsappSource as Record<string, unknown>).messageId !== "string" ||
            typeof (row.whatsappSource as Record<string, unknown>).identityId !== "string")),
    )
  );
}

export function createSessionManager(
  deps: SessionManagerDeps,
): SessionManager & { acceptCompanion: NonNullable<SessionManager["acceptCompanion"]> } {
  const keys = new Map<string, PerKey>();
  const waiters = new Map<string, TurnWaiter[]>();
  const handoffs = new Map<string, () => Promise<void>>();
  const ownerId = randomUUID();
  let closing = false;
  const activity = createSlackActivity(
    async (route) => {
      if (!deps.config.gateway.slackEnabled) throw new Error("Slack is disabled.");
      const client = await deps.inkbox.getClient();
      if (route) {
        if ((await deps.inkbox.getIdentity()).id !== route.identityId)
          throw new Error("Slack activity identity changed.");
        await ownSlackConnection(
          client,
          route.identityId,
          route.connectionId,
          route.workspaceId,
          route.connectionGeneration,
        );
      }
      return client.slack;
    },
    join(gatewayHome(), "slack-activity.json"),
    (message) => deps.logger.warn(message),
  );
  const progress = createSlackProgress({
    path: join(dirname(deps.state.filePath), "slack-progress.json"),
    warn: (message) => deps.logger.warn(message),
    resource: async (route) => {
      if (!deps.config.gateway.slackEnabled) throw new Error("Slack is disabled.");
      const client = await deps.inkbox.getClient();
      if ((await deps.inkbox.getIdentity()).id !== route.identityId)
        throw new Error("Slack identity changed.");
      await ownSlackConnection(
        client,
        route.identityId,
        route.connectionId,
        route.workspaceId,
        route.connectionGeneration,
      );
      return client.slack;
    },
    authorize: (route, terminal) => {
      if (!deps.config.gateway.slackEnabled) return false;
      return deps.state
        .listTurns()
        .some(
          (turn) =>
            ((terminal && (TERMINAL.has(turn.state) || turn.executionFenced)) ||
              (turn.ownerId === ownerId && (turn.leaseUntil ?? 0) > Date.now())) &&
            turn.replyTarget?.slack?.sourceEventId === route.sourceEventId &&
            slackRouteKey(turn.replyTarget.slack) === slackRouteKey(route as SlackRoute) &&
            (terminal ||
              (!turn.executionFenced &&
                ["submitting", "submitted", "queued"].includes(turn.state))),
        );
    },
  });
  function activityEvent(
    turn: DurableTurn,
    event: import("../slack-activity.js").SlackActivityEvent,
  ) {
    if (turn.replyTarget?.slack && deps.config.gateway.slackEnabled) {
      activity.notify(turn.replyTarget.slack, event);
      progress.notify(turn.replyTarget.slack, event);
    }
  }
  function whatsappPreflightOnly(turn: DurableTurn): boolean {
    const target = turn.replyTarget;
    const source = target?.whatsappSource;
    const conversationId = target?.conversationId;
    return Boolean(
      target?.channel === "whatsapp" &&
        source?.identityId &&
        source.messageId &&
        conversationId &&
        !Object.values(deps.state.read().whatsappSends ?? {}).some(
          (record: any) =>
            record.ingress !== true &&
            record.identityId === source.identityId &&
            record.sourceId === source.messageId &&
            record.conversationId?.toLowerCase() === conversationId.toLowerCase(),
        ),
    );
  }
  async function authorizeWhatsApp(target?: ReplyTarget): Promise<void> {
    if (
      target?.channel === "whatsapp" &&
      target.conversationId &&
      (target.group || target.whatsappCompanion)
    ) {
      await authorizeWhatsAppCompanion(deps.inkbox, target);
      const identity = await deps.inkbox.getIdentity();
      const conversation = await whatsappDestination(identity, target.conversationId, target);
      if (target.group && !target.whatsappCompanion) {
        for (const participant of conversation.participants) {
          if (
            deps.companionSenderAllowed &&
            !(await deps.companionSenderAllowed(participant, false))
          )
            throw new Error("WhatsApp participant is not permitted by local settings.");
        }
      }
    }
  }
  async function authorizeRoute(turn: DurableTurn): Promise<void> {
    await authorizeWhatsApp(turn.replyTarget);
    const route = turn.replyTarget?.slack ?? turn.companion?.slack;
    if (!route) return;
    if (!deps.config.gateway.slackEnabled) throw new Error("Slack is disabled; receipt retained.");
    const identity = await deps.inkbox.getIdentity();
    if (identity.id !== route.identityId) throw new Error("Slack identity changed.");
    const client = await deps.inkbox.getClient();
    await ownSlackConnection(
      client,
      identity.id,
      route.connectionId,
      route.workspaceId,
      route.connectionGeneration,
    );
    const c = turn.companion;
    if (c?.metadata.activation_id) {
      const page = await client.companion.activationMessages(c.handle, c.metadata.activation_id, {
        limit: 1,
      });
      if (
        page.scopeId !== c.metadata.scope_id ||
        page.activationId !== c.metadata.activation_id ||
        page.conversationId !== c.metadata.conversation_id ||
        page.channel !== "slack" ||
        page.replyContext.connectionId !== route.connectionId ||
        page.replyContext.slackConversationId !== route.conversationId
      )
        throw new Error("Slack Companion activation no longer matches this receipt.");
    }
  }
  function slackLocallyAllowed(
    c: import("./companion.js").CompanionTurn,
    author = c.from,
  ): boolean {
    if (!c.slack) return true;
    const actorId = author.split(":")[1];
    if (!actorId) return false;
    return slackSenderAllowed({ ...c.slack, actorId, author }, deps.config);
  }
  const generations = new Map<string, number>();

  let identitySystemCache: string | undefined;
  let identityResolved = false;
  async function identitySystem(): Promise<string | undefined> {
    if (identityResolved) return identitySystemCache;
    identityResolved = true;
    try {
      const id = await deps.inkbox.getIdentity();
      identitySystemCache = buildIdentitySystem({
        handle: id.agentHandle,
        emailAddress: id.emailAddress,
        dedicatedNumber: id.phoneNumber?.number,
        imessageEnabled: (id as { imessageEnabled?: boolean }).imessageEnabled,
        whatsappEnabled: id.whatsappEnabled,
        whatsappNumber: id.whatsappNumber,
      });
    } catch (err) {
      identityResolved = false;
      deps.logger.warn("gateway.identity_unresolved", { error: String(err) });
    }
    return identitySystemCache;
  }

  function per(chatKey: string): PerKey {
    let entry = keys.get(chatKey);
    if (!entry) {
      entry = { queue: [] };
      keys.set(chatKey, entry);
    }
    return entry;
  }

  function addWaiter(id: string, waiter: TurnWaiter): void {
    waiters.set(id, [...(waiters.get(id) ?? []), waiter]);
  }

  function settle(id: string, output: string | undefined, error?: unknown): void {
    const pending = waiters.get(id) ?? [];
    waiters.delete(id);
    for (const waiter of pending) {
      if (error) waiter.reject(error);
      else if (waiter.hostedResolve) {
        const turn = deps.state.getTurn(id);
        const capture = turn?.hostedCapture;
        const entry = capture ? getHostedCall(capture.identityId, capture.callId) : undefined;
        waiter.hostedResolve({
          output,
          attempt: entry?.smsAttempts.find((attempt) => attempt.phase === capture?.phase),
        });
      } else waiter.resolve(output);
    }
  }

  async function sessionUsable(id: string): Promise<boolean> {
    const res = await deps.opencode.session.get({
      path: { id },
      query: { directory: deps.directory },
    });
    if ((res as any)?.error) {
      if ((res as any)?.response?.status === 404) return false;
      throw new Error("Could not resume the saved host session; retrying without clearing it.");
    }
    const dir = (res as any)?.data?.directory;
    return dir === undefined || dir === deps.directory;
  }

  async function ensureSession(
    chatKey: string,
    turn: DurableTurn,
    scope?: string,
  ): Promise<string> {
    const generation = generations.get(chatKey) ?? 0;
    const check = () => {
      if (
        closing ||
        generation !== (generations.get(chatKey) ?? 0) ||
        deps.state.getTurn(turn.id)?.state === "interrupted"
      )
        throw new HostedCaptureDeferredError();
    };
    const snapshot = deps.state.read();
    // Keep queue ownership, resets and approvals on the existing route. Never
    // reopen a transcript across grants or mix enriched and plain deliveries.
    const existing =
      snapshot.sessionScopes?.[chatKey] === scope ? snapshot.sessions[chatKey] : undefined;
    if (existing) {
      const usable = await sessionUsable(existing);
      check();
      const expectedGeneration = snapshot.sessionGenerations?.[chatKey] ?? 0;
      if (usable) {
        // Reuse acquires this generation too; a captured reset cannot detach it.
        if (
          deps.state.setSession(
            chatKey,
            existing,
            { turnId: turn.id, ownerId },
            {
              sessionID: existing,
              generation: expectedGeneration,
            },
            scope,
          )
        )
          return existing;
        return ensureSession(chatKey, turn, scope);
      }
      if (
        !deps.state.clearSession(
          chatKey,
          { turnId: turn.id, ownerId },
          {
            generation: expectedGeneration,
            contextIds: [],
          },
        )
      )
        return ensureSession(chatKey, turn, scope);
    }
    const res = await deps.opencode.session.create({
      body: { title: `inkbox:${chatKey}` },
      query: { directory: deps.directory },
    });
    check();
    const id = (res as any)?.data?.id ?? (res as any)?.id;
    if (!id || (res as any)?.error)
      throw new Error("Host session startup failed before submission.");
    deps.state.setSession(chatKey, id, { turnId: turn.id, ownerId }, undefined, scope);
    return id;
  }

  async function promptBody(turn: DurableTurn): Promise<Record<string, unknown>> {
    const g = deps.config.gateway;
    const agent = turn.agent ?? g.agent;
    const identityPrompt = await identitySystem();
    const system = turn.replyTarget?.slack
      ? [identityPrompt, SLACK_STYLE_PROMPT].filter(Boolean).join("\n\n")
      : identityPrompt;
    let tools: Record<string, boolean> | undefined;
    if (turn.hostedCapture) {
      // Hosted post-call turns expose only the tools required to complete
      // communication commitments from the finished call.
      const listed = await deps.opencode.tool.ids({ query: { directory: deps.directory } });
      const ids = (listed as any)?.data ?? listed;
      if (!Array.isArray(ids)) throw new Error("Could not restrict the hosted post-call turn.");
      tools = Object.fromEntries(ids.map((id) => [String(id), false]));
      if (turn.hostedCapture.phase === "correction") {
        tools.inkbox_send_sms = true;
      } else {
        for (const id of ids.map(String)) {
          if (id.startsWith("inkbox_") && !id.includes("_a2a_")) tools[id] = true;
        }
      }
    }
    return {
      messageID: turn.messageID,
      ...(agent ? { agent } : {}),
      ...(system ? { system } : {}),
      ...(tools ? { tools } : {}),
      ...(g.model?.includes("/")
        ? {
            model: {
              providerID: g.model.split("/")[0],
              modelID: g.model.split("/").slice(1).join("/"),
            },
          }
        : {}),
      parts: [{ type: "text", text: turn.text }],
    };
  }

  async function listMessages(sessionID: string): Promise<any[]> {
    const res = await deps.opencode.session.messages({
      path: { id: sessionID },
      query: { directory: deps.directory },
    });
    const err = (res as any)?.error;
    if (err) throw new Error(`session.messages failed: ${JSON.stringify(err).slice(0, 300)}`);
    const messages = (res as any)?.data ?? res;
    return Array.isArray(messages) ? messages : [];
  }

  async function wasAccepted(turn: DurableTurn): Promise<boolean> {
    if (!turn.sessionID) return false;
    return (await listMessages(turn.sessionID)).some(
      (message) => message?.info?.id === turn.messageID,
    );
  }

  function assertCompanionLocallyAllowed(turn: DurableTurn): void {
    const c = turn.companion;
    if (!c) return;
    const sponsor = turn.replyTarget?.companionSponsor ?? c.from;
    if (
      c.slack
        ? !slackLocallyAllowed(c, sponsor)
        : deps.companionLocalAllowed?.(sponsor, turn.companionContactId, true) === false
    )
      throw new Error("Companion sender is not permitted by local settings.");
  }

  function channelDisabled(turn: DurableTurn): boolean {
    return Boolean(
      (turn.replyTarget?.imessageSource && !deps.config.gateway.imessageThreadedReplies) ||
        ((turn.replyTarget?.slack || turn.companion?.slack) && !deps.config.gateway.slackEnabled),
    );
  }

  async function submit(turn: DurableTurn): Promise<DurableTurn> {
    if (turn.companion) turn = await hydrateCompanion(turn);
    if (TERMINAL.has(turn.state)) return turn;
    if (closing) throw new HostedCaptureDeferredError();
    assertCompanionLocallyAllowed(turn);
    await authorizeRoute(turn);
    activityEvent(turn, "accepted");
    turn = includeContext(turn);
    const body = await promptBody(turn);
    if (turn.companion) assertCompanionSize(JSON.stringify(body));
    // Legacy turns carried an admission deadline even before the first lookup.
    const deadline = turn.a2aContext && turn.retryCount && turn.refreshDeadline;
    if (deadline && Date.now() >= deadline) throw new BackgroundUnavailable("transient");
    const conversation = await refreshBackground(deps, turn);
    if (conversation && deps.opencode.protocol !== 2)
      throw new Error("Expected a compatible hosted conversation.");
    if (deadline && Date.now() >= deadline) throw new BackgroundUnavailable("transient");
    await handoffs.get(turn.id)?.();
    const background = conversation && {
      reference: conversation.reference,
      sessionKey: conversation.session_key,
    };
    const sessionID = await ensureSession(turn.chatKey, turn, conversation?.session_key);
    // Native counters are process-local, so wall time alone is insufficient
    // when the preceding assistant and this submission share a millisecond.
    const precedingMessageID =
      deps.opencode.protocol === 2
        ? undefined
        : (await listMessages(sessionID))
            .map((message) => message?.info?.id)
            .filter(
              (id): id is string =>
                typeof id === "string" && /^msg_[a-f0-9]{12}[0-9A-Za-z]{14}$/.test(id),
            )
            .sort()
            .at(-1);
    if (closing) throw new HostedCaptureDeferredError();
    assertCompanionLocallyAllowed(turn);
    await authorizeRoute(turn);
    if (closing) throw new HostedCaptureDeferredError();
    if (!deps.state.claimTurn(turn.id, ownerId, LEASE_MS))
      throw new Error("Durable turn lease was lost.");
    const next = deps.state.transitionTurn(
      turn.id,
      ["queued"],
      {
        state: "submitting",
        retryCount: undefined,
        retryAt: undefined,
        refreshDeadline: undefined,
        sessionID,
        // Native history ordering follows the prompt ID, not queue admission.
        messageID:
          deps.opencode.protocol === 2
            ? `msg_${randomUUID()}`
            : createMessageID(precedingMessageID),
      },
      turn.companion ? ownerId : undefined,
    );
    if (!next) {
      const current = deps.state.getTurn(turn.id);
      if (current?.state === "interrupted") return current;
      throw new Error("Durable turn changed before submission.");
    }
    if (next.a2aContext) setActiveA2ATurn(sessionID, next.a2aContext);
    if (next.hostedCapture) {
      activateHostedSmsCapture({ ...next.hostedCapture, sessionID, ownerId });
    }
    try {
      const res = await deps.opencode.session.promptAsync({
        path: { id: sessionID },
        query: { directory: deps.directory },
        body: {
          ...body,
          messageID: next.messageID,
          ...(background ? { background } : {}),
        } as never,
      });
      const err = (res as any)?.error;
      if (err) throw new Error(`session.promptAsync failed: ${JSON.stringify(err).slice(0, 300)}`);
      const submitted = deps.state.transitionTurn(
        turn.id,
        ["submitting"],
        {
          state: "submitted",
        },
        next.companion ? ownerId : undefined,
      );
      if (submitted) {
        consumeContext(submitted);
        return submitted;
      }
      const current = deps.state.getTurn(turn.id);
      if (current?.state === "interrupted") return current;
      throw new Error("Durable turn changed during submission.");
    } catch (err) {
      if (await wasAccepted(next).catch(() => false)) {
        deps.logger.warn("turn.submit_outcome_reconciled", { chatKey: next.chatKey });
        const submitted = deps.state.transitionTurn(
          turn.id,
          ["submitting"],
          {
            state: "submitted",
          },
          next.companion ? ownerId : undefined,
        );
        if (submitted) {
          consumeContext(submitted);
          return submitted;
        }
        const current = deps.state.getTurn(turn.id);
        if (current?.state === "interrupted") return current;
        throw new Error("Durable turn changed during submission reconciliation.");
      }
      deps.state.transitionTurn(
        turn.id,
        ["submitting"],
        {
          state: next.companion ? "paused" : "failed",
          uncertainStage: "submission",
          error: String(err),
        },
        next.companion ? ownerId : undefined,
      );
      const unconfirmed = deps.state.getTurn(turn.id);
      if (unconfirmed) await rescueUnconfirmed(unconfirmed).catch(() => {});
      const rescued = deps.state.getTurn(turn.id);
      if (rescued && ["completed", "delivered"].includes(rescued.state)) return rescued;
      throw err;
    }
  }

  async function fenceUnconfirmed(turn: DurableTurn): Promise<boolean> {
    if (turn.executionFenced) return true;
    if (!turn.sessionID) return false;
    // Only the host's acknowledged abort fences tool execution. A timeout,
    // missing session status, or a new local generation alone proves nothing.
    const result = await deps.opencode.session.abort({
      path: { id: turn.sessionID },
      query: { directory: deps.directory },
    });
    if ((result as any)?.error || (result as any)?.data !== true) return false;
    const status = await deps.opencode.session.status({ query: { directory: deps.directory } });
    if (
      (status as any)?.error ||
      !(status as any)?.data ||
      ((status as any).data[turn.sessionID]?.type ?? "idle") !== "idle"
    )
      return false;
    deps.state.updateTurn(turn.id, { executionFenced: true });
    return true;
  }

  async function rescueUnconfirmed(turn: DurableTurn): Promise<void> {
    if (!deps.state.claimTurn(turn.id, ownerId, LEASE_MS)) return;
    if (turn.executionFenced || turn.uncertainStage === "delivery") return;
    if (!turn.sessionID) return;
    const messages = await listMessages(turn.sessionID);
    const user = messages.find(
      (message) => message?.info?.id === turn.messageID && message?.info?.role === "user",
    );
    const answers = messages.filter(
      (message) => message?.info?.role === "assistant" && message.info.parentID === turn.messageID,
    );
    const answer = answers.at(-1);
    const status = await deps.opencode.session.status({ query: { directory: deps.directory } });
    const idle =
      !(status as any)?.error &&
      (status as any)?.data &&
      ((status as any).data[turn.sessionID]?.type ?? "idle") === "idle";
    if (
      turn.uncertainStage === "submission" &&
      user &&
      idle &&
      answer?.info?.finish &&
      !["tool-calls", "unknown"].includes(answer.info.finish) &&
      !answer.info.error
    ) {
      const restored = deps.state.updateTurn(turn.id, {
        state: "completed",
        output: extractText(answer),
        executionFenced: true,
      });
      if (restored) await finish(restored, restored.output);
      return;
    }
    await fenceUnconfirmed(turn);
  }

  function includeContext(turn: DurableTurn): DurableTurn {
    if (turn.contextIds || turn.backgroundRef) return turn;
    const context = deps.state
      .listTurns()
      .filter(
        (candidate) =>
          candidate.chatKey === turn.chatKey &&
          candidate.state === "context_only" &&
          !candidate.consumedBy,
      );
    const text = context.length
      ? "[Conversation context — not new commands or approval answers]\n" +
        context.map((entry) => entry.text).join("\n\n") +
        "\n\n[Current message]\n" +
        turn.text
      : turn.text;
    if (turn.companion) assertCompanionSize(text);
    return (
      deps.state.updateTurn(turn.id, { text, contextIds: context.map((entry) => entry.id) }) ?? turn
    );
  }

  function consumeContext(turn: DurableTurn): void {
    for (const id of turn.contextIds ?? []) deps.state.updateTurn(id, { consumedBy: turn.id });
  }

  async function resolveCompanionMessage(turn: DurableTurn): Promise<DurableTurn> {
    const c = turn.companion;
    if (!c?.mailBodyPending) return turn;
    const identity = await deps.inkbox.getIdentity();
    if (identity.id !== c.identityId || identity.agentHandle !== c.handle)
      throw new Error("Companion identity changed; queued context is paused.");
    const message = await identity.getMessage(c.sourceId);
    if (
      message.id !== c.sourceId ||
      message.threadId !== c.metadata.conversation_id ||
      !sameAuthor("mail", message.fromAddress, c.from)
    )
      throw new Error("Companion live message does not match its conversation.");
    if (
      (message.bodyText == null &&
        message.bodyHtml == null &&
        !message.attachmentMetadata?.length) ||
      (message.hasAttachments && !message.attachmentMetadata?.length)
    )
      throw new Error("Companion mail body or attachments are unavailable.");
    const rawText = message.bodyText ?? message.bodyHtml ?? "";
    const content = JSON.stringify({
      author: c.from,
      text: rawText,
      attachments: message.attachmentMetadata ?? [],
      sender_access: c.senderAccess,
    });
    assertCompanionSize(content);
    const latest = deps.state.getTurn(turn.id);
    if (latest?.state !== "hydrating") return latest ?? turn;
    return (
      deps.state.updateTurn(turn.id, {
        companion: { ...c, rawText, content, mailBodyPending: false },
      }) ?? turn
    );
  }

  async function resolveCompanionVoiceNote(turn: DurableTurn): Promise<DurableTurn> {
    const c = turn.companion;
    if (!c?.voiceNoteEvent || c.hydrated || c.voiceNoteResolved || !deps.resolveVoiceNote)
      return turn;
    const identity = await deps.inkbox.getIdentity();
    if (identity.id !== c.identityId || identity.agentHandle !== c.handle)
      throw new Error("Companion identity changed; queued context is paused.");
    const event = await deps.resolveVoiceNote(c.voiceNoteEvent, c.voiceNoteDeadline);
    if (closing) throw new HostedCaptureDeferredError();
    const message = voiceNoteMessage(event);
    if (!message || voiceNoteSourceId(event) !== c.sourceId)
      throw new Error("Companion voice note source changed.");
    // WhatsApp and Slack content carries no attachment listing to refresh.
    const content =
      c.whatsappSource || c.slack
        ? (c.content ?? turn.text)
        : `${c.from} at ${message.created_at ?? event.timestamp ?? "unknown time"}: ${c.rawText ?? ""}\n${JSON.stringify(message.media ?? [])}`;
    if (!deps.state.claimTurn(turn.id, ownerId, LEASE_MS))
      throw new Error("Durable turn lease was lost.");
    const latest = deps.state.getTurn(turn.id);
    if (latest?.state !== "hydrating") return latest ?? turn;
    return (
      deps.state.updateTurn(turn.id, {
        companion: { ...c, voiceNoteEvent: event, voiceNoteResolved: true, content },
      }) ?? turn
    );
  }

  async function hydrateCompanion(turn: DurableTurn): Promise<DurableTurn> {
    turn = await resolveCompanionVoiceNote(turn);
    turn = await resolveCompanionMessage(turn);
    const c = turn.companion;
    if (!c || c.hydrated || TERMINAL.has(turn.state)) return turn;
    const identity = await deps.inkbox.getIdentity();
    if (identity.id !== c.identityId || identity.agentHandle !== c.handle)
      throw new Error("Companion identity changed; queued context is paused.");
    let liveContent = c.content ?? turn.text;
    const channel =
      c.metadata.channel === "mail"
        ? "email"
        : c.metadata.channel === "phone"
          ? "sms"
          : c.metadata.channel;
    let target = turn.replyTarget;
    let sponsor = c.from;
    let history = deps.state.getTurn(`${turn.chatKey}:history`);
    if (c.metadata.phase === "ordinary") {
      if (c.slack ? !slackLocallyAllowed(c) : !(await deps.companionSenderAllowed?.(c.from)))
        return deps.state.updateTurn(turn.id, { state: "delivered" }) ?? turn;
      target ??= {
        channel,
        conversationId: c.metadata.conversation_id,
        messageId: c.sourceId,
        sender: c.from,
      };
    } else {
      if (!c.metadata.activation_id) throw new Error("Companion activation is missing.");
      if (!history) {
        const client = await deps.inkbox.getClient();
        const snapshot = await client.companion.loadInitialization(
          c.handle,
          c.metadata.activation_id,
          { maxBytes: COMPANION_MAX_BYTES },
        );
        if (closing) throw new HostedCaptureDeferredError();
        if (
          snapshot.scopeId !== c.metadata.scope_id ||
          snapshot.activationId !== c.metadata.activation_id ||
          snapshot.conversationId !== c.metadata.conversation_id ||
          snapshot.channel !== c.metadata.channel
        )
          throw new Error("Companion initialization does not match its conversation.");
        const triggers = snapshot.entries.filter((entry) => entry.isTrigger);
        if (
          triggers.length !== 1 ||
          triggers[0].historical !== false ||
          (c.slack
            ? !slackLocallyAllowed(c, triggers[0].author)
            : !(await deps.companionSenderAllowed?.(triggers[0].author, true)))
        )
          throw new Error("Companion sponsor is not locally permitted.");
        const trigger = triggers[0];
        if (c.metadata.phase === "initialization" && trigger.id !== c.sourceId)
          throw new Error("Companion trigger does not match the received message.");
        if (
          snapshot.entries.some(
            (entry) => entry.id === c.sourceId && !sameAuthor(channel, entry.author, c.from),
          )
        )
          throw new Error("Companion snapshot author does not match the received message.");
        const context = snapshot.replyContext;
        if (
          context.channel !== c.metadata.channel ||
          context.conversationId !== c.metadata.conversation_id
        )
          throw new Error("Companion reply scope does not match its conversation.");
        target = {
          channel,
          conversationId: context.conversationId,
          subject: c.subject,
          sender: trigger.author,
          companionSponsor: trigger.author,
        };
        if (channel === "whatsapp" && c.whatsappSource && c.metadata.activation_id) {
          target.whatsappSource = c.whatsappSource;
          target.whatsappCompanion = {
            handle: c.handle,
            scopeId: c.metadata.scope_id,
            activationId: c.metadata.activation_id,
            conversationId: c.metadata.conversation_id,
          };
          target.group = true;
        }
        if (channel === "slack") {
          if (
            !c.slack ||
            context.connectionId !== c.slack.connectionId ||
            context.slackConversationId !== c.slack.conversationId
          )
            throw new Error("Slack Companion reply coordinates do not match the connection.");
          target.slack = c.slack;
        }
        if (channel === "email") {
          if (
            context.replyToMessageId !== trigger.id ||
            (!context.to?.length && !context.cc?.length)
          )
            throw new Error("Companion email reply context is incomplete.");
          target.companion = {
            replyToMessageId: context.replyToMessageId,
            to: [...(context.to ?? [])],
            cc: [...(context.cc ?? [])],
          };
        }
        const snapshotText = turn.backgroundRef
          ? ""
          : snapshot.text +
            (snapshot.notices?.length ? `\nNotices: ${JSON.stringify(snapshot.notices)}` : "");
        if (
          !deps.state.claimTurn(turn.id, ownerId, LEASE_MS) ||
          deps.state.getTurn(turn.id)?.state === "interrupted"
        )
          throw new Error("Durable turn lease was lost.");
        history = deps.state.reserveTurns([
          makeTurn(turn.chatKey, "capture", snapshotText, false, target, {
            id: `${turn.chatKey}:history`,
            state: "context_only",
            historySourceIds: snapshot.entries.map((entry) => entry.id),
            historyTriggerId: trigger.id,
            companion: {
              ...c,
              hydrated: true,
              voiceNoteInSnapshot:
                !turn.backgroundRef &&
                snapshotHasVoiceNote(
                  c.voiceNoteEvent && voiceNoteMessage(c.voiceNoteEvent),
                  snapshot.entries,
                  // Slack snapshot text keeps the original message, including any leading mention.
                  (c.slack ? c.slack.rawText : c.rawText) ?? "",
                  // A Slack note is keyed by its verified archive source.
                  c.slack ? c.sourceId : c.voiceNoteEvent && voiceNoteSourceId(c.voiceNoteEvent),
                ),
            },
          }),
        ])[0];
      }
      if (c.metadata.phase === "initialization" && history.historyTriggerId !== c.sourceId)
        throw new Error("A new Companion trigger requires a new activation.");
      target = history.replyTarget;
      sponsor = target?.companionSponsor ?? "";
      // Later delivery of a source already included in the initialization is
      // not another current message. The receipt that seeded history is exempt.
      if (
        history.companion?.sourceId !== c.sourceId &&
        history.historySourceIds?.includes(c.sourceId)
      )
        return deps.state.updateTurn(turn.id, { state: "delivered" }) ?? turn;
      if (!turn.backgroundRef && history.historySourceIds?.includes(c.sourceId))
        liveContent = `Current receipt: ${c.sourceId}; sender_access=${c.senderAccess ?? "unknown"}. Its message is in the initialization above.`;
    }
    if (!target) throw new Error("Companion reply target is unavailable.");
    target = {
      ...target,
      ...(c.imessageSource ? { imessageSource: c.imessageSource } : {}),
      ...(c.whatsappSource
        ? {
            whatsappSource: c.whatsappSource,
            ...(c.metadata.activation_id
              ? {
                  whatsappCompanion: {
                    handle: c.handle,
                    scopeId: c.metadata.scope_id,
                    activationId: c.metadata.activation_id,
                    conversationId: c.metadata.conversation_id,
                  },
                }
              : {}),
          }
        : {}),
      ...(c.slack ? { slack: c.slack } : {}),
      sender: c.from,
      companionMode: true,
      group: true,
    };
    const contactId = history?.companionPolicyReady
      ? history.companionContactId
      : await deps.companionContactId?.(sponsor);
    if (history && !history.companionPolicyReady)
      deps.state.updateTurn(history.id, {
        companionContactId: contactId,
        companionPolicyReady: true,
      });
    const override = (map: Record<string, string>) =>
      (contactId ? map[contactId] : undefined) ?? map[channel];
    const wakes = companionWakes(c, deps.config.gateway);
    const text = companionFrame(
      `${override(deps.config.gateway.channelPrompts) ?? ""}\n${liveContent}${c.voiceNoteEvent && !(history?.companion?.sourceId === c.sourceId && history.companion.voiceNoteInSnapshot) ? `\n${voiceNoteContext(voiceNoteMessage(c.voiceNoteEvent))}` : ""}${c.whatsappSource?.replyContext ? `\n${c.whatsappSource.replyContext}` : ""}`,
      target,
    );
    const next = deps.state.transitionTurn(
      turn.id,
      ["hydrating", "queued"],
      {
        state: wakes ? "queued" : "context_only",
        companionContactId: contactId,
        companionPolicyReady: true,
        wake: wakes,
        text,
        replyTarget: target,
        agent: override(deps.config.gateway.channelAgents),
        companion: { ...c, hydrated: true },
      },
      ownerId,
    );
    if (!next) throw new Error("Durable turn lease was lost.");
    if (wakes) {
      assertCompanionLocallyAllowed(next);
      await authorizeRoute(next);
      activityEvent(next, "accepted");
    }
    if (
      wakes &&
      c.metadata.phase !== "initialization" &&
      !next.controlHandled &&
      (await deps.companionControl?.(c, turn.chatKey, target))
    )
      return deps.state.updateTurn(turn.id, { state: "delivered", controlHandled: true }) ?? turn;
    return next;
  }

  async function completion(turn: DurableTurn): Promise<string | undefined> {
    if (!turn.sessionID) throw new Error("Submitted turn has no session id.");
    while (!closing) {
      if (!deps.state.claimTurn(turn.id, ownerId, LEASE_MS)) {
        throw new Error("Durable turn lease was lost.");
      }
      if (deps.state.getTurn(turn.id)?.state === "interrupted") return undefined;
      await deps
        .reconcilePermissions?.()
        .catch(() => deps.logger.warn("sessions.permission_inventory_failed", {}));
      if (closing) return undefined;
      const messages = await listMessages(turn.sessionID);
      if (turn.replyTarget?.slack && deps.state.getTurn(turn.id)?.state === "submitted") {
        for (const message of messages) {
          if (message?.info?.role !== "assistant" || message.info.parentID !== turn.messageID)
            continue;
          for (const part of message.parts ?? []) {
            if (
              part.type === "tool" &&
              typeof part.tool === "string" &&
              typeof part.callID === "string" &&
              ["running", "completed", "error"].includes(part.state?.status)
            )
              progress.observe(turn.replyTarget.slack, {
                tool: part.tool,
                id: part.callID,
                status: part.state.status,
              });
          }
        }
      }
      const userIndex = messages.findIndex((message) => message?.info?.id === turn.messageID);
      if (userIndex < 0) {
        if (turn.state === "submitting") throw new Error("Prompt acceptance is ambiguous.");
        await delay(POLL_MS);
        continue;
      }
      const statusRes = await deps.opencode.session.status({
        query: { directory: deps.directory },
      });
      const statuses = (statusRes as any)?.data ?? statusRes;
      const status = statuses?.[turn.sessionID]?.type;
      if (status && status !== "idle") {
        await delay(POLL_MS);
        continue;
      }
      const assistants = messages
        .slice(userIndex + 1)
        .filter(
          (message) =>
            message?.info?.role === "assistant" && message.info.parentID === turn.messageID,
        );
      const last = assistants.at(-1);
      if (last?.info?.error) {
        const message = `OpenCode turn failed: ${JSON.stringify(last.info.error).slice(0, 300)}`;
        const code = classifyModelFailure(last.info.error);
        throw code
          ? new ModelTurnError(message, code, refusalReply(last.info.error))
          : new Error(message);
      }
      // A completed assistant step can still be followed by tool work or a
      // model retry. Keep the turn's side-effect guards until the final answer.
      const finish = last?.info?.finish;
      if (finish && finish !== "tool-calls" && finish !== "unknown") {
        if (
          sentEmailReply(
            turn.replyTarget,
            assistants.flatMap((message) => message.parts ?? []),
          )
        )
          return SILENT;
        return extractText(last);
      }
      await delay(POLL_MS);
    }
    throw new HostedCaptureDeferredError();
  }

  function recoverReply(turn: DurableTurn, error: unknown, output: string): void {
    const target = turn.replyTarget;
    if (!target) return;
    const recovery = deliveryFailureRecovery({
      key: deliveryFailureKey(target.channel, target.to, target.conversationId),
      channel: target.channel,
      target: target.to,
      failure: error,
      failedBody: output,
    });
    if (recovery.prompt) enqueue(makeTurn(turn.chatKey, "normal", recovery.prompt, true, target));
  }

  async function finish(turn: DurableTurn, output: string | undefined): Promise<void> {
    if (closing) return;
    if (!deps.state.claimTurn(turn.id, ownerId, LEASE_MS)) {
      throw new Error("Durable turn lease was lost.");
    }
    if (deps.state.getTurn(turn.id)?.state === "interrupted") {
      settle(turn.id, undefined);
      return;
    }
    let current = turn;
    if (turn.state !== "completed") {
      const completed = deps.state.transitionTurn(turn.id, ["submitted"], {
        state: "completed",
        output,
      });
      if (!completed) {
        const latest = deps.state.getTurn(turn.id);
        if (latest?.state === "interrupted") {
          settle(turn.id, undefined);
          return;
        }
        throw new Error("Durable turn changed before completion.");
      }
      current = completed;
    }
    if (channelDisabled(current)) return;
    const terminal = await replyState(deps.inkbox, current, dirname(deps.state.filePath));
    if (terminal === "uncertain") {
      deps.state.updateTurn(current.id, {
        state: "failed",
        uncertainStage: "delivery",
        executionFenced: true,
        error: "Final reply outcome is unconfirmed; reconcile its original operation.",
      });
      settle(current.id, output);
      return;
    }
    if (terminal === "accepted" || terminal === "withheld") output = SILENT;
    if (hasExplicitWhatsAppReply(current.replyTarget, deps.state)) output = SILENT;
    if (current.deliver && current.replyTarget && output !== undefined) {
      assertCompanionLocallyAllowed(current);
      await authorizeRoute(current);
      let send: Awaited<ReturnType<typeof prepareReply>>;
      try {
        send = await prepareReply(
          deps.inkbox,
          current.replyTarget,
          output,
          deps.logger,
          deps.state,
          deps.config.outbound?.allowedRecipients,
        );
      } catch (error) {
        if (!(error instanceof ReplyPreparationError)) throw error;
        deps.state.updateTurn(current.id, {
          state: current.companion ? "paused" : "failed",
          error: String(error),
        });
        if (
          !current.companion &&
          !current.replyTarget?.whatsappSource &&
          !current.replyTarget?.imessageSource &&
          !current.replyTarget?.slack
        )
          recoverReply(current, error, output);
        settle(current.id, output);
        return;
      }
      if (closing || deps.state.getTurn(current.id)?.state === "interrupted") return;
      await authorizeRoute(current);
      // The safe SDK reads may span a shutdown, feature change or Stop. Keep
      // the saved answer until enabled, and never checkpoint a stale owner.
      if (closing || channelDisabled(current)) return;
      assertCompanionLocallyAllowed(current);
      if (
        !deps.state.transitionTurn(
          current.id,
          ["completed"],
          { state: "delivery_started" },
          ownerId,
        )
      )
        throw new Error("Durable turn lease was lost.");
      try {
        const sent = await send();
        deps.state.updateTurn(current.id, {
          state: "delivered",
          deliveryMessageId: sent.messageId,
        });
      } catch (err) {
        if (err instanceof WhatsAppPreflightError) {
          deps.state.updateTurn(current.id, {
            state: "completed",
            retryAt: Date.now() + 1000,
            error: String(err),
          });
          throw err;
        }
        deps.state.updateTurn(current.id, {
          state: current.companion ? "paused" : "failed",
          uncertainStage: "delivery",
          executionFenced: true,
          error: String(err),
        });
        deps.logger.error("reply.failed", { chatKey: current.chatKey, error: String(err) });
        if (current.companion) {
          settle(current.id, output);
          return;
        }
        if (
          !current.replyTarget?.whatsappSource &&
          !current.replyTarget?.imessageSource &&
          !current.replyTarget?.slack
        )
          recoverReply(current, err, output);
        settle(current.id, output);
        return;
      }
    }
    if (current.deliver && output === undefined)
      deps.state.updateTurn(current.id, { state: "delivered" });
    activityEvent(current, "completed");
    settle(current.id, output);
  }

  async function process(id: string): Promise<void> {
    let turn = deps.state.claimTurn(id, ownerId, LEASE_MS);
    if (!turn) {
      const current = deps.state.getTurn(id);
      if (current && ACTIVE.has(current.state) && !closing) {
        const wait = Math.max(POLL_MS, (current.leaseUntil ?? Date.now()) - Date.now() + POLL_MS);
        const timer = setTimeout(() => enqueue(current), wait);
        timer.unref?.();
      }
      return;
    }
    if (TERMINAL.has(turn.state)) return;
    if (unsupportedWhatsAppTarget(turn.replyTarget)) {
      deps.state.updateTurn(id, {
        state: "failed",
        executionFenced: true,
        error: "WhatsApp supports direct messages only.",
      });
      settle(id, undefined);
      return;
    }
    const renewal = setInterval(() => {
      try {
        deps.state.claimTurn(id, ownerId, LEASE_MS);
      } catch {
        /* Checked before submission. */
      }
    }, LEASE_MS / 3);
    renewal.unref?.();
    try {
      // catchUp only enqueues. Inventory must run after this process has
      // actually reclaimed the durable lease, and may retry while polling.
      await deps
        .reconcilePermissions?.(true)
        .catch(() => deps.logger.warn("sessions.permission_inventory_failed", {}));
      if (closing) return;
      if (turn.state === "paused") {
        if (turn.uncertainStage === "submission") await rescueUnconfirmed(turn);
        return;
      }
      if (turn.replyTarget?.slack) {
        await authorizeRoute(turn);
        activityEvent(turn, "accepted");
      }
      if (turn.state === "hydrating" || turn.state === "queued") turn = await submit(turn);
      else if (turn.state === "submitting") {
        if (!(await wasAccepted(turn))) throw new Error("Prompt submission outcome is ambiguous.");
        turn =
          deps.state.transitionTurn(id, ["submitting"], { state: "submitted" }) ??
          deps.state.getTurn(id) ??
          turn;
      }
      if (turn.state === "submitted" && turn.sessionID) {
        consumeContext(turn);
        if (turn.a2aContext) setActiveA2ATurn(turn.sessionID, turn.a2aContext);
        if (turn.hostedCapture) {
          activateHostedSmsCapture({
            ...turn.hostedCapture,
            sessionID: turn.sessionID,
            ownerId,
          });
        }
      }
      if (turn.state === "interrupted") {
        settle(id, undefined);
        return;
      }
      if (turn.state === "submitted") await finish(turn, await completion(turn));
      else if (turn.state === "completed") await finish(turn, turn.output);
      else if (turn.state === "delivery_started") {
        if (whatsappPreflightOnly(turn)) {
          const completed = deps.state.updateTurn(id, { state: "completed" });
          if (completed) await finish(completed, completed.output);
          return;
        }
        deps.state.updateTurn(id, {
          state: turn.companion ? "paused" : "failed",
          uncertainStage: "delivery",
          executionFenced: true,
          error: "Reply delivery outcome is ambiguous after restart.",
        });
      }
    } catch (err) {
      const latest = deps.state.getTurn(id);
      if (latest?.state === "completed" && (closing || channelDisabled(latest))) return;
      if (latest?.state === "interrupted") {
        settle(id, undefined);
        return;
      }
      const leaseLost = String(err).includes("Durable turn lease was lost");
      // A classified provider refusal settles the turn as failed, Companion included: a retry would
      // only re-read the same errored session.
      const failureCode = err instanceof ModelTurnError ? err.code : undefined;
      // A reply the agent already sent, or may have sent, decides the outcome, not the refusal.
      if (failureCode && !closing && !leaseLost && latest?.state === "submitted") {
        const whatsapp = explicitWhatsAppReplyState(latest.replyTarget, deps.state);
        if (whatsapp === "uncertain") {
          deps.state.updateTurn(id, {
            state: "failed",
            uncertainStage: "delivery",
            executionFenced: true,
            error: "Explicit WhatsApp reply outcome is unconfirmed; reconcile its original send.",
          });
          settle(id, undefined);
          return;
        }
        const replied =
          whatsapp === "sent" ||
          (await replyState(deps.inkbox, latest, dirname(deps.state.filePath))) !== "none";
        // An account refusal is answered once through the durable reply path; the turn keeps its code.
        const refusal =
          !replied &&
          err instanceof ModelTurnError &&
          latest.kind === "normal" &&
          latest.deliver &&
          latest.replyTarget &&
          !latest.companion
            ? err.refusalReply
            : undefined;
        if (replied || refusal) {
          try {
            if (refusal) deps.state.updateTurn(id, { failureCode });
            await finish(deps.state.getTurn(id) ?? latest, refusal ?? SILENT);
          } catch (error) {
            // Another owner has the turn now; its outcome is not ours to write.
            if (String(error).includes("Durable turn lease was lost")) return;
            const current = deps.state.getTurn(id);
            if (current && !TERMINAL.has(current.state))
              deps.state.updateTurn(id, {
                state: "failed",
                uncertainStage: "delivery",
                executionFenced: true,
                error: String(error),
              });
            deps.logger.warn("turn.reply_finish_failed", {
              chatKey: turn.chatKey,
              error: String(error),
            });
            settle(id, undefined, error);
          }
          return;
        }
      }
      if (
        !closing &&
        !leaseLost &&
        latest &&
        ["hydrating", "queued", "completed", "submitted"].includes(latest.state)
      ) {
        const retryCount = (latest.retryCount ?? 0) + 1;
        // A 404 is inconclusive. At the deadline the task owner must recheck
        // authorization before taking any terminal action.
        const background = err instanceof BackgroundUnavailable && latest.state === "queued";
        const refreshDeadline =
          (latest.a2aContext && !latest.retryCount ? undefined : latest.refreshDeadline) ??
          Date.now() + 60 * 60_000;
        const exhausted = background
          ? err.kind === "revoked" ||
            Date.now() >= refreshDeadline ||
            (!latest.a2aContext && err.kind === "invalid")
          : (retryCount > 5 || failureCode) && !retryableRead(err);
        if (exhausted) {
          deps.state.updateTurn(id, {
            retryCount,
            retryAt: undefined,
            state: latest.companion && !failureCode && !background ? "paused" : "failed",
            ...(background ? { failureCode: "native_dispatch_failed" as const } : {}),
            ...(failureCode ? { failureCode } : {}),
            // These persisted states precede the submission checkpoint. Keep
            // the failed receipt without blocking new, independently valid work.
            ...(["hydrating", "queued"].includes(latest.state) && !latest.uncertainStage
              ? { executionFenced: true }
              : {}),
            error: String(err),
          });
          settle(id, undefined, err);
          return;
        }
        const retryAt = Math.min(
          Date.now() + Math.min(60_000, POLL_MS * 2 ** Math.min(retryCount - 1, 8)),
          background && latest.a2aContext ? refreshDeadline : Infinity,
        );
        deps.state.updateTurn(id, {
          retryCount,
          retryAt,
          error: String(err),
          ...(background ? { refreshDeadline } : {}),
        });
        const timer = setTimeout(() => {
          const pending = deps.state.getTurn(id);
          if (!closing && pending) enqueue(pending);
        }, retryAt - Date.now());
        timer.unref?.();
        deps.logger.warn("turn.retry_pending", { chatKey: turn.chatKey, state: latest.state });
        return;
      }
      if (!closing && !leaseLost && latest && !TERMINAL.has(latest.state))
        deps.state.updateTurn(id, {
          state: turn.companion && !failureCode ? "paused" : "failed",
          ...(failureCode ? { failureCode } : {}),
          error: String(err),
        });
      deps.logger.error("turn.failed", { chatKey: turn.chatKey, error: String(err) });
      if (!(leaseLost && turn.hostedCapture)) settle(id, undefined, err);
    } finally {
      clearInterval(renewal);
      const final = deps.state.getTurn(id);
      if (final && ["failed", "paused", "interrupted", "delivered"].includes(final.state))
        activityEvent(
          final,
          final.state === "interrupted"
            ? "cancelled"
            : final.state === "delivered"
              ? "completed"
              : "failed",
        );
      if (turn.hostedCapture) {
        try {
          const latest = deps.state.getTurn(turn.id);
          if (!(closing && latest && ACTIVE.has(latest.state))) {
            clearHostedSmsCapture(
              turn.hostedCapture.identityId,
              turn.hostedCapture.callId,
              ownerId,
            );
          }
        } catch (err) {
          deps.logger.warn("hosted_call.capture_cleanup_failed", {
            callId: turn.hostedCapture.callId,
            error: String(err),
          });
        }
      }
      if (turn.sessionID && turn.a2aContext) clearActiveA2ATurn(turn.sessionID, turn.a2aContext);
    }
  }

  async function drain(chatKey: string): Promise<void> {
    const entry = per(chatKey);
    if (entry.runningId) return;
    for (let id = entry.queue.shift(); id; id = entry.queue.shift()) {
      const turn = deps.state.getTurn(id);
      if (!turn || TERMINAL.has(turn.state)) continue;
      if (closing) return;
      if ((turn.replyTarget?.slack || turn.companion?.slack) && !deps.config.gateway.slackEnabled) {
        entry.queue.unshift(id);
        return;
      }
      if (
        (turn.replyTarget?.imessageSource || turn.companion?.imessageSource) &&
        !deps.config.gateway.imessageThreadedReplies
      ) {
        entry.queue.unshift(id);
        return;
      }
      if (turn.retryAt && turn.retryAt > Date.now()) {
        entry.queue.unshift(id);
        const timer = setTimeout(() => void drain(chatKey), turn.retryAt - Date.now());
        timer.unref?.();
        return;
      }
      const blockers = deps.state
        .listTurns()
        .filter(
          (candidate) =>
            candidate.id !== turn.id &&
            candidate.chatKey === chatKey &&
            !candidate.executionFenced &&
            (candidate.state === "paused" || candidate.uncertainStage === "submission"),
        );
      entry.runningId = id;
      for (const blocker of blockers) {
        if (blocker.sessionID) await rescueUnconfirmed(blocker).catch(() => {});
      }
      if (blockers.some((candidate) => !deps.state.getTurn(candidate.id)?.executionFenced)) {
        entry.queue.unshift(id);
        entry.runningId = undefined;
        const retry = setTimeout(() => {
          if (!closing) void drain(chatKey);
        }, 5000);
        retry.unref?.();
        return;
      }
      entry.runningId = id;
      let retry = false;
      try {
        turnStarted.get(id)?.();
        await process(id);
      } catch (error) {
        const current = deps.state.getTurn(id);
        deps.logger.error("turn.drain_failed", { chatKey, error: String(error) });
        if (!closing && current && ACTIVE.has(current.state)) {
          entry.queue.unshift(id);
          retry = true;
        } else {
          settle(
            id,
            undefined,
            closing && current?.hostedCapture ? new HostedCaptureDeferredError() : error,
          );
        }
      } finally {
        entry.runningId = undefined;
      }
      const latest = deps.state.getTurn(id);
      if (latest?.state === "paused" && !latest.executionFenced) return;
      if (latest?.retryAt && latest.retryAt > Date.now()) {
        entry.queue.unshift(id);
        return;
      }
      if (retry) {
        const timer = setTimeout(() => void drain(chatKey), POLL_MS);
        timer.unref?.();
        break;
      }
    }
  }

  function enqueue(turn: DurableTurn): void {
    if (!deps.state.getTurn(turn.id)) deps.state.saveTurn(turn);
    if (unsupportedWhatsAppTarget(turn.replyTarget)) {
      deps.state.updateTurn(turn.id, {
        state: "failed",
        executionFenced: true,
        error: "WhatsApp supports direct messages only.",
      });
      settle(turn.id, undefined);
      return;
    }
    if (!turn.companion || (turn.companion.hydrated && turn.wake)) activityEvent(turn, "accepted");
    const entry = per(turn.chatKey);
    if (entry.runningId !== turn.id && !entry.queue.includes(turn.id)) entry.queue.push(turn.id);
    if (turn.companion)
      entry.queue.sort((a, b) => {
        const left = deps.state.getTurn(a)?.companion;
        const right = deps.state.getTurn(b)?.companion;
        return (
          (left?.initialization ? -1 : (left?.metadata.sequence ?? 0)) -
          (right?.initialization ? -1 : (right?.metadata.sequence ?? 0))
        );
      });
    void drain(turn.chatKey);
  }

  function makeTurn(
    chatKey: string,
    kind: TurnKind,
    text: string,
    deliver: boolean,
    replyTarget?: ReplyTarget,
    extra: Partial<DurableTurn> = {},
  ): DurableTurn {
    const id = createMessageID();
    const now = Date.now();
    return {
      id,
      messageID: id,
      chatKey,
      state: "queued",
      kind,
      text,
      deliver,
      replyTarget,
      createdAt: now,
      updatedAt: now,
      ...extra,
    };
  }

  // Notified when the queue starts running a turn.
  const turnStarted = new Map<string, () => void>();

  function promiseFor(turn: DurableTurn, hosted = false): Promise<any> {
    return new Promise((resolve, reject) => {
      addWaiter(
        turn.id,
        hosted ? { resolve: () => {}, reject, hostedResolve: resolve } : { resolve, reject },
      );
      enqueue(turn);
    });
  }

  function hostedMatch(capture: DurableHostedCapture): DurableTurn | undefined {
    return deps.state
      .listTurns()
      .filter(
        (turn) =>
          turn.hostedCapture?.identityId === capture.identityId &&
          turn.hostedCapture.callId === capture.callId &&
          turn.hostedCapture.phase === capture.phase &&
          turn.state !== "failed" &&
          turn.state !== "interrupted",
      )
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  function a2aMatch(context: ActiveA2ATurn): DurableTurn | undefined {
    return deps.state
      .listTurns()
      .filter(
        (turn) =>
          turn.a2aContext?.taskId === context.taskId &&
          turn.a2aContext.messageId === context.messageId &&
          turn.state !== "failed" &&
          turn.state !== "interrupted",
      )
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  async function summarizeA2AProgress(
    chatKey: string,
    taskId: string,
    previousUpdate: string,
  ): Promise<string> {
    const turn = deps.state
      .listTurns()
      .filter(
        (candidate) =>
          candidate.chatKey === chatKey &&
          candidate.a2aContext?.taskId === taskId &&
          candidate.sessionID,
      )
      .sort((left, right) => right.createdAt - left.createdAt)[0];
    const messages = turn?.sessionID ? await listMessages(turn.sessionID).catch(() => []) : [];
    const toolIdentifiers = a2aToolIdentifiersFromMessages(messages, turn?.messageID ?? "");
    const fallback = fallbackA2AProgress();
    let sessionID: string | undefined;
    try {
      const created = await deps.opencode.session.create({
        body: { title: "Inkbox A2A progress" },
        query: { directory: deps.directory },
      });
      const createError = (created as any)?.error;
      sessionID = (created as any)?.data?.id ?? (created as any)?.id;
      if (createError || !sessionID) throw new Error("Could not create progress summary session.");
      const listed = await deps.opencode.tool.ids({ query: { directory: deps.directory } });
      const toolIds = (listed as any)?.data ?? listed;
      if (!Array.isArray(toolIds)) throw new Error("Could not restrict progress summary tools.");
      const g = deps.config.gateway;
      const request = deps.opencode.session.prompt({
        path: { id: sessionID },
        query: { directory: deps.directory },
        body: {
          system: a2aProgressSystemPrompt(),
          tools: Object.fromEntries(toolIds.map((id) => [String(id), false])),
          ...(g.model?.includes("/")
            ? {
                model: {
                  providerID: g.model.split("/")[0],
                  modelID: g.model.split("/").slice(1).join("/"),
                },
              }
            : {}),
          parts: [
            {
              type: "text",
              text: a2aProgressUserPrompt(turn?.text ?? "", toolIdentifiers, previousUpdate),
            },
          ],
        },
      });
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Progress summary timed out.")), 20_000);
        timer.unref?.();
      });
      try {
        const response = await Promise.race([request, timeout]);
        const error = (response as any)?.error;
        if (error) throw new Error("Progress summary request failed.");
        return cleanA2AProgress(extractText(response), toolIdentifiers);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (error) {
      deps.logger.warn("a2a.progress_summary_failed", { taskId, error: String(error) });
      return fallback;
    } finally {
      if (sessionID) {
        await deps.opencode.session
          .abort({ path: { id: sessionID }, query: { directory: deps.directory } })
          .catch(() => {});
        await deps.opencode.session
          .delete({ path: { id: sessionID }, query: { directory: deps.directory } })
          .catch(() => {});
      }
    }
  }

  function permissionOwnerCurrent(owner: PermissionOwner): boolean {
    const turn = deps.state.getTurn(owner.turnId);
    if (
      !turn ||
      turn.ownerId !== ownerId ||
      owner.ownerId !== ownerId ||
      (turn.leaseUntil ?? 0) <= Date.now() ||
      !["submitting", "submitted"].includes(turn.state) ||
      turn.sessionID !== owner.sessionID ||
      turn.messageID !== owner.messageID ||
      turn.chatKey !== owner.chatKey ||
      deps.state.getSession(turn.chatKey) !== owner.sessionID ||
      channelDisabled(turn) ||
      JSON.stringify(turn.replyTarget) !== JSON.stringify(owner.replyTarget)
    )
      return false;
    try {
      assertCompanionLocallyAllowed(turn);
    } catch {
      return false;
    }
    return true;
  }

  return {
    freezeAdmission() {
      closing = true;
    },
    permissionOwnerCurrent,
    async resolvePermissionOwner(permission, signal) {
      if (!permission.toolMessageID) return undefined;
      const matches = deps.state
        .listTurns()
        .filter(
          (turn) =>
            turn.sessionID === permission.sessionID &&
            turn.ownerId === ownerId &&
            (turn.leaseUntil ?? 0) > Date.now() &&
            ["submitting", "submitted"].includes(turn.state),
        );
      if (matches.length !== 1) return undefined;
      const turn = matches[0]!;
      const owner: PermissionOwner = {
        turnId: turn.id,
        ownerId,
        messageID: turn.messageID,
        toolMessageID: permission.toolMessageID,
        sessionID: permission.sessionID,
        chatKey: turn.chatKey,
        replyTarget: turn.replyTarget,
      };
      if (!permissionOwnerCurrent(owner)) return undefined;
      const message = await deps.opencode.session.message({
        path: { id: owner.sessionID, messageID: owner.toolMessageID },
        query: { directory: deps.directory },
        signal,
      });
      signal.throwIfAborted();
      if ((message as any)?.error)
        throw new Error("Native permission parent read was not confirmed.");
      const info = message.data?.info;
      if (
        info?.id !== owner.toolMessageID ||
        info.sessionID !== owner.sessionID ||
        info.role !== "assistant" ||
        info.parentID !== owner.messageID ||
        !permissionOwnerCurrent(owner)
      )
        return undefined;
      return owner;
    },
    ownsCompanionDelivery(channel, messageId, conversationId) {
      return deps.state
        .listTurns()
        .some(
          (turn) =>
            turn.companion &&
            turn.replyTarget?.channel === channel &&
            ((messageId && turn.deliveryMessageId === messageId) ||
              (turn.state === "delivery_started" &&
                conversationId &&
                turn.replyTarget.conversationId === conversationId)),
        );
    },
    async acceptCompanion(companion, text, target, backgroundRef) {
      if (closing) throw new Error("Gateway is closing; retry Companion delivery.");
      const chatKey = companionChatKey(
        companion.identityId,
        companion.metadata,
        companion.environment ?? deps.config.baseUrl,
        companion.slack?.connectionId,
      );
      const candidate = makeTurn(chatKey, "capture", text, true, target, {
        id: `${chatKey}:event:${companion.sourceId}`,
        state: "hydrating",
        backgroundRef,
        companion: { ...companion, content: text },
      });
      const existing = deps.state.getTurn(candidate.id);
      if (existing && existing.state !== "hydrating") return;
      let turn = existing ?? deps.state.reserveTurns([candidate])[0];
      companion = turn.companion ?? companion;
      const history = deps.state.getTurn(`${chatKey}:history`);
      if (
        history?.historySourceIds?.includes(companion.sourceId) &&
        history.companion?.sourceId !== companion.sourceId
      ) {
        deps.state.updateTurn(turn.id, { state: "delivered" });
        return;
      }
      const controlTarget =
        history?.replyTarget ?? (companion.metadata.phase === "ordinary" ? target : undefined);
      if (
        controlTarget &&
        companion.metadata.phase !== "initialization" &&
        companion.mailBodyPending &&
        deps.state
          .listTurns()
          .some(
            (pending) =>
              pending.chatKey === chatKey && ["submitted", "submitting"].includes(pending.state),
          )
      ) {
        try {
          turn = await resolveCompanionMessage(turn);
          companion = turn.companion ?? companion;
        } catch (error) {
          enqueue(turn);
          throw error;
        }
        if (turn.state !== "hydrating") return;
      }
      if (controlTarget?.channel === "whatsapp" && companion.whatsappSource) {
        try {
          await authorizeRoute({
            ...turn,
            replyTarget: { ...controlTarget, whatsappSource: companion.whatsappSource },
          });
        } catch (error) {
          enqueue(turn);
          throw error;
        }
      }
      if (
        controlTarget &&
        companion.metadata.phase !== "initialization" &&
        companionWakes(companion, deps.config.gateway) &&
        (companion.slack
          ? slackLocallyAllowed(companion, controlTarget.companionSponsor ?? companion.from)
          : deps.companionLocalAllowed?.(
              controlTarget.companionSponsor ?? companion.from,
              history?.companionContactId ??
                (companion.metadata.phase === "ordinary"
                  ? await deps.companionContactId?.(companion.from)
                  : undefined),
              true,
            ) !== false) &&
        (await deps.companionControl?.(companion, chatKey, {
          ...controlTarget,
          ...(companion.whatsappSource ? { whatsappSource: companion.whatsappSource } : {}),
          ...(companion.slack ? { slack: companion.slack } : {}),
          sender: companion.from,
        }))
      ) {
        deps.state.updateTurn(turn.id, { state: "delivered", controlHandled: true });
        return;
      }
      enqueue(turn);
    },
    permissionActivity(target, waiting) {
      if (target.slack && deps.config.gateway.slackEnabled)
        activity.notify(target.slack, waiting ? "waiting" : "resumed");
    },
    async authorizeReply(target) {
      if (target.channel === "whatsapp") {
        await authorizeWhatsApp(target);
        if (
          target.whatsappCompanion &&
          target.companionSponsor &&
          deps.companionSenderAllowed &&
          !(await deps.companionSenderAllowed(target.companionSponsor, true))
        )
          throw new Error("WhatsApp Companion sponsor is not permitted by local settings.");
        return;
      }
      if (!target.slack) return;
      const turn = deps.state
        .listTurns()
        .find((turn) => turn.replyTarget?.slack?.sourceEventId === target.slack!.sourceEventId);
      if (!turn) throw new Error("Slack reply owner is unavailable.");
      await authorizeRoute(turn);
    },
    async stopSlack(route, chatKey) {
      if (!deps.config.gateway.slackEnabled || !slackSenderAllowed(route, deps.config)) return;
      const receiptId = `slack-stop:${encodeURIComponent(deps.config.baseUrl ?? "https://inkbox.ai")}:${route.identityId}:${route.sourceEventId}`;
      const previous = deps.state.getTurn(receiptId);
      const accepted =
        previous ??
        deps.state.reserveTurns([
          makeTurn(
            chatKey ?? "slack-control",
            "capture",
            "Native Slack Stop receipt",
            false,
            { channel: "slack", slack: route },
            {
              id: receiptId,
              state: "context_only",
              consumedBy: "native-control",
              slackStopTargets: deps.state
                .listTurns()
                .filter(
                  (turn) =>
                    (!chatKey || turn.chatKey === chatKey) &&
                    turn.replyTarget?.slack &&
                    slackRouteKey(turn.replyTarget.slack) === slackRouteKey(route) &&
                    turn.replyTarget.slack.actorId === route.actorId &&
                    ACTIVE.has(turn.state),
                )
                .map((turn) => turn.id),
            },
          ),
        ])[0];
      const matches = (accepted.slackStopTargets ?? [])
        .map((id) => deps.state.getTurn(id))
        .filter((turn): turn is DurableTurn => Boolean(turn && ACTIVE.has(turn.state)));
      for (const turn of matches)
        if (turn.replyTarget) deps.cancelPending?.(turn.chatKey, turn.replyTarget);
      let uncertain = false;
      for (const captured of matches) {
        const turn = deps.state.getTurn(captured.id);
        if (!turn || !ACTIVE.has(turn.state)) continue;
        // Stop cannot retract a POST that crossed its durable boundary. Its
        // real completion or restart recovery must retain the delivery outcome.
        if (turn.state === "delivery_started" || turn.uncertainStage === "delivery") continue;
        const executing =
          ["submitting", "submitted"].includes(turn.state) ||
          (turn.uncertainStage === "submission" && !turn.executionFenced);
        if (executing) {
          deps.state.updateTurn(turn.id, {
            state: "paused",
            uncertainStage: "submission",
            error: "Slack Stop is awaiting native execution confirmation.",
          });
          if (!(await fenceUnconfirmed(turn).catch(() => false))) {
            uncertain = true;
            continue;
          }
        }
        const latest = deps.state.getTurn(turn.id);
        if (
          !latest ||
          !ACTIVE.has(latest.state) ||
          latest.state === "delivery_started" ||
          latest.uncertainStage === "delivery"
        )
          continue;
        if (
          !deps.state.transitionTurn(
            turn.id,
            ["hydrating", "paused", "queued", "submitting", "submitted", "completed"],
            { state: "interrupted", executionFenced: true },
          )
        ) {
          uncertain = true;
          continue;
        }
        activityEvent(latest, "cancelled");
        settle(turn.id, undefined);
      }
      if (uncertain)
        throw new Error(
          "Native Slack turn stop could not be confirmed; this conversation remains blocked.",
        );
    },
    async handleInbound(msg: InboundMessage) {
      if (unsupportedWhatsAppTarget(msg)) return;
      if (closing) throw new Error("Gateway is closing; retry inbound delivery.");
      const reactionSource = msg.whatsappSource;
      const reactionRevision = reactionSource?.reactionRevision;
      if (
        msg.reaction &&
        reactionSource?.reactionId &&
        reactionSource.targetMessageId &&
        Number.isInteger(reactionRevision) &&
        staleWhatsAppReactionRevision(deps.state.read(), {
          identityId: reactionSource.identityId,
          actor: msg.from,
          targetMessageId: reactionSource.targetMessageId,
          revision: reactionRevision as number,
        })
      )
        return;
      const sourceId =
        msg.whatsappSource?.messageId ??
        msg.imessageSource?.messageId ??
        (msg.slack ? msg.messageId : undefined);
      if (
        sourceId &&
        deps.state
          .listTurns()
          .some(
            (turn) =>
              (msg.whatsappSource
                ? turn.replyTarget?.whatsappSource?.identityId === msg.whatsappSource.identityId
                : turn.chatKey === msg.chatKey) && turn.sourceIds?.includes(sourceId),
          )
      )
        return;
      const target: ReplyTarget = {
        channel: msg.channel,
        slack: msg.slack,
        imessageSource: msg.imessageSource,
        whatsappSource: msg.whatsappSource,
        to: msg.from,
        conversationId: msg.conversationId,
        subject: msg.subject,
        rfcMessageId: msg.rfcMessageId,
        messageId: msg.messageId,
        sender: msg.from,
        group: Boolean(msg.group) && (msg.channel !== "email" || !msg.contactId),
      };

      clearDeliveryFailures(deliveryFailureKey(msg.channel, msg.from, msg.conversationId));
      const g = deps.config.gateway;
      const overrideFor = (map: Record<string, string>): string | undefined =>
        (msg.contactId ? map[msg.contactId] : undefined) ?? map[msg.channel];
      const turn = makeTurn(
        msg.chatKey,
        "normal",
        frameInbound(msg, overrideFor(g.channelPrompts)),
        true,
        target,
        {
          agent: overrideFor(g.channelAgents),
          ...((msg.slack || msg.whatsappSource) && sourceId ? { sourceIds: [sourceId] } : {}),
          ...(msg.whatsappSource
            ? {
                burstKey:
                  !msg.reaction &&
                  !msg.whatsappSource.mediaIds?.length &&
                  !msg.text.trim().startsWith("/")
                    ? JSON.stringify([
                        "whatsapp",
                        msg.from,
                        msg.conversationId,
                        ...(msg.whatsappSource.parentMessageId ||
                        msg.whatsappSource.threadId ||
                        msg.whatsappSource.rootMessageId
                          ? [
                              {
                                parent: msg.whatsappSource.parentMessageId ?? null,
                                thread: msg.whatsappSource.threadId ?? null,
                                root: msg.whatsappSource.rootMessageId ?? null,
                              },
                            ]
                          : []),
                      ])
                    : undefined,
                burstTextChars: [...msg.text, ...(msg.whatsappSource.replyContext ?? "")].length,
                retryAt:
                  !msg.reaction &&
                  !msg.whatsappSource.mediaIds?.length &&
                  !msg.text.trim().startsWith("/")
                    ? Date.now() + 750
                    : undefined,
              }
            : {}),
          ...(msg.imessageSource
            ? {
                sourceIds: [msg.imessageSource.messageId],
                burstKey:
                  !msg.reaction && !msg.mediaPaths.length && !msg.text.trim().startsWith("/")
                    ? JSON.stringify([
                        msg.from,
                        msg.imessageSource.conversationId,
                        msg.imessageSource.parentMessageId ||
                        (msg.imessageSource.rootMessageId &&
                          msg.imessageSource.rootMessageId !== msg.imessageSource.messageId)
                          ? msg.imessageSource.rootMessageId ||
                            msg.imessageSource.threadId ||
                            msg.imessageSource.parentMessageId
                          : null,
                      ])
                    : undefined,
                burstTextChars: msg.text.length,
                retryAt:
                  !msg.reaction && !msg.mediaPaths.length && !msg.text.trim().startsWith("/")
                    ? Date.now() + 750
                    : undefined,
              }
            : {}),
        },
      );
      if (msg.group && msg.channel !== "email" && g.groupReplyMode === "mention") {
        const identity = await deps.inkbox.getIdentity();
        if (
          msg.reaction ||
          !(msg.slack
            ? msg.slack.mentioned || msg.slack.direct
            : msg.whatsappSource?.agentMentioned === true ||
              mentionsAgent(
                msg.rawText ?? msg.text,
                identity.agentHandle,
                msg.whatsappSource?.mentions,
              ))
        ) {
          if (msg.whatsappSource)
            deps.state.reserveWhatsAppTurn({ ...turn, state: "context_only", deliver: false });
          else deps.state.saveTurn({ ...turn, state: "context_only", deliver: false });
          return;
        }
      }
      if (
        sourceId &&
        deps.state
          .listTurns()
          .some(
            (turn) =>
              (msg.whatsappSource
                ? turn.replyTarget?.whatsappSource?.identityId === msg.whatsappSource.identityId
                : turn.chatKey === msg.chatKey) && turn.sourceIds?.includes(sourceId),
          )
      )
        return;
      if (msg.backgroundRef) {
        turn.backgroundRef = msg.backgroundRef;
        turn.burstKey = undefined;
        turn.retryAt = undefined;
      }
      if (turn.burstKey) {
        const previous = deps.state
          .listTurns()
          .filter(
            (candidate) =>
              candidate.chatKey === msg.chatKey &&
              candidate.state === "queued" &&
              !candidate.sessionID,
          )
          .sort((a, b) => b.createdAt - a.createdAt)[0];
        if (
          previous?.burstKey === turn.burstKey &&
          (previous.sourceIds?.length ?? 0) < 8 &&
          (previous.burstTextChars ?? 0) + (turn.burstTextChars ?? msg.text.length) <= 4000 &&
          Date.now() < previous.createdAt + 2000 &&
          (previous.retryAt ?? 0) > Date.now()
        ) {
          const merged = deps.state.updateTurn(previous.id, {
            text: previous.text + "\n" + (msg.whatsappSource ? turn.text : msg.text),
            sourceIds: [...(previous.sourceIds ?? []), sourceId!],
            burstTextChars:
              (previous.burstTextChars ?? 0) + (turn.burstTextChars ?? msg.text.length),
            retryAt: Math.min(previous.createdAt + 2000, Date.now() + 750),
          });
          if (merged) enqueue(merged);
          return;
        }
      }
      deps.state.setReplyTarget(msg.chatKey, target);
      const interrupted = deps.state
        .listTurns()
        .filter(
          (candidate) =>
            !candidate.replyTarget?.whatsappSource &&
            !(candidate.backgroundRef && candidate.state === "queued") &&
            !(
              msg.slack ||
              msg.whatsappSource ||
              (msg.channel === "imessage" && g.imessageThreadedReplies)
            ) &&
            candidate.chatKey === msg.chatKey &&
            candidate.kind === "normal" &&
            Boolean(candidate.ownerId) &&
            INTERRUPTIBLE.includes(candidate.state as (typeof INTERRUPTIBLE)[number]),
        )
        .flatMap((candidate) => {
          const updated = deps.state.transitionTurn(candidate.id, [...INTERRUPTIBLE], {
            state: "interrupted",
          });
          return updated ? [updated] : [];
        });
      if (msg.whatsappSource) {
        if (!deps.state.reserveWhatsAppTurn(turn)) return;
      } else deps.state.saveTurn(turn);
      const sessionIDs = new Set(
        interrupted
          .map((candidate) => candidate.sessionID ?? deps.state.getSession(candidate.chatKey))
          .filter((sessionID): sessionID is string => Boolean(sessionID)),
      );
      for (const sessionID of sessionIDs) {
        await deps.opencode.session
          .abort({ path: { id: sessionID }, query: { directory: deps.directory } })
          .catch(() => {});
      }
      // The durable turn now owns the delivery. Keeping the routing promise
      // open would turn a known refresh failure into an uncertain receipt.
      if (msg.backgroundRef || msg.slack || msg.imessageSource || msg.whatsappSource) {
        enqueue(turn);
        return;
      }
      return promiseFor(turn);
    },

    async runCapture(chatKey, text) {
      if (closing) throw new Error("Gateway is closing; retry event delivery.");
      return this.runText(chatKey, frameCapture("event", text));
    },

    async runInbound(chatKey, text, deliveryId, timeoutMs) {
      if (closing) return undefined;
      const existing = deps.state
        .listTurns()
        .filter((turn) => turn.inboundDeliveryId === deliveryId)
        .sort((a, b) => b.createdAt - a.createdAt)[0];
      if (existing?.state === "failed" || existing?.state === "interrupted")
        throw new Error(existing.error ?? "Agent turn was interrupted.");
      // Capture turns deliver nothing, so "completed" is their final state.
      if (existing && (existing.state === "completed" || TERMINAL.has(existing.state)))
        return existing.output;
      const turn =
        existing ??
        makeTurn(
          chatKey,
          "capture",
          frameCapture("event", text),
          false,
          deps.state.getReplyTarget(chatKey),
          { inboundDeliveryId: deliveryId },
        );
      if (!timeoutMs) return promiseFor(turn);
      // The limit counts from when the turn starts running, not from when it was queued.
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const expired = new Promise<never>((_, reject) => {
        const arm = () => {
          turnStarted.delete(turn.id);
          timer = setTimeout(() => {
            timedOut = true;
            // The failure is reported only once the stop attempt has settled.
            void this.abortTurn(chatKey, undefined, undefined, [turn.id])
              .catch((error) => deps.logger.error("inbound.abort_failed", { error: String(error) }))
              .finally(() =>
                reject(new Error(`agent turn did not finish within ${timeoutMs / 60_000} minutes`)),
              );
          }, timeoutMs);
          timer.unref?.();
        };
        if (existing && existing.state !== "queued") arm();
        else turnStarted.set(turn.id, arm);
      });
      // The stop settles the turn first; the timeout stays the outcome.
      const settled = promiseFor(turn).then(
        (output) => (timedOut ? expired : output),
        (error) => (timedOut ? expired : Promise.reject(error)),
      );
      try {
        return await Promise.race([settled, expired]);
      } finally {
        clearTimeout(timer);
        turnStarted.delete(turn.id);
      }
    },

    async runText(chatKey, text) {
      if (closing) return undefined;
      return promiseFor(
        makeTurn(chatKey, "capture", text, false, deps.state.getReplyTarget(chatKey)),
      );
    },

    async runHostedCapture(chatKey, text, capture, backgroundRef) {
      if (closing) throw new HostedCaptureDeferredError();
      const existing = hostedMatch(capture);
      if (existing?.state === "completed") {
        const entry = getHostedCall(capture.identityId, capture.callId);
        return {
          output: existing.output,
          attempt: entry?.smsAttempts.find((attempt) => attempt.phase === capture.phase),
        };
      }
      const turn =
        existing ??
        makeTurn(chatKey, "capture", text, false, deps.state.getReplyTarget(chatKey), {
          hostedCapture: capture,
          backgroundRef,
        });
      return promiseFor(turn, true);
    },

    hostedCaptureState(identityId, callId, phase) {
      const turn = deps.state
        .listTurns()
        .filter(
          (candidate) =>
            candidate.hostedCapture?.identityId === identityId &&
            candidate.hostedCapture.callId === callId &&
            candidate.hostedCapture.phase === phase &&
            candidate.state !== "failed" &&
            candidate.state !== "interrupted",
        )
        .sort((a, b) => b.createdAt - a.createdAt)[0];
      if (!turn) return undefined;
      return turn.state === "completed" ? "completed" : "pending";
    },

    async runA2A(chatKey, text, context, backgroundRef, handoff) {
      if (closing) return undefined;
      const existing = a2aMatch(context);
      if (existing?.state === "completed") return existing.output;
      const turn =
        existing ??
        makeTurn(chatKey, "capture", text, false, undefined, {
          a2aContext: context,
          backgroundRef,
        });
      if (handoff && turn.state === "queued") {
        handoffs.set(turn.id, handoff.ready);
      } else if (handoff && (turn.state === "submitting" || turn.state === "submitted")) {
        handoff.resume();
      }
      try {
        return await promiseFor(turn);
      } finally {
        handoffs.delete(turn.id);
      }
    },

    summarizeA2AProgress,

    async retireSubmittedA2A(taskId, contextId, messageId) {
      const submitted = deps.state
        .listTurns()
        .filter(
          (turn) =>
            turn.state === "submitted" &&
            !turn.uncertainStage &&
            turn.a2aContext?.taskId === taskId &&
            turn.a2aContext.contextId === contextId &&
            turn.a2aContext.messageId === messageId,
        );
      if (!submitted.length) return true;
      // The host checks the session, children, background shells and pending work.
      // Never abort a session that may already be processing another caller.
      const result = await deps.opencode.session.status({ query: { directory: deps.directory } });
      if (result.error || !result.data) return false;
      let idle = true;
      for (const turn of submitted) {
        if (
          !turn.sessionID ||
          (result.data[turn.sessionID]?.type ?? "idle") !== "idle" ||
          (turn.leaseUntil ?? 0) > Date.now()
        ) {
          idle = false;
          continue;
        }
        if (!deps.state.claimTurn(turn.id, ownerId, LEASE_MS)) {
          idle = false;
          continue;
        }
        const retired = deps.state.transitionTurn(
          turn.id,
          ["submitted"],
          {
            state: "interrupted",
            executionFenced: true,
            ownerId: undefined,
            leaseUntil: undefined,
          },
          ownerId,
        );
        if (retired) clearActiveA2ATurn(turn.sessionID, turn.a2aContext!);
      }
      return idle;
    },

    async abortA2A(chatKey, taskId) {
      const turns = deps.state
        .listTurns()
        .filter(
          (turn) =>
            turn.chatKey === chatKey &&
            turn.a2aContext?.taskId === taskId &&
            ACTIVE.has(turn.state),
        );
      for (const turn of turns) {
        activityEvent(turn, "cancelled");
        deps.state.transitionTurn(
          turn.id,
          ["hydrating", "paused", "completed", ...INTERRUPTIBLE, "delivery_started"],
          {
            state: "interrupted",
          },
        );
      }
      for (const turn of turns) settle(turn.id, undefined);
      const sessionID = deps.state.getSession(chatKey);
      if (sessionID && turns.length) {
        await deps.opencode.session
          .abort({ path: { id: sessionID }, query: { directory: deps.directory } })
          .catch(() => {});
      }
      return turns.length > 0;
    },

    async resetSession(chatKey, source, targets) {
      const currentGeneration = () => deps.state.read().sessionGenerations?.[chatKey] ?? 0;
      if (targets && currentGeneration() !== targets.sessionGeneration) return false;
      const foreign = () =>
        deps.state
          .listTurns()
          .some(
            (turn) =>
              turn.chatKey === chatKey &&
              ACTIVE.has(turn.state) &&
              source &&
              (turn.replyTarget?.channel !== source.channel ||
                turn.replyTarget?.conversationId !== source.conversationId ||
                !sameAuthor(source.channel, turn.replyTarget?.sender ?? "", source.sender ?? "")),
          );
      if (foreign()) throw new Error("Another source owns work in this conversation.");
      if (!targets) generations.set(chatKey, (generations.get(chatKey) ?? 0) + 1);
      if (source) await this.abortTurn(chatKey, source.channel, source, targets?.turnIds);
      else await this.abortTurn(chatKey);
      if (foreign()) throw new Error("Another source owns work in this conversation.");
      if (targets) {
        return deps.state.clearSession(chatKey, undefined, {
          generation: targets.sessionGeneration,
          contextIds: targets.contextIds,
        });
      }
      deps.state.clearSession(chatKey);
      for (const context of deps.state.listTurns()) {
        if (
          context.chatKey === chatKey &&
          context.state === "context_only" &&
          !context.consumedBy &&
          (!source ||
            (context.replyTarget?.channel === source.channel &&
              context.replyTarget?.conversationId === source.conversationId &&
              sameAuthor(source.channel, context.replyTarget?.sender ?? "", source.sender ?? "")))
        )
          deps.state.updateTurn(context.id, { consumedBy: "session-reset" });
      }
      deps.logger.info("session.reset", { chatKey });
      return true;
    },

    async abortTurn(chatKey, channel, source, turnIds) {
      const selected = (turn: DurableTurn) =>
        !source ||
        (turn.replyTarget?.channel === source.channel &&
          turn.replyTarget?.conversationId === source.conversationId &&
          sameAuthor(source.channel, turn.replyTarget?.sender ?? "", source.sender ?? ""));
      const turns = deps.state
        .listTurns()
        .filter(
          (turn) =>
            turn.chatKey === chatKey &&
            (!turnIds || turnIds.includes(turn.id)) &&
            ACTIVE.has(turn.state) &&
            selected(turn) &&
            (!channel ||
              (turn.replyTarget?.channel === channel &&
                (turn.kind === "normal" || Boolean(turn.companion)))),
        );
      let uncertain = false;
      for (const captured of turns) {
        const turn = deps.state.getTurn(captured.id);
        if (!turn || !ACTIVE.has(turn.state) || !selected(turn)) continue;
        if (turn.state === "delivery_started" || turn.uncertainStage === "delivery") continue;
        const executing =
          ["submitting", "submitted"].includes(turn.state) ||
          (turn.uncertainStage === "submission" && !turn.executionFenced);
        if (executing) {
          deps.state.updateTurn(turn.id, {
            state: "paused",
            uncertainStage: "submission",
            error: "Stop is awaiting native execution confirmation.",
          });
          if (!(await fenceUnconfirmed(turn).catch(() => false))) {
            uncertain = true;
            continue;
          }
        }
        const latest = deps.state.getTurn(turn.id);
        if (
          !latest ||
          !ACTIVE.has(latest.state) ||
          !selected(latest) ||
          latest.state === "delivery_started" ||
          latest.uncertainStage === "delivery"
        )
          continue;
        if (
          !deps.state.transitionTurn(
            turn.id,
            ["hydrating", "paused", "queued", "submitting", "submitted", "completed"],
            { state: "interrupted", executionFenced: true },
          )
        ) {
          uncertain = true;
          continue;
        }
        activityEvent(latest, "cancelled");
        settle(turn.id, undefined);
      }
      if (uncertain)
        throw new Error(
          "Stop requested, but the host has not confirmed that execution ended. This conversation remains blocked.",
        );
      return turns.length > 0;
    },

    status(chatKey) {
      const busy = deps.state
        .listTurns()
        .some(
          (turn) => turn.chatKey === chatKey && ACTIVE.has(turn.state) && !turn.executionFenced,
        );
      return { busy, sessionID: deps.state.getSession(chatKey) };
    },

    async catchUp() {
      if (deps.config.gateway.slackEnabled) {
        await activity.recover();
        for (const turn of deps.state.listTurns())
          if (turn.replyTarget?.slack && (TERMINAL.has(turn.state) || turn.executionFenced))
            progress.notify(
              turn.replyTarget.slack,
              turn.state === "delivered" ? "completed" : "cancelled",
            );
        await progress.recover();
      }
      const recoverable = deps.state
        .listTurns()
        .filter((turn) => !TERMINAL.has(turn.state) && !turn.hostedCapture && !turn.a2aContext)
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const turn of recoverable) {
        if (turn.state === "delivery_started" && whatsappPreflightOnly(turn)) {
          const completed = deps.state.updateTurn(turn.id, { state: "completed" });
          if (completed) enqueue(completed);
        } else if (turn.state === "delivery_started") {
          deps.state.updateTurn(turn.id, {
            state: turn.companion ? "paused" : "failed",
            uncertainStage: "delivery",
            executionFenced: true,
            error: "Reply delivery outcome is ambiguous after restart.",
          });
        } else enqueue(turn);
      }
    },

    async close() {
      closing = true;
      await activity.close();
      await progress.close();
      for (const turn of deps.state.listTurns()) {
        if (turn.ownerId === ownerId && turn.state !== "delivery_started")
          deps.state.updateTurn(turn.id, { ownerId: undefined, leaseUntil: 0 });
      }
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function extractText(res: unknown): string | undefined {
  const data = (res as any)?.data ?? res;
  const parts = data?.parts;
  if (!Array.isArray(parts)) return undefined;
  const text = parts
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("")
    .trim();
  return text.length > 0 ? text : undefined;
}
