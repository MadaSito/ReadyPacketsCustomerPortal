/**
 * Increment 12 (D1–D7) — Shared configurable Customer Welcome Wizard definition,
 * draft/canvas schemas, validation rules, and frozen tRPC DTO contracts.
 *
 * Owner: integrations_engineer (`shared/onboardingWizard.ts`).
 *
 * Invariants:
 *  - Strict schema (`onboardingDefinitionSchema`) governs published versions; lenient schema
 *    (`onboardingDraftDefinitionSchema`) allows saving work-in-progress blank-canvas drafts.
 *  - At most 20 steps total, unique step keys, at most 1 `mfa` step, at most 10 `automation` steps.
 *  - Only `info` steps may precede the `mfa` step (never `policy`, `custom_acceptance`, or `automation`).
 *  - `policy` and `custom_acceptance` store `policyPublicId` only (never duplicate title/text prose).
 *  - Slide `body` enforces safe-Markdown rules: no raw HTML, no images/embedded resources, `https:` links only.
 */
import { z } from "zod";

export const ONBOARDING_WIZARD_KEY = "customer_welcome" as const;
export const ONBOARDING_MAX_STEPS = 20;
export const ONBOARDING_MAX_AUTOMATION_STEPS = 10;
export const ONBOARDING_MIN_ACTIONS_PER_STEP = 1;
export const ONBOARDING_MAX_ACTIONS_PER_STEP = 5;
export const ONBOARDING_MAX_HIGHLIGHTS = 6;
export const ONBOARDING_MAX_HIGHLIGHT_LENGTH = 240;
export const ONBOARDING_MAX_WELCOME_TITLE_LENGTH = 120;
export const ONBOARDING_MAX_STEP_TITLE_LENGTH = 160;
export const ONBOARDING_MAX_BUTTON_LABEL_LENGTH = 60;
export const ONBOARDING_MAX_INFO_BODY_LENGTH = 8_000;
export const ONBOARDING_MAX_MFA_INTRO_LENGTH = 2_000;
export const ONBOARDING_MAX_CHANGE_SUMMARY_LENGTH = 500;
export const ONBOARDING_MAX_AUTOMATION_LABEL_LENGTH = 120;

export const ONBOARDING_AUDIENCES = ["all_customers", "new_customers"] as const;
export type OnboardingAudience = (typeof ONBOARDING_AUDIENCES)[number];

export const ONBOARDING_STEP_TYPES = [
  "info",
  "mfa",
  "policy",
  "custom_acceptance",
  "automation",
] as const;
export type OnboardingStepType = (typeof ONBOARDING_STEP_TYPES)[number];

export const ONBOARDING_SIGNATURE_MODES = ["checkbox", "typed_name"] as const;
export type OnboardingSignatureMode = (typeof ONBOARDING_SIGNATURE_MODES)[number];

export const ONBOARDING_DECLINE_ACTIONS = ["end_session", "stay"] as const;
export type OnboardingDeclineAction = (typeof ONBOARDING_DECLINE_ACTIONS)[number];

export const ONBOARDING_PROGRESS_STATES = ["in_progress", "completed", "declined"] as const;
export type OnboardingProgressState = (typeof ONBOARDING_PROGRESS_STATES)[number];

export const ONBOARDING_EMBEDDED_ACTION_KEYS = [
  "email.send_template",
  "notification.send_in_app",
  "dashboard.create_alert",
  "support.create_ticket",
  "webhook.enqueue_subscription",
] as const;
export type OnboardingEmbeddedActionKey = (typeof ONBOARDING_EMBEDDED_ACTION_KEYS)[number];

export const ONBOARDING_STEP_KEY_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/;
export const PUBLIC_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const EMBEDDED_ACTION_STEP_KEY_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

const normalizeText = (value: string): string => value.normalize("NFC").replace(/\r\n?/g, "\n");
const draftText = (max: number) => z.string().max(max).transform(normalizeText);
const trimmedRequiredText = (max: number, label: string) =>
  z
    .string()
    .transform((value) => normalizeText(value).trim())
    .pipe(z.string().min(1, `${label} is required.`).max(max, `${label} must be at most ${max} characters.`));

export const onboardingStepKeySchema = z
  .string()
  .trim()
  .regex(
    ONBOARDING_STEP_KEY_PATTERN,
    "Step key must start with a lowercase letter and use 2–48 lowercase letters, digits, underscores, or hyphens.",
  );

export const ulidSchema = z
  .string()
  .trim()
  .regex(PUBLIC_ID_PATTERN, "Select a valid Policy Centre document.");

/* --------------------------------------------------------- slide safety check */

const MARKDOWN_IMAGE_TOKEN = /!\[[^\]]*\]\([^)]*\)/;
const MARKDOWN_LINK_TOKEN = /(?<!!)\[([^\]]+)\]\(([^)\s]+)\)/g;
const RAW_HTML_TAG_TOKEN =
  /<\s*\/?\s*(?:script|iframe|object|embed|svg|img|video|audio|source|style|link|meta|base|form|input|button|textarea|select|a|div|span|p|br|hr|table|tr|td|th|h[1-6])\b/i;
const HTML_EVENT_ATTR_TOKEN = /<[^>]*\bon[a-z]+\s*=/i;

export function isAllowedSlideLinkHref(href: string): boolean {
  try {
    const parsed = new URL(href.trim());
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export interface SlideSafetyViolation {
  code:
    | "SLIDE_RAW_HTML_FORBIDDEN"
    | "SLIDE_EMBEDDED_RESOURCE_FORBIDDEN"
    | "SLIDE_NON_HTTPS_LINK";
  message: string;
}

export function inspectSlideBodySafety(body: string): SlideSafetyViolation[] {
  const violations: SlideSafetyViolation[] = [];
  if (RAW_HTML_TAG_TOKEN.test(body) || HTML_EVENT_ATTR_TOKEN.test(body)) {
    violations.push({
      code: "SLIDE_RAW_HTML_FORBIDDEN",
      message: "Slides may not contain HTML markup.",
    });
  }
  if (MARKDOWN_IMAGE_TOKEN.test(body)) {
    violations.push({
      code: "SLIDE_EMBEDDED_RESOURCE_FORBIDDEN",
      message: "Slides may not include images or embedded resources.",
    });
  }
  let sawBadLink = false;
  for (const match of body.matchAll(MARKDOWN_LINK_TOKEN)) {
    const href = match[2] ?? "";
    if (!isAllowedSlideLinkHref(href)) {
      sawBadLink = true;
      break;
    }
  }
  if (sawBadLink) {
    violations.push({
      code: "SLIDE_NON_HTTPS_LINK",
      message: "Slide links must use https:// without credentials.",
    });
  }
  return violations;
}

/* ----------------------------------------------------- embedded action shapes */

export interface OnboardingEmbeddedAction {
  stepKey: string;
  actionKey: OnboardingEmbeddedActionKey;
  label?: string | undefined;
  config: Record<string, unknown>;
}

export const onboardingEmbeddedActionSchema: z.ZodType<OnboardingEmbeddedAction> = z.strictObject({
  stepKey: z
    .string()
    .trim()
    .regex(
      EMBEDDED_ACTION_STEP_KEY_PATTERN,
      "Action step key must be 1–32 ASCII letters, digits, underscores, or hyphens.",
    ),
  actionKey: z.enum(ONBOARDING_EMBEDDED_ACTION_KEYS),
  label: z.string().trim().max(80).optional(),
  config: z.record(z.string(), z.unknown()),
});

export const onboardingEmbeddedActionListSchema: z.ZodType<OnboardingEmbeddedAction[]> = z
  .array(onboardingEmbeddedActionSchema)
  .min(ONBOARDING_MIN_ACTIONS_PER_STEP, "Choose at least 1 action.")
  .max(ONBOARDING_MAX_ACTIONS_PER_STEP, `Choose at most ${ONBOARDING_MAX_ACTIONS_PER_STEP} actions per step.`)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.stepKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "stepKey"],
          message: `Duplicate action step key '${item.stepKey}'.`,
        });
      }
      seen.add(item.stepKey);
    });
  });

export const onboardingEmbeddedActionDraftListSchema: z.ZodType<OnboardingEmbeddedAction[]> = z
  .array(onboardingEmbeddedActionSchema)
  .max(ONBOARDING_MAX_ACTIONS_PER_STEP);

/* ------------------------------------------------------- strict publish steps */

export const onboardingInfoStepSchema = z
  .strictObject({
    key: onboardingStepKeySchema,
    type: z.literal("info"),
    title: trimmedRequiredText(ONBOARDING_MAX_STEP_TITLE_LENGTH, "Slide title"),
    body: draftText(ONBOARDING_MAX_INFO_BODY_LENGTH),
    highlights: z
      .array(trimmedRequiredText(ONBOARDING_MAX_HIGHLIGHT_LENGTH, "Highlight"))
      .max(ONBOARDING_MAX_HIGHLIGHTS)
      .default([]),
    buttonLabel: draftText(ONBOARDING_MAX_BUTTON_LABEL_LENGTH)
      .transform((value) => value.trim())
      .default(""),
  })
  .superRefine((step, ctx) => {
    for (const violation of inspectSlideBodySafety(step.body)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["body"],
        message: violation.message,
      });
    }
    for (const violation of inspectSlideBodySafety(step.title)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["title"],
        message: violation.message,
      });
    }
  });

export const onboardingMfaStepSchema = z
  .strictObject({
    key: onboardingStepKeySchema,
    type: z.literal("mfa"),
    intro: draftText(ONBOARDING_MAX_MFA_INTRO_LENGTH)
      .transform((value) => value.trim())
      .default(""),
  })
  .superRefine((step, ctx) => {
    for (const violation of inspectSlideBodySafety(step.intro)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["intro"],
        message: violation.message,
      });
    }
  });

export const onboardingPolicyStepSchema = z.strictObject({
  key: onboardingStepKeySchema,
  type: z.literal("policy"),
  policyPublicId: ulidSchema,
  signatureMode: z.enum(ONBOARDING_SIGNATURE_MODES).default("checkbox"),
  onDecline: z.enum(ONBOARDING_DECLINE_ACTIONS).default("end_session"),
});

export const onboardingCustomAcceptanceStepSchema = z.strictObject({
  key: onboardingStepKeySchema,
  type: z.literal("custom_acceptance"),
  policyPublicId: ulidSchema,
  signatureMode: z.enum(ONBOARDING_SIGNATURE_MODES).default("checkbox"),
  onDecline: z.enum(ONBOARDING_DECLINE_ACTIONS).default("end_session"),
});

export const onboardingAutomationStepSchema = z.strictObject({
  key: onboardingStepKeySchema,
  type: z.literal("automation"),
  label: draftText(ONBOARDING_MAX_AUTOMATION_LABEL_LENGTH)
    .transform((value) => value.trim())
    .optional(),
  actions: onboardingEmbeddedActionListSchema,
});

export const onboardingStepSchema = z.discriminatedUnion("type", [
  onboardingInfoStepSchema,
  onboardingMfaStepSchema,
  onboardingPolicyStepSchema,
  onboardingCustomAcceptanceStepSchema,
  onboardingAutomationStepSchema,
]);

export type OnboardingInfoStep = z.output<typeof onboardingInfoStepSchema>;
export type OnboardingMfaStep = z.output<typeof onboardingMfaStepSchema>;
export type OnboardingPolicyStep = z.output<typeof onboardingPolicyStepSchema>;
export type OnboardingCustomAcceptanceStep = z.output<typeof onboardingCustomAcceptanceStepSchema>;
export type OnboardingAutomationStep = z.output<typeof onboardingAutomationStepSchema>;
export type OnboardingStep = z.output<typeof onboardingStepSchema>;

export function isCustomerVisibleStep(step: { type: OnboardingStepType }): boolean {
  return step.type !== "automation";
}

export function countVisibleSteps(steps: readonly { type: OnboardingStepType }[]): number {
  let count = 0;
  for (const step of steps) {
    if (isCustomerVisibleStep(step)) count += 1;
  }
  return count;
}

export const onboardingDefinitionSchema = z
  .strictObject({
    welcomeTitle: trimmedRequiredText(ONBOARDING_MAX_WELCOME_TITLE_LENGTH, "Welcome title"),
    audience: z.enum(ONBOARDING_AUDIENCES).default("all_customers"),
    steps: z.array(onboardingStepSchema).min(1).max(ONBOARDING_MAX_STEPS),
  })
  .superRefine((def, ctx) => {
    const seenKeys = new Set<string>();
    let mfaIndex = -1;
    let mfaCount = 0;
    let automationCount = 0;
    let visibleCount = 0;

    def.steps.forEach((step, idx) => {
      if (seenKeys.has(step.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["steps", idx, "key"],
          message: `Duplicate step key '${step.key}'.`,
        });
      }
      seenKeys.add(step.key);

      if (isCustomerVisibleStep(step)) visibleCount += 1;
      if (step.type === "mfa") {
        mfaCount += 1;
        if (mfaIndex === -1) mfaIndex = idx;
        if (mfaCount > 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["steps", idx, "type"],
            message: "At most one two-step verification step may be added.",
          });
        }
      }
      if (step.type === "automation") {
        automationCount += 1;
      }
    });

    if (visibleCount === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["steps"],
        message: "Add at least one customer-visible step before publishing.",
      });
    }
    if (automationCount > ONBOARDING_MAX_AUTOMATION_STEPS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["steps"],
        message: `At most ${ONBOARDING_MAX_AUTOMATION_STEPS} automation steps may be added.`,
      });
    }
    if (mfaIndex > 0) {
      for (let i = 0; i < mfaIndex; i += 1) {
        const before = def.steps[i];
        if (before && before.type !== "info") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["steps", i, "type"],
            message: "Only information slides may appear before the two-step verification step.",
          });
        }
      }
    }
  });

export type OnboardingDefinition = z.output<typeof onboardingDefinitionSchema>;

/* -------------------------------------------------------- lenient draft shape */

export const onboardingDraftInfoStepSchema = z.strictObject({
  key: draftText(48),
  type: z.literal("info"),
  title: draftText(ONBOARDING_MAX_STEP_TITLE_LENGTH).default(""),
  body: draftText(ONBOARDING_MAX_INFO_BODY_LENGTH).default(""),
  highlights: z.array(draftText(ONBOARDING_MAX_HIGHLIGHT_LENGTH)).max(ONBOARDING_MAX_HIGHLIGHTS).default([]),
  buttonLabel: draftText(ONBOARDING_MAX_BUTTON_LABEL_LENGTH).default(""),
});

export const onboardingDraftMfaStepSchema = z.strictObject({
  key: draftText(48),
  type: z.literal("mfa"),
  intro: draftText(ONBOARDING_MAX_MFA_INTRO_LENGTH).default(""),
});

export const onboardingDraftPolicyStepSchema = z.strictObject({
  key: draftText(48),
  type: z.literal("policy"),
  policyPublicId: draftText(26).default(""),
  signatureMode: z.enum(ONBOARDING_SIGNATURE_MODES).default("checkbox"),
  onDecline: z.enum(ONBOARDING_DECLINE_ACTIONS).default("end_session"),
});

export const onboardingDraftCustomAcceptanceStepSchema = z.strictObject({
  key: draftText(48),
  type: z.literal("custom_acceptance"),
  policyPublicId: draftText(26).default(""),
  signatureMode: z.enum(ONBOARDING_SIGNATURE_MODES).default("checkbox"),
  onDecline: z.enum(ONBOARDING_DECLINE_ACTIONS).default("end_session"),
});

export const onboardingDraftAutomationStepSchema = z.strictObject({
  key: draftText(48),
  type: z.literal("automation"),
  label: draftText(ONBOARDING_MAX_AUTOMATION_LABEL_LENGTH).optional(),
  actions: onboardingEmbeddedActionDraftListSchema.default([]),
});

export const onboardingDraftStepSchema = z.discriminatedUnion("type", [
  onboardingDraftInfoStepSchema,
  onboardingDraftMfaStepSchema,
  onboardingDraftPolicyStepSchema,
  onboardingDraftCustomAcceptanceStepSchema,
  onboardingDraftAutomationStepSchema,
]);

export const onboardingDraftDefinitionSchema = z.strictObject({
  welcomeTitle: draftText(ONBOARDING_MAX_WELCOME_TITLE_LENGTH).default("Welcome to ReadyPackets"),
  audience: z.enum(ONBOARDING_AUDIENCES).default("all_customers"),
  steps: z.array(onboardingDraftStepSchema).max(ONBOARDING_MAX_STEPS).default([]),
});

export type OnboardingDraftStep = z.output<typeof onboardingDraftStepSchema>;
export type OnboardingDraftDefinition = z.output<typeof onboardingDraftDefinitionSchema>;

export const BLANK_ONBOARDING_DRAFT: OnboardingDraftDefinition = {
  welcomeTitle: "Welcome to ReadyPackets",
  audience: "all_customers",
  steps: [],
};

const coordinateSchema = z.number().int().min(-10_000).max(10_000);
export const onboardingCanvasLayoutSchema = z.strictObject({
  nodes: z
    .array(
      z.strictObject({
        key: z.string().max(48),
        x: coordinateSchema,
        y: coordinateSchema,
      }),
    )
    .max(ONBOARDING_MAX_STEPS + 4),
});
export type OnboardingCanvasLayout = z.output<typeof onboardingCanvasLayoutSchema>;

export function pruneOnboardingLayout(
  layout: OnboardingCanvasLayout | null | undefined,
  definition: { steps: readonly { key: string }[] },
): OnboardingCanvasLayout | null {
  if (!layout) return null;
  const allowed = new Set<string>(["__start__", "__end__", ...definition.steps.map((s) => s.key).filter(Boolean)]);
  const seen = new Set<string>();
  const nodes = layout.nodes.filter((node) => {
    if (!allowed.has(node.key) || seen.has(node.key)) return false;
    seen.add(node.key);
    return true;
  });
  return { nodes };
}

/* --------------------------------------------------------- validation issues */

export type OnboardingIssueSeverity = "error" | "warning";

export const ONBOARDING_ISSUE_CODES = [
  "WELCOME_TITLE_REQUIRED",
  "NO_VISIBLE_STEPS",
  "TOO_MANY_STEPS",
  "TOO_MANY_AUTOMATION_STEPS",
  "INVALID_STEP_KEY",
  "DUPLICATE_STEP_KEY",
  "DUPLICATE_MFA_STEP",
  "STEP_BEFORE_MFA_FORBIDDEN",
  "SLIDE_TITLE_REQUIRED",
  "SLIDE_RAW_HTML_FORBIDDEN",
  "SLIDE_EMBEDDED_RESOURCE_FORBIDDEN",
  "SLIDE_NON_HTTPS_LINK",
  "HIGHLIGHT_EMPTY",
  "POLICY_REQUIRED",
  "POLICY_UNAVAILABLE",
  "POLICY_KIND_MISMATCH",
  "DUPLICATE_POLICY_STEP",
  "AUTOMATION_ACTIONS_EMPTY",
  "AUTOMATION_ACTION_INVALID",
  "AUTOMATIONS_ENGINE_DISABLED",
] as const;
export type OnboardingIssueCode = (typeof ONBOARDING_ISSUE_CODES)[number];

export interface OnboardingIssue {
  severity: OnboardingIssueSeverity;
  code: OnboardingIssueCode | string;
  path: string;
  message: string;
}

/** Pure structural + rule validation over a draft definition (cross-module policy/action checks are appended by the server). */
export function validateOnboardingDraft(definition: OnboardingDraftDefinition): OnboardingIssue[] {
  const issues: OnboardingIssue[] = [];
  const pushError = (code: OnboardingIssueCode, path: string, message: string) =>
    issues.push({ severity: "error", code, path, message });
  const pushWarning = (code: OnboardingIssueCode, path: string, message: string) =>
    issues.push({ severity: "warning", code, path, message });

  if (!definition.welcomeTitle.trim()) {
    pushError("WELCOME_TITLE_REQUIRED", "welcomeTitle", "Enter a welcome title.");
  }
  if (definition.steps.length > ONBOARDING_MAX_STEPS) {
    pushError("TOO_MANY_STEPS", "steps", `At most ${ONBOARDING_MAX_STEPS} steps may be added.`);
  }

  const seenKeys = new Set<string>();
  const seenPolicies = new Set<string>();
  let visibleCount = 0;
  let mfaCount = 0;
  let firstMfaIndex = -1;
  let automationCount = 0;

  definition.steps.forEach((step, idx) => {
    const basePath = `steps.${idx}`;
    const trimmedKey = step.key.trim();
    if (!ONBOARDING_STEP_KEY_PATTERN.test(trimmedKey)) {
      pushError(
        "INVALID_STEP_KEY",
        `${basePath}.key`,
        "Step key must start with a lowercase letter and use 2–48 lowercase letters, digits, underscores, or hyphens.",
      );
    } else if (seenKeys.has(trimmedKey)) {
      pushError("DUPLICATE_STEP_KEY", `${basePath}.key`, `Step key '${trimmedKey}' is already used.`);
    } else {
      seenKeys.add(trimmedKey);
    }

    if (isCustomerVisibleStep(step)) visibleCount += 1;

    switch (step.type) {
      case "info": {
        if (!step.title.trim()) {
          pushError("SLIDE_TITLE_REQUIRED", `${basePath}.title`, "Enter a slide title.");
        } else {
          for (const violation of inspectSlideBodySafety(step.title)) {
            pushError(violation.code, `${basePath}.title`, violation.message);
          }
        }
        for (const violation of inspectSlideBodySafety(step.body)) {
          pushError(violation.code, `${basePath}.body`, violation.message);
        }
        step.highlights.forEach((item, hIdx) => {
          if (!item.trim()) {
            pushError("HIGHLIGHT_EMPTY", `${basePath}.highlights.${hIdx}`, "Remove empty highlight items or enter text.");
          }
        });
        break;
      }
      case "mfa": {
        mfaCount += 1;
        if (firstMfaIndex === -1) firstMfaIndex = idx;
        if (mfaCount > 1) {
          pushError(
            "DUPLICATE_MFA_STEP",
            `${basePath}.type`,
            "At most one two-step verification step may be added.",
          );
        }
        for (const violation of inspectSlideBodySafety(step.intro)) {
          pushError(violation.code, `${basePath}.intro`, violation.message);
        }
        break;
      }
      case "policy":
      case "custom_acceptance": {
        const policyId = step.policyPublicId.trim();
        if (!PUBLIC_ID_PATTERN.test(policyId)) {
          pushError(
            "POLICY_REQUIRED",
            `${basePath}.policyPublicId`,
            step.type === "custom_acceptance"
              ? "Choose or create a custom acceptance policy."
              : "Choose a published Policy Centre policy.",
          );
        } else if (seenPolicies.has(policyId)) {
          pushWarning(
            "DUPLICATE_POLICY_STEP",
            `${basePath}.policyPublicId`,
            "This policy is already included in an earlier step.",
          );
        } else {
          seenPolicies.add(policyId);
        }
        break;
      }
      case "automation": {
        automationCount += 1;
        if (step.actions.length < ONBOARDING_MIN_ACTIONS_PER_STEP) {
          pushError(
            "AUTOMATION_ACTIONS_EMPTY",
            `${basePath}.actions`,
            "Add at least one action to this automation step.",
          );
        }
        break;
      }
    }
  });

  if (visibleCount === 0) {
    pushError("NO_VISIBLE_STEPS", "steps", "Add at least one customer-visible step before publishing.");
  }
  if (automationCount > ONBOARDING_MAX_AUTOMATION_STEPS) {
    pushError(
      "TOO_MANY_AUTOMATION_STEPS",
      "steps",
      `At most ${ONBOARDING_MAX_AUTOMATION_STEPS} automation steps may be added.`,
    );
  }
  if (firstMfaIndex > 0) {
    for (let i = 0; i < firstMfaIndex; i += 1) {
      const prior = definition.steps[i];
      if (prior && prior.type !== "info") {
        pushError(
          "STEP_BEFORE_MFA_FORBIDDEN",
          `steps.${i}.type`,
          "Only information slides may appear before the two-step verification step.",
        );
      }
    }
  }

  return issues;
}

/* ------------------------------------------------ frozen DTOs (admin & runner) */

export interface OnboardingPolicyWizardUsage {
  usedByEnabledPublished: boolean;
  usedByDisabledPublished: boolean;
  publishedVersionNumber: number | null;
  usedByDraft: boolean;
  stepLabels: string[];
}

export interface OnboardingStepResultRecord {
  wizardVersionNumber: number;
  stepKey: string;
  stepType: OnboardingStepType;
  outcome: "completed" | "passed_over" | "declined" | "queued" | "skipped";
  recordedAt: string;
  acceptancePublicId?: string | null;
  declinePublicId?: string | null;
  signatureMode?: OnboardingSignatureMode | null;
  policyVersionNumber?: number | null;
  automationRunPublicId?: string | null;
}

export type OnboardingRunnerCurrentScreen =
  | {
      type: "info";
      stepKey: string;
      title: string;
      body: string;
      highlights: readonly string[];
      buttonLabel: string;
      linksAsText: false;
      canGoBack: boolean;
    }
  | {
      type: "policy" | "custom_acceptance";
      stepKey: string;
      policyPublicId: string;
      policyVersionPublicId: string;
      versionNumber: number;
      versionLabel: string;
      title: string;
      bodyText: string;
      contentFormat: "plain_text" | "safe_markdown";
      contentHash: string;
      signatureMode: OnboardingSignatureMode;
      expectedNameHint: string | null;
      onDecline: OnboardingDeclineAction;
      declinedStay: boolean;
    };

export type OnboardingRunnerState =
  | {
      phase: "not_required";
      welcomeTitle: string;
    }
  | {
      phase: "pre_mfa";
      welcomeTitle: string;
      wizardVersionPublicId: string;
      wizardVersionNumber: number;
      mfaPendingStep: "enroll_mfa" | "acknowledge_recovery_codes";
      preMfaSlides: readonly {
        stepKey: string;
        title: string;
        body: string;
        highlights: readonly string[];
        buttonLabel: string;
      }[];
      mfaStep: {
        stepKey: string;
        intro: string;
      };
      mfaStepNumber: number;
      totalSteps: number;
    }
  | {
      phase: "needs_enter";
      welcomeTitle: string;
      wizardVersionPublicId: string;
      wizardVersionNumber: number;
    }
  | {
      phase: "active";
      welcomeTitle: string;
      wizardVersionPublicId: string;
      wizardVersionNumber: number;
      rowVersion: number;
      status: "in_progress" | "blocked" | "completed";
      blockedCode: "ONBOARDING_POLICY_UNAVAILABLE" | null;
      blockedStepKey: string | null;
      stepNumber: number | null;
      totalSteps: number;
      currentScreen: OnboardingRunnerCurrentScreen | null;
    };

export type OnboardingRunnerDeclineResult =
  | {
      outcome: "session_ended";
      signedOutReason: "onboarding_declined";
    }
  | {
      outcome: "stay";
      state: OnboardingRunnerState;
    };

export interface OnboardingPublishedVersionSummary {
  versionPublicId: string;
  versionNumber: number;
  welcomeTitle: string;
  audience: OnboardingAudience;
  definitionSha256: string;
  changeSummary: string;
  requireRepeat: boolean;
  publishedAt: Date;
}

export interface OnboardingAdminHeadView {
  enabled: boolean;
  firstEnabledAt: Date | null;
  rowVersion: number;
  lastRequireRepeatVersion: number;
  currentVersion: OnboardingPublishedVersionSummary | null;
}

export interface OnboardingAdminDraftView {
  definition: OnboardingDraftDefinition;
  layout: OnboardingCanvasLayout | null;
  baseVersionNumber: number | null;
  rowVersion: number;
  updatedAt: Date | null;
  issues: OnboardingIssue[];
  publishable: boolean;
}

export interface OnboardingAdminGetResult {
  head: OnboardingAdminHeadView;
  draft: OnboardingAdminDraftView;
  automationsGloballyEnabled: boolean;
  onboardingDisabledByHost: boolean;
}

export interface OnboardingVersionCounts {
  started: number;
  inProgress: number;
  completed: number;
  declined: number;
}

export interface OnboardingVersionListItem extends OnboardingPublishedVersionSummary {
  isActive: boolean;
  counts: OnboardingVersionCounts;
}

export interface OnboardingVersionDetail extends OnboardingVersionListItem {
  definition: OnboardingDefinition;
  layout: OnboardingCanvasLayout | null;
}

export interface OnboardingPolicyOption {
  policyPublicId: string;
  slug: string;
  title: string;
  kind: "standard" | "custom_acceptance";
  audience: "all" | "customer";
  active: boolean;
  requiresAcceptance: boolean;
  requiresTypedSignature: boolean;
  publishedVersion: {
    versionPublicId: string;
    versionNumber: number;
    versionLabel: string;
    contentFormat: "plain_text" | "safe_markdown";
    contentHash: string;
    effectiveAt: Date;
  } | null;
}

export interface OnboardingPreviewScreen {
  stepNumber: number;
  totalSteps: number;
  stepKey: string;
  linksAsText: boolean;
  canGoBack: boolean;
  screen:
    | {
        type: "info";
        title: string;
        body: string;
        highlights: string[];
        buttonLabel: string;
      }
    | {
        type: "mfa";
        intro: string;
      }
    | {
        type: "policy" | "custom_acceptance";
        available: true;
        policyPublicId: string;
        versionPublicId: string;
        versionNumber: number;
        versionLabel: string;
        title: string;
        bodyText: string;
        contentFormat: "plain_text" | "safe_markdown";
        effectiveSignatureMode: OnboardingSignatureMode;
        onDecline: OnboardingDeclineAction;
      }
    | {
        type: "policy" | "custom_acceptance";
        available: false;
        policyPublicId: string;
        reason: string;
        onDecline: OnboardingDeclineAction;
      };
}

export interface OnboardingPreviewAutomationItem {
  stepKey: string;
  afterScreenStepKey: string | null;
  valid: boolean;
  engineEnabled: boolean;
  issues: {
    actionIndex: number;
    stepKey: string;
    field?: string | undefined;
    code: string;
    message: string;
  }[];
  plannedSteps: {
    stepIndex: number;
    stepKey: string;
    actionKey: string;
    wouldRun: boolean;
    previewSummary: string;
  }[];
}

export interface OnboardingPreviewResult {
  welcomeTitle: string;
  audience: OnboardingAudience;
  automationsGloballyEnabled: boolean;
  issues: OnboardingIssue[];
  publishable: boolean;
  screens: OnboardingPreviewScreen[];
  automations: OnboardingPreviewAutomationItem[];
}
