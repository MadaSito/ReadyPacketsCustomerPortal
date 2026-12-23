# Increment 26 — Order Workflow Clean-up Contract (Revision 2.5)

- **Branch:** `feat/increment-26-workflow-cleanup` (cut from `main` `7580adb5`, merged `485a29a1`)
- **Owners:** `client_builder` (contract + designer/customer screens) · `observability_builder` (server, storage/folders, transfer, SIEM/audit)
- **Status:** Revision 2.5 — incorporates lead review (`1`–`12`) and `mfa_security_reviewer` findings (`L-26a`–`L-26k`, `N-26a`–`N-26z`).
- **Database migration required:** **Yes — one additive migration** for W4 (`order_questions`), numbered **`0022_increment_26.sql`** (following `0021_increment_24.sql` from `main`).

---

## W1. Remove a status from a workflow draft in one confirmed action

### Scope and invariants

- **Drafts only:** Removing a status mutates only the open draft definition and canvas layout. Published workflow versions and existing orders are never touched.
- **Server validation stays authoritative:** After cleaning/remapping references in one step, the draft is saved normally via `orders.admin.workflows.drafts.save` and any server validation issues (`TOO_FEW_STATES`, `INITIAL_REQUIRED`, `TERMINAL_REQUIRED`, `STAGE_STATUS_REQUIRED`, etc.) are displayed verbatim.
- **Schema-derived completeness:** Every field in `workflowDefinitionSchema` (`server/modules/orders/workflowTypes.ts`) and `workflowStageSchema` (`shared/workflowStages.ts`) whose value is a status key is listed, inspected, and cleaned/remapped:
  1. `states[i].key` (and `states[i].kind`: if the removed status is the sole `initial` status, the dialog **requires** picking a replacement status and promotes that replacement to `kind: "initial"`).
  2. `transitions[i].from` and `transitions[i].to`.
  3. `acceptanceGates[i].point.stepKey` (when `point !== "order_start"`).
  4. `stages[i].statusKeys[j]`.
  5. `stages[i].stageActions.setStatusKey`.
  6. Canvas layout: `layout.nodes[i].key`.
  - No other fields in `workflowDefinitionSchema` or `workflowStageSchema` hold status keys (`strictObject` on every sub-schema). A dedicated schema-completeness test populates a sentinel status key into every status-key field, runs the remover, and fails if the sentinel survives anywhere in the resulting definition or layout or if any new status-key field is added to the schema without being handled.

### Designer entry points (`WorkflowDesignerPage.tsx`)

All three entry points open the **same** confirmation dialog (`RemoveStatusDialog`):

1. **Statuses wizard (`Statuses` step):** `"Remove"` button on each status card.
2. **Canvas (`Canvas` tab):** Keyboard delete / canvas `onDelete` on a status node and the `"Remove status"` button in the right-hand properties inspector.
3. **Phases tab (`PhasesView`):** When the draft has statuses in `definition.states` that no phase includes in `stages[].statusKeys`, render a `"Statuses not used in any phase"` panel listing each unused status with a `"Remove from workflow"` button.

### Confirmation dialog (`RemoveStatusDialog`)

- Lists every reference to the status being removed:
  - Transitions (`from` / `to`)
  - Phase status memberships (`stages[].statusKeys`, flagging when it is the sole status of a phase)
  - Phase completion actions (`stages[].stageActions.setStatusKey`)
  - Acceptance gates (`acceptanceGates[].point.stepKey`), **explicitly naming each gate and its policy name** (resolved from the policy catalogue, falling back to gate key if unavailable) so the administrator clearly sees which policy acceptance requirement will be removed or remapped.
- Offers two explicit modes when references exist:
  1. **Remove all references** — deletes referencing transitions, removes the status from `stages[].statusKeys`, clears matching `stages[].stageActions.setStatusKey`, and removes referencing `acceptanceGates` (disabled when the removed status is the sole `initial` status or when removing it would leave a phase with zero statuses). When acceptance gates will be deleted, the confirmation copy names every policy whose acceptance gate will be removed.
  2. **Remap references to another status** — administrator selects a replacement status from a picker filtered to choices that keep the draft valid:
     - Excludes the status being removed.
     - Excludes statuses already assigned to a *different* phase if a phase's `statusKeys` references the removed status (a status belongs to one phase only).
     - Excludes `terminal` statuses when any `acceptanceGate` references the removed status (`GATE_STEP_TERMINAL`).
     - On remap: rewrites `transitions` (dropping self-loops, transitions from a `terminal` status, and duplicates), replaces & deduplicates `stages[].statusKeys`, rewrites `stages[].stageActions.setStatusKey`, rewrites `acceptanceGates[].point.stepKey`, and if the removed status was `initial`, promotes the replacement status to `kind: "initial"`.
- If the status has zero references and is not the sole `initial` status, the dialog shows a plain one-step confirmation and removes the status + its canvas layout node.

### Status catalogue page (`AdminWorkflowStatusesPage.tsx`) + server additive field (`L-26d`)

- **Server (`shared/orderStatusCatalog.ts`, `server/modules/orders/statusCatalog.ts`, `statusCatalogRouter.ts`):**
  - Extend `StatusCatalogUsage` additively with:
    ```ts
    blockingDrafts?: Array<{ publicId: string; name: string }>;
    ```
  - **Access control (`L-26d`):** Populate `blockingDrafts` **only** when `includeUsage: true` **and** the caller holds `workflows.manage`. Callers with `orders.read_all` (or any other permission without `workflows.manage`) continue receiving `draftCount` only and `blockingDrafts: undefined`.
- **Client (`AdminWorkflowStatusesPage.tsx`):**
  - Where `Retire` is blocked by open drafts and `usage.blockingDrafts` is present, render each blocking draft name as plain text inside a `<Link to="/admin/workflows/drafts/:publicId">`. Where `blockingDrafts` is absent (non-`workflows.manage` caller), keep the existing count wording.

---

## W2. Larger phase-lock and acceptance controls

Both owner candidates are enlarged (`client/src/ui/phases/AcknowledgementSection.tsx`, `client/src/ui/phases/PhaseForm.tsx`):

1. **Acknowledgement message textarea (`AcknowledgementSection.tsx`):** Increase from `rows={3}` to `rows={6}` with `className="min-h-36 resize-y"` (vertically resizable).
2. **Acceptance fieldset (`PhaseForm.tsx`):** Span full width (`@2xl:col-span-2`), with each radio option rendered as a full-row interactive target (`min-h-11 w-full rounded-[var(--radius-control)] border p-3`, `size-5` radio, visible `focus-within` ring) with visible descriptive text for both options (`"A team member accepts it"` and `"Accepted automatically when submitted"`), stacking cleanly at `320 px` and side-by-side at `@md`.
3. **44 px target audit (`PhaseForm.tsx`):** Ensure every other radio and checkbox in `PhaseForm.tsx` (including `ChoiceCard` customer/team checkboxes, status checkboxes in `"Statuses in this phase"`, and the W4 `"Require an answer"` checkbox) meets `min-h-11` (`44 px`).

---

## W3. Cloning workflows and versions

### Designer and list UI

- **Workflows list (`AdminWorkflowsPage.tsx`):**
  - `"Clone"` button on every workflow card (clones from the workflow's versions, defaulting to the current published version; shows a version picker when the workflow has more than one version).
  - `"Clone"` button on every open draft row (calls `drafts.create` with `from: "copy"` and `copyDraftId`).
- **Versions list (`WorkflowVersionsPage.tsx`) & Version detail (`WorkflowVersionPage.tsx`):**
  - `"Clone as new workflow"` button on **every** version, including the current published version (opens the Clone dialog pre-bound to that `versionPublicId`).
  - Keep `"Restore this version"` (`RestoreVersionButton.tsx`) and make its meaning plain in its label/hint: `"Creates a new draft of this same workflow copied from version N (does not create a separate workflow or publish automatically)."`
- **Clone dialog (shared component):**
  - Prefills `name` as `"<source name> (copy)"` (editable, `1–120` chars).
  - Auto-generates `workflowKey` from the name (editable until manually edited, lowercase `[a-z][a-z0-9_-]*`, validated by server).
  - Shows a version picker when cloning a workflow with more than one version.
  - A clone is **always** a new draft (`workflowId = null`), **never** default, and **never** published by the clone action; on success navigates to `/admin/workflows/drafts/:publicId`.

### Server (`server/modules/orders/workflows.ts`, `workflowsRouter.ts`)

- Extend `orders.admin.workflows.drafts.create` input when `from === "copy"` and `workflowId` is omitted:
  - Add optional `copyDraftId: ulidSchema.optional()`.
  - **`N-26c` validation & parsing:**
    - Reject `copyDraftId` combined with `copyVersionId` (`COPY_SOURCE_CONFLICT`) or with `workflowId` (`COPY_DRAFT_WITH_WORKFLOW`).
    - Preserve `COPY_VERSION_REQUIRED` for existing callers that provide neither `copyVersionId` nor `copyDraftId`.
    - Parse the source draft's stored `definition` through the draft definition schema (`draftDefinitionSchema.parse(...)`) rather than `structuredClone` of raw JSON.
    - Confirmed: `orderWorkflowDrafts` already enforces `uniqueIndex("order_workflow_drafts_key_uq").on(t.workflowKey)` (`server/modules/orders/schema.ts:208`) alongside `order_workflows_key_uq` (`schema.ts:148`), protecting concurrent clones with the same key.
- **Audit & SIEM (`Point 10`):**
  - Reuse `workflow.draft.changed` (`action: "create"`) carrying `source_draft_public_id` or `source_version_public_id` in attributes.
  - Project `source_draft_public_id` and `source_version_public_id` in `server/modules/siem/projection.ts` and document them in `server/modules/siem/catalogue.ts` (covered by `rfc5424.test.ts`).
  - Draft-save and clone audit/SIEM events **never** include question prompt text or definition bodies.

---

## W4. Phase-level workflow questions

### Shared schema (`shared/workflowStages.ts`)

- Add optional `questions?: StageQuestionTemplate[]` on `workflowStageSchema`:
  ```ts
  export const MAX_STAGE_TEMPLATE_QUESTIONS = 20;
  export const STAGE_QUESTION_KEY_REGEX = /^[a-z0-9][a-z0-9_-]{0,47}$/;
  export const STAGE_QUESTION_PROMPT_MAX = 2000;

  export const stageQuestionTemplateSchema = z.strictObject({
    key: z.string().regex(STAGE_QUESTION_KEY_REGEX),
    prompt: stageQuestionPromptSchema, // 1..2000 chars plain text
    required: z.boolean().default(false),
  });
  ```
- **Empty array normalization (`L-26g`):** When the last question is removed from a phase, the client omits the `questions` key completely, and the server normalizes any empty `questions: []` array to absent (`undefined`) on save/import so unchanged or emptied workflows export cleanly as v5 without `questions: []`.
- **Plain text rule (`N-26a`, `L-26i`):** Uses the same normalization rule as `normalizeQuestionText` (`server/modules/orders/questions.ts:26-33`: NFC normalization, CRLF → LF, trim, length `1..2,000`, reject control characters `Cc`) **and for template prompts only**, additionally rejects Unicode bidi override/isolate control characters (`U+202A`–`U+202E`, `U+2066`–`U+2069`). `LRM` (`U+200E`), `RLM` (`U+200F`), and `ALM` (`U+061C`) are never refused anywhere, and `main`'s rule for customer answers and staff ad-hoc prompts is unchanged. Rendered as plain text everywhere, never as HTML.
- **Validation (`validateStages` + transfer import `N-26b`):**
  - At most `20` questions per phase; keys unique within the phase (`STAGE_QUESTION_KEY_DUPLICATE`).
  - If `stage.questions?.length > 0` and `!stage.actions.answerQuestions`, refuse with `STAGE_QUESTIONS_ACTION_OFF` (`"Turn on 'Answer questions' for this phase or remove its phase questions."`).
  - **Untrusted transfer imports (`N-26b`):** Transfer import preview and apply validate `stage.questions` through the exact same `workflowStageSchema` / `validateStages` rules (count, key regex, prompt rule, `answerQuestions` consistency).
- **Storage note (`N-26e`):** Template prompts are stored as plain text in `order_workflow_versions.definition` (administrator configuration, no customer data), whereas materialized order rows in `order_questions.prompt_enc` are field-encrypted with `order_questions.prompt:<publicId>` AAD.

### Designer UI (`client/src/ui/phases/PhaseForm.tsx`)

- Add a `"Questions"` section in `PhaseForm.tsx`:
  - Lists phase questions in order (supports up to 20).
  - Adding the first question automatically turns on `stage.actions.answerQuestions = true` (server still enforces `STAGE_QUESTIONS_ACTION_OFF` if toggled off while questions remain).
  - Each question row provides:
    - Editable plain-text prompt `<Textarea>` (`1–2,000` chars with live character counter).
    - `"Require an answer before the customer continues"` checkbox (`min-h-11`).
    - Keyboard-accessible **Move up** / **Move down** buttons (disabled at bounds) and **Remove** button.
    - **Stable key (`Point 7`):** Generated automatically when the question is added (`q_<short-slug-or-counter>`, guaranteed unique within the phase), **never changes when the prompt is edited**, and is shown **read-only** inside a collapsed `"Advanced"` `<details>` disclosure (not an editable input).
  - Rendered as plain text everywhere.

### Database migration & downgrade (`Point 11`)

- **One additive migration**, `migrations/0022_increment_26.sql` (after `0021_increment_24` on `main`; increment 25 takes `0023` when it merges):
  - `ALTER TABLE order_questions ADD COLUMN template_key VARCHAR(48) NULL;`
  - `ALTER TABLE order_questions MODIFY COLUMN asked_by_user_id BIGINT UNSIGNED NULL;`
  - `CREATE UNIQUE INDEX order_questions_template_uq ON order_questions (order_id, workflow_version_id, stage_key, template_key);`
    (In MySQL/InnoDB, multiple `NULL` values in `template_key` do not collide, so ad-hoc staff questions with `template_key = NULL` are unaffected.)
- **Downgrade behaviour:** Fully additive. An older release ignores the new `template_key` column, and `questions.ts:80` already uses `leftJoin(askActor, eq(questions.askedByUserId, askActor.id))`, reading rows with `asked_by_user_id = NULL` cleanly (`askedByPublicId: null`).
- **Increment 24 portable column lists:** Verified on `origin/feat/increment-24-portable-selection-config` and `server/modules/portable/API.md:61` that `phase-workspace` (`order_questions`, `order_question_answers`, `order_stage_progress`, etc.) is excluded from portable export; no Increment 24 column-list change is required.
- **Increment 25 factory-reset manifest:** Verified on `origin/feat/increment-25-factory-reset` (`server/modules/factoryReset/manifest.ts:162,306`) that `order_questions` is already in `class: "REMOVE"` and no new table is added. Making `asked_by_user_id` nullable does not change deletion order (`order_question_answers` → `order_questions` → `orders`); `assurance_builder` confirms when this lands after increment 25.

### Runtime application, idempotency, caps, atomicity, and consumers

- **When applied (`L-26f`):** One shared helper `applyPhaseTemplatesInTx(orderId, tx)` called inside the order-locked transaction from:
  1. **Every order-creation route** (checkout, staff-created, invoice/manual, portable import commit, and any other caller that inserts into `orders`), applying templates for the order's current phase **only when that phase is in a working state (`open` or `reopened`)** — completed, canceled, and locked orders receive nothing. An order created or imported in a locked or non-working phase receives that phase's templates when a later transition reopens it or makes it current (item 2 below; `N-26j`). A server test enumerates every route that inserts into `orders` (including the locked/non-working case) and fails if any route creates an order without calling `applyPhaseTemplatesInTx`.
  2. **Every status transition that makes a format-3 phase current.**
- **Atomicity & duplicate handling (`Point 6`, `L-26b`, `N-26f`):**
  - **No `INSERT IGNORE`.** Insert each template row inside the order-locked transaction; catch **only** MySQL duplicate-key error (`errno === 1062` / `code === "ER_DUP_ENTRY"`) **whose error message names `order_questions_template_uq`** and treat it as "already applied" (`skipped += 1`). Any other error — including a `1062` collision on `public_id` or any foreign-key/truncation/encryption error — aborts and rolls back the entire transition with a clear error.
  - Concurrent transitions into the same phase serialize on the order row lock and are additionally guarded by `order_questions_template_uq`; retries are idempotent and never create duplicates.
- **Re-pinning & portable import (`Point 2`):**
  - Verified in production code (`server/modules/orders/orderService.ts:411`, `server/modules/orders/portable.ts:511`): orders are **never** re-pinned to a different `workflowVersionId` after creation. Existing orders stay bound to their pinned workflow version and do not change when new workflow versions are published.
  - Because `phase-workspace` (`order_questions`) is excluded from portable transfer (`server/modules/portable/API.md:61`), an imported order arrives with zero `order_questions` rows and receives its pinned workflow's template questions once when each phase becomes current. If a future increment exports `order_questions`, it must export `template_key` additively (older bundles default to `NULL`) and preserve `order_questions_template_uq` idempotency.
  - **Chosen mechanism:** Per-row unique index `order_questions_template_uq (order_id, workflow_version_id, stage_key, template_key)` (rather than only a per-phase boolean marker), because it also preserves withdrawn template rows (`withdrawn_at IS NOT NULL` still occupies the unique slot so a withdrawn template question is never re-added on reopen) and enforces uniqueness at the database layer under concurrency.
- **Per-phase question cap (`L-26c`):**
  - Template questions always apply (schema limit `20` per phase) and never fail a transition.
  - The existing `MAX_STAGE_QUESTIONS = 40` cap in `orders.questions.ask` applies to **staff ad-hoc questions only** (`template_key IS NULL`, including withdrawn ad-hoc questions).
  - Resulting maximum per phase is **60** (`20` workflow templates + `40` staff ad-hoc). Staff and customer question lists must render up to 60 items cleanly without layout issues.
- **Required answers (`Point 5`, `N-26h`):**
  - Already enforced server-side by `assertStageQuestionsAnswered(orderId, workflowVersionId, stageKey, tx)` (`server/modules/orders/questions.ts:48-52`), called from both `stages.ts:536` (phase submit) and `orderService.ts:1471,2278` (customer status exit). Because template rows are stored in `order_questions` with `required = q.required`, this existing server rule enforces required template answers automatically.
  - **Scope (`N-26h`):** As today, `"required"` gates **customer submission and customer status exits** — it does not block staff transitions. The designer hint next to the checkbox states this in plain words (`"Required questions must be answered by the customer before they can submit this phase; staff can still move the order."`).
- **Notifications (`Point 4`):**
  - Applying template questions sends **zero** per-question emails, push messages, or in-app notifications (even when 20 questions are applied at once). Customers receive only the normal transition notification (at most one notice for the status/phase change, if configured on the transition).
- **Nullable `asked_by_user_id` consumers & API shape (`Point 3`, `L-26e`):**
  - Audited every consumer of `asked_by_user_id` / `askedByUserId` across `server/`, `shared/`, and `client/`:
    - `server/modules/orders/questions.ts:71,80,111` (the sole reader): already `leftJoin`s `users`.
    - No notifications, mail templates, reports, audit formatters, or portable export/import jobs read `asked_by_user_id`.
    - `orders.questions.withdraw` continues recording `withdrawnByUserId: principal.userId` (unchanged).
  - **API shape (`StaffQuestion`):**
    - Add `askedBy: { kind: "workflow" } | { kind: "staff"; publicId: string | null }` and `templateKey: string | null` (retaining `askedByPublicId: string | null` for backward compatibility).
    - `CustomerQuestion` continues omitting asker identity (`askedBy` / `askedByPublicId` are never sent to customers, so customer UI never shows an empty asker).
  - **Client wording:**
    - Staff question list (`PhaseConsoleWork.tsx`): shows `"Workflow"` badge/label when `askedBy.kind === "workflow"` (and `"Team"` / existing metadata when `askedBy.kind === "staff"`).
    - Customer question list (`StageQuestions.tsx`): shows the prompt, required indicator, and answer box cleanly without any empty asker text.
- **Audit & SIEM:**
  - Emit one `order.questions.phase_applied` event (`category: "business"`, `actor_role: "system"`, `attributes: { stage_key, workflow_version_number }`, `safeCounts: { applied, skipped }`, zero prompt text or customer data), registered in `audit/envelope.ts`, `siem/projection.ts`, `siem/catalogue.ts`, and `rfc5424.test.ts`.
  - Only emit when `applied > 0` (or with accurate `applied`/`skipped` counts where `applied` counts only rows actually inserted).

---

## C1. Customer `"Upload a response"` button

### Server shared predicate (`Point 8`, `N-26d`)

- In `server/modules/orders/stages.ts`, extract **one shared pure predicate** `canActorUploadStageDocument(projection, stage, index, actorIsStaff, hasWriteGrant)` used by **both**:
  1. `resolveStageForUpload` (upload admission at `stages.ts:942-948`), and
  2. `buildWorkspace` to compute `StageWorkspaceStage.canUploadDocument: boolean`.
- For customer callers, `canUploadDocument` is `true` **if and only if**:
  - Not a read-only grant (actor has write access to the order),
  - `!projection.canceled`,
  - `index === projection.currentIndex`,
  - `workingStates.has(state)` (`"open"` or `"reopened"`),
  - `!projection.lockedKeys.has(stage.key)` (locked phases remain administrator-only), and
  - `stage.actions.uploadDocuments === true` (for derived format 1/2 workflows, follows the exact same derived upload permission rule used by `resolveStageForUpload`).
- Staff/admin callers receive `canUploadDocument: false` on the customer-action flag (staff use the console upload panel, unaffected).
- The client **never** computes upload permission locally; it gates solely on `stage.canUploadDocument === true`.

### Customer UI (`WaitingScreen.tsx`, `PhaseWizard.tsx`, `CustomerPhaseWizard.tsx`, `OrderDetailView.tsx`)

- **Chosen UX pattern (`Point 8`):** **Inline phase upload panel** (scrolls/focuses directly to the phase's existing upload panel inside the current phase view and opens/activates it, rather than duplicating a second modal uploader), keeping the exact same policy acceptance gates, file type/size limits, and upload handler.
- Render an `"Upload a response"` button:
  1. Inside the `"Your decision is needed"` box (`WaitingScreen.tsx`) when `stage.canUploadDocument === true`.
  2. Inside the `"Changes requested"` box (`PhaseWizard.tsx` / `CustomerPhaseWizard.tsx`) when the phase is open or reopened **and** `stage.canUploadDocument === true`.
- Hide the button whenever `stage.canUploadDocument !== true` or the phase is locked.
- Upon upload completion, invalidate the phase/order file queries so the uploaded file appears in the phase's file list immediately.

---

## S1. Per-phase SharePoint / order folder creation switches

### Shared schema (`shared/orderStageFileSync.ts`) — `L-26a`

- Add two **optional** boolean fields with **no schema `.default(...)`** to `stageFoldersSchema`:
  ```ts
  createDocuments: z.boolean().optional(),
  createAudio: z.boolean().optional(),
  ```
- **Helper at point of use:** Export `stageCreatesDocumentsFolder(folders)` (`folders.createDocuments !== false`) and `stageCreatesAudioFolder(folders)` (`folders.createAudio !== false`).
- **Storage & export hygiene (`L-26a`, `N-26g`):**
  - Never write `createDocuments: true` or `createAudio: true` into stored definitions or transfer exports; omit the key when `true` and store/export it **only** when `false`.
  - **Server enforcement (`N-26g`):** `drafts.save` and transfer import strip `createDocuments: true` and `createAudio: true` before storing, so stored definitions carry the keys only when `false` regardless of what a client sends.
  - Existing workflow definitions parse and re-serialize byte-for-byte identically; `packageDigest`, draft-vs-version equality, and v5 exports of untouched workflows remain unchanged.
  - Bump workflow transfer format to `TRANSFER_FORMAT_VERSION_CLEANUP = 6` **only** when an exported workflow contains non-empty `stage.questions` or `createDocuments === false` / `createAudio === false`.

### Server folder planner (`server/modules/storage/orderFolders.ts`)

- When planning upfront order folders:
  - Include a phase's Document folder only when `stageCreatesDocumentsFolder(stage.folders)` is `true`.
  - Include a phase's Audio folder only when `stageCreatesAudioFolder(stage.folders)` is `true`.
  - **Zero-phase-folder anchor guarantee:** If every phase has both switches off and the admin Default folders list is empty, the order root folder is still created as the anchor so folder provisioning never fails.
  - **Lazy creation:** When a file is later uploaded/copied into a phase whose upfront folder switch was `false`, `ensureFolderPath` creates the folder on demand.
  - **Never deletes:** Toggling a switch off never deletes existing folders on existing orders.
- **Admin Default folders combination (administrator-facing sentence):**
  > "Admin Default folders are always created for each new order alongside any phase Document or Audio folders whose switch is turned on; turning a phase switch off skips creating that phase folder up front, creates it automatically if a file is later uploaded there, and never deletes existing folders."

### Designer UI (`client/src/features/storage/phaseSlots.tsx`)

- Next to `Document folder`: `<Switch>` labeled `"Create the Document folder for each order"` (`stageCreatesDocumentsFolder(value.folders)`). Turning off writes `createDocuments: false`; turning on omits the key (`undefined`).
- Next to `Audio folder`: `<Switch>` labeled `"Create the Audio folder for each order"` (`stageCreatesAudioFolder(value.folders)`). Turning off writes `createAudio: false`; turning on omits the key (`undefined`).
- Include the one-sentence Default folders explanation in `PHASE_FOLDERS_CREATED_HINT`.

---

## Reviewer notes disposition (`N-26a`–`N-26e`)

| Note | Disposition | Details |
| :--- | :--- | :--- |
| `N-26a` | **Accepted** | Use `normalizeQuestionText` rules + reject bidi controls (`U+202A`–`U+202E`, `U+2066`–`U+2069`); render strictly as text, never HTML. |
| `N-26b` | **Accepted** | Transfer import preview and apply validate `stage.questions` through the exact same `workflowStageSchema` / `validateStages` rules. |
| `N-26c` | **Accepted** | Distinct error codes for `copyDraftId` with `workflowId` or `copyVersionId`; keep `COPY_VERSION_REQUIRED`; parse source draft through draft schema; confirmed `order_workflow_drafts_key_uq` exists. |
| `N-26d` | **Accepted** | Single shared `canActorUploadStageDocument` predicate used by both `resolveStageForUpload` and `buildWorkspace`; typo `canUploadDocuments` fixed to `canUploadDocument`. |
| `N-26e` | **Accepted** | Order row lock + `order_questions_template_uq` guarantee concurrency/reopen safety; documented that template prompts are plain-text admin config while `order_questions.prompt_enc` is encrypted. |
| `N-26f` | **Accepted** | Treat errno `1062` as "already applied" only when the error names `order_questions_template_uq`; any other duplicate key (e.g. `public_id`) fails the transition. |
| `N-26g` | **Accepted** | Server strips `createDocuments: true` and `createAudio: true` on `drafts.save` and transfer import so stored definitions only ever carry `false`. |
| `N-26h` | **Accepted** | Documented that required template questions gate customer submit/exit (not staff actions), with plain-language hint in the designer. |
| `N-26i` | **Accepted** | `workflow.draft.changed` audit event carries `safeCounts.acceptance_gates_removed` (count only) when acceptance gates are removed on draft save. |
| `N-26j` | **Accepted** | An order created or imported in a locked or non-working phase receives that phase's templates when a later transition reopens it or makes it current (tested in the creation-route test). |
| `N-26k` | **Accepted** | `safeCounts.acceptance_gates_removed` in `workflow.draft.changed` is computed on the server by comparing the stored draft definition (or base version) against the saved definition — never from a client-supplied count. |
| `L-26g` | **Accepted** | Removing the last phase question omits the `questions` key on the client and normalizes empty `questions: []` to absent on the server so v5 exports never carry `questions: []`. |
| `N-26m` | **Accepted** | Aligned W3 copy reason codes across server and contract to `COPY_SOURCE_CONFLICT` (both `copyVersionId` and `copyDraftId`) and `COPY_DRAFT_WITH_WORKFLOW` (`copyDraftId` with `workflowId`). |
| `N-26n` | **Accepted** | Aligned `stageQuestionTemplateSchema.required` default to `false` across schema, client, and contract. |
| `L-26i` | **Accepted** | Bidi refusal (`U+202A`–`U+202E`, `U+2066`–`U+2069`) applies to template prompts only; `LRM`, `RLM`, and `ALM` are never refused anywhere, and `main`'s rule for customer answers and staff ad-hoc prompts is unchanged. |
| `L-26j` | **Accepted** | Route-level tests cover transition into a templated phase, portable import of an order in a templated phase, `stages.review` with changes requested, and `stages.reopen` on the current phase (each asserting rows and one `phase_applied` event). |
| `L-26k` | **Accepted** | Single `insertOrderRowInTx` helper performs the `orders` insert and calls template application, used by both `orderService` and portable import, enforced by a single-writer test across `server/` and `scripts/`. |
| `N-26r` | **Accepted** | `main` (`cd42b6e2`) merged into `feat/increment-26-workflow-cleanup` (`778ebdb6`); migration renumbering deferred until increment 24 reaches `main`. |
| `N-26s` | **Accepted** | `crypto` and `audit` are required in `StageRuntimeDeps`; no silent skip. |
| `N-26t` | **Accepted** | Terminal and canceled states are decided by state `kind` or the model's canceled projection, never by a substring of the status key. |
| `N-26u` | **Accepted** | Added explanatory comment on template application order/guards. |
| `N-26v` | **Accepted** | `order.questions.phase_applied` keeps actor role `system` and carries a `trigger` attribute (`create`, `import`, `transition`, `reopen`, `review`); correlation ID ties it to the acting user. |
| `N-26w` | **Accepted** | One shared strip function; corrected the "without markup" message and docstring. |
| `N-26x` | **Accepted as is** | Documented as accepted as is in the contract. |
| `N-26y` | **Accepted** | `canceled: boolean` is required on `ApplyPhaseTemplatesInput` and `InsertOrderRowInput`; every call site (`orderService`, `portable`, `stageRuntime`, `stages.review`, `stages.reopen`) passes the same `isCanceledStatus` classification that blocks uploads (`stages.ts:209`), so a non-terminal status classified as `canceled` in the status catalogue receives no templates. |
| `N-26z` | **Accepted as recorded** | Known limit of the `L-26k` static scan test: it catches literal `.insert(orders)`, aliased imports of `orders`, and raw SQL `INSERT`/`REPLACE INTO orders` across `server/` and `scripts/`, but cannot statically detect dynamic table references, runtime-constructed SQL strings, or stored procedures; code review remains the secondary guard. |
| `L-A2` | **Follow-up after Inc 26** | Pre-existing on `main`: `workflowTransferService.ts` emits a 64-hex `digest` attribute on `workflow.exported`, `workflow.import_previewed` and `workflow.imported`, which `server/modules/audit/envelope.ts` drops because only `*_sha256` and `*_hash` keys are exempted from the high-entropy secret filter. Tracked as a separate small PR after Increment 26 merges (with its own security reviewer read and SIEM projection test); not changed in PR #80. |

---

## Tests required before merge

Each test is written to fail if the corresponding behaviour is removed.

- **W1 (Status removal & catalogue draft links):**
  - `client/src/features/orders/pages/workflows/workflows.test.tsx`:
    - Schema-completeness test: sentinel status key placed in every status-key field of `WorkflowDefinition` + layout; remover leaves zero occurrences (and fails if a new status-key field is not handled).
    - Remove vs Remap dialog tests from Statuses wizard, Canvas, and Phases unused-statuses strip; initial-status removal requires replacement and promotes it; acceptance-gate deletion names the policy in confirmation copy; replacement picker excludes taken-by-other-phase and terminal (when gate references status).
    - `AdminWorkflowStatusesPage`: links blocking drafts to `/admin/workflows/drafts/:publicId` when `blockingDrafts` is present and falls back to count when absent.
  - `server/modules/orders/statusCatalog.test.ts`:
    - `includeUsage: true` returns `blockingDrafts` for `workflows.manage` caller and omits `blockingDrafts` (keeping `draftCount`) for `orders.read_all` caller.
- **W2 (Larger acceptance controls & 44 px targets):**
  - `client/src/ui/phases/PhaseForm.test.tsx` (or `client/src/features/orders/pages/workflows/workflows.test.tsx`):
    - Acknowledgement textarea has `rows >= 6` and `resize-y`.
    - Acceptance fieldset spans full width, both radios have descriptive text and `min-h-11` (`44 px`) label targets, and all checkboxes/radios in `PhaseForm` meet `min-h-11`; 0 axe violations.
- **W3 (Clone workflows & versions):**
  - `server/modules/orders/workflowDesigner.test.ts`:
    - `drafts.create` with `copyDraftId` clones an open draft as a new non-default draft; rejects `copyDraftId` + `workflowId` and `copyDraftId` + `copyVersionId`; preserves `COPY_VERSION_REQUIRED`; parses source draft via schema.
  - `server/modules/siem/rfc5424.test.ts`:
    - `workflow.draft.changed` SIEM projection includes `source_draft_public_id` / `source_version_public_id` and never includes question prompt text.
  - `client/src/features/orders/pages/workflows/workflows.test.tsx`:
    - Clone button on workflow cards, open draft rows, and all versions including current; Clone dialog prefills `"<name> (copy)"`, editable key, version picker when > 1 version; `"Restore this version"` plain hint present.
- **W4 (Phase workflow questions):**
  - `server/modules/orders/questions.test.ts`:
    - Template application on phase entry (format 3): idempotent across reopen/re-entry, concurrent transitions into the same phase, and retries; withdrawn template question is never re-added; non-1062 DB error rolls back the transition atomically; 20 template questions apply with 0 per-question notifications; 20 templates + 40 ad-hoc cap (60 total) allowed while 41st ad-hoc refused; `assertStageQuestionsAnswered` blocks submit when a required template question is unanswered; `StaffQuestion` exposes `askedBy: { kind: "workflow" }` and `CustomerQuestion` omits asker; `order.questions.phase_applied` audit emitted with accurate `applied`/`skipped` counts and no prompt text.
  - `server/modules/orders/workflowTransfer.test.ts`:
    - Untrusted transfer import rejects invalid `stage.questions` (> 20, bad key, bidi control, `answerQuestions: false`); v6 emitted only when used.
  - `server/modules/siem/rfc5424.test.ts`:
    - `order.questions.phase_applied` registered and projects only safe counts/keys.
  - `client/src/ui/phases/PhaseForm.test.tsx` & `client/src/features/orders/stages/phaseWork.test.tsx`:
    - Designer add/edit/reorder/remove questions; first question turns on `answerQuestions`; key auto-generated, immutable on prompt edit, read-only under `"Advanced"`; staff view renders `"Workflow"` for workflow-applied questions; customer view renders cleanly with no empty asker; 60 questions render without layout breakage.
- **C1 (Customer `"Upload a response"`):**
  - `server/modules/orders/stages.test.ts`:
    - Parity test across format 3 and derived formats 1/2 (`open`, `reopened`, `locked`, `completed`, `future`, `canceled`, staff view, read-only grant, `uploadDocuments: false`): `buildWorkspace` `canUploadDocument` matches `resolveStageForUpload` admission in every case.
  - `client/src/features/orders/stages/customerWizard.test.tsx`:
    - `"Upload a response"` shown in `"Your decision is needed"` and unlocked `"Changes requested"` iff `stage.canUploadDocument === true`; hidden when `false` or locked; clicking focuses/opens inline phase upload panel and newly uploaded file appears in the phase file list immediately.
- **S1 (Per-phase folder switches):**
  - `server/modules/orders/folderPlan.test.ts` & `server/modules/orders/workflowTransfer.test.ts`:
    - Stored-fixture test: existing workflow definition parses & re-serializes byte-identically, `packageDigest` and v5 export unchanged, `orderFolderPlanHash` unchanged.
    - Zero-phase-folder anchor test on every order creation/provisioning route; lazy creation on later file copy; turning switches off never deletes existing folders; admin Default folders continue applying.
  - `client/src/features/orders/pages/workflows/workflows.test.tsx`:
    - Per-phase switches render next to Document/Audio folder fields, default ON (key omitted), turning OFF sets `false`, turning back ON omits the key.

---

## Assumptions put to the owner

1. **W2:** Because the original highlight screenshots did not arrive, both candidate controls are enlarged (the Acknowledgement message textarea to 6 vertically resizable rows and the Acceptance fieldset to full width with >= 44 px row targets and descriptive text).
2. **C1:** Both unlocked customer feedback boxes (`"Your decision is needed"` and `"Changes requested"` when open or reopened) receive the `"Upload a response"` button, opening/focusing the inline phase upload panel when `canUploadDocument` is true.
3. **W4:** Phase workflow questions are plain free-text only (no new question types in this increment) and are applied automatically once when that phase becomes current on an order.
4. **S1:** The administrator Default folders list continues to apply to every new order alongside any per-phase Document/Audio folders whose switch is turned on.
5. **Versioning:** Existing orders keep their pinned workflow version and are never retroactively altered by newly published versions or workflow clones.

---

## Quality, accessibility, and verification gates

- **Responsive:** Every new/updated screen and dialog verified at `320 px`, `768 px`, and `1280 px` with zero horizontal overflow.
- **Accessibility:** Keyboard-only operation, visible focus indicators, proper labels and live regions, minimum `44 px` (`min-h-11`) interactive targets on updated controls, and `0` axe violations.
- **Server authority:** Client displays server validation issues verbatim and gates `"Upload a response"` strictly on `stage.canUploadDocument`.
- **Checks before every push:** `scripts/dev/tc.sh` and whole-repo `scripts/dev/lint.sh .` clean (`EXIT 0`), one heavy command at a time across peers, single `Co-authored-by` trailer, plain push (no force push).
