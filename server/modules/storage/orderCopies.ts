import { and, asc, count, desc, eq, inArray, lt, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { z } from "zod";
import { roleHasCapability, type Capability } from "../../../shared/capabilities.js";
import type { ManagedFileSyncRole } from "../../../shared/orderStageFileSync.js";
import type { ModuleDeps } from "../../container.js";
import { conflict, DomainError, notFound } from "../../core/errors.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import { isAutomationOrigin } from "../audit/tap.js";
import { jobAttempts, jobRuns } from "../jobs/schema.js";
import type { StorageProviderKind } from "./contracts.js";
import type { CopyState } from "./copyLogTypes.js";
import { copyAttemptPrivateAad, recordCopyAttempt } from "./copyLogWriter.js";
import { COPY_TRASHED, ORDER_FILE_COPY_JOB, ORDER_FILE_COPY_MAX_ATTEMPTS, safeManualCopyRetry, storageCopyReason } from "./fileCopies.js";
import { storageAssignments, storageConnections, storageCopyAttempts as attempt, storageFileCopies, storageManagedFileCopies } from "./schema.js";
import { storagePublicId } from "./validation.js";

export const FOLDERS_ONLY_REASON = "Not copied — no file destination is assigned (this connection creates folders only)";
export const NO_DESTINATION_REASON = "Not copied — no file destination is assigned";
export const WAITING_CONVERSION_REASON = "Waiting for audio conversion";
export const READY_TO_COPY_REASON = "Not copied yet — click Copy now to send this file to the assigned destination.";
export const DESTINATION_DISABLED_REASON = "Not copied — the assigned storage destination is disabled.";
export const FAILED_CONVERSION_REASON = "Audio conversion failed before a converted copy could be transferred.";

const terminalUnwrittenSkipped = new Set([
  "STORAGE_COPY_SOURCE_INACTIVE",
  "STORAGE_ASSIGNMENT_INACTIVE",
  "STORAGE_LOCAL_READ_FAILED",
  "STORAGE_LOCAL_INTEGRITY_MISMATCH",
  "STORAGE_FOLDER_INVALID",
  COPY_TRASHED,
]);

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

export interface OrderFileSyncSummary {
  totalFiles: number;
  copiedFiles: number;
  inProgressFiles: number;
  attentionFiles: number;
  foldersOnlyConnections: number;
}

export interface OrderCopiesHooks {
  readFoldersOnlyDestinations?(tx: Tx): Promise<{ publicId: string; name: string; provider: StorageProviderKind }[]>;
  inspectOrderFiles?(
    liveFiles: readonly {
      filePublicId: string; contentType: string; statusKey: string | null;
      slotKey: string | null; stageKey: string | null; conversionState: string | null;
    }[],
    orderPublicId: string,
    existingManagedKeys: ReadonlySet<string>,
    tx: Tx,
  ): Promise<Map<string, {
    phaseLabel: string | null;
    handled: boolean;
    activeTargets: readonly { role: ManagedFileSyncRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind; ready: boolean }[];
    waitingConversionTargets: readonly { role: ManagedFileSyncRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind }[];
    failedConversionTargets: readonly { role: ManagedFileSyncRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind }[];
  }>>;
  stageTargetNow?(
    target: {
      filePublicId: string;
      orderPublicId: string;
      connectionPublicId: string;
      route: "order_files" | "phase_files";
      role: OrderLiveFileRole | null;
    },
    tx: Tx,
    correlationId?: string,
  ): Promise<{ jobId: string } | null>;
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
        await authorize(principal, input.orderPublicId, tx, ["orders.read_all"]);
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
        const assigned = ids.length ? await tx.select({
          publicId: storageConnections.publicId,
          kind: storageConnections.kind,
          enabled: storageConnections.enabled,
        }).from(storageConnections).where(inArray(storageConnections.publicId, ids)) : [];
        const enabled = new Set(assigned.filter((row) => row.enabled).map((row) => row.publicId));
        const assignedIds = new Set(assigned.map((row) => row.publicId));
        const foldersOnlyCandidates = await hooks?.readFoldersOnlyDestinations?.(tx) ?? [];
        const effectiveFoldersOnly = foldersOnlyCandidates.filter((dest) => !assignedIds.has(dest.publicId));
        const files = new Map(page.length ? (await services.files.listOrderFileCopyMetadata(
          input.orderPublicId, [...new Set(page.map((row) => row.filePublicId))], tx,
        )).map((file) => [file.filePublicId, file]) : []);
        const totals = { total: 0, synced: 0, inProgress: 0, failed: 0 };
        for (const result of counts) {
          totals.total += result.total;
          if (result.state === "queued" || result.state === "copying") totals.inProgress += result.total;
          else if (result.state === "written" || result.state === "verified") totals.synced += result.total;
          else totals.failed += result.total;
        }
        const canManage = roleHasCapability(principal.role, "files.manage");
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
            const reason = row.state === "failed" || row.state === "not_written"
              ? storageCopyReason(row.errorCode, row.provider)
              : null;
            return {
              publicId: row.publicId, filePublicId: row.filePublicId, fileName: file?.displayName ?? null,
              phase: file ? label(row, "phase_label") : null, state: row.state, connectionPublicId: row.connectionPublicId,
              connectionName: row.connectionName, provider: row.provider, targetPath: canManage && file ? label(row, "target_path") : null,
              ...(row.errorCode ? { errorCode: row.errorCode } : {}),
              ...(reason ? { reason } : {}),
              updatedAt: row.updatedAt,
              canRetry: canManage && !!file?.sourceAvailable &&
                enabled.has(row.connectionPublicId) && retryCandidate(row),
            };
          }),
        };
      });
    },
    liveFiles(principal: SessionPrincipal, input: z.infer<typeof orderLiveFilesInput>) {
      return db.transaction(async (tx) => {
        await authorize(principal, input.orderPublicId, tx, ["orders.read_all", "files.manage"]);
        const scope = latest(tx, input.orderPublicId);
        const [assignment] = await tx.select({ ids: storageAssignments.connectionPublicIds }).from(storageAssignments)
          .where(eq(storageAssignments.purpose, "order_files")).limit(1);
        const ids = assignment?.ids ?? [];
        const assigned = ids.length ? await tx.select({
          publicId: storageConnections.publicId,
          name: storageConnections.name,
          kind: storageConnections.kind,
          enabled: storageConnections.enabled,
        }).from(storageConnections).where(inArray(storageConnections.publicId, ids))
          .orderBy(asc(storageConnections.publicId)) : [];
        const assignedIds = new Set(assigned.map((row) => row.publicId));
        const foldersOnlyCandidates = await hooks?.readFoldersOnlyDestinations?.(tx) ?? [];

        const liveFiles = await services.files.listOrderFilesForSync?.(input.orderPublicId, tx) ?? [];
        const liveFileIds = liveFiles.map((f) => f.filePublicId);
        const allAttempts = liveFileIds.length
          ? await inventoryAttemptRows(tx).where(and(scope, inArray(attempt.sourcePublicId, liveFileIds)))
          : [];
        const attemptMap = new Map(allAttempts.map((row) => [`${row.filePublicId}:${row.connectionPublicId}`, row]));

        const managedRows = liveFileIds.length ? await tx.select({
          publicId: storageManagedFileCopies.publicId,
          sourcePublicId: storageManagedFileCopies.sourcePublicId,
          connectionPublicId: storageManagedFileCopies.connectionPublicId,
          connectionName: storageConnections.name,
          provider: storageConnections.kind,
          role: storageManagedFileCopies.role,
          state: storageManagedFileCopies.state,
          reasonCode: storageManagedFileCopies.reasonCode,
          hasRemoteId: sql<boolean>`${storageManagedFileCopies.remoteIdEnc} is not null`,
          destinationVersion: storageManagedFileCopies.destinationVersion,
          activeDestinationVersion: storageConnections.destinationVersion,
          jobState: jobRuns.state,
          updatedAt: storageManagedFileCopies.updatedAt,
        }).from(storageManagedFileCopies)
          .leftJoin(storageConnections, eq(storageConnections.publicId, storageManagedFileCopies.connectionPublicId))
          .leftJoin(jobRuns, eq(jobRuns.publicId, storageManagedFileCopies.jobPublicId))
          .where(and(
            eq(storageManagedFileCopies.orderPublicId, input.orderPublicId),
            inArray(storageManagedFileCopies.sourcePublicId, liveFileIds),
            inArray(storageManagedFileCopies.role, ["originals", "conversionStaging", "intakeDelivery"]),
          )) : [];

        const managedConnectionIds = new Set<string>();
        const existingManagedKeys = new Set<string>();
        for (const m of managedRows) {
          managedConnectionIds.add(m.connectionPublicId);
          existingManagedKeys.add(`${m.sourcePublicId}:${m.connectionPublicId}:${m.role}`);
        }
        const managedByFile = new Map<string, typeof managedRows>();
        for (const m of managedRows) {
          const list = managedByFile.get(m.sourcePublicId) ?? [];
          list.push(m);
          managedByFile.set(m.sourcePublicId, list);
        }

        const inspectedByFile = hooks?.inspectOrderFiles
          ? await hooks.inspectOrderFiles(liveFiles, input.orderPublicId, existingManagedKeys, tx)
          : new Map<string, {
              phaseLabel: string | null;
              handled: boolean;
              activeTargets: readonly { role: ManagedFileSyncRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind; ready: boolean }[];
              waitingConversionTargets: readonly { role: ManagedFileSyncRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind }[];
              failedConversionTargets: readonly { role: ManagedFileSyncRole; connectionPublicId: string; connectionName: string; provider: StorageProviderKind }[];
            }>();
        for (const info of inspectedByFile.values()) {
          for (const t of info.activeTargets) managedConnectionIds.add(t.connectionPublicId);
          for (const t of info.waitingConversionTargets) managedConnectionIds.add(t.connectionPublicId);
          for (const t of info.failedConversionTargets) managedConnectionIds.add(t.connectionPublicId);
        }
        const foldersOnly = foldersOnlyCandidates.filter(
          (dest) => !assignedIds.has(dest.publicId) && !managedConnectionIds.has(dest.publicId),
        );

        const items: OrderLiveFileSyncItem[] = [];
        let copiedFiles = 0;
        let inProgressFiles = 0;
        let attentionFiles = 0;

        for (const file of liveFiles) {
          const inspected = inspectedByFile.get(file.filePublicId) ?? {
            phaseLabel: null, handled: false, activeTargets: [], waitingConversionTargets: [], failedConversionTargets: [],
          };
          const existingManaged = managedByFile.get(file.filePublicId) ?? [];
          const fileRows: OrderLiveFileSyncItem[] = [];

          if (inspected.handled || inspected.waitingConversionTargets.length > 0 || inspected.failedConversionTargets.length > 0 || existingManaged.length > 0) {
            const seenKeys = new Set<string>();
            const readyManagedTargets = new Set(
              inspected.activeTargets.filter((t) => t.ready).map((t) => `${t.connectionPublicId}:${t.role}`),
            );
            for (const m of existingManaged) {
              if (m.role === "receipt") continue;
              const key = `${m.connectionPublicId}:${m.role}`;
              seenKeys.add(key);
              const unknownJob = m.jobState === "unknown" || m.state === "unknown";
              const itemState: OrderLiveFileSyncItem["state"] = unknownJob ? "failed" :
                m.state === "copied" ? "synced" :
                (m.state === "queued" || m.state === "copying") ? "in_progress" : "failed";
              const code = unknownJob && !m.reasonCode ? "STORAGE_FILE_SYNC_UNCERTAIN" : m.reasonCode;
              const canRetryManaged = !unknownJob &&
                !m.hasRemoteId &&
                (m.state === "failed" || m.state === "blocked") &&
                m.jobState !== "queued" &&
                m.jobState !== "running" &&
                m.destinationVersion === m.activeDestinationVersion &&
                file.sourceAvailable &&
                readyManagedTargets.has(key);
              fileRows.push({
                filePublicId: file.filePublicId,
                fileName: file.displayName,
                phase: inspected.phaseLabel,
                connectionPublicId: m.connectionPublicId,
                connectionName: m.connectionName ?? null,
                provider: m.provider ?? "sharepoint",
                route: "phase_files",
                role: m.role,
                state: itemState,
                reasonCode: code,
                reason: itemState === "failed" ? storageCopyReason(code, m.provider ?? "sharepoint") : null,
                updatedAt: m.updatedAt,
                attemptPublicId: null,
                canRetry: canRetryManaged,
                canCopyNow: false,
              });
            }
            for (const target of inspected.activeTargets) {
              if (target.role === "receipt" || seenKeys.has(`${target.connectionPublicId}:${target.role}`)) continue;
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
                reasonCode: target.ready ? null : "STORAGE_CONNECTION_DISABLED",
                reason: target.ready ? READY_TO_COPY_REASON : DESTINATION_DISABLED_REASON,
                updatedAt: file.createdAt,
                attemptPublicId: null,
                canRetry: false,
                canCopyNow: file.sourceAvailable && target.ready,
              });
            }
            for (const target of inspected.waitingConversionTargets) {
              if (target.role === "receipt" || seenKeys.has(`${target.connectionPublicId}:${target.role}`)) continue;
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
              if (target.role === "receipt" || seenKeys.has(`${target.connectionPublicId}:${target.role}`)) continue;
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
          } else if (assigned.length > 0) {
            for (const conn of assigned) {
              const att = attemptMap.get(`${file.filePublicId}:${conn.publicId}`);
              if (att) {
                const itemState: OrderLiveFileSyncItem["state"] =
                  att.state === "verified" || att.state === "written" ? "synced" :
                  att.state === "queued" || att.state === "copying" ? "in_progress" : "failed";
                const retryOk = file.sourceAvailable && conn.enabled && retryCandidate(att);
                const copyNowOk = !retryOk &&
                  file.sourceAvailable &&
                  conn.enabled &&
                  att.copyState === "skipped" &&
                  !att.copyHasRemoteId &&
                  terminalUnwrittenSkipped.has(att.copyReasonCode ?? "") &&
                  att.jobState !== "running" &&
                  att.jobState !== "unknown";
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
                  reasonCode: att.errorCode,
                  reason: itemState === "failed" ? storageCopyReason(att.errorCode, conn.kind) : null,
                  updatedAt: att.updatedAt,
                  attemptPublicId: att.publicId,
                  canRetry: retryOk,
                  canCopyNow: copyNowOk,
                });
              } else {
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
                  reasonCode: conn.enabled ? null : "STORAGE_CONNECTION_DISABLED",
                  reason: conn.enabled ? READY_TO_COPY_REASON : DESTINATION_DISABLED_REASON,
                  updatedAt: file.createdAt,
                  attemptPublicId: null,
                  canRetry: false,
                  canCopyNow: file.sourceAvailable && conn.enabled,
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

        return {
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
        await authorize(principal, input.orderPublicId, tx, ["files.manage"]);
        const unavailable = () => conflict("COPY_RETRY_UNAVAILABLE", "This copy attempt cannot be queued.");
        if (isAutomationOrigin(requestId)) throw unavailable();
        let source;
        try {
          source = await services.files.getOrderFileCopySource(input.filePublicId, tx);
          if (source.orderPublicId !== input.orderPublicId || source.visibility !== "customer_visible" || !source.currentVersion) throw unavailable();
          // Open to prove the local object exists without rehashing large content under row locks.
          // The worker independently verifies size and SHA-256 before trying any remote write.
          (await storage.get(source.storageKey)).destroy();
        } catch {
          throw unavailable();
        }
        const staged = await hooks?.stageTargetNow?.({
          filePublicId: source.filePublicId,
          orderPublicId: input.orderPublicId,
          connectionPublicId: input.connectionPublicId,
          route: input.route,
          role: input.role ?? null,
        }, tx, requestId) ?? null;
        if (!staged) throw unavailable();
        await audit.record({
          category: "file", eventName: "order.file.copy.retry_queued", action: "retry", outcome: "completed",
          actor: { role: principal.role, userId: principal.userId }, orderPublicId: input.orderPublicId,
          resource: { type: "file", publicId: source.filePublicId }, jobId: staged.jobId, correlationId: requestId,
        }, tx);
        return { queued: true };
      }, { isolationLevel: "read committed" });
    },
    retryOrderFile(principal: SessionPrincipal, input: z.infer<typeof orderCopyRetry>, requestId?: string) {
      return db.transaction(async (tx) => {
        await authorize(principal, input.orderPublicId, tx, ["files.manage"]);
        const unavailable = () => conflict("COPY_RETRY_UNAVAILABLE", "This copy attempt cannot be retried.");
        const scope = and(latest(tx, input.orderPublicId), eq(attempt.publicId, input.publicId));
        const [failed] = await rows(tx).where(scope).limit(1);
        if (!failed || !retryCandidate(failed)) throw unavailable();
        // Keep the original job lock ahead of the file and copy locks.
        if (!await services.jobAdmin.canReplaceFailedOutboxJob(failed.jobPublicId, ORDER_FILE_COPY_JOB, tx)) throw unavailable();
        let source;
        try {
          source = await services.files.getOrderFileCopySource(failed.filePublicId, tx);
          if (source.orderPublicId !== input.orderPublicId) throw unavailable();
          if (isAutomationOrigin(failed.correlationId) && (source.visibility !== "customer_visible" || !source.currentVersion)) throw unavailable();
          // Open to prove the local object exists without rehashing large content under the job/order locks.
          // The worker independently verifies size and SHA-256 before trying any remote write.
          (await storage.get(source.storageKey)).destroy();
        } catch { throw unavailable(); }
        const [copy] = await tx.select().from(storageFileCopies).where(and(eq(storageFileCopies.filePublicId, source.filePublicId),
          eq(storageFileCopies.connectionPublicId, failed.connectionPublicId))).limit(1).for("update");
        const [current] = await rows(tx).where(scope).limit(1);
        if (!copy || copy.state !== "failed" || copy.reasonCode !== failed.errorCode || !current) throw unavailable();
        await assertDestination(copy.connectionPublicId, tx, copy.destinationVersion);
        const correlationId = isAutomationOrigin(failed.correlationId) ? (failed.correlationId ?? undefined) : requestId;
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
