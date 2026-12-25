import { and, asc, desc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { conflict, DomainError, forbidden, notFound, validation } from "../../core/errors.js";
import { ulid, ULID_PATTERN } from "../../core/ids.js";
import { getRequestContext } from "../../core/requestContext.js";
import type { DbOrTx, ModuleHealth, SessionPrincipal, Tx } from "../../core/types.js";
import { roleHasCapability, STEP_UP_CAPABILITIES, type Capability } from "../../../shared/capabilities.js";
import { EMAIL_CODE_MAIL_TEMPLATE } from "../../../shared/emailCodeMail.js";
import { EMAIL_CODE_DELIVERY_JOB } from "./mailPorts.js";
import type { MailBranding } from "../../../shared/mailBranding.js";
import { STEP_UP_MAX_AGE_MS } from "../../trpc/trpc.js";
import { TRASH_JOB_RETENTION_CLEANUP } from "../trash/jobNames.js";
import { renderBrandedMail } from "../mailTemplates/brandLayout.js";
import { wrapInertPreviewFallbackDocument } from "../mailTemplates/previewDocument.js";
import { inertPlainTextToDeliveryHtml, projectInertMailPreviewHtml, wrapDeliveryHtmlDocument } from "../mailTemplates/sanitizer.js";
import { createCustomerMaintenance } from "./customerMaintenance.js";
import { SUPERSEDABLE_SCHEDULED_TYPES } from "./housekeeping.js";
import { allowsMailCapture, mailAudit, mailEngineFor } from "./mail.js";
import { loadMailPreviewLogo } from "./mailBranding.js";
import { brandingSample, type MailBrandingSample } from "./mailBrandingSamples.js";
import { readMailPreview, storeMailPreview } from "./mailPreviewStore.js";
import { readPolicyNoticeMailStates } from "./policyNoticeJobs.js";
import { engineFor, ensureMaintenanceGate, gateDraining, jobAudit, MAINTENANCE_ID } from "./queue.js";
import { assertFactoryResetNotHeld } from "../factoryReset/gate.js";
import { FACTORY_RESET_STAGES } from "../factoryReset/schema.js";
import { type JOB_STATES, jobAttempts, jobMaintenance, jobRuns, type MAIL_STATES, mailAttempts, mailManualResends, mailOutbox, mailTransportAttempts } from "./schema.js";

type JobState = (typeof JOB_STATES)[number];
type MailState = (typeof MAIL_STATES)[number];
type Page = { limit?: number; cursor?: string };
export type JobList = Page & { type?: string; state?: JobState; unreconciledOnly?: boolean };

/** Increment 22 (docs/engineering/INCREMENT_22_CONTRACT.md): server cap on one bulk reconciliation. */
export const JOB_RECONCILE_BATCH_MAX = 100;
export const JOB_RECONCILE_CONFIRMATION = "RECONCILED";
/** One classification: a type outside the portal-only housekeeping list has an effect outside the portal. */
export const jobTypeHasExternalEffect = (type: string): boolean => !SUPERSEDABLE_SCHEDULED_TYPES.has(type);
export type ReconcileOutcome = "reconciled" | "not_found" | "skipped_already_reconciled" | "skipped_not_unknown";
export type ReconcileManyInput = { publicIds: readonly string[]; confirmation: string; externalSystemsChecked: boolean };
export type MailList = Page & { state?: MailState };
export type OutboxJobDisposition =
  | { state: "running_live" }
  | { state: "queued_live" }
  | { state: "settled_unknown" }
  | { state: "canceled_queued" }
  | { state: "missing" }
  | { state: "terminal"; jobState: Exclude<JobState, "queued" | "running"> };
const activeMessage = "Maintenance is in progress. Some operations are temporarily unavailable.";

const jobView = {
  publicId: jobRuns.publicId, type: jobRuns.type, state: jobRuns.state, correlationId: jobRuns.correlationId,
  attempt: jobRuns.attempt, maxAttempts: jobRuns.maxAttempts, reasonCode: jobRuns.reasonCode,
  allowRetry: sql<boolean>`(${jobRuns.type} <> ${TRASH_JOB_RETENTION_CLEANUP} and ${jobRuns.allowRetry})`.mapWith(Boolean),
  reconciledAt: jobRuns.reconciledAt, runAt: jobRuns.runAt, leaseUntil: jobRuns.leaseUntil,
  interruptionPending: jobRuns.interruptionPending,
  scheduleName: jobRuns.scheduleName, createdAt: jobRuns.createdAt, updatedAt: jobRuns.updatedAt,
};
const mailView = {
  publicId: mailOutbox.publicId, template: mailOutbox.template, state: mailOutbox.state, reasonCode: mailOutbox.reasonCode,
  correlationId: mailOutbox.correlationId, jobPublicId: mailOutbox.jobPublicId, generation: mailOutbox.generation,
  expiresAt: mailOutbox.expiresAt, createdAt: mailOutbox.createdAt, updatedAt: mailOutbox.updatedAt,
  hasPayload: sql<boolean>`${mailOutbox.payloadEnc} is not null`.mapWith(Boolean),
  contentExpiresAt: mailOutbox.contentExpiresAt,
};

function pageLimit(input: Page): number {
  if (input.cursor !== undefined && !ULID_PATTERN.test(input.cursor)) throw validation("INVALID_CURSOR", "This page cursor is not valid.");
  const limit = input.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw validation("INVALID_PAGE_LIMIT", "This page size is not valid.");
  return limit;
}

const DRIVER_ERROR_CODE = /^ER_[A-Z0-9_]{1,60}$/;
/** A MySQL driver code (e.g. ER_LOCK_WAIT_TIMEOUT) on the error or its causes; nothing else from the error is read. */
function driverErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && DRIVER_ERROR_CODE.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function pageOf<T extends { publicId: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.publicId : null };
}

export function createJobsAdmin(deps: ModuleDeps) {
  const { db, clock } = deps;
  const customerMaintenance = createCustomerMaintenance(deps);
  const unresolved = sql`(
    (${jobRuns.state} = 'unknown' and ${jobRuns.reconciledAt} is null)
     or (${jobRuns.state} = 'queued' and ${jobRuns.interruptionPending} = true)
  )`;
  // The upgrade gate's predicate (deploy/upgrade.sh): unknown outcome with no reconciliation recorded.
  const awaitingReconciliation = and(eq(jobRuns.state, "unknown"), isNull(jobRuns.reconciledAt))!;

  /**
   * The one reconciliation rule, shared by the single action and the batch. Locks the row, records
   * reconciledAt, drops the payload and writes `job.unknown.acknowledged` in the caller's transaction, so
   * a failed audit write rolls the reconciliation back.
   */
  async function reconcileUnknownJob(tx: Tx, publicId: string, batchId?: string) {
    const [row] = await tx.select().from(jobRuns).where(eq(jobRuns.publicId, publicId)).limit(1).for("update");
    if (!row) return { outcome: "not_found" as ReconcileOutcome, type: null, reconciledAt: null };
    if (row.state !== "unknown") return { outcome: "skipped_not_unknown" as ReconcileOutcome, type: row.type, reconciledAt: row.reconciledAt };
    if (row.reconciledAt) return { outcome: "skipped_already_reconciled" as ReconcileOutcome, type: row.type, reconciledAt: row.reconciledAt };
    const reconciledAt = clock.now();
    await tx.update(jobRuns).set({ reconciledAt, payloadEnc: null, updatedAt: reconciledAt }).where(eq(jobRuns.id, row.id));
    await jobAudit(deps, tx, row, "job.unknown.acknowledged", "completed", "JOB_RECONCILIATION_ATTESTED", false, undefined,
      batchId ? { batch_id: batchId, job_type: row.type } : undefined);
    return { outcome: "reconciled" as ReconcileOutcome, type: row.type, reconciledAt };
  }

  const mailer = () => {
    const implementation = mailEngineFor(deps.mailer);
    if (!implementation) throw new DomainError("UNAVAILABLE", "MAIL_ADMIN_UNAVAILABLE", "Mail administration is unavailable.");
    return implementation;
  };

  async function authorize(principal: SessionPrincipal | null, capability: Capability) {
    const now = clock.now().getTime();
    const liftedAt = principal?.stepUpAt?.getTime() ?? Number.NaN;
    const isFullAdmin = principal?.role === "admin" && principal.state === "full" && principal.pendingSteps.length === 0;
    const permitted = isFullAdmin && roleHasCapability(principal.role, capability);
    const fresh = !STEP_UP_CAPABILITIES.has(capability) || (liftedAt <= now && liftedAt >= now - STEP_UP_MAX_AGE_MS);
    if (permitted && fresh) return;
    await deps.audit.record({
      category: "security", eventName: "job.admin.denied", action: "authorize", outcome: "denied",
      reasonCode: permitted ? "STEP_UP_REQUIRED" : "CAPABILITY_NOT_GRANTED",
      actor: principal ? { userId: principal.userId, role: principal.role } : { role: "anonymous" },
      resource: { type: "job_admin" },
    });
    if (!permitted) throw forbidden("CAPABILITY_NOT_GRANTED");
    throw new DomainError("STEP_UP_REQUIRED", "STEP_UP_REQUIRED", "Confirm your password and authentication code to continue.", { capability });
  }

  async function isDraining(tx?: DbOrTx): Promise<boolean> {
    if (tx) return gateDraining(tx);
    const [gate] = await db.select({ active: jobMaintenance.active }).from(jobMaintenance)
      .where(eq(jobMaintenance.id, MAINTENANCE_ID)).limit(1);
    return gate?.active ?? false;
  }

  type FactoryResetBanner = { state: string; stage: string | null; stageIndex: number; stageCount: number };

  /** Increment 25 (D10.5): the factory reset's public state for banners; no counts. An unreadable run table reads as held. */
  async function factoryResetBanner(): Promise<FactoryResetBanner | null> {
    const reset = deps.services.factoryReset as ModuleDeps["services"]["factoryReset"] | undefined;
    if (!reset) return null;
    try {
      const run = await reset.gate.heldRun();
      return run ? { state: run.state, stage: run.stage, stageIndex: run.stageIndex, stageCount: FACTORY_RESET_STAGES.length } : null;
    } catch {
      return { state: "unknown", stage: null, stageIndex: 0, stageCount: FACTORY_RESET_STAGES.length };
    }
  }

  async function limitVerification(subject: "request" | "confirm") {
    const verdict = await deps.rateLimiter.consume("expensive", `mail:audit-copy:${subject}`, 1);
    if (!verdict.allowed) {
      throw new DomainError("RATE_LIMITED", "MAIL_AUDIT_RATE_LIMITED", "Wait before trying mailbox verification again.", {
        retryAfterSeconds: verdict.retryAfterSeconds,
      });
    }
  }

  type LiveCapability = "mail.manage" | "mail.content.read" | "maintenance.manage" | "jobs.mail.capture";
  async function assertCurrentAdminActor(principal: SessionPrincipal | null, capability: LiveCapability, tx: Tx) {
    const sessions = deps.services.identity?.sessions;
    if (!principal || !sessions?.assertCurrent) throw forbidden("ACTOR_UNVERIFIABLE");
    const current = await sessions.assertCurrent(principal, tx);
    if (current.role !== "admin" || current.pendingSteps.length || !roleHasCapability(current.role, capability)) {
      throw forbidden("CAPABILITY_NOT_GRANTED");
    }
    const now = clock.now().getTime();
    const at = current.stepUpAt?.getTime() ?? Number.NaN;
    if (!(at <= now && at >= now - STEP_UP_MAX_AGE_MS)) {
      throw new DomainError("STEP_UP_REQUIRED", "STEP_UP_REQUIRED", "Confirm your password and authentication code to continue.", { capability });
    }
  }

  async function withCurrentAdminActor<T>(principal: SessionPrincipal | null, capability: LiveCapability,
    run: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    let denied = false;
    try {
      return await db.transaction(async (tx) => {
        try { await assertCurrentAdminActor(principal, capability, tx); }
        catch (error) {
          denied = error instanceof DomainError;
          throw error;
        }
        return run(tx);
      });
    } catch (error) {
      if (denied) {
        await deps.audit.record({
          category: "security", eventName: "job.admin.denied", action: "authorize", outcome: "denied",
          reasonCode: capability === "maintenance.manage" ? "MAINTENANCE_ACTOR_NOT_CURRENT" : "MAIL_ACTOR_NOT_CURRENT",
          resource: { type: "job_admin" },
          actor: principal ? { userId: principal.userId, role: principal.role } : { role: "anonymous" },
        });
      }
      throw error;
    }
  }

  async function drainCounts(executor: Tx | typeof db) {
    const [counts] = await executor.select({
      running: sql<number>`coalesce(sum(${jobRuns.state} = 'running'), 0)`.mapWith(Number),
      unresolved: sql<number>`coalesce(sum(${unresolved}), 0)`.mapWith(Number),
    }).from(jobRuns).where(or(eq(jobRuns.state, "running"), unresolved));
    return counts ?? { running: 0, unresolved: 0 };
  }

  async function lockJob(tx: Tx, publicId: string) {
    const [row] = await tx.select().from(jobRuns).where(eq(jobRuns.publicId, publicId)).limit(1).for("update");
    return row;
  }

  async function cancelQueued(tx: Tx, row: typeof jobRuns.$inferSelect, system = false):
    Promise<{ publicId: string; state: "unknown" | "canceled" }> {
    const now = clock.now();
    const uncertain = row.interruptionPending;
    const state = uncertain ? "unknown" : "canceled";
    const reasonCode = uncertain ? "JOB_RETRY_CANCELED_UNCERTAIN" : "JOB_CANCELED";
    await tx.update(jobRuns).set({ state, reasonCode, interruptionPending: false, payloadEnc: null, updatedAt: now })
      .where(eq(jobRuns.id, row.id));
    if (row.type === "jobs.mail.deliver" || row.type === EMAIL_CODE_DELIVERY_JOB) {
      const [mail] = await tx.select().from(mailOutbox)
        .where(and(eq(mailOutbox.jobPublicId, row.publicId), eq(mailOutbox.state, "queued"))).limit(1).for("update");
      if (mail) {
        await tx.update(mailOutbox).set({ state: "canceled", reasonCode: "MAIL_CANCELED", payloadEnc: null, updatedAt: now })
          .where(eq(mailOutbox.id, mail.id));
        await mailAudit(deps, tx, mail, "job.mail.canceled", "canceled", "MAIL_CANCELED", system);
      }
    }
    await jobAudit(deps, tx, row, "job.canceled", "canceled", "JOB_CANCELED", system);
    if (uncertain) await jobAudit(deps, tx, row, "job.unknown", "unknown", reasonCode, system);
    return { publicId: row.publicId, state };
  }

  return {
    isDraining,
    policyNoticeMailStates: (keys: readonly string[], tx?: Tx) => readPolicyNoticeMailStates(db, keys, tx),
    // Always acquire this lock before locking the caller's outbox row. Never settle or mutate the prior job here.
    async canReplaceFailedOutboxJob(jobPublicId: string, expectedJobType: string, tx: Tx): Promise<boolean> {
      const row = await lockJob(tx, jobPublicId);
      return row?.type === expectedJobType && row.state === "failed" && !row.allowRetry && !row.interruptionPending
        && row.scheduleName === null;
    },
    async reconcileOutboxJob(jobPublicId: string, tx: Tx, options?: { cancelQueued?: boolean }): Promise<OutboxJobDisposition> {
      const row = await lockJob(tx, jobPublicId);
      if (!row) return { state: "missing" };
      if (row.state === "running") {
        const engine = engineFor(deps.jobs);
        if (!engine) throw new DomainError("UNAVAILABLE", "JOB_QUEUE_UNAVAILABLE", "The durable job queue is unavailable.");
        return engine.reconcileOutboxLease(tx, row);
      }
      if (row.state === "queued") {
        if (!options?.cancelQueued) return { state: "queued_live" };
        await cancelQueued(tx, row, true);
        return { state: "canceled_queued" };
      }
      return { state: "terminal", jobState: row.state };
    },
    async maintenanceBanner() {
      const active = await isDraining();
      return { active, message: active ? activeMessage : null, factoryReset: await factoryResetBanner() };
    },
    maintenance: {
      customerAccess: customerMaintenance.customerAccess,
    },
    async customerMaintenance(principal: SessionPrincipal | null) {
      await authorize(principal, "jobs.read");
      return customerMaintenance.read();
    },
    async setCustomerMaintenance(principal: SessionPrincipal | null, input: Parameters<typeof customerMaintenance.write>[1]) {
      await authorize(principal, "maintenance.manage");
      return withCurrentAdminActor(principal, "maintenance.manage", async (tx) => {
        // Increment 25 (D10.4): customer maintenance cannot be turned off while a factory reset holds the gate.
        if (!input.enabled) await assertFactoryResetNotHeld(tx, deps.clock.now());
        return customerMaintenance.write(principal!, input, tx);
      });
    },
    /** Increment 25 (D2): drain and customer-maintenance facts for the factory reset, locked FOR SHARE when `tx` is given. */
    async factoryResetDrainFacts(tx?: Tx) {
      const maintenance = tx ? await gateDraining(tx, "share") : await isDraining();
      const counts = await drainCounts(tx ?? db);
      const customerAccess = await customerMaintenance.customerAccess(tx);
      return { maintenance, running: counts.running, unresolved: counts.unresolved, customerMaintenance: customerAccess.active };
    },
    async workerMaintenance(principal: SessionPrincipal | null) {
      await authorize(principal, "jobs.read");
      const active = await isDraining();
      const counts = await drainCounts(db);
      return { active, ...counts, state: !active ? "open" as const : counts.unresolved > 0 ? "unproved" as const
        : counts.running > 0 ? "draining" as const : "queue_drained" as const, factoryReset: await factoryResetBanner() };
    },
    async setMaintenance(principal: SessionPrincipal | null, input: { active: boolean; expectedActive: boolean }) {
      await authorize(principal, "maintenance.manage");
      await ensureMaintenanceGate(deps);
      return db.transaction(async (tx) => {
        const current = await gateDraining(tx, "update");
        if (current !== input.expectedActive) throw conflict("MAINTENANCE_CHANGED", "The maintenance state changed. Refresh and try again.");
        if (current === input.active) return { active: current };
        // Increment 25 (D10.4): worker maintenance cannot be turned off while a factory reset holds the gate.
        if (!input.active) await assertFactoryResetNotHeld(tx, deps.clock.now());
        if (!input.active) {
          const counts = await drainCounts(tx);
          if (counts.running || counts.unresolved) {
            throw conflict("JOB_DRAIN_UNPROVED", "Maintenance remains enabled while jobs are running or have unresolved outcomes.");
          }
        }
        await tx.update(jobMaintenance).set({ active: input.active, updatedAt: clock.now() })
          .where(eq(jobMaintenance.id, MAINTENANCE_ID));
        await deps.audit.record({
          category: "job", eventName: "job.maintenance.changed", action: "transition", outcome: "completed",
          reasonCode: input.active ? "MAINTENANCE_ENABLED" : "MAINTENANCE_DISABLED",
          actor: { userId: principal!.userId, role: principal!.role }, resource: { type: "job_maintenance" },
        }, tx);
        return { active: input.active };
      }, { isolationLevel: "read committed" });
    },
    async list(principal: SessionPrincipal | null, input: JobList) {
      await authorize(principal, "jobs.read");
      const limit = pageLimit(input);
      const rows = await db.select(jobView).from(jobRuns).where(and(
        input.type === undefined ? undefined : eq(jobRuns.type, input.type),
        input.state === undefined ? undefined : eq(jobRuns.state, input.state),
        input.unreconciledOnly ? awaitingReconciliation : undefined,
        input.cursor === undefined ? undefined : lt(jobRuns.publicId, input.cursor),
      )).orderBy(desc(jobRuns.publicId)).limit(limit + 1);
      return pageOf(rows, limit);
    },
    async detail(principal: SessionPrincipal | null, publicId: string) {
      await authorize(principal, "jobs.read");
      const [job] = await db.select({ id: jobRuns.id, ...jobView }).from(jobRuns).where(eq(jobRuns.publicId, publicId)).limit(1);
      if (!job) throw notFound();
      const { id, ...publicJob } = job;
      const attempts = await db.select({
        attempt: jobAttempts.attempt, state: jobAttempts.state, reasonCode: jobAttempts.reasonCode,
        startedAt: jobAttempts.startedAt, finishedAt: jobAttempts.finishedAt, safeCounts: jobAttempts.safeCounts,
      }).from(jobAttempts).where(eq(jobAttempts.jobId, id)).orderBy(desc(jobAttempts.attempt)).limit(50);
      return { ...publicJob, attempts };
    },
    async cancel(principal: SessionPrincipal | null, publicId: string) {
      await authorize(principal, "jobs.manage");
      return db.transaction(async (tx) => {
        const row = await lockJob(tx, publicId);
        if (!row) throw notFound();
        if (row.state !== "queued") throw conflict("JOB_CANCEL_UNSAFE", "Only jobs that are waiting to run can be canceled.");
        return cancelQueued(tx, row);
      });
    },
    async retry(principal: SessionPrincipal | null, publicId: string) {
      await authorize(principal, "jobs.manage");
      await ensureMaintenanceGate(deps);
      return db.transaction(async (tx) => {
        if (await gateDraining(tx)) throw new DomainError("MAINTENANCE", "PORTAL_DRAINING", activeMessage);
        const [row] = await tx.select().from(jobRuns).where(eq(jobRuns.publicId, publicId)).limit(1).for("update");
        if (!row) throw notFound();
        if (row.type === TRASH_JOB_RETENTION_CLEANUP || row.type === EMAIL_CODE_DELIVERY_JOB
          || row.state !== "failed" || !row.allowRetry || row.payloadEnc === null || row.attempt >= 50) {
          throw conflict("JOB_RETRY_UNSAFE", "This job cannot be safely retried.");
        }
        const now = clock.now();
        await tx.update(jobRuns).set({
          state: "queued", allowRetry: false, maxAttempts: row.attempt + 1, runAt: now, updatedAt: now,
        }).where(eq(jobRuns.id, row.id));
        await jobAudit(deps, tx, row, "job.retry.queued", "completed", "JOB_ADMIN_RETRY");
        return { publicId: row.publicId, state: "queued" as const };
      });
    },
    async acknowledgeUnknown(principal: SessionPrincipal | null, publicId: string) {
      await authorize(principal, "maintenance.manage");
      return db.transaction(async (tx) => {
        const result = await reconcileUnknownJob(tx, publicId);
        if (result.outcome === "not_found") throw notFound();
        if (result.outcome !== "reconciled") {
          throw conflict("JOB_RECONCILIATION_UNAVAILABLE", "This job is not awaiting reconciliation.");
        }
        return { publicId, state: "unknown" as const, reconciledAt: result.reconciledAt };
      });
    },
    async reconcileMany(principal: SessionPrincipal | null, input: ReconcileManyInput) {
      await authorize(principal, "maintenance.manage");
      const ids = input.publicIds;
      if (ids.length === 0) throw validation("JOB_RECONCILE_BATCH_EMPTY", "Select at least one job.");
      if (ids.length > JOB_RECONCILE_BATCH_MAX) {
        throw validation("JOB_RECONCILE_BATCH_TOO_LARGE", `Select at most ${JOB_RECONCILE_BATCH_MAX} jobs.`, { max: JOB_RECONCILE_BATCH_MAX });
      }
      if (ids.some((id) => !ULID_PATTERN.test(id))) throw validation("JOB_RECONCILE_BATCH_INVALID_ID", "A selected job reference is not valid.");
      if (new Set(ids).size !== ids.length) throw validation("JOB_RECONCILE_BATCH_DUPLICATE", "A job was selected more than once.");
      if (input.confirmation !== JOB_RECONCILE_CONFIRMATION) {
        throw validation("JOB_RECONCILE_CONFIRMATION_INVALID", `Type ${JOB_RECONCILE_CONFIRMATION} to confirm.`);
      }
      const known = await db.select({ publicId: jobRuns.publicId, type: jobRuns.type }).from(jobRuns)
        .where(inArray(jobRuns.publicId, [...ids]));
      const typeOf = new Map(known.map((row) => [row.publicId, row.type]));
      if (!input.externalSystemsChecked && known.some((row) => jobTypeHasExternalEffect(row.type))) {
        throw validation("JOB_RECONCILE_ATTESTATION_REQUIRED", "Confirm that you have checked the other systems these jobs affect.");
      }
      const batchId = ulid(clock.now().getTime());
      const items: { publicId: string; outcome: ReconcileOutcome | "failed"; jobType: string | null; reconciledAt: Date | null }[] = [];
      for (const publicId of ids) {
        try {
          const result = await db.transaction((tx) => reconcileUnknownJob(tx, publicId, batchId));
          items.push({ publicId, outcome: result.outcome, jobType: result.type, reconciledAt: result.reconciledAt });
        } catch (error) {
          // The item's transaction rolled back: no reconciledAt, no per-job event. Other items continue.
          // Log the error class or code only: never its message text or the payload.
          const errorClass = error instanceof DomainError ? `${error.code}:${error.reasonCode}`
            : error instanceof Error ? error.name : typeof error;
          const dbErrorCode = driverErrorCode(error);
          deps.logger.warn("job reconciliation item failed", {
            component: "jobs.admin", job_id: publicId, batch_id: batchId,
            ...(dbErrorCode ? { db_error_code: dbErrorCode } : {}),
            error_class: /^[A-Za-z0-9_:]{1,80}$/.test(errorClass) ? errorClass : "unrecognised",
            request_id: getRequestContext()?.requestId ?? null, trace_id: getRequestContext()?.traceId ?? null,
          });
          items.push({ publicId, outcome: "failed", jobType: typeOf.get(publicId) ?? null, reconciledAt: null });
        }
      }
      const tally = (outcome: (typeof items)[number]["outcome"]) => items.filter((item) => item.outcome === outcome).length;
      const reconciledTypes = items.filter((item) => item.outcome === "reconciled").map((item) => item.jobType ?? "");
      const counts = {
        requested: ids.length, reconciled: tally("reconciled"),
        skipped_already_reconciled: tally("skipped_already_reconciled"), skipped_not_unknown: tally("skipped_not_unknown"),
        not_found: tally("not_found"), failed: tally("failed"),
      };
      try {
        await deps.audit.record({
          category: "job", eventName: "job.unknown.batch_reconciled", action: "reconcile_batch",
          outcome: counts.failed ? "failed" : "completed", reasonCode: "JOB_RECONCILIATION_ATTESTED",
          resource: { type: "job_admin" },
          attributes: { batch_id: batchId, external_systems_checked: input.externalSystemsChecked },
          safeCounts: {
            ...counts,
            external_effect: reconciledTypes.filter(jobTypeHasExternalEffect).length,
            housekeeping: reconciledTypes.filter((type) => !jobTypeHasExternalEffect(type)).length,
          },
        });
      } catch {
        throw new DomainError("AUDIT_UNAVAILABLE", "JOB_RECONCILE_SUMMARY_UNRECORDED",
          "The jobs were processed but the batch summary could not be recorded. Refresh to see their state.", { batchId });
      }
      // The operator's audit reference: the Audit Centre finds the batch's events by this request_id.
      return { batchId, requestId: getRequestContext()?.requestId ?? null, items, counts };
    },
    async awaitingReconciliation(principal: SessionPrincipal | null, input: { type?: string } = {}) {
      await authorize(principal, "jobs.read");
      const where = and(awaitingReconciliation, input.type === undefined ? undefined : eq(jobRuns.type, input.type));
      const grouped = await db.select({ type: jobRuns.type, count: sql<number>`count(*)`.mapWith(Number) })
        .from(jobRuns).where(where).groupBy(jobRuns.type).orderBy(asc(jobRuns.type));
      const jobs = await db.select({ publicId: jobRuns.publicId, type: jobRuns.type }).from(jobRuns).where(where)
        .orderBy(asc(jobRuns.createdAt), asc(jobRuns.publicId)).limit(JOB_RECONCILE_BATCH_MAX);
      const total = grouped.reduce((sum, row) => sum + row.count, 0);
      return {
        total,
        byType: grouped.map((row) => ({ type: row.type, count: row.count, externalEffect: jobTypeHasExternalEffect(row.type) })),
        jobs, truncated: total > jobs.length, batchMax: JOB_RECONCILE_BATCH_MAX,
      };
    },
    async schedules(principal: SessionPrincipal | null) {
      await authorize(principal, "jobs.read");
      const active = await isDraining();
      const now = clock.now().getTime();
      const schedules = engineFor(deps.jobs)?.schedules() ?? [];
      return {
        paused: active,
        items: await Promise.all(schedules.map(async (entry) => {
          const [last] = await db.select({ jobId: jobRuns.publicId, slot: jobRuns.scheduleSlot, state: jobRuns.state })
            .from(jobRuns).where(eq(jobRuns.scheduleName, entry.name)).orderBy(desc(jobRuns.scheduleSlot)).limit(1);
          return { ...entry, last: last ?? null, nextSlot: new Date((Math.floor(now / entry.everyMs) + 1) * entry.everyMs) };
        })),
      };
    },
    /** R12: derived attention items for allow-listed schedules with 3 or more non-completed slots in a row. */
    async scheduleAttention(principal: SessionPrincipal | null) {
      await authorize(principal, "jobs.read");
      return { items: await engineFor(deps.jobs)?.scheduleAttention() ?? [] };
    },
    async listMail(principal: SessionPrincipal | null, input: MailList) {
      await authorize(principal, "jobs.read");
      const limit = pageLimit(input);
      const query = db.select(mailView).from(mailOutbox).where(and(
        input.state === undefined ? undefined : eq(mailOutbox.state, input.state),
        input.cursor === undefined ? undefined : lt(mailOutbox.publicId, input.cursor),
      )).orderBy(desc(mailOutbox.publicId)).limit(limit + 1);
      const rows = await query;
      const now = clock.now();
      const canReadCaptures = allowsMailCapture(deps.config.deploymentProfile)
        && rows.some((row) => row.state === "captured" && row.expiresAt > now)
        && await (mailEngineFor(deps.mailer)?.captureEnabled() ?? false);
      const canReadContent = rows.some(({ contentExpiresAt }) => contentExpiresAt && contentExpiresAt > now)
        && !!await mailEngineFor(deps.mailer)?.retentionDays();
      const safe = rows.map(({ hasPayload, contentExpiresAt, ...row }) => {
        const ordinary = row.template !== EMAIL_CODE_MAIL_TEMPLATE;
        return {
          ...row,
          canResend: ordinary && hasPayload && ["held", "failed", "unknown"].includes(row.state) && row.expiresAt > now && row.generation < 20,
          canViewCapture: ordinary && row.state === "captured" && row.expiresAt > now && canReadCaptures,
          canViewContent: ordinary && canReadContent && !!contentExpiresAt && contentExpiresAt > now,
        };
      });
      return pageOf(safe, limit);
    },
    async mailDetail(principal: SessionPrincipal | null, publicId: string) {
      await authorize(principal, "jobs.read");
      const [row] = await db.select({ id: mailOutbox.id }).from(mailOutbox).where(eq(mailOutbox.publicId, publicId)).limit(1);
      if (!row) throw notFound();
      const prior = await db.select({
        generation: mailAttempts.generation, state: mailAttempts.state, reasonCode: mailAttempts.reasonCode,
        startedAt: mailAttempts.startedAt, finishedAt: mailAttempts.finishedAt,
      }).from(mailAttempts).where(eq(mailAttempts.mailId, row.id)).orderBy(desc(mailAttempts.generation)).limit(20);
      const deliveries = await db.select({
        generation: mailTransportAttempts.generation, state: mailTransportAttempts.state,
        reasonCode: mailTransportAttempts.reasonCode, startedAt: mailTransportAttempts.startedAt,
        finishedAt: mailTransportAttempts.finishedAt, transport: mailTransportAttempts.transport, purpose: mailTransportAttempts.purpose,
      }).from(mailTransportAttempts).where(eq(mailTransportAttempts.mailId, row.id)).orderBy(desc(mailTransportAttempts.id)).limit(60);
      const manual = await db.select({ generation: mailManualResends.generation, queuedAt: mailManualResends.queuedAt })
        .from(mailManualResends).where(eq(mailManualResends.mailId, row.id)).orderBy(desc(mailManualResends.generation)).limit(20);
      const attempts = [...deliveries, ...prior.map((item) => ({ ...item, transport: null, purpose: "legacy" as const })),
        ...manual.map(({ generation, queuedAt }) => ({
          generation, startedAt: queuedAt, finishedAt: queuedAt, transport: null,
          purpose: "manual_resend_after_unknown" as const, state: "queued" as const, reasonCode: "MAIL_DUPLICATE_RISK_ACKNOWLEDGED",
        }))]
        .sort((a, b) => b.generation - a.generation || b.startedAt.getTime() - a.startedAt.getTime());
      return { publicId, attempts };
    },
    async resend(principal: SessionPrincipal | null, publicId: string, options: {
      acknowledgeDuplicateRisk?: true; expectedGeneration?: number;
    } = {}) {
      const acknowledged = options.acknowledgeDuplicateRisk === true;
      await authorize(principal, acknowledged ? "mail.manage" : "jobs.manage");
      await ensureMaintenanceGate(deps);
      const queueResend = async (tx: Tx) => {
        if (await gateDraining(tx)) throw new DomainError("MAINTENANCE", "PORTAL_DRAINING", activeMessage);
        return mailer().resend(tx, publicId, {
          expectedGeneration: options.expectedGeneration, duplicateRiskAcceptedBy: acknowledged ? principal! : undefined,
        });
      };
      return acknowledged ? withCurrentAdminActor(principal, "mail.manage", queueResend) : db.transaction(queueResend);
    },
    async capture(principal: SessionPrincipal | null, publicId: string) {
      await authorize(principal, "jobs.mail.capture");
      return withCurrentAdminActor(principal, "jobs.mail.capture", (tx) => mailer().viewCapture(tx, publicId));
    },
    async mailContent(principal: SessionPrincipal | null, publicId: string) {
      await authorize(principal, "mail.content.read");
      return withCurrentAdminActor(principal, "mail.content.read", (tx) => mailer().viewContent(tx, publicId));
    },
    async auditCopyStatus(principal: SessionPrincipal | null) {
      await authorize(principal, "mail.manage");
      return mailer().auditCopyStatus();
    },
    async previewMailBranding(principal: SessionPrincipal, branding: MailBranding, sample: MailBrandingSample) {
      await authorize(principal, "mail.manage");
      await withCurrentAdminActor(principal, "mail.manage", async () => undefined);
      const now = clock.now();
      const canonicalOrigin = deps.config.canonicalOrigin;
      const content = brandingSample(sample, canonicalOrigin, { preview: true });
      const inert = projectInertMailPreviewHtml(content.html);
      const bare = {
        html: wrapInertPreviewFallbackDocument(inert ? wrapDeliveryHtmlDocument(inert) : inertPlainTextToDeliveryHtml(content.text)),
        text: content.text,
      };
      let rendered = bare;
      if (branding.enabled) {
        try {
          rendered = renderBrandedMail({
            ...content, branding, canonicalOrigin, year: now.getUTCFullYear(),
            logo: loadMailPreviewLogo(branding), mode: "preview",
          });
        } catch { /* The independently inert preview is safe on layout failure. */ }
      }
      const previewId = storeMailPreview({ userId: principal.userId, sessionId: principal.sessionId, now }, rendered.html);
      return { previewId, text: rendered.text };
    },
    async readMailBrandingPreview(principal: SessionPrincipal, previewId: string) {
      await authorize(principal, "mail.manage");
      return withCurrentAdminActor(principal, "mail.manage", async () => readMailPreview({
        userId: principal.userId, sessionId: principal.sessionId, now: clock.now(),
      }, previewId));
    },
    async sendMailBrandingTest(principal: SessionPrincipal, sample: MailBrandingSample) {
      await authorize(principal, "mail.manage");
      const limit = await deps.rateLimiter.consume("expensive", `mail.branding.send_test:${principal.userId}`, 1);
      if (!limit.allowed) throw new DomainError("RATE_LIMITED", "MAIL_TEST_RATE_LIMITED", "Wait before sending another test e-mail.", {
        retryAfterSeconds: limit.retryAfterSeconds,
      });
      await ensureMaintenanceGate(deps);
      return withCurrentAdminActor(principal, "mail.manage", async (tx) => {
        if (await gateDraining(tx)) throw new DomainError("MAINTENANCE", "PORTAL_DRAINING", activeMessage);
        const recipient = await deps.services.identity.getUser(principal.userId, { tx });
        if (!recipient || recipient.role !== "admin" || recipient.status !== "active" || recipient.emailVerified !== true) {
          throw new DomainError("FORBIDDEN", "MAIL_TEST_RECIPIENT_UNAVAILABLE", "Confirm your account e-mail address before sending a test.");
        }
        return mailer().enqueueBrandingTest(principal, sample, tx);
      });
    },
    async requestAuditCopyVerification(principal: SessionPrincipal | null) {
      await authorize(principal, "mail.manage");
      await limitVerification("request");
      await ensureMaintenanceGate(deps);
      return withCurrentAdminActor(principal, "mail.manage", async (tx) => {
        if (await gateDraining(tx)) throw new DomainError("MAINTENANCE", "PORTAL_DRAINING", activeMessage);
        return mailer().requestAuditCopyVerification(tx);
      });
    },
    async confirmAuditCopyVerification(principal: SessionPrincipal | null, code: string): Promise<{ verified: true }> {
      await authorize(principal, "mail.manage");
      await limitVerification("confirm");
      const result = await withCurrentAdminActor(principal, "mail.manage", (tx) => mailer().confirmAuditCopyVerification(tx, code));
      if (!result.verified) throw validation("MAIL_AUDIT_CODE_INVALID", "The code is invalid or expired. Request a new code and try again.");
      return { verified: true };
    },
    async health(): Promise<ModuleHealth[]> {
      const now = clock.now();
      const [queueCounts] = await db.select({
        queued: sql<number>`coalesce(sum(${jobRuns.state} = 'queued'), 0)`.mapWith(Number),
        running: sql<number>`coalesce(sum(${jobRuns.state} = 'running'), 0)`.mapWith(Number),
        stuck: sql<number>`coalesce(sum(${jobRuns.state} = 'running' and ${jobRuns.leaseUntil} <= ${now.toISOString().slice(0, 23).replace("T", " ")}), 0)`.mapWith(Number),
        unknown: sql<number>`coalesce(sum(${jobRuns.state} = 'unknown'), 0)`.mapWith(Number),
        unresolved: sql<number>`coalesce(sum(${unresolved}), 0)`.mapWith(Number),
      }).from(jobRuns).where(or(eq(jobRuns.state, "queued"), eq(jobRuns.state, "running"), eq(jobRuns.state, "unknown")));
      const [oldest] = await db.select({ readyAt: jobRuns.runAt }).from(jobRuns).where(and(eq(jobRuns.state, "queued"), lte(jobRuns.runAt, now)))
        .orderBy(asc(jobRuns.runAt)).limit(1);
      const [mail] = await db.select({
        held: sql<number>`coalesce(sum(${mailOutbox.state} = 'held'), 0)`.mapWith(Number),
        unknown: sql<number>`coalesce(sum(${mailOutbox.state} = 'unknown'), 0)`.mapWith(Number),
      }).from(mailOutbox).where(or(eq(mailOutbox.state, "held"), eq(mailOutbox.state, "unknown")));
      const degraded = Boolean(queueCounts?.stuck || queueCounts?.unresolved);
      return [
        { component: "jobs.queue", checkedAt: now, state: degraded ? "degraded" : "ok",
          summary: degraded ? "The queue has stuck jobs or unresolved outcomes." : "The queue is reachable.",
          metrics: { ...queueCounts, oldestQueuedSeconds: oldest ? Math.floor((now.getTime() - oldest.readyAt.getTime()) / 1000) : 0 } },
        { component: "jobs.mail", checkedAt: now, state: mail?.held || mail?.unknown ? "degraded" : "ok",
          summary: mail?.held || mail?.unknown ? "Some messages are held or have unknown outcomes." : "The outbox is reachable.",
          metrics: mail },
      ];
    },
  };
}
