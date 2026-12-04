/**
 * Increment 12 D6 — Unit, interaction, and WCAG 2.2 AA (`pageA11y` light/dark axe) tests
 * for `/admin/onboarding` (`client/src/features/onboarding/admin`).
 *
 * Synthetic test data only (e.g. Zeus Greene).
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ONBOARDING_MAX_AUTOMATION_STEPS,
  ONBOARDING_MAX_STEPS,
  type OnboardingAdminGetResult,
  type OnboardingPolicyOption,
  type OnboardingPreviewResult,
  type OnboardingVersionListItem,
} from "@shared/onboardingWizard";
import type * as transportModule from "@/lib/sessionTransport";
import type * as trpcModule from "@/lib/trpc";
import { pageA11y } from "@/test/a11y";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { onboardingFeature } from "../routes";
import OnboardingAdminPage from "./OnboardingAdminPage";
import {
  ADD_STEP_NODE_ID,
  END_NODE_ID,
  ORDER_BEFORE_MFA_RULE_MESSAGE,
  START_NODE_ID,
  createDraftStep,
  emptyOnboardingDraft,
  extractServerOnboardingIssues,
  insertPolicySteps,
  insertStepAt,
  isStepBeforeMfa,
  mergeOnboardingIssues,
  moveOrderRuleHint,
  moveStepByOffset,
  resolveSafeInsertionIndex,
  stepPaletteAvailability,
  toOnboardingFlowGraph,
} from "./model";

/* ---- tRPC mock: every procedure path resolves through `handlers[path]` ---- */
const { handlers, fetchMock } = vi.hoisted(() => ({
  handlers: {} as Record<string, (input: unknown) => unknown>,
  fetchMock: vi.fn(),
}));

vi.mock("@/lib/sessionTransport", async (original) => ({
  ...(await original<typeof transportModule>()),
  sessionFetch: fetchMock,
}));

vi.mock("@/lib/session", () => ({
  useSession: () => ({
    me: { state: "full", user: { role: "admin" } },
    view: { status: "full", role: "admin" },
  }),
}));

vi.mock("@/lib/trpc", async (original) => {
  const call = (path: string, input: unknown) => {
    const handler = handlers[path];
    if (!handler) return Promise.reject(new Error(`unmocked ${path}`));
    try {
      return Promise.resolve(handler(input));
    } catch (e) {
      return Promise.reject(e);
    }
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const key = path.join(".");
        if (prop === "queryOptions") {
          return (input?: unknown, opts?: Record<string, unknown>) => ({
            queryKey: [key, input ?? null],
            queryFn: () => call(key, input),
            ...(opts ?? {}),
          });
        }
        if (prop === "mutationOptions") {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: (input: unknown) => call(key, input),
            ...(opts ?? {}),
          });
        }
        if (prop === "pathFilter" || prop === "queryFilter") {
          return () => ({ queryKey: [key] });
        }
        if (prop === "queryKey" || prop === "pathKey") {
          return () => [key];
        }
        return node([...path, prop]);
      },
    });
  return {
    ...(await original<typeof trpcModule>()),
    useTRPC: () => node([]),
    useTRPCClient: () => node([]),
  };
});

const SYNTH_DATE = new Date("2026-12-04T08:00:00.000Z");
const POLICY_TOS_ID = "01JEC000000000000000000001";
const POLICY_REFUND_ID = "01JEC000000000000000000002";
const POLICY_CUSTOM_ID = "01JEC000000000000000000003";
const VERSION_1_ID = "01JEC000000000000000000010";

const POLICY_CHOICES: OnboardingPolicyOption[] = [
  {
    policyPublicId: POLICY_TOS_ID,
    slug: "terms-of-service",
    title: "Terms of Service",
    kind: "standard",
    audience: "customer",
    active: true,
    requiresAcceptance: true,
    requiresTypedSignature: false,
    publishedVersion: {
      versionPublicId: "01JEC000000000000000000101",
      versionNumber: 1,
      versionLabel: "1.0",
      contentFormat: "safe_markdown",
      contentHash: "a".repeat(64),
      effectiveAt: SYNTH_DATE,
    },
  },
  {
    policyPublicId: POLICY_REFUND_ID,
    slug: "refund-policy",
    title: "Refund Policy",
    kind: "standard",
    audience: "all",
    active: true,
    requiresAcceptance: true,
    requiresTypedSignature: true,
    publishedVersion: {
      versionPublicId: "01JEC000000000000000000102",
      versionNumber: 2,
      versionLabel: "2.0",
      contentFormat: "plain_text",
      contentHash: "b".repeat(64),
      effectiveAt: SYNTH_DATE,
    },
  },
];

function makeBaseAdminGet(overrides?: Partial<OnboardingAdminGetResult>): OnboardingAdminGetResult {
  return {
    head: {
      enabled: false,
      firstEnabledAt: null,
      rowVersion: 1,
      lastRequireRepeatVersion: 0,
      currentVersion: null,
    },
    draft: {
      definition: emptyOnboardingDraft(),
      layout: null,
      baseVersionNumber: null,
      rowVersion: 1,
      updatedAt: SYNTH_DATE,
      issues: [
        {
          severity: "error",
          code: "NO_VISIBLE_STEPS",
          path: "steps",
          message: "Add at least one customer-visible step before publishing.",
        },
      ],
      publishable: false,
    },
    automationsGloballyEnabled: true,
    onboardingDisabledByHost: false,
    ...overrides,
  };
}

describe("onboarding admin model", () => {
  it("builds Start -> + Add step -> Enter portal on a blank canvas", () => {
    const graph = toOnboardingFlowGraph(emptyOnboardingDraft(), null);
    expect(graph.nodes.map((n) => n.id)).toEqual([
      START_NODE_ID,
      ADD_STEP_NODE_ID,
      END_NODE_ID,
    ]);
    expect(graph.nodes.map((n) => n.label)).toEqual([
      "Start",
      "+ Add step",
      "Enter portal",
    ]);
    expect(graph.edges).toEqual([
      { id: "edge-start-add", from: START_NODE_ID, to: ADD_STEP_NODE_ID },
      { id: "edge-add-end", from: ADD_STEP_NODE_ID, to: END_NODE_ID },
    ]);
  });

  it("adds one policy step per ticked Policy Centre choice and respects typed signature requirement", () => {
    const start = emptyOnboardingDraft();
    const res = insertPolicySteps(start, POLICY_CHOICES);
    expect(res.addedKeys).toHaveLength(2);
    expect(res.skippedForCap).toBe(0);
    expect(res.definition.steps).toHaveLength(2);
    expect(res.definition.steps[0]).toMatchObject({
      type: "policy",
      policyPublicId: POLICY_TOS_ID,
      signatureMode: "checkbox",
      onDecline: "end_session",
    });
    expect(res.definition.steps[1]).toMatchObject({
      type: "policy",
      policyPublicId: POLICY_REFUND_ID,
      signatureMode: "typed_name",
      onDecline: "end_session",
    });
  });

  it("enforces caps (20 total, 1 mfa, 10 automation) and pre-MFA ordering hints", () => {
    let draft = emptyOnboardingDraft();
    const slide = createDraftStep("info", draft.steps, { title: "Intro slide" });
    draft = insertStepAt(draft, slide);
    const policy = createDraftStep("policy", draft.steps, {
      policyPublicId: POLICY_TOS_ID,
      slug: "tos",
    });
    draft = insertStepAt(draft, policy);

    // Inserting MFA into [info, policy] places MFA right after leading info slides (index 1).
    const mfaInsertIdx = resolveSafeInsertionIndex(draft.steps, "mfa");
    expect(mfaInsertIdx).toBe(1);
    const mfa = createDraftStep("mfa", draft.steps);
    draft = insertStepAt(draft, mfa, mfaInsertIdx);
    expect(draft.steps.map((s) => s.type)).toEqual(["info", "mfa", "policy"]);

    expect(isStepBeforeMfa(draft, slide.key)).toBe(true);
    expect(isStepBeforeMfa(draft, policy.key)).toBe(false);

    // Moving the policy step up ahead of MFA triggers the client-side order rule hint.
    expect(moveOrderRuleHint(draft, policy.key, -1)).toBe(ORDER_BEFORE_MFA_RULE_MESSAGE);
    const violated = moveStepByOffset(draft, policy.key, -1);
    const issues = mergeOnboardingIssues(violated, []);
    expect(issues.some((i) => i.code === "STEP_BEFORE_MFA_FORBIDDEN")).toBe(true);

    // MFA option is disabled once one MFA step is present.
    const palette = stepPaletteAvailability(draft);
    expect(palette.find((p) => p.type === "mfa")?.disabled).toBe(true);

    // Automation cap (10).
    let withAutomations = emptyOnboardingDraft();
    for (let i = 0; i < ONBOARDING_MAX_AUTOMATION_STEPS; i += 1) {
      withAutomations = insertStepAt(
        withAutomations,
        createDraftStep("automation", withAutomations.steps),
      );
    }
    expect(
      stepPaletteAvailability(withAutomations).find((p) => p.type === "automation")?.disabled,
    ).toBe(true);

    // Total step cap (20).
    let full = withAutomations;
    while (full.steps.length < ONBOARDING_MAX_STEPS) {
      full = insertStepAt(full, createDraftStep("info", full.steps));
    }
    expect(stepPaletteAvailability(full).every((p) => p.disabled)).toBe(true);
  });

  it("normalises ONBOARDING_DRAFT_INVALID server error details in both object and parallel-array forms", () => {
    const fromParallel = extractServerOnboardingIssues({
      issues: ["Policy missing."],
      issuePaths: ["steps.0.policyPublicId"],
      issueCodes: ["POLICY_UNAVAILABLE"],
    });
    expect(fromParallel).toEqual([
      {
        severity: "error",
        code: "POLICY_UNAVAILABLE",
        path: "steps.0.policyPublicId",
        message: "Policy missing.",
      },
    ]);

    const fromObjects = extractServerOnboardingIssues({
      issues: [
        {
          severity: "warning",
          code: "DUPLICATE_POLICY_STEP",
          path: "steps.1.policyPublicId",
          message: "Duplicate policy.",
        },
      ],
    });
    expect(fromObjects).toEqual([
      {
        severity: "warning",
        code: "DUPLICATE_POLICY_STEP",
        path: "steps.1.policyPublicId",
        message: "Duplicate policy.",
      },
    ]);
  });

  it("registers /admin/onboarding route and Operations -> Welcome wizard nav item", () => {
    const adminRoute = onboardingFeature.routes.find((r) => r.path === "/admin/onboarding");
    expect(adminRoute).toMatchObject({
      path: "/admin/onboarding",
      title: "Welcome wizard",
      access: "admin",
      capability: "onboarding.manage",
    });
    expect(onboardingFeature.nav).toEqual([
      expect.objectContaining({
        label: "Welcome wizard",
        href: "/admin/onboarding",
        area: "console",
        group: "Operations",
        access: "admin",
        capability: "onboarding.manage",
        order: 21,
      }),
    ]);
  });
});

describe("OnboardingAdminPage", () => {
  beforeEach(() => {
    for (const key of Object.keys(handlers)) delete handlers[key];
    fetchMock.mockReset();

    handlers["onboarding.admin.get"] = () => makeBaseAdminGet();
    handlers["onboarding.admin.policyOptions"] = () => ({ choices: POLICY_CHOICES });
    handlers["onboarding.admin.listVersions"] = () => ({ versions: [] });
    handlers["onboarding.admin.saveDraft"] = (input) => {
      const typed = input as { expectedVersion: number };
      return {
        rowVersion: typed.expectedVersion + 1,
        updatedAt: SYNTH_DATE,
        issues: [],
        publishable: true,
        automationsGloballyEnabled: true,
      };
    };
  });

  it("shows the blank canvas, automation-off banner, multi-tick policy picker, and saves draft", async () => {
    handlers["onboarding.admin.get"] = () =>
      makeBaseAdminGet({ automationsGloballyEnabled: false });

    let savedPayload: unknown = null;
    handlers["onboarding.admin.saveDraft"] = (input) => {
      savedPayload = input;
      return {
        rowVersion: 2,
        updatedAt: SYNTH_DATE,
        issues: [],
        publishable: true,
        automationsGloballyEnabled: false,
      };
    };

    renderUi(
      <main id="main">
        <OnboardingAdminPage />
      </main>,
    );

    expect(await screen.findByLabelText(/Welcome title/i)).toHaveValue("Welcome to ReadyPackets");
    expect(screen.getByRole("heading", { level: 1, name: "Welcome wizard" })).toBeVisible();
    expect(screen.getByTestId("onboarding-automations-off-banner")).toBeVisible();
    expect(screen.getByRole("link", { name: /Settings → Automations/i })).toHaveAttribute(
      "href",
      "/admin/automations",
    );

    // Publish is initially disabled because the blank canvas has 0 customer-visible steps.
    expect(screen.getByTestId("onboarding-publish-button")).toBeDisabled();

    // Add an Information slide and a Two-step verification step.
    await userEvent.click(screen.getByTestId("add-step-info"));
    await userEvent.click(screen.getByTestId("add-step-mfa"));

    // Select the pre-MFA information slide and verify the updated plain-words hint.
    await userEvent.click(screen.getByRole("tab", { name: /Steps/i }));
    expect(
      screen.getByText(
        "This slide is shown before two-step verification is set up, so links appear as plain text. Customers who already have two-step verification see it right after they sign in.",
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("tab", { name: "Canvas" }));

    // Open the multi-tick Policy picker and tick both published policies at once.
    await userEvent.click(screen.getByTestId("add-step-policy"));
    const dialog = await screen.findByRole("dialog", { name: "Add Policy Centre steps" });
    expect(within(dialog).getByRole("link", { name: /Open the Policy Centre/i })).toHaveAttribute(
      "href",
      "/admin/policies",
    );
    await userEvent.click(within(dialog).getByLabelText(/Terms of Service \(version 1\.0\)/i));
    await userEvent.click(within(dialog).getByLabelText(/Refund Policy \(version 2\.0\)/i));
    await userEvent.click(within(dialog).getByTestId("policy-picker-confirm"));

    // Save draft and verify all 4 steps were persisted in order.
    await userEvent.click(screen.getByTestId("onboarding-save-draft"));
    await waitFor(() => expect(savedPayload).not.toBeNull());
    const payload = savedPayload as {
      expectedVersion: number;
      definition: { steps: { type: string; policyPublicId?: string; signatureMode?: string }[] };
    };
    expect(payload.expectedVersion).toBe(1);
    expect(payload.definition.steps.map((s) => s.type)).toEqual([
      "info",
      "mfa",
      "policy",
      "policy",
    ]);
    expect(payload.definition.steps[2]).toMatchObject({
      policyPublicId: POLICY_TOS_ID,
      signatureMode: "checkbox",
    });
    expect(payload.definition.steps[3]).toMatchObject({
      policyPublicId: POLICY_REFUND_ID,
      signatureMode: "typed_name",
    });
  });

  it("creates a custom acceptance policy with markdown file import via compliance.policies.admin.createCustomAcceptance", async () => {
    let createdInput: unknown = null;
    handlers["compliance.policies.admin.createCustomAcceptance"] = (input) => {
      createdInput = input;
      return {
        documentPublicId: POLICY_CUSTOM_ID,
        slug: "welcome-conduct-note",
        title: "Welcome Conduct Note",
        kind: "custom_acceptance",
        requiresTypedSignature: true,
        versionPublicId: "01JEC000000000000000000103",
        versionNumber: 1,
        versionLabel: "1.0",
        contentFormat: "safe_markdown",
        contentHash: "c".repeat(64),
        effectiveAt: SYNTH_DATE,
        publishedAt: SYNTH_DATE,
      };
    };

    renderUi(
      <main id="main">
        <OnboardingAdminPage />
      </main>,
    );
    await screen.findByLabelText(/Welcome title/i);

    // With zero existing custom_acceptance choices, adding Custom acceptance opens the dialog immediately.
    await userEvent.click(screen.getByTestId("add-step-custom_acceptance"));
    const dialog = await screen.findByRole("dialog", { name: "Create custom acceptance" });

    // Import button places its format/size hint on its own muted block line under the button.
    const importButton = within(dialog).getByRole("button", { name: "Import from file" });
    const importHintId = importButton.getAttribute("aria-describedby");
    expect(importHintId).toBeTruthy();
    const importHint = dialog.querySelector(`#${CSS.escape(importHintId ?? "")}`);
    expect(importHint).toHaveTextContent(
      /Supports \.docx, \.md, and \.pdf \(up to 10 MB; PDF imports text only\)\./i,
    );
    expect(importHint?.parentElement?.parentElement?.className).toContain(
      "[&>div:first-child]:flex-col",
    );
    expect(importHint?.parentElement?.parentElement?.className).toContain(
      "[&>div:first-child>span]:block",
    );

    const fileInput = within(dialog).getByTestId("document-import-file-input");
    const mdFile = new File(
      ["# Conduct\n\nTreat packet reviewers respectfully."],
      "Welcome Conduct Note.md",
      { type: "text/markdown" },
    );
    fireEvent.change(fileInput, { target: { files: [mdFile] } });

    await waitFor(() =>
      expect(within(dialog).getByLabelText(/Policy title/i)).toHaveValue("Welcome Conduct Note"),
    );
    await userEvent.click(
      within(dialog).getByLabelText("Require customers to type their full name"),
    );

    await expectNoAxeViolations(dialog);
    await userEvent.click(within(dialog).getByTestId("create-custom-acceptance-submit"));

    await waitFor(() => expect(createdInput).not.toBeNull());
    expect(createdInput).toMatchObject({
      title: "Welcome Conduct Note",
      contentFormat: "safe_markdown",
      requiresTypedSignature: true,
    });

    // Newly created custom acceptance is selected in the step inspector.
    expect(
      await screen.findByRole("heading", { name: /Step 1: Welcome Conduct Note/i }),
    ).toBeVisible();
  });

  it("runs inert desktop/phone Preview using WelcomeSlideContent (plain links before MFA) and PolicyStepReviewForm", async () => {
    const previewData: OnboardingPreviewResult = {
      welcomeTitle: "Welcome to ReadyPackets",
      audience: "all_customers",
      automationsGloballyEnabled: true,
      issues: [],
      publishable: true,
      screens: [
        {
          stepNumber: 1,
          totalSteps: 2,
          stepKey: "slide_1",
          linksAsText: true,
          canGoBack: false,
          screen: {
            type: "info",
            title: "Before we start",
            body: "Read our [Help Guide](https://example.com/help) before verification.",
            highlights: ["Two-step security", "Fast packet access"],
            buttonLabel: "Next step",
          },
        },
        {
          stepNumber: 2,
          totalSteps: 2,
          stepKey: "policy_tos",
          linksAsText: false,
          canGoBack: true,
          screen: {
            type: "policy",
            available: true,
            policyPublicId: POLICY_TOS_ID,
            versionPublicId: "01JEC000000000000000000101",
            versionNumber: 1,
            versionLabel: "1.0",
            title: "Terms of Service",
            bodyText: "Synthetic terms text for Zeus Greene.",
            contentFormat: "plain_text",
            effectiveSignatureMode: "typed_name",
            onDecline: "end_session",
          },
        },
      ],
      automations: [
        {
          stepKey: "automation_1",
          afterScreenStepKey: "policy_tos",
          valid: true,
          engineEnabled: true,
          issues: [],
          plannedSteps: [
            {
              stepIndex: 0,
              stepKey: "send_welcome",
              actionKey: "notification.send_in_app",
              wouldRun: true,
              previewSummary: "Send in-app welcome notification to the customer",
            },
          ],
        },
      ],
    };

    handlers["onboarding.admin.preview"] = () => previewData;

    renderUi(
      <main id="main">
        <OnboardingAdminPage />
      </main>,
    );
    await screen.findByLabelText(/Welcome title/i);

    await userEvent.click(screen.getByTestId("onboarding-preview-button"));
    const dialog = await screen.findByRole("dialog", { name: "Preview welcome wizard" });

    // Pre-MFA slide renders markdown links as plain label text (`Read our Help Guide before verification.`), not an <a>.
    expect(
      await within(dialog).findByText("Read our Help Guide before verification."),
    ).toBeVisible();
    expect(within(dialog).queryByRole("link", { name: "Help Guide" })).toBeNull();

    // Switch viewport width to Phone (360 px container).
    await userEvent.click(within(dialog).getByRole("radio", { name: "Phone" }));
    expect(within(dialog).getByTestId("onboarding-preview-frame")).toHaveAttribute(
      "data-viewport",
      "phone",
    );

    // Advance to the Policy screen rendered by PolicyStepReviewForm.
    await userEvent.click(within(dialog).getByRole("button", { name: "Next step" }));
    expect(
      await within(dialog).findByText("Synthetic terms text for Zeus Greene."),
    ).toBeVisible();
    expect(
      within(dialog).getByText("Enter your name as shown on your account: Zeus Greene."),
    ).toBeVisible();

    // Declining in preview shows an inert explanation and never ends the admin session.
    await userEvent.click(within(dialog).getByRole("button", { name: "Decline" }));
    expect(
      await within(dialog).findByText(/Preview only: declining this step/i),
    ).toBeVisible();

    // Dry-run automation summary is shown.
    expect(
      within(dialog).getByText("Send in-app welcome notification to the customer"),
    ).toBeVisible();
  });

  it("publishes with changeSummary and Ask again, toggles Enabled, and copies a version back to draft", async () => {
    const populatedDef = insertStepAt(
      emptyOnboardingDraft(),
      createDraftStep("info", [], { title: "Welcome to your portal" }),
    );

    handlers["onboarding.admin.get"] = () =>
      makeBaseAdminGet({
        head: {
          enabled: false,
          firstEnabledAt: null,
          rowVersion: 3,
          lastRequireRepeatVersion: 0,
          currentVersion: {
            versionPublicId: VERSION_1_ID,
            versionNumber: 1,
            welcomeTitle: "Welcome to ReadyPackets",
            audience: "all_customers",
            definitionSha256: "d".repeat(64),
            changeSummary: "Initial launch",
            requireRepeat: false,
            publishedAt: SYNTH_DATE,
          },
        },
        draft: {
          definition: populatedDef,
          layout: null,
          baseVersionNumber: 1,
          rowVersion: 4,
          updatedAt: SYNTH_DATE,
          issues: [],
          publishable: true,
        },
      });

    let publishInput: unknown = null;
    handlers["onboarding.admin.publish"] = (input) => {
      publishInput = input;
      return {
        versionPublicId: "01JEC000000000000000000020",
        versionNumber: 2,
        definitionSha256: "e".repeat(64),
        publishedAt: SYNTH_DATE,
        headRowVersion: 4,
        draftRowVersion: 5,
        automationsGloballyEnabled: true,
        warnings: [],
      };
    };

    let enabledInput: unknown = null;
    handlers["onboarding.admin.setEnabled"] = (input) => {
      enabledInput = input;
      const typed = input as { enabled: boolean; expectedHeadVersion: number };
      return {
        enabled: typed.enabled,
        firstEnabledAt: SYNTH_DATE,
        rowVersion: typed.expectedHeadVersion + 1,
        automationsGloballyEnabled: true,
      };
    };

    const versionRows: OnboardingVersionListItem[] = [
      {
        versionPublicId: VERSION_1_ID,
        versionNumber: 1,
        welcomeTitle: "Welcome to ReadyPackets",
        audience: "all_customers",
        definitionSha256: "d".repeat(64),
        changeSummary: "Initial launch",
        requireRepeat: true,
        publishedAt: SYNTH_DATE,
        isActive: true,
        counts: { started: 12, inProgress: 2, completed: 9, declined: 1 },
      },
    ];
    handlers["onboarding.admin.listVersions"] = () => ({ versions: versionRows });

    let resetInput: unknown = null;
    handlers["onboarding.admin.resetDraft"] = (input) => {
      resetInput = input;
      return {
        definition: populatedDef,
        layout: null,
        baseVersionNumber: 1,
        rowVersion: 6,
        updatedAt: SYNTH_DATE,
        issues: [],
        publishable: true,
        automationsGloballyEnabled: true,
      };
    };

    renderUi(
      <main id="main">
        <OnboardingAdminPage />
      </main>,
    );
    await screen.findByLabelText(/Welcome title/i);

    // Open Publish dialog, tick "Ask customers who already finished to go through it again", and publish.
    await userEvent.click(screen.getByTestId("onboarding-publish-button"));
    const pubDialog = await screen.findByRole("dialog", {
      name: "Publish welcome wizard version",
    });
    await userEvent.type(
      within(pubDialog).getByLabelText(/Change summary/i),
      "Updated welcome guidance",
    );
    await userEvent.click(
      within(pubDialog).getByLabelText(
        "Ask customers who already finished to go through it again",
      ),
    );
    await userEvent.click(within(pubDialog).getByTestId("publish-onboarding-confirm"));

    await waitFor(() => expect(publishInput).not.toBeNull());
    expect(publishInput).toEqual({
      expectedDraftVersion: 4,
      changeSummary: "Updated welcome guidance",
      requireRepeat: true,
    });
    expect(
      await screen.findByTestId("onboarding-published-confirmation"),
    ).toHaveTextContent(/Version 2/i);
    await userEvent.click(screen.getByRole("button", { name: "Done" }));

    // Toggle Enabled switch ON: opens confirmation dialog with Cancel focused first.
    await userEvent.click(screen.getByRole("switch", { name: "Enabled" }));
    const confirmEnable = await screen.findByRole("alertdialog", {
      name: "Turn on the welcome wizard?",
    });
    expect(
      within(confirmEnable).getByText(
        "Customers in the chosen audience will be asked to go through version 2 at their next sign-in.",
      ),
    ).toBeVisible();
    expect(within(confirmEnable).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.click(within(confirmEnable).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(enabledInput).not.toBeNull());
    expect(enabledInput).toEqual({
      enabled: true,
      expectedHeadVersion: 4,
    });

    // Turning Enabled OFF needs no confirmation dialog.
    enabledInput = null;
    await userEvent.click(screen.getByRole("switch", { name: "Enabled" }));
    expect(
      screen.queryByRole("alertdialog", { name: "Turn on the welcome wizard?" }),
    ).toBeNull();
    await waitFor(() => expect(enabledInput).not.toBeNull());
    expect(enabledInput).toEqual({
      enabled: false,
      expectedHeadVersion: 5,
    });

    // Switch to Versions tab and copy Version 1 back to draft.
    await userEvent.click(screen.getByRole("tab", { name: "Versions" }));
    const versionsTable = await screen.findByRole("table");
    expect(within(versionsTable).getByText("Initial launch")).toBeVisible();
    expect(within(versionsTable).getByText("Ask again")).toBeVisible();
    await userEvent.click(
      within(versionsTable).getByRole("button", { name: "Copy version 1 to draft" }),
    );
    const confirmCopy = await screen.findByRole("alertdialog", {
      name: "Copy version 1 to draft?",
    });
    await userEvent.click(within(confirmCopy).getByRole("button", { name: "Copy to draft" }));

    await waitFor(() => expect(resetInput).not.toBeNull());
    expect(resetInput).toMatchObject({
      fromVersionPublicId: VERSION_1_ID,
    });
  });

  it("shows empty automation step error once via OnboardingStepActionsSlot (not duplicated in inspector)", async () => {
    handlers["automations.catalogue"] = () => ({
      globallyEnabled: true,
      limits: {
        globalRunsPerMinute: 60,
        defaultPerAutomationRunsPerHour: 30,
        maxPerAutomationRunsPerHour: 600,
        maxActionsPerAutomation: 10,
        maxConditionGroups: 10,
        maxConditionsPerGroup: 20,
        minScheduleMinutes: 15,
        maxScheduleMinutes: 10080,
        maxActiveSchedules: 50,
      },
      triggers: [],
      actions: [
        {
          key: "notification.send_in_app",
          label: "Send in-app notification",
          description: "Sends a portal notification.",
          category: "Messaging",
          owner: "engagement",
          configFields: [],
          requiresOrderContext: false,
        },
      ],
    });

    renderUi(
      <main id="main">
        <OnboardingAdminPage />
      </main>,
    );
    await screen.findByLabelText(/Welcome title/i);

    await userEvent.click(screen.getByTestId("add-step-automation"));
    const slot = await screen.findByTestId("onb-step-automation_1-slot");
    expect(
      within(slot).getAllByText("Add at least one action to this automation step."),
    ).toHaveLength(1);

    // Inspector section + page summary together have 2 occurrences total (1 in page summary list, 1 in slot — never 2 stacked in inspector).
    expect(
      screen.getAllByText("Add at least one action to this automation step."),
    ).toHaveLength(2);
  });

  it("keeps the automations-off warning visible after turning the wizard off", async () => {
    const populatedDef = insertStepAt(
      emptyOnboardingDraft(),
      createDraftStep("info", [], { title: "Welcome slide" }),
    );
    handlers["onboarding.admin.get"] = () =>
      makeBaseAdminGet({
        automationsGloballyEnabled: false,
        head: {
          enabled: true,
          firstEnabledAt: SYNTH_DATE,
          rowVersion: 3,
          lastRequireRepeatVersion: 0,
          currentVersion: {
            versionPublicId: VERSION_1_ID,
            versionNumber: 1,
            welcomeTitle: "Welcome to ReadyPackets",
            audience: "all_customers",
            definitionSha256: "d".repeat(64),
            changeSummary: "Initial launch",
            requireRepeat: false,
            publishedAt: SYNTH_DATE,
          },
        },
        draft: {
          definition: populatedDef,
          layout: null,
          baseVersionNumber: 1,
          rowVersion: 2,
          updatedAt: SYNTH_DATE,
          issues: [],
          publishable: true,
        },
      });

    let disableCalled = false;
    handlers["onboarding.admin.setEnabled"] = () => {
      disableCalled = true;
      // Server returns hardcoded `automationsGloballyEnabled: true` on `enabled: false` so disable never blocks on automations port.
      return {
        enabled: false,
        firstEnabledAt: SYNTH_DATE,
        rowVersion: 4,
        automationsGloballyEnabled: true,
      };
    };

    renderUi(
      <main id="main">
        <OnboardingAdminPage />
      </main>,
    );
    await screen.findByLabelText(/Welcome title/i);

    expect(screen.getByTestId("onboarding-automations-off-banner")).toBeVisible();
    const enabledSwitch = screen.getByRole("switch", { name: "Enabled" });
    expect(enabledSwitch).toHaveAttribute("aria-checked", "true");

    await userEvent.click(enabledSwitch);
    await waitFor(() => expect(disableCalled).toBe(true));
    await waitFor(() => expect(enabledSwitch).toHaveAttribute("aria-checked", "false"));

    expect(screen.getByTestId("onboarding-automations-off-banner")).toBeVisible();
  });

  pageA11y("welcome wizard admin builder", async () => {
    document.title = "Welcome wizard · ReadyPackets";
    renderUi(
      <main id="main">
        <OnboardingAdminPage />
      </main>,
    );
    await screen.findByLabelText(/Welcome title/i);
  });
});
