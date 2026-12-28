import { createHash, randomInt } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, ne, sql } from "drizzle-orm";
import type { AppConfig } from "../../config/env.js";
import { conflict, validation } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { getRequestContext, newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type {
  AuditEmitter, AuditOutcome, ClaimedJob, Clock, Db, DbOrTx, EnqueueOptions, FieldCrypto,
  JobHandlerOptions, JobQueue, JobResult, Logger, SettingsStore, Tx,
} from "../../core/types.js";
import { auditEvents } from "../audit/schema.js";
import {
  ATTENTION_STREAK, HANDLER_INTERRUPTED, isTransientDatabaseError, JOB_INTERRUPTED_SUPERSEDED, JOB_SCHEDULE_NOT_COMPLETING,
  JOB_SCHEDULE_RECOVERED, STREAK_LENGTH_CAP, SUPERSEDABLE_REASONS, SUPERSEDABLE_SCHEDULED_TYPES, SUPERSEDED_COUNT_CAP,
  SUPERSEDED_SUMMARY_WINDOW_MS,
} from "./housekeeping.js";
import { jobAttempts, jobMaintenance, jobRuns, mailAttempts, mailOutbox, mailTransportAttempts } from "./schema.js";
import { EMAIL_CODE_DELIVERY_JOB } from "./mailPorts.js";

export { createMailer } from "./mail.js";

export interface QueueDeps {
  config: AppConfig;
  db: Db;
  clock: Clock;
  logger: Logger;
  audit: AuditEmitter;
  crypto: FieldCrypto;
  settings: SettingsStore;
}

type JobRow = typeof jobRuns.$inferSelect;
type Handler = {
  run: (job: ClaimedJob<unknown>) => Promise<JobResult>;
  retrySafe: boolean;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
};
type Schedule = Parameters<JobQueue["registerSchedule"]>[0];
type Slot = { name: string; start: Date };
/** A settled slot row of a listed schedule whose streak must be re-evaluated after commit (R12). */
type StreakCheck = { id: number; publicId: string; type: string; scheduleName: string; scheduleSlot: Date; state: "completed" | "failed" | "unknown" };
const SETTLED_SLOT_STATES = ["completed", "failed", "unknown"] as const;
const NOT_COMPLETED_STATES = ["failed", "unknown"] as const;
const slotSeconds = (slot: Date) => Math.floor(slot.getTime() / 1000);
export type ActiveClaim = { job: ClaimedJob; controller: AbortController; startedAtMs: number };

export const JOB_TYPE = /^[a-z][a-z0-9_]*(?:[.-][a-z0-9_]+)*$/;
const CORRELATION = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_REASON = /^[A-Z][A-Z0-9_]{0,63}$/;
const LEASE_MS = 30_000;
const dbNow = sql`UTC_TIMESTAMP(3)`;
const newLease = sql`TIMESTAMPADD(MICROSECOND, ${LEASE_MS * 1000}, ${dbNow})`;
export const MAINTENANCE_ID = 1;

export const keyHash = (value: string): string => createHash("sha256").update(value).digest("hex");
export function validKey(value: string): boolean {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 512 && !/[\p{Cc}]/u.test(value);
}

export function currentCorrelation(fallback: string, explicit?: string): string {
  if (explicit !== undefined && !CORRELATION.test(explicit)) {
    throw validation("INVALID_CORRELATION", "The job correlation identifier is not valid.");
  }
  const context = getRequestContext();
  const current = explicit ?? context?.correlationId ?? context?.requestId ?? fallback;
  return CORRELATION.test(current) ? current : fallback;
}

export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 60 * 60_000;

export function computeRetryBackoff(
  now: Date,
  attempt: number,
  options?: { retryBaseDelayMs?: number; retryMaxDelayMs?: number },
  jitterFn: (maxExclusive: number) => number = (max) => randomInt(0, max),
): Date {
  const baseDelayMs = options?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxDelayMs = options?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const base = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(16, Math.max(0, attempt - 1))));
  return new Date(now.getTime() + base + jitterFn(Math.max(1, Math.floor(base / 4))));
}

export async function ensureMaintenanceGate(deps: QueueDeps): Promise<void> {
  const [gate] = await deps.db.select({ id: jobMaintenance.id }).from(jobMaintenance)
    .where(eq(jobMaintenance.id, MAINTENANCE_ID)).limit(1);
  if (!gate) {
    await deps.db.insert(jobMaintenance).values({ id: MAINTENANCE_ID, updatedAt: deps.clock.now() })
      .onDuplicateKeyUpdate({ set: { id: sql`${jobMaintenance.id}` } });
  }
}

export async function gateDraining(tx: DbOrTx, mode: "share" | "update" = "share"): Promise<boolean> {
  const [gate] = await tx.select({ active: jobMaintenance.active }).from(jobMaintenance)
    .where(eq(jobMaintenance.id, MAINTENANCE_ID)).limit(1).for(mode);
  if (!gate) throw new Error("JOB_MAINTENANCE_GATE_MISSING");
  return gate.active;
}

type ScheduleAttempt = Pick<JobRow, "scheduleName" | "scheduleSlot" | "type" | "attempt">;
const isRoutineScheduledAttempt = (row: Pick<ScheduleAttempt, "scheduleName" | "attempt">) =>
  row.scheduleName !== null && row.attempt === 1;

export function jobAudit(
  deps: QueueDeps, tx: Tx, job: Pick<JobRow, "publicId" | "correlationId"> & Partial<ScheduleAttempt>,
  eventName: string, outcome: AuditOutcome, reasonCode?: string, system = false, counts?: Record<string, number>,
  /** Increment 22: extra safe attributes (e.g. batch_id, job_type) merged after the schedule attributes. */
  extraAttributes?: Record<string, string | boolean | null>,
): Promise<void> {
  const scheduleAttributes = job.scheduleName ? {
    job_type: job.type ?? null, schedule_key: job.scheduleName,
    schedule_slot: job.scheduleSlot?.toISOString() ?? null, attempt: job.attempt ?? null,
  } : undefined;
  const attributes = scheduleAttributes || extraAttributes ? { ...scheduleAttributes, ...extraAttributes } : undefined;
  return deps.audit.record({
    category: "job", eventName, outcome, reasonCode, action: "transition",
    resource: { type: "job", publicId: job.publicId }, jobId: job.publicId, correlationId: job.correlationId,
    safeCounts: counts,
    ...(attributes ? { attributes } : {}),
    ...(system ? { actor: { role: "system" } } : {}),
  }, tx);
}

function workerContext<T>(deps: QueueDeps, job: Pick<JobRow, "correlationId">, fn: () => T): T {
  return runWithRequestContext(newRequestContext("worker", {
    correlationId: job.correlationId,
    startedAt: deps.clock.now(),
  }), fn);
}

async function hasLiveLease(tx: Tx, row: JobRow): Promise<boolean> {
  if (!row.leaseUntil) return false;
  // MySQL samples statement time before any lock wait. Run this after locking
  // the job in a separate statement, including in a caller's repeatable-read tx.
  const [valid] = await tx.select({ id: jobRuns.id }).from(jobRuns).where(and(
    eq(jobRuns.id, row.id), gt(jobRuns.leaseUntil, dbNow),
  )).limit(1).for("update");
  return valid !== undefined;
}

function safeCounts(counts: Record<string, number> | undefined): Record<string, number> | undefined {
  if (!counts) return undefined;
  return Object.fromEntries(Object.entries(counts).slice(0, 16).filter(([key, value]) =>
    /^[a-z][a-z0-9_]{0,39}$/.test(key) && Number.isSafeInteger(value) && value >= 0));
}

const engines = new WeakMap<JobQueue, JobEngine>();
/**
 * Increment 20 (limit (a), reviewer conditions 1-5): the reason the ENGINE itself aborted an attempt. Module-private:
 * no constructor, type guard or helper is exported, and handlers can never make the engine record an object.
 */
class EngineAbort {
  constructor(readonly reasonCode: "JOB_LEASE_INTERRUPTED" | "JOB_WORKER_STOPPED") {}
}
type EngineAbortReason = EngineAbort["reasonCode"];

export const engineFor = (queue: JobQueue): JobEngine | undefined => engines.get(queue);

export function createJobQueue(deps: QueueDeps): JobQueue {
  const engine = new JobEngine(deps);
  engines.set(engine, engine);
  return engine;
}

export class JobEngine implements JobQueue {
  readonly #handlers = new Map<string, Handler>();
  readonly #schedules = new Map<string, Schedule>();
  /** Condition 2: one sentinel set per claim, keyed by the claim object; never shared between claims. */
  readonly #sentinels = new WeakMap<ActiveClaim, WeakSet<object>>();

  constructor(readonly deps: QueueDeps) {}

  register<P>(type: string, handler: (job: ClaimedJob<P>) => Promise<JobResult>, options?: JobHandlerOptions): void {
    const retryBaseDelayMs = options?.retryBaseDelayMs;
    const retryMaxDelayMs = options?.retryMaxDelayMs;
    if (
      (retryBaseDelayMs !== undefined && (!Number.isSafeInteger(retryBaseDelayMs) || retryBaseDelayMs < 1 || retryBaseDelayMs > 24 * 60 * 60_000))
      || (retryMaxDelayMs !== undefined && (!Number.isSafeInteger(retryMaxDelayMs) || retryMaxDelayMs < 1 || retryMaxDelayMs > 24 * 60 * 60_000))
      || (retryBaseDelayMs !== undefined && retryMaxDelayMs !== undefined && retryMaxDelayMs < retryBaseDelayMs)
    ) {
      throw new Error("INVALID_JOB_RETRY_POLICY");
    }
    if (!JOB_TYPE.test(type) || type.length > 100 || this.#handlers.has(type) || this.#handlers.size >= 250) {
      throw new Error("INVALID_OR_DUPLICATE_JOB_HANDLER");
    }
    this.#handlers.set(type, {
      run: (job) => handler(job as ClaimedJob<P>),
      retrySafe: options?.retrySafe === true,
      retryBaseDelayMs,
      retryMaxDelayMs,
    });
    if (options?.retrySafe === true && SUPERSEDABLE_SCHEDULED_TYPES.has(type)) {
      // R13 boot assertion: log only. A retry-safe handler is queued as today and is never superseded.
      this.deps.logger.error("allow-listed housekeeping type registered retry-safe", { component: "jobs.queue", jobType: type });
    }
  }

  registerSchedule(schedule: Schedule): void {
    if (!JOB_TYPE.test(schedule.name) || schedule.name.length > 100 || !JOB_TYPE.test(schedule.type)
      || schedule.type.length > 100 || this.#schedules.has(schedule.name) || this.#schedules.size >= 100
      || !Number.isSafeInteger(schedule.everyMs) || schedule.everyMs < 1_000 || schedule.everyMs > 366 * 86_400_000) {
      throw new Error("INVALID_OR_DUPLICATE_JOB_SCHEDULE");
    }
    this.#schedules.set(schedule.name, { ...schedule });
  }

  schedules() {
    return Array.from(this.#schedules.values(), ({ name, type, everyMs }) => ({ name, type, everyMs }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async enqueue<P>(type: string, payload: P, options: EnqueueOptions = {}, tx?: Tx): Promise<{ jobId: string }> {
    return tx
      ? this.#enqueue(tx, type, payload, options)
      : this.deps.db.transaction((inner) => this.#enqueue(inner, type, payload, options));
  }

  async #enqueue(tx: Tx, type: string, payload: unknown, options: EnqueueOptions, slot?: Slot) {
    const deps = this.deps;
    const handler = this.#handlers.get(type);
    const now = deps.clock.now();
    const runAt = options.runAt ?? now;
    const maxAttempts = options.maxAttempts ?? 5;
    if (!handler || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20
      || !(runAt instanceof Date) || !Number.isFinite(runAt.getTime())
      || (options.idempotencyKey !== undefined && !validKey(options.idempotencyKey))) {
      throw validation("INVALID_JOB_INPUT", "The job input is not valid.");
    }
    let serialized: string | undefined;
    try { serialized = JSON.stringify(payload); } catch { /* invalid input, do not log it */ }
    if (!serialized || Buffer.byteLength(serialized) > 128 * 1024) {
      throw validation("INVALID_JOB_PAYLOAD", "The job payload is not supported.");
    }
    const publicId = ulid(now.getTime());
    const correlationId = currentCorrelation(publicId, options.correlationId);
    const idem = options.idempotencyKey === undefined ? null : keyHash(options.idempotencyKey);
    await tx.insert(jobRuns).values({
      publicId, type, idempotencyHash: idem, payloadEnc: deps.crypto.encrypt(serialized, `job_runs.payload_enc:${publicId}`),
      maxAttempts, retrySafe: handler.retrySafe, runAt, correlationId, scheduleName: slot?.name,
      scheduleSlot: slot?.start, createdAt: now, updatedAt: now,
    }).onDuplicateKeyUpdate({ set: { id: sql`${jobRuns.id}` } });
    const [stored] = await tx.select({ publicId: jobRuns.publicId }).from(jobRuns).where(
      slot ? and(eq(jobRuns.scheduleName, slot.name), eq(jobRuns.scheduleSlot, slot.start))
        : idem ? and(eq(jobRuns.type, type), eq(jobRuns.idempotencyHash, idem))
        : eq(jobRuns.publicId, publicId),
    ).limit(1).for("update");
    if (!stored) throw new Error("JOB_ENQUEUE_INVARIANT");
    if (!slot && stored.publicId === publicId) {
      await jobAudit(deps, tx, { publicId, correlationId }, "job.enqueued", "completed");
    }
    return { jobId: stored.publicId };
  }

  async scheduleTick(): Promise<void> {
    const deps = this.deps;
    await ensureMaintenanceGate(deps);
    for (const entry of this.#schedules.values()) {
      const now = deps.clock.now();
      const start = new Date(Math.floor(now.getTime() / entry.everyMs) * entry.everyMs);
      await runWithRequestContext(newRequestContext("scheduler", { startedAt: now }), () =>
        deps.db.transaction(async (tx) => {
          if (await gateDraining(tx)) return;
          const [existing] = await tx.select({ id: jobRuns.id }).from(jobRuns).where(
            and(eq(jobRuns.scheduleName, entry.name), eq(jobRuns.scheduleSlot, start)),
          ).limit(1);
          if (!existing) await this.#enqueue(tx, entry.type, entry.payload ?? null, {}, { name: entry.name, start });
        }, { isolationLevel: "read committed" }));
    }
  }

  async claim(): Promise<ActiveClaim | null> {
    const deps = this.deps;
    const types = Array.from(this.#handlers.keys());
    if (!types.length) return null;
    await ensureMaintenanceGate(deps);
    const row = await deps.db.transaction(async (tx) => {
      if (await gateDraining(tx)) return null;
      const now = deps.clock.now();
      const pick = (eligible: string[]) => tx.select().from(jobRuns).where(and(
        eq(jobRuns.state, "queued"), lte(jobRuns.runAt, now), inArray(jobRuns.type, eligible),
        sql`${jobRuns.attempt} < ${jobRuns.maxAttempts}`,
      )).orderBy(asc(jobRuns.runAt), asc(jobRuns.id)).limit(1).for("update", { skipLocked: true });
      const regular = types.filter((type) => type !== EMAIL_CODE_DELIVERY_JOB);
      const [urgent] = types.includes(EMAIL_CODE_DELIVERY_JOB) ? await pick([EMAIL_CODE_DELIVERY_JOB]) : [];
      const candidate = urgent ?? (regular.length ? (await pick(regular))[0] : undefined);
      if (!candidate) return null;
      const attempt = candidate.attempt + 1;
      const fencingToken = candidate.fencingToken + 1;
      await tx.update(jobRuns).set({ state: "running", leaseUntil: newLease, attempt, fencingToken, updatedAt: now })
        .where(eq(jobRuns.id, candidate.id));
      await tx.insert(jobAttempts).values({ jobId: candidate.id, fencingToken, attempt, state: "running", startedAt: now });
      const claimed = { ...candidate, attempt, fencingToken };
      if (!isRoutineScheduledAttempt(claimed)) {
        await workerContext(deps, claimed, () => jobAudit(deps, tx, claimed, "job.claimed", "attempted", undefined, true));
      }
      return claimed;
    }, { isolationLevel: "read committed" });
    if (!row) return null;
    const controller = new AbortController();
    // Per-claim record of the exact JOB_LEASE_LOST objects the abort branch of assertStillOwned created (condition 2).
    const sentinels = new WeakSet<object>();
    // Decryption occurs inside the handler run; an unreadable payload still has a truthful,
    // fenced disposition and cannot escape as an untracked claim.
    const job: ClaimedJob = {
      jobId: row.publicId, type: row.type, attempt: row.attempt, maxAttempts: row.maxAttempts, fencingToken: row.fencingToken,
      correlationId: row.correlationId, signal: controller.signal,
      get payload(): unknown {
        if (row.payloadEnc === null) throw new Error("JOB_PAYLOAD_UNAVAILABLE");
        return JSON.parse(deps.crypto.decrypt(row.payloadEnc, `job_runs.payload_enc:${row.publicId}`)) as unknown;
      },
      assertStillOwned: async (tx?: Tx) => {
        if (controller.signal.aborted) {
          // Only this branch records, and only the object it has just created (condition 1).
          const lost = conflict("JOB_LEASE_LOST", "This job no longer owns its lease.");
          sentinels.add(lost);
          throw lost;
        }
        try {
          const query = async (inner: Tx) => {
            if (!await this.#owned(inner, job)) throw conflict("JOB_LEASE_LOST", "This job no longer owns its lease.");
          };
          if (tx) await query(tx);
          else await deps.db.transaction(query, { isolationLevel: "read committed" });
        } catch (error) {
          controller.abort();
          throw error;
        }
      },
    };
    const active: ActiveClaim = { job, controller, startedAtMs: performance.now() };
    this.#sentinels.set(active, sentinels);
    return active;
  }

  /** The worker's stop path aborts through here so the abort is attributable to the engine (worker.ts). */
  abortForStop(claim: ActiveClaim): void {
    if (!claim.controller.signal.aborted) claim.controller.abort(new EngineAbort("JOB_WORKER_STOPPED"));
  }

  /**
   * Condition 3: all of signal.aborted, an EngineAbort reason, and the thrown value being this claim's recorded
   * sentinel by identity. No unwrapping and no name, message or code matching; anything else returns undefined.
   */
  #engineAbortOf(claim: ActiveClaim, error: unknown): EngineAbortReason | undefined {
    const { signal } = claim.controller;
    if (!signal.aborted || !(signal.reason instanceof EngineAbort)) return undefined;
    if (typeof error !== "object" || error === null || this.#sentinels.get(claim)?.has(error) !== true) return undefined;
    return signal.reason.reasonCode;
  }

  async #owned(tx: Tx, job: ClaimedJob): Promise<JobRow | undefined> {
    const [row] = await tx.select().from(jobRuns).where(and(
      eq(jobRuns.publicId, job.jobId), eq(jobRuns.state, "running"), eq(jobRuns.fencingToken, job.fencingToken),
    )).limit(1).for("update");
    return row && await hasLiveLease(tx, row) ? row : undefined;
  }

  async heartbeat(claim: ActiveClaim): Promise<void> {
    if (claim.controller.signal.aborted) return;
    try {
      const owned = await this.deps.db.transaction(async (tx) => {
        const row = await this.#owned(tx, claim.job);
        if (!row || claim.controller.signal.aborted) return false;
        const now = this.deps.clock.now();
        await tx.update(jobRuns).set({ leaseUntil: newLease, updatedAt: now })
          .where(eq(jobRuns.id, row.id));
        return true;
      }, { isolationLevel: "read committed" });
      if (!owned) claim.controller.abort(new EngineAbort("JOB_LEASE_INTERRUPTED"));
    } catch {
      claim.controller.abort(new EngineAbort("JOB_LEASE_INTERRUPTED"));
      workerContext(this.deps, claim.job, () =>
        this.deps.logger.warn("job heartbeat unavailable", { component: "jobs.queue", jobId: claim.job.jobId }));
    }
  }

  async execute(claim: ActiveClaim): Promise<void> {
    const { deps } = this;
    return workerContext(deps, claim.job, async () => {
      let result: JobResult;
      const handler = this.#handlers.get(claim.job.type);
      let payload: unknown;
      try {
        payload = claim.job.payload;
      } catch {
        await this.finish(claim, { outcome: "failed", reasonCode: "JOB_PAYLOAD_UNAVAILABLE", retryable: false });
        return;
      }
      try {
        await claim.job.assertStillOwned();
        if (!handler) throw new Error("JOB_HANDLER_UNAVAILABLE");
        // Bind the validated decoded payload once for the execution.
        result = await handler.run({ ...claim.job, payload });
      } catch (error) {
        // A throw may have followed a provider send. Requeue only through the
        // explicit retry-safety policy; otherwise surface uncertainty. Only the closed
        // transient-database classification is passed on (R9a); the error itself is not kept.
        // isTransientDatabaseError is checked first; the engine-abort rule (condition 4) applies only otherwise.
        const transient = isTransientDatabaseError(error);
        await this.#interrupt(claim, HANDLER_INTERRUPTED, transient, transient ? undefined : this.#engineAbortOf(claim, error));
        return;
      }
      if (claim.controller.signal.aborted) {
        await this.interrupt(claim, "JOB_LEASE_INTERRUPTED");
      } else {
        await this.finish(claim, result);
      }
    });
  }

  async finish(claim: ActiveClaim, result: JobResult): Promise<boolean> {
    const settled = await this.deps.db.transaction(async (tx) => {
      const row = await this.#owned(tx, claim.job);
      if (!row) {
        claim.controller.abort();
        return null;
      }
      const reason = result.outcome === "completed" ? undefined
        : SAFE_REASON.test(result.reasonCode) ? result.reasonCode : "JOB_RESULT_UNAVAILABLE";
      const retry = result.outcome === "failed" && result.retryable;
      const retryNotAfter = result.outcome === "failed" && result.retryable ? result.retryNotAfter : undefined;
      const counts = result.outcome === "completed" ? safeCounts(result.safeCounts) : undefined;
      const check = await this.#settle(tx, row, result.outcome, reason, retry, counts, false, undefined, retryNotAfter);
      return { row, counts, check };
    }, { isolationLevel: "read committed" });
    if (!settled) return false;
    const { row, counts, check } = settled;
    await this.#afterSettle([check]);
    if (result.outcome === "completed" && isRoutineScheduledAttempt(row)) {
      // The run and attempt are committed; operational logging must not affect disposition.
      try {
        this.deps.logger.info("scheduled job completed", {
          component: "jobs.queue", jobId: row.publicId, jobType: row.type,
          scheduleName: row.scheduleName, scheduleSlot: row.scheduleSlot?.toISOString() ?? null,
          correlationId: row.correlationId, durationMs: Math.round(performance.now() - claim.startedAtMs),
          safeCounts: counts ?? {},
        });
      } catch { /* the job ledger remains authoritative */ }
    }
    return true;
  }

  async interrupt(claim: ActiveClaim, reason = "JOB_WORKER_STOPPED", transientDatabaseError = false): Promise<boolean> {
    return this.#interrupt(claim, reason, transientDatabaseError, undefined);
  }

  async #interrupt(
    claim: ActiveClaim, reason: string, transientDatabaseError: boolean, engineAbort: EngineAbortReason | undefined,
  ): Promise<boolean> {
    claim.controller.abort();
    const check = await this.deps.db.transaction(async (tx) => {
      const row = await this.#owned(tx, claim.job);
      if (!row) return false;
      return this.#settle(tx, row, "interrupted", reason, row.retrySafe && this.#handlers.get(row.type)?.retrySafe === true,
        undefined, transientDatabaseError, engineAbort);
    }, { isolationLevel: "read committed" });
    if (check === false) return false;
    await this.#afterSettle([check]);
    return true;
  }

  async reap(): Promise<number> {
    const { deps } = this;
    // Keep each transaction small and hold no gate: stale claims must settle even while draining.
    const result = await deps.db.transaction(async (tx) => {
      const stale = await tx.select().from(jobRuns).where(and(
        eq(jobRuns.state, "running"), lte(jobRuns.leaseUntil, dbNow),
      )).orderBy(asc(jobRuns.leaseUntil), asc(jobRuns.id)).limit(16).for("update", { skipLocked: true });
      const checks: (StreakCheck | null)[] = [];
      for (const row of stale) {
        checks.push(await this.#settleExpired(tx, row, row.retrySafe && this.#handlers.get(row.type)?.retrySafe === true));
      }
      return { count: stale.length, checks };
    }, { isolationLevel: "read committed" });
    await this.#afterSettle(result.checks);
    return result.count;
  }

  /** Internal port for Jobs admin: the caller already holds the running row lock. */
  async reconcileOutboxLease(tx: Tx, row: JobRow): Promise<{ state: "running_live" } | { state: "settled_unknown" }> {
    if (row.state !== "running") throw new Error("JOB_RECONCILIATION_STATE_INVALID");
    if (await hasLiveLease(tx, row)) return { state: "running_live" };
    await this.#settleExpired(tx, row, false);
    return { state: "settled_unknown" };
  }

  async #settleExpired(tx: Tx, row: JobRow, safeToRetry: boolean): Promise<StreakCheck | null> {
    return workerContext(this.deps, row, async () => {
      await jobAudit(this.deps, tx, row, "job.lease.expired", "attempted", "JOB_LEASE_EXPIRED", true);
      return this.#settle(tx, row, "interrupted", "JOB_LEASE_EXPIRED", safeToRetry);
    });
  }

  /** R9: the single superseding decision, on the interrupted branch of #settle only. */
  #supersedes(row: JobRow, reasonCode: string | undefined, transientDatabaseError: boolean, engineAbort?: EngineAbortReason): boolean {
    if (!this.#listedSlot(row) || reasonCode === undefined || !SUPERSEDABLE_REASONS.has(reasonCode)) return false;
    if (reasonCode === HANDLER_INTERRUPTED && !transientDatabaseError && engineAbort === undefined) return false;
    const handler = this.#handlers.get(row.type);
    return handler !== undefined && !handler.retrySafe && !row.retrySafe;
  }

  /** A slot row of an allow-listed type whose registered schedule has that same type. */
  #listedSlot(row: Pick<JobRow, "type" | "scheduleName" | "scheduleSlot">): boolean {
    if (row.scheduleName === null || row.scheduleSlot === null || !SUPERSEDABLE_SCHEDULED_TYPES.has(row.type)) return false;
    return this.#schedules.get(row.scheduleName)?.type === row.type;
  }

  /** R10: at most one event per superseded attempt; one at the start of a streak, then one count per window. */
  async #recordSuperseded(tx: Tx, row: JobRow, originalReason: string): Promise<void> {
    const name = row.scheduleName!;
    const slot = row.scheduleSlot!;
    const [lastCompleted] = await tx.select({ slot: jobRuns.scheduleSlot }).from(jobRuns).where(and(
      eq(jobRuns.scheduleName, name), eq(jobRuns.state, "completed"), lt(jobRuns.scheduleSlot, slot),
    )).orderBy(desc(jobRuns.scheduleSlot)).limit(1);
    const inStreak = lastCompleted?.slot ? gt(jobRuns.scheduleSlot, lastCompleted.slot) : undefined;
    const supersededOthers = and(eq(jobRuns.scheduleName, name), eq(jobRuns.state, "failed"),
      eq(jobRuns.reasonCode, JOB_INTERRUPTED_SUPERSEDED), ne(jobRuns.id, row.id), inStreak);
    const [prior] = await tx.select({ id: jobRuns.id }).from(jobRuns).where(supersededOthers).limit(1);
    const attributes = {
      job_type: row.type, schedule_key: name, original_reason: originalReason, slot_epoch_s: slotSeconds(slot), attempt: row.attempt,
    };
    const base = {
      category: "job" as const, action: "transition", outcome: "failed" as const, severity: "WARN" as const,
      reasonCode: JOB_INTERRUPTED_SUPERSEDED, resource: { type: "job", publicId: row.publicId }, jobId: row.publicId,
      correlationId: row.correlationId, actor: { role: "system" as const },
    };
    if (!prior) {
      await this.deps.audit.record({ ...base, eventName: "job.interrupted.superseded", attributes }, tx);
      return;
    }
    const [first] = await tx.select({ slot: jobRuns.scheduleSlot }).from(jobRuns).where(and(
      eq(jobRuns.scheduleName, name), inArray(jobRuns.state, [...NOT_COMPLETED_STATES]), inStreak,
    )).orderBy(asc(jobRuns.scheduleSlot)).limit(1);
    const start = Math.min(first?.slot?.getTime() ?? slot.getTime(), slot.getTime());
    const windowStart = start + Math.floor((slot.getTime() - start) / SUPERSEDED_SUMMARY_WINDOW_MS) * SUPERSEDED_SUMMARY_WINDOW_MS;
    const [inWindow] = await tx.select({ id: jobRuns.id }).from(jobRuns).where(and(supersededOthers,
      gte(jobRuns.scheduleSlot, new Date(windowStart)), lt(jobRuns.scheduleSlot, new Date(windowStart + SUPERSEDED_SUMMARY_WINDOW_MS)),
    )).limit(1);
    if (inWindow) return;
    const counted = tx.select({ id: jobRuns.id }).from(jobRuns).where(supersededOthers).limit(SUPERSEDED_COUNT_CAP - 1).as("counted");
    const [count] = await tx.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(counted);
    await this.deps.audit.record({
      ...base, eventName: "job.interrupted.superseded.ongoing",
      attributes: { ...attributes, superseded_count: (count?.n ?? 0) + 1 },
    }, tx);
  }

  /** R12: re-evaluate streaks after the settling transaction committed. Disposition never depends on this. */
  async #afterSettle(checks: (StreakCheck | null)[]): Promise<void> {
    for (const check of checks) {
      if (!check) continue;
      try {
        await this.#evaluateStreak(check);
      } catch {
        this.deps.logger.warn("job schedule attention check unavailable", {
          component: "jobs.queue", jobId: check.publicId, scheduleName: check.scheduleName,
        });
      }
    }
  }

  /** Count settled non-completed slots after the newest completed slot before `before` (capped). */
  async #streakSince(tx: Tx, name: string, before?: Date): Promise<{ first: { publicId: string; slot: Date } | null; length: number }> {
    const upper = before ? lt(jobRuns.scheduleSlot, before) : undefined;
    const [lastCompleted] = await tx.select({ slot: jobRuns.scheduleSlot }).from(jobRuns).where(and(
      eq(jobRuns.scheduleName, name), eq(jobRuns.state, "completed"), upper,
    )).orderBy(desc(jobRuns.scheduleSlot)).limit(1);
    const range = and(eq(jobRuns.scheduleName, name), inArray(jobRuns.state, [...NOT_COMPLETED_STATES]), upper,
      lastCompleted?.slot ? gt(jobRuns.scheduleSlot, lastCompleted.slot) : undefined);
    const [first] = await tx.select({ publicId: jobRuns.publicId, slot: jobRuns.scheduleSlot }).from(jobRuns).where(range)
      .orderBy(asc(jobRuns.scheduleSlot)).limit(1);
    if (!first?.slot) return { first: null, length: 0 };
    const counted = tx.select({ id: jobRuns.id }).from(jobRuns).where(range).limit(STREAK_LENGTH_CAP).as("counted");
    const [count] = await tx.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(counted);
    return { first: { publicId: first.publicId, slot: first.slot }, length: count?.n ?? 0 };
  }

  async #evaluateStreak(check: StreakCheck): Promise<void> {
    const { deps } = this;
    await workerContext(deps, { correlationId: check.publicId }, () => deps.db.transaction(async (tx) => {
      // N1: lock the newest settled slot rows of the schedule so concurrent evaluations serialise.
      const newest = await tx.select({ publicId: jobRuns.publicId, state: jobRuns.state, slot: jobRuns.scheduleSlot })
        .from(jobRuns).where(and(eq(jobRuns.scheduleName, check.scheduleName), inArray(jobRuns.state, [...SETTLED_SLOT_STATES])))
        .orderBy(desc(jobRuns.scheduleSlot)).limit(ATTENTION_STREAK).for("update");
      const base = {
        category: "job" as const, action: "transition", actor: { role: "system" as const },
        correlationId: check.publicId,
      };
      if (check.state === "completed") {
        const [previous] = await tx.select({ state: jobRuns.state }).from(jobRuns).where(and(
          eq(jobRuns.scheduleName, check.scheduleName), inArray(jobRuns.state, [...SETTLED_SLOT_STATES]),
          lt(jobRuns.scheduleSlot, check.scheduleSlot),
        )).orderBy(desc(jobRuns.scheduleSlot)).limit(1);
        if (!previous || previous.state === "completed") return;
        const streak = await this.#streakSince(tx, check.scheduleName, check.scheduleSlot);
        if (streak.length < ATTENTION_STREAK || await this.#eventExists(tx, "job.schedule.recovered", check.publicId)) return;
        await deps.audit.record({
          ...base, eventName: "job.schedule.recovered", outcome: "completed", severity: "INFO", reasonCode: JOB_SCHEDULE_RECOVERED,
          resource: { type: "job", publicId: check.publicId }, jobId: check.publicId,
          attributes: { job_type: check.type, schedule_key: check.scheduleName, slot_epoch_s: slotSeconds(check.scheduleSlot), streak_length: streak.length },
        }, tx);
        return;
      }
      if (newest.length < ATTENTION_STREAK || newest.some((row) => row.state === "completed")) return;
      const streak = await this.#streakSince(tx, check.scheduleName);
      if (!streak.first || streak.length < ATTENTION_STREAK) return;
      if (await this.#eventExists(tx, "job.schedule.not_completing", streak.first.publicId)) return;
      await deps.audit.record({
        ...base, eventName: "job.schedule.not_completing", outcome: "failed", severity: "ERROR", reasonCode: JOB_SCHEDULE_NOT_COMPLETING,
        resource: { type: "job", publicId: streak.first.publicId }, jobId: streak.first.publicId,
        attributes: {
          job_type: check.type, schedule_key: check.scheduleName, slot_epoch_s: slotSeconds(newest[0]!.slot!), streak_length: streak.length,
        },
      }, tx);
    }, { isolationLevel: "read committed" }));
  }

  async #eventExists(tx: Tx, eventName: string, jobPublicId: string): Promise<boolean> {
    const [row] = await tx.select({ id: auditEvents.id }).from(auditEvents)
      .where(and(eq(auditEvents.jobId, jobPublicId), eq(auditEvents.eventName, eventName))).limit(1);
    return row !== undefined;
  }

  /** R12: derived attention items; at most one per listed schedule, read through the unique slot index. */
  async scheduleAttention(): Promise<{ scheduleName: string; jobType: string; streakLength: number; since: Date; lastReasonCode: string | null; latestJobPublicId: string }[]> {
    const items = [];
    for (const schedule of this.schedules()) {
      if (!SUPERSEDABLE_SCHEDULED_TYPES.has(schedule.type)) continue;
      const item = await this.deps.db.transaction(async (tx) => {
        const newest = await tx.select({ publicId: jobRuns.publicId, state: jobRuns.state, reasonCode: jobRuns.reasonCode })
          .from(jobRuns).where(and(eq(jobRuns.scheduleName, schedule.name), inArray(jobRuns.state, [...SETTLED_SLOT_STATES])))
          .orderBy(desc(jobRuns.scheduleSlot)).limit(ATTENTION_STREAK);
        if (newest.length < ATTENTION_STREAK || newest.some((row) => row.state === "completed")) return null;
        const streak = await this.#streakSince(tx, schedule.name);
        if (!streak.first || streak.length < ATTENTION_STREAK) return null;
        return {
          scheduleName: schedule.name, jobType: schedule.type, streakLength: streak.length, since: streak.first.slot,
          lastReasonCode: newest[0]!.reasonCode, latestJobPublicId: newest[0]!.publicId,
        };
      }, { isolationLevel: "read committed" });
      if (item) items.push(item);
    }
    return items;
  }

  async #settle(
    tx: Tx, row: JobRow, outcome: "completed" | "failed" | "canceled" | "unknown" | "interrupted",
    reasonCode: string | undefined, safeToRetry: boolean, counts?: Record<string, number>, transientDatabaseError = false,
    engineAbort?: EngineAbortReason, retryNotAfter?: Date,
  ): Promise<StreakCheck | null> {
    const { deps } = this;
    const now = deps.clock.now();
    const handler = this.#handlers.get(row.type);
    let queued = safeToRetry && row.attempt < row.maxAttempts;
    let nextRunAt: Date | undefined;
    if (queued) {
      const candidateRunAt = computeRetryBackoff(now, row.attempt, handler);
      if (retryNotAfter !== undefined) {
        const baseDelayMs = handler?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
        const maxDelayMs = handler?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
        const base = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(16, Math.max(0, row.attempt - 1))));
        if (now.getTime() + base >= retryNotAfter.getTime()) {
          queued = false;
        } else {
          nextRunAt = candidateRunAt.getTime() >= retryNotAfter.getTime()
            ? new Date(retryNotAfter.getTime() - 1)
            : candidateRunAt;
        }
      } else {
        nextRunAt = candidateRunAt;
      }
    }
    // A later failed/canceled attempt may not establish what happened during an
    // earlier interrupted one. Only a definitive completion resolves it.
    const inheritedUnknown = row.interruptionPending && (outcome === "failed" || outcome === "canceled") && !queued;
    // R9: superseding is decided here only, on the interrupted branch; never for a returned "unknown" or inheritedUnknown.
    const superseded = outcome === "interrupted" && !queued && this.#supersedes(row, reasonCode, transientDatabaseError, engineAbort);
    const state = queued ? "queued" : superseded ? "failed" : outcome === "interrupted" || inheritedUnknown ? "unknown" : outcome;
    const allowRetry = state === "failed" && safeToRetry && !superseded;
    await tx.update(jobRuns).set({
      state, allowRetry,
      reasonCode: superseded ? JOB_INTERRUPTED_SUPERSEDED : inheritedUnknown ? "JOB_PRIOR_ATTEMPT_UNKNOWN" : reasonCode ?? null,
      interruptionPending: queued && (row.interruptionPending || outcome === "interrupted"),
      leaseUntil: null, updatedAt: now,
      ...(queued && nextRunAt ? { runAt: nextRunAt } : {}),
      ...(state !== "queued" && !allowRetry && state !== "unknown" ? { payloadEnc: null } : {}),
    }).where(eq(jobRuns.id, row.id));
    await tx.update(jobAttempts).set({ state: outcome, reasonCode, safeCounts: counts, finishedAt: now })
      .where(and(eq(jobAttempts.jobId, row.id), eq(jobAttempts.fencingToken, row.fencingToken)));
    if ((row.type === "jobs.mail.deliver" || row.type === EMAIL_CODE_DELIVERY_JOB) && !queued) {
      await this.#settleInterruptedMail(tx, row, now);
    }
    if (superseded) {
      // original_reason stays in the closed 5-value vocabulary: the engine's abort reason when that rule applied.
      await this.#recordSuperseded(tx, row, engineAbort ?? reasonCode!);
    } else if (outcome === "interrupted") {
      await jobAudit(deps, tx, row, state === "unknown" ? "job.unknown" : "job.failed",
        state === "unknown" ? "unknown" : "failed", reasonCode, true);
    } else if (outcome !== "completed" || !isRoutineScheduledAttempt(row)) {
      const event = ({ completed: "job.completed", failed: "job.failed", canceled: "job.canceled", unknown: "job.unknown" })[outcome];
      await jobAudit(deps, tx, row, event, outcome, reasonCode, true, counts);
      if (inheritedUnknown) await jobAudit(deps, tx, row, "job.unknown", "unknown", "JOB_PRIOR_ATTEMPT_UNKNOWN", true);
    }
    if (queued) await jobAudit(deps, tx, row, "job.retry.queued", "completed", reasonCode, true);
    // R12/N3: only completed, failed and unknown slot rows of a listed schedule take part; canceled is neutral.
    if ((state === "completed" || state === "failed" || state === "unknown") && this.#listedSlot(row)) {
      return { id: row.id, publicId: row.publicId, type: row.type, scheduleName: row.scheduleName!, scheduleSlot: row.scheduleSlot!, state };
    }
    return null;
  }

  async #settleInterruptedMail(tx: Tx, row: JobRow, now: Date): Promise<void> {
    const [mail] = await tx.select().from(mailOutbox).where(eq(mailOutbox.jobPublicId, row.publicId))
      .limit(1).for("update");
    if (!mail) return;
    if (mail.state === "accepted") {
      const condition = and(eq(mailTransportAttempts.mailId, mail.id), eq(mailTransportAttempts.generation, mail.generation),
        eq(mailTransportAttempts.purpose, "audit_copy"), eq(mailTransportAttempts.state, "sending"));
      const [copy] = await tx.select({ id: mailTransportAttempts.id }).from(mailTransportAttempts).where(condition).limit(1);
      if (!copy) return;
      await tx.update(mailTransportAttempts).set({ state: "unknown", reasonCode: "MAIL_PROVIDER_OUTCOME_UNKNOWN", finishedAt: now }).where(condition);
      await this.deps.audit.record({
        category: "job", eventName: "job.mail.audit_copy.unknown", action: "transition", outcome: "unknown",
        reasonCode: "MAIL_PROVIDER_OUTCOME_UNKNOWN", actor: { role: "system" },
        resource: { type: "mail", publicId: mail.publicId }, correlationId: row.correlationId, jobId: row.publicId,
      }, tx);
      return;
    }
    if (mail.state !== "queued" && mail.state !== "sending") return;
    // A provider can only be called after the sending marker commits. A queued
    // mail row therefore definitively did not reach the provider.
    const outcome = mail.state === "sending" ? "unknown" : "failed";
    const reasonCode = outcome === "unknown" ? "MAIL_PROVIDER_OUTCOME_UNKNOWN" : "MAIL_NOT_STARTED";
    await tx.update(mailOutbox).set({ state: outcome, reasonCode, updatedAt: now,
      ...(mail.expiresAt <= now || row.type === EMAIL_CODE_DELIVERY_JOB ? { payloadEnc: null } : {}) }).where(eq(mailOutbox.id, mail.id));
    if (outcome === "unknown") {
      await tx.update(mailAttempts).set({ state: "unknown", reasonCode, finishedAt: now })
        .where(and(eq(mailAttempts.mailId, mail.id), eq(mailAttempts.generation, mail.generation), eq(mailAttempts.state, "sending")));
      await tx.update(mailTransportAttempts).set({ state: "unknown", reasonCode, finishedAt: now })
        .where(and(eq(mailTransportAttempts.mailId, mail.id), eq(mailTransportAttempts.generation, mail.generation),
          eq(mailTransportAttempts.state, "sending")));
    }
    await this.deps.audit.record({
      category: "job", eventName: outcome === "unknown" ? "job.mail.unknown" : "job.mail.failed",
      action: "transition", outcome, reasonCode, actor: { role: "system" },
      resource: { type: "mail", publicId: mail.publicId }, correlationId: row.correlationId, jobId: row.publicId,
    }, tx);
  }
}
