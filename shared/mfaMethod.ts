import type { AuthMethod, UserRole } from "./domain.js";

export const MFA_METHODS = ["authenticator", "email", "both"] as const;
export type MfaMethod = (typeof MFA_METHODS)[number];
export const MFA_PROOFS = ["strong", "email"] as const;
export type MfaProof = (typeof MFA_PROOFS)[number];

/** Stored preference is never authority for admins or external accounts. */
export function effectiveMfaMethod(user: {
  role: UserRole;
  authSource: AuthMethod;
  mfaMethod: MfaMethod;
}): MfaMethod {
  return user.role === "admin" || user.authSource !== "local" ? "authenticator" : user.mfaMethod;
}

/* ------------------------------------------------------------------------------------------------------------
 * Increment 23 — customers choose (first sign-in) and change (Security page) their own method.
 * ---------------------------------------------------------------------------------------------------------- */

/** Values of the new-customer default (setting S1): a method, or "let the customer choose at first sign-in". */
export const MFA_DEFAULT_CHOICES = [...MFA_METHODS, "choose"] as const;
export type MfaDefaultChoice = (typeof MFA_DEFAULT_CHOICES)[number];

/** Methods a first-sign-in choice may record (review L1: never `both`; the second method is added later). */
export const FIRST_CHOICE_METHODS = ["authenticator", "email"] as const satisfies readonly MfaMethod[];
export type FirstChoiceMethod = (typeof FIRST_CHOICE_METHODS)[number];

/** What a session's pending method is for (review M3: every reader names the kind it accepts). */
export const MFA_PENDING_KINDS = ["first_choice", "self_change"] as const;
export type MfaPendingKind = (typeof MFA_PENDING_KINDS)[number];

/** Review M1: the factor family behind a session's latest step-up (proof `strong` covers three of them). */
export const STEP_UP_FACTORS = ["totp", "passkey", "recovery_code", "email_code"] as const;
export type StepUpFactor = (typeof STEP_UP_FACTORS)[number];

export const isFirstChoiceMethod = (value: unknown): value is FirstChoiceMethod =>
  typeof value === "string" && (FIRST_CHOICE_METHODS as readonly string[]).includes(value);

/**
 * D3.2: the account is waiting for its first method. Only a LOCAL CUSTOMER with the pending marker; Entra linking,
 * a role change and an administrator's method change clear the marker (identity), so they never reach here.
 */
export function isChoosingAccount(user: { role: UserRole; authSource?: AuthMethod | undefined; mfaChoicePendingSince?: Date | null | undefined }): boolean {
  return user.role === "customer" && user.authSource === "local" && user.mfaChoicePendingSince !== null && user.mfaChoicePendingSince !== undefined;
}

/** The method a LOCAL session has chosen at first sign-in (kind `first_choice` only), else null. */
export function firstChoiceOf(session: { authMethod?: AuthMethod | undefined; mfaPendingKind?: MfaPendingKind | null | undefined; mfaPendingMethod?: MfaMethod | null | undefined } | null | undefined): FirstChoiceMethod | null {
  if (!session || session.authMethod !== "local" || session.mfaPendingKind !== "first_choice") return null;
  return isFirstChoiceMethod(session.mfaPendingMethod) ? session.mfaPendingMethod : null;
}

/**
 * D3.3 — THE session-aware effective method (one rule for derivation, proof acceptance, e-mail codes and the
 * delivery guard). A choosing account's session uses the method it chose (kind `first_choice`); everything else,
 * including a `self_change` target, uses the account's effective method. While choosing, the STORED method is
 * `authenticator`, so a caller without the session sees the safest value.
 */
export function sessionEffectiveMfaMethod(
  user: { role: UserRole; authSource: AuthMethod; mfaMethod: MfaMethod; mfaChoicePendingSince?: Date | null | undefined },
  session: Parameters<typeof firstChoiceOf>[0],
): MfaMethod {
  const base = effectiveMfaMethod(user);
  if (!isChoosingAccount(user)) return base;
  return firstChoiceOf(session) ?? base;
}

export type FirstChoiceUnavailableReason = "EMAIL_NOT_VERIFIED" | "MAIL_NOT_READY";
export interface FirstChoiceOption { method: FirstChoiceMethod; available: boolean; unavailableReason: FirstChoiceUnavailableReason | null }

/**
 * D3.2: the first-sign-in options = allowed (S2) ∩ {authenticator, email}, in that order. E-mail is unavailable
 * without a verified address or, when the caller read it, ready mail. `stepRequired` uses DATABASE facts only
 * (contradiction C5): two options available without considering mail readiness.
 */
export function firstChoiceOffer(input: { allowed: readonly MfaMethod[]; emailVerified: boolean; mailReady?: boolean | undefined }): { methods: FirstChoiceOption[]; stepRequired: boolean } {
  const methods: FirstChoiceOption[] = [];
  let dbAvailable = 0;
  for (const method of FIRST_CHOICE_METHODS) {
    if (method !== "authenticator" && !input.allowed.includes(method)) continue;
    const reason: FirstChoiceUnavailableReason | null = method === "email"
      ? (!input.emailVerified ? "EMAIL_NOT_VERIFIED" : input.mailReady === false ? "MAIL_NOT_READY" : null)
      : null;
    if (method === "authenticator" || input.emailVerified) dbAvailable += 1;
    methods.push({ method, available: reason === null, unavailableReason: reason });
  }
  return { methods, stepRequired: dbAvailable >= 2 };
}

/** Increment 23 (D5.2): which step-up families a self-service move accepts. */
export type SelfChangeStepUp = "strong" | "strong_or_recovery" | "any";
export type SelfChangeUnavailableReason = "NOT_OFFERED" | "MAIL_NOT_READY" | "EMAIL_NOT_VERIFIED" | "COOLING" | "CHANGE_LIMIT";
export type SelfChangeDisallowedReason = "SETTING_OFF" | "NOT_A_CUSTOMER" | "EXTERNAL_ACCOUNT" | "EXTERNAL_SESSION" | "CHOICE_PENDING";
export interface SelfChangeOption {
  method: MfaMethod;
  current: boolean;
  available: boolean;
  unavailableReason: SelfChangeUnavailableReason | null;
  /** ISO-8601 UTC, computed by the server (LA1). null when available or not time-bound. */
  availableAt: string | null;
  removesFactors: boolean;
  needsProof: "totp" | "email" | null;
  stepUp: SelfChangeStepUp;
}
/** Increment 23 (D4): `identity.me.mfa.selfChange` and `assurance.getState.selfChange`. */
export interface SelfChangeView {
  allowed: boolean;
  reason: SelfChangeDisallowedReason | null;
  /** The verified address, masked (orders `maskEmail`); null when unverified or not allowed. */
  maskedEmail: string | null;
  options: SelfChangeOption[];
}
export const SELF_CHANGE_OFF: SelfChangeView = { allowed: false, reason: "SETTING_OFF", maskedEmail: null, options: [] };
