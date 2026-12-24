/**
 * Increment 27 (S27-2, lead's ruling): schema issues on draft phases read as plain sentences naming the phase, and the
 * validation library's own wording never reaches an issue message. Code STAGE_FIELD_INVALID and the path are unchanged.
 */
import { describe, expect, it } from "vitest";
import { deriveStages, MAX_STAGE_STATUSES, MAX_STAGE_TEMPLATE_QUESTIONS } from "../../../shared/workflowStages.js";
import { STAGE_ISSUE_LABEL_MAX, phaseLabelForMessage } from "./stageIssueText.js";
import { toDraft, validateDraft, validateStageKeyLineage } from "./workflowDesign.js";
import { DEFAULT_WORKFLOW } from "./workflowTypes.js";

const RAW_WORDING = /too small|too big|expected|invalid input|received|>=|<=|\bNaN\b|\bundefined\b|zod/iu;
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
    expect(empty).toMatchObject({ path: "stages.2.statusKeys", message: "Phase 3 (Review): choose at least one status." });
    const many = only((s) => { s.statusKeys = Array.from({ length: MAX_STAGE_STATUSES + 1 }, (_, i) => `status_${i}`); });
    expect(many.message).toBe(`Phase 3 (Review): choose at most ${MAX_STAGE_STATUSES} statuses.`);
    expect(only((s) => { delete s.statusKeys; }).message).toBe("Phase 3 (Review): choose the statuses that belong to it.");
    expect(only((s) => { s.statusKeys = "draft"; }).message).toBe("Phase 3 (Review): choose the statuses that belong to it.");
  });

  it("key: too short, too long, wrong format, missing", () => {
    expect(only((s) => { s.key = "a"; }).message).toBe("Phase 3 (Review): use a key of 2 to 48 characters.");
    expect(only((s) => { s.key = `k${"x".repeat(60)}`; }).message).toBe("Phase 3 (Review): use a key of 2 to 48 characters.");
    expect(only((s) => { s.key = "Not-Valid"; }).message).toContain("Phase 3 (Review): start its key with a lowercase letter");
    expect(only((s) => { delete s.key; }).message).toBe("Phase 3 (Review): give it a key.");
  });

  it("customerLabel and staffLabel: empty, too long, missing (the phase is then named by its staff label or number)", () => {
    expect(only((s) => { s.customerLabel = "  "; s.staffLabel = "Team review"; })).toMatchObject({
      path: "stages.2.customerLabel", message: "Phase 3 (Team review): enter a customer label.",
    });
    expect(only((s) => { s.staffLabel = "y".repeat(61); }).message).toBe("Phase 3 (Review): use at most 60 characters for its staff label.");
    expect(only((s) => { delete s.customerLabel; delete s.staffLabel; }).message).toBe("Phase 3: enter a customer label.");
  });

  it("questions: too many, wrong type, a question without a valid key or prompt", () => {
    const questionKey = `q_${"one"}`;
    const question = { key: questionKey, prompt: "What is the delivery address?", required: false };
    const many = only((s) => { s.questions = Array.from({ length: MAX_STAGE_TEMPLATE_QUESTIONS + 1 }, (_, i) => ({ ...question, key: `q_${i}` })); });
    expect(many.message).toBe(`Phase 3 (Review): use at most ${MAX_STAGE_TEMPLATE_QUESTIONS} questions.`);
    expect(only((s) => { s.questions = "none"; }).message).toBe("Phase 3 (Review): list its questions.");
    expect(only((s) => { s.questions = [{ ...question, key: "Bad Key" }]; }).message).toContain("Phase 3 (Review): question 1 needs a key");
    expect(only((s) => { s.questions = [{ key: questionKey, required: false }]; }).message).toBe("Phase 3 (Review): question 1 needs a plain-text prompt.");
  });

  it("numeric governance fields: below the minimum, above the maximum, not a whole number", () => {
    const governance = (value: unknown) => (s: Record<string, unknown>) => { s.governance = { documentCount: value }; };
    expect(only(governance(-1)).message).toBe("Phase 3 (Review): the number of documents must be at least 0, or empty for the platform limit.");
    expect(only(governance(201)).message).toBe("Phase 3 (Review): the number of documents must be at most 200, or empty for the platform limit.");
    expect(only(governance(1.5)).message).toBe("Phase 3 (Review): the number of documents must be a whole number, or empty for the platform limit.");
    expect(only(governance("many")).message).toBe("Phase 3 (Review): the number of documents must be a whole number, or empty for the platform limit.");
    expect(only((s) => { s.governance = { recordingMaxSeconds: 0 }; }).message)
      .toBe("Phase 3 (Review): the longest recording must be at least 1, or empty for the platform limit.");
  });

  it("an unmapped field gets a plain generic sentence with the phase number; an unknown setting is not echoed", () => {
    expect(only((s) => { s.progression = "sideways"; }).message).toBe("Phase 3 (Review): choose one of the listed options for its progression.");
    expect(only((s) => { s.actions = "all"; }).message).toBe("Phase 3 (Review): check its customer actions.");
    const unknown = only((s) => { s.secretLookingSetting = "Synthetic value"; });
    expect(unknown.message).toBe("Phase 3 (Review): remove settings the designer does not know.");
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
    expect(bidi.message).toBe("Phase 3: choose at least one status.");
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
        expect(issue.message, `${issue.code} ${issue.path}`).not.toMatch(/too small|too big|expected|invalid input|received/iu);
        if (issue.path.startsWith("stages.2")) expect(issue.message).toMatch(/^Phase 3( \(Review\))?: /u);
        if (issue.code === "STAGE_KEY_RETIRED_REUSE") expect(issue.message).toMatch(/^Phase \d+( \([^)]*\))?: Phase key “/u);
      }
      if (retireAllKeys) expect(issues.some((issue) => issue.code === "STAGE_KEY_RETIRED_REUSE")).toBe(true);
    }
  });
});
