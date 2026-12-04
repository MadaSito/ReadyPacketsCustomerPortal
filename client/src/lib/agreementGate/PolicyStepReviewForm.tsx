/**
 * Increment 12 D3 / D7 — Presentational policy review & acceptance form
 * shared by the customer `/welcome` runner and the admin `/admin/onboarding` Preview.
 *
 * Purely presentational: performs no network calls and carries no router dependencies.
 * Designed and tested against WCAG 2.2 AA (44 px minimum targets, keyboard scroll region,
 * explicit scroll-to-end bypass button, and responsive stacking from 320 px).
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button, Callout, Checkbox, Field, Input } from "@/ui";
import { SafePolicyText, type SafePolicyContentFormat } from "./SafePolicyText";

export type PolicyStepSignatureMode = "checkbox" | "typed_name";

export interface PolicyStepAcceptPayload {
  signerName?: string;
}

export interface PolicyStepReviewFormProps {
  title: string;
  versionLabel: string;
  text: string;
  contentFormat: SafePolicyContentFormat;
  signatureMode: PolicyStepSignatureMode;
  expectedNameHint?: string | null | undefined;
  busy?: boolean | undefined;
  error?: string | null | undefined;
  acceptLabel?: string | undefined;
  onAccept: (payload: PolicyStepAcceptPayload) => void | Promise<void>;
  onDecline?: (() => void) | undefined;
  declineLabel?: string | undefined;
}

function PolicyStepReviewFormBody({
  title,
  versionLabel,
  text,
  contentFormat,
  signatureMode,
  expectedNameHint,
  busy = false,
  error,
  acceptLabel = "Accept and continue",
  onAccept,
  onDecline,
  declineLabel = "Decline",
}: PolicyStepReviewFormProps) {
  const id = useId();
  const viewportRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLParagraphElement>(null);

  const [reviewed, setReviewed] = useState(false);
  const [checked, setChecked] = useState(false);
  const [signerName, setSignerName] = useState("");

  const requiresTyped = signatureMode === "typed_name";
  const trimmedSignerName = signerName.trim();
  const trimmedVersionLabel = versionLabel.trim();

  function checkScrollEnd() {
    const el = viewportRef.current;
    if (el && el.scrollTop + el.clientHeight >= el.scrollHeight - 2) {
      setReviewed(true);
    }
  }

  useEffect(() => {
    const rafId = window.requestAnimationFrame(checkScrollEnd);
    if (typeof ResizeObserver === "undefined" || !viewportRef.current || !bodyRef.current) {
      return () => window.cancelAnimationFrame(rafId);
    }
    const observer = new ResizeObserver(checkScrollEnd);
    observer.observe(viewportRef.current);
    observer.observe(bodyRef.current);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, []);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !reviewed || !checked) return;
    if (requiresTyped && !trimmedSignerName) return;
    void onAccept(requiresTyped ? { signerName: trimmedSignerName } : {});
  }

  const checkboxLabel = trimmedVersionLabel
    ? `I have read and agree to ${title} (version ${trimmedVersionLabel}).`
    : `I have read and agree to ${title}.`;

  return (
    <form id={`${id}-form`} onSubmit={handleSubmit} className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-lg font-semibold text-ink break-words">{title}</p>
        {trimmedVersionLabel ? (
          <p className="text-sm text-muted">Version {trimmedVersionLabel}</p>
        ) : null}
      </div>

      <div
        ref={viewportRef}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users must scroll bounded policy text
        tabIndex={0}
        role="region"
        aria-label={`${title} policy text`}
        onScroll={checkScrollEnd}
        className="max-h-72 overflow-auto rounded-[var(--radius-control)] border border-line bg-surface-sunken p-4 sm:max-h-80"
      >
        <div ref={bodyRef}>
          <SafePolicyText bodyText={text} format={contentFormat} />
          <p ref={endRef} tabIndex={-1} className="mt-4 text-sm font-medium text-muted">
            End of policy
          </p>
        </div>
      </div>

      {!reviewed ? (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <p className="text-sm text-muted">Read to the end of the policy before accepting.</p>
          <Button
            type="button"
            variant="ghost"
            size="md"
            onClick={() => {
              endRef.current?.scrollIntoView?.({ block: "nearest" });
              endRef.current?.focus();
              setReviewed(true);
            }}
          >
            Go to end of policy
          </Button>
        </div>
      ) : null}

      <Checkbox
        label={checkboxLabel}
        checked={checked}
        onCheckedChange={setChecked}
        disabled={!reviewed || busy}
      />

      {requiresTyped ? (
        <Field
          label="Type your full name to sign"
          hint={
            expectedNameHint
              ? `Enter your name as shown on your account: ${expectedNameHint}.`
              : "Enter the full name on your account."
          }
          required
        >
          <Input
            value={signerName}
            onChange={(event) => setSignerName(event.target.value)}
            maxLength={160}
            autoComplete="name"
            disabled={!reviewed || busy}
          />
        </Field>
      ) : null}

      {error ? (
        <Callout tone="danger" live="assertive">
          <div className="space-y-1">
            <p className="break-words">{error}</p>
            {requiresTyped && expectedNameHint ? (
              <p className="text-sm break-words">
                Expected account name: <strong>{expectedNameHint}</strong>.
              </p>
            ) : null}
          </div>
        </Callout>
      ) : null}

      <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:flex-wrap sm:justify-end">
        {onDecline ? (
          <Button type="button" variant="secondary" size="md" disabled={busy} onClick={onDecline}>
            {declineLabel}
          </Button>
        ) : null}
        <Button
          type="submit"
          size="md"
          loading={busy}
          disabled={!reviewed || !checked || (requiresTyped && !trimmedSignerName)}
        >
          {acceptLabel}
        </Button>
      </div>
    </form>
  );
}

export function PolicyStepReviewForm(props: PolicyStepReviewFormProps) {
  const identityKey = `${props.title}\0${props.versionLabel}\0${props.signatureMode}\0${props.contentFormat}\0${props.text}`;
  return <PolicyStepReviewFormBody key={identityKey} {...props} />;
}
