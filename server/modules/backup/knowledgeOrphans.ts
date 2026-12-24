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
 *  - apply is refused unless storage is proved reachable (see `proveStorageReachable`: a files/ witness created no
 *    later than the oldest absent row, LD-P5), or — last resort — the operator asserts it (LD-P5c), which never
 *    replaces the root / files/ directory checks or the stat-error refusals;
 *  - the removal is preceded by a durable `attempted` audit event and refused if it cannot be written (N-P37);
 *  - any stat error other than "not found" is a refusal, never counted as absent;
 *  - output and logs carry attachment / article public ids and slugs, never the storage key or the file name.
 */
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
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
/** Objects of the other files/ tables probed, oldest first, per table, when no knowledge attachment is a witness. */
const WITNESS_PROBES_PER_TABLE = 20;
/** The storage namespace every knowledge attachment key lives in (`files/<32hex>`); witnesses come from it only (L-P36). */
export const KNOWLEDGE_STORAGE_NAMESPACE = "files";
/** The column "predates" is decided on, in every table (LD-P5a). */
export const WITNESS_ORDER_COLUMN = "created_at";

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

/** Mount of the storage directory, read from /proc/self/mountinfo (LD-P5c); null fields when it cannot be read. */
export interface StorageMountInfo {
  storageDir: string;
  mountPoint: string | null;
  source: string | null;
  fsType: string | null;
  /** `major:minor` of the filesystem holding the path (mountinfo field 3). */
  device: string | null;
  /**
   * Path inside that filesystem the mount shows (mountinfo field 4). Information only: it is not "/" inside the ops unit
   * (the storage dir is bind-mounted onto itself) and for a subdirectory of a separate volume.
   */
  root: string | null;
  /** `major:minor` of the "/" entry, for comparison. */
  rootFilesystemDevice: string | null;
  /**
   * L-P40: plain-words warnings. Inside the ops sandbox (ProtectSystem=strict, ReadWritePaths=storage) the storage
   * directory is itself a bind mount point, so the mount point alone says nothing; the device number does. Warns when
   * the device equals that of "/" (or the mount point is "/"), when no "/" entry is found, when lines cannot be parsed,
   * and when the mount cannot be determined at all.
   */
  warnings: string[];
  /** Set when the mount could not be determined, in plain words. */
  undetermined: string | null;
}

export type StorageReachabilityProof =
  | {
      kind: "witness";
      /** The storage root was lstat-ed: exists, is a directory, is not a symlink. */
      root: "directory";
      /** `<root>/files` was lstat-ed the same way. */
      namespace: "directory";
      /** A referenced files/ object present with its recorded size and SHA-256. */
      witnessTable: string;
      witnessRecordPublicId: string;
      witnessCreatedAt: string;
      /** `created_at` (UTC) of the oldest knowledge attachment row whose object is absent; null when none is absent. */
      oldestAbsentCreatedAt: string | null;
      /** The witness row was created no later than the oldest absent row (compared on `created_at`, all tables). */
      predatesOldestAbsent: boolean;
      comparedColumn: typeof WITNESS_ORDER_COLUMN;
      method: string;
    }
  | {
      kind: "operator_assertion";
      root: "directory";
      namespace: "directory";
      /** The refusal the assertion replaced (STORAGE_PRESENCE_UNPROVEN or STORAGE_OBJECTS_ALL_ABSENT). */
      replacedReasonCode: string;
      oldestAbsentCreatedAt: string | null;
      mount: StorageMountInfo;
      method: string;
    };

export interface KnowledgeOrphansReport {
  mode: "dry_run" | "apply";
  /** Knowledge attachment rows checked (soft-deleted included). */
  checked: number;
  /** Rows whose object is absent: the rows the apply removes. */
  absent: KnowledgeOrphanRow[];
  /** Rows whose object is present but altered (size or SHA-256 differs): reported, never removed. */
  altered: KnowledgeOrphanRow[];
  /**
   * N-P45: created_at of the oldest and newest absent row (UTC, ISO), so the operator can compare the dry run with
   * what they expect before applying; null when nothing is absent.
   */
  absentCreatedAt: { oldest: string; newest: string } | null;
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
  /** Contents of /proc/self/mountinfo (tests inject it); defaults to reading the file. */
  readMountInfo?: () => Promise<string>;
}

export interface KnowledgeOrphansOptions {
  apply: boolean;
  /** Asked on apply with the count; must return exactly `confirmationPhrase(count)`. */
  confirm?: (count: number) => Promise<string>;
  /**
   * LD-P5c, last resort, apply only: the operator asserts that RP_STORAGE_DIR is the mounted storage volume. Replaces
   * points 2 and 3 of the proof (the witness) only; the root and namespace checks and stat-error refusals still apply.
   */
  assertStorage?: boolean;
  /**
   * Asked after `confirm` when the assertion is used, with the mount read from /proc/self/mountinfo (the caller prints
   * it first); must return exactly `assertionPhrase(count, storageDir)`.
   */
  confirmAssertion?: (count: number, mount: StorageMountInfo) => Promise<string>;
}

interface ScannedRow extends KnowledgeOrphanRow {
  id: number;
  /** `created_at` as `YYYY-MM-DD HH:MM:SS.ffffff` (UTC; compares as text and binds back as a DATETIME). */
  createdAt: string;
}

function errnoCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "UNKNOWN";
}

const CREATED_AT_TEXT = (column: string) => `DATE_FORMAT(${column}, '%Y-%m-%d %H:%i:%s.%f')`;
const isoOf = (text: string) => `${text.replace(" ", "T").slice(0, 23)}Z`;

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

/**
 * Point 1: the storage root exists, is a directory and is not a symlink; and (N-P38) so does its `files` namespace
 * directory, checked here with lstat so that the script never makes the storage layer create it on a bare mount point.
 */
async function checkStorageRoot(storageDir: string): Promise<void> {
  const check = async (target: string, what: "ROOT" | "NAMESPACE", label: string) => {
    let st;
    try {
      st = await lstat(target);
    } catch (error) {
      const code = errnoCode(error);
      throw new KnowledgeOrphansRefusal(
        code === "ENOENT" ? `STORAGE_${what}_MISSING` : `STORAGE_${what}_UNREADABLE`,
        `${label} could not be read (${code}).`,
        { errno: code },
      );
    }
    if (st.isSymbolicLink()) throw new KnowledgeOrphansRefusal(`STORAGE_${what}_SYMLINK`, `${label} is a symbolic link; refused.`);
    if (!st.isDirectory()) throw new KnowledgeOrphansRefusal(`STORAGE_${what}_NOT_DIRECTORY`, `${label} is not a directory.`);
  };
  await check(storageDir, "ROOT", "The storage root (RP_STORAGE_DIR)");
  await check(
    path.join(storageDir, KNOWLEDGE_STORAGE_NAMESPACE),
    "NAMESPACE",
    `The ${KNOWLEDGE_STORAGE_NAMESPACE}/ directory under the storage root (where knowledge attachments are kept)`,
  );
}

async function tableNames(conn: KnowledgeOrphanConnection): Promise<Set<string>> {
  const [rows] = await conn.query(
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()",
  );
  return new Set((rows as { name: string }[]).map((r) => r.name));
}

interface ScanResult {
  checked: number;
  absent: ScannedRow[];
  altered: ScannedRow[];
  /** The OLDEST knowledge attachment found present (by created_at, then id). */
  oldestPresent: ScannedRow | null;
}

function absentCreatedAtRange(rows: readonly ScannedRow[]): KnowledgeOrphansReport["absentCreatedAt"] {
  if (rows.length === 0) return null;
  let oldest = rows[0]!.createdAt;
  let newest = oldest;
  for (const r of rows) {
    if (r.createdAt < oldest) oldest = r.createdAt;
    if (r.createdAt > newest) newest = r.createdAt;
  }
  return { oldest: isoOf(oldest), newest: isoOf(newest) };
}

const older = (a: ScannedRow, b: ScannedRow) => a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id);

async function scan(deps: KnowledgeOrphansDeps): Promise<ScanResult> {
  const absent: ScannedRow[] = [];
  const altered: ScannedRow[] = [];
  let oldestPresent: ScannedRow | null = null;
  let checked = 0;
  let after = 0;
  for (;;) {
    const [rows] = await deps.conn.query(
      "SELECT a.id, a.public_id AS publicId, a.storage_key AS storageKey, a.byte_size AS byteSize, a.sha256, " +
        `a.deleted_at AS deletedAt, ${CREATED_AT_TEXT("a.created_at")} AS createdAt, ar.public_id AS articlePublicId, ar.slug AS articleSlug ` +
        "FROM `knowledge_article_attachments` a JOIN `knowledge_articles` ar ON ar.id = a.article_id " +
        "WHERE a.id > ? ORDER BY a.id ASC LIMIT 500",
      [after],
    );
    const page = rows as {
      id: number; publicId: string; storageKey: string; byteSize: number | string; sha256: string;
      deletedAt: Date | null; createdAt: string; articlePublicId: string; articleSlug: string;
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
        createdAt: String(r.createdAt),
      };
      const st = await statOrRefuse(deps.storage, r.storageKey, "knowledge_article_attachments");
      if (!st) absent.push(row);
      else if (st.size !== Number(r.byteSize) || st.sha256 !== r.sha256) altered.push(row);
      else if (!oldestPresent || older(row, oldestPresent)) oldestPresent = row;
    }
  }
  return { checked, absent, altered, oldestPresent };
}

/** The other tables whose objects live in files/ (L-P36: backup archives live in backups/ and never count). */
const WITNESS_TABLES: { table: string; live: string }[] = [
  { table: "order_files", live: "purged_at IS NULL" },
  { table: "platform_presentation_images", live: "deleted_at IS NULL" },
];

/**
 * Points 2 and 3 (point 1 — root and files/ namespace — is checked before the scan; point 4, stat errors,
 * everywhere via statOrRefuse). The code has no install marker, so presence is proved by a WITNESS: a referenced
 * files/ object that is present with its recorded size and SHA-256 and whose row was created no later than the
 * OLDEST absent knowledge attachment row (LD-P5a; compared on `created_at` in every table, the knowledge table
 * included). A newer present object proves nothing: when the storage volume drops while the portal keeps running,
 * new uploads land on the bare mount point and every older file reads as absent.
 *
 * Witness order: the oldest present knowledge attachment if it qualifies; otherwise the oldest
 * WITNESS_PROBES_PER_TABLE rows of order_files and platform_presentation_images up to that cut-off.
 * No witness: STORAGE_PRESENCE_UNPROVEN, or STORAGE_OBJECTS_ALL_ABSENT when nothing probed (older or newer) is
 * present at all.
 */
async function proveStorageReachable(deps: KnowledgeOrphansDeps, scanned: ScanResult): Promise<StorageReachabilityProof> {
  const method =
    "storage root and files/ directory lstat (directories, not symlinks), and one referenced files/ object present with its " +
    "recorded size and SHA-256 whose row was created (created_at) no later than the oldest absent knowledge attachment row";
  const cutoff = scanned.absent.reduce<ScannedRow | null>((min, r) => (!min || older(r, min) ? r : min), null)?.createdAt ?? null;
  const oldestAbsentCreatedAt = cutoff === null ? null : isoOf(cutoff);
  const witness = (table: string, publicId: string, createdAt: string): StorageReachabilityProof => ({
    kind: "witness",
    root: "directory",
    namespace: "directory",
    witnessTable: table,
    witnessRecordPublicId: publicId,
    witnessCreatedAt: isoOf(createdAt),
    oldestAbsentCreatedAt,
    predatesOldestAbsent: cutoff !== null,
    comparedColumn: WITNESS_ORDER_COLUMN,
    method,
  });
  const present = scanned.oldestPresent;
  if (present && (cutoff === null || present.createdAt <= cutoff)) {
    return witness("knowledge_article_attachments", present.attachmentPublicId, present.createdAt);
  }
  const tables = await tableNames(deps.conn);
  // The knowledge rows the scan found absent (or altered) were probed too.
  let probed = scanned.absent.length + scanned.altered.length;
  const probe = async (table: string, live: string, where: string, order: "ASC" | "DESC", values: unknown[]) => {
    const [rows] = await deps.conn.query(
      `SELECT public_id AS publicId, storage_key AS storageKey, byte_size AS size, sha256, ${CREATED_AT_TEXT("created_at")} AS createdAt ` +
        `FROM \`${table}\` WHERE ${live} AND storage_key LIKE 'files/%'${where} ORDER BY created_at ${order}, id ${order} LIMIT ?`,
      [...values, WITNESS_PROBES_PER_TABLE],
    );
    for (const r of rows as { publicId: string; storageKey: string; size: number | string; sha256: string; createdAt: string }[]) {
      probed += 1;
      const st = await statOrRefuse(deps.storage, r.storageKey, table);
      if (st && st.size === Number(r.size) && st.sha256 === r.sha256) return r;
    }
    return null;
  };
  for (const c of WITNESS_TABLES) {
    if (!tables.has(c.table)) continue;
    const found = await probe(c.table, c.live, cutoff === null ? "" : " AND created_at <= ?", "ASC", cutoff === null ? [] : [cutoff]);
    if (found) return witness(c.table, found.publicId, String(found.createdAt));
  }
  // No witness. Is anything present at all (newer than the cut-off)? That decides which refusal is reported.
  let newerPresent = present !== null;
  for (const c of WITNESS_TABLES) {
    if (newerPresent || cutoff === null || !tables.has(c.table)) break;
    newerPresent = (await probe(c.table, c.live, " AND created_at > ?", "DESC", [cutoff])) !== null;
  }
  const detail: Record<string, string | number> = oldestAbsentCreatedAt ? { oldest_absent_created_at: oldestAbsentCreatedAt } : {};
  if (newerPresent) {
    throw new KnowledgeOrphansRefusal(
      "STORAGE_PRESENCE_UNPROVEN",
      `Only files newer than the oldest knowledge attachment without a file (created_at ${String(oldestAbsentCreatedAt)}) are present. ` +
        "That is what a storage volume that dropped while the portal kept running looks like (new uploads land on the bare mount point). " +
        "Nothing is removed. Check the mount of RP_STORAGE_DIR first; see docs/operations/BACKUP_AND_RESTORE.md section 2a.",
      { ...detail, probed },
    );
  }
  if (probed > 0) {
    throw new KnowledgeOrphansRefusal(
      "STORAGE_OBJECTS_ALL_ABSENT",
      "No referenced file of any table is present in storage; the storage directory is probably not mounted or is the wrong one. Nothing is removed.",
      { ...detail, probed },
    );
  }
  throw new KnowledgeOrphansRefusal(
    "STORAGE_PRESENCE_UNPROVEN",
    "No referenced file older than the rows without files is present to prove the storage directory is the right one. " +
      "Nothing is removed. See docs/operations/BACKUP_AND_RESTORE.md section 2a.",
    detail,
  );
}

/** Refusals a valid operator assertion may replace (points 2 and 3 only). */
const ASSERTABLE = new Set(["STORAGE_PRESENCE_UNPROVEN", "STORAGE_OBJECTS_ALL_ABSENT"]);

function unescapeMount(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
}

/**
 * Mount of `storageDir` from /proc/self/mountinfo (no command is spawned): the longest covering mount point, the last
 * stacked entry winning. Fields: id parent major:minor root mount-point options [optional...] - fstype source super.
 */
export async function storageMountInfo(storageDir: string, read: () => Promise<string>): Promise<StorageMountInfo> {
  const target = path.resolve(storageDir);
  const none = (why: string): StorageMountInfo => ({
    storageDir: target, mountPoint: null, source: null, fsType: null, device: null, root: null, rootFilesystemDevice: null, warnings: [`the mount could not be determined: ${why}`], undetermined: why,
  });
  let text: string;
  try {
    text = await read();
  } catch (error) {
    return none(`/proc/self/mountinfo could not be read (${errnoCode(error)})`);
  }
  let best: { mountPoint: string; source: string; fsType: string; device: string; root: string } | null = null;
  let slashDevice: string | null = null;
  let unparsed = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const fields = line.trim().split(" ");
    const dash = fields.indexOf("-");
    if (fields.length < 7 || dash < 6 || fields.length < dash + 3 || !/^\d+:\d+$/.test(fields[2]!)) {
      unparsed += 1;
      continue;
    }
    const device = fields[2]!;
    const root = unescapeMount(fields[3]!);
    const mountPoint = unescapeMount(fields[4]!);
    if (mountPoint === "/") slashDevice = device;
    const covers = mountPoint === "/" || target === mountPoint || target.startsWith(`${mountPoint}/`);
    if (!covers) continue;
    if (!best || mountPoint.length >= best.mountPoint.length) {
      best = { mountPoint, fsType: fields[dash + 1]!, source: unescapeMount(fields[dash + 2]!), device, root };
    }
  }
  const parseWarning = unparsed > 0 ? [`${unparsed} line(s) of /proc/self/mountinfo could not be parsed`] : [];
  if (!best) {
    const n = none("no entry of /proc/self/mountinfo covers this path");
    return { ...n, warnings: [...n.warnings, ...parseWarning] };
  }
  const warnings: string[] = [...parseWarning];
  if (best.mountPoint === "/" || (slashDevice !== null && best.device === slashDevice)) {
    warnings.push(`the path is on the same filesystem (device ${best.device}) as "/", not on a separate storage volume`);
  }
  if (slashDevice === null) {
    warnings.push(`no "/" entry was found in /proc/self/mountinfo, so it cannot be checked whether device ${best.device} is the root filesystem`);
  }
  return { storageDir: target, ...best, rootFilesystemDevice: slashDevice, warnings, undetermined: null };
}

function publicRow(r: ScannedRow): KnowledgeOrphanRow {
  return { attachmentPublicId: r.attachmentPublicId, articlePublicId: r.articlePublicId, articleSlug: r.articleSlug, softDeleted: r.softDeleted };
}

export function confirmationPhrase(count: number): string {
  return `REMOVE ${String(count)}`;
}

/** LD-P5c second phrase: names the count and the absolute RP_STORAGE_DIR. */
export function assertionPhrase(count: number, storageDir: string): string {
  return `MOUNTED ${path.resolve(storageDir)} REMOVE ${String(count)}`;
}

/** Where the runbook sends the operator after a removal (N-P33: names what section 2a names). */
export const NEXT_BACKUP_STEP =
  "Run a new backup now and check it completes (Administration -> Backups -> Back up now, or run-backup.js --verify), or run the upgrade again.";

/**
 * Dry run (default) or apply. On apply, after the scan and the reachability proof: `confirm(count)`, then (only when
 * the operator assertion replaced the witness) `confirmAssertion`, then a re-check of the confirmed rows, then a
 * durable `attempted` audit event (N-P37: refused if it cannot be written), the removal, and the `completed` event.
 */
export async function runKnowledgeOrphans(deps: KnowledgeOrphansDeps, options: KnowledgeOrphansOptions): Promise<KnowledgeOrphansReport> {
  const mode = options.apply ? "apply" : "dry_run";
  const log = (msg: string, fields: Record<string, unknown>) => deps.logger.info(msg, { operation: "knowledge_orphans", mode, ...fields });
  const refuse = async (error: KnowledgeOrphansRefusal, proof: string): Promise<never> => {
    deps.logger.warn("knowledge attachment clean-up refused", { operation: "knowledge_orphans", mode, reason_code: error.reasonCode, ...error.detail });
    if (options.apply) await recordRefusal(deps, error.reasonCode, proof);
    throw error;
  };
  if (options.assertStorage && !options.apply) {
    throw new KnowledgeOrphansRefusal("ASSERTION_REQUIRES_APPLY", "The storage assertion can only be used together with --apply.");
  }
  let first: ScanResult;
  try {
    // Point 1 first: a missing or substituted root or files/ directory is reported as such, before any object is looked at.
    try {
      await checkStorageRoot(deps.storageDir);
    } catch (error) {
      // A new installation has no files/ directory until the first upload. With no knowledge attachment row at all
      // there is nothing to check or remove, so that one case is reported, not refused. With rows, a missing files/
      // directory is a bare mount point and is refused.
      if (error instanceof KnowledgeOrphansRefusal && error.reasonCode === "STORAGE_NAMESPACE_MISSING") {
        const [rows] = await deps.conn.query("SELECT COUNT(*) AS n FROM `knowledge_article_attachments`");
        if (Number((rows as { n: number | string }[])[0]?.n ?? 0) === 0) {
          log("knowledge attachment scan completed", { checked: 0, absent: 0, altered: 0, files_directory: "missing" });
          return {
            mode,
            checked: 0,
            absent: [],
            altered: [],
            absentCreatedAt: null,
            storage: { reachable: false, reasonCode: error.reasonCode, detail: "No files/ directory yet and no knowledge attachment row: nothing to check." },
            applied: null,
            nextStep: "Nothing to remove.",
          };
        }
      }
      throw error;
    }
    first = await scan(deps);
  } catch (error) {
    if (error instanceof KnowledgeOrphansRefusal) await refuse(error, "none");
    throw error;
  }
  log("knowledge attachment scan completed", { checked: first.checked, absent: first.absent.length, altered: first.altered.length });

  let storage: KnowledgeOrphansReport["storage"];
  try {
    storage = { reachable: true, proof: await proveStorageReachable(deps, first) };
  } catch (error) {
    if (!(error instanceof KnowledgeOrphansRefusal)) throw error;
    // Point 4 (stat errors) is never replaced by the assertion.
    if (options.apply && options.assertStorage && ASSERTABLE.has(error.reasonCode)) {
      const mount = await storageMountInfo(deps.storageDir, deps.readMountInfo ?? (() => readFile("/proc/self/mountinfo", "utf8")));
      const cutoff = first.absent.reduce<ScannedRow | null>((min, r) => (!min || older(r, min) ? r : min), null)?.createdAt ?? null;
      storage = {
        reachable: true,
        proof: {
          kind: "operator_assertion",
          root: "directory",
          namespace: "directory",
          replacedReasonCode: error.reasonCode,
          oldestAbsentCreatedAt: cutoff === null ? null : isoOf(cutoff),
          mount,
          method: "storage root and files/ directory lstat, and the operator's typed assertion that RP_STORAGE_DIR is the mounted storage volume (no witness object)",
        },
      };
      deps.logger.warn("knowledge attachment clean-up: storage presence ASSERTED by the operator instead of proved", {
        operation: "knowledge_orphans",
        mode,
        reason_code: error.reasonCode,
        storage_proof: "operator_assertion",
        mount_fs_type: mount.fsType ?? "undetermined",
        mount_device: mount.device ?? "undetermined",
        mount_warnings: mount.warnings.length,
        ...error.detail,
      });
    } else {
      if (error.reasonCode === "STORAGE_STAT_FAILED") await refuse(error, "none");
      storage = { reachable: false, reasonCode: error.reasonCode, detail: error.safeMessage };
      deps.logger.warn("knowledge attachment clean-up: storage not proved reachable", { operation: "knowledge_orphans", mode, reason_code: error.reasonCode, ...error.detail });
      // N-P41: with nothing to remove the apply is not refused for a missing witness; it reports "Nothing to remove".
      if (options.apply && first.absent.length > 0) await refuse(error, "none");
    }
  }
  const proofKind = storage.reachable ? storage.proof.kind : "none";

  const base: KnowledgeOrphansReport = {
    mode,
    checked: first.checked,
    absent: first.absent.map(publicRow),
    altered: first.altered.map(publicRow),
    absentCreatedAt: absentCreatedAtRange(first.absent),
    storage,
    applied: null,
    nextStep:
      first.absent.length === 0
        ? "Nothing to remove."
        : storage.reachable
          ? `Run again with --apply and type ${confirmationPhrase(first.absent.length)} to remove the rows listed in absent, then run a new backup.`
          : "Fix storage first (see storage.detail); nothing can be removed while storage is not proved reachable. See docs/operations/BACKUP_AND_RESTORE.md section 2a.",
  };
  if (!options.apply || first.absent.length === 0) return base;

  const count = first.absent.length;
  const typed = options.confirm ? (await options.confirm(count)).trim() : "";
  if (typed !== confirmationPhrase(count)) {
    await refuse(new KnowledgeOrphansRefusal("CONFIRMATION_MISMATCH", `Confirmation did not match "${confirmationPhrase(count)}"; nothing removed.`), proofKind);
  }
  if (storage.reachable && storage.proof.kind === "operator_assertion") {
    const expected = assertionPhrase(count, deps.storageDir);
    const asserted = options.confirmAssertion ? (await options.confirmAssertion(count, storage.proof.mount)).trim() : "";
    if (asserted !== expected) {
      await refuse(
        new KnowledgeOrphansRefusal("ASSERTION_CONFIRMATION_MISMATCH", `The storage assertion did not match "${expected}"; nothing removed.`),
        proofKind,
      );
    }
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
    const st = await statOrRefuse(deps.storage, row.storageKey, "knowledge_article_attachments").catch((e: unknown) =>
      e instanceof KnowledgeOrphansRefusal ? refuse(e, proofKind) : Promise.reject(e),
    );
    if (st === null) still.push(r);
  }
  if (still.length !== count) {
    await refuse(
      new KnowledgeOrphansRefusal(
        "KNOWLEDGE_ORPHANS_CHANGED",
        "The rows without files changed after the count was confirmed; nothing removed. Run the dry run again.",
        { confirmed: count, now: still.length },
      ),
      proofKind,
    );
  }

  const articleIds = [...new Set(still.map((r) => r.articlePublicId))].sort();
  const proofAttributes: Record<string, string> = storage.reachable && storage.proof.kind === "witness"
    ? { storage_proof: "witness", storage_witness_table: storage.proof.witnessTable, storage_witness_record: storage.proof.witnessRecordPublicId }
    : {
        storage_proof: "operator_assertion",
        storage_witness_table: "none",
        storage_assertion_replaced: storage.reachable && storage.proof.kind === "operator_assertion" ? storage.proof.replacedReasonCode : "none",
        storage_mount_fs_type: storage.reachable && storage.proof.kind === "operator_assertion" ? (storage.proof.mount.fsType ?? "undetermined") : "undetermined",
        storage_mount_device: storage.reachable && storage.proof.kind === "operator_assertion" ? (storage.proof.mount.device ?? "undetermined") : "undetermined",
        storage_mount_warnings: String(storage.reachable && storage.proof.kind === "operator_assertion" ? storage.proof.mount.warnings.length : 0),
      };
  const attributes = {
    actor_type: "host-operator",
    ...proofAttributes,
    ...(articleIds.length > 0 ? { knowledge_article_ids: articleIds.slice(0, KNOWLEDGE_ORPHANS_AUDIT_ARTICLE_CAP).join(",") } : {}),
  };
  const severity = proofAttributes.storage_proof === "operator_assertion" ? "ERROR" : "WARN";

  // N-P37: a durable "attempted" event BEFORE the transaction; an unaudited removal must not be possible.
  try {
    await deps.audit.record({
      category: "backup",
      eventName: KNOWLEDGE_ORPHANS_EVENT,
      action: "delete",
      outcome: "attempted",
      severity,
      reasonCode: KNOWLEDGE_ORPHANS_REASON,
      actor: { role: "system" },
      resource: { type: "knowledge_attachment" },
      safeCounts: { knowledge_attachments_to_remove: still.length, knowledge_articles_affected: articleIds.length, knowledge_attachments_altered_kept: first.altered.length },
      attributes,
    });
  } catch (error) {
    deps.logger.error("knowledge attachment clean-up: attempted audit write failed; nothing removed", {
      operation: "knowledge_orphans",
      reason_code: "AUDIT_WRITE_FAILED",
      errorName: error instanceof Error ? error.name : "unknown",
    });
    throw new KnowledgeOrphansRefusal("AUDIT_WRITE_FAILED", "The audit event could not be written before the removal; nothing removed.");
  }

  const tables = await tableNames(deps.conn);
  let removed: { attachments: number; tickets: number };
  try {
    removed = await removeKnowledgeAttachmentsWithoutObjects(deps.conn, still, tables);
  } catch (error) {
    // Rolled back. Record the failed outcome (best effort: the attempted row already exists) and rethrow.
    await deps.audit
      .record({
        category: "backup",
        eventName: KNOWLEDGE_ORPHANS_EVENT,
        action: "delete",
        outcome: "failed",
        severity: "ERROR",
        reasonCode: "KNOWLEDGE_ORPHANS_REMOVAL_FAILED",
        actor: { role: "system" },
        resource: { type: "knowledge_attachment" },
        attributes,
      })
      .catch(() => undefined);
    throw error;
  }
  const removedFields = {
    operation: "knowledge_orphans",
    mode,
    storage_proof: proofAttributes.storage_proof,
    attachments_removed: removed.attachments,
    tickets_removed: removed.tickets,
    articles_affected: articleIds.length,
  };
  if (severity === "ERROR") deps.logger.warn("knowledge attachment rows without files removed (storage asserted by the operator)", removedFields);
  else deps.logger.info("knowledge attachment rows without files removed", removedFields);
  try {
    await deps.audit.record({
      category: "backup",
      eventName: KNOWLEDGE_ORPHANS_EVENT,
      action: "delete",
      outcome: "completed",
      severity,
      reasonCode: KNOWLEDGE_ORPHANS_REASON,
      actor: { role: "system" },
      resource: { type: "knowledge_attachment" },
      safeCounts: {
        knowledge_attachments_removed: removed.attachments,
        knowledge_attachment_tickets_removed: removed.tickets,
        knowledge_articles_affected: articleIds.length,
        knowledge_attachments_altered_kept: first.altered.length,
      },
      attributes,
    });
  } catch (error) {
    // The rows are already removed (committed) and the attempted event exists; say so and fail the command.
    deps.logger.error("knowledge attachment clean-up: completed audit write failed after removal", {
      operation: "knowledge_orphans",
      reason_code: "AUDIT_WRITE_FAILED",
      attachments_removed: removed.attachments,
      errorName: error instanceof Error ? error.name : "unknown",
    });
    throw new KnowledgeOrphansRefusal(
      "AUDIT_WRITE_FAILED",
      `${String(removed.attachments)} row(s) were removed (the attempted audit event was written) but the completed audit event could not be written; record this removal manually.`,
      { attachments_removed: removed.attachments },
    );
  }
  return {
    ...base,
    applied: { attachmentsRemoved: removed.attachments, ticketsRemoved: removed.tickets },
    nextStep: NEXT_BACKUP_STEP,
  };
}

async function recordRefusal(deps: KnowledgeOrphansDeps, reasonCode: string, proof: string): Promise<void> {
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
      attributes: { actor_type: "host-operator", storage_proof: proof },
    })
    .catch((error: unknown) => {
      deps.logger.error("knowledge attachment clean-up: refusal audit write failed", {
        operation: "knowledge_orphans",
        reason_code: reasonCode,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    });
}
