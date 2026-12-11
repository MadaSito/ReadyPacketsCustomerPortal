import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route, Switch } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { Router } from "wouter";
import type { AppRouter } from "@server/trpc/root";
import { TRPCProvider } from "@/lib/trpc";
import { OrderDetailView } from "@/features/orders/pages/OrderDetailView";
import { createTestQueryClient, expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import { OrderFileSyncTab } from "./OrderFileSyncTab";
import { OrderFoldersPanel, type OrderFolderSetView } from "./OrderFoldersSection";
import {
  FOLDER_LINK_ACCESS_NOTE,
  FOLDER_LINK_BUSY_LABEL,
  FOLDER_LINK_READY_ANNOUNCEMENT,
  OrderSharePointHeaderAction,
  SEE_ALL_FOLDERS_LABEL,
  SEE_SYNC_TAB_LABEL,
  SharePointFolderLinkControl,
  folderLinkReasonText,
  isSafeHttpsFolderUrl,
  sortFolderLinkTargets,
  type FolderLinkReason,
  type FolderLinkTarget,
} from "./OrderSharePointFolderLink";

const ORDER_ID = "01JD0000000000000000000101";
const OTHER_ORDER_ID = "01JD0000000000000000000102";
const CONN_PRIMARY = "01JD0000000000000000000201";
const CONN_ONEDRIVE = "01JD0000000000000000000202";
const CONN_FOLDERS_ONLY = "01JD0000000000000000000203";
const VALID_SP_URL = "https://contoso.sharepoint.com/sites/Orders/Shared%20Documents/customers/RPCUS-ZEUGREE-A1B2C3D4/orders/RP-C3D4-ZEUGRE-ICEQUE-001";
const VALID_OD_URL = "https://contoso-my.sharepoint.com/personal/zeus_greene_contoso_com/Documents/orders/RP-C3D4-ZEUGRE-ICEQUE-001";

function makeTarget(overrides: Partial<FolderLinkTarget> = {}): FolderLinkTarget {
  return {
    targetId: `${CONN_PRIMARY}:order_files`,
    connectionName: "Contoso Orders",
    kind: "sharepoint",
    route: "order_files",
    primary: true,
    available: true,
    reasonCode: null,
    ...overrides,
  };
}

function makeFolderRow(overrides: Partial<OrderFolderSetView> = {}): OrderFolderSetView {
  return {
    connectionPublicId: CONN_PRIMARY,
    name: "Contoso Orders",
    kind: "sharepoint",
    route: "order_files",
    state: "created",
    reasonCode: null,
    folderCount: 4,
    skippedInvalid: 0,
    updatedAt: "2026-12-10T12:00:00.000Z",
    paths: null,
    templateBase: "ok",
    ...overrides,
  };
}

function makeMockTrpcFetch(handlers: Record<string, (input: unknown) => unknown>) {
  const calls: Array<{ procedure: string; input: unknown }> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const parsedUrl = new URL(typeof url === "string" ? url : url.toString(), "http://localhost");
    const pathPart = parsedUrl.pathname.replace(/^\/api\/trpc\//, "");
    const procedures = pathPart.split(",");

    const inputs: Record<string, unknown> = {};
    if (init?.method === "POST" && typeof init.body === "string") {
      const parsedBody = JSON.parse(init.body) as Record<string, unknown>;
      for (const [key, val] of Object.entries(parsedBody)) {
        inputs[key] = superjson.deserialize(val as Parameters<typeof superjson.deserialize>[0]);
      }
    } else {
      const rawInput = parsedUrl.searchParams.get("input");
      if (rawInput) {
        const parsedQuery = JSON.parse(rawInput) as Record<string, unknown>;
        for (const [key, val] of Object.entries(parsedQuery)) {
          inputs[key] = superjson.deserialize(val as Parameters<typeof superjson.deserialize>[0]);
        }
      }
    }

    const body = procedures.map((proc, idx) => {
      const input = inputs[String(idx)];
      calls.push({ procedure: proc, input });
      const handler = handlers[proc];
      if (!handler) {
        return {
          error: {
            json: {
              message: `Unhandled procedure ${proc}`,
              code: -32603,
              data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
            },
          },
        };
      }
      const result = handler(input);
      return { result: { data: superjson.serialize(result) } };
    });

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  return { fetchImpl, calls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("SharePointFolderLinkControl (Increment 19)", () => {
  it("runs the two-step Find -> Open flow, moves focus to the link, announces Folder link ready, and masks for analytics", async () => {
    const user = userEvent.setup();
    let resolveLink!: (value: { url: string }) => void;
    const onRequestLink = vi.fn(
      () =>
        new Promise<{ url: string }>((resolve) => {
          resolveLink = resolve;
        }),
    );

    const { container } = renderUi(
      <SharePointFolderLinkControl
        target={makeTarget()}
        orderId={ORDER_ID}
        placement="header"
        syncTabHref={`/admin/orders/${ORDER_ID}/sync`}
        onRequestLink={onRequestLink}
      />,
    );

    const control = container.querySelector<HTMLElement>("[data-rp-sharepoint-link='header']")!;
    const findButton = screen.getByRole("button", { name: "Find SharePoint folder for Contoso Orders" });
    expect(findButton.className).toContain("min-h-11");
    // Header does not show the access note before the link is ready.
    expect(screen.queryByText(FOLDER_LINK_ACCESS_NOTE)).toBeNull();

    await user.click(findButton);
    expect(onRequestLink).toHaveBeenCalledWith(`${CONN_PRIMARY}:order_files`);

    // Busy state: disabled, aria-busy, live announcement.
    const busyButton = screen.getByRole("button", { name: FOLDER_LINK_BUSY_LABEL });
    expect(busyButton).toBeDisabled();
    expect(busyButton).toHaveAttribute("aria-busy", "true");
    const liveRegion = within(control).getByRole("status");
    expect(liveRegion).toHaveTextContent(FOLDER_LINK_BUSY_LABEL);
    expect(liveRegion).toHaveClass("ph-no-capture");
    expect(liveRegion).toHaveAttribute("data-clarity-mask", "true");

    await act(async () => {
      resolveLink({ url: VALID_SP_URL });
    });

    // Replaced in place by a real external link with focus moved to it.
    const openLink = await screen.findByRole("link", {
      name: "Open SharePoint folder for Contoso Orders (opens in a new tab)",
    });
    expect(openLink).toHaveAttribute("href", VALID_SP_URL);
    expect(openLink).toHaveAttribute("target", "_blank");
    expect(openLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(openLink).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(openLink).toHaveClass("ph-no-capture");
    expect(openLink).toHaveAttribute("data-clarity-mask", "true");
    expect(openLink.className).toContain("min-h-11");
    expect(document.activeElement).toBe(openLink);
    expect(within(control).getByRole("status")).toHaveTextContent(FOLDER_LINK_READY_ANNOUNCEMENT);
    // Header shows the access note once the link is ready.
    expect(screen.getByText(FOLDER_LINK_ACCESS_NOTE)).toBeInTheDocument();
    // Accessible name does not leak the URL.
    expect(within(control).getByRole("status").textContent).not.toContain("sharepoint.com");

    await expectNoAxeViolations();
  });

  it("uses OneDrive labels for onedrive targets", async () => {
    const user = userEvent.setup();
    const onRequestLink = vi.fn().mockResolvedValue({ url: VALID_OD_URL });

    renderUi(
      <SharePointFolderLinkControl
        target={makeTarget({
          targetId: `${CONN_ONEDRIVE}:phase_files`,
          connectionName: "Zeus Greene OneDrive",
          kind: "onedrive",
          route: "phase_files",
        })}
        orderId={ORDER_ID}
        placement="sync-tab"
        onRequestLink={onRequestLink}
      />,
    );

    const findButton = screen.getByRole("button", { name: "Find OneDrive folder for Zeus Greene OneDrive" });
    await user.click(findButton);

    const openLink = await screen.findByRole("link", {
      name: "Open OneDrive folder for Zeus Greene OneDrive (opens in a new tab)",
    });
    expect(openLink).toHaveAttribute("href", VALID_OD_URL);
  });

  it("refuses non-https, javascript:, control-char, and malformed URLs and never renders an anchor", async () => {
    expect(isSafeHttpsFolderUrl(VALID_SP_URL)).toBe(true);
    expect(isSafeHttpsFolderUrl("http://contoso.sharepoint.com/sites/Orders")).toBe(false);
    expect(isSafeHttpsFolderUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpsFolderUrl("data:text/html,hi")).toBe(false);
    expect(isSafeHttpsFolderUrl("https://contoso.sharepoint.com/\nfoo")).toBe(false);
    expect(isSafeHttpsFolderUrl("not-a-url")).toBe(false);

    const user = userEvent.setup();
    const onRequestLink = vi.fn().mockResolvedValue({ url: "javascript:alert(1)" });

    renderUi(
      <SharePointFolderLinkControl
        target={makeTarget()}
        orderId={ORDER_ID}
        placement="sync-tab"
        onRequestLink={onRequestLink}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Find SharePoint folder/ }));

    expect(screen.queryByRole("link", { name: /Open SharePoint folder/ })).toBeNull();
    const expected = folderLinkReasonText("STORAGE_FOLDER_LINK_ADDRESS_REFUSED", "sync-tab");
    const button = screen.getByRole("button", { name: /Find SharePoint folder/ });
    const describedId = button.getAttribute("aria-describedby");
    expect(describedId).toBeTruthy();
    expect(document.getElementById(describedId!)?.textContent).toBe(expected);
  });

  it("reverts the link to the button after lifetime expires and clears immediately on orderId change", async () => {
    vi.useFakeTimers();
    const onRequestLink = vi.fn().mockResolvedValue({ url: VALID_SP_URL });

    const { rerender } = renderUi(
      <SharePointFolderLinkControl
        target={makeTarget()}
        orderId={ORDER_ID}
        placement="sync-tab"
        onRequestLink={onRequestLink}
        lifetimeMs={5000}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Find SharePoint folder/ }));
      await Promise.resolve();
    });
    expect(screen.getByRole("link", { name: /Open SharePoint folder/ })).toBeInTheDocument();

    // Expire after 5 seconds (representing 5-minute default).
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.queryByRole("link", { name: /Open SharePoint folder/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Find SharePoint folder/ })).toBeInTheDocument();

    // Fetch again, then change orderId -> cleared immediately.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Find SharePoint folder/ }));
      await Promise.resolve();
    });
    expect(screen.getByRole("link", { name: /Open SharePoint folder/ })).toBeInTheDocument();

    rerender(
      <SharePointFolderLinkControl
        target={makeTarget()}
        orderId={OTHER_ORDER_ID}
        placement="sync-tab"
        onRequestLink={onRequestLink}
        lifetimeMs={5000}
      />,
    );
    expect(screen.queryByRole("link", { name: /Open SharePoint folder/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Find SharePoint folder/ })).toBeInTheDocument();
  });

  it.each<FolderLinkReason>([
    "STORAGE_FOLDER_LINK_NO_ORDER_FOLDER",
    "STORAGE_FOLDER_LINK_NOT_CREATED",
    "STORAGE_FOLDER_LINK_NO_PATH",
    "STORAGE_FOLDER_LINK_UNSUPPORTED",
  ])("renders a real disabled button tied via aria-describedby for unavailable reason %s", async (reasonCode) => {
    renderUi(
      <SharePointFolderLinkControl
        target={makeTarget({ available: false, reasonCode })}
        orderId={ORDER_ID}
        placement="header"
        syncTabHref={`/admin/orders/${ORDER_ID}/sync`}
        onRequestLink={vi.fn()}
      />,
    );

    const button = screen.getByRole("button", { name: "Find SharePoint folder for Contoso Orders" });
    expect(button).toBeDisabled();
    const describedId = button.getAttribute("aria-describedby");
    expect(describedId).toBeTruthy();
    const hint = document.getElementById(describedId!);
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toBe(folderLinkReasonText(reasonCode, "header"));
    expect(hint?.className).toContain("text-body");
    expect(screen.getByRole("link", { name: SEE_SYNC_TAB_LABEL })).toHaveAttribute(
      "href",
      `/admin/orders/${ORDER_ID}/sync`,
    );

    await expectNoAxeViolations();
  });

  it("handles NOT_FOUND with the Create folders now pointer and header link to SharePoint sync", async () => {
    const user = userEvent.setup();
    const onRequestLink = vi.fn().mockRejectedValue({
      data: { safe: { domainCode: "NOT_FOUND", reasonCode: "STORAGE_FOLDER_LINK_NOT_FOUND", safeMessage: "Not found", requestId: "r1" } },
    });

    renderUi(
      <SharePointFolderLinkControl
        target={makeTarget()}
        orderId={ORDER_ID}
        placement="header"
        syncTabHref={`/admin/orders/${ORDER_ID}/sync`}
        onRequestLink={onRequestLink}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Find SharePoint folder/ }));

    const button = screen.getByRole("button", { name: /Find SharePoint folder/ });
    expect(button).not.toBeDisabled();
    const hint = document.getElementById(button.getAttribute("aria-describedby")!);
    expect(hint?.textContent).toContain("Create folders now makes a new, empty folder; nothing is moved.");
    expect(screen.getByRole("link", { name: SEE_SYNC_TAB_LABEL })).toHaveAttribute(
      "href",
      `/admin/orders/${ORDER_ID}/sync`,
    );
  });

  it("handles BUSY throttle with countdown wait text, disables the button until elapsed, and never auto-retries", async () => {
    vi.useFakeTimers();
    const onRequestLink = vi.fn().mockRejectedValue({
      data: {
        safe: {
          domainCode: "RATE_LIMITED",
          reasonCode: "STORAGE_FOLDER_LINK_BUSY",
          safeMessage: "Busy",
          details: { retryAfterSeconds: 2 },
          requestId: "r2",
        },
      },
    });

    renderUi(
      <SharePointFolderLinkControl
        target={makeTarget()}
        orderId={ORDER_ID}
        placement="sync-tab"
        onRequestLink={onRequestLink}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Find SharePoint folder/ }));
      await Promise.resolve();
    });

    const button = screen.getByRole("button", { name: /Find SharePoint folder/ });
    expect(button).toBeDisabled();
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Microsoft 365 is busy. Try again in 2 seconds.",
    );

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(button).toBeDisabled();
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Microsoft 365 is busy. Try again in 1 second.",
    );

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(button).not.toBeDisabled();
    // Must never auto-retry when countdown finishes.
    expect(onRequestLink).toHaveBeenCalledTimes(1);
  });

  it.each<FolderLinkReason>([
    "STORAGE_FOLDER_LINK_DENIED",
    "STORAGE_FOLDER_LINK_UNAVAILABLE",
    "STORAGE_FOLDER_LINK_ADDRESS_REFUSED",
  ])("shows exact staff-visible error message for runtime refusal %s", async (reasonCode) => {
    const user = userEvent.setup();
    const onRequestLink = vi.fn().mockRejectedValue({
      data: { safe: { domainCode: "UNAVAILABLE", reasonCode, safeMessage: "Refused", requestId: "r3" } },
    });

    renderUi(
      <SharePointFolderLinkControl
        target={makeTarget()}
        orderId={ORDER_ID}
        placement="sync-tab"
        onRequestLink={onRequestLink}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Find SharePoint folder/ }));

    const button = screen.getByRole("button", { name: /Find SharePoint folder/ });
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(
      folderLinkReasonText(reasonCode, "sync-tab"),
    );
  });

  it("renders connectionName strictly as text and stays free of fixed widths / horizontal overflow for 320px", () => {
    const { container } = renderUi(
      <SharePointFolderLinkControl
        target={makeTarget({ connectionName: "<img src=x onerror=alert(1)> Orders" })}
        orderId={ORDER_ID}
        placement="header"
        syncTabHref={`/admin/orders/${ORDER_ID}/sync`}
        showAllFoldersLink
        onRequestLink={vi.fn()}
      />,
    );

    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: "Find SharePoint folder for <img src=x onerror=alert(1)> Orders" })).toBeInTheDocument();
    expect(container.innerHTML).not.toMatch(/w-\[\d|min-w-\[\d|overflow-x-auto/);
  });
});

describe("DL2 cache isolation, header primary-only, sync tab ordering, and customer-area isolation", () => {
  it("never stores the returned folder URL in TanStack QueryCache or MutationCache (DL2) and shows primary only in header", async () => {
    const user = userEvent.setup();
    const queryClient = createTestQueryClient();
    const api = fakeAuthApi({
      me: async () => ({
        state: "full",
        user: {
          publicId: "01JD0000000000000000000001",
          email: "staff@contoso.example",
          name: "Staff User",
          role: "staff",
          status: "active",
        },
        pendingSteps: [],
        nextStep: null,
      }),
    });
    const { fetchImpl, calls } = makeMockTrpcFetch({
      "storage.orderFolders.links": () => ({
        items: [
          makeTarget({ targetId: `${CONN_PRIMARY}:order_files`, connectionName: "Contoso Orders", primary: true }),
          makeTarget({
            targetId: `${CONN_FOLDERS_ONLY}:order_folders`,
            connectionName: "Archive Vault",
            route: "order_folders",
            primary: false,
          }),
        ],
      }),
      "storage.orderFolders.openLink": () => ({ url: VALID_SP_URL }),
    });
    const trpcClient = createTRPCClient<AppRouter>({
      links: [httpBatchLink({ url: "/api/trpc", transformer: superjson, fetch: fetchImpl })],
    });

    renderUi(
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <OrderSharePointHeaderAction orderId={ORDER_ID} syncTabHref={`/admin/orders/${ORDER_ID}/sync`} />
      </TRPCProvider>,
      { queryClient, api },
    );

    const findButton = await screen.findByRole("button", { name: "Find SharePoint folder for Contoso Orders" });
    // Header shows only the primary target and links to the sync tab for the rest.
    expect(screen.queryByRole("button", { name: /Archive Vault/ })).toBeNull();
    expect(screen.getByRole("link", { name: SEE_ALL_FOLDERS_LABEL })).toHaveAttribute(
      "href",
      `/admin/orders/${ORDER_ID}/sync`,
    );

    await user.click(findButton);
    const link = await screen.findByRole("link", {
      name: "Open SharePoint folder for Contoso Orders (opens in a new tab)",
    });
    expect(link).toHaveAttribute("href", VALID_SP_URL);
    expect(calls.some((c) => c.procedure === "storage.orderFolders.openLink")).toBe(true);

    // DL2 assertion: neither QueryCache nor MutationCache holds the returned URL.
    const serializedQueries = JSON.stringify(queryClient.getQueryCache().getAll().map((q) => q.state.data));
    const serializedMutations = JSON.stringify(queryClient.getMutationCache().getAll().map((m) => m.state.data));
    expect(serializedQueries).not.toContain(VALID_SP_URL);
    expect(serializedMutations).not.toContain(VALID_SP_URL);
    expect(serializedQueries).not.toContain("contoso.sharepoint.com");
    expect(serializedMutations).not.toContain("contoso.sharepoint.com");
  });

  it("renders nothing in the header when only order_folders targets exist", async () => {
    const queryClient = createTestQueryClient();
    const api = fakeAuthApi({
      me: async () => ({
        state: "full",
        user: { publicId: "01JD0000000000000000000001", email: "staff@contoso.example", name: "Staff", role: "staff", status: "active" },
        pendingSteps: [],
        nextStep: null,
      }),
    });
    const { fetchImpl } = makeMockTrpcFetch({
      "storage.orderFolders.links": () => ({
        items: [
          makeTarget({
            targetId: `${CONN_FOLDERS_ONLY}:order_folders`,
            connectionName: "Archive Vault",
            route: "order_folders",
            primary: false,
          }),
        ],
      }),
    });
    const trpcClient = createTRPCClient<AppRouter>({
      links: [httpBatchLink({ url: "/api/trpc", transformer: superjson, fetch: fetchImpl })],
    });

    const { container } = renderUi(
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <OrderSharePointHeaderAction orderId={ORDER_ID} syncTabHref={`/admin/orders/${ORDER_ID}/sync`} />
      </TRPCProvider>,
      { queryClient, api },
    );

    await waitFor(() => {
      expect(
        queryClient
          .getQueryCache()
          .getAll()
          .some((q) => Array.isArray(q.queryKey) && q.queryKey[2] === "links" && q.state.status === "success"),
      ).toBe(true);
    });
    expect(container.querySelector("[data-rp-sharepoint-link]")).toBeNull();
  });

  it("lists all targets on the sync tab with primary first and folder-only libraries labelled after the primary", async () => {
    const targets: FolderLinkTarget[] = [
      makeTarget({
        targetId: `${CONN_FOLDERS_ONLY}:order_folders`,
        connectionName: "Archive Vault",
        route: "order_folders",
        primary: false,
      }),
      makeTarget({
        targetId: `${CONN_PRIMARY}:order_files`,
        connectionName: "Contoso Orders",
        route: "order_files",
        primary: true,
      }),
      makeTarget({
        targetId: `${CONN_ONEDRIVE}:phase_files`,
        connectionName: "Zeus Greene OneDrive",
        kind: "onedrive",
        route: "phase_files",
        primary: false,
      }),
    ];

    const sorted = sortFolderLinkTargets(targets);
    expect(sorted.map((t) => t.targetId)).toEqual([
      `${CONN_PRIMARY}:order_files`,
      `${CONN_ONEDRIVE}:phase_files`,
      `${CONN_FOLDERS_ONLY}:order_folders`,
    ]);

    renderUi(
      <OrderFoldersPanel
        items={[
          makeFolderRow({ connectionPublicId: CONN_FOLDERS_ONLY, name: "Archive Vault", route: "order_folders" }),
          makeFolderRow({ connectionPublicId: CONN_PRIMARY, name: "Contoso Orders", route: "order_files" }),
          makeFolderRow({ connectionPublicId: CONN_ONEDRIVE, name: "Zeus Greene OneDrive", kind: "onedrive", route: "phase_files" }),
        ]}
        canManage
        orderId={ORDER_ID}
        linkTargets={targets}
        onRequestFolderLink={vi.fn().mockResolvedValue({ url: VALID_SP_URL })}
      />,
    );

    const list = screen.getByRole("list", { name: "Microsoft 365 destinations" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    // Primary target is first; folder-only is last and labelled "(folders only)".
    expect(within(rows[0]!).getByRole("button", { name: "Find SharePoint folder for Contoso Orders" })).toBeInTheDocument();
    expect(within(rows[1]!).getByRole("button", { name: "Find OneDrive folder for Zeus Greene OneDrive" })).toBeInTheDocument();
    expect(within(rows[2]!).getByText("Archive Vault (folders only)")).toBeInTheDocument();
    expect(within(rows[2]!).getByRole("button", { name: "Find SharePoint folder for Archive Vault (folders only)" })).toBeInTheDocument();

    await expectNoAxeViolations();
  });

  it("never calls storage.orderFolders.links or openLink in the customer area", async () => {
    const queryClient = createTestQueryClient();
    const api = fakeAuthApi({
      me: async () => ({
        state: "full",
        user: {
          publicId: "01JD0000000000000000000099",
          email: "customer@contoso.example",
          name: "Zeus Greene",
          role: "customer",
          status: "active",
        },
        pendingSteps: [],
        nextStep: null,
      }),
    });
    const { fetchImpl, calls } = makeMockTrpcFetch({
      "orders.get": () => ({
        publicId: ORDER_ID,
        reference: "RP-C3D4-ZEUGRE-ICEQUE-001",
        projectName: "Ice Queen Packet",
        status: "draft",
        statusLabel: "Draft",
        statusTone: "info",
        statusColor: null,
        lockState: "none",
        version: 1,
        totalMinor: 10000,
        currency: "USD",
        createdAt: "2026-12-10T10:00:00.000Z",
        submittedAt: null,
        canAddPackets: false,
        canShare: false,
        transitions: [],
        group: null,
        console: null,
        overview: { items: [] },
        notes: [],
        activity: [],
      }),
    });
    const trpcClient = createTRPCClient<AppRouter>({
      links: [httpBatchLink({ url: "/api/trpc", transformer: superjson, fetch: fetchImpl })],
    });
    const { hook } = memoryLocation({ path: `/orders/${ORDER_ID}` });

    renderUi(
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <Router hook={hook}>
          <Switch>
            <Route path="/orders/:orderId">{() => <OrderDetailView area="customer" />}</Route>
          </Switch>
        </Router>
        <OrderFileSyncTab orderId={ORDER_ID} area="customer" />
      </TRPCProvider>,
      { queryClient, api },
    );

    await waitFor(() => {
      expect(calls.some((c) => c.procedure === "orders.get")).toBe(true);
    });

    expect(calls.some((c) => c.procedure === "storage.orderFolders.links")).toBe(false);
    expect(calls.some((c) => c.procedure === "storage.orderFolders.openLink")).toBe(false);
    expect(screen.queryByRole("button", { name: /Find SharePoint folder/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Open SharePoint folder/ })).toBeNull();
  });
});
