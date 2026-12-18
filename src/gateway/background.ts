import { persistentConversation } from "../conversation.js";
import type { SessionManagerDeps } from "./sessions.js";
import type { DurableTurn } from "./state.js";

// A catch-up scan can rediscover a task before its delivery reaches the queue.
export async function refreshBackground(
  deps: Pick<SessionManagerDeps, "config" | "inkbox">,
  turn: Pick<DurableTurn, "backgroundRef" | "a2aContext">,
): Promise<string | undefined> {
  const { backgroundRef: reference, a2aContext: task } = turn;
  const { localDelivery, contactMemories } = deps.config.gateway;
  if (!reference && !(localDelivery && task && process.env.INKBOX_HOSTED_ACTIVATION_ID)) return;
  if (!localDelivery) throw new Error("Expected a hosted delivery.");
  const identity = await deps.inkbox.getIdentity();
  const sdk = "@inkbox/sdk/conversation";
  const { refreshConversation } = await import(sdk);
  const event = await refreshConversation(identity, process.env.INKBOX_HOSTED_ACTIVATION_ID, {
    reference,
    task,
  });
  if (event) return (await persistentConversation(event, identity.id, contactMemories)).context;
}
