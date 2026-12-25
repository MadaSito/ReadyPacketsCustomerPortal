# Workflow & Order Management Programme Map

- **Baseline audited:** `main` at `485a29a13ff82e1dc6c42ec8dd4a09ca07f87cd9` (includes Increment 24).
- **In-flight PRs inspected (at the time of the audit; both have since merged, see Programme Status):**
  - PR #78 (`feat/increment-25-factory-reset`, head `49f604c7`) — Factory reset + `preview.backupsNotice`.
  - PR #80 (`feat/increment-26-workflow-cleanup`, head `4bbd92b9`) — Plain-text phase question templates, SharePoint folder opt-out toggles (`createDocuments` / `createAudio`), and UI cleanup.
- **Security prerequisites folded in:** Reviewed against `main` `485a29a1` by the security reviewer for Sections 7, 9, 10, 13, and 16.
- **Scope:** Read-only engineering inventory and increment plan; no production code changes are made here.

## Programme Status (as of `main` `14d51ec4`)

The requirement tables below record the audit of `main` `485a29a1`. They were not re-audited for this update, so an
entry may describe a gap that a merged increment has since closed. The status of each increment is:

| Increment | Status |
| --- | --- |
| 25 — Factory reset | Merged to `main` via PR #78; follow-ups merged via PR #102. |
| 26 — Order workflow clean-up | Merged to `main` via PR #80. |
| 27 — Administrator workflow studio | Merged to `main` via PR #87. |
| 28 — Customer order workspace & dashboard | Merged to `main` via PR #112 (`14d51ec4`; contract merged earlier via PR #85). |
| 29–36 | Not started. |

The rows and plans for merged increments below (for example Increment 27 in the Early UI Placement Assessment and
the increment table) are kept as the plan of record; they are not rewritten to describe what was built.


---

## Status Legend

- **Implemented:** Present in `main` (or the cited in-flight PR) and satisfies the requirement end-to-end.
- **Partial:** Core foundation exists in the codebase, with specific sub-requirements still needed.
- **Missing:** No backing implementation exists yet.
- **Conflicts:** Current behaviour or an earlier owner/engineering decision diverges from the guide; resolved under **Lead Rulings (2026-12-23)**.

### Counts Summary

| Scope | Implemented | Partial | Missing | Conflicts | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Guide requirements (`G2.1`–`G19.5`) | 23 | 31 | 16 | 6 | 76 |
| Acceptance rows (`F01`–`F18`) | 1 | 11 | 2 | 4 | 18 |
| **Combined** | **24** | **42** | **18** | **10** | **94** |

---

## Requirement-to-Module Map (Sections 2–19)

### Section 2: Studio & Portal UI

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G2.1 | Single brand palette (`shared/brand.ts`), high-contrast readable typography, dark/light consistency, and WCAG 2.1 AA compliance | Implemented | `shared/brand.ts`; `client/src/ui/` (SkipLink, `aria-live` Toast, 44 px touch targets, `prefers-reduced-motion`); `client/src/ui/ui.test.tsx` | Palette and baseline accessibility controls exist across the client; every new studio/workspace screen must maintain AA contrast and keyboard coverage. |
| G2.2 | Responsive three-zone admin workflow studio (phase rail, center editor, right validation/preview panel) with header showing save state and last editor | Partial | `client/src/features/orders/pages/workflows/WorkflowDesignerPage.tsx` (Phases/Statuses/Canvas/Rules/Review tabs, dirty badge, Publish dialog); `client/src/ui/phases/PhaseEditor.tsx` | Currently uses a single-column phase list + long scrolling form rather than a three-zone studio; lacks contextual side preview/validation rail and last-editor header metadata. |
| G2.3 | Phase editor structured into eight functional setting groups (Content, Ownership, Questions/Tasks, Gates, Actions, Progress/Turnaround, Upload Governance, Folders/Sync) | Partial | `client/src/ui/phases/PhaseForm.tsx`; PR #80 `PhaseQuestionsSection.tsx` | Existing phase fields cover six of the eight groups in one continuous form; Ownership and Turnaround/SLA have no backing model yet and stay hidden until Increments 30 and 31. |
| G2.4 | Live summary badges in the studio header (disabled/invalid count, validation jump-to-field, customer preview, effective limits readout) | Partial | `WorkflowDesignerPage.tsx:311` (`IssueList`, `publishBlockers`, `issueFieldId`); `client/src/features/storage/phaseSlots.tsx` (resolved folder preview) | Validation issue list and folder-path preview exist; missing phase-level customer preview pane and inherited-vs-phase governance summary. |
| G2.5 | Responsive mobile/tablet admin usability without horizontal overflow or drag-only interactions | Implemented | `client/src/ui/phases/PhaseEditor.tsx` (Move up/down buttons); `client/src/ui/DataTable.tsx` (`hideOnMobile` / stacked cards) | Button-driven reordering and responsive layouts already work; must be preserved in the three-zone studio collapse. |
| G2.6 | Always-visible six-panel customer order workspace (summary, active phase tasks, files, messages, Q&A, activity) with prominent next step | Conflicts | `client/src/features/orders/pages/CustomerOrderLayout.tsx:100-142` (collapsible "Order details" disclosure; `/activity` redirects to `notes`); `client/src/features/orders/routes.tsx:50-54` | Increment 08 D6 placed Overview/Files/Messages/Notes behind a collapsible disclosure and redirected `/activity` to notes; resolved by Lead Ruling R8. |
| G2.7 | Customer dashboard showing clear order cards, next required step, due/overdue indicators, and uncluttered layout | Partial | `client/src/features/orders/pages/CustomerDashboardPage.tsx`; `client/src/features/orders/pages/OrdersListPage.tsx` | Customer dashboard and order cards exist; missing SLA due/overdue indicators, assigned-staff summaries, and estimated-progress labels. |

### Section 3: Workflow & Phase Lifecycle

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G3.1 | Versioned workflow templates with immutable published revisions; existing orders stay bound to their starting version | Implemented | `server/db/schema/orders.ts` (`order_workflows`, `order_workflow_versions`, `order_workflow_drafts`, `orders.workflowVersionId`); `server/modules/orders/workflows.ts` | Fully implemented; publishing creates an immutable version row and existing orders stay pinned. |
| G3.2 | Ten built-in phase states plus admin-defined custom phase states with clear visual badges | Partial | `shared/workflowStages.ts:42` (`STAGE_RUN_STATES`: `open`, `submitted`, `in_review`, `accepted`, `reopened`); `shared/orderStatusCatalog.ts` | Five runtime phase states plus custom workflow statuses exist; missing first-class `waiting on customer`, `on hold`, `changes requested`, and `locked`/`ready` states (lands in Increment 31). |
| G3.3 | Decoupled order status vs phase status with documented derivation rules | Conflicts | `shared/workflowStages.ts:178` (`stage.statusKeys`); `server/modules/orders/stages.ts` (`stageIndexOfStatus`) | Currently each workflow status belongs to at most one phase so `order.statusKey` determines the active phase; resolved additively by Lead Ruling R1. |
| G3.4 | Pre-publish validation catching missing dependencies, unreachable phases, uncontrolled loops, and invalid transitions | Implemented | `server/modules/orders/workflowDesign.ts` (`validateDraft`, `toPublishable`); `shared/workflowStages.ts:213-258` (`validateStages`, `stageCustomerCompletionUnreachable`) | Server-side graph and stage validation already blocks publishing invalid drafts; extend with `disabled` rules in Increment 27 and dependency checks in later increments. |
| G3.5 | Immutable phase keys once referenced by any published version or historical order | Partial | `shared/workflowStages.ts:48-52` (`stageKeySchema`); `server/modules/orders/workflows.ts` | Keys are validated for format and uniqueness within a draft, but server validation does not yet block renaming a phase key that was already published on an earlier version of the same workflow. |
| G3.6 | Server-side enforcement of authorization, gate checks, concurrency, and audit evidence on every transition | Implemented | `server/modules/orders/service.ts` (`transition`, optimistic `version`); `server/modules/orders/stages.ts`; `server/modules/orders/policy.ts` | Authoritative server-side checks, optimistic locking, and audit recording exist on all current transitions. |

### Section 4: Staff Pools & Responsibility

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G4.1 | Configurable staff pools with role eligibility, availability flags, active-order capacity ceilings, and deterministic round-robin or least-load selection | Missing | `server/db/schema/identity.ts` (`users.role`: `admin \| staff \| customer` only); no pool tables | No staff pool schema, allocation cursor, or capacity enforcement exists yet (Increment 30). |
| G4.2 | Atomic pool assignment on order creation with Unassigned fallback and admin alert when no member is eligible | Missing | `server/modules/orders/service.ts` (`create` has no `assignedStaffId`) | Needs `orders.assigned_staff_id`, transactional pool selector, and Unassigned admin notification (Increment 30). |
| G4.3 | Audited manual staff reassignment with mandatory reason and full assignment timeline | Missing | No `order_staff_assignments` table or reassignment endpoint | Needs assignment history table, reassignment endpoint with reason, and audit trail (Increment 30). |
| G4.4 | Staff visibility scoped to assigned or explicitly granted orders; customers restricted to own/granted orders; admins see all in scope | Conflicts | `server/modules/orders/policy.ts:160-161` (staff with `orders.read_all` read all live orders); `server/modules/orders/sharing.ts` (grants) | Customer isolation and explicit grants exist, but `orders.read_all` currently grants staff broad read access; resolved by Lead Ruling R5. |
| G4.5 | Per-phase responsible actor and optional co-reviewer rules enforced on phase mutations | Missing | `shared/workflowStages.ts:192` (`adminTasks` only; no per-phase owner/co-reviewer model) | Needs per-phase owner/co-reviewer schema and mutation authorization checks (Increment 30). |

### Section 5: Business Calendar & Turnaround SLAs

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G5.1 | Organization timezone, weekly working-hours schedule, and recurring/one-off holiday calendar | Missing | `server/modules/platform/` (general settings only; no calendar/holiday tables) | Needs business calendar and holiday settings + pure business-time arithmetic (Increment 31). |
| G5.2 | Per-phase turnaround targets (hours or business days) with configurable clock start trigger | Missing | No turnaround fields on `WorkflowStage` or SLA clock tables | Needs phase SLA target fields and `order_stage_slas` persistence (Increment 31). |
| G5.3 | Automatic SLA clock pause/resume when a phase waits on customer or enters hold, plus deduplicated warning and overdue alerts | Missing | `server/modules/notifications/` (deduplication helpers exist; no SLA clock worker) | Needs SLA pause/resume hooks tied to additive phase states and scheduled warning/overdue notifications (Increment 31). |
| G5.4 | Audited per-order due-date override by authorized staff/admins with reason | Missing | No `order_stage_sla_overrides` table or endpoint | Needs override endpoint, reason validation, and audit record (Increment 31). |

### Section 6: Progress Tracking & Scheduled Updates

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G6.1 | Explicit progress modes (`verified`, `manual`, `estimated`) distinguishing verified completion from customer display percentage | Partial | `shared/workflowStages.ts:148-151,196` (`weight`, `stageActions.completion` fixed/range + `delayMinutes`); `server/modules/orders/stages.ts` | Weighted progress and one-shot fixed/range completion targets exist; lacks explicit mode enum and separate verified-vs-display storage (Increment 33). |
| G6.2 | Recurring delayed progress updates with interval, jitter, ceiling below 100%, max run count, and freeze on hold/waiting | Partial | `server/modules/jobs/` (persistent job runner); `shared/workflowStages.ts:147` (`delayMinutes` single delay only) | Job infrastructure exists; lacks recurring schedule config, jitter, ceiling enforcement below 100%, hold-state freeze, and restart-safe persistence (Increment 33). |
| G6.3 | Customer UI clearly labels estimated progress so it is never mistaken for verified phase completion | Missing | `client/src/features/orders/pages/CustomerOrderLayout.tsx` (single progress bar without mode badge) | Needs explicit "Estimated" labelling and gate-completion separation (Increment 33). |

### Section 7: Phase Automations & Integration Centers

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G7.1 | Phase action triggers across lifecycle points (entry, submission, approval, exit, expiry, manual staff trigger, delayed schedule) | Partial | `shared/workflowStages.ts:156-162` (`stageActions`: email, status, completion, webhook, dashboard alert); `server/modules/orders/stageActions.ts` | Current triggers fire on phase transitions/submissions; lacks expiry, manual staff trigger, and recurring delayed dispatch (Increment 34). |
| G7.2 | Managed Outbound API Center with SSRF-pinned egress, encrypted credentials, and typed payload mapping | Partial | `server/modules/webhooks/` (`fetchPinned`, HMAC signing, delivery logs, secret vault); no general API Center mapping table | SSRF pinning (`fetchPinned`) and encrypted secrets exist for webhooks; needs Outbound API Center connections, typed mapping, and sensitivity filtering (Increment 34). |
| G7.3 | Internal Task Center and Automation Task dispatch with durable execution receipts | Missing | `server/modules/jobs/` (durable job queue exists; no `internal_tasks` table or Task Center UI) | Needs Internal Task Center schema/UI and Automation Task execution receipts (Increment 34). |
| G7.4 | Blocking vs non-blocking action gates with persisted transition requests (no DB transaction held open across network calls) | Partial | `server/modules/orders/stageActions.ts` (non-blocking post-commit dispatch only) | Blocking action gates require a persisted `order_transition_requests` state machine that re-checks authz, version, and gates before final commit (Increment 34; see Security Prerequisites). |
| G7.5 | Payload sensitivity classification preventing accidental export of secrets or restricted file content | Partial | `server/modules/audit/redact.ts`; `server/modules/webhooks/` (curated webhook payloads) | Webhook payloads are currently curated manually; generalized API Center mappings need an explicit sensitivity classifier (Increment 34). |

### Section 8: Phase Task Types

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G8.1 | Configurable customer task types per phase (questions, documents, Word editing, browser-recorded and uploaded audio, submission, policy/note gate) | Implemented | `shared/workflowStages.ts:23,165-171` (`STAGE_ACTION_KEYS`, `stageActionsEnabledSchema`); `client/src/features/orders/pages/customerOrder/` | All customer task toggles are modeled and rendered in the customer phase workspace. |
| G8.2 | Configurable internal staff/admin tasks per phase (team document upload, question assignment, submission review, automation run) | Implemented | `shared/workflowStages.ts:29,192` (`STAGE_ADMIN_TASKS`, `adminTasks`); `client/src/features/orders/pages/staffOrder/` | All four internal task types are modeled and surfaced on staff order screens; expanded Task Center integration lands in Increment 34. |

### Section 9: Audio & Document Intake

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G9.1 | Browser audio recording with live timer, pause/resume, playback check, duration cap, and original WebM preservation | Implemented | `client/src/features/orders/components/AudioRecorder.tsx`; `server/modules/files/audio.ts` | Browser recording, timer, preview, duration checks, and original preservation are implemented. |
| G9.2 | Pre-recorded audio upload supporting standard formats with server-side format/duration inspection and MP3 conversion | Partial | `server/modules/files/audio.ts` (FFmpeg under `prlimit`); `server/modules/files/classification.ts` | Core audio validation and conversion exist; needs stronger FFmpeg worker isolation (dedicated unprivileged sandbox, no network, read-only input) in Increment 29. |
| G9.3 | Document upload with magic-byte sniffing, extension/MIME verification, size ceilings, and safe download headers | Implemented | `server/modules/files/classification.ts`; `server/modules/files/index.ts` (`Content-Disposition: attachment`, `nosniff`, UUID storage keys) | File sniffing, safe naming, and download protections are implemented on `main`. |
| G9.4 | Malware scanning and persistent quarantine holding unverified files out of downloads, archives, and external sync | Partial | `server/modules/files/index.ts:148,807-818` (optional `FileScanProvider` port; defaults to `not_configured`); `server/modules/files/storage.ts:11` (`quarantine` namespace) | Needs fail-closed scanning when a scanner is configured plus an explicit admin-acknowledged unscanned deployment mode when none is installed, and a persisted `scan_state` on `order_files` excluding quarantined files from reads/archives/sync (Increment 29). |

### Section 10: Upload Limits & Governance

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G10.1 | Platform-wide defaults and ceilings for document/audio counts, byte sizes, and audio durations | Implemented | `server/modules/files/governance.ts`; `server/modules/platform/` (file settings) | Platform defaults and ceilings exist and are editable by administrators. |
| G10.2 | Per-phase and per-task override ceilings resolved as the tightest active constraint | Implemented | `shared/workflowStages.ts:72-80` (`stageGovernanceSchema`); `server/modules/files/governance.ts` | Tightest-of-platform-and-phase ceiling resolution is implemented; Increment 27 adds a read-only effective-limit readout in Group 7. |
| G10.3 | Concurrency-safe quota enforcement preventing parallel uploads from exceeding the final remaining slot or duration budget | Partial | `server/modules/files/index.ts` (checks count/duration before commit without a reservation lock) | Race window exists on simultaneous last-slot uploads; needs per-order+phase lock + transactional `order_upload_reservations` table and concurrency test (Increment 29). |
| G10.4 | Honest client and server error messages showing remaining slots, size limits, and duration limits | Implemented | `server/modules/files/governance.ts`; `client/src/features/orders/components/` | Validation errors surface clear, privacy-safe limit explanations. |

### Section 11: Typed Questions & Answer Artifacts

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G11.1 | Reusable typed question library (short/long text, single/multi choice, number, date, yes/no) snapshotted per workflow version | Conflicts | PR #80 `shared/workflowStages.ts` (`stageQuestionTemplateSchema`: plain-text prompt + `required` boolean, max 40 per phase) | Increment 26 ships plain-text phase templates; reusable typed library + lossless migration of Inc 26 templates lands in Increment 32 per Lead Ruling R2. |
| G11.2 | Customer answer drafts distinct from immutable numbered submission versions with server-side validation | Missing | `server/modules/orders/questions.ts` (thread-style Q&A messages only; no typed drafts or versioned submissions) | Needs `order_question_submissions` draft/version lifecycle and respondent authz (Increment 32). |
| G11.3 | Deterministic server-side UTF-8 `.txt` Q&A artifact with SHA-256 digest, customer vs internal visibility split, and SharePoint sync | Missing | No `.txt` Q&A artifact generator or SharePoint `Answers` subpath sync | Needs deterministic generator, SHA-256 digest, audience-filtered downloads, and `{phase_key}/Answers/...` SharePoint sync (Increment 32). |

### Section 12: SharePoint Folder Routing & Sync

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G12.1 | Portal stays authoritative; controlled one-way copies to M365 beneath frozen customer/order roots unaffected by later renames | Implemented | `server/modules/storage/managedFileSync.ts:129-142` (`decodeFrozenRoot`, `managedRootAad`); `server/modules/storage/orderCustomerRef.ts`; `server/modules/storage/orderFolders.ts` | Implemented and enforced on `main`. |
| G12.2 | Per-phase folder templates and destination slots (`Originals`, `Conversion staging`, `Intake delivery` / `Do not transfer`) plus separate subpaths for recorded audio, uploaded audio, documents, and Q&A text | Partial | `shared/orderStageFileSync.ts:4-25` (`DEFAULT_STAGE_FOLDERS`: `{phase_key}/Docs`, `{phase_key}/Audio`; `stageFileSyncSchema`) | Main five folder/slot controls exist on `main`; separate subpaths for recorded vs uploaded audio and Q&A answers land in Increment 32. |
| G12.3 | Idempotent pre-creation of switched-on phase folders when an order is saved (even if empty) and protection from routine deletion/rename | Partial | `shared/orderFolderPlan.ts:1-100`; `server/modules/storage/orderFolders.ts:34-53` (`ENSURE_ORDER_FOLDERS_JOB`); PR #80 `shared/orderFolderPlan.ts` (`createFolders?: { documents?: boolean; audio?: boolean }`) | Per Lead Ruling R3, only workflow-enabled folders are created; idempotent creation and deletion protection apply to switched-on folders. Distinct audio/Q&A subpaths arrive in Increment 32. |
| G12.4 | Allowlisted path tokens, rejection of traversal/absolute/encoded/reserved segments, pre-save resolved preview, and zero raw customer input in paths | Implemented | `shared/orderFileFolder.ts` (`isStageOrderFileFolderTemplate`, `safeOrderFileFolderValue`); `shared/orderFolderTemplate.ts`; `client/src/features/storage/phaseSlots.tsx` | Validated server-side and client-side with live resolved preview. |
| G12.5 | Approved M365 connection/site/drive/folder discovery, audience-segregated destinations, hash/size sync tracking, and non-destructive retries | Implemented | `server/modules/sharepoint/service.ts`; `server/modules/storage/adapters/graphDrive.ts`; `server/modules/storage/managedFileSync.ts:61-142`; `server/modules/storage/copyLog.ts` | Implemented on `main`; verify audience validation when Q&A `.txt` artifacts are added in Increment 32. |

### Section 13: Customer Word Document Editing

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G13.1 | True `.docx` editing adapter (self-hosted or separately configured M365) without lossy HTML round-trips, with honest unconfigured state | Conflicts | `client/src/features/docedit/` (`mammoth` -> TipTap -> `docx` browser round-trip with feature warning) | Per Lead Ruling R7, current browser editing remains as-is until the owner selects a real `.docx` editor component (Increment 35, unscheduled). |
| G13.2 | Server-side OOXML inspection rejecting macro-enabled parts, embedded scripts, and unsafe external XML relationships | Partial | `server/modules/files/classification.ts:384` (ZIP envelope & basic OOXML check) | Lacks bounded XML-relationship and active-content validator; moved into Increment 29 (upload security hardening) per Lead Ruling R7. |
| G13.3 | Short-lived server-issued editing sessions scoped to actor, order, phase, file, and base revision, revoked on lock/completion | Missing | No `document_editor_sessions` table or callback broker | Lands in Increment 35 alongside the chosen `.docx` editor adapter. |
| G13.4 | Revision preservation on save plus conflict-draft capture when a stale base revision is submitted | Partial | `server/modules/files/index.ts:1037-1107` (versioned file revisions exist; no conflict-draft branch) | Revision chains exist; conflict-draft preservation lands in Increment 35. |

### Section 14: Transition Gates & Compliance Evidence

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G14.1 | Composable phase-completion gates (questions, files, recordings, staff review, blocking actions, customer submit, policy/note gate) | Partial | `server/modules/orders/stages.ts`; `shared/workflowStages.ts:183-195` | Core submission, acknowledgement, payment, and review gates exist; blocking action gates and typed-question gates arrive in Increments 32–34. |
| G14.2 | Distinct Policy vs Manual-Note vs Both gates separating Acceptance from Acknowledgement response modes with version-bound evidence | Conflicts | `shared/workflowStages.ts:87-107` (`stageAcknowledgementSchema`: `source: "message" \| "policy" \| "both"`, `signatureMode`) | Currently models a single acknowledgement block without separate acceptance/acknowledgement modes or lifecycle states; resolved additively by Lead Ruling R6 (Increment 33). |
| G14.3 | Challenge-bound responses preventing stale or replayed submissions from satisfying a newer gate version | Partial | `server/modules/policies/` (policy version binding on acceptance); `server/modules/orders/stages.ts` | Policy version binding exists; needs server-issued challenge tokens and versioned manual-note binding (Increment 33). |
| G14.4 | Audited non-mandatory exception path where authorized admins can record a justified waiver without bypassing mandatory legal gates | Missing | No gate-waiver endpoint or exception audit type | Lands in Increment 33 alongside additive gate lifecycle states. |

### Section 15: Cloning, Version History & Restoration

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G15.1 | Clone a whole workflow or individual phases with fresh safe identifiers and clean status reassignment | Partial | `server/modules/orders/workflows.ts:314-326` (copy whole published version into new draft); no single-phase clone | Whole-workflow copy exists; single-phase clone lands in Increment 27. |
| G15.2 | Phase-by-phase version diff comparing any two published versions or an active draft against its base version | Missing | `client/src/features/orders/pages/workflows/WorkflowVersionsPage.tsx` (lists versions only; no diff view) | Lands in Increment 27 (`orders.admin.workflows.compareVersions` + Compare view). |
| G15.3 | Safe version restoration creating a new draft from an older published revision without mutating historical orders | Implemented | `server/modules/orders/workflows.ts:390-445` (`restoreVersion`); `RestoreVersionButton.tsx` | Implemented on `main`; restoring creates a new draft that re-validates before publishing. |
| G15.4 | Authorized dry-run migration plan for moving an active order onto a newer workflow version without losing answers, files, or evidence | Missing | No active-order workflow migration service | Lands in Increment 36. |

### Section 16: Activity Feeds, Audit Center & SIEM

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G16.1 | Hash-chained tamper-evident audit records carrying actor, correlation ID, installation scope, resource, and outcome | Implemented | `server/modules/audit/` (`record`, hash chain, correlation ID, `installationId`); confirmed single-installation per Lead Ruling R4 | Implemented on `main`. |
| G16.2 | Privileged audit-read logging alongside existing audit-export logging | Partial | `server/modules/audit/` (`audit.export.*` logged; ordinary `audit.read` queries not yet logged) | Needs `audit.read` event recording for privileged Audit Center queries (Increment 34). |
| G16.3 | Audit Center filtering across workflow version, phase, destination, assignment, severity, category, outcome, customer, order, and actor | Partial | `server/modules/audit/query.ts`; `client/src/features/audit/` | Actor/order/customer/category/severity/outcome filters and saved queries exist; needs `phase`, `workflowVersion`, `assignment`, and `destination` filters (Increment 34). |
| G16.4 | Customer-safe order activity timeline hiding internal staff actions, secrets, and restricted payloads | Partial | `server/modules/audit/orderActivity.ts` (`listOrderActivity` exists on server; `/activity` route currently redirects to notes) | Surfaced in the customer Activity panel in Increment 28. |
| G16.5 | Redacted SIEM/syslog forwarding with durable disk spool surviving outages and fail-visible exhaustion policy | Partial | `server/modules/siem/` (`SIEM_SPOOL_MAX_EVENTS`, redaction, syslog/HTTP targets) | Redaction and durable spool exist; spool-full fail-visible verification and tests land in Increment 34. |

### Section 17: Order Summary & File Index

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G17.1 | Order Overview displaying order metadata, workflow version, status, phase position, staff assignee and phase owner, progress mode, turnaround target, open gates, next action, and recent events | Partial | `client/src/features/orders/pages/OrderDetailPage.tsx`; `CustomerOrderLayout.tsx` | Core order metadata, workflow version, status, and phase position exist; enriched in Increment 28 and completed as Increments 30–33 add assignment, SLA, and progress modes. |
| G17.2 | Complete order file index showing name, category, origin, phase, original vs derivative, revision, scan/sync state, and authorized actions | Partial | `client/src/features/orders/pages/OrderFilesPage.tsx`; `server/modules/files/index.ts` | File list, revisions, and sync badges exist; filter/search/sync-badge polish lands in Increment 28 and scan/quarantine badges in Increment 29. |
| G17.3 | Customer-safe vs staff-only visibility filtering enforced consistently across file listings, previews, and downloads | Implemented | `server/modules/files/index.ts`; `server/modules/orders/policy.ts` | Visibility checks are enforced server-side on all file reads and downloads. |

### Section 18: Portability, Backups & Recovery

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G18.1 | Portable export/import covering all durable order and workflow entities without replaying historical side effects | Partial | `server/modules/portable/` (Increment 24 selection); `server/modules/orders/workflowTransfer.ts` (v5) | Covers customers, orders, workflows, acknowledgements, policies, and files; per Lead Ruling R9, each increment adding durable data extends portable transfer in-increment. |
| G18.2 | Encrypted full backup/restore with SHA-256 verification and clear separation between business-data import and security-preserving recovery | Implemented | `server/modules/backups/`; PR #78 (`feat/increment-25-factory-reset`) | Encrypted backup/restore, digest verification, and factory-reset safeguards exist; cross-increment recovery verification runs in Increment 36. |
| G18.3 | Zero silent replay of outbound webhooks, emails, API calls, or scheduled jobs during portable import | Implemented | `server/modules/portable/` (imports historical records without enqueueing side-effect jobs) | Preserved as an invariant across Increments 27–36. |

### Section 19: Architecture & Verification Standards

| ID | Paraphrased requirement | Status | Evidence (`main` `485a29a1` unless noted) | What is missing / divergence |
| --- | --- | --- | --- | --- |
| G19.1 | Document licence and self-hosting fit of every new external service before adoption | Implemented | `docs/adr/`; this programme map (Components table below) | Enforced before Increment 29 (scanner) and Increment 35 (Word editor). |
| G19.2 | Normalized relational tables for new durable entities (pools, assignments, SLAs, progress jobs, question snapshots, transition requests) | Partial | `server/db/schema/` (existing modular Drizzle schemas) | New tables are introduced via additive migrations in Increments 29–35. |
| G19.3 | Explicit API contracts documenting input schemas, concurrency, idempotency, side effects, and error codes | Implemented | `docs/engineering/INCREMENT_*_CONTRACT.md`; Zod strict schemas in `shared/` and `server/` | Maintained as a gate before each increment's code lands. |
| G19.4 | Privacy-safe diagnostic screens and operator health checks for background workers, storage, and scanners | Partial | `client/src/features/admin/`; `server/modules/platform/health.ts` | Health and SIEM/SharePoint diagnostics exist; scanner and FFmpeg worker health panels land in Increment 29. |
| G19.5 | End-to-end synthetic verification fixtures (`Zeus Greene`, `RPCUS-ZEUGREE-A1B2C3D4`, `example.test`) | Implemented | `server/` and `client/` Vitest suites; synthetic fixtures throughout | Five-phase synthetic demo workflow fixture completes in Increment 36. |

---

## Acceptance Criteria Matrix (`F01`–`F18`)

| Row | Acceptance goal (paraphrased) | Status | Gap summary | Target increment(s) |
| --- | --- | --- | --- | --- |
| F01 | Multi-phase workflow publishes cleanly and enforces valid transitions & blocking gates | Conflicts | Order-vs-phase status coupling (R1) and blocking action gates not yet built | Inc 31, Inc 34 |
| F02 | Staff pool assigns orders deterministically within capacity; empty pool stays unassigned and alerts admins | Missing | No staff pools, capacity limits, or assignment selector | Inc 30 |
| F03 | Only the assigned/authorized actor may mutate a phase; non-assigned staff and unauthorized customers are blocked | Conflicts | Staff `orders.read_all` default and missing per-phase owner rules (R5) | Inc 30 |
| F04 | Business calendar and holidays drive SLA clocks, pause on hold/waiting, alert on warning/overdue, and log overrides | Missing | No business calendar, holiday schedule, or SLA clock engine | Inc 31 |
| F05 | Verified/manual/estimated progress modes persist across restarts; estimated values stay labelled and never satisfy completion gates | Partial | Fixed/range completion exists; lacks recurring jobs, mode enum, and customer "Estimated" badge | Inc 33 |
| F06 | Outbound API, internal task, and automation actions run via managed centers with durable receipts and safe failure handling | Partial | Webhooks exist; lacks API Center, Internal Task Center, and blocking transition requests | Inc 34 |
| F07 | Browser audio recording enforces timer, preview, duration ceiling, and retains original file | Partial | Recording works; needs isolated FFmpeg conversion worker and quota reservation | Inc 29 |
| F08 | Pre-recorded audio upload validates format/duration and respects combined phase audio budgets | Partial | Basic validation exists; needs transactional reservation lock for combined limits | Inc 29 |
| F09 | Document upload enforces size limits, malware scanning, quarantine isolation, and visibility rules | Partial | Sniffing/visibility exist; lacks fail-closed scanner wiring and persistent quarantine state | Inc 29 |
| F10 | Typed question library snapshots per workflow version; drafts and immutable submissions enforce respondent authz | Partial | Plain-text templates exist in PR #80; lacks typed library, drafts, and submission versions (R2) | Inc 32 |
| F11 | Server-generated UTF-8 `.txt` Q&A artifact matches stored answers with SHA-256 and respects visibility split | Partial | No `.txt` generator or Q&A artifact storage yet | Inc 32 |
| F12 | Separate SharePoint subpaths for recordings, uploaded audio, documents, and Q&A text stay inside frozen roots and reject traversal/bad targets | Partial | Frozen roots, traversal checks, and Docs/Audio folders exist (R3); lacks distinct audio/Q&A subpaths | Inc 32 |
| F13 | Customer Word editing uses a real `.docx` adapter with session revocation, OOXML validation, and conflict-draft preservation | Conflicts | Current browser editor uses lossy HTML round-trip (R7); OOXML validator moves to Inc 29, adapter to Inc 35 | Inc 29, Inc 35 |
| F14 | Workflow/phase cloning mints fresh IDs, version diff inspects phases, and restoration creates a new draft without altering older orders | Partial | Whole-workflow copy and restore exist; lacks single-phase clone, disable flag, and version diff | Inc 27, Inc 36 |
| F15 | Platform and phase upload ceilings apply to both customer and staff uploads, and concurrent uploads cannot breach the final slot | Partial | Ceiling inheritance works; lacks transactional slot reservation and last-slot race test | Inc 29 |
| F16 | Policy, manual-note, and combined gates store distinct version-bound acceptance/acknowledgement evidence and reject replayed responses | Conflicts | Single acknowledgement model exists; additive split and challenge binding resolved by R6 | Inc 33 |
| F17 | Customer timelines hide restricted data, Audit Center filters correlate events, reads are audited, and SIEM spool survives outages cleanly | Partial | Chain, redaction, and spool exist; lacks `audit.read` logging, extra filters, and spool-full verification | Inc 28, Inc 34 |
| F18 | Customer order workspace shows all six sections clearly and portable export/import round-trips without replaying history | Implemented (portability base) / Partial (workspace) | Workspace collapsible layout resolved by R8 (Inc 28); portable contract extended per increment (R9) | Inc 28, Inc 36 |

---

## Security Prerequisites Folded In (security reviewer, against `main` `485a29a1`)

1. **Section 7 (Outbound API Center & Blocking Action Gates — Increment 34):**
   - Route all outbound calls through `fetchPinned` (`server/modules/webhooks/ssrf.ts`), rejecting private/link-local/metadata IPs after DNS resolution.
   - Store API credentials exclusively in the encrypted secret vault (never in workflow JSON or portable exports).
   - Never hold a MySQL transaction open across outbound HTTP calls; use a persisted `order_transition_requests` state machine that re-verifies authz, workflow version, and gates before final commit.
   - Enforce payload sensitivity classification so secrets and restricted files cannot leak into outbound payloads.
2. **Section 9 (Upload Scanning, Quarantine & Media Isolation — Increment 29):**
   - Wire `FileScanProvider` to fail closed whenever a scanner is configured; when no scanner is installed on a self-hosted instance, surface an explicit, visible, administrator-acknowledged "unscanned" deployment mode rather than silently passing or silently breaking uploads.
   - Persist `scan_state` (`pending | clean | quarantined | unscanned_acknowledged`) on `order_files` and enforce exclusion of non-clean/quarantined rows across download, archive, preview, and SharePoint sync queries.
   - Isolate FFmpeg conversion in an unprivileged, network-disabled worker with read-only input mounts and bounded CPU/memory/time limits.
3. **Section 10 (Quota Reservations — Increment 29):**
   - Serialize quota checks per `(orderId, stageKey)` using transactional `order_upload_reservations` with expiry cleanup so concurrent last-slot uploads cannot exceed count or duration ceilings.
4. **Section 13 (OOXML Hardening & Editor Sessions — Increments 29 & 35):**
   - Add a bounded server-side OOXML XML-relationship and active-content validator in Increment 29 (does not wait for the Word editor choice).
   - In Increment 35, bind editor sessions to `(installationId, actorId, orderId, stageKey, fileId, baseRevisionId)` with short TTLs, authenticated callbacks routed through the Increment 29 scan/quarantine/OOXML/quota pipeline, and immediate revocation on phase completion, lock, or cancellation.
5. **Section 16 (Audit Reads & SIEM Spool Exhaustion — Increment 34):**
   - Record `audit.read` events for privileged Audit Center queries (matching existing `audit.export.*` auditing).
   - Verify and test a fail-visible SIEM spool-full policy that never silently drops security events.

---

## New Self-Hosted Components the Guide Would Require

No vendor selection is made here. Licence types are left blank unless verified directly from each project's own documentation before selection.

| Component | What exists today on `main` (`485a29a1`) | What would be new | Candidate self-hosted options (verify licence from vendor docs) |
| --- | --- | --- | --- |
| **Real `.docx` editor adapter** | Browser-side `mammoth` -> TipTap -> `docx` round-trip (`client/src/features/docedit/`); ZIP-envelope check (`files/classification.ts:384`) and versioned saves (`files/index.ts:1037-1107`). | Self-hosted WOPI / collaborative OOXML service (or separately configured M365 adapter), short-lived session broker, authenticated save callbacks, server OOXML validator, and conflict-draft preservation. | Collabora Online (WOPI); ONLYOFFICE Document Server; separately configured Microsoft 365 editing adapter. |
| **Malware scanning** | Optional `FileScanProvider` port (`server/modules/files/index.ts:148,807-818`) and `quarantine` storage namespace (`storage.ts:11`); defaults to `antivirus: "not_configured"`. | Managed scanner daemon/sidecar wired into `FileScanProvider`, fail-closed enforcement when configured, visible admin-acknowledged unscanned mode when absent, persistent `quarantined` state, and signature-freshness health checks. | ClamAV (`clamd` over local Unix socket or loopback TLS). |
| **Media probing / transcoding** | Operator-managed FFmpeg (`RP_FFMPEG_PATH`) via `execFile` under `prlimit` (`server/modules/files/audio.ts`). | Stronger process isolation (unprivileged UID/container/seccomp, no network, read-only input), authoritative duration probing across supported audio formats, and worker health diagnostics. | Existing FFmpeg + `ffprobe` inside an isolated sidecar/sandbox worker. |
| **Business calendar & holidays** | None (`server/modules/platform/` stores general settings only). | In-process portal module storing organization timezone, weekly business hours, recurring/one-off holidays, and pure business-time arithmetic for SLA clocks. | In-process module using IANA timezone rules (no external daemon). |
| **Staff pools & assignment** | None (`users` has `admin \| staff \| customer` only; `orders` has no `assignedStaffId`). | In-process portal module storing pools, eligible roles, availability/capacity, atomic round-robin / least-active selector, assignment history, and Unassigned admin alerts. | In-process module backed by existing MySQL transactions (no external service). |

---

## Where the Guide Differs from Current Behaviour or Existing Owner Decisions

Each difference is stated neutrally below and resolved in **Lead Rulings (2026-12-23)**.

1. **Order status vs phase status (`G3.3`, `F01`):** `main` maps each workflow status to at most one phase (`stage.statusKeys`) with five runtime phase states (`open`, `submitted`, `in_review`, `accepted`, `reopened`), whereas the guide introduces ten built-in phase states plus custom states with order status derived from phase instances.
2. **Question templates (`G11.1`, `F10`, `F11`):** PR #80 ships plain-text phase question prompts (`required` boolean, max 40), whereas the guide specifies a reusable typed library, drafts, immutable submission versions, and a UTF-8 `.txt` artifact synced to SharePoint.
3. **SharePoint phase-folder pre-creation (`G12.3`, `F12`):** PR #80 adds opt-out `createDocuments` / `createAudio` toggles so only workflow-enabled folders are created, whereas the guide initially assumed always-on folder creation.
4. **Tenant terminology vs single-installation portal (`G4.4`, `G16.1`):** `main` is a single-installation portal using `installationId` (no domain `tenant_id` column), whereas the guide mentions tenant-scoped isolation and audit fields.
5. **Staff order visibility (`G4.4`, `F03`):** `server/modules/orders/policy.ts:160-161` lets staff with `orders.read_all` view all live orders, whereas the guide scopes staff visibility to assigned or explicitly granted orders.
6. **Policy acceptance vs acknowledgement (`G14.2`, `F16`):** `shared/workflowStages.ts:87-107` uses one `acknowledgement` block (`message | policy | both`), whereas the guide separates Acceptance from Acknowledgement with versioned manual-note evidence and lifecycle states.
7. **Customer Word editing (`G13.1`, `F13`):** `client/src/features/docedit/` converts `.docx` via HTML in a Web Worker (`mammoth`/TipTap/`docx`), whereas the guide requires a non-lossy `.docx` editor adapter with server-bound sessions and OOXML validation.
8. **Customer order workspace layout (`G2.6`, `F18`):** `CustomerOrderLayout.tsx` (Increment 08 D6) collapses order details behind a disclosure and redirects `/activity` to notes, whereas the guide specifies six always-visible workspace sections.
9. **Portable transfer scope (`G18.1`):** `main` covers customers, orders, workflows, acknowledgements, policies, and files; the guide adds staff assignments, SLA clocks, progress records, typed Q&A artifacts, Word revisions, and task references.
10. **Audit Center reads & SIEM backpressure (`G16.2`, `G16.3`, `G16.5`, `F17`):** `main` audits exports (`audit.export.*`) and spools SIEM events, but does not yet log `audit.read` queries, expose `phase`/`workflowVersion`/`assignment`/`destination` filters, or test fail-visible spool exhaustion.

---

## Lead Rulings (2026-12-23)

The following lead rulings resolve each divergence above and govern Increments 27–36:

- **R1 (`G3.3` — Order status vs phase status):** Evolve additively rather than replacing the workflow engine. Existing orders remain pinned to their published workflow version and keep the current status-to-phase mapping unchanged. The guide's additional built-in phase states (including customer-waiting, hold, changes-requested, and locked/ready states) land additively alongside a documented order-status derivation rule in Increment 31 (SLA pause/resume). Existing format-1/2/3 orders must behave identically; a design contract with a "what existing orders see" table is required before implementation.
- **R2 (`G11.1` — Question templates):** Increment 26 ships as designed (plain-text phase templates). The reusable typed question library, drafts, immutable submission versions, and UTF-8 `.txt` artifact land in Increment 32 and must migrate Increment 26 templates without data loss.
- **R3 (`G12.3` — SharePoint phase-folder pre-creation):** The owner's earlier decision stands: only folders switched on in the workflow are created in SharePoint. Idempotent creation (even when empty) and deletion protection apply to switched-on folders. `G12.3` is reclassified from `Conflicts` to `Partial`.
- **R4 (Tenant terminology):** Confirmed single-installation portal. No `tenant_id` column is introduced; `installationId` satisfies audit and editor-session scoping.
- **R5 (`G4.4`, `F03` — Staff order visibility):** Staff accounts without `orders.read_all` gain order access through assignment or explicit grants; `orders.read_all` remains an explicit capability administrators may keep or remove. No account loses access on upgrade; the built-in `staff` role retains `orders.read_all` until an administrator changes it, and operator documentation will explain switching to assignment-only visibility.
- **R6 (`G14.2`, `F16` — Policy/note acceptance vs acknowledgement):** Additive evolution: separate response modes (`acceptance` vs `acknowledgement`) and versioned manual-note evidence are stored alongside existing records without rewriting or relabelling historical acknowledgement rows.
- **R7 (`G13.1`, `F13` — Customer Word editing):** Current browser editing (`client/src/features/docedit/`) stays as-is with its existing warnings until the owner chooses a real `.docx` editor component (unscheduled pending owner decision). Server-side bounded OOXML XML-relationship validation moves ahead into Increment 29 (upload security hardening).
- **R8 (`G2.6`, `F18` — Customer order workspace):** Adopt the six always-visible workspace panels (summary, active phase tasks, files, messages, Q&A, activity), keeping the next required step most prominent and hosting the existing wizard inside the active phase panel. All existing deep links (including `/activity`) stay functional.
- **R9 / R10 (Portable transfer and Audit/SIEM):** Additive extensions as proposed. Every increment introducing durable data extends portable transfer in the same increment where practical.

### Rulings R11–R17 (re-stated 2026-12-25)

The lead issued R11–R17 on 2026-12-23, while the Increment 27 contract was being drafted. Their original wording never
reached the repository. The lead re-stated the entries below on 2026-12-25, working from the way
`docs/engineering/INCREMENT_27_CONTRACT.md` uses them, so they are not the original text. When in doubt, that contract
is the reference.

- **R11 (studio look and shell):** The studio keeps the portal's current app shell, brand assets and style tokens and
  does not add a second navigation system. Applied in contract §1 and §2.1.
- **R12 (backed settings only):** A setting group becomes a tab only when the server already supports it. Groups
  without server support stay hidden and get no placeholder. Applied in §1 and §3.
- **R13 (three zones and preview):** The studio has three zones: a phase rail, a phase editor and a validation panel.
  The customer preview opens in a full-width modal. Applied in §1, §2.1, §2.2 and §7.
- **R14 (template chooser):** The template cards map onto the draft sources that already exist; no new server model is
  added. Applied in §1, §2 and §10.
- **R15 and R17 (sample versus build):** Applied together in §10. Anything that the visual sample shows but the
  increment does not build is listed with the increment that will deliver it. Their separate wording cannot be
  recovered, so they are recorded here as one entry.
- **R16 (accessibility and responsive layout):** Every target is at least 44 px, metadata text is at least 12 px,
  every colour pair has a checked contrast ratio, and nothing overflows horizontally at 320 px. Applied in §7.2 and §8.

---

## Proposed Increment Split (Increments 27–36)

Increments 25 (PR #78) and 26 (PR #80) were to merge to `main` first; both have merged, and so has Increment 27 (PR #87). Each increment is sized for independent review (target: no larger than Increment 24).

### Early UI Placement Assessment

- **Administrator workflow studio (Increment 27):** Sits cleanly on the existing engine (`main` + PR #80) as a three-zone studio organizing existing phase fields into setting groups. Unbacked groups (Ownership; Turnaround/SLA) are **hidden** rather than rendered as "coming soon" placeholders and appear automatically in Increments 30 and 31.
- **Customer order workspace (Increment 28):** Sits cleanly on the existing engine with six always-visible panels per R8, placing the wizard in the active phase panel, exposing existing `listOrderActivity` (`server/modules/audit/orderActivity.ts`) in a customer-safe Activity tab, and keeping all existing deep links (including `/activity`). Staff assignment, SLA indicators, progress-mode badges, and Q&A `.txt` downloads appear as Increments 30–33 land.

### Ordered Programme Increments

| Increment | Scope | Dependencies | Expected migrations | Portable transfer scope | Acceptance rows closed |
| --- | --- | --- | --- | --- | --- |
| **Increment 27 — Administrator Workflow Studio** | Three-zone workflow studio (phase rail, grouped phase editor over existing fields only — hiding unbacked groups — contextual validation/preview panel), studio header with save state & last editor, phase-by-phase version Compare/diff, single-phase clone and `disabled?: boolean` flag. | PR #80 merged to `main`; `INCREMENT_27_CONTRACT.md` | 0 (additive optional field in workflow definition JSON) | Preserves `disabled` in `workflowTransfer.ts` in-increment with backward compatibility. | Partial `F14` |
| **Increment 28 — Customer Order Workspace & Dashboard** | Always-visible six-panel customer order workspace per R8 with prominent next action, customer-safe Activity tab backed by `listOrderActivity`, file-index filter/search/sync-badge polish needing no new schema, deep-link preservation (including `/activity`), customer dashboard polish. | PR #80 merged; R8 | 0 | No new persisted entities. | Partial `F18` |
| **Increment 29 — Upload Security Hardening, Quarantine, OOXML Validator & Quota Reservations** | Fail-closed scanning when a `FileScanProvider` is configured **plus** an explicit, visible, admin-acknowledged unscanned deployment mode when no scanner is installed, persistent `scan_state` / `quarantined` exclusion across reads/archives/sync, isolated FFmpeg worker, per-order+phase lock + transactional quota reservations + last-slot race test, server-side bounded OOXML XML-relationship validator (moved here per R7). | Scanner packaging decision for managed deployments; R7 | 1 additive migration (`order_files.scan_state`, `order_upload_reservations`) | Portable export includes `scan_state` metadata and refuses exporting quarantined/unverified files in-increment. | `F07`, `F08`, `F09`, `F15` |
| **Increment 30 — Staff Pools, Order Assignment & Per-Phase Responsibility** | `orders.assigned_staff_id`, staff pools (round-robin & least-active selector, role eligibility, availability, hard capacity, atomic allocation, Unassigned admin alert), audited manual reassignment with reason, per-phase owner & co-reviewer rules, assignment-scoped staff visibility for accounts without `orders.read_all` + operator switch guide (R5). | Increment 27; R5 | 1 additive migration (`staff_pools`, `staff_pool_members`, `order_staff_assignments`, `orders.assigned_staff_id`) | Extends portable export/import with staff assignment history and explicit staff-identity mapping in-increment. | `F02`, `F03` |
| **Increment 31 — Business Calendar, Holidays, Additive Phase States & Turnaround SLA Clocks** | Organization timezone/working-hours/holidays settings, additive additional phase states (customer-waiting, hold, changes-requested, locked/ready) with documented order-status derivation and a required "what existing orders see" contract (R1), per-phase turnaround targets, SLA clock start/pause/resume/due timestamps, deduplicated warning/overdue alerts, audited order due-date overrides. | Increment 30; R1 | 1 additive migration (`business_calendars`, `business_holidays`, `order_stage_slas`, `order_stage_sla_overrides`) | Extends portable export/import with SLA clock snapshots and overrides in-increment (no replay of overdue alerts). | `F04` |
| **Increment 32 — Typed Question Library, Submission Versions & Q&A `.txt` Sync** | Reusable typed question library, versioned phase snapshots, lossless migration of Increment 26 plain-text templates (R2), customer drafts vs immutable submission versions, deterministic server-side UTF-8 `.txt` generator with SHA-256, customer vs internal downloads, SharePoint Answers & distinct audio/document subpaths honoring switched-on folder rules (R3). | Increment 29, PR #80; R2, R3 | 1 additive migration (`question_library_items`, `order_question_submissions`, `order_question_submission_artifacts`) | Extends portable export/import with question snapshots, submission versions, and `.txt` artifacts + digests in-increment. | `F10`, `F11`, `F12` |
| **Increment 33 — Progress Modes, Recurring Delayed Jobs & Policy/Manual-Note Gates** | Explicit `verified / manual / estimated` progress modes, recurring delayed jobs (interval, jitter, ceiling `< 100%`, max runs, freeze on hold/waiting, labelled "Estimated" in customer UI), additive Policy / Manual-note / Both gates separating Acceptance vs Acknowledgement response modes with challenge binding, lifecycle states, and audited non-mandatory waivers (R6). | Increment 31; R6 | 1 additive migration (`order_progress_configs`, `order_progress_events`, `manual_gate_notes`, `order_gate_responses`) | Extends portable export/import with versioned manual-note evidence and gate response provenance in-increment (scheduled jobs are runtime-only and never replayed). | `F05`, `F16` |
| **Increment 34 — Outbound API Center, Internal Task Center, Automation Tasks, Blocking Gates & Audit/SIEM Additions** | Outbound API Center (`fetchPinned`, encrypted credential refs, typed mapping), Internal Task Center, Automation Task dispatch, persisted `order_transition_requests` for blocking gates (no open DB tx across egress), payload sensitivity classifier, privileged `audit.read` logging, Audit Center `phase`/`workflowVersion`/`assignment`/`destination` filters, SIEM spool-full fail-visible verification. | Increments 30, 31; §7 & §16 security preconditions | 1 additive migration (`api_center_connections`, `internal_tasks`, `order_transition_requests`) | Extends portable export/import with historical ticket/task references only (no replay of outbound calls, automations, or pending transition requests; credentials excluded). | `F01`, `F06`, `F17` |
| **Increment 35 — Real `.docx` Editor Adapter *(Unscheduled — Owner Decision)*** | Self-hosted WOPI or separately configured M365 `.docx` editor adapter, short-lived scoped editor sessions, authenticated callbacks routed through Increment 29 scan/quarantine/OOXML/quota pipelines, revocation on phase complete/lock/cancel, conflict-draft preservation, honest unconfigured state. | Owner editor/licence selection; Increment 29; R7 | 1 additive migration (`document_editor_sessions`, `order_file_conflict_drafts`) | Extends portable export/import with Word revision chains and digests in-increment (ephemeral editor sessions are never exported). | `F13` |
| **Increment 36 — Active-Order Workflow Migration, Cross-Increment Recovery Verification & Demo Fixture** | Authorized dry-run active-order workflow migration plan (`G15.4`) preserving answers/files/evidence, end-to-end synthetic portability and backup/restore hash-verification suite across Increments 27–34 (+35 if landed), and the five-phase synthetic demo workflow (`Zeus Greene`, `RPCUS-ZEUGREE-A1B2C3D4`, `example.test`). | Increments 27–34 | 0 (or 1 additive migration for `order_workflow_migrations`) | Final cross-entity portability and security-state-preserving recovery verification. | `F14`, `F18` |

---

## Assumptions I Am Making

1. **Single-installation deployment (confirmed by lead, R4):** ReadyPackets remains a single-installation self-hosted portal; references to multi-tenancy map to `installationId` and customer/order isolation with no `tenant_id` schema.
2. **PR #78 and PR #80 merge first:** Increments 27–36 are cut from `main` after Increment 25 (PR #78) and Increment 26 (PR #80) land. Both have landed.
3. **No vendor lock-in prior to owner/lead approval:** Managed malware scanner packaging (Increment 29) and real `.docx` editor selection (Increment 35) will be confirmed against official licence documentation before implementation begins.
4. **No loss of existing order history:** Every increment uses additive migrations and preserves existing format-1/2/3 orders, files, audit chains, and portable backward compatibility.
5. **Unverified sub-paths:** `server/modules/jobs/worker` dead-letter/jitter internals and `server/modules/siem/` backpressure exhaustion branches were not read in full during this pass and will be verified directly in Increment 34.
