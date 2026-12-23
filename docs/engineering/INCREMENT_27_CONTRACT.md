# Increment 27 Contract — Administrator Workflow Studio

- **Status:** Revision 1 (Contract only; no implementation code until Increment 26 / PR #80 merges to `main`)
- **Base commit:** `main` `485a29a13ff82e1dc6c42ec8dd4a09ca07f87cd9` + Increment 26 (PR #80: `questionTemplates`, `createFolders`)
- **Programme reference:** `docs/engineering/WORKFLOW_ORDER_PROGRAMME_MAP.md` (Lead Rulings `R1`–`R10`, 2026-12-23)
- **Owner:** `client_builder` (with server review by orders/security reviewers before implementation)

---

## 1. Objective & Scope

Increment 27 replaces the single long scrolling phase form inside `/admin/workflows/drafts/:draftId` with a structured **Administrator Workflow Studio** sitting cleanly on top of the existing format-3 workflow engine (`main` + PR #80). It introduces:

1. A **three-zone workflow studio** (left phase list, center grouped phase editor, right contextual validation & preview panel) with a persistent studio header showing draft save state, last editor, version context, Validate, Preview, Compare, and Publish actions.
2. **Setting groups over existing `WorkflowStage` fields only** — groups that have no backing server model yet (Ownership & assignment; Turnaround/SLA) are **hidden** rather than rendered as disabled or "coming soon" placeholders, and will appear automatically when Increments 30 and 31 land.
3. **Single-phase clone** and **single-phase disable** (`disabled?: boolean` on `WorkflowStage`, additive, zero DB migrations).
4. **Phase-by-phase workflow version comparison (Compare / diff)** between any two published versions of a workflow, or between an active draft and its base published version.

No database migrations are introduced in Increment 27.

---

## 2. Screen Inventory

| Screen / View | Route | Capability | Change in Increment 27 |
| --- | --- | --- | --- |
| Workflows list | `/admin/workflows` (`AdminWorkflowsPage`) | `workflows.manage` | Unchanged layout; add secondary "Compare versions" link per workflow that has ≥ 2 published versions. |
| Workflow status catalogue | `/admin/workflows/statuses` (`AdminWorkflowStatusesPage`) | `orders.statuses.manage` | Unchanged. |
| **Workflow Studio (Draft editor)** | `/admin/workflows/drafts/:draftId` (`WorkflowDesignerPage`) | `workflows.manage` | Upgraded to the **three-zone studio** on the Phases tab; existing Statuses, Transitions/Canvas, Rules, and Review tabs remain accessible via the top mode switcher. |
| Workflow versions list | `/admin/workflows/:workflowId/versions` (`WorkflowVersionsPage`) | `workflows.manage` | Add version-compare selector ("Compare with…" / Compare two versions) linking to the Compare view; existing Restore and Version detail links unchanged. |
| Published version detail | `/admin/workflows/versions/:versionId` (`WorkflowVersionPage`) | `workflows.manage` | Unchanged read-only detail; add "Compare with previous version" shortcut when `versionNumber > 1`. |
| **Version Compare view (new)** | `/admin/workflows/:workflowId/compare` (`WorkflowComparePage`) | `workflows.manage` | Read-only side-by-side / stacked phase-by-phase diff of two published versions (`?from=<versionId>&to=<versionId>`) or a draft against its base version (`?draft=<draftId>`). |

### Three-Zone Studio Layout (`/admin/workflows/drafts/:draftId`)

1. **Studio Header (sticky top bar):**
   - Breadcrumbs (`Workflows / Draft: <name>`) and editable workflow draft name.
   - Live save-state pill (`Saved`, `Unsaved changes`, `Saving…`, `Save failed — retry`) plus last-saved timestamp and last-editor display name (`updatedByDisplayName`, e.g., `Last edited by Zeus Greene · 2 min ago`).
   - Mode switcher: **Phases** (default, three-zone studio), **Statuses**, **Flow canvas**, **Rules**, **Review**.
   - Action cluster: **Save draft**, **Validate** (runs server validation on demand and opens/focuses Zone 3), **Compare with published** (when `baseVersionId` exists), and **Publish** (persistent button opening the existing `PublishDraftDialog` with step-up auth).
2. **Zone 1 — Phase List Rail (left, 260–280 px on desktop):**
   - Ordered list of `stages[]` showing phase index, `customerLabel`, `key`, status count, and badges for `Disabled`, `Customer submits`, `Payment`, and per-phase validation issue count (`N errors`).
   - Per-phase quick actions (keyboard-accessible menu or inline icon buttons with 44 px targets): **Move up**, **Move down**, **Clone phase**, **Disable / Enable phase**, **Remove phase** (with inline confirmation when the phase owns statuses or templates).
   - **Add phase** button at the bottom of the rail (disabled at `MAX_STAGES = 20` with explanatory text).
3. **Zone 2 — Phase Editor (center, fluid main workspace):**
   - Displays the selected phase's header (`customerLabel`, `key`, `Disabled` banner if disabled) and a horizontal/collapsible group selector for the **active setting groups** mapped in §3.
   - Every field keeps inline server-issue binding (`issueFieldId`) and dirty-state tracking.
   - Includes a read-only **Effective Governance Summary** callout inside Group 7 showing platform ceiling vs phase override (effective limit = tightest of platform and phase).
4. **Zone 3 — Contextual Preview & Validation Panel (right, 320–360 px on desktop; toggleable drawer on tablet/mobile):**
   - Two tabs inside the rail:
     - **Validation (`N`):** Server-returned errors and warnings grouped by workflow-level vs phase-level. Clicking any finding selects that phase, activates the matching setting group, and moves focus to the offending input.
     - **Customer Preview:** Live read-only preview of how the selected phase will appear to a customer (customer label, safe-rendered Markdown instructions, enabled customer actions, acknowledgement/policy prompt, custom decision message, and resolved SharePoint folder path preview using synthetic sample tokens such as `RPCUS-ZEUGREE-A1B2C3D4`).

---

## 3. Eight-Group Setting Map to Existing Fields

The guide organizes phase settings into eight functional groups. In Increment 27, **only groups backed by existing `WorkflowStage` fields (`shared/workflowStages.ts` + PR #80) are shown**. Groups with no backing server model are hidden (no "coming soon" stubs).

| # | Studio Group | Visible in Inc 27? | Backing `WorkflowStage` fields (exact schema paths) | Notes |
| --- | --- | --- | --- | --- |
| 1 | **Content & status** | **Yes** | `key`, `customerLabel`, `staffLabel`, `statusKeys[]`, `content.markdown`, `decisionMessage`, `disabled` *(new additive optional boolean)* | Core identity, mapped statuses, customer Markdown instructions, and custom "Your decision is needed" message. |
| 2 | **Ownership & assignment** | **Hidden** *(lands in Inc 30)* | *(none yet)* | Hidden completely in Inc 27. Appears automatically when Inc 30 adds staff pools and per-phase responsibility. |
| 3 | **Questions & customer tasks** | **Yes** | `actions.uploadDocuments`, `actions.answerQuestions`, `actions.recordAudio`, `actions.uploadAudio`, `actions.teamFileReview`, `questionTemplates[]` *(PR #80)*, `adminTasks[]` | Customer task toggles, PR #80 plain-text phase question templates, and internal staff tasks (`upload_team_document`, `assign_questions`, `review_submission`, `run_automation`). |
| 4 | **Gates & acceptance** | **Yes** | `acknowledgement.policy`, `acknowledgement.source`, `acknowledgement.message`, `acknowledgement.policyPublicId`, `acknowledgement.signatureMode`, `progression` (`next` \| `submit_lock`), `completesOn` (`manual` \| `payment` \| `customer`) | Policy/message acknowledgement gate, submission lock behaviour, and completion trigger. |
| 5 | **Actions & automation** | **Yes** | `stageActions.emailTemplateKey`, `stageActions.setStatusKey`, `stageActions.webhookTargetKey`, `stageActions.dashboardAlert.severity`, `stageActions.dashboardAlert.text` | Phase-entry / completion notifications, status update, webhook target, and dashboard alert. |
| 6 | **Progress & turnaround** *(shown as "Progress" in Inc 27)* | **Yes (Progress fields only; Turnaround/SLA hidden until Inc 31)** | `weight`, `stageActions.completion` (`kind: "fixed"` with `percent`, `delayMinutes` \| `kind: "range"` with `min`, `max`, `delayMinutes`) | Group label is **Progress** until Inc 31 adds Turnaround/SLA fields. |
| 7 | **Upload governance** | **Yes** | `governance.documentCount`, `governance.documentMaxBytes`, `governance.audioCount`, `governance.audioMaxBytes`, `governance.recordingMaxSeconds`, `governance.totalAudioMaxSeconds` | Includes read-only inherited platform limit vs effective phase ceiling display. |
| 8 | **Folders & sync** | **Yes** | `createFolders.documents` *(PR #80)*, `createFolders.audio` *(PR #80)*, `folders.documents`, `folders.audio`, `fileSync.originals`, `fileSync.conversionStaging`, `fileSync.intakeDelivery` | Switched-on folder toggles (R3), safe relative folder templates with live resolved preview, and SharePoint destination slots (including `Do not transfer`). |

### Fields That Have No Home in the 8 Phase Groups (Explicit Accounting)

Every non-phase field on `WorkflowDraftDefinition` remains editable in the studio's existing workflow-level tabs rather than being forced into a phase group:

| Field / Section | Current home (preserved in Inc 27) | Reason |
| --- | --- | --- |
| `name`, `workflowKey`, `baseVersionNumber`, `restoredFromVersionNumber` | Studio Header & Review tab | Workflow-level metadata, not per-phase. |
| `definition.states[]` (status keys, labels, colors, terminal flags, customer visibility) | **Statuses** tab | Shared status catalogue referenced by `stage.statusKeys`. |
| `definition.transitions[]` & `layout.nodes[]` | **Flow canvas** tab | Graph transitions and node coordinates across statuses. |
| `definition.rules.acceptanceGates[]` & `definition.rules.storageFolder` (format-2 legacy rules) | **Rules** tab | Workflow-level format-2 rules retained for backward compatibility with older definitions. |
| `changeNote`, `makeDefault` | `PublishDraftDialog` | Publish-time metadata captured during step-up confirmation. |

No field on `WorkflowStage` is unmapped.

---

## 4. Routes and Deep-Link Compatibility

All existing routes in `client/src/features/orders/routes.tsx` remain intact with identical paths and capability guards:

| Route | Status | Compatibility guarantee |
| --- | --- | --- |
| `/admin/workflows` | Preserved | Existing bookmarks and navigation links unchanged. |
| `/admin/workflows/statuses` | Preserved | Unchanged. |
| `/admin/workflows/drafts/:draftId` | Preserved | Opens directly on the Phases three-zone studio. Optional query params `?phase=<stageKey>&group=<1-8>` deep-link to a specific phase and setting group; unknown or hidden group params fall back gracefully to Group 1 without error. |
| `/admin/workflows/:workflowId/versions` | Preserved | Unchanged URL; adds Compare action. |
| `/admin/workflows/versions/:versionId` | Preserved | Unchanged URL; adds Compare shortcut. |
| `/admin/workflows/:workflowId/compare` | **New** | Protected by `workflows.manage`. Accepts `?from=<versionId>&to=<versionId>` or `?draft=<draftId>` (defaults `from` to `baseVersionId` and `to` to the draft). Invalid or cross-workflow IDs return a clear `404` / `ErrorState` (never leaks another workflow's data). |

---

## 5. Deliberately Out of Scope

To keep Increment 27 focused, reviewable, and free of schema risk, the following are **explicitly out of scope**:

- Customer order workspace and customer dashboard changes (**Increment 28**).
- Upload scanner fail-closed enforcement, quarantine state, FFmpeg isolation, upload quota reservations, and OOXML XML validator (**Increment 29**).
- Staff pools, order assignment, per-phase responsibility, and assignment-scoped staff visibility (**Increment 30**).
- Business calendar, holidays, additive phase states (such as customer-waiting and hold states), and turnaround SLA clocks (**Increment 31**).
- Reusable typed question library, customer answer drafts, immutable submission versions, and Q&A `.txt` SharePoint sync (**Increment 32**).
- Explicit `verified / manual / estimated` progress modes, recurring delayed jobs, and separate acceptance vs acknowledgement gate evidence (**Increment 33**).
- Outbound API Center, Internal Task Center, Automation Tasks, blocking action gates, and Audit read-logging / extra Audit Center filters (**Increment 34**).
- Real `.docx` editor adapter (**Increment 35**, unscheduled pending owner decision).
- Active-order workflow migration (**Increment 36**).
- Any "coming soon" or disabled placeholder UI for Groups 2 or Turnaround/SLA.

---

## 6. Server Changes Needed

Server changes are intentionally minimal, additive, and require **zero database migrations**.

### 6.1 Additive `disabled?: boolean` Flag on `WorkflowStage`

- **Schema (`shared/workflowStages.ts`):** Add `disabled: z.boolean().optional()` to `workflowStageSchema` (absent or `false` = active; existing published versions and format-1/2/3 orders are unaffected).
- **Validation rules (`validateStages`):**
  - At least one stage in `stages[]` must be enabled (`!stage.disabled`); disabling every stage produces error `STAGE_ALL_DISABLED`.
  - A disabled stage cannot be the target of `stageActions.setStatusKey` from an enabled stage (warning `STAGE_TARGET_DISABLED`) and cannot own the workflow's initial status (error `STAGE_INITIAL_DISABLED`).
  - Existing `statusKeys` uniqueness and `MAX_STAGES = 20` rules still apply across all stages (enabled and disabled) so re-enabling a phase never collides.
- **Runtime behavior (`server/modules/orders/`):**
  - Customer wizard and phase progression skip disabled stages when advancing forward on orders created on that published version.
  - Existing orders pinned to older published versions do not have `disabled` set and behave identically.
- **Portable transfer (`server/modules/orders/workflowTransfer.ts`):**
  - Preserve `disabled` in `workflowTransfer.ts` export/import (bump format version cleanly only when `disabled: true` is present, or keep backward-compatible optional boolean handling so older v3/v5 packages import without error). Round-trip test required in-increment per Lead Ruling `R9`.

### 6.2 Last-Editor Display Name on Draft Responses

- **`orders.admin.workflows.drafts.get` & `orders.admin.workflows.drafts.save`:**
  - `order_workflow_drafts` already persists `updatedByUserId` and `updatedAt`.
  - Add additive field `updatedByDisplayName: string | null` (derived from `users.fullName` falling back to `users.email`, or `null` if user deleted) to the returned `DraftView`.
  - No authz, audit, or concurrency changes beyond existing `workflows.manage` + `expectedVersion`.

### 6.3 Single-Phase Clone & Disable Mechanics

- **Client-composed draft mutations saved via existing `orders.admin.workflows.drafts.save`:**
  - **Clone phase:** Clones the selected `WorkflowStage` inside the working draft with a unique generated key (`<key>_copy`, `<key>_copy_2`, …, within 48 chars), label `<customerLabel> (copy)`, and **cleared `statusKeys: []`** (because each status can belong to at most one phase; Zone 3 immediately flags that the cloned phase needs at least one status before publishing). Refused client-side and server-side if `stages.length >= MAX_STAGES`.
  - **Disable / Enable phase:** Toggles `stage.disabled` inside the working draft and triggers validation on save.
  - Because both persist through `orders.admin.workflows.drafts.save`, they automatically inherit `workflows.manage` authz, `expectedVersion` optimistic concurrency, strict Zod validation, and `workflow.draft.changed` auditing with zero new mutation surface.

### 6.4 Version Compare Endpoint (`orders.admin.workflows.compareVersions`)

| Property | Specification |
| --- | --- |
| **Procedure** | `orders.admin.workflows.compareVersions` (tRPC `query`, read-only) |
| **Input** | `z.strictObject({ workflowId: id, fromVersionId: id, toVersionId: id.optional(), toDraftId: id.optional() })` with refinement requiring exactly one of `toVersionId` or `toDraftId`. |
| **Authz** | `adminProcedure.use(requireCapability("workflows.manage"))`. Enforces that `fromVersionId`, `toVersionId`, and `toDraftId` all belong to `workflowId`; otherwise throws `NOT_FOUND` (no cross-workflow enumeration). |
| **Step-up** | Not required (read-only query, matching `versions` and `version`). |
| **Audit event** | None (read-only query, matching `versions` and `version`). |
| **Concurrency** | Read-only snapshot; returns `fromVersionNumber`, `toVersionNumber` (or `toDraftRowVersion`), and deterministic pure-function diff computed by a shared helper (`shared/workflowDiff.ts`). |
| **Output shape** | `{ workflow: { publicId, name }, from: VersionMeta, to: VersionMeta, summary: { phasesAdded, phasesRemoved, phasesChanged, phasesUnchanged, statusesChanged, transitionsChanged }, phases: Array<{ key, status: "added" \| "removed" \| "changed" \| "unchanged", fromLabel?, toLabel?, groupChanges: Array<{ group: 1 \| 3 \| 4 \| 5 \| 6 \| 7 \| 8, fields: Array<{ path, label, before, after }> }> }> }` |

### 6.5 Summary of All Server Endpoints Touched

| Endpoint | Kind | Authz | Step-up | Audit event | Concurrency |
| --- | --- | --- | --- | --- | --- |
| `orders.admin.workflows.drafts.get` | Existing query (additive `updatedByDisplayName`) | `workflows.manage` | No | None | Returns `rowVersion` |
| `orders.admin.workflows.drafts.save` | Existing mutation (accepts `disabled?`, returns `updatedByDisplayName`) | `workflows.manage` | No | `workflow.draft.changed` | Optimistic `expectedVersion` |
| `orders.admin.workflows.drafts.validate` | Existing POST query-mutation (validates `disabled` rules) | `workflows.manage` | No | None | Stateless |
| `orders.admin.workflows.drafts.publish` | Existing mutation (unchanged contract) | `workflows.manage` | **Yes** (`stepUpAt`) | `workflow.changed` | Optimistic `expectedVersion` |
| `orders.admin.workflows.compareVersions` | **New** read-only query | `workflows.manage` + same-workflow ownership check | No | None | Read-only snapshot |

---

## 7. Accessibility Plan (WCAG 2.1 AA)

### 7.1 Landmarks & Focus Order

1. **Logical DOM & Tab order:** Studio Header → Mode Switcher → Zone 1 (`<aside aria-label="Workflow phases">`) → Zone 2 (`<main>` or `<section aria-label="Phase settings">`) → Zone 3 (`<aside aria-label="Validation and preview">`).
2. **Skip links / Zone shortcuts:** Provide a visually hidden (focus-visible) skip link to jump directly from the Phase List to the Phase Editor (`Skip to phase settings`), plus standard landmark navigation.
3. **Validation jump:** Activating any issue in Zone 3 selects the phase, switches to the relevant setting group, and calls `.focus()` on the corresponding input (`issueFieldId`) without trapping focus.

### 7.2 Keyboard Model Across the Three Zones

- **Zone 1 (Phase list):** Implemented as a semantic list with `<button aria-current="true">` for phase selection (not drag-only). Reordering uses explicit **Move up** / **Move down** buttons (with `aria-label="Move <Phase> up"`), keeping focus on the moved control and announcing the new position via a polite live region.
- **Zone 2 (Setting group tabs):** WAI-ARIA Tabs pattern (`role="tablist"`, `role="tab"`, `role="tabpanel"`): `ArrowLeft`/`ArrowRight` (or `ArrowUp`/`ArrowDown` when stacked) moves between visible groups; `Home`/`End` jumps to first/last group; `Tab` moves into the active group panel.
- **Zone 3 (Validation & Preview):** Standard tabs (`Validation`, `Customer preview`). When collapsed on tablet/mobile, opens as a focus-managed drawer (`Escape` closes and returns focus to the trigger button).
- **Version Compare:** Uses semantic `<section>` headings per phase, `<dl>` / `<table>` with `scope="col"` and `scope="row"`, and text labels (`Added`, `Removed`, `Changed`) alongside colour badges so diff state is never conveyed by colour alone.

### 7.3 Responsive / Mobile Collapse & Touch Targets

- **Desktop (`>= 1280px`):** All three zones visible side-by-side (Zone 1 rail + Zone 2 fluid editor + Zone 3 rail).
- **Tablet (`768px–1279px`):** Zone 1 and Zone 2 side-by-side; Zone 3 collapses into a toggleable slide-over drawer opened from the studio header (`Validate` / `Preview` buttons).
- **Mobile (`< 768px`):** Single-column layout: sticky compact header, collapsible phase selector dropdown/drawer at top (replacing Zone 1 rail), Zone 2 setting groups rendered as a scrollable tab bar or accordion, and Zone 3 as a full-height sheet drawer. Zero horizontal overflow at `320px` width.
- **Touch targets:** Every interactive control (phase selector rows, reorder buttons, clone/disable/remove triggers, setting group tabs, header actions) enforces a minimum `44px × 44px` hit target (`min-h-11 min-w-11`).

### 7.4 Reduced Motion & Live Announcements

- Respect `@media (prefers-reduced-motion: reduce)`: disable panel transitions, drawer slides, and smooth-scroll animations (use instant transitions/scroll).
- Polite `aria-live="polite"` status region announces save completion, validation count, phase reorder, phase clone, and phase disable/enable outcomes.

---

## 8. Palette Use & Verified Contrast Pairs (`shared/brand.ts`)

All studio surfaces use tokens from `shared/brand.ts` (mapped through existing Tailwind / CSS custom properties) and satisfy WCAG 2.1 AA (`>= 4.5:1` for normal text, `>= 3.0:1` for large text, icons, and focus indicators).

| UI Role | Foreground Token | Background Token | Contrast Ratio | WCAG 2.1 AA Status |
| --- | --- | --- | ---: | --- |
| Primary headings & body text (light) | `navy` (`#0D1B2A`) | `white` (`#FFFFFF`) | **17.39:1** | Pass (AAA) |
| Secondary / helper text (light) | `grayDark` (`#4A5568`) | `white` (`#FFFFFF`) | **7.53:1** | Pass (AAA) |
| Primary headings on subtle rail surface | `navy` (`#0D1B2A`) | Subtle rail (`#F4F7FA`) | **16.18:1** | Pass (AAA) |
| Secondary text on subtle rail surface | `grayDark` (`#4A5568`) | Subtle rail (`#F4F7FA`) | **7.00:1** | Pass (AAA) |
| Interactive links & active group tab text (light) | `tealDark` (`#1A7A6E`) | `white` (`#FFFFFF`) | **5.18:1** | Pass (AA) |
| Primary CTA button text (Save / Publish) | `white` (`#FFFFFF`) | `tealDark` (`#1A7A6E`) | **5.18:1** | Pass (AA) |
| Active tab text on subtle rail surface | `tealDark` (`#1A7A6E`) | Subtle rail (`#F4F7FA`) | **4.82:1** | Pass (AA) |
| Primary text on dark studio header / dark mode | `white` (`#FFFFFF`) | `navy` (`#0D1B2A`) | **17.39:1** | Pass (AAA) |
| Primary text on raised dark panel | `white` (`#FFFFFF`) | `navyRaised` (`#12263A`) | **15.40:1** | Pass (AAA) |
| Primary text on elevated dark card | `white` (`#FFFFFF`) | `navyElevated` (`#17304A`) | **13.48:1** | Pass (AAA) |
| Accent link / active indicator on dark surface | `tealLight` (`#2EC4B6`) | `navy` (`#0D1B2A`) | **8.02:1** | Pass (AAA) |
| Accent text on raised dark panel | `tealLight` (`#2EC4B6`) | `navyRaised` (`#12263A`) | **7.10:1** | Pass (AAA) |
| Highlight / "Unsaved" badge on dark header | `gold` (`#C9A84C`) | `navy` (`#0D1B2A`) | **7.61:1** | Pass (AAA) |
| Highlight badge text on gold surface | `navy` (`#0D1B2A`) | `gold` (`#C9A84C`) | **7.61:1** | Pass (AAA) |
| Non-text focus ring / active border (light) | `teal` (`#20A090`) | `white` (`#FFFFFF`) | **3.23:1** | Pass (UI / 3:1 only) |

**Explicit guardrails:**
- Do **not** use `teal` (`#20A090`) or `goldDark` (`#A98C36`) for body or label text on `white` (`#FFFFFF`) (both are `3.23:1`, below `4.5:1`); use `tealDark` (`#1A7A6E`, `5.18:1`) or `navy` (`#0D1B2A`, `17.39:1`).
- Diff additions, removals, and changes must pair colour styling with explicit text badges (`Added`, `Removed`, `Changed`) and icons.

---

## 9. Test Plan

All tests use synthetic data (`Zeus Greene`, `RPCUS-ZEUGREE-A1B2C3D4`, `example.test`) and run via `scripts/dev/test.sh`, `scripts/dev/tc.sh`, and `scripts/dev/lint.sh .`.

### 9.1 Shared Pure Unit Tests
- `shared/workflowStages.test.ts`:
  - `disabled: true` accepted on `WorkflowStage`; `STAGE_ALL_DISABLED` rejected; `STAGE_INITIAL_DISABLED` rejected; warning when enabled stage targets a disabled stage.
- `shared/workflowDiff.test.ts` *(new)*:
  - Phase added, phase removed, phase reordered, phase disabled/enabled, field-level changes grouped into Groups 1, 3, 4, 5, 6, 7, 8, and unchanged phases.
  - Format-1/2 definitions (derived stages) diff cleanly without throwing.

### 9.2 Server & Portability Tests
- `server/modules/orders/workflowDesigner.test.ts`:
  - `getDraft` and `saveDraft` return `updatedByDisplayName` and persist `disabled`.
  - `compareVersions` returns expected diff for two published versions and for a draft vs its base version.
  - `compareVersions` rejects cross-workflow version/draft IDs with `NOT_FOUND` and rejects non-`workflows.manage` callers with `FORBIDDEN`.
  - Optimistic concurrency (`expectedVersion` mismatch) still rejects stale saves after clone/disable edits.
- `server/modules/orders/workflowTransfer.test.ts`:
  - Round-trip export/import of a workflow containing a disabled phase preserves `disabled: true` and keeps older packages backward compatible.

### 9.3 Client Studio & Accessibility Tests
- `client/src/features/orders/pages/workflows/workflowStudio.test.tsx` *(new)*:
  - Renders three zones; verifies Group 2 (Ownership) and Turnaround/SLA controls are **absent** (not rendered as placeholders).
  - Verifies every existing `WorkflowStage` field is reachable across the 7 visible groups.
  - Clone phase creates a unique key, clears `statusKeys`, and surfaces the resulting validation issue in Zone 3; disabled at `MAX_STAGES`.
  - Disable/enable phase toggles badge, marks draft dirty, and announces via live region.
  - Clicking a validation issue in Zone 3 switches to the target phase and group and focuses the offending input.
  - Keyboard navigation: arrow-key navigation across setting group tabs, Move up / Move down reorder buttons preserve focus, Escape closes mobile Zone 3 drawer and restores focus.
  - Header displays save state and `updatedByDisplayName`.
- `client/src/features/orders/pages/workflows/workflowCompare.test.tsx` *(new)*:
  - Renders phase-by-phase diff with text labels (`Added`, `Removed`, `Changed`), handles invalid query params gracefully, and preserves deep links on `/admin/workflows/:workflowId/versions`.

### 9.4 Regression Verification
- Existing `workflowTransfer.test.tsx`, `workflowDesigner.test.ts`, and `orders` client/server test suites continue to pass with zero regressions.
