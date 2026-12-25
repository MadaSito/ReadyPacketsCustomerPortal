# Welcome wizard: customer runner (client)

Increment 12 D7. Owner: UI foundation maintainer. Server contract: `server/modules/onboarding/API.md` and `docs/engineering/INCREMENT_12_CONTRACT.md`.

## Exports

| Export | From | Purpose |
| --- | --- | --- |
| `onboardingCustomerRoutes` | `customer/index.ts` | Route list registered by the shell (`features/onboarding/routes.tsx`). |
| `WelcomePage` (default) | `customer/WelcomePage.tsx` | The `/welcome` runner. |
| `SignedOutPage` (default) | `customer/SignedOutPage.tsx` | Public `/signed-out` page. |
| `WelcomeFrame`, `InfoStepView`, `StepHeading`, `BlockedStepView`, `FinishStepView`, `LoadingStepView`, `LoadErrorStepView`, `DeclinedStayNotice`, `DeclineDialog` | `customer/RunnerViews.tsx` | Presentational screens. They make no data calls. |
| `WELCOME_COPY`, `SIGNED_OUT_COPY`, `SIGNED_OUT_REASONS`, `SIGNED_OUT_SIGN_IN`, `signedOutReasonOf` | `customer/copy.ts` | Every customer-facing text. |
| `WelcomeSlideContent`, `slideBodyForDisplay` | `shared/WelcomeSlideContent.tsx` | Slide renderer shared with the admin preview (recovery ops maintainer). |

## Routes

| Path | Access | Behaviour |
| --- | --- | --- |
| `/welcome` | `transition` | Full-screen runner using the AuthLayout conventions. |
| `/signed-out` | `public` | Shows fixed text for each listed `reason`. It never repeats the query, and unknown reasons get the default text. |

## Phases handled by `/welcome` (`trpc.onboarding.runner.state`)

- `pre_mfa`: The slides page on the client and write nothing to the server, and links show as plain text. The MFA screen comes next (`MfaEnrolmentSlot`) and keeps Sign out plus a link to `/mfa/enrol` (or `/mfa/recovery-codes`). When recovery codes are still to be acknowledged, the runner opens on the MFA screen. Once the codes appear (identity's `useMfaEnrolmentStage() === "codes"`), the step is retitled "Save your recovery codes" and focus moves to that heading.
- `needs_enter`: The runner calls `runner.enter({ wizardVersionPublicId })` once for each version, then shows the state that comes back.
- `active`:
  - info screen → `advance`.
  - Back calls `goBack` and shows only when `canGoBack` is set.
  - policy and custom acceptance use `PolicyStepReviewForm`. Accept calls `advance` with `policyVersionPublicId`, `contentHash` and an optional `signerName`, all taken from the screen that was shown.
  - Decline opens a confirmation that states the consequence, then calls `decline`.
  - `blocked` shows "We can't finish your setup right now" and Sign out. It never shows codes.
  - `completed` shows the finish screen, which refreshes the session and goes to `/`.
- `not_required`: shows the finish screen.

Every write carries `{ wizardVersionPublicId, stepKey, expectedRowVersion }`.

## Declines and conflicts

- `decline` → `session_ended`: the runner clears the query cache and client caches, as sign-out does, then goes to `/signed-out?reason=onboarding_declined`. The server has already cleared the cookie.
- `decline` → `stay`: the runner shows the returned state with the on-screen notice. The status line announces the same text but is visually hidden (`statusVisuallyHidden`), so the sentence is shown once and announced once.
- `CONFLICT` with reason `ONBOARDING_VERSION_CHANGED`, `POLICY_VERSION_CHANGED` or any other reason: the runner shows a polite message in `p[role=status][data-rp-welcome-status]` and reloads the state. A version change runs `enter` again.

## Accessibility

- The header shows "Step n of m", the h1 is the wizard title, and focus moves to each step's h2 heading.
- Targets are 44 px. Axe passes in light and dark modes (see the tests).
- Third-party analytics never load on `/welcome` or `/signed-out`, because `features/integrations/consent` allows only the exact `/privacy` and `/terms` paths. A test enforces this.

## Tests

- `customer/runnerViews.test.tsx` (18)
- `customer/welcomePage.test.tsx` (10, mocked tRPC)
- `shared/welcomeSlide.test.tsx` (7)

All use synthetic data only.
