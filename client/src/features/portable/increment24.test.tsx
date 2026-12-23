// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as trpcModule from "@/lib/trpc";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import { PORTABLE_SCOPE_EXPLANATION } from "./api";
import { ConfigurationTransferTab } from "./components/ConfigurationTransferTab";
import NewExport from "./pages/NewExport";
import Transfers from "./pages/Transfers";

const { handlers, calls } = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => unknown>(),
  calls: [] as { path: string; input: unknown }[],
}));

function proxy(path: string[]): unknown {
  const key = path.join(".");
  const run = async (input: unknown) => {
    calls.push({ path: key, input });
    const handler = handlers.get(key);
    if (!handler) throw new Error(`Unstubbed procedure: ${key}`);
    return handler(input);
  };
  const api = {
    queryOptions: (input: unknown, options?: object) => ({
      queryKey: [key, input],
      queryFn: () => run(input),
      ...options,
    }),
    mutationOptions: () => ({ mutationFn: run }),
    query: run,
    mutate: run,
    queryKey: () => [key],
  };
  return new Proxy(api, {
    get: (target, property: string) =>
      property in target ? target[property as keyof typeof target] : proxy([...path, property]),
  });
}

vi.mock("@/lib/trpc", async (original) => ({
  ...(await original<typeof trpcModule>()),
  useTRPC: () => proxy([]),
  useTRPCClient: () => proxy([]),
}));

const C1 = "01JAFJ8VEGZ9GPVRR2S9KTYZ01";
const C2 = "01JAFJ8VEGZ9GPVRR2S9KTYZ02";
const O1 = "01JAFJ8VEGZ9GPVRR2S9KTYZ11";
const O2 = "01JAFJ8VEGZ9GPVRR2S9KTYZ12";
const CUST_TOKEN = "hmac-customer-selection-token-v1";
const ORDER_TOKEN = "hmac-order-selection-token-v1";

const assuranceState = async () => ({
  mfaEnrolled: true,
  recoveryCodesAcknowledged: true,
  totpEnrolled: true,
  passkeyCount: 0,
  recoveryCodesRemaining: 5,
});

function makeTrpcError(domainCode: string, safeMessage: string, details?: Record<string, unknown>) {
  return {
    data: {
      safe: {
        domainCode,
        safeMessage,
        ...(details ? { details } : {}),
      },
    },
  };
}

beforeEach(() => {
  handlers.clear();
  calls.length = 0;

  handlers.set("portable.admin.listExports", () => ({ items: [], nextCursor: null }));
  handlers.set("portable.admin.listImports", () => ({ items: [], nextCursor: null }));
  handlers.set("portable.admin.selection.customers", (input) => {
    const req = input as { filter?: { query?: string; status?: string }; cursor?: string };
    if (req.cursor === "page-2") {
      return {
        items: [
          {
            customerId: C2,
            customerRef: "CUST-002",
            name: "Beta Logistics",
            email: "beta@example.test",
            status: "inactive",
            createdAt: "2026-02-01T12:00:00.000Z",
          },
        ],
        nextCursor: null,
      };
    }
    if (req.filter?.query === "beta") {
      return {
        items: [
          {
            customerId: C2,
            customerRef: "CUST-002",
            name: "Beta Logistics",
            email: "beta@example.test",
            status: "inactive",
            createdAt: "2026-02-01T12:00:00.000Z",
          },
        ],
        nextCursor: null,
      };
    }
    return {
      items: [
        {
          customerId: C1,
          customerRef: "CUST-001",
          name: "Acme Packet Co",
          email: "acme@example.test",
          status: "active",
          createdAt: "2026-01-15T12:00:00.000Z",
        },
      ],
      nextCursor: "page-2",
    };
  });

  handlers.set("portable.admin.selection.orders", () => ({
    items: [
      {
        orderId: O1,
        reference: "RP-2026-0001",
        projectName: "Spring Rollout",
        customerId: C1,
        customerName: "Acme Packet Co",
        statusKey: "in_progress",
        statusLabel: "In progress",
        createdAt: "2026-03-01T12:00:00.000Z",
        inGroup: true,
      },
      {
        orderId: O2,
        reference: "RP-2026-0002",
        projectName: "Summer Batch",
        customerId: C2,
        customerName: "Beta Logistics",
        statusKey: "completed",
        statusLabel: "Completed",
        createdAt: "2026-03-10T12:00:00.000Z",
        inGroup: false,
      },
    ],
    nextCursor: null,
  }));

  handlers.set("portable.admin.selection.preview", (input) => {
    const req = input as { selection: { countOnly?: { customers?: unknown; orders?: unknown } } };
    if (req.selection.countOnly) {
      return {
        totals: null,
        matches: {
          customers: req.selection.countOnly.customers ? { count: 12, capped: false, token: CUST_TOKEN } : null,
          orders: req.selection.countOnly.orders ? { count: 4, capped: false, token: ORDER_TOKEN } : null,
        },
        exceeded: [],
      };
    }
    return {
      totals: {
        customers: 2,
        orders: 3,
        groupAddedOrders: 1,
        fileVersions: 5,
        fileBytes: 2_097_152,
      },
      matches: { customers: { count: 12, capped: false, token: CUST_TOKEN }, orders: null },
      exceeded: [],
    };
  });

  handlers.set("portable.admin.startExport", () => ({ exportId: "exp-1" }));

  handlers.set("orders.admin.workflows.list", () => [
    {
      publicId: "wf-1",
      workflowKey: "standard",
      name: "Standard Flow",
      isDefault: true,
      versionNumber: 2,
      definition: null,
      draftPublicId: null,
    },
  ]);
  handlers.set("orders.admin.workflows.drafts.list", () => []);
  handlers.set("orders.admin.workflows.transfer.status", () => ({
    enabled: true,
    canExport: true,
    canImport: true,
    maxBytes: 2_097_152,
    maxWorkflows: 50,
  }));
  handlers.set("orders.admin.workflows.transfer.export", () => ({
    fileName: "readypackets-workflows-20261222.json",
    packageText: "{}",
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Increment 24: portable transfer tabs", () => {
  it("opens Workflows tab via ?tab=workflows, handles step-up and MAINTENANCE refusal on export", async () => {
    let requireStepUp = true;
    handlers.set("orders.admin.workflows.transfer.export", () => {
      if (requireStepUp) {
        requireStepUp = false;
        throw makeTrpcError("STEP_UP_REQUIRED", "Verify your identity first.");
      }
      throw makeTrpcError("MAINTENANCE", "Workflow export is paused for maintenance.");
    });

    const stepUp = vi.fn().mockResolvedValue(undefined);
    const { container } = renderUi(<Transfers />, {
      path: "/admin/portable?tab=workflows",
      api: fakeAuthApi({ assuranceState, stepUp }),
    });
    expect(screen.getByRole("tab", { name: "Business records" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Workflows" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("Standard Flow")).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await userEvent.click(screen.getByRole("button", { name: "Export all" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirm it's you" });
    fireEvent.change(within(dialog).getByLabelText(/Password/), { target: { value: "fixture-pass" } });
    fireEvent.change(within(dialog).getByLabelText(/6-digit code/), { target: { value: "123456" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Verify" }));

    await waitFor(() => expect(stepUp).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Workflow export is paused for maintenance.")).toBeInTheDocument();
  });
});

describe("Increment 24: record pickers and confirm step", () => {
  it("supports mixed customer + order selection, paging, live region, and server totals before passphrase", async () => {
    const { container } = renderUi(<NewExport />, {
      path: "/admin/portable/export/new",
      api: fakeAuthApi({ assuranceState }),
    });

    const c1Box = await screen.findByRole("checkbox", { name: "Select customer Acme Packet Co" });
    expect(screen.getByText(PORTABLE_SCOPE_EXPLANATION.customer)).toBeInTheDocument();
    expect(screen.getByText(PORTABLE_SCOPE_EXPLANATION.order)).toBeInTheDocument();
    await expectNoAxeViolations(container);

    // Native checkbox selection on page 1
    expect(c1Box).toHaveAttribute("type", "checkbox");
    await userEvent.click(c1Box);
    expect(screen.getByText(/Acme Packet Co selected/)).toHaveAttribute("aria-live", "polite");

    // Cursor paging to page 2
    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByRole("checkbox", { name: "Select customer Beta Logistics" })).toBeInTheDocument();

    // Switch to Orders picker tab and select an order (mixed selection)
    await userEvent.click(screen.getByRole("tab", { name: "Orders" }));
    const o1Box = await screen.findByRole("checkbox", { name: "Select order RP-2026-0001" });
    expect(screen.getByText("Order group")).toBeInTheDocument();
    await userEvent.click(o1Box);

    // Proceed to Confirm step -> calls selection.preview with mixed IDs
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("2.0 MiB")).toBeInTheDocument();
    expect(screen.getByText("Orders added via order groups")).toBeInTheDocument();
    expect(screen.getByLabelText(/^Transfer passphrase/)).toBeInTheDocument();

    const previewCall = calls
      .filter((c) => c.path === "portable.admin.selection.preview")
      .find((c) => !("countOnly" in (c.input as { selection: Record<string, unknown> }).selection));
    expect(previewCall?.input).toEqual({
      selection: {
        kind: "records",
        customers: { ids: [C1] },
        orders: { ids: [O1] },
      },
    });
    await expectNoAxeViolations(container);
  });

  it("sends { filter, expectedCount, token } unchanged for Select all N matching and NEVER builds an ID list", async () => {
    renderUi(<NewExport />, {
      path: "/admin/portable/export/new",
      api: fakeAuthApi({ assuranceState }),
    });

    await screen.findByRole("checkbox", { name: "Select customer Acme Packet Co" });
    const selectAllBtn = await screen.findByRole("button", { name: "Select all 12 matching customers" });
    await userEvent.click(selectAllBtn);
    expect(screen.getByText("All 12 matching customers selected")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("2.0 MiB");

    const pass = screen.getByLabelText(/^Transfer passphrase/);
    const confirm = screen.getByLabelText(/^Confirm transfer passphrase/);
    await userEvent.type(pass, "a-very-strong-passphrase-12345");
    await userEvent.type(confirm, "a-very-strong-passphrase-12345");
    await userEvent.click(screen.getByRole("button", { name: "Encrypt and queue export" }));

    await waitFor(() => {
      const exportCall = calls.find((c) => c.path === "portable.admin.startExport");
      expect(exportCall?.input).toEqual({
        selection: {
          kind: "records",
          customers: { filter: {}, expectedCount: 12, token: CUST_TOKEN },
        },
        passphrase: "a-very-strong-passphrase-12345",
      });
    });
  });

  it("hides Select all matching when server reports capped: true (> 500)", async () => {
    handlers.set("portable.admin.selection.preview", () => ({
      totals: null,
      matches: { customers: { count: 500, capped: true }, orders: null },
      exceeded: [],
    }));

    renderUi(<NewExport />, { path: "/admin/portable/export/new" });
    expect(await screen.findByText(/More than 500 customers match this filter/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Select all .* matching customers/ })).toBeNull();
  });

  it("blocks passphrase entry when selection preview reports exceeded limits", async () => {
    handlers.set("portable.admin.selection.preview", (input) => {
      const req = input as { selection: { countOnly?: unknown } };
      if (req.selection.countOnly) {
        return {
          totals: null,
          matches: { customers: { count: 12, capped: false, token: CUST_TOKEN }, orders: null },
          exceeded: [],
        };
      }
      return {
        totals: { customers: 600, orders: 1200, groupAddedOrders: 0, fileVersions: 100, fileBytes: 1024 },
        matches: { customers: null, orders: null },
        exceeded: [{ limit: "roots_customers", max: 500 }],
      };
    });

    const { container } = renderUi(<NewExport />, { path: "/admin/portable/export/new" });
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select customer Acme Packet Co" }));
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByText("Selection exceeds export limits")).toBeInTheDocument();
    expect(screen.getByText(/Too many selected customers \(maximum 500\)/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Transfer passphrase/)).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("handles PORTABLE_SELECTION_CHANGED, PORTABLE_SELECTION_TOO_LARGE, and PORTABLE_SELECTION_TOO_BROAD refusals", async () => {
    handlers.set("portable.admin.startExport", () => {
      throw makeTrpcError("PORTABLE_SELECTION_CHANGED", "Matching records changed since preview.");
    });

    renderUi(<NewExport />, {
      path: "/admin/portable/export/new",
      api: fakeAuthApi({ assuranceState }),
    });
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select customer Acme Packet Co" }));
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("2.0 MiB");

    await userEvent.type(screen.getByLabelText(/^Transfer passphrase/), "a-very-strong-passphrase-12345");
    await userEvent.type(screen.getByLabelText(/^Confirm transfer passphrase/), "a-very-strong-passphrase-12345");
    await userEvent.click(screen.getByRole("button", { name: "Encrypt and queue export" }));

    expect(await screen.findByText("Matching records changed since preview.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh preview" })).toBeInTheDocument();

    // PORTABLE_SELECTION_TOO_LARGE
    handlers.set("portable.admin.startExport", () => {
      throw makeTrpcError("PORTABLE_SELECTION_TOO_LARGE", "Too large.", { limit: "roots_orders", max: 500 });
    });
    await userEvent.type(screen.getByLabelText(/^Transfer passphrase/), "a-very-strong-passphrase-12345");
    await userEvent.type(screen.getByLabelText(/^Confirm transfer passphrase/), "a-very-strong-passphrase-12345");
    await userEvent.click(screen.getByRole("button", { name: "Encrypt and queue export" }));
    expect(await screen.findByText(/Too many selected orders \(maximum 500\)/i)).toBeInTheDocument();

    // PORTABLE_SELECTION_TOO_BROAD
    handlers.set("portable.admin.startExport", () => {
      throw makeTrpcError("PORTABLE_SELECTION_TOO_BROAD", "Narrow the search and try again.");
    });
    await userEvent.type(screen.getByLabelText(/^Transfer passphrase/), "a-very-strong-passphrase-12345");
    await userEvent.type(screen.getByLabelText(/^Confirm transfer passphrase/), "a-very-strong-passphrase-12345");
    await userEvent.click(screen.getByRole("button", { name: "Encrypt and queue export" }));
    expect(await screen.findByText("Narrow the search and try again.")).toBeInTheDocument();
  });

  it("keeps manual public ID entry as a secondary path", async () => {
    renderUi(<NewExport />, { path: "/admin/portable/export/new" });
    await userEvent.click(screen.getByRole("button", { name: "Enter public IDs instead" }));
    const box = screen.getByLabelText(/Customer public IDs/);
    await userEvent.type(box, C1);
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByRole("heading", { name: "Review and encrypt" })).toBeInTheDocument();
    expect(screen.getByText("Selected customers (public IDs)")).toBeInTheDocument();
  });
});

describe("ConfigurationTransferTab (Increment 24 Part C, r3.1)", () => {
  it("renders notCarried, unticks Connections by default, previews with step-up + consequences + emailCodeAccounts, and applies confirmed access-critical changes", async () => {
    handlers.set("platform.admin.config.categories", () => ({
      categories: [
        { key: "general", label: "General", defaultSelected: true, settingCount: 5 },
        { key: "identity", label: "Identity and sign-in", defaultSelected: true, settingCount: 4 },
        { key: "connections", label: "Connections", defaultSelected: false, settingCount: 3 },
      ],
      reenter: [{ key: "mail.smtp.password", label: "SMTP password" }],
      notCarried: [
        "Secrets and API credentials",
        "Active user accounts and sessions",
      ],
    }));

    handlers.set("platform.admin.config.importPreview", () => ({
      digest: "a".repeat(64),
      formatVersion: 2,
      exportedAt: "2026-12-22T10:00:00.000Z",
      sourceRelease: "2026.12.22",
      categories: [
        { key: "identity", label: "Identity and sign-in", defaultSelected: true, changes: 1 },
        { key: "connections", label: "Connections", defaultSelected: false, changes: 1 },
      ],
      changes: [
        {
          key: "identity.mfa.email_code_enabled",
          label: "Email verification codes",
          category: "identity",
          change: "modify",
          from: "true",
          to: "false",
          truncated: false,
          accessCritical: true,
          consequence: "Accounts using email codes will need another MFA method to sign in.",
        },
        {
          key: "mail.smtp.host",
          label: "SMTP host",
          category: "connections",
          change: "modify",
          from: "smtp.old.test",
          to: "smtp.new.test",
          truncated: false,
          accessCritical: false,
          consequence: "Outgoing mail will switch to the new SMTP host after re-entering the password.",
        },
      ],
      rejected: [
        { key: "feature.integrations.smtp", reason: "INCOMPLETE_CONNECTION" },
      ],
      skipped: [
        { key: "legacy.unknown.key", label: null, reason: "UNKNOWN_SETTING" },
        {
          key: "payments.stripe.mode",
          label: "Stripe mode",
          reason: "OWNER_CAPABILITY_REQUIRED",
          capability: "payments.manage",
        },
      ],
      accessCritical: { emailCodeAccounts: 7 },
      reenter: [{ key: "mail.smtp.password", label: "SMTP password" }],
      counts: { add: 0, modify: 2, unchanged: 0, rejected: 1 },
    }));

    handlers.set("platform.admin.config.importApply", () => ({
      applied: 1,
      categories: ["identity"],
    }));

    const { container } = renderUi(<ConfigurationTransferTab />, {
      path: "/admin/portable?tab=configuration",
      api: fakeAuthApi({ assuranceState }),
    });

    expect(await screen.findByText("What this file does not carry")).toBeInTheDocument();
    expect(screen.getByText("Secrets and API credentials")).toBeInTheDocument();

    const connectionsCheckbox = screen.getByRole("checkbox", { name: /Connections/i });
    expect(connectionsCheckbox).not.toBeChecked();

    // Upload a mock JSON file and enter passphrase for importPreview.
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const mockFile = new File(['{"version":2}'], "config-v2.json", { type: "application/json" });
    Object.defineProperty(mockFile, "text", { value: async () => '{"version":2}' });
    fireEvent.change(fileInput, { target: { files: [mockFile] } });

    await userEvent.type(screen.getByLabelText(/^Import passphrase/i), "a-very-strong-passphrase-12345");
    await userEvent.click(screen.getByRole("button", { name: "Preview changes" }));

    expect((await screen.findAllByText(/Accounts using email codes will need another MFA method to sign in\./)).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/7 accounts currently sign in with e-mail verification codes\./)).toBeInTheDocument();
    expect(screen.getByText(/Incomplete connection configuration/)).toBeInTheDocument();
    expect(screen.getByText(/legacy\.unknown\.key/)).toBeInTheDocument();
    expect(screen.getByText(/Requires additional owner permission \(payments\.manage\)/)).toBeInTheDocument();

    const applyButton = screen.getByRole("button", { name: "Apply selected categories" });
    expect(applyButton).toBeDisabled();

    await userEvent.click(screen.getByRole("checkbox", { name: /Confirm change to Email verification codes/i }));
    expect(applyButton).toBeEnabled();

    await expectNoAxeViolations(container);

    await userEvent.click(applyButton);

    await waitFor(() => {
      const applyCall = calls.find((c) => c.path === "platform.admin.config.importApply");
      expect(applyCall?.input).toEqual({
        document: '{"version":2}',
        passphrase: "a-very-strong-passphrase-12345",
        expectedPreviewDigest: "a".repeat(64),
        categories: ["identity"],
        confirmAccessCritical: ["identity.mfa.email_code_enabled"],
      });
    });
  });
});
