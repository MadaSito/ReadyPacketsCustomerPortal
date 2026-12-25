/**
 * Increment 12 D7: every customer-facing text of the welcome wizard runner and the signed-out page, in one place
 * so docs (platform maintainer) and tests quote the same words. Plain words; no internal codes.
 */
export const WELCOME_COPY = {
  routeTitle: "Welcome",
  defaultTitle: "Welcome to ReadyPackets",
  progress: (step: number, total: number) => `Step ${step} of ${total}`,
  loading: "Loading your setup…",
  loadError: "Your setup could not be loaded.",
  tryAgain: "Try again",
  signOut: "Sign out",
  back: "Back",
  continue: "Continue",
  start: "Start",
  finishTitle: "You're all set",
  finishBody: "Your account is ready. You can now use the portal.",
  enterPortal: "Go to the portal",
  mfaTitle: "Set up two-step verification",
  mfaIntroFallback: "To keep your account safe, set up two-step verification. It takes about two minutes.",
  mfaContinue: "Set up two-step verification",
  policyHeading: "Please read and accept",
  blockedTitle: "We can't finish your setup right now",
  blockedBody:
    "Something your account setup needs is not available at the moment. Please sign out and try again later. If this keeps happening, contact support.",
  versionChanged: "Your setup was updated. You are now on the latest version.",
  policyChanged: "This policy was just updated. Please read the new version.",
  stepChanged: "This step changed. Showing the current step.",
  declinedStay: "You declined this policy. You can't continue until you accept it. You can accept at any time.",
  decline: {
    endSession: {
      title: "Decline and sign out?",
      body: "If you decline, you will be signed out. You can come back at any time: sign in again and accept to finish setting up your account.",
      confirm: "Decline and sign out",
    },
    stay: {
      title: "Decline this policy?",
      body: "If you decline, we record your choice and you can't continue setting up your account until you accept. You can accept at any time.",
      confirm: "Decline",
    },
    cancel: "Go back to the policy",
  },
} as const;

/** Enumerated reasons for /signed-out. Anything else (or nothing) shows the general text; the query is never echoed. */
export const SIGNED_OUT_REASONS = ["onboarding_declined"] as const;
export type SignedOutReason = (typeof SIGNED_OUT_REASONS)[number];

export const SIGNED_OUT_COPY: Readonly<Record<SignedOutReason | "default", { title: string; body: string }>> = {
  onboarding_declined: {
    title: "You were signed out",
    body: "You declined a policy that is needed to use the portal, so we signed you out. To come back, sign in again and accept the policy to finish setting up your account.",
  },
  default: {
    title: "You were signed out",
    body: "Your session has ended. Sign in again to continue.",
  },
};
export const SIGNED_OUT_SIGN_IN = "Sign in again";

export function signedOutReasonOf(search: string): SignedOutReason | "default" {
  const reason = new URLSearchParams(search).get("reason");
  return (SIGNED_OUT_REASONS as readonly string[]).includes(reason ?? "") ? (reason as SignedOutReason) : "default";
}
