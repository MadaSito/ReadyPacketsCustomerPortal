/**
 * Client-side domain types, validation rules, and human-friendly status labels
 * for Package E: E-mail delivery administration (`client/src/features/mail/**`).
 */
import {
  MAIL_BRANDING_DEFAULT,
  mailAccentIssue,
  mailBrandingSchema,
  type MailBranding,
} from "@shared/mailBranding";
import type { Tone } from "@/ui";

export const EMAIL_DELIVERY_PATH = "/admin/email-delivery" as const;
export const EMAIL_BRANDING_PATH = "/admin/email-branding" as const;

export type MailBrandingSample = "notice" | "button" | "long";

export interface MailBrandingPreviewResult {
  previewId: string;
  text: string;
}

export interface MailBrandingSendTestResult {
  queued: boolean;
}

export type MailBrandingFieldKey = "accentColor" | "supportEmail" | "footerNote";
export type MailBrandingFieldErrors = Partial<Record<MailBrandingFieldKey, string>>;

export type MailTransportKey = "smtp" | "graph";
export type MailSecondaryTransportKey = "none" | MailTransportKey;
export type ProviderState = "disabled" | "not_configured" | "configured" | "degraded" | "failing";
export type ProviderTestOutcome = "accepted" | "rejected" | "unknown";
export type LastCheckOutcome = "succeeded" | "failed" | "unknown";

export const MAIL_SETTING_KEYS = {
  sender: "jobs.mail.sender",
  routing: "jobs.mail.routing",
  auditCopy: "jobs.mail.audit_copy",
  retainContent: "jobs.mail.retain_content",
  retentionDays: "jobs.mail.retention_days",
  maxAttempts: "jobs.mail.max_attempts",
  retryWindowHours: "jobs.mail.retry_window_hours",
  branding: "jobs.mail.branding",
} as const;

export interface MailSenderSetting {
  fromAddress: string;
  fromName: string;
  replyToAddress: string;
}

export interface MailRoutingSetting {
  primary: MailTransportKey;
  secondary: MailSecondaryTransportKey;
}

export interface MailAuditCopySetting {
  enabled: boolean;
  address: string;
}

export interface PlatformSettingRow {
  key: string;
  label: string;
  description: string;
  group: string;
  kind: "flag" | "value" | "secret";
  value?: unknown;
  configured?: boolean;
  invalidStored?: boolean;
  version: number;
  updatedAt: Date | string | null;
}

export interface SmtpConfigView {
  enabled: boolean;
  configured: boolean;
  verified: boolean;
  state: ProviderState;
  summary: string;
  host: string | null;
  port: number | null;
  tlsMode: "starttls" | "implicit" | null;
  username: string | null;
  passwordConfigured: boolean;
  passwordLast4?: string | null;
  fromAddress: string | null;
  fromName: string | null;
  replyToAddress: string | null;
  lastCheckedAt: Date | string | null;
  lastOutcome: LastCheckOutcome | null;
}

export interface SmtpUpdateInput {
  enabled: boolean;
  host: string;
  port: number;
  tlsMode: "starttls" | "implicit";
  username: string;
  password?: string | null;
  fromAddress?: string;
  fromName?: string;
  replyToAddress?: string;
}

export interface GraphMailConfigView {
  enabled: boolean;
  configured: boolean;
  verified: boolean;
  state: ProviderState;
  summary: string;
  tenantId: string;
  clientId: string;
  clientSecretConfigured: boolean;
  clientSecretLast4: string | null;
  senderMailbox: string;
  egressPresetEnabled: boolean;
  egressReady?: boolean;
  lastCheckedAt: Date | string | null;
  lastOutcome: LastCheckOutcome | null;
  mailboxRestrictionNote?: string;
}

export interface GraphMailUpdateInput {
  enabled: boolean;
  tenantId: string;
  clientId: string;
  clientSecret?: string | null;
  senderMailbox?: string;
  enableEgressPreset?: boolean;
}

export interface GraphConnectionTestResult {
  outcome: "succeeded" | "failed";
  reasonCode?: string;
  safeMessage: string;
  durationMs?: number;
  checkedAt: Date | string;
}

export interface MailTransportTestResult {
  outcome: ProviderTestOutcome;
  reasonCode?: string;
  safeMessage: string;
  durationMs?: number;
  checkedAt: Date | string;
}

export interface AuditCopyVerificationStatus {
  verified: boolean;
}

export const TRANSPORT_LABELS: Record<MailTransportKey, string> = {
  smtp: "SMTP relay",
  graph: "Microsoft Graph",
};

export const SECONDARY_TRANSPORT_OPTIONS: ReadonlyArray<{ value: MailSecondaryTransportKey; label: string }> = [
  { value: "none", label: "None (do not fail over)" },
  { value: "smtp", label: "SMTP relay" },
  { value: "graph", label: "Microsoft Graph" },
];

export const LAST_OUTCOME_LABELS: Record<LastCheckOutcome, string> = {
  succeeded: "Succeeded",
  failed: "Failed",
  unknown: "Unknown outcome (not confirmed)",
};

export const TEST_OUTCOME_META: Record<ProviderTestOutcome, { tone: "success" | "danger" | "warning"; title: string }> = {
  accepted: { tone: "success", title: "Transport accepted the test message" },
  rejected: { tone: "danger", title: "Transport refused the test message" },
  unknown: { tone: "warning", title: "Outcome unknown — the transport did not confirm acceptance" },
};

export function providerBadgeMeta(state: ProviderState, verified: boolean): { label: string; tone: Tone } {
  switch (state) {
    case "configured":
      return verified
        ? { label: "Configured", tone: "success" }
        : { label: "Configured — not yet verified", tone: "info" };
    case "degraded":
      return { label: "Configured — degraded", tone: "warning" };
    case "failing":
      return { label: "Configured — failing", tone: "danger" };
    case "disabled":
      return { label: "Not configured (switched off)", tone: "neutral" };
    case "not_configured":
    default:
      return { label: "Not configured", tone: "neutral" };
  }
}

const EMAIL_RE = /^[^\s@\p{C}]+@[^\s@\p{C}]+\.[^\s@\p{C}]+$/u;
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_TENANTS = new Set(["common", "organizations", "consumers"]);

export function hasControlChars(value: string): boolean {
  return /[\r\n\0\p{C}]/u.test(value);
}

export function isValidEmailAddress(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 254 && !hasControlChars(trimmed) && EMAIL_RE.test(trimmed);
}

export function isValidHostname(value: string): boolean {
  return HOST_RE.test(value.trim());
}

export function isValidEntraGuid(value: string): { ok: true } | { ok: false; message: string } {
  const trimmed = value.trim();
  if (FORBIDDEN_TENANTS.has(trimmed.toLowerCase())) {
    return { ok: false, message: "Multi-tenant aliases (common, organizations, consumers) are not allowed. Enter a single-tenant GUID." };
  }
  if (!GUID_RE.test(trimmed)) {
    return { ok: false, message: "Enter a valid Microsoft Entra GUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)." };
  }
  return { ok: true };
}

export function readSenderSetting(rows: readonly PlatformSettingRow[]): { row?: PlatformSettingRow; value: MailSenderSetting } {
  const row = rows.find((item) => item.key === MAIL_SETTING_KEYS.sender);
  const raw = (row?.value && typeof row.value === "object" ? row.value : {}) as Record<string, unknown>;
  return {
    row,
    value: {
      fromAddress: typeof raw.fromAddress === "string" ? raw.fromAddress : "",
      fromName: typeof raw.fromName === "string" ? raw.fromName : "",
      replyToAddress: typeof raw.replyToAddress === "string" ? raw.replyToAddress : "",
    },
  };
}

export function readRoutingSetting(rows: readonly PlatformSettingRow[]): { row?: PlatformSettingRow; value: MailRoutingSetting } {
  const row = rows.find((item) => item.key === MAIL_SETTING_KEYS.routing);
  const raw = (row?.value && typeof row.value === "object" ? row.value : {}) as Record<string, unknown>;
  const primary: MailTransportKey = raw.primary === "graph" ? "graph" : "smtp";
  const secondary: MailSecondaryTransportKey =
    raw.secondary === "smtp" || raw.secondary === "graph" ? raw.secondary : "none";
  return { row, value: { primary, secondary } };
}

export function readAuditCopySetting(rows: readonly PlatformSettingRow[]): { row?: PlatformSettingRow; value: MailAuditCopySetting } {
  const row = rows.find((item) => item.key === MAIL_SETTING_KEYS.auditCopy);
  const raw = (row?.value && typeof row.value === "object" ? row.value : {}) as Record<string, unknown>;
  return {
    row,
    value: {
      enabled: raw.enabled === true,
      address: typeof raw.address === "string" ? raw.address : "",
    },
  };
}

export function readRetentionSettings(rows: readonly PlatformSettingRow[]): {
  retainRow?: PlatformSettingRow;
  daysRow?: PlatformSettingRow;
  retainContent: boolean;
  retentionDays: number;
} {
  const retainRow = rows.find((item) => item.key === MAIL_SETTING_KEYS.retainContent);
  const daysRow = rows.find((item) => item.key === MAIL_SETTING_KEYS.retentionDays);
  const retainContent = retainRow?.value === true;
  const retentionDays =
    typeof daysRow?.value === "number" && Number.isInteger(daysRow.value) && daysRow.value >= 0 && daysRow.value <= 90
      ? daysRow.value
      : 30;
  return { retainRow, daysRow, retainContent, retentionDays };
}

export function readRetryPolicySettings(rows: readonly PlatformSettingRow[]): {
  maxAttemptsRow?: PlatformSettingRow;
  retryWindowRow?: PlatformSettingRow;
  maxAttempts: number;
  retryWindowHours: number;
} {
  const maxAttemptsRow = rows.find((item) => item.key === MAIL_SETTING_KEYS.maxAttempts);
  const retryWindowRow = rows.find((item) => item.key === MAIL_SETTING_KEYS.retryWindowHours);
  const maxAttempts =
    typeof maxAttemptsRow?.value === "number"
    && Number.isInteger(maxAttemptsRow.value)
    && maxAttemptsRow.value >= 1
    && maxAttemptsRow.value <= 15
      ? maxAttemptsRow.value
      : 8;
  const retryWindowHours =
    typeof retryWindowRow?.value === "number"
    && Number.isInteger(retryWindowRow.value)
    && retryWindowRow.value >= 24
    && retryWindowRow.value <= 168
      ? retryWindowRow.value
      : 72;
  return { maxAttemptsRow, retryWindowRow, maxAttempts, retryWindowHours };
}

export function readBrandingSetting(rows: readonly PlatformSettingRow[]): {
  row?: PlatformSettingRow;
  value: MailBranding;
  invalidStored: boolean;
} {
  const row = rows.find((item) => item.key === MAIL_SETTING_KEYS.branding);
  if (!row) {
    return { row: undefined, value: { ...MAIL_BRANDING_DEFAULT }, invalidStored: false };
  }
  const parsed = mailBrandingSchema.safeParse(row.value);
  if (!parsed.success) {
    return {
      row,
      value: { ...MAIL_BRANDING_DEFAULT },
      invalidStored: true,
    };
  }
  return {
    row,
    value: parsed.data,
    invalidStored: Boolean(row.invalidStored),
  };
}

export function areMailBrandingEqual(a: MailBranding, b: MailBranding): boolean {
  return (
    a.enabled === b.enabled &&
    a.headerStyle === b.headerStyle &&
    a.logoDelivery === b.logoDelivery &&
    a.accentColor.trim().toUpperCase() === b.accentColor.trim().toUpperCase() &&
    a.fontFamily === b.fontFamily &&
    a.loadWebFont === b.loadWebFont &&
    a.showTagline === b.showTagline &&
    a.showPortalLink === b.showPortalLink &&
    a.supportEmail.trim() === b.supportEmail.trim() &&
    a.footerNote === b.footerNote
  );
}

export function validateMailBrandingDraft(
  draft: MailBranding,
): { ok: true; value: MailBranding } | { ok: false; errors: MailBrandingFieldErrors } {
  const candidate = {
    ...draft,
    accentColor: draft.accentColor.trim(),
    supportEmail: draft.supportEmail.trim(),
    footerNote: draft.footerNote.normalize("NFC"),
  };
  const errors: MailBrandingFieldErrors = {};

  const accentMessage = mailAccentIssue(candidate.accentColor);
  if (accentMessage) {
    errors.accentColor = accentMessage;
  }

  const supportCheck = mailBrandingSchema.shape.supportEmail.safeParse(candidate.supportEmail);
  if (!supportCheck.success) {
    errors.supportEmail = "Enter a valid support e-mail address (up to 254 characters) or leave blank.";
  }

  const noteCheck = mailBrandingSchema.shape.footerNote.safeParse(candidate.footerNote);
  if (!noteCheck.success) {
    errors.footerNote =
      candidate.footerNote.length > 300
        ? "Footer note must be 300 characters or fewer."
        : "Enter a single line without control characters.";
  }

  if (errors.accentColor || errors.supportEmail || errors.footerNote) {
    return { ok: false, errors };
  }

  const parsed = mailBrandingSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path[0];
      if (field === "accentColor" || field === "supportEmail" || field === "footerNote") {
        errors[field] = issue.message;
      }
    }
    return { ok: false, errors };
  }

  return { ok: true, value: parsed.data };
}

/** Approximate automatic retry span for `attempts` total tries (1 min doubling capped at 60 min). */
export function describeMailRetrySpan(attempts: number): string {
  const n = Math.min(15, Math.max(1, Math.trunc(attempts)));
  if (n <= 1) return "no automatic retries";
  let minutes = 0;
  for (let i = 0; i < n - 1; i += 1) {
    minutes += Math.min(60, 2 ** i);
  }
  if (minutes < 60) return `about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  return `about ${hours} ${hours === 1 ? "hour" : "hours"}`;
}