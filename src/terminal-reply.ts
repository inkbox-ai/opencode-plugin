import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { RemoteMcp, type RemoteToolResult } from "@inkbox/sdk/remote-mcp";
import type { InkboxRuntime } from "./client.js";
import type { DurableTurn } from "./gateway/state.js";

export function messageKey(id: string) {
  const value = id.toLowerCase();
  const compact = value.replace(/^urn:uuid:/, "").replace(/^\{(.+)\}$/, "$1");
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(compact)
    ? compact.replaceAll("-", "")
    : value;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function replySource(event: DurableTurn): boolean {
  return (
    (!event.companion && event.replyTarget?.channel === "email" && !!event.replyTarget.messageId) ||
    (!event.companion &&
      event.replyTarget?.channel === "sms" &&
      !event.replyTarget.group &&
      !!event.replyTarget.to)
  );
}
export function replyJournal(home: string, event: DurableTurn): string {
  return join(home, "remote-replies", hash(event.chatKey));
}
export const sourceHash = (event: DurableTurn) =>
  hash([event.replyTarget?.channel, event.replyTarget?.messageId ?? event.id]);

export async function replyState(
  runtime: InkboxRuntime,
  event: DurableTurn,
  home: string,
): Promise<"none" | "accepted" | "uncertain" | "withheld"> {
  if (!replySource(event) || !existsSync(replyJournal(home, event))) return "none";
  try {
    const client = await runtime.getClient();
    const identity = await runtime.getIdentity();
    const remote = new RemoteMcp({
      apiKey: client._apiKey,
      baseUrl: client._baseUrl,
      identity: identity.id,
      journalPath: replyJournal(home, event),
    });
    const record = remote.terminalReplies().lookup(sourceHash(event));
    if (record?.state === "rejected" && record.operationId.startsWith("sender:")) return "withheld";
    return record?.state === "accepted"
      ? "accepted"
      : record?.state === "pending"
        ? "uncertain"
        : "none";
  } catch {
    console.warn("[inkbox] Terminal reply receipt unavailable; automatic reply withheld");
    return "uncertain";
  }
}

export async function sendTerminalReply(
  remote: RemoteMcp,
  runtime: InkboxRuntime,
  event: DurableTurn,
  text: string,
  validate: () => Promise<void>,
  home: string,
  call: (
    name: string,
    args: Record<string, unknown>,
    operation: string,
    journal: string,
    submit: () => Promise<void>,
  ) => Promise<RemoteToolResult>,
  audience: string = "all",
): Promise<RemoteToolResult> {
  const senderOnly = audience === "sender";
  if (audience !== "all" && (!senderOnly || event.replyTarget?.channel !== "email"))
    throw new Error("Choose all or sender for email replies only");
  if (!replySource(event) || !text.trim() || text.length > 12000)
    throw new Error("A terminal reply needs an admitted message and bounded text");
  await validate();
  const source = sourceHash(event);
  const base = `terminal:${source}:${hash(senderOnly ? ["sender", text] : text).slice(0, 32)}`;
  const path = replyJournal(home, event);
  const journal = remote.terminalReplies({ journalPath: path });
  const prior = journal.lookup(source);
  const intent = senderOnly ? `sender:${base}` : base;
  // Renew an expired continuation only after a definite rejection.
  const operation =
    prior?.state === "rejected"
      ? `${intent}:retry:${hash(prior.operationId).slice(0, 32)}`
      : prior?.state === "pending" && prior.operationId.startsWith(intent + ":retry:")
        ? prior.operationId
        : intent;
  if (prior?.state === "accepted")
    return {
      content: [{ type: "text", text: "An earlier reply was accepted. No new message was sent." }],
      structuredContent: { accepted_id: prior.acceptedId },
    };
  let name: string;
  let args: Record<string, unknown>;
  let to: string[],
    cc: string[] = [];
  if (event.replyTarget?.channel === "email") {
    const identity = await runtime.getIdentity();
    const original = await identity.getMessage(event.replyTarget.messageId!);
    if (
      original.id !== event.replyTarget.messageId ||
      original.direction !== "inbound" ||
      !original.replyAllRecipients
    )
      throw new Error("The original email reply destination is unavailable");
    if (
      senderOnly &&
      (original.replyAllRecipients.to.length !== 1 || !original.replyAllRecipients.to[0]?.trim())
    )
      throw new Error("The original reply address is unavailable");
    to = original.replyAllRecipients.to;
    cc = senderOnly ? [] : original.replyAllRecipients.cc;
    name = "inkbox_email_reply";
    args = {
      message_id: event.replyTarget.messageId,
      reply_all: !senderOnly,
      approved_recipients: { to, cc, bcc: [] },
      body_text: text,
      idempotency_key: operation,
    };
  } else {
    to = [event.replyTarget!.to!];
    name = "inkbox_text_send";
    args = { to, text: text, idempotency_key: operation };
  }
  await validate();
  const digest = hash([name, args]);
  delete args.idempotency_key;
  const result = await attempt(journal, source, operation, digest, name, (reserve) =>
    call(name, args, operation, path, async () => {
      await validate();
      reserve();
    }),
  );
  if (result.isError) return result;
  const receipt = result.structuredContent;
  if (!receipt) throw new Error("The terminal reply outcome is unconfirmed");
  const email = event.replyTarget?.channel === "email";
  const acceptedId = email ? receipt.id : receipt.message_id;
  const accepted = email
    ? receipt.direction === "outbound" && receipt.is_blocked !== true
    : ["queued", "sent", "delivered"].includes(String(receipt.delivery_status)) && !receipt.error;
  if (!accepted || typeof acceptedId !== "string" || !acceptedId)
    throw new Error("The terminal reply outcome is unconfirmed");
  const equal = (actual: unknown, expected: string[], email = false) =>
    Array.isArray(actual) &&
    actual.every((value) => typeof value === "string") &&
    JSON.stringify(
      [...new Set(actual.map((value) => (email ? value.toLowerCase() : value)))].sort(),
    ) ===
      JSON.stringify(
        [...new Set(expected.map((value) => (email ? value.toLowerCase() : value)))].sort(),
      );
  if (
    email
      ? !equal(receipt.to_addresses, to, true) || !equal(receipt.cc_addresses ?? [], cc, true)
      : !equal(receipt.recipients, to)
  )
    throw new Error("The terminal reply destination is unconfirmed");
  journal.accept(source, operation, acceptedId);
  return result;
}

function emailRejected(result: RemoteToolResult): boolean {
  const meta = result._meta as { "inkbox/error"?: { code?: string } } | undefined;
  const code = meta?.["inkbox/error"]?.code;
  if (code === "forwarded_api_409") {
    // Other conflicts can mean a send is still in progress.
    const first = result.content[0] as { text?: string } | undefined;
    return (
      typeof first?.text === "string" &&
      first.text.startsWith(
        "Forwarded API request conflicted with current state (upstream_status=409): Reply recipients do not match the selected message.",
      )
    );
  }
  return (
    !!code &&
    [
      "invalid_arguments",
      "temporarily_unavailable",
      "mailbox_not_assigned",
      "mailbox_inactive",
      "forwarded_api_400",
      "forwarded_api_401",
      "forwarded_api_403",
      "forwarded_api_404",
      "forwarded_api_422",
      "forwarded_api_429",
    ].includes(code)
  );
}

async function attempt(
  journal: ReturnType<RemoteMcp["terminalReplies"]>,
  source: string,
  operation: string,
  digest: string,
  name: string,
  call: (reserve: () => void) => Promise<RemoteToolResult>,
): Promise<RemoteToolResult> {
  let reserved = false;
  let previous = false;
  let result: RemoteToolResult;
  try {
    result = await call(() => {
      previous = journal.lookup(source)?.state === "pending";
      if (journal.reserve(source, operation, digest).state === "accepted")
        throw new Error("An earlier reply was accepted. No new message was sent.");
      reserved = true;
    });
  } catch (error) {
    if (reserved) journal.markSubmitted(source, operation);
    throw error;
  }
  // Pending reservations already prevent automatic delivery across a crash.
  if (reserved) {
    if (!previous && name === "inkbox_email_reply" && result.isError && emailRejected(result)) {
      journal.reject(source, operation);
    } else {
      journal.markSubmitted(source, operation);
    }
  }
  return result;
}

export async function directReply(
  remote: RemoteMcp,
  source: string,
  path: string,
  args: Record<string, unknown>,
  operation: string,
  validate: () => Promise<void>,
  signal?: AbortSignal,
): Promise<RemoteToolResult> {
  const journal = remote.terminalReplies({ journalPath: path });
  const intent = args.reply_all === true ? operation : `sender:${hash(operation)}`;
  const result = await attempt(
    journal,
    source,
    intent,
    hash(args),
    "inkbox_email_reply",
    (reserve) =>
      remote.call("inkbox_email_reply", args, {
        callIdentity: operation,
        ...(signal ? { signal } : {}),
        beforeExecute: validate,
        beforeSubmit: async () => {
          await validate();
          reserve();
        },
      }),
  );
  const receipt = result.structuredContent;
  if (
    !result.isError &&
    receipt?.direction === "outbound" &&
    !receipt.is_blocked &&
    typeof receipt.id === "string" &&
    receipt.id
  ) {
    journal.accept(source, intent, receipt.id);
  }
  return result;
}
