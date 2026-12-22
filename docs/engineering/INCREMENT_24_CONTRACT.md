# Increment 24 contract — portable transfer selection, workflow export and configuration export

Status: revision 1, DESIGN ONLY. No product code until the lead rules on this contract.

Branch `feat/increment-24-portable-selection-config`, cut from `main` `565be7d2` (increments 22 and 23 merged).
Server and contract: identity_builder. SIEM catalogue names: coordinated with observability_builder, who owns
`server/modules/siem/catalogue.ts`. Client: to be assigned by the lead.

Owner's need, summarised:
1. On the portable data transfer screen, an administrator has to type public IDs by hand. The owner wants to
   pick one or several customers and one or several orders from tables.
2. The owner sees no way to export the platform configuration or the order workflows.

Examples in this file are synthetic only (for example Zeus Greene, `RPCUS-ZEUGREE-A1B2C3D4`, `example.test`).

## Facts on `main` (read first)

### F1 — Portable business transfer today

| Topic | What the code does | Where |
| --- | --- | --- |
| Screens | `/admin/portable` (list), `/admin/portable/export/new`, `/admin/portable/import/:importId`. Scope radio: all records, customers or orders. For customers or orders, a free-text field takes public IDs separated by commas or new lines. The client checks for 1–100 distinct ULIDs. | `client/src/features/portable/pages/{Transfers,NewExport,ImportDetails}.tsx` (NewExport.tsx:25–33, 84–85) |
| Procedures | `portable.admin.{listExports,listImports,getImport,startExport,verifyAndPlan,approve,cancel,accept}`. Raw HTTP: `GET /api/portable/exports/:exportId/download` and `POST /api/portable/imports` (octet-stream upload). | `server/modules/portable/router.ts`, `server/modules/portable/http.ts`, `server/modules/portable/API.md` |
| Export input | `{ selection: {kind:"all"} \| {kind:"customers"\|"orders", ids: ULID[1..100]}, passphrase: 16..512 }`. One kind per export: customers and orders cannot be mixed. | `router.ts` `exportSelection`; `exportService.ts:143–153` |
| Server checks per id | Customers: `identity.getUserByPublicId` in the export transaction, refused unless role `customer` (`PORTABLE_SELECTION_NOT_FOUND`). Orders: `orders.assertCanReadOrder(principal, id)`. Each order travels with its whole order group. | `collectors/index.ts:72–86, 162` |
| Limits | 192 MiB ciphertext, 128 MiB per object, 384 MiB uncompressed, 10,000 records per type, 1,500 objects, 256 KiB per record line, 32 MiB legacy envelope. Export TTL 24 h, review TTL 1 h. | `transferPolicy.ts:6–30` |
| Permissions | Role `admin` plus capability `portable.export` / `portable.import` (admins hold every capability; staff hold neither). A full session is required. | `transferPolicy.ts:32–55`; `shared/capabilities.ts:169–172` |
| Step-up | Fresh step-up within 10 min (`TRANSFER_STEP_UP_MS`) on every mutating operation. Re-checked from persisted state in the transaction (`assertCurrentTransferActor`). | `transferPolicy.ts:11, 39–44, 64–70` |
| Rate limit | `rateLimit: "expensive"` on export and import mutations. | `router.ts:9–10`; `server/http/app.ts:84` |
| Maintenance | `startExport` refuses with `MAINTENANCE` / `PORTABLE_MAINTENANCE` while jobs are draining. | `transferPolicy.ts:57–61` |
| Audit | Category `portable_transfer`: `portable.export.{requested,prepared,published,download,expired}`, `portable.import.{transition,record}`. Denials: `security` / `portable.authorization.denied` with a reason code. Correlation id = transfer public id. `safeCounts` carry counts only. | `transferPolicy.ts:45–49`; `exportService.ts:164–188`; `API.md` |
| Bundle format | `readypackets.portable-package` formatVersion 3, contract 3.0, envelope v1 (AES-256-GCM chunks, scrypt + HKDF keys, header HMAC). The manifest carries `selection: {mode:"fixed"\|"dynamic-all", count}`. | `portable/docs/CONTRACT.md`; `portable/src/contract/manifest.ts:61`; `collectors/index.ts:335` |
| Golden fixture and CI | CI job "portable golden fixture + schemas" regenerates `portable/fixtures/golden-v3.rpkg` and `portable/schemas/v3/**`, fails on drift, then verifies the fixture with `portable/cli/verify.ts`. Tests: `portable/tests/{golden,roundtrip,tamper,legacy,archive-exclusions,cli-policy}.test.ts`. | `.github/workflows/ci.yml:136–163` |
| Stored state | `portable_exports.selection` is `ENUM('all','customers','orders')`. | `server/modules/portable/schema.ts:45` |

There is no table picker. The only selection inputs are the free-text field above. Customer search exists
elsewhere: `identity.admin.customers.list` takes `{query ≤120, status, cursor, limit ≤100}` and needs
`customers.read_all`. It searches by exact e-mail (blind index), customer reference prefix, or name prefix
(blind-index prefix plus an in-memory filter, so a page can come back shorter than `limit`). It returns no
total. Every call writes `admin.customer.searched` with a result count (`identity/router.ts:33–40, 357–361`;
`identity/admin.ts:127–188, 532–544`). Order lists exist as `orders.admin.list`, which filters by status, lock
state, customer, from/to date, reference prefix and attention. It needs `orders.read_all`, uses a cursor with a
limit of 100 or less, and returns no total (`orders/router.ts:360–375`).

### F2 — Order workflow export and import already exist

- ADR `docs/adr/0042-workflow-transfer.md`, server `server/modules/orders/workflowTransfer{,Service}.ts`, and
  client `client/src/features/orders/pages/workflows/{useWorkflowTransfer.tsx,WorkflowImportDialog.tsx}` on
  the Workflows page (`/admin/workflows`).
- Procedures: `orders.admin.workflows.transfer.{status,setEnabled,export,preview,applyImport}`.
- Export: one, a selection (`workflowKeys` 1..50), or all (`orders/router.ts:111–114`), with capability
  `workflows.export`. It contains only the current PUBLISHED version with its layout, or the latest draft
  (flagged `unpublished`) for a workflow that has never been published. **Version history is not exported.**
- Export has **no step-up**: `workflows.export` is not in `STEP_UP_CAPABILITIES`. `workflows.import` is in that
  set, and `applyImport` requires fresh step-up.
- Format `readypackets.workflows`: a single JSON document with a SHA-256 digest of canonical JSON. That detects
  damage only; it is not a signature (ADR 0042). Writer versions run 1..5 (`TRANSFER_FORMAT_VERSION_*`, 2 =
  base, 3 = stages, 4 = colours/policy refs, 5 = decision message), and readers accept 1–5
  (`workflowTransfer.ts:37–59, 169, 289`). Caps: 2 MiB and 50 workflows (`workflowTransfer.ts:95–96`).
- Import is a stateless preview, then `applyImport`. `applyImport` takes an idempotency key, per-key decisions
  (`create` with a unique key, `draft` of the existing workflow, or `skip`) and policy mappings. **Imports are
  always drafts.** Nothing is published, no default changes and no order is touched. An existing pending draft
  blocks a second one.
- Body-size exception: the normal JSON body cap is 256 KiB (`server/http/app.ts:66`). Only `preview` and
  `applyImport` (and, since increment 21, `compliance.policies.admin.bulk{Preview,Create}`) may send up to
  4 MiB + 256 KiB. That expanded body is buffered only for a full session whose role holds the capability
  (`app.ts:67–78`). **Export needs no exception**, because its input is small and the package comes back in the
  response.
- Switch: `orders.workflow_transfer.enabled`, on by default since increment 06.
- Audit (category `admin`): `workflow.exported`, `workflow.import_previewed`, `workflow.imported`,
  `workflow.transfer_setting_changed`. All four are in the SIEM catalogue (`siem/catalogue.ts:565–610`).
- Maintenance: I found no draining check in `workflowTransferService.ts`.
- The portable business transfer deliberately carries no workflows (`portable/API.md`, "Increment 05 coverage").

### F3 — Platform configuration export and import already exist

- Server: `server/modules/platform/configTransfer.ts`. Procedures:
  `platform.admin.config.{export,importPreview,importApply}` with capability `platform.settings.manage`, which
  is in `STEP_UP_CAPABILITIES`, and `rateLimit: "expensive"` (`platform/router.ts:46, 128–147`). Client:
  `/admin/settings/transfer` "Export and import" (`client/src/features/platform/pages/ConfigTransferPage.tsx`).
- Format `readypackets.platform-config` v1 is plain JSON of at most 512 KiB. It carries
  `source {installationId, releaseRef}` and `settings[]`. There is an optional `secrets` block (AES-256-GCM
  under scrypt N=2^15) that is written only if `includeSecrets` is set and a passphrase is given.
- Integrity is HMAC-SHA-256 under a scrypt subkey when a passphrase is given, and a plain SHA-256 checksum
  otherwise. **Non-secret values are never encrypted.** The server does not keep the document: it is returned in
  the response.
- Scope: every registry setting with `exportable: true` and no `ownerWriteOnly`. There is **no category
  selection**.
- Import has two phases. Preview returns `changes[{key, kind, change: add|modify|unchanged|clear}]` with **no
  old -> new values**, plus `rejected[{key, reason}]` and a digest bound to the document and the current setting
  versions. Apply checks that digest under row locks and re-runs `settingWriteGuard(..., "all")`: every affected
  `writeCapability` with its own step-up rule.
- Audit (category `admin`): `platform.config.exported`, `platform.config.import.previewed`,
  `platform.config.import.refused`, `platform.config.imported`. **I found none of them in the SIEM catalogue.**
- Not covered by the registry, so never in this document: SSO configuration (`sso_configuration`), SIEM
  destinations, storage connections (the SharePoint/M365 credentials live in `storage_connections`), SharePoint
  sync config, the status catalogue, mail templates, products, policies, automations, intake definitions, API
  keys and webhook subscriptions.

Settings categories (registry `SETTING_GROUPS`; 129 declarations, listed by importing every file that
registers settings). E = exportable today. S = secret. B = environment-bound, which is my classification.
L = could lock administrators out.

| Group | Exportable today | Not exportable today |
| --- | --- | --- |
| general | `platform.business_time_zone`, `promotions.policy`, `referrals.program` | — |
| presentation | 5 `platform.presentation.*` | — |
| security | `security.correlation` | 6 `http.rate_limit.*`, `protection.signin_bans` (L) |
| identity | `identity.registration.enabled`, `identity.session.idle_minutes` (L), `identity.session.absolute_hours` (L) | `identity.mfa.customer_methods`, `.customer_self_change`, `.default_method.customer` (owner-write-only) |
| mail | `integrations.smtp.config` (B: host, sender, username), `integrations.graph.config` (B: tenant/client ids), `jobs.mail.branding`, flags `feature.integrations.{smtp,graph}` | S `integrations.smtp.password`, S `integrations.graph.client_secret`; `jobs.mail.{audit_copy,capture,retain_content,retention_days,routing,sender}` |
| integrations | `integrations.production.config`, `.workflow_auto_queue`, `integrations.stripe.config`, `integrations.webhooks.config`, 3 flags | S `integrations.production.{auth_value,signing_secret,signing_prev_secret,p101_url..p401_url}`, S `integrations.stripe.{secret_key,webhook_secret}` |
| compliance | 7 `compliance.invoices.*`, `compliance.policies.default_enforcement_warning`, `compliance.signature_name_check`, `payments.receipts`, `payments.small_totals` | S `payments.square.{access_token,webhook_signature_key}`, S `payments.stripe.{secret_key,webhook_secret,webhook_secret_secondary}`; `payments.config`, `payments.diagnostics` |
| observability | 6 `siem.delivery.*` | S `siem.tls.default_{ca_bundle,client_cert,client_key}` |
| backup | `backup.offsite.policy`, `backup.recovery.sandbox_root` (B: host path), `backup.retention.*`, 3 flags | S `backup.encryption.key` |
| files | `files.audio_conversion`, `files.document_editing`, `files.type_rules` | — |
| orders | 11 `orders.*` / `cart.abandoned_ttl_hours` | `cart.upsell_seeded_keys` |
| engagement | `automations.config`, 4 `engagement.*`, `knowledge.config` | — |
| privacy | `privacy.consent.*`, `privacy.cookie_inventory`, flag `feature.privacy.consent` | `trash.auto_purge.enabled`, `trash.retention.{customer,order}_days` (owner-write-only) |
| analytics | `integrations.analytics.{clarity_project_id,posthog_host,posthog_project_key}`, `posthog_allowed_origins` (B), 2 flags | — |
| features | 6 `feature.*` flags, `community.config` | — |

Every `kind: "secret"` setting is declared `exportable: false`, so today's `includeSecrets` option always
produces an empty secrets list. Secrets outside the registry are stored as table columns and are never in this
document: SSO `client_secret_enc`, SIEM destination `ca_enc`/`client_cert_enc`/`client_key_enc`/`auth_secret_enc`,
storage `credentials_enc`, webhook `signing_secret_enc`/`previous_secret_enc`, and public API signing secrets.
Key material (`RP_DATA_KEYRING`, `RP_INDEX_KEY`, `RP_PSEUDONYM_KEY`, `RP_TOKEN_HASH_KEY`, `RP_AUDIT_CHAIN_KEY`)
and environment identity (`RP_CANONICAL_ORIGIN`, `RP_ALIAS_HOSTS`, `RP_MARKETING_ORIGIN`, `RP_INSTALLATION_ID`,
`RP_RELEASE_REF`, `DATABASE_URL`, `RP_STORAGE_DIR`) come from the environment (`server/config/env.ts`) and are
never settings.

## Where the code contradicts the brief

| # | Brief | Code today | Proposal |
| --- | --- | --- | --- |
| K1 | "No way to export workflows" | Export exists on the Workflows page (F2). | Make it findable from the transfer screen (E) and close the gaps in B. No new format for the common case. |
| K2 | "No way to export configuration" | Export exists at `/admin/settings/transfer` (F3). | Make it findable (E), and add categories, old -> new preview, environment-bound handling and the lockout guard (C). |
| K3 | "Secrets never written" | v1 offers `includeSecrets` with an encrypted block. It is empty today only because no secret is exportable. | Config format v2 has no secrets block at all. The v2 reader refuses a v1 document whose secrets block is non-null. |
| K4 | "Workflows with their versions" | Only the current published version (or the latest draft) is exported. | Q2: keep this as it is (default), or add read-only version history in workflow format 6. |
| K5 | "Fresh step-up for export" | Portable and config exports: yes. Workflow export: no. | Add `workflows.export` to the step-up check of the workflow export call only (B4). |
| K6 | "Mix customers and orders" | One kind per export; the enum allows `all`, `customers` and `orders`. | A new selection kind `records` with both lists; additive enum value (F). |

## A — Selection

A1. Two new read procedures, both under `portable.admin.selection.*`. They require `portable.export` and a full
admin session, without step-up because they are reads, under rate limit `api`:
- `customers({ query?, status?, cursor?, limit ≤50 })` → `{ items: [{ customerId, customerRef, displayName, status,
  orderCount }], nextCursor }`. It uses the same search rules as `identity.admin.customers.list` through an Identity
  port, not a new search, so e-mail is matched exactly and never by prefix. It writes `portable.selection.searched`
  with `{ results }` and never the query text.
- `orders({ customerId?, status?, from?, to?, referencePrefix?, cursor?, limit ≤50 })` →
  `{ items: [{ orderId, orderNumber, customerId, customerRef, status, statusLabel, createdAt, groupRootOrderId? }],
  nextCursor }`. It uses Orders' admin list rules and writes `portable.selection.searched`.

A2. "Select all matching this filter": `portable.admin.selection.count({ target: "customers"|"orders", filter })`
returns `{ count, capped: boolean }` after a bounded server-side scan (it stops at cap + 1). The client shows "Select
all N matching", or "More than N match; narrow the filter" when `capped` is true. The client never builds the id
list for this case.

A3. `startExport.selection` gains two kinds:
- `{ kind: "records", customerIds: ULID[0..500], orderIds: ULID[0..500] }` (at least one id in total). The server
  re-checks every id in the export snapshot, as today. A missing id or an id the caller cannot read refuses the
  whole export with `PORTABLE_SELECTION_NOT_FOUND`, which reports the count only and never says which id. Orders
  still bring their whole group.
- `{ kind: "filter", target: "customers"|"orders", filter, expectedCount }`. The server re-runs the filter inside
  the export's repeatable-read snapshot. If the result differs from `expectedCount` it refuses with
  `PORTABLE_SELECTION_CHANGED` ("The matching records changed. Count again.").
- The existing `customers` and `orders` kinds keep working unchanged, so manual entry stays as a secondary path:
  "Enter public IDs instead".

A4. Cap: 500 roots per export (Q1), applied after de-duplication. The existing package limits (10,000 records, 1,500
objects, 192 MiB) still apply and stay authoritative. An over-limit export fails as today.

A5. The manifest keeps `selection: {mode: "fixed", count}`, with the count of roots. **There is no contract or
package format change** for A.

## B — Order workflow export and import

B1. Keep the format `readypackets.workflows`, the caps (2 MiB, 50 workflows), the drafts-only import, the
create / draft / skip conflict choices and the explicit policy mapping. They already meet "dry-run preview, schema
validation, conflict handling, nothing activated silently".

B2. Export of "one, several or all" already exists. The transfer screen gets a "Workflows" tab (E3) that calls the
same procedures. It adds no new server path.

B3. Versions (Q2):
- Default: no change. The current published version only.
- Option H1: workflow format 6 adds `history: [{ version, publishedAt, definitionDigest }]` as informational
  provenance only. It is never imported as versions, so imports are still a single draft. The reader still
  accepts 1–5.

B4. Controls added on the existing paths:
- `export` requires fresh step-up. It uses the same rule as `applyImport`, re-checked in the transaction.
- `export`, `preview` and `applyImport` refuse with `MAINTENANCE` while jobs are draining.
- `export` gets `rateLimit: "expensive"`.
- No change to the 4 MiB + 256 KiB body exception: it still covers only `preview` and `applyImport`.

## C — Platform configuration export and import

C1. Format `readypackets.platform-config` **v2**:
- `{ format, formatVersion: 2, exportedAt, source: { releaseRef }, categories: SettingGroup[], settings: [{key,
  value}], skipped: [{ key, reason: "SECRET"|"ENVIRONMENT"|"OWNER_MANAGED"|"NOT_EXPORTABLE" }],
  reenter: [{ key, label }] }`.
- **No `secrets` block and no installation id.**
- `skipped` and `reenter` list keys and labels only, never values. They tell the destination administrator what
  to set by hand.
- Whole-document protection: a mandatory passphrase of at least 16 characters. The canonical body is encrypted
  with AES-256-GCM under a scrypt key (N=2^15, r=8, p=1, as v1), with the header (`format`, `formatVersion`,
  `exportedAt`, KDF salt) as AAD. That gives confidentiality and integrity in one step. A wrong passphrase and a
  modified file look the same: `INTEGRITY_MISMATCH`.
- The server stores nothing. The file is returned in the response and lives wherever the administrator saves it,
  encrypted. Alternative Q3: plain JSON with a mandatory HMAC, which is readable but not confidential.

C2. Export input: `{ categories: SettingGroup[] (≥1), passphrase }`. Only settings that are `exportable` and not
`ownerWriteOnly` are included, and only those in the selected groups. A new registry attribute
`environmentBound: true` marks the B values in F3. Those values are moved to `skipped` with reason
`ENVIRONMENT`. The candidate list is `integrations.analytics.posthog_allowed_origins` and
`backup.recovery.sandbox_root`; Q4 covers `integrations.smtp.config`, `integrations.graph.config` and
`backup.offsite.policy`.

C3. Import preview `importPreview({ document, passphrase })`:
- It returns `changes: [{ key, group, label, change, from, to }]`. `from` and `to` are the server-rendered value
  summaries of non-secret settings for administrators. Each is cut to 2 KiB, with a `truncated` flag.
- It also returns `rejected[]`, `skipped[]`, `reenter[]`, `accessCritical: [keys]`, counts, and a digest bound to
  the document and the current versions.
- Every value is validated with the same registry schema and the same cross-record validator as the settings
  screens (`settingsStore` write path, dry-run mode). An invalid value is listed and blocks apply.
- The reader accepts v1, but **refuses a v1 document with a non-null `secrets` block** (`CONFIG_SECRETS_REFUSED`).
  v1 is accepted only with `integrity.alg = hmac-sha256`, so a checksum-only document is refused (Q5).

C4. Lockout guard:
- A new registry attribute `accessCritical: true` marks settings whose change could lock administrators out.
- Today these are `identity.session.idle_minutes` and `identity.session.absolute_hours`. Rate limits, sign-in bans
  and MFA settings are not importable at all, and SSO enforcement is not a registry setting.
- Apply takes `confirmAccessCritical: string[]`, which must equal the preview's `accessCritical` list exactly.
  The screen asks for it in a separate confirmation step that names each setting and shows its old -> new value.
- Without that confirmation the apply refuses with `CONFIG_ACCESS_CRITICAL_UNCONFIRMED` and changes nothing.
  The whole import is atomic, as today.

C5. Apply `importApply({ document, passphrase, expectedPreviewDigest, confirmAccessCritical })` keeps the v1
guarantees: the digest check under row locks, `settingWriteGuard(..., "all")` with each `writeCapability` and its
step-up, and all-or-nothing.

## D — Controls

D1. Permissions:
- Portable export and import need `portable.export` / `portable.import`.
- Workflow transfer needs `workflows.export` / `workflows.import`.
- Config transfer needs `platform.settings.manage` plus each affected `writeCapability`.
- All of them need the admin role and a full session.
- Fresh step-up is required for every export and import mutation, re-checked from persisted state in the
  transaction. Selection reads (A1, A2) need no step-up.

D2. Audit:
- Every event has the request id (audit envelope `request_id`) and the correlation id: the transfer public id, or
  the request id for stateless calls.
- Events carry counts and categories, never values, query text, ids lists, passphrases or file names.

| Event | Category | Outcome | Counts / attributes |
| --- | --- | --- | --- |
| `portable.selection.searched` (new) | `portable_transfer` | completed | `results`; `target` |
| `portable.selection.counted` (new) | `portable_transfer` | completed | `count`, `capped`; `target` |
| `portable.export.requested` (extended) | `portable_transfer` | attempted | `customers`, `orders`; `selection_kind` |
| `portable.export.refused` (new) | `portable_transfer` | denied | `reason_code` (`PORTABLE_SELECTION_NOT_FOUND`, `PORTABLE_SELECTION_CHANGED`, `PORTABLE_SELECTION_LIMIT`) |
| `portable.authorization.denied` (existing) | `security` | denied | `reason_code` |
| `workflow.exported` (existing) | `admin` | completed | unchanged |
| `platform.config.exported` (extended) | `admin` | completed | `settings`, `skipped`, `reenter`; `categories` |
| `platform.config.import.previewed` (extended) | `admin` | completed | `add`, `modify`, `unchanged`, `rejected`, `access_critical`; `categories`, `format_version` |
| `platform.config.imported` (extended) | `admin` | completed | same counts; `access_critical_confirmed: true\|false` |
| `platform.config.import.refused` (existing) | `admin` | denied | `reason_code` |

D3. The SIEM catalogue gets new entries for every event above that is not catalogued yet: the portable events and
the `platform.config.*` events. observability_builder chooses the names and severities. I propose INFO for
selection and export events, and WARN for refused/denied events and for `platform.config.imported` with
`access_critical_confirmed: true`.

D4. Rate limits:
- Selection reads: `api`.
- Count: `expensive`.
- Exports and imports: `expensive`, as today. The single-slot scrypt queue (`KDF_CONCURRENCY = 1`,
  `KDF_MAX_QUEUE = 4`) stays.

D5. Size caps:
- Portable: unchanged.
- Workflow: unchanged.
- Config v2: 512 KiB, the same as v1, using the normal 256 KiB JSON body cap plus the existing `documentText` max.
  Q6: whether a config document can exceed 256 KiB after base64.

D6. Maintenance: all export and import mutations refuse while jobs are draining. Selection reads stay available.

## E — Screens

E1. The transfer screen becomes three tabs: "Business records" (existing), "Workflows" and "Configuration". Each tab
reuses its existing server procedures. The Configuration tab replaces the separate `/admin/settings/transfer`
page, and the old path redirects to it.

E2. Business-records selection:
- A customer table with search and pagination, and an order table filtered by customer, status and date range.
  Each row has a checkbox, and "select all on this page" is offered.
- A "Select all N matching" button uses A2.
- A sticky selection summary shows "3 customers, 12 orders", with "Clear" and "Review".
- Below it is the secondary link "Enter public IDs instead".

E3. Workflows tab: a table of workflows with multi-select, then "Export selected" / "Export all", plus the
existing import dialog.

E4. Configuration tab:
- Category checkboxes, the passphrase field and export.
- Import shows a preview table with setting, category, old value, new value and status.
- The "must be re-entered" and "skipped" lists come next, then the separate access-critical confirmation.

E5. Accessibility and layout:
- Works down to 320 px: tables become stacked cards with the checkbox first.
- Fully keyboard operable: checkboxes are native, and "select all" is a button with a counted label.
- Selection changes are announced through a polite live region, and every control has a label.
- Error summaries take focus.
- The client shows only server-provided fields and never derives ids from text it rendered.

## F — Migration, versions, tests, out of scope

F1. Migration: one additive migration (`0021_increment_24.sql`) adds the enum value `records` to
`portable_exports.selection`. Filter exports are stored as `records` too. No other schema change. If the lead rules
out mixed exports (Q7), there is no migration.

F2. Versions:
- Portable package format 3 / contract 3.0: unchanged, so no golden fixture or schema regeneration. CI's drift
  check proves this.
- Workflow format: unchanged by default, or 6 under H1.
- Config format: v2 is new.

F3. Tests to add:
- Selection: permission and step-up matrix, and existence and readability per id with no leaking of which id.
- Filter export: the count must match, and a changed count is refused.
- Cap and de-duplication.
- Order group expansion with mixed selection.
- Audit counts without values.
- Workflow export: step-up and maintenance refusal.
- Config v2: round trip per category; no secret key or value anywhere in the bytes (scanner over every registry
  secret's value and key); environment-bound values skipped; a v1 document with secrets refused; a v1
  checksum-only document refused; old -> new preview; validator parity with the settings write path; the
  access-critical confirmation is required and must match exactly; a tampered or wrong passphrase gives
  `INTEGRITY_MISMATCH`.
- Client: keyboard and screen-reader labels, 320 px layout, and no client-built id lists.

F4. Out of scope:
- Moving SSO configuration, SIEM destinations, storage connections, SharePoint sync, mail templates, the status
  catalogue, products, policies, automations, intake definitions, API keys and webhook subscriptions.
- Any secret transfer.
- Workflow version history import.
- Scheduled or unattended exports.
- Changes to the portable package format or the backup feature.

## Open questions for the lead

1. Q1: per-export root cap. Should it be 500, or stay at 100?
2. Q2: workflow version history. Keep the default (current version only), or add H1 (informational history,
   format 6)?
3. Q3: config v2 protection. Encrypt the whole document with a mandatory passphrase (proposed), or use plain JSON
   with a mandatory HMAC?
4. Q4: which values are environment-bound? Do `integrations.smtp.config`, `integrations.graph.config` and
   `backup.offsite.policy` count, in addition to `posthog_allowed_origins` and `backup.recovery.sandbox_root`?
5. Q5: should the v2 reader refuse v1 checksum-only documents (proposed), or accept them with a warning?
6. Q6: is a 512 KiB document allowed through the 256 KiB body cap? A large `platform.presentation.slides` or
   `files.type_rules` could exceed it. Either add the config import procedures to the expanded-body list, or cap
   v2 at 192 KiB.
7. Q7: should customers and orders be mixed in one export (needs the additive enum migration), or should it stay
   one kind per export (no migration)?
8. Q8: should the out-of-scope configuration (SSO, SIEM destinations, storage connections, mail templates, status
   catalogue, products, policies, automations, intake) become a later increment?
