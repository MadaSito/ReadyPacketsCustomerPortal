/**
 * Increment 25 (B6.1, B10.1, L-D, L-F): the gate is a pure time comparison over the run row, and its SQL twin for
 * shell and backup readers says the same. Real MySQL (isolated test database). SYNTHETIC data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { DEADLOCK_ATTEMPTS, HELD_SQL, HELD_SQL_DB_CLOCK, heldRun, isDeadlock, isHeld, retryOnDeadlock, rowHoldsGate } from "./gate.js";
import { MANIFEST_VERSION } from "./manifest.js";
import { factoryResetRuns, type FactoryResetRunState } from "./schema.js";

const T0 = new Date("2026-12-22T10:00:00.000Z");
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

let t: TestDb;

async function insertRun(state: FactoryResetRunState, activeSlot: number | null, startDeadline: Date) {
  await t.db.insert(factoryResetRuns).values({
    publicId: ulid(), state, optionsJson: JSON.stringify({ staff: false, backups: false, configuration: false }),
    fingerprint: "0".repeat(64), previewTokenHash: ulid().padEnd(64, "0"), actorUserId: 1, actorSessionId: ulid(),
    acknowledgementsJson: "[]", confirmedAt: T0, windowEndsAt: min(10), startDeadline, countsJson: "{}",
    notRemovedJson: "{}", evidenceState: "pending", evidenceJson: "{}", manifestVersion: MANIFEST_VERSION, activeSlot,
  });
}

async function heldBySql(now: Date): Promise<boolean> {
  const [rows] = await t.pool.query(HELD_SQL, [now]);
  return Number((rows as { held: number }[])[0]!.held) > 0;
}

beforeAll(async () => {
  t = await createTestDb({ schema: { factoryResetRuns } });
}, 120_000);
afterAll(async () => { await t?.cleanup(); });
beforeEach(async () => { await t.pool.query("DELETE FROM `factory_reset_runs`"); });

describe("factory reset gate", () => {
  it("is not held with no run", async () => {
    expect(await isHeld(t.db, T0)).toBe(false);
    expect(await heldBySql(T0)).toBe(false);
  });

  it("holds a scheduled run until its start deadline, then releases it by time alone (L-D)", async () => {
    // Confirm writes start_deadline = confirmed_at + 60 min while evidence is pending (L-F): never NULL.
    await insertRun("scheduled", 1, min(60));
    expect(await isHeld(t.db, min(0))).toBe(true);
    expect(await isHeld(t.db, min(59))).toBe(true);
    expect(await isHeld(t.db, min(60))).toBe(false);
    expect(await isHeld(t.db, min(61))).toBe(false);
    expect(await heldBySql(min(59))).toBe(true);
    expect(await heldBySql(min(61))).toBe(false);
    // Nobody read the run in between: the row is still `scheduled` with its slot, yet the gate is open.
    const [row] = await t.db.select().from(factoryResetRuns);
    expect(row).toMatchObject({ state: "scheduled", activeSlot: 1 });
  });

  it("holds a started run regardless of time", async () => {
    for (const state of ["running", "paused", "failed"] as const) {
      await t.pool.query("DELETE FROM `factory_reset_runs`");
      await insertRun(state, 1, min(60));
      expect(await isHeld(t.db, min(24 * 60)), state).toBe(true);
      expect(await heldBySql(min(24 * 60)), state).toBe(true);
      expect((await heldRun(t.db, min(24 * 60)))?.state).toBe(state);
    }
  });

  it("does not hold a run whose slot is released", async () => {
    for (const state of ["cancelled", "expired", "completed", "abandoned", "failed"] as const) {
      await insertRun(state, null, min(60));
    }
    expect(await isHeld(t.db, min(1))).toBe(false);
    expect(await heldBySql(min(1))).toBe(false);
  });

  it("allows only one open run (unique active slot)", async () => {
    await insertRun("scheduled", 1, min(60));
    await expect(insertRun("scheduled", 1, min(60))).rejects.toThrow();
  });

  it("agrees with the pure row rule", () => {
    expect(rowHoldsGate({ state: "scheduled", activeSlot: 1, startDeadline: min(60) }, min(59))).toBe(true);
    expect(rowHoldsGate({ state: "scheduled", activeSlot: 1, startDeadline: min(60) }, min(60))).toBe(false);
    expect(rowHoldsGate({ state: "running", activeSlot: 1, startDeadline: min(60) }, min(600))).toBe(true);
    expect(rowHoldsGate({ state: "running", activeSlot: null, startDeadline: min(60) }, min(1))).toBe(false);
  });

  it("exposes a database-clock twin for deploy/upgrade.sh", async () => {
    await insertRun("running", 1, min(60));
    const [rows] = await t.pool.query(HELD_SQL_DB_CLOCK);
    expect(Number((rows as { held: number }[])[0]!.held)).toBe(1);
  });
});

describe("N-25n: retryOnDeadlock", () => {
  const deadlock = () => Object.assign(new Error("synthetic deadlock"), { code: "ER_LOCK_DEADLOCK", errno: 1213 });
  it("recognises the driver's deadlock on the error or its cause, and nothing else", () => {
    expect(isDeadlock(deadlock())).toBe(true);
    expect(isDeadlock(new Error("wrapped", { cause: { errno: 1213 } }))).toBe(true);
    expect(isDeadlock(Object.assign(new Error("lock wait"), { errno: 1205 }))).toBe(false);
    expect(isDeadlock(null)).toBe(false);
  });
  it("retries the whole transaction and returns its result", async () => {
    let calls = 0;
    await expect(retryOnDeadlock(async () => { calls += 1; if (calls < DEADLOCK_ATTEMPTS) throw deadlock(); return "ok"; }, "RESET_BUSY")).resolves.toBe("ok");
    expect(calls).toBe(DEADLOCK_ATTEMPTS);
  });
  it("is bounded: after the last attempt a retryable CONFLICT, never the raw driver error", async () => {
    let calls = 0;
    await expect(retryOnDeadlock(async () => { calls += 1; throw deadlock(); }, "RESET_BUSY"))
      .rejects.toMatchObject({ code: "CONFLICT", reasonCode: "RESET_BUSY", details: { retryable: true } });
    expect(calls).toBe(DEADLOCK_ATTEMPTS);
  });
  it("passes any other error through on the first attempt", async () => {
    let calls = 0;
    await expect(retryOnDeadlock(async () => { calls += 1; throw new Error("other"); }, "RESET_BUSY")).rejects.toThrow("other");
    expect(calls).toBe(1);
  });
});
