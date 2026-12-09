import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import type { OnboardingRunnerState } from "@shared/onboardingWizard";
import type { AppRouter } from "@server/trpc/root";
import { MFA_CODES_TITLE } from "@/features/auth/components/MfaEnrolmentPanel";
import { clearRecoveryBatch, stageRecoveryBatch } from "@/lib/recoveryBatch";
import { TRPCProvider } from "@/lib/trpc";
import { createTestQueryClient, expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import { WELCOME_COPY } from "./copy";
import WelcomePage from "./WelcomePage";

const V = "01JD0000000000000000000301";
const POLICY_VERSION = "01JD0000000000000000000302";
const HASH = "a".repeat(64);

const base = { welcomeTitle: "Welcome to ReadyPackets", wizardVersionPublicId: V, wizardVersionNumber: 3 };
const active = (over: Partial<Extract<OnboardingRunnerState, { phase: "active" }>>): OnboardingRunnerState => ({
  phase: "active",
  ...base,
  rowVersion: 4,
  status: "in_progress",
  blockedCode: null,
  blockedStepKey: null,
  stepNumber: 2,
  totalSteps: 4,
  currentScreen: null,
  ...over,
});
const infoScreen = (stepKey: string, canGoBack = false) =>
  ({ type: "info", stepKey, title: `Slide ${stepKey}`, body: "Hello Zeus Greene. See [guide](https://example.test/g).", highlights: [], buttonLabel: "Next", linksAsText: false, canGoBack }) as const;
const policyScreen = (onDecline: "end_session" | "stay" = "end_session", declinedStay = false) =>
  ({
    type: "policy",
    stepKey: "terms",
    policyPublicId: "01JD0000000000000000000303",
    policyVersionPublicId: POLICY_VERSION,
    versionNumber: 2,
    versionLabel: "2.0",
    title: "Terms of Service",
    bodyText: "Project Ice Queen terms.",
    contentFormat: "plain_text",
    contentHash: HASH,
    signatureMode: "checkbox",
    expectedNameHint: null,
    onDecline,
    declinedStay,
  }) as const;

type Handler = (input: unknown, call: number) => unknown;
class Conflict extends Error {
  constructor(public reasonCode: string) {
    super(reasonCode);
  }
}

function renderWelcome(handlers: Record<string, Handler>, path = "/welcome") {
  const queryClient = createTestQueryClient();
  const calls: Array<{ route: string; input: unknown }> = [];
  const trpcClient = createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: "https://portal.example.test/rpc",
        transformer: superjson,
        fetch: async (request, init) => {
          const url = new URL(typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url);
          const raw = typeof init?.body === "string" ? init.body : (url.searchParams.get("input") ?? "{}");
          const batch = JSON.parse(raw) as Record<string, Parameters<typeof superjson.deserialize>[0]>;
          const routes = url.pathname.slice("/rpc/".length).split(",");
          return Response.json(
            routes.map((route, index) => {
              const envelope = batch[String(index)];
              const input = envelope ? superjson.deserialize(envelope) : undefined;
              calls.push({ route, input });
              const handler = handlers[route];
              if (!handler) throw new Error(`Unexpected synthetic tRPC request: ${route}`);
              try {
                return { result: { data: superjson.serialize(handler(input, calls.filter((c) => c.route === route).length)) } };
              } catch (err) {
                if (!(err instanceof Conflict)) throw err;
                return {
                  error: superjson.serialize({
                    message: "Conflict",
                    code: -32009,
                    data: { code: "CONFLICT", httpStatus: 409, safe: { domainCode: "CONFLICT", reasonCode: err.reasonCode, safeMessage: "This changed.", requestId: "req-1" } },
                  }),
                };
              }
            }),
          );
        },
      }),
    ],
  });
  const api = fakeAuthApi({
    me: async () => ({ state: "full", user: { publicId: "01JD0000000000000000000001", role: "customer", name: "Zeus Greene", email: "zeus@example.test", status: "active" }, pendingSteps: [], nextStep: null }),
    beginTotpEnrollment: () => new Promise(() => undefined),
  });
  const view = renderUi(
    <main>
      <WelcomePage />
    </main>,
    { api, path, queryClient, wrapper: (tree) => <TRPCProvider queryClient={queryClient} trpcClient={trpcClient}>{tree}</TRPCProvider> },
  );
  return { ...view, calls, queryClient };
}

const status = () => document.querySelector("[data-rp-welcome-status]");
/** The policy checkbox stays disabled until the form's scroll-to-end check runs (next frame). */
async function readyCheckbox(name: RegExp) {
  const box = await screen.findByRole("checkbox", { name }, { timeout: 3000 });
  await waitFor(() => expect(box).toBeEnabled());
  return box;
}

describe("increment 12 D7: /welcome runner", () => {
  it("pre_mfa: slides paged on the client with Back, links as text, then the MFA screen; nothing written", async () => {
    const user = userEvent.setup();
    const state: OnboardingRunnerState = {
      phase: "pre_mfa",
      ...base,
      mfaPendingStep: "enroll_mfa",
      preMfaSlides: [
        { stepKey: "hello", title: "Hello", body: "Read the [guide](https://example.test/g).", highlights: [], buttonLabel: "Next" },
        { stepKey: "why", title: "Why two steps", body: "Safety first.", highlights: ["Protects Ice Queen files"], buttonLabel: "" },
      ],
      mfaStep: { stepKey: "mfa", intro: "Set it up now." },
      mfaStepNumber: 3,
      totalSteps: 5,
    };
    const { calls } = renderWelcome({ "onboarding.runner.state": () => state });
    expect(await screen.findByRole("heading", { level: 2, name: "Hello" })).toHaveFocus();
    expect(screen.getByText("Step 1 of 5")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.queryByRole("link", { name: "guide" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Why two steps" })).toHaveFocus();
    expect(screen.getByText("Step 2 of 5")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Hello" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(await screen.findByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("heading", { level: 2, name: WELCOME_COPY.mfaTitle })).toHaveFocus();
    expect(screen.getByText("Step 3 of 5")).toBeInTheDocument();
    expect(screen.getByText("Set it up now.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /open two-step verification setup/ })).toHaveAttribute("href", "/mfa/enrol");
    expect(screen.getAllByRole("button", { name: "Sign out" }).length).toBeGreaterThan(0);
    expect(calls.filter((c) => c.route !== "onboarding.runner.state")).toHaveLength(0);
  });

  it("pre_mfa: when the recovery codes appear inside /welcome, the step is retitled and focus moves to its heading", async () => {
    const state: OnboardingRunnerState = {
      phase: "pre_mfa",
      ...base,
      mfaPendingStep: "enroll_mfa",
      preMfaSlides: [],
      mfaStep: { stepKey: "mfa", intro: "" },
      mfaStepNumber: 1,
      totalSteps: 2,
    };
    renderWelcome({ "onboarding.runner.state": () => state });
    expect(await screen.findByRole("heading", { level: 2, name: WELCOME_COPY.mfaTitle })).toHaveFocus();
    try {
      act(() => stageRecoveryBatch({ recoveryCodes: ["ZEUS-0001", "ZEUS-0002"], recoverySetId: "01JD0000000000000000000309" }));
      const heading = await screen.findByRole("heading", { level: 2, name: MFA_CODES_TITLE });
      await waitFor(() => expect(heading).toHaveFocus());
      expect(screen.getByRole("link", { name: /open two-step verification setup/ })).toHaveAttribute("href", "/mfa/recovery-codes");
      await expectNoAxeViolations();
    } finally {
      act(() => clearRecoveryBatch());
    }
  });

  it("needs_enter: enters once with the version, then shows the active screen; Continue advances with the CAS fields", async () => {
    const user = userEvent.setup();
    const { calls } = renderWelcome({
      "onboarding.runner.state": () => ({ phase: "needs_enter", ...base }),
      "onboarding.runner.enter": () => active({ currentScreen: infoScreen("intro") }),
      "onboarding.runner.advance": () => active({ rowVersion: 5, stepNumber: 3, currentScreen: policyScreen() }),
    });
    expect(await screen.findByRole("heading", { level: 2, name: "Slide intro" })).toHaveFocus();
    expect(calls.filter((c) => c.route === "onboarding.runner.enter")).toEqual([{ route: "onboarding.runner.enter", input: { wizardVersionPublicId: V } }]);
    expect(screen.getByRole("link", { name: "guide" })).toHaveAttribute("href", "https://example.test/g");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByRole("heading", { level: 2, name: WELCOME_COPY.policyHeading })).toHaveFocus();
    expect(calls.find((c) => c.route === "onboarding.runner.advance")?.input).toEqual({ wizardVersionPublicId: V, expectedRowVersion: 4, stepKey: "intro" });
    expect(screen.getByText("Step 3 of 4")).toBeInTheDocument();
  });

  it("policy: accept sends the version and hash of exactly what was shown", async () => {
    const user = userEvent.setup();
    const { calls } = renderWelcome({
      "onboarding.runner.state": () => active({ currentScreen: policyScreen() }),
      "onboarding.runner.advance": () => active({ status: "completed", stepNumber: null, currentScreen: null }),
    });
    await user.click(await readyCheckbox(/I have read and agree to Terms of Service/));
    await user.click(screen.getByRole("button", { name: /Accept/ }));
    const done = await screen.findByRole("heading", { level: 2, name: WELCOME_COPY.finishTitle });
    await waitFor(() => expect(done).toHaveFocus());
    expect(calls.find((c) => c.route === "onboarding.runner.advance")?.input).toEqual({
      wizardVersionPublicId: V,
      expectedRowVersion: 4,
      stepKey: "terms",
      policyVersionPublicId: POLICY_VERSION,
      contentHash: HASH,
    });
  });

  it("decline that ends the session: confirmation states the consequence, then /signed-out with the fixed reason", async () => {
    const user = userEvent.setup();
    const { calls, location } = renderWelcome({
      "onboarding.runner.state": () => active({ currentScreen: policyScreen("end_session") }),
      "onboarding.runner.decline": () => ({ outcome: "session_ended", signedOutReason: "onboarding_declined" }),
    });
    await user.click(await screen.findByRole("button", { name: "Decline" }));
    const dialog = await screen.findByRole("alertdialog").catch(() => screen.getByRole("dialog"));
    expect(dialog).toHaveTextContent(/you will be signed out/);
    await user.click(screen.getByRole("button", { name: WELCOME_COPY.decline.endSession.confirm }));
    await waitFor(() => expect(location.history?.at(-1)).toBe("/signed-out?reason=onboarding_declined"));
    expect(calls.find((c) => c.route === "onboarding.runner.decline")?.input).toEqual({
      wizardVersionPublicId: V,
      expectedRowVersion: 4,
      stepKey: "terms",
      policyVersionPublicId: POLICY_VERSION,
      contentHash: HASH,
    });
  });

  it("decline and stay: recorded, the customer stays on the policy with a notice", async () => {
    const user = userEvent.setup();
    renderWelcome({
      "onboarding.runner.state": () => active({ currentScreen: policyScreen("stay") }),
      "onboarding.runner.decline": () => ({ outcome: "stay", state: active({ rowVersion: 5, currentScreen: policyScreen("stay", true) }) }),
    });
    await user.click(await screen.findByRole("button", { name: "Decline" }));
    await user.click(await screen.findByRole("button", { name: WELCOME_COPY.decline.stay.confirm }));
    await waitFor(() => expect(status()).toHaveTextContent(WELCOME_COPY.declinedStay));
    // One visible copy (the callout) and one announcement (the status line, visually hidden).
    expect(status()).toHaveClass("sr-only");
    const copies = screen.getAllByText(WELCOME_COPY.declinedStay);
    expect(copies).toHaveLength(2);
    expect(copies.filter((el) => !el.closest(".sr-only"))).toHaveLength(1);
    expect(screen.getByRole("checkbox", { name: /I have read and agree/ })).toBeInTheDocument();
  });

  it("POLICY_VERSION_CHANGED reloads the state with a polite message", async () => {
    const user = userEvent.setup();
    renderWelcome({
      "onboarding.runner.state": (_, call) => active({ rowVersion: 4 + call, currentScreen: { ...policyScreen(), versionLabel: call > 1 ? "3.0" : "2.0" } }),
      "onboarding.runner.advance": () => {
        throw new Conflict("POLICY_VERSION_CHANGED");
      },
    });
    await user.click(await readyCheckbox(/Terms of Service \(version 2\.0\)/));
    await user.click(screen.getByRole("button", { name: /Accept/ }));
    await waitFor(() => expect(status()).toHaveTextContent(WELCOME_COPY.policyChanged));
    expect(await screen.findByRole("checkbox", { name: /Terms of Service \(version 3\.0\)/ })).not.toBeChecked();
  });

  it("ONBOARDING_VERSION_CHANGED calls enter again", async () => {
    const user = userEvent.setup();
    const { calls } = renderWelcome({
      "onboarding.runner.state": (_, call) => (call === 1 ? active({ currentScreen: infoScreen("intro") }) : { phase: "needs_enter", ...base }),
      "onboarding.runner.advance": () => {
        throw new Conflict("ONBOARDING_VERSION_CHANGED");
      },
      "onboarding.runner.enter": () => active({ currentScreen: infoScreen("fresh") }),
    });
    await user.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Slide fresh" })).toBeInTheDocument();
    expect(status()).toHaveTextContent(WELCOME_COPY.versionChanged);
    expect(calls.filter((c) => c.route === "onboarding.runner.enter")).toHaveLength(1);
  });

  it("active info steps that came before MFA (customers who already had it) render as ordinary steps", async () => {
    renderWelcome({ "onboarding.runner.state": () => active({ stepNumber: 1, currentScreen: infoScreen("hello") }) });
    expect(await screen.findByRole("heading", { level: 2, name: "Slide hello" })).toHaveFocus();
    expect(screen.getByText("Step 1 of 4")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("Back only where the server says so, through goBack", async () => {
    const user = userEvent.setup();
    const { calls } = renderWelcome({
      "onboarding.runner.state": () => active({ currentScreen: infoScreen("second", true) }),
      "onboarding.runner.goBack": () => active({ rowVersion: 5, currentScreen: infoScreen("first") }),
    });
    await user.click(await screen.findByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Slide first" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(calls.find((c) => c.route === "onboarding.runner.goBack")?.input).toEqual({ wizardVersionPublicId: V, expectedRowVersion: 4, stepKey: "second" });
  });

  it("blocked: plain words and Sign out, no internal codes", async () => {
    renderWelcome({
      "onboarding.runner.state": () => active({ status: "blocked", blockedCode: "ONBOARDING_POLICY_UNAVAILABLE", blockedStepKey: "terms", stepNumber: null }),
    });
    expect(await screen.findByRole("heading", { level: 2, name: WELCOME_COPY.blockedTitle })).toHaveFocus();
    expect(document.body.textContent).not.toMatch(/ONBOARDING_POLICY_UNAVAILABLE/);
    await expectNoAxeViolations();
  });

  it("axe: active policy screen", async () => {
    renderWelcome({ "onboarding.runner.state": () => active({ currentScreen: policyScreen() }) });
    await screen.findByRole("checkbox", { name: /I have read and agree/ });
    await expectNoAxeViolations();
  });

  it("mfa_info step explains e-mail code verification, passes axe, and advances on Continue", async () => {
    const user = userEvent.setup();
    const { calls } = renderWelcome({
      "onboarding.runner.state": () =>
        active({
          currentScreen: {
            type: "mfa_info",
            stepKey: "mfa_setup",
            intro: "Your account is protected with a second verification step.",
            method: "both",
            buttonLabel: "Continue",
            canGoBack: true,
          },
        }),
      "onboarding.runner.advance": () => active({ status: "completed", currentScreen: null, stepNumber: null }),
    });
    expect(await screen.findByRole("heading", { level: 2, name: "How you'll verify your sign-in" })).toHaveFocus();
    expect(screen.getByText(/set up an authenticator app or passkey later/i)).toBeInTheDocument();
    await expectNoAxeViolations();

    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(calls.find((c) => c.route === "onboarding.runner.advance")?.input).toEqual({
      wizardVersionPublicId: V,
      expectedRowVersion: 4,
      stepKey: "mfa_setup",
    });
  });
});
