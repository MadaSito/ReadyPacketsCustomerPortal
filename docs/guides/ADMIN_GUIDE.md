# Administrator guide — ReadyPackets console

For users with the **Administrator** role. Administrators have every capability in `shared/capabilities.ts`, including
all [staff tasks](./STAFF_GUIDE.md). This guide is written from `client/src/features/**/routes.tsx`, the module
contracts in `server/modules/*/API.md` and the operator tooling in `scripts/ops/` and `deploy/`. Features that exist
only on the server or command line are marked as such. **Disabled in this release** means the feature is deliberately
switched off.

For new Ubuntu 26.04 LTS servers, start with the [automatic installation guide](../operations/AUTO_INSTALL.md). For
Ubuntu 24.04 LTS or self-provisioned dependencies, see the [manual installation guide](../operations/INSTALL.md).
TLS, upgrades, and go-live checks are in the [deployment profiles](../../deploy/README.md).

## Contents

- [Where to switch things on](#where-to-switch-things-on)
- [Step-up verification](#step-up-verification)
- [First administrator and setup](#first-administrator-and-setup)
- [Customers](#customers)
- [Staff and administrators](#staff-and-administrators)
- [Credential administration](#credential-administration)
- [Sign-in verification](#sign-in-verification)
- [Catalog, matrix import and bundle rule](#catalog-matrix-import-and-bundle-rule)
- [Policies, questionnaires and invoices](#policies-questionnaires-and-invoices)
- [File administration](#file-administration)
- [Settings and features](#settings-and-features)
- [Sign-in page presentation](#sign-in-page-presentation)
- [Configuration export and import](#configuration-export-and-import)
- [Audit centre](#audit-centre)
- [SIEM forwarding](#siem-forwarding)
- [Jobs, schedules, mail and maintenance](#jobs-schedules-mail-and-maintenance)
- [Backups and restore](#backups-and-restore)
- [Storage copy log](#storage-copy-log)
- [Portable transfer](#portable-transfer)
- [Integrations](#integrations)
- [Production pipeline (Phase I and Phase II webhooks)](#production-pipeline-phase-i-and-phase-ii-webhooks)
- [Microsoft Clarity and PostHog](#microsoft-clarity-and-posthog)
- [Installing as an app (PWA)](#installing-as-an-app-pwa)
- [Search engines](#search-engines)
- [Feature status summary](#feature-status-summary)
- [E-mail branding](#e-mail-branding)
- [Welcome wizard](#welcome-wizard)
- [Default order folders](#default-order-folders)
- [Order folders in Microsoft 365](#order-folders-in-microsoft-365)
- [Increment 04 operating guides](#increment-04-operating-guides)
- [Working on an order](#working-on-an-order)
- [Cart suggestions](#cart-suggestions)
- [Discount codes](#discount-codes)
- [Policy acceptances](#policy-acceptances)
- [Reports](#reports)
- [Security incidents](#security-incidents)
- [Increment 07: phases, payments and sign-in](#increment-07-phases-payments-and-sign-in)
- [Alerts](#alerts)
- [Microsoft 365 file sync](#microsoft-365-file-sync)
- [Increment 21: order button, phase completion, restore, file versions and policies](#increment-21-order-button-phase-completion-restore-file-versions-and-policies)
- [Increment 07.1: ordering for customers and the portal switch](#increment-071-ordering-for-customers-and-the-portal-switch)
  - [Placing an order for a customer](#placing-an-order-for-a-customer)
  - [Switching between the admin and customer portals](#switching-between-the-admin-and-customer-portals)
  - [Why admins cannot use the cart](#why-admins-cannot-use-the-cart)
  - [Turning on discount codes](#turning-on-discount-codes)
  - [Troubleshooting: "You do not have permission to perform this action"](#troubleshooting-you-do-not-have-permission-to-perform-this-action)
  - [Troubleshooting: a mail template editor link returns 404](#troubleshooting-a-mail-template-editor-link-returns-404)
- [Increment 07.2: payments, branding and the default workflow](#increment-072-payments-branding-and-the-default-workflow)
  - [Getting card checkout active](#getting-card-checkout-active-increment-072)
  - [Stripe secret fields: Primary and Secondary](#stripe-secret-fields-primary-and-secondary)
  - [Troubleshooting: customers are not sent to Stripe](#troubleshooting-customers-are-not-sent-to-stripe)
  - [Company branding on invoices and receipts](#company-branding-on-invoices-and-receipts)
  - [Setting the default workflow](#setting-the-default-workflow)
  - [The "ReadyPackets was updated on the server" prompt](#the-readypackets-was-updated-on-the-server-prompt)
- [Increment 09: Trash centre (draft)](#increment-09-trash-centre-draft)
  - [Moving to trash and restoring](#moving-to-trash-and-restoring)
  - [Deleting permanently](#deleting-permanently)
  - [What is erased and what is kept](#what-is-erased-and-what-is-kept)
  - [Retention clean-up](#retention-clean-up)
  - [Backups, Stripe, SharePoint and other copies](#backups-stripe-sharepoint-and-other-copies)
- [Increment 08](#increment-08)
  - [Names](#names-increment-08)
  - [Order numbers](#order-numbers-increment-08)
  - [Adding packets to a project](#adding-packets-to-a-project-increment-08)
  - [Saved billing information](#saved-billing-information-increment-08)
  - [Payment confirmation and repair](#payment-confirmation-and-repair-increment-08)
  - [Customer order wizard](#customer-order-wizard-increment-08)
  - [Publishing workflows and packet tiers](#publishing-workflows-and-packet-tiers-increment-08)
- [Customer tasks and the order agreement](./WORKFLOW_CUSTOMER_TASKS.md)

## Increment 04 operating guides

Use these chapters alongside the existing console guide. Installing a dependency or configuring a host path does not enable the corresponding portal feature.

- [Media and country database setup](../operations/MEDIA_AND_GEOIP.md): FFmpeg availability, optional country database setup and rotation, and the host-level Protection recovery switch.
- [Native upgrade and migration `0003`](../operations/UPGRADE.md#increment-04-and-migration-0003): the pre-upgrade backup, traffic fence, and recovery after a partially applied migration.
- [Files and media](../../server/modules/files/ADMIN_GUIDE.md): configure uploads and review file and media behavior.
- [Upgrade to increment 06 and migration `0006`](../operations/UPGRADE.md#increment-06-and-migration-0006): new headers for the installable app, and larger upload limits for recordings.
- [Work with customer phases](../../server/modules/orders/questions/ADMIN_GUIDE.md) (increment 07): console phase selection, required questions, answer history, review and reopen, and the administrator checklist.
- [Customer tasks and the order agreement (MNDA)](./WORKFLOW_CUSTOMER_TASKS.md) (increment 06): tasks per status, designer findings, the export/import switch and the agreement gate.
- [Security incidents help](./SECURITY_INCIDENTS_HELP.md) (increment 06).
- [Cart suggestions](#cart-suggestions), [Discount codes](#discount-codes) and [Policy acceptances](#policy-acceptances) (increment 05): see the sections below.
- [Workflow export and import](./WORKFLOW_TRANSFER.md) (increment 05): move workflows between portals as drafts; enable `orders.workflow_transfer.enabled` first.
- [Workflow phases, requirements and console order actions](../../server/modules/orders/ADMIN_GUIDE_WORKFLOW_RULES.md): configure order phases, requirements and staff actions.
- [Cart and checkout](./CART_AND_CHECKOUT.md): configure checkout, fulfillment requirements and cart operations.
- [Hosted online payments](../../server/modules/payments/ADMIN_GUIDE.md): configure hosted checkout providers and reconcile payment outcomes.
- [Community forum](../../server/modules/community/ADMIN_GUIDE.md): configure categories, posting rules and moderation.
- [Knowledge Base and Help Centre](../../server/modules/knowledge/ADMIN_GUIDE.md): draft, publish and organize searchable help articles.
- [Customer Referral Programme](../../server/modules/referrals/ADMIN_GUIDE.md): configure rewards, review referrals and export records.
- [Jobs and schedules](../../server/modules/jobs/ADMIN_GUIDE.md): inspect job attempts and manage schedules.
- [Customer maintenance](./CUSTOMER_MAINTENANCE.md): configure and monitor customer maintenance jobs.
- [Webhooks console](./WEBHOOKS_CONSOLE.md): configure subscriptions and inbound endpoints, inspect deliveries, and rerun eligible failures.
- [Webhooks administration](../integrations/WEBHOOKS_ADMIN_GUIDE.md): security defaults, signing, the redacted delivery log and step-up redelivery and reprocessing, in operator detail.
- [Public API (inbound): keys, request log and replay](../../server/modules/publicApi/ADMIN_GUIDE.md): manage API access and scoped keys, inspect requests, and replay eligible operations.
- [Application Protection](../../server/modules/protection/ADMIN_GUIDE.md): manage protection policy, offline country lookups and recovery.
- [Sessions, sign-in log and access restrictions](../../server/modules/identity/ADMIN_GUIDE_SESSIONS.md): review sign-ins, manage sessions and configure access restrictions.
- [Cookies and consent](../../server/modules/platform/ADMIN_GUIDE_CONSENT.md): configure the cookie banner, manage consent categories, and review the consent ledger.

## Working on an order

Open **Orders** and select an order (`/admin/orders/:orderId`). The header shows the order name, then the reference, the customer and the date it was placed, with badges for status, payment and lock.

The actions are **Rename order**, **Change reference** (administrators), **Reassign customer** (administrators), **Invoice** and **Refund**, followed by **Change lock**, **Access for other users** and **New order for a customer**.

The tabs are Overview, Phases, Intake, Files, Messages, Automation, Sync, Invoices, Refund, Order history, Acceptances, Notes and Sharing. Each tab has its own address, so you can bookmark or share a link to it. On narrow screens they become a drop-down list.

### Rename an order

**Rename order** changes only the order's display name (1–120 characters); the reference stays the same. Staff and administrators with `orders.rename` can use it. If someone else changed the order first, the rename is refused; reload the order and try again. Every rename is audited as `order.renamed`, and the old and new names are kept in the order's name history. Staff see "Renamed: old → new" in **Order history**, and customers see a plain "Order renamed".

### Order history

**Order history** replaces Activity; customers see it as **History**.

- **Left column:** every status change, with who made it, any note, and every rename.
- **Right column:** the activity recorded on the order, with event names, outcomes and correlation IDs. Use a correlation ID to trace an event in the Audit centre. You can filter by category: details, status, sharing, phases, acceptance, files, storage, production, automations and payments.

Customers see a reduced view:

- Staff appear only as "ReadyPackets staff".
- Internal notes and former order names are hidden.
- Only successful, customer-relevant events are shown, and file events appear only for files visible to the customer.

### Automation

On the **Automation** tab (`/admin/orders/:orderId/automation`), staff and administrators with `orders.production.trigger` can:

- Preview the payload and start Phase I (`P101`) or Phase II (`P201`).
- Start Phase III (`P301`) or Phase IV (`P401`), but only when their HTTPS URLs are configured under **Integrations → Production pipeline** (`/admin/integrations/production`). These later phases use the same `{customer_id, order_id, run_mode}` sent in `P101`.

When a Start button is disabled, the card explains why: the pipeline is switched off, an endpoint URL is missing, `canon_version` is incomplete, or an earlier phase has not been delivered. Administrators also get a link to the pipeline settings.

**This order's pipeline history** lists every dispatch with its phase, state, attempt count, last HTTP status, times and correlation ID.

- **Retry** queues a fresh attempt for a failed or dead-lettered dispatch.
- **Redeliver** re-sends a dispatch that was already delivered. It needs an administrator with `orders.production.redeliver`, fresh step-up, a reason (3–280 characters) and the typed word `REDELIVER`. It creates a new delivery marked as a redelivery, because the receiver may start a second production run.

**Workflow stage actions** lists every step of the order's workflow version with the enabled automations bound to it. These are **Order created** rules on the first step, and **Order status changed** rules that target that step.

- Staff and administrators with `orders.automations.run` see this panel at the top of the Automation tab, with the current step marked.
- **Run actions** queues a step's automations for this order after you confirm. No step-up is needed, and repeating the request never queues them twice.
- Administrators also get a link to **Automations** (`/admin/automations`).
- If the automations engine is off, **Run actions** is disabled with an explanation.
- Each run uses an idempotency key and obeys rate limits. It appears in the run history and in **Order history**.
- Stage actions can never change an order's status or permissions.

The **Webhook rules** note reminds you of three rules:

- `P201` must carry the same `customer_id`, `order_id` and `run_mode` as `P101`.
- The bundle scope manifest is a JSON string.
- `P201` should not start before the Phase I artifacts exist.

### SharePoint sync

Open the **SharePoint sync** tab to inspect outbound copies of every live upload, saved recording and converted audio file on the order. The tab label shows how many live files are copied (for example, **SharePoint sync (1 of 3 copied)**) and is called **File sync** when no SharePoint or OneDrive connection applies to the order.

- **Who can see it:** staff and administrators with `orders.read_all` and `files.manage` (`files.read_all` is also required to see or copy staff-only files). Customers never see this tab.
- **What it shows:** every live order file and its state on each configured destination, including files waiting for audio conversion, files on a connection that only creates folders, and plain-language reasons when a copy was blocked or failed (such as when the Microsoft Graph upload preset is turned off while folder creation remains on, or when a connection is turned off or not yet signed in).
- **Retry and Copy now:** staff and administrators with `files.manage` (and `files.read_all` for staff-only files) can select **Retry** on a failed transfer or **Copy now** on an uncopied file while its local source file still exists. Each request is recorded in the audit log. Uncertain outcomes are never resent blindly, and a copy whose visibility changed after upload cannot be restarted under a different visibility. Acknowledging an unknown job in **Admin → Jobs** tells ReadyPackets you checked the folder. If the earlier copy did arrive, **Copy now** may leave a second copy there, and nothing is overwritten or deleted.
- **Copy log:** administrators with `storage.copies.read` can select **Open Copy log** to view `/admin/storage/copies?orderPublicId=<orderId>`. If no order-file destination is assigned yet, they can open **Storage connections** (`/admin/storage`) instead.

#### To get files into the order's SharePoint folders

1. Create and sign in to your SharePoint or OneDrive connection on **Storage connections** (`/admin/storage`), run its read test and write check, and turn the connection on.
2. Under **Outbound network policy**, enable both the Microsoft Graph folder preset and the Microsoft Graph file upload preset (folders can be created while file upload is still blocked if the upload preset is off).
3. Assign the connection to copy files, not only folders: either tick **Order files** on **Storage assignments** (Route A), or approve the connection for **Phase file sync** and select it on each workflow phase's file roles (`Originals`, `Conversion staging` or `Intake delivery`) in the workflow designer (Route B). Ticking a connection only under **Order folders** creates folders without uploading files.
4. For existing orders with uncopied files, open the order's **SharePoint sync** tab and select **Copy now** or **Retry**, run **File sync** resync, or run the `storage.copy_order_files` automation action.

File copies resolve their folder from the same folder plan that created the order's folders on that connection:

- **Workflows with derived phase folders:** files land directly in the phase folder named from the phase label (with `:` replaced by `_`), matching the folders created in SharePoint.
- **Format 3 (`stages`) workflows:** each stage keeps its planned `stage.folders.documents` and `stage.folders.audio` subfolders (such as `{phase_key}/Docs` and `{phase_key}/Audio`), matching the folders its plan creates.
- **Which phase is used:** the file's `stageKey` when recorded at upload; otherwise the phase that owns the file's recorded `statusKey` in the order's pinned workflow version. If neither resolves to a phase, new copies land at the order folder root rather than creating an `unphased` folder. Existing remote copies are never moved or deleted.

You can also override the destination folder in the workflow designer (**Storage folder**), either per upload or recording slot or as a workflow default. The available placeholders are `{customer_ref}`, `{order_ref}`, `{order_name}`, `{phase}`, `{slot}`, `{yyyy}` and `{mm}`. The designer shows an example path and refuses unsafe paths. Local storage remains the system of record, so a failed remote copy never blocks the customer.

SharePoint and OneDrive file sync and order folder provisioning are verified in automated tests against a local Microsoft Graph stand-in only, not against a live Microsoft 365 tenant.

SharePoint and OneDrive have their own naming rules, so ReadyPackets adjusts file and folder names automatically:

- **Characters:** `" * : < > ? |` become underscores. Leading and trailing spaces and trailing dots are removed.
- **Reserved names:** names such as `CON` or `desktop.ini` get an underscore.
- **Long names:** these are shortened with a short code, and the extension is kept.
- **Path length:** the full path, including the library address, the root folder and the file name, must stay within 400 characters. Otherwise the copy fails with "invalid input" before anything is written.
- **Existing files:** these are never overwritten. An identical file is reused, and a different file with the same name is saved as "name (1).ext", "name (2).ext" and so on.

The Copy log shows the final path.

From increment 11, the order's folders are created ahead of its files. See [Order folders in Microsoft 365](#order-folders-in-microsoft-365).

### Refunds

The **Refund** tab shows each captured payment, its provider (Stripe, Square or manual), the amount already refunded or reserved, and the amount still available to refund. Staff without `payments.refund` can review this but cannot submit refunds.

To issue a refund, you need an administrator account with `payments.refund` and fresh step-up verification. You also enter a written reason and an amount within the refundable balance, choose whether to notify the customer, and type `REFUND ORDER`.

- **Stripe and Square:** ReadyPackets saves the refund before it contacts the provider. If the result cannot be confirmed, the refund shows as **unknown**. ReadyPackets then checks the provider again in the background and never sends the refund a second time. An unknown result does not mean the refund failed. Do not issue another refund for that payment, in the portal or in the provider's dashboard, while it is unresolved.
- **Manual payments:** use **Record refund** only after you have refunded the customer outside ReadyPackets. Recording a refund does not move money.
- **Customer notice:** if you chose to notify the customer, the notice is queued only after the provider confirms the refund or a manual refund is recorded. Mail delivery status is tracked separately from refund status.
- **Referral rewards:** when an order's first paid invoice is refunded in full, any pending or approved referral reward tied to it goes back to manual review with the note `QUALIFYING_INVOICE_REFUNDED`.

### Acceptances

When a workflow has a policy gate, the customer, and everyone with access to the order, must accept the policy. The gate applies either before they can work on the order or before a named phase can be submitted. Until then they can read the order but cannot upload, record, answer questionnaires or submit a phase. The server refuses these, not just the page, and an acceptance cannot be reused on another order. Cancelling an order is never blocked by a gate. Staff and administrators are never gated.

The **Acceptances (n)** tab lists each record, for example "Signed by <name> using typed signature", with the time, policy and version. The source address is shown only to users with `sessions.read_all`, and viewing it is audited. Each record keeps a fingerprint (SHA-256) of the exact policy text that was shown, so you can prove which version was accepted. Open a record to print its receipt.

You add gates in the workflow designer: choose the policy, the gate point, the signature mode (checkbox or typed full name) and whether to ask again when the policy gets a new version. If it asks again, customers must accept the new text. No acceptance e-mail is sent.

## Cart suggestions

Open **Operations → Cart suggestions** (`/admin/carts/suggestions`). You need `carts.upsells.manage` (administrators). The design is set out in [ADR 0043](../adr/0043-cart-upsell.md). Full module notes are in the [cart administrator notes](../../server/modules/cart/ADMIN_GUIDE.md), and customer help is in [Suggestions in your cart](./CART_SUGGESTIONS_HELP.md).

### Switching it on

- **`feature.cart.upsell`** is off by default and needs **`feature.cart`**. Switch both in **Platform → Feature flags**; this needs step-up and is audited.
- While suggestions are off, customers never see them, but you can prepare offers in advance.
- **`cart.abandoned_ttl_hours`** (1–2160, default 72) sets when an inactive open cart expires. The hourly job `cart.abandoned.expire` marks those carts expired and records `cart.expired`.

### Offers

You can create, edit, activate, deactivate and delete two kinds of offer:

- **Add-on product**: an active catalogue product not yet in the cart.
- **Packet tier upgrade**: a higher-priced tier of a packet already in the cart. The customer sees the exact price difference.

For each offer, set:

- the trigger: **Any non-empty cart**, or **When specific products are in the cart**;
- an optional start and end;
- a priority from 1 to 1000, where lower numbers are shown first.

Up to 3 suggestions show per cart. When a cart is 1 or 2 packets short of the bundle rule (`orders.bundle_rule`), ReadyPackets also adds a bundle-completion suggestion at priority 50.

### Copy rules

The copy is plain text of at most 200 characters. HTML, countdown timers, pre-ticked boxes and confirm-shaming labels are not offered. Prices and eligibility are worked out on the server from the live catalogue, so withdrawn or repriced products drop out without breaking carts.

### Reporting

The page shows **Shown**, **Accepted** and **Dismissed** counts for each offer. An offer counts as shown at most once per cart.

### Open carts

**Operations → Open carts** (`/admin/carts`, `carts.read_all`) is read-only. Cart notes, billing details and applied codes are encrypted and never shown there.

## Discount codes

Open **Operations → Discount codes** (`/admin/promotions`). The pages are `/admin/promotions`, `/new`, `/redemptions`, `/:promotionId` and `/:promotionId/edit`, plus the public link landing page `/promo`. The design is set out in [ADR 0044](../adr/0044-discount-codes.md), and customer help is in [Using a discount code](./DISCOUNT_CODES_HELP.md).

### Who can do what

- Staff with `promotions.read` see the list, masked codes and redemptions.
- Administrators with `promotions.manage` can:
  - create, edit, pause, resume and revoke codes;
  - show codes and generate batches;
  - export CSV and release redemptions;
  - change the settings.
- Every change asks for your password and second factor again (step-up) and is recorded in the audit log.

### Switching it on

The **Discount codes** switch on the page (`feature.promotions`) is off by default. While it is off, no code can be applied anywhere, and existing orders keep their discounts.

Customers also need the cart on to enter a code in the cart and at checkout. See [Turning on discount codes](#turning-on-discount-codes) for both prerequisites and where the field appears.

### Creating a code

1. Choose **New discount code**.
2. Enter an internal name (seen by staff only) and the label customers see. The label must not be the code itself.
3. Choose a percentage, with an optional largest amount, or a fixed amount with its currency. The type cannot be changed later.
4. Choose what the code applies to (everything, products, tiers or packet sizes) and its conditions:
   - a minimum subtotal;
   - a start and end;
   - the total number of uses, and uses per customer (default 1);
   - first order only;
   - only certain customers or e-mail domains;
   - whether it combines with the bundle discount (otherwise the larger discount applies).
5. Choose how the code is made: your own code (6–32 letters, digits or hyphens), a generated code, or a batch of up to 5,000 single-use codes with an optional prefix of 1–12 letters or digits.

After creating it, copy the code or its link (`/promo#promo=<CODE>`). The code is in the part of the link after `#`, so it never reaches the server's access logs. Later, **Show code and link** reveals it again, and each reveal is audited.

### Largest discount per order

The **Largest discount per order** setting (`promotions.policy`, field `maxDiscountPercent`, default 50%) caps the bundle and code discounts together as a share of the subtotal, and a total is never negative. Changing it needs step-up.

### Pause, resume and revoke

Pause and resume can be undone. Revoke is permanent. Orders already placed always keep their discount.

### Abuse controls

- Every code check is rate limited. After 5 failed checks in 15 minutes, the account cannot check codes for 15 minutes, and a warning (`promotion.attempts_blocked`) goes to the audit log and the SIEM.
- Customers see the same message for every refusal: "This code cannot be applied."
- A verified e-mail is required.
- Staff and administrators cannot redeem codes for themselves.
- When staff create an order for a customer, eligibility is judged for that customer.
- Codes cannot be used through API v1.

### When a redemption is released

A code counts as used as soon as an order is placed with it. It is given back only when the order has been cancelled (it is in a cancel state of its workflow) and **all** of these are true:

- nothing has been paid for the order, not even part of an invoice;
- none of the order's invoices can still be paid (issued, open or partially paid);
- no online payment is waiting to be captured;
- no online payment was ever started for the order, including failed, cancelled or expired ones.

When an order is cancelled and all three hold, ReadyPackets releases the redemption automatically. After you have voided or settled the invoice by hand, an administrator can choose **Release** on the redemptions list. Release needs a reason of at least 5 characters, and the server checks the same rule and refuses otherwise. In every other case the redemption stays used, even after a refund, and the cancellation still goes ahead. To make it up to the customer, give them a new code.

### On invoices

Invoices (`/invoices/:invoiceId`, `/admin/invoices/:invoiceId` and the PDF) show **Bundle discount** and **Discount (<label>)** as separate lines, never the code. An invoice whose total is 0 is marked paid when it is issued, so no payment can be recorded against it. Server notes are in the [compliance section](../../server/modules/compliance/ADMIN_GUIDE_SECTION.md).

### Exports

The CSV exports of codes and redemptions are built by the server with formula-safe cells. They need step-up and are audited. Store them as secrets.

## Policy acceptances

Open **Billing & compliance → Policy acceptances** (`/admin/policy-acceptances`). Staff and administrators with `policies.acceptances.read` can view it, and it is always on. It is a read-only view of the recorded evidence; nothing here changes or deletes a record ([ADR 0045](../adr/0045-policy-acceptance-log-centre.md)). Times are shown in your time zone, with the exact UTC time alongside.

### Log

The log can be filtered by:

- customer name, e-mail or customer ID;
- policy and exact version;
- accepted date range;
- source (Registration, Order gate, Checkout, Re-acceptance, Imported historical, Order phase, Welcome wizard) and method (Tick box, Typed name);
- version status (Current or Superseded);
- order reference.

**View evidence** opens the full record. It includes the linked order (for order-gate acceptances), an address pseudonym, the correlation ID, the full SHA-256 content hash and the exact policy text accepted. Typed signer names are shown only to administrators with `policies.manage`; other viewers see **Encrypted**.

**Export CSV** needs `policies.acceptances.export` (administrators) and step-up. It downloads up to 5,000 matching records with formula characters neutralised, and is audited.

### Coverage

**Coverage** (`/admin/policy-acceptances/coverage`) shows, for each active policy that requires acceptance:

- the current version and when it was published;
- how many active customers have accepted it and how many are outstanding;
- the outstanding customers, with the last version each one accepted (or **Never accepted**).

### Policy updates

**Policy updates** (`/admin/policy-acceptances/updates`) lists every published version with:

- the publication time, the hash prefix and the change summary;
- the administrator who published it;
- how many customers have accepted it.

**Open exact text** shows the version on its own page (`/admin/policy-acceptances/versions/:versionId`), with **Print**.

### Customer profile: Policies tab

On a customer's page (`/admin/customers/:customerId`), the **Policies** tab shows:

- the status of each active policy: **Accepted — Current version**, **Update pending**, **Pending — Not yet accepted** or **Not required**;
- the customer's full acceptance history, with **View evidence** and links to the exact text of each version.

## Reports

Open **Overview → Reports** (`/admin/reports`). Reports are on by default ([ADR 0049](../adr/0049-reports.md)). Full notes are in the [reports console notes](../../client/src/features/reports/ADMIN_GUIDE_SECTION.md).

### Built-in reports

Staff and administrators with `reports.read` can run eight built-in reports: Orders, Customers, Referrals, Support tickets, Payments and discounts, Carts, Files and recordings, and Sign-ins and security.

- **Range.** Choose a preset (last 7, 30, 90 or 365 days) or UTC dates up to 732 days apart, and a time bucket (hour, day, week or month).
- **Comparison.** You can compare with the previous period.
- **Display.** Each panel has a plain-language summary, a chart and a **Chart / Table** switch, so every figure can be read as a table.
- **Personal fields.** Staff never see personal fields such as customer names, e-mails or countries; a note says when columns are hidden.

### Custom reports

Custom reports are for administrators with `reports.manage`. Choose **New custom report**.

1. **Dataset.** Pick one dataset from a fixed list; there is no free-form query.
2. **Mode.** Choose **Detail rows** (up to 20 columns) or **Group & aggregate** (up to 4 groupings and 6 totals: count, count distinct, sum, average, minimum, maximum).
3. **Filters.** Add up to 16 typed filters. Money is entered in minor units: `1250` is $12.50.
4. **Sort and display.** Add up to 4 sort rules and a screen row limit of up to 5,000. Then choose a table, bar, line or donut chart.
5. **Preview and save.** **Run preview**, then save as **Private** or **Shared**.
   - Every administrator can run and duplicate a shared report, but only its owner can edit or delete it.
   - A report that uses a field removed in a later release is marked **Needs update**.

### Export and limits

- **CSV export** needs `reports.export` (administrators) and step-up. It holds at most 100,000 rows or 16 MiB and is marked truncated when a cap is hit. Values that look like spreadsheet formulas are neutralised.
- **Run limits.** Each person can run one report at a time and up to 10 a minute. A run stops after 15 seconds; if that happens, narrow the range or add filters.
- **Audit.** Runs and exports are recorded as `report.run` and `report.exported`, with the report and filter fields but never the values. Changes to saved reports are recorded as `report.definition.*`. Run history is kept for 90 days.

## Security incidents

Open **Audit centre → Incidents** (`/admin/audit/incidents`). You need `security.incidents.read`. The design is in [ADR 0050](../adr/0050-signin-bans-backoff-correlation.md), and step-by-step help is in [Security incidents help](./SECURITY_INCIDENTS_HELP.md).

The portal correlates security events every minute and opens an incident when a rule's threshold is crossed. The rules cover:

- many failed sign-ins for one account;
- password spraying across accounts;
- credential stuffing;
- a successful sign-in after failures;
- repeated MFA denials;
- repeated rate limiting;
- ban evasion;
- a role change followed by an export.

### Working an incident

- **Open** an incident to see its severity, status, the number of accounts and addresses, the correlated events and a timeline.
- **Acknowledge** it. New evidence still joins it.
- **Close** it with a reason: resolved, false positive, duplicate or accepted risk. Later activity opens a new incident.
- **Ban IP address** (15 minutes, 1 hour, 1 day, 7 days or permanent, with a reason) or **End sessions** for the affected person.
  - Both need step-up and are audited.
  - The address is never shown; the server takes it from the events.
  - Release bans on **Protection → Bans** (`/admin/protection/bans`).
- **Ban this IP** is also offered in an audit event's details when the event recorded an address. This needs the firewall-manage permission.

### Correlation rules and bans

- **Correlation rules.** The **Correlation rules** card switches rules on or off and sets each rule's severity, threshold and window. This needs the firewall-manage permission and step-up. Severity rises one level at three times the threshold.
- **Automatic sign-in bans.** These are set on **Protection → Bans** (`/admin/protection/bans`). Back-off is set on **Protection → Rate limits** (`/admin/protection/rate-limits`).
- **Proxy warning.** If client addresses cannot be determined behind your proxy, a warning appears, and banning pauses until the trusted-proxy settings are fixed.
- **Break-glass.** A server command lists and clears bans without the web UI ([ADR 0050](../adr/0050-signin-bans-backoff-correlation.md)).
- **SIEM.** Incidents and bans are audit events (`security.incident.*`, `security.ban.*`), so SIEM and syslog receivers get them.

## Increment 07: phases, payments and sign-in

These features have detailed guides from the teams that built them. The summaries below give the rules you most need to know.

### Phases, review and progress

- **Phase editor.** On upgrade, the default workflow gets a phases draft derived from its statuses. Review it in **Workflows** (`/admin/workflows`) and publish it when ready. Running orders keep their version. See [Workflow phases, requirements and console order actions](../../server/modules/orders/ADMIN_GUIDE_WORKFLOW_RULES.md).
- **Statuses.** Add, rename, reorder, retire and restore statuses on `/admin/workflows/statuses`. A status that an open draft uses cannot be retired. Orders already in a retired status keep it.
- **Review and reopen.** See [Work with customer phases](../../server/modules/orders/questions/ADMIN_GUIDE.md). **Request changes** needs a note and keeps the phase locked. **Reopen phase** needs an administrator, a reason of 10–500 characters, a confirmation and step-up.
- **Progress.**
  - Each phase counts by its weight (1–100, default 1).
  - The bar stays at 99 or below until the order reaches a status in the `done` category.
  - It shows the higher of that value and any explicit completion update.
  - It goes down only when an administrator reopens a phase, and that is audited.
- **Phase actions.** See [Phase actions](../../server/modules/automations/ADMIN_GUIDE_PHASE_ACTIONS.md). A bundle runs only when a person previews and confirms it with step-up. Unattended rules never change an order's status.

### Downloading files as a ZIP

- **Who can download.** Customers and staff can download every current file of a phase they can see as one ZIP. Administrators can also download all files of an order. This needs a fresh identity check and is offered on the order's Files tab (from increment 28.1, the File library is a single flat list with **Phase** and **Uploaded by** columns; per-phase ZIP download sits in the toolbar above the list and the whole-order ZIP button stays in the panel header).
- **Limits.** Each archive holds at most 250 files and 500 MiB. It is built in the background, and the same person can download it for 30 minutes in the same session.
- **What it contains.** Placeholders, removed files and older versions are never included. Audio is the WebM/Opus copy, not the original.
- **If files change.** If files change after an archive is prepared, the download is refused and the archive must be prepared again.
- **Audit.** Every request, build, download and refusal is recorded in the audit log under the File category.

### Stripe setup

Use **Stripe setup** (`/admin/payments/setup`), described in [Hosted online payments](../../server/modules/payments/ADMIN_GUIDE.md).

- **Activation requirements.** All of these must be met for the current staged key and mode:
  - the Stripe egress preset is switched on;
  - **Test Stripe API** succeeded;
  - **Send self-test webhook** succeeded;
  - from 07.2, **Verify Checkout session creation** passed for the current key and mode. This is needed when switching to Stripe or changing the mode. A server already active on Stripe stays active after the upgrade, and the probe shows as a "Recommended check". Only a failed probe for the current key blocks it.
- **Activating.** You then confirm in a dialog. Live mode also needs the typed words `ACTIVATE LIVE PAYMENTS`.
- **Events.** Subscribe the nine events listed on the page.
- **Unmatched payments.** A paid session that carries portal metadata but matches no order raises a warning alert for staff.
- **Small amounts.** Card payments below Stripe's minimum charge still follow the small-totals setting.
- **From 07.2.** See [Getting card checkout active](#getting-card-checkout-active-increment-072).

### SAML single sign-on with Entra ID

Use **Single sign-on** (`/admin/sso`), described in [SAML 2.0 single sign-on with Microsoft Entra ID](./SSO_SAML_ENTRA.md).

- **Choosing an MFA mode:**
  - an upgraded existing configuration starts in `portal` mode;
  - `claim` is recommended for new setups;
  - `entra` hands MFA to Entra entirely. It needs the typed words `ENTRA MANAGES MFA`, and a Conditional Access policy requiring MFA is recommended.
- **Switching protocol.** Switching between OIDC and SAML disables SSO until you enable it again.
- **Not supported:** IdP-initiated sign-on, single logout and encrypted assertions.
- **Keep a way in.** Always keep at least one local administrator with MFA.

### Webhooks and the production pipeline

See [Webhooks administration](../integrations/WEBHOOKS_ADMIN_GUIDE.md) and [Production webhooks](../integrations/PRODUCTION_WEBHOOKS.md).

- **Auto-queue.** The P101 / P201 auto-queue is off by default, per workflow. P101 is queued when a real payment is recorded, either a Stripe webhook or a recorded manual payment. It is not queued when an administrator's status change only passes the payment phase. P201 is queued when the intake phase is submitted, after P101 was delivered.
- **Signing.** Production pipeline payload signing is off until you generate a secret. New webhook subscriptions are signed by default and start paused.
- **Retry and Redeliver.** **Retry** re-sends the same delivery record. **Redeliver** creates a new, linked record and needs step-up.

## Alerts

<!-- From jobs maintainer's D6 handoff; acknowledge and resolve checked in the lead's QA of 2026-11-25. -->

Operational alerts collect failures that need a person ([ADR 0058](../adr/0058-outbound-webhooks-and-operational-alerts.md)). They come from:

- phase action bundles and completion jobs;
- webhooks;
- Microsoft Graph and file sync;
- payments;
- certificate expiry.

Each failure raises one alert, not one per retry.

- **Dashboard.** The `/admin` dashboard counts open alerts by severity (warning, error, critical) and links to them.
- **Alerts page.** Open **Alerts** (`/admin/alerts`). Staff and administrators can read alerts with `ops.alerts.read` and filter them by severity, source and state. Staff and administrators with `ops.alerts.manage` can **Acknowledge** or **Resolve** an alert.
- **Audit and SIEM.** Alerts go to the audit trail and SIEM with safe codes only.
- **Waiting order reminders.** This card on `/admin/alerts` is for administrators only. It is **off** by default.
  - **Threshold.** The default is 48 hours (`orders.attention_alert_hours`), and you can set 1–8,760. Saving needs step-up.
  - **How it runs.** A daily sweep raises one staff warning per waiting episode, for orders awaiting staff review or a customer response. No e-mail goes to the customer.
  - **Switching it off** does not clear existing alerts; resolve those after review.

## Microsoft 365 file sync

<!-- From portable ops maintainer's D12 handoff. Lead QA 2026-11-25: covered by peer-reported tests against mocked Graph only; no real SharePoint site. -->

File sync copies order files from the portal to SharePoint, one way, phase by phase ([ADR 0061](../adr/0061-microsoft-365-file-sync.md)). The portal stays authoritative: nothing done in SharePoint changes the portal. Remote deletes and moves are never made, and files from before you switch sync on are not copied (no historical backfill).

### Setting it up

1. On **Storage connections**, add a dedicated **private SharePoint** connection. Prefer SharePoint with the `Sites.Selected` permission on a private, dedicated site. OneDrive needs tenant-wide application file permissions, so it is not recommended.
2. On **Integrations → Egress** (`/admin/integrations/egress`), switch on the **Graph** and **Graph upload** presets.
3. Run the ordinary read test and enable the connection. Then run the session-based **write check**. It proves the portal may write, without creating a file.
4. Open **File sync** (`/admin/storage/file-sync`, linked from Storage connections) and approve the destination explicitly. Approve it either for phase files, or as the only, restricted **Receipts** target.
5. In the workflow's phase editor, choose for each phase:
   - the document folder and audio folder (defaults `{phase_key}/Docs` and `{phase_key}/Audio`);
   - the originals, conversion staging and intake delivery targets.

   These selectors default to **off** ("Do not transfer").

### What goes to each target

- **Intake delivery** receives only customer-visible phase files that the portal has admitted, plus verified audio derivatives, and only when they are published. Nothing is sent when a phase is submitted.
  Admitted means the file passed the portal's byte and file-type checks, and the configured scanner if one is set up. The default production setup does not configure an external antivirus scanner.
- **Originals** receives staff-only files and originals that are still pending or not yet converted. These never go to intake delivery.

From increment 18, files for new orders land under `customers/<customer ID>/orders/<order reference>/<phase folder>`, the same folder that order files (Route A) use. No folder name contains the customer's name. Orders first exported before increment 18 keep their earlier folder, `CustomerName-CustomerID/OrderNumber/`, until an administrator switches them; see [Customer-ID folders](#customer-id-folders-increment-18). The order's folder is fixed when the order is first exported. From increment 11 the phase folders are created before any file arrives; see [Order folders in Microsoft 365](#order-folders-in-microsoft-365).

### Running and repairing

- **Uploads never fail because Graph is offline.** Copies wait and retry.
- **Resync.** **Dry run** first shows the count. Then queue a bounded resync of at most 100 existing failed or blocked items.
- **Uncertain uploads.** An upload whose outcome is unknown is inspected and reconciled, never replayed blindly.
- **Health and alerts.** Health shows the last success, the backlog and blocked items, and problems raise alerts on `/admin/alerts`. The order's **File sync** tab shows each file's role, destination and state.

## Increment 18: order flow, decision message and customer-ID folders

<!-- delivery maintainer (increment 18). Checked against the code at 438cd069 (files 083356eb, daba7a3b, 5aa2372f; orders ea82a514, 71eecfd5; client 711e9d48, 407d17e8, 7914dfa0, 6a2f8cac). Folder details are in "Customer-ID folders (increment 18)" above (storage, 321fd4fa). -->

### Customers removing their own files

Before a phase is submitted, a customer can remove a document or recording they uploaded themselves in that phase:
on the documents step, the audio step, the last step and the order's **Files** tab. The dialog is "Remove this file?"
with **Remove file** and **Keep file**.

- **Who and when.** Only the user who uploaded the file, and only while that user could still upload to the phase right
  now: the order's current phase, open or reopened, not submitted or locked; the order not locked, not under legal hold
  and not in the trash. A version chain is removed whole, and only if every version is that user's own; a converted
  recording goes with its original.
- **Not removable by customers.** Files from your team, deliverables, staff-only files, files uploaded by someone else,
  and files that were part of an earlier submission or review of the phase, also after **changes requested** or a
  reopen. The customer sees "Files from an earlier submission can only be removed by our team." Your team removes
  those with **Move to trash** as before.
- **Workflow formats.** Removal is offered only on orders bound to a format 3 workflow (phases with steps). Orders on
  format 1 or 2 workflows do not show **Remove**, and the server refuses it there (`STAGE_ACTION_OFF`).
- **Viewers.** A person the order is shared with as **Viewer** never sees **Remove**. A removal attempt on someone
  else's file is refused as not removable; on a file they uploaded earlier with more access it is refused as read-only
  (`GRANT_READ_ONLY`). Staff sessions never get **Remove** in the customer view; they use **Move to trash**.
- **Not found.** An unknown file, a file of another order or customer, an already removed file and an order in the
  trash all get the same "not found" answer, so the answer reveals nothing about other customers' files.
- **Limits.** 20 removals per user per minute (`RATE_LIMITED`), and per order at most **50 files or 2 GiB** removed by
  customers and not yet purged (`CUSTOMER_REMOVAL_LIMIT`). The customer then sees "You have removed the maximum number
  of files on this order. Please contact us if you need to remove more." The limit counts each file once (its latest
  removal) and only while it is still removed and not purged, so a restore followed by a second removal is not counted
  twice, and purged files no longer count.
- **What happens to the file.** It is soft-deleted under the normal file retention, so you can restore it within
  retention: on the order's **Files** tab in the console, tick **Include trash**; it shows **Removed by customer**.
  Download and playback links for it stop working. A copy already sent to SharePoint or OneDrive is not touched; the
  order's **SharePoint sync** tab lists it under **Removed by customer** as "Removed by customer after copy", or
  "Removed by customer; copy may exist" when the portal cannot tell. A copy that was waiting is not sent.
- **Audit.** `file.removed` with actor role customer and `removed_by: customer`, `external_copy_retained`
  (`true`, `false` or `unknown`) and the phase key, with counts of versions and derived files removed. No file names
  or paths.

### Removal records and retention

Each customer removal keeps a record: who removed which file on which order, the request key used to make a retry
safe, whether a cloud copy was kept, the size and the time (table `order_file_customer_removals`, migration `0016`).
The records are deleted:

- when the removed file's retention purge runs;
- when the order is permanently deleted;
- when the customer is erased, for that customer's records on every order.

A restored file keeps its record until the file itself is purged.

### Message when the customer's decision is needed

In the workflow designer, each phase has **Message when the customer's decision is needed**: plain text only (no HTML
or markdown), up to 1,000 characters. It replaces the default text inside the **Your decision is needed** notice,
which also lists the phase's files and links to **See all files for this order** (the order's **Files** tab, current
phase first).

- **New version needed.** The message applies only to orders bound to a workflow version that contains it. Publish a
  new workflow version; orders already in progress keep their version and the default text.
- **Where it is used.** Only on the order page, shown as text. Never in e-mails, notifications, push, the audit log or
  SIEM; workflow audits record counts only.
- **Workflow transfer format 5.** A transfer package that contains a decision message is written as format 5; other
  packages keep their earlier format. Import accepts formats 1 to 5. A package stamped 1 to 4 that contains a decision
  message is refused (`PACKAGE_INVALID`). An installation that only reads formats 1 to 4 refuses format 5
  (`PACKAGE_FORMAT_UNSUPPORTED`): upgrade it first. See [WORKFLOW_TRANSFER.md](WORKFLOW_TRANSFER.md).

### Phase steps and button wording

- **Steps.** In a format 3 phase the customer sees **Questions**, **Upload documents**, **Record or upload audio**, then
  one last step: **Review and accept** when the phase asks for an acknowledgement, otherwise **Review and submit**. The
  phase instructions and files from your team are at the top.
- **Button on the last step.** **Continue to the next phase** when the next phase opens straight away; **Submit phase
  N** with "Phase N+1 opens after our team has reviewed this phase." when a payment confirmation, team review or staff
  status change comes first. On the last phase the button also reads **Submit phase N**, with "This completes your
  order." when submitting completes the order (from increment 21; earlier versions said **Finish order**). Entry
  points read **Open phase N: <phase label>**.
- **What is still needed.** When a phase can't move on (`REQUIREMENTS_UNMET`), the customer sees what is missing: an
  alert with the missing uploads, documents and acknowledgements and buttons to their steps, and **Still needed before
  you continue** on the last step. Earlier versions showed nothing in this case.
- **Upload boxes.** A disabled upload box, for example on the staff order **Files** tab, keeps its hint text readable
  (AA contrast).
- **Format 1 and 2 workflows.** A transition label you wrote yourself is shown as written when the customer chooses
  between actions. When it is the only way forward, the customer sees the portal's wording instead (increment 21, see
  [Single way forward](#single-way-forward-system-wording)). Without a label, the button reads **Continue to the next
  phase**, or **Submit phase N** on the last phase.

### Customer-ID order folders

See [Customer-ID folders (increment 18)](#customer-id-folders-increment-18) for the folder layout, the reserved
customer-ID refusal and **Use customer-ID folders for existing orders**.

## Increment 19: step order in older-format workflows

Workflows in the old format with phases (format 2) now show their steps in flow order. In both old formats (1 and 2),
the next-phase name never points at Completed or Canceled; at the last working phase and once completed, the customer
saw **Finish order**, which increment 21 replaces with **Submit phase N**.
Existing orders whose progress was over-counted keep that percentage until their real progress passes it. Details and
edge cases: [UPGRADE.md, Increment 19](../operations/UPGRADE.md#increment-19-no-migration).

## Increment 21: order button, phase completion, restore, file versions and policies

<!-- Strings checked against feat/increment-21-policies-order-flow (client/src/ui/phases/PhaseForm.tsx,
orders/pages/workflows/{fields,RestoreVersionButton}.tsx, files/FileUploadPanel.tsx, compliance/admin/*.tsx,
server/modules/platform/settings.ts, shared/workflowStages.ts). Upgrade notes: ../operations/UPGRADE.md. -->

What changes on upgrade, including the change for orders already in progress, is in
[UPGRADE.md, Increment 21](../operations/UPGRADE.md#increment-21-migrations-0017-0018-and-0019).

### The customer's order button

Each customer order has one main button, on the **Orders** list, on the dashboard and in the order header: **Start
order**, **Continue order**, **Open order** or **View order**.

- **Start order** when the customer can act and has not started yet. Pressing it records the start (once; pressing it
  again changes nothing) and opens the current phase.
- **Continue order** once the customer has started and can act. Older orders count as started when the customer has
  submitted a phase, moved one on with Next, or made a status change. A customer who has only uploaded files may see
  **Start order** once.
- **Open order** while the order waits for your team or for payment. On a phase, the customer "can act" when they
  have Submit, Next or a status choice to make, even if the status is one your team is watching. Members of the order other than its owner, and staff, always
  see **Open order**, and only the owner can start the order.
- **View order** once the order is completed or canceled, for everyone.

The customer header no longer shows status buttons. The customer's status changes appear on the phase's last step,
or in a **Your next step** card when no phase is open. Cancel is a separate button at the bottom of the order
overview, with the usual confirmation.

### When a phase completes

In the workflow designer (format 3), **Phase completes** offers **When the customer submits**, **When the team moves
it on** and **When payment is confirmed**.

- **When the customer submits.** The customer's last step is always **Submit phase N**; **Next** is not offered.
  When a phase completes this way, or locks on submit, an **Acceptance** choice appears:
  - **A team member accepts it** (the default): the next phase stays closed until your team accepts the submission.
    When your team accepts, a single way on for the customer is taken automatically; with two or more customer
    choices, or one that completes the order, the customer picks.
  - **Accepted automatically when submitted**: the next phase opens straight away when the customer has exactly one
    way on into the next phase. If they have two or more choices (or one that completes the order), the phase is
    accepted and the customer picks in **Your decision is needed** ("When you're ready, choose one of the options
    below."). If they have none, the status waits for your team.
- **After the customer submits.** With **When the customer submits**, the progression control is labelled **After the
  customer submits** and offers **Don't lock the phase** or **Lock the phase**. Either way the customer can't change
  the phase after submitting.
- **Request changes.**
  - On a phase without a lock, **Request changes** reopens the phase for the customer in one step. They see your note
    ("Our team asked for changes. Update this phase and submit it again."), change it and submit again.
  - On a locked phase, **Request changes** never unlocks it. An administrator has to reopen it with **Reopen phase**,
    which asks for a reason and for you to confirm your identity again. Until then the order shows **Administrator
    reopen needed** on the **Orders** list, the phase shows "Waiting for an administrator to reopen this locked
    phase.", and the customer is told "Our team will reopen this phase so you can make the changes. You don't need
    to do anything until then."
  - Phases set up with **Submit and lock** before increment 21 behave on **Request changes** exactly as before.
- **An accept always stands.** If an agreement still to accept, an order acceptance, unavailable order checks or an
  unmet requirement stops the automatic move after an accept, the phase stays accepted, the status does not change
  and the customer is offered the way on. Any other error stops the whole submit or review, which can be tried again.
  Anything the customer still has to do first, such as accepting an acknowledgement on the status, is listed on
  their **Your decision is needed** screen under **Complete these items before continuing**; items only your team can
  finish show "Our team is finishing something before you can continue."
- **Automatic acceptance needs a way on.** Publishing is refused with "Phase 2 (Review): Automatic acceptance needs a
  status change the customer may make into the next phase." (with that phase's number and label) unless the customer may change the status from the phase's last status into
  the next phase.
- **Last phase.** The final phase never moves on by itself. The order waits for your team to close it, unless the
  customer may complete it themselves; then they see **Your decision is needed** with that choice and "This completes
  your order." under it (staff see "This completes the order."). Progress shows at most 99 % until the order is
  completed.
- **Older workflow versions** keep their behaviour. Only orders that start on a version you publish with the new
  option use it.
- **Customers can't skip your review.** On a phase your team reviews, a customer can't move the order out of the phase
  before the team accepts, on old versions too. Cancel stays available where the workflow allows it.
- **Where to put customer uploads and documents.** Place customer upload and document requirements on a status the
  customer works in before they submit the phase (for example the phase's first status), not on the review status
  after **Submit and lock**: those items are not shown to the customer while the phase is locked. An acknowledgement on
  the review status is shown (**Read and accept**).
- **Clearing an outstanding customer item.** Open the order in the console and go to the **Phases** tab. On a
  workflow without phases, choose **Waive** next to the item, enter a reason and confirm. On a phased workflow, select
  the current phase and choose **Accept submission**; the next step goes to the customer with the outstanding item
  shown.

### Restore this version

On a workflow's **Versions** page, each older version has **Restore this version**. The dialog (**Restore version N?**)
says: "This creates a new draft copied from version N. Nothing changes until you publish. Publishing creates a new
version used by new orders only; orders already started keep the version they started on." Restoring creates the
draft with the change note "Restored from version N" and opens it in the editor, whose header reads "Draft of a new
version (Restored from version N). Publishing creates a new version; existing orders keep theirs."

- Nothing changes until you publish the draft. Publishing asks you to confirm your identity again, re-checks the draft
  against today's rules and creates a new version number. Old versions are never edited.
- Orders stay on the version they started on; restoring and publishing never move them.
- Only versions of the same workflow can be restored, and not the current one.
- If the workflow already has a draft, the dialog says so and offers **Open the draft**. Finish or discard that draft
  first.

### Single way forward (system wording)

When a customer has exactly one way to move forward out of a phase, the button on the phase's last step uses the
portal's wording, not your label:

- **Continue to the next phase** when the next phase has something for the customer to do;
- **Submit phase N** when the next phase is your team's, with "Phase N+1 opens after our team has reviewed this
  phase.";
- **Submit phase N** with "This completes your order." when the step completes the order.

This applies to orders on older workflow versions too. Your stored labels are never rewritten: they still show when
the customer chooses between two or more actions (for example **Approve** or **Request changes**), when the single
action is not forward, in the **Your next step** card, and for staff. The editor warns, without blocking publishing,
when a customer action label contains "Finish order" or "Start phase".

### File versions the customer sees

- **Badges and buttons.** Each row on an order's **Files** tab shows **Visible to customer** or **Staff only**, with
  **Hide from customer** or **Show to customer** next to it.
- **An upload never takes away what the customer sees.** Only hiding, removing or **Show this version to the
  customer** changes the version a customer currently sees.
- **New version of a customer-visible file.** **Upload new version** and Word **Save as new version** ask "Which
  version should the customer see?":
  - **Show updated version to customer**: the new version is visible and the customer sees it.
  - **Keep original for customer**: the new version is saved as staff only and the customer keeps the version they
    had.
- **New version of a staff-only file.** **Upload new version** and Word **Save as new version** offer no choice. The
  new version stays staff only and the customer keeps the version they had (a customer who saw no version still sees
  none), so a staff-only document stays staff only through any number of edits. If someone hides a document while
  you are saving an edit, the new version stays hidden too.
- **Files that fill a requirement slot or task** offer no choice: customers always see the latest version, and the
  upload panel says "Task files always show customers the latest version, so this new version will be customer
  visible." While the customer can see the current version of a task file, a staff-only replacement is refused
  ("Task files always show customers the latest version. Upload it as customer visible, or hide the current version
  first."); once that version is hidden, a staff-only replacement is allowed.
- **Later.** **Show this version to the customer** in a row's menu shows that version instead. On a **Staff only**
  row the portal first asks **Show version N to the customer?** ("Make version N visible to the customer and show it
  to them? The customer will be able to see and download this version."); **Show to customer** makes the version
  visible and shows it in one step. The customer's version is marked **Shown to customer**.
- **What the customer gets.** Customers see only their version of a file, in lists, downloads, playback, archives,
  notifications and the public API. While an older version is kept for the customer, they cannot edit it or upload a
  new version of it; the portal tells them to contact your team.
- **Permissions.** Choosing or changing the customer's version needs the permission to change file visibility, as
  does a staff-only upload that replaces a customer-visible file. Copies already made to SharePoint or OneDrive are
  not changed.

### Policy centre: bulk add, stamped copies and Terms of Use

- **Add policies from files.** On **Policies** (`/admin/policies`), choose up to 50 `.docx`, `.md`, `.pdf` or `.txt`
  files at once (a 51st is refused). Each `.txt` or `.md` file may be up to 180,000 bytes and each `.docx` or `.pdf`
  up to 10 MB; after conversion each policy's text must stay within 180,000 bytes and all of them together within
  3 MB. The browser converts
  each file and shows a preview. Every file becomes a new draft; nothing is published. A file whose title gives the
  address (slug) of an existing policy is shown as **Already exists** and skipped unless you choose **Add as a new draft version**, so
  adding the same files again creates nothing new. Zip files are not accepted: unpack them first.
- **Stamped accepted copies.** **Save a stamped accepted copy for each customer** on a policy keeps a stamped copy for
  each new acceptance on the customer's account and in the welcome wizard. Per-order acknowledgements get no copy. The
  policy selected as the order agreement always gets copies; its page says so.
  - The copy holds the policy text as accepted and a signature block at the end: "Accepted and agreed", the company
    legal name (**Platform → Settings**, section **Compliance**, row **Company legal name**; default "Ready Packets
    Consulting LLC"), the
    customer's name, and the date and time in the business time zone and in UTC.
  - By default a typed signature must match the name on the customer's profile. The setting **Typed signature name
    check** (`compliance.signature_name_check`) has the modes `require` (the default), `warn` and `off`. If a customer
    adds a typed signature to an
    acceptance later, a second copy is written and the first is kept.
  - **Viewing.** Customers see their latest copy under **Policies** (**Your accepted copy**). On **Policy acceptances**
    (`/admin/policy-acceptances`), **View stamped copy** shows the latest copy, its **Copy fingerprint** and the list
    of earlier copies. Every opened copy is recorded in the audit log.
  - A copy that fails its integrity check is never shown. The portal records a security audit event and raises an
    operational alert with the source `compliance`.
  - Acceptances from before increment 21, and imported acceptances, show "No stamped copy: accepted before stamped
    copies were available." Erasing a customer erases the text of their copies and keeps the evidence.
  - **Print or save as PDF** uses the browser's print dialog and needs a current browser (Chrome or Edge 105+,
    Safari 15.4+, Firefox 121+).
- **Business time zone.** **Platform → Settings** (`/admin/settings`), section **General**, row **Business time zone** → **Edit**, pick the zone in **Edit Business time zone** and **Save** (you are asked to confirm your identity again). It sets the zone used on stamps (an IANA name such as America/New_York; default UTC).
  Copies keep
  the zone they were stamped with.
- **Terms of Use.** `/terms` shows the published policy with the slug `terms-of-use` (audience all or customers),
  from its effective date. Until one is published, the page shows the built-in text. Publishing any policy version
  asks you to confirm your identity again.
- **Policy text** (including the MNDA and the Terms of Use) is your content. Load it through the Policy Centre on your
  server; it is not part of the release.

### Customer menu

**Platform → Settings**, tab **Sign-in page** (`/admin/settings/presentation`), section **Customer menu** has one
switch per item and a preview; **Save customer menu** saves it. You can also get there from **Settings**, section
**Sign-in presentation**, row **Customer menu**, **Open Sign-in page**. Hiding an item only removes it from the menu,
the account menu and the phone bar; the page itself stays reachable by link. **My orders**, **Settings** and
**Security** show "Always shown" and cannot be hidden. **Messages** is hidden by default; switch it on here and
choose **Save customer menu** to show it again. The dashboard keeps its **Messages & support** card
(**Open messages**) either way. To turn a feature off
for real, use its feature switch.

## Increment 26: workflow clean-up, cloning, phase questions and folder switches

<!-- Strings checked against feat/increment-26-workflow-cleanup at ea765c73
(client/src/features/orders/pages/workflows/{WorkflowDesignerPage,RemoveStatusDialog,CloneWorkflowDialog,
RestoreVersionButton,WorkflowVersionsPage}.tsx, AdminWorkflowsPage.tsx, client/src/ui/phases/{PhaseForm,
PhaseQuestionsSection}.tsx, client/src/features/storage/phaseSlots.tsx, client/src/features/orders/stages/
{PhaseWizard,PhaseConsoleWork}.tsx; server/modules/orders/{workflows,questions,statusCatalog,workflowTransfer}.ts)
and docs/engineering/INCREMENT_26_CONTRACT.md (r2.5). Upgrade notes: ../operations/UPGRADE.md. -->

What changes on upgrade is in
[UPGRADE.md, Increment 26](../operations/UPGRADE.md#increment-26-migration-0022).

### Removing a status from a draft

You can remove a status from an open draft in one step. Published versions and existing orders are never changed.
Three places open the same confirmation, **Remove status "…"?**:

- the remove button on the status in the **Statuses** step;
- **Remove status** in the canvas properties panel, or the Delete key on a selected status;
- **Remove from workflow** in the **Statuses not used in any phase** card on the **Phases** tab (shown only when a
  status belongs to no phase).

The dialog lists every place the status is used: transitions, phases it belongs to, phase completion actions and
policy acceptance gates (named with their policy). When it is used, choose one:

- **Remap references to another status**: moves those references to the status you pick. Only statuses that keep the
  draft valid are offered. If the removed status was the Start status, the one you pick becomes the Start status; a
  final or canceled status cannot become the Start status.
- **Remove all references**: deletes those transitions and gates and takes the status out of its phase. This choice is
  not offered when the status is the only Start status or the only status of a phase.

A status that is not used anywhere is removed after a plain confirmation. The draft is then saved as usual, and any
problem the server finds is shown as it reports it.

On **Order statuses**, when **Retire** is blocked by open drafts, the names of up to 20 of those drafts now link
to them. You see the links only with the `workflows.manage` capability; other roles keep the count.

### Larger acceptance controls

In the phase editor, the acknowledgement message box is taller (6 lines, and you can drag it taller). The
**Acceptance** choice spans the full width, and each option (**A team member accepts it**, **Accepted automatically
when submitted**) is a whole-row target with a short description. Every checkbox and choice in the phase editor is
at least 44 px tall.

### Cloning workflows, drafts and versions

**Clone** makes a new, separate workflow as an unpublished draft. It is never set as the default and never
published by itself.

- **Workflows** list: **Clone** on each published workflow (pick the version when it has more than one) and on each
  open draft.
- **Versions** list and version page: **Clone as new workflow** on every version, including the current one.

The dialog suggests the source name followed by "(copy)", for example "Standard onboarding (copy)", and a matching
workflow key; you can change both. On success the new draft opens.

**Restore this version** is different: it makes a new draft of the same workflow, copied from that version, and
publishes nothing. It is not offered on the current version.

### Phase questions

In the phase editor, **Questions for this phase** holds up to 20 questions that are added to each order when the
phase becomes current. Example: "Which date suits you for the walk-through?".

- **Add question** adds a row and turns on **Answer questions** for the phase. While questions remain, the server
  refuses to save the phase with **Answer questions** off.
- Each question has a prompt in plain text (1 to 2,000 characters, with a counter; markup is refused), **Require an answer**, move up, move
  down and remove buttons. Its key is made for you, never changes when you edit the prompt, and is shown under
  **Advanced**.
- **Require an answer** stops the customer from submitting the phase until they answer. Staff can still move the
  order on.

How the questions reach orders:

- They are added once, when the phase becomes current on an order (on creation, import, a transition, a review that
  asks for changes, or a reopen), and only while the phase is open. Completed, canceled and locked phases receive
  nothing.
- Each question is added only once per order and phase. A question your team withdrew is not added again on reopen.
- Adding them sends no e-mail or notification of its own; the customer gets only the usual transition notice, if any.
- Orders keep the workflow version they started on, so editing the questions affects only orders on later versions.
- Your team can still ask up to 40 questions of its own on each phase, so a phase can show up to 60.
- Staff see **Workflow** next to questions the workflow added. Customers never see who asked.

Prompts are stored as written in the workflow. On an order they are stored encrypted, like other questions.

### Customer "Upload a response" button

When a phase lets the customer upload documents, **Your decision is needed** and **Changes requested** (on an open
or reopened phase) show **Upload a response**. It opens the phase's own upload panel, with the same file rules and
policy checks, and the file appears in the phase's file list straight away. The server decides when the button is
shown: the customer has write access, the order is not canceled, and the phase is the current one, open and not
locked. Your team keeps using the upload panel in the order console.

### Folder switches on a phase

On the phase's file settings, next to **Document folder** and **Audio folder**, are the switches **Create the
Document folder for each order** and **Create the Audio folder for each order**. Both are on by default.

- When a switch is off, that folder is not created when the order is saved. It is created the first time a file goes
  there.
- Turning a switch off never deletes folders on existing orders.
- The order's root folder is always created, and the **Default folders** in Storage still apply to the customer and
  order root folders.

### Workflow files (format 6)

A workflow that uses phase questions, or turns a folder switch off, exports as format version 6; others keep their
earlier version. See [Workflow export and import](WORKFLOW_TRANSFER.md#limits).

## Increment 07.1: ordering for customers and the portal switch

These changes are mostly in the web app. Server permissions are unchanged. Background is in the [session log of 2026-11-25](../session-logs/2026-11-25-session-01.md).

### Placing an order for a customer

1. Open the dialog in one of two ways:
   - in the console, open **Orders** (`/admin/orders`) and choose **New order for a customer**;
   - or go straight to `/admin/orders?new=1`.
   The dialog opens and the keyboard focus moves into it.
2. Pick the customer, enter a project name, and set a quantity for each product.
3. Optional:
   - enter a discount code (shown when discount codes are on). The code is checked for that customer, and is removed again if you change the customer or the items;
   - add a note for the customer.
4. Create the order. It appears in that customer's portal.

Closing the dialog removes `?new=1` from the address and returns focus to where you were.

You need the `orders.manage` capability. Staff and administrators who open **Create an order** or the cart in the customer portal see the panel "Orders are placed for a customer". Its **New order for a customer** button brings them here.

### Switching between the admin and customer portals

- **In the console**, choose **Customer portal**. It is in the top bar on medium and larger screens. On small screens it is the first item in the menu drawer.
- **In the customer portal**, choose **Admin portal** (administrators) or **Staff portal** (staff). It is in:
  - the top bar on medium and larger screens;
  - the menu drawer, as the first item;
  - the notice at the top of every page, which shows the button below medium width: "You are viewing the customer portal as {role}. Orders, carts and checkout belong to customer accounts." The notice cannot be dismissed, so you always know which portal you are in.
- **Landing page.** Staff and administrators who open `/` go to `/admin`, unless they chose the customer portal in this browser tab.
  - The choice is per tab and is not shared with other tabs.
  - It ends when you switch back or sign out.
- **Customers** never see the switch.

The switch changes only which screens you see. It grants nothing, and the server checks every request as before.

### Why admins cannot use the cart

Orders, carts and checkout belong to customer accounts. The server refuses them for staff and administrator accounts, on purpose: it keeps the people who run the portal separate from the people who buy through it (zero trust).

- In the customer portal, staff and administrators see a handoff panel instead of the order form, cart or checkout. This applies on `/orders/new`, `/cart`, `/cart/checkout`, `/checkout/return` and `/checkout/cancel`.
- No cart requests are made for them.
- The customer menu hides **Create an order** and **Cart** for them.
- To order on a customer's behalf, use [Placing an order for a customer](#placing-an-order-for-a-customer).
- To try the customer journey yourself, sign in with a separate customer account. A test customer is suitable.

### Turning on discount codes

Customers can enter a code in the cart and at checkout only when both of these are on:

1. **Discount codes** at **Operations → Discount codes** (`/admin/promotions`), in the **Settings** card (`feature.promotions`). It is off when shipped.
2. **Cart** at **Settings → Features** (`/admin/settings/features`, `feature.cart`).

Then:
- **In the cart.** The field is in the cart summary once the cart has at least one item. An empty cart shows "Have a discount code? Add an item first to apply it here or at checkout."
- **At checkout.** The field is also on the checkout page.
- **On the order form.** The Review step shows "Have a discount code? You can enter it in your cart and at checkout."
- **With the cart off.** The direct order form keeps its own code field on the Review step.
- **In the console.** The **New order for a customer** dialog shows the field whenever discount codes are on.

Create at least one active code ([Creating a code](#creating-a-code)). Otherwise every code entered is refused.

### Troubleshooting: a mail template editor link returns 404

On builds before 07.1, reloading or bookmarking a template editor whose key has a dot returned "Not found". An example is `/admin/email-templates/auth.password_reset`.
- **On older builds**, open the template from **E-mail templates** instead.
- **From 07.1**, such links work for built-in keys and `custom.<slug>` keys. Other paths with a file extension still return 404 by design.

### Troubleshooting: "You do not have permission to perform this action"

- **On older builds.** Before 07.1, an administrator or staff member in the customer portal saw this message on step 3 of **Create an order** or on the cart. This was the server refusing an order or cart for a staff account, as described in [Why admins cannot use the cart](#why-admins-cannot-use-the-cart).
- **Fix.** Use the console instead: `/admin/orders?new=1`. Or upgrade with the normal steps in [UPGRADE.md](../operations/UPGRADE.md); the commands are unchanged for 07.1. After the upgrade, the handoff panel replaces the message.
- **If a customer sees it**, check the following:
  - the account's role is **Customer**;
  - the account is not suspended;
  - the feature in use is on at `/admin/settings/features`.
  Then look up the request's correlation ID in the audit centre.

## E-mail branding

<!-- From INCREMENT_14_CONTRACT.md with A1–A7; code frozen at 51aa767. Page labels from recovery ops maintainer (27d2390, 8938525, 1f67536, ae295f3, b275b3e, bf6d054, 43df9c2, 51aa767), read against EmailBrandingPage.tsx; layout from UI foundation maintainer (fa99049); audit from audit maintainer (ae39969). -->

Every e-mail the portal sends uses the same company-branded layout: the ReadyPackets logo in a header band, the message in a white card, buttons in the accent colour, and a footer with the company name. This covers every message: sign-up and password e-mails, order and invoice notices, receipts, policy notices, automation e-mails, template tests and the connection tests on **E-mail delivery**. You do not have to edit any template, and subjects do not change.

Branding is **on after the upgrade**, with the brand defaults. You only need this page to change how it looks.

### Where

**Integrations → E-mail branding** (`/admin/email-branding`), also linked from **E-mail delivery**. You need `mail.manage`. The page says: "Apply the ReadyPackets logo, brand colours, font, and footer to every outgoing e-mail message." A badge shows **Branding on** or **Branding off**, and the header links to **E-mail delivery**, **E-mail templates** and **Send a test to me**.

**Save changes** asks you to verify it's you and shows "E-mail branding saved". Each change is recorded in the audit centre as `platform.setting.changed` for `jobs.mail.branding`. The entry says that the value changed and gives the setting's version; it does not record the old or new values or which options changed, so your footer note and support address never reach the audit log or your SIEM. To find these entries, open the audit centre and set **Area** to **E-mail branding** (it shows the last 30 days at most).

### The options

- **Company branding → Brand outgoing e-mails.** On by default. Turn it off only as a temporary fallback: messages are then sent as plain HTML without the header, accent styling or footer. While the switch is off in your unsaved changes, the page warns **Branding is turned off in this draft**.
- **Header and logo → Header style.**
  - **Dark navy header** (the default): a navy band with the light-on-dark logo. It holds its contrast in light and dark mail apps.
  - **Light white header**: a white band with the dark-on-light logo and a thin teal line under it.
  The logos are the approved brand files and cannot be recoloured or replaced here.
- **Header and logo → Logo delivery.**
  - **Link from portal** (the default): the smallest message. Mail apps that show remote images load the logo from your portal.
  - **Attach inline (CID)**: the logo travels inside the message and shows without contacting the portal. The page says it adds about 15 KB to each message.
  - **Wordmark text only**: no image; the band shows "ReadyPackets™" as text.
  With images blocked, the band still shows its colour and the name "ReadyPackets".

  The logo address is the same for every recipient and carries no message or recipient identifier. Even so, when the recipient's mail app loads it, the app makes a request to your portal that reveals the reader's IP address and details of the mail app. If you do not want that, choose **Attach inline (CID)** or **Wordmark text only**, and switch off **Load Inter from the portal for mail apps that support it**.
- **Accent colour.** Used for buttons and links. Type a six-digit colour such as `#137568` (the default) or choose one with the swatch. The page shows "Contrast against white: …:1" as you type. A colour below 4.5:1 is refused with "Choose a colour with at least 4.5:1 contrast against white." **Reset to brand colour** puts the default back.
- **Typography → Body and heading font.**
  - **Brand font stack (Inter)** (the default): Inter where the mail app supports it, otherwise Helvetica Neue, Helvetica or Arial.
  - **System sans-serif stack**: Helvetica Neue, Helvetica or Arial everywhere, with no web font.
  **Load Inter from the portal for mail apps that support it** applies to the brand stack only. Like the linked logo, the font address is the same for everyone, but loading it makes a request to your portal that reveals the reader's IP address and mail app. Turn it off to avoid font requests.
- **Footer.** The company name and the copyright line always appear. You choose:
  - **Show company tagline**;
  - **Show customer portal link**;
  - **Support e-mail address** (optional, shown as a link);
  - **Footer note** (optional, one line, up to 300 characters, with a counter).

  The footer shows, in this order:
  1. **Ready Packets Consulting LLC**;
  2. the tagline "Your Business, Professionally Packeted!™", if shown;
  3. your footer note, if set;
  4. "Questions? Email" and the support address as a link, if set;
  5. "Open the ReadyPackets portal", linking to the portal, if shown;
  6. "© <year> Ready Packets Consulting LLC. All rights reserved."
- **Portal address.** The layout uses the portal's public HTTPS address. On a test installation reached over plain `http://`, the band shows the wordmark text instead of a linked logo, no web font is loaded and there is no portal link; an inline logo still shows.

**Other buttons.**
- **Discard changes** asks "Discard unsaved changes?" (**Keep editing** or **Discard changes**).
- **Reset all to brand defaults** asks "Reset all to brand defaults?" and, with **Reset to brand defaults**, saves the defaults: dark navy header, linked logo, `#137568`, Inter, tagline and portal link on, no support address or footer note.
- Leaving with unsaved changes asks "Leave without saving?" (**Stay on page** or **Leave page**). While you have unsaved changes, the page reminds you that test messages use the saved branding.
- **Settings changed in another session.** If another administrator saves e-mail branding while you are editing, the page says so and your save is refused, so your older draft cannot overwrite their change. Choose **Discard changes** to load the latest settings, then make your changes again.
- **Stored branding settings need attention.** Shown if the saved setting cannot be read. Mail is sent in the plain layout until you save valid settings.

### What mail apps do

- **Fonts.** Apple Mail, iPhone Mail, Thunderbird and Samsung Email can show Inter. Gmail, Yahoo and Outlook show Helvetica or Arial instead. The layout is designed to look right either way.
- **Images.** Some apps block images until the reader allows them. With **Linked**, the band still reads as ReadyPackets. Loading a linked logo or the web font is a request to your portal (see **Logo delivery** above).
- **Dark mode.** Some apps recolour messages. The navy header holds up best in both modes.
- **Outlook for Windows.** It draws messages with Word's engine. The layout uses tables so it still lines up.
- **Plain text.** Every message also has a plain-text version. After the original text it gets a blank line, a `-- ` line and a short signature: the company name, then the tagline, your note, "Questions? Email" with the support address, and the portal address, as set on the page. The plain text has no copyright line.

### Preview and test

- **Live preview.** Shows your unsaved changes with example content for the synthetic customer Zeus Greene (`RPCUS-ZEUGREE-A1B2C3D4`, project `Ice Queen`).
  - **Sample message**: **Notice**, **Action button** or **Long update**.
  - **Preview width**: **Desktop (640 px)** or **Phone (360 px)**. On screens narrower than 768 px it starts at the phone width.
  - **Dark background framing** shows the message against a dark backdrop.
  - Tabs **Branded HTML** and **Plain text**; **Refresh preview** reloads it.
  - **Keyboard.** The preview can be reached with Tab and scrolled with the arrow keys. When it renews, the keyboard focus stays where it was.
  - The note under it says: "Gmail and Outlook do not load web fonts and will display Arial or Helvetica in place of Inter."
  - The preview is kept only briefly. When it has expired, the page shows **Preview expired** ("Refresh the preview to load a new frame."); choose **Refresh preview**.
  - If your step-up has expired, the page shows **Verification required for live preview**; choose **Verify identity**.
  - On the hosted demo, only the **Plain text** preview is shown, with the note "The styled preview is available on the installed portal."
- **Send a test to me.** Sends an example message with the saved settings to your own address, with the subject `[TEST] ReadyPackets e-mail branding`. The page confirms **Test e-mail queued** ("Queued using your saved e-mail branding settings."). Queued means the message has entered the outgoing queue, not that it was delivered. It goes only to your own verified address, needs a fresh step-up, is rate limited and is recorded in the audit centre as `mail.branding.test_sent` (queued, not delivered), with no content.
- **Behind a proxy.** The preview is kept for a short time in the web process that made it. If you run more than one web process behind a proxy, send all requests from one admin session to the same process, do not cache previews, and keep preview addresses out of proxy logs. See [Mail previews behind a proxy](../../deploy/README.md#mail-previews-behind-a-proxy). The shipped installations use one web process and need nothing.
- **E-mail templates.** **Preview with sample data** in the template editor shows the message inside your branding, with the note "Shown inside your active ReadyPackets e-mail branding (configure header, colours, font, and footer in E-mail branding)." When branding is off it says "E-mail branding is currently turned off; showing unbranded message HTML." Plain-text templates also get an **HTML preview** tab next to **Plain text**, with the note "Plain-text templates are delivered wrapped in your active ReadyPackets e-mail branding alongside the plain-text part (configure in E-mail branding)." The preview stays inert: scripts, link targets and network requests are disabled.

### If branding fails

Mail is never held back by branding. If a message cannot be branded, it is sent in the plain layout, exactly as before, and a warning `mail.branding.fallback` is logged with a reason code. It appears in the logs only; the mail centre does not mark the message. The log never holds the message text, the address or your footer note.

| Reason code | What it means |
| --- | --- |
| `MAIL_BRANDING_RENDER_FAILED` | The branded layout could not be built for this message. |
| `MAIL_BRANDING_TOO_LARGE` | The branded message would be larger than the mail size limit. |
| `MAIL_BRANDING_LOGO_UNAVAILABLE` | The embedded logo file could not be read; the linked logo is used instead. |
| `MAIL_BRANDING_SETTING_INVALID` | The saved branding setting could not be read. |

Each warning holds only the mail ID, the correlation ID, the template key and the reason code. Separately, if the mail logo file is missing when the portal starts, the log shows `mail.branding.assets_unavailable` with `MAIL_BRANDING_LOGO_UNAVAILABLE`; mail is still sent.

Check your messages after setting up branding with the go-live rows `EML-01` onward in the [go-live checklist](../operations/GO_LIVE_CHECKLIST.md#company-branded-e-mail).

## Welcome wizard

<!-- platform maintainer, increment 12. -->

The welcome wizard is a short series of screens that customers go through the first time they sign in, before they reach the portal. You build it yourself, starting from a blank canvas. It can show information slides, set up two-step verification (MFA), ask customers to accept your policies, such as the terms of service or refund policy, or an acceptance you write yourself, and run actions from the automation centre in the background. You can also choose to end the customer's session if they decline a policy.

The wizard is off after the upgrade, and nothing is built or published for you.

- **Where.** **Operations → Welcome wizard** (`/admin/onboarding`).
- **Who.** Administrators with `onboarding.manage`. Publishing a version and turning the wizard on or off each ask you to verify it's you.
- **Who goes through it.** Customers only. Staff and administrators are never asked, so an administrator can always sign in and switch it off.

### Building it

The page header reads **Welcome wizard**: "Build the guided setup flow customers see at sign-in. Customers see only published versions while Enabled is on." Badges beside it show **Enabled** or **Disabled**, **Published v{N}** or **Not published yet**, **Unsaved changes** or **Draft saved**, and "{N} issue(s) to fix" when the draft has problems.

The header also has the **Enabled** switch and four buttons:
- **Preview**;
- **Reset draft** (it asks "Reset welcome wizard draft?" first);
- **Save draft**. The draft is saved only when you choose it;
- **Publish**. While the draft is empty it says "Add at least one step before publishing the welcome wizard."

Customers see only published versions.

**Wizard settings.**
- **Welcome title.** Shown at the top of every wizard screen. It is required, up to 120 characters, and starts as "Welcome to ReadyPackets".
- **Who is asked.**
  - **All customers.** Existing and newly registered customer accounts are asked to complete the published wizard.
  - **New customers after first enabled.** Only customer accounts created at or after the moment the wizard is first turned on are asked.

**Tabs.**
- **Canvas.** A blank canvas: **Start** → **+ Add step** ("Choose a step in the panel to begin") → **Enter portal** ("Customer reaches their dashboard"). Pick a step type in the **Add a step** panel, then set it in the inspector on the right. The inspector has **Move up**, **Move down** and **Remove**, so nothing needs dragging. **Arrange steps** tidies the layout.
- **Steps.** The same steps as an ordered list, with **Move step N up**, **Move step N down** and **Remove step N** for keyboard users.
- **Versions.** Every published version. The columns are **Version** (marked **Current** or **Ask again**), **Audience**, **Change summary**, **Started**, **Completed**, **Declined** and **Published**. **Declined** counts the customers who are stopped at a declined policy of that version right now. A customer who declines and later accepts counts under **Completed**. Every decline is still kept in the acceptance and audit records. **View steps** shows a version. **Copy to draft** ("Copy version {N} to draft?") replaces the draft with it.

### Step types

A wizard has at most 20 steps.

| Step | What you set | What the customer sees |
| --- | --- | --- |
| **Information slide** (tag **Slide**) | **Slide title**, **Body text (safe Markdown)** (up to 8,000 characters), **Highlights (optional, up to 6)**, and **Continue button label** (default "Continue"). **Slide preview** shows the result. | A slide with the text and a button to continue. Links must start with `https:`. Images and video are not supported. See **Slides before two-step verification** below. |
| **Two-step verification** (tag **MFA**, at most one) | **Step title** (default "Set up two-step verification") and **Helper text (optional)** | The usual set-up screen inside the wizard: the QR code, the code check, then the recovery codes to save. A customer who already has MFA, or who signs in with Microsoft Entra, skips this step. |
| **Policy from Policy Centre** (tag **Policy**) | **Published policy**, **How the customer accepts** (**Checkbox ("I have read and agree")** or **Typed full-name signature**) and **If the customer declines** | The policy text, the acknowledgement, and **Accept** or **Decline** |
| **Custom acceptance** (tag **Custom**) | **Custom acceptance policy** (or **Create custom acceptance**), **How the customer accepts** and **If the customer declines** | The same as a policy screen |
| **Automation action** (tag **Action**, at most 10) | **Step label**, **When this step runs** (**After a step completes** with **Run after step**, or **When the customer finishes the wizard**), and 1 to 5 actions from the automation centre | Nothing. It runs in the background. |

**Order rule.** "Only information slides may appear before the two-step verification step." A policy, custom acceptance or automation step placed before it stops you publishing. That way nothing is accepted, declined or sent until the customer has a second factor.

**Slides before two-step verification.** Slides placed before the two-step verification step are the customer's introduction:
- **A customer who sets up two-step verification now** sees them first, before setting it up. Their links are shown as plain text until verification is complete. They are not shown again after set-up.
- **A customer who already has two-step verification** (set up earlier, or managed by Microsoft Entra) sees them right after signing in, as ordinary slides with working links. The step count still includes the two-step verification step, so it may jump, for example from "Step 1 of 5" to "Step 3 of 5".
- **Slides are for information only.** In rare cases a customer may not see a slide, or may see it twice, for example if they set up two-step verification from the **Security** page instead of the welcome screens. Anything a customer must confirm belongs in a policy or custom acceptance step, not in a slide.

**Policies from the Policy Centre.**
- **Published policy** lists published policies for customers or for everyone.
- **Browse Policy Centre (add multiple)** opens **Add Policy Centre steps**. Use **Filter policies**, tick several, and choose **Add {N} policy steps**; each becomes its own step.
- **Open the Policy Centre** opens `/admin/policies` in a new tab.
- If the policy itself requires a typed signature, **How the customer accepts** is locked to **Typed full-name signature**.
- The wizard always shows the policy's current published version. It never keeps a copy of the text.

**Custom acceptance.**
- **Create custom acceptance** opens a dialog with **Policy title**, **URL slug (optional)**, **Version label** (default "1.0"), **Content format** (**Safe Markdown** or **Plain text**), **Policy text** and **Require customers to type their full name**. **Import from file (.docx, .md, .pdf)** fills the text from a file, and **Preview formatted policy text** shows it.
- **Create and publish** needs `policies.manage` and step-up verification. It creates and publishes the first version in the Policy Centre as a policy of its own, with the audience **Customers**.
- On **Policies** (`/admin/policies`) and on its page (**Settings** → **Type**) it is marked **Custom acceptance**. The **Acceptance** column shows **Welcome wizard only** or **Welcome wizard, typed signature**; the policy's settings show **Welcome wizard only** or **Welcome wizard only, with typed signature**. Write new versions there, as for any policy.
- A custom acceptance is shown only in the wizard, when the customer reaches its step. It never appears on the public legal pages (`/legal`), at registration, on the customer's **Policies** page, in the portal-wide required-policy banner, in policy update e-mails, in order gates or in workflow phase pickers.
- Its acceptances appear in the policy acceptance log, like any other acceptance.

**Signing.** If the step or the policy asks for a typed name, the customer must type their full name. An earlier tick-box acceptance does not count for a step that asks for a typed name.

### Automation actions

An automation step runs actions from the automation centre for the customer, in the background. Nothing is sent while the customer waits.

- **Actions you can use.** Choose them in **Add an action** ("Choose an action…"). They are the actions that work without an order and hold no secret:
  - **Messaging: Send e-mail** (shown as **Messaging: Send e-mail template** when e-mail templates are set up);
  - **Messaging: Send in-app notification**;
  - **Operations: Create operational dashboard alert**;
  - **Support: Create support ticket**;
  - **Integrations: Enqueue workflow webhook**, to a saved webhook subscription only.
- **The customer as recipient.** The recipient **The customer** is the person going through the wizard. **Administrators** and **All staff** are also offered.
- **Preview actions** shows a dry run, "Dry-run preview (nothing is sent)", of what each action would do.
- **Actions not offered:**
  - direct webhook calls, whose signing secret cannot be stored in a wizard;
  - the production pipeline webhooks, which need an order;
  - order and storage actions.
- **Sent once.** Each action runs at most once per customer and wizard version, even if the customer goes back, double-clicks or signs in again.
- **Runs like other automations.** Each run appears in the automation centre's run history, with the usual rate limits. A rate limit never stops the customer.

**The main switch.** Wizard actions run only while the automation centre's main switch, **Enable automations engine** (Settings → Automations), is on.
- **When it is off,** the builder shows the banner **Automations are turned off for the portal**: "Wizard automation actions run only while the Automation Centre engine is switched on. Customers can still complete the wizard, and automation steps are recorded as skipped until you turn on Enable automations engine in Settings → Automations." It links to `/admin/automations`. Each automation step also shows **Automations are turned off**, saying the step "will be recorded as skipped (automations_disabled) until automations are turned back on", with **Open Automation Centre**.
- **The wizard still works.** Customers can still go through it. Their actions are skipped, and recorded as skipped with the reason `automations_disabled`.

**Rules that react to the wizard.** Ordinary automation-centre rules can use four new triggers: `onboarding.started`, `onboarding.step_completed`, `onboarding.completed` and `onboarding.declined`. For example, a rule on the declined trigger can open a support ticket or alert staff. The triggers carry the wizard version, the step, the policy and version, and whether the session was ended. They never carry the policy text, MFA material or the typed name.

Ending a session is never an automation action. It happens as part of the decline itself.

### Preview

**Preview** opens **Preview welcome wizard**: "Preview only: no policy acceptance is recorded, no automation action runs, and your administrator session stays signed in." It shows the draft with the live policy texts. Switch **Preview screen width** between **Desktop** and **Phone**.

### Publishing and "Ask again"

**Save draft** and **Publish** check the draft. Problems are listed at each step, and you cannot publish until they are fixed. The messages include:
- "Enter a welcome title." and "Enter a slide title.";
- "Add at least one customer-visible step.";
- "At most 20 steps may be added." and "At most 10 automation steps may be added.";
- "Only one MFA setup step may be included." and "Only informational slides may appear before the MFA setup step.";
- "Raw HTML is not allowed in welcome slides.", "Images and external embeds are not allowed in welcome slides." and "Slide links must use https:// URLs.";
- "Remove empty highlight items or enter text.";
- "Select a policy for this step." and "Selected policy is missing, retired, unpublished, or restricted to staff.";
- "Add at least one action to this automation step."

Two warnings do not stop you publishing: "This policy already appears in an earlier step." and "Automation Centre is currently turned off. Wizard automation steps will be skipped until it is turned on."

**Publish** opens **Publish welcome wizard version**. Enter a **Change summary** (required, up to 280 characters), choose whether to tick **Ask customers who already finished to go through it again**, then **Publish version** and verify it's you. You then see **Welcome wizard published**: "Version {N} of "{title}" is published.", with **View versions** and **Done**. The Versions tab marks such a version **Ask again**.
- **Unticked.** Customers who already completed an earlier version are not asked again. Only customers who have not completed the wizard see the new version.
- **Ticked.** Every customer in the audience goes through the new version at their next sign-in. Policies they have already accepted in the current version, and the same way of signing, are skipped, so they see only the slides and any acceptances still missing. Use this when a wizard-only policy has a new version.

A new version of a policy does not, by itself, reopen the wizard for customers who completed it. Policies that every customer must accept use the existing portal-wide re-acceptance. For policies used only in the wizard, publish again with the box ticked.

### Turning it on and off

The **Enabled** switch asks you to verify it's you, and takes effect on each customer's next request. Until a version is published it shows "Publish a version first". While the host setting `ONBOARDING_DISABLED` is on, it shows "Bypassed by ONBOARDING_DISABLED", and the page shows the banner **Bypassed by host break-glass setting**.
- **Turning it on** checks the published version again. It refuses if a policy it uses is no longer available.
- **Turning it off** stops the wizard for everyone at once. Customers in the middle of it go straight to the portal, provided nothing else is pending, and their progress is kept.

Progress also survives signing out, so a customer resumes where they stopped.

### What a decline does

Before declining, the customer is asked to confirm, and told the consequence in plain words. Each policy step chooses what happens next:

- **End the session** (the default). The customer confirms in "Decline and sign out?". The decline is recorded, and the customer is signed out on that device. They then see **You were signed out**: "You declined a policy that is needed to use the portal, so we signed you out. To come back, sign in again and accept the policy to finish setting up your account." Their other devices are not signed out, but they are still held at the wizard. At the next sign-in, the wizard resumes at the declined policy, and they can accept it then.
- **Stay.** The customer confirms in "Decline this policy?". The decline is recorded, and the customer stays on the policy screen with "You declined this policy. You can't continue until you accept it. You can accept at any time."

Each decline is recorded once per customer, policy version and wizard version. You can see declines in the audit centre under `policy.declined` and `onboarding.declined`.

A customer who closes the browser without choosing stays held at the wizard. They cannot reach any portal data, and the session ends by the normal idle timeout.

### What customers see

- **Layout.** Each screen fills the page, shows the wizard title (default "Welcome to ReadyPackets") and "Step n of m", and offers **Sign out** at all times.
- **Screens.**
  - Slides have **Continue**.
  - The MFA step is "Set up two-step verification".
  - Policy and custom acceptance screens are "Please read and accept", with "I have read and agree to <title> (version <n>)." and **Accept and continue** or **Decline**. A typed name is asked as "Type your full name to sign".
  - The last screen is "You're all set", with **Go to the portal**.
- **Changes while the customer is in the wizard.** If you publish while a customer is in the wizard, or a policy changes, they see a short note such as "Your setup was updated. You are now on the latest version." or "This policy was just updated. Please read the new version."
- **Back.** It is offered only onto an information slide.
- **Accessibility.** The screens work from 320 px wide, in light and dark themes, and with reduced motion, and they are designed and tested against WCAG 2.2 AA.
- **No analytics.** PostHog and Microsoft Clarity never load on the wizard pages.

### Avoiding lock-outs

- **Staff and administrators** are never asked. You can always sign in and switch the wizard off.
- **No acceptance is ever skipped.** If a policy the wizard uses becomes unavailable while the wizard is on, customers who reach that step see "We can't finish your setup right now", told to sign out and try again later, with **Sign out**. One alert, "Welcome wizard blocked by unavailable policy", is raised on `/admin/alerts` (source `onboarding`, code `ONBOARDING_POLICY_UNAVAILABLE`) for each wizard version and policy. Fix the policy, or switch the wizard off.
- **A policy in use cannot be retired.** A policy's page shows a **Used by the welcome wizard** box when the wizard uses it. It links to the welcome wizard page and lists the steps ("Steps: <labels>").
  - While the wizard is enabled and its published version uses the policy, **Retire policy**, clearing **Active**, or setting **Audience** to **Staff and admins** is refused (`POLICY_IN_USE_BY_WELCOME_WIZARD`): "This policy is used by the enabled welcome wizard. Remove it from the published welcome wizard or disable the welcome wizard before retiring it or restricting it to staff."
  - First publish a wizard version without it, or switch the wizard off.
  - If only the draft, or a wizard that is switched off, uses the policy, the change is allowed with a notice.
- **Check before you turn it on.** Use **Preview**, and walk through the wizard yourself with a synthetic customer account.
- **Server operators.** If no administrator can fix the wizard in the portal, the host setting `ONBOARDING_DISABLED=1` lets customers past the wizard step. Every other sign-in step still applies, and nothing is recorded or lost. Remove the setting once the wizard is fixed. See [BREAK_GLASS.md](../operations/BREAK_GLASS.md#temporarily-let-customers-past-the-welcome-wizard).

### Records

- **Policy acceptance log.** Acceptances from the wizard appear on **Policy acceptances** (`/admin/policy-acceptances`) and on the customer profile's **Policies** tab with the source **Welcome wizard**. Filter with **Source** → **Welcome wizard**; in **Export CSV** the `source` column is `onboarding`. A standard policy accepted in the wizard also counts for the portal-wide required-policy gate.
- **Audit centre.** The events are filterable, and are sent to SIEM or syslog when that is set up:
  - `onboarding.wizard.draft_saved`, `published`, `enabled` and `disabled`;
  - `onboarding.started`, `step_completed`, `completed` and `declined`;
  - `onboarding.session_ended`, `onboarding.step_blocked_unavailable`;
  - `onboarding.action_queued`, `action_skipped`, `action_completed` and `action_failed`;
  - `policy.declined`.

  They hold IDs, codes and counts only, never policy text, slide text or typed names, and carry the request's correlation ID.
- **Customer deletion.** Permanently deleting a customer deletes their wizard progress and declines. Their acceptances are kept, as before.

**Not in this increment:** wizards for staff, several wizards for different customer groups, images or video in slides, passkey set-up inside the wizard, and acceptance deadlines.

## Default order folders

<!-- From INCREMENT_13_CONTRACT.md with A1–A3. Labels and codes confirmed by the owners' commits listed in STATUS.md (increment 13). -->

You can choose a set of folders, with subfolders, that ReadyPackets creates in SharePoint or OneDrive for every order. For example, you can give each order a `Stage One` folder with `Notes`, `Drafts`, `Final` and `Review` inside it. These default folders are created alongside the folders your workflows already create for each phase.

- **Where.** **Integrations → Order folders** (`/admin/storage/order-folders`), just below **Storage connections**. The page reads: "Choose the default folders and subfolders created in Microsoft 365 inside each order's folder." A badge shows "{n} of 60 folders", and **Unsaved changes** while you have some.
- **Who.** Administrators with `storage.manage`. Saving the folders and starting folder creation for existing orders each ask you to verify it's you.
- **After the upgrade** the list is empty, so nothing changes until you add folders and save.

### Default folders

This is where you build the folder list: "Literal folder names created inside each order's folder, up to 4 levels deep and 60 folders in total." It starts with **No default folders yet**. At 60 folders, **Add folder** and **Add several at once** are turned off, with "You have 60 folders, the most allowed. Remove one to add another."

- **Add folder** adds a folder at the top level.
- Next to each folder:
  - **Rename** changes its name; choose **Done** when you have typed it;
  - **Add subfolder** adds a folder inside it;
  - **Move up** and **Move down** change its place in the list;
  - **Remove** takes it out of the list. If it has subfolders, you are asked "Remove "{name}" and {n} subfolder(s)?" and confirm with **Remove folders**.
- **Add several at once** opens a box, **Folder paths**, where you type one folder per line, with `/` between a folder and its subfolder. Blank lines are ignored. For example:

  ```text
  Stage One/Notes
  Stage One/Drafts
  Stage Two/Notes
  Stage Two/Final
  ```

  **Add folders** creates `Stage One` and `Stage Two`, each with its subfolders. A folder that is already in the list at the same level is reused, not repeated. If a line has a problem, you see **Fix these lines before adding folders**, "Nothing was added", and each bad line as "Line {n}: …". Nothing is added until every line is fixed. You can enter up to 200 lines.
- **Save changes** (at the bottom of the page) keeps your changes and asks you to verify it's you. It shows "Default order folders saved." Each save is kept as a new version.
  - **Nothing changed.** You see "No changes to save." and no new version is made.
  - **Someone else saved first.** You see **Default folders changed elsewhere**. Choose **Reload latest folders** and make your changes again.
  - **Problems in the list** stop the save until they are fixed: **Fix folder names before saving**, "{n} folder name(s) need attention. The first one is selected above."
- **Discard changes** asks "Discard unsaved changes?" and puts the list back as it was saved. If you leave the page with unsaved changes, you are asked "Leave without saving?" first.

**Rules for folder names.** Problems are shown next to the folder as you type.
- **Size.** Up to 80 characters.
- **Not allowed:**
  - a name that is empty, `.` or `..`, starts or ends with a space, or ends with a full stop;
  - any of the characters `/ \ % # : " < > ? * | { }`, and invisible or control characters;
  - names that Windows or SharePoint reserve, in any case: device names such as `CON` or `LPT1` (also with an extension, such as `con.txt`), `.lock`, `desktop.ini`, a name starting with `~$`, and any name containing `_vti_`.
- **No repeats.** Two folders in the same place cannot have the same name, even with different upper or lower case, because SharePoint treats `Notes` and `notes` as the same folder.
- **Depth and number.** At most 4 levels (a folder, its subfolder, and two more levels), and at most 60 folders in total.
- **Plain names only.** Order details such as `{order_ref}` cannot be used in these names.
- **Long paths.** Keep names short. If the connection's root folder plus a folder's full path inside the order would be longer than 320 characters, that folder is skipped and counted on the order page. This is the portal's own cautious limit: Microsoft 365 also counts the site and library name, which the portal does not know, so a shorter path can still be refused. When Microsoft 365 refuses a path as too long, the destination shows **Could not create** with `PROVIDER_PATH_TOO_LONG`, and it is not retried by itself. Shorten the names or the connection's root folder, then choose **Create folders now**.
- **`Forms` at the top.** A top-level default folder named `Forms` (in any case) can be saved, but it is skipped when folders are created, because SharePoint libraries use that name for themselves.

**Removing a folder.** The page always shows **Existing Microsoft 365 folders are never deleted**: "Removing a folder here does not delete anything in Microsoft 365. Folders already created stay where they are." Removing a folder only stops it being created for orders from then on. To get rid of a folder that already exists, delete it in SharePoint yourself.

### Where folders are created

"Choose which Microsoft 365 connections receive the default order folders."

- **Always included.** Connections assigned to order files are marked **Included for every order**.
- **Connections a workflow phase sends files to** are marked **Included for orders whose workflow phase selects it**.
- **Extra destinations (up to 5).** Tick **Create default folders for every order on {connection}** to create the order folders there for every order, including on a phase connection. Saving approves that connection exactly as it is set up now.
  - It must pass the same checks as a connection assigned to order files: enabled, SharePoint or OneDrive, and ready for order files. Otherwise the save is refused (`ORDER_FOLDER_TEMPLATE_DESTINATION_INVALID`).
  - **Folders only.** A ticked connection only gets folders. No file is ever copied to it because of this.
  - **Configured location.** Under each connection, a **Configured location** block, "As entered on Storage connections.", shows where it points before you approve it:
    - SharePoint: **Site**, **Library** and **Root folder**;
    - OneDrive: **Account**, **Drive** and **Root folder**.
    **Root folder** shows "Drive root" when no folder is set, and a field shows "Not recorded" when that detail was not saved with the connection. When nothing can be shown, it says "Location details are not available. Open Storage connections to check it." These are the names typed on **Storage connections**; the portal does not yet show the site and library as Microsoft 365 reports them.
  - **Approve again after a change.** If someone later points the connection at another site, library or folder, it stops receiving folders. The page then says: "This connection now points to the location shown below. Check it, then tick it to approve creating folders there." If the connection is not ready for order files, it says instead: "This connection now points to the location shown below, and it is not ready yet. Open Storage connections, then tick it to approve creating folders there." It starts unticked, so saving other changes does not approve it by accident. Folder creation that was already waiting never writes to the old or the new place in the meantime.
  - **Changed while you were editing.** If the connection changes while you have the page open, saving shows **Storage connection changed**: "This connection changed while you were editing. Check it and tick it again to approve it." Your folder changes are kept (`ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED`). If the new location cannot be loaded, the message adds "Select Try again to load the updated connection before approving it." with a **Try again** button.
  - **Untick to stop.** Untick it and save to stop folder creation there. Folder creation already waiting for it stops too; nothing more is written there on the strength of the old approval.
  - A connection that is disabled or removed is simply left out.
- **Nothing selected.** If no connection would receive the folders, you see **No storage connection will receive folders**, with a pointer to **Storage connections**.

**Inside each order's folder.** The page says: "Inside each order's folder, for example customers/RPCUS-ZEUGREE-A1B2C3D4/orders/RP-000123 — a workflow's own storage folder setting changes this." So `Stage One/Notes` becomes `customers/RPCUS-A1B2CJJG5/orders/RP-000123/Stage One/Notes`. On phase file sync connections they go inside the order's folder there, next to the phase folders.

**Keep `{order_ref}` in the workflow's storage folder.** The order's own folder is found from the workflow's **Default storage folder**: the part before `{phase}`, which must contain `{order_ref}`. `{order_name}` is not enough, because names can repeat. Use the safe pattern `customers/{customer_ref}/orders/{order_ref}/{phase}`. The order reference must also fit in a folder name unchanged; if it would be shortened or altered, it counts as missing. If a workflow's storage folder has no `{order_ref}` there:
- **Connections assigned to order files** get no default folders for orders on that workflow. Their phase folders are created as before.
- **Ticked connections** get nothing at all for those orders, so a newly approved library never receives folders that several orders would share.
- The order page says so in a plain sentence, and **Folders your workflows create** marks the workflow **Default folders skipped**.

### Existing orders

Saving the folder list does not touch existing orders by itself. They get the new folders the next time they change, or when someone chooses **Create folders now** on the order page. To bring them all in line now, use the section **Create folders for existing orders**:

1. Under **Orders to include**, choose **Open orders** (orders that have not reached a completed or cancelled status) or **All orders** (every live order, including completed ones). Each choice shows how many orders it includes.
2. Choose **Create folders for existing orders**, then **Start folder run** in "Create default folders for {n} … order(s)?", and verify it's you.
3. The page shows **Running** and "Scanned {scanned} order(s) · queued folder updates for {staged} order(s)." When it ends you see **Folder run completed**.

- **Which orders.** The orders that exist when you start. Orders created afterwards get their folders the usual way. Orders in the trash are left out. Each order is queued at most once per run, and orders already up to date are passed over without contacting Microsoft 365.
- **Save first.** While you have unsaved changes the section shows **Save or discard your changes first** and cannot be started.
- **Changing the list during a run.** You can always save the folder list, even during a run. The run then stops with **Stopped because default folders changed**: start again to apply the new folders (`TEMPLATE_CHANGED`).
- **Cancel run** stops the run from queuing more orders. It does not ask you to verify it's you. You see **Folder run cancelled**; folders already queued are still created (`ORDER_FOLDERS_BULK_CANCELED`).
- **Steady pace.** The run works in small batches, at most 12 orders a minute, and pauses by itself while Microsoft 365 is busy. A large run can take hours.
- **If it stops.** A run that makes no progress for 6 hours shows **Folder run stalled** (`BULK_STALLED`): check **Storage connections** and start again when ready. An unexpected error ends the run as failed (`ORDER_FOLDERS_BULK_FAILED`).
- **One run at a time.** Starting a second run while one is in progress is refused (`ORDER_FOLDERS_BULK_RUNNING`).
- **Pace on a standard install.** The portal runs one background worker, which handles at most two jobs at once. That keeps the load on Microsoft 365 low; it is also why a large run takes time.

### Folders your workflows create

This read-only list shows each published workflow with its **Order folder base**, and a table of **Phase**, **Documents folder** and **Audio folder** ("Not configured" when empty). Use it to keep names consistent. It needs `storage.manage` and access to the workflow designer. A workflow whose storage folder has no `{order_ref}` before `{phase}` is marked **Default folders skipped**, with **No per-order folder in workflow path**.

- **Matching names.** If a default folder has the same name and place as a phase folder, for example `intake/Docs`, it is the same folder. It is created once, and files copied for that phase land in it.
- **Different names.** A default folder with a different name is a separate, empty folder. Files never go into default folders by themselves: they still go where the phase's folder settings send them.
- **Changing a phase folder.** Edit it in the workflow designer and publish a new version. Orders already on an older version keep their folders.

### On the order page

The order's **Folders in Microsoft 365** section (on the **SharePoint sync** or **File sync** tab) gains:
- **Show planned folders (n)** for each destination (it becomes **Hide planned folders (n)** when open). Only administrators with `storage.manage` see it. Inside, a note says: "These are the folders the portal will create here, not a confirmation that they exist. Each path starts at this connection's folder." Other staff do not see this list.
- the route "Order folders only: the folders are created here, no files are copied" for a connection ticked under **Where folders are created**;
- when the workflow's storage folder setting has no folder for each order, the sentence "The default folders were skipped here: the workflow's storage folder setting has no folder for each order (it needs {order_ref} before {phase}). Change the folder setting in the workflow to create them." On a connection ticked only for order folders, it says instead: "No folders are created here: the workflow's storage folder setting has no folder for each order (it needs {order_ref} before {phase}). Change the folder setting in the workflow to create them."
- the reason `PROVIDER_PATH_TOO_LONG`, shown as "A folder path is too long for Microsoft 365. Shorten the connection's folder, the workflow's folder setting or the default folder names, then choose Create folders now."

### What is never done

- **Nothing is deleted, renamed or moved in Microsoft 365.** Removing or renaming a folder in the list does not change folders that already exist. A renamed folder is created with its new name next time, and the old one stays.
- **Something else in the way.** If a file or a shortcut already has a folder's name in SharePoint, that folder is not created, and the destination shows a reason. Nothing is renamed or followed.
- **Files are not moved** into the default folders.
- **Dropbox and Google Drive** are not covered.
- **Earlier versions of the list** are kept, but cannot yet be restored from the page.

### Records

- **Audit centre** (category **integration**): `storage.order_folder_template.updated` when the list is saved, with counts only (version, folders, added, removed, extra destinations); `storage.order_folders.bulk_requested`, with the scope and how many orders were eligible, then `bulk_completed`, `bulk_canceled` or `bulk_failed`, with how many orders were checked and queued.
- **No folder names** are written to the audit log, the logs, alerts or background jobs; only fixed codes and counts. Folder name fields on the page are hidden from PostHog and Microsoft Clarity recordings.
- Each order's folder creation is recorded as before (`storage.order_folders.attempted`, `completed`, `failed`).

This feature was tested against a local stand-in for Microsoft Graph only. It has not been verified against a real Microsoft 365 tenant.

## Order folders in Microsoft 365

<!-- platform maintainer, increment 11. Job, audit, alert and reason codes from portable ops maintainer (744eb1c, bcfd4ec); screen labels from UI foundation maintainer (0a434d5, fb2a689); orders rules from orders maintainer (9bd24b0, 36c24ef). Tested against a local fake Microsoft Graph only; not verified against a real Microsoft 365 tenant. -->

When an order is synced to SharePoint or OneDrive, ReadyPackets now creates that order's folders ahead of its files. The folders are the ones set in the order's workflow, and any that are missing are created. Before increment 11, a folder appeared only when the first file was copied into it. So an order could show a single sub-folder, `unphased`, and nothing for its phases.

### When folders are created

Folders are created in the background, a few moments after:
- an order is created;
- an order changes: it is edited, moves to another status, gets a new reference, is reassigned to another customer, or is locked;
- an order is restored from the trash;
- someone chooses **Create folders now** on the order page.

This happens only when the order has a Microsoft 365 destination:
- a **SharePoint** or **OneDrive** connection assigned to order files on **Storage connections**;
- or a file sync destination selected in one of the phases of the order's workflow version.
- or, from increment 13, a connection ticked under **Where folders are created** on **Integrations → Order folders** (see [Default order folders](#default-order-folders)).

Other storage kinds are not covered. Object stores have no folders, and Dropbox and Google Drive have not been tested.

If nothing about the order's folders has changed since the last time, nothing is sent to Microsoft 365.

### Which folders are created

The folder names come from the workflow version the order is bound to. Changing the workflow later does not change the folders of orders already on an older version.

- **Order files (a SharePoint or OneDrive connection assigned to order files).**
  - The path is the workflow's **Default storage folder**. If it is not set, the path is `customers/{customer_ref}/orders/{order_ref}/{phase}`.
  - One folder is created for each phase of the workflow, with `{phase}` replaced by that phase's folder:
    - **Workflows with phases:** the phase's **Document folder** for documents, and its **Audio folder** for audio and video. The defaults are `{phase_key}/Docs` and `{phase_key}/Audio`, where `{phase_key}` is the phase's permanent key. A folder setting such as `intake/Docs` creates both levels.
    - **Older workflows without phases:** the folder is the status's phase label, or its staff label when it has no phase label. These orders keep the paths they already use.
  - **Upload and recording slots.** If a slot has its own **Storage folder**, its folder is created too.
  - **Folders that depend on the file.** A part that depends on the file itself, such as `{slot}`, `{yyyy}` or `{mm}`, is not created in advance, and neither is anything after it. Those folders are made when the file is copied.
- **Microsoft 365 file sync (phases chosen per destination).**
  - For each phase that sends files to a destination (Originals, Conversion staging or Intake delivery), the phase's **Document folder** and **Audio folder** are created inside the order's folder: `customers/<customer ID>/orders/<order reference>/` for new orders, or the earlier `CustomerName-CustomerID/OrderNumber/` for orders not yet switched (see [Customer-ID folders](#customer-id-folders-increment-18)).
  - From increment 18, a phase gets folders only in the tree that receives its files. A phase that sends its files by phase file sync no longer also gets an empty folder on a connection assigned to order files. A connection ticked only under **Where folders are created** still gets the full set of folders for every phase.
  - A phase left on **Do not transfer** gets no folders.

**Limits.**
- A path has at most 8 folder levels.
- At most 80 folders are created per order and destination, counted below the connection's root folder. Every level counts, so `intake/Docs` is two folders. A parent shared by several phases counts once, and names that differ only in upper or lower case count as one.
- A folder that breaks a limit, or has a name that is not allowed, is skipped and counted on the order page. The other folders are still created.
- **Keep `{order_ref}` in the path.** If a workflow's **Default storage folder**, or a slot's **Storage folder**, has no `{order_ref}` segment, every order on that workflow shares the same folders. The designer warns: "Orders on this workflow will share folders because the path has no {order_ref}. Add {order_ref} to keep each order in its own folder." (`WORKFLOW_FOLDER_SHARED`). A safe pattern is `customers/{customer_ref}/orders/{order_ref}/{phase}`, with `{order_ref}` as its own folder level.
- In the workflow designer, a workflow with phases whose **Default storage folder** plus its longest phase folder is deeper than 8 levels shows a problem at **Storage folder**. Fix it before publishing. For example: "Default storage folder: with the Document folder of phase “Intake” in place of {phase}, the path has 9 parts; use at most 8. Shorten the default storage folder or that phase folder."

**Hints in the designer.** The phase editor says "The Document and Audio folders are created for each order as soon as the order is saved, if they do not exist yet. They are never deleted." The workflow's **Storage folder** says "{phase} becomes the phase's folder: for workflows whose phases have their own folders, the phase's Document or Audio folder; otherwise the phase name. Missing folders are created when an order is saved." In both cases this applies only when the order has a Microsoft 365 destination, and the folders appear a few moments later.

### Where files land when no phase matches

Files are copied into their phase's folder:
- by the phase (`stageKey`) recorded when the file was uploaded;
- else by the phase that owns the file's recorded `statusKey` in the order's pinned workflow version.

From increment 15, when neither resolves to a phase, new copies land at the order folder root rather than creating a new `unphased` folder:
- **Workflows with phases:** a status not placed in any phase lands at the order folder root.
- **Older workflows whose statuses have no phase labels:** each status is its own phase, except canceled and other end statuses that are not the normal completion, which land at the order folder root.
- **Older workflows with phase labels:** statuses are grouped by their phase label, and a status without a label is its own phase, so canceled gets its own folder there.

Any `unphased` folder created before increment 15 stays where it is, with its files.

### What is never done

- **Files stay where they are.** Existing files are not moved, including files already in an `unphased` folder.
- **Nothing is deleted or renamed in Microsoft 365, ever.** An existing folder is reused and left as it is.
- **Earlier copies keep their path.** A copy that was already recorded keeps its target path, so a retry goes where it first went.
- **Do not transfer** still means no automatic copy of that phase's files.
- **Permanently deleting an order or a customer** removes the portal's record of the order's folders, including any earlier folder path recorded by the switch below. The folders and files in Microsoft 365 are left in place.

### Customer-ID folders (increment 18)

Before increment 18, phase file sync put an order's files under a top folder made of the customer's display name and an internal ID, while a second, empty tree `customers/<customer ID>/orders/<order reference>` was created for the order files route. From increment 18 there is one tree per order and connection.

- **New orders** use `customers/<customer ID>/orders/<order reference>`, or the order folder of the workflow's **Default storage folder** (the part before `{phase}`) when that part uses only `{customer_ref}`, `{order_ref}` and fixed text. Any other placeholder there, such as `{order_name}`, is not used for the order's own folder: that order uses the default `customers/<customer ID>/orders/<order reference>` for phase file sync, while order files still follow the workflow's storage folder. Keep the default pattern to have one tree.
- **The customer ID is the folder name, exactly.** It uses the customer ID recorded on the order (see [Customer IDs](#customer-ids-increment-16)). If the ID can't be used as a folder name in Microsoft 365 unchanged, for example a reserved name such as `CON`, `PRN`, `AUX`, `NUL`, `COM1` or `LPT1`, no folder is built and the copy is refused. The order's **SharePoint sync** tab says: "Not copied: this customer's ID can't be used as a folder name in Microsoft 365 (for example CON or NUL). Give the customer a different customer ID, then select Copy now." New or changed customer IDs with such names are refused.
- **Depth.** The default order folder already uses 4 of the 8 folder levels, so a phase's **Document folder** or **Audio folder** can have at most 4 levels.
- **Existing orders keep their folder.** An order first exported before increment 18 keeps `CustomerName-CustomerID/OrderNumber/` for later copies, so its files are not split. On the order's next change the portal stops creating, on the order files connection, folders for phases that send their files by phase file sync. Nothing is queued for all orders at upgrade, and only missing folders are ever created.

**Switching existing orders.** On **Integrations → Order folders**, the card **Customer-ID order folders** shows how many orders use customer-ID folders and how many remain on earlier folders. Administrators with `storage.manage` can choose **Use customer-ID folders for existing orders**:

1. The dialog **Use customer-ID folders for existing orders?** says: "Later copies go to customers/<customer ID>/orders/<order reference>. Files already copied stay where they are; nothing is moved or deleted."
2. Choose **Switch existing orders** and verify it's you. The orders are switched in the background, 100 at a time. A copy that was waiting but not yet sent goes to the new folder.
3. **View earlier folder paths** lists, 50 at a time, the earlier folder of each switched order, so you can tidy Microsoft 365 by hand. It needs a fresh verification, and the list is cleared when you close it.

- **Left as they are.** Orders whose customer account is not active (including permanently deleted customers), whose customer ID can't be a folder name, or that moved to another customer since their folder was fixed. They are counted as skipped.
- **Recorded.** The audit event `storage.file_sync.root_layout_switched` with counts only (earlier folders found, switched, skipped). Earlier paths are stored encrypted, never written to logs or the audit log, and not included in portable exports.
- **Nothing in Microsoft 365 is moved, renamed or deleted**, before or after the switch.

### Existing orders

An existing order gets its folders the next time it changes. To create them sooner, open the order and choose **Create folders now**. From increment 13, **Integrations → Order folders** can also create them for all existing orders at once; see [Default order folders](#default-order-folders).

### On the order page

Open the order in the console. On its **SharePoint sync** tab (called **File sync** when no SharePoint or OneDrive connection is assigned to order files), **Folders in Microsoft 365** shows:
- each destination and its route: "Order files: every file of this order is copied here", or "Phase file sync: files of the phases that send to this destination";
- the state, **Waiting to create**, **Folders ready**, **Could not create** or **Blocked**, with the reason in plain words when it is not ready. An unknown code shows "The folders could not be created. Choose Create folders now to try again.";
- the number of folders, and how many were skipped;
- when it last changed.

You need `orders.read_all` to see the section.

**Create folders now** asks for the folders to be created again. It answers "Folder creation started for N destination(s). This list updates when it finishes.", or "Nothing to create: no Microsoft 365 destination applies to this order." It also restores a folder that someone deleted in SharePoint. It needs `files.manage`, and is rate limited. Each use is recorded in the audit log.

### Open SharePoint folder (increment 19)

Staff and administrators can open an order's folder in Microsoft 365 straight from the order page.

- **Where.** In the order header (the main folder only), and on the order's **SharePoint sync** tab next to **Open Copy log** and on each destination under **Folders in Microsoft 365**. When the order has more than one folder, the header shows **See all folders on the SharePoint sync tab**. Folder-only libraries (**Where folders are created**) appear on the tab only, labelled "(folders only)". Nothing is shown to customers.
- **Who.** Administrators and staff with both `orders.read_all` and `files.manage`, signed in with MFA completed.
- **How.**
  1. Choose **Find SharePoint folder** (**Find OneDrive folder** for OneDrive). The portal asks Microsoft 365 for the folder's own address, which takes a moment ("Finding folder…").
  2. The button becomes the link **Open SharePoint folder**, which opens in a new tab.
  3. The link lasts 5 minutes, or until you leave the page.
- **Which folder.** The order's own folder, not a phase folder. Order files and folder-only libraries use the part of the workflow's storage folder before `{phase}`. Phase file sync uses the order's customer-ID folder, or for older orders `CustomerName-CustomerID/OrderNumber`. If the storage folder has no `{order_ref}` before `{phase}`, there is no order folder to open.
- **Access.** Opens in Microsoft 365. You need your own access to this library; the portal does not share it. The portal never creates sharing links or changes permissions.
- **Privacy.** The folder address shows the customer ID, or for older orders the customer's name. It stays in your browser history and in Microsoft 365's own access logs. The portal doesn't store it, doesn't write it to its logs or audit log, and keeps the portal's address out of the request to Microsoft 365.
- **Recorded.** Each use is in the audit log as `storage.order_folder.link_issued`, with the route, library kind and, on failure, the reason. It never holds the address or the folder path.
- **Limits.** 30 a minute per person, and 30 a minute per connection. When Microsoft 365 asks the portal to slow down, the button shows "Microsoft 365 is busy. Try again in N seconds."

When the link can't be made, the reason shows next to the button:

| Message | What to do |
| --- | --- |
| The order's folder hasn't been created in Microsoft 365 yet. | Wait for **Folders ready**, or choose **Create folders now**. |
| This workflow's storage folder has no folder for each order, so there is no order folder to open. | Add `{order_ref}` before `{phase}` in the workflow's storage folder. |
| No folder can be built for this order. | Check the customer's account and customer ID. |
| The folder wasn't found in Microsoft 365. It may have been moved, renamed or deleted there. | **Create folders now** makes a new, empty folder at the planned place; nothing is moved. |
| The portal's Microsoft 365 connection can no longer read this library. | Check the connection on **Storage connections** (`/admin/storage`). |
| Microsoft 365 returned an address the portal doesn't trust, so it isn't shown. | Check the connection's site and library. Tenants outside `sharepoint.com` (for example government clouds) aren't supported. |
| Microsoft 365 couldn't be reached. | Try again later. |

Upgrade notes for this change: [UPGRADE.md, Increment 19](../operations/UPGRADE.md#increment-19-no-migration). The
audit event is listed for SIEM rules in the same place.

### Troubleshooting

- **Folder creation never blocks a file.** A file copy still creates its own folders when it runs.
- **Temporary errors** are retried automatically, up to 5 times, waiting as long as Microsoft asks (up to 24 hours).
- **After a lasting failure, nothing retries by itself** while the order stays the same. Fix the cause, then choose **Create folders now**. A later change to the order also queues a new attempt.
- **The connection's root folder must exist.** Folders are created only inside the root folder configured on the connection, and the root itself is never created. If someone deleted it in SharePoint, the destination shows **Could not create** (`PROVIDER_FAILED`) and an alert is raised. Ordinary file copies are not affected. Recreate the root folder, or correct it on **Storage connections**, then choose **Create folders now**.
- **Lasting errors** set the state to failed or blocked with a reason code, and raise one alert on `/admin/alerts` (source `file_sync`): "Microsoft 365 order folders could not be created". The alert clears when the folders are created.
- **Audit centre.** Each attempt is recorded under the category **integration** as `storage.order_folders.attempted`, `completed` or `failed`. A request from the button is recorded as `storage.order_folders.requested`. These entries hold only IDs, counts and reason codes.

<!-- Reason codes and states confirmed by portable ops maintainer. -->

`PROVIDER_RETRY` is shown while the state is still pending. `PROVIDER_FAILED` means failed. The other four codes mean blocked: something in the portal has to change first.

| Reason code | What it means | What to do |
| --- | --- | --- |
| `ORDER_NOT_LIVE` | The order is in the trash or was permanently deleted, so nothing is created. | Nothing, if that is intended. After a restore, the folders are created again. |
| `DESTINATION_INACTIVE` | The SharePoint or OneDrive connection is disabled, or no longer assigned to order files, or no longer approved or selected for the phase. | Re-enable or re-approve the destination on **Storage connections** or **File sync**, then choose **Create folders now**. |
| `PLAN_CHANGED` | The order or its destination changed while the folders were being created. | Usually nothing: a new attempt is queued for the new folders. If it stays, choose **Create folders now**. |
| `INVALID_FOLDER_PLAN` | No folder in the plan could be used, because they are too deep or have names that are not allowed. | Fix **Default storage folder** or the phase's **Document folder** and **Audio folder** in the workflow designer, and publish a new version. Existing orders keep their version. |
| `PROVIDER_RETRY` | Microsoft 365 was busy or could not be reached, and another try is waiting. | Wait. Retries are automatic. |
| `PROVIDER_PATH_TOO_LONG` | A folder path is too long for Microsoft 365 (increment 13). Failed, not retried by itself. | Shorten the connection's folder, the workflow's folder setting or the default folder names, then choose **Create folders now**. |
| `PROVIDER_FAILED` | Microsoft 365 refused, the retries ran out, or the connection's root folder no longer exists. | Check that the root folder exists, run the connection's read test and write check, and check the **Graph** egress presets. Then choose **Create folders now**. It is not retried by itself. |

This feature was tested against a local stand-in for Microsoft Graph only. It has not been verified against a real Microsoft 365 tenant.

## Increment 10: status colours and policy acknowledgement on a phase (draft)

<!-- DRAFT by platform maintainer. -->

### Status colours

Statuses are managed on the **Order statuses** page (`/admin/workflows/statuses`, needs `orders.statuses.manage`). Open it from **Workflows** with the header action **Statuses and colours**. Everything that existed before still works there: **Add status**, **Edit**, **Move up** and **Move down**, **Retire** and **Restore**, the staff label, customer label, permanent key, category, default attention and **Badge tone**.

- **Badge colour.** The Add and Edit dialogs now have **Badge colour** under **Badge tone**. Choose one of 12 named colours, or **Automatic (from the tone)**, which keeps the colour that the tone gives today:
  - Slate, Blue, Indigo, Purple, Pink, Red;
  - Orange, Amber, Lime, Green, Teal, Brown.
  **Preview** shows the badge as it will look.
- **Named colours only.** There is no free colour code. Every named colour is designed to meet contrast rules in light and dark themes, and the badge always keeps its icon and text, so colour is never the only cue.
- **Colour is for display only.** The tone still decides the icon, the e-mail wording and the API `tone`. Filters, attention and categories ignore the colour.
- **Where the colour shows.** Status badges on the customer and console order lists and pages, status history, the pipeline widget, the workflow list, the designer, version pages, status selects, reports that show a badge, and the phase **set status** pickers.

**What changes at once, and what needs a new version.**
- **Colour.** A colour set on **Statuses and colours** applies at once to orders of every workflow, including older workflows without phases, unless that workflow set its own colour for the status.
- **Labels.** New labels apply at once on workflows with phases. Workflows without phases keep their own labels until you publish a new version.

**A colour for one workflow only.** In the workflow designer, the status form has the same colour picker with the hint "Leave on Automatic to follow the colour set on the Order statuses page", and a **Manage shared statuses** link, which opens in a new tab. A colour chosen here is stored in the draft and applies to orders on the version you publish.

**Transfer.**
- **Workflow export.** A workflow export is written in format 4 only when it uses a status colour or a phase policy. Otherwise it stays in the earlier format. Installations older than increment 10 refuse format 4 files, so upgrade the receiving installation first.
- **Import.** Older files without colours import as before. A file with an unknown colour name is refused, with a message at the field.
- **Business archives.** Portable business archives carry no shared status colour. Set colours again on the receiving installation.
- **API v1.** Order status data includes `status.tone` and `status.color`. `color` is `null` for **Automatic**.

**Audit.** `order.status_catalog.created` and `order.status_catalog.updated` record the colour, or `none` for **Automatic**.

### Policy acknowledgement on a phase

A phase that ends with **Submit and lock** can ask the customer to acknowledge something before submitting. Edit the phase in the workflow designer: **Phases** → the phase → **Customer submission acknowledgement**.

- **Acknowledgement policy:** **None**, **Optional** or **Required**.
- **What the customer acknowledges** (when not **None**):
  - **A note you write.** This is the earlier behaviour, in the **Acknowledgement message** field. If the note is left blank, the standard lock warning is used. The counter shows "N of 2,000 characters".
  - **A policy from the policy centre.**
  - **Both, the policy and a note.**
- **Policy.** Choose from the published policies shown to customers (**Choose a policy**). Each is listed as "<title> (version N)". **Open the policy centre** opens it in a new tab. If none is published yet, the editor says "No customer-facing policy is published yet. Publish one in the policy centre first."
- **How the customer signs:** **Tick a box** or **Type their full name**.
- **Which version is accepted.** The customer always accepts the version that is published when they submit. Each acceptance is recorded in the policy acceptance log.
- **On a phase that uses Next.** The acknowledgement is asked only on **Submit and lock** phases. The editor says: "The customer is asked to acknowledge only when a phase uses Submit and lock. This phase uses Next, so nothing is asked until you change Customer progression below."

**Publishing checks.** A draft cannot be published while:
- a phase asks for a policy but none is chosen (`STAGE_ACK_POLICY_REQUIRED`);
- the chosen policy is no longer an active document for customers or everyone with a published portal version (`STAGE_ACK_POLICY_UNAVAILABLE`). The phase editor shows it as "<title> (not available)", with the error "This policy is no longer available to customers. Choose a published policy."

**What the customer sees.** In **Review and accept** and in the submit dialog, the customer sees:
- the policy title, version and effective date;
- the full text in a scrollable region, with the link **Open in Policies & Agreements (opens in a new tab)**;
- the note, when the phase uses both;
- a checkbox for each item, and the name field when typed names are asked for.

After submitting, the locked phase shows "You accepted <title>, version N on <date>" with **View receipt**.

**When the policy is unavailable.**
- **Required.** If the policy becomes unavailable on a required phase, the customer cannot submit and sees "This phase cannot be submitted right now. Our team has been told." An operational alert, "Policy for phase <phase> of workflow <name> is not available", is raised once per workflow version and phase. It has the source `stage_bundle` and the reason `PHASE_POLICY_UNAVAILABLE`. Restore the policy or make it customer-facing again, or change the workflow and publish a new version.
- **Optional.** On an optional phase, the policy part is left out and the phase submits.

**When the text changes.** If the policy is updated while the customer has the page open, their submission is refused with "The policy was updated. Please read the current text and accept again." The new text is shown and the tick is cleared, so they accept what they actually read.

**Reopening a phase.** When a phase is reopened, the customer is asked again on the next submit. If the policy version has not changed, the existing acceptance is reused and no second record is created.

**Where the evidence is.**
- **Console phase panel.** The **Acknowledgement** block is marked **Recorded** or **Not yet given**. Its rows are **What was asked**, **Note**, **What was accepted**, **By**, **When**, **Policy version** and **Receipt** (**Open the acceptance receipt**).
- **Order Acceptances tab.** Phase acceptances show "Phase: <name>" in the **Step** column.
- **Policy acceptance log.** Phase acceptances have the source **Order phase** (filter and badge) and show "Phase: <name>" in the list. The **Acceptance evidence record** dialog has a **Phase** row, and the CSV export adds a `phase_name` column after `order_reference`. Each record holds:
  - the policy version and a SHA-256 hash of the exact text shown;
  - the signature mode, and the typed name (encrypted);
  - the time and the source address (encrypted);
  - the browser and the request ID.
- **Policy page** (`/admin/policies/:documentId`). The **Used by workflow phases** card lists **Workflow**, **Phase**, **Mode** (**Required** or **Optional**) and **Version / status** ("Published v<N>", linking to the workflow's versions, or "Draft", linking to the draft). With none, it says "No workflow phases use this policy."
- **Retiring or restricting a policy.** Policies cannot be moved to the trash or unpublished; published versions never change. **Retire policy** (or **Restore policy**) opens "Retire <title>?". That dialog, and **Policy settings** when you clear **Active** or set **Audience** to **Staff and admins**, show a **Used by published workflow phases** warning naming each workflow and phase: "Customers cannot submit required phases while this policy is unavailable."

**Transfer.** Workflow export and import map a phase's policy in the same way as acceptance gates. Portable business archives keep a phase acknowledgement only as sealed history of the order. It is not displayed and not mapped to a policy on the receiving installation.

Staff cannot accept on a customer's behalf. Only the order's owner can accept a phase policy; people the order is shared with cannot.

#### Worked example (synthetic data)

The project `Ice Queen`, ordered by the synthetic customer Zeus Greene (`RPCUS-A1B2CJJG5`), uses a workflow whose **Document review** phase ends with **Submit and lock**.

1. In the policy centre, publish a customer-facing policy titled `Document Handling Policy`. Say it is at version 3.
2. In **Workflows**, open a draft of the workflow. Go to **Phases** → **Document review** → **Customer submission acknowledgement**.
3. Set **Acknowledgement policy** to **Required**, and **What the customer acknowledges** to **Both, the policy and a note**.
4. Choose `Document Handling Policy` as the policy, and set **How the customer signs** to **Type their full name**.
5. Write the note: `I confirm the uploaded documents are complete and current.`
6. Publish the draft. Orders bound to the new version use the acknowledgement; older orders keep their version.
7. Zeus Greene opens the order and reaches **Review and accept**. He sees the policy text, ticks "I have read and accept Document Handling Policy, version 3", ticks the note's checkbox, types `Zeus Greene` and submits.
8. The locked phase shows "You accepted Document Handling Policy, version 3 on <date>".
9. In the console, the order's **Acknowledgement** block shows **Recorded**, and its **Acceptances** tab shows "Phase: Document review". The policy acceptance log lists it with the source **Order phase**, the order reference and **Document review**.

If the policy were updated to version 4 before Zeus submitted, his submission would be refused, version 4 would be shown, and he would accept version 4.

## Increment 09: Trash centre (draft)

<!-- DRAFT by platform maintainer from INCREMENT_09_CONTRACT.md D2. Settings, states and job name confirmed by recovery ops maintainer; storage copies by files maintainer. PENDING-OWNER audit maintainer, orders maintainer, identity maintainer: screen labels. -->

The Trash centre is at **Administration → Trash** (`/admin/trash`). It has an **Orders** tab and a **Customers** tab. Only administrators can use it:

| Permission | Allows |
| --- | --- |
| `trash.read` | Seeing the Trash centre |
| `trash.manage` | **Move to trash**, **Restore** and **Undo** |
| `trash.purge` | **Delete permanently**, with a fresh two-step check |
| `trash.retention.manage` | Changing the retention settings, with a fresh two-step check |

Every row shows:
- the item, and the owner's customer ID;
- who moved it and when;
- the reason;
- the date it will be deleted permanently;
- its state: **In trash**, **Deleting**, or **Failed — retry available**.

You can filter by text, date range, who moved it, and items due within a number of days. You can sort the rows, page through them, and restore or delete several at once. On a phone, rows become cards.

### Moving to trash and restoring

- **Orders.** Use **Move to trash** on the order page or the order list row, or (increment 28.2) tick checkboxes on `/admin/orders` (up to 100 loaded rows) and choose **Move selected to trash** to move several orders in one confirmed batch.
  - Moving the first order of a project also moves the packets added to it later (increment 08), in the same batch.
  - An addition can be moved and restored on its own, but it cannot be restored while the first order is in the trash.
  - In a bulk move, orders on legal hold or already in the trash are skipped per item without stopping the rest, and the result banner lists every skipped order with its reason and a direct link to the Trash centre.
  - Administrators with `trash.read` also see a **Trash** button (with the live item count) in the `/admin/orders` header alongside the Operations sidebar link.
- **Customers.** Use **Move to trash** on the customer's page. Only customer accounts can be moved; staff and administrator accounts cannot. The button is disabled, with the visible reason "Suspend this account first", until the account is **suspended**.
  - Moving a customer revokes all of their sessions and pending links, and moves **all of their orders** in the same batch.
  - Their e-mail address stays reserved while the account is in the trash.
- **The dialog** names the item and says what moves with it. It shows the date the item will be deleted permanently under the current retention setting, or "kept until an administrator deletes it". You can add an optional reason of up to 200 characters.
- **Payments.** Moving to trash never refunds anything and never changes anything at Stripe, apart from cancelling the order's open checkout attempts. The dialog says so when the order has payments.
- **Undo.** After moving an item, a message with **Undo** appears and you return to the list.
- **While an item is in the trash,** it disappears from every list, search, picker, count, report, dashboard, customer export, notification, reminder, automation and e-mail, and from the public API (404).
  - A direct link shows the ordinary "not found" page, exactly as if the item never existed.
  - The order's unpaid invoices are hidden from the customer and cannot be paid. Paid invoices and receipts stay available.
- **Restore** brings back the item and everything moved with it in the same batch. On `/admin/trash`, you can restore a single row with **Restore** or tick up to 100 rows on the current page and choose **Restore selected** to restore several orders (or customer accounts) in one confirmed batch.
  - A customer comes back **suspended**. Reactivate the account separately.
  - An order whose customer is in the trash cannot be restored alone: "Restore the customer account first".
  - If something has changed in the meantime, the restore is refused with a plain explanation and nothing is half-restored. For example, the project may now have the same packet in another live order.
- **Numbers are never reused.** Order numbers and customer IDs are never reused, even after a permanent deletion.

### Legal hold

An order on **legal hold** is protected from the trash:
- it cannot be moved to the trash or deleted permanently, by an administrator, by a customer cascade or by the clean-up job. The answer is "Release the legal hold first." (`ORDER_ON_LEGAL_HOLD`);
- a customer who owns an order on legal hold cannot be moved to the trash or deleted permanently either;
- an order placed on hold while it is already in the trash stays there. The clean-up job skips it and raises an operational alert.

Release the hold first, then repeat the action.

The Trash centre cannot place a legal hold. To put an order that is in the trash on legal hold, **Restore** it (one click, no two-step check), then place the hold on the order; from then on the hold blocks moving it to the trash and deleting it permanently.

### Deleting permanently

**Delete permanently** needs `trash.purge` and a fresh two-step check.
- **Typed confirmation.** To enable the button, type the order number or the customer ID. For several items at once, type `DELETE <count>`.
- **What the dialog lists.** What is erased and what is kept. It also says that this cannot be undone, and that copies remain in backups until those backups expire.
- **Restore stops working** as soon as the deletion starts.
- **A customer's orders first.** For a customer, each of their orders is deleted first, then the account.
- **If a step fails,** the item shows **failed** and the clean-up job or an administrator retries it. Each run is recorded with its counts and a safe error code.
- **Complete lists only.** If the list of a customer's orders reaches a query limit, the deletion fails and nothing is deleted. It never works on a cut-off list.

### What is erased and what is kept

**Erased for an order:**
- project details, line working state, and phase and stage progress;
- notes, messages, and tickets tied to the order;
- files and recordings, including the stored objects and every storage copy the portal controls;
- intake answers, questionnaires and acknowledgements tied to the order;
- grants, production payload copies and SharePoint mapping rows;
- cart references and automation run payloads.

**Erased for a customer, in addition:**
- name, e-mail address and password;
- the records of files the customer removed themselves, on every order (increment 18; see [Removal records and retention](#removal-records-and-retention));
- two-step factors, sessions, tokens and SSO links;
- saved billing information and consent choices;
- referral links, API keys and notification preferences.

Community posts are removed or shown as "Deleted account".

**Kept, with no way back to a live record:**
- issued invoices and receipts, with their own frozen copies;
- payment and refund records;
- policy acceptance entries required as evidence;
- audit and security log entries;
- the order number, which is never reused. The customer ID is removed from the account and never reused; it still appears on the issued invoices and receipts above. The dialog says: "The order number (never reused); the customer ID is removed from the account and never reused".

Unpaid, unissued or draft invoices of a deleted order are voided. Their numbers are never reused or deleted.

**What stays behind (a tombstone).** The order or account row stays so that the kept records still point at something:
- an order shows "Deleted order";
- an account shows "Deleted account", with a placeholder in place of the e-mail address, so that the real address can register again;
- a deleted account cannot sign in.

A tombstone never appears in lists, search or pickers, and it cannot be restored.

### Retention clean-up

The settings are in the Trash centre:
- **Automatic trash clean-up** (`trash.auto_purge.enabled`): on by default.
- **Order retention in trash (days)** (`trash.retention.order_days`): 30 by default.
- **Customer account retention in trash (days)** (`trash.retention.customer_days`): 30 by default.

The day settings allow 1 to 3,650 days. Changing them needs `trash.retention.manage` and a fresh two-step check, and is audited.

**Only in the Trash centre.** These three settings can be changed only in the Trash centre:
- **Settings** (`/admin/settings`) shows them read-only, with a link to the Trash centre. A direct change through the generic settings interface is refused on the server: "Change this in the Trash centre." (`SETTING_OWNER_MANAGED`).
- **Configuration export** leaves them out, and an import file that contains them is refused. The target installation keeps its own values.

- **Due date.** An item is due on the day it was moved plus the setting **as it is now**. Changing the setting moves the due date of everything already in the trash. Orders moved together with a customer follow the customer's date.
- **Shortening retention.** The panel shows how many items become due. It asks for the same confirmation as a permanent deletion.
- **Customer removal records** (increment 18) are deleted together with the removed file when its retention purge runs, and with the order when it is permanently deleted; see [Removal records and retention](#removal-records-and-retention).
- **The hourly job** `trash.retention_cleanup` deletes what is due, as the system, through the same path as a manual deletion. Only one run happens at a time, it works in bounded batches, and it continues after an interruption. Each run is audited as `trash.cleanup_completed`. Failures raise an operational alert with source `trash`.
  - It does not run during maintenance or an upgrade.
  - One failing item does not block the others. Failures raise an operational alert and are retried.
  - The Trash centre shows the last clean-up run and how many items are due next.
  - A manual retry of the job is refused. Retry a failed item from the Trash centre instead.

### Backups, Stripe, SharePoint and other copies

Permanent deletion only reaches data that the portal itself controls.
- **Backups** keep their copy until they expire under the backup retention, or longer if a legal hold applies to the backup; see [BACKUP_AND_RESTORE.md](../operations/BACKUP_AND_RESTORE.md). A permanent deletion never rewrites existing backups.
  - **Restoring an older backup brings deleted items back,** and the restored deletion records and audit tables are just as old.
  - After a restore, use the audit copy kept outside the database (SIEM or syslog) to find the `order.purged` and `customer.purged` events recorded after the backup was taken. Delete those items again from the Trash centre **before reopening the portal**.
- **Portable transfer.** Only an **all records** export carries items in the trash and deleted-item placeholders, so a migration keeps the trash. Exports of selected customers or orders include live items only. An export is refused while a permanent deletion is half-finished (`PORTABLE_PURGE_IN_PROGRESS`); export again when it has finished.
- **Stripe.** Customers, payments and checkout sessions at Stripe are not changed.
- **Storage copies.** There are four cases:
  - **A. A copy the portal recorded as its own, on a destination it can reach,** is deleted and checked. If a write to the current destination is still uncertain, the deletion stops and is retried; it never reports success early.
  - **B. A copy the portal recorded as its own, on a destination that was changed or cannot be reached,** makes the deletion fail with `EXTERNAL_COPIES_UNREACHABLE`. It can be resumed, and the portal keeps the copy's location. You can then choose **Finish and leave N external copies in place**. This needs `trash.purge`, a fresh two-step check and the typed order number, and it is audited. The clean-up job never makes this choice.
  - **C. Older copies whose ownership the portal never recorded** are left in place and reported as kept (`unverifiedExternalCopies`, with only the connection's public ID). The portal's pointer is removed. Remove them by hand after checking.
  - **D. Provider recycle bins.** Residual copies in a provider's retention or recycle bin are reported as kept (`providerRecycleBin`). The portal never empties a whole bin.
  - **Microsoft Graph (OneDrive and SharePoint)** deletes the exact item permanently.
  - **Dropbox** user apps only soft-delete, so a copy stays in Dropbox's own bin until Dropbox removes it.
  - **Azure Blob** with soft delete enabled may keep a retained version, under the storage administrator's control.
- **SharePoint folders and reused external items.** Folders already written to SharePoint, and external items that were reused, are not deleted. Only the portal's mapping rows are erased. Delete the folders in SharePoint if needed.
- **E-mail.** Messages already delivered stay in the recipients' mailboxes.
- **Queued e-mail.** Messages still waiting to be sent for a deleted customer are not sent. Older queued messages that are not tied to an order or account may also be held back, because the portal does not send what it cannot check.
- **SIEM.** Copies already sent to the SIEM or syslog server stay there.

**Audit.** Every action is audited with the actor, public IDs, batch ID, reason and counts, never with names, e-mail addresses or content. The events are:
- `order.trashed`, `order.restored`, `order.purge_started`, `order.purged`;
- `customer.trashed`, `customer.restored`, `customer.purge_started`, `customer.purged`;
- `trash.retention_changed`, `trash.cleanup_completed`.

## Increment 08

### Names (increment 08)

- **Name fields.** Registration, **Account**, and the administrator forms for creating customers and staff ask for **First name**, **Last name** and **Preferred name (optional)**. Each name can be at most 50 characters (UTF-16 code units). Longer names are refused with "please shorten it" and are never cut short silently.
- **Display name.** The full name stays "First Last", which comes to at most 101 characters. Invoices, billing names and typed signatures keep using it.
- **Greetings.** The customer home page and e-mails sent to a user use the preferred name, or the first name if there is no preferred name. Billing names in e-mails are not changed.
- **Older accounts.** The name parts are worked out from the existing full name when needed. If a part comes out longer than 50 characters, the profile form shows it and asks for a shorter version on the next save.

### Order numbers (increment 08)

New orders get a reference built from the customer and the project: `RP-<C4>-<F3><L3>-<P6>-<NNN>`, for example `RP-JJG5-ZEUGRE-ICEQUE-001` for the synthetic customer Zeus Greene (`RPCUS-A1B2CJJG5`) and the project "Ice Queen".

- **The parts:**
  - `RP` is the order reference prefix setting;
  - `C4` is the last 4 letters or digits of the customer ID (`0000` if there is none);
  - `F3` and `L3` are the first 3 of the first and last name;
  - `P6` is the first 6 of the project name;
  - `NNN` is the next unused number for that customer and project, starting at `001`. Additions to the project get `002`, `003`, and so on.
- **Characters.** Accents are removed and only `A–Z` and `0–9` are kept. Short name and project parts are padded with `X`. A customer ID shorter than 4 characters is padded on the left with `0`.
- **Length.** With a 2–6 letter prefix, a reference is at most 32 characters. A number that is already taken, for example by a manual or imported reference, is skipped.
- **Imports.** An imported order keeps its reference, and the counter for that reference's stem moves past the imported number.
- **Frozen at creation.** Renaming the customer or the project later never changes a reference.
- **Existing orders** keep their `RP-YYYY-NNNNNN` reference. Changing a reference by hand works as before.

**Privacy: references contain name fragments.** This is by the owner's requirement.
- **What a reference reveals.** Part of the customer ID, three letters each of the first and last name, and six of the project name. Anyone who sees a reference sees these fragments.
- **Where references appear.** Wherever they already appear:
  - audit events (as the order's label) and their SIEM export;
  - e-mails, invoices and receipts;
  - P101 / P201 webhook payloads;
  - SharePoint folder names.
- **What the portal never does:**
  - put references in new log fields; operational and request logs use public IDs;
  - log the name parts or other inputs of the reference;
  - use a reference in a URL.
- **Before go-live,** tell customers about this in your privacy notice, and consider it before sharing references outside your team.


### Adding packets to a project (increment 08)

- **For customers.** On an order page, the customer who owns the order sees **Add packets to this project**. It is not shown to staff, people the order is shared with, or for a cancelled project. The link opens `/orders/new?addTo=<order public ID>`.
  - The page is titled "Add packets to <project>", and the project name cannot be changed there.
  - Packets the project already has are marked "Already in this project" and cannot be chosen. The server also refuses them with `PACKET_ALREADY_IN_PROJECT`.
- **What gets created.** Each addition is a separate order in the same project, with its own invoice and payment. Its reference continues the project's numbering, for example `…-002`.
- **Where it shows.** When a project has more than one order, the order page shows **Orders in this project**, with a link to each one. Order lists show "Added to <reference>". URLs use public IDs, never references.

### Saved billing information (increment 08)

- **Where it is kept.** Customers manage it under **Account → Billing information** (`/account/billing`). They can also add it during registration in the optional "Billing information (optional — you can add it later)" section.
- **At checkout,** a customer with saved details chooses **Use my saved billing information** or **Enter different billing information**. With different details, ticking **Save as my billing information** replaces the saved copy.
- **Changing or clearing it.** **Clear billing information** removes the saved copy. Changes only apply to future checkouts. Invoices and payment receipts that were already issued never change.
- **Privacy.** The details are stored encrypted, one copy per customer, and only that customer can see them. The audit log records changes without the field values. There is no self-service account export or erasure yet; an administrator handles privacy requests.

### Payment confirmation and repair (increment 08)

- **What changed (D5).** This replaces increment 07 decision 12 ("never mark paid without a signed webhook"). A Stripe payment is now recorded by one idempotent booking step, triggered either by a verified signed webhook or by the server's own lookup at Stripe. Each payment records how it was booked: `webhook` or `provider_lookup`. If both arrive, the payment is booked only once. The browser never tells the server that something was paid.
- **When the server checks Stripe:**
  - when the customer reaches the return page; it checks again automatically for a short while, and the customer can press **Check payment status** (at most once every 3 seconds);
  - during the scheduled reconciliation, every 5 minutes;
  - when an administrator presses **Check with Stripe now**.
- **Delayed payment methods** such as bank debits show as processing. They are not marked paid or failed until Stripe settles them.
- **Missing webhooks.** If a paid Stripe payment is still without a webhook 10 minutes later, one alert, "Stripe is not delivering webhooks to this server", is raised per environment. `/admin/payments/setup` then shows:
  - the last verified webhook;
  - the reasons for webhook rejections in the last 24 hours;
  - the endpoint URL and the nine required events;
  - the usual causes.
- **Repairing an older paid-but-unbooked invoice.** This covers an invoice that was paid on Stripe before the upgrade but still shows "Issued":
  1. Open the invoice at `/admin/invoices/<invoice>`, or the payment attempt in `/admin/payments`.
  2. Press **Check with Stripe now**. It needs the `payments.manage` permission and a fresh two-step check.
  3. If Stripe confirms the payment, it is booked. Attempts marked redirected, expired, cancelled or failed are covered, as long as the portal invoice is unpaid. The check is audited as `payments.admin.stripe_checked`.
- **Square** is unchanged in this increment. It still books only from a verified webhook (plus Square's own checks), and **Check with Stripe now** does not apply to it.

### Customer order wizard (increment 08)

- **What customers see.** A purchased order opens on a wizard for the current phase, headed "Phase n of m". Each step is headed, for example, "Step 2 of 4: Questions". Only the steps the workflow needs are shown, from:
  - Review and accept;
  - Questions;
  - Upload documents;
  - Record or upload audio;
  - Review and submit.
- **Moving through it.** **Back** and **Next** are always visible. When **Next** is unavailable, the reason is shown next to it. **Submit** asks for confirmation first. If the submission is refused, focus moves to the error summary.
- **The former tabs** are under **Order details** on the same page. Old links to a tab, such as `/orders/<id>/files`, open the details directly.
- **Waiting screens** say what happens next and offer the single useful action.

### Publishing workflows and packet tiers (increment 08)

- **Publish button.** The workflow designer has a **Publish** button that stays in its header. Drafts on `/admin/workflows` also have a **Publish** row action.
  - Both open the same dialog, where you add a change note and choose whether the workflow becomes the default for new orders.
  - Publishing needs a fresh two-step check and uses the same permission and validation as before. Orders already in progress keep the version they started on.
  - After publishing, the dialog confirms the version number and whether that version is now the default for new orders.
- **Packet tiers.** When a customer chooses a tier, its outcome and deliverables are shown and the other tiers are collapsed. Choosing "Not included" collapses them all.


## Increment 07.2: payments, branding and the default workflow

These changes answer the owner's prompt 30 of 2026-11-26 ([session log](../session-logs/2026-11-26-session-01.md)). There is no database migration, and the upgrade commands are unchanged.

### Getting card checkout active (increment 07.2)

Card checkout is active only when the banner at the top of **Stripe setup** (`/admin/payments/setup`) reads **Online card checkout: ACTIVE**. Until then, customers can place orders and get an invoice, but they are not sent to Stripe. The banner says what customers experience right now and which step is missing.

1. **Create the key and endpoint in Stripe.**
   - **Key:** an API secret key (`sk_…`) or a restricted key (`rk_…`) for the right mode. A restricted key needs at least:
     - **Checkout Sessions: Write**;
     - **Payment Intents: Read**;
     - **Charges: Read** (and **Write** if staff issue refunds from ReadyPackets).

     A Read-only Checkout Sessions permission passes **Test Stripe API**, but customers then cannot be sent to Stripe.
   - **Endpoint:** register `https://<your host>/api/payments/webhooks/stripe` with the nine events listed on the page.
   - Publishable keys (`pk_…`) are not used.
2. **Stage the credentials.** In **Stripe setup** or **Payments → Configuration**, paste the **Stripe API secret key** and the **Primary Stripe webhook signing secret** (`whsec_…`) and save. You can keep Pay by invoice while you do this.
3. **Allow the outbound connection.** Turn on **Allow api.stripe.com:443** (the `stripe` egress preset).
4. **Check the connection.** Select **Test Stripe API**.
5. **Check that sessions can be created.** Select **Verify Checkout session creation**. This creates an unpaid probe session and expires it at once, at no cost. It catches:
   - a restricted key without Checkout Sessions Write;
   - a custom Checkout domain, which ReadyPackets refuses because it sends customers only to `https://checkout.stripe.com`.

   A passing probe for the current key and mode is required to activate. Until then, **Missing readiness gates** lists it and **Activate Stripe Checkout** stays blocked. If the server was already active on Stripe before 07.2, checkout stays active and the probe shows as **Recommended check (online card checkout remains active)**. Only a failed probe for the current key pauses checkout.
6. **Check the signing secret.** Select **Send self-test webhook**. This proves the portal's own signature check with the stored Primary secret. To prove that Stripe has the same endpoint and secret, also use **Send test event** in Stripe Workbench, or make a test payment.
7. **Activate.** Select **Activate Stripe Checkout** and confirm. In live mode, type `ACTIVATE LIVE PAYMENTS`.

Steps 4–6 ask you to verify it's you again (step-up). Online checkout pauses until you run the matching step again if you:
- change the key;
- change the Primary signing secret;
- change the mode;
- change the egress preset.

The full reference is [Hosted online payments](../../server/modules/payments/ADMIN_GUIDE.md).

### Stripe secret fields: Primary and Secondary

- **Stripe API secret key.** Paste the `sk_…` or `rk_…` key for the selected mode.
- **Primary Stripe webhook signing secret.** This is the endpoint's signing secret, `whsec_…`. In Stripe, open the webhook endpoint and select **Reveal** under **Signing secret**. Do not copy the endpoint ID (`we_…`). To replace your saved secret, paste the new one here.
- **Secondary Stripe webhook signing secret (optional rollover).** Leave it empty in normal setup. Use it only while Stripe signs with both an old and a new secret during a rollover. Then paste the new secret into Primary, run **Send self-test webhook** again, and remove Secondary.

From 07.2, the fields help with pasting:
- They remove surrounding quotes or backticks, non-breaking spaces, invisible characters and line breaks from a wrapped paste.
- Each field gets its own error. The error says what the pasted value looks like (a publishable key, an API key in the signing-secret field, an endpoint ID, a masked value, too short or too long) without repeating it.
- Each field has a **Show** / **Hide** button and is set to stop browsers and password managers from filling it in.
- The hints say where in Stripe to copy each value.
- Saved secrets are shown only as their last four characters.

If a secret ever appears in a screenshot, e-mail or ticket, roll it in Stripe and paste the new value into the portal.

### Troubleshooting: customers are not sent to Stripe

1. **Read the banner.** Open **Stripe setup**. If it says **NOT ACTIVE**, finish the missing step it names; see [Getting card checkout active](#getting-card-checkout-active-increment-072).
2. **Check the last failure.** Look at **Last checkout-session failure** on the same page, and in **Alerts** (`/admin/alerts`) look for "Customers cannot reach Stripe Checkout". The audit centre has `payments.attempt.failed`, with a reason code and Stripe's status, and `cart.checkout_payment_start_failed`. Neither contains keys or Stripe's own wording.
3. **Fix the cause, then run Verify Checkout session creation again.** Common causes are:
   - a revoked key;
   - a restricted key without Checkout Sessions Write;
   - the egress preset switched off;
   - a custom Checkout domain.

The customer's order and invoice are kept, and the customer sees "Your order … is placed, but we could not open the secure payment page".
- **Pay now** is offered only while online payment is available.
- Otherwise the page links to the invoice, the order and the payment status, and the customer can pay later or by invoice without placing a second order.

### Company branding on invoices and receipts

- **What the PDFs show.** Invoice, payment receipt and refund note PDFs have:
  - the ReadyPackets mark, wordmark and tagline;
  - your legal company name;
  - brand colours, with dark text on light fills;
  - a footer with `my.readypackets.com` and "Page X of Y", in Letter and A4.
- **Order and project.**
  - Each PDF has an **Order** and **Project** block near the top of page 1.
  - The invoice and receipt pages for customers and staff show an "Order & project" card, and the lists show both.
  - The invoice issued, invoice paid and payment receipt e-mails include Order and Project.
  - Published overrides of those e-mail templates still work, and the order and project are added to them.
- **Where to change it.**
  - **Company profile** on **Invoices** (`/admin/invoices`) holds:
    - **Legal company name**;
    - **Tax or registration ID**;
    - **Billing address**;
    - **Billing contact**;
    - **PDF header logo** and **Brand logo asset**;
    - **Offline payment instructions**.
  - **Receipt footer note** is under **Payments → Configuration** (`/admin/payments`).
  - Saving asks you to verify it's you again.
- **Defaults.** The legal name defaults to "Ready Packets Consulting LLC", and the logo to the ReadyPackets header mark.
  - **Legal name on an upgraded server:** a name you set yourself is kept. Invoices that carry the old default "ReadyPackets" show "Ready Packets Consulting LLC".
  - **Logo:** the default changed from the 192 px app icon to the header mark, so an upgraded server that never chose a logo shows the header mark.
- **Existing documents.**
  - Invoices are drawn when opened, so existing invoices show the new layout and the order's current project name.
  - Receipt and refund note PDFs are stored with an integrity hash and are never rewritten. A receipt issued before the upgrade keeps its original PDF, but its page and any resent e-mail show the order and project.
- **Characters.** Characters such as `·`, `•`, `–`, `—`, `€`, `™`, curly quotes and accented letters now print correctly. Other characters are replaced with readable equivalents, not "?".
- **PDF accessibility.** The PDFs set the document language and title. They mark the content as tagged and give the logo alternative text ("ReadyPackets company logo"), and the text can be selected. They are **not** PDF/UA conformant: the standard Helvetica font is not embedded with a Unicode map, and tables have no full structure tags.

### Setting the default workflow

The top of **Workflows** (`/admin/workflows`) shows **Default workflow for new orders: name (version N)**.

1. Choose **Set as default** on another published workflow.
2. Confirm. You are asked for your password and authentication code.

- **New orders.** Orders created from then on use that workflow's latest published version. This applies to orders customers place, cart checkout, orders staff create for a customer, and the API. If you publish a newer version later, new orders use it.
- **Existing orders** keep the version they started with.
- **Drafts.** A draft cannot be the default until it is published. When publishing a draft you can tick **Use for new orders (default workflow)**.
- **Audit.** Every change is recorded as `workflow.default.changed`, with the previous and the new default.
- **Products.** Workflows are not chosen per product or package.

More detail is in [Workflow phases, requirements and console order actions](../../server/modules/orders/ADMIN_GUIDE_WORKFLOW_RULES.md#the-default-workflow-for-new-orders-increment-072).

### The "ReadyPackets was updated on the server" prompt

This prompt appears after you upgrade the server, in browser tabs that still run the previous version of the web app.
- **Reload** switches to the new version and keeps the session. Unsaved input on that page is lost.
- **Later** hides it until the next page change, then it is shown again.
- It never reloads by itself.

Ask users to reload after an upgrade.

## Storage copy log

Open **Storage → Copy log** (`/admin/storage/copies`) as an administrator. The log tracks attempts to copy order files, off-site backup archives and SharePoint order data. History begins at rollout; it does not reconstruct older attempts.

- **Filter and inspect**: Filter by source kind, destination, state, or a UTC date range. The default is seven days and each search can span up to 90 days. Search by source or destination ID, destination name, correlation ID or safe error code. Open **Details** for the destination, bytes when known, attempt number, timestamps and verification method.
- **Read the result**: **Written** means the provider accepted the write, not that a separate check confirmed it. **Verified** means a checksum matched or the provider read-back confirmed the result recorded by that integration. SharePoint checks the order identifier, not the full record, so its writes are recorded as **Written**, not **Verified**. **Not written** can mean canceled or no change was needed. An interrupted job without a confirmed outcome is shown as **Failed**; check the provider before assuming nothing was written.
- **Investigate and retry**: A **Copies failing** signal in System health flags recent recorded failures or unconfirmed outcomes. Select **View audit trail** in **Details** to search the Audit centre by correlation ID. For an eligible failed backup copy, **Retry backup copy** requires step-up verification and queues a new job; the original remains in the history. For other failed attempts, use the source module's recovery process.
- **Export**: **Export CSV** downloads up to the 1,000 newest matching attempts and records an audit event. Narrow the date range or other filters if the export is truncated. Handle the file as an operational log; it contains customer-resource and destination identifiers.

## Where to switch things on

<!-- Paths checked against the client route definitions on feat/increment-07. -->

Each feature's switch is on the page where you use it and in **Platform → Settings** (`/admin/settings`). Every switch needs step-up and is audited. Turning a feature off breaks nothing; existing records stay.

### On after upgrade

These features are on after the increment 06 upgrade, because they need no configuration.

| Feature | Setting | Where to switch it |
| --- | --- | --- |
| Audio recording and conversion to WebM | `files.audio_conversion` (`enabled`) | Files (`/admin/files`) |
| Editing Word documents in the portal | `files.document_editing` (`enabled`) | Files (`/admin/files`) |
| Workflow export and import | `orders.workflow_transfer.enabled` | Workflows (`/admin/workflows`); see [Customer tasks and the order agreement](./WORKFLOW_CUSTOMER_TASKS.md) |
| Receipts and receipt e-mail | `payments.receipts` | Payments (`/admin/payments`) |
| Totals below the card minimum (waive or block) | `payments.small_totals` (`waive`) | Payments (`/admin/payments`) |
| Reports | none needed; access through `reports.read` | Reports (`/admin/reports`) |
| Install app prompt | none needed | Account menu |
| Typed-name check on signatures | `compliance.signature_name_check` (`require`) | Policies (`/admin/policies`) |
| Relaxed discount limits | `promotions.policy` (`maxDiscountPercent` 100, `allowZeroTotal` true) | Discount codes (`/admin/promotions`) → Limits |
| Automatic sign-in bans | `protection.signin_bans` (`enabled`) | Protection → Bans (`/admin/protection/bans`) |
| Rate-limit back-off | rate-limit back-off settings | Protection → Rate limits (`/admin/protection/rate-limits`) |
| Phase list and progress bar (increment 07) | none needed; older workflows show derived phases | Every order page, list and the console |
| Status catalogue and attention filters (increment 07) | none needed; `orders.statuses.manage` to edit | Workflows → Statuses (`/admin/workflows/statuses`); filters on `/admin/orders` |
| Phase editor (increment 07) | none needed; publish the prepared phases draft when ready | Workflows (`/admin/workflows`) |
| Running phase actions (increment 07) | `automations.stageBundlesEnabled` (on); a phase has no actions until you add them | Order console → Phases → **Run phase actions** |
| Audio playback with seeking, phase ZIP (increment 07) | none needed; the whole-order ZIP needs `files.archive.order` and step-up | Order page and console Files tab |
| Payment state on orders (increment 07) | none needed | Order page and console header |

### Off until you configure them

These features are off until you configure them, because they can lock people out or need your choice.

| Feature | Setting | Where to switch it |
| --- | --- | --- |
| Cart | `feature.cart` | Platform → Feature flags (`/admin/settings/features`), or offered on Cart suggestions |
| Cart suggestions | `feature.cart.upsell` | Cart suggestions (`/admin/carts/suggestions`) → "Show suggestions in the cart"; seeded offers start disabled |
| Discount codes | `feature.promotions` | Discount codes (`/admin/promotions`) |
| Policy enforcement (end sessions) | per policy `enforcement.mode` | Policies (`/admin/policies`), on each policy |
| Order agreement (MNDA) | `orders.agreement_gate` | Policies (`/admin/policies`) → "Order agreement (MNDA)", or workflow settings; see [Customer tasks and the order agreement](./WORKFLOW_CUSTOMER_TASKS.md) |
| Workflow phases and requirements | `orders.workflow_rules.enabled` | Platform → Settings (`/admin/settings`) |
| Delegated console access | `orders.console_access.enabled` | Platform → Settings (`/admin/settings`) |
| Knowledge Base and Help Centre | `feature.knowledge` | Platform → Feature flags (`/admin/settings/features`); content in `/admin/knowledge` |
| Community forum | `feature.community` | Platform → Feature flags (`/admin/settings/features`); rules in `/admin/community/settings` |
| Referrals | `feature.referrals` | Platform → Feature flags (`/admin/settings/features`); programme in `/admin/referrals` |
| Inbound API v1 | `publicApi.enabled` | Platform → Settings, or API (`/admin/api`) |
| Signed webhooks | `feature.integrations.webhooks` | Platform → Feature flags (`/admin/settings/features`); endpoints in `/admin/integrations/webhooks` |
| Cookies and consent | `feature.privacy.consent` | Privacy (`/admin/privacy`) |
| PostHog / Microsoft Clarity | `feature.integrations.posthog` / `feature.integrations.clarity` | Integrations → Analytics (`/admin/integrations/analytics`), after consent is configured |
| Online payments | `payments.config.provider` (`none`) | Payments (`/admin/payments`) |
| Stripe completion (increment 07) | activation needs the egress preset, an API check and a self-test; live mode needs `ACTIVATE LIVE PAYMENTS` | Stripe setup (`/admin/payments/setup`) |
| P101 / P201 lifecycle auto-queue (increment 07) | `integrations.production.workflow_auto_queue`, per workflow | Production pipeline (`/admin/integrations/production`) |
| Production pipeline payload signing (increment 07) | generate a signing secret first | Production pipeline (`/admin/integrations/production`) |
| Egress presets for Stripe and Microsoft Graph (increment 07) | one-click presets | Integrations → Egress (`/admin/integrations/egress`) |
| Microsoft 365 file sync and receipts to Microsoft 365 (increment 07) | approve a destination; the phase selectors default to "Do not transfer" | File sync (`/admin/storage/file-sync`) and the phase editor |
| E-mail branding (increment 14) | on after the upgrade with the brand defaults; changing it needs `mail.manage` and step-up | **E-mail branding** (`/admin/email-branding`) |
| Welcome wizard (increment 12) | off after the upgrade; `onboarding.manage`; publish and **Enabled** need step-up; automation steps need **Enable automations engine** | Operations → Welcome wizard (`/admin/onboarding`); see [Welcome wizard](#welcome-wizard) |
| Order folders in Microsoft 365 (increment 11) | none needed; applies when an order has a SharePoint or OneDrive destination; **Create folders now** needs `files.manage` | Order page → **SharePoint sync** (or **File sync**) tab; see [Order folders in Microsoft 365](#order-folders-in-microsoft-365) |
| Default order folders (increment 13) | none needed; the list is empty until you save folders; saving and starting **Create folders for existing orders** need `storage.manage` and step-up | **Integrations → Order folders** (`/admin/storage/order-folders`); see [Default order folders](#default-order-folders) |
| SAML single sign-on (increment 07) | protocol `saml`; an upgraded configuration starts in `portal` MFA mode | Single sign-on (`/admin/sso`) |
| Waiting-order reminders (increment 07) | `orders.attention_alerts_enabled` (`orders.attention_alert_hours` 48) | Alerts (`/admin/alerts`) |

## Step-up verification

Many administrator actions ask you to **verify it's you** with your password plus an authenticator code, passkey or
recovery code. The server enforces it (`STEP_UP_CAPABILITIES` in `shared/capabilities.ts`). The verification is
short-lived and checked again when the action is applied. If you cancel, nothing changes.

## First administrator and setup

1. The first administrator is created during installation by `deploy/install.sh`, or manually with
   `pnpm admin:create --email … --name "…"`. The password is read from `RP_BOOTSTRAP_ADMIN_PASSWORD_FILE` or a hidden
   prompt, never from the command line. The command refuses if an active administrator already exists.
2. Sign in, set a new password, set up an authenticator app and store the recovery codes offline.
3. Open **Setup** (`/admin/setup`). The checklist is built from live configuration and module health, not from
   self-reporting. Work through every item.
4. Invite a second named administrator from **Staff** so the installation never depends on one account.
5. Check **System health** (`/admin/health`).

## Customers

**Available** — `/admin/customers`, `/admin/customers/:customerId`.

- **Create a customer**: enter email, name and an optional **Customer ID**. Leave it blank to get one in the standard format (see [Customer IDs](#customer-ids-increment-16)). The customer receives an invitation
  (72-hour link).
- **Resend invitation**, **suspend**, **deactivate** or **reactivate**, each with a reason code.
- **Change customer ID** (step-up). Retired IDs are kept in **Customer ID history** and never reused.
- **Convert all to standard IDs**: see [Convert all customers at once](#convert-all-customers-at-once).

### Customer IDs (increment 16)

<!-- Labels from 9349c52 (UI foundation maintainer); rules from 7f0c9f9 and e708de4 (identity maintainer). PENDING: storage, invoice, webhook, API, log-masking and deletion details until those owners' commits exist. -->

**The standard format.** A new customer gets a customer ID built like this:

- `RPCUS-`;
- the first 3 letters of the first name and the first 4 of the last name;
- a hyphen and 8 random letters or digits.

For example, John Smithsonville gets an ID such as `RPCUS-JOHSMIT-F8DU0JR2`. The 8 random characters are different every time, and no ID is ever given twice.

- **Accents and symbols.** Accents are removed and only `A`–`Z` and `0`–`9` are kept, as in order numbers: José gives `JOS`, and a hyphen in a name is dropped. Letters outside `A`–`Z` (for example a name written in another alphabet) count as missing.
- **Short or missing names.** A name part that is too short, or missing, is filled with `X`: "Li Wu" gives `RPCUS-LIXWUXX-…`, a customer with no last name gives, for example, `RPCUS-ZEUXXXX-…`, and a customer with no usable name gives `RPCUS-XXXXXXX-…`.
- **One name field.** When a customer has a single name field, the first word is the first name and the last word the last name; middle words are not used. The preferred name is never used.
- **The ID never changes by itself.** Changing a customer's name later does not change the ID.
- **Typing your own.** On the create form and in **Change customer ID** you can still type an ID: 3–32 letters, digits or single hyphens. It does not have to follow the standard format. The portable import keeps the IDs it brings in.
- **Names that are refused (increment 18).** A new or changed customer ID can't be a name reserved by Windows and Microsoft 365, such as `CON`, `PRN`, `AUX`, `NUL`, `COM1` or `LPT1` ("This customer ID is a reserved name. Choose another."), or 26 letters and digits shaped like an internal identifier ("This customer ID looks like an internal identifier. Choose another."). Existing IDs are not changed.
- **Existing customers** keep their current ID until an administrator changes it, one at a time or all at once (below).
- **Order numbers** use the last 4 characters of the customer ID. For a new customer such as Zeus Greene (`RPCUS-ZEUGREE-A1B2C3D4`), that is `C3D4`, so the first `Ice Queen` order would be `RP-C3D4-ZEUGRE-ICEQUE-001`.

**Where the portal shows the label "Customer ID".** The customer's **Account** page, invoice pages (customer and admin) and the receipt view show a **Customer ID** row. The **Acceptance evidence record** dialog shows "Customer ID: …" or "No customer ID". **Open carts** search says "Search by cart ID, customer ID, or project", and the customer finder in the order tools says "Name, email or customer ID (at least 2 characters)."

**Privacy: the customer ID now contains part of the customer's name.** This is by design, and so do order references (see [Order numbers](#order-numbers-increment-08)). From increment 18 no Microsoft 365 folder name contains the customer's display name, but customer-ID folders contain these few letters. Treat it as personal data whenever you share it, for example in a screenshot, an e-mail or a support ticket.

- **Old IDs are never reused.** A retired ID stays in the customer's **Customer ID history** and still finds the customer in search. After a permanent deletion, the portal keeps only a one-way token in place of the customer's IDs, so those IDs can never be issued again either.
- **Kept after a deletion or an ID change.** Issued invoices and receipts keep the customer ID they were issued with, even after the customer is permanently deleted, like the rest of those retained records. SharePoint and OneDrive folder names already created are not changed by a deletion or an ID change.
- **The pseudonym key must never be rotated.** It is what recognises the deleted customers' IDs; see the [key runbook](../../scripts/ops/keys/RUNBOOK.md).
- **Logs hide the name part.** Application logs show a standard customer ID as `RPCUS-[name]-` followed by its last 8 characters, for example `RPCUS-[name]-F8DU0JR2`, so you can still match entries for one customer. Old-format IDs such as `RPCUS-A1B2CJJG5` and order numbers are not changed. If the last 8 characters run into what looks like a card number, the card part is hidden too (`RPCUS-[name]-[redacted:card]`); e-mail addresses and long tokens are hidden first, as before. In the audit log, a free-text detail that contains a standard customer ID is left out of the event.
- **SIEM and syslog forwarding.** Forwarded audit events show a standard customer ID in identifier fields as `RPCUS-[name]-` and the last 8 characters, the same way as the logs. A free-text attribute, nested value or attribute name that contains a standard customer ID is not forwarded. Old-format IDs and order numbers are unchanged.
- **Don't type customer IDs into alert text.** If the title or text of an operational dashboard alert contains a standard customer ID, the alert is refused. This includes text you type into the **Operations: Create operational dashboard alert** automation action. Leave the customer ID out of alert titles and text.

#### Give one customer a standard ID

1. Open the customer's page and choose **Change customer ID**.
2. Choose **Generate from name**. You are asked to verify your identity first. The new ID is filled in, built from the customer's current first and last name: "New customer ID filled in: … Check it, then select Change customer ID."
3. Check the ID, or type your own instead.
4. Choose **Change customer ID**. You may be asked to verify again ("Changing a customer ID needs verification."). The page shows **Customer ID changed**.

Nothing is saved until step 4; generating an ID reserves nothing. If no ID can be generated, the dialog says "Couldn't generate a customer ID. Try again, or type one yourself."

#### Convert all customers at once

On **Customers**, administrators who can change customer IDs see **Convert all to standard IDs**.

1. Choose **Convert all to standard IDs**. The dialog **Convert all customers to the standard customer ID format** first counts the customers, for example: "12 customers will get a new customer ID. 3 already use the standard format. 1 has no name on file and will be left as is."
2. Read **Before you continue:**. Old customer IDs are retired for good; order numbers already issued, existing orders' SharePoint or OneDrive folders and receipts and invoices already issued keep the old ID; outside systems that receive order updates see the new ID on new orders. It cannot be undone in one step.
3. Type `CONVERT` in **Type CONVERT to confirm**, then choose **Convert N customers**.
4. Verify your identity when asked ("Converting customer IDs needs verification."). The customers are converted in batches; the dialog shows "Converted X of Y." Keep the window open. **Stop after this batch** stops safely.
5. At the end the dialog says **All done**, for example "12 customers now have a new customer ID." If some customers still have an old-format ID, it says **Finished, with some problems**; you can try again, or change them one at a time from each customer's page. If you stopped it (**Stopped**), if verification was cancelled (**Verification was cancelled**) or if it stopped by itself (**The conversion stopped early**), choose **Continue** to convert the rest.

What is converted and what is not:

- **Converted:** every customer whose ID is not yet in the standard format, built from the current first and last name. This includes suspended, deactivated and invited customers, and customers in Trash that can still be restored.
- **Not converted:** customers who already have a standard ID (even if their name has changed since), and accounts whose name was erased by a permanent deletion or by retention.
- **Recorded:** each change is in the customer's **Customer ID history** and in the audit log with the reason `FORMAT_STANDARDISED`, and each run adds one summary event with counts only.
- **Safe to repeat.** Customers already converted are skipped, so a run that was interrupted can simply be started again. If another administrator is already converting, the dialog says "A conversion is already running. Wait for it to finish, then check the list."
- **Nothing converts at upgrade.** Customers change only when an administrator uses this button or **Change customer ID**.

#### What changes when a customer ID changes

This applies to **Change customer ID** and to **Convert all customers at once**. Nothing is moved or renamed outside the portal.

- **Existing orders keep the old ID for their files.** An order keeps using the customer ID it recorded (see the next point). A new upload, **Copy now**, a retried copy and live files for that order all go to the order's existing SharePoint or OneDrive folder, named with the old ID. Orders created after the change use the new ID.
<!-- Anchor from d3c587f, a790b7e, 31a7a28; storage and files resolve through it from d9180f8 (not yet reviewed). -->
- **Each order remembers its customer ID.** From increment 16, an order records which customer ID applied when it was created, or when it was moved to another customer with **Reassign customer**; a moved order then uses the new customer's ID as it was at the move. Folder names, uploads, **Copy now**, retries and live files all use that recorded ID. Orders created before this release follow the date rule: the customer ID the customer had at the moment the order was created. An addition to an existing project uses the same customer ID as the project's first order. In the rare case where an older order's history is ambiguous, adding packets to it is refused with "Packets can no longer be added to this project." (`ADD_ON_TARGET_UNAVAILABLE`), rather than risk a second folder. If an order's record of its customer ID cannot be confirmed, or its customer is missing or permanently deleted, the portal builds no folder path for it: its folder list is empty, live files show as unavailable, and **Copy now** and **Retry** are refused. The order's pages and lists still open. One error is logged with the order's public ID and the correlation ID, and no name (`ORDER_REF_ANCHOR_INVALID`).
- **Order numbers don't change.** Issued order numbers keep the 4 characters they were built from. New orders use the last 4 characters of the new ID.
- **Issued invoices and receipts keep the old ID.** They show the customer ID they were issued with. Draft invoices, the policy acceptance log and its CSV show the current ID.
- **SharePoint order list.** The `RpCustomerRef` column shows the current customer ID after that order's next sync.
- **Production webhooks.** An order whose Phase I (`P101`) message was already sent keeps the ID it was sent with, on the later phase messages and when you resend, redeliver or retry. Orders whose `P101` has not been sent yet send the new ID. Make sure the production system accepts a new customer ID for a customer it already knows. If the sent ID was never this customer's (for example after the order was reassigned), a resend is refused with "Original Phase I (P101) payload bytes no longer match current customer or pipeline metadata; start a new order workflow or restore the original values."
- **Webhook previews.** Staff see a standard customer ID with the name part hidden, as `RPCUS-•••••••-` and the last 8 characters. Administrators see the full ID; the message that is actually sent is unchanged.
- **Public API.** In `GET /api/v1/customers`, the `id` field stays the same and `customerRef` shows the current customer ID.
- **History.** The old ID stays in **Customer ID history**, still finds the customer in search and is never given to anyone else.

#### Where the customer ID leaves the portal

A standard customer ID contains part of the customer's name, so it is personal data wherever it goes. It leaves the portal in:

- SharePoint and OneDrive folder names (`customers/<customer ID>/…`) and the `RpCustomerRef` column of the SharePoint order list;
- production webhook messages (`customer_id`);
- the public API (`customerRef` in `/api/v1/customers`);
- invoices and receipts, including printed or downloaded copies;
- order numbers, which contain its last 4 characters (random, not from the name).

Mention it in your privacy notice before go-live, and don't paste customer IDs into tickets, chats or alert text when another reference will do.

#### After a permanent deletion

- **The customer and their orders are gone from lists.** Permanently deleting a customer also permanently deletes every order of that customer in the same run. Afterwards neither the customer nor those orders are listed in **Trash** or **Orders**.
- **Policy acceptances.** On **Policy acceptances** (`/admin/policy-acceptances`) and in its CSV, the customer shows as "Deleted account", with "No customer ID" under it and no e-mail address.
- **Retained records.** Issued invoices and receipts keep the buyer name and customer ID they were issued with. The referral ledger and community threads show "Deleted account" where the customer appeared.
- **Folders.** Folders already in SharePoint or OneDrive keep their names.
- **Elsewhere.** The customer ID is removed from the account and never issued again. `/api/v1/customers/{id}` returns 404. If a record of such an order were ever met, no folder path is built and nothing is sent.
- **Retrying a deletion started before the upgrade.** If a permanent deletion was started before the increment 16 upgrade and retried after it, the retry is accepted only for the run already in progress, and the run continues.
- **Open item.** Purge-run records for an order keep that order's number permanently. This has been the case since increment 08 and is not changed in increment 16.
- **Sign out sessions**: revokes every session for that customer (step-up).
- **Credentials** tab: see [Credential administration](#credential-administration).

## Staff and administrators

**Available** — `/admin/staff` ("Staff and administrators").

- **Invite staff member** (step-up): email, name and role (**Staff** or **Administrator**).
- **Change role** (step-up): Staff, Administrator, or **Customer (removes console access)**. Changing a role signs that
  user out everywhere. The last active administrator cannot be demoted.

## Credential administration

**Available** — the **Credentials** tab on a customer's detail page (`customers.credentials.administer`, step-up).
See [ADR 0004](../adr/0004-admin-credential-administration.md).

**Password administration** → **Reset method**:

| Method | What happens |
| --- | --- |
| **Email a set-password link** | Requires a verified email address and ready SMTP. Clears the old password, signs the user out and emails a 24-hour link. |
| **Generate a temporary password** | Shown to you once. The user must choose a new password after completing MFA at the next sign-in. |
| **Enter a temporary password** | Same as above, with a password you type. |

**Multi-factor authentication** → **Reset MFA** removes the user's authenticator, passkeys and recovery codes, so they
enrol again at next sign-in. Use it only after verifying the person's identity outside the portal. A reset also
releases an authenticator app blocked after 50 failed codes.

All of these are audited. You never see a user's existing password or codes.

## Sign-in verification

<!-- delivery maintainer (increment 17): written from assurance/admin.ts, assurance/factors.ts, assurance/emailCodes.ts, identity settings (MFA_DEFAULT_METHOD_CUSTOMER), jobs/mail.ts readiness, mailTemplates lockedTemplate and the client pages on feat/increment-17-email-mfa. -->

**Available from increment 17.** Every account still needs a second step after the password. Each account has one of
three **verification methods**:

| Method | What the user does after the password |
| --- | --- |
| **Authenticator app (QR code)** | Enters the 6-digit code from an authenticator app, or uses a passkey or a recovery code. This is the method every account had before increment 17, and it stays the default. |
| **E-mail code** | Chooses **Send code** and enters the 6-digit code ReadyPackets sends to the account's e-mail address. |
| **Authenticator app or e-mail code** | May use either. Nothing is removed. Sign-in is only as strong as access to the user's mailbox. |

### Where to set a user's method

- **A customer:** the customer's detail page → **Credentials** tab → **Verification method** → **Change**.
- **A staff member:** **Staff** (`/admin/staff`); the **Verification method** column shows each person's method. Use the
  row menu → **Verification method…**.

Both open **Change verification method**. Only **administrators** can read or change a method (checked on the live
role, with `customers.credentials.administer` and a fresh step-up), and your own
account must have signed in with an authenticator app or passkey and must never have been set to e-mail codes. The dialog shows what the change will do before you confirm.

### What each change does

- **Any change** signs the user out of every active session, cancels any e-mail code already sent, sends them an in-app
  notification ("Your sign-in verification method was changed") and writes the audit event
  `admin.user.mfa_method_changed` (previous and new method, whether factors were removed, how many sessions were
  signed out; never a code).
- **To E-mail code:** the user's authenticator app, passkeys and recovery codes are **removed**. If you later move them
  back to an authenticator app, they set one up again at their next sign-in.
- **To Authenticator app or e-mail code:** nothing is removed.
- **To Authenticator app (QR code):** nothing is removed. A user who has no app or passkey sets one up at the next
  sign-in.

The server refuses a change to **E-mail code** or **Authenticator app or e-mail code** when:

- the user is an **administrator** — administrators always use an authenticator app or passkey;
- the account signs in through **single sign-on** — those accounts always use their app or passkey rules, never e-mail
  codes;
- the user's e-mail address is **not verified**;
- outgoing security mail is **not ready** (see below).

**An account that has ever been set to e-mail codes (E-mail code, or Authenticator app or e-mail code) can never be made an administrator, even if no code was ever used**, and even after it is moved back to an authenticator app. Promotion is also refused for an account without an authenticator app or passkey.
To give that person administrator rights, create a new account for them.

### Default for new customers and customer self-service

<!-- delivery maintainer (increment 23): labels from client/src/features/platform/pages/SignInVerificationPage.tsx, client/src/lib/mfaMethod.ts, client/src/features/assurance/components/SignInVerificationCard.tsx, client/src/features/auth/pages/MfaChoicePage.tsx and CredentialsTab.tsx; rules from server/modules/identity/mfaMethod.ts, server/modules/assurance/factors.ts and methodChange.ts on feat/increment-23-mfa-self-choice, and docs/engineering/INCREMENT_23_CONTRACT.md. -->

**Settings** → **Sign-in verification** (`/admin/settings/sign-in-verification`). Administrators only. Saving needs a
fresh strong step-up (authenticator app or passkey). Each changed setting writes its own audit event. These settings are not in
the generic settings editor and are not included in configuration export or import.

From increment 23 the page has three settings and one **Save settings** button:

| Setting (label on the page) | Choices | Default |
| --- | --- | --- |
| **Default for new customers** | **Authenticator app (QR code)**, **E-mail code**, **Authenticator app or e-mail code**, **Let the customer choose at first sign-in** | **Authenticator app (QR code)** |
| **Methods customers may choose** | **Authenticator app (QR code)** (always on, cannot be cleared), **E-mail code**, **Authenticator app or e-mail code** | Authenticator app and E-mail code |
| **Customers can change their own method** | on or off | off |

- **Upgrading changes nothing.** The defaults keep the behaviour from before increment 23: new customers get the
  authenticator app and nobody can change their own method. To use the new options on an existing installation, choose
  **Let the customer choose at first sign-in** and/or turn on **Customers can change their own method**, then
  **Save settings**.
- **Default for new customers** applies only to customer accounts created after you save, whether they register, are
  invited or are imported without a method. Existing accounts keep their method. Staff and administrators are not
  affected; they are always set by an administrator.
- **Methods customers may choose** limits both the first-sign-in choice and later changes. It never changes an
  account's current method. An account already on a method outside the list keeps it until an administrator changes it.
- The page shows **Customers waiting to choose at first sign-in** (a count only) and warns when a combination does
  nothing useful:
  - "Customers will not be asked to choose, because only the authenticator app can be chosen at first sign-in."
  - "E-mail codes are offered, but outgoing mail is not ready. Customers cannot use e-mail codes until mail delivery
    works."
  - "Customers can change their method, but only one method is allowed, so there is nothing to switch to."
- Audit events: `admin.settings.mfa_default_changed`, `admin.settings.mfa_customer_methods_changed`,
  `admin.settings.mfa_self_change_changed`. They contain no names or addresses.

#### What customers see at first sign-in

When **Let the customer choose at first sign-in** is saved, a new local customer who has verified their e-mail
address sees **Choose how to verify your sign-in** (`/mfa/choose`). The options are **Authenticator app** and
**E-mail code**, under the note "E-mail codes are the weaker option, because anyone who can read your inbox can read
the code." **Authenticator app or e-mail code** is never offered at this step; a customer can add it later on their
Security page if it is allowed.

- The choice is recorded only when the customer completes it: an authenticator app is confirmed with its first code,
  or the first e-mail code is accepted. Until then, **Choose a different method** goes back to the choice. A setup
  that is abandoned records nothing, and the customer is asked again at the next sign-in.
- If outgoing mail is not ready, **E-mail code** is shown as not available and the customer can still pick the app.
- If only the authenticator app can be chosen, there is no choice step and the customer sets up an app as before.
- When the method is recorded, the customer gets the security e-mail "Two-step verification is set up for your
  ReadyPackets account" and an in-app notification. Audit: `auth.mfa_method.choice_started`,
  `auth.mfa_method.choice_reset`, `auth.mfa_method.chosen`, `auth.mfa_method.choice_denied`.

#### What customers can change themselves

When **Customers can change their own method** is on, a local customer's **Security** page (`/account/security`)
shows **Sign-in verification** with **Switch to a different method**. Only methods in **Methods customers may choose**
are offered. Single sign-on accounts, staff and administrators cannot change their own method. Customers also cannot
switch while they are still waiting to make their first choice, or while signed in through single sign-on.

1. The customer picks a method and presses **Switch to …**, then confirms it's them with their **current** method:
   - moving to **E-mail code**, or from the authenticator app to **Authenticator app or e-mail code**, needs the
     authenticator app or a passkey; a recovery code is not accepted;
   - moving to the authenticator app also accepts a recovery code, or an e-mail code if the account has no app or
     passkey.
2. The customer proves the new method before it takes effect: a code from a newly set-up authenticator app, or an
   e-mail code sent to their verified address (**Verify and switch**). The only case with no new proof is moving from
   **Authenticator app or e-mail code** to the app, when an app or passkey is already set up.
3. Moving to **E-mail code** removes the authenticator app, passkeys and recovery codes. The page says so first and
   offers **Keep your app and add e-mail codes** when that method is allowed.
4. When the change completes, the customer's other sessions are signed out. The current session stays signed in.

Limits:

- **Waiting period:** for 24 hours after a password reset or change, or after an administrator **Reset MFA**, a
  customer cannot switch to a method that adds e-mail codes (**E-mail code** or **Authenticator app or e-mail
  code**). Switching to the authenticator app is never held back. The page shows "Temporarily paused after a recent
  security change." and the time from which the switch is possible.
- **At most three completed changes in any 24 hours** per account. After that the page shows "You have reached the
  limit on verification changes for now." with the time of the next possible change.
- Requests are also rate-limited.

Every completed change sends the mandatory security e-mail "You changed how you verify your ReadyPackets sign-in" and
an in-app notification, whatever the customer's notification preferences. Neither contains a code or a sign-in link.
Audit: `auth.mfa_method.self_change_started`, `auth.mfa_method.self_changed` (with whether factors were removed and how
many sessions were signed out), `auth.mfa_method.self_change_denied`, `auth.mfa_method.self_change_cancelled`.

#### On the customer's Credentials tab

The customer's detail page → **Credentials** tab → **Verification method** also shows:

- **Waiting for the customer to choose at next sign-in** for an account that has not chosen yet;
- **Last changed** with the date and who made the change (**Customer**, **Administrator** or **Customer (first
  sign-in)**), or "No change recorded since this feature was installed" for accounts not changed since the upgrade. The
  audit log holds earlier changes.

Your **Change** still works at any time and takes precedence. It ends a pending first choice or a customer's change in
progress and signs the customer out of every session, as before. **Reset MFA** keeps the method and starts the 24-hour
waiting period described above.

### When mail is down

E-mail codes need a real outgoing mail route. ReadyPackets treats security mail as **ready** only when the built-in
security-code template is present, mail is not in capture (test) mode, a sender is configured and the primary or
secondary mail route is ready. When it is not ready:

- you cannot move anyone to an e-mail method;
- users set to **E-mail code** see a message that codes cannot be sent right now and cannot finish signing in;
- users set to **Authenticator app or e-mail code** can still use their app or passkey.

What to do: fix the mail route first (**Jobs, schedules, mail and maintenance**). If a user must sign in before then,
verify who they are outside the portal and change their method to **Authenticator app (QR code)**; they set up an app
at their next sign-in.

### Limits on e-mail codes

A code works for **10 minutes** and only once; sending a new code cancels the old one. A user can ask for a new code
after 60 seconds, at most 5 times in 15 minutes and 20 times a day. Each code allows 5 tries; after 30 wrong codes in a
day, or growing waits from the tenth wrong code in a row (30 seconds, doubling up to 1 hour), sending and checking are
paused. These events are audited as `auth.email_code.sent`, `auth.email_code.send_denied`, `auth.email_code.verified`,
`auth.email_code.denied` and `auth.email_code.locked`. No code ever appears in a log, audit row or error message.

### The security-code e-mail template

The template **`auth.mfa_email_code`** (subject "Your ReadyPackets sign-in code") is **locked** in the Template Centre. It is listed
as locked, but it cannot be customised, previewed, test-sent or used by an automation, and any earlier published
override is ignored, so the message cannot be changed to leak or alter the code. It is always sent with the built-in
text inside your company e-mail branding.

See also the [security notes](../security/THREAT_MODEL.md#10c-increment-17--e-mail-codes-as-a-second-factor).

## Catalog, matrix import and bundle rule

- **Catalog** (`/admin/catalog`, `catalog.manage`) — **Available**. Create and edit product groups and products:
  - **Group dialog**: **Packet number** (*"Only for packet groups. Leave empty for other groups."*) and **Group key**
    (*"Optional import key, e.g. packet-1."*). Packet group cards show a **Packet N** badge.
  - **Product dialog**: **Tier** (**Basic**, **Standard** or **Premium** — shown and required for packet groups),
    **Outcome**, **Timeline** and **Deliverables** (*"One per line as: Title | detail. When set, the features list is the
    deliverable titles."*). Non-packet products leave packet number and tier unset.
  - Editing a product's name, price, outcome, timeline or deliverables publishes a new, immutable product version; existing
    orders keep the snapshot they were placed under.
  - For packet products, the server enforces quantity `1` and at most one tier per packet in a single order.
- **Importing the Master Offerings Matrix** (`ops:catalog-import`, command line) — [ADR 0022](../adr/0022-offerings-matrix-as-catalog-data.md):
  - Fresh installations start with an empty catalog; no packet names or prices are hardcoded in application code.
  - Load or update `data/catalog/readypackets-offerings-v3.0.json` (validated against `data/catalog/offerings.schema.json`):
    - Preview without writing: `pnpm ops:catalog-import --dry-run` (or `--file <path> --dry-run`).
    - Apply idempotently: `pnpm ops:catalog-import` (or `node dist/ops/catalog-import.js --file <path>` on a deployed host).
  - The command runs as an audited operator session: it creates missing groups and products by `groupKey` / `productKey`,
    creates a new product version only when content or price changed, configures the bundle rule below, and prints a
    summary. It never deletes catalog items and refuses any file that fails schema validation.
  - **Packet 7 ("The All-In")** is not a catalog product — it is how multi-packet bundle orders are represented, governed
    by the bundle rule below. **Packet 8** is recorded under `reserved` in the data file as unlisted and is not imported
    (if ever authorized, an administrator can add a product manually in **Catalog**).
- **Bundle discount** (**Bundle discount** card → **Edit bundle discount** at the top of `/admin/catalog`, setting key
  `orders.bundle_rule`, audited as `catalog.bundle_rule.changed` and `platform.setting.changed`):
  - Dialog fields: **Apply the bundle discount**, **Required packets** (comma-separated, set to `1, 2, 3, 4, 5, 6` by the
    matrix import), **Discount (%)** (`15` for the Master Bundle) and **Label** (for example `The All-In (Master Bundle)`).
  - Off by default on a blank installation until imported or enabled by an administrator.
  - When enabled and an order contains every required packet (at any combination of **Basic**, **Standard** or **Premium**
    tiers), the server applies the percentage discount (rounded half up) to the order subtotal (`total = subtotal - discount`)
    and snapshots **Subtotal**, the discount **Label** and **Total** on the order. Existing orders keep their amounts, and
    the browser never sends prices or discount amounts.
- **Workflows** (`/admin/workflows`, `workflows.manage`) — **Available**. View and publish versioned order workflows.
  Orders stay bound to the version they started with.

## Policies, questionnaires and invoices

**Available** — `/admin/policies`, `/admin/intake`, `/admin/intake/submissions` and `/admin/invoices` (see
`server/modules/compliance/API.md`).

- **Policies** (`/admin/policies`, `policies.manage`, step-up to write): write drafts, publish immutable versions
  (SHA-256 content hash locked), mark a policy as required or as needing a typed signature, and view acceptance evidence.
  Published versions cannot be edited or deleted. Before enabling the **Production pipeline**, ensure your published
  customer privacy notice (and `/privacy`) reflects that order metadata, client name and email are sent to the production
  pipeline when Phase I is started.
- **Questionnaires** (`/admin/intake`, `intake.manage`): build intake questionnaires scoped by default, catalog item or
  workflow, and publish immutable versions. Staff review customer submissions under **Intake review**
  (`/admin/intake/submissions`, `intake.review`).
- **Invoices** (`/admin/invoices`, `invoices.manage`, step-up to write): create a draft for an order, issue it
  (sequential number), void an unpaid or fully refunded invoice, and record manual payment or refund evidence with an
  idempotency key. Online card payment is **disabled in this release**.

## File administration

**Available** — `/admin/files`.

- **Upload rules**: maximum size per file, maximum request size, files per upload, trash retention in days, built-in
  format checkboxes, and **Custom document extensions** (increment 28.4; up to 200 lowercase alphanumeric extensions,
  1–16 characters). Built-in formats keep strict magic-byte inspection; custom extensions are stored as opaque
  `application/octet-stream` downloads only (never rendered inline or opened in the in-portal Word editor). The portal
  checks the start of each custom-extension file and refuses files that begin as a program, script, web page, SVG, or
  XML; this is not a virus scan, and OLE/ZIP containers and archive contents are not inspected. Executables, scripts,
  active web markup, disk images, and macro-enabled Office extensions are always blocked by server policy and cannot be
  added (shown read-only under **Always blocked extensions**); enabling archive extensions (such as `zip` or `7z`) shows
  a warning that archives are stored uninspected. Workflow document tasks with no type restriction offer and accept
  enabled custom extensions, while tasks restricted to named formats only accept those named formats. Changes require
  step-up, record added and removed custom extensions in the durable audit log, and appear live in customer and staff
  upload panels and order wizard upload steps.
- **Recorded storage usage**: counts for stored versions and files in trash (not disk capacity).
- **Antivirus scanning**: the production build has **no scanner configured** (`files.antivirus` health component).
  The page says so.

## Settings and features

- **Settings** (`/admin/settings`, `platform.settings.manage`) — **Available**. Settings are grouped by module. Every
  change requires step-up, uses optimistic concurrency (a conflict if someone changed it first) and is audited. Secrets
  are write-only: the page shows only whether a secret is set and when. **Remove secret** stops dependent features.
  Settings that belong to a dedicated page show a link to it. Some can be changed only on that page, for example the
  trash retention settings (increment 09): the generic change and configuration import refuse them.
- **Settings with their own page (increment 24)**: settings that have their own page (the SMTP, Microsoft Graph and
  Stripe connections, their secrets and switches, the off-site backup policy, the two Files settings and the two
  attention-alert settings) can be changed only on that page. The generic settings editor, the **Features** page and
  the API refuse them (`SETTING_OWNER_MANAGED`) with a link to the owner page. Other settings with an owner page can
  still be changed in the generic editor, but only with the owner page's capability.
- **Features** (`/admin/settings/features`) — **Available**. Installation-wide switches. All default to **off**.

| Feature switch | Owner |
| --- | --- |
| Scheduled daily backups and verification | backup |
| Automated scheduled retention pruning | backup |
| Off-host backup replication | backup |
| Outbound SMTP mail | integrations |
| Microsoft Clarity analytics | integrations |
| PostHog analytics | integrations |
| Stripe webhook adapter | Stripe setup (`/admin/payments/setup`); available from increment 07, off until activated |

Do not turn on the in-app backup schedule if the host uses the `readypackets-backup.timer` systemd timer. Use only
one scheduler ([INSTALL.md](../operations/INSTALL.md#backups-and-audit-forwarding)).

## Sign-in page presentation

**Available** — `/admin/settings/presentation` ("Sign-in page").

- **Slides**: title, text and an image with a required **Image description** (alt text). The sign-in page shows only
  the form when there are no slides.
- **Advance slides automatically** and **Seconds per slide**: visitors can always pause, and a reduced-motion
  preference turns autoplay off.
- **Support text** and **Show an announcement** (a short banner above the sign-in form, with a tone).
- **Images**: PNG, JPEG or WebP up to 2 MiB. Metadata is removed and images are served with strict headers. An image
  used on a slide cannot be deleted.

## Configuration export and import

**Available** — the **Configuration** tab of **Portable transfer** (`/admin/portable?tab=configuration`; the old
address `/admin/settings/transfer` redirects there). Increment 24 replaced the earlier settings file with an
encrypted format (version 2).

**Who can use it.** An administrator with a full session and `platform.settings.manage`. Each setting that has its
own capability also needs that capability, and connection settings need their owner's capability (below). Export,
preview and apply each ask for a fresh identity check (step-up). They are refused while jobs drain for maintenance.

### Export a configuration file

1. Tick the **Categories to export**. Every category is ticked by default except **Connections** (the SMTP, Microsoft
   Graph and Stripe connection settings and the off-site backup policy). **Select defaults** and **Clear all** reset
   the ticks.
2. Enter an **Export passphrase** of 16 to 512 characters and confirm it.
3. Choose **Encrypt and export**, then download the file.

- **Always encrypted.** The whole file is encrypted with the passphrase (scrypt key derivation, AES-256-GCM). It holds
  setting keys and values only. Categories and labels are worked out again by the installation that imports it.
- **Never in the file:** secrets (passwords, client secrets, API keys), settings bound to this server (for example the
  recovery sandbox folder and the PostHog allowed origins), owner-only settings (customer sign-in methods, trash
  retention) and any `…Last4` bookkeeping value. The result lists the secrets to re-enter on the destination.
- **What this file does not carry** (also shown on the tab): SSO connections, SIEM destinations, storage connections,
  mail templates, the order status catalogue, products and prices, policy texts, automations, intake forms and secrets.
- **Size.** A file is at most 240 KiB. If the selected categories are larger, the export is refused: export fewer
  categories.

**Treat the passphrase as a secret.** A configuration file is bound to its passphrase, not to an installation: anyone
who knows the passphrase can make a valid file. Keep the passphrase apart from the file, and **import only files you
made yourself**.

### Import a configuration file

1. **Choose a configuration file** and enter its **Import passphrase**.
2. Choose **Preview changes** (step-up). Nothing changes yet. The preview shows each setting with its category and
   **Old → New** values (long values are cut and marked **Truncated**), with **To add**, **To change**, **Unchanged** and
   **Rejected** counts. The installation reads only keys and values from the file; category, label and every check
   come from this installation's own rules, so a file cannot change them.
3. Tick the **Categories to apply**. **Connections** is unticked by default, as at export.
4. Read the list of secrets to re-enter and the list of skipped settings. A setting this installation does not know is
   skipped and never applied.
5. If the preview lists **Confirm access-critical settings**, tick each one. These are the session time-outs, the
   SMTP and Microsoft Graph mail connections and their flags. When mail delivery goes off, the preview says how many
   accounts sign in with an e-mail code and cannot sign in until mail is verified again, and that no one can reset a
   password by e-mail.
6. Choose **Apply selected categories** (step-up). Every change in the selected categories is applied together or
   not at all. A rejected setting in a selected category blocks the apply; untick that category or fix the source.
   If anything changed on this installation since the preview, the apply is refused: preview again.

**Connections (SMTP, Microsoft Graph, Stripe, off-site backup).** They are applied only through their owner's own
checks, the same ones as on their own pages, and need the owner's capability with a fresh identity check:
`integrations.manage` or `mail.manage` for SMTP and Graph, `integrations.manage` for Stripe, and
`backup.retention.manage` plus `storage.manage` for the off-site policy. Without that capability the setting is
skipped, named with the capability it needs, and the rest still applies.

- If the file changes a connection's endpoint or identity (for SMTP: host, port, TLS mode or username), the stored
  password or secret is cleared, the connection is no longer verified and its switch is turned off. Re-enter the
  secret and verify the connection on its own page. A switch turned off this way stays off even if the file says on.
- A switch the file turns on is checked for a complete connection first. An incomplete one is rejected.
- The Stripe connection switch can never be turned on by an import in this release: a file with it on is rejected
  (`INCOMPLETE_CONNECTION`) and blocks the **Connections** category. Leave **Connections** unticked or export the file
  again with the switch off.
- The SMTP mail-server address check (DNS) runs only when **Connections** is ticked on apply. A host that fails it is
  shown as rejected in the preview. A host that differs only in letter case is the same server: the password and
  the verified state stay.

**Attention alerts** are applied through the alerts' own checks and need `platform.settings.manage` and
`ops.alerts.manage`. Without them the two alert settings are skipped and named with both capabilities.

**Older files (version 1).** A version 1 file that is signed with its passphrase and holds no secrets still imports,
with the same preview. Its connection settings go to the **Connections** category and are applied only through the
owner's checks above; an older or partial connection setting is rejected and blocks the apply only when
**Connections** is ticked. A version 1 file with only a checksum, or with secrets, is refused: upgrade the source portal
and export again.

**Messages you may see.**

| Message (code) | Meaning |
| --- | --- |
| Wrong passphrase or changed file (`INTEGRITY_MISMATCH`) | The passphrase is wrong, or the file was changed after export. |
| `CONFIG_FORMAT_UNSUPPORTED` | Not a configuration file this release reads, or a version 1 file with a checksum only or with secrets. |
| `DOCUMENT_TOO_LARGE` / `DOCUMENT_MALFORMED` | Larger than 240 KiB, or not a well-formed configuration file. |
| `PREVIEW_STALE` | Settings changed since the preview. Preview again. |
| `IMPORT_HAS_REJECTIONS` | A selected category has a rejected setting. |
| `CONFIG_ACCESS_CRITICAL_UNCONFIRMED` | Not every access-critical change was confirmed. |
| `KDF_BUSY` | Another file is being encrypted or decrypted. Try again shortly. |

This moves configuration only. For business data use [Portable transfer](#portable-transfer); for disaster recovery
use [Backups](#backups-and-restore).

## Audit centre

**Available** — `/admin/audit` and its sub-pages. See [ADR 0006](../adr/0006-audit-trail.md) and
[Logging and audit](../operations/LOGGING_AND_AUDIT.md).

| Page | Capability | Use it to |
| --- | --- | --- |
| **Audit center** `/admin/audit` | `audit.read` | Search by ID, quick filters or the AND/OR builder; open event detail; pivot on actor, resource or request; reveal a source address (audited); add events to a case; save a search |
| **Saved audit searches** `/admin/audit/saved` | `audit.read` | Reopen saved searches; delete your own |
| **Investigation cases** `/admin/audit/cases` | `audit.read` (changes `audit.cases.manage`) | Create cases, set status, attach events, add encrypted notes |
| **Audit exports** `/admin/audit/exports` | `audit.export` (step-up) | Request exports with a manifest and SHA-256; at most 3 active per user |
| **Audit integrity** `/admin/audit/integrity` | `audit.read` (checkpoints `audit.retention.manage`) | Verify the hash chain; create signed checkpoints |
| **Audit retention** `/admin/audit/retention` | `audit.retention.manage` (step-up) | Set policies, place and release legal holds, preview and run retention (type `REMOVE` to confirm) |

Every search and view in the audit centre is itself audited. Store checkpoint evidence off the host. The current
database profile does not enforce append-only separation, so review that before setting retention.

## SIEM forwarding

**Available** — `/admin/siem` (`siem.read`; changes need `siem.manage` and step-up).

1. **New SIEM destination**: name, **Forwarding format** (syslog over TLS per RFC 5425, JSON lines over TLS, CEF over
   TLS, or OTLP over HTTPS), receiver host and port, **Minimum severity**, and for OTLP the path and an authentication
   header. Certificate verification is always required; add a CA bundle and client certificate for mTLS if needed.
2. The receiver must also be allowed by the installation's outbound egress policy. **Allow an approved private network
   receiver** is needed for private addresses.
3. A new destination **starts paused**. Send a test, confirm receipt at the collector, then enable it.
4. The destination page shows **Summary** (delivery health, backlog, circuit state, latest test), **Delivery log**
   (7 days of tests and exceptions) and **Quarantine** (dead letters you can replay or purge).

Events are pseudonymised before they leave the portal. Secrets are write-only. See `server/modules/siem/API.md` for
the delivery and ordering guarantees.

## Jobs, schedules, mail and maintenance

**Available** — `jobs.read`; actions need `jobs.manage`, maintenance and acknowledgement need step-up.

- **Jobs** (`/admin/jobs`) and **Job details**: state, attempts and outcome. Cancel queued jobs; retry only jobs
  classified as safe. A job with an **unknown** outcome is never retried automatically. Check the provider, then
  **acknowledge** it; that is an attestation and does not change the outcome.
  - **Interrupted housekeeping (increment 20).** A scheduled run of one of ten database-only housekeeping jobs
    (`audit.chain.seal`, `audit.chain.sweep`, `audit.checkpoint.create`, `audit.retention.run`,
    `security.correlation.run`, `http.rate_limit.cleanup`, `protection.cleanup`, `protection.signin_bans.cleanup`,
    `orders.increment07.startup`, `backup.remote_copy.sweep`) that is interrupted by a worker stop, a lost or expired
    lease, an interrupted settlement or a short database fault shows as **Failed** with the line "Interrupted; the next
    scheduled run does this work" under Status, and in the **Reason** row of **Job details**. It needs no
    acknowledgement and is not run again; the next scheduled run does the work. Any other error still gives an
    **unknown** outcome.
  - **A scheduled job is not completing (increment 20).** When one of those schedules has 3 runs in a row that did not
    complete (failed, interrupted or unknown; canceled runs are not counted), a callout with that title appears above
    the list on **Jobs** and on **Maintenance**: "{schedule} has not completed for {n} scheduled runs in a row, since
    {time}." On **Jobs**, **Show these runs** filters the list by that job type; on **Maintenance**, **Open Jobs** goes
    to the list. Open the latest run and check its reason. The callout has no button and is not cleared by
    acknowledging runs: it disappears when a run of that schedule completes. The audit log and SIEM get
    `job.schedule.not_completing` (ERROR) when it appears and `job.schedule.recovered` (INFO) when it clears.
  - **Awaiting reconciliation (increment 22).** On **Jobs**, the **Status** cell of an unknown-outcome job shows
    **Awaiting reconciliation**, or **Recorded** with the time once a reconciliation is recorded. **Awaiting
    reconciliation (N)** lists only the jobs still awaiting it (the jobs that stop an upgrade). On **Maintenance**,
    **Review N jobs awaiting reconciliation** opens that list.
  - **Record reconciliation for several jobs (increment 22).** Needs `maintenance.manage` and step-up. Tick jobs, or
    press **Select all N awaiting reconciliation** (at most 100 per request, oldest first), then **Record
    reconciliation for N selected**. The dialog groups the jobs by type as **External effect** or **Housekeeping**.
    When an external-effect type is selected, check the other system first and tick **I have checked the other
    systems for the job types listed**. Type `RECONCILED`, press **Record reconciliation** and confirm it's you. Each
    job follows the same rule as **Record reconciliation** on **Job details**: nothing is re-run, retried or resent,
    the job cannot be retried afterwards, and a job that is no longer awaiting reconciliation is skipped. The upgrade
    check is unchanged. The result lists jobs that were skipped or not confirmed.
  - **Find a batch in the Audit Centre.** The result shows an **Audit reference**. Use **Copy audit reference**, or
    **View audit entries for this batch** (needs `audit.read`), which opens the [Audit centre](#audit-centre) with the
    reference in **Find by ID**. It finds the batch summary `job.unknown.batch_reconciled` and one
    `job.unknown.acknowledged` per reconciled job; each acknowledgement also keeps its job's own correlation ID. In a
    CEF SIEM destination, search by the trace ID (`cs2`) instead, because CEF carries no request ID.
- **Schedules** (`/admin/schedules`): recurring jobs. Missed slots are skipped, not replayed.
- **Mail** (`/admin/mail`): the outgoing queue and attempts without recipients or content. "Accepted" means the mail
  transport accepted the message, not that it was delivered. Ordinary outgoing mail retries automatically on definite
  transient transport refusals (waiting 1 minute and doubling up to 60 minutes, stopping when the validity window
  expires); unknown outcomes, unconfigured/held transports, and permanent refusals are never retried automatically.
  Queued and resendable messages show **Valid until** with their expiry time; an expired message states that it was not
  sent within its validity window, its content was removed, and it cannot be resent. Administrators with `mail.manage`
  can adjust **Maximum delivery attempts** (`1`–`15`, default `8`, covering about 2 hours at default or about 9 hours
  at 15 attempts, after which a failed message stays available for manual **Resend** until **Valid until**) and **Retry
  validity window (hours)** (`24`–`168`, default `72`, applying only to newly queued ordinary mail while keeping
  existing rows, shorter explicit windows, sensitive-link mail, and one-time codes on their own existing limits) under
  **Automatic retries and validity window** on **E-mail delivery** (`/admin/email-delivery`); note the privacy
  trade-off that encrypted unsent content for ordinary mail is kept for up to the configured number of hours until
  delivery succeeds or the window expires. **Captured mail**
  exists only in development and test; preview and production refuse capture.
- **Maintenance** (`/admin/maintenance`): pause new worker claims and watch the queue drain before an upgrade.
  "Drained" applies to this queue only. Follow the upgrade runbook in [INSTALL.md](../operations/INSTALL.md#upgrade-and-rollback).

## Backups and restore

**Command line and systemd today.** Console pages (**Backups** `/admin/backups`, backup detail, **Restoring a backup**
`/admin/backups/restore` and **Backup retention** `/admin/backups/retention`, all `backup.read`) are **in progress**:
they exist in the working tree but were not committed when this guide was written. In the native profile the web and
worker processes deliberately do not receive the backup key, so use the command line there.

- One-off: `sudo systemctl start readypackets-backup@cli.service`, or `tsx scripts/ops/backup/run-backup.ts --verify`.
- Scheduled: `readypackets-backup.timer` (do not also enable the in-app schedule).
- Verify: `scripts/ops/backup/verify-backup.ts`. Verification is not a restore test.
- Restore drill: `scripts/ops/restore/restore-isolated.ts`, only into an empty isolated database and storage directory.
- Copy encrypted archives off the host and escrow the backup key separately from the archives.

Details: [INSTALL.md](../operations/INSTALL.md#backups-and-audit-forwarding) and `server/modules/backup/API.md`.

## Portable transfer

**Available** — `/admin/portable` (`portable.export` / `portable.import`; every change and download needs step-up).
This is a business-data transfer between ReadyPackets installations, **not a backup**.

- **Export**: **New export** → choose all records or selected customers and orders ([Choosing business
  records](#choosing-business-records)) → set a transfer passphrase. Keep the passphrase separate from the package.
  Downloads expire after 24 hours.
- **Import**:
  1. **Upload a package**. It is quarantined and cannot change anything yet.
  2. **Verify and plan** with the package passphrase. This dry run shows the exact plan. There is no email-based
     linking, no overwrites and no active credentials. Imported orders are read-only.
  3. **Approve** the plan.
  4. Review **Reconciliation**.
  5. A **different administrator** gives final acceptance after independently confirming access, locks and downloads.
- Checkpoints, held content and uncertain outcomes (`held-unknown`) are shown on the import page.
- **Not transferred**: promotions (codes, batches, redemptions), cart upsell offers and carts. Recreate promotions
  on the target. Imported orders keep their promo discount amount and label as history.
- **Not transferred (increment 06)**: the business export leaves out payment receipts and receipt refund notes, policy notices and enforcement records, security incidents, order task notes and waivers, and saved reports. The package manifest lists each exclusion. Backups include all of them.
- **Not transferred (increment 21)**: stamped accepted policy copies, because they contain personal data. Imported
  acceptances have no stamped copy.
- **Workflows** are moved separately with workflow export/import (drafts only). Portable transfer carries the
  workflow key only as inert history.
- **Trash (increment 09)**: only an **all records** export carries items in the trash and deleted-item placeholders
  (tombstones); exports of selected customers or orders read live items only. An export refuses while a permanent
  deletion is half-finished (`PORTABLE_PURGE_IN_PROGRESS`). An import never brings back an item that the target has
  already started deleting or has deleted (`IMPORT_ORDER_PURGED`).
- **Backups** cover every table, but encrypted promo codes and keyed hashes restore correctly only with the same
  encryption and blind-index keys.

From increment 24, `/admin/portable` has three tabs: **Business records**, **Workflows** and **Configuration**.

### Choosing business records

**New export** → **Choose scope**:

- **All available business records**, as before.
- **Selected customers and orders**: search and select from paged tables.
  - **Customers**: search by exact e-mail, customer ID prefix or name prefix, and filter by status.
  - **Orders**: filter by customer public ID, status key, created from/to dates and reference prefix.
  - Tick rows, or choose **Select all N matching customers** / **orders**. Customers and orders can be mixed.
  - The tables need `customers.read_all` (customers) and `orders.read_all` (orders). A role without one is refused
    and the refusal is recorded. Every search is recorded, without the search text.
- **Enter public IDs instead** (1 to 100 IDs per kind), as before.

**What travels.** A selected customer brings their profile and every live order they own. A selected order brings its
whole order group (the first order of the project and every order added to it) and its owner's profile. Each order
brings the records under it, as before. A record selected twice travels once. Only live records can be picked; items
in the trash travel only in an all-records export.

**Review and encrypt** shows totals worked out by the server: **Customers included**, **Orders included**, **Orders
added via order groups**, **File versions** and **Total file size**. Then set the transfer passphrase.

**Who can export.** Every portable export, whole or selected, needs `customers.read_all` and `orders.read_all`
besides `portable.export`. The built-in administrator role has all three.

**Limits.**

- At most 500 customers and 500 orders selected (ticked rows and matching rows together, counted once). A filter
  matching more than 500 cannot be used with **Select all matching**; narrow it. A request listing more than 500 IDs
  is refused as malformed (HTTP 400).
- At most 10,000 customers and 10,000 orders in the package, 1,500 file versions, 128 MiB for any single file and
  192 MiB for all files together. A breach is shown before the passphrase step and names the limit, for example "This
  selection has more than 1,500 files. Select fewer records."
- A customer search too broad to count reliably is refused: "Too many records match this filter. Narrow the search
  and try again."
- If a filter used with **Select all matching** grows past 500 after the preview, the export is refused as too
  large. Preview again with a narrower filter.
- If the matching records change between the preview and the export (even to a different set of the same size), the
  export is refused: "The matching records changed since your preview." Preview again.

The package format (format 3) is unchanged.

### Workflows tab

The tab lists the workflows with checkboxes: **Export selected**, **Export all** and **Import workflows** (drafts only,
as before). From increment 24, a workflow export needs a fresh identity check, uses the stricter rate limit, and is
refused while jobs drain for maintenance; the import preview and import are refused then too.

### Finding transfer refusals in the Audit centre

- A refusal for the role on a transfer procedure is recorded as `authz.access.denied`, and a missing identity check
  when starting an export as `authz.step_up.required`, each with the procedure name (for example
  `portable.admin.startExport`). These are written before the transfer service is reached, as before increment 24.
- `portable.authorization.denied` is the inner check inside the transfer service, for example a customer search
  without `customers.read_all`.
- A refused export is `portable.export.refused`, with the reason code and, for a limit, the limit's name.
- A refused configuration import is `platform.config.import.refused`, with the reason code.
- Other events: `portable.selection.searched` and `portable.selection.previewed` (counts and filter names, never the
  search text or the IDs), `platform.config.exported`, `platform.config.import.previewed` and
  `platform.config.imported` (categories and counts, never values). All are in the SIEM catalogue.

Package format and the offline `verify` tool: [portable/docs/CONTRACT.md](../../portable/docs/CONTRACT.md), [portable/API.md](../../portable/API.md) and `server/modules/portable/API.md`.

## Integrations

The dedicated console pages are **in progress** (working tree, not committed when this guide was written):
**Integrations** `/admin/integrations`, **E-mail (SMTP)** `/admin/integrations/smtp`, **Analytics**
`/admin/integrations/analytics` and **Outbound connections** `/admin/integrations/egress`, all `integrations.manage`.
Until they land:

- Turn providers on or off on **Features**, and set their values on **Settings** (groups **mail** and **analytics**).
- SMTP: configure an approved host with authenticated TLS, then confirm delivery to an approved inbox. Never enable
  mail capture in production ([INSTALL.md](../operations/INSTALL.md#install-and-enroll-the-first-administrator)).
- **Off until configured** (available from increment 07): Stripe online payments (`/admin/payments/setup`), SAML single
  sign-on (`/admin/sso`) and Microsoft 365 / SharePoint file sync. Until then, staff record offline payments, local
  sign-in with MFA is the only method, and local encrypted storage is the file backend.

## Production pipeline (Phase I and Phase II webhooks)

**Available** — **Production pipeline** (`/admin/integrations/production`, `integrations.manage`, step-up to save settings)
and the console-only **Production** tab on `/admin/orders/:orderId/production` (`orders.production.trigger`). Off by default;
no live URL, credential or canon version ships with the portal ([ADR 0023](../adr/0023-production-pipeline-webhooks.md)).

### Configuring the production pipeline

1. **Allow outbound egress**: on **Outbound connections** (`/admin/integrations/egress`), add an allow-list rule for your
   webhook receiver host with purpose `webhook`. Destinations must use `https://`, pass pinned DNS resolution, and
   redirects are refused.
2. **Pipeline settings** on `/admin/integrations/production` (step-up on **Save settings**, audited as
   `integration.production.settings.changed`):
   - **Enable production pipeline webhooks** switch.
   - **Canon version** (required before enabling, for example `ReadyPackets_Production_v2.0`; no default).
   - **Request timeout (seconds)** (default `10`, maximum `30`).
   - **Run mode** (default `production`, pattern `^[a-z][a-z0-9_]{0,31}$`).
   - **Phase I (P101) webhook URL** and **Phase II (P201) webhook URL** (`https://` only). Webhook URLs embed secret tokens
     and are stored encrypted — the page shows only the host and last 4 characters, with **Remove saved Phase I (P101)
     webhook URL** / **Remove saved Phase II (P201) webhook URL** controls.
   - **Authorization header name** and **Authorization header value** (optional; value is write-only encrypted, with
     **Remove saved authorization header value**).
3. **Destination allowlist check**: choose **Test Phase I (P101) destination** and **Test Phase II (P201) destination** to
   dry-run the configured URLs against the egress policy and DNS without sending any webhook payload.

### Starting Phase I (P101), starting Phase II (P201) and re-sending

Day-to-day operator steps are in [Staff guide — Starting Phase I and Phase II](./STAFF_GUIDE.md#starting-phase-i-and-phase-ii-production-pipeline).
Key administrator controls and guarantees:

- **Eligibility & validation**: only orders containing packet products (and zero non-packet items) can be sent. Single-packet
  orders send that packet number (`"1"`–`"6"`) and tier; multi-packet orders send `packet = "7"` and `tier = "Mixed"`.
  `bundle_scope_manifest` is sent as an escaped JSON string (`"{\"packet_1\":\"Premium\"}"`), and `order_scope_mode` is
  never sent. Contradictory combinations are refused before anything is queued (`integration.production.dispatch.refused`).
- **Phase I (P101) payload fields (exact order)**: `customer_id`, `order_id`, `packet`, `tier`, `canon_version`,
  `run_mode`, `client_name`, `client_email`, `release_status`, `bundle_scope_manifest`, `order_date`, `project_name`.
  `order_date` is the order's creation timestamp (`orders.created_at`) formatted as an ISO 8601 UTC string
  (`YYYY-MM-DDTHH:mm:ss.sssZ`, never the send or retry clock); the order date never changes. `project_name` is the
  order's stored project name as it is when the webhook is queued (`""` when blank; for an add-on order, its own project
  name; any run of control characters is collapsed to a single space before trimming). Runs queued before an upgrade
  resend their snapshotted body as stored without rewriting it.
- **Phase II (P201) payload fields (exact order)**: `customer_id`, `order_id`, `run_mode`, `order_date`, `project_name`.
  `P201` copies `customer_id`, `order_id` and `run_mode` verbatim from the delivered `P101` row and appends `order_date`
  (`orders.created_at` UTC ISO 8601) and `project_name` as the project is named when `P201` is queued (`""` when blank;
  any run of control characters is collapsed to a single space before trimming). Each webhook carries the project name as
  it is when that webhook is queued; if the project is renamed after a webhook was delivered, that webhook cannot be
  re-sent until the original project name is restored. Runs queued before an upgrade resend their snapshotted 3-key body
  as stored without rewriting it.
- **Start Phase I** (**Phase I intake (P101)**): writes an encrypted outbox record in the same database transaction and
  delivers it via the background job worker with `Idempotency-Key`, `X-ReadyPackets-Delivery` and correlation headers.
- **Start Phase II** (**Phase II start (P201)**): enabled only after Phase I (`P101`) for the same order reaches
  **Delivered**, and requires checking **"I confirm the Phase I final output artifacts exist for this order ID"** (the
  portal receives no inbound completion callback). `P201` copies the exact `customer_id`, `order_id` and `run_mode`
  recorded on the delivered `P101` (plus `order_date` and `project_name`) so a later reference change cannot split a run.
- **Retries, personal-data clearing and Production dispatches**: network errors, `429` and `5xx` responses retry with
  bounded backoff; other `4xx` responses stop immediately. The encrypted personal-data payload (`client_name`,
  `client_email`) is cleared from the outbox row as soon as the dispatch reaches a final state. Under **Production
  dispatches** on `/admin/integrations/production`, filter across orders by **Order reference**, **Phase** (**All phases**,
  **Phase I intake (P101)**, **Phase II start (P201)**), **State** (**All states**, **Queued**, **Sending**, **Delivered**,
  **Failed (retrying)**, **Dead-lettered**), **From date** and **To date**, and open the correlated audit trail directly.
- **Re-sending (Administrator + step-up)**: at most one delivered `P101` and one delivered `P201` are allowed per order
  by default. Administrators can choose **Re-send Phase I** or **Re-send Phase II** on the order's **Production** tab,
  enter a **Reason for re-send** of at least 8 characters (plus **"I confirm the Phase I final output artifacts exist for
  this order ID"** for Phase II), and choose **Confirm Phase I re-send** / **Confirm Phase II re-send** with fresh step-up
  verification (`integration.production.dispatch.resent`). Audit events never contain webhook URLs, auth headers, client
  names or client emails.

## Microsoft Clarity and PostHog

Both are **off by default**, and both are opt-in per visitor. See [ADR 0011](../adr/0011-analytics-consent.md).

1. **Settings** → group **analytics**:
   - **Microsoft Clarity project ID**: the alphanumeric ID only (6–32 characters), never a script snippet.
   - **PostHog project API key**: begins with `phc_`.
   - **PostHog ingest origin**: `https://us.i.posthog.com`, `https://eu.i.posthog.com`, or an exact HTTPS origin you have
     added to **Allowlisted self-hosted PostHog origins** (up to 8).
2. **Features**: turn on **Microsoft Clarity analytics** and/or **PostHog analytics**.
3. What visitors see: a consent banner. Analytics load only after the visitor accepts, and only on `/privacy` and
   `/terms` with no query string or fragment (for unauthenticated visitors). Sign-in, account, order, file, message,
   invoice and admin paths are permanently excluded.

## E-mail template centre

Open **Console → Integrations → E-mail templates** (`/admin/email-templates`, requires `mail.manage` and fresh step-up
confirmation) to customise built-in system notifications or create reusable custom templates (`custom.<slug>`) for
automations:

- **System vs custom templates:** Every built-in mailer template (`auth.*`, `orders.*`, `compliance.*`, `engagement.*`,
  `platform.maintenance_window`) can be customised, versioned, and reset to its built-in default at any time while
  preserving version history. Required variables (such as single-use reset or verification `{{link}}` placeholders) are
  enforced before publishing in both HTML and plain-text bodies, and sensitive placeholders remain redacted in audit
  copies and retained message previews.
- **Safe HTML and mandatory plain text:** HTML templates are sanitised against an explicit server-side allow-list on
  save and on send, and always include a plain-text alternative (derived automatically from HTML or edited manually).
- **Inert preview & Send test to me:** Preview renders sample variables inside a sandboxed structure-only frame with no
  scripts, outbound links, or external image requests. **Send test to me** queues a `[TEST]`-prefixed message addressed
  solely to the signed-in administrator's own account.

### Receipts and policy notices (increment 06)

Payment receipts, policy update notices and policy enforcement warnings are editable system templates, each with HTML and plain text.

**Receipt PDF:**

- A receipt PDF of up to 690 KiB is attached to the customer's copy only.
- A larger PDF is not attached. The customer still gets the e-mail, with a secure link to Invoices where they can download it.
- Attachment bytes are never put in the audit copy, retained mail, development capture or logs.
- A retry of the receipt reuses the same send intent, so the customer gets one receipt.
- An authorised **Send again** creates its own audited resend.

**Policy notice counts:**

- **Sent** means the mail provider accepted the message. It does not mean the message was delivered or that the policy was accepted.
- **Failed** includes messages whose outcome was not confirmed or is unknown. A failure never triggers an automatic resend.

## Factory reset: notices and mail afterwards

A factory reset ends by queueing a "finished" notice for every administrator. Notices stay in the mail queue for
72 hours.

- Notices are sent only once worker maintenance is off and mail is set up. Set up mail first, then turn maintenance
  off. If maintenance goes off before mail works, the notice is tried, ends "held" (`MAIL_NOT_CONFIGURED`) and is not
  retried by itself. Resend it from the mail log within the 72 hours.
- The "reset configuration" option also clears the mail settings (SMTP, Microsoft Graph, sender and routing). After
  such a reset, completion notices cannot be sent until mail is set up again. The preview says so before you confirm.
- Expired reset notices. If a confirmed reset passes its start deadline while worker maintenance is on, the portal
  expires it automatically and sends the expiry notice e-mail directly to administrators. Sealing and the SIEM copy of
  the expired audit row (`platform.factory_reset.expired`) go through the job queue and follow when worker maintenance
  ends; if the direct e-mail also fails, the expiry is recorded only on this server until then.
- Backups. Without the "delete local backup archives" option, the backup archives on this server are kept and still
  contain the erased customers and orders. Restoring one, or running a restore drill from one, brings that data back:
  into a scratch database for a drill, into the live database for a real restore. With the option, the archive files of
  every backup the portal lists on this server are deleted, for every trigger, including pre-upgrade backups. Their rows
  stay in the backup list, marked purged, and backup history, legal holds, restore-drill and verification records and
  the records of off-server copies are kept. The option is refused while any backup legal hold is in force.
  Restore-drill scratch databases are dropped when each drill ends, not by the reset. In both cases off-server copies (remote backup copies and any copies you made yourself) are
  never touched by the reset. You, the owner, must deal with them separately. The preview says this next to the option
  before you confirm, and the report records which choice was made.
- A backup that starts while a reset is being confirmed is refused and its record is marked failed in the same step,
  so it never blocks a later confirm as "running".
- If confirm is blocked by "A backup is being written" and no backup is really running (for example a record left
  "running" by a crash, or by a refused backup from before this release), the block clears itself; you do not need
  the host script. A record whose backup job has stopped, or whose job lease has lapsed, stops counting at once. A
  record with no job (a backup started directly) stops counting 6 hours after it was last updated. The readiness
  check names such records as abandoned, and confirm marks them as unknown.

## Installing as an app (PWA)

The portal ships a web app manifest (`client/public/manifest.webmanifest`, "ReadyPackets Customer Portal") and a
service worker (`sw.js`). Page navigations and `/api` are always fetched from the network, and `index.html` is not
cached, so a revoked session or a new release is never hidden by the cache. Offline visitors see `offline.html`.

Users install it from the browser (see the [Customer guide](./CUSTOMER_GUIDE.md#install-the-portal-as-an-app)). As an
administrator:

- Serve the portal only over HTTPS on the canonical host. Service workers require it.
- Do not let an edge cache store `index.html` or `sw.js` (a [go-live check](../operations/INSTALL.md#go-live-checklist)).
- The update prompt and offline page have **not yet been verified** in real browsers.

## Search engines

The portal is an authenticated application and is intentionally **not indexed**: `/robots.txt` returns
`Disallow: /` ([ADR 0010](../adr/0010-indexing-boundary.md)). Search engine work belongs to the public marketing site.

## File locking (increment 28.5)

Order files lock automatically when a phase is submitted so submitted records stay intact during review.

- **Automatic locks.** Submitting a phase or moving an order forward out of a phase locks that phase's current files in the same transaction (`Locked (submitted)`). After submission, team members also cannot change, replace, edit, or delete those files until an administrator unlocks them. Moving a status forward within the same phase does not auto-lock files. Downloads and read-only views remain available; uploading a new version, editing a Word document, changing visibility, changing the customer-shown version, removing, or restoring returns a conflict until unlocked.
- **Reopening a phase.** When staff reopen a phase (`orders.phases.unlock` or `orders.stages.reopen`) or move an order back to an earlier phase, automatic submission locks on that phase and any intervening phases back to the previous phase are lifted while manual locks remain in place. Submitting a phase again re-applies automatic locks.
- **Manual locks and phase actions.** Staff with `files.manage` can lock an individual file (`Lock file`) or use **Lock all in phase** on the console Files tab. Only administrators can unlock an individual file (`Unlock file`) or use **Unlock all in phase**; unlocking lets team members change the file again, while customer permissions continue to follow the order's phase rules as before. Phase actions select only files needing the change, process up to 100 files per run, and can be repeated until complete.
- **Files added later and earlier orders.** Files added to a phase after it has already been submitted are not locked automatically, and phases submitted before file locking was enabled are not backfilled. Use **Lock file** or **Lock all in phase** when you want those files locked.
- **Order-level precedence.** Order-level locks, legal holds, completed orders, and canceled orders always take precedence over individual file locks.
- **File history.** Console users with `files.read_all` can open **File history** from a file's action menu to review its lock status, versions, and recent change events (downloads, playback, and access denials are excluded). Up to the latest 100 changes are shown, and event history is limited by the workspace's audit retention window.
- **Portable transfer and backups.** File locks are not transferred in portable export/import packages; full database backups include `order_file_locks` rows.

## Admin-created order payment, production check overrides, and automatic phase completion (increment 28.6)

### Payment choice when creating an order for a customer

When a team member with `invoices.manage` creates an order with a positive total from the console, **Payment handling (required)** offers four options:

- **Decide later (leave unpaid)**: leaves the order unpaid (`paymentState = "unpaid"`) with no invoice. The customer receives no invoice or payment notice. Phase I (P101) stays blocked until payment is confirmed or overridden.
- **Invoice the customer**: creates and issues an invoice (quoting the default tax-rate setting) in the same transaction. The customer receives an invoice-issued e-mail and in-app notification so they can pay in the portal. Requires re-authentication.
- **Payment received outside the portal**: creates and issues an invoice (quoting the default tax-rate setting) and records a manual offline payment (`Payment method` required, optional `Reference`) for the full invoice total in the same transaction, marking the order `paid`. The customer receives a payment-received e-mail and in-app notification (plus a payment receipt e-mail when receipt e-mails are enabled), not an invoice-issued notice. Requires re-authentication.
- **Mark as no charge (waiver)**: creates and issues an invoice (quoting the default tax-rate setting) and records a full waiver for the invoice total in the same transaction, marking the order `paid`. The customer receives no invoice-issued or payment-received notification (only a payment receipt e-mail when receipt e-mails are enabled). Requires re-authentication.

Zero-total orders (`totalMinor === 0`) have `paymentState = "not_required"` and pass the P101 payment check even when the workflow has a payment phase. All payment choices check the caller's permissions and fresh re-authentication up front (all-or-nothing) and share one correlation ID across the order, invoice, and payment audit events.

### Settling payment on an existing unpaid order

On the console order **Automation** tab, an unpaid order that has no invoice shows a **Payment not confirmed** callout. Team members with invoice permission (`invoices.manage`) can **Invoice the customer** (after a confirmation dialog; sends an invoice-issued e-mail and in-app notification), **Record payment received outside the portal** (`Payment method` and optional `Reference`; sends a payment-received e-mail and in-app notification, plus a payment receipt e-mail when receipt e-mails are enabled, and no invoice-issued notice), or **Mark as no charge** (after a confirmation dialog; issues an invoice and records a full waiver so the order is marked `paid`; sends no invoice-issued or payment-received notification, only a payment receipt e-mail when receipt e-mails are enabled). All three actions require re-authentication. Team members without `invoices.manage` see a message noting that a team member with invoice permission can issue an invoice or record payment for the order. If an invoice already exists, the callout links to it.

### Production check overrides (P101 and P201)

Administrators with `orders.production.redeliver` and fresh MFA step-up can start Phase I (P101) or Phase II (P201) when only an overridable check is blocking dispatch:

- **Allowed overrides:** `PAYMENT_NOT_CONFIRMED` on P101 and `PHASE1_INTAKE_NOT_LOCKED` on P201.
- **Always enforced (never overridable):** feature disabled, missing or unpinned endpoint URL, invalid or missing required order/packet fields, missing P101 prerequisite on P201, canceled or trashed orders, active dispatches, and already-delivered dispatches.
- **Reason and visibility:** overrides require a typed reason (10 to 500 characters) and explicit confirmation (`OVERRIDE`). The reason is stored encrypted on the dispatch row and is visible only to administrators; staff see that a check was overridden without the reason text. Audit events record the overridden check code and reason length without logging the reason text.

### Automatic phase completion percentage

When a workflow phase defines a **Completion percentage** action (`stageActions.completion`), it applies automatically whenever an order completes that phase on any forward path: customer submit (auto-accepted), team review acceptance, payment confirmation, normal forward status transition, or administrator forward status override.

- **Immediate vs. delayed:** a delay of `0` minutes applies in the same transaction; a positive delay schedules a durable completion job fenced by `completionRevision` (so later completions, manual runs, or reopening the phase cancel any pending delayed update).
- **Shown percentage rule:** the percentage shown to customers and console users is the higher of the phase-weight figure and the configured completion-percentage figure.
- **Ranges, multi-phase jumps, and reopens:** a range draws once and records the chosen percentage; jumping across multiple phases applies enabled phases in phase order so the last passed phase wins; reopening a phase cancels any pending delayed update for that order and completing it again applies the phase's completion percentage again.
- **Cap at 99% before Done:** explicit completion percentages are capped at 99% on non-`done` statuses; an order reaches 100% only on a `done` status. Customer and console views read the same percentage.
- **Other phase actions remain manual:** only **Completion percentage** runs automatically. Status changes, e-mail templates, dashboard alerts, and webhooks configured on a phase still run only when a team member runs that phase on an order after a preview.
- **Workflow version visibility:** the console order header displays the pinned workflow name and version (for example, `Workflow: Standard (version 2)`). Existing orders keep the workflow version they were created with.

### Archiving, restoring, and permanently deleting workflows

On **Workflows** (`/admin/workflows`), administrators with `workflows.manage` and fresh step-up verification can retire or remove order workflows without affecting existing orders:

- **Archive:** available on any active published workflow that is not the default workflow. Before archiving, discard or publish any open draft for that workflow. Archiving hides the workflow from the active list and from pickers for new automation rules and workflow exports, while keeping its key reserved and leaving existing orders, their pinned versions, their production auto-queue setting, and any existing automation rules unchanged.
- **Archived workflows section:** archived workflows appear in a collapsed **Archived workflows** disclosure at the bottom of `/admin/workflows`, showing the archive date and the number of orders bound to the workflow. Production auto-queue settings keep archived workflows visible and marked **Archived** so existing orders can still be managed.
- **Restore:** returns an archived workflow to the active list as a non-default workflow. A draft cannot be created or published for an archived workflow until it is restored, and an archived workflow cannot be set as default or updated by a workflow import (`draft` action).
- **Delete permanently:** available only on an archived workflow that has zero orders, zero related order or policy-acceptance records across all of its versions, and zero automation rules referencing its workflow key. Administrators must type the workflow name to confirm. Permanent deletion removes the workflow, its versions, version layouts, and any residual drafts, removes its key from the production auto-queue map in the same transaction, leaves workflow import history untouched, and releases the workflow key for reuse.

## Feature status summary

| Area | Status |
| --- | --- |
| Customers, staff, credential administration | Available |
| Orders, packet catalog (`ops:catalog-import`), bundle rule, workflows, order files, sharing | Available |
| Settings, features, sign-in page, configuration transfer, health, setup | Available |
| Audit centre, SIEM forwarding | Available |
| Jobs, schedules, mail, maintenance | Available |
| Portable transfer | Available |
| Policies, intake questionnaires & review, invoices (manual payment/refund ledger) | Available |
| Production pipeline (P101 / P201 manual webhooks, outbox & dispatch monitor) | Available (off until configured) |
| Public `/privacy` and `/terms` draft notices | Available (drafts pending legal review) |
| Backups | Command line and systemd; console pages available for status/metadata |
| Integrations console (SMTP, analytics, outbound connections) | Available |
| Messages, support tickets, notifications, global search | Available |
| Stripe online payments, SAML SSO, SharePoint | Available from increment 07, off until configured |
