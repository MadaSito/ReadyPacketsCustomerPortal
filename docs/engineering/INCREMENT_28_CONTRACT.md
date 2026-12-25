# Increment 28 Contract — Customer Order Workspace & Dashboard

- **Status:** Revision 6 (Contract only; no implementation code until authorised by the lead)
- **Base commit:** audited at `main` `485a29a13ff82e1dc6c42ec8dd4a09ca07f87cd9`; re-verified against `main` `bd8178dfb8752b266f90821ceed576c981ddc3c3` (every file path and line citation in §2, §3.2, §4.1, §7, §7.1, §7.2, §10.1, and §11 was re-checked against `bd8178df` and moved line numbers in `orderService.ts` and `router.ts` were updated).
- **Programme reference:** `docs/engineering/WORKFLOW_ORDER_PROGRAMME_MAP.md` (PR #84; lead rulings `R1`–`R10`, specifically `R8`), plus accessibility and responsive requirements (no colour-only indicators, minimum `44 px` touch targets, `4.5:1` text and `3:1` indicator contrast, responsive at `320 px` / `768 px` / `1280 px`).
- **Review findings addressed:** `E1`–`E7`, `N-28a`–`N-28o`, `N-28q`–`N-28t`, `L-28f`–`L-28h`, `L-28n`, `O3`, plus lead implementation notes (`needs_attention` bucket & bounded cost). (`N-28p` wording is not recoverable — not held by client maintainer, security reviewer, or the lead — and is treated as superseded by `N-28q`–`N-28s`.)
  - **`N-28t` (Revision 6, full requirement):** Stop claiming server-provided action wording that does not exist on `bd8178df` (`StageWorkspaceNext` is `{ number, label, opensImmediately }` at `server/modules/orders/stages.ts:132-136`, while button text and hints are composed on the client in `finalPhaseAction` at `wizardModel.ts:410-421` and `derivedPhaseActionLabel` at `wizardModel.ts:429-447`). Specify in a table, for every case (last phase `next === null`; next phase opens immediately; next phase opens after team review; derived format 1/2 with `forward` + `forwardWording` `continue` / `submit` / `complete`; admin-written action label), the exact button label, exact hint, and source of every part (fixed client copy, `stage.customerLabel`, `workspace.next.label`, or the admin-written label), under rules: (a) no customer-facing label or hint contains a digit derived from `stage.index` or `workspace.next.number` (including the post-review hint, which names `workspace.next.label` or uses number-free fixed copy); (b) phase names appear only verbatim from server fields and the client owns only fixed action verbs; (c) zero new server fields; (d) state whether `workspace.next.number` is still read anywhere on customer screens (nowhere; `"n of m"` comes from `workspace.progress` only); (e) add the §10 acceptance test for a phase named `"Phase 1 intake"` at `index: 1` across every table case (no `/phase 2/i` text; hint names `workspace.next.label`); and (f) list the existing tests that pin the old strings and will change.
- **Owner:** client maintainer

---

## 1. Purpose & Scope

Increment 28 redesigns the customer-facing order workspace (`/orders/:orderId`), customer dashboard (`/`), customer order list (`/orders`), and customer messages inbox (`/messages`) in the clean visual language established by the customer portal reference screens, while keeping **zero database migrations**, **unchanged authorisation rules**, and **100% compatibility with existing deep links and older order formats**.

Out of scope for Increment 28:
- Administrator Workflow Studio (Increment 27).
- Staff/console order workspace redesign (`/admin/orders/:orderId` — stays untouched).
- Cross-order customer `/files` page (no cross-order customer file query exists on `main`; deferred to Increment 29 per §4.2 & §9).
- New database columns, tables, or migrations (see §11).

### 1.1 What Changed on `main` Since the Audit and What It Means Here (`N-28q`)

| Change merged between `485a29a1` and `bd8178df` | Disposition | Impact on Increment 28 |
| --- | --- | --- |
| **Increment 26** (server-computed `canUploadDocument` customer upload button on `orders.stages.workspace`, plain-text phase questions, per-phase folder switches, status removal from drafts) | **Already covered** | `Your tasks` mounts `CustomerPhaseWizard`/`PhaseWizard` on the single lifted `orders.stages.workspace` query (`E5`), so `stage.canUploadDocument` (`server/modules/orders/stages.ts:79`) and plain-text phase questions flow through unchanged; per-phase folder switches and draft status removal are storage/admin internals with no customer-workspace effect. |
| **Increment 27** (disabled phases, Workflow Studio) | **Already covered** | `orders.stages.workspace` filters disabled and non-viewable phases server-side; the horizontal journey stepper reads strictly from `orders.stages.workspace.stages[]` (`N-28b`) and never reads the workflow definition client-side. Workflow Studio is admin-only (out of scope). |
| **PR #95** (`L-27az`, server-owned phase naming and validation issue wording in `server/modules/orders/stageIssueText.ts`) | **Contract text changed (`O3`, `N-28t`)** | PR #95 unified workflow validation issue wording on the server, not the customer submit button or post-review hint in `PhaseWizard.tsx:925,1344` / `wizardModel.ts:410-447`, which still compose `"Submit phase N"` and `"Phase N+1 opens after…"` from `stage.index + 1` on `bd8178df`. `O3` / `N-28t` replaces those index-derived strings with the exact client verb + verbatim server phase-name table in §3.1 item 5 (zero new server fields). |
| **PR #96** (`L-P10`, refuse P101/P201 production webhooks for paid orders in any canceled status) | **No effect** | Server-side production integration guard only; customer canceled-order display and `bucket: "canceled"` filtering already use the workflow status category. |

---

## 2. Inventory of Existing Customer Routes, Pages & Components

| Existing route / file on `main` | Current behaviour | What it becomes in Increment 28 |
| --- | --- | --- |
| `/` (`client/src/features/dashboard/pages/CustomerHomePage.tsx`) | Greeting header, `RequiredActions`, and `WidgetGrid` (`RecentOrdersWidget` span 8 + `CustomerEngagementWidget` span 4 + `PolicyAcceptance` span 12). | Redesigned customer dashboard (§4.1): greeting header + `RequiredActions` + `PolicyAcceptance` banner, **4 summary KPI tiles** backed by `orders.dashboardSummary` + `engagement.messages.unreadSummary` (`E1`, `N-28o`; unread tile & Recent messages card omitted and unqueried for non-customer staff viewers per `L-28n`), two-thirds left column of **order cards** (`orders.list({ limit: 5 })`: status text + progress bar + `"n of m"` + one-step action button), and one-third right column with prominent **Up next** card (from `orders.dashboardSummary.upNext`) + **Recent messages** card (`engagement.messages.threads({ limit: 3 })`, customer viewers only). `FirstOrderGuide` preserved for 0-order customers; staff-viewer handoff preserved via `useIsStaffViewer` with a link to the staff inbox. |
| `/orders` (`client/src/features/orders/pages/OrdersListPage.tsx`) | `PendingInvitations` card + `DataTable` of orders (`orders.list({ limit: 25 })`, `OrderListProgress`, status/lock badges, access role, total, `CustomerOrderActionButton`) + `LoadMore`. | Retains `PendingInvitations`, `limit: 25` pagination (`LoadMore`), and staff-viewer handoff. Adds **server-side** bucket filter (`bucket?: "all" | "active" | "needs_attention" | "completed" | "canceled"` via `z.enum` on `orders.list`, with client `/orders?bucket=` allowlist that defaults unknown values to `all` without reflecting them, `E1`, `L-28h`, `N-28i`), refreshes order rows/cards with shared status + progress bar + `"n of m"`, and routes `Start`/`Continue` buttons directly to `/orders/:orderId/tasks` (`E2`). |
| `/orders/new` (`client/src/features/orders/pages/NewOrderPage.tsx`) | Full-page 3-step wizard (`Choose items` → `Details` → `Review`), supporting packet catalog (`PacketPicker` + `PacketSummary`), promo codes (`PromoCodeField`), cart handoff, agreement gate, and `?addTo=<orderPublicId>` project additions. | **Stays a full page with the horizontal 3-step stepper** (§5), styled with updated visual stepper, surface tokens, and mobile spacing. All existing add-on, cart, quote, idempotency, and policy-gate behaviours remain unchanged. |
| `/orders/:orderId` & `/orders/:orderId/:tab` (`OrderDetailPage.tsx`, `OrderDetailView.tsx`, `CustomerOrderLayout.tsx`) | Customer view renders `CustomerPhaseWizard` first and hides all tabs (`overview`, `intake`, `files`, `messages`, `invoices`, `history`, `notes`, `sharing`) inside a collapsed `"Order details"` disclosure (`CustomerOrderLayout.tsx`). `/activity` aliases to `notes`. | Replaces the hidden `"Order details"` collapse on the customer side with **R8's six always-visible sections** in an underline tab bar (`Overview` `/`, `Your tasks` `/tasks`, `Files` `/files`, `Messages` `/messages`, `Questions & answers` `/questions`, `Activity` `/activity`), topped by the horizontal journey stepper, compact mobile shortcuts row below `lg` (`E4`), and a **two-thirds / one-third body** with a prominent **Next-action banner** and **Project team contact card** (§3). Lifts **one shared `orders.stages.workspace` query** (`E5`). Console area (`area="console"`) is untouched. |
| `client/src/features/orders/stages/CustomerPhaseWizard.tsx`, `PhaseWizard.tsx`, `DerivedOrderWizard.tsx`, `StepWizard.tsx`, `WaitingScreen.tsx` | Full phase execution UI (30 s polling, focus refresh, policy acceptance, questions, uploads, audio, review & submit, derived format 1/2 fallback). | Mounted inside the **`Your tasks`** tab, consuming the single lifted `orders.stages.workspace` query from `OrderDetailView` (`E5`) so the 30 s refresh is never multiplied. Preserves every consent, upload, and error-handling invariant. |
| `client/src/features/files/OrderFilesTab.tsx` & `PhaseFiles.tsx` | Per-order files list, phase upload panels, team files, deliverables, phase ZIP archive. | Mounted directly in the always-visible **`Files`** tab (`/orders/:orderId/files`) with refreshed card framing and clear empty state (`E3`). |
| `client/src/features/engagement/OrderMessagesTab.tsx` & `pages/CustomerMessagesPage.tsx` | Per-order message thread (`/orders/:orderId/messages`) with `OrderMessagesUnreadBadge`; cross-order messages inbox (`/messages`). | `OrderMessagesTab` mounts in the always-visible **`Messages`** tab; `/messages` (`CustomerMessagesPage.tsx`) keeps its route and is refreshed to match the card/list visual language while preserving filter, unread toggle, and `Mark all read`. |
| `client/src/features/orders/stages/StageQuestions.tsx` & `client/src/features/compliance/customer/OrderIntakeTab.tsx` | Phase questions rendered inside `PhaseWizard`; order intake form on `/orders/:orderId/intake`. | Both surface cleanly inside the always-visible **`Questions & answers`** tab (`/orders/:orderId/questions`, preserving `/orders/:orderId/intake` and `?tab=intake` deep links, `E2`). |
| `client/src/features/audit/OrderHistoryTab.tsx` & `Activity` (Notes + Status history in `OrderDetailView.tsx`) | Separate `Order history` (`/history`, calling `audit.orderStatusHistory` + `audit.orderActivity`) and `Notes` (`/notes`, alias `/activity`). | Unified inside the always-visible **`Activity`** tab (`/orders/:orderId/activity`), preserving `/notes` and `/history` deep links and strictly using the customer audit projection (`N-28a`). |
| `client/src/features/compliance/customer/InvoicePages.tsx` (`OrderInvoicesTab`) & `client/src/features/orders/SharingPanel.tsx` | Separate `/invoices` and `/sharing` tabs behind `"Order details"`. | Surfaced via right-rail cards (`lg+`), compact shortcuts row directly under the tabs below `lg` (`E4`), AND their existing URLs (`/orders/:orderId/invoices`, `/orders/:orderId/sharing`) continue to render their full panels. |
| `client/src/app/shell/CustomerShell.tsx` | Sticky header, navy left sidebar (`lg+`), drawer (`< lg`), phone bottom bar (`< md`). | Preserved intact (no unbacked nav entries; existing navigation unchanged). |

---

## 3. Customer Order Workspace (`R8`)

### 3.1 Layout, Shared Workspace Query & Visual Hierarchy (`E4`, `E5`, `N-28b`, `N-28e`)
The customer order page (`/orders/:orderId` and `/orders/:orderId/:tab`) replaces the collapsed `"Order details"` disclosure (`CustomerOrderLayout.tsx`) with a single scannable workspace:

1. **Single lifted workspace query & uniform not-found short-circuit (`E5`):** `OrderDetailView` (customer area only) owns **one** `useQuery(trpc.orders.stages.workspace.queryOptions({ orderId }, { refetchOnWindowFocus: true, refetchInterval: WORKSPACE_REFRESH_MS, refetchIntervalInBackground: false }))` and passes its query state/data to the horizontal journey stepper, the Next-action banner, the `Your tasks` tab badge, and `CustomerPhaseWizard`. `CustomerPhaseWizard` accepts the lifted query result instead of issuing a second `orders.stages.workspace` query, guaranteeing **1 request on load and 1 request per 30 s tick** (never multiplied). When an order is missing, inaccessible, trashed, or tombstoned, the shared `orders.get` / `orders.stages.workspace` not-found state short-circuits the entire workspace before any tab mounts — **all six sections render the one identical not-found state** (never per-tab errors that differ or leak existence).
2. **Route-template links only:** Every internal link across the dashboard, order list, and order workspace (including `Start`/`Continue`, tab links, `Up next`, `Message team`, and `Pay now`) is constructed strictly from static client route templates and server public IDs (e.g., `` `/orders/${order.publicId}/tasks` ``, `` `/invoices/${invoice.publicId}` ``) — **never from a server-supplied URL or path string**.
3. **Compact order header:** Breadcrumbs (`Orders / <reference>`), `projectName` (`<h1>`), `Order <reference>`, status badge (`OrderStatusBadge`), lock badge (`LockBadge` when locked), and contextual header CTA (`AddPacketsLink` when `canAddPackets` is true).
4. **Blocking banners (above tabs):** `OrderGroupPanel`, lock callout (`LOCK_DESCRIPTIONS`), and feature-contributed `ORDER_BANNERS` (e.g., `AcceptanceGate`) remain above the workspace so blocking gates are never missed.
5. **Horizontal journey stepper & phase-name action wording (`N-28b`, `O3`, `N-28q`, `N-28t`):** Rendered directly below the header using `OrderProgress` (`variant="steps"` + compact percentage/phase caption), sourced **exclusively from `orders.stages.workspace`** (its ordered `stages[]` and per-stage `state` / viewable flags — **never** from a client-side reading of the workflow definition, so Increment 27 disabled phases and non-viewable phases remain hidden). Completed viewable phases are clickable to inspect past work inside `Your tasks`. On narrow screens (`< 768px`), the stepper wraps cleanly or switches to a compact current-step summary + expandable step list with zero horizontal overflow. **Phase-name action & hint wording (`O3`, `N-28t`):** On `bd8178df`, `StageWorkspaceNext` (`server/modules/orders/stages.ts:132-136`) is `{ number, label, opensImmediately }` — a phase name, a number, and a flag, with no server-composed button or hint wording — while customer button text and hints are composed on the client in `finalPhaseAction` (`client/src/features/orders/stages/wizardModel.ts:410-421`), `derivedPhaseActionLabel` (`wizardModel.ts:429-447`), `derivedPhaseActionHint` (`wizardModel.ts:450-452`), `openPhaseLabel` (`wizardModel.ts:455-457`), and `PhaseWizard.tsx:451,925,1344`. With **zero new server fields**, Increment 28 eliminates every digit derived from `stage.index` or `workspace.next.number` in customer-facing labels and hints: phase names appear **only verbatim from server fields** (`stage.customerLabel` at `stages.ts:55`, `workspace.next.label` at `stages.ts:134`, or the admin-written `finish.actionLabel`), and the client owns **only the fixed action verbs and fixed hint phrasing** in the table below. After this change, **`workspace.next.number` is not read anywhere on customer screens** (`"n of m"` progress comes exclusively from `workspace.progress`):

   | Case | Exact button label | Exact hint | Source of every part |
   | --- | --- | --- | --- |
   | Last phase (`workspace.next === null`) | `Submit <stage.customerLabel>` | `"This completes your order."` | Fixed client verb `"Submit "` + verbatim `stage.customerLabel`; fixed client copy (`ORDER_COMPLETE_HINT`, `wizardModel.ts:405`). |
   | Next phase opens immediately (`workspace.next.opensImmediately === true`, `!stage.canSubmit`) | `"Continue to the next phase"` | *(none / `null`)* | Fixed client copy. |
   | Next phase opens immediately, Submit-and-lock (`workspace.next.opensImmediately === true`, `stage.canSubmit === true`) | `Submit <stage.customerLabel>` | *(none / `null`)* | Fixed client verb `"Submit "` + verbatim `stage.customerLabel`. |
   | Next phase opens after team review (`workspace.next.opensImmediately === false`) | `Submit <stage.customerLabel>` | `<workspace.next.label> opens after our team has reviewed this phase.` *(if `workspace.next.label` is non-empty; else `"The next phase opens after our team has reviewed this phase."`)* | Fixed client verb `"Submit "` + verbatim `stage.customerLabel`; verbatim `workspace.next.label` + fixed client copy (or number-free fixed client fallback). |
   | Derived format 1/2 (`forward: true`, `forwardWording: "continue"`) | `"Continue to the next phase"` | *(none / `null`)* | Fixed client copy. |
   | Derived format 1/2 (`forward: true`, `forwardWording: "submit"`) | `Submit <stage.customerLabel>` | *(none / `null`)* | Fixed client verb `"Submit "` + verbatim `stage.customerLabel`. |
   | Derived format 1/2 (`forward: true`, `forwardWording: "complete"`) | `Submit <stage.customerLabel>` | `"This completes your order."` | Fixed client verb `"Submit "` + verbatim `stage.customerLabel`; fixed client copy (`ORDER_COMPLETE_HINT`). |
   | Derived format 1/2 (`!forward`, admin-written `finish.actionLabel` present & non-blank) | `<finish.actionLabel.trim()>` | *(none / `null`)* | Admin-written action label verbatim. |
   | Derived format 1/2 (`!forward`, no admin-written label) | `"Continue to the next phase"` (when `hasNextPhase`) or `Submit <stage.customerLabel>` (when `!hasNextPhase`) | *(none / `null`)* | Fixed client copy, or fixed client verb `"Submit "` + verbatim `stage.customerLabel`. |
   | Open-phase entry point (`openPhaseLabel`, `PhaseWizard.tsx:451`) | `Open <stage.customerLabel>` | *(none / `null`)* | Fixed client verb `"Open "` + verbatim `stage.customerLabel` (no `stage.index + 1` digit). |
6. **Six always-visible underline tabs (`R8`, `N-28c`):** Styled via `RouteTabs` with a crisp bottom-border active indicator (`--color-action`, `2px` underline) and arrow-key roving focus:
   1. **`Overview`** (`/orders/:orderId`)
   2. **`Your tasks`** (`/orders/:orderId/tasks`) — paired with an accessible text/count badge when the customer has pending action (never a colour-only dot; see §8).
   3. **`Files`** (`/orders/:orderId/files`)
   4. **`Messages`** (`/orders/:orderId/messages`) — paired with `OrderMessagesUnreadBadge` showing numeric unread count.
   5. **`Questions & answers`** (`/orders/:orderId/questions`)
   6. **`Activity`** (`/orders/:orderId/activity`)
   - **Unknown tab handling (`N-28c`):** Any unknown `:tab` segment falls back silently to `Overview` and is **never** reflected into the DOM, toasts, or live regions.
7. **Compact mobile shortcuts row (`E4`, below `lg`):** Directly beneath the underline tabs (visible via `lg:hidden`), a compact wrapping row of `min-h-11` secondary links (`Invoices` → `/orders/:orderId/invoices`, with payable badge if applicable; `Sharing` → `/orders/:orderId/sharing`) ensures phone and tablet users reach billing and sharing immediately without scrolling past the full main column.
8. **Two-thirds / one-third body (`lg:grid-cols-12`, 8 cols main / 4 cols rail):**
   - **Left 2/3 main column (on `Overview`):**
     - **Next-action banner (most prominent visual element on the page, `N-28s`):** High-contrast accented card at the top of the main column showing the single clear action the customer needs right now. **Zero new customer-visible server fields:** the heading uses existing `stage.customerLabel` (`orders.stages.workspace`, `server/modules/orders/stages.ts:55`), and the prompt uses either existing `stage.decisionMessage` (`stages.ts:67`, rendered as escaped plain text when `waitingOn === "status_action"` and non-null) or fixed client copy keyed by `stage.waitingOn` / workspace state (reusing `WAITING_MESSAGE` and `INVOICE_PREPARING_MESSAGE` from `client/src/features/orders/stages/wizardModel.ts:81-88`):
       - Customer-actionable phase (`canSubmit` / `canNext` / `customerAcknowledgementsPending > 0` without `waitingOn === "status_action"`): heading `stage.customerLabel`, fixed prompt `"Complete the items in your tasks for this phase to move your order forward."`, and primary CTA (`Start order` / `Continue order` / `Open your tasks`) landing directly on `/orders/:orderId/tasks` (`E2`).
       - `waitingOn === "status_action"`: heading `stage.customerLabel`, prompt `stage.decisionMessage` (escaped plain text) if non-null else fixed `WAITING_MESSAGE.status_action` (`"When you're ready, choose one of the options below."`), and primary CTA (`Open your tasks`) landing on `/orders/:orderId/tasks` (`E2`).
       - `waitingOn === "payment"` (`N-28e`): for Owner/Contributor (`order.accessRole !== "viewer"`), displays payable invoice number, fixed `WAITING_MESSAGE.payment` (`"This step completes when your payment is confirmed."`; or `INVOICE_PREPARING_MESSAGE` `"Your invoice is being prepared."` when no open invoice exists yet), and primary **`Pay now`** link (`/invoices/:invoicePublicId`). For **Viewer** grants (`order.accessRole === "viewer"`), displays fixed read-only text `"Waiting for payment. Only the order owner or a contributor can pay this invoice."` and a secondary `"View invoice"` link (no primary `"Pay now"` button; server remains authoritative on payment).
       - `waitingOn === "team"`: calm informational banner with heading `stage.customerLabel` and fixed `WAITING_MESSAGE.team` (`"Our team is working on this step. Nothing is needed from you right now."`).
       - All phases complete (`percent === 100`, not canceled): success banner with fixed prompt `"This order is complete. You can still view your files, messages, and activity below."` and primary **`Download your deliverables`** link to `/orders/:orderId/files`.
       - Canceled: neutral frozen banner with fixed prompt `"This order was canceled. You can still review past files, messages, and activity below."`
     - **Order summary & items:** Existing `Overview` summary (`Reference`, `Status`, `Placed`, `Last updated`, `Your access`, `Subtotal`/`Discount`/`Total`) and line items with `ItemPacketDetails`, plus secondary destructive cancel control at the bottom when `order.transitions` includes a destructive option.
   - **Left 2/3 main column (on non-Overview tabs: `Your tasks`, `Files`, `Messages`, `Activity`, and `Questions & answers`):** Renders the active section panel at full 2/3 width (or full 12-column width on `< lg`).
   - **Right 1/3 rail (always visible on `lg+`, stacks cleanly below main column on `< lg`):**
     - **Project team contact card** (see §7.2 for exact fields and strict zero-staff-PII rule).
     - **Order billing & sharing cards (`lg+`):** Quick access to **Invoices** (`/orders/:orderId/invoices`) and **Order sharing** (`/orders/:orderId/sharing`).

### 3.2 One-Step Task Reach & Deep-Link Compatibility (`R8`, `E2`, `N-28c`)
Customers MUST reach their active task in **one step** from every action-oriented entry point, and every existing deep link MUST keep working:

| Source / incoming link (today on `main`) | Where it lands after Increment 28 |
| --- | --- |
| Dashboard order card `Start order` / `Continue order` (`CustomerOrderActionButton.tsx:70,100`) | **`/orders/:orderId/tasks`** (directly opens `Your tasks` and focuses `#order-wizard-anchor`). `"View order"` opens `/orders/:orderId` (`Overview`). |
| Dashboard `Up next` card CTA | **`/orders/:orderId/tasks`** (one click to active task). |
| `/orders` list row `Start order` / `Continue order` (`CustomerOrderActionButton`) | **`/orders/:orderId/tasks`**. |
| Order page Next-action banner CTA | **`/orders/:orderId/tasks`** (or `/invoices/:invoicePublicId` for payment). |
| Action-needed notifications & status emails (`server/modules/orders/orderService.ts:283,1455,1551,1642` when customer can act; `server/modules/orders/requirements.ts:851` phase unlock/requirements) | **Server edit (`N-28j`):** Updated to build **`/orders/${publicId}/tasks`** strictly from `canonicalOrigin` + static template + `publicId` so clicking an action-needed email or notification lands directly on `Your tasks` in one step. Existing `/orders/:id` links in older emails keep working (opening `Overview` with prominent Next-action banner), and mail templates / link validation checks accept `/tasks`. Non-actionable informational notices (`access.ts:257,365`, completed/canceled updates) keep `/orders/:orderId`. |
| `/orders/:orderId` (default) | Opens `Overview` (with prominent Next-action banner at top). If `#order-wizard-anchor` hash is present, opens **`Your tasks`** and focuses `#order-wizard-anchor`. |
| `/orders/:orderId/tasks` | Opens **`Your tasks`** tab (`CustomerPhaseWizard`). |
| `/orders/:orderId/files` & `/orders/:orderId/files?slot=K[&mode=record]` | Opens **`Files`** tab (`OrderFilesTab`) with slot/recorder focus preserved. |
| `/orders/:orderId/messages` (`engagement/automationTriggers.ts:48`) | Opens **`Messages`** tab (`OrderMessagesTab`). |
| `/orders/:orderId/questions` | Opens **`Questions & answers`** tab (phase Q&A + intake). |
| `/orders/:orderId/intake` & **`/orders/:orderId?tab=intake`** (`compliance/intakeService.ts:799,814`) | Preserved aliases: both open **`Questions & answers`** tab with the Intake section focused. |
| `/orders/:orderId/activity` | Opens **`Activity`** tab (Notes + Status history + Order history). |
| `/orders/:orderId/notes` & `/orders/:orderId/history` | Preserved aliases: open **`Activity`** tab focused on Notes or Order history respectively. |
| `/orders/:orderId/invoices` & `/orders/:orderId/sharing` | Preserved routes: render `OrderInvoicesTab` / `SharingPanel` cleanly inside the workspace body with back link to `Overview`. |
| Unknown `/orders/:orderId/<anything-else>` (`N-28c`) | Falls back silently to **`Overview`**; unknown segment is never echoed into DOM, toasts, or live regions. |

### 3.3 Empty States for All Six Sections & Non-Phased Orders (`E3`)
No section ever renders a blank panel. Every section has explicit, plain-language empty-state copy:

| Section | Empty state (standard phased order) | Non-phased / format 1–2 derived order |
| --- | --- | --- |
| **Overview** | Line items empty: *"This order has no line items."* | Same summary + line items; Next-action banner reflects derived `waitingOn` (`status_action` / `team` / `payment` / `delivered` / `canceled`). |
| **Your tasks** | No customer action required: calm `WaitingScreen` / status card explaining who holds the next step (*"Nothing is needed from you right now. Our team is working on <phase>."* or *"All phases are complete."*). | Renders `DerivedOrderWizard` + `OrderYourFiles` (or `WorkflowRulesPanel` fallback); when no customer transitions exist, displays *"Nothing is needed from you right now. Check Overview or Messages for updates from our team."* |
| **Files** | *"No files have been uploaded or shared on this order yet."* (plus upload action when the current phase allows uploads). | *"No files have been uploaded or shared on this order yet."* |
| **Messages** | *"No messages yet. Send a message below to reach the ReadyPackets team about this order."* (composer shown when `canWrite`, read-only note when locked/viewer). | Same. |
| **Questions & answers** | *"This order has no questions to answer right now."* | *"This order does not use phase questions."* (if an intake form is attached, shows `OrderIntakeTab`; otherwise shows the clear empty state). |
| **Activity** | Notes: *"No notes yet."* Status/Order history: *"No status updates recorded yet."* | Same (notes + status history + `audit.orderStatusHistory` / `audit.orderActivity`). |

---

## 4. Customer Dashboard & Cross-Order Pages

### 4.1 Customer Dashboard (`/`, `CustomerHomePage.tsx`) (`E1`, `L-28f`, `L-28g`, `L-28h`, `L-28n`, `N-28d`, `N-28i`, `N-28k`, `N-28l`, `N-28m`, `N-28o`)
Page sizes: **Dashboard recent orders = `limit: 5`** (`orders.list({ limit: 5 })`); **Order list `/orders` = `limit: 25`** (`orders.list({ limit: 25, bucket })`); **Dashboard recent messages = `limit: 3`** (`engagement.messages.threads({ limit: 3 })`, customer viewers only per `L-28n`).

**Shared caller scope (`L-28f`, `N-28k`):** Extract the exact caller-scoped predicate from `orderService.ts:841-870` into **one shared helper `callerOrderScope(principal, now)`**: `(orders.ownerUserId = principal.userId OR orders.id IN (active, unexpired grants for principal.userId)) AND liveOrderPredicate()`. `orders.list`, its `bucket` filter, and `orders.dashboardSummary` MUST all use `callerOrderScope` — **never `policy.listAccessibleOrderIds`** (which returns `{ all: true }` for non-customers with `orders.read_all` and caps silently at 500). Because unreadable, revoked, expired-grant, trashed, and tombstoned orders never enter `callerOrderScope`, counts and execution cost depend solely on the caller's own set size (zero count or timing oracle).

**Shared parameterised SQL status-category predicate (`L-28h`, `N-28l`):** Every status key in a bound workflow version belongs to one category (`start | working | waiting | done | canceled`). Resolve the caller's distinct `workflow_version_id`s from `callerOrderScope` (a tiny fixed set) and build one shared **parameterised** Drizzle/SQL predicate over `(orders.workflowVersionId, orders.statusKey)` — **never string-built SQL interpolated from status keys**:
- `completed` = status category `done`
- `canceled` = status category `canceled`
- `active` = status category NOT IN (`done`, `canceled`) (i.e., `start | working | waiting`, and **any status whose category is unknown counts as `active`** per `N-28l`)

Both `orders.dashboardSummary` (`activeCount`, `completedCount`) and `orders.list({ bucket })` for `all | active | completed | canceled` apply this exact parameterised SQL predicate **before `LIMIT`** alongside the `id` cursor, so counts are exact even beyond 600 orders and every SQL bucket's full paged list length equals its summary count.

**Bounded actionability algorithm & `needs_attention` (`L-28g`, `N-28m`):** Because `customerOrderAction` (`"start" | "continue"`, defined for both owners and contributor grantees identically to `orders.list` / `toListItems`) depends on workflow phase rules and pending acknowledgements/payments rather than status category alone, it cannot be expressed purely in SQL without schema changes. Increment 28 therefore bounds it explicitly:
- **Hard ceiling & window semantics (`N-28m`):** Load at most the **`500` newest live active orders** (`callerOrderScope` + active SQL predicate, `ORDER BY orders.id DESC LIMIT 501`) and run the existing batched `toListItems` / `ownerCanActForOrders` pipeline over at most 500 rows (**constant number of batched queries — zero per-order N+1 loop**). `orders.list({ bucket: "needs_attention" })` shares these exact window semantics: it returns **actionable orders among the 500 most recent active orders**.
- **`capped: boolean`:** Returned as `true` when the caller has > 500 live active orders (row 501 exists), and `false` otherwise. When `capped === false`, `needsAttentionCount`, `upNext`, and `orders.list({ bucket: "needs_attention" })` are exact; when `capped === true`, the dashboard `"Needs your attention"` KPI tile displays `"500+"` honestly and `/orders?bucket=needs_attention` notes that it shows actionable orders among the 500 most recent active orders.
- **Rate limit & input validation (`L-28g`, `N-28i`, `N-28m`):** `orders.dashboardSummary` is a `protectedProcedure` with `meta({ rateLimit: "api" })` and `input(z.strictObject({}))`. `orders.list` accepts `bucket: z.enum(["all", "active", "needs_attention", "completed", "canceled"]).optional()` and carries the **same `meta({ rateLimit: "api" })` rate limit** as `orders.dashboardSummary` (including when `bucket === "needs_attention"`). On `/orders`, the `?bucket=` query parameter is allowlisted client-side: unknown values fall back silently to `all` and are **never reflected** into the DOM, toasts, or live regions.

**`orders.dashboardSummary` output:**
- `activeCount: number` (exact SQL aggregate over `callerOrderScope` + active predicate).
- `completedCount: number` (exact SQL aggregate over `callerOrderScope` + `done` predicate).
- `needsAttentionCount: number` (count of actionable orders within the 500-order active ceiling).
- `capped: boolean` (`true` iff live active orders exceed 500).
- `upNext: { publicId: string; reference: string; projectName: string; phaseLabel: string | null; customerOrderAction: "start" | "continue"; updatedAt: Date } | null` — deterministic highest-priority actionable order (`updatedAt DESC, id DESC`) within the bounded active set.
- **Staff/admin viewers & dashboard mail isolation (`L-28f`, `L-28n`):** Because `callerOrderScope` is strictly caller-scoped regardless of `orders.read_all`, staff/admin viewers with no personal orders or grants receive zeros, `capped: false`, and `upNext: null` (never tenant-wide counts or another customer's order). Because the existing `engagement.messages.threads` and `engagement.messages.unreadSummary` endpoints scope through `orders.listAccessibleOrderIds` (which is tenant-wide for staff with `orders.read_all`), **Increment 28 applies a client-only guard on `/` (`L-28n`):** when the viewer is not a customer (same signal as the existing staff-viewer handoff, `useIsStaffViewer`), the **Unread messages** KPI tile and the **Recent messages** card are **neither rendered nor queried** (`enabled: !isStaffViewer`, zero calls to `threads` or `unreadSummary`); instead, the dashboard renders the staff-viewer handoff with a link to the staff inbox. No server change and no new scope input are added to `engagement.messages.*`. A staff member who also owns personal orders still sees their caller-scoped order tiles on `/` and uses `/messages` (or the staff inbox) for mail.

**Unread messages window semantics (`N-28o`):** `engagement.messages.unreadSummary` counts unread customer messages **within the existing message and order windows** (the newest 1,000 messages and 500-order ID cap), **not** an unbounded exact total. Because the existing response (`{ totalUnread, byOrder }` in `server/modules/engagement/messagesService.ts:576-579`) does not report whether a window cap was hit, **no server field is added in Increment 28**. **Follow-up note:** if a future increment adds a window-hit flag to `unreadSummary`, the dashboard tile should display a capped figure (such as `"999+"`).

Dashboard layout (when the customer has at least one accessible order; 0 orders keeps `FirstOrderGuide`):
1. **Greeting & account prompts:** Existing `PageHeader`, `RequiredActions`, and `PolicyAcceptance` banner.
2. **Summary KPI tiles (`grid-cols-2 lg:grid-cols-4` for customers; 3 order tiles for staff viewers who own personal orders per `L-28n`):**
   - **Active orders** (`orders.dashboardSummary.activeCount`, links to `/orders?bucket=active`)
   - **Needs your attention** (`orders.dashboardSummary.capped ? "500+" : orders.dashboardSummary.needsAttentionCount`, links to **`/orders?bucket=needs_attention`**)
   - **Completed orders** (`orders.dashboardSummary.completedCount`, links to `/orders?bucket=completed`)
   - **Unread messages** *(customer viewers only, `L-28n`)* (`engagement.messages.unreadSummary.totalUnread`, count within the existing message and order windows per `N-28o`, links to `/messages`)
3. **Two-thirds / one-third dashboard body (`lg:grid-cols-12`, 8 cols / 4 cols):**
   - **Left 2/3 — Recent order cards (`orders.list({ limit: 5 })`):** Each card displays project name (link to `/orders/:orderId`), reference, relative `updatedAt`, status text badge (`OrderStatusBadge`), `LockBadge` if locked, thin progress bar + `"n of m"` phase label (`OrderListProgress`, omitted when `progressPercent === null`), and one-step `CustomerOrderActionButton` (landing on `/orders/:orderId/tasks` for `start`/`continue`).
   - **Right 1/3 — Action & communication column:**
     - **Up next card (most prominent card in the right rail):** Powered by `orders.dashboardSummary.upNext`; displays project name, current phase label, and primary CTA button landing directly on `/orders/:orderId/tasks`. When `upNext === null`, shows calm *"You're all caught up"* copy with secondary `"Start an order"` link (`/orders/new`, or staff handoff).
     - **Recent messages card (`N-28d`, customer viewers only per `L-28n`):** Rendered and queried **only for customer viewers** (omitted for staff viewers, who see the staff-viewer handoff with a link to the staff inbox and use `/messages` or the staff inbox for mail). Lists up to 3 threads from `engagement.messages.threads({ limit: 3 })` (reusing the existing server-side `visibility = "customer"` filter and 120-char `lastMessagePreview`, rendered strictly as escaped plain text — **adds no new preview source**), unread count badge, `"Open messages"` link to `/messages`, and compact support ticket status link to `/support` (`engagement.tickets.openSummary`). **Count consistency:** for customers, dashboard unread/thread counts (`engagement.messages.unreadSummary`) and displayed threads (`engagement.messages.threads`) both filter through the identical live accessible order set (`orders.listAccessibleOrderIds` + `liveOrderPredicate()`, excluding trashed/tombstoned/revoked orders) and `visibility = "customer"`, so counts within the existing message and order windows (`N-28o`) never disagree with what the customer can see (never `"3 threads, 2 shown"`).

### 4.2 Audit of Cross-Order Files Page & Cross-Order Messages Page (`E6`)
- **Cross-order Messages page (`/messages`):** **EXISTS TODAY** (`client/src/features/engagement/pages/CustomerMessagesPage.tsx`, route in `engagement/routes.tsx:22`), backed by `engagement.messages.threads`, `unreadSummary`, and `markAllRead`. **Decision:** Keep `/messages` and refresh its styling to match Increment 28; zero backend changes needed.
- **Cross-order Files page (`/files`):** **DOES NOT EXIST TODAY.** `client/src/features/files/routes.tsx` defines only `/admin/files`, and `server/modules/files/router.ts:32` requires `orderId: id` on `files.list`. **Decision:** Kept **out of Increment 28** (no global `/files` nav entry and no faked cross-order file count tile). An ownership-scoped, paginated, scan-state-filtered cross-order `files.listMine` query and customer `/files` page belong in **Increment 29** (Upload & Media Security Hardening, which already adds persisted `scan_state` on `order_files` and modifies the file-listing path).

---

## 5. New-Order Flow Decision (`/orders/new`)

**Decision: Keep `/orders/new` (`NewOrderPage.tsx`) as a dedicated full page with a horizontal 3-step stepper (`Choose items` → `Details` → `Review`), styled in the updated visual language.**

Rationale for keeping a full page instead of converting to a modal:
1. **Mobile usability (`320px`–`768px`):** `NewOrderPage.tsx` hosts `PacketPicker` (multi-packet tier cards + deliverable lists), live `PacketSummary` server quotes (`orders.quote`), quantity inputs, `PromoCodeField` (its own `<form>`), project name + 5,000-char note, and the `AgreementDialog` modal (`AGREEMENT_REQUIRED`). Putting a multi-step checkout inside a modal causes nested dialogs, mobile scroll-trap issues, cramped `320px` forms, and loss of browser back-button/URL state.
2. **Deep-link & add-on URL support:** `/orders/new?addTo=<orderPublicId>` is a bookmarked/linked entry point from `AddPacketsLink` and `CustomerShell` navigation.
3. **Visual alignment:** Refreshing `<ol aria-label="Progress">` into the horizontal numbered stepper matches the order workspace visually without degrading phone ergonomics or WCAG 2.2 focus management.

---

## 6. What Existing Orders See

| Existing order state / format | Journey stepper & progress bar | Next-action banner | Six always-visible tabs | Server / runtime behaviour |
| --- | --- | --- | --- | --- |
| **Format 3 (phased) — active, customer's turn** | Horizontal stepper of enabled stages from `orders.stages.workspace` (`N-28b`); completed viewable phases clickable; `"n of m"` + `%` on dashboard & list. | Prominent accented CTA (`Start order` / `Continue order` → `/orders/:orderId/tasks`). | All 6 visible; `Your tasks` shows accessible pending-action badge (`PhaseWizard` active). | Unchanged (`orders.stages.workspace`). |
| **Format 3 (phased) — waiting on team or payment** | Horizontal stepper with current phase highlighted. | `waitingOn === "payment"` shows **`Pay now`** for Owner/Contributor or read-only `"Waiting for payment"` + `"View invoice"` for Viewer (`N-28e`); `waitingOn === "team"` shows calm waiting notice. | All 6 visible; `Your tasks` renders `WaitingScreen` + read-only past phases. | Unchanged (`orders.stages.workspace` + `compliance.invoices.listForOrder`). |
| **Format 3 (phased) — completed (`100%`)** | All enabled phases shown as `completed` (`100%`). | Success banner with **`Download your deliverables`** link to `/orders/:orderId/files`. | All 6 visible; `Your tasks` renders completion view + read-only phase review. | Unchanged. |
| **Format 1 / 2 (derived / non-phased)** | Single derived step from `orders.stages.workspace` (`workspace.derived === true`); if `progressPercent === null` on list/dashboard, `OrderListProgress` renders nothing. | If `customerOrderAction === "continue"` (`waitingOn === "status_action"`), CTA opens `/orders/:orderId/tasks` (`DerivedOrderWizard` + `TransitionControl`); otherwise calm waiting/status banner. | All 6 visible with explicit empty states (`E3`); `Your tasks` mounts `DerivedOrderWizard` + `OrderYourFiles`. | Unchanged; zero workflow migration required. |
| **Canceled order** | Stepper & progress bar frozen at last value with explicit **"Canceled"** text label (`progressCanceled: true`). | Neutral banner: *"This order was canceled and cannot be resumed."* No forward CTA. | All 6 visible in read-only mode. | Unchanged (`lockBlocks` / terminal status). |
| **Locked order (`archived`, `legal_hold`, etc.)** | Stepper shown normally; `LockBadge` + `LOCK_DESCRIPTIONS` callout displayed above tabs. | Reflects read-only lock state (no write CTAs). | All 6 visible; write controls hidden/refused per server `canWrite: false`. | Unchanged (`policy.ts` `lockBlocks`). |
| **Trashed or tombstoned order** | Not shown anywhere; excluded from `orders.dashboardSummary` and `orders.list`. | Not shown anywhere. | Returns `ORDER_NOT_FOUND` ("We couldn't open this order") — no existence oracle. | Unchanged (`liveOrderPredicate()` in `policy.ts:59`). |
| **Shared order (Viewer vs. Contributor)** | Identical read-only stepper & progress. | Viewer sees read-only status summary (no submit/upload/`Pay now` CTAs, `N-28e`); Contributor sees allowed write actions per server `canWrite` / `customerOrderAction`. | All 6 visible; server enforces `GRANT_READ_ONLY` on writes. | Unchanged (`currentGrant` in `policy.ts:69`). |

---

## 7. Server Changes, Authorisation & Data Exposure

Existing read/write authorisation rules are unchanged. Increment 28 introduces **three explicit, bounded server changes** (zero database migrations, zero new customer-visible fields):
1. **Shared `callerOrderScope` + `orders.dashboardSummary` (`L-28f`, `L-28g`, `N-28i`, `N-28k`):** Extracts the existing caller-only scope from `orderService.ts:841-870` into one shared `callerOrderScope(principal, now)` helper and adds read-only `orders.dashboardSummary` (`protectedProcedure`, `meta({ rateLimit: "api" })`, `input(z.strictObject({}))`), using SQL aggregates for `activeCount`/`completedCount` and a 500-order active ceiling with `capped: boolean` for `needsAttentionCount`/`upNext`.
2. **Server-side `orders.list` `bucket` filter (`L-28h`, `N-28i`, `N-28l`, `N-28m`):** Adds optional `bucket: z.enum(["all", "active", "needs_attention", "completed", "canceled"])` to `orders.list` with the **same `meta({ rateLimit: "api" })` rate limit** as `orders.dashboardSummary` (including when `bucket === "needs_attention"`), sharing `callerOrderScope` and the **parameterised** SQL status-category predicate before `LIMIT` for `all | active | completed | canceled` (unknown status category counts as `active`) and the identical 500-order active ceiling for `needs_attention` (actionable orders among the 500 most recent active orders).
3. **Action-needed notification & email links (`N-28j`):** Updates action-needed order notices (`server/modules/orders/orderService.ts:283,1455,1551,1642` when customer can act; `server/modules/orders/requirements.ts:851`) to build `canonicalOrigin + "/orders/" + publicId + "/tasks"`, while keeping older `/orders/:id` links working and verifying mail templates / link checks accept `/tasks`.

### 7.1 Complete Query Audit (Request Allowlist for §10.1 `E7`)
Every query invoked by Increment 28 customer pages is listed below; automated request-allowlist tests (`E7`) fail if any page calls a procedure outside this table:

| Client surface | tRPC / HTTP query | Server location & ownership / access guard | Customer data isolation |
| --- | --- | --- | --- |
| Dashboard | `orders.dashboardSummary` *(new, additive read-only, `E1`, `L-28f`, `L-28g`, `N-28i`)* | `server/modules/orders/orderService.ts` → shared `callerOrderScope(principal, now)` (owner or active unexpired grant + `liveOrderPredicate()`, **never** `policy.listAccessibleOrderIds`), `meta({ rateLimit: "api" })`, `z.strictObject({})`. | SQL aggregates for exact `activeCount`/`completedCount`; 500-order active ceiling with `capped` flag for `needsAttentionCount`/`upNext` (customer `phaseLabel` only). Staff/admin with `orders.read_all` see only their own/granted scope (zeros when none); no count/timing oracle (`N-28k`). |
| Dashboard, Order list | `orders.list` *(optional server-side `bucket` `z.enum` filter, `E1`, `L-28f`, `L-28h`, `N-28i`, `N-28l`, `N-28m`)* | `server/modules/orders/orderService.ts:841-870` → shared `callerOrderScope(principal, now)` + shared **parameterised** SQL status-category predicate before `LIMIT` (`all | active | completed | canceled`, unknown category = `active`) or 500-order active ceiling (`needs_attention`: actionable orders among the 500 most recent active orders), with `meta({ rateLimit: "api" })`. | Customer `statusLabel`, customer `phaseLabel` (`orderService.ts:646`), `progressPercent`, `customerOrderAction`. Never internal notes or staff labels. |
| Order workspace | `orders.get` | `server/modules/orders/orderService.ts:932` → `policy.assertCanReadOrder(principal, orderId, { tx })` inside `REPEATABLE READ` snapshot + `liveOrderPredicate()`. | `area = "customer"`: omits `console` block, omits `visibility: "internal"` notes, omits blocked transitions. |
| Order workspace (single shared query, `E5`) | `orders.stages.workspace` | `server/modules/orders/stages.ts` → `policy.assertCanReadOrder` + `liveOrderPredicate()`. | Customer labels & viewable stages only (`N-28b`); no `staffLabel`, no `adminTasks`, no disabled stages. |
| Order workspace (`Your tasks`) | `orders.requirements.forOrder` | `server/modules/orders/router.ts:474-475` → `policy.assertCanReadOrder`. | Customer-scoped requirements & `canAccept` for caller only. |
| Order workspace (`Your tasks`, `Questions & answers`) | `orders.questions.customerList` | `server/modules/orders/questionsAccess.ts:44` → `policy.assertCanReadOrder`. | Customer-visible questions & answers for `orderId` only. |
| Order workspace (`Your tasks`) | `compliance.acceptance.forPhase` | `server/modules/compliance/acceptance.ts:289-299,633-638` (`forPhaseInTx` in read-only `REPEATABLE READ` tx → `contextOrNotFound` → `gatesPort().context(orderPublicId, principal, tx)` throwing `ORDER_NOT_FOUND` / `PHASE_NOT_FOUND`). | Scoped strictly to `(orderId, stageKey)`. |
| Order workspace (`Files`, `Your tasks`) | `files.list`, `files.teamFiles`, `files.phasePolicy` | `server/modules/files/index.ts:572,664` → `orders.assertCanReadOrder`. | Filters out `staff_only` and deleted files for customers. |
| Order workspace (`Messages`), Dashboard *(customer viewers only, `L-28n`)*, `/messages` | `engagement.messages.listByOrder`, `threads`, `unreadSummary` | `server/modules/engagement/messagesService.ts:238,617,763,827` → `orders.listAccessibleOrderIds` + `orders.assertCanReadOrder` / `assertCanReadOrderById` (no server change or new scope input in Increment 28). | On `/`, `threads` and `unreadSummary` are **neither rendered nor queried** when `useIsStaffViewer` is true (`L-28n`; staff viewers see the staff-viewer handoff linking to the staff inbox). For customers, `canReadInternalNotes(principal)` is `false`, strictly `visibility: "customer"`, `threads` 120-char plain-text preview (`N-28d`), and `unreadSummary` counts within the existing 1,000-message / 500-order windows (`N-28o`). |
| Dashboard | `engagement.tickets.openSummary` | `server/modules/engagement/ticketsService.ts:268-295` → `assertFullSession(principal)` + `eq(engagementSupportTickets.requesterUserId, principal.userId)` + `liveTicketPredicate()`. | Caller's own live tickets only. |
| Order workspace (`Overview` / `Invoices` / payment banner) | `compliance.invoices.listForOrder` | `server/modules/compliance/invoicesService.ts:1229` → `ordersSvc.assertCanReadOrder(principal, orderPublicId)`. | Invoices for `orderId` only; non-accessible orders return `NOT_FOUND`. |
| Order workspace (`Activity`, `N-28a`) | `audit.orderStatusHistory` (`OrderHistoryTab.tsx:47`), `audit.orderActivity` (`OrderHistoryTab.tsx:120`) | `server/modules/audit/orderActivity.ts:227,372` → `deps.services.orders.assertCanReadOrder(principal, input.orderPublicId)` (routed at `server/modules/audit/router.ts:42-56`). | Strictly customer projection only; no internal/staff audit events. |
| Order workspace (`Sharing`), Order list | `orders.sharing.list`, `orders.sharing.myInvitations` | `server/modules/orders/sharing.ts:57-61,71-81` (`assertCanManage` → `deps.policy.assertCanReadOrder` inside snapshot tx, owner or `orders.manage` staff/admin) & `server/modules/orders/sharing.ts:63-67,198-208` (full customer session + `myVerifiedEmailIndex` + pending & unexpired). | Grants for `orderId` (owner-managed) or caller's own verified-email pending invitations only. |
| Order workspace (Team contact card) | `platform.presentation` (`api.presentation()`) | `server/modules/platform/presentation.ts:73` (`sensitivity: "public"`, `settings.ts:96`). | Public `supportText` plain text only (already shown on sign-in & help). |
| New order (`/orders/new`) | `orders.catalog.list`, `orders.quote`, `orders.addOnTarget` | `server/modules/orders/router.ts` → active public catalog; `addOnTarget` checks caller ownership + `liveOrderPredicate()`. | Customer-accessible catalog & caller's own project root only. |

### 7.2 Project Team Contact Card — Strict Zero-Staff-PII Specification
The right-rail **Project team** card on `/orders/:orderId` MUST **never** expose staff personal email addresses, staff personal phone numbers, staff usernames, staff names, or internal coordinator/staff assignments. Its component prop interface accepts **strictly `{ orderPublicId: string; orderReference: string; accessRole: AccessRole; supportText?: string | null }`** — zero user or staff fields of any kind. It renders strictly:

1. **Heading:** `"Need help with this order?"` / `"ReadyPackets team"`.
2. **Primary action:** **`Message team`** button → navigates via static route template `` `/orders/${orderPublicId}/messages` ``.
3. **Secondary link:** **`Open a support ticket`** → links to `/support/new`.
4. **Optional administrator-configured support text:** `presentation.supportText` from `platform.presentation.support_text` (`server/modules/platform/settings.ts:95`, `sensitivity: "public"`, max 500 chars plain text), rendered strictly as escaped plain text (`<p className="whitespace-pre-wrap break-words">`, never HTML) **only when non-empty**.
5. **Order reference helper:** Displays `orderReference` and caller's access role (`ACCESS_ROLE_LABELS[accessRole]`).

---

## 8. Accessibility & Responsive Plan

All Increment 28 views target **WCAG 2.2 AA** across light and dark themes (no colour-only indicators, minimum `44 px` touch targets, `4.5:1` text and `3:1` indicator contrast, responsive at `320 px` / `768 px` / `1280 px`):

1. **Contrast (`>= 4.5:1`):**
   - Primary text, secondary labels, helper text, and badges use existing verified semantic tokens (`text-ink`, `text-body`, `text-muted`, `--color-action: #137568` at `5.57:1` on white / `#2EC4B6` on `#071824` dark).
   - **Disabled button contrast fix:** Disabled buttons retain readable label contrast (targeting `>= 4.5:1` with explicit border + muted surface rather than faint `opacity-30` wash-out) paired with visible explanatory helper text.
2. **No colour-only indicators (explicit dot fix):**
   - Pending action on the `Your tasks` tab is **never** a colour-only dot: it uses a visible text/numeric badge (e.g., `"Action needed"` or count pill with accessible label) paired with a shape/icon. `Messages` keeps its numeric `OrderMessagesUnreadBadge`.
   - Stepper states (`completed`, `current phase`, `not started`, `locked`, `canceled`) always pair icon + text label (`OrderProgress` `STATE_META`), never colour alone.
3. **Touch targets & typography:**
   - Every interactive control (tabs, stepper buttons, mobile shortcuts row, order card CTAs, team card buttons, phone bottom bar) has a minimum **`44 × 44 px`** hit target (`min-h-11`).
   - Minimum metadata font size is **`12px`** (`text-xs`).
4. **Responsive breakpoints (`320px`, `768px`, `1280px`):**
   - **`320px` (phone):** Zero horizontal scroll; KPI tiles stack 2×2; `RouteTabs` switches to its labelled native `<select>` below `480px`; **compact `Invoices` / `Sharing` shortcuts row sits directly under the tabs (`E4`)**; Next-action banner sits first above active tab content; Project team card stacks cleanly below.
   - **`768px` (tablet):** 2×2 KPI tiles; horizontal underline tabs with scroll arrows if needed; compact shortcuts row under tabs (`lg:hidden`); full-width main workspace with stacked right rail.
   - **`1280px` (desktop):** 4-column KPI tile row; full `lg:grid-cols-12` (8/4) two-thirds / one-third workspace and dashboard layout alongside `CustomerShell` sidebar.
5. **Keyboard navigation & screen readers:**
   - Underline tabs (`RouteTabs`): roving `tabindex`, `ArrowLeft`/`ArrowRight`/`Home`/`End`, manual activation (`Enter`/`Space`), focus preserved across URL tab changes.
   - Clicking `Start`/`Continue` or Next-action CTA moves focus to `#order-wizard-anchor` inside `Your tasks`.
   - Live status changes (30 s workspace refresh, tab switch announcements) use existing `aria-live="polite"` regions.
6. **Reduced motion (`prefers-reduced-motion: reduce`):**
   - `OrderProgress` respects `prefers-reduced-motion: reduce` (no fill or count-up animation). All new transitions use `motion-safe:` utilities for instant state changes.

---

## 9. Sample-vs-Increment Mapping Table

| Element in customer reference screens | Increment 28 decision | Notes / backing |
| --- | --- | --- |
| Dashboard 4 summary KPI tiles | **Included (`E1`, `L-28n`, `N-28o`)** | `Active orders`, `Needs your attention`, `Completed orders` (exact SQL totals / 500-order active ceiling from `orders.dashboardSummary`), `Unread messages` (customer viewers only per `L-28n`; count within existing message & order windows per `N-28o` from `engagement.messages.unreadSummary`). |
| Dashboard order cards with status pill + thin progress bar + `"n of m"` | **Included** | Uses `OrderStatusBadge` + `OrderListProgress` (`orders.list({ limit: 5 })`). |
| Dashboard right-column "Up next" card | **Included (`E1`)** | Exact highest-priority actionable order across all accessible orders from `orders.dashboardSummary.upNext`; one-click link to `/orders/:orderId/tasks`. |
| Dashboard right-column "Recent messages" card | **Included (`N-28d`, `L-28n`)** | Customer viewers only (`L-28n`); backed by `engagement.messages.threads({ limit: 3 })` (plain-text 120-char preview under `visibility = "customer"`). |
| Order page horizontal journey stepper & phase actions | **Included (`N-28b`, `O3`)** | Sourced exclusively from `orders.stages.workspace` via `OrderProgress`; stepper and action buttons use the phase's customer name and never contradict it with a raw index (`O3`). |
| Order page underline tabs (`Overview`, `Your tasks` `/tasks`, `Files` `/files`, `Messages` `/messages`, `Questions & answers` `/questions`, `Activity` `/activity`) | **Included (`R8`, `E2`, `N-28c`)** | 6 always-visible tabs via `RouteTabs`; deep links `/intake`, `?tab=intake`, `/notes`, `/history`, `/invoices`, `/sharing` preserved; unknown `:tab` falls back silently to `Overview`. |
| Order page 2/3 main + 1/3 right rail with prominent Next-action banner + mobile shortcuts row | **Included (`R8`, `E4`, `N-28e`)** | Next-action banner tops 2/3 column (Viewer-safe payment state); `lg:hidden` `Invoices`/`Sharing` shortcuts row directly under tabs on phones/tablets. |
| Order page right-rail Project team contact card | **Included (privacy-hardened)** | Shows `ReadyPackets team`, `Message team` CTA, `Open a support ticket`, optional escaped plain-text `supportText`, and order reference — **zero staff personal email/phone**. |
| Global `Messages` page (`/messages`) | **Included (refreshed)** | Already exists on `main` (`CustomerMessagesPage.tsx`). |
| Global `My files` page (`/files`) & cross-order file count | **Deferred to Increment 29 (`E6`)** | Requires ownership-scoped, paginated, scan-state-filtered `files.listMine` query (lands in Increment 29 alongside persisted `scan_state` on `order_files`). |
| Modal new-order wizard | **Excluded** | `/orders/new` stays a full page with horizontal 3-step stepper (§5). |
| Colour-only pending dot on `Your tasks` tab | **Overridden (accessibility)** | Replaced with accessible text/count badge (never colour alone; `>= 4.5:1` text / `>= 3:1` indicator contrast). |
| Demo names, synthetic business strings, or mock turnaround dates from screenshots | **Excluded** | Zero demo strings; only real order data and synthetic test fixtures (`Zeus Greene`, `RPCUS-ZEUGREE-A1B2C3D4`, `example.test`). |

---

## 10. Tests, Clicked-Pass Plan & Documents to Update

### 10.1 Automated Tests (`E1`, `E5`, `E7`, `N-28b`, `N-28c`)
- **Server tests (`server/modules/orders/dashboardSummary.test.ts` — new, `E1`, `E7`, `L-28f`, `L-28g`, `L-28h`, `N-28i`, `N-28j`):**
  - **Staff/admin caller scope (`L-28f`):** A staff or admin caller with `orders.read_all` gets **only** their own and active unexpired granted orders (zeros and `upNext: null` when they hold none — never tenant-wide counts or another customer's order).
  - **Scale & constant query count (`L-28f`, `L-28g`):** Across 5 orders and **600 orders** (multi-page & above the 500 actionability ceiling): `activeCount` and `completedCount` are exact; `capped` flips to `true` above 500 active orders (with `"500+"` on UI); and the **SQL query count is constant** between 5 and 600 orders (zero per-order query loop).
  - **Isolation & no oracle (`N-28k`):** Never counts or returns another customer's order, a revoked grant, an expired grant, a trashed order, or a tombstoned order; `z.strictObject({})` rejects extra keys on `dashboardSummary`, and `z.enum` rejects unknown buckets on `orders.list`.
  - **Bucket / summary parity, unknown categories & rate limit (`L-28h`, `N-28l`, `N-28m`):** For every SQL bucket (`all`, `active`, `completed`, `canceled`), paging `orders.list({ bucket })` to completion returns the exact total matching `orders.dashboardSummary` (`activeCount`, `completedCount`, etc.); the shared status-category SQL predicate is parameterised (zero string-built SQL from status keys) and counts any status whose category is unknown as `active` (`N-28l`); for `needs_attention`, the list length equals `needsAttentionCount` within the 500 most recent active orders and `orders.list` carries the same `api` rate limit as `orders.dashboardSummary` (`N-28m`).
  - **Server email/notification `/tasks` links (`N-28j`):** Verifies action-needed notices (`orderService.ts:283,1455,1551,1642`, `requirements.ts:851`) emit `canonicalOrigin + "/orders/" + publicId + "/tasks"` and pass mail template / link validation checks.
- **Client request-allowlist tests (`E7`):**
  - One test per redesigned page (`/`, `/orders`, `/orders/:orderId`, `/messages`, `/orders/new`) recording every tRPC/HTTP request made on mount and asserting **zero procedures outside §7.1's table**.
- **Single workspace query & polling test (`E5`):**
  - Mounts `/orders/:orderId` (customer area) with fake timers; asserts `orders.stages.workspace` is called **exactly once** on initial render and **exactly once** per 30 s interval (never multiplied across stepper, banner, tab badge, and wizard).
- **Dashboard & order-list tests (`client/src/features/dashboard/dashboard.test.tsx`, `orders.test.tsx`):**
  - Renders 4 summary KPI tiles from `orders.dashboardSummary` + `engagement.messages.unreadSummary`, displaying `"500+"` when `capped === true` and linking `"Needs your attention"` to `/orders?bucket=needs_attention`.
  - Verifies `/orders?bucket=` client allowlist (`N-28i`): unknown query values default to `all` and are never reflected into DOM, toasts, or live regions.
  - Renders order cards with status text, progress bar, `"n of m"` phase label, and one-step `CustomerOrderActionButton` navigating to `/orders/:orderId/tasks`; hides bar when `progressPercent === null`.
  - Renders prominent `Up next` card (linking to `/orders/:orderId/tasks`) and `Recent messages` card (escaped plain-text preview, `N-28d`), asserting thread/unread counts match visible live accessible threads (never `"3 threads, 2 shown"`).
  - **Staff-viewer dashboard mail isolation (`L-28n`):** A staff viewer with `orders.read_all` loading `/` makes **zero calls** to `engagement.messages.threads` or `engagement.messages.unreadSummary`, renders **no customer message text** in the DOM, and sees the staff-viewer handoff with a link to the staff inbox (a staff member who also owns personal orders still sees their caller-scoped order tiles on `/` and uses `/messages` for mail).
  - Preserves `FirstOrderGuide` for 0-order customers and staff-viewer handoff.
  - Automated `axe` check with zero critical/serious violations.
- **Customer order workspace tests (`client/src/features/orders/orders.test.tsx` & `customerWizard.test.tsx`):**
  - Renders horizontal journey stepper sourced strictly from `orders.stages.workspace` (`N-28b`, verifying disabled/non-viewable phases never appear) + **all 6 underline tabs always visible** (no `"Order details"` collapse button).
  - **Phase-name action & hint acceptance test (`O3`, `N-28t`):** A phase whose `stage.customerLabel` is `"Phase 1 intake"` sitting at `stage.index: 1` is tested across **every case** of the §3.1 item 5 table (last phase `next === null`, next opens immediately with/without `canSubmit`, next opens after team review with `workspace.next.label`, derived format 1/2 `forward` with `continue`/`submit`/`complete`, derived `!forward` with/without admin-written label, and `openPhaseLabel`): asserts **zero rendered text matching `/phase 2/i`** across button labels, confirmation dialogs, and hints, and asserts the post-review hint names the next phase verbatim by `workspace.next.label` (`"<workspace.next.label> opens after our team has reviewed this phase."`).
  - **Existing tests pinning old index-derived strings to update in the Increment 28 PR (`N-28t`):**
    - `client/src/features/orders/stages/wizard.test.tsx`: lines 208, 225, 231 (`StepWizard` `"Submit phase 1"` fixture strings); lines 273–389, 521–716, 929, 1519–1591 (`PhaseWizard` `"Submit phase 1"` / `"Submit phase 2"` buttons and `"Phase 2/3 opens after our team has reviewed this phase."` hints); lines 1255–1277 (`finalPhaseAction`, `openPhaseLabel`, and `derivedPhaseActionLabel` unit assertions); lines 1619, 1717–1854 (`DerivedOrderWizard` `"Submit phase 1"` assertions).
    - `client/src/features/orders/stages/customerWizard.test.tsx`: lines 134, 145, 149, 510, 527, 612, 759, 774 (`"Submit phase 1"` button clicks) and line 786 (`/^Submit phase \d+$/` helper pattern).
    - `client/src/features/orders/orders.test.tsx`: lines 1852–1854 (assertion checking no bogus `"Submit phase 1"` footer button below active decision buttons — updated to assert no `Submit <customerLabel>` button).
  - Verifies one-step task reach (`E2`), **route-template-only link construction** (every link including `Pay now` is built from static client route templates + server public IDs, never server-supplied URL/path strings), and all deep links: `/orders/:id`, `/orders/:id/tasks`, `/orders/:id/files`, `/orders/:id/messages`, `/orders/:id/questions`, `/orders/:id/intake`, `/orders/:id?tab=intake`, `/orders/:id/activity`, `/orders/:id/notes`, `/orders/:id/history`, `/orders/:id/invoices`, `/orders/:id/sharing`, and `#order-wizard-anchor`.
  - Verifies **trashed/tombstoned/inaccessible orders**: navigating to each of the 6 sections (`/`, `/tasks`, `/files`, `/messages`, `/questions`, `/activity`) short-circuits via the shared workspace/order lookup and renders the **one identical not-found state** (zero per-tab error divergence).
  - Verifies unknown `:tab` falls back to `Overview` and never reflects into DOM, toasts, or live regions (`N-28c`).
  - Verifies all 6 section empty states + non-phased format 1/2 empty states (`E3`).
  - Verifies mobile shortcuts row (`Invoices`, `Sharing`) below `lg` (`E4`) and Viewer-safe payment banner (`N-28e`).
  - Verifies **Project team contact card prop contract**: TypeScript/unit test asserting the component's props carry **no user/staff fields at all** (no staff name, email, phone, or coordinator — strictly `{ orderPublicId, orderReference, accessRole, supportText }`), and rendered output shows `Message team`, `Open a support ticket`, and escaped plain-text `supportText` with zero staff PII.
  - Verifies `Your tasks` pending badge is accessible text/count (never colour-only) and disabled controls have clear contrast + helper text.
  - Automated `axe` check on `Overview`, `Your tasks`, and `Activity` with zero critical/serious violations.
- **New-order tests (`orders.test.tsx`):**
  - Verifies horizontal 3-step stepper, keyboard navigation, `?addTo=` mode, and `AgreementDialog` flow remain intact.

### 10.2 Manual Clicked-Pass Plan (Before Merging Implementation PR)
1. **Viewports (`320px`, `768px`, `1280px`):** Click through Dashboard (`/`), Order list (`/orders` across server buckets), New order (`/orders/new`), Order workspace (`/orders/:orderId` across all 6 tabs + mobile shortcuts row + `/invoices` + `/sharing`), and Messages (`/messages`) verifying zero horizontal overflow, `>= 44×44 px` touch targets, and `>= 12px` minimum text.
2. **Existing order matrix:** Manually inspect a format-3 active order, a payment-waiting order (Owner + Viewer), a format-1/2 derived order, a completed order, a canceled order, a locked order, and an order with empty sections (`E3`).
3. **One-step task reach & keyboard-only pass:** Navigate Dashboard `Up next` / order card `Continue` → `/orders/:orderId/tasks` in one click; navigate Journey stepper → Underline tabs (arrow keys + Enter) → Project team `Message team` CTA without a mouse.
4. **Reduced motion & Dark mode:** Toggle `prefers-reduced-motion: reduce` and Light/Dark themes verifying instant transitions and `>= 4.5:1` contrast (including disabled buttons and pending badges).

### 10.3 Documents to Update When Increment 28 Implements
1. `docs/guides/CUSTOMER_GUIDE.md` and `docs/guides/ORDER_PHASES_HELP.md`: document the redesigned dashboard, 6-section order workspace, one-step task links, and preserved deep links.
2. `docs/application-context/STATUS.md`: mark Increment 28 complete with head SHA and verification summary.
3. `docs/application-context/APPLICATION_CONTEXT.md`: record `orders.dashboardSummary`, `orders.list` `bucket` filter, and the customer workspace & dashboard layout.
4. `docs/session-logs/`: add concise Increment 28 delivery entry (synthetic data only).

---

## 11. Database Migrations

**Zero database migrations.** Increment 28 requires no schema changes, no new tables or columns, and no backfill scripts. `orders.dashboardSummary` and the optional `bucket` filter on `orders.list` query existing indexed columns using the shared `callerOrderScope` helper (`orderService.ts:841-870` + `liveOrderPredicate()`) and the shared SQL status-category predicate.
