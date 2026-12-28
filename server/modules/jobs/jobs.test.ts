import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_CODE_MAIL_TEMPLATE } from "../../../shared/emailCodeMail.js";
import { MAIL_BRANDING_DEFAULT } from "../../../shared/mailBranding.js";
import { conflict, forbidden } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { getRequestContext, newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createTestDeps, fakePrincipal } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createAuditEmitter } from "../audit/emitter.js";
import { auditEvents } from "../audit/schema.js";
import { IDENTITY_MAIL_TEMPLATES } from "../identity/mail.js";
import { users } from "../identity/schema.js";
import * as brandLayout from "../mailTemplates/brandLayout.js";
import { wrapDeliveryHtmlDocument } from "../mailTemplates/sanitizer.js";
import { orderReferences, orders } from "../orders/schema.js";
import { TRASH_JOB_RETENTION_CLEANUP } from "../trash/jobNames.js";
import { unfencedPurgeRunForTests } from "../trash/ports.js";
import { createJobsAdmin } from "./admin.js";
import { customerMaintenanceNotice } from "./customerMaintenance.js";
import { createJobsModule } from "./index.js";
import { MAIL_CAPTURE, MAIL_RETRY_BASE_DELAY_MS, MAIL_RETRY_MAX_DELAY_MS, mailEngineFor, type SmtpDeliveryResult } from "./mail.js";
import { loadMailPreviewLogo } from "./mailBranding.js";
import { createMailTrashGuard, createMailTrashParticipant } from "./mailTrash.js";
import { EMAIL_CODE_DELIVERY_JOB, type MailTransportMessage } from "./mailPorts.js";
import {
  MAIL_AUDIT_COPY, MAIL_BRANDING, MAIL_MAX_ATTEMPTS, MAIL_RETAIN_CONTENT, MAIL_RETENTION_DAYS,
  MAIL_RETRY_WINDOW_HOURS, MAIL_ROUTING, MAIL_SENDER,
} from "./mailSettings.js";
import { enqueuePolicyNoticeMail, policyNoticeMailKey, registerPolicyNoticeJobs } from "./policyNoticeJobs.js";
import { computeRetryBackoff, createJobQueue, createMailer, engineFor, ensureMaintenanceGate, JOB_TYPE, MAINTENANCE_ID } from "./queue.js";
import { enqueuePaymentReceipt, PAYMENT_RECEIPT_TEMPLATE, RECEIPT_PDF_MAX_BYTES } from "./receiptMail.js";
import {
  REFUND_NOTICE_TEMPLATE_KEY, REFUND_RECONCILE_JOB, REFUND_RECONCILE_MAX_ATTEMPTS,
  registerRefundNotice, registerRefundReconciliation, type RefundReconcileContext,
} from "./refundSupport.js";
import { jobsRouter } from "./router.js";
import { customerMaintenance, jobAttempts, jobMaintenance, jobRuns, mailAttempts, mailAuditVerification, mailManualResends, mailOutbox, mailTransportAttempts } from "./schema.js";
import { startWorker } from "./worker.js";
import { factoryResetRuns } from "../factoryReset/schema.js";

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb({ schema: { factoryResetRuns, jobRuns, jobAttempts, jobMaintenance, customerMaintenance, mailOutbox, mailAttempts, mailTransportAttempts, mailManualResends, mailAuditVerification, auditEvents, users, orders, orderReferences } });
});
afterAll(async () => t?.cleanup());
beforeEach(async () => {
  for (const table of [jobAttempts, mailAttempts, mailTransportAttempts, mailManualResends, mailAuditVerification, mailOutbox, jobRuns, jobMaintenance, customerMaintenance, auditEvents, orderReferences, orders, users]) {
    await t.db.delete(table);
  }
});

const done = async () => ({ outcome: "completed" as const });
const inactiveCustomerAccess = { active: false, message: null, expectedEnd: null };
async function expireLease(jobId?: string): Promise<void> {
  await t.db.update(jobRuns).set({ leaseUntil: sql`UTC_TIMESTAMP(3) - INTERVAL 1 SECOND` })
    .where(jobId === undefined ? eq(jobRuns.state, "running") : eq(jobRuns.publicId, jobId));
}
function latch(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => { resolve = ready; });
  return { promise, resolve };
}

function fixture(profile: Parameters<typeof createTestDeps>[0] = {}, useDurableAudit = false) {
  const h = createTestDeps({ db: t.db, ...profile });
  const durableAudit = useDurableAudit ? createAuditEmitter(h.deps) : undefined;
  const core = { ...h.deps, audit: durableAudit ?? h.audit };
  const jobs = createJobQueue(core);
  const mailer = createMailer({ ...core, jobs });
  const deps = { ...core, jobs, mailer };
  const admin = createJobsAdmin(deps);
  const engine = engineFor(jobs)!;
  const mail = mailEngineFor(mailer)!;
  const operator = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
  const assertCurrent = vi.fn(async () => ({ pendingSteps: [], role: operator.role, stepUpAt: h.clock.now(), mfaVerifiedAt: h.clock.now() }));
  h.services.identity = { sessions: { assertCurrent } } as unknown as typeof h.services.identity;
  return { h, jobs, engine, mailer, mail, admin, operator, assertCurrent, durableAudit };
}

const noticePublicId = "01JD0000000000000000000001";
const reminderPublicId = "01JD0000000000000000000002";
const policyMailInput = {
  kind: "update" as const, policyVersionPublicId: noticePublicId, recipientUserId: 22,
  policyTitle: "Access policy", portalUrl: "https://portal.example.test/policies", summary: "Updated summary.",
};
const receiptInput = {
  receiptPublicId: noticePublicId, recipientUserId: 22,
  receiptNumber: "RPR-2026-000032", pdf: Buffer.from("%PDF-1.7\nPRIVATE-RECEIPT\n%%EOF"),
};

it("does not expose or manually retry a failed system-only trash retention job", async () => {
  const f = fixture();
  const kind = TRASH_JOB_RETENTION_CLEANUP;
  f.jobs.register(kind, async () => ({ outcome: "failed", retryable: true, reasonCode: "SYNTHETIC_RETRYABLE_FAILURE" }));
  const { jobId } = await f.jobs.enqueue(kind, null, { maxAttempts: 1 });
  await f.engine.execute((await f.engine.claim())!);
  const [stored] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, jobId));
  expect(stored).toMatchObject({ state: "failed", allowRetry: true });
  expect(await f.admin.detail(f.operator, jobId)).toMatchObject({ allowRetry: false });
  expect(await f.admin.list(f.operator, { type: kind })).toMatchObject({ items: [{ publicId: jobId, allowRetry: false }] });
  await expect(f.admin.retry(f.operator, jobId)).rejects.toMatchObject({ reasonCode: "JOB_RETRY_UNSAFE" });
  expect(await f.engine.claim()).toBeNull();
});

describe("Scheduled policy notice batches", () => {
  it("rolls back staged mail and progress on failure, retries with backoff, and chains a single delayed successor", async () => {
    const f = fixture();
    f.mail.registerDelivery({ findRecipient: async () => null, getLegacySender: async () => null });
    const runBatch = vi.fn<Parameters<typeof registerPolicyNoticeJobs>[1]>();
    runBatch.mockImplementation(async ({ cursor }, _claim, tx) => {
      if (cursor === null) {
        await enqueuePolicyNoticeMail(f.mailer, policyMailInput, tx);
        if (runBatch.mock.calls.length === 1) throw new Error("synthetic batch error");
      }
      return { nextCursor: cursor === null ? "22" : null };
    });
    const schedule = registerPolicyNoticeJobs({ ...f.h.deps, jobs: f.jobs }, runBatch);
    const input = { noticePublicId, revision: 1, scheduledAt: new Date(f.h.clock.now().getTime() + 60_000) };
    await expect(t.db.transaction(async (tx) => {
      await schedule(input, tx);
      throw new Error("publish rollback");
    })).rejects.toThrow("publish rollback");
    expect(await t.db.select().from(jobRuns)).toHaveLength(0);
    const first = await schedule(input);
    expect(await schedule(input)).toEqual(first);
    expect(await f.engine.claim()).toBeNull();
    f.h.clock.advance(60_000);
    await f.engine.execute((await f.engine.claim())!);
    expect(await t.db.select().from(mailOutbox)).toHaveLength(0);
    expect(await f.admin.detail(f.operator, first.jobId)).toMatchObject({ state: "queued", attempt: 1 });
    expect(await f.engine.claim()).toBeNull();
    f.h.clock.advance(5_000);
    await f.engine.execute((await f.engine.claim())!);
    expect(runBatch.mock.calls[1]?.[0]).toEqual({ noticePublicId, revision: 1, cursor: null, limit: 25 });
    expect(await t.db.select().from(mailOutbox)).toHaveLength(1);
    await f.engine.execute((await f.engine.claim())!); // mail is independently dispatched
    expect(await f.engine.claim()).toBeNull();
    f.h.clock.advance(5_000);
    await f.engine.execute((await f.engine.claim())!);
    expect(runBatch.mock.calls[2]?.[0]).toMatchObject({ cursor: "22" });
    expect(runBatch.mock.calls[2]?.[1].correlationId).toBe(runBatch.mock.calls[1]?.[1].correlationId);
    expect(await f.engine.claim()).toBeNull();
  });

  it("defers a rate-limited batch without running the writer or consuming its backoff attempts", async () => {
    const f = fixture();
    const consume = vi.spyOn(f.h.rateLimiter, "consume").mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 10 });
    const runBatch = vi.fn(async () => ({ nextCursor: null }));
    const schedule = registerPolicyNoticeJobs({ ...f.h.deps, jobs: f.jobs }, runBatch);
    await schedule({ noticePublicId, revision: 1, scheduledAt: f.h.clock.now() });
    await f.engine.execute((await f.engine.claim())!);
    expect(consume).toHaveBeenCalledWith("expensive", "jobs:policy-notice-batch", 1);
    expect(runBatch).not.toHaveBeenCalled();
    f.h.clock.advance(9_999);
    expect(await f.engine.claim()).toBeNull();
    f.h.clock.advance(1);
    const claim = (await f.engine.claim())!;
    expect(claim.job.attempt).toBe(1);
    await f.engine.execute(claim);
    expect(runBatch).toHaveBeenCalledOnce();
  });
});

describe("Outbox generation replacement", () => {
  const type = "storage.copy_order_file";
  const safeReason = "STORAGE_PROVIDER_RETRY";

  it("permits only a matching terminal failure inaccessible to generic Jobs retry", async () => {
    const f = fixture();
    f.jobs.register(type, async () => ({ outcome: "failed", reasonCode: safeReason, retryable: false }));
    const { jobId } = await f.jobs.enqueue(type, {});
    const canReplace = (expected = type) => t.db.transaction((tx) => f.admin.canReplaceFailedOutboxJob(jobId, expected, tx));
    expect(await canReplace()).toBe(false);
    const claim = (await f.engine.claim())!;
    expect(await canReplace()).toBe(false);
    await f.engine.execute(claim);
    expect(await canReplace("storage.copy_backup")).toBe(false);
    expect(await canReplace()).toBe(true);
    await expect(f.admin.retry(f.operator, jobId)).rejects.toMatchObject({ reasonCode: "JOB_RETRY_UNSAFE" });
    expect(await f.admin.detail(f.operator, jobId)).toMatchObject({ state: "failed", allowRetry: false });
  });

  it("refuses automatic retries, generically retryable failures and an expired or unknown claim without rewriting them", async () => {
    const f = fixture();
    f.jobs.register<{ ambiguous?: boolean }>(type, async ({ payload }) => payload.ambiguous
      ? { outcome: "unknown", reasonCode: "STORAGE_COPY_UNCERTAIN" }
      : { outcome: "failed", reasonCode: safeReason, retryable: true });
    const first = await f.jobs.enqueue(type, {}, { maxAttempts: 2 });
    const canReplace = (jobId: string) => t.db.transaction((tx) => f.admin.canReplaceFailedOutboxJob(jobId, type, tx));
    await f.engine.execute((await f.engine.claim())!);
    expect(await canReplace(first.jobId)).toBe(false);
    expect(await f.admin.detail(f.operator, first.jobId)).toMatchObject({ state: "queued" });
    f.h.clock.advance(2_000);
    await f.engine.execute((await f.engine.claim())!);
    expect(await canReplace(first.jobId)).toBe(false);
    expect(await f.admin.detail(f.operator, first.jobId)).toMatchObject({ state: "failed", allowRetry: true });
    const second = await f.jobs.enqueue(type, { ambiguous: true });
    await f.engine.execute((await f.engine.claim())!);
    expect(await canReplace(second.jobId)).toBe(false);
    expect(await f.admin.detail(f.operator, second.jobId)).toMatchObject({ state: "unknown" });
    const third = await f.jobs.enqueue(type, {});
    await f.engine.claim();
    await expireLease(third.jobId);
    expect(await canReplace(third.jobId)).toBe(false);
    expect(await f.admin.detail(f.operator, third.jobId)).toMatchObject({ state: "running" });
  });
});

describe("Refund reconciliation support", () => {
  const refundPublicId = "01JD0000000000000000000001";

  it("stages one delayed lookup in the refund intent transaction without retaining a provider payload", async () => {
    const f = fixture();
    const lookup = vi.fn(async () => "settled" as const);
    const enqueue = registerRefundReconciliation(f.jobs, lookup);
    expect(REFUND_RECONCILE_JOB).toMatch(JOB_TYPE);
    await expect(t.db.transaction(async (tx) => {
      await enqueue(refundPublicId, tx);
      throw new Error("intent rollback");
    })).rejects.toThrow("intent rollback");
    expect(await f.engine.claim()).toBeNull();
    const runAt = new Date(f.h.clock.now().getTime() + 120_000);
    const first = await t.db.transaction((tx) => enqueue(refundPublicId, tx, { runAt, correlationId: "refund-lookup" }));
    expect(await t.db.transaction((tx) => enqueue(refundPublicId, tx))).toEqual(first);
    expect(await f.engine.claim()).toBeNull();
    const [stored] = await t.db.select().from(jobRuns);
    expect(stored).toMatchObject({ runAt, retrySafe: true, maxAttempts: REFUND_RECONCILE_MAX_ATTEMPTS });
    expect(stored?.payloadEnc).not.toContain(refundPublicId);
    f.h.clock.advance(120_000);
    await f.engine.execute((await f.engine.claim())!);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(refundPublicId, expect.objectContaining({
      jobId: first.jobId, signal: expect.any(AbortSignal), correlationId: "refund-lookup", assertStillOwned: expect.any(Function),
    }));
    expect(await f.admin.detail(f.operator, first.jobId)).toMatchObject({ state: "completed" });
  });

  it("uses bounded backoff on inconclusive lookups and never exposes a generic retry after exhaustion", async () => {
    const f = fixture();
    const lookup = vi.fn(async () => "pending" as const);
    const enqueue = registerRefundReconciliation(f.jobs, lookup);
    const { jobId } = await t.db.transaction((tx) => enqueue(refundPublicId, tx));
    for (let attempt = 1; attempt <= REFUND_RECONCILE_MAX_ATTEMPTS; attempt += 1) {
      await f.engine.execute((await f.engine.claim())!);
      const row = await f.admin.detail(f.operator, jobId);
      expect(row).toMatchObject({ attempt, state: attempt < REFUND_RECONCILE_MAX_ATTEMPTS ? "queued" : "failed" });
      f.h.clock.advance(3_600_000);
    }
    expect(await f.engine.claim()).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(REFUND_RECONCILE_MAX_ATTEMPTS);
    expect(await f.admin.detail(f.operator, jobId)).toMatchObject({
      state: "failed", reasonCode: "REFUND_RECONCILE_EXHAUSTED", allowRetry: false,
    });
  });

  it("refuses malformed payloads and supplies a live writer fence for local settlement", async () => {
    const f = fixture();
    const publish = vi.fn();
    const lookup = vi.fn(async (_id: string, context: RefundReconcileContext) => {
      await expireLease(context.jobId);
      await t.db.transaction(async (tx) => {
        await context.assertStillOwned(tx);
        publish();
      });
      return "settled" as const;
    });
    const enqueue = registerRefundReconciliation(f.jobs, lookup);
    const malformed = await f.jobs.enqueue(REFUND_RECONCILE_JOB, { refundPublicId, unexpected: true });
    await f.engine.execute((await f.engine.claim())!);
    expect(await f.admin.detail(f.operator, malformed.jobId)).toMatchObject({ reasonCode: "REFUND_RECONCILE_INVALID_JOB" });
    expect(lookup).not.toHaveBeenCalled();
    await t.db.transaction((tx) => enqueue(refundPublicId, tx));
    const claim = (await f.engine.claim())!;
    await f.engine.execute(claim);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(claim.job.signal.aborted).toBe(true);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("Customer maintenance policy", () => {
  const immediate = { enabled: true, message: "", startsAt: null, endsAt: null, expectedVersion: 0 } as const;

  it("keeps future messages private and enforces inclusive start, exclusive end independently of worker drain", async () => {
    const f = fixture({}, true);
    const start = new Date(f.h.clock.now().getTime() + 1_000).toISOString();
    const end = new Date(f.h.clock.now().getTime() + 2_000).toISOString();
    expect(await f.admin.maintenance.customerAccess()).toEqual(inactiveCustomerAccess);
    await f.admin.setMaintenance(f.operator, { active: true, expectedActive: false });
    expect(await f.admin.maintenance.customerAccess()).toEqual(inactiveCustomerAccess);
    expect(await f.admin.setCustomerMaintenance(f.operator, { ...immediate, startsAt: start, endsAt: end, message: "  Planned servicing  " }))
      .toMatchObject({ phase: "scheduled", version: 1, message: "Planned servicing" });
    f.h.clock.advance(999);
    expect(await t.db.transaction((tx) => f.admin.maintenance.customerAccess(tx))).toEqual(inactiveCustomerAccess);
    f.h.clock.advance(1);
    expect(await t.db.transaction((tx) => f.admin.maintenance.customerAccess(tx)))
      .toEqual({ active: true, message: "Planned servicing", expectedEnd: end });
    f.h.clock.advance(1_000);
    expect(await f.admin.maintenance.customerAccess()).toEqual(inactiveCustomerAccess);
    expect(await f.admin.customerMaintenance(f.operator)).toMatchObject({ phase: "ended", version: 1 });
    expect(await f.admin.maintenanceBanner()).toMatchObject({ active: true });
    const [event] = await t.db.select().from(auditEvents).where(eq(auditEvents.eventName, "job.customer_maintenance.changed"));
    expect(event).toMatchObject({ reasonCode: "CUSTOMER_MAINTENANCE_CONFIGURED",
      attributes: { enabled: true, starts_at: start, ends_at: end } });
    expect(Object.keys(event!.attributes).sort()).toEqual(["enabled", "ends_at", "starts_at"]);
    expect(customerMaintenanceNotice(event!.attributes, "https://portal.example.test")).toEqual({
      windowLabel: `${start.slice(0, 10)} ${start.slice(11, 19)} UTC to ${end.slice(0, 10)} ${end.slice(11, 19)} UTC`,
      summary: expect.stringContaining("Check the portal for current status."),
      link: "https://portal.example.test/sign-in",
    });
  });

  it("rejects unsafe text and invalid dates, and rechecks the persisted actor and step-up before writing", async () => {
    const f = fixture();
    await expect(f.admin.setCustomerMaintenance(fakePrincipal({ role: "staff" }), immediate)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(f.admin.setCustomerMaintenance(fakePrincipal({ role: "admin" }), immediate)).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    await expect(f.admin.setCustomerMaintenance(f.operator, { ...immediate, message: "<b>Not plain text</b>" }))
      .rejects.toMatchObject({ reasonCode: "CUSTOMER_MAINTENANCE_MESSAGE_INVALID" });
    await expect(f.admin.setCustomerMaintenance(f.operator, { ...immediate, startsAt: "2026-02-30T10:00:00Z" }))
      .rejects.toMatchObject({ reasonCode: "CUSTOMER_MAINTENANCE_TIME_INVALID" });
    await expect(f.admin.setCustomerMaintenance(f.operator, { ...immediate, endsAt: f.h.clock.now().toISOString() }))
      .rejects.toMatchObject({ reasonCode: "CUSTOMER_MAINTENANCE_WINDOW_INVALID" });
    f.assertCurrent.mockResolvedValueOnce({ pendingSteps: [], role: "admin", stepUpAt: new Date(0), mfaVerifiedAt: f.h.clock.now() });
    await expect(f.admin.setCustomerMaintenance(f.operator, immediate)).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    f.assertCurrent.mockRejectedValueOnce(forbidden("SESSION_NOT_CURRENT"));
    await expect(f.admin.setCustomerMaintenance(f.operator, immediate)).rejects.toMatchObject({ reasonCode: "SESSION_NOT_CURRENT" });
    expect(await f.admin.maintenance.customerAccess()).toEqual(inactiveCustomerAccess);
    expect(f.h.audit.named("job.customer_maintenance.changed")).toHaveLength(0);
  });

  it("serializes versioned changes, fails closed on audit loss, and reads the latest policy despite an older transaction snapshot", async () => {
    const f = fixture();
    const peer = fixture();
    f.h.audit.failRecords = true;
    await expect(f.admin.setCustomerMaintenance(f.operator, immediate)).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    expect(await t.db.select().from(customerMaintenance)).toHaveLength(0);
    f.h.audit.failRecords = false;

    await t.db.transaction(async (tx) => {
      expect(await tx.select().from(customerMaintenance)).toHaveLength(0);
      const writes = await Promise.allSettled([
        f.admin.setCustomerMaintenance(f.operator, { ...immediate, message: "First" }),
        peer.admin.setCustomerMaintenance(peer.operator, { ...immediate, message: "Second" }),
      ]);
      expect(writes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(writes.find((result) => result.status === "rejected")).toMatchObject({ reason: { reasonCode: "CUSTOMER_MAINTENANCE_CHANGED" } });
      expect(await f.admin.maintenance.customerAccess(tx)).toMatchObject({ active: true, expectedEnd: null });
    }, { isolationLevel: "repeatable read" });

    const current = await f.admin.customerMaintenance(f.operator);
    expect(await f.admin.setCustomerMaintenance(f.operator, { ...immediate, message: current.message, expectedVersion: 1 }))
      .toMatchObject({ version: 1 });
    expect([...f.h.audit.named("job.customer_maintenance.changed"), ...peer.h.audit.named("job.customer_maintenance.changed")]).toHaveLength(1);
    expect(await f.admin.setCustomerMaintenance(f.operator, { ...immediate, enabled: false, expectedVersion: 1 }))
      .toMatchObject({ phase: "off", version: 2 });
    expect(await f.admin.maintenance.customerAccess()).toEqual(inactiveCustomerAccess);
  });
});

describe("MySQL durable job leases", () => {
  it("claims once across independent concurrent workers and persists the claim audit atomically", async () => {
    const f = fixture();
    const second = fixture();
    f.jobs.register("test.one", done);
    second.jobs.register("test.one", done);
    const { jobId } = await f.jobs.enqueue("test.one", { value: "example" });
    const claimed = (await Promise.all([f.engine.claim(), second.engine.claim()])).filter(Boolean);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.job).toMatchObject({ jobId, fencingToken: 1, attempt: 1 });
    const audits = [...f.h.audit.events, ...second.h.audit.events].filter(({ eventName }) => eventName === "job.claimed");
    expect(audits).toEqual([expect.objectContaining({ jobId, correlationId: jobId, outcome: "attempted" })]);
    expect([...f.h.audit.recordedInTx, ...second.h.audit.recordedInTx].every(Boolean)).toBe(true);
    expect(await t.db.select().from(jobAttempts)).toHaveLength(1);
  });

  it("uniques enqueue keys per type, rolls back caller transactions, and propagates worker correlation", async () => {
    const f = fixture();
    const handler = vi.fn(async () => {
      expect(getRequestContext()).toMatchObject({ origin: "worker", correlationId: "workflow_abc" });
      return { outcome: "completed" as const };
    });
    f.jobs.register("test.one", handler);
    f.jobs.register("test.two", done);
    const key = { idempotencyKey: "scoped-key" };
    const [a, b] = await runWithRequestContext(newRequestContext("test", { correlationId: "workflow_abc" }),
      () => Promise.all([f.jobs.enqueue("test.one", 1, key), f.jobs.enqueue("test.one", 2, key)]));
    expect(a.jobId).toBe(b.jobId);
    expect((await f.jobs.enqueue("test.two", 1, { ...key, runAt: new Date(f.h.clock.now().getTime() + 10_000) })).jobId).not.toBe(a.jobId);
    await expect(t.db.transaction(async (tx) => {
      await f.jobs.enqueue("test.one", "rolled back", { idempotencyKey: "unique" }, tx);
      throw new Error("synthetic rollback");
    })).rejects.toThrow("synthetic rollback");
    const claim = await f.engine.claim();
    await f.engine.execute(claim!);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await t.db.select().from(jobRuns)).toHaveLength(2);
  });

  it("uses lease renewal, retries an explicit safe type, and fences stale publication", async () => {
    const f = fixture();
    const fast = fixture();
    fast.jobs.register("test.safe", done, { retrySafe: true });
    f.jobs.register("test.safe", done, { retrySafe: true });
    const { jobId } = await f.jobs.enqueue("test.safe", { payload: 1 });
    const old = (await f.engine.claim())!;
    fast.h.clock.advance(120_000);
    expect(await fast.engine.reap()).toBe(0);
    const [before] = await t.db.select({ leaseUntil: jobRuns.leaseUntil }).from(jobRuns).where(eq(jobRuns.publicId, jobId));
    await t.db.update(jobRuns).set({ leaseUntil: sql`UTC_TIMESTAMP(3) + INTERVAL 10 SECOND` }).where(eq(jobRuns.publicId, jobId));
    f.h.clock.advance(120_000);
    await f.engine.heartbeat(old);
    const [renewed] = await t.db.select({ leaseUntil: jobRuns.leaseUntil }).from(jobRuns).where(eq(jobRuns.publicId, jobId));
    expect(old.job.signal.aborted).toBe(false);
    expect(Math.abs(renewed!.leaseUntil!.getTime() - before!.leaseUntil!.getTime())).toBeLessThan(10_000);
    expect(await f.engine.reap()).toBe(0);
    await expireLease(jobId);
    expect(await f.engine.reap()).toBe(1);
    expect(await f.engine.claim()).toBeNull();
    f.h.clock.advance(2_000);
    const newer = (await f.engine.claim())!;
    expect(newer.job).toMatchObject({ jobId, fencingToken: 2, attempt: 2 });
    await expect(t.db.transaction(async (tx) => {
      await old.job.assertStillOwned(tx);
      await tx.update(jobRuns).set({ reasonCode: "STALE_WRITE" }).where(eq(jobRuns.publicId, jobId));
    })).rejects.toMatchObject({ reasonCode: "JOB_LEASE_LOST" });
    expect(old.job.signal.aborted).toBe(true);
    expect(await f.engine.finish(old, { outcome: "completed" })).toBe(false);
    expect(await f.engine.finish(newer, { outcome: "completed" })).toBe(true);
    const detail = await f.admin.detail(f.operator, jobId);
    expect(detail.state).toBe("completed");
    expect(detail.attempts.map(({ state }) => state)).toEqual(["completed", "interrupted"]);
    expect(detail.reasonCode).not.toBe("STALE_WRITE");
  });

  it("marks expired unsafe jobs unknown, holds drain, and never retries an unknown even after operator attestation", async () => {
    const f = fixture();
    f.jobs.register("test.unsafe", done);
    const a = await f.jobs.enqueue("test.unsafe", null);
    const old = (await f.engine.claim())!;
    await f.admin.setMaintenance(f.operator, { active: true, expectedActive: false });
    await f.jobs.enqueue("test.unsafe", null);
    expect(await f.engine.claim()).toBeNull();
    expect(await f.admin.workerMaintenance(f.operator)).toMatchObject({ state: "draining", running: 1 });
    await expireLease(a.jobId);
    expect(await f.engine.reap()).toBe(1);
    await f.engine.heartbeat(old);
    expect(old.job.signal.aborted).toBe(true);
    expect(await f.admin.workerMaintenance(f.operator)).toMatchObject({ state: "unproved", unresolved: 1 });
    expect(await f.admin.maintenanceBanner()).toMatchObject({ active: true });
    await expect(f.admin.setMaintenance(f.operator, { active: false, expectedActive: true })).rejects.toMatchObject({ reasonCode: "JOB_DRAIN_UNPROVED" });
    await expect(f.admin.retry(f.operator, a.jobId)).rejects.toMatchObject({ code: "MAINTENANCE" });
    await f.admin.acknowledgeUnknown(f.operator, a.jobId);
    expect(await f.admin.workerMaintenance(f.operator)).toMatchObject({ state: "queue_drained", unresolved: 0 });
    await f.admin.setMaintenance(f.operator, { active: false, expectedActive: true });
    await expect(f.admin.retry(f.operator, a.jobId)).rejects.toMatchObject({ reasonCode: "JOB_RETRY_UNSAFE" });
    expect(await f.admin.detail(f.operator, a.jobId)).toMatchObject({ state: "unknown", reconciledAt: expect.any(Date) });
  });

  it("preserves uncertainty when an interrupted retry-safe job is canceled or fails after retry", async () => {
    const f = fixture();
    f.jobs.register("test.safe", async () => ({ outcome: "failed", retryable: false, reasonCode: "NEW_ATTEMPT_REJECTED" }), { retrySafe: true });
    const { jobId: canceled } = await f.jobs.enqueue("test.safe", "cancel");
    const { jobId: failed } = await f.jobs.enqueue("test.safe", "fail");
    await f.engine.claim();
    await f.engine.claim();
    await expireLease();
    expect(await f.engine.reap()).toBe(2);
    await f.admin.setMaintenance(f.operator, { active: true, expectedActive: false });
    expect(await f.admin.workerMaintenance(f.operator)).toMatchObject({ state: "unproved", unresolved: 2 });
    expect(await f.admin.cancel(f.operator, canceled)).toMatchObject({ state: "unknown" });
    expect(await f.admin.detail(f.operator, canceled)).toMatchObject({ reasonCode: "JOB_RETRY_CANCELED_UNCERTAIN" });
    await f.admin.cancel(f.operator, failed);
    await f.admin.acknowledgeUnknown(f.operator, canceled);
    await f.admin.acknowledgeUnknown(f.operator, failed);
    await f.admin.setMaintenance(f.operator, { active: false, expectedActive: true });
    const { jobId } = await f.jobs.enqueue("test.safe", "fails after interruption");
    await f.engine.claim();
    await expireLease(jobId);
    await f.engine.reap();
    f.h.clock.advance(2_000);
    await f.engine.execute((await f.engine.claim())!);
    expect(await f.admin.detail(f.operator, jobId)).toMatchObject({
      state: "unknown", reasonCode: "JOB_PRIOR_ATTEMPT_UNKNOWN",
      attempts: [{ state: "failed", reasonCode: "NEW_ATTEMPT_REJECTED" }, { state: "interrupted" }],
    });
  });

  it("does not persist a privilege-sensitive mutation when durable audit is unavailable", async () => {
    const f = fixture();
    f.jobs.register("test.one", done);
    const { jobId } = await f.jobs.enqueue("test.one", null);
    f.h.audit.failRecords = true;
    await expect(f.admin.cancel(f.operator, jobId)).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    await expect(f.admin.setMaintenance(f.operator, { active: true, expectedActive: false })).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    await expect(f.engine.claim()).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    expect((await f.admin.detail(f.operator, jobId)).state).toBe("queued");
    expect(await f.admin.isDraining()).toBe(false);
    expect(await t.db.select().from(jobAttempts)).toHaveLength(0);
  });

  it("holds the shared worker-drain lock through the caller's transaction", async () => {
    const f = fixture();
    await expect(t.db.transaction((tx) => f.admin.isDraining(tx))).rejects.toThrow("JOB_MAINTENANCE_GATE_MISSING");
    await ensureMaintenanceGate(f.h.deps);
    const gateWriteLock = () => t.db.transaction((tx) => tx.select({ id: jobMaintenance.id }).from(jobMaintenance)
      .where(eq(jobMaintenance.id, MAINTENANCE_ID)).limit(1).for("update", { noWait: true }));
    await t.db.transaction(async (tx) => {
      await expect(f.admin.isDraining(tx)).resolves.toBe(false);
      await expect(gateWriteLock()).rejects.toMatchObject({ cause: { code: "ER_LOCK_NOWAIT" } });
    });
    await expect(gateWriteLock()).resolves.toEqual([{ id: MAINTENANCE_ID }]);
    await f.admin.setMaintenance(f.operator, { active: true, expectedActive: false });
    await expect(t.db.transaction((tx) => f.admin.isDraining(tx))).resolves.toBe(true);
    await expect(f.admin.isDraining()).resolves.toBe(true);
  });

  it("writes canonically correlated audit rows, and rolls the audit row back with its caller", async () => {
    const h = createTestDeps({ db: t.db });
    const jobs = createJobQueue({ ...h.deps, audit: createAuditEmitter(h.deps) });
    const engine = engineFor(jobs)!;
    jobs.register("test.audit", done);
    jobs.registerSchedule({ name: "test.tick", type: "test.audit", everyMs: 60_000 });
    await expect(t.db.transaction(async (tx) => {
      await jobs.enqueue("test.audit", null, { correlationId: "rollback_workflow" }, tx);
      throw new Error("caller refused");
    })).rejects.toThrow("caller refused");
    expect(await t.db.select().from(auditEvents)).toHaveLength(0);
    const { jobId } = await jobs.enqueue("test.audit", null, { correlationId: "workflow_persisted" });
    await engine.execute((await engine.claim())!);
    const events = await t.db.select().from(auditEvents).where(eq(auditEvents.correlationId, "workflow_persisted"));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventName: "job.enqueued", jobId, durability: "durable" }),
      expect.objectContaining({ eventName: "job.claimed", jobId, actorRole: "system", origin: "worker" }),
      expect.objectContaining({ eventName: "job.completed", jobId, actorRole: "system", origin: "worker" }),
    ]));
    expect(events).toHaveLength(3);
  });

  it("records a routine scheduled success in the ledger and operational log without any audit events", async () => {
    const h = createTestDeps({ db: t.db });
    const info = vi.fn();
    const jobs = createJobQueue({ ...h.deps, logger: { ...h.deps.logger, info }, audit: createAuditEmitter(h.deps) });
    const engine = engineFor(jobs)!;
    jobs.register("test.scheduled", async () => ({
      outcome: "completed", safeCounts: { checked: 2, negative: -1, "unsafe.label": 9 },
    }));
    jobs.registerSchedule({ name: "test.tick", type: "test.scheduled", everyMs: 60_000 });
    await engine.scheduleTick();
    const claim = (await engine.claim())!;
    expect(await t.db.select().from(auditEvents)).toHaveLength(0);
    expect(info).not.toHaveBeenCalled();
    await engine.execute(claim);
    expect(await t.db.select().from(auditEvents)).toHaveLength(0);
    const [row] = await t.db.select().from(jobRuns);
    expect(row).toMatchObject({ publicId: claim.job.jobId, state: "completed", attempt: 1, scheduleName: "test.tick" });
    expect(await t.db.select().from(jobAttempts)).toMatchObject([{ state: "completed", safeCounts: { checked: 2 } }]);
    expect(info).toHaveBeenCalledExactlyOnceWith("scheduled job completed", {
      component: "jobs.queue", jobId: claim.job.jobId, jobType: "test.scheduled",
      scheduleName: "test.tick", scheduleSlot: row!.scheduleSlot!.toISOString(),
      correlationId: claim.job.correlationId, durationMs: expect.any(Number), safeCounts: { checked: 2 },
    });
  });

  it("writes a standalone, durable failure for a scheduled tick without enqueue or claim audit", async () => {
    const h = createTestDeps({ db: t.db });
    const jobs = createJobQueue({ ...h.deps, audit: createAuditEmitter(h.deps) });
    const engine = engineFor(jobs)!;
    jobs.register("test.scheduled", async () => ({ outcome: "failed", reasonCode: "TICK_FAILED", retryable: false }));
    jobs.registerSchedule({ name: "test.tick", type: "test.scheduled", everyMs: 60_000 });
    await engine.scheduleTick();
    const claim = (await engine.claim())!;
    await engine.execute(claim);
    const [row] = await t.db.select().from(jobRuns);
    expect(row).toMatchObject({ state: "failed", allowRetry: false });
    expect(await t.db.select().from(auditEvents)).toMatchObject([{
      eventName: "job.failed", outcome: "failed", reasonCode: "TICK_FAILED", actorRole: "system",
      jobId: claim.job.jobId, correlationId: claim.job.correlationId, durability: "durable",
      attributes: { job_type: "test.scheduled", schedule_key: "test.tick", schedule_slot: row!.scheduleSlot!.toISOString(), attempt: 1 },
    }]);
  });

  it("keeps automatic retry, subsequent claim and completion audited for a scheduled job", async () => {
    const f = fixture();
    f.jobs.register("test.scheduled", async ({ attempt }) => attempt === 1
      ? { outcome: "failed", reasonCode: "TICK_RETRY", retryable: true } : { outcome: "completed" });
    f.jobs.registerSchedule({ name: "test.tick", type: "test.scheduled", everyMs: 60_000 });
    await f.engine.scheduleTick();
    await f.engine.execute((await f.engine.claim())!);
    f.h.clock.advance(2_000);
    await f.engine.execute((await f.engine.claim())!);
    expect(f.h.audit.events.map(({ eventName, attributes }) => [eventName, attributes?.attempt])).toEqual([
      ["job.failed", 1], ["job.retry.queued", 1], ["job.claimed", 2], ["job.completed", 2],
    ]);
    expect(f.h.audit.recordedInTx).toEqual([true, true, true, true]);
  });

  it("reconciles an expired outbox claim atomically without replaying it", async () => {
    const h = createTestDeps({ db: t.db });
    const audit = createAuditEmitter(h.deps);
    const jobs = createJobQueue({ ...h.deps, audit });
    const admin = createJobsAdmin({ ...h.deps, jobs, audit });
    const engine = engineFor(jobs)!;
    jobs.register("test.outbox", done, { retrySafe: true });
    const inspect = (id: string) => t.db.transaction((tx) => admin.reconcileOutboxJob(id, tx));
    expect(await inspect("01M7WGMXNDR7EDAAKVG8XQVQYT")).toEqual({ state: "missing" });
    const { jobId } = await jobs.enqueue("test.outbox", null);
    expect(await inspect(jobId)).toEqual({ state: "queued_live" });
    const claim = (await engine.claim())!;
    expect(await t.db.transaction((tx) => admin.reconcileOutboxJob(jobId, tx, { cancelQueued: true })))
      .toEqual({ state: "running_live" });
    await expireLease(jobId);
    await expect(t.db.transaction(async (tx) => {
      expect(await admin.reconcileOutboxJob(jobId, tx)).toEqual({ state: "settled_unknown" });
      throw new Error("outbox relationship changed");
    })).rejects.toThrow("outbox relationship changed");
    expect(await t.db.select().from(jobRuns)).toMatchObject([{ state: "running" }]);
    expect(await t.db.select().from(jobAttempts)).toMatchObject([{ state: "running" }]);
    expect(await t.db.select().from(auditEvents)).toHaveLength(2);
    expect(await inspect(jobId)).toEqual({ state: "settled_unknown" });
    expect(await inspect(jobId)).toEqual({ state: "terminal", jobState: "unknown" });
    expect(await engine.finish(claim, { outcome: "completed" })).toBe(false);
    expect(await t.db.select().from(jobRuns)).toMatchObject([{
      state: "unknown", reasonCode: "JOB_LEASE_EXPIRED", leaseUntil: null, allowRetry: false,
    }]);
    expect(await t.db.select().from(jobAttempts)).toMatchObject([{
      state: "interrupted", reasonCode: "JOB_LEASE_EXPIRED",
    }]);
    expect(await t.db.select().from(auditEvents)).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventName: "job.lease.expired", jobId, actorRole: "system", durability: "durable" }),
      expect.objectContaining({ eventName: "job.unknown", jobId, actorRole: "system", durability: "durable" }),
    ]));
  });

  it("cancels queued outbox jobs without erasing uncertain effects from earlier attempts", async () => {
    const f = fixture();
    f.jobs.register("test.outbox", done, { retrySafe: true });
    const cancel = (id: string) => t.db.transaction((tx) => f.admin.reconcileOutboxJob(id, tx, { cancelQueued: true }));
    const plain = await f.jobs.enqueue("test.outbox", null);
    f.h.audit.failRecords = true;
    await expect(cancel(plain.jobId)).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    f.h.audit.failRecords = false;
    expect(await cancel(plain.jobId)).toEqual({ state: "canceled_queued" });
    expect(await cancel(plain.jobId)).toEqual({ state: "terminal", jobState: "canceled" });
    const interrupted = await f.jobs.enqueue("test.outbox", null);
    await f.engine.claim();
    await expireLease(interrupted.jobId);
    expect(await f.engine.reap()).toBe(1);
    expect(await cancel(interrupted.jobId)).toEqual({ state: "canceled_queued" });
    expect(await cancel(interrupted.jobId)).toEqual({ state: "terminal", jobState: "unknown" });
    expect(await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, interrupted.jobId))).toMatchObject([{
      state: "unknown", reasonCode: "JOB_RETRY_CANCELED_UNCERTAIN", payloadEnc: null, interruptionPending: false,
    }]);
    expect(f.h.audit.named("job.canceled")).toMatchObject([
      { jobId: plain.jobId, actor: { role: "system" } },
      { jobId: interrupted.jobId, actor: { role: "system" } },
    ]);
  });

  it("rejects wrong roles, remediation sessions, missing or future step-up, and bad pagination", async () => {
    const f = fixture();
    await expect(f.admin.list(fakePrincipal({ role: "staff" }), {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(f.admin.list(fakePrincipal({ role: "admin", state: "remediation" }), {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(f.admin.setMaintenance(fakePrincipal({ role: "admin" }), { active: true, expectedActive: false })).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    const future = fakePrincipal({ role: "admin", stepUpAt: new Date(f.h.clock.now().getTime() + 60_000) });
    await expect(f.admin.capture(future, "not-a-public-id")).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    await expect(f.admin.list(f.operator, { limit: 101 })).rejects.toMatchObject({ reasonCode: "INVALID_PAGE_LIMIT" });
    expect(f.h.audit.named("job.admin.denied")).toHaveLength(4);
  });

  it("enforces router validation and keeps the public maintenance response free of operational details", async () => {
    const f = fixture();
    f.h.services.jobAdmin = {
      ...f.admin, startWorker: async () => { throw new Error("unexpected worker start"); },
      registerMailTransport: () => {}, registerMailTemplateStore: () => {},
      hasSecurityMailRoute: async () => false, sendSecurityNoticeNow: async () => "not_configured",
      getBuiltinMailTemplates: () => [], getMailSenderIdentity: async () => null, getMailReadiness: async () => ({ ready: false }),
      getEmailCodeMailReadiness: async () => ({ ready: false }),
      enqueueEmailCode: async () => { throw new Error("unexpected e-mail code enqueue"); },
      purgeEmailCode: async () => {},
    };
    const caller = createCallerFactory(jobsRouter);
    const publicContext = {
      services: f.h.services, request: newRequestContext("test"),
      transport: { issue: () => {}, clear: () => {} },
    };
    await expect(caller({ ...publicContext, session: null }).admin.list({})).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller({ ...publicContext, session: f.operator }).admin.detail({ publicId: "invalid" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await f.admin.setMaintenance(f.operator, { active: true, expectedActive: false });
    expect(await caller({ ...publicContext, session: null }).maintenanceBanner()).toEqual({
      active: true, message: "Maintenance is in progress. Some operations are temporarily unavailable.", factoryReset: null,
    });
    const anonymous = caller({ ...publicContext, session: null });
    const operator = caller({ ...publicContext, session: f.operator });
    const endAll = vi.fn(async () => ({ ended: 3 }));
    f.h.services.identity.sessions.endAllCustomers = endAll;
    expect(await anonymous.maintenance.customerAccess()).toEqual(inactiveCustomerAccess);
    await expect(anonymous.admin.customerMaintenance()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(operator.admin.endCustomerSessions()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(endAll).not.toHaveBeenCalled();
    await f.admin.setCustomerMaintenance(f.operator, { enabled: true, startsAt: null, endsAt: null,
      message: "Planned work", expectedVersion: 0 });
    expect(await anonymous.maintenance.customerAccess()).toEqual({ active: true, message: "Planned work", expectedEnd: null });
    await expect(anonymous.admin.endCustomerSessions()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller({ ...publicContext, session: fakePrincipal({ role: "admin" }) }).admin.endCustomerSessions())
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(endAll).not.toHaveBeenCalled();
    expect(await operator.admin.endCustomerSessions()).toEqual({ ended: 3 });
    expect(endAll).toHaveBeenCalledExactlyOnceWith(f.operator, { reasonCode: "CUSTOMER_MAINTENANCE" });
  });

  it("permits one manual attempt after exhausted retryable failure, without resetting the fence", async () => {
    const f = fixture();
    f.jobs.register("test.rejected", async () => ({ outcome: "failed", reasonCode: "REJECTED", retryable: true }));
    const { jobId } = await f.jobs.enqueue("test.rejected", null, { maxAttempts: 1 });
    await f.engine.execute((await f.engine.claim())!);
    expect(await f.admin.detail(f.operator, jobId)).toMatchObject({ state: "failed", allowRetry: true, attempt: 1 });
    await f.admin.retry(f.operator, jobId);
    const retried = (await f.engine.claim())!;
    expect(retried.job).toMatchObject({ jobId, attempt: 2, fencingToken: 2 });
  });

  it("single-fires a slot across schedulers and skips missed slots after drain", async () => {
    const a = fixture();
    const b = fixture();
    for (const f of [a, b]) {
      f.jobs.register("test.scheduled", done);
      f.jobs.registerSchedule({ name: "test.every_minute", type: "test.scheduled", everyMs: 60_000 });
    }
    await Promise.all([a.engine.scheduleTick(), b.engine.scheduleTick()]);
    await a.admin.setMaintenance(a.operator, { active: true, expectedActive: false });
    a.h.clock.advance(300_000);
    b.h.clock.advance(300_000);
    await Promise.all([a.engine.scheduleTick(), b.engine.scheduleTick()]);
    expect(await t.db.select().from(jobRuns)).toHaveLength(1);
    await a.admin.setMaintenance(a.operator, { active: false, expectedActive: true });
    await Promise.all([a.engine.scheduleTick(), b.engine.scheduleTick()]);
    expect(await t.db.select().from(jobRuns)).toHaveLength(2);
  });

  it("waits for cooperative active work before worker stop resolves", async () => {
    const f = fixture();
    const started = latch();
    const release = latch();
    f.jobs.register("test.active", async () => {
      started.resolve();
      await release.promise;
      return { outcome: "completed" };
    });
    await f.jobs.enqueue("test.active", null);
    const worker = startWorker(f.engine);
    try {
      await started.promise;
      let settled = false;
      const stop = worker.stop().finally(() => { settled = true; });
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      release.resolve();
      await stop;
      expect((await f.admin.list(f.operator, {})).items[0]?.state).toBe("completed");
    } finally {
      release.resolve();
      await worker.stop();
    }
  });

  it("refuses to confirm shutdown and marks still-unsettled work unknown", async () => {
    const f = fixture();
    const started = latch();
    const release = latch();
    const returned = latch();
    let signal: AbortSignal | undefined;
    f.jobs.register("test.stubborn", async (job) => {
      signal = job.signal;
      started.resolve();
      await release.promise;
      returned.resolve();
      return { outcome: "completed" };
    });
    const { jobId } = await f.jobs.enqueue("test.stubborn", null);
    const worker = startWorker(f.engine, { grace: 20, abort: 100 });
    try {
      await started.promise;
      await expect(worker.stop()).rejects.toMatchObject({ reasonCode: "WORKER_STOP_UNPROVED" });
      expect(signal?.aborted).toBe(true);
      // stop() may reject before the interrupt transaction commits; the product guarantees
      // the unknown marking, not its ordering relative to the rejection.
      await vi.waitFor(async () => expect(await f.admin.detail(f.operator, jobId)).toMatchObject({ state: "unknown" }), { timeout: 2000 });
    } finally {
      release.resolve();
      await returned.promise;
    }
  });
});

describe("MySQL transactional mail outbox", () => {
  const sender = { fromAddress: "legacy@example.test", fromName: "ReadyPackets" };
  const input = {
    template: "test.mail", to: { userId: 22 },
    vars: { link: "https://portal.example.test/preview-only", name: "<img onerror=example>" }, idempotencyKey: "mail-key",
  };
  function setDelivery(f: ReturnType<typeof fixture>, outcome: SmtpDeliveryResult["outcome"], retryable?: boolean,
    options: Pick<Parameters<typeof f.mail.registerDelivery>[0], "trashGuard" | "emailCodeGuard"> & { isConfigured?: () => Promise<boolean> } = {}) {
    const send = vi.fn(async (message: MailTransportMessage): Promise<SmtpDeliveryResult> =>
      message.beforeHandoff && !await message.beforeHandoff() ? { outcome: "rejected" } : { outcome, retryable });
    const findRecipient = vi.fn(async (): Promise<{
      email: string; status: string; emailVerified: boolean; firstName?: string; preferredName?: string | null;
    }> => ({ email: "current@example.test", status: "active", emailVerified: true }));
    f.mail.registerDelivery({ findRecipient, getLegacySender: async () => sender,
      trashGuard: options.trashGuard, emailCodeGuard: options.emailCodeGuard });
    f.mail.registerMailTransport({ key: "smtp", isConfigured: options.isConfigured ?? (async () => true), send });
    f.mailer.registerTemplate({
      key: "test.mail", vars: ["link", "name"], sensitiveVars: ["link"],
      subject: () => "Test notification", text: ({ name, link }) => `${name}\n${link}`,
    });
    return { send, findRecipient };
  }

  function emailCodeFixture(outcome: SmtpDeliveryResult["outcome"] = "accepted") {
    const f = fixture({ config: { deploymentProfile: "development" } });
    const guard = {
      canDeliverEmailCode: vi.fn(async (_input: { issueId: string; userId: number; recipientAddress: string }) => true),
      retireEmailCodeDelivery: vi.fn(async (_input: { issueId: string; userId: number }) => undefined),
    };
    const { send, findRecipient } = setDelivery(f, outcome, true, { emailCodeGuard: guard });
    f.mailer.registerTemplate({
      key: EMAIL_CODE_MAIL_TEMPLATE, vars: ["name", "code", "minutes"], sensitiveVars: ["code"],
      subject: () => "Synthetic code", text: ({ name, code, minutes }) => `Hello ${name}. Code: ${code}. Expires in ${minutes} minutes.`,
    });
    const issue = { issueId: ulid(), userId: 22, name: "Synthetic User", code: "741026", minutes: 10,
      expiresAt: new Date(f.h.clock.now().getTime() + 600_000) };
    const enqueue = () => t.db.transaction((tx) => f.mail.enqueueEmailCode(issue, tx));
    return { ...f, ...guard, send, findRecipient, issue, enqueue };
  }

  it("prioritizes the reserved built-in, seals the code separately, and persists no captured or retained content", async () => {
    const f = emailCodeFixture();
    const override = vi.fn(async () => null);
    f.mail.registerMailTemplateStore({ resolve: override });
    await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
    const auditTo = "audit@example.test";
    await f.h.settings.set(MAIL_AUDIT_COPY.key, { enabled: true, address: auditTo });
    await t.db.insert(mailAuditVerification).values({
      id: 1, addressHash: f.h.deps.crypto.blindIndex(auditTo, "mail.audit_copy.address"), verifiedAt: f.h.clock.now(),
    });
    await f.mailer.enqueue(input);
    override.mockClear();
    await expect(f.mailer.enqueue({ ...input, template: EMAIL_CODE_MAIL_TEMPLATE })).rejects.toMatchObject({
      reasonCode: "INVALID_MAIL_INPUT",
    });
    await expect(f.mail.getEmailCodeMailReadiness()).resolves.toEqual({ ready: true });
    await f.enqueue();
    await f.enqueue();
    const [row] = await t.db.select().from(mailOutbox).where(eq(mailOutbox.template, EMAIL_CODE_MAIL_TEMPLATE));
    const plaintext = f.h.deps.crypto.decrypt(row!.payloadEnc!, `mail_outbox.email_code_payload_enc:${row!.publicId}`);
    expect(JSON.parse(plaintext)).toMatchObject({ to: { userId: 22 }, vars: { code: f.issue.code } });
    expect(plaintext).not.toContain("current@example.test");
    expect(() => f.h.deps.crypto.decrypt(row!.payloadEnc!, `mail_outbox.payload_enc:${row!.publicId}`)).toThrow();
    const claim = (await f.engine.claim())!;
    expect(claim.job).toMatchObject({ type: EMAIL_CODE_DELIVERY_JOB, payload: { mailId: row!.publicId, generation: 1 } });
    expect(Object.keys(claim.job.payload as object).sort()).toEqual(["generation", "mailId"]);
    f.canDeliverEmailCode.mockImplementationOnce(async () => {
      const [sending] = await t.db.select().from(mailOutbox).where(eq(mailOutbox.id, row!.id));
      expect(sending).toMatchObject({ state: "sending", payloadEnc: null });
      return true;
    });
    await f.engine.execute(claim);
    expect(override).not.toHaveBeenCalled();
    expect(f.canDeliverEmailCode).toHaveBeenCalledExactlyOnceWith({
      issueId: f.issue.issueId, userId: 22, recipientAddress: "current@example.test",
    });
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      to: "current@example.test", text: expect.stringContaining(f.issue.code),
      html: expect.stringContaining(brandLayout.MAIL_SHELL_MARKER),
    }));
    const [accepted] = await t.db.select().from(mailOutbox).where(eq(mailOutbox.id, row!.id));
    expect(accepted).toMatchObject({ state: "accepted", payloadEnc: null, contentEnc: null, captureEnc: null });
    expect(await f.admin.listMail(f.operator, {})).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ publicId: row!.publicId, canResend: false, canViewContent: false, canViewCapture: false }),
    ]) });
    await expect(f.admin.mailContent(f.operator, row!.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(f.retireEmailCodeDelivery).not.toHaveBeenCalled();
    expect((await f.engine.claim())?.job.type).toBe("jobs.mail.deliver");
  });

  it("fails closed if the registered built-in is missing and refuses an oversized issue window", async () => {
    const f = fixture();
    setDelivery(f, "accepted");
    const known = emailCodeFixture();
    const resolve = vi.fn(async () => null);
    f.mail.registerMailTemplateStore({ resolve });
    await expect(f.mail.getEmailCodeMailReadiness()).resolves.toEqual({ ready: false });
    await expect(t.db.transaction((tx) => f.mail.enqueueEmailCode(known.issue, tx)))
      .rejects.toMatchObject({ reasonCode: "INVALID_MAIL_INPUT" });
    expect(resolve).not.toHaveBeenCalled();
    const tooLate = { ...known.issue, expiresAt: new Date(known.issue.expiresAt.getTime() + 1) };
    await expect(t.db.transaction((tx) => known.mail.enqueueEmailCode(tooLate, tx)))
      .rejects.toMatchObject({ reasonCode: "INVALID_MAIL_EXPIRY" });
    expect(await t.db.select().from(mailOutbox)).toHaveLength(0);
  });

  it.each(["capture", "expired", "deadline during provider authorization", "changed issuance or mailbox", "unverified", "no route"] as const)(
    "refuses %s, scrubs the encrypted code and retires the issuance",
    async (reason) => {
      const f = emailCodeFixture();
      await f.enqueue();
      if (reason === "capture") {
        await f.h.settings.set(MAIL_CAPTURE.key, true);
        await expect(f.mail.getEmailCodeMailReadiness()).resolves.toEqual({ ready: false });
      } else if (reason === "expired") {
        f.h.clock.advance(600_000);
      } else if (reason === "deadline during provider authorization") {
        f.canDeliverEmailCode.mockImplementationOnce(async () => { f.h.clock.advance(600_000); return true; });
      } else if (reason === "changed issuance or mailbox") {
        f.canDeliverEmailCode.mockResolvedValueOnce(false);
      } else if (reason === "unverified") {
        f.findRecipient.mockResolvedValueOnce({ email: "current@example.test", status: "active", emailVerified: false });
      } else {
        await f.h.settings.set(MAIL_ROUTING.key, { primary: "graph", secondary: "none" });
        await expect(f.mail.getEmailCodeMailReadiness()).resolves.toEqual({ ready: false });
      }
      const submission = vi.fn();
      f.send.mockImplementation(async (message) => {
        if (await message.beforeHandoff?.()) submission();
        return { outcome: "rejected" };
      });
      await f.engine.execute((await f.engine.claim())!);
      expect(submission).not.toHaveBeenCalled();
      if (reason === "capture" || reason === "no route") expect(f.send).not.toHaveBeenCalled();
      const [row] = await t.db.select().from(mailOutbox);
      expect(row).toMatchObject({ state: "failed", payloadEnc: null, contentEnc: null, captureEnc: null });
      expect(f.retireEmailCodeDelivery).toHaveBeenCalledExactlyOnceWith({ issueId: f.issue.issueId, userId: 22 });
    },
  );

  it("retires a failed handoff without retry, failover or manual resend and purges canceled payloads", async () => {
    const f = emailCodeFixture("rejected");
    const secondary = vi.fn(async () => ({ outcome: "accepted" as const }));
    f.mail.registerMailTransport({ key: "graph", isConfigured: async () => true, send: secondary });
    await f.h.settings.set(MAIL_ROUTING.key, { primary: "smtp", secondary: "graph" });
    const approvals: boolean[] = [];
    f.send.mockImplementationOnce(async (message) => {
      approvals.push(await message.beforeHandoff!(), await message.beforeHandoff!());
      return { outcome: "rejected", retryable: true };
    });
    await f.enqueue();
    const claim = (await f.engine.claim())!;
    await f.engine.execute(claim);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(approvals).toEqual([true, false]);
    expect(secondary).not.toHaveBeenCalled();
    expect(f.retireEmailCodeDelivery).toHaveBeenCalledTimes(1);
    await expect(f.admin.retry(f.operator, claim.job.jobId)).rejects.toMatchObject({ reasonCode: "JOB_RETRY_UNSAFE" });
    const [row] = await t.db.select().from(mailOutbox);
    await expect(f.admin.resend(f.operator, row!.publicId)).rejects.toMatchObject({ reasonCode: "MAIL_RESEND_UNSAFE" });
    const queued = { ...f.issue, issueId: ulid() };
    await t.db.transaction((tx) => f.mail.enqueueEmailCode(queued, tx));
    await t.db.transaction((tx) => f.mail.purgeEmailCode(queued.issueId, tx));
    await f.engine.execute((await f.engine.claim())!);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(await t.db.select().from(mailOutbox).where(eq(mailOutbox.state, "canceled")))
      .toEqual([expect.objectContaining({ payloadEnc: null })]);
  });

  it.each([false, true])("brands shipped mail and keeps the audit copy independent (copy fallback: %s)", async (fallback) => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted");
    const auditTo = "audit@example.test";
    await f.h.settings.set(MAIL_BRANDING.key, { ...MAIL_BRANDING_DEFAULT, logoDelivery: "embedded" });
    await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
    await f.h.settings.set(MAIL_AUDIT_COPY.key, { enabled: true, address: auditTo });
    await t.db.insert(mailAuditVerification).values({
      id: 1, addressHash: f.h.deps.crypto.blindIndex(auditTo, "mail.audit_copy.address"), verifiedAt: f.h.clock.now(),
    });
    await enqueuePaymentReceipt(f.mailer, { ...receiptInput, projectName: "Ice Queen" });
    const renderBrandedMail = brandLayout.renderBrandedMail;
    const renderer = fallback ? vi.spyOn(brandLayout, "renderBrandedMail").mockImplementation((message) => {
      if (message.text.includes("[REDACTED]")) throw new Error("Synthetic masked renderer failure");
      return renderBrandedMail(message);
    }) : undefined;
    try {
      await f.engine.execute((await f.engine.claim())!);
    } finally {
      renderer?.mockRestore();
    }
    expect(send).toHaveBeenCalledTimes(2);
    const [recipient, copy] = send.mock.calls.map(([message]) => message);
    for (const message of fallback ? [recipient] : [recipient, copy]) {
      expect(message?.html).toContain(brandLayout.MAIL_SHELL_MARKER);
      expect(message?.html).toContain(`cid:${brandLayout.MAIL_LOGO_CID}`);
      expect(message?.text).toContain("Ready Packets Consulting LLC");
      expect(message?.inlineImages).toEqual([expect.objectContaining({
        cid: brandLayout.MAIL_LOGO_CID, contentType: "image/png", content: expect.any(Buffer),
      })]);
    }
    expect(recipient?.attachments).toHaveLength(1);
    expect(recipient?.html).toContain("Open Receipts in ReadyPackets");
    expect(copy?.attachments).toBeUndefined();
    if (fallback) {
      expect(copy?.html).not.toContain(brandLayout.MAIL_SHELL_MARKER);
      expect(copy?.inlineImages).toBeUndefined();
    }
    expect(copy?.html).not.toMatch(/Ice Queen|RPR-2026-000032|tab=receipts/);
    const [row] = await t.db.select().from(mailOutbox);
    const retained = await f.admin.mailContent(f.operator, row!.publicId);
    expect(retained.html).toBe(copy?.html);
    expect(retained).not.toHaveProperty("inlineImages");
  });

  it("sends the original HTML and text byte-for-byte when disabled or when the renderer throws", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted");
    const key = "custom.synthetic";
    const html = wrapDeliveryHtmlDocument("<p>Synthetic test only.</p>");
    const bare = { html, text: "Synthetic test only.", subject: "Synthetic subject" };
    f.mail.registerMailTemplateStore({ resolve: async (requested) => requested === key
      ? { key, vars: [], render: () => bare } : null });
    const warn = vi.spyOn(f.h.deps.logger, "warn");
    const renderer = vi.spyOn(brandLayout, "renderBrandedMail");
    try {
      await f.h.settings.set(MAIL_BRANDING.key, { ...MAIL_BRANDING_DEFAULT, enabled: false });
      await f.mailer.enqueue({ ...input, template: key, vars: {}, idempotencyKey: "branding-off" });
      await f.engine.execute((await f.engine.claim())!);
      expect(renderer).not.toHaveBeenCalled();
      await f.h.settings.set(MAIL_BRANDING.key, { ...MAIL_BRANDING_DEFAULT, logoDelivery: "embedded" });
      renderer.mockImplementationOnce(() => { throw new Error("Synthetic failure with private details"); });
      await f.mailer.enqueue({ ...input, template: key, vars: {}, idempotencyKey: "branding-throws" });
      await f.engine.execute((await f.engine.claim())!);
      const [first, second] = send.mock.calls.map(([message]) => message);
      for (const message of [first, second]) {
        expect({ html: message?.html, text: message?.text, subject: message?.subject }).toEqual(bare);
        expect(message?.inlineImages).toBeUndefined();
      }
      expect(warn).toHaveBeenCalledWith("mail.branding.fallback", {
        mailId: expect.any(String), correlationId: expect.any(String), template: key, reasonCode: "MAIL_BRANDING_RENDER_FAILED",
      });
    } finally {
      warn.mockRestore();
      renderer.mockRestore();
    }
  });

  it("allows an inert same-session preview and scopes a rate-limited test send to the verified caller", async () => {
    const f = fixture();
    const { send, findRecipient } = setDelivery(f, "accepted");
    const getUser = vi.fn(async () => ({ role: "admin", status: "active", emailVerified: false }));
    f.h.services.identity.getUser = getUser as unknown as typeof f.h.services.identity.getUser;
    const result = await f.admin.previewMailBranding(f.operator, MAIL_BRANDING_DEFAULT, "button");
    const preview = await f.admin.readMailBrandingPreview(f.operator, result.previewId);
    expect(preview).toContain(brandLayout.MAIL_SHELL_MARKER);
    expect(preview).toContain("data:image/png;base64,");
    expect(preview).not.toMatch(/href=|@font-face|https?:\/\//u);
    expect(await f.admin.readMailBrandingPreview({ ...f.operator, sessionId: ulid() }, result.previewId)).toBeNull();
    await expect(f.admin.sendMailBrandingTest(f.operator, "button")).rejects.toMatchObject({ reasonCode: "MAIL_TEST_RECIPIENT_UNAVAILABLE" });
    getUser.mockResolvedValue({ role: "admin", status: "active", emailVerified: true });
    f.h.rateLimiter.blocked.add(`expensive:mail.branding.send_test:${f.operator.userId}`);
    await expect(f.admin.sendMailBrandingTest(f.operator, "button")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    f.h.rateLimiter.blocked.clear();
    await expect(f.admin.sendMailBrandingTest(f.operator, "button")).resolves.toEqual({ queued: true });
    await f.engine.execute((await f.engine.claim())!);
    expect(findRecipient).toHaveBeenCalledWith(f.operator.userId);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      to: "current@example.test", subject: "[TEST] ReadyPackets e-mail branding", html: expect.stringContaining(brandLayout.MAIL_SHELL_MARKER),
    });
    expect(f.h.audit.named("mail.branding.test_sent")).toHaveLength(1);
  });

  it("delivers branded activation mail even if the recipient's stored name contains an off-origin URL", async () => {
    const f = fixture();
    const { send, findRecipient } = setDelivery(f, "accepted");
    f.mailer.registerTemplate(IDENTITY_MAIL_TEMPLATES.find(({ key }) => key === "auth.invitation")!);
    const name = "https://outside.example.test/name?a=1&b=2";
    const link = `${f.h.config.canonicalOrigin}/choose-password`;
    findRecipient.mockResolvedValue({ email: "current@example.test", status: "active", emailVerified: true, preferredName: name });
    await f.mailer.enqueue({ template: "auth.invitation", to: { userId: 22 }, vars: { name, link }, idempotencyKey: "activation-provenance" });
    await f.engine.execute((await f.engine.claim())!);
    const delivered = send.mock.calls[0]?.[0];
    expect(delivered?.html).toContain(`href="${link}"`);
    expect(delivered?.html).toContain(brandLayout.MAIL_SHELL_MARKER);
    expect(Array.from(delivered?.html.matchAll(/<a\s[^>]*\bhref="([^"]+)"/gu) ?? [], ([, href]) => href)).toEqual([
      link, `${f.h.deps.config.canonicalOrigin}/`,
    ]);
    expect(delivered?.html).toContain("https://outside.example.test/name?a=1&amp;b=2");
    expect(delivered?.text).toContain(name);
    expect(delivered?.text.split("\n")).toContain(link);
  });

  it("repairs legacy recipient and order selectors in the bounded expiry job and then scrubs on trash", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted", undefined, { trashGuard: createMailTrashGuard(f.h.deps) });
    const now = f.h.clock.now();
    const [owner] = await t.db.insert(users).values({
      publicId: ulid(), role: "customer", status: "active", emailEnc: "synthetic",
      emailIndex: f.h.deps.crypto.blindIndex("legacy-owner@example.test", "users.email"),
      nameEnc: "synthetic", createdAt: now, updatedAt: now,
    });
    const orderPublicId = ulid();
    const [order] = await t.db.insert(orders).values({
      publicId: orderPublicId, reference: "RP-TEST-LEGACY", ownerUserId: Number(owner.insertId), projectName: "Synthetic order",
      workflowVersionId: 1, statusKey: "received", subtotalMinor: 0, totalMinor: 0, currency: "USD", createdAt: now, updatedAt: now,
    });
    const to = { address: "legacy-owner@example.test" };
    const vars = { name: "Legacy owner", link: `${f.h.config.canonicalOrigin}/orders/${orderPublicId}` };
    await f.mailer.enqueue({ ...input, to, vars });
    const [row] = await t.db.select().from(mailOutbox);
    await t.db.update(mailOutbox).set({ state: "held", orderId: null, recipientAccountId: null,
      payloadEnc: f.h.deps.crypto.encrypt(JSON.stringify({ to, vars }), `mail_outbox.payload_enc:${row!.publicId}`),
    }).where(eq(mailOutbox.id, row!.id));
    await f.engine.execute((await f.engine.claim())!); // Original delivery ledger entry finds the row held.
    await f.jobs.enqueue("jobs.mail.expire", null);
    await f.engine.execute((await f.engine.claim())!);
    expect((await t.db.select().from(mailOutbox))[0]).toMatchObject({
      orderId: Number(order.insertId), recipientAccountId: Number(owner.insertId), state: "held",
    });
    await t.db.transaction((tx) => createMailTrashParticipant(f.h.deps).onTrashedInTx!(tx, {
      kind: "order", id: Number(order.insertId), publicId: orderPublicId, batchId: ulid(),
    }, { kind: "system", job: "test.trash" }));
    expect((await t.db.select().from(mailOutbox))[0]).toMatchObject({ state: "failed", payloadEnc: null });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([false, true])("never dispatches old unbound mail after purge (address registered again: %s)", async (reregistered) => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted", undefined, { trashGuard: createMailTrashGuard(f.h.deps) });
    const to = { address: "recycled@example.test" };
    await f.mailer.enqueue({ ...input, to });
    const [row] = await t.db.select().from(mailOutbox);
    await t.db.update(mailOutbox).set({
      payloadEnc: f.h.deps.crypto.encrypt(JSON.stringify({ to, vars: input.vars }), `mail_outbox.payload_enc:${row!.publicId}`),
    }).where(eq(mailOutbox.id, row!.id));
    f.h.clock.advance(1_000);
    const now = f.h.clock.now();
    await t.db.insert(users).values({
      publicId: ulid(), role: "customer", status: "suspended", emailEnc: "erased",
      emailIndex: f.h.deps.crypto.blindIndex("deleted-synthetic@tombstone.invalid", "users.email"),
      nameEnc: "erased", createdAt: row!.createdAt, updatedAt: now, purgedAt: now,
    });
    if (reregistered) {
      await t.db.insert(users).values({
        publicId: ulid(), role: "customer", status: "active", emailEnc: "synthetic",
        emailIndex: f.h.deps.crypto.blindIndex(to.address, "users.email"),
        nameEnc: "synthetic", createdAt: now, updatedAt: now,
      });
    }
    await f.engine.execute((await f.engine.claim())!);
    expect(send).not.toHaveBeenCalled();
    expect((await t.db.select().from(mailOutbox))[0]).toMatchObject({
      recipientAccountId: null, payloadEnc: null, state: "failed", reasonCode: "MAIL_SCOPE_UNAVAILABLE",
    });
  });

  it.each(["capture", "content"] as const)("hides and scrubs unbound historical %s after purge, keeping its delivery outcome", async (kind) => {
    const f = fixture({ config: { deploymentProfile: "development" } });
    setDelivery(f, "accepted", undefined, { trashGuard: createMailTrashGuard(f.h.deps) });
    if (kind === "capture") await f.h.settings.set(MAIL_CAPTURE.key, true);
    else {
      await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
      await f.h.settings.set(MAIL_RETENTION_DAYS.key, 30);
    }
    const to = { address: "historical@example.test" };
    await f.mailer.enqueue({ ...input, to });
    await f.mailer.enqueue({ ...input, to, idempotencyKey: "mail-key-modern" });
    await f.engine.execute((await f.engine.claim())!);
    await f.engine.execute((await f.engine.claim())!);
    const [legacy, modern] = await t.db.select().from(mailOutbox).orderBy(mailOutbox.id);
    const state = kind === "capture" ? "captured" : "accepted";
    const field = kind === "capture" ? "captureEnc" : "contentEnc";
    const historical = f.h.deps.crypto.encrypt(JSON.stringify({ to: to.address, subject: "Historical message", text: "Private body",
      ...(kind === "content" ? { html: "<p>Private body</p>" } : {}),
    }), `mail_outbox.${kind}_enc:${legacy!.publicId}`);
    await t.db.update(mailOutbox).set({ [field]: historical }).where(eq(mailOutbox.id, legacy!.id));
    const read = (publicId: string) => t.db.transaction((tx) => kind === "capture"
      ? f.mail.viewCapture(tx, publicId) : f.mail.viewContent(tx, publicId));
    await expect(read(legacy!.publicId)).resolves.toMatchObject({ text: "Private body" });
    f.h.clock.advance(1_000);
    const now = f.h.clock.now();
    await t.db.insert(users).values({
      publicId: ulid(), role: "customer", status: "suspended", emailEnc: "erased",
      emailIndex: f.h.deps.crypto.blindIndex("deleted-historical@tombstone.invalid", "users.email"),
      nameEnc: "erased", createdAt: legacy!.createdAt, updatedAt: now, purgedAt: now,
    });
    await expect(read(legacy!.publicId)).rejects.toMatchObject({ reasonCode: "NOT_FOUND" });
    await expect(read(modern!.publicId)).resolves.toMatchObject({ to: to.address });
    await f.jobs.enqueue("jobs.mail.expire", null);
    await f.engine.execute((await f.engine.claim())!);
    const [scrubbed, kept] = await t.db.select().from(mailOutbox).orderBy(mailOutbox.id);
    expect(scrubbed).toMatchObject({ state, [field]: null, reasonCode: legacy!.reasonCode });
    expect(kept?.[field]).toBe(modern?.[field]);
    const attempts = kind === "capture" ? await t.db.select().from(mailAttempts) : await t.db.select().from(mailTransportAttempts);
    expect(attempts.map(({ state: attemptState }) => attemptState)).toEqual([state, state]);
  });

  it("uses the lifetime cap for legacy literal mail whose original recipient cannot be established", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted", undefined, { trashGuard: createMailTrashGuard(f.h.deps) });
    const to = { address: "unmapped@example.test" };
    await f.mailer.enqueue({ ...input, to });
    const [row] = await t.db.select().from(mailOutbox);
    await t.db.update(mailOutbox).set({
      createdAt: new Date(row!.createdAt.getTime() - 73 * 60 * 60_000),
      payloadEnc: f.h.deps.crypto.encrypt(JSON.stringify({ to, vars: input.vars }), `mail_outbox.payload_enc:${row!.publicId}`),
    }).where(eq(mailOutbox.id, row!.id));
    await f.engine.execute((await f.engine.claim())!);
    expect(send).not.toHaveBeenCalled();
    expect((await t.db.select().from(mailOutbox))[0]).toMatchObject({ payloadEnc: null, reasonCode: "MAIL_SCOPE_UNAVAILABLE" });
  });

  it("drops claimed mail when its order is trashed just before the transport would send", async () => {
    const f = fixture();
    const now = f.h.clock.now();
    const [account] = await t.db.insert(users).values({
      publicId: ulid(), role: "customer", status: "active", emailEnc: "synthetic",
      emailIndex: f.h.deps.crypto.blindIndex("current@example.test", "users.email"),
      nameEnc: "synthetic", createdAt: now, updatedAt: now,
    });
    const userId = Number(account.insertId);
    const [order] = await t.db.insert(orders).values({
      publicId: ulid(), reference: "RP-A1B2-ZEUGRE-ICEQUE-001", ownerUserId: userId, projectName: "Synthetic order",
      workflowVersionId: 1, statusKey: "received", subtotalMinor: 0, totalMinor: 0, currency: "USD",
      createdAt: now, updatedAt: now,
    });
    const orderId = Number(order.insertId);
    const { send } = setDelivery(f, "accepted", undefined, {
      trashGuard: createMailTrashGuard(f.h.deps),
      isConfigured: async () => {
        await t.db.update(orders).set({ trashedAt: now }).where(eq(orders.id, orderId));
        return true;
      },
    });
    await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
    await f.mailer.enqueue({ ...input, to: { userId }, orderId });
    await f.engine.execute((await f.engine.claim())!);
    const [row] = await t.db.select().from(mailOutbox);
    expect(row).toMatchObject({
      orderId, recipientAccountId: userId, state: "failed", reasonCode: "MAIL_SCOPE_UNAVAILABLE",
      payloadEnc: null, contentEnc: null, captureEnc: null,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("cancels related queued mail and scrubs indexed retained copies without deleting audit references", async () => {
    const f = fixture();
    const participant = createMailTrashParticipant(f.h.deps);
    const { send } = setDelivery(f, "accepted");
    await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
    await f.mailer.enqueue({ ...input, orderId: 25 });
    await f.engine.execute((await f.engine.claim())!);
    await f.mailer.enqueue({ ...input, orderId: 25, idempotencyKey: "queued-after-first" });
    await f.mailer.enqueue({ ...input, orderId: 30, idempotencyKey: "unrelated" });
    const entity = { kind: "order" as const, id: 25, publicId: ulid(), batchId: ulid() };
    await t.db.transaction((tx) => participant.onTrashedInTx!(tx, entity, { kind: "system", job: "test.trash" }));
    expect(await participant.summarize!(entity)).toEqual({ retainedMailCopies: 1 });
    const run = unfencedPurgeRunForTests(ulid());
    await expect(participant.purge!(entity, run)).resolves.toEqual({ deleted: { retainedMailCopies: 1 } });
    await expect(participant.purge!(entity, run)).resolves.toEqual({ deleted: { retainedMailCopies: 0 } });
    expect(await t.db.select().from(mailOutbox).where(eq(mailOutbox.orderId, 25))).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: "accepted", contentEnc: null }),
      expect.objectContaining({ state: "failed", payloadEnc: null, reasonCode: "MAIL_SCOPE_UNAVAILABLE" }),
    ]));
    expect((await t.db.select().from(mailOutbox).where(eq(mailOutbox.orderId, 30)))[0]?.payloadEnc).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("leaves retained mail unchanged when the purge worker has lost its fence", async () => {
    const f = fixture();
    const participant = createMailTrashParticipant(f.h.deps);
    setDelivery(f, "accepted");
    await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
    const entity = { kind: "order" as const, id: 25, publicId: ulid(), batchId: ulid() };
    await f.mailer.enqueue({ ...input, orderId: entity.id });
    await f.engine.execute((await f.engine.claim())!);
    const rows = () => t.db.select().from(mailOutbox).where(eq(mailOutbox.orderId, entity.id));
    const before = await rows();
    expect(before).toEqual([expect.objectContaining({ state: "accepted", contentEnc: expect.any(String) })]);

    const assertCurrentInTx = vi.fn(async () => {
      throw conflict("PURGE_FENCE_LOST", "Permanent deletion claim was superseded.");
    });
    const run = unfencedPurgeRunForTests(ulid(), { assertCurrentInTx });
    await expect(participant.purge!(entity, run)).rejects.toMatchObject({ reasonCode: "PURGE_FENCE_LOST" });
    expect(assertCurrentInTx).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual(before);
  });

  it("does not send a queued literal-address message to a new account after the old account is purged", async () => {
    const f = fixture();
    const now = f.h.clock.now();
    const to = { address: "reserved@example.test" };
    const emailIndex = f.h.deps.crypto.blindIndex(to.address, "users.email");
    const account = { role: "customer" as const, status: "active" as const, emailEnc: "synthetic",
      nameEnc: "synthetic", createdAt: now, updatedAt: now };
    const [prior] = await t.db.insert(users).values({ ...account, publicId: ulid(), emailIndex });
    const { send } = setDelivery(f, "accepted", undefined, { trashGuard: createMailTrashGuard(f.h.deps) });
    await f.mailer.enqueue({ ...input, to });
    await t.db.update(users).set({
      purgedAt: now, trashedAt: now, status: "deactivated",
      emailIndex: f.h.deps.crypto.blindIndex("tombstone@example.test", "users.email"),
    }).where(eq(users.id, Number(prior.insertId)));
    await t.db.insert(users).values({ ...account, publicId: ulid(), emailIndex });
    await f.engine.execute((await f.engine.claim())!);
    const [row] = await t.db.select().from(mailOutbox);
    expect(row).toMatchObject({ recipientAccountId: Number(prior.insertId), reasonCode: "MAIL_SCOPE_UNAVAILABLE", payloadEnc: null });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { key: "auth.invitation", greetingVar: "name", preferredName: " Zee & Co ", expected: "Zee & Co", html: "Zee &amp; Co" },
    { key: "custom.greeting", greetingVar: "recipient_name", preferredName: " ", expected: "Zeus", html: "Zeus" },
    { key: "test.billing_name", greetingVar: "name", preferredName: "Zee", expected: "Zeus Greene", html: "Zeus Greene" },
  ])("renders the appropriate known-user name in $key", async ({ key, greetingVar, preferredName, expected, html }) => {
    const f = fixture();
    const { send, findRecipient } = setDelivery(f, "accepted");
    findRecipient.mockResolvedValue({ email: "current@example.test", status: "active", emailVerified: true, firstName: "Zeus", preferredName });
    f.mailer.registerTemplate({
      key, vars: [greetingVar], subject: () => "Test message", text: (vars) => `Name: ${vars[greetingVar]}`,
    });
    await f.mailer.enqueue({ template: key, to: { userId: 22 }, vars: { [greetingVar]: "Zeus Greene" }, idempotencyKey: "greeting-test" });
    await f.engine.execute((await f.engine.claim())!);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: expect.stringContaining(`Name: ${expected}\n\n`), html: expect.stringContaining(`Name: ${html}`),
    }));
  });

  it("deduplicates notice mail by version, user and reminder and projects safe progress states", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted");
    const { kind, policyVersionPublicId, recipientUserId } = policyMailInput;
    const key = policyNoticeMailKey({ kind, policyVersionPublicId, recipientUserId });
    const reminderKey = policyNoticeMailKey({ kind, policyVersionPublicId, recipientUserId, reminderPublicId });
    const missingKey = policyNoticeMailKey({ kind: "warning", policyVersionPublicId, recipientUserId });
    await enqueuePolicyNoticeMail(f.mailer, policyMailInput);
    await enqueuePolicyNoticeMail(f.mailer, policyMailInput);
    await enqueuePolicyNoticeMail(f.mailer, { ...policyMailInput, reminderPublicId });
    expect(await f.admin.policyNoticeMailStates([key, reminderKey, missingKey])).toEqual(new Map([[key, "queued"], [reminderKey, "queued"]]));
    await f.engine.execute((await f.engine.claim())!);
    await t.db.update(mailOutbox).set({ state: "unknown" }).where(eq(mailOutbox.state, "queued"));
    expect(await f.admin.policyNoticeMailStates([key, reminderKey])).toEqual(new Map([[key, "sent"], [reminderKey, "failed"]]));
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: expect.stringContaining("Updated summary."), html: expect.stringContaining('lang="en"'),
    }));
    await expect(f.admin.policyNoticeMailStates(Array.from({ length: 251 }, () => key))).rejects.toMatchObject({
      reasonCode: "POLICY_NOTICE_MAIL_KEYS_INVALID",
    });
  });

  it("encrypts receipt PDF bytes and never puts the PDF or its filename in retained content, the audit copy or durable audit", async () => {
    const f = fixture({}, true);
    const { send } = setDelivery(f, "accepted");
    const auditTo = "audit@example.test";
    await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
    await f.h.settings.set(MAIL_AUDIT_COPY.key, { enabled: true, address: auditTo });
    await t.db.insert(mailAuditVerification).values({
      id: 1, addressHash: f.h.deps.crypto.blindIndex(auditTo, "mail.audit_copy.address"), verifiedAt: f.h.clock.now(),
    });
    await expect(t.db.transaction(async (tx) => {
      await enqueuePaymentReceipt(f.mailer, receiptInput, tx);
      throw new Error("receipt rollback");
    })).rejects.toThrow("receipt rollback");
    const branded = { ...receiptInput, orderReference: " RP-2026-000100 ", projectName: " Project <example> & work " };
    await enqueuePaymentReceipt(f.mailer, branded);
    await enqueuePaymentReceipt(f.mailer, branded);
    const rows = await t.db.select().from(mailOutbox);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    const ciphertext = row.payloadEnc!;
    expect(ciphertext).not.toContain(receiptInput.pdf.toString("base64"));
    expect(ciphertext).not.toContain(receiptInput.receiptNumber);
    expect(f.h.deps.crypto.decrypt(ciphertext, `mail_outbox.payload_enc:${row.publicId}`)).toContain(receiptInput.pdf.toString("base64"));
    await f.engine.execute((await f.engine.claim())!);
    expect(send.mock.calls.map(([message]) => [message.to, message.attachments])).toEqual([
      ["current@example.test", [{ filename: "RPR-2026-000032.pdf", contentType: "application/pdf", content: receiptInput.pdf }]],
      [auditTo, undefined],
    ]);
    expect(send.mock.calls[0]?.[0].text).toContain("Order: RP-2026-000100\nProject: Project <example> & work");
    expect(send.mock.calls[0]?.[0].html).toContain("Order: RP-2026-000100<br>Project: Project &lt;example&gt; &amp; work");
    const [sent] = await t.db.select().from(mailOutbox);
    expect(sent).toMatchObject({ state: "accepted", payloadEnc: null, captureEnc: null });
    const retained = f.h.deps.crypto.decrypt(sent!.contentEnc!, `mail_outbox.content_enc:${row.publicId}`);
    const privateData = /attachments|PRIVATE-RECEIPT|RPR-2026-000032|RP-2026-000100|Project <example>|Project &lt;example&gt;/;
    expect(retained).not.toMatch(privateData);
    expect(JSON.stringify(send.mock.calls[1]?.[0])).not.toMatch(privateData);
    expect(JSON.stringify(await t.db.select().from(auditEvents))).not.toMatch(privateData);
    await enqueuePaymentReceipt(f.mailer, { ...receiptInput, resendRequestPublicId: reminderPublicId });
    await enqueuePaymentReceipt(f.mailer, { ...receiptInput, resendRequestPublicId: reminderPublicId });
    expect(await t.db.select().from(mailOutbox)).toHaveLength(2);
  });

  it("rejects unsupported attachments and omits the PDF and receipt number from development capture", async () => {
    const f = fixture({ config: { deploymentProfile: "test" } });
    const { send } = setDelivery(f, "accepted");
    const tooLarge = Buffer.alloc(RECEIPT_PDF_MAX_BYTES + 1);
    receiptInput.pdf.copy(tooLarge);
    await expect(enqueuePaymentReceipt(f.mailer, { ...receiptInput, pdf: Buffer.from("Not a PDF") }))
      .rejects.toMatchObject({ reasonCode: "INVALID_MAIL_ATTACHMENT" });
    const attachment = { filename: "RPR-2026-000032.pdf", contentType: "application/pdf", content: receiptInput.pdf } as const;
    await expect(f.mailer.enqueue({ ...input, attachments: [attachment] })).rejects.toMatchObject({ reasonCode: "INVALID_MAIL_ATTACHMENT" });
    const base = { template: PAYMENT_RECEIPT_TEMPLATE, to: { userId: 22 }, vars: { receiptNumber: receiptInput.receiptNumber }, idempotencyKey: "manual" };
    for (const attachments of [[{ ...attachment, content: tooLarge }], [attachment, attachment],
      [{ ...attachment, filename: "../RPR-2026-000032.pdf" }]]) {
      await expect(f.mailer.enqueue({ ...base, attachments })).rejects.toMatchObject({ reasonCode: "INVALID_MAIL_ATTACHMENT" });
    }
    const bounded = Buffer.alloc(RECEIPT_PDF_MAX_BYTES);
    receiptInput.pdf.copy(bounded);
    await f.h.settings.set(MAIL_CAPTURE.key, true);
    await expect(enqueuePaymentReceipt(f.mailer, { ...receiptInput, pdf: bounded })).resolves.toEqual({ attachment: "attached" });
    await f.engine.execute((await f.engine.claim())!);
    expect(send).not.toHaveBeenCalled();
    const [row] = await t.db.select().from(mailOutbox);
    expect(row).toMatchObject({ state: "captured", payloadEnc: null });
    const capture = await f.admin.capture(f.operator, row!.publicId);
    expect(capture.text).toBe("Receipt attachment omitted from development capture.");
    expect(capture.html).toContain(brandLayout.MAIL_SHELL_MARKER);
    expect(JSON.stringify(capture)).not.toMatch(/attachments|inlineImages|PRIVATE-RECEIPT|RPR-2026-000032|tab=receipts/);
  });

  it("stores only the CID reference, not the embedded PNG, in the encrypted development capture", async () => {
    const f = fixture({ config: { deploymentProfile: "development" } });
    const { send } = setDelivery(f, "accepted");
    const branding = { ...MAIL_BRANDING_DEFAULT, logoDelivery: "embedded" as const };
    const logo = loadMailPreviewLogo(branding);
    if (logo.mode !== "data") throw new Error("The bundled mail logo is unavailable");
    const pngBase64 = logo.dataUri.slice("data:image/png;base64,".length);
    const png = Buffer.from(pngBase64, "base64");
    await f.h.settings.set(MAIL_CAPTURE.key, true);
    await f.h.settings.set(MAIL_BRANDING.key, branding);
    await f.mailer.enqueue(input);
    await f.engine.execute((await f.engine.claim())!);
    expect(send).not.toHaveBeenCalled();
    const [row] = await t.db.select().from(mailOutbox);
    expect(row).toMatchObject({ state: "captured", payloadEnc: null, captureEnc: expect.any(String) });
    const envelope = f.h.deps.crypto.decrypt(row!.captureEnc!, `mail_outbox.capture_enc:${row!.publicId}`);
    const captured = JSON.parse(envelope);
    expect(captured.html).toContain(`cid:${brandLayout.MAIL_LOGO_CID}`);
    expect(captured).not.toHaveProperty("inlineImages");
    expect(envelope).not.toContain("data:image/png");
    expect(envelope).not.toContain(pngBase64);
    expect(envelope).not.toContain(JSON.stringify(png));
  });

  it("sends an oversized receipt as a portal-only email with a safe link even after template customization", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted");
    const renderLegacy = vi.fn(() => ({ subject: "Custom receipt", text: "Thank you.", html: "<html><body><p>Thank you.</p></body></html>" }));
    f.mail.registerMailTemplateStore({ resolve: async (key) => key === PAYMENT_RECEIPT_TEMPLATE
      ? { key, vars: ["receiptNumber"], render: renderLegacy }
      : null });
    const pdf = Buffer.alloc(RECEIPT_PDF_MAX_BYTES + 1);
    receiptInput.pdf.copy(pdf);
    await expect(enqueuePaymentReceipt(f.mailer, {
      ...receiptInput, pdf, orderReference: "RP-2026-000112", projectName: "Advisory & design",
    })).resolves.toEqual({ attachment: "omitted_too_large" });
    const [queued] = await t.db.select().from(mailOutbox);
    const payload = f.h.deps.crypto.decrypt(queued!.payloadEnc!, `mail_outbox.payload_enc:${queued!.publicId}`);
    expect(payload).not.toMatch(/attachments|contentBase64|PRIVATE-RECEIPT/);
    await f.engine.execute((await f.engine.claim())!);
    const url = new URL("/invoices?tab=receipts", f.h.config.canonicalOrigin).href;
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      subject: "Custom receipt",
      text: expect.stringContaining(`Open Receipts in ReadyPackets:\n${url}`),
      html: expect.stringContaining(`<a href="${url}" data-rp-button="primary" rel="noopener noreferrer">Open Receipts in ReadyPackets</a>`),
    }));
    expect(send.mock.calls[0]?.[0].attachments).toBeUndefined();
    expect(send.mock.calls[0]?.[0].text).toMatch(/^Order: RP-2026-000112\nProject: Advisory & design\n\nThank you\./);
    expect(send.mock.calls[0]?.[0].html).toContain("<body><p>Order: RP-2026-000112<br>Project: Advisory &amp; design</p><p>Thank you.</p>");
    expect(renderLegacy.mock.calls).toContainEqual([{ receiptNumber: receiptInput.receiptNumber }]);
  });

  it.each([
    { key: "compliance.invoice_issued", hasVar: false, inBody: false, markup: "" },
    { key: "compliance.invoice_paid", hasVar: true, inBody: false, markup: "" },
    { key: "compliance.invoice_paid", hasVar: true, inBody: true, markup: "" },
    { key: "compliance.invoice_paid", hasVar: true, inBody: true, markup: "<scr<script>ipt><<p>>" },
  ])("keeps published $key compatible (project declared=$hasVar, rendered=$inBody, markup=$markup)", async ({ key, hasVar, inBody, markup }) => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted");
    await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
    const vars = { invoiceNumber: "INV-2026-000016", orderReference: "RP-2026-000116", projectName: "Advisory & design", portalPath: "/invoices" };
    const legacyVars = ["invoiceNumber", "orderReference", "portalPath"];
    f.mailer.registerTemplate({
      key, vars: [...legacyVars, "projectName"], subject: () => "Invoice", text: () => "Invoice notice.",
    });
    const render = vi.fn((input: Readonly<Record<string, string | number | boolean>>) => ({
      subject: "Customized invoice",
      text: `Order: ${vars.orderReference}\n${inBody ? `Project: ${input.projectName}\n` : ""}Invoice notice.`,
      html: `<p>Order: <strong>${vars.orderReference}</strong></p>${inBody ? `<p>Project: ${markup}<strong>${String(input.projectName).replaceAll("&", "&amp;")}</strong></p>` : ""}<p>Invoice notice.</p>`,
    }));
    f.mail.registerMailTemplateStore({
      resolve: async (requested) => requested === key
        ? { key, vars: hasVar ? [...legacyVars, "projectName"] : legacyVars, render } : null,
    });
    await f.mailer.enqueue({ template: key, vars, to: { userId: 22 }, idempotencyKey: "invoice-project-test" });
    await f.engine.execute((await f.engine.claim())!);
    expect(send).toHaveBeenCalledOnce();
    const message = send.mock.calls[0]![0];
    expect(message.subject).toBe("Customized invoice");
    expect(message.text.match(/Order: RP-2026-000116/g)).toHaveLength(1);
    expect(message.text.match(/Project: Advisory & design/g)).toHaveLength(1);
    expect(message.html.match(/Order: (?:<strong>)?RP-2026-000116/g)).toHaveLength(1);
    expect(message.html.match(/Project: /g)).toHaveLength(1);
    expect(message.html).toContain(inBody ? `Project: ${markup}<strong>Advisory &amp; design` : "Project: Advisory &amp; design");
    if (hasVar) expect(render.mock.calls[0]).toEqual([vars]);
    else expect(render.mock.calls[0]).toEqual([expect.not.objectContaining({ projectName: vars.projectName })]);
    const [row] = await t.db.select().from(mailOutbox);
    const retained = f.h.deps.crypto.decrypt(row!.contentEnc!, `mail_outbox.content_enc:${row!.publicId}`);
    expect(retained).toContain("Project: ");
    expect(retained).not.toMatch(/Advisory (&|&amp;) design/);
  });

  it.each([
    { status: "active", emailVerified: false, portalOnly: false },
    { status: "pending_activation", emailVerified: true, portalOnly: false },
    { status: "active", emailVerified: false, portalOnly: true },
  ])("refuses receipt delivery for $status with verification=$emailVerified (portal-only=$portalOnly) but still sends other mail", async ({ status, emailVerified, portalOnly }) => {
    const f = fixture();
    const { findRecipient, send } = setDelivery(f, "accepted");
    const pdf = portalOnly ? Buffer.alloc(RECEIPT_PDF_MAX_BYTES + 1) : receiptInput.pdf;
    if (portalOnly) receiptInput.pdf.copy(pdf);
    await enqueuePaymentReceipt(f.mailer, { ...receiptInput, pdf });
    expect(findRecipient).not.toHaveBeenCalled();
    findRecipient.mockResolvedValue({ email: "changed@example.test", status, emailVerified });
    await f.engine.execute((await f.engine.claim())!);
    expect(send).not.toHaveBeenCalled();
    const [receipt] = await t.db.select().from(mailOutbox);
    expect(receipt).toMatchObject({ state: "failed", reasonCode: "MAIL_RECIPIENT_UNAVAILABLE", payloadEnc: null, contentEnc: null });
    await f.mailer.enqueue(input);
    await f.engine.execute((await f.engine.claim())!);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: "changed@example.test" }));
  });

  it("queues a single refund notice and redacts private refund data from retention and audit", async () => {
    const f = fixture({}, true);
    const ports = setDelivery(f, "accepted");
    registerRefundNotice(f.mailer);
    await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
    await f.h.settings.set(MAIL_RETENTION_DAYS.key, 30);
    const refundReference = "01JD0000000000000000000001";
    const notice = {
      template: REFUND_NOTICE_TEMPLATE_KEY, to: { userId: 22 }, idempotencyKey: `refund-notice:${refundReference}`,
      vars: { orderReference: "SYNTHETIC-ORDER-123", refundAmount: "$24.00", refundReference },
    };
    await t.db.transaction((tx) => f.mailer.enqueue(notice, tx));
    await t.db.transaction((tx) => f.mailer.enqueue(notice, tx));
    await f.engine.execute((await f.engine.claim())!);
    expect(ports.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      to: "current@example.test",
      subject: "A refund was recorded for your ReadyPackets order",
      text: expect.stringContaining("A refund of $24.00 was recorded for your ReadyPackets order SYNTHETIC-ORDER-123."),
    }));
    const rows = await t.db.select().from(mailOutbox);
    expect(rows).toHaveLength(1);
    const kept = await f.admin.mailContent(f.operator, rows[0]!.publicId);
    expect(kept.text).toContain("A refund of [REDACTED] was recorded for your ReadyPackets order [REDACTED].");
    expect(kept.text).toContain("Refund reference: [REDACTED]");
    expect(JSON.stringify(await t.db.select().from(auditEvents))).not.toContain(refundReference);
  });

  it("deduplicates across transactions, encrypts variables, and holds when SMTP is unconfigured", async () => {
    const f = fixture();
    const ports = setDelivery(f, "not_configured");
    await Promise.all([f.mailer.enqueue(input), f.mailer.enqueue(input)]);
    const before = await t.db.select().from(mailOutbox);
    expect(before).toHaveLength(1);
    expect(before[0]?.payloadEnc).not.toContain(input.vars.link);
    await f.engine.execute((await f.engine.claim())!);
    expect(ports.send).toHaveBeenCalledTimes(1);
    expect(ports.findRecipient).toHaveBeenCalledWith(22);
    expect((await f.admin.listMail(f.operator, {})).items[0]).toMatchObject({
      state: "held", reasonCode: "MAIL_NOT_CONFIGURED", canResend: true,
    });
    expect(JSON.stringify(f.h.audit.events)).not.toContain(input.vars.link);
  });

  it("rejects unexpected variables and injected headers", async () => {
    const f = fixture();
    setDelivery(f, "accepted");
    f.mailer.registerTemplate({ key: "test.bad", vars: [], subject: () => "notification\r\nBcc: a@example.test", text: () => "test" });
    await expect(f.mailer.enqueue({ ...input, vars: { unexpected: true } })).rejects.toMatchObject({ reasonCode: "INVALID_MAIL_INPUT" });
    await expect(f.mailer.enqueue({ ...input, to: { address: "a@example.test\nb@example.test" } })).rejects.toMatchObject({ reasonCode: "INVALID_MAIL_INPUT" });
    await expect(f.mailer.enqueue({ ...input, template: "test.bad", vars: {} })).rejects.toMatchObject({ reasonCode: "INVALID_MAIL_RENDER" });
    expect(await t.db.select().from(mailOutbox)).toHaveLength(0);
  });

  it("wires the configured sender and legacy upgrade fallback through the Jobs SMTP adapter", async () => {
    const f = fixture();
    const send = vi.fn(async (_message: MailTransportMessage) => ({ outcome: "accepted" as const }));
    f.h.services.integrations = {
      smtp: {
        getConfig: async () => ({ ...sender, replyToAddress: "" }),
        getReadiness: async () => ({ enabled: true, configured: true, ready: true, state: "configured" }),
        send,
      },
    } as unknown as typeof f.h.services.integrations;
    const jobs = createJobsModule({ ...f.h.deps, jobs: f.jobs, mailer: f.mailer });
    expect(jobs.getBuiltinMailTemplates()).toContainEqual(expect.objectContaining({ key: REFUND_NOTICE_TEMPLATE_KEY }));
    expect(f.engine.schedules()).toContainEqual({
      name: "trash.retention.every_hour", type: "trash.retention_cleanup", everyMs: 3_600_000,
    });
    await expect(jobs.getMailSenderIdentity()).resolves.toEqual(sender);
    const shared = { fromAddress: "shared@example.test", fromName: "Shared Ops", replyToAddress: "reply@example.test" };
    await f.h.settings.set(MAIL_SENDER.key, shared);
    await expect(jobs.getMailReadiness()).resolves.toEqual({ ready: true });
    f.mailer.registerTemplate({ key: input.template, vars: ["name", "link"], sensitiveVars: ["link"], subject: () => "Test", text: () => "Body" });
    await f.mailer.enqueue({ ...input, to: { address: "recipient@example.test" } });
    await f.engine.execute((await f.engine.claim())!);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ sender: shared, to: "recipient@example.test" }));
  });

  it("records SMTP acceptance, not delivery, with escaped HTML and purged data", async () => {
    const f = fixture();
    const ports = setDelivery(f, "accepted");
    await f.mailer.enqueue(input);
    await f.engine.execute((await f.engine.claim())!);
    expect(ports.send).toHaveBeenCalledWith(expect.objectContaining({ to: "current@example.test", html: expect.stringContaining("&lt;img onerror=example&gt;") }));
    const [row] = await t.db.select().from(mailOutbox);
    expect(row).toMatchObject({ state: "accepted", payloadEnc: null, reasonCode: "MAIL_SMTP_ACCEPTED" });
    await expect(f.admin.resend(f.operator, row!.publicId)).rejects.toMatchObject({ reasonCode: "MAIL_RESEND_UNSAFE" });
  });

  it("requires explicit verified duplicate-risk acceptance and records a new generation with durable original-job evidence", async () => {
    const f = fixture({}, true);
    const smtp = setDelivery(f, "unknown");
    await f.mailer.enqueue(input);
    await f.engine.execute((await f.engine.claim())!);
    const [row] = await t.db.select().from(mailOutbox);
    const id = row!.publicId;
    const options = { acknowledgeDuplicateRisk: true, expectedGeneration: 1 } as const;
    expect(row).toMatchObject({ state: "unknown", payloadEnc: expect.any(String), generation: 1 });
    expect((await f.admin.list(f.operator, {})).items[0]?.state).toBe("unknown");
    expect((await f.admin.listMail(f.operator, {})).items[0]?.canResend).toBe(true);
    expect(await f.engine.claim()).toBeNull();
    await expect(f.admin.resend(f.operator, id)).rejects.toMatchObject({ reasonCode: "MAIL_DUPLICATE_RISK_NOT_ACKNOWLEDGED" });
    await expect(f.admin.resend(fakePrincipal({ role: "admin" }), id, options)).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    f.assertCurrent.mockRejectedValueOnce(forbidden("SESSION_NOT_CURRENT"));
    await expect(f.admin.resend(f.operator, id, options)).rejects.toMatchObject({ reasonCode: "SESSION_NOT_CURRENT" });
    expect(smtp.send).toHaveBeenCalledTimes(1);
    const { jobId } = await f.admin.resend(f.operator, id, options);
    expect(jobId).not.toEqual(row!.jobPublicId);
    expect(smtp.send).toHaveBeenCalledTimes(1);
    expect((await f.admin.mailDetail(f.operator, id)).attempts).toMatchObject([
      { purpose: "manual_resend_after_unknown", generation: 2, state: "queued" },
      { purpose: "primary", generation: 1, state: "unknown" },
    ]);
    const [event] = await t.db.select().from(auditEvents).where(eq(auditEvents.eventName, "job.mail.resent_after_unknown"));
    expect(event).toMatchObject({ actorUserId: f.operator.userId, actorRole: "admin", jobId: row!.jobPublicId,
      attributes: { resent_job_public_id: jobId, generation: 2 } });
    await f.engine.execute((await f.engine.claim())!);
    await expect(f.admin.resend(f.operator, id, options)).rejects.toMatchObject({ reasonCode: "MAIL_RESEND_CHANGED" });
    expect(smtp.send).toHaveBeenCalledTimes(2);
  });

  it("refuses expired and purged unknown payloads while preserving the original unknown outcome", async () => {
    const f = fixture();
    setDelivery(f, "unknown");
    await f.mailer.enqueue(input);
    await f.engine.execute((await f.engine.claim())!);
    const [row] = await t.db.select().from(mailOutbox);
    const options = { acknowledgeDuplicateRisk: true } as const;
    f.h.clock.advance(row!.expiresAt.getTime() - f.h.clock.now().getTime());
    await expect(f.admin.resend({ ...f.operator, stepUpAt: f.h.clock.now() }, row!.publicId, options))
      .rejects.toMatchObject({ reasonCode: "MAIL_RESEND_UNSAFE" });
    await f.jobs.enqueue("jobs.mail.expire", {});
    await f.engine.execute((await f.engine.claim())!);
    expect((await t.db.select().from(mailOutbox))[0]).toMatchObject({ state: "unknown", payloadEnc: null });
    expect((await f.admin.listMail(f.operator, {})).items[0]?.canResend).toBe(false);
    await expect(f.admin.resend({ ...f.operator, stepUpAt: f.h.clock.now() }, row!.publicId, options))
      .rejects.toMatchObject({ reasonCode: "MAIL_RESEND_UNSAFE" });
  });

  it("preserves automation origin through a failed submission and operator resend, suppressing only those tap events", async () => {
    const f = fixture({}, true);
    await f.h.settings.set(MAIL_MAX_ATTEMPTS.key, 1);
    setDelivery(f, "rejected", true);
    const onRecorded = vi.fn(async () => undefined);
    const audit = f.durableAudit!;
    audit.setTap({ listens: (name) => name === "job.mail.failed", onRecorded });
    const marker = "automation:01JD0000000000000000000001";
    const run = async () => { await f.engine.execute((await f.engine.claim())!); };

    await runWithRequestContext(newRequestContext("worker", { correlationId: marker }), () => f.mailer.enqueue(input));
    const [mail] = await t.db.select().from(mailOutbox);
    expect(mail?.correlationId).toBe(marker);
    await run(); // Separate async execution from the originating automation context.
    const resend = await runWithRequestContext(newRequestContext("http", { correlationId: "operator-request" }),
      () => f.admin.resend(f.operator, mail!.publicId));
    const [resendJob] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, resend.jobId));
    expect(resendJob?.correlationId).toBe(marker);
    await run();
    const failures = await t.db.select().from(auditEvents).where(eq(auditEvents.eventName, "job.mail.failed"));
    expect(failures.map((event) => event.correlationId)).toEqual([marker, marker]);
    expect(onRecorded).not.toHaveBeenCalled();
    expect(audit.tapStats().suppressedAutomationOrigin).toBe(2);

    await f.mailer.enqueue({ ...input, idempotencyKey: "non-automation-control" });
    await run();
    expect(onRecorded).toHaveBeenCalledTimes(1);
  });

  it("fences a late SMTP success after reaping an interrupted provider call", async () => {
    const f = fixture();
    const entered = latch();
    const release = latch();
    f.mail.registerDelivery({
      findRecipient: async () => ({ email: "current@example.test", status: "active", emailVerified: true }),
      getLegacySender: async () => sender,
    });
    f.mail.registerMailTransport({
      key: "smtp", isConfigured: async () => true,
      send: async () => {
        entered.resolve();
        await release.promise;
        return { outcome: "accepted" };
      },
    });
    f.mailer.registerTemplate({ key: "test.mail", vars: ["link", "name"], subject: () => "Test", text: () => "Testing" });
    await f.mailer.enqueue(input);
    const active = (await f.engine.claim())!;
    const execution = f.engine.execute(active);
    try {
      await entered.promise;
      await expireLease(active.job.jobId);
      expect(await f.engine.reap()).toBe(1);
    } finally {
      release.resolve();
      await execution;
    }
    const [row] = await t.db.select().from(mailOutbox);
    expect(active.job.signal.aborted).toBe(true);
    expect(row).toMatchObject({ state: "unknown", payloadEnc: expect.any(String) });
    expect((await f.admin.mailDetail(f.operator, row!.publicId)).attempts[0]?.state).toBe("unknown");
  });

  it.each([
    ["rejected", true, true], ["rejected", false, false], ["not_configured", false, true],
    ["unknown", false, false], ["accepted", false, false],
  ] as const)(
    "checks %s (retryable %s) before selecting the secondary and records each route",
    async (primary, retryable, switched) => {
      const f = fixture();
      const smtp = setDelivery(f, primary, retryable);
      const graph = vi.fn(async (_message: MailTransportMessage) => ({ outcome: "accepted" as const }));
      f.mail.registerMailTransport({ key: "graph", isConfigured: async () => true, send: graph });
      await f.h.settings.set(MAIL_ROUTING.key, { primary: "smtp", secondary: "graph" });
      const configured = { fromAddress: "configured@example.test", fromName: "ReadyPackets Ops", replyToAddress: "reply@example.test" };
      await f.h.settings.set(MAIL_SENDER.key, configured);
      await f.mailer.enqueue(input);
      await f.engine.execute((await f.engine.claim())!);
      expect(smtp.send).toHaveBeenCalledWith(expect.objectContaining({ sender: configured }));
      expect(graph).toHaveBeenCalledTimes(switched ? 1 : 0);
      if (switched) expect(graph).toHaveBeenCalledWith(expect.objectContaining({ sender: configured }));
      const [row] = await t.db.select().from(mailOutbox);
      expect(row).toMatchObject({ state: primary === "unknown" ? "unknown" : primary === "rejected" && !switched ? "failed" : "accepted",
        payloadEnc: primary === "unknown" ? expect.any(String) : null });
      const { attempts } = await f.admin.mailDetail(f.operator, row!.publicId);
      expect(attempts).toHaveLength(switched ? 2 : 1);
      expect(attempts).toContainEqual(expect.objectContaining({
        purpose: "primary", transport: "smtp", state: primary === "not_configured" ? "held" : primary === "rejected" ? "failed" : primary,
      }));
      if (switched) expect(attempts).toContainEqual(expect.objectContaining({ purpose: "secondary", transport: "graph", state: "accepted" }));
    },
  );

  it("does not route around an unexpected readiness failure", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted");
    const readiness = vi.fn(async () => { throw new Error("synthetic policy failure"); });
    const graph = vi.fn(async () => ({ outcome: "accepted" as const }));
    f.mail.registerMailTransport({ key: "graph", isConfigured: readiness, send: graph });
    await f.h.settings.set(MAIL_ROUTING.key, { primary: "graph", secondary: "smtp" });
    await f.mailer.enqueue(input);
    await f.engine.execute((await f.engine.claim())!);
    expect(readiness).toHaveBeenCalledTimes(1);
    expect(graph).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    const [row] = await t.db.select().from(mailOutbox);
    expect(row).toMatchObject({ state: "failed", payloadEnc: null });
  });

  it("rechecks single-use expiry immediately before submission, after transport readiness", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted");
    const graph = vi.fn(async () => ({ outcome: "accepted" as const }));
    f.mail.registerMailTransport({
      key: "graph",
      isConfigured: async () => { f.h.clock.advance(2_000); return true; },
      send: graph,
    });
    await f.h.settings.set(MAIL_ROUTING.key, { primary: "graph", secondary: "smtp" });
    await f.mailer.enqueue({ ...input, expiresAt: new Date(f.h.clock.now().getTime() + 1_000) });
    await f.engine.execute((await f.engine.claim())!);
    expect(graph).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    const [row] = await t.db.select().from(mailOutbox);
    expect(row).toMatchObject({ state: "expired", reasonCode: "MAIL_EXPIRED", payloadEnc: null });
  });

  it("does not turn a known customer acceptance into an unknown customer send when the copy loses its lease", async () => {
    const f = fixture();
    const auditTo = "audit@example.test";
    const entered = latch();
    const release = latch();
    const send = vi.fn(async ({ to }: MailTransportMessage) => {
      if (to === auditTo) {
        entered.resolve();
        await release.promise;
      }
      return { outcome: "accepted" as const };
    });
    f.mail.registerDelivery({
      findRecipient: async () => ({ email: "current@example.test", status: "active", emailVerified: true }),
      getLegacySender: async () => sender,
    });
    f.mail.registerMailTransport({ key: "smtp", isConfigured: async () => true, send });
    f.mailer.registerTemplate({ key: input.template, vars: ["name", "link"], sensitiveVars: ["link"],
      subject: () => "Test", text: ({ link }) => String(link) });
    await f.h.settings.set(MAIL_AUDIT_COPY.key, { enabled: true, address: auditTo });
    await t.db.insert(mailAuditVerification).values({
      id: 1, addressHash: f.h.deps.crypto.blindIndex(auditTo, "mail.audit_copy.address"), verifiedAt: f.h.clock.now(),
    });
    await f.mailer.enqueue(input);
    const claim = (await f.engine.claim())!;
    const execution = f.engine.execute(claim);
    try {
      await entered.promise;
      await expireLease(claim.job.jobId);
      expect(await f.engine.reap()).toBe(1);
    } finally {
      release.resolve();
      await execution;
    }
    const [row] = await t.db.select().from(mailOutbox);
    expect(row).toMatchObject({ state: "accepted", payloadEnc: null });
    expect((await f.admin.mailDetail(f.operator, row!.publicId)).attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ purpose: "primary", state: "accepted" }),
      expect.objectContaining({ purpose: "audit_copy", state: "unknown" }),
    ]));
    await expect(f.admin.resend(f.operator, row!.publicId)).rejects.toMatchObject({ reasonCode: "MAIL_RESEND_UNSAFE" });
  });

  it("binds audit confirmation to the saved address, consumes it once, and retains only a separately redacted render", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted");
    const auditTo = "audit@example.test";
    await f.h.settings.set(MAIL_AUDIT_COPY.key, { enabled: true, address: auditTo });
    await f.h.settings.set(MAIL_RETAIN_CONTENT.key, true);
    await f.h.settings.set(MAIL_RETENTION_DAYS.key, 1);
    const publishedKey = "test.published_only";
    let declared: readonly string[] = ["link"];
    const render = ({ link }: Record<string, unknown>) => ({
      subject: "Template override",
      text: `Encoded: ${encodeURIComponent(String(link))}`,
      html: `<p>${encodeURIComponent(String(link))}</p>`,
    });
    f.mail.registerMailTemplateStore({ resolve: async (key) => key === input.template || key === publishedKey
      ? { key, vars: ["name", "link"], sensitiveVars: declared, render }
      : null });
    const run = async () => { await f.engine.execute((await f.engine.claim())!); };

    await f.mailer.enqueue(input);
    await run();
    expect(send.mock.calls.map(([mail]) => mail.to)).toEqual(["current@example.test"]);
    await expect(f.admin.auditCopyStatus(f.operator)).resolves.toEqual({ verified: false });
    f.assertCurrent.mockRejectedValueOnce(forbidden("SESSION_NOT_CURRENT"));
    await expect(f.admin.requestAuditCopyVerification(f.operator)).rejects.toMatchObject({ reasonCode: "SESSION_NOT_CURRENT" });
    expect(await t.db.select().from(mailAuditVerification)).toHaveLength(0);
    await expect(f.admin.requestAuditCopyVerification(f.operator)).resolves.toEqual({ queued: true });
    await run();
    const challenge = send.mock.calls[1]![0];
    const code = challenge.text.match(/^[\w-]{22}$/m)![0];
    expect(challenge.to).toBe(auditTo);
    const [proof] = await t.db.select().from(mailAuditVerification);
    expect(JSON.stringify(proof)).not.toContain(code);
    expect(JSON.stringify(proof)).not.toContain(auditTo);
    await f.h.settings.set(MAIL_AUDIT_COPY.key, { enabled: true, address: "changed@example.test" });
    await expect(f.admin.confirmAuditCopyVerification(f.operator, code)).rejects.toMatchObject({ reasonCode: "MAIL_AUDIT_CODE_INVALID" });
    await f.h.settings.set(MAIL_AUDIT_COPY.key, { enabled: true, address: auditTo });
    await expect(f.admin.confirmAuditCopyVerification(f.operator, code)).resolves.toEqual({ verified: true });
    await expect(f.admin.confirmAuditCopyVerification(f.operator, code)).rejects.toMatchObject({ reasonCode: "MAIL_AUDIT_CODE_INVALID" });

    f.mailer.registerTemplate({ key: "test.control", vars: [], subject: () => "Control", text: () => "Only built in" });
    await f.mailer.enqueue({ ...input, template: "test.control", vars: {}, idempotencyKey: "control-key" });
    await run();
    await expect(f.mailer.enqueue({ ...input, template: "test.missing", idempotencyKey: "missing-key" }))
      .rejects.toMatchObject({ reasonCode: "INVALID_MAIL_INPUT" });
    await f.mailer.enqueue({ ...input, template: publishedKey, idempotencyKey: "mail-with-verified-copy" });
    declared = []; // A subsequent publish must not remove the queued secret classification.
    await run();
    const actual = send.mock.calls.at(-2)![0];
    const copy = send.mock.calls.at(-1)![0];
    expect(actual.text).toContain(encodeURIComponent(input.vars.link));
    expect(copy).toMatchObject({ to: auditTo, text: "Encoded: %5BREDACTED%5D", html: "<p>%5BREDACTED%5D</p>" });
    const [outbox] = await t.db.select().from(mailOutbox).where(eq(mailOutbox.template, publishedKey));
    expect(outbox?.contentEnc).toBeTruthy();
    expect(outbox?.contentEnc).not.toContain("%5BREDACTED%5D");
    expect((await f.admin.mailDetail(f.operator, outbox!.publicId)).attempts).toContainEqual(expect.objectContaining({
      purpose: "audit_copy", transport: "smtp", state: "accepted",
    }));
    await expect(f.admin.mailContent(fakePrincipal({ role: "staff" }), outbox!.publicId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(f.admin.mailContent(fakePrincipal({ role: "admin" }), outbox!.publicId)).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    f.assertCurrent.mockRejectedValueOnce(forbidden("SESSION_NOT_CURRENT"));
    await expect(f.admin.mailContent(f.operator, outbox!.publicId)).rejects.toMatchObject({ reasonCode: "SESSION_NOT_CURRENT" });
    await expect(f.admin.mailContent(f.operator, outbox!.publicId)).resolves.toMatchObject({
      to: "current@example.test", subject: "Template override", html: copy.html,
    });
    expect(f.h.audit.named("mail.content.viewed")).toHaveLength(1);
    const audit = JSON.stringify(f.h.audit.events);
    expect(audit).not.toContain(code);
    expect(audit).not.toContain(input.vars.link);
    expect(audit).not.toContain(auditTo);

    f.h.clock.advance(24 * 60 * 60_000);
    const renewed = fakePrincipal({ role: "admin", stepUpAt: f.h.clock.now() });
    await expect(f.admin.mailContent(renewed, outbox!.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await f.engine.scheduleTick();
    await run();
    const [purged] = await t.db.select().from(mailOutbox).where(eq(mailOutbox.id, outbox!.id));
    expect(purged).toMatchObject({ contentEnc: null, contentExpiresAt: null });
  });

  it("allows an explicit capture in test, encrypts it, and denies expired data", async () => {
    const f = fixture();
    const ports = setDelivery(f, "accepted");
    await f.h.settings.set(MAIL_CAPTURE.key, true);
    await f.mailer.enqueue(input);
    await f.engine.execute((await f.engine.claim())!);
    const [row] = await t.db.select().from(mailOutbox);
    expect(row).toMatchObject({ state: "captured", payloadEnc: null });
    expect(row?.captureEnc).not.toContain(input.vars.link);
    expect(await f.admin.capture(f.operator, row!.publicId)).toMatchObject({ text: expect.stringContaining(input.vars.link) });
    expect(f.h.audit.named("job.mail.capture.viewed")).toMatchObject([{
      action: "read", outcome: "completed", resource: { type: "mail", publicId: row!.publicId },
    }]);
    expect(ports.send).not.toHaveBeenCalled();
    f.h.clock.advance(16 * 60_000);
    const renewed = fakePrincipal({ role: "admin", stepUpAt: f.h.clock.now() });
    await expect(f.admin.capture(renewed, row!.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await f.engine.scheduleTick();
    await f.engine.execute((await f.engine.claim())!);
    const [current] = await t.db.select().from(mailOutbox);
    expect(current).toMatchObject({ state: "captured", captureEnc: null });
  });

  it.each(["production", "preview"] as const)("refuses capture and sends nothing when accidentally enabled in %s", async (deploymentProfile) => {
    const dev = fixture();
    setDelivery(dev, "accepted");
    await dev.h.settings.set(MAIL_CAPTURE.key, true);
    await dev.mailer.enqueue(input);
    await dev.engine.execute((await dev.engine.claim())!);
    const [existing] = await t.db.select().from(mailOutbox);
    expect(existing?.state).toBe("captured");

    const f = fixture({ config: { deploymentProfile } });
    const ports = setDelivery(f, "accepted");
    await f.h.settings.set(MAIL_CAPTURE.key, true);
    await f.mailer.enqueue({ ...input, idempotencyKey: "mail-key-second" });
    await f.engine.execute((await f.engine.claim())!);
    const [row] = await t.db.select().from(mailOutbox).where(eq(mailOutbox.state, "failed"));
    expect(row).toMatchObject({ state: "failed", reasonCode: "MAIL_CAPTURE_FORBIDDEN", captureEnc: null });
    expect((await f.admin.listMail(f.operator, { state: "captured" })).items).toMatchObject([
      { publicId: existing!.publicId, canViewCapture: false },
    ]);
    await expect(f.admin.capture(f.operator, existing!.publicId)).rejects.toMatchObject({ reasonCode: "MAIL_CAPTURE_FORBIDDEN" });
    expect(ports.send).not.toHaveBeenCalled();
  });

  it("pins per-job-type retry backoff invariance: default job types stay 1s doubling while mail uses 1m doubling capped at 60m", async () => {
    const now = new Date("2026-12-28T10:00:00.000Z");
    const zeroJitter = () => 0;
    const maxJitter = (maxExclusive: number) => maxExclusive - 1;

    // Default job types: 1 s doubling, capped at 60 min, 0..25% jitter — byte-for-byte unchanged.
    expect(computeRetryBackoff(now, 1, undefined, zeroJitter).getTime() - now.getTime()).toBe(1_000);
    expect(computeRetryBackoff(now, 2, undefined, zeroJitter).getTime() - now.getTime()).toBe(2_000);
    expect(computeRetryBackoff(now, 3, undefined, zeroJitter).getTime() - now.getTime()).toBe(4_000);
    expect(computeRetryBackoff(now, 15, undefined, zeroJitter).getTime() - now.getTime()).toBe(60 * 60_000);
    expect(computeRetryBackoff(now, 1, undefined, maxJitter).getTime() - now.getTime()).toBe(1_249);

    // Mail job type: 1 min doubling, capped at 60 min, with existing 0..25% jitter.
    const mailOpts = { retryBaseDelayMs: MAIL_RETRY_BASE_DELAY_MS, retryMaxDelayMs: MAIL_RETRY_MAX_DELAY_MS };
    expect(computeRetryBackoff(now, 1, mailOpts, zeroJitter).getTime() - now.getTime()).toBe(60_000);
    expect(computeRetryBackoff(now, 2, mailOpts, zeroJitter).getTime() - now.getTime()).toBe(120_000);
    expect(computeRetryBackoff(now, 3, mailOpts, zeroJitter).getTime() - now.getTime()).toBe(240_000);
    expect(computeRetryBackoff(now, 6, mailOpts, zeroJitter).getTime() - now.getTime()).toBe(32 * 60_000);
    expect(computeRetryBackoff(now, 7, mailOpts, zeroJitter).getTime() - now.getTime()).toBe(60 * 60_000);
    expect(computeRetryBackoff(now, 1, mailOpts, maxJitter).getTime() - now.getTime()).toBe(74_999);

    // Verify through the real JobEngine that a generic job without per-type options keeps 1s backoff.
    const f = fixture();
    f.jobs.register("test.generic_retry", async () => ({ outcome: "failed", reasonCode: "TEMP", retryable: true }));
    const { jobId } = await f.jobs.enqueue("test.generic_retry", {}, { maxAttempts: 3 });
    const startMs = f.h.clock.now().getTime();
    await f.engine.execute((await f.engine.claim())!);
    const [genericJob] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, jobId));
    expect(genericJob?.state).toBe("queued");
    const genericDelay = genericJob!.runAt.getTime() - startMs;
    expect(genericDelay).toBeGreaterThanOrEqual(1_000);
    expect(genericDelay).toBeLessThan(1_250);
  });

  it("auto-retries ordinary mail on transient definite non-acceptance up to jobs.mail.max_attempts and stops at exhaustion", async () => {
    expect(MAIL_MAX_ATTEMPTS.default).toBe(8);
    expect(MAIL_MAX_ATTEMPTS.schema.safeParse(0).success).toBe(false);
    expect(MAIL_MAX_ATTEMPTS.schema.safeParse(1).success).toBe(true);
    expect(MAIL_MAX_ATTEMPTS.schema.safeParse(15).success).toBe(true);
    expect(MAIL_MAX_ATTEMPTS.schema.safeParse(16).success).toBe(false);

    const f = fixture();
    const { send } = setDelivery(f, "rejected", true);
    f.mailer.registerTemplate({
      key: "test.ordinary", vars: ["name"],
      subject: () => "Order update", text: ({ name }) => `Hello ${String(name)}`,
    });
    await f.h.settings.set(MAIL_MAX_ATTEMPTS.key, 3);
    let calls = 0;
    send.mockImplementation(async (): Promise<SmtpDeliveryResult> => {
      calls += 1;
      if (calls < 3) return { outcome: "rejected", retryable: true };
      return { outcome: "accepted" };
    });

    await f.mailer.enqueue({
      template: "test.ordinary", to: { userId: 22 }, vars: { name: "Zeus Greene" }, idempotencyKey: "retry-ordinary-3",
    });
    const t0 = f.h.clock.now().getTime();
    await f.engine.execute((await f.engine.claim())!);
    const [after1] = await t.db.select().from(mailOutbox);
    const [job1] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, after1!.jobPublicId!));
    expect(after1).toMatchObject({ state: "queued", reasonCode: "MAIL_PROVIDER_TRANSIENT_FAILURE" });
    expect(after1?.payloadEnc).not.toBeNull();
    expect(job1).toMatchObject({ state: "queued", attempt: 1, maxAttempts: 3, reasonCode: "MAIL_PROVIDER_TRANSIENT_FAILURE" });
    expect(job1!.runAt.getTime() - t0).toBeGreaterThanOrEqual(60_000);
    expect(job1!.runAt.getTime() - t0).toBeLessThan(75_000);

    // Attempt 2 fails transiently -> 2 min doubling delay.
    f.h.clock.advance(75_000);
    const t1 = f.h.clock.now().getTime();
    await f.engine.execute((await f.engine.claim())!);
    const [job2] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, after1!.jobPublicId!));
    expect(job2).toMatchObject({ state: "queued", attempt: 2, maxAttempts: 3 });
    expect(job2!.runAt.getTime() - t1).toBeGreaterThanOrEqual(120_000);
    expect(job2!.runAt.getTime() - t1).toBeLessThan(150_000);

    // Attempt 3 succeeds -> accepted and payload purged.
    f.h.clock.advance(150_000);
    await f.engine.execute((await f.engine.claim())!);
    const [after3] = await t.db.select().from(mailOutbox);
    expect(after3).toMatchObject({ state: "accepted", payloadEnc: null });
    expect(calls).toBe(3);
  });

  it("stops automatic retries at exhaustion leaving row failed, payload kept, resendable, and no further job claimable", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "rejected", true);
    f.mailer.registerTemplate({
      key: "test.ordinary", vars: ["name"],
      subject: () => "Order update", text: ({ name }) => `Hello ${String(name)}`,
    });
    await f.h.settings.set(MAIL_MAX_ATTEMPTS.key, 2);
    send.mockImplementation(async (): Promise<SmtpDeliveryResult> => ({ outcome: "rejected", retryable: true }));

    await f.mailer.enqueue({
      template: "test.ordinary", to: { userId: 22 }, vars: { name: "Zeus Greene" }, idempotencyKey: "retry-exhausted",
    });

    // Attempt 1 fails transiently -> queued for attempt 2.
    await f.engine.execute((await f.engine.claim())!);
    f.h.clock.advance(75_000);

    // Attempt 2 fails transiently -> exhausted, row failed with payload kept and no further job claimable.
    await f.engine.execute((await f.engine.claim())!);
    const [exhausted] = await t.db.select().from(mailOutbox);
    const [job] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, exhausted!.jobPublicId!));
    expect(exhausted).toMatchObject({ state: "failed", reasonCode: "MAIL_PROVIDER_TRANSIENT_FAILURE" });
    expect(exhausted?.payloadEnc).not.toBeNull();
    expect(job).toMatchObject({ state: "failed", attempt: 2, maxAttempts: 2, allowRetry: false });
    f.h.clock.advance(120 * 60_000);
    expect(await f.engine.claim()).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);

    // Operator manual resend succeeds and delivers on the new generation.
    send.mockImplementation(async (): Promise<SmtpDeliveryResult> => ({ outcome: "accepted" }));
    await f.admin.resend({ ...f.operator, stepUpAt: f.h.clock.now() }, exhausted!.publicId);
    await f.engine.execute((await f.engine.claim())!);
    const [resent] = await t.db.select().from(mailOutbox).where(eq(mailOutbox.publicId, exhausted!.publicId));
    expect(resent).toMatchObject({ state: "accepted", generation: 2, payloadEnc: null });
  });

  it("refuses to overwrite a pre-existing unknown attempt row for the same generation", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "accepted");
    f.mailer.registerTemplate({
      key: "test.ordinary", vars: ["name"],
      subject: () => "Order update", text: ({ name }) => `Hello ${String(name)}`,
    });
    await f.mailer.enqueue({
      template: "test.ordinary", to: { userId: 22 }, vars: { name: "Zeus Greene" }, idempotencyKey: "attempt-fence-unknown",
    });
    const [row] = await t.db.select().from(mailOutbox);
    await t.db.insert(mailTransportAttempts).values({
      mailId: row!.id, generation: 1, transport: "smtp", purpose: "primary",
      state: "unknown", reasonCode: "MAIL_OUTCOME_UNKNOWN", startedAt: f.h.clock.now(), finishedAt: f.h.clock.now(),
    });
    await f.engine.execute((await f.engine.claim())!);
    expect(send).not.toHaveBeenCalled();
    const [attemptRow] = await t.db.select().from(mailTransportAttempts).where(eq(mailTransportAttempts.mailId, row!.id));
    expect(attemptRow).toMatchObject({ state: "unknown", reasonCode: "MAIL_OUTCOME_UNKNOWN" });
  });

  it("retries when primary ends held (not_configured) and secondary fails transiently, then accepts on attempt 2", async () => {
    const f = fixture();
    const smtp = setDelivery(f, "not_configured", false);
    let secondaryCalls = 0;
    const graph = vi.fn(async (_message: MailTransportMessage): Promise<SmtpDeliveryResult> => {
      secondaryCalls += 1;
      return secondaryCalls === 1 ? { outcome: "rejected", retryable: true } : { outcome: "accepted" };
    });
    f.mail.registerMailTransport({ key: "graph", isConfigured: async () => true, send: graph });
    await f.h.settings.set(MAIL_ROUTING.key, { primary: "smtp", secondary: "graph" });
    await f.h.settings.set(MAIL_SENDER.key, {
      fromAddress: "configured@example.test", fromName: "ReadyPackets Ops", replyToAddress: "reply@example.test",
    });
    f.mailer.registerTemplate({
      key: "test.ordinary", vars: ["name"],
      subject: () => "Order update", text: ({ name }) => `Hello ${String(name)}`,
    });

    await f.mailer.enqueue({
      template: "test.ordinary", to: { userId: 22 }, vars: { name: "Zeus Greene" }, idempotencyKey: "retry-failover-held",
    });
    await f.engine.execute((await f.engine.claim())!);
    const [after1] = await t.db.select().from(mailOutbox);
    expect(after1).toMatchObject({ state: "queued", reasonCode: "MAIL_PROVIDER_TRANSIENT_FAILURE" });
    expect(smtp.send).toHaveBeenCalledTimes(1);
    expect(graph).toHaveBeenCalledTimes(1);

    f.h.clock.advance(75_000);
    await f.engine.execute((await f.engine.claim())!);
    const [after2] = await t.db.select().from(mailOutbox);
    expect(after2).toMatchObject({ state: "accepted", payloadEnc: null });
    expect(smtp.send).toHaveBeenCalledTimes(2);
    expect(graph).toHaveBeenCalledTimes(2);
  });

  it("retries when primary Graph returns graph_mail_payload_too_large and secondary SMTP fails transiently, then accepts on attempt 2", async () => {
    const f = fixture();
    let smtpCalls = 0;
    const smtp = setDelivery(f, "rejected", true);
    smtp.send.mockImplementation(async (): Promise<SmtpDeliveryResult> => {
      smtpCalls += 1;
      return smtpCalls === 1 ? { outcome: "rejected", retryable: true } : { outcome: "accepted" };
    });
    const graph = vi.fn(async (_message: MailTransportMessage): Promise<SmtpDeliveryResult> => ({
      outcome: "rejected", retryable: true, safeDetail: "graph_mail_payload_too_large",
    }));
    f.mail.registerMailTransport({ key: "graph", isConfigured: async () => true, send: graph });
    await f.h.settings.set(MAIL_ROUTING.key, { primary: "graph", secondary: "smtp" });
    await f.h.settings.set(MAIL_SENDER.key, {
      fromAddress: "configured@example.test", fromName: "ReadyPackets Ops", replyToAddress: "reply@example.test",
    });
    f.mailer.registerTemplate({
      key: "test.ordinary", vars: ["name"],
      subject: () => "Order update", text: ({ name }) => `Hello ${String(name)}`,
    });

    await f.mailer.enqueue({
      template: "test.ordinary", to: { userId: 22 }, vars: { name: "Zeus Greene" }, idempotencyKey: "retry-failover-oversized",
    });
    await f.engine.execute((await f.engine.claim())!);
    const [after1] = await t.db.select().from(mailOutbox);
    expect(after1).toMatchObject({ state: "queued", reasonCode: "MAIL_PROVIDER_TRANSIENT_FAILURE" });
    expect(graph).toHaveBeenCalledTimes(1);
    expect(smtp.send).toHaveBeenCalledTimes(1);

    f.h.clock.advance(75_000);
    await f.engine.execute((await f.engine.claim())!);
    const [after2] = await t.db.select().from(mailOutbox);
    expect(after2).toMatchObject({ state: "accepted", payloadEnc: null });
    expect(graph).toHaveBeenCalledTimes(2);
    expect(smtp.send).toHaveBeenCalledTimes(2);
  });

  it("never auto-retries unknown, held/not_configured, permanent refusals, or deterministic Graph oversized payloads", async () => {
    const cases: { name: string; result: SmtpDeliveryResult; expectedMailState: string; expectedJobState: string; payloadKept: boolean }[] = [
      { name: "unknown", result: { outcome: "unknown" }, expectedMailState: "unknown", expectedJobState: "unknown", payloadKept: true },
      { name: "not_configured", result: { outcome: "not_configured" }, expectedMailState: "held", expectedJobState: "completed", payloadKept: true },
      { name: "permanent_refusal", result: { outcome: "rejected", retryable: false }, expectedMailState: "failed", expectedJobState: "failed", payloadKept: false },
      {
        name: "graph_payload_too_large",
        result: { outcome: "rejected", retryable: true, safeDetail: "graph_mail_payload_too_large" },
        expectedMailState: "failed",
        expectedJobState: "failed",
        payloadKept: true,
      },
    ];
    for (const c of cases) {
      const f = fixture();
      const { send } = setDelivery(f, "accepted");
      send.mockImplementation(async (): Promise<SmtpDeliveryResult> => c.result);
      await f.mailer.enqueue({ ...input, idempotencyKey: `no-retry-${c.name}` });
      await f.engine.execute((await f.engine.claim())!);
      const rows = await t.db.select().from(mailOutbox);
      const current = rows[rows.length - 1]!;
      const [job] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, current.jobPublicId!));
      expect(current.state, c.name).toBe(c.expectedMailState);
      expect(current.payloadEnc !== null, c.name).toBe(c.payloadKept);
      expect(job, c.name).toMatchObject({ state: c.expectedJobState, attempt: 1 });
      f.h.clock.advance(120 * 60_000);
      expect(await f.engine.claim(), c.name).toBeNull();
      expect(send, c.name).toHaveBeenCalledTimes(1);
    }
  });

  it("stops automatic mail retries at expiresAt instead of scheduling past the validity window", async () => {
    const f = fixture();
    const { send } = setDelivery(f, "rejected", true);
    f.mailer.registerTemplate({
      key: "test.ordinary", vars: ["name"],
      subject: () => "Order update", text: ({ name }) => `Hello ${String(name)}`,
    });
    await f.h.settings.set(MAIL_MAX_ATTEMPTS.key, 8);
    send.mockImplementation(async (): Promise<SmtpDeliveryResult> => ({ outcome: "rejected", retryable: true }));
    const expiresAt = new Date(f.h.clock.now().getTime() + 90_000);
    await f.mailer.enqueue({
      template: "test.ordinary", to: { userId: 22 }, vars: { name: "Zeus Greene" }, idempotencyKey: "stop-at-expiry", expiresAt,
    });

    // Attempt 1 fails at t=0 -> delay is 60s..75s (< 90s), so attempt 2 is queued.
    await f.engine.execute((await f.engine.claim())!);
    const [after1] = await t.db.select().from(mailOutbox);
    const [job1] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, after1!.jobPublicId!));
    expect(after1?.state).toBe("queued");
    expect(job1?.state).toBe("queued");
    expect(job1!.runAt.getTime()).toBeLessThan(expiresAt.getTime());

    // Attempt 2 runs at t=75s -> next base delay (120s) exceeds expiresAt (90s), so retries stop immediately.
    f.h.clock.advance(75_000);
    await f.engine.execute((await f.engine.claim())!);
    const [after2] = await t.db.select().from(mailOutbox);
    const [job2] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, after2!.jobPublicId!));
    expect(after2).toMatchObject({ state: "failed", reasonCode: "MAIL_PROVIDER_TRANSIENT_FAILURE" });
    expect(after2?.payloadEnc).not.toBeNull();
    expect(job2).toMatchObject({ state: "failed", attempt: 2, allowRetry: false });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("applies jobs.mail.retry_window_hours only to newly queued ordinary mail while keeping existing rows and shorter/sensitive/code caps fixed", async () => {
    expect(MAIL_RETRY_WINDOW_HOURS.default).toBe(72);
    expect(MAIL_RETRY_WINDOW_HOURS.schema.safeParse(23).success).toBe(false);
    expect(MAIL_RETRY_WINDOW_HOURS.schema.safeParse(24).success).toBe(true);
    expect(MAIL_RETRY_WINDOW_HOURS.schema.safeParse(168).success).toBe(true);
    expect(MAIL_RETRY_WINDOW_HOURS.schema.safeParse(169).success).toBe(false);

    const f = fixture();
    setDelivery(f, "accepted");
    f.mailer.registerTemplate({
      key: "test.ordinary", vars: ["name"],
      subject: () => "Order update", text: ({ name }) => `Hello ${String(name)}`,
    });
    const ordinary = { template: "test.ordinary", to: { userId: 22 }, vars: { name: "Zeus Greene" } };
    const baseMs = f.h.clock.now().getTime();

    // 1. Default 72h window for ordinary mail.
    await f.mailer.enqueue({ ...ordinary, idempotencyKey: "win-default" });
    const [defaultRow] = await t.db.select().from(mailOutbox);
    expect(defaultRow!.expiresAt.getTime() - baseMs).toBe(72 * 60 * 60_000);

    // 2. Changing setting to 120h leaves existing row untouched and applies to newly queued ordinary mail.
    await f.h.settings.set(MAIL_RETRY_WINDOW_HOURS.key, 120);
    await f.mailer.enqueue({ ...ordinary, idempotencyKey: "win-120h" });
    const rowsAfter120 = await t.db.select().from(mailOutbox);
    expect(rowsAfter120[0]!.expiresAt.getTime() - baseMs).toBe(72 * 60 * 60_000);
    expect(rowsAfter120[1]!.expiresAt.getTime() - baseMs).toBe(120 * 60 * 60_000);

    // 3. Explicit shorter TTL is preserved.
    const shortTtl = new Date(baseMs + 6 * 60 * 60_000);
    await f.mailer.enqueue({ ...ordinary, idempotencyKey: "win-short", expiresAt: shortTtl });
    const rowsAfterShort = await t.db.select().from(mailOutbox);
    expect(rowsAfterShort[2]!.expiresAt.getTime()).toBe(shortTtl.getTime());

    // 4. Sensitive template keeps main's behaviour: 30 min default, explicit expiresAt honoured up to 72h (not affected by 168h ordinary setting).
    await f.h.settings.set(MAIL_RETRY_WINDOW_HOURS.key, 168);
    await f.mailer.enqueue({ ...input, idempotencyKey: "win-sensitive-default" });
    await f.mailer.enqueue({
      ...input,
      idempotencyKey: "win-sensitive-explicit-48h",
      expiresAt: new Date(baseMs + 48 * 60 * 60_000),
    });
    await f.mailer.enqueue({
      ...input,
      idempotencyKey: "win-sensitive-explicit-cap-72h",
      expiresAt: new Date(baseMs + 120 * 60 * 60_000),
    });
    const rowsAfterSensitive = await t.db.select().from(mailOutbox);
    expect(rowsAfterSensitive[3]!.expiresAt.getTime() - baseMs).toBe(30 * 60_000);
    expect(rowsAfterSensitive[4]!.expiresAt.getTime() - baseMs).toBe(48 * 60 * 60_000);
    expect(rowsAfterSensitive[5]!.expiresAt.getTime() - baseMs).toBe(72 * 60 * 60_000);
  });
});
