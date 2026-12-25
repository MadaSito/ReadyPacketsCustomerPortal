import { useState } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import { WORKFLOW_MARKUP_MESSAGE, type WorkflowStage } from "@shared/workflowStages";
import type * as trpcModule from "@/lib/trpc";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { PhaseForm } from "@/ui/phases/PhaseForm";
import { PhaseFileSyncSlot, PHASE_FOLDERS_CREATED_HINT } from "@/features/storage/phaseSlots";
import { StaffPhaseQuestions } from "../../stages/PhaseConsoleWork";
import { PhaseWizard } from "../../stages/PhaseWizard";
import { StageQuestions } from "../../stages/StageQuestions";
import AdminWorkflowsPage from "../AdminWorkflowsPage";
import AdminWorkflowStatusesPage from "./AdminWorkflowStatusesPage";
import { RemoveStatusDialog } from "./RemoveStatusDialog";
import { RestoreVersionButton } from "./RestoreVersionButton";
import WorkflowDesignerPage from "./WorkflowDesignerPage";
import WorkflowVersionPage from "./WorkflowVersionPage";
import WorkflowVersionsPage from "./WorkflowVersionsPage";
import {
  inspectStatusReferences,
  removeStateWithResolution,
  validReplacementStatuses,
  type DraftDefinition,
  type Layout,
} from "./model";

const handlers = new Map<string, (input: unknown) => unknown>();
vi.mock("@/lib/trpc", async () => {
  const actual = await vi.importActual<typeof trpcModule>("@/lib/trpc");
  const call = (path: string, input: unknown) => {
    const handler = handlers.get(path);
    if (!handler) throw new Error(`unexpected tRPC call: ${path}`);
    return Promise.resolve(handler(input));
  };
  const node = (path: string): unknown =>
    new Proxy(
      {},
      {
        get: (_, prop: string) => {
          if (prop === "queryKey") return (input?: unknown) => [path, input];
          if (prop === "pathKey") return () => [path];
          if (prop === "queryOptions")
            return (input?: unknown, extra?: Record<string, unknown>) => ({
              queryKey: [path, input],
              queryFn: () => call(path, input),
              ...extra,
            });
          if (prop === "mutationOptions")
            return (extra?: Record<string, unknown>) => ({
              mutationFn: (input: unknown) => call(path, input),
              ...extra,
            });
          return node(path ? `${path}.${prop}` : prop);
        },
      },
    );
  return { ...actual, useTRPC: () => node(""), useTRPCClient: () => node("") };
});

const DRAFT = "01JTESTDRF0000000000000026";
const POLICY_ID = "01JTESTPOL0000000000000026";
const now = new Date("2026-12-22T15:00:00Z");

const baseStage = (overrides: Partial<WorkflowStage> = {}): WorkflowStage => ({
  key: "intake",
  customerLabel: "Intake",
  staffLabel: "Intake",
  statusKeys: ["submitted"],
  actions: {
    uploadDocuments: true,
    answerQuestions: false,
    recordAudio: false,
    uploadAudio: false,
    teamFileReview: false,
  },
  folders: { documents: "Documents", audio: "Audio" },
  fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
  acknowledgement: { policy: "required", source: "message", message: "" },
  progression: "submit_lock",
  adminTasks: ["review_submission"],
  completesOn: "customer",
  weight: 1,
  ...overrides,
});

function sentinelDraft(): { definition: DraftDefinition; layout: Layout } {
  const sentinel = "sentinel_status";
  const definition: DraftDefinition = {
    states: [
      { key: "start_step", label: "Start", customerLabel: "Start", kind: "initial", tone: "info" },
      { key: sentinel, label: "Sentinel", customerLabel: "Sentinel", kind: "active", tone: "warning" },
      { key: "kept_step", label: "Kept", customerLabel: "Kept", kind: "active", tone: "info" },
      { key: "done_step", label: "Done", customerLabel: "Done", kind: "terminal", tone: "success" },
    ],
    transitions: [
      { from: "start_step", to: sentinel, allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
      { from: sentinel, to: "done_step", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
      { from: "start_step", to: "kept_step", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
    ],
    acceptanceGates: [
      { key: "terms_gate", policyPublicId: POLICY_ID, point: { stepKey: sentinel }, signatureMode: "checkbox", askAgainOnNewVersion: true },
    ],
    stages: [
      baseStage({
        key: "phase_one",
        customerLabel: "Phase One",
        staffLabel: "Phase One",
        statusKeys: ["start_step", sentinel],
        stageActions: { setStatusKey: sentinel },
      }),
      baseStage({
        key: "phase_two",
        customerLabel: "Phase Two",
        staffLabel: "Phase Two",
        statusKeys: ["done_step"],
      }),
    ],
  };
  const layout: Layout = {
    nodes: [
      { key: "start_step", x: 0, y: 0 },
      { key: sentinel, x: 320, y: 0 },
      { key: "kept_step", x: 640, y: 0 },
      { key: "done_step", x: 960, y: 0 },
    ],
  };
  return { definition, layout };
}

beforeEach(() => {
  handlers.clear();
  handlers.set("orders.statusCatalog.list", () => []);
  handlers.set("compliance.policies.listPublished", () => [
    { documentPublicId: POLICY_ID, title: "Master Service Terms", slug: "master-terms", audience: "customer" },
  ]);
});

describe("Increment 26 W1: schema-complete status removal from drafts", () => {
  it("removes every reference to a sentinel status across transitions, stages, stageActions, acceptanceGates, and layout", () => {
    const { definition, layout } = sentinelDraft();
    const refs = inspectStatusReferences(definition, 1);
    expect(refs.transitions).toHaveLength(2);
    expect(refs.phaseStatusKeys).toHaveLength(1);
    expect(refs.phaseActions).toHaveLength(1);
    expect(refs.acceptanceGates).toHaveLength(1);

    const removed = removeStateWithResolution(definition, layout, 1, { mode: "remove" });
    expect(JSON.stringify(removed.definition)).not.toContain("sentinel_status");
    expect(JSON.stringify(removed.layout)).not.toContain("sentinel_status");
    expect(removed.definition.acceptanceGates).toBeUndefined();
    const removedStages = (removed.definition.stages ?? []) as WorkflowStage[];
    expect(removedStages[0]?.statusKeys).toEqual(["start_step"]);
    expect(removedStages[0]?.stageActions).toBeUndefined();
  });

  it("remaps every reference to a replacement status and deduplicates transitions/statusKeys", () => {
    const { definition, layout } = sentinelDraft();
    const remapped = removeStateWithResolution(definition, layout, 1, { mode: "remap", replacementKey: "kept_step" });
    expect(JSON.stringify(remapped.definition)).not.toContain("sentinel_status");
    expect(JSON.stringify(remapped.layout)).not.toContain("sentinel_status");
    expect(remapped.definition.transitions).toEqual([
      { from: "start_step", to: "kept_step", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
      { from: "kept_step", to: "done_step", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
    ]);
    const remappedStages = (remapped.definition.stages ?? []) as WorkflowStage[];
    expect(remappedStages[0]?.statusKeys).toEqual(["start_step", "kept_step"]);
    expect(remappedStages[0]?.stageActions?.setStatusKey).toBe("kept_step");
    expect(remapped.definition.acceptanceGates?.[0]?.point).toEqual({ stepKey: "kept_step" });
  });

  it("requires replacement when removing the sole initial status and promotes the replacement to initial", () => {
    const { definition, layout } = sentinelDraft();
    const refs = inspectStatusReferences(definition, 0);
    expect(refs.isSoleInitial).toBe(true);
    expect(refs.requiresReplacement).toBe(true);

    const remapped = removeStateWithResolution(definition, layout, 0, { mode: "remap", replacementKey: "kept_step" });
    expect(remapped.definition.states.find((s) => s.key === "kept_step")?.kind).toBe("initial");
  });

  it("filters replacement picker to exclude terminal statuses (when gates exist) and statuses taken by another phase", () => {
    const { definition } = sentinelDraft();
    const choices = validReplacementStatuses(definition, 1).map((s) => s.key);
    expect(choices).toContain("start_step");
    expect(choices).toContain("kept_step");
    expect(choices).not.toContain("done_step");
    expect(choices).not.toContain("sentinel_status");
  });

  it("shows policy name in confirmation warning when removing a status with an acceptance gate and cleans up in one step", async () => {
    const { definition, layout } = sentinelDraft();
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: DRAFT,
      workflowPublicId: null,
      workflowKey: "cleanup-test",
      name: "Cleanup test",
      baseVersionNumber: null,
      restoredFromVersionNumber: null,
      rowVersion: 1,
      definition,
      layout,
      issues: [],
      publishable: true,
      updatedAt: now,
    }));
    handlers.set("orders.admin.workflows.drafts.save", () => ({ rowVersion: 2, issues: [], publishable: true }));

    const user = userEvent.setup();
    renderUi(
      <main>
        <Route path="/admin/workflows/drafts/:draftId">
          <WorkflowDesignerPage />
        </Route>
      </main>,
      { path: `/admin/workflows/drafts/${DRAFT}` },
    );

    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await user.click(await screen.findByRole("button", { name: "Remove Sentinel" }));

    const dialog = await screen.findByRole("dialog", { name: /Remove status “Sentinel”/ });
    expect(
      await within(dialog).findByText(/Removing all references will delete this policy acceptance gate from the draft: Master Service Terms \(terms_gate\)/),
    ).toBeInTheDocument();
    await expectNoAxeViolations(dialog);

    await user.click(within(dialog).getByRole("button", { name: "Remove status and references" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove Sentinel" })).toBeNull();
  });

  it("lists unused statuses on the Phases tab with a one-step Remove from workflow action", async () => {
    const { definition, layout } = sentinelDraft();
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      publicId: DRAFT,
      workflowPublicId: null,
      workflowKey: "cleanup-test",
      name: "Cleanup test",
      baseVersionNumber: null,
      restoredFromVersionNumber: null,
      rowVersion: 1,
      definition,
      layout,
      issues: [],
      publishable: true,
      updatedAt: now,
    }));

    const user = userEvent.setup();
    renderUi(
      <main>
        <Route path="/admin/workflows/drafts/:draftId">
          <WorkflowDesignerPage />
        </Route>
      </main>,
      { path: `/admin/workflows/drafts/${DRAFT}` },
    );

    expect(await screen.findByRole("heading", { name: "Statuses not used in any phase" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove from workflow: Kept" }));

    const dialog = await screen.findByRole("dialog", { name: /Remove status “Kept”/ });
    await user.click(within(dialog).getByRole("button", { name: "Remove status and references" }));
    expect(screen.queryByRole("heading", { name: "Statuses not used in any phase" })).toBeNull();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it("D1 UI: excludes terminal and cancelled statuses when remapping the sole Start status and maps INITIAL_CANCELED to statuses", async () => {
    const def = {
      states: [
        { key: "submitted", label: "Submitted", customerLabel: "Submitted", tone: "info" as const, kind: "initial" as const },
        { key: "canceled", label: "Canceled", customerLabel: "Canceled", tone: "neutral" as const, kind: "active" as const },
        { key: "completed", label: "Completed", customerLabel: "Completed", tone: "success" as const, kind: "terminal" as const },
      ],
      transitions: [{ from: "submitted", to: "completed", allowedBy: ["staff" as const], notifyCustomer: true, requiresNote: false }],
    };
    const { validReplacementStatuses, stepOfIssue } = await import("./model");
    expect(stepOfIssue({ severity: "error", code: "INITIAL_CANCELED", path: "states.0", message: "Cancelled cannot be start." })).toBe("statuses");
    expect(stepOfIssue({ severity: "error", code: "TEXT_MARKUP", path: "stages.0.questions.0.prompt", message: WORKFLOW_MARKUP_MESSAGE })).toBe("rules");
    expect(validReplacementStatuses(def, 0)).toEqual([]);

    const onConfirm = vi.fn();
    renderUi(
      <main>
        <RemoveStatusDialog open onOpenChange={vi.fn()} definition={def} index={0} onConfirm={onConfirm} />
      </main>,
    );
    const dialog = await screen.findByRole("dialog", { name: /Remove status “Submitted”/ });
    expect(within(dialog).getByText(/excluded: final statuses and cancelled statuses/i)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Remap and remove status" })).toBeDisabled();
  });
});

describe("Increment 26 W2: larger acceptance controls and 44 px targets", () => {
  it("renders 6-row vertically resizable acknowledgement textarea and full-width clickable Acceptance rows with 44 px targets, inline D2 prompt error, and 0 axe violations", async () => {
    const onChange = vi.fn();
    const stageWithQuestion = {
      ...baseStage(),
      questions: [{ key: "q1", prompt: "<script>alert(1)</script>", required: true }],
    };
    const { container } = renderUi(
      <main>
        <PhaseForm
          stage={stageWithQuestion}
          index={0}
          idPrefix="inc26-w2"
          workflowStatusKeys={["submitted", "review"]}
          onChange={onChange}
          statusOptions={[
            { key: "submitted", label: "Submitted", tone: "info" },
            { key: "review", label: "In review", tone: "warning" },
          ]}
          takenStatuses={new Map()}
          errors={{ "questions.0.prompt": WORKFLOW_MARKUP_MESSAGE }}
        />
      </main>,
    );

    const ackTextarea = screen.getByLabelText(/Acknowledgement message/i) as HTMLTextAreaElement;
    expect(ackTextarea.rows).toBeGreaterThanOrEqual(6);
    expect(ackTextarea.className).toContain("resize-y");

    const acceptanceFieldset = screen.getByRole("group", { name: "Acceptance" });
    expect(acceptanceFieldset.className).toContain("@2xl:col-span-2");

    const teamRadio = within(acceptanceFieldset).getByRole("radio", { name: /^A team member accepts it/ });
    const autoRadio = within(acceptanceFieldset).getByRole("radio", { name: /^Accepted automatically when submitted/ });
    expect(teamRadio).toHaveAccessibleDescription(/waits in review/i);
    expect(autoRadio).toHaveAccessibleDescription(/completes immediately/i);
    const teamRow = teamRadio.closest("label");
    const autoRow = autoRadio.closest("label");
    expect(teamRow?.className).toContain("min-h-11");
    expect(autoRow?.className).toContain("min-h-11");

    // D5: clicking the padded description area inside the wrapping label selects the option.
    fireEvent.click(within(acceptanceFieldset).getByText(/completes immediately on customer submission/i));
    expect(onChange).toHaveBeenCalled();

    // D2: server markup refusal renders inline on the Question 1 prompt field.
    expect(screen.getByText(WORKFLOW_MARKUP_MESSAGE)).toBeInTheDocument();

    await expectNoAxeViolations(container);
  });
});

describe("Increment 26 W3: cloning workflows, open drafts, and versions", () => {
  const WF = "01JTESTWF00000000000000026";
  const VER_2 = "01JTESTWFV000000000000002B";
  const VER_1 = "01JTESTWFV000000000000002A";
  const OPEN_DRAFT = "01JTESTDRF0000000000000099";

  it("clones a workflow card with version picker when >1 version exists and clones an open draft via copyDraftId", async () => {
    const createCalls: unknown[] = [];
    handlers.set("orders.admin.workflows.list", () => [
      {
        publicId: WF,
        workflowKey: "standard",
        name: "Standard",
        isDefault: true,
        versionNumber: 2,
        currentVersionPublicId: VER_2,
        draftPublicId: null,
        definition: {
          states: [
            { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", tone: "info" },
            { key: "done", label: "Done", customerLabel: "Done", kind: "terminal", tone: "success" },
          ],
          transitions: [],
          stages: [baseStage()],
        },
      },
    ]);
    handlers.set("orders.admin.workflows.drafts.list", () => [
      {
        publicId: OPEN_DRAFT,
        workflowPublicId: null,
        workflowKey: "rush_jobs",
        name: "Rush jobs",
        rowVersion: 1,
        errorCount: 0,
        warningCount: 0,
        updatedAt: now,
      },
    ]);
    handlers.set("orders.admin.workflows.versions", () => ({
      workflow: { publicId: WF, workflowKey: "standard", name: "Standard", isDefault: true },
      versions: [
        { publicId: VER_2, versionNumber: 2, isCurrent: true, createdAt: now, changeNote: "Latest", stateCount: 2, stageCount: 1, transitionCount: 1, orderCount: 0 },
        { publicId: VER_1, versionNumber: 1, isCurrent: false, createdAt: now, changeNote: "Initial", stateCount: 2, stageCount: 1, transitionCount: 1, orderCount: 3 },
      ],
    }));
    handlers.set("orders.admin.workflows.drafts.create", (input) => {
      createCalls.push(input);
      return { publicId: "01JTESTNEWDRF0000000000001" };
    });

    const user = userEvent.setup();
    renderUi(
      <main>
        <AdminWorkflowsPage />
      </main>,
    );

    await user.click(await screen.findByRole("button", { name: "Clone Standard" }));
    const wfDialog = await screen.findByRole("dialog", { name: /Clone “Standard”/ });
    expect(within(wfDialog).getByLabelText(/Workflow name/i)).toHaveValue("Standard (copy)");
    const versionSelect = await within(wfDialog).findByLabelText(/Version to clone/i);
    await user.selectOptions(versionSelect, VER_1);
    await expectNoAxeViolations(wfDialog);
    await user.click(within(wfDialog).getByRole("button", { name: "Create cloned draft" }));

    expect(createCalls[0]).toMatchObject({
      from: "copy",
      copyVersionId: VER_1,
      name: "Standard (copy)",
      workflowKey: "standard_copy",
    });

    await user.click(screen.getAllByRole("button", { name: "Clone draft Rush jobs" })[0]!);
    const draftDialog = await screen.findByRole("dialog", { name: /Clone draft “Rush jobs”/ });
    expect(within(draftDialog).getByLabelText(/Workflow name/i)).toHaveValue("Rush jobs (copy)");
    await user.click(within(draftDialog).getByRole("button", { name: "Create cloned draft" }));

    expect(createCalls[1]).toMatchObject({
      from: "copy",
      copyDraftId: OPEN_DRAFT,
      name: "Rush jobs (copy)",
      workflowKey: "rush_jobs_copy",
    });
  });

  it("shows Clone as new workflow on every version including current, and keeps Restore this version with plain wording", async () => {
    handlers.set("orders.admin.workflows.versions", () => ({
      workflow: { publicId: WF, workflowKey: "standard", name: "Standard", isDefault: true },
      versions: [
        { publicId: VER_2, versionNumber: 2, isCurrent: true, createdAt: now, changeNote: "Latest", stateCount: 2, stageCount: 1, transitionCount: 1, orderCount: 0 },
        { publicId: VER_1, versionNumber: 1, isCurrent: false, createdAt: now, changeNote: "Initial", stateCount: 2, stageCount: 1, transitionCount: 1, orderCount: 3 },
      ],
    }));

    renderUi(
      <main>
        <Route path="/admin/workflows/:workflowId/versions">
          <WorkflowVersionsPage />
        </Route>
      </main>,
      { path: `/admin/workflows/${WF}/versions` },
    );

    expect((await screen.findAllByRole("button", { name: /Clone as new workflow.*version 2/i })).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /Clone as new workflow.*version 1/i }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /Restore this version.*new draft of this workflow from version 1/i }).length).toBeGreaterThan(0);
  });

  it("shows Clone as new workflow on the current version detail page", async () => {
    handlers.set("orders.admin.workflows.version", () => ({
      publicId: VER_2,
      workflowPublicId: WF,
      workflowName: "Standard",
      versionNumber: 2,
      isCurrent: true,
      createdAt: now,
      definition: {
        states: [
          { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", tone: "info" },
          { key: "done", label: "Done", customerLabel: "Done", kind: "terminal", tone: "success" },
        ],
        transitions: [{ from: "submitted", to: "done", allowedBy: ["staff"], notifyCustomer: true, requiresNote: false }],
      },
      layout: { nodes: [] },
      changeNote: "Current version",
    }));

    const user = userEvent.setup();
    renderUi(
      <main>
        <Route path="/admin/workflows/versions/:versionId">
          <WorkflowVersionPage />
        </Route>
      </main>,
      { path: `/admin/workflows/versions/${VER_2}` },
    );

    await user.click(await screen.findByRole("button", { name: "Clone as new workflow" }));
    const dialog = await screen.findByRole("dialog", { name: "Clone version 2 as new workflow" });
    expect(within(dialog).getByLabelText(/Workflow name/i)).toHaveValue("Standard (copy)");
    await expectNoAxeViolations(dialog);
  });
});

describe("Increment 26 W1 catalogue: blockingDrafts links", () => {
  it("links blocking drafts on the status catalogue page when server includes blockingDrafts", async () => {
    handlers.set("orders.statusCatalog.list", () => [
      {
        key: "triage",
        staffLabel: "Triage",
        customerLabel: "In review",
        tone: "info",
        color: "blue",
        category: "working",
        attention: "staff_review",
        displayOrder: 1,
        retired: false,
        version: 1,
        usage: {
          activeOrderCount: 0,
          publishedVersionCount: 0,
          draftCount: 1,
          blockingDrafts: [{ publicId: DRAFT, name: "Standard v2 draft" }],
        },
      },
    ]);

    renderUi(
      <main>
        <AdminWorkflowStatusesPage />
      </main>,
    );

    const draftLinks = await screen.findAllByRole("link", { name: "Standard v2 draft" });
    expect(draftLinks[0]).toHaveAttribute("href", `/admin/workflows/drafts/${DRAFT}`);
  });
});

describe("Increment 26 W4: phase-level workflow questions", () => {
  it("adds, edits, reorders, removes workflow questions, turns on answerQuestions on first add, and shows read-only key inside Advanced", async () => {
    let latestStage = baseStage({
      actions: { answerQuestions: false, uploadDocuments: true, recordAudio: false, uploadAudio: false, teamFileReview: false },
    });
    const user = userEvent.setup();
    const { container, rerender } = renderUi(
      <main>
        <PhaseForm
          stage={latestStage}
          index={0}
          idPrefix="w4"
          statusOptions={[{ key: "submitted", label: "Submitted", tone: "info" }]}
          workflowStatusKeys={["submitted"]}
          takenStatuses={new Map()}
          errors={{}}
          disabled={false}
          headingLevel={3}
          onChange={(next) => {
            latestStage = next;
          }}
        />
      </main>,
    );

    await user.click(screen.getByRole("button", { name: "Add question" }));
    expect(latestStage.actions.answerQuestions).toBe(true);
    const q1 = ((latestStage as WorkflowStage & { questions?: Array<{ key: string; prompt: string; required: boolean }> }).questions ?? [])[0];
    expect(q1?.key).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/);

    rerender(
      <main>
        <PhaseForm
          stage={latestStage}
          index={0}
          idPrefix="w4"
          statusOptions={[{ key: "submitted", label: "Submitted", tone: "info" }]}
          workflowStatusKeys={["submitted"]}
          takenStatuses={new Map()}
          errors={{}}
          disabled={false}
          headingLevel={3}
          onChange={(next) => {
            latestStage = next;
          }}
        />
      </main>,
    );

    fireEvent.change(screen.getByLabelText(/Question 1 prompt/i), { target: { value: "What is your account reference?" } });
    expect(((latestStage as WorkflowStage & { questions?: Array<{ prompt: string }> }).questions ?? [])[0]?.prompt).toBe("What is your account reference?");
    expect(screen.getByText(/Required answers must be provided before the customer can submit this phase/i)).toBeInTheDocument();
    expect(screen.getByText("Advanced")).toBeInTheDocument();
    expect(screen.getByText(q1!.key)).toBeInTheDocument();

    await expectNoAxeViolations(container);

    // L-26g: removing the last question omits the `questions` key completely.
    await user.click(screen.getByRole("button", { name: /^Remove question 1/ }));
    expect("questions" in latestStage).toBe(false);
  });

  it("renders Workflow label in staff console when askedBy.kind is workflow, and renders 60 questions cleanly for customers", async () => {
    const ORDER = "01JTESTORD0000000000000026";
    handlers.set("orders.questions.list", () => ({
      questions: [
        {
          questionId: "01JTESTQ000000000000000001",
          prompt: "Confirm your shipping address.",
          required: true,
          askedAt: now,
          withdrawnAt: null,
          latestAnswer: null,
          askedBy: { kind: "workflow" },
          templateKey: "q_1",
        },
      ],
    }));
    handlers.set("orders.adminTasks.list", () => ({ tasks: [] }));

    renderUi(
      <main>
        <StaffPhaseQuestions orderId={ORDER} stageKey="intake" />
      </main>,
    );
    expect(await screen.findByText(/Workflow ·/)).toBeInTheDocument();

    const sixty = Array.from({ length: 60 }, (_, idx) => ({
      questionId: `01JTESTQ000000000000000${String(idx + 1).padStart(3, "0")}`,
      prompt: `Question prompt ${idx + 1}`,
      required: idx < 20,
      askedAt: now,
      latestAnswer: null,
    }));
    handlers.set("orders.questions.customerList", () => ({ questions: sixty }));

    renderUi(
      <main>
        <StageQuestions orderId={ORDER} stageKey="intake" readOnly={false} headingLevel={4} />
      </main>,
    );
    expect(await screen.findByText("Question prompt 1")).toBeInTheDocument();
    expect(screen.getByText("Question prompt 60")).toBeInTheDocument();
  });
});

describe("Increment 26 C1: customer Upload a response button", () => {
  const makeWorkspace = (overrides: Record<string, unknown>) => ({
    orderPublicId: "01JTESTORD0000000000000026",
    version: 1,
    derived: false,
    orderLocked: false,
    currentStageKey: "review",
    progress: { percent: 50, currentIndex: 0, canceled: false },
    stages: [
      {
        key: "review",
        index: 0,
        customerLabel: "Review",
        state: "active",
        viewable: true,
        completed: false,
        locked: false,
        reopenNeeded: false,
        canNext: false,
        canSubmit: false,
        waitingOn: "status_action",
        decisionMessage: "Please review and respond.",
        actions: { answerQuestions: false, uploadDocuments: true, recordAudio: false, uploadAudio: false, teamFileReview: true },
        acknowledgement: { mode: "none", text: null, policyId: null, evidence: null },
        review: null,
        ...overrides,
      },
    ],
  });

  it("shows Upload a response in Your decision is needed when canUploadDocument is true, and hides it when false", async () => {
    const user = userEvent.setup();
    const { rerender } = renderUi(
      <main>
        <PhaseWizard
          workspace={makeWorkspace({ canUploadDocument: true }) as never}
          renderAction={(action) => (action === "uploadDocuments" ? <div data-testid="inline-upload-panel">Upload panel</div> : null)}
          onNext={async () => {}}
          onSubmit={async () => {}}
          busy={false}
          error={null}
        />
      </main>,
    );

    const uploadBtn = screen.getByRole("button", { name: "Upload a response" });
    await user.click(uploadBtn);
    expect(screen.getByTestId("inline-upload-panel")).toBeInTheDocument();

    rerender(
      <main>
        <PhaseWizard
          workspace={makeWorkspace({ canUploadDocument: false }) as never}
          renderAction={() => null}
          onNext={async () => {}}
          onSubmit={async () => {}}
          busy={false}
          error={null}
        />
      </main>,
    );
    expect(screen.queryByRole("button", { name: "Upload a response" })).not.toBeInTheDocument();
  });

  it("shows Upload a response in unlocked Changes requested when canUploadDocument is true, and hides it when locked", async () => {
    const user = userEvent.setup();
    const { rerender } = renderUi(
      <main>
        <PhaseWizard
          workspace={
            makeWorkspace({
              waitingOn: null,
              locked: false,
              state: "reopened",
              canUploadDocument: true,
              review: { outcome: "changes_requested", note: "Please upload the signed addendum." },
            }) as never
          }
          renderAction={(action) => (action === "uploadDocuments" ? <div data-testid="changes-upload-panel">Upload panel</div> : null)}
          onNext={async () => {}}
          onSubmit={async () => {}}
          busy={false}
          error={null}
        />
      </main>,
    );

    await user.click(screen.getByRole("button", { name: "Upload a response" }));
    const uploadSection = screen.getByRole("region", { name: "Upload a response" });
    expect(within(uploadSection).getByTestId("changes-upload-panel")).toBeInTheDocument();

    rerender(
      <main>
        <PhaseWizard
          workspace={
            makeWorkspace({
              waitingOn: null,
              locked: true,
              canUploadDocument: false,
              review: { outcome: "changes_requested", note: "Locked phase." },
            }) as never
          }
          renderAction={() => null}
          onNext={async () => {}}
          onSubmit={async () => {}}
          busy={false}
          error={null}
        />
      </main>,
    );
    expect(screen.queryByRole("button", { name: "Upload a response" })).not.toBeInTheDocument();
  });
});

describe("Increment 26 S1: per-phase Document and Audio folder creation switches", () => {
  it("toggles createDocuments and createAudio, storing false when off and omitting key when on", async () => {
    handlers.set("storage.fileSync.listTargets", () => []);
    let latest: { folders: Record<string, unknown>; fileSync: { originals: null; conversionStaging: null; intakeDelivery: null } } = {
      folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" },
      fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
    };
    function Harness() {
      const [val, setVal] = useState(latest);
      return (
        <main>
          <PhaseFileSyncSlot
            value={val as never}
            onChange={(next) => {
              latest = next as typeof latest;
              setVal(next as typeof latest);
            }}
            stageKey="intake"
            stageIndex={0}
            stageStatusKeys={["submitted"]}
            workflowStatusKeys={["submitted"]}
            idPrefix="s1"
            disabled={false}
            headingLevel={4}
            errors={{}}
          />
        </main>
      );
    }
    const user = userEvent.setup();
    const { container } = renderUi(<Harness />);

    expect(screen.getByText(PHASE_FOLDERS_CREATED_HINT)).toBeInTheDocument();
    expect(PHASE_FOLDERS_CREATED_HINT).toMatch(/Default folders/i);

    const docSwitch = screen.getByRole("switch", { name: /^Create the Document folder for each order/ });
    const audioSwitch = screen.getByRole("switch", { name: /^Create the Audio folder for each order/ });
    expect(docSwitch).toBeChecked();
    expect(audioSwitch).toBeChecked();

    await user.click(audioSwitch);
    expect(latest.folders.createAudio).toBe(false);
    expect("createDocuments" in latest.folders).toBe(false);

    await user.click(screen.getByRole("switch", { name: /^Create the Audio folder for each order/ }));
    expect("createAudio" in latest.folders).toBe(false);

    await expectNoAxeViolations(container);
  });
});

describe("Increment 26 D6: focus targets and dialog accessible names", () => {
  it("gives Dialog its title as accessible name without announcing a bogus 'Dialog' description", async () => {
    const { Dialog } = await import("@/ui");
    renderUi(
      <main>
        <Dialog open onOpenChange={vi.fn()} title="Workflow details">
          <p>Body copy</p>
        </Dialog>
      </main>,
    );
    const dialog = await screen.findByRole("dialog", { name: "Workflow details" });
    expect(dialog).not.toHaveAccessibleDescription("Dialog");
  });

  it("returns focus to the page summary after discarding a draft on AdminWorkflowsPage", async () => {
    const user = userEvent.setup();
    const DRAFT_ID = "01JTESTDRF0000000000000088";
    let drafts = [
      {
        publicId: DRAFT_ID,
        workflowPublicId: null,
        workflowKey: "custom_draft",
        name: "Custom draft",
        baseVersionNumber: null,
        rowVersion: 1,
        updatedAt: new Date("2026-06-01T12:00:00Z").toISOString(),
        validationErrors: 0,
        validationWarnings: 0,
        publishable: true,
      },
    ];
    handlers.set("orders.admin.workflows.list", () => []);
    handlers.set("orders.admin.workflows.drafts.list", () => drafts);
    handlers.set("orders.admin.workflows.drafts.discard", () => {
      drafts = [];
      return { ok: true };
    });

    renderUi(
      <main>
        <AdminWorkflowsPage />
      </main>,
    );

    const [discardBtn] = await screen.findAllByRole("button", { name: "Discard draft Custom draft" });
    await user.click(discardBtn!);
    const confirmDialog = await screen.findByRole("alertdialog", { name: /Discard the draft “Custom draft”/ });
    await user.click(within(confirmDialog).getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it("returns focus to Upload a response after clicking Hide upload panel in PhaseWizard", async () => {
    const user = userEvent.setup();
    renderUi(
      <main>
        <PhaseWizard
          workspace={
            {
              orderId: "01JTESTORD0000000000000001",
              reference: "RP-2026-0001",
              statusKey: "submitted",
              statusLabel: "Submitted",
              orderLocked: false,
              derived: false,
              progress: { completed: 0, total: 1, percent: 0, canceled: false },
              waitingOn: null,
              currentStageKey: "intake",
              stages: [
                {
                  key: "intake",
                  position: 0,
                  label: "Intake",
                  customerLabel: "Intake",
                  description: "",
                  statusKeys: ["submitted"],
                  state: "reopened",
                  locked: false,
                  viewable: true,
                  actions: { uploadDocuments: true, uploadAudio: false, recordAudio: false, askQuestions: false },
                  canSubmit: false,
                  canNext: false,
                  canUploadDocument: true,
                  completesOn: "customer",
                  progression: "next",
                  review: { outcome: "changes_requested", note: "Please attach updated page" },
                },
              ],
            } as never
          }
          renderAction={() => <div>Upload slot</div>}
          onNext={async () => {}}
          onSubmit={async () => {}}
          busy={false}
          error={null}
        />
      </main>,
    );

    const openBtn = await screen.findByRole("button", { name: "Upload a response" });
    await user.click(openBtn);
    const hideBtn = await screen.findByRole("button", { name: "Hide upload panel" });
    await user.click(hideBtn);
    await waitFor(() => expect(document.activeElement).toBe(openBtn));
  });

  it("D6a: returns focus to opener on Escape and Cancel for RemoveStatusDialog and DiscardDialog", async () => {
    const user = userEvent.setup();
    const draft = {
      publicId: "draft-d6a",
      workflowPublicId: null,
      workflowKey: "custom_d6a",
      name: "D6a workflow",
      rowVersion: 1,
      baseVersionNumber: null,
      restoredFromVersionNumber: null,
      issues: [],
      publishable: true,
      layout: { nodes: [] },
      definition: {
        states: [
          { key: "submitted", label: "Submitted", customerLabel: "Submitted", tone: "info", kind: "initial" },
          { key: "unused_one", label: "Unused One", customerLabel: "Unused One", tone: "neutral", kind: "active" },
          { key: "completed", label: "Completed", customerLabel: "Completed", tone: "success", kind: "terminal" },
        ],
        transitions: [{ from: "submitted", to: "completed", allowedBy: ["staff"], notifyCustomer: true, requiresNote: false }],
        stages: [
          {
            key: "intake",
            customerLabel: "Intake",
            staffLabel: "Intake",
            weight: 100,
            statusKeys: ["submitted", "completed"],
            completesOn: "customer",
            progression: "next",
            actions: { uploadDocuments: true, uploadAudio: false, recordAudio: false, answerQuestions: false },
            adminTasks: [],
            acknowledgement: { policy: "none" },
            folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
            fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
          },
        ],
      },
    };
    handlers.set("orders.admin.workflows.drafts.get", () => draft);
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);

    const { unmount } = renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-d6a" },
    );

    const removeBtn = await screen.findByRole("button", { name: "Remove from workflow: Unused One" });
    await user.click(removeBtn);
    await screen.findByRole("dialog", { name: /Remove status “Unused One”/ });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(removeBtn));

    await user.click(removeBtn);
    const dlg = await screen.findByRole("dialog", { name: /Remove status “Unused One”/ });
    await user.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(removeBtn));
    unmount();

    handlers.set("orders.admin.workflows.list", () => []);
    handlers.set("orders.admin.workflows.drafts.list", () => [
      {
        publicId: "draft-d6a-2",
        workflowPublicId: null,
        workflowKey: "custom_d6a_2",
        name: "Custom draft",
        rowVersion: 1,
        baseVersionNumber: null,
        restoredFromVersionNumber: null,
        updatedAt: new Date().toISOString(),
        validationErrors: 0,
        validationWarnings: 0,
        publishable: true,
      },
    ]);
    renderUi(
      <main id="main">
        <AdminWorkflowsPage />
      </main>,
    );
    const [discardBtn] = await screen.findAllByRole("button", { name: "Discard draft Custom draft" });
    await user.click(discardBtn!);
    await screen.findByRole("alertdialog", { name: /Discard the draft “Custom draft”/ });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(discardBtn));

    await user.click(discardBtn!);
    const alertDlg = await screen.findByRole("alertdialog", { name: /Discard the draft “Custom draft”/ });
    await user.click(within(alertDlg).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(discardBtn));
  });

  it("D6b & D6f: focuses the main heading and updates document.title on draft load, and moves focus to a named target after status removal", async () => {
    const user = userEvent.setup();
    const draft = {
      publicId: "draft-d6bf",
      workflowPublicId: null,
      workflowKey: "cloned_wf",
      name: "Cloned workflow",
      rowVersion: 1,
      baseVersionNumber: null,
      restoredFromVersionNumber: 2,
      issues: [],
      publishable: true,
      layout: { nodes: [] },
      definition: {
        states: [
          { key: "submitted", label: "Submitted", customerLabel: "Submitted", tone: "info", kind: "initial" },
          { key: "unused_a", label: "Unused A", customerLabel: "Unused A", tone: "neutral", kind: "active" },
          { key: "unused_b", label: "Unused B", customerLabel: "Unused B", tone: "neutral", kind: "active" },
          { key: "completed", label: "Completed", customerLabel: "Completed", tone: "success", kind: "terminal" },
        ],
        transitions: [{ from: "submitted", to: "completed", allowedBy: ["staff"], notifyCustomer: true, requiresNote: false }],
        stages: [
          {
            key: "intake",
            customerLabel: "Intake",
            staffLabel: "Intake",
            weight: 100,
            statusKeys: ["submitted", "completed"],
            completesOn: "customer",
            progression: "next",
            actions: { uploadDocuments: true, uploadAudio: false, recordAudio: false, answerQuestions: false },
            adminTasks: [],
            acknowledgement: { policy: "none" },
            folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
            fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
          },
        ],
      },
    };
    handlers.set("orders.admin.workflows.drafts.get", () => draft);
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);

    renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-d6bf" },
    );

    const heading = await screen.findByRole("heading", { level: 1, name: "Cloned workflow" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(document.title).toBe("Cloned workflow · ReadyPackets");

    // Removing Unused A moves focus to the next unused status's named Remove button (Unused B)
    await user.click(await screen.findByRole("button", { name: "Remove from workflow: Unused A" }));
    const dlgA = await screen.findByRole("dialog", { name: /Remove status “Unused A”/ });
    await user.click(within(dlgA).getByRole("button", { name: "Remove status" }));
    const removeB = await screen.findByRole("button", { name: "Remove from workflow: Unused B" });
    await waitFor(() => expect(document.activeElement).toBe(removeB));

    // Removing the last unused status moves focus to the named main heading, never an unnamed div
    await user.click(removeB);
    const dlgB = await screen.findByRole("dialog", { name: /Remove status “Unused B”/ });
    await user.click(within(dlgB).getByRole("button", { name: "Remove status" }));
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it("D6c, D6d & D7 inline blur: focuses new prompt on Add question, next/previous/Add on Remove question, and validates markup on blur", async () => {
    const user = userEvent.setup();
    const initialStage = {
      key: "intake",
      customerLabel: "Intake",
      staffLabel: "Intake",
      weight: 100,
      statusKeys: ["submitted"],
      completesOn: "customer",
      progression: "next",
      actions: { uploadDocuments: true, uploadAudio: false, recordAudio: false, answerQuestions: false },
      adminTasks: [],
      acknowledgement: { policy: "none" },
      folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
      fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
    } as unknown as WorkflowStage;

    function Harness() {
      const [stage, setStage] = useState(initialStage);
      return (
        <PhaseForm
          stage={stage}
          index={0}
          onChange={setStage}
          statusOptions={[{ key: "submitted", label: "Submitted", tone: "info" }]}
          takenStatuses={new Map()}
          workflowStatusKeys={["submitted"]}
          errors={{}}
          idPrefix="d6cd"
        />
      );
    }

    renderUi(
      <main>
        <Harness />
      </main>,
    );

    const addBtn = screen.getByRole("button", { name: "Add question" });
    await user.click(addBtn);
    const q1 = await screen.findByLabelText(/Question 1 prompt/i);
    await waitFor(() => expect(document.activeElement).toBe(q1));

    // D7 inline blur validation without saving
    await user.type(q1, "<script>alert(1)</script>");
    await user.tab();
    expect(await screen.findByText(WORKFLOW_MARKUP_MESSAGE)).toBeInTheDocument();

    // Add second question -> focuses Question 2 prompt (D6d)
    await user.click(addBtn);
    const q2 = await screen.findByLabelText(/Question 2 prompt/i);
    await waitFor(() => expect(document.activeElement).toBe(q2));

    // Remove Question 1 -> focuses remaining (next) question prompt (D6c)
    await user.click(screen.getByRole("button", { name: /^Remove question 1/ }));
    await waitFor(() => {
      const remaining = screen.getByLabelText(/Question 1 prompt/i);
      expect(document.activeElement).toBe(remaining);
    });

    // Remove last question -> focuses Add question button, never BODY (D6c)
    await user.click(screen.getByRole("button", { name: /^Remove question 1/ }));
    await waitFor(() => expect(document.activeElement).toBe(addBtn));
  });

  it("D6e: gives folder and acceptance controls unique accessible names including the phase name across phase cards", () => {
    handlers.set("storage.fileSync.listTargets", () => []);
    const makeStage = (key: string, label: string) =>
      ({
        key,
        customerLabel: label,
        staffLabel: label,
        weight: 50,
        statusKeys: [key],
        completesOn: "customer",
        progression: "next",
        actions: { uploadDocuments: true, uploadAudio: false, recordAudio: false, answerQuestions: false },
        adminTasks: ["review_submission"],
        acknowledgement: { policy: "none" },
        folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
        fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
      }) as unknown as WorkflowStage;

    const slots = {
      has: (name: string) => name === "fileSync",
      render: (_name: string, props: Record<string, unknown>) => (
        <PhaseFileSyncSlot {...(props as unknown as Parameters<typeof PhaseFileSyncSlot>[0])} />
      ),
    };

    renderUi(
      <main>
        <PhaseForm
          stage={makeStage("intake", "Intake")}
          index={0}
          onChange={() => {}}
          statusOptions={[{ key: "intake", label: "Intake", tone: "info" }]}
          takenStatuses={new Map()}
          workflowStatusKeys={["intake", "review"]}
          errors={{}}
          idPrefix="p1"
          slots={slots as never}
        />
        <PhaseForm
          stage={makeStage("review", "Review")}
          index={1}
          onChange={() => {}}
          statusOptions={[{ key: "review", label: "Review", tone: "info" }]}
          takenStatuses={new Map()}
          workflowStatusKeys={["intake", "review"]}
          errors={{}}
          idPrefix="p2"
          slots={slots as never}
        />
      </main>,
    );

    expect(screen.getByRole("switch", { name: "Create the Document folder for each order for Intake" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Create the Document folder for each order for Review" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Create the Audio folder for each order for Intake" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Create the Audio folder for each order for Review" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "A team member accepts it for Intake" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "A team member accepts it for Review" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Accepted automatically when submitted for Intake" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Accepted automatically when submitted for Review" })).toBeInTheDocument();
  });

  it("D7: names phase and question number in markup error, jumps Show to Phases tab prompt, and explains excluded replacement statuses", async () => {
    const user = userEvent.setup();
    const draft = {
      publicId: "draft-d7",
      workflowPublicId: null,
      workflowKey: "d7_wf",
      name: "D7 workflow",
      rowVersion: 1,
      baseVersionNumber: null,
      restoredFromVersionNumber: null,
      issues: [
        {
          severity: "error",
          code: "TEXT_MARKUP",
          path: "stages.0.questions.0.prompt",
          message: WORKFLOW_MARKUP_MESSAGE,
        },
      ],
      publishable: false,
      layout: { nodes: [] },
      definition: {
        states: [
          { key: "submitted", label: "Submitted", customerLabel: "Submitted", tone: "info", kind: "initial" },
          { key: "in_review", label: "In review", customerLabel: "In review", tone: "neutral", kind: "active" },
          { key: "completed", label: "Completed", customerLabel: "Completed", tone: "success", kind: "terminal" },
        ],
        transitions: [
          { from: "submitted", to: "in_review", allowedBy: ["staff"], notifyCustomer: true, requiresNote: false },
          { from: "in_review", to: "completed", allowedBy: ["staff"], notifyCustomer: true, requiresNote: false },
        ],
        stages: [
          {
            key: "intake",
            customerLabel: "Intake",
            staffLabel: "Intake",
            weight: 100,
            statusKeys: ["submitted", "in_review", "completed"],
            completesOn: "customer",
            progression: "next",
            actions: { uploadDocuments: true, uploadAudio: false, recordAudio: false, answerQuestions: true },
            questions: [{ key: "q_1", prompt: "<b>Bad</b>", required: true }],
            adminTasks: [],
            acknowledgement: { policy: "none" },
            folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
            fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
          },
        ],
      },
    };
    handlers.set("orders.admin.workflows.drafts.get", () => draft);
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);

    const { unmount } = renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-d7" },
    );

    // Switch away to Statuses wizard tab first, then open Show problems and click Show
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await user.click(screen.getByRole("button", { name: /Show problems/i }));
    expect(
      await screen.findByText(`Phase “Intake”, Question 1: ${WORKFLOW_MARKUP_MESSAGE}`),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Show: Phase “Intake”, Question 1/i }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Phases" })).toHaveAttribute("aria-selected", "true");
    });
    await waitFor(() => {
      const promptEl = document.querySelector<HTMLElement>('[data-issue-path="stages.0.questions.0.prompt"]');
      expect(promptEl).not.toBeNull();
      expect(document.activeElement).toBe(promptEl);
    });
    unmount();

    // Verify replacement-status hint text in RemoveStatusDialog (sole-start status in a phase)
    renderUi(
      <main>
        <RemoveStatusDialog
          open
          onOpenChange={vi.fn()}
          definition={draft.definition as never}
          index={0}
          onConfirm={vi.fn()}
        />
      </main>,
    );
    expect(
      await screen.findByText(
        "Only eligible statuses are offered. Excluded: statuses already used by another phase, final statuses, and cancelled statuses.",
      ),
    ).toBeInTheDocument();
  });

  it("D7 replacement exclusions: builds hint and no-remaining-status text from actual exclusions (sole-start, policy-gate, plain)", async () => {
    const user = userEvent.setup();
    handlers.set("compliance.policies.listPublished", () => [
      { documentPublicId: "pol_terms", title: "Customer Terms" },
    ]);

    // 1. Sole-start case with no remaining eligible status (only terminal + cancelled left)
    const soleStartEmptyDef = {
      version: 1,
      name: "D7 exclusions",
      states: [
        { key: "submitted", label: "Submitted", kind: "initial", order: 0 },
        { key: "completed", label: "Completed", kind: "terminal", order: 1 },
        { key: "canceled", label: "Canceled", kind: "normal", order: 2 },
      ],
      transitions: [{ from: "submitted", to: "completed", allowedRoles: ["staff"] }],
      stages: [],
      acceptanceGates: [],
    };
    const r1 = renderUi(
      <main>
        <RemoveStatusDialog open onOpenChange={vi.fn()} definition={soleStartEmptyDef as never} index={0} onConfirm={vi.fn()} />
      </main>,
    );
    expect(
      await screen.findByText(
        /No remaining status in this draft can become the Start status for “Submitted” \(excluded: final statuses and cancelled statuses\)/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/already used by another phase/i)).toBeNull();
    r1.unmount();

    // 2. Policy-gate case (non-start status with an acceptance gate, NOT sole-start): excludes final statuses, NOT cancelled
    const gateDef = {
      version: 1,
      name: "D7 exclusions",
      states: [
        { key: "submitted", label: "Submitted", kind: "initial", order: 0 },
        { key: "in_review", label: "In review", kind: "normal", order: 1 },
        { key: "completed", label: "Completed", kind: "terminal", order: 2 },
        { key: "canceled", label: "Canceled", kind: "normal", order: 3 },
      ],
      transitions: [{ from: "submitted", to: "in_review", allowedRoles: ["staff"] }],
      stages: [],
      acceptanceGates: [{ key: "gate_review", policyPublicId: "pol_terms", point: { stepKey: "in_review" } }],
    };
    const r2 = renderUi(
      <main>
        <RemoveStatusDialog open onOpenChange={vi.fn()} definition={gateDef as never} index={1} onConfirm={vi.fn()} />
      </main>,
    );
    await user.click(await screen.findByRole("radio", { name: /Remap references to another status/i }));
    expect(
      await screen.findByText("Only eligible statuses are offered. Excluded: final statuses."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/cancelled statuses/i)).toBeNull();
    r2.unmount();

    // Policy-gate case with no eligible replacement (only terminal status left besides removed status)
    const gateEmptyDef = {
      ...gateDef,
      states: [
        { key: "in_review", label: "In review", kind: "normal", order: 0 },
        { key: "completed", label: "Completed", kind: "terminal", order: 1 },
      ],
      stages: [
        {
          key: "review_phase",
          customerLabel: "Review",
          staffLabel: "Review",
          statusKeys: ["in_review"],
          completesOn: "staff",
          progression: "next",
          actions: { uploadDocuments: false, uploadAudio: false, recordAudio: false, answerQuestions: false },
          adminTasks: [],
          acknowledgement: { policy: "none" },
          folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
          fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
        },
      ],
    };
    const r2b = renderUi(
      <main>
        <RemoveStatusDialog open onOpenChange={vi.fn()} definition={gateEmptyDef as never} index={0} onConfirm={vi.fn()} />
      </main>,
    );
    expect(
      await screen.findByText(
        /No remaining status in this draft can validly replace “In review” \(excluded: statuses already used by another phase and final statuses\)/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/cancelled statuses/i)).toBeNull();
    r2b.unmount();

    // 3. Plain case (non-start phase status where other phases hold all other statuses, leaving only Canceled)
    const plainPhaseDef = {
      version: 1,
      name: "D7 exclusions",
      states: [
        { key: "submitted", label: "Submitted", kind: "initial", order: 0 },
        { key: "in_review", label: "In review", kind: "normal", order: 1 },
        { key: "canceled", label: "Canceled", kind: "terminal", order: 2 },
      ],
      transitions: [{ from: "submitted", to: "in_review", allowedRoles: ["staff"] }],
      stages: [
        {
          key: "intake",
          customerLabel: "Intake",
          staffLabel: "Intake",
          statusKeys: ["submitted"],
          completesOn: "customer",
          progression: "next",
          actions: { uploadDocuments: true, uploadAudio: false, recordAudio: false, answerQuestions: false },
          adminTasks: [],
          acknowledgement: { policy: "none" },
          folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
          fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
        },
        {
          key: "review",
          customerLabel: "Review",
          staffLabel: "Review",
          statusKeys: ["in_review"],
          completesOn: "staff",
          progression: "next",
          actions: { uploadDocuments: false, uploadAudio: false, recordAudio: false, answerQuestions: false },
          adminTasks: [],
          acknowledgement: { policy: "none" },
          folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
          fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
        },
      ],
      acceptanceGates: [],
    };
    const r3 = renderUi(
      <main>
        <RemoveStatusDialog open onOpenChange={vi.fn()} definition={plainPhaseDef as never} index={1} onConfirm={vi.fn()} />
      </main>,
    );
    const select = await screen.findByRole("combobox", { name: /Replacement status/i });
    expect(within(select).getByRole("option", { name: "Canceled (canceled)" })).toBeInTheDocument();
    expect(
      screen.getByText("Only eligible statuses are offered. Excluded: statuses already used by another phase."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/final statuses/i)).toBeNull();
    expect(screen.queryByText(/cancelled statuses/i)).toBeNull();
    r3.unmount();

    // Plain transition-only case (no phase, no gate, not sole-start): no exclusions
    const plainNoExclusionsDef = {
      version: 1,
      name: "D7 exclusions",
      states: [
        { key: "submitted", label: "Submitted", kind: "initial", order: 0 },
        { key: "in_review", label: "In review", kind: "normal", order: 1 },
        { key: "completed", label: "Completed", kind: "terminal", order: 2 },
      ],
      transitions: [{ from: "submitted", to: "in_review", allowedRoles: ["staff"] }],
      stages: [],
      acceptanceGates: [],
    };
    const r3b = renderUi(
      <main>
        <RemoveStatusDialog open onOpenChange={vi.fn()} definition={plainNoExclusionsDef as never} index={1} onConfirm={vi.fn()} />
      </main>,
    );
    await user.click(await screen.findByRole("radio", { name: /Remap references to another status/i }));
    expect(await screen.findByText("Any other status in this draft can replace this one.")).toBeInTheDocument();
    r3b.unmount();
  });

  it("D6g & D7-r3: keeps visible text first in accessible names (WCAG 2.5.3), includes phase name on Remove question, and passes axe on the Phases tab", async () => {
    const draft = {
      publicId: "draft-d6g",
      workflowPublicId: null,
      workflowKey: "d6g_wf",
      name: "D6g workflow",
      rowVersion: 1,
      issues: [],
      publishable: true,
      layout: { nodes: [] },
      definition: {
        version: 1,
        name: "D6g workflow",
        states: [
          { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", tone: "info", order: 0 },
          { key: "in_review", label: "In review", customerLabel: "In review", kind: "normal", tone: "warning", order: 1 },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success", order: 2 },
          { key: "legacy_unused", label: "Legacy Unused", customerLabel: "Legacy Unused", kind: "normal", tone: "neutral", order: 3 },
        ],
        transitions: [
          { from: "submitted", to: "in_review", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false },
          { from: "in_review", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false },
        ],
        stages: [
          {
            key: "intake",
            customerLabel: "Intake",
            staffLabel: "Intake",
            statusKeys: ["submitted"],
            completesOn: "customer",
            progression: "next",
            actions: { uploadDocuments: true, uploadAudio: false, recordAudio: false, answerQuestions: true },
            adminTasks: ["review_submission"],
            acknowledgement: { policy: "none" },
            questions: [{ key: "q_1", prompt: "First intake question", required: true }],
            folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
            fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
          },
          {
            key: "review",
            customerLabel: "Review",
            staffLabel: "Review",
            statusKeys: ["in_review"],
            completesOn: "customer",
            progression: "next",
            actions: { uploadDocuments: true, uploadAudio: false, recordAudio: false, answerQuestions: true },
            adminTasks: ["review_submission"],
            acknowledgement: { policy: "none" },
            questions: [{ key: "q_1", prompt: "First review question", required: false }],
            folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
            fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
          },
        ],
      },
    };
    handlers.set("orders.admin.workflows.drafts.get", () => draft);
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);

    const user = userEvent.setup();
    const { container } = renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-d6g" },
    );

    // D6g: visible text "Remove from workflow" comes first in the accessible name (WCAG 2.5.3)
    const unusedRemoveBtn = await screen.findByRole("button", { name: "Remove from workflow: Legacy Unused" });
    expect(unusedRemoveBtn.textContent).toContain("Remove from workflow");
    expect(unusedRemoveBtn.getAttribute("aria-label")).toBeNull();

    // D7-r3: Remove question buttons include the phase name and are unique across phases (studio Questions tab)
    await user.click(screen.getByRole("tab", { name: /^Questions/i }));
    expect(screen.getByRole("button", { name: "Remove question 1: Intake" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /2\.\s*Review/i }));
    expect(screen.getByRole("button", { name: "Remove question 1: Review" })).toBeInTheDocument();

    // Axe check on the Phases tab (catches label-content-name-mismatch / WCAG 2.5.3)
    await expectNoAxeViolations(container);
  });

  it("D6h: returns focus to Restore this version on Escape and Close from the 'A draft already exists' dialog", async () => {
    const user = userEvent.setup();
    handlers.set("orders.admin.workflows.restoreVersion", () =>
      Promise.reject({
        data: {
          safe: {
            domainCode: "CONFLICT",
            reasonCode: "WORKFLOW_DRAFT_EXISTS",
            safeMessage: "A draft already exists for this workflow.",
            details: { draftId: "draft_existing" },
          },
        },
      }),
    );

    renderUi(
      <main>
        <RestoreVersionButton workflowId="wf_1" versionId="ver_1" versionNumber={1} isCurrent={false} />
      </main>,
      { path: "/admin/workflows/wf_1/versions" },
    );

    const restoreBtn = screen.getByRole("button", { name: "Restore this version" });

    // Trigger "A draft already exists" and dismiss with Escape -> focus returns to Restore this version
    await user.click(restoreBtn);
    await user.click(await screen.findByRole("button", { name: "Create draft from version 1" }));
    await screen.findByRole("dialog", { name: "A draft already exists" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "A draft already exists" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(restoreBtn));

    // Re-open and dismiss with Close button -> focus returns to Restore this version
    await user.click(restoreBtn);
    await user.click(await screen.findByRole("button", { name: "Create draft from version 1" }));
    const existsDialog = await screen.findByRole("dialog", { name: "A draft already exists" });
    await user.click(within(existsDialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "A draft already exists" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(restoreBtn));
  });

  it("D7-r2a: WORKFLOW_MARKUP_MESSAGE names HTML/XML tags with an example without claiming bare '<' is refused, and blur accepts bare '<'", async () => {
    const user = userEvent.setup();
    expect(WORKFLOW_MARKUP_MESSAGE).toMatch(/HTML or XML tags/i);
    expect(WORKFLOW_MARKUP_MESSAGE).not.toMatch(/no </i);

    function Harness() {
      const [stage, setStage] = useState<WorkflowStage>(
        () =>
          ({
            key: "intake",
            customerLabel: "Intake",
            staffLabel: "Intake",
            statusKeys: ["submitted"],
            completesOn: "customer",
            progression: "next",
            actions: { uploadDocuments: false, uploadAudio: false, recordAudio: false, answerQuestions: true },
            adminTasks: [],
            acknowledgement: { policy: "none" },
            questions: [{ key: "q_1", prompt: "", required: false }],
            folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
            fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
          }) as unknown as WorkflowStage,
      );
      return (
        <main>
          <PhaseForm
            idPrefix="p-r2a"
            index={0}
            stage={stage}
            onChange={setStage}
            statusOptions={[{ key: "submitted", label: "Submitted", tone: "info" }]}
            takenStatuses={new Map()}
            workflowStatusKeys={["submitted"]}
            errors={{}}
          />
        </main>
      );
    }

    renderUi(<Harness />);
    const prompt = screen.getByLabelText(/Question 1 prompt/i);
    await user.type(prompt, "Score < 10 is fine");
    await user.tab();
    expect(screen.queryByText(WORKFLOW_MARKUP_MESSAGE)).toBeNull();

    await user.clear(prompt);
    await user.type(prompt, "No <b>tags</b>");
    await user.tab();
    expect(await screen.findByText(WORKFLOW_MARKUP_MESSAGE)).toBeInTheDocument();
  });

  it("D7-r2b: de-duplicates INITIAL_CANCELED by code+path and does not list it twice when Show problems is open on Statuses wizard", async () => {
    const user = userEvent.setup();
    const cancelMsg =
      "Status 1 (“Canceled”): a cancelled status cannot be the starting status. Choose a non-final, non-cancelled status where new orders begin.";
    const draft = {
      publicId: "draft-r2b",
      workflowPublicId: null,
      workflowKey: "r2b_wf",
      name: "R2b workflow",
      rowVersion: 1,
      issues: [
        { severity: "error", code: "INITIAL_CANCELED", path: "states.0", message: cancelMsg },
        { severity: "error", code: "INITIAL_CANCELED", path: "states.0", message: cancelMsg },
      ],
      publishable: false,
      layout: { nodes: [] },
      definition: {
        version: 1,
        name: "R2b workflow",
        states: [
          { key: "canceled", label: "Canceled", customerLabel: "Canceled", kind: "initial", tone: "neutral", order: 0 },
          { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success", order: 1 },
        ],
        transitions: [{ from: "canceled", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        stages: [],
      },
    };
    handlers.set("orders.admin.workflows.drafts.get", () => draft);
    handlers.set("orders.admin.statuses.list", () => []);
    handlers.set("compliance.policies.listPublished", () => []);
    handlers.set("storage.fileSync.listTargets", () => []);

    renderUi(
      <main id="main">
        <Route path="/admin/workflows/drafts/:draftId" component={WorkflowDesignerPage} />
      </main>,
      { path: "/admin/workflows/drafts/draft-r2b" },
    );

    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    expect(screen.getAllByText(cancelMsg)).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: /Show problems/i }));
    expect(screen.getAllByText(cancelMsg)).toHaveLength(1);
  });
});
