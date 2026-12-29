/** Workflow designer client: list + install, wizard, canvas, versions and read-only published view (fake tRPC only). */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { Route } from "wouter";
import type * as trpcModule from "@/lib/trpc";
import { pageA11y } from "@/test/a11y";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import AdminWorkflowsPage, { resetPhasesNoticeForTests } from "../AdminWorkflowsPage";
import { RulesReviewSummary } from "./rulesFields";
import WorkflowDesignerPage, { addCatalogStatuses, startPhases } from "./WorkflowDesignerPage";
import { PublishDraftRowAction, publishBlockers, publishedSummary } from "./PublishDraftDialog";
import WorkflowVersionPage from "./WorkflowVersionPage";
import WorkflowVersionsPage from "./WorkflowVersionsPage";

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
vi.mock("@/lib/trpc", async (original) => ({ ...(await original<typeof trpcModule>()), useTRPC: () => proxy([]), useTRPCClient: () => proxy([]) }));

const WF = "01JTESTWF0000000000000000A";
const VERSION = "01JTESTWFV000000000000000A";
const DRAFT = "01JTESTWFD000000000000000A";
const now = new Date("2026-11-20T09:00:00.000Z");
const states = [
  { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", tone: "info" },
  { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
];
const transition = { from: "submitted", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false };
const workflowRow = { publicId: WF, workflowKey: "standard", name: "Standard", isDefault: true, rowVersion: 1, versionNumber: 1, currentVersionPublicId: VERSION, draftPublicId: null, definition: { states, transitions: [transition] } };
const deadEnd = { severity: "error", code: "STATE_DEAD_END", path: "states.0", message: "Status 1 (“Submitted”) has no way out. Add a transition from it, or mark it as final." };
const draftView = (transitions: unknown[] = [], issues: unknown[] = [deadEnd]) => ({
  publicId: DRAFT,
  workflowPublicId: WF,
  workflowKey: "standard",
  name: "Standard",
  source: "copy",
  baseVersionNumber: 1,
  definition: { states, transitions },
  layout: null,
  rowVersion: 1,
  updatedAt: now,
  issues,
  publishable: issues.length === 0,
});

// FlowCanvas (React Flow) needs layout APIs jsdom lacks (same stub as client/src/ui/increment03.test.tsx).
const original = { ro: window.ResizeObserver, w: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"), h: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight") };
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 200 });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 80 });
  (window as unknown as { DOMMatrixReadOnly: unknown }).DOMMatrixReadOnly = class {
    m22: number;
    constructor(transform?: string) {
      const scale = transform?.match(/scale\(([0-9.]+)\)/)?.[1];
      this.m22 = scale !== undefined ? Number(scale) : 1;
    }
  };
  window.ResizeObserver = class {
    constructor(private readonly cb: ResizeObserverCallback) {}
    observe(target: Element) {
      this.cb([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterAll(() => {
  window.ResizeObserver = original.ro;
  if (original.w) Object.defineProperty(HTMLElement.prototype, "offsetWidth", original.w);
  if (original.h) Object.defineProperty(HTMLElement.prototype, "offsetHeight", original.h);
});

const POLICY_A = "01JTESTPOL0000000000000000";
// Shape of compliance.policies.listPublished (only currently published customer-audience policies are returned).
const policyDocs = [{ documentPublicId: POLICY_A, slug: "order-terms", title: "Synthetic order terms", audience: "customer", requiresAcceptance: true, versionNumber: 1 }];

beforeEach(() => {
  handlers.clear();
  calls.length = 0;
  resetPhasesNoticeForTests();
  handlers.set("compliance.policies.listPublished", () => policyDocs);
  handlers.set("orders.admin.workflows.transfer.status", () => ({ enabled: false, canExport: true, canImport: true, maxBytes: 2_097_152, maxWorkflows: 50 }));
});

const designer = () => renderUi(<Route path="/admin/workflows/drafts/:draftId"><WorkflowDesignerPage /></Route>, { path: `/admin/workflows/drafts/${DRAFT}` });

describe("workflows page", () => {
  it("offers to install the standard workflow when none exists (explicit action, no automatic install)", async () => {
    let installed = false;
    handlers.set("orders.admin.workflows.list", () => (installed ? [workflowRow] : []));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.installStandard", () => {
      installed = true;
      return { installed: true, workflowPublicId: WF, versionNumber: 1 };
    });
    const user = userEvent.setup();
    const { container } = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    expect(await screen.findByRole("heading", { name: "No workflow installed yet" })).toBeInTheDocument();
    await expectNoAxeViolations(container);
    expect(calls.some((c) => c.path === "orders.admin.workflows.installStandard")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Install the standard workflow now" }));
    expect(await screen.findByRole("heading", { name: "Standard" })).toBeInTheDocument();
    expect(calls.filter((c) => c.path === "orders.admin.workflows.installStandard")).toHaveLength(1);
  });

  it("lists workflows and drafts, and Edit starts a draft copied from the current version", async () => {
    handlers.set("orders.admin.workflows.list", () => [workflowRow]);
    handlers.set("orders.admin.workflows.drafts.list", () => [{ publicId: DRAFT, workflowPublicId: null, workflowKey: "rush", name: "Rush jobs", source: "blank", rowVersion: 2, updatedAt: now, errorCount: 2, warningCount: 0 }]);
    handlers.set("orders.admin.workflows.drafts.create", () => ({ publicId: "01JTESTWFD000000000000000B", rowVersion: 1 }));
    const user = userEvent.setup();
    const { container, location } = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    expect(await screen.findByRole("heading", { name: "Standard" })).toBeInTheDocument();
    expect(screen.getByText("Default")).toBeInTheDocument();
    expect((await screen.findAllByRole("link", { name: "Rush jobs" }))[0]).toHaveAttribute("href", `/admin/workflows/drafts/${DRAFT}`);
    expect(screen.getAllByText("2 to fix").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Versions of Standard" })).toHaveAttribute("href", `/admin/workflows/${WF}/versions`);
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Edit Standard" }));
    await waitFor(() => expect(location.history.at(-1)).toBe("/admin/workflows/drafts/01JTESTWFD000000000000000B"));
    expect(calls.find((c) => c.path === "orders.admin.workflows.drafts.create")?.input).toEqual({ from: "copy", copyVersionId: VERSION, workflowId: WF });
  });

  it("new workflow dialog validates the key and creates a blank draft", async () => {
    handlers.set("orders.admin.workflows.list", () => [workflowRow]);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.drafts.create", () => ({ publicId: DRAFT, rowVersion: 1 }));
    const user = userEvent.setup();
    const { location } = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    await user.click(await screen.findByRole("button", { name: "New workflow" }));
    const dialog = await screen.findByRole("dialog", { name: "New workflow" });
    await user.type(within(dialog).getByLabelText(/^Name/), "Rush jobs");
    expect(within(dialog).getByLabelText(/^Key/)).toHaveValue("rush_jobs");
    await user.clear(within(dialog).getByLabelText(/^Key/));
    await user.type(within(dialog).getByLabelText(/^Key/), "standard");
    await user.click(within(dialog).getByRole("button", { name: "Create draft" }));
    expect(await within(dialog).findByText("A workflow with this key already exists.")).toBeInTheDocument();
    await user.clear(within(dialog).getByLabelText(/^Key/));
    await user.type(within(dialog).getByLabelText(/^Key/), "rush");
    await user.click(within(dialog).getByRole("radio", { name: /Blank/ }));
    await expectNoAxeViolations(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Create draft" }));
    await waitFor(() => expect(location.history.at(-1)).toBe(`/admin/workflows/drafts/${DRAFT}`));
    expect(calls.find((c) => c.path === "orders.admin.workflows.drafts.create")?.input).toEqual({ from: "blank", workflowKey: "rush", name: "Rush jobs" });
  });

  it("new workflow dialog recommends the ReadyPackets phases and selects it by default", async () => {
    handlers.set("orders.admin.workflows.list", () => [workflowRow]);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.drafts.create", () => ({ publicId: DRAFT, rowVersion: 1 }));
    const user = userEvent.setup();
    const { location } = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    await user.click(await screen.findByRole("button", { name: "New workflow" }));
    const dialog = await screen.findByRole("dialog", { name: "New workflow" });
    expect(within(dialog).getByRole("radio", { name: /ReadyPackets phases \(recommended\)/ })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: /The standard workflow \(statuses\)/ })).not.toBeChecked();
    await user.type(within(dialog).getByLabelText(/^Name/), "Packets");
    await user.click(within(dialog).getByRole("button", { name: "Create draft" }));
    await waitFor(() => expect(location.history.at(-1)).toBe(`/admin/workflows/drafts/${DRAFT}`));
    expect(calls.find((c) => c.path === "orders.admin.workflows.drafts.create")?.input).toEqual({ from: "phases", workflowKey: "packets", name: "Packets" });
  });

  it("phases notice: keyed on the default workflow; add, convert (confirm before converting a phase-less draft in place) and dismiss", async () => {
    const title = "Your default workflow does not use phases yet";
    // Another (non-default) workflow with phases does not hide the notice.
    const other = { ...workflowRow, publicId: "01JTESTWF0000000000000000Z", workflowKey: "other", name: "Other", isDefault: false, definition: { ...workflowRow.definition, stages: [{ key: "intake" }] } };
    handlers.set("orders.admin.workflows.list", () => [workflowRow, other]);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.phases.addStandard", () => ({ draftId: "01JTESTWFD000000000000000C", created: true }));
    const convertCalls: unknown[] = [];
    handlers.set("orders.admin.workflows.phases.convertDefault", (input: unknown) => {
      convertCalls.push(input);
      const converting = Boolean((input as { convertDraftId?: string } | undefined)?.convertDraftId);
      return { draftId: DRAFT, created: false, draftName: "Standard draft", outcome: converting ? "converted" : "needs_confirm" };
    });
    const user = userEvent.setup();
    const { container, location, unmount } = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    const notice = await screen.findByRole("region", { name: title });
    await expectNoAxeViolations(container);
    await user.click(within(notice).getByRole("button", { name: "Add the ReadyPackets phases workflow" }));
    await waitFor(() => expect(location.history.at(-1)).toBe("/admin/workflows/drafts/01JTESTWFD000000000000000C"));
    await user.click(within(notice).getByRole("button", { name: "Convert Standard to phases" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Convert the draft “Standard draft” to phases?" });
    expect(location.history.at(-1)).toBe("/admin/workflows/drafts/01JTESTWFD000000000000000C");
    await user.click(within(confirm).getByRole("button", { name: "Convert draft" }));
    await waitFor(() => expect(location.history.at(-1)).toBe(`/admin/workflows/drafts/${DRAFT}`));
    expect(convertCalls.at(-1)).toEqual({ convertDraftId: DRAFT });
    expect(await screen.findByText("Converted the draft “Standard draft” to phases")).toBeInTheDocument();
    await user.click(within(notice).getByRole("button", { name: "Dismiss the phases notice" }));
    expect(screen.queryByRole("region", { name: title })).not.toBeInTheDocument();
    unmount();

    // The default's draft already has phases: opened unchanged, and the toast says so.
    resetPhasesNoticeForTests();
    handlers.set("orders.admin.workflows.phases.convertDefault", () => ({ draftId: DRAFT, created: false, draftName: "Standard draft", outcome: "opened" }));
    const second = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    await user.click(within(await screen.findByRole("region", { name: title })).getByRole("button", { name: "Convert Standard to phases" }));
    await waitFor(() => expect(second.location.history.at(-1)).toBe(`/admin/workflows/drafts/${DRAFT}`));
    expect(await screen.findByText("Opened the draft “Standard draft”: it already has phases")).toBeInTheDocument();
    second.unmount();

    // The default workflow has phases: no notice.
    resetPhasesNoticeForTests();
    handlers.set("orders.admin.workflows.list", () => [{ ...workflowRow, definition: { ...workflowRow.definition, stages: [{ key: "intake" }] } }]);
    renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    expect(await screen.findByRole("heading", { name: "Standard" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: title })).not.toBeInTheDocument();
  });
});

describe("workflows page — default workflow (07.2)", () => {
  const RUSH = "01JTESTWF0000000000000000B";
  const RUSH_VERSION = "01JTESTWFV000000000000000B";
  const rushRow = { ...workflowRow, publicId: RUSH, workflowKey: "rush", name: "Rush", isDefault: false, versionNumber: 3, currentVersionPublicId: RUSH_VERSION };
  const unpublished = { ...workflowRow, publicId: "01JTESTWF0000000000000000C", workflowKey: "later", name: "Later", isDefault: false, versionNumber: 0, currentVersionPublicId: null, definition: null };
  const cardOf = (name: string) => screen.getByRole("heading", { name, hidden: true }).closest("article")!;

  it("summarises the default, offers Set as default only on other published workflows, and explains drafts", async () => {
    handlers.set("orders.admin.workflows.list", () => [workflowRow, rushRow, unpublished]);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const { container } = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    expect(await screen.findByText("Default workflow for new orders:")).toBeInTheDocument();
    expect(screen.getByText("Standard (version 1)")).toBeInTheDocument();
    expect(within(cardOf("Standard")).getByText("Default")).toBeInTheDocument();
    expect(within(cardOf("Standard")).queryByRole("button", { name: /^Set as default/ })).not.toBeInTheDocument();
    expect(within(cardOf("Standard")).getByText("New orders use this workflow (version 1).")).toBeInTheDocument();
    expect(within(cardOf("Rush")).getByRole("button", { name: "Set as default: Rush" })).toBeInTheDocument();
    expect(within(cardOf("Later")).queryByRole("button", { name: /^Set as default/ })).not.toBeInTheDocument();
    expect(within(cardOf("Later")).getByText("Publish a version before this workflow can be the default.")).toBeInTheDocument();
    expect(screen.getByText(/A draft must be published before it can be the default workflow\./)).toBeInTheDocument();
    expect(screen.getAllByText(/Publish a draft before making it the default\./).length).toBeGreaterThan(0);
    await expectNoAxeViolations(container);
  });

  it("the dialog states the effect; Cancel changes nothing and returns focus to the button", async () => {
    handlers.set("orders.admin.workflows.list", () => [workflowRow, rushRow]);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    const button = await screen.findByRole("button", { name: "Set as default: Rush" });
    await user.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Make “Rush” the default workflow?" });
    expect(dialog).toHaveTextContent("Orders created after this use “Rush”, version 3 (its latest published version).");
    expect(dialog).toHaveTextContent("orders customers place, cart checkout, orders staff create for a customer, and orders created through the API");
    expect(dialog).toHaveTextContent("Existing orders keep the workflow version they started with.");
    expect(dialog).toHaveTextContent("Workflows are not chosen per product or package");
    expect(dialog).toHaveTextContent("Current default: Standard (version 1).");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await expectNoAxeViolations(document.body);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(calls.some((c) => c.path === "orders.admin.workflows.setDefault")).toBe(false);
    await waitFor(() => expect(button).toHaveFocus());
  });

  it("confirming switches the default: success toast, the badge moves, focus lands on the summary", async () => {
    let defaultId = WF;
    handlers.set("orders.admin.workflows.list", () => [
      { ...workflowRow, isDefault: defaultId === WF },
      { ...rushRow, isDefault: defaultId === RUSH },
    ]);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.setDefault", (input) => {
      defaultId = (input as { workflowId: string }).workflowId;
      return { workflowPublicId: RUSH, name: "Rush", versionNumber: 3, changed: true, previousWorkflowPublicId: WF };
    });
    const user = userEvent.setup();
    renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    await user.click(await screen.findByRole("button", { name: "Set as default: Rush" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Set as default" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(calls.find((c) => c.path === "orders.admin.workflows.setDefault")?.input).toEqual({ workflowId: RUSH });
    expect(await screen.findByText("Rush is now the default workflow")).toBeInTheDocument();
    expect(screen.getByText("Rush (version 3)")).toBeInTheDocument();
    expect(within(cardOf("Rush")).getByText("Default")).toBeInTheDocument();
    expect(within(cardOf("Standard")).queryByText("Default")).not.toBeInTheDocument();
    expect(within(cardOf("Standard")).getByRole("button", { name: "Set as default: Standard" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Default workflow for new orders:").closest("p")).toHaveFocus());
  });

  it("a refusal is shown in the dialog, which stays open", async () => {
    handlers.set("orders.admin.workflows.list", () => [workflowRow, rushRow]);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.setDefault", () => {
      throw Object.assign(new Error("refused"), { data: { safe: { domainCode: "VALIDATION", reasonCode: "WORKFLOW_NOT_PUBLISHED", safeMessage: "This workflow has no published version yet. Publish it first, then make it the default.", requestId: "r1" } } });
    });
    const user = userEvent.setup();
    renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    await user.click(await screen.findByRole("button", { name: "Set as default: Rush" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Set as default" }));
    expect(await within(dialog).findByText(/Publish it first, then make it the default\./)).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(within(cardOf("Standard")).getByText("Default")).toBeInTheDocument();
  });
});

describe("designer phases-first", () => {
  it("opens every draft on the Phases tab, first in the tab order", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView([transition], []));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    designer();
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Phases", "Statuses wizard", "Canvas"]);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("button", { name: "Start phases from statuses" })).toBeInTheDocument();
  });

  it("phase status choices: this workflow's statuses with its labels, then catalogue statuses; ticking one adds it", async () => {
    const stage = {
      key: "intake", customerLabel: "Intake", staffLabel: "Intake", statusKeys: ["submitted"], progression: "submit_lock",
      actions: { uploadDocuments: true, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false },
      folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" }, fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
      acknowledgement: { policy: "none" }, adminTasks: [], completesOn: "manual", weight: 1,
    };
    handlers.set("orders.admin.workflows.drafts.get", () => ({ ...draftView([transition], []), definition: { states, transitions: [transition], stages: [stage] } }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.statusCatalog.list", () => [
      { key: "submitted", staffLabel: "Catalogue submitted", customerLabel: "Submitted", tone: "info", category: "start", retired: false },
      { key: "intake_open", staffLabel: "Intake open", customerLabel: "Upload your materials", tone: "warning", category: "working", retired: false },
      { key: "old_one", staffLabel: "Old status", customerLabel: "Old", tone: "neutral", category: "working", retired: true },
    ]);
    const user = userEvent.setup();
    designer();
    expect(await screen.findByRole("checkbox", { name: "Submitted" })).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: /Catalogue submitted/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Old status/ })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("checkbox", { name: "Intake open (not in this workflow yet)" }));
    expect(await screen.findByText("Intake open: added to this workflow's statuses. Add its transitions in the Statuses wizard.")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Intake open" })).toBeChecked();

  });

  it("Review summary lists format-3 phases (not the classic groups)", async () => {
    const stage = { key: "intake", customerLabel: "Intake", staffLabel: "Intake", statusKeys: ["submitted", "completed"], progression: "submit_lock" };
    renderUi(<RulesReviewSummary definition={{ states, transitions: [transition], stages: [stage] } as unknown as Parameters<typeof RulesReviewSummary>[0]["definition"]} />, { path: "/" });
    const summary = await screen.findByRole("region", { name: "Phases, requirements, acceptance and storage" });
    expect(within(summary).getByText(/1 phase\./)).toBeInTheDocument();
    expect(within(summary).getByText(/2 statuses; submit and lock/)).toBeInTheDocument();
    expect(within(summary).queryByText("No phases. Orders show statuses only.")).not.toBeInTheDocument();
  });

  it("addCatalogStatuses adds catalogue statuses named by a phase (no transitions) and ignores retired or unknown keys", () => {
    const catalog = [
      { key: "delivered", staffLabel: "Delivered", customerLabel: "Delivered", tone: "success", category: "done", retired: false },
      { key: "old_one", staffLabel: "Old", customerLabel: "Old", tone: "neutral", category: "working", retired: true },
    ];
    const draft = { states, transitions: [transition], stages: [{ key: "a", statusKeys: ["submitted", "delivered", "old_one", "nope"] }] } as unknown as Parameters<typeof addCatalogStatuses>[0];
    const result = addCatalogStatuses(draft, catalog);
    expect(result.added).toEqual(["delivered"]);
    expect(result.definition.states.at(-1)).toMatchObject({ key: "delivered", label: "Delivered", kind: "terminal", tone: "success" });
    expect(result.definition.transitions).toHaveLength(1);
    expect(addCatalogStatuses(result.definition, catalog).added).toEqual([]);
  });

  it("starting phases from classic status groups removes the groups (a draft may not use both)", () => {
    const classic = {
      states: [{ ...states[0]!, phase: "intake" }, states[1]!],
      transitions: [transition],
      phases: [{ key: "intake", label: "Intake" }],
    } as unknown as Parameters<typeof startPhases>[0];
    const next = startPhases(classic) as unknown as { phases?: unknown; states: { phase?: string }[]; stages: { key: string; statusKeys: string[] }[] };
    expect(next.phases).toBeUndefined();
    expect(next.states.every((state) => state.phase === undefined)).toBe(true);
    expect(next.stages[0]).toMatchObject({ key: "intake", statusKeys: ["submitted"] });
  });
});

describe("workflow designer", () => {
  it("wizard: server issues block the step, then every step is reachable and Publish sends the saved draft", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView());
    let saves = 0;
    handlers.set("orders.admin.workflows.drafts.save", (input) => {
      saves += 1;
      const transitions = (input as { definition: { transitions: unknown[] } }).definition.transitions;
      return { rowVersion: 1 + saves, issues: transitions.length ? [] : [deadEnd], publishable: transitions.length > 0 };
    });
    handlers.set("orders.admin.workflows.drafts.publish", () => ({ workflowPublicId: WF, versionNumber: 2, isDefault: true }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.list", () => []);
    const user = userEvent.setup();
    const { container, location } = designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Statuses" })).toBeInTheDocument();
    expect(screen.getAllByLabelText(/^Staff label/)).toHaveLength(2);
    await expectNoAxeViolations(container);

    // Statuses step: the dead-end issue belongs to Transitions, so Statuses may continue.
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Transitions" })).toBeInTheDocument();
    // Transitions step: the server reports the dead end; Continue is blocked with the precise message.
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByText("Fix these problems to continue")).toBeInTheDocument();
    expect(screen.getAllByText(/has no way out/).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { level: 2, name: "Transitions" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add transition" }));
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Who may move" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Staff" })).toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: "Customer" }));
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Notices and notes" })).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /Require a note/ }));
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    // Increment 04: phases and requirements step (optional; edits here are undone so the publish payload is unchanged).
    expect(await screen.findByRole("heading", { level: 2, name: "Status requirements" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add phase" }));
    expect(screen.getByLabelText(/Phase 1 name/)).toHaveValue("Phase 1");
    await user.click(screen.getAllByRole("button", { name: /^Add upload to / })[0]!);
    expect(screen.getAllByLabelText(/Upload name/)[0]).toHaveValue("Documents");
    await expectNoAxeViolations(container);
    await user.click(screen.getAllByRole("button", { name: /^Remove upload / })[0]!);
    await user.click(screen.getByRole("button", { name: /^Remove phase / }));
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Review and publish" })).toBeInTheDocument();
    expect(screen.getByText("The draft has no problems and is ready to publish.")).toBeInTheDocument();
    // Increment 08 (D7): the wizard's Publish opens the shared publish dialog (change note, default, step-up).
    const publishButtons = screen.getAllByRole("button", { name: "Publish" });
    expect(publishButtons).toHaveLength(2); // persistent header button + the wizard's final step
    await user.click(publishButtons.at(-1)!);
    const dialog = await screen.findByRole("dialog", { name: /^Publish “.+”\?$/ });
    await user.click(within(dialog).getByRole("checkbox", { name: /Use for new orders/ }));
    await user.type(within(dialog).getByLabelText(/Change note/), "Customers may finish");
    await expectNoAxeViolations(document.body);
    await user.click(within(dialog).getByRole("button", { name: "Publish" }));
    const done = await screen.findByRole("dialog", { name: "Workflow published" });
    expect(within(done).getByTestId("workflow-published")).toHaveTextContent(/Version 2 of “.+” is published\./);
    expect(within(done).getByTestId("workflow-published")).toHaveTextContent("It is now the default workflow for new orders.");
    await waitFor(() => expect(within(done).getByTestId("workflow-published")).toHaveFocus());
    expect(location.history.at(-1)).toBe(`/admin/workflows/drafts/${DRAFT}`);
    await user.click(within(done).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(location.history.at(-1)).toBe(`/admin/workflows/${WF}/versions`));

    const lastSave = calls.filter((c) => c.path === "orders.admin.workflows.drafts.save").at(-1)?.input as { definition: { transitions: unknown[] } };
    expect(lastSave.definition.transitions).toEqual([{ ...transition, allowedBy: ["customer", "staff", "admin"], requiresNote: true }]);
    expect(calls.find((c) => c.path === "orders.admin.workflows.drafts.publish")?.input).toEqual({ draftId: DRAFT, expectedVersion: 1 + saves, makeDefault: true, changeNote: "Customers may finish" });
  });

  it("shows the server's conflict message when the draft changed elsewhere and does not advance", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView([transition], []));
    handlers.set("orders.admin.workflows.drafts.save", () => {
      throw Object.assign(new Error("conflict"), { data: { safe: { domainCode: "CONFLICT", reasonCode: "STALE_VERSION", safeMessage: "This draft was changed by someone else. Reload it and try again.", requestId: "r" } } });
    });
    const user = userEvent.setup();
    designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await user.click(await screen.findByRole("button", { name: "Save and continue" }));
    expect(await screen.findByText("This draft was changed by someone else. Reload it and try again.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Statuses" })).toBeInTheDocument();
  });

  it("canvas edits the same draft: add a transition with the form, edit it in the side panel, save", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView());
    handlers.set("orders.admin.workflows.drafts.save", () => ({ rowVersion: 2, issues: [], publishable: true }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    const { container } = designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await user.click(await screen.findByRole("tab", { name: "Canvas" }));
    expect(await screen.findByRole("button", { name: /Start: Submitted/ }, { timeout: 10000 })).toBeInTheDocument();
    const add = screen.getByRole("group", { name: "Add a transition" });
    await user.selectOptions(within(add).getByLabelText("From"), "submitted");
    await user.selectOptions(within(add).getByLabelText("To"), "completed");
    await user.click(within(add).getByRole("button", { name: "Add transition" }));
    expect(await screen.findByRole("button", { name: /Transition 1: from Submitted to Completed/ })).toBeInTheDocument();
    const panel = screen.getByRole("complementary", { name: "Properties" });
    expect(within(panel).getByRole("heading", { name: "Transition: Submitted to Completed" })).toBeInTheDocument();
    await user.click(within(panel).getByRole("checkbox", { name: /Require a note/ }));
    await expectNoAxeViolations(container);

    fireEvent.click(screen.getByRole("button", { name: /Start: Submitted/ }));
    expect(await within(panel).findByRole("heading", { name: "Status: Submitted" })).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "Save draft" })[0]!);
    await waitFor(() => expect(calls.some((c) => c.path === "orders.admin.workflows.drafts.save")).toBe(true));
    const saved = calls.find((c) => c.path === "orders.admin.workflows.drafts.save")?.input as { definition: { transitions: unknown[] } };
    expect(saved.definition.transitions).toEqual([{ ...transition, requiresNote: true }]);

    // The wizard shows the same edit.
    await user.click(screen.getByRole("tab", { name: "Statuses wizard" }));
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Transitions" })).toBeInTheDocument();
    expect(screen.getByText("Transition 1: Submitted to Completed")).toBeInTheDocument();
  });
});

describe("workflow designer — acceptance gates and storage folders (part B)", () => {
  it("edits a gate (policy, point, signature, ask again) and folders with a live example path; server issues show at the field", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView([transition], []));
    let saves = 0;
    handlers.set("orders.admin.workflows.drafts.save", (input) => {
      saves += 1;
      const gates = (input as { definition: { acceptanceGates?: { policyPublicId: string }[] } }).definition.acceptanceGates ?? [];
      const issues = gates.some((gate) => !gate.policyPublicId)
        ? [{ severity: "error", code: "GATE_POLICY_REQUIRED", path: "acceptanceGates.0.policyPublicId", message: "Acceptance gate 1: choose a policy from the policy centre." }]
        : [];
      return { rowVersion: 1 + saves, issues, publishable: issues.length === 0 };
    });
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    const { container } = designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await screen.findByRole("heading", { level: 2, name: "Statuses" });
    for (const next of ["Transitions", "Who may move", "Notices and notes", "Status requirements"]) {
      await user.click(screen.getByRole("button", { name: "Save and continue" }));
      expect(await screen.findByRole("heading", { level: 2, name: next })).toBeInTheDocument();
    }
    const gates = screen.getByRole("group", { name: "Acceptance gates" });
    expect(within(gates).getByText("No gates.")).toBeInTheDocument();
    await user.click(within(gates).getByRole("button", { name: "Add acceptance gate" }));
    const policy = within(gates).getByLabelText(/Gate 1 policy/);
    await waitFor(() => expect(within(policy).getByRole("option", { name: "Synthetic order terms" })).toBeInTheDocument());
    // Options come from the public published list, without the admin policy list (no step-up for designers).
    expect(calls.some((call) => call.path === "compliance.policies.admin.listDocuments")).toBe(false);
    const applies = within(gates).getByLabelText(/Gate 1 applies/);
    // Final statuses cannot be gated (nothing is submitted from them).
    expect(within(applies).getAllByRole("option").map((o) => o.textContent)).toEqual(["Before any work on the order", "Before submitting from “Submitted”"]);

    // Saving without a policy: the server's message appears at the field and the step is blocked.
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findAllByText("Acceptance gate 1: choose a policy from the policy centre.")).not.toHaveLength(0);
    expect(screen.getByRole("heading", { level: 2, name: "Status requirements" })).toBeInTheDocument();

    await user.selectOptions(policy, POLICY_A);
    await user.selectOptions(applies, "step:submitted");
    await user.selectOptions(within(gates).getByLabelText(/Gate 1 signature/), "typed_name");
    await user.click(within(gates).getByRole("checkbox", { name: "Ask again when the policy has a new version" }));

    const storage = screen.getByRole("group", { name: "Storage folder" });
    expect(within(storage).getByText("customers/RPCUS-ZEUGREE-A1B2C3D4/orders/RP-C3D4-ZEUGRE-ICEQUE-001/Intake")).toBeInTheDocument();
    const folder = within(storage).getByLabelText(/Default storage folder/);
    await user.type(folder, "../secret");
    expect(within(storage).getByText("No example yet: the folder path is not valid.")).toBeInTheDocument();
    await user.clear(folder);
    await user.click(folder);
    await user.paste("clients/{customer_ref}/{order_ref}");
    expect(within(storage).getByText("clients/RPCUS-ZEUGREE-A1B2C3D4/RP-C3D4-ZEUGRE-ICEQUE-001")).toBeInTheDocument();

    // Per-slot folder overrides the workflow default in the example.
    await user.click(screen.getAllByRole("button", { name: /^Add upload to / })[0]!);
    const slotFolder = screen.getAllByLabelText(/^Storage folder \(optional\)/)[0]!;
    await user.click(slotFolder);
    await user.paste("uploads/{slot}");
    expect(screen.getByText("uploads/Documents")).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Review and publish" })).toBeInTheDocument();
    const lastSave = calls.filter((c) => c.path === "orders.admin.workflows.drafts.save").at(-1)?.input as {
      definition: { acceptanceGates: unknown[]; storageFolder: string; states: { requirements?: { uploads: { storageFolder?: string }[] } }[] };
    };
    expect(lastSave.definition.acceptanceGates).toEqual([{ key: "terms", policyPublicId: POLICY_A, point: { stepKey: "submitted" }, signatureMode: "typed_name", askAgainOnNewVersion: false }]);
    expect(lastSave.definition.storageFolder).toBe("clients/{customer_ref}/{order_ref}");
    expect(lastSave.definition.states[0]!.requirements!.uploads[0]!.storageFolder).toBe("uploads/{slot}");
  });

  it("a gate can be removed and the policy list failing still leaves the editor usable", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => ({ ...draftView([transition], []), definition: { states, transitions: [transition], acceptanceGates: [{ key: "terms", policyPublicId: "01JTESTPOL00000000000000ZZ", point: "order_start", signatureMode: "checkbox", askAgainOnNewVersion: true }] } }));
    handlers.set("orders.admin.workflows.drafts.save", () => ({ rowVersion: 2, issues: [], publishable: true }));
    handlers.set("compliance.policies.listPublished", () => {
      throw new Error("FORBIDDEN");
    });
    const user = userEvent.setup();
    designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await screen.findByRole("heading", { level: 2, name: "Statuses" });
    for (let i = 0; i < 4; i += 1) await user.click(screen.getByRole("button", { name: "Save and continue" }));
    const gates = await screen.findByRole("group", { name: "Acceptance gates" });
    expect(await within(gates).findByText(/The policy list could not be loaded/)).toBeInTheDocument();
    expect(within(gates).getByRole("option", { name: "Policy not available (unpublished or removed)" })).toBeInTheDocument();
    await user.click(within(gates).getByRole("button", { name: "Remove gate 1" }));
    expect(within(gates).getByText("No gates.")).toBeInTheDocument();
  });
});

describe("workflow designer — customer tasks and findings (increment 06, D8)", () => {
  const toRules = async (user: ReturnType<typeof userEvent.setup>) => {
    await screen.findByRole("heading", { level: 2, name: "Statuses" });
    for (let i = 0; i < 4; i += 1) await user.click(screen.getByRole("button", { name: "Save and continue" }));
    await screen.findByRole("heading", { level: 2, name: "Status requirements" });
  };

  it("adds a recording and a document task with presets and response modes; the saved definition carries them", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView([transition], []));
    handlers.set("orders.admin.workflows.drafts.save", () => ({ rowVersion: 2, issues: [], publishable: true }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    const { container } = designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await toRules(user);

    await user.click(screen.getAllByRole("button", { name: /^Add recording to / })[0]!);
    expect(screen.getByLabelText(/How the customer adds audio/)).toHaveValue("either");
    const minutes = screen.getByLabelText(/Longest recording \(minutes\)/);
    await user.clear(minutes);
    await user.type(minutes, "15");

    await user.click(screen.getAllByRole("button", { name: /^Add document task to / })[0]!);
    await user.type(screen.getByLabelText(/Document name/), "Contract to sign");
    await user.click(screen.getByRole("checkbox", { name: "Edit in the portal" }));
    const presets = screen.getAllByRole("group", { name: /^File type presets for / }).at(-1)!;
    expect(within(presets).getByRole("checkbox", { name: /^Word/ })).toBeChecked();
    await user.click(within(presets).getByRole("checkbox", { name: /^PDF/ }));
    await user.click(within(presets).getByRole("checkbox", { name: /^Images/ }));
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Review and publish" })).toBeInTheDocument();
    const lastSave = calls.filter((c) => c.path === "orders.admin.workflows.drafts.save").at(-1)?.input as {
      definition: { states: { requirements?: { uploads: { kind: string; capture?: string; maxMinutes?: number }[]; documents?: { label: string; responseModes: string[]; allowedTypes: string[] }[] } }[] };
    };
    const requirements = lastSave.definition.states[0]!.requirements!;
    expect(requirements.uploads.at(-1)).toMatchObject({ kind: "audio", capture: "either", maxMinutes: 15 });
    expect(requirements.documents?.[0]).toMatchObject({ label: "Contract to sign", responseModes: ["edit_in_portal", "upload_reply"] });
    expect(requirements.documents?.[0]?.allowedTypes).toEqual(["docx", "png", "jpg"]);
  });

  it("the “to fix” badge opens a findings list and Show focuses the field with the problem", async () => {
    const labelIssue = { severity: "error", code: "UPLOAD_LABEL_REQUIRED", path: "states.0.requirements.uploads.0.label", message: "Submitted: upload 1 needs a name." };
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      ...draftView([transition], [labelIssue]),
      definition: { states: [{ ...states[0], requirements: { uploads: [{ key: "contract", label: "", kind: "document", minCount: 1, maxCount: 1, allowedTypes: ["pdf"], uploadedBy: ["customer"] }], acknowledgements: [] } }, states[1]], transitions: [transition] },
    }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await screen.findByRole("heading", { level: 2, name: "Statuses" });
    const toggle = screen.getByRole("button", { name: /1 to fix/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const findings = document.getElementById("wf-findings")!;
    await user.click(within(findings).getByRole("button", { name: `Show: ${labelIssue.message}` }));
    expect(await screen.findByRole("heading", { level: 2, name: "Status requirements" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement?.id).toBe("wf-field-states-0-requirements-uploads-0-label"));
    expect(document.activeElement).toHaveAttribute("aria-invalid", "true");
  });

  it("a finding without a matching field falls back to the step's problem list", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView([], [deadEnd]));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await screen.findByRole("heading", { level: 2, name: "Statuses" });
    await user.click(screen.getByRole("button", { name: /1 to fix/ }));
    await user.click(within(document.getElementById("wf-findings")!).getByRole("button", { name: `Show: ${deadEnd.message}` }));
    await waitFor(() => expect(["wf-step-problems", "wf-field-states-0"]).toContain(document.activeElement?.id));
  });
});

describe("workflow designer — review summary", () => {
  it("Review and publish summarises phases, requirement counts, gates and the files folder", async () => {
    const reviewStates = [
      { ...states[0]!, phase: "intake", requirements: { uploads: [{ key: "brief", label: "Brief", kind: "document", minCount: 1, maxCount: 1, allowedTypes: ["pdf"], uploadedBy: ["customer"], storageFolder: "Briefs/{order_ref}" }], acknowledgements: [{ key: "terms", title: "Terms", body: "Synthetic.", acceptedBy: "customer", requireTypedName: false }] } },
      { ...states[1]!, phase: "delivery" },
    ];
    const definition = {
      phases: [{ key: "intake", label: "Intake" }, { key: "delivery", label: "Delivery" }],
      states: reviewStates,
      transitions: [transition],
      storageFolder: "Orders/{order_ref}",
      acceptanceGates: [{ key: "terms", policyPublicId: POLICY_A, point: { stepKey: "submitted" }, signatureMode: "typed_name", askAgainOnNewVersion: true }],
    };
    handlers.set("orders.admin.workflows.drafts.get", () => ({ ...draftView([transition], []), definition }));
    handlers.set("orders.admin.workflows.drafts.save", () => ({ rowVersion: 2, issues: [], publishable: true }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    const { container } = designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await screen.findByRole("heading", { level: 2, name: "Statuses" });
    for (const next of ["Transitions", "Who may move", "Notices and notes", "Status requirements", "Review and publish"]) {
      await user.click(screen.getByRole("button", { name: "Save and continue" }));
      expect(await screen.findByRole("heading", { level: 2, name: next })).toBeInTheDocument();
    }
    const summary = screen.getByRole("region", { name: "Phases, requirements, acceptance and storage" });
    expect(summary).toHaveTextContent("Each phase locks when the order moves on");
    expect(summary).toHaveTextContent("Intake: 1 status; requirements: 1 upload, 1 acknowledgement");
    expect(summary).toHaveTextContent("Delivery: 1 status; requirements: None");
    expect(await within(summary).findByText("Synthetic order terms")).toBeInTheDocument();
    expect(summary).toHaveTextContent("before submitting from “Submitted”; type their full name; asked again for a new policy version");
    expect(summary).toHaveTextContent("Orders/{order_ref}; 1 upload slot uses its own folder");
    expect(summary).toHaveTextContent("Example: Orders/RP-C3D4-ZEUGRE-ICEQUE-001");
    // 07.2: where the default lives (a new version of an existing workflow).
    expect(screen.getByText(/A draft must be published before it can be the default\./)).toHaveTextContent("You can change the default workflow any time with “Set as default” on the Workflows list.");
    // Increment 08 (D7): the default choice moved into the publish dialog.
    expect(screen.queryByRole("checkbox", { name: /Use for new orders \(default workflow\)/ })).toBeNull();
    expect(screen.getByText(/Publish opens a short dialog to add a change note/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("07.2: a draft for a NEW workflow keeps the make-default checkbox and says it can be chosen now or later", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => ({ ...draftView([transition], []), workflowPublicId: null, workflowKey: "rush", name: "Rush", source: "blank" }));
    handlers.set("orders.admin.workflows.drafts.save", () => ({ rowVersion: 2, issues: [], publishable: true }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await screen.findByRole("heading", { level: 2, name: "Statuses" });
    for (const next of ["Transitions", "Who may move", "Notices and notes", "Status requirements", "Review and publish"]) {
      await user.click(screen.getByRole("button", { name: "Save and continue" }));
      expect(await screen.findByRole("heading", { level: 2, name: next })).toBeInTheDocument();
    }
    expect(screen.getByText(/You can make this new workflow the default in the publish dialog, or publish now and choose it later\./)).toHaveTextContent("“Set as default” on the Workflows list");
    await user.click(screen.getByTestId("workflow-publish"));
    const dialog = await screen.findByRole("dialog", { name: "Publish “Rush”?" });
    expect(dialog).toHaveTextContent("Publishing creates version 1 of this new workflow.");
    expect(within(dialog).getByRole("checkbox", { name: /Use for new orders \(default workflow\)/ })).not.toBeChecked();
  });
});

describe("increment 08 D7: persistent Publish and the drafts row action", () => {
  it("publishBlockers lists the reasons and the confirmation names the version and the default", () => {
    expect(publishBlockers({ errorCount: 0 })).toEqual([]);
    expect(publishBlockers({ errorCount: 1, busy: true, nameMissing: true })).toEqual(["Fix 1 problem in the draft first.", "Enter a name for the workflow.", "Wait until saving finishes."]);
    expect(publishBlockers({ errorCount: 3 })).toEqual(["Fix 3 problems in the draft first."]);
    expect(publishedSummary("Rush", { versionNumber: 4, isDefault: true })).toEqual({ title: "Version 4 of “Rush” is published.", detail: expect.stringContaining("It is now the default workflow for new orders.") });
    expect(publishedSummary("Rush", { versionNumber: 1, isDefault: false }).detail).toMatch(/^It is not the default workflow, so new orders keep using the current default\./);
  });

  it("header Publish is on every tab, disabled with listed reasons while the saved draft has errors", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView([], [deadEnd]));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    const { container } = designer();
    const publish = await screen.findByTestId("workflow-publish");
    expect(publish).toBeDisabled();
    const reasons = screen.getByTestId("workflow-publish-reasons");
    expect(publish).toHaveAttribute("aria-describedby", reasons.id);
    expect(reasons).toHaveTextContent("Publishing is not available yet:");
    expect(reasons).toHaveTextContent("Fix 1 problem in the draft first.");
    for (const tab of ["Phases", "Statuses wizard", "Canvas"]) {
      await user.click(screen.getByRole("tab", { name: tab }));
      expect(screen.getByTestId("workflow-publish")).toBeDisabled();
    }
    await expectNoAxeViolations(container);
  });

  it("header Publish with unsaved edits saves first; errors keep the dialog closed and open the problem list", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView([transition], []));
    handlers.set("orders.admin.workflows.drafts.save", () => ({ rowVersion: 2, issues: [deadEnd], publishable: false }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    designer();
    const publish = await screen.findByTestId("workflow-publish");
    expect(publish).toBeEnabled();
    await user.type(screen.getByLabelText(/Workflow name/), " edited");
    await user.click(publish);
    expect(await screen.findByText("Fix the problems listed below before publishing.")).toBeInTheDocument();
    expect(calls.some((c) => c.path === "orders.admin.workflows.drafts.save")).toBe(true);
    expect(calls.some((c) => c.path === "orders.admin.workflows.drafts.publish")).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("workflow-publish")).toBeDisabled();
  });

  it("header Publish on the Phases tab opens the dialog; Cancel publishes nothing and returns focus", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => draftView([transition], []));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const user = userEvent.setup();
    designer();
    const publish = await screen.findByTestId("workflow-publish");
    expect(screen.queryByTestId("workflow-publish-reasons")).toBeNull();
    await user.click(publish);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("checkbox", { name: /Use for new orders/ })).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Change note/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("workflow-publish")).toHaveFocus());
    expect(calls.some((c) => c.path === "orders.admin.workflows.drafts.publish")).toBe(false);
  });

  it("row action: shown only for drafts that validate; publishes with the row's version and confirms (not default)", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => ({ ...draftView([transition], []), rowVersion: 5 }));
    handlers.set("orders.admin.workflows.drafts.publish", () => ({ workflowPublicId: WF, versionNumber: 3, isDefault: false }));
    const user = userEvent.setup();
    const ok = { publicId: DRAFT, name: "Rush jobs", rowVersion: 5, newWorkflow: false, errorCount: 0 };
    // The row (and its opener) disappears once the drafts list refetches; focus must land somewhere persistent.
    let refetch = () => {};
    function Rows() {
      const [rows, setRows] = useState([ok]);
      refetch = () => setRows([]);
      return (
        <main id="main" tabIndex={-1}>
          <h1>Workflows</h1>
          {rows.map((row) => (
            <PublishDraftRowAction key={row.publicId} draft={row} />
          ))}
        </main>
      );
    }
    const first = renderUi(<PublishDraftRowAction draft={{ ...ok, errorCount: 2 }} />);
    expect(screen.queryByRole("button", { name: /Publish draft/ })).toBeNull();
    first.unmount();
    renderUi(<Rows />);
    await user.click(screen.getByRole("button", { name: "Publish draft Rush jobs" }));
    const dialog = await screen.findByRole("dialog", { name: "Publish “Rush jobs”?" });
    expect(dialog).toHaveTextContent("Publishing creates a new version. Orders already in progress keep the version they started on.");
    await expectNoAxeViolations(document.body);
    await user.click(within(dialog).getByRole("button", { name: "Publish" }));
    const done = await screen.findByRole("dialog", { name: "Workflow published" });
    expect(done).toHaveTextContent("Version 3 of “Rush jobs” is published.");
    expect(done).toHaveTextContent("It is not the default workflow, so new orders keep using the current default.");
    expect(calls.find((c) => c.path === "orders.admin.workflows.drafts.publish")?.input).toEqual({ draftId: DRAFT, expectedVersion: 5, makeDefault: false });
    await expectNoAxeViolations(document.body);
    await user.click(within(done).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.getByRole("main")).toHaveFocus());
    // Delayed refetch removes the row: focus stays on the persistent target, never drops to <body>.
    act(() => refetch());
    expect(screen.queryByRole("button", { name: "Publish draft Rush jobs" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  it("row action: a server refusal is shown in the dialog without publishing", async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => ({ ...draftView([transition], []), rowVersion: 1 }));
    handlers.set("orders.admin.workflows.drafts.publish", () => {
      throw Object.assign(new Error("stale"), { data: { safe: { domainCode: "CONFLICT", reasonCode: "STALE_VERSION", safeMessage: "This draft was changed by someone else. Reload it and try again.", requestId: "r" } } });
    });
    const user = userEvent.setup();
    renderUi(<PublishDraftRowAction draft={{ publicId: DRAFT, name: "Rush jobs", rowVersion: 1, newWorkflow: true, errorCount: 0 }} />);
    await user.click(screen.getByRole("button", { name: "Publish draft Rush jobs" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Publish" }));
    expect(await within(dialog).findByText("This draft was changed by someone else. Reload it and try again.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Workflow published" })).toBeNull();
  });
});

describe("designer part B page accessibility", () => {
  // The rules step with a gate and the folder fields (with the live example), checked as a page in light and dark.
  const prepare = async () => {
    handlers.set("orders.admin.workflows.drafts.get", () => ({ ...draftView([transition], []), definition: { states, transitions: [transition], acceptanceGates: [{ key: "terms", policyPublicId: "01JTESTPOL00000000000000ZZ", point: "order_start", signatureMode: "checkbox", askAgainOnNewVersion: true }] } }));
    handlers.set("orders.admin.workflows.drafts.save", () => ({ rowVersion: 2, issues: [], publishable: true }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    document.title = "Workflow draft · Console";
    renderUi(<main><Route path="/admin/workflows/drafts/:draftId"><WorkflowDesignerPage /></Route></main>, { path: `/admin/workflows/drafts/${DRAFT}` });
    await userEvent.setup().click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await screen.findByRole("heading", { level: 2, name: "Statuses" });
    for (const next of ["Transitions", "Who may move", "Notices and notes", "Status requirements"]) {
      fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
      await screen.findByRole("heading", { level: 2, name: next });
    }
    await screen.findByRole("group", { name: "Acceptance gates" });
  };
  pageA11y("designer rules step with an acceptance gate and storage folders", prepare);
});

describe("published versions", () => {
  it("lists versions with order counts and links to the read-only view", async () => {
    handlers.set("orders.admin.workflows.versions", () => ({
      workflow: { publicId: WF, workflowKey: "standard", name: "Standard", isDefault: true },
      versions: [
        { publicId: VERSION, versionNumber: 2, isCurrent: true, createdAt: now, changeNote: "Customers may finish", stateCount: 2, stageCount: 1, transitionCount: 1, orderCount: 0 },
        { publicId: "01JTESTWFV000000000000000B", versionNumber: 1, isCurrent: false, createdAt: now, changeNote: null, stateCount: 2, stageCount: 0, transitionCount: 1, orderCount: 7 },
      ],
    }));
    const { container } = renderUi(<Route path="/admin/workflows/:workflowId/versions"><WorkflowVersionsPage /></Route>, { path: `/admin/workflows/${WF}/versions` });
    expect((await screen.findAllByRole("link", { name: "Version 2" }))[0]).toHaveAttribute("href", `/admin/workflows/versions/${VERSION}`);
    expect(screen.getAllByText("Current").length).toBeGreaterThan(0);
    expect(screen.getAllByText("7").length).toBeGreaterThan(0);
    expect(screen.getAllByText("1 phase, 2 statuses, 1 transitions").length).toBeGreaterThan(0);
    expect(screen.getAllByText("2 statuses, 1 transitions").length).toBeGreaterThan(0);
    await expectNoAxeViolations(container);
  });

  it("shows a published version read-only on the canvas and in tables", async () => {
    handlers.set("orders.admin.workflows.version", () => ({
      publicId: VERSION,
      workflowPublicId: WF,
      workflowName: "Standard",
      versionNumber: 2,
      isCurrent: true,
      createdAt: now,
      definition: { states, transitions: [transition] },
      layout: { nodes: [{ key: "completed", x: 400, y: 0 }] },
      changeNote: "Customers may finish",
    }));
    const { container } = renderUi(<Route path="/admin/workflows/versions/:versionId"><WorkflowVersionPage /></Route>, { path: `/admin/workflows/versions/${VERSION}` });
    expect(await screen.findByRole("heading", { level: 1, name: "Standard: version 2" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /Transition 1: from Submitted to Completed/ })).toBeInTheDocument();
    expect(screen.getByText("Customers may finish")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save draft" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Standard" })).toHaveAttribute("href", `/admin/workflows/${WF}/versions`);
    await expectNoAxeViolations(container);
  });
});

describe("increment 10 (D1): status colours", () => {
  const catalog = [
    { key: "submitted", staffLabel: "Submitted", customerLabel: "Submitted", tone: "info", color: "purple", category: "active", retired: false },
    { key: "completed", staffLabel: "Completed", customerLabel: "Completed", tone: "success", color: null, category: "completed", retired: false },
  ];

  it("the workflows page links to Statuses and colours, names it in the intro, and chips use the resolved colour", async () => {
    handlers.set("orders.statusCatalog.list", () => catalog);
    handlers.set("orders.admin.workflows.list", () => [{ ...workflowRow, definition: { states: [{ ...states[0], color: "teal" }, states[1]], transitions: [transition] } }]);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    const { container } = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    expect(await screen.findByRole("link", { name: "Statuses and colours" })).toHaveAttribute("href", "/admin/workflows/statuses");
    expect(screen.getByText(/Use Statuses and colours to change the labels and badge colours shared by every workflow\./)).toBeInTheDocument();
    // The state's own colour wins over the catalogue; a status without either keeps the tone colour.
    await waitFor(() => expect(container.querySelector('[data-rp-status-badge][data-status-tone="info"]')).toHaveAttribute("data-status-color", "teal"));
    expect(container.querySelector('[data-rp-status-badge][data-status-tone="success"]')).toHaveAttribute("data-status-color", "auto");
    await expectNoAxeViolations(container);
  });

  it("designer status form: colour picker (Automatic by default) with the hint, saved on the state, and a Manage shared statuses link in a new tab", async () => {
    handlers.set("orders.statusCatalog.list", () => catalog);
    handlers.set("orders.admin.workflows.drafts.get", () => draftView());
    let saved: { definition: { states: { key: string; color?: string | null }[] } } | null = null;
    handlers.set("orders.admin.workflows.drafts.save", (input) => {
      saved = input as typeof saved;
      return { rowVersion: 2, issues: [deadEnd], publishable: false };
    });
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.list", () => []);
    const user = userEvent.setup();
    const { container } = designer();
    await user.click(await screen.findByRole("tab", { name: "Statuses wizard" }));
    await screen.findByRole("heading", { level: 2, name: "Statuses" });
    const pickers = container.querySelectorAll<HTMLElement>("[data-rp-status-color-picker]");
    expect(pickers).toHaveLength(2);
    const first = within(pickers[0]!);
    expect(first.getByRole("radio", { name: /Automatic/ })).toBeChecked();
    expect(first.getByText("Leave on Automatic to follow the colour set on the Order statuses page")).toBeInTheDocument();
    const links = screen.getAllByRole("link", { name: "Manage shared statuses (opens in a new tab)" });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute("href", "/admin/workflows/statuses");
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
    await user.click(first.getByRole("radio", { name: /^Teal/ }));
    expect(first.getByRole("radio", { name: /^Teal/ })).toBeChecked();
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(saved).not.toBeNull());
    expect(saved!.definition.states[0]).toMatchObject({ key: "submitted", color: "teal" });
    expect(saved!.definition.states[1]!.color ?? null).toBeNull();
  });

  it("shows Restored from version N in the draft header when restoredFromVersionNumber is present", async () => {
    handlers.set("orders.statusCatalog.list", () => catalog);
    handlers.set("orders.admin.workflows.drafts.get", () => ({
      ...draftView(),
      baseVersionNumber: 3,
      restoredFromVersionNumber: 2,
    }));
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.list", () => []);
    designer();
    expect(await screen.findByText(/Draft of a new version \(Restored from version 2\)\./)).toBeInTheDocument();
    expect(screen.queryByText(/based on version 3/)).toBeNull();
  });
});

describe("increment 28.7: archive, restore, and permanent delete on the workflows page", () => {
  const RUSH = "01JTESTWF0000000000000000B";
  const ARCH_USED = "01JTESTWF0000000000000000C";
  const ARCH_UNUSED = "01JTESTWF0000000000000000D";
  const rushActive = {
    ...workflowRow,
    publicId: RUSH,
    workflowKey: "rush",
    name: "Rush",
    isDefault: false,
    archivedAt: null,
    orderCount: 0,
    rowVersion: 2,
    versionNumber: 3,
  };
  const archivedUsed = {
    ...workflowRow,
    publicId: ARCH_USED,
    workflowKey: "legacy_used",
    name: "Legacy Used",
    isDefault: false,
    archivedAt: now,
    orderCount: 4,
    rowVersion: 5,
    versionNumber: 2,
  };
  const archivedUnused = {
    ...workflowRow,
    publicId: ARCH_UNUSED,
    workflowKey: "legacy_unused",
    name: "Legacy Unused",
    isDefault: false,
    archivedAt: now,
    orderCount: 0,
    rowVersion: 3,
    versionNumber: 1,
  };
  const stepUpError = Object.assign(new Error("Verify"), {
    data: { safe: { domainCode: "STEP_UP_REQUIRED", reasonCode: "STEP_UP_REQUIRED", safeMessage: "Confirm your password to continue.", requestId: "r-su" } },
  });

  it("shows Archive only on non-default published workflows, cancels cleanly without mutating, and handles step-up cancellation without retrying", async () => {
    handlers.set("orders.admin.workflows.list", () => [
      { ...workflowRow, archivedAt: null, orderCount: 2 },
      rushActive,
    ]);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.archive", () => {
      throw stepUpError;
    });
    const user = userEvent.setup();
    const { container } = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    await screen.findByRole("button", { name: "Archive Rush" });
    expect(screen.queryByRole("button", { name: "Archive Standard" })).not.toBeInTheDocument();

    // Cancel confirmation dialog: zero mutation sent, focus returns to Archive button
    const archiveBtn = screen.getByRole("button", { name: "Archive Rush" });
    await user.click(archiveBtn);
    const dialog = await screen.findByRole("dialog", { name: "Archive “Rush”?" });
    expect(dialog).toHaveTextContent("Existing orders are unaffected and no new order will use it.");
    await expectNoAxeViolations(container);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(calls.some((c) => c.path === "orders.admin.workflows.archive")).toBe(false);
    await waitFor(() => expect(archiveBtn).toHaveFocus());

    // Confirm triggers step-up; cancelling step-up sends no retry mutation and shows no error callout
    await user.click(archiveBtn);
    const dialog2 = await screen.findByRole("dialog", { name: "Archive “Rush”?" });
    await user.click(within(dialog2).getByRole("button", { name: "Archive workflow" }));
    const stepUpDialog = await screen.findByRole("dialog", { name: /Confirm it's you/i });
    const callsBeforeCancel = calls.filter((c) => c.path === "orders.admin.workflows.archive").length;
    await user.click(within(stepUpDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Confirm it's you/i })).not.toBeInTheDocument());
    expect(calls.filter((c) => c.path === "orders.admin.workflows.archive")).toHaveLength(callsBeforeCancel);
    expect(within(dialog2).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("renders collapsed Archived workflows section, disables Delete permanently with count when orders exist, restores, and deletes unused after exact name confirmation", async () => {
    let list = [
      { ...workflowRow, archivedAt: null, orderCount: 1 },
      archivedUsed,
      archivedUnused,
    ];
    handlers.set("orders.admin.workflows.list", () => list);
    handlers.set("orders.admin.workflows.drafts.list", () => []);
    handlers.set("orders.admin.workflows.restore", (input) => {
      const { workflowId } = input as { workflowId: string };
      list = list.map((w) => (w.publicId === workflowId ? { ...w, archivedAt: null, rowVersion: w.rowVersion + 1 } : w));
      return { workflowPublicId: workflowId, workflowKey: "legacy_used", name: "Legacy Used", rowVersion: 6 };
    });
    handlers.set("orders.admin.workflows.deletePermanently", (input) => {
      const { workflowId } = input as { workflowId: string };
      list = list.filter((w) => w.publicId !== workflowId);
      return { workflowPublicId: workflowId, workflowKey: "legacy_unused", name: "Legacy Unused", versionsDeleted: 1, autoQueueEntriesRemoved: 0 };
    });

    const user = userEvent.setup();
    const { container } = renderUi(<AdminWorkflowsPage />, { path: "/admin/workflows" });
    const toggle = await screen.findByRole("button", { name: "Archived workflows (2)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls", "archived-workflows-panel");
    expect(document.getElementById("archived-workflows-panel")).toHaveAttribute("hidden");
    expect(screen.getByText("Legacy Used")).not.toBeVisible();

    // Expand archived section
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("Legacy Used")).toBeInTheDocument();
    expect(screen.getByText("Legacy Unused")).toBeInTheDocument();
    expect(screen.getByText("Cannot delete permanently while 4 orders use this workflow.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete permanently: Legacy Used" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete permanently: Legacy Unused" })).toBeEnabled();
    await expectNoAxeViolations(container);

    // Delete unused workflow requires exact name confirmation
    await user.click(screen.getByRole("button", { name: "Delete permanently: Legacy Unused" }));
    const delDialog = await screen.findByRole("dialog", { name: "Delete “Legacy Unused” permanently?" });
    const confirmDel = within(delDialog).getByRole("button", { name: "Delete permanently" });
    expect(confirmDel).toBeDisabled();
    const input = within(delDialog).getByRole("textbox");
    await user.type(input, "wrong name");
    expect(confirmDel).toBeDisabled();
    await user.clear(input);
    await user.type(input, "Legacy Unused");
    expect(confirmDel).toBeEnabled();
    await user.click(confirmDel);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(calls.find((c) => c.path === "orders.admin.workflows.deletePermanently")?.input).toEqual({
      workflowId: ARCH_UNUSED,
      expectedVersion: 3,
      confirmation: "Legacy Unused",
    });
    expect(await screen.findByText("Legacy Unused deleted permanently")).toBeInTheDocument();

    // Restore archived used workflow
    await user.click(screen.getByRole("button", { name: "Restore Legacy Used" }));
    const restoreDialog = await screen.findByRole("dialog", { name: "Restore “Legacy Used”?" });
    await user.click(within(restoreDialog).getByRole("button", { name: "Restore workflow" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(calls.find((c) => c.path === "orders.admin.workflows.restore")?.input).toEqual({
      workflowId: ARCH_USED,
      expectedVersion: 5,
    });
    expect(await screen.findByText("Legacy Used restored")).toBeInTheDocument();
  });
});
