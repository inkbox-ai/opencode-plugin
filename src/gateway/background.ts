import { persistentConversation } from "../conversation.js";
import type { SessionManagerDeps } from "./sessions.js";
import type { DurableTurn } from "./state.js";

// Keep both SDK diagnostics and refreshed data out of the durable journal.
export class BackgroundUnavailable extends Error {
  constructor(readonly kind: "transient" | "unsupported" | "revoked" | "invalid") {
    super(`Conversation source unavailable (${kind}).`);
  }
}

// A catch-up scan can rediscover a task before its delivery reaches the queue.
export async function refreshBackground(
  deps: Pick<SessionManagerDeps, "config" | "inkbox">,
  turn: Pick<DurableTurn, "backgroundRef" | "a2aContext">,
): Promise<string | undefined> {
  const { backgroundRef: reference, a2aContext: task } = turn;
  const { localDelivery, contactMemories } = deps.config.gateway;
  if (!reference && !(localDelivery && task && process.env.INKBOX_HOSTED_ACTIVATION_ID)) return;
  if (!localDelivery) throw new BackgroundUnavailable("invalid");
  try {
    const identity = await deps.inkbox.getIdentity();
    const sdk = "@inkbox/sdk/conversation";
    const { refreshConversation } = await import(sdk);
    const event = await refreshConversation(identity, process.env.INKBOX_HOSTED_ACTIVATION_ID, {
      reference,
      task,
    });
    if (event) return (await persistentConversation(event, identity.id, contactMemories)).context;
  } catch (error) {
    const kind = (error as { kind?: unknown } | null)?.kind;
    throw new BackgroundUnavailable(
      kind === "revoked" || kind === "invalid" || kind === "unsupported" ? kind : "transient",
    );
  }
}
