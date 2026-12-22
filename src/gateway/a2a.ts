import { createHash } from "node:crypto";
import type { ActiveA2ATurn } from "../a2a-context.js";
import { findDelegationByTask } from "../a2a-delegations.js";
import { requireGuardedReplies, upgradeMessage } from "../a2a-guard.js";
import {
  acknowledgeA2AProgressDrain,
  clearA2AProgressDrain,
  listA2AProgressDrains,
  registerA2AProgressDrain,
  renewA2AProgressDrain,
  requestA2AProgressDrain,
} from "../a2a-progress.js";
import type { InkboxRuntime } from "../client.js";
import type { ResolvedConfig } from "../config.js";
import { BackgroundUnavailable } from "./background.js";
import { ModelTurnError } from "./model-failure.js";
import type { StateStore } from "./state.js";
import type { GatewayLogger, SessionManager, VerifiedEvent } from "./types.js";

const TURN_STOPPED = new Set([
  "input_required",
  "auth_required",
  "completed",
  "failed",
  "canceled",
  "rejected",
]);
const REQUESTER_WAKE_STATES = new Set([
  "input_required",
  "auth_required",
  "completed",
  "failed",
  "canceled",
  "rejected",
]);
const TURN_ACTIVE = new Set(["submitted", "working"]);
const INBOUND_TASK_DIRECTIVE =
  "You are handling an inbound A2A task. Resolve it with inkbox_a2a_complete, " +
  "inkbox_a2a_ask_caller, or inkbox_a2a_fail. When caller input is needed, use " +
  "inkbox_a2a_ask_caller and wait for the caller instead of completing the task.";
const ACK_TEMPLATE = "Task {taskId} received. Work is queued and starting.";
const RUN_FAILED_REASON = "The agent run failed before producing a result.";
const FAIL_REPLY_ATTEMPTS = 3;
const RETRY_MS = 5_000;
const DRAIN_STALE_MS = 5_000;

interface A2AEventData {
  backgroundRef?: string;
  task_id: string;
  context_id: string;
  state?: string;
  message_id?: string;
  caller?: {
    identity_id?: string;
    organization_id?: string;
    handle?: string;
  };
  parts?: Array<Record<string, unknown>>;
}

interface RegistryEntry {
  taskId: string;
  contextId: string;
  messageId: string;
  state: "queued" | "running" | "finalized";
  data: A2AEventData;
  replyIntentFenced?: boolean;
  assignedActivation?: string;
  handoffFailed?: boolean;
  handoffAttempts?: number;
  handoffRetryAt?: number;
  handoffDenial?: { reason: "message_limit" | "refused"; since: number };
  handoffReview?: "message_limit" | "quota" | "refused" | "exhausted" | "unassigned";
  generation?: number;
  createdAt: number;
  updatedAt: number;
}

interface ProgressRecord {
  taskId: string;
  contextId: string;
  startedAt: number;
  nextDueAt: number;
  active: boolean;
  acknowledgementText: string;
  acknowledgementDelivered: boolean;
  pendingText?: string;
  lastDeliveredText?: string;
  deliveredCount: number;
  updatedAt: number;
}

interface ProgressRuntime {
  stopping: boolean;
  wake?: () => void;
  loop?: Promise<void>;
  unregister?: () => void;
  monitor?: NodeJS.Timeout;
  coordinating?: boolean;
  coordinatedTokens?: Set<string>;
  staleObservations?: Map<string, { heartbeatAt: number; observedAt: number }>;
}

export interface A2AHandler {
  handles(event: VerifiedEvent): boolean;
  handle(event: VerifiedEvent): Promise<boolean>;
  catchUp(): Promise<void>;
  close(): Promise<void>;
}

function eventData(event: VerifiedEvent): A2AEventData | undefined {
  const data = event.body.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const value = data as A2AEventData;
  return value.task_id && value.context_id ? value : undefined;
}

function registry(state: StateStore): Record<string, RegistryEntry> {
  const value = state.read().a2aTasks;
  return value && typeof value === "object" ? (value as Record<string, RegistryEntry>) : {};
}

function progressRegistry(state: StateStore): Record<string, ProgressRecord> {
  const value = state.read().a2aProgress;
  return value && typeof value === "object" ? (value as Record<string, ProgressRecord>) : {};
}

function isA2AApiUnavailable(error: unknown): boolean {
  return (
    (typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      error.statusCode === 404) ||
    /\bHTTP 404\b/.test(String(error))
  );
}

function normalizedState(value: unknown): string {
  return String((value as { value?: unknown } | undefined)?.value ?? value ?? "")
    .toLowerCase()
    .replace(/^task_state_/, "");
}

function persist(
  state: StateStore,
  key: string,
  data: A2AEventData,
  status: RegistryEntry["state"],
  assignedActivation?: string,
): void {
  const current = registry(state);
  const now = Date.now();
  const generation =
    current[key]?.generation ??
    Object.values(current).reduce((latest, entry) => Math.max(latest, entry.generation ?? 0), 0) +
      1;
  state.update({
    a2aTasks: {
      ...current,
      [key]: {
        ...current[key],
        ...(assignedActivation ? { assignedActivation } : {}),
        ...(assignedActivation && current[key]?.handoffReview === "unassigned"
          ? {
              handoffReview: undefined,
              handoffFailed: undefined,
              handoffAttempts: undefined,
              handoffRetryAt: undefined,
            }
          : {}),
        taskId: data.task_id,
        contextId: data.context_id,
        messageId: data.message_id ?? "",
        state: status,
        data,
        generation,
        createdAt: current[key]?.createdAt ?? now,
        updatedAt: now,
      },
    },
  });
}

// Store only a fixed diagnostic, never the response body or transport error.
function handoffRefusal(error: unknown) {
  const api = error as { statusCode?: number; detail?: { error?: string } | string } | null;
  const status = api?.statusCode;
  const code = typeof api?.detail === "object" ? api.detail?.error : api?.detail;
  if (code === "a2a_message_limit_reached" || code === "A2A task message limit reached")
    return "message_limit";
  if (code === "a2a_outbound_quota_exceeded" || code === "a2a_support_quota_exceeded")
    return "quota";
  if (status && status >= 400 && status < 500 && ![408, 425, 429].includes(status))
    return "refused";
  return undefined;
}

// Retire just this caller's unsubmitted work in the same state transaction.
// Submitted turns may still have a live child and must keep their own fences.
function retire(state: StateStore, key: string, review?: RegistryEntry["handoffReview"]) {
  state.updateA2ATask(key, (value, turns) => {
    const entry = value as RegistryEntry | undefined;
    if (!entry) return;
    const now = Date.now();
    for (const turn of Object.values(turns)) {
      const context = turn.a2aContext;
      // A later verified delivery may claim a discovery that never got context.
      const unassigned =
        review === "unassigned" &&
        turn.state === "failed" &&
        turn.failureCode === "native_dispatch_failed" &&
        turn.executionFenced;
      if (
        (!unassigned && turn.state !== "queued") ||
        turn.uncertainStage ||
        !context ||
        context.taskId !== entry.taskId ||
        context.contextId !== entry.contextId ||
        context.messageId !== entry.messageId
      )
        continue;
      turns[turn.id] = {
        ...turn,
        state: "interrupted",
        executionFenced: true,
        retryAt: undefined,
        leaseUntil: undefined,
        ownerId: undefined,
        updatedAt: now,
      };
    }
    return {
      ...entry,
      state: "finalized",
      handoffReview: review ?? entry.handoffReview,
      updatedAt: now,
    };
  });
}

function fenceReplyIntent(state: StateStore, key: string): void {
  const current = registry(state);
  const entry = current[key];
  if (!entry || entry.replyIntentFenced) return;
  state.update({
    a2aTasks: {
      ...current,
      [key]: { ...entry, replyIntentFenced: true, updatedAt: Date.now() },
    },
  });
}

function latestTaskEntry(state: StateStore, taskId: string): RegistryEntry | undefined {
  return Object.values(registry(state))
    .filter((entry) => entry.taskId === taskId)
    .sort(
      (left, right) =>
        (right.generation ?? right.createdAt ?? right.updatedAt) -
        (left.generation ?? left.createdAt ?? left.updatedAt),
    )[0];
}

function saveProgress(state: StateStore, record: ProgressRecord): void {
  const current = progressRegistry(state);
  const next = { ...current, [record.taskId]: { ...record, updatedAt: Date.now() } };
  const inactive = Object.values(next)
    .filter((item) => !item.active)
    .sort((left, right) => right.updatedAt - left.updatedAt);
  for (const stale of inactive.slice(200)) delete next[stale.taskId];
  state.update({ a2aProgress: next });
}

export function a2aAcknowledgementText(taskId: string, intervalSeconds: number): string {
  const receipt = ACK_TEMPLATE.replace("{taskId}", taskId);
  if (intervalSeconds <= 0) return `${receipt} Periodic progress updates are disabled.`;
  const minutes = intervalSeconds / 60;
  if (intervalSeconds >= 60 && Number.isInteger(minutes)) {
    return `${receipt} Expect progress updates about every ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
  }
  return `${receipt} Expect progress updates about every ${intervalSeconds} ${intervalSeconds === 1 ? "second" : "seconds"}.`;
}

function progressId(taskId: string, caller: string, text: string) {
  return createHash("sha256")
    .update(JSON.stringify([taskId, caller, "progress", text]))
    .digest("hex");
}

function messageText(message: any): string {
  return (message?.parts ?? [])
    .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function workerTexts(task: any): string[] {
  const messages = Array.isArray(task?.messages)
    ? task.messages
    : Array.isArray(task?.raw?.history)
      ? task.raw.history
      : [];
  return messages
    .filter((message: any) => {
      const role = normalizedState(message?.role);
      return role === "agent" || role === "role_agent";
    })
    .map(messageText)
    .filter(Boolean);
}

function authoritativeCallerMessage(task: any):
  | {
      taskId: string;
      contextId: string;
      messageId: string;
      parts: Array<Record<string, unknown>>;
    }
  | undefined {
  const taskId = String(task?.id ?? task?.taskId ?? task?.task_id ?? "");
  const contextId = String(task?.contextId ?? task?.context_id ?? "");
  const messages = Array.isArray(task?.messages)
    ? task.messages
    : Array.isArray(task?.raw?.history)
      ? task.raw.history
      : [];
  const message = [...messages].reverse().find((candidate) => {
    const role = normalizedState(candidate?.role);
    return role === "caller" || role === "role_caller";
  });
  const messageId = String(message?.messageId ?? message?.message_id ?? "");
  if (!taskId || !contextId || !messageId) return undefined;
  return {
    taskId,
    contextId,
    messageId,
    parts: Array.isArray(message?.parts) ? message.parts : [],
  };
}

class SupersededCaller extends Error {}

function authoritativeA2AData(task: any, expected: A2AEventData): A2AEventData | undefined {
  const state = normalizedState(task?.state);
  if (!TURN_ACTIVE.has(state)) return undefined;
  const message = authoritativeCallerMessage(task);
  const messageId = expected.message_id ?? "";
  if (
    message?.taskId !== expected.task_id ||
    message.contextId !== expected.context_id ||
    message.messageId !== messageId
  ) {
    return undefined;
  }
  const taskCaller = task?.caller;
  return {
    ...expected,
    state,
    message_id: messageId,
    parts: message.parts,
    caller: taskCaller
      ? {
          identity_id: String(taskCaller.identityId ?? taskCaller.identity_id ?? "") || undefined,
          organization_id:
            String(taskCaller.organizationId ?? taskCaller.organization_id ?? "") || undefined,
          handle: String(taskCaller.handle ?? "") || undefined,
        }
      : undefined,
  };
}

function advanceDue(previousDue: number, now: number, intervalMs: number): number {
  let next = previousDue;
  while (next <= now) next += intervalMs;
  return next;
}

export function createA2AHandler(deps: {
  track?(task: () => Promise<void>): Promise<void>;
  inkbox: InkboxRuntime;
  sessions: SessionManager;
  state: StateStore;
  logger: GatewayLogger;
  config?: ResolvedConfig;
}): A2AHandler {
  interface RunningJob {
    key: string;
    taskId: string;
    contextId: string;
    task: Promise<void>;
  }
  const running = new Map<string, RunningJob>();
  const progressRuntimes = new Map<string, ProgressRuntime>();
  const taskLocks = new Map<string, Promise<void>>();
  const admissionLocks = new Map<string, Promise<void>>();
  const canceledTasks = new Map<string, { contextId: string; messageKeys: Set<string> }>();
  const settlingTasks = new Set<string>();
  const reconcileTimers = new Map<string, NodeJS.Timeout>();
  const reconciling = new Set<Promise<void>>();
  const retryWaiters = new Map<string, Set<() => void>>();
  const intervalSeconds = deps.config?.gateway.a2aProgressIntervalSeconds ?? 180;
  const intervalMs = intervalSeconds * 1000;
  let closing = false;

  async function identity(): Promise<any> {
    return deps.inkbox.getIdentity() as Promise<any>;
  }

  async function serializeTask<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = taskLocks.get(taskId) ?? Promise.resolve();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => gate);
    taskLocks.set(taskId, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (taskLocks.get(taskId) === queued) taskLocks.delete(taskId);
    }
  }

  async function serializeAdmission<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = admissionLocks.get(taskId) ?? Promise.resolve();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => gate);
    admissionLocks.set(taskId, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (admissionLocks.get(taskId) === queued) admissionLocks.delete(taskId);
    }
  }

  async function waitForRetry(taskId: string, delayMs: number): Promise<void> {
    if (closing || settlingTasks.has(taskId)) return;
    await new Promise<void>((resolve) => {
      const waiters = retryWaiters.get(taskId) ?? new Set<() => void>();
      let timer: NodeJS.Timeout;
      const finish = () => {
        clearTimeout(timer);
        waiters.delete(finish);
        if (waiters.size === 0 && retryWaiters.get(taskId) === waiters) {
          retryWaiters.delete(taskId);
        }
        resolve();
      };
      timer = setTimeout(finish, delayMs);
      timer.unref?.();
      waiters.add(finish);
      retryWaiters.set(taskId, waiters);
    });
  }

  function wakeRetryWaiters(taskId?: string): void {
    const waiters = taskId
      ? [...(retryWaiters.get(taskId) ?? [])]
      : [...retryWaiters.values()].flatMap((taskWaiters) => [...taskWaiters]);
    for (const finish of waiters) finish();
  }

  function ensureProgressRecord(data: A2AEventData): ProgressRecord {
    const existing = progressRegistry(deps.state)[data.task_id];
    if (existing) {
      if (existing.contextId !== data.context_id || !existing.active) {
        if (!existing.active) {
          clearA2AProgressDrain(data.task_id);
          settlingTasks.delete(data.task_id);
        }
        const updated = { ...existing, contextId: data.context_id, active: true };
        saveProgress(deps.state, updated);
        return updated;
      }
      return existing;
    }
    const createdAt = Object.values(registry(deps.state))
      .filter((entry) => entry.taskId === data.task_id)
      .map((entry) => entry.createdAt)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
      .reduce((earliest, value) => Math.min(earliest, value), Date.now());
    const record: ProgressRecord = {
      taskId: data.task_id,
      contextId: data.context_id,
      startedAt: createdAt,
      nextDueAt: createdAt + intervalMs,
      active: true,
      acknowledgementText: a2aAcknowledgementText(data.task_id, intervalSeconds),
      acknowledgementDelivered: false,
      deliveredCount: 0,
      updatedAt: Date.now(),
    };
    clearA2AProgressDrain(data.task_id);
    settlingTasks.delete(data.task_id);
    saveProgress(deps.state, record);
    return record;
  }

  async function ensureAcknowledgement(data: A2AEventData): Promise<boolean> {
    return serializeTask(data.task_id, async () => {
      let progress = ensureProgressRecord(data);
      if (closing || settlingTasks.has(data.task_id)) return false;
      const hosted = needsHandoff(data);
      const id = await identity();
      const task = await id.a2aTask(data.task_id);
      // Acknowledgement progress belongs to the task, not the caller turn.
      // Revalidate even on a cache hit and after a retry delay.
      if (!data.message_id || !authoritativeA2AData(task, data)) {
        if (hosted) throw new BackgroundUnavailable("revoked");
        const caller = authoritativeCallerMessage(task);
        if (
          TURN_ACTIVE.has(normalizedState(task?.state)) &&
          caller?.taskId === data.task_id &&
          caller.contextId === data.context_id &&
          data.message_id &&
          caller.messageId !== data.message_id
        ) {
          throw new SupersededCaller();
        }
        return false;
      }
      if (closing || settlingTasks.has(data.task_id)) return false;
      if (progress.acknowledgementDelivered) return true;
      if (workerTexts(task).includes(progress.acknowledgementText)) {
        progress = { ...progress, acknowledgementDelivered: true };
        saveProgress(deps.state, progress);
        return true;
      }
      try {
        if (closing || settlingTasks.has(data.task_id)) return false;
        await id.a2aReply(data.task_id, {
          intent: "progress",
          text: progress.acknowledgementText,
          expectedCallerMessageId: data.message_id,
          messageId: progressId(data.task_id, data.message_id, progress.acknowledgementText),
        });
      } catch (error) {
        // A 409 can also mean a busy replay key. Keep the original progress ID
        // and re-read the task before retrying, just as for a lost response.
        deps.logger.warn("a2a.acknowledgement_failed", {
          taskId: data.task_id,
          error: String(error),
        });
        return false;
      }
      saveProgress(deps.state, {
        ...progress,
        active: closing || settlingTasks.has(data.task_id) ? false : progress.active,
        acknowledgementDelivered: true,
      });
      return true;
    });
  }

  async function waitForRuntime(runtime: ProgressRuntime, dueAt: number): Promise<void> {
    if (runtime.stopping || closing) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, dueAt - Date.now()));
      timer.unref?.();
      runtime.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    runtime.wake = undefined;
  }

  async function emitProgress(taskId: string): Promise<boolean> {
    return serializeTask(taskId, async () => {
      let progress = progressRegistry(deps.state)[taskId];
      if (!progress?.active || closing || latestTaskEntry(deps.state, taskId)?.replyIntentFenced) {
        return false;
      }
      const runtime = progressRuntimes.get(taskId);
      if (runtime?.stopping) return false;
      const id = await identity();
      let task = await id.a2aTask(taskId);
      if (TURN_STOPPED.has(normalizedState(task.state))) {
        saveProgress(deps.state, { ...progress, active: false });
        return false;
      }

      let text = progress.pendingText;
      if (text && workerTexts(task).includes(text)) {
        const now = Date.now();
        saveProgress(deps.state, {
          ...progress,
          pendingText: undefined,
          lastDeliveredText: text,
          deliveredCount: progress.deliveredCount + 1,
          nextDueAt: advanceDue(progress.nextDueAt, now, intervalMs),
        });
        return true;
      }
      if (!text) {
        const chatKey = `a2a:${id.id}:${progress.contextId}`;
        const summary = deps.sessions.summarizeA2AProgress
          ? await deps.sessions.summarizeA2AProgress(
              chatKey,
              taskId,
              progress.lastDeliveredText ?? "",
            )
          : "I'm continuing the requested work.";
        const elapsed = Math.max(1, Math.round((Date.now() - progress.startedAt) / 1000));
        text = `${summary} (${elapsed}s elapsed)`;
        progress = { ...progress, pendingText: text };
        saveProgress(deps.state, progress);
      }
      if (progressRuntimes.get(taskId)?.stopping || closing) return false;
      task = await id.a2aTask(taskId);
      if (TURN_STOPPED.has(normalizedState(task.state))) {
        saveProgress(deps.state, { ...progress, active: false });
        return false;
      }
      const caller = latestTaskEntry(deps.state, taskId)?.messageId;
      if (!caller) return false;
      await id.a2aReply(taskId, {
        intent: "progress",
        text,
        expectedCallerMessageId: caller,
        messageId: progressId(taskId, caller, text),
      });
      const now = Date.now();
      saveProgress(deps.state, {
        ...progress,
        pendingText: undefined,
        lastDeliveredText: text,
        deliveredCount: progress.deliveredCount + 1,
        nextDueAt: advanceDue(progress.nextDueAt, now, intervalMs),
      });
      return true;
    });
  }

  async function progressLoop(taskId: string, runtime: ProgressRuntime): Promise<void> {
    while (!runtime.stopping && !closing) {
      const progress = progressRegistry(deps.state)[taskId];
      if (!progress?.active || intervalSeconds <= 0) return;
      await waitForRuntime(runtime, progress.pendingText ? Date.now() : progress.nextDueAt);
      if (runtime.stopping || closing) return;
      try {
        if (!(await emitProgress(taskId))) return;
      } catch (error) {
        deps.logger.warn("a2a.progress_failed", { taskId, error: String(error) });
        await waitForRuntime(runtime, Date.now() + RETRY_MS);
      }
    }
  }

  async function synchronizeProgressDrain(taskId: string, runtime: ProgressRuntime): Promise<void> {
    if (runtime.coordinating || closing) return;
    runtime.coordinating = true;
    try {
      if (latestTaskEntry(deps.state, taskId)?.replyIntentFenced) {
        runtime.stopping = true;
        runtime.wake?.();
        await runtime.loop;
        const requests = listA2AProgressDrains(taskId);
        if (!runtime.coordinatedTokens) runtime.coordinatedTokens = new Set<string>();
        for (const request of requests) {
          runtime.coordinatedTokens.add(request.token);
          acknowledgeA2AProgressDrain(taskId, request.token);
        }
        return;
      }
      let requests = listA2AProgressDrains(taskId);
      const stale = requests.filter(
        (request) => Date.now() - request.heartbeatAt >= DRAIN_STALE_MS,
      );
      if (stale.length > 0) {
        const id = await identity();
        const task = await id.a2aTask(taskId);
        if (TURN_STOPPED.has(normalizedState(task.state))) {
          await settleProgress(taskId);
          return;
        }
        const current = new Map(
          listA2AProgressDrains(taskId).map((request) => [request.token, request]),
        );
        if (!runtime.staleObservations) runtime.staleObservations = new Map();
        const observations = runtime.staleObservations;
        for (const request of stale) {
          const latest = current.get(request.token);
          if (!latest || Date.now() - latest.heartbeatAt < DRAIN_STALE_MS) {
            observations.delete(request.token);
            continue;
          }
          const previous = observations.get(request.token);
          if (
            previous?.heartbeatAt === latest.heartbeatAt &&
            Date.now() - previous.observedAt >= 1_000
          ) {
            clearA2AProgressDrain(taskId, request.token);
            observations.delete(request.token);
          } else if (previous?.heartbeatAt !== latest.heartbeatAt) {
            observations.set(request.token, {
              heartbeatAt: latest.heartbeatAt,
              observedAt: Date.now(),
            });
          }
        }
        requests = listA2AProgressDrains(taskId);
      }
      if (requests.length === 0) {
        if (runtime.coordinatedTokens?.size) {
          runtime.coordinatedTokens.clear();
          runtime.stopping = false;
          ensureProgressSupervisor(taskId);
        }
        return;
      }
      if (!runtime.coordinatedTokens) runtime.coordinatedTokens = new Set<string>();
      const coordinated = runtime.coordinatedTokens;
      const pending = requests.filter((request) => !coordinated.has(request.token));
      if (pending.length === 0) return;
      runtime.stopping = true;
      runtime.wake?.();
      await runtime.loop;
      for (const request of pending) {
        coordinated.add(request.token);
        acknowledgeA2AProgressDrain(taskId, request.token);
      }
    } catch (error) {
      deps.logger.warn("a2a.progress_drain_reconcile_failed", {
        taskId,
        error: String(error),
      });
    } finally {
      runtime.coordinating = false;
    }
  }

  function ensureProgressSupervisor(taskId: string): void {
    const progress = progressRegistry(deps.state)[taskId];
    if (closing || !progress?.active || latestTaskEntry(deps.state, taskId)?.replyIntentFenced)
      return;
    let runtime = progressRuntimes.get(taskId);
    if (!runtime) {
      runtime = { stopping: listA2AProgressDrains(taskId).length > 0 };
      progressRuntimes.set(taskId, runtime);
    }
    if (listA2AProgressDrains(taskId).length === 0) runtime.stopping = false;
    runtime.unregister ??= registerA2AProgressDrain(taskId, {
      drain: () => drainProgress(taskId),
      resume: () => ensureProgressSupervisor(taskId),
    });
    const monitored = runtime;
    if (!monitored.monitor) {
      monitored.monitor = setInterval(() => {
        void synchronizeProgressDrain(taskId, monitored);
      }, 50);
    }
    monitored.monitor.unref?.();
    void synchronizeProgressDrain(taskId, runtime);
    if (intervalSeconds > 0 && !runtime.stopping && !runtime.loop) {
      const supervisor = runtime;
      supervisor.loop = progressLoop(taskId, supervisor).finally(() => {
        supervisor.loop = undefined;
        if (!progressRegistry(deps.state)[taskId]?.active) {
          supervisor.unregister?.();
          if (supervisor.monitor) clearInterval(supervisor.monitor);
          progressRuntimes.delete(taskId);
        }
      });
    }
  }

  async function drainProgress(taskId: string): Promise<void> {
    const runtime = progressRuntimes.get(taskId);
    if (!runtime) return;
    runtime.stopping = true;
    runtime.wake?.();
    await runtime.loop;
  }

  async function settleProgress(taskId: string): Promise<void> {
    settlingTasks.add(taskId);
    await drainProgress(taskId);
    await serializeTask(taskId, async () => {
      const progress = progressRegistry(deps.state)[taskId];
      if (progress?.active) saveProgress(deps.state, { ...progress, active: false });
    });
    const runtime = progressRuntimes.get(taskId);
    runtime?.unregister?.();
    if (runtime?.monitor) clearInterval(runtime.monitor);
    progressRuntimes.delete(taskId);
    clearA2AProgressDrain(taskId);
  }

  function failedTurnIds(data: A2AEventData): Set<string> {
    return new Set(
      deps.state
        .listTurns()
        .filter(
          (turn) =>
            turn.state === "failed" &&
            turn.a2aContext?.taskId === data.task_id &&
            turn.a2aContext.messageId === (data.message_id ?? ""),
        )
        .map((turn) => turn.id),
    );
  }

  // Only a durable turn this run gave up on; lease loss and shutdown leave it active.
  function runFailed(data: A2AEventData, priorFailed: Set<string>): boolean {
    return [...failedTurnIds(data)].some((turnId) => !priorFailed.has(turnId));
  }

  function needsHandoff(data: A2AEventData): boolean {
    return Boolean(
      data.backgroundRef ||
        (deps.config?.gateway.localDelivery && process.env.INKBOX_HOSTED_ACTIVATION_ID),
    );
  }

  function failedHandoff(key: string, data: A2AEventData): boolean {
    // The turn is written first. Cover a crash before the registry catches up.
    return Boolean(
      registry(deps.state)[key]?.handoffFailed ||
        deps.state
          .listTurns()
          .some(
            (turn) =>
              turn.state === "failed" &&
              turn.failureCode === "native_dispatch_failed" &&
              turn.executionFenced &&
              turn.a2aContext?.taskId === data.task_id &&
              turn.a2aContext.messageId === data.message_id,
          ),
    );
  }

  function markAssigned(key: string) {
    const activation = process.env.INKBOX_HOSTED_ACTIVATION_ID;
    if (!activation || registry(deps.state)[key]?.assignedActivation === activation) return;
    deps.state.updateA2ATask(key, (value) => ({
      ...(value as RegistryEntry),
      assignedActivation: activation,
    }));
  }

  async function finishHandoffFailure(key: string, data: A2AEventData): Promise<void> {
    const taskId = data.task_id;
    const entry = registry(deps.state)[key];
    if (!entry || entry.replyIntentFenced || entry.state === "finalized") return;
    const finish = async (review?: RegistryEntry["handoffReview"]) => {
      retire(deps.state, key, review);
      if (review) deps.logger.warn("a2a.handoff_review", { taskId, reason: review });
      if (latestTaskEntry(deps.state, taskId)?.messageId === data.message_id)
        await settleProgress(taskId);
    };
    // A task-list hit, even with an unchanged caller, is not a delivery.
    if (
      !entry.assignedActivation ||
      entry.assignedActivation !== process.env.INKBOX_HOSTED_ACTIVATION_ID
    )
      return finish("unassigned");
    // This checkpoint prevents a crash during the read from replaying the turn.
    deps.state.updateA2ATask(key, (value) => ({
      ...(value as RegistryEntry),
      handoffFailed: true,
    }));
    const pending = () => {
      const current = registry(deps.state)[key];
      return (
        !closing &&
        !settlingTasks.has(taskId) &&
        current?.state !== "finalized" &&
        current?.assignedActivation === entry.assignedActivation &&
        !current.replyIntentFenced
      );
    };
    let attempts = entry.handoffAttempts ?? 0;
    let retryAt = entry.handoffRetryAt ?? 0;
    let denial = entry.handoffDenial;
    while (pending()) {
      const wait = retryAt - Date.now();
      if (wait > 0) {
        await waitForRetry(taskId, Math.min(wait, 2_000_000_000));
        continue;
      }
      try {
        const id = await identity();
        const task = await id.a2aTask(taskId);
        if (!pending()) return;
        if (!authoritativeA2AData(task, data)) return finish();
        await requireGuardedReplies();
        if (!pending()) return;
        await id.a2aReply(taskId, {
          intent: "fail",
          expectedCallerMessageId: data.message_id,
          messageId: createHash("sha256")
            .update(JSON.stringify([key, "handoff-failed"]))
            .digest("hex"),
          text: "The worker could not obtain the task context before dispatch.",
        });
        return finish();
      } catch (error) {
        const refusal = handoffRefusal(error);
        // A single refusal may clear during an upgrade. Escalate only a
        // sustained denial. Quota and transport errors never spend this budget.
        if (refusal === "refused" || refusal === "message_limit") {
          if (denial?.reason !== refusal) denial = { reason: refusal, since: Date.now() };
          else if (Date.now() - denial.since >= 3_600_000) return finish(refusal);
        } else denial = undefined;
        const seconds = (error as { retryAfterSeconds?: number } | null)?.retryAfterSeconds;
        const requested =
          typeof seconds === "number" && Number.isFinite(seconds) ? seconds * 1000 : 0;
        retryAt =
          Date.now() +
          Math.max(requested, Math.min(300_000, RETRY_MS * 2 ** Math.min(attempts, 6)));
        attempts++;
        deps.state.updateA2ATask(key, (value) => ({
          ...(value as RegistryEntry),
          handoffAttempts: attempts,
          handoffRetryAt: retryAt,
          handoffDenial: denial,
        }));
        deps.logger.warn("a2a.handoff_failure_pending", { taskId, reason: refusal ?? "transient" });
      }
    }
  }

  async function runTurn(
    key: string,
    data: A2AEventData,
    initialAcknowledgementDelayMs: number,
  ): Promise<void> {
    const id = await identity();
    const taskId = data.task_id;
    const hosted = needsHandoff(data);
    if (failedHandoff(key, data)) return finishHandoffFailure(key, data);
    if (!hosted) {
      if (initialAcknowledgementDelayMs > 0) {
        await waitForRetry(taskId, initialAcknowledgementDelayMs);
      }
      let retryDelay = RETRY_MS;
      while (!closing) {
        try {
          if (await ensureAcknowledgement(data)) break;
        } catch (error) {
          if (error instanceof SupersededCaller) return persist(deps.state, key, data, "finalized");
          deps.logger.warn("a2a.acknowledgement_retry_failed", {
            taskId,
            error: String(error),
          });
        }
        if (settlingTasks.has(taskId)) return;
        try {
          const task = await id.a2aTask(taskId);
          if (TURN_STOPPED.has(normalizedState(task.state))) {
            await settleProgress(taskId);
            persist(deps.state, key, data, "finalized");
            return;
          }
        } catch (error) {
          deps.logger.warn("a2a.task_state_retry_failed", { taskId, error: String(error) });
        }
        await waitForRetry(taskId, retryDelay);
        // Persistent conflicts (for example the task message limit) can outlive a lock.
        retryDelay = Math.min(60_000, retryDelay * 2);
      }
      if (closing) return;
      ensureProgressSupervisor(taskId);
    }
    const chatKey = `a2a:${id.id}:${data.context_id}`;
    const context: ActiveA2ATurn = {
      taskId,
      contextId: data.context_id,
      messageId: data.message_id ?? "",
      replyIntentCommitted: false,
      registryKey: key,
      registryFilePath: deps.state.filePath,
      beforeReplyIntent: async () => {
        fenceReplyIntent(deps.state, key);
      },
    };
    const caller = data.caller ?? {};
    const body = (data.parts ?? [])
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
    const marker =
      `[inkbox:a2a_task caller=@${String(caller.handle ?? "unknown").replace(/^@/, "")} ` +
      `caller_org=${caller.organization_id ?? "unknown"}]`;
    persist(deps.state, key, data, "running");
    try {
      let intent: "complete" | "fail" = "complete";
      let reply: string | undefined;
      const priorFailed = failedTurnIds(data);
      try {
        const prompt = `${marker}\n${INBOUND_TASK_DIRECTIVE}\n${body}`.trim();
        if (hosted) {
          reply = await deps.sessions.runA2A(chatKey, prompt, context, data.backgroundRef, {
            resume() {
              if (progressRegistry(deps.state)[taskId]?.acknowledgementDelivered)
                ensureProgressSupervisor(taskId);
            },
            async ready() {
              if (closing || settlingTasks.has(taskId))
                throw new BackgroundUnavailable("transient");
              try {
                markAssigned(key);
                if (!(await ensureAcknowledgement(data)))
                  throw new BackgroundUnavailable("transient");
                ensureProgressSupervisor(taskId);
              } catch (error) {
                throw error instanceof BackgroundUnavailable
                  ? error
                  : new BackgroundUnavailable("transient");
              }
            },
          });
        } else {
          reply = await deps.sessions.runA2A(chatKey, prompt, context);
        }
      } catch (error) {
        if (failedHandoff(key, data)) return finishHandoffFailure(key, data);
        if (!runFailed(data, priorFailed) || registry(deps.state)[key]?.replyIntentFenced)
          throw error;
        deps.logger.error("a2a.turn_failed", { taskId, error: String(error) });
        intent = "fail";
        reply = (error instanceof ModelTurnError && error.refusalReply) || RUN_FAILED_REASON;
      }
      if (closing || settlingTasks.has(taskId)) return;
      if (
        !context.replyIntentCommitted &&
        reply?.trim() &&
        reply.trim().toUpperCase() !== "[SILENT]"
      ) {
        await context.beforeReplyIntent?.();
        const coordinationToken = requestA2AProgressDrain(taskId);
        let terminalAttempted = false;
        let heartbeat: NodeJS.Timeout | undefined;
        await drainProgress(taskId);
        acknowledgeA2AProgressDrain(taskId, coordinationToken);
        try {
          heartbeat = setInterval(() => renewA2AProgressDrain(taskId, coordinationToken), 1_000);
          heartbeat.unref?.();
          // The fence blocks restart resume, so the generic fail retries here instead.
          for (let attempt = 1; ; attempt++) {
            try {
              const task = await id.a2aTask(taskId);
              if (TURN_STOPPED.has(normalizedState(task.state))) break;
              terminalAttempted = true;
              await id.a2aReply(taskId, {
                intent,
                text: reply,
                expectedCallerMessageId: context.messageId,
              });
              break;
            } catch (error) {
              if (intent !== "fail" || attempt >= FAIL_REPLY_ATTEMPTS) throw error;
              if (closing || settlingTasks.has(taskId)) throw error;
              deps.logger.warn("a2a.fail_reply_retry", { taskId, error: String(error) });
              await waitForRetry(taskId, RETRY_MS);
              if (closing || settlingTasks.has(taskId)) throw error;
            }
          }
        } catch (error) {
          if (!terminalAttempted) clearA2AProgressDrain(taskId, coordinationToken);
          throw error;
        } finally {
          if (heartbeat) clearInterval(heartbeat);
          if (!terminalAttempted) clearA2AProgressDrain(taskId, coordinationToken);
        }
      }
      persist(deps.state, key, data, "finalized");
      const task = await id.a2aTask(taskId);
      if (TURN_STOPPED.has(normalizedState(task.state))) await settleProgress(taskId);
    } catch (error) {
      deps.logger.error("a2a.turn_failed", { taskId, error: String(error) });
    }
  }

  async function run(
    key: string,
    data: A2AEventData,
    initialAcknowledgementDelayMs: number,
  ): Promise<void> {
    try {
      await runTurn(key, data, initialAcknowledgementDelayMs);
    } catch (error) {
      deps.logger.error("a2a.turn_failed", { taskId: data.task_id, error: String(error) });
    }
  }

  function start(key: string, data: A2AEventData, acknowledgementDelayMs = 0): void {
    if (closing || settlingTasks.has(data.task_id) || running.has(key)) return;
    let active!: RunningJob;
    const execute = () => run(key, data, acknowledgementDelayMs);
    const task = (deps.track ? deps.track(execute) : execute()).finally(() => {
      if (running.get(key) === active) running.delete(key);
    });
    active = { key, taskId: data.task_id, contextId: data.context_id, task };
    running.set(key, active);
  }

  async function admit(key: string, data: A2AEventData, source: "new" | "duplicate" | "catchup") {
    // Hosted acknowledgement belongs to the queue owner after a positive
    // refresh. Webhook retries and both startup scans share this gate.
    if (needsHandoff(data) || failedHandoff(key, data)) {
      start(key, data);
      return;
    }
    let acknowledged = false;
    if (source === "duplicate") {
      acknowledged = Boolean(progressRegistry(deps.state)[data.task_id]?.acknowledgementDelivered);
    } else {
      try {
        acknowledged = await ensureAcknowledgement(data);
      } catch (error) {
        if (error instanceof SupersededCaller) return persist(deps.state, key, data, "finalized");
        deps.logger.warn("a2a.acknowledgement_attempt_failed", {
          taskId: data.task_id,
          error: String(error),
        });
      }
    }
    if (source === "catchup") ensureProgressSupervisor(data.task_id);
    start(key, data, acknowledged ? 0 : RETRY_MS);
  }

  return {
    handles(event) {
      return event.provider === "inkbox" && event.eventType?.startsWith("a2a.") === true;
    },

    async handle(event) {
      if (closing) return true;
      const type = event.eventType ?? "";
      const data = eventData(event);
      if (!data) return true;
      if (type === "a2a.sent_task.updated") {
        const state = normalizedState(data.state);
        if (!REQUESTER_WAKE_STATES.has(state)) {
          deps.logger.info("a2a.sent_task_progress_observed", { taskId: data.task_id, state });
          return true;
        }
        const delegation = findDelegationByTask(data.task_id);
        const chatKey = delegation?.sessionId
          ? Object.entries(deps.state.read().sessions).find(
              ([, sessionId]) => sessionId === delegation.sessionId,
            )?.[0]
          : undefined;
        if (chatKey) {
          const text = (data.parts ?? [])
            .map((part) => (typeof part.text === "string" ? part.text : ""))
            .filter(Boolean)
            .join("\n");
          await deps.sessions.runCapture(
            chatKey,
            `[inkbox:a2a_sent_task_updated task_id=${data.task_id} ` +
              `context_id=${data.context_id} state=${data.state ?? "unknown"}]\n` +
              "An A2A task you delegated changed state. Use " +
              "inkbox_a2a_check or inkbox_a2a_reply with the stored Agent Card " +
              `URL ${delegation?.cardUrl ?? "unknown"} if follow-up is needed.` +
              (text ? `\n\nRemote agent message:\n${text}` : ""),
          );
        } else {
          deps.logger.info("a2a.sent_task_updated_without_session", {
            taskId: data.task_id,
          });
        }
        return true;
      }
      if (type === "a2a.task.canceled") {
        await serializeAdmission(data.task_id, async () => {
          settlingTasks.add(data.task_id);
          wakeRetryWaiters(data.task_id);
          const prior = canceledTasks.get(data.task_id);
          const messageKeys = new Set(
            prior?.contextId === data.context_id ? prior.messageKeys : [],
          );
          for (const [registryKey, entry] of Object.entries(registry(deps.state))) {
            if (entry.taskId === data.task_id && entry.contextId === data.context_id) {
              messageKeys.add(registryKey);
            }
          }
          if (data.message_id) messageKeys.add(`${data.task_id}:${data.message_id}`);
          const jobs = [...running.values()].filter(
            (job) => job.taskId === data.task_id && job.contextId === data.context_id,
          );
          await settleProgress(data.task_id);
          const id = await identity();
          await deps.sessions.abortA2A(`a2a:${id.id}:${data.context_id}`, data.task_id);
          await Promise.allSettled(jobs.map((job) => job.task));
          try {
            if (typeof id.a2aTask === "function") {
              const task = await id.a2aTask(data.task_id);
              const caller = authoritativeCallerMessage(task);
              if (caller?.taskId === data.task_id && caller.contextId === data.context_id) {
                messageKeys.add(`${data.task_id}:${caller.messageId}`);
              }
            }
          } catch (error) {
            deps.logger.warn("a2a.cancellation_lookup_failed", {
              taskId: data.task_id,
              error: String(error),
            });
          }
          canceledTasks.set(data.task_id, {
            contextId: data.context_id,
            messageKeys,
          });
        });
        return true;
      }
      let admission: { key: string; data: A2AEventData; existing: boolean } | undefined;
      await serializeAdmission(data.task_id, async () => {
        if (closing) return;
        const messageId = data.message_id ?? event.body.id?.toString() ?? "";
        const key = `${data.task_id}:${messageId}`;
        if (type !== "a2a.task.created" && type !== "a2a.task.message") return;
        const id = await identity();
        if (typeof id.a2aTask !== "function") return;
        await requireGuardedReplies();
        const task = await id.a2aTask(data.task_id);
        const normalized = authoritativeA2AData(task, { ...data, message_id: messageId });
        if (!normalized) return;
        normalized.backgroundRef =
          registry(deps.state)[key]?.data.backgroundRef ?? event.backgroundRef;
        const canceled = canceledTasks.get(data.task_id);
        if (canceled) {
          if (
            type !== "a2a.task.message" ||
            data.context_id !== canceled.contextId ||
            canceled.messageKeys.has(key)
          ) {
            return;
          }
          canceledTasks.delete(data.task_id);
        }
        const delivery = event.body.hosted_delivery as Record<string, unknown> | undefined;
        const assigned =
          event.verified &&
          deps.config?.gateway.localDelivery &&
          delivery?.version === 1 &&
          delivery.starts_agent === true &&
          delivery.activation_id === process.env.INKBOX_HOSTED_ACTIVATION_ID &&
          delivery.event_id === event.body.id &&
          event.body.id
            ? process.env.INKBOX_HOSTED_ACTIVATION_ID
            : undefined;
        const existing = registry(deps.state)[key];
        if (existing && !(assigned && existing.handoffReview === "unassigned")) {
          if (existing.state !== "finalized" && !existing.replyIntentFenced) {
            persist(deps.state, key, normalized, existing.state, assigned);
            admission = { key, data: normalized, existing: true };
          }
          return;
        }
        persist(deps.state, key, normalized, "queued", assigned);
        ensureProgressRecord(normalized);
        admission = { key, data: normalized, existing: false };
      });
      if (admission)
        await admit(admission.key, admission.data, admission.existing ? "duplicate" : "new");
      return true;
    },

    async catchUp() {
      const id = await identity();
      if (
        typeof id.a2aTask !== "function" ||
        typeof id.iterA2ATasks !== "function" ||
        typeof id.a2aReply !== "function"
      ) {
        deps.logger.warn("a2a.sdk_upgrade_required", { message: upgradeMessage });
        return;
      }
      try {
        await requireGuardedReplies();
      } catch {
        deps.logger.warn("a2a.sdk_upgrade_required", { message: upgradeMessage });
        return;
      }
      const persistedEntries = Object.entries(registry(deps.state)).sort(
        ([, left], [, right]) => right.updatedAt - left.updatedAt,
      );
      // Repair old receipts without replaying a whole discovery scan on failure.
      const pending = new Set(
        deps.state
          .listTurns()
          .flatMap((turn) =>
            (turn.state === "queued" || turn.state === "submitted") && turn.a2aContext
              ? [`${turn.a2aContext.taskId}:${turn.a2aContext.messageId}`]
              : [],
          ),
      );
      const reconcile = async (key: string, attempt = 0): Promise<void> => {
        if (closing || running.has(key)) return;
        let retryAfter = 0;
        try {
          const entry = registry(deps.state)[key];
          if (!entry) return;
          if (entry.state === "finalized") {
            if (!pending.has(key)) return;
            retire(deps.state, key);
          } else if (!entry.replyIntentFenced && failedHandoff(key, entry.data)) {
            start(key, entry.data);
            return;
          } else {
            const task = await id.a2aTask(entry.taskId);
            const current = registry(deps.state)[key];
            if (closing || running.has(key) || !current || current.generation !== entry.generation)
              return;
            const normalized = authoritativeA2AData(task, current.data);
            if (current.state === "finalized" || !normalized) {
              retire(deps.state, key);
              if (TURN_STOPPED.has(normalizedState(task.state))) await settleProgress(entry.taskId);
            } else if (current.replyIntentFenced) {
              await settleProgress(entry.taskId);
            } else {
              persist(deps.state, key, normalized, current.state);
              ensureProgressRecord(normalized);
              await admit(key, normalized, "catchup");
              return;
            }
          }
          const done = await deps.sessions.retireSubmittedA2A?.(
            entry.taskId,
            entry.contextId,
            entry.messageId,
          );
          if (done !== false) return;
        } catch (error) {
          const seconds = (error as { retryAfterSeconds?: number } | null)?.retryAfterSeconds;
          if (typeof seconds === "number" && Number.isFinite(seconds)) retryAfter = seconds * 1000;
          deps.logger.warn("a2a.registry_reconcile_failed", { key });
        }
        if (closing || reconcileTimers.has(key)) return;
        const delay = Math.max(retryAfter, Math.min(60_000, RETRY_MS * 2 ** Math.min(attempt, 4)));
        const timer = setTimeout(
          () => {
            reconcileTimers.delete(key);
            const work = reconcile(key, attempt + 1);
            reconciling.add(work);
            void work.finally(() => reconciling.delete(work));
          },
          Math.min(2_000_000_000, delay),
        );
        timer.unref?.();
        reconcileTimers.set(key, timer);
      };
      for (const [key, entry] of persistedEntries)
        if (entry.state !== "finalized" || pending.has(key)) await reconcile(key);
      try {
        const discoveredTaskIds = new Set<string>();
        for (const state of TURN_ACTIVE) {
          for await (const task of id.iterA2ATasks({ state })) {
            const taskId = String(task?.id ?? task?.taskId ?? task?.task_id ?? "");
            if (!taskId || discoveredTaskIds.has(taskId)) continue;
            discoveredTaskIds.add(taskId);
            const fullTask = await id.a2aTask(taskId);
            const messages = Array.isArray(fullTask?.messages)
              ? fullTask.messages
              : Array.isArray(fullTask?.raw?.history)
                ? fullTask.raw.history
                : [];
            const message = [...messages].reverse().find((candidate) => {
              const role = normalizedState(candidate?.role);
              return role === "caller" || role === "role_caller";
            });
            if (!message) continue;
            const data = authoritativeA2AData(fullTask, {
              task_id: taskId,
              context_id: String(fullTask.contextId ?? fullTask.context_id),
              message_id: message?.messageId ?? message?.message_id ?? `task:${taskId}`,
            });
            if (!data) continue;
            const key = `${data.task_id}:${data.message_id}`;
            if (registry(deps.state)[key]) continue;
            persist(deps.state, key, data, "queued");
            ensureProgressRecord(data);
            await admit(key, data, "catchup");
          }
        }
      } catch (error) {
        if (!isA2AApiUnavailable(error)) throw error;
        deps.logger.warn("a2a.api_unavailable", {
          error: String(error),
        });
      }
    },

    async close() {
      closing = true;
      for (const timer of reconcileTimers.values()) clearTimeout(timer);
      reconcileTimers.clear();
      wakeRetryWaiters();
      await Promise.allSettled([...reconciling]);
      await Promise.allSettled([...admissionLocks.values()]);
      const jobs = [...running.values()];
      try {
        const id = await identity();
        await Promise.allSettled(
          jobs.map((job) => deps.sessions.abortA2A(`a2a:${id.id}:${job.contextId}`, job.taskId)),
        );
      } catch (error) {
        deps.logger.warn("a2a.shutdown_abort_failed", { error: String(error) });
      }
      const drains = [...progressRuntimes.keys()].map((taskId) => drainProgress(taskId));
      await Promise.allSettled(drains);
      await Promise.allSettled([...taskLocks.values()]);
      await Promise.allSettled(jobs.map((job) => job.task));
      for (const runtime of progressRuntimes.values()) {
        runtime.unregister?.();
        if (runtime.monitor) clearInterval(runtime.monitor);
      }
      progressRuntimes.clear();
    },
  };
}
