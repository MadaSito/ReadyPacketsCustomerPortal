import { describe, expect, it } from "vitest";
import { deriveStages, MAX_STAGES, type DerivableDefinition } from "./workflowStages.js";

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
