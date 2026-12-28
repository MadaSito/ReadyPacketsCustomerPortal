/**
 * Increment 28.5 (R5): Per-file locking helpers — schema queries, FILE_LOCKED (409) guard,
 * transactional auto-lock on phase submission, and auto-unlock when an order moves back into a phase.
 *
 * Precedence invariant: every caller MUST check order-level write locks (legal hold, imported_read_only,
 * completed, canceled) BEFORE calling `assertFileNotLocked`. Order-level locks always win over FILE_LOCKED.
 */
import { and, asc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import { conflict } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { getRequestContext } from "../../core/requestContext.js";
import type { AuditEmitter, Clock, DbOrTx, Tx } from "../../core/types.js";
import { orderFileLocks, orderFiles, type FileLockSource } from "./schema.js";

/** Maximum files processed in a single manual phase-level lock/unlock bulk call. */
export const FILE_LOCK_BULK_CAP = 100;

export type OrderFileLockRow = typeof orderFileLocks.$inferSelect;

export interface FileLockInfo {
  locked: boolean;
  source: FileLockSource | null;
  lockedAt: string | null;
  lockedByUserId: number | null;
  stageKey: string | null;
}

export interface PhaseLockTarget {
  orderId: number;
  orderPublicId: string;
  stageKey?: string | null;
  statusKeys?: readonly string[];
  trigger: string;
  correlationId?: string;
}

export interface AutoLockSummary {
  lockedCount: number;
  alreadyLockedCount: number;
  totalCount: number;
  correlationId: string;
}

export interface AutoUnlockSummary {
  unlockedCount: number;
  manualPreservedCount: number;
  correlationId: string;
}

export interface FileLockDeps {
  audit: AuditEmitter;
  clock: Clock;
}

export function toFileLockInfo(row: OrderFileLockRow | undefined): FileLockInfo {
  if (!row) return { locked: false, source: null, lockedAt: null, lockedByUserId: null, stageKey: null };
  return {
    locked: true,
    source: row.source,
    lockedAt: row.lockedAt.toISOString(),
    lockedByUserId: row.lockedByUserId ?? null,
    stageKey: row.stageKey ?? null,
  };
}

/**
 * Throws HTTP 409 (`FILE_LOCKED`) if the logical file has an active lock row on this order.
 * Call ONLY after order-level lock / legal hold / completed / canceled checks have passed.
 */
export async function assertFileNotLocked(
  handle: DbOrTx,
  orderId: number,
  logicalPublicId: string,
  options?: { forUpdate?: boolean },
): Promise<void> {
  const base = handle
    .select({ source: orderFileLocks.source })
    .from(orderFileLocks)
    .where(and(eq(orderFileLocks.orderId, orderId), eq(orderFileLocks.logicalPublicId, logicalPublicId)))
    .limit(1);
  const [row] = options?.forUpdate ? await base.for("update") : await base;
  if (row) throw conflict("FILE_LOCKED", "This file is locked and cannot be changed.");
}

/** Batch-loads lock rows for a set of logical file IDs on one order. */
export async function loadLocksForOrder(
  handle: DbOrTx,
  orderId: number,
  logicalPublicIds: readonly string[],
): Promise<Map<string, OrderFileLockRow>> {
  const unique = [...new Set(logicalPublicIds)];
  if (unique.length === 0) return new Map();
  const rows = await handle
    .select()
    .from(orderFileLocks)
    .where(and(eq(orderFileLocks.orderId, orderId), inArray(orderFileLocks.logicalPublicId, unique)));
  return new Map(rows.map((row) => [row.logicalPublicId, row]));
}

/**
 * Matches active, non-deleted, non-purged, non-derivative head files belonging to a phase.
 * Supports both format-3 (`stageKey`) and derived/format-2 (`statusKey` in `statusKeys`).
 */
export function phaseHeadFilePredicate(orderId: number, stageKey: string | null | undefined, statusKeys: readonly string[] | undefined): SQL | null {
  const keys = (statusKeys ?? []).filter((key) => key.length > 0);
  let phaseMatch: SQL | undefined;
  if (stageKey && keys.length > 0) {
    phaseMatch = or(eq(orderFiles.stageKey, stageKey), and(isNull(orderFiles.stageKey), inArray(orderFiles.statusKey, keys)));
  } else if (stageKey) {
    phaseMatch = eq(orderFiles.stageKey, stageKey);
  } else if (keys.length > 0) {
    phaseMatch = inArray(orderFiles.statusKey, keys);
  }
  if (!phaseMatch) return null;
  return and(
    eq(orderFiles.orderId, orderId),
    isNull(orderFiles.supersededAt),
    isNull(orderFiles.deletedAt),
    isNull(orderFiles.purgedAt),
    isNull(orderFiles.derivedFromPublicId),
    phaseMatch,
  )!;
}

function resolveCorrelationId(explicit: string | undefined, now: Date): string {
  return explicit ?? getRequestContext()?.correlationId ?? getRequestContext()?.requestId ?? ulid(now.getTime());
}

/**
 * R-28.5-1: Auto-lock all active head files of a submitted phase inside the SAME transaction as submission.
 * Source is `auto_submission`, actor is `system` (no step-up). Existing locks (`manual` or `auto_submission`)
 * are preserved and never downgraded. Emits per-file `file.locked` events plus one summary
 * `file.phase.auto_locked` event sharing `correlationId`.
 */
export async function autoLockPhaseFilesInTx(tx: Tx, deps: FileLockDeps, input: PhaseLockTarget): Promise<AutoLockSummary> {
  const now = deps.clock.now();
  const correlationId = resolveCorrelationId(input.correlationId, now);
  const predicate = phaseHeadFilePredicate(input.orderId, input.stageKey, input.statusKeys);
  if (!predicate) return { lockedCount: 0, alreadyLockedCount: 0, totalCount: 0, correlationId };

  const files = await tx
    .select({
      id: orderFiles.id,
      publicId: orderFiles.publicId,
      logicalPublicId: orderFiles.logicalPublicId,
      stageKey: orderFiles.stageKey,
    })
    .from(orderFiles)
    .where(predicate)
    .orderBy(asc(orderFiles.id))
    .for("update");

  if (files.length === 0) return { lockedCount: 0, alreadyLockedCount: 0, totalCount: 0, correlationId };

  const existingRows = await tx
    .select()
    .from(orderFileLocks)
    .where(
      and(
        eq(orderFileLocks.orderId, input.orderId),
        inArray(
          orderFileLocks.logicalPublicId,
          files.map((f) => f.logicalPublicId),
        ),
      ),
    )
    .for("update");
  const existing = new Set(existingRows.map((row) => row.logicalPublicId));

  let lockedCount = 0;
  let alreadyLockedCount = 0;
  const stageAttr = input.stageKey ?? input.statusKeys?.[0] ?? "unknown";

  for (const file of files) {
    if (existing.has(file.logicalPublicId)) {
      alreadyLockedCount += 1;
      continue;
    }
    await tx.insert(orderFileLocks).values({
      orderId: input.orderId,
      logicalPublicId: file.logicalPublicId,
      source: "auto_submission",
      stageKey: input.stageKey ?? file.stageKey ?? null,
      lockedByUserId: null,
      lockedAt: now,
      version: 1,
    });
    lockedCount += 1;
    await deps.audit.record(
      {
        category: "business",
        eventName: "file.locked",
        action: "lock",
        outcome: "completed",
        actor: { role: "system" },
        resource: { type: "file", publicId: file.publicId },
        correlationId,
        attributes: {
          order_public_id: input.orderPublicId,
          logical_public_id: file.logicalPublicId,
          source: "auto_submission",
          stage_key: file.stageKey ?? stageAttr,
          trigger: input.trigger,
        },
      },
      tx,
    );
  }

  if (lockedCount > 0 || input.trigger !== "status_transition") {
    await deps.audit.record(
      {
        category: "business",
        eventName: "file.phase.auto_locked",
        action: "lock",
        outcome: "completed",
        actor: { role: "system" },
        resource: { type: "order", publicId: input.orderPublicId },
        correlationId,
        attributes: {
          stage_key: stageAttr,
          trigger: input.trigger,
          locked_count: lockedCount,
          already_locked_count: alreadyLockedCount,
          total_count: files.length,
        },
      },
      tx,
    );
  }

  return { lockedCount, alreadyLockedCount, totalCount: files.length, correlationId };
}

/**
 * R-28.5-4: When an order moves BACK into a phase (or a phase is reopened so it becomes current again),
 * lift ONLY `auto_submission` locks on that phase's files inside the SAME transaction and audit.
 * `manual` locks remain untouched.
 */
export async function liftAutoSubmissionLocksInTx(tx: Tx, deps: FileLockDeps, input: PhaseLockTarget): Promise<AutoUnlockSummary> {
  const now = deps.clock.now();
  const correlationId = resolveCorrelationId(input.correlationId, now);
  const predicate = phaseHeadFilePredicate(input.orderId, input.stageKey, input.statusKeys);

  const phaseFiles = predicate
    ? await tx
        .select({
          publicId: orderFiles.publicId,
          logicalPublicId: orderFiles.logicalPublicId,
          stageKey: orderFiles.stageKey,
        })
        .from(orderFiles)
        .where(predicate)
        .orderBy(asc(orderFiles.id))
        .for("update")
    : [];

  const fileByLogical = new Map(phaseFiles.map((f) => [f.logicalPublicId, f]));
  const logicalIds = [...fileByLogical.keys()];

  const lockFilters: SQL[] = [];
  if (logicalIds.length > 0) lockFilters.push(inArray(orderFileLocks.logicalPublicId, logicalIds));
  if (input.stageKey) lockFilters.push(eq(orderFileLocks.stageKey, input.stageKey));
  if (lockFilters.length === 0) return { unlockedCount: 0, manualPreservedCount: 0, correlationId };

  const lockRows = await tx
    .select()
    .from(orderFileLocks)
    .where(and(eq(orderFileLocks.orderId, input.orderId), lockFilters.length === 1 ? lockFilters[0]! : or(...lockFilters)!))
    .for("update");

  if (lockRows.length === 0) return { unlockedCount: 0, manualPreservedCount: 0, correlationId };

  const autoRows = lockRows.filter((row) => row.source === "auto_submission");
  const manualPreservedCount = lockRows.filter((row) => row.source === "manual").length;

  if (autoRows.length === 0 && manualPreservedCount === 0) {
    return { unlockedCount: 0, manualPreservedCount: 0, correlationId };
  }

  const stageAttr = input.stageKey ?? input.statusKeys?.[0] ?? "unknown";
  let unlockedCount = 0;

  for (const row of autoRows) {
    await tx
      .delete(orderFileLocks)
      .where(and(eq(orderFileLocks.orderId, input.orderId), eq(orderFileLocks.logicalPublicId, row.logicalPublicId)));
    unlockedCount += 1;
    const head = fileByLogical.get(row.logicalPublicId);
    await deps.audit.record(
      {
        category: "business",
        eventName: "file.unlocked",
        action: "unlock",
        outcome: "completed",
        actor: { role: "system" },
        resource: { type: "file", publicId: head?.publicId ?? row.logicalPublicId },
        correlationId,
        attributes: {
          order_public_id: input.orderPublicId,
          logical_public_id: row.logicalPublicId,
          previous_source: "auto_submission",
          stage_key: row.stageKey ?? head?.stageKey ?? stageAttr,
          trigger: input.trigger,
        },
      },
      tx,
    );
  }

  if (unlockedCount > 0 || manualPreservedCount > 0) {
    await deps.audit.record(
      {
        category: "business",
        eventName: "file.phase.auto_unlocked",
        action: "unlock",
        outcome: "completed",
        actor: { role: "system" },
        resource: { type: "order", publicId: input.orderPublicId },
        correlationId,
        attributes: {
          stage_key: stageAttr,
          trigger: input.trigger,
          unlocked_count: unlockedCount,
          manual_preserved_count: manualPreservedCount,
        },
      },
      tx,
    );
  }

  return { unlockedCount, manualPreservedCount, correlationId };
}
