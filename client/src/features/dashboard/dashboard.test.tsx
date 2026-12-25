import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardWidget } from "@/lib/routes";
import type { MeResult } from "@/lib/authApi";
import type * as registryModule from "@/app/registry";
import type * as trpcModule from "@/lib/trpc";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import { requiredActionsFor } from "./components/RequiredActions";
import { gridSpans, packRows, WidgetGrid, widgetsFor } from "./components/WidgetGrid";
import ConsoleOverviewPage from "./pages/ConsoleOverviewPage";
import CustomerHomePage, { greeting } from "./pages/CustomerHomePage";

// Other features register customer widgets; this suite covers CustomerHomePage directly while widget filtering
// itself is covered by the widgetsFor tests.
vi.mock("@/app/registry", async (original) => ({ ...(await original<typeof registryModule>()), WIDGETS: [] }));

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
    infiniteQueryOptions: (input: unknown, opts: Record<string, unknown> = {}) => ({
      queryKey: [key, input, "infinite"],
      queryFn: ({ pageParam }: { pageParam: unknown }) => run({ ...(input as object), cursor: pageParam ?? undefined }),
      initialPageParam: null,
      ...opts,
    }),
    mutationOptions: (opts: Record<string, unknown> = {}) => ({ mutationFn: run, ...opts }),
    queryKey: (input?: unknown) => (input === undefined ? [key] : [key, input]),
    pathKey: () => [key],
  };
  return new Proxy(api, {
    get(target, prop) {
      if (typeof prop === "string" && prop in target) return target[prop as keyof typeof target];
      if (typeof prop === "symbol") return undefined;
      return proxy([...path, prop]);
    },
  });
}

vi.mock("@/lib/trpc", async (original) => ({
  ...(await original<typeof trpcModule>()),
  useTRPC: () => proxy([]),
}));

const me = (role: "customer" | "staff" | "admin"): MeResult => ({
  user: { publicId: "u1", role, name: "Avery Example", email: "a@example.test", status: "active" },
  state: "full",
  pendingSteps: [],
  nextStep: null,
});
const stub = () => null;
const w = (key: string, area: "customer" | "console", access: DashboardWidget["access"], order: number): DashboardWidget => ({ key, area, access, order, span: 6, component: stub });

const EMPTY_SUMMARY = {
  activeCount: 0,
  completedCount: 0,
  needsAttentionCount: 0,
  capped: false,
  upNext: null,
};

const DASHBOARD_ALLOWED_PROCEDURES = new Set([
  "orders.dashboardSummary",
  "orders.list",
  "engagement.messages.unreadSummary",
  "engagement.messages.threads",
  "engagement.tickets.openSummary",
]);

function setEmptyHandlers() {
  handlers.set("orders.dashboardSummary", () => EMPTY_SUMMARY);
  handlers.set("orders.list", () => ({ items: [], nextCursor: null }));
  handlers.set("engagement.messages.unreadSummary", () => ({ totalUnread: 0, byOrder: {} }));
  handlers.set("engagement.messages.threads", () => ({ items: [], nextCursor: null }));
  handlers.set("engagement.tickets.openSummary", () => ({ openCount: 0, awaitingCustomerCount: 0 }));
}

describe("dashboard", () => {
  beforeEach(() => {
    handlers.clear();
    calls.length = 0;
    setEmptyHandlers();
  });

  it("filters widgets by area and role and sorts by order", () => {
    const all = [w("b", "console", "admin", 2), w("a", "console", "staff", 1), w("c", "customer", "customer", 0)];
    expect(widgetsFor(all, "console", "staff").map((x) => x.key)).toEqual(["a"]);
    expect(widgetsFor(all, "console", "admin").map((x) => x.key)).toEqual(["a", "b"]);
    expect(widgetsFor(all, "customer", "customer").map((x) => x.key)).toEqual(["c"]);
  });

  it("hides widgets whose capability the role does not hold", () => {
    const all = [{ ...w("siem", "console", "staff", 1), capability: "siem.read" as const }, w("open", "console", "staff", 2)];
    expect(widgetsFor(all, "console", "staff").map((x) => x.key)).toEqual(["open"]);
    expect(widgetsFor(all, "console", "admin").map((x) => x.key)).toEqual(["siem", "open"]);
  });

  it("derives required actions from assurance state", () => {
    const base = { mfaEnrolled: true, recoveryCodesAcknowledged: true, totpEnrolled: true };
    expect(requiredActionsFor({ ...base, passkeyCount: 1, recoveryCodesRemaining: 10 })).toEqual([]);
    expect(requiredActionsFor({ ...base, passkeyCount: 0, recoveryCodesRemaining: 2 }).map((a) => a.key)).toEqual(["recovery-low", "passkey"]);
  });

  it("greets by time of day", () => {
    expect(greeting(new Date(2026, 0, 1, 8))).toBe("Good morning");
    expect(greeting(new Date(2026, 0, 1, 14))).toBe("Good afternoon");
    expect(greeting(new Date(2026, 0, 1, 20))).toBe("Good evening");
  });

  it("customer home welcomes the user, shows the first-order guide when empty, and has no axe violations", async () => {
    const api = fakeAuthApi({ me: async () => me("customer"), assuranceState: async () => ({ mfaEnrolled: true, recoveryCodesAcknowledged: true, totpEnrolled: true, passkeyCount: 0, recoveryCodesRemaining: 10 }) });
    const { container } = renderUi(<CustomerHomePage />, { api });
    expect(await screen.findByRole("heading", { level: 1, name: /, avery$/i })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: /first order/i })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: /add a passkey/i })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("07.1 D4: staff and admins see a for-a-customer guide pointing to the console new-order flow and staff inbox", async () => {
    for (const role of ["staff", "admin"] as const) {
      calls.length = 0;
      const api = fakeAuthApi({ me: async () => me(role), assuranceState: async () => ({ mfaEnrolled: true, recoveryCodesAcknowledged: true, totpEnrolled: true, passkeyCount: 1, recoveryCodesRemaining: 10 }) });
      const { container, unmount } = renderUi(<CustomerHomePage />, { api });
      expect(await screen.findByRole("heading", { name: "Orders are placed for a customer" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: /first order/i })).toBeNull();
      expect(screen.getByRole("link", { name: "New order for a customer" })).toHaveAttribute("href", "/admin/orders?new=1");
      expect(screen.getByRole("link", { name: "Open staff inbox" })).toHaveAttribute("href", "/admin/messages");
      expect(screen.getByRole("link", { name: "Go to orders" })).toHaveAttribute("href", "/orders");
      // L-28n: zero calls to engagement.messages.* for staff viewers.
      expect(calls.filter((c) => c.path.startsWith("engagement.messages."))).toEqual([]);
      await expectNoAxeViolations(container);
      unmount();
    }
  });

  it("Increment 28: renders 4 KPI tiles (including capped 500+), recent order cards, Up next, Recent messages, request allowlist (E7), and passes axe", async () => {
    const now = new Date("2026-12-25T10:00:00.000Z");
    handlers.set("orders.dashboardSummary", () => ({
      activeCount: 512,
      completedCount: 14,
      needsAttentionCount: 500,
      capped: true,
      upNext: {
        publicId: "ord_upnext",
        reference: "RP-A1B2-ZEUGRE-ALP-001",
        projectName: "Zeus Greene Alpha",
        phaseLabel: "Document upload",
        customerOrderAction: "continue",
        updatedAt: now,
      },
    }));
    handlers.set("orders.list", () => ({
      items: [
        {
          publicId: "ord_upnext",
          reference: "RP-A1B2-ZEUGRE-ALP-001",
          projectName: "Zeus Greene Alpha",
          statusLabel: "Awaiting customer",
          statusTone: "warning",
          statusColor: null,
          lockState: "none",
          accessRole: "owner",
          updatedAt: now,
          totalMinor: 15000,
          currency: "USD",
          progressPercent: 40,
          phaseLabel: "Document upload",
          phaseIndex: 2,
          phaseTotal: 5,
          progressCanceled: false,
          customerOrderAction: "continue",
        },
        {
          publicId: "ord_legacy",
          reference: "RP-A1B2-ZEUGRE-LEG-002",
          projectName: "Legacy Derived Order",
          statusLabel: "Completed",
          statusTone: "success",
          statusColor: null,
          lockState: "none",
          accessRole: "owner",
          updatedAt: now,
          totalMinor: 10000,
          currency: "USD",
          progressPercent: null,
          phaseLabel: null,
          phaseIndex: null,
          phaseTotal: null,
          progressCanceled: false,
          customerOrderAction: "view",
        },
      ],
      nextCursor: null,
    }));
    handlers.set("engagement.messages.unreadSummary", () => ({ totalUnread: 3, byOrder: { ord_upnext: 3 } }));
    handlers.set("engagement.messages.threads", () => ({
      items: [
        {
          orderPublicId: "ord_upnext",
          orderReference: "RP-A1B2-ZEUGRE-ALP-001",
          projectName: "Zeus Greene Alpha",
          lastMessagePreview: "Please upload <script>alert(1)</script> your signed form.",
          lastAuthorRole: "staff",
          unreadCount: 3,
          lastMessageAt: now,
        },
      ],
      nextCursor: null,
    }));
    handlers.set("engagement.tickets.openSummary", () => ({ openCount: 1, awaitingCustomerCount: 0 }));

    const api = fakeAuthApi({ me: async () => me("customer"), assuranceState: async () => ({ mfaEnrolled: true, recoveryCodesAcknowledged: true, totpEnrolled: true, passkeyCount: 1, recoveryCodesRemaining: 10 }) });
    const { container } = renderUi(<CustomerHomePage />, { api });

    expect(await screen.findByText("512")).toBeInTheDocument();
    expect(screen.getByText("500+")).toBeInTheDocument();
    expect(screen.getByText("14")).toBeInTheDocument();
    expect(await screen.findByText("3")).toBeInTheDocument();

    expect(screen.getByRole("link", { name: /needs your attention/i })).toHaveAttribute("href", "/orders?bucket=needs_attention");
    expect(screen.getByRole("link", { name: /^Active orders/i })).toHaveAttribute("href", "/orders?bucket=active");
    expect(screen.getByRole("link", { name: /completed orders/i })).toHaveAttribute("href", "/orders?bucket=completed");
    expect(screen.getByRole("link", { name: /unread messages/i })).toHaveAttribute("href", "/messages");

    // One-step task reach on Continue order buttons (both recent card and Up next card).
    const continueLinks = screen.getAllByRole("link", { name: "Continue order – Zeus Greene Alpha" });
    expect(continueLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of continueLinks) expect(link).toHaveAttribute("href", "/orders/ord_upnext/tasks");

    // View order navigates to Overview; progress bar is omitted when progressPercent === null.
    expect(screen.getByRole("link", { name: "View order – Legacy Derived Order" })).toHaveAttribute("href", "/orders/ord_legacy");

    // Recent messages renders escaped plain text (never executed HTML).
    expect(await screen.findByText("Please upload <script>alert(1)</script> your signed form.")).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();

    // E7: request allowlist — zero calls outside §7.1's table.
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    for (const call of calls) {
      expect(DASHBOARD_ALLOWED_PROCEDURES.has(call.path)).toBe(true);
    }

    await expectNoAxeViolations(container);
  });

  it("L-28n: staff viewer with personal orders sees caller-scoped order tiles, zero engagement.messages queries, and staff inbox link", async () => {
    const now = new Date("2026-12-25T10:00:00.000Z");
    handlers.set("orders.dashboardSummary", () => ({
      activeCount: 1,
      completedCount: 0,
      needsAttentionCount: 0,
      capped: false,
      upNext: null,
    }));
    handlers.set("orders.list", () => ({
      items: [
        {
          publicId: "ord_staff_own",
          reference: "RP-A1B2-STF-001",
          projectName: "Personal Staff Order",
          statusLabel: "In review",
          statusTone: "info",
          statusColor: null,
          lockState: "none",
          accessRole: "owner",
          updatedAt: now,
          totalMinor: 5000,
          currency: "USD",
          progressPercent: 50,
          phaseLabel: "Review",
          phaseIndex: 1,
          phaseTotal: 2,
          progressCanceled: false,
          customerOrderAction: "open",
        },
      ],
      nextCursor: null,
    }));
    handlers.set("engagement.messages.threads", () => {
      throw new Error("staff viewer must never query engagement.messages.threads on /");
    });
    handlers.set("engagement.messages.unreadSummary", () => {
      throw new Error("staff viewer must never query engagement.messages.unreadSummary on /");
    });

    const api = fakeAuthApi({ me: async () => me("staff"), assuranceState: async () => ({ mfaEnrolled: true, recoveryCodesAcknowledged: true, totpEnrolled: true, passkeyCount: 1, recoveryCodesRemaining: 10 }) });
    const { container } = renderUi(<CustomerHomePage />, { api });

    expect(await screen.findByText("Personal Staff Order")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /unread messages/i })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Recent messages" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open staff inbox" })).toHaveAttribute("href", "/admin/messages");
    expect(calls.filter((c) => c.path.startsWith("engagement.messages."))).toEqual([]);
    await expectNoAxeViolations(container);
  });

  it("console overview renders an empty state and has no axe violations", async () => {
    const { container } = renderUi(<ConsoleOverviewPage />, { api: fakeAuthApi({ me: async () => me("staff") }) });
    expect(await screen.findByRole("heading", { level: 1, name: "Overview" })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});

describe("console overview grid layout", () => {
  const cw = (key: string, order: number, span: DashboardWidget["span"], access: DashboardWidget["access"] = "staff"): DashboardWidget => ({ key, area: "console", access, order, span, component: () => <section aria-label={key}>{key}</section> });
  // Mirrors the registered console widgets (orders.pipeline and platform.system_health share order 10).
  const REGISTERED = [cw("orders.pipeline", 10, 8), cw("platform.system_health", 10, 4), cw("engagement.console_queue", 20, 6), cw("audit.integrity", 40, 4, "admin"), cw("backup.status", 41, 4, "admin"), cw("siem.forwarding", 42, 4, "admin")];

  it("orders: system health, pipeline, queue, audit, backups, siem", () => {
    expect(widgetsFor(REGISTERED, "console", "admin").map((x) => x.key)).toEqual(["platform.system_health", "orders.pipeline", "engagement.console_queue", "audit.integrity", "backup.status", "siem.forwarding"]);
  });

  it("packs rows with no ragged gaps at lg (12) and md (2)", () => {
    expect(packRows([4, 8, 6, 4, 4, 4], 12)).toEqual([4, 8, 6, 6, 6, 6]);
    expect(packRows([4, 8, 6], 12)).toEqual([4, 8, 12]);
    expect(packRows([4, 4, 4, 4], 12)).toEqual([4, 4, 4, 12]);
    expect(packRows([12, 8, 4], 12)).toEqual([12, 8, 4]);
    const admin = gridSpans(widgetsFor(REGISTERED, "console", "admin"));
    expect(admin.map((s) => s.lg)).toEqual([4, 8, 6, 6, 6, 6]);
    expect(admin.map((s) => s.md)).toEqual([2, 2, 1, 1, 1, 1]);
    const staff = gridSpans(widgetsFor(REGISTERED, "console", "staff"));
    expect(staff.map((s) => s.lg)).toEqual([4, 8, 12]);
    expect(staff.map((s) => s.md)).toEqual([2, 2, 2]);
  });

  it("renders 1 column on phones, 2 from md, 12 from lg, with stretch-to-row-height cards", () => {
    const { container } = renderUi(<WidgetGrid widgets={widgetsFor(REGISTERED, "console", "admin")} />);
    const grid = container.firstElementChild as HTMLElement;
    for (const c of ["grid-cols-1", "md:grid-cols-2", "lg:grid-cols-12", "items-stretch"]) expect(grid.className).toContain(c);
    const cell = (key: string) => container.querySelector(`[data-widget="${key}"]`)?.className ?? "";
    expect(cell("platform.system_health")).toContain("lg:col-span-4");
    expect(cell("platform.system_health")).toContain("md:col-span-2");
    expect(cell("audit.integrity")).toContain("lg:col-span-6");
    expect(cell("siem.forwarding")).toContain("md:col-span-1");
    expect(cell("siem.forwarding")).toContain("*:flex-1");
    expect(screen.getByLabelText("siem.forwarding")).toBeInTheDocument();
  });
});
