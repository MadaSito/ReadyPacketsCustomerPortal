import { describe, expect, it } from "vitest";
import { resolveOrderFileFolderWithPhase } from "./orderFileFolder.js";
import {
  folderKindOf, folderPlanSourceOf, phaseFolderFor, phaseFolderTemplateOf, resolveOrderFolderPlan, routeASegmentCount,
  type FolderPlanDefinition,
} from "./orderFolderPlan.js";

// Synthetic data only.
const values = { customer_ref: "RPCUS-A1B2CJJG5", order_ref: "RP-ICE-0001", order_name: "Ice Queen", customer_folder: "Zeus Greene", order_number: "RP-ICE-0001" };
const root = ["customers", "RPCUS-A1B2CJJG5", "orders", "RP-ICE-0001"];
const state = (key: string, label: string, kind = "active", extra: object = {}) => ({ key, label, customerLabel: `${label} (c)`, kind, ...extra });

const format1: FolderPlanDefinition = {
  states: [state("new", "Intake", "initial"), state("work", "In progress"), state("completed", "Completed", "terminal"), state("canceled", "Canceled", "terminal")],
};
const format2: FolderPlanDefinition = {
  storageFolder: "{customer_ref}/{order_ref}/{phase}",
  phases: [{ key: "prep", label: "Preparation" }],
  states: [
    state("new", "Intake", "initial", { phase: "prep", requirements: { uploads: [{ key: "ID", kind: "document", storageFolder: "{customer_ref}/{order_ref}/{phase}/{slot}/{yyyy}" }] } }),
    state("review", "Review", "active", { phase: "prep" }),
    state("loose", "Loose status"),
  ],
};
const stage = (key: string, statusKeys: string[], extra: object = {}) => ({ key, staffLabel: `Stage ${key}`, statusKeys, ...extra });
const format3 = (extra: Partial<FolderPlanDefinition> = {}, stages = [
  stage("intake", ["new"], { fileSync: { originals: "conn-A", conversionStaging: "conn-A", intakeDelivery: "conn-B" } }),
  stage("work", ["work"], { folders: { documents: "{phase_key}/Docs/{order_number}", audio: "Audio/{yyyy}/{mm}" }, fileSync: { originals: "conn-A" } }),
  stage("done", ["completed"]),
]): FolderPlanDefinition => ({ states: format1.states, stages, ...extra });

describe("folder plan source", () => {
  it("format 1 derives one literal phase per non-terminal status (keeps completed, drops canceled)", () => {
    const source = folderPlanSourceOf(format1);
    expect(source.format).toBe(1);
    expect(source.phases.map((p) => [p.key, p.label, p.literal])).toEqual([["new", "Intake", true], ["work", "In progress", true], ["completed", "Completed", true]]);
    expect(resolveOrderFolderPlan(source, values)).toEqual({
      orderFiles: [[...root, "Intake"], [...root, "In progress"], [...root, "Completed"]],
      orderFilesSkippedInvalid: 0, managed: [], skippedInvalid: 0,
    });
    expect(phaseFolderFor(source, { statusKey: "canceled", kind: "documents" }, values)).toBeNull();
    expect(phaseFolderFor(source, { statusKey: null, kind: "documents" }, values)).toBeNull();
  });

  it("format 2 uses legacy phase labels, loose statuses as their own phase, and slot templates truncated at date tokens", () => {
    const source = folderPlanSourceOf(format2);
    expect(source.format).toBe(2);
    expect(source.slots).toEqual([{ statusKey: "new", slotKey: "ID", kind: "documents", template: "{customer_ref}/{order_ref}/{phase}/{slot}/{yyyy}" }]);
    const plan = resolveOrderFolderPlan(source, values);
    expect(plan.orderFiles).toEqual([
      ["RPCUS-A1B2CJJG5", "RP-ICE-0001", "Preparation"],
      ["RPCUS-A1B2CJJG5", "RP-ICE-0001", "Loose status"],
      ["RPCUS-A1B2CJJG5", "RP-ICE-0001", "Preparation", "ID"],
    ]);
    expect(plan.managed).toEqual([]);
    expect(phaseFolderFor(source, { statusKey: "review", kind: "audio" }, values)).toEqual(["Preparation"]);
  });

  it("a template without {phase} yields that single folder; {slot} outside slot templates truncates", () => {
    expect(resolveOrderFolderPlan(folderPlanSourceOf({ ...format1, storageFolder: "Orders/{order_ref}" }), values).orderFiles).toEqual([["Orders", "RP-ICE-0001"]]);
    expect(resolveOrderFolderPlan(folderPlanSourceOf({ ...format1, storageFolder: "Orders/{order_ref}/{slot}/{phase}" }), values).orderFiles).toEqual([["Orders", "RP-ICE-0001"]]);
    expect(resolveOrderFolderPlan(folderPlanSourceOf({ ...format1, storageFolder: "{yyyy}/{phase}" }), values)).toMatchObject({ orderFiles: [], skippedInvalid: 0 });
  });

  it("format 3 default and custom folders on both routes, deduplicated per destination", () => {
    const source = folderPlanSourceOf(format3());
    expect(source.format).toBe(3);
    expect(source.phases[0]).toMatchObject({ literal: false, folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" }, fileSync: ["conn-A", "conn-B"] });
    const plan = resolveOrderFolderPlan(source, values);
    expect(plan.orderFiles).toEqual([
      [...root, "intake", "Docs"], [...root, "intake", "Audio"],
      [...root, "work", "Docs", "RP-ICE-0001"], [...root, "Audio"],
      [...root, "done", "Docs"], [...root, "done", "Audio"],
    ]);
    expect(plan.managed).toEqual([
      { connectionPublicId: "conn-A", paths: [["intake", "Docs"], ["intake", "Audio"], ["work", "Docs", "RP-ICE-0001"], ["Audio"]], skippedInvalid: 0 },
      { connectionPublicId: "conn-B", paths: [["intake", "Docs"], ["intake", "Audio"]], skippedInvalid: 0 },
    ]);
    expect(phaseFolderTemplateOf(source, "work", "documents")).toEqual(["{phase_key}", "Docs", "{order_number}"]);
    expect(phaseFolderTemplateOf(folderPlanSourceOf(format1), "work", "audio")).toEqual(["In progress"]);
  });

  it("phaseFolderFor prefers the file's stageKey, resolves file tokens when given, and expands into the route A template", () => {
    const source = folderPlanSourceOf(format3());
    expect(phaseFolderFor(source, { stageKey: "work", statusKey: "new", kind: "documents" }, values)).toEqual(["work", "Docs", "RP-ICE-0001"]);
    expect(phaseFolderFor(source, { stageKey: "nope", statusKey: "new", kind: "audio" }, values)).toEqual(["intake", "Audio"]);
    expect(phaseFolderFor(source, { statusKey: "work", kind: "audio" }, values)).toBeNull();
    const audio = phaseFolderFor(source, { statusKey: "work", kind: "audio" }, { ...values, yyyy: "2026", mm: "12" })!;
    expect(audio).toEqual(["Audio", "2026", "12"]);
    expect(resolveOrderFileFolderWithPhase("customers/{customer_ref}/{phase}/{slot}", { ...values, slot: "ID", yyyy: "2026", mm: "12" }, audio))
      .toEqual(["customers", "RPCUS-A1B2CJJG5", "Audio", "2026", "12", "ID"]);
    expect(resolveOrderFileFolderWithPhase("x/p-{phase}-q", { ...values, slot: "ID", yyyy: "2026", mm: "12" }, ["a", "b"])).toEqual(["x", "p-a", "b-q"]);
    expect(() => resolveOrderFileFolderWithPhase("a/b/c/d/e/{phase}", { ...values, slot: "s", yyyy: "y", mm: "m" }, ["1", "2", "3", "4"])).toThrow(RangeError);
    expect(folderKindOf("video/mp4")).toBe("audio");
    expect(folderKindOf("application/pdf")).toBe("documents");
  });

  it("drops over-limit paths and counts them per route", () => {
    const deep = format3({ storageFolder: "a/b/c/d/{phase}" }, [
      stage("deep", ["new"], { folders: { documents: "1/2/3/4/5", audio: "A" }, fileSync: { originals: "conn-A" } }),
    ]);
    expect(routeASegmentCount(folderPlanSourceOf(deep))).toEqual({ segments: 9, phaseKey: "deep" });
    const plan = resolveOrderFolderPlan(folderPlanSourceOf(deep), values);
    expect(plan.orderFiles).toEqual([["a", "b", "c", "d", "A"]]);
    expect(plan.orderFilesSkippedInvalid).toBe(1);
    expect(plan.managed).toEqual([{ connectionPublicId: "conn-A", paths: [["1", "2", "3", "4", "5"], ["A"]], skippedInvalid: 0 }]);
    // 2 root segments + 7 = 9 > 8 on route B.
    const deeper = folderPlanSourceOf(format3({}, [stage("x", ["new"], { folders: { documents: "1/2/3/4/5/6/7", audio: "A" }, fileSync: { originals: "conn-A" } })]));
    const result = resolveOrderFolderPlan(deeper, values);
    expect(result.managed[0]).toEqual({ connectionPublicId: "conn-A", paths: [["A"]], skippedInvalid: 1 });
    expect(result.skippedInvalid).toBe(result.orderFilesSkippedInvalid + 1);
  });

  it("caps at 80 folders per destination", () => {
    const states = Array.from({ length: 90 }, (_, i) => state(`s${i}`, `Status ${i}`, "active", { requirements: { uploads: [{ key: `U${i}`, kind: "audio", storageFolder: `Slots/{slot}` }] } }));
    const plan = resolveOrderFolderPlan(folderPlanSourceOf({ storageFolder: "Orders/{order_ref}", states }), values);
    expect(plan.orderFiles).toHaveLength(80);
    expect(plan.orderFilesSkippedInvalid).toBe(11);
  });

  it("hostile labels and values stay one safe segment and never throw", () => {
    const hostile: FolderPlanDefinition = {
      states: [state("a", "../{order_ref}/..\\x"), state("b", "CON"), state("c", "\u0000\u202e"), state("d", "x".repeat(300))],
    };
    const plan = resolveOrderFolderPlan(folderPlanSourceOf(hostile), { ...values, order_ref: "../../etc", customer_ref: "a/b" });
    for (const path of plan.orderFiles) {
      expect(path.slice(0, 4)).toEqual(["customers", "a_b", "orders", "_.._etc"]);
      expect(path).toHaveLength(5);
      expect(path[4]).not.toMatch(/[/\\{}]/u);
      expect(path[4]).not.toBe("..");
    }
    expect(plan.orderFiles.length + plan.skippedInvalid).toBe(4);
    const unknownToken = folderPlanSourceOf(format3({}, [stage("x", ["new"], { folders: { documents: "{nope}", audio: "A" }, fileSync: { originals: "c" } })]));
    expect(() => resolveOrderFolderPlan(unknownToken, values)).not.toThrow();
    expect(resolveOrderFolderPlan(unknownToken, values).managed[0]!.skippedInvalid).toBe(1);
  });
});
