/**
 * Knowledge attachment rows whose private object is absent from storage.
 *
 * Two callers share the removal (LD-P2, LD-P4b):
 *  - restore of a `/1` archive (continuity.ts) removes them from the restored copy;
 *  - the operator script `scripts/ops/backup/knowledge-orphans.ts` removes them from the live database, so that a
 *    backup refused with MISSING_STORAGE_OBJECT for `knowledge_article_attachments` can complete again.
 *
 * The removal deletes the download tickets that name the rows first, then the rows, in one transaction.
 *
 * The scan and the apply path below are used by the script. Rules (LD-P4b):
 *  - dry run by default; apply only with an explicit flag plus a typed confirmation that includes the count;
 *  - only ABSENT objects are removed; a present object whose size or SHA-256 differs is reported and kept;
 *  - apply is refused unless storage is proved reachable (see `proveStorageReachable`);
 *  - any stat error other than "not found" is a refusal, never counted as absent;
 *  - output and logs carry attachment / article public ids and slugs, never the storage key or the file name.
 */
import { lstat } from "node:fs/promises";
import type { AuditEmitter, Clock, Logger, ObjectStorage } from "../../core/types.js";

/** The part of a mysql2 connection both callers use (PoolConnection and Connection both satisfy it). */
export interface KnowledgeOrphanConnection {
  query(sql: string, values?: unknown): Promise<[unknown, unknown]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

const REMOVAL_BATCH = 500;

/**
 * Removes the given knowledge attachment rows and the download tickets that name them, tickets first, in one
 * transaction. Returns the rows removed per table.
 */
export async function removeKnowledgeAttachmentsWithoutObjects(
  conn: KnowledgeOrphanConnection,
  missing: readonly { id: number }[],
  tableSet: ReadonlySet<string>,
): Promise<{ attachments: number; tickets: number }> {
  const ids = missing.map((m) => m.id);
  let attachments = 0;
  let tickets = 0;
  await conn.beginTransaction();
  try {
    for (let i = 0; i < ids.length; i += REMOVAL_BATCH) {
      const batch = ids.slice(i, i + REMOVAL_BATCH);
      if (tableSet.has("knowledge_attachment_tickets")) {
        const [t] = await conn.query("DELETE FROM `knowledge_attachment_tickets` WHERE attachment_id IN (?)", [batch]);
        tickets += (t as { affectedRows: number }).affectedRows;
      }
      const [a] = await conn.query("DELETE FROM `knowledge_article_attachments` WHERE id IN (?)", [batch]);
      attachments += (a as { affectedRows: number }).affectedRows;
    }
    await conn.commit();
  } catch (error) {
    await conn.rollback().catch(() => undefined);
    throw error;
  }
  return { attachments, tickets };
}

/* ------------------------------------------------------------------------------------------------ operator script */

export const KNOWLEDGE_ORPHANS_EVENT = "backup.knowledge_orphans.removed";
export const KNOWLEDGE_ORPHANS_REFUSED_EVENT = "backup.knowledge_orphans.refused";
export const KNOWLEDGE_ORPHANS_REASON = "KNOWLEDGE_ATTACHMENTS_WITHOUT_OBJECTS";
/** Article public ids kept in the audit attribute (the report lists every row). */
export const KNOWLEDGE_ORPHANS_AUDIT_ARTICLE_CAP = 4;
/** Objects of other tables probed, per table, when no knowledge attachment is present to prove storage. */
const WITNESS_PROBES_PER_TABLE = 10;

export class KnowledgeOrphansRefusal extends Error {
  constructor(
    readonly reasonCode: string,
    readonly safeMessage: string,
    readonly detail: Record<string, string | number> = {},
  ) {
    super(reasonCode);
    this.name = "KnowledgeOrphansRefusal";
  }
}

export interface KnowledgeOrphanRow {
  attachmentPublicId: string;
  articlePublicId: string;
  articleSlug: string;
  softDeleted: boolean;
}

export interface StorageReachabilityProof {
  /** The storage root was lstat-ed: exists, is a directory, is not a symlink. */
  root: "directory";
  /** How presence was proved: a referenced object that is present with its recorded size and SHA-256. */
  witnessTable: string;
  witnessRecordPublicId: string;
  method: string;
}

export interface KnowledgeOrphansReport {
  mode: "dry_run" | "apply";
  /** Knowledge attachment rows checked (soft-deleted included). */
  checked: number;
  /** Rows whose object is absent: the rows the apply removes. */
  absent: KnowledgeOrphanRow[];
  /** Rows whose object is present but altered (size or SHA-256 differs): reported, never removed. */
  altered: KnowledgeOrphanRow[];
  storage: { reachable: true; proof: StorageReachabilityProof } | { reachable: false; reasonCode: string; detail: string };
  applied: { attachmentsRemoved: number; ticketsRemoved: number } | null;
  nextStep: string;
}

export interface KnowledgeOrphansDeps {
  conn: KnowledgeOrphanConnection;
  storage: ObjectStorage;
  /** `RP_STORAGE_DIR` — the root checked by point 1 of the reachability proof. */
  storageDir: string;
  audit: AuditEmitter;
  logger: Logger;
  clock: Clock;
}

interface ScannedRow extends KnowledgeOrphanRow {
  id: number;
}

function errnoCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "UNKNOWN";
}

/** stat that turns any error into a refusal; `null` (absent) only comes from the storage's own ENOENT handling. */
async function statOrRefuse(storage: ObjectStorage, key: string, table: string) {
  try {
    return await storage.stat(key);
  } catch (error) {
    throw new KnowledgeOrphansRefusal(
      "STORAGE_STAT_FAILED",
      `A storage object of ${table} could not be checked (${errnoCode(error)}); nothing is counted as absent and nothing is removed.`,
      { table, errno: errnoCode(error) },
    );
  }
}

/** Point 1: the storage root exists, is a directory and is not a symlink. */
async function checkStorageRoot(storageDir: string): Promise<void> {
  let st;
  try {
    st = await lstat(storageDir);
  } catch (error) {
    const code = errnoCode(error);
    throw new KnowledgeOrphansRefusal(
      code === "ENOENT" ? "STORAGE_ROOT_MISSING" : "STORAGE_ROOT_UNREADABLE",
      `The storage root (RP_STORAGE_DIR) could not be read (${code}).`,
      { errno: code },
    );
  }
  if (st.isSymbolicLink()) {
    throw new KnowledgeOrphansRefusal("STORAGE_ROOT_SYMLINK", "The storage root (RP_STORAGE_DIR) is a symbolic link; refused.");
  }
  if (!st.isDirectory()) {
    throw new KnowledgeOrphansRefusal("STORAGE_ROOT_NOT_DIRECTORY", "The storage root (RP_STORAGE_DIR) is not a directory.");
  }
}

async function tableNames(conn: KnowledgeOrphanConnection): Promise<Set<string>> {
  const [rows] = await conn.query(
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()",
  );
  return new Set((rows as { name: string }[]).map((r) => r.name));
}

async function scan(deps: KnowledgeOrphansDeps): Promise<{ checked: number; absent: ScannedRow[]; altered: ScannedRow[]; present: ScannedRow | null }> {
  const absent: ScannedRow[] = [];
  const altered: ScannedRow[] = [];
  let present: ScannedRow | null = null;
  let checked = 0;
  let after = 0;
  for (;;) {
    const [rows] = await deps.conn.query(
      "SELECT a.id, a.public_id AS publicId, a.storage_key AS storageKey, a.byte_size AS byteSize, a.sha256, " +
        "a.deleted_at AS deletedAt, ar.public_id AS articlePublicId, ar.slug AS articleSlug " +
        "FROM `knowledge_article_attachments` a JOIN `knowledge_articles` ar ON ar.id = a.article_id " +
        "WHERE a.id > ? ORDER BY a.id ASC LIMIT 500",
      [after],
    );
    const page = rows as {
      id: number; publicId: string; storageKey: string; byteSize: number | string; sha256: string;
      deletedAt: Date | null; articlePublicId: string; articleSlug: string;
    }[];
    if (page.length === 0) break;
    for (const r of page) {
      checked += 1;
      after = Number(r.id);
      const row: ScannedRow = {
        id: Number(r.id),
        attachmentPublicId: r.publicId,
        articlePublicId: r.articlePublicId,
        articleSlug: r.articleSlug,
        softDeleted: r.deletedAt !== null,
      };
      const st = await statOrRefuse(deps.storage, r.storageKey, "knowledge_article_attachments");
      if (!st) absent.push(row);
      else if (st.size !== Number(r.byteSize) || st.sha256 !== r.sha256) altered.push(row);
      else present ??= row;
    }
  }
  return { checked, absent, altered, present };
}

/**
 * Points 2 and 3 (point 1, the root, is checked before the scan; point 4, stat errors, everywhere via statOrRefuse):
 * storage is really there. The code has no install marker, so presence is proved by one referenced
 * object that is present with its recorded size and SHA-256: first a knowledge attachment found present by the scan,
 * otherwise up to WITNESS_PROBES_PER_TABLE objects each of order_files, platform_presentation_images and completed
 * backup archives. When none of them is present — every probed object of every table absent, or no object to probe —
 * the apply is refused (the dry run reports it): it would otherwise delete rows because the disk is not mounted.
 */
async function proveStorageReachable(
  deps: KnowledgeOrphansDeps,
  present: ScannedRow | null,
  absentKnowledge: number,
): Promise<StorageReachabilityProof> {
  const method = "storage root lstat (directory, not a symlink) and one referenced object present with its recorded size and SHA-256";
  if (present) {
    return { root: "directory", witnessTable: "knowledge_article_attachments", witnessRecordPublicId: present.attachmentPublicId, method };
  }
  const tables = await tableNames(deps.conn);
  const candidates: { table: string; sql: string }[] = [
    {
      table: "order_files",
      sql: "SELECT public_id AS publicId, storage_key AS storageKey, byte_size AS size, sha256 FROM `order_files` WHERE purged_at IS NULL ORDER BY id DESC LIMIT ?",
    },
    {
      table: "platform_presentation_images",
      sql: "SELECT public_id AS publicId, storage_key AS storageKey, byte_size AS size, sha256 FROM `platform_presentation_images` WHERE deleted_at IS NULL ORDER BY id DESC LIMIT ?",
    },
    {
      table: "backup_archives",
      sql: "SELECT public_id AS publicId, storage_key AS storageKey, encrypted_size_bytes AS size, archive_sha256 AS sha256 FROM `backup_archives` WHERE state = 'completed' AND purged_at IS NULL AND storage_key IS NOT NULL ORDER BY id DESC LIMIT ?",
    },
  ];
  // The knowledge rows the scan found absent were probed too.
  let probed = absentKnowledge;
  for (const c of candidates) {
    if (!tables.has(c.table)) continue;
    const [rows] = await deps.conn.query(c.sql, [WITNESS_PROBES_PER_TABLE]);
    for (const r of rows as { publicId: string; storageKey: string; size: number | string; sha256: string }[]) {
      probed += 1;
      const st = await statOrRefuse(deps.storage, r.storageKey, c.table);
      if (st && st.size === Number(r.size) && st.sha256 === r.sha256) {
        return { root: "directory", witnessTable: c.table, witnessRecordPublicId: r.publicId, method };
      }
    }
  }
  if (probed > 0) {
    throw new KnowledgeOrphansRefusal(
      "STORAGE_OBJECTS_ALL_ABSENT",
      "No referenced object of any table is present in storage; the storage directory is probably not mounted or is the wrong one. Nothing is removed.",
      { probed },
    );
  }
  throw new KnowledgeOrphansRefusal(
    "STORAGE_PRESENCE_UNPROVEN",
    "No referenced object is present to prove the storage directory is the right one (no present knowledge attachment, order file, presentation image or completed backup). Nothing is removed; upload any file through the application and run the script again.",
  );
}

function publicRow(r: ScannedRow): KnowledgeOrphanRow {
  return { attachmentPublicId: r.attachmentPublicId, articlePublicId: r.articlePublicId, articleSlug: r.articleSlug, softDeleted: r.softDeleted };
}

export function confirmationPhrase(count: number): string {
  return `REMOVE ${String(count)}`;
}

/**
 * Dry run (default) or apply. `confirm` is asked only on apply, after the scan and the reachability proof, with the
 * count; it must return exactly `confirmationPhrase(count)`.
 */
export async function runKnowledgeOrphans(
  deps: KnowledgeOrphansDeps,
  options: { apply: boolean; confirm?: (count: number) => Promise<string> },
): Promise<KnowledgeOrphansReport> {
  const mode = options.apply ? "apply" : "dry_run";
  const log = (msg: string, fields: Record<string, unknown>) => deps.logger.info(msg, { operation: "knowledge_orphans", mode, ...fields });
  let first: Awaited<ReturnType<typeof scan>>;
  try {
    // Point 1 first: a missing or substituted root is reported as such, before any object is looked at.
    await checkStorageRoot(deps.storageDir);
    first = await scan(deps);
  } catch (error) {
    if (error instanceof KnowledgeOrphansRefusal) {
      deps.logger.warn("knowledge attachment clean-up refused", { operation: "knowledge_orphans", mode, reason_code: error.reasonCode, ...error.detail });
      if (options.apply) await recordRefusal(deps, error.reasonCode);
    }
    throw error;
  }
  log("knowledge attachment scan completed", { checked: first.checked, absent: first.absent.length, altered: first.altered.length });

  let storage: KnowledgeOrphansReport["storage"];
  try {
    storage = { reachable: true, proof: await proveStorageReachable(deps, first.present, first.absent.length + first.altered.length) };
  } catch (error) {
    if (!(error instanceof KnowledgeOrphansRefusal)) throw error;
    storage = { reachable: false, reasonCode: error.reasonCode, detail: error.safeMessage };
    deps.logger.warn("knowledge attachment clean-up: storage not proved reachable", { operation: "knowledge_orphans", mode, reason_code: error.reasonCode, ...error.detail });
    if (options.apply) {
      await recordRefusal(deps, error.reasonCode);
      throw error;
    }
  }

  const base: KnowledgeOrphansReport = {
    mode,
    checked: first.checked,
    absent: first.absent.map(publicRow),
    altered: first.altered.map(publicRow),
    storage,
    applied: null,
    nextStep:
      first.absent.length === 0
        ? "Nothing to remove."
        : storage.reachable
          ? `Run again with --apply and type ${confirmationPhrase(first.absent.length)} to remove the rows listed in absent, then run a new backup.`
          : "Fix storage first (see storage.detail); nothing can be removed while storage is not proved reachable.",
  };
  if (!options.apply || first.absent.length === 0) return base;

  const typed = options.confirm ? (await options.confirm(first.absent.length)).trim() : "";
  if (typed !== confirmationPhrase(first.absent.length)) {
    await recordRefusal(deps, "CONFIRMATION_MISMATCH");
    throw new KnowledgeOrphansRefusal("CONFIRMATION_MISMATCH", `Confirmation did not match "${confirmationPhrase(first.absent.length)}"; nothing removed.`);
  }

  // The application may be running: check the confirmed rows again and remove only those still absent. If the set
  // changed since the count was confirmed, refuse rather than remove a different number of rows.
  const still: ScannedRow[] = [];
  for (const r of first.absent) {
    const [rows] = await deps.conn.query(
      "SELECT storage_key AS storageKey FROM `knowledge_article_attachments` WHERE id = ?",
      [r.id],
    );
    const row = (rows as { storageKey: string }[])[0];
    if (!row) continue;
    if ((await statOrRefuse(deps.storage, row.storageKey, "knowledge_article_attachments")) === null) still.push(r);
  }
  if (still.length !== first.absent.length) {
    await recordRefusal(deps, "KNOWLEDGE_ORPHANS_CHANGED");
    throw new KnowledgeOrphansRefusal(
      "KNOWLEDGE_ORPHANS_CHANGED",
      "The rows without files changed after the count was confirmed; nothing removed. Run the dry run again.",
      { confirmed: first.absent.length, now: still.length },
    );
  }

  const tables = await tableNames(deps.conn);
  const removed = await removeKnowledgeAttachmentsWithoutObjects(deps.conn, still, tables);
  const articleIds = [...new Set(still.map((r) => r.articlePublicId))].sort();
  log("knowledge attachment rows without files removed", {
    attachments_removed: removed.attachments,
    tickets_removed: removed.tickets,
    articles_affected: articleIds.length,
  });
  try {
    await deps.audit.record({
      category: "backup",
      eventName: KNOWLEDGE_ORPHANS_EVENT,
      action: "delete",
      outcome: "completed",
      severity: "WARN",
      reasonCode: KNOWLEDGE_ORPHANS_REASON,
      actor: { role: "system" },
      resource: { type: "knowledge_attachment" },
      safeCounts: {
        knowledge_attachments_removed: removed.attachments,
        knowledge_attachment_tickets_removed: removed.tickets,
        knowledge_articles_affected: articleIds.length,
        knowledge_attachments_altered_kept: first.altered.length,
      },
      attributes: {
        actor_type: "host-operator",
        storage_witness_table: storage.reachable ? storage.proof.witnessTable : "none",
        ...(articleIds.length > 0 ? { knowledge_article_ids: articleIds.slice(0, KNOWLEDGE_ORPHANS_AUDIT_ARTICLE_CAP).join(",") } : {}),
      },
    });
  } catch (error) {
    // The rows are already removed (committed); say so and fail the command so the operator sees it.
    deps.logger.error("knowledge attachment clean-up: audit write failed after removal", {
      operation: "knowledge_orphans",
      reason_code: "AUDIT_WRITE_FAILED",
      attachments_removed: removed.attachments,
      errorName: error instanceof Error ? error.name : "unknown",
    });
    throw new KnowledgeOrphansRefusal(
      "AUDIT_WRITE_FAILED",
      `${String(removed.attachments)} row(s) were removed but the audit event could not be written; record this removal manually.`,
      { attachments_removed: removed.attachments },
    );
  }
  return {
    ...base,
    applied: { attachmentsRemoved: removed.attachments, ticketsRemoved: removed.tickets },
    nextStep: "Run a new backup now (deploy/backup.sh or scripts/ops/backup/run-backup.ts) and check it completes.",
  };
}

async function recordRefusal(deps: KnowledgeOrphansDeps, reasonCode: string): Promise<void> {
  await deps.audit
    .record({
      category: "backup",
      eventName: KNOWLEDGE_ORPHANS_REFUSED_EVENT,
      action: "delete",
      outcome: "refused",
      severity: "WARN",
      reasonCode,
      actor: { role: "system" },
      resource: { type: "knowledge_attachment" },
      attributes: { actor_type: "host-operator" },
    })
    .catch((error: unknown) => {
      deps.logger.error("knowledge attachment clean-up: refusal audit write failed", {
        operation: "knowledge_orphans",
        reason_code: reasonCode,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    });
}
