/**
 * Increment 12 (D4) — Shared embedded Automation Centre action contracts for the
 * configurable customer Welcome Wizard (`shared/onboardingActions.ts`).
 *
 * Owner: engagement maintainer.
 *
 * Safety invariants:
 *  - Only actions that work without an order context AND carry zero secrets in their
 *    configuration are permitted (`EMBEDDED_ALLOWED_ACTION_KEYS`).
 *  - Definitions store catalogue keys and safe scalars/templates only — never raw URLs,
 *    signing secrets, policy body text, MFA material, or customer-chosen recipients.
 *  - 1..5 actions per `automation` wizard step; at most 10 `automation` steps per wizard.
 */
import { z } from "zod";

export const EMBEDDED_AUTOMATION_MIN_ACTIONS = 1;
export const EMBEDDED_AUTOMATION_MAX_ACTIONS = 5;
export const ONBOARDING_MAX_AUTOMATION_STEPS = 10;

export const EMBEDDED_ALLOWED_ACTION_KEYS = [
  "email.send_template",
  "notification.send_in_app",
  "dashboard.create_alert",
  "support.create_ticket",
  "webhook.enqueue_subscription",
] as const;

export const ONBOARDING_EMBEDDED_ACTION_KEYS = EMBEDDED_ALLOWED_ACTION_KEYS;

export type EmbeddedAllowedActionKey = (typeof EMBEDDED_ALLOWED_ACTION_KEYS)[number];
export type OnboardingEmbeddedActionKey = EmbeddedAllowedActionKey;

export const EMBEDDED_ALLOWED_RECIPIENT_KEYS = [
  "actor",
  "administrators",
  "staff",
] as const;

export type EmbeddedAllowedRecipientKey = (typeof EMBEDDED_ALLOWED_RECIPIENT_KEYS)[number];

/** Only saved webhook subscriptions (`subscription:<ULID>`) work without an order context. */
export const EMBEDDED_SUBSCRIPTION_TARGET_PATTERN = /^subscription:[0-9A-HJKMNP-TV-Z]{26}$/;

/** Default safe template variables available on `onboarding.*` triggers even before registration. */
export const EMBEDDED_DEFAULT_ONBOARDING_FIELDS = [
  "wizard_version",
  "step_key",
  "step_type",
  "policy_public_id",
  "policy_version",
  "acceptance_public_id",
  "session_ended",
  "portal_link",
] as const;

export const EMBEDDED_ACTION_STEP_KEY_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export const embeddedActionStepKeySchema = z
  .string()
  .trim()
  .regex(
    EMBEDDED_ACTION_STEP_KEY_PATTERN,
    "Action step key must be 1–32 ASCII letters, digits, underscores, or hyphens.",
  );

export interface OnboardingEmbeddedAction {
  stepKey: string;
  actionKey: EmbeddedAllowedActionKey;
  label?: string | undefined;
  config: Record<string, unknown>;
}

export type EmbeddedActionStep = OnboardingEmbeddedAction;

/** Strict publish-grade structural schema for a single embedded action. */
export const onboardingEmbeddedActionSchema: z.ZodType<OnboardingEmbeddedAction> = z.strictObject({
  stepKey: embeddedActionStepKeySchema,
  actionKey: z.enum(EMBEDDED_ALLOWED_ACTION_KEYS),
  label: z.string().trim().max(80).optional(),
  config: z.record(z.string(), z.unknown()),
});

export const embeddedActionStepSchema = onboardingEmbeddedActionSchema;

/** Strict publish-grade list schema (1..5 unique-stepKey actions per automation step). */
export const onboardingEmbeddedActionListSchema: z.ZodType<OnboardingEmbeddedAction[]> = z
  .array(onboardingEmbeddedActionSchema)
  .min(
    EMBEDDED_AUTOMATION_MIN_ACTIONS,
    `Choose at least ${EMBEDDED_AUTOMATION_MIN_ACTIONS} action.`,
  )
  .max(
    EMBEDDED_AUTOMATION_MAX_ACTIONS,
    `Choose at most ${EMBEDDED_AUTOMATION_MAX_ACTIONS} actions per step.`,
  )
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, idx) => {
      if (seen.has(item.stepKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [idx, "stepKey"],
          message: `Duplicate action step key '${item.stepKey}'.`,
        });
      }
      seen.add(item.stepKey);
    });
  });

export const embeddedActionListSchema = onboardingEmbeddedActionListSchema;

/**
 * Lenient draft schema for saving work-in-progress wizard drafts (allows 0..5 actions
 * while an administrator is still configuring a newly added automation step; publish requires 1..5
 * plus `services.automations.validateEmbeddedActions`).
 */
export const onboardingEmbeddedActionDraftListSchema: z.ZodType<OnboardingEmbeddedAction[]> = z
  .array(onboardingEmbeddedActionSchema)
  .max(EMBEDDED_AUTOMATION_MAX_ACTIONS);

export interface EmbeddedActionIssue {
  actionIndex: number;
  stepKey: string;
  field?: string | undefined;
  code: string;
  message: string;
}

export interface ValidateEmbeddedActionsOptions {
  /** Defaults to `"onboarding.step_completed"`. */
  triggerKey?: string | undefined;
  /** Defaults to `true` (checks live webhook subscriptions and published mail templates). Pass `false` on draft save for structural-only validation. */
  checkLiveDependencies?: boolean | undefined;
}

export interface ValidateEmbeddedActionsResult {
  valid: boolean;
  normalizedSteps: OnboardingEmbeddedAction[];
  issues: EmbeddedActionIssue[];
  /** Current state of `AUTOMATIONS_CONFIG.enabled` so save/publish can surface the engine-off warning. */
  engineEnabled: boolean;
}

export type EmbeddedScalarValue = string | number | boolean | null;

export interface PreviewEmbeddedActionsInput {
  /** Defaults to `"onboarding.step_completed"`. */
  triggerKey?: string | undefined;
  steps: readonly OnboardingEmbeddedAction[];
  sampleFields?: Record<string, EmbeddedScalarValue> | undefined;
}

export interface EmbeddedActionPlannedStep {
  stepIndex: number;
  stepKey: string;
  actionKey: string;
  wouldRun: boolean;
  previewSummary: string;
}

export interface PreviewEmbeddedActionsResult {
  dryRun: true;
  engineEnabled: boolean;
  valid: boolean;
  issues: EmbeddedActionIssue[];
  plannedSteps: readonly EmbeddedActionPlannedStep[];
}

export interface EnqueueEmbeddedActionsInput {
  /** 26-char ULID of the published `onboarding_wizard_versions` row. */
  sourcePublicId: string;
  /** Display prefix for Run History (defaults to `"Welcome wizard"`). */
  sourceName?: string | undefined;
  /** Published `onboarding_wizard_versions.version_number`. */
  sourceVersion: number;
  /** Wizard automation step key (`<= 48` chars). */
  stepKey: string;
  /** Logical audit/run source key (`onboarding:<versionNumber>:<stepKey>`). Derived if omitted. */
  sourceKey?: string | undefined;
  /** Trigger context key (defaults to `"onboarding.step_completed"`). */
  triggerKey?: string | undefined;
  /** Deterministic idempotency key (`<= 120` ASCII chars, e.g. `onb:v<version>:u<userId>:s:<stepKey>`). */
  idempotencyKey: string;
  actorUserId: number;
  subjectUserId: number;
  fields: Record<string, EmbeddedScalarValue>;
  steps: readonly OnboardingEmbeddedAction[];
  parentCorrelationId?: string | null | undefined;
}

export type EnqueueEmbeddedActionsResult =
  | {
      status: "queued" | "deduplicated";
      runPublicId: string;
      jobId: string;
      reasonCode: null;
      sourceKey: string;
    }
  | {
      status: "skipped_disabled" | "skipped_trashed";
      runPublicId: null;
      jobId: null;
      reasonCode: "AUTOMATIONS_DISABLED" | "CUSTOMER_TRASHED";
      sourceKey: string;
    };

/** Props for the lazy `OnboardingStepActionsSlot` exported from `client/src/app/slots.tsx`. */
export interface OnboardingStepActionsSlotProps {
  value: readonly OnboardingEmbeddedAction[];
  onChange: (next: OnboardingEmbeddedAction[]) => void;
  /** Defaults to `"onboarding.step_completed"`. */
  triggerKey?: string | undefined;
  /** Optional field-level error map from the host builder. */
  errors?: Readonly<Record<string, string>> | undefined;
  disabled?: boolean | undefined;
  idPrefix?: string | undefined;
}

export function formatOnboardingSourceKey(versionNumber: number, stepKey: string): string {
  return `onboarding:${versionNumber}:${stepKey}`;
}
