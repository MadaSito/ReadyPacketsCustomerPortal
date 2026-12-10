/**
 * Increment 18 R21 + R31 tests for CustomerIdFolderSwitchCard on
 * Integrations -> Order folders (/admin/storage/order-folders).
 *
 * Synthetic names and paths only.
 */
// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as trpcModule from "@/lib/trpc";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import {
  CustomerIdFolderSwitchCard,
  generateSwitchIdempotencyKey,
} from "./CustomerIdFolderSwitchCard";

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

function makeStepUpError(): Error {
  return Object.assign(new Error("Verify your identity to continue."), {
    data: {
      safe: {
        domainCode: "STEP_UP_REQUIRED",
        reasonCode: "STEP_UP_REQUIRED",
        safeMessage: "Verify your identity to continue.",
        requestId: "req-stepup-1",
      },
    },
  });
}

const enrolledAssuranceState = () =>
  Promise.resolve({
    mfaEnrolled: true,
    recoveryCodesAcknowledged: true,
    passkeyCount: 0,
    totpEnrolled: true,
    recoveryCodesRemaining: 8,
  });

beforeEach(() => {
  for (const key of Object.keys(handlers)) delete handlers[key];
});

afterEach(() => {
  cleanup();
});

describe("CustomerIdFolderSwitchCard (Increment 18 R21 + R31)", () => {
  it("generates URL-safe idempotency keys matching /^[A-Za-z0-9_-]{16,80}$/", () => {
    const k1 = generateSwitchIdempotencyKey();
    const k2 = generateSwitchIdempotencyKey();
    expect(k1).toMatch(/^[A-Za-z0-9_-]{16,80}$/);
    expect(k2).toMatch(/^[A-Za-z0-9_-]{16,80}$/);
    expect(k1).not.toBe(k2);
  });

  it("opens confirmation with non-destructive copy, runs step-up, and sends valid idempotencyKey", async () => {
    const user = userEvent.setup();
    const switchCalls: unknown[] = [];
    let steppedUp = false;

    handlers["storage.fileSync.switchRootLayout"] = (input) => {
      if (!steppedUp) throw makeStepUpError();
      switchCalls.push(input);
      return { queued: true, jobId: "job-switch-1", legacyRoots: 3 };
    };
    handlers["storage.fileSync.rootLayoutStatus"] = () => ({
      legacyRoots: 0,
      customerIdRoots: 5,
      switchedRoots: 3,
    });

    const api = fakeAuthApi({
      assuranceState: enrolledAssuranceState,
      stepUp: async () => {
        steppedUp = true;
        return { ok: true as const };
      },
    });

    const { container } = renderUi(<CustomerIdFolderSwitchCard />, {
      api,
      path: "/admin/storage/order-folders",
    });

    await expectNoAxeViolations(container);

    await user.click(
      screen.getByRole("button", { name: "Use customer-ID folders for existing orders" }),
    );

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "Later copies go to customers/<customer ID>/orders/<order reference>. Files already copied stay where they are; nothing is moved or deleted.",
    );
    await expectNoAxeViolations(dialog);

    await user.click(within(dialog).getByRole("button", { name: "Switch existing orders" }));

    // Step-up prompt appears because first attempt threw STEP_UP_REQUIRED
    const stepUpDialog = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.type(within(stepUpDialog).getByLabelText(/Password/), "synthetic-pass-1");
    await user.type(within(stepUpDialog).getByLabelText(/6-digit code/), "123456");
    await user.click(within(stepUpDialog).getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(switchCalls).toHaveLength(1);
    });

    const sent = switchCalls[0] as { confirm: boolean; idempotencyKey: string };
    expect(sent.confirm).toBe(true);
    expect(sent.idempotencyKey).toMatch(/^[A-Za-z0-9_-]{16,80}$/);

    expect(
      await screen.findByText(/3 existing orders are queued to use customer-ID folders/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/5 using customer-ID folders, 0 remaining on earlier folders, 3 switched/i),
    ).toBeInTheDocument();
  });

  it("loads paged earlier folder paths after step-up, renders markup as plain text, and clears state + query cache on close (R31)", async () => {
    const user = userEvent.setup();
    const earlierCalls: unknown[] = [];
    let steppedUp = false;

    handlers["storage.fileSync.earlierRoots"] = (input) => {
      if (!steppedUp) throw makeStepUpError();
      earlierCalls.push(input);
      const { cursor } = (input ?? {}) as { cursor?: string };
      if (!cursor) {
        return {
          items: [
            {
              orderPublicId: "ORD-DEMO-101",
              earlierPath: "Clients/Acme <script>alert(1)</script>/ORD-DEMO-101",
              currentPath: "customers/CUST-001/orders/ORD-DEMO-101",
              switchedAt: "2026-12-01T10:00:00.000Z",
            },
          ],
          nextCursor: "cursor-page-2",
        };
      }
      return {
        items: [
          {
            orderPublicId: "ORD-DEMO-102",
            earlierPath: "Clients/<img src=x onerror=alert(1)>/ORD-DEMO-102",
            currentPath: "customers/CUST-002/orders/ORD-DEMO-102",
            switchedAt: "2026-12-01T10:05:00.000Z",
          },
        ],
        nextCursor: null,
      };
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Seed a stale cache entry to confirm close explicitly removes it (R31)
    queryClient.setQueryData(["storage.fileSync.earlierRoots"], {
      items: [
        {
          orderPublicId: "STALE-ORDER",
          earlierPath: "Clients/Stale/STALE-ORDER",
          currentPath: "customers/STALE/orders/STALE-ORDER",
          switchedAt: null,
        },
      ],
      nextCursor: null,
    });

    const api = fakeAuthApi({
      assuranceState: enrolledAssuranceState,
      stepUp: async () => {
        steppedUp = true;
        return { ok: true as const };
      },
    });

    renderUi(<CustomerIdFolderSwitchCard />, {
      api,
      queryClient,
      path: "/admin/storage/order-folders",
    });

    await user.click(screen.getByRole("button", { name: "View earlier folder paths" }));

    // Complete fresh step-up
    const stepUpDialog = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.type(within(stepUpDialog).getByLabelText(/Password/), "synthetic-pass-2");
    await user.type(within(stepUpDialog).getByLabelText(/6-digit code/), "654321");
    await user.click(within(stepUpDialog).getByRole("button", { name: "Verify" }));

    const dialog = await screen.findByRole("dialog", { name: "Earlier folder paths" });
    expect(dialog).toHaveTextContent("ORD-DEMO-101");
    expect(dialog).toHaveTextContent("Clients/Acme <script>alert(1)</script>/ORD-DEMO-101");
    expect(dialog).toHaveTextContent("customers/CUST-001/orders/ORD-DEMO-101");
    // Ensure markup was rendered strictly as text, never parsed as HTML
    expect(dialog.querySelector("script")).toBeNull();
    // Privacy masking on paths container
    expect(dialog.querySelector(".ph-no-capture[data-clarity-mask='true']")).not.toBeNull();

    await expectNoAxeViolations(dialog);

    // Load page 2
    await user.click(within(dialog).getByRole("button", { name: "Load more" }));
    await waitFor(() => {
      expect(dialog).toHaveTextContent("ORD-DEMO-102");
    });
    expect(dialog).toHaveTextContent("Clients/<img src=x onerror=alert(1)>/ORD-DEMO-102");
    expect(dialog.querySelector("img")).toBeNull();
    expect(earlierCalls).toEqual([
      { limit: 25 },
      { cursor: "cursor-page-2", limit: 25 },
    ]);
    expect(within(dialog).queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();

    // Close dialog: paths removed from DOM and query cache evicted (R31)
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Earlier folder paths" })).not.toBeInTheDocument();
    });
    expect(screen.queryByText("ORD-DEMO-101")).not.toBeInTheDocument();
    expect(
      queryClient.getQueriesData({
        queryKey: ["storage.fileSync.earlierRoots"],
      }),
    ).toEqual([]);
  });

  it("shows a plain error instead of generating a weak key when Web Crypto is unavailable (L5)", async () => {
    const user = userEvent.setup();
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const switchSpy = vi.fn();
    handlers["storage.fileSync.switchRootLayout"] = switchSpy;

    try {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: {},
      });

      renderUi(<CustomerIdFolderSwitchCard />, {
        api: fakeAuthApi({ assuranceState: enrolledAssuranceState }),
        path: "/admin/storage/order-folders",
      });

      await user.click(
        screen.getByRole("button", { name: "Use customer-ID folders for existing orders" }),
      );

      expect(
        screen.getByText(/Your browser cannot generate a secure request token/i),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("dialog", { name: "Use customer-ID folders for existing orders?" }),
      ).not.toBeInTheDocument();
      expect(switchSpy).not.toHaveBeenCalled();
    } finally {
      if (originalCrypto) {
        Object.defineProperty(globalThis, "crypto", originalCrypto);
      }
    }
  });
});
