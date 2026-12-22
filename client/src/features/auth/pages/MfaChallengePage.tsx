import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuthApi } from "@/lib/authApi";
import { deriveFactorMethods } from "@/lib/mfaMethod";
import { useSession } from "@/lib/session";
import { useSignOut } from "@/lib/signOut";
import { errorMessage } from "@/lib/trpc";
import { Button, Skeleton } from "@/ui";
import { AuthLayout } from "../components/AuthLayout";
import { FormError } from "../components/bits";
import { FactorForm } from "../components/FactorForm";
import { useContinueAfterAuth } from "../useAuthNavigation";

export default function MfaChallengePage() {
  const api = useAuthApi();
  const { me } = useSession();
  const proceed = useContinueAfterAuth();
  const signOut = useSignOut();
  const state = useQuery({ queryKey: ["rp", "assurance", "state"], queryFn: () => api.assuranceState(), retry: false });
  const methods = deriveFactorMethods(state.data, { allowRecoveryCode: true });
  const emailCodeAvailable = state.data?.emailCodeAvailable ?? true;
  const emailCodeUnavailableReason = state.data?.emailCodeUnavailableReason ?? null;
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const canChangeChoice =
    me?.mfa?.pending?.kind === "first_choice" || state.data?.pending?.kind === "first_choice";

  const handleResetChoice = async () => {
    setResetError(null);
    setResetting(true);
    try {
      await api.resetMfaChoice();
      await proceed(null, me?.user.role);
    } catch (err) {
      setResetError(errorMessage(err, "We could not return to method selection. Try again."));
    } finally {
      setResetting(false);
    }
  };

  return (
    <AuthLayout title="Two-step verification" description="Confirm it's you to finish signing in.">
      {state.isPending ? (
        <Skeleton lines={3} />
      ) : (
        <FactorForm
          key={`${state.data?.method ?? "authenticator"}-${methods.join(",")}`}
          methods={methods}
          submitLabel="Verify"
          beginPasskey={() => api.beginPasskeyAuthentication({ purpose: "challenge" })}
          sendEmailCode={() => api.sendEmailCode({ purpose: "challenge" })}
          emailCodeAvailable={emailCodeAvailable}
          emailCodeUnavailableReason={emailCodeUnavailableReason}
          onSubmit={async (factor) => {
            await api.challenge(factor);
            await proceed(null, me?.user.role);
          }}
        />
      )}
      <div className="mt-5 flex flex-col items-start gap-2">
        <FormError message={resetError} />
        {canChangeChoice ? (
          <Button variant="link" disabled={resetting} loading={resetting} onClick={() => void handleResetChoice()}>
            Choose a different method
          </Button>
        ) : null}
        <Button variant="link" onClick={() => void signOut()}>
          Sign in with a different account
        </Button>
      </div>
    </AuthLayout>
  );
}
