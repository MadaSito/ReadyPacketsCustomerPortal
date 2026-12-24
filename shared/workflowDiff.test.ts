import { describe, expect, it } from "vitest";
import {
  diffWorkflowDefinitions,
  WORKFLOW_DIFF_MAX_BYTES,
  WORKFLOW_DIFF_MAX_FIELD_CHARS,
} from "./workflowDiff.js";
import { workflowStageSchema, type WorkflowStage } from "./workflowStages.js";

const BASE_STATES = [
  { key: "new", label: "New", customerLabel: "New", kind: "initial" },
  { key: "in_review", label: "In review", customerLabel: "In review", kind: "active" },
  { key: "legacy", label: "Legacy", customerLabel: "Legacy", kind: "active" },
  { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal" },
];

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

describe("diffWorkflowDefinitions (Increment 27 §5.2)", () => {
  it("reports added, removed, reordered, changed, and disabled phases grouped by StudioSettingGroup", () => {
    const left = {
      states: BASE_STATES,
      stages: [
        makeStage({
          key: "intake",
          customerLabel: "Intake",
          weight: 1,
          actions: {
            uploadDocuments: true,
            answerQuestions: false,
            recordAudio: false,
            uploadAudio: false,
            teamFileReview: false,
          },
          folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" },
        }),
        makeStage({ key: "review", customerLabel: "Review", statusKeys: ["in_review"] }),
        makeStage({ key: "legacy", customerLabel: "Legacy", statusKeys: ["legacy"] }),
      ],
    };

    const right = {
      states: BASE_STATES,
      stages: [
        makeStage({ key: "review", customerLabel: "Review", statusKeys: ["in_review"], disabled: true }),
        makeStage({
          key: "intake",
          customerLabel: "Customer Intake",
          weight: 3,
          actions: {
            uploadDocuments: false,
            answerQuestions: true,
            recordAudio: false,
            uploadAudio: true,
            teamFileReview: false,
          },
          questions: [{ key: "q1", prompt: "Share reference", required: true }],
          acknowledgement: { policy: "required", source: "message", message: "Please confirm before submitting." },
          stageActions: { emailTemplateKey: "order_intake" },
          governance: { documentCount: 5 },
          folders: { documents: "{phase_key}/Files", audio: "{phase_key}/Audio" },
          fileSync: { originals: "01ARZ3NDEKTSV4RRFFQ69G5FAV", conversionStaging: null, intakeDelivery: null },
        }),
        makeStage({ key: "delivery", customerLabel: "Delivery", statusKeys: ["completed"] }),
      ],
    };

    const diff = diffWorkflowDefinitions(left, right);
    expect(diff.truncated).toBe(false);
    expect(diff.summary).toEqual({
      added: 1,
      removed: 1,
      changed: 2,
      reordered: 0,
      disabledChanged: 1,
      unchanged: 0,
    });

    const byKey = new Map(diff.stages.map((s) => [s.stageKey, s]));
    expect(byKey.get("delivery")?.kind).toBe("added");
    expect(byKey.get("legacy")?.kind).toBe("removed");

    const reviewDiff = byKey.get("review")!;
    expect(reviewDiff.fromIndex).toBe(1);
    expect(reviewDiff.toIndex).toBe(0);
    expect(reviewDiff.disabledChanged).toBe(true);
    expect(reviewDiff.fromDisabled).toBe(false);
    expect(reviewDiff.toDisabled).toBe(true);

    const intakeDiff = byKey.get("intake")!;
    expect(intakeDiff.kind).toBe("changed");
    expect(intakeDiff.fromIndex).toBe(0);
    expect(intakeDiff.toIndex).toBe(1);
    const groups = new Set(intakeDiff.changes.map((c) => c.group));
    expect(groups).toEqual(new Set(["content", "questions", "gates", "actions", "progress", "uploads", "folders"]));
  });

  it("caps individual field strings at 500 characters", () => {
    const longMarkdown = "A".repeat(WORKFLOW_DIFF_MAX_FIELD_CHARS + 120);
    const left = {
      states: BASE_STATES,
      stages: [makeStage({ key: "intake", content: { markdown: "Short" } })],
    };
    const right = {
      states: BASE_STATES,
      stages: [makeStage({ key: "intake", content: { markdown: longMarkdown } })],
    };
    const diff = diffWorkflowDefinitions(left, right);
    const mdChange = diff.stages[0]?.changes.find((c) => c.field === "content.markdown");
    expect(mdChange).toBeDefined();
    expect(mdChange!.after!.length).toBe(WORKFLOW_DIFF_MAX_FIELD_CHARS);
    expect(mdChange!.after!.endsWith("…")).toBe(true);
  });

  it("excludes unknown or secret keys via explicit non-secret allowlist", () => {
    const left = {
      states: BASE_STATES,
      stages: [
        { ...makeStage({ key: "intake" }), apiSecret: "TOP_SECRET_1", webhookToken: "tok_old" } as WorkflowStage,
      ],
    };
    const right = {
      states: BASE_STATES,
      stages: [
        { ...makeStage({ key: "intake" }), apiSecret: "TOP_SECRET_2", webhookToken: "tok_new" } as WorkflowStage,
      ],
    };
    const diff = diffWorkflowDefinitions(left, right);
    expect(diff.stages[0]?.kind).toBe("unchanged");
    expect(diff.stages[0]?.changes).toEqual([]);
    expect(JSON.stringify(diff)).not.toContain("TOP_SECRET");
    expect(JSON.stringify(diff)).not.toContain("webhookToken");
  });

  it("enforces the 128 KiB total serialized cap and sets truncated: true", () => {
    const leftStages: WorkflowStage[] = [];
    const rightStages: WorkflowStage[] = [];
    for (let i = 0; i < 20; i++) {
      const key = `stage_${i}`;
      leftStages.push(
        makeStage({
          key,
          customerLabel: `Phase ${i}`,
          content: { markdown: `L${i}_` + "x".repeat(480) },
          acknowledgement: { policy: "required", source: "message", message: `AL${i}_` + "z".repeat(450) },
          questions: [
            { key: `q1_${i}`, prompt: `QL1_${i}_` + "a".repeat(200), required: true },
            { key: `q2_${i}`, prompt: `QL2_${i}_` + "b".repeat(200), required: false },
          ],
          stageActions: { emailTemplateKey: `tpl_left_${i}`, setStatusKey: `st_left_${i}` },
          folders: { documents: `left_${i}/Documents`, audio: `left_${i}/Audio` },
        }),
      );
      rightStages.push(
        makeStage({
          key,
          customerLabel: `Phase ${i} Updated`,
          content: { markdown: `R${i}_` + "m".repeat(480) },
          acknowledgement: { policy: "required", source: "message", message: `AR${i}_` + "o".repeat(450) },
          questions: [
            { key: `q1_${i}`, prompt: `QR1_${i}_` + "q".repeat(200), required: false },
            { key: `q2_${i}`, prompt: `QR2_${i}_` + "r".repeat(200), required: true },
          ],
          stageActions: { emailTemplateKey: `tpl_right_${i}`, setStatusKey: `st_right_${i}` },
          folders: { documents: `right_${i}/Documents`, audio: `right_${i}/Audio` },
        }),
      );
    }

    const diff = diffWorkflowDefinitions(
      { states: BASE_STATES, stages: leftStages },
      { states: BASE_STATES, stages: rightStages },
      4096,
    );
    expect(diff.truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(diff)).length).toBeLessThanOrEqual(4096);

    const defaultCapDiff = diffWorkflowDefinitions(
      { states: BASE_STATES, stages: leftStages },
      { states: BASE_STATES, stages: rightStages },
    );
    expect(new TextEncoder().encode(JSON.stringify(defaultCapDiff)).length).toBeLessThanOrEqual(WORKFLOW_DIFF_MAX_BYTES);
  });

  it("supports format-1 and format-2 definitions via deriveStages", () => {
    const format1 = {
      states: [
        { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial" },
        { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal" },
      ],
    };
    const format2 = {
      phases: [{ key: "phase_a", label: "Phase A" }],
      states: [
        { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", phase: "phase_a" },
        { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal" },
      ],
    };

    const diff = diffWorkflowDefinitions(format1, format2);
    expect(diff.summary.added).toBe(1);
    expect(diff.summary.removed).toBe(1);
    expect(diff.stages.map((s) => [s.stageKey, s.kind])).toEqual([
      ["phase_a", "added"],
      ["completed", "unchanged"],
      ["submitted", "removed"],
    ]);
  });

  it("L-27u: detects edits after character 500 (at char 3000) and flags beforeTruncated/afterTruncated", () => {
    const prefix = "a".repeat(3000);
    const left = {
      states: BASE_STATES,
      stages: [makeStage({ key: "intake", content: { markdown: `${prefix}OLD_ENDING` } })],
    };
    const right = {
      states: BASE_STATES,
      stages: [makeStage({ key: "intake", content: { markdown: `${prefix}NEW_ENDING` } })],
    };
    const diff = diffWorkflowDefinitions(left, right);
    expect(diff.stages[0]?.kind).toBe("changed");
    const mdChange = diff.stages[0]?.changes.find((c) => c.field === "content.markdown");
    expect(mdChange).toBeDefined();
    expect(mdChange?.beforeTruncated).toBe(true);
    expect(mdChange?.afterTruncated).toBe(true);
    expect(Array.from(mdChange!.before!).length).toBe(WORKFLOW_DIFF_MAX_FIELD_CHARS);
    expect(Array.from(mdChange!.after!).length).toBe(WORKFLOW_DIFF_MAX_FIELD_CHARS);
  });

  it("N-27t: sets truncated: true when a definition exceeds MAX_STAGES phases", () => {
    const tooMany = Array.from({ length: 22 }, (_, i) => makeStage({ key: `stage_${i}`, customerLabel: `Stage ${i}` }));
    const diff = diffWorkflowDefinitions(
      { states: BASE_STATES, stages: tooMany },
      { states: BASE_STATES, stages: tooMany },
    );
    expect(diff.stages).toHaveLength(20);
    expect(diff.truncated).toBe(true);
  });

  it("N-27al: sets changesTruncated: true when byte budget keeps only some field changes on a stage", () => {
    const left = makeStage({
      key: "intake",
      customerLabel: "Old Intake Label",
      staffLabel: "Old Staff Label",
      content: { markdown: "A".repeat(450) },
      decisionMessage: "Old decision message",
      stageActions: { emailTemplateKey: "tpl_old", setStatusKey: "st_old" },
      folders: { documents: "old/Documents", audio: "old/Audio" },
    });
    const right = makeStage({
      key: "intake",
      customerLabel: "New Intake Label",
      staffLabel: "New Staff Label",
      content: { markdown: "B".repeat(450) },
      decisionMessage: "New decision message",
      stageActions: { emailTemplateKey: "tpl_new", setStatusKey: "st_new" },
      folders: { documents: "new/Documents", audio: "new/Audio" },
    });
    const diff = diffWorkflowDefinitions(
      { states: BASE_STATES, stages: [left] },
      { states: BASE_STATES, stages: [right] },
      650,
    );
    expect(diff.truncated).toBe(true);
    expect(diff.stages).toHaveLength(1);
    expect(diff.stages[0]?.changesTruncated).toBe(true);
    expect(diff.stages[0]!.changes.length).toBeGreaterThan(0);
  });

  it("N-27az: stagesExplicit: true with stages: [] means zero phases and does not derive phases from states", () => {
    const published = {
      states: BASE_STATES,
      stages: [makeStage({ key: "intake", customerLabel: "Intake" })],
    };
    const draftAllUnparseable = {
      states: BASE_STATES,
      stages: [] as WorkflowStage[],
      stagesExplicit: true as const,
    };
    const diff = diffWorkflowDefinitions(published, draftAllUnparseable);
    expect(diff.stages).toHaveLength(1);
    expect(diff.stages[0]?.stageKey).toBe("intake");
    expect(diff.stages[0]?.kind).toBe("removed");
    expect(diff.summary).toEqual({
      added: 0,
      removed: 1,
      changed: 0,
      reordered: 0,
      disabledChanged: 0,
      unchanged: 0,
    });
  });
});
