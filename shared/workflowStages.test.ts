import { describe, expect, it } from "vitest";
import {
  cloneWorkflowStage,
  computeProgress,
  deriveStages,
  findDisabledGatedStages,
  isDisabledGatedStage,
  MAX_STAGES,
  STAGE_KEY_MAX_LENGTH,
  STAGE_QUESTION_KEY_MAX_LENGTH,
  stageKeySchema,
  stageQuestionKeySchema,
  stripStageDefaults,
  validateDisabledStages,
  workflowStageSchema,
  type DerivableDefinition,
  type WorkflowStage,
} from "./workflowStages.js";

type State = DerivableDefinition["states"][number];
const state = (key: string, kind: string, phase?: string): State => ({
  key, label: `Staff ${key}`, customerLabel: `Customer ${key}`, kind, ...(phase ? { phase } : {}),
});
const order = (definition: DerivableDefinition) => deriveStages(definition).map((stage) => [stage.key, stage.statusKeys]);

/** Increment 19: format-2 derived stages follow the order in which their statuses first appear in `states`. */
describe("deriveStages order (format 2)", () => {
  const phases = [{ key: "phase_a", label: "Phase A" }, { key: "phase_b", label: "Phase B" }];

  it("puts a loose initial status first and a loose terminal status last (flow order)", () => {
    const stages = deriveStages({
      phases,
      states: [state("new", "initial"), state("a1", "active", "phase_a"), state("a2", "active", "phase_a"),
        state("b1", "active", "phase_b"), state("completed", "terminal")],
    });
    expect(stages.map((stage) => [stage.key, stage.statusKeys])).toEqual([
      ["new", ["new"]], ["phase_a", ["a1", "a2"]], ["phase_b", ["b1"]], ["completed", ["completed"]],
    ]);
    // Keys and labels are unchanged: loose stages use the status labels, phase groups the phase label.
    expect(stages[0]).toMatchObject({ customerLabel: "Customer new", staffLabel: "Staff new" });
    expect(stages[1]).toMatchObject({ customerLabel: "Phase A", staffLabel: "Phase A" });
  });

  it("keeps a loose status between two phases at its own position", () => {
    expect(order({
      phases,
      states: [state("a1", "initial", "phase_a"), state("approval", "active"), state("b1", "active", "phase_b")],
    })).toEqual([["phase_a", ["a1"]], ["approval", ["approval"]], ["phase_b", ["b1"]]]);
  });

  it("emits a phase group once, at its first status, with all its statuses (split around a loose status)", () => {
    expect(order({
      phases,
      states: [state("a1", "initial", "phase_a"), state("hold", "active"), state("a2", "active", "phase_a"), state("b1", "active", "phase_b")],
    })).toEqual([["phase_a", ["a1", "a2"]], ["hold", ["hold"]], ["phase_b", ["b1"]]]);
  });

  it("orders phases by their first status, not by the phases list; unknown phases and empty phases as before", () => {
    expect(order({
      phases: [...phases, { key: "phase_empty", label: "Empty" }],
      states: [state("b1", "initial", "phase_b"), state("x", "active", "no_such_phase"), state("a1", "active", "phase_a")],
    })).toEqual([["phase_b", ["b1"]], ["x", ["x"]], ["phase_a", ["a1"]]]);
  });

  it("keeps the earlier order when a loose status key equals a phase key (lookups by key take the first match)", () => {
    expect(order({
      phases,
      states: [state("phase_b", "initial"), state("a1", "active", "phase_a"), state("b1", "active", "phase_b")],
    })).toEqual([["phase_a", ["a1"]], ["phase_b", ["b1"]], ["phase_b", ["phase_b"]]]);
  });

  it("keeps the MAX_STAGES cap", () => {
    const states = Array.from({ length: MAX_STAGES + 5 }, (_, i) => state(`s${i}`, i === 0 ? "initial" : "active"));
    states.push(state("a1", "active", "phase_a"));
    expect(deriveStages({ phases, states })).toHaveLength(MAX_STAGES);
  });
});

describe("deriveStages (format 1, unchanged)", () => {
  it("one stage per kept status in states order; non-complete terminals and cancel statuses dropped", () => {
    expect(order({
      states: [state("submitted", "initial"), state("in_review", "active"), state("rejected", "terminal"),
        state("delivered", "active"), state("completed", "terminal"), state("canceled", "terminal")],
    })).toEqual([["submitted", ["submitted"]], ["in_review", ["in_review"]], ["delivered", ["delivered"]], ["completed", ["completed"]]]);
  });
});

function makeStage(overrides: Partial<WorkflowStage> = {}): WorkflowStage {
  return workflowStageSchema.parse({
    key: "intake",
    customerLabel: "Intake",
    staffLabel: "Intake",
    statusKeys: ["new"],
    actions: {
      uploadDocuments: true,
      answerQuestions: false,
      recordAudio: false,
      uploadAudio: false,
      teamFileReview: false,
    },
    folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio" },
    fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
    acknowledgement: { policy: "none" },
    progression: "next",
    adminTasks: [],
    completesOn: "manual",
    weight: 1,
    ...overrides,
  });
}

describe("Increment 27: disabled phases, progress denominator, and single-phase clone", () => {
  it("H-27a.1: emits blocking errors STAGE_TRANSITION_TO_DISABLED and STAGE_TARGET_DISABLED", () => {
    const stages = [
      makeStage({
        key: "intake",
        customerLabel: "Intake",
        statusKeys: ["new"],
        stageActions: { setStatusKey: "review" },
      }),
      makeStage({ key: "review", customerLabel: "Review", statusKeys: ["review"], disabled: true }),
      makeStage({ key: "done", customerLabel: "Done", statusKeys: ["completed"] }),
    ];
    const issues = validateDisabledStages({
      stages,
      transitions: [
        { from: "new", to: "review" },
        { from: "new", to: "completed" },
      ],
      initialState: "new",
      terminalKeys: new Set(["completed"]),
    });
    const codes = issues.map((i) => i.code);
    expect(codes).toContain("STAGE_TRANSITION_TO_DISABLED");
    expect(codes).toContain("STAGE_TARGET_DISABLED");
    expect(codes).not.toContain("STAGE_PATH_BROKEN_BY_DISABLED");
  });

  it("H-27a.2: emits STAGE_PATH_BROKEN_BY_DISABLED, STAGE_INITIAL_DISABLED, and STAGE_ALL_DISABLED", () => {
    const broken = validateDisabledStages({
      stages: [
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] }),
        makeStage({ key: "review", customerLabel: "Review", statusKeys: ["review"], disabled: true }),
        makeStage({ key: "done", customerLabel: "Done", statusKeys: ["completed"] }),
      ],
      transitions: [
        { from: "new", to: "review" },
        { from: "review", to: "completed" },
      ],
      initialState: "new",
      terminalKeys: new Set(["completed"]),
    });
    expect(broken.map((i) => i.code)).toContain("STAGE_PATH_BROKEN_BY_DISABLED");

    const initialDisabled = validateDisabledStages({
      stages: [
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"], disabled: true }),
        makeStage({ key: "done", customerLabel: "Done", statusKeys: ["completed"] }),
      ],
      transitions: [],
      initialState: "new",
      terminalKeys: new Set(["completed"]),
    });
    expect(initialDisabled.map((i) => i.code)).toContain("STAGE_INITIAL_DISABLED");

    const allDisabled = validateDisabledStages({
      stages: [
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"], disabled: true }),
      ],
      transitions: [],
      initialState: "new",
    });
    expect(allDisabled.map((i) => i.code)).toEqual(["STAGE_ALL_DISABLED"]);
  });

  it("H-27a.3: identifies disabled gated phases (payment, policy ack, review_submission)", () => {
    expect(isDisabledGatedStage(makeStage({ disabled: false, completesOn: "payment" }))).toBe(false);
    expect(isDisabledGatedStage(makeStage({ disabled: true, completesOn: "payment" }))).toBe(true);
    expect(isDisabledGatedStage(makeStage({ disabled: true, adminTasks: ["review_submission"] }))).toBe(true);
    expect(
      isDisabledGatedStage(
        makeStage({
          disabled: true,
          acknowledgement: { policy: "required", source: "policy", policyPublicId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
        }),
      ),
    ).toBe(true);
    expect(isDisabledGatedStage(makeStage({ disabled: true }))).toBe(false);
  });

  it("N-27h: excludes disabled stages from computeProgress denominator so 100% stays reachable", () => {
    const stages = [
      { key: "intake", weight: 2, disabled: false },
      { key: "skipped", weight: 5, disabled: true },
      { key: "review", weight: 2 },
    ];
    // 2 of 4 active weight completed -> 50% (not 2 of 9 = 22%).
    expect(
      computeProgress({
        stages,
        completedStageKeys: new Set(["intake"]),
        statusCategory: "working",
        explicitPercent: null,
      }),
    ).toEqual({ derived: 50, shown: 50 });

    // Done status reaches 100% even though the disabled stage is not in completedStageKeys.
    expect(
      computeProgress({
        stages,
        completedStageKeys: new Set(["intake", "review"]),
        statusCategory: "done",
        explicitPercent: null,
      }),
    ).toEqual({ derived: 100, shown: 100 });
  });

  it("stripStageDefaults drops disabled: false and keeps disabled: true", () => {
    expect(stripStageDefaults({ key: "a", disabled: false })).toEqual({ key: "a" });
    expect(stripStageDefaults({ key: "a", disabled: true })).toEqual({ key: "a", disabled: true });
  });

  it("C3 / L-27b / N-27n: cloneWorkflowStage regenerates keys, clears side effects & payment trigger, and lists cleared bindings", () => {
    const source = makeStage({
      key: "payment_step",
      customerLabel: "Payment",
      staffLabel: "Payment",
      statusKeys: ["awaiting_payment"],
      completesOn: "payment",
      stageActions: { emailTemplateKey: "order_paid", setStatusKey: "in_progress" },
      acknowledgement: { policy: "required", source: "policy", policyPublicId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
      folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: true, createAudio: true },
      fileSync: { originals: "01ARZ3NDEKTSV4RRFFQ69G5FAV", conversionStaging: null, intakeDelivery: null },
      questions: [{ key: "billing_ref", prompt: "Enter billing reference", required: true }],
    });

    const { stage: cloned, clearedBindings } = cloneWorkflowStage(
      source,
      [source],
      new Set(["payment_step_copy"]),
    );

    expect(cloned.key).toBe("payment_step_copy_2");
    expect(cloned.customerLabel).toBe("Payment (copy)");
    expect(cloned.staffLabel).toBe("Payment (copy)");
    expect(cloned.statusKeys).toEqual([]);
    expect(cloned.completesOn).toBe("manual");
    expect(cloned.stageActions).toBeUndefined();
    expect(cloned.acknowledgement).toEqual({ policy: "none" });
    expect(cloned.folders).toEqual({
      documents: "{phase_key}/Docs",
      audio: "{phase_key}/Audio",
      createDocuments: false,
      createAudio: false,
    });
    expect(cloned.fileSync).toEqual({ originals: null, conversionStaging: null, intakeDelivery: null });
    expect(cloned.questions).toEqual([
      { key: "billing_ref_copy", prompt: "Enter billing reference", required: true },
    ]);
    expect(clearedBindings.length).toBeGreaterThanOrEqual(4);
    expect(clearedBindings.some((b) => /payment/i.test(b))).toBe(true);
    expect(clearedBindings.some((b) => /status/i.test(b))).toBe(true);
  });

  it("STAGE_PATH_BROKEN_BY_DISABLED only blames disabling (branching, pre-existing gap, empty statusKeys)", () => {
    // (a) Branching workflow with one unrelated disabled phase publishes clean (zero STAGE_PATH_BROKEN_BY_DISABLED).
    const branching = validateDisabledStages({
      stages: [
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] }),
        makeStage({ key: "fast_track", customerLabel: "Fast track", statusKeys: ["fast"] }),
        makeStage({ key: "manual_review", customerLabel: "Manual review", statusKeys: ["review"] }),
        makeStage({ key: "optional_disabled", customerLabel: "Optional", statusKeys: ["opt"], disabled: true }),
        makeStage({ key: "done", customerLabel: "Done", statusKeys: ["completed"] }),
      ],
      transitions: [
        { from: "new", to: "fast" },
        { from: "new", to: "review" },
        { from: "fast", to: "completed" },
        { from: "review", to: "completed" },
      ],
      initialState: "new",
      terminalKeys: new Set(["completed"]),
    });
    expect(branching).toEqual([]);

    // (b) Same gap without any disabled phase is not STAGE_PATH_BROKEN_BY_DISABLED.
    const preExistingGap = validateDisabledStages({
      stages: [
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] }),
        makeStage({ key: "island", customerLabel: "Island", statusKeys: ["island"] }),
        makeStage({ key: "done", customerLabel: "Done", statusKeys: ["completed"] }),
      ],
      transitions: [{ from: "new", to: "completed" }],
      initialState: "new",
      terminalKeys: new Set(["completed"]),
    });
    expect(preExistingGap).toEqual([]);

    // (c) A phase with empty statusKeys does not produce STAGE_PATH_BROKEN_BY_DISABLED.
    const emptyStatus = validateDisabledStages({
      stages: [
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["new"] }),
        { ...makeStage({ key: "unassigned", customerLabel: "Unassigned" }), statusKeys: [] },
        makeStage({ key: "disabled_step", customerLabel: "Disabled", statusKeys: ["dis"], disabled: true }),
        makeStage({ key: "done", customerLabel: "Done", statusKeys: ["completed"] }),
      ],
      transitions: [{ from: "new", to: "completed" }],
      initialState: "new",
      terminalKeys: new Set(["completed"]),
    });
    expect(emptyStatus).toEqual([]);
  });

  it("L-27v: cloneWorkflowStage produces schema-valid stage & question keys from max-length (48-char) source keys", () => {
    const maxStageKey = "a".repeat(STAGE_KEY_MAX_LENGTH);
    const maxQuestionKey = "9" + "q-".repeat(23) + "z";
    expect(maxQuestionKey.length).toBe(STAGE_QUESTION_KEY_MAX_LENGTH);
    const source = makeStage({
      key: maxStageKey,
      customerLabel: "L".repeat(60),
      staffLabel: "S".repeat(60),
      questions: [{ key: maxQuestionKey, prompt: "Prompt", required: false }],
    });
    const { stage: cloned } = cloneWorkflowStage(source, [source]);
    expect(cloned.key.length).toBeLessThanOrEqual(STAGE_KEY_MAX_LENGTH);
    expect(cloned.questions![0]!.key.length).toBeLessThanOrEqual(STAGE_QUESTION_KEY_MAX_LENGTH);
    expect(stageKeySchema.safeParse(cloned.key).success).toBe(true);
    expect(stageQuestionKeySchema.safeParse(cloned.questions![0]!.key).success).toBe(true);
    expect(() => workflowStageSchema.parse({ ...cloned, statusKeys: ["new"] })).not.toThrow();
  });

  it("N-27r: findDisabledGatedStages detects definition-level acceptanceGates on disabled phase statuses", () => {
    const gatedByDefinition = makeStage({
      key: "intake",
      customerLabel: "Intake",
      statusKeys: ["submitted"],
      disabled: true,
      completesOn: "manual",
      acknowledgement: { policy: "none" },
      adminTasks: [],
    });
    const enabledStage = makeStage({
      key: "review",
      customerLabel: "Review",
      statusKeys: ["in_review"],
      disabled: false,
    });
    const found = findDisabledGatedStages({
      stages: [gatedByDefinition, enabledStage],
      acceptanceGates: [
        { key: "terms_gate", policyPublicId: "pol_terms", point: { stepKey: "submitted" } },
        { key: "review_gate", policyPublicId: "pol_review", point: { stepKey: "in_review" } },
      ],
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.key).toBe("intake");
    expect(found[0]?.acceptanceGateKeys).toEqual(["terms_gate"]);
    expect(found[0]?.reasons.join(" ")).toContain("terms_gate");
  });

  it("N-27ak: findDisabledGatedStages trims whitespace around acceptanceGates[].point.stepKey", () => {
    const disabledStage = makeStage({
      key: "intake",
      customerLabel: "Intake",
      statusKeys: ["status_x"],
      disabled: true,
    });
    const found = findDisabledGatedStages({
      stages: [disabledStage],
      acceptanceGates: [
        { key: "trimmed_gate", policyPublicId: "pol_x", point: { stepKey: " status_x " } },
      ],
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.acceptanceGateKeys).toEqual(["trimmed_gate"]);
  });

  it("N-27an: cloneWorkflowStage avoids retired/reserved stage keys passed as optional third argument", () => {
    const source = makeStage({ key: "phase_1", customerLabel: "Phase 1", statusKeys: ["submitted"] });
    const { stage: cloned } = cloneWorkflowStage(source, [source], ["phase_1_copy", "phase_1_copy_2"]);
    expect(cloned.key).toBe("phase_1_copy_3");
  });
});
