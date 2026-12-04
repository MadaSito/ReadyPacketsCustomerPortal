/**
 * Increment 12 — Onboarding module unit + real-MySQL integration tests
 * (`server/modules/onboarding/onboarding.test.ts`).
 *
 * Uses synthetic data only (`Zeus Greene`, `@example.test`). Never logs or prints secrets,
 * policy body text, or signer names.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  OnboardingAdminGetResult,
  OnboardingDraftDefinition,
  OnboardingDraftStep,
  OnboardingPreviewResult,
  OnboardingRunnerDeclineResult,
  OnboardingRunnerState,
} from "../../../shared/onboardingWizard.js";
import {
  bootstrapAdmin,
  createSystem,
  linkToken,
  nextTotpStep,
  stepUp,
  STRONG_PASSWORD,
  totpCode,
  type Browser,
  type ReadyAdmin,
  type System,
  type TrpcResult,
} from "../../../tests/integration/harness.js";
import { auditEvents } from "../audit/schema.js";
import { getStaticAutomationRegistrations } from "../automations/contracts.js";
import { automationRuns } from "../automations/schema.js";
import { policyAcceptances, policyDeclines, policyDocuments } from "../compliance/schema.js";
import { users } from "../identity/schema.js";
import { operationalAlerts } from "../opsAlerts/schema.js";
import { onboardingProgress, onboardingWizard, onboardingWizardVersions } from "./schema.js";

const BUILDER = "onboarding.admin";
const RUNNER = "onboarding.runner";
const POLICY_ADMIN = "compliance.policies.admin";
const CUSTOMER_NAME = "Zeus Greene";

let sys: System;
let admin: ReadyAdmin;

function ok<T>(res: TrpcResult<T>): T {
  expect(res.status).toBe(200);
  expect(res.error?.safe.reasonCode).toBeUndefined();
  return res.data;
}

function expectReason(res: TrpcResult, domainCode: string, reasonCode: string): void {
  expect({
    domainCode: res.error?.safe.domainCode,
    reasonCode: res.error?.safe.reasonCode,
  }).toEqual({ domainCode, reasonCode });
}

interface MeView {
  user: { publicId: string; customerRef: string | null };
  state: "full" | "remediation";
  nextStep: string | null;
  pendingSteps: string[];
  welcomeHostsMfa?: boolean;
}

const getMe = (browser: Browser): Promise<MeView> =>
  browser.query<MeView>("identity.me").then(ok);

const elevateAdmin = async (): Promise<void> => {
  ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
};

async function registerVerifiedCustomer(label: string) {
  const email = `onb.${label}@example.test`;
  const browser = sys.browser();
  ok(
    await browser.mutate("identity.register", {
      email,
      name: CUSTOMER_NAME,
      password: STRONG_PASSWORD,
    }),
  );
  const [msg] = await sys.inbox(email);
  if (!msg) throw new Error("Missing synthetic verification email");
  ok(await browser.mutate("identity.verifyEmail", { token: linkToken(msg.text) }));
  ok(await browser.mutate("identity.signIn", { email, password: STRONG_PASSWORD }));
  const meView = await getMe(browser);
  const [row] = await sys.t.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.publicId, meView.user.publicId));
  if (!row) throw new Error("Missing synthetic customer user row");
  return { browser, email, id: row.id, publicId: meView.user.publicId };
}

async function enrollCustomerMfa(browser: Browser): Promise<string> {
  const { secret } = ok(
    await browser.mutate<{ secret: string }>("assurance.beginTotpEnrollment"),
  );
  const { recoverySetId } = ok(
    await browser.mutate<{ recoverySetId: string }>("assurance.confirmTotpEnrollment", {
      code: totpCode(secret, sys.clock),
    }),
  );
  ok(await browser.mutate("assurance.acknowledgeRecoveryCodes", { recoverySetId }));
  return secret;
}

async function openSecondCustomerSession(email: string, secret: string): Promise<Browser> {
  const browser = sys.browser();
  ok(await browser.mutate("identity.signIn", { email, password: STRONG_PASSWORD }));
  nextTotpStep(sys.clock);
  ok(
    await browser.mutate("assurance.challenge", {
      method: "totp",
      code: totpCode(secret, sys.clock),
    }),
  );
  return browser;
}

async function createPublishedStandardPolicy(
  label: string,
  opts?: { requiresTypedSignature?: boolean },
): Promise<string> {
  await elevateAdmin();
  const created = ok(
    await admin.browser.mutate<{ documentPublicId: string; draftVersionPublicId: string }>(
      `${POLICY_ADMIN}.createDocument`,
      {
        slug: `onb-std-${label}`,
        title: `Synthetic Standard Policy ${label}`,
        audience: "customer",
        requiresAcceptance: false,
        requiresTypedSignature: opts?.requiresTypedSignature ?? false,
        versionLabel: "v1.0",
        contentFormat: "plain_text",
        bodyText: `Synthetic acknowledgement copy for ${label}.`,
      },
    ),
  );
  ok(
    await admin.browser.mutate(`${POLICY_ADMIN}.publishVersion`, {
      versionPublicId: created.draftVersionPublicId,
    }),
  );
  return created.documentPublicId;
}

async function createPublishedCustomAcceptance(
  label: string,
  requiresTypedSignature: boolean,
): Promise<string> {
  await elevateAdmin();
  const created = ok(
    await admin.browser.mutate<{ documentPublicId: string }>(
      `${POLICY_ADMIN}.createCustomAcceptance`,
      {
        title: `Synthetic Custom Acceptance ${label}`,
        requiresTypedSignature,
        contentFormat: "safe_markdown",
        bodyText: `Please confirm synthetic custom acceptance **${label}**.`,
      },
    ),
  );
  return created.documentPublicId;
}

async function saveAndPublishWizard(
  definition: OnboardingDraftDefinition,
  opts?: { enable?: boolean; requireRepeat?: boolean; summary?: string },
) {
  const current = ok(await admin.browser.query<OnboardingAdminGetResult>(`${BUILDER}.get`));
  const saved = ok(
    await admin.browser.mutate<{ rowVersion: number; publishable: boolean }>(
      `${BUILDER}.saveDraft`,
      {
        expectedVersion: current.draft.rowVersion,
        definition,
      },
    ),
  );
  expect(saved.publishable).toBe(true);

  await elevateAdmin();
  const pub = ok(
    await admin.browser.mutate<{
      versionPublicId: string;
      versionNumber: number;
      headRowVersion: number;
      draftRowVersion: number;
      definitionSha256: string;
    }>(`${BUILDER}.publish`, {
      expectedDraftVersion: saved.rowVersion,
      changeSummary: opts?.summary ?? "Synthetic test publish",
      requireRepeat: opts?.requireRepeat ?? false,
    }),
  );

  if (opts?.enable !== undefined) {
    ok(
      await admin.browser.mutate(`${BUILDER}.setEnabled`, {
        enabled: opts.enable,
        expectedHeadVersion: pub.headRowVersion,
      }),
    );
  }
  return pub;
}

describe("server/modules/onboarding (container, admin, runner, triggers, trash)", () => {
  beforeAll(async () => {
    sys = await createSystem();
    admin = await bootstrapAdmin(sys, "onb.admin@example.test");
  }, 120_000);

  afterAll(async () => {
    await sys?.close();
  });

  it("mounts services.onboarding with port, health, and all 4 curated automation triggers on createContainer", async () => {
    const mod = sys.container.services.onboarding;
    expect(mod).toBeDefined();
    expect(typeof mod.port.requiresOnboarding).toBe("function");
    expect(typeof mod.port.hasPreMfaIntro).toBe("function");
    expect(typeof mod.lockHeadForShare).toBe("function");
    expect(typeof mod.getPolicyWizardUsage).toBe("function");

    const health = await mod.health?.();
    expect(health).toEqual([
      expect.objectContaining({ component: "onboarding.db", state: "ok" }),
    ]);

    const triggers = [...getStaticAutomationRegistrations().triggers.values()].filter(
      (t) => t.entry !== undefined && "owner" in t.entry && t.entry.owner === "onboarding",
    );
    expect(triggers.map((t) => t.key).sort()).toEqual([
      "onboarding.completed",
      "onboarding.declined",
      "onboarding.started",
      "onboarding.step_completed",
    ]);
    for (const trig of triggers) {
      const recipientNameField = trig.entry?.fields?.find((f) => f.key === "recipient_name");
      expect(recipientNameField?.personal).toBe(true);
    }
  });

  it("enforces admin draft CAS, step-up on publish/setEnabled, inert preview, and version history", async () => {
    const initial = ok(await admin.browser.query<OnboardingAdminGetResult>(`${BUILDER}.get`));
    expect(initial.head.enabled).toBe(false);
    expect(initial.head.currentVersion).toBeNull();
    expect(initial.draft.publishable).toBe(false);

    // Enabling before any version is published fails with ONBOARDING_NOT_PUBLISHED after step-up
    await elevateAdmin();
    expectReason(
      await admin.browser.mutate(`${BUILDER}.setEnabled`, {
        enabled: true,
        expectedHeadVersion: initial.head.rowVersion,
      }),
      "CONFLICT",
      "ONBOARDING_NOT_PUBLISHED",
    );

    // Invalid draft publish fails with ONBOARDING_DRAFT_INVALID
    expectReason(
      await admin.browser.mutate(`${BUILDER}.publish`, {
        expectedDraftVersion: initial.draft.rowVersion,
        changeSummary: "Cannot publish empty",
        requireRepeat: false,
      }),
      "VALIDATION",
      "ONBOARDING_DRAFT_INVALID",
    );

    // Stale draft version fails with ONBOARDING_DRAFT_CONFLICT
    expectReason(
      await admin.browser.mutate(`${BUILDER}.saveDraft`, {
        expectedVersion: initial.draft.rowVersion + 99,
        definition: initial.draft.definition,
      }),
      "CONFLICT",
      "ONBOARDING_DRAFT_CONFLICT",
    );

    // Expire step-up window (15m+) and verify publish requires fresh step-up
    sys.clock.advance(16 * 60 * 1000);
    const validSlideOnly: OnboardingDraftDefinition = {
      welcomeTitle: "Welcome to ReadyPackets",
      audience: "new_customers",
      steps: [
        {
          key: "welcome_info",
          type: "info",
          title: "Getting started",
          body: "Review your portal workspace.",
          highlights: ["Fast setup"],
          buttonLabel: "Continue",
        },
      ],
    };
    const saved = ok(
      await admin.browser.mutate<{ rowVersion: number }>(`${BUILDER}.saveDraft`, {
        expectedVersion: initial.draft.rowVersion,
        definition: validSlideOnly,
      }),
    );

    expectReason(
      await admin.browser.mutate(`${BUILDER}.publish`, {
        expectedDraftVersion: saved.rowVersion,
        changeSummary: "No step-up",
        requireRepeat: false,
      }),
      "STEP_UP_REQUIRED",
      "STEP_UP_REQUIRED",
    );

    // Preview is completely inert (zero progress, acceptances, runs, or onboarding customer events)
    const beforeRuns = await sys.t.db.select().from(automationRuns);
    const previewRes = ok(
      await admin.browser.mutate<OnboardingPreviewResult>(`${BUILDER}.preview`, {
        definition: {
          ...validSlideOnly,
          steps: [
            ...validSlideOnly.steps,
            {
              key: "preview_auto",
              type: "automation",
              actions: [
                {
                  stepKey: "notify_1",
                  actionKey: "notification.send_in_app",
                  config: { recipientKey: "actor", title: "Preview", body: "Dry run" },
                },
              ],
            },
          ],
        },
      }),
    );
    expect(previewRes.publishable).toBe(true);
    expect(previewRes.screens).toHaveLength(1);
    expect(previewRes.automations).toHaveLength(1);
    const afterRuns = await sys.t.db.select().from(automationRuns);
    expect(afterRuns).toHaveLength(beforeRuns.length);
  });

  it("serves pre-MFA slides with zero writes during MFA setup, then runs slides, back navigation, typed signature, and embedded actions", async () => {
    const existingCustomer = await registerVerifiedCustomer("existing-before-enable");
    await sys.t.db
      .update(users)
      .set({ createdAt: new Date(sys.clock.now().getTime() - 86_400_000) })
      .where(eq(users.id, existingCustomer.id));
    const existingSecret = await enrollCustomerMfa(existingCustomer.browser);
    expect((await getMe(existingCustomer.browser)).nextStep).toBeNull();

    const stdPol = await createPublishedStandardPolicy("core-terms");
    const customPol = await createPublishedCustomAcceptance("service-pledge", true);

    const steps: OnboardingDraftStep[] = [
      {
        key: "pre_intro",
        type: "info",
        title: "Welcome aboard",
        body: "Read our [guide](https://my.readypackets.test/help) before MFA.",
        highlights: ["Two-step verification"],
        buttonLabel: "Continue",
      },
      {
        key: "mfa_step",
        type: "mfa",
        intro: "Protect your account with an authenticator app.",
      },
      {
        key: "post_intro",
        type: "info",
        title: "How packets work",
        body: "Your workspace keeps everything organised.",
        highlights: [],
        buttonLabel: "Next",
      },
      {
        key: "accept_std",
        type: "policy",
        policyPublicId: stdPol,
        signatureMode: "checkbox",
        onDecline: "end_session",
      },
      {
        key: "accept_custom",
        type: "custom_acceptance",
        policyPublicId: customPol,
        signatureMode: "typed_name",
        onDecline: "stay",
      },
      {
        key: "finish_actions",
        type: "automation",
        actions: [
          {
            stepKey: "welcome_note",
            actionKey: "notification.send_in_app",
            config: {
              recipientKey: "actor",
              title: "Setup complete",
              body: "Welcome wizard v{{wizard_version}} finished.",
            },
          },
        ],
      },
    ];

    await elevateAdmin();
    ok(await admin.browser.mutate("automations.settings.update", { enabled: true }));

    const pub = await saveAndPublishWizard(
      {
        welcomeTitle: "Welcome to ReadyPackets",
        audience: "new_customers",
        steps,
      },
      { enable: true, summary: "Initial full welcome flow" },
    );

    // Existing customer created BEFORE firstEnabledAt is unaffected under `new_customers`
    const existingBrowser2 = await openSecondCustomerSession(
      existingCustomer.email,
      existingSecret,
    );
    expect((await getMe(existingBrowser2)).nextStep).toBeNull();

    // Policy usage reports active published reference
    const usage = await sys.container.services.onboarding.getPolicyWizardUsage(stdPol);
    expect(usage.usedByEnabledPublished).toBe(true);
    expect(usage.publishedVersionNumber).toBe(pub.versionNumber);

    // New customer enters pre-MFA phase: zero rows written to onboarding_progress!
    sys.clock.advance(1000);
    const fresh = await registerVerifiedCustomer("fresh-journey");
    const meDuringMfa = await getMe(fresh.browser);
    expect(meDuringMfa.nextStep).toBe("enroll_mfa");
    expect(meDuringMfa.welcomeHostsMfa).toBe(true);

    const preMfaState = ok(await fresh.browser.query<OnboardingRunnerState>(`${RUNNER}.state`));
    expect(preMfaState.phase).toBe("pre_mfa");
    if (preMfaState.phase !== "pre_mfa") throw new Error("Expected pre_mfa");
    expect(preMfaState.preMfaSlides).toHaveLength(1);
    expect(preMfaState.totalSteps).toBe(5);

    // Runner mutations are blocked during enroll_mfa, and zero progress rows exist
    expectReason(
      await fresh.browser.mutate(`${RUNNER}.enter`, {}),
      "FORBIDDEN",
      "TRANSITION_STEP_NOT_AVAILABLE",
    );
    const preRows = await sys.t.db
      .select()
      .from(onboardingProgress)
      .where(eq(onboardingProgress.userId, fresh.id));
    expect(preRows).toHaveLength(0);

    // Complete MFA enrollment -> nextStep becomes complete_onboarding
    await enrollCustomerMfa(fresh.browser);
    expect((await getMe(fresh.browser)).nextStep).toBe("complete_onboarding");

    const needsEnter = ok(await fresh.browser.query<OnboardingRunnerState>(`${RUNNER}.state`));
    expect(needsEnter.phase).toBe("needs_enter");

    // Enter creates progress at post_intro (passing over pre_intro and mfa_step)
    const entered = ok(await fresh.browser.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}));
    expect(entered.phase).toBe("active");
    if (entered.phase !== "active" || entered.currentScreen?.type !== "info") {
      throw new Error("Expected post_intro info screen");
    }
    expect(entered.currentScreen.stepKey).toBe("post_intro");
    expect(entered.currentScreen.canGoBack).toBe(false);

    // Back onto MFA step is rejected
    expectReason(
      await fresh.browser.mutate(`${RUNNER}.goBack`, {
        wizardVersionPublicId: entered.wizardVersionPublicId,
        stepKey: "post_intro",
        expectedRowVersion: entered.rowVersion,
      }),
      "VALIDATION",
      "ONBOARDING_BACK_NOT_ALLOWED",
    );

    // Advance from post_intro -> accept_std
    const atStd = ok(
      await fresh.browser.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
        wizardVersionPublicId: entered.wizardVersionPublicId,
        stepKey: "post_intro",
        expectedRowVersion: entered.rowVersion,
      }),
    );
    if (atStd.phase !== "active" || atStd.currentScreen?.type !== "policy") {
      throw new Error("Expected accept_std policy screen");
    }

    // Stale rowVersion CAS fails with ONBOARDING_STEP_CHANGED
    expectReason(
      await fresh.browser.mutate(`${RUNNER}.advance`, {
        wizardVersionPublicId: entered.wizardVersionPublicId,
        stepKey: "post_intro",
        expectedRowVersion: entered.rowVersion,
      }),
      "CONFLICT",
      "ONBOARDING_STEP_CHANGED",
    );

    // goBack IS allowed from accept_std back onto post_intro (post-MFA info slide)
    const backToInfo = ok(
      await fresh.browser.mutate<OnboardingRunnerState>(`${RUNNER}.goBack`, {
        wizardVersionPublicId: atStd.wizardVersionPublicId,
        stepKey: "accept_std",
        expectedRowVersion: atStd.rowVersion,
      }),
    );
    if (backToInfo.phase !== "active" || backToInfo.currentScreen?.type !== "info") {
      throw new Error("Expected back onto post_intro");
    }
    expect(backToInfo.currentScreen.stepKey).toBe("post_intro");

    // Advance post_intro again (must not emit duplicate onboarding.step_completed) -> accept_std -> accept_custom
    const atStdAgain = ok(
      await fresh.browser.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
        wizardVersionPublicId: backToInfo.wizardVersionPublicId,
        stepKey: "post_intro",
        expectedRowVersion: backToInfo.rowVersion,
      }),
    );
    if (atStdAgain.phase !== "active" || atStdAgain.currentScreen?.type !== "policy") {
      throw new Error("Expected accept_std");
    }

    const atCustom = ok(
      await fresh.browser.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
        wizardVersionPublicId: atStdAgain.wizardVersionPublicId,
        stepKey: "accept_std",
        expectedRowVersion: atStdAgain.rowVersion,
        policyVersionPublicId: atStdAgain.currentScreen.policyVersionPublicId,
        contentHash: atStdAgain.currentScreen.contentHash,
      }),
    );
    if (atCustom.phase !== "active" || atCustom.currentScreen?.type !== "custom_acceptance") {
      throw new Error("Expected accept_custom screen");
    }
    expect(atCustom.currentScreen.signatureMode).toBe("typed_name");

    // Wrong typed signature rolls back and records durable policy.signature_mismatch
    expectReason(
      await fresh.browser.mutate(`${RUNNER}.advance`, {
        wizardVersionPublicId: atCustom.wizardVersionPublicId,
        stepKey: "accept_custom",
        expectedRowVersion: atCustom.rowVersion,
        policyVersionPublicId: atCustom.currentScreen.policyVersionPublicId,
        contentHash: atCustom.currentScreen.contentHash,
        signerName: "Wrong Person",
      }),
      "VALIDATION",
      "SIGNER_NAME_MISMATCH",
    );
    const mismatchEvents = await sys.audit({ eventName: "compliance.signature_name.mismatch" });
    expect(mismatchEvents.some((e) => e.actorUserId === fresh.id)).toBe(true);

    // Matching typed signature completes wizard AND queues trailing embedded action in same tx
    const completed = ok(
      await fresh.browser.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
        wizardVersionPublicId: atCustom.wizardVersionPublicId,
        stepKey: "accept_custom",
        expectedRowVersion: atCustom.rowVersion,
        policyVersionPublicId: atCustom.currentScreen.policyVersionPublicId,
        contentHash: atCustom.currentScreen.contentHash,
        signerName: `  ${CUSTOMER_NAME.toUpperCase()}  `,
      }),
    );
    if (completed.phase !== "active") throw new Error("Expected active completed state");
    expect(completed.status).toBe("completed");
    expect((await getMe(fresh.browser)).nextStep).toBeNull();

    await sys.drainJobs();

    // Replay after completion fails closed and queues zero extra runs
    const replayRes = await fresh.browser.mutate(`${RUNNER}.advance`, {
      wizardVersionPublicId: atCustom.wizardVersionPublicId,
      stepKey: "accept_custom",
      expectedRowVersion: atCustom.rowVersion,
      policyVersionPublicId: atCustom.currentScreen.policyVersionPublicId,
      contentHash: atCustom.currentScreen.contentHash,
      signerName: CUSTOMER_NAME,
    });
    expect(replayRes.status).not.toBe(200);

    const userRuns = await sys.t.db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.subjectUserId, fresh.id));
    expect(userRuns).toHaveLength(1);
    expect(userRuns[0]?.state).toBe("completed");

    const userAcceptances = await sys.t.db
      .select()
      .from(policyAcceptances)
      .where(eq(policyAcceptances.userId, fresh.id));
    expect(userAcceptances).toHaveLength(2);
    expect(userAcceptances.every((a) => a.context === "onboarding")).toBe(true);
  });

  it("handles decline dedup, stay vs single-session revocation, mid-run policy/wizard version changes, blocked-unavailable alerts, and trash purge", async () => {
    const polStay = await createPublishedStandardPolicy("decline-stay");
    const polExit = await createPublishedStandardPolicy("decline-exit");

    await saveAndPublishWizard(
      {
        welcomeTitle: "Welcome to ReadyPackets",
        audience: "all_customers",
        steps: [
          {
            key: "stay_pol",
            type: "policy",
            policyPublicId: polStay,
            signatureMode: "checkbox",
            onDecline: "stay",
          },
          {
            key: "exit_pol",
            type: "policy",
            policyPublicId: polExit,
            signatureMode: "checkbox",
            onDecline: "end_session",
          },
        ],
      },
      { enable: true, requireRepeat: true, summary: "Decline and mid-run tests" },
    );

    const cust = await registerVerifiedCustomer("decline-and-midrun");
    const secret = await enrollCustomerMfa(cust.browser);
    const secondSession = await openSecondCustomerSession(cust.email, secret);

    // Enter wizard -> lands on stay_pol
    const s1 = ok(await cust.browser.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}));
    if (s1.phase !== "active" || s1.currentScreen?.type !== "policy") {
      throw new Error("Expected stay_pol");
    }

    // 1. Decline on `stay` -> records 1 policy_declines row, emits onboarding.declined once, keeps session alive
    const stayDecline1 = ok(
      await cust.browser.mutate<OnboardingRunnerDeclineResult>(`${RUNNER}.decline`, {
        wizardVersionPublicId: s1.wizardVersionPublicId,
        stepKey: "stay_pol",
        expectedRowVersion: s1.rowVersion,
        policyVersionPublicId: s1.currentScreen.policyVersionPublicId,
        contentHash: s1.currentScreen.contentHash,
      }),
    );
    expect(stayDecline1.outcome).toBe("stay");
    if (stayDecline1.outcome !== "stay" || stayDecline1.state.phase !== "active") {
      throw new Error("Expected stay active state");
    }
    if (stayDecline1.state.currentScreen?.type !== "policy") {
      throw new Error("Expected policy screen after stay");
    }
    expect(stayDecline1.state.currentScreen.declinedStay).toBe(true);

    // Repeat decline on `stay` deduplicates policy_declines and does NOT emit a second onboarding.declined
    const stayDecline2 = ok(
      await cust.browser.mutate<OnboardingRunnerDeclineResult>(`${RUNNER}.decline`, {
        wizardVersionPublicId: stayDecline1.state.wizardVersionPublicId,
        stepKey: "stay_pol",
        expectedRowVersion: stayDecline1.state.rowVersion,
        policyVersionPublicId: stayDecline1.state.currentScreen.policyVersionPublicId,
        contentHash: stayDecline1.state.currentScreen.contentHash,
      }),
    );
    expect(stayDecline2.outcome).toBe("stay");

    const declinesAfterStay = await sys.t.db
      .select()
      .from(policyDeclines)
      .where(eq(policyDeclines.userId, cust.id));
    expect(declinesAfterStay).toHaveLength(1);
    const declinedAuditsAfterStay = (await sys.audit({ eventName: "onboarding.declined" })).filter(
      (e) => e.actorUserId === cust.id,
    );
    expect(declinesAfterStay).toHaveLength(1);
    expect(declinedAuditsAfterStay).toHaveLength(1);

    // Accept stay_pol -> advances to exit_pol
    const currentAfterStay = ok(await cust.browser.query<OnboardingRunnerState>(`${RUNNER}.state`));
    if (
      currentAfterStay.phase !== "active" ||
      currentAfterStay.currentScreen?.type !== "policy"
    ) {
      throw new Error("Expected stay_pol active");
    }
    const atExit = ok(
      await cust.browser.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
        wizardVersionPublicId: currentAfterStay.wizardVersionPublicId,
        stepKey: "stay_pol",
        expectedRowVersion: currentAfterStay.rowVersion,
        policyVersionPublicId: currentAfterStay.currentScreen.policyVersionPublicId,
        contentHash: currentAfterStay.currentScreen.contentHash,
      }),
    );
    if (atExit.phase !== "active" || atExit.currentScreen?.type !== "policy") {
      throw new Error("Expected exit_pol");
    }

    // 2. Decline on `end_session` -> revokes ONLY cust.browser; secondSession stays authenticated!
    const endedRes = ok(
      await cust.browser.mutate<OnboardingRunnerDeclineResult>(`${RUNNER}.decline`, {
        wizardVersionPublicId: atExit.wizardVersionPublicId,
        stepKey: "exit_pol",
        expectedRowVersion: atExit.rowVersion,
        policyVersionPublicId: atExit.currentScreen.policyVersionPublicId,
        contentHash: atExit.currentScreen.contentHash,
      }),
    );
    expect(endedRes).toEqual({
      outcome: "session_ended",
      signedOutReason: "onboarding_declined",
    });
    expect((await cust.browser.query("identity.me")).status).toBe(401);
    expect((await getMe(secondSession)).nextStep).toBe("complete_onboarding");

    // 3. Policy version change mid-run -> stale contentHash/versionPublicId rejected with POLICY_VERSION_CHANGED
    const resumed = ok(await secondSession.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}));
    if (resumed.phase !== "active" || resumed.currentScreen?.type !== "policy") {
      throw new Error("Expected resumed exit_pol");
    }
    await elevateAdmin();
    const v2Draft = ok(
      await admin.browser.mutate<{ versionPublicId: string }>(`${POLICY_ADMIN}.createDraftVersion`, {
        documentPublicId: polExit,
        versionLabel: "v2.0",
        contentFormat: "plain_text",
        bodyText: "Updated exit policy v2 text.",
      }),
    );
    ok(
      await admin.browser.mutate(`${POLICY_ADMIN}.publishVersion`, {
        versionPublicId: v2Draft.versionPublicId,
      }),
    );

    expectReason(
      await secondSession.mutate(`${RUNNER}.advance`, {
        wizardVersionPublicId: resumed.wizardVersionPublicId,
        stepKey: "exit_pol",
        expectedRowVersion: resumed.rowVersion,
        policyVersionPublicId: resumed.currentScreen.policyVersionPublicId,
        contentHash: resumed.currentScreen.contentHash,
      }),
      "CONFLICT",
      "POLICY_VERSION_CHANGED",
    );

    // 4. Wizard head version change mid-run -> ONBOARDING_VERSION_CHANGED; enter reconciles and preserves met stay_pol!
    await saveAndPublishWizard(
      {
        welcomeTitle: "Welcome Updated",
        audience: "all_customers",
        steps: [
          {
            key: "stay_pol",
            type: "policy",
            policyPublicId: polStay,
            signatureMode: "checkbox",
            onDecline: "stay",
          },
          {
            key: "exit_pol",
            type: "policy",
            policyPublicId: polExit,
            signatureMode: "checkbox",
            onDecline: "stay",
          },
        ],
      },
      { summary: "Mid-run wizard update" },
    );

    expectReason(
      await secondSession.mutate(`${RUNNER}.advance`, {
        wizardVersionPublicId: resumed.wizardVersionPublicId,
        stepKey: "exit_pol",
        expectedRowVersion: resumed.rowVersion,
        policyVersionPublicId: resumed.currentScreen.policyVersionPublicId,
        contentHash: resumed.currentScreen.contentHash,
      }),
      "CONFLICT",
      "ONBOARDING_VERSION_CHANGED",
    );

    const reconciled = ok(await secondSession.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}));
    if (reconciled.phase !== "active" || reconciled.currentScreen?.type !== "policy") {
      throw new Error("Expected reconciled onto exit_pol directly");
    }
    expect(reconciled.currentScreen.stepKey).toBe("exit_pol");

    // 5. Corrupting policy availability mid-run fails closed onto status: "blocked" + 1 deduplicated opsAlert
    await sys.t.db
      .update(policyDocuments)
      .set({ active: false })
      .where(eq(policyDocuments.publicId, polExit));

    const blocked1 = ok(
      await secondSession.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
        wizardVersionPublicId: reconciled.wizardVersionPublicId,
        stepKey: "exit_pol",
        expectedRowVersion: reconciled.rowVersion,
        policyVersionPublicId: reconciled.currentScreen.policyVersionPublicId,
        contentHash: reconciled.currentScreen.contentHash,
      }),
    );
    if (blocked1.phase !== "active") throw new Error("Expected active blocked state");
    expect(blocked1.status).toBe("blocked");
    expect(blocked1.blockedCode).toBe("ONBOARDING_POLICY_UNAVAILABLE");

    // Second enter also blocks without creating a duplicate alert
    const blocked2 = ok(await secondSession.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}));
    if (blocked2.phase !== "active") throw new Error("Expected active blocked state");
    expect(blocked2.status).toBe("blocked");

    const openAlerts = await sys.t.db
      .select()
      .from(operationalAlerts)
      .where(
        and(
          eq(operationalAlerts.source, "onboarding"),
          eq(operationalAlerts.code, "ONBOARDING_POLICY_UNAVAILABLE"),
        ),
      );
    expect(openAlerts).toHaveLength(1);

    // Turning off then attempting to re-enable with retired policy fails with ONBOARDING_PUBLISHED_VERSION_BROKEN
    await elevateAdmin();
    const headBeforeOff = ok(await admin.browser.query<OnboardingAdminGetResult>(`${BUILDER}.get`));
    const offRes = ok(
      await admin.browser.mutate<{ rowVersion: number }>(`${BUILDER}.setEnabled`, {
        enabled: false,
        expectedHeadVersion: headBeforeOff.head.rowVersion,
      }),
    );
    expectReason(
      await admin.browser.mutate(`${BUILDER}.setEnabled`, {
        enabled: true,
        expectedHeadVersion: offRes.rowVersion,
      }),
      "CONFLICT",
      "ONBOARDING_PUBLISHED_VERSION_BROKEN",
    );

    // 6. Trash participant summarizes and purges onboarding_progress with assertCurrentInTx fence, retaining versions & acceptances
    const versionsBeforePurge = await sys.t.db.select().from(onboardingWizardVersions);
    const acceptancesBeforePurge = await sys.t.db
      .select()
      .from(policyAcceptances)
      .where(eq(policyAcceptances.userId, cust.id));
    expect(acceptancesBeforePurge.length).toBeGreaterThanOrEqual(1);

    const participant = sys.container.services.trash
      .participants()
      .find((p) => p.module === "onboarding");
    if (!participant?.summarize || !participant.purge) {
      throw new Error("Expected registered onboarding trash participant");
    }

    const summary = await participant.summarize({
      kind: "customer",
      id: cust.id,
      publicId: cust.publicId,
      batchId: "01J000000000000000000BATCH",
    });
    expect(summary.onboardingProgress).toBeGreaterThanOrEqual(1);

    let fenceCalled = false;
    const purgeRes = await participant.purge(
      {
        kind: "customer",
        id: cust.id,
        publicId: cust.publicId,
        batchId: "01J000000000000000000BATCH",
      },
      {
        runId: "01J000000000000000000PURGE",
        assertCurrentInTx: async () => {
          fenceCalled = true;
        },
      },
    );
    expect(fenceCalled).toBe(true);
    expect(purgeRes.deleted.onboardingProgress).toBeGreaterThanOrEqual(1);

    const remainingProgress = await sys.t.db
      .select()
      .from(onboardingProgress)
      .where(eq(onboardingProgress.userId, cust.id));
    expect(remainingProgress).toHaveLength(0);

    const versionsAfterPurge = await sys.t.db.select().from(onboardingWizardVersions);
    expect(versionsAfterPurge).toHaveLength(versionsBeforePurge.length);
  });

  it("D2 pre-MFA slides: shows pre-MFA slides post-sign-in for pre-existing MFA, passes them over for same-session MFA enrollment, and resumes without re-showing completed slides", async () => {
    const policy1 = await createPublishedStandardPolicy("d2-premfa-1");
    const policy2 = await createPublishedStandardPolicy("d2-premfa-2");

    // Customer A already enrolled MFA BEFORE the wizard was published/enabled
    const existingCustomer = await registerVerifiedCustomer("d2-preexisting-mfa");
    const existingSecret = await enrollCustomerMfa(existingCustomer.browser);

    // Publish 5-visible-step wizard: slide_1 (1) -> mfa_setup (2) -> pol_1 (3) -> slide_post (4) -> auto -> pol_2 (5)
    await saveAndPublishWizard(
      {
        welcomeTitle: "D2 Pre-MFA Slide Rules",
        audience: "all_customers",
        steps: [
          {
            key: "slide_1",
            type: "info",
            title: "Welcome Slide One",
            body: "Visit [ReadyPackets](https://readypackets.example/help) after sign-in.",
            highlights: ["Helpful highlight"],
            buttonLabel: "Next",
          },
          {
            key: "mfa_setup",
            type: "mfa",
            intro: "Protect your account with two-step verification.",
          },
          {
            key: "pol_1",
            type: "policy",
            policyPublicId: policy1,
            signatureMode: "checkbox",
            onDecline: "stay",
          },
          {
            key: "slide_post",
            type: "info",
            title: "Post-MFA Slide",
            body: "Additional portal tips.",
            highlights: [],
            buttonLabel: "Continue",
          },
          {
            key: "auto_tag",
            type: "automation",
            actions: [
              {
                stepKey: "notify_d2",
                actionKey: "notification.send_in_app",
                config: {
                  recipientKey: "actor",
                  title: "D2 Welcome",
                  body: "Completed {{step_key}}.",
                },
              },
            ],
          },
          {
            key: "pol_2",
            type: "policy",
            policyPublicId: policy2,
            signatureMode: "checkbox",
            onDecline: "stay",
          },
        ],
      },
      { enable: true, requireRepeat: true, summary: "D2 pre-MFA slide amendment" },
    );

    // (a) Customer A signs in on a new session, passes MFA challenge -> lands on slide_1 ("Step 1 of 5", linksAsText: false)
    const customerASession = await openSecondCustomerSession(existingCustomer.email, existingSecret);
    expect((await getMe(customerASession)).nextStep).toBe("complete_onboarding");

    const enteredA = ok(await customerASession.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}));
    if (enteredA.phase !== "active" || enteredA.currentScreen?.type !== "info") {
      throw new Error("Expected Customer A to start at pre-MFA slide_1");
    }
    expect(enteredA.currentScreen.stepKey).toBe("slide_1");
    expect(enteredA.currentScreen.linksAsText).toBe(false);
    expect(enteredA.currentScreen.canGoBack).toBe(false);
    expect(enteredA.stepNumber).toBe(1);
    expect(enteredA.totalSteps).toBe(5);

    // Idempotent enter while still on slide_1 stays on slide_1 without bumping rowVersion
    const enteredAAgain = ok(
      await customerASession.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}),
    );
    if (enteredAAgain.phase !== "active") throw new Error("Expected active state");
    expect(enteredAAgain.currentScreen?.stepKey).toBe("slide_1");
    expect(enteredAAgain.rowVersion).toBe(enteredA.rowVersion);

    // Advancing slide_1 passes over mfa_setup (Step 2) and jumps directly to pol_1 ("Step 3 of 5")
    const afterSlide1 = ok(
      await customerASession.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
        wizardVersionPublicId: enteredA.wizardVersionPublicId,
        stepKey: "slide_1",
        expectedRowVersion: enteredA.rowVersion,
      }),
    );
    if (afterSlide1.phase !== "active" || afterSlide1.currentScreen?.type !== "policy") {
      throw new Error("Expected Customer A to jump to pol_1 (Step 3 of 5)");
    }
    expect(afterSlide1.currentScreen.stepKey).toBe("pol_1");
    expect(afterSlide1.stepNumber).toBe(3);
    expect(afterSlide1.totalSteps).toBe(5);

    // Customer A can even goBack from pol_1 across the passed-over mfa_setup step onto completed slide_1, then advance again
    const backedToSlide1 = ok(
      await customerASession.mutate<OnboardingRunnerState>(`${RUNNER}.goBack`, {
        wizardVersionPublicId: afterSlide1.wizardVersionPublicId,
        stepKey: "pol_1",
        expectedRowVersion: afterSlide1.rowVersion,
      }),
    );
    if (backedToSlide1.phase !== "active" || backedToSlide1.currentScreen?.type !== "info") {
      throw new Error("Expected goBack onto slide_1");
    }
    expect(backedToSlide1.currentScreen.stepKey).toBe("slide_1");
    expect(backedToSlide1.stepNumber).toBe(1);

    const backAtPol1 = ok(
      await customerASession.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
        wizardVersionPublicId: backedToSlide1.wizardVersionPublicId,
        stepKey: "slide_1",
        expectedRowVersion: backedToSlide1.rowVersion,
      }),
    );
    if (backAtPol1.phase !== "active" || backAtPol1.currentScreen?.type !== "policy") {
      throw new Error("Expected return to pol_1");
    }
    expect(backAtPol1.currentScreen.stepKey).toBe("pol_1");
    expect(backAtPol1.stepNumber).toBe(3);

    // (c) Resume after completing slide_1: both same-session idempotent enter AND a brand-new sign-in session resume at pol_1 without re-showing slide_1
    const sameSessionResume = ok(
      await customerASession.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}),
    );
    if (sameSessionResume.phase !== "active") throw new Error("Expected active resume");
    expect(sameSessionResume.currentScreen?.stepKey).toBe("pol_1");
    expect(sameSessionResume.rowVersion).toBe(backAtPol1.rowVersion);

    const laterSessionA = await openSecondCustomerSession(existingCustomer.email, existingSecret);
    const crossSessionResume = ok(
      await laterSessionA.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}),
    );
    if (crossSessionResume.phase !== "active") throw new Error("Expected cross-session resume");
    expect(crossSessionResume.currentScreen?.stepKey).toBe("pol_1");
    expect(crossSessionResume.stepNumber).toBe(3);

    const [progressA] = await sys.t.db
      .select()
      .from(onboardingProgress)
      .where(eq(onboardingProgress.userId, existingCustomer.id));
    expect(progressA?.stepResults.filter((r) => r.stepKey === "slide_1")).toMatchObject([
      { stepKey: "slide_1", outcome: "completed" },
    ]);
    expect(progressA?.stepResults.filter((r) => r.stepKey === "mfa_setup")).toMatchObject([
      { stepKey: "mfa_setup", outcome: "passed_over" },
    ]);

    // (b) Customer B enrolls MFA in the current session -> saw pre_mfa slides before MFA -> enter passes over slide_1 and lands on pol_1 ("Step 3 of 5")
    const newCustomer = await registerVerifiedCustomer("d2-samesession-mfa");
    const preMfaState = ok(await newCustomer.browser.query<OnboardingRunnerState>(`${RUNNER}.state`));
    expect(preMfaState.phase).toBe("pre_mfa");
    await enrollCustomerMfa(newCustomer.browser);

    const enteredB = ok(
      await newCustomer.browser.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {}),
    );
    if (enteredB.phase !== "active" || enteredB.currentScreen?.type !== "policy") {
      throw new Error("Expected Customer B to pass over slide_1 and land on pol_1");
    }
    expect(enteredB.currentScreen.stepKey).toBe("pol_1");
    expect(enteredB.stepNumber).toBe(3);
    expect(enteredB.totalSteps).toBe(5);

    // Customer B CANNOT goBack across MFA onto passed_over slide_1
    expectReason(
      await newCustomer.browser.mutate(`${RUNNER}.goBack`, {
        wizardVersionPublicId: enteredB.wizardVersionPublicId,
        stepKey: "pol_1",
        expectedRowVersion: enteredB.rowVersion,
      }),
      "VALIDATION",
      "ONBOARDING_BACK_NOT_ALLOWED",
    );

    const [progressB] = await sys.t.db
      .select()
      .from(onboardingProgress)
      .where(eq(onboardingProgress.userId, newCustomer.id));
    expect(progressB?.stepResults.filter((r) => r.stepKey === "slide_1")).toMatchObject([
      { stepKey: "slide_1", outcome: "passed_over" },
    ]);
  });

  it("concurrent runner enter, advance (policy acceptance), and decline across distinct customers succeed without InnoDB gap-lock deadlocks", async () => {
    const toggleWizard = async (enabled: boolean): Promise<void> => {
      const view = ok(await admin.browser.query<OnboardingAdminGetResult>(`${BUILDER}.get`));
      if (view.head.enabled === enabled) return;
      await elevateAdmin();
      ok(
        await admin.browser.mutate(`${BUILDER}.setEnabled`, {
          enabled,
          expectedHeadVersion: view.head.rowVersion,
        }),
      );
    };

    await toggleWizard(false);

    const polConc1 = await createPublishedStandardPolicy("conc-pol-1");
    const polConc2 = await createPublishedStandardPolicy("conc-pol-2");

    // Register & MFA-enroll 6 distinct customers while wizard is disabled
    const customerCount = 6;
    const customers: { id: number; publicId: string; email: string; browser: Browser }[] = [];
    for (let idx = 0; idx < customerCount; idx += 1) {
      const cust = await registerVerifiedCustomer(`conc-cust-${idx}`);
      await enrollCustomerMfa(cust.browser);
      customers.push(cust);
    }

    const published = await saveAndPublishWizard(
      {
        welcomeTitle: "Concurrent Welcome",
        audience: "all_customers",
        steps: [
          {
            key: "conc_pol_1",
            type: "policy",
            policyPublicId: polConc1,
            signatureMode: "checkbox",
            onDecline: "stay",
          },
          {
            key: "conc_pol_2",
            type: "policy",
            policyPublicId: polConc2,
            signatureMode: "checkbox",
            onDecline: "end_session",
          },
        ],
      },
      { enable: true, summary: "Concurrent multi-customer test version", requireRepeat: true },
    );

    const [versionRow] = await sys.t.db
      .select()
      .from(onboardingWizardVersions)
      .where(eq(onboardingWizardVersions.publicId, published.versionPublicId));
    if (!versionRow) throw new Error("Expected published version row");

    // Confirm progress ledger for this version is completely empty prior to concurrent enter
    const preRows = await sys.t.db
      .select()
      .from(onboardingProgress)
      .where(eq(onboardingProgress.versionId, versionRow.id));
    expect(preRows).toHaveLength(0);

    // 1. All 6 distinct customers call runner.enter concurrently on an empty version ledger
    const enterResults = await Promise.all(
      customers.map((c) => c.browser.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {})),
    );
    const enteredStates = enterResults.map((res) => ok(res));
    for (const st of enteredStates) {
      if (st.phase !== "active" || st.currentScreen?.type !== "policy") {
        throw new Error("Expected active conc_pol_1 after concurrent enter");
      }
      expect(st.currentScreen.stepKey).toBe("conc_pol_1");
    }

    const customerIds = customers.map((c) => c.id);
    const postEnterProgress = await sys.t.db
      .select()
      .from(onboardingProgress)
      .where(
        and(
          eq(onboardingProgress.versionId, versionRow.id),
          inArray(onboardingProgress.userId, customerIds),
        ),
      );
    expect(postEnterProgress).toHaveLength(customerCount);

    const startedAudits = await sys.t.db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.eventName, "onboarding.started"),
          inArray(auditEvents.actorUserId, customerIds),
        ),
      );
    // Each of the 6 fresh customers has exactly 1 onboarding.started event
    expect(startedAudits).toHaveLength(customerCount);

    // 2. Concurrent policy acceptance (c0..c2) AND concurrent policy decline (c3..c5) on the same policy version
    const acceptSlice = customers.slice(0, 3);
    const declineSlice = customers.slice(3, 6);

    const [advanceResults, declineResults] = await Promise.all([
      Promise.all(
        acceptSlice.map((cust, i) => {
          const st = enteredStates[i]!;
          if (st.phase !== "active" || st.currentScreen?.type !== "policy") {
            throw new Error("Expected active policy state");
          }
          return cust.browser.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
            wizardVersionPublicId: st.wizardVersionPublicId,
            stepKey: "conc_pol_1",
            expectedRowVersion: st.rowVersion,
            policyVersionPublicId: st.currentScreen.policyVersionPublicId,
            contentHash: st.currentScreen.contentHash,
          });
        }),
      ),
      Promise.all(
        declineSlice.map((cust, i) => {
          const st = enteredStates[i + 3]!;
          if (st.phase !== "active" || st.currentScreen?.type !== "policy") {
            throw new Error("Expected active policy state");
          }
          return cust.browser.mutate<OnboardingRunnerDeclineResult>(`${RUNNER}.decline`, {
            wizardVersionPublicId: st.wizardVersionPublicId,
            stepKey: "conc_pol_1",
            expectedRowVersion: st.rowVersion,
            policyVersionPublicId: st.currentScreen.policyVersionPublicId,
            contentHash: st.currentScreen.contentHash,
          });
        }),
      ),
    ]);

    for (const res of advanceResults) {
      const next = ok(res);
      if (next.phase !== "active" || next.currentScreen?.type !== "policy") {
        throw new Error("Expected advance onto conc_pol_2");
      }
      expect(next.currentScreen.stepKey).toBe("conc_pol_2");
    }
    for (const res of declineResults) {
      const dec = ok(res);
      expect(dec.outcome).toBe("stay");
    }

    const acceptRows = await sys.t.db
      .select()
      .from(policyAcceptances)
      .where(inArray(policyAcceptances.userId, acceptSlice.map((c) => c.id)));
    expect(acceptRows).toHaveLength(3);

    const declineRows = await sys.t.db
      .select()
      .from(policyDeclines)
      .where(inArray(policyDeclines.userId, declineSlice.map((c) => c.id)));
    expect(declineRows).toHaveLength(3);
  });

  it("fails closed with ONBOARDING_VERSION_CHANGED (never not_required) when enabled head references an unresolvable version", async () => {
    const [headBefore] = await sys.t.db
      .select()
      .from(onboardingWizard)
      .where(eq(onboardingWizard.wizardKey, "customer_welcome"));
    if (!headBefore || !headBefore.enabled || !headBefore.currentVersionId) {
      throw new Error("Expected enabled wizard head with currentVersionId");
    }

    const probeCustomer = await registerVerifiedCustomer("fail-closed-version");
    await enrollCustomerMfa(probeCustomer.browser);

    await sys.t.db
      .update(onboardingWizard)
      .set({ currentVersionId: 999_999_999 })
      .where(eq(onboardingWizard.id, headBefore.id));
    try {
      expectReason(
        await probeCustomer.browser.query(`${RUNNER}.state`),
        "CONFLICT",
        "ONBOARDING_VERSION_CHANGED",
      );
      expectReason(
        await probeCustomer.browser.mutate(`${RUNNER}.enter`, {}),
        "CONFLICT",
        "ONBOARDING_VERSION_CHANGED",
      );
      await expect(
        sys.container.services.onboarding.port.requiresOnboarding(probeCustomer.id, "customer"),
      ).resolves.toBe(true);
    } finally {
      await sys.t.db
        .update(onboardingWizard)
        .set({ currentVersionId: headBefore.currentVersionId })
        .where(eq(onboardingWizard.id, headBefore.id));
    }
  });

  it("setEnabled(false) skips automations validation so disabling succeeds and is audited even when validation throws", async () => {
    const ensureEnabled = async (): Promise<void> => {
      const view = ok(await admin.browser.query<OnboardingAdminGetResult>(`${BUILDER}.get`));
      if (view.head.enabled) return;
      await elevateAdmin();
      ok(
        await admin.browser.mutate(`${BUILDER}.setEnabled`, {
          enabled: true,
          expectedHeadVersion: view.head.rowVersion,
        }),
      );
    };
    await ensureEnabled();

    const beforeDisableAudits = await sys.t.db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(eq(auditEvents.eventName, "onboarding.wizard.disabled"));

    const automationsSvc = sys.container.services.automations;
    const origValidate = automationsSvc.validateEmbeddedActions.bind(automationsSvc);
    automationsSvc.validateEmbeddedActions = () => {
      throw new Error("Synthetic automations validator outage");
    };

    try {
      const headView = ok(await admin.browser.query<OnboardingAdminGetResult>(`${BUILDER}.get`));
      expect(headView.head.enabled).toBe(true);

      await elevateAdmin();
      const disabled = ok(
        await admin.browser.mutate<{ enabled: boolean; rowVersion: number }>(
          `${BUILDER}.setEnabled`,
          {
            enabled: false,
            expectedHeadVersion: headView.head.rowVersion,
          },
        ),
      );
      expect(disabled.enabled).toBe(false);

      const [dbHead] = await sys.t.db
        .select()
        .from(onboardingWizard)
        .where(eq(onboardingWizard.wizardKey, "customer_welcome"));
      expect(dbHead?.enabled).toBe(false);

      const afterDisableAudits = await sys.t.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.eventName, "onboarding.wizard.disabled"));
      expect(afterDisableAudits.length).toBe(beforeDisableAudits.length + 1);
      expect(afterDisableAudits.at(-1)?.outcome).toBe("completed");

      // Turning the wizard ON still runs live validation and refuses when the validator fails
      await elevateAdmin();
      const enableWhileBroken = await admin.browser.mutate(`${BUILDER}.setEnabled`, {
        enabled: true,
        expectedHeadVersion: disabled.rowVersion,
      });
      expect(enableWhileBroken.status).toBe(500);
    } finally {
      automationsSvc.validateEmbeddedActions = origValidate;
    }

    // Once validator is healthy again, re-enabling succeeds cleanly
    await ensureEnabled();
  });
});
