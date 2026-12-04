/**
 * Increment 12 D7: presentational screens of the customer welcome wizard (`/welcome`). No network calls here;
 * `WelcomePage` wires them to `onboarding.runner.*`. Full screen inside the transition frame (PublicFrame +
 * AuthLayout), one step per screen, 44 px targets, wraps from 320 px, Sign out always available.
 */
import { ArrowLeft, CheckCircle2, LogOut, ShieldAlert } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { AuthLayout } from "@/features/auth/components/AuthLayout";
import { Button, Callout, ConfirmDialog, Skeleton } from "@/ui";
import { WelcomeSlideContent } from "../shared/WelcomeSlideContent";
import { WELCOME_COPY } from "./copy";

export interface WelcomeFrameProps {
  title: string;
  stepNumber?: number | null;
  totalSteps?: number | null;
  /** Polite announcement (version changed, policy updated, declined and staying…). */
  status?: string | null;
  /** The screen already shows the status text (e.g. the declined-policy callout): announce it, but don't show it twice. */
  statusVisuallyHidden?: boolean;
  onSignOut: () => void;
  signingOut?: boolean;
  children: ReactNode;
}

export function WelcomeFrame({ title, stepNumber, totalSteps, status, statusVisuallyHidden = false, onSignOut, signingOut = false, children }: WelcomeFrameProps) {
  const showProgress = !!stepNumber && !!totalSteps && totalSteps > 0;
  const percent = showProgress ? Math.min(100, Math.max(0, Math.round((stepNumber / totalSteps) * 100))) : 0;
  return (
    <AuthLayout
      wide
      title={title.trim() || WELCOME_COPY.defaultTitle}
      description={
        showProgress ? (
          <div className="flex min-w-0 flex-col gap-2" data-rp-welcome-progress="">
            <p className="text-sm font-medium text-body">{WELCOME_COPY.progress(stepNumber, totalSteps)}</p>
            <div aria-hidden="true" className="h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken rp-forced-border">
              <div className="h-full rounded-full bg-action motion-safe:transition-[width] motion-safe:duration-300" style={{ width: `${percent}%` }} />
            </div>
          </div>
        ) : null
      }
      below={
        <Button variant="ghost" className="min-h-11" onClick={onSignOut} loading={signingOut} disabled={signingOut} data-rp-welcome-sign-out="">
          <LogOut aria-hidden="true" />
          {WELCOME_COPY.signOut}
        </Button>
      }
    >
      <p role="status" className={statusVisuallyHidden ? "sr-only" : "mb-4 text-sm break-words text-body empty:hidden"} data-rp-welcome-status="">
        {status ?? ""}
      </p>
      {children}
    </AuthLayout>
  );
}

/** Action row: primary last on wide screens, full-width stacked on phones. */
function Actions({ children }: { children: ReactNode }) {
  return <div className="mt-6 flex min-w-0 flex-col-reverse gap-3 xs:flex-row xs:flex-wrap xs:justify-end">{children}</div>;
}

export interface InfoStepViewProps {
  title: string;
  body: string;
  highlights?: readonly string[];
  buttonLabel?: string | null;
  linksAsText: boolean;
  canGoBack: boolean;
  onBack?: () => void;
  onContinue: () => void;
  busy?: boolean;
  error?: string | null;
  headingRef?: Ref<HTMLHeadingElement>;
}

export function InfoStepView({ title, body, highlights, buttonLabel, linksAsText, canGoBack, onBack, onContinue, busy = false, error, headingRef }: InfoStepViewProps) {
  return (
    <div className="min-w-0" data-rp-welcome-step="info">
      <WelcomeSlideContent title={title} body={body} highlights={highlights ?? []} linksAsText={linksAsText} headingRef={headingRef} />
      {error ? <ErrorLine>{error}</ErrorLine> : null}
      <Actions>
        {canGoBack && onBack ? (
          <Button variant="secondary" className="min-h-11" onClick={onBack} disabled={busy}>
            <ArrowLeft aria-hidden="true" />
            {WELCOME_COPY.back}
          </Button>
        ) : null}
        <Button className="min-h-11" onClick={onContinue} loading={busy} disabled={busy}>
          {buttonLabel?.trim() || WELCOME_COPY.continue}
        </Button>
      </Actions>
    </div>
  );
}

function ErrorLine({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="mt-4 text-sm font-medium break-words text-danger" data-rp-welcome-error="">
      {children}
    </p>
  );
}

export function StepHeading({ headingRef, children }: { headingRef?: Ref<HTMLHeadingElement>; children: ReactNode }) {
  return (
    <h2 ref={headingRef} tabIndex={-1} className="text-xl font-semibold tracking-tight break-words text-ink outline-none">
      {children}
    </h2>
  );
}

export function BlockedStepView({ headingRef, onSignOut }: { headingRef?: Ref<HTMLHeadingElement>; onSignOut: () => void }) {
  return (
    <div className="min-w-0" data-rp-welcome-step="blocked">
      <div className="flex min-w-0 items-start gap-3">
        <ShieldAlert aria-hidden="true" className="mt-1 size-6 shrink-0 text-warning" />
        <StepHeading headingRef={headingRef}>{WELCOME_COPY.blockedTitle}</StepHeading>
      </div>
      <p className="mt-3 text-[0.9375rem] break-words text-body">{WELCOME_COPY.blockedBody}</p>
      <Actions>
        <Button className="min-h-11" onClick={onSignOut}>
          {WELCOME_COPY.signOut}
        </Button>
      </Actions>
    </div>
  );
}

export function FinishStepView({ headingRef, onEnter, busy = false }: { headingRef?: Ref<HTMLHeadingElement>; onEnter: () => void; busy?: boolean }) {
  return (
    <div className="min-w-0" data-rp-welcome-step="finished">
      <div className="flex min-w-0 items-start gap-3">
        <CheckCircle2 aria-hidden="true" className="mt-1 size-6 shrink-0 text-success" />
        <StepHeading headingRef={headingRef}>{WELCOME_COPY.finishTitle}</StepHeading>
      </div>
      <p className="mt-3 text-[0.9375rem] break-words text-body">{WELCOME_COPY.finishBody}</p>
      <Actions>
        <Button className="min-h-11" onClick={onEnter} loading={busy} disabled={busy}>
          {WELCOME_COPY.enterPortal}
        </Button>
      </Actions>
    </div>
  );
}

export function LoadingStepView() {
  return (
    <div role="status" aria-label={WELCOME_COPY.loading} className="flex flex-col gap-3" data-rp-welcome-step="loading">
      <Skeleton className="h-7 w-2/3" />
      <Skeleton lines={4} />
    </div>
  );
}

export function LoadErrorStepView({ message, onRetry, headingRef }: { message?: string | null; onRetry: () => void; headingRef?: Ref<HTMLHeadingElement> }) {
  return (
    <div className="min-w-0" data-rp-welcome-step="error">
      <StepHeading headingRef={headingRef}>{WELCOME_COPY.loadError}</StepHeading>
      {message ? <p className="mt-3 text-sm break-words text-body">{message}</p> : null}
      <Actions>
        <Button className="min-h-11" onClick={onRetry}>
          {WELCOME_COPY.tryAgain}
        </Button>
      </Actions>
    </div>
  );
}

/** Shown while a declined "stay" policy waits for acceptance. */
export function DeclinedStayNotice() {
  return (
    <Callout tone="warning" className="mb-4">
      {WELCOME_COPY.declinedStay}
    </Callout>
  );
}

export interface DeclineDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDecline: "end_session" | "stay";
  /** Throw to keep the dialog open (the page shows the error). */
  onConfirm: () => Promise<void>;
}

export function DeclineDialog({ open, onOpenChange, onDecline, onConfirm }: DeclineDialogProps) {
  const copy = onDecline === "end_session" ? WELCOME_COPY.decline.endSession : WELCOME_COPY.decline.stay;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={copy.title}
      description={copy.body}
      confirmLabel={copy.confirm}
      cancelLabel={WELCOME_COPY.decline.cancel}
      destructive
      onConfirm={onConfirm}
    />
  );
}
