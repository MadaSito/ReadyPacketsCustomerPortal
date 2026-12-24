# Increment 24 contract — portable transfer selection, workflow export and configuration export

Status: revision 3.1, with the as-built "Deviations and clarifications" section. r3.1 writes in the reviewer's re-read of r3 (M4, L8–L10, N6–N8) and the lead's ruling on
it (section "Changes in r3.1"). r2 wrote in the lead's rulings on r1 (Q1–Q8 and the additional rulings) and froze the API.
r3 writes in the lead's ruling on the reviewer's design read of r2 (M1–M3, L1–L7, N1–N4; section "Changes in r3").
Parts A and B are in build on this branch. Part C (configuration) may be built from r3.1.

Branch `feat/increment-24-portable-selection-config`, cut from `main` `565be7d2` (increments 22 and 23 merged).
Server and contract: identity maintainer. SIEM catalogue names: coordinated with observability maintainer, who owns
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
| R4 | The portable and configuration audit events go into the SIEM catalogue in this increment. Observability maintainer owns `catalogue.ts` and commits the entries on this branch. |

## Changes in r3

| # | Change | Where |
| --- | --- | --- |
| L4 | "Select all matching" is bound by a server token over the matched ids, not by a count alone. | A3, Frozen API |
| L5 | One matcher, run inside the snapshot, serves the pickers' count, the preview and the export. | A1, A3 |
| L6 | A mixed selection is a union in the collectors (customers' orders OR the selected orders' groups). | A2 |
| L7 | Pickers also need `customers.read_all` / `orders.read_all`. Their audit is written durably; if it cannot be written, the read fails. | A1, D1 |
| N1 | Workflow import preview stays `form_submission` (D4 text corrected). | D4 |
| N2 | `query_kind` is decided by the shape of the text only. | A1 |
| N4 | Migration 0021 appends the enum value; downgrade note. | F1 |
| M1 | Connection settings are imported through owner import hooks. The generic settings write path has the same gap on `main`; it is fixed here too (C10). | C1, C10 |
| M2 | Categories, labels, `accessCritical` and exportability come only from the destination registry. | C5 |
| M3 | Mail delivery joins the access-critical set; the confirmation names the consequence and the number of e-mail-code accounts. | C7 |
| L1 | `importPreview` needs fresh step-up. `categories` is a plain admin read. | D1 |
| L2 | `config.importPreview` and `config.importApply` go through the unbatched client link; the size test measures the whole request. | C4 |
| L3 | Strict v2 outer schema, `cipher` in the AAD, passphrase counting rule stated. | C3 |

## Changes in r3.1

| # | Change | Where |
| --- | --- | --- |
| L9 | Replaces the blanket wording. Every setting or flag with an owner page is in exactly one of two classes: owner-only (refused by the generic write) or generic-writable (declares a `writeCapability` that the generic write enforces). The registry build refuses a `managedBy` key that is neither; a registry-walking test checks every key. | C10.1 |
| M4 | Each owner hook checks its owner's own capability with step-up, in the transaction, on every route into the hook. Without it the preview lists the key as skipped `OWNER_CAPABILITY_REQUIRED`, naming the capability. | C10.2 |
| L8 | The three connection flags are owner-only and go through their owner hook, in a stated order, with the owner's completeness check. The generic `features.set` refuses them. | C10.3 |
| L10 | `*Last4` fields are stripped from preview summaries, as well as from export. | C2, C5 |
| N6 | The SMTP owner page keeping the password across an endpoint change is recorded as an accepted risk. | C10.4.1 |
| N7 | `payments.*` confirmed outside the hooks (generic-writable class, not exportable). | C10.1 |
| N8 | The e-mail-code account count is read in the preview snapshot, is informative only and is not in the digest. | C7 |

## A — Selection

A1. Picker reads (`portable.admin.selection.customers`, `.orders`):
- They need an admin role, a full session and `portable.export`, but no step-up, because they are reads. The
  customer picker also needs `customers.read_all` and the order picker `orders.read_all` (L7). A missing
  capability is refused and audited as `portable.authorization.denied`.
- They reuse the Identity customer search and the Orders admin list, through ports, with the same matching rules:
  - Customers are matched by exact e-mail, by customer ID prefix (including an exact retired ID) or by name prefix.
  - Orders are filtered by customer, status, created-from/to and reference prefix.
  - Only live records are listed. Trashed records travel only in an all-records export, as today.
- Each call writes `portable.selection.searched`. It records `query_kind` and `filter_keys` only, and never the
  text. The event is written durably before the rows are returned; if it cannot be written, the read fails and
  returns nothing (L7).
- `query_kind` is decided by the shape of the text only (N2), after NFC and trimming: it contains `@` → `email`;
  it is 1–32 characters of `[A-Za-z0-9-]` with at least one digit → `reference`; any other text → `name`; no text →
  `none`. Which branch matched is not recorded.
- One matcher (L5): `identity.portableCustomers` and `orders.portableSelection` each expose a page read and an
  in-transaction match that use the same predicates. The match reads through the caller's transaction (the
  export's repeatable-read snapshot), never through a second connection. The name post-filter is applied while
  scanning, so a picker page can be short but is never wrong, and `nextCursor` continues the scan. The customer
  scan reads at most 20,000 candidate rows (order filters are exact SQL predicates and need no budget); a customer
  filter that needs more refuses with `PORTABLE_SELECTION_TOO_BROAD` ("Narrow the
  search"), so a count is never silently wrong.

A2. What travels:
- A selected **customer** brings their customer profile (with its billing profile and MFA method preference) and
  every live order they own. Each of those orders brings its whole order group and the records under it: items,
  status history, shares, files and current file versions, messages, tickets, policy acceptances, intake
  submissions, invoices, payments and refunds (`portable/docs/RECORDS.md`).
- A selected **order** brings its whole order group (the first order of the project and every order added to it),
  the records under those orders, and the profile of the owning customer.
- A mixed selection is the union of both (L6): an order that is both a selected customer's and in a selected
  order's group travels once.
- The confirm step and `selection.preview` show these totals, computed by the server.

A3. "Select all matching" sends `{ filter, expectedCount, token }` (L4). `selection.preview` with `countOnly`
returns the count and, when the count is 1..500, a `token`: an HMAC-SHA-256 under the server's blind-index key,
domain `portable.selection.token.v1`, over the canonical JSON of `{actor, kind, filter, ids}` (actor = the
administrator's public id, ids = the matched public ids, sorted). It is 64 hex characters, opaque to the client and
never logged. `startExport` re-runs the filter in its repeatable-read snapshot and refuses with
`PORTABLE_SELECTION_CHANGED` if the count differs or the recomputed token does not match (constant-time compare).
So a different set of the same size, or a token from another administrator, is refused. The client never builds
an id list from a filter.

A4. Limits:
- At most 500 roots per kind, after de-duplication. That covers ids plus filter matches.
- A filter that matches more than 500 can be previewed, with `capped: true` and `token: null`, but cannot be
  exported: `PORTABLE_SELECTION_TOO_LARGE`, limit `roots_customers` or `roots_orders`.
- A refused export writes `portable.export.refused` with the reason code and, for a limit, `exceeded_limit`. No
  ledger row is written.
- Pre-flight checks, applied both in `selection.preview` and again at the start of `startExport`, before any
  ciphertext is written:
  - customers and orders each at most 10,000 (records per type);
  - current file versions at most 1,500 (objects);
  - any single file at most 128 MiB (object bytes);
  - the sum of file bytes at most 192 MiB (total bytes).
- A breach refuses with `PORTABLE_SELECTION_TOO_LARGE` and `details: { limit, max }`. The message names the
  limit: "This selection has more than 1,500 files. Select fewer records."
- The collectors' own limit checks stay authoritative for anything that only shows up while writing.
- How each refusal is reached through the frozen API (clarification, see "Deviations and clarifications", D2):
  - An explicit id list over 500 per kind is refused by the router schema (`ids: 1..500, distinct`) with 400
    `INVALID_INPUT`, not `PORTABLE_SELECTION_TOO_LARGE`.
  - A filter that matches more than 500 is previewed with `capped: true` and `token: null`. Without a token it
    cannot be sent to `startExport` (`expectedCount` is 1..500 and `token` is required).
  - `PORTABLE_SELECTION_TOO_LARGE` with limit `roots_customers` or `roots_orders` is therefore reachable only when
    a filter counted at 500 or fewer grows past 500 between the preview and `startExport`.
  - `PORTABLE_SELECTION_TOO_BROAD` is the separate scan cap: a customer filter whose scan would read more than
    20,000 candidate rows (A1). It is not the 500-root limit.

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

Part C is on hold. It is built only after the reviewer has re-read this revision.

C1. Categories:
- Every registry group that has at least one transferable setting, plus `connections`.
- A setting declared with `transfer: "connection"` belongs to `connections` whatever its group:
  `integrations.smtp.config`, `integrations.graph.config`, `integrations.stripe.config` and
  `backup.offsite.policy`.
- `connections` is `defaultSelected: false` at export and at import. Every other category is `defaultSelected:
  true`.
- An `ownerHook` setting or flag is imported only through its owner's import hook (C10), never by a plain store
  write.

C2. Always skipped:
- Settings declared `transfer: "environment"`: `backup.recovery.sandbox_root` and
  `integrations.analytics.posthog_allowed_origins`. They are listed in `skipped` with reason `ENVIRONMENT`.
- Owner-managed settings (`ownerWriteOnly`): reason `OWNER_MANAGED`.
- Other non-exportable settings: reason `NOT_EXPORTABLE`.
- Secrets: listed in `reenter` by label, never by value, with reason `SECRET` in `skipped`.
- Bookkeeping fields inside a connection value are never exported: `passwordLast4` (SMTP) and any other
  `*Last4` field are removed at export, removed from the preview's `from` and `to` summaries (L10), and ignored at
  import. The hook keeps the destination's own value while the secret is kept, and clears it when it clears the
  secret.
- The document never holds an installation id, origin or host path. A registry test asserts that every setting
  whose schema or description mentions an origin, host path or installation id is `environment` or `connection`.

C3. Format v2 (`readypackets.platform-config`, `formatVersion: 2`) is one JSON object, parsed with a strict schema
(L3): unknown fields refuse with `DOCUMENT_MALFORMED`.
- `format`, `formatVersion`, `exportedAt` (ISO).
- `kdf: {name: "scrypt", N: 32768, r: 8, p: 1, salt}`: a 16-byte salt, base64url without padding (exactly 22
  characters).
- `cipher: "aes-256-gcm"`, `iv` (12 bytes, exactly 16 characters), `ciphertext` (base64url), `tag` (16 bytes,
  exactly 22 characters).

The AAD is the canonical JSON of `{format, formatVersion, exportedAt, kdf, cipher}` (L3: `cipher` is bound). The
plaintext is the canonical JSON of `{ source: {releaseRef}, settings: [{key, value}] }`. The file carries keys and
values and nothing else (M2); categories, labels, skipped and reenter lists are computed by the destination. A
wrong passphrase and any changed byte both give `INTEGRITY_MISMATCH`.

Passphrase rule (L3): the passphrase is normalised to NFC, then its length is counted in UTF-16 code units
(JavaScript `length`), and it must be 16..512. The same count applies at export and import. v1 used the same
rule without NFC, so a v1 file made with a passphrase whose NFC form differs, or longer than 512, cannot be
imported; the message says to export again.

Error mapping: oversize → `DOCUMENT_TOO_LARGE`; not JSON, wrong shape, wrong field lengths → `DOCUMENT_MALFORMED`;
other `format` or `formatVersion` → `CONFIG_FORMAT_UNSUPPORTED`; GCM failure → `INTEGRITY_MISMATCH`; a decrypted
plaintext that fails its schema → `DOCUMENT_MALFORMED`.

Nothing is stored on the server. The document is returned in the response, and on the administrator's disk it is
protected only by its encryption.

C4. Size (L2):
- The plaintext is at most `CONFIG_V2_MAX_PLAINTEXT_BYTES` = 176 KiB, and the document at most
  `CONFIG_V2_MAX_DOCUMENT_BYTES` = 240 KiB. A larger export refuses with `DOCUMENT_TOO_LARGE`: "The selected
  categories are too large for one file. Export fewer categories."
- The server checks the document's byte length before `JSON.parse`.
- The client sends `config.importPreview` and `config.importApply` through the unbatched link (added to the
  client's non-batch list), so one request carries one document and the standard 256 KiB body cap holds.
- The size test fills every exportable setting with maximum-plausible values, then measures the whole request
  body as sent: the superjson envelope with the document, a 512-character passphrase (multi-byte characters), the
  digest, all categories and 20 confirm keys. It must stay under 256 KiB. If it cannot, build stops and reports.

C5. Preview (M2):
- Decrypts, validates the structure, then classifies every key against the destination registry only: category,
  label, `accessCritical`, exportability and classification come from the registry, never from the file.
- A key the registry does not know is listed in `skipped` with reason `UNKNOWN_SETTING` and is never applied.
- Known keys are checked against the registry schema and the same cross-record validators as the settings write
  path (`afterLock` hooks, dry run). Connection settings are checked by their owner hook's preview (C10).
- Every change has `from` and `to` summaries rendered by the server: the canonical JSON of the stored and
  incoming values with every `*Last4` field removed (L10), cut to 2,048 characters, with `truncated`.
- A known setting that is not exportable, owner-managed, secret, environment-bound, duplicated or invalid goes to
  `rejected` with a reason.
- The digest binds the plaintext digest and the current setting versions.
- A crafted-file test sends a file that claims other categories, labels or flags and proves the preview ignores
  them.

C6. v1 documents:
- Accepted only with `integrity.alg = "hmac-sha256"` and `secrets: null`. They are verified with the passphrase as
  today.
- Categories and everything else are derived from the destination registry per key, as for v2.
- Otherwise the import refuses with `CONFIG_FORMAT_UNSUPPORTED`: "This file was made by an older version or
  includes secrets. Upgrade the source portal and export again."

C7. Access-critical settings (M3):
- The set: `identity.session.idle_minutes`, `identity.session.absolute_hours`, `feature.integrations.smtp`,
  `feature.integrations.graph`, `integrations.smtp.config` and `integrations.graph.config`. Losing mail delivery
  cuts off e-mail-code sign-in and password reset by e-mail, so the mail flags and the mail connections are
  access-critical. The methods customers may use (`identity.mfa.*`) are owner-managed and never imported.
- The preview lists the access-critical changes in the selected categories, each with a server-written
  `consequence`. For the mail entries it reads, for example: "Mail delivery will be off until SMTP is verified
  again. 12 accounts sign in with an e-mail code and cannot sign in until then; no one can reset a password by
  e-mail." The number is the count of active accounts whose effective method is e-mail code. It is read in the
  preview snapshot, is informative only and is not part of the digest (N8), so an unrelated sign-up never makes a
  preview stale.
- `importApply.confirmAccessCritical` must equal that set exactly: set equality after de-duplication, over the
  `add` and `modify` changes in the selected categories. Otherwise the apply refuses with
  `CONFIG_ACCESS_CRITICAL_UNCONFIRMED` and changes nothing.

C8. Apply:
- Runs the plan again and checks `expectedPreviewDigest` (`PREVIEW_STALE`).
- Applies only the changes in the selected `categories`. Rejections in unselected categories do not block;
  rejections in selected categories do (`IMPORT_HAS_REJECTIONS`).
- Checks every `writeCapability` with its own step-up, as v1 does.
- Writes `ownerHook` settings and connection flags through their owner hooks (C10) in the same transaction.
- Is atomic.

C9. The Configuration tab shows `notCarried`, a server-provided list of what the file does NOT carry:
- SSO connections, SIEM destinations, storage connections;
- mail templates, the order status catalogue, products and prices;
- policy texts, automations, intake forms;
- secrets, which are re-entered on the destination.

C10. Owner-only settings, owner hooks and the generic write path (M1, M4, L8, L9).

C10.1 Two classes (L9). Every setting or flag with an owner page (`managedBy`) is in exactly one class:
- (a) Owner-only: `ownerWriteOnly` (not transferable) or `ownerHook` (transferable only through the owner's import
  hook). `platform.admin.settings.update`, `.setSecret` and `.features.set` refuse it with `FORBIDDEN` /
  `SETTING_OWNER_MANAGED` and the owner page's `href`. The owner page writes it through its own checked procedure.
- (b) Generic-writable: it declares a `writeCapability`. The generic write enforces it in the transaction, with its
  own step-up rule, in addition to `platform.settings.manage`.
- `defineSetting` / `defineSecret` refuse a `managedBy` key that is in neither class, so the registry cannot be
  built with one. `settingsOwnerBoundary.test.ts` walks the whole registry. It asserts that each `managedBy` key
  is in one class, that every class (a) key is refused generically with its `href`, and that every class (b) key
  is refused without its capability and accepted with it.

Class (a), owner-only, and why:

| Keys | Marker | Why |
| --- | --- | --- |
| `integrations.smtp.config`, `integrations.smtp.password`, `feature.integrations.smtp` | `ownerHook` | Connection. The owner (`integrations.admin.smtp.update`) runs egress, field and completeness checks and clears verification. |
| `integrations.graph.config`, `integrations.graph.client_secret`, `feature.integrations.graph` | `ownerHook` | Connection; same, through `integrations.admin.graph.update`. |
| `integrations.stripe.config`, `integrations.stripe.secret_key`, `integrations.stripe.webhook_secret`, `feature.integrations.stripe` | `ownerHook` | Connection (inert diagnostic receiver), through `integrations.admin.stripe.update`. |
| `backup.offsite.policy` | `ownerHook` (gains `managedBy: /admin/backups`) | Connection. The owner (`backup.admin.updateOffsiteConfig`) checks destination ids. |
| `files.audio_conversion`, `files.document_editing` | `ownerHook` | No `writeCapability`; the Files page writes them through its own procedure and validation. |
| `orders.attention_alert_hours`, `orders.attention_alerts_enabled` | `ownerHook` | No `writeCapability`; written by `opsAlerts.updateReminderConfig`. |
| `identity.mfa.customer_methods`, `identity.mfa.customer_self_change`, `identity.mfa.default_method.customer`, `trash.auto_purge.enabled`, `trash.retention.customer_days`, `trash.retention.order_days` | `ownerWriteOnly` (unchanged) | Owner flows with typed confirmation; not transferable. |

Class (b), generic-writable with the owner's capability. These are written through `platform.admin.settings.update`
by design, or have an owner page whose capability the generic write enforces:
`automations.config` (`automations.manage`); `community.config` (`community.manage`);
`compliance.policies.default_enforcement_warning` and `orders.agreement_gate` (`policies.manage`);
`http.rate_limit.*` (six keys), `protection.signin_bans` and `security.correlation` (`security.firewall.manage`);
`jobs.mail.{audit_copy,branding,retain_content,retention_days,routing,sender}` (`mail.manage`);
`knowledge.config` (`platform.settings.manage`); `payments.{config,diagnostics,receipts,small_totals}` and the five
`payments.*` secrets (`payments.manage`); `privacy.consent.{policy_version,renew_months,retention_months}` and
`privacy.cookie_inventory` (`privacy.consent.manage`); `promotions.policy` (`promotions.manage`);
`referrals.program` (`referrals.manage`).
- N7: `payments.*` are in class (b), are not exportable and are outside the connection hooks.
- Not audited in this increment: whether each class (b) owner page runs checks beyond the schema, the
  capability and the cross-record validators that the generic write also runs. The class rule guarantees the owner's
  capability; it does not prove the rest. This is listed in STATUS open notes for a later pass.
- The presentation keys have no `managedBy` and are unchanged.
- Callers checked: no screen writes a class (a) key through the generic path. The mail pages write only
  `jobs.mail.*`, the consent page only `privacy.*`, and the community page uses `community.admin.settings`.
  Seed and ops scripts do not call `updateSetting`. The generic settings screen already sends `managedBy` keys
  to their owner pages (`client/src/features/platform/model.ts`).

C10.2 Owner import hooks (M1, M4). Each `ownerHook` key has a hook with `preview(tx, actor, incoming)` and
`apply(tx, actor, incoming)`, owned by its module:
- Capability (M4): the hook checks its owner's own capability with fresh step-up, in the transaction, on every route
  into it. That covers v2 import, v1 import and any later caller.
  - SMTP and Graph: any of `integrations.manage`, `mail.manage` (`MAIL_ADMIN_CAPABILITIES`).
  - Stripe: `integrations.manage`.
  - Off-site backup: `backup.retention.manage` and `storage.manage`.
  - Files: the Files settings procedure's capability.
  - Attention alerts: `ops.alerts.manage`.
  - An actor without it sees the key in `skipped` with reason `OWNER_CAPABILITY_REQUIRED` and `capability`
    named. It is not applied and does not block the rest, so the apply never half-succeeds.
  - Test: an actor with `platform.settings.manage` only cannot import an SMTP change.
- Checks: the owner's own validation. For SMTP this is the save-time egress pre-check (host, port, TLS) and the field
  checks. For off-site backup, destination ids that do not exist are rejected as `INVALID_VALUE`.
- Endpoint or identity change: when the endpoint or identity part changes and a secret is configured, the hook does
  the following in the same transaction. It clears the bound secret and its `*Last4`, clears the verified state,
  turns the connection flag off, lists the secret in `reenter`, and records the owner's audit event
  (`integration.smtp.updated`, `integration.graph.updated`, `integration.stripe.diagnostic_updated`,
  `backup.offsite_policy.updated`).
  - SMTP: host, port, TLS mode or username → `integrations.smtp.password`, `feature.integrations.smtp`.
  - Graph: tenant id or client id → `integrations.graph.client_secret`, `feature.integrations.graph`.
  - Stripe: publishable key → `integrations.stripe.secret_key`, `integrations.stripe.webhook_secret`,
    `feature.integrations.stripe`.
- The preview says so in plain words, for example "SMTP password must be re-entered; mail will be off until
  verified again."

C10.3 Connection flags (L8). The three connection flags go only through their owner hook, in this order per
connection: config first, then the secret-clearing rule, then the flag.
- A flag the hook turned off in the same apply stays off, even if the file says on. The preview shows
  "stays off: verify again first".
- A flag turned on (by the file, with no endpoint change) is checked for completeness exactly as the owner page does
  (endpoint, secret, sender for SMTP). If it is incomplete, it is `rejected` with `INCOMPLETE_CONNECTION` and blocks its
  category.
- A flag-only change to on with a complete connection is still access-relevant and appears in C7.

C10.4 Same gap on `main` today (answer to the lead's M1 question). Yes. `platform.admin.settings.update` and
`.setSecret` refused only `ownerWriteOnly` keys, and `.features.set` refused nothing. The seven connection
settings and secrets, the three connection flags and the four Files and alert settings could be written by an
administrator with fresh step-up and `platform.settings.manage` through a direct API call (not from the UI). That
skipped the owner's checks: the save-time egress pre-check, the field and completeness checks, clearing of the
verified state, the `passwordLast4` bookkeeping (it could be set to any value), the owner's capability (M4) and
the owner's audit event. The send path still runs its own egress check. It is admin-only with step-up and is
not a privilege escalation. The fix is C10.1, committed on this branch and recorded in STATUS open notes.
As built (part C hooks registered), configuration v1 import treats `ownerHook` keys exactly as v2 does (L11,
revised; see "Deviations and clarifications", D1):
- A v1 HMAC file's SMTP, Graph and Stripe configuration and the connection flags go to the **Connections**
  category, which is not ticked by default. They are applied only through their owner hooks, with every v2
  protection: the owner's capability (M4), the endpoint or identity rule that clears the bound secret, its
  `*Last4`, the verified state and the flag (C10.2), the SMTP egress check before the apply transaction (N13), the
  flag order and completeness check (C10.3), the exact access-critical confirmation (C7) and the old -> new preview.
- An older or partial connection shape fails the destination registry schema and is `rejected` `INVALID_VALUE`.
  That blocks apply only when **Connections** is ticked (`IMPORT_HAS_REJECTIONS`); the other categories of the same
  file still import.
- The `OWNER_MANAGED` skip remains only where no hook is registered for the key in the running server. Skipped
  keys are listed in the preview's `skipped` array and `counts.skipped`, are never written, and do not block the
  rest of the file.

C10.4.1 Accepted risk (N6). The SMTP owner page keeps the stored password when an administrator changes the host,
port, TLS mode or username, and clears only the verified state. This is accepted because a step-up administrator
holding the mail capability typed the new endpoint, and the send-time egress check still runs
(`integrations/smtp.ts` send path). Import is stricter (C10.2) because the file's endpoint was not typed on this
portal.

## D — Controls

D1. Permissions:
- Every procedure here needs the admin role and a full session.
- Capabilities: `portable.export` / `portable.import`; `workflows.export` / `workflows.import`;
  `platform.settings.manage` plus each affected `writeCapability`.
- The customer picker also needs `customers.read_all`; the order picker also needs `orders.read_all` (L7).
- Fresh step-up on every export and import mutation, re-checked in the transaction. Reads (pickers, preview of a
  selection, config categories) need no step-up.
- `config.importPreview` needs fresh step-up (L1): it decrypts a file and shows stored values, so it runs on the
  `manage` procedure, which carries step-up. `config.categories` is a plain admin read on `adminProcedure` (not
  `manage`) and needs no step-up.

D2. Audit: every event carries `request_id` and a correlation id. Values, query text, id lists, passphrases and
file names are never recorded. Names agreed with observability maintainer are in the Frozen API.

D3. SIEM: the catalogue gains entries for every portable and configuration event in the Frozen API.
Observability maintainer commits them on this branch.

D4. Rate limits:
- Picker reads: `api`.
- `selection.preview`: `expensive`.
- `config.categories`: `api`.
- Every export and import mutation: `expensive`, except the workflow import preview, which keeps its existing
  `form_submission` limit (N1). It parses a document but writes nothing and runs no KDF.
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

type SelectionPart<F> = { ids: ULID[] /* 1..500, distinct */ } | { filter: F; expectedCount: number /* 1..500 */; token: string /* 64 hex, from preview */ };
type RecordsSelection = { kind: "records"; customers?: SelectionPart<CustomerFilter>; orders?: SelectionPart<OrderFilter> }; // at least one part

preview: mutation { selection: RecordsSelection | { kind: "records"; countOnly: { customers?: CustomerFilter; orders?: OrderFilter } } }
  -> { matches: { customers: { count: number; capped: boolean; token: string | null } | null;
                  orders: { count: number; capped: boolean; token: string | null } | null };
       totals: { customers: number; orders: number; groupAddedOrders: number; fileVersions: number; fileBytes: number } | null;
       exceeded: { limit: "roots_customers" | "roots_orders" | "records_per_type" | "objects" | "object_bytes" | "total_bytes"; max: number }[] }
```

`countOnly` returns `matches` with `totals: null`. It powers "Select all N matching". Count scans stop at 501;
`token` is `null` when the count is 0 or capped. A selection preview returns `matches: {customers: null, orders:
null}`. Errors: `PORTABLE_SELECTION_TOO_BROAD` (`VALIDATION`) when a scan would read more than 20,000 candidate rows,
`INVALID_CURSOR` (`VALIDATION`) on a cursor the server did not issue.

### Portable export (`portable.admin.startExport`, extended)

```ts
startExport: mutation { selection: { kind: "all" } | { kind: "customers" | "orders"; ids: ULID[] /* 1..100 */ } | RecordsSelection;
                        passphrase: string /* 16..512 */ }
  -> unchanged (export view; `selection` is "all" | "customers" | "orders" | "records")
```

Errors (new): `PORTABLE_SELECTION_CHANGED` (409; count or token differs), `PORTABLE_SELECTION_TOO_LARGE` (422,
`details: {limit, max}`), and `PORTABLE_SELECTION_TOO_BROAD` (`VALIDATION`). Errors (unchanged): `PORTABLE_SELECTION_INVALID`, `PORTABLE_SELECTION_NOT_FOUND` (it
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
                  from: string | null; to: string; truncated: boolean; accessCritical: boolean;
                  consequence: string | null /* server text for access-critical and connection changes */ }[];
       rejected: { key: string; reason: "NOT_EXPORTABLE" | "INVALID_VALUE" | "DUPLICATE" | "ENVIRONMENT" | "SECRET" | "OWNER_MANAGED" | "INCOMPLETE_CONNECTION" }[];
       skipped: { key: string; label: string | null; reason: "ENVIRONMENT" | "SECRET" | "OWNER_MANAGED" | "NOT_EXPORTABLE" | "UNKNOWN_SETTING" | "OWNER_CAPABILITY_REQUIRED";
                  capability?: string /* only with OWNER_CAPABILITY_REQUIRED */ }[];
       accessCritical: { emailCodeAccounts: number };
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

Closed token sets agreed with observability maintainer (validated in `audit/envelope.ts` and `siem/projection.ts`):
- `filter_keys` is a sorted, comma-separated subset of `status,customer,from,to,reference_prefix`, or `none` when no
  filter is active. It is never empty.
- `categories` is a sorted, comma-separated subset of `general, presentation, security, identity, mail,
  integrations, observability, backup, jobs, files, orders, engagement, compliance, portable, analytics, features,
  privacy, connections` (no spaces). It is never empty.
- `target` is `customers|orders`. `selection_kind` is `all|customers|orders|records`. `format_version` is `1|2`.
- `integrity` stays allowlisted on `platform.config.*` for v1 imports (`authenticated`). `secrets_included` is no
  longer emitted.

Observability maintainer commits `catalogue.ts` and the projection allowlists on this branch. Any rename is recorded
here before the client uses it.

## Deviations and clarifications

Agreed by mail during the build, recorded here so the repository holds them. Each states what is built. Examples
are synthetic.

| # | Deviation or clarification | Where built | Contract text |
| --- | --- | --- | --- |
| D1 | v1 configuration files: with the part C hooks registered, connection keys go to the Connections category and are applied only through the owner hooks with every v2 protection. The interim `OWNER_MANAGED` skip (L11) applies only where no hook is registered. Older or partial connection shapes are `INVALID_VALUE` and block apply only when Connections is ticked. | `server/modules/platform/configTransfer.ts` (`plan`, `apply`) | C10.4 |
| D2 | Selection limits as reached through the frozen API: over-500 id lists are a 400 schema refusal; a capped filter has no token; roots `TOO_LARGE` only when a filter grows past 500 after its preview; `TOO_BROAD` is the 20,000-row scan cap. | `server/modules/portable/router.ts`, `selection.ts`, `server/modules/identity/admin.ts` | A4 |
| D3 | The SMTP endpoint comparison ignores letter case in the host (N12). Owner page and import share one rule (`smtpEndpointKey` / `isSmtpEndpointChange` in `integrations/smtp.ts`), so `SMTP.Example.TEST` and `smtp.example.test` are the same endpoint and the password, `*Last4` and flag stay. | `server/modules/integrations/smtp.ts`, `configImportHooks.ts` | C10.2 |
| D4 | Owner hooks may have a `prepare` step that runs outside every transaction (N13). The SMTP egress (DNS) check runs there, before the apply transaction, and only for the categories chosen on apply. The hook re-checks the prepared verdict by value inside the transaction; a verdict for another endpoint, or none, is refused `PREVIEW_STALE`. A denied egress check is an `INVALID_VALUE` rejection in the preview, so apply never refuses a clean preview. | `server/modules/platform/configTransfer.ts`, `integrations/configImportHooks.ts` | C10.2 |
| D5 | The hook registry is emptied when each platform module is created (`clearConfigImportHooks()` in `createPlatformModule`), so a container holds only the hooks its own modules register. Platform is created first; a container test asserts the exact hook set and keys after the build, so a change of creation order fails the suite. | `server/modules/platform/configImportHooks.ts`, `platform/module.ts` | C10.2 |
| D6 | Attention-alert import capability: the hook requires `platform.settings.manage` and `ops.alerts.manage`, and names both in `OWNER_CAPABILITY_REQUIRED`. Off-site backup names `backup.retention.manage and storage.manage`. | `server/modules/opsAlerts/index.ts`, `server/modules/backup/configImportHook.ts` | C10.2 |
| D7 | The Stripe connection flag can never be imported on: the receiver is inert in this release, so a file with the flag on is `rejected` `INCOMPLETE_CONNECTION` and blocks the Connections category; the flag stays off. | `server/modules/integrations/configImportHooks.ts` | C10.3 |
| D8 | The selection token binds the order filter's dates (N9). Every portable export needs `customers.read_all` and `orders.read_all` besides `portable.export` (N10), and the pickers refuse and audit a role without the list capability (N11), as `portable.authorization.denied`. | `server/modules/portable/selection.ts`, `transferPolicy.ts` | A3, D |
| D9 | Refusals of portable procedures by the router middleware are audited by the middleware, not as `portable.authorization.denied`: a role refusal writes `authz.access.denied` and a missing step-up on `startExport` writes the best-effort `authz.step_up.required`, each with the procedure path. `portable.authorization.denied` is written by the portable service's own checks. Unchanged from before increment 24. | `server/trpc/trpc.ts`, `server/modules/portable/transferPolicy.ts` | D |
| D10 | Test seam: `identity.matchPortableCustomersInTx` takes an optional fourth argument `rawBudget`. It can only lower the scan budget: the value used is `effectiveMatchRawBudget(rawBudget)`, which is `min(rawBudget, 20,000)` for a safe integer of at least 1; any other value (missing, fractional, zero, negative, NaN or infinite) is 20,000, so the scan limit is always a whole number. Production callers never pass it; the `TOO_BROAD` test passes a small budget instead of seeding 20,000 rows. | `server/modules/identity/admin.ts`, `identity/index.ts` | A1 |
| D11 | A synthetic secret-shaped value in a configuration-transfer test is listed in `.gitleaksignore` by its commit fingerprint after review; it is not a credential. | `.gitleaksignore` | — |

## F — Migration, versions, tests, out of scope

F1. Migration `migrations/0021_increment_24.sql`: one additive `ALTER TABLE portable_exports MODIFY selection
ENUM('all','customers','orders','records') NOT NULL`, with the new value appended last (N4). Nothing else.
Downgrade: an older release cannot read a row with `selection = 'records'`, and narrowing the enum fails while
such a row exists. `docs/operations/UPGRADE.md` says so: delete or let expire those export rows before a
downgrade.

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
  - filter count mismatch refused, and a same-size different set refused by the token (L4);
  - a token from another administrator refused;
  - picker and matcher return the same set (L5); a mixed selection is a union (L6);
  - pickers refused without `customers.read_all` / `orders.read_all`, and fail closed when the audit cannot be
    written (L7);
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
  - the maximum-plausible size test, measured on the whole request body (Q6, L2);
  - strict outer schema and `cipher` in the AAD (L3);
  - a crafted file's categories, labels and flags are ignored; unknown keys are skipped (M2);
  - the mail access-critical entries and the e-mail-code account count (M3);
  - owner import hooks clear the secret, the verified state and the flag on an endpoint change (M1);
  - owner hooks refuse an actor without the owner capability (M4), order the flags and check completeness (L8);
  - `*Last4` never appears in export or preview summaries (L10);
  - the registry-walking class test for every `managedBy` key (C10.1, L9).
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
