/**
 * LD-P4a: what the backup pre-verify found wrong with the private objects the database references.
 *
 * Every referenced object is checked before the archive is sealed; the backup is refused when any one is absent
 * (MISSING_STORAGE_OBJECT) or does not match its recorded size and SHA-256 (CORRUPTED_STORAGE_OBJECT). The refusal
 * names the source table and record public id of each affected row — never the storage key or the file name — so an
 * operator can act on it: the error details, a warn log line, the `backup.archive.failed` audit event and the admin
 * backup detail all carry the per-table counts and the first few record public ids.
 */
import { DomainError } from "../../core/errors.js";

/** Where the operator is sent from the error, the log and the admin screen. */
export const STORAGE_FINDINGS_RUNBOOK = "docs/operations/BACKUP_AND_RESTORE.md, section 2a (files missing on disk)";
/** First record public ids named in the error details and the log (the counts are always complete). */
export const STORAGE_FINDINGS_EXAMPLE_CAP = 5;
/** Record public ids kept in the audit event (one attribute, comma separated, inside the 128-character limit). */
export const STORAGE_FINDINGS_AUDIT_ID_CAP = 4;

export type StorageFindingKind = "missing" | "corrupted";

export interface StorageFinding {
  kind: StorageFindingKind;
  sourceTable: string;
  recordPublicId: string;
}

export interface StorageFindingsTable {
  table: string;
  missing: number;
  corrupted: number;
}

export interface StorageFindingsSummary {
  reasonCode: "MISSING_STORAGE_OBJECT" | "CORRUPTED_STORAGE_OBJECT";
  missing: number;
  corrupted: number;
  tables: StorageFindingsTable[];
  /** `<source_table>/<record_public_id>`, first STORAGE_FINDINGS_EXAMPLE_CAP findings in check order. */
  examples: string[];
  examplesMore: number;
  runbook: string;
}

export function summariseStorageFindings(findings: readonly StorageFinding[]): StorageFindingsSummary | null {
  if (findings.length === 0) return null;
  const byTable = new Map<string, StorageFindingsTable>();
  let missing = 0;
  let corrupted = 0;
  for (const f of findings) {
    const entry = byTable.get(f.sourceTable) ?? { table: f.sourceTable, missing: 0, corrupted: 0 };
    if (f.kind === "missing") {
      entry.missing += 1;
      missing += 1;
    } else {
      entry.corrupted += 1;
      corrupted += 1;
    }
    byTable.set(f.sourceTable, entry);
  }
  // Missing takes precedence: it is the condition the knowledge clean-up script (LD-P4b) can resolve.
  const ordered = [...findings].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "missing" ? -1 : 1));
  const examples = ordered.slice(0, STORAGE_FINDINGS_EXAMPLE_CAP).map((f) => `${f.sourceTable}/${f.recordPublicId}`);
  return {
    reasonCode: missing > 0 ? "MISSING_STORAGE_OBJECT" : "CORRUPTED_STORAGE_OBJECT",
    missing,
    corrupted,
    tables: [...byTable.values()].sort((a, b) => a.table.localeCompare(b.table)),
    examples,
    examplesMore: findings.length - examples.length,
    runbook: STORAGE_FINDINGS_RUNBOOK,
  };
}

function tableText(summary: StorageFindingsSummary): string {
  return summary.tables
    .map((t) => {
      const parts = [t.missing > 0 ? `${String(t.missing)} missing` : null, t.corrupted > 0 ? `${String(t.corrupted)} altered` : null];
      return `${t.table}: ${parts.filter(Boolean).join(", ")}`;
    })
    .join("; ");
}

/** The operator-facing sentence: counts per table and the runbook pointer. No storage key, no file name. */
export function storageFindingsMessage(summary: StorageFindingsSummary): string {
  const total = summary.missing + summary.corrupted;
  return (
    `Backup refused: ${String(total)} private file(s) referenced by the database are missing on disk or do not match ` +
    `their record (${tableText(summary)}). See ${summary.runbook}.`
  );
}

/** Carries the summary so the failed-backup path can put it in the audit event. */
export class StorageFindingsError extends DomainError {
  readonly summary: StorageFindingsSummary;
  constructor(summary: StorageFindingsSummary) {
    super("UNAVAILABLE", summary.reasonCode, storageFindingsMessage(summary), {
      missing_count: summary.missing,
      corrupted_count: summary.corrupted,
      source_tables: summary.tables.map((t) => t.table),
      table_counts: summary.tables.map((t) => `${t.table}:${String(t.missing)}:${String(t.corrupted)}`),
      record_public_ids: summary.examples,
      records_more: summary.examplesMore,
      runbook: summary.runbook,
    });
    this.summary = summary;
  }
}

/** `backup.archive.failed` safe counts. */
export function storageFindingsAuditCounts(summary: StorageFindingsSummary): Record<string, number> {
  return { objects_missing: summary.missing, objects_altered: summary.corrupted };
}

/**
 * `backup.archive.failed` attributes. `storage_tables` is `table:missing:altered` comma separated; `storage_records`
 * the first STORAGE_FINDINGS_AUDIT_ID_CAP `table/public_id`. Both fit the audit string rules (≤128 characters).
 */
export function storageFindingsAuditAttributes(summary: StorageFindingsSummary): Record<string, string> {
  const fit = (parts: string[]): string => {
    const out: string[] = [];
    for (const p of parts) {
      if ([...out, p].join(",").length > 128) break;
      out.push(p);
    }
    return out.join(",");
  };
  return {
    storage_tables: fit(summary.tables.map((t) => `${t.table}:${String(t.missing)}:${String(t.corrupted)}`)),
    storage_records: fit(summary.examples.slice(0, STORAGE_FINDINGS_AUDIT_ID_CAP)),
  };
}

/** Admin detail view of a failed backup, rebuilt from its `backup.archive.failed` audit event. */
export interface BackupStorageFindingsView {
  missing: number;
  corrupted: number;
  tables: StorageFindingsTable[];
  records: string[];
  runbook: string;
}

export function storageFindingsFromAudit(
  safeCounts: Record<string, number> | null | undefined,
  attributes: Record<string, unknown> | null | undefined,
): BackupStorageFindingsView | null {
  const missing = Number(safeCounts?.objects_missing ?? 0);
  const corrupted = Number(safeCounts?.objects_altered ?? 0);
  if (!(missing > 0 || corrupted > 0)) return null;
  const tablesRaw = typeof attributes?.storage_tables === "string" ? attributes.storage_tables : "";
  const recordsRaw = typeof attributes?.storage_records === "string" ? attributes.storage_records : "";
  const tables: StorageFindingsTable[] = [];
  for (const part of tablesRaw.split(",").filter(Boolean)) {
    const [table, m, c] = part.split(":");
    if (table) tables.push({ table, missing: Number(m ?? 0) || 0, corrupted: Number(c ?? 0) || 0 });
  }
  return { missing, corrupted, tables, records: recordsRaw.split(",").filter(Boolean), runbook: STORAGE_FINDINGS_RUNBOOK };
}
