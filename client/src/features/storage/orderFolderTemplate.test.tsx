/**
 * Increment 13 D5 — Component, model, security-generation-pinning, and WCAG 2.2 AA (`pageA11y`
 * light/dark axe) tests for `/admin/storage/order-folders`.
 *
 * Synthetic names only (e.g. "Stage One/Notes", "Zeus Archive").
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as trpcModule from "@/lib/trpc";
import { RouteFocus } from "@/app/RouteFocus";
import { pageA11y } from "@/test/a11y";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import type {
  BulkOrderFoldersStatusView,
  OrderFolderTemplateGetView,
  WorkflowFolderSummaryView,
} from "./orderFolderTemplateApi";
import { OrderFolderTemplatePage } from "./OrderFolderTemplatePage";

const { handlers } = vi.hoisted(() => ({
  handlers: {} as Record<string, (input: unknown) => unknown>,
}));

vi.mock("@/lib/trpc", async (original) => {
  const call = (path: string, input: unknown) => {
    const handler = handlers[path];
    if (!handler) return Promise.reject(new Error(`unmocked ${path}`));
    try {
      return Promise.resolve(handler(input));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const keyFor = (key: string, input?: unknown) =>
    input === undefined ? [key] : [key, input];
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        const key = path.join(".");
        if (prop === "queryOptions") {
          return (input?: unknown, opts?: Record<string, unknown>) => ({
            queryKey: keyFor(key, input),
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
        if (prop === "mutate" || prop === "query") {
          return (input?: unknown) => call(key, input);
        }
        if (prop === "queryKey" || prop === "pathKey") {
          return (input?: unknown) => keyFor(key, input);
        }
        if (prop === "pathFilter" || prop === "queryFilter") {
          return () => ({ queryKey: [key] });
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

const ROUTE_PATH = "/admin/storage/order-folders";
const CONN_PRIMARY_ID = "01JEC130000000000000000001";
const CONN_PHASE_ID = "01JEC130000000000000000002";
const CONN_EXTRA_ID = "01JEC130000000000000000003";
const CONN_REAPPROVE_ID = "01JEC130000000000000000004";
const RUN_ID = "01JEC130000000000000000099";

function makeSafeError(
  message: string,
  reasonCode: string,
  details?: Record<string, unknown>,
  domainCode: "VALIDATION" | "CONFLICT" | "FORBIDDEN" = "VALIDATION",
): Error {
  return Object.assign(new Error(message), {
    data: {
      safe: {
        domainCode,
        reasonCode,
        safeMessage: message,
        details,
      },
    },
  });
}

function defaultGetView(
  overrides: Partial<OrderFolderTemplateGetView> = {},
): OrderFolderTemplateGetView {
  return {
    version: 3,
    folders: [
      {
        name: "Stage One",
        children: [{ name: "Notes", children: [] }],
      },
      {
        name: "Client Uploads",
        children: [],
      },
    ],
    extraConnectionPublicIds: [],
    folderCount: 3,
    updatedAt: "2026-12-04T10:00:00.000Z",
    updatedByName: "Zeus Greene",
    connections: [
      {
        publicId: CONN_PRIMARY_ID,
        name: "Primary SharePoint Library",
        kind: "sharepoint",
        enabled: true,
        selectable: true,
        usedFor: ["order_files"],
        needsReapproval: false,
        destinationVersion: 1,
      },
      {
        publicId: CONN_PHASE_ID,
        name: "Phase Review Drive",
        kind: "onedrive",
        enabled: true,
        selectable: true,
        usedFor: ["phase_files"],
        needsReapproval: false,
        destinationVersion: 4,
      },
      {
        publicId: CONN_EXTRA_ID,
        name: "Zeus Archive Library",
        kind: "sharepoint",
        enabled: true,
        selectable: true,
        usedFor: [],
        needsReapproval: false,
        destinationVersion: 7,
      },
    ],
    limits: {
      maxDepth: 4,
      maxFolders: 60,
      maxNameLength: 120,
      maxExtraDestinations: 5,
    },
    ...overrides,
  };
}

function defaultBulkStatus(
  overrides: Partial<BulkOrderFoldersStatusView> = {},
): BulkOrderFoldersStatusView {
  return {
    run: null,
    eligibleOrders: { open: 12, all: 29 },
    ...overrides,
  };
}

function defaultWorkflows(): WorkflowFolderSummaryView[] {
  return [
    {
      workflowPublicId: "01JEC130000000000000000050",
      name: "Standard Packet Workflow",
      format: 2,
      storageFolderBase: "customers/{customer_id}/orders/{order_ref}",
      hasOrderRef: true,
      hasOrderToken: true,
      phases: [
        {
          key: "stage_one",
          label: "Stage One",
          documents: "Stage One/Documents",
          audio: "Stage One/Audio",
        },
      ],
    },
    {
      workflowPublicId: "01JEC130000000000000000051",
      name: "Shared Intake Workflow",
      format: 2,
      storageFolderBase: "shared/{phase}",
      hasOrderRef: false,
      hasOrderToken: false,
      phases: [
        {
          key: "intake",
          label: "Intake",
          documents: "Shared Docs",
          audio: "",
        },
      ],
    },
  ];
}

function setupDefaultHandlers() {
  let currentTemplate = defaultGetView();
  let currentBulk = defaultBulkStatus();
  let currentWorkflows = defaultWorkflows();

  const saveSpy = vi.fn((input: unknown) => {
    const payload = input as {
      expectedVersion: number;
      folders: OrderFolderTemplateGetView["folders"];
      extraConnectionPublicIds: string[];
      expectedExtraDestinationVersions: Array<{
        connectionPublicId: string;
        destinationVersion: number;
      }>;
    };
    currentTemplate = {
      ...currentTemplate,
      version: currentTemplate.version + 1,
      folders: payload.folders,
      extraConnectionPublicIds: payload.extraConnectionPublicIds,
      connections: currentTemplate.connections.map((conn) =>
        payload.extraConnectionPublicIds.includes(conn.publicId)
          ? { ...conn, needsReapproval: false }
          : conn,
      ),
    };
    return {
      version: currentTemplate.version,
      changed: true,
    };
  });

  const bulkStartSpy = vi.fn((input: unknown) => {
    const { scope } = input as { scope: "open" | "all" };
    currentBulk = {
      ...currentBulk,
      run: {
        publicId: RUN_ID,
        scope,
        state: "running",
        scanned: 4,
        staged: 3,
        startedAt: "2026-12-04T10:06:00.000Z",
        finishedAt: null,
        reasonCode: null,
      },
    };
    return currentBulk;
  });

  const bulkCancelSpy = vi.fn((input: unknown) => {
    const { runPublicId } = input as { runPublicId: string };
    if (currentBulk.run && currentBulk.run.publicId === runPublicId) {
      currentBulk = {
        ...currentBulk,
        run: {
          ...currentBulk.run,
          state: "canceled",
          finishedAt: "2026-12-04T10:07:00.000Z",
          reasonCode: "ORDER_FOLDERS_BULK_CANCELED",
        },
      };
    }
    return { canceled: true };
  });

  handlers["storage.orderFolderTemplate.get"] = () => currentTemplate;
  handlers["storage.orderFolderTemplate.save"] = (input) => saveSpy(input);
  handlers["storage.orderFolderTemplate.workflowFolders"] = () => currentWorkflows;
  handlers["storage.orderFolders.bulkStatus"] = () => currentBulk;
  handlers["storage.orderFolders.bulkStart"] = (input) => bulkStartSpy(input);
  handlers["storage.orderFolders.bulkCancel"] = (input) => bulkCancelSpy(input);

  return {
    getTemplate: () => currentTemplate,
    setTemplate: (next: OrderFolderTemplateGetView) => {
      currentTemplate = next;
    },
    setBulk: (next: BulkOrderFoldersStatusView) => {
      currentBulk = next;
    },
    setWorkflows: (next: WorkflowFolderSummaryView[]) => {
      currentWorkflows = next;
    },
    saveSpy,
    bulkStartSpy,
    bulkCancelSpy,
  };
}

function renderOrderFoldersPage() {
  const stepUpSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
  const api = fakeAuthApi({ stepUp: stepUpSpy });
  const view = renderUi(
    <main>
      <RouteFocus title="Order folders" path={ROUTE_PATH} />
      <OrderFolderTemplatePage />
    </main>,
    { api, path: ROUTE_PATH },
  );
  return { ...view, stepUpSpy };
}

beforeEach(() => {
  for (const key of Object.keys(handlers)) {
    delete handlers[key];
  }
});

afterEach(() => {
  cleanup();
});

// Light + dark WCAG 2.2 AA axe suite via shared `pageA11y` helper.
pageA11y(ROUTE_PATH, async () => {
  setupDefaultHandlers();
  renderOrderFoldersPage();
  await screen.findByRole("heading", { level: 1, name: "Order folders" });
  await screen.findByRole("list", { name: "Default folders" });
});

describe("OrderFolderTemplatePage — tree editor, destinations, bulk runs, and workflow summary", () => {
  it("renders nested lists with full-path button labels, permanent M365 notice, workflow warning, and analytics masking", async () => {
    setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });
    expect(screen.getAllByText("3 of 60 folders").length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getByText(
        "Removing a folder here does not delete anything in Microsoft 365. Folders already created stay where they are.",
      ),
    ).toBeInTheDocument();

    // Nested list structure and full-path accessible button labels.
    expect(screen.getByRole("button", { name: "Rename Stage One" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add subfolder in Stage One" })).toBeInTheDocument();
    const childList = screen.getByRole("list", { name: "Subfolders of Stage One" });
    expect(
      within(childList).getByRole("button", { name: "Rename Stage One/Notes" }),
    ).toBeInTheDocument();
    expect(
      within(childList).getByRole("button", { name: "Remove Stage One/Notes" }),
    ).toBeInTheDocument();

    // Masking on folder-name input when editing.
    await user.click(screen.getByRole("button", { name: "Rename Stage One/Notes" }));
    const nameInput = screen.getByLabelText(/^Folder name/);
    expect(nameInput).toHaveFocus();
    expect(nameInput).toHaveClass("ph-no-capture");
    expect(nameInput).toHaveAttribute("data-clarity-mask", "true");

    // Workflow summary flags the workflow missing {order_ref} before {phase}.
    expect(await screen.findByText("Standard Packet Workflow")).toBeInTheDocument();
    expect(screen.getByText("Shared Intake Workflow")).toBeInTheDocument();
    expect(screen.getByText("Default folders skipped")).toBeInTheDocument();
    expect(screen.getByText(/default folders are not created for its orders/i)).toBeInTheDocument();
  });

  it("supports add, NFC rename, move up/down, leaf remove focus, and confirmed subtree remove focus", async () => {
    const ctx = setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    // Add a top-level folder and type a decomposed NFD name ("Cafe\u0301") -> normalised to NFC ("Café").
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    const input = screen.getByLabelText(/^Folder name/);
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "Cafe\u0301" } });
    expect((input as HTMLInputElement).value).toBe("Caf\u00e9");

    await user.click(screen.getByRole("button", { name: /Done editing/ }));
    expect(screen.getByRole("button", { name: "Rename Caf\u00e9" })).toHaveFocus();

    // Move "Café" up above "Client Uploads".
    await user.click(screen.getByRole("button", { name: "Move up Caf\u00e9" }));

    // Remove leaf "Client Uploads" without a confirmation dialog -> focus moves to previous sibling ("Café").
    await user.click(screen.getByRole("button", { name: "Remove Client Uploads" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Rename Caf\u00e9" })).toHaveFocus();
    });

    // Removing "Stage One" (has 1 subfolder) opens a destructive confirmation alertdialog.
    await user.click(screen.getByRole("button", { name: "Remove Stage One" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: /Remove "Stage One" and 1 subfolder\?/,
    });
    await user.click(within(dialog).getByRole("button", { name: "Remove folders" }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Rename Stage One" })).not.toBeInTheDocument();
      // Stage One was the first top-level item (no previous sibling, no parent), so focus lands on Add folder.
      expect(screen.getByRole("button", { name: "Add folder" })).toHaveFocus();
    });

    // Save sends NFC-normalised folder tree.
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(ctx.saveSpy).toHaveBeenCalledTimes(1));
    expect(ctx.saveSpy).toHaveBeenCalledWith({
      expectedVersion: 3,
      folders: [{ name: "Caf\u00e9", children: [] }],
      extraConnectionPublicIds: [],
      expectedExtraDestinationVersions: [],
    });
  });

  it("shows inline validation errors (reserved names, slashes, duplicates) and blocks Save", async () => {
    const ctx = setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    const input = screen.getByLabelText(/^Folder name/);

    // Reserved Windows/SharePoint name CON.
    await user.type(input, "CON");
    expect(screen.getByText(/reserved by Windows and SharePoint/i)).toBeInTheDocument();

    // Slash character.
    await user.clear(input);
    await user.type(input, "Alpha/Beta");
    expect(screen.getByText(/Folder names cannot contain \/.*Add subfolder/i)).toBeInTheDocument();

    // Case-insensitive duplicate of existing "Stage One".
    await user.clear(input);
    await user.type(input, "stage one");
    expect(
      screen.getByText(/Another folder at this level already uses this name/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(ctx.saveSpy).not.toHaveBeenCalled();
  });

  it("validates 'Add several at once' with parseOrderFolderOutline, lists bad lines, and adds nothing until clean", async () => {
    setupDefaultHandlers();
    const user = userEvent.setup();
    const { container } = renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });
    await user.click(screen.getByRole("button", { name: "Add several at once" }));

    const dialog = await screen.findByRole("dialog", { name: "Add several at once" });
    await expectNoAxeViolations(container);

    const textarea = within(dialog).getByLabelText(/^Folder paths/);
    expect(textarea).toHaveClass("ph-no-capture");
    expect(textarea).toHaveAttribute("data-clarity-mask", "true");

    // Bad line 2 (reserved name CON) and line 3 (> 4 levels deep).
    fireEvent.change(textarea, {
      target: {
        value: "Stage Two/Drafts\nStage Two/CON\nL1/L2/L3/L4/L5",
      },
    });
    await user.click(within(dialog).getByRole("button", { name: "Add folders" }));

    // Dialog stays open, lists line numbers, and tree still has 3 folders.
    expect(within(dialog).getByText("Line 2:")).toBeInTheDocument();
    expect(within(dialog).getByText(/reserved by Windows and SharePoint/i)).toBeInTheDocument();
    expect(within(dialog).getByText("Line 3:")).toBeInTheDocument();
    expect(within(dialog).getByText(/nested at most 4 levels deep/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename Stage Two" })).not.toBeInTheDocument();

    // Fix outline -> adds folders cleanly and closes dialog.
    fireEvent.change(textarea, {
      target: {
        value: "Stage Two/Drafts\nStage One/Audio",
      },
    });
    await user.click(within(dialog).getByRole("button", { name: "Add folders" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Add several at once" }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Rename Stage Two" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Rename Stage Two/Drafts" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename Stage One/Audio" })).toBeInTheDocument();
    expect(screen.getAllByText("6 of 60 folders").length).toBeGreaterThanOrEqual(1);
  });

  it("does not implicitly re-approve a needsReapproval connection on unrelated save, and sends destinationVersion when explicitly ticked", async () => {
    const ctx = setupDefaultHandlers();
    ctx.setTemplate(
      defaultGetView({
        extraConnectionPublicIds: [CONN_REAPPROVE_ID],
        connections: [
          ...defaultGetView().connections,
          {
            publicId: CONN_REAPPROVE_ID,
            name: "Retargeted SharePoint Vault",
            kind: "sharepoint",
            enabled: true,
            selectable: true,
            usedFor: [],
            needsReapproval: true,
            destinationVersion: 9,
          },
        ],
      }),
    );

    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    // Warning is displayed and checkbox starts unticked despite server listing CONN_REAPPROVE_ID.
    expect(
      screen.getByText(/storage location changed since it was approved/i),
    ).toBeInTheDocument();
    const reapproveCheckbox = screen.getByRole("checkbox", {
      name: /Create default folders for every order on Retargeted SharePoint Vault/,
    });
    expect(reapproveCheckbox).not.toBeChecked();

    // Make an unrelated folder edit and save -> CONN_REAPPROVE_ID is NOT sent!
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.type(screen.getByLabelText(/^Folder name/), "Intake Packet");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(ctx.saveSpy).toHaveBeenCalledTimes(1));
    expect(ctx.saveSpy).toHaveBeenLastCalledWith({
      expectedVersion: 3,
      folders: [
        { name: "Stage One", children: [{ name: "Notes", children: [] }] },
        { name: "Client Uploads", children: [] },
        { name: "Intake Packet", children: [] },
      ],
      extraConnectionPublicIds: [],
      expectedExtraDestinationVersions: [],
    });

    // Now explicitly tick Retargeted SharePoint Vault and save -> sends destinationVersion 9!
    await user.click(reapproveCheckbox);
    expect(reapproveCheckbox).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(ctx.saveSpy).toHaveBeenCalledTimes(2));
    expect(ctx.saveSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        extraConnectionPublicIds: [CONN_REAPPROVE_ID],
        expectedExtraDestinationVersions: [
          { connectionPublicId: CONN_REAPPROVE_ID, destinationVersion: 9 },
        ],
      }),
    );
  });

  it("reloads connections, preserves unsaved folder edits, unticks the changed connection, and shows plain text on ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED", async () => {
    const ctx = setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    // Add an unsaved folder AND tick Zeus Archive Library (loaded at destinationVersion 7).
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.type(screen.getByLabelText(/^Folder name/), "Keep My Edit");
    await user.click(screen.getByRole("button", { name: /Done editing/ }));

    const extraCheckbox = screen.getByRole("checkbox", {
      name: /Create default folders for every order on Zeus Archive Library/,
    });
    await user.click(extraCheckbox);
    expect(extraCheckbox).toBeChecked();

    // Simulate concurrent retargeting on the server (destinationVersion 7 -> 8) before Save lands.
    ctx.setTemplate(
      defaultGetView({
        connections: defaultGetView().connections.map((conn) =>
          conn.publicId === CONN_EXTRA_ID ? { ...conn, destinationVersion: 8 } : conn,
        ),
      }),
    );
    handlers["storage.orderFolderTemplate.save"] = () => {
      throw makeSafeError(
        "An order folder destination changed.",
        "ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED",
        undefined,
        "CONFLICT",
      );
    };

    await user.click(screen.getByRole("button", { name: "Save changes" }));

    // Plain sentence shown once.
    const destMessages = await screen.findAllByText(
      "This connection changed while you were editing. Check it and tick it again to approve it.",
    );
    expect(destMessages).toHaveLength(1);

    // Unsaved folder edit is still intact!
    expect(screen.getByRole("button", { name: "Rename Keep My Edit" })).toBeInTheDocument();
    // Changed connection is unticked!
    expect(extraCheckbox).not.toBeChecked();

    // Re-ticking now picks up refreshed destinationVersion 8 and succeeds.
    handlers["storage.orderFolderTemplate.save"] = (input) => ctx.saveSpy(input);
    await user.click(extraCheckbox);
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(ctx.saveSpy).toHaveBeenCalledTimes(1));
    expect(ctx.saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedExtraDestinationVersions: [
          { connectionPublicId: CONN_EXTRA_ID, destinationVersion: 8 },
        ],
      }),
    );
  });

  it("shows 'No changes to save.' on changed:false and renders conflict / server validation errors once", async () => {
    setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    // 1. Unchanged save returns changed:false -> shows "No changes to save." rather than success toast.
    handlers["storage.orderFolderTemplate.save"] = () => ({
      version: 3,
      changed: false,
    });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect((await screen.findAllByText("No changes to save.")).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Default order folders saved.")).not.toBeInTheDocument();

    // 2. Conflict (ORDER_FOLDER_TEMPLATE_CHANGED) shown once in plain language.
    handlers["storage.orderFolderTemplate.save"] = () => {
      throw makeSafeError(
        "The default folders changed.",
        "ORDER_FOLDER_TEMPLATE_CHANGED",
        undefined,
        "CONFLICT",
      );
    };
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const conflictMessages = await screen.findAllByText(
      /Someone else updated the default folders while you were editing/i,
    );
    expect(conflictMessages).toHaveLength(1);

    // 3. Server ORDER_FOLDER_TEMPLATE_INVALID ("${path}:${code}") deduplicates repeated issues.
    handlers["storage.orderFolderTemplate.save"] = () => {
      throw makeSafeError(
        "One or more default folders are invalid.",
        "ORDER_FOLDER_TEMPLATE_INVALID",
        {
          issues: ["0:NAME_RESERVED", "0:NAME_RESERVED"],
        },
        "VALIDATION",
      );
    };
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const invalidMessages = await screen.findAllByText(
      /Stage One: This name is reserved by Windows and SharePoint/,
    );
    expect(invalidMessages).toHaveLength(1);
  });

  it("guards unsaved changes: disables Existing orders, prompts before Discard and before leaving via link", async () => {
    setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.type(screen.getByLabelText(/^Folder name/), "Draft Folder");
    await user.click(screen.getByRole("button", { name: /Done editing/ }));

    // Existing orders button is disabled with explanation while unsaved changes exist.
    expect(screen.getByText("Save or discard your changes first")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Create folders for existing orders" }),
    ).toBeDisabled();

    // Clicking breadcrumb link triggers leave confirmation alertdialog.
    await user.click(screen.getByRole("link", { name: "Storage connections" }));
    const leaveDialog = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await user.click(within(leaveDialog).getByRole("button", { name: "Stay on page" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("alertdialog", { name: "Leave without saving?" }),
      ).not.toBeInTheDocument();
    });

    // Discard restores baseline and re-enables Existing orders.
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    const discardDialog = await screen.findByRole("alertdialog", {
      name: "Discard unsaved changes?",
    });
    await user.click(within(discardDialog).getByRole("button", { name: "Discard changes" }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Rename Draft Folder" })).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Create folders for existing orders" }),
      ).toBeEnabled();
    });
  });

  it("handles Existing orders bulk start, step-up-free Cancel with runPublicId, TEMPLATE_CHANGED, and BULK_STALLED states", async () => {
    const ctx = setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    // Eligible counts shown on radio cards.
    expect(await screen.findByRole("radio", { name: /Open orders \(12\)/ })).toBeChecked();
    const allRadio = screen.getByRole("radio", { name: /All orders \(29\)/ });
    await user.click(allRadio);
    expect(allRadio).toBeChecked();

    // Confirm and start bulk run.
    await user.click(screen.getByRole("button", { name: "Create folders for existing orders" }));
    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "Create default folders for all 29 orders?",
    });
    await user.click(within(confirmDialog).getByRole("button", { name: "Start folder run" }));

    await waitFor(() => expect(ctx.bulkStartSpy).toHaveBeenCalledWith({ scope: "all" }));
    expect(await screen.findByText(/Scanned 4 orders/)).toBeInTheDocument();
    expect(
      screen.getByText(/folders already queued will still be created/i),
    ).toBeInTheDocument();

    // Cancel passes runPublicId without step-up.
    await user.click(screen.getByRole("button", { name: "Cancel run" }));
    await waitFor(() => expect(ctx.bulkCancelSpy).toHaveBeenCalledWith({ runPublicId: RUN_ID }));
    expect(await screen.findByText("Folder run cancelled")).toBeInTheDocument();

    // Simulate TEMPLATE_CHANGED cancelled state.
    ctx.setBulk(
      defaultBulkStatus({
        run: {
          publicId: RUN_ID,
          scope: "open",
          state: "canceled",
          scanned: 10,
          staged: 6,
          startedAt: "2026-12-04T10:06:00.000Z",
          finishedAt: "2026-12-04T10:08:00.000Z",
          reasonCode: "TEMPLATE_CHANGED",
        },
      }),
    );
    cleanup();
    renderOrderFoldersPage();
    expect(
      await screen.findByText(/The default folders changed\. Start again to apply them\./),
    ).toBeInTheDocument();

    // Simulate BULK_STALLED failed state.
    ctx.setBulk(
      defaultBulkStatus({
        run: {
          publicId: RUN_ID,
          scope: "open",
          state: "failed",
          scanned: 10,
          staged: 6,
          startedAt: "2026-12-04T04:00:00.000Z",
          finishedAt: "2026-12-04T10:08:00.000Z",
          reasonCode: "BULK_STALLED",
        },
      }),
    );
    cleanup();
    renderOrderFoldersPage();
    expect(await screen.findByText("Folder run stalled")).toBeInTheDocument();
    expect(screen.getByText(/made no progress for 6 hours/i)).toBeInTheDocument();
  });
});
