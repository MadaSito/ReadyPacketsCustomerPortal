import { act, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import type { AppRouter } from "@server/trpc/root";
import { TRPCProvider } from "@/lib/trpc";
import { pageA11y } from "@/test/a11y";
import { createTestQueryClient, expectNoAxeViolations, renderUi } from "@/ui/testing";
import { OrderListProgress } from "./OrderListProgress";
import { CustomerOrderLayout } from "./CustomerOrderLayout";
import { derivedWaitingKind } from "./CustomerPhaseWizard";
import { DerivedOrderWizard, finishTransition, uploadTotals } from "./DerivedOrderWizard";
import { AcknowledgementDialog, PhaseWizard, SubmitConfirmDialog, type PhaseWizardProps } from "./PhaseWizard";
import { StepWizard } from "./StepWizard";
import {
  POLICY_UNAVAILABLE_MESSAGE, buildSteps, derivedPhaseActionLabel, describeWorkspaceChange, finalPhaseAction, isWritable, normalizeTypedSignature,
  openPhaseLabel, openRequirements, phaseReceiptHref, progressStages, resumeIndex, stepExtensions, stepTitle,
  wizardErrorMessage, type PhasePolicyState, type WizardStage, type WizardWorkspace,
} from "./wizardModel";

const HASH = "a".repeat(64);
const noActions = { uploadDocuments: false, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false };

type StagePatch = Omit<Partial<WizardStage>, "acknowledgement"> & {
  acknowledgement?: Partial<WizardStage["acknowledgement"]>;
};

function stage(index: number, patch: StagePatch = {}): WizardStage {
  const { acknowledgement, ...rest } = patch;
  return {
    key: `phase_${index + 1}`, customerLabel: ["Intake", "Synthesis", "Review"][index] ?? `Phase ${index + 1}`, index,
    state: "future", completed: false, locked: false, viewable: false, progression: "next",
    acknowledgement: {
      policy: "none", source: "message", message: null, textSha256: null, policyDocument: null, evidence: null,
      ...acknowledgement,
    },
    contentMarkdown: null, decisionMessage: null, governance: null, actions: { ...noActions },
    submittedAt: null, review: null, canNext: false, canSubmit: false, canUploadDocument: false, waitingOn: null, canReview: false, canReopen: false, ...rest,
  };
}

function workspace(patch: Partial<WizardWorkspace> = {}, stages?: WizardStage[]): WizardWorkspace {
  const list = stages ?? [
    stage(0, { state: "accepted", completed: true, locked: true, viewable: true, submittedAt: "2026-11-20T10:00:00.000Z", actions: { ...noActions, uploadDocuments: true } }),
    stage(1, { state: "open", viewable: true, contentMarkdown: "Please **record** your story.\n\n- One\n- Two", actions: { ...noActions, answerQuestions: true, recordAudio: true }, canNext: true }),
    stage(2, { futureReason: "PREVIOUS_PHASE_OPEN" }),
  ];
  const currentStageKey = patch.currentStageKey !== undefined ? patch.currentStageKey : "phase_2";
  const current = list.find((s) => s.key === currentStageKey);
  const following = current ? list.find((s) => s.index === current.index + 1) : undefined;
  const defaultNext = following ? { number: following.index + 1, label: following.customerLabel, opensImmediately: false } : null;
  return {
    orderId: "01JTESTORDER00000000000001", version: 7, workflowFormat: 3, derived: false,
    progress: { percent: 40, canceled: false, currentIndex: 1, total: 3, currentLabel: "Synthesis" },
    currentStageKey, orderLocked: false, next: defaultNext, stages: list, customerAcknowledgementsPending: 0, ...patch,
  };
}

function setup(ws: WizardWorkspace, overrides: Partial<PhaseWizardProps> = {}) {
  const props: PhaseWizardProps = {
    workspace: ws,
    renderAction: (action, s, readOnly) => <p data-testid={`action-${action}`}>{`${action} for ${s.key}${readOnly ? " (read only)" : ""}`}</p>,
    onNext: vi.fn(async () => undefined),
    onSubmit: vi.fn(async () => undefined),
    busy: false,
    error: null,
    ...overrides,
  };
  renderUi(<PhaseWizard {...props} />);
  return props;
}

describe("phase wizard model", () => {
  it("maps stages to stepper states with the future reason", () => {
    expect(progressStages(workspace()).map((s) => [s.state, s.note])).toEqual([
      ["done", undefined], ["current", undefined], ["upcoming", "Opens when the previous phase is complete"],
    ]);
  });
  it("adds no stepper note for NOT_REACHED (it would repeat the state text)", () => {
    const ws = workspace({}, [stage(0, { state: "open" }), stage(1, { futureReason: "NOT_REACHED" })]);
    expect(progressStages({ ...ws, currentStageKey: "phase_1" }).map((s) => s.note)).toEqual([undefined, undefined]);
  });
  it("describes changes found on a later read", () => {
    const before = workspace();
    expect(describeWorkspaceChange(before, before)).toBeNull();
    const moved = { ...before, version: before.version + 1, currentStageKey: before.stages[2]!.key };
    expect(describeWorkspaceChange(before, moved)).toBe(`This order was updated. The current phase is now ${before.stages[2]!.customerLabel}.`);
    expect(describeWorkspaceChange(before, { ...before, version: before.version + 1, currentStageKey: null })).toBe("This order was updated. All phases are complete.");
  });
  it("only the current open stage is writable; canceled or locked orders are read-only", () => {
    const ws = workspace();
    expect(isWritable(ws, ws.stages[1]!)).toBe(true);
    expect(isWritable(ws, ws.stages[0]!)).toBe(false);
    expect(isWritable(workspace({ orderLocked: true }), ws.stages[1]!)).toBe(false);
    expect(isWritable(workspace({ progress: { ...ws.progress, canceled: true } }), ws.stages[1]!)).toBe(false);
  });
  it("maps reason codes, falling back to the server's safe message", () => {
    expect(wizardErrorMessage("STALE_VERSION", "x")).toMatch(/changed in the meantime/);
    expect(wizardErrorMessage("SOMETHING_NEW", "Safe text")).toBe("Safe text");
    expect(wizardErrorMessage(undefined, undefined)).toMatch(/Something went wrong/);
  });
});

describe("phase wizard guards (lead QA rulings 5 and 3)", () => {
  it("keeps the current phase open while files are pending and says why", async () => {
    setup(workspace(), { pendingUploads: (key) => (key === "phase_2" ? 2 : 0) });
    await userEvent.setup().click(screen.getByRole("button", { name: /Intake.*review/ }));
    expect(screen.getByRole("heading", { level: 3, name: "Synthesis" })).toBeInTheDocument();
    const notices = screen.getAllByText("2 files are selected but not uploaded yet. Upload them or clear the selection.");
    expect(notices.some((n) => n.closest("[tabindex='-1']") === document.activeElement)).toBe(true);
  });
  it("a reopened phase shows only the reopened notice, not the earlier acceptance", () => {
    const ws = workspace();
    ws.stages[1] = { ...ws.stages[1]!, state: "reopened", review: { outcome: "accepted", note: null, at: "2026-11-21T10:00:00.000Z" } };
    setup(ws);
    expect(screen.queryByText("Our team accepted this phase.")).toBeNull();
    expect(screen.getAllByText("This phase was reopened. Make your changes, then continue.")).toHaveLength(1);
  });
  it("a reopened phase with changes requested shows one notice with the reviewer note", () => {
    const ws = workspace();
    ws.stages[1] = { ...ws.stages[1]!, state: "reopened", review: { outcome: "changes_requested", note: "Add page two.", at: "2026-11-21T10:00:00.000Z" } };
    setup(ws);
    expect(screen.getByText("Add page two.")).toBeInTheDocument();
    expect(screen.getAllByText("Our team asked for changes. Update this phase and submit it again.")).toHaveLength(1);
  });
  it("a phase left through a status action points to the options below", () => {
    const ws = workspace();
    ws.stages[1] = { ...ws.stages[1]!, canNext: false, waitingOn: "status_action" };
    setup(ws);
    expect(screen.getByText("When you're ready, choose one of the options below.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  });
  it("a team phase shows the waiting text and no Next", () => {
    const ws = workspace();
    ws.stages[1] = { ...ws.stages[1]!, canNext: false, waitingOn: "team", actions: { ...noActions } };
    setup(ws);
    expect(screen.queryByText("There is nothing to upload or answer in this phase.")).toBeNull();
    expect(screen.getByRole("heading", { level: 4, name: "We are working on this phase" })).toBeInTheDocument();
    expect(screen.getByText("Our team is working on this step. Nothing is needed from you right now. Next: Review.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  });
  it("a payment phase shows one waiting screen with the Pay now action", () => {
    const ws = workspace();
    ws.stages[1] = { ...ws.stages[1]!, canNext: false, waitingOn: "payment" };
    setup(ws, { paymentAction: <a href="/invoices/inv_open">Pay now</a> });
    expect(screen.getByRole("heading", { level: 4, name: "Waiting for your payment" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Pay now" })).toHaveAttribute("href", "/invoices/inv_open");
  });
});

describe("step model (D6)", () => {
  const none = { present: false, required: 0, provided: 0 };
  it("keeps only the steps the phase needs, in order, and always ends with review", () => {
    const steps = buildSteps({ accept: { present: true, required: 1, provided: 0 }, questions: none, documents: { present: true, required: 2, provided: 1 }, audio: none });
    expect(steps.map((s) => s.key)).toEqual(["documents", "review"]);
    expect(stepTitle(steps[0]!, 0, steps.length)).toBe("Step 1 of 2: Upload documents");
    expect(stepTitle(steps[1]!, 1, steps.length)).toBe("Step 2 of 2: Review and accept");
    expect(steps[0]!.blockedReason).toBe("Upload 1 more file to continue.");
    expect(steps[1]!.blockedReason).toBe("Tick the box to accept before you continue.");
    expect(openRequirements(steps).map((s) => s.key)).toEqual(["documents"]);
    expect(resumeIndex(steps)).toBe(0);
  });
  it("optional uploads never block; pending uploads do; resume skips done steps", () => {
    const steps = buildSteps({
      accept: { present: true, required: 0, provided: 0 }, questions: { present: true, required: 0, provided: 0 },
      documents: { present: true, required: 0, provided: 0 }, audio: { present: true, required: 0, provided: 3, pending: 1 },
    });
    expect(steps.find((s) => s.key === "documents")).toMatchObject({ complete: false, blockedReason: null });
    expect(steps.find((s) => s.key === "audio")!.blockedReason).toMatch(/selected but not uploaded/);
    expect(resumeIndex(steps)).toBe(1);
    expect(resumeIndex(buildSteps({ accept: none, questions: none, documents: none, audio: none }))).toBe(0);
  });
  it("narrows upload extensions to the step kind, the server policy and the slot", () => {
    expect(stepExtensions(
      { extensions: ["pdf", "png", "csv", "mp3"], documentExtensions: ["pdf", "png", "csv"], audioExtensions: ["mp3"] },
      "document",
    )).toEqual(["pdf", "png", "csv"]);
    expect(stepExtensions(
      { extensions: ["pdf", "csv", "mp3", "wav"], documentExtensions: ["pdf", "csv"], audioExtensions: ["mp3", "wav"] },
      "document",
      ["csv", "pdf"],
    )).toEqual(["pdf", "csv"]);
    expect(stepExtensions(
      { extensions: ["pdf", "mp3", "wav"], documentExtensions: ["pdf"], audioExtensions: ["mp3", "wav"] },
      "audio",
      ["mp3"],
    )).toEqual(["mp3"]);
    expect(stepExtensions(
      { extensions: ["pdf", "csv"], documentExtensions: ["pdf", "csv"], audioExtensions: [] },
      "audio",
    )).toEqual([]);
  });
  it("derived orders: Finish uses the one forward change; upload totals count toward minimums", () => {
    const t = (to: string, destructive = false, requiresNote = false) => ({ to, label: to, actionLabel: null, requiresNote, destructive }) as unknown as Parameters<typeof finishTransition>[0][number];
    expect(finishTransition([t("submitted"), t("canceled", true)])?.to).toBe("submitted");
    expect(finishTransition([t("submitted"), t("review")])).toBeNull();
    expect(finishTransition([t("submitted", false, true)])).toBeNull();
    expect(uploadTotals([
      { kind: "document", minCount: 2, count: 5, waived: false }, { kind: "audio", minCount: 1, count: 0, waived: false },
      { kind: "document", minCount: 0, count: 1, waived: false }, { kind: "document", minCount: 3, count: 0, waived: true },
    ] as Parameters<typeof uploadTotals>[0], "document")).toEqual({ required: 2, provided: 3 });
  });
  it("derived waiting kinds", () => {
    const ws = workspace();
    expect(derivedWaitingKind(ws)).toBe("team");
    expect(derivedWaitingKind({ ...ws, currentStageKey: null })).toBe("delivered");
    expect(derivedWaitingKind({ ...ws, progress: { ...ws.progress, canceled: true } })).toBe("canceled");
    ws.stages[1] = { ...ws.stages[1]!, waitingOn: "payment" };
    expect(derivedWaitingKind(ws)).toBe("payment");
  });
});

describe("StepWizard", () => {
  const steps = buildSteps({
    accept: { present: true, required: 1, provided: 0 }, questions: { present: true, required: 1, provided: 0 },
    documents: { present: true, required: 0, provided: 0 }, audio: { present: false, required: 0, provided: 0 },
  });
  it("is an ordered list with the current step, written states, a disabled Next with its reason, and moves focus", async () => {
    const run = vi.fn();
    renderUi(<StepWizard label="Steps in Intake" steps={steps} initialIndex={1} renderStep={(k) => <p>{`content ${k}`}</p>}
      final={{ label: "Submit Intake", run, busy: false, disabledReason: "Complete the steps marked Not done first." }} />);
    const list = screen.getByRole("list", { name: "Steps in Intake" });
    expect(list.tagName).toBe("OL");
    expect(within(list).getAllByRole("listitem")[1]).toHaveAttribute("aria-current", "step");
    expect(within(list).getAllByRole("listitem")[0]).toHaveTextContent("Not done");
    expect(screen.getByRole("heading", { name: "Step 2 of 3: Upload documents" })).toBeInTheDocument();
    expect(screen.getByText("content documents")).toBeVisible();
    expect(screen.getByText("content questions")).not.toBeVisible();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("heading", { name: "Step 1 of 3: Questions" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    const next = screen.getByRole("button", { name: "Next" });
    expect(next).toBeDisabled();
    expect(next).toHaveAccessibleDescription("Answer the required question to continue.");
    await user.click(within(list).getAllByRole("button")[2]!);
    expect(screen.getByRole("heading", { name: "Step 3 of 3: Review and accept" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Submit Intake" })).toHaveAccessibleDescription("Complete the steps marked Not done first.");
    expect(run).not.toHaveBeenCalled();
    await expectNoAxeViolations();
  });
  it("summarises errors at the top; a step error opens that step", async () => {
    renderUi(<StepWizard label="Steps" steps={steps} initialIndex={2} renderStep={() => null}
      final={{ label: "Submit Intake", run: () => undefined, busy: false }} errors={[{ message: "Network problem." }, { message: "Answer questions first.", step: "questions" }]} />);
    expect(screen.getByRole("alert", { name: "Please check the following" })).toHaveFocus();
    await userEvent.setup().click(screen.getByRole("button", { name: "Answer questions first." }));
    expect(screen.getByRole("heading", { name: "Step 1 of 3: Questions" })).toHaveFocus();
  });
});

describe("CustomerOrderLayout", () => {
  it("shows the wizard first and the details behind a disclosure; a deep link opens them", async () => {
    const { unmount } = renderUi(<CustomerOrderLayout wizard={<p>Wizard</p>} details={<p>Tabs</p>} deepLink={null} />);
    const toggle = screen.getByRole("button", { name: "Order details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Tabs")).toBeNull();
    await userEvent.setup().click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Tabs")).toBeVisible();
    unmount();
    renderUi(<CustomerOrderLayout wizard={<p>Wizard</p>} details={<p>Tabs</p>} deepLink="files" />);
    expect(screen.getByRole("button", { name: "Order details" })).toHaveAttribute("aria-expanded", "true");
  });
});

describe("PhaseWizard", () => {
  it("shows progress, the current phase, safe instructions and only the enabled actions", () => {
    setup(workspace());
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByRole("heading", { level: 3, name: "Synthesis" })).toBeInTheDocument();
    // Phase overview carries the instructions; steps are questions → audio → review (resumes on audio).
    expect(screen.getByRole("region", { name: "Phase overview" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 4, name: "Step 2 of 3: Record or upload audio" })).toBeInTheDocument();
    expect(screen.getByText("record").tagName).toBe("STRONG");
    expect(screen.getByTestId("action-answerQuestions")).toHaveTextContent("answerQuestions for phase_2");
    expect(screen.getByTestId("action-recordAudio")).not.toHaveTextContent("read only");
    expect(screen.queryByTestId("action-uploadDocuments")).toBeNull();
    expect(screen.getByText("Opens when the previous phase is complete")).toBeInTheDocument();
  });

  it("never renders raw HTML from the instructions", () => {
    setup(workspace({}, [stage(0, { state: "open", viewable: true, contentMarkdown: "<img src=x onerror=alert(1)> hello" })].map((s) => s)), {});
    expect(document.querySelector("img")).toBeNull();
  });

  it("Next moves to the review step; Submit phase 2 calls onNext for the current stage", async () => {
    const props = setup(workspace());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("heading", { level: 4, name: "Step 3 of 3: Review and submit" })).toHaveFocus();
    expect(props.onNext).not.toHaveBeenCalled();
    expect(screen.getByText("Review opens after our team has reviewed this phase.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Finish order" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Submit Synthesis" }));
    expect(props.onNext).toHaveBeenCalledWith(expect.objectContaining({ key: "phase_2" }));
  });

  it("required questions block their step and the final action, with the reason written", async () => {
    setup(workspace(), { unansweredRequired: () => [{ questionId: "q1", prompt: "Where were you born?" }] });
    expect(screen.getByRole("heading", { level: 4, name: "Step 1 of 3: Questions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toHaveAccessibleDescription("Answer the required question to continue.");
  });

  it("waits for the step data before choosing where to resume", () => {
    setup(workspace(), { factsReady: () => false });
    expect(screen.getByRole("status", { name: "Loading the steps of this phase" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  });

  it("a completed phase opens read-only from the stepper, with Open phase N: <label> back to the open current phase", async () => {
    setup(workspace());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Intake/ }));
    expect(screen.getByRole("heading", { level: 3, name: "Intake" })).toHaveFocus();
    expect(screen.getByText(/This phase is complete/)).toBeInTheDocument();
    expect(screen.getByTestId("action-uploadDocuments")).toHaveTextContent("(read only)");
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open Synthesis" }));
    expect(screen.getByRole("heading", { level: 3, name: "Synthesis" })).toHaveFocus();
  });

  it("Submit and lock with a required acknowledgement needs the box on the final Review and accept step and sends the server's text hash", async () => {
    const ws = workspace({ currentStageKey: "phase_1" }, [
      stage(0, { state: "open", viewable: true, progression: "submit_lock", canSubmit: true, acknowledgement: { policy: "required", message: "I confirm my story is true.", textSha256: HASH } }),
      stage(1),
    ]);
    const props = setup({ ...ws, progress: { ...ws.progress, currentIndex: 0 } });
    const user = userEvent.setup();
    // Single final step titled "Review and accept": acknowledgement box gates the final button.
    expect(screen.getByRole("heading", { level: 4, name: "Step 1 of 1: Review and accept" })).toBeInTheDocument();
    expect(screen.getByText("I confirm my story is true.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit Intake" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Submit Intake" })).toHaveAccessibleDescription(
      "Tick the box to accept before you continue. Synthesis opens after our team has reviewed this phase.",
    );
    await user.click(screen.getByRole("checkbox", { name: /I have read and accept this/ }));
    await user.click(screen.getByRole("button", { name: "Submit Intake" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        "After you submit, this phase is locked. You can still read what you sent, but you cannot change it unless an administrator reopens the phase.",
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("Synthesis opens after our team has reviewed this phase.")).toBeInTheDocument();
    expect(props.onSubmit).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Submit Intake" }));
    expect(props.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ key: "phase_1" }), { accepted: true, textSha256: HASH });
    await expectNoAxeViolations();
  });

  it("Cancel keeps the phase open and sends nothing; the review note is masked for analytics", async () => {
    const ws = workspace({ currentStageKey: "phase_1" }, [
      stage(0, { state: "reopened", viewable: true, progression: "submit_lock", canSubmit: true, acknowledgement: { policy: "optional", message: null, textSha256: HASH },
        review: { outcome: "changes_requested", note: "Add page two.", at: "2026-11-21T10:00:00.000Z" } }),
    ]);
    const props = setup(ws);
    expect(screen.getByText("Add page two.")).toHaveAttribute("data-clarity-mask", "true");
    expect(screen.getByText("Add page two.")).toHaveClass("ph-no-capture");
    const user = userEvent.setup();
    // Last (only) phase with optional acknowledgement -> final step "Review and accept" with "Submit Intake".
    expect(screen.getByRole("heading", { level: 4, name: "Step 1 of 1: Review and accept" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Submit Intake" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(props.onSubmit).not.toHaveBeenCalled();
  });

  it("policy none: only the review step; Submit phase 1 sends no acknowledgement on the last phase", async () => {
    const ws = workspace({ currentStageKey: "phase_1" }, [stage(0, { state: "open", viewable: true, progression: "submit_lock", canSubmit: true })]);
    const props = setup(ws);
    const user = userEvent.setup();
    expect(screen.getByRole("heading", { level: 4, name: "Step 1 of 1: Review and submit" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    const submitBtn = screen.getByRole("button", { name: "Submit Intake" });
    expect(submitBtn).toHaveAccessibleDescription("This completes your order.");
    await user.click(submitBtn);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Submit Intake" }));
    expect(props.onSubmit).toHaveBeenCalledWith(expect.anything(), undefined);
  });

  it("a rejected Submit closes the dialog and puts focus on the error summary, not the Submit opener", async () => {
    const ws = workspace({ currentStageKey: "phase_1" }, [stage(0, { state: "open", viewable: true, progression: "submit_lock", canSubmit: true })]);
    function Harness() {
      const [error, setError] = useState<string | null>(null);
      return (
        <PhaseWizard
          workspace={ws}
          renderAction={() => null}
          onNext={async () => undefined}
          onSubmit={async () => { setError("Someone else changed this order. Please try again."); throw new Error("conflict"); }}
          busy={false}
          error={error}
        />
      );
    }
    renderUi(<Harness />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Submit Intake" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Submit Intake" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const summary = screen.getByRole("alert", { name: "Please check the following" });
    await waitFor(() => expect(summary).toHaveFocus());
    expect(within(summary).getByText("Someone else changed this order. Please try again.")).toBeInTheDocument();
  });

  it("a submitted (locked) current phase is read-only and explains why; changes requested shows the note", () => {
    const ws = workspace({ currentStageKey: "phase_1", progress: { percent: 0, canceled: false, currentIndex: 0, total: 2, currentLabel: "Intake" } }, [
      stage(0, { state: "submitted", locked: true, viewable: true, submittedAt: "2026-11-20T10:00:00.000Z", review: { outcome: "changes_requested", note: "Please add the second page.", at: "2026-11-21T10:00:00.000Z" }, actions: { ...noActions, uploadDocuments: true } }),
      stage(1),
    ]);
    setup(ws);
    expect(screen.getByText(/It is locked while our team reviews it/)).toBeInTheDocument();
    expect(screen.getByText("Please add the second page.")).toBeInTheDocument();
    expect(screen.getByTestId("action-uploadDocuments")).toHaveTextContent("(read only)");
    expect(screen.queryByRole("button", { name: /Submit|Next/ })).toBeNull();
  });

  it("canceled orders show the frozen progress and no actions; errors are announced", () => {
    const ws = workspace();
    setup({ ...ws, progress: { ...ws.progress, canceled: true } }, { error: "This order changed in the meantime." });
    expect(screen.getByText(/This order was canceled/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    expect(screen.getByText("This order changed in the meantime.")).toBeInTheDocument();
  });

  it("all phases complete", () => {
    setup(workspace({ currentStageKey: null, progress: { percent: 100, canceled: false, currentIndex: -1, total: 1, currentLabel: null } }, [stage(0, { state: "accepted", completed: true, viewable: true })]));
    expect(screen.getByText("All phases are complete")).toBeInTheDocument();
  });

  pageA11y("phase wizard", () => {
    document.title = "Order · ReadyPackets";
    renderUi(
      <main>
        <h1>Order</h1>
        <PhaseWizard workspace={workspace()} renderAction={() => <p>Action</p>} onNext={async () => undefined} onSubmit={async () => undefined} busy={false} error={null} />
      </main>,
    );
  });
});

describe("OrderListProgress", () => {
  it("names each bar after its order and describes the current phase", async () => {
    renderUi(<ul><li><OrderListProgress name="Smith family" progressPercent={40} phaseLabel="Synthesis" phaseIndex={1} phaseTotal={5} /></li></ul>);
    const bar = screen.getByRole("progressbar", { name: "Progress of Smith family" });
    expect(bar).toHaveAttribute("aria-valuetext", "40 percent, step 2 of 5: Synthesis");
    await expectNoAxeViolations();
  });
  it("shows nothing for rows without a phase model; canceled is said in words", () => {
    const { container } = renderUi(<OrderListProgress name="Old" progressPercent={null} phaseLabel={null} phaseIndex={null} phaseTotal={null} />);
    expect(container.querySelector("[role=progressbar]")).toBeNull();
    renderUi(<OrderListProgress name="Gone" progressPercent={60} phaseLabel="Review" phaseIndex={2} phaseTotal={3} canceled />);
    expect(screen.getByRole("progressbar", { name: "Progress of Gone" }).getAttribute("aria-valuetext")).toMatch(/canceled/);
  });
});

describe("D2.5 phase policy acknowledgement", () => {
  const ORDER_ID = "01JTESTORDER00000000000001";
  const POLICY_ID = "01JTESTPOLICY0000000000001";
  const VERSION_ID = "01JTESTVERSION000000000001";
  const RECEIPT_ID = "01JTESTRECEIPT000000000001";
  const POLICY_HASH = "b".repeat(64);
  const NOTE_HASH = "c".repeat(64);

  function policyState(overrides: Partial<PhasePolicyState> = {}): PhasePolicyState {
    return {
      orderId: ORDER_ID,
      stageKey: "phase_1",
      phaseName: "Intake",
      required: true,
      signatureMode: "checkbox",
      expectedSignerName: null,
      available: true,
      policy: {
        id: POLICY_ID,
        title: "Document Handling Policy",
        versionId: VERSION_ID,
        versionNumber: 3,
        versionLabel: "3.0",
        effectiveAt: "2026-11-15T00:00:00.000Z",
        contentFormat: "safe_markdown",
        text: "## Document Handling\n\nKeep synthetic Ice Queen records safe. <script>alert(1)</script>",
        textSha256: POLICY_HASH,
      },
      acceptance: null,
      ...overrides,
    };
  }

  it("normalizes typed signatures identically to the server and encodes receipt hrefs", () => {
    expect(normalizeTypedSignature("  Zeus   Greene  ")).toBe("Zeus Greene");
    expect(normalizeTypedSignature("1")).toBeNull();
    expect(normalizeTypedSignature("12345")).toBeNull();
    expect(normalizeTypedSignature("Zeus\u0000Greene")).toBeNull();
    expect(phaseReceiptHref(RECEIPT_ID)).toBe(`/acceptance-receipts/${RECEIPT_ID}`);
  });

  it("handles required policy-only checkbox in Review and accept, safely renders markdown, and never touches browser storage", async () => {
    const localSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      const ws = workspace({ currentStageKey: "phase_1" }, [
        stage(0, {
          state: "open",
          viewable: true,
          progression: "submit_lock",
          canSubmit: true,
          acknowledgement: {
            policy: "required",
            source: "policy",
            message: null,
            textSha256: null,
            policyDocument: { policyPublicId: POLICY_ID, signatureMode: "checkbox" },
          },
        }),
      ]);
      const props = setup(ws, { phasePolicy: policyState() });
      const user = userEvent.setup();

      expect(screen.getByRole("heading", { level: 5, name: "Document Handling Policy" })).toBeInTheDocument();
      expect(screen.getByText("Version 3")).toBeInTheDocument();
      const region = screen.getByRole("region", { name: "Document Handling Policy, full text" });
      expect(region).toHaveAttribute("tabindex", "0");
      expect(within(region).getByText(/Keep synthetic Ice Queen records safe/)).toBeInTheDocument();
      expect(region.querySelector("script")).toBeNull();

      const policyLink = screen.getByRole("link", { name: "Open in Policies & Agreements (opens in a new tab)" });
      expect(policyLink).toHaveAttribute("href", "/policies");
      expect(policyLink).toHaveAttribute("target", "_blank");
      expect(policyLink).toHaveAttribute("rel", "noopener noreferrer");

      // Single final step: Review and accept; final button is Submit phase 1 (only phase).
      const submitBtn = screen.getByRole("button", { name: "Submit Intake" });
      expect(submitBtn).toBeDisabled();
      expect(submitBtn).toHaveAccessibleDescription("Tick the box to accept before you continue. This completes your order.");

      const policyBox = screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ });
      await user.click(policyBox);
      expect(policyBox).toBeChecked();
      expect(submitBtn).toBeEnabled();

      await user.click(submitBtn);
      const confirm = await screen.findByRole("dialog");
      await user.click(within(confirm).getByRole("button", { name: "Submit Intake" }));

      expect(props.onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ key: "phase_1" }),
        undefined,
        { policyVersionId: VERSION_ID, textSha256: POLICY_HASH },
      );
      expect(localSpy).not.toHaveBeenCalled();
    } finally {
      localSpy.mockRestore();
    }
  });

  it("handles required note + policy with typed_name via keyboard-only path and masks the typed-name input", async () => {
    const ws = workspace({ currentStageKey: "phase_1" }, [
      stage(0, {
        state: "open",
        viewable: true,
        progression: "submit_lock",
        canSubmit: true,
        acknowledgement: {
          policy: "required",
          source: "both",
          message: "Confirm all Ice Queen packet pages are legible.",
          textSha256: NOTE_HASH,
          policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
        },
      }),
    ]);
    const props = setup(ws, {
      phasePolicy: policyState({ signatureMode: "typed_name", expectedSignerName: "Zeus Greene" }),
    });
    const user = userEvent.setup();

    const submitBtn = screen.getByRole("button", { name: "Submit Intake" });
    expect(submitBtn).toBeDisabled();
    expect(submitBtn).toHaveAccessibleDescription("Tick both boxes to accept before you continue. This completes your order.");

    const nameInput = screen.getByLabelText(/Type your full name/);
    expect(nameInput).toHaveClass("ph-no-capture");
    expect(nameInput).toHaveAttribute("data-clarity-mask", "true");

    // Keyboard-only traversal: policy scroll region -> /policies link -> policy checkbox -> note checkbox -> typed-name input -> Finish order
    const scrollRegion = screen.getByRole("region", { name: "Document Handling Policy, full text" });
    scrollRegion.focus();
    expect(scrollRegion).toHaveFocus();

    await user.tab();
    expect(screen.getByRole("link", { name: "Open in Policies & Agreements (opens in a new tab)" })).toHaveFocus();

    await user.tab();
    const policyCheckbox = screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ });
    expect(policyCheckbox).toHaveFocus();
    await user.keyboard(" ");
    expect(policyCheckbox).toBeChecked();
    expect(submitBtn).toHaveAccessibleDescription("Tick the box to accept before you continue. This completes your order.");

    await user.tab();
    const noteCheckbox = screen.getByRole("checkbox", { name: /I have read and accept this/ });
    expect(noteCheckbox).toHaveFocus();
    await user.keyboard(" ");
    expect(noteCheckbox).toBeChecked();
    expect(submitBtn).toBeDisabled();
    expect(submitBtn).toHaveAccessibleDescription("Type your full name to continue. This completes your order.");

    await user.tab();
    expect(nameInput).toHaveFocus();
    await user.keyboard("  Zeus   Greene  ");
    expect(submitBtn).toBeEnabled();

    await user.tab();
    expect(submitBtn).toHaveFocus();
    await user.keyboard("{Enter}");

    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", { name: "Submit Intake" });
    confirmBtn.focus();
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(props.onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ key: "phase_1" }),
        { accepted: true, textSha256: NOTE_HASH },
        { policyVersionId: VERSION_ID, textSha256: POLICY_HASH, typedName: "Zeus Greene" },
      ),
    );
  });

  it("handles optional note + policy with typed_name: skips when unticked, requires typed name only when policy box is ticked", async () => {
    const ws = workspace({ currentStageKey: "phase_1" }, [
      stage(0, {
        state: "open",
        viewable: true,
        progression: "submit_lock",
        canSubmit: true,
        acknowledgement: {
          policy: "optional",
          source: "both",
          message: "Optional cover note.",
          textSha256: NOTE_HASH,
          policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
        },
      }),
    ]);
    const props = setup(ws, { phasePolicy: policyState({ required: false, signatureMode: "typed_name" }) });
    const user = userEvent.setup();

    // Single final step titled "Review and accept"; optional items do not block.
    expect(screen.getByRole("heading", { level: 4, name: "Step 1 of 1: Review and accept" })).toBeInTheDocument();

    const policyBox = screen.getByRole("checkbox", { name: "I have read and accept Document Handling Policy, version 3 (optional)" });
    expect(policyBox).not.toBeChecked();
    await user.click(policyBox);

    const submitBtn = screen.getByRole("button", { name: "Submit Intake" });
    expect(submitBtn).toBeDisabled();
    expect(submitBtn).toHaveAccessibleDescription("Type your full name to sign the optional policy, or untick its box. This completes your order.");

    // Unticking unblocks; ticking ONLY the optional note sends only `ack`.
    await user.click(policyBox);
    expect(submitBtn).toBeEnabled();
    await user.click(screen.getByRole("checkbox", { name: "I have read this (optional)" }));
    await user.click(submitBtn);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Submit Intake" }));
    expect(props.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ key: "phase_1" }), { accepted: true, textSha256: NOTE_HASH });
  });

  it("blocks required unavailable policy with the team-notified message, leaves out optional unavailable policy, and isolates policy cache by order + stage", async () => {
    const reqStage = stage(0, {
      state: "open",
      viewable: true,
      progression: "submit_lock",
      canSubmit: true,
      acknowledgement: {
        policy: "required",
        source: "policy",
        message: null,
        textSha256: null,
        policyDocument: { policyPublicId: POLICY_ID, signatureMode: "checkbox" },
      },
    });
    const reqWs = workspace({ currentStageKey: "phase_1" }, [reqStage]);
    // Passing a policy scoped to a different stageKey must be ignored and fail closed for required phases.
    const wrongStagePolicy = policyState({ stageKey: "phase_2" });
    const view = renderUi(
      <PhaseWizard
        workspace={reqWs}
        phasePolicy={wrongStagePolicy}
        renderAction={() => null}
        onNext={async () => undefined}
        onSubmit={async () => undefined}
        busy={false}
        error={null}
      />,
    );
    expect(screen.getAllByText(POLICY_UNAVAILABLE_MESSAGE).length).toBeGreaterThanOrEqual(1);
    const submitBtn = screen.getByRole("button", { name: "Submit Intake" });
    expect(submitBtn).toBeDisabled();
    expect(submitBtn).toHaveAccessibleDescription(`${POLICY_UNAVAILABLE_MESSAGE} This completes your order.`);
    expect(screen.queryByRole("checkbox")).toBeNull();
    view.unmount();

    // Optional + unavailable: policy part is omitted so the customer can still submit.
    const optWs = workspace({ currentStageKey: "phase_1" }, [
      { ...reqStage, acknowledgement: { ...reqStage.acknowledgement, policy: "optional" } },
    ]);
    const onSubmit = vi.fn(async () => undefined);
    renderUi(
      <PhaseWizard
        workspace={optWs}
        phasePolicy={policyState({ required: false, available: false, policy: null })}
        renderAction={() => null}
        onNext={async () => undefined}
        onSubmit={onSubmit}
        busy={false}
        error={null}
      />,
    );
    const user = userEvent.setup();
    expect(screen.queryByText(POLICY_UNAVAILABLE_MESSAGE)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Submit Intake" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Submit Intake" }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ key: "phase_1" }), undefined);
  });

  it("clears checkbox and typed name and focuses the notice when policy version/hash changes live", async () => {
    const baseStage = stage(0, {
      state: "open",
      viewable: true,
      progression: "submit_lock",
      canSubmit: true,
      acknowledgement: {
        policy: "required",
        source: "policy",
        message: null,
        textSha256: null,
        policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
      },
    });
    const ws = workspace({ currentStageKey: "phase_1" }, [baseStage]);
    const v3 = policyState({ signatureMode: "typed_name" });
    const v4 = policyState({
      signatureMode: "typed_name",
      policy: { ...v3.policy!, versionId: "01JTESTVERSION000000000002", versionNumber: 4, text: "Updated version 4 policy text.", textSha256: "d".repeat(64) },
    });

    let swapPolicy!: (next: PhasePolicyState) => void;
    function LiveHarness() {
      const [currentPolicy, setCurrentPolicy] = useState<PhasePolicyState>(v3);
      swapPolicy = setCurrentPolicy;
      return (
        <PhaseWizard
          workspace={ws}
          phasePolicy={currentPolicy}
          renderAction={() => null}
          onNext={async () => undefined}
          onSubmit={async () => undefined}
          busy={false}
          error={null}
        />
      );
    }

    renderUi(<LiveHarness />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ }));
    await user.type(screen.getByLabelText(/Type your full name/), "Zeus Greene");

    act(() => { swapPolicy(v4); });

    const updatedCheckbox = await screen.findByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 4/ });
    expect(updatedCheckbox).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");
    const notice = await screen.findByText("The text to accept was updated. Please review the current version and accept it again.");
    await waitFor(() => expect(notice.closest("[tabindex='-1']")).toHaveFocus());
  });

  it("persists reset of both ticks and typed name across refresh, unavailable, and A -> B -> A even while viewing another phase", async () => {
    const ws = workspace({ currentStageKey: "phase_2" }, [
      stage(0, {
        state: "accepted",
        completed: true,
        locked: true,
        viewable: true,
        submittedAt: "2026-11-20T10:00:00.000Z",
      }),
      stage(1, {
        state: "open",
        viewable: true,
        progression: "submit_lock",
        canSubmit: true,
        acknowledgement: {
          policy: "required",
          source: "both",
          message: "Confirm Ice Queen packet completeness.",
          textSha256: NOTE_HASH,
          policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
        },
      }),
    ]);
    const policyA = policyState({ stageKey: "phase_2", signatureMode: "typed_name" });
    const policyASameVerNewHash = policyState({
      stageKey: "phase_2",
      signatureMode: "typed_name",
      policy: { ...policyA.policy!, text: "Refreshed version 3 policy body.", textSha256: "e".repeat(64) },
    });
    const policyB = policyState({
      stageKey: "phase_2",
      signatureMode: "typed_name",
      policy: {
        ...policyA.policy!,
        versionId: "01JTESTVERSION000000000002",
        versionNumber: 4,
        text: "Version 4 policy body.",
        textSha256: "d".repeat(64),
      },
    });
    const policyUnavail = policyState({ stageKey: "phase_2", signatureMode: "typed_name", available: false, policy: null });

    let swapPolicy!: (next: PhasePolicyState | null) => void;
    function PersistenceHarness() {
      const [currentPolicy, setCurrentPolicy] = useState<PhasePolicyState | null>(policyA);
      swapPolicy = setCurrentPolicy;
      return (
        <PhaseWizard
          workspace={ws}
          phasePolicy={currentPolicy}
          renderAction={() => null}
          onNext={async () => undefined}
          onSubmit={async () => undefined}
          busy={false}
          error={null}
        />
      );
    }

    renderUi(<PersistenceHarness />);
    const user = userEvent.setup();

    const tickAndSignAll = async (version = 3) => {
      await user.click(screen.getByRole("checkbox", { name: new RegExp(`I have read and accept Document Handling Policy, version ${version}`) }));
      await user.click(screen.getByRole("checkbox", { name: /^I have read and accept this/ }));
      await user.type(screen.getByLabelText(/Type your full name/), "Zeus Greene");
      expect(screen.getByRole("checkbox", { name: /^I have read and accept this/ })).toBeChecked();
      expect(screen.getByLabelText(/Type your full name/)).toHaveValue("Zeus Greene");
    };

    // 1. Same-version textSha256 refresh resets BOTH ticks and typed name, and reverting -> policyA does NOT resurrect them.
    await tickAndSignAll(3);
    act(() => { swapPolicy(policyASameVerNewHash); });
    expect(screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^I have read and accept this/ })).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");

    // 2. Direct A -> B -> A without user edits must never resurrect consent given against A.
    act(() => { swapPolicy(policyA); });
    await tickAndSignAll(3);
    act(() => { swapPolicy(policyB); });
    expect(screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 4/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^I have read and accept this/ })).not.toBeChecked();
    act(() => { swapPolicy(policyA); });
    expect(screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^I have read and accept this/ })).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");

    // 3. A -> unavailable -> A resets BOTH ticks and typed name and focuses the notice once A returns.
    await tickAndSignAll(3);
    act(() => { swapPolicy(policyUnavail); });
    expect(screen.getAllByText(POLICY_UNAVAILABLE_MESSAGE).length).toBeGreaterThanOrEqual(1);
    act(() => { swapPolicy(policyA); });
    expect(screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^I have read and accept this/ })).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");
    const notice = await screen.findByText("The text to accept was updated. Please review the current version and accept it again.");
    await waitFor(() => expect(notice.closest("[tabindex='-1']")).toHaveFocus());

    // 4. A -> null -> B -> A while reviewing an earlier read-only phase persists the reset in parent state.
    await tickAndSignAll(3);
    await user.click(screen.getByRole("button", { name: /Intake/ }));
    expect(screen.getByRole("button", { name: "Open Synthesis" })).toBeInTheDocument();

    act(() => { swapPolicy(null); });
    act(() => { swapPolicy(policyB); });
    act(() => { swapPolicy(policyA); });

    await user.click(screen.getByRole("button", { name: "Open Synthesis" }));
    expect(screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^I have read and accept this/ })).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");
    expect(screen.getByText("The text to accept was updated. Please review the current version and accept it again.")).toBeInTheDocument();
  });

  it("closes SubmitConfirmDialog and resets consent when optional policy changes or becomes unavailable", async () => {
    const ws = workspace({ currentStageKey: "phase_1" }, [
      stage(0, {
        state: "open",
        viewable: true,
        progression: "submit_lock",
        canSubmit: true,
        acknowledgement: {
          policy: "optional",
          source: "both",
          message: "Optional cover note.",
          textSha256: NOTE_HASH,
          policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
        },
      }),
    ]);
    const optA = policyState({ required: false, signatureMode: "typed_name" });
    const optUnavail = policyState({ required: false, signatureMode: "typed_name", available: false, policy: null });
    const onSubmit = vi.fn(async () => undefined);

    let swapPolicy!: (next: PhasePolicyState) => void;
    function OptionalModalHarness() {
      const [currentPolicy, setCurrentPolicy] = useState<PhasePolicyState>(optA);
      swapPolicy = setCurrentPolicy;
      return (
        <PhaseWizard
          workspace={ws}
          phasePolicy={currentPolicy}
          renderAction={() => null}
          onNext={async () => undefined}
          onSubmit={onSubmit}
          busy={false}
          error={null}
        />
      );
    }

    renderUi(<OptionalModalHarness />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: "I have read and accept Document Handling Policy, version 3 (optional)" }));
    await user.click(screen.getByRole("checkbox", { name: "I have read this (optional)" }));
    await user.type(screen.getByLabelText(/Type your full name/), "Zeus Greene");
    await user.click(screen.getByRole("button", { name: "Submit Intake" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();

    // Policy becomes unavailable then returns to A while modal was open -> modal closes and both ticks + signature are gone.
    act(() => { swapPolicy(optUnavail); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => { swapPolicy(optA); });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { level: 4, name: "Step 1 of 1: Review and accept" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "I have read and accept Document Handling Policy, version 3 (optional)" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "I have read this (optional)" })).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");
  });

  it("shows the acceptance evidence line with receipt link for owner, without receipt link for grantee, and hides it when reopened", () => {
    const ownerWs = workspace({ currentStageKey: "phase_1" }, [
      stage(0, {
        state: "submitted",
        locked: true,
        viewable: true,
        submittedAt: "2026-11-22T14:00:00.000Z",
        acknowledgement: {
          policy: "required",
          source: "policy",
          message: null,
          textSha256: null,
          evidence: {
            acceptancePublicId: RECEIPT_ID,
            policyTitle: "Document Handling Policy",
            versionNumber: 3,
            acceptedAt: "2026-11-22T14:00:00.000Z",
          },
        },
      }),
    ]);
    const ownerView = renderUi(
      <PhaseWizard workspace={ownerWs} renderAction={() => null} onNext={async () => undefined} onSubmit={async () => undefined} busy={false} error={null} />,
    );
    expect(screen.getByText(/You accepted Document Handling Policy, version 3 on/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View receipt" })).toHaveAttribute("href", `/acceptance-receipts/${RECEIPT_ID}`);
    ownerView.unmount();

    // Grantee: no acceptancePublicId -> shows title, version and date without receipt link.
    const granteeWs = workspace({ currentStageKey: "phase_1" }, [
      stage(0, {
        state: "submitted",
        locked: true,
        viewable: true,
        submittedAt: "2026-11-22T14:00:00.000Z",
        acknowledgement: {
          policy: "required",
          source: "policy",
          message: null,
          textSha256: null,
          evidence: {
            policyTitle: "Document Handling Policy",
            versionNumber: 3,
            acceptedAt: "2026-11-22T14:00:00.000Z",
          },
        },
      }),
    ]);
    const granteeView = renderUi(
      <PhaseWizard workspace={granteeWs} renderAction={() => null} onNext={async () => undefined} onSubmit={async () => undefined} busy={false} error={null} />,
    );
    expect(screen.getByText(/You accepted Document Handling Policy, version 3 on/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "View receipt" })).toBeNull();
    granteeView.unmount();

    // Reopened phase: hides old evidence line and asks again.
    const reopenedWs = workspace({ currentStageKey: "phase_1" }, [
      stage(0, {
        state: "reopened",
        locked: false,
        viewable: true,
        progression: "submit_lock",
        canSubmit: true,
        submittedAt: "2026-11-22T14:00:00.000Z",
        acknowledgement: {
          policy: "required",
          source: "policy",
          message: null,
          textSha256: null,
          policyDocument: { policyPublicId: POLICY_ID, signatureMode: "checkbox" },
          evidence: {
            acceptancePublicId: RECEIPT_ID,
            policyTitle: "Document Handling Policy",
            versionNumber: 3,
            acceptedAt: "2026-11-22T14:00:00.000Z",
          },
        },
      }),
    ]);
    setup(reopenedWs, { phasePolicy: policyState() });
    expect(screen.queryByText(/You accepted Document Handling Policy/)).toBeNull();
    expect(screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ })).not.toBeChecked();
  });

  it("AcknowledgementDialog validates fields, handles SIGNER_NAME_MISMATCH and POLICY_TEXT_CHANGED, and resets on close/reopen", async () => {
    const dlgStage = stage(0, {
      state: "open",
      viewable: true,
      progression: "submit_lock",
      canSubmit: true,
      acknowledgement: {
        policy: "required",
        source: "both",
        message: "Confirm final packet readiness.",
        textSha256: NOTE_HASH,
        policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
      },
    });
    let outcome: "mismatch" | "changed" | "ok" = "mismatch";
    const onConfirm = vi.fn(async () => {
      if (outcome === "mismatch") {
        throw Object.assign(new Error("mismatch"), {
          data: { safe: { reasonCode: "SIGNER_NAME_MISMATCH", safeMessage: "Typed name must match your account name.", details: { expectedName: "Zeus Greene" } } },
        });
      }
      if (outcome === "changed") {
        throw Object.assign(new Error("changed"), {
          data: { safe: { reasonCode: "POLICY_TEXT_CHANGED", safeMessage: "Changed." } },
        });
      }
    });

    let setDialogOpen!: (next: boolean) => void;
    function DialogHarness() {
      const [isOpen, setIsOpen] = useState(true);
      setDialogOpen = setIsOpen;
      return (
        <AcknowledgementDialog
          open={isOpen}
          orderId={ORDER_ID}
          stage={dlgStage}
          phasePolicy={policyState({ signatureMode: "typed_name" })}
          busy={false}
          onCancel={() => setIsOpen(false)}
          onConfirm={onConfirm}
        />
      );
    }

    renderUi(<DialogHarness />);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog");

    // Empty submit sets field errors and focuses the policy checkbox first.
    await user.click(within(dialog).getByRole("button", { name: "Submit and lock" }));
    const dlgPolicyBox = within(dialog).getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ });
    expect(dlgPolicyBox).toHaveAccessibleDescription("Please tick the box to accept this policy.");
    expect(within(dialog).getByText("Please tick the box to confirm.")).toBeInTheDocument();
    expect(within(dialog).getByText("Enter your full name to sign.")).toBeInTheDocument();
    expect(dlgPolicyBox).toHaveFocus();

    // Fill fields with mismatched name -> shows expectedName and /account link, keeps ticks.
    await user.click(dlgPolicyBox);
    await user.click(within(dialog).getByRole("checkbox", { name: /I have read and accept this/ }));
    await user.type(within(dialog).getByLabelText(/Type your full name/), "Wrong Person");
    await user.click(within(dialog).getByRole("button", { name: "Submit and lock" }));

    expect(await within(dialog).findByText(/Update your profile name/)).toHaveAttribute("href", "/account");
    expect(within(dialog).getAllByText(/Zeus Greene/).length).toBeGreaterThanOrEqual(1);

    // POLICY_TEXT_CHANGED -> clears both ticks and typed name and focuses the error banner.
    outcome = "changed";
    await user.click(within(dialog).getByRole("button", { name: "Submit and lock" }));
    const changedMsg = await within(dialog).findByText("The policy was updated. Please read the current text and accept again.");
    await waitFor(() => expect(changedMsg.closest("[tabindex='-1']")).toHaveFocus());
    expect(within(dialog).getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ })).not.toBeChecked();
    expect(within(dialog).getByLabelText(/Type your full name/)).toHaveValue("");

    // Re-tick, then close and reopen -> consent and typed name are reset (D2.8).
    await user.click(within(dialog).getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ }));
    await user.type(within(dialog).getByLabelText(/Type your full name/), "Zeus Greene");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => { setDialogOpen(true); });
    const reopenedDialog = await screen.findByRole("dialog");
    expect(within(reopenedDialog).getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ })).not.toBeChecked();
    expect(within(reopenedDialog).getByLabelText(/Type your full name/)).toHaveValue("");

    // Valid submit sends both payloads.
    outcome = "ok";
    await user.click(within(reopenedDialog).getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 3/ }));
    await user.click(within(reopenedDialog).getByRole("checkbox", { name: /I have read and accept this/ }));
    await user.type(within(reopenedDialog).getByLabelText(/Type your full name/), "Zeus Greene");
    await user.click(within(reopenedDialog).getByRole("button", { name: "Submit and lock" }));
    await waitFor(() =>
      expect(onConfirm).toHaveBeenLastCalledWith(
        { accepted: true, textSha256: NOTE_HASH },
        { policyVersionId: VERSION_ID, textSha256: POLICY_HASH, typedName: "Zeus Greene" },
      ),
    );
  });

  it("reflows cleanly inside a 240 px container with wrap-safe policy region, touch-sized link, and evidence line", async () => {
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 240, configurable: true });
    try {
      const ws = workspace({ currentStageKey: "phase_2" }, [
        stage(0, {
          state: "accepted",
          completed: true,
          locked: true,
          viewable: true,
          submittedAt: "2026-11-20T10:00:00.000Z",
          acknowledgement: {
            policy: "required",
            source: "policy",
            message: null,
            textSha256: null,
            evidence: {
              acceptancePublicId: RECEIPT_ID,
              policyTitle: "SuperLongUnbrokenSyntheticPolicyTitleFor240PxReflowVerification",
              versionNumber: 3,
              acceptedAt: "2026-11-20T10:00:00.000Z",
            },
          },
        }),
        stage(1, {
          state: "open",
          viewable: true,
          progression: "submit_lock",
          canSubmit: true,
          acknowledgement: {
            policy: "required",
            source: "both",
            message: "Please verify all uploaded packet pages.",
            textSha256: NOTE_HASH,
            policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
          },
        }),
      ]);
      const { container } = renderUi(
        <div style={{ width: "240px" }}>
          <PhaseWizard
            workspace={ws}
            phasePolicy={policyState({ stageKey: "phase_2", signatureMode: "typed_name", expectedSignerName: "Zeus Greene" })}
            renderAction={() => null}
            onNext={async () => undefined}
            onSubmit={async () => undefined}
            busy={false}
            error={null}
          />
        </div>,
      );
      const region = screen.getByRole("region", { name: "Document Handling Policy, full text" });
      expect(region.className).toContain("min-w-0");
      expect(region.className).toContain("[overflow-wrap:anywhere]");
      const link = screen.getByRole("link", { name: "Open in Policies & Agreements (opens in a new tab)" });
      expect(link.className).toContain("min-h-11");
      await expectNoAxeViolations(container);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true });
    }
  });

  pageA11y("phase wizard policy review and accept step", () => {
    document.title = "Order · ReadyPackets";
    const ws = workspace({ currentStageKey: "phase_1" }, [
      stage(0, {
        state: "open",
        viewable: true,
        progression: "submit_lock",
        canSubmit: true,
        acknowledgement: {
          policy: "required",
          source: "both",
          message: "Confirm Ice Queen packet completeness.",
          textSha256: NOTE_HASH,
          policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
        },
      }),
    ]);
    renderUi(
      <main>
        <h1>Order</h1>
        <PhaseWizard
          workspace={ws}
          phasePolicy={policyState({ signatureMode: "typed_name", expectedSignerName: "Zeus Greene" })}
          renderAction={() => null}
          onNext={async () => undefined}
          onSubmit={async () => undefined}
          busy={false}
          error={null}
        />
      </main>,
    );
  });

  pageA11y("phase acknowledgement dialog", async () => {
    document.title = "Order · ReadyPackets";
    const dlgStage = stage(0, {
      state: "open",
      viewable: true,
      progression: "submit_lock",
      canSubmit: true,
      acknowledgement: {
        policy: "required",
        source: "both",
        message: "Confirm Ice Queen packet completeness.",
        textSha256: NOTE_HASH,
        policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
      },
    });
    renderUi(
      <main>
        <h1>Order</h1>
        <AcknowledgementDialog
          open={true}
          orderId={ORDER_ID}
          stage={dlgStage}
          phasePolicy={policyState({ signatureMode: "typed_name", expectedSignerName: "Zeus Greene" })}
          busy={false}
          onCancel={() => undefined}
          onConfirm={async () => undefined}
        />
      </main>,
    );
    await screen.findByRole("dialog");
  });
});

describe("Increment 18 phase flow, overview, and labels (R2–R4, R9–R11)", () => {
  it("computes phase-change labels from workspace.next and never uses Finish order (R1/R4a/R4b/S2a)", () => {
    expect(finalPhaseAction("Intake", null)).toEqual({ label: "Submit Intake", hint: "This completes your order." });
    expect(finalPhaseAction("Final Review", null)).toEqual({ label: "Submit Final Review", hint: "This completes your order." });
    expect(finalPhaseAction("Intake", { number: 2, label: "Synthesis", opensImmediately: true })).toEqual({
      label: "Continue to the next phase",
      hint: null,
    });
    expect(finalPhaseAction("Intake", { number: 2, label: "Synthesis", opensImmediately: false })).toEqual({
      label: "Submit Intake",
      hint: "Synthesis opens after our team has reviewed this phase.",
    });
    expect(openPhaseLabel("Synthesis")).toBe("Open Synthesis");

    // Non-forward admin labels stay as written; missing labels fall back to "Continue to the next phase" / "Submit <stageLabel>".
    expect(derivedPhaseActionLabel("Send to reviewer", true, "Intake")).toBe("Send to reviewer");
    expect(derivedPhaseActionLabel("Send to reviewer", false, "Synthesis")).toBe("Send to reviewer");
    expect(derivedPhaseActionLabel(null, true, "Intake")).toBe("Continue to the next phase");
    expect(derivedPhaseActionLabel("   ", true, "Intake")).toBe("Continue to the next phase");
    expect(derivedPhaseActionLabel(null, false, "Synthesis")).toBe("Submit Synthesis");

    // LA1/R4a/R4b/O3: single forward transition uses system wording even if admin wrote "Finish order" or "Start Phase 1".
    expect(derivedPhaseActionLabel("Finish order", false, "Final Review", { forward: true, forwardWording: "complete" })).toBe("Submit Final Review");
    expect(derivedPhaseActionLabel("Start Phase 1", true, "Intake", { forward: true, forwardWording: "continue" })).toBe("Continue to the next phase");
    expect(derivedPhaseActionLabel("Finish order", true, "Synthesis", { forward: true, forwardWording: "submit" })).toBe("Submit Synthesis");
  });

  it("orders steps Questions → Upload documents → Record or upload audio → Review and accept and keeps the phase overview visible on every step", async () => {
    const ws = workspace({
      currentStageKey: "phase_1",
      next: { number: 2, label: "Synthesis", opensImmediately: true },
      progress: { percent: 0, canceled: false, currentIndex: 0, total: 2, currentLabel: "Intake" },
    }, [
      stage(0, {
        state: "open",
        viewable: true,
        progression: "next",
        canNext: true,
        contentMarkdown: "Phase instructions stay at the top.",
        actions: { uploadDocuments: true, answerQuestions: true, recordAudio: true, uploadAudio: false, teamFileReview: true },
        acknowledgement: { policy: "required", message: "I confirm everything is ready.", textSha256: HASH },
      }),
      stage(1),
    ]);
    renderUi(
      <PhaseWizard
        workspace={ws}
        renderAction={(a) => <p>{a}</p>}
        renderPhaseOverviewFiles={() => <div data-testid="overview-files">Files for this phase</div>}
        onNext={async () => undefined}
        onSubmit={async () => undefined}
        busy={false}
        error={null}
      />,
    );
    const list = screen.getByRole("list", { name: "Steps in Intake" });
    const stepLabels = within(list).getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(stepLabels[0]).toContain("Questions");
    expect(stepLabels[1]).toContain("Upload documents");
    expect(stepLabels[2]).toContain("Record or upload audio");
    expect(stepLabels[3]).toContain("Review and accept");

    const overview = screen.getByRole("region", { name: "Phase overview" });
    expect(within(overview).getByText("Phase instructions stay at the top.")).toBeInTheDocument();
    expect(within(overview).getByTestId("overview-files")).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(within(list).getAllByRole("button")[3]!);
    expect(screen.getByRole("heading", { level: 4, name: "Step 4 of 4: Review and accept" })).toHaveFocus();
    // Phase overview remains visible on the final step too.
    expect(screen.getByRole("region", { name: "Phase overview" })).toBeInTheDocument();
    // Next phase opens immediately -> button says "Continue to the next phase", never "Finish order".
    expect(screen.getByRole("button", { name: "Continue to the next phase" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Finish order" })).toBeNull();
    await expectNoAxeViolations();
  });

  it("keeps the phase overview visible on a submitted (waiting) phase", () => {
    const ws = workspace({ currentStageKey: "phase_1" }, [
      stage(0, { state: "submitted", locked: true, viewable: true, contentMarkdown: "Keep these instructions handy.", submittedAt: "2026-11-20T10:00:00.000Z" }),
      stage(1),
    ]);
    renderUi(
      <PhaseWizard
        workspace={ws}
        renderAction={() => null}
        renderPhaseOverviewFiles={() => <div data-testid="overview-files">Files for this phase</div>}
        onNext={async () => undefined}
        onSubmit={async () => undefined}
        busy={false}
        error={null}
      />,
    );
    const overview = screen.getByRole("region", { name: "Phase overview" });
    expect(within(overview).getByText("Keep these instructions handy.")).toBeInTheDocument();
    expect(within(overview).getByTestId("overview-files")).toBeInTheDocument();
  });

  it("moves focus to the typed-name input when SIGNER_NAME_MISMATCH occurs on the final Review and accept step (R4)", async () => {
    const ws = workspace({ currentStageKey: "phase_1" }, [
      stage(0, {
        state: "open",
        viewable: true,
        progression: "submit_lock",
        canSubmit: true,
        acknowledgement: {
          policy: "required",
          source: "policy",
          message: null,
          textSha256: null,
          policyDocument: { policyPublicId: "01JTESTPOLICY0000000000001", signatureMode: "typed_name" },
        },
      }),
    ]);
    const policy: PhasePolicyState = {
      orderId: "01JTESTORDER00000000000001",
      stageKey: "phase_1",
      phaseName: "Intake",
      required: true,
      signatureMode: "typed_name",
      expectedSignerName: "Zeus Greene",
      available: true,
      policy: {
        id: "01JTESTPOLICY0000000000001",
        title: "Document Handling Policy",
        versionId: "01JTESTVERSION000000000001",
        versionNumber: 3,
        versionLabel: "3.0",
        effectiveAt: "2026-11-15T00:00:00.000Z",
        contentFormat: "safe_markdown",
        text: "Policy body",
        textSha256: "b".repeat(64),
      },
      acceptance: null,
    };
    const { rerender } = renderUi(
      <PhaseWizard
        workspace={ws}
        phasePolicy={policy}
        renderAction={() => null}
        onNext={async () => undefined}
        onSubmit={async () => undefined}
        busy={false}
        error={null}
      />,
    );
    const nameInput = screen.getByLabelText(/Type your full name/);
    expect(nameInput).not.toHaveFocus();
    rerender(
      <PhaseWizard
        workspace={ws}
        phasePolicy={policy}
        renderAction={() => null}
        onNext={async () => undefined}
        onSubmit={async () => undefined}
        busy={false}
        error="Typed name must match your account name."
        errorCode="SIGNER_NAME_MISMATCH"
        expectedSignerName="Zeus Greene"
      />,
    );
    await waitFor(() => expect(screen.getByLabelText(/Type your full name/)).toHaveFocus());
  });

  it("renders custom decisionMessage as plain text (no HTML/markdown/auto-links), includes phase files and See all files link in Your decision is needed (R13, R15, R30)", async () => {
    const onSeeAllFiles = vi.fn();
    const rawMsg = "Line one.\n<b>not bold</b> [not a link](https://example.test) <script>alert(1)</script> https://example.test";
    const ws = workspace({ currentStageKey: "phase_1" }, [
      stage(0, {
        state: "open",
        viewable: true,
        canNext: false,
        canSubmit: false,
        waitingOn: "status_action",
        decisionMessage: rawMsg,
      }),
    ]);
    const { container } = renderUi(
      <PhaseWizard
        workspace={ws}
        renderAction={() => null}
        renderPhaseOverviewFiles={() => <div data-testid="decision-files">Files for this phase</div>}
        allFilesHref="/orders/01JTEST/files"
        onSeeAllFiles={onSeeAllFiles}
        waitingAction={() => <p>Choose Approve or Request changes below.</p>}
        onNext={async () => undefined}
        onSubmit={async () => undefined}
        busy={false}
        error={null}
      />,
    );
    const notice = container.querySelector("[data-wizard-waiting='status_action']") as HTMLElement;
    expect(notice).not.toBeNull();
    expect(within(notice).getByRole("heading", { name: "Your decision is needed" })).toBeInTheDocument();
    const body = within(notice).getByText(/Line one\./);
    expect(body).toHaveClass("whitespace-pre-line");
    expect(body.textContent).toBe(rawMsg);
    expect(notice.querySelector("b")).toBeNull();
    expect(notice.querySelector("script")).toBeNull();
    // Only the "See all files for this order" link exists; the URL inside decisionMessage is NOT auto-linked.
    const links = within(notice).getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAccessibleName("See all files for this order");
    expect(within(notice).getByTestId("decision-files")).toBeInTheDocument();
    expect(within(notice).getByText("Choose Approve or Request changes below.")).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(links[0]!);
    expect(onSeeAllFiles).toHaveBeenCalledTimes(1);
    await expectNoAxeViolations(container);
  });

  it("surfaces REQUIREMENTS_UNMET on progression 'next' with role=alert, missing item links, focus, pre-click list, and clears on retry", async () => {
    const reqErr = {
      data: {
        safe: {
          domainCode: "VALIDATION",
          reasonCode: "REQUIREMENTS_UNMET",
          safeMessage: "Some items are still needed before this order can move on.",
          details: { uploads: ["required_doc"], acknowledgements: [], documents: [] },
        },
      },
    };
    const ws = workspace(
      { currentStageKey: "phase_2", next: { number: 3, label: "Review", opensImmediately: false } },
      [
        stage(0, { state: "accepted", completed: true, locked: true, viewable: true, customerLabel: "Intake" }),
        stage(1, {
          state: "open",
          viewable: true,
          progression: "next",
          canNext: true,
          canSubmit: false,
          customerLabel: "Evidence",
          actions: { ...noActions, uploadDocuments: true },
        }),
        stage(2, { state: "future", viewable: false, customerLabel: "Review" }),
      ],
    );
    let fail = true;
    const onNext = vi.fn(async () => {
      if (fail) throw reqErr;
    });
    const phaseRequirements = {
      uploads: [{ key: "required_doc", label: "Signed intake form", kind: "document" as const, minCount: 1, met: false, waived: false }],
      documents: [],
      acknowledgements: [],
    };
    const { container } = renderUi(
      <PhaseWizard
        workspace={ws}
        renderAction={(action) => <div>{`panel:${action}`}</div>}
        onNext={onNext}
        onSubmit={async () => undefined}
        busy={false}
        error={null}
        phaseRequirements={phaseRequirements}
        uploadCounts={() => ({ documents: 1, audio: 0 })}
      />,
    );
    const user = userEvent.setup();
    // Pre-click missing required item is shown on the Review step.
    expect(screen.getByText("Still needed before you continue")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Signed intake form" })).toBeInTheDocument();

    // Clicking final button on progression "next" surfaces REQUIREMENTS_UNMET as role="alert" with focus.
    await user.click(screen.getByRole("button", { name: "Submit Evidence" }));
    const alert = await screen.findByRole("alert", { name: "Please check the following" });
    expect(within(alert).getByText("Some items are still needed before this order can move on.")).toBeInTheDocument();
    const itemBtn = within(alert).getByRole("button", { name: "Signed intake form" });
    await waitFor(() => expect(alert).toHaveFocus());
    await expectNoAxeViolations(container);

    // Clicking the missing item navigates to the Upload documents step.
    await user.click(itemBtn);
    expect(screen.getByRole("heading", { name: "Step 1 of 2: Upload documents" })).toHaveFocus();

    // Retrying and succeeding clears the alert.
    await user.click(screen.getByRole("button", { name: "Next" }));
    fail = false;
    await user.click(screen.getByRole("button", { name: "Submit Evidence" }));
    await waitFor(() => expect(screen.queryByRole("alert", { name: "Please check the following" })).toBeNull());
  });

  it("surfaces REQUIREMENTS_UNMET on submit_lock confirm with role=alert, missing items, and focus; confirm dialog states lock once", async () => {
    const reqErr = {
      data: {
        safe: {
          domainCode: "VALIDATION",
          reasonCode: "REQUIREMENTS_UNMET",
          safeMessage: "Some items are still needed before this order can move on.",
          details: { uploads: ["required_doc"], acknowledgements: ["terms"], documents: ["contract"] },
        },
      },
    };
    const ws = workspace(
      { currentStageKey: "phase_2", next: { number: 3, label: "Review", opensImmediately: false } },
      [
        stage(0, { state: "accepted", completed: true, locked: true, viewable: true, customerLabel: "Intake" }),
        stage(1, {
          state: "open",
          viewable: true,
          progression: "submit_lock",
          canNext: false,
          canSubmit: true,
          customerLabel: "Evidence",
          actions: { ...noActions, uploadDocuments: true },
        }),
        stage(2, { state: "future", viewable: false, customerLabel: "Review" }),
      ],
    );
    const { container } = renderUi(
      <PhaseWizard
        workspace={ws}
        renderAction={(action) => <div>{`panel:${action}`}</div>}
        onNext={async () => undefined}
        onSubmit={vi.fn(async () => { throw reqErr; })}
        busy={false}
        error={null}
        phaseRequirements={{
          uploads: [{ key: "required_doc", label: "Signed intake form", kind: "document", minCount: 1, met: false, waived: false }],
          documents: [{ key: "contract", label: "Service agreement", required: true, met: false, waived: false }],
          acknowledgements: [{ key: "terms", title: "Accuracy confirmation", met: false, waived: false }],
        }}
        uploadCounts={() => ({ documents: 1, audio: 0 })}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Submit Evidence" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      "After you submit, this phase is locked. You can still read what you sent, but you cannot change it unless an administrator reopens the phase.",
    );
    expect(dialog).toHaveTextContent("Review opens after our team has reviewed this phase.");
    // Lock sentence appears only once (no duplicate "After you submit, this phase is locked for changes.").
    expect(within(dialog).queryByText("After you submit, this phase is locked for changes.")).toBeNull();
    expect(dialog.textContent?.match(/this phase is locked/g)).toHaveLength(1);

    await user.click(within(dialog).getByRole("button", { name: "Submit Evidence" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const alert = await screen.findByRole("alert", { name: "Please check the following" });
    expect(within(alert).getByText("Some items are still needed before this order can move on.")).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "Signed intake form" })).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "Service agreement" })).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "Accuracy confirmation" })).toBeInTheDocument();
    await waitFor(() => expect(alert).toHaveFocus());
    await expectNoAxeViolations(container);
  });

  it("SubmitConfirmDialog does not claim a 'next' progression phase locks", () => {
    const nextStage = stage(0, { progression: "next", canNext: true, canSubmit: false });
    renderUi(
      <SubmitConfirmDialog
        open
        stage={nextStage}
        actionLabel="Continue to the next phase"
        busy={false}
        onCancel={() => undefined}
        onConfirm={async () => undefined}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("When you continue, your order moves on.");
    expect(dialog).not.toHaveTextContent(/locked/i);
  });

  it("DerivedOrderWizard shows a disabled 'Continue to the next phase' when finish is null and next exists, and 'Submit phase 1' with S2a hint on the last stage", async () => {
    const orderId = "01JD0000000000000000000777";
    const renderDerived = (opts: {
      transitions: Array<{ to: string; label: string; destructive: boolean; requiresNote: boolean; actionLabel?: string | null }>;
      next: { number: number; label: string; opensImmediately: boolean } | null;
    }) => {
      const queryClient = createTestQueryClient();
      const trpcClient = createTRPCClient<AppRouter>({
        links: [
          httpBatchLink({
            url: "/api/trpc",
            transformer: superjson,
            fetch: async (url) => {
              const parsed = new URL(typeof url === "string" ? url : url.toString(), "http://localhost");
              const procs = parsed.pathname.replace(/^\/api\/trpc\//, "").split(",");
              const body = procs.map((proc) => {
                if (proc === "orders.get") {
                  return {
                    result: {
                      data: superjson.serialize({
                        publicId: orderId,
                        version: 1,
                        statusKind: "active",
                        transitions: opts.transitions,
                      }),
                    },
                  };
                }
                if (proc === "orders.requirements.forOrder") {
                  return {
                    result: {
                      data: superjson.serialize({
                        status: { key: "intake", label: "Intake" },
                        acknowledgements: [
                          {
                            id: "ack-1",
                            title: "Accuracy confirmation",
                            acceptedBy: "customer",
                            met: true,
                            canAccept: true,
                          },
                        ],
                        uploads: [],
                      }),
                    },
                  };
                }
                if (proc === "files.list") {
                  return {
                    result: {
                      data: superjson.serialize({
                        items: [],
                        nextCursor: null,
                        canUpload: false,
                        uploadPolicy: null,
                        uploadSlots: null,
                      }),
                    },
                  };
                }
                if (proc === "compliance.intake.listForOrder") {
                  return { result: { data: superjson.serialize({ items: [] }) } };
                }
                if (proc === "compliance.acceptance.forOrder") {
                  return { result: { data: superjson.serialize({ gates: [] }) } };
                }
                return { result: { data: superjson.serialize({}) } };
              });
              return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
            },
          }),
        ],
      });

      return renderUi(
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          <DerivedOrderWizard
            orderId={orderId}
            waitingKind="team"
            hasNextPhase={opts.next !== null}
            stageLabel="Intake"
          />
        </TRPCProvider>,
        { queryClient },
      );
    };

    // Stage 1: finish transition null + next = { number: 2, label: "Review", opensImmediately: false }
    // -> disabled "Continue to the next phase" button (no "Finish order").
    const first = renderDerived({
      transitions: [],
      next: { number: 2, label: "Review", opensImmediately: false },
    });
    const continueBtn = await screen.findByRole("button", { name: "Continue to the next phase" });
    expect(continueBtn).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Finish order" })).toBeNull();
    first.unmount();

    // Last stage: next null + single forward terminal transition (even with pinned admin label "Finish order")
    // -> renders "Submit Intake" with S2a hint "This completes your order." via aria-describedby.
    const lastView = renderDerived({
      transitions: [
        {
          to: "completed",
          label: "Completed",
          actionLabel: "Finish order",
          destructive: false,
          requiresNote: false,
          forward: true,
          forwardWording: "complete",
        } as unknown as { to: string; label: string; destructive: boolean; requiresNote: boolean; actionLabel?: string | null },
      ],
      next: null,
    });
    const submitBtn = await screen.findByRole("button", { name: "Submit Intake" });
    expect(submitBtn).not.toBeDisabled();
    expect(submitBtn).toHaveAccessibleDescription("This completes your order.");
    expect(screen.queryByRole("button", { name: /finish order/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue to the next phase" })).toBeNull();
    lastView.unmount();

    // Pinned version with single forward transition labelled "Start Phase 1" -> renders "Continue to the next phase".
    renderDerived({
      transitions: [
        {
          to: "phase_2",
          label: "Phase 2",
          actionLabel: "Start Phase 1",
          destructive: false,
          requiresNote: false,
          forward: true,
          forwardWording: "continue",
        } as unknown as { to: string; label: string; destructive: boolean; requiresNote: boolean; actionLabel?: string | null },
      ],
      next: { number: 2, label: "Phase 2", opensImmediately: true },
    });
    const nextPhaseBtn = await screen.findByRole("button", { name: "Continue to the next phase" });
    expect(nextPhaseBtn).not.toBeDisabled();
    expect(screen.queryByRole("button", { name: /start phase 1/i })).toBeNull();
  });

  it("uses server stage.canSubmit (not progression === submit_lock) to submit without lock wording", async () => {
    const onNext = vi.fn().mockResolvedValue(undefined);
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const ws = workspace(
      { currentStageKey: "phase_1", next: null },
      [
        stage(0, {
          state: "open",
          viewable: true,
          progression: "next",
          canNext: false,
          canSubmit: true,
          actions: { ...noActions },
        }),
      ],
    );
    const user = userEvent.setup();
    setup(ws, { onNext, onSubmit });

    await user.click(screen.getByRole("button", { name: "Submit Intake" }));
    const dialog = await screen.findByRole("dialog", { name: /Submit Intake/i });
    expect(within(dialog).queryByText(/lock/i)).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Submit Intake" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onNext).not.toHaveBeenCalled();
  });

  it("renders WaitingScreen with waitingAction when current stage has waitingOn even if locked/accepted", () => {
    const ws = workspace(
      { currentStageKey: "phase_1", next: null },
      [
        stage(0, {
          state: "accepted",
          locked: true,
          viewable: true,
          canNext: false,
          canSubmit: false,
          waitingOn: "status_action",
          review: { outcome: "accepted", note: null, at: "2026-11-21T10:00:00.000Z" },
          actions: { ...noActions },
        }),
      ],
    );
    setup(ws, {
      waitingAction: (kind) => (kind === "status_action" ? <button type="button">Approve and close now</button> : null),
    });
    expect(screen.getByRole("heading", { level: 4, name: "Your decision is needed" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve and close now" })).toBeInTheDocument();
    expect(screen.queryByText(/It is locked while our team reviews it/)).toBeNull();
  });

  it("shows the team-reopen line under the review note when changes are requested on a locked phase", () => {
    const lockedWs = workspace(
      { currentStageKey: "phase_1", next: null },
      [
        stage(0, {
          state: "in_review",
          locked: true,
          viewable: true,
          canNext: false,
          canSubmit: false,
          waitingOn: "team",
          review: { outcome: "changes_requested", note: "Please attach the signed copy.", at: "2026-11-21T10:00:00.000Z" },
          actions: { ...noActions },
        }),
      ],
    );
    setup(lockedWs);
    expect(screen.getByText("Please attach the signed copy.")).toBeInTheDocument();
    expect(screen.getByText("Our team will reopen this phase so you can make the changes. You don't need to do anything until then.")).toBeInTheDocument();
    expect(screen.queryByText("Our team asked for changes. Update this phase and submit it again.")).toBeNull();
  });

  it("shows the review note above the editable phase and Submit button on an unlocked reopened phase", () => {
    const reopenedWs = workspace(
      { currentStageKey: "phase_1", next: null },
      [
        stage(0, {
          state: "reopened",
          locked: false,
          viewable: true,
          canNext: false,
          canSubmit: true,
          waitingOn: null,
          progression: "next",
          review: { outcome: "changes_requested", note: "Update the date on page 2.", at: "2026-11-21T10:00:00.000Z" },
          actions: { ...noActions },
        }),
      ],
    );
    setup(reopenedWs);
    expect(screen.getByText("Update the date on page 2.")).toBeInTheDocument();
    expect(screen.getByText("Our team asked for changes. Update this phase and submit it again.")).toBeInTheDocument();
    expect(screen.queryByText("Our team will reopen this phase so you can make the changes. You don't need to do anything until then.")).toBeNull();
    expect(screen.getByRole("button", { name: "Submit Intake" })).toBeInTheDocument();
  });
});

