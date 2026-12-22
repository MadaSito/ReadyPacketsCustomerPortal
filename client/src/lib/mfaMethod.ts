/**
 * Client presentation helpers for Increment 17 per-user MFA verification methods.
 * Shared domain type and effective-method rule live in `@shared/mfaMethod`.
 */
import type { MfaMethod, MfaProof } from "@shared/mfaMethod";

export type { MfaMethod, MfaProof };

export const MFA_METHOD_LABELS: Record<MfaMethod, string> = {
  authenticator: "Authenticator app (QR code)",
  email: "E-mail code",
  both: "Authenticator app or e-mail code",
};

export const MFA_METHOD_SHORT_LABELS: Record<MfaMethod, string> = {
  authenticator: "Authenticator app",
  email: "E-mail code",
  both: "Authenticator app or e-mail",
};

export const MFA_METHOD_DESCRIPTIONS: Record<MfaMethod, string> = {
  authenticator: "Sign in with a 6-digit code from an authenticator app or a saved passkey.",
  email: "Sign in with a 6-digit code sent to the account's verified e-mail address.",
  both: "Sign in with either an authenticator app / passkey or a 6-digit code sent by e-mail.",
};

export const EMAIL_CODE_UNIFORM_ERROR =
  "That code didn't work or has expired. Check it, or send a new code.";

export const EMAIL_CODE_SENT_ANNOUNCEMENT =
  "We sent a 6-digit code to the e-mail address on your account. It expires in 10 minutes.";

export const EMAIL_CODE_RESEND_READY_ANNOUNCEMENT = "You can send a new code now.";

export const STRONG_VERIFICATION_REQUIRED_MESSAGE =
  "This action needs an account that signs in with an authenticator app or passkey. Your account has used e-mail codes, so an administrator has to do this.";

export const PROMOTION_USED_EMAIL_CODES_MESSAGE =
  "This account has been set to use e-mail codes at some point, so it cannot be made an administrator. Create a separate administrator account for this person.";

export const PROMOTION_NO_AUTHENTICATOR_MESSAGE =
  "This user has not set up an authenticator app or passkey yet. Ask them to set one up, then promote.";

export function mfaMethodLabel(method: MfaMethod | null | undefined): string {
  return MFA_METHOD_LABELS[method ?? "authenticator"];
}

export function mfaMethodShortLabel(method: MfaMethod | null | undefined): string {
  return MFA_METHOD_SHORT_LABELS[method ?? "authenticator"];
}

export type EmailCodeUnavailableReason =
  | "METHOD_NOT_ALLOWED"
  | "EXTERNAL_SESSION"
  | "EMAIL_NOT_VERIFIED"
  | "MAIL_NOT_READY";

export function emailCodeUnavailableMessage(reason: EmailCodeUnavailableReason | string | null | undefined): string {
  switch (reason) {
    case "EMAIL_NOT_VERIFIED":
      return "E-mail codes cannot be sent until your e-mail address is verified. Contact your administrator for help.";
    case "MAIL_NOT_READY":
      return "E-mail codes are temporarily unavailable because outgoing e-mail is not ready. Try again later or contact your administrator.";
    case "EXTERNAL_SESSION":
      return "E-mail codes are not available for single sign-on sessions.";
    case "METHOD_NOT_ALLOWED":
      return "E-mail codes are not enabled for this account.";
    default:
      return "E-mail codes are currently unavailable. Contact your administrator for help.";
  }
}

/** Strips spaces and dashes from a pasted or typed 6-digit code without changing other characters. */
export function normalizeEmailCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "");
}

export type ChallengeFactorMethod = "passkey" | "totp" | "recovery_code" | "email_code";

export interface ChallengeMethodState {
  method?: MfaMethod;
  totpEnrolled?: boolean;
  passkeyCount?: number;
  recoveryCodesRemaining?: number;
  emailCodeAvailable?: boolean;
  emailCodeUnavailableReason?: EmailCodeUnavailableReason | null;
}

/**
 * Derives the ordered list of sign-in / step-up verification methods from the server's effective method
 * and enrolled factors. The first entry is the default selection:
 * - authenticator: passkey (if enrolled), totp (if enrolled), recovery_code
 * - email: email_code only
 * - both: totp (if enrolled), passkey (if enrolled), recovery_code (if strong factor enrolled), email_code
 *   (default is app when enrolled, otherwise e-mail — passkey comes after email_code when totp is not enrolled
 *    unless no email_code, Wait: R12 says "default the app when one is enrolled, otherwise e-mail").
 */
export function deriveFactorMethods(
  state: ChallengeMethodState | undefined,
  options: { allowRecoveryCode?: boolean } = {},
): ChallengeFactorMethod[] {
  const allowRecovery = options.allowRecoveryCode ?? true;
  const effective: MfaMethod = state?.method ?? "authenticator";
  const hasTotp = state?.totpEnrolled ?? (effective === "authenticator");
  const hasPasskey = (state?.passkeyCount ?? 0) > 0;

  if (effective === "email") {
    return ["email_code"];
  }

  if (effective === "both") {
    const out: ChallengeFactorMethod[] = [];
    if (hasTotp) out.push("totp");
    if (!hasTotp) out.push("email_code");
    if (hasPasskey) out.push("passkey");
    if (hasTotp) out.push("email_code");
    if (allowRecovery && (hasTotp || hasPasskey || (state?.recoveryCodesRemaining ?? 0) > 0)) {
      out.push("recovery_code");
    }
    return out;
  }

  // authenticator (default / legacy behaviour preserved)
  const out: ChallengeFactorMethod[] = [];
  if (hasPasskey) out.push("passkey");
  if (state?.totpEnrolled !== false) out.push("totp");
  if (allowRecovery) out.push("recovery_code");
  return out;
}

export function adminMfaRefusalMessage(reasonCode: string | undefined, fallback: string): string {
  switch (reasonCode) {
    case "ADMIN_REQUIRES_AUTHENTICATOR":
      return "Administrators always use an authenticator app or passkey.";
    case "EXTERNAL_ACCOUNT_UNSUPPORTED":
      return "Single sign-on accounts cannot use e-mail codes.";
    case "EMAIL_NOT_VERIFIED":
      return "This account's e-mail address is not verified yet. Verify the e-mail address before enabling e-mail codes.";
    case "MAIL_NOT_READY":
      return "Outgoing e-mail delivery is not ready. Configure and test e-mail delivery before enabling e-mail codes.";
    case "STRONG_VERIFICATION_REQUIRED":
    case "LOCAL_MFA_ADMIN_REQUIRED":
      return STRONG_VERIFICATION_REQUIRED_MESSAGE;
    case "CANNOT_ADMINISTER_SELF":
      return "You cannot change the verification method on your own account.";
    case "AUTHENTICATOR_ALWAYS_ALLOWED":
      return "Authenticator app must always remain available for customers.";
    default:
      return fallback;
  }
}

/** Increment 23: customer self-chosen and self-changed sign-in verification types & copy. */
export type MfaDefaultMethod = MfaMethod | "choose";
export type MfaChoiceMethod = "authenticator" | "email";
export type MfaChoiceUnavailableReason = "EMAIL_NOT_VERIFIED" | "MAIL_NOT_READY";

export interface MfaChoiceOption {
  method: MfaChoiceMethod;
  available: boolean;
  unavailableReason: MfaChoiceUnavailableReason | null;
}

export interface MfaChoiceOffer {
  methods: MfaChoiceOption[];
}

export interface MfaPendingState {
  kind: "first_choice" | "self_change";
  method: MfaMethod;
}

export type MfaSelfChangeReason =
  | "SETTING_OFF"
  | "NOT_A_CUSTOMER"
  | "EXTERNAL_ACCOUNT"
  | "EXTERNAL_SESSION"
  | "CHOICE_PENDING";

export type MfaSelfChangeUnavailableReason =
  | "NOT_OFFERED"
  | "MAIL_NOT_READY"
  | "EMAIL_NOT_VERIFIED"
  | "COOLING"
  | "CHANGE_LIMIT";

export interface MfaSelfChangeOption {
  method: MfaMethod;
  current: boolean;
  available: boolean;
  unavailableReason: MfaSelfChangeUnavailableReason | null;
  availableAt: string | null;
  removesFactors: boolean;
  needsProof: "totp" | "email" | null;
  stepUp: "strong" | "strong_or_recovery" | "any";
}

export interface MfaSelfChangeState {
  allowed: boolean;
  reason: MfaSelfChangeReason | null;
  maskedEmail?: string | null;
  options: MfaSelfChangeOption[];
}

export type AdminMfaLastChangeSource = "self_service" | "administrator" | "first_sign_in";

export interface AdminMfaLastChange {
  at: string;
  source: AdminMfaLastChangeSource;
}

export type SignInVerificationNoticeCode =
  | "CHOICE_SINGLE_METHOD"
  | "EMAIL_MAIL_NOT_READY"
  | "SELF_CHANGE_NOTHING_TO_SWITCH";

export interface SignInVerificationNotice {
  code: SignInVerificationNoticeCode;
  message: string;
}

export interface SignInVerificationSettings {
  method: MfaDefaultMethod;
  defaultMethod: MfaDefaultMethod;
  customerMethods: MfaMethod[];
  customerSelfChange: boolean;
  notices: SignInVerificationNotice[];
  customersWaitingToChoose: number;
}

export const MFA_DEFAULT_METHOD_LABELS: Record<MfaDefaultMethod, string> = {
  ...MFA_METHOD_LABELS,
  choose: "Let the customer choose at first sign-in",
};

export const MFA_CHOICE_LABELS: Record<MfaChoiceMethod, string> = {
  authenticator: "Authenticator app",
  email: "E-mail code",
};

export const MFA_CHOICE_DESCRIPTIONS: Record<MfaChoiceMethod, string> = {
  authenticator: "Get a 6-digit code from an app on your phone or password manager.",
  email: "Get a 6-digit code sent to your e-mail address each time you sign in.",
};

export const MFA_EMAIL_WEAKER_NOTICE =
  "E-mail codes are the weaker option, because anyone who can read your inbox can read the code.";

export function mfaChoiceUnavailableMessage(reason: MfaChoiceUnavailableReason | string | null | undefined): string {
  switch (reason) {
    case "MAIL_NOT_READY":
      return "E-mail codes are not available right now.";
    case "EMAIL_NOT_VERIFIED":
      return "Your e-mail address must be verified before you can use e-mail codes.";
    default:
      return "This option is not available right now.";
  }
}

export function selfChangeDisallowedMessage(reason: MfaSelfChangeReason | string | null | undefined): string | null {
  switch (reason) {
    case "SETTING_OFF":
    case null:
    case undefined:
      return null;
    case "NOT_A_CUSTOMER":
      return "Only customer accounts can change their own sign-in verification method. Ask an administrator to make changes.";
    case "EXTERNAL_ACCOUNT":
      return "Single sign-on accounts cannot change their sign-in verification method here.";
    case "EXTERNAL_SESSION":
      return "Sign in with your portal password to change your sign-in verification method.";
    case "CHOICE_PENDING":
      return "Finish setting up your first sign-in verification method before switching.";
    default:
      return "You cannot change your sign-in verification method right now.";
  }
}

export function selfChangeOptionUnavailableReasonText(
  reason: MfaSelfChangeUnavailableReason | string | null | undefined,
): string {
  switch (reason) {
    case "NOT_OFFERED":
      return "Not enabled by your administrator.";
    case "MAIL_NOT_READY":
      return "E-mail codes are not available right now.";
    case "EMAIL_NOT_VERIFIED":
      return "Verify your e-mail address before using e-mail codes.";
    case "COOLING":
      return "Temporarily paused after a recent security change.";
    case "CHANGE_LIMIT":
      return "You have reached the limit on verification changes for now.";
    default:
      return "Not available right now.";
  }
}

export function selfChangeOptionSummary(option: MfaSelfChangeOption): string {
  if (option.method === "authenticator") {
    return option.needsProof === "totp"
      ? "Set up an authenticator app and sign in with app codes or passkeys. E-mail codes will stop working."
      : "Sign in with your authenticator app or passkeys only. E-mail codes will stop working.";
  }
  if (option.method === "both") {
    return option.needsProof === "totp"
      ? "Add an authenticator app so you can sign in with either an app or e-mail codes."
      : "Keep your authenticator app and passkeys, and add e-mail codes as a second option.";
  }
  return "Sign in with a 6-digit code sent to your e-mail address. Your authenticator app, passkeys and recovery codes will be removed.";
}

export function selfChangeRefusalMessage(reasonCode: string | undefined, fallback: string): string {
  switch (reasonCode) {
    case "MFA_METHOD_NOT_OFFERED":
      return "That sign-in verification method is not available for your account.";
    case "MAIL_NOT_READY":
      return "E-mail codes are not available right now.";
    case "EMAIL_NOT_VERIFIED":
      return "Your e-mail address must be verified before you can use e-mail codes.";
    case "MFA_METHOD_ALREADY_SET":
      return "Your sign-in verification method is already set.";
    case "MFA_CHOICE_PENDING":
      return "Finish setting up your first sign-in verification method before changing it.";
    case "SELF_CHANGE_DISABLED":
      return "Changing your own sign-in verification method is currently turned off.";
    case "MFA_CHANGE_NOT_STARTED":
      return "That verification change is no longer active. Start again if you still want to switch.";
    case "MFA_CHANGE_COOLING":
      return fallback;
    case "SELF_CHANGE_LIMIT":
      return fallback;
    case "STRONG_VERIFICATION_REQUIRED":
      return fallback;
    default:
      return fallback;
  }
}

export function adminLastChangeSourceLabel(source: AdminMfaLastChangeSource): string {
  switch (source) {
    case "self_service":
      return "Customer";
    case "administrator":
      return "Administrator";
    case "first_sign_in":
      return "Customer (first sign-in)";
  }
}

