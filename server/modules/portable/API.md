# Portable business transfer API

Private administrative transfer; not a system backup. All IDs exposed to callers are public IDs or package digests. Passphrases are processed only in the initiating request. They are not persisted, queued, returned, or logged.

## Service and endpoints

`PortableModule` methods take a resolved `SessionPrincipal` as their first argument. All require a full admin session and the matching portable capability. Operations that mutate state, verify data, create artifacts, or download require fresh MFA step-up. Read-only list/detail returns no customer values, uploaded filenames, encryption data or storage keys.

| Service | tRPC `portable.admin.*` or raw HTTP | Input |
| --- | --- | --- |
| `listExports`, `listImports` | `listExports`, `listImports` | `{ cursor?: string, limit?: number }` |
| `getImport` | `getImport` | `{ importId: string }` |
| `startExport` | `startExport` | `{ selection: { kind: "all" } \| { kind: "customers" \| "orders", ids: string[] }, passphrase: string }` |
| `openExport` | `GET /api/portable/exports/:exportId/download` | private ciphertext; audited delivery attempt and outcome |
| `upload` | `POST /api/portable/imports` | raw `application/octet-stream` streamed into bounded quarantine |
| `verifyAndPlan` | `verifyAndPlan` | `{ importId: string, passphrase: string }` |
| `approve` | `approve` | `{ importId: string, planDigest: string }` |
| `cancel` | `cancel` | `{ importId: string }`; only before approval |
| `accept` | `accept` | `{ importId: string, planDigest: string, independentChecks: true }`; only by a different administrator after reconciliation |

## Guarantees and events

- Export supports all core records, selected customer profiles and their linked orders, or selected orders and their owning profiles. It uses a read-only MySQL repeatable-read snapshot, then checks each active current file against live custody and snapshot SHA-256. Export creates private ciphertext and delegates publication to fenced `portable.export.publish`. Downloads are private, audited, and expire after 24 hours.
- Import verifies under the request passphrase and applies only the approved sealed plan in `portable.import.apply`. Durable queue payloads hold a transfer public ID only. Package limits include 192 MiB ciphertext, 32 MiB for legacy envelopes, 128 MiB per file object, 10,000 records, 1,500 objects, and 16 MiB of collected metadata. Scheduled unattended exports are not supported.
- Import checkpoints: `received`, `quarantined`, `verified`, `planned`, `approved`, `objects-prepared`, `records-committed`, `finalized`, `reconciled`, `accepted`. Uncertain outcomes are retained as `held-unknown`; canceled, refused and failed are distinguishable. Checkpoints and business/audit receipts are durable. The approval is bound to input, target, plan digest, and expiry.
- Default policy is collision refusal, no implicit email matching, no overwrite or privilege/credential onboarding, and read-only order adoption. Dry run checks normalized customer identifiers, target order constraints and current supported status before approval. Existing immutable mapping receipts can link only the same package ID, manifest identity and source record digest. Unsupported optional content is held as inert encrypted evidence. External dependency closures and required non-core modules are refused, except for the narrow phase-policy metadata subset below. Unknown required extensions are refused by the independent reader.
- Audit category `portable_transfer`: `portable.export.requested`, `portable.export.prepared`, `portable.export.published`, `portable.export.download`, `portable.import.transition`, `portable.import.record`, and `portable.export.expired`. Correlate with transfer public ID and known package ID. Audit failures prevent business/state transitions.
- No configuration flags or mail templates. Local export expiry applies only to server-retained export ciphertext. Import and uncertain-object purge is not automated. See [verification and release limitations](./VERIFICATION.md) before operational use.

## Increment 05 coverage

- **Promo fields on orders.** Contract 3.0 `orders` records carry the optional fields `promoDiscount` (money: the part of `discount` due to a promotion code) and `promoLabel` (≤120 characters or null). Older packages without them import as no promotion. An imported order keeps them as a historical fact only. It gets no promotion link or redemption row, and its read-only adoption is unchanged.
- **Excluded by design.** Promotions (codes, batches and redemptions) and cart upsell offers are listed in the manifest exclusions `promotions` and `cart-upsell-offers`.
  - A promotion code is a live, redeemable secret.
  - Usage limits and redemption counts cannot stay consistent across two installations.
  - Both are installation configuration, not customer business records.
  - No code value, keyed hash or offer is written to a package.
  - Carts are not collected, so their applied promo fields (including the encrypted `applied_promo_code_enc`) and upsell cart state are not transferred either.
- **Workflows (D1) do not overlap.** The workflow transfer (`orders.admin.workflows.transfer.*`, ADR 0042) moves workflow definitions, which are configuration, as draft-only JSON packages. This module moves business records for a whole or selected installation and has no workflow collector. Orders carry the source workflow key only as inert `heldUnknown.sourceWorkflow`. The two features share no format, tables, jobs or settings. Move workflows first if the target needs them.
- **Backups.** Backups (`server/modules/backup`) dump every base table, including the new promotion, upsell and order columns. They do not use this format. Restored encrypted columns (including promotion code values) and keyed hashes are valid only with the same field-encryption and blind-index keys, so restoring to an installation with different keys is unsupported. Use this transfer for moves between installations, and recreate promotions on the target.

## Increment 06 coverage

Every table added in increment 06 is either collected under an existing record or listed in the manifest exclusions. None of them adds a record type or changes contract 3.0.

- **`historical-evidence`** now names billing explicitly: invoices, payments, payment receipts (`compliance_payment_receipts`) and receipt refund notes (`compliance_receipt_refund_notes`). Receipts and their documents are issued once at the source and are not re-issued at the target. New payment columns (waived amount, card brand and last four digits) are not exported either.
- **`internal-order-notes`** now also covers order task notes and waivers (`order_task_notes`, `order_task_waivers`).
- **`security-operations`** (new): `security_incidents`, `security_incident_events`, `security_incident_timeline` and `security_correlation_state`.
- **`policy-notices`** (new): policy notice and enforcement preferences, notices, recipients and actions.
- **`report-definitions`** (new): saved report definitions and the report run log (`report_definitions`, `report_runs`).
- **Carts.** Carts are still not collected, so the new cart and upsell columns (`checked_out_waived_minor`, `seed_key`, `rule_type`) are not transferred.
- **New acceptance columns** (signer and typed-name match results) belong to compliance evidence, which this export does not collect.
- **Backups** dump every base table, including all of the above. The increment 05 note about field-encryption and blind-index keys still applies.


## Increment 07 coverage

Every one of the 16 tables added by migration 0007 is listed in a manifest exclusion. None adds a record type or changes contract 3.0. Older packages import unchanged.

- **`ephemeral-access`** (new): `file_archives`, `file_archive_tickets` and `file_playback_grants`. They are short-lived (30 minutes, 60 seconds, minutes) and bound to one session.
- **`phase-workspace`** (new): `order_questions`, `order_question_answers`, `order_admin_tasks`, `order_stage_progress`, `order_stage_runs` and `order_completion_jobs`. The derived order columns `progress_percent`, `completion_percent`, `completion_revision`, `attention`, `attention_since`, `payment_state` and `paid_at` are also not exported. Imported orders take the column defaults (`attention = none`, `payment_state = not_required`) until the target's own workflow updates them.
- **`operational-diagnostics`** (new): `operational_alerts` and `payment_webhook_rejections`.
- **`installation-configuration`** (new): `sso_role_mappings`, `sso_saml_certificates`, `order_status_catalog`, `storage_managed_order_roots` and `storage_managed_file_copies`. Automations, including the new `automations.sort_order`, are not collected; no automation record type exists in contract 3.0.
- **Not collected (unchanged).** These tables already sat outside this export, so their new columns don't travel either: SSO configuration and requests, integration dispatches, deliveries and subscriptions, storage connections, payment webhook events, and the two new `file_access_log` columns.
- **Known limitation.** `order_files.stage_key` is not carried in contract 3.0 (agreed with Files). Imported files land unphased (`Order files`) and must be re-filed to a phase by staff.
- **Backups** dump every base table (all 205 after 0007), including all of the above. The increment 05 key note still applies.

## Increment 08 coverage

Contract 3.0 gains two OPTIONAL fields; the contract version and record types are unchanged. This is the same precedent as `promoDiscount` in increment 05. Older packages without these fields import as before.

- **Name parts (`users.first_name_enc`, `last_name_enc`, `preferred_name_enc`).**
  - Export: a customer with stored parts is exported as `firstName`, `lastName` and `preferredName` (the nickname). A customer without stored parts keeps the earlier shape: `firstName` and `lastName` null, display name in `preferredName`.
  - Import: a record with both a first and a last name is stored with parts; the display name becomes "<First> <Last>". Any other record keeps the legacy display-name rule, and its parts are derived lazily by Identity.
- **Saved billing profile (`customer_billing_profiles`).**
  - Export: carried as `customers.billingProfile`, the same fields as `shared/billingDetails.ts`. The key is omitted when the customer has none.
  - Import: the profile is re-validated with `billingDetailsSchema` during planning; an invalid one is a plan conflict, `PORTABLE_TARGET_POLICY`. It is stored with `billingProfile.saveForUserInTx` (via `portable_import`, audit `billing_profile.saved` without values) in the same transaction as the new pending customer. Reconciliation checks that the profile exists.
- **Order groups (`orders.group_root_order_id`).**
  - Export: carried as `orders.groupRootOrderPublicId`, a reference to `orders` checked by the reader. The key is omitted for a root. Selecting one order exports its whole group, so links always resolve inside the package; a customer or all-records export already includes every order.
  - Planning: the root must be another order in the package, itself a root, with the same customer and currency. Otherwise the plan has a conflict: `PORTABLE_ORDER_GROUP_ROOT_MISSING` or `PORTABLE_ORDER_GROUP_INVALID`.
  - Apply: roots are written before the orders added to them, whatever the package order. Orders then checks the root again (`IMPORT_GROUP_ROOT_INVALID`). Reconciliation checks the target link.
- **New reference format and `orders.reference_stem`.** Imported orders keep their source reference (`orderNumber`); Orders records the stem when the reference has the new shape. The stem itself is not carried.
- **Not transferred.**
  - `carts.add_to_order_public_id`: carts are not collected.
  - `payment_attempts.booking_source`, `last_customer_lookup_at` and `missing_webhook_alerted_at`: payments are under `historical-evidence`, whose reason text now names payment attempts and their booking source.
  - `order_reference_counters`: the target allocates its own counters.
- **Older installations.** A package with no group links and no billing profiles is still readable by an increment 07 installation. A package that has either one is refused there as `RECORD_INVALID`, because same-minor records are strict. An increment 07 importer would also take a nickname as the display name.
- **Account data export and erasure.** These features do not exist in 08 (contract D4 as corrected). Privacy requests are handled by an administrator, and the customer can clear the saved billing profile themselves. The profile row is deleted with its user (`ON DELETE CASCADE`).
- **Backups** dump every base table, including `customer_billing_profiles` and all new columns. The increment 05 key note still applies: the profile's encrypted details are readable only with the same field-encryption key, because the AAD is bound to the user's public id.


## Increment 09 coverage (trash and permanent deletion)

Contract 3.0 gains one OPTIONAL field, `trash`, on `customers` and `orders`: `{ trashedAt, batchId, reason, purgeStartedAt, purgedAt }`. `purgedAt` set means a tombstone. The key is omitted for a live row, so a package with no trash is still readable by increment 07 and 08 installations. Older packages import as before.

- **Export.**
  - Only an all-records export carries trashed rows and tombstones, so a migration keeps the trash. Selected customer or order exports read live rows only, through the owners' gates.
  - A tombstone carries only what a tombstone keeps. A tombstoned customer has the placeholder address `deleted-<public id>@tombstone.invalid`, the name "Deleted account", and no name parts or billing profile. A tombstoned order has its reference, totals, currency, dates and "Deleted order", with no lines, history or files.
  - A row whose permanent deletion has started but not finished is refused: the export fails with `PORTABLE_PURGE_IN_PROGRESS`. Export again after the purge.
  - File bytes of a trashed order travel in an all-records export. The custody read is ungated by internal id, and purge-started or purged orders are refused.
  - `trash_purge_runs` is excluded under the new category `trash-operations`.
- **Planning.**
  - A half-purged record gives a plan conflict, `PORTABLE_PURGE_IN_PROGRESS`.
  - These also give a plan conflict, `PORTABLE_TRASH_STATE_INVALID`: an order of a trashed customer that is live; an order of a tombstoned customer that is not a tombstone; a tombstone with lines, history or files; and a tombstoned customer with a billing profile.
  - A live order added to a trashed or tombstoned root is refused.
  - An address collision check also sees accounts in the trash, which keep their address. Tombstones skip it. Nothing is ever linked or remapped by e-mail.
- **Apply.**
  - Identity creates a trashed account in the trash, or a tombstone with its own placeholder.
  - Orders writes a trashed order in the trash, or a tombstone. An existing target that is purge-started or purged is refused (`IMPORT_ORDER_PURGED`), so import never reactivates a purge.
  - Files adopt bytes onto a trashed imported order only (`allowTrashedOrder`).
  - Reconciliation checks the target trash state, reading customers by id, never by e-mail.
- **Kept financial records** that point at a tombstone still import, attached by bundle ids only.
- **Customer-facing exports.** No customer data export exists in 09. ZIP archives and downloads are gated by Orders and Files, which hide trashed orders.
- **Erasure of this module's copies (trash participant `portable`).** Completed imports keep the sealed source records and the escrowed and prepared copies of imported file bytes. When an imported order or customer is permanently deleted, `purge` does the following for every import of the package that created it:
  - It deletes the staged objects (escrow and prepared) of that entity's file versions, unless another file version in the same import that is not being erased still uses the same bytes. Each deletion is verified: the object must be absent afterwards, or the run fails and is retried.
  - It then replaces the sealed records that belong to the entity with `redacted:v1`: the entity itself and every record under it, but not group additions or message attachments that only point at it.
  - Mappings are kept as id-only receipts. The uploaded package is sealed with a passphrase this installation never stores, so it is reported as kept.
  - If an import of the package is still executing, the run fails with `PORTABLE_IMPORT_IN_PROGRESS` and is retried. A not-yet-approved import whose records were redacted can no longer be applied: the worker refuses it as a custody failure.
  - Imports of other packages that were never mapped to the entity, for example failed ones, are not matched.
- **Backups** dump every base table, so they include `trash_purge_runs` and the new columns. See the backup API for what this means after a permanent deletion.

## Increment 10 coverage

- **Status colours**: Business archives never read, create or change the global status catalogue. Status colour travels only as an optional per-status `color` on a workflow definition, through the separate workflow transfer. Installation configuration transfer does not carry the catalogue. Set shared catalogue colours on the target separately.
- **Phase acknowledgements**: `orders.phaseAcknowledgements` optionally holds one snapshot per acknowledged phase (phase key, `message`/`policy`/`both`, and the accepted time; policy snapshots also carry the source document reference, title, version number and acceptance ID). When a submit reuses a policy acceptance, the snapshot keeps the recorded acceptance time. These are untrusted source facts, not configuration or target references. They are preserved in the sealed import ledger, not displayed. Import does not write `order_stage_progress` or change how the target derives its read-only workspace. Tombstones carry no phase snapshots or phase evidence.
- **Phase policy acceptance**: `policy-acceptances.stageKey` is optional; it identifies the source phase on historical order evidence only. The portal admits phase-scoped acceptance metadata and its referenced policy-version metadata, without policy body, typed names, source addresses or user agents. A selected export does not add a customer's profile just because they accepted as a grantee. If their customer record is outside the export, the order snapshot may still carry the opaque acceptance ID, but no acceptance record is emitted for that actor. Imported phase evidence remains sealed, never creates a live acceptance row and cannot satisfy an order gate or phase. The detail page reports held counts only. Older packages without these fields import as before; a target that predates these fields may reject a package that carries them. Unknown acknowledgement sources and invalid stage keys are refused by the contract verifier with the offending field path.

## Increment 17 coverage (e-mail MFA method, D9 / R14)

Contract 3.0 gains one OPTIONAL field, `mfaMethod`, on `customers`. Older packages without this field import unchanged as `authenticator`, and an archive is never refused because of this field.

- **Export.** Live and trashed customer records carry only the per-user effective MFA method preference (`authenticator`, `email`, or `both`). External accounts export their effective method (`authenticator`). Tombstones omit `mfaMethod`. Codes, issuance rows, counters, session/step-up proof and `mfa_email_capable_since` are never exported and are refused at any depth by the archive exclusion scanner.
- **Import.** `mfaMethod` is honoured only for a customer row that the import creates (non-tombstone), passing it through Identity's typed create port (which stamps `mfa_email_capable_since` in the same transaction when storing `email` or `both`). Existing, linked, tombstoned, staff and administrator rows are never modified. Unknown, null or missing values resolve to `authenticator`.

## Increment 18 coverage

Migration 0016 adds no record type and does not change contract 3.0. Older packages import unchanged.

- **`order_file_customer_removals` is not exported.** Export collectors read only the tables they name (an allow-list), and none reads this table. A file the customer removed is soft-deleted, so it is not an active current version and is not exported either (`file-history`).
- **`storage_managed_order_roots`** stays under the `installation-configuration` exclusion, including the new `layout`, `previous_root_enc` and `layout_switched_at` columns. Earlier folder paths are never exported.
- **`decisionMessage`.** Portable packages carry an order's workflow key, not workflow definitions, so a phase's decision message is not in them; it travels by workflow transfer (format 5).

## Increment 24 coverage (table selection)

Contract 3.0 and package format 3 are unchanged. Migration 0021 appends `records` to `portable_exports.selection`.
The full rules are in `docs/engineering/INCREMENT_24_CONTRACT.md` (part A).

- **Pickers.** `portable.admin.selection.customers` and `.orders` are cursor-paged reads (limit 1..50). They need
  `portable.export` plus `customers.read_all` / `orders.read_all`, with no step-up. Each call durably writes
  `portable.selection.searched` (`target`, `query_kind`, `filter_keys`; count `results`), never the text. If the
  event cannot be written, the read fails.
- **Preview.** `portable.admin.selection.preview` (`expensive`) has two forms. With `countOnly` it returns the
  per-kind `{count, capped, token}`, stopping at 501. With a records selection it returns the server-computed
  totals and any `exceeded` limits, read in one repeatable-read snapshot.
- **Export.** `startExport` accepts `{kind: "records", customers?, orders?}`. Each part is either `ids` (1..500) or
  `{filter, expectedCount, token}`. The token is an HMAC (blind-index key, domain `portable.selection.token.v1`)
  over the actor, the kind, the filter and the matched ids. The export re-runs the match in its snapshot, and a
  different count or token refuses with `PORTABLE_SELECTION_CHANGED`. Customers bring their live orders, orders
  bring their whole group, and a mixed selection is a union. The limits are checked before the ledger row is
  written: `PORTABLE_SELECTION_TOO_LARGE` with `{limit, max}`, audited as `portable.export.refused`.
- **Errors.** `PORTABLE_SELECTION_NOT_FOUND` never names the id. `PORTABLE_SELECTION_TOO_BROAD` is returned when a
  customer name scan would read more than 20,000 rows. `INVALID_CURSOR` is returned for a cursor the server did
  not issue.
