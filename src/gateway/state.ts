import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ActiveA2ATurn } from "../a2a-context.js";
import type { CompanionTurn } from "./companion.js";
import type { ModelFailureCode } from "./model-failure.js";
import type { ReplyTarget, TurnKind } from "./types.js";

export interface DurableHostedCapture {
  identityId: string;
  callId: string;
  phase: "initial" | "correction";
  expectedTarget: string;
}

export type DurableTurnState =
  | "context_only"
  | "hydrating"
  | "paused"
  | "queued"
  | "submitting"
  | "submitted"
  | "completed"
  | "delivery_started"
  | "delivered"
  | "failed"
  | "interrupted";

export interface DurableTurn {
  backgroundRef?: string;
  slackStopTargets?: string[];
  sourceIds?: string[];
  burstKey?: string;
  burstTextChars?: number;
  executionFenced?: boolean;
  uncertainStage?: "submission" | "delivery";
  contextIds?: string[];
  consumedBy?: string;
  historySourceIds?: string[];
  historyTriggerId?: string;
  companionContactId?: string;
  companionPolicyReady?: boolean;
  retryAt?: number;
  retryCount?: number;
  refreshDeadline?: number;
  wake?: boolean;
  controlHandled?: boolean;
  companion?: CompanionTurn;
  id: string;
  messageID: string;
  chatKey: string;
  sessionID?: string;
  state: DurableTurnState;
  kind: TurnKind;
  text: string;
  deliver: boolean;
  agent?: string;
  replyTarget?: ReplyTarget;
  a2aContext?: ActiveA2ATurn;
  hostedCapture?: DurableHostedCapture;
  inboundDeliveryId?: string;
  output?: string;
  deliveryMessageId?: string;
  error?: string;
  failureCode?: ModelFailureCode | "native_dispatch_failed";
  ownerId?: string;
  leaseUntil?: number;
  createdAt: number;
  updatedAt: number;
}

export interface DurablePermission {
  requestId?: string | null;
  owner?: { turnId: string; ownerId: string; messageID: string; toolMessageID: string };
  replyTarget?: ReplyTarget;
  permissionID: string;
  sessionID: string;
  chatKey: string;
  title: string;
  deadline: number;
  state: "pending" | "relayed" | "responding";
  response?: "once" | "always" | "reject";
}

// Persistent gateway state: the contact->session mapping (opencode persists
// the sessions themselves server-side; we persist which session belongs to
// which human), plus small operational records like the tunnel id.
export interface GatewayState {
  // chatKey -> opencode session id
  sessions: Record<string, string>;
  sessionGenerations?: Record<string, number>;
  // The SDK binding digest belongs to the current native session only.
  sessionScopes?: Record<string, string>;
  turns: Record<string, DurableTurn>;
  replyTargets: Record<string, ReplyTarget>;
  permissions: Record<string, DurablePermission>;
  tunnelId?: string;
  // Newest admitted revision for one identity, actor, and target message.
  whatsappReactionWatermarks?: Record<string, number>;
  [key: string]: unknown;
}

export function whatsappReactionWatermarkKey(
  identityId: string,
  actor: string,
  targetMessageId: string,
): string {
  return JSON.stringify([identityId, actor, targetMessageId]);
}

// A later lower revision is an old delivery, not new context.
export function staleWhatsAppReactionRevision(
  state: GatewayState,
  reaction: { identityId: string; actor: string; targetMessageId: string; revision: number },
): boolean {
  const seen =
    state.whatsappReactionWatermarks?.[
      whatsappReactionWatermarkKey(reaction.identityId, reaction.actor, reaction.targetMessageId)
    ] ?? 0;
  return seen > 0 && reaction.revision <= seen;
}

export interface StateStore {
  read(): GatewayState;
  // Merge-and-write. Atomic (tmp file + rename) so a crash never leaves a
  // truncated state file.
  update(patch: Partial<GatewayState>): GatewayState;
  updateSlackSend(key: string, update: (entry: unknown) => unknown): void;
  updateWhatsAppSend(key: string, update: (entry: unknown) => unknown): void;
  updateIMessageSend(key: string, update: (entry: unknown) => unknown): void;
  updateA2ATask(
    key: string,
    update: (entry: unknown, turns: GatewayState["turns"]) => unknown,
  ): void;
  setSession(
    chatKey: string,
    sessionID: string,
    owner?: { turnId: string; ownerId: string },
    expected?: { sessionID: string; generation: number },
    scope?: string,
  ): boolean;
  getSession(chatKey: string): string | undefined;
  clearSession(
    chatKey: string,
    owner?: { turnId: string; ownerId: string },
    expected?: { generation: number; contextIds: string[] },
  ): boolean;
  setReplyTarget(chatKey: string, target: ReplyTarget): void;
  getReplyTarget(chatKey: string): ReplyTarget | undefined;
  saveTurn(turn: DurableTurn): void;
  reserveTurns(turns: DurableTurn[]): DurableTurn[];
  reserveWhatsAppTurn(turn: DurableTurn): boolean;
  updateTurn(id: string, patch: Partial<DurableTurn>): DurableTurn | undefined;
  transitionTurn(
    id: string,
    expected: DurableTurnState[],
    patch: Partial<DurableTurn>,
    ownerId?: string,
  ): DurableTurn | undefined;
  getTurn(id: string): DurableTurn | undefined;
  listTurns(): DurableTurn[];
  claimTurn(id: string, ownerId: string, leaseMs: number): DurableTurn | undefined;
  savePermission(permission: DurablePermission): void;
  removePermission(permissionID: string): void;
  listPermissions(): DurablePermission[];
  readonly filePath: string;
}

export function voiceNotePath(filePath: string, identity?: string, baseUrl?: string): string {
  const owner = createHash("sha256")
    .update(JSON.stringify([identity, baseUrl]))
    .digest("hex");
  return `${filePath}.voice-notes-${owner}.json`;
}

export function gatewayHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.INKBOX_OPENCODE_HOME?.trim();
  return override && override.length > 0 ? override : path.join(os.homedir(), ".inkbox-opencode");
}

const EMPTY: GatewayState = { sessions: {}, turns: {}, replyTargets: {}, permissions: {} };

export function createStateStore(dir: string = gatewayHome()): StateStore {
  const filePath = path.join(dir, "state.json");

  function read(): GatewayState {
    let loaded: GatewayState;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));
      loaded = {
        ...EMPTY,
        ...raw,
        sessions: typeof raw.sessions === "object" && raw.sessions ? raw.sessions : {},
        turns: typeof raw.turns === "object" && raw.turns ? raw.turns : {},
        replyTargets:
          typeof raw.replyTargets === "object" && raw.replyTargets ? raw.replyTargets : {},
        permissions: typeof raw.permissions === "object" && raw.permissions ? raw.permissions : {},
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      loaded = { sessions: {}, turns: {}, replyTargets: {}, permissions: {} };
    }
    return loaded;
  }

  function write(next: GatewayState): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flush: true });
    fs.renameSync(tmp, filePath);
    fs.chmodSync(filePath, 0o600);
    const directory = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  }

  function mutate<T>(change: (state: GatewayState) => [GatewayState, T]): T {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = `${filePath}.lock`;
    let handle: number | undefined;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        handle = fs.openSync(lock, "wx", 0o600);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 60_000) fs.unlinkSync(lock);
        } catch (lockError) {
          if ((lockError as NodeJS.ErrnoException).code !== "ENOENT") throw lockError;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    if (handle === undefined) throw new Error("Gateway state is busy; retry this operation.");
    try {
      const [next, result] = change(read());
      write(next);
      return result;
    } finally {
      fs.closeSync(handle);
      try {
        fs.unlinkSync(lock);
      } catch {
        // A stale-lock recovery may already have removed it.
      }
    }
  }

  function checkSessionOwner(
    state: GatewayState,
    owner?: { turnId: string; ownerId: string },
  ): void {
    if (!owner) return;
    const turn = state.turns[owner.turnId];
    if (
      !turn ||
      turn.ownerId !== owner.ownerId ||
      (turn.leaseUntil ?? 0) <= Date.now() ||
      !["hydrating", "queued"].includes(turn.state)
    )
      throw new Error("Durable turn lease was lost.");
  }

  return {
    filePath,
    read,
    update(patch) {
      return mutate((state) => {
        const next = { ...state, ...patch };
        return [next, next];
      });
    },
    updateSlackSend(key, update) {
      mutate((state) => {
        const entries = (state.slackSends ?? {}) as Record<string, unknown>;
        const entry = update(entries[key]);
        return entry === undefined
          ? [state, undefined]
          : [{ ...state, slackSends: { ...entries, [key]: entry } }, undefined];
      });
    },
    updateWhatsAppSend(key, update) {
      mutate((state) => {
        const entries = (state.whatsappSends ?? {}) as Record<string, unknown>;
        const entry = update(entries[key]);
        return entry === undefined
          ? [state, undefined]
          : [{ ...state, whatsappSends: { ...entries, [key]: entry } }, undefined];
      });
    },
    updateIMessageSend(key, update) {
      mutate((state) => {
        const entries = (state.imessageSends ?? {}) as Record<string, unknown>;
        const entry = update(entries[key]);
        return entry === undefined
          ? [state, undefined]
          : [{ ...state, imessageSends: { ...entries, [key]: entry } }, undefined];
      });
    },
    updateA2ATask(key, update) {
      mutate((state) => {
        const tasks =
          state.a2aTasks && typeof state.a2aTasks === "object"
            ? (state.a2aTasks as Record<string, unknown>)
            : {};
        const entry = update(tasks[key], state.turns);
        if (entry === undefined) return [state, undefined];
        return [{ ...state, a2aTasks: { ...tasks, [key]: entry } }, undefined];
      });
    },
    setSession(chatKey, sessionID, owner, expected, scope) {
      return mutate((state) => {
        checkSessionOwner(state, owner);
        if (
          expected &&
          (state.sessions[chatKey] !== expected.sessionID ||
            (state.sessionGenerations?.[chatKey] ?? 0) !== expected.generation)
        )
          return [state, false];
        const sessionScopes = { ...state.sessionScopes };
        if (scope) sessionScopes[chatKey] = scope;
        else delete sessionScopes[chatKey];
        return [
          {
            ...state,
            sessionScopes,
            sessions: { ...state.sessions, [chatKey]: sessionID },
            sessionGenerations: {
              ...state.sessionGenerations,
              [chatKey]: (state.sessionGenerations?.[chatKey] ?? 0) + 1,
            },
          },
          true,
        ];
      });
    },
    getSession(chatKey) {
      return read().sessions[chatKey];
    },
    clearSession(chatKey, owner, expected) {
      return mutate((state) => {
        checkSessionOwner(state, owner);
        const generation = state.sessionGenerations?.[chatKey] ?? 0;
        if (expected && expected.generation !== generation) return [state, false];
        const sessions = { ...state.sessions };
        delete sessions[chatKey];
        const sessionScopes = { ...state.sessionScopes };
        delete sessionScopes[chatKey];
        const turns = { ...state.turns };
        for (const id of expected?.contextIds ?? []) {
          const turn = turns[id];
          if (turn?.chatKey === chatKey && turn.state === "context_only" && !turn.consumedBy)
            turns[id] = { ...turn, consumedBy: "session-reset" };
        }
        return [
          {
            ...state,
            sessions,
            sessionScopes,
            turns,
            sessionGenerations: { ...state.sessionGenerations, [chatKey]: generation + 1 },
          },
          true,
        ];
      });
    },
    setReplyTarget(chatKey, target) {
      mutate((state) => [
        { ...state, replyTargets: { ...state.replyTargets, [chatKey]: target } },
        undefined,
      ]);
    },
    getReplyTarget(chatKey) {
      return read().replyTargets[chatKey];
    },
    saveTurn(turn) {
      mutate((state) => {
        const turns = { ...state.turns, [turn.id]: turn };
        const terminal = Object.values(turns)
          .filter(
            (candidate) =>
              !candidate.hostedCapture &&
              !candidate.companion &&
              !candidate.replyTarget?.imessageSource &&
              !candidate.replyTarget?.whatsappSource &&
              (["delivered", "failed", "interrupted"].includes(candidate.state) ||
                (candidate.state === "completed" && !candidate.deliver) ||
                (candidate.state === "context_only" && Boolean(candidate.consumedBy))),
          )
          .sort((a, b) => b.updatedAt - a.updatedAt);
        for (const stale of terminal.slice(200)) delete turns[stale.id];
        return [{ ...state, turns }, undefined];
      });
    },
    reserveTurns(candidates) {
      return mutate((state) => {
        const turns = { ...state.turns };
        for (const candidate of candidates) {
          if (!turns[candidate.id]) turns[candidate.id] = candidate;
        }
        return [{ ...state, turns }, candidates.map((candidate) => turns[candidate.id])];
      });
    },
    reserveWhatsAppTurn(turn) {
      const source = turn.replyTarget?.whatsappSource;
      if (!source) throw new Error("WhatsApp source reservation requires an immutable owner.");
      return mutate((state) => {
        if (
          Object.values(state.turns).some(
            (old) =>
              old.replyTarget?.whatsappSource?.identityId === source.identityId &&
              old.sourceIds?.includes(source.messageId),
          )
        )
          return [state, false];
        const revision = source.reactionRevision;
        const actor = turn.replyTarget?.sender;
        const targetId = source.targetMessageId;
        let watermarks = state.whatsappReactionWatermarks;
        if (
          source.reactionId &&
          actor &&
          targetId &&
          Number.isInteger(revision) &&
          (revision as number) >= 1
        ) {
          const key = whatsappReactionWatermarkKey(source.identityId, actor, targetId);
          if (
            staleWhatsAppReactionRevision(state, {
              identityId: source.identityId,
              actor,
              targetMessageId: targetId,
              revision: revision as number,
            })
          )
            return [state, false];
          watermarks = { ...watermarks, [key]: revision as number };
        }
        return [
          {
            ...state,
            turns: { ...state.turns, [turn.id]: turn },
            ...(watermarks ? { whatsappReactionWatermarks: watermarks } : {}),
          },
          true,
        ];
      });
    },
    updateTurn(id, patch) {
      return mutate((state) => {
        const current = state.turns[id];
        if (!current) return [state, undefined];
        const turn = { ...current, ...patch, updatedAt: Date.now() };
        return [{ ...state, turns: { ...state.turns, [id]: turn } }, turn];
      });
    },
    transitionTurn(id, expected, patch, ownerId) {
      return mutate((state) => {
        const current = state.turns[id];
        if (!current || !expected.includes(current.state)) return [state, undefined];
        if (ownerId && (current.ownerId !== ownerId || (current.leaseUntil ?? 0) <= Date.now()))
          return [state, undefined];
        const turn = { ...current, ...patch, updatedAt: Date.now() };
        return [{ ...state, turns: { ...state.turns, [id]: turn } }, turn];
      });
    },
    getTurn(id) {
      return read().turns[id];
    },
    listTurns() {
      return Object.values(read().turns);
    },
    claimTurn(id, ownerId, leaseMs) {
      return mutate((state) => {
        const current = state.turns[id];
        if (!current) return [state, undefined];
        const companion = current.companion;
        if (
          companion &&
          Object.values(state.turns).some(
            (candidate) =>
              candidate.id !== id &&
              candidate.chatKey === current.chatKey &&
              candidate.companion &&
              !(candidate.state === "paused" && candidate.executionFenced) &&
              (candidate.state === "paused" ||
                (!["context_only", "delivered", "failed", "interrupted"].includes(
                  candidate.state,
                ) &&
                  (candidate.companion.initialization ||
                    (!companion.initialization &&
                      candidate.companion.metadata.sequence < companion.metadata.sequence)))),
          )
        ) {
          return [state, undefined];
        }
        const conflictingChatOwner = Object.values(state.turns).some(
          (candidate) =>
            candidate.id !== id &&
            candidate.chatKey === current.chatKey &&
            [
              "hydrating",
              "queued",
              "submitting",
              "submitted",
              "completed",
              "delivery_started",
            ].includes(candidate.state) &&
            (candidate.state !== "completed" || candidate.deliver) &&
            Boolean(candidate.ownerId) &&
            candidate.ownerId !== ownerId &&
            (candidate.leaseUntil ?? 0) > Date.now(),
        );
        if (
          conflictingChatOwner ||
          (current.ownerId && current.ownerId !== ownerId && (current.leaseUntil ?? 0) > Date.now())
        ) {
          return [state, undefined];
        }
        const turn = {
          ...current,
          ownerId,
          leaseUntil: Date.now() + leaseMs,
          updatedAt: Date.now(),
        };
        return [{ ...state, turns: { ...state.turns, [id]: turn } }, turn];
      });
    },
    savePermission(permission) {
      mutate((state) => [
        {
          ...state,
          permissions: { ...state.permissions, [permission.permissionID]: permission },
        },
        undefined,
      ]);
    },
    removePermission(permissionID) {
      mutate((state) => {
        const permissions = { ...state.permissions };
        delete permissions[permissionID];
        return [{ ...state, permissions }, undefined];
      });
    },
    listPermissions() {
      return Object.values(read().permissions);
    },
  };
}
