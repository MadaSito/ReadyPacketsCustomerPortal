import { describe, expect, it } from "vitest";
import {
  BLANK_ONBOARDING_DRAFT,
  countCustomerVisibleSteps,
  inspectSlideBodySafety,
  ONBOARDING_MAX_AUTOMATION_STEPS,
  ONBOARDING_MAX_STEPS,
  onboardingDefinitionSchema,
  pruneOnboardingLayout,
  validateOnboardingDraft,
  type OnboardingDraftDefinition,
  type OnboardingDraftStep,
} from "./onboardingWizard.js";

const SYNTHETIC_POLICY_A = "01J0000000000000000000000A";
const SYNTHETIC_POLICY_B = "01J0000000000000000000000B";

describe("shared/onboardingWizard pure contracts & validation", () => {
  it("accepts a valid multi-step welcome wizard definition and counts only customer-visible steps", () => {
    const def: OnboardingDraftDefinition = {
      welcomeTitle: "Welcome to ReadyPackets",
      audience: "new_customers",
      steps: [
        {
          key: "intro_slide",
          type: "info",
          title: "Before we set up two-step sign-in",
          body: "Read our [security guide](https://portal.example.test/help).",
          highlights: ["Takes under two minutes"],
          buttonLabel: "Continue",
        },
        {
          key: "mfa_gate",
          type: "mfa",
          intro: "Scan the QR code with your authenticator app.",
        },
        {
          key: "terms_step",
          type: "policy",
          policyPublicId: SYNTHETIC_POLICY_A,
          signatureMode: "checkbox",
          onDecline: "end_session",
        },
        {
          key: "welcome_notify",
          type: "automation",
          actions: [
            {
              stepKey: "notify_actor",
              actionKey: "notification.send_in_app",
              config: {
                recipientKey: "actor",
                title: "Welcome",
                body: "Your setup is complete.",
              },
            },
          ],
        },
      ],
    };

    const issues = validateOnboardingDraft(def);
    expect(issues).toEqual([]);
    expect(onboardingDefinitionSchema.safeParse(def).success).toBe(true);
    expect(countCustomerVisibleSteps(def)).toBe(3);
  });

  it("rejects raw HTML, images, and non-https links in welcome slides", () => {
    expect(inspectSlideBodySafety("Hello <script>alert(1)</script>").map((i) => i.code)).toContain(
      "SLIDE_RAW_HTML_FORBIDDEN",
    );
    expect(inspectSlideBodySafety("![Diagram](https://portal.example.test/a.png)").map((i) => i.code)).toContain(
      "SLIDE_EMBEDDED_RESOURCE_FORBIDDEN",
    );
    expect(inspectSlideBodySafety("[Unsafe](http://portal.example.test)").map((i) => i.code)).toContain(
      "SLIDE_NON_HTTPS_LINK",
    );
    expect(inspectSlideBodySafety("[Script](javascript:alert(1))").map((i) => i.code)).toContain(
      "SLIDE_NON_HTTPS_LINK",
    );
  });

  it("enforces MFA placement, duplicate MFA, and non-visible-only step rules", () => {
    const policyBeforeMfa: OnboardingDraftDefinition = {
      welcomeTitle: "Welcome",
      audience: "all_customers",
      steps: [
        {
          key: "early_policy",
          type: "policy",
          policyPublicId: SYNTHETIC_POLICY_A,
          signatureMode: "checkbox",
          onDecline: "stay",
        },
        {
          key: "mfa_one",
          type: "mfa",
          intro: "",
        },
        {
          key: "mfa_two",
          type: "mfa",
          intro: "",
        },
      ],
    };

    const issues = validateOnboardingDraft(policyBeforeMfa);
    expect(issues.map((i) => i.code)).toContain("STEP_BEFORE_MFA_FORBIDDEN");
    expect(issues.map((i) => i.code)).toContain("DUPLICATE_MFA_STEP");
    expect(onboardingDefinitionSchema.safeParse(policyBeforeMfa).success).toBe(false);

    const automationOnly: OnboardingDraftDefinition = {
      welcomeTitle: "Welcome",
      audience: "new_customers",
      steps: [
        {
          key: "only_auto",
          type: "automation",
          actions: [
            {
              stepKey: "act_1",
              actionKey: "notification.send_in_app",
              config: { recipient: "actor", title: "Hi", body: "Hello" },
            },
          ],
        },
      ],
    };
    expect(validateOnboardingDraft(automationOnly).map((i) => i.code)).toContain("NO_VISIBLE_STEPS");
    expect(validateOnboardingDraft(BLANK_ONBOARDING_DRAFT).map((i) => i.code)).toContain(
      "NO_VISIBLE_STEPS",
    );
  });

  it("enforces step count caps, duplicate keys, and emits duplicate-policy warnings without blocking", () => {
    const tooManySteps: OnboardingDraftStep[] = Array.from(
      { length: ONBOARDING_MAX_STEPS + 1 },
      (_, idx) => ({
        key: `slide_${idx + 1}`,
        type: "info",
        title: `Slide ${idx + 1}`,
        body: "Plain safe copy.",
        highlights: [],
        buttonLabel: "Next",
      }),
    );
    expect(
      validateOnboardingDraft({
        welcomeTitle: "Welcome",
        audience: "new_customers",
        steps: tooManySteps,
      }).map((i) => i.code),
    ).toContain("TOO_MANY_STEPS");

    const tooManyAuto: OnboardingDraftStep[] = [
      {
        key: "opening_slide",
        type: "info",
        title: "Welcome",
        body: "Safe copy.",
        highlights: [],
        buttonLabel: "Next",
      },
      ...Array.from({ length: ONBOARDING_MAX_AUTOMATION_STEPS + 1 }, (_, idx) => ({
        key: `auto_${idx + 1}`,
        type: "automation" as const,
        actions: [
          {
            stepKey: "step_a",
            actionKey: "notification.send_in_app" as const,
            config: { recipient: "actor", title: "Note", body: "Done" },
          },
        ],
      })),
    ];
    expect(
      validateOnboardingDraft({
        welcomeTitle: "Welcome",
        audience: "new_customers",
        steps: tooManyAuto,
      }).map((i) => i.code),
    ).toContain("TOO_MANY_AUTOMATION_STEPS");

    const duplicatePolicyIssues = validateOnboardingDraft({
      welcomeTitle: "Welcome",
      audience: "all_customers",
      steps: [
        {
          key: "pol_one",
          type: "policy",
          policyPublicId: SYNTHETIC_POLICY_B,
          signatureMode: "checkbox",
          onDecline: "stay",
        },
        {
          key: "pol_two",
          type: "policy",
          policyPublicId: SYNTHETIC_POLICY_B,
          signatureMode: "typed_name",
          onDecline: "end_session",
        },
      ],
    });
    expect(duplicatePolicyIssues).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: "DUPLICATE_POLICY_STEP",
        path: "steps.1.policyPublicId",
      }),
    ]);
  });

  it("prunes canvas layout coordinates for deleted steps while keeping active step keys", () => {
    const pruned = pruneOnboardingLayout(
      {
        nodes: [
          { key: "keep_me", x: 120, y: 240 },
          { key: "removed_step", x: 300, y: 400 },
        ],
      },
      {
        steps: [{ key: "keep_me" }],
      },
    );

    expect(pruned).toEqual({
      nodes: [{ key: "keep_me", x: 120, y: 240 }],
    });
  });
});
