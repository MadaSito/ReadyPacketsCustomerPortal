/**
 * Increment 10 (D1.4, D2.7) — workflow transfer file format: status colours and phase policy acknowledgements.
 * Pure (no database): format version choice, the field-level refusal of an unknown colour, and the mapping of a
 * phase policy through package references (mapped, unresolved → placeholder, foreign ids refused). Synthetic data.
 */
import { describe, expect, it } from "vitest";
import { DomainError } from "../../core/errors.js";
import { toDraft } from "./workflowDesign.js";
import { DEFAULT_WORKFLOW } from "./workflowTypes.js";
import {
  analysePackage, packageDigest, parsePackage, stagePolicyRef, toDraftDefinition, transferFormatVersionFor, unknownColorPath,
  workflowFindings, type GateResolution, type PackageDefinition, type PackageWorkflow,
} from "./workflowTransfer.js";

const LOCAL_POLICY = `01JD${"0".repeat(19)}T01`;
const FOREIGN_POLICY = `01JD${"0".repeat(19)}F09`;
const PLACEHOLDER = "0".repeat(26);

function definitionWith(extra: { color?: unknown; stages?: unknown[] } = {}): Record<string, unknown> {
  const draft = toDraft(DEFAULT_WORKFLOW) as unknown as Record<string, unknown> & { states: Record<string, unknown>[] };
  const states = draft.states.map((state, index) => (index === 0 && "color" in extra ? { ...state, color: extra.color } : state));
  return { ...draft, states, ...(extra.stages ? { stages: extra.stages } : {}) };
}

function packageText(definition: Record<string, unknown>, formatVersion = 4, policies: Record<string, unknown>[] = [
  { ref: "policy_1", slug: "terms", title: "Synthetic terms", audience: "customer" },
]): string {
  const workflows = [{ key: "ice_queen", name: "Ice Queen intake", description: null, unpublished: false, definition, layout: null }];
  const references = { policies };
  return JSON.stringify({
    format: "readypackets.workflows", formatVersion, exportedAt: "2026-11-28T12:00:00.000Z",
    source: { release: "synthetic", label: "Synthetic source" }, workflows, references,
    integrity: { algorithm: "sha256", digest: packageDigest(workflows, references) },
  });
}

const policyStage = (ack: Record<string, unknown>) => ({ key: "review", acknowledgement: ack });

describe("workflow transfer format 4: status colours", () => {
  it("writes version 4 only when a colour or a phase policy is present", () => {
    expect(transferFormatVersionFor([{}])).toBe(2);
    expect(transferFormatVersionFor([{ stages: [{ acknowledgement: { policy: "required" } }] }])).toBe(3);
    expect(transferFormatVersionFor([{ states: [{ color: "teal" }] }])).toBe(4);
    expect(transferFormatVersionFor([{ states: [{ color: null }, {}] }])).toBe(2);
    expect(transferFormatVersionFor([{ stages: [policyStage({ policy: "required", source: "policy", policyRef: "policy_1" })] }])).toBe(4);
  });

  it("keeps a named colour and Automatic, and still reads older files without colour", () => {
    const named = parsePackage(packageText(definitionWith({ color: "teal" })));
    expect(named.digestMatches).toBe(true);
    expect((named.pkg.workflows[0]!.definition.states[0] as { color?: unknown }).color).toBe("teal");
    const automatic = parsePackage(packageText(definitionWith({ color: null })));
    expect((automatic.pkg.workflows[0]!.definition.states[0] as { color?: unknown }).color).toBeNull();
    for (const version of [1, 2, 3]) {
      const older = parsePackage(packageText(definitionWith(), version));
      expect(older.pkg.workflows[0]!.definition.states.every((state) => !("color" in state))).toBe(true);
    }
  });

  it("refuses an unknown colour with a field-level message and never stores it", () => {
    for (const bad of ["#ff0000", "Teal", "red; background:url(x)", "", 7, { name: "teal" }]) {
      let caught: unknown;
      try { parsePackage(packageText(definitionWith({ color: bad }))); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(DomainError);
      const error = caught as DomainError;
      expect(error.reasonCode).toBe("PACKAGE_COLOR_UNKNOWN");
      expect(error.details).toMatchObject({ issuePaths: ["workflows.0.definition.states.0.color"] });
      // The untrusted value is never echoed back.
      if (typeof bad === "string" && bad.length > 0) expect(error.safeMessage).not.toContain(bad);
    }
    expect(unknownColorPath([{ definition: { states: [{ color: "brown" }, { color: null }, {}] } }])).toBeNull();
    expect(unknownColorPath("not an array")).toBeNull();
  });
});

describe("workflow transfer format 4: phase policy acknowledgement", () => {
  const mappedStage = policyStage({ policy: "required", source: "both", message: "Synthetic note", policyRef: "policy_1", signatureMode: "typed_name" });
  const workflowOf = (stages: unknown[]): PackageWorkflow => parsePackage(packageText(definitionWith({ stages }))).pkg.workflows[0]!;
  const stageAckOf = (definition: PackageDefinition, resolution: GateResolution | null) =>
    (toDraftDefinition(definition, resolution).stages?.[0] as { acknowledgement: Record<string, unknown> }).acknowledgement;

  it("maps the reference to the local policy, like acceptance gates", () => {
    const workflow = workflowOf([mappedStage]);
    expect(stagePolicyRef(workflow.definition.stages?.[0])).toBe("policy_1");
    const ack = stageAckOf(workflow.definition, new Map([["policy_1", { localPolicyPublicId: LOCAL_POLICY }]]));
    expect(ack).toEqual({ policy: "required", source: "both", message: "Synthetic note", policyPublicId: LOCAL_POLICY, signatureMode: "typed_name" });
    expect(ack).not.toHaveProperty("policyRef");
    const analysis = analysePackage(parsePackage(packageText(definitionWith({ stages: [mappedStage] }))));
    expect(analysis.usedBy.get("policy_1")).toEqual(["ice_queen"]);
  });

  it("keeps the requirement with the placeholder when unresolved or removed, and says so", () => {
    const workflow = workflowOf([mappedStage]);
    expect(stageAckOf(workflow.definition, null).policyPublicId).toBe(PLACEHOLDER);
    expect(stageAckOf(workflow.definition, new Map()).policyPublicId).toBe(PLACEHOLDER);
    const removed: GateResolution = new Map([["policy_1", { removeGates: true as const }]]);
    expect(stageAckOf(workflow.definition, removed)).toMatchObject({ policy: "required", source: "both", policyPublicId: PLACEHOLDER });
    const findings = workflowFindings(workflow, new Set(["policy_1"]), new Map(), true);
    expect(findings).toContainEqual(expect.objectContaining({ severity: "warning", code: "STAGE_ACK_POLICY_UNRESOLVED", path: "definition.stages.0.acknowledgement.policyRef" }));
  });

  it("never keeps a policy id from another installation and refuses references the file does not list", () => {
    const foreign = workflowOf([policyStage({ policy: "required", source: "policy", policyPublicId: FOREIGN_POLICY })]);
    expect(workflowFindings(foreign, new Set(["policy_1"]), new Map(), true))
      .toContainEqual(expect.objectContaining({ severity: "error", code: "STAGE_ACK_POLICY_ID_FOREIGN", path: "definition.stages.0.acknowledgement.policyPublicId" }));
    expect(stageAckOf(foreign.definition, null)).not.toHaveProperty("policyPublicId", FOREIGN_POLICY);
    const unknown = workflowOf([policyStage({ policy: "required", source: "policy", policyRef: "policy_9" })]);
    expect(workflowFindings(unknown, new Set(["policy_1"]), new Map(), true))
      .toContainEqual(expect.objectContaining({ severity: "error", code: "STAGE_ACK_REFERENCE_UNKNOWN" }));
  });

  it("leaves a note-only acknowledgement exactly as it was (older files)", () => {
    const noteOnly = policyStage({ policy: "required", message: "Synthetic lock note" });
    const workflow = parsePackage(packageText(definitionWith({ stages: [noteOnly] }), 3)).pkg.workflows[0]!;
    expect(stageAckOf(workflow.definition, null)).toEqual({ policy: "required", message: "Synthetic lock note" });
    expect(workflowFindings(workflow, new Set(), null, true).filter((finding) => finding.code.startsWith("STAGE_ACK_POLICY_ID") ||
      finding.code === "STAGE_ACK_REFERENCE_UNKNOWN")).toEqual([]);
  });
});
