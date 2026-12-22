/**
 * Increment 17 (R13) — the welcome wizard `mfa` step for e-mail code and "both" accounts.
 *
 * `authenticator`: unchanged (the step is hosted before MFA and passed over afterwards). `email` / `both`: the
 * step is an information screen (`mfa_info`) completed with Continue, reached only after the normal challenge.
 * The method is set directly on the synthetic row after a TOTP challenge, so the runner is tested independently
 * of the e-mail code sign-in flow (owned and tested by identity / assurance). Synthetic data only (`Zeus Greene`, `@example.test`).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MfaMethod } from "../../../shared/mfaMethod.js";
import type {
  OnboardingAdminGetResult,
  OnboardingDraftDefinition,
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
import { users } from "../identity/schema.js";
import { onboardingProgress } from "./schema.js";
import { containsSixDigitCode } from "../../../tests/helpers/digitRuns.js";

const BUILDER = "onboarding.admin";
const RUNNER = "onboarding.runner";
const MFA_INTRO = "Your account is protected by a second sign-in step.";

let sys: System;
let admin: ReadyAdmin;
let wizardVersionPublicId = "";

function ok<T>(res: TrpcResult<T>): T {
  expect(res.status).toBe(200);
  expect(res.error?.safe.reasonCode).toBeUndefined();
  return res.data;
}

function expectReason(res: TrpcResult, domainCode: string, reasonCode: string): void {
  expect({ domainCode: res.error?.safe.domainCode, reasonCode: res.error?.safe.reasonCode }).toEqual({
    domainCode,
    reasonCode,
  });
}

type Active = Extract<OnboardingRunnerState, { phase: "active" }>;
function active(state: OnboardingRunnerState): Active {
  if (state.phase !== "active") throw new Error(`Expected active phase, got ${state.phase}`);
  return state;
}

/** Registers a verified customer with an authenticator app (so a second session can pass the challenge). */
async function customerWithApp(label: string) {
  const email = `onb17.${label}@example.test`;
  const first = sys.browser();
  ok(await first.mutate("identity.register", { email, name: "Zeus Greene", password: STRONG_PASSWORD }));
  const [msg] = await sys.inbox(email);
  if (!msg) throw new Error("Missing synthetic verification email");
  ok(await first.mutate("identity.verifyEmail", { token: linkToken(msg.text) }));
  ok(await first.mutate("identity.signIn", { email, password: STRONG_PASSWORD }));
  const { secret } = ok(await first.mutate<{ secret: string }>("assurance.beginTotpEnrollment"));
  const { recoverySetId } = ok(
    await first.mutate<{ recoverySetId: string }>("assurance.confirmTotpEnrollment", { code: totpCode(secret, sys.clock) }),
  );
  ok(await first.mutate("assurance.acknowledgeRecoveryCodes", { recoverySetId }));
  const me = ok(await first.query<{ user: { publicId: string } }>("identity.me"));
  const [row] = await sys.t.db.select({ id: users.id }).from(users).where(eq(users.publicId, me.user.publicId));
  return { email, secret, userId: row!.id };
}

async function setMethod(userId: number, method: MfaMethod): Promise<void> {
  await sys.t.db.update(users).set({ mfaMethod: method }).where(eq(users.id, userId));
}

/** A new session: password first (challenge pending), then the challenge. */
async function signInPassword(email: string): Promise<Browser> {
  const browser = sys.browser();
  ok(await browser.mutate("identity.signIn", { email, password: STRONG_PASSWORD }));
  return browser;
}

async function passChallenge(browser: Browser, secret: string): Promise<void> {
  nextTotpStep(sys.clock);
  ok(await browser.mutate("assurance.challenge", { method: "totp", code: totpCode(secret, sys.clock) }));
}

async function publishWizard(definition: OnboardingDraftDefinition): Promise<void> {
  const current = ok(await admin.browser.query<OnboardingAdminGetResult>(`${BUILDER}.get`));
  const saved = ok(
    await admin.browser.mutate<{ rowVersion: number; publishable: boolean }>(`${BUILDER}.saveDraft`, {
      expectedVersion: current.draft.rowVersion,
      definition,
    }),
  );
  expect(saved.publishable).toBe(true);
  ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  const pub = ok(
    await admin.browser.mutate<{ versionPublicId: string; headRowVersion: number }>(`${BUILDER}.publish`, {
      expectedDraftVersion: saved.rowVersion,
      changeSummary: "Increment 17 synthetic wizard",
      requireRepeat: false,
    }),
  );
  ok(await admin.browser.mutate(`${BUILDER}.setEnabled`, { enabled: true, expectedHeadVersion: pub.headRowVersion }));
  wizardVersionPublicId = pub.versionPublicId;
}

const advance = (browser: Browser, state: Active, stepKey: string) =>
  browser.mutate<OnboardingRunnerState>(`${RUNNER}.advance`, {
    wizardVersionPublicId: state.wizardVersionPublicId,
    stepKey,
    expectedRowVersion: state.rowVersion,
  });

describe("increment 17 — welcome wizard mfa step for e-mail code and both (R13)", () => {
  beforeAll(async () => {
    sys = await createSystem();
    admin = await bootstrapAdmin(sys, "onb17.admin@example.test");
    await publishWizard({
      welcomeTitle: "Welcome to ReadyPackets",
      audience: "all_customers",
      steps: [
        { key: "slide_1", type: "info", title: "Hello", body: "Portal tour.", highlights: [], buttonLabel: "Next" },
        { key: "mfa_setup", type: "mfa", intro: MFA_INTRO },
        { key: "slide_post", type: "info", title: "Tips", body: "More tips.", highlights: [], buttonLabel: "Finish" },
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await sys?.close();
  });

  for (const method of ["email", "both"] as const) {
    it(`${method}: reached only after the challenge, shows an information step with Continue, then moves on`, async () => {
      const customer = await customerWithApp(`info-${method}`);
      const browser = await signInPassword(customer.email);

      // Pre-verification refusal stays: nothing is readable or writable while the challenge is pending.
      expectReason(await browser.query(`${RUNNER}.state`), "FORBIDDEN", "TRANSITION_STEP_NOT_AVAILABLE");
      expectReason(await browser.mutate(`${RUNNER}.enter`, {}), "FORBIDDEN", "TRANSITION_STEP_NOT_AVAILABLE");
      await passChallenge(browser, customer.secret);
      await setMethod(customer.userId, method);

      const entered = active(ok(await browser.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {})));
      expect(entered.currentScreen?.stepKey).toBe("slide_1");

      const atMfa = active(ok(await advance(browser, entered, "slide_1")));
      expect(atMfa.status).toBe("in_progress");
      expect(atMfa.stepNumber).toBe(2);
      expect(atMfa.totalSteps).toBe(3);
      expect(atMfa.currentScreen).toEqual({
        type: "mfa_info",
        stepKey: "mfa_setup",
        intro: MFA_INTRO,
        method,
        buttonLabel: "Continue",
        canGoBack: true,
      });

      // The read-only view renders the same screen.
      const viewed = active(ok(await browser.query<OnboardingRunnerState>(`${RUNNER}.state`)));
      expect(viewed.currentScreen).toEqual(atMfa.currentScreen);
      expect(viewed.rowVersion).toBe(atMfa.rowVersion);

      // A stale row version is refused (CAS unchanged for this step).
      expectReason(
        await browser.mutate(`${RUNNER}.advance`, {
          wizardVersionPublicId: atMfa.wizardVersionPublicId,
          stepKey: "mfa_setup",
          expectedRowVersion: atMfa.rowVersion - 1,
        }),
        "CONFLICT",
        "ONBOARDING_STEP_CHANGED",
      );

      const after = active(ok(await advance(browser, atMfa, "mfa_setup")));
      expect(after.currentScreen?.stepKey).toBe("slide_post");

      const [progress] = await sys.t.db
        .select()
        .from(onboardingProgress)
        .where(eq(onboardingProgress.userId, customer.userId));
      expect(progress!.stepResults.find((r) => r.stepKey === "mfa_setup")).toMatchObject({
        stepType: "mfa",
        outcome: "completed",
      });

      const events = await sys.t.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.eventName, "onboarding.step_completed"), eq(auditEvents.actorUserId, customer.userId)));
      const mfaEvent = events.find((e) => JSON.stringify(e.attributes).includes("mfa_setup"));
      expect(mfaEvent).toBeDefined();
      const attributes = JSON.stringify(mfaEvent!.attributes);
      expect(attributes).toContain('"step_type":"mfa"');
      expect(JSON.stringify(mfaEvent)).not.toContain("Zeus");
      expect(JSON.stringify(mfaEvent)).not.toContain("example.test");
      expect(containsSixDigitCode(attributes)).toBe(false);

      // Going back from the next step still lands on the pre-MFA slide; walking forward does not stop at mfa again.
      const back = active(
        ok(
          await browser.mutate<OnboardingRunnerState>(`${RUNNER}.goBack`, {
            wizardVersionPublicId: after.wizardVersionPublicId,
            stepKey: "slide_post",
            expectedRowVersion: after.rowVersion,
          }),
        ),
      );
      expect(back.currentScreen?.stepKey).toBe("slide_1");
      const forward = active(ok(await advance(browser, back, "slide_1")));
      expect(forward.currentScreen?.stepKey).toBe("slide_post");

      const done = active(ok(await advance(browser, forward, "slide_post")));
      expect(done.status).toBe("completed");
    });
  }

  it("authenticator: unchanged — the mfa step is passed over and cannot be advanced directly", async () => {
    const customer = await customerWithApp("info-authenticator");
    const browser = await signInPassword(customer.email);
    expectReason(await browser.query(`${RUNNER}.state`), "FORBIDDEN", "TRANSITION_STEP_NOT_AVAILABLE");
    await passChallenge(browser, customer.secret);

    const entered = active(ok(await browser.mutate<OnboardingRunnerState>(`${RUNNER}.enter`, {})));
    expect(entered.currentScreen?.stepKey).toBe("slide_1");
    expectReason(await advance(browser, entered, "mfa_setup"), "CONFLICT", "ONBOARDING_STEP_CHANGED");

    const after = active(ok(await advance(browser, entered, "slide_1")));
    expect(after.currentScreen?.stepKey).toBe("slide_post");
    const [progress] = await sys.t.db
      .select()
      .from(onboardingProgress)
      .where(eq(onboardingProgress.userId, customer.userId));
    expect(progress!.stepResults.find((r) => r.stepKey === "mfa_setup")).toMatchObject({ outcome: "passed_over" });
  });

  it("does not host MFA enrolment on the welcome screen for e-mail accounts (welcomeHostsMfa false)", async () => {
    const customer = await customerWithApp("hosts-email");
    const browser = await signInPassword(customer.email);
    await passChallenge(browser, customer.secret);
    await setMethod(customer.userId, "email");
    const me = ok(await browser.query<{ pendingSteps: string[]; welcomeHostsMfa?: boolean }>("identity.me"));
    expect(me.pendingSteps).not.toContain("enroll_mfa");
    expect(me.welcomeHostsMfa ?? false).toBe(false);
    expect(wizardVersionPublicId).not.toBe("");
  });
});
