/**
 * Increment 24 (contract C1, C2, C7, C9): how each registry setting takes part in a configuration transfer.
 * Owner: platform maintainer. Everything here is derived from the DESTINATION registry (review M2): a file only
 * ever carries keys and values.
 *
 *  - `transfer: "environment"` (declared on the setting): never exported or imported; always listed in `skipped`.
 *  - `transfer: "connection"`: travels only in the category `connections`, unticked by default at export and at
 *    import, and is imported through its owner hook (C10).
 *  - access-critical: a change could cut sign-in off; import applies it only with an exact, separate confirmation.
 */
import { SETTING_GROUPS, type AnySettingDefinition } from "./settingsRegistry.js";

export const CONFIG_CATEGORIES = [...SETTING_GROUPS, "connections"] as const;
export type ConfigCategory = (typeof CONFIG_CATEGORIES)[number];

/** C7 / M3: losing mail delivery cuts off e-mail-code sign-in and password reset by e-mail. */
export const ACCESS_CRITICAL_SETTING_KEYS: ReadonlySet<string> = new Set([
  "identity.session.idle_minutes",
  "identity.session.absolute_hours",
  "feature.integrations.smtp",
  "feature.integrations.graph",
  "integrations.smtp.config",
  "integrations.graph.config",
]);

export const CATEGORY_LABELS: Readonly<Record<ConfigCategory, string>> = Object.freeze({
  general: "General",
  presentation: "Presentation",
  security: "Security",
  identity: "Sign-in and sessions",
  mail: "Mail",
  integrations: "Integrations",
  observability: "Log forwarding",
  backup: "Backups",
  jobs: "Background jobs",
  files: "Files",
  orders: "Orders",
  engagement: "Engagement",
  compliance: "Billing and compliance",
  portable: "Portable transfer",
  analytics: "Analytics",
  features: "Features",
  privacy: "Privacy",
  connections: "Connections (server-specific)",
});

/** What a configuration file does NOT carry (C9). Shown on the Configuration tab in plain words. */
export const CONFIG_NOT_CARRIED: readonly string[] = Object.freeze([
  "Single sign-on connections",
  "SIEM and syslog destinations",
  "Storage connections (including SharePoint and Microsoft 365)",
  "Mail templates",
  "The order status catalogue",
  "Products and prices",
  "Policy texts",
  "Automations",
  "Intake forms",
  "Passwords, keys and other secrets (re-enter them on the destination)",
]);

export function categoryOf(def: AnySettingDefinition): ConfigCategory {
  return def.transfer === "connection" ? "connections" : def.group;
}

export function isAccessCritical(def: AnySettingDefinition): boolean {
  return ACCESS_CRITICAL_SETTING_KEYS.has(def.key);
}

export type SkipReason = "ENVIRONMENT" | "SECRET" | "OWNER_MANAGED" | "NOT_EXPORTABLE";

/**
 * Null = this setting travels in a configuration file (an `ownerHook` one only through its hook); otherwise why
 * it never does.
 */
export function skipReasonOf(def: AnySettingDefinition): SkipReason | null {
  if (def.kind === "secret") return "SECRET";
  if (def.transfer === "environment") return "ENVIRONMENT";
  if (def.kind !== "flag" && def.ownerWriteOnly) return "OWNER_MANAGED";
  if (!def.exportable) return "NOT_EXPORTABLE";
  return null;
}

export const isConfigCategory = (value: string): value is ConfigCategory => (CONFIG_CATEGORIES as readonly string[]).includes(value);

/** Server-written consequence for an access-critical change (C7). Mail hooks add their own, more specific text. */
export function sessionConsequence(key: string): string {
  return key === "identity.session.idle_minutes"
    ? "Changes how long anyone, including you, can be idle before being signed out."
    : "Changes the longest time anyone, including you, stays signed in before signing in again.";
}

export function emailCodeSentence(emailCodeAccounts: number): string {
  const who = emailCodeAccounts === 1 ? "1 account signs" : `${emailCodeAccounts} accounts sign`;
  return `${who} in with an e-mail code and cannot sign in until then; no one can reset a password by e-mail.`;
}
