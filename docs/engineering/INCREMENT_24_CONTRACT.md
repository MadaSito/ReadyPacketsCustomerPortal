# Increment 24 contract — portable transfer selection, workflow export and configuration export

Status: revision 2. It writes in the lead's rulings on r1 (Q1–Q8 and the additional rulings) and freezes the API
(section "Frozen API"). The server is in build on this branch.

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

## Lead rulings on r1 (as written into r2)

| # | Ruling |
| --- | --- |
| K1/K2 | Accepted. Both exports exist; the gap is discoverability. The transfer screen gets three tabs (E). |
| Q1 | At most 500 ids per kind (customers, orders). The package limits (records, objects, bytes) still decide. A selection known to exceed them is refused before any work starts, with a plain message naming the limit. |
| Q2 | No workflow version history in this increment. The workflow format is unchanged. |
| Q3 | Configuration v2 is encrypted as a whole under a mandatory passphrase of 16..512 characters, the portable package rule. There is no plaintext mode. |
| Q4 | Three classes: (i) always skipped, with a reason; (ii) the category "Connections (server-specific)", exportable but unticked by default at export and again at import; (iii) everything else under its registry group. Secrets stay non-exportable and are named by label in `reenter`. |
| Q5 | Import accepts v2, and v1 only when it carries the passphrase HMAC and no secrets block. A checksum-only v1 or any v1 with a secrets block is refused, and the message says to upgrade the source and export again. |
| Q6 | No new body exception. v2 is capped so the encrypted, encoded document fits the standard 256 KiB JSON body. A test fills every exportable setting with maximum-plausible values and proves the export fits; if it cannot fit, stop and report. |
| Q7 | Customers and orders may be mixed in one export. Additive migration 0021 adds the enum value and nothing else. The screen and this contract say what a customer and an order bring. The confirm step shows server-computed totals before the passphrase is asked. |
| Q8 | Later increment. The Configuration tab lists, in plain words, what the file does NOT carry. |
| R1 | Workflow export gains fresh step-up, the maintenance refusal and the `expensive` rate limit. No automated caller or test may rely on export without step-up (checked in build). |
| R2 | Picker reads return only the fields the table shows, exposed exactly as the existing customer list does: full e-mail to administrators, no wider. They are cursor-paged and audited with counts and filter shape only, never the search text. "Select all matching" sends the filter, not ids, and the server re-runs it in the export snapshot (`PORTABLE_SELECTION_CHANGED`). |
| R3 | The access-critical confirmation is separate and exact. Import apply stays atomic. |
| R4 | The portable and configuration audit events go into the SIEM catalogue in this increment. observability_builder owns `catalogue.ts` and commits the entries on this branch. |

## A — Selection

A1. Picker reads (`portable.admin.selection.customers`, `.orders`):
- They need an admin role, a full session and `portable.export`, but no step-up, because they are reads.
- They reuse the Identity customer search and the Orders admin list, through ports, with the same matching rules:
  - Customers are matched by exact e-mail, by customer ID prefix (including an exact retired ID) or by name prefix.
  - Orders are filtered by customer, status, created-from/to and reference prefix.
  - Only live records are listed. Trashed records travel only in an all-records export, as today.
- Each call writes `portable.selection.searched`. It records `query_kind` and `filter_keys` only, and never the
  text.

A2. What travels:
- A selected **customer** brings their customer profile (with its billing profile and MFA method preference) and
  every live order they own. Each of those orders brings its whole order group and the records under it: items,
  status history, shares, files and current file versions, messages, tickets, policy acceptances, intake
  submissions, invoices, payments and refunds (`portable/docs/RECORDS.md`).
- A selected **order** brings its whole order group (the first order of the project and every order added to it),
  the records under those orders, and the profile of the owning customer.
- The confirm step and `selection.preview` show these totals, computed by the server.

A3. "Select all matching" sends `{ filter, expectedCount }`. `selection.preview` returns the count. `startExport`
re-runs the filter in its repeatable-read snapshot and refuses with `PORTABLE_SELECTION_CHANGED` if the count
differs. The client never builds an id list from a filter.

A4. Limits:
- At most 500 roots per kind, after de-duplication. That covers ids plus filter matches.
- A filter that matches more than 500 can be previewed, with `capped: true`, but cannot be exported:
  `PORTABLE_SELECTION_TOO_LARGE`, limit `roots_customers` or `roots_orders`.
- Pre-flight checks, applied both in `selection.preview` and again at the start of `startExport`, before any
  ciphertext is written:
  - customers and orders each at most 10,000 (records per type);
  - current file versions at most 1,500 (objects);
  - any single file at most 128 MiB (object bytes);
  - the sum of file bytes at most 192 MiB (total bytes).
- A breach refuses with `PORTABLE_SELECTION_TOO_LARGE` and `details: { limit, max }`. The message names the
  limit: "This selection has more than 1,500 files. Select fewer records."
- The collectors' own limit checks stay authoritative for anything that only shows up while writing.

A5. Manual entry stays available as "Enter public IDs instead", using the existing `customers` / `orders` kinds
(1..100 ids, unchanged). The manifest keeps `selection: {mode: "fixed", count}`, where count = roots. The package
format and contract 3.0 are unchanged.

## B — Order workflow export and import

B1. Unchanged: the format `readypackets.workflows` (writer versions 1–5), the caps (2 MiB, 50), the drafts-only
import, the create / draft / skip choices and the explicit policy mapping.

B2. Added on `orders.admin.workflows.transfer.export`:
- Fresh step-up, re-checked from persisted state in the transaction (`STEP_UP_REQUIRED`).
- A refusal while jobs drain (`MAINTENANCE` / `WORKFLOW_TRANSFER_MAINTENANCE`).
- `rateLimit: "expensive"`.
- `preview` and `applyImport` also refuse while jobs drain.
- The 4 MiB + 256 KiB body exception is unchanged and still covers only `preview` and `applyImport`.

B3. The Workflows tab on the transfer screen calls these same procedures.

## C — Platform configuration export and import

C1. Categories:
- Every registry group that has at least one transferable setting, plus `connections`.
- A setting declared with `transfer: "connection"` belongs to `connections` whatever its group:
  `integrations.smtp.config`, `integrations.graph.config` and `backup.offsite.policy`.
- `connections` is `defaultSelected: false` at export and at import. Every other category is `defaultSelected:
  true`.

C2. Always skipped:
- Settings declared `transfer: "environment"`: `backup.recovery.sandbox_root` and
  `integrations.analytics.posthog_allowed_origins`. They are listed in `skipped` with reason `ENVIRONMENT`.
- Owner-managed settings: reason `OWNER_MANAGED`.
- Other non-exportable settings: reason `NOT_EXPORTABLE`.
- Secrets: listed in `reenter` by label, never by value, with reason `SECRET` in `skipped`.
- The document never holds an installation id, origin or host path. A registry test asserts that every setting
  whose schema or description mentions an origin, host path or installation id is `environment` or `connection`
  (C9).

C3. Format v2 (`readypackets.platform-config`, `formatVersion: 2`) is one JSON object with these fields:
- `format`, `formatVersion`, `exportedAt` (ISO).
- `kdf: {name: "scrypt", N: 32768, r: 8, p: 1, salt}`: a 16-byte salt, base64url.
- `cipher: "aes-256-gcm"`, `iv` (12 bytes, base64url), `ciphertext` (base64url), `tag` (16 bytes, base64url).

The AAD is the canonical JSON of `{format, formatVersion, exportedAt, kdf}`. The plaintext is the canonical JSON
of `{ source: {releaseRef}, categories: string[], settings: [{key, value}], skipped: [{key, label, reason}],
reenter: [{key, label}] }`. A wrong passphrase and any changed byte both give `INTEGRITY_MISMATCH`.

Nothing is stored on the server. The document is returned in the response, and on the administrator's disk it is
protected only by its encryption.

C4. Size: the plaintext is at most `CONFIG_V2_MAX_PLAINTEXT_BYTES` = 176 KiB, and the document at most
`CONFIG_V2_MAX_DOCUMENT_BYTES` = 240 KiB. An apply request carries the document as a JSON string next to the
passphrase, a digest and two short arrays. That stays under the 256 KiB standard body. A larger export refuses
with `DOCUMENT_TOO_LARGE`: "The selected categories are too large for one file. Export fewer categories."

C5. Preview:
- Decrypts, validates the structure, then checks every value against the registry schema and the same
  cross-record validators as the settings write path (`afterLock` hooks, dry run).
- Every change has `from` and `to` summaries rendered by the server: the canonical JSON of the stored and
  incoming values, cut to 2,048 characters, with `truncated`.
- A setting that is unknown, not exportable, owner-managed, secret, environment-bound or invalid goes to
  `rejected` with a reason.
- The digest binds the plaintext digest and the current setting versions.

C6. v1 documents:
- Accepted only with `integrity.alg = "hmac-sha256"` and `secrets: null`. They are verified with the passphrase as
  today.
- Categories are derived from the registry per key.
- Otherwise the import refuses with `CONFIG_FORMAT_UNSUPPORTED`: "This file was made by an older version or
  includes secrets. Upgrade the source portal and export again."

C7. Access-critical settings:
- Declared `accessCritical: true`: `identity.session.idle_minutes` and `identity.session.absolute_hours`.
- The preview lists the access-critical changes in the selected categories.
- `importApply.confirmAccessCritical` must equal that set exactly. Otherwise the apply refuses with
  `CONFIG_ACCESS_CRITICAL_UNCONFIRMED` and changes nothing.

C8. Apply:
- Runs the plan again and checks `expectedPreviewDigest` (`PREVIEW_STALE`).
- Applies only the changes in the selected `categories`. Rejections in unselected categories do not block;
  rejections in selected categories do (`IMPORT_HAS_REJECTIONS`).
- Checks every `writeCapability` with its own step-up, as v1 does.
- Is atomic.

C9. The Configuration tab shows `notCarried`, a server-provided list of what the file does NOT carry:
- SSO connections, SIEM destinations, storage connections;
- mail templates, the order status catalogue, products and prices;
- policy texts, automations, intake forms;
- secrets, which are re-entered on the destination.

## D — Controls

D1. Permissions:
- Every procedure here needs the admin role and a full session.
- Capabilities: `portable.export` / `portable.import`; `workflows.export` / `workflows.import`;
  `platform.settings.manage` plus each affected `writeCapability`.
- Fresh step-up on every export and import mutation, re-checked in the transaction. Reads (pickers, preview of a
  selection, config categories, config import preview) need no step-up. The config import preview keeps v1's
  behaviour: it needs `platform.settings.manage`, which is a step-up capability for writes only.

D2. Audit: every event carries `request_id` and a correlation id. Values, query text, id lists, passphrases and
file names are never recorded. Names agreed with observability_builder are in the Frozen API.

D3. SIEM: the catalogue gains entries for every portable and configuration event in the Frozen API.
observability_builder commits them on this branch.

D4. Rate limits:
- Picker reads: `api`.
- `selection.preview`: `expensive`.
- `config.categories`: `api`.
- Every export and import mutation: `expensive`.
- The config KDF queue stays single-slot.

D5. Maintenance: export and import mutations refuse while jobs drain. Reads stay available.

## E — Screens

E1. `/admin/portable` gets three tabs: Business records, Workflows and Configuration.
`/admin/settings/transfer` redirects to `/admin/portable?tab=configuration`.

E2. Business records:
- Customer and order tables with checkboxes, search and filters, cursor paging, and "Select all N matching" from
  `selection.preview`.
- A selection summary.
- A confirm step that shows the server totals and any limit breach before the passphrase field.
- "Enter public IDs instead" as a secondary path.

E3. Workflows: a table with multi-select, export of the selected workflows or all of them, and the existing import
dialog. A step-up prompt appears on `STEP_UP_REQUIRED`.

E4. Configuration:
- Export: category checkboxes, with Connections unticked by default; the passphrase; the `notCarried` list.
- Import: upload, then the passphrase, then a preview table (setting, category, old -> new, status) with
  per-category checkboxes (Connections unticked).
- Then the `reenter` and `skipped` lists.
- Then a separate confirmation for access-critical changes that names each one.

E5. Layout and accessibility:
- Works at 320 px: tables become stacked cards, with the checkbox first.
- Native checkboxes, and "select all" buttons with counted labels.
- A polite live region announces selection changes.
- Labelled controls, and an error summary that takes focus.
- The client shows server-provided fields only.

## Frozen API

Types:
- `ULID` is `/^[0-9A-HJKMNP-TV-Z]{26}$/`.
- `StatusKey` is `/^[a-z][a-z0-9_]{1,47}$/`.
- Dates are ISO-8601 strings on input and output.
- Errors are `DomainError` with `code`, `reasonCode` and a user message. Codes not listed keep their meaning from
  earlier increments.

### Portable selection (`portable.admin.selection.*`)

```ts
type CustomerFilter = { query?: string /* 1..120, trimmed */; status?: "pending_activation" | "active" | "suspended" | "deactivated" };
type OrderFilter = { customerId?: ULID; status?: StatusKey; from?: string; to?: string; referencePrefix?: string /* [A-Za-z0-9-]{1,32} */ };

customers: query { filter?: CustomerFilter; cursor?: string /* ≤64 */; limit?: 1..50 /* default 25 */ }
  -> { items: { customerId: ULID; customerRef: string | null; name: string; email: string; status: string; createdAt: string }[];
       nextCursor: string | null }

orders: query { filter?: OrderFilter; cursor?: string /* ≤40 */; limit?: 1..50 }
  -> { items: { orderId: ULID; reference: string; projectName: string; customerId: ULID | null; customerName: string | null;
                statusKey: string; statusLabel: string; createdAt: string; inGroup: boolean }[];
       nextCursor: string | null }

type SelectionPart<F> = { ids: ULID[] /* 1..500, distinct */ } | { filter: F; expectedCount: number /* 1..500 */ };
type RecordsSelection = { kind: "records"; customers?: SelectionPart<CustomerFilter>; orders?: SelectionPart<OrderFilter> }; // at least one part

preview: mutation { selection: RecordsSelection | { kind: "records"; countOnly: { customers?: CustomerFilter; orders?: OrderFilter } } }
  -> { matches: { customers: { count: number; capped: boolean } | null; orders: { count: number; capped: boolean } | null };
       totals: { customers: number; orders: number; groupAddedOrders: number; fileVersions: number; fileBytes: number } | null;
       exceeded: { limit: "roots_customers" | "roots_orders" | "records_per_type" | "objects" | "object_bytes" | "total_bytes"; max: number }[] }
```

`countOnly` returns `matches` with `totals: null`. It powers "Select all N matching". Count scans stop at 501.

### Portable export (`portable.admin.startExport`, extended)

```ts
startExport: mutation { selection: { kind: "all" } | { kind: "customers" | "orders"; ids: ULID[] /* 1..100 */ } | RecordsSelection;
                        passphrase: string /* 16..512 */ }
  -> unchanged (export view; `selection` is "all" | "customers" | "orders" | "records")
```

Errors (new): `PORTABLE_SELECTION_CHANGED` (409), and `PORTABLE_SELECTION_TOO_LARGE` (422,
`details: {limit, max}`). Errors (unchanged): `PORTABLE_SELECTION_INVALID`, `PORTABLE_SELECTION_NOT_FOUND` (it
never names the id), `PORTABLE_PASSPHRASE_LENGTH`, `STEP_UP_REQUIRED`, `MAINTENANCE`.

### Workflow export (`orders.admin.workflows.transfer.export`, unchanged input and output)

Errors (new on export): `STEP_UP_REQUIRED`, and `MAINTENANCE` (`WORKFLOW_TRANSFER_MAINTENANCE`, also on `preview`
and `applyImport`).

### Configuration (`platform.admin.config.*`)

```ts
type ConfigCategory = "general" | "presentation" | "security" | "identity" | "mail" | "integrations" | "observability" | "backup"
  | "jobs" | "files" | "orders" | "engagement" | "compliance" | "portable" | "analytics" | "features" | "privacy" | "connections";

categories: query {}
  -> { categories: { key: ConfigCategory; label: string; defaultSelected: boolean; settingCount: number }[]; // only non-empty
       reenter: { key: string; label: string }[]; notCarried: string[] }

export: mutation { categories: ConfigCategory[] /* ≥1, distinct */; passphrase: string /* 16..512 */ }
  -> { document: string; fileName: string; formatVersion: 2;
       counts: { settings: number; skipped: number; reenter: number }; categories: ConfigCategory[] }

importPreview: mutation { document: string /* ≤240 KiB */; passphrase: string /* 16..512 */ }
  -> { digest: string; formatVersion: 1 | 2; exportedAt: string; sourceRelease: string;
       categories: { key: ConfigCategory; label: string; defaultSelected: boolean; changes: number }[];
       changes: { key: string; label: string; category: ConfigCategory; change: "add" | "modify" | "unchanged";
                  from: string | null; to: string; truncated: boolean; accessCritical: boolean }[];
       rejected: { key: string; reason: "UNKNOWN_SETTING" | "NOT_EXPORTABLE" | "INVALID_VALUE" | "DUPLICATE" | "ENVIRONMENT" | "SECRET" | "OWNER_MANAGED" }[];
       skipped: { key: string; label: string; reason: "ENVIRONMENT" | "SECRET" | "OWNER_MANAGED" | "NOT_EXPORTABLE" }[];
       reenter: { key: string; label: string }[];
       counts: { add: number; modify: number; unchanged: number; rejected: number } }

importApply: mutation { document: string; passphrase: string; expectedPreviewDigest: string /* 64 hex */;
                        categories: ConfigCategory[] /* ≥1 */; confirmAccessCritical: string[] /* ≤20 */ }
  -> { applied: number; categories: ConfigCategory[] }
```

Errors: `WEAK_PASSPHRASE` (length), `DOCUMENT_TOO_LARGE`, `DOCUMENT_MALFORMED`, `CONFIG_FORMAT_UNSUPPORTED`,
`INTEGRITY_MISMATCH`, `PREVIEW_STALE`, `IMPORT_HAS_REJECTIONS`, `CONFIG_ACCESS_CRITICAL_UNCONFIRMED`,
`CONFIG_CATEGORY_INVALID`, `KDF_BUSY`, `STEP_UP_REQUIRED`.

The `includeSecrets` input and the `secretsIncluded` / `integrity` outputs from v1 are removed.

### Audit and SIEM events

| Event | Category | Severity | Attributes | Safe counts |
| --- | --- | --- | --- | --- |
| `portable.selection.searched` (new) | `portable_transfer` | INFO | `target`, `query_kind` (`none\|email\|reference\|name`), `filter_keys` | `results` |
| `portable.selection.previewed` (new) | `portable_transfer` | INFO | `selection_kind`, `within_limits`, `exceeded_limit`? | `customers`, `orders`, `group_added_orders`, `files`, `file_bytes` |
| `portable.export.requested` (extended) | `portable_transfer` | INFO | `selection_kind` | `roots_customers`, `roots_orders` |
| `portable.export.refused` (new) | `portable_transfer` | WARN | `reason_code`, `exceeded_limit`? | — |
| `portable.export.{prepared,published,download,expired}`, `portable.import.{transition,record,verification_refused}` (existing, now catalogued; `operation_id` withheld on `transition`) | `portable_transfer` | as emitted | as emitted | as emitted |
| `portable.authorization.denied` (existing, now catalogued) | `security` | WARN | `reason_code` | — |
| `platform.config.exported` (changed) | `admin` | INFO | `format_version`, `categories` | `settings`, `skipped`, `reenter` |
| `platform.config.import.previewed` (changed) | `admin` | INFO | `format_version`, `categories` | `add`, `modify`, `unchanged`, `rejected`, `skipped`, `access_critical` |
| `platform.config.imported` (changed) | `admin` | WARN | `format_version`, `categories`, `access_critical_confirmed` | `settings`, `access_critical` |
| `platform.config.import.refused` (existing, now catalogued) | `admin` | WARN | `reason_code` | — |

Closed token sets agreed with observability_builder (validated in `audit/envelope.ts` and `siem/projection.ts`):
- `filter_keys` is a sorted, comma-separated subset of `status,customer,from,to,reference_prefix`, or `none` when no
  filter is active. It is never empty.
- `categories` is a sorted, comma-separated subset of `general, presentation, security, identity, mail,
  integrations, observability, backup, jobs, files, orders, engagement, compliance, portable, analytics, features,
  privacy, connections` (no spaces). It is never empty.
- `target` is `customers|orders`. `selection_kind` is `all|customers|orders|records`. `format_version` is `1|2`.
- `integrity` stays allowlisted on `platform.config.*` for v1 imports (`authenticated`). `secrets_included` is no
  longer emitted.

observability_builder commits `catalogue.ts` and the projection allowlists on this branch. Any rename is recorded
here before the client uses it.

## F — Migration, versions, tests, out of scope

F1. Migration `migrations/0021_increment_24.sql`: one additive `ALTER TABLE portable_exports MODIFY selection
ENUM('all','customers','orders','records') NOT NULL`. Nothing else.

F2. Versions:
- Portable package format 3 / contract 3.0: unchanged. No golden fixture or schema regeneration; the CI drift
  check proves it.
- Workflow format: unchanged.
- Configuration format: v2 is new. The reader accepts v2 and HMAC-only v1.

F3. Tests:
- Pickers:
  - permission matrix (customer, staff, admin without full session);
  - no fields beyond the frozen list;
  - audit without query text.
- Mixed export:
  - ids are re-checked in the snapshot, and a missing or unreadable id refuses without naming it;
  - group expansion and customer-brings-orders;
  - filter count mismatch refused;
  - 500 cap after de-duplication;
  - each pre-flight limit refused before ciphertext is written.
- Workflow export:
  - step-up required;
  - maintenance refused;
  - every existing test or caller updated (no reliance on export without step-up).
- Config v2:
  - round trip per category;
  - wrong passphrase or a modified byte gives `INTEGRITY_MISMATCH`;
  - no secret key value, installation id or environment-bound value anywhere in the plaintext (scanner);
  - connections are not default-selected and are applied only when selected;
  - v1 checksum-only refused and v1 with secrets refused, while v1 HMAC is accepted;
  - old -> new preview and truncation;
  - validator parity with the settings write path;
  - access-critical confirmation must be exact;
  - apply is atomic;
  - the maximum-plausible size test (Q6).
- Registry test for environment and connection classification.
- Client: keyboard, labels, live region, 320 px layout, and no client-built id lists.

F4. Out of scope:
- SSO connections, SIEM destinations, storage connections, SharePoint sync, mail templates, the status catalogue,
  products and prices, policy texts, automations, intake definitions, API keys and webhook subscriptions.
- Any secret transfer.
- Workflow version history.
- Scheduled exports.
- Portable package format changes.
- Backups.
