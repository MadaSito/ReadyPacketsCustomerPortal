import { useState, type FormEvent } from "react";
import { useAuthApi } from "@/lib/authApi";
import {
  MFA_CHOICE_DESCRIPTIONS,
  MFA_CHOICE_LABELS,
  MFA_EMAIL_WEAKER_NOTICE,
  mfaChoiceUnavailableMessage,
  selfChangeRefusalMessage,
  type MfaChoiceMethod,
} from "@/lib/mfaMethod";
import { useSession } from "@/lib/session";
import { useSignOut } from "@/lib/signOut";
import { errorMessage, safeError } from "@/lib/trpc";
import { Button, Callout, RadioGroup, Skeleton } from "@/ui";
import { AuthLayout } from "../components/AuthLayout";
import { FormError, SessionRefreshRetry, useFocusOnError } from "../components/bits";
import { useContinueAfterAuth } from "../useAuthNavigation";

export default function MfaChoicePage() {
  const api = useAuthApi();
  const { me, query } = useSession();
  const proceed = useContinueAfterAuth();
  const signOut = useSignOut();

  const offered = (me?.mfa?.choice?.methods ?? []).filter(
    (opt): opt is { method: MfaChoiceMethod; available: boolean; unavailableReason: "EMAIL_NOT_VERIFIED" | "MAIL_NOT_READY" | null } =>
      opt.method === "authenticator" || opt.method === "email",
  );
  const firstAvailable: MfaChoiceMethod | "" = offered.find((opt) => opt.available)?.method ?? "";

  const [selected, setSelected] = useState<MfaChoiceMethod | "">("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [choiceSaved, setChoiceSaved] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const errorRef = useFocusOnError(error);

  const effectiveSelected: MfaChoiceMethod | "" =
    selected && offered.some((opt) => opt.method === selected && opt.available) ? selected : firstAvailable;

  const continueAfterChoice = async () => {
    setRetrying(true);
    try {
      await proceed(null, me?.user.role);
    } catch (err) {
      setRefreshError(`Your verification method is saved, but we couldn't continue right now. ${errorMessage(err, "Try again.")}`);
      setRefreshAttempt((n) => n + 1);
    } finally {
      setRetrying(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveSelected) {
      setError("Choose an available sign-in verification method to continue.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await api.chooseMfaMethod({ method: effectiveSelected });
    } catch (err) {
      const reason = safeError(err)?.reasonCode;
      setError(selfChangeRefusalMessage(reason, errorMessage(err, "We could not save your choice. Try again.")));
      setBusy(false);
      return;
    }
    setBusy(false);
    setChoiceSaved(true);
    await continueAfterChoice();
  };

  return (
    <AuthLayout
      focusTitle
      title="Choose how to verify your sign-in"
      description="Pick the second step you want to use after entering your password."
    >
      {choiceSaved ? (
        refreshError ? (
          <SessionRefreshRetry
            message={refreshError}
            attempt={refreshAttempt}
            retrying={retrying}
            onRetry={() => void continueAfterChoice()}
          />
        ) : (
          <div role="status" aria-label="Continuing">
            <Skeleton lines={2} />
          </div>
        )
      ) : query.isPending ? (
        <Skeleton lines={4} />
      ) : offered.length === 0 ? (
        <Callout tone="warning" live="polite">
          No sign-in verification methods are available right now. Contact your administrator for help.
        </Callout>
      ) : (
        <form onSubmit={submit} noValidate className="ph-no-capture flex flex-col gap-5" data-clarity-mask="true">
          <FormError message={error} focusRef={errorRef} />
          <RadioGroup
            legend="Sign-in verification method"
            variant="cards"
            value={effectiveSelected}
            onValueChange={(value) => {
              if (value === "authenticator" || value === "email") setSelected(value);
              setError(null);
            }}
            options={offered.map((opt) => ({
              value: opt.method,
              label: MFA_CHOICE_LABELS[opt.method],
              description: opt.available
                ? MFA_CHOICE_DESCRIPTIONS[opt.method]
                : `${MFA_CHOICE_DESCRIPTIONS[opt.method]} ${mfaChoiceUnavailableMessage(opt.unavailableReason)}`,
              disabled: !opt.available || busy,
            }))}
          />
          <p className="text-sm text-muted">{MFA_EMAIL_WEAKER_NOTICE}</p>
          <Button type="submit" size="lg" loading={busy} disabled={!effectiveSelected || busy}>
            Continue
          </Button>
        </form>
      )}
      <Button variant="link" className="mt-5" onClick={() => void signOut()}>
        Sign in with a different account
      </Button>
    </AuthLayout>
  );
}
