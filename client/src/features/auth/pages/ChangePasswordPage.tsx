import { useState } from "react";
import type { TransitionStep } from "@shared/domain";
import { useAuthApi } from "@/lib/authApi";
import { useSession } from "@/lib/session";
import { errorMessage } from "@/lib/trpc";
import { Callout, Skeleton } from "@/ui";
import { AuthLayout } from "../components/AuthLayout";
import { SessionRefreshRetry } from "../components/bits";
import { NewPasswordForm } from "../components/NewPasswordForm";
import { useContinueAfterAuth } from "../useAuthNavigation";

/** Forced password change (transition step change_password). Voluntary changes live in /account/security. */
export default function ChangePasswordPage() {
  const api = useAuthApi();
  const { me } = useSession();
  const proceed = useContinueAfterAuth();
  const [savedStep, setSavedStep] = useState<{ nextStep: TransitionStep | null } | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);

  const continueAfterChange = async (nextStep: TransitionStep | null) => {
    setRetrying(true);
    try {
      await proceed(nextStep, me?.user.role);
    } catch (err) {
      setRefreshError(`Your new password is saved, but we couldn't continue right now. ${errorMessage(err, "Try again.")}`);
      setRefreshAttempt((n) => n + 1);
    } finally {
      setRetrying(false);
    }
  };

  return (
    <AuthLayout title="Set a new password" description="The password you signed in with is temporary. Replace it with one of your own to continue.">
      {savedStep ? (
        refreshError ? (
          <SessionRefreshRetry
            message={refreshError}
            attempt={refreshAttempt}
            retrying={retrying}
            onRetry={() => void continueAfterChange(savedStep.nextStep)}
          />
        ) : (
          <div role="status" aria-label="Continuing">
            <Skeleton lines={2} />
          </div>
        )
      ) : (
        <>
          <Callout tone="info" className="mb-5">
            First enter the temporary password you just signed in with, then choose your own. The new one needs at least 15 characters; there are no other composition rules.
          </Callout>
          <NewPasswordForm
            withCurrent
            currentLabel="Temporary password"
            currentHint="The password you just signed in with. If your browser filled in something else, replace it."
            currentIncorrectMessage="That is not the temporary password you signed in with. Enter it exactly as you received it; the new password goes in the field below."
            username={me?.user.email}
            submitLabel="Save and continue"
            onSubmit={async ({ currentPassword, password }) => {
              const result = await api.changePassword({ currentPassword, newPassword: password });
              setSavedStep({ nextStep: result.nextStep });
              await continueAfterChange(result.nextStep);
            }}
          />
        </>
      )}
    </AuthLayout>
  );
}
