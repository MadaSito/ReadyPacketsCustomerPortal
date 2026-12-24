import { ORDER_STATUS_COLORS } from "../../../shared/orderStatusCatalog.js";
import {
  AUDIT_CATEGORIES,
  AUDIT_OUTCOMES,
  SEVERITIES,
  type AuditCategory,
  type AuditOutcome,
  type SafeAttributeValue,
  type Severity,
} from "../../core/types.js";
import { scanValue } from "../../observability/redact.js";
import {
  EXTERNAL_ENUM_VOCABULARIES as AUDIT_EXTERNAL_ENUM_VOCABULARIES,
  EXTERNAL_TOKEN_LIST_VOCABULARIES as AUDIT_EXTERNAL_TOKEN_LIST_VOCABULARIES,
  isValidSortedTokenList,
} from "../audit/envelope.js";
import type { AuditEnvelopeLike, ExternalAuditEvent } from "./types.js";

export const OTEL_SEVERITY_NUMBER: Record<Severity, number> = {
  TRACE: 1,
  DEBUG: 5,
  INFO: 9,
  WARN: 13,
  ERROR: 17,
  FATAL: 21,
};

const VALID_CATEGORIES = new Set<string>(AUDIT_CATEGORIES);
const VALID_OUTCOMES = new Set<string>(AUDIT_OUTCOMES);
const VALID_SEVERITIES = new Set<string>(SEVERITIES);
const VALID_SOURCE_CLASSES = new Set(["loopback", "private", "public", "unknown", "none"]);

const SAFE_ATTR_KEY = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * Strict typed allowlist of string attribute keys permitted to leave the installation
 * (aligned with `server/modules/audit/envelope.ts` `EXTERNAL_ATTRIBUTE_KEYS` + SIEM probe/receipt enums).
 * Arbitrary free-form text keys (`note`, `comment`, `summary`, `customer_label`, etc.) are NEVER exported.
 */
export const EXTERNAL_STRING_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  "source_version_public_id",
  "source_draft_public_id",
  "step_key",
  "step_type",
  "on_decline",
  "source_key",
  "enqueue_status",
  "external_copy_retained",
  "context",
  "trigger_key",
  "final_state",
  "access",
  "ack_key",
  "ack_policy",
  "ack_source",
  "action_kind",
  "alert_severity",
  "alert_source",
  "attention",
  "audience",
  "auth_method",
  "bucket",
  "capability",
  "category",
  "check_mode",
  "checkpoint_reason",
  "close_reason",
  "color",
  "completion_kind",
  "continuity_mode",
  "dataset",
  "decision",
  "derived_invoice_status",
  "destination_key",
  "dimension",
  "discount_type",
  "disposition",
  "enabled_from",
  "enabled_to",
  "event_type",
  "export_kind",
  "factor",
  "field",
  "file_source",
  "file_visibility",
  "flag",
  "format",
  "from_method",
  "from_methods",
  "from_priority",
  "from_role",
  "from_state",
  "from_status",
  "from_value",
  "gate_key",
  "integrity",
  "key_custody",
  "key_readiness",
  "kind",
  "library_kind",
  "match_type",
  "method",
  "mfa_method",
  "mfa_mode",
  "mfa_source",
  "min_severity",
  "mode",
  "mode_from",
  "mode_to",
  "moved_to",
  "next_step",
  "outcome",
  "panel",
  "payment_state",
  "phase",
  "policy_version",
  "job_type",
  "original_reason",
  "preset",
  "previous_method",
  "previous_status",
  "priority",
  "probe",
  "procedure",
  "profile",
  "protocol",
  "provider",
  "purpose",
  "rate_limit_bucket",
  "reason_code",
  "receipt_confirmation",
  "record_type",
  "release_reason",
  "removed_by",
  "report_key",
  "result",
  "role",
  "route",
  "rule_key",
  "schedule_key",
  "scope",
  "scope_kind",
  "secret_slot",
  "selection",
  "setting_key",
  "severity",
  "signature_match",
  "signature_mode",
  "slot",
  "source",
  "stage",
  "stage_key",
  "evidence_channel",
  "backups_outcome",
  "status",
  "status_attention",
  "status_category",
  "status_key",
  "status_tone",
  "target",
  "target_key",
  "target_role",
  "task_key",
  "task_kind",
  "template",
  "tls_mode",
  "to_method",
  "to_methods",
  "to_priority",
  "to_role",
  "to_state",
  "to_status",
  "to_value",
  "trigger",
  "via",
  "viewer_role",
  "visibility",
  "acceptance",
  "completes_on",
  "query_kind",
  "filter_keys",
  "selection_kind",
  "exceeded_limit",
  "format_version",
  "categories",
]);

/** Integrity custody SHA-256 hex digest keys permitted on external audit checkpoint/export/spec/template events (never personal data). */
export const EXTERNAL_HEX_DIGEST_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  "definition_sha256",
  "content_hash",
  "ack_text_hash",
  "digest",
  "export_sha256",
  "head_link_hmac_sha256",
  "inventory_sha256",
  "spec_hash",
  "text_sha256",
]);

/**
 * Strict typed allowlist of numeric attribute keys permitted to leave the installation.
 */
export const EXTERNAL_NUMERIC_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  "draft_row_version",
  "head_row_version",
  "wizard_version",
  "account_count",
  "address_count",
  "answer_version",
  "attempt",
  "attempts",
  "batch_size",
  "bulk_count",
  "bytes_sent",
  "cascaded_orders",
  "checkpoint_seq",
  "completion_revision",
  "confirmed_count",
  "customer_days",
  "customer_retention_days",
  "delay_hours",
  "delay_minutes",
  "dry_run_count",
  "due",
  "due_count",
  "event_count",
  "failed",
  "failed_count",
  "file_count",
  "from_customer_days",
  "from_order_days",
  "generated_count",
  "grace_hours",
  "keep_last_count",
  "kept_count",
  "max_age_days",
  "max_attempts",
  "max_discount_bps",
  "max_discount_percent",
  "note_version",
  "order_days",
  "order_retention_days",
  "part_index",
  "part_total",
  "pause_minutes",
  "percent",
  "policy_version",
  "port",
  "progress_percent",
  "purged",
  "recipient_count",
  "retention_days",
  "reviewed_due_count",
  "revision_number",
  "row_count",
  "sessions_ended",
  "sessions_revoked",
  "settings_version",
  "slot_epoch_s",
  "stage_index",
  "status_code",
  "status_count",
  "streak_length",
  "superseded_count",
  "task_version",
  "threshold",
  "tolerance_seconds",
  "total_batch_size",
  "total_bytes",
  "version",
  "version_number",
  "window_minutes",
  "workflow_format",
  "workflow_version",
  "workflow_version_number",
  "restored_from_version_number",
  "from_version",
  "to_version",
  "copy_sequence",
]);

/** Explicit allowlist of boolean/null flag keys permitted in external audit projections. */
export const EXTERNAL_BOOLEAN_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  "value_changed",
  "external_systems_checked",
  "publishable",
  "require_repeat",
  "automations_globally_enabled",
  "session_ended",
  "duplicate",
  "acknowledged",
  "active",
  "affects_current_audience",
  "allow_private_address",
  "allow_private_network",
  "allow_zero_total",
  "attention",
  "auto_cleanup_enabled",
  "auto_purge_enabled",
  "automatic",
  "can_reach_zero",
  "compare",
  "digest_matches",
  "email_verified",
  "enabled",
  "endpoint_changed",
  "escalated",
  "expired",
  "factors_removed",
  "from_auto_purge_enabled",
  "gates_removed",
  "has_auth_secret",
  "has_client_cert",
  "has_client_key",
  "has_custom_ca",
  "has_mtls",
  "include_bom",
  "is_batch",
  "locked",
  "manual",
  "mfa_enrolled",
  "mfa_method_reset",
  "mfa_required",
  "mfa_verified",
  "migrate_backlog",
  "must_change_password",
  "password_updated",
  "permanent",
  "probe",
  "reason_present",
  "recovery_used",
  "remember_device",
  "required",
  "review_needed",
  "revoked",
  "secrets_included",
  "secrets_modified",
  "step_up",
  "step_up_verified",
  "synthetic",
  "totp_enrolled",
  "truncated",
  "typed_name_present",
  "uncertain_delivery",
  "was_enabled",
  "existing_workflow",
  "stamp_accepted_copy",
  "from_enabled",
  "to_enabled",
  "within_limits",
  "access_critical_confirmed",
  // Increment 25: factory reset option and evidence-independence booleans.
  "evidence_independent",
  "option_staff",
  "option_backups",
  "option_configuration",
]);

/** Closed Increment 25 factory-reset report categories used to build `removed_*` and `not_removed_*` safe_counts keys. */
export const FACTORY_RESET_CATEGORIES = [
  "customers",
  "staff",
  "staff_erased_in_place",
  "sessions",
  "account_factors",
  "api_keys",
  "orders",
  "order_records",
  "order_files",
  "file_objects",
  "messages",
  "notifications",
  "support_tickets",
  "payments",
  "invoices",
  "receipts",
  "policy_acceptances",
  "policy_copies",
  "customer_ids_erased",
  "carts",
  "intake_submissions",
  "community_content",
  "referrals_promotions",
  "portable_bundles",
  "trash_records",
  "job_history",
  "mail_history",
  "external_copy_records",
  "integration_history",
  "reports",
  "backups",
  "configuration",
  "other_rows",
] as const;

export const FACTORY_RESET_REMOVED_COUNT_KEYS = FACTORY_RESET_CATEGORIES.map((c) => `removed_${c}` as const);
export const FACTORY_RESET_NOT_REMOVED_COUNT_KEYS = FACTORY_RESET_CATEGORIES.map((c) => `not_removed_${c}` as const);
export const FACTORY_RESET_EVIDENCE_COUNT_KEYS = [
  "mail_sent",
  "mail_failed",
  "siem_delivered",
  "siem_failed",
  "siem_skipped",
] as const;

/** Explicit allowlist of `safe_counts` metric keys permitted in external audit projections. */
export const EXTERNAL_SAFE_COUNT_KEYS: ReadonlySet<string> = new Set([
  "applied",
  "steps",
  "issues",
  "visible_steps",
  "automation_steps",
  "total_visible_steps",
  "completed_steps",
  "version",
  "versions_removed",
  "folders",
  "added",
  "removed",
  "extra_destinations",
  "eligible",
  "scanned",
  "staged",
  "destinations",
  "skipped_invalid",
  "skipped_steps",
  "failed_steps",
  "actions",
  "active_spool",
  "alerts",
  "api_keys",
  "attached",
  "attempts",
  "backlog_migrated",
  "backlog_quarantined",
  "batch_limit",
  "bytes",
  "bytes_sent",
  "cascaded_orders",
  "categories",
  "characters",
  "converted",
  "count",
  "documents",
  "created",
  "customers",
  "deleted",
  "deleted_total",
  "delivered",
  "derivatives_removed",
  "drafted",
  "dropped",
  "dry_run_count",
  "due",
  "due_customers",
  "due_orders",
  "events",
  "events_added",
  "expired_tickets",
  "external_effect",
  "failed",
  "file_count",
  "files",
  "filtered_queued",
  "housekeeping",
  "invoices",
  "items",
  "kept",
  "kept_count",
  "kept_total",
  "legacy_roots",
  "matched",
  "messages",
  "migrated_queued",
  "missing",
  "more",
  "not_found",
  "notifications",
  "orders",
  "participants",
  "payments",
  "policy_references",
  "pruned",
  "purged",
  "purged_customers",
  "purged_orders",
  "quarantined_queued",
  "recipients",
  "reconciled",
  "records",
  "remaining",
  "reminders",
  "removed_outbox_items",
  "replayed",
  "requested",
  "returned",
  "revoked_count",
  "rows",
  "runs",
  "sessions_revoked",
  "skipped",
  "skipped_already_reconciled",
  "skipped_concurrent",
  "skipped_not_unknown",
  "spool_max",
  "staging_removed",
  "succeeded",
  "switched",
  "tickets",
  "total",
  "total_bytes",
  "uncertain_events",
  "unpublished",
  "workflows",
  "acceptance_gates_removed",
  "results",
  "group_added_orders",
  "file_bytes",
  "roots_customers",
  "roots_orders",
  "settings",
  "reenter",
  "add",
  "modify",
  "unchanged",
  "rejected",
  "access_critical",
  "objects",
  // Increment 25: factory reset category & evidence counts.
  ...FACTORY_RESET_REMOVED_COUNT_KEYS,
  ...FACTORY_RESET_NOT_REMOVED_COUNT_KEYS,
  ...FACTORY_RESET_EVIDENCE_COUNT_KEYS,
]);

const SAFE_PURGE_COUNT_KEY_RE = /^(?:deleted|kept)_[a-z0-9_]{1,31}$/;

/**
 * Closed value vocabularies for discrete enum attributes; remaining allowlisted string keys require strict lowercase identifier syntax.
 */
export const EXTERNAL_ENUM_VOCABULARIES: Readonly<Record<string, ReadonlySet<string>>> = {
  access: new Set(["owner", "grantee", "staff", "none"]),
  route: AUDIT_EXTERNAL_ENUM_VOCABULARIES.route!,
  library_kind: AUDIT_EXTERNAL_ENUM_VOCABULARIES.library_kind!,
  job_type: AUDIT_EXTERNAL_ENUM_VOCABULARIES.job_type!,
  schedule_key: AUDIT_EXTERNAL_ENUM_VOCABULARIES.schedule_key!,
  original_reason: AUDIT_EXTERNAL_ENUM_VOCABULARIES.original_reason!,
  completes_on: AUDIT_EXTERNAL_ENUM_VOCABULARIES.completes_on!,
  acceptance: AUDIT_EXTERNAL_ENUM_VOCABULARIES.acceptance!,
  viewer_role: AUDIT_EXTERNAL_ENUM_VOCABULARIES.viewer_role!,
  source: AUDIT_EXTERNAL_ENUM_VOCABULARIES.source!,
  from_methods: AUDIT_EXTERNAL_ENUM_VOCABULARIES.from_methods!,
  to_methods: AUDIT_EXTERNAL_ENUM_VOCABULARIES.to_methods!,
  query_kind: AUDIT_EXTERNAL_ENUM_VOCABULARIES.query_kind!,
  selection_kind: AUDIT_EXTERNAL_ENUM_VOCABULARIES.selection_kind!,
  exceeded_limit: AUDIT_EXTERNAL_ENUM_VOCABULARIES.exceeded_limit!,
  format_version: AUDIT_EXTERNAL_ENUM_VOCABULARIES.format_version!,
  stage: AUDIT_EXTERNAL_ENUM_VOCABULARIES.stage!,
  evidence_channel: AUDIT_EXTERNAL_ENUM_VOCABULARIES.evidence_channel!,
  backups_outcome: AUDIT_EXTERNAL_ENUM_VOCABULARIES.backups_outcome!,
  category: new Set([...VALID_CATEGORIES, "start", "working", "waiting", "done", "canceled"]),
  status_category: new Set(["start", "working", "waiting", "done", "canceled"]),
  status_tone: new Set(["neutral", "info", "success", "warning", "danger"]),
  color: new Set([...ORDER_STATUS_COLORS, "none"]),
  min_severity: VALID_SEVERITIES,
  severity: new Set(["low", "medium", "high", "critical", ...SEVERITIES]),
  alert_severity: new Set(["warning", "error", "critical"]),
  ack_policy: new Set(["required", "optional", "none"]),
  ack_source: new Set(["message", "policy", "both", "none"]),
  policy_version: new Set(["none"]),
  signature_mode: new Set(["checkbox", "typed_name"]),
  on_decline: new Set(["end_session", "stay"]),
  enqueue_status: new Set(["queued", "deduplicated", "skipped_disabled", "skipped_trashed"]),
  context: new Set(["registration", "portal", "checkout", "onboarding"]),
  final_state: new Set(["completed", "failed", "partial_unknown", "rate_limited", "canceled"]),
  signature_match: new Set(["exact", "first_last", "mismatch_warn", "skipped_off"]),
  completion_kind: new Set(["fixed", "range"]),
  attention: new Set(["none", "staff_review", "customer_response", "true", "false"]),
  status_attention: new Set(["none", "staff_review", "customer_response"]),
  scope: new Set(["phase", "order", "all", "selected", "open"]),
  outcome: new Set([...VALID_OUTCOMES, "accepted", "changes_requested", "partial_failed"]),
  payment_state: new Set([
    "not_required",
    "unpaid",
    "awaiting_settlement",
    "pending_async",
    "paid",
    "payment_failed",
    "failed",
    "refunded",
    "partially_refunded",
    "attention_required",
    "not_applicable",
    "canceled",
  ]),
  target_key: new Set([
    "production:P101",
    "production:P201",
    "production:P301",
    "production:P401",
    "p101",
    "p201",
    "p301",
    "p401",
  ]),
  mfa_source: new Set(["entra_claim", "portal", "entra_managed"]),
  mfa_mode: new Set([
    "entra_or_portal",
    "always_portal",
    "entra",
    "entra_claim_or_portal",
    "portal_always",
    "entra_managed",
  ]),
  rule_key: new Set([
    "brute_force_account",
    "password_spraying",
    "credential_stuffing",
    "distributed_account",
    "success_after_failures",
    "mfa_fatigue",
    "rate_limit_repeated",
    "ban_evasion",
    "privilege_then_export",
  ]),
  close_reason: new Set(["resolved", "false_positive", "duplicate", "accepted_risk"]),
  check_mode: new Set(["off", "warn", "require"]),
  discount_type: new Set(["percent", "fixed", "set_total"]),
  export_kind: new Set(["codes", "redemptions", "builtin", "custom"]),
  visibility: new Set(["private", "shared", "internal", "customer", "customer_visible", "staff_only", "public"]),
  file_visibility: new Set(["private", "shared", "internal", "customer", "customer_visible", "staff_only", "public"]),
  task_kind: new Set(["upload", "acknowledge", "order_note", "record", "respond_document"]),
  selection: new Set(["all", "keys"]),
  trigger: new Set(["admin", "create", "deadline", "decline", "import", "manual", "reopen", "retention", "review", "schedule", "transition"]),
  enabled_from: new Set(["true", "false"]),
  enabled_to: new Set(["true", "false"]),
  from_value: new Set(["true", "false"]),
  to_value: new Set(["true", "false"]),
  role: new Set(["admin", "staff", "customer", "system", "anonymous"]),
  from_role: new Set(["admin", "staff", "customer", "system", "anonymous"]),
  to_role: new Set(["admin", "staff", "customer", "system", "anonymous"]),
  format: new Set(["syslog_rfc5425", "jsonl_tls", "cef_tls", "otlp_https", "json", "ndjson", "csv", "pdf", "zip"]),
  receipt_confirmation: new Set(["none", "transport_accepted", "collector_2xx"]),
  tls_mode: new Set(["strict", "mtls", "starttls", "tls"]),
  auth_method: new Set(["password", "totp", "passkey", "webauthn", "recovery_code", "email_code", "session", "token", "oidc", "saml"]),
  mfa_method: new Set(["totp", "passkey", "webauthn", "recovery_code", "email_code", "authenticator", "email", "both", "entra_claim", "entra_managed"]),
  previous_method: new Set(["authenticator", "email", "both"]),
  from_method: new Set(["authenticator", "email", "both", "choose"]),
  to_method: new Set(["authenticator", "email", "both", "choose"]),
  factor: new Set(["totp", "passkey", "webauthn", "recovery_code", "email_code"]),
  decision: new Set(["allow", "deny", "challenge", "step_up", "quarantine"]),
};

/** Strict lowercase identifier syntax for open-enum technical vocabulary keys (never mixed-case tokens, base64, or prose). */
const SAFE_VOCAB_IDENTIFIER_RE = /^[a-z0-9][a-z0-9_.:/-]{0,63}$/;
/** Controlled machine reason codes (all-uppercase or all-lowercase identifier; never mixed-case tokens or prose). */
const SAFE_REASON_CODE_RE = /^(?:[A-Z0-9][A-Z0-9_.:-]{0,63}|[a-z0-9][a-z0-9_.:/-]{0,63})$/;
const SAFE_ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const SAFE_SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_.:/-]{1,80}$/;

const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const URL_CRED_RE = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_LIKE_RE = /^(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}$/;

function cleanSafeId(value: string | null | undefined, maxLen = 80): string | null {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return null;
  if (EMAIL_RE.test(trimmed) || URL_CRED_RE.test(trimmed)) return null;

  // Increment 16: delegate generated customer ID masking (`RPCUS-<7 name chars>-<8>` -> `RPCUS-[name]-<8>`)
  // to `server/observability/redact.ts` (`scanValue`) rather than keeping a second pattern here.
  // Allow idempotent re-sanitisation of already-masked `RPCUS-[name]-<8>` values while still rejecting
  // any `[name]` token or bracket that did not originate from a valid customer-ID span.
  const hadMaskToken = trimmed.includes("[name]");
  const probe = hadMaskToken ? trimmed.replaceAll("[name]", "XXXXXXX") : trimmed;
  if (!SAFE_ID_RE.test(probe)) return null;

  const scanned = scanValue(probe);
  if (scanned.hits.length === 0) {
    return hadMaskToken ? null : trimmed;
  }
  if (scanned.hits.every((hit) => hit === "customer-id")) {
    if (hadMaskToken && scanned.value !== scanValue(trimmed).value) {
      return null;
    }
    return scanned.value;
  }
  // Pure hex digests (e.g. 40-char git commit SHAs in `release_ref` or 16-digit decimal-hex `span_id`
  // values that happen to pass Luhn) cannot contain `RPCUS-` (`R`, `P`, `U`, `S`, `-` are outside
  // `[0-9a-f]`). Any non-hex secret/long-token/card (including a 40+ char token hiding `RPCUS-<7>-<8>`
  // or an all-digit customer ID overlapping a PAN) is rejected.
  if (
    !hadMaskToken &&
    scanned.hits.every((hit) => hit === "long-token" || hit === "card") &&
    /^[0-9a-f]+$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return null;
}

function cleanIsoUtc(value: string | null | undefined, fallbackIso: string): string {
  if (!value || typeof value !== "string") return fallbackIso;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return fallbackIso;
  return parsed.toISOString();
}

function isSafeAllowlistedStringValue(key: string, value: string): boolean {
  if (key === "source_version_public_id" || key === "source_draft_public_id") {
    return SAFE_ULID_RE.test(value);
  }
  const closedVocab = EXTERNAL_ENUM_VOCABULARIES[key];
  if (closedVocab) {
    return closedVocab.has(value);
  }
  const tokenListVocab = AUDIT_EXTERNAL_TOKEN_LIST_VOCABULARIES[key];
  if (tokenListVocab) {
    return isValidSortedTokenList(value, tokenListVocab);
  }
  const pattern = key === "reason_code" ? SAFE_REASON_CODE_RE : SAFE_VOCAB_IDENTIFIER_RE;
  if (!pattern.test(value)) return false;
  if (
    EMAIL_RE.test(value) ||
    URL_CRED_RE.test(value) ||
    IPV4_RE.test(value) ||
    IPV6_LIKE_RE.test(value) ||
    value.startsWith("rpenc:")
  ) {
    return false;
  }
  const scanned = scanValue(value);
  if (scanned.hits.length > 0) {
    // Lowercase underscore/colon workflow stage & gate keys (`[a-z0-9_:]`, up to 54 chars, no hyphens)
    // hit `long-token` (>= 40 chars) without being able to carry `RPCUS-<7>-<8>`. Any `customer-id`,
    // `card`, `email`, credential, or hyphenated `long-token` hit is dropped.
    if (scanned.hits.every((hit) => hit === "long-token") && !value.includes("-")) {
      return true;
    }
    return false;
  }
  return true;
}

/**
 * Defense-in-depth projection sanitizer: enforces the fixed pseudonymous external contract
 * with a strict typed attribute allowlist (never a permissive regex denylist).
 */
export function sanitizeProjectedEvent(input: AuditEnvelopeLike | ExternalAuditEvent): ExternalAuditEvent {
  const severityText: Severity = VALID_SEVERITIES.has(input.severity_text) ? input.severity_text : "INFO";
  const category: AuditCategory = VALID_CATEGORIES.has(input.category) ? input.category : "system";
  const outcome: AuditOutcome = VALID_OUTCOMES.has(input.outcome) ? input.outcome : "unknown";
  const fallbackIso = "1970-01-01T00:00:00.000Z";
  const occurredAt = cleanIsoUtc(input.occurred_at, fallbackIso);
  const observedAt = cleanIsoUtc(input.observed_at, occurredAt);

  let dropped = typeof input.dropped_attributes === "number" && input.dropped_attributes >= 0 ? input.dropped_attributes : 0;

  const cleanCounts: Record<string, number> = {};
  if (input.safe_counts && typeof input.safe_counts === "object") {
    let countKeys = 0;
    for (const [key, val] of Object.entries(input.safe_counts)) {
      if (countKeys >= 16) {
        dropped += 1;
        continue;
      }
      if (
        SAFE_ATTR_KEY.test(key) &&
        scanValue(key).hits.length === 0 &&
        (EXTERNAL_SAFE_COUNT_KEYS.has(key) || SAFE_PURGE_COUNT_KEY_RE.test(key)) &&
        typeof val === "number" &&
        Number.isSafeInteger(val) &&
        val >= 0
      ) {
        cleanCounts[key] = val;
        countKeys += 1;
      } else {
        dropped += 1;
      }
    }
  }

  const cleanAttributes: Record<string, SafeAttributeValue> = {};
  if (input.attributes && typeof input.attributes === "object") {
    let attrKeys = 0;
    for (const [key, val] of Object.entries(input.attributes)) {
      if (attrKeys >= 24) {
        dropped += 1;
        continue;
      }
      if (!SAFE_ATTR_KEY.test(key) || scanValue(key).hits.length > 0) {
        dropped += 1;
        continue;
      }
      if (val === null || typeof val === "boolean") {
        if (
          !AUDIT_EXTERNAL_ENUM_VOCABULARIES[key] &&
          (EXTERNAL_BOOLEAN_ATTRIBUTE_KEYS.has(key) ||
            EXTERNAL_STRING_ATTRIBUTE_KEYS.has(key) ||
            EXTERNAL_NUMERIC_ATTRIBUTE_KEYS.has(key))
        ) {
          cleanAttributes[key] = val;
          attrKeys += 1;
        } else {
          dropped += 1;
        }
      } else if (typeof val === "number") {
        if (
          EXTERNAL_NUMERIC_ATTRIBUTE_KEYS.has(key) &&
          Number.isFinite(val) &&
          Math.abs(val) <= Number.MAX_SAFE_INTEGER
        ) {
          cleanAttributes[key] = val;
          attrKeys += 1;
        } else {
          dropped += 1;
        }
      } else if (typeof val === "string") {
        if (EXTERNAL_HEX_DIGEST_ATTRIBUTE_KEYS.has(key) && SAFE_SHA256_HEX_RE.test(val)) {
          cleanAttributes[key] = val;
          attrKeys += 1;
        } else if (EXTERNAL_STRING_ATTRIBUTE_KEYS.has(key) && isSafeAllowlistedStringValue(key, val)) {
          cleanAttributes[key] = val;
          attrKeys += 1;
        } else {
          dropped += 1;
        }
      } else {
        dropped += 1;
      }
    }
  }

  const sourceClass =
    typeof input.source_address_class === "string" && VALID_SOURCE_CLASSES.has(input.source_address_class)
      ? (input.source_address_class as ExternalAuditEvent["source_address_class"])
      : null;

  return {
    schema_version: cleanSafeId(input.schema_version, 32) ?? "rp.audit/1",
    event_id: cleanSafeId(input.event_id, 64) ?? "unknown-event",
    chain_seq:
      typeof input.chain_seq === "number" && Number.isSafeInteger(input.chain_seq) && input.chain_seq >= 0
        ? input.chain_seq
        : null,
    occurred_at: occurredAt,
    observed_at: observedAt,
    severity_text: severityText,
    severity_number: OTEL_SEVERITY_NUMBER[severityText],
    category,
    event_name: cleanSafeId(input.event_name, 96) ?? "system.unknown",
    action: cleanSafeId(input.action, 32) ?? "observe",
    outcome,
    reason_code: cleanSafeId(input.reason_code, 64),
    service: cleanSafeId(input.service, 40) ?? "portal",
    installation_ref: cleanSafeId(input.installation_ref, 64) ?? "unknown-install",
    release_ref: cleanSafeId(input.release_ref, 80) ?? "unknown",
    deployment_profile: cleanSafeId(input.deployment_profile, 32) ?? "production",
    origin: cleanSafeId(input.origin, 24) ?? "http",
    actor_ref: cleanSafeId(input.actor_ref, 80),
    actor_role: cleanSafeId(input.actor_role, 24) ?? "anonymous",
    resource_type: cleanSafeId(input.resource_type, 48),
    resource_ref: cleanSafeId(input.resource_ref, 80),
    source_address_class: sourceClass,
    request_id: cleanSafeId(input.request_id, 64),
    trace_id: cleanSafeId(input.trace_id, 32),
    span_id: cleanSafeId(input.span_id, 16),
    correlation_id: cleanSafeId(input.correlation_id, 64),
    parent_correlation_id: cleanSafeId(input.parent_correlation_id, 64),
    job_id: cleanSafeId(input.job_id, 64),
    package_id: cleanSafeId(input.package_id, 64),
    import_id: cleanSafeId(input.import_id, 64),
    delivery_id: cleanSafeId(input.delivery_id, 64),
    provider: cleanSafeId(input.provider, 48),
    duration_ms:
      typeof input.duration_ms === "number" && Number.isFinite(input.duration_ms) && input.duration_ms >= 0
        ? Math.round(input.duration_ms)
        : null,
    safe_counts: cleanCounts,
    attributes: cleanAttributes,
    dropped_attributes: dropped,
  };
}

export function matchesDestinationFilter(
  event: ExternalAuditEvent,
  filter: { minSeverity: Severity; categories: readonly AuditCategory[] },
): boolean {
  const eventRank = OTEL_SEVERITY_NUMBER[event.severity_text] ?? OTEL_SEVERITY_NUMBER.INFO;
  const minRank = OTEL_SEVERITY_NUMBER[filter.minSeverity] ?? OTEL_SEVERITY_NUMBER.INFO;
  if (eventRank < minRank) return false;
  return filter.categories.includes(event.category);
}

/**
 * Projects a raw `AuditEnvelopeLike` for external SIEM delivery: applies the audit module's
 * envelope identity/address-class projection while evaluating `attributes` and `safe_counts`
 * against SIEM's strict typed allowlists and closed vocabularies without double-counting drops.
 */
export function projectAuditEnvelopeForSiem(
  rawEvent: AuditEnvelopeLike,
  externalProjector?: (event: AuditEnvelopeLike) => ExternalAuditEvent,
): ExternalAuditEvent {
  if (!externalProjector) {
    return sanitizeProjectedEvent(rawEvent);
  }
  const base = externalProjector(rawEvent);
  return sanitizeProjectedEvent({
    ...base,
    attributes: rawEvent.attributes,
    safe_counts: rawEvent.safe_counts,
    dropped_attributes: rawEvent.dropped_attributes,
  });
}

/**
 * Prevents SIEM's own operational delivery/spool/cursor diagnostics from recursively re-spooling
 * into failing destinations while preserving SIEM admin configuration and dead-letter audit events.
 */
export function isSiemOperationalSelfEvent(eventName: string): boolean {
  return (
    eventName.startsWith("siem.delivery.") ||
    eventName.startsWith("siem.spool.") ||
    eventName.startsWith("siem.cursor.")
  );
}
