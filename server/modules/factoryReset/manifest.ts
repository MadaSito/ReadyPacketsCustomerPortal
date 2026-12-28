/**
 * Increment 25 (D5): the factory-reset classification manifest. Every table the migrations create has exactly one
 * class here, and `manifest.test.ts` fails when a table is unclassified or classified but absent. There is no
 * "delete everything except" logic anywhere: the runner acts only on what this file names.
 *
 *   REMOVE        every row
 *   REMOVE_OWNED  rows of removed accounts (administrators' rows kept)
 *   ERASE         rows kept, values replaced by keyed tokens
 *   KEEP          never touched
 *   CONFIG        reset to shipped defaults only with option iii
 *   BACKUP        option ii (objects deleted, rows kept)
 *
 * Source of truth for review: docs/engineering/INCREMENT_25_CONTRACT.md, appendix (r2.1).
 */
import { createHash } from "node:crypto";

export const TABLE_CLASSES = ["REMOVE", "REMOVE_OWNED", "ERASE", "KEEP", "CONFIG", "BACKUP"] as const;
export type TableClass = (typeof TABLE_CLASSES)[number];

export interface TableEntry {
  readonly class: TableClass;
  readonly note: string;
}

export const TABLE_MANIFEST: Readonly<Record<string, TableEntry>> = Object.freeze({
  api_idempotency: { class: "REMOVE", note: "replay records" },
  api_keys: { class: "REMOVE_OWNED", note: "keys of removed accounts; administrators' keys kept but cannot reach the reset" },
  api_rate_windows: { class: "REMOVE", note: "counters" },
  api_request_log: { class: "REMOVE", note: "request log of the public API" },
  api_settings: { class: "CONFIG", note: "public API settings" },
  api_signature_nonces: { class: "REMOVE", note: "replay nonces" },
  assurance_accounts: { class: "REMOVE_OWNED", note: "factor state of removed accounts" },
  assurance_challenges: { class: "REMOVE_OWNED", note: "open challenges" },
  assurance_email_codes: { class: "REMOVE_OWNED", note: "e-mail codes" },
  assurance_local_admin_policy: { class: "KEEP", note: "lock-only singleton" },
  assurance_passkeys: { class: "REMOVE_OWNED", note: "passkeys" },
  assurance_recovery_codes: { class: "REMOVE_OWNED", note: "recovery codes" },
  audit_case_events: { class: "KEEP", note: "audit" },
  audit_case_notes: { class: "KEEP", note: "audit" },
  audit_cases: { class: "KEEP", note: "audit" },
  audit_chain: { class: "KEEP", note: "audit chain" },
  audit_chain_head: { class: "KEEP", note: "audit chain" },
  audit_checkpoints: { class: "KEEP", note: "audit chain" },
  audit_events: { class: "KEEP", note: "audit" },
  audit_exports: { class: "KEEP", note: "audit (rows and their exports/ objects)" },
  audit_legal_holds: { class: "KEEP", note: "audit; holds here do not block (N4)" },
  audit_retention_policies: { class: "KEEP", note: "governs the audit trail (K8)" },
  audit_retention_runs: { class: "KEEP", note: "audit" },
  audit_saved_queries: { class: "KEEP", note: "audit" },
  audit_tombstones: { class: "KEEP", note: "audit" },
  automation_run_steps: { class: "REMOVE", note: "run history" },
  automation_runs: { class: "REMOVE", note: "run history" },
  automation_secrets: { class: "CONFIG", note: "automation configuration" },
  automation_versions: { class: "CONFIG", note: "automation configuration" },
  automations: { class: "CONFIG", note: "automation configuration" },
  backup_archives: { class: "BACKUP", note: "option ii deletes the objects and clears storage_key; rows kept" },
  backup_legal_holds: { class: "KEEP", note: "a held archive refuses option ii" },
  backup_remote_copies: { class: "KEEP", note: "records of off-server copies (not touched)" },
  backup_restore_drills: { class: "KEEP", note: "operational history" },
  backup_verifications: { class: "KEEP", note: "operational history" },
  cart_items: { class: "REMOVE", note: "customer carts" },
  cart_upsell_acceptances: { class: "REMOVE", note: "customer choices" },
  cart_upsell_cart_states: { class: "REMOVE", note: "customer choices" },
  cart_upsell_offers: { class: "CONFIG", note: "offer configuration" },
  carts: { class: "REMOVE", note: "customer carts" },
  catalog_groups: { class: "CONFIG", note: "catalogue" },
  catalog_product_versions: { class: "CONFIG", note: "catalogue" },
  catalog_products: { class: "CONFIG", note: "catalogue" },
  community_categories: { class: "CONFIG", note: "community structure" },
  community_moderation_log: { class: "REMOVE", note: "refers to removed posts" },
  community_posts: { class: "REMOVE", note: "user content" },
  community_profiles: { class: "REMOVE_OWNED", note: "profiles of removed accounts" },
  community_reactions: { class: "REMOVE", note: "user content" },
  community_reports: { class: "REMOVE", note: "user content" },
  community_subscriptions: { class: "REMOVE", note: "user preferences" },
  community_topics: { class: "REMOVE", note: "user content" },
  compliance_invoice_lines: { class: "REMOVE", note: "invoice records (N6 acknowledgement)" },
  compliance_invoice_payments: { class: "REMOVE", note: "invoice records" },
  compliance_invoice_refunds: { class: "REMOVE", note: "invoice records" },
  compliance_invoices: { class: "REMOVE", note: "invoice records" },
  compliance_payment_receipts: { class: "REMOVE", note: "receipts" },
  compliance_provider_events: { class: "REMOVE", note: "local mirror of provider events" },
  compliance_receipt_refund_notes: { class: "REMOVE", note: "refund notes" },
  compliance_sequences: { class: "KEEP", note: "invoice numbering never reissued (K4)" },
  customer_billing_profiles: { class: "REMOVE", note: "customer data" },
  customer_maintenance: { class: "KEEP", note: "maintenance gate" },
  customer_ref_history: { class: "REMOVE", note: "customer-ID history rows" },
  customer_ref_reservations: { class: "ERASE", note: "rewritten to keyed erased: tokens, rows kept (K4)" },
  engagement_import_provenance: { class: "REMOVE", note: "import provenance" },
  engagement_notification_preferences: { class: "REMOVE_OWNED", note: "preferences" },
  engagement_notifications: { class: "REMOVE", note: "notifications (all accounts)" },
  engagement_order_message_attachments: { class: "REMOVE", note: "messages" },
  engagement_order_message_reads: { class: "REMOVE", note: "messages" },
  engagement_order_messages: { class: "REMOVE", note: "messages" },
  engagement_search_tokens: { class: "REMOVE", note: "derived search index" },
  engagement_support_ticket_history: { class: "REMOVE", note: "support tickets" },
  engagement_support_ticket_messages: { class: "REMOVE", note: "support tickets" },
  engagement_support_tickets: { class: "REMOVE", note: "support tickets" },
  factory_reset_runs: { class: "KEEP", note: "the reset's own run history (never deleted; Increment 25)" },
  file_access_log: { class: "REMOVE", note: "file history" },
  file_archive_tickets: { class: "REMOVE", note: "download tickets" },
  file_archives: { class: "REMOVE", note: "archives and their exports/ objects" },
  file_download_tickets: { class: "REMOVE", note: "download tickets" },
  file_playback_grants: { class: "REMOVE", note: "playback grants" },
  http_rate_limit_counters: { class: "REMOVE", note: "counters" },
  identity_session_restrictions: { class: "CONFIG", note: "session policy (ships disabled)" },
  identity_sign_in_events: { class: "REMOVE_OWNED", note: "sign-in history of removed accounts; administrators' kept" },
  identity_tokens: { class: "REMOVE_OWNED", note: "tokens" },
  intake_questionnaire_versions: { class: "CONFIG", note: "intake forms" },
  intake_questionnaires: { class: "CONFIG", note: "intake forms" },
  intake_submission_revisions: { class: "REMOVE", note: "customer answers" },
  intake_submissions: { class: "REMOVE", note: "customer answers" },
  integration_egress_allowlist: { class: "KEEP", note: "governs SIEM egress (K8)" },
  integration_production_dispatches: { class: "REMOVE", note: "outbound history" },
  integration_provider_checks: { class: "REMOVE", note: "health history" },
  integration_webhook_deliveries: { class: "REMOVE", note: "outbound webhook history" },
  integration_webhook_delivery_attempts: { class: "REMOVE", note: "outbound webhook history" },
  integration_webhook_events: { class: "REMOVE", note: "outbound webhook events" },
  integration_webhook_inbound_endpoints: { class: "CONFIG", note: "integration configuration" },
  integration_webhook_subscriptions: { class: "CONFIG", note: "integration configuration" },
  job_attempts: { class: "REMOVE", note: "job history" },
  job_maintenance: { class: "KEEP", note: "maintenance gate" },
  job_runs: { class: "REMOVE", note: "job history; the reset's own mails are queued after this stage" },
  knowledge_article_attachments: { class: "CONFIG", note: "articles (rows and files/ objects)" },
  knowledge_article_feedback: { class: "REMOVE", note: "reader feedback" },
  knowledge_article_relations: { class: "CONFIG", note: "articles" },
  knowledge_article_tags: { class: "CONFIG", note: "articles" },
  knowledge_article_versions: { class: "CONFIG", note: "articles" },
  knowledge_article_view_dedup: { class: "REMOVE", note: "usage data" },
  knowledge_articles: { class: "CONFIG", note: "articles" },
  knowledge_attachment_tickets: { class: "REMOVE", note: "download tickets" },
  knowledge_categories: { class: "CONFIG", note: "articles" },
  knowledge_search_logs: { class: "REMOVE", note: "usage data" },
  mail_attempts: { class: "REMOVE", note: "mail history" },
  mail_audit_verification: { class: "REMOVE", note: "address verification codes" },
  mail_manual_resends: { class: "REMOVE", note: "mail history" },
  mail_outbox: { class: "REMOVE", note: "mail history; reset mails written after this stage" },
  mail_template_versions: { class: "CONFIG", note: "templates" },
  mail_templates: { class: "CONFIG", note: "templates" },
  mail_transport_attempts: { class: "REMOVE", note: "mail history" },
  onboarding_progress: { class: "REMOVE", note: "customer progress" },
  onboarding_wizard: { class: "CONFIG", note: "wizard" },
  onboarding_wizard_draft: { class: "CONFIG", note: "wizard" },
  onboarding_wizard_versions: { class: "CONFIG", note: "wizard" },
  operational_alerts: { class: "KEEP", note: "security trail (M4)" },
  order_acknowledgements: { class: "REMOVE", note: "order data" },
  order_admin_tasks: { class: "REMOVE", note: "order data" },
  order_completion_jobs: { class: "REMOVE", note: "order data" },
  order_customer_grants: { class: "REMOVE", note: "order data" },
  order_file_customer_removals: { class: "REMOVE", note: "order data" },
  order_file_customer_versions: { class: "REMOVE", note: "order data" },
  order_file_locks: { class: "REMOVE", note: "order data" },
  order_files: { class: "REMOVE", note: "order data and files/ objects" },
  order_grants: { class: "REMOVE", note: "order data" },
  order_import_provenance: { class: "REMOVE", note: "order data" },
  order_line_items: { class: "REMOVE", note: "order data" },
  order_lock_history: { class: "REMOVE", note: "order data" },
  order_name_history: { class: "REMOVE", note: "order data" },
  order_notes: { class: "REMOVE", note: "order data" },
  order_phase_locks: { class: "REMOVE", note: "order data" },
  order_policy_acceptances: { class: "REMOVE", note: "order data" },
  order_question_answers: { class: "REMOVE", note: "order data" },
  order_questions: { class: "REMOVE", note: "order data" },
  order_reassignments: { class: "REMOVE", note: "order data" },
  order_reference_counters: { class: "KEEP", note: "order numbering never reissued (K4)" },
  order_references: { class: "REMOVE", note: "order data" },
  order_stage_progress: { class: "REMOVE", note: "order data" },
  order_stage_runs: { class: "REMOVE", note: "order data" },
  order_status_catalog: { class: "CONFIG", note: "workflow configuration" },
  order_status_history: { class: "REMOVE", note: "order data" },
  order_task_notes: { class: "REMOVE", note: "order data" },
  order_task_waivers: { class: "REMOVE", note: "order data" },
  order_workflow_drafts: { class: "CONFIG", note: "workflow configuration" },
  order_workflow_imports: { class: "CONFIG", note: "workflow configuration" },
  order_workflow_version_layouts: { class: "CONFIG", note: "workflow configuration" },
  order_workflow_versions: { class: "CONFIG", note: "workflow configuration" },
  order_workflows: { class: "CONFIG", note: "workflow configuration" },
  orders: { class: "REMOVE", note: "orders" },
  payment_attempts: { class: "REMOVE", note: "payments" },
  payment_refunds: { class: "REMOVE", note: "payments" },
  payment_webhook_events: { class: "REMOVE", note: "payments" },
  payment_webhook_rejections: { class: "REMOVE", note: "payments" },
  platform_consent_records: { class: "REMOVE_OWNED", note: "consent of removed accounts" },
  platform_presentation_images: { class: "CONFIG", note: "branding (rows and files/ objects)" },
  platform_reencrypt_checkpoints: { class: "KEEP", note: "key-rotation state" },
  platform_settings: { class: "CONFIG", note: "settings; audit, SIEM and ownerWriteOnly keys never reset" },
  policy_acceptances: { class: "REMOVE_OWNED", note: "consent evidence of removed accounts (N6); kept accounts' rows stay unless option iii removes the documents (A2)" },
  policy_accepted_copies: { class: "REMOVE_OWNED", note: "stamped copies of removed accounts (A2)" },
  policy_declines: { class: "REMOVE_OWNED", note: "declines of removed accounts (A2)" },
  policy_documents: { class: "CONFIG", note: "policy texts" },
  policy_enforcement_actions: { class: "REMOVE_OWNED", note: "enforcement of removed accounts (A2)" },
  policy_enforcement_preferences: { class: "CONFIG", note: "per-document settings" },
  policy_notice_preferences: { class: "CONFIG", note: "per-document settings" },
  policy_notice_recipients: { class: "REMOVE", note: "notice delivery" },
  policy_notices: { class: "REMOVE", note: "notice delivery" },
  policy_versions: { class: "CONFIG", note: "policy texts" },
  portable_exports: { class: "REMOVE", note: "bundles and exports/ objects" },
  portable_import_objects: { class: "REMOVE", note: "imports and staging/quarantine objects" },
  portable_import_records: { class: "REMOVE", note: "imports" },
  portable_import_steps: { class: "REMOVE", note: "imports" },
  portable_imports: { class: "REMOVE", note: "imports" },
  portable_mappings: { class: "REMOVE", note: "imports" },
  portable_package_reservations: { class: "REMOVE", note: "imports" },
  promo_batches: { class: "CONFIG", note: "promotions" },
  promo_check_attempts: { class: "REMOVE", note: "usage" },
  promo_codes: { class: "CONFIG", note: "promotions (redemption counts reset to 0 with the codes kept)" },
  promo_redemptions: { class: "REMOVE", note: "usage" },
  protection_blocks: { class: "KEEP", note: "abuse protection is not reset by a reset" },
  protection_events: { class: "KEEP", note: "security trail" },
  protection_policies: { class: "KEEP", note: "security control" },
  protection_signin_bans: { class: "KEEP", note: "abuse protection" },
  protection_signin_strikes: { class: "KEEP", note: "abuse protection" },
  referral_codes: { class: "REMOVE", note: "customer codes" },
  referral_email_invites: { class: "REMOVE", note: "customer invites" },
  referral_reward_ledger: { class: "REMOVE", note: "customer rewards" },
  referrals: { class: "REMOVE", note: "customer referrals" },
  report_definitions: { class: "CONFIG", note: "reports" },
  report_runs: { class: "REMOVE", note: "report results" },
  security_correlation_state: { class: "KEEP", note: "security trail (M4)" },
  security_incident_events: { class: "KEEP", note: "security trail (M4)" },
  security_incident_timeline: { class: "KEEP", note: "security trail (M4)" },
  security_incidents: { class: "KEEP", note: "security trail (M4)" },
  sharepoint_order_sync: { class: "REMOVE", note: "local records of external folders (counted first)" },
  sharepoint_sync_config: { class: "CONFIG", note: "integration configuration" },
  siem_destinations: { class: "KEEP", note: "K8" },
  siem_outbox: { class: "KEEP", note: "K8 spool" },
  sso_auth_requests: { class: "REMOVE", note: "transient" },
  sso_configuration: { class: "CONFIG", note: "SSO (lock-out count shown, M3)" },
  sso_identities: { class: "REMOVE_OWNED", note: "links of removed accounts" },
  sso_role_mappings: { class: "CONFIG", note: "SSO" },
  sso_saml_certificates: { class: "CONFIG", note: "SSO" },
  storage_assignments: { class: "CONFIG", note: "storage configuration" },
  storage_connections: { class: "CONFIG", note: "storage configuration; backup destinations among them stay listed" },
  storage_copy_attempts: { class: "REMOVE", note: "local records of external copies" },
  storage_file_copies: { class: "REMOVE", note: "local records of external copies" },
  storage_google_drive_folders: { class: "REMOVE", note: "local records of external folders" },
  storage_managed_file_copies: { class: "REMOVE", note: "local records of external copies" },
  storage_managed_order_roots: { class: "REMOVE", note: "local records of external folders" },
  storage_oauth_attempts: { class: "REMOVE", note: "transient" },
  storage_order_folder_runs: { class: "REMOVE", note: "folder history" },
  storage_order_folder_sets: { class: "REMOVE", note: "per-order folder plans" },
  storage_order_folder_templates: { class: "CONFIG", note: "folder templates" },
  trash_cleanup_sweeps: { class: "REMOVE", note: "trash history" },
  trash_idempotency_keys: { class: "REMOVE", note: "trash history" },
  trash_purge_run_targets: { class: "REMOVE", note: "trash history" },
  trash_purge_runs: { class: "REMOVE", note: "trash history" },
  trash_retention_deferrals: { class: "REMOVE", note: "trash history" },
  trash_retention_state: { class: "CONFIG", note: "retention settings" },
  user_sessions: { class: "REMOVE_OWNED", note: "sessions of removed accounts; all others revoked except the actor's" },
  users: { class: "REMOVE_OWNED", note: "non-administrator rows: customers erased in place (B1); removed staff deleted or erased in place (D5.9)" },
});

export const NAMESPACES = ["files", "staging", "exports", "quarantine", "backups"] as const;
export type Namespace = (typeof NAMESPACES)[number];

/** What happens to the objects of an owner on reset (D11). */
export type ObjectFate = "removed" | "configuration" | "kept" | "option_backups";

export interface ObjectOwnerEntry {
  /** Source file (relative to `server/modules/`) that allocates keys in this namespace. */
  readonly caller: string;
  readonly namespace: Namespace;
  /** Tables whose rows hold the keys; each must be in TABLE_MANIFEST. Empty: transient objects with no owner rows. */
  readonly ownerTables: readonly string[];
  readonly fate: ObjectFate;
}

/**
 * Every `storage.newKey(...)` / `newUploadKey()` caller in `server/` with its declared owner rows (D11, N-a).
 * `manifest.test.ts` fails when a caller allocates a key in a namespace that is not declared here.
 */
export const OBJECT_OWNERS: readonly ObjectOwnerEntry[] = Object.freeze([
  { caller: "files/index.ts", namespace: "files", ownerTables: ["order_files", "order_file_customer_versions"], fate: "removed" },
  { caller: "files/index.ts", namespace: "staging", ownerTables: [], fate: "removed" }, // transient upload and conversion scratch, no owner rows
  { caller: "files/archives.ts", namespace: "exports", ownerTables: ["file_archives"], fate: "removed" },
  { caller: "knowledge/service.ts", namespace: "files", ownerTables: ["knowledge_article_attachments"], fate: "configuration" },
  { caller: "platform/presentation.ts", namespace: "files", ownerTables: ["platform_presentation_images"], fate: "configuration" },
  { caller: "portable/importService.ts", namespace: "files", ownerTables: ["order_files"], fate: "removed" },
  { caller: "portable/importService.ts", namespace: "staging", ownerTables: ["portable_import_objects"], fate: "removed" },
  { caller: "portable/importService.ts", namespace: "quarantine", ownerTables: ["portable_import_objects"], fate: "removed" },
  { caller: "portable/exportService.ts", namespace: "exports", ownerTables: ["portable_exports"], fate: "removed" },
  { caller: "audit/exports.ts", namespace: "exports", ownerTables: ["audit_exports"], fate: "kept" },
  { caller: "backup/index.ts", namespace: "backups", ownerTables: ["backup_archives"], fate: "option_backups" },
]);

/** Stages that delete or reset rows, in run order (a subset of `FACTORY_RESET_STAGES` in schema.ts). */
export const TABLE_STAGES = [
  "orders", "files", "messages", "billing_and_policies", "commerce_and_community", "portable_and_trash",
  "customer_ids", "accounts", "jobs_and_mail", "backups", "configuration",
] as const;
export type TableStage = (typeof TABLE_STAGES)[number];

/**
 * Checkpoint 2 (D9): the tables each stage acts on, child-first. `manifest.test.ts` checks that every non-KEEP table
 * (except the ERASE table, which `customer_ids` erases in place) appears exactly once, and that for every live
 * foreign key between two listed tables the child comes first. The only edges from a later stage to an earlier one
 * are kept rows (configuration, backups) referencing `users`, all declared in KEPT_ROW_REFERENCES: that is why an
 * account they reference is erased in place, never deleted. `backups` deletes objects only; its rows are kept.
 */
export const STAGE_TABLES: Readonly<Record<TableStage, readonly string[]>> = Object.freeze({
  orders: [
    "order_acknowledgements", "order_admin_tasks", "order_completion_jobs", "order_customer_grants", "order_grants",
    "order_import_provenance", "order_line_items", "order_lock_history", "order_name_history", "order_notes",
    "order_phase_locks", "order_policy_acceptances", "order_question_answers", "order_reassignments",
    "order_references", "order_stage_progress", "order_stage_runs", "order_status_history", "order_task_notes",
    "order_task_waivers", "orders", "sharepoint_order_sync", "storage_google_drive_folders",
    "storage_managed_order_roots", "storage_order_folder_runs", "storage_order_folder_sets", "order_questions",
  ],
  files: [
    "file_access_log", "file_archive_tickets", "file_archives", "file_download_tickets", "file_playback_grants",
    "order_file_customer_removals", "order_file_customer_versions", "order_file_locks", "order_files", "storage_copy_attempts",
    "storage_file_copies", "storage_managed_file_copies",
  ],
  messages: [
    "engagement_import_provenance", "engagement_notifications", "engagement_order_message_attachments",
    "engagement_order_message_reads", "engagement_order_messages", "engagement_search_tokens",
    "engagement_support_ticket_history", "engagement_support_ticket_messages", "engagement_support_tickets",
  ],
  billing_and_policies: [
    "compliance_invoice_lines", "compliance_provider_events", "compliance_receipt_refund_notes",
    "customer_billing_profiles", "payment_refunds", "payment_webhook_events", "payment_webhook_rejections",
    "policy_notice_recipients", "compliance_invoice_refunds", "compliance_payment_receipts", "payment_attempts",
    "policy_notices", "compliance_invoice_payments", "compliance_invoices",
  ],
  commerce_and_community: [
    "cart_items", "cart_upsell_acceptances", "cart_upsell_cart_states", "community_moderation_log", "community_posts",
    "community_reactions", "community_reports", "community_subscriptions", "community_topics",
    "intake_submission_revisions", "knowledge_article_feedback", "knowledge_article_view_dedup",
    "knowledge_attachment_tickets", "knowledge_search_logs", "onboarding_progress", "promo_check_attempts",
    "promo_redemptions", "referral_email_invites", "referral_reward_ledger", "report_runs", "carts",
    "intake_submissions", "referrals", "referral_codes",
  ],
  portable_and_trash: [
    "portable_exports", "portable_import_objects", "portable_import_records", "portable_import_steps",
    "portable_imports", "portable_mappings", "portable_package_reservations", "trash_cleanup_sweeps",
    "trash_idempotency_keys", "trash_purge_run_targets", "trash_retention_deferrals", "trash_purge_runs",
  ],
  customer_ids: [
    "customer_ref_history",
  ],
  accounts: [
    "api_keys", "assurance_accounts", "assurance_challenges", "assurance_email_codes", "assurance_passkeys",
    "assurance_recovery_codes", "community_profiles", "engagement_notification_preferences",
    "identity_sign_in_events", "identity_tokens", "platform_consent_records", "policy_accepted_copies",
    "policy_declines", "policy_enforcement_actions", "sso_identities", "user_sessions", "policy_acceptances", "users",
  ],
  jobs_and_mail: [
    "api_idempotency", "api_rate_windows", "api_request_log", "api_signature_nonces", "automation_run_steps",
    "automation_runs", "http_rate_limit_counters", "integration_production_dispatches", "integration_provider_checks",
    "integration_webhook_deliveries", "integration_webhook_delivery_attempts", "integration_webhook_events",
    "job_attempts", "mail_attempts", "mail_audit_verification", "mail_manual_resends", "mail_transport_attempts",
    "sso_auth_requests", "storage_oauth_attempts", "job_runs", "mail_outbox",
  ],
  backups: [
    "backup_archives",
  ],
  configuration: [
    "api_settings",
    "automation_secrets", "automation_versions", "automations",
    "promo_codes", "promo_batches",
    "cart_upsell_offers", "catalog_product_versions", "catalog_products", "catalog_groups",
    "community_categories", "identity_session_restrictions",
    "intake_questionnaire_versions", "intake_questionnaires",
    "integration_webhook_inbound_endpoints", "integration_webhook_subscriptions",
    "knowledge_article_attachments",
    "knowledge_article_relations", "knowledge_article_tags", "knowledge_article_versions", "knowledge_articles", "knowledge_categories",
    "mail_template_versions", "mail_templates",
    "onboarding_wizard_draft", "onboarding_wizard_versions", "onboarding_wizard",
    "order_workflow_imports", "order_workflow_drafts", "order_workflow_version_layouts", "order_workflow_versions", "order_workflows",
    "order_status_catalog",
    "platform_presentation_images", "platform_settings",
    "policy_enforcement_preferences", "policy_notice_preferences", "policy_versions", "policy_documents",
    "report_definitions",
    "sso_role_mappings", "sso_saml_certificates", "sso_configuration",
    "sharepoint_sync_config", "storage_order_folder_templates", "storage_assignments", "storage_connections",
    "trash_retention_state",
  ],
});

/**
 * Q25-13 (LD-25-18 / LD-25-19): small configuration table families with parent/child or bidirectional current-version
 * references that must commit in one fenced unit (strictly child-first, without joining to the parent so pre-existing
 * orphans are also removed). None of these tables own object-storage keys (`OBJECT_KEY_COLUMNS`) and all are class
 * CONFIG/REMOVE (predicate TRUE). `promo_codes` stays a batched `tableBatch` strictly before `promo_batches` because
 * a single promotion may hold up to 25,000 generated codes.
 */
export interface ConfigurationAtomicGroup {
  readonly key: string;
  readonly label: string;
  readonly tables: readonly string[];
}

export const CONFIGURATION_ATOMIC_GROUP_SPECS: readonly ConfigurationAtomicGroup[] = Object.freeze([
  { key: "automations", label: "automations", tables: ["automation_secrets", "automation_versions", "automations"] },
  { key: "catalog_products", label: "catalog products", tables: ["cart_upsell_offers", "catalog_product_versions", "catalog_products", "catalog_groups"] },
  { key: "intake_questionnaires", label: "intake questionnaires", tables: ["intake_questionnaire_versions", "intake_questionnaires"] },
  { key: "knowledge_articles", label: "knowledge articles", tables: ["knowledge_article_relations", "knowledge_article_tags", "knowledge_article_versions", "knowledge_articles", "knowledge_categories"] },
  { key: "mail_templates", label: "mail templates", tables: ["mail_template_versions", "mail_templates"] },
  { key: "onboarding_wizard", label: "onboarding wizard", tables: ["onboarding_wizard_draft", "onboarding_wizard_versions", "onboarding_wizard"] },
  { key: "order_workflows", label: "order workflows", tables: ["order_workflow_imports", "order_workflow_drafts", "order_workflow_version_layouts", "order_workflow_versions", "order_workflows"] },
  { key: "policies", label: "policies", tables: ["policy_enforcement_preferences", "policy_notice_preferences", "policy_versions", "policy_documents"] },
  { key: "sso", label: "single sign-on", tables: ["sso_role_mappings", "sso_saml_certificates", "sso_configuration"] },
  { key: "storage", label: "storage connections", tables: ["sharepoint_sync_config", "storage_order_folder_templates", "storage_assignments", "storage_connections"] },
]);

export const CONFIGURATION_ATOMIC_GROUPS: readonly (readonly string[])[] = Object.freeze(
  CONFIGURATION_ATOMIC_GROUP_SPECS.map((group) => group.tables),
);

/** Every table the run acts on, in delete order. */
export const DELETE_ORDER: readonly string[] = Object.freeze(TABLE_STAGES.flatMap((stage) => STAGE_TABLES[stage]));

/** Plain object-key columns of owner rows: the run deletes these objects before their rows (D9, B5). */
export const OBJECT_KEY_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  order_files: ["storage_key"],
  portable_exports: ["storage_key"],
  portable_import_objects: ["escrow_key", "prepared_key"],
  portable_imports: ["storage_key"],
  knowledge_article_attachments: ["storage_key"],
  platform_presentation_images: ["storage_key"],
});

/** Policy rows of kept administrators: removed first under option iii, because they reference policy versions. */
export const CONFIGURATION_PREREQUISITES: readonly string[] = Object.freeze([
  "policy_accepted_copies", "policy_declines", "policy_enforcement_actions", "policy_acceptances",
]);

function canonical(): string {
  const tables = Object.keys(TABLE_MANIFEST)
    .sort()
    .map((name) => `${name}=${TABLE_MANIFEST[name]!.class}`);
  const owners = OBJECT_OWNERS.map((o) => `${o.caller}|${o.namespace}|${[...o.ownerTables].sort().join(",")}|${o.fate}`).sort();
  const stages = TABLE_STAGES.map((stage) => `${stage}:${STAGE_TABLES[stage].join(",")}`);
  return ["rp.factory_reset.manifest/2", ...tables, "--", ...owners, "--", ...stages].join("\n");
}

/**
 * Stored on the run row at start (A4). `continue` refuses `MANIFEST_CHANGED` when the running release computes a
 * different value. Derived from the content, so any reclassification changes it without a hand-bumped number.
 */
export const MANIFEST_VERSION: string = createHash("sha256").update(canonical()).digest("hex").slice(0, 32);

/** Restricting or nulling foreign keys from a row the reset keeps to a table the reset removes rows from.
 * `no action` edges are why referenced accounts are erased in place, never deleted (B1, D5.9). `set null` edges
 * change a kept row only when a removed staff account is deleted (option i); they are declared so that nobody adds
 * one without a review. `manifest.test.ts` fails when the live schema has an edge not listed here, or vice versa. */
export interface KeptRowReference {
  readonly table: string;
  readonly column: string;
  readonly references: string;
  readonly onDelete: "no action" | "set null";
  readonly handling: "erase_in_place" | "set_null";
}

export const KEPT_ROW_REFERENCES: readonly KeptRowReference[] = Object.freeze([
  { table: "backup_archives", column: "requested_by_user_id", references: "users", onDelete: "set null", handling: "set_null" },
  { table: "backup_legal_holds", column: "created_by_user_id", references: "users", onDelete: "set null", handling: "set_null" },
  { table: "backup_legal_holds", column: "released_by_user_id", references: "users", onDelete: "set null", handling: "set_null" },
  { table: "backup_restore_drills", column: "requested_by_user_id", references: "users", onDelete: "set null", handling: "set_null" },
  { table: "backup_verifications", column: "requested_by_user_id", references: "users", onDelete: "set null", handling: "set_null" },
  { table: "cart_upsell_offers", column: "created_by_user_id", references: "users", onDelete: "set null", handling: "set_null" },
  { table: "catalog_product_versions", column: "created_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "customer_ref_reservations", column: "user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "identity_session_restrictions", column: "updated_by", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "intake_questionnaire_versions", column: "published_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "knowledge_article_attachments", column: "uploaded_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "knowledge_article_versions", column: "author_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "knowledge_articles", column: "author_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "knowledge_articles", column: "updated_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "mail_template_versions", column: "created_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "mail_template_versions", column: "published_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "mail_templates", column: "created_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "mail_templates", column: "updated_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "onboarding_wizard_draft", column: "updated_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "onboarding_wizard_versions", column: "published_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "order_workflow_drafts", column: "created_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "order_workflow_drafts", column: "updated_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "order_workflow_imports", column: "actor_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "order_workflow_versions", column: "created_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "policy_versions", column: "published_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
  { table: "promo_batches", column: "created_by_user_id", references: "users", onDelete: "no action", handling: "erase_in_place" },
]);
