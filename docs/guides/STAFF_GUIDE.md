# Staff guide — ReadyPackets console

For ReadyPackets team members with the **Staff** role. Administrators have every staff permission plus those in the
[Admin guide](./ADMIN_GUIDE.md). This guide is written from `client/src/features/**/routes.tsx`,
`shared/capabilities.ts` and `server/modules/*/API.md`. Server features without a console screen are marked
**Not available yet**.

## Contents

- [Getting access](#getting-access)
- [What the staff role can do](#what-the-staff-role-can-do)
- [Console overview](#console-overview)
- [Customers](#customers)
- [Orders](#orders)
- [Switching between the console and the customer portal](#switching-between-the-console-and-the-customer-portal)
- [Invoices, receipts and online payment (increment 07.2)](#invoices-receipts-and-online-payment-increment-072)
- [Starting Phase I and Phase II (production pipeline)](#starting-phase-i-and-phase-ii-production-pipeline)
- [Order files](#order-files)
- [System health](#system-health)
- [Messages, tickets, intake and invoices](#messages-tickets-intake-and-invoices)
- [Good practice](#good-practice)

## Getting access

1. An administrator invites you from **Staff** (`/admin/staff`). You receive an invitation email. The link expires
   after 72 hours.
2. Open the link (`/activate`), choose a password and set up an authenticator app. Store your recovery codes offline.
   Signing in follows the steps in the [Customer guide](./CUSTOMER_GUIDE.md#sign-in-and-two-step-verification).
   From increment 17 an administrator may set a staff account to sign in with an **e-mail code** instead of, or as
   well as, the app ([Customer guide](./CUSTOMER_GUIDE.md#signing-in-with-an-e-mail-code)). Administrators always
   use an app or passkey, and an account that has ever been set to e-mail codes (E-mail code, or Authenticator app or e-mail code) can never be made an administrator, even if no code was ever used. Never share
   a code.
3. After signing in you see the console at `/admin`. Customers who try a console address get "Page not found".

Your role is checked by the server on every request. Hiding a button is never the only control.

## What the staff role can do

Default staff permissions (`shared/capabilities.ts`). Least-privilege per-assignment staff permissions are a
recorded target, not yet implemented.

| Permission | What it allows |
| --- | --- |
| `customers.read_all` | View all customers and their details |
| `orders.read_all`, `orders.manage`, `orders.transition`, `orders.create` | View and manage all orders, change locks and status |
| `orders.production.trigger` | Preview production webhook payloads, view dispatch history, and start Phase I (`P101`) and Phase II (`P201`) on packet orders |
| `files.read_all`, `files.manage`, `files.visibility.change` | View, remove, restore and change visibility of order files |
| `messages.read_all` | Staff message inbox |
| `tickets.read_all`, `tickets.manage` | Support tickets |
| `search.global` | Search across orders, tickets, messages and customers |
| `intake.review` | Review intake submissions |
| `invoices.read_all`, `invoices.record_payment`, `invoices.manage` | Invoices and manual payment/refund evidence |
| `platform.health.read` | System health page |

Staff cannot manage staff accounts, catalog imports or bundle rules, settings, the audit centre, SIEM, jobs, backups or portable transfer.

## Console overview

**Available** — `/admin` ("Overview"). The landing page with widgets for your role.

## Customers

**Available** — `/admin/customers` and `/admin/customers/:customerId`.

- Search and filter customers by exact e-mail address, customer ID, the start of a name, or status. A retired customer ID still finds the customer.
- The detail page shows the summary, **Customer ID history** (current and retired customer IDs) and extra
  sections.
- **Customer IDs** (from increment 16) look like `RPCUS-JOHSMIT-F8DU0JR2`: part of the customer's first and last name and 8 random characters. They contain part of the name, so treat them as personal data. See the [Admin guide](ADMIN_GUIDE.md#customer-ids-increment-16).
- Creating customers, resending invitations, suspending or deactivating accounts, changing customer IDs and signing out
  a customer's sessions are **administrator** actions (`customers.manage`, `customers.reference.change`,
  `sessions.revoke_any`). Staff can see these records but cannot change them.

## Orders

**Available** — `/admin/orders` and `/admin/orders/:orderId`.

- **List**: filter by status, customer, date range and reference prefix. Administrators also see a **Trash** button
  (with item count) in the header, and can tick up to 100 loaded orders to **Move selected to trash** in
  one confirmed batch (skipped orders such as those on legal hold are reported per item; bulk restore is available on
  `/admin/trash` via row checkboxes and **Restore selected**).
- **Detail**: the staff console keeps its console tabs (**Overview**, **Activity**, **Notes**, **Sharing**, **Files**,
  plus internal notes, full history, sharing grants and the console-only **Production** tab). In the customer portal
  (from increment 28), customers instead see the redesigned six-tab order workspace (**Overview**, **Your tasks**,
  **Files**, **Messages**, along with **Questions & answers** and **Activity**), phase-name action buttons (without
  numbered "phase N" labels), filter chips on `/orders`, a read-only **Your tasks** view for **Viewer** shares, and a
  500-active-order cap (**500+**) on the dashboard **Needs your attention** tile and **Needs your attention** filter.
- **Packets and bundle pricing**: packet line items show their snapshotted **Tier** (**Basic**, **Standard** or
  **Premium**), **Timeline**, **Outcome** and an expandable **N deliverables** disclosure per item. Each order holds at
  most one tier per packet (quantity `1`). Multi-packet orders (`2`–`6` packets) are bundle orders; when every required
  packet (`1`–`6`) is in one order and **Bundle discount** is enabled, the server applies the **15% bundle discount**
  (rounded half up) and displays **Subtotal**, the bundle **Label** and **Total** on the order. Catalog imports and
  **Edit bundle discount** are administrator tasks
  ([Admin guide — Catalog, matrix import and bundle rule](./ADMIN_GUIDE.md#catalog-matrix-import-and-bundle-rule)).
- **Notes**: choose **Visible to** → **Customer and staff** or **Staff only (internal)**. Internal notes are never shown
  to customers.
- **Status**: the order's workflow version decides which transitions you can make. Only allowed transitions are
  shown.
- **Lock**: **Change lock** sets or clears a lock. Locks block writes such as new files, notes and intake, but not
  reading. Placing a legal hold or unlocking an imported order needs an administrator.
- **Change order reference** and **Reassign order** are administrator actions and require you to verify it's you
  again (step-up).
- **New order for a customer** (needs `orders.manage`): on **Orders** choose **New order for a customer**, or open
  `/admin/orders?new=1`. Pick the customer, products and quantities, and optionally a discount code (when discount
  codes are on) and a note. The order appears in that customer's portal. Closing the dialog removes `?new=1` and
  returns focus. Steps: [Admin guide — Placing an order for a customer](./ADMIN_GUIDE.md#placing-an-order-for-a-customer).
- **You cannot order or use the cart as yourself.** Orders, carts and checkout belong to customer accounts, and the
  server refuses them for staff (zero trust). In the customer portal, **Create an order** and **Cart** are hidden for
  you, and those pages show the panel "Orders are placed for a customer", with a **New order for a customer** button.
  On builds before 07.1 you saw "You do not have permission to perform this action" instead; see
  [Admin guide — Troubleshooting](./ADMIN_GUIDE.md#troubleshooting-you-do-not-have-permission-to-perform-this-action).

## Switching between the console and the customer portal

- **From the console**, choose **Customer portal**. It is in the top bar on medium and larger screens, and first in the menu drawer.
- **From the customer portal**, choose **Staff portal**. It is in the top bar, first in the menu drawer, and (below medium width) in the notice at the top of each page: "You are viewing the customer portal as {role}. Orders, carts and checkout belong to customer accounts."
- **Landing page.** Opening `/` takes you to the console (`/admin`), unless you chose the customer portal in this browser tab. That choice lasts for the tab only and ends when you switch back or sign out.

Switching grants nothing; the server checks every request. Details: [Admin guide — Switching between the admin and customer portals](./ADMIN_GUIDE.md#switching-between-the-admin-and-customer-portals).

## Invoices, receipts and online payment (increment 07.2)

- **Order and project.** Invoices, receipts and refund notes show the **Order** and **Project**, in the console, the customer portal, the PDFs and the e-mails. The PDFs carry the company branding set by an administrator under **Invoices → Company profile**.
- **Receipts issued before 07.2** keep their original PDF file, but their pages show the order and project.
- **Payment did not start.** If a customer says the payment page did not open, their order and invoice are saved. They can use **Pay now**. Administrators find the cause under **Stripe setup** (**Last checkout-session failure**) and in **Alerts** ("Customers cannot reach Stripe Checkout"). See [Admin guide — Troubleshooting: customers are not sent to Stripe](./ADMIN_GUIDE.md#troubleshooting-customers-are-not-sent-to-stripe).

## Starting Phase I and Phase II (production pipeline)

**Available when enabled by an administrator** — the console-only **Production** tab on `/admin/orders/:orderId/production`
(`orders.production.trigger`). Customers never see this tab.

Both **Phase I intake (P101)** and **Phase II start (P201)** are **manual** operator actions
([ADR 0023](../adr/0023-production-pipeline-webhooks.md)):

- **Which orders are eligible**: the order must contain at least one packet product (`1`–`6`) and **no non-packet items**.
  Orders with zero packets or mixed with non-packet catalog items show **Order cannot be sent to Phase I** and cannot be
  queued.
- **Step 1 — Preview and Start Phase I (`P101`)**:
  1. Open `/admin/orders/:orderId` → **Production** and inspect **Phase I (P101) payload preview** under **Phase I intake
     (P101)**. Client name and email are masked in this preview for staff; the server sends the order owner's canonical
     contact details along with `customer_id` (customer ID), `order_id` (order reference), `packet` and `tier`
     (that packet and tier for a single-packet order, or `"7"` and `"Mixed"` when more than one packet is in the order),
     `bundle_scope_manifest` (escaped JSON string of `packet_<n>` → tier), `canon_version`, `run_mode`, an optional
     `release_status` (`^[A-Za-z0-9_.-]{0,120}$`, blank by default), `order_date` (ISO 8601 UTC creation timestamp) and
     `project_name` (trimmed project name, blank when none). `order_scope_mode` is never sent.
  2. Enter an optional **Release status label** only if instructed for a tracked run, choose **Start Phase I**, and confirm
     **Start Phase I** in the **Start Phase I (P101)?** dialog.
  3. Watch the Phase I status badge move from **Queued** / **Sending** to **Delivered**. **Delivered** means the production
     webhook endpoint accepted the request — the portal receives no automatic callback when Phase I finishes downstream.
- **Step 2 — Verify Phase I artifacts, then Start Phase II (`P201`)**:
  1. **Never trigger Phase II solely because Phase I shows `Delivered`.** First confirm in the production output folder
     for the same `customer_id` and `order_id` that the expected **Phase I final output artifacts** exist (for example, in
     `Final_Merge`: `Phase1A_Merged.txt`, `Phase1B_Adjudication.json`, `Phase1B_DeepResearch_Evidence.txt` and
     `PhaseI_InterviewGuidance.txt`).
  2. Return to **Phase II start (P201)** on the order's **Production** tab, inspect **Phase II (P201) payload preview**,
     tick **"I confirm the Phase I final output artifacts exist for this order ID"**, choose **Start Phase II**, and
     confirm **Start Phase II** in the **Start Phase II (P201)?** dialog.
  3. The portal automatically sends the exact `customer_id`, `order_id` and `run_mode` recorded on the delivered `P101`
     dispatch — never recomputing them — followed by `order_date` (ISO 8601 UTC creation timestamp, which never changes)
     and `project_name` (the project name as it is when the webhook is queued, blank when none, with any run of control
     characters collapsed to a single space before trimming), so a later customer or order reference change cannot split
     the run. If the project is renamed after a webhook was delivered, that webhook cannot be re-sent until the original
     project name is restored. Allow downstream phases (Phase III / IV) to continue automatically.
- **Dispatch history, failures and re-sending**:
  - Network errors, `429` and `5xx` responses retry automatically (**Failed (retrying)** → **Dead-lettered** if exhausted);
    other `4xx` responses stop immediately and show a safe HTTP status summary under **Dispatch history**.
  - Staff never see **Re-send Phase I** or **Re-send Phase II** buttons. At most one delivered `P101` and one delivered
    `P201` are allowed per order; if a phase genuinely needs to be re-sent, escalate to an **Administrator** (re-sending
    requires a **Reason for re-send** of at least 8 characters and administrator step-up verification).

## Order files

**Available** — the **Files** tab on an order.

- Upload files, including new versions, within the order's size and type rules.
- Change a file's visibility between customer-visible and internal.
- Remove a file (it moves to trash and is purged after the retention period) and restore it from trash. Tick
  **Include previous versions** or **Include trash** to inspect older versions or removed files.
- **One file list** (increment 28.1): the **File library** lists every file on the order in a single table (or stacked
  cards when the container is narrow) with **Phase** and **Uploaded by** columns. Staff see each uploader's display
  name with a **(Customer)** or **(Team)** marker (and **Not recorded** when provenance is absent); customers never
  receive staff names.
- **Phase ZIP download** (increment 28.1): pick a phase from the selector above the list to download that phase's
  current files as a ZIP; administrators with `files.archive.order` also keep the whole-order ZIP action in the panel
  header.
- Every upload, download, visibility change, removal and refused attempt is recorded in the audit log.
- File rules and the storage overview (`/admin/files`) are for administrators.

## System health

**Available** — `/admin/health` ("System health"). Live status of the database, keys, schema and every module.
Report anything that is not healthy to an administrator.

## Messages, tickets, intake and invoices

**Available** — staff console screens and server procedures:

| Task | Console screen | Server procedures |
| --- | --- | --- |
| Message inbox | **Messages** (`/admin/messages`, `messages.read_all`) and the order **Messages** tab | `engagement.messages.adminInbox`, `messages.send` with customer or internal visibility |
| Support tickets | **Support queue** (`/admin/tickets`, `/admin/tickets/:ticketId`, `tickets.read_all`) | `engagement.tickets.admin.*`: reply (optionally internal), set status, assign, set priority |
| Intake review | **Intake review** (`/admin/intake/submissions`, `intake.review`) | `compliance.intake.review`: accept or return for changes, with a feedback note |
| Invoices | **Invoices** (`/admin/invoices`, `/admin/invoices/:invoiceId`, `invoices.read_all` / `invoices.manage`) | `compliance.invoices.admin.*`: create/issue/void invoices, settle payment on unpaid orders from the order **Automation** tab (`settleOrderPayment`), and record manual payment or refund evidence (step-up required for writes) |
| Online card payment | — | **Disabled in this release**; record offline payments manually |

## Order Automation tab notes (increment 28.6)

- **Payment not confirmed callout.** When an unpaid order has no invoice, the order **Automation** tab shows a **Payment not confirmed** callout. A team member with invoice permission (`invoices.manage`) can **Invoice the customer** (with confirmation; sends an invoice-issued e-mail and in-app notification), **Record payment received outside the portal** (`Payment method` and optional `Reference`; sends a payment-received e-mail and in-app notification, plus a payment receipt e-mail when receipt e-mails are enabled, not an invoice-issued notice), or **Mark as no charge** (with confirmation; issues an invoice and records a full waiver so the order is marked paid; sends no invoice-issued or payment-received notification, only a payment receipt e-mail when receipt e-mails are enabled). All three choices require re-authentication. Team members without `invoices.manage` see a note that a team member with invoice permission can issue an invoice or record payment for the order. If an invoice already exists, the callout links to it.
- **Production check overrides.** Only administrators with `orders.production.redeliver` and fresh MFA step-up can override `PAYMENT_NOT_CONFIRMED` (P101) or `PHASE1_INTAKE_NOT_LOCKED` (P201). In pipeline dispatch history, staff see that a check was overridden, while the override reason text is restricted to administrators.
- **Order completion percentage.** A phase's **Completion percentage** applies automatically when that phase completes on any forward path; the shown percentage is the higher of the phase-weight figure and the configured figure (capped at 99% until the order reaches a `done` status), and reopening a phase cancels any pending delayed completion update. Other phase actions (status change, e-mail, dashboard alert, webhook) still run only when a team member runs that phase on an order after a preview. The order header displays the pinned workflow name and version.

## Good practice

- Never ask a customer for their password, authenticator code or recovery codes. ReadyPackets staff never need them.
- Use internal notes for anything the customer should not see. Visibility is enforced by the server, not by
  convention.
- Each error screen shows a request reference. Include it when you report a problem so it can be matched in the audit
  centre and logs.
- Sign out when you finish on a shared device. Review your own sessions at `/account/sessions`.
