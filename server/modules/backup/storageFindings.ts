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
  /** N-P38: every referenced object checked is absent — storage is probably not mounted or is the wrong directory. */
  allAbsent: boolean;
  runbook: string;
}

/**
 * LD-P4a / item 7: accumulates findings without keeping one entry per bad object — counts per source table plus the
 * first STORAGE_FINDINGS_EXAMPLE_CAP record public ids of each kind (missing ones are listed first). `checked` counts
 * every object looked at, so the summary can tell when EVERY referenced object is absent.
 */
export interface StorageFindingsCollector {
  checked(): void;
  add(finding: StorageFinding): void;
  summary(): StorageFindingsSummary | null;
}

export function createStorageFindingsCollector(): StorageFindingsCollector {
  const byTable = new Map<string, StorageFindingsTable>();
  const missingExamples: string[] = [];
  const corruptedExamples: string[] = [];
  let checked = 0;
  let missing = 0;
  let corrupted = 0;
  return {
    checked() {
      checked += 1;
    },
    add(f) {
      const entry = byTable.get(f.sourceTable) ?? { table: f.sourceTable, missing: 0, corrupted: 0 };
      const example = `${f.sourceTable}/${f.recordPublicId}`;
      if (f.kind === "missing") {
        entry.missing += 1;
        missing += 1;
        if (missingExamples.length < STORAGE_FINDINGS_EXAMPLE_CAP) missingExamples.push(example);
      } else {
        entry.corrupted += 1;
        corrupted += 1;
        if (corruptedExamples.length < STORAGE_FINDINGS_EXAMPLE_CAP) corruptedExamples.push(example);
      }
      byTable.set(f.sourceTable, entry);
    },
    summary() {
      if (missing + corrupted === 0) return null;
      // Missing takes precedence: it is the condition the knowledge clean-up script (LD-P4b) can resolve.
      const examples = [...missingExamples, ...corruptedExamples].slice(0, STORAGE_FINDINGS_EXAMPLE_CAP);
      return {
        reasonCode: missing > 0 ? "MISSING_STORAGE_OBJECT" : "CORRUPTED_STORAGE_OBJECT",
        missing,
        corrupted,
        tables: [...byTable.values()].sort((a, b) => a.table.localeCompare(b.table)),
        examples,
        examplesMore: missing + corrupted - examples.length,
        // N-P42: a single missing object says nothing about the mount; at least two, all absent, do.
        allAbsent: missing >= 2 && missing >= checked,
        runbook: STORAGE_FINDINGS_RUNBOOK,
      };
    },
  };
}

/**
 * Summary of a list of findings. `checked` is the number of objects looked at (defaults to the number of findings,
 * i.e. "every checked object had a finding").
 */
export function summariseStorageFindings(findings: readonly StorageFinding[], checked = findings.length): StorageFindingsSummary | null {
  const collector = createStorageFindingsCollector();
  for (let i = 0; i < checked; i += 1) collector.checked();
  for (const f of findings) collector.add(f);
  return collector.summary();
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
    `their record (${tableText(summary)}).` +
    (summary.allAbsent
      ? " Every referenced file is absent: the storage directory is probably not mounted or is the wrong directory; check the mount before anything else."
      : "") +
    ` See ${summary.runbook}.`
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
      all_absent: summary.allAbsent,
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
