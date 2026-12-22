import type { ActiveA2ATurn } from "../a2a-context.js";
import type { InkboxRuntime } from "../client.js";
import type { ResolvedConfig } from "../config.js";
import type { HostClient as OpencodeClient } from "../host/types.js";
import type { SlackRoute } from "../slack.js";
import type { CompanionTurn } from "./companion.js";
import type { HostedSmsAttempt } from "./hosted-call-registry.js";
import type { StateStore } from "./state.js";

export interface GatewayLogger {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
}

// Everything gateway modules are allowed to depend on. The same deps object
// works in both deployments: sidecar (opencode client points at a server URL)
// and in-plugin (opencode client is the host-provided one). Gateway state
// never crosses process boundaries except through `opencode` (server-side)
// or `state` (the state file).
export interface GatewayDeps {
  inkbox: InkboxRuntime;
  opencode: OpencodeClient;
  config: ResolvedConfig;
  state: StateStore;
  logger: GatewayLogger;
  // Directory gateway sessions are created against.
  directory: string;
}

export type Channel = "email" | "sms" | "imessage" | "whatsapp" | "slack" | "voice";

// A peer agent identity the backend resolved for an inbound sender. Webhooks
// carry these under `data.agent_identities`; a sender with no contact match
// but exactly one resolved identity is labeled with it instead of unknown.
export interface SenderAgentIdentity {
  id: string;
  handle?: string;
  displayName?: string;
}

// A verified, parsed inbound message ready for session dispatch.
export interface InboundMessage {
  backgroundRef?: string;
  channel: Channel;
  slack?: SlackRoute;
  whatsappSource?: {
    replyContext?: string;
    agentMentioned?: boolean;
    mentions?: import("../whatsapp-groups.js").WhatsAppMention[];
    autoReplyTarget?: string;
    messageId: string;
    identityId: string;
    mediaIds?: string[];
    reactionId?: string;
    targetMessageId?: string;
    reactionRevision?: number;
    parentMessageId?: string | null;
    threadId?: string | null;
    rootMessageId?: string | null;
  };
  imessageSource?: {
    messageId: string;
    conversationId: string;
    parentMessageId?: string | null;
    threadId?: string | null;
    rootMessageId?: string | null;
  };
  // Stable per-human key: resolved contact id when available, else a
  // per-channel thread key, else the raw sender address.
  chatKey: string;
  // Sender address: email address or E.164 number.
  from: string;
  // Channel-native conversation identifiers.
  conversationId?: string;
  threadId?: string;
  subject?: string;
  // Provider message id (dedup) and, for email, the RFC 5322 Message-ID
  // used to thread replies.
  messageId?: string;
  rfcMessageId?: string;
  contactId?: string;
  contactName?: string;
  contactCompany?: string;
  contactEmails?: string[];
  contactPhones?: string[];
  contactNotes?: string;
  contactMemories?: string[];
  // The sender's resolved peer agent identity; set only when no contact
  // matched and the identity is unambiguous.
  senderAgent?: SenderAgentIdentity;
  text: string;
  rawText?: string;
  reaction?: boolean;
  // Local paths of downloaded attachments/media, appended to the framed
  // message so the agent can read them.
  mediaPaths: string[];
  // Number of rapid-fire fragments merged into this message (burst batching);
  // absent or 1 for a normal single message.
  burst?: number;
  // Present when the message arrived in a group conversation.
  group?: { participantCount: number; participants?: string[]; name?: string };
}

// Where a session's replies are delivered — always the last-used modality.
export interface ReplyTarget {
  whatsappCompanion?: {
    handle: string;
    scopeId: string;
    activationId: string;
    conversationId: string;
  };
  channel: Channel;
  slack?: SlackRoute;
  whatsappSource?: {
    replyContext?: string;
    agentMentioned?: boolean;
    mentions?: import("../whatsapp-groups.js").WhatsAppMention[];
    autoReplyTarget?: string;
    messageId: string;
    identityId: string;
    mediaIds?: string[];
    reactionId?: string;
    targetMessageId?: string;
    reactionRevision?: number;
    parentMessageId?: string | null;
    threadId?: string | null;
    rootMessageId?: string | null;
  };
  imessageSource?: {
    messageId: string;
    conversationId: string;
    parentMessageId?: string | null;
    threadId?: string | null;
    rootMessageId?: string | null;
  };
  to?: string;
  conversationId?: string;
  subject?: string;
  rfcMessageId?: string;
  messageId?: string;
  sender?: string;
  companionSponsor?: string;
  group?: boolean;
  companionMode?: boolean;
  companion?: { replyToMessageId: string; to: string[]; cc: string[] };
}

// "normal" turns are interruptible by newer inbound messages; "capture"
// turns (delivery failures, external events, post-call actions) always run
// to completion and never deliver their text as a channel reply by default.
export type TurnKind = "normal" | "capture";

export class HostedCaptureDeferredError extends Error {
  constructor() {
    super("Hosted-call capture deferred because the gateway is closing.");
    this.name = "HostedCaptureDeferredError";
  }
}

export interface TurnRequest {
  kind: TurnKind;
  // Fully framed message text (channel tag + body + media paths).
  text: string;
  // Deliver the assistant's reply to replyTarget when true.
  deliver: boolean;
  replyTarget?: ReplyTarget;
}

export interface CommandTargets {
  turnIds: string[];
  contextIds: string[];
  sessionGeneration: number;
}

export interface SessionManager {
  freezeAdmission?(): void;
  resolvePermissionOwner?(
    permission: import("./escalation.js").PendingPermission,
    signal: AbortSignal,
  ): Promise<import("./escalation.js").PermissionOwner | undefined>;
  permissionOwnerCurrent?(owner: import("./escalation.js").PermissionOwner): boolean;
  permissionActivity?(target: ReplyTarget, waiting: boolean): void;
  authorizeReply?(target: ReplyTarget): Promise<void>;
  stopSlack?(route: SlackRoute, chatKey?: string): Promise<void>;
  acceptCompanion?(
    turn: CompanionTurn,
    text: string,
    target?: ReplyTarget,
    backgroundRef?: string,
  ): Promise<void>;
  ownsCompanionDelivery?(channel: Channel, messageId?: string, conversationId?: string): boolean;
  // Enqueue a normal turn for this message's chatKey (interrupts an
  // in-flight normal turn per the interrupt semantics).
  handleInbound(msg: InboundMessage): Promise<void>;
  // Run a capture turn; resolves with the assistant text (not delivered).
  runCapture(chatKey: string, text: string): Promise<string | undefined>;
  // Run an inbound-source capture turn keyed by delivery id. A turn already
  // recorded for that delivery is rejoined (after a restart) rather than repeated;
  // rejects if that turn failed or was interrupted.
  // With timeoutMs, a turn still running that long after it starts is stopped and rejects.
  runInbound(
    chatKey: string,
    text: string,
    deliveryId: string,
    timeoutMs?: number,
  ): Promise<string | undefined>;
  // Run an already-framed turn and return the assistant text without
  // delivering it anywhere (used by the voice bridge to speak the reply).
  runText(chatKey: string, framedText: string): Promise<string | undefined>;
  runHostedCapture?(
    chatKey: string,
    framedText: string,
    capture: {
      identityId: string;
      callId: string;
      phase: "initial" | "correction";
      expectedTarget: string;
    },
    backgroundRef?: string,
  ): Promise<{ output?: string; attempt?: HostedSmsAttempt }>;
  hostedCaptureState?(
    identityId: string,
    callId: string,
    phase: "initial" | "correction",
  ): "pending" | "completed" | undefined;
  runA2A(
    chatKey: string,
    framedText: string,
    context: ActiveA2ATurn,
    backgroundRef?: string,
    handoff?: { ready(): Promise<void>; resume(): void },
  ): Promise<string | undefined>;
  summarizeA2AProgress?(chatKey: string, taskId: string, previousUpdate: string): Promise<string>;
  retireSubmittedA2A?(taskId: string, contextId: string, messageId: string): Promise<boolean>;
  abortA2A(chatKey: string, taskId: string): Promise<boolean>;
  // Control-command support.
  resetSession(
    chatKey: string,
    source?: Pick<ReplyTarget, "channel" | "conversationId" | "sender">,
    targets?: CommandTargets,
  ): Promise<boolean | void>;
  abortTurn(
    chatKey: string,
    channel?: Channel,
    source?: Pick<ReplyTarget, "channel" | "conversationId" | "sender">,
    turnIds?: string[],
  ): Promise<boolean>;
  status(chatKey: string): { busy: boolean; sessionID?: string };
  // Resume durable accepted work after a gateway restart.
  catchUp(): Promise<void>;
  // Stop accepting work without aborting durable accepted turns.
  close(): Promise<void>;
}

// Raw verified webhook: the provider that authenticated it plus the parsed
// body. Routing keys off the verified source, never the body's claims.
export interface VerifiedEvent {
  backgroundRef?: string;
  provider: string;
  verified: boolean;
  eventType?: string;
  requestId?: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

export interface WebhookProvider {
  name: string;
  // Does this request carry my fingerprint (headers)?
  matches(headers: Record<string, string>): boolean;
  // Verify the raw body against my secret. Fail closed: no secret => false.
  verify(input: {
    body: Buffer;
    headers: Record<string, string>;
    secret: string | undefined;
  }): Promise<boolean> | boolean;
  // Env var the secret is read from (Inkbox itself uses the signing key).
  secretEnvVar(): string | undefined;
}

export interface GatewayHandle {
  dispatchVerified?(
    id: string,
    event: VerifiedEvent,
  ): Promise<import("./delivery-work.js").DeliveryOutcome>;
  eventState?(id: string): import("./delivery-work.js").DeliveryOutcome;
  quarantineDelivery?(id: string): void;
  activity?(): { pending: number; uncertain: number };
  ready?(): boolean;
  publicUrl: string;
  // Rejects when the inbound transport dies after startup; the sidecar exits
  // nonzero on it so a service manager restarts (and reconnects) the gateway.
  failed?: Promise<void>;
  close(): Promise<void>;
}
