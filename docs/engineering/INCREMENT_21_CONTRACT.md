# Increment 21 design contract: policies, order flow, workflow restore, file versions, customer navigation

Status: BUILT on `feat/increment-21-policies-order-flow` (code head `1334df96`); merge waits for the lead. The design was approved and the lead sent GO on 19f6705b. The design review found no open High or Medium issue at eec928fd. The lead's rulings LA1–LA4 and the answers to Q2, Q3 and Q5 are folded in below.
Base: `main` at `a853de0f` (increment 20 merged). Branch: `feat/increment-21-policies-order-flow`.
Examples use synthetic data only (customer "Zeus Greene", company "Example Co", customer ID `RPCUS-ZEUGREE-A1B2C3D4`, addresses under `example.test`).

The owner's requests are restated below in our own words. No request text is copied into this repository.

## 0. Owner requests, restated

| # | What the owner wants |
|---|---|
| 1 | Load a set of policy documents (delivered as an archive that we do not have yet) into the site's policy centre. |
| 2 | When a customer accepts the mutual NDA (or any policy), the accepted copy carries that customer's name and the acceptance date automatically. The contracting party is shown as "Ready Packets Consulting LLC". |
| 3 | The Terms of Use say the company may change the terms at any time, without notice. |
| 4, 8 | The customer never sees a button that reads "Finish order". The order starts with a single "Start order" button. The last phase is submitted like every other phase. |
| 5 | An administrator can go back to an earlier version of a workflow. |
| 6 | A phase can complete, and the order's percentage can move on, when the customer submits it. |
| 7 | The button that opens or starts an order is much easier to see on the order list, the dashboard card and the order header. |
| 9 | For each phase, the customer's submission is accepted either automatically or by the team. |
| 10 | Staff can hide a document from the customer or show it, and change that later. When a document is replaced or edited, staff choose whether the customer keeps seeing the earlier version or sees the new one. |
| 11 | Remove a floating messaging launcher. |
| 12 | An administrator chooses which items appear in the customer's navigation menu. |

## 1. Code facts (main `a853de0f`)

Owners supplied these facts from their own areas. Line numbers are approximate (±3).

### 1.1 Workflows and phases (assurance maintainer)

- F1. `shared/workflowStages.ts:33`: `STAGE_COMPLETES_ON = ["manual","payment"]`. `STAGE_PROGRESSIONS = ["next","submit_lock"]`. `STAGE_ADMIN_TASKS` includes `"review_submission"`. Run states are open, submitted, in_review, accepted and reopened. Schema defaults (153-186): `completesOn` "manual", `progression` "next".
- F2. `server/modules/orders/stageModel.ts:76-78` `customerMayNext`: true when progression is "next", `completesOn` is not "payment", and any customer action is enabled. A "manual" phase with an enabled customer action can therefore already be moved on by the customer. The label "When the team moves it on" does not say this.
- F3. `server/modules/orders/stages.ts` `customerStepTx` (456-605):
  - It refuses with `STAGE_NOT_CUSTOMER_ACTIONABLE` (469) and `STAGE_USE_STATUS_ACTION` when a customer status transition exists (471).
  - It checks gates, requirements, questions and acknowledgements (475+).
  - Submit with `review_submission` sets the run to submitted; otherwise it is accepted (`completedHow` "submit", 503-538). Next calls `markAccepted`.
  - It moves the status through `pickTransition`, recalculates progress, and audits `order.stage.advanced` / `order.stage.submitted` (582-598).
  - `review()` (671+) accepts or puts the run in review. Payment completion is in `onInvoicePaidInTx` (1030-1044).
- F4. Progress (`stageRuntime.ts:6-8, 48-57`): runs count once they are `accepted`. Shown progress = max(derived, explicit completion) and is never lowered except by an audited reopen. Formats 1 and 2 are derived, and the customer step is refused for derived models.
- F5. `server/modules/orders/workflows.ts`:
  - Published versions are immutable.
  - `createDraft` (300-375) supports `from: "copy"` with `copyVersionId`. It does not check that the copied version belongs to `input.workflowId`. There is one draft per workflow (`WORKFLOW_DRAFT_EXISTS`).
  - The stored draft `source` enum is frozen (`WORKFLOW_DRAFT_SOURCES = ["standard","copy","blank"]`, schema.ts:179, migration 0007). The draft row has no "restored from" field.
  - `publishDraft` (584-656) requires designer plus step-up, refuses `WORKFLOW_CHANGED_SINCE_DRAFT`, inserts the version, can make it the default, and audits `workflow.changed` (publish). `setDefault` is at 666 and `listVersions` at 715 (router.ts:176).
- F6. Shipped workflows: the only built-in workflows are `DEFAULT_WORKFLOW` (`workflowTypes.ts:279`) and `STANDARD_V3_DEFINITION` (`stageModel.ts:~110-170`). Their action labels include "Return to review", "Mark as completed", "Reopen work", "Confirm payment", "Submit intake", "Approve", "Request changes", "Deliver" and "Close order". The fallback (`workflowTypes.ts:309`) is "Cancel order" / "Move to <state>". No shipped label contains "Finish" or "Start phase". No migration or demo seed adds a workflow (delivery maintainer).

### 1.2 Customer order UI (client maintainer)

- F7. "Finish order" is generated only by `client/src/features/orders/stages/wizardModel.ts`:
  - `finalPhaseAction` (400-407): when `next === null`, the label is "Finish order". Mid-order it is "Continue to the next phase", or "Submit phase N" plus a review hint. It is used at `PhaseWizard.tsx:838-840`.
  - `derivedPhaseActionLabel` (410-414): an admin `actionLabel` wins; otherwise "Continue to the next phase" / "Finish order". It is used at `DerivedOrderWizard.tsx:165-168, 285-294`.
  - Server comments only: `stages.ts:108, 281` and `shared/workflowStages.ts:271`.
- F8. Order header (`OrderDetailView.tsx:111-116, 516-572`): for customers, `PageHeader.actions` renders `AddPacketsLink` and `TransitionControl`. `TransitionControl` renders a secondary button (danger if destructive) for every customer-allowed transition, using the workflow's `actionLabel` verbatim. An admin-written label such as "Finish order" or "Start phase 1" therefore appears at the top of the order. "Start Phase 1" does not exist in code; it is admin content on the owner's installation.
- F9. Before a phase starts there is no separate start button. `PhaseWizard` opens on the current phase. "Open phase N: <label>" is shown when the customer views another phase (`PhaseWizard.tsx:434`, `wizardModel.ts:417-419`).
- F10. The `/orders` list (`OrdersListPage.tsx:49-51`) and the dashboard widget (`RecentOrdersWidget.tsx:44-46`) have no per-order button, only the project name as a text link.
- F11. The admin production tab's "Start Phase I"–"Start Phase IV" (`integrations/production/model.ts:235-238`) are staff automation triggers. They are out of scope.
- F12. Tests that assert "Finish order":
  - `customerWizard.test.tsx:510, 527, 612, 786`
  - `wizard.test.tsx:280` (absent), `345-362`, `383-385`, `517-518`
  - No integration journey clicks it.
  - Docs: `ADMIN_GUIDE.md:629, 637, 648`, `CUSTOMER_GUIDE.md:268`, `ORDER_PHASES_HELP.md:57`.
- F13. Workflow editor:
  - `PhaseForm.tsx:213-216`: the "Phase completes" select offers manual = "When the team moves it on" and payment = "When payment is confirmed".
  - The progression select is at 301-303.
  - The "Review customer submission" task label is at 69.
  - `WorkflowVersionsPage.tsx` and `WorkflowVersionPage.tsx` are read-only, with no restore.

### 1.3 Files (identity maintainer)

- F14. `order_files.visibility` is `customer_visible | staff_only` (files/schema.ts:5,31). The HTTP upload defaults to `customer_visible` (http.ts:21). Customers cannot upload `staff_only` files (index.ts:1231, 1453).
- F15. Changing visibility after upload ALREADY exists:
  - `files.setVisibility` requires capability `files.visibility.change` (router.ts:47; index.ts:921-1004).
  - It checks slot room and audits `file.visibility.changed` with `from_visibility` / `to_visibility`.
  - The client shows it only in the row overflow menu ("Make customer-visible" / "Make staff only", `OrderFilesTab.tsx:334-344`).
- F16. A replacement or edit creates a new row:
  - Fields: `logicalPublicId` + `version`, `previousVersionId`, `supersededAt`.
  - `insertVersion` is at 775-818. Routes: upload with `versionOf` (1450, 1515-1530) and Word editing (`saveEditedVersion` 1446, source `document_edit`).
  - `FILE_VERSION_SCOPE` (1526-1527) forces a new version to keep the same category AND visibility. The client hides the visibility select on replace (`FileUploadPanel.tsx:445, 570-577`).
- F17. Every path through which a customer sees files (customers always get `customer_visible` only, via `enforceVisibility` 417-420 and `readFile` 540-550):
  - a. `files.list` (568-644): `includeDeleted` is already refused to customers (594). `includeVersions` lists superseded customer_visible versions, which is by design today (`CUSTOMER_GUIDE.md:192`, `files.test.ts:612-614`). The reviewer rated this Low, to be fixed in this increment.
  - b. Document status and versions (1387-1410).
  - c. Download ticket and redeem (1669, 1691): `readFile` does NOT refuse superseded rows.
  - d. Playback (1731): superseded rows are refused.
  - e. Word editing GET/POST (http.ts:210, 229).
  - f. Archives (archivesHttp.ts:21, `selectDeliverables` 494-535): current versions only.
  - g. teamFiles (1604).
  - h. Message attachments (`messagesService.ts:145-160` → `assertCanReadFile` 1642): bound to the exact attached version.
  - i. Public API `orderFiles` (1180-1204): current, customer_visible.
  - j. SharePoint/OneDrive links and copies: staff only. Copies do not restart after a visibility change (storage/orderCopies.ts:49, 128).
  - k. No mail attaches order files.

### 1.4 Policies (identity maintainer)

- F18. Storage:
  - `policy_documents` (compliance/schema.ts:75): slug, title, audience, kind, `requiresAcceptance`, `requiresTypedSignature`, current published version.
  - `policy_versions` (100): `bodyText` NFC+LF, format `plain_text | safe_markdown`, `contentHash` = SHA-256 of the normalised body, locked at publish, origin `portal | import`.
  - Body limit: 10–120,000 characters (domain.ts:50-56).
  - Lifecycle is in `policiesService.ts` (1755-2358). Audit events: `policy.document.created/updated`, `policy.version.draft_saved/draft_deleted/published`.
- F19. Account acceptance:
  - `policy_acceptances` (schema.ts:144) holds the version id, `versionContentHash`, `acceptedAt` (UTC), method and context.
  - `signerNameEnc` is AES-GCM with AAD `policy_acceptances.signer_name:<publicId>`.
  - It is written in `acceptPolicyInTx` (policiesService.ts:585, encryption ~697, audit `policy.accepted` 764).
- F20. Per-order acceptance: `order_policy_acceptances` (acceptanceSchema.ts:26) is append-only. It stores the policy version, `textSha256`, `signatureMode` and `typedNameEnc`, with audit `order.acceptance.recorded` (acceptance.ts:506).
- F21. The MNDA is not seeded. It is whichever published policy the admin selects in setting `orders.agreement_gate` (orders/settings.ts:107-135, default off). All policy text is admin content in the database. The only seeded policy is the demo one in `scripts/ops/seed-demo.ts:57, 214-228`.
- F22. "The ReadyPackets group" has 0 matches anywhere in the repository (any case). "Ready Packets Consulting LLC" already exists as `LEGAL_NAME` (`client/src/app/shell/common.tsx:17`) and as the invoice/mail legal-name default.
- F23. No accepted copy is stored. The evidence is the version id plus its hash, and the text is re-read from the immutable version. Customers get metadata only (`myStatus`, router.ts:72). Staff read the version text through `acceptanceLog.versionText` (router.ts:235). Nothing stamps a name or date today.
- F24. Rendering is client-only. `SafePolicyText` parses safe markdown (bold, links, pipe tables) into React elements and never uses innerHTML. Links are limited to http(s), mailto and same-origin paths.
- F25. There is no bulk policy import. A client-side SINGLE-file import already exists: "Import document (.docx, .md, .pdf)" (`PoliciesAdminPage.tsx:199-200`, `PolicyDetailPage.tsx:522`), using `client/src/lib/docconvert` (.docx is converted in a terminable browser Worker, `docxToHtml.ts:31`; `MAX_DOCCONVERT_BYTES` = 10 MB, `types.ts:10`). The server receives text only. The only import is the portable migration between installations (`compliance/portableService.ts:88`). There is no zip, docx or pdf ingestion.
- F26. Terms of Use:
  - The portal `/terms` is the hard-coded `client/src/features/auth/pages/TermsPage.tsx`. It links to the marketing site's terms (LegalLayout.tsx:16-22).
  - Its "Changes and contact" section (69-74) says the date at the top changes when the terms are updated. Item 3 needs this changed.
- F27. Times are stored in UTC. The client formats them in the browser's zone (`client/src/ui/Data.tsx:80-104`). Staff acceptance pages add a UTC line.

### 1.5 Navigation, launcher, settings and audit (client maintainer, observability maintainer)

- F28. The customer navigation is client-only:
  - Items come from `FEATURES` → `ALL_NAV` (`client/src/app/registry.ts:90`) and are filtered by role and feature switch (`common.tsx:30-49`).
  - They are grouped by `customerNavSections` (`common.tsx:97-142`). The phone bar is `PHONE_BAR_HREFS` (`common.tsx:119`).
  - The server and `shared/` do not know the list.
  - Items:
    - Dashboard `/`, My orders `/orders`, Create an order `/orders/new`, Cart `/cart`, Messages `/messages`, Notifications `/notifications` (always hidden from the menu by `HIDDEN_PATHS`)
    - Support `/support`, Help `/help`, Community `/community`
    - Settings `/account`, Billing `/account/billing`, Security `/account/security`, Referrals `/account/referrals`, Privacy and cookies `/account/privacy`
- F29. There is NO floating messaging launcher in `client/src`. The only fixed elements are the phone bottom bar (`CustomerShell.tsx:167`, which includes Messages), the update prompt, toasts and overlays. Messages is in the main menu and the phone bar. The owner later confirmed that the "messaging button" is the **Messages** item of the customer menu (Q1).
- F30. Settings (`server/modules/platform/settingsRegistry.ts`, `settingsStore.ts:99`):
  - Settings are typed with Zod, have a sensitivity, and use optimistic concurrency, with audit in the same transaction.
  - Public read goes through `platform.bootstrap` (router.ts:53). Writes go through `platform.admin.settings.update` with `platform.settings.manage` plus an optional per-setting `writeCapability`.
- F31. Audit and SIEM:
  - New attribute keys need `EXTERNAL_ATTRIBUTE_KEYS` / `EXTERNAL_ENUM_VOCABULARIES` (audit/envelope.ts:394, 420), the typed sets in `siem/projection.ts`, and a `SIEM_EVENT_CATALOGUE` entry (`siem/catalogue.ts:123`).
  - `rfc5424.test.ts:357` enforces the catalogue.
  - Keys that match the PII patterns (such as anything containing `name`, `email`, `note` or `message`) are dropped.

## 2. Requirements

"MUST" items are blocking for GO-to-merge. Server rules are enforced in the service layer inside the transaction, never only in the UI.

### Items 4 and 8: no "Finish order", one "Start order"

- R1. No shipped code, default or seeded workflow produces the text "Finish order" (any case) in the customer UI.
  - `finalPhaseAction` with `next === null` returns `{ label: "Submit phase N", hint: null }`, the same wording as any phase that hands over to the team.
  - `derivedPhaseActionLabel` falls back to "Continue to the next phase" or "Submit phase N", where N is the number of the derived phase.
  - The three server comments are reworded.
- R2. Customer order header: for customers only, the header shows the status badge, `AddPacketsLink` (unchanged) and the single primary order button from R6. `TransitionControl` is no longer rendered in the customer header. The staff console header is unchanged.
- R3. Customer-allowed status transitions move into the order body:
  - When the current phase is format 3 or derived, the phase wizard's submit step renders them as that step's actions, with the same note and agreement dialog flow `TransitionControl` uses today. The destructive (cancel) transition is excluded.
  - When there is no current phase (for example a delivered order that the customer closes), they appear in a "Your next step" card at the top of the order body, below the header.
  - A customer cancel transition is offered as a secondary "Cancel order" button at the bottom of the order overview, with today's confirmation text.
  - The server is unchanged: `orders.transition` and `STAGE_USE_STATUS_ACTION` keep their rules.
- R4. Admin-written transition labels (lead ruling LA1 and Q2). The stored workflow text and the server are never changed. The rule below is display only and applies to pinned versions too.
  - R4a. Forward transition: a customer-allowed, non-cancel transition (`!isCancelState(target)`) from the current status whose target status either:
    - belongs to a LATER phase than the current one (format 3: a later stage's `statusKeys`; formats 1 and 2: a later derived phase); or
    - is a terminal, non-cancel state (for example completed).

    A target in the same phase, an earlier phase, or a status in no phase is not forward.

    The server computes this for every format with `stageModelOf(bound.definition)` and `stageIndexOfStatus` (the same model the stepper uses; formats 1 and 2 are derived). Each `order.transitions` entry gains:
    - `forward: boolean`;
    - `forwardWording: "complete" | "submit" | "continue" | null`: "complete" when the target is a terminal non-cancel state, "submit" when the target phase has no customer work (`stageHasCustomerWork`), "continue" otherwise, and null when the transition is not forward.

    The client never recomputes it (owner: assurance maintainer).
  - R4b. On the customer's phase submit step (R3), when the set of non-cancel customer transitions from the current status has EXACTLY ONE member and it is forward, its button shows system wording instead of the admin label:
    - S2 "Submit phase N" plus the hint S2a under it (linked with `aria-describedby`) when the target is terminal (`complete`, lead ruling);
    - S2 "Submit phase N" when the target phase has no customer work (`submit`);
    - S3 "Continue to the next phase" when the target phase has customer work.

    The request sent is the same `orders.transition` with the same target.
  - R4c. Admin labels are shown as typed in three cases: when the customer chooses between two or more non-cancel actions (for example "Approve" / "Request changes"); when the single action is not forward; and in the "Your next step" card (no current phase).
  - R4d. Shipped flows affected, display only: `DEFAULT_WORKFLOW` "Mark as completed" (delivered → completed) and `STANDARD_V3_DEFINITION` "Close order" (delivered → completed) show "Submit phase N" when they are the only customer action on a phase's submit step. Nothing else changes in shipped flows. "Approve" / "Request changes" stay, because they are a choice.
  - R4e. A non-blocking warning (S7a) appears in the transition editor, and at publish, when a customer-allowed transition's action label matches `/finish order|start phase/i`. Publishing is not blocked.
  - The transition editor's action-label field gains the hint S7.
  - ADMIN_GUIDE explains R4b–R4e.
- R5. Docs and tests in F12 are updated. A new client test asserts that no rendered customer order surface contains /finish order/i for formats 1, 2 and 3 with the shipped definitions. A pinned version whose single forward label is "Finish order" or "Start Phase 1" renders the system wording in formats 1, 2 and 3. Labels stay as typed for a two-action choice and in the "Your next step" card. A single forward action into a terminal state shows "Submit phase N" with S2a "This completes your order." linked by `aria-describedby`, and never "Finish order".

### Item 7: clear order button

- R6. Every customer order gets one primary button, with the project name as visually hidden text. Its label comes from a server-derived `customerOrderAction` on the order list item and on the order detail:

  | Value | When | Label |
  |---|---|---|
  | `start` | The order's owner can act (`attention === "customer_response"` or an open customer-actionable phase) and the order has not been started (R7) | "Start order" |
  | `continue` | Started, and the order's owner can act | "Continue order" |
  | `open` | Not terminal, waiting on the team or read-only | "Open order" |
  | `view` | Completed or canceled (terminal state) | "View order" |

  Non-owner order members and staff always get `open` (or `view` when terminal).

  - As built: on a format-3 phase, "the owner can act" means Submit, Next or a status choice from `customerPhaseStep` (`orders.attention` is not used); formats 1 and 2 keep `orders.attention`.

- R7. "Started":
  - A new nullable column `orders.customer_started_at` is set by a new mutation `orders.start({ orderId })`. Only the order's owner may call it (FORBIDDEN: `OWNER_ONLY` from the order policy for non-owner members, `ORDER_OWNER_ONLY` from the service for staff and admins; outsiders get NOT_FOUND). The call is idempotent: a second call is a no-op without an audit event, and it never bumps the order version or changes the status.
  - It audits `order.customer_started` (attribute `workflow_format`, a number 1|2|3).
  - For older orders, the read also counts the order as started when the customer submitted a phase or moved one on with Next (`order_stage_progress.submitted_by_user_id` set, or `completed_how = "next"`), or made a status change on the order (`order_status_history.actor_role = "customer"` with a `from_status`; the creation row does not count). Phases completed by payment or by the team never count. There is no backfill migration. Build note: the status-history check replaces the earlier "customer uploaded a file" check so the orders module does not read the files schema; a customer who only uploaded files sees "Start order" once, and pressing it is harmless (idempotent, no status change).
  - Pressing "Start order" calls `orders.start` and then opens the wizard on the current phase. "Continue order" and "Open order" only navigate. In the header they scroll to and focus the wizard.
- R8. Placement:
  - On the `/orders` list, a new action column with the button (size `sm`), keeping the project-name link.
  - On the dashboard widget, the button on each order row (size `sm`).
  - In the order header (R2), default size.
  - Primary variant everywhere, minimum touch target 44×44 px on phones, visible focus ring.

### Items 6 and 9: phase completion and acceptance

- R9. `STAGE_COMPLETES_ON` becomes `["manual","payment","customer"]`. "customer" is offered only for format 3 phases. It reaches orders only through a newly published version; pinned orders keep their version. Formats 1 and 2 (derived) are out of scope (L3).
- R10. Semantics of `completesOn: "customer"`:
  - The customer's step is always a submit (kind `submit`), whatever the `progression`.
  - It is allowed when the phase is open and the gates, requirements, questions and acknowledgements pass, even if no customer action is enabled. The existing checks in `customerStepTx` stay.
  - `progression` keeps its meaning for locking: `submit_lock` locks the customer's material on submit, and `next` leaves it editable until acceptance.
- R11. Acceptance setting: a per-phase choice for every phase the customer submits (`completesOn: "customer"` or `progression: "submit_lock"`). It is stored as the existing `review_submission` admin task, so no new field is added and old versions keep their meaning:
  - "The team reviews and accepts" (as built: "A team member accepts it") = `review_submission` present. This is the default when an admin picks "When the customer submits". The run goes to submitted, the next phase stays closed (`nextOpensImmediately` false), and progress moves only when the team accepts in `review()`.
  - "Accept the customer's submission automatically" (as built: "Accepted automatically when submitted") = `review_submission` absent. The run is accepted in the same transaction, the next phase opens, `pickTransition` moves the status as today, and `recalcInTx` moves the percentage, including any `stageActions.completion` percent.
- R12. Server enforcement:
  - A `payment` phase can never be completed by a customer step (today's check stays). A `manual` phase keeps F2 exactly, for compatibility.
  - A customer step on any phase other than the order's current open phase is refused (`STAGE_NOT_CURRENT`, existing or new code).
  - A customer can never accept a run that is waiting for team review. `review()` stays staff-only.
  - Workflow validation refuses `completesOn: "customer"` on a phase with no customer-visible step (`STAGE_CUSTOMER_COMPLETION_UNREACHABLE`) and on format 1 or 2 definitions.
  - Workflow transfer import accepts the new value. An installation on an older release refuses the file through its existing schema check (L4).
- R12a. Customer exit guard (review M1). One server predicate, `customerExitBlocked(tx, order, bound, statusKey)`, replaces `submitLockPending` (orderService.ts:2065). It returns true for a customer non-cancel status change out of the current format 3 phase when either:
  - the phase needs a customer submit (`progression: "submit_lock"` or `completesOn: "customer"`) and the run is not submitted, in_review or accepted; or
  - the phase needs a customer submit, has `review_submission`, and the run is not accepted (build note: limited to phases the customer submits; a `next` phase never reaches `submitted`, so `review_submission` there does not hold the exit). This case refuses only changes whose target is in a DIFFERENT phase.

  Code review Lows at db450e3d (lead: fix all three in this increment):
  - L-B: a TERMINAL target is never "inside the phase": while the team reviews, a terminal status in the same stage is refused with `STAGE_REVIEW_PENDING` (guard, not a validation rule, so pinned versions are covered). Test: T4 (review L-B).
  - L-C: `restoreVersion` refuses a stored version the draft shape cannot hold with `WORKFLOW_DRAFT_INVALID` "This version cannot be opened as a draft." (no draft is created). Test: T5 (review L-C).
  - L-A: draft validation WARNING `STAGE_ACCEPTANCE_UNUSED` (path `stages.N.adminTasks`) "Team acceptance only applies to phases the customer submits, so it has no effect on this phase." when `review_submission` sits on a phase that is neither `submit_lock` nor `completesOn: "customer"`. Publish is not blocked. R14 (client maintainer) shows "Acceptance" only for submit phases.

  Build note: the implementation is `customerExitBlocked(db, orderId, versionId, bound, fromStatus, toStatus)` over the pure `customerExitBlockReason` in stageModel.ts; the transition list filters per transition.

  It is used at:
  - `orders.transition` (orderService.ts:1389): refuse with `STAGE_SUBMIT_REQUIRED` "Submit this phase first." or `STAGE_REVIEW_PENDING` "Our team is reviewing this phase.";
  - the transition list (922): only cancel is offered;
  - the R3 submit-step rendering.

  Moves between statuses inside the same phase are not exits; `customerStepTx`'s own move at stages.ts:566 stays allowed. This also tightens existing `review_submission` phases on pinned versions: a customer can no longer leave them before the team accepts. That is a deliberate security fix.
  - As built: a phase the customer submits (Submit and lock, or completes on customer submit, whatever its progression) offers Submit until it is submitted; Next is refused (`STAGE_PROGRESSION`). One shared predicate (`customerPhaseStep` in `server/modules/orders/stageModel.ts`) decides Submit, Next, `waitingOn`, the customer's offered status choices, the status-change guard and the order button. While the team reviews, `waitingOn` is `team`. Once the phase is accepted, `waitingOn` is `status_action` (the "Your decision is needed" card with buttons) when the customer has a non-cancel choice, else `team`.
- R12b. Code changes named (review L1), all in format 3:
  - stages.ts:472 `STAGE_PROGRESSION`: a `completesOn: "customer"` phase takes kind `submit` whatever its progression, and refuses `next`.
  - stages.ts:554-562: the phase lock is written only when `progression === "submit_lock"`. A `next` + `customer` phase stays editable until accepted, and acceptance then closes it as accepted runs do today.
  - stages.ts:274 `nextOpensImmediately`: false when `review_submission` is present and the phase is `submit_lock` or `customer`.
  - stageModel.ts:76 `customerMayNext`: unchanged for `manual`.
- R12c. Automatic acceptance must not stall (review L2). Workflow validation refuses a non-final `completesOn: "customer"` phase without `review_submission` unless a customer-allowed transition exists from the phase's last status to the next phase's statuses (`STAGE_AUTO_ACCEPT_NO_TRANSITION` "Automatic acceptance needs a status change the customer may make into the next phase."). On the final phase, the status waits for staff, as today ("otherwise the status waits for staff", stages.ts:565). Build note: the check runs from the phase's LAST status (the shared `stageAutoAcceptIssues` in shared/workflowStages.ts, used by both the published schema and the draft validation). As built: after an automatic accept the order moves by itself only when the customer has exactly one non-cancel choice that leaves the phase and it leads into the next phase (moves between the phase's own statuses do not count). With one terminal choice, or two or more choices, the phase stays accepted and the customer picks. With none, the status waits for staff. The final phase never moves by itself and progress stays at most 99 % until the status is terminal. `STAGE_AUTO_ACCEPT_NO_TRANSITION` is unchanged; no new publish rule.
  - After a team accept: one forward customer choice → a system move (status history actor `system`, reason `STAGE_REVIEW_ACCEPTED_CUSTOMER_STEP`; `order.stage.reviewed` names the staff member, `moved_by` `system`); two or more customer choices, or one terminal → the customer decides (`customer_decides` true); no customer choice → the first staff transition into the next phase (`STAGE_REVIEW_ACCEPTED`), else the status waits for staff. The server comments that named "Finish order" (stages.ts:108, 281) are reworded.
- R12d. As built (assurance maintainer, after the click-through pass):
  - An accept always stands. If a gate or requirement refuses the automatic move after a submit or team accept, the status stays, the audit records `moved_by` `none` with `move_refused` (the code), and the customer is offered the forward choice (`waitingOn` `status_action`). Only `ORDER_ACCEPTANCE_REQUIRED`, `AGREEMENT_REQUIRED`, `ORDER_GATES_UNAVAILABLE` and `REQUIREMENTS_UNMET` are absorbed; any other error fails the whole submit or review, which can be retried.
  - Request changes on a phase without a lock reopens it for the customer in one action; they see the note, change it and submit again. Request changes never unlocks a locked phase: an administrator reopens it (step-up and a reason). Until then the order is in the staff review queue marked "Administrator reopen needed", and the customer is told the team will reopen it. Phases set up with Submit and lock before this increment behave on Request changes exactly as before.
  - Attention is "Waiting on customer" when the customer has to act after an accept or a request for changes.
  - Editor (client): with "When the customer submits", the progression control reads "After the customer submits" with "Don't lock the phase" / "Lock the phase" and the hint "Either way the customer can't change the phase after submitting. Without a lock, your team's Request changes reopens it for the customer; with a lock, only an administrator can reopen it."
- R13. Audit:
  - `order.stage.submitted` and `order.stage.advanced` gain `completes_on` (enum manual|payment|customer) and `acceptance` (enum automatic|team).
  - The team's acceptance stays on the existing `review()` event.
  - Observability maintainer adds the keys and vocabularies (F31).
- R14. Editor:
  - The "Phase completes" select gains "When the customer submits".
  - When it is chosen, or progression is "submit_lock", the radio group "Acceptance" appears. It replaces the "Review customer submission" checkbox for that phase so there are never two controls for one setting.
  - The "manual" option text gets an honest hint (S12).

### Item 5: restore a workflow version

- R15. A new mutation `orders.workflows.restoreVersion({ workflowId, versionId })`:
  - It requires designer (the same as `createDraft`).
  - It refuses when the version does not belong to the workflow (`WORKFLOW_VERSION_NOT_FOUND`, no existence leak), when the version is already current (`WORKFLOW_VERSION_IS_CURRENT`), and when a draft exists (`WORKFLOW_DRAFT_EXISTS` with `draftId`, as today).
  - It creates a draft with `source: "copy"` and the old version's definition and layout, and prefills the change note with "Restored from version N".
  - A new nullable column `order_workflow_drafts.restored_from_version_id` records the source.
  - Audit `workflow.draft.changed` with attributes `source: "copy"`, `existing_workflow: true` and `restored_from_version_number` (there is no separate `restore` action).
- R16. Publishing goes through the existing `publishDraft`, which re-runs the FULL current validation on every draft, including restored ones (review L7). An old version that fails today's rules is shown with its errors in the editor and cannot be published until it is fixed.
  It keeps with step-up, `WORKFLOW_CHANGED_SINCE_DRAFT` and the make-default choice. Its `workflow.changed` event gains `restored_from_version_number` when set. No version is ever edited or deleted. Orders stay pinned to the version they started on. Restore does NOT move orders.
- R17. `createDraft` with `workflowId` and `from: "copy"` also refuses a version from another workflow. This closes the hole in F5. Copying into a NEW workflow (no `workflowId`) is still allowed.
- R18. UI:
  - "Restore this version" appears on each non-current row of `WorkflowVersionsPage` and on `WorkflowVersionPage`, with a confirmation (S15).
  - On success the UI opens the draft in the editor.
  - On `WORKFLOW_DRAFT_EXISTS` it offers "Open the draft".

### Item 10: document visibility and customer version

- R19. Visibility per file stays as built (F15).
  - The default at upload is unchanged: `customer_visible` (the lead's lean). Changing it would hide files customers expect.
  - The files tab shows the state on each row as a badge ("Visible to customer" / "Staff only"), with a direct row button ("Hide from customer" / "Show to customer") instead of only the overflow menu. The confirmation stays.
  - `files.setVisibility` (`files.visibility.change`) stays the hide/show control.
- R20. Customer version pointer:
  - A new table `order_file_customer_versions` stores one row per logical file: `logicalPublicId` (PK) → chosen file row id, `setByUserId`, `setAt`, `version` (optimistic).
  - With no row, the customer version is exactly the head row (`supersededAt IS NULL`), and only when it is `customer_visible`, not deleted and not purged. Otherwise the customer sees no version, never an older row.
  - "Customer" means any caller without `files.read_all`, and every team-scoped read (`selectDeliverables` staff = `files.read_all && !scope.team`, index.ts:510).
  - A row is written only when staff choose a version (R22).
  - The pointer is valid only if it refers to a `customer_visible`, non-deleted, non-purged row of the same logical file and the same order. Otherwise the customer sees no version of that file; the server never falls back to another row.
- R21. One shared server predicate, `customerVersionFilter` (files module). For customers it allows only the customer version of each logical file and refuses every other row with `NOT_FOUND` / `FILE_NOT_FOUND`, the same response as a missing file. It applies to every read path in F17, each with its own test:
  - a. `files.list` with or without `includeVersions`;
  - b. document status and versions;
  - c. download ticket issue and redeem;
  - d. playback;
  - e. Word editing;
  - f. archives and zip;
  - g. teamFiles;
  - h. `assertCanReadFile`, including message attachments: an attachment bound to a non-chosen version is refused, with no uploader exception (lead ruling);
  - i. the public API `orderFiles`;
  - j. notifications, activity and timeline entries, mail that links to a file, and counts shown to customers (file count, phase usage);
  - k. any SharePoint/OneDrive link that a customer can reach (none today; the test asserts there is none).

  Paths that today mean "current = not superseded" switch to "the customer version" for customers: playback (738), archives `selectDeliverables` (464, 519-526), the public API (1188-1189), teamFiles and deliverables. Otherwise a pinned original would vanish instead of being shown. A derivative is visible to a customer only when its source row is the customer version and the derivative itself is `customer_visible`, not deleted and not purged. `insertVersion` supersedes the derivative with its source (801), so playback of a pinned original allows that superseded derivative.

  While staff pin an older version, customer Word editing, reply-branching and "Upload new version" of that file are hidden in the UI. The server refuses both edit and `versionOf` against the pinned row the customer sees with one neutral `CONFLICT` `FILE_EDIT_UNAVAILABLE` "This file can't be changed right now. Please contact our team.", checked before the superseded conflict (837, 1522). This answer does not reveal that a newer version exists. `versionOf` against the hidden head while a pin exists is `FILE_NOT_FOUND`, because the customer cannot see the head. A customer's own new version can therefore only happen when no pin exists, and it becomes the new head.

  Staff paths are unchanged and see all versions. `CUSTOMER_GUIDE.md:192` and the `files.test.ts:612-614` expectation change with it.
- R22. Choosing the version on replace or edit:
  - `FILE_VERSION_SCOPE` keeps the category and phase rule and drops only the visibility condition.
  - "Upload new version" and Word "Save as new version" ask "Which version should the customer see?" (S17). The default is the updated version, which matches what customers see today (lead ruling; an assumption for the owner, A1).
  - Updated: the new row is `customer_visible`, and the pointer is cleared or set to the new row.
  - Original: the new row is `staff_only`, and the pointer is set to the version the customer saw until now.
  - Staff-only files offer no choice.
  - Slot and task files (uploads that fill a requirement slot, which must be `customer_visible`, index.ts:1249, 1557) offer no choice in this increment. They always show the updated version, so phase counting (457-470, 585) is unchanged. A test covers this (L12).
  - The upload and edit APIs take `customerVersion: "updated" | "original"`. The value is ignored for customer callers.
  - For staff, `files.list` items gain `isCustomerVersion` (boolean) and `customerVersionLock` (the pointer row's `version`, or null when there is no pin), so the client can mark the customer's version and send `expectedVersion`.
  - "Show this version" and `customerVersion: "original"` need `files.visibility.change` AND `assertCanWriteOrder`.
  - Later, the staff overflow action "Show this version to the customer" on any `customer_visible` row of the logical file moves the pointer. It runs in one transaction with a row lock on the pointer row (`expectedVersion`).
- R22a. As built after the click-through pass (file-version defects A and B, review H-F1, H-C2, L-F4, L-F5; wording in `server/modules/files/API.md`, "Upload / edit (staff)" and `setCustomerVersion`):
  - A staff upload never takes away the version a customer currently sees. Only an explicit hide, remove, purge or "Show this version" changes it.
  - `updated` requires the new row to be `customer_visible`; otherwise `FILE_CUSTOMER_VERSION_INCONSISTENT` ("To show the new version to the customer, upload it as customer visible.").
  - With no choice, a `customer_visible` upload acts like `updated`; a `staff_only` upload keeps what customers see (the pointer is left alone, or the shown head is pinned in the same transaction). That needs `files.visibility.change` unless the replaced file is already staff only.
  - A document edit keeps the visibility of the version it was edited from unless `updated` is chosen; a hide that lands while an edit is saved keeps the new version hidden.
  - Task and slot files: "Keep original" is refused ("Task files always show customers the latest version."). A staff-only replacement is refused while the customer can see the current version ("Task files always show customers the latest version. Upload it as customer visible, or hide the current version first.").
  - "Show this version" on a `staff_only` row needs `makeVisible: true`, sent only after the confirm "Show version N to the customer?" ("Make version N visible to the customer and show it to them? The customer will be able to see and download this version."). The row becomes `customer_visible` and is shown in one transaction (`file.visibility.changed`, then `file.customer_version.changed`). Without the flag: `FILE_CUSTOMER_VERSION_HIDDEN` ("Make this version visible to customers before showing it to them.").
  - Client: "Upload new version" and Word "Save as new version" show the version choice only on a `customer_visible` file; on a `staff_only` file they offer no choice and send none.
- R23. Audit:
  - A new event `file.customer_version.changed` (resource = logical file). SIEM forwards only `from_version` and `to_version` (numbers); the stored event also names the order and file by public id.
  - `file.visibility.changed` stays for hide/show.
  - SharePoint copies are not touched (F17j, L6).

### Items 1, 2 and 3: policy centre

- R24. Bulk add (mechanism only; the content waits for the owner's files):
  - "Add policies from files" on the policy centre accepts up to 50 `.docx` / `.md` / `.pdf` / `.txt` files in one selection. Each file is converted in the browser by the existing `docconvert` worker (F25), and only the sanitised text is sent to the server. At most 50 files (a 51st is refused). Raw file size: `.txt` and `.md` at most 180,000 bytes, `.docx` and `.pdf` at most 10 MiB (the converter's limit). Converted text: at most 180,000 UTF-8 bytes per file (today's body limit) and 3 MiB in total. Both procedures use the existing expanded JSON path (4 MiB + 256 KiB, single call, session + CSRF); there is no new limit.
  - Each file becomes a NEW policy document with a draft version, never published automatically. The title is the first `# ` heading, otherwise the file name. The slug comes from the title, follows the existing slug rules (at most 64 characters, unique, `cmp_pol_docs_slug_uq`), and gets a numeric suffix on collision. Audience is "customer" and acceptance is not required, both editable afterwards.
  - Bodies pass `normalizePolicyBody` (NFC, LF, trim) after a leading BOM is removed, plus the existing body schema (domain.ts:50-56). Titles and slugs refuse C0/C1 controls and bidi or invisible format characters (U+061C, U+200E/F, U+202A-202E, U+2066-2069, U+FEFF).
  - `bulkCreate` recomputes everything on the server. From the preview it trusts only the admin's per-file choices, keyed by file index plus content SHA-256. A changed file gives `CONFLICT` and asks for a new preview.
  - The server validates and previews first (`policies.admin.bulkPreview`), then commits with `policies.admin.bulkCreate`. The commit is all-or-nothing in one transaction and needs the existing policy-manage capability. Step-up applies only if creating a document requires it today.
  - Audit: `policy.document.created` per document plus `policy.bulk_created` (safe count `documents`).
  - A file whose slug matches an existing document is reported in the preview and skipped unless the admin chooses "Add as a new draft version" for it, so a re-run is idempotent.
  - No zip, docx or pdf parsing on the server (Q3, L7). The browser converter's existing limits apply.
- R25. Stamping (lead ruling LA2). A new per-document flag `policy_documents.stamp_accepted_copy` (boolean, default false).
  - A copy is written when the flag is on OR when the document is the policy selected in `orders.agreement_gate` at acceptance time. The owner never has to find a switch for the MNDA. Identity maintainer may instead choose "default-on when selected, plus a one-time set for the current selection"; they state the choice in their commit and test it.
  - The agreement-gate card shows "Stamped copies are on for this agreement." (S28).
  - The flag's hint (S29) says plainly which acceptances get copies (LA4).
  - Placeholders are NOT used. The stamp is never spliced into the policy text.
- R26. Accepted copy, written at EVERY portal insert into `policy_acceptances`, in the SAME transaction as the acceptance row:
  - `acceptPolicyInTx` (insert at policiesService.ts:703);
  - `acceptOnboardingInTx` (insert at 1321, the welcome wizard, which can also accept the MNDA, 1282).

  The portable import (portableService.ts:698) is excluded. Both inserts are no-op upserts on (user, version, origin), so a copy is written only when a NEW acceptance row is created. A replay never makes a copy (see R27 for signing events and sequence numbers). If the copy cannot be written, the acceptance fails. The MNDA gate records account-level acceptances (identity maintainer), so `order_policy_acceptances` is out of scope (L11).

  The copy is canonical JSON with these fields:
  - `bodyText`, `contentFormat`, `title`, `versionLabel`;
  - `legalEntity`: a snapshot of `compliance.invoices.issuer_name` ("Company legal name", compliance/settings.ts:16), default "Ready Packets Consulting LLC";
  - `signerName`: the cleaned typed name from this acceptance when it was typed, otherwise a snapshot of the account display name read inside the transaction. It is never re-read from the live profile;
  - `acceptedAtUtc` (ISO), `displayTimeZone`, `displayedAt` (local date and time with zone abbreviation and UTC offset), `method`.
- R27. Storage: a new append-only table `policy_accepted_copies`:
  - `id`, `publicId`, `acceptanceId` (FK), `sequence` (1, 2, ...), `method`, `policyVersionId`, unique (`acceptanceId`, `sequence`) (migration `0019`);
  - `sourceContentHash`, which must equal the version's `contentHash` or the insert is refused;
  - `stampFormat` (1);
  - `copyEnc` (AES-GCM, AAD `policy_accepted_copies.copy:<publicId>`);
  - `copyMac` = `crypto.pseudonym(canonicalJson, "compliance.policy_accepted_copy")` (HMAC, core/types.ts:210) instead of a plain hash, so a database reader cannot confirm a guessed name;
  - `createdAt`.

  Signing events (lead ruling 4:05): A stamped copy is written in the same transaction as each signing event on a stamped policy (the flag is on, or the document is the enabled agreement-gate policy at that moment). A signing event is a new portal acceptance, or a typed-signature upgrade of an existing portal acceptance. Each copy gets the next sequence (1, 2, ...) under the acceptance row lock. A copy is never rewritten; earlier copies stay as history. If no copy existed before the upgrade, the upgrade writes copy 1. If writing the copy fails, the acceptance or upgrade fails. Replays, imports and per-order acknowledgements get no copy. A customer purge erases the text of every copy of the acceptance and keeps the evidence columns (sequence, method, source hash, MAC, times).

  The table is append-only except for purge erasure. A customer purge keeps `policy_acceptances` as evidence (trashParticipant.ts:14-16). For the copy, the purge sets `copyEnc` to NULL and keeps `copyMac`, `publicId`, `acceptanceId` and `sourceContentHash` as evidence. That is the only allowed change; there is no other update or delete path. After erasure the read shows the evidence only. Portable export does NOT include copies (they hold personal data), and the portable docs list this as a limitation. Nothing is backfilled. Imported acceptances get no copy.
- R28. Reading:
  - Customers use `policies.myAcceptedCopy({ acceptancePublicId })`. The customer's "Your accepted copy" always shows the latest copy of their own acceptance. The customer cannot choose a copy and cannot see another customer's acceptance (`NOT_FOUND`).
  - Staff use `acceptanceLog.acceptedCopy` with `policies.acceptances.read`. They see the latest copy plus a history list (sequence, method, created time, erased) and can open an earlier copy by its copy public id; a copy id from another acceptance gives `NOT_FOUND`.
  - A copy that fails its integrity check is never shown (`CONFLICT` `ACCEPTED_COPY_INTEGRITY`). A security audit event `policy.accepted_copy.integrity_failed` is recorded first, with the reason code `ACCEPTED_COPY_MAC_MISMATCH` or `ACCEPTED_COPY_DECRYPT_FAILED`, and then a `compliance` ops alert (migration `0018`).
  - Both return the decrypted copy plus a SHA-256 computed at read time from the decrypted canonical JSON (shown as "Copy fingerprint"), are sent with `Cache-Control: no-store`, and are audited as `policy.accepted_copy.viewed` (`viewer_role`: customer|staff). The copy never goes into logs.
  - The client renders `bodyText` with `SafePolicyText` and the signature block (S21) at the end, as plain React text on separate labelled lines. Before acceptance, the same place shows S21a. "Print or save as PDF" calls `window.print()` with a print stylesheet; there is no server PDF. The block is which escapes it automatically. A name such as `**x**` or `[a](javascript:alert(1))` renders literally.
  - Acceptances from before increment 21 show the existing evidence only (S23).
- R29. A new admin setting "Business time zone", `platform.business_time_zone`, registered by observability maintainer (platform). Identity maintainer reads it when writing a copy.
  - The value is an IANA name validated with `Intl`, default `UTC`.
  - Changing it needs step-up and is audited by the settings store.
  - The zone is snapshotted into each copy, so a later change never alters old copies.
  - The stamp shows the local date and time with its offset, plus UTC.
- R30. Entity name: no shipped code contains "The ReadyPackets group" (F22), and a test fails if it is ever added. The guard is scoped to shipped code and docs, not database content. The stamp's provider line comes from `compliance.invoices.issuer_name` (S22). The owner's MNDA text itself is admin content and must use "Ready Packets Consulting LLC" when it is loaded (L1).
- R31. Terms of Use:
  - There is one source of truth: the published Policy Centre document with slug `terms-of-use`, rendered at `/terms` through a new public (unauthenticated) procedure `policies.publicTerms`. It returns `title`, `versionLabel`, `effectiveAt`, `bodyText` and `contentFormat` only for slug `terms-of-use`, only when that document is active and has audience all or customer. It serves the version effective now (`effectiveAt` ≤ now, the same rule as `loadActiveEffectivePublishedPolicies`, policiesService.ts:348), so a future-dated publish never shows early. The body shape is the same as `listPublished`. It returns null otherwise, and it never returns other documents. The text is rendered with `SafePolicyText`.
  - `adminPublishVersion` (policiesService.ts:2289) already requires a fresh step-up (`policies.manage` is a step-up capability); Q5 is satisfied and proven by `publishStepUp.test.ts`.
  - When no such document is published, `/terms` shows a safe built-in fallback: today's page with the "Changes and contact" sentence replaced by S24.
  - SEO metadata (title, description, canonical) stays.
  - The owner's text must keep a change clause equivalent to S24. This is a wording change, not legal advice (Q4).

### Item 11: messaging launcher

- R32. No change in this increment until Q1 is answered (lead decision). Messages stays reachable from the main menu and the phone bar.
- As built (after Q1 was answered): `DEFAULT_CUSTOMER_NAV_HIDDEN = ["messages"]` in `shared/customerNav.ts` is the default of `platform.presentation.customer_nav_hidden`, so **Messages** is hidden from the customer menu and the phone bar until an administrator shows it again (R33–R35). Upgrade: no saved value → Messages hidden; a saved empty list → everything stays shown; a saved list → kept as saved. Hiding is cosmetic: `/messages` still opens by link and the dashboard card **Messages & support** (`CustomerEngagementWidget`, **Open messages**) stays.

### Item 12: customer navigation visibility

- R33. A new `shared/customerNav.ts` holds the canonical keys:
  - `dashboard`, `orders`, `new_order`, `cart`, `messages`, `support`, `help`, `community`
  - `account_settings`, `billing`, `security`, `referrals`, `privacy`

  Each client `NavItem` with `area: "customer"` carries its key, and a test fails if a customer item has no key or a key has no item. `/notifications` stays hidden as today.
- R34. A new setting `platform.presentation.customer_nav_hidden`, owned by observability maintainer:
  - Its value is an array of keys (Zod enum, unique), default `[]`, sensitivity public, exposed through `platform.bootstrap`, and written with `platform.settings.manage`.
  - The schema refuses the locked keys `orders`, `security` and `account_settings` (`NAV_ITEM_LOCKED`).
  - Sign-out (avatar menu) and policy prompts awaiting acceptance (blocking dialog and banner) are not menu items and are never affected.
  - The settings store audits the change.
  - `platform.admin.presentation.get` returns it with its `version`, so the "Customer menu" card sits on the presentation page.
- R35. Hiding is presentation only, not access control. No route is disabled. A hidden item disappears from the sidebar, the account menu and the phone bar, and the phone bar fills from the remaining items. Deep links, notifications and in-page links still work. Features that must be off for real use the existing feature switches (`enabledBy`).

  | Key | Lockable | Route disabled when hidden |
  |---|---|---|
  | dashboard | no | no (`/` is still the landing page) |
  | orders | locked | n/a |
  | new_order | no | no |
  | cart | no | no |
  | messages | no | no |
  | support | no | no |
  | help | no | no |
  | community | no | no (use the `community` feature switch) |
  | account_settings | locked (holds the Policies tab) | n/a |
  | billing | no | no |
  | security | locked | n/a |
  | referrals | no | no (use its feature switch) |
  | privacy | no | no |

- R36. Admin UI: "Customer menu" in the presentation settings. It shows one switch per item, with the locked items shown switched on and disabled with the hint S27, and a preview of the menu.

## 3. Exact UI strings

| Id | Where | String |
|---|---|---|
| S1 | Order button (R6) | "Start order" / "Continue order" / "Open order" / "View order", plus hidden text " – <project name>" |
| S2 | Last phase submit (R1) | "Submit phase N" |
| S2a | Hint under S2 when the target completes the order (R4b) | "This completes your order." (announced via `aria-describedby`) |
| S3 | Mid phase, next opens now | "Continue to the next phase" (unchanged) |
| S4 | Mid phase, team review | "Submit phase N" + "Phase N+1 opens after our team has reviewed this phase." (unchanged) |
| S5 | Body card (R3) | Heading "Your next step" |
| S6 | Customer cancel (R3) | "Cancel order" (dialog unchanged) |
| S7 | Transition label hint (R4) | "Customers see this label when they choose between actions. When this is the only way forward from a phase, customers see “Submit phase N” or “Continue to the next phase” instead." |
| S7a | Label warning (R4e) | "Customers never see “Finish order” or “Start phase” as a single forward step; choose a label such as “Approve” for choices." |
| S8 | Phase completes | "When the team moves it on" / "When payment is confirmed" / "When the customer submits" |
| S9 | Acceptance radio label | "Acceptance" |
| S10 | Acceptance options | "Accept the customer's submission automatically" / "The team reviews and accepts" (as built: "Accepted automatically when submitted" / "A team member accepts it") |
| S11 | Acceptance hint | "The order's progress moves on when the submission is accepted." |
| S12 | Manual hint | "If customer actions are on and the phase uses Next, the customer can also move it on." |
| S13 | Restore button | "Restore this version" |
| S14 | Restore dialog title | "Restore version N?" |
| S15 | Restore dialog body | "This starts a new draft copied from version N. Nothing changes until you publish it. Orders already on a version stay on it." (as built, `3d314197`: "This creates a new draft copied from version N. Nothing changes until you publish. Publishing creates a new version used by new orders only; orders already started keep the version they started on.") |
| S16 | Restore with draft | "This workflow already has a draft. Open it, or discard it first." + button "Open the draft" |
| S17 | Version choice label | "Which version should the customer see?" |
| S18 | Version choice options | "Show updated version to customer" / "Keep original for customer" (as built); overflow action "Show this version to the customer" |
| S19 | Row visibility | Badge "Visible to customer" / "Staff only"; buttons "Hide from customer" / "Show to customer"; overflow "Show this version to the customer"; staff badge "Shown to customer" on the customer's version |
| S20 | Bulk add | Button "Add policies from files"; preview title "Check the policies before adding them"; commit "Add N policies as drafts" |
| S21 | Signature block at the END of the document (plain escaped text, separate lines; LA3) | "Accepted and agreed" / "<legal entity>" / "Client: <signer name>" / "Date: <local date and time> <zone abbreviation> (UTC±hh:mm)" / "<UTC ISO time> UTC" |
| S21a | Same place, before acceptance | "Your name and the date are added here when you accept." |
| S22 | Provider name default | "Ready Packets Consulting LLC" |
| S23 | No stored copy | "No stamped copy: accepted before stamped copies were available." |
| S24 | Terms clause | "Ready Packets Consulting LLC may change these terms at any time, with or without notice. The date at the top of this page shows the latest change. If you keep using the portal after a change, the changed terms apply." |
| S25 | Accepted copy view | Title "Your accepted copy"; button "Print or save as PDF" (`window.print()` with a print stylesheet; no server PDF) |
| S28 | Agreement-gate card | "Stamped copies are on for this agreement." |
| S29 | Stamp flag hint | "A stamped copy is kept for acceptances on the customer's account and in the welcome wizard. Per-order acknowledgements do not get a copy." |
| S26 | Menu setting | Title "Customer menu"; hint "Hiding an item only removes it from the menu. The page itself stays reachable." |
| S27 | Locked item hint | "Always shown" |
| S30 | As built: progression control when the phase completes on customer submit | Label "After the customer submits"; options "Don't lock the phase" / "Lock the phase" |
| S31 | As built: Request changes | Staff dialog "Your note is shown to the customer. The phase reopens for them so they can make the changes and submit again." (unlocked) / "Your note is shown to the customer. This phase is locked: an administrator has to reopen it before the customer can change anything." (locked); staff callout "Waiting for an administrator to reopen this locked phase."; orders list badge "Administrator reopen needed"; customer "Our team asked for changes. Update this phase and submit it again." / "Our team will reopen this phase so you can make the changes. You don't need to do anything until then." |
| S32 | As built: show a staff-only version | Title "Show version N to the customer?"; body "Make version N visible to the customer and show it to them? The customer will be able to see and download this version."; button "Show to customer" |
| S33 | As built: completing choice | Customer "This completes your order."; staff console "This completes the order."; waiting text "When you're ready, choose one of the options below." |

Error messages (server, `DomainError`): `STAGE_CUSTOMER_COMPLETION_UNREACHABLE` "A phase that completes when the customer submits needs something the customer can submit.", `WORKFLOW_VERSION_IS_CURRENT` "This version is already the current one.", `NAV_ITEM_LOCKED` "This menu item is always shown."

## 4. Owners

| Area | Owner |
|---|---|
| Contract; workflow/order server: R1 (server comments), R7 (`orders.start`, `customerOrderAction` derivation), R9–R13, R15–R17 | assurance maintainer |
| Files server R20–R23; policy server R24 (server), R25–R31 server | identity maintainer |
| All client UI: R1–R6, R8, R14, R18, R19, R22 UI, R24 UI, R28 UI, R31 (`/terms` rendering and fallback), R33 (client keys), R36 | client maintainer |
| `shared/customerNav.ts` and setting R33–R34, `platform.business_time_zone` registration R29, all audit/SIEM keys and catalogue entries (R7, R13, R15, R16, R23, R24, R28), live QA | observability maintainer |
| Draft PR, integration journeys, docs (F12 docs, ADMIN/CUSTOMER/STAFF guides), CI | delivery maintainer |
| Design review and code review | security reviewer |

Migrations: `0017_increment_21.sql`, plus `0018_increment_21_alert_source.sql` (lead, 3:53: the `compliance` ops alert source) and `0019_increment_21_copy_sequence.sql` (lead, 4:05 and 4:12: copy `sequence` and `method`, unique index swap). Originally ONE file was planned. Owners commit only their `schema.ts` edits. Delivery maintainer runs `pnpm db:generate --name increment_21` once both are pushed and checks it is additive only, and both owners review the SQL. Changes:
- `orders.customer_started_at` (assurance)
- `order_workflow_drafts.restored_from_version_id` (assurance)
- `order_file_customer_versions`, `policy_accepted_copies`, `policy_documents.stamp_accepted_copy` (identity)

The workflow JSON needs no migration; it uses the enum value only.

## 5. Tests (minimum)

- T1 (client):
  - No customer surface renders /finish order/i: formats 1, 2 and 3, last phase, shipped definitions.
  - The last phase shows "Submit phase N".
  - The customer header has no transition buttons.
  - Transitions render in the submit step or in "Your next step".
  - F12 tests are updated.
- T2 (server): `customerOrderAction` for each row of R6, including legacy orders started by activity. `orders.start` is idempotent, refuses non-members and staff, and audits once. A non-owner order member sees `open` and is refused by `orders.start`.
- T3 (server, DB):
  - `completesOn: "customer"` with automatic acceptance: accepted, next phase open, status moved, percentage raised.
  - With team review: submitted, percentage unchanged, next phase closed. The customer cannot step again, and `review()` accepts and raises the percentage.
  - The customer cannot complete a payment phase, a manual phase with no customer action, or a phase that is not current.
  - `customerExitBlocked`: `orders.transition` refuses a customer exit from an unsubmitted `next` + `customer` phase and from a submitted `review_submission` phase before acceptance. Cancel stays allowed. A move inside the phase stays allowed. The transition list offers only cancel.
  - Validation refuses an auto-accepting `customer` phase with no customer transition onward (R12c).
  - A `next` + `customer` phase is not locked on submit.
  - Old versions without "customer" behave exactly as before (snapshot of F2/F3 paths).
- T4 (server): workflow validation refuses "customer" on format 1/2 and when unreachable. Transfer export/import round-trips the value.
- T5 (server, DB): `restoreVersion`:
  - It makes a draft from the same workflow's old version.
  - It refuses another workflow's version, the current version and an existing draft.
  - Publishing a restored version that fails current validation is refused.
  - Publish needs step-up, never changes old versions or moves orders, and the audit carries `restored_from_version_number`.
  - R17 refusal.
- T6 (server, DB), files: one test per R21 path (a–k).
  - After "original", the customer sees only the old version, and the new one is `FILE_NOT_FOUND`.
  - After "updated" or "Show this version", only the chosen one is visible.
  - A pointer to a deleted, purged or staff-only row hides the file and never falls back.
  - With no pointer, the newest version is shown (today's behaviour).
  - A pinned original stays visible for playback (including the derivative), archives, the public API and teamFiles.
  - Slot files offer no choice.
  - Customer `versionOf` is refused while a pin exists. Team-scoped reads follow the customer rule. Notifications and counts follow it too.
  - Two concurrent "Show this version" calls end with one pointer (version conflict on the loser).
  - Audit events are present. The `files.test.ts:612-614` expectation is updated.
- T7 (server, DB), policies:
  - Bulk preview and commit: all-or-nothing, limits, slug collisions, drafts only, re-run idempotent.
  - Acceptance of a stamped policy writes exactly one encrypted copy in the same transaction with a correct `copyMac`, and a forced copy failure rolls back the acceptance.
  - A hash mismatch is refused.
  - Typed name and display-name snapshot are both covered; a later profile rename and a later version do not change the copy.
  - A customer reads only their own copy; reads are audited; responses are `no-store`.
  - The time zone setting is applied, snapshotted and step-up protected.
  - Legacy and imported acceptances have no copy.
  - Both insert sites (accept and onboarding) write a copy; a replay writes none; purge erases `copyEnc` and keeps the MAC. A tampered copy gives `ACCEPTED_COPY_INTEGRITY`.
  - Bulk preview and create refuse control and bidi characters; a file changed after the preview gives a conflict.
  - `/terms` renders the published `terms-of-use` and falls back when it is absent.
  - A client test renders a hostile name (`**x**`, `[a](javascript:alert(1))`, `<img>`) literally.
- T8: a repository test fails on "The ReadyPackets group" (any case) and on "Finish order" in shipped client strings.
- T9: nav key coverage. The setting refuses locked and unknown keys. Hidden items vanish from sidebar, account menu and phone bar while their routes still render. Audit is present.
- T10 (SIEM): `rfc5424.test.ts` and `formats.test.ts` pass with the new keys. No new key matches the PII patterns.
- Integration journeys (delivery maintainer):
  - Start order → submit the last phase with automatic acceptance → progress 100 where configured.
  - Restore and publish a workflow version.
  - Replace a document keeping the original visible.
  - Accept a stamped policy and read the copy.

## 6. Known limits

- L1. The policy content, including the MNDA and Terms text, is not in this increment and is never committed to the repository. We build the mechanism only. The owner loads the content through the admin Policy Centre on their own server.
- L2. Admin-written labels such as "Finish order" or "Start phase 1" on the owner's installation stay until an admin renames them (R4). We cannot see that installation.
- L3. Formats 1 and 2 do not get "When the customer submits". Their phases are derived from the status list.
- L4. A workflow export that uses "customer" cannot be imported by an installation on an earlier release.
- L5. Orders pinned to an old workflow version keep its behaviour. Restoring or publishing never moves them.
- L6. Hiding a file or changing its customer version does not remove copies already made to SharePoint/OneDrive (staff-only storage). Customers have no SharePoint path.
- L7. Bulk add takes individual files. The owner's archive must be unpacked before upload. Conversion quality is that of the existing browser converter.
- L8. Navigation hiding is cosmetic (R35).
- L9. Older acceptances have no stamped copy (R27).
- L10. Only policies with `stamp_accepted_copy` on get a copy.
- L12. Slot and task files cannot keep the original visible (R22).
- L11. Per-order acknowledgements (`order_policy_acceptances`) get no stamped copy (LA4), because the MNDA gate records account-level acceptances. Identity maintainer confirms this with file:line before coding; if the gate can record only per order, the lead is told first. The flag hint S29 says so.

## 6a. Upgrade note (delivery maintainer puts this at the top of the upgrade notes)

- R12a changes behaviour for orders already in progress: a customer can no longer leave a phase with team review before the team accepts it. Cancel stays available.
- R4b changes the button text for a single forward action on pinned versions too.

## 6b. Assumptions for the owner

- A1. When a new version of a file is uploaded or edited, the customer sees the updated version unless staff choose otherwise.
- A2. The default upload visibility stays "Visible to customer".
- A3. The business time zone defaults to UTC until the admin sets it.

## 7. Open questions

- Q1 (owner, via lead) Item 11: what is the floating messaging launcher? Candidates: the phone bottom bar's Messages item, a PostHog/Clarity or other third-party widget, or a browser extension. We make no change until this is answered. ANSWERED (owner, via lead): it is the **Messages** item of the customer menu; it is now hidden by default (item 11 as built).
- Q2 ANSWERED (lead): yes, a non-blocking warning (R4e).
- Q3 ANSWERED (lead): no zip on the server. Bulk add takes .docx/.md/.pdf/.txt files picked together. Policy content never goes into the repository, and the old November drafts are not used.
- Q5 ANSWERED (lead): step-up on EVERY policy publish.
- Q4 (owner) Item 3: confirm the S24 wording. The owner's adviser should check whether "without notice" suits their jurisdiction.
