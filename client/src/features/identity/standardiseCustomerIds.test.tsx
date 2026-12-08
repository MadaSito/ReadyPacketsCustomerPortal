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
import {
  BUSY_MESSAGE, CONSEQUENCES, CONVERT_ALL_LABEL, CONVERT_ALL_TITLE, HISTORY_NOTE, UNKNOWN_STATE_MESSAGE, doneText, previewSentence,
} from "./pages/StandardiseCustomerIdsDialog";

type Handler = (input: unknown) => unknown;
type SafeFailure = { failure: { domainCode: string; reasonCode: string; safeMessage: string; httpStatus: number; trpcCode: string; details?: unknown } };

const fail = (domainCode: string, reasonCode: string, safeMessage: string, httpStatus: number, trpcCode: string, details?: unknown): SafeFailure =>
  ({ failure: { domainCode, reasonCode, safeMessage, httpStatus, trpcCode, details } });
const SERVER_ERROR = fail("INTERNAL", "INTERNAL", "Something went wrong on our side. Please try again.", 500, "INTERNAL_SERVER_ERROR");
const BUSY = fail("CONFLICT", "STANDARDISE_BUSY", "A conversion is already running. Try again in a moment.", 409, "CONFLICT");
const STEP_UP = fail("STEP_UP_REQUIRED", "STEP_UP_REQUIRED", "Please confirm it's you to continue.", 403, "FORBIDDEN");
const SLOW_DOWN = fail("RATE_LIMITED", "RATE_LIMITED", "Too many requests. Please wait a moment and try again.", 429, "TOO_MANY_REQUESTS", { retryAfterSeconds: 1 });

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
        const result = await Promise.all(paths.map(async (path, index) => {
          const respond = records[path];
          if (!respond) throw new Error(`Unexpected test request: ${path}`);
          const input = data[index] === undefined ? undefined : superjson.deserialize(data[index]!);
          calls.push({ path, input });
          const value = await respond(input);
          if (value && typeof value === "object" && "failure" in value) {
            const f = (value as SafeFailure).failure;
            return { error: superjson.serialize({ message: f.safeMessage, code: -32603, data: {
              code: f.trpcCode, httpStatus: f.httpStatus,
              safe: { domainCode: f.domainCode, reasonCode: f.reasonCode, safeMessage: f.safeMessage, details: f.details, requestId: "req-test-0001" },
            } }) };
          }
          return { result: { data: superjson.serialize(value) } };
        }));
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
const counts = (toConvert: number, alreadyStandard = 0, skippedNoName = 0) => ({ toConvert, alreadyStandard, skippedNoName });
const batch = (converted: number, failed: number, remaining: number, nextCursor: string | null, done: boolean) =>
  ({ converted, failed, remaining, nextCursor, done });

/** Answers in order; the last answer repeats. */
function sequence(...responses: unknown[]): Handler {
  let i = 0;
  return () => responses[Math.min(i++, responses.length - 1)];
}

const progress = (dialog: HTMLElement, text: string) => within(dialog).getByText(text, { selector: "p:not([role=status])" });

async function openDialog() {
  await userEvent.click(await screen.findByRole("button", { name: CONVERT_ALL_LABEL }));
  return screen.findByRole("dialog", { name: CONVERT_ALL_TITLE });
}

async function confirm(dialog: HTMLElement) {
  await userEvent.type(within(dialog).getByLabelText(/^Type CONVERT to confirm/), "CONVERT");
  await userEvent.click(within(dialog).getByRole("button", { name: /^Convert \d+ customers?$/ }));
}

const runInputs = (calls: { path: string; input: unknown }[]) => calls.filter((c) => c.path === RUN).map((c) => c.input);

describe("Convert all to standard IDs", () => {
  it("words the preview counts and the summary plainly", () => {
    expect(previewSentence(counts(12, 3, 1)))
      .toBe("12 customers will get a new customer ID. 3 already use the standard format. 1 has no name on file and will be left as is.");
    expect(previewSentence(counts(1))).toBe("1 customer will get a new customer ID.");
    expect(doneText(118, 2, false)).toBe("118 customers now have a new customer ID. 2 still have an old-format ID. You can try again, or change them one at a time from each customer's page.");
    expect(doneText(0, 1, false)).toBe("0 customers now have a new customer ID. 1 still has an old-format ID. You can try again, or change them one at a time from each customer's page.");
    expect(doneText(1, 0, true)).toBe("1 more customer now has a new customer ID.");
  });

  it("is not offered without permission to change customer IDs", async () => {
    renderCustomers({ "identity.admin.customers.list": list }, "staff");
    await screen.findByRole("button", { name: "New customer" });
    expect(screen.queryByRole("button", { name: CONVERT_ALL_LABEL })).not.toBeInTheDocument();
  });

  it("offers only Close when every customer already uses the standard format", async () => {
    const { calls } = renderCustomers({ "identity.admin.customers.list": list, [PREVIEW]: () => counts(0, 5) });
    const dialog = await openDialog();
    expect(await within(dialog).findByText("Every customer already uses the standard format")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/Type CONVERT/)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /^Convert/ })).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: CONVERT_ALL_LABEL })).toHaveFocus();
    expect(runInputs(calls)).toHaveLength(0);
  });

  it("explains the consequences, requires CONVERT and follows the cursor until the server says done", async () => {
    const { calls } = renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: () => counts(120, 3, 1),
      [RUN]: sequence(batch(50, 0, 70, "c1", false), batch(50, 0, 20, "c2", false), batch(20, 0, 0, null, true)),
    });
    const dialog = await openDialog();
    expect(await within(dialog).findByText(previewSentence(counts(120, 3, 1)))).toBeInTheDocument();
    for (const line of CONSEQUENCES) expect(within(dialog).getByText(line)).toBeInTheDocument();
    expect(within(dialog).getByText(HISTORY_NOTE)).toBeInTheDocument();
    await expectNoAxeViolations();

    await userEvent.type(within(dialog).getByLabelText(/^Type CONVERT to confirm/), "convrt");
    await userEvent.click(within(dialog).getByRole("button", { name: "Convert 120 customers" }));
    expect(await within(dialog).findByText("Type CONVERT to confirm.")).toBeInTheDocument();
    expect(runInputs(calls)).toHaveLength(0);
    await userEvent.clear(within(dialog).getByLabelText(/^Type CONVERT to confirm/));
    await confirm(dialog);

    expect(await within(dialog).findByText("All done")).toBeInTheDocument();
    expect(progress(dialog, "Converted 120 of 120.")).toBeInTheDocument();
    expect(within(dialog).getByText("120 customers now have a new customer ID.", { selector: "div *:not([role=status])" })).toBeInTheDocument();
    expect(runInputs(calls)).toEqual([
      { confirm: "CONVERT", limit: 50, cursor: null },
      { confirm: "CONVERT", limit: 50, cursor: "c1" },
      { confirm: "CONVERT", limit: 50, cursor: "c2" },
    ]);
    await waitFor(() => expect(calls.filter((c) => c.path === "identity.admin.customers.list").length).toBeGreaterThan(1));
    expect(within(dialog).queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it("keeps going while customers that could not be converted stay in remaining, and reports the server's remaining at the end", async () => {
    const { calls } = renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: () => counts(52),
      [RUN]: sequence(batch(49, 1, 3, "c1", false), batch(1, 1, 2, null, true)),
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/52 customers will get a new customer ID/);
    await confirm(dialog);
    expect(await within(dialog).findByText("Finished, with some problems")).toBeInTheDocument();
    expect(within(dialog).getAllByText(doneText(50, 2, false)).length).toBeGreaterThan(0);
    expect(within(dialog).queryByText("All done")).not.toBeInTheDocument();
    expect(runInputs(calls)).toHaveLength(2);
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("after a mid-run error asks the server for the real state, never claims nothing else changed, and continues from the last cursor", async () => {
    const { calls } = renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: sequence(counts(120), counts(37)),
      [RUN]: sequence(batch(50, 0, 70, "c1", false), SERVER_ERROR, batch(37, 0, 0, null, true)),
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/120 customers will get a new customer ID/);
    await confirm(dialog);
    expect(await within(dialog).findByText("The conversion stopped early")).toBeInTheDocument();
    expect(within(dialog).getAllByText(/The conversion stopped early\. 37 customers still have an old-format ID\./).length).toBeGreaterThan(0);
    expect(within(dialog).queryByText(/Nothing else was changed/)).not.toBeInTheDocument();
    expect(calls.filter((c) => c.path === PREVIEW).length).toBeGreaterThanOrEqual(2);
    await userEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await within(dialog).findByText("All done")).toBeInTheDocument();
    expect(progress(dialog, "Converted 37 of 37.")).toBeInTheDocument();
    expect(within(dialog).getAllByText("37 more customers now have a new customer ID.").length).toBeGreaterThan(0);
    expect(runInputs(calls).at(-1)).toEqual({ confirm: "CONVERT", limit: 50, cursor: "c1" });
  });

  it("says the state is unknown and points to the list when the server cannot be asked after an error", async () => {
    const { calls } = renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: sequence(counts(120), SERVER_ERROR),
      [RUN]: sequence(batch(50, 0, 70, "c1", false), SERVER_ERROR),
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/120 customers will get a new customer ID/);
    await confirm(dialog);
    expect((await within(dialog).findAllByText(UNKNOWN_STATE_MESSAGE)).length).toBeGreaterThan(0);
    expect(within(dialog).queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeInTheDocument();
    await waitFor(() => expect(calls.filter((c) => c.path === "identity.admin.customers.list").length).toBeGreaterThan(1));
    await expectNoAxeViolations();
  });

  it("explains that another conversion is already running", async () => {
    renderCustomers({ "identity.admin.customers.list": list, [PREVIEW]: () => counts(10), [RUN]: () => BUSY });
    const dialog = await openDialog();
    await within(dialog).findByText(/10 customers will get a new customer ID/);
    await confirm(dialog);
    expect(await within(dialog).findByText(BUSY_MESSAGE)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
  });

  it("waits and continues when the server asks to slow down", async () => {
    const { calls } = renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: () => counts(60),
      [RUN]: sequence(batch(50, 0, 10, "c1", false), SLOW_DOWN, batch(10, 0, 0, null, true)),
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/60 customers will get a new customer ID/);
    await confirm(dialog);
    expect(await within(dialog).findByText("The server asked to slow down. Continuing in 1 second.", { selector: "p:not([role=status])" })).toBeInTheDocument();
    expect(await within(dialog).findByText("All done", {}, { timeout: 4000 })).toBeInTheDocument();
    expect(runInputs(calls)).toEqual([
      { confirm: "CONVERT", limit: 50, cursor: null },
      { confirm: "CONVERT", limit: 50, cursor: "c1" },
      { confirm: "CONVERT", limit: 50, cursor: "c1" },
    ]);
  });

  it("never says all done while the server still reports customers left, even after Continue (failed row behind the cursor)", async () => {
    const { calls } = renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: sequence(counts(60), counts(10), counts(1), counts(1)),
      [RUN]: sequence(batch(49, 1, 11, "c1", false), SERVER_ERROR, batch(9, 0, 1, null, true), batch(0, 1, 1, null, true)),
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/60 customers will get a new customer ID/);
    await confirm(dialog);
    expect((await within(dialog).findAllByText(/10 customers still have an old-format ID\./)).length).toBeGreaterThan(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await within(dialog).findByText("Finished, with some problems")).toBeInTheDocument();
    expect(within(dialog).queryByText("All done")).not.toBeInTheDocument();
    expect(within(dialog).getAllByText(doneText(9, 1, true)).length).toBeGreaterThan(0);
    // The failure counted before the interruption is kept in the progress.
    expect(progress(dialog, "Converted 9 of 10.")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByText(previewSentence(counts(1)))).toBeInTheDocument();
    await confirm(dialog);
    expect(await within(dialog).findByText("Finished, with some problems")).toBeInTheDocument();
    expect(runInputs(calls).at(-1)).toEqual({ confirm: "CONVERT", limit: 50, cursor: null });
  });

  it("stops after the current batch when asked and continues from the confirmed cursor", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const answers = sequence(batch(50, 0, 70, "c1", false), batch(70, 0, 0, null, true));
    const { calls } = renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: () => counts(120),
      [RUN]: async (input) => { if ((input as { cursor: string | null }).cursor === null) await gate; return answers(input); },
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/120 customers will get a new customer ID/);
    await confirm(dialog);
    const stop = await within(dialog).findByRole("button", { name: "Stop after this batch" });
    expect(within(dialog).queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
    await userEvent.click(stop);
    release();
    expect(await within(dialog).findByText("Stopped")).toBeInTheDocument();
    expect(within(dialog).getByText("50 customers have a new customer ID so far. Select Continue to convert the rest.")).toBeInTheDocument();
    expect(runInputs(calls)).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await within(dialog).findByText("All done")).toBeInTheDocument();
    expect(progress(dialog, "Converted 120 of 120.")).toBeInTheDocument();
    expect(runInputs(calls).at(-1)).toEqual({ confirm: "CONVERT", limit: 50, cursor: "c1" });
  });

  it("reports the server's state when verification is cancelled mid-run", async () => {
    renderCustomers({
      "identity.admin.customers.list": list,
      [PREVIEW]: sequence(counts(120), counts(70)),
      [RUN]: sequence(batch(50, 0, 70, "c1", false), STEP_UP),
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/120 customers will get a new customer ID/);
    await confirm(dialog);
    const verify = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await userEvent.click(within(verify).getByRole("button", { name: "Cancel" }));
    expect(await within(dialog).findByText("Verification was cancelled")).toBeInTheDocument();
    expect(within(dialog).getAllByText("The conversion stopped early. 70 customers still have an old-format ID.").length).toBeGreaterThan(0);
    expect(within(dialog).queryByText(/Nothing else was changed/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Continue" })).toBeInTheDocument();
  });
});
