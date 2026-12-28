/**
 * Increment 18 (R5-R7, R27-R29) — a customer removes an own upload from the open phase before submitting it.
 *
 * Rules (all must hold; the list's `canRemove` uses the same predicate without locks, advisory only):
 *  - customer session with write access (viewer refused read-only); staff use `files.remove`;
 *  - symmetry: that same user could upload to that same phase right now (orders `customerRemovalWindow`: order row
 *    FOR UPDATE through the write policy, format 3 only, current phase, working state, not submitted or locked, order
 *    not locked or under legal hold, not in the trash; plus the order gates for `upload`);
 *  - the file: uploaded by that user (never the order owner as such), category supporting / intake_attachment, the
 *    same order and phase, customer-visible, not deleted, not superseded, not a derived audio id; every version of a
 *    document chain uploaded by that user in that phase; created after the phase's latest submission / review (R28).
 *
 * Lock order (R27, same as uploads and customerStepTx): order row → (session check) → progress row → file chain and
 * derivatives FOR UPDATE; every condition is re-checked after the locks. Cloud copies are never touched: the copy
 * workers refuse a deleted source under the same order → file lock order (STORAGE_COPY_SOURCE_INACTIVE).
 *
 * Idempotency (R29): the key is scoped to the actor; the stored row binds order and file. A replay with the same key
 * returns the stored outcome; the key on another file, a repeat on a removed file, invisible and non-existent files
 * all give the same not-found answer (no ALREADY_REMOVED for customers, no existence oracle).
 */
import { and, count, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { DomainError, notFound } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { AuditEventInput, SessionPrincipal, Tx } from "../../core/types.js";
import { assertFileNotLocked } from "./locks.js";
import { fileDownloadTickets, filePlaybackGrants, orderFileCustomerRemovals, orderFiles, type ExternalCopyRetained } from "./schema.js";

type FileRow = typeof orderFiles.$inferSelect;

/** Per-order cap on customer-removed files that are not purged yet (R29), and the per-user rate (R6). */
export const CUSTOMER_REMOVAL_MAX_FILES_PER_ORDER = 50;
export const CUSTOMER_REMOVAL_MAX_BYTES_PER_ORDER = 2 * 1024 * 1024 * 1024;
export const CUSTOMER_REMOVAL_MAX_PER_MINUTE = 20;
export const CUSTOMER_REMOVAL_IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,80}$/;

export const EARLIER_SUBMISSION_MESSAGE = "Files from an earlier submission can only be removed by our team.";
const removable = new Set(["supporting", "intake_attachment"]);

export interface RemovalWindow {
  orderId: number;
  orderPublicId: string;
  ownerUserId: number;
  statusKey: string;
  stageKey: string;
  removableAfter: Date | null;
  documents: boolean;
  audio: boolean;
}

export type RemovalRefusal = "not_found" | "not_removable" | "earlier_submission";
/** Advisory reason for the client (R28 earlier submission, R29 per-order cap, 28.5 locked); other refusals give no reason. */
export type RemoveBlockedReason = "earlier_submission" | "removal_limit" | "locked" | null;

/**
 * The part of the predicate that needs only the file row (L1): run before any order or phase check, so a deleted,
 * purged or staff-only id gives the uniform not-found answer whatever the phase state.
 */
export function fileOnlyRefusal(file: FileRow, actorUserId: number): RemovalRefusal | null {
  if (file.purgedAt || file.deletedAt || file.visibility !== "customer_visible") return "not_found";
  if (file.uploadedByUserId !== actorUserId || file.derivedFromPublicId || file.supersededAt || !removable.has(file.category)) return "not_removable";
  return null;
}

/**
 * The one predicate (R7, R27). `chain` = every unpurged version row of the file's logical document (including the
 * file itself); derivatives are not part of it. Pure: callers pass rows they read (locked for the mutation).
 */
export function customerRemovalVerdict(input: { file: FileRow; chain: readonly FileRow[]; actorUserId: number; window: RemovalWindow }): RemovalRefusal | null {
  const { file, chain, actorUserId, window } = input;
  if (file.orderId !== window.orderId || file.orderPublicId !== window.orderPublicId || file.ownerUserId !== window.ownerUserId) return "not_found";
  const own = fileOnlyRefusal(file, actorUserId);
  if (own) return own;
  if (file.stageKey !== window.stageKey) return "not_removable";
  if (!(file.contentType.startsWith("audio/") ? window.audio : window.documents)) return "not_removable";
  const versions = chain.some((row) => row.id === file.id) ? chain : [...chain, file];
  for (const row of versions) {
    if (row.uploadedByUserId !== actorUserId || row.orderId !== file.orderId || row.stageKey !== file.stageKey ||
      row.visibility !== "customer_visible" || !removable.has(row.category) || row.derivedFromPublicId) return "not_removable";
  }
  if (window.removableAfter && versions.some((row) => row.createdAt.getTime() <= window.removableAfter!.getTime())) return "earlier_submission";
  return null;
}

export function refusalError(refusal: RemovalRefusal): DomainError {
  if (refusal === "not_found") return notFound("FILE_NOT_FOUND");
  if (refusal === "earlier_submission") return new DomainError("FORBIDDEN", "FILE_EARLIER_SUBMISSION", EARLIER_SUBMISSION_MESSAGE);
  return new DomainError("FORBIDDEN", "FILE_NOT_REMOVABLE", "This file can't be removed here.");
}

export interface CustomerRemovalResult {
  filePublicId: string;
  removedAt: Date;
}

export interface CustomerRemovalDeps {
  clock: { now(): Date };
  audit: { record(event: AuditEventInput, tx?: Tx): Promise<unknown> };
  currentTx<T>(run: (tx: Tx) => Promise<T>): Promise<T>;
  requireFull(principal: SessionPrincipal): void;
  requireCurrent(principal: SessionPrincipal, tx: Tx): Promise<unknown>;
  retentionDays(tx: Tx): Promise<number>;
  publicIdShape(value: string): boolean;
  /** Orders: the removal window (throws the upload-equivalent refusals); null when the port is absent. */
  window(input: { orderPublicId: string; actor: SessionPrincipal; stageKey: string }, tx: Tx): Promise<RemovalWindow | null>;
  /** Orders: the order-level gates for an upload (agreement, acceptance). */
  assertMayUpload(input: { orderId: number; actor: SessionPrincipal; statusKey: string }, tx: Tx): Promise<void>;
  /** Orders: may this principal still read the order (replay)? Throws not-found otherwise. */
  assertCanReadOrderById(principal: SessionPrincipal, orderId: number, tx: Tx): Promise<{ ownerUserId: number }>;
  /** Storage: "true" when a cloud copy exists, "unknown" while one is in flight; absent port → "unknown". */
  externalCopyState?(filePublicId: string, tx: Tx): Promise<ExternalCopyRetained>;
  recordDenied(principal: SessionPrincipal, filePublicId: string, error: unknown): Promise<void>;
  /** Increment 21 (R21): is this row the version customers see? */
  isCustomerVersion(file: FileRow, tx: Tx): Promise<boolean>;
  /** Increment 21 (R21): logical files (of `logicalPublicIds`) whose customer version staff chose; never customer-removable. */
  pinnedLogicalIds(logicalPublicIds: readonly string[], tx: Tx): Promise<Set<string>>;
}

/**
 * Per-order usage for the R29 cap (L3): files removed by a customer and still deleted, not purged. A file restored by
 * staff and removed again has several rows; it counts once, with the bytes of its latest removal.
 */
export async function customerRemovalUsage(orderId: number, tx: Tx): Promise<{ files: number; bytes: number }> {
  const latest = tx.select({ fileId: orderFileCustomerRemovals.fileId, id: sql<number>`MAX(${orderFileCustomerRemovals.id})`.as("latest_id") })
    .from(orderFileCustomerRemovals).where(eq(orderFileCustomerRemovals.orderId, orderId))
    .groupBy(orderFileCustomerRemovals.fileId).as("latest_removal");
  const [row] = await tx.select({ files: count(), bytes: sql<string>`COALESCE(SUM(${orderFileCustomerRemovals.removedBytes}), 0)` })
    .from(latest)
    .innerJoin(orderFileCustomerRemovals, eq(orderFileCustomerRemovals.id, latest.id))
    .innerJoin(orderFiles, eq(orderFiles.id, orderFileCustomerRemovals.fileId))
    .where(and(eq(orderFiles.orderId, orderId), isNotNull(orderFiles.deletedAt), isNull(orderFiles.purgedAt)));
  return { files: row?.files ?? 0, bytes: Number(row?.bytes ?? 0) };
}

const deadlock = (error: unknown) => {
  const cause = (error as { cause?: { errno?: number; code?: string } } | null)?.cause ?? (error as { errno?: number; code?: string } | null);
  return cause?.errno === 1213 || cause?.code === "ER_LOCK_DEADLOCK" || /ER_LOCK_DEADLOCK|Deadlock found/u.test(String((error as { message?: unknown })?.message ?? ""));
};

export function createCustomerRemoval(deps: CustomerRemovalDeps) {
  const day = 24 * 60 * 60 * 1000;

  async function storedOutcome(principal: SessionPrincipal, input: { orderPublicId: string; filePublicId: string; idempotencyKey: string }, tx: Tx) {
    const query = tx.select({ removal: orderFileCustomerRemovals, filePublicId: orderFiles.publicId, orderPublicId: orderFiles.orderPublicId })
      .from(orderFileCustomerRemovals).innerJoin(orderFiles, eq(orderFiles.id, orderFileCustomerRemovals.fileId))
      .where(and(eq(orderFileCustomerRemovals.actorUserId, principal.userId), eq(orderFileCustomerRemovals.idempotencyKey, input.idempotencyKey)))
      .limit(1);
    // Plain read (L2): a locking read on a missing key takes a gap lock and can deadlock parallel removals.
    // A concurrent same-key insert is caught by the unique index (duplicate-entry path below).
    const [stored] = await query;
    if (!stored) return null;
    // The key on another file or order: the same answer as a file that does not exist.
    if (stored.filePublicId !== input.filePublicId || stored.orderPublicId !== input.orderPublicId) throw notFound("FILE_NOT_FOUND");
    await deps.assertCanReadOrderById(principal, stored.removal.orderId, tx);
    return { filePublicId: stored.filePublicId, removedAt: stored.removal.removedAt } satisfies CustomerRemovalResult;
  }

  async function removeInTx(principal: SessionPrincipal, input: { orderPublicId: string; filePublicId: string; idempotencyKey: string }, tx: Tx): Promise<CustomerRemovalResult> {
    const replay = await storedOutcome(principal, input, tx);
    if (replay) return replay;
    const [initial] = await tx.select().from(orderFiles).where(eq(orderFiles.publicId, input.filePublicId)).limit(1);
    if (!initial || initial.orderPublicId !== input.orderPublicId || !initial.stageKey) throw notFound("FILE_NOT_FOUND");
    // L1: file-only conditions first. Not-found ones answer before anything about the order or phase is revealed;
    // "not removable" only once the actor is shown to read the order (otherwise it would confirm the id exists).
    const early = fileOnlyRefusal(initial, principal.userId);
    if (early === "not_found") throw notFound("FILE_NOT_FOUND");
    const readable = await deps.assertCanReadOrderById(principal, initial.orderId, tx);
    if (readable.ownerUserId !== initial.ownerUserId) throw notFound("FILE_NOT_FOUND");
    if (early) throw refusalError(early);
    // Increment 21: a row customers do not see is not found; a file whose customer version staff chose is not removable.
    if (!(await deps.isCustomerVersion(initial, tx))) throw notFound("FILE_NOT_FOUND");
    if ((await deps.pinnedLogicalIds([initial.logicalPublicId], tx)).size) throw refusalError("not_removable");
    // 1. Order row FOR UPDATE (write policy, symmetry gate) and the phase progress row.
    const window = await deps.window({ orderPublicId: input.orderPublicId, actor: principal, stageKey: initial.stageKey }, tx);
    if (!window) throw notFound("FILE_NOT_FOUND");
    // 2. Session still current under the order lock.
    await deps.requireCurrent(principal, tx);
    await deps.assertMayUpload({ orderId: window.orderId, actor: principal, statusKey: window.statusKey }, tx);
    // A concurrent first request with the same key finished while we waited for the order lock.
    const raced = await storedOutcome(principal, input, tx);
    if (raced) return raced;
    // 3. File, its version chain and derivatives FOR UPDATE; re-check everything after the locks.
    const [file] = await tx.select().from(orderFiles).where(eq(orderFiles.publicId, input.filePublicId)).limit(1).for("update");
    if (!file) throw notFound("FILE_NOT_FOUND");
    const chain = await tx.select().from(orderFiles).where(and(eq(orderFiles.logicalPublicId, file.logicalPublicId),
      eq(orderFiles.orderId, file.orderId), isNull(orderFiles.purgedAt), isNull(orderFiles.derivedFromPublicId)))
      .orderBy(orderFiles.id).for("update");
    const refusal = customerRemovalVerdict({ file, chain, actorUserId: principal.userId, window });
    if (refusal) throw refusalError(refusal);
    if (!(await deps.isCustomerVersion(file, tx))) throw notFound("FILE_NOT_FOUND");
    if ((await deps.pinnedLogicalIds([file.logicalPublicId], tx)).size) throw refusalError("not_removable");
    await assertFileNotLocked(tx, file.orderId, file.logicalPublicId, { forUpdate: true });
    const versionIds = chain.map((row) => row.publicId);
    const derivatives = await tx.select().from(orderFiles).where(and(inArray(orderFiles.derivedFromPublicId, versionIds),
      eq(orderFiles.orderId, file.orderId), isNull(orderFiles.purgedAt))).orderBy(orderFiles.id).for("update");
    const now = deps.clock.now();
    // Durable per-user rate (R6) and the per-order cap on removed, not yet purged files (R29).
    const [recent] = await tx.select({ n: count() }).from(orderFileCustomerRemovals)
      .where(and(eq(orderFileCustomerRemovals.actorUserId, principal.userId), gt(orderFileCustomerRemovals.removedAt, new Date(now.getTime() - 60_000))));
    if ((recent?.n ?? 0) >= CUSTOMER_REMOVAL_MAX_PER_MINUTE) {
      throw new DomainError("RATE_LIMITED", "RATE_LIMITED", "Too many requests. Please wait before trying again.", { retryAfterSeconds: 60 });
    }
    const held = await customerRemovalUsage(window.orderId, tx);
    const affected = [...chain, ...derivatives];
    const bytes = affected.filter((row) => !row.deletedAt).reduce((sum, row) => sum + row.byteSize, 0);
    if (held.files + 1 > CUSTOMER_REMOVAL_MAX_FILES_PER_ORDER || held.bytes + bytes > CUSTOMER_REMOVAL_MAX_BYTES_PER_ORDER) {
      throw new DomainError("CONFLICT", "CUSTOMER_REMOVAL_LIMIT", "You have removed the maximum number of files on this order. Please contact us if you need to remove more.");
    }
    // The cloud copy is never touched; only whether one exists is recorded (true | false | unknown).
    let retained: ExternalCopyRetained = "false";
    for (const row of affected) {
      const state = deps.externalCopyState ? await deps.externalCopyState(row.publicId, tx).catch(() => "unknown" as const) : "unknown";
      if (state === "true") { retained = "true"; break; }
      if (state === "unknown") retained = "unknown";
    }
    const retentionDays = await deps.retentionDays(tx);
    const ids = affected.map((row) => row.id);
    await tx.update(orderFiles).set({ deletedAt: now, purgeAfter: new Date(now.getTime() + retentionDays * day) })
      .where(and(inArray(orderFiles.id, ids), isNull(orderFiles.deletedAt), isNull(orderFiles.purgedAt)));
    await tx.delete(fileDownloadTickets).where(inArray(fileDownloadTickets.fileId, ids));
    await tx.delete(filePlaybackGrants).where(inArray(filePlaybackGrants.fileId, ids));
    await tx.insert(orderFileCustomerRemovals).values({
      publicId: ulid(), orderId: window.orderId, fileId: chain.find((row) => !row.supersededAt)?.id ?? file.id, actorUserId: principal.userId,
      idempotencyKey: input.idempotencyKey, externalCopyRetained: retained, removedBytes: bytes, removedAt: now,
    });
    await deps.audit.record({
      category: "file", eventName: "file.removed", action: "delete", outcome: "completed",
      actor: { userId: principal.userId, role: principal.role },
      resource: { type: "file", publicId: file.publicId }, orderPublicId: window.orderPublicId,
      attributes: { removed_by: "customer", external_copy_retained: retained, stage_key: window.stageKey },
      safeCounts: { versions_removed: chain.length, derivatives_removed: derivatives.length },
    }, tx);
    return { filePublicId: file.publicId, removedAt: now };
  }

  return {
    async remove(principal: SessionPrincipal, input: { orderPublicId: string; filePublicId: string; idempotencyKey: string }): Promise<CustomerRemovalResult> {
      deps.requireFull(principal);
      if (principal.role !== "customer" || !deps.publicIdShape(input.orderPublicId) || !deps.publicIdShape(input.filePublicId) ||
        !CUSTOMER_REMOVAL_IDEMPOTENCY_KEY.test(input.idempotencyKey)) throw notFound("FILE_NOT_FOUND");
      try {
        try {
          return await deps.currentTx((tx) => removeInTx(principal, input, tx));
        } catch (error) {
          // L2: InnoDB picked this transaction as a deadlock victim (rolled back): one retry, then the error.
          if (!deadlock(error)) throw error;
          return await deps.currentTx((tx) => removeInTx(principal, input, tx));
        }
      } catch (error) {
        // A duplicate key from a concurrent request on another order: the uniform answer.
        if (!(error instanceof DomainError) && /Duplicate entry|ER_DUP_ENTRY/u.test(String((error as { message?: unknown })?.message ?? error))) {
          const replay = await deps.currentTx((tx) => storedOutcome(principal, input, tx)).catch(() => null);
          if (replay) return replay;
          throw notFound("FILE_NOT_FOUND");
        }
        await deps.recordDenied(principal, input.filePublicId, error);
        // Uniform not-found (R29): an unknown, trashed or unreadable order looks like an unknown file.
        if (error instanceof DomainError && error.code === "NOT_FOUND") throw notFound("FILE_NOT_FOUND");
        throw error;
      }
    },

    /**
     * Advisory `canRemove` for a customer's files.list page (R7): the same predicate, no extra locks (the page query
     * already holds the order row). `window` null = nothing is removable (not a customer, derived order, phase not open…).
     */
    async annotate<T extends FileRow>(principal: SessionPrincipal, rows: readonly T[], window: RemovalWindow | null, tx: Tx) {
      const out = new Map<number, { canRemove: boolean; removeBlockedReason: RemoveBlockedReason }>();
      const none = { canRemove: false, removeBlockedReason: null } as const;
      if (!window || principal.role !== "customer") {
        for (const row of rows) out.set(row.id, none);
        return out;
      }
      // Converted audio is listed as its derivative: the verdict (and the mutation) apply to the original.
      const derivedSources = [...new Set(rows.flatMap((row) => row.derivedFromPublicId ? [row.derivedFromPublicId] : []))];
      const sources = derivedSources.length ? await tx.select().from(orderFiles)
        .where(and(inArray(orderFiles.publicId, derivedSources), eq(orderFiles.orderId, window.orderId))) : [];
      const sourceOf = (row: FileRow) => row.derivedFromPublicId ? sources.find((entry) => entry.publicId === row.derivedFromPublicId) : row;
      const targets = rows.map(sourceOf).filter((row): row is FileRow => !!row && row.stageKey === window.stageKey);
      const logical = [...new Set(targets.map((row) => row.logicalPublicId))];
      const chains = logical.length ? await tx.select().from(orderFiles).where(and(inArray(orderFiles.logicalPublicId, logical),
        eq(orderFiles.orderId, window.orderId), isNull(orderFiles.purgedAt), isNull(orderFiles.derivedFromPublicId))) : [];
      const atCap = (await customerRemovalUsage(window.orderId, tx)).files >= CUSTOMER_REMOVAL_MAX_FILES_PER_ORDER;
      const pinned = logical.length ? await deps.pinnedLogicalIds(logical, tx) : new Set<string>();
      for (const row of rows) {
        const target = sourceOf(row);
        const verdict = !target || pinned.has(target.logicalPublicId) ? "not_found" : customerRemovalVerdict({ file: target,
          chain: chains.filter((entry) => entry.logicalPublicId === target.logicalPublicId), actorUserId: principal.userId, window });
        out.set(row.id, verdict === null ? { canRemove: !atCap, removeBlockedReason: atCap ? "removal_limit" : null }
          : verdict === "earlier_submission" ? { canRemove: false, removeBlockedReason: "earlier_submission" } : none);
      }
      return out;
    },

    /** Staff marker (R6): files of `orderId` removed by the customer (still removed). */
    async removedByCustomer(orderId: number, fileIds: readonly number[], tx: Tx): Promise<Set<number>> {
      if (!fileIds.length) return new Set();
      const rows = await tx.select({ fileId: orderFileCustomerRemovals.fileId }).from(orderFileCustomerRemovals)
        .where(and(eq(orderFileCustomerRemovals.orderId, orderId), inArray(orderFileCustomerRemovals.fileId, [...fileIds])));
      return new Set(rows.map((row) => row.fileId));
    },
  };
}
