/**
 * Increment 25 (D3, D8.2): the closed count categories of the preview and the report, and the owner column of every
 * REMOVE_OWNED table. Every table the reset changes has exactly one category; `manifest.test.ts` checks that and that
 * every owner column exists in the live schema.
 */
import type { AuditEventInput, SafeAttributeValue, Tx } from "../../core/types.js";
import { MAX_SAFE_COUNTS } from "../audit/envelope.js";
import { TABLE_MANIFEST } from "./manifest.js";

export const CATEGORIES = [
  "customers", "staff", "staff_erased_in_place", "sessions", "account_factors", "api_keys",
  "orders", "order_records", "order_files", "file_objects", "messages", "notifications",
  "support_tickets", "payments", "invoices", "receipts", "policy_acceptances", "policy_copies",
  "customer_ids_erased", "carts", "intake_submissions", "community_content", "referrals_promotions",
  "portable_bundles", "trash_records", "job_history", "mail_history", "external_copy_records",
  "integration_history", "reports", "backups", "configuration", "other_rows",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Readonly<Record<Category, string>> = Object.freeze({
  customers: "Customer accounts (erased in place)",
  staff: "Staff accounts",
  staff_erased_in_place: "Staff accounts erased in place",
  sessions: "Sign-in sessions",
  account_factors: "Sign-in factors, tokens and sign-in history",
  api_keys: "API keys",
  orders: "Orders",
  order_records: "Order records (stages, notes, history)",
  order_files: "Order files",
  file_objects: "File archives and download records",
  messages: "Order messages",
  notifications: "Notifications and notices",
  support_tickets: "Support tickets",
  payments: "Payments and billing profiles",
  invoices: "Invoices",
  receipts: "Receipts",
  policy_acceptances: "Policy acceptances, declines and consent records",
  policy_copies: "Stamped policy copies",
  customer_ids_erased: "Customer ID records",
  carts: "Carts",
  intake_submissions: "Intake submissions",
  community_content: "Community content",
  referrals_promotions: "Referrals and promotion redemptions",
  portable_bundles: "Portable imports and exports",
  trash_records: "Trash records",
  job_history: "Job and automation history",
  mail_history: "Mail history",
  external_copy_records: "Records of copies in connected storage",
  integration_history: "Integration history",
  reports: "Report runs",
  backups: "Local backup archives",
  configuration: "Configuration rows",
  other_rows: "Other records",
});

/** Owner of a REMOVE_OWNED row: a users.id column, a users.public_id column, or a parent row's owner. */
export type OwnerSpec =
  | { readonly kind: "user_id"; readonly column: string }
  | { readonly kind: "user_public_id"; readonly column: string }
  | { readonly kind: "parent"; readonly column: string; readonly parent: string };

export const OWNER_COLUMNS: Readonly<Record<string, OwnerSpec>> = Object.freeze({
  api_keys: { kind: "user_id", column: "created_by_user_id" },
  assurance_accounts: { kind: "user_id", column: "user_id" },
  assurance_challenges: { kind: "user_id", column: "user_id" },
  assurance_email_codes: { kind: "user_id", column: "user_id" },
  assurance_passkeys: { kind: "user_id", column: "user_id" },
  assurance_recovery_codes: { kind: "user_id", column: "user_id" },
  community_profiles: { kind: "user_id", column: "user_id" },
  engagement_notification_preferences: { kind: "user_id", column: "user_id" },
  identity_sign_in_events: { kind: "user_id", column: "user_id" },
  identity_tokens: { kind: "user_id", column: "user_id" },
  platform_consent_records: { kind: "user_public_id", column: "user_public_id" },
  policy_acceptances: { kind: "user_id", column: "user_id" },
  policy_accepted_copies: { kind: "parent", column: "acceptance_id", parent: "policy_acceptances" },
  policy_declines: { kind: "user_id", column: "user_id" },
  policy_enforcement_actions: { kind: "user_id", column: "user_id" },
  sso_identities: { kind: "user_id", column: "user_id" },
  user_sessions: { kind: "user_id", column: "user_id" },
  users: { kind: "user_id", column: "id" },
});

const EXPLICIT: Readonly<Record<string, Category>> = Object.freeze({
  user_sessions: "sessions",
  api_keys: "api_keys",
  orders: "orders",
  order_files: "order_files",
  order_file_customer_removals: "order_files",
  order_file_customer_versions: "order_files",
  order_file_locks: "order_files",
  order_policy_acceptances: "policy_acceptances",
  customer_billing_profiles: "payments",
  compliance_provider_events: "payments",
  compliance_payment_receipts: "receipts",
  compliance_receipt_refund_notes: "receipts",
  policy_accepted_copies: "policy_copies",
  policy_acceptances: "policy_acceptances",
  policy_declines: "policy_acceptances",
  policy_enforcement_actions: "policy_acceptances",
  platform_consent_records: "policy_acceptances",
  policy_notices: "notifications",
  policy_notice_recipients: "notifications",
  engagement_notifications: "notifications",
  engagement_notification_preferences: "notifications",
  customer_ref_history: "customer_ids_erased",
  customer_ref_reservations: "customer_ids_erased",
  promo_redemptions: "referrals_promotions",
  promo_check_attempts: "referrals_promotions",
  report_runs: "reports",
  sharepoint_order_sync: "external_copy_records",
  automation_runs: "job_history",
  automation_run_steps: "job_history",
  backup_archives: "backups",
  identity_tokens: "account_factors",
  identity_sign_in_events: "account_factors",
  sso_identities: "account_factors",
});

const PREFIXES: readonly (readonly [string, Category])[] = [
  ["assurance_", "account_factors"],
  ["order_", "order_records"],
  ["file_", "file_objects"],
  ["engagement_order_message", "messages"],
  ["engagement_support_ticket", "support_tickets"],
  ["payment_", "payments"],
  ["compliance_invoice", "invoices"],
  ["cart", "carts"],
  ["intake_submission", "intake_submissions"],
  ["community_", "community_content"],
  ["referral", "referrals_promotions"],
  ["portable_", "portable_bundles"],
  ["trash_", "trash_records"],
  ["job_", "job_history"],
  ["mail_", "mail_history"],
  ["storage_", "external_copy_records"],
  ["integration_", "integration_history"],
];

/** The category a changed table's rows count under (users are split into customers and staff by the counter). */
export function categoryOf(table: string): Category | null {
  const entry = TABLE_MANIFEST[table];
  if (!entry || entry.class === "KEEP") return null;
  if (entry.class === "CONFIG") return "configuration";
  if (table === "users") return "customers";
  const explicit = EXPLICIT[table];
  if (explicit) return explicit;
  for (const [prefix, category] of PREFIXES) if (table.startsWith(prefix)) return category;
  return "other_rows";
}

const CANONICAL_COUNT_ORDER: readonly string[] = [
  ...CATEGORIES.map((c) => `removed_${c}`),
  ...CATEGORIES.map((c) => `config_${c}`),
  ...CATEGORIES.map((c) => `not_removed_${c}`),
];

/**
 * LD-25-14: split a category-count map into deterministic chunks of at most `MAX_SAFE_COUNTS` (16) keys
 * in canonical `CATEGORIES` order so no factory-reset audit event ever drops counts at the envelope cap.
 */
export function splitSafeCounts(counts: Readonly<Record<string, number>>, maxPerPart = MAX_SAFE_COUNTS): Record<string, number>[] {
  const keys = Object.keys(counts);
  if (keys.length === 0) return [{}];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const key of CANONICAL_COUNT_ORDER) {
    if (Object.hasOwn(counts, key)) {
      ordered.push(key);
      seen.add(key);
    }
  }
  const rest = keys.filter((k) => !seen.has(k)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  ordered.push(...rest);
  const parts: Record<string, number>[] = [];
  for (let i = 0; i < ordered.length; i += maxPerPart) {
    const chunk: Record<string, number> = {};
    for (const key of ordered.slice(i, i + maxPerPart)) chunk[key] = counts[key]!;
    parts.push(chunk);
  }
  return parts;
}

/**
 * LD-25-14: write one audit event when `counts` fits in `MAX_SAFE_COUNTS`, or an ordered set of parts inside
 * the same transaction (all parts or none) carrying `part_index` (1-based) and `part_total`.
 */
export async function recordChunkedCountAudit(
  record: (event: AuditEventInput, tx?: Tx) => Promise<void>,
  event: Omit<AuditEventInput, "safeCounts">,
  counts: Readonly<Record<string, number>>,
  tx: Tx,
): Promise<void> {
  const parts = splitSafeCounts(counts);
  for (let i = 0; i < parts.length; i += 1) {
    const partAttributes: Record<string, SafeAttributeValue> = parts.length > 1 ? { part_index: i + 1, part_total: parts.length } : {};
    await record({
      ...event,
      attributes: { ...(event.attributes ?? {}), ...partAttributes },
      safeCounts: parts[i]!,
    }, tx);
  }
}
