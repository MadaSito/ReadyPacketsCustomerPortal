# Increment 28 Contract — Customer Order Workspace & Dashboard

- **Status:** Revision 1 (Contract only; no implementation code until authorised by Lead)
- **Base commit:** `main` `485a29a13ff82e1dc6c42ec8dd4a09ca07f87cd9`
- **Programme reference:** `docs/engineering/WORKFLOW_ORDER_PROGRAMME_MAP.md` (PR #84; Lead Rulings `R1`–`R17`, especially `R8`, `R16`, `R17`)
- **Owner:** `client_builder`

---

## 1. Purpose & Scope

Increment 28 redesigns the customer-facing order workspace (`/orders/:orderId`), customer dashboard (`/`), customer order list (`/orders`), and customer messages inbox (`/messages`) in the clean visual language established by the customer portal reference screens, while keeping **zero database migrations**, **zero authorisation changes**, and **100% compatibility with existing deep links and older order formats**.

Out of scope for Increment 28:
- Administrator Workflow Studio (Increment 27).
- Staff/console order workspace redesign (`/admin/orders/:orderId` — stays untouched).
- New backend cross-order file indexing or global `/files` customer page (no cross-order customer file query exists on `main`; see §4).
- New database columns, tables, or migrations (see §11).

---

## 2. Inventory of Existing Customer Routes, Pages & Components

| Existing route / file on `main` | Current behaviour | What it becomes in Increment 28 |
| --- | --- | --- |
| `/` (`client/src/features/dashboard/pages/CustomerHomePage.tsx`) | Greeting header, `RequiredActions`, and `WidgetGrid` (`RecentOrdersWidget` span 8 + `CustomerEngagementWidget` span 4 + `PolicyAcceptance` span 12). | Redesigned customer dashboard (§3): greeting header + `RequiredActions` + `PolicyAcceptance` banner, **4 summary KPI tiles**, two-thirds left column of **order cards** (status text + progress bar + `"n of m"` + action button), and one-third right column with prominent **Up next** card + **Recent messages** card. `FirstOrderGuide` preserved when the customer has zero orders (and staff-viewer handoff preserved via `useIsStaffViewer`). |
| `/orders` (`client/src/features/orders/pages/OrdersListPage.tsx`) | `PendingInvitations` card + `DataTable` of orders (`OrderListProgress` bar, status badge, lock badge, access role, total, `CustomerOrderActionButton`) + `LoadMore`. | Retains `PendingInvitations`, pagination (`LoadMore`), and staff-viewer handoff. Refreshes order rows/cards with the shared status + progress bar + `"n of m"` component (`OrderListProgress`) and clean filter bar (All / Active / Completed / Canceled, client-side over loaded rows or status chip) while keeping zero horizontal overflow at `320px`. |
| `/orders/new` (`client/src/features/orders/pages/NewOrderPage.tsx`) | Full-page 3-step wizard (`Choose items` → `Details` → `Review`), supporting packet catalog (`PacketPicker` + `PacketSummary`), promo codes (`PromoCodeField`), cart handoff, agreement gate, and `?addTo=<orderPublicId>` project additions. | **Stays a full page with the horizontal 3-step stepper** (§5), styled with the updated visual stepper, surface tokens, and mobile spacing. All existing add-on, cart, quote, idempotency, and policy-gate behaviours remain unchanged. |
| `/orders/:orderId` & `/orders/:orderId/:tab` (`OrderDetailPage.tsx`, `OrderDetailView.tsx`, `CustomerOrderLayout.tsx`) | Customer view renders `CustomerPhaseWizard` first and hides all tabs (`overview`, `intake`, `files`, `messages`, `invoices`, `history`, `notes`, `sharing`) inside a collapsed `"Order details"` disclosure (`CustomerOrderLayout.tsx`). `/activity` aliases to `notes`. | Replaces the hidden `"Order details"` collapse on the customer side with **R8's six always-visible sections** in an underline tab bar (`Overview` `/`, `Your tasks` `/tasks`, `Files` `/files`, `Messages` `/messages`, `Questions & answers` `/questions`, `Activity` `/activity`), topped by the horizontal journey stepper and laid out in a **two-thirds / one-third body** with a prominent **Next-action banner** and **Project team contact card** (§3). Console area (`area="console"`) is untouched. |
| `client/src/features/orders/stages/CustomerPhaseWizard.tsx`, `PhaseWizard.tsx`, `DerivedOrderWizard.tsx`, `StepWizard.tsx`, `WaitingScreen.tsx` | Full phase execution UI (30 s polling, focus refresh, policy acceptance, questions, uploads, audio, review & submit, derived format 1/2 fallback). | Mounted inside the **`Your tasks`** tab (and linked directly from the prominent **Next-action banner**). Preserves every polling, consent, upload, and error-handling invariant. |
| `client/src/features/files/OrderFilesTab.tsx` & `PhaseFiles.tsx` | Per-order files list, phase upload panels, team files, deliverables, phase ZIP archive. | Mounted directly in the always-visible **`Files`** tab (`/orders/:orderId/files`) with refreshed card framing. |
| `client/src/features/engagement/OrderMessagesTab.tsx` & `pages/CustomerMessagesPage.tsx` | Per-order message thread (`/orders/:orderId/messages`) with `OrderMessagesUnreadBadge`; cross-order messages inbox (`/messages`). | `OrderMessagesTab` mounts in the always-visible **`Messages`** tab; `/messages` (`CustomerMessagesPage.tsx`) keeps its route and is refreshed to match the card/list visual language while preserving filter, unread toggle, and `Mark all read`. |
| `client/src/features/orders/stages/StageQuestions.tsx` & `client/src/features/compliance/customer/OrderIntakeTab.tsx` | Phase questions rendered inside `PhaseWizard`; order intake form on `/orders/:orderId/intake`. | Both surface cleanly inside the always-visible **`Questions & answers`** tab (`/orders/:orderId/questions`, with `/orders/:orderId/intake` deep link preserved). |
| `client/src/features/audit/OrderHistoryTab.tsx` & `Activity` (Notes + Status history in `OrderDetailView.tsx`) | Separate `Order history` (`/history`) and `Notes` (`/notes`, alias `/activity`) tabs. | Unified inside the always-visible **`Activity`** tab (`/orders/:orderId/activity`), keeping `/notes` and `/history` deep links working. |
| `client/src/features/compliance/customer/InvoicePages.tsx` (`OrderInvoicesTab`) & `client/src/features/orders/SharingPanel.tsx` | Separate `/invoices` and `/sharing` tabs behind `"Order details"`. | Surfaced via right-rail summary cards (Invoices & Sharing) AND their existing URLs (`/orders/:orderId/invoices`, `/orders/:orderId/sharing`) continue to render their full panels without 404 or redirect loss. |
| `client/src/app/shell/CustomerShell.tsx` | Sticky header, navy left sidebar (`lg+`), drawer (`< lg`), phone bottom bar (`< md`). | Preserved intact (no new unbacked nav entries; existing `Dashboard`, `My orders`, `Create an order`, `Messages`, `Notifications`, `Support`, `Account` navigation unchanged). |

---

## 3. Customer Order Workspace (`R8`)

### 3.1 Layout & Visual Hierarchy
The customer order page (`/orders/:orderId` and `/orders/:orderId/:tab`) replaces the collapsed `"Order details"` disclosure (`CustomerOrderLayout.tsx`) with a single scannable workspace:

1. **Compact order header:** Breadcrumbs (`Orders / <reference>`), `projectName` (`<h1>`), `Order <reference>`, status badge (`OrderStatusBadge`), lock badge (`LockBadge` when locked), and contextual header CTA (`AddPacketsLink` when `canAddPackets` is true).
2. **Blocking banners (above tabs):** `OrderGroupPanel`, lock callout (`LOCK_DESCRIPTIONS`), and feature-contributed `ORDER_BANNERS` (e.g., `AcceptanceGate`) remain above the workspace so blocking gates are never missed.
3. **Horizontal journey stepper:** Rendered directly below the header using `OrderProgress` (`variant="steps"` + compact percentage/phase caption), showing each enabled phase's customer label, icon + text state (`completed`, `current phase`, `not started`, `locked`), and clickable completed phases to inspect past work. On narrow screens (`< 768px`), the stepper wraps cleanly or switches to a compact current-step summary + expandable step list with zero horizontal overflow.
4. **Six always-visible underline tabs (`R8`):** Styled via `RouteTabs` with a crisp bottom-border active indicator (`--color-action`, `2px` underline) and arrow-key roving focus:
   1. **`Overview`** (`/orders/:orderId`)
   2. **`Your tasks`** (`/orders/:orderId/tasks`) — paired with an accessible count/label badge when the customer has pending action (never a colour-only dot; see §8).
   3. **`Files`** (`/orders/:orderId/files`)
   4. **`Messages`** (`/orders/:orderId/messages`) — paired with `OrderMessagesUnreadBadge` showing numeric unread count.
   5. **`Questions & answers`** (`/orders/:orderId/questions`)
   6. **`Activity`** (`/orders/:orderId/activity`)
5. **Two-thirds / one-third body (`lg:grid-cols-12`, 8 cols main / 4 cols rail):**
   - **Left 2/3 main column (on `Overview`):**
     - **Next-action banner (most prominent visual element on the page):** High-contrast accented card at the top of the main column showing the single clear action the customer needs right now:
       - If the current phase is customer-actionable (`canSubmit` / `canNext` / `waitingOn === "status_action"` / pending acknowledgements): displays the current phase name, brief plain-language prompt, and primary CTA button (`Start order` / `Continue` / `Open your tasks`) that navigates to `/orders/:orderId/tasks` (and focuses `#order-wizard-anchor`).
       - If `waitingOn === "payment"`: displays payable invoice summary and primary **`Pay now`** link (`/invoices/:invoicePublicId`).
       - If `waitingOn === "team"`: calm informational banner ("Our team is working on <phase>. Nothing is needed from you right now.").
       - If all phases are complete (`percent === 100`, not canceled): success banner with primary **`Download your deliverables`** link to `/orders/:orderId/files`.
       - If canceled: neutral frozen banner stating the order was canceled.
     - **Order summary & items:** Existing `Overview` summary (`Reference`, `Status`, `Placed`, `Last updated`, `Your access`, `Subtotal`/`Discount`/`Total`) and line items with `ItemPacketDetails` (tier, timeline, outcome, expandable deliverables), plus secondary destructive cancel control at the bottom when `order.transitions` includes a destructive option.
   - **Left 2/3 main column (on non-Overview tabs: `Your tasks`, `Files`, `Messages`, `Activity`, and `Questions & answers`):** Renders the active section panel at full 2/3 width (or full 12-column width on `< lg`).
   - **Right 1/3 rail (always visible on `lg+`, stacks cleanly below main column on `< lg`):**
     - **Project team contact card** (see §7.2 for exact fields and strict zero-staff-PII rule).
     - **Order quick-facts / shortcuts card:** Quick links to **Invoices** (`/orders/:orderId/invoices`, with payable count if loaded) and **Order sharing** (`/orders/:orderId/sharing`, showing current access role), keeping the top underline bar cleanly at 6 tabs while keeping billing and collaboration one click away.

### 3.2 Deep-Link Compatibility (`R8`)
Every existing customer order URL and hash anchor MUST keep working without breaking bookmarks or email links:

| Incoming URL | Resolution in Increment 28 |
| --- | --- |
| `/orders/:orderId` | Opens `Overview` tab (with prominent Next-action banner at top of 2/3 body). If `#order-wizard-anchor` hash is present, switches to `Your tasks` and focuses `#order-wizard-anchor`. |
| `/orders/:orderId/tasks` | Opens **`Your tasks`** tab (`CustomerPhaseWizard`). |
| `/orders/:orderId/files` | Opens **`Files`** tab (`OrderFilesTab`). |
| `/orders/:orderId/messages` | Opens **`Messages`** tab (`OrderMessagesTab`). |
| `/orders/:orderId/questions` | Opens **`Questions & answers`** tab (phase Q&A + intake form). |
| `/orders/:orderId/intake` | Preserved alias: opens **`Questions & answers`** tab with the Intake section expanded/focused. |
| `/orders/:orderId/activity` | Opens **`Activity`** tab (Notes + Status history + Order history). |
| `/orders/:orderId/notes` | Preserved alias: opens **`Activity`** tab scrolled/focused to Notes. |
| `/orders/:orderId/history` | Preserved alias: opens **`Activity`** tab scrolled/focused to Order history. |
| `/orders/:orderId/invoices` | Preserved route: renders `OrderInvoicesTab` cleanly inside the workspace body (with a breadcrumb/back link to `Overview`). |
| `/orders/:orderId/sharing` | Preserved route: renders `SharingPanel` cleanly inside the workspace body. |

---

## 4. Customer Dashboard & Cross-Order Pages

### 4.1 Customer Dashboard (`/`, `CustomerHomePage.tsx`)
When the customer has at least one accessible order (when zero orders exist, `FirstOrderGuide` is preserved):

1. **Greeting & account prompts:** Existing `PageHeader` (`Good morning/afternoon/evening, <firstName>`), `RequiredActions` (low recovery codes / passkey prompt), and `PolicyAcceptance` banner when policies require acceptance.
2. **Four summary KPI tiles (`grid-cols-2 lg:grid-cols-4`):** Every tile is computed strictly from existing, ownership-scoped queries with **zero fabricated counts**:
   - **Active orders:** Count of non-completed, non-canceled orders in the customer's loaded `orders.list` window (with clear `"+"` suffix if `nextCursor` indicates more pages).
   - **Needs your attention:** Count of orders where `customerOrderAction === "start" || customerOrderAction === "continue"` (exact server-computed actionability from `orders.list`).
   - **Completed orders:** Count of orders with `progressPercent === 100 && !progressCanceled` (or terminal completed status).
   - **Unread messages:** Exact `totalUnread` from `engagement.messages.unreadSummary` (clicking navigates to `/messages`). *(Why not a "Files" KPI tile? Because `server/modules/files/router.ts` has no cross-order customer file count query; we surface real unread-message counts instead of inventing or N+1-fetching file counts.)*
3. **Two-thirds / one-third dashboard body (`lg:grid-cols-12`, 8 cols / 4 cols):**
   - **Left 2/3 — Order cards (`RecentOrdersWidget` refreshed):** Up to 5 most recent orders from `orders.list({ limit: 5 })` (plus `"View all orders"` link to `/orders`). Each order card renders:
     - Project name (link to `/orders/:orderId`), reference, and relative `updatedAt`.
     - **Status text badge** (`OrderStatusBadge`) + `LockBadge` if locked.
     - **Thin progress bar + `"n of m"` phase label** (`OrderListProgress`, showing e.g. `"Step 2 of 5 · Intake"` and `"40%"`, hidden cleanly when `progressPercent === null` on non-phased orders).
     - Action button (`CustomerOrderActionButton`, e.g. `Start order` / `Continue` / `Open`).
   - **Right 1/3 — Action & communication column:**
     - **Up next card (most prominent card in the right rail):** Surfaces the single highest-priority order needing customer action (first order in `orders.list` with `customerOrderAction === "start" | "continue"`), showing its project name, current phase label, and primary CTA button linking to `/orders/:orderId/tasks`. When no order needs customer action, shows a calm "You're all caught up" state with a secondary `"Start an order"` link (`/orders/new`, or staff handoff for staff viewers).
     - **Recent messages card:** Lists up to 3 most recent threads from `engagement.messages.threads({ limit: 3 })` showing order reference, truncated `lastMessagePreview`, relative `lastMessageAt`, unread badge (`unreadCount`), and `"Open messages"` link to `/messages` (plus compact support ticket status link to `/support` from `engagement.tickets.openSummary` so existing `CustomerEngagementWidget` visibility is preserved).

### 4.2 Audit of Cross-Order Files Page & Cross-Order Messages Page
- **Cross-order Messages page (`/messages`):** **EXISTS TODAY** (`client/src/features/engagement/pages/CustomerMessagesPage.tsx`, route in `engagement/routes.tsx:22`, nav item `Messages`). Backed by `engagement.messages.threads`, `engagement.messages.unreadSummary`, and `engagement.messages.markAllRead` — all enforcing `orders.listAccessibleOrderIds` + `orders.assertCanReadOrderById`. **Decision:** Keep `/messages` and refresh its layout/card styling to match Increment 28; no backend changes needed.
- **Cross-order Files page (`/files`):** **DOES NOT EXIST TODAY.** `client/src/features/files/routes.tsx` defines only `/admin/files` (admin-only). `server/modules/files/router.ts:32` requires `orderId: id` (ULID) on `files.list`; there is no cross-order customer file list or file count endpoint. **Decision:** Increment 28 does **NOT** add a global `/files` customer route or fake cross-order file counts. Customers continue to access files inside each order's always-visible **`Files`** tab (`/orders/:orderId/files`). Any future cross-order `My files` page would require a dedicated, paginated, ownership-scoped server procedure and is out of scope for Increment 28.

---

## 5. New-Order Flow Decision (`/orders/new`)

**Decision: Keep `/orders/new` (`NewOrderPage.tsx`) as a dedicated full page with a horizontal 3-step stepper (`Choose items` → `Details` → `Review`), styled in the updated visual language.**

Rationale for keeping a full page instead of converting to a modal:
1. **Mobile usability (`320px`–`768px`):** `NewOrderPage.tsx` contains `PacketPicker` (multi-packet tier cards + deliverable lists), live `PacketSummary` server quotes (`orders.quote`), quantity inputs for non-packet groups, `PromoCodeField` (its own `<form>`), project name + 5,000-char note, and the `AgreementDialog` modal (`AGREEMENT_REQUIRED`). Nesting a multi-step checkout wizard inside a modal creates nested dialogs (`AgreementDialog` inside a wizard dialog), scroll-trapping bugs on iOS/Android, cramped 320px layouts, and loss of browser back-button/URL state.
2. **Deep-link & add-on URL support:** `/orders/new?addTo=<orderPublicId>` is a bookmarked/linked entry point from `AddPacketsLink` and `CustomerShell` navigation (`Create an order`).
3. **Visual alignment:** Refreshing the existing `<ol aria-label="Progress">` into the same horizontal numbered stepper styling used on the order workspace achieves visual consistency without sacrificing phone ergonomics or WCAG 2.2 focus management.

---

## 6. What Existing Orders See

| Existing order state / format | Journey stepper & progress bar | Next-action banner | Six always-visible tabs | Server / runtime behaviour |
| --- | --- | --- | --- | --- |
| **Format 3 (phased) — active, customer's turn** | Full horizontal stepper of enabled phases; completed phases clickable; `"n of m"` + `%` shown on dashboard & list. | Prominent accented CTA (`Start order` / `Continue` → `Your tasks`). | All 6 visible; `Your tasks` shows accessible pending-action badge (`PhaseWizard` active). | Unchanged (`orders.stages.workspace`). |
| **Format 3 (phased) — waiting on team or payment** | Full horizontal stepper with current phase highlighted. | `waitingOn === "payment"` shows **`Pay now`** + invoice number; `waitingOn === "team"` shows calm waiting notice. | All 6 visible; `Your tasks` renders `WaitingScreen` + read-only past phases. | Unchanged (`orders.stages.workspace` + `compliance.invoices.listForOrder`). |
| **Format 3 (phased) — completed (`100%`)** | All phases shown as `completed` (`100%`). | Success banner with **`Download your deliverables`** link to `Files`. | All 6 visible; `Your tasks` renders completion view + read-only phase review. | Unchanged. |
| **Format 1 / 2 (derived / non-phased)** | Single derived step from `orders.stages.workspace` (`workspace.derived === true`); if `progressPercent === null` on list/dashboard, `OrderListProgress` renders nothing (no misleading bar). | If `customerOrderAction === "continue"` (`waitingOn === "status_action"`), CTA opens `Your tasks` (`DerivedOrderWizard` + `TransitionControl`); otherwise calm waiting/status banner. | All 6 visible; `Your tasks` mounts `DerivedOrderWizard` + `OrderYourFiles` (or `WorkflowRulesPanel` fallback if workspace unavailable). | Unchanged; zero workflow migration required. |
| **Canceled order** | Stepper & progress bar frozen at last value with explicit **"Canceled"** text label (`progressCanceled: true`). | Neutral banner: "This order was canceled and cannot be resumed." No forward CTA. | All 6 visible in read-only mode (customer can still view overview, download existing files, read messages/activity). | Unchanged (`lockBlocks` / terminal status). |
| **Locked order (`archived`, `legal_hold`, etc.)** | Stepper shown normally; `LockBadge` + `LOCK_DESCRIPTIONS` callout displayed above tabs. | Reflects read-only lock state (no write CTAs). | All 6 visible; write controls hidden/refused per server `canWrite: false`. | Unchanged (`policy.ts` `lockBlocks`). |
| **Trashed or tombstoned order** | Not shown anywhere. | Not shown anywhere. | Returns `ORDER_NOT_FOUND` ("We couldn't open this order" `ErrorState`) — identical to a non-existent order (no existence oracle). | Unchanged (`liveOrderPredicate()` in `policy.ts:59`). |
| **Shared order (Viewer vs. Contributor)** | Identical read-only stepper & progress. | Viewer sees read-only status summary (no submit/upload CTAs); Contributor sees allowed write actions per server `canWrite` / `customerOrderAction`. | All 6 visible; server enforces `GRANT_READ_ONLY` on writes. | Unchanged (`currentGrant` in `policy.ts:69`). |

---

## 7. Authorisation & Data Exposure (Unchanged)

Increment 28 introduces **zero new server endpoints**, **zero permission relaxations**, and **zero new customer-visible fields**.

### 7.1 Complete Query Audit
Every query invoked by the customer dashboard, order list, order workspace, messages page, and new-order page is an existing procedure with server-enforced ownership/access checks:

| Client surface | tRPC / HTTP query | Server location & existing ownership / access guard | Customer data isolation |
| --- | --- | --- | --- |
| Dashboard, Order list | `orders.list` | `server/modules/orders/orderService.ts` → `policy.listAccessibleOrderIds` (owned + active unexpired `orderGrants` + `liveOrderPredicate()`). | Customer-facing `statusLabel`, `phaseLabel` (customer label only), `progressPercent`, `customerOrderAction`. Never returns internal notes or staff labels. |
| Order workspace | `orders.get` | `server/modules/orders/orderService.ts:925` → `policy.assertCanReadOrder(principal, orderId, { tx })` inside `REPEATABLE READ` snapshot + `liveOrderPredicate()`. | `area = "customer"`: omits `console` block, omits `visibility: "internal"` notes, omits blocked transitions. |
| Order workspace (`Your tasks`, stepper, banner) | `orders.stages.workspace` | `server/modules/orders/stages.ts` → `policy.assertCanReadOrder` + `liveOrderPredicate()`. | Customer labels only; no `staffLabel`, no `adminTasks`. |
| Order workspace (`Your tasks`) | `orders.requirements.forOrder` | `server/modules/orders/router.ts:453` → `policy.assertCanReadOrder`. | Customer-scoped requirements & `canAccept` for caller only. |
| Order workspace (`Your tasks`, `Questions & answers`) | `orders.questions.customerList` | `server/modules/orders/questionsAccess.ts:44` → `policy.assertCanReadOrder`. | Customer-visible questions & answers for `orderId` only. |
| Order workspace (`Your tasks`) | `compliance.acceptance.forPhase` | `server/modules/compliance/acceptanceRouter.ts:19` → `orders.assertCanReadOrder`. | Scoped strictly to `(orderId, stageKey)`. |
| Order workspace (`Files`, `Your tasks`) | `files.list`, `files.teamFiles`, `files.phasePolicy` | `server/modules/files/index.ts:572,664` → `orders.assertCanReadOrder`. | Filters out `staff_only` and deleted files for customers. |
| Order workspace (`Messages`), Dashboard, `/messages` | `engagement.messages.listByOrder`, `threads`, `unreadSummary` | `server/modules/engagement/messagesService.ts:238,617,763,827` → `orders.listAccessibleOrderIds` + `orders.assertCanReadOrder` / `assertCanReadOrderById`. | `canReadInternalNotes(principal)` is `false` for customers; strictly `visibility: "customer"`. |
| Dashboard | `engagement.tickets.openSummary` | `server/modules/engagement/ticketsService.ts` → scoped to caller's `userId` (`protectedProcedure`). | Caller's own tickets only. |
| Order workspace (`Overview` / `Invoices` / payment banner) | `compliance.invoices.listForOrder` | `server/modules/compliance/invoicesService.ts:1229` → `orders.assertCanReadOrder`. | Invoices for `orderId` only; non-accessible orders return `NOT_FOUND`. |
| Order workspace (`Activity`) | `audit.orderHistory` (via `OrderHistoryTab`) | `server/modules/audit/` → `orders.assertCanReadOrder`. | Customer-safe order history entries only. |
| Order workspace (`Sharing`), Order list | `orders.sharing.list`, `orders.sharing.myInvitations` | `server/modules/orders/router.ts` → `policy.assertCanReadOrder` / caller's verified email. | Grants for `orderId` or caller's own pending invitations only. |
| Order workspace (Team contact card) | `platform.presentation` (`usePresentation` / `api.presentation()`) | `server/modules/platform/presentation.ts:73` (`sensitivity: "public"`). | Public `supportText` plain text only (already shown on sign-in & help). |
| New order (`/orders/new`) | `orders.catalog.list`, `orders.quote`, `orders.addOnTarget` | `server/modules/orders/router.ts` → active public catalog; `addOnTarget` checks caller ownership + `liveOrderPredicate()`. | Customer-accessible catalog & caller's own project root only. |

### 7.2 Project Team Contact Card — Strict Zero-Staff-PII Specification
The right-rail **Project team** card on `/orders/:orderId` MUST **never** expose staff personal email addresses, staff personal phone numbers, staff usernames, or internal staff assignments (none of which are customer-visible today). It renders strictly:

1. **Heading:** `"Need help with this order?"` / `"ReadyPackets team"`.
2. **Primary action:** **`Message team`** button → navigates directly to `/orders/:orderId/messages` (using the existing encrypted order message thread).
3. **Secondary link:** **`Open a support ticket`** → links to `/support/new` (existing customer support ticket flow).
4. **Optional administrator-configured support text:** `presentation.supportText` from `platform.presentation.support_text` (`server/modules/platform/settings.ts:95`, `sensitivity: "public"`, max 500 chars plain text), rendered as escaped plain text (`<p className="whitespace-pre-wrap break-words">`, never HTML) **only when non-empty**.
5. **Order reference helper:** Displays `order.reference` and caller's access role (`ACCESS_ROLE_LABELS[order.accessRole]`) so the customer can quote their reference if contacting support externally.

---

## 8. Accessibility & Responsive Plan (`R16`, `R17`)

All Increment 28 views target **WCAG 2.2 AA** across light and dark themes:

1. **Contrast (`>= 4.5:1`):**
   - Primary text, secondary labels, helper text, and all status/action badges use existing verified semantic tokens (`text-ink`, `text-body`, `text-muted`, `--color-action: #137568` at `5.57:1` on white / `#2EC4B6` on `#071824` dark).
   - **Disabled button contrast fix:** Any disabled button (e.g., locked phase submit, unavailable action) MUST keep readable label contrast (`>= 3:1` for disabled UI per WCAG guidance, targeting `>= 4.5:1` with explicit border + muted surface rather than faint `opacity-30` wash-out) and include visible explanatory helper text stating why the action is unavailable.
2. **No colour-only indicators (explicit dot fix):**
   - The sample shows a small amber dot on the `Your tasks` tab when action is pending. Increment 28 **never** relies on a colour-only dot: pending action on `Your tasks` is communicated with a visible text/numeric pill (e.g., `"Action needed"` or count badge with `aria-label` / `<span className="sr-only">`) paired with a shape/icon, and `Messages` keeps its numeric `OrderMessagesUnreadBadge`.
   - Stepper states (`completed`, `current phase`, `not started`, `locked`, `canceled`) always pair icon + text label (`OrderProgress` `STATE_META`), never colour alone.
3. **Touch targets & typography:**
   - Every interactive control (tabs, stepper buttons, order card CTAs, team card buttons, mobile bottom bar) has a minimum **`44 × 44 px`** hit target (`min-h-11`).
   - Minimum metadata font size is **`12px`** (`text-xs`, never `10px`–`11px`).
4. **Responsive breakpoints (`320px`, `768px`, `1280px`):**
   - **`320px` (phone):** Zero horizontal scroll; KPI tiles stack 2×2 (or 1-column if needed for long strings); 2/3 + 1/3 layout stacks vertically (Next-action banner first, then active tab content, then Project team card); `RouteTabs` switches to its labelled native `<select>` below `480px`; stepper shows compact progress + step list cleanly.
   - **`768px` (tablet):** 2×2 KPI tiles; horizontal underline tabs with scroll arrows if needed; comfortable single-column or balanced 2-column order cards; full-width main workspace with stacked right rail.
   - **`1280px` (desktop):** 4-column KPI tile row; full `lg:grid-cols-12` (8/4) two-thirds / one-third workspace and dashboard layout alongside `CustomerShell` sidebar.
5. **Keyboard navigation & screen readers:**
   - Underline tabs (`RouteTabs`): roving `tabindex`, `ArrowLeft`/`ArrowRight`/`Home`/`End`, manual activation (`Enter`/`Space`), focus preserved across URL tab changes.
   - Clicking the Next-action banner CTA moves focus to the `Your tasks` panel heading or `#order-wizard-anchor`.
   - Live status changes (30 s workspace refresh, tab switch announcements) use existing `aria-live="polite"` regions.
6. **Reduced motion (`prefers-reduced-motion: reduce`):**
   - `OrderProgress` already respects `prefers-reduced-motion: reduce` (no fill or count-up animation). All new hover/tab/card transitions use `motion-safe:` utilities so reduced-motion users get instant state changes.

---

## 9. Sample-vs-Increment Mapping Table

| Element in customer reference screens | Increment 28 decision | Notes / backing |
| --- | --- | --- |
| Dashboard 4 summary KPI tiles | **Included** | `Active orders`, `Needs your attention`, `Completed orders`, `Unread messages` (backed by `orders.list` + `engagement.messages.unreadSummary`). |
| Dashboard order cards with status pill + thin progress bar + `"n of m"` | **Included** | Uses `OrderStatusBadge` + `OrderListProgress` (`orders.list`). |
| Dashboard right-column "Up next" card | **Included** | Derived from first actionable order in `orders.list`. |
| Dashboard right-column "Recent messages" card | **Included** | Backed by `engagement.messages.threads({ limit: 3 })` + link to `/messages`. |
| Order page horizontal journey stepper | **Included** | Backed by `OrderProgress` + `orders.stages.workspace`. |
| Order page underline tabs (`Overview`, `Your tasks` `/tasks`, `Files` `/files`, `Messages` `/messages`, `Questions & answers` `/questions`, `Activity` `/activity`) | **Included (`R8`)** | 6 always-visible tabs via `RouteTabs`; deep links `/intake`, `/notes`, `/history`, `/invoices`, `/sharing` preserved. |
| Order page 2/3 main + 1/3 right rail with prominent Next-action banner | **Included (`R8`)** | Next-action banner is the top visual element in the 2/3 column. |
| Order page right-rail Project team contact card | **Included (privacy-hardened)** | Shows `ReadyPackets team`, `Message team` CTA, `Open a support ticket`, optional public `supportText`, and order reference — **zero staff personal email/phone**. |
| Global `Messages` page (`/messages`) | **Included (refreshed)** | Already exists on `main` (`CustomerMessagesPage.tsx`). |
| Global `My files` page (`/files`) & `Files` dashboard KPI tile | **Deferred / Excluded** | No cross-order customer file query exists on `main` (`files.list` requires `orderId`); not faked. |
| Modal new-order wizard | **Excluded** | `/orders/new` stays a full page with horizontal stepper for mobile usability, nested `AgreementDialog` safety, and `?addTo=` deep links (§5). |
| Colour-only pending dot on `Your tasks` tab | **Overridden (`R16`)** | Replaced with accessible text/count badge (never colour alone). |
| Demo names, synthetic business strings, or mock turnaround dates from screenshots | **Excluded** | Zero demo strings; only real order data and synthetic test fixtures (`Zeus Greene`, `RPCUS-ZEUGREE-A1B2C3D4`, `example.test`). |

---

## 10. Tests, Clicked-Pass Plan & Documents to Update

### 10.1 Automated Tests
- **`client/src/features/dashboard/dashboard.test.tsx`:**
  - Renders 4 KPI tiles with exact counts from `orders.list` + `engagement.messages.unreadSummary`.
  - Renders order cards with status text, progress bar, `"n of m"` phase label, and `CustomerOrderActionButton`; hides bar when `progressPercent` is `null`.
  - Renders prominent `Up next` card for the first actionable order and `Recent messages` card from `engagement.messages.threads`.
  - Preserves `FirstOrderGuide` for 0-order customers and staff-viewer handoff (`useIsStaffViewer`).
  - Automated `axe` check with zero critical/serious violations.
- **`client/src/features/orders/orders.test.tsx` & `client/src/features/orders/stages/customerWizard.test.tsx`:**
  - Renders horizontal journey stepper + **all 6 underline tabs always visible** (no `"Order details"` collapse button on customer area).
  - Verifies deep links: `/orders/:id`, `/orders/:id/tasks`, `/orders/:id/files`, `/orders/:id/messages`, `/orders/:id/questions`, `/orders/:id/intake`, `/orders/:id/activity`, `/orders/:id/notes`, `/orders/:id/history`, `/orders/:id/invoices`, `/orders/:id/sharing`, and `#order-wizard-anchor`.
  - Verifies Next-action banner states: customer-actionable, `waitingOn: "payment"`, `waitingOn: "team"`, completed (`100%`), canceled, locked, and format 1/2 derived orders.
  - Verifies Project team contact card renders `Message team`, `Open a support ticket`, and escaped plain-text `supportText` (confirming markup in `supportText` is escaped and zero staff personal email/phone fields are requested or rendered).
  - Verifies `Your tasks` pending indicator is accessible text/count (never a colour-only dot) and disabled controls have clear contrast + helper text.
  - Automated `axe` check on customer order workspace (`Overview`, `Your tasks`, `Activity`) with zero critical/serious violations.
- **`client/src/features/orders/pages/NewOrderPage` tests (in `orders.test.tsx`):**
  - Verifies horizontal 3-step stepper, keyboard step navigation, `?addTo=` mode, and `AgreementDialog` flow remain intact.

### 10.2 Manual Clicked-Pass Plan (Before Merging Implementation PR)
1. **Viewports (`320px`, `768px`, `1280px`):** Click through Dashboard (`/`), Order list (`/orders`), New order (`/orders/new`), Order workspace (`/orders/:orderId` across all 6 tabs + `/invoices` + `/sharing`), and Messages (`/messages`) verifying zero horizontal overflow, `>= 44×44 px` touch targets, and `>= 12px` minimum text.
2. **Existing order matrix:** Manually inspect a format-3 active order, a payment-waiting order, a format-1/2 derived order, a completed order, a canceled order, a locked order, and a shared viewer order.
3. **Keyboard-only pass:** Navigate Dashboard → Order card → Journey stepper → Underline tabs (arrow keys + Enter) → Next-action CTA → `Your tasks` → Project team `Message team` CTA without a mouse.
4. **Reduced motion & Dark mode:** Toggle `prefers-reduced-motion: reduce` and Light/Dark themes verifying instant transitions and `>= 4.5:1` contrast (including disabled buttons and pending badges).

### 10.3 Documents to Update When Increment 28 Implements
1. `docs/guides/CUSTOMER_GUIDE.md` and `docs/guides/ORDER_PHASES_HELP.md`: document the redesigned dashboard, 6-section order workspace, and preserved deep links.
2. `docs/application-context/STATUS.md`: mark Increment 28 complete with head SHA and verification summary.
3. `docs/application-context/APPLICATION_CONTEXT.md`: update customer portal workspace & dashboard architecture summary.
4. `docs/session-logs/`: add concise Increment 28 delivery entry (synthetic data only).

---

## 11. Database Migrations

**Zero database migrations.** Increment 28 is purely a client UI/layout redesign built strictly over existing tRPC procedures, database tables, and ownership policies. No schema changes, no new columns, and no backfill scripts are required.
