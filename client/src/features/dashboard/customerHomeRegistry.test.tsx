/**
 * Increment 28 (G1 / S28-12 / L-28n): runs CustomerHomePage against the REAL `@/app/registry` `WIDGETS`
 * (no registry mock) to verify the legacy `engagement.customer_overview` and `orders.recent` cards never
 * render on `/` and staff viewers never trigger `engagement.messages.unreadSummary` or `engagement.tickets.openSummary`.
 */
import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WIDGETS } from "@/app/registry";
import { ENGAGEMENT_CUSTOMER_WIDGET_KEY } from "@/features/engagement/routes";
import { ORDERS_RECENT_WIDGET_KEY } from "@/features/orders/routes";
import type { MeResult } from "@/lib/authApi";
import type * as trpcModule from "@/lib/trpc";
import { fakeAuthApi, renderUi } from "@/ui/testing";
import CustomerHomePage from "./pages/CustomerHomePage";

const { handlers, calls } = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => unknown>(),
  calls: [] as { path: string; input: unknown }[],
}));

function proxy(path: string[]): unknown {
  const key = path.join(".");
  const run = async (input: unknown) => {
    calls.push({ path: key, input });
    const handler = handlers.get(key);
    if (!handler) return { items: [], nextCursor: null, totalUnread: 0, openCount: 0, pending: [] };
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
  user: { publicId: "u1", role, name: "Zeus Greene", email: "zeus@example.test", status: "active" },
  state: "full",
  pendingSteps: [],
  nextStep: null,
  session: { expiresAt: new Date(Date.now() + 3600_000).toISOString(), elevated: false, elevatedUntil: null },
  onboarding: { required: false, completed: true, firstRun: false, steps: [] },
});

beforeEach(() => {
  handlers.clear();
  calls.length = 0;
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
        publicId: "ord-g1",
        reference: "RP-G1-001",
        projectName: "Synthetic Project",
        statusKey: "in_progress",
        statusLabel: "In progress",
        statusCategory: "active",
        statusColor: null,
        statusIcon: null,
        totalMinor: 0,
        currency: "USD",
        accessRole: "owner",
        lockState: "none",
        phaseLabel: null,
        phaseIndex: null,
        phaseTotal: null,
        phasePercent: null,
        customerOrderAction: "open",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    nextCursor: null,
  }));
  handlers.set("engagement.messages.unreadSummary", () => ({ totalUnread: 7 }));
  handlers.set("engagement.messages.threads", () => ({ items: [], nextCursor: null }));
  handlers.set("engagement.tickets.openSummary", () => ({ openCount: 3 }));
  handlers.set("compliance.policies.requiredForMe", () => ({ pending: [] }));
});

describe("CustomerHomePage against real WIDGETS registry (G1 / S28-12 / L-28n)", () => {
  it("confirms the real registry registers engagement.customer_overview and orders.recent", () => {
    const keys = WIDGETS.map((w) => w.key);
    expect(keys).toContain(ENGAGEMENT_CUSTOMER_WIDGET_KEY);
    expect(keys).toContain(ORDERS_RECENT_WIDGET_KEY);
  });

  it("omits the legacy Messages & support widget on '/' for a customer", async () => {
    renderUi(<CustomerHomePage />, { path: "/", authApi: fakeAuthApi(me("customer")) });

    await waitFor(() => {
      expect(screen.getByText("Synthetic Project")).toBeInTheDocument();
    });
    expect(screen.queryByRole("heading", { name: /Messages & support/i })).not.toBeInTheDocument();
  });

  it("omits the legacy engagement card and makes zero unreadSummary/openSummary calls for a staff viewer (L-28n)", async () => {
    renderUi(<CustomerHomePage />, { path: "/", authApi: fakeAuthApi(me("staff")) });

    await waitFor(() => {
      expect(screen.getByText("Synthetic Project")).toBeInTheDocument();
    });
    expect(screen.queryByRole("heading", { name: /Messages & support/i })).not.toBeInTheDocument();
    const paths = calls.map((c) => c.path);
    expect(paths).not.toContain("engagement.messages.unreadSummary");
    expect(paths).not.toContain("engagement.tickets.openSummary");
  });
});
