/**
 * QA click-through 3d314197 (customer dead end): the shared customer step predicate over the whole matrix.
 *
 * completesOn (manual / payment / customer) x progression (next / submit_lock) x acceptance (automatic / team) x
 * customer actions (none / some) x customer choices (0, 1 forward, 1 terminal, 1 same-phase, forward + terminal,
 * two forward) x run state (open, reopened, submitted, in review, accepted) x phase locked (no / yes).
 *
 * Invariant: whenever the customer is on their own current phase, they have exactly one of Submit, Next or an
 * explicit waitingOn; "status_action" always comes with at least one offered choice; the offered choices are
 * exactly the ones the server's exit guard accepts; and the order button reads "Continue order" exactly when the
 * customer has something to do.
 */
import { describe, expect, it } from "vitest";
import { stageAutoAcceptIssues, type WorkflowStage } from "../../../shared/workflowStages.js";
import { customerOrderAction } from "./customerOrderAction.js";
import {
  autoAdvanceTarget,
  customerChoicesFrom,
  customerExitBlockReason,
  customerPhaseStep,
  customerStepKind,
  phaseExitBlock,
  stageIndexOfStatus,
  stageModelOf,
  teamAcceptMove,
  type CustomerChoice,
  type PhaseRunState,
} from "./stageModel.js";
import { DEFAULT_WORKFLOW, type WorkflowDefinition } from "./workflowTypes.js";

type StageShape = Pick<WorkflowStage, "progression" | "completesOn" | "adminTasks" | "actions">;

const NO_ACTIONS = { uploadDocuments: false, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false };
const SOME_ACTIONS = { ...NO_ACTIONS, uploadDocuments: true };

const CHOICE_SETS: Record<string, CustomerChoice[]> = {
  none: [],
  oneForward: [{ to: "p2_open", kind: "next_phase" }],
  oneTerminal: [{ to: "completed", kind: "terminal" }],
  oneSamePhase: [{ to: "p1_review", kind: "same_phase" }],
  forwardAndTerminal: [
    { to: "p2_open", kind: "next_phase" },
    { to: "completed", kind: "terminal" },
  ],
  twoForward: [
    { to: "p2_open", kind: "next_phase" },
    { to: "p2_alt", kind: "next_phase" },
  ],
};
const STATES: PhaseRunState[] = ["open", "reopened", "submitted", "in_review", "accepted"];

interface Cell {
  stage: StageShape;
  state: PhaseRunState;
  phaseLocked: boolean;
  choicesName: string;
  choices: CustomerChoice[];
  label: string;
}

function matrix(): Cell[] {
  const cells: Cell[] = [];
  for (const completesOn of ["manual", "payment", "customer"] as const)
    for (const progression of ["next", "submit_lock"] as const)
      for (const team of [false, true])
        for (const actions of [NO_ACTIONS, SOME_ACTIONS])
          for (const [choicesName, choices] of Object.entries(CHOICE_SETS))
            for (const state of STATES)
              for (const phaseLocked of [false, true]) {
                // Only Submit and lock locks a phase, and only once it was submitted (or is reopened unlocked).
                if (phaseLocked && progression !== "submit_lock") continue;
                const stage: StageShape = { completesOn, progression, adminTasks: team ? ["review_submission"] : [], actions };
                cells.push({
                  stage,
                  state,
                  phaseLocked,
                  choicesName,
                  choices,
                  label: `${completesOn}/${progression}/${team ? "team" : "auto"}/${actions === NO_ACTIONS ? "no-actions" : "actions"}/${choicesName}/${state}/${phaseLocked ? "locked" : "unlocked"}`,
                });
              }
  return cells;
}

const mustSubmit = (stage: StageShape) => stage.progression === "submit_lock" || stage.completesOn === "customer";

describe("customerPhaseStep matrix (no customer dead end)", () => {
  const cells = matrix();

  it("covers the full matrix", () => {
    expect(cells.length).toBeGreaterThan(900);
  });

  it("gives the customer exactly one of Submit, Next or an explicit waitingOn, in every cell", () => {
    const deadEnds: string[] = [];
    for (const cell of cells) {
      const step = customerPhaseStep({ stage: cell.stage, state: cell.state, active: true, phaseLocked: cell.phaseLocked, choices: cell.choices });
      const affordances = [step.canSubmit, step.canNext, step.waitingOn !== null].filter(Boolean).length;
      if (affordances !== 1) deadEnds.push(`${cell.label}: ${JSON.stringify(step)}`);
      if (step.waitingOn === "status_action" && step.offered.length === 0) deadEnds.push(`${cell.label}: decision without choices`);
    }
    expect(deadEnds).toEqual([]);
  });

  it("offers exactly the choices the server's exit guard accepts", () => {
    for (const cell of cells) {
      const step = customerPhaseStep({ stage: cell.stage, state: cell.state, active: true, phaseLocked: cell.phaseLocked, choices: cell.choices });
      const accepted = cell.choices.filter((choice) => phaseExitBlock(cell.stage, cell.state, choice.kind === "same_phase") === null);
      expect(step.offered, cell.label).toEqual(accepted);
    }
  });

  it("an unsubmitted customer-submitted phase offers Submit and no choice that leaves it (R12a)", () => {
    for (const cell of cells.filter((candidate) => mustSubmit(candidate.stage) && (candidate.state === "open" || candidate.state === "reopened") && !candidate.phaseLocked)) {
      const step = customerPhaseStep({ stage: cell.stage, state: cell.state, active: true, phaseLocked: false, choices: cell.choices });
      expect(step, cell.label).toMatchObject({ canSubmit: true, canNext: false, waitingOn: null });
      expect(step.offered, cell.label).toEqual([]);
      expect(customerStepKind(cell.stage), cell.label).toBe("submit");
    }
  });

  it("the QA defect cell: completes on customer + progression next + a customer choice into the next phase", () => {
    const stage: StageShape = { completesOn: "customer", progression: "next", adminTasks: [], actions: SOME_ACTIONS };
    const step = customerPhaseStep({ stage, state: "open", active: true, phaseLocked: false, choices: CHOICE_SETS.oneForward! });
    expect(step).toMatchObject({ canSubmit: true, canNext: false, waitingOn: null });
    // …and the mutation it maps to is Submit, not Next (the editor's default progression stays "next").
    expect(customerStepKind(stage)).toBe("submit");
  });

  it("after submission: team review → waiting for the team; after acceptance the customer's choices appear", () => {
    const stage: StageShape = { completesOn: "customer", progression: "next", adminTasks: ["review_submission"], actions: SOME_ACTIONS };
    const choices = CHOICE_SETS.forwardAndTerminal!;
    expect(customerPhaseStep({ stage, state: "submitted", active: true, phaseLocked: false, choices })).toMatchObject({ waitingOn: "team", offered: [] });
    expect(customerPhaseStep({ stage, state: "in_review", active: true, phaseLocked: false, choices })).toMatchObject({ waitingOn: "team", offered: [] });
    const accepted = customerPhaseStep({ stage, state: "accepted", active: true, phaseLocked: true, choices });
    expect(accepted.waitingOn).toBe("status_action");
    expect(accepted.offered.map((choice) => choice.to)).toEqual(["p2_open", "completed"]);
  });

  it("a same-phase move stays offered while the team reviews (review L-B)", () => {
    const stage: StageShape = { completesOn: "customer", progression: "next", adminTasks: ["review_submission"], actions: NO_ACTIONS };
    const step = customerPhaseStep({ stage, state: "submitted", active: true, phaseLocked: false, choices: CHOICE_SETS.oneSamePhase! });
    expect(step).toMatchObject({ waitingOn: "status_action", offered: [{ to: "p1_review" }] });
  });

  it("not the customer's turn (not owner, not current, locked or terminal order): nothing at all", () => {
    for (const cell of cells.slice(0, 200)) {
      const step = customerPhaseStep({ stage: cell.stage, state: cell.state, active: false, phaseLocked: cell.phaseLocked, choices: cell.choices });
      expect(step, cell.label).toMatchObject({ canSubmit: false, canNext: false, waitingOn: null });
    }
  });

  it("the order button reads Continue exactly when the owner has Submit, Next or a choice; Open otherwise", () => {
    for (const cell of cells) {
      const step = customerPhaseStep({ stage: cell.stage, state: cell.state, active: true, phaseLocked: cell.phaseLocked, choices: cell.choices });
      const ownerCanAct = step.canSubmit || step.canNext || step.waitingOn === "status_action";
      // attention is deliberately the opposite of the step: on a format-3 phase the step decides (QA item 8 (2)).
      const attention = ownerCanAct ? "staff_review" : "customer_response";
      expect(customerOrderAction({ owner: true, terminal: false, attention, started: true, ownerCanAct }), cell.label).toBe(ownerCanAct ? "continue" : "open");
      expect(customerOrderAction({ owner: true, terminal: false, attention, started: false, ownerCanAct }), cell.label).toBe(ownerCanAct ? "start" : "open");
      expect(customerOrderAction({ owner: false, terminal: false, attention, started: true, ownerCanAct }), cell.label).toBe("open");
      expect(customerOrderAction({ owner: true, terminal: true, attention, started: true, ownerCanAct }), cell.label).toBe("view");
    }
    // Formats 1/2 (no format-3 phase): attention decides, as before.
    expect(customerOrderAction({ owner: true, terminal: false, attention: "customer_response", started: true, ownerCanAct: null })).toBe("continue");
    expect(customerOrderAction({ owner: true, terminal: false, attention: "staff_review", started: true })).toBe("open");
  });

  it("QA item 8 (2): phase 2 customer-submitted, team-reviewed, not yet submitted, status needs team attention → Continue", () => {
    const stage: StageShape = { completesOn: "customer", progression: "next", adminTasks: ["review_submission"], actions: SOME_ACTIONS };
    const step = customerPhaseStep({ stage, state: "open", active: true, phaseLocked: false, choices: [] });
    expect(customerOrderAction({ owner: true, terminal: false, attention: "staff_review", started: true, ownerCanAct: step.canSubmit || step.canNext || step.waitingOn === "status_action" })).toBe("continue");
    const waiting = customerPhaseStep({ stage, state: "submitted", active: true, phaseLocked: false, choices: [] });
    expect(customerOrderAction({ owner: true, terminal: false, attention: "customer_response", started: true, ownerCanAct: waiting.canSubmit || waiting.canNext || waiting.waitingOn === "status_action" })).toBe("open");
  });
});

describe("moves after a submit or a team accept (lead rulings a and b)", () => {
  it("automatic acceptance moves only along a single forward choice", () => {
    expect(autoAdvanceTarget(CHOICE_SETS.oneForward!)).toBe("p2_open");
    expect(autoAdvanceTarget(CHOICE_SETS.none!)).toBeNull();
    expect(autoAdvanceTarget(CHOICE_SETS.oneTerminal!)).toBeNull();
    expect(autoAdvanceTarget(CHOICE_SETS.oneSamePhase!)).toBeNull();
    expect(autoAdvanceTarget(CHOICE_SETS.forwardAndTerminal!)).toBeNull();
    expect(autoAdvanceTarget(CHOICE_SETS.twoForward!)).toBeNull();
    // A move inside the phase (e.g. into its review status) is not a decision about how the phase ends.
    expect(autoAdvanceTarget([...CHOICE_SETS.oneSamePhase!, ...CHOICE_SETS.oneForward!])).toBe("p2_open");
  });

  it("team accept: one forward choice → move along it; choices → customer decides; none → staff transition", () => {
    expect(teamAcceptMove(CHOICE_SETS.oneForward!)).toEqual({ kind: "customer_choice", to: "p2_open" });
    expect(teamAcceptMove(CHOICE_SETS.oneTerminal!)).toEqual({ kind: "customer_decides" });
    expect(teamAcceptMove(CHOICE_SETS.forwardAndTerminal!)).toEqual({ kind: "customer_decides" });
    expect(teamAcceptMove(CHOICE_SETS.twoForward!)).toEqual({ kind: "customer_decides" });
    expect(teamAcceptMove(CHOICE_SETS.none!)).toEqual({ kind: "staff" });
    expect(teamAcceptMove(CHOICE_SETS.oneSamePhase!)).toEqual({ kind: "staff" });
    expect(teamAcceptMove([...CHOICE_SETS.oneSamePhase!, ...CHOICE_SETS.oneForward!])).toEqual({ kind: "customer_choice", to: "p2_open" });
  });

  it("matrix dimension 'move refused by gate': a refused automatic or system move leaves the customer the choice", () => {
    // Review L-S1: the submit / accept stands (state accepted), the status stays, so the choice set is unchanged.
    for (const team of [false, true])
      for (const progression of ["next", "submit_lock"] as const)
        for (const [name, choices] of Object.entries(CHOICE_SETS)) {
          const stage: StageShape = { completesOn: "customer", progression, adminTasks: team ? ["review_submission"] : [], actions: SOME_ACTIONS };
          const moves = team ? teamAcceptMove(choices).kind === "customer_choice" : autoAdvanceTarget(choices) !== null;
          if (!moves) continue;
          for (const phaseLocked of progression === "submit_lock" ? [true] : [false]) {
            const step = customerPhaseStep({ stage, state: "accepted", active: true, phaseLocked, choices });
            expect(step.waitingOn, `${name}/${progression}/${team}`).toBe("status_action");
            expect(step.offered.some((choice) => choice.kind === "next_phase"), name).toBe(true);
          }
        }
  });

  it("every cell where the order does not move by itself after an automatic accept leaves the customer an affordance", () => {
    const stage: StageShape = { completesOn: "customer", progression: "next", adminTasks: [], actions: SOME_ACTIONS };
    for (const [name, choices] of Object.entries(CHOICE_SETS)) {
      if (autoAdvanceTarget(choices)) continue;
      const step = customerPhaseStep({ stage, state: "accepted", active: true, phaseLocked: false, choices });
      // Choices → the customer decides ("Your decision is needed" with buttons); none → the team moves it on.
      expect(step.waitingOn, name).toBe(choices.length > 0 ? "status_action" : "team");
    }
  });
});

/* ---------------------------------------------------------------- real definitions: classification and formats */

function v3Definition(lastChoices: { to: string; allowedBy: ("customer" | "staff")[] }[], stageOverrides: Partial<WorkflowStage> = {}): WorkflowDefinition {
  const base = {
    actions: NO_ACTIONS,
    adminTasks: [] as WorkflowStage["adminTasks"],
    progression: "next" as const,
    completesOn: "customer" as const,
  };
  return {
    states: [
      { key: "p1_open", label: "P1", customerLabel: "P1", kind: "initial", tone: "info" },
      { key: "p1_review", label: "P1 review", customerLabel: "P1 review", kind: "active", tone: "info" },
      { key: "p2_open", label: "P2", customerLabel: "P2", kind: "active", tone: "info" },
      { key: "p2_alt", label: "P2 alt", customerLabel: "P2 alt", kind: "active", tone: "info" },
      { key: "completed", label: "Closed", customerLabel: "Closed", kind: "terminal", tone: "success" },
      { key: "canceled", label: "Canceled", customerLabel: "Canceled", kind: "terminal", tone: "neutral" },
    ],
    transitions: [
      ...lastChoices.map((choice) => ({ from: "p1_review", to: choice.to, allowedBy: choice.allowedBy, notifyCustomer: false, requiresNote: false })),
      { from: "p1_review", to: "canceled", allowedBy: ["customer", "staff"], notifyCustomer: false, requiresNote: false },
      { from: "p1_open", to: "p1_review", allowedBy: ["customer", "staff"], notifyCustomer: false, requiresNote: false },
      { from: "p2_open", to: "completed", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false },
    ],
    stages: [
      { ...base, ...stageOverrides, key: "p1", customerLabel: "One", staffLabel: "One", statusKeys: ["p1_open", "p1_review"] },
      { ...base, key: "p2", customerLabel: "Two", staffLabel: "Two", statusKeys: ["p2_open", "p2_alt", "completed"] },
    ],
  } as unknown as WorkflowDefinition;
}

describe("customerChoicesFrom on a format-3 definition", () => {
  it("classifies forward, terminal and same-phase choices and never returns cancel or staff-only moves", () => {
    const definition = v3Definition([
      { to: "p2_open", allowedBy: ["customer"] },
      { to: "p2_alt", allowedBy: ["staff"] },
      { to: "completed", allowedBy: ["customer"] },
    ]);
    const model = stageModelOf(definition);
    expect(customerChoicesFrom(definition, model, "p1_review")).toEqual([
      { to: "p2_open", kind: "next_phase" },
      { to: "completed", kind: "terminal" },
    ]);
    expect(customerChoicesFrom(definition, model, "p1_open")).toEqual([{ to: "p1_review", kind: "same_phase" }]);
    expect(customerChoicesFrom(definition, model, "p2_open")).toEqual([]);
  });

  it("the exit guard and the step agree on the real definition (customerExitBlockReason = phaseExitBlock)", () => {
    const definition = v3Definition([{ to: "p2_open", allowedBy: ["customer"] }]);
    const model = stageModelOf(definition);
    const stage = model.stages[0]!;
    for (const state of [null, ...STATES]) expect(customerExitBlockReason(model, "p1_review", state)).toBe(phaseExitBlock(stage, state, false));
  });

  it("formats 1/2 (derived phases) are never blocked by the format-3 exit guard", () => {
    const derived = {
      states: [
        { key: "new", label: "New", customerLabel: "New", kind: "initial", tone: "info" },
        { key: "done", label: "Done", customerLabel: "Done", kind: "terminal", tone: "success" },
      ],
      transitions: [{ from: "new", to: "done", allowedBy: ["customer"], notifyCustomer: false, requiresNote: false }],
    } as unknown as WorkflowDefinition;
    const model = stageModelOf(derived);
    expect(model.derived).toBe(true);
    for (const state of [null, ...STATES]) expect(customerExitBlockReason(model, "new", state)).toBeNull();
  });
});

/** QA (3:18 PM): older-format orders (formats 1 and 2, derived phases) at a customer-decision status. */
describe("matrix dimension 'older format' (formats 1/2): a customer status choice is offered, never a dead end", () => {
  const phaseOf: Record<string, string> = { submitted: "intake", in_review: "intake", awaiting_customer: "work", in_progress: "work", delivered: "work", completed: "work" };
  const formats: [1 | 2, WorkflowDefinition][] = [
    [1, DEFAULT_WORKFLOW],
    [2, { ...DEFAULT_WORKFLOW, phases: [{ key: "intake", label: "Intake" }, { key: "work", label: "Work" }], states: DEFAULT_WORKFLOW.states.map((st) => (phaseOf[st.key] ? { ...st, phase: phaseOf[st.key] } : st)) }],
  ];
  // The shipped default before phases: awaiting_customer → in_review (customer "Return to review"); delivered → completed.
  const cells: [string, string[], CustomerChoice["kind"][] | null][] = [
    ["submitted", [], null], // only cancel for the customer: waits for the team
    ["in_review", [], null],
    ["awaiting_customer", ["in_review"], null],
    ["in_progress", [], null],
    ["delivered", ["completed"], ["terminal"]],
  ];
  for (const [format, definition] of formats) {
    it(`format ${format}: owner on the current status gets status_action exactly when a non-cancel customer choice exists`, () => {
      const model = stageModelOf(definition);
      expect(model.derived).toBe(true);
      expect(model.format).toBe(format);
      for (const [statusKey, targets, kinds] of cells) {
        const stage = model.stages[stageIndexOfStatus(model, statusKey)]!;
        const choices = customerChoicesFrom(definition, model, statusKey);
        expect(choices.map((c) => c.to), statusKey).toEqual(targets);
        if (kinds) expect(choices.map((c) => c.kind), statusKey).toEqual(kinds);
        const step = customerPhaseStep({ stage, state: "open", active: true, phaseLocked: false, choices });
        const affordances = [step.canSubmit, step.canNext, step.waitingOn !== null].filter(Boolean).length;
        expect(affordances, statusKey).toBe(1);
        expect(step.canSubmit || step.canNext, statusKey).toBe(false); // derived phases have no Submit/Next
        expect(step.waitingOn, statusKey).toBe(targets.length > 0 ? "status_action" : "team");
        expect(step.offered.map((c) => c.to), statusKey).toEqual(targets);
        // Never blocked by the format-3 guard.
        for (const target of targets) expect(customerExitBlockReason(model, statusKey, "open"), `${statusKey}→${target}`).toBeNull();
        // Not the customer's turn: nothing.
        expect(customerPhaseStep({ stage, state: "open", active: false, phaseLocked: false, choices })).toMatchObject({ canSubmit: false, canNext: false, waitingOn: null });
      }
    });
  }
});

describe("publish-time validation (R12c)", () => {
  const stages = (last: Partial<WorkflowStage>) =>
    [
      { completesOn: "customer", adminTasks: [], statusKeys: ["p1_open", "p1_review"], ...last },
      { completesOn: "manual", adminTasks: [], statusKeys: ["p2_open"] },
    ] as Pick<WorkflowStage, "completesOn" | "adminTasks" | "statusKeys">[];

  it("refuses a non-final automatic-accept customer phase with no customer move into the next phase (unchanged)", () => {
    expect(stageAutoAcceptIssues(stages({}), [{ from: "p1_review", to: "completed", allowedBy: ["customer"] }]).map((issue) => issue.code)).toEqual(["STAGE_AUTO_ACCEPT_NO_TRANSITION"]);
  });

  it("does not block combinations that work: forward + terminal, two forward, team acceptance, a final phase", () => {
    expect(stageAutoAcceptIssues(stages({}), [{ from: "p1_review", to: "p2_open", allowedBy: ["customer"] }, { from: "p1_review", to: "completed", allowedBy: ["customer"] }])).toEqual([]);
    expect(stageAutoAcceptIssues(stages({ adminTasks: ["review_submission"] }), [])).toEqual([]);
    // The final phase: the status waits for staff (explicit "waiting for the team"), so it is never refused.
    expect(stageAutoAcceptIssues([{ completesOn: "customer", adminTasks: [], statusKeys: ["p1_open"] }], [])).toEqual([]);
  });
});
