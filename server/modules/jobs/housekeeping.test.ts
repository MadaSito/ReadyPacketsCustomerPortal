import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_INTERRUPTED_SUPERSEDED as SHARED_SUPERSEDED } from "../../../shared/jobInterruptions.js";
import { createTestDeps, fakePrincipal } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { testConfig } from "../../config/env.js";
import { createContainer } from "../../container.js";
import type { ClaimedJob, JobResult } from "../../core/types.js";
import { conflict } from "../../core/errors.js";
import { ChainKeyMismatchError } from "../audit/chain.js";
import { EXTERNAL_ENUM_VOCABULARIES } from "../audit/envelope.js";
import { createAuditEmitter } from "../audit/emitter.js";
import { auditEvents } from "../audit/schema.js";
import { createJobsAdmin } from "./admin.js";
import {
  GATED_SCHEDULED_TYPES, isTransientDatabaseError, JOB_INTERRUPTED_SUPERSEDED, NEVER_TRANSIENT_ERRNOS,
  SUPERSEDABLE_REASONS, SUPERSEDABLE_SCHEDULE_NAMES, SUPERSEDABLE_SCHEDULED_TYPES,
} from "./housekeeping.js";
import { type ActiveClaim, createJobQueue, createMailer, engineFor, ensureMaintenanceGate, JobEngine } from "./queue.js";
import { jobAttempts, jobMaintenance, jobRuns, mailOutbox, mailTransportAttempts } from "./schema.js";
import { factoryResetRuns } from "../factoryReset/schema.js";

const server = (code: number, sqlState = "HY000") => Object.assign(new Error("synthetic"), { errno: code, sqlState, code: `ER_${code}` });
const connection = (code: string, errno?: number) => Object.assign(new Error("synthetic"), { code, fatal: true, ...(errno ? { errno } : {}) });

describe("isTransientDatabaseError (R9a, closed classification)", () => {
  it("accepts only the closed transient list, on the mysql2 error or one Drizzle .cause level", () => {
    for (const errno of [1213, 1205, 1317, 3024]) expect(isTransientDatabaseError(server(errno))).toBe(true);
    expect(isTransientDatabaseError(connection("PROTOCOL_CONNECTION_LOST"))).toBe(true);
    expect(isTransientDatabaseError(connection("ECONNRESET"))).toBe(true);
    expect(isTransientDatabaseError(connection("CR_SERVER_GONE_ERROR", 2006))).toBe(true);
    expect(isTransientDatabaseError(connection("CR_SERVER_LOST", 2013))).toBe(true);
    expect(isTransientDatabaseError(new DrizzleQueryError("select 1", [], server(1205)))).toBe(true);
  });

  it("checks the never-list first, never reads message text, and rejects bare or nested codes", () => {
    for (const errno of NEVER_TRANSIENT_ERRNOS) {
      expect(isTransientDatabaseError(server(errno))).toBe(false);
      // N2: a fatal handshake error (for example 1045) is never accepted through the connection rule.
      expect(isTransientDatabaseError(Object.assign(connection("ECONNRESET", errno)))).toBe(false);
    }
    expect([...NEVER_TRANSIENT_ERRNOS].sort()).toEqual([1044, 1045, 1054, 1062, 1142, 1143, 1146, 1290, 1451, 1452, 1836, 3819].sort());
    expect(isTransientDatabaseError(Object.assign(new Error("synthetic"), { code: "ECONNRESET" }))).toBe(false);
    expect(isTransientDatabaseError(Object.assign(new Error("synthetic"), { errno: 1213 }))).toBe(false);
    expect(isTransientDatabaseError(new Error("Deadlock found when trying to get lock; ER_LOCK_DEADLOCK"))).toBe(false);
    expect(isTransientDatabaseError(new DrizzleQueryError("select 1", [], new DrizzleQueryError("select 1", [], server(1213))))).toBe(false);
    expect(isTransientDatabaseError(Object.assign(new Error("synthetic"), { cause: server(1213) }))).toBe(false);
    expect(isTransientDatabaseError(new ChainKeyMismatchError())).toBe(false);
    expect(isTransientDatabaseError(null)).toBe(false);
    expect(isTransientDatabaseError("ER_LOCK_DEADLOCK")).toBe(false);
    expect(SHARED_SUPERSEDED).toBe(JOB_INTERRUPTED_SUPERSEDED);
  });
});

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb({ schema: { factoryResetRuns, jobRuns, jobAttempts, jobMaintenance, auditEvents, mailOutbox, mailTransportAttempts } });
});
afterAll(async () => t?.cleanup());
beforeEach(async () => {
  for (const table of [jobAttempts, jobRuns, jobMaintenance, auditEvents]) await t.db.delete(table);
});

type Mode =
  | { kind: "result"; result: JobResult }
  | { kind: "throw"; error: unknown }
  | { kind: "stop" } | { kind: "lease" } | { kind: "leaseInterrupted" } | { kind: "settlement" };

async function fixture(everyMs = 10_000, type = "audit.chain.seal", name = "audit.chain.seal") {
  const h = createTestDeps({ db: t.db });
  const audit = createAuditEmitter(h.deps);
  const core = { ...h.deps, audit };
  const jobs = createJobQueue(core);
  const engine = engineFor(jobs)!;
  const admin = createJobsAdmin({ ...core, jobs, mailer: createMailer({ ...core, jobs }) });
  await ensureMaintenanceGate(core);
  const operator = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
  const assertCurrent = vi.fn(async () => ({ pendingSteps: [], role: operator.role, stepUpAt: h.clock.now(), mfaVerifiedAt: h.clock.now() }));
  h.services.identity = { sessions: { assertCurrent } } as unknown as typeof h.services.identity;
  let next: (job: ClaimedJob) => Promise<JobResult> = async () => ({ outcome: "completed" });
  jobs.register(type, (job) => next(job));
  jobs.registerSchedule({ name, type, everyMs });
  async function slot(mode: Mode): Promise<string> {
    await engine.scheduleTick();
    const claim = (await engine.claim())!;
    expect(claim).not.toBeNull();
    if (mode.kind === "result") {
      next = async () => mode.result;
      await engine.execute(claim);
    } else if (mode.kind === "throw") {
      next = async () => { throw mode.error; };
      await engine.execute(claim);
    } else if (mode.kind === "stop") {
      await engine.interrupt(claim);
    } else if (mode.kind === "leaseInterrupted") {
      await engine.interrupt(claim, "JOB_LEASE_INTERRUPTED");
    } else if (mode.kind === "settlement") {
      await engine.interrupt(claim, "JOB_SETTLEMENT_INTERRUPTED");
    } else {
      await t.db.update(jobRuns).set({ leaseUntil: sql`UTC_TIMESTAMP(3) - INTERVAL 1 SECOND` }).where(eq(jobRuns.publicId, claim.job.jobId));
      expect(await engine.reap()).toBe(1);
    }
    h.clock.advance(everyMs);
    return claim.job.jobId;
  }
  const row = async (publicId: string) => (await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, publicId)))[0]!;
  const events = async (eventName?: string) => (await t.db.select().from(auditEvents)
    .where(eventName ? eq(auditEvents.eventName, eventName) : undefined)).sort((a, b) => a.id - b.id);
  /** Runs one slot with a handler that also sees its own claim (to abort or heartbeat mid-run). */
  async function run(handler: (job: ClaimedJob, claim: ActiveClaim) => Promise<JobResult>): Promise<string> {
    await engine.scheduleTick();
    const claim = (await engine.claim())!;
    next = (job) => handler(job, claim);
    await engine.execute(claim);
    h.clock.advance(everyMs);
    return claim.job.jobId;
  }
  return { h, jobs, engine, admin, operator, slot, run, row, events, setNext: (fn: (job: ClaimedJob) => Promise<JobResult>) => { next = fn; } };
}

const completed: Mode = { kind: "result", result: { outcome: "completed" } };
const failed: Mode = { kind: "result", result: { outcome: "failed", reasonCode: "SYNTHETIC_FAILED", retryable: false } };
const deadlock: Mode = { kind: "throw", error: server(1213, "40001") };

describe("Superseded settlement (R9, R10, R14)", () => {
  it("supersedes a listed slot attempt for each of the five reasons without requeue", async () => {
    const f = await fixture();
    const modes: [Mode, string][] = [
      [{ kind: "stop" }, "JOB_WORKER_STOPPED"],
      [{ kind: "lease" }, "JOB_LEASE_EXPIRED"],
      [{ kind: "leaseInterrupted" }, "JOB_LEASE_INTERRUPTED"],
      [{ kind: "settlement" }, "JOB_SETTLEMENT_INTERRUPTED"],
      [deadlock, "JOB_HANDLER_INTERRUPTED"],
    ];
    for (const [mode, reason] of modes) {
      const id = await f.slot(mode);
      expect(await f.row(id)).toMatchObject({
        state: "failed", reasonCode: JOB_INTERRUPTED_SUPERSEDED, allowRetry: false, payloadEnc: null, interruptionPending: false,
      });
      const [attempt] = await t.db.select().from(jobAttempts).where(eq(jobAttempts.jobId, (await f.row(id)).id));
      expect(attempt).toMatchObject({ state: "interrupted", reasonCode: reason });
      await f.slot(completed);
    }
    expect(await t.db.select().from(jobRuns).where(eq(jobRuns.state, "queued"))).toHaveLength(0);
    const superseded = await f.events("job.interrupted.superseded");
    expect(superseded.map((event) => event.attributes.original_reason)).toEqual(modes.map(([, reason]) => reason));
    expect(superseded[0]).toMatchObject({
      outcome: "failed", severityText: "WARN", reasonCode: JOB_INTERRUPTED_SUPERSEDED, actorRole: "system",
      attributes: { job_type: "audit.chain.seal", schedule_key: "audit.chain.seal", slot_epoch_s: expect.any(Number), attempt: 1 },
    });
    expect(await f.events("job.unknown")).toHaveLength(0);
    expect(SUPERSEDABLE_REASONS.size).toBe(5);
  });

  it("supersedes every listed transient code, including a Drizzle-wrapped lock wait timeout", async () => {
    const f = await fixture();
    const errors = [
      new DrizzleQueryError("select 1", [], server(1205)), server(2006), server(1317), server(3024),
      connection("CR_SERVER_GONE_ERROR", 2006), connection("CR_SERVER_LOST", 2013), connection("PROTOCOL_CONNECTION_LOST"), connection("ECONNRESET"),
    ];
    for (const error of errors) {
      const id = await f.slot({ kind: "throw", error });
      const state = (await f.row(id)).state;
      // A server-shaped 2006 has no fatal flag: it is not a connection error, so it stays unknown.
      if (error === errors[1]) expect(state).toBe("unknown");
      else expect(state).toBe("failed");
    }
  });

  it("keeps every other throw unknown, still blocking End maintenance and the gate (M1 ii)", async () => {
    const f = await fixture();
    const kept = [
      new ChainKeyMismatchError(), ...[...NEVER_TRANSIENT_ERRNOS].map((errno) => server(errno)), connection("ER_ACCESS_DENIED_ERROR", 1045),
      Object.assign(new Error("synthetic"), { code: "ECONNRESET" }), new Error("Deadlock found when trying to get lock"),
      new DrizzleQueryError("select 1", [], new DrizzleQueryError("select 1", [], server(1213))),
    ];
    for (const error of kept) {
      const id = await f.slot({ kind: "throw", error });
      expect(await f.row(id)).toMatchObject({ state: "unknown", reasonCode: "JOB_HANDLER_INTERRUPTED", reconciledAt: null });
    }
    const [gate] = await t.db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(jobRuns)
      .where(and(eq(jobRuns.state, "unknown"), sql`${jobRuns.reconciledAt} is null`));
    expect(gate!.n).toBe(kept.length);
    expect(await f.events("job.unknown")).toHaveLength(kept.length);
    expect(await f.events("job.interrupted.superseded")).toHaveLength(0);
    await f.admin.setMaintenance(f.operator, { active: true, expectedActive: false });
    await expect(f.admin.setMaintenance(f.operator, { active: false, expectedActive: true })).rejects.toMatchObject({ reasonCode: "JOB_DRAIN_UNPROVED" });
  });

  it("does not supersede ad-hoc, gated, mismatched or handler-returned unknown attempts", async () => {
    const f = await fixture();
    // Ad-hoc enqueue of a listed type: no schedule slot.
    const adhoc = await f.jobs.enqueue("audit.chain.seal", null);
    const claim = (await f.engine.claim())!;
    await f.engine.interrupt(claim);
    expect(await f.row(adhoc.jobId)).toMatchObject({ state: "unknown", reasonCode: "JOB_WORKER_STOPPED" });
    // A handler-returned unknown is never superseded.
    const returned = await f.slot({ kind: "result", result: { outcome: "unknown", reasonCode: "SYNTHETIC_UNKNOWN" } });
    expect(await f.row(returned)).toMatchObject({ state: "unknown", reasonCode: "SYNTHETIC_UNKNOWN" });

    const gated = await fixture(86_400_000, "backup.create", "backup.scheduled.daily");
    const id = await gated.slot({ kind: "stop" });
    expect(await gated.row(id)).toMatchObject({ state: "unknown" });

    // A slot row whose schedule name is registered for a different type.
    const h = createTestDeps({ db: t.db });
    const jobs = createJobQueue({ ...h.deps, audit: createAuditEmitter(h.deps) });
    const engine = engineFor(jobs)!;
    jobs.register("protection.cleanup", async () => ({ outcome: "completed" }));
    jobs.registerSchedule({ name: "audit.chain.seal.other", type: "protection.cleanup", everyMs: 10_000 });
    await engine.scheduleTick();
    await t.db.update(jobRuns).set({ scheduleName: "unregistered.schedule" }).where(eq(jobRuns.type, "protection.cleanup"));
    const mismatched = (await engine.claim())!;
    await engine.interrupt(mismatched);
    expect(await f.row(mismatched.job.jobId)).toMatchObject({ state: "unknown" });
  });

  it("never supersedes a mail job, even on a schedule slot with a transient error or a worker stop", async () => {
    const f = await fixture(10_000, "jobs.mail.deliver", "test.mail.slot");
    const stopped = await f.slot({ kind: "stop" });
    const thrown = await f.slot(deadlock);
    expect(await f.row(stopped)).toMatchObject({ state: "unknown", reasonCode: "JOB_WORKER_STOPPED" });
    expect(await f.row(thrown)).toMatchObject({ state: "unknown", reasonCode: "JOB_HANDLER_INTERRUPTED" });
    expect(await f.events("job.interrupted.superseded")).toHaveLength(0);
  });

  it("never supersedes an inheritedUnknown: a later failed attempt after an interruption stays unknown", async () => {
    const f = await fixture();
    await f.engine.scheduleTick();
    const claim = (await f.engine.claim())!;
    await t.db.update(jobRuns).set({ interruptionPending: true }).where(eq(jobRuns.publicId, claim.job.jobId));
    f.setNext(async () => ({ outcome: "failed", reasonCode: "SYNTHETIC_FAILED", retryable: false }));
    await f.engine.execute(claim);
    expect(await f.row(claim.job.jobId)).toMatchObject({ state: "unknown", reasonCode: "JOB_PRIOR_ATTEMPT_UNKNOWN" });
    expect(await f.events("job.interrupted.superseded")).toHaveLength(0);
    expect(await f.events("job.unknown")).toHaveLength(1);
  });

  it("lets End maintenance succeed after a superseded attempt", async () => {
    const f = await fixture();
    await f.slot({ kind: "stop" });
    await f.admin.setMaintenance(f.operator, { active: true, expectedActive: false });
    expect(await f.admin.workerMaintenance(f.operator)).toMatchObject({ state: "queue_drained", unresolved: 0 });
    await f.admin.setMaintenance(f.operator, { active: false, expectedActive: true });
  });

  it("bounds the event volume: one event per streak, then one count per 60-minute window (R10)", async () => {
    const f = await fixture(20 * 60_000);
    for (let i = 0; i < 5; i += 1) await f.slot({ kind: "stop" });
    expect(await f.events("job.interrupted.superseded")).toHaveLength(1);
    const ongoing = await f.events("job.interrupted.superseded.ongoing");
    expect(ongoing).toHaveLength(1);
    expect(ongoing[0]).toMatchObject({ severityText: "WARN", attributes: { superseded_count: 4, schedule_key: "audit.chain.seal" } });
    // A completed slot ends the streak; the next superseded attempt starts a new one.
    await f.slot(completed);
    await f.slot({ kind: "stop" });
    expect(await f.events("job.interrupted.superseded")).toHaveLength(2);
  });
});

describe("Engine-abort sentinel (limit (a), reviewer conditions 1-6)", () => {
  /** A heartbeat whose transaction fails while the lease is still live (queue.ts heartbeat catch). */
  async function failedHeartbeat(f: Awaited<ReturnType<typeof fixture>>, claim: ActiveClaim): Promise<void> {
    const spy = vi.spyOn(t.db, "transaction").mockRejectedValueOnce(server(2013));
    try { await f.engine.heartbeat(claim); } finally { spy.mockRestore(); }
    expect(claim.controller.signal.aborted).toBe(true);
  }
  const attemptReason = async (publicId: string) => {
    const run = (await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, publicId)))[0]!;
    return (await t.db.select().from(jobAttempts).where(eq(jobAttempts.jobId, run.id)))[0]!.reasonCode;
  };

  it("supersedes the engine's own pre-handler check after a lease-live heartbeat failure", async () => {
    const f = await fixture();
    await f.engine.scheduleTick();
    const claim = (await f.engine.claim())!;
    await failedHeartbeat(f, claim);
    await f.engine.execute(claim);
    expect(await f.row(claim.job.jobId)).toMatchObject({ state: "failed", reasonCode: JOB_INTERRUPTED_SUPERSEDED });
    // Condition 4: the attempt keeps JOB_HANDLER_INTERRUPTED; original_reason is the engine's abort reason.
    expect(await attemptReason(claim.job.jobId)).toBe("JOB_HANDLER_INTERRUPTED");
    expect(await f.events("job.interrupted.superseded")).toMatchObject([{ attributes: { original_reason: "JOB_LEASE_INTERRUPTED" } }]);
  });

  it("supersedes a mid-run check inside the handler's transaction, rethrown by identity (the remote sweep pattern)", async () => {
    const f = await fixture(10_000, "backup.remote_copy.sweep", "backup.scheduled.remote_sweep");
    const id = await f.run(async (job, claim) => {
      await failedHeartbeat(f, claim);
      try {
        await t.db.transaction(async (tx) => { await job.assertStillOwned(tx); });
      } catch (error) {
        if (error instanceof Error && (error as { reasonCode?: string }).reasonCode === "JOB_LEASE_LOST") throw error;
      }
      return { outcome: "completed" };
    });
    expect(await f.row(id)).toMatchObject({ state: "failed", reasonCode: JOB_INTERRUPTED_SUPERSEDED });
  });

  it("supersedes a throw in the worker-stop abort window with JOB_WORKER_STOPPED", async () => {
    const f = await fixture();
    const id = await f.run(async (job, claim) => {
      f.engine.abortForStop(claim);
      await job.assertStillOwned();
      return { outcome: "completed" };
    });
    expect(await f.row(id)).toMatchObject({ state: "failed", reasonCode: JOB_INTERRUPTED_SUPERSEDED });
    expect(await f.events("job.interrupted.superseded")).toMatchObject([{ attributes: { original_reason: "JOB_WORKER_STOPPED" } }]);
  });

  it("keeps every non-qualifying throw after an abort unknown", async () => {
    const f = await fixture();
    let foreign: unknown;
    const cases: ((job: ClaimedJob, claim: ActiveClaim) => Promise<JobResult>)[] = [
      // ChainKeyMismatchError after an engine abort.
      async (_job, claim) => { f.engine.abortForStop(claim); throw new ChainKeyMismatchError(); },
      // A JOB_LEASE_LOST the handler built itself.
      async (_job, claim) => { f.engine.abortForStop(claim); throw conflict("JOB_LEASE_LOST", "synthetic"); },
      // The recorded sentinel, wrapped (no unwrapping).
      async (job, claim) => {
        f.engine.abortForStop(claim);
        try { await job.assertStillOwned(); } catch (error) { throw new Error("wrapped", { cause: error }); }
        return { outcome: "completed" };
      },
      // A reason-less abort (as at the other abort sites): the sentinel is recorded, but the reason is not EngineAbort.
      async (job, claim) => { claim.controller.abort(); await job.assertStillOwned(); return { outcome: "completed" }; },
      // (6a) A handler that throws signal.reason: an EngineAbort, not the recorded error.
      async (job, claim) => { f.engine.abortForStop(claim); throw job.signal.reason; },
      // (6b, step 1) Capture a sentinel recorded on claim A, which itself qualifies (this row is superseded).
      async (job, claim) => {
        f.engine.abortForStop(claim);
        try { await job.assertStillOwned(); } catch (error) { foreign = error; throw error; }
        return { outcome: "completed" };
      },
      // (6b, step 2) Claim A's sentinel thrown under claim B, which the engine did abort.
      async (_job, claim) => { f.engine.abortForStop(claim); throw foreign; },
    ];
    const states: string[] = [];
    for (const handler of cases) states.push((await f.row(await f.run(handler))).state);
    expect(states).toEqual(["unknown", "unknown", "unknown", "unknown", "unknown", "failed", "unknown"]);
  });

  it("does not change non-listed types: an ad-hoc listed row and a gated slot stay unknown", async () => {
    const gated = await fixture(86_400_000, "backup.create", "backup.scheduled.daily");
    const id = await gated.run(async (job, claim) => { gated.engine.abortForStop(claim); await job.assertStillOwned(); return { outcome: "completed" }; });
    expect(await gated.row(id)).toMatchObject({ state: "unknown", reasonCode: "JOB_HANDLER_INTERRUPTED" });
    const f = await fixture();
    const adhoc = await f.jobs.enqueue("audit.chain.seal", null);
    const claim = (await f.engine.claim())!;
    expect(claim.job.jobId).toBe(adhoc.jobId);
    f.setNext(async (job) => { f.engine.abortForStop(claim); await job.assertStillOwned(); return { outcome: "completed" }; });
    await f.engine.execute(claim);
    expect(await f.row(adhoc.jobId)).toMatchObject({ state: "unknown", reasonCode: "JOB_HANDLER_INTERRUPTED" });
  });
});

describe("Schedule attention (R12, N1, N3)", () => {
  it("raises one ERROR event after 3 superseded slots, lists the schedule, and clears on completion", async () => {
    const f = await fixture();
    await f.slot(deadlock);
    await f.slot(deadlock);
    expect(await f.events("job.schedule.not_completing")).toHaveLength(0);
    expect((await f.admin.scheduleAttention(f.operator)).items).toEqual([]);
    const first = (await t.db.select().from(jobRuns).orderBy(jobRuns.scheduleSlot))[0]!;
    const third = await f.slot(deadlock);
    const raised = await f.events("job.schedule.not_completing");
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({
      severityText: "ERROR", outcome: "failed", reasonCode: "JOB_SCHEDULE_NOT_COMPLETING", jobId: first.publicId,
      attributes: { job_type: "audit.chain.seal", schedule_key: "audit.chain.seal", streak_length: 3, slot_epoch_s: expect.any(Number) },
    });
    expect((await f.admin.scheduleAttention(f.operator)).items).toEqual([{
      scheduleName: "audit.chain.seal", jobType: "audit.chain.seal", streakLength: 3, since: first.scheduleSlot,
      lastReasonCode: JOB_INTERRUPTED_SUPERSEDED, latestJobPublicId: third,
    }]);
    await f.slot(deadlock);
    expect(await f.events("job.schedule.not_completing")).toHaveLength(1);
    const done = await f.slot(completed);
    expect(await f.events("job.schedule.recovered")).toMatchObject([{
      severityText: "INFO", outcome: "completed", reasonCode: "JOB_SCHEDULE_RECOVERED", jobId: done, attributes: { streak_length: 4 },
    }]);
    expect((await f.admin.scheduleAttention(f.operator)).items).toEqual([]);
  });

  it("counts superseded, failed and unknown slots alike, and repeated lock wait timeouts", async () => {
    const f = await fixture();
    await f.slot(deadlock);
    await f.slot(failed);
    await f.slot({ kind: "throw", error: new ChainKeyMismatchError() });
    expect(await f.events("job.schedule.not_completing")).toHaveLength(1);
    await f.slot(completed);
    for (let i = 0; i < 3; i += 1) await f.slot({ kind: "throw", error: server(1205) });
    expect(await f.events("job.schedule.not_completing")).toHaveLength(2);
  });

  it("raises nothing for 2 non-completed slots followed by a completion, and treats canceled as neutral", async () => {
    const f = await fixture();
    await f.slot(deadlock);
    await f.slot(failed);
    await f.slot(completed);
    expect(await f.events("job.schedule.not_completing")).toHaveLength(0);
    expect(await f.events("job.schedule.recovered")).toHaveLength(0);
    await f.slot(deadlock);
    await f.slot({ kind: "result", result: { outcome: "canceled", reasonCode: "MAINTENANCE_DRAINING" } });
    await f.slot(deadlock);
    expect(await f.events("job.schedule.not_completing")).toHaveLength(0);
    await f.slot(deadlock);
    expect(await f.events("job.schedule.not_completing")).toMatchObject([{ attributes: { streak_length: 3 } }]);
  });

  it("does not miss the event when two slots settle concurrently (N1)", async () => {
    const f = await fixture();
    await f.slot(deadlock);
    await f.engine.scheduleTick();
    f.h.clock.advance(10_000);
    await f.engine.scheduleTick();
    const a = (await f.engine.claim())!;
    const b = (await f.engine.claim())!;
    await Promise.all([f.engine.interrupt(a), f.engine.interrupt(b)]);
    expect(await f.events("job.schedule.not_completing")).toHaveLength(1);
  });
});

describe("Registration drift guard (R13)", () => {
  it("logs one boot error, and does not throw, when a listed type is registered retry-safe", () => {
    const h = createTestDeps({ db: t.db });
    const error = vi.spyOn(h.deps.logger, "error");
    const jobs = createJobQueue(h.deps);
    jobs.register("protection.cleanup", async () => ({ outcome: "completed" }));
    expect(error).not.toHaveBeenCalled();
    jobs.register("audit.chain.seal", async () => ({ outcome: "completed" }), { retrySafe: true });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![1]).toMatchObject({ jobType: "audit.chain.seal" });
    error.mockRestore();
  });

  it("matches the real container's registrations and keeps every scheduled unsafe type decided", () => {
    const handlers = new Map<string, boolean>();
    const schedules: { name: string; type: string; file: string }[] = [];
    const register = vi.spyOn(JobEngine.prototype, "register");
    const registerSchedule = vi.spyOn(JobEngine.prototype, "registerSchedule");
    register.mockImplementation(function (this: JobEngine, type: string, _handler: unknown, options?: { retrySafe?: boolean }) {
      handlers.set(type, options?.retrySafe === true);
    } as JobEngine["register"]);
    registerSchedule.mockImplementation(function (this: JobEngine, schedule: { name: string; type: string }) {
      const caller = (new Error().stack ?? "").split("\n").map((line) => /([^\s(]+\.ts):\d+:\d+\)?\s*$/.exec(line)?.[1])
        .filter((file): file is string => !!file && !file.endsWith("housekeeping.test.ts"))[0] ?? "";
      schedules.push({ name: schedule.name, type: schedule.type, file: relative(process.cwd(), caller.replace(/^file:\/\//, "")) });
    } as JobEngine["registerSchedule"]);
    try {
      createContainer(testConfig({ databaseUrl: t.url }), { db: t.db });
    } finally {
      register.mockRestore();
      registerSchedule.mockRestore();
    }
    const scheduledTypes = new Set(schedules.map(({ type }) => type));
    for (const type of SUPERSEDABLE_SCHEDULED_TYPES) {
      expect(scheduledTypes.has(type), type).toBe(true);
      expect(handlers.get(type), type).toBe(false);
      expect(GATED_SCHEDULED_TYPES.has(type), type).toBe(false);
    }
    for (const [type, retrySafe] of handlers) {
      if (scheduledTypes.has(type) && !retrySafe) {
        expect(SUPERSEDABLE_SCHEDULED_TYPES.has(type) || GATED_SCHEDULED_TYPES.has(type), `undecided scheduled type ${type}`).toBe(true);
      }
    }
    expect(new Set(schedules.filter(({ type }) => SUPERSEDABLE_SCHEDULED_TYPES.has(type)).map(({ name }) => name)))
      .toEqual(SUPERSEDABLE_SCHEDULE_NAMES);
    // R10a/R13: the SIEM closed vocabularies (audit/envelope.ts) equal the jobs allow-lists exactly.
    expect(EXTERNAL_ENUM_VOCABULARIES.job_type).toEqual(SUPERSEDABLE_SCHEDULED_TYPES);
    expect(EXTERNAL_ENUM_VOCABULARIES.schedule_key).toEqual(SUPERSEDABLE_SCHEDULE_NAMES);
    expect(EXTERNAL_ENUM_VOCABULARIES.original_reason).toEqual(SUPERSEDABLE_REASONS);
    for (const type of ["backup.create", "backup.verify", "backup.retention.prune", "files.retention"]) {
      expect(SUPERSEDABLE_SCHEDULED_TYPES.has(type)).toBe(false);
      expect(GATED_SCHEDULED_TYPES.has(type)).toBe(true);
    }

    // Source scan: every registerSchedule call site must have registered at runtime, or be explicitly conditional.
    const CONDITIONAL_SCHEDULE_SITES: ReadonlyMap<string, string> = new Map([]);
    const sites = sourceFiles().filter((file) => /\.registerSchedule\(/.test(readFileSync(file, "utf8")))
      .map((file) => relative(process.cwd(), file));
    const runtimeFiles = new Set(schedules.map(({ file }) => file));
    for (const site of sites) {
      expect(runtimeFiles.has(site) || CONDITIONAL_SCHEDULE_SITES.has(site), `schedule site not seen at runtime: ${site}`).toBe(true);
    }
  });

  it("allows only the classified writers of job_runs state (challenge 2)", () => {
    const writers: string[] = [];
    for (const file of sourceFiles()) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/update\(jobRuns\)\.set\(\{([^}]*)\}/g)) {
        const state = /(?:^|[\s,{])state(?:\s*:\s*("[a-z_]+"|[A-Za-z_.]+))?\s*[,}]?/.exec(match[1]!);
        writers.push(`${relative(process.cwd(), file)}:${state ? (state[1] ?? "state") : "-"}`);
      }
    }
    expect(writers.sort()).toEqual([
      "server/modules/jobs/admin.ts:\"queued\"",
      "server/modules/jobs/admin.ts:-",
      "server/modules/jobs/admin.ts:state",
      "server/modules/jobs/queue.ts:\"running\"",
      "server/modules/jobs/queue.ts:-",
      "server/modules/jobs/queue.ts:state",
    ].sort());
    // The only computed state writers are #settle (W1-W3) and cancelQueued (W4).
    expect(readFileSync("server/modules/jobs/queue.ts", "utf8")).toMatch(/const state = queued \? "queued" : superseded \? "failed" : outcome === "interrupted" \|\| inheritedUnknown \? "unknown" : outcome;/);
    expect(readFileSync("server/modules/jobs/admin.ts", "utf8")).toMatch(/const state = uncertain \? "unknown" : "canceled";/);
  });
});

function sourceFiles(dir = "server"): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.endsWith(".d.ts")) out.push(path);
  }
  return out;
}
