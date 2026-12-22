# Increment 25 contract — factory reset (DESIGN, revision 2)

Status: revision 2, design only. No product code until mfa_security_reviewer says the design is ready to build and
the lead confirms. r2 writes in the lead's rulings (two messages, 10:18 and 10:19) and the reviewer's r1 findings
M1–M5, L1–L5 and N1–N7, and adds a frozen API (section "Frozen API").

Branch `feat/increment-25-factory-reset`, cut from `main` `565be7d2`. Owners:
- Server, contract, central gate, files sweep and owner manifest, strong-actor port, backup interleaving, and the
  jobs, identity and trash hooks: assurance_builder. The identity-side diff goes to identity_builder for a read.
- SIEM `spoolNow` / `transmitNow` port, on-demand sealing use, catalogue entries and projection: observability_builder.
- Screen: client_builder, after the API is frozen and the lead gives the word.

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
| SIEM attribute `run_public_id` withheld (in `SIEM_NEVER_FORWARDED_ATTRIBUTE_KEYS`); correlation uses the resource ref | observability_builder | D8.2 |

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
   the run to `expired`, releases the gate and audits `platform.factory_reset.expired`. No background timer is
   needed; the readiness screen calls `current`.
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
9. Removed accounts: deleted. A removed staff account still referenced by a kept row (only possible under option i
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
2. Catalogue (observability_builder owns the entries). Resource `{ type: "factory_reset_run", publicId }`;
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
   - every tRPC mutation except an explicit allowlist: `factoryReset.*`, password sign-in, the MFA challenge, step-up,
     and sign-out.
3. Identity (hook, read by identity_builder) refuses to issue a session to any non-administrator while the gate is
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
2. New files-module method `sweepNamespace(name, isReferenced, { signal, limit })` (assurance_builder builds it in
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
| Option `backups` | shown | hidden ("This installation keeps no backups") |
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
  | "OBJECT_OWNER_UNDECLARED" | "RATE_LIMITED" | "FACTORY_RESET_IN_PROGRESS";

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
  evidence: { mailRecipients: number; siemDestinations: number; offBoxEvidence: boolean };
  lastVerifiedBackupAt: string | null; backupRecommendation: string;
  requiredAcknowledgements: ("evidence_exported" | "no_off_box_evidence")[];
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
    mail: { recipients: number; sent: number; failed: number };
    siem: { destinationName: string; status: "delivered" | "failed" | "skipped" }[];
  };
  spool: { destinationName: string; state: "spooled" | "spool_full" | "disabled" | "failing" }[];
  lastReasonCode: ReasonCode | null; plainStatus: string;
  can: { cancel: boolean; start: boolean; continue: boolean; abandon: boolean };
  external: { label: string; count: number | null }[];
  notices: string[]; // for example "Security e-mails are held until mail is configured again."
};
```

| Procedure | Kind | Input | Output | Checks |
| --- | --- | --- | --- | --- |
| `factoryReset.readiness` | query | none | `Readiness` | full admin |
| `factoryReset.current` | query | none | `RunView \| null` | full admin; also moves an overdue `scheduled` run to `expired` |
| `factoryReset.preview` | mutation | `{ options: ResetOptions }` | `PreviewView` | D1.2, preconditions |
| `factoryReset.confirm` | mutation | `{ previewToken: string; confirmationHost: string; acknowledgements: { evidence_exported?: true; no_off_box_evidence?: true } }` | `RunView` | D1.2, step-up after preview, D4.1 |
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
- `siem.spoolNow({ upToSeq, signal? })` and `siem.transmitNow({ eventIds, timeoutMs })` (observability_builder).

Migration: one additive file creating `factory_reset_runs`. No changes to existing tables.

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
23. Client (client_builder): renders server fields only; axe-clean; every `RunState`.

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

## Appendix — table classification (r2 content of the manifest)

REMOVE 123, REMOVE_OWNED 14, ERASE 1, KEEP 36, CONFIG 48, BACKUP 1 (223 tables).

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
| `policy_acceptances` | REMOVE | consent evidence (N6 acknowledgement) |
| `policy_accepted_copies` | REMOVE | stamped copies |
| `policy_declines` | REMOVE | consent evidence |
| `policy_documents` | CONFIG | policy texts |
| `policy_enforcement_actions` | REMOVE | per-customer enforcement |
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
| `users` | REMOVE_OWNED | non-administrator rows deleted (or erased in place, D5.9) |
