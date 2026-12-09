/**
 * Increment 12 D7: the customer welcome wizard at `/welcome` (transition route, full screen).
 *
 * The server decides everything (`onboarding.runner.state`): this page only shows the current screen and sends
 * the customer's choice with `{ wizardVersionPublicId, stepKey, expectedRowVersion }` (plus the policy version and
 * content hash of exactly what was shown). Phases:
 * - `pre_mfa`: intro slides paged on the client (links as plain text), then identity's `MfaEnrolmentSlot`.
 *   Nothing is written to the onboarding module in this phase.
 * - `needs_enter`: calls `runner.enter` once (idempotent) and shows the result.
 * - `active`: info slide / policy / custom acceptance (compliance's `PolicyStepReviewForm`), blocked, or finished.
 * Conflicts (`ONBOARDING_VERSION_CHANGED`, `POLICY_VERSION_CHANGED`, a stale step) reload the state with a polite
 * status message. A decline that ends the session clears the client like sign-out and opens `/signed-out`.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import type { OnboardingRunnerState } from "@shared/onboardingWizard";
import { MfaEnrolmentSlot } from "@/app/slots";
import { MFA_CODES_DESCRIPTION, MFA_CODES_TITLE, useMfaEnrolmentStage } from "@/features/auth/components/MfaEnrolmentPanel";
import { PolicyStepReviewForm } from "@/lib/agreementGate";
import { ME_QUERY_KEY } from "@/lib/authApi";
import { clearClientCaches, useSignOut } from "@/lib/signOut";
import { errorMessage, safeError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui";
import {
  BlockedStepView,
  DeclineDialog,
  DeclinedStayNotice,
  FinishStepView,
  InfoStepView,
  LoadErrorStepView,
  LoadingStepView,
  StepHeading,
  WelcomeFrame,
} from "./RunnerViews";
import { WELCOME_COPY } from "./copy";

type ActiveState = Extract<OnboardingRunnerState, { phase: "active" }>;
type PreMfaState = Extract<OnboardingRunnerState, { phase: "pre_mfa" }>;

/** Status line for a conflict, or null when the error is not a conflict (shown next to the control instead). */
export function conflictStatus(error: unknown): string | null {
  const safe = safeError(error);
  if (!safe || safe.domainCode !== "CONFLICT") return null;
  if (safe.reasonCode === "ONBOARDING_VERSION_CHANGED") return WELCOME_COPY.versionChanged;
  if (safe.reasonCode === "POLICY_VERSION_CHANGED") return WELCOME_COPY.policyChanged;
  return WELCOME_COPY.stepChanged;
}

/** Moves focus to the step heading whenever the screen changes (not on every render). */
function useFocusOnChange(key: string) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [key]);
  return ref;
}

export default function WelcomePage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const signOut = useSignOut();
  const [signingOut, setSigningOut] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const stateKey = trpc.onboarding.runner.state.queryKey();
  const query = useQuery(trpc.onboarding.runner.state.queryOptions(undefined, { staleTime: 0, refetchOnWindowFocus: false }));

  const handleSignOut = () => {
    setSigningOut(true);
    void signOut().finally(() => setSigningOut(false));
  };
  const put = (next: OnboardingRunnerState) => queryClient.setQueryData(stateKey, next);
  const reload = () => queryClient.invalidateQueries({ queryKey: stateKey });
  const refreshSession = () => queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });

  const enter = useMutation(trpc.onboarding.runner.enter.mutationOptions());
  const state = query.data;
  const title = state?.welcomeTitle ?? WELCOME_COPY.defaultTitle;

  // needs_enter → enter once per version (idempotent on the server); the result replaces the state.
  const enteredFor = useRef<string | null>(null);
  const needsEnterVersion = state?.phase === "needs_enter" ? state.wizardVersionPublicId : null;
  useEffect(() => {
    if (!needsEnterVersion || enteredFor.current === needsEnterVersion) return;
    enteredFor.current = needsEnterVersion;
    enter.mutate(
      { wizardVersionPublicId: needsEnterVersion },
      {
        onSuccess: (next) => queryClient.setQueryData(stateKey, next),
        onError: (err) => {
          enteredFor.current = null;
          const conflict = conflictStatus(err);
          if (conflict) {
            setStatus(conflict);
            void queryClient.invalidateQueries({ queryKey: stateKey });
          }
        },
      },
    );
  }, [needsEnterVersion, enter, queryClient, stateKey]);

  const frame = (children: React.ReactNode, progress?: { step: number | null; total: number | null }) => (
    <WelcomeFrame title={title} stepNumber={progress?.step ?? null} totalSteps={progress?.total ?? null} status={status} statusVisuallyHidden={status === WELCOME_COPY.declinedStay} onSignOut={handleSignOut} signingOut={signingOut}>
      {children}
    </WelcomeFrame>
  );

  if (query.isPending || (state?.phase === "needs_enter" && !enter.isError)) return frame(<LoadingStepView />);
  if (query.isError || !state || enter.isError) {
    return frame(
      <LoadErrorScreen
        message={errorMessage(query.error ?? enter.error)}
        onRetry={() => {
          enteredFor.current = null;
          enter.reset();
          void reload();
        }}
      />,
    );
  }

  if (state.phase === "not_required") {
    return frame(
      <FinishScreen
        onEnter={async () => {
          await refreshSession();
          navigate("/", { replace: true });
        }}
      />,
    );
  }

  if (state.phase === "pre_mfa") {
    return (
      <PreMfa
        key={state.wizardVersionPublicId}
        state={state}
        frame={frame}
        onMfaDone={async () => {
          await refreshSession();
          await reload();
        }}
      />
    );
  }

  // Entering failed (handled above) or is about to run: never show a half-entered runner.
  if (state.phase === "needs_enter") return frame(<LoadingStepView />);

  return (
    <Active
      key={state.wizardVersionPublicId}
      state={state}
      frame={frame}
      put={put}
      setStatus={setStatus}
      onConflict={async (message) => {
        setStatus(message);
        if (message === WELCOME_COPY.versionChanged) enteredFor.current = null;
        await reload();
      }}
      onSignOut={handleSignOut}
      onFinished={async () => {
        await refreshSession();
        navigate("/", { replace: true });
      }}
      onSessionEnded={async () => {
        queryClient.clear();
        await clearClientCaches();
        navigate("/signed-out?reason=onboarding_declined", { replace: true });
      }}
    />
  );
}

type Frame = (children: React.ReactNode, progress?: { step: number | null; total: number | null }) => React.ReactElement;

function LoadErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  const ref = useFocusOnChange("error");
  return <LoadErrorStepView headingRef={ref} message={message} onRetry={onRetry} />;
}

function FinishScreen({ onEnter }: { onEnter: () => Promise<void> }) {
  const ref = useFocusOnChange("finished");
  const [busy, setBusy] = useState(false);
  return (
    <FinishStepView
      headingRef={ref}
      busy={busy}
      onEnter={() => {
        setBusy(true);
        void onEnter().finally(() => setBusy(false));
      }}
    />
  );
}

/** Before MFA: client-side slide paging, then the MFA enrolment (assurance's unchanged procedures). */
function PreMfa({ state, frame, onMfaDone }: { state: PreMfaState; frame: Frame; onMfaDone: () => Promise<void> }) {
  // Recovery codes still to acknowledge: the slides were already seen; go straight to the MFA screen.
  const [index, setIndex] = useState(state.mfaPendingStep === "acknowledge_recovery_codes" ? state.preMfaSlides.length : 0);
  const slide = state.preMfaSlides[index];
  // After "Verify and continue" the panel switches to the recovery codes: retitle the step and move focus to it.
  const codes = useMfaEnrolmentStage() === "codes";
  const ref = useFocusOnChange(slide ? `slide-${slide.stepKey}` : codes ? "mfa-codes" : "mfa");
  if (slide) {
    return frame(
      <InfoStepView
        headingRef={ref}
        title={slide.title}
        body={slide.body}
        highlights={slide.highlights}
        buttonLabel={slide.buttonLabel}
        linksAsText
        canGoBack={index > 0}
        onBack={() => setIndex(index - 1)}
        onContinue={() => setIndex(index + 1)}
      />,
      { step: index + 1, total: state.totalSteps },
    );
  }
  const fallbackPath = codes || state.mfaPendingStep === "acknowledge_recovery_codes" ? "/mfa/recovery-codes" : "/mfa/enrol";
  return frame(
    <div className="min-w-0" data-rp-welcome-step="mfa">
      <StepHeading headingRef={ref}>{codes ? MFA_CODES_TITLE : WELCOME_COPY.mfaTitle}</StepHeading>
      <p className="mt-3 mb-5 text-[0.9375rem] break-words text-body">
        {codes ? MFA_CODES_DESCRIPTION : state.mfaStep.intro.trim() || WELCOME_COPY.mfaIntroFallback}
      </p>
      <MfaEnrolmentSlot onComplete={onMfaDone} />
      <p className="mt-5 text-sm text-muted">
        If the setup does not load, <Link href={fallbackPath} className="font-medium text-action underline underline-offset-2">open two-step verification setup</Link>.
      </p>
    </div>,
    { step: state.mfaStepNumber, total: state.totalSteps },
  );
}

interface ActiveProps {
  state: ActiveState;
  frame: Frame;
  put: (next: OnboardingRunnerState) => void;
  setStatus: (status: string | null) => void;
  onConflict: (message: string) => Promise<void>;
  onSignOut: () => void;
  onFinished: () => Promise<void>;
  onSessionEnded: () => Promise<void>;
}

function Active({ state, frame, put, setStatus, onConflict, onSignOut, onFinished, onSessionEnded }: ActiveProps) {
  const trpc = useTRPC();
  const advance = useMutation(trpc.onboarding.runner.advance.mutationOptions());
  const goBack = useMutation(trpc.onboarding.runner.goBack.mutationOptions());
  const decline = useMutation(trpc.onboarding.runner.decline.mutationOptions());
  const [error, setError] = useState<string | null>(null);
  const [declineOpen, setDeclineOpen] = useState(false);
  const screen = state.currentScreen;
  const screenKey =
    state.status === "blocked"
      ? "blocked"
      : state.status === "completed" || !screen
        ? "finished"
        : screen.type === "info" || screen.type === "mfa_info"
          ? `${screen.stepKey}:${screen.type}`
          : `${screen.stepKey}:${screen.policyVersionPublicId}`;
  const ref = useFocusOnChange(screenKey);
  const base = { wizardVersionPublicId: state.wizardVersionPublicId, expectedRowVersion: state.rowVersion };
  const busy = advance.isPending || goBack.isPending || decline.isPending;
  const progress = { step: state.stepNumber, total: state.totalSteps };

  /** Runs a write; a conflict reloads the state with a status message, anything else shows next to the control. */
  async function run<T>(write: () => Promise<T>, done: (value: T) => void | Promise<void>) {
    setError(null);
    try {
      const value = await write();
      await done(value);
    } catch (err) {
      const conflict = conflictStatus(err);
      if (conflict) await onConflict(conflict);
      else setError(errorMessage(err));
      throw err;
    }
  }
  const quiet = (promise: Promise<unknown>) => void promise.catch(() => undefined);

  if (state.status === "blocked") return frame(<BlockedStepView headingRef={ref} onSignOut={onSignOut} />);
  if (state.status === "completed" || !screen) return frame(<FinishScreen onEnter={onFinished} />);

  if (screen.type === "info") {
    return frame(
      <InfoStepView
        headingRef={ref}
        title={screen.title}
        body={screen.body}
        highlights={screen.highlights}
        buttonLabel={screen.buttonLabel}
        linksAsText={screen.linksAsText}
        canGoBack={screen.canGoBack}
        busy={busy}
        error={error}
        onBack={() => quiet(run(() => goBack.mutateAsync({ ...base, stepKey: screen.stepKey }), (next) => { setStatus(null); put(next); }))}
        onContinue={() => quiet(run(() => advance.mutateAsync({ ...base, stepKey: screen.stepKey }), (next) => { setStatus(null); put(next); }))}
      />,
      progress,
    );
  }

  if (screen.type === "mfa_info") {
    const detail =
      screen.method === "email"
        ? "Each time you sign in, we'll send a 6-digit code to your e-mail address. You don't need to install an authenticator app."
        : screen.method === "both"
          ? "You can verify your sign-in with a 6-digit code sent to your e-mail address, or set up an authenticator app or passkey later from your Security settings."
          : "Your account uses an authenticator app or passkey to verify your sign-in.";
    return frame(
      <div className="min-w-0 space-y-5" data-rp-welcome-step="mfa_info">
        <StepHeading headingRef={ref}>How you&apos;ll verify your sign-in</StepHeading>
        {screen.intro ? <p className="text-sm text-body">{screen.intro}</p> : null}
        <p className="text-sm text-body">{detail}</p>
        {error ? (
          <p role="alert" className="text-sm font-medium text-danger">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-3 pt-1">
          {screen.canGoBack ? (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                quiet(
                  run(
                    () => goBack.mutateAsync({ ...base, stepKey: screen.stepKey }),
                    (next) => {
                      setStatus(null);
                      put(next);
                    },
                  ),
                )
              }
            >
              Back
            </Button>
          ) : null}
          <Button
            type="button"
            loading={advance.isPending}
            disabled={busy}
            onClick={() =>
              quiet(
                run(
                  () => advance.mutateAsync({ ...base, stepKey: screen.stepKey }),
                  (next) => {
                    setStatus(null);
                    put(next);
                  },
                ),
              )
            }
          >
            {screen.buttonLabel}
          </Button>
        </div>
      </div>,
      progress,
    );
  }

  const evidence = { ...base, stepKey: screen.stepKey, policyVersionPublicId: screen.policyVersionPublicId, contentHash: screen.contentHash };
  return frame(
    <div className="min-w-0" data-rp-welcome-step={screen.type}>
      <div className="mb-4">
        <StepHeading headingRef={ref}>{WELCOME_COPY.policyHeading}</StepHeading>
      </div>
      {screen.declinedStay ? <DeclinedStayNotice /> : null}
      <PolicyStepReviewForm
        title={screen.title}
        versionLabel={screen.versionLabel}
        text={screen.bodyText}
        contentFormat={screen.contentFormat}
        signatureMode={screen.signatureMode}
        expectedNameHint={screen.expectedNameHint}
        busy={busy}
        error={error}
        onAccept={({ signerName }) =>
          run(
            () => advance.mutateAsync({ ...evidence, ...(signerName !== undefined ? { signerName } : {}) }),
            (next) => {
              setStatus(null);
              put(next);
            },
          ).catch(() => undefined)
        }
        onDecline={() => setDeclineOpen(true)}
      />
      <DeclineDialog
        open={declineOpen}
        onOpenChange={setDeclineOpen}
        onDecline={screen.onDecline}
        onConfirm={() =>
          run(
            () => decline.mutateAsync(evidence),
            async (result) => {
              if (result.outcome === "session_ended") {
                await onSessionEnded();
                return;
              }
              setStatus(WELCOME_COPY.declinedStay);
              put(result.state);
            },
          )
        }
      />
    </div>,
    progress,
  );
}
