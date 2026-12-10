import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { DEFAULT_ORDER_FILE_FOLDER_TEMPLATE, isResolvedOrderFileFolder, safeOrderFileFolderValue } from "../../../shared/orderFileFolder.js";
import { folderKindOf, isRawFolderSegment, orderStorageLayout, phaseOf, resolveRouteAFileCopyPath, resolveRouteBFileCopyPath, type OrderStorageLayoutKind, type OrderStorageRoot } from "../../../shared/orderFolderPlan.js";
import type { ManagedFileSyncRole, StageFileSyncPlan } from "../../../shared/orderStageFileSync.js";
import type { ModuleDeps } from "../../container.js";
import { conflict, DomainError, forbidden, notFound, validation } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { ClaimedJob, JobResult, SessionPrincipal, Tx } from "../../core/types.js";
import { isAutomationOrigin } from "../audit/tap.js";
import { orderFiles } from "../files/schema.js";
import { jobRuns } from "../jobs/schema.js";
import { orders } from "../orders/schema.js";
import { liveOrderPredicate } from "../orders/trashGate.js";
import { assertCurrentStorageAdmin } from "./authz.js";
import { StorageAdapterError, type StorageAdapter } from "./contracts.js";
import {
  canQueueManualOrderFileCopy,
  classifyInactiveConnectionReason,
  isStorageConnectionAuthenticated,
  storageCopyReason,
  type CopyTargetMeta,
  type SpecificInactiveConnectionCode,
  type StagedCopyIntentAuditLink,
} from "./fileCopies.js";
import { resolveOrderStorageCustomerRef } from "./orderCustomerRef.js";
import { storageAssignments, storageConnections as connections, storageManagedFileCopies as copies, storageManagedOrderRoots as roots } from "./schema.js";
import { copySegment, storagePublicId, storageTest } from "./validation.js";

export const managedTargetUpdate = storageTest.extend({ mode: z.enum(["phase_files", "receipts"]).nullable(), confirm: z.literal(true) });
export const managedResyncScope = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("file"), orderPublicId: storagePublicId, filePublicId: storagePublicId }),
  z.strictObject({ scope: z.literal("order"), orderPublicId: storagePublicId }),
  z.strictObject({ scope: z.literal("target"), publicId: storagePublicId }),
]);
export const managedResyncInput = z.strictObject({ scope: managedResyncScope, previewToken: z.string().min(32).max(1024) });
export const managedOrderInput = z.strictObject({ orderPublicId: storagePublicId, cursor: storagePublicId.optional() });
type Scope = z.infer<typeof managedResyncScope>;
type Row = typeof copies.$inferSelect;
type Connection = typeof connections.$inferSelect;
const COPY_JOB = "storage.copy_managed_order_file";
const RECOVER_JOB = "storage.reconcile_interrupted_file_sync";
const MAX_RESYNC = 100;
const MAX_TRIES = 5;
const target = z.strictObject({ path: z.array(copySegment).min(1).max(8), name: copySegment, ownerUserId: z.number().int().positive(),
  visibility: z.enum(["staff_only", "customer_visible"]).nullable(), invalidPath: z.literal(true).optional(),
  automationOrigin: z.literal(true).optional() });
const jobBody = z.strictObject({
  publicId: storagePublicId,
  inspect: z.boolean(),
  tryNo: z.number().int().min(1).max(MAX_TRIES),
  uploadOrigin: z.literal(true).optional(),
});
type Target = z.infer<typeof target>;
type RootInput = { orderPublicId: string; orderReference: string; customerReference: string | null; ownerUserId: number };
const targetAad = (id: string) => `storage_managed_file_copies.target_enc:${id}`;
const previewAad = (userId: number, sessionId: string) => `storage_managed_file_copies.resync_preview:${userId}:${sessionId}`;
const previewProof = z.strictObject({ expiresAt: z.number().int(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/u) });
export const isManagedFileSyncTargetEnabled = (r: Connection | undefined, mode: "phase_files" | "receipts") =>
  !!r && r.enabled && isStorageConnectionAuthenticated(r) && (r.kind === "sharepoint" || r.kind === "onedrive") &&
  r.fileSyncMode === mode && r.fileSyncWriteTestVersion === r.destinationVersion;
const modeFor = (role: ManagedFileSyncRole) => role === "receipt" ? "receipts" : "phase_files";
const inactive = () => notFound("STORAGE_COPY_SOURCE_INACTIVE");
const targetInactive = () => notFound("STORAGE_FILE_SYNC_TARGET_INACTIVE");
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const liveCopyOrder = () => sql`exists (select 1 from ${orders} where ${orders.publicId} = ${copies.orderPublicId} and ${liveOrderPredicate()})`;
const enabled = isManagedFileSyncTargetEnabled;

export type StageManagedTargetNowResult =
  | ({ ok: true } & StagedCopyIntentAuditLink)
  | {
      ok: false;
      cause:
        | "forbidden"
        | "not_current"
        | "unavailable"
        | "in_progress"
        | "not_connected_m365"
        | "not_connected"
        | "disabled"
        | "visibility_changed"
        | "unsealed"
        | "unsealed_staff_only"
        | "unknown_job"
        | "destination_changed";
    };

const POTENTIALLY_WRITTEN_MANAGED_CODES = new Set([
  "STORAGE_FILE_SYNC_INTEGRITY_MISMATCH",
  "STORAGE_FILE_SYNC_REMOTE_PRESENT",
  "STORAGE_FILE_SYNC_REMOTE_UNCONFIRMED",
]);

/**
 * True when a terminal Route B row has no recorded remote item (`hasRemoteId === false`) and either:
 * - stopped at a pre-write stage (outside `POTENTIALLY_WRITTEN_MANAGED_CODES` and uncertain outcomes), or
 * - ended in an uncertain outcome (`unknown`, `STORAGE_FILE_SYNC_UNCERTAIN`, `STORAGE_FILE_SYNC_OUTCOME_UNKNOWN`)
 *   and has administrator clearance (`jobs.admin.acknowledgeUnknown` or an exact destination-generation advance).
 *   That clearance is an administrator attestation of accepted uncertainty, not proof that no remote file was written.
 */
export function canStartFreshManagedCopy(input: {
  state: string;
  hasRemoteId: boolean;
  reasonCode: string | null;
  hasOperatorClearanceForUncertain: boolean;
}): boolean {
  if (input.hasRemoteId) return false;
  if (input.state !== "failed" && input.state !== "blocked" && input.state !== "unknown") return false;
  if (
    input.state === "unknown" ||
    input.reasonCode === "STORAGE_FILE_SYNC_UNCERTAIN" ||
    input.reasonCode === "STORAGE_FILE_SYNC_OUTCOME_UNKNOWN"
  ) {
    return input.hasOperatorClearanceForUncertain;
  }
  return !POTENTIALLY_WRITTEN_MANAGED_CODES.has(input.reasonCode ?? "");
}

/** Increment 18 (R17/R20): a frozen managed root. Legacy rows (no layout in the JSON) are legacy_name, segments [customer, order]. */
export type FrozenOrderRoot = OrderStorageRoot & { ownerUserId: number };
const frozenRootJson = z.union([
  z.strictObject({ layout: z.enum(["legacy_name", "customer_id"]), customer: copySegment, order: copySegment,
    segments: z.array(copySegment).min(1).max(6), ownerUserId: z.number().int().positive() }),
  z.strictObject({ customer: copySegment, order: copySegment, ownerUserId: z.number().int().positive() }),
]);
/** Decodes a stored root; null when the layout inside the encrypted value does not match the column (R31). */
export function decodeFrozenRoot(json: unknown, columnLayout: OrderStorageLayoutKind): FrozenOrderRoot | null {
  const parsed = frozenRootJson.parse(json);
  const root: FrozenOrderRoot = "layout" in parsed ? { ...parsed, segments: [...parsed.segments] }
    : { layout: "legacy_name", customer: parsed.customer, order: parsed.order, segments: [parsed.customer, parsed.order], ownerUserId: parsed.ownerUserId };
  return root.layout === columnLayout ? root : null;
}
/** The earlier (legacy) root kept after the switch: segments only, never shown outside the admin list. */
export const previousRootJson = z.strictObject({ layout: z.literal("legacy_name"), customer: copySegment, order: copySegment,
  segments: z.array(copySegment).min(1).max(6) });
export const managedRootAad = (orderPublicId: string) => `storage_managed_order_roots.root_enc:${orderPublicId}`;
/** R31: the earlier root uses the same scheme, with its own column name in the AAD. */
export const previousRootAad = (orderPublicId: string) => `storage_managed_order_roots.previous_root_enc:${orderPublicId}`;

export function createManagedFileSync(deps: ModuleDeps, adapterFor: (row: Connection) => StorageAdapter) {
  const { clock, audit, db, crypto, services, jobs, storage } = deps;
  const transaction = <T>(f: (tx: Tx) => Promise<T>) => db.transaction(f, { isolationLevel: "read committed" });
  const auditAdmin = (principal: SessionPrincipal, action: string, correlationId: string, tx: Tx, publicId?: string,
    count?: number, outcome: "attempted" | "completed" | "failed" = "completed") =>
    audit.record({ category: "integration", eventName: `storage.file_sync.${action}`, action, outcome, correlationId,
      actor: { userId: principal.userId, role: principal.role },
      ...(publicId ? { resource: { type: "storage_connection", publicId } } : {}),
      ...(count !== undefined ? { safeCounts: { intents: count } } : {}) }, tx);
  async function getConnection(id: string, tx: Tx, lock = false) {
    const query = tx.select().from(connections).where(eq(connections.publicId, id)).limit(1);
    return (await (lock ? query.for("update") : query))[0];
  }
  async function assertDestination(row: Row, tx: Tx) {
    const r = await getConnection(row.connectionPublicId, tx, true);
    if (!r || !enabled(r, modeFor(row.role)) || r.destinationVersion !== row.destinationVersion) throw targetInactive();
    return r;
  }
  /**
   * Increment 18 (R17/R18/R20/R31): THE frozen managed root of an order. A missing row is built from
   * orderStorageLayout (customer ID layout, never names) and frozen when `create`; existing rows keep their
   * frozen layout. Null (no path, the copy is refused) when the customer ID is missing, erased or unusable as a
   * folder name (R26), when the owner binding differs, or when the encrypted layout does not match the column.
   * `lock` re-reads the row FOR UPDATE (copy and provisioning jobs at copy time).
   */
  async function liveRoot(input: RootInput, tx: Tx): Promise<FrozenOrderRoot | null> {
    if (!input.customerReference) return null;
    const source = await services.orders.getOrderFolderPlanSource?.({ orderPublicId: input.orderPublicId }, tx).catch(() => null) ?? null;
    const layout = orderStorageLayout(source ?? { template: DEFAULT_ORDER_FILE_FOLDER_TEMPLATE },
      { customerRef: input.customerReference, orderReference: input.orderReference });
    return layout ? { ...layout, ownerUserId: input.ownerUserId } : null;
  }
  async function getRoot(input: RootInput, tx: Tx, create = true, lock = false): Promise<FrozenOrderRoot | null> {
    const read = () => tx.select({ rootEnc: roots.rootEnc, layout: roots.layout }).from(roots).where(eq(roots.orderPublicId, input.orderPublicId));
    let [r] = await (lock ? read().for("update") : read());
    if (!r && !create) return liveRoot(input, tx);
    if (!r) {
      const live = await liveRoot(input, tx);
      if (!live) return null;
      await tx.insert(roots).values({ orderPublicId: input.orderPublicId, createdAt: clock.now(), layout: "customer_id",
        rootEnc: crypto.encrypt(JSON.stringify(live), managedRootAad(input.orderPublicId)),
      }).onDuplicateKeyUpdate({ set: { id: sql`${roots.id}` } });
      [r] = await read().for("update");
    }
    if (!r) throw new Error("STORAGE_ORDER_ROOT_UNAVAILABLE");
    const frozen = decodeFrozenRoot(JSON.parse(crypto.decrypt(r.rootEnc, managedRootAad(input.orderPublicId))), r.layout);
    return frozen && frozen.ownerUserId === input.ownerUserId ? frozen : null;
  }
  /**
   * Increment 18 (R21/R31): copy-time re-read of the frozen root under its row lock. A queued copy whose target was
   * built under a legacy root that an administrator has since switched is rebased onto the customer-ID root (the
   * relative phase folder is kept). Nothing remote is moved: only the destination of the copy that has not been
   * sent yet changes. Returns null when no rebase applies. Lock order: order -> owner -> file -> root -> copy row.
   */
  async function rebasedTargetPath(orderPublicId: string, path: readonly string[], tx: Tx): Promise<string[] | null> {
    const [r] = await tx.select({ rootEnc: roots.rootEnc, layout: roots.layout, previousRootEnc: roots.previousRootEnc })
      .from(roots).where(eq(roots.orderPublicId, orderPublicId)).for("update");
    if (!r || r.layout !== "customer_id" || !r.previousRootEnc) return null;
    const current = decodeFrozenRoot(JSON.parse(crypto.decrypt(r.rootEnc, managedRootAad(orderPublicId))), r.layout);
    const previous = previousRootJson.parse(JSON.parse(crypto.decrypt(r.previousRootEnc, previousRootAad(orderPublicId))));
    if (!current) throw validation("STORAGE_FILE_SYNC_FOLDER_INVALID", "The configured phase folder is too long or invalid.");
    if (previous.segments.length > path.length || previous.segments.some((segment, i) => path[i] !== segment)) return null;
    const next = [...current.segments, ...path.slice(previous.segments.length)];
    if (next.length > 8 || !isResolvedOrderFileFolder(next)) {
      throw validation("STORAGE_FILE_SYNC_FOLDER_INVALID", "The configured phase folder is too long or invalid.");
    }
    return next;
  }
  /** R31: when the order's root was switched to the customer-ID layout (row lock held), else null. */
  async function rootSwitchedAt(orderPublicId: string, tx: Tx): Promise<Date | null> {
    const [r] = await tx.select({ layout: roots.layout, switchedAt: roots.layoutSwitchedAt }).from(roots)
      .where(eq(roots.orderPublicId, orderPublicId)).for("update");
    return r?.layout === "customer_id" ? r.switchedAt ?? null : null;
  }
  async function queue(
    row: Row, tx: Tx, correlationId?: string, inspect = false, tryNo = 1, delaySeconds = 0, uploadOrigin = false,
  ): Promise<string> {
    const { jobId } = await jobs.enqueue(COPY_JOB, {
      publicId: row.publicId, inspect, tryNo, ...(uploadOrigin ? { uploadOrigin: true as const } : {}),
    }, {
      maxAttempts: 1, correlationId, ...(delaySeconds > 0 ? { runAt: new Date(clock.now().getTime() + delaySeconds * 1000) } : {}),
    }, tx);
    await tx.update(copies).set({ jobPublicId: jobId, updatedAt: clock.now(), ...(inspect ? {} :
      { state: "queued" as const, reasonCode: null, finishedAt: null }) }).where(eq(copies.id, row.id));
    return jobId;
  }
  async function stageWithJob(
    input: {
      orderPublicId: string; sourcePublicId: string; role: ManagedFileSyncRole; destination: Connection;
      target: Target; correlationId?: string; uploadOrigin?: boolean; avoidPublicId?: string;
    },
    tx: Tx,
  ): Promise<{ copyPublicId: string; jobId: string } | null> {
    if (!isResolvedOrderFileFolder(input.target.path) || !isResolvedOrderFileFolder([input.target.name])) return null;
    const now = clock.now();
    let bump = now.getTime();
    let publicId: string;
    do {
      publicId = ulid(bump++);
    } while (publicId === input.avoidPublicId);
    await tx.insert(copies).values({ publicId, orderPublicId: input.orderPublicId, sourcePublicId: input.sourcePublicId,
      connectionPublicId: input.destination.publicId, destinationVersion: input.destination.destinationVersion, role: input.role,
      targetEnc: crypto.encrypt(JSON.stringify(input.target), targetAad(publicId)), createdAt: now, updatedAt: now,
    }).onDuplicateKeyUpdate({ set: { id: sql`${copies.id}` } });
    const [row] = await tx.select().from(copies).where(eq(copies.publicId, publicId));
    if (!row) return null;
    const jobId = await queue(row, tx, input.correlationId, false, 1, 0, input.uploadOrigin === true);
    return { copyPublicId: publicId, jobId };
  }
  async function stage(
    input: {
      orderPublicId: string; sourcePublicId: string; role: ManagedFileSyncRole; destination: Connection;
      target: Target; correlationId?: string; uploadOrigin?: boolean;
    },
    tx: Tx,
  ): Promise<number> {
    return (await stageWithJob(input, tx)) ? 1 : 0;
  }
  function readTarget(row: Row) {
    return target.parse(JSON.parse(crypto.decrypt(row.targetEnc, targetAad(row.publicId))));
  }
  async function readSource(
    row: Row, destination: Target, tx: Tx, jobCorrelationId?: string | null, uploadOrigin = false,
  ) {
    if (row.role === "receipt") {
      const order = await services.orders.getOrderRefByPublicId(row.orderPublicId, tx, { forUpdate: true });
      if (!order || order.lockState !== "none" || order.ownerUserId !== destination.ownerUserId) throw inactive();
      const owner = await services.identity.getUser(order.ownerUserId, { tx, forUpdate: true });
      if (owner?.status !== "active") throw inactive();
      const pdf = await services.compliance.receipts.getFileSyncPdf({ receiptPublicId: row.sourcePublicId, orderPublicId: row.orderPublicId }, tx);
      if (!pdf || pdf.length === 0 || pdf.length > 8 * 1024 * 1024) throw inactive();
      return { size: pdf.length, sha256: sha256(pdf), contentType: "application/pdf", pdf, storageKey: null } as const;
    }
    const file = await services.files.getOrderFileCopySource(row.sourcePublicId, tx);
    // Structural default: every staff/backfill/replacement job requires a current version and upload-equivalent visibility/routing;
    // only the original upload-time automatic job (`uploadOrigin: true` without automation correlation/target) is exempt from currentVersion.
    const automationJob = destination.automationOrigin === true || isAutomationOrigin(jobCorrelationId);
    const exemptUploadJob = uploadOrigin === true && !automationJob;
    if (file.orderPublicId !== row.orderPublicId || file.ownerUserId !== destination.ownerUserId ||
        file.visibility !== destination.visibility) throw inactive();
    if (file.visibility === "staff_only" && row.role !== "originals") throw inactive();
    if (automationJob && (file.visibility !== "customer_visible" || !file.currentVersion)) throw inactive();
    if (!exemptUploadJob) {
      if (!file.currentVersion) throw inactive();
      if (file.visibility !== "customer_visible" && file.visibility !== "staff_only") throw inactive();
      if (file.visibility === "staff_only") {
        const livePlan = await planStageIntents(row.sourcePublicId, row.orderPublicId, tx, {
          connectionPublicId: row.connectionPublicId,
          requireReady: true,
        });
        if (!livePlan.handled || !livePlan.entries.some((e) => e.role === "originals" && e.destination.publicId === row.connectionPublicId)) {
          throw inactive();
        }
      }
    }
    return { size: file.size, sha256: file.sha256, contentType: file.contentType, pdf: null, storageKey: file.storageKey } as const;
  }
  async function finish(row: Row, job: ClaimedJob, tx: Tx, state: Row["state"], reasonCode: string | null, remoteId?: string) {
    const at = clock.now();
    await tx.update(copies).set({ state, reasonCode, finishedAt: at, updatedAt: at,
      ...(remoteId ? { remoteIdEnc: crypto.encrypt(remoteId, `storage_managed_file_copies.remote_id_enc:${row.publicId}`) } : {}),
    }).where(and(eq(copies.id, row.id), eq(copies.jobPublicId, job.jobId)));
    await audit.record({ category: "integration", eventName: `storage.file_sync.${state === "copied" ? "completed" : state}`,
      action: "copy", outcome: state === "copied" ? "completed" : state === "unknown" ? "unknown" : state === "blocked" ? "refused" : "failed",
      actor: { role: "system" }, orderPublicId: row.orderPublicId, jobId: job.jobId, correlationId: job.correlationId,
      resource: { type: "storage_managed_file_copy", publicId: row.publicId }, ...(reasonCode ? { reasonCode } : {}),
    }, tx);
  }
  async function report(row: Row, job: ClaimedJob, state: Row["state"], code?: string) {
    const reference = { source: "file_sync" as const, dedupKey: row.publicId, correlationId: job.correlationId };
    try {
      if (state === "copied") await services.opsAlerts.resolve(reference);
      else if (code && code !== "STORAGE_COPY_SOURCE_INACTIVE") await services.opsAlerts.emit({ ...reference,
        code, orderPublicId: row.orderPublicId, severity: state === "unknown" ? "critical" : "error",
        title: state === "unknown" ? "Microsoft 365 file sync needs reconciliation" : "Microsoft 365 file sync blocked",
      });
    } catch { /* The durable transfer result must survive an unavailable alert service. */ }
  }
  jobs.register(COPY_JOB, async (job): Promise<JobResult> => {
    const parsed = jobBody.safeParse(job.payload);
    if (!parsed.success) return { outcome: "failed", reasonCode: "STORAGE_FILE_SYNC_INVALID_JOB", retryable: false };
    const { publicId, inspect, tryNo, uploadOrigin } = parsed.data;
    const [row] = await db.select().from(copies).where(eq(copies.publicId, publicId)).limit(1);
    if (!row || row.jobPublicId !== job.jobId || row.state === "copied" || row.reasonCode === "STORAGE_COPY_ORDER_TRASHED") {
      return { outcome: "completed" };
    }
    let body: Readable | undefined;
    const readOnly = inspect || row.state === "copying" || row.state === "unknown";
    try {
      let destination = readTarget(row);
      if (destination.invalidPath) throw validation("STORAGE_FILE_SYNC_FOLDER_INVALID", "The configured phase folder is too long or invalid.");
      const prepared = await transaction(async (tx) => {
        await job.assertStillOwned(tx);
        if (readOnly && !await services.orders.getOrderRefByPublicId(row.orderPublicId, tx, { forUpdate: true })) throw inactive();
        const source = readOnly ? null : await readSource(row, destination, tx, job.correlationId, uploadOrigin === true);
        // R31: re-read the frozen root and layout under its row lock; never for an attempt already sent (inspect).
        const rebased = readOnly ? null : await rebasedTargetPath(row.orderPublicId, destination.path, tx);
        const connection = await assertDestination(row, tx);
        const [locked] = await tx.select().from(copies).where(eq(copies.id, row.id)).for("update");
        if (!locked || locked.jobPublicId !== job.jobId || locked.reasonCode === "STORAGE_COPY_ORDER_TRASHED") throw inactive();
        if (rebased) {
          destination = { ...destination, path: rebased };
          await tx.update(copies).set({ targetEnc: crypto.encrypt(JSON.stringify(destination), targetAad(row.publicId)) })
            .where(eq(copies.id, row.id));
        }
        if (!readOnly) await tx.update(copies).set({ state: "copying", updatedAt: clock.now() }).where(eq(copies.id, row.id));
        await audit.record({ category: "integration", eventName: "storage.file_sync.attempted", action: readOnly ? "inspect" : "copy",
          outcome: "attempted", actor: { role: "system" }, orderPublicId: row.orderPublicId, jobId: job.jobId,
          correlationId: job.correlationId, resource: { type: "storage_managed_file_copy", publicId: row.publicId } }, tx);
        return { source, connection };
      });
      const adapter = adapterFor(prepared.connection);
      const { source } = prepared;
      if (!source) {
        const existence = await adapter.inspectExact?.(destination.path, destination.name, job.signal);
        const code = existence === "present" ? "STORAGE_FILE_SYNC_REMOTE_PRESENT" : "STORAGE_FILE_SYNC_REMOTE_UNCONFIRMED";
        await transaction(async (tx) => { await job.assertStillOwned(tx); await finish(row, job, tx, "unknown", code); });
        await report(row, job, "unknown", code);
        return { outcome: "unknown", reasonCode: code };
      }
      const beforeWrite = () => transaction(async (tx) => {
        job.signal.throwIfAborted();
        await job.assertStillOwned(tx);
        const current = await readSource(row, destination, tx, job.correlationId, uploadOrigin === true);
        if (current.sha256 !== source.sha256 || current.size !== source.size || current.storageKey !== source.storageKey) throw inactive();
        await assertDestination(row, tx);
        const [locked] = await tx.select({ jobPublicId: copies.jobPublicId }).from(copies).where(eq(copies.id, row.id)).for("update");
        if (locked?.jobPublicId !== job.jobId) throw inactive();
      });
      if (source.pdf) body = Readable.from([source.pdf]);
      else {
        const local = await storage.stat(source.storageKey).catch(() => null);
        if (!local || local.size !== source.size || local.sha256 !== source.sha256) throw new StorageAdapterError("INTEGRITY_MISMATCH");
        body = await storage.get(source.storageKey).catch(() => { throw new StorageAdapterError("PROVIDER_UNAVAILABLE", true); });
      }
      await beforeWrite();
      const result = await adapter.put({ path: destination.path, name: destination.name, size: source.size, sha256: source.sha256,
        contentType: source.contentType, body, beforeWrite, exactCreate: true, signal: job.signal });
      if (result.size !== source.size || !result.remoteId || !result.verifiedTransportDigest) throw new StorageAdapterError("OUTCOME_UNKNOWN");
      await transaction(async (tx) => { await job.assertStillOwned(tx); await finish(row, job, tx, "copied", null, result.remoteId); });
      await report(row, job, "copied");
      return { outcome: "completed", safeCounts: { files: 1 } };
    } catch (error) {
      job.signal.throwIfAborted();
      const stopped = error instanceof DomainError && ["STORAGE_COPY_SOURCE_INACTIVE", "STORAGE_FILE_SYNC_TARGET_INACTIVE",
        "STORAGE_FILE_SYNC_FOLDER_INVALID"].includes(error.reasonCode);
      const adapterError = error instanceof StorageAdapterError ? error : null;
      const uncertain = readOnly || (!stopped && (!adapterError || adapterError.code === "OUTCOME_UNKNOWN"));
      const code = uncertain ? "STORAGE_FILE_SYNC_UNCERTAIN" : stopped ? error.reasonCode : `STORAGE_FILE_SYNC_${adapterError?.code}`;
      const providerDelay = adapterError?.retryAfterSeconds ?? 0;
      const retry = !uncertain && adapterError?.retryable && tryNo < MAX_TRIES && providerDelay <= 86_400;
      const state = uncertain ? "unknown" : stopped ? "blocked" : "failed";
      await transaction(async (tx) => {
        await job.assertStillOwned(tx);
        await finish(row, job, tx, state, code);
        // Ruling: the upload-time exemption covers the original delivery chain only — the upload-time job
        // and its automatic transport retries; any staff-initiated or backfill replacement omits uploadOrigin.
        if (retry) await queue(row, tx, job.correlationId, false, tryNo + 1,
          Math.max(30 * 2 ** tryNo, providerDelay), uploadOrigin === true);
        else if (uncertain && !readOnly) await queue(row, tx, job.correlationId, true, 1, 30);
      });
      if (!retry) await report(row, job, state, code);
      return uncertain ? { outcome: "unknown", reasonCode: code } : { outcome: "failed", reasonCode: code, retryable: false };
    } finally { body?.destroy(); }
  });
  jobs.register(RECOVER_JOB, async (job) => {
    return transaction(async (tx) => {
      await job.assertStillOwned(tx);
      // An interrupted copy never schedules another write. Start a read-only inspection once.
      const interrupted = await tx.select({ copy: copies }).from(copies).innerJoin(jobRuns, eq(jobRuns.publicId, copies.jobPublicId))
        .where(and(liveCopyOrder(), inArray(copies.state, ["queued", "copying"]), inArray(jobRuns.state, ["unknown", "failed"])))
        .orderBy(copies.id).limit(50);
      let inspected = 0;
      for (const { copy } of interrupted) {
        const [current] = await tx.select().from(copies).where(eq(copies.id, copy.id)).for("update");
        if (!current || current.jobPublicId !== copy.jobPublicId || current.state !== copy.state) continue;
        await tx.update(copies).set({ state: "unknown", reasonCode: "STORAGE_FILE_SYNC_UNCERTAIN", updatedAt: clock.now() }).where(eq(copies.id, current.id));
        await queue(current, tx, job.correlationId, true);
        inspected++;
      }
      return { outcome: "completed", safeCounts: { inspected } };
    });
  }, { retrySafe: true });
  jobs.registerSchedule({ name: RECOVER_JOB, type: RECOVER_JOB, everyMs: 120_000 });

  const PHASE_ROLES = ["originals", "conversionStaging", "intakeDelivery"] as const;
  type PhaseRole = (typeof PHASE_ROLES)[number];

  function allowedPhaseRolesForFile(file: {
    visibility: string;
    derivative: boolean;
    conversionState: string | null;
  }): readonly PhaseRole[] {
    if (file.visibility === "staff_only") return ["originals"];
    if (file.visibility !== "customer_visible") return [];
    if (file.derivative) return ["conversionStaging", "intakeDelivery"];
    if (file.conversionState !== null) return ["originals"];
    return ["originals", "intakeDelivery"];
  }

  async function planStageIntents(
    filePublicId: string,
    orderPublicId: string,
    tx: Tx,
    options?: { connectionPublicId?: string; requireReady?: boolean },
  ) {
    const file = await services.files.getOrderFileCopySource(filePublicId, tx).catch((error: unknown) => {
      if (error instanceof DomainError && error.reasonCode === "STORAGE_COPY_SOURCE_INACTIVE") return null;
      throw error;
    });
    if (!file || file.orderPublicId !== orderPublicId) {
      return { handled: false as const, managedOwnsPhase: false as const, entries: [] as const };
    }
    const kind = folderKindOf(file.contentType);
    // Increment 15 (R2, R3b): stageKey when present; else the phase containing statusKey in the pinned workflow.
    let resolvedStageKey = file.stageKey;
    if (!resolvedStageKey) {
      const routing = await services.orders.getOrderFileFolderRouting?.({
        orderPublicId, statusKey: file.statusKey ?? "", slotKey: file.slotKey, stageKey: null, kind,
      }, tx) ?? null;
      resolvedStageKey = routing?.phaseKey ?? null;
    }
    if (!resolvedStageKey) {
      return { handled: false as const, managedOwnsPhase: false as const, entries: [] as const };
    }
    const plan = await services.orders.stages.getOrderStageFileSync({ orderPublicId, stageKey: resolvedStageKey }, tx);
    if (!plan) {
      return { handled: false as const, managedOwnsPhase: false as const, entries: [] as const };
    }
    const allConfiguredIds = [...new Set(PHASE_ROLES.flatMap((role) => plan.fileSync[role] ? [plan.fileSync[role]] : []))];
    // Increment 15 (R3a): "Do not transfer" across the phase returns handled=false so Route A (`order_files`) is not suppressed.
    if (!allConfiguredIds.length) {
      return { handled: false as const, managedOwnsPhase: false as const, entries: [] as const };
    }
    const destinations = await tx.select().from(connections).where(inArray(connections.publicId, allConfiguredIds));
    const validPhaseDestination = (id: string | null | undefined) => {
      if (!id) return undefined;
      const dest = destinations.find((r) => r.publicId === id);
      if (!dest || (dest.kind !== "sharepoint" && dest.kind !== "onedrive") || dest.fileSyncMode !== "phase_files") return undefined;
      return dest;
    };
    const managedOwnsPhase = PHASE_ROLES.some((role) => validPhaseDestination(plan.fileSync[role]) !== undefined);
    if (!managedOwnsPhase) {
      return { handled: false as const, managedOwnsPhase: false as const, entries: [] as const };
    }
    const allowedRoles = allowedPhaseRolesForFile(file);
    const filteredRoles = options?.connectionPublicId
      ? allowedRoles.filter((role) => plan.fileSync[role] === options.connectionPublicId)
      : allowedRoles;
    const entries = filteredRoles.flatMap((role) => {
      const destination = validPhaseDestination(plan.fileSync[role]);
      if (!destination) return [];
      if (options?.requireReady && !enabled(destination, "phase_files")) return [];
      return [{ role, destination }];
    });
    // When managed routing owns this phase (e.g. intakeDelivery is configured while originals is null for a staff-only file),
    // keep handled=true so staff-only NEVER falls back to Route A (`order_files`).
    return { handled: true as const, managedOwnsPhase: true as const, allowedRoles, file, kind, plan, entries };
  }

  async function buildResolvedTargets(
    filePublicId: string,
    orderPublicId: string,
    tx: Tx,
    options?: {
      connectionPublicId?: string;
      role?: PhaseRole;
      requireReady?: boolean;
      createRoot?: boolean;
      requireCustomerVisibleCurrent?: boolean;
      stampAutomationOrigin?: boolean;
    },
  ) {
    const planned = await planStageIntents(filePublicId, orderPublicId, tx, {
      connectionPublicId: options?.connectionPublicId, requireReady: options?.requireReady,
    });
    if (!planned.handled) return { handled: false as const, managedOwnsPhase: false as const, entries: [] as const };
    const { file, kind, plan, entries, allowedRoles } = planned;
    if (!entries.length) {
      return { handled: true as const, managedOwnsPhase: true as const, file, allowedRoles, entries: [] as const };
    }
    if (options?.requireCustomerVisibleCurrent && (file.visibility !== "customer_visible" || !file.currentVersion)) {
      return { handled: true as const, managedOwnsPhase: true as const, file, allowedRoles, entries: [] as const };
    }
    const frozen = await getRoot(file, tx, options?.createRoot ?? true);
    if (!frozen) return { handled: true as const, managedOwnsPhase: true as const, file, allowedRoles, entries: [] as const };
    const resolvedPath = resolveRouteBFileCopyPath(frozen, plan, kind, {
      customer_ref: file.customerReference, order_ref: file.orderReference, order_name: file.orderName,
      slot: file.slotKey ?? "unslotted",
      yyyy: String(file.createdAt.getUTCFullYear()).padStart(4, "0"),
      mm: String(file.createdAt.getUTCMonth() + 1).padStart(2, "0"),
      customer_folder: frozen.customer, order_number: frozen.order,
    });
    const path = resolvedPath ?? frozen.segments;
    const invalidPath = resolvedPath ? undefined : (true as const); // Display a blocked transfer; never send to this fallback path.
    const ext = /^[a-z0-9]{1,12}$/u.test(file.extension) ? file.extension : "bin";
    const stem = safeOrderFileFolderValue(file.displayName.replace(/\.[^.]*$/u, ""), 75);
    const resolvedEntries = entries
      .filter(({ role }) => !options?.role || role === options.role)
      .map(({ role, destination }) => {
        const itemTarget: Target = {
          path,
          name: `${stem} - ${role} - ${filePublicId}.${ext}`,
          ownerUserId: file.ownerUserId,
          visibility: file.visibility,
          ...(invalidPath ? { invalidPath } : {}),
          ...(options?.stampAutomationOrigin ? { automationOrigin: true as const } : {}),
        };
        const targetDigest = sha256(JSON.stringify(itemTarget));
        return { role, destination, target: itemTarget, targetDigest };
      });
    return { handled: true as const, managedOwnsPhase: true as const, file, allowedRoles, entries: resolvedEntries };
  }

  async function stagePlannedFile(
    filePublicId: string,
    orderPublicId: string,
    tx: Tx,
    options?: { connectionPublicId?: string; correlationId?: string; uploadOrigin?: boolean },
  ): Promise<{ handled: boolean; queued: number }> {
    const automationOrigin = isAutomationOrigin(options?.correlationId);
    const exemptUpload = options?.uploadOrigin === true && !automationOrigin;
    const resolved = await buildResolvedTargets(filePublicId, orderPublicId, tx, {
      connectionPublicId: options?.connectionPublicId,
      createRoot: true,
      requireCustomerVisibleCurrent: !exemptUpload,
      stampAutomationOrigin: !exemptUpload,
    });
    if (!resolved.handled) return { handled: false, queued: 0 };
    let queued = 0;
    for (const { role, destination, target: itemTarget } of resolved.entries) {
      queued += await stage({
        orderPublicId, sourcePublicId: filePublicId, role, destination, correlationId: options?.correlationId,
        target: itemTarget, uploadOrigin: exemptUpload,
      }, tx);
    }
    return { handled: true, queued };
  }

  async function isLiveCustomerVisibleFile(row: Row, tx: Tx): Promise<boolean> {
    if (row.role === "receipt") return true;
    try {
      if (readTarget(row).visibility !== "customer_visible") return false;
    } catch {
      return false;
    }
    const source = await services.files.getOrderFileCopySource(row.sourcePublicId, tx).catch(() => null);
    return source?.visibility === "customer_visible";
  }

  async function summarize(tx: Tx, scope: Scope) {
    const condition = scope.scope === "target" ? eq(copies.connectionPublicId, scope.publicId) :
      and(eq(copies.orderPublicId, scope.orderPublicId), scope.scope === "file" ? eq(copies.sourcePublicId, scope.filePublicId) : undefined);
    const rawRows = await tx.select({ copy: copies, jobState: jobRuns.state }).from(copies)
      .leftJoin(jobRuns, eq(jobRuns.publicId, copies.jobPublicId)).leftJoin(connections, eq(connections.publicId, copies.connectionPublicId))
      .where(and(liveCopyOrder(), condition, or(inArray(copies.state, ["failed", "blocked", "unknown"]), eq(jobRuns.state, "unknown")),
        sql`coalesce(${jobRuns.state}, '') not in ('queued', 'running')`,
        eq(connections.enabled, true), isNotNull(connections.credentialsEnc), inArray(connections.kind, ["sharepoint", "onedrive"]),
        eq(connections.destinationVersion, copies.destinationVersion), eq(connections.fileSyncWriteTestVersion, connections.destinationVersion),
        sql`${connections.fileSyncMode} = case when ${copies.role} = 'receipt' then 'receipts' else 'phase_files' end`,
        sql`coalesce(${copies.reasonCode}, '') <> 'STORAGE_FILE_SYNC_FOLDER_INVALID'`,
        scope.scope === "file" ? undefined : sql`coalesce(${copies.reasonCode}, '') not in
          ('STORAGE_FILE_SYNC_REMOTE_PRESENT', 'STORAGE_FILE_SYNC_REMOTE_UNCONFIRMED', 'STORAGE_COPY_SOURCE_INACTIVE')`))
      .orderBy(copies.id).limit(MAX_RESYNC * 2 + 1);
    const eligibleRows: typeof rawRows = [];
    for (const r of rawRows) {
      // Bulk resync never creates or replaces jobs for staff-only files (or files tightened to staff-only).
      if (!(await isLiveCustomerVisibleFile(r.copy, tx))) continue;
      eligibleRows.push(r);
      if (eligibleRows.length > MAX_RESYNC) break;
    }
    const candidates = eligibleRows.slice(0, MAX_RESYNC);
    // Increment 15 (R5): order/file resync also picks up live files skipped before R3 fixes (no copy row yet),
    // bound to exact (file, connection, role, destinationVersion, targetDigest) and capped at MAX_RESYNC.
    const missing: {
      filePublicId: string;
      role: PhaseRole;
      connectionPublicId: string;
      destinationVersion: number;
      targetDigest: string;
    }[] = [];
    let hasMoreMissing = false;
    if (scope.scope !== "target") {
      const rawFileIds = scope.scope === "file" ? [scope.filePublicId] : (
        (await services.files.listOrderFilesForSync?.(scope.orderPublicId, tx))?.filter((f) => f.sourceAvailable).map((f) => f.filePublicId) ??
        (await services.files.listOrderFileCopyCandidates?.(scope.orderPublicId, tx) ?? [])
      );
      const fileIds = [...new Set(rawFileIds)].slice(0, 200);
      const existingRows = fileIds.length ? await tx.select({
        sourcePublicId: copies.sourcePublicId, connectionPublicId: copies.connectionPublicId, role: copies.role,
      }).from(copies).where(and(
        eq(copies.orderPublicId, scope.orderPublicId),
        inArray(copies.sourcePublicId, fileIds),
        inArray(copies.role, ["originals", "conversionStaging", "intakeDelivery"]),
      )) : [];
      const existingKeys = new Set(existingRows.map((r) => `${r.sourcePublicId}:${r.connectionPublicId}:${r.role}`));
      const room = Math.max(0, MAX_RESYNC - candidates.length);
      for (const filePublicId of fileIds) {
        const resolved = await buildResolvedTargets(filePublicId, scope.orderPublicId, tx, {
          requireReady: true, createRoot: false, requireCustomerVisibleCurrent: true, stampAutomationOrigin: true,
        });
        if (!resolved.handled) continue;
        for (const { role, destination, target: itemTarget, targetDigest } of resolved.entries) {
          if (itemTarget.invalidPath || !isResolvedOrderFileFolder(itemTarget.path) || !isResolvedOrderFileFolder([itemTarget.name])) continue;
          if (existingKeys.has(`${filePublicId}:${destination.publicId}:${role}`)) continue;
          if (missing.length >= room) {
            hasMoreMissing = true;
            break;
          }
          missing.push({
            filePublicId,
            role,
            connectionPublicId: destination.publicId,
            destinationVersion: destination.destinationVersion,
            targetDigest,
          });
        }
        if (hasMoreMissing) break;
      }
    }
    const fingerprint = sha256(JSON.stringify([
      scope,
      candidates.map(({ copy }) => [copy.publicId, copy.jobPublicId, copy.state, copy.destinationVersion]),
      missing.map((m) => [m.filePublicId, m.connectionPublicId, m.role, m.destinationVersion, m.targetDigest]),
    ]));
    return {
      candidates, missing, fingerprint,
      count: candidates.length + missing.length,
      more: eligibleRows.length > MAX_RESYNC || hasMoreMissing,
      inspectOnly: candidates.filter(({ copy, jobState }) => copy.state === "unknown" || jobState === "unknown").length,
    };
  }

  function readManagedTargetMeta(row: Row): CopyTargetMeta {
    try {
      const parsed = readTarget(row);
      if (!parsed.visibility) {
        return { status: "unsealed", ownerUserId: parsed.ownerUserId };
      }
      const pathValid = !parsed.invalidPath &&
        isResolvedOrderFileFolder(parsed.path) &&
        isResolvedOrderFileFolder([parsed.name]);
      return {
        status: "sealed",
        ownerUserId: parsed.ownerUserId,
        visibility: parsed.visibility,
        invalidPath: !pathValid,
        automationOrigin: parsed.automationOrigin === true,
      };
    } catch {
      return { status: "corrupt" };
    }
  }

  return {
    getRoot,
    liveRoot,
    rootSwitchedAt,
    readCopyTargetMeta(row: Row): CopyTargetMeta {
      return readManagedTargetMeta(row);
    },
    // Single explicit upload-time automatic enqueue site on Route B; every replacement/staff/backfill path is gated by default.
    async stageFile(filePublicId: string, orderPublicId: string, tx: Tx): Promise<boolean> {
      const { handled } = await stagePlannedFile(filePublicId, orderPublicId, tx, { uploadOrigin: true });
      return handled;
    },
    stageFileForAutomation(
      filePublicId: string,
      orderPublicId: string,
      tx: Tx,
      options?: { connectionPublicId?: string; correlationId?: string },
    ) {
      return stagePlannedFile(filePublicId, orderPublicId, tx, { ...options, uploadOrigin: false });
    },
    async hasActiveStageTargets(filePublicId: string, orderPublicId: string, tx: Tx): Promise<boolean> {
      return (await planStageIntents(filePublicId, orderPublicId, tx)).handled;
    },
    async isPhaseManaged(filePublicId: string, orderPublicId: string, tx: Tx): Promise<boolean> {
      return (await planStageIntents(filePublicId, orderPublicId, tx)).managedOwnsPhase;
    },
    async stageFileTargetNow(
      filePublicId: string,
      orderPublicId: string,
      targetSpec: { connectionPublicId: string; role: Exclude<ManagedFileSyncRole, "receipt"> },
      auth: { hasFilesManage: boolean; hasFilesReadAll: boolean },
      tx: Tx,
      correlationId?: string,
    ): Promise<StageManagedTargetNowResult> {
      const file = await services.files.getOrderFileCopySource(filePublicId, tx).catch((error: unknown) => {
        if (error instanceof DomainError && error.reasonCode === "STORAGE_COPY_SOURCE_INACTIVE") return null;
        throw error;
      });
      if (!file || file.orderPublicId !== orderPublicId) {
        return { ok: false, cause: "unavailable" };
      }
      if (file.visibility === "staff_only" && !auth.hasFilesReadAll) {
        return { ok: false, cause: "forbidden" };
      }
      if (!file.currentVersion) {
        return { ok: false, cause: "not_current" };
      }
      const locked = await getConnection(targetSpec.connectionPublicId, tx, true);
      const plannedAll = await planStageIntents(filePublicId, orderPublicId, tx);
      if (!plannedAll.handled || !plannedAll.managedOwnsPhase) {
        return { ok: false, cause: "destination_changed" };
      }
      const targetAssigned = plannedAll.plan.fileSync[targetSpec.role] === targetSpec.connectionPublicId;
      const inactiveCode = classifyInactiveConnectionReason({
        connection: locked,
        assigned: targetAssigned,
        route: "phase_files",
      });
      if (inactiveCode === "STORAGE_CONNECTION_NOT_CONNECTED") {
        return {
          ok: false,
          cause: locked && (locked.kind === "sharepoint" || locked.kind === "onedrive") ? "not_connected_m365" : "not_connected",
        };
      }
      if (inactiveCode === "STORAGE_CONNECTION_DISABLED") {
        return { ok: false, cause: "disabled" };
      }
      const resolved = await buildResolvedTargets(filePublicId, orderPublicId, tx, {
        requireReady: true,
        connectionPublicId: targetSpec.connectionPublicId,
        role: targetSpec.role,
        createRoot: true,
      });
      const entry = resolved.handled && resolved.entries.length === 1 ? resolved.entries[0] : undefined;
      const connectionReady = !!locked && enabled(locked, "phase_files") &&
        (!entry || locked.destinationVersion === entry.destination.destinationVersion);
      const targetPathValid = !!entry && !entry.target.invalidPath &&
        isResolvedOrderFileFolder(entry.target.path) && isResolvedOrderFileFolder([entry.target.name]);
      const normalizedVisibility = file.visibility === "customer_visible" || file.visibility === "staff_only" ? file.visibility : null;
      if (!canQueueManualOrderFileCopy({
        action: "copy_now",
        hasFilesManage: auth.hasFilesManage,
        hasFilesReadAll: auth.hasFilesReadAll,
        sourceAvailable: true,
        currentVersion: file.currentVersion,
        liveOwnerUserId: file.ownerUserId,
        visibility: normalizedVisibility,
        route: "phase_files",
        role: targetSpec.role,
        managedOwnsPhase: plannedAll.managedOwnsPhase,
        allowedManagedRoles: plannedAll.allowedRoles,
        targetAssigned,
        connectionReady,
        targetPathValid,
        existingTargetMeta: { status: "absent" },
        priorAutomationOrigin: false,
        hasBlockingJob: false,
        rowStateActionable: true,
      }) || !entry || !locked) {
        return { ok: false, cause: "destination_changed" };
      }
      const fresh = await stageWithJob({
        orderPublicId,
        sourcePublicId: filePublicId,
        role: targetSpec.role,
        destination: locked,
        target: entry.target,
        correlationId,
      }, tx);
      if (fresh) {
        return {
          ok: true,
          jobId: fresh.jobId,
          newCopyPublicId: fresh.copyPublicId,
          destinationVersion: locked.destinationVersion,
          replacedCopyPublicId: null,
          replacedJobPublicId: null,
          replacedDestinationVersion: null,
        };
      }
      const [existing] = await tx.select().from(copies)
        .where(and(
          eq(copies.sourcePublicId, filePublicId),
          eq(copies.connectionPublicId, targetSpec.connectionPublicId),
          eq(copies.role, targetSpec.role),
        )).limit(1).for("update");
      if (!existing || existing.orderPublicId !== orderPublicId) {
        return { ok: false, cause: "destination_changed" };
      }
      const existingTargetMeta = readManagedTargetMeta(existing);
      if (existingTargetMeta.status === "corrupt") {
        return { ok: false, cause: "destination_changed" };
      }
      if (existing.state === "queued" || existing.state === "copying") {
        return { ok: false, cause: "in_progress" };
      }
      const now = clock.now();
      let hasRunningOrQueuedJob = false;
      let hasUnreconciledUnknownJob = false;
      // Administrator attestation (`jobs.admin.acknowledgeUnknown` or an exact destination-generation advance),
      // not proof that the remote folder is empty.
      let hasOperatorClearanceForUncertain = false;
      let sawUnknownState = existing.state === "unknown";
      let jobIsAutomationOrigin = false;
      if (existing.jobPublicId) {
        const [jobRow] = await tx.select({
          state: jobRuns.state,
          leaseUntil: jobRuns.leaseUntil,
          reconciledAt: jobRuns.reconciledAt,
          correlationId: jobRuns.correlationId,
        }).from(jobRuns)
          .where(eq(jobRuns.publicId, existing.jobPublicId))
          .limit(1);
        if (jobRow) {
          jobIsAutomationOrigin = isAutomationOrigin(jobRow.correlationId);
          if (jobRow.state === "queued" || jobRow.state === "running" || (jobRow.leaseUntil !== null && jobRow.leaseUntil > now)) {
            hasRunningOrQueuedJob = true;
          } else if (jobRow.state === "unknown") {
            sawUnknownState = true;
            if (jobRow.reconciledAt === null && existing.destinationVersion === locked.destinationVersion) {
              hasUnreconciledUnknownJob = true;
            } else {
              hasOperatorClearanceForUncertain = true;
            }
          }
        } else if (existing.state === "unknown") {
          if (existing.destinationVersion === locked.destinationVersion) {
            hasUnreconciledUnknownJob = true;
          } else {
            hasOperatorClearanceForUncertain = true;
          }
        }
      } else if (existing.state === "unknown") {
        if (existing.destinationVersion === locked.destinationVersion) {
          hasUnreconciledUnknownJob = true;
        } else {
          hasOperatorClearanceForUncertain = true;
        }
      }
      if (hasRunningOrQueuedJob) {
        return { ok: false, cause: "in_progress" };
      }
      const priorAutomationOrigin =
        (existingTargetMeta.status === "sealed" && existingTargetMeta.automationOrigin === true) || jobIsAutomationOrigin;
      if (existingTargetMeta.status === "unsealed") {
        if (file.visibility === "staff_only") {
          return { ok: false, cause: "unsealed_staff_only" };
        }
        if (
          file.visibility !== "customer_visible" ||
          (existingTargetMeta.ownerUserId !== undefined && existingTargetMeta.ownerUserId !== file.ownerUserId)
        ) {
          return { ok: false, cause: "unsealed" };
        }
      } else if (existingTargetMeta.status === "sealed") {
        if (
          existingTargetMeta.ownerUserId !== file.ownerUserId ||
          existingTargetMeta.visibility !== file.visibility ||
          (priorAutomationOrigin && file.visibility === "staff_only")
        ) {
          return { ok: false, cause: "visibility_changed" };
        }
      } else {
        return { ok: false, cause: "unsealed" };
      }
      if (priorAutomationOrigin && file.visibility === "staff_only") {
        return { ok: false, cause: "visibility_changed" };
      }
      if (hasUnreconciledUnknownJob) {
        return { ok: false, cause: "unknown_job" };
      }
      const canRetryExisting =
        existingTargetMeta.status === "sealed" &&
        !existingTargetMeta.invalidPath &&
        existing.remoteIdEnc === null &&
        (existing.state === "failed" || existing.state === "blocked") &&
        existing.destinationVersion === locked.destinationVersion &&
        canQueueManualOrderFileCopy({
          action: "retry",
          hasFilesManage: auth.hasFilesManage,
          hasFilesReadAll: auth.hasFilesReadAll,
          sourceAvailable: true,
          currentVersion: file.currentVersion,
          liveOwnerUserId: file.ownerUserId,
          visibility: normalizedVisibility,
          route: "phase_files",
          role: targetSpec.role,
          managedOwnsPhase: plannedAll.managedOwnsPhase,
          allowedManagedRoles: plannedAll.allowedRoles,
          targetAssigned,
          connectionReady,
          targetPathValid,
          existingTargetMeta,
          priorAutomationOrigin,
          hasBlockingJob: false,
          rowStateActionable: true,
        });
      if (canRetryExisting) {
        const previousJobPublicId = existing.jobPublicId ?? null;
        const retryJobId = await queue(existing, tx, correlationId, false, 1, 0);
        return {
          ok: true,
          jobId: retryJobId,
          newCopyPublicId: existing.publicId,
          destinationVersion: locked.destinationVersion,
          replacedCopyPublicId: null,
          replacedJobPublicId: previousJobPublicId,
          replacedDestinationVersion: null,
        };
      }
      const rawExistingCode = sawUnknownState && !existing.reasonCode
        ? "STORAGE_FILE_SYNC_UNCERTAIN"
        : existing.reasonCode;
      const copyNowRowActionable = canStartFreshManagedCopy({
        state: existing.state,
        hasRemoteId: existing.remoteIdEnc !== null,
        reasonCode: rawExistingCode,
        hasOperatorClearanceForUncertain,
      });
      if (!canQueueManualOrderFileCopy({
        action: "copy_now",
        hasFilesManage: auth.hasFilesManage,
        hasFilesReadAll: auth.hasFilesReadAll,
        sourceAvailable: true,
        currentVersion: file.currentVersion,
        liveOwnerUserId: file.ownerUserId,
        visibility: normalizedVisibility,
        route: "phase_files",
        role: targetSpec.role,
        managedOwnsPhase: plannedAll.managedOwnsPhase,
        allowedManagedRoles: plannedAll.allowedRoles,
        targetAssigned,
        connectionReady,
        targetPathValid,
        existingTargetMeta,
        priorAutomationOrigin,
        hasBlockingJob: false,
        rowStateActionable: copyNowRowActionable,
      })) {
        return { ok: false, cause: "destination_changed" };
      }
      const replacedCopyPublicId = existing.publicId;
      const replacedJobPublicId = existing.jobPublicId ?? null;
      const replacedDestinationVersion = existing.destinationVersion;
      await tx.delete(copies).where(eq(copies.id, existing.id));
      const replacement = await stageWithJob({
        orderPublicId,
        sourcePublicId: filePublicId,
        role: targetSpec.role,
        destination: locked,
        target: entry.target,
        correlationId,
        avoidPublicId: replacedCopyPublicId,
      }, tx);
      if (!replacement) {
        return { ok: false, cause: "in_progress" };
      }
      return {
        ok: true,
        jobId: replacement.jobId,
        newCopyPublicId: replacement.copyPublicId,
        destinationVersion: locked.destinationVersion,
        replacedCopyPublicId,
        replacedJobPublicId,
        replacedDestinationVersion,
      };
    },
    async inspectOrderFiles(
      liveFiles: readonly {
        filePublicId: string; displayName?: string; contentType: string; statusKey: string | null;
        slotKey: string | null; stageKey: string | null; conversionState: string | null; createdAt?: Date;
      }[],
      orderPublicId: string,
      existingManagedKeys: ReadonlySet<string>,
      tx: Tx,
    ) {
      type TargetSummary = {
        role: PhaseRole;
        connectionPublicId: string;
        connectionName: string;
        provider: Connection["kind"];
        ready: boolean;
        destinationVersion: number;
        inactiveCode: SpecificInactiveConnectionCode | null;
      };
      type ConversionTarget = { role: PhaseRole; connectionPublicId: string; connectionName: string; provider: Connection["kind"] };
      const result = new Map<string, {
        phaseLabel: string | null;
        handled: boolean;
        managedOwnsPhase: boolean;
        ownerUserId: number | null;
        visibility: "customer_visible" | "staff_only" | null;
        currentVersion: boolean;
        allowedRoles: readonly PhaseRole[];
        targetPathValid: boolean;
        routeATargetPathValid: boolean;
        /** R26: the pinned customer ID is not usable as a folder name as it is; no path is built. */
        customerIdNotFolderSafe?: boolean;
        activeTargets: TargetSummary[];
        waitingConversionTargets: ConversionTarget[];
        failedConversionTargets: ConversionTarget[];
      }>();
      if (!liveFiles.length) return result;
      const source = await services.orders.getOrderFolderPlanSource?.({ orderPublicId }, tx) ?? null;
      const filePhases = new Map<string, { phaseKey: string | null; phaseLabel: string | null }>();
      const stageKeys = new Set<string>();
      for (const file of liveFiles) {
        const owner = source ? phaseOf(source, { stageKey: file.stageKey, statusKey: file.statusKey ?? "" }) : null;
        const phaseKey = file.stageKey ?? owner?.key ?? null;
        const phaseLabel = owner?.label?.slice(0, 160) ?? null;
        filePhases.set(file.filePublicId, { phaseKey, phaseLabel });
        if (phaseKey) stageKeys.add(phaseKey);
      }
      const stagePlans = new Map<string, Awaited<ReturnType<typeof services.orders.stages.getOrderStageFileSync>>>();
      const targetConnIds = new Set<string>();
      for (const stageKey of stageKeys) {
        const stagePlan = await services.orders.stages.getOrderStageFileSync({ orderPublicId, stageKey }, tx);
        stagePlans.set(stageKey, stagePlan);
        if (stagePlan) {
          for (const id of Object.values(stagePlan.fileSync)) {
            if (id) targetConnIds.add(id);
          }
        }
      }
      const connRows = targetConnIds.size
        ? await tx.select().from(connections).where(inArray(connections.publicId, [...targetConnIds]))
        : [];
      const connById = new Map(connRows.map((c) => [c.publicId, c]));
      const validTarget = (id: string | null | undefined) => {
        if (!id) return null;
        const c = connById.get(id);
        if (!c || (c.kind !== "sharepoint" && c.kind !== "onedrive") || c.fileSyncMode !== "phase_files") return null;
        return c;
      };
      const derivativeRoles = ["conversionStaging", "intakeDelivery"] as const;
      const allIds = liveFiles.map((f) => f.filePublicId);
      type FileAttrs = {
        visibility: "customer_visible" | "staff_only" | null;
        currentVersion: boolean;
        derivative: boolean;
        extension: string;
        displayName: string;
        createdAt: Date;
        ownerUserId: number | null;
        customerName: string | null;
        customerPublicId: string | null;
        customerReference: string | null;
        orderReference: string | null;
        orderName: string | null;
      };
      const fileRoleAttrs = new Map<string, FileAttrs>();
      const orderRef = await services.orders.getOrderRefByPublicId?.(orderPublicId, tx).catch(() => null) ?? null;
      const rawOrderOwner = orderRef ? (await services.identity.getUser?.(orderRef.ownerUserId, { tx }).catch(() => null) ?? null) : null;
      const orderCustomerReference = rawOrderOwner && rawOrderOwner.status === "active"
        ? await resolveOrderStorageCustomerRef(
            services.identity,
            rawOrderOwner,
            { orderPublicId, refHistoryId: orderRef?.ownerRefHistoryId, createdAt: orderRef?.createdAt },
            { tx, logger: deps.logger },
          )
        : null;
      const orderOwner = rawOrderOwner && orderCustomerReference !== null ? rawOrderOwner : null;
      const liveFilesById = new Map(liveFiles.map((f) => [f.filePublicId, f]));
      try {
        const attrRows = await tx.select({
          publicId: orderFiles.publicId,
          visibility: orderFiles.visibility,
          supersededAt: orderFiles.supersededAt,
          deletedAt: orderFiles.deletedAt,
          purgedAt: orderFiles.purgedAt,
          derivedFromPublicId: orderFiles.derivedFromPublicId,
          extension: orderFiles.extension,
          createdAt: orderFiles.createdAt,
        }).from(orderFiles).where(and(eq(orderFiles.orderPublicId, orderPublicId), inArray(orderFiles.publicId, allIds)));
        for (const r of attrRows) {
          const liveItem = liveFilesById.get(r.publicId);
          fileRoleAttrs.set(r.publicId, {
            visibility: r.visibility === "customer_visible" || r.visibility === "staff_only" ? r.visibility : null,
            currentVersion: r.supersededAt === null && r.deletedAt === null && r.purgedAt === null,
            derivative: r.derivedFromPublicId !== null,
            extension: r.extension,
            displayName: liveItem?.displayName ?? `${r.publicId}.${r.extension || "bin"}`,
            createdAt: liveItem?.createdAt ?? r.createdAt,
            ownerUserId: orderRef?.ownerUserId ?? orderOwner?.id ?? null,
            customerName: orderOwner?.name ?? null,
            customerPublicId: orderOwner?.publicId ?? null,
            customerReference: orderCustomerReference,
            orderReference: orderRef?.reference ?? null,
            orderName: orderRef?.name ?? null,
          });
        }
      } catch {
        // Isolated unit-test harnesses without `order_files` schema fall back below.
        for (const file of liveFiles) {
          if (fileRoleAttrs.has(file.filePublicId)) continue;
          const src = await services.files.getOrderFileCopySource(file.filePublicId, tx).catch(() => null);
          if (src) {
            fileRoleAttrs.set(file.filePublicId, {
              visibility: src.visibility === "customer_visible" || src.visibility === "staff_only" ? src.visibility : null,
              currentVersion: src.currentVersion,
              derivative: src.derivative,
              extension: src.extension,
              displayName: src.displayName,
              createdAt: src.createdAt,
              ownerUserId: src.ownerUserId,
              customerName: src.customerName,
              customerPublicId: src.customerPublicId,
              customerReference: src.customerReference,
              orderReference: src.orderReference,
              orderName: src.orderName,
            });
          }
        }
      }
      for (const file of liveFiles) {
        const { phaseKey, phaseLabel } = filePhases.get(file.filePublicId) ?? { phaseKey: null, phaseLabel: null };
        const stagePlan = phaseKey ? (stagePlans.get(phaseKey) ?? null) : null;
        const attrs = fileRoleAttrs.get(file.filePublicId);
        const managedOwnsPhase = !!stagePlan && PHASE_ROLES.some((role) => validTarget(stagePlan.fileSync[role]) !== null);
        if (!stagePlan || !managedOwnsPhase) {
          let routeATargetPathValid = false;
          let customerIdNotFolderSafe = false;
          if (attrs && attrs.customerReference && attrs.orderReference) {
            const kind = folderKindOf(file.contentType);
            const routing = await services.orders.getOrderFileFolderRouting?.({
              orderPublicId, statusKey: file.statusKey ?? "", slotKey: file.slotKey, stageKey: file.stageKey, kind,
            }, tx).catch(() => null) ?? null;
            const rootInput = { orderPublicId, orderReference: attrs.orderReference, customerReference: attrs.customerReference,
              ownerUserId: attrs.ownerUserId ?? 0 };
            // Increment 18 (R17): the frozen root (format 3) or the live customer ID layout; never names. Null ⇒ no path (R26).
            const root = (routing?.source.format === 3 && attrs.ownerUserId ? await getRoot(rootInput, tx, false).catch(() => null) : null)
              ?? await liveRoot(rootInput, tx);
            const resolvedPath = resolveRouteAFileCopyPath(routing?.source ?? null, {
              stageKey: file.stageKey,
              statusKey: file.statusKey,
              slotTemplate: routing?.slotTemplate,
              workflowTemplate: routing?.workflowTemplate,
              kind,
            }, {
              customer_ref: attrs.customerReference,
              order_ref: attrs.orderReference,
              order_name: attrs.orderName ?? attrs.orderReference,
              slot: file.slotKey ?? "unslotted",
              yyyy: String(attrs.createdAt.getUTCFullYear()).padStart(4, "0"),
              mm: String(attrs.createdAt.getUTCMonth() + 1).padStart(2, "0"),
              customer_folder: root?.customer ?? "",
              order_number: root?.order ?? "",
            });
            const ext = /^[a-z0-9]{1,12}$/u.test(attrs.extension) ? attrs.extension : "bin";
            const basename = safeOrderFileFolderValue(attrs.displayName.replace(/\.[^.]*$/u, ""), 108);
            const name = `${basename} - ${file.filePublicId}.${ext}`;
            routeATargetPathValid = !!root && !!resolvedPath && isResolvedOrderFileFolder(resolvedPath) && isResolvedOrderFileFolder([name]);
            customerIdNotFolderSafe = !routeATargetPathValid && !isRawFolderSegment(attrs.customerReference);
          }
          result.set(file.filePublicId, {
            phaseLabel: phaseLabel ?? null,
            handled: false,
            managedOwnsPhase: false,
            ownerUserId: attrs?.ownerUserId ?? null,
            visibility: attrs?.visibility ?? null,
            currentVersion: attrs?.currentVersion ?? false,
            allowedRoles: [],
            targetPathValid: false,
            routeATargetPathValid,
            customerIdNotFolderSafe,
            activeTargets: [],
            waitingConversionTargets: [],
            failedConversionTargets: [],
          });
          continue;
        }
        const allowedRoles = attrs && attrs.visibility
          ? allowedPhaseRolesForFile({
              visibility: attrs.visibility,
              derivative: attrs.derivative,
              conversionState: file.conversionState,
            })
          : ([] as const);
        let targetPathValid = false;
        let customerIdNotFolderSafe = false;
        if (attrs && attrs.ownerUserId && attrs.customerReference && attrs.orderReference) {
          const frozen = await getRoot({
            orderPublicId,
            orderReference: attrs.orderReference,
            customerReference: attrs.customerReference,
            ownerUserId: attrs.ownerUserId,
          }, tx, false).catch(() => null);
          if (frozen) {
            const kind = folderKindOf(file.contentType);
            const resolvedPath = resolveRouteBFileCopyPath(frozen, stagePlan, kind, {
              customer_ref: attrs.customerReference,
              order_ref: attrs.orderReference,
              order_name: attrs.orderName ?? attrs.orderReference,
              slot: file.slotKey ?? "unslotted",
              yyyy: String(attrs.createdAt.getUTCFullYear()).padStart(4, "0"),
              mm: String(attrs.createdAt.getUTCMonth() + 1).padStart(2, "0"),
              customer_folder: frozen.customer,
              order_number: frozen.order,
            });
            const ext = /^[a-z0-9]{1,12}$/u.test(attrs.extension) ? attrs.extension : "bin";
            const stem = safeOrderFileFolderValue(attrs.displayName.replace(/\.[^.]*$/u, ""), 75);
            const sampleName = `${stem} - originals - ${file.filePublicId}.${ext}`;
            targetPathValid = !!resolvedPath && isResolvedOrderFileFolder(resolvedPath) && isResolvedOrderFileFolder([sampleName]);
          } else {
            customerIdNotFolderSafe = !isRawFolderSegment(attrs.customerReference);
          }
        }
        const activeTargets: TargetSummary[] = allowedRoles.flatMap((role) => {
          const dest = validTarget(stagePlan.fileSync[role]);
          if (!dest) return [];
          const ready = enabled(dest, "phase_files");
          const inactiveCode = ready ? null : classifyInactiveConnectionReason({
            connection: dest,
            assigned: true,
            route: "phase_files",
          });
          return [{
            role,
            connectionPublicId: dest.publicId,
            connectionName: dest.name,
            provider: dest.kind,
            ready,
            destinationVersion: dest.destinationVersion,
            inactiveCode,
          }];
        });
        let waitingConversionTargets: ConversionTarget[] = [];
        let failedConversionTargets: ConversionTarget[] = [];
        if (attrs && attrs.visibility === "customer_visible" && !attrs.derivative &&
            (file.conversionState === "converting" || file.conversionState === "failed")) {
          const deriv = derivativeRoles.flatMap((role) => {
            const dest = validTarget(stagePlan.fileSync[role]);
            if (!dest) return [];
            if (activeTargets.some((t) => t.role === role && t.connectionPublicId === dest.publicId)) return [];
            if (existingManagedKeys.has(`${file.filePublicId}:${dest.publicId}:${role}`)) return [];
            return [{ role, connectionPublicId: dest.publicId, connectionName: dest.name, provider: dest.kind }];
          });
          if (file.conversionState === "converting") waitingConversionTargets = deriv;
          else failedConversionTargets = deriv;
        }
        result.set(file.filePublicId, {
          phaseLabel,
          handled: true,
          managedOwnsPhase: true,
          ownerUserId: attrs?.ownerUserId ?? null,
          visibility: attrs?.visibility ?? null,
          currentVersion: attrs?.currentVersion ?? false,
          allowedRoles,
          targetPathValid,
          routeATargetPathValid: false,
          customerIdNotFolderSafe,
          activeTargets,
          waitingConversionTargets,
          failedConversionTargets,
        });
      }
      return result;
    },
    async stageReceiptPdf(input: { receiptPublicId: string; orderPublicId: string }, tx: Tx) {
      const rows = await tx.select().from(connections).where(eq(connections.fileSyncMode, "receipts")).limit(2);
      const destination = rows[0];
      if (rows.length !== 1 || !destination || !enabled(destination, "receipts")) return;
      const order = await services.orders.getOrderRefByPublicId(input.orderPublicId, tx, { forUpdate: true });
      if (!order || order.lockState !== "none") return;
      const owner = await services.identity.getUser(order.ownerUserId, { tx, forUpdate: true });
      if (owner?.status !== "active") return;
      const customerReference = await resolveOrderStorageCustomerRef(services.identity, owner,
        { orderPublicId: order.publicId, refHistoryId: order.ownerRefHistoryId, createdAt: order.createdAt }, { tx, logger: deps.logger });
      const frozen = await getRoot({ orderPublicId: order.publicId, orderReference: order.reference, customerReference, ownerUserId: owner.id }, tx);
      if (!frozen) return;
      await stage({ orderPublicId: input.orderPublicId, sourcePublicId: input.receiptPublicId, role: "receipt", destination,
        target: { path: [...frozen.segments, "Receipts"], name: `Receipt-${input.receiptPublicId}.pdf`, ownerUserId: owner.id, visibility: null } }, tx);
    },
    async validateStageFileSyncTargets(stages: readonly Pick<StageFileSyncPlan, "fileSync">[], tx: Tx) {
      const ids = [...new Set(stages.flatMap(({ fileSync }) => Object.values(fileSync).filter((value): value is string => !!value)))];
      if (ids.length === 0) return;
      const rows = await tx.select().from(connections).where(inArray(connections.publicId, ids));
      if (rows.length !== ids.length || rows.some((r) => !enabled(r, "phase_files"))) {
        throw validation("STORAGE_FILE_SYNC_TARGET_INVALID", "Select an approved Microsoft 365 destination or Do not transfer.");
      }
    },
    listTargets(principal: SessionPrincipal) {
      return transaction(async (tx) => {
        const live = await services.identity.sessions.assertCurrent(principal, tx);
        if (principal.state !== "full" || live.role !== "admin" || live.pendingSteps.length) throw forbidden("CAPABILITY_NOT_GRANTED");
        const rows = await tx.select().from(connections).where(eq(connections.fileSyncMode, "phase_files")).orderBy(connections.name, connections.id);
        return rows.filter((r) => enabled(r, "phase_files")).map((r) => ({ publicId: r.publicId, label: r.name, kind: r.kind }));
      });
    },
    async testTarget(principal: SessionPrincipal, input: z.infer<typeof storageTest>, correlationId: string) {
      const check = async (tx: Tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        const row = await getConnection(input.publicId, tx, true);
        if (!row || (row.kind !== "sharepoint" && row.kind !== "onedrive")) throw targetInactive();
        if (row.version !== input.expectedVersion) throw conflict("STORAGE_CONNECTION_CHANGED", "The connection changed. Reload and try again.");
        return row;
      };
      const row = await transaction(async (tx) => {
        const r = await check(tx);
        await auditAdmin(principal, "write_test", correlationId, tx, r.publicId, undefined, "attempted");
        return r;
      });
      const adapter = adapterFor(row);
      const result = await adapter.testWrite?.(async () => { await transaction(check); }, AbortSignal.timeout(20_000)) ??
        { ok: false, code: "NOT_CONFIGURED" as const };
      await transaction(async (tx) => {
        const active = await check(tx);
        await tx.update(connections).set({ fileSyncWriteTestVersion: result.ok ? active.destinationVersion : null })
          .where(eq(connections.id, active.id));
        await auditAdmin(principal, "write_test", correlationId, tx, row.publicId, undefined, result.ok ? "completed" : "failed");
      });
      return result;
    },
    setTarget(principal: SessionPrincipal, input: z.infer<typeof managedTargetUpdate>, correlationId: string) {
      return transaction(async (tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        // Serialize approval with legacy assignment writes, and prevent mixed receipt/legacy routing.
        await tx.insert(storageAssignments).values({ purpose: "order_files", connectionPublicIds: [], updatedAt: clock.now() })
          .onDuplicateKeyUpdate({ set: { purpose: "order_files" } });
        const assignments = await tx.select().from(storageAssignments).orderBy(storageAssignments.purpose).for("update");
        const row = await getConnection(input.publicId, tx, true);
        if (!row || (row.kind !== "sharepoint" && row.kind !== "onedrive")) throw targetInactive();
        if (row.version !== input.expectedVersion) throw conflict("STORAGE_CONNECTION_CHANGED", "The connection changed. Reload and try again.");
        if (input.mode && (!row.enabled || row.fileSyncWriteTestVersion !== row.destinationVersion || !row.credentialsEnc)) {
          throw conflict("STORAGE_WRITE_TEST_REQUIRED", "Enable the connection and pass its write test before approving it.");
        }
        if (input.mode === "receipts") {
          const existing = await tx.select({ id: connections.id }).from(connections).where(eq(connections.fileSyncMode, "receipts"));
          const conflicts = await tx.select().from(connections).where(isNotNull(connections.fileSyncMode));
          const ids = [...new Set(assignments.flatMap((item) => item.connectionPublicIds))];
          const assigned = ids.length ? await tx.select({ publicId: connections.publicId, config: connections.config })
            .from(connections).where(inArray(connections.publicId, ids)) : [];
          if (assigned.some((c) => c.publicId === row.publicId || c.config.driveId === row.config.driveId) || existing.some((r) => r.id !== row.id) ||
              conflicts.some((r) => r.id !== row.id && r.config.driveId === row.config.driveId)) {
            throw conflict("STORAGE_RECEIPTS_TARGET_NOT_RESTRICTED", "Use one dedicated drive for Receipts that is not a phase or legacy file destination.");
          }
        } else if (input.mode === "phase_files") {
          const receipts = await tx.select().from(connections).where(eq(connections.fileSyncMode, "receipts"));
          if (receipts.some((r) => r.id !== row.id && r.config.driveId === row.config.driveId)) throw targetInactive();
        }
        await tx.update(connections).set({ fileSyncMode: input.mode, version: row.version + 1, updatedAt: clock.now() }).where(eq(connections.id, row.id));
        await auditAdmin(principal, "target_changed", correlationId, tx, row.publicId);
        return { mode: input.mode };
      });
    },
    /** Internal, read-only hub telemetry. Never returns connection or transfer identifiers. */
    async statusSummary() {
      const approved = sql`${connections.fileSyncMode} is not null`;
      const writeTested = sql`${connections.fileSyncWriteTestVersion} <=> ${connections.destinationVersion}`;
      const ready = sql`${connections.enabled} and ${approved} and (${writeTested}) and ${connections.credentialsEnc} is not null`;
      const blocked = sql`${copies.state} in ('blocked', 'failed', 'unknown') or ${jobRuns.state} = 'unknown'`;
      const [summary] = await db.select({
        totalConnections: sql<number>`count(distinct ${connections.id})`.mapWith(Number),
        enabledConnections: sql<number>`count(distinct case when ${connections.enabled} then ${connections.id} end)`.mapWith(Number),
        approvedConnections: sql<number>`count(distinct case when ${approved} then ${connections.id} end)`.mapWith(Number),
        writeTestedConnections: sql<number>`count(distinct case when ${writeTested} then ${connections.id} end)`.mapWith(Number),
        readyConnections: sql<number>`count(distinct case when ${ready} then ${connections.id} end)`.mapWith(Number),
        failingConnections: sql<number>`count(distinct case when ${connections.enabled} and (
          ${connections.lastTestCode} <> 'OK' or (${approved} and not (${ready})) or
          (${copies.destinationVersion} = ${connections.destinationVersion} and (${blocked}))
        ) then ${connections.id} end)`.mapWith(Number),
        blockedTransfers: sql<number>`count(case when ${blocked} then 1 end)`.mapWith(Number),
        lastCheckedAt: sql<Date | null>`max(${connections.lastTestAt})`.mapWith(connections.lastTestAt),
        lastSuccessAt: sql<Date | null>`max(case when ${copies.state} = 'copied' then ${copies.finishedAt} end)`.mapWith(copies.finishedAt),
      }).from(connections).leftJoin(copies, eq(copies.connectionPublicId, connections.publicId))
        .leftJoin(jobRuns, eq(jobRuns.publicId, copies.jobPublicId))
        .where(inArray(connections.kind, ["sharepoint", "onedrive"]));
      // Ungrouped SQL aggregates always return one row, including for an empty installation.
      return summary!;
    },
    health(principal: SessionPrincipal) {
      return transaction(async (tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        const rows = await tx.select({ publicId: connections.publicId, label: connections.name, kind: connections.kind,
          mode: connections.fileSyncMode, version: connections.version, enabled: connections.enabled,
          writeTested: sql<boolean>`${connections.fileSyncWriteTestVersion} <=> ${connections.destinationVersion}`.mapWith(Boolean),
          lastSuccessAt: sql<Date | null>`max(case when ${copies.state} = 'copied' then ${copies.finishedAt} end)`.mapWith(copies.finishedAt),
          backlog: sql<number>`coalesce(sum(${copies.state} in ('queued','copying') and coalesce(${jobRuns.state}, '') <> 'unknown'), 0)`.mapWith(Number),
          blocked: sql<number>`coalesce(sum(${copies.state} in ('blocked','failed','unknown') or ${jobRuns.state} = 'unknown'), 0)`.mapWith(Number),
        }).from(connections).leftJoin(copies, and(eq(copies.connectionPublicId, connections.publicId), liveCopyOrder()))
          .leftJoin(jobRuns, eq(jobRuns.publicId, copies.jobPublicId))
          .where(inArray(connections.kind, ["sharepoint", "onedrive"])).groupBy(connections.id).orderBy(connections.name).limit(100);
        return rows;
      });
    },
    forOrder(principal: SessionPrincipal, input: z.infer<typeof managedOrderInput>) {
      return transaction(async (tx) => {
        const live = await services.identity.sessions.assertCurrent(principal, tx);
        if (principal.state !== "full" || live.role !== principal.role || live.pendingSteps.length || (live.role !== "staff" && live.role !== "admin")) throw forbidden("CAPABILITY_NOT_GRANTED");
        await services.orders.assertCanReadOrder(principal, input.orderPublicId, { tx });
        const rows = await tx.select({ publicId: copies.publicId, sourcePublicId: copies.sourcePublicId, role: copies.role,
          state: copies.state, reasonCode: copies.reasonCode, jobState: jobRuns.state, destination: connections.name, updatedAt: copies.updatedAt,
        }).from(copies).leftJoin(connections, eq(connections.publicId, copies.connectionPublicId))
          .leftJoin(jobRuns, eq(jobRuns.publicId, copies.jobPublicId)).where(and(eq(copies.orderPublicId, input.orderPublicId),
            live.role === "admin" ? undefined : sql`${copies.role} <> 'receipt'`,
            input.cursor ? sql`${copies.publicId} < ${input.cursor}` : undefined)).orderBy(desc(copies.publicId)).limit(41);
        const page = rows.slice(0, 40);
        const fileIds = [...new Set(page.filter((row) => row.role !== "receipt").map((row) => row.sourcePublicId))];
        const metadata = new Map(fileIds.length ? (await services.files.listOrderFileCopyMetadata(input.orderPublicId, fileIds, tx))
          .map((file) => [file.filePublicId, file.displayName]) : []);
        const items = page.map(({ jobState, ...row }) => {
          const state = jobState === "unknown" ? "unknown" as const : row.state;
          const effectiveReasonCode = state === "unknown" && !row.reasonCode ? "STORAGE_FILE_SYNC_UNCERTAIN" : row.reasonCode;
          const reason = state === "copied" || state === "queued" || state === "copying"
            ? null
            : storageCopyReason(effectiveReasonCode, "sharepoint");
          return { ...row, fileName: metadata.get(row.sourcePublicId) ?? null, state, ...(reason ? { reason } : {}) };
        });
        return { items, nextCursor: rows.length > 40 ? items.at(-1)?.publicId ?? null : null };
      });
    },
    previewResync(principal: SessionPrincipal, scope: Scope) {
      return transaction(async (tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        if (scope.scope !== "target") await services.orders.assertCanReadOrder(principal, scope.orderPublicId, { tx });
        const { count, more, inspectOnly, fingerprint } = await summarize(tx, scope);
        const previewToken = crypto.encrypt(JSON.stringify({ fingerprint, expiresAt: clock.now().getTime() + 300_000 }),
          previewAad(principal.userId, principal.sessionId));
        return { count, more, inspectOnly, previewToken };
      });
    },
    resync(principal: SessionPrincipal, input: z.infer<typeof managedResyncInput>, correlationId: string) {
      return transaction(async (tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        if (input.scope.scope !== "target") await services.orders.assertCanReadOrder(principal, input.scope.orderPublicId, { tx });
        const { candidates, missing, fingerprint } = await summarize(tx, input.scope);
        const proof = (() => {
          try { return previewProof.parse(JSON.parse(crypto.decrypt(input.previewToken, previewAad(principal.userId, principal.sessionId)))); }
          catch { return null; }
        })();
        const stale = () => conflict("STORAGE_RESYNC_PREVIEW_STALE", "The preview expired or transfers changed. Preview this resync again.");
        if (!proof || proof.fingerprint !== fingerprint || proof.expiresAt <= clock.now().getTime()) {
          throw stale();
        }
        let queued = 0;
        for (const { copy, jobState } of candidates) {
          if (queued >= MAX_RESYNC) break;
          const [current] = await tx.select().from(copies).where(eq(copies.id, copy.id)).for("update");
          if (!current || current.jobPublicId !== copy.jobPublicId || current.state !== copy.state ||
              current.destinationVersion !== copy.destinationVersion) continue;
          if (!(await isLiveCustomerVisibleFile(current, tx))) continue;
          await queue(copy, tx, correlationId, copy.state === "unknown" || jobState === "unknown");
          queued++;
        }
        if (input.scope.scope !== "target" && missing.length > 0) {
          const lockedConns = new Map<string, Connection>();
          for (const connId of [...new Set(missing.map((m) => m.connectionPublicId))].sort()) {
            const conn = await getConnection(connId, tx, true);
            if (!conn || !enabled(conn, "phase_files")) throw stale();
            lockedConns.set(connId, conn);
          }
          for (const item of missing) {
            if (queued >= MAX_RESYNC) break;
            const destination = lockedConns.get(item.connectionPublicId);
            if (!destination || destination.destinationVersion !== item.destinationVersion) throw stale();
            const resolved = await buildResolvedTargets(item.filePublicId, input.scope.orderPublicId, tx, {
              requireReady: true,
              connectionPublicId: item.connectionPublicId,
              role: item.role,
              createRoot: true,
              requireCustomerVisibleCurrent: true,
              stampAutomationOrigin: true,
            });
            const match = resolved.handled ? resolved.entries[0] : undefined;
            if (!match || match.role !== item.role || match.destination.publicId !== item.connectionPublicId ||
                match.targetDigest !== item.targetDigest) {
              throw stale();
            }
            queued += await stage({
              orderPublicId: input.scope.orderPublicId,
              sourcePublicId: item.filePublicId,
              role: item.role,
              destination,
              target: match.target,
              correlationId,
            }, tx);
          }
        }
        await auditAdmin(principal, "resync_requested", correlationId, tx, undefined, queued);
        return { queued };
      });
    },
  };
}

export type ManagedFileSync = ReturnType<typeof createManagedFileSync>;
