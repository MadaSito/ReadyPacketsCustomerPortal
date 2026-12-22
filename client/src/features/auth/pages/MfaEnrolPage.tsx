import { useState } from "react";
import { useAuthApi } from "@/lib/authApi";
import { useSession } from "@/lib/session";
import { errorMessage } from "@/lib/trpc";
import { Button } from "@/ui";
import { AuthLayout } from "../components/AuthLayout";
import { FormError } from "../components/bits";
import { MFA_CODES_DESCRIPTION, MFA_CODES_TITLE, MFA_ENROL_DESCRIPTION, MFA_ENROL_TITLE, MfaEnrolmentPanel, useMfaEnrolmentStage } from "../components/MfaEnrolmentPanel";
import { useContinueAfterAuth } from "../useAuthNavigation";

/** Kept for existing imports; the helper now lives with the panel. */
export { groupKey } from "../components/MfaEnrolmentPanel";

/** Standalone `/mfa/enrol`: the shared enrolment panel inside the auth layout. */
export default function MfaEnrolPage() {
  const api = useAuthApi();
  const { me } = useSession();
  const proceed = useContinueAfterAuth();
  const stage = useMfaEnrolmentStage();
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const canChangeChoice = stage === "setup" && me?.mfa?.pending?.kind === "first_choice";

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
    <AuthLayout
      wide
      focusTitle={stage === "codes"}
      title={stage === "codes" ? MFA_CODES_TITLE : MFA_ENROL_TITLE}
      description={stage === "codes" ? MFA_CODES_DESCRIPTION : MFA_ENROL_DESCRIPTION}
    >
      <MfaEnrolmentPanel onComplete={() => proceed(null, me?.user.role)} />
      {canChangeChoice ? (
        <div className="mt-5 flex flex-col items-start gap-2">
          <FormError message={resetError} />
          <Button variant="link" disabled={resetting} loading={resetting} onClick={() => void handleResetChoice()}>
            Choose a different method
          </Button>
        </div>
      ) : null}
    </AuthLayout>
  );
}
