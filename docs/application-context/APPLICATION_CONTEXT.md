# ReadyPackets Portal — Application Context

Living reference for anyone (human or tool) continuing this work. Keep it current with every substantive
change. It describes intent and state; it is not a certification or a guarantee.

## Product

| Item | Value |
| --- | --- |
| Company (legal) | Ready Packets Consulting LLC |
| Brand | ReadyPackets™ — "Your Business, Professionally Packeted™" |
| Public marketing site | https://www.readypackets.com (separate system) |
| Customer portal (this repository) | https://my.readypackets.com (canonical); `portal.readypackets.com` redirects to it |
| Audiences | customers, staff, administrators |
| Hosting | self-hosted single server (Nginx + systemd): automatic native setup on Ubuntu 26.04 LTS, manual native setup on Ubuntu 24.04/26.04 LTS; Docker Compose for evaluation and testing (Caddy + MySQL, `deploy/docker/`) |

## Owner instructions that govern every change

1. Self-hosted. No dependency on hosted AI or builder services at runtime; no authentication through such services.
2. Local authentication with mandatory MFA until other methods are deliberately configured.
3. Advanced, correlated logging; an audit log center with advanced filtering; secure forwarding to SIEM/syslog.
4. Modern SDLC and security practice; minimise OWASP Top 10 classes of defect; zero-trust authorization.
5. Professional, elegant, fully responsive UI; accessibility target WCAG 2.2 AA (web and, later, mobile apps).
6. Code, this application context and session logs are version-controlled and pushed to GitHub regularly.
7. Search discoverability (SEO/GEO/AEO) is maximised on the public site; private portal routes are `noindex`.
8. Optional PostHog and Microsoft Clarity integration with configurable identifiers (consent-gated, off by default).

## Source documents

- `docs/source-specs/MASTER_PROMPT.md` — secure rebuild master prompt
- `docs/source-specs/ARCHITECTURE.md` — technical architecture (with diagrams in `docs/source-specs/media/`)
- `docs/source-specs/increment-02/` — Master Offerings Matrix v3.0 and the P101 / P201 production webhook
  references (the "corrected" P101 logic wins where the two webhook documents differ)
- [Increment 04 contract](../engineering/INCREMENT_04_CONTRACT.md) and ADRs 0029–0037
- [docs/mobile/](../mobile/README.md) — native mobile apps: architecture and phased master prompt (design proposal, nothing built; ADR 0020)
- `docs/brand/` — brand guide and colour tokens; approved assets in `client/public/brand`, fonts in `client/public/fonts`
- This repository: GitHub `MadaSito/ReadyPacketsCustomerPortal` (public; synthetic data only)
- Previous implementation: GitHub `readypackets/ReadyPackets-SiteSplit` (reference only; its documented defects are not carried over)

## Technology

React 19 · TypeScript · Tailwind CSS 4 · Vite 8 · wouter · TanStack Query · tRPC 11 · Zod 4 · Node.js 22 LTS ·
Express 5 · MySQL 8 · Drizzle ORM · Argon2id · TOTP (RFC 6238) · WebAuthn · Vitest · ESLint.

## Architecture summary

Modular monolith. One codebase runs as `RP_ROLE=web`, `worker` or `all`.

```
client/            React application (features/<module>, ui design system, app shells)
server/core        contracts, errors, request context, ids, clock
server/config      validated configuration (fails closed on weak or missing secrets)
server/http        request pipeline: context → host/edge admission and protection → isolated service routes
                   or browser path (headers/CSP, bounded body parsing, session and CSRF checks)
server/security    field encryption, rate limiter
server/observability structured logger with redaction and correlation
server/trpc        procedure guards and root router
server/modules     identity, assurance, orders, files, engagement, compliance, audit, siem, platform,
                   jobs, portable, backup, integrations, mailTemplates, automations, storage, sharepoint,
                   protection, publicApi, knowledge, community, referrals, cart, payments
portable/          vendor-neutral portable data contract, verifier CLI, reference importer, adapters
deploy/            native auto-install and manual kit, Nginx templates, systemd, MySQL; docker/ = evaluation
migrations/        versioned forward-only SQL migrations
docs/              specs, engineering contract, ADRs, runbooks, verification, context, session logs
```

Native deployment entry points are `deploy/auto-install.sh`, `deploy/install.sh`, `deploy/upgrade.sh` and
`deploy/uninstall.sh`, serialized by `/run/readypackets-deploy.lock`. The installer records the fixed
portal host and optional alias, plus the switchable TLS mode, in `/etc/readypackets/site.conf`. It
renders the Nginx site and edge/TLS snippets, publishes under `/opt/readypackets/releases/<commit>`,
and keeps private data under `/var/lib/readypackets/storage`. Automatic setup can add
`/swapfile.readypackets` and its `/etc/fstab` entry. It saves first-admin credentials in
`/root/readypackets-initial-admin.txt`, with one-time display. See the [automatic installation guide](../operations/AUTO_INSTALL.md)
for setup and `.github/workflows/native-install.yml` for the defined runner checks.

Key rules: see `docs/engineering/BUILD_CONTRACT.md` (ownership, data conventions, authorization, audit,
errors, client conventions).

## Offerings and production pipeline (increment 02)

- The catalog is owner-controlled data, not code: `data/catalog/readypackets-offerings-v3.0.json` is loaded by
  the audited `pnpm ops:catalog-import` command (ADR 0022). Packets 1–6 each have Basic / Standard / Premium
  tiers (18 products); a customer picks at most one tier per packet, quantity one.
- "Packet 7" is not a product. It is a bundle rule: 15% off when all six packets are in one order, computed
  on the server and stored on the order as subtotal / discount / total. The rule is an admin setting.
- Packet 8 is not loaded and is not offered (the master prompt forbids restoring it; the matrix marks it
  unlisted). Internal-only notes in the matrix are never shown to customers.
- Production pipeline (ADR 0023): staff start Phase I (P101) and Phase II (P201) by hand from the console
  order page. The portal posts the exact field set of the reference documents to owner-configured HTTPS
  endpoints through an outbox with retries. It is disabled until an administrator configures the endpoints
  and the canon version. There is no inbound callback. See `docs/integrations/PRODUCTION_WEBHOOKS.md`.

## Administration and integrations (increment 03)

Contract: `docs/engineering/INCREMENT_03_CONTRACT.md`; decisions: ADRs 0024–0028; migration
`migrations/0002_integrations_mail_sso_automations.sql`. Everything is off until configured.

- **Mail**: one mail engine with SMTP and Microsoft Graph transports and a primary / secondary route. The
  secondary is tried only when the primary definitely did not accept the message; an unknown outcome is
  never resent automatically. Sender, reply-to and an audit copy mailbox are settings (`/admin/email-delivery`). Sent
  content is stored (encrypted, time-limited) only when retention is on; then the Mail page offers "View
  message" to holders of `mail.content.read`.
- **Templates** (`/admin/email-templates`): system and custom templates, HTML or text, logic-less
  `{{placeholder}}` fields that must be declared, sanitized on save and on render.
- **Workflow designer** (`/admin/workflows`): wizard and canvas edit the same draft; publishing creates a
  new version; orders keep the version they were created with.
- **Automations** (`/admin/automations`): trigger → conditions → actions. Events caused by an automation
  never trigger automations. The portal-wide switch and limits are on the Automations page.
- **Single sign-on** (`/admin/sso`): OpenID Connect with one Entra ID tenant. Routes
  `/api/identity/sso/start` and `/api/identity/sso/callback`; the redirect URI to register is
  `{canonical origin}/api/identity/sso/callback`. Local sign-in with MFA always remains for administrators;
  `scripts/ops/recover-admin.ts` restores local administrator access from the host. Not available in the
  preview profile.
- **Storage connections** (`/admin/storage`) are copy destinations; the local store is the system of record.
  Purposes: `order_files`, `backups`, `order_data`. Outbound hosts must be allowed first (presets on the
  same page). **SharePoint order sync** is at `/admin/sharepoint-sync`.
- **Off-site backups**: verified `.rpbk` archives are copied to the connections assigned to `backups`; the
  3-2-1 card counts real verified copies only. The backup key never leaves the host.
- **Customer ID** (from increment 16): `RPCUS-` + first 3 characters of the first name + first 4 of the
  last name (folded as for order numbers, padded with `X`) + `-` + 8 characters (0-9, A-Z) from the OS random
  source, for example `RPCUS-JOHSMIT-F8DU0JR2` (`generateCustomerRef()` in `server/modules/identity/users.ts`).
  Frozen once assigned; existing customers keep their earlier `RPCUS-` + nine or `RP-` + seven IDs. An
  administrator can convert one customer with `identity.admin.customers.suggestReference` and the existing
  change of customer ID. Typed and imported IDs stay free-form. The ID contains name fragments: personal data.
  Each order records which customer ID applies to it in `orders.owner_ref_history_id` (migration
  `0014_increment_16`, `d3c587f`; NULL = order from before the release, date rule; 0 = no history yet; N = history
  row id; no ID text). Resolver `customerRefForOrder` in `server/modules/identity/orderRef.ts` (`a790b7e`).
- **Verification method** (from increment 17): `users.mfa_method` = `authenticator` (default) | `email` | `both`
  (shared type in `shared/`; identity owns the column, assurance the factors). E-mail codes: 6 digits, 10 minutes,
  keyed hashes in `assurance_email_codes`, local sign-in and step-up only; sessions carry `mfa_proof` /
  `step_up_proof` (`strong` | `email`). Administrators and single-sign-on accounts never use e-mail codes;
  `users.mfa_email_capable_since` is set whenever an e-mail method is allowed, is never cleared, and blocks promotion
  and credential administration by that account. Admin API `assurance.admin.getMfaMethod` / `setMfaMethod`; customer
  default `identity.admin.mfaDefault.get/set` (setting `identity.mfa.default_method.customer`). Mail through the jobs
  outbox with a guarded hand-off; template `auth.mfa_email_code` locked. Migration `0015_increment_17`.
- **Capabilities added**: `mail.manage`, `mail.content.read`, `automations.read`, `automations.manage`,
  `storage.manage`, `identity.sso.manage`.
- **Client API facades**: features that type their own API facade must add it to
  `client/src/features/facadeContracts.typecheck.ts` so drift from the server router fails the type check.
- **Upgrading an installed server**: `docs/operations/UPGRADE.md` (`deploy/upgrade.sh`).

## Increment 04 components and operating defaults

Migration [`0003_increment_04`](../../migrations/0003_increment_04.sql) adds 48 tables and 10 nullable columns. The release adds new console features without turning on optional customer surfaces or external providers, and leaves existing configuration in place. Application Protection starts in Detect, not Enforce.

| Module | Responsibility and switches |
| --- | --- |
| `protection` | Application-level rules, IP/country lists, rate-limit tuning and correlated events at `/admin/protection`. Supplements the network firewall. |
| `publicApi` | Scoped service keys, optional signing, write idempotency, redacted request log and guarded replay. `publicApi.enabled` defaults off (`/admin/api`, `/admin/api/log`). |
| `knowledge` | Versioned articles, search and attachment access at `/help`; enable `feature.knowledge` and publish content at `/admin/knowledge`. |
| `community` | Moderated forum, search, reports and categories. `feature.community` defaults off (`/admin/community/settings`, `/community`). |
| `referrals` | Registration attribution, link sharing and an auditable reward ledger. `feature.referrals` defaults off; `referrals.program` holds the policy (`/admin/referrals`, `/account/referrals`). |
| `cart` | Server-priced cart, checkout, order and invoice creation; `feature.cart` defaults off (`/cart`, `/admin/carts`). |
| `payments` | Hosted Stripe or Square checkout plus signature and provider read-back checks. `payments.config.provider` defaults to `none` (invoice payment). Browser return is read-only. |
| `orders`, `files` | `orders.workflow_rules.enabled` governs publishing new phase/requirement rules, `orders.console_access.enabled` governs delegated grants, and `files.audio_conversion.enabled` governs recording and conversion. Existing published rules keep applying. Create-for-customer and reassignment are capability-gated without a new switch. |
| `identity`, `jobs` | Session centre, sign-in log, configurable restrictions and forced session endings; customer maintenance is off by default and separate from worker drain. Unknown mail is never retried automatically; a manual resend needs step-up and explicit duplicate-risk acknowledgement. |
| `platform`, `integrations` | Cookie consent ledger (`feature.privacy.consent`), opt-in analytics (`feature.integrations.posthog`, `feature.integrations.clarity`), and signed inbound/outbound webhooks (`feature.integrations.webhooks`). Optional features default off. |
| `storage`, `backup`, `sharepoint` | Copy log at `/admin/storage/copies` projects copy attempts without replacing the owning ledgers. No separate switch; new attempts appear as enabled destinations receive work. |

### Capabilities

- **Protection and sessions**: `security.firewall.read`, `security.firewall.manage`, `sessions.read_all`, `sessions.policy.manage`.
- **Orders and content**: `orders.phase.unlock`, `orders.access.grant`, `knowledge.manage`, `community.moderate`, `community.manage`, `referrals.read_all`, `referrals.manage`.
- **API, privacy and payments**: `api.keys.manage`, `api.logs.read`, `api.replay`, `webhooks.manage`, `privacy.consent.read`, `privacy.consent.manage`, `payments.manage`, `carts.read_all`, `storage.copies.read`. The [capability registry](../../shared/capabilities.ts) defines role grants and which mutations need fresh step-up.

### HTTP and deployment changes

- **Isolated raw routes**: `/api/v1` and `/api/v1/openapi.json`; `POST /api/webhooks/inbound/:endpointPublicId`; `POST /api/payments/webhooks/:provider` and `GET /api/payments/return/:provider/:attemptPublicId`. These do not get browser-session authority; raw JSON is bounded to 256 KiB. Use the canonical HTTPS host for provider callbacks.
- **Browser routes**: `GET`, `POST` and `DELETE /api/referrals/hold` manage first-party attribution; `POST /api/knowledge/attachments/:articlePublicId` uploads and `POST /api/knowledge/attachments/download` redeems an authorized download ticket. Customer maintenance status uses the public `jobs.maintenance.customerAccess` tRPC query; it is not a raw router.
- **Environment**: `RP_FFMPEG_PATH` defaults to `/usr/bin/ffmpeg`; optional `PROTECTION_MMDB_PATH` names an offline country file; `PROTECTION_COUNTRY_HEADER` allows only `x-readypackets-country` from an explicitly trusted direct proxy that overwrites it (bundled proxies strip it). `PROTECTION_DISABLED=1` temporarily bypasses Application Protection and restores baseline rate limits, not authentication or MFA. See [media and country setup](../operations/MEDIA_AND_GEOIP.md).
- **Customer navigation**: expanded/collapsible sidebar on large screens, drawer below that, and up to four phone shortcuts plus More. Support and Account have separate groupings; switched-off feature links disappear. System, Light and Dark use the shared theme control; the current theme choice is held in memory. The UI is designed and tested against WCAG 2.2 AA; see [coverage and gaps](../verification/ACCESSIBILITY.md).

## Increment 04 part B: console order workspace

The owner asked for this on 2026-11-21 (prompt 19). The contract is [INCREMENT_04_PART_B.md](../engineering/INCREMENT_04_PART_B.md), and its decisions are B1–B9. Migration [`0004_increment_04_part_b`](../../migrations/0004_increment_04_part_b.sql) is additive: 3 tables and 13 nullable columns. Every item below is implemented and tested by its owner; the integrator has not yet verified it.

| Area | What it does | Guard |
| --- | --- | --- |
| Order page shell (`orders`) | `/admin/orders/:orderId/:tab` has header actions (Rename, Change reference, Reassign, Invoice, Refund, then lock, access and new-order actions) and thirteen tabs, each with its own address; they become a drop-down list on narrow screens. Rename names are stored in `order_name_history`, and the audit event records lengths only. The gate port is `services.orders.gates`. | `orders.read_all`; rename needs `orders.rename` |
| Order history (`audit`) | Status transitions alongside order-scoped audit activity, read through `audit.orderActivity` and `audit.orderStatusHistory`, which follow the order's read policy. Customers see a redacted subset ("ReadyPackets staff", no IP addresses). | Ownership on every read |
| Automation tab (`integrations`, `automations`) | P101/P201 cards with the reason a button is disabled; per-order pipeline history; Retry; Redeliver, which creates a new delivery marked `redeliveryOf`; optional P301/P401 endpoints; "Run actions" for workflow stage automations ([ADR 0041](../adr/0041-order-automation-tab.md)). | `orders.production.trigger`; `orders.production.redeliver` (administrators, step-up, phrase `REDELIVER`); `orders.automations.run` |
| Refunds (`payments`, `compliance`, `jobs`) | Stripe/Square refund API with an idempotency key from the refund public id. The intent is committed before the call. Results are `succeeded`, `failed` or `unknown`; unknown is reconciled, never resent. Manual payments get a recorded refund ([ADR 0038](../adr/0038-provider-refunds.md)). | `payments.refund` (administrators, step-up, phrase `REFUND ORDER`) |
| Policy acceptance gateway (`compliance`, `orders`) | Workflow gates at `order_start` or a named step. The server refuses customer work with `CONFLICT` (409) / `ORDER_ACCEPTANCE_REQUIRED`; cancellation is never gated. Evidence is append-only (policy version, SHA-256 of the text shown, typed name, encrypted source address) ([ADR 0039](../adr/0039-policy-acceptance-gateway.md)). | Staff are not gated; source address shown only with `sessions.read_all` |
| Order file sync (`storage`, `files`, `sharepoint`) | Slot, then workflow, then assignment folder templates, with tokens and validation on save and at copy time. The target path is recorded on each copy attempt. Per-order sync tab `storage.copies.forOrder`; retry `storage.copies.retryOrderFile` ([ADR 0040](../adr/0040-order-file-sync-folder-routing.md)). | `orders.read_all`; retry needs `files.manage` |

New capabilities (all in `shared/capabilities.ts`): `orders.rename`, `orders.automations.run`, `orders.production.redeliver` (step-up) and `payments.refund` (step-up).

## Increment 05: workflow transfer, cart upsell, discount codes, acceptance log centre

Requested by the owner on 2026-11-22 (prompt 21). The contract is [INCREMENT_05_CONTRACT.md](../engineering/INCREMENT_05_CONTRACT.md), decisions D1–D4. Migration `0005_increment_05` is additive. What was and was not verified is recorded in [STATUS.md](./STATUS.md#verification-for-increment-05).

| Area | What it does | Switch and guard |
| --- | --- | --- |
| Workflow transfer (`orders`) | Exports one, a selection or all workflows as a JSON package with a SHA-256 digest (which detects damage; it is not a signature). Import has two stateless steps (preview, then apply) and always creates drafts ([ADR 0042](../adr/0042-workflow-transfer.md)). | `orders.workflow_transfer.enabled`, off. Procedures `orders.admin.workflows.transfer.{status,export,preview,applyImport}`. Export needs `workflows.export`; import needs `workflows.import` (administrators, step-up). |
| Cart upsell (`cart`) | Up to three server-priced suggestions (add-on, tier upgrade, bundle completion); accept is atomic and idempotent; offers can be dismissed ([ADR 0043](../adr/0043-cart-upsell.md)). | `feature.cart.upsell`, off (needs `feature.cart`). Page `/admin/carts/suggestions` (`carts.upsells.manage`). Procedures `cart.upsell.{accept,dismiss}` and `cart.admin.upsells.{list,create,update,setActive,delete}`. `cart.abandoned_ttl_hours` defaults to 72. |
| Discount codes (`promotions`, `orders`, `cart`, `compliance`) | Codes, batches and fragment links. Redemption is atomic inside order creation through `services.promotions` (`preview`, `redeemInTx`, `releaseForOrderInTx`). A global guard caps the discount, refusals are uniform, and there is a rate limit and pause. The invoice shows the discount label ([ADR 0044](../adr/0044-discount-codes.md)). | `feature.promotions`, off; `promotions.policy` (`maxDiscountPercent`, default 50). Pages `/admin/promotions` and `/promo` (link `/promo#promo=<CODE>`, kept in sessionStorage `rp.promotions.savedCode`). Procedures `promotions.admin.*`, `cart.applyCode`, `cart.removeCode` and `orders.quoteWithPromo` (POST; there is no separate customer code-check endpoint). Needs `promotions.read` (staff) or `promotions.manage` (administrators, step-up). A redemption is released only for a cancelled order with nothing paid, no payable invoice, no pending capture and no payment attempt ever created. |
| Acceptance log centre (`compliance`) | A read view over `policy_acceptances` and `order_policy_acceptances`: Log, Coverage and Policy updates tabs, and a customer profile Policies tab ([ADR 0045](../adr/0045-policy-acceptance-log-centre.md)). | Always on. Pages `/admin/policy-acceptances` (`/coverage`, `/updates`, `/versions/:versionId`) and the customer tab "policies". Procedures `compliance.policies.admin.acceptanceLog.*`. Reading needs `policies.acceptances.read`; export needs `policies.acceptances.export` (step-up, at most 5,000 rows). Typed names are shown only with `policies.manage`. |

## Increment 06: recording, phase tasks, reports, protection, policies, receipts, PWA

The owner requested this on 2026-11-23 (prompt 23, fifteen items). The contract is [INCREMENT_06_CONTRACT.md](../engineering/INCREMENT_06_CONTRACT.md), decisions D1–D15. Migration `0006_increment_06` is additive (17 new tables, 13 added columns on 8 tables, one enum widening). It needs Node ≥ 22.13 < 23.

Defaults rule: features that are safe and need no configuration are on after upgrade. Features that can lock people out, or that need the owner's choice, are off until configured: policy enforcement, the MNDA gate and cart suggestions. The admin guide's "Where to switch things on" table lists every switch.

Verification status:

- **Checked in the lead's QA run.** All fifteen items (D1–D15) were checked live by the lead in a real Chromium browser against a QA build with synthetic data. See [STATUS.md](STATUS.md#verified-for-increment-06-integrators-own-runs).
- **Not verified:**
  - real Stripe or Square;
  - receipt e-mail delivery;
  - physical Apple, Android and Windows devices;
  - live automatic bans.
- **Gates:** type check clean, lint clean (zero warnings), full suite 203 of 203 files and 2,599 tests passed (4 todo) at `8243000`, `pnpm audit --prod` clean, gitleaks clean at `84f7379`. Merged through PR #13.

| Area | What it does | Switch and guard |
| --- | --- | --- |
| Recording (`files`) | The format is chosen at runtime, with a device fallback. A preflight runs before recording, and the server converts to WebM/Opus (a re-encode; the original is kept) ([ADR 0047](../adr/0047-recording-and-preflight.md)). | `files.audio_conversion`, on (128 kbps, 30 min). `files.recording.preflight`. |
| PWA (client, `deploy`) | Manifest, install entry for each platform, and a service worker limited to an allowlisted public static precache, network-only otherwise. Native apps later reuse API v1 ([ADR 0048](../adr/0048-pwa.md)). | Always on. No `assetlinks.json` or `apple-app-site-association` until an app exists. |
| Reports (`reports`) | Built-in reports, plus custom reports compiled from whitelisted datasets to parameterised queries ([ADR 0049](../adr/0049-reports.md)). | `reports.read` (staff and administrators), `reports.manage`, `reports.export` (step-up). `report_definitions`. |
| Sign-in bans and incidents (`protection`, `identity`, `audit`, `siem`) | Escalating IP bans with lock-out guards, rate-limit back-off and correlated incidents forwarded to the SIEM ([ADR 0050](../adr/0050-signin-bans-backoff-correlation.md)). | `protection.signin_bans`, on. `security.incidents.read`. |
| Phase tasks (`orders`, `files`) | Upload, acknowledge, record and respond to a document, with per-task type restrictions enforced on the server ([ADR 0051](../adr/0051-phase-tasks.md)). | Workflow designer. Waivers need `orders.phase.unlock`. Package `formatVersion` 2. |
| Word editing (client `docedit`/`docconvert`, `files`) | Browser-only conversion. Every save is a new version linked to its source, with stated limits ([ADR 0052](../adr/0052-word-editing-in-portal.md)). | `files.document_editing`, on. |
| Policies (`compliance`, `identity`, `jobs`, `orders`) | Import, timed update notices, enforcement with session end and an `accept_policy` remediation step, a typed-name check, and the order agreement gate ([ADR 0053](../adr/0053-policy-notices-and-enforcement.md)). | `compliance.signature_name_check`, `require`. Enforcement `none`. `orders.agreement_gate`, off. `policies.notices.send` (step-up). |
| Receipts and small totals (`compliance`, `payments`, `jobs`) | One receipt per confirmed payment, with a PDF snapshot, e-mail and portal list. Amounts below the provider minimum are waived or blocked ([ADR 0054](../adr/0054-receipts.md)). | `payments.receipts`, on. `payments.small_totals`, `waive`. |
| Discount limits (`promotions`, `cart`) | Percentages with two decimals up to 100 %, a fixed cap, zero totals and the new `set_total` kind. | `promotions.policy` (old values still parse). |

## Increment 07: phases-first workflow, statuses, progress, Stripe completion, SAML, Microsoft 365 sync

The owner requested this on 2026-11-24 (prompt 26). The contract is [INCREMENT_07_CONTRACT.md](../engineering/INCREMENT_07_CONTRACT.md), decisions D1–D13, recorded in ADRs 0055–0062.

**Naming.** Users read "Phase"; code says `stages`.

**Defaults.** Safe features are on after upgrade. Anything that sends something outside, or changes orders by itself, is off until configured.

**Verification (lead QA, 2026-11-25).** Details are in [STATUS.md](STATUS.md#verification-for-increment-07), in three groups:
- **Checked by the lead** in a real Chromium against a production build on MySQL: phases, progress, bundles, alerts, statuses, the Stripe setup and a signed webhook, phase files and ZIPs, webhook retry, the P101 auto-queue transport, and SAML against a local fake IdP.
- **Peer-reported automated tests:** SharePoint sync against mocked Graph, redelivery, stop controls and long delays.
- **Not verifiable here:** a real Stripe account, an Entra tenant, a SharePoint site, the production P101 / P201 receiver, the Docker image build, a reverse proxy with TLS on a VPS, and SMTP.
- **Gates:** full vitest at `7c6bb71`, 229 files: 2,894 tests passed, 1 flaky client test (being fixed) and 4 todo. **Final gates** on `fa9780a` (`54c6f26` plus a gitleaks baseline commit): full vitest 229 files, 2,896 passed, 4 todo, 0 failed; type check clean; `eslint . --max-warnings 0` clean; `pnpm audit --prod` reported no known vulnerabilities; gitleaks found no leaks (five reviewed synthetic fixtures were added to `.gitleaksignore` in `fa9780a`). The branch is on [PR #16](https://github.com/MadaSito/ReadyPacketsCustomerPortal/pull/16), to be merged with a merge commit once the four workflows (ci, security, container, native-install) pass; CI results live on the PR. **Since the QA pass:** `54c6f26` shows production dispatches as "Failed" or "Failed (retrying)" with the next attempt time, uses readable trigger labels and adds a "Switched off" badge on the integrations hub; `fd20503` makes the pending-upload guard use layout effects. The UI foundation maintainer's sweep on `7c6bb71` found no axe violations and no overflow at 320, 768 and 1280 px in both themes on all changed pages, with reduced motion honoured and one polite announcement per progress change; the Stripe activation confirm dialog and the run-summary callout were not swept. No screen-reader or physical-phone pass was done.

**Migration `0007_increment_07`.** 16 new tables, 40 new columns on 11 existing tables and one widened enum (`payment_webhook_events.status`) in 96 statements, with no `DROP`. Reported by the lead at `f4fa798`: it applied cleanly on a copy of an increment 06 database (189 → 205 tables, 8 migrations), and existing orders got `payment_state = not_required` and `attention = none`. The schema is frozen; a further change needs `0008`.

| Area | What it does | Switch and guard |
| --- | --- | --- |
| Phases (`orders`) | Definition format 3 `stages[]` on the existing slots, locks and gates; `order_stage_progress`; customer wizard; questions and admin tasks ([ADR 0055](../adr/0055-phases-first-order-workflow.md)). | On. Uses `orders.stage.review`, `orders.stage.reopen` (step-up) and `orders.questions.manage`. |
| Statuses and attention (`orders`) | `order_status_catalog`; `orders.attention`; filter chips ([ADR 0056](../adr/0056-status-catalogue-and-attention.md)). | On. `orders.statuses.manage` (step-up). |
| Progress (`orders`, UI) | Every phase counts by weight (1–100, default 1). Derived = floor(done weight × 100 ÷ total weight), capped at 99 until a `done` status. Shown = max(derived, explicit), stored in `orders.progress_percent`, and lowered only by an audited reopen. `orders.increment07.startup` runs at every boot and every 10 minutes. `OrderProgress` progressbar. | On. |
| Phase actions and rules (`automations`) | `order_stage_runs`, `order_completion_jobs`, new rule triggers and actions; no unattended status change ([ADR 0057](../adr/0057-phase-actions-completion-rules.md)). | Bundles empty = nothing runs; `orders.stage.run` (step-up). |
| Alerts and webhooks (`opsAlerts`, `integrations`) | `operational_alerts`; P101 / P201 auto-queue; signing; delivery controls ([ADR 0058](../adr/0058-outbound-webhooks-and-operational-alerts.md)). | `ops.alerts.read` / `ops.alerts.manage`. Off: auto-queue (P101 on a real payment record, P201 on intake submit), reminders and pipeline signing. New subscriptions are signed and start paused. |
| Phase files (`files`) | `stage_key` on files (format-3 customer uploads must name the current phase: `STAGE_REQUIRED`), governance, playback grants, `file_archives`; ZIP by native form POST with the narrow `Origin: null` rule ([ADR 0059](../adr/0059-phase-bound-files.md)). | Phase ZIP on; whole-order ZIP `files.archive.order` (step-up). |
| Stripe completion (`payments`, `compliance`) | `orders.payment_state`, `paid_at`; `/admin/payments/setup`; `payment_webhook_rejections` ([ADR 0060](../adr/0060-stripe-completion-and-payment-state.md)). | Activation gated on egress, API check and self-test for the current key; live needs `ACTIVATE LIVE PAYMENTS`. |
| Microsoft 365 sync (`storage`, `sharepoint`) | One-way per phase; three targets; write test; resync ([ADR 0061](../adr/0061-microsoft-365-file-sync.md)). | Targets off until configured. |
| SAML (`identity`) | Entra SAML SP with mandatory checks and MFA modes ([ADR 0062](../adr/0062-saml-entra-id.md)). | Off until configured; `/admin/sso`. Upgraded configs start in `portal` MFA mode; `entra` needs `ENTRA MANAGES MFA`. |

## Increment 07.1: staff ordering handoff, portal switch, discount code hints

This is a fix pack (PR #19), mostly client-side, for the owner's prompts 28 and 29 of 2026-11-25 ([session log](../session-logs/2026-11-25-session-01.md)). It makes no server permission, schema or migration change, and the upgrade commands are unchanged. Verification is in [STATUS.md](STATUS.md#verification-for-increment-071).

- **Portal separation rule.** Orders, carts and checkout belong to customer accounts. The server refuses them for staff and administrators, as zero-trust separation.
  - The client now matches that rule. For staff and administrators, `/orders/new`, `/cart`, `/cart/checkout`, `/checkout/return` and `/checkout/cancel` show a handoff panel instead of calling the server, and `visibleNav` hides **Create an order** and **Cart**.
  - Staff place orders from the console, at `/admin/orders?new=1`. That opens the **New order for a customer** dialog, which accepts a discount code. The order then appears in that customer's portal.
  - The components are in `client/src/app/portal.tsx`: `PortalSwitch`, `StaffPortalNotice`, `StaffOrderHandoff`, `NewOrderForCustomerLink` and `useIsStaffViewer`.
- **Portal switch.**
  - **Customer portal** is in the console top bar (medium screens and up) and drawer. **Admin portal** or **Staff portal** is in the customer shell top bar, drawer and a staff notice that cannot be dismissed.
  - Staff and administrators opening `/` land on `/admin`, unless this browser tab chose the customer portal. That choice is kept in `sessionStorage` by `client/src/lib/portal.ts`, and is cleared on switching back, at sign-out and by `clearClientCaches()`.
  - Customers never see the switch. The choice is a navigation preference only and grants nothing: the server still checks every request.
- **Discount codes.** They need **Discount codes** on at `/admin/promotions` (`feature.promotions`, off when shipped). With **Cart** on at `/admin/settings/features` (`feature.cart`), the field is in the cart summary once the cart has an item, and at checkout.
  - Hints appear on the empty cart and on the order form's Review step.
  - With the cart off, the direct order form keeps the field on its Review step.
- **Interface.** Both navigation rails have thin themed scrollbars, with a forced-colours fallback. The QA tools (`scripts/qa`) gained an opt-in context-reuse mode and deferred retries.
- **Shell.** The portal switch is first in both mobile drawers. Phone tab labels are Home / Orders / New order / Messages / More. The staff notice shows its switch only below medium width. The staff, preview and maintenance notices are named complementary landmarks.
- **Server: single-page app fallback (`server/http/static.ts`).** Deep links to mail template editors with dotted keys, such as `/admin/email-templates/auth.password_reset`, now serve the app's page. This applies to registered built-in keys and `custom.<slug>` only. Other dotted or extension paths and dotfiles still return 404. There is no permission, schema or migration change.
- **Layout and accessibility fixes from the sweep.** These covered:
  - narrow-width reflow on the orders list, the cart suggestion, policy acceptances, Graph & SharePoint, the production pipeline, the report builder, DataTable phone cards and the mail template badge;
  - prohibited accessible names, now with a guard test;
  - a flow canvas zoom floor of 0.8, which keeps targets above 24 px.
- **Sweep.** Chromium, synthetic data: a 3,712-case responsive matrix, 1,392 axe cases, and confirmation runs with no known open failure in the checked set. Results are in [STATUS.md](STATUS.md#verification-for-increment-071).
- **Limits.**
  - Chromium only; no physical devices.
  - No screen-reader pass.
  - The axe incompletes, mainly contrast, were not reviewed by hand.
  - 16 route states without a fixture were not checked.

## Increment 07.2: payments diagnostics, branded documents, default workflow

This fix pack answers the owner's prompt 30 of 2026-11-26 ([session log](../session-logs/2026-11-26-session-01.md)). There is no migration, and the upgrade commands are unchanged. Verification is in [STATUS.md](STATUS.md#verification-for-increment-072).

- **Online payment is explicit.**
  - **Checkout.** `cart.checkout` commits the order and invoice, then starts payment. If starting payment fails, it returns `payment_unavailable` (audit `cart.checkout_payment_start_failed`), never a silent fall-through.
  - **Recording failures.** Payments gives every Checkout Session failure a reason code and marks the attempt `failed`. It writes `payments.attempt.failed` with sanitised diagnostics (no keys, no Stripe wording) and raises the alert "Customers cannot reach Stripe Checkout".
  - **Visibility for admins.** `/admin/payments/setup` shows **Online card checkout: ACTIVE / NOT ACTIVE**, what customers experience, the missing gates, and **Last checkout-session failure**.
  - **Probe.** **Verify Checkout session creation** (`payments.admin.verifyCheckoutSession`) creates and expires an unpaid session. New activations (switching the provider to Stripe or changing the mode) need a passing probe for the current key and mode (`47872b8`). Servers already active on Stripe stay active without one, and only a failed probe for the current key blocks them.
  - **Pay online with no online provider.** The customer API `payments.startInvoiceCheckout` answers 503 `UNAVAILABLE` / `ONLINE_PAYMENT_DISABLED` when no online provider is active. Before, it returned mode `invoice`, and **Pay online** did nothing. The internal `startCheckout` used by cart checkout still returns mode `invoice` (`dd5ddfa`).
  - **Redirect target.** Customers are sent only to `https://checkout.stripe.com`; the browser and server allowlists match.
- **Secrets are normalised and checked per field.** Primary holds the endpoint's `whsec_…`; Secondary is only for a rollover. Errors never echo the value. Rotating the key or the Primary secret, or changing the mode or the egress preset, pauses online checkout until the matching check is run again.
- **Branded documents.**
  - **What is branded.** Invoice, receipt and refund note PDFs are branded and show Order and Project; the pages, lists and e-mails show them too.
  - **Issuer settings.** `compliance.invoices.issuer_name` defaults to "Ready Packets Consulting LLC", and `compliance.invoices.issuer_logo` defaults to the header mark. These are edited at `/admin/invoices` → **Company profile**. The receipt footer note is at `/admin/payments`.
  - **Existing documents.** Invoices render on demand. Stored receipt and refund note PDFs (`pdf_enc` + `pdf_sha256`) are never rewritten.
  - **No schema change.** `projectName` is read from `orders.project_name`.
  - **PDF/UA** is not claimed.
- **Default workflow.** `orders.admin.workflows.setDefault` (admin with `workflows.manage`, fresh step-up) switches the single default (`order_workflows.is_default`) in one locked transaction, and is audited as `workflow.default.changed`. Every create path binds new orders to the default's current version.
- **Update prompt.** **Later** is per navigation, and nothing is applied automatically.
- **Limits.** A real Stripe account, real mail, physical devices and screen readers were not verifiable here.

## Increment 08: go-live checklist, order wizard, payment confirmation, add-on orders, billing profile, names, order numbers

The owner requested this on 2026-11-26 (prompt 34). The contract is [INCREMENT_08_CONTRACT.md](../engineering/INCREMENT_08_CONTRACT.md), decisions D1–D8. Migration `0008_increment_08` is additive only.

- **D1 Names.** `users` gains encrypted first, last and preferred name. The display name stays "First Last". Parts for older accounts are derived lazily. Each part is at most 50 UTF-16 units (display name ≤ 101); longer legacy parts are shown and must be shortened on save. Greetings (dashboard, mail `recipient_name`) use the preferred name, else the first name. Port: `identity.users.namePartsInTx`.
- **D2 Order numbers.** `buildReferenceStem` in `server/modules/orders/references.ts` builds `<prefix>-<C4>-<F3><L3>-<P6>`. `NNN` is allocated under a row lock and never reused. The stem is frozen at creation (`orders.reference_stem`; per-stem rows in `order_reference_counters`, whose `scope` is widened to 32). Existing references are unchanged; imports keep theirs and bump the stem counter. References contain name fragments (THREAT_MODEL §2).
- **D3 Order groups.** `orders.group_root_order_id` and `carts.add_to_order_public_id` support additions. An addition reuses the root's stem with the next number. A packet already in the group is refused with `PACKET_ALREADY_IN_PROJECT`. Only the customer owner of a non-cancelled project gets `canAddPackets`; the entry point is `/orders/new?addTo=<publicId>`.
- **D4 Billing profile.** The new module `billingProfile` stores one encrypted profile per user in `customer_billing_profiles`, validated by `shared/billingDetails.ts`. It is owner only and audited without field values. The customer can clear it. There is no self-service account export or erasure yet; an administrator handles privacy requests (portable contract maintainer).
- **D5 Payment confirmation.** Payments are booked from a signed webhook or a provider lookup, through one idempotent function. `bookAuthoritativeAttemptPaymentInTx` records `payment_attempts.booking_source` (`webhook` / `provider_lookup`). Triggers: return page (`payments.confirmCheckoutPayment`, 3 s cooldown), reconciliation (5 min), admin step-up `payments.admin.checkWithStripeNow`. After a 10-minute grace, `STRIPE_WEBHOOK_DELIVERY_MISSING` is raised once per environment. Square stays webhook-first. This replaces increment 07 decision 12.
- **D6 Wizard.** The customer order page opens on a stepper for the current phase, and the old tabs are under **Order details** (tab deep links open it). Steps come from `client/src/features/orders/stages/wizardModel.ts`.
- **D7 Publish and tiers.** The designer has a persistent **Publish** button, and a **Publish** row action on `/admin/workflows` drafts (shared `PublishDraftDialog`, same procedure and step-up). Choosing a tier expands its deliverables.
- **D8.** The go-live checklist is in `docs/operations/GO_LIVE_CHECKLIST.md`.

## Increment 09: clickable e-mail links, Trash centre, new square logo

The owner requested this on 2026-11-27 (prompt 37). The contract is [INCREMENT_09_CONTRACT.md](../engineering/INCREMENT_09_CONTRACT.md), decisions D1–D4. Migration `0009_increment_09` (final at `d358237`) is additive only: 56 statements, 6 new tables. Merged to `main` through PR #25 on 2026-11-28 (merge commit `5e45745`); `main` is at `5e45745`.

- **D1 Mail links.** Shipped templates render their link variables as anchors in the HTML part. Only template literal text and trusted link variables become anchors, and free-form values are never linked (link provenance). Anchors are produced only when the portal address is HTTPS. In the client, `EmailLink` (`client/src/ui`) renders a safe, wrapping `mailto` link.
- **D2 Trash.**
  - **Columns.** `orders` and `users` gain `trashed_at`, `trashed_by_user_id`, `trash_batch_id`, `trash_reason`, `purge_started_at` and `purged_at`. `purged_at` set means a tombstone.
  - **Coordinator.** `server/modules/trash` (recovery ops maintainer) holds the router, settings, retention job `trash.retention_cleanup` (hourly), purge runs and targets, sweeps, deferrals, idempotency keys and retention state.
  - **Participants.** Each data-owning module registers a `TrashParticipant` from `init()` via `services.trash.register`. Its `purge(entity, run)` must call `run.assertCurrentInTx(tx)` first in every data-changing transaction and before any provider call. A lost fence throws `PURGE_FENCE_LOST`.
  - **Gates.**
    - A customer must be suspended first (409 `CUSTOMER_NOT_SUSPENDED`).
    - Legal hold blocks trash and purge (409 `ORDER_ON_LEGAL_HOLD`).
    - Trashed items read as not found everywhere.
    - A cascade never runs on a truncated target list.
  - **Capabilities.** `trash.read`, `trash.manage`, `trash.purge` (step-up) and `trash.retention.manage` (step-up).
  - **Typed confirmation.** The order number, the customer ID, or `DELETE <count>`. It is checked on the server.
  - **Kept records.** Invoices carry frozen buyer and order snapshots. Storage copies follow cases A–D (contract D2.8).
  - **UI.** `/admin/trash`, by audit maintainer.
- **Owner-managed settings.** `defineSetting({ ownerWriteOnly: true })` requires `managedBy` and implies `exportable: false`. The generic settings write, `setSecret` and configuration import refuse such keys with `SETTING_OWNER_MANAGED`. The three `trash.*` retention keys use it.
- **Platform participant.** A customer's purge unlinks their consent records (`consent.forgetUser`).
- **D3 Logo.**
  - **Files.** Package 2026.10.15.2. The masters are in `docs/brand/master/`. The web derivatives are in `client/public/brand/` with the suffix `-v2026101502`, served with immutable caching and precached.
  - **Component.** `BrandLogo` (`lockup`, `appearance`, `label`).
  - **Usage.** The square full lockup is the logo; the horizontal lockup is used in narrow bars and PDFs. See [BRAND_GUIDE.md](../brand/BRAND_GUIDE.md).
- **D4 Documents.** The Trash centre section of [ADMIN_GUIDE.md](../guides/ADMIN_GUIDE.md), [UPGRADE.md](../operations/UPGRADE.md) (migration 0009 and the mistyped-confirmation box in §6), [BACKUP_AND_RESTORE.md](../operations/BACKUP_AND_RESTORE.md) (deleting items again after a restore), the [threat model](../security/THREAT_MODEL.md) and the [security review record](../verification/INCREMENT_09_SECURITY_REVIEW.md).
- **Limits.** These were not verifiable here: real mail clients, real storage and payment providers, screen readers, Windows forced colours, other browsers, a real backup and restore, and the owner's server.

## Increment 10: status colours, policy acknowledgement on a phase

The owner requested this on 2026-11-28 (prompt 38). The contract is [INCREMENT_10_CONTRACT.md](../engineering/INCREMENT_10_CONTRACT.md), decisions D1–D3. Migration `0010_increment_10` (final at `c638093`) is additive only: 3 statements, 5 nullable columns, no new tables or indexes. In progress on `feat/increment-10`.
<!-- DRAFT by platform maintainer from the contract; PENDING-OWNER confirmation of names as they land. -->

- **D1 Status colours.**
  - **Palette.** `ORDER_STATUS_COLORS` holds 12 names: slate, blue, indigo, purple, pink, red, orange, amber, lime, green, teal, brown. There are no hex values in data, and `null` means **Automatic**.
  - **Storage.** The shared colour is in `order_status_catalog.color` (`varchar(16)`, NULL). A workflow can store its own colour as an optional `color` field on a state in its definition.
  - **Resolution, for every definition format.** The pinned version's state colour comes first, then the live catalogue colour, then `null`.
  - **Tone.** The tone still drives the icon, semantics, e-mail and API v1 `tone`.
  - **Where it appears.** Every DTO that carries a tone also carries `color`.
  - **Rendering.** Tokens `--status-<color>-bg`, `-fg` and `-border` exist for light and dark themes. `StatusBadge` always keeps its icon and label, and supports forced colours. `StatusColorPicker` has 13 options.
  - **Transfer and audit.** Workflow transfer writes format 4 only when a colour or phase policy is used, and older installs refuse v4. Transfer validates the colour name. Portable business archives carry no catalogue colour. API v1 adds `status.tone` and `status.color`. Catalogue audit events record `color`, or `none`.
- **D2 Policy acknowledgement on a phase.**
  - **Definition.** `stageAcknowledgementSchema` gains `source` (`message` | `policy` | `both`; absent means `message`), `policyPublicId`, and `signatureMode` (`checkbox` | `typed_name`; absent means `checkbox`). The acknowledgement applies to **Submit and lock** phases. Draft issues are `STAGE_ACK_POLICY_REQUIRED` and `STAGE_ACK_POLICY_UNAVAILABLE`.
  - **Evidence.** Rows go in `order_policy_acceptances`, with `gate_key` `phase:<stageKey>` and the new `stage_key`. Each row holds:
    - the published version in effect at acceptance, and the SHA-256 of its text;
    - the typed name and address, encrypted.
  - **Port.** The identity port is `phasePolicy` / `acceptPhaseInTx`. Its errors are `POLICY_TEXT_CHANGED`, `POLICY_UNAVAILABLE`, `TYPED_NAME_REQUIRED`, `STAFF_NOT_GATED`, `STAGE_OWNER_ONLY` (only the order owner records a phase acceptance, not a grantee) and `STAGE_KEY_INVALID`; `forPhase` returns `PHASE_NOT_FOUND` for an unknown or hidden phase (identity, 4530aba). The same order, user, version and stage is a duplicate, and no new row is written.
  - **Submit.** `orders.stages.submit` takes an optional `policyAck { policyVersionId, textSha256, typedName? }`.
    - **Required.** Missing parts give `ACK_REQUIRED` or `ACK_POLICY_REQUIRED`. A required but unavailable policy fails closed with `POLICY_UNAVAILABLE` and raises a deduplicated operational alert, with reason `PHASE_POLICY_UNAVAILABLE` and source `stage_bundle`. The customer DTO carries the policy as `policyDocument`.
    - **Optional.** An unavailable policy is left out.
  - **Progress.** `order_stage_progress` gains `ack_source`, `ack_policy_acceptance_public_id` and `ack_policy_version`.
  - **Audit.** `order.stage.submitted` gains `ack_source`, `policy_public_id`, `policy_version` and `acceptance_public_id`.
  - **Banner.** Phase policies never appear in the order-wide acceptance banner.
  - **Log and policy page.** The policy acceptance log has the source **Order phase**. The query is `compliance.acceptance.forPhase`. The policy page lists **Used by workflow phases** and warns on **Retire policy** or on hiding it from customers (compliance, c6b6bca); the CSV adds `phase_name`. Workflow transfer maps a phase's policy like `acceptanceGates`. Business archives keep the phase acknowledgement as sealed provenance, which is not displayed and not mapped.
- **D3 Documents.** These are CHANGELOG, STATUS, this file, the ADMIN_GUIDE and CUSTOMER_GUIDE sections, the UPGRADE section for `0010`, and go-live checklist rows `STC-*` and `PAK-*`.

## Increment 10.1: typed confirmations ask again

The owner requested this on 2026-11-29 (prompt 40). It changes only the install kit; there is no migration.

- **One function.** `confirm <question> <word> [<stop note>]` in `deploy/lib.sh` serves `upgrade.sh` (`DRAINED`, `BACKUP-VERIFIED`, `REOPEN`), `install.sh` (`INSTALL`) and `uninstall.sh` (`UNINSTALL`). It reads from `/dev/tty`, never from standard input.
- **Wrong answer.** The question is asked again; the run does not end. The word is compared as a plain string (POSIX `=`), so it stays case-sensitive whatever the shell options are. Spaces around the answer are ignored.
- **`EXIT`.** Any case. The stop note for that call site is printed, then `Stop now?` is asked. `EXIT` again ends the run through `die` (exit status 1, so `upgrade.sh`'s `on_upgrade_exit` runs as before); anything else returns to the question.
- **Closed input.** A failed `read` (no terminal, Ctrl-D, dropped session) ends the run, so the loop cannot spin without a person.
- **Stop notes.** Each call site states what stopping there leaves behind. The two upgrade notes that need manual recovery name the headings in [UPGRADE.md](../operations/UPGRADE.md#6-recovery-if-an-upgrade-stops-mid-way) section 6; a test checks the headings exist.
- **Tests.** `scripts/ci/deploy-confirm.test.ts` drives the real function on a pseudo-terminal with `scripts/ci/pty-dialogue.py` (test and CI use only). The native-install workflow upgrades from baseline `f251a10` on a terminal with wrong answers first, and from `89c5cb8` with `--yes`.
- **Unchanged.** `--yes`; the `/dev/tty` check at the start of `upgrade.sh`; the Docker `rp-docker.sh destroy` confirmation, which still stops on a mismatch.

## Increment 11: order folders in Microsoft 365

The owner requested this on 2026-12-04 (prompt 41): order folders set in the workflow should be created in SharePoint when the order syncs. The contract is [INCREMENT_11_CONTRACT.md](../engineering/INCREMENT_11_CONTRACT.md). Migration `0011_increment_11` (at `744eb1c`) is additive only: one `CREATE TABLE`. Code final at `4dd0fb0`; merged to `main` as `b089b5d` through PR #35 on 2026-12-04.
<!-- DRAFT by platform maintainer from the contract; PENDING-OWNER confirmation of names as they land. -->

- **Before.** Folders were created only as a side effect of `adapter.put`. A file whose status had no phase went to the literal `{phase}` value `unphased`, and route A ignored the per-phase **Document folder** and **Audio folder**.
- **Two routes.**
  - **Route A.** Storage assignment `order_files`, through `storage/fileCopies.ts` and the job `storage.copy_order_file`.
  - **Route B.** Managed Microsoft 365 file sync, through `storage/managedFileSync.ts` and the job `storage.copy_managed_order_file`, for format 3 only.
- **D1 Plan.** `shared/orderFolderPlan.ts` is pure, and the Orders port is `orders.getOrderFolderPlan({ orderPublicId }, tx)`. It reads the pinned workflow version only.
  - **Phases.** They come from `stageModelOf(definition).stages`, explicit in format 3 and derived in formats 1 and 2.
  - **Phase folder.** In format 3 it is `stage.folders` per kind (`documents`, `audio`), which may have several segments. In formats 1 and 2 it is one segment: the legacy phase label, else the status staff label.
  - **Route A plan.** The template, or the default `customers/{customer_ref}/orders/{order_ref}/{phase}`, with `{phase}` expanded per phase and kind. Slot templates are resolved per slot. The plan stops before the first file-dependent segment (`{slot}`, `{yyyy}`, `{mm}`).
  - **Route B plan.** `[customer, order, ...folder]` for each destination selected in a format-3 phase, using the frozen root in `storage_managed_order_roots` (created if absent).
  - **Limits.** At most 8 segments, and 80 folders per order and destination. The 80 counts all distinct case-insensitive path prefixes of the combined plan below the connection root, not just leaf paths (lead ruling; storage `bcfd4ec`). Invalid entries are dropped and counted (`skippedInvalid`).
  - **Designer warning.** `WORKFLOW_FOLDER_SHARED` is raised when the default or slot template has no `{order_ref}` segment, because orders would share folders (e8a3361).
  - **Designer issue.** `WORKFLOW_FOLDER_INVALID` (field `storageFolder`) is raised when the template plus the longest phase folder exceeds 8 segments.
- **D2 Routing.** `getOrderFileFolderRouting` takes `stageKey` and the file kind, and returns `phaseFolder: string[] | null`: by the file's stage, else by the stage that owns its status. `unphased` is left only for files with no status, or a status outside every phase. Recorded copies keep their encrypted target path.
- **D3 Job and ledger.**
  - **Job.** `storage.ensure_order_folders { orderPublicId }` is staged in the order transaction by `orders.registerChangeListener` and by restore-from-trash. That happens when a SharePoint or OneDrive `order_files` assignment, or an approved `phase_files` target of the pinned workflow, applies.
  - **Ledger.** `storage_order_folder_sets` has one row per order and connection, holding `plan_hash`, `destination_version`, `state` (`pending`, `created`, `failed`, `blocked`), `reason_code` (`ORDER_NOT_LIVE`, `DESTINATION_INACTIVE`, `PLAN_CHANGED`, `INVALID_FOLDER_PLAN`, `PROVIDER_RETRY`, `PROVIDER_FAILED`), counts, the job and attempts, under a unique key on `(order_public_id, connection_public_id)`. It stores no paths, names or provider IDs. An unchanged hash costs one indexed read.
  - **Worker.** It rechecks under the job fence, then calls `adapter.ensureFolder` shallowest first. The Graph adapter creates one segment at a time with `conflictBehavior: fail` and reuses existing folders. Nothing is ever deleted, renamed or moved.
  - **Failure.** Retries use backoff, up to 5 tries and honouring Retry-After up to 24 h. A terminal state raises an operational alert (source `file_sync`, titled "Microsoft 365 order folders could not be created"), and success resolves it.
  - **After a terminal state.** An unchanged plan is not restaged; staff use `ensureNow`.
  - **Root folder.** The connection's configured root folder is never created. If it is missing, the result is `failed` / `PROVIDER_FAILED` with an operations alert, and file copies are unaffected (6480e17, 6554ff8).
  - **Audit.** `storage.order_folders.attempted|completed|failed` (category `integration`).
  - **Trash.** A trashed order stages nothing. Permanent deletion removes the ledger rows and leaves the remote folders.
- **D4 Console.** `storage.orderFolders.forOrder` needs `orders.read_all`. `storage.orderFolders.ensureNow` ("Create folders now") needs `files.manage`, has the `expensive` rate limit and is audited as `storage.order_folders.requested`. The order's file sync tab has the "Folders in Microsoft 365" section.
- **D5 Out of scope.** Bulk creation for existing orders, moving files out of `unphased`, changes to "Do not transfer", and Dropbox or Google Drive.
- **Tests** use `server/modules/storage/adapters/graphDriveFake.ts`. Tested against a local fake Microsoft Graph only; not verified against a real Microsoft 365 tenant.

## Increment 12: welcome wizard

The owner requested this on 2026-12-04 (message 42). The contract is [INCREMENT_12_CONTRACT.md](../engineering/INCREMENT_12_CONTRACT.md), with D1–D8, the security design review rulings and the screen-owner rulings. Migration `0012_increment_12` (`7f5eb3f`, 18 statements) is additive only. Code final at `273e70c`; merged to `main` as `ca204e7` through PR #37 on 2026-12-04.
<!-- Names confirmed by the owners' commits listed in STATUS.md. -->

- **Module.** `server/modules/onboarding` (integrations maintainer), `services.onboarding`, `appRouter.onboarding`.
  - **Capability.** `onboarding.manage`, for admins only. Step-up is checked inside `admin.publish` and `admin.setEnabled`.
  - **Tables.** `onboarding_wizard` (a singleton, `customer_welcome`), `onboarding_wizard_draft`, `onboarding_wizard_versions` (immutable, with `definition_sha256` and `require_repeat`) and `onboarding_progress` (unique per user and version).
  - **Compliance changes.** `policy_documents.kind` (`standard` | `custom_acceptance`), the `policy_acceptances.context` value `onboarding`, and the append-only table `policy_declines`.
  - **Alerts.** `OPS_ALERT_SOURCES` gains `onboarding`.
- **Definition.** `shared/onboardingWizard.ts`: `{ welcomeTitle, audience: all_customers | new_customers, steps }`, with at most 20 steps.
  - **Step types.** `info`, `mfa` (at most one), `policy`, `custom_acceptance`, and `automation` (at most 10, with 1–5 actions each).
  - **Order.** Only `info` may precede `mfa`.
  - **Policies.** Steps store policy IDs only, never text.
- **Transition.** `TRANSITION_STEPS` is `verify_email, mfa_challenge, enroll_mfa, acknowledge_recovery_codes, change_password, complete_onboarding, accept_policy`.
  - **Port.** `OnboardingPort.requiresOnboarding` and `hasPreMfaIntro` are fail-closed once mounted, and false under the host break-glass override `ONBOARDING_DISABLED=1` (`AppConfig.onboardingDisabled`, mirroring `POLICY_ENFORCEMENT_DISABLED`). `complete_onboarding` is in `OPS_WAIVABLE_STEPS`.
  - **Pre-MFA phase.** It writes nothing. At `enter`, slides before the `mfa` step are passed over only when the second factor was enrolled in the current session (derived on the server in the `enter` transaction, no client flag). Otherwise (factor already present, Entra-managed, or enrolled in an earlier session) they are ordinary active `info` steps; a slide may be seen twice in the cross-session case Active slides are served with `linksAsText: false` (contract amendment `5efdbb7`, runner `65915ff`). Slides are informational only and may rarely be missed or seen twice (for example after MFA enrolment from the Security page); anything a customer must confirm belongs in a `policy` or `custom_acceptance` step (security review, `02af3cc`). `/welcome` hosts `enroll_mfa` and `acknowledge_recovery_codes` when the wizard has an `mfa` step (`identity.me.welcomeHostsMfa`).
  - **Required when.** The wizard is enabled and published, the user is a customer, the audience matches, and there is no completed progress for a version ≥ `max(last_require_repeat_version, 1)`.
- **Runner** (`sessionProcedure`, `form_submission` rate limit). The procedures are `state` (read-only), `enter`, `advance`, `goBack` and `decline`.
  - **Writes.** They carry `{ wizardVersionPublicId, stepKey, expectedRowVersion }`, and `assertCurrentStepInTx` re-derives the step in the transaction.
  - **Lock order.** user row → wizard head → progress → policy rows.
  - **Errors** (`server/modules/onboarding/API.md` §6). `STEP_UP_REQUIRED`, `TRANSITION_STEP_NOT_AVAILABLE` (FORBIDDEN); `ONBOARDING_DRAFT_INVALID`, `ONBOARDING_BACK_NOT_ALLOWED`, `POLICY_PROOF_REQUIRED` (VALIDATION); `ONBOARDING_NOT_PUBLISHED`, `ONBOARDING_PUBLISHED_VERSION_BROKEN`, `ONBOARDING_DRAFT_CONFLICT`, `ONBOARDING_HEAD_CONFLICT`, `ONBOARDING_VERSION_CHANGED`, `ONBOARDING_STEP_CHANGED`, `POLICY_VERSION_CHANGED`, `ONBOARDING_POLICY_UNAVAILABLE` (CONFLICT); `ONBOARDING_VERSION_NOT_FOUND` (NOT_FOUND).
  - **Draft issues.** `ONBOARDING_ISSUE_CODES` in `shared/onboardingWizard.ts`: 18 errors (for example `STEP_BEFORE_MFA_FORBIDDEN`, `SLIDE_NON_HTTPS_LINK`, `POLICY_UNAVAILABLE`, `POLICY_KIND_MISMATCH`, `AUTOMATION_ACTION_INVALID`) and 2 warnings (`DUPLICATE_POLICY_STEP`, `AUTOMATIONS_ENGINE_DISABLED`).
- **Accept and decline.**
  - **Accept.** `compliance.policies.acceptOnboardingInTx` (context `onboarding`, log source "Welcome wizard"). A typed-name step is satisfied only by typed evidence.
  - **Decline.** `recordOnboardingDeclineInTx`, with one row per user, policy version and wizard version. With `end_session`, `identity.endSessionInTx` revokes only the initiating session, and the cookie is cleared, all in the same transaction. The public page is `/signed-out`, with fixed text per reason.
  - **Custom acceptances.** `kind = custom_acceptance` implies `requires_acceptance = false` and audience customer. They are hidden from every public, customer and gate path.
- **Automation.** The ports `validateEmbeddedActions`, `previewEmbeddedActions` and `enqueueEmbeddedActions` (engagement maintainer) are in `shared/onboardingActions.ts`.
  - **Actions offered.** `email.send_template`, `notification.send_in_app`, `dashboard.create_alert`, `support.create_ticket` and `webhook.enqueue_subscription`.
  - **Idempotency.** The key is `onb:v<version>:u<userId>:s:<stepKey>`.
  - **Main switch.** Runs are skipped with `automations_disabled` while `automations.enabled` is off.
  - **Triggers.** `onboarding.started|step_completed|completed|declined` (resourceType `user`).
  - **Client slots.** `OnboardingStepActionsSlot` and `MfaEnrolmentSlot` are in `client/src/app/slots.tsx`.
- **Lock-out protections.**
  - **Retire guard.** `getPolicyWizardUsage` backs it with `POLICY_IN_USE_BY_WELCOME_WIZARD`.
  - **Unavailable policy at run time.** The state becomes `blocked` with `ONBOARDING_POLICY_UNAVAILABLE`, plus one alert (source `onboarding`, severity `error`, "Welcome wizard blocked by unavailable policy", dedup key `onboarding:policy_unavailable:<wizardVersionNumber>:<policyPublicId>`). Transient errors are retryable and raise no alert.
  - **Enabling.** `setEnabled(true)` re-validates the published version.
  - **Preview.** It is inert.
- **Client.** The feature lives in `client/src/features/onboarding/`: `admin/` (recovery ops maintainer) and `customer/` (UI foundation maintainer). The shared form `PolicyStepReviewForm` is in `client/src/lib/agreementGate/` (compliance maintainer). No PostHog or Clarity loads on `/welcome`.
- **Audit.**
  - `onboarding.wizard.draft_saved|published|enabled|disabled`;
  - `onboarding.started|step_completed|completed|declined`;
  - `onboarding.session_ended`, `onboarding.step_blocked_unavailable`;
  - `onboarding.action_queued|action_skipped|action_completed|action_failed`;
  - `policy.declined`.

  They carry IDs, codes and counts, and the correlation ID is carried into action jobs.
- **Versions counts.** "Declined" is the number of customers whose progress on that version is currently declined, not the number of decline records; decline evidence stays in `policy_declines` and the audit log.
- **Trash.** Customer purge deletes `onboarding_progress` and `policy_declines`.

## Increment 14: company-branded e-mail

<!-- Names confirmed by the owners' commits listed in STATUS.md (increment 14). -->

Owner's message 46 ([contract](../engineering/INCREMENT_14_CONTRACT.md)). No migration. Landed so far: D2 (`9fd1e37`), D3 (`fa99049`), D4 (`897e4e3`, `72c46c5`), D5 (`3a25edc`), D8 (see below), D9 (`ae39969`), D6 (`27d2390`, `8938525`, `1f67536`), D7 (`adff841`, `6bbdb3d`, `2f7d003`), D11 (`8203aeb`, `229ef22`). A7 (`501a4a1`): the outgoing audit copy may carry the same inline logo; inline bytes never enter retention, capture or the outbox. A6: the SPA CSP allows exactly `frame-src <canonical origin>/api/mail/preview/`; the preview GET returns the same inert 404 for any failure; the hosted demo (header-carried auth) shows only the preview's plain-text part.

- **D1 One layout.** Applied as the last content step of `MailEngine.#deliver` (`server/modules/jobs/mail.ts`), after order context and the receipt link, to the message, the redacted audit copy, retained content, captured dev mail, `[TEST]` sends and template tests. The SMTP and Graph connection tests use the same renderer. Subjects unchanged.
- **D2 Setting (landed).** `jobs.mail.branding` (`shared/mailBranding.ts`, `mailBrandingSchema`, `MAIL_BRANDING_DEFAULT`): `enabled`, `headerStyle` (`navy` | `light`), `logoDelivery` (`linked` | `embedded` | `none`), `accentColor` (`#RRGGBB`, ≥ 4.5:1 against `#FFFFFF`; `contrastRatio`, `mailAccentIssue`), `fontFamily` (`brand` | `system`), `loadWebFont`, `showTagline`, `showPortalLink`, `supportEmail`, `footerNote` (≤ 300). Default enabled, navy, linked, `#137568`, brand font with Inter loaded. `writeCapability: mail.manage`, managed page `/admin/email-branding`, `exportable: true`.
- **D3 Renderer.** `renderBrandedMail` (`server/modules/mailTemplates/brandLayout.ts`): re-parses the sanitised body with the strict parser and writes inline styles from a fixed map; only `accentColor` and the two font stacks vary. 600 px presentation table, fluid to 320 px; `color-scheme` meta; logo `alt` = `BRAND.logoAccessibleName`; `MAIL_LOGO_CID` for embedded logos; `data:` logo in preview only. `<style>` is an enhancement only (`@font-face`, dark mode, small screens). Footer: legal name (bold), tagline, footer note, "Questions? Email <address>" (`mailto:`), "Open the ReadyPackets portal" (https origin only), "© <year> Ready Packets Consulting LLC. All rights reserved." Text part: original text, blank line, `-- `, legal name, then tagline / note / support line / `<origin>/` (no copyright). Samples (`bb77737`): `pnpm exec tsx scripts/dev/mail-samples.ts [--out <dir>] [--screenshots]` writes `<variant>.html`, `.txt` and `.nostyle.html` to the git-ignored `tmp/mail-samples/` (screenshots with `--screenshots`; `RP_CHROMIUM_PATH` selects Chromium). Non-https origin: wordmark "ReadyPackets™" text, no web font, no portal link; embedded logo still works. Throws above 512 KB HTML or 65,536 text characters. No tracking pixel, no per-recipient URL. A3: unwraps the delivery envelope by exact prefix/suffix (`unwrapDeliveryHtmlDocument`) and throws on mismatch. A5: canonical origin parsed with `URL` (https bare origin); a non-https origin gets no remote assets; asset URLs derived from `shared/brand.ts`; explicit `delivery` | `preview` mode, preview always inert; support address as a plain `mailto:`.
- **D4 Engine.** Branding read once per delivery; `inlineImages` (at most one PNG, 64 KB) never stored in the outbox or attachment store; embedded logo falls back to linked. A5: the message and the redacted copy are branded independently and each falls back to its own sanitised original; a failed mask drops the redacted copy as before. Inline image bytes, receipt variables and the PDF never enter the redacted copy, retention or capture (A1: capture keeps HTML in the existing encrypted envelope). Any failure sends unbranded and logs `mail.branding.fallback` (`MAIL_BRANDING_RENDER_FAILED`, `MAIL_BRANDING_TOO_LARGE`, `MAIL_BRANDING_LOGO_UNAVAILABLE`, `MAIL_BRANDING_SETTING_INVALID`). Procedures `jobs.mail.branding.preview({ branding, sample }) → { previewId, text }` (A5: POST mutation; frame loads `/api/mail/preview/<id>`) and `jobs.mail.branding.sendTest({ sample }) → { queued: true }` (subject `[TEST] ReadyPackets e-mail branding`; expensive budget plus `mail.branding.send_test:<userId>`)  (`mail.manage`; caller's own verified address, step-up, rate-limited; audit `mail.branding.test_sent`). `mail.branding.fallback` carries a fixed reason and identifiers only; no mail-centre marker. A4: the preview is stored briefly in memory, bound to the user and session, and loaded by the frame from `GET <preview path>/<id>` with its own CSP (`sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; …`).
- **D5 Transports** (`3a25edc`, `server/modules/integrations/mailBrandingTransport.ts`). SMTP inline `cid` attachment; Graph `fileAttachment` with `isInline`. A5: fixed cid, file name and MIME type; one bounded PNG; part and cid always together; nodemailer file and URL access stay disabled; Graph's final size cap also covers inline-only and test messages.
- **D6 Page.** `/admin/email-branding` (nav Integrations, `mail.manage`; `EmailBrandingPage.tsx`) with the shared `MailPreviewFrame` (`client/src/lib/mailPreview/`); template editor **Preview with sample data** uses the same frame.
- **D7 Template preview.** Branded with a `data:` logo, still inert.
- **D8 Assets.** A2: `/fonts/inter-{400,600,700}-v2026101502.woff2` are immutable with `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`; the two versioned 500×150 mail PNGs get CORP only; unversioned fonts and every other response unchanged. Not recorded as opens. Startup log line if the mail logo is missing. Landed: `cdf5eed`, `b908073` (`server/core/mailBrandAssets.ts`, `scripts/ci/assert-mail-brand-assets.sh`), `483bd8e`, `78d6fdd` (preview POST and `GET /api/mail/preview/<id>` must reach the same web process; `no-store`; preview IDs kept out of proxy logs in the Nginx and Caddy examples; [deploy/README.md](../../deploy/README.md#mail-previews-behind-a-proxy)).
- **D9 Audit** (`ae39969`). Setting change: `platform.setting.changed` (admin/update/`platform_setting`) with `setting_key`, `version`, `value_changed` only; no values or changed-field names (A5). Test: `mail.branding.test_sent` (job/create/mail), no attributes. Audit centre Area **E-mail branding** (`mail.branding.*` plus the setting change for `jobs.mail.branding`; last 30 days at most). SIEM forwards the same attributes. Log-only: `mail.branding.fallback` (`mailId`, `correlationId`, `template`, `reasonCode`) and `mail.branding.assets_unavailable` (`MAIL_BRANDING_LOGO_UNAVAILABLE`).

## Increment 13: default order folders

The owner requested this on 2026-12-04 (message 44): SharePoint should create the folders for each order automatically, and an admin section should let administrators add and remove folders and subfolders in the default set. The contract is [INCREMENT_13_CONTRACT.md](../engineering/INCREMENT_13_CONTRACT.md), with amendments A1 (storage rulings, `5893999`), A2 (security design review rulings, `e43cb6e`; A2 wins where they differ) and A3 (clarifications to A2, `a432c17`). Migration `0013_increment_13` (`d7c9de9`) is additive only: three statements (two `CREATE TABLE`, one `CREATE INDEX` on `storage_order_folder_sets` for the pending count). In progress on `feat/increment-13`.
<!-- Names confirmed by the owners' commits listed in STATUS.md (increment 13). -->

- **Before.** Increment 11 created only each phase's Document and Audio folders, only on destinations that already received order files, and existing orders only on their next change or with **Create folders now**.
- **D1 Template.** `shared/orderFolderTemplate.ts` (pure). `{ folders: OrderFolderTemplateNode[] }`, nodes `{ name, children }`, literal names only (`{` and `}` refused).
  - **Names.** One validator (`orderFolderNameIssue`) on what is stored and again on resolved segments. Names must already be NFC (the server refuses others; the page normalises). 1–80 characters, at most 120 UTF-8 bytes, trimmed, no trailing `.`; refused: empty, `.`, `..`, `/ \ % # : " < > ? * | { }`, any `\p{C}` character, and reserved names case-insensitively (device names with or without extension, `.lock`, `desktop.ini`, `~$` prefix, `_vti_` anywhere; the shared `reserved` rule of `shared/orderFileFolder.ts`).
  - **Caseless key.** `orderFolderNameKey` (locale-independent) for sibling uniqueness, de-duplication and the 80-level budget; the provider gets the NFC name as typed.
  - **Tree.** At most 4 levels and 60 folders.
  - **Exports.** `orderFolderTemplateSchema`, `validateOrderFolderTemplate` (codes `NAME_EMPTY`, `NAME_TOO_LONG`, `NAME_INVALID_CHARACTER`, `NAME_RESERVED`, `NAME_TRAILING`, `DUPLICATE_SIBLING`, `TOO_DEEP`, `TOO_MANY`), `flattenOrderFolderTemplate`, `parseOrderFolderOutline` (one path per line, at most 200 lines of 400 characters), `countOrderFolders`, and the constants `ORDER_FOLDER_TEMPLATE_MAX_DEPTH`, `ORDER_FOLDER_TEMPLATE_MAX_FOLDERS`, `ORDER_FOLDER_NAME_MAX`.
- **D2 Plan.** `resolveOrderFolderPlan(source, values, template?)`.
  - **Route A anchor.** `orderFolderBaseOf(source.template)`: the segments before the first `{phase}` or file token, which must contain `{order_ref}` (`{order_name}` alone is not enough; no fallback). Otherwise `templateBase: "missing"`: no template folder on route A, and on an extra destination nothing at all, not even workflow folders. Existing route A destinations keep their workflow folders. Default base `customers/{customer_ref}/orders/{order_ref}`.
  - **Route B.** Template paths go under the frozen `[customer_folder, order_number]` root; its order segment comes from the order reference (`managedOrderRootNames`), so it is a valid anchor (pinned by a test).
  - **Order and limits.** Workflow folders first, then template folders; one connection reached by several routes has its paths merged, de-duplicated and capped at 80 together; 8 segments per path; a path is dropped and counted when the configured root plus the resolved path exceeds 320 characters (the portal's own limit, not a promise about Microsoft's 400; a provider refusal is the terminal `PROVIDER_PATH_TOO_LONG`, no other target tried). A template path, or any path on an extra destination, whose first segment is `Forms` (any case) is dropped and counted. If `{order_ref}` does not survive sanitising unchanged, the base is `missing`.
  - **Golden tests.** With no template row, or an empty template and no extra destination, plan and hash are byte-identical to increment 11 for route A, route B and mixed fixtures. The hash covers only effective paths per destination.
- **D3 Storage.** Table `storage_order_folder_templates` (immutable versions, unique `version`, current = highest, newest 50 kept; no row = empty template; no seed row).
  - **Extra destinations** are an explicit approval: `extra_destinations: [{ connectionPublicId, destinationVersion }]` (at most 5). Save accepts a connection only if it passes the existing `order_files` assignment guard. `resolve()` includes it only while the live connection still passes and its `destinationVersion` matches; a retargeted connection is `needsReapproval` in `get`. Route label `order_folders`; folders only, never file copies. Existing worker fences apply unchanged: a removed approval stops a queued job (`DESTINATION_INACTIVE`, or `PLAN_CHANGED` if another route still applies). Stored with an approval generation. Errors: `CONFLICT` / `ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED` (a supplied `destinationVersion` no longer matches, e.g. retargeted since the page loaded) and `VALIDATION` / `ORDER_FOLDER_TEMPLATE_DESTINATION_INVALID` (missing, disabled, non-Microsoft or ineligible connection, or missing, duplicate or mismatched entries).
  - **tRPC** (`storage.manage`). `storage.orderFolderTemplate.get`; `save` → `{ version, changed }` (step-up, `mutation` rate limit, serialised; `ORDER_FOLDER_TEMPLATE_INVALID`, `CONFLICT` / `ORDER_FOLDER_TEMPLATE_CHANGED`; an identical template creates no version); `workflowFolders` (`storage.manage` plus the workflow designer list capability).
  - **Resolve.** `resolve()` loads the current template once per call in the same transaction. A changed template changes `plan_hash`; saving stages nothing by itself.
  - **Adapter.** Create-or-reuse one segment at a time under the configured root with `conflictBehavior: fail`; an existing non-folder item (file, shortcut, remote item) is a refusal with a fixed reason code. Parent ids are cached per job; segments are encoded once by the adapter. No database lock across a provider call.
  - **forOrder.** Adds `templateBase` per destination, and `paths` (at most 80, relative to the configured root, labelled "Planned folders") only for callers with `storage.manage`; otherwise `paths` is `null`. No provider URL, site, drive or item id.
  - **No names leave the page.** No folder name in audit, logs (including request logs and provider error bodies), alerts, job payloads or failure text; name fields carry the PostHog and Clarity masking attributes. Audit `storage.order_folder_template.updated` (`safeCounts: version, folders, added, removed, extra_destinations`).
- **D4 Bulk run.** `storage.orderFolders.bulkStart({ scope: open | all })` (step-up, `expensive`; returns the `bulkStatus` shape), `bulkStatus`, `bulkCancel({ runPublicId })` → `{ canceled }` (full live admin session, `storage.manage`, `mutation` rate limit, no step-up; compare-and-set on the run id and state). Orders ports `listOrderIdsForFolders` and `countOrderIdsForFolders` (`{ open, all }`, as of the start transaction).
  - **Table** `storage_order_folder_runs`, with `upper_order_id`, nullable `next_order_run_at` and a generated `running_slot` under a unique key, so one running run is enforced in the database; a second start is `CONFLICT` / `ORDER_FOLDERS_BULK_RUNNING`.
  - **Job** `storage.ensure_order_folders_bulk { runPublicId }`. Start pins the template version and an upper order-id watermark. Per order, one transaction: lock the order row, re-check live and in scope, lock the run row and check `running` and the job claim, then stage and advance; each order at most once per run; a run never moves an already queued job earlier.
  - **Template change.** If the current template version differs from the pinned one, the run ends `canceled` / `TEMPLATE_CHANGED`. Saving is never blocked by a run.
  - **Back-pressure.** Per-order jobs at most 12 per minute (`next_order_run_at`). With more than 30 `pending` ledger rows (including delayed and retrying work) the job stages nothing and re-enqueues in 60 s. No progress for 6 hours ends the run `failed` / `BULK_STALLED`; an internal error `failed` / `ORDER_FOLDERS_BULK_FAILED`; **Cancel** `canceled` / `ORDER_FOLDERS_BULK_CANCELED`. The two-jobs-at-once bound is per worker process; supported deployments run one.
  - **Audit** `storage.order_folders.bulk_requested` (`eligible`, attribute `scope`), `bulk_completed|bulk_canceled|bulk_failed` (`safeCounts: scanned, staged`).
- **D5 Console.** Page `/admin/storage/order-folders` (recovery ops maintainer): **Default folders** (tree editor, **Add several at once**), **Where folders are created** (order-file connections "included for every order", phase connections "included for orders whose workflow phase selects it", the rest selectable), **Existing orders**, **Folders your workflows create**. The tree editor uses nested lists and buttons, not an ARIA tree. The order page section (`OrderFoldersSection.tsx`, `6d82ba0`) gains the disclosure **Show/Hide planned folders (n)** (`storage.manage` only), the route "Order folders only: the folders are created here, no files are copied", two `templateBase: "missing"` sentences (default folders skipped; nothing created on an order-folders-only destination) and the plain text for `PROVIDER_PATH_TOO_LONG` (UI foundation maintainer).
- **D6 Workflows.** `orders.listWorkflowFolderSummaries(tx)`, exposed as `storage.orderFolderTemplate.workflowFolders`: per published workflow (at most 100), the storage folder base and each phase's Document and Audio folder.
- **D7 Out of scope.** Per-workflow templates, tokens in names, moving files into template folders, deleting or renaming in Microsoft 365, Dropbox and Google Drive, and restoring an earlier template from the page.
- **Tests** use `graphDriveFake`, including a provider error that echoes a folder name. Not verified against a real Microsoft 365 tenant.

## Increment 18: order flow, customer file removal, decision message, customer-ID folders

<!-- Facts from the merged code (1632e97), see STATUS.md (increment 18). -->

Owner's message 56 ([contract](../engineering/INCREMENT_18_CONTRACT.md)). Migration `0016_increment_18` (additive). Merged as PR #54 (`1632e97`).

- **Phase steps** (client): Questions → Upload documents → Record or upload audio → one last step, "Review and accept" or "Review and submit"; button wording from `stages.workspace.next` (`{ number, label, opensImmediately } | null`): "Continue to the next phase", "Submit phase N", "Finish order" only on the last phase. `REQUIREMENTS_UNMET` shows the missing items.
- **Customer removal** (`files.customerRemove`, `server/modules/files/customerRemoval.ts`): format 3 only; uploader only; current open phase; not files from an earlier submission or review; one transaction in the upload lock order; uniform `FILE_NOT_FOUND`; 20 per user per minute; 50 files or 2 GiB per order not yet purged; soft delete; cloud copies kept; records in `order_file_customer_removals`, deleted with file retention purge, order purge and customer erasure; audit `file.removed` with `removed_by: customer`.
- **Decision message:** optional plain-text `decisionMessage` per phase (≤ 1,000 characters, `shared/workflowStages.ts`); never in mail, notifications, audit or SIEM; workflow transfer format 5.
- **Customer-ID folders** (`orderStorageLayout` in `shared/orderFolderPlan.ts`): one tree `customers/<customer ID>/orders/<order reference>`; `storage_managed_order_roots.layout` (`legacy_name` | `customer_id`); reserved customer IDs refused (R26); admin switch `storage.fileSync.switchRootLayout` and paged `earlierRoots` behind fresh step-up; nothing in Microsoft 365 moved, renamed or deleted; no rolling upgrade with increment 17 processes.
- **Upgrading to increment 18 (operations):** `deploy/upgrade.sh` refuses to start while `job_runs` holds unresolved `unknown` attempts ("reconcile them in Administration -> Jobs (/admin/jobs) before upgrading"); nothing is changed. This is what stopped the owner's first increment 18 upgrade attempt (2026-12-10, owner-reported); reconcile first ([UPGRADE.md](../operations/UPGRADE.md#did-the-upgrade-apply)). Separately, run every `git` command for the root-owned `/opt/readypackets-src` with `sudo` (`TARGET_SHA=$(sudo git -C /opt/readypackets-src rev-parse HEAD)`). Without `sudo`, `TARGET_SHA` is empty and `deploy/upgrade.sh` exits 64 with its usage text, changing nothing. Check the result with `readlink -f /opt/readypackets/current` and `release.env`. The increment 18 customer changes apply only to orders on a phases (format 3) workflow version; an upgraded server gets no new default ([UPGRADE.md](../operations/UPGRADE.md#after-upgrading-to-increment-18)).
- **CI:** `scripts/ci/native-install-prepare.sh` exits 75 with "runner not usable" when only the runner's own `outbound-proxy` holds a port on a loopback address other than `127.0.0.1` (PR #56, `8f1464c6`).

## Increment 19: Open SharePoint folder link, flow order for older-format workflows

<!-- Facts from the code on feat/increment-19-sharepoint-folder-link, see STATUS.md (increment 19). -->

Owner's prompt of 2026-12-10, 8:05 PM EST ([contract](../engineering/INCREMENT_19_CONTRACT.md)). No migration. PR #58, merged as `aada543c` from head `e3916943`. The SIEM projection keeps `route` and `library_kind` to closed values (SX1, `e3916943`, `EXTERNAL_ENUM_VOCABULARIES` in `server/modules/audit/envelope.ts`).

- **Folder link (server, `server/modules/storage/orderFolderLinks.ts`):** `storage.orderFolders.links` (query, rate limit `api`) lists `{ targetId: "<connection>:<route>", connectionName, kind, route, primary, available, reasonCode }` per connection and route (`order_files`, `phase_files`, `order_folders`; at most 16) with no Graph call. `storage.orderFolders.openLink` (mutation, rate limit `expensive`) re-derives the target on the server, makes one read-only Graph lookup (`folderWebUrl` in the Graph drive adapter) and returns `{ url }` after `validateFolderLinkUrl` (`orderFolderLinkUrl.ts`: HTTPS, same host as the drive, `*.sharepoint.com` only, `-my` host for OneDrive only, below the drive's address). Admin or staff with `orders.read_all` and `files.manage`, live session with no pending step, `assertCanReadOrder`. Refusals: `STORAGE_FOLDER_LINK_*` reason codes as CONFLICT, BUSY as 429 with `retryAfterSeconds`, UNAVAILABLE as 503. Budgets: durable per user (`expensive`, key `storage-folder-link:u:<user>`), per connection in process (30, refilling 30 a minute), cool-down after a Graph 429/503 (Retry-After in digits, 5–300 s, default 30). The address is never stored, logged or audited; audit `storage.order_folder.link_issued` has `route` and `library_kind` only.
- **Folder link (client, `client/src/features/storage/OrderSharePointFolderLink.tsx`):** order header (primary target) and SharePoint sync tab (all targets); **Find SharePoint folder** → **Open SharePoint folder** (OneDrive wording for OneDrive) in a new tab, kept 5 minutes in memory only.
- **Older-format stages (`deriveStages` in `shared/workflowStages.ts`, `server/modules/orders/stages.ts`):** format 2 stages in order of first appearance in `states` (phase groups once, at their first status; loose statuses in place; a loose key equal to a phase key keeps the earlier order); derived `next` skips stages whose statuses are all terminal. Stored `progress_percent` for formats 1 and 2 is never lowered except by an audited administrator reopen (`stageRuntime.ts`); there is no one-off recalculation (lead ruling).

## Increment 20: interrupted housekeeping jobs, upgrade gate on small servers

<!-- Facts from the code on feat/increment-20-job-interruptions, see STATUS.md (increment 20). -->

Prompted by the owner's upgrade of 2026-12-11, which stopped at the unknown-jobs check ([contract](../engineering/INCREMENT_20_CONTRACT.md), [session log](../session-logs/2026-12-11-session-01.md)). No migration (17 migrations, `0000`–`0016`). PR #61.

- **Supersedable types (`server/modules/jobs/housekeeping.ts`):** `SUPERSEDABLE_SCHEDULED_TYPES` (ten scheduled database-only housekeeping types) and `SUPERSEDABLE_SCHEDULE_NAMES` (their ten schedule keys) are closed allow-lists; `GATED_SCHEDULED_TYPES` names the scheduled types that keep the gate on purpose (`backup.create`, `backup.verify`, `backup.retention.prune`, `files.retention`). A test (`housekeeping.test.ts`) checks against the real registrations that every scheduled type that is not retry-safe is on one of the two lists and none is on both.
- **Superseded rule (`#supersedes` in `server/modules/jobs/queue.ts`):** the attempt is scheduled (`schedule_key` set, not started by hand), its type is on the list, and the reason is one of `SUPERSEDABLE_REASONS` (worker stopped, lease expired, lease interrupted, settlement interrupted, handler interrupted). A handler throw counts only for a transient MySQL error (`isTransientDatabaseError`; the never-transient list is checked first) or, under R9b, when the signal was aborted by the engine (`EngineAbort`) and the thrown value is that claim's recorded abort error. The row is settled `failed` with `JOB_INTERRUPTED_SUPERSEDED` (label `JOB_INTERRUPTED_SUPERSEDED_LABEL` in `shared/jobInterruptions.ts`); no retry is scheduled. Everything else stays `unknown`.
- **Schedule attention (R12):** `jobs.admin.scheduleAttention` (query, jobs read permission) returns, per schedule with `ATTENTION_STREAK` (3) or more non-completing slots in a row, `scheduleName`, `jobType`, `streakLength` (capped at 1000), `since`, `lastReasonCode` and `latestJobPublicId`. Canceled slots are neutral. Client: `client/src/features/jobs/ScheduleAttentionCallouts.tsx` on Jobs and Maintenance.
- **Audit and SIEM (`server/modules/siem/catalogue.ts`):** category `job`: `job.interrupted.superseded`, `job.interrupted.superseded.ongoing` (at most once per schedule per `SUPERSEDED_SUMMARY_WINDOW_MS`, 60 minutes), `job.schedule.not_completing`, `job.schedule.recovered`. Keys: `job_type`, `schedule_key`, `original_reason`, `slot_epoch_s`, `attempt`, `superseded_count`, `streak_length`, all closed values or numbers.
- **Deploy (`deploy/lib.sh`, `deploy/upgrade.sh`):** `unknown_jobs_gate` runs before the build, after the build and after the services stop, and prints per-type counts (types outside `^[a-z0-9_.]{1,64}$` as `(unrecognised type)`). `build_priority_compute` and `build_priority_prepare` give the transient build unit `Nice=10`, `CPUWeight=20`, `IOWeight=20`, best-effort I/O priority 7, `OOMScoreAdjust=800`, and with swap `MemoryHigh`/`MemoryMax`; a preflight `systemd-run` falls back to the sandbox-only unit with one notice. One swap line; a low-memory warning when a new release is built. CI: `scripts/ci/build-unit-probe.sh` and the synthetic-row cases in `scripts/ci/native-install-upgrade.sh`.

## Increment 21: policy centre, order flow, workflow restore, file versions, customer menu

<!-- Facts from the code on feat/increment-21-policies-order-flow, see STATUS.md (increment 21). -->

Owner's requests in the session of 2026-12-20 ([contract](../engineering/INCREMENT_21_CONTRACT.md)). Migrations `0017`–`0019` (20 applied). Draft PR #66.

- **Order button (`customerOrderAction`, server-derived):** `start` | `continue` | `open` | `view`; only the order's owner gets `start`/`continue`; non-owner members and staff get `open` (or `view` when terminal). `orders.start({ orderId })` sets `orders.customer_started_at` once (owner only: `OWNER_ONLY` / `ORDER_OWNER_ONLY`; outsiders `NOT_FOUND`), audits `order.customer_started`, never changes status or version. Older orders count as started from customer submissions, Next, or a customer status change with a `from_status`.
- **Phases (`shared/workflowStages.ts`, `server/modules/orders/stages.ts`, `stageModel.ts`):** `completesOn: "customer"` (format 3 only); acceptance = existing `review_submission` task (present = team, absent = automatic); `STAGE_AUTO_ACCEPT_NO_TRANSITION`; exit guard `customerExitBlocked` refuses a customer non-cancel exit (`STAGE_SUBMIT_REQUIRED`, `STAGE_REVIEW_PENDING`), pinned versions included. Transitions carry `forward` and `forwardWording`; the client shows system wording for a single forward step. Progress stays below 100 % until the status is terminal.
- **Restore (`orders.admin.workflows.restoreVersion({ workflowId, versionId })`):** returns `{ draftId, rowVersion, restoredFromVersionNumber }`; draft `source: "copy"` with `restored_from_version_id`; audit `workflow.draft.changed` with `restored_from_version_number`.
- **File versions (`server/modules/files`):** table `order_file_customer_versions` (pointer per logical file, optimistic `version`); `customerVersionFilter` on every customer read path; upload and edit take `customerVersion` (`updated` | `original`) and `customerVersionLock` (required for `original`: `FILE_CUSTOMER_VERSION_LOCK_REQUIRED`); `files.setCustomerVersion`; event `file.customer_version.changed`.
- **Policies (`server/modules/compliance`, API.md §15):** `policies.admin.bulkPreview` / `bulkCreate` (50 files, 3 MiB text, drafts only); `policies.publicTerms` for slug `terms-of-use`; publish needs step-up; `policy_documents.stamp_accepted_copy`; `policy_accepted_copies` (encrypted copy, HMAC, `sequence`, `method`, unique (`acceptance_id`, `sequence`)), written in the same transaction as each signing event; `policies.myAcceptedCopy` (customer, latest only) and `acceptanceLog.acceptedCopy` (staff, history); integrity failure gives `ACCEPTED_COPY_INTEGRITY`, audit `policy.accepted_copy.integrity_failed`, then a `compliance` ops alert. Typed signatures must match the profile name (`SIGNER_NAME_MISMATCH`). Copies are not exported by portable transfer.
- **Settings:** `platform.presentation.customer_nav_hidden` (keys in `shared/customerNav.ts`; `orders`, `security`, `account_settings` locked, shown as My orders, Security and Settings with "Always shown"; public through `platform.bootstrap`; UI: Platform → Settings → tab Sign-in page (`/admin/settings/presentation`) → section Customer menu → **Save customer menu**); `platform.business_time_zone` (IANA, default UTC, step-up; UI: Platform → Settings (`/admin/settings`) → section General → row Business time zone → Edit → dialog "Edit Business time zone" → Save). Company legal name for stamps: Platform → Settings → section Compliance → row Company legal name → Edit → Save. Typed signature check: `compliance.signature_name_check` ("Typed signature name check"; `require` default, `warn`, `off`). Default hidden: `DEFAULT_CUSTOMER_NAV_HIDDEN = ["messages"]` (no saved row → Messages hidden; saved `[]` or a saved list kept). Hiding is cosmetic (`/messages` by link and the dashboard **Messages & support** card stay). Older-format (1/2) orders at a customer-decision status: derived stage `waitingOn: "status_action"` with the customer's choices (`customerChoicesFrom`), else `"team"` (pre-existing `null` dead end fixed in `86418850`).
- **CI (`.github/workflows/ci.yml`):** the client test step runs when the server test step has run, even if it failed (`if: !cancelled() && steps.server_tests.conclusion != 'skipped'`).

## Increment 22: bulk reconciliation of unknown-outcome jobs

<!-- Facts from the code on feat/increment-22-bulk-reconcile at 29f203dc, see STATUS.md (increment 22). -->

Owner's request in the session of 2026-12-21 ([contract](../engineering/INCREMENT_22_CONTRACT.md), [session log](../session-logs/2026-12-21-session-01.md)). No migration (20 migrations, `0000`–`0019`). PR #74.

- **Shared rule (`server/modules/jobs/admin.ts`):** `reconcileUnknownJob(tx, publicId, batchId?)` holds the lock, the state check, the update and the per-job audit event; `acknowledgeUnknown` (single) and `reconcileMany` (batch, one transaction per item) both call it. Outcomes: `reconciled`, `skipped_already_reconciled`, `skipped_not_unknown`, `not_found`, `failed`.
- **`jobs.admin.reconcileMany({ publicIds, confirmation: "RECONCILED", externalSystemsChecked })`:** `maintenance.manage` with step-up, checked once; `JOB_RECONCILE_BATCH_MAX` = 100; refusals `JOB_RECONCILE_BATCH_EMPTY`, `_TOO_LARGE`, `_DUPLICATE`, `_INVALID_ID`, `JOB_RECONCILE_ATTESTATION_REQUIRED` (an external-effect type without the tick), `AUDIT_UNAVAILABLE JOB_RECONCILE_SUMMARY_UNRECORDED` (with `batchId`). Returns `{ batchId, requestId, items, counts }`; `requestId` comes from the request context and is the operator's audit reference.
- **`jobs.admin.awaitingReconciliation({ type? })`** (`jobs.read`): `{ total, byType[{ type, count, externalEffect }], jobs (oldest first, at most 100), truncated, batchMax }`, with the upgrade gate's predicate (`state = 'unknown' AND reconciled_at IS NULL`). `externalEffect` is "type not in `SUPERSEDABLE_SCHEDULED_TYPES`". `jobs.admin.list` gains `unreconciledOnly`.
- **Audit and SIEM:** `job.unknown.acknowledged` per reconciled job (plus `batch_id`, `job_type` from a batch) and one `job.unknown.batch_reconciled` summary per request (`external_systems_checked`, outcome counts, `external_effect`, `housekeeping`). `batch_id` is never forwarded. Failed items log one warning without message text (`db_error_code` only for `^ER_[A-Z0-9_]{1,60}$`).
- **Client (`client/src/features/jobs/`):** `JobsPage.tsx` (filter, selection, cap notice, reconciliation state inside the Status cell), `BulkReconcileDialog.tsx` (per-type groups, tick box, typed word, result with **Audit reference** linking to `/admin/audit?correlationId=<requestId>`), `MaintenancePage.tsx` (link when jobs await reconciliation).
- **Unchanged:** `deploy/upgrade.sh` and its gate, the single action, and nothing is re-run, retried or resent.
- **Database driver:** `mysql2` is pinned to exactly `3.25.0` in `package.json` (PR #76, advisory GHSA-f763-mv98-7rv9). `3.26.0` and later need an opt-in to retrieve the server's RSA public key without TLS, which breaks non-TLS connections such as the test database; see STATUS L-D2 before changing it. Installer-made installations connect with `tls=required` and accounts `REQUIRE SSL`.

## Increment 28: customer workspace, dashboard and orders list

Owner's request in the workflow and order programme ([contract](../engineering/INCREMENT_28_CONTRACT.md) Revision 6; PR #112, merged to `main` on 2026-12-25 as `14d51ec4`, parents `fe3e5c5b` + `baacd27d`, tree `b551f505`). Zero database migrations; schema stays at 24 migrations (`0000`–`0023`).

- **Server API delta (`server/modules/orders/orderService.ts`, `requirements.ts`, `router.ts`):** `orders.dashboardSummary` (`api` rate limit; returns `activeCount`, `completedCount`, `needsAttentionCount`, `capped` and `upNext` scoped to the caller's authorised orders, with a 500-active-order evaluation ceiling `DASHBOARD_ACTIVE_CEILING` so accounts above 500 active orders set `capped: true` and show `500+` on the dashboard, `N-28x`); optional `bucket` filter (`all`, `active`, `needs_attention`, `completed`, `canceled`) and `api` rate limit on `orders.list`; customer action-needed notices and e-mails link directly to `/orders/:publicId/tasks` (`N-28j`).
- **Customer dashboard and lists (`client/src/features/dashboard/pages/CustomerHomePage.tsx`, `client/src/features/orders/pages/OrdersListPage.tsx`, `client/src/features/engagement/pages/CustomerMessagesPage.tsx`):** customer dashboard filters the legacy `engagement.customer_overview` widget key (`G1`), shows summary cards (`activeCount`, `completedCount`, `needsAttentionCount`, showing `500+` when `capped` is true, plus `Unread messages` for customer viewers only per `L-28n`), an `upNext` card with fixed action verbs, and recent orders; `/orders` adds status bucket chips backed by `orders.list` (`bucket`); `/messages` row actions carry unique accessible names per conversation.
- **Customer order workspace (`client/src/features/orders/workspace/`):** `/orders/:orderId` and `/orders/:orderId/:tab?` present six always-visible tabs (`Overview`, `Your tasks`, `Files`, `Messages`, along with `Questions & answers` and `Activity`) plus preserved sub-routes (`/invoices`, `/sharing`, `/refund`, `/acceptances`), a server-owned phase stepper (`OrderPhaseStepper`), a single lifted `orders.stages.workspace` query (`E5`), a shared `resolveOrderCustomerActionState` helper driving both the `Your tasks` badge and `OrderNextActionBanner` (`G2`, `G8`, `R4`; `"Order complete"` gated on `order.statusKind === "terminal"` after workspace load, never progress percent), calm read-only states for Viewers and Contributors (`N-28w`, `LD-28-1`, `G3`, `G7`, `G11`, `R3`), header `CustomerOrderActionButton` navigation and `#order-wizard-anchor` focus across tabs and sub-routes (`G10`), scrollable 44 px narrow tabs via `RouteTabs` `narrowMode="scroll"` (`G5`, `R1`), mobile quick-action shortcuts (`E4`), unknown-tab fallback (`N-28c`), legacy `#order-wizard-anchor` normalization (`G6`), phase-name headings without index prefixes (`Q1`), and 44 px minimum touch targets on account action buttons and standalone customer links (`G4`, `G9`; shared `Breadcrumbs` and `RouteTabs` 36×44 px scroll buttons deferred under `R2`/`G12` to `N-28z`).
- **Deferred follow-ups:** `N-28y` (separate server field for non-owner waiting reason in increments 30/33), `N-28z` (shared `Breadcrumbs` 44 px touch targets and `RouteTabs` `"Scroll tabs left"` / `"Scroll tabs right"` 36×44 px buttons at 320 px), and `N-28aa` (gate order message composer on server `canPost` instead of `accessRole`).
- **Unchanged:** database schema, workflow definitions, staff/admin console order workspace, and authorisation boundaries (Viewers never receive payment or mutation affordances).

## Increment 26: workflow clean-up, cloning, phase questions, customer upload button, folder switches

<!-- Facts from the code and docs/engineering/INCREMENT_26_CONTRACT.md (r2.5) on feat/increment-26-workflow-cleanup at ea765c73; see STATUS.md (increment 26). -->

Owner's request in the session of 2026-12-23 ([contract](../engineering/INCREMENT_26_CONTRACT.md), [session log](../session-logs/2026-12-23-session-01.md)). Migration `0022_increment_26` (additive, `order_questions`: `template_key`, nullable `asked_by_user_id`, unique `order_questions_template_uq`): 23 migrations (`0000`–`0022`). PR #80, merged to `main` as `b43d2933`. Merged before increment 25, which renumbers its own migration to `0023` when it merges.

- **W1 status removal (`client/src/features/orders/pages/workflows/RemoveStatusDialog.tsx`, `model.ts`, `WorkflowDesignerPage.tsx`):** one dialog from the Statuses step, the canvas and the Phases tab's unused-statuses card; Remove all references or Remap to another status across `states`, `transitions`, `acceptanceGates[].point.stepKey`, `stages[].statusKeys`, `stages[].stageActions.setStatusKey` and the layout; drafts only, saved through `drafts.save` (server validation shown verbatim). `workflow.draft.changed` carries `safeCounts.acceptance_gates_removed`, computed on the server. Status catalogue usage adds `blockingDrafts` (up to 20, `{ publicId, name }`) only for `includeUsage` callers with `workflows.manage` (`statusCatalog.ts`).
- **W2:** acknowledgement textarea 6 rows and resizable; full-width acceptance choice with row targets; `min-h-11` on every phase editor control.
- **W3 cloning (`server/modules/orders/workflows.ts`, `CloneWorkflowDialog.tsx`):** `drafts.create` with `from: "copy"` takes `copyVersionId` or `copyDraftId` (new draft of a new workflow, never default, never published); `COPY_SOURCE_CONFLICT`, `COPY_DRAFT_WITH_WORKFLOW`, `COPY_VERSION_REQUIRED`; the source draft is parsed through the draft schema. `workflow.draft.changed` (`action: "create"`) carries `source_draft_public_id` or `source_version_public_id`.
- **W4 phase questions (`shared/workflowStages.ts`, `server/modules/orders/questions.ts`, `PhaseQuestionsSection.tsx`):** `stage.questions` (≤ 20, key `^[a-z0-9][a-z0-9_-]{0,47}$`, plain-text prompt 1–2,000 characters, bidi override and isolate controls refused for template prompts only, `required` default `false`); `STAGE_QUESTION_KEY_DUPLICATE`, `STAGE_QUESTIONS_ACTION_OFF`; empty arrays normalised away. `applyPhaseTemplatesInTx` runs in the order-locked transaction on create, portable import, transition, review with changes requested and reopen, only for an open or reopened, non-locked, non-canceled current phase (`isCanceledStatus`, N-26y); duplicates are detected only by `ER_DUP_ENTRY` on `order_questions_template_uq`, anything else rolls back. One `insertOrderRowInTx` writes `orders` (single-writer static scan, limits in N-26z). No per-question notifications; the 40 cap counts ad-hoc questions only (60 per phase). `StaffQuestion.askedBy` (`workflow` or `staff`) and `templateKey`; `CustomerQuestion` carries no asker. SIEM `order.questions.phase_applied` (system actor; `stage_key`, `workflow_version_number`, `trigger`; counts `applied`, `skipped`; no prompt text).
- **C1 (`server/modules/orders/stages.ts`, `PhaseWizard.tsx`):** one predicate (`customerUploadDenial`) for upload admission and `StageWorkspaceStage.canUploadDocument`; the client shows **Upload a response** only from that flag.
- **S1 (`shared/orderStageFileSync.ts`, `shared/orderFolderPlan.ts`, `phaseSlots.tsx`):** `folders.createDocuments` / `createAudio`, stored only when `false` (the server strips `true`); the folder plan skips switched-off phase folders, the order root anchor is always created, folders are made lazily on first file and never deleted.
- **Workflow transfer:** format version 6 only when a phase has questions or a switched-off folder; readable versions 1–6; those fields in a file stamped below 6 are `PACKAGE_INVALID`; imports validate questions with the designer rules.
- **Clicked-pass fixes (engineer-reported; retested by the tester on `cc0e0730`):** publishing or validating a draft whose Start status is in the canceled or done category is refused, and the remove dialog does not offer such a status as the Start replacement (D1); markup in question prompts, draft labels and hints and workflow names is refused when entered, so a published version always round-trips through export and import (D2); the designer's folder summary follows the same phase folder switches as the order folder plan (D3); accessible names, focus return after dialogs and hint wording (D5–D7 rounds).
- **Unchanged:** existing workflow definitions, digests and v5 exports; orders stay pinned to their workflow version; `order_questions` is still excluded from portable export.

## Increment 24: choose records from tables, workflow export controls, encrypted configuration files

<!-- Facts from the code and docs/engineering/INCREMENT_24_CONTRACT.md (r3.1, "Deviations and clarifications" D1–D11) on feat/increment-24-portable-selection-config; see STATUS.md (increment 24). -->

Owner's request in the session of 2026-12-22 ([contract](../engineering/INCREMENT_24_CONTRACT.md), [session log](../session-logs/2026-12-21-session-01.md)). Migration `0021_increment_24` (additive, `records` added to `portable_exports.selection`): 22 migrations (`0000`–`0021`). PR #77.

- **Selection (`server/modules/portable/selection.ts`, `identity/admin.ts`, `orders/portableSelection.ts`):** `portable.admin.selection.customers` / `.orders` (paged, same matcher as the export, no step-up, need `customers.read_all` / `orders.read_all`, refusals audited as `portable.authorization.denied`) and `portable.admin.selection.preview` (expensive rate limit; server-side counts and a 64-hex token bound to the matching set and the order filter's dates). Export selection `kind: "records"` takes per kind either `ids` (1–500) or `filter` + `expectedCount` (≤ 500) + `token`; a changed set is refused. Order group closure and union with the owners; pre-flight caps (10,000 records per kind, 1,500 file versions, 128 MiB per file, 192 MiB total); `TOO_BROAD` at a 20,000-row scan (`rawBudget`, test seam D10). Every portable export needs `customers.read_all` and `orders.read_all` besides `portable.export` (`transferPolicy.ts`, D8). Package format 3 unchanged.
- **Workflow export (`orders/workflowTransferService.ts`, `shared/capabilities.ts`):** `workflows.export` joins the step-up set; expensive rate limit; refused while jobs drain.
- **Configuration v2 (`server/modules/platform/configTransfer.ts`, `configTransferPolicy.ts`, `configImportHooks.ts`):** `platform.admin.config.categories`, `.export`, `.importPreview`, `.importApply`. The whole document is encrypted (scrypt, AES-256-GCM) under a 16–512-character passphrase, at most 240 KiB, keys and values only; category, label and checks come from the importing installation. Owner import hooks (SMTP, Microsoft Graph, Stripe, off-site backup, Files, attention alerts) apply the owner page's rules with an optional `prepare` step outside the transaction (D4); the registry is emptied per platform module (D5). Access-critical keys need `confirmAccessCritical`; apply is bound to the preview digest. Version 1: signed, secret-free files import (connection keys through the hooks, D1); checksum-only or secret-bearing files are `CONFIG_FORMAT_UNSUPPORTED`. Files are passphrase-bound, not installation-bound.
- **Settings path (`platform/settingsRegistry.ts`, `settingsStore.ts`, `router.ts`):** owner-managed keys are refused on every generic write (`SETTING_OWNER_MANAGED`); other keys with an owner page need that page's capability (`settingWriteGuard`).
- **Audit and SIEM (`server/modules/siem/catalogue.ts`, `projection.ts`):** `portable.selection.searched`, `portable.selection.previewed`, `portable.export.refused` (reason and limit name), `platform.config.exported`, `platform.config.import.previewed`, `platform.config.imported`, `platform.config.import.refused`; never search text, IDs or setting values. Router refusals stay `authz.access.denied` / `authz.step_up.required` (D9).
- **Client:** `/admin/portable` tabs **Business records**, **Workflows**, **Configuration** (`Transfers.tsx`, `SelectionPickers.tsx`, `WorkflowsTransferTab.tsx`, `ConfigurationTransferTab.tsx`); `/admin/settings/transfer` redirects to the Configuration tab.
- **Unchanged:** manual entry of up to 100 public IDs, the workflow file format, the package format; configuration files never carry secrets.

## Increment 23: customers choose and change their own sign-in verification method

<!-- Facts from the code on feat/increment-23-mfa-self-choice, at b7f9e28e, see STATUS.md (increment 23). -->

Owner's request in the session of 2026-12-21 ([contract](../engineering/INCREMENT_23_CONTRACT.md), [session log](../session-logs/2026-12-21-session-01.md)). Migration `0020_increment_23` (additive): 21 migrations (`0000`–`0020`). PR #75.

- **Settings (`server/modules/identity/settings.ts`, `mfaMethod.ts`):** S1 `identity.mfa.default_method.customer` gains `choose`; S2 `identity.mfa.customer_methods` (must contain `authenticator`, else `AUTHENTICATOR_ALWAYS_ALLOWED`); S3 `identity.mfa.customer_self_change` (default `false`). Owner-write-only, strong step-up, not exportable. `identity.admin.mfaDefault.get/set` returns `notices` (`CHOICE_SINGLE_METHOD`, `EMAIL_MAIL_NOT_READY`, `SELF_CHANGE_NOTHING_TO_SWITCH`) and `customersWaitingToChoose` (a count).
- **First sign-in:** `TransitionStep` `choose_mfa_method` (after `verify_email`, client route `/mfa/choose`). While `users.mfa_choice_pending_since` is set the stored method stays `authenticator`; the session's `first_choice` pending value decides the session-effective method (`sessionEffectiveMethod` in `shared/mfaMethod.ts`). The choice is recorded only in the transaction of the first successful proof (`commitChosenMethodInTx`). `both` is never offered at this step.
- **Self-service (`server/modules/assurance/factors.ts`, `methodChange.ts`):** `beginMfaMethodChange`, `cancelMfaMethodChange`, `commitMfaMethodChange`, `sendEmailCode({ purpose: "method_change" })`; step-up factor family from `user_sessions.step_up_factor`; proof of the new factor before commit; `applyMethodChangeInTx` is the one write shared with the administrator path; other sessions revoked, current one rotated with unchanged sign-in time and absolute expiry. At most 3 commits per rolling 24 h (`assurance_accounts.mfa_self_change_times`); cooling `users.mfa_change_cooling_until`, stamped by `identity.mfa.stampChangeCoolingInTx` on password reset/change, administrator password replacement and **Reset MFA**. Any future e-mail address change path must call it.
- **Administrator data:** `assurance.admin.getMfaMethod` gains `choicePending` and `lastChange` (`assurance_accounts.mfa_method_changed_at`, `mfa_method_change_source`; NULL for accounts not changed since `0020`).
- **Mail and audit:** mandatory templates `auth.mfa_method_chosen` and `auth.mfa_method_changed` (no code, no token link), in-app kinds `security.mfa_method_chosen` and `security.mfa_method_changed`. Audit events `auth.mfa_method.*` (choice and self-change) and `admin.settings.mfa_customer_methods_changed`, `admin.settings.mfa_self_change_changed`, all in the SIEM catalogue.
- **Unchanged:** staff and administrators are administrator-set; administrators never use e-mail codes; the 17-R20 marker still blocks promotion; the administrator's change still revokes every session.

## Deployment profiles

| Profile | Purpose | Session transport | Routing |
| --- | --- | --- | --- |
| `production` | my.readypackets.com | `__Host-` Secure HttpOnly SameSite=Strict cookie + CSRF token | path |
| `development` | local work | cookie (unprefixed on plain http) | path |
| `test` | automated tests | cookie | path |
| `preview` | sandboxed demo only; refused on readypackets.com origins | in-memory header token | hash |

## Status

See `docs/application-context/STATUS.md` for what is implemented, verified, and outstanding.
