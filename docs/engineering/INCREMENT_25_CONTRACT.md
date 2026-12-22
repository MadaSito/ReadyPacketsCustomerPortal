# Increment 25 contract — factory reset (DESIGN, revision 1)

Status: design only. No product code until the security design review is done and the lead rules.
Branch `feat/increment-25-factory-reset`, cut from `main` `565be7d2`. Server and contract: assurance_builder.
Client: client_builder (after the ruling). SIEM catalogue names: to be agreed with observability_builder.

Owner's need, summarised: an administrator can return the portal to an empty state. Every customer and everything
customers created goes. Administrators stay so the portal stays usable. This is the most destructive operation
in the product. Every shortcut is treated as a defect.

All names, hosts and identifiers in this file are synthetic (for example `portal.example.test`, "Zeus Greene").

## Where the code contradicts the brief (read first)

| # | Brief / ruling | What the code does today | Proposal |
| --- | --- | --- | --- |
| K1 | Ruling 9: "staged, idempotent and resumable **by the worker**", with ruling 2 "maintenance active" | While worker maintenance is on, the queue claims nothing and schedules nothing: `claim()` and `scheduleTick()` both return early on `gateDraining(tx)` (`server/modules/jobs/queue.ts`). A reset job would never run. | D9.1: a dedicated reset runner driven by the acting administrator's requests (bounded steps, durable run row, lease). No exception to the maintenance gate. Alternative B (one gate-exempt job type) is listed for the reviewer. |
| K2 | Ruling 8: reset events "queued to SIEM destinations before deletion starts" | During maintenance the audit sealer (`audit.chain.seal`, a scheduled job, `server/modules/audit/index.ts`) does not run, and SIEM delivery returns early when draining (`runDeliveryCycle`, `server/modules/siem/index.ts`). Nothing reaches SIEM until maintenance ends. | D8.3: the runner seals its own start event on demand and asks SIEM to **spool** (project into `siem_outbox`) without transmitting. Transmission happens when maintenance ends. The screen says so. Needs a small SIEM port (observability_builder). |
| K3 | Ruling 2: "maintenance active and queue drained" is enough | `queue_drained` describes the queue only, "not proof that unregistered web writers … have stopped" (`server/modules/jobs/API.md`). Worker maintenance does not block customer or staff sign-in or web writes. Customer-access maintenance (Increment 04) blocks customers only; staff are never blocked. | D2: require both worker maintenance **and** customer-access maintenance, and add a reset lock that refuses new non-administrator sessions and every non-reset write path that the runner deletes from (D9.4). |
| K4 | Ruling 5: remove "customer-ID history" | Permanent deletion keeps a keyed erasure token per customer ID in `customer_ref_reservations` so an ID is never reissued (`eraseCustomerRefsInTx`, `server/modules/identity/API.md`; trash invariant 8, `server/modules/trash/API.md`). Order folders in external storage are named from the order reference and customer ID (`server/modules/storage/rootLayout.ts`). | D5.3: remove the history rows and all readable IDs, but keep the keyed `erased:` reservation tokens, `order_reference_counters` and `compliance_sequences`. Otherwise a new customer can be given an old customer's ID or order number, and the folders the reset could not delete (ruling 10) would then match the new customer. |
| K5 | Ruling 5: remove "payment and invoice records held locally" and "policy acceptance records and stamped copies" | Permanent deletion today deliberately **keeps** issued invoices, receipts and refund notes ("Deleted order" / "Deleted account" labels, `server/modules/compliance/complianceTrashIncrement09.test.ts`) and keeps policy acceptances (onboarding note in trash invariant 2). | Follow the ruling (remove them) but make it visible: the preview names these as accounting and consent evidence, shows counts, and recommends exporting them first. Open question Q3: keep issued invoices by default instead? |
| K6 | Ruling 7(ii): "only if the process can do so safely — if only root can, give the root command" | Backups are not root-only. Archives are objects in the same private storage root (`newKey("backups")`, `server/modules/backup/index.ts`; `ObjectStorage`, `server/core/types.ts`). The backup unit runs as the same `readypackets` user (`deploy/systemd/readypackets-backup@.service`). The web process already deletes archives through retention (two-phase `RETENTION_PURGE_PENDING`, `server/modules/backup/retention.ts`). | D7.2: the process deletes backups itself through the existing two-phase path. No root command is needed. Held archives are never deleted (refuse, D2). |
| K7 | Ruling 2 preconditions | The scheduled backup (`readypackets-backup.timer`, daily 03:30 UTC) calls `runBackupDirect` from `scripts/ops/backup/run-backup.ts`, which does not check maintenance (pre-upgrade backups must run under maintenance). It could capture a half-reset database. | D9.5: `runBackupDirect` refuses with `FACTORY_RESET_IN_PROGRESS` while a reset run is open. |
| K8 | Ruling 7(iii) "reset integrations" | SIEM destinations live in `siem_destinations` with their credentials. Resetting them would drop the spooled reset events before delivery. | D7.3: SIEM destinations and the SIEM spool are always kept, even with the configuration option. |

## Step 1 — facts from `main` `565be7d2`

### a. Stores holding customer or order data

Source: `CREATE TABLE` statements in `migrations/*.sql` (223 tables) and the module schemas. The trash participant
manifest `EXPECTED_CONTAINER_PARTICIPANTS` (`server/modules/trash/service.ts`) lists the 21 modules that hold
per-customer or per-order rows: identity, assurance, orders, files, platform, jobs, portable, compliance,
billingProfile, cart, sharepoint, integrations, payments, engagement, community, knowledge, publicApi, automations,
referrals, promotions, onboarding.

| Category | Tables (prefix families) |
| --- | --- |
| Accounts and sessions | `users`, `user_sessions`, `identity_tokens`, `identity_sign_in_events`, `identity_session_restrictions`, `sso_identities`, `sso_auth_requests`, `assurance_accounts`, `assurance_challenges`, `assurance_email_codes`, `assurance_passkeys`, `assurance_recovery_codes`, `customer_billing_profiles`, `customer_maintenance` (settings, not personal) |
| Customer IDs | `customer_ref_history`, `customer_ref_reservations` |
| Orders and phases | `orders`, `order_acknowledgements`, `order_admin_tasks`, `order_completion_jobs`, `order_customer_grants`, `order_grants`, `order_import_provenance`, `order_line_items`, `order_lock_history`, `order_name_history`, `order_notes`, `order_phase_locks`, `order_policy_acceptances`, `order_question_answers`, `order_questions`, `order_reassignments`, `order_references`, `order_stage_progress`, `order_stage_runs`, `order_status_history`, `order_task_notes`, `order_task_waivers` |
| Order counters and workflows (configuration) | `order_reference_counters`, `order_status_catalog`, `order_workflows`, `order_workflow_versions`, `order_workflow_version_layouts`, `order_workflow_drafts`, `order_workflow_imports` |
| Files | `order_files`, `order_file_versions`, `order_file_customer_removals`, `file_access_log`, `file_archive_tickets`, `file_archives`, `file_download_tickets`, `file_playback_grants` |
| Messages, notifications, support | `engagement_order_messages`, `engagement_order_message_attachments`, `engagement_order_message_reads`, `engagement_notifications`, `engagement_notification_preferences`, `engagement_support_tickets`, `engagement_support_ticket_messages`, `engagement_support_ticket_history`, `engagement_import_provenance` |
| Payments | `payment_attempts`, `payment_refunds`, `payment_webhook_events`, `payment_webhook_rejections` |
| Invoices and receipts | `compliance_invoices`, `compliance_invoice_lines`, `compliance_invoice_payments`, `compliance_invoice_refunds`, `compliance_payment_receipts`, `compliance_receipt_refund_notes`, `compliance_provider_events`, `compliance_sequences` (counter) |
| Policies | `policy_acceptances`, `policy_accepted_copies` (stamped copies), `policy_declines`, `policy_enforcement_actions`, `policy_enforcement_preferences`, `policy_notice_preferences`, `policy_notice_recipients`, `policy_notices`; configuration: `policy_documents`, `policy_versions` |
| Jobs and mail | `job_runs`, `job_attempts`, `job_maintenance` (gate), `mail_outbox`, `mail_attempts`, `mail_transport_attempts`, `mail_manual_resends`, `mail_audit_verification`; configuration: `mail_templates`, `mail_template_versions` |
| Trash | `trash_purge_runs`, `trash_purge_run_targets`, `trash_idempotency_keys`, `trash_cleanup_sweeps`, `trash_retention_deferrals`, `trash_retention_state` |
| Portable bundles | `portable_exports`, `portable_imports`, `portable_import_objects`, `portable_import_records`, `portable_import_steps`, `portable_mappings`, `portable_package_reservations` |
| Commerce and engagement extras | `carts`, `cart_*`, `catalog_*` (configuration), `community_*`, `knowledge_*` (articles are configuration; `knowledge_search_logs` is usage data), `intake_*`, `promo_*`, `referral*`, `report_*`, `automation*`, `onboarding_*` (wizard versions are configuration, `onboarding_progress` is per customer), `platform_consent_records` |
| External-storage records | `storage_connections`, `storage_assignments`, `storage_managed_order_roots`, `storage_managed_file_copies`, `storage_file_copies`, `storage_copy_attempts`, `storage_order_folder_runs`, `storage_order_folder_sets`, `storage_order_folder_templates`, `storage_google_drive_folders`, `storage_oauth_attempts`, `sharepoint_order_sync`, `sharepoint_sync_config` |
| Public API | `api_keys`, `api_idempotency`, `api_rate_windows`, `api_request_log`, `api_signature_nonces`, `api_settings` |
| Security and rate limits | `security_incident*`, `security_correlation_state`, `operational_alerts`, `http_rate_limit_counters` |

Foreign keys: 172 `REFERENCES` clauses. 111 point at `users`: 97 `ON DELETE no action`, 8 `cascade`, 6
`set null`. Deletion must run child-first in a fixed order; a single `DELETE FROM users` would fail.

File storage: one private root `config.storageDir`, `/var/lib/readypackets/storage` on native
(`deploy/systemd/readypackets-runtime.conf` `ReadWritePaths`). Opaque keys in five namespaces: `files`, `staging`,
`exports`, `backups`, `quarantine` (`ObjectStorage.newKey`, `server/core/types.ts`). The implementation
(`server/modules/files/storage.ts`) validates every key against a fixed pattern (`parseKey`), opens directories
relative to the root handle with `O_NOFOLLOW`, and refuses files that are not regular, owned by the process user,
mode 0600 and single-linked. Branding images (`platform_presentation_images`) are in the same store.

Derived data: `engagement_search_tokens` (keyed blind-index search tokens over messages);
`knowledge_search_logs`; blind indexes on rows such as the e-mail index on `users` (removed with the row).
Pseudonyms in audit and SIEM are computed with `rp_pseudonym_key` (`readypackets-runtime.conf`); no pseudonym
map table was found.

### b. Backups

- Native: archives are `.rpbk` objects in the private storage root under the `backups` namespace, with rows in
  `backup_archives`, `backup_verifications`, `backup_restore_drills`, `backup_legal_holds`, `backup_remote_copies`.
  The backup unit `deploy/systemd/readypackets-backup@.service` runs as `User=readypackets`, the same user as the
  portal and worker, with its own database credential and backup key. Timer `readypackets-backup.timer`: daily
  03:30 UTC.
- The web process can list, create, verify, download and prune archives (`server/modules/backup/API.md`).
  Retention deletes in two phases and never deletes a held archive or the last-known-good verified archive
  (`server/modules/backup/retention.ts`). So the portal can delete local backups itself. Root is not required.
- Restore is operator command line only (`scripts/ops/restore/restore-isolated.ts`); sandbox root setting
  `backup.recovery.sandbox_root` (default `/var/lib/readypackets-recovery`, `server/modules/backup/settings.ts`).
  Restore sandboxes outside the storage root are not reachable by the portal process (`ProtectSystem=strict`).
- Off-site copies (`server/modules/backup/offsite.ts`) are never deleted by local retention.
- Docker: confirmed no backups. "Backups … **none** — the image has no database client and no backup key"
  (`deploy/docker/README.md`, comparison table). Operator copies of the Docker volumes are outside the portal.

### c. Audit log, hash chain, SIEM

- `server/modules/audit/chain.ts`: events are inserted unsealed; the sealer (job `audit.chain.seal`, every 10 s)
  appends them to `audit_chain` with consecutive `seq` and an HMAC link over the previous hash. Verification detects
  modified rows, deleted rows without a keyed retention tombstone, sequence gaps, reordering and tail truncation
  (head row plus Ed25519-signed checkpoints).
- Deleting or truncating `audit_events` or `audit_chain` outside retention makes verification fail (`missing`,
  seq gap, head mismatch). The only sanctioned removal is retention (`server/modules/audit/retention.ts`):
  policy bounds 30..3650 days, sealed rows only, legal-hold and open-case events kept, a keyed tombstone per
  removed event, a checkpoint per run.
- `audit_events` has no foreign key to `users`, so deleting users does not break audit rows; they keep the numeric
  actor id.
- SIEM: job `siem.deliver` (every 10 s) reads sealed events in `seq` order through `readEventsAfter`, projects them
  through the catalogue allowlist into `siem_outbox`, and transmits (`server/modules/siem/API.md`). During
  maintenance neither sealing nor delivery runs (K1, K2).
- Limit (stated in chain.ts): anyone holding the chain key can rewrite history; the independent SIEM copy and
  exported checkpoints are the mitigation.

### d. Building blocks

| Need | Existing block | Path |
| --- | --- | --- |
| Strong administrator | `requireStrongActor`: refuses e-mail proof for sign-in or step-up and any account ever e-mail-capable | `server/modules/assurance/admin.ts` |
| Fresh step-up | `hasFreshStepUp`, `STEP_UP_MAX_AGE_MS` = 10 min; in-transaction `sessions.assertCurrent` | `server/trpc/trpc.ts`, `server/modules/portable/transferPolicy.ts` (`assertCurrentTransferActor`) |
| Local administrator policy lock | `assurance.lockLocalAdministratorPolicy(tx)` | `server/modules/assurance/admin.ts` |
| Maintenance and drain | `isDraining(tx)`, `workerMaintenance()` states `open`/`unproved`/`draining`/`queue_drained` | `server/modules/jobs/admin.ts` |
| Customer access maintenance | `maintenance.customerAccess(tx)`, `identity.sessions.endAllCustomers` | `server/modules/jobs/API.md` (Increment 04) |
| Unknown outcomes | `job_runs.state = 'unknown' AND reconciled_at IS NULL` counted as `unresolved`; `reconcileMany` | `server/modules/jobs/admin.ts` |
| Mail unknown | `mail_outbox.state in ('held','unknown')` | `server/modules/jobs/admin.ts` (`health`) |
| Permanent deletion per customer and order | Trash coordinator with participant registry, fenced runs, per-target checkpoints | `server/modules/trash/service.ts`, `ports.ts`, `API.md` |
| Customer ID erasure | `eraseCustomerRefsInTx` | `server/modules/identity/API.md` |
| Legal holds | orders `lock_state = 'legal_hold'`; `audit_legal_holds`; `backup_legal_holds` | `server/modules/trash/service.ts`, migrations |
| Backup deletion | two-phase retention purge | `server/modules/backup/retention.ts` |
| Confined file deletion | `ObjectStorage.delete(key)` with `parseKey` | `server/modules/files/storage.ts` |
| Typed confirmation | trash (customer ID), audit retention (`REMOVE`), reconcile (`RECONCILED`) | as listed |
| Canonical host | `config.canonicalOrigin` (`RP_CANONICAL_ORIGIN`) | `server/config/env.ts` |

Why the trash coordinator is not reused as-is: it refuses while draining or under customer maintenance
(`isMaintenanceBlockingCleanup`), it tombstones `users` rather than deleting them, it keeps invoices and policy
acceptances, and its files and sharepoint participants call external providers to delete copies
(`EXTERNAL_COPIES_UNREACHABLE`, invariant 5). Ruling 10 forbids external calls. The reset reuses its
**participant idea and lock order**, not its run.

### e. External systems the portal cannot or must not clean

- SharePoint and other storage connections: folders and copies recorded in `sharepoint_order_sync`,
  `storage_managed_order_roots`, `storage_managed_file_copies`, `storage_file_copies`, `storage_google_drive_folders`.
- Payment providers (Stripe, Square): payments, refunds and customers at the provider; local mirrors in
  `payment_*` and `compliance_provider_events`.
- Mail already sent: in recipients' mailboxes and the provider's logs.
- SIEM copies: everything already transmitted.
- Off-server backup copies: `backup_remote_copies` destinations.
- Not found: any portal-held copy of mail bodies beyond the encrypted outbox (expires within 72 h, `jobs/API.md`).

## Design

### D1 — Who (ruling 1, accepted)

1. New capability `platform.factory_reset`, granted to `admin` only in `shared/capabilities.ts`, never to staff,
   never in any public-API scope, never accepted from a portable import (the importer has no path to it).
2. The router procedure requires a full session (no pending steps), live role `admin` re-read inside the
   transaction, `requireStrongActor`, and a step-up taken **after** the preview was issued and no older than
   2 minutes at confirmation (tighter than the general 10 minutes).
3. API-token sessions are refused before any other check (`FACTORY_RESET_INTERACTIVE_ONLY`).

### D2 — Preconditions (ruling 2, extended by K3)

Checked at preview, at confirmation (inside the confirming transaction, rows locked `FOR SHARE`) and at each runner
step. No bypass flags. Each failure returns one plain reason:

| Code | Plain reason |
| --- | --- |
| `MAINTENANCE_REQUIRED` | Turn on maintenance and wait until the queue is drained. |
| `QUEUE_NOT_DRAINED` | Jobs are still running. Wait until the queue shows "Queue drained". |
| `UNKNOWN_OUTCOMES` | Some jobs or messages have an unknown outcome. Reconcile them first. |
| `CUSTOMER_MAINTENANCE_REQUIRED` | Turn on customer access maintenance so customers cannot sign in. |
| `LEGAL_HOLD_PRESENT` | An order, backup or audit record is under legal hold. Release it first or do not reset. |
| `RESET_ALREADY_RUNNING` | Another reset is in progress. |
| `BACKUP_RUNNING` | A backup is being written. Wait for it to finish. |
| `PORTABLE_TRANSFER_OPEN` | A portable import or export is not finished. |
| `TRASH_PURGE_OPEN` | A permanent deletion is still running. |

Legal holds: the reset refuses rather than skipping held items. Skipping would leave a partial reset with
customer data that the screen calls "removed".

### D3 — Preview (ruling 3, accepted)

`platform.factoryReset.preview({ options })` returns server-computed fields only:
`removed[]` and `kept[]` (category key, plain label, count), `external[]` (fixed list from Step 1e with local counts,
for example "SharePoint order folders recorded: 12"), `evidenceWarnings[]` (invoices, receipts, policy acceptances),
`options` echoed, `confirmationHost` (the host of `config.canonicalOrigin`), `previewToken`, `expiresAt`.
No names, e-mail addresses or customer IDs are returned, only counts.

Token: `previewToken = base64url(payload) + "." + HMAC(rp_token_hash_key, payload)` via the existing keyed-hash
service. `payload = { v, actorUserId, sessionId, options, fingerprint, issuedAt, expiresAt }`, lifetime 10 minutes.
`fingerprint` = SHA-256 over the per-category counts plus the maximum row id of each removed table, the
configuration version counters (when option iii is on) and the list of administrator ids kept. A preview is stale
when the token is expired, issued to another session, or the fingerprint recomputed at confirmation differs.

### D4 — Confirmation (ruling 4, accepted)

`platform.factoryReset.confirm({ previewToken, confirmationHost })`: high-risk rate category, step-up per D1.2,
`confirmationHost` compared case-insensitively with the canonical host, token verified and fingerprint recomputed
inside the transaction that creates the run row. Stale → `FACTORY_RESET_PREVIEW_STALE` ("The data changed since you
looked. Review the new preview."). One active run is enforced by a unique slot column (pattern from
`trash_cleanup_sweeps.active_slot`).

### D5 — Always removed (ruling 5, with K4 and K5)

1. Every non-administrator account (customers, and staff only with option i) and everything tied to it: sessions,
   tokens, sign-in events, SSO identities, assurance factors, billing profiles, consent records, notification
   preferences, onboarding progress, API keys.
2. Every order and everything hanging off it (all `order_*` rows above except counters, status catalogue and
   workflows), files and versions, file tickets and logs, messages, attachments, reads, support tickets,
   notifications, search tokens, carts, intake answers, promotions and referral usage, community and knowledge
   usage logs, report snapshots, automation run history.
3. Order file objects and every other object in the `files` (except branding images unless option iii),
   `staging`, `exports` and `quarantine` namespaces.
4. Payment and invoice records held locally, policy acceptances, declines, notices and stamped copies.
5. Customer-ID history rows and the readable current IDs. Kept: the keyed `erased:` reservation tokens,
   `order_reference_counters`, `compliance_sequences` (K4). No number or ID is ever reissued.
6. Portable bundles (rows and `exports` objects), trash tables, job history (`job_runs`, `job_attempts` in terminal
   states), mail outbox and attempts.
7. Local records of external copies (`sharepoint_order_sync`, `storage_managed_*`, `storage_file_copies`, folder
   runs). Before removal the runner writes their counts per provider into the final report (counts only).
8. `security_incident*`, `operational_alerts` and `http_rate_limit_counters` rows that reference removed users.

Not removed by default: audit tables (D8), backups (option ii), configuration (option iii).

### D6 — Always kept (ruling 6, extended)

Administrator accounts (every `role = 'admin'` row, whatever its status) with their credentials, factors, passkeys,
recovery codes, sessions of the acting administrator, and their own security history; key material (outside the
database); the release; the migration ledger; the maintenance gate rows; the audit tables; SIEM destinations,
cursor and spool (K8); the reset run table; the counters in D5.5; `platform_reencrypt_checkpoints`.

Administrators' own rows in removed categories (for example an administrator's notifications) are removed with the
category. Every session except the acting administrator's current session is revoked, administrators included.

### D7 — Options (ruling 7)

Each is off by default, named on the preview with its own counts, and part of the token payload.

1. Option i — also remove staff accounts. Same treatment as customers. Orders assigned to removed staff are
   already removed.
2. Option ii — also delete backups stored on this server (K6). Uses the existing two-phase retention deletion,
   including the last-known-good archive (the only intentional exception to retention's rule, stated on screen).
   Refused if any archive is held (D2). Off-site copies are not touched and are listed. Native only; on Docker the
   option is not shown ("This installation keeps no backups").
3. Option iii — also reset configuration to shipped defaults: platform settings, workflows and status catalogue,
   catalogue, policy documents and versions, mail templates, branding and images, knowledge articles, onboarding
   wizard versions, storage connections and integrations, public-API settings. Never reset: SIEM destinations,
   settings marked `ownerWriteOnly`, and any setting whose default would lock out the remaining administrators. The
   lock-out rule: after the reset every kept administrator must be able to sign in with local authentication and
   their own strong factor. Concretely the local administrator policy (`assurance_local_admin_policy`) is set to
   allow local sign-in, SSO enforcement is turned off, and session restrictions (IP allowlists) are cleared. The
   preview lists these three effects.

### D8 — Audit (ruling 8)

1. The audit log is always kept. Recommendation: **do not offer** an option to clear it. Reasons: (a) the reset is
   the single action an attacker with a stolen administrator session most wants to hide, and clearing evidence in
   the same action defeats ruling 8's own goal; (b) audit retention already removes old events lawfully, with
   tombstones and checkpoints, within the 30..3650-day policy; (c) SIEM copies would remain anyway, so the local
   clear gives no real privacy gain; (d) a "new chain beginning with the old final hash" is still a local record
   that the chain-key holder can rewrite, so it adds no evidence beyond the checkpoint that retention already
   writes. The reviewer is asked to judge.
2. Events, one request id across the whole run (`run_public_id` attribute), counts only, no personal data:
   `platform.factory_reset.previewed`, `platform.factory_reset.confirmed`, `platform.factory_reset.refused`,
   `platform.factory_reset.stage_completed`, `platform.factory_reset.stage_failed`,
   `platform.factory_reset.completed`. Names to be agreed with observability_builder before build.
3. Ordering: the `confirmed` event is written in the confirming transaction. Before the first deletion the runner
   (a) seals pending audit events on demand (`sealPending`), (b) writes a signed checkpoint, (c) calls a new SIEM
   port `spoolNow()` that projects sealed events into `siem_outbox` for every enabled destination without
   transmitting and without the drain check (K2). If an enabled destination cannot spool (spool full, destination
   failing) the run stops before deleting with `SIEM_SPOOL_UNAVAILABLE`. Transmission happens when maintenance
   ends; the screen says "Your SIEM receives these events when maintenance is turned off."

### D9 — Execution (ruling 9, changed by K1)

1. Runner: `platform_factory_reset_runs` row (state, stage, per-stage counts, lease owner, fencing token,
   `lease_expires_at`, options, fingerprint, actor). The acting administrator's screen calls
   `platform.factoryReset.continue({ runId })`; each call takes the lease, performs one bounded step (at most 500
   rows per table or 200 objects), commits, and returns progress. A closed browser leaves the run `paused`; any
   strong administrator can continue it after the lease expires (step-up required). Alternative B for the reviewer:
   one job type exempt from the drain gate. Not recommended: it weakens the guarantee that maintenance means no
   background work.
2. Stages, fixed order, each idempotent (deletes by "what is left", never by a list captured earlier):
   `revoke_sessions` → `siem_spool` → `external_records_report` → `orders_and_children` → `files_objects` →
   `messages_and_notifications` → `billing_and_policies` → `accounts` → `portable_trash_jobs_mail` →
   `backups` (option ii) → `configuration` (option iii) → `verify` → `report`.
3. Rows are removed child-first in a fixed order derived from the foreign-key graph, with a test that fails if a new
   table referencing `users` or `orders` is not placed in it (same role as the trash manifest test).
4. Reset lock: while a run is open, identity refuses new sessions for every non-administrator
   (`FACTORY_RESET_IN_PROGRESS`), and the write paths of the removed modules refuse. Payment webhooks for removed
   orders are answered as today for unknown orders (recorded rejections).
5. `runBackupDirect` refuses while a run is open (K7).
6. Objects: deleted only through `ObjectStorage.delete(key)`, whose key pattern and root-relative, no-follow open
   already confine it. Keys come from the database rows and are re-validated by `parseKey`; a key that fails is
   counted as `not_removed.invalid_key`, never resolved as a path. An orphan sweep of the four namespaces uses the
   storage module's own directory walk (no paths from data).
7. Crash: any stage may stop between commits. The screen reads the run row and shows the current stage, counts so
   far and a Continue button. Nothing is reported removed until its stage commits.
8. `verify` recounts every category; any non-zero count is listed as "not removed" with a reason. The final report
   (screen and an e-mail to administrators, counts only) lists removed, kept, not removed, external.

### D10 — External systems (ruling 10, accepted)

No provider calls at any stage. The preview and the report show a fixed block: "Not changed by this reset:
SharePoint and other connected storage folders; records at your payment provider; e-mail already sent; copies held
by your SIEM; backup copies stored off this server." with the local counts from D5.7.

### D11 — Abuse limits (ruling 11)

1. Rate limits: preview 10 per hour per administrator; confirm 3 per day per installation.
2. One reset at a time (D4 unique slot).
3. Security e-mail to every administrator at confirmation and at completion (and on `stage_failed`). Because the
   queue is drained, these are queued into the mail outbox and sent when maintenance ends; the screen says so.
   Open question Q4: send the confirmation mail directly, bypassing the queue.
4. Second-administrator approval: offer as an optional setting `platform.factory_reset.require_second_admin`, off
   by default, refused to enable when fewer than two strong administrators exist. When on, confirmation creates a
   pending run that a different strong administrator approves with step-up within 30 minutes. Recommendation:
   defer to a later increment (Q2).

### D12 — Native and Docker

| Aspect | Native | Docker |
| --- | --- | --- |
| Backups option | shown | not shown, no backups |
| Storage root | `/var/lib/readypackets/storage` | storage volume (same code path) |
| Backup timer exclusion (D9.5) | needed | not applicable |
| Off-server copies | possible | operator volume copies, listed as external |
| Maintenance and drain | same | same |

### D13 — Migration, SIEM, tests, scope

Migration (additive, one): `platform_factory_reset_runs` (D9.1) and one setting row only if Q2 is accepted. No
column changes on existing tables.

SIEM catalogue: the six events in D8.2, category `admin` (confirmed, refused) and `system` (stage, completed),
forwarded attributes `run_public_id`, `stage`, `options`, forwarded safe counts per category; nothing withheld
because nothing personal is recorded. Owner: observability_builder.

Tests to add (server unless marked):
1. Staff, customer and API-token principals are refused (`FORBIDDEN`) and nothing is written.
2. An administrator whose method is e-mail, or who was ever e-mail-capable, is refused (`STRONG_VERIFICATION_REQUIRED`).
3. Step-up older than the preview, or older than 2 minutes, is refused.
4. Wrong host phrase is refused.
5. Stale preview: data changed, options changed, token expired, other session — each refused.
6. Each precondition in D2 refuses with its code.
7. Mid-run crash: kill after each stage commit and mid-stage; continue completes; counts add up; no double counting.
8. Lease takeover by a second administrator after expiry; a stale holder's write is fenced out.
9. Path confinement: rows with keys containing `..`, absolute paths, symlinks in the store → not followed, counted
   as not removed; nothing outside the root changes.
10. Administrators survive with credentials and factors and can sign in afterwards; the acting session survives;
    all others are revoked.
11. Counters kept: a customer created after the reset gets a new customer ID and order numbers continue.
12. Audit chain verifies after the reset; the reset events are in the chain and in `siem_outbox` before the first
    delete.
13. Option ii deletes local archives and never off-site copies; refused under a backup hold.
14. Option iii: an administrator who had SSO enforced can still sign in locally afterwards.
15. Upgrade afterwards: run the migration suite and the release upgrade path on a reset database.
16. FK-order manifest test (D9.3).
17. Client (client_builder): screen renders only server fields; axe-clean; states paused, failed, completed.

Out of scope: any change to external systems; restoring a reset; clearing the audit log (unless the reviewer and
lead decide otherwise); Docker backups; per-customer selective reset; second-administrator approval (if Q2 defers it).

## Open questions for the lead

- Q1. Execution model: request-driven runner (recommended) or a drain-exempt job type?
- Q2. Second-administrator approval: build now as an optional setting, or defer?
- Q3. Issued invoices and receipts: remove as ruled (with warnings), or keep by default with an option to remove?
- Q4. Security e-mails during maintenance: queue them (sent after maintenance ends) or send directly?
- Q5. Audit clear option: confirm it is not offered.
- Q6. Disabled or trashed administrator accounts: keep (recommended) or remove?
- Q7. Changes needed in other owners' modules: jobs (backup exclusion and reset lock reads), identity (session
  refusal during a run), SIEM (`spoolNow` port), trash (reset lock). Who builds each?
