import type { Readable } from "node:stream";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { isResolvedOrderFileFolder, safeOrderFileFolderValue } from "../../../shared/orderFileFolder.js";
import { folderKindOf, resolveRouteAFileCopyPath } from "../../../shared/orderFolderPlan.js";
import type { ModuleDeps } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { ClaimedJob, JobResult, Tx } from "../../core/types.js";
import { isAutomationOrigin } from "../audit/tap.js";
import { jobRuns } from "../jobs/schema.js";
import type { StorageModule } from "./contracts.js";
import { copyAttemptPrivateAad, recordCopyAttempt } from "./copyLogWriter.js";
import { managedOrderRootNames } from "./managedFileSync.js";
import { storageCopyAttempts, storageFileCopies } from "./schema.js";
import { copySegment, storagePublicId } from "./validation.js";

export const ORDER_FILE_COPY_JOB = "storage.copy_order_file";
export const ORDER_FILE_COPY_MAX_ATTEMPTS = 6;
const payload = z.strictObject({ copyPublicId: storagePublicId, requireCurrentVersion: z.boolean().optional() });
const encryptedTarget = z.strictObject({ path: z.array(copySegment).min(1).max(8), name: copySegment,
  ownerUserId: z.number().int().positive(), phase: z.string().max(160).nullable().optional() });
const targetAad = (id: string) => `storage_file_copies.target_enc:${id}`;
const remoteAad = (id: string) => `storage_file_copies.remote_id_enc:${id}`;
export const COPY_OWNED = "STORAGE_COPY_PORTAL_CREATED";
export const COPY_EXTERNAL = "STORAGE_COPY_EXTERNAL_REUSED";
export const COPY_TRASHED = "STORAGE_COPY_ORDER_TRASHED";
const localCopyStopped = new Set(["STORAGE_ASSIGNMENT_INACTIVE", "STORAGE_COPY_SOURCE_INACTIVE"]);
const retryable = new Set(["STORAGE_PROVIDER_RETRY", "STORAGE_LOCAL_READ_FAILED"]);
const safeFailure = new Set([...retryable, ...localCopyStopped, "STORAGE_INTEGRITY_MISMATCH",
  "STORAGE_LOCAL_INTEGRITY_MISMATCH", "STORAGE_EGRESS_DENIED", "STORAGE_PROVIDER_DENIED", "STORAGE_PROVIDER_LIMIT",
  "STORAGE_COPY_UNCERTAIN", "STORAGE_FOLDER_INVALID", "AUDIT_WRITE_FAILED"]);
export const safeManualCopyRetry = new Set([...retryable, "STORAGE_LOCAL_INTEGRITY_MISMATCH", "STORAGE_EGRESS_DENIED",
  "STORAGE_FOLDER_INVALID", "STORAGE_PROVIDER_LIMIT"]);

export function storageCopyReason(reasonCode: string | null | undefined, provider?: string | null): string | null {
  if (!reasonCode) return null;
  const microsoft = provider === "sharepoint" || provider === "onedrive";
  switch (reasonCode) {
    case "STORAGE_EGRESS_DENIED":
    case "STORAGE_FILE_SYNC_EGRESS_DENIED":
      return microsoft || reasonCode === "STORAGE_FILE_SYNC_EGRESS_DENIED"
        ? "Outbound file upload is blocked by network egress rules — enable the Microsoft Graph upload preset in Integrations → Egress (folders can be created while file upload is blocked)."
        : "Outbound file upload is blocked by network egress rules in Integrations → Egress.";
    case "STORAGE_ASSIGNMENT_INACTIVE":
      return "The storage destination was unassigned, disabled, or reconfigured before this file could be copied.";
    case "STORAGE_COPY_SOURCE_INACTIVE":
      return "The local file was superseded, trashed, or is no longer eligible for transfer.";
    case "STORAGE_PROVIDER_RETRY":
      return "The storage provider was temporarily unavailable or rate-limited while uploading this file.";
    case "STORAGE_LOCAL_READ_FAILED":
      return "The portal could not read the local file from storage.";
    case "STORAGE_LOCAL_INTEGRITY_MISMATCH":
      return "The local file failed its size or SHA-256 integrity check before upload.";
    case "STORAGE_INTEGRITY_MISMATCH":
    case "STORAGE_FILE_SYNC_INTEGRITY_MISMATCH":
      return "The storage provider did not confirm the uploaded file's size or checksum.";
    case "STORAGE_PROVIDER_DENIED":
      return "The storage provider rejected the upload — check credentials, drive permissions, or path conflicts.";
    case "STORAGE_PROVIDER_LIMIT":
    case "STORAGE_FILE_SYNC_TOO_LARGE":
      return "The file exceeds the storage provider's upload size limit.";
    case "STORAGE_COPY_UNCERTAIN":
      return "The upload was interrupted before completion could be confirmed; check the destination folder before retrying.";
    case "STORAGE_FOLDER_INVALID":
    case "STORAGE_FILE_SYNC_FOLDER_INVALID":
    case "STORAGE_FILE_SYNC_PATH_TOO_LONG":
    case "STORAGE_FILE_SYNC_INVALID_INPUT":
      return "The target folder or file name could not be resolved into a valid destination path.";
    case "AUDIT_WRITE_FAILED":
      return "The transfer stopped because its audit log record could not be written.";
    case "STORAGE_FILE_SYNC_REMOTE_PRESENT":
      return "A different file already exists at this SharePoint path; the portal left it untouched.";
    case "STORAGE_FILE_SYNC_REMOTE_UNCONFIRMED":
      return "SharePoint did not confirm whether a file already exists at this path; check the library before resyncing.";
    case "STORAGE_FILE_SYNC_UNCERTAIN":
    case "STORAGE_FILE_SYNC_OUTCOME_UNKNOWN":
      return "The upload was interrupted before SharePoint confirmed completion; resync inspects the remote path before writing.";
    case "STORAGE_FILE_SYNC_TARGET_INACTIVE":
      return "The SharePoint destination was disabled or reconfigured before this transfer completed.";
    case "STORAGE_FILE_SYNC_AUTH_FAILED":
    case "STORAGE_FILE_SYNC_NOT_CONFIGURED":
      return "SharePoint authentication failed — reconnect or test the storage connection.";
    case "STORAGE_FILE_SYNC_DESTINATION_NOT_FOUND":
      return "The configured SharePoint site, drive, or root folder could not be found.";
    case "STORAGE_FILE_SYNC_DESTINATION_DENIED":
      return "SharePoint denied write access to the target library or folder.";
    case "STORAGE_FILE_SYNC_DESTINATION_CONFLICT":
      return "SharePoint reported a conflict at the target path.";
    case "STORAGE_FILE_SYNC_RATE_LIMITED":
      return "Microsoft Graph throttled the upload; retry or resync to try again.";
    case "STORAGE_FILE_SYNC_PROVIDER_UNAVAILABLE":
      return "Microsoft Graph was temporarily unavailable while uploading this file.";
    case "STORAGE_FILE_SYNC_INVALID_JOB":
      return "The background transfer job payload was invalid.";
    default:
      return "The file transfer could not be completed by the storage destination.";
  }
}

type CopyRow = typeof storageFileCopies.$inferSelect;
type Destination = { publicId: string; destinationVersion: number };
type Job = ClaimedJob<z.infer<typeof payload>>;

type File = Awaited<ReturnType<ModuleDeps["services"]["files"]["getOrderFileCopySource"]>>;
export function registerFileCopies(deps: ModuleDeps, service: StorageModule,
  readRoot: (file: File, tx: Tx) => Promise<{ customer: string; order: string } | null>) {
  const { audit, clock, crypto, db, jobs, storage } = deps;
  const currentTx = <T>(run: (tx: Tx) => Promise<T>) => db.transaction(run, { isolationLevel: "read committed" });

  function auditCopy(job: Job, row: CopyRow, outcome: "attempted" | "completed" | "failed" | "refused" | "unknown",
    orderPublicId: string | undefined, reasonCode: string | undefined, tx: Tx) {
    return audit.record({
      category: "file", eventName: `order.file.copy.${outcome}`, action: "copy", outcome, reasonCode, orderPublicId,
      actor: { role: "system" }, jobId: job.jobId, correlationId: job.correlationId,
      resource: { type: "file", publicId: row.filePublicId },
    }, tx);
  }

  const terminalUnwrittenSkipped = new Set([
    "STORAGE_COPY_SOURCE_INACTIVE",
    "STORAGE_ASSIGNMENT_INACTIVE",
    "STORAGE_LOCAL_READ_FAILED",
    "STORAGE_LOCAL_INTEGRITY_MISMATCH",
    "STORAGE_FOLDER_INVALID",
    COPY_TRASHED,
  ]);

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
    const requireCurrentCustomerVisible = isAutomationOrigin(job.correlationId) || parsed.data.requireCurrentVersion === true;
    const sourceInactiveForIntent = (source: { visibility: string; currentVersion: boolean }) =>
      requireCurrentCustomerVisible && (source.visibility !== "customer_visible" || !source.currentVersion);
    const sourceInactive = () => new DomainError("NOT_FOUND", "STORAGE_COPY_SOURCE_INACTIVE", "The local copy source is not available.");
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
        if (sourceInactiveForIntent(source)) throw sourceInactive();
        let target: z.infer<typeof encryptedTarget>;
        try {
          if (row.targetEnc) {
            target = encryptedTarget.parse(JSON.parse(crypto.decrypt(row.targetEnc, targetAad(row.publicId))));
          } else {
            const kind = folderKindOf(source.contentType);
            const routing = await deps.services.orders.getOrderFileFolderRouting?.({
              orderPublicId: source.orderPublicId, statusKey: source.statusKey ?? "", slotKey: source.slotKey, stageKey: source.stageKey, kind,
            }, tx) ?? null;
            const phase = routing?.phaseLabel?.slice(0, 160) ?? null;
            const root = (routing?.source.format === 3 ? await readRoot(source, tx) : null) ?? managedOrderRootNames(source);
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
            if (!path) throw new RangeError("ORDER_FILE_FOLDER_INVALID");
            const extension = /^[a-z0-9]{1,12}$/u.test(source.extension) ? source.extension : "bin";
            const basename = safeOrderFileFolderValue(source.displayName.replace(/\.[^.]*$/u, ""), 108);
            target = { path, name: `${basename} - ${source.filePublicId}.${extension}`, ownerUserId: source.ownerUserId, phase };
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
          targetEnc: row.targetEnc ?? crypto.encrypt(JSON.stringify(target), targetAad(row.publicId)),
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
              current.storageKey !== source.storageKey || current.sha256 !== source.sha256 ||
              sourceInactiveForIntent(current)) {
            throw sourceInactive();
          }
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
    async stage(filePublicId: string, destinations: readonly Destination[], tx: Tx, orderPublicId?: string, correlationId?: string) {
      const now = clock.now();
      let queued = 0;
      for (const destination of destinations) {
        const copyPublicId = ulid(now.getTime());
        await tx.insert(storageFileCopies).values({ publicId: copyPublicId, filePublicId,
          connectionPublicId: destination.publicId, destinationVersion: destination.destinationVersion, createdAt: now, updatedAt: now })
          .onDuplicateKeyUpdate({ set: { id: sql`${storageFileCopies.id}` } });
        const [stored] = await tx.select({ publicId: storageFileCopies.publicId }).from(storageFileCopies)
          .where(and(eq(storageFileCopies.filePublicId, filePublicId), eq(storageFileCopies.connectionPublicId, destination.publicId)))
          .limit(1);
        if (stored?.publicId !== copyPublicId) continue; // Preserve any existing result and its bound generation.
        const { jobId } = await jobs.enqueue(ORDER_FILE_COPY_JOB, { copyPublicId }, {
          idempotencyKey: `${filePublicId}:${destination.publicId}`, maxAttempts: ORDER_FILE_COPY_MAX_ATTEMPTS, correlationId,
        }, tx);
        await recordCopyAttempt(deps, {
          phase: "queued", kind: "order_file", sourcePublicId: filePublicId, connectionPublicId: destination.publicId,
          jobPublicId: jobId, attempt: 1, correlationId, orderPublicId,
        }, tx);
        queued += 1;
      }
      return queued;
    },
    async stageTargetNow(
      filePublicId: string, destination: Destination, tx: Tx, orderPublicId: string, correlationId?: string,
    ): Promise<{ jobId: string } | null> {
      const now = clock.now();
      let copyPublicId = ulid(now.getTime());
      await tx.insert(storageFileCopies).values({
        publicId: copyPublicId, filePublicId,
        connectionPublicId: destination.publicId, destinationVersion: destination.destinationVersion,
        createdAt: now, updatedAt: now,
      }).onDuplicateKeyUpdate({ set: { id: sql`${storageFileCopies.id}` } });
      const [stored] = await tx.select({
        id: storageFileCopies.id,
        publicId: storageFileCopies.publicId,
        state: storageFileCopies.state,
        reasonCode: storageFileCopies.reasonCode,
        remoteIdEnc: storageFileCopies.remoteIdEnc,
      }).from(storageFileCopies)
        .where(and(eq(storageFileCopies.filePublicId, filePublicId), eq(storageFileCopies.connectionPublicId, destination.publicId)))
        .limit(1).for("update");
      if (!stored) return null;
      const isFresh = stored.publicId === copyPublicId;
      if (!isFresh) {
        if (stored.state !== "skipped" || stored.remoteIdEnc !== null || !terminalUnwrittenSkipped.has(stored.reasonCode ?? "")) {
          return null;
        }
        const [activeJob] = await tx.select({ id: jobRuns.id }).from(storageCopyAttempts)
          .innerJoin(jobRuns, eq(jobRuns.publicId, storageCopyAttempts.jobPublicId))
          .where(and(
            eq(storageCopyAttempts.kind, "order_file"),
            eq(storageCopyAttempts.sourcePublicId, filePublicId),
            eq(storageCopyAttempts.connectionPublicId, destination.publicId),
            inArray(jobRuns.state, ["running", "unknown"]),
          )).limit(1);
        if (activeJob) return null;
        await tx.delete(storageFileCopies).where(eq(storageFileCopies.id, stored.id));
        copyPublicId = ulid(now.getTime());
        await tx.insert(storageFileCopies).values({
          publicId: copyPublicId, filePublicId,
          connectionPublicId: destination.publicId, destinationVersion: destination.destinationVersion,
          createdAt: now, updatedAt: now,
        });
      }
      const { jobId } = await jobs.enqueue(ORDER_FILE_COPY_JOB, { copyPublicId, requireCurrentVersion: true }, {
        idempotencyKey: isFresh ? `${filePublicId}:${destination.publicId}` : `copy-now:${copyPublicId}`,
        maxAttempts: ORDER_FILE_COPY_MAX_ATTEMPTS, correlationId,
      }, tx);
      await recordCopyAttempt(deps, {
        phase: "queued", kind: "order_file", sourcePublicId: filePublicId, connectionPublicId: destination.publicId,
        jobPublicId: jobId, attempt: 1, correlationId, orderPublicId,
      }, tx);
      return { jobId };
    },
  };
}
