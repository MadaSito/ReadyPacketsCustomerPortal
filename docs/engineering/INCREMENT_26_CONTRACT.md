# Increment 26 contract — order workflow clean-up

Status: revision 1, design contract awaiting review (`mfa_security_reviewer`) and server alignment (`observability_builder`).

Branch: `feat/increment-26-workflow-cleanup`, cut from `main` `7580adb5`.
Owners: `client_builder` (contract and screens), `observability_builder` (server and shared schema changes).

This increment improves workflow administration and customer phase feedback across six areas: one-step status removal (`W1`), larger phase-lock and acceptance controls (`W2`), workflow and version cloning (`W3`), phase-level workflow questions (`W4`), customer response upload from feedback/decision notices (`C1`), and per-phase folder creation switches (`S1`).

All examples in this document are synthetic.

## Database migration summary

**One database migration is required (for `W4` only).** Do not assign a migration number yet (`0021` and `0022` are reserved by increments 24 and 25); `observability_builder` will assign the next free sequential migration number before merge.

- `W1`, `W2`, `W3`, `C1`, and `S1` require **no** database migration. Their new fields are either additive DTO fields or JSON properties inside workflow definitions with backward-compatible defaults.
- `W4` requires altering `order_questions` (`server/modules/orders/questionsSchema.ts`):
  1. Add nullable `template_key VARCHAR(48) NULL` to record the workflow phase question key when a question was created from a workflow phase template (staff ad-hoc questions keep `template_key = NULL`).
  2. Add unique index `order_questions_template_uq (order_id, workflow_version_id, stage_key, template_key)`. Because MySQL treats `NULL` values as distinct in unique indexes, staff ad-hoc questions never collide, while template questions are strictly idempotent per `(order, pinned workflow version, phase, template key)` even under concurrent transitions and even after staff withdraw a question (the withdrawn row remains in `order_questions` with `withdrawn_at IS NOT NULL`, preventing re-insertion).
  3. Alter `asked_by_user_id` to be nullable (`NULL` for workflow-applied template questions, non-null for staff-assigned questions) while preserving the existing foreign key `oq_asker_fk` to `users.id`.

## W1 — One-step status removal from a draft (and catalogue links)

### Current behaviour (`7580adb5`)

- In the designer, `removeState` (`client/src/features/orders/pages/workflows/model.ts:170-179`) deletes the state, its transitions, and its canvas position, but leaves dangling references in `definition.stages[].statusKeys`, `definition.stages[].stageActions.setStatusKey`, and `definition.acceptanceGates[].point.stepKey`.
- On the Phases tab (`WorkflowDesignerPage.tsx:404-476`), unchecking a status removes it from that phase's `statusKeys` only; it stays in `definition.states` with no removal action on the tab.
- On the Status catalogue page (`/admin/workflows/statuses`), `StatusCatalogUsage` (`shared/orderStatusCatalog.ts:122-126`) exposes only `draftCount`, so a disabled `Retire` button cannot tell the administrator which drafts block retirement or link to them.

### Contract

1. **Drafts only:** Removing a status applies only to open workflow drafts. Published versions and existing orders are never modified.
2. **Entry points in the designer:**
   - **Statuses wizard tab** (`WorkflowDesignerPage.tsx`): `Remove` button on each status row opens the confirmation dialog.
   - **Canvas tab** (`WorkflowDesignerPage.tsx`): `Remove status` button and canvas delete action for a node open the same confirmation dialog.
   - **Phases tab** (`WorkflowDesignerPage.tsx`): statuses in `definition.states` that are not assigned to any phase (`stages[].statusKeys`) are listed in an "Unused statuses in this workflow" strip with a `Remove from workflow` button per unused status that opens the same confirmation dialog.
3. **Single confirmation dialog (`RemoveStatusDialog`):**
   - Lists every reference to the target status key in the current draft:
     - Transitions (`from` or `to`)
     - Phases (`stages[].statusKeys`)
     - Phase actions (`stages[].stageActions.setStatusKey`)
     - Acceptance gates (`acceptanceGates[].point.stepKey`)
   - Offers two choices when references exist (or direct confirm when none exist):
     - **Remove references** (deletes affected transitions, removes the key from `statusKeys`, clears `stageActions.setStatusKey`, removes affected acceptance gates).
     - **Replace with another status** (select picker): remaps transitions, `statusKeys`, `stageActions.setStatusKey`, and `acceptanceGates[].point.stepKey` to the chosen replacement status, deduplicating transitions (and dropping self-transitions `from === to`) and deduplicating `statusKeys`.
   - **Replacement picker filtering:** The picker excludes the status being removed and filters out choices that would violate structural rules:
     - If any phase contains the removed status, exclude statuses already owned by a *different* phase (`STAGE_STATUS_SHARED`).
     - If any acceptance gate targets the removed status, exclude `terminal` statuses (`GATE_STEP_TERMINAL`).
     - If no valid replacement exists, the dialog explains why and leaves **Remove references** selected.
   - All selected cleanups apply atomically in one client draft update. The server's `drafts.save` validation remains the sole authority on draft validity; any returned server issues are displayed as-is.
4. **Status catalogue (`/admin/workflows/statuses`) — additive server DTO field:**
   - `observability_builder` adds `blockingDrafts?: Array<{ publicId: string; name: string }>` to `StatusCatalogUsage` (`shared/orderStatusCatalog.ts`) populated when `includeUsage: true` in `server/modules/orders/statusCatalog.ts` (capped to a safe display limit, e.g. 20, ordered deterministically by draft `id`).
   - On `AdminWorkflowStatusesPage.tsx`, when `draftCount > 0`, the Usage column (and the `Retire` action's accessible description) names the blocking drafts as links to `/admin/workflows/drafts/:publicId` (e.g., `Draft: Sample workflow`), with "+ N more" if truncated.
   - No other server change is required for `W1`.

## W2 — Larger phase-lock and acceptance controls (and 44 px targets)

### Contract

Because both candidate controls may be affected by cramped sizing, both are enlarged while remaining overflow-free at `320 px`, `768 px`, and `1280 px`:

1. **Acknowledgement message textarea** (`client/src/ui/phases/AcknowledgementSection.tsx:127-134`):
   - Increase `rows` from `3` to `6`, add `min-h-36 resize-y` (retaining `w-full min-w-0` so it never overflows `320 px`).
2. **Acceptance fieldset** (`client/src/ui/phases/PhaseForm.tsx:246-288`):
   - Span full width across the top grid (`@2xl:col-span-2`).
   - Render each option (`A team member accepts it`, `Accepted automatically when submitted`) as a full-row interactive label card (`min-h-11`, `w-full`, `p-3`, rounded border, highlighted border/background when checked, visible focus ring) with a larger `size-5` radio indicator and short descriptive subtext explaining what happens on customer submit.
   - Stack vertically on narrow viewports (`320 px`) and lay out in 2 columns at `@md:grid-cols-2`.
3. **44 px target audit across `PhaseForm.tsx` and `AcknowledgementSection.tsx`:**
   - Audit every `<input type="radio">`, `<Checkbox>`, `<RadioGroup>`, and interactive toggle inside `PhaseForm.tsx` and `AcknowledgementSection.tsx` (status checkboxes, customer action choice cards, admin task choice cards, acknowledgement source radio group, signature mode radio group).
   - Ensure every interactive radio/checkbox label has at least `min-h-11` (`44 px`) touch/click height, clear focus-visible outline, and wraps cleanly without horizontal scroll at `320 px`.

## W3 — Cloning workflows and versions

### Contract

1. **Invariants:**
   - A clone **always** creates an unpublished workflow draft.
   - A clone is **never** marked as the default workflow and is **never** published by the clone action.
   - `workflowKey` uniqueness remains enforced by the server across both `order_workflows` and `order_workflow_drafts` (`WORKFLOW_KEY_TAKEN`).
   - Cloning carries over the source's `definition` (statuses, transitions, phases, policy references, stage actions, folder/sync settings, questions) and `layout`. Any stale policy or target references surface through standard designer validation on save/publish.
2. **Server change (`observability_builder`):**
   - Extend `orders.admin.workflows.drafts.create` (`server/modules/orders/workflows.ts:306-381`, router schema in `server/modules/orders/router.ts`) to accept optional `copyDraftId` (ULID) when `from === "copy"` and `workflowId` is omitted:
     - Exactly one of `copyVersionId` or `copyDraftId` must be provided when `from === "copy"` and `workflowId` is absent (`COPY_SOURCE_REQUIRED` / `COPY_SOURCE_AMBIGUOUS` validation error if neither or both are supplied).
     - When `copyDraftId` is supplied, `workflowId` must be omitted (cloning a draft always targets a new workflow with `workflowKey` and `name`, same unique-key check across `order_workflows` and `order_workflow_drafts`). Loads the open draft by `publicId` (`WORKFLOW_DRAFT_NOT_FOUND` if missing), deep-clones its `definition` and `layout`, and creates a new-workflow draft (`workflowId = null`, `baseVersionId = null`).
     - Same capability (`workflows.manage`) and step-up rules as today. Audit event `workflow.draft.changed` (`action: "create"`) carries `source_draft_public_id` or `source_version_public_id` (counts/IDs only, no definition content).
3. **Client entry points:**
   - **Workflow cards** (`AdminWorkflowsPage.tsx`): add a `Clone` button on every published workflow card.
   - **Open draft rows** (`AdminWorkflowsPage.tsx`): add a `Clone` button on every draft row (for both new-workflow drafts and new-version drafts), calling `drafts.create({ from: "copy", copyDraftId: draft.publicId, workflowKey, name })`.
   - **Versions list** (`WorkflowVersionsPage.tsx`) and **Version detail page** (`WorkflowVersionPage.tsx`):
     - Add a `Clone as new workflow` button on **every** version, including the current version (`isCurrent === true`).
     - Keep `Restore this version` for non-current versions (`RestoreVersionButton.tsx`) and make its meaning explicit in its accessible label/hint: creates a new draft of *this same workflow* copied from the earlier version (and continues to handle `WORKFLOW_DRAFT_EXISTS` cleanly).
4. **Shared `CloneWorkflowDialog`:**
   - Prefills `Name` with `<sourceName> (copy)` (trimmed to max 120 chars).
   - Auto-generates an editable, unique `Key` using `keyFromLabel` against existing workflow and draft keys.
   - When opened from a workflow card whose workflow has more than one published version (fetched via `orders.admin.workflows.versions`), shows a `Version to clone` `<Select>` defaulting to the current published version. When opened from a specific version or an open draft, the source is fixed and stated in the dialog description.
   - On success, invalidates workflow/draft queries and navigates to `/admin/workflows/drafts/:draftId`.

## W4 — Phase questions in the workflow designer

### Shared schema (`shared/workflowStages.ts`)

Add optional `questions` to `workflowStageSchema`:

```ts
export const MAX_STAGE_TEMPLATE_QUESTIONS = 20;
export const STAGE_QUESTION_PROMPT_MAX = 2_000;
export const stageQuestionKeySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);

export const stageQuestionTemplateSchema = z.strictObject({
  key: stageQuestionKeySchema,
  prompt: z.string().trim().min(1).max(STAGE_QUESTION_PROMPT_MAX),
  required: z.boolean().default(false),
});
```

- `questions`: `z.array(stageQuestionTemplateSchema).max(MAX_STAGE_TEMPLATE_QUESTIONS).optional()` on `workflowStageSchema` (array order is display and creation order).
- Existing published definitions without `questions` parse identically (omitted / empty).

### Validation rules (`shared/workflowStages.ts`, `server/modules/orders/workflowDesign.ts`, `workflowTransfer.ts`)

- Question `key` must be unique within a phase (`STAGE_QUESTION_KEY_DUPLICATE`).
- Question `prompt` must be plain text, 1–2,000 characters after NFC normalization and trimming, containing no HTML or disallowed control characters (same rule as `normalizeQuestionText` in `server/modules/orders/questions.ts:26-33`; `STAGE_QUESTION_PROMPT_INVALID`). Rendered as plain text everywhere (never HTML or Markdown).
- **Interaction with `actions.answerQuestions` (chosen rule):**
  - In the designer (`PhaseForm.tsx`), adding the first question to a phase automatically sets `stage.actions.answerQuestions = true` and announces this in a polite live region.
  - On the server (`validateStages` / `validateDraftStages`), if `(stage.questions?.length ?? 0) > 0 && !stage.actions.answerQuestions`, report error `STAGE_QUESTIONS_ACTION_OFF` at `stages.<index>.questions`: `"Turn on “Answer questions” for this phase, or remove its questions."` This guarantees that unchecking `Answer questions` later or sending a direct API payload cannot publish unreachable questions.

### Server runtime behaviour (`observability_builder`)

- **When applied:** Whenever an order enters a format-3 phase (on order creation when the initial phase has questions, and on any status/stage transition that makes a phase current), apply that phase's `stage.questions` from the order's **pinned** `workflowVersionId` inside the same database transaction (holding the order row lock).
- **Idempotency & withdrawal preservation:**
  - For each template question in phase order, insert into `order_questions` with `(order_id, workflow_version_id, stage_key, template_key = q.key, prompt_enc = encrypt(q.prompt, promptAad(publicId)), required = q.required, asked_by_user_id = NULL, asked_at = now)` using an idempotent insert (`INSERT IGNORE` / no-op on duplicate key) keyed on `(order_id, workflow_version_id, stage_key, template_key)`.
  - If a row with that `(order_id, workflow_version_id, stage_key, template_key)` already exists — **including if `withdrawn_at IS NOT NULL`** — do nothing. Thus template questions are never duplicated on reopen/status bounce and never re-added after staff withdraw one.
  - Existing orders stay bound to their pinned workflow version and are never retroactively mutated when a newer workflow version is published.
  - Staff `Assign question` (`orders.questions.ask`) and `Withdraw` (`orders.questions.withdraw`) on individual orders continue working unchanged (ad-hoc questions store `template_key = NULL` and `asked_by_user_id = principal.userId`).
  - No new question types are introduced in this increment (plain text prompt and plain text answer only).
  - `questions.list` / `questions.customerList` already use `leftJoin` on `askActor` (`questions.ts:80`), returning `askedByPublicId: null` cleanly for system-applied questions.
- **Audit & SIEM (`observability_builder`):**
  - Emit `order.questions.phase_applied` (`category: "order"`, `actor_role: "system"`, `attributes: { stage_key, workflow_version_number }`, `safeCounts: { applied, skipped }`, no prompt text or customer data), registered in `audit/envelope.ts`, `siem/projection.ts`, `siem/catalogue.ts`, and `rfc5424.test.ts`.
- **Workflow transfer format:**
  - Bump to `TRANSFER_FORMAT_VERSION_CLEANUP = 6`, emitted **only** when an exported workflow uses non-empty `stage.questions` or `createDocuments === false` / `createAudio === false`, so v1–v5 files without them continue to import cleanly and older installs refuse v6 cleanly. Portable business-record export of `order_questions` is unchanged.

### Designer UI (`client/src/ui/phases/PhaseForm.tsx`)

- Add a `Questions` region in `PhaseForm.tsx`:
  - List of configured phase questions in order, each with:
    - Editable plain-text prompt `<Textarea>` (`1–2,000` chars with character counter).
    - `"Require an answer before the customer continues"` checkbox (`min-h-11`).
    - Editable stable key `<Input>` (auto-generated on add from prompt or `question_<n>`, lowercase `[a-z0-9][a-z0-9_-]{0,47}`, monospace).
    - Move up / Move down buttons (keyboard-accessible reordering, disabled at bounds) and Remove button.
  - `Add question` button (disabled at 20 questions with clear count text `N of 20 questions`).
  - Adding the first question automatically enables `actions.answerQuestions`.

## C1 — Customer "Upload a response" in feedback and decision boxes

### Server change (`observability_builder`)

- Add `canUploadDocument: boolean` to `StageWorkspaceStage` (`server/modules/orders/stages.ts:58-85`), computed inside `buildWorkspace` (`stages.ts:398-430`) using the **exact same server predicate** enforced by upload admission (`stages.ts:942-948`):
  - **Format 3:** `true` if and only if: viewer is the customer owner (`!staff && owner`), `index === projection.currentIndex`, `!orderLockedNow`, `!projection.canceled`, `workingStates.has(state)` (`"open"` or `"reopened"`), `!locked`, and `stage.actions.uploadDocuments === true`.
  - **Derived formats 1/2:** `owner && !projection.canceled && !orderLockedNow && current && workingStates.has(state)`.
  - `false` in all other cases (including when the phase is locked, completed, future, staff view, read-only grant, or `uploadDocuments` is off).
- No change to upload admission rules: `STAGE_LOCKED` remains enforced when a phase is locked (administrator-only reopen).

### Client UI (`WaitingScreen.tsx`, `PhaseWizard.tsx`, `CustomerPhaseWizard.tsx`)

- The client reads **only** `stage.canUploadDocument` from the server workspace payload; it never computes upload eligibility on the client.
- When `stage.canUploadDocument === true`:
  1. In `<WaitingScreen kind="status_action">` (`"Your decision is needed"`): render an `"Upload a response"` button inside the callout.
  2. In the `"Changes requested"` `<Callout tone="warning">` (`PhaseWizard.tsx:488-496`): render an `"Upload a response"` button inside the callout.
- Clicking `"Upload a response"` opens an accessible dialog (or expandable inline panel) containing `<PhaseUploadPanel orderId={orderId} stageKey={stage.key} intent="document" onChanged={...} />`, reusing the existing agreement gates, file rules, and governance checks.
- On upload completion, `onChanged` invalidates `orders.stages.workspace`, `orders.requirements.forOrder`, and `files.list`, so the uploaded file appears in the phase's file list immediately.
- When the phase is locked (`stage.canUploadDocument === false`), neither box shows `"Upload a response"`, and the locked-phase messaging and administrator-only reopen flow remain unchanged.

## S1 — Per-phase SharePoint / order folder creation switches

### Shared schema (`shared/orderStageFileSync.ts`)

Extend `stageFoldersSchema` with two backward-compatible booleans defaulting to `true`:

```ts
export const stageFoldersSchema = z.strictObject({
  documents: folder.default(DEFAULT_STAGE_FOLDERS.documents),
  audio: folder.default(DEFAULT_STAGE_FOLDERS.audio),
  createDocuments: z.boolean().default(true),
  createAudio: z.boolean().default(true),
}).default({
  ...DEFAULT_STAGE_FOLDERS,
  createDocuments: true,
  createAudio: true,
});
```

- Existing published definitions and drafts omit `createDocuments` and `createAudio`, which default to `true`, preserving identical `resolveOrderFolderPlan` paths and identical `orderFolderPlanHash` with zero migration.

### Server behaviour (`observability_builder`)

- When `createDocuments === false` or `createAudio === false`, that kind's phase folder is omitted from `resolveOrderFolderPlan` (Route A `order_files`, `order_folders`, and Route B `phase_files`). If a file is later copied to that phase/kind, `graphDrive.ts:521` / `storage/index.ts:641-644` creates the folder lazily on upload as today.
- **Zero-phase-folder anchor guarantee:** Even when every phase folder is switched off, the order's anchor folder remains included in the plan on every active route so "Find SharePoint folder" continues to work.
- Admin Default folders (`/admin/storage/order-folders`) still append below the order anchor as today. Additive only: nothing is ever deleted, renamed, or moved in Microsoft 365; applies only to orders created on workflow versions published after the change. No separate audit event is emitted for folder switches.

### Designer UI (`client/src/features/storage/phaseSlots.tsx`)

- Next to the `Document folder` field, render a `<Switch>` labeled `"Create the Document folder for each order"` bound to `value.folders.createDocuments ?? true`.
- Next to the `Audio folder` field, render a `<Switch>` labeled `"Create the Audio folder for each order"` bound to `value.folders.createAudio ?? true`.
- Update `PHASE_FOLDERS_CREATED_HINT` to explain that each folder is created up front for new orders when its switch is turned on, and folders are never deleted.

## Quality, accessibility, and verification gates

- **Responsive:** Every new/updated screen and dialog tested at `320 px`, `768 px`, and `1280 px` with zero horizontal overflow.
- **Accessibility:** Keyboard-only operation, visible focus indicators, proper labels and live regions, minimum `44 px` (`min-h-11`) interactive targets on updated controls, and `0` axe violations.
- **Server authority:** Client displays server validation issues verbatim and gates `"Upload a response"` strictly on `stage.canUploadDocuments`.
- **Tests:** Client and server tests covering each requirement (`W1`–`W4`, `C1`, `S1`) written so each test fails if the behaviour is removed.
- **Checks before every push:** `scripts/dev/tc.sh` and whole-repo `scripts/dev/lint.sh .` clean (`EXIT 0`), one heavy command at a time across peers, single `Co-authored-by` trailer, plain push (no force push).
