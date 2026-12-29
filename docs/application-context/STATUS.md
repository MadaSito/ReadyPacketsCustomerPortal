# ReadyPackets Portal — Status

Last updated: 2026-12-25 (merges: early-UTC docs record PR #108 as `4ca4b7d9`, pre-flight retry newest-run guard PR #113 as `769d5763`, native-install cancel diagnostics and runner apt limits PR #114 as `d36e1bf6`, second automatic pre-flight retry and digit-only job ID guard PR #115 as `fe3e5c5b`, and increment 28 customer workspace overhaul PR #112 as `14d51ec4`; `main` is at `14d51ec473f1485dc2100737271f4bebf7d07be6`, zero new migrations, 24 migrations `0000`–`0023`). Earlier: 2026-12-25 (early UTC merges: evening docs record PR #105 as `5fcb284c`, CI pre-flight retry log-fetch fix and offline harness PR #107 as `bd8178df`, workflow and order programme map PR #84 as `0450e8f9`, increment 28 contract PR #85 as `07badda1`, role-label guard tidy and test clean-up PR #109 as `33e7300a`, `L-25aq` expiry-notice wait fix PR #110 as `78318e4f`, container pre-flight retry PR #111 as `f82f32aa`; `main` is at `f82f32aaaa2d286369e9dc5061a181baf2714334`). Earlier: 2026-12-24 (evening merges: factory reset follow-ups PR #102 as `9a985f5e`, Markdown label clean-up PR #103 as `60e4bf90`, CI pre-flight retry PR #104 as `dbb51c36`, code-comment label sweep and role-label CI guard PR #106 as `dfa32b8f`; `main` is at `dfa32b8f`). Earlier: 2026-12-24 (increment 25, factory reset, merged to `main` as `9818d2ba` through PR #78; `main` is at `9818d2ba`). Earlier: 2026-12-23 (increment 26 merge record merged as `662d75ee` through PR #86; audit digest fix L-A2 merged as `242fa6b5` through PR #89; P101 and P201 gates merged as `a92c3677` through PR #88; two synthetic increment 27 test fingerprints added to the secret-scanning ignore list as `ff10bb96` through PR #90; runner port check wait L-CI4 merged as `f56ede34` through PR #92; `main` is at `f56ede34`). Earlier: 2026-12-23 (increment 26, workflow clean-up, cloning, phase questions, customer upload button and phase folder switches, built on `feat/increment-26-workflow-cleanup`, merged to `main` as `b43d2933` through PR #80; increment 27 contract, docs only, merged as `4f7abe97` through PR #83; `main` is at `4f7abe97`). Earlier: 2026-12-23 (increment 26 built on PR #80; increment 24 merged to `main` as `485a29a1` through PR #77; `main` is at `485a29a1`). Earlier: 2026-12-22 (increment 24, choose records from tables, workflow export controls and encrypted configuration files, built on `feat/increment-24-portable-selection-config`, PR #77; increment 23 merged to `main` as `565be7d2` through PR #75; runner checks L-CI1 and L-CI2 merged as `7580adb5` through PR #79; native upgrade job on x64 and arm64 (L-CI3) merged as `cd42b6e2` through PR #81; `main` is at `cd42b6e2`). Earlier: 2026-12-22 (increment 22, bulk reconciliation of unknown-outcome jobs, built on `feat/increment-22-bulk-reconcile`, PR #74; `mysql2` held at exactly `3.25.0`, merged to `main` as `76d2dd2f` through PR #76; `main` is at `76d2dd2f`). Earlier: 2026-12-20 (mobile design documents, docs only, merged to `main` as `1db2cd3b` through PR #68; `main` is at `1db2cd3b`). Earlier: 2026-12-20 (increment 21, policy centre, clearer order flow, workflow restore, file versions and customer menu, built on `feat/increment-21-policies-order-flow`, merged to `main` as `964e31d5` through PR #66; `main` is at `964e31d5`). Earlier: 2026-12-11 (increment 20, interrupted housekeeping jobs and the upgrade gate, merged to `main` as `b4d7b86c` through PR #61; `main` is at `b4d7b86c`). Earlier: 2026-12-10 (increment 19, Open SharePoint folder link and flow order for older-format workflows, merged to `main` as `aada543c` through PR #58; merge record PR #59 as `7ebd6530`; promo-code test fix PR #60 as `03d72307`); 2026-12-09 (increment 17, e-mail codes as a second factor, merged to `main` as `4be7480` through PR #51; increment 16, customer ID built from the name, merged to `main` as `345a412` through PR #49; increment 07 merged to `main` as `c337492` through PR #16; fix pack 07.1 merged as `547a31d` through PR #19; fix pack 07.2 merged as `762ea41` through PR #21; increment 08 merged as `1587d11` through PR #23; increment 09 merged to `main` as `5e45745` through PR #25 on 2026-11-28; `main` is at `5e45745`; increment 09 merge record merged as `253578f` through PR #26; increment 10 merged through PR #27; increment 10.1 merged as `143fb0a` through PR #29; `main` is at `8c34be0`; increment 11 merged as `b089b5d` through PR #35 on 2026-12-04; increment 12 (welcome wizard) merged as `ca204e7` through PR #37 on 2026-12-04; `main` is at `ca204e7`; increment 12 merge record merged through PR #38; `main` is at `7d542b5`; increment 13 (default order folders) merged as `2929b71` through PR #39 on 2026-12-04; `main` is at `2929b71`; increment 14 (company-branded e-mail) merged as `761a8ea` through PR #41 on 2026-12-05; `main` is at `761a8ea`; increment 14 merge record merged as `e5fdb55` through PR #42; increment 15, first pull request (order files visible through the flow) merged as `fa4a186` through PR #43 on 2026-12-05; increment 15, second pull request (SharePoint sync tab) merged as `38ecc3d` through PR #45 on 2026-12-05; `main` is at `38ecc3d`). Keep this file current; it is the honest state of the build,
not a certification. "Verified" below means the integrator ran the check and saw the result. Anything not
listed under "Verified" has not been proven and must not be described as working in production.

## Implemented

| Area | What exists | Where |
| --- | --- | --- |
| Identity | local accounts, Argon2id passwords, invitation and reset flows, sessions with idle and absolute limits, session list and revocation, staff administration | `server/modules/identity`, `client/src/features/{auth,identity}` |
| Assurance (MFA) | mandatory TOTP enrolment, recovery codes, passkeys (WebAuthn), step-up for sensitive actions and sensitive admin reads | `server/modules/assurance`, `client/src/features/assurance` |
| HTTP edge | host allow-list, security headers and CSP, cookie session + CSRF, layered rate limiting, batch and URL limits, safe error mapping | `server/http`, `server/security`, `shared/apiLimits.ts` |
| Orders | catalog, workflows (with archive, restore, and permanent delete-if-unused behind step-up, migration `0026`), order wizard, status transitions with notes, locks, reference change with history, reassignment, sharing; admin-created order payment choices (`decide_later`, `invoice_customer`, `paid_outside`, `no_charge`), automatic phase completion percentage (capped at 99% before `done`, delayed jobs fenced by `completionRevision`), and console workflow version label (increments 28.6–28.7) | `server/modules/orders`, `client/src/features/orders` |
| Files | quarantined upload, type rules (with custom opaque document extensions), per-file locking on phase submission with manual lock/unlock and staff file history (increment 28.5, migration `0024`), storage outside the web root, authorised download, retention | `server/modules/files`, `client/src/features/files` |
| Engagement | order messages, support tickets and queue, notifications, global search (customer and console) | `server/modules/engagement`, `client/src/features/engagement` |
| Compliance | policies with versioned acceptance, intake questionnaires, invoices with PDF, manual payment recording (step-up) | `server/modules/compliance`, `client/src/features/compliance` |
| Audit | append-only audit events with correlation ids, hash chain with checkpoints, audit center (filters, saved views, cases, exports, integrity, retention) | `server/modules/audit`, `client/src/features/audit` |
| SIEM | destinations (syslog over TLS per RFC 5425, HTTPS collectors), queue, retries, dead letters, health view | `server/modules/siem`, `client/src/features/siem` |
| Logging | structured JSON logs with redaction, request / trace / correlation ids on every line | `server/observability`, `docs/operations/LOGGING_AND_AUDIT.md` |
| Jobs and mail | fenced job queue, scheduled jobs, mail outbox (held when SMTP is not configured), admin controls | `server/modules/jobs`, `client/src/features/jobs` |
| Platform | health, setup checklist, settings, admin overview widgets | `server/modules/platform`, `client/src/features/{platform,dashboard}` |
| Portable data | vendor-neutral export/import package, verifier CLI, reference importer | `portable/`, `server/modules/portable` |
| Backup | encrypted backups, offline `.rpbk` restore by operator CLI only | `server/modules/backup`, `docs/operations/BACKUP_AND_RESTORE.md` |
| Integrations | PostHog and Microsoft Clarity (configurable project id, consent-gated, off by default); Microsoft Graph (mail, SharePoint, OneDrive) and outbound allow-list presets (increment 03); hosted Stripe / Square checkout lives in `payments` (increment 04) | `server/modules/integrations`, `client/src/features/integrations` |
| UI | design system on the brand kit, light/dark/system themes, customer shell with mobile tab bar, console shell, installable PWA shell with offline page | `client/src/{ui,app,styles}`, `client/public` |
| Deployment | native auto-install on fresh Ubuntu 26.04 (prerequisites, optional swap, fixed host and optional alias, switchable certificate mode, one-time temporary admin password display, offerings); manual install on Ubuntu 24.04/26.04; upgrade and deactivation; Docker Compose for evaluation | `deploy/auto-install.sh`, `deploy/install.sh`, `deploy/nginx/*.conf.template`, `deploy/docker/`, `docs/operations/AUTO_INSTALL.md`, `.github/workflows/native-install.yml` |
| Offerings catalog (increment 02) | Master Offerings Matrix v3.0 as owner-controlled data (`data/catalog/readypackets-offerings-v3.0.json`, 18 products = Packets 1–6 × Basic / Standard / Premium, 112 deliverables), audited `ops:catalog-import`, one tier per packet, server-quoted totals, bundle rule (15% when all six packets are in one order), packet picker in the order wizard, tier / outcome / timeline / deliverables on orders | `data/catalog`, `scripts/ops/catalog*`, `server/modules/orders`, `client/src/features/orders` |
| Production pipeline (increment 02; increment 28.8) | manual, auto-queued, and override-started Phase I (P101) and Phase II (P201) webhook triggers from the console order page, exact field set (both P101 and P201 append `order_date` from `orders.created_at` in ISO 8601 UTC and trimmed `project_name` from `orders.project_name`; P301/P401 stay `customer_id`, `order_id`, `run_mode`), encrypted outbox with fenced retries and reconciliation (pre-upgrade snapshotted runs resend as stored), destination pinning, pre-send order revalidation, admin settings behind step-up, dispatch list; disabled until configured | `server/modules/integrations/production`, `client/src/features/integrations/production`, `docs/integrations/PRODUCTION_WEBHOOKS.md` |
| E-mail delivery (increment 03) | sender and reply-to, audit copy mailbox, SMTP and Microsoft Graph transports with primary / secondary routing, optional encrypted retention of sent content with "View message", form-based configuration | `server/modules/jobs` (mail), `server/modules/integrations/graph`, `client/src/features/mail` |
| E-mail templates (increment 03) | system and custom templates, rich HTML or plain text, declared placeholders, own HTML sanitizer, versions, inert preview, test send | `server/modules/mailTemplates`, `client/src/features/mailTemplates` |
| Settings forms (increment 03) | every setting editable through a generated form; JSON editor kept as a second tab | `client/src/features/platform` |
| Workflow designer (increment 03) | wizard and canvas over one draft, validation, "Tidy layout", versioned publish (existing orders keep their version) | `server/modules/orders`, `client/src/features/orders/pages/workflows` |
| Automations (increment 03) | event / schedule / manual triggers, conditions, actions (templated e-mail, in-app notice, webhook), wizard and canvas, test without sending, run history, portal-wide switch and limits; off by default | `server/modules/automations`, `client/src/features/automations` |
| Entra ID single sign-on (increment 03) | OpenID Connect against one tenant, "Sign in with SSO" button when enabled, linking, optional first-sign-in provisioning (never administrators), local break-glass for administrators, `recover-admin` host command | `server/modules/identity/sso`, `client/src/features/identity/sso`, `scripts/ops/recover-admin.ts` |
| Storage connections (increment 03) | Amazon S3, Wasabi, Backblaze B2, custom S3, Azure Blob, Dropbox, Google Drive, SharePoint library, OneDrive for Business as copy destinations (local storage stays the system of record); assignments for order files, backups and order data | `server/modules/storage`, `client/src/features/storage` |
| SharePoint order sync (increment 03) | one-way mirror of order rows to a SharePoint list, backfill, per-order status | `server/modules/sharepoint`, `client/src/features/storage` |
| Off-site backups (increment 03) | copies of verified encrypted backups to assigned storage connections, 3-2-1 status computed from real verified copies; the backup key never leaves the host | `server/modules/backup`, `client/src/features/backup` |
| Native upgrade (increment 03) | `deploy/upgrade.sh` with typed confirmations, verified pre-upgrade backup, guide | `deploy/upgrade.sh`, `docs/operations/UPGRADE.md` |
| Workflow phases and requirements (increment 04) | phases with locks on exit; requirements per status (file and audio uploads, administrator-set acknowledgements); in-browser audio recording; conversion to WebM/Opus by a sandboxed FFmpeg job (original kept); ADR 0029, 0030 | `server/modules/{orders,files}`, `client/src/features/{orders,files}` |
| Application protection (increment 04) | firewall rules starting in detect mode, rate-limit controls, IP blocking, country blocking from an operator-supplied MMDB; session centre with sign-in log, session view, restrictions and forced end; ADR 0031, 0032 | `server/modules/{protection,identity}`, `client/src/features/{protection,identity}` |
| Customer maintenance (increment 04) | customer sign-in blocked with a banner during a window, separate from worker drain; staff and administrators can still sign in | `server/modules/{jobs,identity}`, `client/src/features/jobs` |
| Knowledge base (increment 04) | versioned articles, categories, search, attachments, feedback, Help Centre at `/help`, console at `/admin/knowledge`; off by default; ADR 0033 | `server/modules/knowledge`, `client/src/features/knowledge` |
| Community forum (increment 04) | moderated forum, reports, categories; off by default; ADR 0033 | `server/modules/community`, `client/src/features/community` |
| Referrals (increment 04) | attribution, link sharing, account credit on the first paid invoice with manual approval; ADR 0033 | `server/modules/referrals`, `client/src/features/referrals` |
| Inbound API and webhooks (increment 04) | inbound API v1 with scoped keys; signed inbound endpoints and outbound subscriptions; searchable redacted logs and audited re-run; ADR 0034 | `server/modules/{publicApi,integrations/webhooks}`, `client/src/features/{publicApi,integrations/webhooks}` |
| Themes (increment 04) | Light, Dark and System through one shared control | `client/src/{app,ui,styles}` |
| Cookies and consent (increment 04) | banner and preference centre; PostHog and Clarity load only after consent; server-side ledger kept 36 months by default (setting, 12–72) with an audited purge; ADR 0036 | `server/modules/platform`, `client/src/lib/consent.ts`, `client/src/features/{platform/consent,integrations}` |
| Customer navigation (increment 04) | desktop sidebar, drawer on smaller screens, phone shortcuts with More; ADR 0037 | `client/src/app` |
| Cart and hosted checkout (increment 04) | server-priced cart; checkout by redirect to Stripe or Square, or pay by invoice; paid only after a signed webhook and a provider read-back; ADR 0035 | `server/modules/{cart,payments}`, `client/src/features/{cart,payments}` |
| Console order administration (increment 04) | administrators create orders for a customer, reassign them and grant delegated access | `server/modules/orders`, `client/src/features/orders` |
| Copy log and mail resend (increment 04, owner follow-ups to increment 03) | storage Copy log with filters, CSV and guarded retries; manual resend of an unknown-outcome mail after step-up and a duplicate-risk acknowledgement | `server/modules/{storage,jobs}`, `client/src/features/{storage,mail}` |
| Accessibility (increment 04) | WCAG 2.2 AA target; public Accessibility page; automated axe checks in both themes and real-browser sweeps; no conformance claim; ADR 0037 | `client/src/features/accessibility`, `docs/verification/ACCESSIBILITY.md` |
| Console order workspace (increment 04 part B) | header action row, thirteen tabs each with its own address, rename with name history (`order_name_history`) | `server/modules/orders`, `client/src/features/orders/pages/AdminOrderDetailPage.tsx` |
| Per-order production pipeline (increment 04 part B; increment 28.6) | Automation tab: P101 / P201, optional P301 / P401, reasons for disabled buttons, unpaid-order payment settlement callout (`settleOrderPayment`), administrator step-up check override (`PAYMENT_NOT_CONFIRMED` / `PHASE1_INTAKE_NOT_LOCKED` with encrypted admin-only reason, migration `0025`), pipeline history, retry reusing the Idempotency-Key, redeliver with administrator step-up and typed `REDELIVER`, workflow stage actions; ADR 0041 | `server/modules/{integrations/production,automations,compliance}`, `client/src/features/{integrations/production,automations,audit}` |
| Order history (increment 04 part B) | status lane and activity lane with categories; reduced customer view | `server/modules/audit`, `client/src/features/audit/OrderHistoryTab.tsx` |
| Order file sync (increment 04 part B) | per-order sync tab with retry; folder template per slot or workflow with tokens `{customer_ref}` `{order_ref}` `{order_name}` `{phase}` `{slot}` `{yyyy}` `{mm}`; ADR 0040 | `server/modules/{storage,files,sharepoint}`, `client/src/features/storage/OrderFileSyncTab.tsx` |
| Refunds (increment 04 part B) | provider refund for Stripe / Square payments, "recorded only" for manual payments, typed `REFUND ORDER` and administrator step-up, reconcile job for unknown outcomes; ADR 0038 | `server/modules/{payments,compliance,jobs}`, `client/src/features/payments/OrderRefundTab.tsx` |
| Policy acceptance gateway (increment 04 part B) | per acting user; append-only evidence; receipt; Acceptances tab; gates uploads, recordings, intake, acknowledgements and phase submission; staff and cancellation not gated; ADR 0039 | `server/modules/compliance` (acceptance), `client/src/features/compliance/acceptance` |
| Migrations (increment 04) | `migrations/0003_increment_04.sql` and `migrations/0004_increment_04_part_b.sql`, both additive | `migrations/` |
| Workflow transfer (increment 05) | export of one, several or all workflows as a JSON package with a SHA-256 digest (detects damage, not a signature); import with preview, always as drafts, provenance in `order_workflow_imports`; automations not transferred; off by default (`orders.workflow_transfer.enabled`); ADR 0042 | `server/modules/orders/workflowTransfer*.ts`, `docs/guides/WORKFLOW_TRANSFER.md` |
| Cart suggestions (increment 05) | up to three server-priced add-on, tier-upgrade or bundle-completion suggestions; accept and dismiss; admin page `/admin/carts/suggestions`; off by default (`feature.cart.upsell`); ADR 0043 | `server/modules/cart`, `client/src/features/cart` |
| Discount codes (increment 05) | codes, batches up to 5,000, fragment links (`/promo#promo=<CODE>`); redemption inside order creation; 50 % global guard; uniform refusals, rate limit and pause; conservative release rule; console `/admin/promotions`; off by default (`feature.promotions`); ADR 0044 | `server/modules/promotions`, `client/src/features/promotions`, `server/modules/{cart,orders,compliance}` |
| Policy acceptance log centre (increment 05) | read-only Log, Coverage and Policy updates at `/admin/policy-acceptances`, customer profile Policies tab, step-up CSV export up to 5,000 rows; always on; ADR 0045 | `server/modules/compliance`, `client/src/features/compliance/pages/acceptances` |
| Recording (increment 06) | Record button wherever audio is accepted; runtime format choice with device fallback; preflight; server conversion to WebM/Opus (a re-encode, original kept); on by default; ADR 0047 | `server/modules/files`, `client/src/features/files` |
| Installable app (increment 06) | manifest, install entry for each platform, a service worker limited to an allowlisted public static precache; ADR 0048 | `client/public`, `client/src/app`, `deploy/` |
| Reports (increment 06) | 8 built-in reports, whitelisted custom reports, step-up CSV; ADR 0049 | `server/modules/reports`, `client/src/features/reports` |
| Sign-in bans and incidents (increment 06) | escalating IP bans with lock-out guards, rate-limit back-off, correlated incidents forwarded to SIEM; ADR 0050 | `server/modules/{protection,identity,audit,siem}`, `client/src/features/{protection,audit}` |
| Phase tasks (increment 06) | upload, acknowledge (incl. order note), record, respond to a document; per-task type restrictions; waivers; package format 2; ADR 0051 | `server/modules/orders`, `docs/guides/WORKFLOW_CUSTOMER_TASKS.md` |
| Word editing (increment 06) | browser-only conversion; save as new version, original kept; stated limits; ADR 0052 | `client/src/lib/docconvert`, `client/src/features/docedit`, `server/modules/files` |
| Policies and MNDA (increment 06) | import from Word/Markdown/PDF, timed notices, enforcement with session end and `/accept-policy`, typed-name check, order agreement gate (off by default); ADR 0053 | `server/modules/{compliance,identity,orders,jobs}`, `client/src/features/compliance`, `client/src/lib/agreementGate` |
| Receipts and discount limits (increment 06) | one receipt per confirmed payment with PDF, e-mail and portal tab; small-total waive/block; discount limits up to 100 % and `set_total`; ADR 0054 | `server/modules/{compliance,payments,promotions,cart}`, `client/src/features/{compliance,payments,promotions,cart}` |
| Phases-first workflows (increment 07) | definition format 3 with up to 20 named phases; customer phase wizard (Next, Submit and lock with acknowledgement); staff review and administrator reopen with a reason; questions with versioned answers; administrator checklist; standard workflow starting with "Payment"; ADR 0055 | `server/modules/orders`, `server/modules/orders/questions`, `shared/workflowStages.ts`, `client/src/features/orders/stages` |
| Progress (increment 07) | weighted derived progress capped at 99 until a `done` status, shown as the higher of derived and explicit; `OrderProgress` progressbar on orders, lists, dashboard and console; recalculated by `orders.increment07.startup` at every boot and every 10 minutes; ADR 0055 | `shared/workflowStages.ts`, `server/modules/orders`, `client/src/ui` |
| Status catalogue and attention (increment 07) | `/admin/workflows/statuses`; "Awaiting staff review" and "Awaiting customer response" filters and counts; optional reminder alerts (off); ADR 0056 | `server/modules/orders/statusCatalog*`, `client/src/features/orders` |
| Phase actions and rules (increment 07) | human-confirmed bundle (status, completion fixed or a range drawn once, e-mail, webhook, alert), delays up to 30 days, rule ordering and new triggers; unattended rules never change status; ADR 0057 | `server/modules/automations` |
| Operational alerts and phase webhooks (increment 07) | `/admin/alerts`; P101 / P201 auto-queue (off per workflow; P101 on a real payment record); pipeline signing (off); stop, retry, redeliver; live integrations hub cards; ADR 0058 | `server/modules/{opsAlerts,integrations}` |
| Phase files (increment 07) | phase-bound uploads (`STAGE_REQUIRED` on phases orders), governance, playback grants with range requests, phase and whole-order ZIP; ADR 0059 | `server/modules/files`, `client/src/features/files` |
| Stripe completion (increment 07) | order payment state, Pay online, async payments, `/admin/payments/setup` with gated activation, rejections log; ADR 0060 | `server/modules/{payments,compliance}`, `client/src/features/payments` |
| Microsoft 365 file sync (increment 07) | one-way per phase to SharePoint, write check, bounded resync, health and alerts (off until configured); ADR 0061 | `server/modules/{storage,sharepoint}` |
| SAML with Entra ID (increment 07) | SP-initiated SAML 2.0 with a hardened wrapper, pinned certificates, MFA modes `claim` / `entra` / `portal`, allowed roles, daily metadata check (off until configured); ADR 0062 | `server/modules/identity/sso`, `client/src/features/identity/sso` |
| Migration (increment 07) | `migrations/0007_increment_07.sql`, additive: 16 tables, 40 columns on 11 tables, one widened enum, 96 statements, no `DROP` | `migrations/` |
| Staff ordering handoff and portal switch (increment 07.1) | staff and administrators get a handoff panel on `/orders/new`, `/cart`, `/cart/checkout`, `/checkout/return` and `/checkout/cancel` with **New order for a customer** → `/admin/orders?new=1`; visible **Customer portal** / **Admin portal** / **Staff portal** switch; staff landing on `/admin` with a per-tab choice; discount code hints | `client/src/app/portal.tsx`, `client/src/lib/portal.ts`, `client/src/features/{cart,orders}` |
| Increment 07.2 fix pack | Stripe checkout failure diagnostics, **Verify Checkout session creation**, ACTIVE / NOT ACTIVE banner, **Pay now** recovery; signing secret normalisation and per-field errors; branded invoice / receipt / refund note PDFs with Order and Project; **Set as default** workflow; clearer update prompt. No migration | `server/modules/{payments,cart,compliance,orders,jobs}`, `client/src/features/{payments,cart,compliance,orders}`, `client/src/app/PwaUpdatePrompt.tsx` |
| Customer workspace (increment 28) | `orders.dashboardSummary` (`activeCount`, `completedCount`, `needsAttentionCount`, `capped`, `upNext`, 500-order cap) and `orders.list` `bucket` filter (`all`, `active`, `needs_attention`, `completed`, `canceled`; `api` rate limit), `/tasks` action-needed links, redesigned customer dashboard and orders list, six-tab customer order workspace (`Overview`, `Your tasks`, `Files`, `Messages`, along with `Questions & answers` and `Activity`, plus `/invoices` sub-route) with server-owned phase stepper, single lifted workspace query, Viewer/Contributor read-only states (`LD-28-1`), and mobile shortcuts (merged 2026-12-25 as `14d51ec4`, PR #112; zero migrations) | `server/modules/orders`, `client/src/features/{dashboard,orders,engagement}` |
| Order files list (increment 28.1) | Server-owned `phaseLabel` (viewable stages only) and per-caller `uploadedByLabel` on `files.list` from durable `file.uploaded` event provenance (`actorRole` + `actorUserId`; customer callers receive `You`, `ReadyPackets team`, `Order member`, or `Not recorded` without staff identities; staff receive display name with `(Customer)` / `(Team)` marker, `Automation`, `API key`, or `Not recorded`; public deliverable API unchanged), flat order File library with `Phase`, `Uploaded by`, and `Uploaded` fields (cards for customer containers and narrow console containers), opt-in container-width card stacking (`stackBelow="container-1120px"` on `DataTable`), toolbar phase ZIP selector, and customer links to `/orders/:id/files` from `Your tasks` and active `Overview` (PR #118, merge `815caf6c`; zero migrations) | `server/modules/files`, `client/src/{ui/DataTable.tsx,features/files,features/orders}` |
| Bulk order trash & Trash access (increment 28.2) | `trash.moveManyToTrash` (`trash.manage`, no step-up, cap 100, idempotent, per-item auth/legal-hold/already-trashed/item-conflict handling without failing the batch, per-item `order.trashed` + one `order.trash.bulk_moved` batch summary audit event sharing a correlation id), `/admin/orders` loaded-row selection (cap 100 with visible cap notice) + `BulkMoveOrdersToTrashDialog` (server retention & consequence wording, cascade-aware outcome banner, per-item refusal list, Trash link), and header **Trash** button with count (`trash.read`) (zero migrations) | `server/modules/trash`, `client/src/features/{trash,orders}` |
| Mail retries & validity window (increment 28.3) | `jobs.mail.max_attempts` (default `8`, bounds `1..15`) and `jobs.mail.retry_window_hours` (default `72`, bounds `24..168`) under `mail.manage` + step-up + `platform.setting.changed` audit; opt-in per-job-type retry backoff (`1 min` doubling capped at `60 min` with jitter for `jobs.mail.deliver`, leaving default `1 s` doubling unchanged for all other job types) stopping at `expiresAt`; automatic retries strictly limited to definite transient non-acceptance (`MAIL_PROVIDER_TRANSIENT_FAILURE`), keeping `unknown`, held/unconfigured, permanent refusals, `graph_mail_payload_too_large` (payload kept for manual Resend), and `EMAIL_CODE_DELIVERY_JOB` (`1` attempt, `10 min` cap) non-retryable; sensitive-link mail keeps its existing limits (30 min default, explicit expiry up to 72 h) and is unaffected by `retry_window_hours`; `/admin/email-delivery` retry-policy card with approximate retry-span and ordinary-mail privacy trade-off guidance and `/admin/mail` factual expired wording plus `Valid until` timestamps (zero migrations). Known limit: if the worker process crashes between the mail settlement transaction committing `state = "queued"` and the queue settlement transaction committing the retry, the outbox row remains `queued` with a terminal job until `expiresAt` | `server/modules/jobs`, `client/src/features/{mail,jobs}` |
| Custom document extensions & live upload limits (increment 28.4) | `customExtensions` inside `files.type_rules` (up to `200`, `^[a-z0-9]{1,16}$`, non-removable server deny list shown read-only on `/admin/files`, archive warning, audited summary counts on `file.rules.changed` plus chunked `added`/`removed` detail events on `file.rules.custom_extensions.changed`, stored as `application/octet-stream` with download-only attachment disposition, checking the start of each file to refuse executable/script/HTML/SVG/XML openers while leaving OLE and ZIP containers unrejected and archives uninspected) and live `files.rules` limits surfaced in `FileUploadPanel` and every upload wizard step without hardcoded `25 MiB` / `PDF, PNG, JPG, or DOCX` text (zero migrations) | `server/modules/files`, `client/src/features/{files,orders}` |
| Documentation | 62 ADRs, threat model, security reviews, guides for customers / staff / admins, runbooks, requirements register | `docs/` |

## Verified in session 01 (integrator's own runs)

Automated, whole project, at the final commit of the session:

- type check clean; ESLint clean
- full test run: see the session log for the exact file and test counts of the final run
- migrations test passes; schema generator reports no drift against `migrations/0000_baseline.sql`
- production-style preview build succeeds

In a real browser against the preview build with synthetic data:

- customer: sign-in, authenticator enrolment and recovery codes, dashboard, 17 routes at 375 px with one
  `h1` each and no horizontal overflow, file upload and download, three-step new order, support ticket reply,
  invoice detail and PDF, dark theme, sign-out
- isolation: customer A cannot open customer B's order; customers and staff get "Page not found" on
  console routes they are not entitled to; staff see only their eight console routes
- administrator: 25 console routes at 1440 px and 390 px, overview widgets, status transition with note,
  reference change (with step-up, audit events and history), policy and staff pages behind step-up,
  audit event detail, audit chain verification, SIEM page, console search on a phone, sign-out and
  redirect of a protected route back to sign-in
- audit trail after a clean seed and a QA pass contains no routine scheduler noise and no anonymous
  session-probe refusals

## Verified for increment 02 (integrator's own runs)

Automated, whole project, at commit `888e7eb` (commit `949d00c` afterwards changed two UI files; for it the
type check, the lint of the touched folders and the two touched test files were rerun, not the full suite):

- type check clean; ESLint clean
- full test run: 86 files, 1056 tests passed, 5 placeholders (`todo`), no failures
- migrations test 4 of 4, including an upgrade of a baseline database that already holds orders and catalog
  rows (existing orders get subtotal = total, no discount; existing rows get an empty deliverables list);
  the same upgrade was also run once against the preview database holding session-01 data; the schema
  generator reports no drift after `migrations/0001_offerings_and_production_dispatch.sql`
- preview build succeeds; a clean database was migrated and seeded with the offerings file

In a real browser against the preview build with synthetic data:

- customer: packet picker at 1440 px and 320 px (six packets, one radio group each, arrow keys change the
  tier, deliverables disclosure, no horizontal overflow), server-quoted summary, "add all six for 15% off"
  hint, all six packets → subtotal $7,740.00, bundle −$1,161.00, total $6,579.00 on the review step and on
  the placed order; order detail shows tier, timeline, outcome and deliverables; customers have no
  "Production" tab
- administrator: catalog page with packet groups, tiers, deliverable counts and the bundle rule; production
  pipeline page (settings save requires step-up; dispatch list); console order "Production" tab with the
  P101 preview — one packet → `packet "1"`, `tier "Premium"`; two packets → `packet "7"`, `tier "Mixed"`
  and a `bundle_scope_manifest` string listing each packet; all six → `"7"` / `"Mixed"` with six entries;
  "Start Phase I" stays disabled while the endpoints are not configured
- staff: see the "Production" tab with client name and email masked in the preview; the production
  settings page is "Page not found" for staff

Reviewed by a second engineer (not the author): production webhooks, findings PW-01 to PW-08, all closed
(`docs/security/REVIEW-production-webhooks.md`).

## Verified for increment 03 (integrator's own runs)

Automated, whole project, at the head of `feat/increment-03` before merge:

- type check clean, including a compile-time check that the hand-written client API facades for mail,
  storage and automations match the server router (`client/src/features/facadeContracts.typecheck.ts`);
  ESLint clean
- full test run: 117 files, 1363 tests passed, 5 placeholders (`todo`), no failures
- migration `0002_integrations_mail_sso_automations.sql` applies on a database that already holds rows
- preview build and production client build succeed
- native upgrade on a GitHub-hosted Ubuntu 26.04 runner (`native-install` workflow, job "upgrade from
  d964a3b"), passed at commit `35b0d0b`, tested as the pull request merge with `main` ([run 44947983659](https://github.com/MadaSito/ReadyPacketsCustomerPortal/actions/runs/44947983659)): the previous release is installed, an
  administrator enrols an authenticator, a customer and an order are created, maintenance is drained,
  `deploy/upgrade.sh --yes` runs, and afterwards the sign-in, the customer (old `RP-` reference kept), the
  order, the verified pre-upgrade archive, a new customer with an `RPCUS-` reference and the full install
  smoke test are checked. The first runs of this job failed and found a real defect in `deploy/upgrade.sh`:
  it disabled the services before reading their exit record, systemd had already dropped that record, and
  the upgrade stopped at the draining phase with the services down. Fixed in `35b0d0b` (stop, check, then
  disable); the behaviour was reproduced separately on systemd 259. Three wrong field / procedure names in
  the job's own script were corrected as well.

In a real browser (Chromium) with synthetic data. Preview profile unless stated:

- administrator sign-in with authenticator enrolment and recovery codes; the new "Integrations" navigation group
- E-mail delivery: sender and routing saved, retention saved, audit mailbox saved (pending verification),
  SMTP and Microsoft Graph tabs with their fields and test buttons
- template centre: 17 system templates listed; custom template created; `<script>` and an undeclared
  placeholder refused; toolbar reachable by arrow keys; preview in a sandboxed frame; version 1 published;
  no request left the page
- workflow designer: wizard (five steps) and canvas on the same draft; arrow-key move keeps focus; C then
  Enter connects; "Tidy layout" produced seven steps with no overlap; publish created version 2 while the
  five existing orders stayed on version 1
- automations: recipes, wizard, canvas, "Test without sending", save, detail page; the portal-wide switch
  was turned on from the Automations page and the Settings row points there
- Mail page: attempts dialog; the notice that explains where "View message" is turned on
- Storage connections: page loads; Amazon S3 preset allowed (step-up); nine providers in the wizard with
  their own field names; a connection saved with invented credentials, its test reported "Access denied"
  and "Enable" stayed unavailable
- SharePoint order sync, Backups (off-site copies and 3-2-1 card show "not met" with no destinations),
  Settings (form and JSON tabs; a numeric setting saved through the form)
- 390 px and 320 px: ten new or changed console pages have one `h1` and no horizontal overflow
- no `<style>` element and no Content-Security-Policy violation on these pages after the dialog fix
- development profile (cookie sessions, production client build, a fresh database): bootstrap administrator →
  authenticator enrolment → forced password change → console; single sign-on configured with an invented
  tenant and enabled; the "Sign in with SSO" button appeared under "Sign in" (absent before); pressing it
  redirected to Microsoft's authorize address with `state`, `nonce` and a PKCE S256 challenge (Microsoft
  answered "tenant not found", as expected); a forged callback landed on the "attempt expired" page
- new customer references in the seeded database have the form `RPCUS-` plus nine characters

Found and fixed during this pass: dialogs triggered a Content-Security-Policy report (scroll lock added a
`<style>` element); the Storage connections page crashed because its client facade had drifted from the
server (now covered by the compile-time check); the automations switch could not be reached from any page;
canvas fit padding, focus loss after a keyboard move and cramped default spacing; unclear "View message"
availability; a preset label that said "Active" while off.

Reported by the engineers, not rerun individually by the integrator beyond the full suite: the per-module
checks listed in each module's `VERIFICATION.md`, and the second-engineer security review
(`docs/security/INCREMENT_03_REVIEW.md`).

## Verified for increment 04 (integrator's own runs)

Automated, whole project, on branch `feat/increment-04` at commit `b00f8df`:

- type check clean; ESLint clean with `--max-warnings 0`
- full test run: 168 files, 2041 tests passed, 4 placeholders (`todo`), no failures. This includes
  `tests/migrations.test.ts` (committed migrations produce exactly the declared schema). Two earlier full
  runs on the same branch each had one test fail under load and pass when run alone
  (`consent.test.tsx`, `mailTemplates.test.tsx`); neither failed in the last two full runs
- the two code commits after `b00f8df` (`838de62` wrapping of radio option text, and the "New order"
  heading kept visible while the order wizard loads) were checked with the type check, ESLint on the changed
  files and their test files (`ui.test.tsx`, `increment04.test.tsx`, `storage.test.tsx`,
  `complianceCustomer.test.tsx`), not with another full run
- production build succeeds at the head of the branch; preview build succeeded at `efb7fa8`
- `shellcheck -x` clean on the deployment and CI scripts listed in the `native-install` and `container`
  workflows
- migrations `0003_increment_04` and `0004_increment_04_part_b` applied to a populated development
  database with the operator command (`node dist/ops/migrate.js`)

Browser, development profile with cookie sessions and synthetic data, Chromium, by the integrator:

- console order page: rename (header and "Order history" updated with old and new name); draft invoice
  created from the order, issued and paid by a manual payment (step-up with password and authenticator code;
  typed invoice number); partial refund, then refund of the remainder, both "recorded only" — the submit
  button stays disabled until `REFUND ORDER` is typed exactly, the amount is entered in dollars, the
  refundable balance and the header badge ("Partially refunded", then "Refunded") update without a reload
- "Order history": status lane with the rename; activity lane with readable labels and the "Payments"
  category for invoice, payment and refund events
- production pipeline settings page shows the P101 / P201 and optional P301 / P401 endpoints; with no
  endpoint configured the start buttons on the order are disabled (nothing was sent anywhere)
- workflow designer: an acceptance gate added on the canvas, review step lists phases, requirements, gates
  and the folder template, publish with step-up creates version 3
- customer: order placed through the cart and "Pay by invoice" (order and invoice numbers shown); on the
  order page the gate is shown above the checklist at 1280 px and 390 px with no horizontal overflow; upload
  and acknowledgement controls are disabled with an explanation; a direct upload request and a direct
  acknowledgement request are both refused by the server with HTTP 409 `ORDER_ACCEPTANCE_REQUIRED`; after
  acceptance the gate disappears and the receipt link appears
- console "Acceptances (1)" tab shows the record (who, when, policy and version, text fingerprint, receipt)
- customer upload of a PDF into a document requirement and of an M4A file into an audio requirement: both
  accepted, the checklist counts them, and the worker produced the WebM copy ("Converted WebM audio"); the
  console Files tab lists all three; with no storage connection assigned the console "File sync" tab says so
  and nothing is queued
- `/orders/new` keeps its page heading during load (6 of 6 navigations) and `/admin/storage/new` has no
  horizontal overflow at 240 px in both themes, at the head of the branch

Checks on pull request 8 (GitHub-hosted runners): see the pull request for the final run of `ci`,
`security`, `container` and `native-install`. The `native-install` workflow includes an upgrade from the
previous release (`89c5cb8`) that asserts both new migrations are applied.

Reported by the engineering team and reviewed, but not re-run by the integrator: the per-module test
files quoted in each module's `VERIFICATION.md`; the security review
(`docs/verification/INCREMENT_04_SECURITY_REVIEW.md`, no open release blockers); the accessibility and
responsive browser sweeps (`docs/verification/ACCESSIBILITY.md`): a full sweep at build `50a7dd6`
(accessibility 1002 checks, 26 failed; responsive 2672 checks at eight widths from 240 px to 2560 px, 46
failed; 24 fixtures missing in each), fixes, and a targeted recheck of the failed routes at `b00f8df` that
passed except the two items the integrator rechecked above. The routes that passed in the full sweep were
not swept again after the fixes. Browser zoom and assistive technology were not exercised. The integrator
did not exercise the in-browser audio recorder in a browser; it has component tests only.

## Verified after increment 04 — preview tests of 2026-11-22 (integrator's own runs)

Hosted preview (preview profile, in-memory sessions, synthetic data), rebuilt at `main` `b275b59` and
driven through the deployed client with Chromium. Details and the exact payload are in
`docs/session-logs/2026-11-22-session-01.md`.

- referral reward end to end: programme enabled with a fixed USD 50.00 account credit and manual approval;
  a synthetic customer registered through the referrer's link ("Attributed"); first invoice issued and paid
  by a manual payment ("Pending approval", USD 50.00); approval and "Mark credited" with step-up
  ("Credited", two reward-ledger entries); the referrer's page shows the masked account and "Credit
  applied"; the five `referral.*` audit events are present in order
- referral refund rule: a second synthetic referral whose paid first invoice was then fully refunded
  ("recorded only") stayed in "Pending approval" with the note "Qualifying invoice refunded" and the audit
  event `referral.moved_to_manual_review`; nothing was reversed automatically
- Phase I (P101) dispatch from the order's "Automation" tab for synthetic order `RP-2026-000006`, sent to a
  **neutral public echo service** (`postman-echo.com`), not to the owner's pipeline: allow-list rule
  required and matched, dry run `DRY_RUN_ALLOWED`, dispatch "Delivered" with HTTP 200 on attempt 1, the
  stored body hash equals the hash of the documented ten-field payload (`packet "1"`, `tier "Basic"`,
  `bundle_scope_manifest` as a JSON string), request and delivery audit events written, Phase II then
  offered with the three locked fields and not started; the pipeline switch was turned off afterwards
- e-mail confirmation in the preview after the fix below, with two fresh synthetic accounts: demo link,
  "Email confirmed", "Continue", authenticator setup
- type check and ESLint (whole project) clean; `auth.test.tsx` and `consent.test.ts` pass; preview build

Fixed in this pass: the preview's in-app verification link did nothing (token read only at first render);
a dead "Send a new link" after confirming while signed in; a `SecurityError` when cookies are unavailable
during analytics clean-up.

## Verification for increment 05

Integrator's own runs on 2026-11-22, on branch `feat/increment-05` (synthetic data only):

- type check clean; ESLint on the whole project with `--max-warnings 0` clean
- full test suite: 181 files, 2233 tests passed, 4 marked to-do; this includes the new suites for workflow
  transfer, cart suggestions, discount codes and the acceptance log, and the cross-module isolation and
  authorisation suites
- migration `0005_increment_05` applied with `pnpm db:migrate` to an existing development database that
  was at `0004` and held data (tables 164 → 172; `orders.promo_discount_minor` and `promo_label` present);
  production build succeeds
- in a real browser (Chromium) against a disposable development-profile portal with all four features
  switched on:
  - workflows: "Export all" downloaded an integrity-checked package; importing it back offered create /
    add as draft / skip, asked for step-up, created the draft `standard_2` without publishing or changing
    the default; a package edited by hand was refused ("changed or damaged")
  - cart suggestions: an add-on and a tier-upgrade offer created in `/admin/carts/suggestions` appeared in
    the customer's cart; accepting the add-on added the item and updated the counters; a tier upgrade is
    offered only when the lower tier is in the cart
  - discount codes: a 20 % code with a use limit and end date, and a batch of three single-use fixed-amount
    codes with CSV export; a wrong code and a second use by the same customer both answered "This code
    cannot be applied"; the right code reduced a USD 2,410.00 cart to USD 1,928.00; checkout by invoice
    produced an order and an invoice that show the label ("Spring offer"), never the code; the link
    `/promo#promo=…` saved the code for the tab, the fragment was removed from the address and no request
    carried the code in a URL; pause and resume; "Show code and link" behind step-up; a manual release of a
    redemption on an order that is not cancelled was refused by the server
  - acceptance log: Log, Coverage, Policy updates, the exact version text page, CSV export behind step-up,
    and the "Policies" tab on the admin customer profile showed the existing registration and order-gate
    acceptances
- accessibility and reflow: axe-core (WCAG 2.0 / 2.1 / 2.2 A and AA rule tags) and a horizontal-overflow
  check on 18 page states at 320, 768 and 1280 CSS px in light and dark (106 runs): no axe violations;
  one 5 px overflow at 320 px on the cart suggestions list was fixed and the page re-run. See
  `docs/accessibility/INCREMENT_05_REVIEW.md`.

Checks on pull request 10 (GitHub-hosted runners), at commit `788c18c`: `ci`, `security`, `container` and
`native-install` all succeeded. Beyond the usual jobs these runs showed:

- migration `0005_increment_05` applied exactly once on a fresh native install (Ubuntu 26.04, x64 and
  arm64), on the native upgrade from `89c5cb8` with a pre-existing administrator, customer and order, and
  in the Docker Compose stack
- the workflow-import body limit probed through the running proxy (nginx on the native paths, Caddy in
  the Compose stack): the two import paths accept the larger body and reach the application, one byte more
  is refused, and look-alike paths, other methods and batched requests keep the 256 KiB limit
- the first run of this pull request failed in five jobs because the new probe script re-declared a
  read-only shell variable, and in CodeQL because the migration bundle check read a file after checking it
  by name; both were fixed (`788c18c`) and the runs repeated
- a later documentation-only commit (`20e74ed`) failed `ci` on one client test: after verification for a
  workflow import preview, keyboard focus was sometimes left on the page behind the dialog instead of the
  "Review import plan" heading. This was a real timing fault, not only a test problem: the closing
  verification dialog could restore focus after the single check the import dialog made. `13ef9db` repeats
  the check for a short time and stops as soon as the user presses a key or pointer. The integrator ran the
  test file 16 times (4 of them under full processor load) without a failure and confirmed in Chromium that
  focus lands on the heading and that a following Tab is not overridden. The check results for the merged
  commit are on the pull request.

Reported by the engineering team and reviewed, but not re-run individually by the integrator: the
per-package test notes in each module's `VERIFICATION.md`; the security review
(`docs/security/INCREMENT_05_REVIEW.md`: no open findings in scope, one accepted residual and three payment
follow-ups recorded there); the component-level accessibility ledger. The engineering team stopped before the accessibility reviewer
sent a final report, so that ledger is a working record, not a sign-off.

Not verified for increment 05:

- discount codes with online card payment: no Stripe or Square account was used, so the "nothing to pay"
  path of a 100 % discount at a hosted checkout, a refund, and the automatic release of a redemption after
  cancelling an unpaid order were not exercised in a browser (module tests only)
- a discount code entered by staff while ordering for a customer, and the code field in the order wizard
  with the cart switched off (component and server tests only)
- a policy update: publishing a new policy version and watching Coverage change to "outstanding" was not
  exercised in the browser run (server tests only)
- importing a workflow package into a second, separate installation; the import was run against the
  installation that produced the package
- the workflow-import body limit on the owner's own server or behind a separately managed proxy (the
  runner checks above use a fresh machine and the shipped nginx and Caddy configuration)
- keyboard-only operation, browser zoom and screen readers for the new pages

## Verified after increment 05 — fix and P101 test of 2026-11-22 (integrator's own runs)

Details are in `docs/session-logs/2026-11-22-session-03.md`.

- authenticator setup no longer locks ([ADR 0046](../adr/0046-authenticator-setup-supersede.md)):
  - type check and ESLint (whole project) clean; full test suite 181 files, 2,235 tests passed (4 todo);
  - in Chromium against the QA environment (development profile, synthetic account), with two sign-ins of
    one account that has no second factor: the second sign-in received a different setup key at once and no
    refusal; the first sign-in's code was answered with "A newer setup was started from another sign-in, so
    a new QR code is shown…", a new key, an empty code field and focus on the message; the same at 390 px
    with no horizontal overflow; the last setup then confirmed and reached "Save your recovery codes";
  - the expired case (`TOTP_SETUP_EXPIRED`, including a setup already removed by the clean-up job) is
    covered by the unit tests only, not by a browser run.
- Phase I (P101) sent to the owner's webhook.site address from the QA environment for synthetic two-packet
  order `RP-2026-000009`: allow-list rule required and matched, dry run `DRY_RUN_ALLOWED`, dispatch
  "Delivered" with HTTP 200 on attempt 1; webhook.site shows exactly one `POST` carrying
  `Idempotency-Key: rp-prod:p101:<dispatch id>`, `X-ReadyPackets-Delivery` and `X-Correlation-Id`, and a
  ten-field body whose SHA-256 equals the hash stored by the portal (`packet "7"`, `tier "Mixed"`,
  `bundle_scope_manifest` as a JSON string); a second "Start Phase I" was refused; Phase II was offered and
  not started; the pipeline switch was turned off afterwards. webhook.site is a request inspector, so this
  proves delivery and format, not the production receiver.

## After increment 25: evening and early 2026-12-25 UTC merges (PR #102–#107)

- **PR #107 — pre-flight retry log-fetch fix and offline step harness** (merged to `main` as
  `bd8178dfb8752b266f90821ceed576c981ddc3c3`, parents `5fcb284c` and `bc3a3e2a`; diff against `5fcb284c` is 7 files,
  +475/−9; one trailer):
  - **Changes:** passes `--allow-escape-sequences` on the single job-log fetch; updates the decision script to open log
    files directly without a separate existence check (`ENOENT` is skipped, while other I/O errors halt the run); adds a
    raw-format log fixture; adds an offline step harness using a default-deny `gh` stub that cannot perform write calls;
    adds tests pinning the workflow step's commands.
  - **Head CI (lead-verified):** 18 success, 2 skipped, 0 failure. `native-install` by attempt: attempt 1 saw three
    pre-flight refusals plus one cell cancelled at the 50-minute job timeout during a slow package download; attempt 2
    (hand re-run) saw three cells pass and one refused again; attempt 3 (one-off hand re-run of that single job only)
    passed. All failure logs were saved (engineer-reported).
  - **CI on `main` at `bd8178df` (lead-verified):** 21 check runs — 19 success, 2 skipped, 0 failure, all attempt 1;
    `native-install` 7/7 with no refusal. **Engineer-reported from saved logs:** tests job server 245 files / 3,350
    passed + 4 todo, client 139 files / 2,093 passed; role-label guard 0 findings; CodeQL gate 7 results (0 blocking, 3
    accepted by the reviewed baseline, 0 stale).
  - **First live exercise:**
    - **Lead-verified on GitHub:** on PR #85 head `8a0da543` (`native-install` run `51740727663`), attempt 1 had two
      failed jobs (`auto-install (ubuntu-26.04, no alias)` and `upgrade from 89c5cb8 on ubuntu-26.04`), both failing in
      step "Make the runner look like a new server"; retry run `51741245142` concluded `success`; attempt 2 re-ran only
      those two jobs (the other five carried over); `no-alias` passed, `89c5cb8` x64 failed again in the same step, and
      the second retry run `51741564829` was skipped (run no longer on attempt 1). On PR #84 head `12d07099`
      (`native-install` run `51740636577`), attempt 1 had three failed jobs in that same step (`89c5cb8` arm64,
      `no-alias` x64, `f251a10` arm64); retry run `51741948404` concluded `success` and attempt 2 started with only
      those three jobs.
    - **Engineer-reported (from saved logs):** each failed job shows the refusal text, the marker line, and exit 75;
      both retry logs list each refused job as eligible and end `rerun=failed-jobs`. Final outcomes: PR #84 `12d07099`
      attempt 2 passed all three re-run cells (run 7/7 success, no hand re-run; retry run `51742224046` skipped); PR #85
      `8a0da543` attempt 3 (one hand re-run of the `89c5cb8` x64 job) passed (run 7/7 success).
  - **Observed limits:**
    - When a run contains pre-flight refusals alongside another failure kind, the workflow re-runs only one job by
      design and requires a manual re-run for the remaining failed jobs.
    - **Lead-verified from the workflow file on `main`:** the retry listens to `native-install` only. The `container`
      workflow's `compose-stack` job has the same port refusal (seen on PR #84 head `525e02b2`, run `51739228519`,
      attempt 1, no retry run created; engineer-reported from the saved log: step "Ports 80 and 443 are free on the
      runner", exit 75 with the marker) and is not retried automatically. Follow-ups: `N-P49` (proposal to extend the
      retry to that job) and `N-P50` (weigh a bounded second automatic retry; proposal only).
- **PR #105 — documentation record of evening merges** (merged to `main` as
  `5fcb284c331d15941e3c98322ea981f733dd3b3b`, parents `dfa32b8f` and `e4b62733`; tree equal to `e4b62733`; one trailer):
  - **Changes:** Markdown-only record of PR #102, PR #103, PR #104, and PR #106, runner pre-flight refusal counts, open
    follow-ups, and the owner server note.
  - **Head CI (lead-verified):** 18 success, 2 skipped, 0 failure; `native-install` passed on attempt 2 after one
    pre-flight refusal on attempt 1 (log saved, engineer-reported).
  - **CI on `main` at `5fcb284c` (lead-verified):** 19 success, 4 skipped, 0 failure, all attempt 1.
    **Engineer-reported from saved logs:** tests job server 3,321 passed + 4 todo, client 2,093 passed.
- **PR #106 — code-comment label sweep and role-label CI guard** (merged to `main` as
  `dfa32b8f6aac8a09a2d1ea62f8135fd187cacce6`, parents `dbb51c36` and `d74ff410`; tree equal to `d74ff410`):
  - **Changes:** 11 commits across 364 files covering the comment-only label sweep plus one ruled test rename, and
    adding `scripts/ci/label-guard.mjs` with the CI step **Role labels in tracked files** in the static job. Includes
    `d74ff410` fixing a CodeQL `js/file-system-race` finding on the guard script by opening once and running `fstat`
    and reads on the file descriptor.
  - **Head CI (lead-verified):** 18 success, 2 skipped, 0 failure, with `native-install` green on attempt 2 after one
    hand re-run of a pre-flight refusal (the retry workflow's first live miss and the operator-caused attempt 2 are
    recorded in PR #107).
  - **CI on `main` at `dfa32b8f` (lead-verified):** 21 check runs — 19 success, 2 skipped (Dependency review;
    pre-flight refusal retry, skipped because nothing failed), 0 failure, all attempt 1; `native-install` 7/7 with no
    refusal. **Engineer-reported from saved logs:** tests job server 244 files / 3,321 passed + 4 todo, client 139
    files / 2,093 passed; role-label guard 0 findings, 2 allowed, 0 allowlist problems, 0 skipped; CodeQL gate 7
    results (0 blocking at or above security-severity 7.0, 3 accepted by the reviewed baseline, 0 stale baseline
    entries).
  - **Guard limits:** does not catch double spaces or phrases split over two or more line breaks; area words may need
    an allowlist line. Follow-ups: `N-P46` and `N-25da`.
- **PR #102 — factory reset follow-ups** (merged to `main` as `9a985f5e8cdb2862cc5fe5399b59ab3f45a07cc5`, parents
  `ed33d543` and `d0755b17`):
  - **Changes:** refuses any settings family (atomic configuration group) over 20,000 rows at preview and confirm
    (with a defence-in-depth run-time guard that deletes zero rows and states honestly whether earlier steps already
    erased data); a scheduled reset made unstartable by a portal upgrade explains why, hides **Start**, and can be
    cancelled after its waiting window with step-up verification, an audit event, and gate release; adds a visible hint
    under the disabled **Schedule factory reset** control; bounds the factory-reset audit seal lock wait to 10 s and
    always restores the session timeout to the server default in `finally` (healing any shortened pooled connection;
    runner lease-renewal and unit `FOR UPDATE` queries still use the host's `innodb_lock_wait_timeout`, safely fenced
    by the lease token); includes the mail setup notice on configuration reset only when resettable mail settings were
    actually cleared. Followed by a tests-only commit (`d0755b17`) pinning seven previously uncaught mutations
    (`L-25cv`, `L-25cw`, `N-25cx`, `N-25cz`).
  - **Review (reviewer-measured):** go on `8b8e7d31` (384/384 tests across 27 files, 45 mutations, lock-wait wall
    times measured, `MANIFEST_VERSION` unchanged, visible-hint contrast and layout measured in Chromium) and delta
    check go on tests-only head `d0755b17` (388/388 tests, all seven previously uncaught mutations caught).
  - **CI on `main` at `9a985f5e`:** 18 success, 1 skipped, 1 failure (lead-verified); cause: runner pre-flight refusal,
    exit 75, on the `f251a10` x64 upgrade cell (engineer-reported from the saved log), accepted because the tree was
    identical to the green PR head.
  - **Tests job (engineer-reported from log):** server 3,267 passed + 4 todo; client 2,093 passed.
  - **Not tested:** live server, full admin page around the hint, 200% text zoom, screen readers, real production
    delivery after a reset, and off-server backup copies.
- **PR #103 — Markdown label clean-up** (merged to `main` as `60e4bf900776651bd26e4e6982ed83c888604ac3`): swept
  internal role labels across 124 `.md` files (git history not rewritten). **CI on `main` (lead-verified):** 19
  success, 1 skipped, 0 failure.
- **PR #104 — automatic retry for runner pre-flight refusals** (merged to `main` as
  `dbb51c36f3e88a986ffea7966c881762d1da1d61`, parents `60e4bf90` and `34f7e9c9`; tree identical to `34f7e9c9`):
  - **Behaviour:** re-runs the refused native-install jobs once, on attempt 1 only, only when their pre-flight step
    exited 75 with the marker line in a complete log. The port check is unchanged apart from emitting the marker. Token permissions are limited to managing Actions runs, with no repository checkout; forks and
    Dependabot runs are skipped; missing or malformed inputs fail closed; a second refusal stays red.
  - **PR CI:** 18 success, 2 skipped, 0 failure (lead-verified), with both `89c5cb8` upgrade cells green on attempt 2
    (lead-verified) after runner pre-flight refusals, exit 75, on attempt 1 (engineer-reported from the saved logs;
    one hand-requested re-run).
  - **Security reviewer read:** no blocking finding; three notes fixed before merge.
  - **CI on `main` at `dbb51c36` (lead-verified):** 19 success, 2 skipped (one is the retry job itself, skipped because
    the install run succeeded), 0 failure.
  - **Tests job (engineer-reported):** server 3,296 passed + 4 todo; client 2,093 passed.
  - **Live status:** trigger wiring ran live on four subsequent refusal runs before PR #107, all returning `rerun=none`
    because of the log-fetch issue fixed in PR #107; the fixed re-run path was then exercised live on PR #85 `8a0da543`
    and PR #84 `12d07099` (see the PR #107 entry above).
- **Runner pre-flight refusal counts (engineer-reported, delivery maintainer's tracking table; counts only, no pattern
  conclusions; exit 75 from the runner's own `outbound-proxy` on port 443 of a loopback address):**
  - **After `bd8178df`:**
    - `main` `bd8178df` itself: `native-install` 7/7 on attempt 1, 0 refusals.
    - `native-install` refusals: 6 across 3 attempts on 2 PR heads (PR #84 `12d07099` attempt 1: 3; PR #85 `8a0da543`
      attempt 1: 2; PR #85 `8a0da543` attempt 2: 1).
    - By cell: `89c5cb8` x64 upgrade 2, `no-alias` x64 auto-install 2, `89c5cb8` arm64 upgrade 1, `f251a10` arm64
      upgrade 1.
    - Automatic re-runs by `ci-preflight-retry`: 2 (each `rerun=failed-jobs`); 4 of 5 re-run cells passed on automatic
      attempt 2.
    - Hand re-runs: 1 (PR #85 `8a0da543` attempt 3).
    - `container` `compose-stack` refusal: 1 (PR #84 `525e02b2`, run `51739228519`, attempt 1, step "Ports 80 and 443
      are free on the runner", exit 75 with marker; not covered by `ci-preflight-retry`, so no automatic retry).
  - **Since `ci-preflight-retry` went live on `main` `dbb51c36` through `main` `bd8178df`:**
    - Pre-flight refusals (exit 75): 7 jobs across 5 attempts on 4 PR heads; 0 refusals across the 4 `main` pushes
      (`dbb51c36`, `dfa32b8f`, `5fcb284c`, `bd8178df`), each 7/7 on attempt 1.
    - By cell: `f251a10` x64 upgrade 2 (both on PR #107 `bc3a3e2a`, attempts 1 and 2; attempt 3 green), `no-alias` x64
      auto-install 2 (PR #106 `d74ff410` attempt 1; PR #105 `e4b62733` attempt 1, attempt 2 green), `f251a10` arm64
      upgrade 1 (PR #105 `e791c89e` attempt 1), `89c5cb8` x64 upgrade 1 (PR #107 `bc3a3e2a` attempt 1), ACME
      public-certificate auto-install 1 (PR #107 `bc3a3e2a` attempt 1).
    - Excluded (not a refusal): PR #107 `bc3a3e2a` attempt 1 arm64 `with-alias` auto-install, cancelled at the
      50-minute job timeout during a slow package download.
    - Re-runs by `ci-preflight-retry`: 0 (all 4 live decisions prior to PR #107 returned `rerun=none` because the log
      fetch was refused on escape sequences; skipped on `main` `bd8178df` because nothing failed).
    - Hand re-runs: 4 total (1 on PR #106, 1 pre-authorised on PR #105 `e4b62733`, 2 on PR #107 — failed jobs then one
      single job); PR #105 `e791c89e` attempt 2 was triggered by an operator dry-run mistake rather than a retry.
  - **Earlier pre-retry entries (kept separate; no running denominator was recorded, so no all-time sum is given):**
    - `f251a10` x64 upgrade: 2 pushes to `main` (`eb86116a` and `9a985f5e`; green on `60e4bf90` and `dbb51c36`; an
      earlier 3-of-6 figure was withdrawn because its third entry belonged to the `no-alias` cell) and 3 PR heads on
      attempt 1 (PR #93 `b28c5489`; PR #87 `af35ef6f`, where attempt 2 was also refused and attempt 3 was green; PR #99
      `c61b91ac`, where attempt 2 was green).
    - `no-alias` x64 auto-install: 3 refusals, 2 of them on PR events (PR #93 `b28c5489`, `main` `c6285e9e`, PR #104
      `befd9d70`).
    - `89c5cb8` upgrade: arm64 on PR #100 and PR #104 `34f7e9c9`; x64 on PR #99 `b6d732b0` and PR #104 `34f7e9c9`.
    - Earlier snapshot in the table: 11 exit-75 refusals across 7 heads, on both architectures and three job types,
      since about 15:10Z on 2026-12-24.
- **Open follow-ups:**
  - `N-P46` (guard tidy) and `N-25da` (from PR #106).
  - `N-P47`: no stall timeout on the package download in the install tests (harness-only options to weigh).
  - `N-P49`: proposal to extend `ci-preflight-retry` to the `container` workflow's `compose-stack` job.
  - `N-P50`: proposal to weigh a bounded second automatic retry (proposal only).
  - Make the wording-branch test (`N-25cx`) self-contained so it does not depend on test order.
  - At 320 px the visible schedule hint fills its reserved height exactly, and 200% text zoom is untested.
  - Possible extra diagnostics on the exit-75 branch (parked).
  - Closed / completed items noted: draft PRs #84 and #85 have both taken `bd8178df` and report role-label guard 0
    findings (engineer-reported); `N-P48` is closed by the programme map's re-stated R11–R17 subsection in draft PR #84
    (not yet merged).
- **Owner server note:** the live server is still on an older release; upgrade commands pinned to `9a985f5e` remain
  current because the later merges (`60e4bf90`, `dbb51c36`, `dfa32b8f`, `5fcb284c`, `bd8178df`) changed only docs,
  comments, tests, and CI; 24 migrations (`0000`–`0023`).

## Increment 28: customer workspace, dashboard and orders list (merged 2026-12-25 as `14d51ec4`, PR #112)

Branch `feat/increment-28-customer-workspace`, PR #112. Contract: `docs/engineering/INCREMENT_28_CONTRACT.md`
(Revision 6, updated in Slice 0 with `N-28u` and `N-28v`). Merged to `main` on 2026-12-25 as
`14d51ec473f1485dc2100737271f4bebf7d07be6` (merge commit, parents `fe3e5c5bedbd97720a3a461188a2292992fe37ce` and
`baacd27df1cb597ddc702391a60121d5d98f4f31`, tree `b551f5059698f57da37d950de872912b4e4998c0` equal to head tree; one
trailer; branch kept). Zero database migrations (schema remains 24 migrations, `0000`–`0023`).

Scope delivered across Slices 0–5 plus QA (`G1`–`G12`, `Q1`) and review (`R1`–`R4`) corrections:

- **Server (`server/modules/orders`):** `orders.dashboardSummary` (`api` rate limit; returns caller-scoped
  `activeCount`, `completedCount`, `needsAttentionCount`, `capped`, and `upNext`, with a 500-active-order evaluation
  ceiling showing `500+` when `capped` is true, `N-28x`), optional `bucket` enum (`all`, `active`, `needs_attention`,
  `completed`, `canceled`) and `api` rate limit on `orders.list`, and `/orders/:publicId/tasks` links on customer
  action-needed notices and e-mails (`N-28j`).
- **Client (`client/src/features/{dashboard,orders,engagement}`):** redesigned customer dashboard filtering the legacy
  `engagement.customer_overview` widget key (`G1`) and omitting/not querying `Unread messages` and `Recent messages`
  for staff viewers (`L-28n`); `/orders` status bucket chips; six-tab customer order workspace (`Overview`,
  `Your tasks`, `Files`, `Messages`, along with `Questions & answers` and `Activity`, plus preserved sub-routes `/invoices`,
  `/sharing`, `/refund`, `/acceptances`) with server-owned `OrderPhaseStepper` progress, single lifted
  `orders.stages.workspace` query (`E5`), shared `resolveOrderCustomerActionState` for the `Your tasks` badge and
  `OrderNextActionBanner` (`G2`, `G8`, `R4`; `"Order complete"` gated strictly on `order.statusKind === "terminal"`
  after workspace load), phase-name action labels and headings without index prefixes (`N-28t`, `N-28u`, `N-28v`,
  `Q1`), Viewer and Contributor read-only states (`N-28w`, `LD-28-1`, `G3`, `G7`, `G11`, `R3`), header
  `CustomerOrderActionButton` navigation and `#order-wizard-anchor` focus across tabs and sub-routes (`G10`),
  scrollable 44 px narrow tabs via `RouteTabs` `narrowMode="scroll"` with default classes byte-identical to `main`
  (`G5`, `R1`), mobile quick-action shortcuts (`E4`), unknown-tab fallback (`N-28c`), legacy `#order-wizard-anchor`
  normalization (`G6`), 44 px touch targets on account action buttons and standalone customer links (`G4`, `G9`), and
  unique accessible names on `/messages` row actions.

Verification:

- **Head CI at `baacd27d` (lead-verified):** 18 success, 2 skipped, 0 failure; `native-install` green on attempt 3
  after refusals on attempts 1 and 2. **Engineer-reported:** both re-runs were started by the automatic retry (runs
  `51788466443` and `51788747898`), the first live use of the `N-P50` second retry.
- **CI on `main` at `14d51ec4` (lead-verified):** 19 success, 3 skipped, 0 failure, all attempt 1, `tests` job success.
  **Engineer-reported counts:** node 247 files / 3,423 passed + 4 todo, jsdom 142 files / 2,122 passed.
- **Client maintainer (`baacd27d`, engineer-reported):** `tc`, `lint .`, full client suite 142/142 files (2,122/2,122
  tests), client + server production build, `label-guard` 0 findings, guide overlap 0/0/0/0.
- **Security reviewer (`baacd27d`, reviewer-measured):** GO, no findings (overlap clean, 18 `client/src/features/orders`
  test files 413/413 passed, lint 0 on changed client files, mutation checks verified).
- **Browser QA (tester-reported):** three runs against native builds on `rp_qa_inc25` (synthetic data only) — initial
  pass on `35aa0bc3` (9 passed, 6 failed, 12 findings `S28-1`–`S28-12`), re-test on `1e9e4708` (closing `S28-1`–`S28-12`
  with new findings `S28-13`–`S28-15`), and narrow re-check on `baacd27d` (all items PASS across 320 px, 768 px, and
  1280 px in light and dark themes). Dispositions for `S28-1`–`S28-15`: `S28-1`, `S28-2` (standalone links), `S28-3`,
  `S28-4`/`S28-5`, `S28-7`, `S28-8`, `S28-10`, `S28-11`, `S28-12`, `S28-13`, and `S28-15` fixed in PR #112; `S28-6`
  fixed under `Q1`; `S28-9` withdrawn under `LD-28-1`; `S28-14` and shared `Breadcrumbs` size deferred to `N-28z`.
- **Not tested:** Phase I (P101) / Phase II (P201) — queued to non-resolving example hosts, delivery simulated; real
  delivery, Retry and Redeliver not tested; staff dashboard order tiles (staff accounts cannot own orders); 500+
  capped state and failed phase-data load in a browser; physical devices; ~80-character phase name (designer caps
  labels at 60, 59 used and accepted by the lead); phase questions in the keyboard run; OS file chooser by keyboard;
  legacy order at `awaiting_customer`.

Deferred follow-ups:

- **`N-28y`:** read-only waiting reason for non-owner members needs a separate server field designed with the role work
  in increments 30/33.
- **`N-28z`:** shared `Breadcrumbs` 44 px touch targets and `RouteTabs` `"Scroll tabs left"` / `"Scroll tabs right"`
  36×44 px buttons at 320 px deferred to the later global target-size PR alongside Button disabled-contrast.
- **`N-28aa`:** gate the order message composer on the server's `canPost` flag rather than `accessRole`.

## 2026-12-25 CI & docs merges (PR #108, PR #113, PR #114, PR #115) and `N-P52`

- **PR #108 — documentation record of early 2026-12-25 UTC merges** (merged as `4ca4b7d91baeffca37b04a78d22908fabbe8f38e`,
  parents `f82f32aa` + `de930755`, tree `158de9b9`; 4 Markdown files): records PR #105, #107, #84, #85, #109, #110,
  and #111, rulings `LD-P22`–`LD-P25`, `LD-25-27`, and `L-CI39`–`L-CI42`, and refusal/stall counts. `main` CI
  (engineer-reported from check runs and saved logs): 21 success, 6 skipped, 0 failure; `ci`, `security`, and
  `container` passed on attempt 1 (`tests` server 245 files / 3,373 + 4 todo, client 139 files / 2,093, guard 0
  findings); `native-install` `51762430485` ACME cell refused on attempt 1 and automatic attempt 2, then passed 7/7 on
  attempt 3 after one hand re-run under `L-CI43` (first case where the single automatic retry was not enough).
- **PR #113 — pre-flight retry newest-run guard (`N-P51`)** (merged as `769d57633d21d842a3571b51c890323b11869c50`,
  parents `4ca4b7d9` + `0ec9dc55`, tree `1fbf0453`; commits `775f4318`, `0ec9dc55`): checks the latest 100 runs of the
  workflow by numeric workflow ID (digits checked) and re-runs nothing when a newer run exists for the same branch from
  any event, failing closed on missing or malformed lists (`LD-P25`). `main` CI: lead-verified `tests` 3,386 + 4 todo,
  client 2,093, guard clean, CodeQL "7 result(s), 3 accepted, 0 stale"; engineer-reported check-run API count 23
  success, 10 skipped, 0 failure. Closes `N-P51`.
- **PR #114 — native-install diagnostics on cancel and runner apt limits (`N-P47`, `LD-P26`)** (merged as
  `d36e1bf6bc5c1091c0f936e945cbab5a2f872a30`, parents `769d5763` + `dbdf767a`, tree `a74dbd90`): runs diagnostics on
  `failure() || cancelled()`, lists processes newest first (~60 rows, command name only), bounds each command to 20 s,
  filters TCP state to apt download methods only, and prints the runner's apt limits in one read-only line. The
  runner-only apt override was withdrawn under `LD-P26` after `6c41563c` showed the runner image already sets
  `Acquire::Retries "1"` and 15 s timeouts read after `/etc/apt/apt.conf.d/` (stall cause remains unknown). `main` CI
  (lead-verified): 22 success, 16 skipped, 0 failure; `native-install` `51769985226` green on attempt 4 after refusals
  on attempts 1–3 (`L-CI44`, `L-CI45`); `tests` 3,392 + 4 todo, client 2,093, guard 0 findings, CodeQL "7 result(s), 3
  accepted, 0 stale". Closes `N-P47`.
- **PR #115 — second automatic pre-flight retry and digit-only job ID guard (`N-P50`, `LD-P27`, `LD-P28`)** (merged as
  `fe3e5c5bedbd97720a3a461188a2292992fe37ce`, parents `d36e1bf6` + `e6175f4d`, tree `6362b134`; commits `55559ec4`,
  `e6175f4d`, 6 files): adds a second and last automatic pre-flight re-run after attempt 2 (at most 3 attempts; requires
  every failed attempt-2 job to be a refusal and its attempt-1 namesake to have been a refusal with complete evidence,
  plus the newest-run guard) and enforces digits-only job IDs in both the shell log loop and
  `preflight-retry-decide.mjs` (failing closed). Head CI at `e6175f4d` (lead-verified): 18 success, 2 skipped, 0
  failure (`native-install` green on attempt 4 under `L-CI46`/`L-CI47`). `main` CI at `fe3e5c5b` (lead-verified): 19
  success, 4 skipped, 0 failure, all attempt 1. Closes `N-P50`.
- **`N-P52` refusal-rate study (engineer-measured, closed; leads to `LD-P29`):** across 2026-12-24 11:00Z to
  2026-12-25 10:59Z (`native-install` and `container`, all attempts, excluding PR #114 `6c41563c` exit-1 apt check),
  pre-flight refusals were 74/944 (8%) on x64, 46/395 (12%) on arm, and 120/1,339 (~9%) overall (most hours 5–14%,
  10:00Z hour 15% with arm 9/31 = 29%). Refused and passing logs of the same cell used identical runner images
  (`ubuntu-26.04-arm 20261213.214.1`, `ubuntu-26.04 20261214.36.1`, provisioner `20261207.648`). In 10 refused logs,
  `outbound-proxy` (parent PID 1) started 10–15 s after PID 1 at boot and had been up 00:33–20:16 at refusal (versus
  15–20 s for `Runner.Listener`). Under `LD-P29`, no bounded wait is added before the port check refuses.
- **Parked CI follow-ups:** `N-P53` (cosmetic step-summary heading fallback `"attempt 1"` when `run.json` holds an
  attempt other than 1 or 2) and `N-P54` (proposal, needs lead's word: one read-only line on the passing pre-flight
  branch reporting whether an `outbound-proxy` process exists and its loopback address and port).
- **Owner server note:** `main` is at `14d51ec473f1485dc2100737271f4bebf7d07be6` (now including Increment 28 product
  code with zero new database migrations; schema stays at 24 migrations `0000`–`0023`). Full ruling wordings
  (`L-CI43`–`L-CI47`, `LD-P26`–`LD-P29`, `LD-28-1`, `G1`–`G12`, `Q1`, `R1`–`R4`) and tester findings (`S28-1`–`S28-15`)
  are recorded in `docs/session-logs/2026-12-25-session-01.md`.

## Increment 25: factory reset (merged 2026-12-24 as `9818d2ba`, PR #78)

Branch `feat/increment-25-factory-reset`, PR #78. Contract: `docs/engineering/INCREMENT_25_CONTRACT.md`. Merged to
`main` on 2026-12-24 as `9818d2ba` (merge commit, parents `22646903` and the final head `8c1fe0e7`) with the lead's
authorisation. Migration `0023_increment_25_factory_reset` (additive, new table `factory_reset_runs`): 24 migrations
(`0000`–`0023`), renumbered from `0022` after increment 26 merged (lead ruling).

Verification:

- **CI on the final head `8c1fe0e7`** (lead-verified): 17 success, 2 skipped, 1 failure after one rerun of the failed
  jobs. All four native upgrade cells, the two self-signed auto-install cells, the migration check (`drizzle-kit
  generate` reports no changes) and the tests job passed (server 241 of 241 files, 3234 tests passed and 4 todo;
  client 139 of 139 files, 2091 tests passed). The failure is L-CI16 below.
- **CI on `main` at `9818d2ba`** (lead-verified): 19 success, 1 skipped (Dependency review), 1 failure (L-CI17
  below). The tests job passed with the same counts as the final head.
- **Review** (reviewer-measured, lead-reported): go for the whole pull request at `8c1fe0e7`. On `58259cea` the
  reviewer ran type-check and lint, 56 server test files with 882 tests (factory reset, audit, SIEM, platform,
  promotions, storage, SharePoint, SSO and the 7 factory-reset integration files) and the client factory-reset suite
  (36 tests), plus mutation checks of the reset logic; on `8c1fe0e7`, the client factory-reset suite (36 tests) again,
  with the two mutations for the last test-only change.
- **Live QA** (tester-reported, not clicked by the lead): passed on `58259cea`, whose product code is identical to
  the final head (the only change since then is one client test file).
- **Not tested:** real P101 and P201 delivery to the production receiver after a reset; Retry and Redeliver;
  the Docker install path of the reset; promotion batching at volume; off-server copies of backups; a live server.

Follow-ups recorded at merge (IDs only; details in the contract and review notes): N-25ci, N-25cj, N-25ck, N-25cb,
N-25by, Q25-14, N-25cl, and L-25cm (the client factory-reset focus test Q25-2(b) failed once in CI, see L-CI18;
being investigated: product focus timing is ruled out first, then a test-only fix in its own pull request).

CI notes (runner set-up refusals, the runner exit 75 at "Make the runner look like a new server", the runner's own
`outbound-proxy` on port 443 of a loopback address; no product step ran in any of them; saved logs kept):

- **L-CI15** (PR #78 head `fb8e9bee`): "upgrade from 89c5cb8 on ubuntu-26.04" refused; accepted without a rerun
  because the arm64 cell of that baseline passed.
- **L-CI16** (PR #78 final head `8c1fe0e7`): "auto-install (public certificate path, ACME test authority)" refused on
  the first run and on its one rerun; accepted because the same job passed on `58259cea`, and the only change since that
  head is one client test file.
- **L-CI17** (`main` at `9818d2ba`): "auto-install (ubuntu-26.04-arm, with alias)" refused; accepted without a rerun
  because the tree of `main` is identical to the tree of `8c1fe0e7`, where that job passed, and the certificate job
  passed on `main`. Every L-CI3 cell has a passing run on this tree across the two runs.
- **L-CI18** (PR #99 head `b6d732b0`): the tests job failed in the client step on one factory-reset focus test,
  Q25-2(b), which asserts focus immediately after the error text appears; the server step passed (242 files, 3255
  tests). Two other jobs stopped at the runner refusal. The run was superseded by a new head; no rerun.

Open notes from the build (follow-ups found during the build; owner decisions, no change made unless stated):

- **T-2** (Low, owner: automations): `server/modules/automations/service.ts` (around line 4264) tests
  `users.status = 'tombstoned'`, which is not a status value. It is harmless because the same condition also tests
  `purged_at`, but misleading; correct it.
- **T-3** (Low, owner: compliance): `acceptanceLogService.ts` (around lines 2204–2226), `policiesService.ts` (around
  line 2499) and `compliance/portableService.ts` (around lines 245 and 290) join `users` by role with no liveness
  check, so an ordinarily purged account may appear in those views. Add the liveness predicate with tests. Not a
  factory-reset exposure.
- **N-25j** (owner: identity; declined for now): moving the held-run check into `insertUser` would need the
  `factory_reset_runs` table in 42 test schemas across modules. The central gate and `provisionLocalAccount` already
  cover every route.
- **L-25x** (fixed in this branch; proof is CI only): `deploy/upgrade.sh` now restarts the old release when the
  third factory-reset check (the one after the services stop) finds an open reset. It still exits non-zero, and it
  stays fenced and stopped when the table cannot be read. This path is proven only by the native-install CI job
  (`scripts/ci/native-install-upgrade.sh`); there was no local run of it.
- **N-25u** (done): `upgradeGateSql.test.ts` checks that the held-run SQL in `upgrade.sh` equals
  `HELD_SQL_DB_CLOCK`, and checks the three call points.
- **N-25y** (owner: delivery): `rp-docker.sh` takes no deploy lock for the release command; document it as
  single-operator.

## After increment 26: merge record and audit digest fix (PR #86, PR #89)

- **PR #86** (docs only: this file, APPLICATION_CONTEXT, the session log of 2026-12-23 and its index row): merged as
  `662d75ee` (merge commit, parents `4f7abe97` and `1ac76faa`; the merge tree equals the tree of `1ac76faa`) with
  the lead's authorisation. CI on the head `1ac76faa` (lead-verified): 16 success, 2 skipped, 2 failure; both
  failures stopped at "Make the runner look like a new server" with the runner exit 75 (saved logs
  `job-159018849395.log`, refusal line 422, and `job-159018849205.log`, refusal line 430). Upgrade baseline
  `89c5cb8` was green on x64 and `f251a10` on both architectures; the lead accepted the single auto-install arm64
  job without a re-run, for that PR only (four Markdown files; the same tree without the docs passed that job on
  `main` `4f7abe97`). Owner-guide overlap on the added lines (reviewer): 0 runs at 12, 8 and 6 words.
- **CI on `main` at `662d75ee`** (lead-verified): 18 success, 1 skipped (Dependency review), 1 failure: "auto-install
  (ubuntu-26.04-arm, with alias)", job 159026430411, a runner set-up failure, not re-run. It stopped at "Make the
  runner look like a new server" with the runner exit 75 (saved log `job-159026430411.log`, refusal line 418, exit
  line 424); every later step was skipped. Accepted by the lead for that commit only (docs only on top of
  `4f7abe97`); this does not relax L-CI3.
- **PR #89** (L-A2, audit digest): `server/modules/audit/envelope.ts` keeps the `digest` attribute on
  `workflow.exported`, `workflow.import_previewed` and `workflow.imported` when it is exactly 64 lowercase hex
  characters, and forwards it to external projections and SIEM under the same rule; other values are still dropped.
  Tests added in `server/modules/audit/formats.test.ts`. Local suites (engineer-reported): type-check and whole-repo
  lint clean; `formats.test.ts` 24 of 24, `rfc5424.test.ts` 30 of 30, `workflowTransfer.test.ts` 21 of 21; the full
  suite was not run locally. Code review: approved at the head (lead-reported). CI on the head `3e888202`
  (lead-verified): 18 success, 2 skipped, 0 failure. Merged as `242fa6b5` (merge commit, parents `662d75ee` and
  `3e888202`; the head was cut before `662d75ee`, so the merge also carries the PR #86 docs) with the lead's
  authorisation. CI on `main` at `242fa6b5`: 18 success, 1 skipped (Dependency review), 1
  failure: "auto-install (ubuntu-26.04, no alias)", job 159037652569, a runner set-up failure, not re-run; it stopped
  at "Make the runner look like a new server" with the runner exit 75 (saved log `job-159037652569.log`, refusal line
  419, exit line 425). Lead ruling on this failure: accepted for this commit only: the code change is
  the two files of PR #89, whose head passed 18 checks with 2 skipped; the failure is a runner set-up refusal before
  any product step; one rerun of that job was authorised. The rerun (attempt 2, job 159048418181) stopped the same
  way: "Make the runner look like a new server", the runner exit 75 (saved log `job-159048418181.log`, refusal line
  419, exit line 425). Not rerun again. This is not a relaxation of L-CI3 for pull requests.
- **L-CI4, ruled by the lead; merged as `f56ede34` through PR #92:** the runner set-up refusal (runner exit 75, the runner's
  own `outbound-proxy` on port 443 of a loopback address) stopped 8 jobs across 6 runs on 2026-12-23, on both x64 and
  arm64. Passing and failing jobs ran on the same runner image versions, so the refusal does not follow an image
  version or an architecture. The change in PR #92 is a measurement plus a bounded wait and may not fix anything:
  1. `scripts/ci/runner-port-check.sh` prints the listener table when the ports are free.
  2. Only when every busy listener is that runner-owned proxy on port 443, it checks again every 10 seconds for at
     most 3 minutes and prints each attempt; if the proxy still holds the port at the end, the step exits 75 with
     the same message as today.
  3. Any other listener, or the proxy on another port, refuses at once as today; no workflow file, product step or
     tested address, port or process changes. If the logs show that the proxy never releases the port, the wait is
     removed and the cause is looked at again.
  PR #92 (head `9d754309`, lead-verified): 18 success, 2 skipped, 0 failure. In all 8 jobs that run the check the
  ports were free on the first attempt, so the wait path has not run on a real runner (only in the reviewer's
  stubbed run and a local test), and whether the proxy ever releases port 443 is still unknown. Merged as
  `f56ede34` (merge commit, parents `ff10bb96` and `9d754309`) with the lead's authorisation; branches opened
  before it do not get the wait until they merge `main`.
- **PR #88** (production webhook gates P101 and P201): the automatic P201 request after an intake submission is now
  skipped, with one audit entry, when the workflow has no submit-and-lock intake phase; a manual P201 still needs a
  delivered P101 and the operator's confirmation, and shows a warning instead of being blocked. P101 now waits for
  the payment phase to be passed or the order to be paid when the workflow has a payment phase; without one, it is
  refused only while the order is unpaid or awaiting an asynchronous payment. Workflow validation warns when the
  production integration is on and no intake phase exists. CI on the head `0052e300` (lead-verified): 18 success,
  2 skipped, 0 failure. Merged as `a92c3677` (merge commit, parents `242fa6b5` and `0052e300`) with the lead's
  authorisation. CI on `main` at `a92c3677` (lead-verified): 18 success, 1 skipped (Dependency review), 1 failure:
  Secret scanning, job 159050836870, two false positives from synthetic workflow keys in increment 27 tests (fixed
  by PR #90). Not tested: real delivery to the production receiver, Retry and Redeliver. Follow-ups: N-P7 is handled
  on the increment 27 branch; L-P10 (a paid order in a custom cancelled-type status can still send P101) is open.
- **PR #90** (secret-scanning ignore list): the scan reads the full history of every fetched branch, so two synthetic
  `workflowKey` values in increment 27 test files failed `main` and would fail every pull request. Both lines were
  read and are not credentials; history cannot be rewritten, so `.gitleaksignore` gained one dated comment and the
  two exact fingerprints, with no change to the scan, its rules or its allowlist. CI on the head `b5e48816`
  (lead-verified): 17 success, 2 skipped, 1 failure: "upgrade from f251a10 on ubuntu-26.04", job 159053247218, the
  runner exit 75 (saved log `job-159053247218.log`, refusal line 425, exit line 431), accepted under L-CI3 because
  the arm64 cell of that baseline passed; not re-run. Merged as `ff10bb96` (merge commit, parents `a92c3677` and
  `b5e48816`) with the lead's authorisation. CI on `main` at `ff10bb96` (lead-verified): 19 success, 1 skipped (Dependency review), 0 failure.

## Increment 26: workflow clean-up, cloning, phase questions, customer upload button, folder switches

Owner's request in the session of 2026-12-23 ([contract](../engineering/INCREMENT_26_CONTRACT.md), [session log](../session-logs/2026-12-23-session-01.md)). PR #80, branch `feat/increment-26-workflow-cleanup`, cut from `main` at `7580adb5`, merged with `main` at `cd42b6e2` (`778ebdb6`) and `485a29a1` (`e924dd20`, migration renumbered). Migration `0022_increment_26` (additive, `order_questions`): 23 migrations (`0000`–`0022`). Increment 26 merges before increment 25; increment 25 renames its migration to `0023` when it merges (lead ruling).

<!-- Commits from git log 485a29a1..ea765c73 on the branch; facts checked against the code and contract r2.5; verification facts to be relayed by the lead with their labels. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| H1 | Contract r1–r2.5 with the lead's review points 1–12 and reviewer notes L-26a–L-26k, N-26a–N-26z | client maintainer, observability maintainer, security reviewer, lead | done (`8861b9fd`, `c3a389a3`, `cd10dc83`, `320e79c1`, `57f43a52`, later revisions with the code) |
| W1 | Remove a status from a draft (Remove all references or Remap), from the Statuses step, the canvas and the Phases tab; `blockingDrafts` links on **Order statuses** for `workflows.manage` | client maintainer, observability maintainer | landed; reported by the engineer (`1e740b6c`, `4c9c4bf5`, `c85a904e`) |
| W2 | Larger acknowledgement box and acceptance choice; 44 px targets in the phase editor | client maintainer | landed; reported by the engineer (`1e740b6c`) |
| W3 | **Clone** on workflows and drafts, **Clone as new workflow** on every version, `copyDraftId`, plain **Restore this version** hint, source ids in `workflow.draft.changed` | client maintainer, observability maintainer | landed; reported by the engineer (`c85a904e`) |
| W4 | Phase questions: designer section, validation, migration `0022`, one-time application in the order-locked transaction, **Workflow** label, `order.questions.phase_applied`; review rulings L-26i–L-26k, N-26s–N-26y | client maintainer, observability maintainer | landed; reported by the engineer (`c85a904e`, `c1b0c1cd`, `4bbd92b9`, `3e1ac50c`, `ea765c73`) |
| C1 | Customer **Upload a response** from the server flag `canUploadDocument` | client maintainer, observability maintainer | landed; reported by the engineer (`c85a904e`) |
| S1 | Per-phase **Create the Document/Audio folder for each order** switches, stored only when off; lazy creation, never deletes, root anchor always created | client maintainer, observability maintainer | landed; reported by the engineer (`4c9c4bf5`, `c85a904e`) |
| T | Workflow transfer format 6, only when a phase uses questions or a switched-off folder; imports validate questions with the designer rules | observability maintainer | landed; reported by the engineer (`4c9c4bf5`, `c1b0c1cd`) |
| UI | Pending toast and UI timers cleared on unmount | client maintainer | landed; reported by the engineer (`65ddec7f`) |
| QA fixes | First clicked pass D1, D2, D3, D5, D6 | observability maintainer, client maintainer | landed; reported by the engineer (`6cb35ff7`, `bb8c3aeb`, `4d3f9ae8`) |
| QA fixes 2 | Retest focus defects D6a–D6f and D7 | client maintainer | landed; reported by the engineer (`e5d6788d`) |
| QA fixes 3 | Second retest: D7-r1, D6g, D6h, D7-r3, D7-r2a, D7-r2b | client maintainer | landed; reported by the engineer (`5e618af3`, `d2a25c5e`) |
| Docs | ADMIN_GUIDE, WORKFLOW_TRANSFER, UPGRADE, this file, APPLICATION_CONTEXT, session log | delivery maintainer | `48e2a686`, `9cd98393` (comment-only workflow note), `c5a8b80b`, `f5b38430`, `cc0e0730`; merge record in a later docs PR |

Not changed: stored workflow definitions, their digests and v5 exports; orders stay on the workflow version they started on; `order_questions` stays out of portable export; the rule for customer answers and staff questions (only template prompts refuse bidi override and isolate characters).

Assumptions put to the owner (contract): W2 enlarges both candidate controls because the highlight screenshots did not arrive; C1 puts the button in both feedback boxes; W4 questions are free text only; S1 keeps the admin Default folders.

Verification:

- **Code head:** `ea765c73` (with `main` `485a29a1` merged in `e924dd20`) for the first pass; then the fix head
  `4d3f9ae8`. This docs commit changes docs only.
- **CI on `ea765c73`** (lead-verified): 18 success, 2 skipped, 0 failure after attempt 2 of the run. On attempt 1,
  "upgrade from 89c5cb8 on ubuntu-26.04-arm" and "auto-install (public certificate path, ACME test authority)"
  stopped with the runner exit 75 at "Make the runner look like a new server" (a runner-owned process on port 443 of
  a loopback address, confirmed from the saved logs `job-158719909559.log` and `job-158719909304.log`); the x64 cell
  of that baseline passed, and the lead accepted the single-cell certificate job under the L-CI3 rule. CI on the docs
  head is the result of record.
- **Local suites** (engineer-reported by observability maintainer): type-check and whole-repo lint clean; `drizzle-kit
  generate` reports no changes. Full server run under Node 20: 2845 passed, with 4 files (mail suites) not loaded.
  Those 4 files pass under Node 22 (22.22.0, on `ea765c73`: 4 of 4 files, 102 of 102 tests, exit 0). No single full
  local run under Node 22 was done.
- **Code review** (security reviewer, source reading only, no tests run): approved at `ea765c73` for what was
  read. Not read: `workflowTransfer.test.ts`, the increment 24 content arriving through `main`, the toast change
  `65ddec7f` and `shared/orderFolderPlan.ts`.
- **Live QA, first pass** (tester-reported by identity maintainer, not clicked by the lead; exactly `ea765c73`;
  synthetic data, no real SharePoint): passed the upgrade to `0022`; W1 apart from D1; W2 apart from D5; W3 clone and
  restore; W4 questions, including right-to-left text; C1 **Upload a response**; the S1 folder plan; a format 6 round
  trip; the audit events; 0 axe violations. Defects found:
  - D1, Medium: the Start status could be remapped to the final status **Canceled** in the remove dialog.
  - D2, Medium: a published version 1 with a markup prompt could not be imported.
  - D3, Low: the folder summary still showed an Audio folder whose switch is off.
  - D5 and D6, Low: minor accessibility findings.
  - D1, D2, D3, D5 and D6: fixed on this branch up to `4d3f9ae8` (retest below). D4 is follow-up L-A2, below.
  - Not clicked in the first pass: the administrator screens at 320 and 768 px, the whole designer by keyboard only,
    real SharePoint.
- **CI on `4d3f9ae8`** (lead-verified): 18 success, 2 skipped, 0 failure on the first attempt.
- **Code review of the fixes** (security reviewer, source reading only): approved the delta
  `ea765c73..4d3f9ae8`.
- **Live QA, retest on `4d3f9ae8`** (tester-reported by identity maintainer, not clicked by the lead; clean synthetic data
  after a database reset, no real SharePoint): D1, D2, D3 and D5 pass; no overflow at 320 and 768 px on 9
  administrator views; an existing order stays on its workflow version and advances. Open focus defects found:
  D6a–D6f and D7, fixed in `e5d6788d` (retest below). Not tested on this head: real SharePoint, an axe rerun, focus
  in the customer upload panel.
- **CI on `f5b38430`** (lead-verified): 18 success, 2 skipped, 0 failure.
- **Live QA, retest on `f5b38430`** (tester-reported by identity maintainer, not clicked by the lead; synthetic data):
  D6a–D6f and D7 pass; the customer view of the version 1 order passes; focus in the customer upload panel passes;
  the customer phase page has 0 axe violations in light and dark; D1, D2 and D5 show no regression. Found and fixed
  in the same push as this docs commit (engineer-reported until a retest):
  - D7-r1: the replacement-status hint is built from the exclusions that apply.
  - D6g: the accessible names of the remove controls and the renamed switches and radio buttons contain their visible
    labels (WCAG 2.5.3).
  - D6h: focus returns to the opening control after the "draft exists" dialog.
  - D7-r3: the names of the **Remove question** buttons include the phase.
  - D7-r2a: wording of the markup message only.
  - D7-r2b: the canceled-start problem was listed twice; the client lists it once if that was the cause.
  - Not tested: real SharePoint. Not rerun on `f5b38430` (passed on `4d3f9ae8`; only client code changed since): the
    D2 round trip, 320 and 768 px, and the button label.
- **Final head `cc0e0730`** (client fixes `5e618af3` and `d2a25c5e` and the STATUS commit on top of `f5b38430`).
- **CI on `cc0e0730`** (lead-verified): 18 success, 2 skipped, 0 failure on attempt 2. On attempt 1, three jobs
  stopped with the runner exit 75 at "Make the runner look like a new server", each refused because the runner's own
  `outbound-proxy` held port 443 on a loopback address (saved logs, refusal line): "upgrade from f251a10 on
  ubuntu-26.04-arm" (`job-158972291842.log`, line 420), "upgrade from 89c5cb8 on ubuntu-26.04"
  (`job-158972291711.log`, line 420) and "auto-install (ubuntu-26.04, no alias)" (`job-158972291617.log`, line 428).
  The lead allowed one re-run of the failed jobs; it also re-ran the four other native-install jobs of that run, and
  all seven passed.
- **Code review** (security reviewer, source reading only; tests not read): approved at `cc0e0730`.
- **Live QA, final retest on `cc0e0730`** (tester-reported by identity maintainer, not clicked by the lead; synthetic
  data): all pass: D7-r1 (3 cases), D6g (0 axe violations), D6h, D7-r3, the markup message, the canceled start
  listed once, and D6a–D6f.
- **Production P101 and P201 on `cc0e0730`** (tester-reported by identity maintainer, up to the send): preview,
  eligibility, the manual queue and the automatic P101 on a recorded payment work on a version 1 order, a version 3
  order (sole-start remap and questions) and a cloned order; the automatic P201 at the phase 1 lock is refused while
  P101 is not delivered; the manual P201 works after a simulated P101 delivery and needs the artifacts confirmation;
  a clone does not carry over the automatic switches; the settings page lists all workflows. **Real delivery not
  tested:** there is no permitted receiver and the egress allowlist was left unchanged, so every dispatch ended at the
  egress check. Redeliver and Retry not tested. SharePoint not tested.
- **Merged** as `b43d2933` (merge commit, parents `485a29a1` and `cc0e0730`; its tree equals the tree of `cc0e0730`)
  with "MERGE AUTHORISED cc0e0730…" from the lead. CI on `main` at `b43d2933` (read by delivery maintainer): 19 success,
  1 skipped (Dependency review), 0 failure, no re-run.
- **Not tested anywhere:** live SIEM forwarding to an external destination; Safari and Firefox, physical phones,
  screen readers, the owner's server.

Open notes (Low unless stated; owner decisions, no change made unless stated):

- N-26z, accepted as recorded: the single-writer test for `orders` catches literal inserts, aliased imports and raw
  `INSERT`/`REPLACE INTO orders` in `server/` and `scripts/`, not dynamic table references or runtime-built SQL; code
  review stays the second guard.
- N-26x: accepted as is (contract).
- L-26af, follow-up: workflow lists degrade per row when one stored definition cannot be read. Found as D8 on QA data
  published by the pre-fix build; it cannot occur on a released install.
- N-26ac: the import preview uses the fallback status catalogue only; publish is authoritative.
- N-26ad: defer to the status catalogue category when the key is known; keep the "cancel" substring match only for
  unknown keys.
- N-26ae: no re-check when a status catalogue category changes later.
- N-26ag, follow-up: show the phase label error inline before saving.
- N-26ah: the choice in a dialog is keyed by row index.
- N-26ai: the names of the move-question buttons repeat across phases.
- L-P1 and L-P2: production gates; already on `main` before increment 26; a separate PR before increment 27.
- O2: the automatic P201 is not tried again after a later P101 delivery.
- O3: the numbering of the customer buttons differs from the phase name; moved to increment 28.
- O4: a payment confirmed only by a status change does not start the automatic P101.
- L-A2, follow-up (clicked pass D4): the `digest` attribute was dropped from the `workflow.exported`,
  `workflow.import_previewed` and `workflow.imported` audit events (`dropped_attributes=1`); already on `main`
  `485a29a1`. **Fixed** in PR #89 (`242fa6b5`), see above.
- The folder hint in the designer says Default folders apply to the customer and order root folders; the contract's
  suggested sentence was worded differently. ADMIN_GUIDE follows the built text.
- The increment 22, 23 and 24 notes stay open as listed there.

## Increment 24: choose records from tables, workflow export controls, encrypted configuration files

Owner's request in the session of 2026-12-22 ([contract](../engineering/INCREMENT_24_CONTRACT.md), [session log](../session-logs/2026-12-21-session-01.md)). PR #77, branch `feat/increment-24-portable-selection-config`, cut from `main` at `565be7d2`, merged with `main` at `7580adb5` (L-CI1, L-CI2) and `cd42b6e2` (L-CI3). Migration `0021_increment_24` (additive, one enum value): 22 migrations (`0000`–`0021`).

<!-- Commits from git log 565be7d2..48b2ebb5 on the branch; facts checked against the code and the contract's "Deviations and clarifications"; verification facts relayed by the lead with their labels. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| H1 | Contract r1–r3.1 with lead rulings, frozen API, and the as-built "Deviations and clarifications" D1–D11 | identity maintainer, security reviewer, lead | done (`42529c29`, `fe050f36`, `4317824d`, `ed9f519d`, `48b2ebb5`) |
| H2 | Record selection: customer and order pickers with the same matcher as the export, token-bound "select all matching", group closure and mixed (union) selection, pre-flight limits, refusal audit; migration `0021` | identity maintainer | landed; reported by the engineer (`2186e352`, `7c297070`, `c79b43d5`, `23f5f562`, `b07e2d91`) |
| H3 | Workflow export: fresh step-up, refused while jobs drain, stricter rate limit | identity maintainer | landed; reported by the engineer (`959ba5c8`) |
| H4 | Configuration format v2: categories, encrypted-only file, owner import hooks (SMTP, Graph, Stripe, off-site backup, Files, attention alerts), access-critical confirmation, review fixes N12/N13 | identity maintainer | landed; reported by the engineer (`8f215edb`, `e8b4880d`, `81a74a7f`, `204efbaa`) |
| H5 | Settings-path defect fix (C10, below) and the version 1 import rule (L11) | identity maintainer | landed; reported by the engineer (`a2ce8c12`, `8fd96fd5`, `c0243b36`) |
| H6 | Tests added after the review gaps, and review notes N-24a–c: version 1 files through the owner hooks, the `TOO_BROAD` scan cap, roots `TOO_LARGE` when a filter grows after its preview, pre-flight record and object caps, the workflow export rate limit at the HTTP layer | identity maintainer | landed; reported by the engineer (`2d183c1c`, `56a372d8`) |
| H7 | SIEM catalogue and projection for the portable and configuration events | observability maintainer | landed; reported by the engineer (`7e66c90c`) |
| H8 | Client: three tabs on **Portable transfer** (**Business records**, **Workflows**, **Configuration**), record pickers, workflow table, configuration export and import screens; `/admin/settings/transfer` redirects; the old version 1 preview removed | client maintainer | landed; reported by the engineer (`e1df6cb0`, `99a287b3`, `94b7f353`) |
| H9 | Secret scan: the synthetic test value in `8f215edb` renamed and its reviewed fingerprint ignored (D11; carried to `main` in PR #79, L-CI2) | identity maintainer, lead | done (`2fbea704`) |
| Docs | ADMIN_GUIDE, UPGRADE, this file, APPLICATION_CONTEXT, session log | delivery maintainer | this commit |

Not changed: the portable package format (format 3, contract 3.0), the workflow file format, and manual entry of up to 100 public IDs. Configuration files never carry secrets.

Contract deviations and clarifications, as built (contract section "Deviations and clarifications"):

- **D1:** version 1 configuration files. With the owner hooks registered, their connection settings go to the **Connections** category and are applied only through the owner hooks, with every version 2 protection. The `OWNER_MANAGED` skip (L11) stays only where no hook is registered.
- **D2:** selection limits through the frozen API. An id list over 500 is a 400 schema refusal; a capped filter has no token; roots `TOO_LARGE` happens only when a filter grows past 500 after its preview; `TOO_BROAD` is the 20,000-row scan cap.
- **D3:** the SMTP host is compared without regard to letter case, with one rule for the owner page and import (N12).
- **D4:** owner hooks may have a `prepare` step outside every transaction. The SMTP egress (DNS) check runs there, only for the categories chosen on apply, and is re-checked by value inside the transaction (N13).
- **D5:** the import hook registry is emptied when each platform module is created. A container test asserts the exact six owner hooks and their keys after the build, so a change of creation order fails the suite (`56a372d8`, N-24c).
- **D6:** attention-alert import needs `platform.settings.manage` and `ops.alerts.manage`. Off-site backup needs `backup.retention.manage` and `storage.manage`.
- **D7:** the Stripe connection switch can never be imported on (the receiver is inert in this release): a file with it on is rejected `INCOMPLETE_CONNECTION`.
- **D8:** the selection token binds the order filter's dates (N9). Every portable export needs `customers.read_all` and `orders.read_all` besides `portable.export` (N10); the pickers refuse and audit a role without the list capability (N11).
- **D9:** a role refusal of a portable procedure is audited by the router as `authz.access.denied`, and a missing step-up on starting an export as `authz.step_up.required`, each with the procedure path, as before increment 24. `portable.authorization.denied` is the portable service's own check.
- **D10:** test seam. `identity.matchPortableCustomersInTx` takes an optional `rawBudget` (default 20,000) so the `TOO_BROAD` test need not seed 20,000 rows; production callers never pass it. The value is clamped so it can only lower the budget: a safe integer of at least 1 is capped at 20,000, and any other value (missing, fractional, zero, negative, not a number or infinite) is 20,000 (`effectiveMatchRawBudget`, `56a372d8`, N-24a).
- **D11:** the synthetic secret-shaped test value is ignored by its reviewed commit fingerprint.

Verification:

- **Final code head:** `56a372d8` (with `main` `7580adb5` and later `cd42b6e2` merged in). CI on the docs head: to be read by the lead. On the earlier docs head `cb6ce989`, every check passed except "upgrade from 89c5cb8", which stopped three times with the runner exit 75 (L-CI3).
- **Full run** (engineer-reported by identity maintainer): server suite on `48b2ebb5`: 219 files, 2932 passed, 4 todo, 0 failed; type-check and lint exit 0. On `56a372d8`: type-check and whole-repo lint exit 0; the 6 affected test files 193 passed, 0 failed. The full server suite was not re-run on `56a372d8` (it adds 2 tests). Not run by the engineer on either sha: the client suite (no client files changed after `2fbea704`) and `pnpm build`.
- **Code review** (security reviewer, source reading only, no tests run): part C and the review fixes were read before the click pass. The version 1 path with the owner hooks was found to leave the security posture unchanged; the import screen itself was not read. The non-test delta after `2fbea704`, up to `56a372d8`, was read with no open findings (as relayed by the lead).
- **Live QA** (tester-reported by observability maintainer, not clicked by the lead; exactly `2fbea704`, two production-profile instances, one upgraded from 21 to 22 migrations on existing rows and one clean; synthetic data): no blocking defect.
  1. Pickers: name, customer ID and e-mail search; paging; select all matching; mixed customers and orders; manual IDs.
  2. Refusals: selection changed (409), 501 IDs (400), role (403), no step-up (403), maintenance (503).
  3. Round trip A → B with exactly the selected records. The import and the order-group case were done through the API, not the browser.
  4. Three tabs and the redirect from `/admin/settings/transfer`.
  5. Configuration export: 16 categories, **Connections** unticked, encrypted file.
  6. Configuration import: wrong passphrase, changed file, a mail-host change that clears the password, the verified state and the switch, access-critical confirmation, a version 1 checksum-only file refused.
  7. Settings-path fix: 10 generic calls refused with `SETTING_OWNER_MANAGED`.
  8. 13 of the 16 catalogue events seen in the audit log.
  9. Layout at 320, 768 and 1280 px with no overflow, keyboard only, 0 axe violations on 7 views; increment 22 and 23 regression.
- **Not clicked:** the `TOO_BROAD` and `TOO_LARGE` refusals (covered by tests added in `2d183c1c`); an administrator without the mail capability (no such role exists); the workflow export rate limit (test added in `2d183c1c`); SIEM spooling and forwarding of the new events; `portable.export.expired` and `portable.import.verification_refused` (not triggered); the **Orders added via order groups** row in the browser (a client test covers it).
- **Not tested anywhere:** live SIEM forwarding to an external destination; Safari and Firefox, physical phones, screen readers, the owner's server.

Gaps found during review and closed with tests in `2d183c1c` (engineer-reported): the version 1 path with the owner hooks (contract C10.4 rewritten as built), the `TOO_BROAD` scan cap, roots `TOO_LARGE` at export, the pre-flight caps, and the workflow export rate limit (contract A4 clarified, D2).

Open notes (Low unless stated; owner decisions, no change made unless stated):

- **Medium, fixed on this branch.** Defect found on `main`: the generic settings write
  (`platform.admin.settings.update`, `setSecret`, `features.set`) accepted settings that have their own owner page
  and checked procedure: the SMTP, Graph and Stripe connection settings with their secrets and flags,
  `backup.offsite.policy`, the two Files settings and the two attention-alert settings.
  - **Reach:** admin-only with fresh step-up, by a direct API call (not from the UI); not a privilege escalation. Such
    a write skipped the owner's checks: the save-time egress pre-check, the completeness check, clearing of the
    verified state, the `passwordLast4` bookkeeping, the owner's capability and the owner's audit event. The send
    path still runs its own egress check.
  - **Fix:** each `managedBy` setting is now either owner-only (refused by the generic write) or declares the
    owner's `writeCapability`; the registry refuses a key that is neither, and `settingsOwnerBoundary.test.ts`
    walks every key (contract C10). Commits: `a2ce8c12` (generic write path), `8fd96fd5` (settings views show
    owner-only settings and flags read-only, with a link to their owner page).
  - **Follow-up L11** (`c0243b36`, revised as built in D1): with the owner hooks registered, a version 1 file's
    connection settings go through the owner hooks; the `OWNER_MANAGED` skip remains only where no hook exists.
- Low. Not audited: whether each generic-writable owner page (class (b) in C10.1) runs checks beyond the schema,
  the capability and the validators that the generic write also runs.
- Low. `feature.backup.offhost.enabled` (a generic flag from before increment 24) stays writable through
  `features.set`. The backup owner page recomputes it from the backups storage assignment on the next off-site policy
  save, and configuration import recomputes it in the `backup_offsite` hook.
- Low, follow-up outside increment 24: on the operational alerts owner page, `updateReminderConfig` requires only
  `platform.settings.manage` (with step-up); it should also require `ops.alerts.manage`, as contract C10.2 names it.
  Configuration import already requires both.
- Review notes N12 (the SMTP host is compared without regard to case on import) and N13 (egress and DNS checks run
  before the import transaction): fixed in `81a74a7f`.
- Low, accepted risk (reviewer N6): the SMTP page keeps the stored password when the endpoint changes and clears
  only the verified state.
- Configuration files are bound to their passphrase, not to an installation: anyone who knows the passphrase can
  make a valid file. ADMIN_GUIDE says to import only files you made yourself and to treat the passphrase as a secret.
- L-CI1 and L-CI2 were fixed in PR #79 and are on this branch through the merge of `main` `7580adb5`; L-CI3 was
  fixed in PR #81 and is on this branch through the merge of `main` `cd42b6e2` (increment 22 section). Increment 22 and 23 notes L-D1, L-D2 (`mysql2` stays at exactly `3.25.0`; do not merge PR #73), L-D4,
  L-UI1, L-S1 and L-S2 stay open.

## Increment 23: customers choose and change their own sign-in verification method

Owner's request in the session of 2026-12-21 ([contract](../engineering/INCREMENT_23_CONTRACT.md), [session log](../session-logs/2026-12-21-session-01.md)). PR #75, branch `feat/increment-23-mfa-self-choice`, cut from `main` at `d6e3afa4`, merged with `main` at `76d2dd2f` (`aada1802`), with the increment 22 branch at `29f203dc` (`08067ad7`) and with `main` at `7edbc10d` (`b7f9e28e`). Migration `0020_increment_23` (additive): 21 migrations (`0000`–`0020`).

<!-- Commits from git log d6e3afa4..b7f9e28e on the branch; facts checked against the code; verification facts relayed by the lead with their labels. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| G1 | Contract r1–r4: security design review, lead rulings LA1–LA4, frozen API, as-built and review-fix notes | assurance maintainer, security reviewer, lead | done (`8cebd240`, `3b95e5d2`, `0d910f01`, `b5caa769`, `6cbb88f8`, `12363512`) |
| G2 | Server, first sign-in: migration `0020`, settings S1 (`choose`) / S2 (methods customers may choose) / S3 (self-change) with notices and waiting count, `choose_mfa_method` step, session-aware method rule, method recorded only with the first successful proof, cooling stamps | assurance maintainer | landed; reported by the engineer (`0d9e4a95`, `a10e6d73`, `c769c946`, `c9fb7bf1`, `50a3c139`) |
| G3 | Server, self-service change: begin/cancel/commit, step-up with the current method, proof of the new method, shared write with the administrator path, other sessions signed out and the current one rotated, 3 changes per 24 h, 24 h waiting period, mandatory security mail and in-app notice | assurance maintainer | landed; reported by the engineer (`1e84bc20`, `52a9cf36`, `ca5c2f18`) |
| G4 | Review fixes F1–F5, D6 refusal tests, catalogue key checks | assurance maintainer | landed; reported by the engineer (`25fdea7d`, `18bc10c4`, `2ecf6886`, `fb9a51fa`, `481289a5`, `276ee336`, `000213fa`) |
| G5 | SIEM catalogue for the ten new audit events | observability maintainer | landed; reported by the engineer (`eb28d3cc`) |
| G6 | Client: **Sign-in verification** settings page, **Choose how to verify your sign-in** (`/mfa/choose`), **Choose a different method**, **Sign-in verification** card on Security, Credentials tab **Last changed**; fresh session refresh after sign-in steps | client maintainer | landed; reported by the engineer (`ff139fe8`, `7ff059f3`, `43a75695`, `2be10d6a`, `16de4c71`, `50bf5940`, `9314c120`, `e23d5cd5`) |
| Docs | ADMIN_GUIDE, CUSTOMER_GUIDE, UPGRADE, this file, APPLICATION_CONTEXT, session log | delivery maintainer | this commit |

Not changed: staff and administrators stay administrator-set and administrators never use e-mail codes; an account ever set to an e-mail method still cannot be promoted to administrator; the administrator's **Change** signs the user out of every session, as before. Nothing changes on upgrade until an administrator saves the new settings.

Verification:

- **Final code head:** `b7f9e28e` (merge of `main` `7edbc10d`; it adds only main's docs to `000213fa`). Merge conflicts with increment 22 were in `server/modules/siem/catalogue.ts` (increment union line) and `server/modules/siem/rfc5424.test.ts` (both tests kept); the catalogue owner read the resolution. CI on the docs head `fc19bc89` (lead-verified): 16 success, 2 skipped, 0 failure, after one re-run of the known runner exit 75 in the "upgrade from f251a10" job.
- **Full run** (engineer-reported by assurance maintainer, on `000213fa`, the same code as the head): frozen install ok; server 214 files, 2787 passed, 4 todo; client 134 files, 1938 passed; build ok. On `b7f9e28e`: type-check, whole-repo lint and `pnpm audit` all exit 0.
- **Code review** (security reviewer, source reading only, no tests run): approved `aada1802` (server), `12363512` (review fixes F1–F5, SIEM catalogue, client wiring) and `9314c120` (session-refresh failure handling and tests). He also approved `b7f9e28e`, the merge resolution, before the docs push (lead-relayed). Corrected after merge: the docs commit still called this read pending.
- **Live QA A** (tester-reported by observability maintainer, not clicked by the lead; production-profile preview, head `b7f9e28e`, database migrated from 20 to 21 migrations, `mysql2` `3.25.0`, synthetic data): items 1–11 passed.
  1. After the upgrade the settings keep their earlier values.
  2. **Sign-in verification** settings: step-up, warnings, waiting count, 3 audit events.
  3. First sign-in, authenticator path: a session still at the choice step is blocked (redirect, and the API answers 403 `ACCOUNT_STEP_PENDING`); the security mail is queued.
  4. A failed session refresh shows **Retry** on 4 flows, including a staff account.
  5. **Authenticator app or e-mail code** → **Authenticator app** with a recovery code: the other session is signed out; the cancel path works.
  6. The change-limit message shows the server's time (`availableAt`).
  7. Credentials tab texts.
  8. Role and setting guards.
  9. Layout at 320, 768 and 1280 px, keyboard only, 0 axe violations.
  10. Audit Centre events contain no code or e-mail address.
  11. Increment 22 regression.
- **Live QA B** (tester-reported by observability maintainer, not clicked by the lead; development profile, loopback mail sink; same head `b7f9e28e`, a separate throwaway database, no product code edited and no check disabled; the production profile refuses loopback mail by design, so these could not be clicked there):
  1. First sign-in choosing **E-mail code**: the code arrived and the customer was signed in; the `auth.mfa_method_chosen` security mail arrived.
  2. All five switches end to end (e-mail → both, both → e-mail, e-mail → authenticator, authenticator → both, authenticator → e-mail with the removal warning): proof asked each time, the other session went from 200 to 401, the `auth.mfa_method_changed` security mail arrived each time.
  3. A wrong code and a reused sign-in code were refused; codes were refused across purposes both ways (a sign-in code on the method-change screen, a method-change code on the sign-in screen).
  4. Waiting period after a real password change: both e-mail options disabled, and the message showed the server's `availableAt`.
  5. At 320 px: 0 px overflow and 0 axe violations on both code-entry screens.
- **Merged** as `565be7d2` (merge commit, parents `7edbc10d` and `fc19bc89`, tree `d63c0737`) with the lead's authorisation. CI on `main`: one known runner exit 75 in the "upgrade from f251a10" job, re-run once; final 17 success, 1 skipped, 0 failure (lead-verified).
- **Not tested anywhere:** real delivery of codes and security mails to an external mail server under the production profile; live SIEM forwarding to an external destination (the preview had 0 destinations). Also not tested: Safari and Firefox, physical phones, screen readers, the owner's server.

Defect found and fixed during the build: the first client commit made navigation after a sign-in step follow cached session data. A failed session refresh after acknowledging recovery codes could then leave a user on the reissue form. It was found when the first full client run failed an older test, and fixed for all seven callers with tests (`16de4c71`, `50bf5940`, `9314c120`, `e23d5cd5`). Lesson: run the full suites early, not only the targeted tests.

Open notes (Low unless stated; owner decisions, no change made unless stated):

- **L-S2:** since increment 17 the `auth.email_code.*` audit events carry a constant `factor` attribute that their SIEM catalogue entries neither forward nor list as withheld. Nothing leaks: the SIEM projection drops keys a catalogue entry does not list. Found by the new attribute-key check, which covers the increment 23 events only (`276ee336`). Later fix: complete those entries and widen the check to every event.
- Increment 22 notes L-D1, L-D2 (`mysql2` stays at exactly `3.25.0`; do not merge PR #73), L-D4, L-UI1 and L-S1 stay open (increment 22 section); L-CI1 was fixed later in PR #79.

## Increment 22: bulk reconciliation of unknown-outcome jobs

Owner's request in the session of 2026-12-21 ([contract](../engineering/INCREMENT_22_CONTRACT.md), [session log](../session-logs/2026-12-21-session-01.md)). PR #74, branch `feat/increment-22-bulk-reconcile`, from `main` at `d6e3afa4`, later merged with `main` at `76d2dd2f`. No migration: 20 migrations (`0000`–`0019`).

<!-- Commits from git log d6e3afa4..29f203dc on the branch; facts checked against the code. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| F1 | Contract, lead decisions Q1–Q4 | identity maintainer, lead | done (`6df3ddd5`) |
| F2 | Server: `jobs.admin.reconcileMany` (at most 100 ids, typed word, external-systems attestation, step-up, one transaction per item through the single-job rule), `jobs.admin.awaitingReconciliation`, `unreconciledOnly` list filter, failed-item warning without message text, request id returned as the audit reference | identity maintainer | landed; reported by the engineer (`5f286d87`, `3d6955a9`, `94e87482`, `1cab60a0`, `3161126b`) |
| F3 | SIEM catalogue for `job.unknown.acknowledged` and `job.unknown.batch_reconciled` (`batch_id` local only) | observability maintainer | landed; reported by the engineer (`a33194ec`) |
| F4 | Client: **Awaiting reconciliation** filter and selection, bulk dialog, result with audit reference, Maintenance link, reconciliation state inside the **Status** cell (fits 768 px) | client maintainer | landed; reported by the engineer (`bb7d8b92`, `40f6ca5f`, `7a8771d9`, `970ea4fa`, `a7a87733`, `e1f0d27e`) |
| F5 | Tests: awkward values round-trip on real MySQL (L-D3); six-digit checks mask id-shaped tokens (L-T1) | identity maintainer | landed (`5562cef1`, `29f203dc`; `224dfbbd`) |
| Docs | UPGRADE, ADMIN_GUIDE, this file, APPLICATION_CONTEXT, session log, contract cross-link | delivery maintainer | this commit |

Not changed: `deploy/upgrade.sh` and its unknown-jobs check (no bypass); the single **Record reconciliation** on **Job details** (same input, codes and audit event). Nothing is re-run, retried or resent.

Verification:

- **Final code head:** `29f203dc` (adds one test file after `224dfbbd`). CI on the docs head `f2b4efda` (lead-verified): 16 success, 2 skipped, 0 failure. On `29f203dc` the job "auto-install (public certificate path, ACME test authority)" stopped with the known runner exit 75 in "Make the runner look like a new server"; it was not re-run, because the docs commit starts a fresh run.
- **Merged** as `7edbc10d` (merge commit, parents `76d2dd2f` and `f2b4efda`, tree `0696a616`) with the lead's authorisation. CI on `main` (lead-verified): the compose stack job hit the known port-443 runner fault and passed on one re-run; final 17 success, 1 skipped, 0 failure.
- **CI on `224dfbbd`** (lead-verified): 16 success, 2 skipped, 0 failure.
- **Code review** (security reviewer, source reading only, no tests run): approved `7a8771d9…224dfbbd` (lead-relayed).
- **Layout fixes** (tester-measured by observability maintainer): the Jobs table fits at tablet width (768 px) with the reconciliation state inside the **Status** cell (`e1f0d27e`); the Audit Centre reason column and the job type wrap at desktop width through the shared code-identifier wrapping (`a7a87733`).
- **Live QA** (tester-reported by observability maintainer, on head `224dfbbd`, a build with `mysql2` `3.25.0`, preview with synthetic data): all 6 items passed. The clicked pass did not run on `29f203dc`; that head adds one test file only (`tests/sqlEscaping.test.ts`, +63/−6, lead-verified).
  1. Bulk reconciliation end to end: 3 unknown jobs of 2 types, the external-systems tick, the typed word and step-up; the result showed the counts, the audit reference and the link.
  2. The link showed exactly 4 events for the request (1 summary and 3 per-job); reason codes wrap at underscores.
  3. Refusals: a wrong word keeps the button disabled and the API answers 400; sending the same jobs again reports 3 skipped as already reconciled and 0 reconciled; a staff user without the maintenance permission does not see the action and gets 403 on both procedures.
  4. The Maintenance page link opens the filtered Jobs page.
  5. Layout: Jobs has no sideways scroll at 1280 and 768 px and shows cards at 320 px; Audit Centre has none at 1280 px, the older 215 px inside the table frame at 768 px (L-UI1), and cards at 320 px; the dialog works by keyboard only (focus trap, Escape, focus return); 0 axe violations on all views.
  6. Awkward text (quotes, backslashes, emoji, accented and Japanese characters) was saved and read back identically through the Messages tab.
  - Not click-tested: the case where the summary entry cannot be written (covered by tests only).
- Not tested: Safari and Firefox, physical phones, screen readers, a real SIEM, the owner's server.

Reported by the owner (not verified by the team except where stated):

- The owner's server was upgraded from `03d72307` (increment 19) to `d6e3afa4` (increment 21 with its follow-ups). The first attempt stopped at the unknown-jobs check with six `storage.copy_managed_order_file` attempts; the owner recorded the reconciliations one by one and ran the upgrade again. `release.env` shows `RP_RELEASE_REF=d6e3afa400618b75c8bbbe70a809a36f60937564`, the migration step reported "Migrations are up to date (20 applied)", and the readiness check answered ready (owner-reported). The backup taken before the upgrade was verified but has no off-host copy (`local_only`).
- Not verified: the clicked checks of increments 20 and 21 on that server; whether the six files reached SharePoint.

Database driver (PR #76):

- **`mysql2` `3.24.6` → exactly `3.25.0`** for advisory [GHSA-f763-mv98-7rv9](https://github.com/advisories/GHSA-f763-mv98-7rv9). Exposure was low by code reading, not tested: pool sessions set their own `sql_mode` and the migration connection runs fixed SQL. The pin is exact (no caret) so that a plain update cannot move to `3.26` or later, where the driver stops retrieving the server's RSA public key over connections without TLS unless opted in; with `3.27.0` the local server suite failed to authenticate in 99 of 210 files. Merged as `76d2dd2f` (merge commit, parents `d6e3afa4` and `bf63d79f`, tree `a3b5c012`) with "MERGE AUTHORISED bf63d79f…" from the lead. PR CI on `bf63d79f`: 16 success, 2 skipped, 0 failure. CI on `main`: one failure in the tests job (L-T1), re-run once with the lead's authorisation; final 19 success, 1 skipped, 0 failure (lead-verified). Dependency PRs never merge automatically (`.github/dependabot.yml`; workflows are read-only; repository auto-merge is off).

Open notes (Low unless stated; owner decisions, no change made unless stated):

- **L-D1:** the pool's session `SET` (`sql_mode`, time zone) is not awaited before the first query on a new connection; if it ever failed, that connection would run with the server's global settings. Not an injection path after `mysql2` 3.25+. The robust fix (an awaited checkout, or matching server globals plus a check) needs a design decision.
- **L-D2:** `mysql2` is held at exactly `3.25.0`. Moving to `3.26` or later needs a decision: TLS on every database connection including test, or a scoped opt-in for non-TLS development and test only. Lift the pin deliberately together with that decision. Dependabot PR #73 proposes the bump and must not be merged before it.
- **L-D3 (done):** `tests/sqlEscaping.test.ts` round-trips 16 awkward strings (quotes, backslash, NUL, newline, multibyte and others) plus Buffer, Date and boolean values through the application's query path and directly through the pool, and checks that the text-protocol path is the one in use (`5562cef1`, `29f203dc`).
- **L-D4:** the pool does not set the driver's `stringifyObjects` option. With the driver default, a plain object bound as a query parameter becomes the text `[object Object]` (wrong data, not injection) and an array expands into a value list. By reading, not proven exhaustively, no product code binds an object or array as a parameter. Possible hardening: set the option explicitly and add a lint or type guard.
- **L-T1 (done):** a six-digit leak check in `lockedTemplate.test.ts` matched digits inside a random id; the tests now remove id-shaped tokens before matching (`224dfbbd`).
- **L-CI1:** the compose stack job had no exit-75 "runner not usable" classification, so install-vps.sh's port check refused the runner with a generic message that does not name the listener. It failed once on PR #74 (passed on one re-run) and twice in a row on PR #77 head `2fbea704`; in those two failures the cause (the runner's own `outbound-proxy` on a loopback address) was inferred, not shown. Fix (PR "CI: classify the runner's port 443 fault in the compose job (L-CI1)"): the native jobs' classification moved to `scripts/ci/runner-port-check.sh`, and the compose job runs it for ports 80 and 443 before install-vps.sh. Exit 75 and the listener list only when every listener is `outbound-proxy` on a 127.x address other than `127.0.0.1`; any other listener exits 1 and shows the owning process. install-vps.sh is unchanged; nothing is freed or retried. Merged in PR #79 as `7580adb5` (lead-verified CI on `main`).
- **L-CI2:** the secret scan (`gitleaks git` over the full checkout) reads every fetched branch, so an ignore entry that exists only on a feature branch does not cover other branches or `main` until it is merged. Shown in the PR #79 log (job 157883243980): the checkout fetched every branch, including `feat/increment-24-portable-selection-config`; the scan covered 1883 commits; and the single finding was in commit `8f215edb`, which only that branch contains. Inferred, not shown: that gitleaks' default log options include all refs, and that the same finding caused the failures on the factory reset branch after `8f215edb` was pushed (those logs were not read). PR #79 adds the same ignore entry as the increment 24 branch, byte for byte, so the later merge of `main` into that branch is clean. Merged in PR #79 as `7580adb5`.
- **L-UI1:** at tablet width (about 768 px) the Audit Centre events table scrolls sideways inside its frame by about 215 px because seven columns do not fit; the page itself does not scroll. It predates increment 22. The shared table component (`client/src/ui/DataTable.tsx`) has a fixed card/table breakpoint and no per-column hide option, so the fix is a small design change to every table.
- **L-S1 (optional):** CEF destinations carry no `request_id` (the trace id is in `cs2`), so they find a reconciliation batch by trace id; adding `request_id` to CEF is optional.
- **L-CI3:** on PR #77 head `cb6ce989`, the native "upgrade from 89c5cb8" job stopped three times in a row with the runner exit 75 at "Make the runner look like a new server": each runner (image `ubuntu-26.04`, version `20261214.36.1`) had its own `outbound-proxy` listening on a loopback address on port 443 (L-CI1). The installer cannot bind to a chosen address (the nginx template listens on every address and auto-install.sh refuses any listener on ports 80 and 443, in the baseline too), and patching the baseline would test code that was never shipped. Fix (PR "CI: run the native upgrade job on x64 and arm64 (L-CI3)"): the upgrade job runs each baseline on `ubuntu-26.04` and `ubuntu-26.04-arm`, named `upgrade from <baseline> on <runner> (...)`; every step, the port check and exit 75 are unchanged. **Merge rule (cause-based from 2026-12-23, lead ruling):** for each baseline at least one architecture must be green. A job that is not green is acceptable only when a runner pre-flight step refused the runner because the runner's own `outbound-proxy` holds port 443 on a loopback address, with exit 75, and that line is confirmed in a named saved job log, whichever pre-flight step catches it (for example "Make the runner look like a new server" or the compose job's "Ports 80 and 443 are free on the runner"). Anything else, on either architecture, blocks the merge. **Correction (2026-12-23):** arm64 runners are not a separate pool free of this process. arm64 jobs stopped with the same exit 75: the arm64 auto-install job on `main` `485a29a1` (job 158371756925) and the arm64 "upgrade from 89c5cb8" cell on PR #80 head `ea765c73` (job 158719909559), so the two architectures lower the chance that both cells of a baseline stop, but do not rule it out. The rule is applied by people, not by GitHub: `main` has no required checks, and the lead's merge record names the job log that was read (reviewer note N-CI3a). Accepted trade-off (N-CI3b): when an x64 cell stops with exit 75, only arm64 runs the upgrade for that baseline on that PR, so an x64-only upgrade regression could go unseen there; fresh x64 installs are still covered by the self-signed and ACME jobs. Merged in PR #81 as `cd42b6e2`; CI on PR #81 head `22bc7b39` (lead-verified): 18 success, 2 skipped, 0 failure, all four upgrade cells green.
- L-J1 and L-A1 stay open (increment 21 section).

## Mobile design documents (PR #68)

Design proposal only, nothing built: [docs/mobile/](../mobile/README.md) holds the architecture and the phased master prompt for future native iOS and Android customer apps, written by the lead, edited and fact-checked by delivery maintainer against `main` at `a18a052d` (fact-check record F1–F11 at the end of the architecture).

- **Security review** (security reviewer, source reading only, no tests run): 4 Medium, 6 Low and 3 Note findings on `5fa77b9c` (design gaps, no factual errors), all accepted and written into both documents in `6122ccb4` and closed on re-read; follow-ups L7, N4, N5 and N6 applied in `2ac7b301`.
- **PR CI on `2ac7b301`:** 18 runs, 16 success, 2 skipped, 0 failure, no re-runs.
- **Merged:** PR #68 as `1db2cd3b` (merge commit, parents `a18a052d` and `2ac7b301`) with "MERGE AUTHORISED 2ac7b301…" from the lead; the merge tree `3f5c3c4b` equals the tree of `2ac7b301`. CI on `main` at `1db2cd3b`: 18 runs; the job "upgrade from f251a10" stopped with the known runner exit 75 in "Make the runner look like a new server" and was re-run once (`gh run rerun --failed`, which also re-ran the four other native-install jobs of that run); final result 17 success, 1 skipped, 0 failure.
- Not verified: nothing in the documents was built or run; Apple and Google store rules were not re-checked.

## Increment 21: policy centre, order flow, workflow restore, file versions, customer menu

Owner's requests in the session of 2026-12-20 ([contract](../engineering/INCREMENT_21_CONTRACT.md), [session log](../session-logs/2026-12-20-session-01.md)). Draft PR #66, branch `feat/increment-21-policies-order-flow`, from `main` at `a853de0f`. Migrations `0017`–`0019`.

<!-- Commits from git log a853de0f..1334df96 on the branch; facts checked against the code. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| F1 | Contract, lead rulings LA1–LA4, Q2, Q3, Q5, copy-sequence ruling; design review | assurance maintainer, security reviewer | done (`430ee3c4`, `eec928fd`, `19f6705b`, `43ab51d9`, `c652cc25`; corrections in the docs commit) |
| F2 | Orders and workflows: customer phases, exit guard (R12a), order button and `orders.start`, single-forward wording, restore | assurance maintainer | landed; reported by the engineer (`b2d181ea`, `db450e3d`, `377bab37`, `5ff6c819`, `cf12fc76`) |
| F3 | Files: customer version pointer, shared customer filter, staff choice | identity maintainer | landed; reported by the engineer (`58c7a34c`, `e3489748`, `d5367764`, `13545617`) |
| F4 | Policies: bulk add, `/terms`, stamped copies with sequence and history, integrity alert | identity maintainer | landed; reported by the engineer (`43940eb1`, `1b162dfc`, `f3e0dbe3`, `850630d5`, `2ec52029`) |
| F5 | Settings, audit and SIEM: customer menu, business time zone, new events, `compliance` alert source | observability maintainer | landed; reported by the engineer (`fba7f2d8`, `47c14e39`, `c903c6b8`, `a5456368`, `eaa7282f`, `01d53255`) |
| F6 | Client: order buttons, phase editor, restore, file version UI, policy UI, customer menu, print | client maintainer | landed; reported by the engineer (`22dce5e3`, `71c5e956`, `9a621985`, `8ace7a32`, `71b31895`, `48a976d6`, `1c2e8a5d`, `6eb30379`, `1334df96`) |
| F7 | Migrations `0017`–`0019`, integration journeys, CI client step, docs | delivery maintainer | done (`cbff82c4`, `3bfe5b80`, `1df104b2`, `29da81dd`, `839e954f`, `77ab29ae`, `98d5dea0`, `a52f31e1`; docs `6ecab943`); merge record in a follow-up pull request |
| F8 | Isolation probes for `orders.start` and `myAcceptedCopy` | assurance maintainer, identity maintainer | landed (`3e5ca8fc`) |
| F9 | Fixes from the click-through pass: orders (`cdef1701`, `19330ecd`, `a9a97aa3`, `ec6f5ab3`, `86418850`), files (`1ea1dedd`, `50ff5bed`, `87e32d7d`), client (`b6bd9129`, `721953be`, `0f24cb87`, `1f754df9`, `ccb042e4`, `2ab56fb9`, `76405340`, `435aadbd`); orders case 8 (`4302201d`); **Messages** hidden by default (`2f03a3de`) | assurance maintainer, identity maintainer, client maintainer | landed; reported by the engineers |

Verification:

- **Live QA** By observability maintainer at `1334df96`: 13 of 13 cases passed (engineer-reported); record and NOT TESTED list in [INCREMENT_21_LIVE_QA.md](../verification/INCREMENT_21_LIVE_QA.md).
- **Migration check** (observability maintainer): `0016` → `0019` with existing rows passed; drizzle's original `0019` order (drop the old unique index first) failed with MySQL error 1553, so the committed file adds before it drops.
- **CI on `a52f31e1`** (read by delivery maintainer): 18 runs, 16 success, 2 skipped, 0 failure; server step 208 files, 2687 tests passed + 4 todo; client step 133 files, 1890 tests passed. This was the first run on the branch where the client step completed.
- **CI on `6eb30379`** (read by delivery maintainer): the same counts; one native-install job stopped with the runner's exit 75 in the prepare step (job 156176192540) and passed on re-run (156180287896). The single-job re-run re-ran all five jobs of that run; all passed in both attempts.
- **Earlier CI failure on `98d5dea0`** (job 156153283415): two server tests (missing isolation probes, public bootstrap keys), fixed in `3e5ca8fc` and `01d53255`. The four client failures found locally at the same head had not been reported by CI because the client step was skipped; fixed in `1c2e8a5d` (tests) and `a52f31e1` (CI).
- Not tested: Safari and Firefox, physical phones, screen readers, a live summer-time stamp, outbound e-mail and webhooks. Not verified: the owner's installation and its labels.
- **Click-through pass** (observability maintainer, engineer-reported): per-tree results in the [live QA record](../verification/INCREMENT_21_LIVE_QA.md#click-through-pass); the final clicked pass on tree `baecb62d` passed every case.
- **CI on `435aadbd`** (final code head, read by delivery maintainer): 16 success, 2 skipped (Dependency review, SBOM), 0 failure, no re-runs; server 210 files, 2734 tests passed + 4 todo; client 133 files, 1916 tests passed.
- **Code review** (security reviewer, source reading only, no tests run): no open findings on the eighteen commits after `3d314197`; the case 8 commits `4302201d` (server) and `435aadbd` (client) were read on the exact patch bytes and are clean. Merge: see below.
- **Merged:** PR #66 as `964e31d5` (merge commit) from head `6ecab943`, with "MERGE AUTHORISED 6ecab943…" from the lead. PR CI on `6ecab943`: 18 runs, 16 success, 2 skipped, 0 failure (lead-verified). CI on `main` at `964e31d5`: 18 runs; the job "upgrade from f251a10" stopped with the known runner exit 75 in "Make the runner look like a new server" and was re-run once (`gh run rerun --failed`, which also re-ran the four other native-install jobs of that run, all passed); final 17 success, 1 skipped (Dependency review), 0 failure.
- **Follow-ups (later clean-up):** the code comment above `customerAcknowledgementsPending` in `server/modules/orders/stages.ts` still calls the field optional ("absent = 0"); phased orders have no **Waive** button for an outstanding customer item (the way out is **Phases** tab → current phase → **Accept submission**); a customer upload or document requirement on the review status of a locked phase is not shown to the customer; refresh [REQUIREMENTS_REGISTER.md](../verification/REQUIREMENTS_REGISTER.md), whose rows on the SAML, SharePoint and Stripe scaffolds, PI-13 (no GitHub remote), MP-11.6 (scans never run) and MP-11.7 (CI never run) and its summary lists predate the GitHub push and later increments; the runner's exit 75 ("outbound-proxy" on 127.0.0.2:443) keeps recurring on the native-install and upgrade jobs.
- **Follow-up (jobs worker):** the test "refuses to confirm shutdown and marks still-unsettled work unknown" (`server/modules/jobs/jobs.test.ts`) failed once on `main` at `fe804930` (state still "running" when read just after `stop()` rejected) and now waits up to 2 seconds for the marking (test-only change). L-J1 (Low, open, owner decision): when stop times out, the in-flight interrupt is not awaited, so on process exit the unknown marking can fall back to lease expiry (up to 30 s plus the next start's reap) — `server/modules/jobs/worker.ts` stopOnce.
- **Follow-up (automations):** the test "backfills sort_order, reorders rules deterministically, …" (`server/modules/automations/phaseActions.test.ts`) failed once on `main` at `d5fb9362` (the start-up backfill had not committed within a fixed 50 ms) and now waits up to 2 seconds (test-only change). L-A1 (Low, open, owner decision): the start-up backfill of rule order swallows errors without a log line and is not part of a migration, so after a failed backfill older rules keep order 0 until the next restart or an administrator reorder; a rule created on first boot before the backfill commits can run ahead of older rules — `server/modules/automations/service.ts` init. `server/modules/automations/VERIFICATION.md` line 19 names `backfillAutomationSortOrder` and `INT UNSIGNED`, neither of which exists in the code.
- **Merged:** PR #70 (test-only fix for the jobs stop test) as `d5fb9362` (merge commit, parents `fe804930` and `3dbee9d2`; the merge tree `b2d7ca8c` equals the tree of `3dbee9d2`), with "MERGE AUTHORISED 3dbee9d2…" from the lead. PR CI on `3dbee9d2`: 16 success, 2 skipped, 0 failure. CI on `main` at `d5fb9362`, first pass: 15 success, 1 skipped, 2 failure — "auto-install (ubuntu-26.04-arm, with alias)" stopped with the runner's exit 75 and was re-run once (all five native-install jobs passed); the tests job failed in the automations test above and was re-run once with the lead's authorisation. After the re-runs: 17 success, 1 skipped, 0 failure.

## Increment 20: interrupted housekeeping jobs and the upgrade gate

Owner's upgrade of 2026-12-11, about 3:49 AM EST, stopped at the unknown-jobs check ([session log](../session-logs/2026-12-11-session-01.md)). PR #61, branch `feat/increment-20-job-interruptions`, from `main` at `03d72307`; contract [INCREMENT_20_CONTRACT](../engineering/INCREMENT_20_CONTRACT.md). No migration.

<!-- Commits from git log 03d72307..HEAD on the branch; facts checked against the code. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| F1 | Contract, UI strings, deploy review points, amendment 1, amendment 2 (R9b), MemoryMax deviation | assurance maintainer, security reviewer | done (`e26b3d60`, `b5d6ef92`, `fa1fc5b6`, `1ea181ae`) |
| F2 | Superseded settlement for ten scheduled housekeeping types; schedule attention (`jobs.admin.scheduleAttention`); engine-abort rule; vocabulary equality test | assurance maintainer | landed; reported by the engineer (`e135a327`, `3ca15c86`, `0e3a6e5a`) |
| F3 | Four `job` audit events and their SIEM closed vocabularies | observability maintainer | landed; reported by the engineer (`58bca9e1`) |
| F4 | Client: reason line, "A scheduled job is not completing" callouts on Jobs and Maintenance | client maintainer | landed; reported by the engineer (`5ddb7add`, `e6bd2180`) |
| F5 | Upgrade script: unknown-jobs check before and after the build (per-type lines), build priority with preflight fallback, swap line, low-memory warning; CI build-unit probe and synthetic-row cases | delivery maintainer | landed; reported by the engineer (`d07f5efb`, `8a4e2347`) |
| Docs | UPGRADE, BACKUP_AND_RESTORE, Docker README, ADMIN_GUIDE, LOGGING_AND_AUDIT, CHANGELOG, this file, APPLICATION_CONTEXT, session log | delivery maintainer | done (`d90c14a0`); merge record in a follow-up pull request |

Verification:

- Code review by the lead at `0e3a6e5a` (contract, server, deploy, SIEM, client): no open High, Medium or Low; one optional nit kept as a known limit (the audit centre's external export does not type-check the new numeric keys).
- **Live QA** By observability maintainer at `0e3a6e5a`: cases 1–7 passed. Case 8 (the engine-abort rule, R9b) passed in part: the worker-stop abort window was shown live (in case 2), while the heartbeat failure with a live lease and the thrown abort-reason path are covered by unit tests only. Environment: an isolated sandbox installation upgraded from `03d72307`, a local SIEM collector, headless Chromium at 1440 and 320 px. Case 4 used seeded slot rows with expired leases; case 3 used a worker started with a mismatched audit chain key. The deploy script changes were exercised only in CI (the native install and upgrade jobs), not by QA.
- **CI on `0e3a6e5a`** (read by delivery maintainer): 18 runs, 16 success, 2 skipped (SBOM, Dependency review), 0 failure, no re-runs. Both upgrade jobs passed the unknown-jobs cases before and after the build; both auto-install jobs passed the build-unit probe.
- Reviews (lead code review, security design review) were source reading only. Not tested: the owner's server, a real low-memory server, a real SIEM, Safari, phones, screen readers.
- **Merged:** PR #61 as `b4d7b86c` (merge commit) from head `d90c14a0`, with "MERGE AUTHORISED d90c14a0…" from the lead. PR CI on `d90c14a0`: 18 runs, 16 success, 2 skipped, 0 failure (lead-verified). CI on `main` at `b4d7b86c`: 18 runs, 17 success, 1 skipped (Dependency review), 0 failure, no re-runs (read by delivery maintainer).
- **Runner `outbound-proxy`:** decision (iii) unchanged: a job that stops with exit 75 in the prepare step is re-run once by hand on the current head, and the lead is told both job ids.
- Not verified: the owner's server (memory, swap, disk scheduler, whether the lower build priority prevents the interruptions there); the I/O priority settings (best effort); the Docker update path (no gate there, known limit).

## Increment 19: Open SharePoint folder link; flow order for older-format workflows

Owner's prompt of 2026-12-10, 8:05 PM EST ([session log](../session-logs/2026-12-10-session-01.md#increment-19)). PR #58, branch `feat/increment-19-sharepoint-folder-link`, from `main` at `8b922a92`; contract [INCREMENT_19_CONTRACT](../engineering/INCREMENT_19_CONTRACT.md). No migration; 17 migrations stay applied ([UPGRADE](../operations/UPGRADE.md#increment-19-no-migration)). Merged as `aada543c80b90d9e1e64262ac2944afaf1c353af` (merge commit) from head `e391694365a7c70e7333fd562d5cfa2c5e1953b3`. Code head `e3916943`: the docs commit `fbc2d676` sits on `c640293d`, and the SX1 fix `e3916943` came after it.

<!-- Commits from git log 8b922a92..HEAD on the branch; facts checked against the code. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| F1 | Contract, lead decisions H1–H5, security design review DL1–DL4 | identity maintainer, security reviewer | done (`3ae9f34f`, `39ae1f74`, `af55cf1a`) |
| F2 | `storage.orderFolders.links` (query) and `storage.orderFolders.openLink` (mutation): orders.read_all + files.manage, live session, readable order; one read-only Graph lookup; address check; per-user and per-connection budgets; cool-down on Graph 429/503 (R4–R16) | identity maintainer | landed; reported by the engineer (`0e69d808`, review fixes SL1/SL2 `cb60aca4`) |
| F3 | Client: Find SharePoint folder / Open SharePoint folder in the order header and on the SharePoint sync tab (R17–R21) | client maintainer | landed; reported by the engineer (`1265db9c`, `107f2bd9`) |
| F4 | Audit `storage.order_folder.link_issued` and SIEM catalogue (R14–R15) | observability maintainer | landed; reported by the engineer (`cb29621a`, review fix SX1 `e3916943`) |
| F5 | Older-format workflows: steps in flow order; next phase never a closing status | assurance maintainer | landed; reported by the engineer (`d30b4f7d`, `0aa96fb3`) |
| Tests | Unit (`orderFolderLinks.test.ts`), integration journey over HTTP (`journey-folder-link.test.ts`, 9 tests), client tests | identity maintainer, delivery maintainer, client maintainer | landed; reported by the engineer (`0e69d808`, `550063a2`, `c640293d`, `1265db9c`) |
| Docs | ADMIN_GUIDE, storage API.md (`c95d2c60`); CHANGELOG, this file, APPLICATION_CONTEXT, UPGRADE, session log | identity maintainer, delivery maintainer | done (`fbc2d676`); merge record in a follow-up pull request |

Verification:

- Live QA by observability maintainer at `cb29621a` (`c640293d` adds tests only): 8 cases passed, no defects, on a fresh local database with a production-profile build behind local HTTPS, a fake Microsoft Graph and headless Chromium with axe; upgrade from `main` `8b922a92` with 5 seeded orders passed (reported by the engineer, not independently verified).
- Integration journey `journey-folder-link.test.ts` 9/9 at `c640293d`, lint 0 findings, type-check clean (delivery maintainer); the drive-lookup 503 test fails at `107f2bd9` and passes from `cb60aca4`. Assurance maintainer reported `shared/workflowStages` and orders tests 403/403 at `0aa96fb3` (reported by the engineers, not independently verified).
- CI on `c640293d` as read by delivery maintainer: 18 runs, 16 success, 2 skipped (SBOM, Dependency review), 0 failure, no re-runs. CI on `fbc2d676`: 18 runs, 16 success, 2 skipped, 0 failure.
- Not tested by QA: real Microsoft 365; an order with both phase files and order files folders in the browser (unit tests and integration test 3 only); the real 5-minute lifetime on the wall clock (the clock was moved forward).
- **SX1** (observability maintainer, `e3916943`, after live QA): the SIEM projection forwards `route` and `library_kind` only when they hold one of the closed values (`order_files`, `phase_files`, `order_folders`; `sharepoint`, `onedrive`), so `api.request.*` route templates stay withheld as on `main`. Observability maintainer reported `formats.test.ts` 21/21, `rfc5424.test.ts` 24/24, eslint and tsc clean (reported by the engineer, not independently verified). Code review by security reviewer: no open High, Medium or Low at `e3916943` (lead-reported).
- **Lead-verified:** GitHub check runs for PR #58 head `e391694365a7c70e7333fd562d5cfa2c5e1953b3`, read by the lead: 18 runs, 16 success, 2 skipped, 0 failure; 15 commits, 35 files. The lead ran no tests locally; lead-verified items are GitHub reads only. CI on the merge commit `aada543c` is reported to the lead separately by delivery maintainer.
- **Runner `outbound-proxy`:** decision (iii) stands: a job that stops with exit 75 is re-run by hand once and the lead is told. No re-run was needed on PR #58.
- **Open items:** on older-format (format 2) workflows the stepper lists **Canceled** as a trailing step (pre-existing, not caused by this increment); stored progress that was over-counted on older-format workflows was not recalculated (lead ruling: no one-off recalculation; it stays until real progress passes it); an order with both phase files and order files folders, and real Microsoft 365, were not tested in a browser.
- **Not verified:** real Microsoft 365, SharePoint and OneDrive, including the real folder address format, sovereign clouds (refused), `Sites.Selected` access and real throttling (contract section I); what a person with or without library access sees on opening the link; Safari, iOS, Android and screen readers; the owner's server; the rollback notes.

## Increment 18: order flow, file removal, phase messages, SharePoint folder names

Owner's message 56 of 2026-12-10 ([session log](../session-logs/2026-12-10-session-01.md)). Merged: PR #54, merge commit `1632e97` on `main` (`1632e978d81103dde69395eb30fa30d0d78a4b7d`), final head `9a8e2d7d`; code final at `b85c1702`. Migration `0016_increment_18`: additive columns on `storage_managed_order_roots` and one table, `order_file_customer_removals`; 17 migrations after the upgrade ([UPGRADE](../operations/UPGRADE.md#increment-18-and-migration-0016)). Code head at the docs commit: `b85c1702` (after the storage lint fix `17c09f54` and the QA fixes `6b2fe73d`, `b85c1702`).

<!-- Commits from git log at 438cd069; facts checked against the code. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| O1 | Sign-in page: New to ReadyPackets panel, Create an account button (R1) | client maintainer | landed; reported by the engineer (`ba11b102`) |
| O2 | Phase step order, last step Review and accept / Review and submit, phase overview (R2–R4) | client maintainer | landed; reported by the engineer (`711e9d48`) |
| O3 | Customer removal of own documents and audio, format 3 only: `files.customerRemove`, `canRemove`, dialog, limits, removal records purge (R5–R7, R27–R29) | assurance maintainer, client maintainer | landed; reported by the engineer (`e65acf88`, `083356eb`, `daba7a3b`, `28413c7d`, `5aa2372f`, `438cd069`; client `407d17e8`, `6a2f8cac`) |
| O4 | Button wording from the workspace field `next` (R8–R11) | assurance maintainer, client maintainer | landed; reported by the engineer (`ea82a514`, `711e9d48`, `89271f35`) |
| O5 | Files for each phase: overview, decision notice, Order details → Files (R12–R14) | client maintainer | landed; reported by the engineer (`7914dfa0`) |
| O6 | Custom decision message per phase; workflow transfer format 5 (R15–R16, R30) | assurance maintainer, client maintainer | landed; reported by the engineer (`71eecfd5`, `7914dfa0`) |
| O7 | SharePoint and OneDrive order folders by customer ID; migration 0016; reserved IDs refused; switch action and earlier paths (R17–R23, R26, R31) | storage sync maintainer | landed; reported by the engineer (`20986433`, `46ce7578`, `319e3c1d`, `d83907e0`, `ec7edf9c`, `a506b512`, `29f1279d`, `ee8d2644`, `2940e6c6`, `e690755e`, `3ec1c84e`, `321fd4fa`) |
| O9 | QA fixes: `REQUIREMENTS_UNMET` alert with missing items, "Still needed before you continue", lock sentence once; disabled upload box contrast | client maintainer | landed (`b85c1702`, `6b2fe73d`); live re-test pass reported by the QA engineer |
| O8 | Audit and SIEM mapping (R24) | observability maintainer | landed; reported by the engineer (`75bc3a77`, `85bb836f`) |
| Tests | Integration journeys, isolation probe, R19 ruling; no-store on tRPC | delivery maintainer, others | landed; reported by the engineer (`f1267489`, `7a429d13`, `9803851e`, `60e1ef28`, `2f8edf73`) |
| Docs | CHANGELOG, this file, REQUIREMENTS_REGISTER, UPGRADE, ADMIN_GUIDE, ORDER_PHASES_HELP, CUSTOMER_GUIDE, WORKFLOW_TRANSFER, go-live OFL rows, session log | delivery maintainer | done (`9a8e2d7d`); merge record in a follow-up pull request (dialog sentence in ORDER_PHASES_HELP, portable API.md coverage) |

Verification:
- **Lead-verified:** GitHub check runs for `9a8e2d7def47377f5c303e96b2ac8f5df8a7ebe8`, read by the lead: 18 runs, 16 success, 2 skipped (Dependency review, SBOM), 0 failure. This is after two runner-caused failures of "upgrade from 89c5cb8 (pre-existing admin, customer and order)" (job `149447823004`, first run; job `149463814180`, re-run): both stopped in the CI preparation step because the runner's own `outbound-proxy` process listened on `127.0.0.2:443`, before any portal code ran. The third attempt (job `149465012841`) passed every step. CI on the merge commit `1632e978`: 18 runs, 17 success, 1 skipped (Dependency review), 0 failure, as read by delivery maintainer (the lead reads it again before this merge record is merged). The lead ran no tests locally; lead-verified items are GitHub reads only.
- **Engineer-reported:** live browser QA through `b85c1702` (pass after two fixes for defects that predate increment 18); security source reviews, no open High or Medium issue at `b85c1702` and `9a8e2d7d`; integration tests at `438cd069` (24 files, 101 passed, 4 todo). Details in the [session log](../session-logs/2026-12-10-session-01.md#verification).
- **Not verified:** real Microsoft 365, SharePoint and OneDrive; the owner's server; Safari, iOS, Android, screen readers; real mail; a live SIEM receiver; the rollback and side-by-side notes.
- **Known issue (CI):** some GitHub-hosted runners have their own `outbound-proxy` process listening on `127.0.0.2:443`. The native-install preparation step (`scripts/ci/native-install-prepare.sh`) then stops with "a port the portal needs is still in use"; seen on the ARM install job at `438cd069` and twice on "upgrade from 89c5cb8" at `9a8e2d7d`. It is intermittent and not tied to an image version or region; a re-run on another runner passes. A CI-only follow-up gives this case its own message. The owner's installer check in `deploy/auto-install.sh` is unchanged.

## Increment 17: e-mail codes as a second factor

Owner's message 52 of 2026-12-09 ([session log](../session-logs/2026-12-09-session-01.md)). Migration `0015_increment_17`: additive columns, one table and a one-time marking of already-verified sessions; 16 migrations after the upgrade ([UPGRADE](../operations/UPGRADE.md#increment-17-and-migration-0015)). Merged: PR #51, merge commit `4be7480` on `main` (final head `b305605d`; code and tests final at `460639df`).

<!-- Commits from git log; verification as recorded by the lead on 2026-12-09. Code final: 460639df. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| E1 | Method per user (`authenticator`, `email`, `both`), default `authenticator`; migration 0015 | identity maintainer, assurance maintainer | landed (`de3bc424`, `9aff7bab`, `c18168b9`, `b4df11db`, `7c9cb03b`); reported by the engineer |
| E2 | E-mail code issue and check, limits, step-up, admin method change, promotion and R21 rules | assurance maintainer | landed (`c3b73fd4`, `f0abbc9b`, `91b41550`); reported by the engineer |
| E3 | Guarded mail hand-off; SMTP and Graph pre-hand-off expiry guard; locked template | delivery maintainer (jobs from `b97f3df4`) | landed (`b97f3df4`, `831eb202`, `f02e2da4`, `f86a1b15`); reported by the engineer |
| E4 | Console and portal: code panel, method card and dialog, settings page, wizard information step | client maintainer, delivery maintainer | landed (`60059d2a`, `cbb6a806`, `dc4bedc0`, `7032f342`, `2f63cc6f`, `80da311b`, `b3b5802a`, `bc373bee`); reported by the engineer; live QA pass at `69a791c7` |
| E5 | Audit catalogue, SIEM mapping, code redaction | observability maintainer | landed (`dffed7a5`, `deac1e6d`, `91da06e8`); reported by the engineer |
| E6 | Portable transfer of the method | portable owner | landed (`792b1ec6`); reported by the engineer |
| Tests | Fixture and catalogue fixes after CI (`eb3e4b0f`, `dff5e235`, `69a791c7`, `460639df`) | delivery maintainer, identity maintainer, observability maintainer | landed; CI green at `460639df` |
| Docs | CHANGELOG, this file, APPLICATION_CONTEXT, REQUIREMENTS_REGISTER, UPGRADE, guides, go-live `MFA` rows, THREAT_MODEL 10c, LOGGING_AND_AUDIT, session log | delivery maintainer | done; merge record in a follow-up pull request |

Verification:
- **Lead-verified:** the commits are present on GitHub; code and tests last changed at `460639df`; the lead read the GitHub check runs for `460639df` through the public API (16 success, 2 skipped: Dependency review, SBOM); later commits on the branch are documentation only; the merge record PR states the final head and its CI. The lead compared `69a791c7...460639df`: only two documentation files and `server/modules/trash/trash.test.ts` changed. Earlier failures (`bc373bee` typecheck + lint; `278de6e5` tests, including one real defect, `sessions_revoked` dropped from the audit counts; `69a791c7` tests in `trash.test.ts`) were fixed before merge. The lead could not run local clean-export checks or a browser pass in this increment because the lead's build machine stopped responding; this is a gap compared with earlier increments.
- **Final head:** the lead read the check runs for `b305605d` before authorising the merge: 16 success, 2 skipped (Dependency review, SBOM); the lead compared `460639df...b305605d`: 6 documentation files only.
- **Engineer-reported, not re-run by the lead:** live browser QA by observability maintainer at `69a791c7` (scenarios a–n all pass, 0 defects, 0 clear-text codes across logs, audit, job and mail tables, 0 axe violations and 0 px overflow at 1280 and 320 px on every new screen; details in the session log); delivery maintainer's full server run on `460639df` (187 files, 2,466 passed, 4 todo); the security review, source inspection only with no tests run, verdict as reported: no open High or Medium implementation issue at `69a791c7`.
- **Not verified:** Real Microsoft 365 or other real mail providers, real inbox arrival times, the owner's server, Safari, iOS, Android, screen readers, a live external SIEM receiver, a live Entra or SAML identity provider, the rollback note in UPGRADE. The hosted preview was not rebuilt for this increment. The lead's own local clean-export checks and browser pass were not possible in this increment.
- **Fixed (pre-existing known issue, closed):** the step-up "Verification required" gate screen (seen before step-up on `/admin/email-templates/auth.mfa_email_code`) had 1 moderate axe finding, `page-has-heading-one`. PR #53 (`fix(a11y): page heading on early-return gate, loading and error states`, branch `fix/step-up-gate-heading`), merged to `main` as `b431f817` (`b431f8172a65a54419772f6871ecc4d7802a65d9`), head `28718e66`, 6 client files. Lead-verified: check runs at `28718e66` (16 success, 2 skipped: Dependency review, SBOM) and the 6 changed files. Engineer-reported (not independently verified): live re-check at `28718e66`, 12 of 12 screen states pass at 1280 and 320 px (exactly one h1, 0 axe violations, 0 px overflow), including the step-up gate on `/admin/email-templates/auth.mfa_email_code` before and after step-up; client suite 122 files, 1,810 tests.
- **MFA-02 live check:** PASS at `69a791c7`, reported by observability maintainer (not independently verified). Caution: the default for new customers can be set to e-mail codes while mail is not ready (contract R14); optional follow-up: readiness warning on that settings page.
- **Follow-ups:** intermittent focus-timing failure at `promoCode.test.tsx:132` (pre-existing on `main`); optional mail-readiness warning on the **Sign-in verification** settings page.

**Honest limits.** E-mail codes are weaker than an authenticator app. "Authenticator app or e-mail code" is as weak as e-mail against someone who controls the mailbox. If outgoing mail is down, users set to e-mail codes only cannot sign in. A working mail route is required before anyone is set to e-mail codes.

## Increment 16: customer ID built from the name

Owner's messages 50 and 51 of 2026-12-08 ([session log](../session-logs/2026-12-08-session-01.md)). Migration `0014_increment_16` (`d3c587f`): one additive column, `orders.owner_ref_history_id`; 15 migrations after the upgrade ([UPGRADE](../operations/UPGRADE.md#increment-16-and-migration-0014)). Work is on `feat/increment-16-customer-id-format`.

<!-- Commits from git log; verification as recorded by the lead. Final code: 068e324. -->

| Item | What | Owner | State |
| --- | --- | --- | --- |
| C1 | New customers get `RPCUS-` + 3 + 4 name characters + `-` + 8 random characters (for example `RPCUS-JOHSMIT-F8DU0JR2`); frozen once assigned | identity maintainer | landed (`7f0c9f9`, `b2496b4`); lead-verified in Chromium |
| C2 | `identity.admin.customers.suggestReference`: candidate ID from the current name, nothing reserved or changed; saved through the existing change of customer ID | identity maintainer | landed (`7f0c9f9`, `8581033`) |
| C3 | Console: generate from name in the change of customer ID; wording says "customer ID" | UI foundation maintainer | landed (`9349c52`, `675c2c8`) |
| C4 | CI native upgrade check expects `RPCUS-POSCUST-` + 8 for "Post-Upgrade Customer" | platform maintainer | landed (`310d136`, `e48c4a4`, which also checks migration 0014 and the new column); passed in CI on PR #49 (both native upgrade jobs) |
| C5 | Convert all customers to the standard ID format (`standardiseReferences.preview` and `.run`, batches, step-up, `CONVERT`; owner's message 51) | identity maintainer, UI foundation maintainer | landed (`e708de4`, `8581033`, `c77710c`, `5a70d35`); lead-verified in Chromium |
| C6 | Each order records its customer ID (`orders.owner_ref_history_id`, migration 0014) and storage/files resolve through it; erased or unconfirmed → no folder path, copies refused | orders maintainer, identity maintainer, integrations maintainer | landed (`d3c587f`, `a790b7e`, `31a7a28`, `d9180f8`; earlier `df0cfa4`, `e5521b0`); `d9180f8` not yet reviewed |
| Docs | CHANGELOG, this file, APPLICATION_CONTEXT, REQUIREMENTS_REGISTER, PRODUCTION_WEBHOOKS, UPGRADE, guides, go-live `CID` rows, session log | platform maintainer | done; merge record in a follow-up pull request |

Existing customers keep their IDs; their order numbers and storage folders do not change. The ID now contains part of the customer's name and is treated as personal data.

| C7 | Permanent deletion: customer ID replaced by a keyed one-way token and never reissued; dialog says the customer ID is removed | identity maintainer, recovery ops maintainer, audit maintainer | landed (`2d132bf`, `77242bc`, `46792a9`, `ef2f85e`, `068e324`) |
| C8 | Logs, audit and SIEM hide the name part of a standard customer ID | SIEM maintainer | landed (`b403d33`, `4a51812`, `e22dfff`, `cac7a66`) |

Merged: PR #49, merge commit `345a412` on `main` (code final `068e324`, docs `bfc8d4d`). The first CI run failed Secret scanning on 15 synthetic test fixtures; the lead added the reviewed gitleaks baseline `9d4a193`, and the second run had 16 passed, 2 skipped. After the merge, the lead rebuilt the preview from `345a412` with migration 0014 applied ("15 applied") and refreshed the project files.

Verification:
- **Lead-verified** (clean exports, sandbox, synthetic data, Chromium): typecheck, eslint and build at `d9180f8` and the final `068e324`; whole suite at `d9180f8` 4,143 passed, 1 failed (`mailTemplates.test.tsx`, not touched, passed 3 of 3 alone; treated as a timing flake), 4 todo; migration 0014 on a QA database with 25 orders; new customer, **Convert all**, planned folder paths before and after an ID change, permanent deletion of a customer with no orders; axe 0 violations at 1440 and 320 px. Details in the [session log](../session-logs/2026-12-08-session-01.md#verification).
- **Peer-reported:** each module's tests, mutation checks by orders maintainer, shellcheck on the CI script, and HTTP security maintainer's review (no open High or Medium; source inspection only).
- **Not verified:** a real Microsoft 365 tenant, the staff webhook preview in a browser, permanent deletion of a customer with orders in a browser, two server processes at once, Safari, iOS, Android, screen readers, the owner's server, the rollback note.

## Increment 15: order files visible through the flow

Owner's message 49 of 2026-12-05 ([session log](../session-logs/2026-12-05-session-02.md)). No migration ([UPGRADE](../operations/UPGRADE.md#increment-15-no-migration)). The first pull request (F1 to F5 and the docs) is PR #43, merged to `main` as `fa4a186` on 2026-12-05, with the code final at `22843e8`. F6 continues on `fix/increment-15-order-files` for a second pull request.

| Item | What | Owner | State |
| --- | --- | --- | --- |
| F1 | Word files over about 32 KB refused (DOCX check read past the 32,768-byte storage limit) | files maintainer | landed (`aa7730e`); 85 tests passed in five files (peer-reported); lead-verified in Chromium, see below |
| F2 | Customer steps, Review and **Your files** list uploads across phases | orders maintainer, recovery ops maintainer | landed (`0efde75`, `112f850`, `dab768f`); 21 + 51 tests passed (peer-reported); lead-verified in Chromium, see below |
| F3 | Upload starts on choosing files; refused and unconfirmed files not counted as pending | recovery ops maintainer | landed (`94d68b0`); 34 + 53 tests passed (peer-reported); lead-verified in Chromium, see below |
| F4 | Staff uploads in the console File library and the customer's order files, with Download | recovery ops maintainer | landed (`94d68b0`); lead-verified in Chromium, see below |
| F5 | SharePoint copies routed to the phase folder from the folder plan, skipped files backfilled | integrations maintainer | landed (`619ce76`, `c863f52`, `cd45507`, `a55e968`, `7b81151`); 90 storage tests passed (peer-reported), whole suite by the lead; Graph fake only |
| F6 | Console **SharePoint sync** tab shows uncopied files with reason and retry | integrations maintainer, recovery ops maintainer | merged, PR #45 `38ecc3d` (code final at `2fb4a15`); second pull request: server `2f1c2ad`, `1697362`, `59e7280`, `f2e4f30`, `a909584`, `e2960f3`, `2fb4a15` (103 tests passed at `2fb4a15`, peer-reported; Graph stand-in only; security reviews: no open High or Medium at `2fb4a15`); console tab `136a040`, `635a608`, `89f6bd5`, `80a61da` (111 tests passed at `80a61da`, peer-reported; plain-language review closed at `635a608`); code final at `2fb4a15`; no migration (14 applied, `0000` to `0013`); lead-verified at `2fb4a15`: typecheck, eslint on the changed files, whole suite 296 files / 4076 passed / 4 todo, build, and Chromium runs with synthetic data (see the session log); no successful copy to a real Microsoft 365 tenant was seen |
| Docs | CHANGELOG, this file, UPGRADE, go-live rows `FIL-07` onward, session log | platform maintainer, lead | done for both pull requests (PR #43, PR #45) |

Staff uploads are told apart by `uploadedByTeam` on each listed file (`edbc4ab`, `15df650`, `22843e8`), so they appear under **Files from our team**.

Verification (lead, at `22843e8` on a clean export): typecheck clean; eslint clean on the 26 changed TypeScript files; whole suite 296 files, 4059 passed, 4 todo; build; Chromium runs with synthetic data (customer steps, staff upload, customer download, phase change, 320 to 1920 px, light and dark). Security findings in `619ce76` closed by `c863f52` (re-reviewed); accessibility: axe 0 violations in 12 runs on `94d68b0`, follow-ups in `db30467`, `3966a51`, `22843e8`. Not verified: a real SharePoint tenant (Graph fake only), a screen reader, Safari and mobile browsers, a microphone recording, the owner's server. Details in the session log.

## Increment 14: company-branded e-mail

Owner's message 46 of 2026-12-05 ([session log](../session-logs/2026-12-05-session-01.md), [contract](../engineering/INCREMENT_14_CONTRACT.md)). No migration expected. Work is on `feat/increment-14`.

| Decision | What | Owner | State |
| --- | --- | --- | --- |
| D1 | One branded layout at the single delivery point | lead | contract `b575867` |
| D2 | Setting `jobs.mail.branding` (`shared/mailBranding.ts`) | jobs maintainer | landed (`9fd1e37`); verification pending the lead |
| D3 | Renderer `renderBrandedMail` (`server/modules/mailTemplates/brandLayout.ts`) | UI foundation maintainer | landed (`fa99049`, origin fix `d40f22f`; sample script `bb77737`); verification pending the lead |
| D4 | Engine integration, fail open; preview and send-test procedures | jobs maintainer | landed (`897e4e3` inline image port and capture contract, `72c46c5` branding, preview and test delivery); follow-up in progress; verification pending the lead |
| D5 | SMTP and Graph inline logo; branded connection tests | integrations maintainer | landed (`3a25edc`, cid scope fix `9b3df68`); not verified against a real Microsoft 365 tenant or a real mail server; verification pending the lead |
| D6 | Admin page **E-mail branding**; template editor helper text | recovery ops maintainer | landed (`27d2390` preview frame, `8938525` page, `1f67536` template editor); verification pending the lead |
| D7 | Template centre preview in the branded layout | engagement maintainer | landed (`adff841` envelope helpers, `6bbdb3d`, `2f7d003`); verification pending the lead |
| D8 | Font and brand image caching and CORS; logo startup check; preview behind a proxy | portable ops maintainer | landed (`cdf5eed` asset headers, `b908073` packaged asset check and startup warning, `483bd8e`, `78d6fdd` preview IDs out of proxy logs); live CI pending; verification pending the lead |
| D9 | Audit, logging, SIEM catalogue | audit maintainer | landed (`ae39969`); verification pending the lead |
| D10 | Security review | HTTP security maintainer | in progress |
| D11 | Assurance tests | assurance maintainer | landed (`8203aeb` delivery and preview journeys, `229ef22` isolation probes); results pending the lead |
| D12 | Docs: ADMIN_GUIDE, CHANGELOG, this file, APPLICATION_CONTEXT, go-live rows `EML-*`, session log | platform maintainer | updated to the owners' labels |

Contract amended: A1 (development capture keeps the HTML in the same encrypted envelope), A2 (only the versioned Inter files get CORS and CORP; the two mail logos get CORP only), A3 (exact delivery-envelope unwrap; the sanitizer is not relaxed), A4 (dedicated inert preview response with its own CSP, short-lived and bound to the session) A5 (security first pass: independent branding and fallback for the redacted copy, preview as a POST, fixed inline image, origin checks, no footer text or support address in audit or SIEM) A6 (the portal page allows exactly one frame source, `<canonical origin>/api/mail/preview/`; the hosted demo shows the plain-text preview only) and A7 (`501a4a1`: the outgoing audit copy may carry the same inline logo; inline bytes never stored).

Final behaviour (code frozen at `51aa767`): `8eb2379` keeps the button in previews on non-https test origins; `ae295f3`, `b275b3e`, `bf6d054`, `43df9c2`, `51aa767` (accessibility and security review): focus kept on preview renewal, quiet announcements, stale-draft protection with the warning **Settings changed in another session**, a real 640 px preview, phone width by default under 768 px, keyboard-scrollable preview, branded HTML preview for plain-text templates; `4942092` one named keyboard focus target in every preview document; `e852390` audit wording (`mail.branding.test_sent` means queued); `ea74b2a` transport size cap in UTF-8 bytes; `d772c5e` test fixture. No migration (14 applied).

Verification: lead-verified at `51aa767` — typecheck clean, ESLint clean on the changed files, full `vitest run` 294 files and 4030 tests passed (4 todo), `pnpm build` exit 0, and a live Chromium check on a QA copy served over `https` (delivered `[TEST]` and password-reset messages, all options, the **E-mail branding** page and the template editor preview). Source security review clear at `51aa767`. Not verified: real mail applications (`EML-01` to `EML-08`), a real SMTP relay or Microsoft 365 tenant, a screen reader, Firefox and Safari, a native or Docker installation. See the [session log](../session-logs/2026-12-05-session-01.md#verification).

Follow-ups: custom logo upload; per-template opt-out; preheader text; localisation of the shell.

## Increment 13: default order folders

Owner's message 44 of 2026-12-04 ([session log](../session-logs/2026-12-04-session-03.md), [contract](../engineering/INCREMENT_13_CONTRACT.md)). Migration `0013_increment_13`, additive only; 14 migrations applied after the upgrade. Nothing changes on upgrade. Work is on `feat/increment-13`.

| Decision | What | Owner | State |
| --- | --- | --- | --- |
| D1 | Folder template rules and outline parser (`shared/orderFolderTemplate.ts`) | orders maintainer | landed (`03564a1`); see verification below |
| D2 | Folder plan includes the template; route A order folder from the workflow storage folder | orders maintainer | landed (`38201dc`, with the order ports; scope check `af5eb57`); see verification below |
| D3 | Template store, approved extra destinations, planned folders per destination, audit; migration 0013 | portable ops maintainer | landed (`d7c9de9` migration, `cafd7ed`, `3eefbc9` security, `16c45c1` fence, `257f3e7` destination preview for re-approval; 58 targeted tests, no real tenant); see verification below |
| D4 | Folder creation for existing orders (bulk run, paced) | portable ops maintainer, orders maintainer | landed (`cafd7ed`, `3eefbc9`, `16c45c1`; order ports `38201dc`); see verification below |
| D5 | Admin page `/admin/storage/order-folders`; order page **Planned folders** | recovery ops maintainer, UI foundation maintainer | admin page landed (`72bdc34`, configured location `42e95ae`, reload recovery `05f6845` and `bc9263b`); order page landed (`6d82ba0`); see verification below |
| D6 | Read-only list of the folders workflows create | orders maintainer, recovery ops maintainer | landed (`38201dc`; page `72bdc34`); see verification below |
| D7 | Not in scope: per-workflow templates, tokens in names, moving files, deleting or renaming in Microsoft 365, Dropbox and Google Drive, restoring an earlier template from the page | — | not planned |
| Docs | ADMIN_GUIDE, CHANGELOG, this file, APPLICATION_CONTEXT, UPGRADE, go-live rows `FTP-*`, session log | platform maintainer | updated to the owners' labels and codes |

Contract amended: A1 (`5893999`, storage rulings), A2 (`e43cb6e`, security design review) and A3 (`a432c17`, clarifications): `{order_ref}` is required for default folders; extra destinations are approvals that need re-approval after a connection is moved; a run ends when the default folders are saved during it; **Cancel** leaves queued folders to finish and needs no step-up; runs pause while Microsoft 365 is busy (at most 12 orders a minute); **Planned folders** is shown to `storage.manage` only; a top-level `Forms` folder is skipped. Go-live rows `FTP-01` to `FTP-16`.

Tested against a local fake Microsoft Graph only; not verified against a real Microsoft 365 tenant.

### Verification for increment 13

Lead-verified: typecheck clean and `pnpm build` exit 0 at `bc9263b`; full `vitest run` at `05f6845`: 281 files, 3857 tests passed, 4 todo, with `client/src/features/storage` run again at `bc9263b` (7 files, 76 tests passed); migration `0013` on the QA database ("14 applied"); live Chromium check of the Order folders page, the order page and an existing-orders run on the QA server with synthetic data at 320 to 1440 px, light, dark and forced colours. Security review CLEAR by source at `bc9263b`; accessibility review of the tree editor CLEAR by source at `42e95ae`. Not verified: a real Microsoft 365 tenant (in-process fake Microsoft Graph only), the owner's server, a screen reader, "Cancel run" in the browser. Details: [session log](../session-logs/2026-12-04-session-03.md#verification).

Follow-ups, not blocking: the bulk order-folder run should replace `listOrderIdsForFolders`' per-batch DISTINCT over the whole (cursor, watermark] window with a bounded raw page port (`listOrderFolderPage` → `{ rows, scannedThroughId, done }`), so Storage advances its cursor through skipped closed orders. This is a scaling note; the per-order lock-held check is already fixed in `af5eb57`.

Show the Microsoft 365–verified site/library identity (derived from the drive id during the connection test) next to the configured location on the Order folders page; increment 13 shows the configured names only.

## Increment 12: welcome wizard

Owner's message 42 of 2026-12-04 ([session log](../session-logs/2026-12-04-session-02.md), [contract](../engineering/INCREMENT_12_CONTRACT.md)). Migration `0012_increment_12`, additive only; 13 migrations applied after the upgrade. Nothing is enabled by the upgrade. Code final at `273e70c`; merged to `main` as `ca204e7` through PR #37 on 2026-12-04.

| Decision | What | Owner | State |
| --- | --- | --- | --- |
| D1 | Wizard definition, draft, publish, versions; module `onboarding`; migration 0012 | integrations maintainer, compliance maintainer | landed; checked by the lead as recorded in the session log (`0b006d5`, `7f5eb3f`, `2c0fbc4`, `a89791f`) |
| D2 | Transition step `complete_onboarding`, `/welcome` hosting MFA, fail-closed port | identity maintainer, integrations maintainer | landed; checked by the lead as recorded in the session log (`1f2e539`, `582cfa5`, `0239d9f`, `2acbdc1`; amendment for slides before MFA `65915ff`) |
| D3 | Accept and decline (one decline ends the initiating session), custom acceptance | compliance maintainer, integrations maintainer | landed; checked by the lead as recorded in the session log (`2649b64`, `cc94238`, `72f5ed7`, `2acbdc1`) |
| D4 | Embedded automation actions, four triggers, main switch | engagement maintainer, integrations maintainer | landed; checked by the lead as recorded in the session log (`7db6081`, `8c67be0`, `d3aec7f`, `2c0fbc4`) |
| D5 | Lock-out protections: retire guard, blocked screen and alert, inert preview | compliance maintainer, integrations maintainer | landed; checked by the lead as recorded in the session log (`cc94238`, `fc9068f`, `2acbdc1`) |
| D6 | Admin builder `/admin/onboarding` | recovery ops maintainer | landed; checked by the lead as recorded in the session log (`a954756`, `29e1a4b`) |
| D7 | Customer runner `/welcome` and `/signed-out` | UI foundation maintainer | landed; checked by the lead as recorded in the session log (`db4b4a8`, `d6b8058`, `eb80049`, `73b1458`, `e14b395`) |
| D8 | Audit and SIEM mapping | audit maintainer | landed; checked by the lead as recorded in the session log (`89be19d`, `d3aa369`, `a699376`) |
| Docs | ADMIN_GUIDE, CUSTOMER_GUIDE, CHANGELOG, this file, APPLICATION_CONTEXT, UPGRADE, go-live rows `WEL-*`, session log | platform maintainer | updated to the owners' labels and codes; end-to-end tests by assurance maintainer (`cfd8a73`) |

Contract amended after the lead's live walkthrough (`5efdbb7`): slides before the MFA step are shown after sign-in to customers who already have MFA; the Versions "Declined" count is customers currently declined. Go-live row `WEL-18` covers the first.

### Verification for increment 12

Run by the lead (details in the [session log](../session-logs/2026-12-04-session-02.md)):
- **Type check and lint:** clean.
- **Tests:** full suite locally at `89555a0` (3,740 passed, 1 failed: the isolation coverage sweep lacked probes for the four new runner mutations; added in `8e72a20`). CI ran the full suite on the pull request and passed at `273e70c`.
- **Code scanning:** CodeQL flagged the shared safe-Markdown link renderer once the builder preview fed it typed text. Link targets are now encoded and re-checked (`e2ca0d8`, `176d04c`); CodeQL passes without a baseline entry.
- **Live walkthrough** in a QA environment (Chromium, synthetic data): builder, customer flows with and without existing MFA, both decline behaviours, resume, 320 px and dark theme.
- **Security review** by source: clear at `273e70c`.

Not verified: the owner's server and upgrade, go-live rows `WEL-01` to `WEL-18`, a real phone authenticator on the owner's portal, real mail, the e-mail, ticket and webhook wizard actions, the "new customers only" audience and the break-glass switch in a browser, screen readers, forced colours, browsers other than Chromium, Entra-managed MFA.

Follow-ups, not blocking: a table of its own (with an index on run start time) for the automation budget lock rows, which today are reserved rows in `automation_versions`.

## Increment 11: order folders in Microsoft 365

Owner's prompt 41 of 2026-12-04 ([session log](../session-logs/2026-12-04-session-01.md), [contract](../engineering/INCREMENT_11_CONTRACT.md)). Migration `0011_increment_11` (at `744eb1c`), additive only: one `CREATE TABLE` (the ledger `storage_order_folder_sets`); see [UPGRADE.md](../operations/UPGRADE.md#increment-11-and-migration-0011). Code final at `4dd0fb0`; merged to `main` as `b089b5d` through PR #35 on 2026-12-04, all four workflows green. Security review additions are `WORKFLOW_FOLDER_SHARED` (e8a3361) and the missing-root handling (6480e17, 6554ff8).

| Decision | What | Owner | State |
| --- | --- | --- | --- |
| D1 | One folder plan per order from its pinned workflow version (`shared/orderFolderPlan.ts`, `orders.getOrderFolderPlan`); designer issue `WORKFLOW_FOLDER_INVALID` | orders maintainer | landed on `feat/increment-11` (9bd24b0, 36c24ef); verified by the lead (see the session log) |
| D2 | Order-file copies use the phase folder instead of `unphased` when the status has a phase | orders maintainer, portable ops maintainer | landed (9bd24b0, bcfd4ec); verified by the lead (see the session log) |
| D3 | Job `storage.ensure_order_folders`, ledger, alerts, audit, trash hooks | portable ops maintainer | landed (migration 744eb1c, storage bcfd4ec); verified by the lead (see the session log) |
| D4 | "Folders in Microsoft 365" on the order page, **Create folders now**, designer and phase hints | portable ops maintainer, UI foundation maintainer | landed (bcfd4ec; UI 0a434d5, fb2a689); verified by the lead (see the session log) |
| D5 | Not in scope: bulk creation for existing orders, moving files out of `unphased`, Dropbox and Google Drive | — | not planned |
| Docs | ADMIN_GUIDE, CHANGELOG, this file, APPLICATION_CONTEXT, UPGRADE, go-live rows `FLD-*`, session log | platform maintainer | 7a15e3e and corrections through this update; corrected against what landed; session log results left for the lead |

Tested against a local fake Microsoft Graph only; not verified against a real Microsoft 365 tenant.

### Verification for increment 11

Run by the lead (details in the [session log](../session-logs/2026-12-04-session-01.md)): type check and lint clean; the nine changed or new test files, 124 of 124 passed at `4dd0fb0`; a full test run at `32798dc` passed 3,632 tests with one file failing because it was still being edited (it passes in the 124); CI passed on PR #35; a live walkthrough in a QA environment with a SharePoint connection that cannot be reached. Peer-reported: storage tests against a fake Microsoft Graph. Not verified: a real Microsoft 365 tenant, the owner's server, go-live rows `FLD-*`.

## Increment 10.1: typed confirmations ask again

Owner's prompt 40 of 2026-11-29. Install kit only (`deploy/lib.sh`, `deploy/upgrade.sh`, `deploy/install.sh`, `deploy/uninstall.sh`); no migration and no application change. Session log: [2026-11-29-session-01.md](../session-logs/2026-11-29-session-01.md).

| What | State |
| --- | --- |
| A wrong answer at `DRAINED`, `BACKUP-VERIFIED`, `REOPEN`, `INSTALL` or `UNINSTALL` asks again instead of ending the run | landed (`ef09f46`, `965cfdb`, `4e79ca3`) |
| `EXIT` says what stopping leaves behind, then asks once more before stopping | landed |
| Closed terminal input still ends the run; `--yes` unchanged | landed |
| UPGRADE.md section 6, go-live row `UPG-05` | landed |

### Verification for increment 10.1

**Run by the lead in the sandbox** (bash 5.3, a pseudo-terminal, no real installation):
- `scripts/ci/deploy-confirm.test.ts` and `scripts/ci/deploy-node-runtime.test.ts`: 27 of 27 passed. The nine dialogue tests fail when run against the previous `confirm()`.
- Dialogues seen by hand on a pseudo-terminal: misspelt word, wrong case, word with spaces around it, `EXIT` then Enter, `EXIT` then `EXIT` (exit status 1), Ctrl-D (exit status 1), and no terminal at all (exit status 1).
- With `shopt -s nocasematch`, a lower-case answer was still refused.
- shellcheck on the deploy scripts and `scripts/ci/native-install-upgrade.sh`: clean. eslint on the two test files: exit 0.

**Run by CI** (GitHub Actions, PR #29, merged as `143fb0a`): all four workflows succeeded on `e22f992`. Details are in the session log, including the upgrade from baseline `f251a10` run on a terminal with every confirmation answered wrongly first.

**Review.** A source review by HTTP security maintainer ended CLEAR at `4e79ca3` after four low findings were fixed: shell options could have loosened the comparison; the `DRAINED` and `REOPEN` stop notes overstated the state; the test driver could wait without limit. Two points were accepted and not changed: bash `read` drops NUL bytes, and the answer length is not bounded. Both need deliberate input by root at the terminal.

**Not verified:** the owner's server. A real upgrade answered by a person. Terminals other than the Linux pseudo-terminal used here (for example a serial console).

## Increment 10

Owner's prompt 38 of 2026-11-28 ([contract](../engineering/INCREMENT_10_CONTRACT.md)). Migration `0010_increment_10` (final at `c638093`), additive only: 3 statements, 5 nullable columns; see [UPGRADE.md](../operations/UPGRADE.md#increment-10-and-migration-0010). Session log: [2026-11-28-session-01.md](../session-logs/2026-11-28-session-01.md).

| Decision | What | Owner | State |
| --- | --- | --- | --- |
| D1 | Order status colours: 12 named colours on top of the tone; the shared status colour reaches every workflow format | recovery ops maintainer, orders maintainer, UI foundation maintainer, files maintainer, integrations maintainer, portable contract maintainer, portable ops maintainer | landed on `feat/increment-10` (status page e6e376f, 2edbe16; UI 10c29e8, 3d5e4f3; migration c638093); verified by the lead on QA at `c8c0456` and `76a447f` |
| D2 | Policy acknowledgement on a phase: a note, a policy from the policy centre, or both; recorded as policy acceptance evidence | orders maintainer, identity maintainer, engagement maintainer, audit maintainer, compliance maintainer, UI foundation maintainer, jobs maintainer (migration) | landed on `feat/increment-10` (identity 4530aba; customer UI 4496e6a; console c4259c7, 86b0939, 2619e21, 9453719; policy centre c6b6bca); verified by the lead on QA at `c8c0456` and `76a447f` |
| D3 | Documents and go-live checklist rows `STC` and `PAK` | platform maintainer | c172d9a, 5a10c1b, d51ea9f, 42a435b, c8c0456 and this update; corrected against what landed |

### Verification for increment 10

PR #27, "Increment 10: status colours across every workflow, policy acknowledgement on a phase", was merged on 2026-11-29 with merge commit `03215f9` on `main`. `main` was at `253578f` before the merge, and the branch head at merge was `13fb8df`.
- **CI on `13fb8df`.** All four workflows succeeded: ci, security, container and native-install. The full test job passed in CI, including the referrals test that had timed out once locally.

**Verified by the lead** on QA production builds of `feat/increment-10` at `c8c0456` and `76a447f`, in Chromium only. The builds ran on a copy of the QA database with synthetic data, in pay-by-invoice mode, with mail not configured and local storage only.
- **Static checks.**
  - The type check was clean at `76a447f`, and eslint over the whole repository exited 0.
  - Full vitest run at `76a447f`: 262 files, 3,545 passed, 4 todo, 1 failed. The failure was `referrals.test.tsx`, a page-level accessibility test in a file this increment does not touch, which timed out under load. Run alone it passed 17 of 17, and it passed in the previous full run.
  - gitleaks over `main..HEAD` (41 commits) found no leaks, after one false positive (a synthetic phase key in a compliance test) was added to `.gitleaksignore` (`689dbc8`).
  - The production build exited 0. Migration 0010 applied to the QA copy: "Migrations are up to date (11 applied)".
- **D1, status colours.**
  - `/admin/workflows` shows **Statuses and colours** and the new introduction. The status page explains what changes at once and what needs a new workflow version.
  - **Add status** offers 13 choices (**Automatic** and 12 named colours). A purple status was created through the dialog after the two-step check.
  - Three shared statuses were recoloured (teal, pink, indigo). The new colours appeared on the console order list for orders on workflow formats 1, 2 and 3, on the workflow cards (including a format 1 workflow named "Standard"), and on the customer's order page.
  - A value outside the palette (`#ff0000`) was refused with 400.
- **D2, phase editor.** The acknowledgement section offers a note, a policy from the policy centre, or both, lists the published customer policies with their current version, and offers signing by tick box or typed full name. Two versions of the standard workflow were saved and published this way.
- **D2, both with tick box** (synthetic order `RP-9RCO-AVECUS-ICEQUE-003`).
  - The customer sees the policy text and two boxes. **Next** stays disabled, with the reason written, until both are ticked.
  - After the submit dialog, the phase shows "You accepted Demo Terms of Service (synthetic), version 1 on Nov 28, 2026" and **View receipt**.
  - Console: the Phases tab shows the **Acknowledgement** block (what was asked, what was accepted, by whom, when, policy version, receipt). The Acceptances tab names the phase. The policy acceptance log shows the row with source **Order phase**, and the **Source** filter lists **Order phase**. The policy page lists the workflow and phase under **Used by workflow phases**.
- **D2, changed policy.** After an administrator reopened the phase and published version 2 of the policy:
  - the customer was asked again, with version 2;
  - a submit carrying version 1 was refused with 409 "The policy changed. Read it again before submitting.", and so was a wrong text hash;
  - a submit with no policy acceptance was refused with 400;
  - a submit with version 2 succeeded, and a second evidence row was written for the same phase.
- **D2, unavailable policy.** With the policy made inactive, the customer read reported the policy as unavailable, and the submit was refused with 409 "This phase cannot be submitted right now. Our team has been told." The phase stayed open. One operational alert was raised: source `stage_bundle`, code `PHASE_POLICY_UNAVAILABLE`, naming the phase and the workflow. After the policy was made active again, the submit succeeded.
- **D2, policy only with typed name** (synthetic order `RP-9RCO-AVECUS-ICEQUE-005`). The customer sees the expected account name. A submit with no name was refused ("Type your full name to accept the policy."), a different name was refused ("The typed signature must match your account profile name."), and the account name was accepted and recorded.
- **Accessibility and layout.** axe-core with the WCAG 2.0, 2.1 and 2.2 A and AA rules reported 0 violations, in light and dark, on 11 pages: the Workflows page, the status page, a draft in the designer, the console order list, an order's Phases tab, the policy acceptance log, a policy page, the customer's order list, two customer order pages (one with the acknowledgement step open) and a receipt. None scrolled sideways at 240, 320, 390, 768, 1024 or 1440 px. The pages are designed and tested against WCAG 2.2 AA.
- **One defect fixed by the lead.** `76a447f`: the customer wizard removes stored ticks and a typed name whenever the presented note or policy changes, becomes unavailable or cannot be read. Regression tests fail on the earlier source and pass now (the phase wizard suite: 91 passed).

**Security review.** A source review by HTTP security maintainer ended CLEAR at `76a447f` ([record](../verification/INCREMENT_10_SECURITY_REVIEW.md)).

**Reported by peers** (run inside the lead's full test run, not checked individually in the browser by the lead):
- the assembled D1 and D2 journeys (assurance maintainer);
- a workflow's own colour set in the designer, and the colour on the pipeline, search results and history badges;
- workflow export and import in format 4, and portable transfer;
- API v1 `status.tone` and `status.color`, automation triggers, SIEM mapping and audit events;
- the warnings before a policy that a published workflow needs is retired or hidden;
- a note only, and an optional acknowledgement;
- the view of a person an order is shared with (policy title, version and time only).

**Not verified:** real mail clients, real storage and payment providers, Windows forced colours, screen readers, browsers other than Chromium, a real backup and restore, and install or upgrade on the owner's server. The go-live checklist rows `STC` and `PAK` have not been run on the owner's server.

## Increment 09

Owner's prompt 37 of 2026-11-27 ([session log](../session-logs/2026-11-27-session-01.md), [contract](../engineering/INCREMENT_09_CONTRACT.md)). Migration `0009_increment_09` (final at `d358237`), additive only: 56 statements, see [UPGRADE.md](../operations/UPGRADE.md#increment-09-and-migration-0009).

| Decision | What | Owner | State |
| --- | --- | --- | --- |
| D1 | Clickable links in e-mail; e-mail addresses in the console as `mailto` links | jobs maintainer, UI foundation maintainer, page owners | implemented; the UI `mailto` links were verified by the lead on QA. Mail anchors are checked by tests only (eeee72e, 69378d7, cd822d3, bfca43a, eb57918; CodeQL test fix 9ecb572) |
| D2 | Trash centre: move to trash, restore, permanent deletion, retention clean-up, legal hold | recovery ops maintainer, audit maintainer, identity maintainer, orders maintainer, every data-owning module | implemented; verified by the lead on QA at `cf02944` and `6f54429` (3ed7b75, 1acae2c, a764b69, 851cf45, 9d9a0ba, fc4562b, 700ff9c, 0413d5a, 164b9c4, 33d8ac5, 6d93d94, e3b9e92, d7497b5, 8837890, 13f2a1d, 5c94588, 21b4149, 980f4ec, bcd27cc, cf02944, f57c510, 6f54429) |
| D3 | New square logo and brand files, package 2026.10.15.2 | UI foundation maintainer, compliance maintainer | implemented; verified by the lead on QA (da419de, 14dcade, 8bfdf73, aad7083, 6ed8d1c, 884213d, cf02944) |
| D4 | Documents; go-live checklist; security review record | platform maintainer, assurance maintainer | documents a22e302, acd4ab4, 465427a, 980f4ec, 5aa212a, ee46c7c, c97c86f and this update; checklist 8f4155a (to be run on the owner's server); [security review record](../verification/INCREMENT_09_SECURITY_REVIEW.md) |

### Verification for increment 09

PR #25, "Increment 09: clickable mail links, trash with restore and permanent deletion, new square logo", was merged on 2026-11-28 with merge commit `5e45745` on `main`. `main` was at `44d04bf` before the merge, and the branch head at merge was `9ecb572`. The browser checks below ran on `cf02944` and `6f54429`.
- **CI on `9ecb572`.** All four workflows succeeded: ci, security, container and native-install.
- **Earlier CI failure.** On the previous head, `5deed1f`, the security workflow failed. CodeQL flagged `js/incomplete-sanitization` (7.8) in `server/modules/mailTemplates/mailTemplates.test.ts` line 141: a test built its expected link with a replace that changed only the first match. `9ecb572` fixed it by escaping every ampersand, with no baseline entry added. The file's 8 tests pass and the type check is clean.
- **Lead re-run before the push.** The type check was clean and eslint exited 0. vitest: 254 files, 3,402 passed, 4 todo. gitleaks over `main..HEAD` (110 commits) found no leaks.

**Verified by the lead** on a QA production build of `feat/increment-09` at `cf02944`, in Chromium only. The build ran on a copy of the QA database with synthetic data, in pay-by-invoice mode, with mail not configured and local storage only.
- **Static checks.**
  - The type check was clean at `cf02944`, and eslint over the whole repository exited 0.
  - Full vitest run before `cf02944`: 254 files, 3,399 passed, 4 todo. After `cf02944`, the 5 touched test files were run again: 125 passed.
  - gitleaks found no leaks, and the production build exited 0.
  - Migration 0009 applied to the QA copy: "Migrations are up to date (10 applied)".
- **D1, links in e-mail.** Not checked in a real mail client. The evidence is at test level only:
  - In the lead's full run, `deliveryLinks.test.ts` renders every registered shipped template. It asserts an anchor for each link variable, and no anchor for free-form or hostile values.
  - Anchors are produced only when the portal address is HTTPS. QA runs on http, and the development mail capture stores only the text part, so no live anchor was inspected.
  - In the console, e-mail addresses on the customers list and on the customer page are `mailto` links.
- **D2, orders.**
  - Shown and working: the **Move to trash** dialog (what moves with the order, the due date, the reason), the **Undo** message, the Trash centre list, the sidebar badge and the restore dialog.
  - **Delete permanently** needs the typed order number (the button stays disabled otherwise) and a fresh two-step check (403, then "Confirm it's you").
  - After the deletion:
    - the order row is a tombstone: the project shows "Deleted order" and `purged_at` is set;
    - the working data is gone, while line items, invoice and receipt are kept;
    - the administrator view returns 404.
- **D2, customers.**
  - An account that is not suspended gets 409 "Suspend this account first.", and the button is disabled with a hint.
  - After suspending and moving the account to the trash, it returns 404, and sign-in is refused with the generic message.
  - **Restore** brings the account back suspended, with its orders, and the restore dialog lists what returns.
  - An order that went to the trash with its account shows **Restore** disabled, with "Restore the customer account first." This was checked again on the `cf02944` build.
  - Permanent deletion needs the typed customer ID.
  - A large synthetic account (20 orders with files, invoices and receipts) was deleted in about 3.6 s:
    - all 21 orders became tombstones;
    - notes, files, history, messages, intake, sessions and the billing profile all counted 0;
    - 8 unpaid invoices were voided, and 5 paid invoices and 4 receipts were kept;
    - the account row became a tombstone with its password cleared.
  - The same e-mail address registered again and received a new customer ID. Reusing the old customer ID returned 409.
- **Legal hold.**
  - Moving an order on hold to the trash returns 409 "Release the legal hold first.", shown in the dialog.
  - Moving a customer who owns a held order returns 409.
- **Bulk actions.** Restoring 3 selected items worked. A bulk permanent deletion needs exactly `DELETE 3`.
- **Retention settings.**
  - A value of 0 shows "Enter a whole number of days from 1 to 3650."
  - Every change needs a fresh two-step check.
  - Lengthening a period saves directly.
  - Shortening one shows how many items become due and asks for `DELETE <count>`. The due count and the row dates update.
- **Kept invoice.** The detail of a kept invoice shows the "Retained finance record" banner, with the frozen buyer name, e-mail and address.
- **Audit events seen:**
  - `order.trashed`, `order.restored`, `order.purge_started`, `order.purged`;
  - `customer.trashed`, `customer.restored`, `customer.purge_started`, `customer.purged`;
  - `trash.retention_changed`, `trash.cleanup_completed`.
- **D3, logo.**
  - The new square logo appears in light and dark on sign-in, registration, forgot password, the 404 page and the sidebar.
  - The web manifest lists the square 192 and 512 px icons and the maskable utility icon.
  - These return 200 with the right content type: the favicon (`.ico`, plus light and dark 32 px), the Apple touch icon, the 800 px square share image, the offline page logos and every manifest icon.
  - Sign-in has no sideways scrolling at 240 and 390 px.
- **Accessibility and widths.** The pages are designed and tested against WCAG 2.2 AA.
  - The axe-core WCAG 2.0, 2.1 and 2.2 A and AA rules found 0 violations in light and dark themes on `/admin/trash`, `/admin/customers`, the customer page, `/admin/orders`, the order page and the permanent-deletion dialog (390 px light, 240 px dark).
  - No sideways scrolling at 240, 320, 390, 768, 1024 or 1440 px on those routes.
- **Security review.** HTTP security maintainer gave D1, D2 and D3 CLEAR after several rounds. It was a source review, not a penetration test. See the [security review record](../verification/INCREMENT_09_SECURITY_REVIEW.md).

**Verified by the lead on 2026-11-28** on the QA build at `6f54429`, in Chromium, with synthetic data. The earlier checks above ran on the `cf02944` build.
- **Automatic clean-up.**
  - An order in the trash was made overdue: its moved-to-trash date was set back in the database, with order retention at 5 days. The panel showed "1 item is due at the next clean-up".
  - The hourly clean-up ran on the hour (07:00 UTC) and deleted the order permanently. The sweep recorded 1 deleted and 0 failed, and the deletion run is marked as started by retention, with no acting user.
  - The Trash panel then showed the last clean-up with 1 item deleted and 0 due.
  - The clean-up runs once an hour, on the hour. It does not run at the start-up of every restart.
- **Customer side** (signed in as the synthetic customer).
  - An order in the trash is absent from the customer's order list, and its direct address shows "Order unavailable".
  - The unpaid invoice of an order in the trash is absent from the customer's invoice list. Its direct address gives the same message as an invoice that does not exist.
  - The paid invoice and receipt of an order in the trash stay visible, and their PDFs download.
  - After the permanent deletion, the paid invoice and receipt remain and their PDFs still download. They show "Deleted order" in place of the project name. The unpaid invoice is void, with the reason "Order permanently deleted".
  - The invoice list has no sideways scrolling at 390 px.
- **Stored files.** With local storage, permanently deleting two orders that held 5 and 3 files took the stored objects from 12 to 4. The 4 left belong to other orders, and the file rows of the deleted orders are gone.
- **A storage failure stops the deletion.**
  - The stored files were given unsafe permissions (group- and world-readable), a test artefact placed by hand. Permanent deletion then stopped with "Private storage is unavailable.": the order stayed in the trash and nothing was deleted.
  - After the permissions were corrected, the retry completed as the second attempt of the same run.
- **Move, Undo, move again.** On the same order page, **Move to trash**, then **Undo**, then **Move to trash** again really moves the order the second time. The trash count was 1 each time.
- **Customer restore dialog.** It lists what returns: "Returns with it: 3 line items, 2 refunds, 1 note, 1 order, 1 paid invoice, 1 payment, 1 policy acceptance". It also says the account comes back suspended.
- **Two defects found in this pass and fixed by the lead:**
  - **f57c510.** Customers saw the staff label "In trash" on a kept paid invoice or receipt whose order is in the trash. Customers now see "Order unavailable", and staff still see "In trash". A unit test was added.
  - **6f54429.** After a failed action on one item in the Trash centre, the next item sent the same request key and was refused with "This request key was already used for a different action."
    - Each target now has its own request key. A retry of the same item keeps its key, so the server resumes it. A success renews the key, and the move dialog renews its key after a success.
    - The new unit test fails without the fix.
    - Checked again live: two permanent deletions in a row, in one page session, both completed.

**Re-run by the lead after both fixes** (source at `6f54429`): the type check was clean, eslint over the whole repository exited 0, and the full vitest suite passed with 254 files, 3,402 tests passed and 4 todo. The production build of `6f54429` exited 0 and is the build the 2026-11-28 checks ran on.

**Reported by owners, not re-run individually by the lead.** These test files are part of the lead's full vitest run above, but the lead did not exercise them one by one.
- **Cross-module journey.** `tests/integration/journey-trash.test.ts` (ede33a1, 14c63ab) covers Trash isolation, the lifecycle and scheduled retention across modules. Every Trash capability is probed against a customer and a staff member who completed the two-step check.
- **Participants.** Each module that owns data registers a trash participant and tests its own purge. Since 700ff9c this includes a test that a lost purge fence (`PURGE_FENCE_LOST`) leaves data unchanged. The modules are: identity, orders, files and storage, compliance, billing profile, payments, integrations, SharePoint, engagement, community, knowledge, public API, promotions, referrals, automations, cart, portable, assurance and platform.
- **Platform** (platform maintainer's own runs):
  - `consent.test.ts` 14/14, including the fence case;
  - `settingFields.test.ts` 8/8, `router.example.test.ts` 7/7 and `configTransfer.example.test.ts` 9/9, which cover owner-managed settings: the generic write and configuration import refuse the trash retention keys;
  - `module.example.test.ts` 10/10.
- **QA scaffold.** `QA_SUITE=increment-09` (7774033, e5fe15e, 5fb8c3b, 2457541; portable ops maintainer) holds the Trash and contact-link routes and fixtures for named-state checks at narrow and wide widths.
- **Go-live checklist.** 47 new rows, 210 IDs in total (8f4155a; assurance maintainer), to be run on the owner's server.

**Not verified by anyone:**
- real mail clients (Outlook, Gmail, Apple Mail), and therefore clickable anchors in a delivered message;
- real storage providers and real payment providers;
- Windows forced colours and screen readers;
- browsers other than Chromium;
- a real backup and restore after a permanent deletion;
- install or upgrade with migration 0009 on the owner's server.

## Accepted risks and known gaps (increment 09)

Each item is a limit of what was built, recorded by the lead, not a defect that blocks release.

1. **Share image path.** The share image path in `index.html` is relative. Some link-preview services need an absolute URL. The portal is `noindex` and sign-in only.
2. **Mail links need HTTPS.** Links in e-mail become clickable only when the portal address is HTTPS.
3. **Old password resets.** Password-reset requests queued before the upgrade are refused. Users request a new one.
4. **Old queued mail.** Queued mail from before the upgrade that has no customer binding may be suppressed after that customer is deleted permanently. The portal does not send what it cannot check.
5. **No manual clean-up retry.** A manual retry of the retention clean-up job is refused. The job runs on its hourly schedule, and failed items are retried from the Trash centre.
6. **Unreachable storage copies.** These stop a permanent deletion until an administrator chooses "Finish and leave N external copies in place" (two-step check, typed order number, audited).
7. **What permanent deletion does not reach.** Backups, SIEM copies, delivered mail, Stripe objects and SharePoint folders. Backups keep deleted data until they expire, and a restore brings deleted items back ([BACKUP_AND_RESTORE.md](../operations/BACKUP_AND_RESTORE.md)).
8. **No legal hold inside the Trash centre** (lead ruling). To hold a trashed order, restore it, then place the hold. The clean-up job still skips a held row in the trash.

## Increment 08

Owner's prompt 34 of 2026-11-26 ([session log](../session-logs/2026-11-26-session-02.md), [contract](../engineering/INCREMENT_08_CONTRACT.md)). Migration `0008_increment_08`, additive only.

| Decision | What | Owner | State |
| --- | --- | --- | --- |
| D1 | First, last and preferred name | identity maintainer | implemented; verified by the lead on QA (8d73893, a6cc951, 1f96d68) |
| D2 | Order numbers `RP-<C4>-<F3><L3>-<P6>-<NNN>` | orders maintainer | implemented; verified by the lead on QA (acdd2ac) |
| D3 | Add packets to an earlier order (order group) | orders maintainer, recovery ops maintainer | implemented; verified by the lead on QA (acdd2ac, 35df3ed, 88a3e90, b332d1b, 331a3e4, 3f8bcf3, 76e767f) |
| D4 | Saved billing profile; choice at checkout | compliance maintainer, recovery ops maintainer, identity maintainer | implemented; verified by the lead on QA (faab6fe, dfcc89a, 8d73893, 35df3ed, 331a3e4, 56b222a, b7ae064, 472ca21) |
| D5 | Payment booked by webhook or provider lookup; missing-webhook alert | integrations maintainer | implemented; settings and admin check seen on QA, paid path covered by tests only (4331010, b4962ee, 07883a2, 62e0ddc, 4c5a1a3, 868cab4, 0630885) |
| D6 | Customer order wizard | audit maintainer | implemented; verified by the lead on QA (f12afdc, a2450b9, 4d0914f, 80cc19d) |
| D7 | Workflow **Publish** button; tier expansion | UI foundation maintainer | implemented; verified by the lead on QA (09654b4, b332d1b) |
| D8 | Go-live checklist; documents | assurance maintainer, platform maintainer | checklist written, to be run on the owner's server (8b5e70c, c0349d6, 48d1ead, 531db76, bc6ee9b; QA scenarios f9c95cd); documents fc2654d–df0c0d7 and this update |

### Verification for increment 08

Branch HEAD `76e767f`. PR #23, merge commit `1587d11` on `main`, 2026-11-26; the four workflows (ci, security, container, native-install) passed on `85a8184`, including the full test suite.

**Verified by the lead** on a running QA build of the branch, in Chromium, with synthetic data in pay-by-invoice mode. Migration 0008 was applied to a copy of the QA database, which then reported 9 migrations.
- **Registration and home page (D1, D4).** Registration shows **First name**, **Last name**, **Preferred name (optional)** and a collapsed optional billing section. Submitting it empty shows an error summary and moves focus to it. The home page greets the customer by preferred name, or by first name.
- **Tiers (D7).** Choosing a tier expands its outcome and deliverables and collapses the others. "Not included" collapses them all.
- **Billing at checkout (D4).**
  - Without a saved profile, checkout shows the billing form with **Save as my billing information**.
  - With one, it offers **Use my saved billing information** or **Enter different billing information**.
  - `/account/billing` shows, edits and clears the profile.
- **Order numbers and add-ons (D2, D3).**
  - A synthetic customer's new order got a reference of the form `RP-<C4>-<F3><L3>-ICEQUE-001`.
  - Adding packet 2 to the same project created `…-002`, a linked order with its own invoice.
  - The order page lists **Orders in this project**.
  - A packet already in the project is refused with 409 and "A selected packet is already part of this project".
- **Wizard (D6).**
  - The customer order page opens on the wizard: a progress stepper and the current phase with **Back** and **Next**. Focus moves to each step heading.
  - The steps were Review and accept, Upload documents, Record or upload audio, then Review and submit. Questions appears only when the phase has questions.
  - An order waiting for payment shows "Waiting for your payment" with **Pay now** as the main button.
  - Orders in the old format get wizard steps too. With an agreement still pending, they show only "Accept the agreement above to continue."
- **Publish (D7).**
  - `/admin/workflows` has **Publish** in the designer header on every step and a "Publish draft <name>" row action.
  - The dialog offers the default-workflow choice and a change note, then shows a success dialog, and focus returns to the page.
  - The published workflow appears as version 1.
- **Payment setup (D5).** `/admin/payments/setup` shows the endpoint URL, the 9 required events, the last verified webhook, the last self-test, rejections in the last 24 hours and the three usual causes. The admin invoice page shows **Check with Stripe now**.
- **Accessibility.** The axe-core WCAG 2.0, 2.1 and 2.2 A and AA rules found no violations in light and dark themes on 19 changed pages. Those pages showed no horizontal overflow at 240–1440 px, after one fix in 76e767f.
- **Tests.**
  - The lead ran the full vitest suite at 0630885: 242 files, 3,137 passed, 2 failed, 4 todo. Both failures were gaps in the tests themselves, fixed in 76e767f and re-run green individually:
    - `tests/integration/isolation.test.ts` now has cross-customer probes for the new procedures. Customer B gets 404 or null for A's orders, cart target and payment attempt, and 409 for A's billing-profile token. A's data stays unchanged.
    - `adminOrdersPhase.test.tsx`: the reference link now wraps.
  - The type check and eslint over the whole repository were clean at 0630885 plus the lead's changes.
  - gitleaks v8.30.1 over the full history found no leaks.
  - The final full-suite pass is the CI run on the PR.

**Reported by owners, not re-run by the lead individually.**
- **Tests:**
  - paymentConfirmationD5 12/12, payments 11/11, stripeCompletion.e2e 5/5, refunds 8/8, PaymentReturnConfirmation 9/9;
  - cartIncrement08 6/6 (with a forced InnoDB REPEATABLE READ overlap), cart 8/8, CheckoutPages 34/34;
  - billingProfile server 6/6 and client 10/10, receiptsAndSmallTotals 7/7, complianceAdmin 20/20;
  - customerWizard 14/14, wizard 36/36.
- **Security review.** HTTP security maintainer cleared the D4 and D5 findings at 0630885 by source review.

**Not verified:**
- a real Stripe payment. QA keys are synthetic, so the paid path, return-page confirmation, reconciliation job and admin check are covered only by tests against a fake Stripe;
- the owner's server and its Stripe endpoint;
- real mail, Entra, SharePoint and the production receiver;
- a Docker or VPS upgrade with migration 0008 on real data;
- screen readers, physical devices, and browsers other than Chromium;
- webhook, customer check and worker all overlapping under real row locks. The tests start concurrent calls but do not force the locks to overlap.

## Accepted risks and known gaps (increment 08)

Accepted by the lead for this increment. Each item is a limit of what was built, not a defect that blocks release.

1. **Webhooks on cancelled attempts.** A verified signed "paid" webhook can still book a payment on a cancelled or expired attempt, which is the historical recovery behaviour. A lookup alone never does: it raises `PAID_ON_CANCELLED_ATTEMPT` and waits for an administrator's step-up **Check with Stripe now**.
2. **Per-process cool-down.** The cool-down on a customer repeatedly checking a cancelled attempt is kept per server process, not shared between processes.
3. **Old Stripe sessions.** Stripe sessions created before increment 07.2 lack the three metadata IDs. A lookup does not book them automatically, so they need manual review.
4. **Registration timing.** The timing or outcome of a registration can reveal whether the billing store is unavailable.
5. **Zero-width characters in names.** Existed before increment 08. A name containing ZWJ or ZWNJ passes name validation, but the typed-signature validator rejects these characters, so typed signatures can mismatch the account name.
6. **Fast replay of order creation.** Existed before increment 08. A fast idempotent replay of order creation does not re-check the actor after waiting.
7. **No export or erasure.** There is no self-service account export or erasure, including of saved billing details. An administrator handles privacy requests, and a customer can clear their own saved billing information under **Account → Billing information**.
8. **Name fragments in order references.** This is by the owner's requirement. References appear wherever they already appeared: e-mails, invoices, audit events and their export. See the [threat model](../security/THREAT_MODEL.md).
9. **Shared counters.** Orders of different projects that share the same reference stem (the same customer and the same first six project characters) share one counter.
10. **Square** is still booked only from webhooks. There is no provider lookup or administrator check for it.

## Verification for increment 07.2

Fix pack for the owner's prompt 30 of 2026-11-26 ([session log](../session-logs/2026-11-26-session-01.md)). Code commits: `1be1cc2`, `4fb93be`, `8a9901b`, `fdd5583`, `c082b4e`, `8d20507`, `53786b0`, `c90b183` (Pay now hidden on the placed-order page when online payment is unavailable), `47872b8` (a passing probe is required for new Stripe activations; servers already active stay active), `c565487` (the compliance test helper runs the probe before activation), `dd5ddfa` (isolation test: online payment off means `ONLINE_PAYMENT_DISABLED`), `0cb03fa` (long reason codes wrap at 240 px; the disabled Activate button has `aria-describedby`). Nothing under `migrations/` changed (checked with `git diff main..HEAD --stat -- migrations`), and the upgrade commands are unchanged.

### What changed

| Owner point | Change | Where |
| --- | --- | --- |
| 1. Update message | Explains that the server was updated and this tab runs the previous version. **Later** re-shows it on the next in-app navigation, and it never reloads by itself | `client/src/app/PwaUpdatePrompt.tsx` |
| 2. No redirect to Stripe | Typed `payment_unavailable` after the order commits; the browser allowlist matches the server's; the return and cancel pages tell awaiting payment from pending confirmation, with **Pay now**; classified session failures, `payments.attempt.failed`, the alert "Customers cannot reach Stripe Checkout", the ACTIVE / NOT ACTIVE banner, **Last checkout-session failure**, and **Verify Checkout session creation** | `server/modules/{cart,payments}`, `/admin/payments/setup` |
| 3. Branding, order and project | Branded PDFs with an Order + Project block; pages, lists and e-mails; WinAnsi fix; invoices drawn on demand; stored receipts keep their bytes | `server/modules/compliance`, `/admin/invoices` → **Company profile**, `/admin/payments` → **Receipt footer note** |
| 4. Signing secret format | Paste normalisation, per-field shape errors, show/hide, no autofill, hints; Primary and Secondary explained | `client/src/features/payments`, `server/modules/payments/settings.ts` |
| 5. Default workflow | **Set as default** with step-up and the audit event `workflow.default.changed`; existing orders keep their version | `/admin/workflows`, `orders.admin.workflows.setDefault` |

### Root cause of point 2

**Not confirmed.** There was no access to the owner's server logs, and a real Stripe account cannot be tested here. On the owner's server, the banner and **Last checkout-session failure** on `/admin/payments/setup` should now name the cause.

### Verified by the lead

The lead ran these checks in Chromium only, on a running production build of `fix/increment-07-2` on the QA instance. The Stripe keys were placeholders in the test format, which Stripe does not accept.

- **Stripe setup** (`/admin/payments/setup`):
  - the banner read "Online card checkout: NOT ACTIVE (Pay by invoice)", with the missing readiness gates;
  - the checklist has 8 steps;
  - **Activate Stripe Checkout** stays blocked until the API test, the Checkout session probe and the webhook self-test pass.
- **Credential fields.** Each field showed its own error, with focus moved to the first invalid field, for these pastes:
  - a publishable key in a secret field;
  - an API key in the signing-secret field;
  - a signing secret in the API-key field;
  - an endpoint ID (`we_…`);
  - a value without the `whsec_` prefix.

  The note for a Secondary-only entry and the Show/Hide buttons worked.
- **Verify Checkout session creation** ran against the real Stripe API from QA with the placeholder key.
  - Stripe answered HTTP 401, and the page showed "Stripe rejected the staged secret key (HTTP 401)…".
  - The gate changed to "Checkout session creation check failed (STRIPE_AUTH_INVALID_KEY)".
- **Simulated "Stripe selected but verification stale".** The provider was set directly in the QA database and restored afterwards.
  - **Customer checkout** showed "Your order … is placed, but we could not open the secure payment page", with focus on the message and the order and invoice references. Nothing was resubmitted, and there was no **Pay now** button while online payment was unavailable.
  - **`/checkout/return`** showed "Payment not completed yet — your order is placed and waiting for payment".
  - **Admin side:**
    - the banner read "NOT ACTIVE (paused pending verification)";
    - **Last checkout-session failure** showed the diagnostics, with reason `PROVIDER_VERIFICATION_STALE`;
    - `/admin/alerts` showed an alert with the next step;
    - the audit events `payments.attempt.failed` and `cart.checkout_payment_start_failed` were recorded.
- **PDFs.** An invoice PDF and a newly issued receipt PDF were opened and inspected.
  - They showed the logo, the brand colour band, the legal name, the tagline, the Order and Project block, and a footer with page numbers.
  - "·" renders correctly, and the PDF title is set and the document tagged.
  - A receipt issued before 07.2 keeps its original stored PDF, while its page shows Order and Project.
  - The invoice list, the invoice page and the receipt page show Order and Project, for both customers and admins.
- **Workflows** (`/admin/workflows`):
  - the default summary line, and **Set as default** on published workflows that are not the default;
  - the confirmation dialog's wording, and **Cancel** returns focus to the button;
  - confirming, after step-up, moved the Default badge, showed the success message and moved focus to the summary;
  - `workflow.default.changed` was recorded.
- **App update prompt**, with a service worker holding a waiting version:
  - the new title and body appear, above the phone tab bar at 390 px;
  - **Later** and **Reload** are 44 px high;
  - **Later** hides the prompt, and it returns on the next in-app navigation;
  - **Reload** loads the new version and keeps the session.
- **axe-core and overflow.** axe-core (WCAG 2.0, 2.1 and 2.2 A and AA rule tags) reported 0 violations in light and dark. There was no horizontal overflow at 240, 320, 390, 768, 1024 and 1440 px. The pages checked were:
  - `/admin/payments/setup`, including the failed-probe state;
  - `/admin/payments`, `/admin/workflows`, `/admin/alerts`, `/admin/invoices` and an admin invoice page;
  - `/checkout/return`, `/checkout/cancel` and `/cart`;
  - `/invoices`, a customer invoice page and a receipt page.
- **Tests.** The lead ran vitest for payments, cart, integrations, automations phase actions, `tests/http` and `tests/integration`.
  - One failure was found, in the isolation test.
  - It was fixed in `dd5ddfa`, and the re-run passed.

### Peer-reported (engineers' own runs, not re-run individually by the lead)

- **Payments:**
  - payments server 11/11;
  - refunds 8/8;
  - stripeCompletion e2e 5/5;
  - client payments 22/22, and OrderRefundTab 12/12.
- **Cart and checkout:** cart 8/8; CheckoutPages 30/30.
- **Compliance:** compliance folder 128/128 (10 files).
- **Workflows:** workflowDefault 8/8; workflows page 28/28.
- **Other client:** PwaUpdatePrompt 3/3.
- **Jobs and mail:** jobs 59; mail templates 6.
- **Static checks:** type check and eslint clean on the folders touched.

### Gates

- **Full test suite:** run by the lead at `0cb03fa`: 234 test files, 2,991 tests passed, 4 todo; type check and eslint clean. The jobs folder (60 tests) was re-run after `568a45f`.
- **CI:** on PR #21 the first run failed the security workflow twice over: gitleaks flagged a synthetic `productKey` fixture in `workflowDefault.test.ts` (reviewed, baselined in `06aa20c`), and CodeQL flagged a single-pass tag strip used only for comparison in `server/modules/jobs/mail.ts` (replaced by a linear scanner in `568a45f`, no baseline exception). The ci, security, container and native-install workflows then passed on `568a45f`.

### Not verified

- **Real Stripe.** A successful redirect to Stripe Checkout and a paid webhook round trip with real keys, because there is no valid Stripe account here.
- **Restricted-key error.** The HTTP 403 path against real Stripe; only unit tests with fakes cover it.
- **The owner's server.** The root cause there, because we have no access to its logs. The build now records the cause and shows it.
- **Mail.** The invoice and receipt e-mails in a real mail client.
- **Refund notes.** The refund note PDF, visually.
- **Screen reader on the Activate button.** The `aria-describedby` on the disabled **Activate Stripe Checkout** button, with a screen reader.
- **Other platforms.** Any screen reader, physical device or non-Chromium browser pass.

The interfaces are designed and tested against WCAG 2.2 AA. This is not a certification or conformance claim, and PDF/UA is not claimed.

## Verification for increment 07.1

Fix pack for the owner's prompts 28 and 29 of 2026-11-25 ([session log](../session-logs/2026-11-25-session-01.md)). Mostly client-side. The one server change is the single-page app fallback for dotted mail template keys (`916f52a`). There is no server permission, schema or migration change, and the upgrade commands are unchanged. PR #19, merged to `main` as `547a31d`.

### What changed

- **Portal separation rule (unchanged on the server).** Staff and administrator accounts cannot own orders or carts. This is kept as zero-trust separation between the customer and staff roles.
  - On older builds, an administrator in the customer portal saw "You do not have permission to perform this action" on step 3 of `/orders/new` and on `/cart`.
  - Now `/orders/new`, `/cart`, `/cart/checkout`, `/checkout/return` and `/checkout/cancel` show staff the panel "Orders are placed for a customer", with **New order for a customer**. That button goes to `/admin/orders?new=1`, which opens the console dialog. Focus moves into the dialog, and closing it removes `?new=1` and returns focus. The dialog accepts a discount code.
  - No cart requests are made for staff. The customer navigation hides **Create an order** and **Cart** from non-customers.
- **Portal switch.**
  - In the console, **Customer portal** is in the top bar (medium screens and up) and the drawer.
  - In the customer shell, **Admin portal** (administrators) or **Staff portal** (staff) is in the top bar (medium screens and up) and the drawer, and in a staff notice that cannot be dismissed: "You are viewing the customer portal as {role}. Orders, carts and checkout belong to customer accounts."
  - Staff and administrators opening `/` land on `/admin`, unless this browser tab chose the customer portal (stored in `sessionStorage`). Switching back, signing out or clearing the client caches removes the choice.
  - Customers never see the switch.
- **Discount codes.** The field needs two things switched on: **Discount codes** at `/admin/promotions` (`feature.promotions`, off when shipped) and **Cart** at `/admin/settings/features` (`feature.cart`).
  - With both on, the field is in the cart summary once the cart has an item, and at checkout.
  - An empty cart shows "Have a discount code? Add an item first to apply it here or at checkout." The order form's Review step shows "Have a discount code? You can enter it in your cart and at checkout."
  - With the cart off, the code field stays on the order form's Review step (the direct order path).
- **Navigation rails.** Both rails have a thin themed scrollbar, with a forced-colours fallback.
- **QA tools.** `scripts/qa` has an opt-in context-reuse mode and deferred retries. It also has fixtures for staff in the customer portal and for forms ([scripts/qa/README.md](../../scripts/qa/README.md)).
- **Shell, layout, accessibility and server fixes from the sweep.** These are listed under Sweep results below.

### Sweep results

All runs used Chromium with synthetic QA data, against QA builds of `fix/increment-07-1`. The QA sweep runner reported the numbers, and the lead spot-checked them in a browser. During the sweep, the QA rate budgets were raised temporarily and then restored. That applied to the QA environment only and is not a product change.

**Full responsive matrix (first fix build).**
- 3,712 cases were scheduled: 232 route and role states × 8 widths (240, 320, 390, 768, 1024, 1440, 1920, 2560 px) × light and dark.
- 3,656 passed, 24 failed, and 32 were not checked at that point.
- The 24 failures were 12 distinct route states, and all but two failed only at 240 px. Two were within the WCAG reflow scope:
  - **Graph & SharePoint** overflowed by 8 px at 320 px;
  - the cart suggestion "Add-on" badge clipped at 1024 px.

**axe (WCAG 2.2 A and AA plus best practice), at 1280, 640 and 320 px in both themes.**
- 1,392 cases were scheduled. 1,351 passed, 33 had violations, 2 failed reflow (the Graph page), and 6 were not checked.
- The 33 cases with violations were:
  - 30 `region`, from the new staff notice;
  - 2 `aria-prohibited-attr`, on the SharePoint order sync loading state;
  - 1 intermittent `target-size`, on the workflow version canvas.
- 712 cases had axe "incomplete" items that need human judgement: 704 colour contrast, 18 heading order and 6 `aria-hidden-focus`, and one case can have more than one. These items were not reviewed one by one.

**Fixes made after the first build.**
- **Notices and the switch** (`92d3c3b`, `cf39e10`):
  - the staff, preview and maintenance notices are now named complementary landmarks, which clears the `region` cases;
  - the portal switch is first in both mobile drawers;
  - the phone tab bar labels are Home / Orders / New order / Messages / More;
  - the staff notice shows its switch button only below medium width.
- **Layout fixes at narrow widths:**
  - the progress bar on the customer `/orders` list (`6856d8b`);
  - the cart suggestion card, which now wraps so the "Add-on" badge no longer clips at 1024 px (`6afac07`);
  - the policy acceptances log, the coverage tab and the customer Policies tab (`e0aeb58`, `42f0fac`);
  - Graph & SharePoint, where the long URL now wraps and the 8 px overflow at 320 px is gone, and the production pipeline (`7cef9cb`);
  - the custom report builder's query-mode control (`21a1e30`);
  - the shared DataTable phone cards, which cap the label column at 40% and stack below 320 px (`3178353`);
  - the mail template sensitive-variable badge, which wraps below 320 px (`b6bd3cf`).
- **Accessible names:** prohibited accessible names were removed in 8 files, with a source guard test (`6e215e6`).
- **Canvas zoom:** the flow canvas fit zoom floor went from 0.75 to 0.8, so step and transition targets stay above 24 px (`389dfa6`).
- **Server:** a full page load, reload or bookmark of a mail template editor whose key contains a dot (for example `/admin/email-templates/auth.password_reset`) returned 404 (`916f52a`, `d9f9c50`).
  - The single-page app now serves its page for registered built-in keys and `custom.<slug>` keys only.
  - Other dotted or extension paths, and dotfiles, still return 404.

**Confirmation runs on later builds.**
- **Responsive:** 384 cases over 24 states, covering every route with a finding, DataTable samples, the order form's Review step with the hint, and an administrator inside the customer shell. All passed except the mail badge clip at 240 px, which was fixed afterwards in `b6bd3cf`.
- **Mail editor confirmation** (on the build with `b6bd3cf`): responsive 16 of 16 passed, including 240 px in both themes. axe 6 of 6 with no violations, and 2 colour-contrast incompletes.
- **Outcome:** after the fixes, there is no known open responsive or axe failure in the set of routes that was checked. The NOT CHECKED routes below are outside that set.
- **axe:** 144 of 144 with no violations, and all 30 `region` cases cleared. On the final build, 54 of 54 with no violations and no `aria-prohibited-attr`.
- **Workflow canvas:** 15 transition targets, the shortest 25.6 px, with no violation in 3 runs per theme.

**Manual keyboard and zoom pass.**
- 32 of 32 samples: the skip link reaches the main content, with no overflow.
- Order form step headings receive focus: 4 of 4.
- Dialog focus stays inside, and Escape returns focus:
  - 4 of 4 when opened with a button;
  - 4 of 4 from `/admin/orders?new=1`, including clearing the address parameter.
- Native browser zoom at 200% and 400% on eight routes: 16 of 16 with no overflow.

**Lead browser checks.**
- The portal switch both ways, the landing rule and the handoff pages.
- The `?new=1` dialog.
- The customer cart and checkout discount field.
- The empty-cart hint at 240, 320 and 768 px in both themes.
- Every route with a finding, measured again after the fixes.
- A dotted template deep link returned 200, while `/missing.png`, `/.env`, `/foo.php` and `/admin/email-templates/x.png` still return 404.

**NOT CHECKED (16 route states without a fixture).**
- **Need a live token or callback:** `/reset-password`, `/activate`, `/verify-email`, `/sso/complete`.
- **Need a mid-sign-in session:** `/mfa/enrol`, `/mfa/recovery-codes`, `/change-password`, `/accept-policy`.
- **No seeded resource:** `/admin/siem/:id` and its `/edit`, `/admin/automations/:automationId` and its `/edit`, `/admin/storage/:publicId/edit`.
- **No operation record:** `/admin/portable/import/:importId`, `/admin/backups/:backupId`, `/admin/api/log/:requestId`.
- **Also not measured:** the order Messages tab with an attachment.

### Limits

- **Browsers:** Chromium only. No Safari or Firefox run was done.
- **Devices:** no physical phones or tablets were used.
- **Screen readers:** no pass with NVDA, JAWS, VoiceOver or TalkBack was done.
- **axe incompletes:** the items flagged as incomplete, mainly colour contrast, were not reviewed by hand.
- **No conformance claim:** this is not a legal or ADA conformance claim. The interfaces are designed and tested against WCAG 2.2 AA.

## Verification for increment 07

The lead's QA of 2026-11-25 (QA 5044), on a production build against MySQL in a real Chromium browser, with synthetic data. The three groups below are kept apart on purpose.

### Verified by the lead in a browser

- **SAML:** round trips against a local fake IdP in all three MFA modes (`claim`, `entra`, `portal`).
- **Phase lifecycle**, as administrator and customer:
  - Next, and Submit and lock with acknowledgement;
  - review accept and changes requested;
  - reopen with a reason;
  - the guards answering 409.
- **Progress bar:** values including weights, and the recalculation at boot. The boot run finished about 200 ms after the server started listening.
- **Phase action bundles:**
  - preview and confirm;
  - a fixed completion, and a delayed range completion that survived a restart;
  - the e-mail queued and the alert created;
  - the P201 skip reason, the run summary toast and the counts.
- **Alerts:** acknowledge and resolve on `/admin/alerts`.
- **Status catalogue:** add and retire.
- **Stripe:**
  - the setup page gates;
  - a fake-key API test failing gracefully with 401;
  - a signed webhook end to end, with a locally signed event;
  - the rejection log.
- **Customer uploads in a phase:**
  - a PDF accepted and a disguised file refused;
  - WAV to a WebM copy;
  - the allowance countdown.
- **Downloads:** a single download, audio playback with a 206 range answer, phase ZIP as customer and as staff, and a whole-order ZIP behind step-up.
- **Webhooks:** a subscription test delivery, the delivery detail, and Retry (attempt count 2).
- **Lifecycle auto-queue:** P101 queued after a recorded manual payment. The dispatch reached `https://example.com` and got 405, which proves the transport, not the receiver.
- **Integrations hub:** every link answered 200.

### Peer-reported (automated tests, not driven by the lead in a browser)

- SharePoint / OneDrive managed file sync against mocked Graph;
- the Graph `Sites.Selected` write check;
- redelivery records;
- stop controls;
- inbound endpoints;
- delayed completion of up to 30 days;
- rule ordering, enabling and deleting;
- clarification question versioning;
- receipts to Microsoft 365.

### Not verifiable in this environment

- a real Stripe account (live or test-mode keys);
- a real Microsoft Entra tenant;
- a real SharePoint site;
- the owner's production P101 / P201 receiver;
- the Docker image build;
- a reverse proxy with TLS on the VPS;
- real SMTP.

### Gates

- **Full vitest at `7c6bb71`:** 229 files, with 2,894 tests passed, 1 flaky client test (being fixed) and 4 todo.
- **Final gates** on `fa9780a` (`54c6f26` plus a gitleaks baseline commit): full vitest 229 files, 2,896 passed, 4 todo, 0 failed; type check clean; `eslint . --max-warnings 0` clean; `pnpm audit --prod` reported no known vulnerabilities; gitleaks found no leaks (five reviewed synthetic fixtures were added to `.gitleaksignore` in `fa9780a`). The branch is on [PR #16](https://github.com/MadaSito/ReadyPacketsCustomerPortal/pull/16), to be merged with a merge commit once the four workflows (ci, security, container, native-install) pass; CI results live on the PR.
- **Since the QA pass:** `54c6f26` shows production dispatches as "Failed" or "Failed (retrying)" with the next attempt time, uses readable trigger labels and adds a "Switched off" badge on the integrations hub; `fd20503` makes the pending-upload guard use layout effects. The UI foundation maintainer's sweep on `7c6bb71` found no axe violations and no overflow at 320, 768 and 1280 px in both themes on all changed pages, with reduced motion honoured and one polite announcement per progress change; the Stripe activation confirm dialog and the run-summary callout were not swept. No screen-reader or physical-phone pass was done.
- **Merge record (2026-11-25):** on PR #16 the ci, container and native-install workflows passed on `194979a`; the security workflow failed its CodeQL gate with five findings at or above severity 7.0. `ec9837b` resolved them:
  - the SAML multi-factor claim check now tests exact membership of the claim value instead of `Array.includes` on a URL-shaped constant (no behaviour change);
  - the Graph write-check test compares the parsed hostname instead of a URL substring;
  - the QA-only fake identity provider (`scripts/qa/saml-fake-idp.ts`) now requires an explicit private `--state` directory and creates its key files exclusively, instead of defaulting to a shared temporary folder;
  - the audio playback grant cookie was added to `.github/codeql-baseline.json` with a reviewed justification (an opaque random grant token, hashed server-side, HttpOnly, SameSite=Strict, path-scoped; not stored personal or credential data).

  All four workflows then passed on `ec9837b`, and PR #16 was merged to `main` with merge commit `c337492`. The sandbox preview was rebuilt from `ec9837b` on a database migrated to 0007 and smoke-checked in a browser as a customer and as an administrator (every new administration page loads). The preview administrator account was still on a temporary password from an earlier recovery test; it was moved to a new password through the normal forced-change flow.

## Verified for increment 06 (integrator's own runs)

The lead checked these live in a real Chromium browser, against a QA build with strict CSP and synthetic data, on 2026-11-23.

- **D1 side panel:** the customer side panel is navy.
- **D2 recording:**
  - preflight, then record, pause, stop, review and upload (`recording.webm`);
  - an `.m4a` upload produced a WebM/Opus derivative, with the original kept.
- **D3 cart suggestions:** the seeded suggestions are all inactive, with the per-row Enable, Enable all and the master switch.
- **D4 PWA:** the manifest, `sw.js`, the offline page and the Apple meta tags are served, with `Permissions-Policy: microphone=(self)`.
- **D5 discount limits:**
  - the Limits card;
  - codes at 99.99 %, at 100 %, and `set_total` at 0 and at 1 cent;
  - a $0.00 checkout places a Paid order;
  - a $0.01 order becomes a one-cent invoice when no payment provider is enabled.
- **D6 reports:** the 8 built-in reports, the Orders report with CSV export, and the custom builder loading 12 datasets.
- **D7 protection:** the bans, rate-limit and incident pages render. Ban and back-off behaviour is covered by automated tests only, because loopback is exempt in QA.
- **D8 phase tasks:** customer tasks with type restrictions.
- **D9 Word editing:** a customer uploaded a `.docx`, edited it in the portal editor and saved it as v2, with the original kept. Headings, a list and a table were preserved.
- **D10 workflow transfer:** the Import, Export selected and Export all controls.
- **D11 name check:** a mismatched name was refused with the expected-name message, and a case-insensitive match was accepted.
- **D12 policy import and notices:**
  - `.docx`, `.md` and `.pdf` were imported into a draft;
  - publishing scheduled a notice with a countdown;
  - "Send now" queued it.
- **D13 enforcement:** with 0 h grace, the next sign-in landed on `/accept-policy`, and every other API call was refused until the policy was accepted.
- **D14 order agreement:** working on an order went upload → agreement dialog → typed name → upload resumed automatically.
- **D15 receipts:** receipts `RPR-2026-000001` and `-000002` with a branded PDF, the portal Receipts tab, and the receipt e-mail queued.
- **Gates (lead's own run, quiet machine):** type check clean, lint clean (zero warnings), full suite 203 of 203 files and 2,599 tests passed (4 todo) at `8243000`, `pnpm audit --prod` clean, gitleaks clean at `84f7379`. PR #13. The merge commit is the PR #13 merge on `main` (see `git log --merges main`).

Defects found in lead QA and fixed before merge:

- **Receipts deep link:** fixed to `/invoices?tab=receipts` (`36a486e`).
- **Checkout dead end:** checkout stopped when the gate policy used a typed name (recovery ops maintainer, `8243000`; rechecked live by the lead: one inline typed-name field, mismatch message beside it, order placed).
- **Tick box shown for a typed-name gate:** `/accept-policy` and the policy prompt showed only a tick box when the gate required a typed name, so the customer could not accept (compliance maintainer, `672e900`; UI feedback `7a39164` and `4810201`; rechecked live by the lead).
- **Prompt re-opening:** the policy prompt re-opened on every navigation after "Later" (`39fb16e`).
- **Notice copy:** singular and plural in the notice dialog (`7a39164`).
- **CodeQL on PR #13:** two findings at or above the gate were fixed before merge: table-cell escaping in the document importer and a check-then-read race on the brand logo file (`a10cc50`, with an escape-aware table reader shared by the policy renderer and the Markdown importer). Policy links now also refuse backslash-prefixed paths (`d14a34c`). All four workflows (ci, security, container, native-install) passed at `d14a34c`.
- **After the merge (PR #14):** the `ci` run on `main` at `ee40772` failed on one client test (`CheckoutPages.test.tsx`, agreement retry at checkout). The agreement dialog enables its controls one animation frame after it opens and the test clicked without waiting, so it lost the race on a slower runner. The test now waits for the control (`2cd30fe`); no product code changed for it. The same PR moved the install-dismissed preference to a guarded storage helper (`410cae4`). All four workflows passed at `2cd30fe` before PR #14 was merged.
- **Test timeouts:** hardened (`0e63c94`, `4614c02`).
- **Layout and focus:** the PageHeader wrap and the install dialog focus (`751fccc`, `80af96e`).

## Not verified

- increment 07:
  - a real Stripe account, so Stripe completion was tested only with a locally signed event and a fake key;
  - a real Microsoft Entra tenant, so SAML was tested only against a local fake IdP;
  - a real SharePoint site, so file sync was tested only against mocked Graph;
  - the owner's production P101 / P201 receiver;
  - the Docker image build, a reverse proxy with TLS on the VPS, and real SMTP;
  - physical phones and a screen-reader pass over the phase wizard.
- increment 06:
  - no real Stripe or Square account, so the waive path for totals below the provider minimum is covered by tests only;
  - receipt e-mail delivery end to end (mail is not configured in QA);
  - physical Apple, Android and Windows devices, including Safari recording and PWA install;
  - automatic sign-in bans live (loopback is exempt in QA);
  - real Microsoft 365, Entra ID and cloud storage, and the real P101 / P201 receiver, remain untested as before.
- increment 03 against real services: nothing was sent to or received from a real Microsoft 365 / Entra ID
  tenant (Graph mail, SharePoint, OneDrive, sign-in completion), Amazon S3, Wasabi, Backblaze B2, Azure
  Blob, Dropbox or Google Drive. These are covered by tests against local protocol fakes only. A complete
  single sign-on round trip (code exchange, token validation, session) was not run in a browser.
- "View message" for a delivered e-mail and an off-site backup copy were not exercised in a browser (both
  need a working external service); they are covered by the module tests.
- the native upgrade on a real server. The runner check above uses a fresh machine, a self-signed
  certificate, one customer and one order, and the unattended `--yes` mode; the typed confirmations of the
  interactive mode and an installation older than `d964a3b` were not exercised.

- production webhooks against the real P101 / P201 endpoints: no HTTP request has been sent to the owner's
  receiver (synthetic P101 requests went to a public echo service and to the owner's webhook.site address
  on 2026-11-22, which proves the portal side only); TLS to the real host, receiver-side de-duplication across retries, and a full
  P101 → artifacts → P201 run are untested. Keep the pipeline disabled until an operator has tested it
  with a synthetic order.

- installation on a real VPS or issuance through the live Let's Encrypt service; the [native-install CI scope](../operations/AUTO_INSTALL.md#verification-status) uses self-signed and local Pebble certificates. It does not exercise native upgrade or uninstall.
- outbound mail through a real SMTP server (mail is held in the outbox until configured)
- delivery to a real SIEM or syslog collector (covered by tests against local fakes only)
- PostHog and Microsoft Clarity against real projects
- passkeys on a physical authenticator
- assistive technology: no screen reader pass and no third-party audit; the target is WCAG 2.2 AA and no
  conformance claim is made
- no real Stripe or Square account: checkout, payment webhooks and provider refunds
- no real n8n / production receiver for P101 / P201 / P301 / P401
- no real SharePoint or other storage provider for order file sync
- audio recording and conversion on real phones
- country blocking with a real MMDB
- no assistive-technology (screen reader) manual audit of the increment 04 pages
- behaviour of the firewall and rate limits under real attack traffic
- restore of a backup onto a second machine
- load, soak and penetration testing
- native iOS / Android applications (not built; see ADR 0020)

## Outstanding and known limits

- **Increment 08 known gaps:** see [Accepted risks and known gaps (increment 08)](#accepted-risks-and-known-gaps-increment-08).
- Increment 07 decisions the owner should confirm (ADRs 0055–0062):
  - the progress formula: weighted, capped at 99 until a `done` status, and the higher of derived and explicit;
  - publishing the prepared phases draft of the default workflow; running orders keep their version;
  - the 250-file, 500 MiB and 30-minute ZIP limits;
  - the nine Stripe events, and staff review of refunds made in the Stripe dashboard;
  - the MFA mode for SSO: upgraded configurations start in `portal`, and `entra` makes MFA depend entirely on the Entra tenant's policies.
  - **Not built:** document conversion profiles, two-way SharePoint sync, unattended status changes, IdP-initiated SAML, single logout, encrypted assertions, and Stripe Elements.
- Increment 02 decisions the owner should confirm: Packet 8 is not loaded or offered; the 15% bundle
  discount applies only when all six packets are in one order; `order_scope_mode` is never sent (per the
  corrected P101 document); P101 / P201 are started by staff by hand and there is no callback from the
  pipeline; `customer_id` is the customer's portal reference and `order_id` is the order reference at the
  time P101 is sent (the reference documents show a different identifier format in their examples).
- The packet summary shows no figures when an order contains only non-packet catalog items.

- Five tests are placeholders (`todo`): passkey cross-user isolation fixture, policy acceptance cross-order
  fixture, and three admin journeys through the fully assembled app (SIEM, backup/integrations, audit
  center UI). The underlying module behaviour has its own tests.
- Sensitive admin reads (staff, policies) ask for step-up even right after sign-in. This is intended.
- Orders pipeline widget shows loaded counts ("N+") because there is no count endpoint yet.
- Compliance: no acceptance-statistics endpoint; the intake "sensitive" flag is stored but not yet used
  for extra handling; voiding an invoice has no idempotency key.
- Privacy notice and terms of use are drafts pending legal review.
- Analytics is off by default; the accepted residual risk is recorded in ADR 0021.
- Hosted Stripe / Square checkout and provider refunds exist but are off until an administrator configures a
  provider; they have never been tested against a real provider account. Single sign-on is OpenID Connect against one
  Entra ID tenant; SAML is not implemented.
- Increment 03 decisions the owner should confirm: cloud storage holds copies only and local storage stays
  the system of record; the audit copy mailbox also receives password-reset and activation mail with the
  one-time link removed; a message whose outcome is unknown is never resent or failed over automatically;
  automations cannot change order status or permissions; publishing a workflow creates a new version and
  existing orders keep theirs; retention of sent content and the automations engine are off by default.
- Increment 04 decisions the owner should confirm:
  - **Payments and refunds.** Hosted checkout is by redirect, so no card data reaches the portal. Refunds go to the provider and need the typed `REFUND ORDER` plus administrator step-up. Refunds of manual payments are recorded only and move no money.
  - **Order rename.** Customers see a generic "Order renamed".
  - **File sync.** The default folder template is `customers/{customer_ref}/orders/{order_ref}/{phase}`.
  - **Protection.** Country blocking needs an operator-supplied MMDB, and the firewall starts in detect mode.
  - **Referrals.** The reward is account credit on the first paid invoice, with manual approval.
  - **Defaults.** The community forum is off by default. The consent ledger is kept 36 months.
  - **Accessibility.** Accessibility is a WCAG 2.2 AA target, not a certification.
- Increment 04 decisions confirmed by the owner on 2026-11-22:
  - **Redelivery and retry (confirmed in prompt 22).** Redelivery needs administrator step-up and the typed `REDELIVER`. A staff retry reuses the original Idempotency-Key and is refused when the destination has changed. An administrator re-send authorises the new destination, so duplicates across two different receivers are an operator risk. No code change was needed.
  - **Later phases.** Only P101 and P201 are called today, each through a webhook URL. Later phases may be built in the future; P301 / P401 stay optional and hidden until a URL is configured, and their payload `{customer_id, order_id, run_mode}` is a placeholder until a contract exists.
  - **Acceptance.** Staff are never gated, and cancelling an order is never blocked by a gate.
  - **Referrals.** A fully refunded first invoice sends the reward to manual review; it is not reversed automatically.
- Follow-ups (not blocking):
  - binding-set drift on a same-key automation replay;
  - Graph remote-file reuse is keyed on the QuickXor hash only;
  - no account-erasure path;
  - community search uses `LIKE`;
  - the Activity lane labels a recorded-only refund "Refund issued".
  - "Order history" shows the pipeline events as "Integration production dispatch requested / delivered";
  - the `dispatch.requested` audit event does not carry the dispatch correlation reference;
  - a referral reward is recorded as credited by an administrator; the portal does not apply it to an invoice by itself.
- Increment 05 assumptions awaiting owner confirmation (ADRs 0042–0045 are "Accepted (owner confirmation requested)"):
  - workflow imports are always drafts, and automations are not transferred;
  - when a code and the bundle discount both apply, the larger discount wins unless the code allows combining;
  - the global guard caps discounts at 50 % of the subtotal;
  - a redemption stays used after a refund. It is released only if nothing was paid, no invoice is payable and no provider payment attempt ever existed; anything else, including an error, keeps it used. To compensate a customer, the administrator issues a new code;
  - API v1 does not accept discount codes;
  - staff (not only administrators) can read the acceptance log.
- Increment 05 follow-ups are tracked in `docs/security/INCREMENT_05_REVIEW.md`.
- Increment 06 assumptions awaiting owner confirmation (listed in ADRs 0047–0054):
  - recording, editing, receipts, reports, the name check and automatic bans are on after upgrade; enforcement, the MNDA gate and cart suggestions are off;
  - amounts below the provider minimum are waived by default (`payments.small_totals`), and the owner may prefer `block`;
  - shared custom reports are visible to administrators only;
  - no legal text is shipped for the MNDA; the owner imports their own.
- Search indexing: the portal is private and `noindex` by design (ADR 0010). SEO / GEO / AEO work belongs
  on the public marketing site.
- Native mobile apps are a later phase. The portal is responsive and installable as a PWA (ADR 0020).
- Native mobile apps: design proposal only, nothing built — architecture and phased master prompt in [docs/mobile/](../mobile/README.md) (2026-12-20).
- GitHub: pushed to the private repository `MadaSito/ReadyPacketsCustomerPortal` (`main` plus tags). The
  repository named in the specifications (`readypackets/ReadyPackets-SiteSplit`) was not accessible to the
  connected account and was not touched. Both workflows (`ci`, `security`) pass on `main` as of commit
  `d920612`. CodeQL results are gated inside the job because GitHub code scanning is unavailable on this
  private repository; dependency review is skipped for the same reason (set the repository variable
  `CODE_SCANNING_ENABLED=true` if the feature becomes available). Branch protection is not configured yet,
  and actions are not yet pinned by commit SHA.

## How to continue

1. Read `docs/engineering/BUILD_CONTRACT.md` and the ADR index in `docs/adr/README.md`.
2. `source scripts/dev/env.sh`, then `scripts/dev/tc.sh`, `pnpm exec eslint .`, `pnpm exec vitest run --maxWorkers=1`.
3. For a first real installation follow `docs/operations/INSTALL.md`.
