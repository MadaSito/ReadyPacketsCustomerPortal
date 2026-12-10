import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lt, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { z } from "zod";
import { roleHasCapability, type Capability } from "../../../shared/capabilities.js";
import type { ManagedFileSyncRole } from "../../../shared/orderStageFileSync.js";
import type { ModuleDeps } from "../../container.js";
import { conflict, DomainError, notFound } from "../../core/errors.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import { AUTOMATION_ORIGIN_PREFIX, isAutomationOrigin } from "../audit/tap.js";
import { orderFileCustomerRemovals, orderFiles } from "../files/schema.js";
import { jobAttempts, jobRuns } from "../jobs/schema.js";
import type { StorageProviderKind } from "./contracts.js";
import type { CopyState } from "./copyLogTypes.js";
import { copyAttemptPrivateAad, recordCopyAttempt } from "./copyLogWriter.js";
import {
  canQueueManualOrderFileCopy,
  canStartFreshRouteACopy,
  classifyInactiveConnectionReason,
  COPY_UNSEALED_SKIPPED,
  isStorageConnectionAuthenticated,
  ORDER_FILE_COPY_JOB,
  ORDER_FILE_COPY_MAX_ATTEMPTS,
  readRouteACopyTargetMeta,
  safeManualCopyRetry,
  storageCopyReason,
  type CopyTargetMeta,
  type SpecificInactiveConnectionCode,
} from "./fileCopies.js";
import { canStartFreshManagedCopy, type StageManagedTargetNowResult } from "./managedFileSync.js";
import { isErasedCustomerRef, resolveOrderStorageCustomerRef } from "./orderCustomerRef.js";
import { storageAssignments, storageConnections, storageCopyAttempts as attempt, storageFileCopies, storageManagedFileCopies } from "./schema.js";
import { storagePublicId } from "./validation.js";

export const FOLDERS_ONLY_REASON = "Not copied: this storage connection only creates folders, and no place to copy files has been set.";
/** Increment 18 (R26): staff-visible; the customer ID is never changed to fit, and no other folder is used. */
export const CUSTOMER_ID_NOT_FOLDER_SAFE_REASON = "Not copied: this customer's ID can't be used as a folder name in Microsoft 365 (for example CON or NUL). Give the customer a different customer ID, then select Copy now.";
export const NO_DESTINATION_REASON = "Not copied: no storage location is set for this file.";
export const WAITING_CONVERSION_REASON = "Waiting for audio conversion";
export const READY_TO_COPY_REASON = "Not copied yet. Select Copy now to send this file to its storage location.";
export const DESTINATION_DISABLED_REASON = "This storage location is turned off. Turn it on under Storage connections, then reload this page to copy the file.";
export const DESTINATION_CHANGED_ACTIONABLE_REASON = "This storage location was changed after the file was uploaded. Select Copy now to copy it to the current location.";
export const UNSEALED_SKIPPED_ACTIONABLE_REASON = "This earlier queued copy had no recorded visibility and was skipped. Select Copy now to copy the current file.";
export const FAILED_CONVERSION_REASON = "Audio conversion failed, so there is no converted file to copy.";

export const COPY_ERROR_REPLACED_REASON = "This file was replaced by a newer version. Reload the page to copy the current version.";
export const COPY_ERROR_UNAVAILABLE_REASON = "This file is no longer available on this order. Reload the page and try again.";
export const COPY_ERROR_IN_PROGRESS_REASON = "A copy of this file is already in progress. Reload the page to check its status.";
export const COPY_ERROR_LOCATION_CHANGED_REASON = "The storage location for this file changed. Reload the page and try again.";
export const COPY_ERROR_VISIBILITY_CHANGED_REASON = "This file's visibility changed after upload, so the earlier copy cannot be restarted.";
export const COPY_ERROR_UNSEALED_REASON = "This copy's original visibility was not recorded, so it cannot be restarted.";
export const COPY_ERROR_UNSEALED_STAFF_ONLY_REASON = "This staff-only file was uploaded before this update and can't be copied from this page. Upload it again to copy it.";
export const COPY_ERROR_UNKNOWN_JOB_M365_REASON = "ReadyPackets couldn't confirm whether an earlier copy finished in SharePoint. Check the SharePoint folder and acknowledge the unknown job in Admin → Jobs, then reload this page.";
export const COPY_ERROR_UNKNOWN_JOB_REASON = "ReadyPackets couldn't confirm whether an earlier copy finished. Check the storage folder and acknowledge the unknown job in Admin → Jobs, then reload this page.";

export const orderCopyList = z.strictObject({
  orderPublicId: storagePublicId,
  cursor: storagePublicId.optional(),
  direction: z.literal("forward").optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export const orderLiveFilesInput = z.strictObject({
  orderPublicId: storagePublicId,
});
export const orderCopyRetry = z.strictObject({
  orderPublicId: storagePublicId,
  publicId: storagePublicId,
});
export const orderCopyNowInput = z.strictObject({
  orderPublicId: storagePublicId,
  filePublicId: storagePublicId,
  connectionPublicId: storagePublicId,
  route: z.enum(["order_files", "phase_files"]),
  role: z.enum(["originals", "conversionStaging", "intakeDelivery"]).nullable().optional(),
}).refine(
  (value) => (value.route === "order_files" ? !value.role : Boolean(value.role)),
  { message: "Specify role only for phase_files targets." },
);

export type OrderLiveFileRole = Exclude<ManagedFileSyncRole, "receipt">;

export interface OrderLiveFileSyncItem {
  filePublicId: string;
  fileName: string;
  phase: string | null;
  connectionPublicId: string | null;
  connectionName: string | null;
  provider: StorageProviderKind | null;
  route: "order_files" | "phase_files" | "order_folders" | "unassigned";
  role: OrderLiveFileRole | null;
  state: "synced" | "in_progress" | "waiting_conversion" | "failed" | "not_copied";
  reasonCode: string | null;
  reason: string | null;
  updatedAt: Date;
  attemptPublicId: string | null;
  canRetry: boolean;
  canCopyNow: boolean;
}

/** Increment 18 (R29): a file the customer removed after (or possibly after) it was copied to cloud storage. */
export interface OrderRemovedByCustomerItem {
  filePublicId: string;
  fileName: string;
  removedAt: Date;
  /** "true": a copy was made; "unknown": a copy may exist (an attempt's outcome was not confirmed). */
  copyRetained: "true" | "unknown";
  reason: string;
}
export const REMOVED_BY_CUSTOMER_AFTER_COPY_REASON = "Removed by customer after copy. The copy in cloud storage was not deleted; remove it there if it is no longer needed.";
export const REMOVED_BY_CUSTOMER_COPY_MAY_EXIST_REASON = "Removed by customer; copy may exist. Check the cloud storage folder and remove the copy there if it is no longer needed.";

/**
 * Increment 18 (R29): the latest customer removal per file decides; only files still deleted (not purged) whose copy
 * was made ("true") or may exist ("unknown") are listed. Removing a file never deletes the cloud copy.
 */
export async function listRemovedByCustomer(crypto: ModuleDeps["crypto"], tx: Tx, orderPublicId: string,
  hasFilesReadAll: boolean): Promise<OrderRemovedByCustomerItem[]> {
  const removals = await tx.select({ fileId: orderFiles.id, publicId: orderFiles.publicId, displayNameEnc: orderFiles.displayNameEnc,
    visibility: orderFiles.visibility, retained: orderFileCustomerRemovals.externalCopyRetained, removedAt: orderFileCustomerRemovals.removedAt })
    .from(orderFileCustomerRemovals).innerJoin(orderFiles, eq(orderFiles.id, orderFileCustomerRemovals.fileId))
    .where(and(eq(orderFiles.orderPublicId, orderPublicId), isNotNull(orderFiles.deletedAt), isNull(orderFiles.purgedAt)))
    .orderBy(desc(orderFileCustomerRemovals.removedAt), desc(orderFileCustomerRemovals.id)).limit(500);
  const seen = new Set<number>();
  const items: OrderRemovedByCustomerItem[] = [];
  for (const row of removals) {
    if (seen.has(row.fileId)) continue;
    seen.add(row.fileId);
    if (row.retained === "false") continue;
    if (row.visibility === "staff_only" && !hasFilesReadAll) continue;
    let fileName: string;
    try { fileName = crypto.decrypt(row.displayNameEnc, `order_files.display_name:${row.publicId}`); } catch { continue; }
    items.push({ filePublicId: row.publicId, fileName, removedAt: row.removedAt, copyRetained: row.retained,
      reason: row.retained === "true" ? REMOVED_BY_CUSTOMER_AFTER_COPY_REASON : REMOVED_BY_CUSTOMER_COPY_MAY_EXIST_REASON });
  }
  return items;
}

export interface OrderFileSyncSummary {
  totalFiles: number;
  copiedFiles: number;
  inProgressFiles: number;
  attentionFiles: number;
  foldersOnlyConnections: number;
}

type CopySource = Awaited<ReturnType<ModuleDeps["services"]["files"]["getOrderFileCopySource"]>>;
type RouteACopyRow = typeof storageFileCopies.$inferSelect;
type ManagedCopyRow = typeof storageManagedFileCopies.$inferSelect;
type ConnectionRow = typeof storageConnections.$inferSelect;

export interface OrderCopiesHooks {
  readFoldersOnlyDestinations?(tx: Tx): Promise<{ publicId: string; name: string; provider: StorageProviderKind }[]>;
  isOrderFilesDestinationReady?(row: Pick<ConnectionRow, "kind" | "enabled" | "credentialsEnc" | "oauthConnected" | "config" | "fileSyncMode">): boolean;
  isPhaseManaged?(filePublicId: string, orderPublicId: string, tx: Tx): Promise<boolean>;
  isRouteATargetPathValid?(filePublicId: string, tx: Tx): Promise<boolean>;
  readRouteACopyTargetMeta?(copy: Pick<RouteACopyRow, "publicId" | "targetEnc">): CopyTargetMeta;
  verifyRouteATarget?(copy: RouteACopyRow, source: CopySource, tx: Tx): Promise<"ok" | "unsealed" | "visibility_changed" | "invalid_path">;
  readManagedCopyTargetMeta?(copy: ManagedCopyRow): CopyTargetMeta;
  inspectOrderFiles?(
    liveFiles: readonly {
      filePublicId: string; displayName?: string; contentType: string; statusKey: string | null;
      slotKey: string | null; stageKey: string | null; conversionState: string | null; createdAt?: Date;
    }[],
    orderPublicId: string,
    existingManagedKeys: ReadonlySet<string>,
    tx: Tx,
  ): Promise<Map<string, {
    phaseLabel: string | null;
    handled: boolean;
    managedOwnsPhase: boolean;
    ownerUserId: number | null;
    visibility: "customer_visible" | "staff_only" | null;
    currentVersion: boolean;
    allowedRoles: readonly OrderLiveFileRole[];
    targetPathValid: boolean;
    routeATargetPathValid?: boolean;
    customerIdNotFolderSafe?: boolean;
    activeTargets: readonly {
      role: OrderLiveFileRole;
      connectionPublicId: string;
      connectionName: string;
      provider: StorageProviderKind;
      ready: boolean;
      destinationVersion: number;
      inactiveCode: SpecificInactiveConnectionCode | null;
    }[];
    waitingConversionTargets: readonly { role: OrderLiveFileRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind }[];
    failedConversionTargets: readonly { role: OrderLiveFileRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind }[];
  }>>;
  stageTargetNow?(
    target: {
      source: CopySource;
      orderPublicId: string;
      connectionPublicId: string;
      route: "order_files" | "phase_files";
      role: OrderLiveFileRole | null;
      hasFilesManage: boolean;
      hasFilesReadAll: boolean;
    },
    tx: Tx,
    correlationId?: string,
  ): Promise<StageManagedTargetNowResult>;
}

type TransferState = CopyState | "copying";
const newer = alias(attempt, "newer_copy_attempt");
const latest = (tx: Tx, orderPublicId: string) => and(eq(attempt.orderPublicId, orderPublicId), eq(attempt.kind, "order_file"),
  notExists(tx.select({ id: newer.id }).from(newer).where(and(
    eq(newer.kind, "order_file"), eq(newer.orderPublicId, orderPublicId), eq(newer.sourcePublicId, attempt.sourcePublicId),
    eq(newer.connectionPublicId, attempt.connectionPublicId), sql`${newer.id} > ${attempt.id}`,
  ))));
const state = sql<TransferState>`case
  when ${jobRuns.state} = 'queued' and ${attempt.state} in ('failed', 'queued') then 'queued'
  when ${attempt.state} <> 'queued' then ${attempt.state}
  when ${jobRuns.state} = 'canceled' or ${jobAttempts.state} = 'canceled' then 'not_written'
  when ${jobRuns.state} in ('failed','unknown','completed') or ${jobAttempts.state} in ('unknown','failed','interrupted','completed') then 'failed'
  when ${jobRuns.state} = 'running' or ${attempt.startedAt} is not null then 'copying'
  else 'queued' end`;

const rows = (tx: Tx) => tx.select({
  id: attempt.id, publicId: attempt.publicId, filePublicId: attempt.sourcePublicId, connectionPublicId: attempt.connectionPublicId,
  connectionName: storageConnections.name, provider: storageConnections.kind, jobPublicId: attempt.jobPublicId, attempt: attempt.attempt,
  correlationId: sql<string | null>`coalesce(${attempt.correlationId}, ${jobRuns.correlationId})`,
  jobState: jobRuns.state, jobAllowsRetry: jobRuns.allowRetry, state, errorCode: attempt.errorCode,
  copyState: storageFileCopies.state,
  copyReasonCode: storageFileCopies.reasonCode,
  copyHasRemoteId: sql<boolean>`${storageFileCopies.remoteIdEnc} is not null`,
  destinationVersion: storageFileCopies.destinationVersion, activeDestinationVersion: storageConnections.destinationVersion,
  phaseLabelEnc: attempt.phaseLabelEnc, targetPathEnc: attempt.targetPathEnc, createdAt: attempt.createdAt,
  updatedAt: sql<Date>`greatest(
    coalesce(${attempt.finishedAt}, ${jobAttempts.finishedAt}, ${attempt.startedAt}, ${attempt.createdAt}),
    coalesce(${jobRuns.updatedAt}, ${attempt.createdAt}))`.mapWith(attempt.createdAt),
}).from(attempt)
  .leftJoin(storageConnections, eq(storageConnections.publicId, attempt.connectionPublicId))
  .leftJoin(storageFileCopies, and(eq(storageFileCopies.filePublicId, attempt.sourcePublicId),
    eq(storageFileCopies.connectionPublicId, attempt.connectionPublicId)))
  .leftJoin(jobRuns, eq(jobRuns.publicId, attempt.jobPublicId))
  .leftJoin(jobAttempts, and(eq(jobAttempts.jobId, jobRuns.id), eq(jobAttempts.attempt, attempt.attempt)));

const inventoryAttemptRows = (tx: Tx) => tx.select({
  id: attempt.id, publicId: attempt.publicId, filePublicId: attempt.sourcePublicId, connectionPublicId: attempt.connectionPublicId,
  connectionName: storageConnections.name, provider: storageConnections.kind, jobPublicId: attempt.jobPublicId, attempt: attempt.attempt,
  jobState: jobRuns.state, jobAllowsRetry: jobRuns.allowRetry, state, errorCode: attempt.errorCode,
  copyState: storageFileCopies.state,
  copyReasonCode: storageFileCopies.reasonCode,
  copyHasRemoteId: sql<boolean>`${storageFileCopies.remoteIdEnc} is not null`,
  destinationVersion: storageFileCopies.destinationVersion, activeDestinationVersion: storageConnections.destinationVersion,
  phaseLabelEnc: attempt.phaseLabelEnc,
  updatedAt: sql<Date>`greatest(
    coalesce(${attempt.finishedAt}, ${jobAttempts.finishedAt}, ${attempt.startedAt}, ${attempt.createdAt}),
    coalesce(${jobRuns.updatedAt}, ${attempt.createdAt}))`.mapWith(attempt.createdAt),
}).from(attempt)
  .leftJoin(storageConnections, eq(storageConnections.publicId, attempt.connectionPublicId))
  .leftJoin(storageFileCopies, and(eq(storageFileCopies.filePublicId, attempt.sourcePublicId),
    eq(storageFileCopies.connectionPublicId, attempt.connectionPublicId)))
  .leftJoin(jobRuns, eq(jobRuns.publicId, attempt.jobPublicId))
  .leftJoin(jobAttempts, and(eq(jobAttempts.jobId, jobRuns.id), eq(jobAttempts.attempt, attempt.attempt)));

type Row = Awaited<ReturnType<typeof rows>>[number];
type InventoryAttemptRow = Awaited<ReturnType<typeof inventoryAttemptRows>>[number];
const retryCandidate = (row: Pick<InventoryAttemptRow, "state" | "jobState" | "jobAllowsRetry" | "destinationVersion" | "activeDestinationVersion" | "errorCode">) =>
  row.state === "failed" && row.jobState === "failed" && row.jobAllowsRetry === false &&
  row.destinationVersion !== null && row.destinationVersion === row.activeDestinationVersion &&
  row.errorCode !== null && safeManualCopyRetry.has(row.errorCode);

export function createOrderCopies(
  deps: ModuleDeps,
  assertDestination: (publicId: string, tx: Tx, version: number) => Promise<unknown>,
  hooks?: OrderCopiesHooks,
) {
  const { db, clock, audit, services, crypto, jobs, storage } = deps;
  async function authorize(principal: SessionPrincipal, orderPublicId: string, tx: Tx, needed: readonly Capability[]) {
    const hasAll = (role: SessionPrincipal["role"]) => needed.every((cap) => roleHasCapability(role, cap));
    const denied = () => new DomainError("FORBIDDEN", "ORDER_COPY_DENIED", "You cannot access these order transfers.");
    if (principal.state !== "full" || !hasAll(principal.role)) throw denied();
    const live = await services.identity.sessions.assertCurrent(principal, tx);
    if (live.role !== principal.role || live.pendingSteps.length || !hasAll(live.role)) throw denied();
    await services.orders.assertCanReadOrder(principal, orderPublicId, { tx });
    return { live };
  }
  function throwCopyQueueFailure(cause: Exclude<StageManagedTargetNowResult, { ok: true }>["cause"]): never {
    switch (cause) {
      case "forbidden":
        throw new DomainError("FORBIDDEN", "ORDER_COPY_DENIED", "You cannot access these order transfers.");
      case "not_current":
        throw conflict("COPY_RETRY_UNAVAILABLE", COPY_ERROR_REPLACED_REASON);
      case "unavailable":
        throw conflict("COPY_RETRY_UNAVAILABLE", COPY_ERROR_UNAVAILABLE_REASON);
      case "in_progress":
        throw conflict("COPY_RETRY_UNAVAILABLE", COPY_ERROR_IN_PROGRESS_REASON);
      case "not_connected_m365":
        throw conflict("COPY_RETRY_UNAVAILABLE", storageCopyReason("STORAGE_CONNECTION_NOT_CONNECTED", "sharepoint")!);
      case "not_connected":
        throw conflict("COPY_RETRY_UNAVAILABLE", storageCopyReason("STORAGE_CONNECTION_NOT_CONNECTED", "s3")!);
      case "disabled":
        throw conflict("COPY_RETRY_UNAVAILABLE", storageCopyReason("STORAGE_CONNECTION_DISABLED")!);
      case "visibility_changed":
        throw conflict("COPY_RETRY_UNAVAILABLE", COPY_ERROR_VISIBILITY_CHANGED_REASON);
      case "unsealed":
        throw conflict("COPY_RETRY_UNAVAILABLE", COPY_ERROR_UNSEALED_REASON);
      case "unsealed_staff_only":
        throw conflict("COPY_RETRY_UNAVAILABLE", COPY_ERROR_UNSEALED_STAFF_ONLY_REASON);
      case "unknown_job":
        throw conflict("COPY_RETRY_UNAVAILABLE", COPY_ERROR_UNKNOWN_JOB_REASON);
      case "destination_changed":
        throw conflict("COPY_RETRY_UNAVAILABLE", COPY_ERROR_LOCATION_CHANGED_REASON);
    }
  }
  type RawAttemptHistory = {
    hasRunningOrQueuedJob: boolean;
    maxUnreconciledUnknownAttemptId: number;
    maxReconciledUnknownAttemptId: number;
    priorAutomationOrigin: boolean;
  };
  async function readAttemptHistory(
    filePublicIds: readonly string[],
    tx: Tx,
  ): Promise<Map<string, RawAttemptHistory>> {
    const out = new Map<string, RawAttemptHistory>();
    if (!filePublicIds.length) return out;
    const now = clock.now();
    const autoPrefix = `${AUTOMATION_ORIGIN_PREFIX}%`;
    const histRows = await tx.select({
      filePublicId: attempt.sourcePublicId,
      connectionPublicId: attempt.connectionPublicId,
      hasRunningOrQueuedJob: sql<number>`coalesce(max(case when ${jobRuns.state} in ('queued', 'running') or (${jobRuns.leaseUntil} is not null and ${jobRuns.leaseUntil} > ${now}) then 1 else 0 end), 0)`,
      maxUnreconciledUnknownAttemptId: sql<number>`coalesce(max(case when ${jobRuns.state} = 'unknown' and ${jobRuns.reconciledAt} is null then ${attempt.id} else 0 end), 0)`,
      maxReconciledUnknownAttemptId: sql<number>`coalesce(max(case when ${jobRuns.state} = 'unknown' and ${jobRuns.reconciledAt} is not null then ${attempt.id} else 0 end), 0)`,
      priorAutomationOrigin: sql<number>`coalesce(max(case when ${attempt.correlationId} like ${autoPrefix} or ${jobRuns.correlationId} like ${autoPrefix} then 1 else 0 end), 0)`,
    }).from(attempt)
      .leftJoin(jobRuns, eq(jobRuns.publicId, attempt.jobPublicId))
      .where(and(eq(attempt.kind, "order_file"), inArray(attempt.sourcePublicId, [...filePublicIds])))
      .groupBy(attempt.sourcePublicId, attempt.connectionPublicId);
    for (const r of histRows) {
      out.set(`${r.filePublicId}:${r.connectionPublicId}`, {
        hasRunningOrQueuedJob: Number(r.hasRunningOrQueuedJob) > 0,
        maxUnreconciledUnknownAttemptId: Number(r.maxUnreconciledUnknownAttemptId),
        maxReconciledUnknownAttemptId: Number(r.maxReconciledUnknownAttemptId),
        priorAutomationOrigin: Number(r.priorAutomationOrigin) > 0,
      });
    }
    return out;
  }
  function evaluateRouteAAttemptHistory(
    hist: RawAttemptHistory | undefined,
    existingCopy: { destinationVersion: number } | null | undefined,
    existingTargetMeta: CopyTargetMeta,
    activeDestinationVersion: number | null,
  ) {
    const floorAttemptId = existingCopy && existingTargetMeta.status === "sealed"
      ? (existingTargetMeta.generationFloorAttemptId ?? 0)
      : 0;
    const hasRunningOrQueuedJob = hist?.hasRunningOrQueuedJob === true;
    const maxUnreconciledUnknownAttemptId = hist?.maxUnreconciledUnknownAttemptId ?? 0;
    const maxReconciledUnknownAttemptId = hist?.maxReconciledUnknownAttemptId ?? 0;
    const destinationAdvanced = Boolean(
      existingCopy && activeDestinationVersion !== null && existingCopy.destinationVersion !== activeDestinationVersion,
    );
    const hasUnreconciledUnknownJob = maxUnreconciledUnknownAttemptId > 0 && (
      !existingCopy ||
      activeDestinationVersion === null ||
      (!destinationAdvanced && maxUnreconciledUnknownAttemptId > floorAttemptId)
    );
    // Administrator attestation (`jobs.admin.acknowledgeUnknown` in the current generation, or an exact
    // destination-generation advance past the uncertain copy), not proof that the remote folder is empty.
    const hasOperatorClearanceForUncertain = !hasRunningOrQueuedJob && !hasUnreconciledUnknownJob && (
      destinationAdvanced || maxReconciledUnknownAttemptId > floorAttemptId
    );
    return {
      hasRunningOrQueuedJob,
      hasUnreconciledUnknownJob,
      hasOperatorClearanceForUncertain,
      hasBlockingJob: hasRunningOrQueuedJob || hasUnreconciledUnknownJob,
      priorAutomationOrigin: hist?.priorAutomationOrigin === true,
    };
  }
  type FileCopyAttributes = {
    ownerUserId: number | null;
    visibility: "customer_visible" | "staff_only" | null;
    currentVersion: boolean;
  };
  async function readOrderFileCopyAttributes(
    orderPublicId: string,
    filePublicIds: readonly string[],
    tx: Tx,
  ): Promise<Map<string, FileCopyAttributes>> {
    const out = new Map<string, FileCopyAttributes>();
    if (!filePublicIds.length) return out;
    const orderRef = await services.orders.getOrderRefByPublicId?.(orderPublicId, tx).catch(() => null) ?? null;
    try {
      const attrRows = await tx.select({
        publicId: orderFiles.publicId,
        visibility: orderFiles.visibility,
        supersededAt: orderFiles.supersededAt,
        deletedAt: orderFiles.deletedAt,
        purgedAt: orderFiles.purgedAt,
      }).from(orderFiles).where(and(
        eq(orderFiles.orderPublicId, orderPublicId),
        inArray(orderFiles.publicId, [...filePublicIds]),
      ));
      for (const r of attrRows) {
        out.set(r.publicId, {
          ownerUserId: orderRef?.ownerUserId ?? null,
          visibility: r.visibility === "customer_visible" || r.visibility === "staff_only" ? r.visibility : null,
          currentVersion: r.supersededAt === null && r.deletedAt === null && r.purgedAt === null,
        });
      }
      return out;
    } catch {
      // Isolated unit-test harnesses without `order_files` schema fall back below.
      for (const id of filePublicIds) {
        const src = await services.files.getOrderFileCopySource(id, tx).catch(() => null);
        if (src && src.orderPublicId === orderPublicId) {
          out.set(id, {
            ownerUserId: src.ownerUserId,
            visibility: src.visibility === "customer_visible" || src.visibility === "staff_only" ? src.visibility : null,
            currentVersion: src.currentVersion,
          });
        }
      }
      return out;
    }
  }
  function resolveLiveCopyRowReason(params: {
    state: OrderLiveFileSyncItem["state"];
    route: "order_files" | "phase_files";
    role: OrderLiveFileRole | null;
    provider: StorageProviderKind | null | undefined;
    effectiveCode: string | null | undefined;
    canRetry: boolean;
    canCopyNow: boolean;
    hasFilesManage: boolean;
    hasFilesReadAll: boolean;
    sourceAvailable: boolean;
    currentVersion: boolean;
    liveOwnerUserId: number | null;
    visibility: "customer_visible" | "staff_only" | null;
    managedOwnsPhase: boolean;
    targetAssigned: boolean;
    connectionReady: boolean;
    targetPathValid: boolean;
    /** R26: the customer ID cannot be a folder name as it is (e.g. a reserved Windows name), so no path is built. */
    customerIdNotFolderSafe?: boolean;
    existingTargetMeta: CopyTargetMeta;
    priorAutomationOrigin: boolean;
    hasRunningOrQueuedJob: boolean;
    hasUnreconciledUnknownJob: boolean;
  }): string | null {
    if (params.state === "synced" || params.state === "in_progress") return null;
    const microsoft = params.provider === "sharepoint" || params.provider === "onedrive";
    if (params.canCopyNow) {
      if (params.state === "not_copied") return READY_TO_COPY_REASON;
      if (params.effectiveCode === "STORAGE_DESTINATION_CHANGED") {
        return DESTINATION_CHANGED_ACTIONABLE_REASON;
      }
      if (params.effectiveCode === COPY_UNSEALED_SKIPPED) {
        return UNSEALED_SKIPPED_ACTIONABLE_REASON;
      }
      if (params.effectiveCode === "STORAGE_EGRESS_DENIED" || params.effectiveCode === "STORAGE_FILE_SYNC_EGRESS_DENIED") {
        return microsoft || params.effectiveCode === "STORAGE_FILE_SYNC_EGRESS_DENIED"
          ? "Files couldn't be copied to Microsoft 365 because Microsoft 365 file uploads were switched off (folders can still be created). Make sure uploads are on in Integrations → Outbound connections, then select Copy now."
          : "Files couldn't be copied because uploads to this storage were switched off. Make sure uploads are on in Integrations → Outbound connections, then select Copy now.";
      }
      const base = storageCopyReason(params.effectiveCode, params.provider)
        ?.replace(/\s+(?:Try again[^.]*\.|Reload this page[^.]*\.|Check the [^.]*before you (?:try|copy) again\.|Copying again checks [^.]*\.)\s*$/u, "")
        .trim();
      return base
        ? `${base} Select Copy now to copy it to the current location.`
        : "The earlier copy didn't finish. Select Copy now to copy it to the current location.";
    }
    if (params.canRetry) {
      return storageCopyReason(params.effectiveCode, params.provider) ?? "The earlier copy didn't finish. Select Retry to try again.";
    }
    if (!params.targetAssigned || params.effectiveCode === "STORAGE_CONNECTION_UNASSIGNED") {
      return storageCopyReason("STORAGE_CONNECTION_UNASSIGNED", params.provider)!;
    }
    if (params.effectiveCode === "STORAGE_CONNECTION_NOT_CONNECTED") {
      return storageCopyReason("STORAGE_CONNECTION_NOT_CONNECTED", params.provider)!;
    }
    if (params.effectiveCode === "STORAGE_CONNECTION_DISABLED") {
      return DESTINATION_DISABLED_REASON;
    }
    if (!params.connectionReady) {
      return params.route === "phase_files"
        ? "This SharePoint phase location needs a write test after its recent settings change. Run Test write under Storage connections, then reload this page."
        : "This storage location isn't ready to receive files. Check its status under Storage connections, then reload this page.";
    }
    if (params.hasRunningOrQueuedJob) {
      return COPY_ERROR_IN_PROGRESS_REASON;
    }
    if (!params.sourceAvailable) {
      return "This file is no longer available in ReadyPackets. Upload the file again if a copy is still needed.";
    }
    if (!params.currentVersion) {
      return "This file was replaced by a newer version. Copy the current version instead, or upload the file again.";
    }
    if (params.existingTargetMeta.status === "unsealed" && params.visibility === "staff_only") {
      return COPY_ERROR_UNSEALED_STAFF_ONLY_REASON;
    }
    if (params.existingTargetMeta.status === "corrupt") {
      return "This earlier copy record could not be verified safely. Upload the file again to create a fresh copy.";
    }
    if (
      (params.existingTargetMeta.status === "sealed" && (
        params.existingTargetMeta.visibility !== params.visibility ||
        params.existingTargetMeta.ownerUserId !== params.liveOwnerUserId ||
        (params.existingTargetMeta.automationOrigin && params.visibility === "staff_only")
      )) ||
      (params.existingTargetMeta.status === "unsealed" &&
        params.existingTargetMeta.ownerUserId !== undefined &&
        params.existingTargetMeta.ownerUserId !== params.liveOwnerUserId) ||
      (params.priorAutomationOrigin && params.visibility === "staff_only")
    ) {
      return "This file's visibility changed after upload, so the earlier copy can't be restarted. Upload the file again to copy it under its current visibility.";
    }
    if (params.hasUnreconciledUnknownJob) {
      return microsoft ? COPY_ERROR_UNKNOWN_JOB_M365_REASON : COPY_ERROR_UNKNOWN_JOB_REASON;
    }
    if (!params.hasFilesManage) {
      return "You need file management permission to copy files from this page. Ask an administrator or authorized staff member.";
    }
    if (params.visibility === "staff_only" && !params.hasFilesReadAll) {
      return "You need staff-only file access to copy this file. Ask an administrator to copy it.";
    }
    if (params.visibility === "staff_only" && params.managedOwnsPhase && params.role !== "originals") {
      return "Staff-only files are only copied to the Originals location for this phase.";
    }
    if (!params.targetPathValid && params.customerIdNotFolderSafe) {
      return CUSTOMER_ID_NOT_FOLDER_SAFE_REASON;
    }
    if (!params.targetPathValid) {
      return "The folder or file name isn't valid for this storage. Check the order's folder template or upload the file with a shorter name.";
    }
    return storageCopyReason(params.effectiveCode, params.provider) ??
      "This earlier copy couldn't be confirmed as unwritten. Check the storage folder, or upload the file again if needed.";
  }
  async function isOrderSourceAvailable(orderPublicId: string, tx: Tx): Promise<boolean> {
    if (!services.orders.getOrderRefByPublicId) return true;
    const orderRef = await services.orders.getOrderRefByPublicId(orderPublicId, tx).catch(() => null);
    if (!orderRef) return true;
    if (orderRef.lockState !== "none") return false;
    if (!services.identity.getUser) return true;
    const owner = await services.identity.getUser(orderRef.ownerUserId, { tx }).catch(() => null);
    if (!owner) return true;
    if (owner.status !== "active" || isErasedCustomerRef(owner.customerRef)) return false;
    const resolved = await resolveOrderStorageCustomerRef(
      services.identity,
      owner,
      { orderPublicId, refHistoryId: orderRef.ownerRefHistoryId, createdAt: orderRef.createdAt },
      { tx, logger: deps.logger },
    );
    return resolved !== null;
  }
  function isOrderFilesConnReady(row: Pick<ConnectionRow, "kind" | "enabled" | "credentialsEnc" | "oauthConnected" | "config" | "fileSyncMode">): boolean {
    if (hooks?.isOrderFilesDestinationReady) return hooks.isOrderFilesDestinationReady(row);
    return row.enabled && row.fileSyncMode !== "receipts" && isStorageConnectionAuthenticated(row);
  }
  function label(row: Row, column: "target_path" | "phase_label") {
    const text = column === "target_path" ? row.targetPathEnc : row.phaseLabelEnc;
    if (!text) return null;
    try { return crypto.decrypt(text, copyAttemptPrivateAad(column, row.jobPublicId, row.attempt)); }
    catch { return null; }
  }
  function phaseLabelOnly(row: Pick<InventoryAttemptRow, "phaseLabelEnc" | "jobPublicId" | "attempt">) {
    if (!row.phaseLabelEnc) return null;
    try { return crypto.decrypt(row.phaseLabelEnc, copyAttemptPrivateAad("phase_label", row.jobPublicId, row.attempt)); }
    catch { return null; }
  }

  return {
    forOrder(principal: SessionPrincipal, input: z.infer<typeof orderCopyList>) {
      return db.transaction(async (tx) => {
        const { live } = await authorize(principal, input.orderPublicId, tx, ["orders.read_all"]);
        const scope = latest(tx, input.orderPublicId);
        const [cursor] = input.cursor ? await rows(tx).where(and(eq(attempt.orderPublicId, input.orderPublicId),
          eq(attempt.kind, "order_file"), eq(attempt.publicId, input.cursor))).limit(1) : [];
        if (input.cursor && !cursor) throw notFound("COPY_ATTEMPT_NOT_FOUND");
        const limit = input.limit ?? 40;
        const found = await rows(tx).where(and(scope, cursor ? or(lt(attempt.createdAt, cursor.createdAt),
          and(eq(attempt.createdAt, cursor.createdAt), lt(attempt.id, cursor.id))) : undefined))
          .orderBy(desc(attempt.createdAt), desc(attempt.id)).limit(limit + 1);
        const page = found.slice(0, limit);
        const counts = await tx.select({ state: state.as("transfer_state_key"), total: count() }).from(attempt)
          .leftJoin(jobRuns, eq(jobRuns.publicId, attempt.jobPublicId))
          .leftJoin(jobAttempts, and(eq(jobAttempts.jobId, jobRuns.id), eq(jobAttempts.attempt, attempt.attempt)))
          .where(scope).groupBy(sql`transfer_state_key`);
        const [managed] = await tx.select({ total: count() }).from(storageManagedFileCopies)
          .where(and(eq(storageManagedFileCopies.orderPublicId, input.orderPublicId),
            principal.role === "admin" ? undefined : sql`${storageManagedFileCopies.role} <> 'receipt'`));
        const [assignment] = await tx.select({ ids: storageAssignments.connectionPublicIds }).from(storageAssignments)
          .where(eq(storageAssignments.purpose, "order_files")).limit(1);
        const ids = assignment?.ids ?? [];
        const pageConnIds = [...new Set([...ids, ...page.map((r) => r.connectionPublicId)])];
        const allConnRows = pageConnIds.length ? await tx.select().from(storageConnections)
          .where(inArray(storageConnections.publicId, pageConnIds)) : [];
        const connById = new Map(allConnRows.map((row) => [row.publicId, row]));
        const assigned = ids.flatMap((id) => {
          const foundConn = connById.get(id);
          return foundConn ? [foundConn] : [];
        });
        const enabled = new Set(assigned.filter((row) => isOrderFilesConnReady(row)).map((row) => row.publicId));
        const assignedIds = new Set(assigned.map((row) => row.publicId));
        const foldersOnlyCandidates = await hooks?.readFoldersOnlyDestinations?.(tx) ?? [];
        const effectiveFoldersOnly = foldersOnlyCandidates.filter((dest) => !assignedIds.has(dest.publicId));
        const pageFileIds = [...new Set(page.map((row) => row.filePublicId))];
        const files = new Map(pageFileIds.length ? (await services.files.listOrderFileCopyMetadata(
          input.orderPublicId, pageFileIds, tx,
        )).map((file) => [file.filePublicId, file]) : []);
        const pageCopies = pageFileIds.length
          ? await tx.select().from(storageFileCopies).where(inArray(storageFileCopies.filePublicId, pageFileIds))
          : [];
        const pageCopyMap = new Map(pageCopies.map((c) => [`${c.filePublicId}:${c.connectionPublicId}`, c]));
        const pageHistory = await readAttemptHistory(pageFileIds, tx);
        const pageSources = await readOrderFileCopyAttributes(input.orderPublicId, pageFileIds, tx);
        const orderAvailable = await isOrderSourceAvailable(input.orderPublicId, tx);
        const totals = { total: 0, synced: 0, inProgress: 0, failed: 0 };
        for (const result of counts) {
          totals.total += result.total;
          if (result.state === "queued" || result.state === "copying") totals.inProgress += result.total;
          else if (result.state === "written" || result.state === "verified") totals.synced += result.total;
          else totals.failed += result.total;
        }
        const canManage = roleHasCapability(principal.role, "files.manage") && roleHasCapability(live.role, "files.manage");
        const hasFilesReadAll = roleHasCapability(principal.role, "files.read_all") && roleHasCapability(live.role, "files.read_all");
        return {
          totals,
          hasAssignedConnection: assigned.length > 0,
          hasSharePoint: assigned.some(({ kind }) => kind === "sharepoint" || kind === "onedrive") ||
            Boolean(managed?.total) ||
            effectiveFoldersOnly.length > 0,
          ...(managed?.total ? { managedCount: managed.total } : {}),
          nextCursor: found.length > limit ? (page.at(-1)?.publicId ?? null) : null,
          items: page.map((row) => {
            const file = files.get(row.filePublicId);
            const src = pageSources.get(row.filePublicId) ?? null;
            const copyRow = pageCopyMap.get(`${row.filePublicId}:${row.connectionPublicId}`);
            const targetMeta: CopyTargetMeta = copyRow
              ? (hooks?.readRouteACopyTargetMeta ? hooks.readRouteACopyTargetMeta(copyRow) : readRouteACopyTargetMeta(crypto, copyRow))
              : { status: "absent" };
            const hist = pageHistory.get(`${row.filePublicId}:${row.connectionPublicId}`);
            const evaluatedHist = evaluateRouteAAttemptHistory(
              hist,
              copyRow ?? null,
              targetMeta,
              row.activeDestinationVersion,
            );
            const specificInactive = row.errorCode === "STORAGE_ASSIGNMENT_INACTIVE"
              ? classifyInactiveConnectionReason({
                  connection: connById.get(row.connectionPublicId),
                  assigned: assignedIds.has(row.connectionPublicId),
                  route: "order_files",
                  recordedDestinationVersion: row.destinationVersion,
                })
              : null;
            const reason = row.state === "failed" || row.state === "not_written"
              ? storageCopyReason(specificInactive ?? row.errorCode, row.provider)
              : null;
            const canRetry = canQueueManualOrderFileCopy({
              action: "retry",
              hasFilesManage: canManage,
              hasFilesReadAll,
              sourceAvailable: !!file?.sourceAvailable && orderAvailable && !!src,
              currentVersion: src?.currentVersion === true,
              liveOwnerUserId: src?.ownerUserId ?? null,
              visibility: src?.visibility ?? null,
              existingTargetMeta: targetMeta,
              priorAutomationOrigin: evaluatedHist.priorAutomationOrigin,
              hasBlockingJob: evaluatedHist.hasBlockingJob,
              route: "order_files",
              role: null,
              managedOwnsPhase: false,
              allowedManagedRoles: [],
              targetAssigned: assignedIds.has(row.connectionPublicId),
              connectionReady: enabled.has(row.connectionPublicId),
              targetPathValid: true,
              rowStateActionable: retryCandidate(row) && copyRow?.state === "failed" && copyRow.reasonCode === row.errorCode,
            });
            return {
              publicId: row.publicId, filePublicId: row.filePublicId, fileName: file?.displayName ?? null,
              phase: file ? label(row, "phase_label") : null, state: row.state, connectionPublicId: row.connectionPublicId,
              connectionName: row.connectionName, provider: row.provider, targetPath: canManage && file ? label(row, "target_path") : null,
              ...(row.errorCode ? { errorCode: row.errorCode } : {}),
              ...(reason ? { reason } : {}),
              updatedAt: row.updatedAt,
              canRetry,
            };
          }),
        };
      });
    },
    liveFiles(principal: SessionPrincipal, input: z.infer<typeof orderLiveFilesInput>) {
      return db.transaction(async (tx) => {
        const { live } = await authorize(principal, input.orderPublicId, tx, ["orders.read_all", "files.manage"]);
        const hasFilesManage = roleHasCapability(principal.role, "files.manage") && roleHasCapability(live.role, "files.manage");
        const hasFilesReadAll = roleHasCapability(principal.role, "files.read_all") && roleHasCapability(live.role, "files.read_all");
        const orderAvailable = await isOrderSourceAvailable(input.orderPublicId, tx);
        const scope = latest(tx, input.orderPublicId);
        const [assignment] = await tx.select({ ids: storageAssignments.connectionPublicIds }).from(storageAssignments)
          .where(eq(storageAssignments.purpose, "order_files")).limit(1);
        const ids = assignment?.ids ?? [];
        const assigned = ids.length
          ? await tx.select().from(storageConnections).where(inArray(storageConnections.publicId, ids)).orderBy(asc(storageConnections.publicId))
          : [];
        const assignedIds = new Set(assigned.map((row) => row.publicId));
        const foldersOnlyCandidates = await hooks?.readFoldersOnlyDestinations?.(tx) ?? [];

        const rawLiveFiles = await services.files.listOrderFilesForSync?.(input.orderPublicId, tx) ?? [];
        const rawLiveFileIds = rawLiveFiles.map((f) => f.filePublicId);
        const allAttempts = rawLiveFileIds.length
          ? await inventoryAttemptRows(tx).where(and(scope, inArray(attempt.sourcePublicId, rawLiveFileIds)))
          : [];
        const attemptMap = new Map(allAttempts.map((row) => [`${row.filePublicId}:${row.connectionPublicId}`, row]));
        const attemptHistory = await readAttemptHistory(rawLiveFileIds, tx);
        const latestAttemptByFile = new Map<string, InventoryAttemptRow>();
        for (const row of allAttempts) {
          const prev = latestAttemptByFile.get(row.filePublicId);
          if (!prev || row.id > prev.id) latestAttemptByFile.set(row.filePublicId, row);
        }

        const routeACopyRows = rawLiveFileIds.length
          ? await tx.select().from(storageFileCopies).where(inArray(storageFileCopies.filePublicId, rawLiveFileIds))
          : [];
        const routeACopyMap = new Map(routeACopyRows.map((r) => [`${r.filePublicId}:${r.connectionPublicId}`, r]));

        const managedRows = rawLiveFileIds.length ? await tx.select({
          copy: storageManagedFileCopies,
          connectionName: storageConnections.name,
          provider: storageConnections.kind,
          hasRemoteId: sql<boolean>`${storageManagedFileCopies.remoteIdEnc} is not null`,
          activeDestinationVersion: storageConnections.destinationVersion,
          jobState: jobRuns.state,
          jobLeaseUntil: jobRuns.leaseUntil,
          jobReconciledAt: jobRuns.reconciledAt,
          jobCorrelationId: jobRuns.correlationId,
        }).from(storageManagedFileCopies)
          .leftJoin(storageConnections, eq(storageConnections.publicId, storageManagedFileCopies.connectionPublicId))
          .leftJoin(jobRuns, eq(jobRuns.publicId, storageManagedFileCopies.jobPublicId))
          .where(and(
            eq(storageManagedFileCopies.orderPublicId, input.orderPublicId),
            inArray(storageManagedFileCopies.sourcePublicId, rawLiveFileIds),
            inArray(storageManagedFileCopies.role, ["originals", "conversionStaging", "intakeDelivery"]),
          )) : [];

        const extraConnIds = new Set<string>([
          ...allAttempts.map((a) => a.connectionPublicId),
          ...managedRows.map((m) => m.copy.connectionPublicId),
        ]);
        for (const c of assigned) extraConnIds.delete(c.publicId);
        const extraConns = extraConnIds.size
          ? await tx.select().from(storageConnections).where(inArray(storageConnections.publicId, [...extraConnIds]))
          : [];
        const connMap = new Map<string, ConnectionRow>([
          ...assigned.map((c) => [c.publicId, c] as const),
          ...extraConns.map((c) => [c.publicId, c] as const),
        ]);

        const managedConnectionIds = new Set<string>();
        const existingManagedKeys = new Set<string>();
        for (const m of managedRows) {
          managedConnectionIds.add(m.copy.connectionPublicId);
          existingManagedKeys.add(`${m.copy.sourcePublicId}:${m.copy.connectionPublicId}:${m.copy.role}`);
        }
        const managedByFile = new Map<string, typeof managedRows>();
        for (const m of managedRows) {
          const list = managedByFile.get(m.copy.sourcePublicId) ?? [];
          list.push(m);
          managedByFile.set(m.copy.sourcePublicId, list);
        }

        const inspectedByFile = hooks?.inspectOrderFiles
          ? await hooks.inspectOrderFiles(rawLiveFiles, input.orderPublicId, existingManagedKeys, tx)
          : new Map<string, {
              phaseLabel: string | null;
              handled: boolean;
              managedOwnsPhase: boolean;
              ownerUserId: number | null;
              visibility: "customer_visible" | "staff_only" | null;
              currentVersion: boolean;
              allowedRoles: readonly OrderLiveFileRole[];
              targetPathValid: boolean;
              routeATargetPathValid?: boolean;
              customerIdNotFolderSafe?: boolean;
              activeTargets: readonly {
                role: OrderLiveFileRole;
                connectionPublicId: string;
                connectionName: string;
                provider: StorageProviderKind;
                ready: boolean;
                destinationVersion: number;
                inactiveCode: SpecificInactiveConnectionCode | null;
              }[];
              waitingConversionTargets: readonly { role: OrderLiveFileRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind }[];
              failedConversionTargets: readonly { role: OrderLiveFileRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind }[];
            }>();
        for (const info of inspectedByFile.values()) {
          for (const t of info.activeTargets) managedConnectionIds.add(t.connectionPublicId);
          for (const t of info.waitingConversionTargets) managedConnectionIds.add(t.connectionPublicId);
          for (const t of info.failedConversionTargets) managedConnectionIds.add(t.connectionPublicId);
        }

        // Fallback visibility/version lookup when inspectOrderFiles hook is omitted in standalone unit tests.
        const fallbackVisibility = !hooks?.inspectOrderFiles && rawLiveFileIds.length
          ? await readOrderFileCopyAttributes(input.orderPublicId, rawLiveFileIds, tx)
          : new Map<string, FileCopyAttributes>();

        const liveFiles = rawLiveFiles.filter((file) => {
          const vis = inspectedByFile.get(file.filePublicId)?.visibility ?? fallbackVisibility.get(file.filePublicId)?.visibility ?? null;
          if (vis === "staff_only" && !hasFilesReadAll) return false;
          return true;
        });

        const foldersOnly = foldersOnlyCandidates.filter(
          (dest) => !assignedIds.has(dest.publicId) && !managedConnectionIds.has(dest.publicId),
        );

        const items: OrderLiveFileSyncItem[] = [];
        let copiedFiles = 0;
        let inProgressFiles = 0;
        let attentionFiles = 0;

        for (const file of liveFiles) {
          const fb = fallbackVisibility.get(file.filePublicId);
          const inspected = inspectedByFile.get(file.filePublicId) ?? {
            phaseLabel: null,
            handled: false,
            managedOwnsPhase: false,
            ownerUserId: fb?.ownerUserId ?? null,
            visibility: fb?.visibility ?? null,
            currentVersion: fb?.currentVersion ?? false,
            allowedRoles: [] as const,
            targetPathValid: false,
            routeATargetPathValid: true,
            activeTargets: [] as const,
            waitingConversionTargets: [] as const,
            failedConversionTargets: [] as const,
          };
          const fileSourceAvailable = file.sourceAvailable && orderAvailable;
          const existingManaged = managedByFile.get(file.filePublicId) ?? [];
          const fileRows: OrderLiveFileSyncItem[] = [];

          if (inspected.handled || inspected.managedOwnsPhase || inspected.waitingConversionTargets.length > 0 || inspected.failedConversionTargets.length > 0 || existingManaged.length > 0) {
            const seenKeys = new Set<string>();
            const activeTargetByKey = new Map(
              inspected.activeTargets.map((t) => [`${t.connectionPublicId}:${t.role}`, t] as const),
            );
            for (const entry of existingManaged) {
              const m = entry.copy;
              if (m.role === "receipt") continue;
              const key = `${m.connectionPublicId}:${m.role}` as const;
              seenKeys.add(key);
              const now = clock.now();
              const unknownJob = entry.jobState === "unknown" || m.state === "unknown";
              const itemState: OrderLiveFileSyncItem["state"] = unknownJob ? "failed" :
                m.state === "copied" ? "synced" :
                (m.state === "queued" || m.state === "copying") ? "in_progress" : "failed";
              const rawCode = unknownJob && !m.reasonCode ? "STORAGE_FILE_SYNC_UNCERTAIN" : m.reasonCode;
              const activeTarget = activeTargetByKey.get(key);
              const destinationChanged = entry.activeDestinationVersion !== null && m.destinationVersion !== entry.activeDestinationVersion;
              const hasRunningOrQueuedJob = entry.jobState === "queued" || entry.jobState === "running" ||
                (entry.jobLeaseUntil !== null && entry.jobLeaseUntil > now);
              const hasUnreconciledUnknownJob = unknownJob && entry.jobReconciledAt === null && !destinationChanged;
              // Administrator attestation (`jobs.admin.acknowledgeUnknown` or destination-generation advance),
              // not proof that the remote folder is empty.
              const hasOperatorClearanceForUncertain = unknownJob && !hasUnreconciledUnknownJob && !hasRunningOrQueuedJob;
              const existingTargetMeta: CopyTargetMeta = hooks?.readManagedCopyTargetMeta
                ? hooks.readManagedCopyTargetMeta(m)
                : (inspected.ownerUserId !== null && inspected.visibility !== null
                  ? { status: "sealed", ownerUserId: inspected.ownerUserId, visibility: inspected.visibility }
                  : { status: "unsealed" });
              const priorAutomationOrigin = isAutomationOrigin(entry.jobCorrelationId);
              const hasBlockingJob = hasRunningOrQueuedJob || hasUnreconciledUnknownJob;
              const retryRowStateActionable = !unknownJob &&
                !entry.hasRemoteId &&
                (m.state === "failed" || m.state === "blocked") &&
                m.destinationVersion === entry.activeDestinationVersion;
              const canRetryManaged = canQueueManualOrderFileCopy({
                action: "retry",
                hasFilesManage,
                hasFilesReadAll,
                sourceAvailable: fileSourceAvailable,
                currentVersion: inspected.currentVersion,
                liveOwnerUserId: inspected.ownerUserId,
                visibility: inspected.visibility,
                existingTargetMeta,
                priorAutomationOrigin,
                hasBlockingJob,
                route: "phase_files",
                role: m.role,
                managedOwnsPhase: inspected.managedOwnsPhase,
                allowedManagedRoles: inspected.allowedRoles,
                targetAssigned: activeTarget !== undefined,
                connectionReady: activeTarget?.ready === true,
                targetPathValid: inspected.targetPathValid,
                rowStateActionable: retryRowStateActionable,
              });
              const copyNowRowStateActionable = !canRetryManaged &&
                canStartFreshManagedCopy({
                  state: m.state,
                  reasonCode: rawCode,
                  hasRemoteId: Boolean(entry.hasRemoteId),
                  hasOperatorClearanceForUncertain,
                });
              const canCopyNowManaged = canQueueManualOrderFileCopy({
                action: "copy_now",
                hasFilesManage,
                hasFilesReadAll,
                sourceAvailable: fileSourceAvailable,
                currentVersion: inspected.currentVersion,
                liveOwnerUserId: inspected.ownerUserId,
                visibility: inspected.visibility,
                existingTargetMeta,
                priorAutomationOrigin,
                hasBlockingJob,
                route: "phase_files",
                role: m.role,
                managedOwnsPhase: inspected.managedOwnsPhase,
                allowedManagedRoles: inspected.allowedRoles,
                targetAssigned: activeTarget !== undefined,
                connectionReady: activeTarget?.ready === true,
                targetPathValid: inspected.targetPathValid,
                rowStateActionable: copyNowRowStateActionable,
              });
              const specificInactive = itemState === "failed" && (
                rawCode === "STORAGE_FILE_SYNC_TARGET_INACTIVE" ||
                activeTarget?.ready !== true ||
                (destinationChanged && copyNowRowStateActionable)
              )
                ? classifyInactiveConnectionReason({
                    connection: connMap.get(m.connectionPublicId),
                    assigned: activeTarget !== undefined,
                    route: "phase_files",
                    recordedDestinationVersion: m.destinationVersion,
                  })
                : null;
              const effectiveCode = specificInactive ?? rawCode;
              const providerKind = entry.provider ?? "sharepoint";
              fileRows.push({
                filePublicId: file.filePublicId,
                fileName: file.displayName,
                phase: inspected.phaseLabel,
                connectionPublicId: m.connectionPublicId,
                connectionName: entry.connectionName ?? null,
                provider: providerKind,
                route: "phase_files",
                role: m.role,
                state: itemState,
                reasonCode: effectiveCode,
                reason: resolveLiveCopyRowReason({
                  state: itemState,
                  route: "phase_files",
                  role: m.role,
                  provider: providerKind,
                  effectiveCode,
                  canRetry: canRetryManaged,
                  canCopyNow: canCopyNowManaged,
                  hasFilesManage,
                  hasFilesReadAll,
                  sourceAvailable: fileSourceAvailable,
                  currentVersion: inspected.currentVersion,
                  liveOwnerUserId: inspected.ownerUserId,
                  visibility: inspected.visibility,
                  managedOwnsPhase: inspected.managedOwnsPhase,
                  targetAssigned: activeTarget !== undefined,
                  connectionReady: activeTarget?.ready === true,
                  targetPathValid: inspected.targetPathValid,
                customerIdNotFolderSafe: inspected.customerIdNotFolderSafe === true,
                  existingTargetMeta,
                  priorAutomationOrigin,
                  hasRunningOrQueuedJob,
                  hasUnreconciledUnknownJob,
                }),
                updatedAt: m.updatedAt,
                attemptPublicId: null,
                canRetry: canRetryManaged,
                canCopyNow: canCopyNowManaged,
              });
            }
            for (const target of inspected.activeTargets) {
              if (seenKeys.has(`${target.connectionPublicId}:${target.role}`)) continue;
              const inactiveCode = target.ready ? null : (target.inactiveCode ?? "STORAGE_CONNECTION_DISABLED");
              const canCopyNowManaged = canQueueManualOrderFileCopy({
                action: "copy_now",
                hasFilesManage,
                hasFilesReadAll,
                sourceAvailable: fileSourceAvailable,
                currentVersion: inspected.currentVersion,
                liveOwnerUserId: inspected.ownerUserId,
                visibility: inspected.visibility,
                existingTargetMeta: { status: "absent" },
                priorAutomationOrigin: false,
                hasBlockingJob: false,
                route: "phase_files",
                role: target.role,
                managedOwnsPhase: inspected.managedOwnsPhase,
                allowedManagedRoles: inspected.allowedRoles,
                targetAssigned: true,
                connectionReady: target.ready,
                targetPathValid: inspected.targetPathValid,
                rowStateActionable: true,
              });
              fileRows.push({
                filePublicId: file.filePublicId,
                fileName: file.displayName,
                phase: inspected.phaseLabel,
                connectionPublicId: target.connectionPublicId,
                connectionName: target.connectionName,
                provider: target.provider,
                route: "phase_files",
                role: target.role,
                state: "not_copied",
                reasonCode: inactiveCode,
                reason: resolveLiveCopyRowReason({
                  state: "not_copied",
                  route: "phase_files",
                  role: target.role,
                  provider: target.provider,
                  effectiveCode: inactiveCode,
                  canRetry: false,
                  canCopyNow: canCopyNowManaged,
                  hasFilesManage,
                  hasFilesReadAll,
                  sourceAvailable: fileSourceAvailable,
                  currentVersion: inspected.currentVersion,
                  liveOwnerUserId: inspected.ownerUserId,
                  visibility: inspected.visibility,
                  managedOwnsPhase: inspected.managedOwnsPhase,
                  targetAssigned: true,
                  connectionReady: target.ready,
                  targetPathValid: inspected.targetPathValid,
                customerIdNotFolderSafe: inspected.customerIdNotFolderSafe === true,
                  existingTargetMeta: { status: "absent" },
                  priorAutomationOrigin: false,
                  hasRunningOrQueuedJob: false,
                  hasUnreconciledUnknownJob: false,
                }),
                updatedAt: file.createdAt,
                attemptPublicId: null,
                canRetry: false,
                canCopyNow: canCopyNowManaged,
              });
            }
            for (const target of inspected.waitingConversionTargets) {
              if (seenKeys.has(`${target.connectionPublicId}:${target.role}`)) continue;
              fileRows.push({
                filePublicId: file.filePublicId,
                fileName: file.displayName,
                phase: inspected.phaseLabel,
                connectionPublicId: target.connectionPublicId,
                connectionName: target.connectionName,
                provider: target.provider,
                route: "phase_files",
                role: target.role,
                state: "waiting_conversion",
                reasonCode: null,
                reason: WAITING_CONVERSION_REASON,
                updatedAt: file.createdAt,
                attemptPublicId: null,
                canRetry: false,
                canCopyNow: false,
              });
            }
            for (const target of inspected.failedConversionTargets) {
              if (seenKeys.has(`${target.connectionPublicId}:${target.role}`)) continue;
              fileRows.push({
                filePublicId: file.filePublicId,
                fileName: file.displayName,
                phase: inspected.phaseLabel,
                connectionPublicId: target.connectionPublicId,
                connectionName: target.connectionName,
                provider: target.provider,
                route: "phase_files",
                role: target.role,
                state: "failed",
                reasonCode: "AUDIO_CONVERSION_FAILED",
                reason: FAILED_CONVERSION_REASON,
                updatedAt: file.createdAt,
                attemptPublicId: null,
                canRetry: false,
                canCopyNow: false,
              });
            }
            if (fileRows.length === 0) {
              // Managed routing owns this phase, and no destination is configured for this file's role (e.g. staff-only when originals is unset);
              // never fall back to Route A (`order_files`).
              fileRows.push({
                filePublicId: file.filePublicId,
                fileName: file.displayName,
                phase: inspected.phaseLabel,
                connectionPublicId: null,
                connectionName: null,
                provider: null,
                route: "unassigned",
                role: null,
                state: "not_copied",
                reasonCode: inspected.customerIdNotFolderSafe ? "STORAGE_CUSTOMER_ID_NOT_FOLDER_SAFE" : null,
                reason: inspected.customerIdNotFolderSafe ? CUSTOMER_ID_NOT_FOLDER_SAFE_REASON : NO_DESTINATION_REASON,
                updatedAt: file.createdAt,
                attemptPublicId: null,
                canRetry: false,
                canCopyNow: false,
              });
            }
          } else if (assigned.length > 0) {
            const routeAPathValid = fileSourceAvailable
              ? (inspected.routeATargetPathValid !== undefined && hooks?.inspectOrderFiles
                ? inspected.routeATargetPathValid
                : (hooks?.isRouteATargetPathValid ? await hooks.isRouteATargetPathValid(file.filePublicId, tx) : true))
              : false;
            for (const conn of assigned) {
              const connReady = isOrderFilesConnReady(conn);
              const pairKey = `${file.filePublicId}:${conn.publicId}`;
              const att = attemptMap.get(pairKey);
              const hist = attemptHistory.get(pairKey);
              const existingCopy = routeACopyMap.get(pairKey);
              const existingTargetMeta: CopyTargetMeta = existingCopy
                ? (hooks?.readRouteACopyTargetMeta ? hooks.readRouteACopyTargetMeta(existingCopy) : readRouteACopyTargetMeta(crypto, existingCopy))
                : { status: "absent" };
              const evaluatedHist = evaluateRouteAAttemptHistory(
                hist,
                existingCopy ?? null,
                existingTargetMeta,
                conn.destinationVersion,
              );
              const hasRunningOrQueuedJob = evaluatedHist.hasRunningOrQueuedJob;
              const hasUnreconciledUnknownJob = evaluatedHist.hasUnreconciledUnknownJob;
              const hasOperatorClearanceForUncertain = evaluatedHist.hasOperatorClearanceForUncertain;
              const hasBlockingJob = evaluatedHist.hasBlockingJob;
              const priorAutomationOrigin = evaluatedHist.priorAutomationOrigin;
              if (att) {
                const itemState: OrderLiveFileSyncItem["state"] =
                  att.state === "verified" || att.state === "written" ? "synced" :
                  att.state === "queued" || att.state === "copying" ? "in_progress" : "failed";
                const recordedDestVersion = existingCopy?.destinationVersion ?? att.destinationVersion;
                const destinationChanged = recordedDestVersion !== null && recordedDestVersion !== conn.destinationVersion;
                const retryRowStateActionable = retryCandidate(att) &&
                  att.copyState === "failed" &&
                  att.copyReasonCode === att.errorCode;
                const retryOk = canQueueManualOrderFileCopy({
                  action: "retry",
                  hasFilesManage,
                  hasFilesReadAll,
                  sourceAvailable: fileSourceAvailable,
                  currentVersion: inspected.currentVersion,
                  liveOwnerUserId: inspected.ownerUserId,
                  visibility: inspected.visibility,
                  existingTargetMeta,
                  priorAutomationOrigin,
                  hasBlockingJob,
                  route: "order_files",
                  role: null,
                  managedOwnsPhase: inspected.managedOwnsPhase,
                  allowedManagedRoles: inspected.allowedRoles,
                  targetAssigned: true,
                  connectionReady: connReady,
                  targetPathValid: routeAPathValid,
                  rowStateActionable: retryRowStateActionable,
                });
                const copyNowRowStateActionable = !retryOk &&
                  (!existingCopy || canStartFreshRouteACopy({
                    state: existingCopy.state,
                    reasonCode: existingCopy.reasonCode,
                    hasRemoteId: existingCopy.remoteIdEnc !== null,
                    hasOperatorClearanceForUncertain,
                  })) &&
                  (att.copyState === null || canStartFreshRouteACopy({
                    state: att.copyState,
                    reasonCode: att.copyReasonCode ?? att.errorCode,
                    hasRemoteId: Boolean(att.copyHasRemoteId),
                    hasOperatorClearanceForUncertain,
                  }));
                const copyNowOk = canQueueManualOrderFileCopy({
                  action: "copy_now",
                  hasFilesManage,
                  hasFilesReadAll,
                  sourceAvailable: fileSourceAvailable,
                  currentVersion: inspected.currentVersion,
                  liveOwnerUserId: inspected.ownerUserId,
                  visibility: inspected.visibility,
                  existingTargetMeta,
                  priorAutomationOrigin,
                  hasBlockingJob,
                  route: "order_files",
                  role: null,
                  managedOwnsPhase: inspected.managedOwnsPhase,
                  allowedManagedRoles: inspected.allowedRoles,
                  targetAssigned: true,
                  connectionReady: connReady,
                  targetPathValid: routeAPathValid,
                  rowStateActionable: copyNowRowStateActionable,
                });
                const specificInactive = itemState === "failed" && (
                  att.errorCode === "STORAGE_ASSIGNMENT_INACTIVE" ||
                  !connReady ||
                  (destinationChanged && copyNowRowStateActionable)
                )
                  ? classifyInactiveConnectionReason({
                      connection: conn,
                      assigned: true,
                      route: "order_files",
                      recordedDestinationVersion: recordedDestVersion,
                    })
                  : null;
                const effectiveCode = specificInactive ?? att.errorCode;
                fileRows.push({
                  filePublicId: file.filePublicId,
                  fileName: file.displayName,
                  phase: phaseLabelOnly(att) ?? inspected.phaseLabel,
                  connectionPublicId: conn.publicId,
                  connectionName: conn.name,
                  provider: conn.kind,
                  route: "order_files",
                  role: null,
                  state: itemState,
                  reasonCode: effectiveCode,
                  reason: resolveLiveCopyRowReason({
                    state: itemState,
                    route: "order_files",
                    role: null,
                    provider: conn.kind,
                    effectiveCode,
                    canRetry: retryOk,
                    canCopyNow: copyNowOk,
                    hasFilesManage,
                    hasFilesReadAll,
                    sourceAvailable: fileSourceAvailable,
                    currentVersion: inspected.currentVersion,
                    liveOwnerUserId: inspected.ownerUserId,
                    visibility: inspected.visibility,
                    managedOwnsPhase: inspected.managedOwnsPhase,
                    targetAssigned: true,
                    connectionReady: connReady,
                    targetPathValid: routeAPathValid,
                    customerIdNotFolderSafe: inspected.customerIdNotFolderSafe === true,
                    existingTargetMeta,
                    priorAutomationOrigin,
                    hasRunningOrQueuedJob,
                    hasUnreconciledUnknownJob,
                  }),
                  updatedAt: att.updatedAt,
                  attemptPublicId: att.publicId,
                  canRetry: retryOk,
                  canCopyNow: copyNowOk,
                });
              } else {
                const inactiveCode = connReady
                  ? null
                  : (classifyInactiveConnectionReason({ connection: conn, assigned: true, route: "order_files" }) ?? "STORAGE_CONNECTION_DISABLED");
                const copyNowRowStateActionable = !existingCopy || canStartFreshRouteACopy({
                  state: existingCopy.state,
                  reasonCode: existingCopy.reasonCode,
                  hasRemoteId: existingCopy.remoteIdEnc !== null,
                  hasOperatorClearanceForUncertain,
                });
                const copyNowOk = canQueueManualOrderFileCopy({
                  action: "copy_now",
                  hasFilesManage,
                  hasFilesReadAll,
                  sourceAvailable: fileSourceAvailable,
                  currentVersion: inspected.currentVersion,
                  liveOwnerUserId: inspected.ownerUserId,
                  visibility: inspected.visibility,
                  existingTargetMeta,
                  priorAutomationOrigin,
                  hasBlockingJob,
                  route: "order_files",
                  role: null,
                  managedOwnsPhase: inspected.managedOwnsPhase,
                  allowedManagedRoles: inspected.allowedRoles,
                  targetAssigned: true,
                  connectionReady: connReady,
                  targetPathValid: routeAPathValid,
                  rowStateActionable: copyNowRowStateActionable,
                });
                fileRows.push({
                  filePublicId: file.filePublicId,
                  fileName: file.displayName,
                  phase: inspected.phaseLabel,
                  connectionPublicId: conn.publicId,
                  connectionName: conn.name,
                  provider: conn.kind,
                  route: "order_files",
                  role: null,
                  state: "not_copied",
                  reasonCode: inactiveCode,
                  reason: resolveLiveCopyRowReason({
                    state: "not_copied",
                    route: "order_files",
                    role: null,
                    provider: conn.kind,
                    effectiveCode: inactiveCode,
                    canRetry: false,
                    canCopyNow: copyNowOk,
                    hasFilesManage,
                    hasFilesReadAll,
                    sourceAvailable: fileSourceAvailable,
                    currentVersion: inspected.currentVersion,
                    liveOwnerUserId: inspected.ownerUserId,
                    visibility: inspected.visibility,
                    managedOwnsPhase: inspected.managedOwnsPhase,
                    targetAssigned: true,
                    connectionReady: connReady,
                    targetPathValid: routeAPathValid,
                    customerIdNotFolderSafe: inspected.customerIdNotFolderSafe === true,
                    existingTargetMeta,
                    priorAutomationOrigin,
                    hasRunningOrQueuedJob,
                    hasUnreconciledUnknownJob,
                  }),
                  updatedAt: file.createdAt,
                  attemptPublicId: null,
                  canRetry: false,
                  canCopyNow: copyNowOk,
                });
              }
              if (file.conversionState === "converting") {
                fileRows.push({
                  filePublicId: file.filePublicId,
                  fileName: `${file.displayName} (converted copy)`,
                  phase: inspected.phaseLabel,
                  connectionPublicId: conn.publicId,
                  connectionName: conn.name,
                  provider: conn.kind,
                  route: "order_files",
                  role: null,
                  state: "waiting_conversion",
                  reasonCode: null,
                  reason: WAITING_CONVERSION_REASON,
                  updatedAt: file.createdAt,
                  attemptPublicId: null,
                  canRetry: false,
                  canCopyNow: false,
                });
              } else if (file.conversionState === "failed") {
                fileRows.push({
                  filePublicId: file.filePublicId,
                  fileName: `${file.displayName} (converted copy)`,
                  phase: inspected.phaseLabel,
                  connectionPublicId: conn.publicId,
                  connectionName: conn.name,
                  provider: conn.kind,
                  route: "order_files",
                  role: null,
                  state: "failed",
                  reasonCode: "AUDIO_CONVERSION_FAILED",
                  reason: FAILED_CONVERSION_REASON,
                  updatedAt: file.createdAt,
                  attemptPublicId: null,
                  canRetry: false,
                  canCopyNow: false,
                });
              }
            }
          } else if (foldersOnly.length > 0) {
            for (const dest of foldersOnly) {
              fileRows.push({
                filePublicId: file.filePublicId,
                fileName: file.displayName,
                phase: inspected.phaseLabel,
                connectionPublicId: dest.publicId,
                connectionName: dest.name,
                provider: dest.provider,
                route: "order_folders",
                role: null,
                state: "not_copied",
                reasonCode: null,
                reason: FOLDERS_ONLY_REASON,
                updatedAt: file.createdAt,
                attemptPublicId: null,
                canRetry: false,
                canCopyNow: false,
              });
            }
          } else {
            const histAtt = latestAttemptByFile.get(file.filePublicId);
            if (histAtt && histAtt.errorCode === "STORAGE_ASSIGNMENT_INACTIVE" && !assignedIds.has(histAtt.connectionPublicId)) {
              fileRows.push({
                filePublicId: file.filePublicId,
                fileName: file.displayName,
                phase: phaseLabelOnly(histAtt) ?? inspected.phaseLabel,
                connectionPublicId: histAtt.connectionPublicId,
                connectionName: histAtt.connectionName ?? null,
                provider: histAtt.provider ?? null,
                route: "order_files",
                role: null,
                state: "failed",
                reasonCode: "STORAGE_CONNECTION_UNASSIGNED",
                reason: storageCopyReason("STORAGE_CONNECTION_UNASSIGNED", histAtt.provider),
                updatedAt: histAtt.updatedAt,
                attemptPublicId: histAtt.publicId,
                canRetry: false,
                canCopyNow: false,
              });
            } else {
              fileRows.push({
                filePublicId: file.filePublicId,
                fileName: file.displayName,
                phase: inspected.phaseLabel,
                connectionPublicId: null,
                connectionName: null,
                provider: null,
                route: "unassigned",
                role: null,
                state: "not_copied",
                reasonCode: null,
                reason: NO_DESTINATION_REASON,
                updatedAt: file.createdAt,
                attemptPublicId: null,
                canRetry: false,
                canCopyNow: false,
              });
            }
          }

          items.push(...fileRows);
          const copyRows = fileRows.filter((r) => r.route === "order_files" || r.route === "phase_files");
          if (copyRows.length > 0 && copyRows.every((r) => r.state === "synced") && fileRows.every((r) => r.state === "synced")) {
            copiedFiles += 1;
          } else if (copyRows.length > 0 && copyRows.every((r) => r.state === "synced" || r.state === "in_progress" || r.state === "waiting_conversion")) {
            inProgressFiles += 1;
          } else {
            attentionFiles += 1;
          }
        }

        const summary: OrderFileSyncSummary = {
          totalFiles: liveFiles.length,
          copiedFiles,
          inProgressFiles,
          attentionFiles,
          foldersOnlyConnections: foldersOnly.length,
        };

        // Increment 18 (R29): files the customer removed while a cloud copy may remain (read-only aside).
        let removedByCustomer: OrderRemovedByCustomerItem[] = [];
        try {
          removedByCustomer = await listRemovedByCustomer(crypto, tx, input.orderPublicId, hasFilesReadAll);
        } catch {
          // Isolated unit-test harnesses without the files schema; the main list is unaffected.
          removedByCustomer = [];
        }

        return {
          // Omitted when empty so existing clients are unaffected.
          ...(removedByCustomer.length ? { removedByCustomer } : {}),
          hasAssignedConnection: assigned.length > 0 || managedConnectionIds.size > 0,
          hasSharePoint: assigned.some(({ kind }) => kind === "sharepoint" || kind === "onedrive") ||
            managedConnectionIds.size > 0 ||
            foldersOnly.length > 0,
          summary,
          items,
        };
      });
    },
    copyNow(principal: SessionPrincipal, input: z.infer<typeof orderCopyNowInput>, requestId?: string) {
      return db.transaction(async (tx) => {
        const { live } = await authorize(principal, input.orderPublicId, tx, ["files.manage"]);
        const hasFilesManage = roleHasCapability(principal.role, "files.manage") && roleHasCapability(live.role, "files.manage");
        const hasFilesReadAll = roleHasCapability(principal.role, "files.read_all") && roleHasCapability(live.role, "files.read_all");
        if (isAutomationOrigin(requestId)) throwCopyQueueFailure("unavailable");
        let source: CopySource | undefined;
        try {
          source = await services.files.getOrderFileCopySource(input.filePublicId, tx);
        } catch {
          throwCopyQueueFailure("unavailable");
        }
        if (!source || source.orderPublicId !== input.orderPublicId) {
          throwCopyQueueFailure("unavailable");
        }
        if (source.visibility === "staff_only" && !hasFilesReadAll) {
          throwCopyQueueFailure("forbidden");
        }
        if (source.visibility !== "customer_visible" && source.visibility !== "staff_only") {
          throwCopyQueueFailure("unavailable");
        }
        if (!source.currentVersion) {
          throwCopyQueueFailure("not_current");
        }
        try {
          // Open to prove the local object exists without rehashing large content under row locks.
          // The worker independently verifies size and SHA-256 before trying any remote write.
          (await storage.get(source.storageKey)).destroy();
        } catch {
          throwCopyQueueFailure("unavailable");
        }
        const staged = await hooks?.stageTargetNow?.({
          source,
          orderPublicId: input.orderPublicId,
          connectionPublicId: input.connectionPublicId,
          route: input.route,
          role: input.role ?? null,
          hasFilesManage,
          hasFilesReadAll,
        }, tx, requestId) ?? { ok: false as const, cause: "destination_changed" as const };
        if (!staged.ok) throwCopyQueueFailure(staged.cause);
        if (staged.replacedCopyPublicId !== null) {
          await audit.record({
            category: "file",
            eventName: "order.file.copy.intent_replaced",
            action: "replace",
            outcome: "completed",
            actor: { role: principal.role, userId: principal.userId },
            orderPublicId: input.orderPublicId,
            resource: { type: "file", publicId: source.filePublicId },
            jobId: staged.jobId,
            correlationId: requestId,
            attributes: {
              replaced_copy_public_id: staged.replacedCopyPublicId,
              new_copy_public_id: staged.newCopyPublicId,
              replaced_job_public_id: staged.replacedJobPublicId ?? "none",
              new_job_public_id: staged.jobId,
              connection_public_id: input.connectionPublicId,
              destination_version: staged.destinationVersion,
              previous_destination_version: staged.replacedDestinationVersion,
              route: input.route,
              role: input.role ?? "none",
            },
          }, tx);
        }
        await audit.record({
          category: "file", eventName: "order.file.copy.retry_queued", action: "retry", outcome: "completed",
          actor: { role: principal.role, userId: principal.userId }, orderPublicId: input.orderPublicId,
          resource: { type: "file", publicId: source.filePublicId }, jobId: staged.jobId, correlationId: requestId,
          attributes: {
            new_copy_public_id: staged.newCopyPublicId,
            replaced_copy_public_id: staged.replacedCopyPublicId ?? "none",
            replaced_job_public_id: staged.replacedJobPublicId ?? "none",
            connection_public_id: input.connectionPublicId,
            destination_version: staged.destinationVersion,
            previous_destination_version: staged.replacedDestinationVersion,
            route: input.route,
            role: input.role ?? "none",
          },
        }, tx);
        return { queued: true };
      }, { isolationLevel: "read committed" });
    },
    retryOrderFile(principal: SessionPrincipal, input: z.infer<typeof orderCopyRetry>, requestId?: string) {
      return db.transaction(async (tx) => {
        const { live } = await authorize(principal, input.orderPublicId, tx, ["files.manage"]);
        const hasFilesManage = roleHasCapability(principal.role, "files.manage") && roleHasCapability(live.role, "files.manage");
        const hasFilesReadAll = roleHasCapability(principal.role, "files.read_all") && roleHasCapability(live.role, "files.read_all");
        const scope = and(latest(tx, input.orderPublicId), eq(attempt.publicId, input.publicId));
        const [failed] = await rows(tx).where(scope).limit(1);
        if (!failed) throwCopyQueueFailure("unavailable");
        if (failed.jobState === "queued" || failed.jobState === "running" || failed.state === "queued" || failed.state === "copying") {
          throwCopyQueueFailure("in_progress");
        }
        if (!retryCandidate(failed)) {
          if (failed.destinationVersion !== failed.activeDestinationVersion) {
            throwCopyQueueFailure("destination_changed");
          }
          throwCopyQueueFailure("unavailable");
        }
        // Keep the original job lock ahead of the file and copy locks.
        if (!await services.jobAdmin.canReplaceFailedOutboxJob(failed.jobPublicId, ORDER_FILE_COPY_JOB, tx)) {
          throwCopyQueueFailure("in_progress");
        }
        let source: CopySource | undefined;
        try {
          source = await services.files.getOrderFileCopySource(failed.filePublicId, tx);
        } catch {
          throwCopyQueueFailure("unavailable");
        }
        if (!source || source.orderPublicId !== input.orderPublicId) {
          throwCopyQueueFailure("unavailable");
        }
        if (source.visibility === "staff_only" && !hasFilesReadAll) {
          throwCopyQueueFailure("forbidden");
        }
        if (source.visibility !== "customer_visible" && source.visibility !== "staff_only") {
          throwCopyQueueFailure("unavailable");
        }
        if (!source.currentVersion) {
          throwCopyQueueFailure("not_current");
        }
        try {
          // Open to prove the local object exists without rehashing large content under the job/order locks.
          // The worker independently verifies size and SHA-256 before trying any remote write.
          (await storage.get(source.storageKey)).destroy();
        } catch {
          throwCopyQueueFailure("unavailable");
        }
        const [copy] = await tx.select().from(storageFileCopies).where(and(eq(storageFileCopies.filePublicId, source.filePublicId),
          eq(storageFileCopies.connectionPublicId, failed.connectionPublicId))).limit(1).for("update");
        const [current] = await rows(tx).where(scope).limit(1);
        if (!copy || copy.state !== "failed" || copy.reasonCode !== failed.errorCode || !current) {
          throwCopyQueueFailure("in_progress");
        }
        const histMap = await readAttemptHistory([source.filePublicId], tx);
        const hist = histMap.get(`${source.filePublicId}:${failed.connectionPublicId}`);
        const existingTargetMeta: CopyTargetMeta = hooks?.readRouteACopyTargetMeta
          ? hooks.readRouteACopyTargetMeta(copy)
          : readRouteACopyTargetMeta(crypto, copy);
        const evaluatedHist = evaluateRouteAAttemptHistory(
          hist,
          copy,
          existingTargetMeta,
          failed.activeDestinationVersion,
        );
        if (evaluatedHist.hasRunningOrQueuedJob) {
          throwCopyQueueFailure("in_progress");
        }
        if (evaluatedHist.hasUnreconciledUnknownJob) {
          throwCopyQueueFailure("unknown_job");
        }
        if (existingTargetMeta.status === "absent" || existingTargetMeta.status === "unsealed") {
          throwCopyQueueFailure("unsealed");
        }
        if (existingTargetMeta.status === "corrupt") {
          throwCopyQueueFailure("destination_changed");
        }
        if (existingTargetMeta.ownerUserId !== source.ownerUserId || existingTargetMeta.visibility !== source.visibility) {
          throwCopyQueueFailure("visibility_changed");
        }
        const priorAutomationOrigin = isAutomationOrigin(failed.correlationId) || evaluatedHist.priorAutomationOrigin;
        if (priorAutomationOrigin && source.visibility === "staff_only") {
          throwCopyQueueFailure("visibility_changed");
        }
        const managedOwnsPhase = hooks?.isPhaseManaged
          ? await hooks.isPhaseManaged(source.filePublicId, input.orderPublicId, tx)
          : false;
        let connRow: ConnectionRow | undefined;
        try {
          await assertDestination(copy.connectionPublicId, tx, copy.destinationVersion);
          [connRow] = await tx.select().from(storageConnections)
            .where(eq(storageConnections.publicId, copy.connectionPublicId)).limit(1);
        } catch {
          const [latestConn] = await tx.select().from(storageConnections)
            .where(eq(storageConnections.publicId, copy.connectionPublicId)).limit(1);
          if (latestConn && !isStorageConnectionAuthenticated(latestConn)) {
            throwCopyQueueFailure(
              latestConn.kind === "sharepoint" || latestConn.kind === "onedrive" ? "not_connected_m365" : "not_connected",
            );
          }
          if (latestConn && !latestConn.enabled) {
            throwCopyQueueFailure("disabled");
          }
          throwCopyQueueFailure("destination_changed");
        }
        if (connRow && !isStorageConnectionAuthenticated(connRow)) {
          throwCopyQueueFailure(
            connRow.kind === "sharepoint" || connRow.kind === "onedrive" ? "not_connected_m365" : "not_connected",
          );
        }
        const verifyStatus = hooks?.verifyRouteATarget
          ? await hooks.verifyRouteATarget(copy, source, tx)
          : "ok";
        if (verifyStatus === "unsealed") {
          throwCopyQueueFailure("unsealed");
        }
        if (verifyStatus === "visibility_changed") {
          throwCopyQueueFailure("visibility_changed");
        }
        if (verifyStatus === "invalid_path") {
          throwCopyQueueFailure("destination_changed");
        }
        if (!canQueueManualOrderFileCopy({
          action: "retry",
          hasFilesManage,
          hasFilesReadAll,
          sourceAvailable: true,
          currentVersion: source.currentVersion,
          liveOwnerUserId: source.ownerUserId,
          visibility: source.visibility,
          existingTargetMeta,
          priorAutomationOrigin,
          hasBlockingJob: evaluatedHist.hasBlockingJob,
          route: "order_files",
          role: null,
          managedOwnsPhase,
          allowedManagedRoles: [],
          targetAssigned: true,
          connectionReady: true,
          targetPathValid: verifyStatus === "ok",
          rowStateActionable: true,
        })) {
          throwCopyQueueFailure("destination_changed");
        }
        const correlationId = isAutomationOrigin(failed.correlationId)
          ? (failed.correlationId ?? undefined)
          : requestId;
        const result = await jobs.enqueue(ORDER_FILE_COPY_JOB, { copyPublicId: copy.publicId }, {
          idempotencyKey: `manual-copy:${failed.publicId}`, maxAttempts: ORDER_FILE_COPY_MAX_ATTEMPTS, correlationId,
        }, tx);
        await tx.update(storageFileCopies).set({ state: "queued", attempts: 0, reasonCode: null, finishedAt: null, updatedAt: clock.now() })
          .where(eq(storageFileCopies.id, copy.id));
        await recordCopyAttempt(deps, { phase: "queued", kind: "order_file", sourcePublicId: copy.filePublicId,
          connectionPublicId: copy.connectionPublicId, jobPublicId: result.jobId, orderPublicId: input.orderPublicId, attempt: 1, correlationId }, tx);
        await audit.record({ category: "file", eventName: "order.file.copy.retry_queued", action: "retry", outcome: "completed",
          actor: { role: principal.role, userId: principal.userId }, orderPublicId: input.orderPublicId,
          resource: { type: "file", publicId: copy.filePublicId }, jobId: result.jobId, correlationId,
          ...(requestId && correlationId !== requestId ? { parentCorrelationId: requestId } : {}),
        }, tx);
        return { queued: true };
      }, { isolationLevel: "read committed" });
    },
  };
}
export type OrderCopiesService = ReturnType<typeof createOrderCopies>;
