/**
 * Increment 12 (D2): the authenticator-app enrolment body (QR code, setup key, code confirmation, then the
 * recovery codes) shared by the standalone `/mfa/enrol` page and the welcome wizard's `/welcome` screen (through
 * the lazy `MfaEnrolmentSlot` in `@/app/slots`). Uses assurance's unchanged procedures. The host owns the page
 * heading (`showHeading` renders a focusable h2 for embedded use) and what happens next (`onComplete`, called
 * after the codes are acknowledged, or straight after confirmation when no codes were issued).
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useAuthApi } from "@/lib/authApi";
import { clearRecoveryBatch, stageRecoveryBatch, useRecoveryBatch } from "@/lib/recoveryBatch";
import { useSession } from "@/lib/session";
import { errorMessage, safeError } from "@/lib/trpc";
import { Button, CopyButton, ErrorState, Field, Input, Skeleton } from "@/ui";
import { FormError, SessionRefreshRetry, useFocusOnError } from "./bits";
import { RecoveryCodesPanel } from "./RecoveryCodesPanel";

export function groupKey(secret: string): string {
  return secret.replace(/\s+/g, "").replace(/(.{4})/g, "$1 ").trim();
}

export const MFA_ENROL_TITLE = "Set up two-step verification";
export const MFA_ENROL_DESCRIPTION =
  "ReadyPackets requires an authenticator app (such as 1Password, Microsoft Authenticator or Google Authenticator) for every account.";
export const MFA_CODES_TITLE = "Save your recovery codes";
export const MFA_CODES_DESCRIPTION = "Authenticator app connected. One last step.";

export interface MfaEnrolmentPanelProps {
  /** Called once enrolment (and recovery-code acknowledgement, when codes were issued) is complete. */
  onComplete: () => void | Promise<void>;
  /** Embedded hosts (the welcome wizard): render the step's own h2 title and description. */
  showHeading?: boolean;
}

/** True while the panel is showing the recovery codes (hosts use it to pick their page title). */
export function useMfaEnrolmentStage(): "setup" | "codes" {
  return useRecoveryBatch() ? "codes" : "setup";
}

export function MfaEnrolmentPanel({ onComplete, showHeading = false }: MfaEnrolmentPanelProps) {
  const api = useAuthApi();
  const { me } = useSession();
  const batch = useRecoveryBatch();
  // The TOTP seed lives ONLY in this component's state (never in the TanStack query/mutation caches) and is
  // dropped on confirmation and unmount.
  type Setup = Awaited<ReturnType<typeof api.beginTotpEnrollment>>;
  const [setup, setSetup] = useState<Setup | null>(null);
  const [beginError, setBeginError] = useState<unknown>(null);
  const mounted = useRef(true);
  const started = useRef(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [completedStep, setCompletedStep] = useState<"acknowledged" | "enrolled" | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const errorRef = useFocusOnError(error);

  const finishStep = useCallback(async (kind: "acknowledged" | "enrolled") => {
    setCompletedStep(kind);
    setRetrying(true);
    try {
      await onComplete();
    } catch (err) {
      if (!mounted.current) return;
      const lead =
        kind === "acknowledged"
          ? "Your recovery codes are saved as acknowledged, but we couldn't continue right now."
          : "Your authenticator app is connected, but we couldn't continue right now.";
      setRefreshError(`${lead} ${errorMessage(err, "Try again.")}`);
      setRefreshAttempt((n) => n + 1);
    } finally {
      if (mounted.current) setRetrying(false);
    }
  }, [onComplete]);

  const start = useCallback(() => {
    setBeginError(null);
    api.beginTotpEnrollment().then(
      (value) => mounted.current && setSetup(value),
      (err: unknown) => mounted.current && setBeginError(err),
    );
  }, [api]);

  // Start enrolment only while the session still asks for it. Once confirmation staged a recovery batch, or the
  // session no longer lists `enroll_mfa` (TOTP is set), a remount must not call beginTotpEnrollment again —
  // the server refuses it (TRANSITION_NOT_PERMITTED).
  const enrolPending = me ? me.pendingSteps.includes("enroll_mfa") : null;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      setSetup(null);
    };
  }, []);
  useEffect(() => {
    if (started.current || batch || completedStep !== null || enrolPending !== true) return;
    started.current = true;
    start();
  }, [batch, completedStep, enrolPending, start]);

  const confirm = async (event: FormEvent) => {
    event.preventDefault();
    const cleaned = code.replace(/\s+/g, "");
    if (!/^\d{6,8}$/.test(cleaned)) {
      setError("Enter the 6-digit code shown in your authenticator app.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const result = await api.confirmTotpEnrollment({ code: cleaned });
      setCode("");
      setSetup(null);
      if (result.recoveryCodes && result.recoverySetId) {
        // Stage first: a session refresh may redirect to /mfa/recovery-codes, which shows the same batch.
        stageRecoveryBatch({ recoveryCodes: result.recoveryCodes, recoverySetId: result.recoverySetId });
      } else {
        await finishStep("enrolled");
      }
    } catch (err) {
      const reason = safeError(err)?.reasonCode;
      if (reason === "TOTP_SETUP_EXPIRED" || reason === "TOTP_SETUP_REPLACED") {
        // The setup key on screen no longer works. Fetch a new one straight away instead of leaving the
        // person retrying codes that can never match.
        setCode("");
        setSetup(null);
        try {
          const fresh = await api.beginTotpEnrollment();
          if (!mounted.current) return;
          setSetup(fresh);
          setError(`${reason === "TOTP_SETUP_EXPIRED" ? "That setup expired" : "A newer setup was started from another sign-in"}, so a new QR code is shown. Remove the earlier ReadyPackets entry from your authenticator app, scan the new QR code, then enter the code it shows.`);
        } catch (beginErr) {
          if (mounted.current) setBeginError(beginErr);
        }
        return;
      }
      setError(errorMessage(err, "That code didn't match. Wait for a new code and try again."));
    } finally {
      setBusy(false);
    }
  };

  if (completedStep !== null) {
    return (
      <div className="flex flex-col gap-5">
        {showHeading ? (
          <PanelHeading
            title={completedStep === "acknowledged" ? MFA_CODES_TITLE : MFA_ENROL_TITLE}
            description={completedStep === "acknowledged" ? MFA_CODES_DESCRIPTION : MFA_ENROL_DESCRIPTION}
          />
        ) : null}
        {refreshError ? (
          <SessionRefreshRetry
            message={refreshError}
            attempt={refreshAttempt}
            retrying={retrying}
            onRetry={() => void finishStep(completedStep)}
          />
        ) : (
          <div role="status" aria-label="Continuing">
            <Skeleton lines={2} />
          </div>
        )}
      </div>
    );
  }

  if (batch) {
    return (
      <div className="flex flex-col gap-5">
        {showHeading ? <PanelHeading title={MFA_CODES_TITLE} description={MFA_CODES_DESCRIPTION} /> : null}
        <RecoveryCodesPanel
          batch={batch}
          onAcknowledge={async (recoverySetId) => {
            await api.acknowledgeRecoveryCodes({ recoverySetId });
            clearRecoveryBatch();
            await finishStep("acknowledged");
          }}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {showHeading ? <PanelHeading title={MFA_ENROL_TITLE} description={MFA_ENROL_DESCRIPTION} /> : null}
      {beginError ? (
        <ErrorState error={beginError} title="We couldn't start setup" onRetry={start} />
      ) : !setup ? (
        <div role="status" aria-label="Preparing setup" className="grid gap-6 sm:grid-cols-[12rem_1fr]">
          <Skeleton className="size-48" />
          <Skeleton lines={4} />
        </div>
      ) : (
        <div className="grid gap-8 sm:grid-cols-[13rem_minmax(0,1fr)]">
          <div className="flex flex-col items-center gap-2">
            <div className="rounded-xl bg-white p-3 shadow-[var(--shadow-card)]">
              <img src={setup.qrDataUrl} alt="QR code to add ReadyPackets to your authenticator app" className="size-44" />
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-5">
            <ol className="list-decimal space-y-1.5 pl-5 text-[0.9375rem] text-body">
              <li>Scan the QR code with your authenticator app.</li>
              <li>Can't scan? Enter the setup key manually.</li>
              <li>Enter the 6-digit code the app shows.</li>
            </ol>
            <div>
              <p className="text-sm font-medium text-ink">Setup key</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <code className="rounded-md bg-surface-sunken px-3 py-2 font-mono text-sm break-all text-ink">{groupKey(setup.secret)}</code>
                <CopyButton value={setup.secret} label="Copy setup key" />
              </div>
              <p className="mt-2 text-sm text-body">This QR code and setup key work for 10 minutes. If they expire, a new QR code is shown.</p>
            </div>
            <FormError message={error} focusRef={errorRef} />
            <form onSubmit={confirm} noValidate className="flex flex-col gap-4">
              <Field label="6-digit code">
                <Input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9 ]*" maxLength={8} value={code} onChange={(e) => setCode(e.target.value)} className="font-mono text-lg tracking-[0.3em]" />
              </Field>
              <Button type="submit" size="lg" loading={busy}>
                Verify and continue
              </Button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function PanelHeading({ title, description }: { title: string; description: string }) {
  return (
    <div>
      <h2 tabIndex={-1} className="text-xl font-semibold text-ink focus:outline-none">{title}</h2>
      <p className="mt-1 text-[0.9375rem] text-body">{description}</p>
    </div>
  );
}
