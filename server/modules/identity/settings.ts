/** Identity settings declarations (platform settings registry). */
import { z } from "zod";
import { defineSetting } from "../platform/settingsRegistry.js";
import { MFA_DEFAULT_CHOICES, MFA_METHODS, type MfaDefaultChoice, type MfaMethod } from "../../../shared/mfaMethod.js";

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
export const MFA_DEFAULT_METHOD_CUSTOMER = defineSetting<MfaDefaultChoice>({
  key: "identity.mfa.default_method.customer",
  owner: "identity",
  group: "identity",
  label: "Verification method for new customers",
  description: "How newly created customer accounts confirm sign-in: authenticator app, e-mail code, either, or let the customer choose at first sign-in. Existing accounts are not changed.",
  // Increment 23 (D2): "choose" = ask the customer at first sign-in. The code default stays `authenticator`
  // (proposal A): an install that never saved this setting behaves exactly as before the upgrade.
  schema: z.enum(MFA_DEFAULT_CHOICES),
  default: "authenticator",
  sensitivity: "internal",
  writeCapability: "platform.settings.manage",
  managedBy: { href: "/admin/settings/sign-in-verification", label: "Sign-in verification settings" },
  ownerWriteOnly: true,
  exportable: false,
});

/**
 * Increment 23 (D2, S2): methods a customer may choose at first sign-in or switch to on the Security page. Always
 * contains `authenticator` (refused otherwise). Never changes an existing account's stored method.
 */
export const MFA_CUSTOMER_METHODS = defineSetting<MfaMethod[]>({
  key: "identity.mfa.customer_methods",
  owner: "identity",
  group: "identity",
  label: "Methods customers may choose",
  description: "Verification methods a customer may choose at first sign-in or switch to. The authenticator app is always allowed.",
  schema: z.array(z.enum(MFA_METHODS)).min(1).max(3)
    .refine((list) => list.includes("authenticator"), { message: "The authenticator app is always allowed." })
    .refine((list) => new Set(list).size === list.length, { message: "Each method may appear once." }),
  default: ["authenticator", "email"],
  sensitivity: "internal",
  writeCapability: "platform.settings.manage",
  managedBy: { href: "/admin/settings/sign-in-verification", label: "Sign-in verification settings" },
  ownerWriteOnly: true,
  exportable: false,
});

/** Increment 23 (D2, S3): customers may change their own method on the Security page. Off by default (proposal A). */
export const MFA_CUSTOMER_SELF_CHANGE = defineSetting<boolean>({
  key: "identity.mfa.customer_self_change",
  owner: "identity",
  group: "identity",
  label: "Customers can change their own verification method",
  description: "Lets customers switch between the allowed methods on their Security page after verifying with their current method.",
  schema: z.boolean(),
  default: false,
  sensitivity: "internal",
  writeCapability: "platform.settings.manage",
  managedBy: { href: "/admin/settings/sign-in-verification", label: "Sign-in verification settings" },
  ownerWriteOnly: true,
  exportable: false,
});
