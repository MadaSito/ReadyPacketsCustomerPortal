/**
 * Increment 12 (D4) — Curated Automation Centre trigger registrations owned by `onboarding`.
 *
 * Owner: integrations maintainer (`server/modules/onboarding/automationTriggers.ts`).
 *
 * Registers:
 *  - `onboarding.started`
 *  - `onboarding.step_completed`
 *  - `onboarding.completed`
 *  - `onboarding.declined`
 *
 * Privacy & security invariants:
 *  - Never exposes policy text, slide Markdown, MFA secrets, or signer names.
 *  - `recipient_name` is marked `personal: true` (resolved per recipient at mail render time only;
 *    never stored on run payloads, logs, webhooks, tickets, or alerts).
 *  - `portal_link` is derived exclusively from trusted `services.config.canonicalOrigin`.
 */
import { ONBOARDING_STEP_TYPES } from "../../../shared/onboardingWizard.js";
import {
  registerAutomationTrigger,
  type AutomationResolvedTriggerContext,
  type AutomationTriggerResolveInput,
  type TriggerCatalogueEntry,
  type TriggerField,
  type TriggerRecipient,
} from "../automations/contracts.js";

const CUSTOMER_RECIPIENT: TriggerRecipient = {
  key: "actor",
  label: "The customer",
  kind: "user",
};
const ADMIN_RECIPIENTS: TriggerRecipient = {
  key: "administrators",
  label: "Administrators",
  kind: "role",
};
const STAFF_RECIPIENTS: TriggerRecipient = {
  key: "staff",
  label: "All staff",
  kind: "role",
};

const ONBOARDING_RECIPIENTS: readonly TriggerRecipient[] = [
  CUSTOMER_RECIPIENT,
  ADMIN_RECIPIENTS,
  STAFF_RECIPIENTS,
];

const WIZARD_VERSION_FIELD: TriggerField = {
  key: "wizard_version",
  label: "Wizard version",
  type: "number",
  from: "event",
};

const PORTAL_LINK_FIELD: TriggerField = {
  key: "portal_link",
  label: "Portal link",
  type: "string",
  from: "context",
};

const RECIPIENT_NAME_FIELD: TriggerField = {
  key: "recipient_name",
  label: "Recipient name",
  type: "string",
  from: "context",
  personal: true,
};

const ONBOARDING_TRIGGER_ENTRIES: readonly TriggerCatalogueEntry[] = [
  {
    key: "onboarding.started",
    label: "Welcome wizard started",
    description: "A customer started a version of the welcome wizard.",
    group: "Accounts",
    owner: "onboarding",
    eventName: "onboarding.started",
    outcomes: ["completed"],
    resourceType: "user",
    fields: [WIZARD_VERSION_FIELD, PORTAL_LINK_FIELD, RECIPIENT_NAME_FIELD],
    recipients: ONBOARDING_RECIPIENTS,
  },
  {
    key: "onboarding.step_completed",
    label: "Welcome wizard step completed",
    description: "A customer completed a step in the welcome wizard.",
    group: "Accounts",
    owner: "onboarding",
    eventName: "onboarding.step_completed",
    outcomes: ["completed"],
    resourceType: "user",
    fields: [
      WIZARD_VERSION_FIELD,
      { key: "step_key", label: "Step key", type: "string", from: "event" },
      {
        key: "step_type",
        label: "Step type",
        type: "enum",
        enumValues: ONBOARDING_STEP_TYPES,
        from: "event",
      },
      { key: "policy_public_id", label: "Policy ID", type: "public_id", from: "event" },
      { key: "policy_version", label: "Policy version", type: "number", from: "event" },
      { key: "acceptance_public_id", label: "Acceptance ID", type: "public_id", from: "event" },
      PORTAL_LINK_FIELD,
      RECIPIENT_NAME_FIELD,
    ],
    recipients: ONBOARDING_RECIPIENTS,
  },
  {
    key: "onboarding.completed",
    label: "Welcome wizard completed",
    description: "A customer finished the welcome wizard.",
    group: "Accounts",
    owner: "onboarding",
    eventName: "onboarding.completed",
    outcomes: ["completed"],
    resourceType: "user",
    fields: [WIZARD_VERSION_FIELD, PORTAL_LINK_FIELD, RECIPIENT_NAME_FIELD],
    recipients: ONBOARDING_RECIPIENTS,
  },
  {
    key: "onboarding.declined",
    label: "Welcome wizard policy declined",
    description: "A customer declined a policy or custom acceptance step in the welcome wizard.",
    group: "Accounts",
    owner: "onboarding",
    eventName: "onboarding.declined",
    outcomes: ["refused", "completed"],
    resourceType: "user",
    fields: [
      WIZARD_VERSION_FIELD,
      { key: "step_key", label: "Step key", type: "string", from: "event" },
      { key: "policy_public_id", label: "Policy ID", type: "public_id", from: "event" },
      { key: "policy_version", label: "Policy version", type: "number", from: "event" },
      { key: "session_ended", label: "Session ended", type: "boolean", from: "event" },
      PORTAL_LINK_FIELD,
      RECIPIENT_NAME_FIELD,
    ],
    recipients: ONBOARDING_RECIPIENTS,
  },
];

async function resolveOnboardingTriggerContext({
  services,
  signal,
}: AutomationTriggerResolveInput): Promise<AutomationResolvedTriggerContext> {
  signal.throwIfAborted();
  return {
    fields: {
      portal_link: new URL("/", services.config.canonicalOrigin).href,
    },
  };
}

let registered = false;

export function registerOnboardingAutomationTriggers(): void {
  if (registered) return;
  registered = true;
  for (const entry of ONBOARDING_TRIGGER_ENTRIES) {
    registerAutomationTrigger({
      key: entry.key,
      entry,
      resolveContext: resolveOnboardingTriggerContext,
    });
  }
}

registerOnboardingAutomationTriggers();
