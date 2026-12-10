/**
 * Increment 13 D5 — Component, model, security-generation-pinning, accessibility, and WCAG 2.2 AA
 * (`pageA11y` light/dark axe) tests for `/admin/storage/order-folders`.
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
const CONN_UNAPPROVED_DISABLED_ID = "01JEC130000000000000000005";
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
        destinationSummary: {
          lines: [
            { label: "Site", value: "contoso.sharepoint.com/sites/operations" },
            { label: "Library", value: "Orders" },
            { label: "Root folder", value: "Drive root" },
          ],
        },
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
        destinationSummary: {
          lines: [
            { label: "Account", value: "ops@example.test" },
            { label: "Drive", value: "OneDrive" },
            { label: "Root folder", value: "Portal/Phases" },
          ],
        },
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
        destinationSummary: {
          lines: [
            { label: "Site", value: "contoso.sharepoint.com/sites/archive" },
            { label: "Library", value: "Archive Packets" },
            { label: "Root folder", value: "Orders/2026" },
          ],
        },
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
  it("renders nested lists with full-path button labels, permanent M365 notice, workflow warning, and analytics masking across all path-bearing regions", async () => {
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

    // Live regions inside <main> are masked (S2).
    const statusRegions = within(screen.getByRole("main")).getAllByRole("status");
    expect(statusRegions).toHaveLength(2);
    for (const region of statusRegions) {
      expect(region).toHaveClass("ph-no-capture");
      expect(region).toHaveAttribute("data-clarity-mask", "true");
    }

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
    await user.click(screen.getByRole("button", { name: /Done editing/ }));

    // Workflow summary flags the workflow missing {order_ref} before {phase} and is masked (S2).
    const wfHeading = await screen.findByText("Standard Packet Workflow");
    expect(wfHeading.closest(".ph-no-capture")).toHaveAttribute("data-clarity-mask", "true");
    expect(screen.getByText("Shared Intake Workflow")).toBeInTheDocument();
    expect(screen.getByText("Default folders skipped")).toBeInTheDocument();
    expect(screen.getByText(/default folders are not created for its orders/i)).toBeInTheDocument();

    // Portalled subtree-removal confirmation masks folder names and paths inside the portal (S2).
    await user.click(screen.getByRole("button", { name: "Remove Stage One" }));
    const removeDialog = await screen.findByRole("alertdialog", {
      name: /Remove "Stage One" and 1 subfolder\?/,
    });
    const maskedInPortal = removeDialog.querySelectorAll(".ph-no-capture[data-clarity-mask='true']");
    expect(maskedInPortal.length).toBeGreaterThanOrEqual(2);
    await user.click(within(removeDialog).getByRole("button", { name: "Cancel" }));
  });

  it("supports add, IME-safe NFC rename, move focus restoration (M1), leaf remove focus, and confirmed subtree remove focus", async () => {
    const ctx = setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    // Add a top-level folder and test IME composition (L2): raw during composition, NFC on compositionEnd.
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    const input = screen.getByLabelText(/^Folder name/) as HTMLInputElement;
    expect(input).toHaveFocus();

    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "Cafe\u0301" } });
    expect(input.value).toBe("Cafe\u0301");
    fireEvent.compositionEnd(input, { currentTarget: { value: "Cafe\u0301" } });
    expect(input.value).toBe("Caf\u00e9");

    await user.click(screen.getByRole("button", { name: /Done editing/ }));
    expect(screen.getByRole("button", { name: "Rename Caf\u00e9" })).toHaveFocus();

    // Now there are 3 top-level folders: Stage One (0), Client Uploads (1), Café (2).
    // M1(b): Move Stage One down (0 -> 1) -> Move down is still enabled at index 1, so focus stays on Move down Stage One!
    await user.click(screen.getByRole("button", { name: "Move down Stage One" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Move down Stage One" })).toHaveFocus();
    });

    // M1(a): Move Stage One back up to index 0 -> Move up becomes disabled, so focus lands on Move down Stage One (never BODY)!
    await user.click(screen.getByRole("button", { name: "Move up Stage One" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Move up Stage One" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Move down Stage One" })).toHaveFocus();
    });

    // Move "Café" up above "Client Uploads".
    await user.click(screen.getByRole("button", { name: "Move up Caf\u00e9" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Move up Caf\u00e9" })).toHaveFocus();
    });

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

  it("refocuses an already-editing invalid Folder name input on Save, shows 'Fix folder names before saving', clears it when fixed, and links row errors via aria-describedby (L1)", async () => {
    const ctx = setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    const input = screen.getByLabelText(/^Folder name/);

    // Reserved Windows/SharePoint name CON while row is ALREADY in edit mode.
    await user.type(input, "CON");
    expect(screen.getByText(/reserved by Windows and SharePoint/i)).toBeInTheDocument();

    // Move focus to Save changes and click it while the invalid row is already editing (live QA finding).
    const saveBtn = screen.getByRole("button", { name: "Save changes" });
    saveBtn.focus();
    expect(saveBtn).toHaveFocus();
    await user.click(saveBtn);

    expect(ctx.saveSpy).not.toHaveBeenCalled();
    // (a) Focus moves back to the already-editing Folder name input!
    expect(screen.getByLabelText(/^Folder name/)).toHaveFocus();
    // (b) Visible danger Callout beside Save button appears!
    expect(screen.getByText("Fix folder names before saving")).toBeInTheDocument();
    expect(
      screen.getByText("1 folder name needs attention. The first one is selected above."),
    ).toBeInTheDocument();

    // L1: When another row starts editing, the previous invalid row renders in non-editing view
    // with its Rename button linked to its inline error via aria-describedby.
    await user.clear(input);
    await user.type(input, "stage one");
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    const nonEditingRename = screen.getByRole("button", { name: "Rename stage one" });
    const describedId = nonEditingRename.getAttribute("aria-describedby");
    expect(describedId).toBeTruthy();
    expect(document.getElementById(describedId!)?.textContent).toMatch(
      /Another folder at this level already uses this name/i,
    );

    // Fixing both new rows clears the Save-footer validation banner automatically!
    await user.type(screen.getByLabelText(/^Folder name/), "Stage Three");
    await user.click(nonEditingRename);
    const reopenedInput = screen.getByLabelText(/^Folder name/);
    await user.clear(reopenedInput);
    await user.type(reopenedInput, "Stage Two");
    expect(screen.queryByText("Fix folder names before saving")).not.toBeInTheDocument();
  });

  it("validates 'Add several at once' with aria-describedby + live Callout (M2), and handles 60-folder capacity message and return focus (L3)", async () => {
    const ctx = setupDefaultHandlers();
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

    // M2: Textarea is aria-invalid and aria-describedby references both Field error and the polite live Callout.
    expect(textarea).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByText("Fix 2 lines listed below.")).toBeInTheDocument();
    const describedIds = (textarea.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    expect(describedIds.length).toBeGreaterThanOrEqual(3);
    const describedText = describedIds
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(describedText).toContain("Line 2:");
    expect(describedText).toContain("Line 3:");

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
    expect(screen.getAllByText("6 of 60 folders").length).toBeGreaterThanOrEqual(1);

    // L3: When reaching maxFolders (60), disables Add buttons, shows visible explanation, and returns focus to Rename.
    const fiftyNineFolders = Array.from({ length: 59 }, (_, idx) => ({
      name: `Folder ${idx + 1}`,
      children: [],
    }));
    ctx.setTemplate(
      defaultGetView({
        version: 10,
        folders: fiftyNineFolders,
        folderCount: 59,
      }),
    );
    cleanup();
    renderOrderFoldersPage();
    await screen.findByRole("list", { name: "Default folders" });

    await user.click(screen.getByRole("button", { name: "Add several at once" }));
    const capDialog = await screen.findByRole("dialog", { name: "Add several at once" });
    fireEvent.change(within(capDialog).getByLabelText(/^Folder paths/), {
      target: { value: "Folder 60" },
    });
    await user.click(within(capDialog).getByRole("button", { name: "Add folders" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Add several at once" }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByText("You have 60 folders, the most allowed. Remove one to add another."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add folder" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add several at once" })).toBeDisabled();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Rename Folder 1" })).toHaveFocus();
    });
  });

  it("renders masked Configured location blocks (SharePoint, OneDrive, null fallback) and requires informed re-approval without implicit save (S1)", async () => {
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
            destinationSummary: {
              lines: [
                { label: "Site", value: "contoso.sharepoint.com/sites/retargeted-vault" },
                { label: "Library", value: "New Vault Documents" },
                { label: "Root folder", value: "Orders/Retargeted" },
              ],
            },
          },
          {
            publicId: CONN_UNAPPROVED_DISABLED_ID,
            name: "Unconfigured OneDrive",
            kind: "onedrive",
            enabled: false,
            selectable: false,
            usedFor: [],
            needsReapproval: false,
            destinationVersion: 1,
            destinationSummary: null,
          },
        ],
      }),
    );

    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    // Configured location heading, caveat hint, masked values, and null fallback are rendered (S1).
    expect(screen.getAllByText("Configured location").length).toBeGreaterThanOrEqual(4);
    expect(screen.getAllByText("As entered on Storage connections.").length).toBeGreaterThanOrEqual(4);
    const vaultSite = screen.getByText("contoso.sharepoint.com/sites/retargeted-vault");
    expect(vaultSite.closest("dl")).toHaveClass("ph-no-capture");
    expect(vaultSite.closest("dl")).toHaveAttribute("data-clarity-mask", "true");
    expect(screen.getByText("New Vault Documents")).toBeInTheDocument();
    expect(screen.getByText("Orders/Retargeted")).toBeInTheDocument();
    expect(screen.getByText("ops@example.test")).toBeInTheDocument();
    expect(screen.getByText(/Location details are not available\./)).toBeInTheDocument();

    // No connection names or paths appear in any link href.
    for (const anchor of screen.getAllByRole("link")) {
      expect(anchor.getAttribute("href")).toBe("/admin/storage");
    }

    // Exact needsReapproval warning text and unticked initial state.
    expect(
      screen.getByText(
        "This connection now points to the location shown below. Check it, then tick it to approve creating folders there.",
      ),
    ).toBeInTheDocument();
    const reapproveCheckbox = screen.getByRole("checkbox", {
      name: /Create default folders for every order on Retargeted SharePoint Vault/,
    });
    expect(reapproveCheckbox).not.toBeChecked();

    // Unrelated folder save does NOT implicitly re-approve CONN_REAPPROVE_ID.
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

    // Explicitly ticking Retargeted SharePoint Vault after inspecting location sends destinationVersion 9.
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

  it("reloads connections, preserves unsaved folder edits, and unticks changed connection on ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED", async () => {
    const ctx = setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.type(screen.getByLabelText(/^Folder name/), "Keep My Edit");
    await user.click(screen.getByRole("button", { name: /Done editing/ }));

    const extraCheckbox = screen.getByRole("checkbox", {
      name: /Create default folders for every order on Zeus Archive Library/,
    });
    await user.click(extraCheckbox);
    expect(extraCheckbox).toBeChecked();

    // Concurrent retargeting on server (destinationVersion 7 -> 8, new Root folder).
    ctx.setTemplate(
      defaultGetView({
        connections: defaultGetView().connections.map((conn) =>
          conn.publicId === CONN_EXTRA_ID
            ? {
                ...conn,
                destinationVersion: 8,
                destinationSummary: {
                  lines: [
                    { label: "Site", value: "contoso.sharepoint.com/sites/archive" },
                    { label: "Library", value: "Archive Packets" },
                    { label: "Root folder", value: "Orders/2027-Retargeted" },
                  ],
                },
              }
            : conn,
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

    const destMessages = await screen.findAllByText(
      "This connection changed while you were editing. Check it and tick it again to approve it.",
    );
    expect(destMessages).toHaveLength(1);
    expect(screen.getByText("Orders/2027-Retargeted")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename Keep My Edit" })).toBeInTheDocument();
    expect(extraCheckbox).not.toBeChecked();

    // Re-ticking picks up refreshed destinationVersion 8 and succeeds.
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

  it("fails closed when refetch fails on ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED: blocks Save, keeps Try again independent, and restores unchanged extras on retry (S3)", async () => {
    const ctx = setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    // Unsaved folder edit + tick BOTH Phase Review Drive (v4, unchanged on server) and Zeus Archive Library (v7 -> v11 on server).
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.type(screen.getByLabelText(/^Folder name/), "Unsaved Draft Folder");
    await user.click(screen.getByRole("button", { name: /Done editing/ }));

    const phaseCheckbox = screen.getByRole("checkbox", {
      name: /Create default folders for every order on Phase Review Drive/,
    });
    const extraCheckbox = screen.getByRole("checkbox", {
      name: /Create default folders for every order on Zeus Archive Library/,
    });
    await user.click(phaseCheckbox);
    await user.click(extraCheckbox);
    expect(phaseCheckbox).toBeChecked();
    expect(extraCheckbox).toBeChecked();

    // Save rejects with ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED (no IDs, matching production server) AND get refetch fails!
    handlers["storage.orderFolderTemplate.get"] = () => {
      throw new Error("Network unavailable");
    };
    handlers["storage.orderFolderTemplate.save"] = () => {
      throw makeSafeError(
        "An order folder destination changed.",
        "ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED",
        undefined,
        "CONFLICT",
      );
    };

    await user.click(screen.getByRole("button", { name: "Save changes" }));

    // Editor and unsaved folder draft remain visible (not replaced by full-page ErrorState)!
    const tryAgainButton = await screen.findByRole("button", { name: "Try again" });
    expect(tryAgainButton).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Rename Unsaved Draft Folder" }),
    ).toBeInTheDocument();

    // Save changes stays focusable with aria-disabled="true" and visible reason "Reload the connections before saving."
    const saveButton = screen.getByRole("button", { name: "Save changes" });
    expect(saveButton).toHaveAttribute("aria-disabled", "true");
    const reasonEl = document.getElementById("order-folders-save-blocked-reason");
    expect(reasonEl).toHaveTextContent("Reload the connections before saving.");
    expect(saveButton).toHaveAttribute("aria-describedby", "order-folders-save-blocked-reason");

    // Affected connections are unticked AND disabled until a fresh snapshot succeeds!
    expect(phaseCheckbox).not.toBeChecked();
    expect(phaseCheckbox).toBeDisabled();
    expect(extraCheckbox).not.toBeChecked();
    expect(extraCheckbox).toBeDisabled();

    // Intervening folder edit does NOT displace the independent "Try again" callout,
    // and clicking Save changes does NOT call the save mutation!
    handlers["storage.orderFolderTemplate.save"] = (input) => ctx.saveSpy(input);
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.type(screen.getByLabelText(/^Folder name/), "Second Edit");
    await user.click(screen.getByRole("button", { name: /Done editing/ }));
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();

    await user.click(saveButton);
    expect(ctx.saveSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Try again" })).toHaveFocus();

    // Now restore `get`: Phase Review Drive stays at destinationVersion 4 (unchanged),
    // while Zeus Archive Library changed to destinationVersion 11.
    ctx.setTemplate(
      defaultGetView({
        connections: defaultGetView().connections.map((conn) =>
          conn.publicId === CONN_EXTRA_ID
            ? {
                ...conn,
                destinationVersion: 11,
                destinationSummary: {
                  lines: [
                    { label: "Site", value: "contoso.sharepoint.com/sites/archive-v11" },
                    { label: "Library", value: "Archive Packets" },
                    { label: "Root folder", value: "Orders/Recovered" },
                  ],
                },
              }
            : conn,
        ),
      }),
    );
    handlers["storage.orderFolderTemplate.get"] = () => ctx.getTemplate();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => {
      expect(screen.getByText("Orders/Recovered")).toBeInTheDocument();
      expect(phaseCheckbox).toBeEnabled();
      expect(extraCheckbox).toBeEnabled();
    });

    // Unchanged Phase Review Drive (destinationVersion 4) is automatically restored as ticked,
    // while retargeted Zeus Archive Library (destinationVersion 11) remains unticked for review!
    expect(phaseCheckbox).toBeChecked();
    expect(extraCheckbox).not.toBeChecked();
    expect(saveButton).not.toHaveAttribute("aria-disabled");

    // Saving immediately succeeds and keeps Phase Review Drive (v4) + both unsaved folder edits without revoking it!
    await user.click(saveButton);
    await waitFor(() => expect(ctx.saveSpy).toHaveBeenCalledTimes(1));
    expect(ctx.saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        extraConnectionPublicIds: [CONN_PHASE_ID],
        expectedExtraDestinationVersions: [
          { connectionPublicId: CONN_PHASE_ID, destinationVersion: 4 },
        ],
      }),
    );
  });

  it("does not restore discarded unsaved extra ticks when Discard changes is confirmed during failed refresh", async () => {
    const ctx = setupDefaultHandlers();
    // Saved server baseline has Phase Review Drive approved, Zeus Archive Library NOT selected.
    ctx.setTemplate(
      defaultGetView({
        extraConnectionPublicIds: [CONN_PHASE_ID],
      }),
    );
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    const phaseCheckbox = screen.getByRole("checkbox", {
      name: /Create default folders for every order on Phase Review Drive/,
    });
    const extraCheckbox = screen.getByRole("checkbox", {
      name: /Create default folders for every order on Zeus Archive Library/,
    });
    expect(phaseCheckbox).toBeChecked();
    expect(extraCheckbox).not.toBeChecked();

    // Admin adds an unsaved folder AND ticks Zeus Archive Library (unsaved extra selection).
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.type(screen.getByLabelText(/^Folder name/), "Discard Me");
    await user.click(screen.getByRole("button", { name: /Done editing/ }));
    await user.click(extraCheckbox);
    expect(extraCheckbox).toBeChecked();

    // Save rejects with ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED and get refetch fails.
    handlers["storage.orderFolderTemplate.get"] = () => {
      throw new Error("Network unavailable");
    };
    handlers["storage.orderFolderTemplate.save"] = () => {
      throw makeSafeError(
        "An order folder destination changed.",
        "ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED",
        undefined,
        "CONFLICT",
      );
    };

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();

    // Admin confirms Discard changes while failed-refresh block is active.
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    const discardDialog = await screen.findByRole("alertdialog", {
      name: "Discard unsaved changes?",
    });
    await user.click(within(discardDialog).getByRole("button", { name: "Discard changes" }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Rename Discard Me" })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    // Restore get: Zeus Archive Library still has unchanged destinationVersion 7,
    // while saved baseline still has only Phase Review Drive.
    handlers["storage.orderFolderTemplate.get"] = () => ctx.getTemplate();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => {
      expect(phaseCheckbox).toBeEnabled();
      expect(extraCheckbox).toBeEnabled();
    });

    // Only the saved baseline (Phase Review Drive) survives; discarded unsaved Zeus Archive Library stays unticked!
    expect(phaseCheckbox).toBeChecked();
    expect(extraCheckbox).not.toBeChecked();
    expect(screen.queryByRole("button", { name: "Rename Discard Me" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("button", { name: "Discard changes" })).toBeDisabled();
  });

  it("shows 'No changes to save.' on changed:false and renders masked conflict / server validation errors once (S2)", async () => {
    setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    handlers["storage.orderFolderTemplate.save"] = () => ({
      version: 3,
      changed: false,
    });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect((await screen.findAllByText("No changes to save.")).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Default order folders saved.")).not.toBeInTheDocument();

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
    expect(invalidMessages[0]!.closest(".ph-no-capture")).toHaveAttribute(
      "data-clarity-mask",
      "true",
    );
  });

  it("guards unsaved changes: disables Existing orders, prompts before leaving, and returns focus to Add folder after Discard (L5)", async () => {
    setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.type(screen.getByLabelText(/^Folder name/), "Draft Folder");
    await user.click(screen.getByRole("button", { name: /Done editing/ }));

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

    // Discard restores baseline, re-enables Existing orders, and returns focus to Add folder (L5).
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
      expect(screen.getByRole("button", { name: "Add folder" })).toHaveFocus();
    });
  });

  it("handles Existing orders bulk start, step-up-free Cancel with runPublicId, TEMPLATE_CHANGED, and BULK_STALLED states", async () => {
    const ctx = setupDefaultHandlers();
    const user = userEvent.setup();
    renderOrderFoldersPage();

    await screen.findByRole("list", { name: "Default folders" });

    expect(await screen.findByRole("radio", { name: /Open orders \(12\)/ })).toBeChecked();
    const allRadio = screen.getByRole("radio", { name: /All orders \(29\)/ });
    await user.click(allRadio);
    expect(allRadio).toBeChecked();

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

  it("shows the {order_name} fallback hint when orderNameAnchorFallback is true", async () => {
    setupDefaultHandlers();
    handlers["storage.orderFolderTemplate.workflowFolders"] = () => [
      {
        workflowPublicId: "01JEC13WF00000000000000099",
        name: "Legacy Order Name Workflow",
        format: 3,
        storageFolderBase: "Orders/{order_name}",
        hasOrderRef: true,
        hasOrderToken: true,
        orderNameAnchorFallback: true,
        phases: [
          { key: "intake", label: "Intake", documents: "Orders/{order_name}/Intake", audio: "" },
        ],
      },
    ];
    renderOrderFoldersPage();
    expect(
      (await screen.findAllByText(/This folder template uses the order name, so Microsoft 365 file sync uses/i)).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      screen.getAllByText("customers/<customer ID>/orders/<order reference>").length,
    ).toBeGreaterThanOrEqual(1);
  });
});
