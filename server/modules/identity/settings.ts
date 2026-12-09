/** Identity settings declarations (platform settings registry). */
import { z } from "zod";
import { defineSetting } from "../platform/settingsRegistry.js";
import { MFA_METHODS, type MfaMethod } from "../../../shared/mfaMethod.js";

export const SESSION_IDLE_MINUTES = defineSetting({
  key: "identity.session.idle_minutes",
  owner: "identity",
  group: "identity",
  label: "Session idle timeout (minutes)",
  description: "A session with no activity for this long is signed out. Applies to existing sessions immediately.",
  schema: z.number().int().min(5).max(240),
  default: 30,
  sensitivity: "internal",
});

export const SESSION_ABSOLUTE_HOURS = defineSetting({
  key: "identity.session.absolute_hours",
  owner: "identity",
  group: "identity",
  label: "Session absolute lifetime (hours)",
  description: "Maximum session lifetime regardless of activity. Applies to existing sessions immediately.",
  schema: z.number().int().min(1).max(72),
  default: 12,
  sensitivity: "internal",
});

export const REGISTRATION_ENABLED = defineSetting({
  key: "identity.registration.enabled",
  owner: "identity",
  group: "identity",
  label: "Public registration",
  description: "Allow visitors to create a customer account from the sign-in page.",
  schema: z.boolean(),
  default: true,
  sensitivity: "public",
});

/** Single-use link lifetimes (fixed policy, not settings). */
export const TOKEN_TTL_MS = {
  verify_email: 24 * 60 * 60 * 1000,
  password_reset: 30 * 60 * 1000,
  invitation: 72 * 60 * 60 * 1000,
  admin_set_password: 24 * 60 * 60 * 1000,
} as const;

/** Minimum gap between two verification / reset e-mails for the same account. */
export const RESEND_MIN_INTERVAL_MS = 60 * 1000;

/**
 * Increment 17 (D2 item 2 as narrowed by R2/R14/R15): the verification method stored on NEW LOCAL CUSTOMER accounts
 * (registration, administrator create, import without a value). Staff, administrators, SSO just-in-time, bootstrap
 * and demo accounts are always created as `authenticator`. Existing accounts are never touched. Owner-managed:
 * only identity's "Sign-in verification" card writes it (administrator + fresh step-up, audited); the generic
 * settings editor and configuration import refuse it.
 */
export const MFA_DEFAULT_METHOD_CUSTOMER = defineSetting<MfaMethod>({
  key: "identity.mfa.default_method.customer",
  owner: "identity",
  group: "identity",
  label: "Verification method for new customers",
  description: "How newly created customer accounts confirm sign-in: authenticator app, e-mail code, or either. Existing accounts are not changed.",
  schema: z.enum(MFA_METHODS),
  default: "authenticator",
  sensitivity: "internal",
  writeCapability: "platform.settings.manage",
  managedBy: { href: "/admin/settings/sign-in-verification", label: "Sign-in verification settings" },
  ownerWriteOnly: true,
  exportable: false,
});
