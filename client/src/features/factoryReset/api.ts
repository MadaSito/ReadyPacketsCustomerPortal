/**
 * Frozen Increment 25 (Factory Reset) client API types, tRPC adapter, and plain-language helpers.
 * Contract source: `docs/engineering/INCREMENT_25_CONTRACT.md` (r2.1, Frozen API).
 */
import { useMemo } from "react";
import { BACKUPS_OUTCOMES, type BackupsOutcome } from "@shared/factoryResetOutcomes";
import { useTRPCClient } from "@/lib/trpc";

export { BACKUPS_OUTCOMES, type BackupsOutcome };

export type ResetOptions = {
  staff: boolean;
  backups: boolean;
  configuration: boolean;
};

export type Category =
  | "customers"
  | "staff"
  | "staff_erased_in_place"
  | "sessions"
  | "account_factors"
  | "api_keys"
  | "orders"
  | "order_records"
  | "order_files"
  | "file_objects"
  | "messages"
  | "notifications"
  | "support_tickets"
  | "payments"
  | "invoices"
  | "receipts"
  | "policy_acceptances"
  | "policy_copies"
  | "customer_ids_erased"
  | "carts"
  | "intake_submissions"
  | "community_content"
  | "referrals_promotions"
  | "portable_bundles"
  | "trash_records"
  | "job_history"
  | "mail_history"
  | "external_copy_records"
  | "integration_history"
  | "reports"
  | "backups"
  | "configuration"
  | "other_rows";

export type Stage =
  | "revoke_sessions"
  | "external_records_report"
  | "orders"
  | "files"
  | "messages"
  | "billing_and_policies"
  | "commerce_and_community"
  | "portable_and_trash"
  | "customer_ids"
  | "accounts"
  | "jobs_and_mail"
  | "backups"
  | "configuration"
  | "objects_sweep"
  | "verify"
  | "report";

export type ReasonCode =
  | "INTERACTIVE_ONLY"
  | "FORBIDDEN"
  | "LOCAL_SESSION_REQUIRED"
  | "STRONG_VERIFICATION_REQUIRED"
  | "STEP_UP_REQUIRED"
  | "CONFIRMATION_MISMATCH"
  | "PREVIEW_STALE"
  | "ACKNOWLEDGEMENT_REQUIRED"
  | "MAINTENANCE_REQUIRED"
  | "QUEUE_NOT_DRAINED"
  | "UNKNOWN_OUTCOMES"
  | "CUSTOMER_MAINTENANCE_REQUIRED"
  | "LEGAL_HOLD_PRESENT"
  | "RESET_ALREADY_OPEN"
  | "BACKUP_RUNNING"
  | "BACKUPS_NOT_AVAILABLE"
  | "PORTABLE_TRANSFER_OPEN"
  | "TRASH_PURGE_OPEN"
  | "EVIDENCE_CHANNELS_FAILED"
  | "WINDOW_OPEN"
  | "WINDOW_CLOSED"
  | "RUN_EXPIRED"
  | "RUN_NOT_FOUND"
  | "INVALID_STATE"
  | "LEASE_HELD"
  | "LEASE_LOST"
  | "LOCKOUT_RISK"
  | "OBJECT_OWNER_UNDECLARED"
  | "RATE_LIMITED"
  | "FACTORY_RESET_IN_PROGRESS"
  | "MANIFEST_CHANGED"
  | "HOST_RELEASE"
  | "EVIDENCE_PENDING"
  | "AUDIT_SEAL_INCOMPLETE"
  | "SIEM_SPOOL_INCOMPLETE"
  | "EVIDENCE_NOT_INDEPENDENT"
  | "STALE_RUNNING"
  | "STEP_FAILED"
  | "RESET_BUSY"
  | "CONFIGURATION_GROUP_TOO_LARGE";

export type RequiredAcknowledgement =
  | "evidence_exported"
  | "no_off_box_evidence"
  | "evidence_channels_changed";

export type CountLine = {
  category: Category;
  label: string;
  count: number;
};

export type RunState =
  | "scheduled"
  | "cancelled"
  | "expired"
  | "running"
  | "paused"
  | "failed"
  | "completed"
  | "abandoned";

export type NotRemovedReason = "invalid_key" | "object_missing" | "still_referenced" | "held";

export type EffectiveBackupsOption = BackupsOutcome;

export type EvidenceSummary =
  | "independent_delivery"
  | "delivered_not_counted"
  | "no_channel"
  | "pending"
  | "not_completed"
  | "failed";

export type RunView = {
  runId: string;
  state: RunState;
  stage: Stage | null;
  stageIndex: number;
  stageCount: number;
  options: ResetOptions;
  effectiveOptions?: {
    staff: boolean;
    configuration: boolean;
    backups: EffectiveBackupsOption;
  };
  confirmedAt: string;
  windowEndsAt: string;
  startDeadline: string;
  startedAt: string | null;
  finishedAt: string | null;
  actingAdministrator: { publicId: string; isYou: boolean };
  lease: { held: boolean; byYou: boolean; expiresAt: string | null };
  removed: CountLine[];
  notRemoved: (CountLine & { reason: NotRemovedReason })[];
  evidence: {
    state: "pending" | "sent" | "none_acknowledged" | "failed";
    summary?: EvidenceSummary;
    notCounted?: { mail: number; siem: number };
    mail: { recipients: number; sent: number; failed: number; otherThanActor: number };
    siem: { destinationName: string; status: "delivered" | "failed" | "skipped" }[];
  };
  spool: { destinationName: string; state: "spooled" | "spool_full" | "disabled" | "failing" }[];
  lastReasonCode: ReasonCode | null;
  plainStatus: string;
  can: { cancel: boolean; start: boolean; continue: boolean; abandon: boolean };
  abandonedBy: "administrator" | "host_operator" | null;
  external: { label: string; count: number | null }[];
  notices: string[];
};

export type InstallationKind = "native" | "docker";

export type ReadinessLastRun = {
  runId: string;
  state: "completed" | "cancelled" | "expired" | "failed" | "abandoned";
  finishedAt: string;
};

export type Readiness = {
  checks: { code: ReasonCode; ok: boolean; plainReason: string }[];
  canPreview: boolean;
  openRun: RunView | null;
  lastRun?: ReadinessLastRun | null;
  installationKind: InstallationKind;
};

export type EvidenceIndependence = "independent" | "no_channel" | "only_recent_channels";

export type PreviewView = {
  options: ResetOptions;
  removed: CountLine[];
  kept: CountLine[];
  resetByConfiguration: CountLine[];
  stays: string[];
  external: { label: string; count: number | null }[];
  administratorsKept: { total: number; disabled: number; trashed: number; losingAccess: number };
  evidence: {
    mailRecipients: number;
    otherRecipients: number;
    siemDestinations: number;
    offBoxEvidence: boolean;
    independence?: EvidenceIndependence;
    recentChannelChanges: number;
  };
  lastVerifiedBackupAt: string | null;
  backupRecommendation: string;
  backupsNotice?: string;
  requiredAcknowledgements: RequiredAcknowledgement[];
  mailSettingsReset?: boolean;
  mailSettingsResetNotice?: string | null;
  confirmationHost: string;
  cancelWindowMinutes: 10;
  previewToken: string;
  expiresAt: string;
};

export type ConfirmInput = {
  previewToken: string;
  confirmationHost: string;
  acknowledgements: {
    evidence_exported?: true;
    no_off_box_evidence?: true;
    evidence_channels_changed?: true;
  };
};

export type FactoryResetGateInfo = {
  state: RunState;
  stage: Stage | null;
  stageIndex: number;
  stageCount: number;
};

export interface FactoryResetApi {
  readiness(): Promise<Readiness>;
  current(): Promise<RunView | null>;
  preview(input: { options: ResetOptions }): Promise<PreviewView>;
  confirm(input: ConfirmInput): Promise<RunView>;
  cancel(input: { runId: string }): Promise<RunView>;
  start(input: { runId: string }): Promise<RunView>;
  continue(input: { runId: string }): Promise<RunView>;
  abandon(input: { runId: string; confirmationHost: string }): Promise<RunView>;
  report(input: { runId: string }): Promise<RunView>;
}

interface RawFactoryResetClient {
  factoryReset?: {
    readiness: { query(): Promise<Readiness> };
    current: { query(): Promise<RunView | null> };
    preview: { mutate(input: { options: ResetOptions }): Promise<PreviewView> };
    confirm: { mutate(input: ConfirmInput): Promise<RunView> };
    cancel: { mutate(input: { runId: string }): Promise<RunView> };
    start: { mutate(input: { runId: string }): Promise<RunView> };
    continue: { mutate(input: { runId: string }): Promise<RunView> };
    abandon: { mutate(input: { runId: string; confirmationHost: string }): Promise<RunView> };
    report: { query(input: { runId: string }): Promise<RunView> };
  };
}

export function useFactoryResetApi(): FactoryResetApi {
  const client = useTRPCClient() as unknown as RawFactoryResetClient;
  return useMemo(
    () => ({
      readiness: () => {
        if (!client.factoryReset?.readiness) throw new Error("Factory reset readiness endpoint is not available.");
        return client.factoryReset.readiness.query();
      },
      current: () => {
        if (!client.factoryReset?.current) throw new Error("Factory reset current run endpoint is not available.");
        return client.factoryReset.current.query();
      },
      preview: (input) => {
        if (!client.factoryReset?.preview) throw new Error("Factory reset preview endpoint is not available.");
        return client.factoryReset.preview.mutate(input);
      },
      confirm: (input) => {
        if (!client.factoryReset?.confirm) throw new Error("Factory reset confirm endpoint is not available.");
        return client.factoryReset.confirm.mutate(input);
      },
      cancel: (input) => {
        if (!client.factoryReset?.cancel) throw new Error("Factory reset cancel endpoint is not available.");
        return client.factoryReset.cancel.mutate(input);
      },
      start: (input) => {
        if (!client.factoryReset?.start) throw new Error("Factory reset start endpoint is not available.");
        return client.factoryReset.start.mutate(input);
      },
      continue: (input) => {
        if (!client.factoryReset?.continue) throw new Error("Factory reset continue endpoint is not available.");
        return client.factoryReset.continue.mutate(input);
      },
      abandon: (input) => {
        if (!client.factoryReset?.abandon) throw new Error("Factory reset abandon endpoint is not available.");
        return client.factoryReset.abandon.mutate(input);
      },
      report: (input) => {
        if (!client.factoryReset?.report) throw new Error("Factory reset report endpoint is not available.");
        return client.factoryReset.report.query(input);
      },
    }),
    [client],
  );
}

/** Honest customer and staff tombstone wording required by Contract B1.5. */
export function honestCategoryNote(category: Category): string | null {
  if (category === "customers") {
    return "Customers: erased. An empty placeholder row with no personal data remains so that old customer IDs are never reissued.";
  }
  if (category === "staff_erased_in_place") {
    return "Staff erased in place: erased. An empty placeholder row with no personal data remains so that references from kept records remain intact.";
  }
  return null;
}

export const ACKNOWLEDGEMENT_COPY: Record<RequiredAcknowledgement, string> = {
  evidence_exported:
    "I have exported any issued invoices, receipts, and policy acceptance records that must be retained before they are removed.",
  no_off_box_evidence:
    "I understand no independent mail route or enabled SIEM destination is configured outside this server, so independent external evidence will not be sent for this reset.",
  evidence_channels_changed:
    "I have reviewed recent changes to mail or SIEM destinations and confirm the current evidence channels are expected.",
};

export function acknowledgementCopyForPreview(
  ack: RequiredAcknowledgement,
  independence?: EvidenceIndependence,
): string {
  if (ack === "no_off_box_evidence" && independence === "only_recent_channels") {
    return "I understand the only channels outside this server were added or changed in the last 24 hours, so they do not count as independent evidence for this reset.";
  }
  return ACKNOWLEDGEMENT_COPY[ack];
}

export const STAGE_LABELS: Record<Stage, string> = {
  revoke_sessions: "Revoke other sessions",
  external_records_report: "Record external references",
  orders: "Remove orders",
  files: "Remove order files",
  messages: "Remove messages and tickets",
  billing_and_policies: "Remove billing and policy records",
  commerce_and_community: "Remove commerce and community content",
  portable_and_trash: "Remove portable bundles and trash records",
  customer_ids: "Erase customer ID reservations",
  accounts: "Erase customer accounts and remove staff",
  jobs_and_mail: "Remove job and mail history",
  backups: "Delete local backup archives",
  configuration: "Reset configuration to shipped defaults",
  objects_sweep: "Sweep remaining storage objects",
  verify: "Verify counts and invariants",
  report: "Finalize reset report",
};

export const RUN_STATE_META: Record<
  RunState,
  { label: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }
> = {
  scheduled: { label: "Scheduled (cancel window)", tone: "warning" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
  running: { label: "Running", tone: "info" },
  paused: { label: "Paused", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
  completed: { label: "Completed", tone: "success" },
  abandoned: { label: "Abandoned", tone: "danger" },
};

export const NOT_REMOVED_REASON_LABELS: Record<NotRemovedReason, string> = {
  invalid_key: "Invalid storage key (skipped safely)",
  object_missing: "Storage object already missing",
  still_referenced: "Still referenced by a kept record",
  held: "Under legal or retention hold",
};

export const REASON_FALLBACK_MESSAGES: Partial<Record<ReasonCode, string>> = {
  INTERACTIVE_ONLY: "Factory reset requires an interactive browser session.",
  FORBIDDEN: "You do not have permission to run a factory reset.",
  LOCAL_SESSION_REQUIRED: "Sign in with your local administrator password and authenticator factor (not SSO).",
  STRONG_VERIFICATION_REQUIRED: "Factory reset requires a strong local administrator factor without e-mail MFA.",
  CONFIRMATION_MISMATCH: "The host name does not match this installation's canonical host.",
  BACKUPS_NOT_AVAILABLE:
    "On a Docker installation the portal does not manage local backup archives, so it cannot delete them. Any backup archives on this server or its volumes are not touched by a reset; deal with them separately.",
  PREVIEW_STALE: "The data changed since you looked. Review the new preview.",
  ACKNOWLEDGEMENT_REQUIRED: "Confirm every required acknowledgement before continuing.",
  EVIDENCE_CHANNELS_FAILED: "Evidence delivery failed. Check mail and SIEM configuration before starting.",
  EVIDENCE_PENDING: "Evidence delivery is still pending. Refresh the run status before starting.",
  EVIDENCE_NOT_INDEPENDENT: "Evidence must reach a destination or recipient other than the acting administrator.",
  AUDIT_SEAL_INCOMPLETE: "The audit log could not be sealed in time, so the next step did not proceed. Review the run or try again.",
  SIEM_SPOOL_INCOMPLETE: "The audit log could not be queued for every enabled SIEM destination, so the next stage did not start. Fix the destination or disable it, then continue.",
  WINDOW_OPEN: "The 10-minute cancel window is still open. Wait until it ends before starting.",
  WINDOW_CLOSED: "The cancel window has ended; this run can no longer be cancelled.",
  RUN_EXPIRED: "The start deadline passed before the reset started. The gate has been released.",
  LEASE_HELD: "Another administrator currently holds the active run lease.",
  LEASE_LOST: "Your run lease expired. Continue the reset to re-acquire the lease.",
  LOCKOUT_RISK: "This reset cannot proceed because it would leave no local MFA administrator.",
  MANIFEST_CHANGED:
    "The server release changed while this reset was open. Cancel this scheduled reset (or abandon it if it has already started), then preview again.",
  STALE_RUNNING: "The previous runner stopped unexpectedly. You can continue or abandon this run.",
  STEP_FAILED: "A reset stage failed. Review the error and either continue or abandon this run.",
  RESET_BUSY: "Another change was being saved at the same moment. Try again.",
  FACTORY_RESET_IN_PROGRESS: "A factory reset is open and holds the system gate.",
  CONFIGURATION_GROUP_TOO_LARGE:
    "One type of configuration has more records than a reset can erase in one safe step. Reduce the number of those records, then preview again. If a reset has already started, abandon it first.",
};

/**
 * Formats the remaining duration until a server-provided ISO timestamp.
 * Returns "0m 00s" once reached. Never invents deadlines on the client.
 */
export function describeEvidenceDelivery(
  evidence: RunView["evidence"],
): {
  label: string;
  tone: "info" | "success" | "warning" | "danger" | "neutral";
} {
  const summary: string =
    evidence.summary ??
    (evidence.state === "sent"
      ? "independent_delivery"
      : evidence.state === "pending"
        ? "pending"
        : evidence.state === "failed"
          ? "failed"
          : evidence.mail.sent > 0 || evidence.siem.some((dest) => dest.status === "delivered")
            ? "delivered_not_counted"
            : "no_channel");

  switch (summary) {
    case "independent_delivery":
      return { label: "Delivered to independent external channels", tone: "success" };
    case "delivered_not_counted":
      return { label: "Sent, no independent external evidence (acknowledged)", tone: "warning" };
    case "no_channel":
      return { label: "No external channels configured (acknowledged)", tone: "warning" };
    case "pending":
      return { label: "Delivery pending", tone: "info" };
    case "not_completed":
      return { label: "Not completed", tone: "neutral" };
    case "failed":
      return { label: "Delivery failed", tone: "danger" };
    default:
      return { label: "Evidence delivery status could not be determined", tone: "neutral" };
  }
}

export function describeEffectiveBackups(
  backups: BackupsOutcome | string,
  requestedDelete: boolean,
  removedBackupsCount = 0,
): string {
  const requestedNote = requestedDelete ? "deletion was requested" : "keep was requested";
  switch (backups) {
    case "kept":
      return `Backups were not deleted (${requestedNote})`;
    case "to_delete":
      return "Local backups scheduled for deletion";
    case "deleted":
      return "Local backups deleted";
    case "partly_deleted":
      return removedBackupsCount > 0
        ? `Some backup archives were deleted before the run stopped (${removedBackupsCount} ${removedBackupsCount === 1 ? "archive" : "archives"} removed)`
        : "Some backup archives were deleted before the run stopped";
    case "skipped_docker":
      return `Backups were not deleted; skipped on Docker installation (${requestedNote})`;
    default:
      return "Backup archive outcome could not be determined";
  }
}

export function formatRemaining(targetIso: string, nowMs: number): string {
  const diffMs = Math.max(0, new Date(targetIso).getTime() - nowMs);
  const totalSeconds = Math.ceil(diffMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

export function isTerminalRunState(state: RunState): boolean {
  return state === "completed" || state === "cancelled" || state === "expired" || state === "abandoned";
}

/** True when a run can no longer continue or be abandoned (pre-start failure is terminal; mid-run failure is active). */
export function isTerminalRun(run: Pick<RunView, "state" | "can">): boolean {
  return isTerminalRunState(run.state) || (run.state === "failed" && !run.can.continue && !run.can.abandon);
}
