/**
 * Increment 10 (D2.6) — console phase "Acknowledgement" block. Synthetic data only (Zeus Greene, project Ice Queen).
 * Fixture-backed tRPC over a fake fetch; axe light + dark via pageA11y.
 */
import { screen, waitFor, within } from "@testing-library/react";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { useEffect, type ReactElement } from "react";
import { describe, expect, it } from "vitest";
import type { AppRouter } from "@server/trpc/root";
import { TRPCProvider } from "@/lib/trpc";
import { pageA11y } from "@/test/a11y";
import { createTestQueryClient, renderUi } from "@/ui/testing";
import { OrderPhaseConsolePanel } from "./OrderPhaseConsolePanel";
import { PhaseAcknowledgementBlock, askedText, type PhaseForAcknowledgement } from "./PhaseAcknowledgementBlock";

const orderId = "01JD0000000000000000000010";
const receiptId = "01JD0000000000000000000503";
const policyPublicId = "01JD0000000000000000000401";
const submittedAt = new Date("2026-11-24T13:00:00Z").toISOString();
const acceptedAt = new Date("2026-11-24T12:59:58Z").toISOString();
type Fixtures = Record<string, (input: unknown) => unknown>;
type Ack = PhaseForAcknowledgement["acknowledgement"];

const ack = (patch: Partial<Ack> = {}): Ack => ({
  policy: "required", message: "I confirm the Ice Queen files are final.", textSha256: "a".repeat(64), source: "both",
  policyDocument: { policyPublicId, signatureMode: "typed_name" },
  evidence: { acceptancePublicId: receiptId, policyTitle: "Production terms", versionNumber: 3, acceptedAt },
  ...patch,
} as Ack);
const phase = (patch: Partial<PhaseForAcknowledgement> = {}): PhaseForAcknowledgement =>
  ({ progression: "submit_lock", submittedAt, acknowledgement: ack(), ...patch } as PhaseForAcknowledgement);
const receipt = {
  receiptId, order: { id: orderId, reference: "RPCUS-A1B2CJJG5", name: "Ice Queen" }, policy: { id: policyPublicId, title: "Production terms", versionNumber: 3, versionLabel: "3.0" },
  gateKey: "phase:intake", stageKey: "intake", phaseName: "Intake", textSha256: "b".repeat(64), signatureMode: "typed_name", typedName: "Zeus Greene", signerName: "Zeus Greene", acceptedAt,
};

function Host({ children }: { children: React.ReactNode }) {
  useEffect(() => { document.title = "Order RPCUS-A1B2CJJG5 · ReadyPackets"; }, []);
  return <main><h1>Order RPCUS-A1B2CJJG5</h1><h2>Phases</h2><h3>Intake</h3>{children}</main>;
}

function render(ui: ReactElement, fixtures: Fixtures) {
  const queryClient = createTestQueryClient();
  const calls: { path: string; input: unknown }[] = [];
  const client = createTRPCClient<AppRouter>({
    links: [httpBatchLink({
      url: "https://portal.example.test/rpc", transformer: superjson,
      fetch: async (request, options) => {
        const url = new URL(String(request));
        const data = JSON.parse((typeof options?.body === "string" ? options.body : url.searchParams.get("input")) ?? "{}") as
          Record<string, Parameters<typeof superjson.deserialize>[0]>;
        const results = url.pathname.slice("/rpc/".length).split(",").map((path, index) => {
          const raw = data[index];
          const input = raw ? superjson.deserialize(raw) : undefined;
          calls.push({ path, input });
          const handle = fixtures[path];
          return handle ? { result: { data: superjson.serialize(handle(input)) } }
            : { error: superjson.serialize({ message: "missing fixture", code: -32004, data: { code: "NOT_FOUND", path } }) };
        });
        return Response.json(results);
      },
    })],
  });
  const rendered = renderUi(<Host>{ui}</Host>, {
    queryClient, wrapper: (node) => <TRPCProvider trpcClient={client} queryClient={queryClient}>{node}</TRPCProvider>,
  });
  return { ...rendered, calls };
}

const block = () => screen.getByRole("region", { name: "Acknowledgement" });
const value = (term: string) => within(block()).getByText(term, { selector: "dt" }).nextElementSibling;

describe("phase acknowledgement block", () => {
  it("shows what was asked, what was accepted, by whom, when, the version and the receipt link", async () => {
    const { calls } = render(<PhaseAcknowledgementBlock phase={phase()} />, { "compliance.acceptance.receipt": () => receipt });
    expect(await screen.findByText("Zeus Greene, typed signature")).toBeInTheDocument();
    expect(value("What was asked")).toHaveTextContent("Required: a policy and a note, signed by typing their full name");
    expect(value("Note")).toHaveTextContent("I confirm the Ice Queen files are final.");
    expect(value("What was accepted")).toHaveTextContent("Production terms, version 3 and the note");
    expect(value("Policy version")).toHaveTextContent("Version 3");
    expect(value("When")?.querySelector("time")).toHaveAttribute("datetime", acceptedAt);
    expect(within(block()).getByRole("link", { name: "Open the acceptance receipt" })).toHaveAttribute("href", `/admin/acceptance-receipts/${receiptId}`);
    expect(calls.find((c) => c.path === "compliance.acceptance.receipt")?.input).toEqual({ receiptId });
    expect(value("By")?.closest("div")).toHaveAttribute("data-clarity-mask", "true");
  });

  it("before submission it says nothing is recorded yet and asks no receipt", async () => {
    const { calls } = render(<PhaseAcknowledgementBlock phase={phase({ submittedAt: null, acknowledgement: ack({ evidence: null, source: "policy", policyDocument: { policyPublicId, signatureMode: "checkbox" } }) })} />, {});
    expect(screen.getByText("Not yet given")).toBeInTheDocument();
    expect(value("What was asked")).toHaveTextContent("Required: a policy, signed by ticking a box");
    expect(value("What was accepted")).toHaveTextContent("Nothing yet. The customer acknowledges when they submit this phase.");
    expect(within(block()).queryByText("By")).toBeNull();
    expect(within(block()).queryByRole("link")).toBeNull();
    expect(within(block()).queryByText("Note")).toBeNull();
    await waitFor(() => expect(calls).toHaveLength(0));
  });

  it("a note-only phase names the order owner and the submission time", () => {
    render(<PhaseAcknowledgementBlock phase={phase({ acknowledgement: ack({ source: "message", policyDocument: null, evidence: null }) })} />, {});
    expect(value("What was asked")).toHaveTextContent("Required: a note you wrote");
    expect(value("What was accepted")).toHaveTextContent("The note");
    expect(value("By")).toHaveTextContent("The order owner");
    expect(value("When")?.querySelector("time")).toHaveAttribute("datetime", submittedAt);
    expect(within(block()).queryByText("Policy version")).toBeNull();
  });

  it("an optional policy left unaccepted says so", () => {
    render(<PhaseAcknowledgementBlock phase={phase({ acknowledgement: ack({ policy: "optional", source: "policy", evidence: null }) })} />, {});
    expect(value("What was asked")).toHaveTextContent(/^Optional: a policy/);
    expect(value("What was accepted")).toHaveTextContent("The policy was not accepted (it was optional)");
  });

  it("without a receipt id (not shared with this viewer) shows the version but no link and asks no receipt", async () => {
    const { calls } = render(<PhaseAcknowledgementBlock phase={phase({ acknowledgement: ack({ evidence: { policyTitle: null, versionNumber: 4, acceptedAt } }) })} />, {});
    expect(value("What was accepted")).toHaveTextContent("The policy, version 4 and the note");
    expect(value("By")).toHaveTextContent("The order owner");
    expect(within(block()).queryByRole("link")).toBeNull();
    await waitFor(() => expect(calls).toHaveLength(0));
  });

  it("falls back to the order owner when the receipt cannot be read", async () => {
    render(<PhaseAcknowledgementBlock phase={phase()} />, {});
    await waitFor(() => expect(value("By")).toHaveTextContent(/^The order owner$/));
  });

  it("renders nothing for policy none or an older payload without the block", () => {
    render(<><PhaseAcknowledgementBlock phase={phase({ acknowledgement: ack({ policy: "none" }) })} />
      <PhaseAcknowledgementBlock phase={{ progression: "submit_lock", submittedAt } as PhaseForAcknowledgement} /></>, {});
    expect(screen.queryByRole("region", { name: "Acknowledgement" })).toBeNull();
  });

  it("explains that a Next phase asks nothing", () => {
    render(<PhaseAcknowledgementBlock phase={phase({ progression: "next", submittedAt: null, acknowledgement: ack({ evidence: null }) })} />, {});
    expect(within(block()).getByText("This phase uses Next, so the customer is not asked to acknowledge anything.")).toBeInTheDocument();
  });

  it("askedText treats an absent source as a note", () => {
    expect(askedText(ack({ source: undefined, policyDocument: null }))).toBe("Required: a note you wrote");
  });

  it("is mounted in the console phase panel", async () => {
    render(<OrderPhaseConsolePanel orderId={orderId} />, {
      "orders.stages.workspace": () => ({
        orderId, version: 5, currentStageKey: "intake", derived: false,
        progress: { percent: 0, currentIndex: 0, canceled: false, total: 1, currentLabel: "Intake" },
        stages: [{
          key: "intake", staffLabel: "Intake review", customerLabel: "Intake", index: 0, state: "submitted", completed: false, locked: true, viewable: true,
          progression: "submit_lock", actions: { answerQuestions: false }, acknowledgement: ack(), submittedAt, review: null, canReview: false, canReopen: false,
        }],
      }),
      "compliance.acceptance.receipt": () => receipt,
    });
    expect(await screen.findByRole("region", { name: "Acknowledgement" })).toBeInTheDocument();
    expect(await screen.findByText("Zeus Greene, typed signature")).toBeInTheDocument();
  });
});

pageA11y("console phase acknowledgement block (accepted)", async () => {
  render(<PhaseAcknowledgementBlock phase={phase()} />, { "compliance.acceptance.receipt": () => receipt });
  await screen.findByText("Zeus Greene, typed signature");
});
pageA11y("console phase acknowledgement block (not yet given)", () => {
  render(<PhaseAcknowledgementBlock phase={phase({ submittedAt: null, acknowledgement: ack({ evidence: null }) })} />, {});
  expect(screen.getByText("Not yet given")).toBeInTheDocument();
});
