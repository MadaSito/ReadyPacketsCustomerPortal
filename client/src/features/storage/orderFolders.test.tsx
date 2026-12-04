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
  HIDE_FOLDERS_LABEL,
  PLANNED_FOLDERS_NOTE,
  TEMPLATE_BASE_MISSING_ORDER_FOLDERS_TEXT,
  ROUTE_LABELS,
  SHOW_FOLDERS_LABEL,
  TEMPLATE_BASE_MISSING_TEXT,
  FOLDER_REASON_FALLBACK,
  FOLDER_REASON_TEXT,
  FOLDER_POLL_INTERVAL_MS,
  FOLDER_POLL_WINDOW_MS,
  finishedResultText,
  folderPollInterval,
  notCreatedText,
  RELOAD_LABEL,
  STILL_WORKING_TEXT,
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
  paths: ["customers/RPCUS-A1B2CJJG5/orders/RP-000123", "customers/RPCUS-A1B2CJJG5/orders/RP-000123/Stage One", "customers/RPCUS-A1B2CJJG5/orders/RP-000123/Stage One/Notes"] as string[] | null,
  templateBase: "ok",
  ...overrides,
});

const ALL_STATES: OrderFolderSetView[] = [
  row({}),
  row({ connectionPublicId: "01JD0000000000000000000022", name: "Zeus Greene OneDrive", kind: "onedrive", route: "phase_files", state: "pending", reasonCode: "PROVIDER_RETRY", folderCount: 4, updatedAt: at }),
  row({ connectionPublicId: "01JD0000000000000000000023", name: "Originals", route: "phase_files", state: "failed", reasonCode: "PROVIDER_FAILED", folderCount: 0, skippedInvalid: 2 }),
  row({ connectionPublicId: "01JD0000000000000000000024", name: "Intake delivery", route: "phase_files", state: "blocked", reasonCode: "DESTINATION_INACTIVE", folderCount: 0 }),
  row({ connectionPublicId: "01JD0000000000000000000025", name: "Existing order library", state: "pending", folderCount: 3, updatedAt: null }),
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
    expect(rows).toHaveLength(5);
    const [created, pending, failed, blocked, fresh] = rows as [HTMLElement, HTMLElement, HTMLElement, HTMLElement, HTMLElement];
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
    expect(within(pending).getByText(FOLDER_REASON_TEXT.PROVIDER_RETRY!)).toBeInTheDocument();
    // Pending with no attempt yet (an order saved before this feature): plain words, not "Waiting to create".
    expect(within(fresh).getByText("Not created yet")).toBeInTheDocument();
    expect(within(fresh).queryByText("Waiting to create")).toBeNull();
    expect(within(fresh).getByText(notCreatedText(true))).toBeInTheDocument();
    expect(within(fresh).getByText("Not yet")).toBeInTheDocument();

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

  it("read-only users get the not-created line without the button hint", () => {
    renderPanel({ canManage: false, items: [ALL_STATES[4]!] });
    expect(within(section()).getByText(notCreatedText(false))).toBeInTheDocument();
    expect(notCreatedText(false)).not.toMatch(/Create folders now/);
  });

  it("polling: bounded window, never for untouched or stale pending rows, never after a read error", () => {
    const now = Date.parse(at);
    const fresh = [{ state: "pending" as const, updatedAt: null }];
    const recent = [{ state: "pending" as const, updatedAt: new Date(now - 30_000).toISOString() }];
    const stale = [{ state: "pending" as const, updatedAt: new Date(now - FOLDER_POLL_WINDOW_MS - 1).toISOString() }];
    const done = [{ state: "failed" as const, updatedAt: at }];
    expect(folderPollInterval({ status: "success", items: fresh }, null, now)).toBe(false);
    expect(folderPollInterval({ status: "success", items: stale }, null, now)).toBe(false);
    expect(folderPollInterval({ status: "success", items: recent }, null, now)).toBe(FOLDER_POLL_INTERVAL_MS);
    expect(folderPollInterval({ status: "success", items: fresh }, now + 1_000, now)).toBe(FOLDER_POLL_INTERVAL_MS);
    expect(folderPollInterval({ status: "success", items: fresh }, now - 1, now)).toBe(false);
    expect(folderPollInterval({ status: "success", items: done }, now + 60_000, now)).toBe(false);
    expect(folderPollInterval({ status: "error", items: recent }, now + 60_000, now)).toBe(false);
    expect(folderPollInterval({ status: "success", items: undefined }, now + 60_000, now)).toBe(false);
  });

  it("finished line counts the final states", () => {
    expect(finishedResultText([{ state: "failed" }])).toBe("Folder creation finished: 1 destination could not create.");
    expect(finishedResultText([{ state: "created" }, { state: "created" }, { state: "blocked" }])).toBe(
      "Folder creation finished: 2 destinations ready, 1 destination is blocked.",
    );
  });

  it("result texts", () => {
    expect(ensureResultText({ queued: true, destinations: 1 })).toBe("Folder creation started for 1 destination. This list updates when it finishes.");
    expect(ensureResultText({ queued: true, destinations: 3 })).toMatch(/for 3 destinations/);
    expect(ensureResultText({ queued: false, destinations: 0 })).toBe("Nothing to create: no Microsoft 365 destination applies to this order.");
  });

  it("wraps from 320 px: no fixed widths, long names break, rows stack below the xs breakpoint", () => {
    renderPanel({ items: [row({ name: "Ice-Queen-SharePoint-library-with-a-very-long-unbroken-destination-name-0001" })] });
    const item = within(section()).getAllByRole("listitem")[0]!;
    expect(within(item).getByText(/very-long-unbroken/, { selector: "p" }).className).toContain("break-words");
    expect(item.querySelector("dl")?.className).toContain("grid-cols-1");
    expect(section().className).toContain("min-w-0");
    expect(section().innerHTML).not.toMatch(/w-\[\d|min-w-\[\d|overflow-x-auto/);
  });

  it("increment 13: Show folders is a real disclosure per destination; paths are listed in order and wrap", async () => {
    const user = userEvent.setup();
    const longPath = `customers/RPCUS-A1B2CJJG5/orders/RP-000123/${"Ice-Queen-unbroken-folder-name-".repeat(3)}end`;
    renderPanel({
      items: [
        row({}),
        row({ connectionPublicId: "01JD0000000000000000000026", name: "Zeus Greene OneDrive", kind: "onedrive", route: "order_folders", paths: [longPath] }),
        row({ connectionPublicId: "01JD0000000000000000000027", name: "No folders yet", paths: [] }),
      ],
    });
    const [first, second, third] = within(within(section()).getByRole("list", { name: "Microsoft 365 destinations" })).getAllByRole("listitem") as [HTMLElement, HTMLElement, HTMLElement];
    const toggle = within(first).getByRole("button", { name: `${SHOW_FOLDERS_LABEL} (3) for Ice Queen SharePoint library` });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.className).toContain("min-h-11");
    expect(within(first).queryByRole("list")).toBeNull();
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAccessibleName(`${HIDE_FOLDERS_LABEL} (3) for Ice Queen SharePoint library`);
    const list = within(first).getByRole("list", { name: "Planned folders for Ice Queen SharePoint library" });
    expect(toggle).toHaveAttribute("aria-controls", list.parentElement?.id);
    expect(list.parentElement?.id).toBeTruthy();
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "customers/RPCUS-A1B2CJJG5/orders/RP-000123",
      "customers/RPCUS-A1B2CJJG5/orders/RP-000123/Stage One",
      "customers/RPCUS-A1B2CJJG5/orders/RP-000123/Stage One/Notes",
    ]);
    await user.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(first).queryByRole("list")).toBeNull();
    // Each disclosure is independent; long paths wrap anywhere.
    await user.click(within(second).getByRole("button", { name: /Show planned folders \(1\) for Zeus Greene OneDrive/ }));
    const item = within(within(second).getByRole("list", { name: "Planned folders for Zeus Greene OneDrive" })).getByRole("listitem");
    expect(item.className).toMatch(/overflow-wrap:anywhere/);
    expect(item.className).toContain("break-words");
    expect(within(first).getByRole("button", { name: /^Show planned folders/ })).toHaveAttribute("aria-expanded", "false");
    // Planned, not confirmed; masked for session tools.
    expect(within(second).getByText(PLANNED_FOLDERS_NOTE)).toBeInTheDocument();
    const masked = within(second).getByRole("list", { name: "Planned folders for Zeus Greene OneDrive" });
    expect(masked).toHaveAttribute("data-clarity-mask", "true");
    expect(masked.className).toContain("ph-no-capture");
    // No paths: no disclosure.
    expect(within(third).queryByRole("button", { name: /folders/ })).toBeNull();
    expect(section().innerHTML).not.toMatch(/w-\[\d|min-w-\[\d|overflow-x-auto/);
    expect(item.className).not.toContain("nowrap");
    await expectNoAxeViolations();
  });

  it("increment 13 A3: a path that is too long has a plain reason", () => {
    expect(folderReasonText({ state: "failed", reasonCode: "PROVIDER_PATH_TOO_LONG" })).toBe(FOLDER_REASON_TEXT.PROVIDER_PATH_TOO_LONG);
    expect(FOLDER_REASON_TEXT.PROVIDER_PATH_TOO_LONG).toMatch(/too long/);
  });

  it("increment 13 A2: paths null (no storage.manage) renders no disclosure at all", () => {
    renderPanel({ items: [row({ paths: null }), row({ connectionPublicId: "01JD0000000000000000000031", name: "Zeus Greene OneDrive", route: "order_folders", paths: null })] });
    expect(within(section()).queryByRole("button", { name: /planned folders/i })).toBeNull();
    expect(section().querySelector("[data-rp-order-folder-paths]")).toBeNull();
    expect(section().textContent).not.toMatch(/RPCUS-A1B2CJJG5/);
  });

  it("increment 13 A2: on an order-folders-only destination a missing order folder means nothing is created there", () => {
    renderPanel({ items: [row({ route: "order_folders", templateBase: "missing" })] });
    expect(screen.getByText(TEMPLATE_BASE_MISSING_ORDER_FOLDERS_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(TEMPLATE_BASE_MISSING_TEXT)).toBeNull();
  });

  it("increment 13: order_folders route label and the skipped-defaults sentence when templateBase is missing", () => {
    renderPanel({
      items: [
        row({ route: "order_folders" }),
        row({ connectionPublicId: "01JD0000000000000000000028", name: "Ice Queen archive", templateBase: "missing" }),
        row({ connectionPublicId: "01JD0000000000000000000029", name: "Phase library", route: "phase_files", templateBase: "not_applicable" }),
      ],
    });
    const [extra, missing, notApplicable] = within(within(section()).getByRole("list", { name: "Microsoft 365 destinations" })).getAllByRole("listitem") as [HTMLElement, HTMLElement, HTMLElement];
    expect(ROUTE_LABELS.order_folders).toMatch(/^Order folders only/);
    expect(within(extra).getByText(ROUTE_LABELS.order_folders)).toBeInTheDocument();
    expect(extra.querySelector("[data-rp-order-folder-template-missing]")).toBeNull();
    expect(within(missing).getByText(TEMPLATE_BASE_MISSING_TEXT)).toBeInTheDocument();
    expect(TEMPLATE_BASE_MISSING_TEXT).toMatch(/default folders were skipped/);
    expect(notApplicable.querySelector("[data-rp-order-folder-template-missing]")).toBeNull();
  });

  for (const theme of ["light", "dark"] as const) {
    it(`axe: increment 13 rows with the folder list open, order folders only and skipped defaults (${theme})`, async () => {
      const user = userEvent.setup();
      renderPanel({ items: [row({ route: "order_folders" }), row({ connectionPublicId: "01JD0000000000000000000030", name: "Ice Queen archive", templateBase: "missing" })] }, theme);
      for (const button of screen.getAllByRole("button", { name: /^Show planned folders/ })) await user.click(button);
      expect(screen.getAllByRole("list", { name: /^Planned folders for/ })).toHaveLength(2);
      await expectNoAxeViolations();
    });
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
  function renderSection(options: { pollWindowMs?: number; items?: OrderFolderSetView[] | ((call: number) => OrderFolderSetView[]); ensure?: () => { queued: boolean; destinations: number }; ensureFails?: boolean; canManage?: boolean }) {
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
                if (route === "storage.orderFolders.forOrder") {
                  const call = requests.filter((r) => r === route).length;
                  const items = typeof options.items === "function" ? options.items(call) : (options.items ?? ALL_STATES);
                  return { result: { data: superjson.serialize({ items }) } };
                }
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
        <OrderFoldersSection orderId={ORDER} canManage={options.canManage ?? true} {...(options.pollWindowMs ? { pollWindowMs: options.pollWindowMs } : {})} />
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

  it("never-attempted rows do not poll by themselves", async () => {
    const { requests } = renderSection({ items: [ALL_STATES[4]!] });
    expect(await screen.findByText("Not created yet")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, FOLDER_POLL_INTERVAL_MS + 800));
    expect(requests.filter((route) => route === "storage.orderFolders.forOrder")).toHaveLength(1);
  }, 15_000);

  it("after Create folders now the started line is replaced by the final state, then polling stops", async () => {
    const user = userEvent.setup();
    const fresh = row({ state: "pending", updatedAt: null });
    const { requests } = renderSection({
      items: (call) => (call <= 1 ? [fresh] : call === 2 ? [row({ state: "pending", updatedAt: new Date().toISOString() })] : [row({ state: "failed", reasonCode: "PROVIDER_FAILED" })]),
      ensure: () => ({ queued: true, destinations: 1 }),
    });
    await user.click(await screen.findByRole("button", { name: CREATE_FOLDERS_LABEL }));
    const status = () => document.querySelector("[data-rp-order-folders-status]");
    await waitFor(() => expect(status()).toHaveTextContent("Folder creation started for 1 destination. This list updates when it finishes."));
    await waitFor(() => expect(status()).toHaveTextContent("Folder creation finished: 1 destination could not create."), { timeout: 9_000 });
    expect(status()).not.toHaveTextContent(/started/);
    expect(status()).toHaveAttribute("role", "status");
    expect(screen.getByText("Could not create")).toBeInTheDocument();
    const settled = requests.filter((route) => route === "storage.orderFolders.forOrder").length;
    await new Promise((resolve) => setTimeout(resolve, FOLDER_POLL_INTERVAL_MS + 800));
    expect(requests.filter((route) => route === "storage.orderFolders.forOrder")).toHaveLength(settled);
  }, 25_000);

  it("when the refresh window ends with a destination still pending, the started line becomes Still working with Reload", async () => {
    const user = userEvent.setup();
    const { requests } = renderSection({
      pollWindowMs: 1_500,
      items: (call) => (call <= 1 ? [row({ state: "pending", updatedAt: null })] : call === 2 ? [row({ state: "pending", updatedAt: "2026-01-01T00:00:00.000Z" })] : [row({})]),
      ensure: () => ({ queued: true, destinations: 1 }),
    });
    await user.click(await screen.findByRole("button", { name: CREATE_FOLDERS_LABEL }));
    const status = () => document.querySelector("[data-rp-order-folders-status]");
    await waitFor(() => expect(status()).toHaveTextContent(/Folder creation started for 1 destination/));
    await waitFor(() => expect(status()).toHaveTextContent(STILL_WORKING_TEXT), { timeout: 4_000 });
    expect(status()).not.toHaveTextContent(/started/);
    const reload = screen.getByRole("button", { name: RELOAD_LABEL });
    expect(reload.className).toContain("min-h-11");
    const before = requests.filter((route) => route === "storage.orderFolders.forOrder").length;
    await user.click(reload);
    await waitFor(() => expect(requests.filter((route) => route === "storage.orderFolders.forOrder").length).toBeGreaterThan(before));
    // Reload restarts the window and reads the list again; once nothing is pending the final state replaces the line.
    await waitFor(() => expect(status()).toHaveTextContent(/Folder creation finished: 1 destination ready/), { timeout: 4_000 });
    expect(screen.queryByRole("button", { name: RELOAD_LABEL })).toBeNull();
  }, 20_000);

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
