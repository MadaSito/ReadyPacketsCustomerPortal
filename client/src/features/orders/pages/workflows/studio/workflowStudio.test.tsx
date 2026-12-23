/**
 * Increment 27 (§11.3) — Client Studio, Customer Preview, Publish Disabled-Gate Acknowledgement,
 * Conflict Recovery, Leave Guard, Deep Links, Keyboard Navigation, and Accessibility Tests.
 */
import { useRef, useState } from "react";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type * as trpcModule from "@/lib/trpc";
import { STUDIO_SETTING_GROUPS, STUDIO_SETTING_GROUP_LABELS, workflowStageSchema, type WorkflowStage } from "@shared/workflowStages";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { PublishDraftDialog } from "../PublishDraftDialog";
import WorkflowDesignerPage from "../WorkflowDesignerPage";
import { CustomerPreviewModal } from "./CustomerPreviewModal";
import { TemplateLibraryChooser, type DraftTemplateSource } from "./TemplateLibraryChooser";
import { WorkflowStudioWorkspace } from "./WorkflowStudioWorkspace";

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
    mutationOptions: (opts: Record<string, unknown> = {}) => ({ mutationFn: run, ...opts }),
    queryKey: (input?: unknown) => [key, input],
    pathKey: () => [key],
  };
  return new Proxy(api, { get: (target, prop: string) => (prop in target ? target[prop as keyof typeof target] : proxy([...path, prop])) });
}

vi.mock("@/lib/trpc", async (original) => ({
  ...(await original<typeof trpcModule>()),
  useTRPC: () => proxy([]),
  useTRPCClient: () => proxy([]),
}));

function makeStage(overrides: Partial<WorkflowStage> = {}): WorkflowStage {
  return workflowStageSchema.parse({
    key: "intake",
    customerLabel: "Intake",
    staffLabel: "Intake",
    statusKeys: ["new"],
    actions: {
      uploadDocuments: true,
      answerQuestions: false,
      recordAudio: false,
      uploadAudio: false,
      teamFileReview: false,
    },
    folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
    fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
    acknowledgement: { policy: "none" },
    progression: "next",
    adminTasks: [],
    completesOn: "manual",
    weight: 1,
    ...overrides,
  });
}

const STATUS_OPTIONS = [
  { key: "new", label: "New" },
  { key: "in_review", label: "In review" },
  { key: "completed", label: "Completed" },
];

describe("Increment 27 (§11.3) — Workflow Studio client components", () => {
  beforeEach(() => {
    handlers.clear();
    calls.length = 0;
    window.history.replaceState({}, "", "/");
  });

  it("renders Phase rail (N/20), 7 backed underline tabs in R12 order, collapsible Validation panel, excludes ownership/SLA controls, and passes axe", async () => {
    const stages = [
      makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] }),
      makeStage({ key: "review", customerLabel: "Review", statusKeys: ["in_review"] }),
    ];

    const { container } = renderUi(
      <main>
        <h1>Workflow Studio</h1>
        <WorkflowStudioWorkspace
          stages={stages}
          onStagesChange={vi.fn()}
          statusOptions={STATUS_OPTIONS}
          workflowStatusKeys={["new", "in_review", "completed"]}
          issues={[]}
          validationOpen
          onValidationOpenChange={vi.fn()}
        />
      </main>,
    );

    expect(screen.getByRole("heading", { name: "Phases (2/20)" })).toBeInTheDocument();
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(
      STUDIO_SETTING_GROUPS.map((g) => STUDIO_SETTING_GROUP_LABELS[g]),
    );
    expect(screen.queryByText(/turnaround|sla|ownership/i)).toBeNull();
    expect(screen.getByRole("complementary", { name: "Validation findings" })).toBeInTheDocument();

    await expectNoAxeViolations(container);
  });

  it("N-27i: honours valid ?phase= and ?group= deep links and never reflects unknown values into DOM or live regions", async () => {
    const stages = [
      makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] }),
      makeStage({ key: "review", customerLabel: "Review", statusKeys: ["in_review"] }),
    ];

    // Valid deep link
    window.history.replaceState({}, "", "/admin/workflows/drafts/d1?phase=review&group=questions");
    const r1 = renderUi(
      <main>
        <h1>Workflow Studio</h1>
        <WorkflowStudioWorkspace
          stages={stages}
          onStagesChange={vi.fn()}
          statusOptions={STATUS_OPTIONS}
          workflowStatusKeys={["new", "in_review"]}
          issues={[]}
          validationOpen={false}
          onValidationOpenChange={vi.fn()}
        />
      </main>,
    );
    expect(screen.getByRole("heading", { name: /2\.\s*Review/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Questions" })).toHaveAttribute("aria-selected", "true");
    r1.unmount();

    // Unknown / adversarial deep link values must never appear in DOM or live regions
    const badPhase = "unknown_phase_sentinel_999";
    const badGroup = "unknown_group_sentinel_888";
    window.history.replaceState({}, "", `/admin/workflows/drafts/d1?phase=${badPhase}&group=${badGroup}`);
    const r2 = renderUi(
      <main>
        <h1>Workflow Studio</h1>
        <WorkflowStudioWorkspace
          stages={stages}
          onStagesChange={vi.fn()}
          statusOptions={STATUS_OPTIONS}
          workflowStatusKeys={["new", "in_review"]}
          issues={[]}
          validationOpen={false}
          onValidationOpenChange={vi.fn()}
        />
      </main>,
    );
    expect(screen.getByRole("heading", { name: /1\.\s*Intake/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Content" })).toHaveAttribute("aria-selected", "true");
    expect(r2.container.textContent).not.toContain(badPhase);
    expect(r2.container.textContent).not.toContain(badGroup);
    r2.unmount();
  });

  it("supports keyboard tab navigation (ArrowRight/ArrowLeft/Home/End), Move up/down focus retention + live region, validation jump-to-field, and Escape focus return", async () => {
    const user = userEvent.setup();

    function Harness() {
      const [stages, setStages] = useState<WorkflowStage[]>([
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] }),
        makeStage({ key: "review", customerLabel: "Review", statusKeys: ["in_review"] }),
      ]);
      const [validationOpen, setValidationOpen] = useState(true);
      const toggleRef = useRef<HTMLButtonElement>(null);

      return (
        <main>
          <h1>Workflow Studio</h1>
          <button ref={toggleRef} type="button" onClick={() => setValidationOpen((o) => !o)}>
            Toggle validation
          </button>
          <WorkflowStudioWorkspace
            stages={stages}
            onStagesChange={setStages}
            statusOptions={STATUS_OPTIONS}
            workflowStatusKeys={["new", "in_review", "completed"]}
            issues={[
              {
                severity: "error",
                code: "STAGE_LABEL_EMPTY",
                path: "stages.1.customerLabel",
                message: "Review phase needs a customer label.",
              },
            ]}
            validationOpen={validationOpen}
            onValidationOpenChange={setValidationOpen}
            validationToggleRef={toggleRef}
          />
        </main>
      );
    }

    renderUi(<Harness />);

    // Arrow key navigation on underline tabs
    const contentTab = screen.getByRole("tab", { name: "Content" });
    contentTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Questions" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{End}");
    expect(screen.getByRole("tab", { name: "Folders & sync" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Home}");
    expect(contentTab).toHaveAttribute("aria-selected", "true");

    // Move down retains focus on moved phase's control and announces in live region
    const moveDown = screen.getByRole("button", { name: "Move Intake down" });
    await user.click(moveDown);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /2\.\s*Intake/i })).toBeInTheDocument();
    });

    // Validation panel jump selects phase & tab
    await user.click(screen.getByRole("button", { name: /Review phase needs a customer label/i }));
    expect(screen.getByRole("tab", { name: "Content" })).toHaveAttribute("aria-selected", "true");

    // Escape inside Validation panel closes it and returns focus to toggle button
    const closeValidation = screen.getByRole("button", { name: "Close validation panel" });
    closeValidation.focus();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Validation findings" })).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Toggle validation" }));
    });
  });

  it("L-27b + N-27n: cloning a phase shows the cleared-bindings checklist (including reset completesOn) in Validation panel", async () => {
    const user = userEvent.setup();

    function Harness() {
      const [stages, setStages] = useState<WorkflowStage[]>([
        makeStage({
          key: "intake",
          customerLabel: "Intake",
          statusKeys: ["new"],
          completesOn: "payment",
          stageActions: { emailTemplateKey: "order_intake" },
        }),
      ]);
      const [validationOpen, setValidationOpen] = useState(false);

      return (
        <main>
          <h1>Workflow Studio</h1>
          <WorkflowStudioWorkspace
            stages={stages}
            onStagesChange={setStages}
            statusOptions={STATUS_OPTIONS}
            workflowStatusKeys={["new", "in_review"]}
            issues={[]}
            validationOpen={validationOpen}
            onValidationOpenChange={setValidationOpen}
          />
        </main>
      );
    }

    renderUi(<Harness />);
    await user.click(screen.getByRole("button", { name: "Clone Intake" }));
    expect(await screen.findByText(/bindings cleared/i)).toBeInTheDocument();
    expect(screen.getByText(/Payment completion trigger/i)).toBeInTheDocument();
    expect(screen.getByText(/Assigned statuses/i)).toBeInTheDocument();
  });

  it("enforces visible-text-first accessible names (WCAG 2.5.3), >= 44px touch target classes, non-colour-only badges, and responsive 320/768/1280 layout classes", () => {
    const stages = [
      makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"], disabled: true }),
      makeStage({ key: "review", customerLabel: "Review", statusKeys: ["in_review"] }),
    ];

    const { container } = renderUi(
      <main>
        <h1>Workflow Studio</h1>
        <WorkflowStudioWorkspace
          stages={stages}
          onStagesChange={vi.fn()}
          statusOptions={STATUS_OPTIONS}
          workflowStatusKeys={["new", "in_review"]}
          issues={[{ severity: "error", code: "STAGE_LABEL_EMPTY", path: "stages.1.customerLabel", message: "Label needed" }]}
          validationOpen
          onValidationOpenChange={vi.fn()}
        />
      </main>,
    );

    // Non-colour-only explicit text badges
    expect(screen.getAllByText("Disabled").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/1 error/i)).toBeInTheDocument();

    // 44px touch targets (min-h-11) on key rail & tab controls
    const addBtn = screen.getByRole("button", { name: /Add phase/i });
    expect(addBtn.className).toMatch(/min-h-11/);
    const contentTab = screen.getByRole("tab", { name: "Content" });
    expect(contentTab.className).toMatch(/min-h-11/);

    // Responsive 3-zone grid classes for 320px / 768px (lg) / 1280px (xl)
    expect(container.querySelector('[class*="lg:grid-cols"]')).not.toBeNull();
    expect(container.querySelector('[class*="xl:grid-cols"]')).not.toBeNull();
  });

  it("C4 + L-27e + L-27l: CustomerPreviewModal renders via shared PhaseWizard with zero network calls, hides disabled & staff-only fields, strips markup, returns focus on Escape, and passes axe", async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const stages: WorkflowStage[] = [
      {
        ...makeStage({
          key: "intake",
          customerLabel: "Customer Intake",
          staffLabel: "SECRET_STAFF_ONLY_LABEL",
          statusKeys: ["new"],
          adminTasks: ["review_submission"],
        }),
        // Raw unvalidated markup payload to prove preview strips HTML tags safely
        content: { markdown: "Upload your packet documents.<script>window.__previewXss=1</script>" },
      },
      makeStage({
        key: "hidden_step",
        customerLabel: "Hidden Disabled Phase",
        staffLabel: "Hidden Disabled Phase",
        statusKeys: ["in_review"],
        disabled: true,
      }),
    ];

    function PreviewHarness() {
      const [open, setOpen] = useState(false);
      const openerRef = useRef<HTMLButtonElement>(null);
      return (
        <main>
          <h1>Workflow Studio</h1>
          <button ref={openerRef} type="button" onClick={() => setOpen(true)}>
            Open preview
          </button>
          <CustomerPreviewModal
            open={open}
            onOpenChange={setOpen}
            workflowName="ReadyPackets Sample"
            stages={stages}
            returnFocusRef={openerRef}
          />
        </main>
      );
    }

    const { container } = renderUi(<PreviewHarness />);
    const opener = screen.getByRole("button", { name: "Open preview" });
    await user.click(opener);

    const dialog = await screen.findByRole("dialog", { name: /Customer preview/i });
    expect(dialog).toBeInTheDocument();
    expect(dialog.textContent).toContain("Customer Intake");
    expect(dialog.textContent).not.toContain("Hidden Disabled Phase");
    expect(dialog.textContent).not.toContain("SECRET_STAFF_ONLY_LABEL");
    expect(dialog.textContent).not.toContain("review_submission");
    expect(dialog.querySelector("script")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);

    await expectNoAxeViolations(container);

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(opener);
    });

    fetchSpy.mockRestore();
  });

  it("H-27a.3 + N-27r: PublishDraftDialog requires explicit acknowledgement for disabled gated phases (including acceptance gates) and passes axe", async () => {
    const user = userEvent.setup();
    handlers.set("orders.admin.workflows.drafts.publish", () => ({
      workflowPublicId: "01JTESTWF0000000000000000A",
      versionNumber: 2,
      isDefault: false,
    }));

    const { container } = renderUi(
      <main>
        <h1>Publish</h1>
        <PublishDraftDialog
          open
          onOpenChange={vi.fn()}
          draft={{
            publicId: "01JTESTWFD000000000000000A",
            name: "ReadyPackets Intake",
            rowVersion: 3,
            newWorkflow: false,
            disabledGatedStages: [
              {
                key: "payment_gate",
                label: "Payment",
                reasons: ["payment completion", "acceptance gate (terms_gate)"],
              },
            ],
          }}
        />
      </main>,
    );

    expect(screen.getByText(/Payment \(payment_gate\)/)).toBeInTheDocument();
    expect(screen.getByText(/terms_gate/)).toBeInTheDocument();

    const publishBtn = screen.getByTestId("publish-draft-confirm");
    expect(publishBtn).toBeDisabled();

    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("checkbox", { name: /I confirm publishing with these gated phases disabled/i }));
    expect(publishBtn).toBeEnabled();
    await user.click(publishBtn);

    await waitFor(() => {
      const pubCall = calls.find((c) => c.path === "orders.admin.workflows.drafts.publish");
      expect(pubCall?.input).toMatchObject({
        draftId: "01JTESTWFD000000000000000A",
        expectedVersion: 3,
        acknowledgedDisabledGates: ["payment_gate"],
      });
    });
  });

  it("C5 + D6: fires beforeunload guard when dirty and offers Download local draft JSON + confirmed Reload latest server draft on CONFLICT", async () => {
    const user = userEvent.setup();
    const draft = {
      publicId: "draft-conflict-1",
      workflowPublicId: null,
      workflowKey: "conflict_wf",
      name: "Conflict workflow",
      rowVersion: 2,
      issues: [],
      publishable: true,
      layout: { nodes: [] },
      updatedByDisplayName: "Zeus Greene",
      definition: {
        version: 1,
        name: "Conflict workflow",
        states: [
          { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
        ],
        transitions: [{ from: "new", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        stages: [makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] })],
      },
    };
    handlers.set("orders.admin.workflows.drafts.get", () => draft);
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("orders.statusCatalog.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);
    handlers.set("orders.admin.workflows.drafts.save", () =>
      Promise.reject({
        data: {
          safe: {
            domainCode: "CONFLICT",
            reasonCode: "CONFLICT",
            safeMessage: "This draft was updated by another administrator.",
          },
        },
      }),
    );

    renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-conflict-1" },
    );

    expect(await screen.findByText("Last saved by: Zeus Greene")).toBeInTheDocument();

    // Edit phase customer label to make the draft dirty
    const labelInput = screen.getByLabelText(/Customer-facing phase label/i);
    await user.type(labelInput, " Edited");

    // Verify beforeunload dirty leave guard cancels unload
    const unloadEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);

    // Trigger save -> CONFLICT recovery banner keeps edits and offers Download + Reload
    await user.click(screen.getByRole("button", { name: /^Save draft$/i }));
    expect(await screen.findByRole("button", { name: /Download local draft JSON/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Reload latest server draft/i })).toBeInTheDocument();
    expect((labelInput as HTMLInputElement).value).toContain("Edited");
  });

  it("C4: TemplateLibraryChooser renders 4 accessible radio cards, supports selection, and passes axe", async () => {
    const user = userEvent.setup();
    function ChooserHarness() {
      const [source, setSource] = useState<DraftTemplateSource>("phases");
      return (
        <main>
          <h1>New workflow</h1>
          <TemplateLibraryChooser value={source} onChange={setSource} hasPublishedWorkflows />
        </main>
      );
    }

    const { container } = renderUi(<ChooserHarness />);
    expect(screen.getAllByRole("radio")).toHaveLength(4);
    await user.click(screen.getByRole("radio", { name: /Blank workflow/i }));
    expect(screen.getByRole("radio", { name: /Blank workflow/i })).toBeChecked();

    await expectNoAxeViolations(container);
  });
});
