# Increment 27 Contract — Administrator Workflow Studio

- **Status:** Revision 4 (Contract only; no implementation code until Increment 26 / PR #80 merges to `main`)
- **Base commit:** `main` `485a29a13ff82e1dc6c42ec8dd4a09ca07f87cd9` + Increment 26 (PR #80 head `ea765c73`: `questions`, `createFolders`, transfer format `6`)
- **Programme reference:** `docs/engineering/WORKFLOW_ORDER_PROGRAMME_MAP.md` (PR #84; Lead Rulings `R1`–`R17`, 2026-12-23)
- **Review findings addressed:** `C1`–`C10`, `D1`–`D6`, `R11`–`R17`, `H-27a`, `L-27b`–`L-27f`, `L-27k`–`L-27l`, `L-27p`, and `N-27g`–`N-27q`
- **Owner:** Client maintainer (with server review by orders/security reviewers before implementation)

---

## 1. Objective & Scope

Increment 27 upgrades `/admin/workflows/drafts/:draftId` from a single scrolling phase form to a structured **Administrator Workflow Studio** built on top of the existing format-3 workflow engine (`main` + PR #80), adopting the visual hierarchy of the owner's studio mockups while keeping the existing app shell, `shared/brand.ts` logos, and `client/src/styles/index.css` tokens (`R11`). It delivers:

1. **Three-part studio workspace (`R11`, `R13`):** Left numbered phase rail + center phase editor card with underline tabs + collapsible docked right Validation panel (drawer below `1280px`), plus a **full-width Customer Preview modal** launched from the studio header.
2. **Backed setting tabs only (`R12`):** Four primary underline tabs first (`content`, `questions`, `gates`, `actions`), followed by the remaining backed groups (`progress`, `uploads`, `folders`) in the same style. Unbacked groups (`ownership`; turnaround/SLA) stay **hidden** with zero placeholder UI.
3. **Single-phase disable (`H-27a`, `D4`, `N-27m`)** defined strictly as **absent from the published runtime** (never skipped across the status graph), evaluated per bound workflow version across every status-changing path, with blocking validation/publish guards, gated-phase publish acknowledgement, and fail-closed portable transfer format **`7`** (`D1`, `L-27f`).
4. **Single-phase clone (`C3`, `L-27b`, `N-27n`)** regenerating unique nested identifiers and clearing statuses, outbound side effects, external bindings, and `completesOn` payment trigger so nothing fires or cross-attaches accidentally.
5. **Stage-key lineage protection (`L-27c`, `D3`, `L-27k`)** preventing retired published keys from being reused with a new meaning while explicitly permitting same-workflow version restores and cross-workflow copies.
6. **Phase-by-phase Version Compare (`C10`, `D6`, `L-27d`)** comparing any two published versions of a workflow or an active draft against its base version, with an explicit numeric response cap and plain-text-only rendering.
7. **Template-card draft chooser (`R14`)** on `/admin/workflows` mapping onto existing `orders.admin.workflows.drafts.create` sources (`phases`, `standard`, `blank`, `copy`) with zero new server model.

No database migrations are introduced in Increment 27.

---

## 2. Screen Inventory & Studio Architecture (`R11`, `R13`, `R14`)

| Screen / View | Route | Capability | Change in Increment 27 |
| --- | --- | --- | --- |
| Workflows list | `/admin/workflows` (`AdminWorkflowsPage`) | `workflows.manage` | Preserved; adds a card-based "Start a new draft" chooser over existing `drafts.create` sources (`phases`, `standard`, `blank`, `copy` — no new server model or invented templates) and a "Compare versions" link for workflows with ≥ 2 published versions. |
| Workflow status catalogue | `/admin/workflows/statuses` (`AdminWorkflowStatusesPage`) | `orders.statuses.manage` | Unchanged. |
| **Workflow Studio (Draft editor)** | `/admin/workflows/drafts/:draftId` (`WorkflowDesignerPage`) | `workflows.manage` | Upgraded to the **Phase rail + Phase editor + Collapsible validation panel** workspace on the Phases tab, with **Customer preview modal** in the header; existing Statuses, Flow canvas, Rules, and Review tabs remain accessible via the top mode switcher. |
| Workflow versions list | `/admin/workflows/:workflowId/versions` (`WorkflowVersionsPage`) | `workflows.manage` | Adds two-version Compare selector; existing Restore and Version detail links unchanged. |
| Published version detail | `/admin/workflows/versions/:versionId` (`WorkflowVersionPage`) | `workflows.manage` | Unchanged read-only detail; adds "Compare with previous version" shortcut when `versionNumber > 1`. |
| **Version Compare view (new)** | `/admin/workflows/:workflowId/compare` (`WorkflowComparePage`) | `workflows.manage` | Read-only phase-by-phase diff of two published versions (`?from=<versionId>&to=<versionId>`) or a draft against its base version (`?draft=<draftId>`). |

### 2.1 Visual Shell & Studio Zones (`R11`, `R13`, `N-27o`)

- **App shell (`R11`):** Reuses the existing dark-navy side navigation and app shell (no second navigation system), pale off-white canvas, and crisp white bordered cards.
- **Studio Header (sticky top bar):**
  - Breadcrumbs (`Workflows / Draft: <name>`) and editable workflow draft name.
  - Save-state badge (`Saved`, `Unsaved changes`, `Saving…`, `Save failed — retry`), last-saved timestamp, and last-editor label (`updatedByDisplayName` — see §6.5).
  - Read-only **stats strip** (`N` phases, `M` question prompts, `K` gated phases) plus an **Export** button that **invokes the existing workflow export flow** (`useWorkflowTransfer.tsx` — preserving step-up auth, maintenance-mode refusal, and expensive rate limit; never a direct download URL, `N-27o`).
  - Mode switcher: **Phases** (default), **Statuses**, **Flow canvas**, **Rules**, **Review**.
  - Action buttons: **Save draft**, **Validate** (runs server validation and opens/focuses the Validation panel), **Customer preview** (opens the full-width Customer Preview modal), **Compare with published** (when `baseVersionId` exists), and **Publish** (persistent button opening `PublishDraftDialog` with step-up auth).
- **Zone 1 — Phase List Rail (left, 260–280 px on desktop):**
  - Header showing phase count (`N/20`) and ordered numbered cards (`01`, `02`, …) displaying phase title (`customerLabel`), acting audience summary, question count, and badges for `Disabled`, `Payment`, and per-phase validation issue count.
  - Per-phase controls (`>= 44×44 px` keyboard-accessible buttons): **Move up**, **Move down**, **Clone phase**, **Disable / Enable phase**, **Remove phase** (inline confirmation when owning statuses or prompts).
  - **Add phase** button at the bottom of the rail (disabled at `MAX_STAGES = 20`).
- **Zone 2 — Phase Editor Card (center, fluid):**
  - Selected phase header (`Phase NN of M`, `customerLabel`, `key`, `Disabled` banner when disabled) and underline tab bar for the 7 backed tabs (§3), plus a footer **"Next tab ->"** progression link (`R11`).
  - On/off settings use clean switch rows revealing detailed backing fields beneath each switch when enabled (`R12`).
  - Inside `uploads`, shows a read-only **Effective Governance Summary** (platform limit vs phase override; tightest applies).
- **Zone 3 — Collapsible Validation Panel (docked right on `>= 1280px`; drawer below `1280px`):**
  - Displays server validation errors and warnings grouped by workflow-level vs phase-level, plus explicit re-entry reminders for bindings cleared on phase clone (`L-27b`, `N-27n`).
  - Activating any finding selects the target phase, switches to its tab slug, and focuses the offending input (`issueFieldId`).

### 2.2 Full-Width Customer Preview Modal (`R13`, `C4`, `L-27e`, `L-27l`)

- Launched from the Studio Header **Customer preview** button as a centered, full-width modal (`role="dialog"`, `aria-modal="true"`, focus-trapped, `Escape` closes and returns focus to the trigger button).
- Displays a customer-only phase stepper (excluding `disabled: true` phases) and an explicit notice that staff-only phases are hidden.
- **Component & security parity (`C4`, `L-27e`):**
  - Renders through the **exact same production customer components** used on the customer order page — never a parallel copy — so Increment 28 changes flow automatically: `PhaseWizard` / `StepWizard` (`client/src/features/orders/stages/PhaseWizard.tsx`, `StepWizard.tsx`), `SafePolicyText` (`format="safe_markdown"`), `PhaseAcknowledgementBlock`, and `StageQuestions`.
  - Zero raw HTML path; remote images remain blocked or proxied under the existing CSP.
  - Folder path previews call `shared/orderFileFolder.ts` directly with synthetic sample tokens (`RPCUS-ZEUGREE-A1B2C3D4`).
  - **Zero staff-only fields** (`staffLabel`, `adminTasks`, internal notes) are passed to or rendered inside the preview modal.
- **Isolated stub data layer (`L-27l`):**
  - The preview modal mounts the shared customer components inside an **isolated stub data provider with NO tRPC client or mutation context** — any attempted query or mutation throws immediately rather than firing a live network call with the administrator's session. All preview state is passed strictly as props, and a dedicated test asserts **zero network calls** when rendering and interacting with the preview.

---

## 3. Setting Tabs & Field Mapping (`R12`, `C6`, `D2`)

The four core studio tabs come first in order (`content`, `questions`, `gates`, `actions`), followed by the remaining backed groups (`progress`, `uploads`, `folders`) in the same underline tab style. Unbacked groups (`ownership`; turnaround/SLA) are **hidden**. Deep links use stable **slugs**.

| Tab Order | Group Slug (`?group=`) | Tab Label | Visible in Inc 27? | Backing `WorkflowStage` fields (exact schema paths) |
| ---: | --- | --- | --- | --- |
| 1 | `content` | **Content** | **Yes** | `key`, `customerLabel`, `staffLabel`, `statusKeys[]`, `content.markdown`, `decisionMessage`, `disabled` *(new additive boolean)* |
| 2 | `questions` | **Questions** | **Yes** | `actions.uploadDocuments` *(labelled honestly as "Allow document uploads", not a required-file gate — `D2`)*, `actions.answerQuestions`, `actions.recordAudio`, `actions.uploadAudio`, `actions.teamFileReview`, `questions[]` *(PR #80: `{ key, prompt, required }`)*, `adminTasks[]` |
| 3 | `gates` | **Rules & gates** | **Yes** | `acknowledgement.policy`, `acknowledgement.source`, `acknowledgement.message`, `acknowledgement.policyPublicId`, `acknowledgement.signatureMode`, `progression` (`next` \| `submit_lock`), `completesOn` (`manual` \| `payment` \| `customer`), `adminTasks` (`review_submission` switch — see enforcement citation below) |
| 4 | `actions` | **Actions** | **Yes** | `stageActions.emailTemplateKey`, `stageActions.setStatusKey`, `stageActions.webhookTargetKey`, `stageActions.dashboardAlert.severity`, `stageActions.dashboardAlert.text` |
| 5 | `progress` | **Progress** *(adds Turnaround in Inc 31)* | **Yes (Progress only)** | `weight`, `stageActions.completion` (`kind: "fixed"` with `percent`, `delayMinutes` \| `kind: "range"` with `min`, `max`, `delayMinutes`) |
| 6 | `uploads` | **Upload limits** | **Yes** | `governance.documentCount`, `governance.documentMaxBytes`, `governance.audioCount`, `governance.audioMaxBytes`, `governance.recordingMaxSeconds`, `governance.totalAudioMaxSeconds` |
| 7 | `folders` | **Folders & sync** | **Yes** | `createFolders.documents` *(PR #80)*, `createFolders.audio` *(PR #80)*, `folders.documents`, `folders.audio`, `fileSync.originals`, `fileSync.conversionStaging`, `fileSync.intakeDelivery` |
| — | `ownership` | **Ownership** | **Hidden** *(Inc 30)* | *(none yet — hidden until Increment 30)* |

**Enforcement citation for `gates` switches (`D2`):**
- **"Team review required after customer submission"** (`adminTasks` includes `"review_submission"`): genuinely enforced by the server today at `server/modules/orders/stages.ts:319` (`nextOpensImmediately` returns `false`), `server/modules/orders/stages.ts:562` (`reviewNeeded`), `server/modules/orders/stageModel.ts` (`customerPhaseStep`), and `server/modules/orders/orderService.ts` (`STAGE_REVIEW_PENDING`, HTTP `409`, refusing customer transitions leaving the phase until staff accepts). Because `server/modules/orders/workflowDesign.ts:500` (`STAGE_ACCEPTANCE_UNUSED`) applies this gate **only** when the customer submits the phase (`progression === "submit_lock"` or `completesOn === "customer"`), the `gates` switch is active only for customer-submitted phases and clearly states that scope.
- **Document uploads (`actions.uploadDocuments`):** enables customer document uploads only and does **not** enforce a minimum file count at transition time. It is labelled honestly as **"Allow document uploads"** in the `questions` tab (never as a required-file gate); a true minimum-file-count completion gate arrives in **Increment 33**.

### Workflow-Level Fields Outside the Phase Tabs (Preserved)

| Field / Section | Preserved home | Reason |
| --- | --- | --- |
| `name`, `workflowKey`, `baseVersionNumber`, `restoredFromVersionNumber` | Studio Header & Review tab | Workflow-level metadata. |
| `definition.states[]` | **Statuses** tab | Shared status catalogue referenced by `stage.statusKeys`. |
| `definition.transitions[]`, `layout.nodes[]` | **Flow canvas** tab | Status transition graph and node layout. |
| `definition.rules.acceptanceGates[]`, `definition.rules.storageFolder` | **Rules** tab | Format-2 legacy rules retained for backward compatibility. |
| `changeNote`, `makeDefault`, `acknowledgedDisabledGates` | `PublishDraftDialog` | Publish-time metadata captured with step-up auth. |

No field on `WorkflowStage` is unmapped.

---

## 4. Routes and Deep-Link Compatibility (`C6`, `N-27i`)

| Route | Status | Compatibility & Deep-Link Contract |
| --- | --- | --- |
| `/admin/workflows` | Preserved | Existing bookmarks unchanged; adds template-card draft chooser (`R14`). |
| `/admin/workflows/statuses` | Preserved | Unchanged. |
| `/admin/workflows/drafts/:draftId` | Preserved | Opens on the Phases studio. Optional query params `?phase=<stageKey>&group=<slug>` deep-link to a phase and tab slug (`content`, `questions`, `gates`, `actions`, `progress`, `uploads`, `folders`). **`N-27i`:** `?phase=` is validated strictly against the loaded draft's `stages[].key` set and `?group=` against the allowlisted visible slugs; unknown values fall back silently to the first phase / `content` and are **never reflected** in the DOM, toasts, or live regions. |
| `/admin/workflows/:workflowId/versions` | Preserved | Unchanged URL; adds Compare selector. |
| `/admin/workflows/versions/:versionId` | Preserved | Unchanged URL; adds Compare shortcut. |
| `/admin/workflows/:workflowId/compare` | **New** | Guarded by `workflows.manage`. Accepts `?from=<versionId>&to=<versionId>` or `?draft=<draftId>` (public IDs only). Invalid, tombstoned, or cross-workflow IDs return `404` / `ErrorState`. |

---

## 5. Deliberately Out of Scope

- Customer order workspace and customer dashboard (**Increment 28**).
- Upload scanner fail-closed enforcement, quarantine state, FFmpeg isolation, quota reservations, OOXML XML validator (**Increment 29**).
- Staff pools, order assignment, per-phase responsibility, assignment-scoped staff visibility (**Increment 30**).
- Business calendar, holidays, additive phase states, turnaround SLA clocks (**Increment 31**).
- Reusable typed question library, answer drafts, immutable submission versions, Q&A `.txt` SharePoint sync (**Increment 32**).
- Explicit `verified / manual / estimated` progress modes, recurring delayed jobs, separate acceptance vs acknowledgement gate evidence, minimum-file-count completion gate (**Increment 33**).
- Outbound API Center, Internal Task Center, Automation Tasks, blocking action gates, Audit `audit.read` logging (including `compareVersions` per `N-27j`), extra Audit Center filters (**Increment 34**).
- Real `.docx` editor adapter (**Increment 35**, unscheduled pending owner decision).
- Active-order workflow migration (**Increment 36**).

---

## 6. Server Changes Needed

All server changes are additive and require **zero database migrations**.

### 6.1 Disabled Phase Contract — Absent From Published Runtime (`H-27a`, `D4`, `N-27m`)

`disabled: true` on `WorkflowStage` means the phase is **absent from the published runtime**, NOT "skipped" across an untouched status graph.

1. **Blocking validation & publish error on disabled targets (`H-27a.1`):**
   - `validateDraft` and `publishDraft` emit a **blocking error** (never a warning) when any transition in `transitions[]` (`STAGE_TRANSITION_TO_DISABLED`) or any `stageActions.setStatusKey` (`STAGE_TARGET_DISABLED`) targets a status owned by a disabled phase.
   - Automations cannot write `orders.statusKey` (`server/modules/orders/automationTriggers.ts` is read-only on `orders.statusKey`, and built-in actions have no status-write action); any future trigger or action targeting a status key remains bounded by the shared runtime guard below.
2. **Blocking validation & publish error on broken enabled-phase paths (`H-27a.2`):**
   - `validateDraft` and `publishDraft` emit a **blocking error** (`STAGE_PATH_BROKEN_BY_DISABLED`) unless every enabled phase has an allowed path in `transitions[]` to the next enabled phase, no non-terminal enabled phase dead-ends on disabled statuses, the initial status is not owned by a disabled phase (`STAGE_INITIAL_DISABLED`), and at least one phase remains enabled (`STAGE_ALL_DISABLED`).
3. **Explicit publish acknowledgement when disabling a gated phase (`H-27a.3`):**
   - Whenever a draft disables a phase carrying a payment trigger (`completesOn === "payment"`), a policy acknowledgement (`stageAckHasPolicy`), or a staff review gate (`adminTasks` includes `"review_submission"`), `publishDraft` **refuses with a blocking error (`STAGE_DISABLED_GATE_UNACKNOWLEDGED`)** unless the request includes `acknowledgedDisabledGates: string[]` matching all such disabled stage keys.
   - `PublishDraftDialog` lists every disabled gated phase explicitly in the confirmation diff, requires an explicit checkbox confirmation, and `publishDraft` records `acknowledgedDisabledGates` in the `workflow.changed` audit event.
   - Broken webhook targets, file-sync targets, or unavailable policy references on a disabled phase are reported as non-blocking warnings ("fix before enabling this phase") rather than blocking publish, and become blocking errors again if that phase is re-enabled on a later publish (`N-27au`).
4. **Per-version runtime absence across every `orders.statusKey` writer (`H-27a.4`, `D4`, `N-27h`, `N-27m`, `L-27p`):**
   - **Per-version evaluation (`N-27m`):** Every runtime check evaluates "owned by a disabled phase" strictly against **the order's bound `workflowVersionId`**, never globally across workflows (since status keys come from the global catalogue).
   - **Single shared guard across all three `orderService.ts` writers (`L-27p`):** `server/modules/orders/orderService.ts` has **three independent `.set({ statusKey` writers**: `applyStatusInTx`, `transition` (staff and customer route; does not call `applyStatusInTx`), and `transitionAsSystem` (called by the public API at `server/modules/orders/publicApiProvider.ts:175`). One shared helper — `assertStatusTargetOpen(bound, toStatus)` — MUST run before the `UPDATE` in **all three writers**, refusing any target status owned by a `disabled: true` phase on that order's bound `workflowVersionId` with `STAGE_DISABLED` (HTTP `409`).
   - Every runtime surface (`stages`, `files.resolveStage`, `questions`, `acceptance`, `stageActions`, `automations`, and `shared/orderFolderPlan.ts` per R3) treats a disabled stage key on the order's bound version as **not open**: zero SharePoint folders created, zero emails/webhooks/alerts fired, hidden from customers, and **excluded from progress weight denominators (`N-27h`) so `100%` remains reachable**.

**Status-changing path coverage matrix (`D4`, `L-27p`):**

| Path that writes `orders.statusKey` | Server entry point & writer | Covered by publish validation? | Covered by runtime refusal? |
| --- | --- | --- | --- |
| **Staff & customer status transition** (`orders.transition`) | `server/modules/orders/orderService.ts` (`transition`) | **Yes** (`STAGE_TRANSITION_TO_DISABLED`) | **Yes** (`assertStatusTargetOpen` → `STAGE_DISABLED`, HTTP `409`) |
| **Public API order transition** | `server/modules/orders/publicApiProvider.ts:175` → `orderService.transitionAsSystem` | **Yes** (`STAGE_TRANSITION_TO_DISABLED`) | **Yes** (`assertStatusTargetOpen` → `STAGE_DISABLED`, HTTP `409`) |
| **Customer phase progression** (`Next` / `Submit` / customer choice) | `server/modules/orders/stages.ts` → `orderService.applyStatusInTx` | **Yes** (`STAGE_TRANSITION_TO_DISABLED`, `STAGE_PATH_BROKEN_BY_DISABLED`) | **Yes** (`assertStatusTargetOpen` → `STAGE_DISABLED`, HTTP `409`) |
| **Staff / admin status override** (any override mode calling `applyStatusInTx`) | `server/modules/orders/orderService.ts` (`applyStatusInTx`) | No (override bypasses transition graph) | **Yes** (`assertStatusTargetOpen` → `STAGE_DISABLED`, HTTP `409`) |
| **Stage action `setStatusKey`** | `server/modules/orders/stages.ts` → `orderService.applyStatusInTx` | **Yes** (`STAGE_TARGET_DISABLED`) | **Yes** (`assertStatusTargetOpen` → `STAGE_DISABLED`, HTTP `409`) |
| **Payment completion callback** (`INVOICE_PAID`) | `server/modules/orders/stages.ts:1176` → `orderService.applyStatusInTx` | **Yes** (`H-27a.1/2/3`) | **Yes** (`assertStatusTargetOpen` → `STAGE_DISABLED`, HTTP `409`) |
| **Portable order import** | `server/modules/portable/importWorker.ts` / `importShapes.ts` | No (historical order payload) | **Yes** (importer calls `assertStatusTargetOpen` and rejects orders whose `statusKey` belongs to a disabled phase on their bound workflow version; documented in `WORKFLOW_TRANSFER.md` per `N-27q`) |

### 6.2 What Existing Orders See (`C2`, per Lead Ruling R1)

| Existing order scenario | What the customer & staff see | Server/runtime behaviour | Verification test |
| --- | --- | --- | --- |
| **Orders pinned to older format-1, format-2, or format-3 versions** | Identical to today. Zero UI or status changes. | Orders stay pinned to `orders.workflowVersionId`; `disabled` is absent on older published versions. | Regression test in `workflowDesigner.test.ts`. |
| **Orders on a version published before a phase was disabled** | Identical to today; that phase stays active, weighted, and completable for that order. | Publishing a draft creates a new immutable `order_workflow_versions` row and never mutates prior versions. | Test publishing v2 with stage disabled while v1 order completes that stage cleanly. |
| **Orders mid-phase when a new version with that phase disabled becomes default** | Identical to today; in-progress orders finish their pinned version normally, while **only newly created orders** use the new default version without the disabled phase. | `publishDraft(makeDefault: true)` affects only future orders. | Test order A on v1 finishing stage while new order B on v2 has that stage absent. |

### 6.3 Single-Phase Clone — Identifier Regeneration & Side-Effect Clearing (`C3`, `L-27b`, `N-27n`)

Cloning a phase updates the working draft and persists via `orders.admin.workflows.drafts.save` (never auto-publishing):

| Field on `WorkflowStage` | Action on Clone | Reason |
| --- | --- | --- |
| `key` | **Regenerated** (`<key>_copy`, `<key>_copy_2`, …, bounded to 48 chars, respecting `L-27c` lineage) | Unique across `stages[]` and never reuses a retired published key. |
| `questions[i].key` *(PR #80)* | **Regenerated** (fresh unique `stageQuestionKeySchema` keys deduplicated across the workflow) | Prevents customer answers from colliding or cross-attaching between original and cloned phases. |
| `statusKeys` | **Cleared to `[]`** | Statuses are 1:1 with phases; Validation panel flags assignment before publish. |
| `completesOn` | **Reset to `"manual"`** (`N-27n`) | Prevents cloning a payment phase from producing two payment-completed phases (matching `STAGE_PAYMENT_MULTIPLE`, `shared/workflowStages.ts:367` on Inc 26 / `:248` on `main`). |
| `stageActions` (`emailTemplateKey`, `setStatusKey`, `webhookTargetKey`, `dashboardAlert`) | **Cleared to `undefined`** (`L-27b`) | Prevents accidental outbound emails, status jumps, webhooks, or alerts. |
| `acknowledgement` | **Reset to `{ policy: "none" }`** (clears `policyPublicId`, `source`, `message`, `signatureMode`) (`L-27b`) | Requires deliberate re-binding of legal/policy checkpoints. |
| `folders`, `createFolders`, `fileSync` | **Reset to safe defaults** (`DEFAULT_STAGE_FOLDERS`, `createFolders: { documents: false, audio: false }`, `fileSync: { originals: null, conversionStaging: null, intakeDelivery: null }`) (`L-27b`) | Prevents accidental SharePoint folder creation or sync to the original phase's destinations. |
| `customerLabel` / `staffLabel` | Appends ` (copy)` (bounded to 60 chars) | Immediately distinguishable in the phase rail. |
| `adminTasks[]`, `actions`, `governance`, `weight`, `content.markdown`, `decisionMessage`, `progression` | Copied (plain stage settings; `adminTasks` are enum strings) | Preserves non-binding stage configuration. |
| Validation panel feedback | Lists every cleared binding (`statusKeys`, `completesOn` if payment was cleared, `stageActions`, `acknowledgement`, `fileSync`) as a checklist for explicit re-entry (`L-27b`, `N-27n`). | Prevents silent omissions. |

### 6.4 Stage-Key Lineage Protection (`L-27c`, `D3`, `L-27k`)

Because `order_files.stage_key` and acceptance `phase:<key>` records are not version-scoped, a stage key retired in an earlier published version must not be reused with a new meaning:

- **Exact lineage rule (`L-27k`, `D3`):**
  - On every `drafts.save`, `drafts.publish`, and `workflowTransfer` import targeting an existing workflow, compute:
    - `historicalKeys`: all stage keys that appeared in any earlier published version of that workflow;
    - `allowedLineageKeys = baseKeys ∪ restoredFromKeys`, where `baseKeys` are the stage keys of `draft.baseVersionId` and `restoredFromKeys` are the stage keys of `draft.restoredFromVersionId` (when the draft was created via `restoreVersion` on the same workflow, preserving their original meaning).
  - If a draft contains a stage key in `historicalKeys` that is **not** in `allowedLineageKeys`: `drafts.save` and `drafts.validate` keep the draft and report a blocking issue `STAGE_KEY_RETIRED_REUSE` on `stages.N.key` that names the key (`publishable: false`); `drafts.publish` and a `workflowTransfer` import onto the existing workflow refuse.
  - Correction (2026-12-23, lead's ruling on QA S27-6): the earlier wording "the server refuses with `STAGE_KEY_RETIRED_REUSE`" on every save was wrong; a save never discards the administrator's edits (see the upgrade-time bullet below).
  - Wording (2026-12-23, lead's ruling on LD-27-17): the issue names the phase in the same shape as the other phase issues, then the key, for example "Phase 3 (Review): Phase key “intake” was used in an earlier published version of this workflow and retired. Restore that version or choose a new key." Code and path are unchanged; the same text reaches the validation panel, the publish refusal and the import preview. Clients add their own phase prefix only as a fallback, when the message does not start with that phase's own number.
  - One voice (2026-12-23, lead's rulings N-27bn, N-27bo, N-27bp, N-27bq): every issue on a phase, from the schema check, the cross-field rules (`validateStages`, `stageAutoAcceptIssues`), the disabled-phase rules (`validateDisabledStages`), the policy check, the markup check, the phase target checks (`stageTargets.ts`: webhook and file-sync warnings and the thrown `STAGE_WEBHOOK_TARGET_*` refusals on a phase path) and the transfer findings on a phase (`workflowTransfer.ts`: `STAGE_ACK_*`, `STAGE_FILE_SYNC_CLEARED`, `STAGE_WEBHOOK_CLEARED`; L-27az, N-27bz), reads "Phase N (Label): Sentence", with the label never repeated in the sentence and the sentence's first letter capitalised in one place when it is an ASCII a-z letter, anything else left as written (`phaseIssueText`; N-27cd). The storage-folder issue names the phase the same way (N-27ca). The label comes from `phaseLabelForMessage` in `shared/workflowStages.ts` (customer label, else staff label; cut to 160 code points before the check; dropped when it has control, bidirectional override/isolate, bidirectional mark (U+200E, U+200F, U+061C; N-27dm), markup or lone surrogate characters, or when nothing is left to show after the cut (N-27cc); capped at 40 graphemes). An issue on a transition that points at a disabled phase names that phase the same way. Codes and paths are unchanged.
- **Explicit case matrix (`D3`, `L-27k`):**
  - **Restore of the same workflow (`restoreVersion`):** `restoredFromKeys` is in `allowedLineageKeys` → **allowed** (brings back retired keys with their original meaning).
  - **Draft created by `from: "copy"` from another workflow:** creates a **new workflow** with empty `historicalKeys` → **allowed**.
  - **Import (`workflowTransfer`) onto an existing workflow:** lineage rule **applies** against the target workflow's `historicalKeys` and current published version (`baseKeys`).
  - **Pre-existing draft at upgrade time:** if a draft already sitting open at upgrade time trips `STAGE_KEY_RETIRED_REUSE` on its next save, the save keeps the draft and reports the blocking issue naming the phase and the exact key (wording as in the "Wording" bullet of the lineage rule above; LD-27-21) so the administrator can rename it cleanly without losing their draft.

### 6.5 Unsaved State, Concurrency & Last Editor (`C5`, `D6`, `C8` / `N-27g`)

- **Leave-page guard (`C5`):** When `dirty === true`, in-app navigation prompts an accessible confirmation dialog (`Unsaved changes — stay or discard`), and `beforeunload` is attached only while dirty.
- **`expectedVersion` conflict recovery (`C5`, `D6`):** If a second administrator saves the draft first, `drafts.save` returns `CONFLICT`. The studio **never silently overwrites** and keeps the second editor's in-memory form state intact, displaying a conflict banner with two concrete actions:
  1. **Download local draft JSON:** serializes the administrator's current unsaved draft (`{ name, definition, layout, savedLocallyAt }`) to a local `.json` file via Blob download so their edits are preserved offline; and
  2. **Reload latest server draft:** prompts explicit confirmation before fetching and replacing local state with the server's latest revision.
  - Clone, disable, and reorder **never auto-publish**.
- **Last-editor display name (`C8` / `N-27g`):** `drafts.get` and `drafts.save` add `updatedByDisplayName: string | null` resolved strictly from `users.fullName` (trimmed, or `null` when absent or when the user was erased/deleted). **Never falls back to an e-mail address.** When `null`, the UI displays a neutral label (`"Administrator"` or `"Former administrator"`).

### 6.6 Version Compare Endpoint (`C10`, `D6`, `L-27d`, `N-27j`)

| Property | Specification |
| --- | --- |
| **Procedure** | `orders.admin.workflows.compareVersions` (tRPC `query`, read-only) |
| **Input** | `z.strictObject({ workflowId: id, fromVersionId: id, toVersionId: id.optional(), toDraftId: id.optional() })` (public IDs only; exactly one of `toVersionId` or `toDraftId`). |
| **Check order (`L-27d`)** | (1) `adminProcedure.use(requireCapability("workflows.manage"))` → (2) Verify `workflowId` exists and is not erased/tombstoned by factory reset → (3) Verify `fromVersionId` and `toVersionId`/`toDraftId` belong to `workflowId` and are not tombstoned (`NOT_FOUND` on any mismatch) → **only then** resolve draft/version payloads. |
| **Rate limit & Audit** | Admin-only and rate-limited in its own `expensive` category (`.meta({ rateLimit: "expensive" })`, `N-27t`); a refused budget is `TOO_MANY_REQUESTS` before any work. Read-only query in Inc 27; queued for Increment 34's `audit.read` logging list (`N-27j`). |
| **Tombstones (`LD-27-3`)** | Workflows, versions and drafts have no tombstone, archived or trashed marker: `order_workflows`, `order_workflow_versions` and `order_workflow_drafts` (`server/modules/orders/schema.ts:135`, `:152`, `:187`) carry no such column, and the factory reset keeps them as configuration (`CONFIG` in the Increment 25 manifest). "Not tombstoned" therefore reduces to "exists and belongs to `workflowId`"; a deleted draft (published or discarded) is gone and returns `NOT_FOUND`. If a marker is ever added, `compareVersions` must refuse marked rows the same way. |
| **Response shape** | `{ workflowId, fromVersionId, fromVersionNumber, toVersionId \| null, toVersionNumber \| null, toDraftId \| null, omittedDraftStages, …WorkflowVersionDiff }`. The diff from `shared/workflowDiff.ts` is passed through unchanged, including `beforeTruncated`/`afterTruncated` per field (`L-27u`); a change beyond character 500 is still reported as changed. `omittedDraftStages` (number, 0 for version targets) counts draft phases that could not be read for comparison; they are left out and their text is never echoed. The client shows "N draft phases could not be compared" in plain text when it is above 0. |
| **Numeric Response Cap, Plain Text & Zero Secrets (`C10`, `D6`, `L-27d`)** | Bounded strictly by **`MAX_STAGES = 20` phases** × explicit allowlist of non-secret `WorkflowStage` fields, max **`500` UTF-8 characters** per `before`/`after` string, and a hard **`128 KiB` serialized JSON response cap** (setting `truncated: true` if exceeded). No credentials, webhook secrets, API keys, emails, internal numeric IDs, or customer data can ever appear in `before`/`after`. Client renders every `before`/`after` string as **plain text only** (never Markdown or HTML). |

### 6.7 Summary of Server Endpoints Touched

| Endpoint | Kind | Authz | Step-up | Audit event | Concurrency |
| --- | --- | --- | --- | --- | --- |
| `orders.admin.workflows.drafts.get` | Existing query (additive `updatedByDisplayName: string \| null`) | `workflows.manage` | No | None | Returns `rowVersion` |
| `orders.admin.workflows.drafts.save` | Existing mutation (`disabled?`, `L-27c`/`L-27k` lineage check, returns `updatedByDisplayName`) | `workflows.manage` | No | `workflow.draft.changed` | Optimistic `expectedVersion` |
| `orders.admin.workflows.drafts.validate` | Existing POST query-mutation (`H-27a`, `L-27c`/`L-27k`) | `workflows.manage` | No | None | Stateless |
| `orders.admin.workflows.drafts.publish` | Existing mutation (`H-27a` + `acknowledgedDisabledGates?`) | `workflows.manage` | **Yes** (`stepUpAt`) | `workflow.changed` (records `acknowledgedDisabledGates`); refused: `workflow.publish.denied` (S27-24 / LD-27-29: closed reason-code set, after the rollback, session-bound; issue codes and count only for `WORKFLOW_DRAFT_INVALID`) | Optimistic `expectedVersion` |
| `orders.admin.workflows.compareVersions` | **New** read-only query (`C10`, `D6`, `L-27d`) | `workflows.manage` + same-workflow / non-tombstoned check | No | None (Inc 34 `audit.read` per `N-27j`) | Read-only snapshot |

---

## 7. Accessibility Plan (WCAG 2.1 AA, `R13`, `R16`)

### 7.1 Landmarks, Keyboard Model & Focus Order

1. **Logical DOM & Tab order:** Studio Header → Mode Switcher → Zone 1 (`<aside aria-label="Workflow phases">`) → Zone 2 (`<section aria-label="Phase settings">`) → Zone 3 (`<aside aria-label="Validation findings">`).
2. **Skip link:** Focus-visible skip link jumps from Zone 1 directly to Zone 2 (`Skip to phase settings`).
3. **Zone 1 (Phase rail):** Semantic list with `<button aria-current="true">` for selection (never drag-only). Reordering uses explicit **Move up** / **Move down** buttons (`aria-label="Move <Phase> up"`), keeping focus on the moved control and announcing the new position via a polite live region.
4. **Zone 2 (Underline tabs):** WAI-ARIA Tabs pattern (`role="tablist"`, `role="tab"`, `role="tabpanel"`): `ArrowLeft`/`ArrowRight` moves across visible tabs; `Home`/`End` jumps to first/last; `Tab` moves into the active panel. Footer **"Next tab ->"** link advances cleanly and moves focus to the next panel heading.
5. **Zone 3 (Collapsible Validation panel) & Preview Modal (`R13`):**
   - On `>= 1280px`, Validation is a collapsible docked right rail; below `1280px`, it opens as a focus-managed drawer (`Escape` closes and returns focus).
   - Clicking any validation item selects its phase, switches to its tab slug, and focuses `issueFieldId`.
   - Customer Preview opens as a focus-trapped modal (`role="dialog"`, `aria-modal="true"`); `Escape` or Close button dismisses it and returns focus to the header **Customer preview** button.
6. **Version Compare:** Semantic headings per phase, tables with `scope="col"` / `scope="row"`, and explicit text badges (`Added`, `Removed`, `Changed`) alongside colour styling so diff status is never colour-only.

### 7.2 Responsive Breakpoints, Touch Targets, Text Size & Reduced Motion (`R16`)

- **Desktop (`>= 1280px`):** Phase rail + Phase editor + collapsible Validation panel side-by-side.
- **Tablet (`768px–1279px`):** Phase rail + Phase editor side-by-side; Validation collapses to a header-triggered drawer.
- **Mobile (`320px–767px`):** Single-column layout: compact header, collapsible phase selector at top, horizontally scrollable tab bar or accordion for the 7 setting tabs (`R12`), and Validation as a full-height sheet drawer. Zero horizontal overflow at `320px`.
- **Touch targets (`R16`):** Every interactive control (including icon-only reorder/clone/disable/remove and modal close buttons) enforces `>= 44×44 px` (`min-h-11 min-w-11`).
- **Minimum metadata text size (`R16`):** All metadata, helper text, and badges use a minimum of **`12px` (`0.75rem`)** equivalent.
- **Reduced motion & live regions:** `@media (prefers-reduced-motion: reduce)` disables drawer/modal transitions and smooth scrolling; `aria-live="polite"` announces save state, validation counts, reorder, clone, and disable/enable actions.

---

## 8. Palette Use & Verified Contrast Pairs (`C7`, `R16`)

All studio surfaces use existing app tokens from `client/src/styles/index.css` and `shared/brand.ts` — **never introduce a second primary action colour**.

| UI Role | Foreground Token | Background Token | Contrast Ratio | WCAG 2.1 AA Status |
| --- | --- | --- | ---: | --- |
| Primary CTA buttons (Save / Publish / Add) — light | `--color-on-action` (`#FFFFFF`) | `--color-action` (`#137568`) | **5.57:1** | Pass (AA) |
| Interactive links & active underline tab text — light | `--color-action` (`#137568`) | `white` (`#FFFFFF`) | **5.57:1** | Pass (AA) |
| Active tab text & focus ring on subtle rail surface | `--color-focus` (`#137568`) | Subtle rail (`#F4F7FA`) | **5.18:1** | Pass (AA & UI 3:1) |
| Focus ring on white surface | `--color-focus` (`#137568`) | `white` (`#FFFFFF`) | **5.57:1** | Pass (UI 3:1) |
| Primary headings & body text — light | `navy` (`#0D1B2A`) | `white` (`#FFFFFF`) | **17.39:1** | Pass (AAA) |
| Secondary / helper text — light | `grayDark` (`#4A5568`) | `white` (`#FFFFFF`) | **7.53:1** | Pass (AAA) |
| Primary headings on subtle rail surface | `navy` (`#0D1B2A`) | Subtle rail (`#F4F7FA`) | **16.18:1** | Pass (AAA) |
| Secondary text on subtle rail surface | `grayDark` (`#4A5568`) | Subtle rail (`#F4F7FA`) | **7.00:1** | Pass (AAA) |
| Primary text on dark sidebar / dark mode | `white` (`#FFFFFF`) | `navy` (`#0D1B2A`) | **17.39:1** | Pass (AAA) |
| Primary CTA buttons — dark mode | `--color-on-action` (`#071824`) | `--color-action` (`#2EC4B6`) | **9.48:1** | Pass (AAA) |
| Accent link / active indicator — dark surface | `tealLight` (`#2EC4B6`) | `navy` (`#0D1B2A`) | **8.02:1** | Pass (AAA) |
| Highlight / "Unsaved" badge on dark header | `gold` (`#C9A84C`) | `navy` (`#0D1B2A`) | **7.61:1** | Pass (AAA) |
| Highlight badge text on gold surface | `navy` (`#0D1B2A`) | `gold` (`#C9A84C`) | **7.61:1** | Pass (AAA) |

**Explicit guardrails (accessibility wins over sample styling):**
- Never use `teal` (`#20A090`) or `goldDark` (`#A98C36`) for body/label text on `white` (`3.23:1`, fails AA) or for focus rings on `#F4F7FA` (`3.01:1`, borderline) — always use `--color-action` / `--color-focus` (`#137568`, `5.18:1` on `#F4F7FA` and `5.57:1` on white).
- Never introduce a second primary green/teal button colour (`#1A7A6E` is not used for primary CTAs; use existing `--color-action` `#137568`).
- Badges (`Draft`, `Disabled`, `Required`) and helper text must maintain `>= 4.5:1` contrast (dark ink `#0D1B2A` or `#4A5568` on light tinted fills) and `>= 12px` minimum text size.
- Status indicators must pair colour with explicit text labels (never a colour-only dot), and disabled controls must remain clearly distinguishable.

---

## 9. Portable Transfer Contract — Format Version 7, Fail Closed (`D1`, `L-27f`)

- Increment 26 (`ea765c73`, `server/modules/orders/workflowTransfer.ts`) currently defines `TRANSFER_FORMAT_VERSION_CLEANUP = 6` with `TRANSFER_READABLE_VERSIONS = [1..6]`.
- Increment 27 introduces **`TRANSFER_FORMAT_VERSION_DISABLED = 7`**, stamped whenever an exported workflow contains any stage with `disabled: true`.
- **Fail-closed both ways:**
  - **Older (Increment 26) server reading a v7 package:** refuses immediately with `PACKAGE_FORMAT_UNSUPPORTED` (because `7` is outside `[1..6]`), never silently enabling a disabled phase.
  - **Increment 27 importer reading a hand-edited `formatVersion <= 6` package containing `disabled`:** refuses with `PACKAGE_INVALID` via a dedicated `disabledFieldPath` check (matching `cleanupFieldPath` for v6).
- Workflows without any disabled stage continue exporting at `<= 6` for backward compatibility, and older v1–v6 packages without `disabled` continue importing cleanly.
- The importer enforces the exact same `H-27a` disabled-phase validation rules and `L-27c`/`L-27k` stage-key lineage checks before accepting any import onto an existing workflow.

---

## 10. Visual Reference: Shown in Sample, Arrives in Increment N (`R14`, `R15`, `R17`, `D2`)

Visual mockups informed the shell, phase rail, switch rows, template chooser, and customer preview modal. Every control visible in the admin mockups is mapped below so no dead or misleading controls are shipped in Increment 27:

| Sample control (paraphrased) | Where it lands | Backing model / note |
| --- | --- | --- |
| Numbered phase rail (`N/20`, reorder, clone, delete, add button) | **Increment 27** | Maps directly to `stages[]` (`MAX_STAGES = 20`) plus Disable toggle; icon targets widened to `>= 44×44 px`. |
| Header save state, stats strip, workflow export button, Customer preview modal | **Increment 27** | Reads existing draft/stage counts; Export invokes existing `useWorkflowTransfer.tsx` flow (`N-27o`); preview opens in focus-trapped modal (`R13`). |
| Template chooser cards (including blank start) | **Increment 27** | Card chooser on `/admin/workflows` over existing `drafts.create` sources (`phases`, `standard`, `blank`, `copy`) — zero new server model (`R14`). |
| Short one-line phase summary field | **Deferred (not in Inc 27)** | Cannot ride cleanly on `customerLabel` (60-char title) or `content.markdown` (full instructions) without conflating fields; deferred unless added as a new field in a later increment. |
| Phase actor selector (customer vs staff owner) | **Increment 30** | Arrives with per-phase responsible actor & co-reviewer model (`ownership` tab). |
| Turnaround duration target (business days) | **Increment 31** | Arrives with Business Calendar & Turnaround SLA clocks (`progress` tab expands to Progress & turnaround). |
| Typed question formats (single-choice options list, typed fields) | **Increment 32** | Increment 27 edits PR #80's plain-text `questions[]` (`prompt` + `required`, max 40); reusable typed library lands in Increment 32 (R2). |
| Reference-file required gate toggle | **Increment 33** *(upload toggle only in Inc 27)* | `actions.uploadDocuments` enables uploads only and does not enforce a minimum file count; labelled honestly as **"Allow document uploads"** in `questions` (`D2`). True minimum-file-count gate lands in Increment 33. |
| Staff-approval required gate toggle | **Increment 27** *(customer-submitted phases only)* | Enforced today by `review_submission` at `stages.ts:319,562` and `STAGE_REVIEW_PENDING` (`409`) on customer-submitted phases (`D2`); labelled **"Team review required after customer submission"** in `gates`. |
| Notify assigned owner toggle | **Increment 30** | Arrives when `orders.assigned_staff_id` exists. |
| Create internal review task toggle | **Increment 34** | Arrives with Internal Task Center (`internal_tasks`). |

---

## 11. Test Plan & Clicked-Pass Verification (`C9`, `D1`–`D6`, `H-27a`, `L-27b`–`L-27l`)

All tests use synthetic data (`Zeus Greene`, `RPCUS-ZEUGREE-A1B2C3D4`, `example.test`) and run via `scripts/dev/test.sh`, `scripts/dev/tc.sh`, and `scripts/dev/lint.sh .`.

### 11.1 Shared Pure Unit Tests
- `shared/workflowStages.test.ts`:
  - `H-27a.1`: blocking errors `STAGE_TRANSITION_TO_DISABLED` and `STAGE_TARGET_DISABLED`.
  - `H-27a.2`: blocking errors `STAGE_PATH_BROKEN_BY_DISABLED`, `STAGE_INITIAL_DISABLED`, `STAGE_ALL_DISABLED`.
  - `H-27a.4`: `orderFolderPlan.ts` skips disabled stages (R3); progress weight denominator excludes disabled stages so `100%` stays reachable (`N-27h`).
- `shared/workflowDiff.test.ts` *(new)*:
  - Phase added/removed/reordered/disabled; field changes grouped by stable slug; 500-char field cap and `128 KiB` response cap (`truncated: true`); explicit non-secret allowlist; format-1/2 derived stages diff cleanly.

### 11.2 Server & Portability Tests
- `server/modules/orders/workflowDesigner.test.ts`:
  - `H-27a.3`: publishing a draft that disables a payment, policy, or review-gated phase is refused unless `acknowledgedDisabledGates` is supplied; when supplied, recorded in the `workflow.changed` audit event.
  - `H-27a.4` + `D4` + `N-27m` + `L-27p`:
    - **Static scan test (mirroring `L-26k`):** scans `server/` and fails if any `.set({ statusKey` write on `orders` sits in a function that does not invoke the shared guard `assertStatusTargetOpen`.
    - **Route & writer tests:** one test per `orders.statusKey` writer in §6.1's matrix — `orders.transition` (`orderService.transition`, staff and customer), public API order transition (`publicApiProvider.ts:175` → `orderService.transitionAsSystem`), `applyStatusInTx` (customer progression, override, stage action `setStatusKey`, payment callback `INVOICE_PAID`), and portable order import — each confirming refusal (`STAGE_DISABLED`, `409`) on a disabled phase for the order's bound version while the same global status key on a **different** workflow version where its phase is enabled continues working cleanly.
  - `C2` (existing orders): orders pinned to older versions, orders on a version published before a phase was disabled, and orders mid-phase when a newer default version disables that phase all behave identically.
  - `C3` + `L-27b` + `N-27n` (clone): regenerates `stage.key` and `questions[i].key`, resets `completesOn` to `"manual"`, clears `statusKeys`, `stageActions`, `acknowledgement` policy binding, and `folders`/`createFolders`/`fileSync`; publishes cleanly once statuses are assigned; answers never cross-attach.
  - `L-27c` + `D3` + `L-27k` (lineage): (1) same-workflow `restoreVersion` of a retired key passes; (2) fresh reuse of a retired key fails (`STAGE_KEY_RETIRED_REUSE`, naming the key); (3) `from: "copy"` from another workflow passes; (4) import onto an existing workflow refuses retired reuse.
  - `C5`: optimistic `expectedVersion` mismatch rejects stale saves after clone/disable/reorder.
  - `C8` / `N-27g`: `updatedByDisplayName` returns `fullName` or `null` (including for erased users) — never an email address.
  - `C10` / `L-27d`: `compareVersions` checks `workflows.manage` → same-workflow ownership (`404`) → non-tombstoned before reading payloads, returns public IDs only, caps response at `128 KiB`, and never emits secrets.
- `server/modules/orders/workflowTransfer.test.ts`:
  - `D1` + `L-27f`: workflow with `disabled: true` exports at **`formatVersion: 7`**; a v6-only reader rejects v7 with `PACKAGE_FORMAT_UNSUPPORTED`; a `formatVersion <= 6` file containing `disabled` is rejected with `PACKAGE_INVALID`; importer enforces `H-27a` + `L-27k`; round-trip preserves `disabled: true`; v1–v6 packages without `disabled` import cleanly.

### 11.3 Client Studio, Preview & Accessibility Tests
- `client/src/features/orders/pages/workflows/workflowStudio.test.tsx` *(new)*:
  - Renders Phase rail (`N/20`), Phase editor with the 7 backed underline tabs in `R12` order (`content`, `questions`, `gates`, `actions`, `progress`, `uploads`, `folders`), and collapsible Validation panel; verifies `ownership` and Turnaround/SLA controls are absent.
  - `?phase=` / `?group=` deep links work and unknown values never reflect into DOM or live regions (`N-27i`).
  - `C4` + `L-27e` + `L-27l` (Customer preview modal): opens from header, traps focus, closes on `Escape` returning focus, renders via shared `PhaseWizard` + `SafePolicyText` (`format="safe_markdown"`) inside the stub data provider with **zero network/tRPC calls**, strips markup payloads, hides disabled and staff-only fields (`staffLabel`, `adminTasks`), calls `shared/orderFileFolder.ts`, and matches customer component output.
  - `C5` + `D6`: unsaved leave-page guard fires when dirty; `expectedVersion` conflict keeps edits intact and offers **Download local draft JSON** + confirmed **Reload latest server draft**.
  - `L-27b` + `N-27n`: Validation panel lists cleared bindings (including reset `completesOn`) after cloning a phase.
  - Keyboard navigation (arrow keys on underline tabs, Move up/down focus retention, validation jump-to-field focus, `Escape` closes mobile drawer).
  - Automated `axe` run (`vitest-axe` / `axe-core`) on Studio, Preview modal, and Compare views with **zero critical/serious violations**.
- `client/src/features/orders/pages/workflows/workflowCompare.test.tsx` *(new)*:
  - `L-27d`: markup payloads (`<script>`, `<img onerror=...>`, Markdown links) in `before`/`after` render strictly as escaped plain text; explicit text badges (`Added`, `Removed`, `Changed`) present.

### 11.4 Manual Clicked-Pass Plan (Before Merging Implementation PR)
1. **Viewports:** Click through Studio, Preview modal, Template chooser, and Compare view at **`320px`**, **`768px`**, and **`1280px`** verifying zero horizontal overflow, `>= 44×44 px` touch targets, and `>= 12px` minimum metadata text.
2. **Keyboard-only pass:** Complete add phase → edit fields across all 7 tabs → clone phase → disable/enable phase → validate → jump to finding → open/close Preview modal → open Compare → save without a mouse.
3. **Screen-reader accessible names:** Verify landmarks, tablist/tabpanel semantics, icon-button labels, live-region announcements, and non-colour-only badges.
4. **Reduced motion:** Enable `prefers-reduced-motion: reduce` and confirm drawer/modal transitions and scrolling are instant.
5. **Automated `axe` audit:** Clean run on desktop and mobile DOM snapshots.

---

## 12. Documents to Update When Increment 27 Implements (`D5`)

When Increment 27 implementation lands on `main`, the implementation PR must update:

1. **Admin & Transfer Guides:** `docs/guides/ADMIN_GUIDE.md` (studio workspace, cloning phases, disabling phases, stage-key lineage, comparing versions) and `docs/guides/WORKFLOW_TRANSFER.md` (format version `7` fail-closed rule, plus `N-27q` note that portable order import refuses historical orders whose `statusKey` belongs to a disabled phase on their bound workflow version).
2. **Project status file:** `docs/application-context/STATUS.md` (mark Increment 27 complete with head SHA and verification summary).
3. **Application context file:** `docs/application-context/APPLICATION_CONTEXT.md` (record `WorkflowStage.disabled`, `TRANSFER_FORMAT_VERSION_DISABLED = 7`, `compareVersions`, and `/admin/workflows/:workflowId/compare`).
4. **Session log:** `docs/session-logs/` (concise Increment 27 delivery entry, synthetic data only).
