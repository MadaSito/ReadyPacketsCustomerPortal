/**
 * Reusable accessible e-mail 6-digit code panel for sign-in challenge and step-up.
 *
 * Rules (Increment 17 D8 / R1 / R12):
 * - Explicit "Send code" button (never sends automatically on mount).
 * - After sending, button becomes "Send a new code" with a server-driven countdown; stays focusable via
 *   `aria-disabled` and `aria-describedby` (never native `disabled` during cooldown).
 * - Countdown ticks visually (`aria-hidden="true"`) and announces politely only on send and when ready again.
 * - Never displays the user's e-mail address.
 * - Single `<Input>` with `autoComplete="one-time-code"`, `inputMode="numeric"`, paste allowed, no auto-submit.
 * - Analytics masking: `ph-no-capture` + `data-clarity-mask="true"`.
 */
import { Mail } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { SendEmailCodeResult } from "@/lib/authApi";
import {
  EMAIL_CODE_RESEND_READY_ANNOUNCEMENT,
  EMAIL_CODE_SENT_ANNOUNCEMENT,
  emailCodeUnavailableMessage,
  type EmailCodeUnavailableReason,
} from "@/lib/mfaMethod";
import { retryDelaySeconds } from "@/lib/RateLimitCountdown";
import { Button } from "./Button";
import { Callout } from "./Feedback";
import { Field, Input } from "./Field";

export interface EmailCodePanelProps {
  code: string;
  onCodeChange: (value: string) => void;
  onSendCode: () => Promise<SendEmailCodeResult>;
  onSendError?: (error: unknown) => void;
  onSendSuccess?: () => void;
  available?: boolean;
  unavailableReason?: EmailCodeUnavailableReason | null;
  /** Optional hint shown above the Send code button (e.g. step-up password reminder). */
  preSendHint?: string;
  required?: boolean;
  /** Optional field-level error tied to the 6-digit code input via aria-describedby. */
  error?: string | null;
}

function formatCountdown(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins > 0) return secs > 0 ? `${mins} min ${secs} sec` : `${mins} min`;
  return `${secs} sec`;
}

export function EmailCodePanel({
  code,
  onCodeChange,
  onSendCode,
  onSendError,
  onSendSuccess,
  available = true,
  unavailableReason = null,
  preSendHint,
  required,
  error,
}: EmailCodePanelProps) {
  const [hasSent, setHasSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [cooldownSeed, setCooldownSeed] = useState(0);
  const [announcement, setAnnouncement] = useState<string>("");
  const hadCooldownRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resendDescId = useId();

  useEffect(() => () => clearTimeout(focusTimerRef.current), []);

  const armCooldown = (seconds: number) => {
    const wait = Math.max(0, Math.ceil(seconds));
    setCooldown(wait);
    if (wait > 0) {
      hadCooldownRef.current = true;
      setCooldownSeed((n) => n + 1);
    } else {
      hadCooldownRef.current = false;
    }
  };

  useEffect(() => {
    if (cooldown <= 0) {
      if (hadCooldownRef.current) {
        hadCooldownRef.current = false;
        setAnnouncement(EMAIL_CODE_RESEND_READY_ANNOUNCEMENT);
      }
      return;
    }
    const deadline = Date.now() + cooldown * 1000;
    const interval = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setCooldown(remaining);
      if (remaining === 0) window.clearInterval(interval);
    }, 1000);
    return () => window.clearInterval(interval);
    // Re-arm only when a new cooldown seed is issued from a send/rate-limit response.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cooldownSeed]);

  useEffect(() => {
    if (cooldown === 0 && hadCooldownRef.current) {
      hadCooldownRef.current = false;
      setAnnouncement(EMAIL_CODE_RESEND_READY_ANNOUNCEMENT);
    }
  }, [cooldown]);

  if (!available) {
    return (
      <Callout tone="warning" title="E-mail codes unavailable">
        {emailCodeUnavailableMessage(unavailableReason)}
      </Callout>
    );
  }

  const handleSend = async () => {
    if (sending || cooldown > 0) return;
    setSending(true);
    try {
      const res = await onSendCode();
      setHasSent(true);
      armCooldown(res.resendAfterSeconds ?? 0);
      setAnnouncement(EMAIL_CODE_SENT_ANNOUNCEMENT);
      onSendSuccess?.();
      clearTimeout(focusTimerRef.current);
      focusTimerRef.current = setTimeout(() => inputRef.current?.focus(), 0);
    } catch (err) {
      const retry = retryDelaySeconds(err);
      if (retry !== null && retry > 0) {
        setHasSent(true);
        armCooldown(retry);
      }
      onSendError?.(err);
    } finally {
      setSending(false);
    }
  };

  const isCoolingDown = cooldown > 0;
  const resendDisabled = sending || isCoolingDown;

  return (
    <div className="ph-no-capture flex flex-col gap-4" data-clarity-mask="true">
      <div className="flex flex-col gap-2">
        {preSendHint ? <p className="text-sm text-body">{preSendHint}</p> : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant={hasSent ? "secondary" : "primary"}
            aria-disabled={resendDisabled || undefined}
            aria-describedby={resendDescId}
            loading={sending}
            leadingIcon={<Mail aria-hidden="true" />}
            onClick={() => void handleSend()}
          >
            {hasSent ? "Send a new code" : "Send code"}
          </Button>
          <span id={resendDescId} className="text-sm text-body tabular-nums">
            {isCoolingDown ? (
              <>
                <span aria-hidden="true">You can send a new code in {formatCountdown(cooldown)}.</span>
                <span className="sr-only">Wait before sending a new code.</span>
              </>
            ) : hasSent ? (
              "You can send a new code if you didn't receive one."
            ) : (
              "We'll send a 6-digit code to the e-mail address on your account."
            )}
          </span>
        </div>
        <div role="status" aria-live="polite" className={announcement ? "text-sm text-body" : "sr-only"}>
          {announcement}
        </div>
      </div>

      <Field
        label="6-digit code"
        hint="Enter the 6-digit code from your e-mail. Codes expire after 10 minutes."
        required={required}
        error={error ?? undefined}
      >
        <Input
          ref={inputRef}
          autoComplete="one-time-code"
          inputMode="numeric"
          maxLength={12}
          spellCheck={false}
          value={code}
          onChange={(e) => onCodeChange(e.target.value)}
          className="ph-no-capture font-mono text-lg tracking-[0.25em]"
          data-clarity-mask="true"
        />
      </Field>
    </div>
  );
}
