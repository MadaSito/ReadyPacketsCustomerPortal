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
                try {
                  const outcome = onRetry(input as { orderPublicId: string; publicId: string });
                  return { result: { data: superjson.serialize(outcome) } };
                } catch (err) {
                  const safeMessage = err instanceof Error ? err.message : "Could not retry copy.";
                  return {
                    error: superjson.serialize({
                      message: safeMessage,
                      code: -32009,
                      data: {
                        code: "CONFLICT",
                        httpStatus: 409,
                        safe: {
                          domainCode: "CONFLICT",
                          reasonCode: "COPY_RETRY_UNAVAILABLE",
                          safeMessage,
                          requestId: "req-sync-test",
                        },
                      },
                    }),
                  };
                }
              }
              if (route === "storage.copies.copyNow") {
                try {
                  const outcome = onCopyNow(input as CopyNowRequest);
                  return { result: { data: superjson.serialize(outcome) } };
                } catch (err) {
                  const safeMessage = err instanceof Error ? err.message : "Could not start copy.";
                  return {
                    error: superjson.serialize({
                      message: safeMessage,
                      code: -32009,
                      data: {
                        code: "CONFLICT",
                        httpStatus: 409,
                        safe: {
                          domainCode: "CONFLICT",
                          reasonCode: "COPY_RETRY_UNAVAILABLE",
                          safeMessage,
                          requestId: "req-sync-test",
                        },
                      },
                    }),
                  };
                }
              }
              if (route === "storage.orderFolders.forOrder") {
                return { result: { data: superjson.serialize({ items: [] }) } };
              }
              if (route === "storage.orderFolders.links") {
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
  await screen.findByRole("table", { name: "Files on this order" });
  await screen.findByRole("table", { name: "Recent copy attempts" });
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

pageA11y(`${pagePath} (folders-only and outbound-blocked callouts)`, async () => {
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
  await screen.findByText("Storage only creates folders for this order");
  await screen.findByText("Files can't be copied to Microsoft 365 yet");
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

  it("shows 'SharePoint sync (0 of 2 copied)' and plain-language folders-only guidance when SharePoint is assigned only to Order folders (D4)", async () => {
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
              reason: "Not copied: this storage connection only creates folders, and no place to copy files has been set.",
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
              reason: "Not copied: this storage connection only creates folders, and no place to copy files has been set.",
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
    expect(screen.getByText("Storage only creates folders for this order")).toBeInTheDocument();
    const liveTable = await screen.findByRole("table", { name: "Files on this order" });
    expect(
      within(liveTable).getAllByText(
        "Not copied: this storage connection only creates folders, and no place to copy files has been set.",
      ),
    ).toHaveLength(2);
    expect(within(liveTable).getAllByText("SharePoint · Folders only")).toHaveLength(2);
    expect(within(liveTable).queryByRole("button", { name: /copy now:/iu })).toBeNull();
  });

  it("renders plain-language summary, live files table + mobile cards, plain-language reasons without egress/preset/Graph/system-of-record jargon, hidden file IDs, and wrapping monospace Folder and file name path", async () => {
    const richLiveItems: OrderLiveFileSyncItem[] = [
      {
        filePublicId: "01JD0000000000000000000061",
        fileName: "zeus-greene-statement.ogg",
        phase: "Consultation",
        connectionPublicId: spConnId,
        connectionName: "Operations SharePoint Library",
        provider: "sharepoint",
        route: "phase_files",
        role: "conversionStaging",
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
        fileName: "zeus-greene-corrupt.ogg",
        phase: "Consultation",
        connectionPublicId: spConnId,
        connectionName: "Operations SharePoint Library",
        provider: "sharepoint",
        route: "phase_files",
        role: "intakeDelivery",
        state: "failed",
        reasonCode: "AUDIO_CONVERSION_FAILED",
        reason: "Audio conversion failed, so there is no converted file to copy.",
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
        reason: "This storage location is turned off. Turn it on under Storage connections, then select Copy now.",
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
        reason: "Not copied: no storage location is set for this file.",
        updatedAt: fixedTime,
        attemptPublicId: null,
        canRetry: false,
        canCopyNow: false,
      },
      {
        filePublicId: "01JD0000000000000000000065",
        fileName: "ice-queen-outbound-blocked.pdf",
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

    const { container } = renderOrderSync({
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
    expect(within(summaryRegion).getByText("Files on this order")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("5")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("Copied")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("In progress")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("Needs attention")).toBeInTheDocument();
    expect(within(summaryRegion).getByText("4")).toBeInTheDocument();

    expect(screen.getByText("Files can't be copied to Microsoft 365 yet")).toBeInTheDocument();
    const outboundLink = screen.getByRole("link", { name: "Open Outbound connections" });
    expect(outboundLink).toHaveAttribute("href", "/admin/integrations/egress");

    const liveTableRegion = screen.getByRole("region", { name: "Files on this order table" });
    expect(liveTableRegion.className).toContain("hidden");
    expect(liveTableRegion.className).toContain("sm:block");
    const liveTable = within(liveTableRegion).getByRole("table", { name: "Files on this order" });
    expect(within(liveTable).getByRole("columnheader", { name: "Storage location" })).toBeInTheDocument();
    expect(within(liveTable).getByText("Audio before conversion")).toBeInTheDocument();
    expect(within(liveTable).getByText("Intake copy")).toBeInTheDocument();
    expect(within(liveTable).getAllByText("SharePoint · Phase files")).toHaveLength(3);
    expect(within(liveTable).getByText("No storage location set")).toBeInTheDocument();
    expect(within(liveTable).getAllByText("Waiting for audio conversion")).toHaveLength(2);
    expect(
      within(liveTable).getByText("Audio conversion failed, so there is no converted file to copy."),
    ).toBeInTheDocument();
    expect(
      within(liveTable).getByText(
        "This storage location is turned off. Turn it on under Storage connections, then select Copy now.",
      ),
    ).toBeInTheDocument();
    expect(within(liveTable).getByText("Not copied: no storage location is set for this file.")).toBeInTheDocument();
    expect(
      within(liveTable).getByText(
        "Files can't be copied to Microsoft 365 because Microsoft 365 file uploads are switched off. An administrator can turn them on in Integrations → Outbound connections. Folders can still be created.",
      ),
    ).toBeInTheDocument();

    // Raw file IDs are kept out of visible staff text when a file name exists.
    expect(screen.queryByText("01JD0000000000000000000061")).toBeNull();
    // Staff-facing copy contains no forbidden technical terms.
    const visibleCopy = container.textContent ?? "";
    expect(visibleCopy).not.toMatch(/egress/iu);
    expect(visibleCopy).not.toMatch(/preset/iu);
    expect(visibleCopy).not.toMatch(/Microsoft Graph/iu);
    expect(visibleCopy).not.toMatch(/system of record/iu);
    expect(visibleCopy).not.toMatch(/Conversion staging/iu);
    expect(visibleCopy).not.toMatch(/Target path/iu);

    const liveCardList = screen.getByRole("list", { name: "Files on this order" });
    expect(liveCardList.className).toContain("sm:hidden");
    expect(within(liveCardList).getAllByRole("listitem")).toHaveLength(5);

    const attemptTableRegion = screen.getByRole("region", { name: "Recent copy attempts table" });
    const attemptTable = within(attemptTableRegion).getByRole("table", { name: "Recent copy attempts" });
    expect(within(attemptTable).getByRole("columnheader", { name: "Folder and file name" })).toBeInTheDocument();
    expect(within(attemptTable).queryByRole("columnheader", { name: "Saved to" })).toBeNull();
    const attemptCardList = screen.getByRole("list", { name: "Recent copy attempts" });
    expect(within(attemptCardList).getAllByText("Folder and file name").length).toBeGreaterThan(0);
    expect(within(attemptCardList).queryByText("Saved to")).toBeNull();
    const pathCode = within(attemptTable).getByText(
      "customers/ZEUS-GREENE/orders/RP-A1B2-ZEUGRE-ICEQUEEN-001/phase-01-intake/intake-summary-very-long-archived-document-name.pdf",
    );
    expect(pathCode.tagName).toBe("CODE");
    expect(pathCode.className).toContain("font-mono");
    expect(pathCode.className).toContain("break-all");
    expect(pathCode.className).toContain("whitespace-normal");
  });

  it("wires unique per-row Copy now and Retry buttons, announces each action once via toast, and retains focus when Copy now transitions to in_progress", async () => {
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
            sampleLiveItems[2]!,
            copiedQueued
              ? { ...sampleLiveItems[3]!, state: "in_progress", reason: null, canCopyNow: false }
              : sampleLiveItems[3]!,
            phaseFailedItem,
          ],
        }),
      onCopyNow: () => {
        copiedQueued = true;
        return { queued: true };
      },
    });

    const liveTable = await screen.findByRole("table", { name: "Files on this order" });
    expect(screen.queryByRole("link", { name: "Open Outbound connections" })).toBeNull();

    // 1. Copy now on uncopied Route A file -> unique label with destination, single announcement, focus retained on row
    const copyNowBtn = within(liveTable).getByRole("button", {
      name: "Copy now: ice-queen-brief.docx to Operations SharePoint Library",
    });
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
    expect(await screen.findAllByText("ice-queen-brief.docx will be copied shortly.")).toHaveLength(1);
    await waitFor(() => {
      expect(
        within(liveTable).queryByRole("button", {
          name: "Copy now: ice-queen-brief.docx to Operations SharePoint Library",
        }),
      ).toBeNull();
    });
    expect(document.activeElement).not.toBe(document.body);

    // 2. Retry on deterministic failed Route B row (attemptPublicId === null) -> unique label includes destination + role
    const routeBRetryBtn = within(liveTable).getByRole("button", {
      name: "Retry: zeus-greene-intake-delivery.mp3 to Operations SharePoint Library (Intake copy)",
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
      name: "Retry: signed-schedule.pdf to Operations SharePoint Library",
    });
    await user.click(routeARetryBtn);
    await waitFor(() => {
      expect(requests).toContainEqual({
        route: "storage.copies.retryOrderFile",
        input: { orderPublicId: orderId, publicId: retryableFailedId },
      });
    });
    expect(await screen.findAllByText("signed-schedule.pdf will be copied again shortly.")).toHaveLength(1);

    const attemptTable = screen.getByRole("table", { name: "Recent copy attempts" });
    expect(within(attemptTable).getByText("Original file is no longer available")).toBeInTheDocument();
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
    expect(copyLogLink.querySelector(".lucide-external-link")).toBeNull();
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

  it("loads additional cursor pages when nextCursor is returned and renders 'Copied, checking' for written state", async () => {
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

    const table = await screen.findByRole("table", { name: "Recent copy attempts" });
    expect(within(table).queryByText("second-page-addendum.pdf")).toBeNull();

    await user.click(screen.getByRole("button", { name: /load more/i }));

    expect(await within(table).findByText("second-page-addendum.pdf")).toBeInTheDocument();
    expect(within(table).getByText("Copied, checking")).toBeInTheDocument();
    expect(requests).toContainEqual({
      route: "storage.copies.forOrder",
      input: expect.objectContaining({ orderPublicId: orderId, cursor: cursorPageTwo }),
    });
  });

  it("preserves all four f2e4f30 inactive-connection serverReason strings without em-dash overrides and displays plain-language 409 conflict messages in Couldn't start the copy", async () => {
    const user = userEvent.setup();
    renderOrderSync({
      role: "staff",
      onForOrder: () =>
        defaultPage({
          items: [],
          totals: { total: 0, synced: 0, inProgress: 0, failed: 0 },
        }),
      onLiveFiles: () =>
        defaultLiveFiles({
          summary: {
            totalFiles: 5,
            copiedFiles: 0,
            inProgressFiles: 0,
            attentionFiles: 5,
            foldersOnlyConnections: 0,
          },
          items: [
            {
              filePublicId: "01JD0000000000000000000081",
              fileName: "zeus-not-connected.pdf",
              phase: "Intake review",
              connectionPublicId: spConnId,
              connectionName: "Operations SharePoint Library",
              provider: "sharepoint",
              route: "order_files",
              role: null,
              state: "not_copied",
              reasonCode: "STORAGE_CONNECTION_NOT_CONNECTED",
              reason:
                "This storage location is not connected to Microsoft 365. Connect it under Storage connections, then select Copy now.",
              updatedAt: fixedTime,
              attemptPublicId: null,
              canRetry: false,
              canCopyNow: false,
            },
            {
              filePublicId: "01JD0000000000000000000082",
              fileName: "zeus-disabled.pdf",
              phase: "Intake review",
              connectionPublicId: spConnId,
              connectionName: "Operations SharePoint Library",
              provider: "sharepoint",
              route: "order_files",
              role: null,
              state: "not_copied",
              reasonCode: "STORAGE_CONNECTION_DISABLED",
              reason: "This storage location is turned off. Turn it on under Storage connections, then select Copy now.",
              updatedAt: fixedTime,
              attemptPublicId: null,
              canRetry: false,
              canCopyNow: false,
            },
            {
              filePublicId: "01JD0000000000000000000083",
              fileName: "zeus-unassigned.pdf",
              phase: "Intake review",
              connectionPublicId: spConnId,
              connectionName: "Operations SharePoint Library",
              provider: "sharepoint",
              route: "order_files",
              role: null,
              state: "not_copied",
              reasonCode: "STORAGE_CONNECTION_UNASSIGNED",
              reason:
                "This storage location is no longer assigned to order files. An administrator can assign one under Storage connections.",
              updatedAt: fixedTime,
              attemptPublicId: null,
              canRetry: false,
              canCopyNow: false,
            },
            {
              filePublicId: "01JD0000000000000000000084",
              fileName: "zeus-changed.pdf",
              phase: "Intake review",
              connectionPublicId: spConnId,
              connectionName: "Operations SharePoint Library",
              provider: "sharepoint",
              route: "order_files",
              role: null,
              state: "not_copied",
              reasonCode: "STORAGE_DESTINATION_CHANGED",
              reason:
                "This storage location was changed after the file was uploaded. Select Copy now to copy it to the current location.",
              updatedAt: fixedTime,
              attemptPublicId: null,
              canRetry: false,
              canCopyNow: true,
            },
          ],
        }),
      onCopyNow: () => {
        throw new Error("This file was replaced by a newer version. Reload the page to copy the current version.");
      },
    });

    const liveTable = await screen.findByRole("table", { name: "Files on this order" });
    expect(
      within(liveTable).getByText(
        "This storage location is not connected to Microsoft 365. Connect it under Storage connections, then select Copy now.",
      ),
    ).toBeInTheDocument();
    expect(
      within(liveTable).getByText(
        "This storage location is turned off. Turn it on under Storage connections, then select Copy now.",
      ),
    ).toBeInTheDocument();
    expect(
      within(liveTable).getByText(
        "This storage location is no longer assigned to order files. An administrator can assign one under Storage connections.",
      ),
    ).toBeInTheDocument();
    expect(
      within(liveTable).getByText(
        "This storage location was changed after the file was uploaded. Select Copy now to copy it to the current location.",
      ),
    ).toBeInTheDocument();

    const copyBtn = within(liveTable).getByRole("button", {
      name: "Copy now: zeus-changed.pdf to Operations SharePoint Library",
    });
    await user.click(copyBtn);

    const bannerHeading = await screen.findByText("Couldn't start the copy");
    const alertRegion = bannerHeading.closest('[role="alert"]');
    expect(alertRegion).not.toBeNull();
    expect(
      within(alertRegion as HTMLElement).getByText(
        "This file was replaced by a newer version. Reload the page to copy the current version.",
      ),
    ).toBeInTheDocument();
  });

  it("renders Removed by customer section from liveFiles with exact labels, plain text, masking, and no actions", async () => {
    renderOrderSync({
      role: "staff",
      onForOrder: () => defaultPage({ items: [], totals: { total: 0, synced: 0, inProgress: 0, failed: 0 } }),
      onLiveFiles: () => ({
        hasAssignedConnection: true,
        hasSharePoint: true,
        summary: {
          totalFiles: 0,
          copiedFiles: 0,
          inProgressFiles: 0,
          attentionFiles: 0,
          foldersOnlyConnections: 0,
        },
        items: [],
        removedByCustomer: [
          {
            filePublicId: "01JREMFILE0000000000000001",
            fileName: "zeus-removed-after-copy.pdf",
            removedAt: new Date("2026-12-08T14:00:00.000Z"),
            copyRetained: "true",
            reason: "A copy already exists in Microsoft 365. ReadyPackets never deletes cloud copies.",
          },
          {
            filePublicId: "01JREMFILE0000000000000002",
            fileName: "zeus-<script>alert(1)</script>.pdf",
            removedAt: new Date("2026-12-08T14:05:00.000Z"),
            copyRetained: "unknown",
            reason: "A copy may already exist in connected storage.",
          },
        ],
      }),
    });

    const list = await screen.findByRole("list", { name: "Removed by customer" });
    expect(list).toHaveClass("ph-no-capture");
    expect(list).toHaveAttribute("data-clarity-mask", "true");
    expect(within(list).getByText("Removed by customer after copy")).toBeInTheDocument();
    expect(within(list).getByText("Removed by customer; copy may exist")).toBeInTheDocument();
    expect(within(list).getByText("zeus-removed-after-copy.pdf")).toBeInTheDocument();
    expect(within(list).getByText("zeus-<script>alert(1)</script>.pdf")).toBeInTheDocument();
    expect(list.querySelector("script")).toBeNull();
    expect(
      within(list).getByText("A copy already exists in Microsoft 365. ReadyPackets never deletes cloud copies."),
    ).toBeInTheDocument();
    expect(
      within(list).getByText("A copy may already exist in connected storage."),
    ).toBeInTheDocument();
    // No action buttons: ReadyPackets never deletes cloud copies.
    expect(within(list).queryAllByRole("button")).toHaveLength(0);
  });
});
