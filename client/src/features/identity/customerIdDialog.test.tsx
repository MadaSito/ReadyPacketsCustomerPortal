/** Increment 16: "Change customer ID" dialog with "Generate from name" (synthetic data only). */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type { AppRouter } from "@server/trpc/root";
import type { MeResult } from "@/lib/authApi";
import { TRPCProvider } from "@/lib/trpc";
import { createTestQueryClient, expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import CustomerDetailPage, { CUSTOMER_ID_FORMAT_HINT, GENERATE_CUSTOMER_ID_FAILED } from "./pages/CustomerDetailPage";
import { NEW_CUSTOMER_ID_HINT } from "./pages/CustomersPage";

vi.mock("@/app/registry", () => ({ CUSTOMER_TABS: [] }));

const date = new Date("2026-12-08T12:00:00.000Z");
const customerId = "01JD0000000000000000000010";
const OLD = "RPCUS-A1B2CJJG5";
const NEW = "RPCUS-ZEUGREE-A1B2C3D4";

type Handler = (input: unknown) => unknown;

function renderDetail(records: Record<string, Handler>) {
  const queryClient = createTestQueryClient();
  const calls: { path: string; input: unknown }[] = [];
  const client = createTRPCClient<AppRouter>({
    links: [httpBatchLink({
      url: "https://portal.example.test/rpc",
      transformer: superjson,
      fetch: async (request, init) => {
        const url = new URL(String(request));
        const data = JSON.parse((typeof init?.body === "string" ? init.body : url.searchParams.get("input")) || "{}") as
          Record<string, Parameters<typeof superjson.deserialize>[0]>;
        const paths = url.pathname.slice("/rpc/".length).split(",");
        const result = paths.map((path, index) => {
          const respond = records[path];
          if (!respond) throw new Error(`Unexpected test request: ${path}`);
          const input = data[index] === undefined ? undefined : superjson.deserialize(data[index]!);
          calls.push({ path, input });
          try {
            return { result: { data: superjson.serialize(respond(input)) } };
          } catch {
            return { error: superjson.serialize({ message: "A customer ID could not be generated. Please try again.", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } }) };
          }
        });
        return Response.json(result);
      },
    })],
  });
  const me = {
    user: { publicId: "01JD0000000000000000000001", role: "admin", name: "Avery Example", email: "avery@example.test", customerRef: null, status: "active" },
    state: "full", pendingSteps: [], nextStep: null,
  } as MeResult;
  renderUi(<Route path="/admin/customers/:customerId" component={CustomerDetailPage} />, {
    api: fakeAuthApi({ me: async () => me }), queryClient, path: `/admin/customers/${customerId}`,
    wrapper: (ui) => <TRPCProvider trpcClient={client} queryClient={queryClient}>{ui}</TRPCProvider>,
  });
  return { calls };
}

const detail = () => ({
  customer: {
    publicId: customerId, customerRef: OLD, name: "Zeus Greene", firstName: "Zeus", lastName: "Greene", preferredName: null, namePartsStored: true,
    email: "zeus@example.test", status: "active", role: "customer", emailVerified: true, createdAt: date, version: 3,
    mustChangePassword: false, hasPassword: true, statusReasonCode: null, statusChangedAt: null,
  },
  activeSessions: 0,
  referenceHistory: [{ previousReference: null, newReference: OLD, reasonCode: "CREATED", changedAt: date }],
});

async function openDialog() {
  await screen.findByRole("heading", { level: 1, name: "Zeus Greene" });
  expect(screen.getAllByText(OLD).length).toBeGreaterThan(0);
  await userEvent.click(screen.getByRole("button", { name: "Manage account" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Change customer ID" }));
  return screen.findByRole("dialog", { name: "Change customer ID" });
}

describe("Change customer ID dialog (Increment 16)", () => {
  it("fills the field from the server suggestion, announces it, keeps focus on the button, and still needs the change button", async () => {
    const { calls } = renderDetail({
      "identity.admin.customers.get": detail,
      "identity.admin.customers.suggestReference": () => ({ reference: NEW }),
      "identity.admin.customers.changeReference": () => ({ customerRef: NEW, version: 4 }),
    });
    const dialog = await openDialog();
    const field = within(dialog).getByRole("textbox", { name: /New customer ID/ });
    expect(field).toHaveAccessibleDescription(CUSTOMER_ID_FORMAT_HINT);
    expect(CUSTOMER_ID_FORMAT_HINT).toContain("RPCUS-JOHSMIT-F8DU0JR2");
    expect(within(dialog).getByText(/Current customer ID: RPCUS-A1B2CJJG5\./)).toBeInTheDocument();
    const generate = within(dialog).getByRole("button", { name: "Generate from name" });
    await userEvent.click(generate);
    await waitFor(() => expect(field).toHaveValue(NEW));
    expect(generate).toHaveFocus();
    expect(within(dialog).getByRole("status")).toHaveTextContent(`New customer ID filled in: ${NEW}. Check it, then select Change customer ID.`);
    expect(calls.find((c) => c.path === "identity.admin.customers.suggestReference")?.input).toEqual({ customerId });
    expect(calls.some((c) => c.path === "identity.admin.customers.changeReference")).toBe(false);
    await expectNoAxeViolations();
    // The administrator can still edit the suggestion; typing clears the announcement.
    await userEvent.clear(field);
    await userEvent.type(field, "rpcus-zeugree-a1b2c3d5");
    expect(field).toHaveValue("RPCUS-ZEUGREE-A1B2C3D5");
    expect(within(dialog).getByRole("status")).toBeEmptyDOMElement();
    await userEvent.click(within(dialog).getByRole("button", { name: "Change customer ID" }));
    await waitFor(() => expect(calls.find((c) => c.path === "identity.admin.customers.changeReference")?.input).toEqual({
      customerId, newReference: "RPCUS-ZEUGREE-A1B2C3D5", expectedVersion: 3, reasonCode: "CORRECTION",
    }));
  });

  it("shows a plain error when a customer ID cannot be generated and leaves the field unchanged", async () => {
    renderDetail({
      "identity.admin.customers.get": detail,
      "identity.admin.customers.suggestReference": () => { throw new Error("synthetic failure"); },
    });
    const dialog = await openDialog();
    const field = within(dialog).getByRole("textbox", { name: /New customer ID/ });
    await userEvent.type(field, "RPCUS-KEEP");
    await userEvent.click(within(dialog).getByRole("button", { name: "Generate from name" }));
    await waitFor(() => expect(within(dialog).getByRole("status")).toHaveTextContent(GENERATE_CUSTOMER_ID_FAILED));
    expect(field).toHaveValue("RPCUS-KEEP");
    expect(within(dialog).getByRole("button", { name: "Generate from name" })).toBeEnabled();
    await expectNoAxeViolations();
  });

  it("explains the standard format on the create form", () => {
    expect(NEW_CUSTOMER_ID_HINT).toContain("RPCUS-JOHSMIT-F8DU0JR2");
    expect(NEW_CUSTOMER_ID_HINT).toMatch(/first 3 letters of the first name and the first 4 of the last name, then 8 random letters or digits/);
  });
});
