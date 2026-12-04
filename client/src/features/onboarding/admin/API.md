# Welcome Wizard Admin Builder (`client/src/features/onboarding/admin`)

Owner: `recovery_ops_engineer` (Increment 12 — D6).

## Registered Route & Navigation (`./index.ts`)

Loaded automatically by `client/src/features/onboarding/routes.tsx` via `import.meta.glob`:

- **`onboardingAdminRoutes`**:
  - `path`: `"/admin/onboarding"`
  - `title`: `"Welcome wizard"`
  - `access`: `"admin"`
  - `capability`: `"onboarding.manage"`
- **`onboardingAdminNav`**:
  - `label`: `"Welcome wizard"`
  - `href`: `"/admin/onboarding"`
  - `area`: `"console"`, `group`: `"Operations"`, `order`: `21`
  - `access`: `"admin"`, `capability`: `"onboarding.manage"`

Note: `"onboarding.manage"` is administrator-only and intentionally omitted from `STEP_UP_CAPABILITIES` so opening `/admin/onboarding`, saving drafts, loading Policy Centre choices (`onboarding.admin.policyOptions`), and running inert previews never prompt for step-up. Fresh step-up (`useStepUp`) is enforced on `onboarding.admin.publish`, `onboarding.admin.setEnabled`, and `compliance.policies.admin.createCustomAcceptance`.

## Public Internal Exports

- **`./index.ts`**: `onboardingAdminRoutes`, `onboardingAdminNav`, `OnboardingAdminPage`.
- **`./model.ts`**:
  - Pure canvas & step helpers: `toOnboardingFlowGraph`, `createDraftStep`, `insertStepAt`, `insertPolicySteps` (multi-tick Policy Centre insertion — one `policy` step per ticked policy), `moveStep`, `moveStepByOffset`, `removeStep`, `updateStep`, `resolveSafeInsertionIndex`.
  - Rule hints & validation helpers: `stepPaletteAvailability`, `isStepBeforeMfa`, `moveOrderRuleHint`, `mergeOnboardingIssues`, `extractServerOnboardingIssues`, `onboardingPublishBlockers`, `automationSlotErrorsForStep`, `isDraftDirty`.
- **`./api.ts`**: `useOnboardingAdminApi()` typed bridge for `trpc.onboarding.admin.*` and `trpc.compliance.policies.admin.createCustomAcceptance`.
- **UI modules**:
  - `OnboardingAdminPage.tsx`: Header (`Enabled` `ConfirmSwitch` requiring consequence confirmation with `Cancel` focused first when turning on, `Preview`, `Reset draft`, `Save draft`, `Publish`), host break-glass and automation-off banners, wizard settings (`Welcome title`, `Who is asked`), and `Canvas` / `Steps` / `Versions` tabs.
  - `StepInspector.tsx`: `AddStepPalette` and `StepInspector` for `info` (with `WelcomeSlideContent`), `mfa`, `policy`, `custom_acceptance`, and `automation` (`OnboardingStepActionsSlot` from `@/app/slots`), with keyboard `Add`, `Move up`, `Move down`, and `Remove` buttons.
  - `PolicyPickerDialog.tsx`: Multi-tick Policy Centre picker + `Open the Policy Centre` link (`/admin/policies`).
  - `CreateCustomAcceptanceDialog.tsx`: `DocumentImportButton` (`.docx`, `.md`, `.pdf` via `@/lib/docconvert`), `SafePolicyText` preview, and `compliance.policies.admin.createCustomAcceptance` (`useStepUp`).
  - `OnboardingPreviewDialog.tsx`: Inert desktop/phone width preview (`onboarding.admin.preview`) rendering `WelcomeSlideContent`, `PolicyStepReviewForm` (`@/lib/agreementGate`), and dry-run background automation summaries without recording acceptances, running actions, or ending sessions.
  - `PublishOnboardingDialog.tsx`: Required `Change summary`, `Ask customers who already finished to go through it again` (`requireRepeat`), automation-off warning, `useStepUp`, and `ONBOARDING_DRAFT_INVALID` field recovery.
  - `VersionsTab.tsx`: Published version table (`Version`, `Audience`, `Change summary`, `Started`, `Completed`, `Declined`, `Published`), read-only step inspection, and `Copy to draft`.

## Security, Privacy & Accessibility Invariants

- Never reads or writes browser storage APIs and never injects raw HTML; slide and policy previews use `WelcomeSlideContent` and `SafePolicyText` / `PolicyStepReviewForm`.
- Never stores copied policy text or secrets in wizard definitions (`policy` and `custom_acceptance` steps store `policyPublicId` only; automation steps use allowlisted `OnboardingEmbeddedAction` keys).
- Designed and tested against WCAG 2.2 AA from 320 px wide, with 44 px minimum touch targets, single visible `<h1>`, keyboard alternatives for all canvas actions, and light/dark `axe` verification.
