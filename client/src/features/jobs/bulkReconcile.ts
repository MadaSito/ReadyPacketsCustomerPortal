/**
 * Client-side helpers for Increment 22 bulk reconciliation of "Unknown outcome" jobs.
 *
 * The server is authoritative for whether a job type has an external effect (`externalEffect`)
 * and for the batch cap (`batchMax`, `truncated`). The guidance map here is plain-language help
 * text only, matching `docs/operations/UPGRADE.md`.
 */

export interface AwaitingByTypeEntry {
  type: string;
  count: number;
  externalEffect: boolean;
}

export type ReconcileItemOutcome =
  | "reconciled"
  | "skipped_already_reconciled"
  | "skipped_not_unknown"
  | "not_found"
  | "failed";

export interface ReconcileBatchItem {
  publicId: string;
  outcome: ReconcileItemOutcome;
  jobType: string | null;
  reconciledAt: Date | null;
}

export interface ReconcileBatchResult {
  batchId: string;
  requestId: string | null;
  items: ReconcileBatchItem[];
  counts: {
    requested: number;
    reconciled: number;
    skipped_already_reconciled: number;
    skipped_not_unknown: number;
    not_found: number;
    failed: number;
  };
}

export interface SelectedTypeGroup {
  type: string;
  count: number;
  externalEffect: boolean;
}

/**
 * Returns whether a job list row is currently awaiting reconciliation.
 * Uses the server's `state` and `reconciledAt` fields directly.
 */
export function isAwaitingReconciliation(row: { state: string; reconciledAt?: Date | null }): boolean {
  return row.state === "unknown" && !row.reconciledAt;
}

/**
 * Plain-language "check first" guidance per job type (help text only; never used to decide
 * whether external-system attestation is required — that comes strictly from `externalEffect`).
 */
export function reconciliationGuidanceForType(type: string, externalEffect: boolean): string {
  if (!externalEffect) {
    return "Portal housekeeping only: nothing to check in other systems. Scheduled work runs again at its next slot.";
  }
  if (type.startsWith("storage.copy_")) {
    return "Check the destination folder in SharePoint or OneDrive first. If the file is missing, copy it again from the portal after reconciling.";
  }
  if (type === "jobs.mail.deliver_email_code") {
    return "Sign-in code e-mails are never resent; the user asks for a new code.";
  }
  if (type === "jobs.mail.deliver" || type.startsWith("jobs.mail.")) {
    return "Check with the recipient or mail provider. If the message did not arrive, use Resend on Mail.";
  }
  if (
    type === "integrations.webhooks.deliver"
    || type === "integrations.production.deliver"
    || type.startsWith("integrations.webhooks.")
    || type.startsWith("integrations.production.")
  ) {
    return "Check the receiving system. If the delivery is missing, use Redeliver on the webhook deliveries page or the order's production tab.";
  }
  if (type === "backup.remote_copy") {
    return "Check the off-site backup destination. If the copy is missing, make a new backup copy afterwards.";
  }
  return "Check the system this job writes to before recording.";
}

/**
 * Groups the currently selected job IDs by job type and joins each type with the server's
 * `externalEffect` classification from `jobs.admin.awaitingReconciliation`.
 *
 * Any type missing from `byType` is reported in `missingTypes` so the caller can refetch
 * `awaitingReconciliation` before opening the dialog.
 */
export function groupSelectedJobsByType(
  selectedIds: ReadonlySet<string>,
  typeById: ReadonlyMap<string, string>,
  byType: readonly AwaitingByTypeEntry[],
): { groups: SelectedTypeGroup[]; missingTypes: string[]; hasExternalEffect: boolean } {
  const externalByType = new Map<string, boolean>(byType.map((entry) => [entry.type, entry.externalEffect]));
  const counts = new Map<string, number>();
  for (const id of selectedIds) {
    const type = typeById.get(id);
    if (!type) continue;
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  const missingTypes: string[] = [];
  const groups: SelectedTypeGroup[] = [];
  for (const [type, count] of [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const externalEffect = externalByType.get(type);
    if (externalEffect === undefined) {
      missingTypes.push(type);
      // Fail safe if ever rendered before refetch completes.
      groups.push({ type, count, externalEffect: true });
    } else {
      groups.push({ type, count, externalEffect });
    }
  }
  return {
    groups,
    missingTypes,
    hasExternalEffect: groups.some((group) => group.externalEffect),
  };
}

export function formatReconcileOutcome(outcome: ReconcileItemOutcome): string {
  switch (outcome) {
    case "reconciled":
      return "Reconciliation recorded";
    case "skipped_already_reconciled":
      return "Skipped — already reconciled";
    case "skipped_not_unknown":
      return "Skipped — no longer in Unknown outcome";
    case "not_found":
      return "Not found";
    case "failed":
      return "Not confirmed — check refreshed status";
  }
}
