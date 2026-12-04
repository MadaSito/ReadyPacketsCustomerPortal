import { useSession } from "@/lib/session";
import { AuthLayout } from "../components/AuthLayout";
import { MFA_CODES_DESCRIPTION, MFA_CODES_TITLE, MFA_ENROL_DESCRIPTION, MFA_ENROL_TITLE, MfaEnrolmentPanel, useMfaEnrolmentStage } from "../components/MfaEnrolmentPanel";
import { useContinueAfterAuth } from "../useAuthNavigation";

/** Kept for existing imports; the helper now lives with the panel. */
export { groupKey } from "../components/MfaEnrolmentPanel";

/** Standalone `/mfa/enrol`: the shared enrolment panel inside the auth layout. */
export default function MfaEnrolPage() {
  const { me } = useSession();
  const proceed = useContinueAfterAuth();
  const stage = useMfaEnrolmentStage();
  return (
    <AuthLayout
      wide
      focusTitle={stage === "codes"}
      title={stage === "codes" ? MFA_CODES_TITLE : MFA_ENROL_TITLE}
      description={stage === "codes" ? MFA_CODES_DESCRIPTION : MFA_ENROL_DESCRIPTION}
    >
      <MfaEnrolmentPanel onComplete={() => proceed(null, me?.user.role)} />
    </AuthLayout>
  );
}
