import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallEndedWebhookPayload } from "@inkbox/sdk";
import { afterEach, expect, it, vi } from "vitest";
import { createBurstBuffer } from "../../src/gateway/burst.js";
import { DeliveryWork } from "../../src/gateway/delivery-work.js";
import { saveHostedCall } from "../../src/gateway/hosted-call-registry.js";
import { ModelTurnError } from "../../src/gateway/model-failure.js";
import { createStateStore, type DurableTurn } from "../../src/gateway/state.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.INKBOX_OPENCODE_HOME;
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
it("retains every source in a delayed merged burst before native admission", async () => {
  const { work, store } = setup();
  const buffer = createBurstBuffer({
    windowMs: 60_000,
    retain: () => work.capture(),
    deliver: async () => {
      work.state.saveTurn(turn("merged"));
    },
  });
  for (const id of ["first", "second"]) {
    await work.dispatch(id, async () => {
      buffer.add({
        channel: "sms",
        chatKey: "contact",
        from: "+15550000001",
        text: id,
        mediaPaths: [],
      });
      return true;
    });
    expect(work.status(id)).toBe("pending");
  }
  expect(new DeliveryWork(store).status("first")).toBe("uncertain");
  buffer.flushAll();
  await new Promise((resolve) => setImmediate(resolve));
  expect(work.status("first")).toBe("pending");
  store.updateTurn("merged", { state: "delivered" });
  expect(work.status("first")).toBe("completed");
  expect(work.status("second")).toBe("completed");
});
it("waits for the canonical post-call job before it creates a turn", async () => {
  const { work, store } = setup();
  process.env.INKBOX_OPENCODE_HOME = join(store.filePath, "..");
  const ref = { identityId: "identity", callId: "call" };
  const call = {
    ...ref,
    eventId: "event",
    event: {
      id: "event",
      data: { call: { id: "call", mode: "hosted_agent" } },
    } as unknown as CallEndedWebhookPayload,
  };
  await work.dispatch(
    "event",
    async () => {
      saveHostedCall({ ...call, state: "queued" });
      return true;
    },
    ref,
  );
  expect(work.status("event")).toBe("pending");
  saveHostedCall({ ...call, state: "completed" });
  expect(work.status("event")).toBe("completed");
});
const setup = () => {
  const path = mkdtempSync(join(tmpdir(), "inkbox-delivery-work-"));
  roots.push(path);
  const store = createStateStore(path);
  return { store, work: new DeliveryWork(store) };
};
const turn = (id: string): DurableTurn => ({
  id,
  messageID: id,
  chatKey: id,
  kind: "normal",
  text: "",
  deliver: true,
  state: "queued",
  createdAt: 1,
  updatedAt: 1,
});
it("retains exact turn ownership through routing, reopen and completion", async () => {
  const { store, work } = setup();
  await work.dispatch("first", async () => {
    work.state.saveTurn(turn("one"));
    return true;
  });
  await work.dispatch("second", async () => {
    work.state.saveTurn(turn("two"));
    return true;
  });
  expect(work.status("first")).toBe("pending");
  store.updateTurn("one", { state: "delivered" });
  expect(new DeliveryWork(store).status("first")).toBe("completed");
  const snapshot = store.read();
  delete snapshot.turns.one;
  store.update({ turns: snapshot.turns });
  expect(new DeliveryWork(store).status("first")).toBe("completed");
  expect(work.status("second")).toBe("pending");
  let repeated = false;
  await work.dispatch("first", async () => {
    repeated = true;
    return true;
  });
  expect(repeated).toBe(false);
  store.updateTurn("two", { state: "failed", uncertainStage: "delivery" });
  expect(work.status("second")).toBe("uncertain");
  expect(work.activity()).toEqual({ pending: 0, uncertain: 1 });
});
it("does not report an interrupted dispatch completed", async () => {
  const { store, work } = setup();
  await expect(
    work.dispatch("failed", async () => {
      work.state.saveTurn(turn("one"));
      throw new Error("synthetic");
    }),
  ).rejects.toThrow();
  expect(new DeliveryWork(store).status("failed")).toBe("uncertain");
  store.update({ deliveryWork: { lost: { turns: [], routed: false } } });
  expect(work.status("lost")).toBe("uncertain");
});
it("keeps concurrent and merged turn references independent", async () => {
  const { work, store } = setup();
  await Promise.all([
    work.dispatch("first", async () => {
      await Promise.resolve();
      work.state.saveTurn(turn("one"));
      return true;
    }),
    work.dispatch("second", async () => {
      work.state.saveTurn(turn("two"));
      return true;
    }),
  ]);
  await work.dispatch("merged", async () => {
    work.state.updateTurn("one", { sourceIds: ["one", "merged"] });
    return true;
  });
  store.updateTurn("two", { state: "delivered" });
  expect(work.status("first")).toBe("pending");
  expect(work.status("second")).toBe("completed");
  expect(work.status("merged")).toBe("pending");
  store.updateTurn("one", { state: "delivered" });
  expect(work.status("merged")).toBe("completed");
});

it("keeps uncertain work protected but excludes settled failures from activity", async () => {
  const { work, store } = setup();
  await work.dispatch("failed-turn", async () => {
    work.state.saveTurn(turn("failed"));
    return true;
  });
  store.updateTurn("failed", { state: "failed", executionFenced: true });
  expect(work.status("failed-turn")).toBe("failed");
  expect(work.activity()).toEqual({ pending: 0, uncertain: 0 });
  store.updateTurn("failed", { uncertainStage: "delivery" });
  expect(work.activity()).toEqual({ pending: 0, uncertain: 1 });
});
it("reports a classified model failure with its code across a reopen", async () => {
  const { work, store } = setup();
  const fail = (id: string, error: Error) =>
    work.dispatch(id, async () => {
      await work
        .track(async () => {
          work.state.saveTurn(turn(id));
          work.state.updateTurn(id, {
            state: "failed",
            ...(error instanceof ModelTurnError ? { failureCode: error.code } : {}),
          });
          throw error;
        })
        .catch(() => {});
      return true;
    });
  await fail("quota", new ModelTurnError("refused", "model_quota_exceeded"));
  await fail("auth", new ModelTurnError("refused", "model_auth_failed"));
  await fail("unclassified", new Error("turn failed"));
  expect(work.status("quota")).toEqual({ state: "failed", code: "model_quota_exceeded" });
  expect(work.status("auth")).toEqual({ state: "failed", code: "model_auth_failed" });
  expect(work.status("unclassified")).toBe("uncertain");
  const reopened = new DeliveryWork(store);
  expect(reopened.status("quota")).toEqual({ state: "failed", code: "model_quota_exceeded" });
  expect(reopened.activity()).toEqual({ pending: 0, uncertain: 1 });
});
it("settles a refusal answered with a reply as failed with its code", async () => {
  const { work } = setup();
  await work.dispatch("refused", async () => {
    await work.track(async () => {
      work.state.saveTurn(turn("refused"));
      work.state.updateTurn("refused", { state: "delivered", failureCode: "model_auth_failed" });
    });
    return true;
  });
  expect(work.status("refused")).toEqual({ state: "failed", code: "model_auth_failed" });
});
it("keeps a classified failure pending until its other work settles", async () => {
  const { work, store } = setup();
  await work.dispatch("event", async () => {
    work.state.saveTurn(turn("other"));
    await work
      .track(async () => {
        throw new ModelTurnError("refused", "model_unavailable");
      })
      .catch(() => {});
    return true;
  });
  expect(work.status("event")).toBe("pending");
  store.updateTurn("other", { state: "delivered" });
  expect(work.status("event")).toEqual({ state: "failed", code: "model_unavailable" });
});
it("keeps a failed turn's delivery pending while another of its turns still runs", async () => {
  const { work, store } = setup();
  await work.dispatch("event", async () => {
    work.state.saveTurn(turn("failed"));
    work.state.updateTurn("failed", { state: "failed", failureCode: "model_unavailable" });
    work.state.saveTurn(turn("running"));
    return true;
  });
  expect(work.status("event")).toBe("pending");
  store.updateTurn("running", { state: "delivered" });
  expect(work.status("event")).toEqual({ state: "failed", code: "model_unavailable" });
});
it.each([
  ["quota first", ["model_quota_exceeded", undefined]],
  ["unclassified first", [undefined, "model_quota_exceeded"]],
] as const)(
  "keeps a delivery with an unclassified failed turn unknown (%s)",
  async (_order, codes) => {
    const { work } = setup();
    await work.dispatch("event", async () => {
      codes.forEach((code, index) => {
        work.state.saveTurn(turn(`turn-${index}`));
        work.state.updateTurn(`turn-${index}`, {
          state: "failed",
          ...(code ? { failureCode: code } : {}),
        });
      });
      return true;
    });
    expect(work.status("event")).toBe("failed");
  },
);
it("settles a delivery whose route rejected with a classified refusal", async () => {
  const { work } = setup();
  const outcome = await work
    .dispatch("email", () =>
      work
        .track(async () => {
          throw new ModelTurnError("refused", "model_quota_exceeded");
        })
        .then(() => true),
    )
    .catch((error) => error);
  expect(outcome).not.toBe("completed");
  expect(work.status("email")).toEqual({ state: "failed", code: "model_quota_exceeded" });
});
it("does not stamp a captured refusal's code onto an unclassified failed turn", async () => {
  const { work } = setup();
  await work.dispatch("event", async () => {
    await work
      .track(async () => {
        throw new ModelTurnError("refused", "model_quota_exceeded");
      })
      .catch(() => {});
    work.state.saveTurn(turn("unclassified"));
    work.state.updateTurn("unclassified", { state: "failed" });
    return true;
  });
  expect(work.status("event")).toBe("failed");
});
it("settles a route that failed on a captured refusal with its code", async () => {
  const { work } = setup();
  await work
    .dispatch("event", async () => {
      await work
        .track(async () => {
          throw new ModelTurnError("refused", "model_quota_exceeded");
        })
        .catch(() => {});
      return false;
    })
    .catch(() => {});
  expect(work.status("event")).toEqual({ state: "failed", code: "model_quota_exceeded" });
});
it("expires settled classified failures like completions", async () => {
  const { work, store } = setup();
  const records = Object.fromEntries(
    Array.from({ length: 20000 }, (_, i) => [
      String(i),
      {
        turns: [],
        routed: true,
        failureCode: "model_quota_exceeded",
        settledAt: Date.now() - 15 * 86400_000,
      },
    ]),
  );
  store.update({ deliveryWork: records });
  expect(await work.dispatch("new", async () => true)).toBe("completed");
  expect(work.status("0")).toBe("absent");
});
it("retires only expired completed receipts at capacity and retains duplicate protection", async () => {
  const { work, store } = setup();
  const records = Object.fromEntries(
    Array.from({ length: 20000 }, (_, i) => [
      String(i),
      { turns: [], routed: true, completed: true, completedAt: Date.now() - 15 * 86400_000 },
    ]),
  );
  records["1"]!.completedAt = Date.now();
  store.update({ deliveryWork: records });
  expect(await work.dispatch("new", async () => true)).toBe("completed");
  expect(work.status("0")).toBe("absent");
  expect(work.status("1")).toBe("completed");
  const route = async () => {
    throw new Error("Duplicate must not run");
  };
  expect(await work.dispatch("1", route)).toBe("completed");
});

it("quarantines retained uncertainty without discarding duplicate protection or live work", async () => {
  const { work, store } = setup();
  await work.dispatch("event", async () => {
    work.state.saveTurn(turn("one"));
    return true;
  });
  expect(() => work.quarantine("event")).toThrow("active work");
  store.updateTurn("one", { state: "failed", uncertainStage: "delivery" });
  expect(work.activity().uncertain).toBe(1);
  work.quarantine("event");
  expect(work.status("event")).toBe("failed");
  expect(work.activity()).toEqual({ pending: 0, uncertain: 0 });
  expect(
    await work.dispatch("event", async () => {
      throw new Error("Duplicate");
    }),
  ).toBe("failed");
});

it("starts the retention clock for legacy completed receipts even at capacity", async () => {
  const { work, store } = setup();
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  store.update({
    deliveryWork: Object.fromEntries(
      Array.from({ length: 20000 }, (_, i) => [
        String(i),
        { turns: [], routed: true, completed: true },
      ]),
    ),
  });
  await expect(work.dispatch("new", async () => true)).rejects.toThrow("capacity");
  expect(
    (store.read().deliveryWork as Record<string, { completedAt: number }>)["0"]!.completedAt,
  ).toBe(now);
  vi.mocked(Date.now).mockReturnValue(now + 15 * 86400_000);
  expect(await work.dispatch("new", async () => true)).toBe("completed");
});
