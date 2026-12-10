import type { Readable } from "node:stream";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { isResolvedOrderFileFolder, safeOrderFileFolderValue } from "../../../shared/orderFileFolder.js";
import { folderKindOf, resolveRouteAFileCopyPath } from "../../../shared/orderFolderPlan.js";
import type { ModuleDeps } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { ClaimedJob, JobResult, Tx } from "../../core/types.js";
import { AUTOMATION_ORIGIN_PREFIX, isAutomationOrigin } from "../audit/tap.js";
import { jobRuns } from "../jobs/schema.js";
import type { StorageModule } from "./contracts.js";
import { copyAttemptPrivateAad, recordCopyAttempt } from "./copyLogWriter.js";
import { storageCopyAttempts, storageFileCopies } from "./schema.js";
import { copySegment, storagePublicId } from "./validation.js";

export const ORDER_FILE_COPY_JOB = "storage.copy_order_file";
export const ORDER_FILE_COPY_MAX_ATTEMPTS = 6;
const payload = z.strictObject({ copyPublicId: storagePublicId, uploadOrigin: z.literal(true).optional() });
const encryptedTarget = z.strictObject({
  path: z.array(copySegment).min(1).max(8),
  name: copySegment,
  ownerUserId: z.number().int().positive(),
  phase: z.string().max(160).nullable().optional(),
  visibility: z.enum(["customer_visible", "staff_only"]).optional(),
  generationFloorAttemptId: z.number().int().nonnegative().optional(),
});
const pendingTarget = z.strictObject({
  pendingTarget: z.literal(true),
  ownerUserId: z.number().int().positive(),
  visibility: z.enum(["customer_visible", "staff_only"]),
});
const storedTarget = z.union([encryptedTarget, pendingTarget]);
const targetAad = (id: string) => `storage_file_copies.target_enc:${id}`;
const remoteAad = (id: string) => `storage_file_copies.remote_id_enc:${id}`;
export const COPY_OWNED = "STORAGE_COPY_PORTAL_CREATED";
export const COPY_EXTERNAL = "STORAGE_COPY_EXTERNAL_REUSED";
export const COPY_TRASHED = "STORAGE_COPY_ORDER_TRASHED";
export const COPY_UNSEALED_SKIPPED = "STORAGE_COPY_UNSEALED_SKIPPED";
const localCopyStopped = new Set(["STORAGE_ASSIGNMENT_INACTIVE", "STORAGE_COPY_SOURCE_INACTIVE", COPY_UNSEALED_SKIPPED]);
const retryable = new Set(["STORAGE_PROVIDER_RETRY", "STORAGE_LOCAL_READ_FAILED"]);
const safeFailure = new Set([...retryable, ...localCopyStopped, "STORAGE_INTEGRITY_MISMATCH",
  "STORAGE_LOCAL_INTEGRITY_MISMATCH", "STORAGE_EGRESS_DENIED", "STORAGE_PROVIDER_DENIED", "STORAGE_PROVIDER_LIMIT",
  "STORAGE_COPY_UNCERTAIN", "STORAGE_FOLDER_INVALID", "AUDIT_WRITE_FAILED"]);
export const safeManualCopyRetry = new Set([...retryable, "STORAGE_LOCAL_INTEGRITY_MISMATCH", "STORAGE_EGRESS_DENIED",
  "STORAGE_FOLDER_INVALID", "STORAGE_PROVIDER_LIMIT"]);

export type SpecificInactiveConnectionCode =
  | "STORAGE_CONNECTION_UNASSIGNED"
  | "STORAGE_CONNECTION_NOT_CONNECTED"
  | "STORAGE_CONNECTION_DISABLED"
  | "STORAGE_DESTINATION_CHANGED";

export function isStorageConnectionAuthenticated(row: {
  kind: string;
  credentialsEnc: string | null;
  oauthConnected: boolean;
  config?: Record<string, unknown> | null;
}): boolean {
  if (!row.credentialsEnc) return false;
  if ((row.kind === "dropbox" || row.kind === "google_drive") && row.config && "clientId" in row.config) {
    return row.oauthConnected;
  }
  if ((row.kind === "sharepoint" || row.kind === "onedrive") && row.config) {
    const cfg = row.config;
    if (!cfg.tenantId || !cfg.clientId || !cfg.driveId) return false;
    if (row.kind === "sharepoint" && !cfg.siteId) return false;
  }
  return true;
}

export function classifyInactiveConnectionReason(input: {
  connection: {
    kind: string;
    enabled: boolean;
    credentialsEnc: string | null;
    oauthConnected: boolean;
    destinationVersion: number;
    config?: Record<string, unknown> | null;
    fileSyncMode?: string | null;
    fileSyncWriteTestVersion?: number | null;
  } | null | undefined;
  assigned: boolean;
  route: "order_files" | "phase_files";
  recordedDestinationVersion?: number | null;
}): SpecificInactiveConnectionCode | null {
  const { connection, assigned, route, recordedDestinationVersion } = input;
  if (!connection || !assigned) return "STORAGE_CONNECTION_UNASSIGNED";
  if (!isStorageConnectionAuthenticated(connection)) return "STORAGE_CONNECTION_NOT_CONNECTED";
  if (!connection.enabled) return "STORAGE_CONNECTION_DISABLED";
  if (
    recordedDestinationVersion !== undefined &&
    recordedDestinationVersion !== null &&
    connection.destinationVersion !== recordedDestinationVersion
  ) {
    return "STORAGE_DESTINATION_CHANGED";
  }
  if (route === "phase_files" && (
    connection.fileSyncMode !== "phase_files" ||
    connection.fileSyncWriteTestVersion !== connection.destinationVersion
  )) {
    return "STORAGE_DESTINATION_CHANGED";
  }
  return null;
}

export type CopyTargetMeta =
  | { status: "absent" }
  | { status: "corrupt" }
  | { status: "unsealed"; ownerUserId?: number }
  | {
      status: "sealed";
      ownerUserId: number;
      visibility: "customer_visible" | "staff_only";
      invalidPath?: boolean;
      automationOrigin?: boolean;
      generationFloorAttemptId?: number;
    };

export function readRouteACopyTargetMeta(
  crypto: ModuleDeps["crypto"],
  copy: {
    publicId: string;
    targetEnc: string | null;
  },
): CopyTargetMeta {
  if (!copy.targetEnc) {
    return { status: "unsealed" };
  }
  try {
    const parsed = storedTarget.parse(JSON.parse(crypto.decrypt(copy.targetEnc, targetAad(copy.publicId))));
    if ("pendingTarget" in parsed) {
      return { status: "sealed", ownerUserId: parsed.ownerUserId, visibility: parsed.visibility };
    }
    if (!parsed.visibility) {
      return { status: "unsealed", ownerUserId: parsed.ownerUserId };
    }
    const pathValid = isResolvedOrderFileFolder(parsed.path) && isResolvedOrderFileFolder([parsed.name]);
    return {
      status: "sealed",
      ownerUserId: parsed.ownerUserId,
      visibility: parsed.visibility,
      invalidPath: !pathValid,
      ...(parsed.generationFloorAttemptId !== undefined
        ? { generationFloorAttemptId: parsed.generationFloorAttemptId }
        : {}),
    };
  } catch {
    return { status: "corrupt" };
  }
}

export const DEFINITIVELY_UNWRITTEN_ROUTE_A_CODES = new Set([
  "STORAGE_COPY_SOURCE_INACTIVE",
  "STORAGE_ASSIGNMENT_INACTIVE",
  "STORAGE_LOCAL_READ_FAILED",
  "STORAGE_LOCAL_INTEGRITY_MISMATCH",
  "STORAGE_FOLDER_INVALID",
  "STORAGE_EGRESS_DENIED",
  "STORAGE_PROVIDER_DENIED",
  "STORAGE_PROVIDER_LIMIT",
  "STORAGE_PROVIDER_RETRY",
  COPY_TRASHED,
  COPY_UNSEALED_SKIPPED,
]);

/**
 * True when a terminal Route A row has no recorded remote item (`hasRemoteId === false`) and either:
 * - stopped at a pre-write stage (`DEFINITIVELY_UNWRITTEN_ROUTE_A_CODES` or null), or
 * - ended `STORAGE_COPY_UNCERTAIN` and has administrator clearance (`jobs.admin.acknowledgeUnknown`
 *   or an exact destination-generation advance). That clearance is an administrator attestation of
 *   accepted uncertainty, not proof that no remote file was written.
 */
export function canStartFreshRouteACopy(input: {
  state: string | null | undefined;
  hasRemoteId: boolean;
  reasonCode: string | null | undefined;
  hasOperatorClearanceForUncertain: boolean;
}): boolean {
  if (input.hasRemoteId) return false;
  if (input.state !== "failed" && input.state !== "skipped") return false;
  if (input.reasonCode === "STORAGE_COPY_UNCERTAIN") {
    return input.hasOperatorClearanceForUncertain;
  }
  if (input.reasonCode === "STORAGE_INTEGRITY_MISMATCH" || input.reasonCode === "AUDIT_WRITE_FAILED") {
    return false;
  }
  return input.reasonCode === null || input.reasonCode === undefined || DEFINITIVELY_UNWRITTEN_ROUTE_A_CODES.has(input.reasonCode);
}

export interface ManualOrderFileCopyEligibility {
  action: "copy_now" | "retry";
  hasFilesManage: boolean;
  hasFilesReadAll: boolean;
  sourceAvailable: boolean;
  currentVersion: boolean;
  liveOwnerUserId: number | null;
  visibility: "customer_visible" | "staff_only" | null;
  route: "order_files" | "phase_files";
  role: "originals" | "conversionStaging" | "intakeDelivery" | null;
  managedOwnsPhase: boolean;
  allowedManagedRoles: readonly ("originals" | "conversionStaging" | "intakeDelivery")[];
  targetAssigned: boolean;
  connectionReady: boolean;
  targetPathValid: boolean;
  existingTargetMeta: CopyTargetMeta;
  priorAutomationOrigin: boolean;
  hasBlockingJob: boolean;
  rowStateActionable: boolean;
}

/**
 * Shared source + route + destination + sealed-intent eligibility predicate used identically
 * by `copies.liveFiles` and `copies.copyNow` / `copies.retryOrderFile` so no row is marked
 * actionable if admission will refuse it.
 */
export function canQueueManualOrderFileCopy(input: ManualOrderFileCopyEligibility): boolean {
  if (!input.hasFilesManage) return false;
  if (!input.sourceAvailable || !input.currentVersion || !input.visibility) return false;
  if (input.liveOwnerUserId === null || input.liveOwnerUserId <= 0) return false;
  if (!input.targetAssigned || !input.connectionReady || !input.targetPathValid) return false;
  if (input.hasBlockingJob || !input.rowStateActionable) return false;
  if (input.priorAutomationOrigin && input.visibility === "staff_only") return false;
  if (input.action === "retry") {
    if (input.existingTargetMeta.status !== "sealed") return false;
    if (input.existingTargetMeta.invalidPath) return false;
    if (input.existingTargetMeta.automationOrigin && input.visibility === "staff_only") return false;
    if (
      input.existingTargetMeta.ownerUserId !== input.liveOwnerUserId ||
      input.existingTargetMeta.visibility !== input.visibility
    ) {
      return false;
    }
  } else if (input.existingTargetMeta.status !== "absent") {
    if (input.existingTargetMeta.status === "corrupt") return false;
    if (input.existingTargetMeta.status === "unsealed") {
      if (input.visibility !== "customer_visible") return false;
      if (
        input.existingTargetMeta.ownerUserId !== undefined &&
        input.existingTargetMeta.ownerUserId !== input.liveOwnerUserId
      ) {
        return false;
      }
    } else {
      if (input.existingTargetMeta.automationOrigin && input.visibility === "staff_only") return false;
      if (
        input.existingTargetMeta.ownerUserId !== input.liveOwnerUserId ||
        input.existingTargetMeta.visibility !== input.visibility
      ) {
        return false;
      }
    }
  }
  if (input.visibility === "staff_only") {
    if (!input.hasFilesReadAll) return false;
    if (input.managedOwnsPhase) {
      return input.route === "phase_files" && input.role === "originals" && input.allowedManagedRoles.includes("originals");
    }
    return input.route === "order_files" && input.role === null;
  }
  if (input.managedOwnsPhase) {
    return input.route === "phase_files" && input.role !== null && input.allowedManagedRoles.includes(input.role);
  }
  return input.route === "order_files" && input.role === null;
}

export function storageCopyReason(reasonCode: string | null | undefined, provider?: string | null): string | null {
  if (!reasonCode) return null;
  const microsoft = provider === "sharepoint" || provider === "onedrive";
  switch (reasonCode) {
    case "STORAGE_EGRESS_DENIED":
    case "STORAGE_FILE_SYNC_EGRESS_DENIED":
      return microsoft || reasonCode === "STORAGE_FILE_SYNC_EGRESS_DENIED"
        ? "Files can't be copied to Microsoft 365 because Microsoft 365 file uploads are switched off. An administrator can turn them on in Integrations → Outbound connections. Folders can still be created."
        : "Files can't be copied because uploads to this storage are switched off in Integrations → Outbound connections.";
    case "STORAGE_CONNECTION_NOT_CONNECTED":
      return microsoft
        ? "This storage location is not connected to Microsoft 365. Connect it under Storage connections, then reload this page to copy the file."
        : "This storage location is not connected. Connect it under Storage connections, then reload this page to copy the file.";
    case "STORAGE_CONNECTION_DISABLED":
      return "This storage location is turned off. Turn it on under Storage connections, then reload this page to copy the file.";
    case "STORAGE_CONNECTION_UNASSIGNED":
      return "This storage location is no longer assigned to order files. An administrator can assign one under Storage connections.";
    case "STORAGE_DESTINATION_CHANGED":
      return "This storage location was changed after the file was uploaded. Reload this page or upload the file again if needed.";
    case "STORAGE_ASSIGNMENT_INACTIVE":
      return "The storage location was removed, turned off or changed before this file was copied.";
    case "STORAGE_COPY_SOURCE_INACTIVE":
      return "This file was replaced or deleted, so it is no longer copied.";
    case COPY_UNSEALED_SKIPPED:
      return "This earlier queued copy had no recorded visibility and was skipped.";
    case "STORAGE_PROVIDER_RETRY":
      return "The storage service was busy or unavailable. Try again in a few minutes.";
    case "STORAGE_LOCAL_READ_FAILED":
      return "ReadyPackets couldn't read this file. Try again; if it keeps failing, contact support.";
    case "STORAGE_LOCAL_INTEGRITY_MISMATCH":
      return "This file failed a safety check before copying. Try again; if it keeps failing, upload the file again.";
    case "STORAGE_INTEGRITY_MISMATCH":
    case "STORAGE_FILE_SYNC_INTEGRITY_MISMATCH":
      return "The storage service didn't confirm that the whole file arrived. Try again.";
    case "STORAGE_PROVIDER_DENIED":
      return "The storage service refused the file. An administrator should check the storage connection's permissions, or whether a file with the same name already exists.";
    case "STORAGE_PROVIDER_LIMIT":
    case "STORAGE_FILE_SYNC_TOO_LARGE":
      return "This file is larger than the storage service allows.";
    case "STORAGE_COPY_UNCERTAIN":
      return "The copy was interrupted, so we can't tell if it finished. Check the storage folder before you try again.";
    case "STORAGE_FOLDER_INVALID":
    case "STORAGE_FILE_SYNC_FOLDER_INVALID":
    case "STORAGE_FILE_SYNC_PATH_TOO_LONG":
    case "STORAGE_FILE_SYNC_INVALID_INPUT":
      return "The folder or file name isn't valid for this storage (it may be too long or contain characters that aren't allowed).";
    case "AUDIT_WRITE_FAILED":
      return "The copy stopped because ReadyPackets couldn't record it in the activity log. Try again.";
    case "STORAGE_FILE_SYNC_REMOTE_PRESENT":
      return "A different file with the same name is already in SharePoint. ReadyPackets left it unchanged.";
    case "STORAGE_FILE_SYNC_REMOTE_UNCONFIRMED":
      return "SharePoint didn't confirm whether a file with this name already exists. Check the SharePoint folder before you copy again.";
    case "STORAGE_FILE_SYNC_UNCERTAIN":
    case "STORAGE_FILE_SYNC_OUTCOME_UNKNOWN":
      return "The copy was interrupted before SharePoint confirmed it. Copying again checks SharePoint first, so nothing is overwritten.";
    case "STORAGE_FILE_SYNC_TARGET_INACTIVE":
      return "The SharePoint location was turned off or changed before the copy finished.";
    case "STORAGE_FILE_SYNC_AUTH_FAILED":
    case "STORAGE_FILE_SYNC_NOT_CONFIGURED":
      return "ReadyPackets couldn't sign in to SharePoint. An administrator should reconnect or test the storage connection.";
    case "STORAGE_FILE_SYNC_DESTINATION_NOT_FOUND":
      return "The SharePoint site, library or folder set for this connection couldn't be found.";
    case "STORAGE_FILE_SYNC_DESTINATION_DENIED":
      return "SharePoint didn't allow ReadyPackets to save files in this library or folder.";
    case "STORAGE_FILE_SYNC_DESTINATION_CONFLICT":
      return "SharePoint reported a conflict with a file or folder at this location.";
    case "STORAGE_FILE_SYNC_RATE_LIMITED":
      return "Microsoft 365 is limiting uploads right now. Try again in a few minutes.";
    case "STORAGE_FILE_SYNC_PROVIDER_UNAVAILABLE":
      return "Microsoft 365 was temporarily unavailable. Try again in a few minutes.";
    case "STORAGE_FILE_SYNC_INVALID_JOB":
      return "The copy request was not valid. Try again; if it keeps failing, contact support.";
    default:
      return "The storage service couldn't complete the copy.";
  }
}

type CopyRow = typeof storageFileCopies.$inferSelect;
type Destination = { publicId: string; destinationVersion: number };
type Job = ClaimedJob<z.infer<typeof payload>>;

export interface StagedCopyIntentAuditLink {
  jobId: string;
  newCopyPublicId: string;
  destinationVersion: number;
  replacedCopyPublicId: string | null;
  replacedJobPublicId: string | null;
  replacedDestinationVersion: number | null;
}

export type StageTargetNowResult =
  | ({ ok: true } & StagedCopyIntentAuditLink)
  | {
      ok: false;
      cause:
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

type File = Awaited<ReturnType<ModuleDeps["services"]["files"]["getOrderFileCopySource"]>>;
export function registerFileCopies(
  deps: ModuleDeps,
  service: StorageModule,
  /** Increment 18 (R17): the frozen root (format 3) or the live customer ID layout; null ⇒ no path (R26, erased). */
  readRoot: (file: File, tx: Tx, frozen: boolean) => Promise<{ customer: string; order: string } | null>,
  isPhaseManagedByFileSync?: (file: File, tx: Tx) => Promise<boolean>,
  /** R31: when the order's root was switched to customer-ID folders (root row locked), else null. */
  rootSwitchedAt?: (orderPublicId: string, tx: Tx) => Promise<Date | null>,
) {
  const { audit, clock, crypto, db, jobs, storage } = deps;
  const currentTx = <T>(run: (tx: Tx) => Promise<T>) => db.transaction(run, { isolationLevel: "read committed" });

  async function resolveRouteATarget(source: File, tx: Tx): Promise<z.infer<typeof encryptedTarget> | null> {
    const kind = folderKindOf(source.contentType);
    const routing = await deps.services.orders.getOrderFileFolderRouting?.({
      orderPublicId: source.orderPublicId, statusKey: source.statusKey ?? "", slotKey: source.slotKey, stageKey: source.stageKey, kind,
    }, tx) ?? null;
    const phase = routing?.phaseLabel?.slice(0, 160) ?? null;
    const root = await readRoot(source, tx, routing?.source.format === 3);
    if (!root) return null;
    const path = resolveRouteAFileCopyPath(routing?.source ?? null, {
      stageKey: source.stageKey,
      statusKey: source.statusKey,
      slotTemplate: routing?.slotTemplate,
      workflowTemplate: routing?.workflowTemplate,
      kind,
    }, {
      customer_ref: source.customerReference, order_ref: source.orderReference, order_name: source.orderName,
      slot: source.slotKey ?? "unslotted",
      yyyy: String(source.createdAt.getUTCFullYear()).padStart(4, "0"),
      mm: String(source.createdAt.getUTCMonth() + 1).padStart(2, "0"),
      customer_folder: root.customer, order_number: root.order,
    });
    if (!path) return null;
    const extension = /^[a-z0-9]{1,12}$/u.test(source.extension) ? source.extension : "bin";
    const basename = safeOrderFileFolderValue(source.displayName.replace(/\.[^.]*$/u, ""), 108);
    const name = `${basename} - ${source.filePublicId}.${extension}`;
    if (!isResolvedOrderFileFolder(path) || !isResolvedOrderFileFolder([name])) return null;
    const capturedVisibility: "customer_visible" | "staff_only" | undefined =
      source.visibility === "customer_visible" || source.visibility === "staff_only" ? source.visibility : undefined;
    return {
      path,
      name,
      ownerUserId: source.ownerUserId,
      phase,
      ...(capturedVisibility ? { visibility: capturedVisibility } : {}),
    };
  }

  function auditCopy(job: Job, row: CopyRow, outcome: "attempted" | "completed" | "failed" | "refused" | "unknown",
    orderPublicId: string | undefined, reasonCode: string | undefined, tx: Tx) {
    return audit.record({
      category: "file", eventName: `order.file.copy.${outcome}`, action: "copy", outcome, reasonCode, orderPublicId,
      actor: { role: "system" }, jobId: job.jobId, correlationId: job.correlationId,
      resource: { type: "file", publicId: row.filePublicId },
    }, tx);
  }

  async function activeAttemptForCopy(tx: Tx, filePublicId: string, connectionPublicId: string) {
    const [latest] = await tx.select({
      jobPublicId: storageCopyAttempts.jobPublicId,
      orderPublicId: storageCopyAttempts.orderPublicId,
    }).from(storageCopyAttempts)
      .where(and(
        eq(storageCopyAttempts.kind, "order_file"),
        eq(storageCopyAttempts.sourcePublicId, filePublicId),
        eq(storageCopyAttempts.connectionPublicId, connectionPublicId),
      ))
      .orderBy(desc(storageCopyAttempts.id))
      .limit(1);
    return latest ?? null;
  }

  jobs.register(ORDER_FILE_COPY_JOB, async (job: Job): Promise<JobResult> => {
    const parsed = payload.safeParse(job.payload);
    if (!parsed.success) return { outcome: "failed", reasonCode: "STORAGE_COPY_INVALID_JOB", retryable: false };
    const [initial] = await db.select().from(storageFileCopies)
      .where(eq(storageFileCopies.publicId, parsed.data.copyPublicId)).limit(1);
    if (!initial || initial.state === "copied" || initial.state === "skipped") return { outcome: "completed" };
    let row = initial;
    const attempt = {
      kind: "order_file" as const, sourcePublicId: row.filePublicId, connectionPublicId: row.connectionPublicId,
      jobPublicId: job.jobId, attempt: job.attempt, correlationId: job.correlationId,
    };
    // Structural default: every staff/backfill/replacement job requires a current version and upload-equivalent visibility/routing;
    // only the original upload-time automatic job (`uploadOrigin: true` without automation correlation) is exempt from currentVersion.
    const exemptUploadJob = parsed.data.uploadOrigin === true && !isAutomationOrigin(job.correlationId);
    const automationJob = isAutomationOrigin(job.correlationId);
    let unsealedUpgradeJob = !initial.targetEnc;
    const sourceInactive = () => new DomainError("NOT_FOUND", "STORAGE_COPY_SOURCE_INACTIVE", "The local copy source is not available.");
    const unsealedSkipped = () => new DomainError("NOT_FOUND", COPY_UNSEALED_SKIPPED, "The unsealed copy could not run automatically.");
    async function assertSourceEligible(
      source: File,
      capturedVisibility: "customer_visible" | "staff_only" | undefined,
      tx: Tx,
    ) {
      if (!capturedVisibility) {
        // Pre-upgrade queued jobs have no recorded visibility: treat as non-upload-origin with the live gate ON.
        // Proceed only when the source is the current version AND currently customer_visible; otherwise skip with
        // COPY_UNSEALED_SKIPPED so staff can start a fresh sealed intent via Copy now.
        if (!source.currentVersion || source.visibility !== "customer_visible") {
          throw unsealedSkipped();
        }
        if (isPhaseManagedByFileSync && await isPhaseManagedByFileSync(source, tx)) {
          throw unsealedSkipped();
        }
        return;
      }
      if (source.visibility !== capturedVisibility) throw sourceInactive();
      if (exemptUploadJob) return;
      if (!source.currentVersion) throw sourceInactive();
      if (automationJob && source.visibility !== "customer_visible") throw sourceInactive();
      if (source.visibility !== "customer_visible" && source.visibility !== "staff_only") throw sourceInactive();
      if (source.visibility === "staff_only" && isPhaseManagedByFileSync && await isPhaseManagedByFileSync(source, tx)) {
        throw sourceInactive();
      }
    }
    let orderPublicId: string | undefined;
    let body: Readable | undefined;
    try {
      const prepared = await currentTx(async (tx) => {
        await job.assertStillOwned(tx);
        // Canonical lock order (`job -> order/owner/file -> copy`) matches Copy now and trashCopies.
        const source = await deps.services.files.getOrderFileCopySource(initial.filePublicId, tx);
        const [locked] = await tx.select().from(storageFileCopies)
          .where(eq(storageFileCopies.publicId, parsed.data.copyPublicId)).limit(1).for("update");
        if (!locked || locked.filePublicId !== initial.filePublicId || (locked.state !== "queued" && locked.state !== "copying")) {
          return null;
        }
        const bound = await activeAttemptForCopy(tx, locked.filePublicId, locked.connectionPublicId);
        if (!bound || bound.jobPublicId !== job.jobId) {
          return null;
        }
        row = locked;
        orderPublicId = bound.orderPublicId ?? undefined;
        if (orderPublicId && orderPublicId !== source.orderPublicId) throw sourceInactive();
        orderPublicId = source.orderPublicId;
        let parsedStored: z.infer<typeof storedTarget> | null = null;
        if (row.targetEnc) {
          try {
            parsedStored = storedTarget.parse(JSON.parse(crypto.decrypt(row.targetEnc, targetAad(row.publicId))));
          } catch {
            throw new DomainError("VALIDATION", "STORAGE_FOLDER_INVALID", "The copy folder could not be resolved safely.");
          }
          if (source.ownerUserId !== parsedStored.ownerUserId) {
            throw sourceInactive();
          }
        }
        unsealedUpgradeJob = !parsedStored?.visibility;
        await assertSourceEligible(source, parsedStored?.visibility, tx);
        let target: z.infer<typeof encryptedTarget>;
        let needsTargetWrite = false;
        try {
          // R31: a copy queued (never sent) before the administrator switched this order's root is re-resolved under
          // the root row lock, so it lands in customers/<ID>/orders/<ref>. Nothing already copied is moved.
          const switchedAt = parsedStored && !("pendingTarget" in parsedStored) && row.state === "queued" && rootSwitchedAt
            ? await rootSwitchedAt(source.orderPublicId, tx) : null;
          if (switchedAt && switchedAt >= row.createdAt && parsedStored && !("pendingTarget" in parsedStored)) {
            const resolved = await resolveRouteATarget(source, tx);
            if (!resolved) throw new RangeError("ORDER_FILE_FOLDER_INVALID");
            target = { ...resolved, ownerUserId: parsedStored.ownerUserId, visibility: parsedStored.visibility ?? "customer_visible",
              ...(parsedStored.generationFloorAttemptId !== undefined ? { generationFloorAttemptId: parsedStored.generationFloorAttemptId } : {}) };
            needsTargetWrite = true;
          } else if (parsedStored && !("pendingTarget" in parsedStored)) {
            if (parsedStored.visibility) {
              target = parsedStored;
            } else {
              target = { ...parsedStored, visibility: "customer_visible" };
              needsTargetWrite = true;
            }
          } else {
            const resolved = await resolveRouteATarget(source, tx);
            if (!resolved) throw new RangeError("ORDER_FILE_FOLDER_INVALID");
            target = parsedStored && "pendingTarget" in parsedStored
              ? { ...resolved, ownerUserId: parsedStored.ownerUserId, visibility: parsedStored.visibility }
              : { ...resolved, visibility: "customer_visible" };
            needsTargetWrite = true;
          }
          if (!isResolvedOrderFileFolder(target.path) || !isResolvedOrderFileFolder([target.name])) throw new RangeError();
        } catch (error) {
          if (error instanceof RangeError || error instanceof z.ZodError || error instanceof SyntaxError) {
            throw new DomainError("VALIDATION", "STORAGE_FOLDER_INVALID", "The copy folder could not be resolved safely.");
          }
          throw error;
        }
        if (source.ownerUserId !== target.ownerUserId) {
          throw sourceInactive();
        }
        const [claimed] = await tx.update(storageFileCopies).set({ state: "copying", attempts: job.attempt, reasonCode: null,
          targetEnc: needsTargetWrite || !row.targetEnc
            ? crypto.encrypt(JSON.stringify(target), targetAad(row.publicId))
            : row.targetEnc,
          updatedAt: clock.now() }).where(and(eq(storageFileCopies.id, row.id), inArray(storageFileCopies.state, ["queued", "copying"])));
        if (!claimed.affectedRows) throw sourceInactive();
        await auditCopy(job, row, "attempted", orderPublicId, undefined, tx);
        await recordCopyAttempt(deps, {
          ...attempt, phase: "started", bytes: source.size, orderPublicId,
          targetPathEnc: crypto.encrypt([...target.path, target.name].join("/"), copyAttemptPrivateAad("target_path", job.jobId, job.attempt)),
          ...(target.phase ? { phaseLabelEnc: crypto.encrypt(target.phase, copyAttemptPrivateAad("phase_label", job.jobId, job.attempt)) } : {}),
        }, tx);
        return { source, target };
      });
      if (!prepared) return { outcome: "completed" };
      const { source, target } = prepared;
      job.signal.throwIfAborted();
      const local = await storage.stat(source.storageKey).catch(() => {
        throw new DomainError("UNAVAILABLE", "STORAGE_LOCAL_READ_FAILED", "The local copy source is not available.");
      });
      if (!local || local.size !== source.size || local.sha256 !== source.sha256) {
        throw new DomainError("UNAVAILABLE", "STORAGE_LOCAL_INTEGRITY_MISMATCH", "The local file did not pass verification.");
      }
      body = await storage.get(source.storageKey).catch(() => {
        throw new DomainError("UNAVAILABLE", "STORAGE_LOCAL_READ_FAILED", "The local copy source is not available.");
      });
      const result = await service.copy({
        purpose: "order_files", connectionPublicId: row.connectionPublicId, expectedDestinationVersion: row.destinationVersion,
        path: target.path, name: target.name, size: source.size, sha256: source.sha256, contentType: source.contentType,
        body, signal: job.signal, assertStillOwned: job.assertStillOwned, correlationId: job.correlationId,
        assertSourceCurrent: async (tx) => {
          // Canonical lock order (`job -> order/owner/file -> copy`) matches preflight, Copy now, and trashCopies.
          const current = await deps.services.files.getOrderFileCopySource(initial.filePublicId, tx);
          const [liveCopy] = await tx.select({ publicId: storageFileCopies.publicId, state: storageFileCopies.state })
            .from(storageFileCopies).where(eq(storageFileCopies.id, row.id)).limit(1).for("update");
          const bound = await activeAttemptForCopy(tx, row.filePublicId, row.connectionPublicId);
          if (!liveCopy || liveCopy.publicId !== row.publicId || liveCopy.state !== "copying" || bound?.jobPublicId !== job.jobId) {
            throw sourceInactive();
          }
          if (current.orderPublicId !== source.orderPublicId || current.ownerUserId !== source.ownerUserId ||
              current.storageKey !== source.storageKey || current.sha256 !== source.sha256) {
            throw sourceInactive();
          }
          await assertSourceEligible(current, unsealedUpgradeJob ? undefined : target.visibility, tx);
        },
      });
      const digestVerified = result.sha256 !== undefined || result.verifiedTransportDigest !== undefined;
      await currentTx(async (tx) => {
        await job.assertStillOwned(tx);
        const [liveCopy] = await tx.select({ publicId: storageFileCopies.publicId, state: storageFileCopies.state })
          .from(storageFileCopies).where(eq(storageFileCopies.id, row.id)).limit(1).for("update");
        const bound = await activeAttemptForCopy(tx, row.filePublicId, row.connectionPublicId);
        if (!liveCopy || liveCopy.publicId !== row.publicId || liveCopy.state !== "copying" || bound?.jobPublicId !== job.jobId) {
          return;
        }
        const now = clock.now();
        await tx.update(storageFileCopies).set({ state: "copied", remoteIdEnc: crypto.encrypt(result.remoteId, remoteAad(row.publicId)),
          digestVerified, reasonCode: result.reusedExisting ? COPY_EXTERNAL :
            (row.attempts === 0 ? COPY_OWNED : null), updatedAt: now, finishedAt: now })
          .where(and(eq(storageFileCopies.id, row.id), eq(storageFileCopies.state, "copying")));
        await auditCopy(job, row, "completed", orderPublicId, undefined, tx);
        const finalPath = result.targetPath && result.targetPath.length === target.path.length + 1 &&
          result.targetPath.every((segment) => segment.length > 0 && segment.length <= 255 &&
            segment !== "." && segment !== ".." && !/[/\\\p{C}]/u.test(segment))
          ? result.targetPath.join("/") : undefined;
        await recordCopyAttempt(deps, {
          ...attempt, phase: "finished", bytes: source.size, orderPublicId, alreadyAudited: true,
          ...(finalPath ? { targetPathEnc: crypto.encrypt(finalPath, copyAttemptPrivateAad("target_path", job.jobId, job.attempt)) } : {}),
          ...(digestVerified ? { result: "verified", verification: "checksum" } as const : { result: "written" } as const),
        }, tx);
      });
      return { outcome: "completed", safeCounts: { files: 1, digestVerified: digestVerified ? 1 : 0 } };
    } catch (error) {
      // Lost leases cannot publish a result; the durable queue records interrupted/uncertain attempts.
      job.signal.throwIfAborted();
      const code = error instanceof DomainError && safeFailure.has(error.reasonCode) ? error.reasonCode : "STORAGE_COPY_UNCERTAIN";
      const skipped = localCopyStopped.has(code);
      const willRetry = retryable.has(code) && job.attempt < ORDER_FILE_COPY_MAX_ATTEMPTS;
      const recorded = await currentTx(async (tx) => {
        await job.assertStillOwned(tx);
        const [liveCopy] = await tx.select({ publicId: storageFileCopies.publicId, state: storageFileCopies.state })
          .from(storageFileCopies).where(eq(storageFileCopies.id, row.id)).limit(1).for("update");
        const bound = await activeAttemptForCopy(tx, row.filePublicId, row.connectionPublicId);
        if (!liveCopy || liveCopy.publicId !== row.publicId || (liveCopy.state !== "queued" && liveCopy.state !== "copying") || bound?.jobPublicId !== job.jobId) {
          return false;
        }
        orderPublicId = orderPublicId ?? bound.orderPublicId ?? undefined;
        const now = clock.now();
        await tx.update(storageFileCopies).set({ state: skipped ? "skipped" : willRetry ? "queued" : "failed",
          attempts: job.attempt, reasonCode: code, updatedAt: now, finishedAt: willRetry ? null : now })
          .where(and(eq(storageFileCopies.id, row.id), inArray(storageFileCopies.state, ["queued", "copying"])));
        await auditCopy(job, row, skipped ? "refused" : code === "STORAGE_COPY_UNCERTAIN" ? "unknown" : "failed", orderPublicId, code, tx);
        await recordCopyAttempt(deps, {
          ...attempt, phase: "finished", result: skipped ? "not_written" : "failed", orderPublicId, errorCode: code, alreadyAudited: true,
        }, tx);
        return true;
      });
      if (!recorded) return { outcome: "completed" };
      if (skipped) return { outcome: "completed", safeCounts: { skipped: 1 } };
      if (code === "STORAGE_COPY_UNCERTAIN") return { outcome: "unknown", reasonCode: code };
      return { outcome: "failed", reasonCode: code, retryable: willRetry };
    } finally {
      body?.destroy();
    }
  });

  return {
    async stage(
      filePublicId: string,
      destinations: readonly Destination[],
      tx: Tx,
      options: { uploadOrigin: boolean; orderPublicId?: string; correlationId?: string },
    ) {
      if (!destinations.length) return 0;
      const source = await deps.services.files.getOrderFileCopySource(filePublicId, tx).catch(() => null);
      if (!source || (source.visibility !== "customer_visible" && source.visibility !== "staff_only")) {
        return 0;
      }
      if (!options.uploadOrigin && (!source.currentVersion || source.visibility !== "customer_visible")) {
        return 0;
      }
      const now = clock.now();
      let queued = 0;
      for (const destination of destinations) {
        const copyPublicId = ulid(now.getTime());
        const initialTarget: z.infer<typeof pendingTarget> = {
          pendingTarget: true,
          ownerUserId: source.ownerUserId,
          visibility: source.visibility,
        };
        await tx.insert(storageFileCopies).values({
          publicId: copyPublicId,
          filePublicId,
          connectionPublicId: destination.publicId,
          destinationVersion: destination.destinationVersion,
          targetEnc: crypto.encrypt(JSON.stringify(initialTarget), targetAad(copyPublicId)),
          createdAt: now,
          updatedAt: now,
        }).onDuplicateKeyUpdate({ set: { id: sql`${storageFileCopies.id}` } });
        const [stored] = await tx.select({ publicId: storageFileCopies.publicId }).from(storageFileCopies)
          .where(and(eq(storageFileCopies.filePublicId, filePublicId), eq(storageFileCopies.connectionPublicId, destination.publicId)))
          .limit(1);
        if (stored?.publicId !== copyPublicId) continue; // Preserve any existing result and its bound generation.
        // Ruling: the upload-time exemption covers the original upload delivery chain only (initial upload job + its automatic transport retries);
        // callers pass explicit `uploadOrigin` (true at upload, false for automation/backfill), with no inference from correlationId.
        const { jobId } = await jobs.enqueue(ORDER_FILE_COPY_JOB, {
          copyPublicId,
          ...(options.uploadOrigin ? { uploadOrigin: true as const } : {}),
        }, {
          idempotencyKey: `${filePublicId}:${destination.publicId}`,
          maxAttempts: ORDER_FILE_COPY_MAX_ATTEMPTS,
          correlationId: options.correlationId,
        }, tx);
        await recordCopyAttempt(deps, {
          phase: "queued", kind: "order_file", sourcePublicId: filePublicId, connectionPublicId: destination.publicId,
          jobPublicId: jobId, attempt: 1, correlationId: options.correlationId, orderPublicId: options.orderPublicId,
        }, tx);
        queued += 1;
      }
      return queued;
    },
    resolveRouteATarget,
    readCopyTargetMeta(copy: Pick<CopyRow, "publicId" | "targetEnc">): CopyTargetMeta {
      return readRouteACopyTargetMeta(crypto, copy);
    },
    async verifyTargetForRetry(copy: CopyRow, source: File, tx: Tx): Promise<"ok" | "unsealed" | "visibility_changed" | "invalid_path"> {
      if (!copy.targetEnc) return "unsealed";
      let existing: z.infer<typeof storedTarget>;
      try {
        existing = storedTarget.parse(JSON.parse(crypto.decrypt(copy.targetEnc, targetAad(copy.publicId))));
      } catch {
        return "invalid_path";
      }
      if (!existing.visibility) return "unsealed";
      if (existing.ownerUserId !== source.ownerUserId || existing.visibility !== source.visibility) {
        return "visibility_changed";
      }
      if ("pendingTarget" in existing) {
        const resolved = await resolveRouteATarget(source, tx);
        if (!resolved) return "invalid_path";
        const sealed: z.infer<typeof encryptedTarget> = {
          ...resolved,
          ownerUserId: existing.ownerUserId,
          visibility: existing.visibility,
        };
        await tx.update(storageFileCopies).set({
          targetEnc: crypto.encrypt(JSON.stringify(sealed), targetAad(copy.publicId)),
        }).where(eq(storageFileCopies.id, copy.id));
      } else if (!isResolvedOrderFileFolder(existing.path) || !isResolvedOrderFileFolder([existing.name])) {
        return "invalid_path";
      }
      return "ok";
    },
    async stageTargetNow(
      source: File,
      destination: Destination,
      eligibility: {
        hasFilesManage: boolean;
        hasFilesReadAll: boolean;
        managedOwnsPhase: boolean;
        targetAssigned: boolean;
        connectionReady: boolean;
      },
      tx: Tx,
      orderPublicId: string,
      correlationId?: string,
    ): Promise<StageTargetNowResult> {
      const target = await resolveRouteATarget(source, tx);
      if (!target || !target.visibility) return { ok: false, cause: "destination_changed" };
      const now = clock.now();
      const filePublicId = source.filePublicId;
      let copyPublicId = ulid(now.getTime());
      await tx.insert(storageFileCopies).values({
        publicId: copyPublicId, filePublicId,
        connectionPublicId: destination.publicId, destinationVersion: destination.destinationVersion,
        targetEnc: crypto.encrypt(JSON.stringify(target), targetAad(copyPublicId)),
        createdAt: now, updatedAt: now,
      }).onDuplicateKeyUpdate({ set: { id: sql`${storageFileCopies.id}` } });
      const [stored] = await tx.select({
        id: storageFileCopies.id,
        publicId: storageFileCopies.publicId,
        destinationVersion: storageFileCopies.destinationVersion,
        state: storageFileCopies.state,
        reasonCode: storageFileCopies.reasonCode,
        remoteIdEnc: storageFileCopies.remoteIdEnc,
        targetEnc: storageFileCopies.targetEnc,
      }).from(storageFileCopies)
        .where(and(eq(storageFileCopies.filePublicId, filePublicId), eq(storageFileCopies.connectionPublicId, destination.publicId)))
        .limit(1).for("update");
      if (!stored) return { ok: false, cause: "destination_changed" };
      const isFresh = stored.publicId === copyPublicId;
      const existingTargetMeta: CopyTargetMeta = isFresh ? { status: "absent" } : readRouteACopyTargetMeta(crypto, stored);
      const floorAttemptId = !isFresh && existingTargetMeta.status === "sealed"
        ? (existingTargetMeta.generationFloorAttemptId ?? 0)
        : 0;
      const autoPrefix = `${AUTOMATION_ORIGIN_PREFIX}%`;
      const [hist] = await tx.select({
        maxAttemptId: sql<number>`coalesce(max(${storageCopyAttempts.id}), 0)`,
        hasRunningOrQueuedJob: sql<number>`coalesce(max(case when ${jobRuns.state} in ('queued', 'running') or (${jobRuns.leaseUntil} is not null and ${jobRuns.leaseUntil} > ${now}) then 1 else 0 end), 0)`,
        maxUnreconciledUnknownAttemptId: sql<number>`coalesce(max(case when ${jobRuns.state} = 'unknown' and ${jobRuns.reconciledAt} is null then ${storageCopyAttempts.id} else 0 end), 0)`,
        maxReconciledUnknownAttemptId: sql<number>`coalesce(max(case when ${jobRuns.state} = 'unknown' and ${jobRuns.reconciledAt} is not null then ${storageCopyAttempts.id} else 0 end), 0)`,
        priorAutomationOrigin: sql<number>`coalesce(max(case when ${storageCopyAttempts.correlationId} like ${autoPrefix} or ${jobRuns.correlationId} like ${autoPrefix} then 1 else 0 end), 0)`,
      }).from(storageCopyAttempts)
        .leftJoin(jobRuns, eq(jobRuns.publicId, storageCopyAttempts.jobPublicId))
        .where(and(
          eq(storageCopyAttempts.kind, "order_file"),
          eq(storageCopyAttempts.sourcePublicId, filePublicId),
          eq(storageCopyAttempts.connectionPublicId, destination.publicId),
        ));
      const maxAttemptId = Number(hist?.maxAttemptId ?? 0);
      const maxUnreconciledUnknownAttemptId = Number(hist?.maxUnreconciledUnknownAttemptId ?? 0);
      const maxReconciledUnknownAttemptId = Number(hist?.maxReconciledUnknownAttemptId ?? 0);
      const hasRunningOrQueuedJob = Number(hist?.hasRunningOrQueuedJob ?? 0) > 0;
      const destinationAdvanced = !isFresh && stored.destinationVersion !== destination.destinationVersion;
      const hasUnreconciledUnknownJob = maxUnreconciledUnknownAttemptId > 0 && (
        isFresh || (!destinationAdvanced && maxUnreconciledUnknownAttemptId > floorAttemptId)
      );
      // Administrator attestation (`jobs.admin.acknowledgeUnknown` in the current generation, or an exact
      // destination-generation advance past the uncertain copy), not proof that the remote folder is empty.
      const hasOperatorClearanceForUncertain = !hasRunningOrQueuedJob && !hasUnreconciledUnknownJob && (
        destinationAdvanced || maxReconciledUnknownAttemptId > floorAttemptId
      );
      const priorAutomationOrigin = Number(hist?.priorAutomationOrigin ?? 0) > 0;
      if (!isFresh) {
        if (stored.state === "queued" || stored.state === "copying" || hasRunningOrQueuedJob) {
          return { ok: false, cause: "in_progress" };
        }
        if (existingTargetMeta.status === "corrupt") {
          return { ok: false, cause: "destination_changed" };
        }
        if (existingTargetMeta.status === "unsealed") {
          if (source.visibility === "staff_only") {
            return { ok: false, cause: "unsealed_staff_only" };
          }
          if (
            source.visibility !== "customer_visible" ||
            (existingTargetMeta.ownerUserId !== undefined && existingTargetMeta.ownerUserId !== source.ownerUserId)
          ) {
            return { ok: false, cause: "unsealed" };
          }
        } else if (existingTargetMeta.status === "sealed") {
          if (
            existingTargetMeta.ownerUserId !== source.ownerUserId ||
            existingTargetMeta.visibility !== source.visibility ||
            ((existingTargetMeta.automationOrigin === true || priorAutomationOrigin) && source.visibility === "staff_only")
          ) {
            return { ok: false, cause: "visibility_changed" };
          }
        } else {
          return { ok: false, cause: "unsealed" };
        }
        if (priorAutomationOrigin && source.visibility === "staff_only") {
          return { ok: false, cause: "visibility_changed" };
        }
        if (hasUnreconciledUnknownJob) {
          return { ok: false, cause: "unknown_job" };
        }
        if (!canStartFreshRouteACopy({
          state: stored.state,
          hasRemoteId: stored.remoteIdEnc !== null,
          reasonCode: stored.reasonCode,
          hasOperatorClearanceForUncertain,
        })) {
          return { ok: false, cause: "destination_changed" };
        }
      } else {
        if (hasRunningOrQueuedJob) return { ok: false, cause: "in_progress" };
        if (hasUnreconciledUnknownJob) {
          await tx.delete(storageFileCopies).where(eq(storageFileCopies.id, stored.id));
          return { ok: false, cause: "unknown_job" };
        }
        if (priorAutomationOrigin && source.visibility === "staff_only") {
          await tx.delete(storageFileCopies).where(eq(storageFileCopies.id, stored.id));
          return { ok: false, cause: "visibility_changed" };
        }
      }
      const rowStateActionable = isFresh || canStartFreshRouteACopy({
        state: stored.state,
        hasRemoteId: stored.remoteIdEnc !== null,
        reasonCode: stored.reasonCode,
        hasOperatorClearanceForUncertain,
      });
      if (!canQueueManualOrderFileCopy({
        action: "copy_now",
        hasFilesManage: eligibility.hasFilesManage,
        hasFilesReadAll: eligibility.hasFilesReadAll,
        sourceAvailable: true,
        currentVersion: source.currentVersion,
        liveOwnerUserId: source.ownerUserId,
        visibility: target.visibility,
        route: "order_files",
        role: null,
        managedOwnsPhase: eligibility.managedOwnsPhase,
        allowedManagedRoles: [],
        targetAssigned: eligibility.targetAssigned,
        connectionReady: eligibility.connectionReady,
        targetPathValid: true,
        existingTargetMeta,
        priorAutomationOrigin,
        hasBlockingJob: hasRunningOrQueuedJob || hasUnreconciledUnknownJob,
        rowStateActionable,
      })) {
        if (isFresh) await tx.delete(storageFileCopies).where(eq(storageFileCopies.id, stored.id));
        return { ok: false, cause: "destination_changed" };
      }
      let replacedCopyPublicId: string | null = null;
      let replacedJobPublicId: string | null = null;
      let replacedDestinationVersion: number | null = null;
      if (!isFresh) {
        const previousAttempt = await activeAttemptForCopy(tx, filePublicId, destination.publicId);
        replacedCopyPublicId = stored.publicId;
        replacedJobPublicId = previousAttempt?.jobPublicId ?? null;
        replacedDestinationVersion = stored.destinationVersion;
        const nextFloorAttemptId = stored.destinationVersion !== destination.destinationVersion
          ? maxAttemptId
          : floorAttemptId;
        const sealedTarget: z.infer<typeof encryptedTarget> = nextFloorAttemptId > 0
          ? { ...target, generationFloorAttemptId: nextFloorAttemptId }
          : target;
        await tx.delete(storageFileCopies).where(eq(storageFileCopies.id, stored.id));
        let bump = now.getTime();
        do {
          copyPublicId = ulid(bump++);
        } while (copyPublicId === stored.publicId);
        await tx.insert(storageFileCopies).values({
          publicId: copyPublicId, filePublicId,
          connectionPublicId: destination.publicId, destinationVersion: destination.destinationVersion,
          targetEnc: crypto.encrypt(JSON.stringify(sealedTarget), targetAad(copyPublicId)),
          createdAt: now, updatedAt: now,
        });
      }
      const { jobId } = await jobs.enqueue(ORDER_FILE_COPY_JOB, { copyPublicId }, {
        idempotencyKey: isFresh ? `${filePublicId}:${destination.publicId}` : `copy-now:${copyPublicId}`,
        maxAttempts: ORDER_FILE_COPY_MAX_ATTEMPTS, correlationId,
      }, tx);
      await recordCopyAttempt(deps, {
        phase: "queued", kind: "order_file", sourcePublicId: filePublicId, connectionPublicId: destination.publicId,
        jobPublicId: jobId, attempt: 1, correlationId, orderPublicId,
      }, tx);
      return {
        ok: true,
        jobId,
        newCopyPublicId: copyPublicId,
        destinationVersion: destination.destinationVersion,
        replacedCopyPublicId,
        replacedJobPublicId,
        replacedDestinationVersion,
      };
    },
  };
}
