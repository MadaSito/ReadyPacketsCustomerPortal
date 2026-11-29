import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { WorkflowStage } from "@shared/workflowStages";
import { expectNoAxeViolations, renderUi } from "../testing";
import { ThemeProvider } from "../theme";
const published = vi.hoisted(() => ({ list: [] as { documentPublicId: string; title: string; versionNumber: number }[] }));
vi.mock("@/lib/trpc", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTRPC: () => ({
    compliance: { policies: { listPublished: { queryOptions: () => ({ queryKey: ["compliance", "policies", "listPublished"], queryFn: () => Promise.resolve(published.list) }) } } },
  }),
}));

import { ACK_POLICY_EXPLANATION, ACK_POLICY_UNAVAILABLE_ERROR, normalizeAck } from "./AcknowledgementSection";
import { PhaseForm, newStage, type PhaseAckPolicyData, type PhaseStatusOption } from "./index";

const NDA = "01JQ7ZP3V4B5C6D7E8F9G0H1JK";
const TERMS = "01JQ7ZP3V4B5C6D7E8F9G0H1JM";
const GONE = "01JQ7ZP3V4B5C6D7E8F9G0H1JN";

const POLICIES: PhaseAckPolicyData = {
  options: [
    { policyPublicId: NDA, title: "Ice Queen mutual NDA", versionNumber: 3, available: true },
    { policyPublicId: TERMS, title: "Service terms", versionNumber: 1, available: true },
  ],
  policyCentreHref: "/admin/policies",
};

const STATUSES: PhaseStatusOption[] = [
  { key: "intake", label: "Intake", category: "working", tone: "info", color: "purple" },
  { key: "review", label: "Review", category: "working", tone: "warning", color: "not-a-colour" },
  { key: "done", label: "Done", category: "done" },
];

type Ack = WorkflowStage["acknowledgement"];

function stage(ack: Ack, progression: WorkflowStage["progression"] = "submit_lock"): WorkflowStage {
  return { ...newStage([], "intake"), key: "intake", customerLabel: "Intake", staffLabel: "Intake", acknowledgement: ack, progression };
}

function Harness({ ack, onAck, policies, errors = {}, progression }: {
  ack: Ack; onAck?: (next: Ack) => void; policies?: PhaseAckPolicyData | "query"; errors?: Record<string, string>; progression?: WorkflowStage["progression"];
}) {
  const [value, setValue] = useState(stage(ack, progression));
  return (
    <main>
      <PhaseForm
        stage={value}
        index={0}
        idPrefix="t"
        statusOptions={STATUSES}
        takenStatuses={new Map()}
        workflowStatusKeys={["intake", "review", "done"]}
        errors={errors}
        ackPolicies={policies === "query" ? undefined : (policies ?? POLICIES)}
        onChange={(next) => {
          setValue(next);
          onAck?.(next.acknowledgement);
        }}
      />
    </main>
  );
}

const region = () => screen.getByRole("group", { name: "Customer submission acknowledgement" });

describe("increment 10 D2.4: phase acknowledgement section", () => {
  it("None shows only the level; Required offers the three sources and keeps today's note with its counter", async () => {
    const user = userEvent.setup();
    const onAck = vi.fn();
    renderUi(<Harness ack={{ policy: "none" }} onAck={onAck} />);
    expect(within(region()).queryByRole("radiogroup")).toBeNull();
    await user.selectOptions(within(region()).getByLabelText("Acknowledgement policy"), "required");
    expect(onAck).toHaveBeenLastCalledWith({ policy: "required" });
    const sources = within(region()).getByRole("group", { name: "What the customer acknowledges" });
    expect(within(sources).getByRole("radio", { name: "A note you write" })).toBeChecked();
    expect(within(sources).getByRole("radio", { name: "A policy from the policy centre" })).toBeInTheDocument();
    expect(within(sources).getByRole("radio", { name: "Both, the policy and a note" })).toBeInTheDocument();
    const note = within(region()).getByLabelText("Acknowledgement message");
    expect(note).toHaveAttribute("maxLength", "2000");
    await user.type(note, "Zeus Greene");
    expect(onAck).toHaveBeenLastCalledWith({ policy: "required", message: "Zeus Greene" });
    expect(within(region()).getByText("11 of 2,000 characters")).toBeInTheDocument();
    expect(within(region()).queryByLabelText(/^Policy/)).toBeNull();
  });

  it("policy source: select of published policies with versions, policy centre link, signing choice and the explanation", async () => {
    const user = userEvent.setup();
    const onAck = vi.fn();
    renderUi(<Harness ack={{ policy: "required", message: "Old note" }} onAck={onAck} />);
    await user.click(within(region()).getByRole("radio", { name: "A policy from the policy centre" }));
    expect(onAck).toHaveBeenLastCalledWith({ policy: "required", source: "policy" });
    expect(within(region()).queryByLabelText("Acknowledgement message")).toBeNull();

    const select = within(region()).getByRole("combobox", { name: /^Policy/ });
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(["Choose a policy", "Ice Queen mutual NDA (version 3)", "Service terms (version 1)"]);
    await user.selectOptions(select, NDA);
    expect(onAck).toHaveBeenLastCalledWith({ policy: "required", source: "policy", policyPublicId: NDA });

    const link = within(region()).getByRole("link", { name: /Open the policy centre/ });
    expect(link).toHaveAttribute("href", "/admin/policies");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveTextContent("(opens in a new tab)");

    const signs = within(region()).getByRole("group", { name: "How the customer signs" });
    expect(within(signs).getByRole("radio", { name: "Tick a box" })).toBeChecked();
    await user.click(within(signs).getByRole("radio", { name: "Type their full name" }));
    expect(onAck).toHaveBeenLastCalledWith({ policy: "required", source: "policy", policyPublicId: NDA, signatureMode: "typed_name" });
    await user.click(within(signs).getByRole("radio", { name: "Tick a box" }));
    expect(onAck).toHaveBeenLastCalledWith({ policy: "required", source: "policy", policyPublicId: NDA });
    expect(within(region()).getByText(ACK_POLICY_EXPLANATION)).toBeInTheDocument();
  });

  it("both: policy and note together; back to the note clears policy and signature", async () => {
    const user = userEvent.setup();
    const onAck = vi.fn();
    renderUi(<Harness ack={{ policy: "optional", source: "both", policyPublicId: TERMS, signatureMode: "typed_name", message: "Thanks" }} onAck={onAck} />);
    expect(within(region()).getByRole("combobox", { name: /^Policy/ })).toHaveValue(TERMS);
    expect(within(region()).getByLabelText("Acknowledgement message")).toHaveValue("Thanks");
    await user.click(within(region()).getByRole("radio", { name: "A note you write" }));
    expect(onAck).toHaveBeenLastCalledWith({ policy: "optional", message: "Thanks" });
    expect(within(region()).queryByRole("combobox", { name: /^Policy/ })).toBeNull();
  });

  it("a chosen policy that is no longer published shows as (not available) with the error at the field; a server issue wins", () => {
    const { unmount } = renderUi(<Harness ack={{ policy: "required", source: "policy", policyPublicId: GONE }} />);
    const select = within(region()).getByRole("combobox", { name: /^Policy/ });
    expect(select).toHaveValue(GONE);
    expect(within(select).getByRole("option", { name: "Chosen policy (not available)" })).toBeInTheDocument();
    expect(select).toHaveAttribute("aria-invalid", "true");
    expect(within(region()).getByText(ACK_POLICY_UNAVAILABLE_ERROR)).toBeInTheDocument();
    unmount();
    renderUi(
      <Harness
        ack={{ policy: "required", source: "policy", policyPublicId: GONE }}
        policies={{ ...POLICIES, options: [...POLICIES.options, { policyPublicId: GONE, title: "Old privacy notice", versionNumber: 2, available: false }] }}
        errors={{ "acknowledgement.policyPublicId": "The policy for this phase is not available." }}
      />,
    );
    expect(within(region()).getByRole("option", { name: "Old privacy notice (not available)" })).toBeInTheDocument();
    expect(within(region()).getByText("The policy for this phase is not available.")).toBeInTheDocument();
    expect(within(region()).queryByText(ACK_POLICY_UNAVAILABLE_ERROR)).toBeNull();
  });

  it("while the list loads nothing is called unavailable; an empty list says to publish one first", () => {
    const { unmount } = renderUi(<Harness ack={{ policy: "required", source: "policy", policyPublicId: NDA }} policies={{ ...POLICIES, options: [], status: "loading" }} />);
    expect(within(region()).getByText("Loading published policies…")).toBeInTheDocument();
    expect(within(region()).queryByText(ACK_POLICY_UNAVAILABLE_ERROR)).toBeNull();
    unmount();
    renderUi(<Harness ack={{ policy: "required", source: "policy" }} policies={{ ...POLICIES, options: [] }} />);
    expect(within(region()).getByText(/No customer-facing policy is published yet/)).toBeInTheDocument();
  });

  it("says when the phase uses Next (nothing is asked) and None clears every acknowledgement field", async () => {
    const user = userEvent.setup();
    const onAck = vi.fn();
    renderUi(<Harness ack={{ policy: "required", source: "both", policyPublicId: NDA, message: "Hi" }} progression="next" onAck={onAck} />);
    expect(within(region()).getByText(/This phase uses Next, so nothing is asked/)).toBeInTheDocument();
    await user.selectOptions(within(region()).getByLabelText("Acknowledgement policy"), "none");
    expect(onAck).toHaveBeenLastCalledWith({ policy: "none" });
  });

  it("without host data, reads the published policy list only once a policy is chosen", async () => {
    const user = userEvent.setup();
    published.list = [{ documentPublicId: NDA, title: "Ice Queen mutual NDA", versionNumber: 4 }];
    renderUi(<Harness ack={{ policy: "required" }} policies="query" />);
    expect(within(region()).queryByRole("combobox", { name: /^Policy/ })).toBeNull();
    await user.click(within(region()).getByRole("radio", { name: "Both, the policy and a note" }));
    expect(within(region()).getByRole("radio", { name: "Both, the policy and a note" })).toHaveFocus();
    expect(await within(region()).findByRole("option", { name: "Ice Queen mutual NDA (version 4)" })).toBeInTheDocument();
  });

  it("normalizeAck keeps only fields that apply", () => {
    expect(normalizeAck({ policy: "required", source: "message", policyPublicId: NDA, signatureMode: "typed_name", message: "x" })).toEqual({ policy: "required", message: "x" });
    expect(normalizeAck({ policy: "optional", source: "policy", policyPublicId: NDA, signatureMode: "checkbox", message: "x" })).toEqual({ policy: "optional", source: "policy", policyPublicId: NDA });
    expect(normalizeAck({ policy: "none", source: "both", policyPublicId: NDA })).toEqual({ policy: "none" });
  });

  it("status checkboxes show the coloured badge; the checkbox name stays the status label", () => {
    renderUi(<Harness ack={{ policy: "none" }} />);
    const intake = screen.getByRole("checkbox", { name: "Intake" });
    expect(intake).toBeChecked();
    const badge = screen.getByText("Intake", { selector: "[data-rp-status-badge] span" }).parentElement!;
    expect(badge).toHaveAttribute("data-status-color", "purple");
    expect(screen.getByRole("checkbox", { name: "Review" })).toBeInTheDocument();
    expect(screen.getByText("Review", { selector: "[data-rp-status-badge] span" }).parentElement).toHaveAttribute("data-status-color", "auto");
    expect(screen.getByRole("checkbox", { name: "Done" })).toBeInTheDocument();
  });

  it("wraps at 240 px: long names break, the signing choice flows onto new lines, the link is a 44 px target", () => {
    renderUi(<Harness ack={{ policy: "required", source: "both", policyPublicId: NDA }} />);
    const section = region().querySelector("[data-rp-ack-section]") as HTMLElement;
    expect(section.className).toContain("min-w-0");
    expect(region().querySelector("[data-rp-ack-explanation]")?.className).toContain("break-words");
    expect(within(region()).getByRole("group", { name: "How the customer signs" }).querySelector("[role=radiogroup]")?.className).toContain("flex-wrap");
    expect(within(region()).getByRole("link", { name: /Open the policy centre/ }).className).toContain("min-h-11");
  });

  for (const theme of ["light", "dark"] as const) {
    it(`has no axe violations with policy and note (${theme})`, async () => {
      renderUi(
        <ThemeProvider initial={theme}>
          <Harness ack={{ policy: "required", source: "both", policyPublicId: GONE, signatureMode: "typed_name", message: "Ice Queen" }} />
        </ThemeProvider>,
      );
      await expectNoAxeViolations();
    });
  }
});
