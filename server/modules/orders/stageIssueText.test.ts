/**
 * Increment 27 (S27-2, lead's ruling): schema issues on draft phases read as plain sentences naming the phase, and the
 * validation library's own wording never reaches an issue message. Code STAGE_FIELD_INVALID and the path are unchanged.
 */
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  deriveStages,
  MAX_STAGE_STATUSES,
  MAX_STAGE_TEMPLATE_QUESTIONS,
  STAGE_KEY_MAX,
  STAGE_KEY_MIN,
  STAGE_LABEL_MAX,
  STAGE_WEIGHT_MAX,
  STAGE_WEIGHT_MIN,
  phaseIssueText,
  phaseName,
  validateDisabledStages,
  validateStages,
  workflowStagesSchema,
  type WorkflowStage,
} from "../../../shared/workflowStages.js";
import { STAGE_ISSUE_LABEL_MAX, phaseLabelForMessage, stageIssueMessage } from "./stageIssueText.js";
import type { Services } from "../../container.js";
import type { Tx } from "../../core/types.js";
import { checkStageTargets } from "./stageTargets.js";
import { toDraft, validateDraft, validateStageKeyLineage } from "./workflowDesign.js";
import { workflowFindings, type PackageWorkflow } from "./workflowTransfer.js";
import { DEFAULT_WORKFLOW } from "./workflowTypes.js";

/** N-27bp: one pattern for every library wording a message must never carry. */
const RAW_WORDING =
  /too small|too big|expected|invalid input|invalid option|invalid key in|invalid element in|invalid string|unrecognized key|must match pattern|received|>=|<=|\bNaN\b|\bundefined\b|zod/iu;
const base = () => structuredClone(deriveStages(DEFAULT_WORKFLOW)) as unknown as Record<string, unknown>[];

/** The draft-validation issues on `stages` for a definition whose third phase was patched. */
function issuesFor(patch: (stage: Record<string, unknown>) => void, index = 2, retireAllKeys = false) {
  const stages = base();
  stages[index]!.customerLabel = "Review";
  const keys = stages.map((stage) => String(stage.key));
  patch(stages[index]!);
  const definition = { ...toDraft(DEFAULT_WORKFLOW), stages } as unknown as Parameters<typeof validateDraft>[0];
  const options = retireAllKeys ? { stageKeyLineage: { historicalKeys: new Set(keys), allowedLineageKeys: new Set<string>() } } : undefined;
  return validateDraft(definition, options).filter((issue) => issue.path.startsWith("stages"));
}

function only(patch: (stage: Record<string, unknown>) => void, index = 2) {
  const issues = issuesFor(patch, index).filter((issue) => issue.code === "STAGE_FIELD_INVALID");
  expect(issues.length, JSON.stringify(issues)).toBeGreaterThan(0);
  for (const issue of issues) expect(issue.message).not.toMatch(RAW_WORDING);
  return issues[0]!;
}

describe("S27-2: plain phase issue messages", () => {
  it("statusKeys: empty (too_small), too many (too_big), missing and wrong type", () => {
    const empty = only((s) => { s.statusKeys = []; });
    expect(empty).toMatchObject({ path: "stages.2.statusKeys", message: "Phase 3 (Review): Choose at least one status." });
    const many = only((s) => { s.statusKeys = Array.from({ length: MAX_STAGE_STATUSES + 1 }, (_, i) => `status_${i}`); });
    expect(many.message).toBe(`Phase 3 (Review): Choose at most ${MAX_STAGE_STATUSES} statuses.`);
    expect(only((s) => { delete s.statusKeys; }).message).toBe("Phase 3 (Review): Choose the statuses that belong to it.");
    expect(only((s) => { s.statusKeys = "draft"; }).message).toBe("Phase 3 (Review): Choose the statuses that belong to it.");
  });

  it("key: too short, too long, wrong format, missing", () => {
    const keyLength = `Phase 3 (Review): Use a key of ${STAGE_KEY_MIN} to ${STAGE_KEY_MAX} characters.`;
    expect(only((s) => { s.key = "a".repeat(STAGE_KEY_MIN - 1); }).message).toBe(keyLength);
    expect(only((s) => { s.key = `k${"x".repeat(STAGE_KEY_MAX)}`; }).message).toBe(keyLength);
    expect(only((s) => { s.key = "Not-Valid"; }).message).toContain("Phase 3 (Review): Start its key with a lowercase letter");
    expect(only((s) => { delete s.key; }).message).toBe("Phase 3 (Review): Give it a key.");
  });

  it("customerLabel and staffLabel: empty, too long, missing (the phase is then named by its staff label or number)", () => {
    expect(only((s) => { s.customerLabel = "  "; s.staffLabel = "Team review"; })).toMatchObject({
      path: "stages.2.customerLabel", message: "Phase 3 (Team review): Enter a customer label.",
    });
    expect(only((s) => { s.staffLabel = "y".repeat(STAGE_LABEL_MAX + 1); }).message).toBe(`Phase 3 (Review): Use at most ${STAGE_LABEL_MAX} characters for its staff label.`);
    expect(only((s) => { delete s.customerLabel; delete s.staffLabel; }).message).toBe("Phase 3: Enter a customer label.");
  });

  it("questions: too many, wrong type, a question without a valid key or prompt", () => {
    const questionKey = `q_${"one"}`;
    const question = { key: questionKey, prompt: "What is the delivery address?", required: false };
    const many = only((s) => { s.questions = Array.from({ length: MAX_STAGE_TEMPLATE_QUESTIONS + 1 }, (_, i) => ({ ...question, key: `q_${i}` })); });
    expect(many.message).toBe(`Phase 3 (Review): Use at most ${MAX_STAGE_TEMPLATE_QUESTIONS} questions.`);
    expect(only((s) => { s.questions = "none"; }).message).toBe("Phase 3 (Review): List its questions.");
    expect(only((s) => { s.questions = [{ ...question, key: "Bad Key" }]; }).message).toContain("Phase 3 (Review): Question 1 needs a key");
    expect(only((s) => { s.questions = [{ key: questionKey, required: false }]; }).message).toBe("Phase 3 (Review): Question 1 needs a plain-text prompt.");
  });

  it("numeric governance fields: below the minimum, above the maximum, not a whole number", () => {
    const governance = (value: unknown) => (s: Record<string, unknown>) => { s.governance = { documentCount: value }; };
    expect(only(governance(-1)).message).toBe("Phase 3 (Review): The number of documents must be at least 0, or empty for the platform limit.");
    expect(only(governance(201)).message).toBe("Phase 3 (Review): The number of documents must be at most 200, or empty for the platform limit.");
    expect(only(governance(1.5)).message).toBe("Phase 3 (Review): The number of documents must be a whole number, or empty for the platform limit.");
    expect(only(governance("many")).message).toBe("Phase 3 (Review): The number of documents must be a whole number, or empty for the platform limit.");
    expect(only((s) => { s.governance = { recordingMaxSeconds: 0 }; }).message)
      .toBe("Phase 3 (Review): The longest recording must be at least 1, or empty for the platform limit.");
  });

  it("weight: below the minimum, above the maximum (N-27bo), not a whole number, wrong type", () => {
    const weightSentence = `Phase 3 (Review): Use a whole-number weight from ${STAGE_WEIGHT_MIN} to ${STAGE_WEIGHT_MAX}.`;
    for (const weight of [STAGE_WEIGHT_MIN - 1, STAGE_WEIGHT_MAX + 1, 1.5, "heavy"]) expect(only((s) => { s.weight = weight; }).message).toBe(weightSentence);
  });

  it("an unmapped field gets a plain generic sentence with the phase number; an unknown setting is not echoed", () => {
    expect(only((s) => { s.progression = "sideways"; }).message).toBe("Phase 3 (Review): Choose one of the listed options for its progression.");
    expect(only((s) => { s.actions = "all"; }).message).toBe("Phase 3 (Review): Check its customer actions.");
    const unknown = only((s) => { s.secretLookingSetting = "Synthetic value"; });
    expect(unknown.message).toBe("Phase 3 (Review): Remove settings the designer does not know.");
    expect(unknown.message).not.toContain("secretLookingSetting");
  });

  it("keeps the code STAGE_FIELD_INVALID and the path", () => {
    const issue = only((s) => { s.statusKeys = []; }, 0);
    expect(issue).toMatchObject({ code: "STAGE_FIELD_INVALID", path: "stages.0.statusKeys", severity: "error" });
    expect(issue.message.startsWith("Phase 1 (Review): ")).toBe(true);
  });

  it("a label inside a message is capped and never carries bidirectional controls, control characters or markup", () => {
    expect(phaseLabelForMessage({ customerLabel: "R".repeat(80) })).toBe(`${"R".repeat(STAGE_ISSUE_LABEL_MAX - 1)}…`);
    expect(Array.from(phaseLabelForMessage({ customerLabel: "\u{1F4E6}".repeat(80) })!).length).toBe(STAGE_ISSUE_LABEL_MAX);
    expect(phaseLabelForMessage({ customerLabel: "Review\u202Egnirts" })).toBeNull();
    expect(phaseLabelForMessage({ customerLabel: "Review\u2066x\u2069", staffLabel: "Team" })).toBe("Team");
    expect(phaseLabelForMessage({ customerLabel: "<b>Review</b>" })).toBeNull();
    expect(phaseLabelForMessage({ customerLabel: "Line\u0007bell" })).toBeNull();
    expect(phaseLabelForMessage({ customerLabel: 42 })).toBeNull();
    const bidi = issuesFor((s) => { s.customerLabel = "Review\u202E"; s.staffLabel = "\u2067x"; s.statusKeys = []; })
      .find((issue) => issue.path === "stages.2.statusKeys")!;
    expect(bidi.message).toBe("Phase 3: Choose at least one status.");
  });

  it("STAGE_KEY_RETIRED_REUSE names the phase in the same shape and still names the key (LD-27-17); code and path unchanged", () => {
    const stages = base();
    stages[2]!.customerLabel = "Review";
    const retiredKey = String(stages[2]!.key);
    const definition = { ...toDraft(DEFAULT_WORKFLOW), stages } as unknown as Parameters<typeof validateDraft>[0];
    const lineage = { historicalKeys: new Set([retiredKey]), allowedLineageKeys: new Set<string>() };
    const issues = validateDraft(definition, { stageKeyLineage: lineage }).filter((issue) => issue.code === "STAGE_KEY_RETIRED_REUSE");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: "error", path: "stages.2.key" });
    expect(issues[0]!.message).toBe(
      `Phase 3 (Review): Phase key “${retiredKey}” was used in an earlier published version of this workflow and retired. Restore that version or choose a new key.`,
    );
    stages[2]!.customerLabel = "\u202Eevil";
    stages[2]!.staffLabel = "\u202Eevil";
    const [unlabelled] = validateStageKeyLineage(definition, lineage);
    expect(unlabelled!.message).toMatch(/^Phase 3: Phase key “/u);
    expect(unlabelled!.message).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/u);
  });

  it("no library wording reaches any issue message for a malformed phase", () => {
    const malformed: ((s: Record<string, unknown>) => void)[] = [
      (s) => { s.statusKeys = []; }, (s) => { s.statusKeys = [1, null]; }, (s) => { s.key = 7; }, (s) => { s.customerLabel = null; },
      (s) => { s.staffLabel = []; }, (s) => { s.questions = [{}]; }, (s) => { s.questions = [null]; },
      (s) => { s.governance = { documentMaxBytes: Number.NaN, audioCount: "x", totalAudioMaxSeconds: 1e12 }; },
      (s) => { s.weight = 0; }, (s) => { s.weight = "heavy"; }, (s) => { s.completesOn = 3; }, (s) => { s.adminTasks = ["nope"]; },
      (s) => { s.folders = 1; }, (s) => { s.fileSync = "x"; }, (s) => { s.acknowledgement = { policy: "maybe" }; },
      (s) => { s.content = { markdown: 5 }; }, (s) => { s.disabled = "yes"; }, (s) => { s.stageActions = "x"; },
      (s) => { for (const key of Object.keys(s)) delete s[key]; },
    ];
    // LD-27-17: with every key retired, the lineage issue joins the sweep on each phase that still has a key.
    for (const [patch, retireAllKeys] of malformed.flatMap((p) => [[p, false], [p, true]] as const)) {
      const issues = issuesFor(patch, 2, retireAllKeys);
      expect(issues.length).toBeGreaterThan(0);
      for (const issue of issues) {
        expect(issue.message, `${issue.code} ${issue.path}`).not.toMatch(RAW_WORDING);
        if (issue.path.startsWith("stages.2")) expect(issue.message).toMatch(/^Phase 3( \([^)]*\))?: /u);
        if (issue.code === "STAGE_KEY_RETIRED_REUSE") expect(issue.message).toMatch(/^Phase \d+( \([^)]*\))?: Phase key “/u);
      }
      if (retireAllKeys) expect(issues.some((issue) => issue.code === "STAGE_KEY_RETIRED_REUSE")).toBe(true);
    }
  });

  it("N-27bp: one synthetic issue per library code (and refinements with the default or an empty message) maps to a plain sentence", () => {
    const raw = [{}, {}, { customerLabel: "Review" }];
    const at = (code: string, path: PropertyKey[], extra: Record<string, unknown> = {}) =>
      ({ code, path: [2, ...path], message: `Invalid input: expected something, received ${code}`, input: undefined, ...extra }) as unknown as z.core.$ZodIssue;
    const issues = [
      at("invalid_type", ["statusKeys"], { expected: "array" }),
      at("too_small", ["statusKeys"], { minimum: 1, origin: "array" }),
      at("too_big", ["weight"], { maximum: STAGE_WEIGHT_MAX, origin: "number" }),
      at("invalid_format", ["key"], { format: "regex", pattern: "^[a-z]" }),
      at("not_multiple_of", ["governance", "documentCount"], { divisor: 1 }),
      at("unrecognized_keys", [], { keys: ["secretLookingSetting"] }),
      at("invalid_union", ["acknowledgement"], { errors: [] }),
      at("invalid_key", ["content"], { origin: "record", issues: [] }),
      at("invalid_element", ["folders"], { origin: "map", key: "x", issues: [] }),
      at("invalid_value", ["progression"], { values: ["next", "submit_lock"] }),
      at("custom", ["statusKeys"], { message: "Invalid input" }),
      at("custom", ["statusKeys"], { message: "invalid input." }),
      at("custom", ["statusKeys"], { message: "   " }),
    ];
    for (const issue of issues) {
      const message = stageIssueMessage(issue, raw);
      expect(message, issue.code).toMatch(/^Phase 3 \(Review\): \S/u);
      expect(message, issue.code).not.toMatch(RAW_WORDING);
      expect(message, issue.code).not.toContain("secretLookingSetting");
    }
    expect(stageIssueMessage(at("custom", ["statusKeys"], { message: "Invalid input" }), raw)).toBe("Phase 3 (Review): Choose the statuses that belong to it.");
    expect(stageIssueMessage(at("custom", ["acknowledgement"], { message: "Choose a policy for this acknowledgement." }), raw))
      .toBe("Phase 3 (Review): Choose a policy for this acknowledgement.");
  });

  it("N-27bq: a label is checked only as far as it is shown (bounded scan) and capped by grapheme, not code point", () => {
    // A bidirectional override far past anything shown does not hide an otherwise plain label.
    expect(phaseLabelForMessage({ customerLabel: `${"A".repeat(500)}\u202E` })).toBe(`${"A".repeat(STAGE_ISSUE_LABEL_MAX - 1)}…`);
    // Flags are two code points each: the cap counts graphemes, so no flag is split.
    const flags = "\u{1F1EB}\u{1F1F7}".repeat(STAGE_ISSUE_LABEL_MAX + 1);
    expect(phaseLabelForMessage({ customerLabel: flags })).toBe(`${"\u{1F1EB}\u{1F1F7}".repeat(STAGE_ISSUE_LABEL_MAX - 1)}…`);
    // Exactly at the cap: shown whole.
    expect(phaseLabelForMessage({ customerLabel: "\u{1F1EB}\u{1F1F7}".repeat(STAGE_ISSUE_LABEL_MAX) })).toBe("\u{1F1EB}\u{1F1F7}".repeat(STAGE_ISSUE_LABEL_MAX));
  });
});

describe("N-27bn: semantic phase messages use the same voice and the checked label", () => {
  const parsed = () => workflowStagesSchema.parse(base());

  it("STAGE_STATUS_DUPLICATE with a bidirectional-override label: Phase N without the label, label not in the body", () => {
    const stages = parsed();
    const evil = "Review\u202Eweiver";
    stages[2] = { ...stages[2]!, customerLabel: evil, staffLabel: evil, statusKeys: [stages[2]!.statusKeys[0]!, stages[2]!.statusKeys[0]!] };
    const statusKeys = new Set(stages.flatMap((stage) => stage.statusKeys));
    const duplicate = validateStages(stages, statusKeys).find((issue) => issue.code === "STAGE_STATUS_DUPLICATE")!;
    expect(duplicate).toMatchObject({ path: ["stages", 2, "statusKeys"], message: "Phase 3: It lists a status twice." });
    stages[2] = { ...stages[2]!, customerLabel: "Review", staffLabel: "Team review" };
    expect(validateStages(stages, statusKeys).find((issue) => issue.code === "STAGE_STATUS_DUPLICATE")!.message).toBe("Phase 3 (Review): It lists a status twice.");
  });

  it("a disabled-phase message names the phase once, in the same shape, with the checked label", () => {
    const stages = parsed();
    stages[0] = { ...stages[0]!, disabled: true, customerLabel: "Intake\u2066x\u2069", staffLabel: "Intake" };
    const initialState = stages[0]!.statusKeys[0]!;
    const issues = validateDisabledStages({ stages, transitions: [], initialState });
    const initial = issues.find((issue) => issue.code === "STAGE_INITIAL_DISABLED")!;
    expect(initial.path).toEqual(["stages", 0, "disabled"]);
    expect(initial.message).toBe(`Phase 1 (Intake): The initial status "${initialState}" belongs to this disabled phase. Choose another initial status or re-enable this phase.`);
    for (const issue of issues) expect(issue.message).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/u);
  });
});

describe("L-27az: the remaining phase producers use the same voice", () => {
  const parsed = () => workflowStagesSchema.parse(base());
  const localTarget = `wh_${"local"}`;

  it("N-27bz: stageTargets warnings and refusals on a phase path name the phase; codes and paths unchanged", async () => {
    const stages = parsed();
    stages[2] = { ...stages[2]!, customerLabel: "Review", disabled: true, stageActions: { ...stages[2]!.stageActions, webhookTargetKey: localTarget } } as WorkflowStage;
    const warnings = await checkStageTargets({} as unknown as Services, stages, {} as Tx);
    expect(warnings).toEqual([
      { severity: "warning", code: "STAGE_WEBHOOK_TARGET_DISABLED_WARNING", path: "stages.2.stageActions.webhookTargetKey", message: "Phase 3 (Review): Webhook targets cannot be checked right now. Fix before enabling this phase." },
    ]);
    stages[2] = { ...stages[2]!, disabled: false };
    const refusing = { integrations: { workflowWebhooks: { validateTargetKey: async () => ({ valid: false, reasonCode: "STAGE_WEBHOOK_TARGET_INVALID", message: "Choose an existing webhook target." }) } } };
    await expect(checkStageTargets(refusing as unknown as Services, stages, {} as Tx)).rejects.toMatchObject({
      reasonCode: "STAGE_WEBHOOK_TARGET_INVALID",
      safeMessage: "Phase 3 (Review): Choose an existing webhook target.",
    });
    await expect(checkStageTargets({} as unknown as Services, stages, {} as Tx)).rejects.toMatchObject({
      reasonCode: "STAGE_WEBHOOK_TARGET_UNAVAILABLE",
      safeMessage: "Phase 3 (Review): Webhook targets cannot be checked right now.",
    });
  });

  it("N-27bz: transfer findings on a phase name it with the checked label (no bare 'Phase N points to')", () => {
    const stages = base();
    stages[2]!.customerLabel = "Review\u202E";
    stages[2]!.staffLabel = "Team review";
    stages[2]!.fileSync = { originals: "01JD0000000000000000000001", conversionStaging: null, intakeDelivery: null };
    stages[2]!.stageActions = { ...(stages[2]!.stageActions as Record<string, unknown>), webhookTargetKey: localTarget };
    stages[2]!.acknowledgement = { policyRef: "missing_ref" };
    const workflow = { key: "wf", name: "Synthetic", description: null, unpublished: false, layout: null, definition: { ...toDraft(DEFAULT_WORKFLOW), stages } } as unknown as PackageWorkflow;
    const byCode = new Map(workflowFindings(workflow, new Set(), null, false).map((finding) => [finding.code, finding]));
    expect(byCode.get("STAGE_FILE_SYNC_CLEARED")).toMatchObject({
      path: "definition.stages.2.fileSync",
      message: "Phase 3 (Team review): File sync targets belong to the source installation and are cleared. Choose local ones before publishing.",
    });
    expect(byCode.get("STAGE_WEBHOOK_CLEARED")!.message).toBe("Phase 3 (Team review): The webhook subscription belongs to the source installation and is cleared.");
    expect(byCode.get("STAGE_ACK_REFERENCE_UNKNOWN")).toMatchObject({
      path: "definition.stages.2.acknowledgement.policyRef",
      message: "Phase 3 (Team review): It points to a policy that is not listed in the file.",
    });
  });

  it("N-27ca: WORKFLOW_FOLDER_INVALID names the phase by position and checked label, never the raw staff label", () => {
    const stages = base();
    stages[2]!.customerLabel = "Review";
    stages[2]!.staffLabel = "Team review";
    stages[2]!.folders = { documents: "a/b/c/d/e", audio: "A" };
    const definition = { ...toDraft(DEFAULT_WORKFLOW), storageFolder: "customers/{customer_ref}/orders/{order_ref}/{phase}", stages } as unknown as Parameters<typeof validateDraft>[0];
    const folder = validateDraft(definition).filter((issue) => issue.code === "WORKFLOW_FOLDER_INVALID");
    expect(folder).toHaveLength(1);
    expect(folder[0]).toMatchObject({
      path: "storageFolder",
      message: "Default storage folder: with the Document folder of Phase 3 (Review) in place of {phase}, the path has 9 parts; use at most 8. Shorten the default storage folder or that phase folder.",
    });
    expect(folder[0]!.message).not.toContain("Team review");
  });

  it("N-27cc: a candidate with nothing left after the cut, or with a lone surrogate, is skipped (never a bare ellipsis)", () => {
    const oneHugeGrapheme = `e${"\u0301".repeat(400)}`;
    expect(phaseLabelForMessage({ customerLabel: oneHugeGrapheme })).toBeNull();
    expect(phaseLabelForMessage({ customerLabel: oneHugeGrapheme, staffLabel: "Team" })).toBe("Team");
    expect(phaseLabelForMessage({ customerLabel: "Rev\uD800iew" })).toBeNull();
    expect(phaseLabelForMessage({ customerLabel: "Rev\uDC00iew", staffLabel: "Team" })).toBe("Team");
    expect(phaseLabelForMessage({ customerLabel: "\u{1F4E6} parcels" })).toBe("\u{1F4E6} parcels");
  });

  it("N-27cd: the sentence after the prefix is capitalised in one place; sources stay lowercase", () => {
    expect(phaseIssueText(2, { customerLabel: "Review" }, "use a key.")).toBe("Phase 3 (Review): Use a key.");
    expect(phaseIssueText(0, {}, "")).toBe("Phase 1: ");
    expect(only((s) => { s.key = "Not-Valid"; }).message).toMatch(/^Phase 3 \(Review\): Start its key/u);
    expect(stageIssueMessage({ code: "custom", path: [2, "acknowledgement"], message: "Choose a policy for this acknowledgement.", input: undefined } as unknown as z.core.$ZodIssue, [{}, {}, { customerLabel: "Review" }]))
      .toBe("Phase 3 (Review): Choose a policy for this acknowledgement.");
  });

  it("N-27cd (reviewer): only an ASCII a-z first letter is changed; everything else stays as written", () => {
    expect(phaseIssueText(0, {}, "zone.")).toBe("Phase 1: Zone.");
    for (const sentence of ["\u00dfe bleibt.", "\u01c6ungla bleibt.", "\u201cquoted\u201d first.", "", "3 statuses are missing.", "\u00e9tape suivante.", "Already capital."]) {
      expect(phaseIssueText(0, {}, sentence)).toBe(`Phase 1: ${sentence}`);
    }
  });

  it("N-27dm: a label holding U+200E, U+200F or U+061C is dropped, for either candidate; a plain right-to-left label is shown", () => {
    for (const mark of ["\u200e", "\u200f", "\u061c"]) {
      expect(phaseLabelForMessage({ customerLabel: `Rev${mark}iew` })).toBeNull();
      expect(phaseLabelForMessage({ customerLabel: `Rev${mark}iew`, staffLabel: "Team" })).toBe("Team");
      expect(phaseLabelForMessage({ staffLabel: `Te${mark}am` })).toBeNull();
      expect(phaseLabelForMessage({ customerLabel: 42, staffLabel: `Te${mark}am` })).toBeNull();
      expect(phaseName(0, { customerLabel: `Rev${mark}iew` })).toBe("Phase 1");
    }
    expect(phaseLabelForMessage({ customerLabel: "\u05d1\u05d3\u05d9\u05e7\u05d4" })).toBe("\u05d1\u05d3\u05d9\u05e7\u05d4");
    expect(phaseLabelForMessage({ customerLabel: "\u0645\u0631\u0627\u062c\u0639\u0629" })).toBe("\u0645\u0631\u0627\u062c\u0639\u0629");
    // ZWSP stays allowed.
    expect(phaseLabelForMessage({ customerLabel: "Rev\u200biew" })).toBe("Rev\u200biew");
  });
});

