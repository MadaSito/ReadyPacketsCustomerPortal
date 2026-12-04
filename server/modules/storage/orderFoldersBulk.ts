import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ModuleDeps } from "../../container.js";
import { conflict } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { AuditEventInput, ClaimedJob, JobResult, SessionPrincipal, Tx } from "../../core/types.js";
import { jobRuns } from "../jobs/schema.js";
import { assertCurrentStorageAdmin, assertLiveStorageCapability } from "./authz.js";
import { currentOrderFolderTemplate, isFolderDuplicateKey } from "./orderFolderTemplate.js";
import type { StageFolderOptions } from "./orderFolders.js";
import { storageOrderFolderRuns as runs, storageOrderFolderSets as folderSets } from "./schema.js";
import { storagePublicId } from "./validation.js";

export const ENSURE_ORDER_FOLDERS_BULK_JOB = "storage.ensure_order_folders_bulk";
const CHECK_RUN_JOB = "storage.check_order_folder_bulk";
export const bulkStartInput = z.strictObject({ scope: z.enum(["open", "all"]) });
export const bulkRunInput = z.strictObject({ runPublicId: storagePublicId });
const BATCH_SIZE = 50;
const MAX_PENDING = 30;
const MIN_SPACING_MS = 5_000;
const PAUSE_MS = 60_000;
const STALL_MS = 6 * 60 * 60_000;
const JOB_ATTEMPTS = 3;
const reason = { canceled: "ORDER_FOLDERS_BULK_CANCELED", changed: "TEMPLATE_CHANGED", stalled: "BULK_STALLED",
  failed: "ORDER_FOLDERS_BULK_FAILED", superseded: "ORDER_FOLDERS_BULK_SUPERSEDED", invalid: "ORDER_FOLDERS_BULK_INVALID_JOB" } as const;
const terminalEvents = { completed: "storage.order_folders.bulk_completed", canceled: "storage.order_folders.bulk_canceled",
  failed: "storage.order_folders.bulk_failed" } as const;
type Run = typeof runs.$inferSelect;
const runView = (run: Run | undefined) => run ? ({
  publicId: run.publicId, state: run.state, scope: run.scope, scanned: run.scanned, staged: run.staged,
  startedAt: run.createdAt.toISOString(), finishedAt: run.finishedAt?.toISOString() ?? null, reasonCode: run.reasonCode,
}) : null;
const running = () => eq(runs.runningSlot, 1);
const ownerScope = (run: Run) => and(eq(runs.id, run.id), eq(runs.state, "running"),
  run.jobPublicId ? eq(runs.jobPublicId, run.jobPublicId) : undefined);
const busy = () => conflict("ORDER_FOLDERS_BULK_RUNNING", "Another order-folder run is already in progress.");

export function createBulkOrderFolders(deps: ModuleDeps,
  stage: (orderPublicId: string, tx: Tx, options: StageFolderOptions) => Promise<number>) {
  const { audit, clock, db, jobs, services } = deps;
  const transaction = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn, { isolationLevel: "read committed" });
  const linkedJob = (run: Run) => run.jobPublicId ?? undefined;
  const oldest = (run: Run) => clock.now().getTime() - run.updatedAt.getTime() >= STALL_MS;
  const noOwner: JobResult = { outcome: "canceled", reasonCode: reason.superseded };
  const countBacklog = async (tx: Tx) => (await tx.select({ id: folderSets.id }).from(folderSets)
    .where(eq(folderSets.state, "pending")).limit(MAX_PENDING + 1)).length;

  async function finish(tx: Tx, run: Run, state: keyof typeof terminalEvents, context: {
    actor: AuditEventInput["actor"]; correlationId: string; jobId?: string; code?: string;
  }) {
    const now = clock.now();
    const [result] = await tx.update(runs).set({ state, reasonCode: context.code ?? null, updatedAt: now, finishedAt: now })
      .where(ownerScope(run));
    if (!result.affectedRows) return false;
    await audit.record({
      category: "integration", eventName: terminalEvents[state], action: "ensure_folders", outcome: state,
      severity: state === "failed" ? "ERROR" : "INFO", reasonCode: context.code, actor: context.actor,
      resource: { type: "storage_order_folder_run", publicId: run.publicId }, correlationId: context.correlationId,
      jobId: context.jobId, safeCounts: { scanned: run.scanned, staged: run.staged },
    }, tx);
    return true;
  }
  const jobContext = (job: ClaimedJob, code?: string) =>
    ({ actor: { role: "system" as const }, correlationId: job.correlationId, jobId: job.jobId, code });

  async function owned(tx: Tx, runPublicId: string, job: ClaimedJob) {
    job.signal.throwIfAborted();
    const [run] = await tx.select().from(runs).where(eq(runs.publicId, runPublicId)).limit(1).for("update");
    if (!run || run.state !== "running" || run.jobPublicId !== job.jobId) return null;
    await job.assertStillOwned(tx);
    return run;
  }

  async function rotate(tx: Tx, run: Run, job: ClaimedJob, delay: number) {
    const { jobId } = await jobs.enqueue(ENSURE_ORDER_FOLDERS_BULK_JOB, { runPublicId: run.publicId }, {
      correlationId: job.correlationId, maxAttempts: JOB_ATTEMPTS, runAt: new Date(clock.now().getTime() + delay),
    }, tx);
    await tx.update(runs).set({ jobPublicId: jobId, updatedAt: run.updatedAt }).where(ownerScope(run));
  }

  async function gate(tx: Tx, run: Run, job: ClaimedJob) {
    const template = (await currentOrderFolderTemplate(tx)) ?? null;
    if ((template?.version ?? 0) !== run.templateVersion) {
      await finish(tx, run, "canceled", jobContext(job, reason.changed));
      return { result: { outcome: "canceled", reasonCode: reason.changed } as const };
    }
    if (oldest(run)) {
      await finish(tx, run, "failed", jobContext(job, reason.stalled));
      return { result: { outcome: "failed", reasonCode: reason.stalled, retryable: false } as const };
    }
    return { template };
  }

  jobs.register(ENSURE_ORDER_FOLDERS_BULK_JOB, async (job): Promise<JobResult> => {
    const parsed = bulkRunInput.safeParse(job.payload);
    if (!parsed.success) return { outcome: "failed", reasonCode: reason.invalid, retryable: false };
    const { runPublicId } = parsed.data;
    try {
      const beginning = await transaction(async (tx) => {
        const run = await owned(tx, runPublicId, job);
        if (!run) return { result: noOwner };
        const check = await gate(tx, run, job);
        if (check.result) return { result: check.result };
        if (await countBacklog(tx) > MAX_PENDING) {
          await rotate(tx, run, job, PAUSE_MS);
          return { result: { outcome: "completed" } as const };
        }
        return { run };
      });
      if (beginning.result) return beginning.result;
      const snapshot = beginning.run;
      const candidates = await services.orders.listOrderIdsForFolders({
        afterId: snapshot.cursorOrderId, throughId: snapshot.upperOrderId, limit: BATCH_SIZE, scope: snapshot.scope,
      }, db);
      for (const candidate of candidates) {
        const result = await transaction(async (tx) => {
          // All order work takes the order row first, including re-checking its pinned scope. No run lock waits on it.
          const order = await services.orders.getOrderRefByPublicId(candidate.publicId, tx, { forUpdate: true });
          const eligible = order?.id === candidate.id && (await services.orders.listOrderIdsForFolders({
            afterId: candidate.id - 1, throughId: candidate.id, limit: 1, scope: snapshot.scope,
          }, tx)).some((row) => row.id === candidate.id && row.publicId === candidate.publicId);
          const run = await owned(tx, runPublicId, job);
          if (!run) return noOwner;
          if (candidate.id <= run.cursorOrderId || candidate.id > run.upperOrderId) return undefined;
          const check = await gate(tx, run, job);
          if (check.result) return check.result;
          if (eligible && await countBacklog(tx) > MAX_PENDING) {
            await rotate(tx, run, job, PAUSE_MS);
            return { outcome: "completed" } as const;
          }
          const now = clock.now();
          const runAt = new Date(Math.max(now.getTime(), run.nextOrderRunAt?.getTime() ?? 0));
          const staged = eligible ? await stage(candidate.publicId, tx, { correlationId: job.correlationId, runAt, template: check.template }) : 0;
          await tx.update(runs).set({
            cursorOrderId: candidate.id, scanned: run.scanned + 1, staged: run.staged + Number(staged > 0),
            ...(staged > 0 ? { nextOrderRunAt: new Date(runAt.getTime() + MIN_SPACING_MS) } : {}), updatedAt: now,
          }).where(ownerScope(run));
          return undefined;
        });
        if (result) return result;
      }
      return await transaction(async (tx): Promise<JobResult> => {
        const run = await owned(tx, runPublicId, job);
        if (!run) return noOwner;
        const check = await gate(tx, run, job);
        if (check.result) return check.result;
        if (candidates.length === BATCH_SIZE && run.cursorOrderId < run.upperOrderId) await rotate(tx, run, job, 0);
        else await finish(tx, run, "completed", jobContext(job));
        return { outcome: "completed", safeCounts: { scanned: run.scanned, staged: run.staged } };
      });
    } catch {
      job.signal.throwIfAborted();
      if (job.attempt < JOB_ATTEMPTS) return { outcome: "failed", reasonCode: reason.failed, retryable: true };
      await transaction(async (tx) => {
        const run = await owned(tx, runPublicId, job);
        if (run) await finish(tx, run, "failed", jobContext(job, reason.failed));
      });
      // Only fixed codes leave this handler; raw DB/provider errors can contain private folder data.
      return { outcome: "failed", reasonCode: reason.failed, retryable: false };
    }
  }, { retrySafe: true });

  // An exhausted/crashed job can become terminal without another handler invocation. Reconcile the owning
  // run out of band so polling remains read-only and an orphan cannot permanently prevent a new run.
  jobs.register(CHECK_RUN_JOB, async (job): Promise<JobResult> => transaction(async (tx) => {
    const [run] = await tx.select().from(runs).where(running()).limit(1).for("update");
    if (!run) return { outcome: "completed" };
    await job.assertStillOwned(tx);
    const [linked] = run.jobPublicId ? await tx.select({ state: jobRuns.state, correlationId: jobRuns.correlationId })
      .from(jobRuns).where(eq(jobRuns.publicId, run.jobPublicId)).limit(1) : [];
    const context = (code: string) => ({ ...jobContext(job, code),
      jobId: linkedJob(run), correlationId: linked?.correlationId ?? job.correlationId });
    if (oldest(run)) await finish(tx, run, "failed", context(reason.stalled));
    // Let the queue reaper retry interrupted claims; only react once the linked job is terminal.
    else if (!linked || (linked.state !== "running" && linked.state !== "queued")) await finish(tx, run, "failed", context(reason.failed));
    return { outcome: "completed" };
  }), { retrySafe: true });
  jobs.registerSchedule({ name: CHECK_RUN_JOB, type: CHECK_RUN_JOB, everyMs: PAUSE_MS });

  return {
    bulkStatus(principal: SessionPrincipal) {
      return transaction(async (tx) => {
        await assertLiveStorageCapability(deps, principal, tx);
        const [latest] = await tx.select().from(runs).orderBy(desc(runs.id)).limit(1);
        const { open, all } = await services.orders.countOrderIdsForFolders(tx);
        return { run: runView(latest), eligibleOrders: { open, all } };
      });
    },
    bulkStart(principal: SessionPrincipal, { scope }: z.infer<typeof bulkStartInput>, correlationId: string) {
      return transaction(async (tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        const [already] = await tx.select({ id: runs.id }).from(runs).where(running()).limit(1);
        if (already) throw busy();
        const template = await currentOrderFolderTemplate(tx);
        const { open, all, upperOrderId } = await services.orders.countOrderIdsForFolders(tx);
        const now = clock.now();
        const publicId = ulid(now.getTime());
        try {
          await tx.insert(runs).values({ publicId, scope, upperOrderId, templateVersion: template?.version ?? 0,
            requestedByUserId: principal.userId, createdAt: now, updatedAt: now });
        } catch (error) {
          if (isFolderDuplicateKey(error)) throw busy();
          throw error;
        }
        const { jobId } = await jobs.enqueue(ENSURE_ORDER_FOLDERS_BULK_JOB, { runPublicId: publicId },
          { correlationId, maxAttempts: JOB_ATTEMPTS }, tx);
        await tx.update(runs).set({ jobPublicId: jobId, updatedAt: now }).where(and(eq(runs.publicId, publicId), eq(runs.state, "running")));
        await audit.record({ eventName: "storage.order_folders.bulk_requested", category: "integration", action: "ensure_folders",
          outcome: "completed", severity: "INFO", actor: { role: principal.role, userId: principal.userId },
          resource: { type: "storage_order_folder_run", publicId }, correlationId, jobId, attributes: { scope },
          safeCounts: { eligible: scope === "open" ? open : all },
        }, tx);
        const [run] = await tx.select().from(runs).where(eq(runs.publicId, publicId)).limit(1);
        return { run: runView(run), eligibleOrders: { open, all } };
      });
    },
    bulkCancel(principal: SessionPrincipal, { runPublicId }: z.infer<typeof bulkRunInput>, correlationId: string) {
      return transaction(async (tx) => {
        await assertLiveStorageCapability(deps, principal, tx);
        const [run] = await tx.select().from(runs).where(eq(runs.publicId, runPublicId)).limit(1).for("update");
        if (!run || run.state !== "running") return { canceled: false };
        const canceled = await finish(tx, run, "canceled", { actor: { role: principal.role, userId: principal.userId },
          correlationId, jobId: linkedJob(run), code: reason.canceled });
        return { canceled };
      });
    },
  };
}
