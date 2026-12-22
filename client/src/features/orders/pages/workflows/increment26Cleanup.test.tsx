import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type { WorkflowStage } from "@shared/workflowStages";
import type * as trpcModule from "@/lib/trpc";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { PhaseForm } from "@/ui/phases/PhaseForm";
import WorkflowDesignerPage from "./WorkflowDesignerPage";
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
  return { ...actual, useTRPC: () => node("") };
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
    await user.click(screen.getByRole("button", { name: "Remove from workflow" }));

    const dialog = await screen.findByRole("dialog", { name: /Remove status “Kept”/ });
    await user.click(within(dialog).getByRole("button", { name: "Remove status and references" }));
    expect(screen.queryByRole("heading", { name: "Statuses not used in any phase" })).toBeNull();
  });
});

describe("Increment 26 W2: larger acceptance controls and 44 px targets", () => {
  it("renders 6-row vertically resizable acknowledgement textarea and full-width Acceptance fieldset with 44 px row targets and 0 axe violations", async () => {
    const onChange = vi.fn();
    const { container } = renderUi(
      <main>
        <PhaseForm
          stage={baseStage()}
          index={0}
          idPrefix="inc26-w2"
          workflowStatusKeys={["submitted", "review"]}
          onChange={onChange}
          statusOptions={[
            { key: "submitted", label: "Submitted", tone: "info" },
            { key: "review", label: "In review", tone: "warning" },
          ]}
          takenStatuses={new Map()}
          errors={{}}
        />
      </main>,
    );

    const ackTextarea = screen.getByLabelText(/Acknowledgement message/i) as HTMLTextAreaElement;
    expect(ackTextarea.rows).toBeGreaterThanOrEqual(6);
    expect(ackTextarea.className).toContain("resize-y");

    const acceptanceFieldset = screen.getByRole("group", { name: "Acceptance" });
    expect(acceptanceFieldset.className).toContain("@2xl:col-span-2");

    const teamRadio = within(acceptanceFieldset).getByRole("radio", { name: "A team member accepts it" });
    const autoRadio = within(acceptanceFieldset).getByRole("radio", { name: "Accepted automatically when submitted" });
    expect(teamRadio).toHaveAccessibleDescription(/waits in review/i);
    expect(autoRadio).toHaveAccessibleDescription(/completes immediately/i);
    expect(teamRadio.closest("div")?.className).toContain("min-h-11");
    expect(autoRadio.closest("div")?.className).toContain("min-h-11");

    fireEvent.click(autoRadio);
    expect(onChange).toHaveBeenCalled();

    await expectNoAxeViolations(container);
  });
});
