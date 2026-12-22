/**
 * Admin dialog to change a customer or staff account's MFA verification method (Increment 17 D8 / R20).
 * Used on the customer Credentials tab and from the Staff list row menu.
 */
import { useState, type FormEvent } from "react";
import type { UserRole } from "@shared/domain";
import {
  adminMfaRefusalMessage,
  MFA_METHOD_DESCRIPTIONS,
  MFA_METHOD_LABELS,
  type AdminMfaLastChange,
  type MfaMethod,
} from "@/lib/mfaMethod";
import { errorMessage, safeError } from "@/lib/trpc";
import { Button, Callout, Dialog, RadioGroup, StepUpCancelledError, type StepUpApi } from "@/ui";

export interface AdminMfaMethodInfo {
  method: MfaMethod;
  effectiveMethod: MfaMethod;
  role: UserRole;
  external: boolean;
  emailVerified: boolean;
  mailReady: boolean;
  totpEnrolled: boolean;
  passkeyCount: number;
  self: boolean;
  emailMethodsAllowed: boolean;
  choicePending?: boolean;
  lastChange?: AdminMfaLastChange | null;
}

export interface VerificationMethodDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountName: string;
  info: AdminMfaMethodInfo;
  stepUp: StepUpApi;
  onSave: (method: MfaMethod) => Promise<unknown>;
  onSaved: (method: MfaMethod) => void;
}

function consequencesFor(choice: MfaMethod, info: AdminMfaMethodInfo): string[] {
  const hasStrong = info.totpEnrolled || info.passkeyCount > 0;
  if (choice === "email") {
    return [
      "Existing authenticator apps, passkeys, and recovery codes are removed.",
      "The user is signed out of every active session.",
    ];
  }
  if (choice === "authenticator") {
    return [
      hasStrong
        ? "E-mail codes will stop working. Existing authenticator apps and passkeys stay active."
        : "The user must set up an authenticator app at their next sign-in.",
      "The user is signed out of every active session.",
    ];
  }
  return [
    "Nothing is removed. Either method is accepted, so sign-in is only as strong as access to the user's mailbox.",
    "The user is signed out of every active session.",
  ];
}

export function VerificationMethodDialog({
  open,
  onOpenChange,
  accountName,
  info,
  stepUp,
  onSave,
  onSaved,
}: VerificationMethodDialogProps) {
  const [choice, setChoice] = useState<MfaMethod>(info.effectiveMethod);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choosingEmail = choice === "email" || choice === "both";
  const readinessProblems: string[] = [];
  if (choosingEmail && !info.emailVerified) {
    readinessProblems.push(
      "This account's e-mail address is not verified yet. Verify the e-mail address before enabling e-mail codes.",
    );
  }
  if (choosingEmail && !info.mailReady) {
    readinessProblems.push(
      "Outgoing e-mail delivery is not ready. Configure and test e-mail delivery before enabling e-mail codes.",
    );
  }

  const unchanged = choice === info.method;
  const blockedByPolicy = info.role === "admin" || info.external || info.self;
  const canSubmit = !blockedByPolicy && !unchanged && readinessProblems.length === 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || busy) return;
    setError(null);
    setBusy(true);
    try {
      await stepUp.run(() => onSave(choice), {
        reason: `Verify before changing the verification method for ${accountName}.`,
      });
      onSaved(choice);
      onOpenChange(false);
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      const reason = safeError(err)?.reasonCode;
      setError(adminMfaRefusalMessage(reason, errorMessage(err, "We could not update the verification method.")));
    } finally {
      setBusy(false);
    }
  };

  const consequences = consequencesFor(choice, info);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !busy && onOpenChange(next)}
      dismissible={!busy}
      title="Change verification method"
      description={`Choose how ${accountName} verifies their identity at sign-in.`}
      size="md"
    >
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        {error ? (
          <Callout tone="danger" live="assertive">
            {error}
          </Callout>
        ) : null}

        {info.role === "admin" ? (
          <Callout tone="info">Administrators always use an authenticator app or passkey.</Callout>
        ) : info.external ? (
          <Callout tone="info">
            Single sign-on accounts always use an authenticator app or passkey for local verification.
          </Callout>
        ) : info.self ? (
          <Callout tone="info">You cannot change the verification method on your own account.</Callout>
        ) : (
          <>
            <RadioGroup
              legend="Verification method"
              variant="cards"
              value={choice}
              onValueChange={(v) => {
                setChoice(v as MfaMethod);
                setError(null);
              }}
              options={[
                {
                  value: "authenticator",
                  label: MFA_METHOD_LABELS.authenticator,
                  description: MFA_METHOD_DESCRIPTIONS.authenticator,
                },
                {
                  value: "email",
                  label: MFA_METHOD_LABELS.email,
                  description: MFA_METHOD_DESCRIPTIONS.email,
                },
                {
                  value: "both",
                  label: MFA_METHOD_LABELS.both,
                  description: MFA_METHOD_DESCRIPTIONS.both,
                },
              ]}
            />

            {info.role === "staff" && choosingEmail ? (
              <Callout tone="warning" title="Weaker verification for a staff account">
                E-mail codes are weaker than an authenticator app or passkey, and this staff account can see customer
                data. This account can then never be made an administrator.
              </Callout>
            ) : null}

            {readinessProblems.length > 0 ? (
              <Callout tone="warning" title="Not ready for e-mail codes">
                <ul className="list-disc space-y-1 pl-4">
                  {readinessProblems.map((msg) => (
                    <li key={msg}>{msg}</li>
                  ))}
                </ul>
              </Callout>
            ) : null}

            <div className="rounded-[var(--radius-control)] border border-line bg-surface-sunken p-3 text-sm text-body">
              <p className="font-medium text-ink">What happens when you save</p>
              <ul className="mt-1.5 list-disc space-y-1 pl-5">
                {consequences.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </>
        )}

        <div className="flex flex-col-reverse gap-2 pb-1 sm:flex-row sm:justify-end">
          <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          {!blockedByPolicy ? (
            <Button type="submit" loading={busy} disabled={!canSubmit}>
              Save verification method
            </Button>
          ) : null}
        </div>
      </form>
    </Dialog>
  );
}
