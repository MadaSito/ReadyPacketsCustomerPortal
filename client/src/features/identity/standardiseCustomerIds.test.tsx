/** Increment 16: "Convert all to standard IDs" bulk dialog on the console customers page (synthetic data only). */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import type { AppRouter } from "@server/trpc/root";
import type { MeResult } from "@/lib/authApi";
import { TRPCProvider } from "@/lib/trpc";
import { createTestQueryClient, expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import CustomersPage from "./pages/CustomersPage";
import { CONSEQUENCES, CONVERT_ALL_LABEL, CONVERT_ALL_TITLE, HISTORY_NOTE, previewSentence } from "./pages/StandardiseCustomerIdsDialog";

type Handler = (input: unknown) => unknown;
const FAIL = Symbol("fail");

function renderCustomers(records: Record<string, Handler>, role: "admin" | "staff" = "admin") {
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
          const value = respond(input);
          if (value === FAIL) {
            return { error: superjson.serialize({ message: "The service is busy. Please try again.", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } }) };
          }
          return { result: { data: superjson.serialize(value) } };
        });
        return Response.json(result);
      },
    })],
  });
  const me = {
    user: { publicId: "01JD0000000000000000000001", role, name: "Avery Example", email: "avery@example.test", customerRef: null, status: "active" },
    state: "full", pendingSteps: [], nextStep: null,
  } as MeResult;
  renderUi(<CustomersPage />, {
    api: fakeAuthApi({ me: async () => me }), queryClient, path: "/admin/customers",
    wrapper: (ui) => <TRPCProvider trpcClient={client} queryClient={queryClient}>{ui}</TRPCProvider>,
  });
  return { calls };
}

const list = () => ({ items: [], nextCursor: null });
const PREVIEW = "identity.admin.customers.standardiseReferences.preview";
const RUN = "identity.admin.customers.standardiseReferences.run";

function batches(...responses: unknown[]): Handler {
  let i = 0;
  return () => responses[Math.min(i++, responses.length - 1)];
}

async function openDialog() {
  await userEvent.click(await screen.findByRole("button", { name: CONVERT_ALL_LABEL }));
  return screen.findByRole("dialog", { name: CONVERT_ALL_TITLE });
}

async function confirm(dialog: HTMLElement) {
  await userEvent.type(within(dialog).getByLabelText(/^Type CONVERT to confirm/), "CONVERT");
  await userEvent.click(within(dialog).getByRole("button", { name: /^Convert \d+ customers?$/ }));
}

describe("Convert all to standard IDs", () => {
  it("words the preview counts plainly", () => {
    expect(previewSentence({ toConvert: 12, alreadyStandard: 3, skippedNoName: 1 }))
      .toBe("12 customers will get a new customer ID. 3 already use the standard format. 1 has no name on file and will be left as is.");
    expect(previewSentence({ toConvert: 1, alreadyStandard: 0, skippedNoName: 0 })).toBe("1 customer will get a new customer ID.");
  });

  it("is not offered without permission to change customer IDs", async () => {
    renderCustomers({ "identity.admin.customers.list": list }, "staff");
    await screen.findByRole("button", { name: "New customer" });
    expect(screen.queryByRole("button", { name: CONVERT_ALL_LABEL })).not.toBeInTheDocument();
  });

  it("offers only Close when every customer already uses the standard format", async () => {
    const { calls } = renderCustomers({ "identity.admin.customers.list": list, [PREVIEW]: () => ({ toConvert: 0, alreadyStandard: 5, skippedNoName: 0 }) });
    const dialog = await openDialog();
    expect(await within(dialog).findByText("Every customer already uses the standard format")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/Type CONVERT/)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /^Convert/ })).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: CONVERT_ALL_LABEL })).toHaveFocus();
    expect(calls.some((c) => c.path === RUN)).toBe(false);
  });

  it("explains the consequences, requires CONVERT and runs batches until none remain", async () => {
    const { calls } = renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: () => ({ toConvert: 120, alreadyStandard: 3, skippedNoName: 1 }),
      [RUN]: batches({ converted: 50, failed: 0, remaining: 70 }, { converted: 50, failed: 0, remaining: 20 }, { converted: 20, failed: 0, remaining: 0 }),
    });
    const dialog = await openDialog();
    expect(await within(dialog).findByText(previewSentence({ toConvert: 120, alreadyStandard: 3, skippedNoName: 1 }))).toBeInTheDocument();
    for (const line of CONSEQUENCES) expect(within(dialog).getByText(line)).toBeInTheDocument();
    expect(within(dialog).getByText(HISTORY_NOTE)).toBeInTheDocument();
    await expectNoAxeViolations();

    await userEvent.type(within(dialog).getByLabelText(/^Type CONVERT to confirm/), "convrt");
    await userEvent.click(within(dialog).getByRole("button", { name: "Convert 120 customers" }));
    expect(await within(dialog).findByText("Type CONVERT to confirm.")).toBeInTheDocument();
    expect(calls.some((c) => c.path === RUN)).toBe(false);
    await userEvent.clear(within(dialog).getByLabelText(/^Type CONVERT to confirm/));
    await confirm(dialog);

    expect(await within(dialog).findByText("All done")).toBeInTheDocument();
    expect(within(dialog).getByText("Converted 120 of 120.", { selector: "p:not([role=status])" })).toBeInTheDocument();
    expect(within(dialog).getByText(/120 customers now use the standard customer ID format\./)).toBeInTheDocument();
    const status = within(dialog).getAllByRole("status").find((el) => el.textContent?.startsWith("Converted"));
    expect(status).toHaveTextContent("Converted 120 of 120.");
    const runs = calls.filter((c) => c.path === RUN);
    expect(runs).toHaveLength(3);
    expect(runs[0]!.input).toEqual({ confirm: "CONVERT", limit: 50 });
    await waitFor(() => expect(calls.filter((c) => c.path === "identity.admin.customers.list").length).toBeGreaterThan(1));
    expect(within(dialog).queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it("stops with a clear message on a mid-run error and continues from where it stopped", async () => {
    const { calls } = renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: () => ({ toConvert: 120, alreadyStandard: 0, skippedNoName: 0 }),
      [RUN]: batches({ converted: 50, failed: 0, remaining: 70 }, FAIL, { converted: 70, failed: 0, remaining: 0 }),
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/120 customers will get a new customer ID/);
    await confirm(dialog);
    expect(await within(dialog).findByText("The conversion stopped before it finished")).toBeInTheDocument();
    expect(within(dialog).getByText("Converted 50 of 120.", { selector: "p:not([role=status])" })).toBeInTheDocument();
    expect(within(dialog).getByText(/50 customers were converted\. Nothing else was changed\./)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await within(dialog).findByText("All done")).toBeInTheDocument();
    expect(within(dialog).getByText("Converted 120 of 120.", { selector: "p:not([role=status])" })).toBeInTheDocument();
    expect(calls.filter((c) => c.path === RUN)).toHaveLength(3);
  });

  it("stops instead of looping when the remaining customers keep failing", async () => {
    renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: () => ({ toConvert: 52, alreadyStandard: 0, skippedNoName: 0 }),
      [RUN]: batches({ converted: 50, failed: 2, remaining: 2 }, { converted: 0, failed: 2, remaining: 2 }),
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/52 customers will get a new customer ID/);
    await confirm(dialog);
    expect(await within(dialog).findByText("Some customers could not be converted")).toBeInTheDocument();
    expect(within(dialog).getByText(/2 customers still need a new customer ID and could not be converted\./)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Continue" })).toBeInTheDocument();
  });
});
