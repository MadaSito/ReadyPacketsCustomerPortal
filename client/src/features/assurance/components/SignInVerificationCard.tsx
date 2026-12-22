import { useEffect, useRef, useState, type FormEvent } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@server/trpc/root";
import {
  EMAIL_CODE_UNIFORM_ERROR,
  MFA_METHOD_DESCRIPTIONS,
  MFA_METHOD_LABELS,
  mfaMethodLabel,
  normalizeEmailCode,
  selfChangeDisallowedMessage,
  selfChangeOptionSummary,
  selfChangeOptionUnavailableReasonText,
  selfChangeRefusalMessage,
  type MfaMethod,
  type MfaPendingState,
  type MfaSelfChangeOption,
  type MfaSelfChangeState,
} from "@/lib/mfaMethod";
import { RateLimitCountdown, retryDelaySeconds } from "@/lib/RateLimitCountdown";
import { errorMessage, safeError } from "@/lib/trpc";
import {
  Badge,
  Button,
  Callout,
  Card,
  CodeBlock,
  DateTime,
  Field,
  Input,
  RadioGroup,
  StepUpCancelledError,
  type StepUpApi,
} from "@/ui";
import { EmailCodePanel } from "@/ui/EmailCodePanel";

type AssuranceOutputs = inferRouterOutputs<AppRouter>["assurance"];

export type TotpSetupData = AssuranceOutputs["beginTotpEnrollment"];
export type TotpConfirmData = AssuranceOutputs["confirmTotpEnrollment"];
export type BeginSelfChangeResult = AssuranceOutputs["beginMfaMethodChange"];
export type CancelSelfChangeResult = AssuranceOutputs["cancelMfaMethodChange"];
export type CommitSelfChangeResult = AssuranceOutputs["commitMfaMethodChange"];
export type SendMethodChangeCodeResult = AssuranceOutputs["sendEmailCode"];

export interface SelfChangeActions {
  beginChange: (method: MfaMethod) => Promise<BeginSelfChangeResult>;
  cancelChange: () => Promise<CancelSelfChangeResult>;
  commitChange: (code?: string) => Promise<CommitSelfChangeResult>;
  sendMethodChangeCode: () => Promise<SendMethodChangeCodeResult>;
  beginTotp: () => Promise<TotpSetupData>;
  confirmTotp: (code: string) => Promise<TotpConfirmData>;
}

type ProofStep =
  | { kind: "idle" }
  | { kind: "totp"; option: MfaSelfChangeOption; setup: TotpSetupData }
  | { kind: "email"; option: MfaSelfChangeOption };

export interface SignInVerificationCardProps {
  effectiveMethod: MfaMethod;
  selfChange?: MfaSelfChangeState;
  pending?: MfaPendingState | null;
  actions?: SelfChangeActions;
  stepUp: StepUpApi;
  onChanged: (message: string, recovery?: { recoveryCodes: string[]; recoverySetId: string }) => void;
}

export function SignInVerificationCard({
  effectiveMethod,
  selfChange,
  pending,
  actions,
  stepUp,
  onChanged,
}: SignInVerificationCardProps) {
  const isEmailOnly = effectiveMethod === "email";
  const isBoth = effectiveMethod === "both";
  const options = selfChange?.options ?? [];
  const switchOptions = options.filter((opt) => !opt.current);
  const availableBothOption = switchOptions.find((opt) => opt.method === "both" && opt.available);

  const [selectedMethod, setSelectedMethod] = useState<MfaMethod | "">("");
  const [step, setStep] = useState<ProofStep>({ kind: "idle" });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (step.kind !== "idle") {
      stepHeadingRef.current?.focus();
    }
  }, [step.kind]);

  const selectedOption =
    switchOptions.find((opt) => opt.method === selectedMethod && opt.available) ?? null;

  const disallowedNote =
    selfChange && !selfChange.allowed ? selfChangeDisallowedMessage(selfChange.reason) : null;

  const description = selfChange?.allowed
    ? "Choose how you verify your identity after entering your password."
    : "Set by your administrator.";

  const startSwitch = async (target: MfaSelfChangeOption) => {
    if (!actions || !target.available) return;
    setError(null);
    setFailure(null);
    setSuccessMessage(null);
    setBusy(true);
    try {
      const res = await stepUp.run(() => actions.beginChange(target.method), {
        reason: "Verify your identity before changing your sign-in verification method.",
      });
      if (res.committed) {
        const msg = `Sign-in verification changed to ${mfaMethodLabel(target.method)}. Your other devices were signed out and a security notice was sent to your e-mail address.`;
        setSelectedMethod("");
        setStep({ kind: "idle" });
        setSuccessMessage(msg);
        onChanged(msg);
      } else if (res.needsProof === "totp") {
        const setup = await actions.beginTotp();
        setCode("");
        setStep({ kind: "totp", option: target, setup });
      } else if (res.needsProof === "email") {
        setCode("");
        setStep({ kind: "email", option: target });
      } else {
        await actions.commitChange();
        const msg = `Sign-in verification changed to ${mfaMethodLabel(target.method)}. Your other devices were signed out and a security notice was sent to your e-mail address.`;
        setSelectedMethod("");
        setStep({ kind: "idle" });
        setSuccessMessage(msg);
        onChanged(msg);
      }
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setFailure(err);
      const reason = safeError(err)?.reasonCode;
      setError(
        selfChangeRefusalMessage(
          reason,
          errorMessage(err, "We could not start changing your sign-in verification method. Try again."),
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!actions) return;
    setError(null);
    setCodeError(null);
    setFailure(null);
    setBusy(true);
    try {
      await actions.cancelChange();
      setStep({ kind: "idle" });
      setCode("");
      setSuccessMessage("Sign-in verification change cancelled.");
      onChanged("Sign-in verification change cancelled.");
    } catch (err) {
      setError(errorMessage(err, "We could not cancel the pending change. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const handleProofSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!actions || step.kind === "idle") return;
    setError(null);
    setCodeError(null);
    setFailure(null);
    const cleaned = step.kind === "email" ? normalizeEmailCode(code) : code.replace(/\s+/g, "");
    if (step.kind === "email" && !/^\d{6}$/.test(cleaned)) {
      setCodeError("Enter the 6-digit code sent to your e-mail.");
      return;
    }
    if (step.kind === "totp" && !/^\d{6,8}$/.test(cleaned)) {
      setCodeError("Enter the 6-digit code from your authenticator app.");
      return;
    }

    setBusy(true);
    try {
      if (step.kind === "totp") {
        const result = await actions.confirmTotp(cleaned);
        const msg = `Sign-in verification changed to ${mfaMethodLabel(step.option.method)}. Your other devices were signed out and a security notice was sent to your e-mail address.`;
        setCode("");
        setSelectedMethod("");
        setStep({ kind: "idle" });
        setSuccessMessage(msg);
        onChanged(
          msg,
          result.recoveryCodes && result.recoverySetId
            ? { recoveryCodes: result.recoveryCodes, recoverySetId: result.recoverySetId }
            : undefined,
        );
      } else {
        await actions.commitChange(cleaned);
        const msg = `Sign-in verification changed to ${mfaMethodLabel(step.option.method)}. Your other devices were signed out and a security notice was sent to your e-mail address.`;
        setCode("");
        setSelectedMethod("");
        setStep({ kind: "idle" });
        setSuccessMessage(msg);
        onChanged(msg);
      }
    } catch (err) {
      setFailure(err);
      const reason = safeError(err)?.reasonCode;
      if (step.kind === "email" && !reason && retryDelaySeconds(err) === null) {
        setCodeError(EMAIL_CODE_UNIFORM_ERROR);
      } else {
        setCodeError(
          selfChangeRefusalMessage(
            reason,
            errorMessage(
              err,
              step.kind === "email"
                ? EMAIL_CODE_UNIFORM_ERROR
                : "That code didn't match. Wait for a new code and try again.",
            ),
          ),
        );
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      as="section"
      title="Sign-in verification"
      description={description}
      actions={<Badge tone="neutral">{mfaMethodLabel(effectiveMethod)}</Badge>}
    >
      <div className="ph-no-capture flex flex-col gap-4" data-clarity-mask="true">
        <p className="text-sm text-body">{MFA_METHOD_DESCRIPTIONS[effectiveMethod]}</p>
        {isEmailOnly ? (
          <p className="text-sm text-muted">
            Your account signs in with e-mail codes, so authenticator apps and passkeys are not enabled.
          </p>
        ) : isBoth ? (
          <p className="text-sm text-muted">
            You can add or remove an authenticator app or passkey at any time. E-mail codes still work even if you remove them.
          </p>
        ) : null}

        {successMessage ? (
          <Callout tone="success" live="polite">
            {successMessage}
          </Callout>
        ) : null}

        {error ? (
          <Callout tone="danger" live="assertive">
            {error}
          </Callout>
        ) : null}

        <RateLimitCountdown error={failure} />

        {disallowedNote ? (
          <p className="text-sm text-muted">{disallowedNote}</p>
        ) : null}

        {pending?.kind === "self_change" && step.kind === "idle" && actions ? (
          <Callout tone="info" title="Change in progress" live="polite">
            <p>
              A switch to {mfaMethodLabel(pending.method)} is already in progress in this session.
            </p>
            <div className="mt-3">
              <Button variant="secondary" disabled={busy} loading={busy} onClick={() => void handleCancel()}>
                Cancel pending change
              </Button>
            </div>
          </Callout>
        ) : null}

        {selfChange?.allowed && actions && step.kind === "idle" && switchOptions.length > 0 ? (
          <div className="flex flex-col gap-4 border-t border-line pt-4">
            <RadioGroup
              legend="Switch to a different method"
              variant="cards"
              value={selectedMethod}
              onValueChange={(value) => {
                if (value === "authenticator" || value === "email" || value === "both") {
                  setSelectedMethod(value);
                }
                setError(null);
                setSuccessMessage(null);
              }}
              options={switchOptions.map((opt) => ({
                value: opt.method,
                label: MFA_METHOD_LABELS[opt.method],
                description: opt.available ? (
                  selfChangeOptionSummary(opt)
                ) : (
                  <span>
                    {selfChangeOptionUnavailableReasonText(opt.unavailableReason)}
                    {(opt.unavailableReason === "COOLING" || opt.unavailableReason === "CHANGE_LIMIT") &&
                    opt.availableAt ? (
                      <>
                        {" "}
                        You can switch after <DateTime value={opt.availableAt} format="datetime" />.
                      </>
                    ) : null}
                  </span>
                ),
                disabled: !opt.available || busy,
              }))}
            />

            {selectedOption?.removesFactors ? (
              <Callout tone="warning" title="Your authenticator app, passkeys and recovery codes will be removed">
                <p>
                  Your authenticator app, passkeys and recovery codes will be removed. You will sign in with a code
                  sent to{" "}
                  <span className="ph-no-capture font-medium text-ink" data-clarity-mask="true">
                    {selfChange.maskedEmail ?? "your verified e-mail address"}
                  </span>
                  .
                </p>
                {availableBothOption ? (
                  <div className="mt-3">
                    <Button
                      variant="secondary"
                      disabled={busy}
                      className="max-[359px]:py-2"
                      onClick={() => {
                        setSelectedMethod("both");
                        setError(null);
                      }}
                    >
                      Keep your app and add e-mail codes
                    </Button>
                  </div>
                ) : null}
              </Callout>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <Button
                disabled={!selectedOption || busy}
                loading={busy}
                className="max-[359px]:py-2"
                onClick={() => {
                  if (selectedOption) void startSwitch(selectedOption);
                }}
              >
                {selectedOption
                  ? `Switch to ${MFA_METHOD_LABELS[selectedOption.method]}`
                  : "Continue"}
              </Button>
            </div>
          </div>
        ) : null}

        {step.kind === "totp" ? (
          <form
            onSubmit={handleProofSubmit}
            noValidate
            className="flex flex-col gap-4 border-t border-line pt-4"
          >
            <h3
              ref={stepHeadingRef}
              tabIndex={-1}
              className="text-base font-semibold text-ink focus:outline-none"
            >
              Set up your authenticator app to finish switching
            </h3>
            <p className="text-sm text-body">
              Scan this QR code with your authenticator app, then enter the 6-digit code it shows to switch to{" "}
              {mfaMethodLabel(step.option.method)}.
            </p>
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
              <img
                src={step.setup.qrDataUrl}
                alt="QR code to add ReadyPackets to your authenticator app"
                width={176}
                height={176}
                className="shrink-0 rounded border border-line bg-white p-2"
              />
              <div className="min-w-0 flex-1 space-y-2">
                <p className="text-sm font-medium text-ink">Manual setup key</p>
                <CodeBlock label="Manual setup key" copyable wrap>
                  {step.setup.secret}
                </CodeBlock>
              </div>
            </div>
            <Field label="6-digit authenticator code" required error={codeError ?? undefined}>
              <Input
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                  if (codeError) setCodeError(null);
                }}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={8}
                className="ph-no-capture font-mono text-lg tracking-[0.25em]"
                data-clarity-mask="true"
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={busy}>
                Verify and switch
              </Button>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void handleCancel()}>
                Cancel
              </Button>
            </div>
          </form>
        ) : null}

        {step.kind === "email" ? (
          <form
            onSubmit={handleProofSubmit}
            noValidate
            className="flex flex-col gap-4 border-t border-line pt-4"
          >
            <h3
              ref={stepHeadingRef}
              tabIndex={-1}
              className="text-base font-semibold text-ink focus:outline-none"
            >
              Verify your e-mail code to finish switching
            </h3>
            <p className="text-sm text-body">
              Send a 6-digit code to{" "}
              <span className="ph-no-capture font-medium text-ink" data-clarity-mask="true">
                {selfChange?.maskedEmail ?? "your verified e-mail address"}
              </span>{" "}
              and enter it below to switch to {mfaMethodLabel(step.option.method)}.
            </p>
            <EmailCodePanel
              code={code}
              onCodeChange={(value) => {
                setCode(value);
                if (codeError) setCodeError(null);
              }}
              onSendCode={actions!.sendMethodChangeCode}
              onSendError={(err) => {
                setFailure(err);
                setError(errorMessage(err, "We could not send a code right now. Try again."));
              }}
              error={codeError}
              required
            />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={busy}>
                Verify and switch
              </Button>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void handleCancel()}>
                Cancel
              </Button>
            </div>
          </form>
        ) : null}
      </div>
    </Card>
  );
}
