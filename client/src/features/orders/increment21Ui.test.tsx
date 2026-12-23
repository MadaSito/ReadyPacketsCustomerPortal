// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type * as trpcModule from "@/lib/trpc";
import { ToastProvider } from "@/ui";
import { PhaseForm } from "@/ui/phases/PhaseForm";
import { newStage } from "@/ui/phases/model";
import type { WorkflowStage } from "@shared/workflowStages";
import { CustomerOrderActionButton } from "./CustomerOrderActionButton";
import { RestoreVersionButton } from "./pages/workflows/RestoreVersionButton";

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

function trpcProxy(path: string[]): unknown {
  const key = path.join(".");
  const run = async (input: unknown) => {
    const fn = handlers.get(key);
    if (!fn) throw new Error(`Unhandled tRPC call: ${key}`);
    return fn(input);
  };
  const api = {
    queryOptions: (input: unknown) => ({ queryKey: [key, input], queryFn: () => run(input) }),
    mutationOptions: () => ({ mutationFn: run }),
    queryKey: (input?: unknown) => [key, input],
    pathKey: () => [key],
  };
  return new Proxy(api, {
    get(target, prop: string) {
      if (prop in target) return target[prop as keyof typeof target];
      return trpcProxy([...path, prop]);
    },
  });
}

vi.mock("@/lib/trpc", async (importOriginal) => {
  const actual = await importOriginal<typeof trpcModule>();
  return { ...actual, useTRPC: () => trpcProxy([]) };
});

beforeEach(() => handlers.clear());
afterEach(cleanup);

function renderWithProviders(ui: React.ReactNode, initialPath = "/orders") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const loc = memoryLocation({ path: initialPath, record: true });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <Router hook={loc.hook}>{ui}</Router>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { loc };
}

describe("Increment 21 UI: R6/R8 CustomerOrderActionButton", () => {
  it("calls orders.start and navigates to #order-wizard-anchor on Start order", async () => {
    const startSpy = vi.fn().mockResolvedValue({ started: true, changed: true });
    handlers.set("orders.start", startSpy);
    const { loc } = renderWithProviders(
      <CustomerOrderActionButton orderId="ord_1" projectName="Alpha Packet" action="start" mode="navigate" />,
    );

    const btn = screen.getByRole("button", { name: "Start order – Alpha Packet" });
    fireEvent.click(btn);
    await waitFor(() => expect(startSpy).toHaveBeenCalledWith({ orderId: "ord_1" }));
    expect(loc.history.at(-1)).toBe("/orders/ord_1#order-wizard-anchor");
  });

  it("renders accessible links for continue, open, and view actions", () => {
    renderWithProviders(
      <>
        <CustomerOrderActionButton orderId="ord_2" projectName="Beta Packet" action="continue" mode="navigate" />
        <CustomerOrderActionButton orderId="ord_3" projectName="Gamma Packet" action="open" mode="navigate" />
        <CustomerOrderActionButton orderId="ord_4" projectName="Delta Packet" action="view" mode="navigate" />
      </>,
    );

    expect(screen.getByRole("link", { name: "Continue order – Beta Packet" }).getAttribute("href")).toBe(
      "/orders/ord_2#order-wizard-anchor",
    );
    expect(screen.getByRole("link", { name: "Open order – Gamma Packet" }).getAttribute("href")).toBe(
      "/orders/ord_3#order-wizard-anchor",
    );
    expect(screen.getByRole("link", { name: "View order – Delta Packet" }).getAttribute("href")).toBe(
      "/orders/ord_4",
    );
  });
});

describe("Increment 21 UI: R14 PhaseForm customer-completed phases and Acceptance control", () => {
  const baseStage: WorkflowStage = {
    ...newStage([], "submitted"),
    actions: { uploadDocuments: true, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false },
  };

  it("shows S12 hint and hides Acceptance on manual phases, then defaults review_submission ON when switching to customer", () => {
    const onChange = vi.fn();
    render(
      <PhaseForm
        idPrefix="p0"
        stage={baseStage}
        index={0}
        errors={{}}
        onChange={onChange}
        statusOptions={[{ key: "submitted", label: "Submitted" }]}
        takenStatuses={new Map()}
        workflowStatusKeys={["submitted"]}
      />,
    );

    expect(
      screen.getByText("The customer can still view and upload, and your team decides when the phase moves on."),
    ).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Acceptance" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Phase completes"), { target: { value: "customer" } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        completesOn: "customer",
        adminTasks: ["review_submission"],
      }),
    );
  });

  it("shows Acceptance radio group on customer phases and toggles review_submission", () => {
    const onChange = vi.fn();
    render(
      <PhaseForm
        idPrefix="p0"
        stage={{ ...baseStage, completesOn: "customer", adminTasks: ["review_submission"] }}
        index={0}
        errors={{}}
        onChange={onChange}
        statusOptions={[{ key: "submitted", label: "Submitted" }]}
        takenStatuses={new Map()}
        workflowStatusKeys={["submitted"]}
      />,
    );

    const teamRadio = screen.getByRole("radio", { name: /^A team member accepts it/ }) as HTMLInputElement;
    const autoRadio = screen.getByRole("radio", { name: /^Accepted automatically when submitted/ }) as HTMLInputElement;
    expect(teamRadio.checked).toBe(true);
    expect(autoRadio.checked).toBe(false);

    fireEvent.click(autoRadio);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ adminTasks: [] }));
  });
});

describe("Increment 21 UI: R18 RestoreVersionButton", () => {
  it("hides button for the current version", () => {
    renderWithProviders(
      <RestoreVersionButton workflowId="wf_1" versionId="ver_2" versionNumber={2} isCurrent={true} />,
    );
    expect(screen.queryByRole("button", { name: /Restore this version/i })).toBeNull();
  });

  it("confirms and opens the restored draft on success", async () => {
    const restoreSpy = vi.fn().mockResolvedValue({
      draftId: "draft_9",
      rowVersion: 1,
      restoredFromVersionNumber: 1,
    });
    handlers.set("orders.admin.workflows.restoreVersion", restoreSpy);
    const { loc } = renderWithProviders(
      <RestoreVersionButton workflowId="wf_1" versionId="ver_1" versionNumber={1} isCurrent={false} />,
      "/admin/workflows/wf_1/versions",
    );

    fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
    expect(screen.getByText("Restore version 1?")).toBeTruthy();
    expect(
      screen.getByText(
        "This creates a new draft copied from version 1. Nothing changes until you publish. Publishing creates a new version used by new orders only; orders already started keep the version they started on.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create draft from version 1" }));

    await waitFor(() => expect(restoreSpy).toHaveBeenCalledWith({ workflowId: "wf_1", versionId: "ver_1" }));
    expect(loc.history.at(-1)).toBe("/admin/workflows/drafts/draft_9");
  });

  it("offers Open the draft when WORKFLOW_DRAFT_EXISTS is returned", async () => {
    const err = {
      data: {
        safe: {
          domainCode: "CONFLICT",
          reasonCode: "WORKFLOW_DRAFT_EXISTS",
          safeMessage: "A draft already exists for this workflow.",
          details: { draftId: "draft_existing" },
        },
      },
    };
    handlers.set("orders.admin.workflows.restoreVersion", vi.fn().mockRejectedValue(err));
    renderWithProviders(
      <RestoreVersionButton workflowId="wf_1" versionId="ver_1" versionNumber={1} isCurrent={false} />,
      "/admin/workflows/wf_1/versions",
    );

    fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
    fireEvent.click(screen.getByRole("button", { name: "Create draft from version 1" }));

    const openLink = await screen.findByRole("link", { name: "Open the draft" });
    expect(openLink.getAttribute("href")).toBe("/admin/workflows/drafts/draft_existing");
  });
});
