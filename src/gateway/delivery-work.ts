import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { getHostedCall } from "./hosted-call-registry.js";
import { MODEL_FAILURE_CODES, type ModelFailureCode, ModelTurnError } from "./model-failure.js";
import type { DurableTurn, StateStore } from "./state.js";

type Receipt = {
  turns: string[];
  routed: boolean;
  failed?: boolean;
  failureCode?: ModelFailureCode;
  outstanding?: number;
  epoch?: string;
  completed?: boolean;
  completedAt?: number;
  /** When a classified failure settled it; expires like a completion. */
  settledAt?: number;
  quarantined?: boolean;
  hostedCall?: { identityId: string; callId: string };
};
export type DeliveryState = "absent" | "pending" | "completed" | "failed" | "uncertain";
/** A classified failure carries its code; every other outcome stays a plain state. */
export type DeliveryOutcome =
  | DeliveryState
  | { state: "failed"; code: NonNullable<DurableTurn["failureCode"]> };

const failure = (code: DurableTurn["failureCode"]): DeliveryOutcome =>
  code && (code === "native_dispatch_failed" || MODEL_FAILURE_CODES.includes(code))
    ? { state: "failed", code }
    : "failed";

export class DeliveryWork {
  private readonly epoch = randomUUID();
  private readonly source = new AsyncLocalStorage<string[]>();
  private readonly active = new Set<string>();
  readonly state: StateStore;
  constructor(private readonly base: StateStore) {
    const note = (turn: DurableTurn | undefined) => {
      if (turn) this.note(turn.id);
      return turn;
    };
    this.state = {
      ...base,
      saveTurn: (turn) => {
        base.saveTurn(turn);
        note(turn);
      },
      reserveTurns: (turns) => {
        const result = base.reserveTurns(turns);
        result.forEach(note);
        return result;
      },
      reserveWhatsAppTurn: (turn) => {
        const result = base.reserveWhatsAppTurn(turn);
        if (result) note(turn);
        return result;
      },
      updateTurn: (id, patch) => note(base.updateTurn(id, patch)),
      transitionTurn: (id, expected, patch, owner) =>
        note(base.transitionTurn(id, expected, patch, owner)),
    };
  }
  private receipts(): Record<string, Receipt> {
    const value = this.base.read().deliveryWork;
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid delivery ownership records.");
    return value as Record<string, Receipt>;
  }
  private note(id: string): void {
    const sources = this.source.getStore();
    if (!sources) return;
    const records = this.receipts();
    for (const source of sources) {
      const receipt = records[source];
      if (!receipt || receipt.turns.includes(id)) continue;
      if (receipt.turns.length >= 128) throw new Error("Delivery work capacity exceeded.");
      receipt.turns.push(id);
    }
    this.base.update({ deliveryWork: records });
  }
  capture(): (task: () => Promise<void>) => Promise<void> {
    const sources = this.source.getStore() ?? [];
    if (!sources.length) return (task) => task();
    const records = this.receipts();
    for (const id of sources) {
      records[id]!.outstanding = (records[id]!.outstanding ?? 0) + 1;
      records[id]!.epoch = this.epoch;
    }
    this.base.update({ deliveryWork: records });
    let consumed = false;
    return async (task) => {
      if (consumed) throw new Error("Delivery work was already consumed.");
      consumed = true;
      const scope = [...new Set([...(this.source.getStore() ?? []), ...sources])];
      let failed = true;
      let code: ModelFailureCode | undefined;
      try {
        await this.source.run(scope, task);
        failed = false;
      } catch (error) {
        if (error instanceof ModelTurnError) code = error.code;
        throw error;
      } finally {
        const current = this.receipts();
        for (const id of sources) {
          current[id]!.outstanding = Math.max(0, (current[id]!.outstanding ?? 0) - 1);
          if (code) current[id]!.failureCode = code;
          else if (failed) current[id]!.failed = true;
        }
        this.base.update({ deliveryWork: current });
      }
    };
  }
  track(task: () => Promise<void>): Promise<void> {
    return this.capture()(task);
  }
  async dispatch(
    id: string,
    route: () => Promise<boolean | undefined>,
    hostedCall?: Receipt["hostedCall"],
  ): Promise<DeliveryOutcome> {
    if (!id || id.length > 256) throw new Error("A bounded delivery identity is required.");
    const records = this.receipts();
    if (records[id]) return this.status(id);
    const now = Date.now();
    for (const [key, receipt] of Object.entries(records)) {
      if (!receipt.completed && !receipt.quarantined && !receipt.settledAt) continue;
      receipt.completedAt ??= receipt.settledAt ?? now;
      if (receipt.completedAt < now - 14 * 86400_000) delete records[key];
    }
    this.base.update({ deliveryWork: records });
    if (Object.keys(records).length >= 20000) throw new Error("Delivery receipt capacity reached.");
    records[id] = { turns: [], routed: false, ...(hostedCall ? { hostedCall } : {}) };
    this.base.update({ deliveryWork: records });
    this.active.add(id);
    try {
      await this.source.run([id], async () => {
        if ((await route()) === false) throw new Error("Delivery routing failed.");
      });
      const current = this.receipts();
      current[id]!.routed = true;
      this.base.update({ deliveryWork: current });
    } catch {
      const current = this.receipts();
      // A classified refusal captured inside the route keeps its code instead.
      if (!current[id]!.failureCode) current[id]!.failed = true;
      this.base.update({ deliveryWork: current });
      throw new Error("Delivery routing did not settle.");
    } finally {
      this.active.delete(id);
    }
    return this.status(id);
  }
  status(id: string): DeliveryOutcome {
    const snapshot = this.base.read();
    const records = snapshot.deliveryWork as Record<string, Receipt> | undefined;
    const receipt = records?.[id];
    const state = this.stateOf(id, receipt, snapshot.turns);
    if (receipt && settle(receipt, state)) this.base.update({ deliveryWork: records });
    return state;
  }
  private stateOf(
    id: string,
    receipt: Receipt | undefined,
    turns: Record<string, DurableTurn>,
  ): DeliveryOutcome {
    if (!receipt) return "absent";
    if (receipt.completed) return "completed";
    if (receipt.quarantined) return "failed";
    if (this.active.has(id)) return "pending";
    // A route that rejected with a classified refusal still settles with its code.
    if (receipt.failed || (!receipt.routed && !receipt.failureCode)) return "uncertain";
    if ((receipt.outstanding ?? 0) > 0 && receipt.epoch !== this.epoch) return "uncertain";
    let pending = (receipt.outstanding ?? 0) > 0;
    if (receipt.hostedCall) {
      const call = getHostedCall(receipt.hostedCall.identityId, receipt.hostedCall.callId);
      if (!call) return "uncertain";
      if (call.state === "failed") return "failed";
      if (call.state !== "completed") pending = true;
    }
    // A failed turn settles the delivery only once no other turn is uncertain or still running,
    // and only with a code when every failed turn has one.
    let failedTurn: DurableTurn | undefined;
    for (const id of receipt.turns) {
      const turn = turns[id];
      if (!turn || turn.uncertainStage) return "uncertain";
      // A refusal answered with a reply still settles as the refusal.
      if (turn.state === "failed" || turn.failureCode) {
        if (!failedTurn || (failedTurn.failureCode && !turn.failureCode)) failedTurn = turn;
      } else if (
        !["delivered", "interrupted", "context_only"].includes(turn.state) &&
        !(turn.state === "completed" && !turn.deliver)
      )
        pending = true;
    }
    if (pending) return "pending";
    if (failedTurn) return failure(failedTurn.failureCode);
    return receipt.failureCode ? failure(receipt.failureCode) : "completed";
  }
  quarantine(id: string): void {
    const records = this.receipts();
    const receipt = records[id];
    if (!receipt) return;
    const snapshot = this.base.read();
    if (
      this.active.has(id) ||
      ((receipt.outstanding ?? 0) > 0 && receipt.epoch === this.epoch) ||
      receipt.turns.some((turnId) => {
        const turn = snapshot.turns[turnId];
        return (
          turn &&
          !["delivered", "failed", "interrupted", "context_only"].includes(turn.state) &&
          !(turn.state === "completed" && !turn.deliver)
        );
      })
    )
      throw new Error("Delivery still has active work.");
    if (receipt.hostedCall) {
      const call = getHostedCall(receipt.hostedCall.identityId, receipt.hostedCall.callId);
      if (call && !["completed", "failed"].includes(call.state))
        throw new Error("Delivery still has active call work.");
    }
    receipt.quarantined = true;
    receipt.completedAt = Date.now();
    this.base.update({ deliveryWork: records });
  }
  activity(): { pending: number; uncertain: number } {
    let pending = 0,
      uncertain = 0;
    const snapshot = this.base.read();
    let changed = false;
    for (const [id, receipt] of Object.entries(
      (snapshot.deliveryWork ?? {}) as Record<string, Receipt>,
    )) {
      const status = this.stateOf(id, receipt, snapshot.turns);
      if (settle(receipt, status)) changed = true;
      if (status === "pending") pending++;
      if (status === "uncertain") uncertain++;
    }
    if (changed) this.base.update({ deliveryWork: snapshot.deliveryWork });
    return { pending, uncertain };
  }
}

/** Marks a settled receipt so it expires under the receipt retention; true when it changed. */
function settle(receipt: Receipt, state: DeliveryOutcome): boolean {
  if (state === "completed" && !receipt.completed) {
    receipt.completed = true;
    receipt.completedAt = Date.now();
    return true;
  }
  if (typeof state === "object" && !receipt.settledAt) {
    receipt.settledAt = Date.now();
    return true;
  }
  return false;
}
