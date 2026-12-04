# Onboarding Module API (`server/modules/onboarding`)

Owner: `integrations_engineer` (Increment 12).

Mounted at `services.onboarding` (`OnboardingModule`) and `appRouter.onboarding` (`onboardingRouter`).
Shared definitions, validation helpers, and DTO types live in `shared/onboardingWizard.ts`.

---

## 1. Capability & Break-Glass

- **Capability**: `"onboarding.manage"` in `shared/capabilities.ts` (`CAPABILITIES` only — administrator-only, omitted from `STAFF_CAPABILITIES` and omitted from `STEP_UP_CAPABILITIES`).
  - Read, draft save, draft reset, preview, version inspection, and policy picker queries do **not** require step-up.
  - `onboarding.admin.publish` and `onboarding.admin.setEnabled` enforce a **fresh persisted step-up** inside the database transaction (`DomainError("STEP_UP_REQUIRED", "STEP_UP_REQUIRED", ..., { capability: "onboarding.manage" })`).
- **Host break-glass override**: `ONBOARDING_DISABLED=1` (`config.onboardingDisabled === true`). When active, `onboarding.port.requiresOnboarding` and `onboarding.port.hasPreMfaIntro` return `false`.

---

## 2. Service Ports (`services.onboarding`)

### `services.onboarding.port` (`OnboardingPort` for `identity.transitions`)
- `requiresOnboarding(userId: number, role: UserRole, tx?: DbOrTx, opts?: { userCreatedAt?: Date }): Promise<boolean>`
  - Returns a strict `boolean`. Throws on database error (fail closed).
  - `false` when `config.onboardingDisabled === true`, `role !== "customer"`, wizard not enabled, no version published, `audience === "new_customers"` and `userCreatedAt < firstEnabledAt`, or customer already has a `completed` `onboarding_progress` row with `version_number >= Math.max(last_require_repeat_version, 1)`.
- `hasPreMfaIntro(userId: number, tx?: DbOrTx): Promise<boolean>`
  - Returns `true` iff `requiresOnboarding(userId, "customer", tx)` is `true` **and** the active published version contains a step with `type === "mfa"`.

### `services.onboarding.lockHeadForShare(tx: Tx): Promise<void>`
- Acquires `FOR SHARE` on `onboarding_wizard` (`wizard_key = 'customer_welcome'`) before Policy Centre mutations lock `policy_documents` `FOR UPDATE` (prevents deadlocks and race conditions with concurrent `publish` / `setEnabled`).

### `services.onboarding.getPolicyWizardUsage(policyPublicId: string, tx?: DbOrTx): Promise<OnboardingPolicyWizardUsage>`
- Returns `{ usedByEnabledPublished, usedByDisabledPublished, publishedVersionNumber, usedByDraft, stepLabels }`.
- Policy Centre refuses retirement (`active = false`) or audience re-scoping to `staff` when `usedByEnabledPublished === true` (`CONFLICT` / `POLICY_IN_USE_BY_WELCOME_WIZARD`).

---

## 3. Lock Order (Security Ruling 3)

Every multi-table transaction follows a strict deadlock-free lock order (no `FOR SHARE` → `FOR UPDATE` promotion, no second pool connection inside `tx`):
1. **Runner writes (`enter`, `advance`, `goBack`, `decline`)**:
   All four runner write transactions run under `{ isolationLevel: "read committed" }`. `identity.transitions.assertCurrentStepInTx(principal, ["complete_onboarding"], tx, { lock: "update" })` runs first (`users.id FOR UPDATE` + live session + step derivation, serialising concurrent calls for the same user; in `enter`, followed by a read of `user_sessions.authenticated_at` and `assurance_accounts.recovery_acknowledged_at` to derive whether local MFA enrollment completed in this session) → single-statement `onboarding_wizard LEFT JOIN onboarding_wizard_versions ... FOR SHARE` (failing closed with `ONBOARDING_VERSION_CHANGED` if an enabled head references an unresolvable version row) → `onboarding_progress` `FOR UPDATE` → `policy_documents` / `policy_versions` `FOR SHARE` → evidence & job rows. Running at `READ COMMITTED` eliminates InnoDB `REPEATABLE READ` gap/next-key locks on absent unique keys in `onboarding_progress` (`enter`), `policy_acceptances` (`advance -> acceptOnboardingInTx`), and `policy_declines` (`decline -> recordOnboardingDeclineInTx`) across concurrent customers.
2. **Runner `state` (read-only)**:
   `identity.sessions.assertCurrent(principal, tx, { lock: "share" })` (`users` + `user_sessions` `FOR SHARE`) → single-statement `onboarding_wizard LEFT JOIN onboarding_wizard_versions ... FOR SHARE` (failing closed with `ONBOARDING_VERSION_CHANGED`, never `not_required`, if an enabled head references an unresolvable version row) → read-only selects; zero writes, zero audit events, zero alerts.
3. **Admin `publish` / `setEnabled`**:
   Re-verify admin session + fresh step-up → `onboarding_wizard` head `FOR UPDATE` → `onboarding_wizard_draft` `FOR UPDATE` → `policy_documents` / `policy_versions` `FOR SHARE`. `setEnabled({ enabled: false })` skips live policy and embedded-action validation so emergency recovery (disabling the wizard) never depends on the automations port or settings being healthy; `setEnabled({ enabled: true })` runs full live policy and embedded-action validation.
4. **Policy Centre retire / audience update**:
   `services.onboarding.lockHeadForShare(tx)` → `policy_documents` `FOR UPDATE` → `services.onboarding.getPolicyWizardUsage(policyPublicId, tx)`.

---

## 4. Admin tRPC Surface (`trpc.onboarding.admin.*`)

All procedures use `adminProcedure.use(requireCapability("onboarding.manage"))`.

| Procedure | Kind | Input | Output |
| --- | --- | --- | --- |
| `admin.get` | query | `void` | `OnboardingAdminGetResult` (`{ head, draft, automationsGloballyEnabled, onboardingDisabledByHost }`) |
| `admin.saveDraft` | mutation | `{ expectedVersion: number, definition: OnboardingDraftDefinition, layout?: OnboardingCanvasLayout \| null }` | `{ rowVersion: number, updatedAt: Date, issues: OnboardingIssue[], publishable: boolean, automationsGloballyEnabled: boolean }` |
| `admin.resetDraft` | mutation | `{ expectedVersion: number, fromVersionPublicId?: string }` | `OnboardingAdminDraftView & { automationsGloballyEnabled: boolean }` |
| `admin.publish` | mutation (step-up) | `{ expectedDraftVersion: number, changeSummary: string, requireRepeat: boolean }` | `{ versionPublicId: string, versionNumber: number, definitionSha256: string, publishedAt: Date, headRowVersion: number, draftRowVersion: number, automationsGloballyEnabled: boolean, warnings: OnboardingIssue[] }` |
| `admin.setEnabled` | mutation (step-up) | `{ enabled: boolean, expectedHeadVersion: number }` | `{ enabled: boolean, firstEnabledAt: Date \| null, rowVersion: number, automationsGloballyEnabled: boolean }` |
| `admin.listVersions` | query | `{ limit?: number } \| undefined` | `{ versions: OnboardingVersionListItem[] }` (includes `{ started, inProgress, completed, declined }` counts) |
| `admin.getVersion` | query | `{ versionPublicId: string }` | `OnboardingVersionDetail` |
| `admin.preview` | mutation (inert) | `{ definition: OnboardingDraftDefinition }` | `OnboardingPreviewResult` (resolves live policy text + dry-run `automations.previewEmbeddedActions`; zero DB writes, zero acceptances, zero sessions ended) |
| `admin.policyOptions` | query | `{ kind?: "standard" \| "custom_acceptance" } \| undefined` | `{ choices: OnboardingPolicyOption[] }` (wraps `compliance.policies.listOnboardingPolicyChoices` without step-up) |

---

## 5. Customer Runner tRPC Surface (`trpc.onboarding.runner.*`)

All procedures use `sessionProcedure` (never `protectedProcedure`); mutations apply `rateLimit("form_submission")` and CSRF protection.

### `runner.state` (query, input `void`) → `OnboardingRunnerState`
Strictly read-only. Never mutates `onboarding_progress`, never emits audit events, and never queues automations.

Discriminated union on `phase` (`shared/onboardingWizard.ts`):
- **`phase: "not_required"`**: `{ phase: "not_required", welcomeTitle: string }`.
- **`phase: "pre_mfa"`** (when `pendingSteps[0]` is `"enroll_mfa"` or `"acknowledge_recovery_codes"` and `hasPreMfaIntro` is true; onboarding writes nothing in this phase):
  ```ts
  {
    phase: "pre_mfa";
    welcomeTitle: string;
    wizardVersionPublicId: string;
    wizardVersionNumber: number;
    mfaPendingStep: "enroll_mfa" | "acknowledge_recovery_codes";
    preMfaSlides: { stepKey: string; title: string; body: string; highlights: string[]; buttonLabel: string }[];
    mfaStep: { stepKey: string; intro: string };
    mfaStepNumber: number;
    totalSteps: number;
  }
  ```
- **`phase: "needs_enter"`** (when `pendingSteps[0] === "complete_onboarding"` and no progress row exists yet for the current head version, or reconciliation is needed):
  ```ts
  {
    phase: "needs_enter";
    welcomeTitle: string;
    wizardVersionPublicId: string;
    wizardVersionNumber: number;
  }
  ```
- **`phase: "active"`** (`pendingSteps[0] === "complete_onboarding"`):
  ```ts
  {
    phase: "active";
    welcomeTitle: string;
    wizardVersionPublicId: string;
    wizardVersionNumber: number;
    rowVersion: number;
    status: "in_progress" | "blocked" | "completed";
    blockedCode: "ONBOARDING_POLICY_UNAVAILABLE" | null;
    blockedStepKey: string | null;
    stepNumber: number | null;
    totalSteps: number;
    currentScreen: OnboardingRunnerCurrentScreen | null;
  }
  ```
  where `OnboardingRunnerCurrentScreen` exposes **only** the single current visible screen:
  - `type: "info"`: `{ type: "info", stepKey, title, body, highlights, buttonLabel, linksAsText: false, canGoBack }`
  - `type: "policy" | "custom_acceptance"`: `{ type, stepKey, policyPublicId, policyVersionPublicId, versionNumber, versionLabel, title, bodyText, contentFormat, contentHash, signatureMode, expectedNameHint, onDecline, declinedStay }`

### `runner.enter` (mutation)
- Input: `{ wizardVersionPublicId?: string, stepKey?: string, expectedRowVersion?: number } | undefined`
- Output: `OnboardingRunnerState`
- Behaviour: Creates or reconciles `onboarding_progress` for the current head version. `info` slides placed before the `mfa` step are marked `passed_over` **only** when the customer completed local second-factor enrollment during the current session (derived server-side inside `tx` from `user_sessions.auth_method === "local"` and `assurance_accounts.recovery_acknowledged_at >= max(user_sessions.authenticated_at, user_sessions.mfa_verified_at)`). Otherwise (pre-existing second factor, SSO/Entra session, or factor enrolled in an earlier session), uncompleted pre-MFA `info` slides become ordinary active post-sign-in `info` steps (`linksAsText: false`, with `advance` / `goBack` and visible step numbering preserved) while the `mfa` step itself is `passed_over`. Idempotent `enter` and cross-session resume never re-show slides already `completed` or `passed_over`. Emits `onboarding.started` once per `(user, version)`, passes over policies already accepted in the current published version and required signature mode (`evaluateUserPolicySet`), queues any traversed `automation` steps in the same transaction, blocks (`status: "blocked"`, `ONBOARDING_POLICY_UNAVAILABLE` + `onboarding.step_blocked_unavailable` + deduplicated `opsAlerts` alert) if an unaccepted policy step is unavailable, or marks `completed` (`onboarding.completed`) if all steps are satisfied.

### `runner.advance` (mutation)
- Input:
  ```ts
  {
    wizardVersionPublicId: string;
    stepKey: string;
    expectedRowVersion: number;
    policyVersionPublicId?: string;
    contentHash?: string;
    signerName?: string;
  }
  ```
- Output: `OnboardingRunnerState`
- Behaviour: Verifies head version (`CONFLICT` / `ONBOARDING_VERSION_CHANGED`), `expectedRowVersion` (`CONFLICT` / `ONBOARDING_STEP_CHANGED`), and `current_step_key` (`CONFLICT` / `ONBOARDING_STEP_CHANGED`). For `policy` / `custom_acceptance`, verifies `policyVersionPublicId` + `contentHash` (`CONFLICT` / `POLICY_VERSION_CHANGED`) and calls `compliance.policies.acceptOnboardingInTx` (rolling back and calling `recordOnboardingSignatureMismatch` on typed-signature mismatch). Emits `onboarding.step_completed` once per `(user, version, stepKey)`, queues trailing `automation` steps in the same transaction, and emits `onboarding.completed` when the final step finishes.

### `runner.goBack` (mutation)
- Input: `{ wizardVersionPublicId: string, stepKey: string, expectedRowVersion: number }`
- Output: `OnboardingRunnerState`
- Behaviour: Moves `current_step_key` back **only** when the immediately preceding active customer screen in this run is an `info` slide — either a post-MFA `info` slide, or a pre-MFA `info` slide that was actively `completed` post-sign-in (never crossing a `passed_over` pre-MFA / MFA boundary; `VALIDATION` / `ONBOARDING_BACK_NOT_ALLOWED` otherwise). Never un-accepts policies and never re-emits events.

### `runner.decline` (mutation)
- Input:
  ```ts
  {
    wizardVersionPublicId: string;
    stepKey: string;
    expectedRowVersion: number;
    policyVersionPublicId: string;
    contentHash: string;
  }
  ```
- Output: `OnboardingRunnerDeclineResult` (`{ outcome: "session_ended", signedOutReason: "onboarding_declined" } | { outcome: "stay", state: OnboardingRunnerState }`)
- Behaviour: Calls `compliance.policies.recordOnboardingDeclineInTx` (deduplicated per `(userId, policyVersionId, wizardVersion)`), marks `onboarding_progress.state = "declined"`, emits `onboarding.declined` when `duplicate === false`, and when `onDecline === "end_session"`: revokes the **initiating session only** via `identity.endSessionInTx(tx, sessionId, "onboarding_declined", { source: "onboarding" })`, emits `onboarding.session_ended`, and clears the transport cookie (`ctx.transport.clear()`).

---

## 6. Error / Reason Codes & Issue Codes

### Domain reason codes
- `TRANSITION_STEP_NOT_AVAILABLE` (`FORBIDDEN`): runner called outside allowed transition step.
- `STEP_UP_REQUIRED` (`STEP_UP_REQUIRED`): `admin.publish` or `admin.setEnabled` called without fresh step-up.
- `ONBOARDING_DRAFT_INVALID` (`VALIDATION`): `admin.publish` rejected due to error-severity issues (`details.issuePaths`, `details.issueCodes`, `details.issueMessages`).
- `ONBOARDING_NOT_PUBLISHED` (`CONFLICT`): `admin.setEnabled({ enabled: true })` called before any version is published.
- `ONBOARDING_PUBLISHED_VERSION_BROKEN` (`CONFLICT`): `admin.setEnabled({ enabled: true })` refused because a referenced policy or embedded action in the current published version is unavailable/invalid (`details.issuePaths`, `details.issueCodes`).
- `ONBOARDING_DRAFT_CONFLICT` (`CONFLICT`): stale `expectedVersion` / `expectedDraftVersion` on draft save/reset/publish.
- `ONBOARDING_HEAD_CONFLICT` (`CONFLICT`): stale `expectedHeadVersion` on `setEnabled`.
- `ONBOARDING_VERSION_NOT_FOUND` (`NOT_FOUND`): `admin.getVersion` / `admin.resetDraft` called with an unknown `versionPublicId`.
- `ONBOARDING_VERSION_CHANGED` (`CONFLICT`): published head moved to another version mid-run; client calls `runner.enter` to reconcile.
- `ONBOARDING_STEP_CHANGED` (`CONFLICT`): stale `expectedRowVersion` or `stepKey` on runner mutation; client reloads `runner.state`.
- `POLICY_PROOF_REQUIRED` (`VALIDATION`): `runner.advance` on a policy/custom_acceptance step called without `policyVersionPublicId` or `contentHash`.
- `POLICY_VERSION_CHANGED` (`CONFLICT`): echoed `policyVersionPublicId` or `contentHash` does not match the live published policy version.
- `ONBOARDING_POLICY_UNAVAILABLE` (`CONFLICT` / blocked state): referenced policy is missing, retired, staff-only, kind-mismatched, or unpublished at run time.
- `ONBOARDING_BACK_NOT_ALLOWED` (`VALIDATION`): `runner.goBack` called when the preceding post-MFA visible screen is not an `info` slide.

### Validation issue codes (`ONBOARDING_ISSUE_CODES`)
`WELCOME_TITLE_REQUIRED`, `NO_VISIBLE_STEPS`, `TOO_MANY_STEPS`, `TOO_MANY_AUTOMATION_STEPS`, `INVALID_STEP_KEY`, `DUPLICATE_STEP_KEY`, `DUPLICATE_MFA_STEP`, `STEP_BEFORE_MFA_FORBIDDEN`, `SLIDE_TITLE_REQUIRED`, `SLIDE_RAW_HTML_FORBIDDEN`, `SLIDE_EMBEDDED_RESOURCE_FORBIDDEN`, `SLIDE_NON_HTTPS_LINK`, `HIGHLIGHT_EMPTY`, `POLICY_REQUIRED`, `POLICY_UNAVAILABLE`, `POLICY_KIND_MISMATCH`, `DUPLICATE_POLICY_STEP` (warning), `AUTOMATION_ACTIONS_EMPTY`, `AUTOMATION_ACTION_INVALID`, `AUTOMATIONS_ENGINE_DISABLED` (warning).

### Operations Alert (`source: "onboarding"`)
- Code: `ONBOARDING_POLICY_UNAVAILABLE`
- Severity: `"error"`
- Title: `"Welcome wizard blocked by unavailable policy"`
- Dedup key: `onboarding:policy_unavailable:<wizardVersionNumber>:<policyPublicId>` (hashed inside `opsAlerts.emit`; one open alert per broken policy reference).

---

## 7. Lifecycle Integrations (`init()`)

- **Automation Centre triggers** (`automationTriggers.ts`): registers `onboarding.started`, `onboarding.step_completed`, `onboarding.completed`, and `onboarding.declined` (`group: "Accounts"`, `owner: "onboarding"`), marking `recipient_name` as `personal: true` and deriving `portal_link` from `services.config.canonicalOrigin`.
- **Trash participant** (`trash.ts`): registers `module: "onboarding"` with `services.trash.register`. `summarize` counts customer `onboarding_progress` rows; `purge` executes `await run.assertCurrentInTx(tx)` as the first statement of its transaction and deletes customer `onboarding_progress` rows while retaining immutable `onboarding_wizard_versions`, `policy_acceptances`, and `audit_events`.
