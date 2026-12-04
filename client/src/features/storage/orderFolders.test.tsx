import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { describe, expect, it, vi } from "vitest";
import { TRPCProvider } from "@/lib/trpc";
import { ThemeProvider } from "@/ui/theme";
import { createTestQueryClient, expectNoAxeViolations, renderUi } from "@/ui/testing";
import type { AppRouter } from "@server/trpc/root";
import {
  CREATE_FOLDERS_LABEL,
  FOLDER_REASON_FALLBACK,
  FOLDER_REASON_TEXT,
  OrderFoldersPanel,
  OrderFoldersSection,
  ensureResultText,
  folderReasonText,
  type OrderFolderSetView,
  type OrderFoldersPanelProps,
} from "./OrderFoldersSection";

const ORDER = "01JD0000000000000000000010";
const at = "2026-12-04T08:15:00.000Z";

const row = (overrides: Partial<OrderFolderSetView>): OrderFolderSetView => ({
  connectionPublicId: "01JD0000000000000000000021",
  name: "Ice Queen SharePoint library",
  kind: "sharepoint",
  route: "order_files",
  state: "created",
  reasonCode: null,
  folderCount: 6,
  skippedInvalid: 0,
  updatedAt: at,
  ...overrides,
});

const ALL_STATES: OrderFolderSetView[] = [
  row({}),
  row({ connectionPublicId: "01JD0000000000000000000022", name: "Zeus Greene OneDrive", kind: "onedrive", route: "phase_files", state: "pending", folderCount: 4, updatedAt: null }),
  row({ connectionPublicId: "01JD0000000000000000000023", name: "Originals", route: "phase_files", state: "failed", reasonCode: "PROVIDER_FAILED", folderCount: 0, skippedInvalid: 2 }),
  row({ connectionPublicId: "01JD0000000000000000000024", name: "Intake delivery", route: "phase_files", state: "blocked", reasonCode: "DESTINATION_INACTIVE", folderCount: 0 }),
];

function renderPanel(props: Partial<OrderFoldersPanelProps> = {}, theme: "light" | "dark" = "light") {
  return renderUi(
    <ThemeProvider initial={theme}>
      <main>
        <h1>Order RP-JJG5-ZEUGRE-ICEQUE-001</h1>
        <h2>SharePoint sync</h2>
        <OrderFoldersPanel items={ALL_STATES} canManage {...props} />
      </main>
    </ThemeProvider>,
  );
}

const section = () => screen.getByRole("region", { name: /Folders in Microsoft 365/ });

describe("increment 11 D4: Folders in Microsoft 365 (panel)", () => {
  it("one row per destination with name, route in plain words, state as text, folder count, reason and last update", () => {
    renderPanel();
    const rows = within(within(section()).getByRole("list", { name: "Microsoft 365 destinations" })).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    const [created, pending, failed, blocked] = rows as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
    expect(within(created).getByText("Ice Queen SharePoint library")).toBeInTheDocument();
    expect(within(created).getByText("SharePoint")).toBeInTheDocument();
    expect(within(created).getByText("Folders ready")).toBeInTheDocument();
    expect(within(created).getByText(/^Order files: every file of this order/)).toBeInTheDocument();
    expect(within(created).getByText("6 folders")).toBeInTheDocument();
    expect(within(created).getByText((_, el) => el?.tagName === "TIME")).toHaveAttribute("dateTime", at);
    expect(created.querySelector("[data-rp-order-folder-reason]")).toBeNull();

    expect(within(pending).getByText("Waiting to create")).toBeInTheDocument();
    expect(within(pending).getByText("OneDrive for Business")).toBeInTheDocument();
    expect(within(pending).getByText(/^Phase file sync:/)).toBeInTheDocument();
    expect(within(pending).getByText("Not yet")).toBeInTheDocument();

    expect(within(failed).getByText("Could not create")).toBeInTheDocument();
    expect(within(failed).getByText(FOLDER_REASON_TEXT.PROVIDER_FAILED!)).toBeInTheDocument();
    expect(within(failed).getByText(/0 folders; 2 folders were left out because the folder setting is not valid/)).toBeInTheDocument();

    expect(within(blocked).getByText("Blocked")).toBeInTheDocument();
    expect(within(blocked).getByText(FOLDER_REASON_TEXT.DESTINATION_INACTIVE!)).toBeInTheDocument();
    // State is never colour alone: every badge has an icon and text.
    for (const item of rows) expect(item.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(section().textContent).not.toMatch(/ledger|plan hash|reason code|PROVIDER_|DESTINATION_/i);
  });

  it("reason texts: every fixed code is plain language; unknown codes on a failure get the generic line", () => {
    for (const text of Object.values(FOLDER_REASON_TEXT)) expect(text).not.toMatch(/[A-Z]{2,}_[A-Z]/);
    expect(folderReasonText({ state: "failed", reasonCode: "SOMETHING_NEW" })).toBe(FOLDER_REASON_FALLBACK);
    expect(folderReasonText({ state: "failed", reasonCode: "constructor" })).toBe(FOLDER_REASON_FALLBACK);
    expect(folderReasonText({ state: "created", reasonCode: null })).toBeNull();
    expect(folderReasonText({ state: "pending", reasonCode: "PROVIDER_RETRY" })).toBe(FOLDER_REASON_TEXT.PROVIDER_RETRY);
  });

  it("empty state when no Microsoft 365 destination applies, and no button", () => {
    renderPanel({ items: [] });
    expect(within(section()).getByText(/No Microsoft 365 destination applies to this order/)).toBeInTheDocument();
    expect(within(section()).queryByRole("button", { name: CREATE_FOLDERS_LABEL })).toBeNull();
  });

  it("loading and load error states", async () => {
    const user = userEvent.setup();
    const onRetryLoad = vi.fn();
    const { unmount } = renderPanel({ items: undefined, loading: true });
    expect(within(section()).getByRole("status", { name: "Loading Microsoft 365 folders" })).toBeInTheDocument();
    unmount();
    renderPanel({ items: undefined, loadError: "Please try again in a moment.", onRetryLoad });
    expect(within(section()).getByRole("alert")).toHaveTextContent("Folder information could not be loaded. Please try again in a moment.");
    await user.click(within(section()).getByRole("button", { name: "Try again" }));
    expect(onRetryLoad).toHaveBeenCalledOnce();
  });

  it("Create folders now: only with files.manage, 44 px, keyboard reachable, pending state, status and error wiring", async () => {
    const user = userEvent.setup();
    const onEnsure = vi.fn();
    const { unmount } = renderPanel({ canManage: false });
    expect(within(section()).queryByRole("button", { name: CREATE_FOLDERS_LABEL })).toBeNull();
    unmount();

    const view = renderPanel({ onEnsure });
    const button = within(section()).getByRole("button", { name: CREATE_FOLDERS_LABEL });
    expect(button.className).toContain("min-h-11");
    await user.tab();
    while (document.activeElement !== button && document.activeElement !== document.body) await user.tab();
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onEnsure).toHaveBeenCalledOnce();

    view.rerender(
      <ThemeProvider initial="light">
        <main>
          <OrderFoldersPanel items={ALL_STATES} canManage ensuring onEnsure={onEnsure} />
        </main>
      </ThemeProvider>,
    );
    expect(within(section()).getByRole("button", { name: CREATE_FOLDERS_LABEL })).toBeDisabled();
    expect(within(section()).getByRole("status")).toHaveTextContent("Starting folder creation…");

    view.rerender(
      <ThemeProvider initial="light">
        <main>
          <OrderFoldersPanel items={ALL_STATES} canManage onEnsure={onEnsure} ensureError="Too many requests. Please wait a moment and try again." />
        </main>
      </ThemeProvider>,
    );
    const again = within(section()).getByRole("button", { name: CREATE_FOLDERS_LABEL });
    expect(again).toHaveAccessibleDescription("Too many requests. Please wait a moment and try again.");
  });

  it("result texts", () => {
    expect(ensureResultText({ queued: true, destinations: 1 })).toBe("Folder creation started for 1 destination. This list updates when it finishes.");
    expect(ensureResultText({ queued: true, destinations: 3 })).toMatch(/for 3 destinations/);
    expect(ensureResultText({ queued: false, destinations: 0 })).toBe("Nothing to create: no Microsoft 365 destination applies to this order.");
  });

  it("wraps from 320 px: no fixed widths, long names break, rows stack below the xs breakpoint", () => {
    renderPanel({ items: [row({ name: "Ice-Queen-SharePoint-library-with-a-very-long-unbroken-destination-name-0001" })] });
    const item = within(section()).getAllByRole("listitem")[0]!;
    expect(within(item).getByText(/very-long-unbroken/).className).toContain("break-words");
    expect(item.querySelector("dl")?.className).toContain("grid-cols-1");
    expect(section().className).toContain("min-w-0");
    expect(section().innerHTML).not.toMatch(/w-\[\d|min-w-\[\d|overflow-x-auto/);
  });

  for (const theme of ["light", "dark"] as const) {
    for (const [name, props] of [
      ["all states with the button", {}],
      ["empty", { items: [] }],
      ["loading", { items: undefined, loading: true }],
      ["load error", { items: undefined, loadError: "Please try again." }],
      ["after a result", { ensureResult: ensureResultText({ queued: true, destinations: 2 }) }],
      ["with an error", { ensureError: "Too many requests." }],
      ["read only", { canManage: false }],
    ] as const) {
      it(`axe: ${name} (${theme})`, async () => {
        renderPanel(props as Partial<OrderFoldersPanelProps>, theme);
        await expectNoAxeViolations();
      });
    }
  }
});

describe("increment 11 D4: OrderFoldersSection (tRPC)", () => {
  function renderSection(options: { items?: OrderFolderSetView[]; ensure?: () => { queued: boolean; destinations: number }; ensureFails?: boolean; canManage?: boolean }) {
    const queryClient = createTestQueryClient();
    const requests: string[] = [];
    const trpcClient = createTRPCClient<AppRouter>({
      links: [
        httpBatchLink({
          url: "https://portal.example.test/rpc",
          transformer: superjson,
          fetch: async (request) => {
            const url = new URL(typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url);
            const routes = url.pathname.slice("/rpc/".length).split(",");
            return Response.json(
              routes.map((route) => {
                requests.push(route);
                if (route === "storage.orderFolders.forOrder") return { result: { data: superjson.serialize({ items: options.items ?? ALL_STATES }) } };
                if (route === "storage.orderFolders.ensureNow") {
                  if (options.ensureFails)
                    return { error: superjson.serialize({ message: "Too many requests. Please wait a moment and try again.", code: -32029, data: { code: "TOO_MANY_REQUESTS", httpStatus: 429 } }) };
                  return { result: { data: superjson.serialize(options.ensure?.() ?? { queued: true, destinations: 2 }) } };
                }
                throw new Error(`Unexpected synthetic tRPC request: ${route}`);
              }),
            );
          },
        }),
      ],
    });
    renderUi(
      <main>
        <OrderFoldersSection orderId={ORDER} canManage={options.canManage ?? true} />
      </main>,
      {
        queryClient,
        wrapper: (tree) => (
          <TRPCProvider queryClient={queryClient} trpcClient={trpcClient}>
            {tree}
          </TRPCProvider>
        ),
      },
    );
    return { requests };
  }

  it("loads the destinations and announces the result of Create folders now", async () => {
    const user = userEvent.setup();
    const { requests } = renderSection({});
    expect(await screen.findByText("Ice Queen SharePoint library")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: CREATE_FOLDERS_LABEL }));
    await waitFor(() => expect(screen.getByText(/Folder creation started for 2 destinations/)).toBeInTheDocument());
    expect(screen.getByText(/Folder creation started/).closest("[role=status]")).not.toBeNull();
    expect(requests).toContain("storage.orderFolders.ensureNow");
    await waitFor(() => expect(requests.filter((route) => route === "storage.orderFolders.forOrder").length).toBeGreaterThanOrEqual(2));
  });

  it("an error from Create folders now is shown and tied to the button", async () => {
    const user = userEvent.setup();
    renderSection({ ensureFails: true });
    await user.click(await screen.findByRole("button", { name: CREATE_FOLDERS_LABEL }));
    const button = screen.getByRole("button", { name: CREATE_FOLDERS_LABEL });
    await waitFor(() => expect(button.getAttribute("aria-describedby")).toBeTruthy());
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toMatch(/\S/);
  });

  it("users without files.manage never see the button", async () => {
    renderSection({ canManage: false });
    expect(await screen.findByText("Ice Queen SharePoint library")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: CREATE_FOLDERS_LABEL })).toBeNull();
  });
});
