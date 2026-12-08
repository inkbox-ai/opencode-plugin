import type { CallEndedWebhookPayload } from "@inkbox/sdk";
import type { InkboxRuntime } from "../client.js";
import type { ResolvedConfig, ResolvedGatewayConfig } from "../config.js";
import { noteNativeFailure, ownsNativeFailure } from "../imessage-native.js";
import { VOICE_NOTE_WAIT_MS, voiceNoteContext } from "../voice-notes.js";
import {
  isWhatsAppGroup,
  mentionContext,
  nativeMentions,
  renderWhatsAppReplyContext,
  resolvedWhatsAppGroup,
  UnsupportedWhatsAppGroupSDK,
  whatsappDestination,
} from "../whatsapp-groups.js";
import {
  hasWhatsAppGroupShape,
  recordWhatsAppStatus,
  WHATSAPP_EVENTS,
  WHATSAPP_MAX_MEDIA_BYTES,
} from "../whatsapp-native.js";
import type { BurstBuffer } from "./burst.js";
import { companionChatKey, companionMetadata } from "./companion.js";
import { matchedContactMemories } from "./contact-memories.js";
import type { ChatKeyInput, ContactResolver } from "./contacts.js";
import { normalizeAddress } from "./contacts.js";
import type { NotifyOnce } from "./dedup.js";
import { deliveryFailureKey, deliveryFailureRecovery } from "./delivery-policy.js";
import { isSuccessfulHostedSmsMessage } from "./hosted-call-registry.js";
import { downloadMedia, mediaDir } from "./media.js";
import { SILENT } from "./prompts.js";
import { dispatchSlack } from "./slack.js";
import { createStateStore, type StateStore } from "./state.js";
import type {
  Channel,
  GatewayLogger,
  InboundMessage,
  ReplyTarget,
  SenderAgentIdentity,
  SessionManager,
  VerifiedEvent,
} from "./types.js";

// Carrier control words are acknowledged by Inkbox, not the agent — drop them.
const CONTROL_WORDS = new Set([
  "stop",
  "start",
  "help",
  "unstop",
  "unsubscribe",
  "cancel",
  "end",
  "quit",
]);

export interface DispatchDeps {
  config: ResolvedConfig;
  inkbox: InkboxRuntime;
  contacts: ContactResolver;
  sessions: SessionManager;
  notify: NotifyOnce;
  logger: GatewayLogger;
  state?: StateStore;
  // When set, rapid-fire SMS/iMessage fragments are batched per chat into
  // one merged turn instead of dispatched individually.
  bursts?: BurstBuffer;
  // Handle a verified non-Inkbox (external) webhook.
  onExternal?(event: VerifiedEvent): Promise<void>;
  onHostedCallEnded?(event: CallEndedWebhookPayload): Promise<void>;
  // Set only in local delivery mode.
  onInbound?(event: VerifiedEvent, sessions: SessionManager): Promise<boolean>;
}

function messageChatKey(deps: DispatchDeps, input: ChatKeyInput, participants: number): string {
  return deps.contacts.chatKeyFor({
    ...input,
    contactId:
      participants > 1 ||
      (input.channel === "imessage" && deps.config.gateway.imessageThreadedReplies)
        ? undefined
        : input.contactId,
  });
}

const whatsappIngress = new WeakMap<InkboxRuntime, Map<string, Promise<boolean>>>();

// Route a verified event to the right handler. Returns false only on a
// genuine processing failure (so the request id rolls back and the sender
// may retry); filtered/ignored events return true (ack, no retry).
export async function dispatchEvent(deps: DispatchDeps, event: VerifiedEvent): Promise<boolean> {
  const eventType = event.eventType ?? inferType(event.body);
  if (eventType?.startsWith("whatsapp.")) {
    if (event.provider !== "inkbox" || !event.verified) return false;
    if (eventType !== "whatsapp.received") return handleWhatsApp(deps, event);
    const message = resourceOf(event.body, "message");
    if (!message || typeof message.conversation_id !== "string") return handleWhatsApp(deps, event);
    let runs = whatsappIngress.get(deps.inkbox);
    if (!runs) {
      runs = new Map();
      whatsappIngress.set(deps.inkbox, runs);
    }
    const key = JSON.stringify([message.agent_identity_id, message.conversation_id]);
    const task = (runs.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(() => handleWhatsApp(deps, event));
    runs.set(key, task);
    return task.finally(() => {
      if (runs.get(key) === task) runs.delete(key);
    });
  }
  if (event.provider !== "inkbox") {
    if (deps.onExternal) {
      void deps
        .onExternal(event)
        .catch((error) => deps.logger.error("external.dispatch_failed", { error: String(error) }));
    }
    return true;
  }
  const type = event.eventType ?? inferType(event.body);
  if (type?.startsWith("slack.")) return dispatchSlack(deps, event);
  if (type?.startsWith("computer.")) return handleComputer(deps, type, event);
  switch (type) {
    case "message.received":
      return handleInbound(deps, "email", event);
    case "text.received":
      return handleInbound(deps, "sms", event);
    case "imessage.received":
      return handleInbound(deps, "imessage", event);
    case "imessage.reaction_received":
      return handleReaction(deps, event);
    case "text.delivery_failed":
    case "imessage.delivery_failed":
    case "message.bounced":
    case "message.failed":
      return handleDeliveryFailure(deps, type, event);
    case "inbound.received":
      if (deps.onInbound) return deps.onInbound(event, deps.sessions);
      deps.logger.info("dispatch.ignored", { type });
      return true;
    case "call.ended":
      if (deps.onHostedCallEnded) {
        await deps.onHostedCallEnded(event.body as unknown as CallEndedWebhookPayload);
      }
      return true;
    // Carrier uncertainty, not a failure — the message usually landed, so a
    // capture here would prompt a resend of a message that was delivered.
    // Ack and log only.
    case "text.delivery_unconfirmed":
      deps.logger.info("dispatch.delivery_unconfirmed", { type });
      return true;
    default:
      deps.logger.info("dispatch.ignored", { type });
      return true;
  }
}

const COMPUTER_ID = /^[A-Za-z0-9_-]{1,128}$/;

function markerField(v: unknown): string | undefined {
  return (
    str(v)
      ?.replace(/[[\]\r\n]/g, " ")
      .trim()
      .slice(0, 64) || undefined
  );
}

// Each computer gets its own capture session, apart from every contact's chat.
function handleComputer(deps: DispatchDeps, type: string, event: VerifiedEvent): boolean {
  const data = record(event.body.data);
  const computerId = str(data?.computer_id);
  const eventType = markerField(type);
  if (!computerId || !COMPUTER_ID.test(computerId) || !eventType) {
    deps.logger.info("dispatch.ignored", { type });
    return true;
  }
  const state = markerField(data?.state);
  const failure = markerField(data?.failure_category);
  const marker = [`event=${eventType}`, `computer_id=${computerId}`];
  const details = [`Computer ${computerId}: ${eventType}.`];
  if (state) {
    marker.push(`state=${state}`);
    details.push(`State: ${state}.`);
  }
  if (failure) {
    marker.push(`failure_category=${failure}`);
    details.push(`Failure category: ${failure}.`);
  }
  const text = [
    `[inkbox:computer ${marker.join(" ")}]`,
    details.join(" "),
    `This is a lifecycle notice for a computer you own. If no follow-up is needed, reply with exactly ${SILENT}.`,
  ].join("\n");
  void deps.sessions
    .runCapture(`computer:${computerId}`, text)
    .catch((err) => deps.logger.error("turn.dispatch_failed", { error: String(err) }));
  return true;
}

function inferType(body: Record<string, unknown>): string | undefined {
  return typeof body.event_type === "string" ? body.event_type : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function firstString(v: unknown): string | undefined {
  return Array.isArray(v) ? str(v[0]) : undefined;
}

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

// Inbound webhooks wrap the resource under `data`, keyed by channel: mail and
// iMessage messages under `message`, texts under `text_message`, reactions
// under `reaction`. Return the sub-resource for the given key.
function resourceOf(
  body: Record<string, unknown>,
  key: "message" | "text_message" | "reaction",
): Record<string, unknown> | undefined {
  const data = record(body.data) ?? body;
  return record(data[key]);
}

// Media items carry a `url`; collect them regardless of channel.
function mediaUrlsOf(resource: Record<string, unknown>): string[] {
  const media = resource.media;
  if (!Array.isArray(media)) return [];
  return media
    .map((item) => (record(item) ? str((item as Record<string, unknown>).url) : undefined))
    .filter((u): u is string => Boolean(u));
}

async function selfAddresses(inkbox: InkboxRuntime): Promise<Set<string>> {
  try {
    const id = await inkbox.getIdentity();
    const out = new Set<string>();
    if (id.emailAddress) out.add(id.emailAddress.toLowerCase());
    if (id.phoneNumber?.number) out.add(id.phoneNumber.number.toLowerCase());
    return out;
  } catch {
    return new Set();
  }
}

export function senderAllowed(
  from: string,
  contactId: string | undefined,
  g: ResolvedGatewayConfig,
): boolean {
  if (g.allowedInboundContactIds.length > 0) {
    if (!contactId || !g.allowedInboundContactIds.includes(contactId)) return false;
  }
  if (g.allowAllUsers || g.allowedUsers.length === 0) return true;
  const norm = from.trim().toLowerCase();
  return g.allowedUsers.some((u) => u.trim().toLowerCase() === norm);
}

// Per-channel field extraction from the sub-resource. Mail is keyed by email
// address and RFC Message-ID; texts by remote number + conversation; iMessage
// by remote number + conversation, with `content` as the body.
function extractInbound(
  channel: Exclude<Channel, "voice" | "slack">,
  body: Record<string, unknown>,
): {
  resource?: Record<string, unknown>;
  from?: string;
  text: string;
  subject?: string;
  conversationId?: string;
  threadId?: string;
  messageId?: string;
  rfcMessageId?: string;
} {
  if (channel === "email") {
    const r = resourceOf(body, "message");
    return {
      resource: r,
      from: str(r?.from_address),
      text: str(r?.body) ?? "",
      subject: str(r?.subject),
      threadId: str(r?.thread_id),
      messageId: str(r?.id),
      rfcMessageId: str(r?.message_id),
    };
  }
  if (channel === "sms") {
    const r = resourceOf(body, "text_message");
    return {
      resource: r,
      from: str(r?.sender_phone_number) ?? str(r?.remote_phone_number),
      text: str(r?.text) ?? "",
      conversationId: str(r?.conversation_id),
      messageId: str(r?.id),
    };
  }
  const r = resourceOf(body, "message");
  return {
    resource: r,
    from: str(r?.sender_number) ?? str(r?.remote_number),
    text: str(r?.content) ?? "",
    conversationId: str(r?.conversation_id),
    messageId: str(r?.id),
  };
}

async function handleInbound(
  deps: DispatchDeps,
  channel: Exclude<Channel, "voice" | "slack">,
  event: VerifiedEvent,
): Promise<boolean> {
  const info = extractInbound(channel, event.body);
  const companion = event.body.companion;
  if (companion != null) {
    if (!event.verified || !deps.sessions.acceptCompanion) {
      throw new Error("Companion mode requires verified delivery and a compatible receiver.");
    }
    const metadata = companionMetadata(companion);
    const expectedChannel = channel === "email" ? "mail" : channel === "sms" ? "phone" : channel;
    if (
      (info.resource?.direction !== undefined && info.resource.direction !== "inbound") ||
      metadata.channel !== expectedChannel ||
      !info.from ||
      !info.messageId ||
      (info.conversationId ?? info.threadId) !== metadata.conversation_id
    ) {
      throw new Error("Companion conversation does not match the received message.");
    }
    const identity = await deps.inkbox.getIdentity();
    if (!identity.id || !identity.agentHandle)
      throw new Error("Companion identity is unavailable.");
    let target: ReplyTarget | undefined;
    if (metadata.phase === "ordinary") {
      const contact = await deps.contacts.resolve(info.from);
      if (!senderAllowed(info.from, contact.contactId, deps.config.gateway)) {
        return true;
      }
      target = {
        channel,
        conversationId: metadata.conversation_id,
        subject: info.subject,
        messageId: info.messageId,
        sender: info.from,
        to: info.from,
      };
    }
    await deps.sessions.acceptCompanion(
      {
        metadata,
        ...(Array.isArray(info.resource?.media) &&
        info.resource.media.some(
          (item) => item && typeof item === "object" && "transcription" in item,
        )
          ? {
              voiceNoteEvent: structuredClone(event.body),
              voiceNoteDeadline: Date.now() + VOICE_NOTE_WAIT_MS,
            }
          : {}),
        identityId: identity.id,
        environment: deps.config.baseUrl,
        rawText: info.text,
        senderAccess: str(info.resource?.sender_access),
        emailAddress: identity.emailAddress ?? undefined,
        toAddresses: Array.isArray(info.resource?.to_addresses)
          ? info.resource.to_addresses.filter((value): value is string => typeof value === "string")
          : [],
        handle: identity.agentHandle,
        sourceId: info.messageId,
        ...(channel === "imessage" &&
        deps.config.gateway.imessageThreadedReplies &&
        info.conversationId
          ? {
              imessageSource: {
                messageId: info.messageId,
                conversationId: info.conversationId,
                parentMessageId:
                  typeof info.resource?.reply_to_message_id === "string"
                    ? info.resource.reply_to_message_id
                    : null,
                threadId:
                  typeof info.resource?.thread_id === "string" ? info.resource.thread_id : null,
                rootMessageId:
                  typeof info.resource?.thread_root_message_id === "string"
                    ? info.resource.thread_root_message_id
                    : null,
              },
            }
          : {}),
        from: info.from,
        initialization: metadata.phase === "initialization",
        mailBodyPending:
          channel === "email" &&
          (info.resource?.body_truncated === true ||
            ["truncated", "unavailable"].includes(String(info.resource?.body_state)) ||
            (info.resource?.has_attachments === true &&
              !Array.isArray(info.resource?.attachments)) ||
            typeof info.resource?.body !== "string"),
        subject: info.subject,
      },
      `${info.from} at ${str(info.resource?.created_at) ?? str(event.body.timestamp) ?? "unknown time"}: ${info.text}\n${JSON.stringify(info.resource?.media ?? info.resource?.attachments ?? [])}`,
      target,
    );
    deps.logger.info("companion.accepted", {
      chatKey: companionChatKey(identity.id, metadata, deps.config.baseUrl),
    });
    return true;
  }
  const from = info.from;
  if (!from) {
    deps.logger.warn("dispatch.no_sender", { channel });
    return true;
  }

  const selves = await selfAddresses(deps.inkbox);
  if (selves.has(from.toLowerCase())) return true;

  if (channel === "sms" && CONTROL_WORDS.has(info.text.trim().toLowerCase())) return true;

  const resolved = await deps.contacts.resolve(from);
  const contactId = resolved.contactId;
  if (!senderAllowed(from, contactId, deps.config.gateway)) {
    deps.logger.info("dispatch.blocked_sender", { channel });
    return true;
  }

  const participants = await conversationParticipants(
    deps,
    channel,
    info.conversationId,
    event.body,
  );
  if (channel !== "email" && participants > 1 && !info.conversationId) {
    deps.logger.warn("dispatch.group_missing_conversation", { channel });
    return true;
  }
  const chatKey = messageChatKey(
    deps,
    {
      contactId,
      channel,
      threadId: info.threadId,
      conversationId: info.conversationId,
      from,
    },
    participants,
  );

  const mediaUrls = info.resource ? mediaUrlsOf(info.resource) : [];
  const mediaPaths =
    mediaUrls.length > 0
      ? await downloadMedia(mediaUrls, { dir: mediaDir(deps.config), logger: deps.logger })
      : [];

  const contactMemories = deps.config.gateway.contactMemories
    ? matchedContactMemories(event.body, {
        channel,
        from,
        contactId,
        allowSoleContactFallback: channel !== "email" && participants <= 1,
      })
    : [];

  // A sender with no contact match may still be a recognized peer agent —
  // label the turn with the resolved identity instead of unknown_in_inkbox.
  // Skipped for phone-channel groups, where a lone identity may belong to a
  // participant other than the sender.
  const senderAgent =
    contactId || (channel !== "email" && participants > 1)
      ? undefined
      : senderAgentIdentity(channel, event.body, from);

  const msg: InboundMessage = {
    channel,
    chatKey,
    from,
    conversationId: info.conversationId,
    threadId: info.threadId,
    subject: info.subject,
    messageId: info.messageId,
    rfcMessageId: info.rfcMessageId,
    ...resolved,
    ...(channel === "imessage" &&
    deps.config.gateway.imessageThreadedReplies &&
    info.messageId &&
    info.conversationId
      ? {
          imessageSource: {
            messageId: info.messageId,
            conversationId: info.conversationId,
            parentMessageId:
              typeof info.resource?.reply_to_message_id === "string"
                ? info.resource.reply_to_message_id
                : null,
            threadId: typeof info.resource?.thread_id === "string" ? info.resource.thread_id : null,
            rootMessageId:
              typeof info.resource?.thread_root_message_id === "string"
                ? info.resource.thread_root_message_id
                : null,
          },
        }
      : {}),
    ...(contactMemories.length ? { contactMemories } : {}),
    ...(senderAgent ? { senderAgent } : {}),
    text: [info.text, voiceNoteContext(info.resource)].filter(Boolean).join("\n\n"),
    rawText: info.text,
    mediaPaths,
    ...(participants > 1
      ? { group: { participantCount: participants, participants: participantNames(event.body) } }
      : {}),
  };

  // A media-only message still wakes the agent.
  if (msg.text.trim() === "" && msg.mediaPaths.length === 0) {
    deps.logger.info("dispatch.empty", { channel });
    return true;
  }

  if (msg.imessageSource) {
    await deps.sessions.handleInbound(msg);
    return true;
  }

  // Batch phone-channel fragments when enabled; slash commands bypass the
  // window so control replies stay immediate.
  if (deps.bursts && channel !== "email" && !msg.group && !msg.text.trim().startsWith("/")) {
    deps.bursts.add(msg);
    return true;
  }

  // Kick off the turn without blocking the webhook response — a model run can
  // take minutes, and holding the HTTP request open makes the provider retry.
  void deps.sessions
    .handleInbound(msg)
    .catch((err) => deps.logger.error("turn.dispatch_failed", { error: String(err) }));
  return true;
}

// Group detection: the number of distinct remote parties resolved for the
// event (contacts + identities), when the platform reports more than one.
function countParticipants(body: Record<string, unknown>): number {
  const data = record(body.data);
  const contacts = Array.isArray(data?.contacts) ? data?.contacts.length : 0;
  const identities = Array.isArray(data?.agent_identities) ? data?.agent_identities.length : 0;
  // Phone-channel events can name their participants inline, and a conversation
  // flagged as a group is one even when only the sender resolved.
  const resource = record(data?.message) ?? record(data?.text_message) ?? record(data?.reaction);
  const inline = Array.isArray(resource?.participants) ? resource.participants.length : 0;
  const flagged = Boolean(resource?.is_group ?? resource?.isGroup);
  return Math.max(contacts, identities, inline, flagged ? 2 : 0);
}

// Names of the resolved remote parties on the event, for the group frame tag.
function participantNames(body: Record<string, unknown>): string[] {
  const data = record(body.data);
  const names: string[] = [];
  for (const c of Array.isArray(data?.contacts) ? data.contacts : []) {
    const n = str(record(c)?.name);
    if (n) names.push(n);
  }
  for (const a of Array.isArray(data?.agent_identities) ? data.agent_identities : []) {
    const rec = record(a);
    const n = str(rec?.display_name) ?? str(rec?.agent_handle);
    if (n) names.push(n);
  }
  return names;
}

// The sender's backend-resolved peer agent identity, trusted only when it is
// unambiguous: exactly one identity on the event, and for mail only the
// `from`-bucket entry whose address matches the sender (mail resolves
// identities per recipient bucket). Zero or many matches means unknown.
function senderAgentIdentity(
  channel: Exclude<Channel, "voice" | "slack">,
  body: Record<string, unknown>,
  from: string,
): SenderAgentIdentity | undefined {
  const data = record(body.data);
  const entries = (Array.isArray(data?.agent_identities) ? data.agent_identities : [])
    .map((entry) => record(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && str(entry.id)));
  const matches =
    channel === "email"
      ? entries.filter(
          (entry) =>
            str(entry.bucket) === "from" &&
            normalizeAddress(str(entry.address) ?? "") === normalizeAddress(from),
        )
      : entries;
  if (matches.length !== 1) return undefined;
  const id = str(matches[0].id);
  if (!id) return undefined;
  const handle = str(matches[0].agent_handle);
  const displayName = str(matches[0].display_name);
  return { id, ...(handle ? { handle } : {}), ...(displayName ? { displayName } : {}) };
}

async function handleReaction(deps: DispatchDeps, event: VerifiedEvent): Promise<boolean> {
  const r = resourceOf(event.body, "reaction");
  const from = str(r?.remote_number);
  const conversationId = str(r?.conversation_id);
  const reaction = str(r?.custom_emoji) ?? str(r?.reaction) ?? "reaction";
  const targetMessageId = str(r?.target_message_id);
  if (!from) return true;
  const resolved = await deps.contacts.resolve(from);
  if (!senderAllowed(from, resolved.contactId, deps.config.gateway)) return true;
  const participants = await conversationParticipants(deps, "imessage", conversationId, event.body);
  if (participants > 1 && !conversationId) return true;
  const chatKey = messageChatKey(
    deps,
    {
      contactId: resolved.contactId,
      channel: "imessage",
      conversationId,
      from,
    },
    participants,
  );
  const senderAgent = resolved.contactId
    ? undefined
    : senderAgentIdentity("imessage", event.body, from);
  // Reactions carry reply-restraint guidance: a tapback is a lightweight
  // signal, and most warrant no visible reply at all.
  const who = resolved.contactName ?? senderAgent?.displayName ?? senderAgent?.handle ?? from;
  const contactMemories = deps.config.gateway.contactMemories
    ? matchedContactMemories(event.body, {
        channel: "imessage",
        from,
        contactId: resolved.contactId,
        allowSoleContactFallback: participants <= 1,
      })
    : [];
  const text = [
    `[reaction: ${reaction}${targetMessageId ? ` target_message_id=${targetMessageId}` : ""}]`,
    `${who} reacted with a '${reaction}' tapback to your message.`,
    "A reaction is a lightweight signal, not always a request for a reply — a 'question' " +
      "tapback usually wants a follow-up; 'love', 'like', 'laugh', or 'dislike' are usually " +
      `just acknowledgement. If no reply is warranted, reply with exactly ${SILENT}.`,
  ].join("\n");
  void deps.sessions
    .handleInbound({
      channel: "imessage",
      chatKey,
      from,
      conversationId,
      ...resolved,
      ...(contactMemories.length ? { contactMemories } : {}),
      ...(senderAgent ? { senderAgent } : {}),
      text,
      reaction: true,
      ...(participants > 1 ? { group: { participantCount: participants } } : {}),
      mediaPaths: [],
      messageId: str(r?.id),
    })
    .catch((err) => deps.logger.error("turn.dispatch_failed", { error: String(err) }));
  return true;
}

// Delivery failures wake the session as a capture turn (reply not delivered),
// deduped once per message id so a retry storm doesn't repeat the nudge.
async function handleDeliveryFailure(
  deps: DispatchDeps,
  type: string,
  event: VerifiedEvent,
): Promise<boolean> {
  // Failure payloads carry the same sub-resource as their channel's messages.
  const isText = type.startsWith("text");
  const isImessage = type.startsWith("imessage");
  const r = resourceOf(event.body, isText ? "text_message" : "message");
  if (str(r?.direction)?.toLowerCase() === "inbound") return true;
  const messageId = str(r?.id);
  const companionConversationId = str(r?.conversation_id) ?? str(r?.thread_id);
  const channel = isImessage ? "imessage" : isText ? "sms" : "email";
  let nativeFailureIdentity: string | undefined;
  if (isImessage) {
    const identity = await deps.inkbox.getIdentity();
    const store = deps.state ?? createStateStore();
    if (
      deps.config.gateway.imessageThreadedReplies ||
      ownsNativeFailure(identity.id, messageId, str(r?.conversation_id), store)
    ) {
      if (!event.verified) return true;
      const eventIdentity = str(record(event.body.data)?.identity_id) ?? str(r?.identity_id);
      if (eventIdentity && eventIdentity !== identity.id) return true;
      nativeFailureIdentity = identity.id;
      if (noteNativeFailure(identity.id, messageId, str(r?.conversation_id), store)) {
        deps.logger.info("dispatch.native_imessage_delivery_failure_context_only", { messageId });
        return true;
      }
    }
  }
  if (deps.sessions.ownsCompanionDelivery?.(channel, messageId, companionConversationId)) {
    deps.logger.warn("companion.reply_failed", {
      type,
      messageId,
      conversationId: companionConversationId,
    });
    return true;
  }
  if (isText && messageId && isSuccessfulHostedSmsMessage(messageId)) {
    deps.logger.info("dispatch.hosted_sms_delivery_failed");
    return true;
  }

  const recipientRows = Array.isArray(r?.recipients) ? r.recipients : [];
  const failedRecipient = recipientRows
    .map((item) => record(item))
    .find((item) => str(item?.error_code) || str(item?.error_message) || str(item?.error_reason));
  const to = isText
    ? str(r?.remote_phone_number)
    : isImessage
      ? (str(failedRecipient?.remote_number) ?? str(r?.remote_number))
      : firstString(r?.to_addresses);
  const from = to;
  // Check recoverability before consuming the once-per-TTL notify slot.
  if (!from) return true;
  if (!nativeFailureIdentity && messageId && !deps.notify.shouldNotify(`${type}:${messageId}`))
    return true;
  const { contactId } = await deps.contacts.resolve(from);
  const participants = await conversationParticipants(
    deps,
    channel,
    companionConversationId,
    event.body,
  );
  const chatKey = messageChatKey(
    deps,
    {
      contactId,
      conversationId: companionConversationId,
      threadId: channel === "email" ? companionConversationId : undefined,
      channel: (type.startsWith("imessage")
        ? "imessage"
        : type.startsWith("text")
          ? "sms"
          : "email") as Exclude<Channel, "voice" | "slack">,
      from,
    },
    participants,
  );
  if (nativeFailureIdentity) {
    const conversationId = str(r?.conversation_id);
    if (!messageId || !conversationId || !senderAllowed(from, contactId, deps.config.gateway))
      return true;
    // Proactive sends have no native source owner. Preserve a quiet notice on
    // the signed webhook's route without inventing a source or retrying work.
    const id = `native-failure:route:${JSON.stringify([nativeFailureIdentity, conversationId, messageId])}`;
    (deps.state ?? createStateStore()).reserveTurns([
      {
        id,
        messageID: id,
        chatKey,
        kind: "capture",
        state: "context_only",
        deliver: false,
        text: "An earlier iMessage send in this conversation failed. This is delivery context only, not a new request or authorization to resend its actions or message.",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]);
    return true;
  }
  const reason =
    str(r?.error_detail) ??
    str(r?.error_code) ??
    str(r?.error_reason) ??
    str(failedRecipient?.error_message) ??
    str(failedRecipient?.error_code) ??
    type;
  const conversationId = str(r?.conversation_id);
  const recovery = deliveryFailureRecovery({
    key: deliveryFailureKey(
      isImessage ? "imessage" : isText ? "sms" : "email",
      from,
      conversationId,
    ),
    channel: isImessage ? "imessage" : isText ? "sms" : "email",
    target: from,
    failure: reason,
    failedBody: str(r?.text) ?? str(r?.content) ?? str(r?.snippet) ?? str(r?.subject),
  });
  if (!recovery.prompt) return true;
  void deps.sessions
    .runCapture(chatKey, recovery.prompt)
    .catch((err) => deps.logger.error("turn.dispatch_failed", { error: String(err) }));
  return true;
}

const conversationKinds = new WeakMap<InkboxRuntime, Map<string, number>>();
async function conversationParticipants(
  deps: DispatchDeps,
  channel: Exclude<Channel, "voice" | "slack">,
  id: string | undefined,
  body: Record<string, unknown>,
): Promise<number> {
  const inline = countParticipants(body);
  if (channel === "email" || !id || inline > 1) return inline;
  let cache = conversationKinds.get(deps.inkbox);
  if (!cache) {
    cache = new Map();
    conversationKinds.set(deps.inkbox, cache);
  }
  const key = `${channel}:${id}`;
  const known = cache.get(key);
  if (known !== undefined) return Math.max(inline, known);
  try {
    const identity = await deps.inkbox.getIdentity();
    let summary: { isGroup?: boolean; participants?: unknown[] | null } | undefined;
    if (channel === "imessage" && typeof identity.getIMessageConversation === "function")
      summary = await identity.getIMessageConversation(id);
    else if (channel === "sms" && typeof identity.listTextConversations === "function") {
      for (let offset = 0; offset < 1500; offset += 100) {
        const page = await identity.listTextConversations({ limit: 100, offset });
        summary = page.find((entry) => entry.id === id);
        if (summary || page.length < 100) break;
      }
    }
    if (summary) {
      const count = Math.max(summary.isGroup ? 2 : 0, summary.participants?.length ?? 0);
      cache.set(key, count);
      return Math.max(inline, count);
    }
  } catch (error) {
    deps.logger.warn("conversation.lookup_failed", { channel, error: String(error) });
  }
  return inline;
}

async function handleWhatsApp(deps: DispatchDeps, event: VerifiedEvent): Promise<boolean> {
  if (!event.verified) return false;
  let message = resourceOf(event.body, "message");
  if (!message) return true;
  const group = isWhatsAppGroup(message);
  if (hasWhatsAppGroupShape(message) && !resolvedWhatsAppGroup(message)) return true;
  const companion =
    event.body.companion == null ? undefined : companionMetadata(event.body.companion);
  const identity = await deps.inkbox.getIdentity();
  const type = event.eventType ?? inferType(event.body);
  const sponsoredReceipt =
    type === "whatsapp.received" &&
    group &&
    companion?.channel === "whatsapp" &&
    companion.phase !== "ordinary" &&
    companion.conversation_id === message.conversation_id &&
    message.sender_access === "sponsored";
  if (
    message.agent_identity_id !== identity.id ||
    (message.is_blocked === true && !sponsoredReceipt)
  )
    return true;
  const reaction =
    type === "whatsapp.reaction_received" ? resourceOf(event.body, "reaction") : undefined;
  if (reaction) {
    if (
      !Array.isArray(message.participants) ||
      (!group &&
        (message.participants.length !== 1 || message.remote_number !== message.participants[0])) ||
      reaction.direction !== "inbound" ||
      !["applied", "removed"].includes(String(reaction.status)) ||
      reaction.agent_identity_id !== identity.id ||
      reaction.conversation_id !== message.conversation_id ||
      reaction.target_message_id !== message.id ||
      typeof reaction.id !== "string" ||
      !Number.isInteger(reaction.revision) ||
      Number(reaction.revision) < 1
    )
      return true;
    if (group) {
      const current = await identity.getWhatsAppReaction(String(reaction.id));
      const target = await identity.getWhatsAppMessage(String(reaction.target_message_id));
      if (
        current.id !== reaction.id ||
        current.agentIdentityId !== identity.id ||
        current.conversationId !== message.conversation_id ||
        current.targetMessageId !== message.id ||
        current.direction !== "inbound" ||
        current.remoteNumber !== reaction.remote_number ||
        current.revision !== reaction.revision ||
        current.status !== reaction.status ||
        target.id !== message.id ||
        target.agentIdentityId !== identity.id ||
        target.conversationId !== message.conversation_id ||
        target.isBlocked ||
        !resolvedWhatsAppGroup(target)
      )
        return true;
    }
    message = {
      ...message,
      id: `reaction:${reaction.id}:${reaction.revision}:${reaction.status}`,
      sender_number: reaction.remote_number,
      remote_number: group ? null : reaction.remote_number,
      direction: "inbound",
      media: [],
      content: `WhatsApp reaction ${reaction.status === "removed" ? "removed" : "received"}: ${reaction.emoji} on message ${reaction.target_message_id}. A reaction is context, not a new instruction. Reply only if warranted; otherwise return exactly ${SILENT}.`,
    };
  }
  if (type !== "whatsapp.received" && !reaction) {
    if (WHATSAPP_EVENTS.includes(type ?? ""))
      recordWhatsAppStatus(message, identity.id, deps.state ?? createStateStore());
    return true;
  }
  const from = str(message.sender_number),
    conversationId = str(message.conversation_id),
    messageId = str(message.id);
  const participants = message.participants;
  if (
    !from ||
    !conversationId ||
    !messageId ||
    message.direction !== "inbound" ||
    (hasWhatsAppGroupShape(message) && !resolvedWhatsAppGroup(message)) ||
    !/^\+[1-9]\d{6,14}$/.test(from) ||
    !Array.isArray(participants) ||
    (!group && participants.length !== 1) ||
    participants.some(
      (number) => typeof number !== "string" || !/^\+[1-9]\d{6,14}$/.test(number),
    ) ||
    new Set(participants).size !== participants.length ||
    !participants.includes(from) ||
    (!group && from !== message.remote_number) ||
    from === message.local_number
  )
    return true;
  if (
    companion &&
    (!group ||
      companion.channel !== "whatsapp" ||
      companion.conversation_id !== conversationId ||
      !deps.sessions.acceptCompanion)
  )
    throw new Error("WhatsApp Companion conversation does not match the received source.");
  if (group) {
    let current: Awaited<ReturnType<typeof whatsappDestination>>;
    try {
      current = await whatsappDestination(identity, conversationId, {
        channel: "whatsapp",
        group: true,
      });
    } catch (error) {
      if (!(error instanceof UnsupportedWhatsAppGroupSDK)) throw error;
      deps.logger.warn("whatsapp.group_sdk_unavailable", {});
      return true;
    }
    if (!current.participants.includes(from)) return true;
    if (!companion || companion.phase === "ordinary") {
      for (const participant of current.participants) {
        const contact = await deps.contacts.resolve(participant);
        if (!senderAllowed(participant, contact.contactId, deps.config.gateway)) return true;
      }
    }
  }
  const resolved = await deps.contacts.resolve(from);
  if (
    (!companion || companion.phase === "ordinary") &&
    !senderAllowed(from, resolved.contactId, deps.config.gateway)
  )
    return true;
  const media = Array.isArray(message.media)
    ? message.media.map(record).filter((item): item is Record<string, unknown> => Boolean(item))
    : [];
  if (media.length > 1) return true;
  const paths: string[] = [];
  let text = str(message.content) ?? "";
  for (const item of media) {
    try {
      const current = await identity.getWhatsAppMedia(String(item.id));
      if (current.status === "ready" && current.url)
        paths.push(
          ...(await downloadMedia([current.url], {
            dir: mediaDir(deps.config),
            maxBytes: WHATSAPP_MAX_MEDIA_BYTES,
            contentType: current.contentType,
            logger: deps.logger,
          })),
        );
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "statusCode" in error &&
        Number(error.statusCode) === 401
      )
        throw error;
    }
    if (!paths.length)
      text += "\n[WhatsApp attachment unavailable; its owned media ID remains retained]";
  }
  if (!text.trim() && !paths.length) return true;
  const contactMemories =
    !group && deps.config.gateway.contactMemories
      ? matchedContactMemories(event.body, {
          channel: "whatsapp",
          from,
          contactId: resolved.contactId,
          allowSoleContactFallback: true,
        })
      : [];
  const mentions = nativeMentions(message.mentions);
  const source = {
    messageId,
    identityId: identity.id,
    mediaIds: media.map((item) => String(item.id)),
    agentMentioned: !reaction && message.agent_mentioned === true,
    mentions: reaction ? [] : mentions,
    parentMessageId:
      typeof message.reply_to_message_id === "string" ? message.reply_to_message_id : null,
    threadId: typeof message.thread_id === "string" ? message.thread_id : null,
    rootMessageId:
      typeof message.thread_root_message_id === "string" ? message.thread_root_message_id : null,
  };
  const replyContext = reaction
    ? ""
    : await renderWhatsAppReplyContext(identity, message, deps.contacts);
  const sourceWithReply = { ...source, ...(replyContext ? { replyContext } : {}) };
  text = await mentionContext(text, source.mentions, identity.agentHandle, deps.contacts);
  if (!companion) text = [text, voiceNoteContext(message)].filter(Boolean).join("\n\n");
  if (companion) {
    const acceptCompanion = deps.sessions.acceptCompanion;
    if (!acceptCompanion) throw new Error("WhatsApp Companion receiver is unavailable.");
    await acceptCompanion.call(
      deps.sessions,
      {
        metadata: companion,
        ...(media.some((item) => item && typeof item === "object" && "transcription" in item)
          ? {
              voiceNoteEvent: structuredClone(event.body),
              voiceNoteDeadline: Date.now() + VOICE_NOTE_WAIT_MS,
            }
          : {}),
        identityId: identity.id,
        environment: deps.config.baseUrl,
        handle: identity.agentHandle,
        sourceId: messageId,
        from,
        rawText: str(message.content) ?? "",
        senderAccess: str(message.sender_access),
        initialization: companion.phase === "initialization",
        whatsappSource: sourceWithReply,
      },
      `[Current WhatsApp source ${messageId}; native_agent_mentioned=${source.agentMentioned}; mentions=${JSON.stringify(source.mentions)}]\n${from}: ${text}\n${JSON.stringify(media)}${paths.length ? `\nLocal media: ${JSON.stringify(paths)}` : ""}`,
      companion.phase === "ordinary"
        ? {
            channel: "whatsapp",
            conversationId,
            messageId,
            sender: from,
            group: true,
            whatsappSource: sourceWithReply,
          }
        : undefined,
    );
    return true;
  }
  await deps.sessions.handleInbound({
    channel: "whatsapp",
    ...(group
      ? { group: { participantCount: participants.length, participants: participants as string[] } }
      : {}),
    chatKey: messageChatKey(
      deps,
      {
        channel: "whatsapp",
        contactId: resolved.contactId,
        conversationId,
        from,
      },
      group ? Math.max(2, participants.length) : 1,
    ),
    from,
    conversationId,
    messageId,
    ...resolved,
    whatsappSource: {
      ...sourceWithReply,
      messageId,
      identityId: identity.id,
      mediaIds: media.map((item) => String(item.id)),
      ...(message.reply_to_message_id !== undefined
        ? { parentMessageId: message.reply_to_message_id as string | null }
        : {}),
      ...(message.thread_id !== undefined ? { threadId: message.thread_id as string | null } : {}),
      ...(message.thread_root_message_id !== undefined
        ? { rootMessageId: message.thread_root_message_id as string | null }
        : {}),
      ...(reaction
        ? {
            reactionId: String(reaction.id),
            targetMessageId: String(reaction.target_message_id),
            reactionRevision: Number(reaction.revision),
          }
        : {}),
    },
    ...(resolved.contactId
      ? {}
      : { senderAgent: senderAgentIdentity("whatsapp", event.body, from) }),
    ...(reaction ? { reaction: true } : {}),
    contactMemories,
    text,
    rawText: str(message.content) ?? "",
    mediaPaths: paths,
  });
  return true;
}
