import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type * as trpcModule from "@/lib/trpc";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import OrderDetailPage from "../pages/OrderDetailPage";
import {
  derivedPhaseActionHint,
  derivedPhaseActionLabel,
  finalPhaseAction,
  openPhaseLabel,
  type WizardWorkspace,
} from "../stages/wizardModel";
import { PhaseWizard } from "../stages/PhaseWizard";
import {
  CustomerOrderWorkspace,
  resetCustomerWorkspaceNavigationState,
} from "./CustomerOrderWorkspace";
import { OrderNextActionBanner, resolveOrderCustomerActionState } from "./OrderNextActionBanner";
import { PROJECT_TEAM_ALLOWED_PROPS, ProjectTeamCard } from "./ProjectTeamCard";

const { handlers, calls } = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => unknown>(),
  calls: [] as { path: string; input: unknown }[],
}));

function proxy(path: string[]): unknown {
  const key = path.join(".");
  const run = async (input: unknown) => {
    calls.push({ path: key, input });
    const handler = handlers.get(key);
    if (!handler) throw new Error(`no handler for ${key}`);
    return handler(input);
  };
  const api = {
    queryOptions: (input: unknown, opts: Record<string, unknown> = {}) => ({ queryKey: [key, input], queryFn: () => run(input), ...opts }),
    infiniteQueryOptions: (input: unknown, opts: Record<string, unknown> = {}) => ({
      queryKey: [key, input, "infinite"],
      queryFn: ({ pageParam }: { pageParam: unknown }) => run({ ...(input as object), cursor: pageParam ?? undefined }),
      initialPageParam: null,
      ...opts,
    }),
    mutationOptions: (opts: Record<string, unknown> = {}) => ({ mutationFn: run, ...opts }),
    queryKey: (input?: unknown) => (input === undefined ? [key] : [key, input]),
    pathKey: () => [key],
  };
  return new Proxy(api, { get: (target, prop: string) => (prop in target ? target[prop as keyof typeof api] : proxy([...path, prop])) });
}

vi.mock("@/lib/trpc", async (original) => ({
  ...(await original<typeof trpcModule>()),
  useTRPC: () => proxy([]),
  useTRPCClient: () => proxy([]),
}));

const ORDER_ID = "01JTESTORDER00000000000099";
const now = "2026-12-25T10:00:00.000Z";

function baseOrder(overrides: Record<string, unknown> = {}) {
  return {
    publicId: ORDER_ID,
    reference: "RP-2026-000099",
    projectName: "Synthetic Workspace Order",
    statusKey: "in_progress",
    statusLabel: "In progress",
    statusTone: "info" as const,
    statusColor: "teal",
    statusKind: "active",
    lockState: "none",
    version: 2,
    accessRole: "owner",
    canShare: true,
    canAddPackets: false,
    origin: "portal",
    createdAt: now,
    submittedAt: now,
    updatedAt: now,
    currency: "USD",
    subtotalMinor: 10000,
    discountMinor: 0,
    discountLabel: null,
    totalMinor: 10000,
    customerOrderAction: "continue" as const,
    lineItems: [
      {
        publicId: "01JITEM000000000000000001",
        name: "Synthetic Packet",
        description: "Test packet",
        quantity: 1,
        unitPriceMinor: 10000,
        lineTotalMinor: 10000,
        currency: "USD",
        tier: null,
        outcome: null,
        timeline: null,
        deliverables: [],
      },
    ],
    transitions: [],
    notes: [],
    history: [],
    group: null,
    console: null,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<WizardWorkspace> = {}): WizardWorkspace {
  return {
    orderId: ORDER_ID,
    derived: false,
    workflowVersionId: "wf_1",
    progress: { percent: 50, canceled: false, currentIndex: 1, total: 2, currentLabel: "Phase 1 intake" },
    currentStageKey: "intake",
    next: { number: 2, label: "Team Review", opensImmediately: false },
    customerAcknowledgementsPending: 0,
    stages: [
      {
        key: "done_phase",
        index: 0,
        customerLabel: "Initial Setup",
        state: "accepted",
        completed: true,
        viewable: true,
        waitingOn: null,
        decisionMessage: null,
        futureReason: null,
        canNext: false,
        canSubmit: false,
        progression: "submit_lock",
        contentMarkdown: null,
        actions: { answerQuestions: false, uploadDocuments: false, uploadAudio: false, teamFileReview: false },
        acknowledgement: { policy: "none", source: "none", message: null, textSha256: null, policyDocument: null, evidence: null },
      },
      {
        key: "intake",
        index: 1,
        customerLabel: "Phase 1 intake",
        state: "open",
        completed: false,
        viewable: true,
        waitingOn: null,
        decisionMessage: null,
        futureReason: null,
        canNext: false,
        canSubmit: true,
        progression: "submit_lock",
        contentMarkdown: null,
        actions: { answerQuestions: false, uploadDocuments: false, uploadAudio: false, teamFileReview: false },
        acknowledgement: { policy: "none", source: "none", message: null, textSha256: null, policyDocument: null, evidence: null },
      },
    ],
    ...overrides,
  } as unknown as WizardWorkspace;
}

describe("Increment 28 Slice 3 — phase-name action wording (O3, N-28t, N-28u, N-28v)", () => {
  it("covers every row of §3.1 item 5 for 'Phase 1 intake' at index 1 with zero /phase 2/i text", () => {
    const label = "Phase 1 intake";

    // Last phase (next === null)
    const last = finalPhaseAction(label, null);
    expect(last).toEqual({ label: "Submit Phase 1 intake", hint: "This completes your order." });

    // Next opens immediately, !canSubmit
    const immContinue = finalPhaseAction(label, { number: 2, label: "Team Review", opensImmediately: true }, { canSubmit: false });
    expect(immContinue).toEqual({ label: "Continue to the next phase", hint: null });

    // Next opens immediately, canSubmit: true
    const immSubmit = finalPhaseAction(label, { number: 2, label: "Team Review", opensImmediately: true }, { canSubmit: true });
    expect(immSubmit).toEqual({ label: "Submit Phase 1 intake", hint: null });

    // Next opens after team review with workspace.next.label
    const reviewWithLabel = finalPhaseAction(label, { number: 2, label: "Team Review", opensImmediately: false }, { canSubmit: true });
    expect(reviewWithLabel).toEqual({
      label: "Submit Phase 1 intake",
      hint: "Team Review opens after our team has reviewed this phase.",
    });

    // Next opens after team review with blank workspace.next.label fallback
    const reviewBlankLabel = finalPhaseAction(label, { number: 2, label: "   ", opensImmediately: false }, { canSubmit: true });
    expect(reviewBlankLabel).toEqual({
      label: "Submit Phase 1 intake",
      hint: "The next phase opens after our team has reviewed this phase.",
    });

    // Derived format 1/2 forward cases
    expect(derivedPhaseActionLabel("Finish order", true, label, { forward: true, forwardWording: "continue" })).toBe("Continue to the next phase");
    expect(derivedPhaseActionLabel("Finish order", true, label, { forward: true, forwardWording: "submit" })).toBe("Submit Phase 1 intake");
    expect(derivedPhaseActionLabel("Finish order", false, label, { forward: true, forwardWording: "complete" })).toBe("Submit Phase 1 intake");
    expect(derivedPhaseActionHint({ forward: true, forwardWording: "complete" })).toBe("This completes your order.");

    // Derived !forward with and without admin-written label
    expect(derivedPhaseActionLabel("Send to reviewer", true, label)).toBe("Send to reviewer");
    expect(derivedPhaseActionLabel(null, true, label)).toBe("Continue to the next phase");
    expect(derivedPhaseActionLabel(null, false, label)).toBe("Submit Phase 1 intake");

    // openPhaseLabel (N-28v): fixed verb + current phase's customerLabel
    expect(openPhaseLabel(label)).toBe("Open Phase 1 intake");

    // Zero /phase 2/i anywhere
    const allStrings = [
      last.label, last.hint ?? "",
      immContinue.label, immSubmit.label,
      reviewWithLabel.label, reviewWithLabel.hint ?? "",
      reviewBlankLabel.label, reviewBlankLabel.hint ?? "",
      openPhaseLabel(label),
    ];
    for (const text of allStrings) {
      expect(text).not.toMatch(/phase 2/i);
    }
  });

  it("N-28u & N-28v: wraps an 80-character phase name across buttons and dialog title at 320px without truncation", async () => {
    const longPhaseName = "Comprehensive Compliance Intake Documentation Verification And Submission Review";
    expect(longPhaseName.length).toBeGreaterThanOrEqual(80);
    const base = makeWorkspace();
    const ws: WizardWorkspace = {
      ...base,
      stages: [
        { ...base.stages[0]!, key: "done_phase", customerLabel: "Initial Setup" },
        { ...base.stages[1]!, key: "intake", customerLabel: longPhaseName },
      ],
    };
    const user = userEvent.setup();
    renderUi(
      <div style={{ width: "320px" }}>
        <PhaseWizard
          workspace={ws}
          busy={false}
          error={null}
          onNext={async () => undefined}
          onSubmit={async () => undefined}
          renderAction={() => null}
        />
      </div>,
    );

    const submitBtn = screen.getByRole("button", { name: `Submit ${longPhaseName}` });
    expect(submitBtn.className).toContain("min-h-11");
    expect(submitBtn.className).toContain("whitespace-normal");
    expect(submitBtn.className).toContain("break-words");
    expect(submitBtn.className).not.toContain("truncate");

    // Confirmation dialog exposes full text as accessible name
    await user.click(submitBtn);
    const dialog = await screen.findByRole("dialog", { name: `Submit ${longPhaseName}?` });
    const confirmBtn = within(dialog).getByRole("button", { name: `Submit ${longPhaseName}` });
    expect(confirmBtn.className).toContain("min-h-11");
    expect(confirmBtn.className).toContain("whitespace-normal");
    expect(confirmBtn.className).toContain("break-words");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    // N-28v: viewing the completed phase shows "Open <currentStage.customerLabel>", NOT the viewed phase name.
    await user.click(screen.getByRole("button", { name: /Initial Setup/i }));
    const openCurrentBtn = await screen.findByRole("button", { name: `Open ${longPhaseName}` });
    expect(openCurrentBtn.className).toContain("min-h-11");
    expect(openCurrentBtn.className).toContain("whitespace-normal");
    expect(openCurrentBtn.className).toContain("break-words");
    expect(openCurrentBtn.textContent).not.toMatch(/Initial Setup|phase 2/i);
  });
});

describe("Increment 28 Slice 3 — ProjectTeamCard strict zero-staff-PII (§7.2)", () => {
  it("accepts only the 4 allowlisted props and renders public support text as inert plain text", async () => {
    expect([...PROJECT_TEAM_ALLOWED_PROPS].sort()).toEqual([
      "accessRole",
      "orderPublicId",
      "orderReference",
      "supportText",
    ]);

    // Compile-time guard: passing a 5th prop must be rejected by TypeScript.
    const compileCheck = () => (
      <ProjectTeamCard
        orderPublicId={ORDER_ID}
        orderReference="RP-2026-000099"
        accessRole="owner"
        supportText="Call desk <img src=x onerror=alert(1)>"
        // @ts-expect-error §7.2: 5th prop (staff PII) must fail typecheck
        coordinatorEmail="staff@example.test"
      />
    );
    expect(typeof compileCheck).toBe("function");

    const { container } = renderUi(
      <ProjectTeamCard
        orderPublicId={ORDER_ID}
        orderReference="RP-2026-000099"
        accessRole="owner"
        supportText="Support hours 9-5 <script>alert(1)</script>"
      />,
    );

    expect(screen.getByRole("heading", { name: "ReadyPackets team" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Message team" })).toHaveAttribute("href", `/orders/${ORDER_ID}/messages`);
    expect(screen.getByRole("link", { name: "Open a support ticket" })).toHaveAttribute("href", "/support/new");
    expect(screen.getByText("Support hours 9-5 <script>alert(1)</script>")).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByText("RP-2026-000099")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});

describe("Increment 28 Slice 3 — CustomerOrderWorkspace (E4, E5, E7, N-28c, N-28e, N-28w)", () => {
  beforeEach(() => {
    handlers.clear();
    calls.length = 0;
  });

  const renderWorkspace = (path: string) =>
    renderUi(
      <>
        <Route path="/orders/:orderId">
          <OrderDetailPage />
        </Route>
        <Route path="/orders/:orderId/:tab">
          <OrderDetailPage />
        </Route>
      </>,
      {
        path,
        api: fakeAuthApi({
          presentation: async () => ({
            slides: [],
            slideshow: { autoAdvance: false, intervalSeconds: 8 },
            supportText: "Mon-Fri 9am-5pm EST",
            announcement: null,
            preview: false,
          }),
        }),
      },
    );

  it("renders 6 always-visible tabs, E4 mobile shortcuts, E5 single lifted workspace query, N-28c unknown-tab fallback, and passes axe", async () => {
    handlers.set("orders.get", () => baseOrder());
    handlers.set("orders.stages.workspace", () => makeWorkspace());
    handlers.set("orders.requirements.forOrder", () => ({
      uploads: [],
      acknowledgements: [],
      approvals: [],
      tasks: [],
      locked: false,
    }));
    handlers.set("files.list", () => ({ items: [], nextCursor: null, policy: { maxBytes: 1000, allowedExtensions: [] }, slots: [] }));

    const user = userEvent.setup();
    const { container } = renderWorkspace(`/orders/${ORDER_ID}/bogus_tab_probe`);

    expect(await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" })).toBeInTheDocument();
    // Wait for lifted orders.stages.workspace to settle.
    expect(await screen.findByText("Action needed")).toBeInTheDocument();
    // N-28c: unknown :tab falls back silently to Overview and is never reflected.
    expect(container.textContent).not.toContain("bogus_tab_probe");

    // 6 always-visible tabs (no "Order details" toggle button).
    expect(screen.queryByRole("button", { name: "Order details" })).not.toBeInTheDocument();
    const tablist = screen.getByRole("tablist", { name: "Order sections" });
    const tabNames = within(tablist).getAllByRole("tab").map((el) => el.textContent?.trim());
    expect(tabNames).toEqual([
      "Overview",
      "Your tasks, Action needed",
      "Files",
      "Messages",
      "Questions & answers",
      "Activity",
    ]);

    // E4: compact mobile shortcuts row directly below tabs.
    const mobileShortcuts = screen.getByRole("navigation", { name: "Order billing and sharing" });
    expect(within(mobileShortcuts).getByRole("link", { name: "Invoices" })).toHaveAttribute("href", `/orders/${ORDER_ID}/invoices`);
    expect(within(mobileShortcuts).getByRole("link", { name: "Sharing" })).toHaveAttribute("href", `/orders/${ORDER_ID}/sharing`);

    // Next-action banner on Overview routes directly to /tasks.
    expect(screen.getByRole("link", { name: "Continue order" })).toHaveAttribute("href", `/orders/${ORDER_ID}/tasks`);

    // E5: Switching to Your tasks reuses the single lifted workspace query (never fires a 2nd workspace request).
    await user.click(within(tablist).getByRole("tab", { name: /Your tasks/i }));
    await screen.findByRole("button", { name: "Submit Phase 1 intake" });
    const workspaceCalls = calls.filter((c) => c.path === "orders.stages.workspace");
    expect(workspaceCalls.length).toBe(1);

    // E7: zero procedures outside §7.1's Order Workspace allowlist, and
    // compliance.invoices.listForOrder is never queried unless waitingOn === "payment".
    expect(calls.some((c) => c.path === "compliance.invoices.listForOrder")).toBe(false);
    const allowed = new Set([
      "orders.get",
      "orders.stages.workspace",
      "orders.requirements.forOrder",
      "files.list",
      "files.archives.list",
      "compliance.acceptance.forOrder",
      "compliance.invoices.listForOrder",
      "engagement.messages.unreadSummary",
      "engagement.messages.listByOrder",
    ]);
    expect(calls.map((c) => c.path).filter((p) => !allowed.has(p))).toEqual([]);

    await expectNoAxeViolations(container);
  });

  it("N-28w & G3 (LD-28-1): Viewer on real server shape (waitingOn null on payment phase) sees calm read-only state and triggers zero invoices queries", async () => {
    const base = makeWorkspace();
    // Real server shape (stages.ts:455): active is owner-only, so Viewer receives waitingOn: null, canSubmit: false, canNext: false.
    const viewerPaymentWs: WizardWorkspace = {
      ...base,
      stages: [
        {
          ...base.stages[1]!,
          key: "pay_phase",
          index: 0,
          customerLabel: "Payment confirmation",
          waitingOn: null,
          canSubmit: false,
          canNext: false,
        },
      ],
      currentStageKey: "pay_phase",
    };

    handlers.set("orders.get", () => baseOrder({ accessRole: "viewer", canShare: false }));
    handlers.set("orders.stages.workspace", () => viewerPaymentWs);

    // 1. Viewer on /orders/:id/tasks (N-28w)
    const tasksRender = renderWorkspace(`/orders/${ORDER_ID}/tasks`);
    expect(await screen.findByText("View-only access")).toBeInTheDocument();
    expect(screen.getByText(/The person who placed this order completes and submits phases/i)).toBeInTheDocument();
    expect((await screen.findAllByText("Payment confirmation")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Submit|Continue|Pay now/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/couldn't|error|failed/i)).not.toBeInTheDocument();
    await expectNoAxeViolations(tasksRender.container);
    tasksRender.unmount();

    // 2. Viewer on Overview: calm read-only state and ZERO invoices.listForOrder query (LD-28-1)
    const overviewRender = renderWorkspace(`/orders/${ORDER_ID}`);
    expect(await screen.findByText(/You have view-only access to this order/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Pay now" })).not.toBeInTheDocument();
    expect(calls.map((c) => c.path)).not.toContain("compliance.invoices.listForOrder");
    await expectNoAxeViolations(overviewRender.container);
  });

  it("G3 (LD-28-1 defensive): OrderNextActionBanner renders View invoice (never Pay now) if a payment wait ever reaches a Viewer", () => {
    const base = makeWorkspace();
    const defensivePaymentWs: WizardWorkspace = {
      ...base,
      stages: [
        {
          ...base.stages[1]!,
          key: "pay_phase",
          index: 0,
          customerLabel: "Payment confirmation",
          waitingOn: "payment",
          canSubmit: false,
          canNext: false,
        },
      ],
      currentStageKey: "pay_phase",
    };

    const view = renderUi(
      <OrderNextActionBanner
        orderPublicId={ORDER_ID}
        accessRole="viewer"
        statusKind="active"
        workspace={defensivePaymentWs}
        payableInvoice={{ publicId: "01JINV000000000000000001", invoiceNumber: "INV-2026-001" }}
        invoicesLoaded
      />,
      { path: `/orders/${ORDER_ID}` },
    );
    expect(screen.getByRole("link", { name: "View invoice" })).toHaveAttribute("href", "/invoices/01JINV000000000000000001");
    expect(screen.queryByRole("link", { name: "Pay now" })).not.toBeInTheDocument();
    view.unmount();
  });

  it("B3 & C1: Next-action banner focuses #order-wizard-anchor on /tasks; stepper completed phase opens that exact phase; See all files focuses Files", async () => {
    const user = userEvent.setup();
    const ws = makeWorkspace();
    handlers.set("orders.get", () => baseOrder());
    handlers.set("orders.stages.workspace", () => ws);

    const view = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });

    // B3: Activating Next-action banner CTA moves to /tasks and focuses #order-wizard-anchor.
    await user.click(await screen.findByRole("link", { name: "Continue order" }));
    await screen.findByRole("button", { name: "Submit Phase 1 intake" });
    await waitFor(() => {
      expect(document.getElementById("order-wizard-anchor")).toHaveFocus();
    });

    // C1: Clicking completed phase "Initial Setup" in the horizontal stepper opens "Initial Setup" (read-only), not "Phase 1 intake".
    const stepperList = screen.getAllByRole("list", { name: "Order phases" })[0]!;
    const completedStepperBtn = within(stepperList).getByRole("button", { name: /Initial Setup/i });
    await user.click(completedStepperBtn);
    await waitFor(() => {
      expect(screen.getByText(/This phase is complete/i)).toBeInTheDocument();
    });

    view.unmount();

    // B3: On a status_action ("Your decision is needed") phase, clicking "See all files for this order" moves to /files and focuses the Files panel anchor/heading.
    handlers.set("orders.stages.workspace", () =>
      makeWorkspace({
        currentStageKey: "decision_wait",
        stages: [
          {
            ...makeWorkspace().stages[1]!,
            key: "decision_wait",
            index: 0,
            customerLabel: "Approval decision",
            state: "open",
            viewable: true,
            canNext: false,
            canSubmit: false,
            waitingOn: "status_action",
          },
        ],
        progress: { percent: 50, canceled: false, currentIndex: 0, total: 1, currentLabel: "Approval decision" },
      }),
    );
    const filesFocusView = renderWorkspace(`/orders/${ORDER_ID}/tasks`);
    const seeAllFiles = await screen.findByRole("link", { name: "See all files for this order" });
    await user.click(seeAllFiles);
    await waitFor(() => {
      const heading = document.getElementById("order-files-order-files-h");
      const anchor = document.getElementById("order-files-panel-anchor");
      expect(document.activeElement === heading || document.activeElement === anchor).toBe(true);
    });
    filesFocusView.unmount();
  });

  it("B1: renders named 44px links for refund and acceptances whenever contributed to the customer workspace", async () => {
    const order = baseOrder() as unknown as Parameters<typeof CustomerOrderWorkspace>[0]["order"];
    handlers.set("orders.get", () => order);
    handlers.set("orders.stages.workspace", () => makeWorkspace());

    const b1View = renderUi(
      <CustomerOrderWorkspace
        order={order}
        base="/orders"
        tab="overview"
        contributed={
          new Map([
            ["invoices", { key: "invoices", label: "Invoices", content: <div>Invoices panel</div> }],
            ["refund", { key: "refund", label: "Refund", content: <div>Refund panel</div> }],
            ["acceptances", { key: "acceptances", label: "Acceptances", content: <div>Acceptances panel</div> }],
          ])
        }
        overviewContent={<div>Overview</div>}
        notesContent={<div>Notes</div>}
        sharingContent={<div>Sharing panel</div>}
        nextStepCard={<div>Next step</div>}
        waitingAction={() => null}
        onSeeAllFiles={() => {}}
      />,
      { path: `/orders/${ORDER_ID}` },
    );

    const refundLinks = await screen.findAllByRole("link", { name: "Refund" });
    expect(refundLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of refundLinks) {
      expect(link).toHaveAttribute("href", `/orders/${ORDER_ID}/refund`);
      expect(link.className).toContain("min-h-11");
    }
    const acceptanceLinks = screen.getAllByRole("link", { name: "Acceptances" });
    expect(acceptanceLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of acceptanceLinks) {
      expect(link).toHaveAttribute("href", `/orders/${ORDER_ID}/acceptances`);
      expect(link.className).toContain("min-h-11");
    }
    b1View.unmount();
  });

  it("B4: Overview shows Next-action banner + badge when order has pending non-destructive transition with no stages, and shows warning callout on failed workspace query", async () => {
    // 1. No stages / no current stage, but pending non-destructive customer transition.
    handlers.set("orders.get", () =>
      baseOrder({
        transitions: [
          { to: "confirmed", label: "Confirmed", actionLabel: "Confirm order", destructive: false, requiresNote: false },
        ],
      }),
    );
    handlers.set("orders.stages.workspace", () => ({
      ...makeWorkspace(),
      stages: [],
      currentStageKey: null,
      progress: { percent: 0, canceled: false, currentIndex: 0, total: 0, currentLabel: null },
    }));

    const fallbackRender = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });
    expect(await screen.findByRole("heading", { name: "Action needed on this order" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open your tasks" })).toHaveAttribute("href", `/orders/${ORDER_ID}/tasks`);
    const tablist = screen.getByRole("tablist", { name: "Order sections" });
    expect(within(tablist).getByRole("tab", { name: "Your tasks, Action needed" })).toBeInTheDocument();
    fallbackRender.unmount();

    // 2. Failed orders.stages.workspace query must not look as if nothing is needed.
    handlers.set("orders.get", () => baseOrder());
    handlers.set("orders.stages.workspace", () => {
      throw new Error("WORKSPACE_UNAVAILABLE");
    });

    const errRender = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });
    expect(await screen.findByText("We couldn't load your current phase steps")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open your tasks" })).toHaveAttribute("href", `/orders/${ORDER_ID}/tasks`);
    errRender.unmount();
  });

  afterEach(() => {
    resetCustomerWorkspaceNavigationState();
  });

  it("D3, C3 & C6: Stepper shows server-owned progress.percent even when visible phases < progress.total + singular 'Show 1 phase'; sub-route renders heading + document.title; legacy hash opens tasks and Overview tab clears it", async () => {
    const user = userEvent.setup();
    const base = makeWorkspace();
    const singleStageWs: WizardWorkspace = {
      ...base,
      // D3: 1 completed visible stage while server workspace.progress reports 33% of 3 total phases.
      stages: [{ ...base.stages[0]!, completed: true }],
      currentStageKey: base.stages[0]!.key,
      progress: { percent: 33, canceled: false, currentIndex: 1, total: 3, currentLabel: base.stages[0]!.customerLabel },
    };
    handlers.set("orders.get", () => baseOrder());
    handlers.set("orders.stages.workspace", () => singleStageWs);

    // D3: stepper displays server-owned percent (33% complete), never client-recomputed 100% or "1 of 1 complete".
    const d3Render = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });
    expect(await screen.findByText("33% complete")).toBeInTheDocument();
    expect(screen.queryByText(/1 of 1 complete/i)).not.toBeInTheDocument();
    expect(screen.queryByText("100% complete")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show 1 phase" })).toBeInTheDocument();
    d3Render.unmount();

    // C3: sub-route (/invoices) has its own h2 heading and sets document.title
    const prevTitle = document.title;
    const c3Render = renderWorkspace(`/orders/${ORDER_ID}/invoices`);
    expect(await screen.findByRole("heading", { level: 2, name: "Invoices" })).toBeInTheDocument();
    expect(document.title).toContain("Invoices");
    c3Render.unmount();
    expect(document.title).toBe(prevTitle);

    // C6: initial legacy hash #order-wizard-anchor opens Your tasks; clicking Overview tab clears it and returns to Overview.
    handlers.set("orders.stages.workspace", () => makeWorkspace());
    window.location.hash = "#order-wizard-anchor";
    try {
      const c6Render = renderWorkspace(`/orders/${ORDER_ID}`);
      await screen.findByRole("button", { name: "Submit Phase 1 intake" });
      await user.click(screen.getByRole("tab", { name: "Overview" }));
      expect(await screen.findByRole("link", { name: "Continue order" })).toBeInTheDocument();
      expect(window.location.hash).toBe("");
      c6Render.unmount();
    } finally {
      window.location.hash = "";
    }
  });

  it("D5: modified banner click (new tab) does not leave a stale focus flag for a later ordinary /tasks visit", async () => {
    handlers.set("orders.get", () => baseOrder());
    handlers.set("orders.stages.workspace", () => makeWorkspace());

    const overviewView = renderWorkspace(`/orders/${ORDER_ID}`);
    const cta = await screen.findByRole("link", { name: "Continue order" });
    // Simulate Ctrl+click (open in new tab) on the banner link.
    fireEvent.click(cta, { ctrlKey: true, button: 0 });
    overviewView.unmount();

    // A later ordinary visit to /tasks must not steal focus to #order-wizard-anchor.
    const tasksView = renderWorkspace(`/orders/${ORDER_ID}/tasks`);
    await screen.findByRole("button", { name: "Submit Phase 1 intake" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.getElementById("order-wizard-anchor")).not.toHaveFocus();
    tasksView.unmount();
  });

  it("Security reviewer Note 1: PhaseWizard ignores requestedStageKey when the target stage has viewable: false", () => {
    const base = makeWorkspace();
    const lockedFuture = {
      ...base.stages[1]!,
      key: "delivery",
      index: 2,
      customerLabel: "Delivery",
      state: "future" as const,
      viewable: false,
      completed: false,
      canNext: false,
      canSubmit: false,
      waitingOn: null,
    };
    const ws: WizardWorkspace = {
      ...base,
      stages: [...base.stages, lockedFuture],
      progress: { ...base.progress, total: 3 },
    };
    expect(lockedFuture.viewable).toBe(false);

    const view = renderUi(
      <PhaseWizard
        workspace={ws}
        requestedStageKey={lockedFuture.key}
        requestedStageToken={1}
        renderAction={() => null}
        onNext={async () => {}}
        onSubmit={async () => {}}
        busy={false}
        error={null}
      />,
      { path: `/orders/${ORDER_ID}/tasks` },
    );

    // Must remain on the current open phase ("Phase 1 intake"), never jump to non-viewable "Delivery".
    expect(screen.getByRole("button", { name: "Submit Phase 1 intake" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Delivery/i })).not.toBeInTheDocument();
    view.unmount();
  });

  it("Security reviewer Note 2: Viewer with no stages and pending order.transitions gets no Action needed badge and no fallback action banner", async () => {
    handlers.set("orders.get", () =>
      baseOrder({
        accessRole: "viewer",
        transitions: [
          { to: "confirmed", label: "Confirmed", actionLabel: "Confirm order", destructive: false, requiresNote: false },
        ],
      }),
    );
    handlers.set("orders.stages.workspace", () => ({
      ...makeWorkspace(),
      stages: [],
      currentStageKey: null,
      progress: { percent: 0, canceled: false, currentIndex: 0, total: 0, currentLabel: null },
    }));

    const viewerFallbackRender = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });
    const tablist = screen.getByRole("tablist", { name: "Order sections" });
    expect(within(tablist).queryByRole("tab", { name: /Action needed/i })).not.toBeInTheDocument();
    expect(within(tablist).getByRole("tab", { name: "Your tasks" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Action needed on this order" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open your tasks" })).not.toBeInTheDocument();
    viewerFallbackRender.unmount();
  });

  it("G2 (S28-11 & S28-3): Contributor on open phase with no server action gets no Action needed badge or Your next step banner; Contributor with pending acknowledgements does", async () => {
    const base = makeWorkspace();
    const contributorOpenWs: WizardWorkspace = {
      ...base,
      stages: base.stages.map((s) =>
        s.key === "intake"
          ? { ...s, canSubmit: false, canNext: false, waitingOn: null }
          : s,
      ),
      customerAcknowledgementsPending: 0,
    };

    handlers.set("orders.get", () => baseOrder({ accessRole: "contributor", canShare: false, customerOrderAction: null }));
    handlers.set("orders.stages.workspace", () => contributorOpenWs);

    // 1. Contributor with no server-reported action: no Action needed badge, no Your next step CTA, calm contributor role statement (G11 / S28-15)
    const noActionOverview = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByText(
      "Only the person who placed this order can submit phases. You can still add files, answer questions and send messages where the phase allows.",
    );
    expect(screen.getByText("Contributor access")).toBeInTheDocument();
    expect(screen.queryByText(/The person who placed this order submits this phase/i)).not.toBeInTheDocument();
    const tablist = screen.getByRole("tablist", { name: "Order sections" });
    expect(within(tablist).queryByRole("tab", { name: /Action needed/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Your next step")).not.toBeInTheDocument();
    noActionOverview.unmount();

    // 2. Contributor on /tasks also sees the calm Contributor access callout (and never the old phase-specific line)
    const noActionTasks = renderWorkspace(`/orders/${ORDER_ID}/tasks`);
    expect(await screen.findByText("Contributor access")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Only the person who placed this order can submit phases. You can still add files, answer questions and send messages where the phase allows.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Submitted by the order owner")).not.toBeInTheDocument();
    expect(screen.queryByText(/The person who placed this order submits this phase/i)).not.toBeInTheDocument();
    noActionTasks.unmount();

    // 3. Contributor with pending acknowledgements DOES get Action needed badge and Your next step banner
    handlers.set("orders.stages.workspace", () => ({
      ...contributorOpenWs,
      customerAcknowledgementsPending: 1,
    }));
    const ackOverview = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });
    const ackTablist = screen.getByRole("tablist", { name: "Order sections" });
    expect(await within(ackTablist).findByRole("tab", { name: /Your tasks.*Action needed/i })).toBeInTheDocument();
    expect(screen.getByText("Your next step")).toBeInTheDocument();
    ackOverview.unmount();
  });

  it("G8 (S28-8): legacy active Delivered order with progress.percent 100 and waitingOn status_action shows Action needed banner, never Order complete", async () => {
    const base = makeWorkspace();
    const legacyDeliveredWs: WizardWorkspace = {
      ...base,
      derived: true,
      stages: [
        {
          ...base.stages[1]!,
          key: "delivered",
          index: 4,
          customerLabel: "Delivered",
          state: "open",
          waitingOn: "status_action",
          canSubmit: false,
          canNext: false,
        },
      ],
      currentStageKey: "delivered",
      progress: { percent: 100, canceled: false, currentIndex: 4, total: 6, currentLabel: "Delivered" },
    };

    handlers.set("orders.get", () =>
      baseOrder({
        statusKey: "delivered",
        statusLabel: "Delivered",
        statusKind: "active",
        transitions: [
          { to: "completed", label: "Completed", actionLabel: "Mark as completed", destructive: false, requiresNote: false },
        ],
      }),
    );
    handlers.set("orders.stages.workspace", () => legacyDeliveredWs);

    const legacyView = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });
    const tablist = screen.getByRole("tablist", { name: "Order sections" });
    expect(within(tablist).getByRole("tab", { name: /Your tasks.*Action needed/i })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Order complete" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open your tasks" })).toBeInTheDocument();
    legacyView.unmount();
  });

  it("G6 (S28-7): legacy #order-wizard-anchor normalizes to /tasks and choosing Overview lands cleanly on Overview", async () => {
    handlers.set("orders.get", () => baseOrder());
    handlers.set("orders.stages.workspace", () => makeWorkspace());
    window.history.replaceState(null, "", `/orders/${ORDER_ID}#order-wizard-anchor`);
    const user = userEvent.setup();
    const { location, unmount } = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });

    // Normalized onto /tasks and hash cleared
    await waitFor(() => expect(location.history?.at(-1)).toBe(`/orders/${ORDER_ID}/tasks`));
    expect(window.location.hash).toBe("");

    // Choosing Overview from the tab strip navigates to /orders/:id without snapping back
    const tablist = screen.getByRole("tablist", { name: "Order sections" });
    await user.click(within(tablist).getByRole("tab", { name: "Overview" }));
    await waitFor(() => expect(location.history?.at(-1)).toBe(`/orders/${ORDER_ID}`));
    unmount();
  });

  it("R3: defensive Viewer payment banner states view-only access without claiming only the owner can pay", () => {
    const base = makeWorkspace();
    const paymentWs: WizardWorkspace = {
      ...base,
      stages: base.stages.map((s) => (s.key === "intake" ? { ...s, waitingOn: "payment" } : s)),
    };
    const { unmount } = renderUi(
      <OrderNextActionBanner
        orderPublicId={ORDER_ID}
        accessRole="viewer"
        statusKind="active"
        workspace={paymentWs}
      />,
      { path: `/orders/${ORDER_ID}` },
    );
    expect(screen.getByText("Waiting for payment. Your access to this order is view-only.")).toBeInTheDocument();
    expect(screen.queryByText(/Only the person who placed this order can pay/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Pay now/i })).not.toBeInTheDocument();
    unmount();
  });

  it("R4: canceled terminal order with workspace undefined never resolves to or renders Order complete", () => {
    expect(
      resolveOrderCustomerActionState({
        accessRole: "owner",
        statusKind: "terminal",
        canceled: undefined,
        workspace: undefined,
      }),
    ).toEqual({ kind: "none", hasCustomerAction: false });

    const { unmount } = renderUi(
      <OrderNextActionBanner
        orderPublicId={ORDER_ID}
        accessRole="owner"
        statusKind="terminal"
        canceled={undefined}
        workspace={undefined}
      />,
      { path: `/orders/${ORDER_ID}` },
    );
    expect(screen.queryByRole("heading", { name: "Order complete" })).not.toBeInTheDocument();
    unmount();
  });

  it("G10 (S28-13): header CustomerOrderActionButton navigates from Overview/tabs/sub-routes to /tasks and focuses #order-wizard-anchor; omits button on view action", async () => {
    const user = userEvent.setup();
    const base = makeWorkspace();
    const contributorWs: WizardWorkspace = {
      ...base,
      stages: base.stages.map((s) =>
        s.key === "intake" ? { ...s, canSubmit: false, canNext: false, waitingOn: null } : s,
      ),
      customerAcknowledgementsPending: 0,
    };

    // 1. Contributor on Overview: activating "Open order" lands on /tasks with focus on #order-wizard-anchor (never body)
    handlers.set("orders.get", () =>
      baseOrder({ accessRole: "contributor", canShare: false, customerOrderAction: "open" }),
    );
    handlers.set("orders.stages.workspace", () => contributorWs);
    const contribView = renderWorkspace(`/orders/${ORDER_ID}`);
    const openBtn = await screen.findByRole("button", { name: /Open order\s+–\s+Synthetic Workspace Order/i });
    await user.click(openBtn);
    await waitFor(() => expect(contribView.location.history?.at(-1)).toBe(`/orders/${ORDER_ID}/tasks`));
    await waitFor(() => {
      const anchor = document.getElementById("order-wizard-anchor");
      expect(anchor).not.toBeNull();
      expect(document.activeElement).toBe(anchor);
    });
    contribView.unmount();

    // 2. Owner on a non-tasks tab (/files): activating "Continue order" lands on /tasks with focus on #order-wizard-anchor
    handlers.set("orders.get", () => baseOrder({ accessRole: "owner", customerOrderAction: "continue" }));
    handlers.set("orders.stages.workspace", () => makeWorkspace());
    const ownerFilesView = renderWorkspace(`/orders/${ORDER_ID}/files`);
    const continueBtn = await screen.findByRole("button", { name: /Continue order\s+–\s+Synthetic Workspace Order/i });
    await user.click(continueBtn);
    await waitFor(() => expect(ownerFilesView.location.history?.at(-1)).toBe(`/orders/${ORDER_ID}/tasks`));
    await waitFor(() => {
      const anchor = document.getElementById("order-wizard-anchor");
      expect(anchor).not.toBeNull();
      expect(document.activeElement).toBe(anchor);
    });
    ownerFilesView.unmount();

    // 3. Owner on a sub-route (/sharing): activating "Continue order" lands on /tasks with focus on #order-wizard-anchor
    const ownerSubRouteView = renderWorkspace(`/orders/${ORDER_ID}/sharing`);
    const continueFromSub = await screen.findByRole("button", { name: /Continue order\s+–\s+Synthetic Workspace Order/i });
    await user.click(continueFromSub);
    await waitFor(() => expect(ownerSubRouteView.location.history?.at(-1)).toBe(`/orders/${ORDER_ID}/tasks`));
    await waitFor(() => {
      const anchor = document.getElementById("order-wizard-anchor");
      expect(anchor).not.toBeNull();
      expect(document.activeElement).toBe(anchor);
    });
    ownerSubRouteView.unmount();

    // 4. Terminal/canceled order with customerOrderAction="view": header button is not rendered
    handlers.set("orders.get", () =>
      baseOrder({ accessRole: "owner", statusKind: "terminal", customerOrderAction: "view" }),
    );
    const terminalView = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });
    expect(screen.queryByRole("button", { name: /View order/i })).not.toBeInTheDocument();
    terminalView.unmount();

    // 5. Owner on unstarted order (Overview & Your tasks): pressing Enter on "Start order" calls orders.start,
    //    navigates to /tasks, and focuses #order-wizard-anchor
    let started = false;
    const startSpy = vi.fn().mockImplementation(() => {
      started = true;
      return { started: true, changed: true };
    });
    handlers.set("orders.start", startSpy);
    handlers.set("orders.get", () =>
      baseOrder({
        accessRole: "owner",
        customerOrderAction: started ? "continue" : "start",
      }),
    );
    handlers.set("orders.stages.workspace", () => makeWorkspace());

    const ownerStartOverview = renderWorkspace(`/orders/${ORDER_ID}`);
    const startBtn = await screen.findByRole("button", { name: /Start order\s+–\s+Synthetic Workspace Order/i });
    startBtn.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(startSpy).toHaveBeenCalledWith({ orderId: ORDER_ID }));
    await waitFor(() => expect(ownerStartOverview.location.history?.at(-1)).toBe(`/orders/${ORDER_ID}/tasks`));
    await waitFor(() => {
      const anchor = document.getElementById("order-wizard-anchor");
      expect(anchor).not.toBeNull();
      expect(document.activeElement).toBe(anchor);
    });
    ownerStartOverview.unmount();

    // Also on /tasks directly: pressing Enter on "Start order" calls orders.start and focuses #order-wizard-anchor
    started = false;
    startSpy.mockClear();
    const ownerStartTasks = renderWorkspace(`/orders/${ORDER_ID}/tasks`);
    const startBtnOnTasks = await screen.findByRole("button", { name: /Start order\s+–\s+Synthetic Workspace Order/i });
    startBtnOnTasks.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(startSpy).toHaveBeenCalledWith({ orderId: ORDER_ID }));
    await waitFor(() => {
      const anchor = document.getElementById("order-wizard-anchor");
      expect(anchor).not.toBeNull();
      expect(document.activeElement).toBe(anchor);
    });
    ownerStartTasks.unmount();
  });

  it("R-28.1-2 (F5): Overview shows compact Order files card only on active orders, and status_action shows See all files link once", async () => {
    handlers.set("orders.get", () => baseOrder({ statusKind: "active" }));
    handlers.set("orders.stages.workspace", () => makeWorkspace());
    const activeOverview = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Synthetic Workspace Order" });
    expect(screen.getByRole("heading", { level: 2, name: "Order files" })).toBeInTheDocument();
    expect(screen.getByText("View and download every file on this order.")).toBeInTheDocument();
    const viewFiles = screen.getByRole("link", { name: "View files" });
    expect(viewFiles).toHaveAttribute("href", `/orders/${ORDER_ID}/files`);
    activeOverview.unmount();

    handlers.set("orders.get", () => baseOrder({ statusKind: "terminal" }));
    const completedOverview = renderWorkspace(`/orders/${ORDER_ID}`);
    await screen.findByRole("link", { name: /Download your deliverables/i });
    expect(screen.queryByRole("heading", { level: 2, name: "Order files" })).not.toBeInTheDocument();
    completedOverview.unmount();

    const baseWs = makeWorkspace();
    handlers.set("orders.get", () => baseOrder({ statusKind: "active" }));
    handlers.set("orders.stages.workspace", () => ({
      ...baseWs,
      stages: baseWs.stages.map((s) =>
        s.key === "intake"
          ? { ...s, state: "submitted" as const, waitingOn: "status_action" as const, decisionMessage: "Confirm your next step." }
          : s,
      ),
    }));
    const statusActionTasks = renderWorkspace(`/orders/${ORDER_ID}/tasks`);
    await screen.findByText("Confirm your next step.");
    expect(screen.getAllByRole("link", { name: "See all files for this order" })).toHaveLength(1);
    statusActionTasks.unmount();
  });
});
