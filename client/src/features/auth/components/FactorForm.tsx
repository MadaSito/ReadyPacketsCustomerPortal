/** Second-factor entry: authenticator code, e-mail code, recovery code or passkey. Used by the MFA challenge and code reissue. */
import { startAuthentication } from "@simplewebauthn/browser";
import { KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { PasskeyChallenge, SecondFactorInput, SendEmailCodeResult } from "@/lib/authApi";
import {
  EMAIL_CODE_UNIFORM_ERROR,
  normalizeEmailCode,
  type ChallengeFactorMethod,
  type EmailCodeUnavailableReason,
} from "@/lib/mfaMethod";
import { RateLimitCountdown, retryDelaySeconds } from "@/lib/RateLimitCountdown";
import { errorMessage, safeError } from "@/lib/trpc";
import { Button, Field, Input, RadioGroup } from "@/ui";
import { EmailCodePanel } from "@/ui/EmailCodePanel";
import { FormError, useFocusOnError } from "./bits";

type Method = ChallengeFactorMethod;

export function FactorForm({
  methods,
  submitLabel,
  beginPasskey,
  sendEmailCode,
  emailCodeAvailable = true,
  emailCodeUnavailableReason = null,
  onSubmit,
}: {
  methods: readonly Method[];
  submitLabel: string;
  beginPasskey: () => Promise<PasskeyChallenge>;
  sendEmailCode?: () => Promise<SendEmailCodeResult>;
  emailCodeAvailable?: boolean;
  emailCodeUnavailableReason?: EmailCodeUnavailableReason | null;
  onSubmit: (factor: SecondFactorInput) => Promise<void>;
}) {
  const [method, setMethod] = useState<Method>(methods[0] ?? "totp");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** D7: the raw failure, so a rate-limited response can show its authoritative retry countdown. */
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const errorRef = useFocusOnError(error);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const cleaned = method === "email_code" ? normalizeEmailCode(code) : code.replace(/\s+/g, "");
    if (method !== "passkey" && !cleaned) {
      setError(
        method === "totp"
          ? "Enter the 6-digit code from your authenticator app."
          : method === "email_code"
            ? "Enter the 6-digit code sent to your e-mail."
            : "Enter one of your recovery codes.",
      );
      return;
    }
    if (method === "email_code" && !/^\d{6}$/.test(cleaned)) {
      setError("Enter the 6-digit code sent to your e-mail.");
      return;
    }
    setFailure(null);
    setBusy(true);
    try {
      if (method === "passkey") {
        const challenge = await beginPasskey();
        const response = await startAuthentication({
          optionsJSON: challenge.options as Parameters<typeof startAuthentication>[0]["optionsJSON"],
        });
        await onSubmit({ method: "passkey", challengeId: challenge.challengeId, response });
      } else {
        await onSubmit({ method, code: cleaned });
      }
      setCode("");
    } catch (err) {
      setFailure(err);
      if (err instanceof Error && err.name === "NotAllowedError") {
        setError("The passkey request was cancelled or timed out. Try again or use another method.");
      } else if (method === "email_code") {
        const reason = safeError(err)?.reasonCode;
        const isRateOrLock =
          retryDelaySeconds(err) !== null ||
          reason === "EMAIL_CODE_COOLDOWN" ||
          reason === "EMAIL_CODE_DAILY_LIMIT" ||
          safeError(err)?.domainCode === "RATE_LIMITED";
        setError(isRateOrLock ? errorMessage(err, EMAIL_CODE_UNIFORM_ERROR) : EMAIL_CODE_UNIFORM_ERROR);
      } else {
        setError(errorMessage(err, "That code didn't work. Check it and try again."));
      }
    } finally {
      setBusy(false);
    }
  };

  const labels: Record<Method, string> = {
    totp: "Authenticator app",
    email_code: "E-mail code",
    recovery_code: "Recovery code",
    passkey: "Passkey",
  };

  const canSubmit = !(method === "email_code" && !emailCodeAvailable);

  return (
    <>
      <FormError message={error} focusRef={errorRef} />
      <RateLimitCountdown error={failure} />
      <form
        onSubmit={submit}
        noValidate
        className="ph-no-capture flex flex-col gap-5"
        data-clarity-mask="true"
      >
        {methods.length > 1 ? (
          <RadioGroup
            legend="Verification method"
            variant="cards"
            options={methods.map((m) => ({ value: m, label: labels[m] }))}
            value={method}
            onValueChange={(v) => {
              setMethod(v as Method);
              setCode("");
              setError(null);
              setFailure(null);
            }}
          />
        ) : null}
        {method === "totp" ? (
          <Field label="6-digit code" hint="Open your authenticator app and enter the current code for ReadyPackets.">
            <Input
              autoComplete="one-time-code"
              inputMode="numeric"
              pattern="[0-9 ]*"
              maxLength={8}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className="ph-no-capture font-mono text-lg tracking-[0.3em]"
              data-clarity-mask="true"
            />
          </Field>
        ) : null}
        {method === "email_code" && sendEmailCode ? (
          <EmailCodePanel
            code={code}
            onCodeChange={setCode}
            onSendCode={sendEmailCode}
            available={emailCodeAvailable}
            unavailableReason={emailCodeUnavailableReason}
            onSendSuccess={() => {
              setError(null);
              setFailure(null);
            }}
            onSendError={(err) => {
              setFailure(err);
              setError(errorMessage(err, "We couldn't send a code right now. Try again shortly."));
            }}
          />
        ) : null}
        {method === "recovery_code" ? (
          <Field label="Recovery code" hint="Each recovery code works once.">
            <Input
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={40}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className="ph-no-capture font-mono"
              data-clarity-mask="true"
            />
          </Field>
        ) : null}
        {method === "passkey" ? (
          <p className="text-sm text-body">
            Your browser will ask you to confirm with your passkey (fingerprint, face, screen lock or security key).
          </p>
        ) : null}
        {canSubmit ? (
          <Button
            type="submit"
            size="lg"
            block
            loading={busy}
            leadingIcon={method === "passkey" ? <KeyRound aria-hidden="true" /> : undefined}
          >
            {method === "passkey" ? "Use passkey" : submitLabel}
          </Button>
        ) : null}
      </form>
    </>
  );
}
