/**
 * Step-up re-authentication. `useStepUp().run(action)` executes `action`; if the server answers
 * STEP_UP_REQUIRED (safeError(err).domainCode), a dialog collects the password plus a second factor
 * (authenticator code, e-mail code, recovery code or passkey), calls assurance.stepUp, then retries `action` ONCE.
 * Cancelling rejects with StepUpCancelledError. The server stays the authority (fresh step-up ≤ 10 min).
 */
import { startAuthentication } from "@simplewebauthn/browser";
import { KeyRound } from "lucide-react";
import { useCallback, useContext, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useAuthApi, type AssuranceState, type SecondFactorInput } from "@/lib/authApi";
import {
  deriveFactorMethods,
  EMAIL_CODE_UNIFORM_ERROR,
  normalizeEmailCode,
  type ChallengeFactorMethod,
  type EmailCodeUnavailableReason,
  type MfaMethod,
} from "@/lib/mfaMethod";
import { RateLimitCountdown, retryDelaySeconds } from "@/lib/RateLimitCountdown";
import { errorMessage, safeError } from "@/lib/trpc";
import { Button } from "./Button";
import { EmailCodePanel } from "./EmailCodePanel";
import { Callout } from "./Feedback";
import { Field, Input, RadioGroup } from "./Field";
import { Dialog } from "./Overlay";
import { isStepUpRequired, StepUpCancelledError, StepUpContext, type StepUpApi } from "./stepUpContext";

export { isStepUpRequired, StepUpCancelledError, type StepUpApi } from "./stepUpContext";

export function useStepUp(): StepUpApi {
  const ctx = useContext(StepUpContext);
  if (!ctx) throw new Error("StepUpProvider missing (it is mounted by the app providers)");
  return ctx;
}

type Method = ChallengeFactorMethod;

interface StepUpFactors {
  method: MfaMethod;
  totp: boolean;
  passkey: boolean;
  recoveryCodesRemaining: number;
  emailCodeAvailable: boolean;
  emailCodeUnavailableReason: EmailCodeUnavailableReason | null;
}

interface Pending {
  reason?: string;
  resolve: (ok: boolean) => void;
}

const DEFAULT_FACTORS: StepUpFactors = {
  method: "authenticator",
  totp: true,
  passkey: false,
  recoveryCodesRemaining: 0,
  emailCodeAvailable: true,
  emailCodeUnavailableReason: null,
};

function toStepUpFactors(s: AssuranceState): StepUpFactors {
  return {
    method: s.method ?? "authenticator",
    totp: s.totpEnrolled,
    passkey: s.passkeyCount > 0,
    recoveryCodesRemaining: s.recoveryCodesRemaining,
    emailCodeAvailable: s.emailCodeAvailable ?? true,
    emailCodeUnavailableReason: s.emailCodeUnavailableReason ?? null,
  };
}

export function StepUpProvider({ children }: { children: ReactNode }) {
  const api = useAuthApi();
  const [pending, setPending] = useState<Pending | null>(null);
  const [factors, setFactors] = useState<StepUpFactors>(DEFAULT_FACTORS);
  const pendingRef = useRef<Pending | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const request = useCallback(
    (options?: { reason?: string; preserveOpener?: boolean }) =>
      new Promise<boolean>((resolve) => {
        if (!options?.preserveOpener) {
          openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        const next = { reason: options?.reason, resolve };
        pendingRef.current = next;
        setPending(next);
        api.assuranceState().then(
          (s) => setFactors(toStepUpFactors(s)),
          () => setFactors(DEFAULT_FACTORS),
        );
      }),
    [api],
  );

  const run = useCallback(
    async <T,>(action: () => Promise<T>, options?: { reason?: string }): Promise<T> => {
      // Capture opener before `action()` runs so buttons that become `disabled` while pending
      // (which blurs them to `document.body` in Chromium) still receive focus back on Escape/cancel.
      const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (trigger && trigger !== document.body) {
        openerRef.current = trigger;
      }
      try {
        return await action();
      } catch (error) {
        if (!isStepUpRequired(error)) throw error;
        const ok = await request({
          ...options,
          preserveOpener: Boolean(trigger && trigger !== document.body),
        });
        if (!ok) throw new StepUpCancelledError();
        return action();
      }
    },
    [request],
  );

  const finish = (ok: boolean) => {
    const returnTo = !ok ? openerRef.current : null;
    pendingRef.current?.resolve(ok);
    pendingRef.current = null;
    setPending(null);
    if (returnTo) {
      // Defer one frame so callers' `finally` blocks can clear `disabled` before restoring focus.
      // Only restore if focus dropped to body/null so consumers that focus another field on cancel keep it.
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (
          (active === null || active === document.body) &&
          returnTo.isConnected &&
          !returnTo.hasAttribute("disabled")
        ) {
          returnTo.focus();
        }
      });
    }
  };

  const value = useMemo(() => ({ run, request }), [run, request]);
  const dialogKey = `${factors.method}-${factors.totp}-${factors.passkey}-${factors.emailCodeAvailable}`;
  return (
    <StepUpContext.Provider value={value}>
      {children}
      {pending ? <StepUpDialog key={dialogKey} reason={pending.reason} factors={factors} onDone={finish} returnFocusRef={openerRef} /> : null}
    </StepUpContext.Provider>
  );
}

const METHOD_LABELS: Record<Method, string> = {
  passkey: "Passkey",
  totp: "Authenticator app code",
  email_code: "E-mail code",
  recovery_code: "Recovery code",
};

function StepUpDialog({
  reason,
  factors,
  onDone,
  returnFocusRef,
}: {
  reason?: string;
  factors: StepUpFactors;
  onDone: (ok: boolean) => void;
  returnFocusRef: React.RefObject<HTMLElement | null>;
}) {
  const api = useAuthApi();
  const allowed = deriveFactorMethods(
    {
      method: factors.method,
      totpEnrolled: factors.totp,
      passkeyCount: factors.passkey ? 1 : 0,
      recoveryCodesRemaining: factors.recoveryCodesRemaining,
      emailCodeAvailable: factors.emailCodeAvailable,
      emailCodeUnavailableReason: factors.emailCodeUnavailableReason,
    },
    { allowRecoveryCode: true },
  );
  const [password, setPassword] = useState("");
  const [method, setMethod] = useState<Method>(allowed[0] ?? "totp");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const cleaned = method === "email_code" ? normalizeEmailCode(code) : code.replace(/\s+/g, "");
    if (!password || (method !== "passkey" && !cleaned)) {
      setError("Enter your password and verification code.");
      return;
    }
    if (method === "email_code" && !/^\d{6}$/.test(cleaned)) {
      setError("Enter the 6-digit code sent to your e-mail.");
      return;
    }
    setFailure(null);
    setBusy(true);
    try {
      let factor: SecondFactorInput;
      if (method === "passkey") {
        const challenge = await api.beginPasskeyAuthentication({ purpose: "step_up" });
        const response = await startAuthentication({
          optionsJSON: challenge.options as Parameters<typeof startAuthentication>[0]["optionsJSON"],
        });
        factor = { method: "passkey", challengeId: challenge.challengeId, response };
      } else {
        factor = { method, code: cleaned };
      }
      await api.stepUp({ password, factor });
      setPassword("");
      setCode("");
      onDone(true);
    } catch (err) {
      setFailure(err);
      if (err instanceof Error && err.name === "NotAllowedError") {
        setError("The passkey request was cancelled or timed out.");
      } else if (method === "email_code") {
        const reasonCode = safeError(err)?.reasonCode;
        const isRateOrLock =
          retryDelaySeconds(err) !== null ||
          reasonCode === "EMAIL_CODE_COOLDOWN" ||
          reasonCode === "EMAIL_CODE_DAILY_LIMIT" ||
          safeError(err)?.domainCode === "RATE_LIMITED";
        setError(isRateOrLock ? errorMessage(err, EMAIL_CODE_UNIFORM_ERROR) : EMAIL_CODE_UNIFORM_ERROR);
      } else {
        setError(errorMessage(err, "Verification failed. Check your details and try again."));
      }
    } finally {
      setBusy(false);
    }
  };

  const options = allowed.map((m) => ({ value: m, label: METHOD_LABELS[m] }));
  const canSubmit = !(method === "email_code" && !factors.emailCodeAvailable);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onDone(false)}
      dismissible={!busy}
      returnFocusRef={returnFocusRef}
      title="Confirm it's you"
      description={reason ?? "This action needs a recent verification. Enter your password and a second factor."}
      size="sm"
    >
      <form
        id="rp-step-up"
        onSubmit={submit}
        className="ph-no-capture flex flex-col gap-4"
        data-clarity-mask="true"
        noValidate
      >
        {error ? (
          <Callout tone="danger" live="assertive">
            {error}
          </Callout>
        ) : null}
        <RateLimitCountdown error={failure} />
        <Field label="Password" required>
          <Input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        {options.length > 1 ? (
          <RadioGroup
            legend="Second factor"
            options={options}
            value={method}
            onValueChange={(v) => {
              setMethod(v as Method);
              setCode("");
              setError(null);
              setFailure(null);
            }}
          />
        ) : null}
        {method === "email_code" ? (
          <EmailCodePanel
            code={code}
            onCodeChange={setCode}
            available={factors.emailCodeAvailable}
            unavailableReason={factors.emailCodeUnavailableReason}
            preSendHint="Enter your password above, then request a 6-digit e-mail code."
            required
            onSendCode={async () => {
              if (!password) {
                const err = new Error("Enter your password before requesting a code.");
                throw err;
              }
              return api.sendEmailCode({ purpose: "step_up", password });
            }}
            onSendSuccess={() => {
              setError(null);
              setFailure(null);
            }}
            onSendError={(err) => {
              if (err instanceof Error && err.message === "Enter your password before requesting a code.") {
                setError(err.message);
                return;
              }
              setFailure(err);
              setError(errorMessage(err, "We couldn't send a code right now. Check your password and try again."));
            }}
          />
        ) : null}
        {method === "totp" || method === "recovery_code" ? (
          <Field label={method === "totp" ? "6-digit code" : "Recovery code"} required>
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="one-time-code"
              inputMode={method === "totp" ? "numeric" : "text"}
              maxLength={method === "totp" ? 8 : 40}
              spellCheck={false}
              className="ph-no-capture"
              data-clarity-mask="true"
            />
          </Field>
        ) : null}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="secondary" onClick={() => onDone(false)} disabled={busy}>
            Cancel
          </Button>
          {canSubmit ? (
            <Button type="submit" loading={busy} leadingIcon={<KeyRound aria-hidden="true" />}>
              Verify
            </Button>
          ) : null}
        </div>
      </form>
    </Dialog>
  );
}
