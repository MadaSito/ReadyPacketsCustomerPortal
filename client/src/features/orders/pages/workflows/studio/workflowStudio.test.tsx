/**
 * Increment 27 (§11.3) — Client Studio, Customer Preview, Publish Disabled-Gate Acknowledgement,
 * Conflict Recovery, Leave Guard, Deep Links, Keyboard Navigation, and Accessibility Tests.
 */
import { useRef, useState } from "react";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type * as trpcModule from "@/lib/trpc";
import { STUDIO_SETTING_GROUPS, STUDIO_SETTING_GROUP_LABELS, workflowStageSchema, type WorkflowStage } from "@shared/workflowStages";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { NAVIGATION_FOCUS_HEADING_CLASS, PROGRAMMATIC_FOCUS_TARGET_CLASS } from "@/ui";
import { PhaseWebhookSlot } from "@/features/integrations/phaseSlots";
import { PhaseFileSyncSlot } from "@/features/storage/phaseSlots";
import { PhaseQuestionsSection, type StageQuestionTemplate } from "@/ui/phases/PhaseQuestionsSection";
import type { PhaseFileSyncSlotValue, PhaseSlotProps, PhaseWebhookSlotValue } from "@/ui/phases/slotTypes";
import AdminWorkflowsPage from "../../AdminWorkflowsPage";
import { PublishDraftDialog, PublishDraftRowAction } from "../PublishDraftDialog";
import { WIZARD_STEPS } from "../model";
import WorkflowDesignerPage from "../WorkflowDesignerPage";
import { WorkflowImportDialog } from "../WorkflowImportDialog";
import { CustomerPreviewModal } from "./CustomerPreviewModal";
import { StudioValidationPanel, studioGroupForIssuePath } from "./StudioValidationPanel";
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
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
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

  it("L-27w + N-27ai: STALE_VERSION conflict -> Download + confirmed Reload replaces local edits, clears dirty, and next save sends fresh expectedVersion", async () => {
    const user = userEvent.setup();
    let currentDraft = {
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
    let saveAttempt = 0;
    handlers.set("orders.admin.workflows.drafts.get", () => currentDraft);
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("orders.statusCatalog.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);
    handlers.set("orders.admin.workflows.drafts.save", (input) => {
      saveAttempt += 1;
      if (saveAttempt === 1) {
        return Promise.reject({
          data: {
            safe: {
              domainCode: "CONFLICT",
              reasonCode: "STALE_VERSION",
              safeMessage: "This draft was changed by someone else. Reload and try again.",
            },
          },
        });
      }
      const typed = input as { expectedVersion: number };
      return {
        ...currentDraft,
        rowVersion: typed.expectedVersion + 1,
        updatedAt: new Date("2026-12-23T18:00:00Z"),
      };
    });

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

    // Trigger save -> STALE_VERSION conflict banner keeps edits and offers Download + Reload
    await user.click(screen.getByRole("button", { name: /^Save draft$/i }));
    expect(await screen.findByRole("button", { name: /Download local draft JSON/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Reload latest server draft/i })).toBeInTheDocument();
    expect((labelInput as HTMLInputElement).value).toContain("Edited");

    // Server advances to rowVersion 3 with new server label
    currentDraft = {
      ...currentDraft,
      rowVersion: 3,
      definition: {
        ...currentDraft.definition,
        stages: [makeStage({ key: "intake", customerLabel: "Server Fresh Intake", statusKeys: ["new"] })],
      },
    };

    // Confirm reload -> local edits replaced with server definition & rowVersion 3, dirty cleared
    await user.click(screen.getByRole("button", { name: /Reload latest server draft/i }));
    await user.click(screen.getByRole("button", { name: /Reload latest/i }));

    await waitFor(() => {
      expect((screen.getByLabelText(/Customer-facing phase label/i) as HTMLInputElement).value).toBe(
        "Server Fresh Intake",
      );
    });
    expect(screen.getByText(/^Saved$/)).toBeInTheDocument();

    // Next save sends expectedVersion: 3
    await user.click(screen.getByRole("button", { name: /^Save draft$/i }));
    await waitFor(() => {
      const saveCalls = calls.filter((c) => c.path === "orders.admin.workflows.drafts.save");
      expect(saveCalls).toHaveLength(2);
      expect((saveCalls[1]!.input as { expectedVersion: number }).expectedVersion).toBe(3);
    });
  });

  it("L-27x: removing or moving a phase above the selected phase keeps the same phase selected", async () => {
    const user = userEvent.setup();
    function ThreePhaseHarness() {
      const [stages, setStages] = useState<WorkflowStage[]>([
        makeStage({ key: "phase_1", customerLabel: "Phase One", statusKeys: ["new"] }),
        makeStage({ key: "phase_2", customerLabel: "Phase Two", statusKeys: ["in_review"] }),
        makeStage({ key: "phase_3", customerLabel: "Phase Three", statusKeys: ["completed"] }),
      ]);
      const [validationOpen, setValidationOpen] = useState(false);
      return (
        <main>
          <WorkflowStudioWorkspace
            stages={stages}
            onStagesChange={setStages}
            statusOptions={STATUS_OPTIONS}
            workflowStatusKeys={["new", "in_review", "completed"]}
            issues={[]}
            validationOpen={validationOpen}
            onValidationOpenChange={setValidationOpen}
          />
        </main>
      );
    }

    renderUi(<ThreePhaseHarness />);

    // Select Phase 3
    await user.click(screen.getByRole("button", { name: /3\. Phase Three/i }));
    expect((screen.getByLabelText(/Customer-facing phase label/i) as HTMLInputElement).value).toBe("Phase Three");

    // Move Phase 1 down twice (past Phase 2 and Phase 3) -> Phase 3 must stay selected
    await user.click(screen.getByRole("button", { name: /Move Phase One down/i }));
    expect((screen.getByLabelText(/Customer-facing phase label/i) as HTMLInputElement).value).toBe("Phase Three");
    await user.click(screen.getByRole("button", { name: /Move Phase One down/i }));
    expect((screen.getByLabelText(/Customer-facing phase label/i) as HTMLInputElement).value).toBe("Phase Three");

    // Remove Phase 2 (which is now above Phase 3) -> Phase 3 must stay selected
    await user.click(screen.getByRole("button", { name: /Remove Phase Two/i }));
    await user.click(screen.getByRole("button", { name: /Confirm remove Phase Two/i }));
    expect((screen.getByLabelText(/Customer-facing phase label/i) as HTMLInputElement).value).toBe("Phase Three");
  });

  it("L-27y: removing a phase with statuses or questions requires inline confirmation naming phase and counts, then focuses selected row button", async () => {
    const user = userEvent.setup();
    function RemoveConfirmHarness() {
      const [stages, setStages] = useState<WorkflowStage[]>([
        makeStage({
          key: "phase_a",
          customerLabel: "Intake Review",
          statusKeys: ["new", "in_review"],
          questions: [{ key: "full_name", prompt: "Full name", required: true }],
        }),
        makeStage({ key: "phase_b", customerLabel: "Final Delivery", statusKeys: ["completed"] }),
      ]);
      return (
        <main>
          <WorkflowStudioWorkspace
            stages={stages}
            onStagesChange={setStages}
            statusOptions={STATUS_OPTIONS}
            workflowStatusKeys={["new", "in_review", "completed"]}
            issues={[]}
            validationOpen={false}
            onValidationOpenChange={() => {}}
          />
        </main>
      );
    }

    renderUi(<RemoveConfirmHarness />);

    await user.click(screen.getByRole("button", { name: /Remove Intake Review/i }));
    // Inline confirmation names the phase and what will be removed
    expect(screen.getByText(/Remove “Intake Review”\?/i)).toBeInTheDocument();
    expect(screen.getByText(/unlink 2 statuses and remove 1 question/i)).toBeInTheDocument();

    // Confirm removal -> phase removed & focus moves to the newly selected row's button
    await user.click(screen.getByRole("button", { name: /Confirm remove Intake Review/i }));
    expect(screen.queryByText(/Remove “Intake Review”\?/i)).not.toBeInTheDocument();
    const remainingRowButton = screen.getByRole("button", { name: /1\. Final Delivery/i });
    expect(remainingRowButton).toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(remainingRowButton);
    });
  });

  it("N-27an: Add phase and Clone phase avoid retiredStageKeys (e.g. phase_3 and phase_1_copy)", async () => {
    const user = userEvent.setup();
    let latestStages: WorkflowStage[] = [];
    function RetiredKeysHarness() {
      const [stages, setStages] = useState<WorkflowStage[]>([
        makeStage({ key: "phase_1", customerLabel: "Phase 1", statusKeys: ["new"] }),
        makeStage({ key: "phase_2", customerLabel: "Phase 2", statusKeys: ["in_review"] }),
      ]);
      latestStages = stages;
      return (
        <main>
          <WorkflowStudioWorkspace
            stages={stages}
            onStagesChange={setStages}
            statusOptions={STATUS_OPTIONS}
            workflowStatusKeys={["new", "in_review", "completed"]}
            issues={[]}
            validationOpen={false}
            onValidationOpenChange={() => {}}
            retiredStageKeys={["phase_3", "phase_1_copy"]}
          />
        </main>
      );
    }

    renderUi(<RetiredKeysHarness />);

    // Adding a third phase must skip retired "phase_3"
    await user.click(screen.getByRole("button", { name: /Add phase/i }));
    expect(latestStages.map((s) => s.key)).not.toContain("phase_3");
    expect(latestStages.map((s) => s.key)).toContain("phase_4");

    // Cloning Phase 1 must skip retired "phase_1_copy"
    await user.click(screen.getByRole("button", { name: /Clone Phase 1/i }));
    expect(latestStages.map((s) => s.key)).not.toContain("phase_1_copy");
    expect(latestStages.map((s) => s.key)).toContain("phase_1_copy_2");
  });

  it("L-27z: dirty draft blocks in-app navigation link with accessible Leave without saving dialog", async () => {
    const user = userEvent.setup();
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: "draft-leave-1",
      workflowPublicId: null,
      workflowKey: "leave_wf",
      name: "Leave guard workflow",
      rowVersion: 1,
      issues: [],
      publishable: true,
      layout: { nodes: [] },
      definition: {
        version: 1,
        name: "Leave guard workflow",
        states: [
          { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
        ],
        transitions: [{ from: "new", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        stages: [makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] })],
      },
    }));
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("orders.statusCatalog.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);

    renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
        <Route path="/admin/workflows">{() => <h1>Workflows list destination</h1>}</Route>
      </main>,
      { path: "/admin/workflows/drafts/draft-leave-1" },
    );

    const labelInput = await screen.findByLabelText(/Customer-facing phase label/i);
    await user.type(labelInput, " Dirty");

    // Click breadcrumb link to /admin/workflows -> blocked by Leave without saving dialog
    await user.click(screen.getByRole("link", { name: /^Workflows$/i }));
    expect(await screen.findByText("Leave without saving?")).toBeInTheDocument();

    // Stay on draft keeps user on designer page
    await user.click(screen.getByRole("button", { name: /Stay on draft/i }));
    expect(screen.queryByText("Leave without saving?")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Customer-facing phase label/i)).toBeInTheDocument();

    // Click breadcrumb again -> Discard and leave navigates
    await user.click(screen.getByRole("link", { name: /^Workflows$/i }));
    await user.click(await screen.findByRole("button", { name: /Discard and leave/i }));
    expect(await screen.findByText("Workflows list destination")).toBeInTheDocument();
  });

  it("L-27ab + N-27af + N-27ag + N-27ah: scoped Escape in preview modal preserves Validation panel; unselected tabs omit aria-controls; bare .stageActions maps to actions", async () => {
    const user = userEvent.setup();

    // N-27ag: bare .stageActions routes to "actions"
    expect(studioGroupForIssuePath("stages.0.stageActions")).toBe("actions");

    function StudioPreviewHarness() {
      const [stages, setStages] = useState<WorkflowStage[]>([
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] }),
      ]);
      const [validationOpen, setValidationOpen] = useState(true);
      const [previewOpen, setPreviewOpen] = useState(false);
      const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <main>
          <button
            ref={previewTriggerRef}
            type="button"
            onClick={() => setPreviewOpen(true)}
          >
            Customer preview
          </button>
          <WorkflowStudioWorkspace
            stages={stages}
            onStagesChange={setStages}
            statusOptions={STATUS_OPTIONS}
            workflowStatusKeys={["new", "in_review", "completed"]}
            issues={[]}
            validationOpen={validationOpen}
            onValidationOpenChange={setValidationOpen}
          />
          <CustomerPreviewModal
            open={previewOpen}
            onOpenChange={setPreviewOpen}
            workflowName="Preview Workflow"
            stages={stages}
            returnFocusRef={previewTriggerRef}
          />
        </main>
      );
    }

    renderUi(<StudioPreviewHarness />);

    // N-27af: only selected tab carries aria-controls
    const tabs = screen.getAllByRole("tab");
    const selectedTabs = tabs.filter((t) => t.getAttribute("aria-selected") === "true");
    const unselectedTabs = tabs.filter((t) => t.getAttribute("aria-selected") === "false");
    expect(selectedTabs).toHaveLength(1);
    expect(selectedTabs[0]).toHaveAttribute("aria-controls");
    for (const tab of unselectedTabs) {
      expect(tab).not.toHaveAttribute("aria-controls");
    }

    // N-27ah: clean validation panel uses last-saved check wording
    expect(screen.getByText("No blocking errors in the last saved check")).toBeInTheDocument();

    // L-27ab: open Customer preview modal, press Escape -> modal closes, focus returns to trigger, Validation panel stays open
    const previewBtn = screen.getByRole("button", { name: /^Customer preview$/i });
    await user.click(previewBtn);
    expect(await screen.findByText(/Customer preview — Preview Workflow/i)).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByText(/Customer preview — Preview Workflow/i)).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(previewBtn);
    expect(screen.getByText("No blocking errors in the last saved check")).toBeInTheDocument();
  });

  it("L-27ac: PublishDraftRowAction fetches draft definition and requires acknowledgement for disabled gated phases", async () => {
    const user = userEvent.setup();
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: "draft-row-gate-1",
      rowVersion: 4,
      definition: {
        stages: [
          makeStage({
            key: "payment_phase",
            customerLabel: "Payment phase",
            disabled: true,
            statusKeys: ["in_review"],
            completesOn: "payment",
          }),
        ],
      },
    }));

    renderUi(
      <main>
        <PublishDraftRowAction
          draft={{
            publicId: "draft-row-gate-1",
            name: "Row Gate Workflow",
            rowVersion: 4,
            newWorkflow: true,
            errorCount: 0,
          }}
        />
      </main>,
    );

    await user.click(screen.getByRole("button", { name: /Publish draft Row Gate Workflow/i }));
    expect(await screen.findByText(/Disabled phases with payment, policy, or review gates/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Publish$/i })).toBeDisabled();
  });

  it("N-27ae: header shows Save failed — retry on save failure and Last saved timestamp on success", async () => {
    const user = userEvent.setup();
    let failFirst = true;
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: "draft-status-1",
      workflowPublicId: null,
      workflowKey: "status_wf",
      name: "Status workflow",
      rowVersion: 1,
      issues: [],
      publishable: true,
      layout: { nodes: [] },
      definition: {
        version: 1,
        name: "Status workflow",
        states: [
          { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
        ],
        transitions: [{ from: "new", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        stages: [makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] })],
      },
    }));
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("orders.statusCatalog.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);
    handlers.set("orders.admin.workflows.drafts.save", () => {
      if (failFirst) {
        failFirst = false;
        return Promise.reject(new Error("network timeout"));
      }
      return {
        publicId: "draft-status-1",
        rowVersion: 2,
        issues: [],
        publishable: true,
        updatedAt: new Date("2026-12-23T18:30:00Z"),
      };
    });

    renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-status-1" },
    );

    const labelInput = await screen.findByLabelText(/Customer-facing phase label/i);
    await user.type(labelInput, " X");
    await user.click(screen.getByRole("button", { name: /^Save draft$/i }));

    const retryBtn = await screen.findByRole("button", { name: /Save failed — retry/i });
    expect(retryBtn).toBeInTheDocument();

    await user.click(retryBtn);
    await waitFor(() => {
      expect(document.querySelector("time[datetime]")).toBeInTheDocument();
    });
  });

  it("C4: TemplateLibraryChooser renders 4 accessible radio cards, supports selection, and passes axe", async () => {
    const user = userEvent.setup();
    function ChooserHarness() {
      const [source, setSource] = useState<DraftTemplateSource>("phases");
      return (
        <main>
          <h1>New workflow</h1>
          <TemplateLibraryChooser value={source} onChange={setSource} hasCopyableWorkflows />
        </main>
      );
    }

    const { container } = renderUi(<ChooserHarness />);
    expect(screen.getAllByRole("radio")).toHaveLength(4);
    await user.click(screen.getByRole("radio", { name: /Blank workflow/i }));
    expect(screen.getByRole("radio", { name: /Blank workflow/i })).toBeChecked();

    await expectNoAxeViolations(container);
  });

  it("LD-27-11: PhaseListRail inline remove confirmation focuses Cancel, announces via live region, and returns focus to Remove on Cancel and Escape", async () => {
    const user = userEvent.setup();
    const initialStages: WorkflowStage[] = [
      makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] }),
      makeStage({ key: "review", customerLabel: "Review", statusKeys: ["in_review"] }),
    ];

    function RailHarness() {
      const [stages, setStages] = useState<WorkflowStage[]>(initialStages);
      return (
        <main>
          <h1>Phase rail focus</h1>
          <WorkflowStudioWorkspace
            stages={stages}
            onStagesChange={setStages}
            statusOptions={[
              { key: "new", label: "New", tone: "info" },
              { key: "in_review", label: "In review", tone: "info" },
            ]}
            workflowStatusKeys={["new", "in_review"]}
            issues={[]}
            validationOpen={false}
            onValidationOpenChange={() => {}}
          />
        </main>
      );
    }

    renderUi(<RailHarness />);
    const removeReview = screen.getByRole("button", { name: "Remove Review" });

    // 1. Open confirmation -> focus moves to Cancel and live region announces
    await user.click(removeReview);
    const cancelBtn = await screen.findByRole("button", { name: /^Cancel$/i });
    await waitFor(() => {
      expect(cancelBtn).toHaveFocus();
    });
    const rail = screen.getByRole("complementary", { name: "Workflow phases" });
    expect(within(rail).getByRole("status")).toHaveTextContent(
      "Confirm removing Review. Choose Confirm remove or Cancel.",
    );

    // 2. Click Cancel -> closes confirmation and returns focus to Remove Review
    await user.click(cancelBtn);
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: /Confirm removing Review/i })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Remove Review" })).toHaveFocus();
    });

    // 3. Re-open and press Escape -> closes confirmation and returns focus to Remove Review
    await user.click(screen.getByRole("button", { name: "Remove Review" }));
    const cancelBtnAgain = await screen.findByRole("button", { name: /^Cancel$/i });
    await waitFor(() => {
      expect(cancelBtnAgain).toHaveFocus();
    });
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: /Confirm removing Review/i })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Remove Review" })).toHaveFocus();
    });
  });

  it("LD-27-12: StudioValidationPanel closes instead of auto-opening a modal Drawer when viewport drops below 1280px", async () => {
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    let width = 1400;
    const listeners = new Set<() => void>();
    Object.defineProperty(window, "innerWidth", { configurable: true, get: () => width });
    window.matchMedia = vi.fn().mockImplementation(() => ({
      get matches() {
        return width >= 1280;
      },
      media: "(min-width: 1280px)",
      addEventListener: (_ev: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_ev: string, fn: () => void) => listeners.delete(fn),
    })) as unknown as typeof window.matchMedia;

    try {
      const onClose = vi.fn();
      function DockHarness() {
        const [open, setOpen] = useState(true);
        return (
          <StudioValidationPanel
            open={open}
            onClose={() => {
              onClose();
              setOpen(false);
            }}
            issues={[]}
            onJumpToIssue={() => {}}
          />
        );
      }

      renderUi(<DockHarness />);
      expect(screen.getByRole("complementary", { name: /Validation findings/i })).toBeInTheDocument();

      await act(async () => {
        width = 1024;
        for (const fn of listeners) fn();
        window.dispatchEvent(new Event("resize"));
      });

      await waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
      window.matchMedia = origMatchMedia;
    }
  });

  it("LD-27-14: PublishDraftRowAction parses draft stages with shared schema and shows open-in-Studio callout on invalid stage data", async () => {
    const user = userEvent.setup();
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: "draft-bad-stages",
      rowVersion: 2,
      definition: {
        version: 1,
        name: "Corrupt stage draft",
        states: [
          { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
        ],
        transitions: [],
        stages: [{ key: "BAD KEY WITH SPACES", customerLabel: "", statusKeys: [] }],
      },
    }));

    renderUi(
      <main>
        <PublishDraftRowAction
          draft={{
            publicId: "draft-bad-stages",
            name: "Corrupt stage draft",
            rowVersion: 2,
            newWorkflow: false,
            errorCount: 0,
          }}
        />
      </main>,
    );

    await user.click(screen.getByTestId("publish-draft-row"));
    expect(await screen.findByText(/Could not check disabled phase gates/i)).toBeInTheDocument();
    expect(screen.getByText(/Open this draft in the Workflow Studio/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Publish draft$/i })).not.toBeInTheDocument();
  });

  it("N-27be: PublishDraftRowAction fails closed with no Publish button and no drafts.publish call when drafts.get returns no definition", async () => {
    const user = userEvent.setup();
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: "draft-no-def",
      rowVersion: 1,
      definition: null,
    }));

    renderUi(
      <main>
        <PublishDraftRowAction
          draft={{
            publicId: "draft-no-def",
            name: "Missing definition draft",
            rowVersion: 1,
            newWorkflow: false,
            errorCount: 0,
          }}
        />
      </main>,
    );

    await user.click(screen.getByTestId("publish-draft-row"));
    expect(await screen.findByText(/Could not check disabled phase gates/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Publish draft|Publish version/i })).not.toBeInTheDocument();
    expect(calls.filter((c) => c.path === "orders.admin.workflows.drafts.publish")).toHaveLength(0);
  });

  it("N-27bd: leave guard skips same-path hash links and never intercepts //host or javascript: anchors", async () => {
    const user = userEvent.setup();
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: "draft-guard-1",
      workflowId: null,
      workflowKey: "guard_wf",
      name: "Guard workflow",
      rowVersion: 1,
      issues: [],
      publishable: true,
      layout: { nodes: [] },
      definition: {
        version: 1,
        name: "Guard workflow",
        states: [
          { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
        ],
        transitions: [{ from: "new", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        stages: [makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] })],
      },
    }));
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("orders.statusCatalog.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);

    const preventAnchorDefault = (event: React.MouseEvent<HTMLAnchorElement>) => event.preventDefault();
    const jsHref = ["javascript", ":void(0)"].join("");
    renderUi(
      <main id="main">
        <a href="/admin/workflows/drafts/draft-guard-1#section" onClick={preventAnchorDefault}>
          Same-path hash link
        </a>
        <a href="//evil.example.test/phish" onClick={preventAnchorDefault}>
          Protocol-relative link
        </a>
        <a href={jsHref} onClick={preventAnchorDefault}>
          Script link
        </a>
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-guard-1" },
    );

    const labelInput = await screen.findByLabelText(/Customer-facing phase label/i);
    await user.type(labelInput, " Edited");

    // 1. Same-path hash link must NOT open Leave without saving?
    await user.click(screen.getByRole("link", { name: "Same-path hash link" }));
    expect(screen.queryByText("Leave without saving?")).not.toBeInTheDocument();

    // 2. Protocol-relative //host must NOT be intercepted or reach navigate
    await user.click(screen.getByRole("link", { name: "Protocol-relative link" }));
    expect(screen.queryByText("Leave without saving?")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Customer-facing phase label/i)).toBeInTheDocument();

    // 3. javascript: href must NOT be intercepted or reach navigate
    await user.click(screen.getByRole("link", { name: "Script link" }));
    expect(screen.queryByText("Leave without saving?")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Customer-facing phase label/i)).toBeInTheDocument();
  });

  it("S27-2: StudioValidationPanel renders server issue messages verbatim as plain text", () => {
    const serverMsg = "Phase Intake: key intake was retired in a previous version.";
    renderUi(
      <main>
        <StudioValidationPanel
          open
          onClose={() => {}}
          issues={[{ severity: "error", code: "RETIRED_STAGE_KEY", path: "stages.0.key", message: serverMsg }]}
          onJumpToIssue={() => {}}
        />
      </main>,
    );
    expect(screen.getByText(serverMsg)).toBeInTheDocument();
  });

  it("S27-3 + N-27bj: Save draft restores focus to Save button after browser blurs disabled pending button", async () => {
    const user = userEvent.setup();
    let resolveSave: ((value: unknown) => void) | null = null;
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: "draft-s27-3",
      workflowPublicId: null,
      workflowKey: "focus_wf",
      name: "Focus workflow",
      rowVersion: 1,
      issues: [],
      publishable: true,
      layout: { nodes: [] },
      definition: {
        version: 1,
        name: "Focus workflow",
        states: [
          { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
        ],
        transitions: [{ from: "new", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        stages: [makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] })],
      },
    }));
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("orders.statusCatalog.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);
    handlers.set(
      "orders.admin.workflows.drafts.save",
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );

    renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-s27-3" },
    );

    const labelInput = await screen.findByLabelText(/Customer-facing phase label/i);
    await user.type(labelInput, " Updated");
    const saveBtn = screen.getByRole("button", { name: /^Save draft$/i });
    await user.click(saveBtn);

    // Reproduce real-browser focus loss when a button becomes disabled while save is in flight.
    await waitFor(() => {
      expect(saveBtn).toBeDisabled();
      expect(resolveSave).not.toBeNull();
    });
    act(() => {
      saveBtn.blur();
    });
    expect(document.activeElement).toBe(document.body);

    act(() => {
      resolveSave?.({
        publicId: "draft-s27-3",
        rowVersion: 2,
        issues: [],
        publishable: true,
        updatedAt: "2026-12-23T20:00:00.000Z",
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/^Saved$/i)).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(saveBtn).toHaveFocus();
    });
  });

  it("S27-4 + S27-8: moving phases to rail edges shifts focus to opposite Move button and disabled phases omit opacity-80", async () => {
    const user = userEvent.setup();
    function RailHarness() {
      const [stages, setStages] = useState<WorkflowStage[]>([
        makeStage({ key: "first", customerLabel: "First", statusKeys: ["new"] }),
        makeStage({ key: "second", customerLabel: "Second", statusKeys: ["in_review"], disabled: true }),
      ]);
      return (
        <main>
          <WorkflowStudioWorkspace
            stages={stages}
            onStagesChange={setStages}
            statusOptions={STATUS_OPTIONS}
            workflowStatusKeys={["new", "in_review", "completed"]}
            issues={[]}
            validationOpen={false}
            onValidationOpenChange={() => {}}
          />
        </main>
      );
    }

    renderUi(<RailHarness />);

    // S27-8: disabled phase list item must not use opacity-80
    const disabledItem = screen.getByRole("button", { name: /2\. Second/i }).closest("li");
    expect(disabledItem).not.toHaveClass("opacity-80");

    // S27-4: move Second up to top edge (index 0) -> focus shifts to Move Second down
    await user.click(screen.getByRole("button", { name: "Move Second up" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move Second down" }));
    });

    // Move Second back down to bottom edge (index 1) -> focus shifts to Move Second up
    await user.click(screen.getByRole("button", { name: "Move Second down" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move Second up" }));
    });
  });

  it("LD-27-17 + LD-27-19: PublishDraftDialog names each phase once for real server refusal sentences, gives Show a descriptive name, and announces once via focus", async () => {
    const user = userEvent.setup();
    const onJumpToIssue = vi.fn();
    const fieldMsg = "Phase 3 (Review): Choose at least one status.";
    const retiredMsg =
      "Phase 3 (Review): Phase key “intake” was used in an earlier published version of this workflow and retired. Restore that version or choose a new key.";
    const fallbackMsg = "Status list cannot be empty.";
    handlers.set("orders.admin.workflows.drafts.publish", () => {
      throw {
        data: {
          safe: {
            domainCode: "WORKFLOW_DRAFT_INVALID",
            reasonCode: "WORKFLOW_DRAFT_INVALID",
            safeMessage: "This draft has blocking problems and cannot be published yet.",
            details: {
              issues: [fieldMsg, retiredMsg, fallbackMsg],
              issuePaths: ["stages.2.statusKeys", "stages.2.key", "stages.2.statusKeys"],
              issueCodes: ["STAGE_FIELD_INVALID", "STAGE_KEY_RETIRED_REUSE", "STAGE_FIELD_INVALID"],
            },
          },
        },
      };
    });

    renderUi(
      <main>
        <PublishDraftDialog
          open
          onOpenChange={() => {}}
          draft={{
            publicId: "draft-ld27-17",
            name: "Default Workflow",
            rowVersion: 3,
            newWorkflow: false,
            defaultState: "already_default",
          }}
          stages={[
            { key: "intake", customerLabel: "Intake", staffLabel: "Intake" },
            { key: "prep", customerLabel: "Prep", staffLabel: "Prep" },
            { key: "review", customerLabel: "Review", staffLabel: "Review" },
          ]}
          onJumpToIssue={onJumpToIssue}
        />
      </main>,
    );

    await user.click(screen.getByRole("button", { name: /^Publish$/i }));
    const summaryBox = await screen.findByTestId("publish-blocking-summary");
    expect(summaryBox).toHaveAttribute("role", "region");
    // LD-27-19: moving focus to the summary is the single announcement; no nested assertive live region.
    expect(summaryBox.querySelector('[role="alert"], [aria-live="assertive"]')).toBeNull();
    await waitFor(() => {
      expect(summaryBox).toHaveFocus();
    });

    // LD-27-17: real server sentences already naming Phase 3 are NOT double-prefixed; fallback gets prefixed once.
    const items = Array.from(summaryBox.querySelectorAll("li"));
    expect(items).toHaveLength(3);
    expect(items[0]!.textContent).toContain(fieldMsg);
    expect(items[0]!.textContent?.match(/Phase 3/g)).toHaveLength(1);
    expect(items[1]!.textContent).toContain(retiredMsg);
    expect(items[1]!.textContent?.match(/Phase 3/g)).toHaveLength(1);
    expect(items[2]!.textContent).toContain("Phase 3 (Review): Status list cannot be empty.");
    expect(items[2]!.textContent?.match(/Phase 3/g)).toHaveLength(1);

    // LD-27-19: each Show button has an accessible name naming the phase and start of the issue.
    const showFieldBtn = screen.getByRole("button", {
      name: /^Show Phase 3 \(Review\): Choose at least one status\./i,
    });
    const showRetiredBtn = screen.getByRole("button", {
      name: /^Show Phase 3 \(Review\): Phase key “intake” was used in an earlier published version/i,
    });
    expect(showRetiredBtn).toBeInTheDocument();

    await user.click(showFieldBtn);
    expect(onJumpToIssue).toHaveBeenCalledWith(
      expect.objectContaining({ path: "stages.2.statusKeys", message: fieldMsg }),
    );
  });

  it("LD-27-16: WorkflowDesignerPage passes all three default states (already_default, not_default, unknown) into PublishDraftDialog", async () => {
    const user = userEvent.setup();
    const WF_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const OTHER_WF_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const draftPayload = {
      publicId: "draft-ld27-16-studio",
      workflowPublicId: WF_ID,
      workflowKey: "std_wf",
      name: "Standard Workflow",
      rowVersion: 2,
      issues: [],
      publishable: true,
      layout: { nodes: [] },
      definition: {
        version: 1,
        name: "Standard Workflow",
        states: [
          { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
        ],
        transitions: [{ from: "new", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        stages: [makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] })],
      },
    };
    handlers.set("orders.admin.workflows.drafts.get", () => draftPayload);
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("orders.statusCatalog.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);
    handlers.set("orders.admin.workflows.drafts.publish", () => ({
      workflowPublicId: WF_ID,
      versionNumber: 2,
      isDefault: true,
    }));

    // 1. Known already default -> no checkbox, plain sentence, sends makeDefault: false
    handlers.set("orders.admin.workflows.list", () => [
      { publicId: WF_ID, key: "std_wf", name: "Standard Workflow", isDefault: true },
    ]);
    const r1 = renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-ld27-16-studio" },
    );
    await screen.findByLabelText(/Customer-facing phase label/i);
    await user.click(screen.getByRole("button", { name: /^Publish$/i }));
    await screen.findByTestId("publish-already-default-note");
    expect(screen.queryByRole("checkbox", { name: /Use for new orders/i })).not.toBeInTheDocument();
    expect(screen.getByText(/This workflow is already the default, so new orders will use this version once published\./i)).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: /^Publish$/i }).at(-1)!);
    await waitFor(() => {
      const pub = calls.find((c) => c.path === "orders.admin.workflows.drafts.publish");
      expect(pub?.input).toMatchObject({ draftId: "draft-ld27-16-studio", makeDefault: false });
    });
    r1.unmount();

    // 2. Known not default -> checkbox + standard copy
    handlers.set("orders.admin.workflows.list", () => [
      { publicId: WF_ID, key: "std_wf", name: "Standard Workflow", isDefault: false },
      { publicId: OTHER_WF_ID, key: "other_wf", name: "Other Workflow", isDefault: true },
    ]);
    const r2 = renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-ld27-16-studio" },
    );
    await screen.findByLabelText(/Customer-facing phase label/i);
    await user.click(screen.getByRole("button", { name: /^Publish$/i }));
    expect(await screen.findByRole("checkbox", { name: /Use for new orders/i })).toBeInTheDocument();
    expect(screen.getByText(/If you leave this off, the current default stays as it is\./i)).toBeInTheDocument();
    r2.unmount();

    // 3. Unknown (workflows.list unavailable) -> checkbox + neutral copy, never "the current default stays as it is"
    handlers.set("orders.admin.workflows.list", () => {
      throw new Error("list unavailable");
    });
    renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-ld27-16-studio" },
    );
    await screen.findByLabelText(/Customer-facing phase label/i);
    await user.click(screen.getByRole("button", { name: /^Publish$/i }));
    expect(await screen.findByRole("checkbox", { name: /Use for new orders/i })).toBeInTheDocument();
    expect(screen.getByText(/Turn this on to ensure new orders use this workflow once published\./i)).toBeInTheDocument();
    expect(screen.queryByText(/the current default stays as it is/i)).not.toBeInTheDocument();
  });

  it("LD-27-16: AdminWorkflowsPage PublishDraftRowAction handles already_default, not_default, and unknown states", async () => {
    const user = userEvent.setup();
    const WF_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const OTHER_WF_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const DRAFT_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

    handlers.set("orders.admin.workflows.drafts.list", () => [
      {
        publicId: DRAFT_ID,
        workflowPublicId: WF_ID,
        workflowKey: "std_wf",
        name: "Standard Workflow",
        rowVersion: 2,
        errorCount: 0,
        warningCount: 0,
        updatedAt: "2026-12-23T20:00:00.000Z",
      },
    ]);
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: DRAFT_ID,
      workflowPublicId: WF_ID,
      workflowKey: "std_wf",
      name: "Standard Workflow",
      rowVersion: 2,
      definition: {
        version: 1,
        name: "Standard Workflow",
        states: [
          { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
        ],
        transitions: [{ from: "new", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        stages: [makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] })],
      },
    }));

    const mkWfRow = (publicId: string, workflowKey: string, name: string, isDefault: boolean) => ({
      publicId,
      workflowKey,
      name,
      isDefault,
      versionNumber: 1,
      currentVersionPublicId: "01ARZ3NDEKTSV4RRFFQ69G5FAY",
      draftPublicId: null,
      definition: {
        version: 1,
        name,
        states: [
          { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
        ],
        transitions: [{ from: "new", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        stages: [makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] })],
      },
      updatedAt: "2026-12-23T20:00:00.000Z",
    });

    // 1. Known already default
    handlers.set("orders.admin.workflows.list", () => [
      mkWfRow(WF_ID, "std_wf", "Standard Workflow", true),
    ]);
    const r1 = renderUi(
      <main id="main">
        <AdminWorkflowsPage />
      </main>,
      { path: "/admin/workflows" },
    );
    await user.click((await screen.findAllByRole("button", { name: /Publish draft Standard Workflow/i }))[0]!);
    await screen.findByTestId("publish-already-default-note");
    expect(screen.queryByRole("checkbox", { name: /Use for new orders/i })).not.toBeInTheDocument();
    r1.unmount();

    // 2. Known not default
    handlers.set("orders.admin.workflows.list", () => [
      mkWfRow(WF_ID, "std_wf", "Standard Workflow", false),
      mkWfRow(OTHER_WF_ID, "other_wf", "Other Workflow", true),
    ]);
    const r2 = renderUi(
      <main id="main">
        <AdminWorkflowsPage />
      </main>,
      { path: "/admin/workflows" },
    );
    await user.click((await screen.findAllByRole("button", { name: /Publish draft Standard Workflow/i }))[0]!);
    expect(await screen.findByRole("checkbox", { name: /Use for new orders/i })).toBeInTheDocument();
    expect(screen.getByText(/If you leave this off, the current default stays as it is\./i)).toBeInTheDocument();
    r2.unmount();

    // 3. Unknown (target workflow not present in list)
    handlers.set("orders.admin.workflows.list", () => [
      mkWfRow(OTHER_WF_ID, "other_wf", "Other Workflow", true),
    ]);
    renderUi(
      <main id="main">
        <AdminWorkflowsPage />
      </main>,
      { path: "/admin/workflows" },
    );
    await user.click((await screen.findAllByRole("button", { name: /Publish draft Standard Workflow/i }))[0]!);
    expect(await screen.findByRole("checkbox", { name: /Use for new orders/i })).toBeInTheDocument();
    expect(screen.getByText(/Turn this on to ensure new orders use this workflow once published\./i)).toBeInTheDocument();
    expect(screen.queryByText(/the current default stays as it is/i)).not.toBeInTheDocument();
  });

  it("LD-27-23 N-27ci/N-27ck/N-27cn: statuses group keeps required in accessible name, Show lands on exact target per path (including webhookTargetKey and fileSync), and focus never lands on Disable/Enable phase", async () => {
    const user = userEvent.setup();
    const issueKinds: Array<{
      code: string;
      path: string;
      message: string;
      severity: "error" | "warning";
      assertTarget: (active: Element | null, activePanel: Element | null) => void;
    }> = [
      {
        code: "STAGE_STATUSES_EMPTY",
        path: "stages.0.statusKeys",
        message: "Phase 1 (Intake): Choose at least one status.",
        severity: "error",
        assertTarget: (active) => {
          const fieldset = document.querySelector('[data-issue-path="stages.0.statusKeys"]');
          expect(fieldset?.contains(active)).toBe(true);
        },
      },
      {
        code: "STAGE_LABEL_REQUIRED",
        path: "stages.0.customerLabel",
        message: "Phase 1 (Intake): Enter a customer-facing label.",
        severity: "error",
        assertTarget: (active) => {
          expect(active?.getAttribute("data-issue-path")).toBe("stages.0.customerLabel");
        },
      },
      {
        code: "STAGE_KEY_RETIRED",
        path: "stages.0.key",
        message: "Phase 1 (Intake): Phase key is retired.",
        severity: "error",
        assertTarget: (active) => {
          expect(active?.getAttribute("data-issue-path")).toBe("stages.0.key");
        },
      },
      {
        code: "STAGE_WEIGHT_INVALID",
        path: "stages.0.weight",
        message: "Phase 1 (Intake): Weight must be at least 1.",
        severity: "error",
        assertTarget: (active) => {
          expect(active?.getAttribute("data-issue-path")).toBe("stages.0.weight");
        },
      },
      {
        code: "STAGE_ACTIONS_REVIEW",
        path: "stages.0.actions",
        message: "Phase 1 (Intake): Review customer actions.",
        severity: "warning",
        assertTarget: (active) => {
          const fieldset = document.querySelector('[data-issue-path="stages.0.actions"]');
          expect(active).toBe(fieldset);
          expect(active?.tagName).toBe("FIELDSET");
        },
      },
      {
        code: "STAGE_TASKS_REVIEW",
        path: "stages.0.adminTasks",
        message: "Phase 1 (Intake): Review administrator tasks.",
        severity: "warning",
        assertTarget: (active) => {
          const fieldset = document.querySelector('[data-issue-path="stages.0.adminTasks"]');
          expect(active).toBe(fieldset);
          expect(active?.tagName).toBe("FIELDSET");
        },
      },
      {
        code: "STAGE_QUESTION_PROMPT_REQUIRED",
        path: "stages.0.questions.0.prompt",
        message: "Phase 1 (Intake): Enter a question prompt.",
        severity: "error",
        assertTarget: (active, activePanel) => {
          expect(activePanel?.contains(active)).toBe(true);
          expect(["INPUT", "TEXTAREA"]).toContain(active?.tagName);
        },
      },
      {
        code: "STAGE_WEBHOOK_INVALID",
        path: "stages.0.stageActions.webhookTargetKey",
        message: "Phase 1 (Intake): Selected webhook target is unavailable.",
        severity: "error",
        assertTarget: (active) => {
          expect(active?.getAttribute("aria-label")).toBe("Webhook target");
        },
      },
      {
        code: "STAGE_FILESYNC_INVALID",
        path: "stages.0.fileSync",
        message: "Phase 1 (Intake): Selected file sync destination is unavailable.",
        severity: "error",
        assertTarget: (active) => {
          expect(active?.getAttribute("aria-label")).toBe("Originals sync target");
        },
      },
    ];
    const stageWithQuestion = {
      ...makeStage({ key: "intake", customerLabel: "Intake" }),
      statusKeys: [],
      questions: [
        {
          key: "q1",
          prompt: "",
          answerType: "short_text",
          required: false,
          options: [],
          helpText: null,
        },
      ],
    };

    const slotRegistry = {
      has: (name: string) => name === "webhook" || name === "fileSync",
      render: (name: string) => {
        if (name === "webhook") {
          return <select aria-label="Webhook target" defaultValue=""><option value="">None</option></select>;
        }
        if (name === "fileSync") {
          return <select aria-label="Originals sync target" defaultValue=""><option value="">None</option></select>;
        }
        return null;
      },
    };

    renderUi(
      <main id="main">
        <WorkflowStudioWorkspace
          stages={[stageWithQuestion]}
          onStagesChange={() => undefined}
          statusOptions={[
            { key: "new", label: "New", tone: "info" },
            { key: "review", label: "Review", tone: "warning" },
          ]}
          workflowStatusKeys={["new", "review"]}
          issues={issueKinds}
          slots={slotRegistry}
          validationOpen={true}
          onValidationOpenChange={() => undefined}
        />
      </main>,
    );

    const panel = screen.getByRole("complementary", { name: "Validation findings" });
    const disableBtn = screen.getByRole("button", { name: /Disable phase|Enable phase/i });

    for (const issue of issueKinds) {
      const btn = within(panel).getByRole("button", { name: new RegExp(issue.message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") });
      await user.click(btn);
      await waitFor(() => {
        const activePanel = document.querySelector("#studio-phase-settings [role='tabpanel']");
        expect(document.activeElement).not.toBeNull();
        expect(document.activeElement).not.toBe(document.body);
        expect(document.activeElement).not.toBe(disableBtn);
        expect(activePanel?.contains(document.activeElement)).toBe(true);
        issue.assertTarget(document.activeElement, activePanel);
      });
    }

    // N-27ci: switch back to Content tab and confirm statuses fieldset legend still announces "(required)"
    await user.click(screen.getByRole("tab", { name: "Content" }));
    expect(screen.getByRole("group", { name: /Statuses in this phase.*required/i })).toBeInTheDocument();
  });

  it("LD-27-23 N-27ck: Show fallback stays inside the active tabpanel heading when no panel control is focusable and never lands on Disable phase", async () => {
    const user = userEvent.setup();
    renderUi(
      <main id="main">
        <WorkflowStudioWorkspace
          stages={[makeStage({ key: "intake", customerLabel: "Intake" })]}
          onStagesChange={() => undefined}
          statusOptions={[{ key: "new", label: "New", tone: "info" }]}
          workflowStatusKeys={["new"]}
          issues={[
            {
              code: "STAGE_WEBHOOK_INVALID",
              path: "stages.0.stageActions.webhookTargetKey",
              message: "Phase 1 (Intake): Webhook slot unavailable.",
              severity: "error",
            },
          ]}
          validationOpen={true}
          onValidationOpenChange={() => undefined}
        />
      </main>,
    );

    const panel = screen.getByRole("complementary", { name: "Validation findings" });
    const disableBtn = screen.getByRole("button", { name: /Disable phase|Enable phase/i });
    const showBtn = within(panel).getByRole("button", { name: /webhook slot unavailable/i });
    await user.click(showBtn);

    await waitFor(() => {
      const activePanel = document.querySelector("#studio-phase-settings [role='tabpanel']");
      expect(document.activeElement).not.toBe(disableBtn);
      expect(activePanel?.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.tagName).toBe("H3");
    });
  });

  function assertAllowedShowLanding(
    el: Element | null,
    expectedKind: "text-entry" | "fieldset" | "heading" | "any-allowed",
  ) {
    expect(el).not.toBeNull();
    expect(el).not.toBe(document.body);
    const tag = el!.tagName;
    const role = el!.getAttribute("role");
    expect(tag).not.toBe("BUTTON");
    expect(tag).not.toBe("A");
    expect(role).not.toBe("button");
    expect(role).not.toBe("switch");
    expect(role).not.toBe("checkbox");
    expect(role).not.toBe("radio");
    expect(role).not.toBe("link");
    if (tag === "INPUT") {
      const type = (el!.getAttribute("type") ?? "text").toLowerCase();
      expect(["checkbox", "radio", "button", "submit", "reset", "hidden"]).not.toContain(type);
    }
    const isTextEntry = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    const isFieldset = tag === "FIELDSET" && el!.hasAttribute("tabindex");
    const isHeading = /^H[1-4]$/.test(tag) && el!.hasAttribute("tabindex");
    const isStepProblems = el!.id === "wf-step-problems" && el!.hasAttribute("tabindex");
    expect(isTextEntry || isFieldset || isHeading || isStepProblems).toBe(true);
    if (expectedKind === "text-entry") expect(isTextEntry).toBe(true);
    if (expectedKind === "fieldset") expect(isFieldset).toBe(true);
    if (expectedKind === "heading") expect(isHeading || isStepProblems).toBe(true);
  }

  it("LD-27-24 N-27co/N-27cp: table-driven Show focus over all enumerated stages.* producer paths with real PhaseFileSyncSlot and PhaseWebhookSlot", async () => {
    const user = userEvent.setup();
    handlers.set("storage.fileSync.listTargets", () => [
      { id: "target-1", displayName: "Primary library", enabled: true },
    ]);
    handlers.set("integrations.workflowWebhooks.listOptions", () => [
      {
        targetKey: "sub-alpha",
        label: "Alpha outbound",
        kind: "subscription",
        configured: true,
        enabled: true,
        signingEnabled: true,
      },
    ]);

    const realSlotRegistry = {
      has: (name: string) => name === "fileSync" || name === "webhook",
      render: (name: string, props: PhaseSlotProps<unknown>) => {
        if (name === "fileSync") {
          return <PhaseFileSyncSlot {...(props as PhaseSlotProps<PhaseFileSyncSlotValue>)} />;
        }
        if (name === "webhook") {
          return <PhaseWebhookSlot {...(props as PhaseSlotProps<PhaseWebhookSlotValue>)} />;
        }
        return null;
      },
    };

    const twoQuestions = [
      {
        key: "payment_ref",
        prompt: "Payment reference",
        required: true,
      },
      {
        key: "payment_ref",
        prompt: "Duplicate payment reference",
        required: false,
      },
    ];

    const stageRows: ReadonlyArray<{
      code: string;
      path: string;
      message: string;
      severity: "error" | "warning";
      expectedKind: "text-entry" | "fieldset" | "heading";
      assertSpecific?: (active: Element | null) => void;
    }> = [
      { code: "STAGE_KEY_INVALID", path: "stages.0.key", message: "Path check: stages.0.key", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_LABEL_EMPTY", path: "stages.0.customerLabel", message: "Path check: stages.0.customerLabel", severity: "error", expectedKind: "text-entry" },
      { code: "TEXT_MARKUP", path: "stages.0.staffLabel", message: "Path check: stages.0.staffLabel", severity: "error", expectedKind: "text-entry" },
      {
        code: "STAGE_STATUSES_EMPTY",
        path: "stages.0.statusKeys",
        message: "Path check: stages.0.statusKeys",
        severity: "error",
        expectedKind: "fieldset",
        assertSpecific: (el) => expect(el?.getAttribute("data-issue-path")).toBe("stages.0.statusKeys"),
      },
      {
        code: "STAGE_STATUS_UNKNOWN",
        path: "stages.0.statusKeys.0",
        message: "Path check: stages.0.statusKeys.0",
        severity: "error",
        expectedKind: "fieldset",
        assertSpecific: (el) => expect(el?.getAttribute("data-issue-path")).toBe("stages.0.statusKeys"),
      },
      {
        code: "STAGE_ACTIONS_REVIEW",
        path: "stages.0.actions",
        message: "Path check: stages.0.actions",
        severity: "warning",
        expectedKind: "fieldset",
        assertSpecific: (el) => expect(el?.getAttribute("data-issue-path")).toBe("stages.0.actions"),
      },
      { code: "STAGE_CONTENT_REVIEW", path: "stages.0.content", message: "Path check: stages.0.content", severity: "warning", expectedKind: "text-entry" },
      { code: "STAGE_CONTENT_MARKUP", path: "stages.0.content.markdown", message: "Path check: stages.0.content.markdown", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_PROGRESSION_INVALID", path: "stages.0.progression", message: "Path check: stages.0.progression", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_DECISION_EMPTY", path: "stages.0.decisionMessage", message: "Path check: stages.0.decisionMessage", severity: "warning", expectedKind: "text-entry" },
      { code: "STAGE_INITIAL_DISABLED", path: "stages.0.disabled", message: "Path check: stages.0.disabled", severity: "error", expectedKind: "text-entry" },
      {
        code: "STAGE_QUESTIONS_ACTION_OFF",
        path: "stages.0.questions",
        message: "Path check: stages.0.questions (2 questions)",
        severity: "warning",
        expectedKind: "text-entry",
        assertSpecific: (el) => {
          expect(el?.tagName).toBe("TEXTAREA");
          expect((el as HTMLTextAreaElement).value).toBe("Payment reference");
        },
      },
      {
        code: "STAGE_QUESTION_KEY_DUPLICATE",
        path: "stages.0.questions.1.key",
        message: "Path check: stages.0.questions.1.key",
        severity: "error",
        expectedKind: "text-entry",
        assertSpecific: (el) => {
          expect(el?.tagName).toBe("TEXTAREA");
          expect((el as HTMLTextAreaElement).value).toBe("Duplicate payment reference");
        },
      },
      {
        code: "STAGE_QUESTION_PROMPT_REQUIRED",
        path: "stages.0.questions.0.prompt",
        message: "Path check: stages.0.questions.0.prompt",
        severity: "error",
        expectedKind: "text-entry",
        assertSpecific: (el) => expect(el?.tagName).toBe("TEXTAREA"),
      },
      { code: "STAGE_COMPLETES_ON_INVALID", path: "stages.0.completesOn", message: "Path check: stages.0.completesOn", severity: "error", expectedKind: "text-entry" },
      {
        code: "STAGE_ACCEPTANCE_UNUSED",
        path: "stages.0.adminTasks",
        message: "Path check: stages.0.adminTasks",
        severity: "warning",
        expectedKind: "fieldset",
        assertSpecific: (el) => expect(el?.getAttribute("data-issue-path")).toBe("stages.0.adminTasks"),
      },
      { code: "STAGE_ACK_POLICY_REQUIRED", path: "stages.0.acknowledgement.policyPublicId", message: "Path check: stages.0.acknowledgement.policyPublicId", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_ACK_SIG_INVALID", path: "stages.0.acknowledgement.signatureMode", message: "Path check: stages.0.acknowledgement.signatureMode", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_ACK_SOURCE_INVALID", path: "stages.0.acknowledgement.source", message: "Path check: stages.0.acknowledgement.source", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_ACTION_STATUS_UNKNOWN", path: "stages.0.stageActions.setStatusKey", message: "Path check: stages.0.stageActions.setStatusKey", severity: "error", expectedKind: "text-entry" },
      {
        code: "STAGE_WEBHOOK_MISSING",
        path: "stages.0.stageActions.webhookTargetKey",
        message: "Path check: stages.0.stageActions.webhookTargetKey",
        severity: "warning",
        expectedKind: "text-entry",
        assertSpecific: (el) => expect(el?.tagName).toBe("SELECT"),
      },
      { code: "STAGE_COMPLETION_INVALID", path: "stages.0.stageActions.completion", message: "Path check: stages.0.stageActions.completion", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_WEIGHT_RANGE", path: "stages.0.weight", message: "Path check: stages.0.weight", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_GOV_MAX_MB", path: "stages.0.governance.maxFileMb", message: "Path check: stages.0.governance.maxFileMb", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_FOLDER_DOCS", path: "stages.0.folders.documents", message: "Path check: stages.0.folders.documents", severity: "error", expectedKind: "text-entry" },
      { code: "STAGE_FOLDER_AUDIO", path: "stages.0.folders.audio", message: "Path check: stages.0.folders.audio", severity: "error", expectedKind: "text-entry" },
      {
        code: "STAGE_FILESYNC_TARGET_MISSING",
        path: "stages.0.fileSync",
        message: "Path check: stages.0.fileSync",
        severity: "warning",
        expectedKind: "text-entry",
        assertSpecific: (el) => {
          expect(el?.tagName).toBe("SELECT");
          expect(el?.closest("[data-rp-file-sync-targets]")).not.toBeNull();
        },
      },
    ];

    const stageWithTwoQuestions: WorkflowStage = {
      ...makeStage({ key: "intake", customerLabel: "Intake" }),
      questions: twoQuestions,
    };

    const { unmount } = renderUi(
      <main id="main">
        <WorkflowStudioWorkspace
          stages={[stageWithTwoQuestions]}
          onStagesChange={() => undefined}
          statusOptions={[
            { key: "new", label: "New", tone: "info" },
            { key: "review", label: "Review", tone: "warning" },
          ]}
          workflowStatusKeys={["new", "review"]}
          issues={stageRows}
          slots={realSlotRegistry}
          validationOpen={true}
          onValidationOpenChange={() => undefined}
        />
      </main>,
    );

    const panel = screen.getByRole("complementary", { name: "Validation findings" });
    const disableBtn = screen.getByRole("button", { name: /Disable phase|Enable phase/i });

    for (const row of stageRows) {
      const btn = within(panel).getByRole("button", {
        name: `${row.message}${row.code}`,
      });
      await user.click(btn);
      await waitFor(() => {
        const activePanel = document.querySelector("#studio-phase-settings [role='tabpanel']");
        expect(document.activeElement).not.toBe(disableBtn);
        expect(activePanel?.contains(document.activeElement)).toBe(true);
        assertAllowedShowLanding(document.activeElement, row.expectedKind);
        row.assertSpecific?.(document.activeElement);
      });
    }
    unmount();

    // Also verify stages.0.questions with 1 question (must land on Question 1 textarea, never "Remove question 1")
    // and with 0 questions (must land on panel H3 heading, never "Add question").
    for (const count of [1, 0] as const) {
      const stageForCount: WorkflowStage = {
        ...makeStage({ key: "intake", customerLabel: "Intake" }),
        questions: count === 1 ? [twoQuestions[0]!] : [],
      };
      const rendered = renderUi(
        <main id="main">
          <WorkflowStudioWorkspace
            stages={[stageForCount]}
            onStagesChange={() => undefined}
            statusOptions={[{ key: "new", label: "New", tone: "info" }]}
            workflowStatusKeys={["new"]}
            issues={[
              {
                code: "STAGE_QUESTIONS_ACTION_OFF",
                path: "stages.0.questions",
                message: `Questions count ${count} warning`,
                severity: "warning",
              },
            ]}
            validationOpen={true}
            onValidationOpenChange={() => undefined}
          />
        </main>,
      );
      const p = screen.getByRole("complementary", { name: "Validation findings" });
      await user.click(within(p).getByRole("button", { name: new RegExp(`Questions count ${count} warning`, "i") }));
      await waitFor(() => {
        const activePanel = document.querySelector("#studio-phase-settings [role='tabpanel']");
        expect(activePanel?.contains(document.activeElement)).toBe(true);
        assertAllowedShowLanding(document.activeElement, count === 1 ? "text-entry" : "heading");
      });
      rendered.unmount();
    }
  });

  describe("N-27cr (LD-27-25): PhaseQuestionsSection reorder focus & stable row keys", () => {
    function renderQuestionsHarness(initial: readonly StageQuestionTemplate[]) {
      let latest: StageQuestionTemplate[] = [...initial];
      function Harness() {
        const [items, setItems] = useState<StageQuestionTemplate[]>(() => [...initial]);
        return (
          <main>
            <PhaseQuestionsSection
              questions={items}
              onChange={(next) => {
                latest = next;
                setItems(next);
              }}
              errors={{}}
              disabled={false}
              id={(suffix) => `q-test-${suffix}`}
              stageIndex={0}
              stageLabel="Intake"
            />
          </main>
        );
      }
      const rendered = renderUi(<Harness />);
      return { ...rendered, getLatest: () => latest };
    }

    const THREE_QUESTIONS: StageQuestionTemplate[] = [
      { key: "q_1", prompt: "First", required: false },
      { key: "q_2", prompt: "Second", required: true },
      { key: "q_3", prompt: "Third", required: false },
    ];

    it("moves Q2 up to top without remounting, focuses opposite Move down button, keeps typed text and order", async () => {
      const user = userEvent.setup();
      const { getLatest } = renderQuestionsHarness(THREE_QUESTIONS);
      const q2Input = screen.getByLabelText(/Question 2 prompt/i);
      const q2RowBefore = q2Input.closest("li");
      await user.type(q2Input, " edited");
      const moveUp = screen.getByRole("button", { name: "Move question 2 up" });
      await user.click(moveUp);

      const expectedBtn = screen.getByRole("button", { name: "Move question 1 down" });
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(expectedBtn);
      expect(screen.getByLabelText(/Question 1 prompt/i)).toHaveValue("Second edited");
      expect(screen.getByLabelText(/Question 1 prompt/i).closest("li")).toBe(q2RowBefore);
      expect(getLatest().map((q) => [q.key, q.prompt])).toEqual([
        ["q_2", "Second edited"],
        ["q_1", "First"],
        ["q_3", "Third"],
      ]);
    });

    it("moves Q2 down to bottom without remounting, focuses opposite Move up button, keeps typed text and order", async () => {
      const user = userEvent.setup();
      const { getLatest } = renderQuestionsHarness(THREE_QUESTIONS);
      const q2Input = screen.getByLabelText(/Question 2 prompt/i);
      const q2RowBefore = q2Input.closest("li");
      await user.type(q2Input, " moved");
      await user.click(screen.getByRole("button", { name: "Move question 2 down" }));

      const expectedBtn = screen.getByRole("button", { name: "Move question 3 up" });
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(expectedBtn);
      expect(screen.getByLabelText(/Question 3 prompt/i)).toHaveValue("Second moved");
      expect(screen.getByLabelText(/Question 3 prompt/i).closest("li")).toBe(q2RowBefore);
      expect(getLatest().map((q) => [q.key, q.prompt])).toEqual([
        ["q_1", "First"],
        ["q_3", "Third"],
        ["q_2", "Second moved"],
      ]);
    });

    it("moves Q1 down into middle, keeps focus on same-direction Move down button, preserves typed text and order", async () => {
      const user = userEvent.setup();
      const { getLatest } = renderQuestionsHarness(THREE_QUESTIONS);
      const q1Input = screen.getByLabelText(/Question 1 prompt/i);
      const q1RowBefore = q1Input.closest("li");
      await user.type(q1Input, " draft");
      await user.click(screen.getByRole("button", { name: "Move question 1 down" }));

      const expectedBtn = screen.getByRole("button", { name: "Move question 2 down" });
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(expectedBtn);
      expect(screen.getByLabelText(/Question 2 prompt/i)).toHaveValue("First draft");
      expect(screen.getByLabelText(/Question 2 prompt/i).closest("li")).toBe(q1RowBefore);
      expect(getLatest().map((q) => [q.key, q.prompt])).toEqual([
        ["q_2", "Second"],
        ["q_1", "First draft"],
        ["q_3", "Third"],
      ]);
    });

    it("moves Q3 up into middle, keeps focus on same-direction Move up button, preserves typed text and order", async () => {
      const user = userEvent.setup();
      const { getLatest } = renderQuestionsHarness(THREE_QUESTIONS);
      const q3Input = screen.getByLabelText(/Question 3 prompt/i);
      const q3RowBefore = q3Input.closest("li");
      await user.type(q3Input, " updated");
      await user.click(screen.getByRole("button", { name: "Move question 3 up" }));

      const expectedBtn = screen.getByRole("button", { name: "Move question 2 up" });
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(expectedBtn);
      expect(screen.getByLabelText(/Question 2 prompt/i)).toHaveValue("Third updated");
      expect(screen.getByLabelText(/Question 2 prompt/i).closest("li")).toBe(q3RowBefore);
      expect(getLatest().map((q) => [q.key, q.prompt])).toEqual([
        ["q_1", "First"],
        ["q_3", "Third updated"],
        ["q_2", "Second"],
      ]);
    });

    it("reorders a duplicate-key pair cleanly by position without key collision or focus drop", async () => {
      const user = userEvent.setup();
      const { getLatest } = renderQuestionsHarness([
        { key: "dup_key", prompt: "Dup A", required: false },
        { key: "dup_key", prompt: "Dup B", required: true },
      ]);
      const textareas = screen.getAllByRole("textbox");
      await user.type(textareas[1]!, " edited");
      await user.click(screen.getByRole("button", { name: "Move question 2 up" }));

      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move question 1 down" }));
      expect(getLatest().map((q) => [q.key, q.prompt])).toEqual([
        ["dup_key", "Dup B edited"],
        ["dup_key", "Dup A"],
      ]);

      await user.click(screen.getByRole("button", { name: "Move question 1 down" }));
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move question 2 up" }));
      expect(getLatest().map((q) => [q.key, q.prompt])).toEqual([
        ["dup_key", "Dup A"],
        ["dup_key", "Dup B edited"],
      ]);
    });
  });

  describe("LD-27-25 B/C/D: DraftEditor S27-16/S27-17 non-stage Show & S27-18 duplicate question ids", () => {
    function setupDraftWithIssues(draftId: string) {
      const WF_ID = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
      handlers.set("orders.admin.workflows.drafts.get", () => ({
        publicId: draftId,
        workflowPublicId: WF_ID,
        workflowKey: "ld2725_wf",
        name: "LD-27-25 Workflow",
        rowVersion: 1,
        publishable: false,
        layout: { nodes: [] },
        issues: [
          {
            severity: "error",
            code: "STATE_UNREACHABLE",
            path: "states.2",
            message: "Status Orphan is never reached from the starting status.",
          },
          {
            severity: "error",
            code: "TRANSITION_NOBODY",
            path: "transitions.0.allowedBy",
            message: "Choose at least one role that may move orders from New to Completed.",
          },
          {
            severity: "error",
            code: "STAGE_QUESTION_KEY_DUPLICATE",
            path: "stages.0.questions.1.key",
            message: "Duplicate question key dup_key.",
          },
        ],
        definition: {
          version: 1,
          name: "LD-27-25 Workflow",
          states: [
            { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
            { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
            { key: "orphan", label: "Orphan", customerLabel: "Orphan", kind: "normal", tone: "neutral" },
          ],
          transitions: [
            { from: "new", to: "completed", allowedBy: [], notifyCustomer: false, requiresNote: false },
          ],
          stages: [
            makeStage({
              key: "intake",
              customerLabel: "Intake",
              statusKeys: ["new"],
              questions: [
                { key: "dup_key", prompt: "First duplicate", required: false },
                { key: "dup_key", prompt: "Second duplicate", required: true },
              ],
            }),
          ],
        },
      }));
      handlers.set("orders.admin.statuses.list", () => []);
      handlers.set("orders.statusCatalog.list", () => []);
      handlers.set("compliance.policies.listPublished", () => []);
      handlers.set("storage.fileSync.listTargets", () => []);
      handlers.set("orders.admin.workflows.list", () => [
        { publicId: WF_ID, key: "ld2725_wf", name: "LD-27-25 Workflow", isDefault: false },
      ]);
    }

    function setViewportDesktop(isDesktop: boolean) {
      const originalInnerWidth = window.innerWidth;
      const originalMatchMedia = window.matchMedia;
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: isDesktop ? 1440 : 320 });
      window.matchMedia = ((query: string) => ({
        matches: query.includes("min-width: 1280px") ? isDesktop : false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia;
      return () => {
        Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalInnerWidth });
        window.matchMedia = originalMatchMedia;
      };
    }

    for (const mode of [
      { label: "narrow (320px real Drawer)", isDesktop: false },
      { label: "wide (1440px docked panel)", isDesktop: true },
    ]) {
      it(`S27-16 + S27-17 (${mode.label}): real DraftEditor Show on STATE_UNREACHABLE lands on named #wf-step-problems group inside transitions step`, async () => {
        const restoreViewport = setViewportDesktop(mode.isDesktop);
        try {
          const user = userEvent.setup();
          setupDraftWithIssues(`draft-ld2725-unreach-${mode.isDesktop ? "wide" : "narrow"}`);
          renderUi(
            <main id="main">
              <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
            </main>,
            { path: `/admin/workflows/drafts/draft-ld2725-unreach-${mode.isDesktop ? "wide" : "narrow"}` },
          );
          await screen.findByLabelText(/Customer-facing phase label/i);

          if (!mode.isDesktop) {
            await user.click(screen.getByRole("button", { name: /^Validation/i }));
            await screen.findByRole("dialog", { name: /Validation/i });
          }

          await user.click(screen.getByRole("button", { name: /Status Orphan is never reached/i }));

          await waitFor(() => {
            const active = document.activeElement as HTMLElement | null;
            expect(active).not.toBeNull();
            expect(active).not.toBe(document.body);
            expect(active?.isConnected).toBe(true);
            expect(active?.id).toBe("wf-step-problems");
            expect(active?.getAttribute("role")).toBe("group");
            const accessibleName = active?.getAttribute("aria-label") || active?.getAttribute("aria-labelledby");
            expect(Boolean(accessibleName && accessibleName.trim().length > 0)).toBe(true);
          });
          // Confirm we are on the Transitions wizard step (where unreachable statuses are wired)
          expect(screen.getByRole("heading", { level: 2, name: "Transitions" })).toBeInTheDocument();
        } finally {
          restoreViewport();
        }
      });

      it(`S27-16 + S27-17 (${mode.label}): real DraftEditor Show on TRANSITION_NOBODY lands on tagged 'Who may move...' fieldset inside who step`, async () => {
        const restoreViewport = setViewportDesktop(mode.isDesktop);
        try {
          const user = userEvent.setup();
          setupDraftWithIssues(`draft-ld2725-trans-${mode.isDesktop ? "wide" : "narrow"}`);
          renderUi(
            <main id="main">
              <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
            </main>,
            { path: `/admin/workflows/drafts/draft-ld2725-trans-${mode.isDesktop ? "wide" : "narrow"}` },
          );
          await screen.findByLabelText(/Customer-facing phase label/i);

          if (!mode.isDesktop) {
            await user.click(screen.getByRole("button", { name: /^Validation/i }));
            await screen.findByRole("dialog", { name: /Validation/i });
          }

          await user.click(screen.getByRole("button", { name: /Choose at least one role that may move orders/i }));

          await waitFor(() => {
            const active = document.activeElement as HTMLElement | null;
            expect(active).not.toBeNull();
            expect(active).not.toBe(document.body);
            expect(active?.isConnected).toBe(true);
            expect(active?.tagName).toBe("FIELDSET");
            expect(active?.getAttribute("data-issue-path")).toBe("transitions.0.allowedBy");
            const legendText = active?.querySelector("legend")?.textContent?.trim() ?? "";
            expect(legendText).toMatch(/Who may move an order from New to Completed/i);
          });
          expect(screen.getByRole("heading", { level: 2, name: "Who may move" })).toBeInTheDocument();
        } finally {
          restoreViewport();
        }
      });
    }

    it("S27-18: duplicate question keys produce unique DOM ids, each prompt has its own label, Show on row 2 lands on row 2, and removeAt focuses remaining row", async () => {
      const restoreViewport = setViewportDesktop(true);
      try {
        const user = userEvent.setup();
        setupDraftWithIssues("draft-ld2725-dup-ids");
        renderUi(
          <main id="main">
            <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
          </main>,
          { path: "/admin/workflows/drafts/draft-ld2725-dup-ids" },
        );
        await screen.findByLabelText(/Customer-facing phase label/i);

        // Open Questions tab
        await user.click(screen.getByRole("tab", { name: /^Questions/i }));
        const q1Prompt = screen.getByLabelText(/Question 1 prompt/i) as HTMLTextAreaElement;
        const q2Prompt = screen.getByLabelText(/Question 2 prompt/i) as HTMLTextAreaElement;

        // Unique ids & per-row labels
        expect(q1Prompt.id).not.toBe(q2Prompt.id);
        expect(q1Prompt.labels?.length).toBe(1);
        expect(q2Prompt.labels?.length).toBe(1);
        expect(q1Prompt.value).toBe("First duplicate");
        expect(q2Prompt.value).toBe("Second duplicate");

        // All checkbox ids unique too
        const checkboxes = screen.getAllByRole("checkbox", { name: /Require an answer/i });
        expect(checkboxes).toHaveLength(2);
        expect(checkboxes[0]!.id).not.toBe(checkboxes[1]!.id);

        // Show on STAGE_QUESTION_KEY_DUPLICATE stages.0.questions.1.key lands on row 2's prompt
        await user.click(screen.getByRole("button", { name: /Duplicate question key dup_key/i }));
        await waitFor(() => {
          expect(document.activeElement).toBe(q2Prompt);
        });

        // Removing row 1 focuses remaining row's prompt (row 2 -> now row 1)
        await user.click(screen.getByRole("button", { name: /Remove question 1/i }));
        await waitFor(() => {
          const remaining = screen.getByLabelText(/Question 1 prompt/i) as HTMLTextAreaElement;
          expect(remaining.value).toBe("Second duplicate");
          expect(document.activeElement).toBe(remaining);
        });
      } finally {
        restoreViewport();
      }
    });
  });

  describe("LD-27-26: terminal wizard fallback, bare stages path, code-to-step routing, and N-27cz(a) repeat separator", () => {
    function assertValidShowLanding(el: Element | null) {
      expect(el).not.toBeNull();
      const target = el as HTMLElement;
      expect(target.isConnected).toBe(true);
      expect(target).not.toBe(document.body);
      expect(target).not.toBe(document.documentElement);

      const tag = target.tagName;
      const role = (target.getAttribute("role") ?? "").toLowerCase();
      const inputType = tag === "INPUT" ? ((target as HTMLInputElement).type || "text").toLowerCase() : "";

      // Never a button, switch, checkbox, or link
      expect(tag).not.toBe("BUTTON");
      expect(tag).not.toBe("A");
      expect(["button", "switch", "checkbox", "link"]).not.toContain(role);
      expect(["checkbox", "radio", "button", "submit", "reset"]).not.toContain(inputType);

      // Must be a text field / select OR a named landmark/group/fieldset/heading
      const isTextOrSelect =
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        (tag === "INPUT" && ["text", "search", "email", "url", "tel", "number", "password"].includes(inputType));

      if (!isTextOrSelect) {
        const ariaLabel = target.getAttribute("aria-label")?.trim() ?? "";
        const labelledById = target.getAttribute("aria-labelledby")?.trim() ?? "";
        const labelledByText = labelledById
          ? labelledById
              .split(/\s+/)
              .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
              .join(" ")
              .trim()
          : "";
        const legendText =
          tag === "FIELDSET" ? (target.querySelector(":scope > legend")?.textContent?.trim() ?? "") : "";
        const headingText = /^H[1-6]$/.test(tag) ? (target.textContent?.trim() ?? "") : "";
        const accessibleName = ariaLabel || labelledByText || legendText || headingText;
        expect(accessibleName.length).toBeGreaterThan(0);
      }
    }

    function setViewportDesktop(isDesktop: boolean) {
      const originalInnerWidth = window.innerWidth;
      const originalMatchMedia = window.matchMedia;
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: isDesktop ? 1440 : 320 });
      window.matchMedia = ((query: string) => ({
        matches: query.includes("min-width: 1280px") ? isDesktop : false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia;
      return () => {
        Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalInnerWidth });
        window.matchMedia = originalMatchMedia;
      };
    }

    function setupDesignerDraft(
      draftId: string,
      issues: Array<{ severity: "error" | "warning"; code: string; path: string; message: string }>,
    ) {
      const WF_ID = "01ARZ3NDEKTSV4RRFFQ69G5FC2";
      handlers.set("orders.admin.workflows.drafts.get", () => ({
        publicId: draftId,
        workflowPublicId: WF_ID,
        workflowKey: "ld2726_wf",
        name: "LD-27-26 Workflow",
        rowVersion: 1,
        publishable: false,
        layout: { nodes: [] },
        issues,
        definition: {
          version: 1,
          name: "LD-27-26 Workflow",
          storageFolder: "shared-folder",
          states: [
            { key: "new", label: "<b>New</b>", customerLabel: "New", kind: "initial", tone: "info" },
            { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
          ],
          transitions: [
            {
              from: "new",
              to: "completed",
              allowedBy: ["staff"],
              notifyCustomer: false,
              requiresNote: false,
              actionLabel: "Finish",
            },
          ],
          stages: [
            makeStage({
              key: "intake",
              customerLabel: "Intake",
              statusKeys: ["new"],
            }),
            makeStage({
              key: "closing",
              customerLabel: "Closing",
              statusKeys: ["completed"],
            }),
          ],
        },
      }));
      handlers.set("orders.admin.statuses.list", () => []);
      handlers.set("orders.statusCatalog.list", () => []);
      handlers.set("compliance.policies.listPublished", () => []);
      handlers.set("storage.fileSync.listTargets", () => []);
      handlers.set("orders.admin.workflows.list", () => [
        { publicId: WF_ID, key: "ld2726_wf", name: "LD-27-26 Workflow", isDefault: false },
      ]);
    }

    const fiveCases = [
      {
        name: "STAGE_PAYMENT_MULTIPLE on bare stages path",
        issue: {
          severity: "error" as const,
          code: "STAGE_PAYMENT_MULTIPLE",
          path: "stages",
          message: "Only one enabled phase may collect payment.",
        },
        expectStaysOnPhases: true,
        expectedWizardHeading: null as string | null,
      },
      {
        name: "TEXT_MARKUP on states.0.label",
        issue: {
          severity: "error" as const,
          code: "TEXT_MARKUP",
          path: "states.0.label",
          message: "Status label must not contain HTML markup.",
        },
        expectStaysOnPhases: false,
        expectedWizardHeading: "Statuses",
      },
      {
        name: "STAGE_TRANSITION_TO_DISABLED on transitions.0.to",
        issue: {
          severity: "error" as const,
          code: "STAGE_TRANSITION_TO_DISABLED",
          path: "transitions.0.to",
          message: "Transition targets a status inside a disabled phase.",
        },
        expectStaysOnPhases: false,
        expectedWizardHeading: "Transitions",
      },
      {
        name: "WORKFLOW_FOLDER_SHARED on storageFolder",
        issue: {
          severity: "warning" as const,
          code: "WORKFLOW_FOLDER_SHARED",
          path: "storageFolder",
          message: "Storage folder is shared with another workflow.",
        },
        expectStaysOnPhases: false,
        expectedWizardHeading: "Status requirements",
      },
      {
        name: "unknown code with unknown path falls back to review named target",
        issue: {
          severity: "error" as const,
          code: "FUTURE_UNKNOWN_CODE",
          path: "unknownSection.0.thing",
          message: "Unexpected future validation problem.",
        },
        expectStaysOnPhases: false,
        expectedWizardHeading: "Review and publish",
      },
    ];

    for (const mode of [
      { label: "narrow (320px real Drawer)", isDesktop: false },
      { label: "wide (1440px docked panel)", isDesktop: true },
    ]) {
      for (const tc of fiveCases) {
        it(`real WorkflowDesignerPage (${mode.label}): ${tc.name}`, async () => {
          const restoreViewport = setViewportDesktop(mode.isDesktop);
          try {
            const user = userEvent.setup();
            const draftId = `draft-ld2726-${tc.issue.code.toLowerCase()}-${mode.isDesktop ? "wide" : "narrow"}`;
            setupDesignerDraft(draftId, [tc.issue]);
            renderUi(
              <main id="main">
                <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
              </main>,
              { path: `/admin/workflows/drafts/${draftId}` },
            );

            await screen.findByLabelText(/Customer-facing phase label/i);

            if (!mode.isDesktop) {
              await user.click(screen.getByRole("button", { name: /^Validation/i }));
              await screen.findByRole("dialog", { name: /Validation/i });
            }

            await user.click(screen.getByRole("button", { name: new RegExp(tc.issue.message, "i") }));

            await waitFor(() => {
              if (!mode.isDesktop) {
                expect(screen.queryByRole("dialog", { name: /Validation/i })).not.toBeInTheDocument();
              }
              assertValidShowLanding(document.activeElement);
            });

            if (tc.expectStaysOnPhases) {
              // Must stay on Phases tab and never switch to the wizard
              expect(screen.getByRole("tab", { name: /^Phases$/i })).toHaveAttribute("aria-selected", "true");
              expect(screen.queryByRole("heading", { level: 2, name: "Review & publish" })).not.toBeInTheDocument();
            } else if (tc.expectedWizardHeading) {
              expect(
                screen.getByRole("heading", { level: 2, name: tc.expectedWizardHeading }),
              ).toBeInTheDocument();
            }
          } finally {
            restoreViewport();
          }
        });
      }
    }

    const wizardStepNoExactTargetTable: Array<{
      stepId: (typeof WIZARD_STEPS)[number]["id"];
      issue: { severity: "error" | "warning"; code: string; path: string; message: string };
    }> = [
      {
        stepId: "statuses",
        issue: {
          severity: "error",
          code: "INITIAL_TERMINAL",
          path: "states.99.nonexistent",
          message: "Starting status cannot also be a final status.",
        },
      },
      {
        stepId: "transitions",
        issue: {
          severity: "error",
          code: "STATE_UNREACHABLE",
          path: "states.99.nonexistent",
          message: "Status is unreachable from the start.",
        },
      },
      {
        stepId: "who",
        issue: {
          severity: "error",
          code: "TRANSITION_NOBODY",
          path: "transitions.99.allowedBy",
          message: "No role may move this transition.",
        },
      },
      {
        stepId: "notices",
        issue: {
          severity: "error",
          code: "TEXT_MARKUP",
          path: "transitions.99.actionLabel",
          message: "Action label must not contain HTML markup.",
        },
      },
      {
        stepId: "rules",
        issue: {
          severity: "warning",
          code: "WORKFLOW_FOLDER_SHARED",
          path: "storageFolder.nonexistent",
          message: "Shared storage folder warning.",
        },
      },
      {
        stepId: "review",
        issue: {
          severity: "error",
          code: "UNKNOWN_REVIEW_ONLY",
          path: "mystery.99.field",
          message: "Unknown review-only problem.",
        },
      },
    ];

    it("covers every WIZARD_STEPS id with a named fallback when no exact target exists", async () => {
      // Ensure the table stays exhaustive against WIZARD_STEPS
      expect(wizardStepNoExactTargetTable.map((row) => row.stepId)).toEqual(WIZARD_STEPS.map((s) => s.id));

      const restoreViewport = setViewportDesktop(true);
      try {
        for (const row of wizardStepNoExactTargetTable) {
          const stepTitle = WIZARD_STEPS.find((s) => s.id === row.stepId)!.label;
          const user = userEvent.setup();
          const draftId = `draft-ld2726-step-${row.stepId}`;
          setupDesignerDraft(draftId, [row.issue]);
          const rendered = renderUi(
            <main id="main">
              <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
            </main>,
            { path: `/admin/workflows/drafts/${draftId}` },
          );

          await screen.findByLabelText(/Customer-facing phase label/i);
          await user.click(screen.getByRole("button", { name: new RegExp(row.issue.message, "i") }));

          await waitFor(() => {
            expect(screen.getByRole("heading", { level: 2, name: stepTitle })).toBeInTheDocument();
            assertValidShowLanding(document.activeElement);
          });

          rendered.unmount();
        }
      } finally {
        restoreViewport();
      }
    });

    it("N-27cz(a): PhaseQuestionsSection repeat separator cannot collide with a literal question key", () => {
      // A literal key matching the old '__dup_1' pattern alongside duplicate 'q_1' keys
      // must still produce distinct DOM ids and labels because the separator is outside [a-z0-9_-].
      const items: StageQuestionTemplate[] = [
        { key: "q_1", prompt: "First q_1", required: false },
        { key: "q_1", prompt: "Second q_1", required: false },
        { key: "q_1__dup_1", prompt: "Literal dup-named key", required: false },
      ];
      renderUi(
        <PhaseQuestionsSection
          questions={items}
          onChange={() => undefined}
          errors={{}}
          disabled={false}
          id={(s) => `stage-0-${s}`}
          stageIndex={0}
          stageLabel="Intake"
        />,
      );
      const q1 = screen.getByLabelText(/Question 1 prompt/i) as HTMLTextAreaElement;
      const q2 = screen.getByLabelText(/Question 2 prompt/i) as HTMLTextAreaElement;
      const q3 = screen.getByLabelText(/Question 3 prompt/i) as HTMLTextAreaElement;
      const ids = new Set([q1.id, q2.id, q3.id]);
      expect(ids.size).toBe(3);
      expect(q1.labels?.length).toBe(1);
      expect(q2.labels?.length).toBe(1);
      expect(q3.labels?.length).toBe(1);
    });
  });

  describe("LD-27-27 S27-20: every tabindex=-1 Show target carries PROGRAMMATIC_FOCUS_TARGET_CLASS", () => {
    const programmaticTokens = PROGRAMMATIC_FOCUS_TARGET_CLASS.split(/\s+/).filter(Boolean);
    const navigationTokens = NAVIGATION_FOCUS_HEADING_CLASS.split(/\s+/).filter(Boolean);

    function expectFocusTargetClass(el: HTMLElement | null, label: string, expectedClass: "programmatic" | "navigation") {
      expect(el, `${label} must be mounted`).not.toBeNull();
      expect(el!.getAttribute("tabindex"), `${label} must be tabindex=-1`).toBe("-1");
      const cls = el!.className;
      const tokens = expectedClass === "navigation" ? navigationTokens : programmaticTokens;
      for (const token of tokens) {
        expect(cls, `${label} missing ${token}`).toContain(token);
      }
      if (expectedClass === "navigation") {
        expect(cls, `${label} must use :focus-visible, not unconditional focus:outline-*`).not.toMatch(/(?:^|\s)focus:outline-/);
      }
      expect(cls, `${label} must not suppress outline on :focus`).not.toMatch(/(?:^|\s)outline-none(?:\s|$)/);
    }

    it("table-driven: asserts shared programmatic focus class on every Studio & Wizard Show target in real pages (S27-20, N-27da, N-27dc)", async () => {
      const user = userEvent.setup();
      const WF_ID = "01ARZ3NDEKTSV4RRFFQ69G5FC2";
      const DRAFT_ID = "01ARZ3NDEKTSV4RRFFQ69G5FD9";

      const baseDraft = (opts?: { noStages?: boolean; issues?: Array<{ severity: "error" | "warning"; code: string; path: string; message: string }> }) => ({
        publicId: DRAFT_ID,
        workflowPublicId: WF_ID,
        workflowKey: "ld2727_wf",
        name: "LD-27-27 Focus Workflow",
        rowVersion: 1,
        publishable: (opts?.issues ?? []).filter((i) => i.severity === "error").length === 0,
        layout: { nodes: [] },
        issues: opts?.issues ?? [],
        definition: {
          version: 1,
          name: "LD-27-27 Focus Workflow",
          states: [
            { key: "draft", label: "Draft", customerLabel: "Draft", kind: "initial", tone: "neutral" },
            { key: "done", label: "Done", customerLabel: "Done", kind: "terminal", tone: "success" },
          ],
          transitions: [
            {
              from: "draft",
              to: "done",
              allowedBy: [],
              notifyCustomer: false,
              requiresNote: false,
              actionLabel: "Finish",
            },
          ],
          stages: opts?.noStages
            ? []
            : [
                makeStage({
                  key: "intake",
                  customerLabel: "Intake",
                  statusKeys: ["draft"],
                }),
              ],
        },
      });

      const table: Array<{
        name: string;
        noStages?: boolean;
        expectedClass?: "programmatic" | "navigation";
        issues: Array<{ severity: "error" | "warning"; code: string; path: string; message: string }>;
        locate: () => Promise<HTMLElement | null>;
        extraAssert?: (el: HTMLElement) => void;
      }> = [
        {
          name: "Studio rail visible #studio-phases-heading (N-27dc: never sr-only)",
          issues: [{ severity: "error", code: "STAGE_ALL_DISABLED", path: "stages", message: "Every phase is disabled." }],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            return document.getElementById("studio-phases-heading");
          },
          extraAssert: (el) => {
            expect(el.className).not.toContain("sr-only");
          },
        },
        {
          name: "Studio empty-phases #studio-phases-heading",
          noStages: true,
          issues: [{ severity: "error", code: "STAGE_EMPTY", path: "stages", message: "Add at least one phase." }],
          locate: async () => {
            await screen.findByText(/Start phases from statuses/i);
            return document.getElementById("studio-phases-heading");
          },
        },
        {
          name: "PhaseForm fieldset[data-issue-path='stages.0.statusKeys'] (Statuses in this phase)",
          issues: [],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            return document.querySelector<HTMLElement>('fieldset[data-issue-path="stages.0.statusKeys"]');
          },
        },
        {
          name: "PhaseForm fieldset[data-issue-path='stages.0.actions'] (Customer actions enabled)",
          issues: [],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            return document.querySelector<HTMLElement>('fieldset[data-issue-path="stages.0.actions"]');
          },
        },
        {
          name: "PhaseForm fieldset[data-issue-path='stages.0.adminTasks'] (Administrator tasks)",
          issues: [],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            await user.click(screen.getByRole("tab", { name: /Rules & gates/i }));
            return document.querySelector<HTMLElement>('fieldset[data-issue-path="stages.0.adminTasks"]');
          },
        },
        {
          name: "PhaseStudioEditor tabpanel fallback h3 (Actions / webhook tab)",
          issues: [],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            await user.click(screen.getByRole("tab", { name: /^Actions$/i }));
            return document.querySelector<HTMLElement>('[role="tabpanel"] h3[tabindex="-1"]');
          },
        },
        {
          name: "PhaseStudioEditor tabpanel fallback h3 (Folders & sync tab)",
          issues: [],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            await user.click(screen.getByRole("tab", { name: /Folders & sync/i }));
            return document.querySelector<HTMLElement>('[role="tabpanel"] h3[tabindex="-1"]');
          },
        },
        {
          name: "Wizard #wf-step-problems group",
          issues: [{ severity: "error", code: "STATE_UNREACHABLE", path: "transitions", message: "Status Done is unreachable." }],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            await user.click(screen.getByRole("button", { name: /Show problems/i }));
            await user.click(await screen.findByRole("button", { name: /^Show: Status Done is unreachable/i }));
            return await waitFor(() => {
              const el = document.getElementById("wf-step-problems");
              expect(el).not.toBeNull();
              return el;
            });
          },
        },
        {
          name: "Wizard fieldset[data-issue-path='transitions.0.allowedBy'] (Who may move)",
          issues: [{ severity: "error", code: "TRANSITION_NOBODY", path: "transitions.0.allowedBy", message: "Pick at least one actor." }],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            await user.click(screen.getByRole("button", { name: /Show problems/i }));
            await user.click(await screen.findByRole("button", { name: /^Show: Pick at least one actor/i }));
            return await waitFor(() => {
              const el = document.querySelector<HTMLElement>('fieldset[data-issue-path="transitions.0.allowedBy"]');
              expect(el).not.toBeNull();
              return el;
            });
          },
        },
        {
          name: "Wizard #wf-review-problems group",
          issues: [{ severity: "error", code: "UNKNOWN_REVIEW_PROBLEM", path: "unknownPath", message: "Unmapped review problem." }],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            await user.click(screen.getByRole("button", { name: /Show problems/i }));
            await user.click(await screen.findByRole("button", { name: /^Show: Unmapped review problem/i }));
            return await waitFor(() => {
              const el = document.getElementById("wf-review-problems");
              expect(el).not.toBeNull();
              return el;
            });
          },
        },
        {
          name: "Wizard last-resort h2[tabindex='-1'] inside #wf-wizard-root (N-27da, LD-27-28 :focus-visible)",
          expectedClass: "navigation",
          issues: [],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            await user.click(screen.getByRole("tab", { name: /Statuses wizard/i }));
            return document.getElementById("wf-wizard-root")?.querySelector<HTMLElement>('h2[tabindex="-1"]') ?? null;
          },
        },
        {
          name: "StudioValidationPanel h2[tabindex='-1'] on panel open (N-27df, :focus-visible)",
          expectedClass: "navigation",
          issues: [{ severity: "error", code: "STAGE_ALL_DISABLED", path: "stages", message: "Every phase is disabled." }],
          locate: async () => {
            await screen.findByLabelText(/Customer-facing phase label/i);
            await user.click(screen.getByRole("button", { name: /Show problems/i }));
            return await waitFor(() => {
              const el = document.querySelector<HTMLElement>('aside[aria-label="Validation findings"] h2[tabindex="-1"]');
              expect(el).not.toBeNull();
              return el;
            });
          },
        },
        {
          name: "PublishDraftDialog blocking-summary div[tabindex='-1'] on publish refusal (N-27df, :focus)",
          expectedClass: "programmatic",
          issues: [],
          locate: async () => {
            handlers.set("orders.admin.workflows.drafts.publish", () => {
              throw Object.assign(new Error("Workflow cannot be published yet."), {
                data: {
                  code: "BAD_REQUEST",
                  issues: [{ severity: "error", code: "STATE_UNREACHABLE", path: "transitions", message: "Status Done is unreachable." }],
                },
              });
            });
            await screen.findByLabelText(/Customer-facing phase label/i);
            await user.click(screen.getByRole("button", { name: /^Publish$/i }));
            await user.click(await screen.findByTestId("publish-draft-confirm"));
            return await waitFor(() => {
              const el = document.querySelector<HTMLElement>('[data-testid="publish-blocking-summary"]');
              expect(el).not.toBeNull();
              return el;
            });
          },
        },
      ];

      for (const row of table) {
        handlers.set("orders.admin.workflows.drafts.get", () => baseDraft({ noStages: row.noStages, issues: row.issues }));
        const rendered = renderUi(
          <Route path="/console/workflows/:workflowId/drafts/:draftId" component={WorkflowDesignerPage} />,
          { path: `/console/workflows/${WF_ID}/drafts/${DRAFT_ID}` },
        );
        const el = await row.locate();
        expectFocusTargetClass(el, row.name, row.expectedClass ?? "programmatic");
        row.extraAssert?.(el!);
        rendered.unmount();
      }

      // N-27df (3): WorkflowImportDialog "Import result" h2 (:focus-visible)
      const importRendered = renderUi(
        <WorkflowImportDialog
          close={() => {}}
          policies={[]}
          policyAvailability="ready"
          reloadPolicies={() => {}}
          preview={async () => ({
            packageVersion: 1,
            exportedAt: "2026-12-24T00:00:00.000Z",
            blocking: [],
            references: { policies: [] },
            workflows: [
              {
                key: "imported_wf",
                name: "Imported Workflow",
                valid: true,
                existing: null,
                findings: [],
                blockedReasons: [],
                allowedActions: ["create"],
                defaultAction: "create",
              },
            ],
          } as unknown as Parameters<typeof WorkflowImportDialog>[0]["preview"] extends (...args: never[]) => Promise<infer R> ? R : never)}
          apply={async () => ({
            replayed: false,
            results: [{ key: "imported_wf", workflowKey: "imported_wf", draftPublicId: DRAFT_ID }],
          } as unknown as Parameters<typeof WorkflowImportDialog>[0]["apply"] extends (...args: never[]) => Promise<infer R> ? R : never)}
        />,
      );
      const fileInput = await screen.findByLabelText(/Workflow package/i);
      const file = new File(['{"version":1}'], "pkg.json", { type: "application/json" });
      await user.upload(fileInput, file);
      await user.click(screen.getByRole("button", { name: /Preview package/i }));
      await user.selectOptions(await screen.findByLabelText(/Action for Imported Workflow/i), "create");
      await user.click(await screen.findByRole("button", { name: /^Continue$/i }));
      await user.click(await screen.findByLabelText(/I understand that this import creates drafts only/i));
      await user.click(await screen.findByRole("button", { name: /Import drafts/i }));
      const importHeading = await screen.findByRole("heading", { level: 2, name: /Import result/i });
      expectFocusTargetClass(importHeading, 'WorkflowImportDialog "Import result" h2 (N-27df, :focus-visible)', "navigation");
      importRendered.unmount();
    });
  });
});
