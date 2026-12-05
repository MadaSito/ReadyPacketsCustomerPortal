import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import type { UserRole } from "@shared/domain";
import { RouteFocus } from "@/app/RouteFocus";
import { TRPCProvider } from "@/lib/trpc";
import { pageA11y } from "@/test/a11y";
import { PageHeader } from "@/ui";
import { createTestQueryClient, fakeAuthApi, renderUi } from "@/ui/testing";
import type { AppRouter } from "@server/trpc/root";
import {
  OrderFileSyncTab,
  OrderFileSyncTabLabel,
  type OrderFileSyncItem,
  type OrderFileSyncPage,
  type OrderLiveFilesView,
  type OrderLiveFileSyncItem,
} from "./OrderFileSyncTab";
import { storageFeature } from "./routes";

const orderId = "01JD0000000000000000000010";
const pagePath = `/admin/orders/${orderId}/sync`;
const spConnId = "01JD0000000000000000000021";
const s3ConnId = "01JD0000000000000000000022";
const foldersConnId = "01JD0000000000000000000023";
const verifiedTransferId = "01JD0000000000000000000031";
const copyingTransferId = "01JD0000000000000000000032";
const retryableFailedId = "01JD0000000000000000000033";
const missingSourceFailedId = "01JD0000000000000000000034";
const cursorPageTwo = "01JD0000000000000000000088";
const fixedTime = new Date("2026-12-05T15:30:00.000Z");

const sampleItems: OrderFileSyncItem[] = [
  {
    publicId: verifiedTransferId,
    filePublicId: "01JD0000000000000000000041",
    fileName: "intake-summary.pdf",
    phase: "Intake review",
    state: "verified",
    connectionPublicId: spConnId,
    connectionName: "Operations SharePoint Library",
    provider: "sharepoint",
    targetPath:
      "customers/ZEUS-GREENE/orders/RP-A1B2-ZEUGRE-ICEQUEEN-001/phase-01-intake/intake-summary-very-long-archived-document-name.pdf",
    updatedAt: fixedTime,
    canRetry: false,
  },
  {
    publicId: copyingTransferId,
    filePublicId: "01JD0000000000000000000042",
    fileName: "walkthrough-recording.m4a",
    phase: "Consultation",
    state: "copying",
    connectionPublicId: spConnId,
    connectionName: "Operations SharePoint Library",
    provider: "sharepoint",
    targetPath: "customers/ZEUS-GREENE/orders/RP-A1B2-ZEUGRE-ICEQUEEN-001/phase-02-consultation/walkthrough-recording.m4a",
    updatedAt: fixedTime,
    canRetry: false,
  },
  {
    publicId: retryableFailedId,
    filePublicId: "01JD0000000000000000000043",
    fileName: "signed-schedule.pdf",
    phase: "Final packet",
    state: "failed",
    connectionPublicId: spConnId,
    connectionName: "Operations SharePoint Library",
    provider: "sharepoint",
    targetPath: "customers/ZEUS-GREENE/orders/RP-A1B2-ZEUGRE-ICEQUEEN-001/phase-03-final/signed-schedule.pdf",
    errorCode: "STORAGE_PROVIDER_UNAVAILABLE",
    reason: "SharePoint could not complete the upload right now. Retry in a moment.",
    updatedAt: fixedTime,
    canRetry: true,
  },
  {
    publicId: missingSourceFailedId,
    filePublicId: "01JD0000000000000000000044",
    fileName: "purged-upload.bin",
    phase: "Intake review",
    state: "failed",
    connectionPublicId: s3ConnId,
    connectionName: "Offsite Archive Bucket",
    provider: "s3",
    targetPath: null,
    updatedAt: fixedTime,
    canRetry: false,
  },
];

const sampleLiveItems: OrderLiveFileSyncItem[] = [
  {
    filePublicId: "01JD0000000000000000000041",
    fileName: "intake-summary.pdf",
    phase: "Intake review",
    connectionPublicId: spConnId,
    connectionName: "Operations SharePoint Library",
    provider: "sharepoint",
    route: "order_files",
    role: null,
    state: "synced",
    reasonCode: null,
    reason: null,
    updatedAt: fixedTime,
    attemptPublicId: verifiedTransferId,
    canRetry: false,
    canCopyNow: false,
  },
  {
    filePublicId: "01JD0000000000000000000042",
    fileName: "walkthrough-recording.m4a",
    phase: "Consultation",
    connectionPublicId: spConnId,
    connectionName: "Operations SharePoint Library",
    provider: "sharepoint",
    route: "order_files",
    role: null,
    state: "in_progress",
    reasonCode: null,
    reason: null,
    updatedAt: fixedTime,
    attemptPublicId: copyingTransferId,
    canRetry: false,
    canCopyNow: false,
  },
  {
    filePublicId: "01JD0000000000000000000043",
    fileName: "signed-schedule.pdf",
    phase: "Final packet",
    connectionPublicId: spConnId,
    connectionName: "Operations SharePoint Library",
    provider: "sharepoint",
    route: "order_files",
    role: null,
    state: "failed",
    reasonCode: "STORAGE_PROVIDER_UNAVAILABLE",
    reason: "SharePoint could not complete the upload right now. Retry in a moment.",
    updatedAt: fixedTime,
    attemptPublicId: retryableFailedId,
    canRetry: true,
    canCopyNow: false,
  },
  {
    filePublicId: "01JD0000000000000000000045",
    fileName: "ice-queen-brief.docx",
    phase: "Intake review",
    connectionPublicId: spConnId,
    connectionName: "Operations SharePoint Library",
    provider: "sharepoint",
    route: "order_files",
    role: null,
    state: "not_copied",
    reasonCode: null,
    reason: "Not copied yet — click Copy now to send this file to the assigned destination.",
    updatedAt: fixedTime,
    attemptPublicId: null,
    canRetry: false,
    canCopyNow: true,
  },
];

function defaultPage(overrides: Partial<OrderFileSyncPage> = {}): OrderFileSyncPage {
  return {
    items: sampleItems,
    nextCursor: null,
    totals: {
      total: 4,
      synced: 1,
      inProgress: 1,
      failed: 2,
    },
    hasSharePoint: true,
    hasAssignedConnection: true,
    ...overrides,
  };
}

function defaultLiveFiles(overrides: Partial<OrderLiveFilesView> = {}): OrderLiveFilesView {
  return {
    hasAssignedConnection: true,
    hasSharePoint: true,
    summary: {
      totalFiles: 4,
      copiedFiles: 1,
      inProgressFiles: 1,
      attentionFiles: 2,
      foldersOnlyConnections: 0,
    },
    items: sampleLiveItems,
    ...overrides,
  };
}

interface CopyNowRequest {
  orderPublicId: string;
  filePublicId: string;
  connectionPublicId: string;
  route: "order_files" | "phase_files";
  role?: "originals" | "conversionStaging" | "intakeDelivery" | null;
}

interface RenderSyncOptions {
  role?: UserRole;
  area?: "customer" | "console";
  includeLabel?: boolean;
  onForOrder?: (input: { orderPublicId: string; cursor?: string; limit?: number }) => OrderFileSyncPage;
  onLiveFiles?: (input: { orderPublicId: string }) => OrderLiveFilesView;
  onRetry?: (input: { orderPublicId: string; publicId: string }) => { queued: boolean };
  onCopyNow?: (input: CopyNowRequest) => { queued: boolean };
}

function renderOrderSync({
  role = "admin",
  area = "console",
  includeLabel = false,
  onForOrder = () => defaultPage(),
  onLiveFiles = () => defaultLiveFiles(),
  onRetry = () => ({ queued: true }),
  onCopyNow = () => ({ queued: true }),
}: RenderSyncOptions = {}) {
  const queryClient = createTestQueryClient();
  const requests: Array<{ route: string; input: unknown }> = [];
  const api = fakeAuthApi({
    me: async () => ({
      state: "full",
      user: {
        publicId: "01JD0000000000000000000001",
        role,
        name: role === "admin" ? "Portal Admin" : role === "staff" ? "Order Specialist" : "Zeus Greene",
        email: `${role}@example.test`,
        status: "active",
      },
      pendingSteps: [],
      nextStep: null,
    }),
  });

  const trpcClient = createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: "https://portal.example.test/rpc",
        transformer: superjson,
        fetch: async (request, init) => {
          const rawUrl =
            typeof request === "string"
              ? request
              : request instanceof URL
                ? request.toString()
                : request.url;
          const url = new URL(rawUrl);
          const rawInput =
            typeof init?.body === "string" ? init.body : (url.searchParams.get("input") ?? "{}");
          const batch = JSON.parse(rawInput) as Record<
            string,
            Parameters<typeof superjson.deserialize>[0]
          >;
          const routes = url.pathname.slice("/rpc/".length).split(",");
          return Response.json(
            routes.map((route, index) => {
              const envelope = batch[String(index)];
              const input = envelope ? superjson.deserialize(envelope) : null;
              requests.push({ route, input });
              if (route === "storage.copies.forOrder") {
                const page = onForOrder(
                  input as { orderPublicId: string; cursor?: string; limit?: number },
                );
                return { result: { data: superjson.serialize(page) } };
              }
              if (route === "storage.copies.liveFiles") {
                const view = onLiveFiles(input as { orderPublicId: string });
                return { result: { data: superjson.serialize(view) } };
              }
              if (route === "storage.copies.retryOrderFile") {
                const outcome = onRetry(input as { orderPublicId: string; publicId: string });
                return { result: { data: superjson.serialize(outcome) } };
              }
              if (route === "storage.copies.copyNow") {
                const outcome = onCopyNow(input as CopyNowRequest);
                return { result: { data: superjson.serialize(outcome) } };
              }
              if (route === "storage.orderFolders.forOrder") {
                return { result: { data: superjson.serialize({ items: [] }) } };
              }
              throw new Error(`Unexpected synthetic tRPC request: ${route}`);
            }),
          );
        },
      }),
    ],
  });

  const rendered = renderUi(
    <main>
      <RouteFocus title="Order RP-A1B2-ZEUGRE-ICEQUEEN-001" path={pagePath} />
      <PageHeader title="Ice Queen" description="Order RP-A1B2-ZEUGRE-ICEQUEEN-001 · Zeus Greene" />
      {includeLabel ? (
        <div data-testid="sync-tab-label">
          <OrderFileSyncTabLabel orderId={orderId} area={area} />
        </div>
      ) : null}
      <OrderFileSyncTab orderId={orderId} area={area} />
    </main>,
    {
      api,
      path: pagePath,
      queryClient,
      wrapper: (tree) => (
        <TRPCProvider queryClient={queryClient} trpcClient={trpcClient}>
          {tree}
        </TRPCProvider>
      ),
    },
  );

  return { ...rendered, requests };
}

pageA11y(`${pagePath} (populated live files and transfers)`, async () => {
  renderOrderSync({ role: "admin", includeLabel: true });
  await screen.findByRole("heading", { level: 2, name: "SharePoint sync" });
  await screen.findByRole("table", { name: "Live order files" });
  await screen.findByRole("table", { name: "Order file transfers" });
});

pageA11y(`${pagePath} (no storage connection assigned)`, async () => {
  renderOrderSync({
    role: "admin",
    onForOrder: () =>
      defaultPage({
        items: [],
        totals: { total: 0, synced: 0, inProgress: 0, failed: 0 },
        hasSharePoint: false,
        hasAssignedConnection: false,
      }),
    onLiveFiles: () =>
      defaultLiveFiles({
        hasAssignedConnection: false,
        hasSharePoint: false,
        summary: {
          totalFiles: 0,
          copiedFiles: 0,
          inProgressFiles: 0,
          attentionFiles: 0,
          foldersOnlyConnections: 0,
        },
        items: [],
      }),
  });
  await screen.findByRole("heading", { level: 3, name: "No storage connection is assigned" });
});

pageA11y(`${pagePath} (folders-only and egress-blocked callouts)`, async () => {
  renderOrderSync({
    role: "admin",
    onForOrder: () =>
      defaultPage({
        items: [
          {
            ...sampleItems[2]!,
            errorCode: "STORAGE_FILE_SYNC_EGRESS_DENIED",
            reason:
              "Outbound file upload is blocked by network egress rules — enable the Microsoft Graph upload preset in Integrations → Egress (folders can be created while file upload is blocked).",
          },
        ],
        totals: { total: 1, synced: 0, inProgress: 0, failed: 1 },
        hasSharePoint: true,
        hasAssignedConnection: false,
      }),
    onLiveFiles: () =>
      defaultLiveFiles({
        hasAssignedConnection: false,
        hasSharePoint: true,
        summary: {
          totalFiles: 1,
          copiedFiles: 0,
          inProgressFiles: 0,
          attentionFiles: 1,
          foldersOnlyConnections: 1,
        },
        items: [
          {
            filePublicId: "01JD0000000000000000000071",
            fileName: "zeus-greene-folders-only.pdf",
            phase: "Intake review",
            connectionPublicId: foldersConnId,
            connectionName: "Ice Queen SharePoint Folders",
            provider: "sharepoint",
            route: "order_folders",
            role: null,
            state: "not_copied",
            reasonCode: null,
            reason: "Not copied — no file destination is assigned (this connection creates folders only)",
            updatedAt: fixedTime,
            attemptPublicId: null,
            canRetry: false,
            canCopyNow: false,
          },
        ],
      }),
  });
  await screen.findByText("Connected storage creates folders only");
  await screen.findByText("Outbound file upload is blocked by network egress rules");
});

describe("OrderFileSyncTab (Package W client / Decision B7 + Increment 15 D4)", () => {
  it("registers orderTabs slot 60 (key 'sync', access 'staff') with dynamic labelComponent", () => {
    const syncTab = storageFeature.orderTabs?.find((tab) => tab.key === "sync");
    expect(syncTab).toBeDefined();
    expect(syncTab).toMatchObject({
      key: "sync",
      label: "File sync",
      access: "staff",
      order: 60,
      labelComponent: OrderFileSyncTabLabel,
      component: OrderFileSyncTab,
    });
  });

  it("never renders or queries storage.copies.* for customer area or customer sessions", async () => {
    const customerArea = renderOrderSync({ role: "admin", area: "customer", includeLabel: true });
    await waitFor(() => {
      expect(screen.queryByRole("heading", { level: 2, name: /sync/i })).toBeNull();
    });
    expect(screen.getByTestId("sync-tab-label")).toBeEmptyDOMElement();
    expect(customerArea.requests).toHaveLength(0);
    customerArea.unmount();

    const customerRole = renderOrderSync({ role: "customer", area: "console", includeLabel: true });
    await waitFor(() => {
      expect(screen.queryByRole("heading", { level: 2, name: /sync/i })).toBeNull();
    });
    expect(screen.getByTestId("sync-tab-label")).toBeEmptyDOMElement();
    expect(customerRole.requests).toHaveLength(0);
  });

  it("renders 'SharePoint sync (x of y copied)' and 'File sync (x of y copied)' so uncopied or failed files never look synced", async () => {
    const spRender = renderOrderSync({ role: "staff", includeLabel: true });
    await waitFor(() => {
      expect(screen.getByTestId("sync-tab-label")).toHaveTextContent("SharePoint sync (1 of 4 copied)");
    });
    expect(screen.getByRole("heading", { level: 2, name: "SharePoint sync" })).toBeInTheDocument();
    // Shared query keys mean label + tab body reuse one initial fetch for each endpoint.
    expect(spRender.requests.filter((r) => r.route === "storage.copies.forOrder")).toHaveLength(1);
    expect(spRender.requests.filter((r) => r.route === "storage.copies.liveFiles")).toHaveLength(1);
    spRender.unmount();

    renderOrderSync({
      role: "staff",
      includeLabel: true,
      onForOrder: () =>
        defaultPage({
          items: [sampleItems[3]!],
          totals: { total: 1, synced: 0, inProgress: 0, failed: 1 },
          hasSharePoint: false,
          hasAssignedConnection: true,
        }),
      onLiveFiles: () =>
        defaultLiveFiles({
          hasAssignedConnection: true,
          hasSharePoint: false,
          summary: {
            totalFiles: 1,
            copiedFiles: 0,
            inProgressFiles: 0,
            attentionFiles: 1,
            foldersOnlyConnections: 0,
          },
          items: [
            {
              filePublicId: "01JD0000000000000000000044",
              fileName: "zeus-greene-archive.pdf",
              phase: "Intake review",
              connectionPublicId: s3ConnId,
              connectionName: "Offsite Archive Bucket",
              provider: "s3",
              route: "order_files",
              role: null,
              state: "failed",
              reasonCode: "STORAGE_PROVIDER_UNAVAILABLE",
              reason: "Storage provider could not complete the upload.",
              updatedAt: fixedTime,
              attemptPublicId: missingSourceFailedId,
              canRetry: false,
              canCopyNow: false,
            },
          ],
        }),
    });
    await waitFor(() => {
      expect(screen.getByTestId("sync-tab-label")).toHaveTextContent("File sync (0 of 1 copied)");
    });
    expect(screen.getByRole("heading", { level: 2, name: "File sync" })).toBeInTheDocument();
  });

  it("shows 'SharePoint sync (0 of 2 copied)' and folders-only guidance when SharePoint is assigned only to Order folders (D4)", async () => {
    renderOrderSync({
      role: "admin",
      includeLabel: true,
      onForOrder: () =>
        defaultPage({
          items: [],
          totals: { total: 0, synced: 0, inProgress: 0, failed: 0 },
          hasSharePoint: true,
          hasAssignedConnection: false,
        }),
      onLiveFiles: () =>
        defaultLiveFiles({
          hasAssignedConnection: false,
          hasSharePoint: true,
          summary: {
            totalFiles: 2,
            copiedFiles: 0,
            inProgressFiles: 0,
            attentionFiles: 2,
            foldersOnlyConnections: 1,
          },
          items: [
            {
              filePublicId: "01JD0000000000000000000051",
              fileName: "zeus-greene-intake.docx",
              phase: "Intake review",
              connectionPublicId: foldersConnId,
              connectionName: "Ice Queen SharePoint Folders",
              provider: "sharepoint",
              route: "order_folders",
              role: null,
              state: "not_copied",
              reasonCode: null,
              reason: "Not copied — no file destination is assigned (this connection creates folders only)",
              updatedAt: fixedTime,
              attemptPublicId: null,
              canRetry: false,
              canCopyNow: false,
            },
            {
              filePublicId: "01JD0000000000000000000052",
              fileName: "zeus-greene-voice.ogg",
              phase: "Intake review",
              connectionPublicId: foldersConnId,
              connectionName: "Ice Queen SharePoint Folders",
              provider: "sharepoint",
              route: "order_folders",
              role: null,
              state: "not_copied",
              reasonCode: null,
              reason: "Not copied — no file destination is assigned (this connection creates folders only)",
              updatedAt: fixedTime,
              attemptPublicId: null,
              canRetry: false,
              canCopyNow: false,
            },
          ],
        }),
    });

    await waitFor(() => {
      expect(screen.getByTestId("sync-tab-label")).toHaveTextContent("SharePoint sync (0 of 2 copied)");
    });
    expect(screen.getByText("Connected storage creates folders only")).toBeInTheDocument();
    const liveTable = await screen.findByRole("table", { name: "Live order files" });
    expect(
      within(liveTable).getAllByText(
        "Not copied — no file destination is assigned (this connection creates folders only)",
      ),
    ).toHaveLength(2);
    expect(within(liveTable).getAllByText("SharePoint · Folders only")).toHaveLength(2);
      expect(within(liveTable).queryByRole("button", { name: /copy now for/iu })).toBeNull();
  });

  it("renders summary cards, live files table + mobile cards, plain-language reasons (conversion, disabled, unassigned, egress), and wrapping monospace targetPath", async () => {
    const richLiveItems: OrderLiveFileSyncItem[] = [
      {
        filePublicId: "01JD0000000000000000000061",
        fileName: "zeus-greene-statement.ogg (converted copy)",
        phase: "Consultation",
        connectionPublicId: spConnId,
        connectionName: "Operations SharePoint Library",
        provider: "sharepoint",
        route: "order_files",
        role: null,
        state: "waiting_conversion",
        reasonCode: null,
        reason: "Waiting for audio conversion",
        updatedAt: fixedTime,
        attemptPublicId: null,
        canRetry: false,
        canCopyNow: false,
      },
      {
        filePublicId: "01JD0000000000000000000062",
        fileName: "zeus-greene-corrupt.ogg (converted copy)",
        phase: "Consultation",
        connectionPublicId: spConnId,
        connectionName: "Operations SharePoint Library",
        provider: "sharepoint",
        route: "order_files",
        role: null,
        state: "failed",
        reasonCode: "AUDIO_CONVERSION_FAILED",
        reason: "Audio conversion failed before a converted copy could be transferred.",
        updatedAt: fixedTime,
        attemptPublicId: null,
        canRetry: false,
        canCopyNow: false,
      },
      {
        filePublicId: "01JD0000000000000000000063",
        fileName: "ice-queen-paused.pdf",
        phase: "Final packet",
        connectionPublicId: spConnId,
        connectionName: "Paused OneDrive Destination",
        provider: "onedrive",
        route: "order_files",
        role: null,
        state: "not_copied",
        reasonCode: "STORAGE_CONNECTION_DISABLED",
        reason: "Not copied — the assigned storage destination is disabled.",
        updatedAt: fixedTime,
        attemptPublicId: null,
        canRetry: false,
        canCopyNow: false,
      },
      {
        filePublicId: "01JD0000000000000000000064",
        fileName: "ice-queen-unassigned.pdf",
        phase: null,
        connectionPublicId: null,
        connectionName: null,
        provider: null,
        route: "unassigned",
        role: null,
        state: "not_copied",
        reasonCode: null,
        reason: "Not copied — no file destination is assigned",
        updatedAt: fixedTime,
        attemptPublicId: null,
        canRetry: false,
        canCopyNow: false,
      },
      {
        filePublicId: "01JD0000000000000000000065",
        fileName: "ice-queen-egress-blocked.pdf",
        phase: "Intake review",
        connectionPublicId: spConnId,
        connectionName: "Operations SharePoint Library",
        provider: "sharepoint",
        route: "phase_files",
        role: "originals",
        state: "failed",
        reasonCode: "STORAGE_FILE_SYNC_EGRESS_DENIED",
        reason:
          "Outbound file upload is blocked by network egress rules — enable the Microsoft Graph upload preset in Integrations → Egress (folders can be created while file upload is blocked).",
        updatedAt: fixedTime,
        attemptPublicId: null,
        canRetry: true,
        canCopyNow: false,
      },
    ];

    renderOrderSync({
      role: "admin",
      onLiveFiles: () => ({
        hasAssignedConnection: true,
        hasSharePoint: true,
        summary: {
          totalFiles: 5,
          copiedFiles: 0,
          inProgressFiles: 1,
          attentionFiles: 4,
          foldersOnlyConnections: 0,
        },
        items: richLiveItems,
      }),
    });

    const summaryRegion = await screen.findByRole("region", { name: "SharePoint sync summary" });
    expect(within(summaryRegion).getByText("Live files")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("5")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("Copied")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("In progress")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("Needs attention")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("4")).toBeInTheDocument();

    expect(screen.getByText("Outbound file upload is blocked by network egress rules")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Egress settings" })).toHaveAttribute(
      "href",
      "/admin/integrations/egress",
    );

    const liveTableRegion = screen.getByRole("region", { name: "Live order files table" });
    expect(liveTableRegion.className).toContain("hidden");
    expect(liveTableRegion.className).toContain("sm:block");
    const liveTable = within(liveTableRegion).getByRole("table", { name: "Live order files" });
    expect(within(liveTable).getByText("Waiting for conversion")).toBeInTheDocument();
    expect(within(liveTable).getByText("Waiting for audio conversion")).toBeInTheDocument();
    expect(
      within(liveTable).getByText("Audio conversion failed before a converted copy could be transferred."),
    ).toBeInTheDocument();
    expect(
      within(liveTable).getByText("Not copied — the assigned storage destination is disabled."),
    ).toBeInTheDocument();
    expect(within(liveTable).getByText("Not copied — no file destination is assigned")).toBeInTheDocument();
    expect(
      within(liveTable).getByText(
        "Outbound file upload is blocked by network egress rules — enable the Microsoft Graph upload preset in Integrations → Egress (folders can be created while file upload is blocked).",
      ),
    ).toBeInTheDocument();

    const liveCardList = screen.getByRole("list", { name: "Live order files" });
    expect(liveCardList.className).toContain("sm:hidden");
    expect(within(liveCardList).getAllByRole("listitem")).toHaveLength(5);

    const attemptTableRegion = screen.getByRole("region", { name: "Order file transfers table" });
    const attemptTable = within(attemptTableRegion).getByRole("table", { name: "Order file transfers" });
    const pathCode = within(attemptTable).getByText(
      "customers/ZEUS-GREENE/orders/RP-A1B2-ZEUGRE-ICEQUEEN-001/phase-01-intake/intake-summary-very-long-archived-document-name.pdf",
    );
    expect(pathCode.tagName).toBe("CODE");
    expect(pathCode.className).toContain("font-mono");
    expect(pathCode.className).toContain("break-all");
    expect(pathCode.className).toContain("whitespace-normal");
  });

  it("wires Copy now and Route B Retry to storage.copies.copyNow (exact target), Route A Retry to storage.copies.retryOrderFile, and retains focus when Copy now transitions to in_progress", async () => {
    const user = userEvent.setup();
    let copiedQueued = false;
    const phaseFailedItem: OrderLiveFileSyncItem = {
      filePublicId: "01JD0000000000000000000046",
      fileName: "zeus-greene-intake-delivery.mp3",
      phase: "Consultation",
      connectionPublicId: spConnId,
      connectionName: "Operations SharePoint Library",
      provider: "sharepoint",
      route: "phase_files",
      role: "intakeDelivery",
      state: "failed",
      reasonCode: "STORAGE_FILE_SYNC_EGRESS_DENIED",
      reason:
        "Outbound file upload is blocked by network egress rules — enable the Microsoft Graph upload preset in Integrations → Egress (folders can be created while file upload is blocked).",
      updatedAt: fixedTime,
      attemptPublicId: null,
      canRetry: true,
      canCopyNow: false,
    };

    const { requests } = renderOrderSync({
      role: "staff",
      onLiveFiles: () =>
        defaultLiveFiles({
          items: [
            sampleLiveItems[2]!, // Route A failed with attemptPublicId === retryableFailedId
            copiedQueued
              ? { ...sampleLiveItems[3]!, state: "in_progress", reason: null, canCopyNow: false }
              : sampleLiveItems[3]!, // Route A not_copied with canCopyNow === true
            phaseFailedItem, // Route B failed with attemptPublicId === null, canRetry === true
          ],
        }),
      onCopyNow: () => {
        copiedQueued = true;
        return { queued: true };
      },
    });

    const liveTable = await screen.findByRole("table", { name: "Live order files" });
    expect(screen.queryByRole("link", { name: "Open Egress settings" })).toBeNull();

    // 1. Copy now on uncopied Route A file -> calls storage.copies.copyNow with exact target and retains focus on row
    const copyNowBtn = within(liveTable).getByRole("button", { name: "Copy now for ice-queen-brief.docx" });
    copyNowBtn.focus();
    await user.click(copyNowBtn);

    await waitFor(() => {
      expect(requests).toContainEqual({
        route: "storage.copies.copyNow",
        input: {
          orderPublicId: orderId,
          filePublicId: "01JD0000000000000000000045",
          connectionPublicId: spConnId,
          route: "order_files",
        },
      });
    });
    expect(await screen.findAllByText("Copy queued for ice-queen-brief.docx.")).not.toHaveLength(0);
    await waitFor(() => {
      expect(within(liveTable).queryByRole("button", { name: "Copy now for ice-queen-brief.docx" })).toBeNull();
    });
    expect(document.activeElement).not.toBe(document.body);

    // 2. Retry on deterministic failed Route B row (attemptPublicId === null) -> calls storage.copies.copyNow with role
    const routeBRetryBtn = within(liveTable).getByRole("button", {
      name: "Retry sync for zeus-greene-intake-delivery.mp3",
    });
    await user.click(routeBRetryBtn);
    await waitFor(() => {
      expect(requests).toContainEqual({
        route: "storage.copies.copyNow",
        input: {
          orderPublicId: orderId,
          filePublicId: "01JD0000000000000000000046",
          connectionPublicId: spConnId,
          route: "phase_files",
          role: "intakeDelivery",
        },
      });
    });

    // 3. Retry on failed Route A row (attemptPublicId !== null) -> calls storage.copies.retryOrderFile
    const routeARetryBtn = within(liveTable).getByRole("button", {
      name: "Retry sync for signed-schedule.pdf",
    });
    await user.click(routeARetryBtn);
    await waitFor(() => {
      expect(requests).toContainEqual({
        route: "storage.copies.retryOrderFile",
        input: { orderPublicId: orderId, publicId: retryableFailedId },
      });
    });
    expect(await screen.findAllByText("Retry queued for signed-schedule.pdf.")).not.toHaveLength(0);

    const attemptTable = screen.getByRole("table", { name: "Order file transfers" });
    expect(within(attemptTable).getByText("Source unavailable")).toBeInTheDocument();
  });

  it("scopes 'Open Copy log' and '/admin/storage' links to admin capabilities and hides them from staff", async () => {
    const emptyLive = (): OrderLiveFilesView => ({
      hasAssignedConnection: false,
      hasSharePoint: false,
      summary: {
        totalFiles: 0,
        copiedFiles: 0,
        inProgressFiles: 0,
        attentionFiles: 0,
        foldersOnlyConnections: 0,
      },
      items: [],
    });
    const adminView = renderOrderSync({
      role: "admin",
      onForOrder: () =>
        defaultPage({
          items: [],
          totals: { total: 0, synced: 0, inProgress: 0, failed: 0 },
          hasSharePoint: false,
          hasAssignedConnection: false,
        }),
      onLiveFiles: emptyLive,
    });

    await screen.findByRole("heading", { level: 3, name: "No storage connection is assigned" });
    const copyLogLink = screen.getByRole("link", { name: "Open Copy log" });
    expect(copyLogLink).toHaveAttribute(
      "href",
      `/admin/storage/copies?orderPublicId=${encodeURIComponent(orderId)}`,
    );
    const storageAdminLink = screen.getByRole("link", { name: "Configure storage connections" });
    expect(storageAdminLink).toHaveAttribute("href", "/admin/storage");
    adminView.unmount();

    renderOrderSync({
      role: "staff",
      onForOrder: () =>
        defaultPage({
          items: [],
          totals: { total: 0, synced: 0, inProgress: 0, failed: 0 },
          hasSharePoint: false,
          hasAssignedConnection: false,
        }),
      onLiveFiles: emptyLive,
    });
    await screen.findByRole("heading", { level: 3, name: "No storage connection is assigned" });
    expect(screen.queryByRole("link", { name: "Open Copy log" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Configure storage connections" })).toBeNull();
  });

  it("loads additional cursor pages when nextCursor is returned", async () => {
    const user = userEvent.setup();
    const pageTwoItem: OrderFileSyncItem = {
      publicId: "01JD0000000000000000000099",
      filePublicId: "01JD0000000000000000000098",
      fileName: "second-page-addendum.pdf",
      phase: "Archive",
      state: "written",
      connectionPublicId: spConnId,
      connectionName: "Operations SharePoint Library",
      provider: "sharepoint",
      targetPath: "customers/ZEUS-GREENE/orders/RP-A1B2-ZEUGRE-ICEQUEEN-001/archive/second-page-addendum.pdf",
      updatedAt: fixedTime,
      canRetry: false,
    };

    const { requests } = renderOrderSync({
      role: "admin",
      onForOrder: (input) =>
        input.cursor === cursorPageTwo
          ? defaultPage({ items: [pageTwoItem], nextCursor: null })
          : defaultPage({ items: [sampleItems[0]!], nextCursor: cursorPageTwo }),
    });

    const table = await screen.findByRole("table", { name: "Order file transfers" });
    expect(within(table).queryByText("second-page-addendum.pdf")).toBeNull();

    await user.click(screen.getByRole("button", { name: /load more/i }));

    expect(await within(table).findByText("second-page-addendum.pdf")).toBeInTheDocument();
    expect(requests).toContainEqual({
      route: "storage.copies.forOrder",
      input: expect.objectContaining({ orderPublicId: orderId, cursor: cursorPageTwo }),
    });
  });
});
