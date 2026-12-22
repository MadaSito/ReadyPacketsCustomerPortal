/**
 * Increment 22 (docs/engineering/INCREMENT_22_CONTRACT.md): bulk reconciliation of unknown-outcome jobs.
 * Synthetic data only.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import { TRPCError } from "@trpc/server";
import { createCallerFactory, type SafeErrorData } from "../../trpc/trpc.js";
import { createTestDeps, fakePrincipal } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createAuditEmitter } from "../audit/emitter.js";
import { auditEvents } from "../audit/schema.js";
import { createJobsAdmin, JOB_RECONCILE_BATCH_MAX, jobTypeHasExternalEffect } from "./admin.js";
import { SUPERSEDABLE_SCHEDULED_TYPES } from "./housekeeping.js";
import { createJobQueue, createMailer } from "./queue.js";
import { jobsRouter } from "./router.js";
import { jobAttempts, jobMaintenance, jobRuns } from "./schema.js";

const HOUSEKEEPING = "protection.cleanup";
const EXTERNAL = "storage.copy_managed_order_file";

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb({ schema: { jobRuns, jobAttempts, jobMaintenance, auditEvents } });
});
afterAll(async () => t?.cleanup());
beforeEach(async () => {
  for (const table of [jobAttempts, jobRuns, jobMaintenance, auditEvents]) await t.db.delete(table);
});

function fixture() {
  const h = createTestDeps({ db: t.db });
  const audit = createAuditEmitter(h.deps);
  const core = { ...h.deps, audit };
  const jobs = createJobQueue(core);
  for (const type of [HOUSEKEEPING, EXTERNAL]) jobs.register(type, async () => ({ outcome: "completed" as const }));
  const mailer = createMailer({ ...core, jobs });
  const admin = createJobsAdmin({ ...core, jobs, mailer });
  const operator = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
  return { h, audit, jobs, admin, operator };
}
type Fixture = ReturnType<typeof fixture>;

/** Enqueues a job and settles it as unknown (as the reaper does for an interrupted unsafe attempt). */
async function unknownJob(f: Fixture, type: string): Promise<string> {
  const { jobId } = await f.jobs.enqueue(type, { synthetic: true });
  await t.db.update(jobRuns).set({ state: "unknown", reasonCode: "JOB_LEASE_EXPIRED_UNSAFE" }).where(eq(jobRuns.publicId, jobId));
  f.h.clock.advance(1_000);
  return jobId;
}
async function events(name: string) {
  return t.db.select().from(auditEvents).where(eq(auditEvents.eventName, name));
}
/** The upgrade gate's count query (deploy/upgrade.sh), verbatim. */
async function gateCount(): Promise<number> {
  const [rows] = await t.db.execute(sql`SELECT COUNT(*) AS n FROM job_runs WHERE state = 'unknown' AND reconciled_at IS NULL`) as unknown as [{ n: number }[]];
  return Number(rows[0]!.n);
}
const word = { confirmation: "RECONCILED" as const };

describe("job classification used by bulk reconciliation", () => {
  it("pins one housekeeping type and one external-effect type to the existing list", () => {
    expect(SUPERSEDABLE_SCHEDULED_TYPES.has(HOUSEKEEPING)).toBe(true);
    expect(jobTypeHasExternalEffect(HOUSEKEEPING)).toBe(false);
    expect(SUPERSEDABLE_SCHEDULED_TYPES.has(EXTERNAL)).toBe(false);
    expect(jobTypeHasExternalEffect(EXTERNAL)).toBe(true);
  });
});

describe("jobs.admin.reconcileMany", () => {
  it("is refused at the router for staff and needs a fresh step-up and the exact word", async () => {
    const f = fixture();
    const id = await unknownJob(f, HOUSEKEEPING);
    f.h.services.jobAdmin = f.admin as unknown as typeof f.h.services.jobAdmin;
    const caller = createCallerFactory(jobsRouter);
    const ctx = (session: ReturnType<typeof fakePrincipal>) => ({
      services: f.h.services, session, request: newRequestContext("test"), transport: { issue: () => {}, clear: () => {} },
    });
    const input = { publicIds: [id], externalSystemsChecked: false, ...word };
    await expect(caller(ctx(fakePrincipal({ role: "staff", stepUpAt: f.h.clock.now() }))).admin.reconcileMany(input))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(ctx(fakePrincipal({ role: "staff" }))).admin.awaitingReconciliation({}))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(f.admin.reconcileMany(fakePrincipal({ role: "staff", stepUpAt: f.h.clock.now() }), input))
      .rejects.toMatchObject({ code: "FORBIDDEN", reasonCode: "CAPABILITY_NOT_GRANTED" });
    await expect(f.admin.reconcileMany(fakePrincipal({ role: "admin" }), input)).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    const stale = fakePrincipal({ role: "admin", stepUpAt: new Date(f.h.clock.now().getTime() - 11 * 60_000) });
    await expect(f.admin.reconcileMany(stale, input)).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    await expect(caller(ctx(f.operator)).admin.reconcileMany({ ...input, confirmation: "reconciled" as "RECONCILED" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(f.admin.reconcileMany(f.operator, { ...input, confirmation: "RECONCILE" }))
      .rejects.toMatchObject({ reasonCode: "JOB_RECONCILE_CONFIRMATION_INVALID" });
    expect(await gateCount()).toBe(1);
    expect(await events("job.unknown.acknowledged")).toHaveLength(0);
    expect(await events("job.unknown.batch_reconciled")).toHaveLength(0);
    await expect(caller(ctx(f.operator)).admin.reconcileMany(input)).resolves.toMatchObject({ counts: { reconciled: 1 } });
  });

  it("refuses empty, over-cap, duplicate and malformed lists before any write", async () => {
    const f = fixture();
    const id = await unknownJob(f, HOUSEKEEPING);
    const base = { externalSystemsChecked: true, ...word };
    await expect(f.admin.reconcileMany(f.operator, { ...base, publicIds: [] })).rejects.toMatchObject({ code: "VALIDATION", reasonCode: "JOB_RECONCILE_BATCH_EMPTY" });
    const many = Array.from({ length: JOB_RECONCILE_BATCH_MAX + 1 }, (_, i) => `01JD${String(i).padStart(22, "0")}`);
    await expect(f.admin.reconcileMany(f.operator, { ...base, publicIds: many }))
      .rejects.toMatchObject({ reasonCode: "JOB_RECONCILE_BATCH_TOO_LARGE", details: { max: 100 } });
    await expect(f.admin.reconcileMany(f.operator, { ...base, publicIds: [id, id] })).rejects.toMatchObject({ reasonCode: "JOB_RECONCILE_BATCH_DUPLICATE" });
    await expect(f.admin.reconcileMany(f.operator, { ...base, publicIds: ["not-a-job"] })).rejects.toMatchObject({ reasonCode: "JOB_RECONCILE_BATCH_INVALID_ID" });
    expect(await gateCount()).toBe(1);
    expect(await events("job.unknown.acknowledged")).toHaveLength(0);
    expect(await events("job.unknown.batch_reconciled")).toHaveLength(0);
  });

  it("requires the attestation when any selected job has an external effect, not for housekeeping-only batches", async () => {
    const f = fixture();
    const house = await unknownJob(f, HOUSEKEEPING);
    const external = await unknownJob(f, EXTERNAL);
    await expect(f.admin.reconcileMany(f.operator, { publicIds: [house, external], externalSystemsChecked: false, ...word }))
      .rejects.toMatchObject({ code: "VALIDATION", reasonCode: "JOB_RECONCILE_ATTESTATION_REQUIRED" });
    expect(await gateCount()).toBe(2);
    expect(await events("job.unknown.acknowledged")).toHaveLength(0);
    expect(await events("job.unknown.batch_reconciled")).toHaveLength(0);
    await expect(f.admin.reconcileMany(f.operator, { publicIds: [house], externalSystemsChecked: false, ...word }))
      .resolves.toMatchObject({ counts: { reconciled: 1 } });
    await expect(f.admin.reconcileMany(f.operator, { publicIds: [external], externalSystemsChecked: true, ...word }))
      .resolves.toMatchObject({ counts: { reconciled: 1 } });
    expect(await gateCount()).toBe(0);
  });

  it("gives each item its own outcome, writes per-job events and one summary with the same batch id, and a repeat changes nothing", async () => {
    const f = fixture();
    const a = await unknownJob(f, HOUSEKEEPING);
    const b = await unknownJob(f, EXTERNAL);
    const done = await unknownJob(f, EXTERNAL);
    await f.admin.acknowledgeUnknown(f.operator, done);
    const { jobId: queued } = await f.jobs.enqueue(EXTERNAL, { synthetic: true });
    const missing = "01JD0000000000000000000099";
    const publicIds = [a, b, done, queued, missing];
    const enqueue = vi.spyOn(f.jobs, "enqueue");
    const batchRequest = newRequestContext("http");
    const first = await runWithRequestContext(batchRequest, () =>
      f.admin.reconcileMany(f.operator, { publicIds, externalSystemsChecked: true, ...word }),
    );
    expect(first.items.map((item) => [item.publicId, item.outcome])).toEqual([
      [a, "reconciled"], [b, "reconciled"], [done, "skipped_already_reconciled"], [queued, "skipped_not_unknown"], [missing, "not_found"],
    ]);
    expect(first.counts).toEqual({ requested: 5, reconciled: 2, skipped_already_reconciled: 1, skipped_not_unknown: 1, not_found: 1, failed: 0 });
    expect(await gateCount()).toBe(0);
    const [queuedRow] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, queued));
    expect(queuedRow).toMatchObject({ state: "queued", reconciledAt: null });
    const reconciledRows = await t.db.select().from(jobRuns).where(inArray(jobRuns.publicId, [a, b]));
    expect(reconciledRows.every((row) => row.payloadEnc === null)).toBe(true);
    const jobCorrelationById = new Map(reconciledRows.map((row) => [row.publicId, row.correlationId]));

    const perJob = (await events("job.unknown.acknowledged")).filter((event) => event.attributes.batch_id === first.batchId);
    expect(perJob.map((event) => event.jobId).sort()).toEqual([a, b].sort());
    expect(perJob.map((event) => event.attributes.job_type).sort()).toEqual([HOUSEKEEPING, EXTERNAL].sort());
    expect(perJob.every((event) => event.reasonCode === "JOB_RECONCILIATION_ATTESTED")).toBe(true);
    const [summary, ...extra] = await events("job.unknown.batch_reconciled");
    expect(extra).toHaveLength(0);
    expect(summary).toMatchObject({
      action: "reconcile_batch", outcome: "completed",
      attributes: { batch_id: first.batchId, external_systems_checked: true },
      safeCounts: { requested: 5, reconciled: 2, skipped_already_reconciled: 1, skipped_not_unknown: 1, not_found: 1, failed: 0, external_effect: 1, housekeeping: 1 },
    });
    expect(batchRequest.requestId).toBeTruthy();
    expect(batchRequest.traceId).toBeTruthy();
    expect(summary!.requestId).toBe(batchRequest.requestId);
    expect(first.requestId).toBe(batchRequest.requestId);
    expect(summary!.correlationId).toBeNull();
    expect(summary!.traceId).toBe(batchRequest.traceId);
    expect(perJob.every((event) => event.requestId === batchRequest.requestId)).toBe(true);
    expect(perJob.every((event) => event.traceId === batchRequest.traceId)).toBe(true);
    for (const event of perJob) {
      expect(event.correlationId).toBe(jobCorrelationById.get(event.jobId!));
    }

    const auditBefore = (await t.db.select().from(auditEvents)).length;
    const second = await f.admin.reconcileMany(f.operator, { publicIds, externalSystemsChecked: true, ...word });
    expect(second.counts).toMatchObject({ reconciled: 0, skipped_already_reconciled: 3, skipped_not_unknown: 1, not_found: 1 });
    expect(second.batchId).not.toBe(first.batchId);
    expect(await events("job.unknown.acknowledged")).toHaveLength(3);
    expect((await t.db.select().from(auditEvents)).length).toBe(auditBefore + 1);
    const rowsAfter = await t.db.select().from(jobRuns).where(inArray(jobRuns.publicId, [a, b]));
    expect(rowsAfter.map((row) => row.reconciledAt?.getTime()).sort()).toEqual(first.items.slice(0, 2).map((i) => i.reconciledAt?.getTime()).sort());
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("marks an item failed and leaves it unreconciled when its own audit write fails", async () => {
    const f = fixture();
    const a = await unknownJob(f, HOUSEKEEPING);
    const b = await unknownJob(f, HOUSEKEEPING);
    const original = f.audit.record.bind(f.audit);
    const spy = vi.spyOn(f.audit, "record").mockImplementation(async (event, tx) => {
      if (event.eventName === "job.unknown.acknowledged" && event.jobId === a) throw new Error("synthetic audit outage");
      return original(event, tx);
    });
    try {
      const result = await f.admin.reconcileMany(f.operator, { publicIds: [a, b], externalSystemsChecked: false, ...word });
      expect(result.items.map((item) => item.outcome)).toEqual(["failed", "reconciled"]);
      expect(result.counts).toMatchObject({ reconciled: 1, failed: 1 });
    } finally { spy.mockRestore(); }
    const [rowA] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, a));
    expect(rowA!.reconciledAt).toBeNull();
    expect(await gateCount()).toBe(1);
    expect((await events("job.unknown.acknowledged")).map((event) => event.jobId)).toEqual([b]);
    expect(await events("job.unknown.batch_reconciled")).toMatchObject([{ outcome: "failed", safeCounts: { failed: 1 } }]);
  });

  it("logs one structured warning per failed item with ids, batch, request id and error class only", async () => {
    const f = fixture();
    const a = await unknownJob(f, HOUSEKEEPING);
    const b = await unknownJob(f, HOUSEKEEPING);
    const locked = await unknownJob(f, HOUSEKEEPING);
    const oddCode = await unknownJob(f, HOUSEKEEPING);
    const driverError = (code: string) => Object.assign(new Error("synthetic secret SELECT 4111"), { code, sql: "select payload" });
    const original = f.audit.record.bind(f.audit);
    const spy = vi.spyOn(f.audit, "record").mockImplementation(async (event, tx) => {
      if (event.eventName === "job.unknown.acknowledged" && event.jobId === a) throw new Error("synthetic secret detail 4111");
      if (event.eventName === "job.unknown.acknowledged" && event.jobId === locked) {
        throw new Error("synthetic wrapper 4111", { cause: driverError("ER_LOCK_WAIT_TIMEOUT") });
      }
      if (event.eventName === "job.unknown.acknowledged" && event.jobId === oddCode) throw driverError("ER_lock wait; DROP 4111");
      return original(event, tx);
    });
    const warn = vi.fn();
    const logger = { ...f.h.deps.logger, warn };
    const admin = createJobsAdmin({ ...f.h.deps, audit: f.audit, jobs: f.jobs, mailer: createMailer({ ...f.h.deps, audit: f.audit, jobs: f.jobs }), logger });
    const request = newRequestContext("test", { requestId: "req_batch_test", traceId: "0af7651916cd43dd8448eb211c80319c" });
    let result!: Awaited<ReturnType<typeof admin.reconcileMany>>;
    try {
      result = await runWithRequestContext(request, () =>
        admin.reconcileMany(f.operator, { publicIds: [a, b, locked, oddCode], externalSystemsChecked: false, ...word }));
    } finally { spy.mockRestore(); }
    expect(result.counts).toMatchObject({ failed: 3, reconciled: 1 });
    expect(warn).toHaveBeenCalledTimes(3);
    const base = {
      component: "jobs.admin", batch_id: result.batchId, error_class: "Error",
      request_id: "req_batch_test", trace_id: "0af7651916cd43dd8448eb211c80319c",
    };
    expect(warn.mock.calls.map(([message]) => message)).toEqual(Array(3).fill("job reconciliation item failed"));
    expect(warn.mock.calls.map(([, context]) => context)).toEqual([
      { ...base, job_id: a },
      { ...base, job_id: locked, db_error_code: "ER_LOCK_WAIT_TIMEOUT" },
      { ...base, job_id: oddCode },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/synthetic|secret|4111|payload|SELECT|DROP|wrapper/i);
  });

  it("returns AUDIT_UNAVAILABLE with the batch id when the summary fails, keeping the items, and a repeat records a summary", async () => {
    const f = fixture();
    const a = await unknownJob(f, EXTERNAL);
    const b = await unknownJob(f, HOUSEKEEPING);
    const input = { publicIds: [a, b], externalSystemsChecked: true, ...word };
    const original = f.audit.record.bind(f.audit);
    const spy = vi.spyOn(f.audit, "record").mockImplementation(async (event, tx) => {
      if (event.eventName === "job.unknown.batch_reconciled") throw new Error("synthetic audit outage");
      return original(event, tx);
    });
    let failure: unknown;
    try {
      failure = await f.admin.reconcileMany(f.operator, input).catch((error: unknown) => error);
    } finally { spy.mockRestore(); }
    expect(failure).toMatchObject({ code: "AUDIT_UNAVAILABLE", reasonCode: "JOB_RECONCILE_SUMMARY_UNRECORDED", details: { batchId: expect.any(String) } });
    const batchId = (failure as { details: { batchId: string } }).details.batchId;
    expect(await gateCount()).toBe(0);
    const perJob = await events("job.unknown.acknowledged");
    expect(perJob).toHaveLength(2);
    expect(perJob.every((event) => event.attributes.batch_id === batchId)).toBe(true);
    expect(await events("job.unknown.batch_reconciled")).toHaveLength(0);

    const again = await f.admin.reconcileMany(f.operator, input);
    expect(again.items.map((item) => item.outcome)).toEqual(["skipped_already_reconciled", "skipped_already_reconciled"]);
    expect(await events("job.unknown.batch_reconciled")).toMatchObject([{ attributes: { batch_id: again.batchId }, safeCounts: { reconciled: 0, skipped_already_reconciled: 2 } }]);
    expect(await events("job.unknown.acknowledged")).toHaveLength(2);
  });

  it("gives the request id in the standard error envelope when the summary fails, matching the per-job events", async () => {
    const f = fixture();
    const a = await unknownJob(f, EXTERNAL);
    f.h.services.jobAdmin = f.admin as unknown as typeof f.h.services.jobAdmin;
    const request = newRequestContext("http");
    const ctx = { services: f.h.services, session: f.operator, request, transport: { issue: () => {}, clear: () => {} } };
    const original = f.audit.record.bind(f.audit);
    const spy = vi.spyOn(f.audit, "record").mockImplementation(async (event, tx) => {
      if (event.eventName === "job.unknown.batch_reconciled") throw new Error("synthetic audit outage");
      return original(event, tx);
    });
    let failure: unknown;
    try {
      failure = await runWithRequestContext(request, () => createCallerFactory(jobsRouter)(ctx).admin
        .reconcileMany({ publicIds: [a], externalSystemsChecked: true, ...word })).catch((error: unknown) => error);
    } finally { spy.mockRestore(); }
    expect(failure).toBeInstanceOf(TRPCError);
    const formatted = jobsRouter._def._config.errorFormatter({
      error: failure as TRPCError, type: "mutation", path: "admin.reconcileMany", input: undefined, ctx,
      shape: { message: "", code: -32603, data: { code: "SERVICE_UNAVAILABLE", httpStatus: 503 } },
    } as never) as { data: { safe: SafeErrorData } };
    expect(formatted.data.safe).toMatchObject({
      domainCode: "AUDIT_UNAVAILABLE", reasonCode: "JOB_RECONCILE_SUMMARY_UNRECORDED",
      requestId: request.requestId, details: { batchId: expect.any(String) },
    });
    const [perJob] = await events("job.unknown.acknowledged");
    expect(perJob!.requestId).toBe(request.requestId);
  });

  it("keeps the single action's errors and event through the shared rule", async () => {
    const f = fixture();
    const a = await unknownJob(f, EXTERNAL);
    await expect(f.admin.acknowledgeUnknown(f.operator, a)).resolves.toMatchObject({ publicId: a, state: "unknown", reconciledAt: expect.any(Date) });
    await expect(f.admin.acknowledgeUnknown(f.operator, a)).rejects.toMatchObject({ reasonCode: "JOB_RECONCILIATION_UNAVAILABLE" });
    await expect(f.admin.acknowledgeUnknown(f.operator, "01JD0000000000000000000098")).rejects.toMatchObject({ code: "NOT_FOUND" });
    const [event] = await events("job.unknown.acknowledged");
    expect(event!.attributes).not.toHaveProperty("batch_id");
  });
});

describe("jobs.admin.awaitingReconciliation and the list filter", () => {
  it("returns only unknown jobs with no reconciliation, counts by type over all, oldest first and capped", async () => {
    const f = fixture();
    const oldest = await unknownJob(f, EXTERNAL);
    const house = await unknownJob(f, HOUSEKEEPING);
    const recorded = await unknownJob(f, EXTERNAL);
    await f.admin.acknowledgeUnknown(f.operator, recorded);
    await f.jobs.enqueue(EXTERNAL, { synthetic: true });
    const view = await f.admin.awaitingReconciliation(f.operator, {});
    expect(view).toEqual({
      total: 2,
      byType: [
        { type: HOUSEKEEPING, count: 1, externalEffect: false },
        { type: EXTERNAL, count: 1, externalEffect: true },
      ].sort((x, y) => x.type.localeCompare(y.type)),
      jobs: [{ publicId: oldest, type: EXTERNAL }, { publicId: house, type: HOUSEKEEPING }],
      truncated: false, batchMax: JOB_RECONCILE_BATCH_MAX,
    });
    expect(view.total).toBe(await gateCount());
    expect(await f.admin.awaitingReconciliation(f.operator, { type: HOUSEKEEPING })).toMatchObject({ total: 1, jobs: [{ publicId: house }] });
    const listed = await f.admin.list(f.operator, { unreconciledOnly: true });
    expect(listed.items.map((item) => item.publicId).sort()).toEqual([oldest, house].sort());
    expect((await f.admin.list(f.operator, { state: "unknown" })).items).toHaveLength(3);

    for (let i = 0; i < JOB_RECONCILE_BATCH_MAX; i += 1) await unknownJob(f, HOUSEKEEPING);
    const capped = await f.admin.awaitingReconciliation(f.operator, {});
    expect(capped).toMatchObject({ total: 102, truncated: true });
    expect(capped.jobs).toHaveLength(JOB_RECONCILE_BATCH_MAX);
    expect(capped.jobs[0]).toEqual({ publicId: oldest, type: EXTERNAL });
    expect(capped.byType.reduce((sum, row) => sum + row.count, 0)).toBe(102);
    const stillAwaiting = await t.db.select().from(jobRuns).where(and(eq(jobRuns.state, "unknown")));
    expect(stillAwaiting.filter((row) => row.reconciledAt === null)).toHaveLength(102);
  });
});
