# Increment 25 contract — factory reset (DESIGN, r2.1: revision 2 with addenda A and B)

Status: revision 2, design only. No product code until security reviewer says the design is ready to build and
the lead confirms. r2 writes in the lead's rulings (two messages, 10:18 and 10:19) and the reviewer's r1 findings
M1–M5, L1–L5 and N1–N7, and adds a frozen API (section "Frozen API"). Addendum A (lead's rulings on r2, 10:25)
is at the end, before the appendix. Addendum B (r2.1: the reviewer's r2 re-read and the lead's ruling, 10:28)
follows it. Where they differ, B wins over A and both win over the body. The Frozen API is re-frozen as r2.1 (B8).

Branch `feat/increment-25-factory-reset`, cut from `main` `565be7d2`. Owners:
- Server, contract, central gate, files sweep and owner manifest, strong-actor port, backup interleaving, and the
  jobs, identity and trash hooks: assurance maintainer. The identity-side diff goes to identity maintainer for a read.
- SIEM `spoolNow` / `transmitNow` port, on-demand sealing use, catalogue entries and projection: observability maintainer.
- Screen: client maintainer, after the API is frozen and the lead gives the word.

Owner's need, summarised: an administrator can return the portal to an empty state. Every customer and everything
customers created goes. Administrators stay so the portal stays usable. This is the most destructive operation
in the product. Every shortcut is treated as a defect.

All names, hosts and identifiers in this file are synthetic (for example `portal.example.test`).

## r2 change log

| Item | Source | Where |
| --- | --- | --- |
| Request-driven runner, no worker exemption, cannot be cancelled once deleting | K1/Q1, N2 | D9 |
| Fixed 10-minute cancel window before any delete; start deadline | N5 (adopted) | D4, D9.2 |
| Direct mail and direct SIEM transmit before any delete; stop if every channel fails; no-off-box acknowledgement | M5, Q4 changed | D8.3 |
| Spool for stage and finish events; mails queued after the outbox stage | K2, Q4 | D8.4 |
| One central gate refusing every writer except the runner; maintenance cannot be turned off; entry-point manifest test | M1, K3 | D10 |
| Objects deleted by owner rows; `sweepNamespace` with an owner manifest test | M2 | D11 |
| Actor must be a local session of a local strong administrator; break-glass rule; lock-out count | M3, L5 | D1, D7.3 |
| Security incidents, alerts and abuse protection kept | M4 | D6, appendix |
| Backup and reset serialise through `backup_archives` | L1, K7 | D12 |
| DELETE only; no TRUNCATE, no AUTO_INCREMENT change, no foreign-key-check disabling; id-not-reused test | L2, lead | D9.5 |
| Preview token: domain-separated HMAC, constant-time compare, single use | L3, lead | D3 |
| Webhooks answered with retryable 503, nothing recorded | L4 | D10 |
| Only holds on removed data block; audit holds do not | N4, K5 | D2 |
| Evidence-exported acknowledgement when invoices, receipts or acceptances exist | N6 | D3, D4 |
| Backup deletion is its own entry point; retention untouched | N7 | D7.2 |
| Preview says what stays (audit with pseudonymous references, incidents, erased tokens, counters) | N1 | D3 |
| Second-administrator approval deferred | Q2 | Out of scope |
| Every administrator-role account kept, disabled or trashed included; count shown | Q6 | D6 |
| SIEM destinations, audit retention settings and the egress allowlist never reset | K8 widened | D6, D7.3 |
| Classification manifest of all 223 tables and 5 namespaces; test fails on unclassified | lead | D5, appendix |
| Last verified backup time on the preview, recommended not required | lead | D3 |
| After-reset checks: consistency, chain, new customer and order, upgrade | lead | D14 |
| SIEM attribute `run_public_id` withheld (in `SIEM_NEVER_FORWARDED_ATTRIBUTE_KEYS`); correlation uses the resource ref | observability maintainer | D8.2 |

## Where the code contradicts the brief (r1, kept for the record)

| # | Brief / ruling | What the code does today | Ruled |
| --- | --- | --- | --- |
| K1 | "resumable by the worker" with maintenance on | `claim()` and `scheduleTick()` return early on `gateDraining(tx)` (`server/modules/jobs/queue.ts`). | Request-driven runner (D9). |
| K2 | events "queued to SIEM before deletion" | The sealer `audit.chain.seal` is a scheduled job; `runDeliveryCycle` returns early when draining (`server/modules/siem/index.ts`). | Direct transmit of the confirmed event (D8.3) plus spool (D8.4). |
| K3 | "maintenance and drained" is enough | `queue_drained` is "not proof that unregistered web writers … have stopped" (`server/modules/jobs/API.md`). | Customer maintenance plus a central gate (D10). |
| K4 | remove customer-ID history | `eraseCustomerRefsInTx` keeps keyed `erased:` tokens so IDs are never reissued; external folders are named from order and customer references (`server/modules/storage/rootLayout.ts`). | Keep tokens and counters (D5.5). |
| K5 | remove invoices and acceptances | Permanent deletion keeps them today (`server/modules/compliance/complianceTrashIncrement09.test.ts`). | Remove, with warning and acknowledgement (D3, D4). |
| K6 | backups maybe root-only | Archives live in the private store (`newKey("backups")`); the backup unit runs as `readypackets`. | The portal deletes them (D7.2). |
| K7 | backup during reset | `runBackupDirect` does not check maintenance. | Refuses under the gate (D12). |
| K8 | reset integrations | SIEM destinations hold the reset's evidence path. | Never reset (D6). |

## Step 1 — facts from `main` `565be7d2`

Unchanged from r1 except where marked. Paths are on `main`.

### a. Stores

223 tables (`CREATE TABLE` in `migrations/*.sql`; no `DROP TABLE`). Every one is classified in the appendix.
172 foreign keys; 111 reference `users` (97 `ON DELETE no action`, 8 `cascade`, 6 `set null`). Kept configuration
rows can reference staff accounts (for example knowledge article authors, mail template editors, policy version
publishers, all `no action`), which matters for option i (D5.9).

One private storage root `config.storageDir` (`/var/lib/readypackets/storage` on native,
`deploy/systemd/readypackets-runtime.conf`). Five namespaces (`ObjectStorage.newKey`, `server/core/types.ts`). The
store validates keys with a module-private `parseKey` (`server/modules/files/storage.ts`), opens relative to the
root with `O_NOFOLLOW`, and refuses anything not a regular, process-owned, 0600, single-link file. Its only
directory walk today is `sweepStaging` (staging namespace, upload-owned leaves).

`newKey` callers and owners (reviewer M2, verified):

| Namespace | Caller | Owner rows | Reset class |
| --- | --- | --- | --- |
| `files` | `files/index.ts` (uploads, versions) | `order_files`, `order_file_customer_versions` | removed |
| `files` | `knowledge/service.ts` | `knowledge_article_attachments` | configuration |
| `files` | `platform/presentation.ts` | `platform_presentation_images` | configuration |
| `files` | `portable/importService.ts` (adopted file versions) | `order_files` after adoption | removed |
| `staging` | `files/index.ts`, `portable/importService.ts` | upload sessions, import objects | removed |
| `exports` | `files/archives.ts` | `file_archives` | removed |
| `exports` | `portable/exportService.ts` | `portable_exports` | removed |
| `exports` | `audit/exports.ts` | `audit_exports` | **kept** |
| `quarantine` | `portable/importService.ts` | `portable_import_objects` | removed |
| `backups` | `backup/index.ts` | `backup_archives` | option ii |

Derived data: `engagement_search_tokens`, `knowledge_search_logs`, `knowledge_article_view_dedup`, row blind indexes.
No pseudonym map table (pseudonyms are keyed HMAC under `rp_pseudonym_key`).

### b. Backups

Native: `.rpbk` objects in the `backups` namespace with rows in `backup_*`. The unit
`deploy/systemd/readypackets-backup@.service` runs as `readypackets` with its own database account; per
`deploy/mysql/accounts.sql` that account has SELECT on the schema and UPDATE only on `backup_archives` (reviewer L1).
Timer: daily 03:30 UTC. The portal already deletes archives through two-phase retention
(`server/modules/backup/retention.ts`), which never deletes a held or the last-known-good archive. Off-site copies
(`server/modules/backup/offsite.ts`) are never deleted locally. Restore is command line only. Docker: no backups
(`deploy/docker/README.md`).

### c. Audit and SIEM

HMAC chain, sealer takes `audit_chain_head` `FOR UPDATE` (`server/modules/audit/chain.ts`), signed checkpoints,
keyed retention tombstones (`server/modules/audit/retention.ts`, 30..3650 days). Any other deletion breaks
verification. `audit_events` has no foreign key to `users`; it keeps numeric actor ids, pseudonyms and public ids.
SIEM reads sealed events only; neither sealing nor delivery runs while draining.

### d. Building blocks

`requireStrongActor` (`server/modules/assurance/admin.ts`, local to the service, needs a port, L5); break-glass
rule `wouldLoseLastLocalAdministrator`, `assertLocalAdministratorRemains`, `breakGlassHealth`
(`server/modules/assurance/breakGlass.ts`); `hasFreshStepUp` (`server/trpc/trpc.ts`); `workerMaintenance()` and
unresolved unknown outcomes (`server/modules/jobs/admin.ts`); customer access maintenance (`server/modules/jobs/API.md`);
trash coordinator lease and fencing pattern (`server/modules/trash/service.ts`); `eraseCustomerRefsInTx`
(`server/modules/identity/API.md`); legal holds (orders `lock_state = 'legal_hold'`, `backup_legal_holds`,
`audit_legal_holds`); backup two-phase deletion; `config.canonicalOrigin` (`server/config/env.ts`); the isolated
routers for the public API and webhooks (`server/http/isolatedRoutes.ts`) and the module raw routes
(`server/http/moduleRoutes.ts`).

### e. External systems

SharePoint and other storage connections; payment providers; mail already sent; SIEM copies; off-server backups.
Not touched by the reset (D13).

## Design

### D1 — Who

1. Capability `platform.factory_reset`, `admin` only (`shared/capabilities.ts`); never staff; never in a public-API
   scope; no import path.
2. Every factory-reset procedure, including reads that reveal run state, requires:
   - a full interactive session, no pending steps, re-read inside the transaction (`sessions.assertCurrent`);
   - live role `admin`;
   - a **local** session (password plus portal factor), not an SSO session (M3/L5);
   - the account is a local administrator per the break-glass rule;
   - the strong-actor rule through a new exported port `assurance.strongActor.assertInTx(tx, principal)` wrapping
     `requireStrongActor` (no e-mail proof, never e-mail-capable).
3. API-token principals are refused first (`INTERACTIVE_ONLY`). Read-only `readiness` and `current` are also
   available to any full administrator so the readiness screen can show "reset in progress" (K3); they return no
   counts of personal data.
4. Step-up freshness (`stepUpAt`, at most 2 minutes old at the call):
   - `confirm`: step-up taken after the preview was issued;
   - `start`: step-up taken after `confirmedAt`;
   - `continue`: a fresh step-up when the lease has lapsed or the caller is not the lease holder; otherwise the
     step-up that started or last took over the run;
   - `cancel`, `abandon`: a fresh step-up.

### D2 — Preconditions

Checked at preview, at confirm (inside the run-creating transaction, singleton rows locked `FOR SHARE`), at start,
and at every step. No bypass flags.

| Reason code | Plain reason |
| --- | --- |
| `MAINTENANCE_REQUIRED` | Turn on maintenance and wait until the queue is drained. |
| `QUEUE_NOT_DRAINED` | Jobs are still running. Wait until the queue shows "Queue drained". |
| `UNKNOWN_OUTCOMES` | Some jobs or messages have an unknown outcome. Reconcile them first. |
| `CUSTOMER_MAINTENANCE_REQUIRED` | Turn on customer access maintenance so customers cannot sign in. |
| `LEGAL_HOLD_PRESENT` | An order is under legal hold, or a backup is held and you chose to delete backups. Release the hold through its own screen first. |
| `RESET_ALREADY_OPEN` | Another reset is scheduled or in progress. |
| `BACKUP_RUNNING` | A backup is being written. Wait for it to finish. |
| `PORTABLE_TRANSFER_OPEN` | A portable import or export is not finished. |
| `TRASH_PURGE_OPEN` | A permanent deletion is still running. |

Holds: only holds on data the reset removes block it — order legal holds always, backup holds when option ii is
chosen. Audit legal holds do not block because the audit log is kept (N4). The reset is never a way round a hold.

### D3 — Preview

`factoryReset.preview` (a mutation: it issues a token, is rate limited and audited). Server fields only, counts only:

- `removed[]`, `kept[]`, `resetByConfiguration[]`: `{ category, label, count }` (categories in D8.2).
- `stays[]` (N1), fixed plain lines: the audit log with its pseudonymous references and public ids; security
  incidents, alerts and abuse-protection records; retired customer IDs as keyed tokens; order and invoice number
  counters ("customer IDs and order numbers are never reissued, because folders in connected storage are not
  deleted").
- `external[]`: the fixed list from D13 with local counts.
- `administratorsKept`: `{ total, disabled, trashed, losingAccess }`. `losingAccess` counts kept administrators
  who could not sign in after the configuration option (SSO-only accounts when SSO is reset); 0 when the option
  is off.
- `evidence`: `{ mailRecipients, siemDestinations, offBoxEvidence: boolean }`.
- `lastVerifiedBackupAt` (ISO or null) and a fixed recommendation line; not required.
- `requiredAcknowledgements[]`: `evidence_exported` when issued invoices, receipts or policy acceptance records
  exist (N6); `no_off_box_evidence` when no mail route and no enabled SIEM destination exist (M5).
- `confirmationHost`: host of `config.canonicalOrigin`.
- `cancelWindowMinutes`: 10.
- `previewToken`, `expiresAt` (10 minutes).

Token (L3): `payload = { v: 1, actorUserId, sessionId, options, requiredAcknowledgements, counts, fingerprint,
issuedAt, expiresAt, nonce }`; `token = base64url(payload) + "." + base64url(HMAC-SHA-256(K, "rp.factory_reset.preview/1|" + base64url(payload)))`
with `K` the token-hash key through the existing keyed-hash service. Verified with a constant-time compare.
`fingerprint` = SHA-256 over the per-category counts, the maximum `id` of each removed or erased table that has an
auto-increment `id` (count only for the others), the configuration row versions when option iii is on, and the
sorted ids of kept administrators. Single use: `SHA-256(token)` is stored in the run row under a unique index.

### D4 — Confirm, cancel window, start

1. `factoryReset.confirm({ previewToken, confirmationHost, acknowledgements })`: high-risk rate category; D1
   checks; host compared case-insensitively; token verified; every `requiredAcknowledgements` entry must be `true`;
   fingerprint recomputed inside the transaction that inserts the run row. Stale →
   `PREVIEW_STALE` ("The data changed since you looked. Review the new preview.").
2. Confirm deletes nothing. It creates the run in state `scheduled`, takes the central gate (D10), writes
   `platform.factory_reset.confirmed`, then performs the evidence step (D8.3).
3. Cancel window: fixed 10 minutes from `confirmedAt` (not a setting). Any local strong administrator may
   `cancel` (fresh step-up): state `cancelled`, gate released, `platform.factory_reset.cancelled` audited, direct
   notices sent as in D8.3.
4. After the window, the acting administrator or another local strong administrator presses `start` (fresh
   step-up). Start deadline: 60 minutes after the window ends. If not started by then the next read or call moves
   the run to `expired`, releases the gate and audits `platform.factory_reset.expired`. Amended by Addendum C (D3):
   a housekeeping sweep also records the expiry, so the notice goes out when nobody looks.
5. From the first delete the run can only be continued or abandoned (D9.6), never cancelled (N2).

### D5 — Classification manifest

1. One manifest in code, `server/modules/factoryReset/manifest.ts`, assigns every table one class:
   `REMOVE` (all rows), `REMOVE_OWNED` (rows of removed accounts; administrators' rows kept), `ERASE` (rows kept,
   values replaced by keyed tokens), `KEEP`, `CONFIG` (reset to shipped defaults only with option iii), `BACKUP`
   (option ii). The appendix is the r2 content of that manifest.
2. Every storage namespace is classified with its owners (table in Step 1a).
3. Test `manifest.test.ts`: reads the live schema of a migrated test database (`information_schema.tables`) and
   fails when a table is unclassified or classified but absent. A second test fails when a `newKey` caller has no
   declared owner (D11). No "delete everything except" logic anywhere.
4. Always removed: every non-administrator account (customers; staff only with option i) and every row classified
   `REMOVE` or `REMOVE_OWNED`, and their objects.
5. Customer IDs (K4): `customer_ref_history` rows removed; `customer_ref_reservations` rewritten to keyed `erased:`
   tokens with `eraseCustomerRefsInTx`; `order_reference_counters` and `compliance_sequences` kept.
6. Derived counters on kept rows are recomputed in `verify` (for example `community_categories.topic_count`,
   `promo_codes.redemption_count` when option iii is off).
7. Administrators' own rows in `REMOVE` tables (for example their notifications) are removed with the table.
8. Rows the reset itself writes after a stage (its queued mails) are written after that stage completes.
9. Removed accounts: customers are erased in place, not deleted (r2.1, B1). Staff accounts are deleted. A removed staff account still referenced by a kept row (only possible under option i
   without option iii, for example a knowledge article author) is erased in place with the existing identity
   tombstone routine (`purged_at`, keyed e-mail placeholder, name erased, factors and sessions removed) and counted
   as `staff_erased_in_place`. Authorship is never rewritten.

### D6 — Always kept

Every administrator-role account, disabled or trashed included (Q6), with credentials, factors, passkeys and recovery
codes and their own sign-in history; the acting administrator's current session (all other sessions are revoked,
administrators included); key material; the release; the migration ledger; maintenance gate rows; the audit tables
and audit retention settings; security incidents, correlation state, operational alerts and abuse protection
(M4); SIEM destinations, cursor and spool and the egress allowlist (K8 widened); the run table; the counters in
D5.5; `platform_reencrypt_checkpoints`; backup records except as option ii states.

### D7 — Options (booleans, off by default, each in the token)

1. `staff`: also remove staff accounts (D5.9).
2. `backups` (native only; hidden on Docker): delete the local archives through a new backup-module entry point
   `backup.factoryReset.deleteLocalArchives(run)` (N7). It deletes the object, then clears `storage_key` with the
   same two-phase intent as retention, including the last-known-good archive, and refuses if any archive is held.
   `runRetention` is not changed. Off-site copies and their records stay and are listed.
3. `configuration`: reset `CONFIG` rows to shipped defaults (delete the rows; registry defaults apply; seeded
   defaults are re-seeded by the same code the installer uses). Never reset: SIEM destinations, the egress allowlist,
   audit retention policies, `platform_settings` keys owned by audit or SIEM, and keys marked `ownerWriteOnly`.
   Lock-out (M3): the actor is a local strong administrator (D1.2), so at least one administrator always keeps
   access; the runner also asserts `breakGlassHealth.localMfaAdministrators >= 1` after the configuration stage;
   the preview shows `administratorsKept.losingAccess`. Session restrictions return to their shipped default
   (disabled); the preview says "session restrictions return to the shipped default (off)", not "unlocked".

### D8 — Audit and evidence

1. The audit log is always kept. There is no option to clear it (Q5, N1).
2. Catalogue (observability maintainer owns the entries). Resource `{ type: "factory_reset_run", publicId }`;
   external correlation uses the envelope's keyed resource reference and `correlation_id`. `run_public_id` is not an
   attribute (it is in `SIEM_NEVER_FORWARDED_ATTRIBUTE_KEYS`, `server/modules/siem/catalogue.ts`).
   - category `admin`: `platform.factory_reset.previewed`, `.confirmed`, `.refused`, `.cancelled`, `.started`,
     `.continued`, `.abandoned`;
   - category `system`: `platform.factory_reset.stage_completed`, `.stage_failed`, `.expired`, `.completed`,
     `.evidence_sent`.
   - Forwarded attributes: `stage` (closed list, D9.3), `reason_code` (closed list, Frozen API), `option_staff`,
     `option_backups`, `option_configuration` (booleans), `evidence_channel` (`mail` | `siem`).
   - Forwarded safe counts: `removed_<category>` and `not_removed_<category>` for the closed category list in the
     Frozen API (every key at most 40 characters), plus `mail_sent`, `mail_failed`, `siem_delivered`,
     `siem_failed`, `siem_skipped`.
   - Multi-part safe counts and inventory binding (LD-25-14): the audit envelope keeps its global cap
     (`MAX_SAFE_COUNTS = 16`). Events carrying per-category `safe_counts` (`platform.factory_reset.previewed`,
     `.stage_completed`, `.stage_failed`, `.completed`, `.abandoned`) emit one event when the counts fit within
     16 keys, or a deterministic ordered set of parts in canonical `CATEGORIES` order inside the same transaction
     (all parts or none) sharing one `correlation_id` and carrying attributes `part_index` (1-based integer)
     and `part_total` (integer) so `dropped_attributes` is always `0`. Attribute `inventory_sha256` (the
     preview's `inventory.fingerprint`, a 64-character lowercase SHA-256 hex digest of the canonical inventory) is
     recorded on every part of `.previewed` and on `.confirmed`, binding the confirmed run in the audit trail to
     the previewed inventory. `part_index`, `part_total`, and `inventory_sha256` are forwarded in external/SIEM
     copies (`EXTERNAL_ATTRIBUTE_KEYS`, `siem/projection.ts`, and `siem/catalogue.ts`) so SIEM consumers receive
     the part markers and digest with `dropped_attributes = 0`. `.previewed` leaves `correlationId` unset so all
     parts inherit the HTTP request's `correlation_id` from request context.
   - Nothing personal is recorded, so nothing is withheld except the local run id.
3. Evidence before any delete (M5, lead's changed Q4). In `confirm`, after the run row commits:
   1. Seal on demand with the same sealer (`ctx.chain.sealPending()`, which takes `audit_chain_head` `FOR UPDATE`, so
      a sealer resuming after maintenance cannot fork the chain) and write a signed checkpoint.
   2. Send the "reset confirmed" security mail directly to every administrator with a verified address through the
      mail transport, synchronously, at most 10 seconds per recipient and 60 seconds in total. Normal egress rules
      apply; nothing is loosened.
   3. Call `siem.transmitNow({ eventIds: [confirmedEventId], timeoutMs: 10000 })`. It transmits once per enabled
      destination through the normal egress and TLS path and returns
      `{ publicId, status: "delivered" | "failed" | "skipped", reasonCode? }[]`. `skipped` means the destination's
      category or severity filter does not take the event; it is not a failure.
   4. Record per-recipient and per-destination results in the run row (no addresses; recipient public ids and
      destination names) and write `platform.factory_reset.evidence_sent` with counts.
   5. If at least one channel is configured and every configured channel failed, the run moves to `failed` with
      `EVIDENCE_CHANNELS_FAILED` before any delete; the gate is released; the administrator may try again with a new
      preview. If no mail route and no enabled destination exist, the preview required `no_off_box_evidence`.
   The same direct notices are sent on `cancel`.
4. Spool for later events (K2): before each stage and at finish the runner seals on demand and calls
   `siem.spoolNow({ upToSeq })`. It projects sealed events up to `upToSeq` into `siem_outbox` for every destination,
   ignoring the drain gate, under the per-destination lease, never transmitting. It returns every destination,
   disabled ones included: `{ destinations: { publicId, spooled, state: "spooled" | "spool_full" | "disabled" | "failing" }[], cursorSeq }`,
   where `cursorSeq` is the highest sealed sequence actually projected (at most `upToSeq`). Transmission happens when
   maintenance ends. Spool failure after the evidence step does not stop the run; it is reported.
5. Queued security mails (Q4): "stage failed" and "reset finished" mails are written to the outbox only once the
   `jobs_and_mail` stage has completed, so that stage never removes them; a stage failure before then is recorded in
   the run row and its mail is queued at that point. They go out when maintenance ends. If option iii removed
   the mail settings, the report says "Security e-mails are held until mail is configured again."

### D9 — Runner

1. Table `factory_reset_runs` (additive migration). Columns:
   - `id`, `public_id`, `state`, `stage`, `stage_index`, `options_json`, `fingerprint`;
   - `preview_token_hash` (unique), `actor_user_id`;
   - `confirmed_at`, `window_ends_at`, `start_deadline`, `started_at`, `finished_at`;
   - `lease_owner`, `lease_session_id`, `fencing_token`, `lease_expires_at`;
   - `counts_json`, `not_removed_json`, `evidence_json`, `last_reason_code`;
   - `active_slot` (unique, non-null while scheduled, running, paused or failed-after-start; null otherwise), `version`.
   Run rows are never deleted.
2. States: `scheduled` → `cancelled` | `expired` | `running`; `running` ⇄ `paused` (lease lapsed); `running` →
   `failed` (a step error, continuable) → `running`; `running` → `completed`; `paused` | `failed` → `abandoned`.
   `failed` before `started_at` (evidence failure) is terminal.
3. Stages, fixed order (closed list):
   1. `revoke_sessions`
   2. `external_records_report`
   3. `orders`
   4. `files`
   5. `messages`
   6. `billing_and_policies`
   7. `commerce_and_community`
   8. `portable_and_trash`
   9. `customer_ids` (before accounts: erasure reads the user rows)
   10. `accounts`
   11. `jobs_and_mail`
   12. `backups` (option ii)
   13. `configuration` (option iii)
   14. `objects_sweep`
   15. `verify`
   16. `report`

   Each stage is idempotent: it deletes by "what is still there for its manifest entries", never by a list captured
   earlier.
4. Each `start` or `continue` call: D1 checks; precondition re-check; takes or renews the lease with a token CAS
   (lease 60 s); performs one bounded step (at most 500 rows per table, 200 objects, or 20 s); commits; returns the
   run view. Every delete transaction first locks the run row `FOR SHARE` and compares `(state, fencing_token,
   lease_owner)`. A stale holder is refused with `LEASE_LOST`. A closed browser leaves the run `paused` after the
   lease lapses.
   Checkpoint 2: the delete transactions lock the run row `FOR UPDATE`, which is stricter than `FOR SHARE`. The
   compare covers `(state, fencing_token, lease_owner)`, and the lease is renewed in the same transaction as the
   work. The per-table stage lists (`STAGE_TABLES`) and the child-first `DELETE_ORDER` live in `manifest.ts`, and
   `manifest.test.ts` checks them against the live foreign keys.
5. SQL rules (L2, lead): DELETE only, in bounded batches. No TRUNCATE. No `ALTER TABLE … AUTO_INCREMENT`. No
   `SET FOREIGN_KEY_CHECKS=0`. The delete order is computed child-first from `information_schema.key_column_usage`
   of the migrated schema at build time and frozen in the manifest; a test fails if the frozen order differs from
   the live foreign-key graph.
6. `abandon({ runId, confirmationHost })`: from `paused` or `failed` after start only. It releases the gate, keeps
   the honest partial report, audits `platform.factory_reset.abandoned`, and leaves maintenance on. The readiness
   screen then shows "A reset was abandoned at stage N."
7. Crash: any stage may stop between commits. Nothing is reported removed until its stage commits.
8. `verify` recounts every manifest entry; non-zero counts are listed in `not_removed` with a reason
   (`invalid_key`, `object_missing`, `still_referenced`, `held`). It also runs the after-reset checks in D14.1 and
   asserts the break-glass rule.

### D10 — Central gate (M1, K3)

1. Held from `confirm` until `completed`, `cancelled`, `expired`, `abandoned`, or `failed` before start. The gate
   is the run row's `active_slot`, read through one function `factoryReset.gate.isHeld(tx?)`.
2. One Express middleware, placed right after request context and host validation and before the isolated routers
   (`server/http/app.ts`), refuses while the gate is held:
   - every request under `/api/v1` (public API), `/api/webhooks/inbound`, `/api/payments/webhooks`,
     `/api/payments/return`, the signed webhook path and the SAML ACS path, with `503`, `Retry-After: 600`,
     reason `FACTORY_RESET_IN_PROGRESS`; nothing is recorded by the modules (L4);
   - every non-GET/HEAD request to module raw routes (`/api/<module>/…`);
   - every tRPC mutation except the exact allowlist in addendum A1.
3. Identity (hook, read by identity maintainer) refuses to issue a session to any non-administrator while the gate is
   held, inside the session-issuing transaction. Administrators may sign in, and only `factoryReset.*` mutations
   work for them.
4. Defence in depth inside the modules:
   - `jobs.admin.setMaintenance` and `setCustomerMaintenance` refuse to turn maintenance off;
   - identity refuses role changes and administrator creation;
   - trash refuses purges;
   - `runBackupDirect` refuses (D12). All with `FACTORY_RESET_IN_PROGRESS`.
5. The readiness and maintenance screens show the gate: `jobs.admin.workerMaintenance` and
   `jobs.maintenanceBanner` gain `factoryReset: { state, stage, stageIndex, stageCount } | null`.
6. Manifest test (M1 part 3): enumerates every Express route registered in `createApp` (isolated routers, module
   raw routes, the SAML ACS, health, static) and every tRPC procedure in `appRouter`. It fails when a mutating entry
   point is neither refused by the gate nor in the allowlist. A second test drives one representative request per
   entry point with the gate held and expects the refusal.

### D11 — Objects (M2)

1. Objects are deleted through their owner rows, child-first, with `storage.delete(key)`. `delete` validates the key
   itself; `INVALID_OBJECT_KEY` is caught and counted as `not_removed.invalid_key`. No path from data is resolved.
2. New files-module method `sweepNamespace(name, isReferenced, { signal, limit })` (assurance maintainer builds it in
   `server/modules/files/storage.ts`). It walks one namespace with the same root-relative, no-follow directory handles
   as `sweepStaging`, never follows a link, deletes only regular, process-owned 0600 single-link files whose key is
   not referenced, and returns counts.
3. `isReferenced` is the union of keys that every kept-data owner declares through an owner registry:
   - knowledge attachments, branding images and audit exports;
   - backup archives when option ii is off;
   - anything added later.
4. Manifest test (M2 part 3): fails when a `newKey` caller in `server/` has no declared owner. At run time,
   `objects_sweep` refuses (`OBJECT_OWNER_UNDECLARED`) and deletes nothing if any expected owner is not registered.
5. Namespaces swept: `files`, `staging`, `exports`, `quarantine`; `backups` only with option ii (by owner rows
   only, not by sweep).

### D12 — Backup interleaving (L1, K7)

1. `runBackupDirect` (and the queued backup job) first inserts its `running` row in `backup_archives` (a table its
   database account may write), then checks `factoryReset.gate.isHeld()`; if held, it marks the row `failed` with
   `FACTORY_RESET_IN_PROGRESS`, logs "A factory reset is in progress; backup skipped.", and exits non-zero.
2. `confirm` reads `backup_archives` rows in state `running` under `FOR SHARE` in the run-creating transaction and
   refuses with `BACKUP_RUNNING`.
3. An interleaving test covers both orders.
4. Checkpoint 2 (lead, 12:12): there is no pre-reset backup and no exemption flag. `runBackupDirect` keeps the
   early gate check and re-reads the gate with a locking read (`FOR SHARE`) inside its `running`-row transaction, so
   a backup and a `confirm` cannot both pass. The runner's only way into backups is the named, single-purpose
   `backup.factoryReset.deleteLocalArchives({ runPublicId, stage: "backups", assertFence, limit })`. It works only
   for a run that is `running` at stage `backups` (locking read) with a live fence, refuses `BACKUP_HELD` on any
   active hold, and deletes in three phases (`FACTORY_RESET_PURGE_PENDING`, unlink, clear `storage_key` with
   `FACTORY_RESET_PURGED`). A partial failure reports `BACKUP_DELETE_PARTIAL`. `confirm`'s live-backup count is a
   `FOR SHARE` read in the run-creating transaction.

### D13 — External systems

No provider calls at any stage. The preview and report show: "Not changed by this reset: SharePoint and other
connected storage folders; records at your payment provider; e-mail already sent; copies held by your SIEM; backup
copies stored off this server." with the local counts taken in `external_records_report` before those records are
removed.

### D14 — After-reset checks, native and Docker

1. In `verify` and in tests:
   - database consistency: every foreign key holds (a query per frozen edge);
   - `verifyChain` reports no break;
   - a new customer can register and create an order, and gets a new customer ID and the next order number;
   - a user created after the reset has an id greater than the old maximum (L2).
   The upgrade path (`deploy/upgrade.sh`) runs in CI against a reset database: a new CI step, or a test that runs
   the migration suite and the release upgrade checks on it.
2. Native and Docker differences:

| Aspect | Native | Docker |
| --- | --- | --- |
| Option `backups` | shown | hidden (the portal does not manage local backup archives on Docker) |
| Backup exclusion D12 | needed | not applicable |
| Storage root | `/var/lib/readypackets/storage` | storage volume, same code |
| Off-server copies | listed | operator volume copies, listed as external |
| Maintenance, gate, runner | same | same |

### D15 — Rate limits

Preview: 10 per hour per administrator. Confirm: 3 per day per installation. Cancel, start, continue and abandon:
the high-risk category. One open run at a time (`active_slot`).

## Frozen API

Router `factoryReset` (new module `server/modules/factoryReset/`), mounted in `server/trpc/root.ts`. Inputs are
`z.strictObject`. Errors are `DomainError` with the reason codes below. Times are UTC ISO strings.

```ts
type ResetOptions = { staff: boolean; backups: boolean; configuration: boolean };

type Category =
  | "customers" | "staff" | "staff_erased_in_place" | "sessions" | "account_factors" | "api_keys"
  | "orders" | "order_records" | "order_files" | "file_objects" | "messages" | "notifications"
  | "support_tickets" | "payments" | "invoices" | "receipts" | "policy_acceptances" | "policy_copies"
  | "customer_ids_erased" | "carts" | "intake_submissions" | "community_content" | "referrals_promotions"
  | "portable_bundles" | "trash_records" | "job_history" | "mail_history" | "external_copy_records"
  | "integration_history" | "reports" | "backups" | "configuration" | "other_rows";

type Stage =
  | "revoke_sessions" | "external_records_report" | "orders" | "files" | "messages" | "billing_and_policies"
  | "commerce_and_community" | "portable_and_trash" | "customer_ids" | "accounts" | "jobs_and_mail"
  | "backups" | "configuration" | "objects_sweep" | "verify" | "report";

type ReasonCode =
  | "INTERACTIVE_ONLY" | "FORBIDDEN" | "LOCAL_SESSION_REQUIRED" | "STRONG_VERIFICATION_REQUIRED"
  | "STEP_UP_REQUIRED" | "CONFIRMATION_MISMATCH" | "PREVIEW_STALE" | "ACKNOWLEDGEMENT_REQUIRED"
  | "MAINTENANCE_REQUIRED" | "QUEUE_NOT_DRAINED" | "UNKNOWN_OUTCOMES" | "CUSTOMER_MAINTENANCE_REQUIRED"
  | "LEGAL_HOLD_PRESENT" | "RESET_ALREADY_OPEN" | "BACKUP_RUNNING" | "PORTABLE_TRANSFER_OPEN"
  | "TRASH_PURGE_OPEN" | "EVIDENCE_CHANNELS_FAILED" | "WINDOW_OPEN" | "WINDOW_CLOSED" | "RUN_EXPIRED"
  | "RUN_NOT_FOUND" | "INVALID_STATE" | "LEASE_HELD" | "LEASE_LOST" | "LOCKOUT_RISK"
  | "OBJECT_OWNER_UNDECLARED" | "RATE_LIMITED" | "FACTORY_RESET_IN_PROGRESS"
  // r2.1 (addenda A and B)
  | "MANIFEST_CHANGED" | "HOST_RELEASE" | "EVIDENCE_PENDING" | "AUDIT_SEAL_INCOMPLETE"
  | "EVIDENCE_NOT_INDEPENDENT" | "STALE_RUNNING";

type CountLine = { category: Category; label: string; count: number };

type Readiness = {
  checks: { code: ReasonCode; ok: boolean; plainReason: string }[]; // the D2 list, in order
  canPreview: boolean;
  openRun: RunView | null;
};

type PreviewView = {
  options: ResetOptions;
  removed: CountLine[]; kept: CountLine[]; resetByConfiguration: CountLine[];
  stays: string[]; external: { label: string; count: number | null }[];
  administratorsKept: { total: number; disabled: number; trashed: number; losingAccess: number };
  evidence: {
    mailRecipients: number; otherRecipients: number; siemDestinations: number; offBoxEvidence: boolean;
    recentChannelChanges: number; // B4.3
  };
  lastVerifiedBackupAt: string | null; backupRecommendation: string;
  requiredAcknowledgements: ("evidence_exported" | "no_off_box_evidence" | "evidence_channels_changed")[];
  confirmationHost: string; cancelWindowMinutes: 10;
  previewToken: string; expiresAt: string;
};

type RunState = "scheduled" | "cancelled" | "expired" | "running" | "paused" | "failed" | "completed" | "abandoned";

type RunView = {
  runId: string; state: RunState; stage: Stage | null; stageIndex: number; stageCount: number;
  options: ResetOptions;
  confirmedAt: string; windowEndsAt: string; startDeadline: string;
  startedAt: string | null; finishedAt: string | null;
  actingAdministrator: { publicId: string; isYou: boolean };
  lease: { held: boolean; byYou: boolean; expiresAt: string | null };
  removed: CountLine[]; notRemoved: (CountLine & { reason: "invalid_key" | "object_missing" | "still_referenced" | "held" })[];
  evidence: {
    state: "pending" | "sent" | "none_acknowledged" | "failed"; // B2
    mail: { recipients: number; sent: number; failed: number; otherThanActor: number };
    siem: { destinationName: string; status: "delivered" | "failed" | "skipped" }[];
  };
  spool: { destinationName: string; state: "spooled" | "spool_full" | "disabled" | "failing" }[];
  lastReasonCode: ReasonCode | null; plainStatus: string;
  can: { cancel: boolean; start: boolean; continue: boolean; abandon: boolean };
  abandonedBy: "administrator" | "host_operator" | null; // A4
  external: { label: string; count: number | null }[];
  notices: string[]; // for example "Security e-mails are held until mail is configured again."
};
```

| Procedure | Kind | Input | Output | Checks |
| --- | --- | --- | --- | --- |
| `factoryReset.readiness` | query | none | `Readiness` | full admin |
| `factoryReset.current` | query | none | `RunView \| null` | full admin; also moves an overdue `scheduled` run to `expired` |
| `factoryReset.preview` | mutation | `{ options: ResetOptions }` | `PreviewView` | D1.2, preconditions |
| `factoryReset.confirm` | mutation | `{ previewToken: string; confirmationHost: string; acknowledgements: { evidence_exported?: true; no_off_box_evidence?: true; evidence_channels_changed?: true } }` | `RunView` | D1.2, step-up after preview, D4.1 |
| `factoryReset.cancel` | mutation | `{ runId: string }` | `RunView` | D1.2, fresh step-up, state `scheduled` |
| `factoryReset.start` | mutation | `{ runId: string }` | `RunView` | D1.2, step-up after confirm, window ended, before deadline |
| `factoryReset.continue` | mutation | `{ runId: string }` | `RunView` | D1.2, D1.4, lease |
| `factoryReset.abandon` | mutation | `{ runId: string; confirmationHost: string }` | `RunView` | D1.2, fresh step-up, state `paused` or `failed` after start |
| `factoryReset.report` | query | `{ runId: string }` | `RunView` | D1.2 |

Ports (server-internal):
- `assurance.strongActor.assertInTx(tx, principal)`.
- `factoryReset.gate.isHeld(tx?)`.
- `backup.factoryReset.deleteLocalArchives(run)`.
- `files` `sweepNamespace(...)`.
- `siem.spoolNow({ upToSeq, signal? })` and `siem.transmitNow({ eventIds, timeoutMs })` (observability maintainer);
  `transmitNow` returns `reasonCode: "UNSEALED"` with `status: "failed"` for an unsealed event (B3).

Migration: one additive file creating `factory_reset_runs` (with the r2.1 columns `evidence_state`,
`evidence_completed_at`, `manifest_version`, `abandoned_by`). No changes to existing tables.

## Tests

Server unless marked.
1. Staff, customer and API-token principals are refused for every procedure, and nothing is written.
2. An administrator with e-mail method, ever e-mail-capable, or an SSO session is refused.
3. Step-up ordering for confirm, start, continue-after-lapse and continue-by-another-administrator.
4. Wrong host phrase; missing acknowledgement; token tampering; constant-time compare used; token reuse refused.
5. Stale preview: data changed, options changed, expired, other session.
6. Each precondition refuses with its code. An order hold blocks; a backup hold blocks only with option ii; an audit
   hold does not block.
7. Cancel window: start refused before 10 minutes; cancel works inside it; expiry after the deadline releases the
   gate.
8. Evidence: mail and SIEM direct results recorded. If every configured channel fails, the run stops before any
   delete. With no channels the acknowledgement is required.
9. Gate: entry-point manifest test, plus one refused request per entry point. Maintenance cannot be turned off.
   Non-administrator sign-in is refused. Webhooks get 503 and write nothing.
10. Mid-run crash: kill after each stage commit and mid-stage; continue completes; counts add up; no double counting.
11. Lease takeover after expiry; a stale holder is fenced out.
12. Path confinement: rows with `..`, absolute or malformed keys, and symlinked or hard-linked files are not
    followed; they are counted as `invalid_key` or skipped; nothing outside the root changes.
13. Objects owned by kept rows (knowledge, branding, audit exports) survive. The undeclared-owner test.
14. Administrators survive, disabled and trashed ones included, and can sign in afterwards. The acting session
    survives; all others are revoked.
15. Counters and erased tokens: a new customer gets a new ID; order and invoice numbers continue; the new user's id
    is greater than the old maximum.
16. Audit chain verifies after the reset. The confirmed event is sealed and transmitted before the first delete;
    later events are spooled.
17. Option `backups` deletes local archives (including last-known-good) and never off-site copies or records;
    `runRetention` behaviour is unchanged (existing tests).
18. Option `configuration`: lock-out count; an administrator who had SSO enforced can still sign in locally;
    `losingAccess` counted; SIEM, egress and audit retention settings survive.
19. Option `staff` without `configuration`: a staff author of a kept article is erased in place, not deleted.
20. Backup interleaving in both orders.
21. Classification manifest test, frozen foreign-key order test.
22. Upgrade afterwards (CI step or equivalent test).
23. Client (client maintainer): renders server fields only; axe-clean; every `RunState`.

## Out of scope

- Second-administrator approval (Q2, deferred).
- Restarting customer-ID or order numbering (the lead will ask the owner).
- Any change to external systems.
- Restoring a reset.
- Clearing the audit log.
- Docker backups.
- Selective or per-customer reset.

## Open questions

- R2-Q1: Start deadline of 60 minutes after the window. Acceptable?
- R2-Q2: Allowlisted tRPC mutations while the gate is held: sign-in, MFA, step-up, sign-out and `factoryReset.*`
  only. Should password change or the administrator's own factor changes also be allowed (proposed: no)?

## Addendum A — lead's rulings on r2 (10:25)

R2-Q1 accepted: a run not started within 60 minutes after the 10-minute window expires. Expiry releases the gate,
is audited (`platform.factory_reset.expired`), and is notified the same way as cancel (direct mail and SIEM
transmit, D8.3).

### A1 — Rule: steps required to complete sign-in are allowed; elective credential changes are not

While the gate is held, a tRPC mutation passes the gate only if it is listed below. A "step" procedure passes only
when the caller's session is **not** full and the procedure belongs to the session's **first** pending step
(`pendingSteps[0]`, `shared/domain.ts` `TRANSITION_STEPS`). Identity still refuses every non-administrator session
(D10.3), so in practice only administrators reach these steps.

| Procedure | Allowed when |
| --- | --- |
| `identity.signIn` | always (sessions are issued to administrators only) |
| `identity.signOut` | always |
| `identity.changePassword` | first pending step is `change_password` (forced change on expiry, after an administrator reset or after host recovery) |
| `identity.verifyEmail` | the token belongs to an administrator account (public procedure; checked inside identity) |
| `identity.resendVerification` | first pending step is `verify_email` (mail is queued, not delivered, during maintenance; stated on screen) |
| `assurance.challenge` | first pending step is `mfa_challenge` (every factor kind in `factorInput`, passkey assertion included) |
| `assurance.beginPasskeyAuthentication` | first pending step is `mfa_challenge` |
| `assurance.beginTotpEnrollment`, `assurance.confirmTotpEnrollment` | first pending step is `enroll_mfa` (forced enrolment) |
| `assurance.acknowledgeRecoveryCodes`, `assurance.recoverUnacknowledgedCodes` | first pending step is `acknowledge_recovery_codes` |
| `compliance.policies.enforcement.accept` | first pending step is `accept_policy` (remediation mode only, the existing `acceptRemediation` path) |
| `assurance.stepUp` | full session (the reset needs it) |
| `factoryReset.*` | per D1 |

Refused while the gate is held (elective), with `FACTORY_RESET_IN_PROGRESS`, among others:
- `identity.changePassword` from a full session;
- `identity.requestPasswordReset`, `identity.resetPassword`, `identity.activateAccount`, `identity.register`;
- `identity.sessions.*`, `identity.profile.update`;
- `assurance.regenerateRecoveryCodes`, `assurance.disableTotp`;
- `assurance.beginPasskeyRegistration`, `finishPasskeyRegistration`, `renamePasskey`, `removePasskey`;
- `assurance.beginMfaMethodChange`, `commitMfaMethodChange`, `cancelMfaMethodChange`;
- `assurance.chooseMfaMethod`, `resetMfaChoice`, `assurance.admin.*`;
- `assurance.sendEmailCode` (r2.1, B5.7);
- `compliance.policies.enforcement.decline`.

The D10.6 manifest test asserts this exact table: every tRPC mutation is either here, in `factoryReset.*`, or
refused.

A forgotten password is not a sign-in step: the way back for an administrator who cannot sign in is the host
recovery command (A3). Password-reset mail would not be delivered during maintenance anyway.

### A2 — Kept administrators are not forced into new sign-in steps by the reset itself

Administrators and staff can be required to accept a policy (audience `all` or `staff`,
`server/modules/compliance/policyEnforcement.ts`). If r2's `REMOVE` of every policy acceptance stood, each kept
administrator would face `accept_policy` at the next sign-in, in the middle of the run. Correction:
- `policy_acceptances`, `policy_accepted_copies`, `policy_declines` and `policy_enforcement_actions` become
  `REMOVE_OWNED`: rows of removed accounts go; rows of kept accounts stay.
- With option iii the policy documents are reset, and the kept rows go with them.
- The appendix is updated. The N6 acknowledgement still applies to the removed rows.

The reset never changes `must_change_password`, factors or recovery codes of kept administrators. It only revokes
their sessions.

### A3 — Host recovery while a run is open

`scripts/ops/recover-admin.ts` (`scripts/ops/lib/recoverAdmin.ts`, host terminal only) keeps working while a run is
open:
- it is not an HTTP entry point, so the gate does not apply;
- it changes only the recovered administrator's password, sessions and factors;
- it does not read or write `factory_reset_runs`.

The recovered administrator then completes sign-in through the A1 steps: password, forced `change_password`,
`enroll_mfa`, `acknowledge_recovery_codes`. After a fresh step-up they can continue the run (D1.4).

It does not release the gate. Its revoking the lease holder's session makes the lease lapse; the run becomes
`paused` and is continued as usual.

`scripts/ops/create-admin.ts` already refuses when an active administrator exists. While a run is open it also
refuses with "A factory reset is in progress; use recover-admin." This covers the case of a run whose actor has since
been disabled.

### A4 — A started run that can never be continued from the web

Examples:
- the database was restored from an operator snapshot or dump taken mid-run (the portal's own backups refuse while
  the gate is held, D12);
- no local strong administrator can be recovered;
- the release was replaced and the stored manifest version no longer matches.

The way out is a new host-only command, `scripts/ops/factory-reset-release.ts` (built into
`dist/ops/factory-reset-release.js`), with the same custody as `recover-admin`:
1. Private interactive terminal only (refuses piped input or redirected output, exit 64).
2. Prints the open run (state, stage, counts so far, `confirmedAt`) and the canonical host. The operator retypes the
   host, then the word `ABANDON`.
3. In one transaction it moves the run to `abandoned` with `abandoned_by = 'host_operator'`, keeps the partial report,
   clears `active_slot`, and records `platform.factory_reset.abandoned` (`severity: FATAL`, `actor: { role: "system" }`,
   `attributes: { actor_type: "host-operator" }`, reason `HOST_RELEASE`). It also writes the "reset abandoned" mail to
   the outbox for every administrator.
4. It does not turn maintenance off, does not delete or restore anything, and does not start a new run.
5. Exit codes: 0 released, 1 refused or failed, 64 usage or confirmation, 78 configuration.

There is no other bypass. No environment variable, setting or flag skips the gate. The web `abandon` (D9.6) stays the
normal path.

Manifest version: the run row stores the manifest version it started with (`manifest_version` column, additive).
`continue` refuses `MANIFEST_CHANGED` when the running release has a different manifest. The screen then says "This
reset was started by an earlier release. Abandon it with the host command and start again."

`deploy/upgrade.sh` refuses to upgrade while a run is open. It reads `factory_reset_runs.active_slot` the same way it
reads `job_maintenance`, skipping the check when the table does not exist yet. The message names the host command.

Frozen API changes:
- `ReasonCode` gains `MANIFEST_CHANGED` and `HOST_RELEASE`;
- `RunView` gains `abandonedBy: "administrator" | "host_operator" | null`;
- the run table gains `manifest_version` and `abandoned_by`.

### A5 — Tests added

1. Sole administrator mid-run: start a run, run host recovery on the only administrator, then sign in with the
   temporary password and complete `change_password`, `enroll_mfa` and `acknowledge_recovery_codes` with the gate
   held. Step up, continue, and the run completes.
2. Elective changes refused while the gate is held, one per refused procedure in A1. Each step procedure is refused
   when its step is not the session's first pending step.
3. Forced password change on expiry is allowed while the gate is held.
4. Host recovery while a run is open: it succeeds, `factory_reset_runs` is unchanged, and the gate is still held.
5. `create-admin` refuses while a run is open.
6. `factory-reset-release`: refuses without a TTY; refuses a wrong host or a missing `ABANDON`. On success the run is
   `abandoned` by `host_operator`, the gate is released, maintenance is still on, and the event and mail are written.
7. `MANIFEST_CHANGED` on a manifest-version mismatch; `upgrade.sh` refuses while a run is open (CI shell test).
8. A kept administrator who had accepted a required staff policy is not asked again after the reset (A2).

## Addendum B — reviewer's r2 re-read and lead's ruling (10:28): r2.1

The reviewer's verdict on `a286e6b4`: ready to build once M-A is written in; L-A to L-E are build conditions with
tests. The lead accepted M-A and L-A to L-E and set the tombstone conditions in B1. Where this addendum differs from
the body or from addendum A, this addendum wins. The Frozen API section is updated in place (re-frozen as r2.1); B8
lists every change.

### B1 — Customers are erased in place, not deleted (M-A)

Why: `customer_ref_reservations.user_id` is `NOT NULL REFERENCES users(id) ON DELETE no action`
(`server/modules/identity/schema.ts` 191–193; FK `customer_ref_reservations_user_id_users_id_fk`). D5.5 keeps those
rows as keyed tokens (K4), D9.5 forbids disabling foreign-key checks, and the migration may not change existing
tables. Deleting a customer who ever had an ID would therefore fail.

Rule (replaces D5.9 for customers): every customer account is erased in place with the identity tombstone routine
(`tombstoneColumns`, `server/modules/identity/trash.ts`), whether or not it ever had an ID. One rule for every
customer keeps the run predictable and the test simple. Customers that were already tombstones before the run are
re-marked the same way. Staff under option i keep the D5.9 rule (deleted, or erased in place when a kept row refers
to them), and their tombstones follow the same conditions below.

The `accounts` stage, per account, in one transaction and child-first:
1. removes every `REMOVE_OWNED` row of the account (factors, passkeys, recovery codes, sessions, SSO identities,
   profile, addresses and contact rows, preferences, and so on, as classified in the appendix);
2. rewrites the `users` row with `tombstoneColumns(...)` plus the columns below;
3. leaves `customer_ref_reservations` pointing at the tombstone (already rewritten to `erased:` tokens in the
   `customer_ids` stage).

`users` columns of a reset tombstone, checked column by column against the migrations (`0000_baseline.sql`,
`0008`, `0009`, `0015`, `0020`):

| Column | Value after the reset | Personal? |
| --- | --- | --- |
| `email_enc` | encrypted fixed placeholder `deleted-<ulid>@tombstone.invalid` (column is `NOT NULL`) | no: placeholder only |
| `email_index` | keyed index of that placeholder (unique) | no |
| `name_enc` | encrypted fixed text `Deleted account` (column is `NOT NULL`) | no: placeholder only |
| `first_name_enc`, `last_name_enc`, `preferred_name_enc` | `NULL` | erased |
| `name_first_prefix_index`, `name_last_prefix_index` | `NULL` | erased |
| `customer_ref` | `NULL` (the old ID survives only as the keyed `erased:` token in `customer_ref_reservations`) | erased |
| `email_verified_at` | `NULL` | erased |
| `password_hash`, `password_changed_at` | `NULL`; `must_change_password` false | erased |
| `trash_reason` | `NULL` (free text) | erased |
| `trashed_at`, `trashed_by_user_id`, `trash_batch_id` | `NULL` | erased |
| `mfa_email_capable_since`, `mfa_choice_pending_since`, `mfa_change_cooling_until` | `NULL` (added to the routine for the reset) | erased |
| `mfa_method` | `authenticator`; `auth_source` `local` | no |
| `status` | `deactivated`; `status_reason_code` `FACTORY_RESET`; `status_changed_at` = run time | no |
| `purge_started_at`, `purged_at` | run time | no |
| `id`, `public_id`, `role`, `origin`, `version`, `created_at`, `updated_at` | kept | no: `public_id` is the pseudonymous reference the kept audit log already uses |

The `users` table has no phone or address column; those live in tables classified `REMOVE_OWNED` and are removed in
step 1.

Conditions (lead):
1. A reset tombstone holds no personal data. The only non-null text columns are the two fixed placeholders above.
2. Tombstones with `status_reason_code = 'FACTORY_RESET'` are excluded from every list, count, search, picker,
   export and portable package, the trash and "include trashed" views included. Existing tombstone handling
   (Increment 09) already hides tombstones from live reads. The identity-side change makes every
   `includeTrashed` and export path also skip `FACTORY_RESET` rows. That diff goes to identity maintainer.
3. They cannot sign in: `deactivated`, no password, no factor, no SSO identity, and the placeholder address is in the
   reserved `tombstone.invalid` domain.
4. They cannot be restored: no trash record or batch remains (`trash_records` is `REMOVE`), and the restore and
   portable-import paths refuse rows with `purged_at` set, as they already do.
5. Honest wording in the preview and the report. The `customers` line reads "Customers: erased. An empty placeholder
   row with no personal data remains so that old customer IDs are never reissued." The `staff_erased_in_place` line
   uses the same sentence for staff.

`Category` is unchanged. `customers` now counts customers erased in place. The forwarded count key stays
`removed_customers`, and the catalogue description says "erased in place".

### B2 — Evidence is persisted before `start` (L-A)

New column `evidence_state` (`pending` | `sent` | `none_acknowledged` | `failed`) and `evidence_completed_at`.
1. The run row commits with `evidence_state = 'pending'` (or `none_acknowledged` when the token carried
   `no_off_box_evidence` and no channel exists).
2. The evidence step (D8.3) records each recipient and destination result in the run row as it completes. A crash
   leaves `pending` with the results recorded so far.
3. `current` and `start` resume a `pending` evidence step idempotently, skipping recipients and destinations that
   already have a result. Delivery is at least once: a crash between a send and its record can send one notice
   twice. That is stated, and preferred to sending none.
4. `start` refuses with `EVIDENCE_PENDING` unless `evidence_state` is `sent` or `none_acknowledged`.
5. If the resumed step cannot meet B4, the run moves to `failed` before any delete and the gate is released, as in
   D8.3.5.
6. The cancel window is measured from the evidence, not from the confirm: `window_ends_at = evidence_completed_at +
   10 min` and `start_deadline = window_ends_at + 60 min`. A late resumed step therefore still gives recipients the
   full 10 minutes. A run whose evidence is still `pending` 60 minutes after `confirmed_at` expires.

### B3 — Seal until the confirmed event is sealed (L-B)

`sealPending` stops after `maxBatches` (default 20, `server/modules/audit/chain.ts` 224–233), so one call can leave a
backlog during maintenance. The evidence step and every spool point (D8.4):
1. call `sealPending` in a loop until `audit_chain_head.head_seq` reaches the confirmed event's `seq` (for spool
   points, the latest event the run wrote), bounded by 30 seconds in total;
2. then write a signed checkpoint with `createCheckpoint` (`chain.ts` 370);
3. if the bound passes first, the evidence step fails with `AUDIT_SEAL_INCOMPLETE`: the run moves to `failed` and the
   gate is released. At a spool point after the start, the stage pauses with the same reason and the run can be
   continued.

`siem.transmitNow` refuses an event that is not sealed and returns `status: "failed", reasonCode: "UNSEALED"` for
that destination. A refusal counts as a failed SIEM channel (observability maintainer's port; interface in B8).

### B4 — Evidence must reach someone other than the actor (L-E)

1. "At least one channel delivered" now means: at least one SIEM destination `delivered`, or mail sent to at least
   one administrator other than the acting one. Mail to the actor alone is not enough when another administrator
   with a verified address exists. If no other administrator has a verified address and no SIEM destination is
   enabled, the preview requires `no_off_box_evidence` as before.
2. Otherwise the evidence step fails with `EVIDENCE_NOT_INDEPENDENT`: the run moves to `failed` and the gate is
   released.
3. Preview check: if a SIEM destination was disabled, deleted or changed, or the mail transport settings were
   changed, in the 24 hours before the preview, the preview lists the number of changes and requires the new
   acknowledgement `evidence_channels_changed`. The check reads the kept audit log for the configuration-change
   events of those two areas. Observability maintainer supplies the closed list of event names.

### B5 — The gate classifies by effect, not by HTTP method (L-C)

1. Route manifest (part of D10.6): every Express route is listed as `read_only` or `writer`. A test fails when a
   mounted route is not listed. The gate refuses every `writer` route while held, whatever its method.
2. Known GET routes that write, all `writer` and answered with the D10 503 while held:
   - `/api/identity/sso/start` and `/api/identity/sso/callback` (write `sso_auth_requests`;
     `server/modules/identity/http.ts` 68 and 88);
   - `/api/storage/oauth/callback/:provider` (writes `storage_connections`, including a flow started before the
     confirm; `server/modules/storage/oauth/http.ts` 71);
   - the file download and playback GETs (write `file_access_log` and tickets; `server/modules/files/http.ts` 216
     and 276).
   A kept administrator who signs in only through SSO therefore cannot sign in during a run. That is intended: only a
   local strong administrator can act on a run (M3/L5), and `administratorsKept.losingAccess` already covers SSO.
3. Writer GET manifest test: it names the routes above and fails if any is classified `read_only`. A second test
   holds the gate, calls every `read_only` route with a valid session, and compares a checksum of every table except
   the append-only audit tables before and after. Any change fails the test and names the route.
4. tRPC: the gate classifies a call by the procedure's type in the router definition (`query` or `mutation`), never
   by the HTTP method. Queries that write (for example `factoryReset.current`, which records an expiry) are listed
   as writers in the manifest and are allowed only through the allowlist.
5. A tRPC batch is refused as a whole, with every path answered `FACTORY_RESET_IN_PROGRESS`, if any path in it is not
   allowlisted.
6. The allowlist is exact procedure paths, with no prefixes or wildcards. `factoryReset.*` in A1 is shorthand for
   the nine paths of the Frozen API. It never includes registration, the password-reset request, elective factor
   enrolment or the e-mail-code send.
7. Change to A1 for L-C: `assurance.sendEmailCode` is removed from the allowlist. A kept administrator who uses only
   the e-mail method cannot complete sign-in while a run is open. Such an administrator could not act on the run
   anyway (D1.2), and mail is held during maintenance.
8. Forced enrolment stays allowed (`beginTotpEnrollment` and `confirmTotpEnrollment`, only when `enroll_mfa` is the
   session's first pending step, from a session that is not full). This follows the lead's R2-Q2 exception: a
   recovered sole administrator must be able to enrol. It is not elective enrolment, and the A5.2 test refuses it
   from a full session.

### B6 — Gate expiry is a time comparison (L-D)

1. `gate.isHeld(tx?)` returns true for state `running` or `paused`, `failed` after `started_at`, or `scheduled` with
   `now < start_deadline`. A `scheduled` run past its deadline is not held, by pure time comparison, even if nobody
   has read the run. The lazy move to `expired` in `current`, `start` and `preview` only records what already
   happened (audit and notices).
2. The same rule is written as SQL for readers that cannot call the port. `deploy/upgrade.sh` and the backup account
   (schema-wide `SELECT`, `deploy/mysql/accounts.sql` 19) use it.
3. Stale backup rows: a `backup_archives` row in `running` is stale when its `job_public_id` names a `job_runs` row
   that is not `running` or whose lease has expired, or, for a row without a job (`cli`), when `updated_at` is more
   than 6 hours old. Readiness reports a stale row in the plain reason of `BACKUP_RUNNING`. Confirm, in the same
   locking read as D12, moves stale rows to `unknown` with `reason_code = 'STALE_RUNNING'` (retention never prunes
   `unknown`, `server/modules/backup/retention.ts`), audits it, and continues. A live `running` row still refuses.

### B7 — Notes

- N-a: the D5.3 / D11 caller scan covers `storage.newUploadKey` (`server/modules/files/storage.ts` 169, called from
  `server/modules/files/index.ts` 1450) as well as `newKey`. `isReferenced` is evaluated at sweep time, so objects
  of `CONFIG` rows removed under option iii are swept.
- N-b: confirmed, no change (grants and lock order).
- N-c: with option iii, `storage_connections` is removed, and off-site copy records in `backup_remote_copies` then
  name a connection that no longer exists (no FK). The preview's `external[]` gains the line "Off-site backup copies
  stay in your storage account; their connection is removed, so the portal can no longer reach them," with the
  count.
- N-d: noted. Elective password and factor changes are refused; the A1 sign-in steps stay allowed (lead's R2-Q2).
- N-e: noted.

### B8 — Frozen API r2.1 (changes to the section above, already applied there)

- `ReasonCode` gains `EVIDENCE_PENDING`, `AUDIT_SEAL_INCOMPLETE`, `EVIDENCE_NOT_INDEPENDENT`, `STALE_RUNNING`
  (together with A4's `MANIFEST_CHANGED` and `HOST_RELEASE`).
- `PreviewView.evidence` gains `otherRecipients: number` and `recentChannelChanges: number`.
- `requiredAcknowledgements` and the `confirm` input's `acknowledgements` gain `evidence_channels_changed`.
- `RunView.evidence` gains `state: "pending" | "sent" | "none_acknowledged" | "failed"` and `mail.otherThanActor`.
- `RunView` gains `abandonedBy` (A4).
- `siem.transmitNow` result `reasonCode` may be `UNSEALED`.
- Run table columns added: `evidence_state`, `evidence_completed_at`, `manifest_version`, `abandoned_by`. Still one
  additive migration with no change to existing tables.
- Unchanged: procedure names, kinds and inputs other than the acknowledgement, `Category`, `Stage`, `RunState`.

### B9 — Tests added

1. M-A: reset an installation with a customer who has a retired ID (a `customer_ref_reservations` row) and one who
   never had an ID. The run completes, and both are tombstones with `status_reason_code = 'FACTORY_RESET'`. The FK
   edge test (D9.5) covers `customer_ref_reservations → users`.
2. Tombstone personal data: after a reset, every personal column in the B1 table is `NULL` for every reset
   tombstone. `email_enc` and `name_enc` decrypt to the fixed placeholders. No `REMOVE_OWNED` row of a tombstone
   remains.
3. Tombstone visibility: after a reset, every admin-facing and customer-facing read that returns accounts returns
   no tombstone public id. The test covers the account-returning queries from the D10.6 manifest, the trash and
   include-trashed views, search and pickers, CSV exports and the portable package. Sign-in and restore of a
   tombstone are refused.
4. L-A: kill the process after the run row commits and before the evidence step. `start` refuses `EVIDENCE_PENDING`.
   `current` resumes the step without re-sending to recipients already recorded, and the window is measured from
   `evidence_completed_at`.
5. L-B: with a sealing backlog larger than `maxBatches`, the confirmed event is sealed before transmit. A transmit of
   an unsealed event returns `UNSEALED` and counts as failed. When the time bound passes, the run fails with
   `AUDIT_SEAL_INCOMPLETE` and the gate is released.
6. L-C: the route manifest is complete. The writer GET manifest test and the read-only checksum test pass. A batch
   with one non-allowlisted path is refused whole. `sendEmailCode` and elective enrolment are refused.
7. L-D: a `scheduled` run past `start_deadline` with no read in between is not held. A stale `running` backup row is
   reconciled to `unknown` at confirm, and a live one refuses.
8. L-E: mail delivered only to the actor while another verified administrator exists fails with
   `EVIDENCE_NOT_INDEPENDENT`. A SIEM destination disabled 2 hours before the preview requires
   `evidence_channels_changed`.

### B10 — Build conditions from the r2.1 read and the lead's rulings (10:35–10:45)

1. L-F: `start_deadline` is written at confirm as `confirmed_at + 60 min`. It is rewritten to
   `evidence_completed_at + 70 min` when the evidence completes. `isHeld` and its SQL twin never read a NULL. Preview and
   confirm perform the lazy expiry of an overdue run before inserting, because `active_slot` is unique. Test: confirm,
   crash during the evidence step, move the clock past 60 minutes, then check that `isHeld` is false and a new confirm
   succeeds.
2. N-f: the read-only checksum test (B5.3) excludes by name only: the append-only audit tables (`audit_events`,
   `audit_chain`, `audit_chain_head`), `http_rate_limit_counters` (every request counts), and `user_sessions` (last-seen
   and idle updates). Each exclusion carries its reason in the test, and a second assertion fails if the list grows.
3. N-g: rows written during the run by allowed sign-in steps of kept administrators (for example `mail_outbox` from
   `resendVerification`, `policy_acceptances` from `accept_policy`, sessions, factors from forced enrolment) belong to
   kept accounts. `verify` counts `REMOVE_OWNED` rows by owner, and rows of kept accounts are never `not_removed`. For
   `REMOVE` tables written by those steps after their stage, `verify` counts only rows created before the stage ran.
4. Lead (sendEmailCode): premise test. No administrator-role account can hold the e-mail MFA method: assignment,
   method change, import and role change to administrator all refuse or force `authenticator`. If the premise ever
   changes, the test fails and the A1 allowlist must be revisited.
5. Lead (forced enrolment): `beginTotpEnrollment` and `confirmTotpEnrollment` pass the gate only when the server put
   `enroll_mfa` first in a session that is not full. A client cannot request the step. Elective enrolment, factor
   removal and passkey changes stay refused. Test: `recover-admin`, sign-in, forced enrolment, recovery codes, fresh
   step-up, continue the run (extends A5.1).

### B11 — Checkpoint 1 build notes (engineer, for the reviewer's read)

1. Query allowlist. While the gate is held, tRPC queries pass only if named in `TRPC_READS` (`entryPoints.ts`). This is
   stricter than B5.4, which let every query through. Unlisted queries are refused with `FACTORY_RESET_IN_PROGRESS`.
2. `identity.verifyEmail` passes only from a remediation session whose first server-set step is `verify_email` (R2-Q2:
   a step required to complete sign-in). The anonymous link form is refused while a run is open.
3. Readiness. `/healthz` and `/readyz` are mounted ahead of the gate. They are unchanged and never read
   `factory_reset_runs`, so a run that is open, or a run table that cannot be read, does not change what the probes
   report. The operator sees the reset state through the `factoryReset` field of `jobs.maintenanceBanner` and
   `jobs.admin.workerMaintenance` (D10.5 shape). If the run table cannot be read, that field reads
   `{ state: "unknown", … }`, and the HTTP gate refuses writers (fails closed).
4. `Retry-After`. On tRPC, `MAINTENANCE` refusals carry no `Retry-After`: the integrator-owned `server/http/errors.ts`
   sets it only for `RATE_LIMITED`, and it is unchanged (the lead accepted this). On the non-tRPC paths the gate answers
   itself (webhooks, public API, other writers), the gate sets `Retry-After` on its own 503: 600 s while a run holds the
   gate (`FACTORY_RESET_IN_PROGRESS`), 30 s when the run table cannot be read (fail closed). `gateHttp.test.ts` covers
   both. This answers N-l.
5. Checkpoint 1 mounts `factoryReset.readiness`, `current`, `report`, `preview`, `confirm` and `cancel`. `start`,
   `continue` and `abandon` are not mounted until the reviewer has read checkpoint 1. `entryPoints.test.ts` names them
   in `NOT_YET_MOUNTED` and fails once they are mounted.
6. `categories.ts` holds the closed list of count categories and the owner column of each `REMOVE_OWNED` table.
   `manifest.test.ts` checks the following against the live schema:
   - every changed table has a category;
   - every owner column exists.
7. New ports, each in the module that owns it (Q7):
   - `jobs`: `hasSecurityMailRoute` and `sendSecurityNoticeNow`. These do direct delivery with a per-call timeout and
     write no outbox row. Delivery goes only to an active user with a verified address.
   - `jobs`: `factoryResetDrainFacts`.
   - `assurance`: `strongActor.assertInTx` (D7).
   - `shared/capabilities.ts`: `platform.factory_reset`, for administrators only.
   - The evidence step uses observability's `auditCenter.createSystemCheckpoint("factory_reset")`.

8. M-B (the reviewer's read of checkpoint 1). The evidence step is single-flight.
   - A runner first claims the step under the row lock. The claim is a lease in `evidence_json`, lasting
     `EVIDENCE_LEASE_MS` (seal bound + mail budget + SIEM timeout + 60 s), and it bumps `version`.
   - A live lease means a second caller (`confirm`'s runner or a later `start`) returns without running.
   - Every evidence write is a compare-and-set on `version`. The runner also re-checks the claim before each mail send
     and before the SIEM transmission. A runner whose claim was taken, cancelled or expired stops and writes nothing.
     This covers N-k as well: after a cancel, no further "confirmed" notice is sent.
   - Delivery stays at least once. A send that stalls past its lease can be repeated by the next runner. A recipient
     already recorded is never sent to again.
   - `factoryReset.current`, `readiness` and `report` are strictly read-only (lead's ruling on M-B). A query never
     sends mail, transmits to a SIEM, seals or writes; it does not record expiry either. This replaces the B2.3 text
     that let `current` resume. Expiry is recorded by `preview`, `confirm` and `cancel`; an interrupted evidence step
     is resumed by `confirm`'s runner after its lease lapses and, at checkpoint 2, by `start`.
   - Tests (journey): a stalled runner, then a resume after the lease lapses, skips the recorded recipient and makes
     no second checkpoint (crash then resume); six concurrent `current` calls plus one `confirm` give one checkpoint,
     one send per recipient and one transmission per destination (the harness has none); `CHECKSUM TABLE` over every
     table except `audit_events`, `audit_chain`, `audit_chain_head`, `http_rate_limit_counters` and `user_sessions`
     is unchanged across `current`, `readiness` and `report` while a run is open.
9. N-i: duplicate-entry errors are mapped by MySQL errno 1062 / `ER_DUP_ENTRY` and the index name
   (`factory_reset_runs_active_slot_uq`, `factory_reset_runs_token_uq`). Any other error is rethrown.
10. N-j: the public `jobs.maintenanceBanner` exposes only `{ state, stage, stageIndex, stageCount }` under
    `factoryReset`. It carries no run id and no counts.
11. L-G, built before `start` is mounted:
    - D10.3: `identity/sessions.ts` (`create` and `openOpsSession`) refuses to issue a session to a non-administrator
      while the gate is held (`FACTORY_RESET_IN_PROGRESS`, fail closed). Tests: a staff sign-in and a customer
      sign-in with correct credentials (customer maintenance lifted underneath) are refused, and no `user_sessions`
      row is written.
    - D10.4: in-module refusals behind the central gate, each calling `assertFactoryResetNotHeld`:
      `jobs.admin.setMaintenance` (off), `setCustomerMaintenance` (off), `identity.admin.createStaff` (role admin),
      `identity.admin.changeRole`, the trash purge (both run inserts and `purge`), and `backup.runBackupDirect`.
      Tested through direct service calls with the administrator's real principal. The runner's own pre-reset
      backup (D12) will need a named exemption at checkpoint 2.
12. Ruling 1 tests: every mounted `factoryReset.*` procedure refuses a real signed-in staff session and a real
    customer session (`FORBIDDEN`), a signed-out caller, and a bearer API key on `/trpc` (API keys reach `/api/v1`
    only). An administrator session that is not local (SSO, `auth_method = 'saml'`) may read readiness and current,
    and every other procedure refuses it with `LOCAL_SESSION_REQUIRED`; `confirm` with a forged token stops at the
    token signature check first (`PREVIEW_STALE`, no read or write).
13. Other tests added: a channel change in the last 24 hours requires `evidence_channels_changed`; a running backup
    row older than the stale bound is reported as abandoned and set to `unknown` (`STALE_RUNNING`) at confirm, while
    a live one refuses the preview with `BACKUP_RUNNING`; an event that stays unsealed past the seal bound fails the
    run `AUDIT_SEAL_INCOMPLETE` before any notice and releases the gate.
14. Migration number. Increment 24 merged first and keeps `0021`. Increment 26 takes `0022` (lead's ruling of
    2026-12-23, option (a)). The bundle check (`deploy/check-migration-bundle.mjs`) requires every journal entry's
    `idx` to equal its position and its tag to start with that number, so there is no gap and no placeholder. Until
    increment 26 lands, this branch's migration is `0022_increment_25_factory_reset` at idx 22. In the merge that
    brought `main` `485a29a1` in, the SQL stayed byte-identical and the snapshot was regenerated by `drizzle-kit
    generate` on top of `0021`, so it includes increment 24's enum value. When increment 26 lands on `main`, a
    single merge-time rename makes it `0023` at idx 23: take `main`'s journal and snapshot, regenerate, confirm the SQL
    is byte-identical and that `drizzle-kit generate` says "No schema changes". This entry's `when` must then be
    strictly later than increment 26's `when`. `tests/migrations-journal.test.ts` asserts strictly increasing `when`
    values and gap-free numbering. Nothing outside the migration files depends on the number.
    Done in the merge of `main` `b43d2933` (increment 26 merged): the migration is `0023_increment_25_factory_reset` at
    idx 23. The SQL is byte-identical (sha256 `89deeb2d…46ce2c`), the 0023 snapshot was regenerated on top of `main`'s
    `0022`, and `drizzle-kit generate` then reports "No schema changes". `when` values: `0022_increment_26`
    1798038254843, `0023_increment_25_factory_reset` 1798063568021. `check-migration-bundle.mjs` exits 0.
15. The table count is asserted by `manifest.test.ts`, which also checks that the appendix line below states the
    computed counts and that `factory_reset_runs` is `KEEP`.
16. Reviewer's read of f89a35d2, fixed in checkpoint 1c:
    - L-H: `can.cancel` follows `cancel()`: a scheduled, unstarted run is cancellable while its evidence is pending
      or inside the waiting period. Test: a stalled pending run shows cancel and cancels; the woken runner sends
      nothing more.
    - L-I (lead's ruling): (a) channel changes now also include `siem.destination.created`, `siem.destination.enabled`,
      an administrator created (`admin.staff.created`, `identity.account.provisioned`, `identity.sso.provisioned`
      with role `admin`) and a promotion (`admin.staff.role_changed` to `admin`). Accounts have no e-mail change path
      today; the address is set at creation, so creation covers it. (b) A channel changed in the 24 hours before the
      preview or confirm is notified but does not count toward independence (`recentChannels` in `inventory.ts`,
      from the kept audit trail and the rows' creation time). Without an older channel the preview reports
      `evidence.independence` = `only_recent_channels` (or `no_channel`) and requires `no_off_box_evidence`.
      `confirm` decides it again (a lost channel is `PREVIEW_STALE`) and stores the recent set in the run. The
      `confirmed` event then carries `reasonCode` and `reason_code` = `ONLY_RECENT_CHANNELS` or
      `NO_INDEPENDENT_EVIDENCE` (independent = false), and the evidence outcome is `none_acknowledged`. A sole
      administrator with no SIEM still resets through the acknowledgement. Tests: the channel-change journey
      (created and enabled) and "L-I (b)" (a promoted administrator, a new destination, and the same destination
      25 hours later).
    - L-J: the failed `evidence_sent` event is recorded inside `failBeforeStart`'s transaction, only by the runner
      whose claim version still matches. Tests: a cancelled run's woken runner records nothing; on a takeover
      (runner A stalls, its lease lapses, runner B fails the run) exactly one failed event exists and A writes
      nothing.
    - Lead's ruling on M-B: two enabled destinations (one delivering, one failing) under six concurrent `current`
      calls plus `confirm` get one `transmitNow` call with one attempt per destination. Per-destination results are
      stored in the run row and shown in the run view.
    - L-K: a sign-in refused by D10.3 is recorded: local sign-in through `noteRefusal` (sign-in log and
      `auth.login.refused` with `FACTORY_RESET_IN_PROGRESS`); Entra maps it to `SSO_MAINTENANCE` with the detail
      `FACTORY_RESET_IN_PROGRESS`, which the existing completion path records. Tests: journey (local) and
      `sso.test.ts` (Entra). As with the other gates, the refusal comes after the password check, bounded by the
      per-account throttle (`user_login`, applied before the password check, as for every refusal). The
      audit row names the account by public id only and holds no secret.
    - N-o: the cancel notices write is a compare-and-set on the version the cancel wrote.
17. Notes recorded:
    - N-m: until `start` is mounted, a crashed evidence step has no resumer in production; the run stays cancellable
      (L-H) and stops holding the gate at its start deadline (L-D). `start` will resume through `claimEvidence`.
      "Resumed by confirm's runner" means within the same request only.
    - N-n: `confirm` runs the evidence step inside the request (seal up to 30 s, mail up to 60 s, SIEM up to 10 s,
      plus the checkpoint). A reverse proxy may time out first; the work continues on the server and the run screen
      recovers from `current`.
    - N-p: the D10.3 check is a plain read inside the session transaction, so a session transaction racing the
      confirm commit can still issue one session. The HTTP and tRPC gate refuses that session's next writer request,
      and checkpoint 2's `start` ends every non-administrator session before the first deletion stage.
    - The gate read is a plain (non-locking) read everywhere, so the D10.4 checks after other locks (for example
      `changeRole` after `lockLocalAdministratorPolicy`) cannot deadlock with the run row lock.
    - `sessions.create` and `openOpsSession` are the only two `user_sessions` insert sites in `server/`; every other
      path (MFA steps, rotation) updates an existing session. Sessions already live when the gate is taken can only
      read (writers are refused by the gate); `start` will end them (above).
18. Recent channels (reviewer L-L and N-q, lead 12:35), recorded:
    - A SIEM destination that was created, enabled or updated (`siem.destination.updated`) within 24 hours counts
      as a recent channel.
    - An administrator who was reactivated, un-disabled (`status_changed_at`) or verified within 24 hours counts as
      a recent channel. Each case has a test.
    - Restore from trash: `identity/trash.ts` restores customers only (`restoreCustomerInTx`). There is no
      administrator restore path today, so no case is needed. If one is added, it must set `status_changed_at`.
    - `confirm` records `evidence_independent: true | false` on `platform.factory_reset.confirmed`.
      observability maintainer forwards it (envelope allowlist, `EXTERNAL_BOOLEAN_ATTRIBUTE_KEYS` and the catalogue's
      `forwardedAttributes`, commit e1fbf1b6).

### B12 — Checkpoint 2 build notes (engineer, for the reviewer's read)

1. Mounted: `factoryReset.start`, `continue` and `abandon` (`auth_high_risk`). `entryPoints.test.ts` lists nothing
   as not yet mounted.
2. N-m closed: `start` first resumes a pending evidence step (`claimEvidence`) and refuses `EVIDENCE_PENDING` while
   it is still pending. A crashed evidence step is now resumed in production by the next `start`.
3. `start` requires:
   - a step-up taken after `confirmedAt`;
   - the waiting period over (`WINDOW_OPEN`);
   - the start deadline not passed (`RUN_EXPIRED`);
   - the same manifest version (`MANIFEST_CHANGED`);
   - the D2 preconditions again, except "a reset is already open".
4. Leases on `continue`: a live lease held by another session is refused `LEASE_HELD`. When the lease is not live
   (paused or failed), a fresh step-up is needed and the run is taken over with a new owner and `fencing_token + 1`
   (`.continued` audit). A stale fence is refused `LEASE_LOST`.
5. A step error sets the run `failed` with `STEP_FAILED` and audits `.stage_failed`. Committed units stay committed.
   `continue` resumes from the stored progress.
6. `revoke_sessions` ends every session except the actor's current one, including other administrators' sessions.
   They sign in again, which is allowed while the gate is held (A1). This matches A2 ("It only revokes their
   sessions") and is stricter than N-p's "non-administrator"; reviewer, please confirm.
7. Accounts:
   - Customers become `FACTORY_RESET` tombstones.
   - Staff (option i) are deleted. Where a kept row still references them (errno 1451), they are erased in place
     instead (`staff_erased_in_place`).
   - Administrators, their factors and their policy acceptances are kept.
8. Objects are deleted only after the owning rows are committed as gone (`pendingObjects`). `objects_sweep` removes
   only regular files with well-formed keys that no kept row references. An object owner without a kept-key query
   fails closed (`OBJECT_OWNER_UNDECLARED`).
9. `verify`:
   - no row at or below a stage's watermark remains;
   - removed users carry `FACTORY_RESET`;
   - `verifyChain` passes;
   - at least one break-glass administrator remains (otherwise `LOCKOUT_RISK`).
10. Defect found and fixed in checkpoint 1's fingerprint. Each request writes `http_rate_limit_counters` (and the API
    writes `api_rate_windows`), so the first `confirm` by an administrator always refused `PREVIEW_STALE`. These two
    tables are still counted and removed, but they are no longer in the fingerprint (`FINGERPRINT_VOLATILE`). The
    checkpoint-1 journey had hidden this, because its earlier refused confirms had already created the counter row.
11. Test seam: `RUNNER_LIMITS.stepBudgetMs` (default 20 s) lets the integration test drive a run unit by unit. It is
    never read from configuration.
12. A4 host command: `scripts/ops/factory-reset-release.ts` with `scripts/ops/lib/factoryResetRelease.ts`.
    - It needs a private terminal (exit 64 otherwise) and takes no arguments.
    - It shows the open run, then asks for the host and the word `ABANDON` (exit 64 on a mismatch).
    - Only a started run can be released (`HOST_RELEASE_INELIGIBLE`).
    - It writes the FATAL `.abandoned` event (`actor_type: host-operator`, `HOST_RELEASE`) and the
      `factory_reset.abandoned` mails in one transaction.
    - It does not change maintenance.
    - Adding it to `scripts/build-server.mjs` (one line) is proposed to that file's owner and not done here.
13. Routed to their owners by the lead (2:20 PM): A3 (`create-admin` refuses while a run is open) to identity maintainer,
    and A4 (`deploy/upgrade.sh` refuses while a run is open, plus the build entry) to delivery maintainer. The
    `upgrade.sh` change only adds a refusal. It reads `HELD_SQL_DB_CLOCK`, fails closed on a read error, and its CI
    step is the A5.7 test.

### B13 — Reviewer's read of 5404cfb2 and the lead's rulings (2:21 and 2:26 PM)

1. L-M (a blocker, by the lead's ruling). The fingerprint took `MAX(id)` over whole `REMOVE_OWNED` tables. Rows of
   kept accounts moved it, for example a passkey step-up (a `step_up` row in `assurance_challenges`) or another
   administrator signing in (`user_sessions`, `identity_sign_in_events`). A passkey administrator could therefore
   never confirm. The maxima of `REMOVE_OWNED` tables are now taken over the rows the run removes only
   (`ownedByRemoved`, the same predicate as the removed counts shown in the preview). Kept counts are shown but not
   fingerprinted, except the kept staff total.
   - The failing test came first. The passkey and second-administrator cases refused `PREVIEW_STALE` against the old
     inventory.
   - There is one confirm journey per method an administrator can use: authenticator, and passkey (a real WebAuthn
     ceremony with the synthetic authenticator). Each runs against the database-backed rate limiter, plus one with a
     second administrator signing in for real.
   - The e-mail code is not tested, because no administrator can hold that method (B10.4).
   - A new row owned by a removed account (a customer session) still refuses `PREVIEW_STALE`.
   - The earlier snapshot test missed this. It drove only authenticator step-ups, which update the session row and
     insert none, and only the same administrator's requests.
2. L-N. Per-object deletion (`drainPendingObjects`) asks the same kept-reference question as the sweep (`isKeptKey`:
   every `kept` owner, and the `configuration` owners when option iii is off). A key that a kept row still names is
   counted `still_referenced` and not deleted. Test: one key named by a removed portable export and by a kept
   branding image survives, and a key named only by the removed export is deleted.
3. N-r (lead's ruling). No stage that deletes starts unless every audit event up to it is sealed.
   - `progress.sealedThroughStageIndex` is checked at the top of `step()`, before the stage's first batch, from
     `orders` (index 2) on. The check is not tied to the end of the previous stage.
   - Sealing: `sealPending` is retried up to 3 times. It counts as sealed only if the newest `audit_events` row read
     before the seal is in `audit_chain`. On failure the run fails continuably with `AUDIT_SEAL_INCOMPLETE`, and the
     gate stays held.
   - Spool: for every enabled SIEM destination, `spoolNow` must return `spooled`. A thrown call, `failing` or
     `spool_full` gives `SIEM_SPOOL_INCOMPLETE`. The only way past is to disable the destination, which is an audited
     change. There is no bypass.
   - The `platform.factory_reset.started` event and the events of stages 0 and 1 are covered by the first check, at
     stage index 2. `sealPending` seals every pending event. Stages 0 and 1 delete nothing: sessions are revoked in
     place and the external report only reads.
   - A failed final seal after completion adds the `final_seal_pending` notice ("The last audit events of this reset
     are not sealed yet …") to the report.
   - Tests: an injected `sealPending` failure, then an injected `spoolNow` failure (a `failing` state, then a thrown
     call), both after `revoke_sessions`. The run fails at `orders` with the reason, the `orders` row is not deleted,
     and the run completes once the fault is removed or the destination is disabled.
4. N-s (lead: both).
   - Object keys are collected raw inside the unit. `storage.stat` runs only in `drainPendingObjects`, after the owner
     rows' commit, and classifies `invalid_key` and `object_missing` there.
   - `accounts` deletes each owned table in chunks of `DELETE_BATCH`, one chunk per unit. The account and its emptied
     tables are kept in `progress.account`. The `users` row is closed (tombstone, or deleted) only when every owned
     table is empty.
   - Test seam: `RUNNER_LIMITS.accountDeleteBatch` and `RUNNER_LIMITS.accountUnits`, never read from configuration.
   - Test: an account with 7 rows and a chunk of 3, interrupted after one chunk, then continued by another session.
5. N-u and N-v (the same function).
   - `sweepNamespace` visits leaves in sorted order after a cursor, kept in `progress.sweep[ns].last`, with at most
     `limit` per call, so each entry's reference queries run once. The name listing itself is still read whole on
     each call.
   - A file modified at or after the run's first unit less 5 minutes is kept and counted `kept`. The floor is
     host wall-clock time (`progress.startedWallMs`), because file modification times are host wall-clock times.
   - Tests: a storage unit test of the cursor (each entry is asked once) and the floor, and an integration run in
     which an old orphan is removed and an object written mid-run survives.
6. N-t.
   - The finished notices expire at the mail module's 72-hour maximum.
   - The report says "Notices are queued. Set up mail first, then turn maintenance off; a notice tried before mail is
     set up is held and must be resent from the mail log within 72 hours." (N-25q, the lead's 3:12 PM ruling)
   - SMTP and Microsoft Graph settings (`integrations.smtp.*`, `integrations.graph.*`, `jobs.mail.*`) are in the
     resettable set. Under option iii the report adds "This reset also cleared the mail settings, so completion notices
     cannot be sent until mail is set up again." (`MAIL_SETTINGS_RESET`). The preview carries `mailSettingsReset`
     (boolean) and `mailSettingsResetNotice` (preview-tense "This reset will also clear the mail settings, so completion
     notices cannot be sent until mail is set up again.", `MAIL_SETTINGS_RESET_PREVIEW`, or null; N-25av) so the screen
     renders server wording before confirm without rewriting.
   - Test: a full option iii run. `mail_templates` is empty afterwards, and the notice renders from the template
     registered in code once mail is set up and worker maintenance is off.
   - Found while testing, for the lead: a notice the worker tries before mail is set up ends `held`
     (`MAIL_NOT_CONFIGURED`). Held mail is not retried by itself; it is sent by a resend from the mail log while it is
     unexpired (72 h). So the order matters: set up mail first, then turn maintenance off; otherwise resend. The
     report sentence as ruled does not say this. The test follows the code (it resends if the notice is held).
7. T-1 is not changed, because the contract requires `NULL`. The B1 table sets `trashed_at`, `trashed_by_user_id` and
   `trash_batch_id` to `NULL`, and condition 4 says that no trash record or batch remains.
   - With `trashed_at` set, every trash and "include trashed" read that tests `trashed_at IS NOT NULL` would start
     returning reset tombstones. That is the class of leak B1 condition 2 forbids.
   - Ordinary purges keep `trashed_at`, and those readers already exclude them by `purged_at`. Reset tombstones are
     excluded by both columns.
   - The lead withdrew T-1 at 3:12 PM on this reasoning: reset tombstones keep `trashed_at` NULL. The columns come
     from identity's single `factoryResetTombstoneColumns`.
8. `sweepNamespace` refuses, at runtime, any name outside `files`, `staging`, `exports` and `quarantine`, including an
   empty, root, nested or `backups` name (`INVALID_OBJECT_KEY`). Test: bad names, a symlink and a hard link to a
   root-level file, and the other namespace untouched.
9. Merge items 3a to 3c:
   - `backup.factoryReset.deleteLocalArchives` is tested directly (`factory-reset-backup-archives.test.ts`): it
     refuses a wrong run id, the wrong stage, a stale fence, a run that is not running, and `BACKUP_HELD`. It removes
     only the local archive objects; other namespaces, the storage root and the off-site copy records stay. Option ii
     is also covered in a full run.
   - D12 interleavings are tested with a second connection holding the uncommitted write
     (`journey-factory-reset-races.test.ts`). Confirm's locking read waits for a starting backup's row and refuses
     `BACKUP_RUNNING`. A backup's FOR SHARE re-check waits for a confirming run's row and refuses, and the archive row
     ends `failed`.
   - A5.4 and A5.1 are in the same file. A recovered administrator signs in to `enroll_mfa` first (recovery clears
     every factor), then changes the password, as in `recover-admin.test.ts`.
10. Post-reset reads outside identity (`journey-factory-reset-post-reset.test.ts`, a full run with the staff option):
    the reports `customers` dataset (custom preview) and built-in customers report, automation recipients (a manual
    automation addressing staff, run through the job queue), the ticket assignee lookup (refused `INVALID_ASSIGNEE`
    before the ticket is read), the orders console list by a tombstone public id, and mail to a tombstone `userId`
    (never captured or sent) return or address no tombstone. The policy-notice audience count is checked at the
    `audienceUserFilter` predicate that `audienceCounts` uses, for all three audiences, not through a published
    policy notice. Identity-side reads are identity maintainer's file.

11. The reviewer's read of b7725a50 and the lead's 3:12 PM rulings:
    - L-25m: `ensureEvidence` reads the enabled destinations itself, after the spool call. Any enabled destination
      that is not `spooled` in the result, including one missing from it, gives `SIEM_SPOOL_INCOMPLETE`. Test:
      `spoolNow` returns an empty list while a destination is enabled; the run stops at `orders`.
    - N-25n: confirm's transaction and `runBackupDirect`'s start transaction go through `retryOnDeadlock`
      (`gate.ts`). On errno 1213 the whole transaction is retried, up to 3 attempts, then `CONFLICT`
      `RESET_BUSY` / `BACKUP_BUSY` with `retryable: true`. Tests: unit tests of the helper (bounded, other errors pass
      through), and a real InnoDB deadlock (a second connection holding a running archive row, then reading the run
      rows `FOR SHARE` while confirm waits). Either side may be the victim; confirm never returns 500.
    - N-25o: a backup refused by the `FOR SHARE` re-check is now marked failed inside the same transaction, so no
      `running` row can outlive the refusal. Before this change, a failed separate update could leave a `running`
      row. B6.3's stale rule would then have covered it: a row whose job is not running, or with no job after 6 h, is
      not counted by `BACKUP_RUNNING` and is marked unknown at confirm. A direct call (no job) would have blocked
      confirm for up to 6 h. No new stale rule is needed.
    - N-25p: phase 2 of `deleteLocalArchives` re-checks the run row and the fence before each batch of 25 unlinks
      (`ARCHIVE_UNLINK_BATCH`). `storage.delete` treats ENOENT as deleted. Tests: a fence lost after phase 1 deletes
      nothing and keeps every key; an archive object already missing counts as removed.
    - N-25q: the report sentence above.
    - N-25r: `readdir` re-reads the whole name list on every call (O(n) names per call), but entries at or before the
      cursor are skipped by a name comparison before any stat, reference check or unlink. No entry is re-examined.
      Recorded as a follow-up for very large stores.
    - N-25t + L-25au (wording): on native installations, the preview carries `backupsNotice` (`BACKUPS_KEPT` or
      `BACKUPS_DELETED` in `runner.ts`), shown next to the backups option before confirm, and the report's `notices`
      records the same sentence for the choice made. On Docker installations (where the portal does not manage local
      backup archives), both the preview and the report (when `backups` is false; L-25bc, L-25bg) carry `BACKUPS_DOCKER`
      — describing what the portal does without claiming no archives exist on disk or volumes — so the client renders
      server text with no string matching. Kept archives still hold the erased data, and restoring one (or a drill)
      brings it back. Off-server copies are never touched in either case. The admin guide says the same.
    - N-25w (reviewer's read of e3d730df): `BACKUPS_DELETED` names its scope, the backup archives the portal lists
      (`backup_archives` rows with a `storage_key`). Pre-upgrade backups are such rows (`trigger_kind = 'pre_upgrade'`,
      `upgrade.sh`). Restore-drill scratch databases are dropped in the drill's `finally` (best effort), not by the reset.
    - L-25x (reviewer's read of e3d730df, lead's ruling): `upgrade.sh` checks for an open reset three times. The first
      two (before and after the build) run while the portal is up, so a refusal there leaves everything running. The
      third runs after the services stop, because a reset can be confirmed in the portal while the DRAINED question
      waits. Nothing has changed at that point (no backup, no migration, the old release is current), so a refusal
      there now starts the old release again, re-enables the units (and the backup timer if it was enabled), removes
      the fence and the state file, says so, and exits 1. A read failure at the third check still stops fenced
      (`phase=draining`), as before. The reset itself never needs the services down: it is finished, cancelled or
      abandoned from the portal, or released with `factory-reset-release.sh`. CI (`native-install-upgrade.sh`)
      covers it with a run that is paused after the fence goes up.
    - N-25v: CI also covers `failed` (refused) and `scheduled` with a passed deadline (not held; the first two checks
      pass with it).
    - N-25u: `server/modules/factoryReset/upgradeGateSql.test.ts` fails when the SQL in `upgrade.sh` differs from
      `HELD_SQL_DB_CLOCK`, and when the three calls (before the build, after the build, `after_stop`) change.
    - Backups option native only (D7.2, D14; lead's ruling of 2026-12-23): the server reads `RP_INSTALL_KIND`
      (`native` | `docker`, default `native`; `deploy/docker/compose.yaml` sets `docker`). `readiness` returns
      `installationKind`. On Docker, `preview` and `confirm` with `backups: true` refuse CONFLICT
      `BACKUPS_NOT_AVAILABLE` ("On a Docker installation the portal does not manage local backup archives, so it cannot
      delete them. Any backup archives on this server or its volumes are not touched by a reset; deal with them
      separately."; L-25bh) before any read or write; the client hides the option there. Test:
      `tests/integration/factory-reset-docker-backups.test.ts`.
    - Increment 26 interaction: migration `0022_increment_26` adds no table. It changes `order_questions` (new
      `template_key` column, nullable `asked_by_user_id`, a unique index); `order_questions` is already `REMOVE`
      ("order data") and in the order stage, so the manifest and `MANIFEST_VERSION` are unchanged and
      `manifest.test.ts` passes after the merge.
    - Follow-up, recorded: N-25y (`rp-docker.sh` takes no deploy lock for the release command; document it as
      single-operator).

## Addendum C — QA batch on PR #78 (D3, D5, D9, D12), lead's rulings

C1 (D3) — expiry. One guarded transition from `scheduled` (active slot, read version) to `expired`; exactly one
caller wins, and only the winner writes `platform.factory_reset.expired` (in the same transaction) and marks the
expired notice due. After commit the winner claims the notice by compare-and-set and sends the direct mail to the
administrators as for cancel. Callers: an unref'd single-flight process timer outside the job queue started by
`startRuntimeTasks` (`server/runtime.ts`, `FACTORY_RESET_EXPIRY_SWEEP_INTERVAL_MS`, L-25aq — runs even while job
maintenance is draining without bypassing the drain gate, stopped on shutdown), the housekeeping schedule
`factory_reset.expiry.sweep` (job type `platform.factory_reset.expiry_sweep`, every 5 minutes, routine supersedable
class in `jobs/housekeeping.ts`, retained as observable backstop housekeeping when maintenance is off; when nothing is
overdue, one indexed query for overdue runs plus the bounded query for notices still "due" (N-25ai)), every factory
reset read (`readiness`, `current`, `report`) and every mutation before it acts. Reads record an expiry they see (it is
determined by time, not by the caller); a failure to record it there is logged as a warning and never fails the read. A mail failure never undoes the expiry.
LD-25-3: if the winner stops after its commit but before the claim (or the claim itself fails), the notice stays
"due"; the sweep, and only the sweep, retries notices still "due" on runs that expired in the last 24 hours (at most
10 per sweep), through the same compare-and-set claim, so each notice is sent at most once. N-25bb: the expiry notice
mail is sent directly (outside the job queue), so it can go out while job maintenance is on. Sealing
(`audit.chain.seal`) and the SIEM copy of the expired audit row (`siem.deliver`) go through the job queue and follow
when job maintenance ends; if the direct mail also fails, the expiry is recorded only on this server until then. An
attempt interrupted after the claim may lose the expiry mail (a "claimed" notice is never re-sent, so no duplicate);
the local `platform.factory_reset.expired` audit row is the durable record on this server, and its SIEM copy follows
when job maintenance ends.
Start or cancel of an expired run is refused with `RUN_EXPIRED`. N-25ab: when a mutation's own transaction wins the
expiry and then refuses with `RUN_EXPIRED`, the refusal rolls that expiry back with it: the call writes no audit
record and sends no mail, and the next sweep or read records the expiry once.

C2 (D3) — `readiness.lastRun`: `{ runId, state, finishedAt }` of the latest finished run, or `null`; returned while
the gate is held.

C3 (D9) — `WINDOW_OPEN` carries `details.windowEndsAt` (ISO 8601 UTC).

C4 (D5) — the run view's `evidence` adds `summary` (`independent_delivery` | `delivered_not_counted` |
`no_channel` | `pending` | `not_completed` | `failed`; N-25z: `pending` only while the run can still proceed, and
`not_completed` for a run that ended, for example expired under B2.6, while its evidence step was unfinished) and `notCounted { mail, siem }` (deliveries on channels changed in the 24
hours before confirm, L-I b).

C5 (D12) — the run view and report add `effectiveOptions { staff, configuration, backups }` where `backups` is
`kept` | `to_delete` | `deleted` | `partly_deleted` | `skipped_docker` (one closed set, `shared/factoryResetOutcomes.ts`);
`options` stays the stored request. N-25ag: the outcome is computed from the state the view reports, so a stored
`scheduled` run past its deadline reads expired, never `to_delete`. LD-25-4: `to_delete` only while a stage can still
run (`scheduled`, or started and `running`, `paused` or `failed`). L-25af: an abandoned run (administrator or host
release) whose backups stage did not complete reports `partly_deleted` when that stage removed archives
(`removed_backups` > 0; a partial delete failure counts the archives it did purge before the step fails) and `kept`
when it removed none; a cancelled or expired run, or one that failed before it started, never started, so it
reports `kept`. The completed and abandoned audits carry `backups_outcome` (same set),
forwarded by the catalogue entries of `platform.factory_reset.completed` and `platform.factory_reset.abandoned`; a
value outside the set is withheld by the projection.

Follow-ups: LD-25-1 (Inc 24 pickers: a tombstoned public id counts as 1 until encrypt); LD-25-2 (the upgrade
refusal is proven against a CI-made minimal table on a pre-Increment-25 baseline, not the migrated table);
N-25am (unlinks still in flight when a run is released or abandoned can make `partly_deleted`/`kept` understate what
was removed); N-25an (if the count write inside the partial-delete catch fails, its error replaces the original
BACKUP_DELETE_PARTIAL and the count is dropped).

## Appendix — table classification (r2 content of the manifest)

REMOVE 120, REMOVE_OWNED 18, ERASE 1, KEEP 37, CONFIG 48, BACKUP 1 (225 tables with `factory_reset_runs`; addendum A2, plus `order_file_locks` in migration 0024).

| Table | Class | Note |
| --- | --- | --- |
| `api_idempotency` | REMOVE | replay records |
| `api_keys` | REMOVE_OWNED | keys of removed accounts; administrators' keys kept but cannot reach the reset |
| `api_rate_windows` | REMOVE | counters |
| `api_request_log` | REMOVE | request log of the public API |
| `api_settings` | CONFIG | public API settings |
| `api_signature_nonces` | REMOVE | replay nonces |
| `assurance_accounts` | REMOVE_OWNED | factor state of removed accounts |
| `assurance_challenges` | REMOVE_OWNED | open challenges |
| `assurance_email_codes` | REMOVE_OWNED | e-mail codes |
| `assurance_local_admin_policy` | KEEP | lock-only singleton |
| `assurance_passkeys` | REMOVE_OWNED | passkeys |
| `assurance_recovery_codes` | REMOVE_OWNED | recovery codes |
| `audit_case_events` | KEEP | audit |
| `audit_case_notes` | KEEP | audit |
| `audit_cases` | KEEP | audit |
| `audit_chain` | KEEP | audit chain |
| `audit_chain_head` | KEEP | audit chain |
| `audit_checkpoints` | KEEP | audit chain |
| `audit_events` | KEEP | audit |
| `audit_exports` | KEEP | audit (rows and their exports/ objects) |
| `audit_legal_holds` | KEEP | audit; holds here do not block (N4) |
| `audit_retention_policies` | KEEP | governs the audit trail (K8) |
| `audit_retention_runs` | KEEP | audit |
| `audit_saved_queries` | KEEP | audit |
| `audit_tombstones` | KEEP | audit |
| `automation_run_steps` | REMOVE | run history |
| `automation_runs` | REMOVE | run history |
| `automation_secrets` | CONFIG | automation configuration |
| `automation_versions` | CONFIG | automation configuration |
| `automations` | CONFIG | automation configuration |
| `backup_archives` | BACKUP | option ii deletes the objects and clears storage_key; rows kept |
| `backup_legal_holds` | KEEP | a held archive refuses option ii |
| `backup_remote_copies` | KEEP | records of off-server copies (not touched) |
| `backup_restore_drills` | KEEP | operational history |
| `backup_verifications` | KEEP | operational history |
| `cart_items` | REMOVE | customer carts |
| `cart_upsell_acceptances` | REMOVE | customer choices |
| `cart_upsell_cart_states` | REMOVE | customer choices |
| `cart_upsell_offers` | CONFIG | offer configuration |
| `carts` | REMOVE | customer carts |
| `catalog_groups` | CONFIG | catalogue |
| `catalog_product_versions` | CONFIG | catalogue |
| `catalog_products` | CONFIG | catalogue |
| `community_categories` | CONFIG | community structure |
| `community_moderation_log` | REMOVE | refers to removed posts |
| `community_posts` | REMOVE | user content |
| `community_profiles` | REMOVE_OWNED | profiles of removed accounts |
| `community_reactions` | REMOVE | user content |
| `community_reports` | REMOVE | user content |
| `community_subscriptions` | REMOVE | user preferences |
| `community_topics` | REMOVE | user content |
| `compliance_invoice_lines` | REMOVE | invoice records (N6 acknowledgement) |
| `compliance_invoice_payments` | REMOVE | invoice records |
| `compliance_invoice_refunds` | REMOVE | invoice records |
| `compliance_invoices` | REMOVE | invoice records |
| `compliance_payment_receipts` | REMOVE | receipts |
| `compliance_provider_events` | REMOVE | local mirror of provider events |
| `compliance_receipt_refund_notes` | REMOVE | refund notes |
| `compliance_sequences` | KEEP | invoice numbering never reissued (K4) |
| `customer_billing_profiles` | REMOVE | customer data |
| `customer_maintenance` | KEEP | maintenance gate |
| `customer_ref_history` | REMOVE | customer-ID history rows |
| `customer_ref_reservations` | ERASE | rewritten to keyed erased: tokens, rows kept (K4) |
| `engagement_import_provenance` | REMOVE | import provenance |
| `engagement_notification_preferences` | REMOVE_OWNED | preferences |
| `engagement_notifications` | REMOVE | notifications (all accounts) |
| `engagement_order_message_attachments` | REMOVE | messages |
| `engagement_order_message_reads` | REMOVE | messages |
| `engagement_order_messages` | REMOVE | messages |
| `engagement_search_tokens` | REMOVE | derived search index |
| `engagement_support_ticket_history` | REMOVE | support tickets |
| `engagement_support_ticket_messages` | REMOVE | support tickets |
| `engagement_support_tickets` | REMOVE | support tickets |
| `factory_reset_runs` | KEEP | the reset's own run history, never deleted (Increment 25, migration 0023) |
| `file_access_log` | REMOVE | file history |
| `file_archive_tickets` | REMOVE | download tickets |
| `file_archives` | REMOVE | archives and their exports/ objects |
| `file_download_tickets` | REMOVE | download tickets |
| `file_playback_grants` | REMOVE | playback grants |
| `http_rate_limit_counters` | REMOVE | counters |
| `identity_session_restrictions` | CONFIG | session policy (ships disabled) |
| `identity_sign_in_events` | REMOVE_OWNED | sign-in history of removed accounts; administrators' kept |
| `identity_tokens` | REMOVE_OWNED | tokens |
| `intake_questionnaire_versions` | CONFIG | intake forms |
| `intake_questionnaires` | CONFIG | intake forms |
| `intake_submission_revisions` | REMOVE | customer answers |
| `intake_submissions` | REMOVE | customer answers |
| `integration_egress_allowlist` | KEEP | governs SIEM egress (K8) |
| `integration_production_dispatches` | REMOVE | outbound history |
| `integration_provider_checks` | REMOVE | health history |
| `integration_webhook_deliveries` | REMOVE | outbound webhook history |
| `integration_webhook_delivery_attempts` | REMOVE | outbound webhook history |
| `integration_webhook_events` | REMOVE | outbound webhook events |
| `integration_webhook_inbound_endpoints` | CONFIG | integration configuration |
| `integration_webhook_subscriptions` | CONFIG | integration configuration |
| `job_attempts` | REMOVE | job history |
| `job_maintenance` | KEEP | maintenance gate |
| `job_runs` | REMOVE | job history; the reset's own mails are queued after this stage |
| `knowledge_article_attachments` | CONFIG | articles (rows and files/ objects) |
| `knowledge_article_feedback` | REMOVE | reader feedback |
| `knowledge_article_relations` | CONFIG | articles |
| `knowledge_article_tags` | CONFIG | articles |
| `knowledge_article_versions` | CONFIG | articles |
| `knowledge_article_view_dedup` | REMOVE | usage data |
| `knowledge_articles` | CONFIG | articles |
| `knowledge_attachment_tickets` | REMOVE | download tickets |
| `knowledge_categories` | CONFIG | articles |
| `knowledge_search_logs` | REMOVE | usage data |
| `mail_attempts` | REMOVE | mail history |
| `mail_audit_verification` | REMOVE | address verification codes |
| `mail_manual_resends` | REMOVE | mail history |
| `mail_outbox` | REMOVE | mail history; reset mails written after this stage |
| `mail_template_versions` | CONFIG | templates |
| `mail_templates` | CONFIG | templates |
| `mail_transport_attempts` | REMOVE | mail history |
| `onboarding_progress` | REMOVE | customer progress |
| `onboarding_wizard` | CONFIG | wizard |
| `onboarding_wizard_draft` | CONFIG | wizard |
| `onboarding_wizard_versions` | CONFIG | wizard |
| `operational_alerts` | KEEP | security trail (M4) |
| `order_acknowledgements` | REMOVE | order data |
| `order_admin_tasks` | REMOVE | order data |
| `order_completion_jobs` | REMOVE | order data |
| `order_customer_grants` | REMOVE | order data |
| `order_file_customer_removals` | REMOVE | order data |
| `order_file_customer_versions` | REMOVE | order data |
| `order_files` | REMOVE | order data and files/ objects |
| `order_grants` | REMOVE | order data |
| `order_import_provenance` | REMOVE | order data |
| `order_line_items` | REMOVE | order data |
| `order_lock_history` | REMOVE | order data |
| `order_name_history` | REMOVE | order data |
| `order_notes` | REMOVE | order data |
| `order_phase_locks` | REMOVE | order data |
| `order_policy_acceptances` | REMOVE | order data |
| `order_question_answers` | REMOVE | order data |
| `order_questions` | REMOVE | order data |
| `order_reassignments` | REMOVE | order data |
| `order_reference_counters` | KEEP | order numbering never reissued (K4) |
| `order_references` | REMOVE | order data |
| `order_stage_progress` | REMOVE | order data |
| `order_stage_runs` | REMOVE | order data |
| `order_status_catalog` | CONFIG | workflow configuration |
| `order_status_history` | REMOVE | order data |
| `order_task_notes` | REMOVE | order data |
| `order_task_waivers` | REMOVE | order data |
| `order_workflow_drafts` | CONFIG | workflow configuration |
| `order_workflow_imports` | CONFIG | workflow configuration |
| `order_workflow_version_layouts` | CONFIG | workflow configuration |
| `order_workflow_versions` | CONFIG | workflow configuration |
| `order_workflows` | CONFIG | workflow configuration |
| `orders` | REMOVE | orders |
| `payment_attempts` | REMOVE | payments |
| `payment_refunds` | REMOVE | payments |
| `payment_webhook_events` | REMOVE | payments |
| `payment_webhook_rejections` | REMOVE | payments |
| `platform_consent_records` | REMOVE_OWNED | consent of removed accounts |
| `platform_presentation_images` | CONFIG | branding (rows and files/ objects) |
| `platform_reencrypt_checkpoints` | KEEP | key-rotation state |
| `platform_settings` | CONFIG | settings; audit, SIEM and ownerWriteOnly keys never reset |
| `policy_acceptances` | REMOVE_OWNED | consent evidence of removed accounts (N6); kept accounts' rows stay unless option iii removes the documents (A2) |
| `policy_accepted_copies` | REMOVE_OWNED | stamped copies of removed accounts (A2) |
| `policy_declines` | REMOVE_OWNED | declines of removed accounts (A2) |
| `policy_documents` | CONFIG | policy texts |
| `policy_enforcement_actions` | REMOVE_OWNED | enforcement of removed accounts (A2) |
| `policy_enforcement_preferences` | CONFIG | per-document settings |
| `policy_notice_preferences` | CONFIG | per-document settings |
| `policy_notice_recipients` | REMOVE | notice delivery |
| `policy_notices` | REMOVE | notice delivery |
| `policy_versions` | CONFIG | policy texts |
| `portable_exports` | REMOVE | bundles and exports/ objects |
| `portable_import_objects` | REMOVE | imports and staging/quarantine objects |
| `portable_import_records` | REMOVE | imports |
| `portable_import_steps` | REMOVE | imports |
| `portable_imports` | REMOVE | imports |
| `portable_mappings` | REMOVE | imports |
| `portable_package_reservations` | REMOVE | imports |
| `promo_batches` | CONFIG | promotions |
| `promo_check_attempts` | REMOVE | usage |
| `promo_codes` | CONFIG | promotions (redemption counts reset to 0 with the codes kept) |
| `promo_redemptions` | REMOVE | usage |
| `protection_blocks` | KEEP | abuse protection is not reset by a reset |
| `protection_events` | KEEP | security trail |
| `protection_policies` | KEEP | security control |
| `protection_signin_bans` | KEEP | abuse protection |
| `protection_signin_strikes` | KEEP | abuse protection |
| `referral_codes` | REMOVE | customer codes |
| `referral_email_invites` | REMOVE | customer invites |
| `referral_reward_ledger` | REMOVE | customer rewards |
| `referrals` | REMOVE | customer referrals |
| `report_definitions` | CONFIG | reports |
| `report_runs` | REMOVE | report results |
| `security_correlation_state` | KEEP | security trail (M4) |
| `security_incident_events` | KEEP | security trail (M4) |
| `security_incident_timeline` | KEEP | security trail (M4) |
| `security_incidents` | KEEP | security trail (M4) |
| `sharepoint_order_sync` | REMOVE | local records of external folders (counted first) |
| `sharepoint_sync_config` | CONFIG | integration configuration |
| `siem_destinations` | KEEP | K8 |
| `siem_outbox` | KEEP | K8 spool |
| `sso_auth_requests` | REMOVE | transient |
| `sso_configuration` | CONFIG | SSO (lock-out count shown, M3) |
| `sso_identities` | REMOVE_OWNED | links of removed accounts |
| `sso_role_mappings` | CONFIG | SSO |
| `sso_saml_certificates` | CONFIG | SSO |
| `storage_assignments` | CONFIG | storage configuration |
| `storage_connections` | CONFIG | storage configuration; backup destinations among them stay listed |
| `storage_copy_attempts` | REMOVE | local records of external copies |
| `storage_file_copies` | REMOVE | local records of external copies |
| `storage_google_drive_folders` | REMOVE | local records of external folders |
| `storage_managed_file_copies` | REMOVE | local records of external copies |
| `storage_managed_order_roots` | REMOVE | local records of external folders |
| `storage_oauth_attempts` | REMOVE | transient |
| `storage_order_folder_runs` | REMOVE | folder history |
| `storage_order_folder_sets` | REMOVE | per-order folder plans |
| `storage_order_folder_templates` | CONFIG | folder templates |
| `trash_cleanup_sweeps` | REMOVE | trash history |
| `trash_idempotency_keys` | REMOVE | trash history |
| `trash_purge_run_targets` | REMOVE | trash history |
| `trash_purge_runs` | REMOVE | trash history |
| `trash_retention_deferrals` | REMOVE | trash history |
| `trash_retention_state` | CONFIG | retention settings |
| `user_sessions` | REMOVE_OWNED | sessions of removed accounts; all others revoked except the actor's |
| `users` | REMOVE_OWNED | non-administrator rows: customers erased in place (B1); removed staff deleted or erased in place (D5.9) |
