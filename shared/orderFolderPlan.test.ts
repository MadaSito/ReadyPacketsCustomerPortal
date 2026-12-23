import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { DEFAULT_ORDER_FILE_FOLDER_TEMPLATE, resolveOrderFileFolderWithPhase } from "./orderFileFolder.js";
import {
  folderKindOf, folderPlanSourceOf, orderFolderBaseOf, routeAOrderAnchorOk, phaseFolderFor, phaseFolderTemplateOf,
  managedPhaseKeysOf, orderStorageLayout, workflowFolderSummaryOf, resolveOrderFolderPlan, resolveRouteAFileCopyPath, resolveRouteBFileCopyPath, routeASegmentCount,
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
const format3 = (extra: Partial<FolderPlanDefinition> = {}, stages: NonNullable<FolderPlanDefinition["stages"]> = [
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
      orderFilesSkippedInvalid: 0, managed: [], skippedInvalid: 0, templateBase: "not_applicable",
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
    // Increment 18 (R26): a customer ID that sanitising would change builds no path at all.
    const refused = resolveOrderFolderPlan(folderPlanSourceOf(hostile), { ...values, order_ref: "../../etc", customer_ref: "a/b" });
    expect(refused.orderFiles).toEqual([]);
    expect(refused.skippedInvalid).toBeGreaterThan(0);
    const plan = resolveOrderFolderPlan(folderPlanSourceOf(hostile), { ...values, order_ref: "../../etc", customer_ref: "A-B" });
    for (const path of plan.orderFiles) {
      expect(path.slice(0, 4)).toEqual(["customers", "A-B", "orders", "_.._etc"]);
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

describe("increment 13 D2: default (template) folders", () => {
  const routeAOnly: FolderPlanDefinition = { ...format2, states: [format2.states[0]!, state("loose", "Loose status")] };
  const mixed = format3({}, [
    stage("intake", ["new"], { fileSync: { originals: "conn-A", intakeDelivery: "conn-B" } }),
    stage("work", ["work"], { folders: { documents: "{phase_key}/Docs/{order_number}", audio: "Audio/{yyyy}/{mm}" }, fileSync: { originals: "conn-A" } }),
    stage("done", ["completed"]),
  ]);
  const routeBOnly = { ...mixed, storageFolder: "{yyyy}/{phase}" };
  // Captured from the increment 11 resolver (9bd24b0 behaviour) before this change: never edit these strings.
  const GOLDEN = {
    routeA: "{\"orderFiles\":[[\"RPCUS-A1B2CJJG5\",\"RP-ICE-0001\",\"Preparation\"],[\"RPCUS-A1B2CJJG5\",\"RP-ICE-0001\",\"Loose status\"],[\"RPCUS-A1B2CJJG5\",\"RP-ICE-0001\",\"Preparation\",\"ID\"]],\"orderFilesSkippedInvalid\":0,\"managed\":[],\"skippedInvalid\":0}",
    routeB: "{\"orderFiles\":[],\"orderFilesSkippedInvalid\":0,\"managed\":[{\"connectionPublicId\":\"conn-A\",\"paths\":[[\"intake\",\"Docs\"],[\"intake\",\"Audio\"],[\"work\",\"Docs\",\"RP-ICE-0001\"],[\"Audio\"]],\"skippedInvalid\":0},{\"connectionPublicId\":\"conn-B\",\"paths\":[[\"intake\",\"Docs\"],[\"intake\",\"Audio\"]],\"skippedInvalid\":0}],\"skippedInvalid\":0}",
    mixed: "{\"orderFiles\":[[\"customers\",\"RPCUS-A1B2CJJG5\",\"orders\",\"RP-ICE-0001\",\"intake\",\"Docs\"],[\"customers\",\"RPCUS-A1B2CJJG5\",\"orders\",\"RP-ICE-0001\",\"intake\",\"Audio\"],[\"customers\",\"RPCUS-A1B2CJJG5\",\"orders\",\"RP-ICE-0001\",\"work\",\"Docs\",\"RP-ICE-0001\"],[\"customers\",\"RPCUS-A1B2CJJG5\",\"orders\",\"RP-ICE-0001\",\"Audio\"],[\"customers\",\"RPCUS-A1B2CJJG5\",\"orders\",\"RP-ICE-0001\",\"done\",\"Docs\"],[\"customers\",\"RPCUS-A1B2CJJG5\",\"orders\",\"RP-ICE-0001\",\"done\",\"Audio\"]],\"orderFilesSkippedInvalid\":0,\"managed\":[{\"connectionPublicId\":\"conn-A\",\"paths\":[[\"intake\",\"Docs\"],[\"intake\",\"Audio\"],[\"work\",\"Docs\",\"RP-ICE-0001\"],[\"Audio\"]],\"skippedInvalid\":0},{\"connectionPublicId\":\"conn-B\",\"paths\":[[\"intake\",\"Docs\"],[\"intake\",\"Audio\"]],\"skippedInvalid\":0}],\"skippedInvalid\":0}",
  };
  // Storage hash (server/modules/storage/orderFolders.ts): sha256 over the sorted JSON of each path.
  const hash = (paths: string[][]) => createHash("sha256").update(JSON.stringify(paths.map((path) => JSON.stringify(path)).sort())).digest("hex");
  const legacy = (plan: ReturnType<typeof resolveOrderFolderPlan>) =>
    JSON.stringify({ orderFiles: plan.orderFiles, orderFilesSkippedInvalid: plan.orderFilesSkippedInvalid, managed: plan.managed, skippedInvalid: plan.skippedInvalid });

  it.each([["routeA", routeAOnly], ["routeB", routeBOnly], ["mixed", mixed]] as const)("golden %s: no template and an empty template are byte-identical to increment 11", (name, definition) => {
    const source = folderPlanSourceOf(definition);
    for (const template of [undefined, []]) {
      const plan = resolveOrderFolderPlan(source, values, template);
      expect(legacy(plan)).toBe(GOLDEN[name]);
      expect(plan.templateBase).toBe("not_applicable");
      const golden = JSON.parse(GOLDEN[name]) as { orderFiles: string[][]; managed: { paths: string[][] }[] };
      expect(hash(plan.orderFiles)).toBe(hash(golden.orderFiles));
      plan.managed.forEach((entry, i) => expect(hash(entry.paths)).toBe(hash(golden.managed[i]!.paths)));
    }
  });

  it("orderFolderBaseOf: before {phase} or a file token; {order_ref} is the only anchor", () => {
    expect(orderFolderBaseOf("customers/{customer_ref}/orders/{order_ref}/{phase}")).toEqual({ segments: ["customers", "{customer_ref}", "orders", "{order_ref}"], hasOrderRef: true, hasOrderToken: true });
    expect(orderFolderBaseOf("Orders/{order_ref}")).toEqual({ segments: ["Orders", "{order_ref}"], hasOrderRef: true, hasOrderToken: true });
    expect(orderFolderBaseOf("{phase}/{order_ref}")).toEqual({ segments: [], hasOrderRef: false, hasOrderToken: false });
    expect(orderFolderBaseOf("Projects/{order_name}/{phase}")).toEqual({ segments: ["Projects", "{order_name}"], hasOrderRef: false, hasOrderToken: true });
    expect(orderFolderBaseOf("Uploads/{yyyy}/{order_ref}")).toEqual({ segments: ["Uploads"], hasOrderRef: false, hasOrderToken: false });
    expect(orderFolderBaseOf("A/{order_ref}-{slot}/{phase}")).toEqual({ segments: ["A"], hasOrderRef: false, hasOrderToken: false });
  });

  const template = [["Stage One"], ["Stage One", "Notes"], ["Stage Two"]];

  it("route A: template folders under the order folder, after the workflow folders; route B: under the frozen root", () => {
    const plan = resolveOrderFolderPlan(folderPlanSourceOf(mixed), values, template);
    expect(plan.templateBase).toBe("ok");
    expect(plan.orderFiles.slice(-3)).toEqual([[...root, "Stage One"], [...root, "Stage One", "Notes"], [...root, "Stage Two"]]);
    expect(plan.orderFiles.slice(0, -3)).toEqual((JSON.parse(GOLDEN.mixed) as { orderFiles: string[][] }).orderFiles);
    expect(plan.managed.map((entry) => entry.paths.slice(-3))).toEqual([template, template]);
    expect(plan.skippedInvalid).toBe(0);
    // Route B only: the frozen root is the anchor even when route A has none.
    const b = resolveOrderFolderPlan(folderPlanSourceOf(routeBOnly), values, template);
    expect(b.templateBase).toBe("missing");
    expect(b.orderFilesSkippedInvalid).toBe(3);
    expect(b.managed[0]!.paths.slice(-3)).toEqual(template);
  });

  it("missing base: {phase} first, no {order_ref}, {order_name} only, or a reference that does not survive sanitising", () => {
    for (const storageFolder of ["{phase}/{order_ref}", "Projects/{order_name}/{phase}", "Shared/{phase}"]) {
      const plan = resolveOrderFolderPlan(folderPlanSourceOf({ ...format1, storageFolder }), values, template);
      expect(plan).toMatchObject({ templateBase: "missing", orderFilesSkippedInvalid: 3 });
      expect(plan.orderFiles.some((path) => path.includes("Stage One"))).toBe(false);
    }
    const source = folderPlanSourceOf(format1);
    for (const order_ref of ["RP/ICE", "RP-" + "1".repeat(60), " RP-1", "CON"]) {
      expect(routeAOrderAnchorOk(source, { order_ref })).toBe(false);
      expect(resolveOrderFolderPlan(source, { ...values, order_ref }, template).templateBase).toBe("missing");
    }
    expect(routeAOrderAnchorOk(source, values)).toBe(true);
  });

  it("re-validates template paths, drops Forms, de-duplicates caselessly against workflow folders", () => {
    const source = folderPlanSourceOf(format1);
    const plan = resolveOrderFolderPlan(source, values, [["intake"], ["forms"], ["FORMS", "x"], ["Notes", "Forms"], ["CON"], ["a/b"], [], ["1", "2", "3", "4", "5"], ["Notes"], ["NOTES"]]);
    expect(plan.orderFiles).toEqual([[...root, "Intake"], [...root, "In progress"], [...root, "Completed"], [...root, "Notes", "Forms"], [...root, "Notes"]]);
    expect(plan.orderFilesSkippedInvalid).toBe(6);
  });

  it("8-segment and 80-folder limits apply to template folders", () => {
    // Base has 4 segments, so a 4-level template path makes 8 (kept) and the default base + 5 would be 9.
    const deep = resolveOrderFolderPlan(folderPlanSourceOf(format1), values, [["a", "b", "c", "d"]]);
    expect(deep.orderFiles.at(-1)).toEqual([...root, "a", "b", "c", "d"]);
    const longer = resolveOrderFolderPlan(folderPlanSourceOf({ ...format1, storageFolder: "x/customers/{customer_ref}/orders/{order_ref}/{phase}" }), values, [["a", "b", "c", "d"], ["a", "b", "c"]]);
    expect(longer.orderFiles.some((path) => path.length > 8)).toBe(false);
    expect(longer.orderFilesSkippedInvalid).toBe(1);
    // Route B: 2 root segments + 6-level phase folders are fine, root + 4-level template too; the cap is 80 entries.
    const many = Array.from({ length: 79 }, (_, i) => [`Folder ${i}`]);
    const capped = resolveOrderFolderPlan(folderPlanSourceOf(mixed), values, many);
    expect(capped.orderFiles).toHaveLength(80);
    expect(capped.orderFilesSkippedInvalid).toBe(6 + 79 - 80);
    expect(capped.managed[0]!.paths).toHaveLength(80);
    expect(capped.managed[0]!.skippedInvalid).toBe(4 + 79 - 80);
  });
});

describe("file copy destination resolution from folder plan (increment 15, R1/R2)", () => {
  const orderValues = {
    customer_ref: "RPCUS-A1B2CJJG5",
    order_ref: "RP-A1B2-ZEUGRE-ICEQUEEN-001",
    order_name: "Ice Queen",
    slot: "unslotted",
    yyyy: "2026",
    mm: "12",
    customer_folder: "Zeus Greene-01J00000000000000000000001",
    order_number: "RP-A1B2-ZEUGRE-ICEQUEEN-001",
  };
  const orderRoot = ["customers", "RPCUS-A1B2CJJG5", "orders", "RP-A1B2-ZEUGRE-ICEQUEEN-001"];

  it("matches the pre-created folder for a derived seven-phase workflow with colon-separated phase labels", () => {
    const derivedSeven: FolderPlanDefinition = {
      phases: [
        { key: "p0", label: "Phase 0: New Order Payment Received" },
        { key: "p1", label: "Phase 1: Intake Questionnaire" },
        { key: "p2", label: "Phase 2: Document Review" },
        { key: "p3", label: "Phase 3: Drafting" },
        { key: "p4", label: "Phase 4: Quality Check" },
        { key: "p5", label: "Phase 5: Final Delivery" },
        { key: "p6", label: "Phase 6: Completed" },
      ],
      states: [
        state("payment_received", "Payment Received", "initial", { phase: "p0" }),
        state("questionnaire", "Questionnaire", "active", { phase: "p1" }),
        state("doc_review", "Document Review", "active", { phase: "p2" }),
        state("drafting", "Drafting", "active", { phase: "p3" }),
        state("qa", "Quality Check", "active", { phase: "p4" }),
        state("delivery", "Final Delivery", "active", { phase: "p5" }),
        state("completed", "Completed", "terminal", { phase: "p6" }),
      ],
    };
    const source = folderPlanSourceOf(derivedSeven);
    const plan = resolveOrderFolderPlan(source, orderValues);
    expect(plan.orderFiles).toHaveLength(7);
    expect(plan.orderFiles[0]).toEqual([...orderRoot, "Phase 0_ New Order Payment Received"]);
    // Unscoped upload resolved via recorded statusKey lands in the exact phase folder created by the plan.
    expect(resolveRouteAFileCopyPath(source, { stageKey: null, statusKey: "payment_received", kind: "documents" }, orderValues))
      .toEqual(plan.orderFiles[0]);
    expect(resolveRouteAFileCopyPath(source, { stageKey: null, statusKey: "payment_received", kind: "audio" }, orderValues))
      .toEqual(plan.orderFiles[0]);
    // Explicit stageKey wins over statusKey when both are present (R2).
    expect(resolveRouteAFileCopyPath(source, { stageKey: "p2", statusKey: "payment_received", kind: "documents" }, orderValues))
      .toEqual(plan.orderFiles[2]);
    // Neither stageKey nor statusKey resolves -> order folder root (no `unphased`, no new subfolder).
    expect(resolveRouteAFileCopyPath(source, { stageKey: null, statusKey: "retired_status", kind: "documents" }, orderValues))
      .toEqual(orderRoot);
    expect(resolveRouteAFileCopyPath(source, { stageKey: null, statusKey: null, kind: "documents" }, orderValues))
      .toEqual(orderRoot);
  });

  it("keeps format-3 document and audio subfolders consistent across Route A and Route B and fails closed on invalid folders", () => {
    const source = folderPlanSourceOf(format3());
    const plan = resolveOrderFolderPlan(source, orderValues);
    expect(resolveRouteAFileCopyPath(source, { stageKey: null, statusKey: "new", kind: "documents" }, orderValues))
      .toEqual([...orderRoot, "intake", "Docs"]);
    expect(resolveRouteAFileCopyPath(source, { stageKey: "intake", statusKey: "new", kind: "audio" }, orderValues))
      .toEqual([...orderRoot, "intake", "Audio"]);
    const frozen = { customer: orderValues.customer_folder, order: orderValues.order_number };
    expect(resolveRouteBFileCopyPath(frozen, { key: "intake", folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" } }, "documents", orderValues))
      .toEqual([frozen.customer, frozen.order, ...plan.managed[0]!.paths[0]!]);
    // Known phase with an invalid folder template fails closed (null) rather than falling back to root.
    const badSource = folderPlanSourceOf(format3({}, [stage("intake", ["new"], { folders: { documents: "{unknown_token}", audio: "Audio" } })]));
    expect(resolveRouteAFileCopyPath(badSource, { stageKey: "intake", statusKey: "new", kind: "documents" }, orderValues)).toBeNull();
    expect(resolveRouteAFileCopyPath(source, { stageKey: "intake", statusKey: "new", slotTemplate: "escape/../private", kind: "documents" }, orderValues)).toBeNull();
  });
});
describe("increment 18 (R17-R19): customer-ID layout, one tree, no folders for phases that get no files there", () => {
  // Synthetic: the full name must never become a folder segment.
  const NAME = ["Zeus", "Greene"];
  const ref = "RPCUS-ZEUGREE-A1B2CJJG";
  const order = "RP-CJJG-ZEUGRE-ICEQUE-001";
  const managedDef = (fileSync: object = { originals: "conn-A" }) => format3({}, [
    stage("intake", ["new"], { fileSync }),
    stage("work", ["work"]),
  ]);
  const anchor = ["customers", ref, "orders", order];
  const hasName = (path: readonly string[]) => path.some((segment) => NAME.some((part) => segment.includes(part)));

  it("orderStorageLayout: customer segment = customer ID, managed root = the workflow's order anchor", () => {
    const layout = orderStorageLayout(folderPlanSourceOf(managedDef()), { customerRef: ref, orderReference: order });
    expect(layout).toEqual({ layout: "customer_id", customer: ref, order, segments: anchor });
    // A storage folder without {order_ref} cannot anchor the order: fall back to [customer ID, order reference].
    const loose = orderStorageLayout({ template: "{customer_ref}/{phase}" }, { customerRef: ref, orderReference: order });
    expect(loose?.segments).toEqual(anchor);
    // R31: an anchor with any other token ({order_name}) falls back to the default customers/<ID>/orders/<ref>.
    const named = orderStorageLayout({ template: "clients/{customer_ref}/{order_name}-{order_ref}/{phase}" }, { customerRef: ref, orderReference: order });
    expect(named?.segments).toEqual(anchor);
    const literal = orderStorageLayout({ template: "Clients/{customer_ref}/Jobs/{order_ref}/{phase}" }, { customerRef: ref, orderReference: order });
    expect(literal?.segments).toEqual(["Clients", ref, "Jobs", order]);
    // An unusable customer ID yields no layout (no path is built).
    expect(orderStorageLayout({ template: DEFAULT_ORDER_FILE_FOLDER_TEMPLATE }, { customerRef: "", orderReference: order })).toBeNull();
    // R26: a value that sanitising would change (reserved device names collapse to "unspecified") builds no path.
    for (const reserved of ["CON", "PRN", "AUX", "NUL", "COM1", "LPT1", "con"])
      expect(orderStorageLayout({ template: DEFAULT_ORDER_FILE_FOLDER_TEMPLATE }, { customerRef: reserved, orderReference: order })).toBeNull();
    expect(orderStorageLayout({ template: DEFAULT_ORDER_FILE_FOLDER_TEMPLATE }, { customerRef: "A/B", orderReference: order })).toBeNull();
  });

  it("route B shares the route A tree, the default folders are created once, and no segment contains the name", () => {
    const source = folderPlanSourceOf(managedDef());
    const layout = orderStorageLayout(source, { customerRef: ref, orderReference: order })!;
    const values = { customer_ref: ref, order_ref: order, order_name: "Ice Queen", customer_folder: layout.customer, order_number: layout.order, managed_root: layout.segments };
    const plan = resolveOrderFolderPlan(source, values, [["Contracts"]], { managedPhaseKeys: managedPhaseKeysOf(source, () => true) });
    const routeB = plan.managed[0]!.paths.map((path) => [...layout.segments, ...path]);
    expect(routeB).toEqual([[...anchor, "intake", "Docs"], [...anchor, "intake", "Audio"], [...anchor, "Contracts"]]);
    // Route A no longer pre-creates the managed phase "intake" (its files go to route B); "work" stays on route A.
    expect(plan.orderFiles).toEqual([[...anchor, "work", "Docs"], [...anchor, "work", "Audio"], [...anchor, "Contracts"]]);
    for (const path of [...plan.orderFiles, ...routeB]) expect(hasName(path)).toBe(false);
    // The copy path equals a created folder.
    expect(resolveRouteBFileCopyPath(layout, { key: "intake", folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" } }, "documents", values))
      .toEqual(routeB[0]);
  });

  it("R19 applies to legacy roots too: no route A phase folder for a managed phase, legacy root unchanged", () => {
    const source = folderPlanSourceOf(managedDef());
    const legacy = { customer: "Zeus Greene-01J00000000000000000000001", order };
    const values = { customer_ref: ref, order_ref: order, order_name: "Ice Queen", customer_folder: legacy.customer, order_number: legacy.order };
    const plan = resolveOrderFolderPlan(source, values, undefined, { managedPhaseKeys: managedPhaseKeysOf(source, () => true) });
    expect(plan.orderFiles).toEqual([[...anchor, "work", "Docs"], [...anchor, "work", "Audio"]]);
    expect(plan.managed[0]!.paths).toEqual([["intake", "Docs"], ["intake", "Audio"]]);
    expect(resolveRouteBFileCopyPath(legacy, { key: "intake", folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" } }, "documents", values))
      .toEqual([legacy.customer, order, "intake", "Docs"]);
    // A phase whose only destination is not a phase-files target still gets route A folders (files go there).
    const notTarget = resolveOrderFolderPlan(source, values, undefined, { managedPhaseKeys: managedPhaseKeysOf(source, () => false) });
    expect(notTarget.orderFiles).toHaveLength(4);
  });

  it("a folder-only library keeps the full skeleton; the file-receiving connection gets one tree (R19 ruling)", () => {
    const source = folderPlanSourceOf(managedDef());
    const layout = orderStorageLayout(source, { customerRef: ref, orderReference: order })!;
    const values = { customer_ref: ref, order_ref: order, order_name: "Ice Queen", customer_folder: layout.customer, order_number: layout.order, managed_root: layout.segments };
    // The storage resolver uses the filtered plan for route A (receives files) and the unfiltered plan for
    // folder-only ("Where folders are created") libraries, which receive no files.
    const receivesFiles = resolveOrderFolderPlan(source, values, [["Contracts"]], { managedPhaseKeys: managedPhaseKeysOf(source, () => true) });
    const folderOnly = resolveOrderFolderPlan(source, values, [["Contracts"]]);
    expect(folderOnly.orderFiles).toEqual([[...anchor, "intake", "Docs"], [...anchor, "intake", "Audio"],
      [...anchor, "work", "Docs"], [...anchor, "work", "Audio"], [...anchor, "Contracts"]]);
    const routeB = receivesFiles.managed[0]!.paths.map((path) => [...layout.segments, ...path]);
    const key = (path: string[]) => path.join("/");
    // Route A and route B together hold each folder once: no duplicate tree for the managed phase.
    expect(new Set([...receivesFiles.orderFiles, ...routeB].map(key)).size).toBe(receivesFiles.orderFiles.length + routeB.length - 1); // "Contracts" is shared
    expect(receivesFiles.orderFiles.some((path) => path.includes("intake"))).toBe(false);
    // Same customer-ID segment on every route; nothing new beyond that.
    for (const path of folderOnly.orderFiles) expect(path.slice(0, 4)).toEqual(anchor);
  });

  it("flags a base with {order_name} for the admin hint, matching the layout fallback (R31)", () => {
    const named = folderPlanSourceOf({ ...managedDef(), storageFolder: "Projects/{customer_ref}/{order_name}/{phase}" });
    expect(workflowFolderSummaryOf({ publicId: "01J00000000000000000000009", name: "Named" }, named).orderNameAnchorFallback).toBe(true);
    expect(orderStorageLayout(named, { customerRef: ref, orderReference: order })?.segments).toEqual(anchor);
    const plain = folderPlanSourceOf({ ...managedDef(), storageFolder: "Clients/{customer_ref}/Jobs/{order_ref}/{phase}" });
    expect(workflowFolderSummaryOf({ publicId: "01J00000000000000000000009", name: "Plain" }, plain).orderNameAnchorFallback).toBe(false);
  });

  it("stays within the 80-folder cap with one shared tree", () => {
    const source = folderPlanSourceOf(managedDef());
    const layout = orderStorageLayout(source, { customerRef: ref, orderReference: order })!;
    const values = { customer_ref: ref, order_ref: order, order_name: "Ice Queen", customer_folder: layout.customer, order_number: layout.order, managed_root: layout.segments };
    const many = Array.from({ length: 79 }, (_, i) => [`Folder ${i}`]);
    const plan = resolveOrderFolderPlan(source, values, many, { managedPhaseKeys: managedPhaseKeysOf(source, () => true) });
    expect(plan.managed[0]!.paths).toHaveLength(80);
    expect(plan.orderFiles).toHaveLength(80);
  });
});

describe("increment 18 (R26): route A refuses a customer ID that is not a usable folder name", () => {
  it("builds no route A plan path or copy path for reserved device names; existing usable IDs are unchanged", () => {
    const source = folderPlanSourceOf(format3({}, [stage("intake", ["new"])]));
    const base = { order_ref: "RP-CJJG-ZEUGRE-ICEQUE-001", order_name: "Ice Queen", customer_folder: "x", order_number: "RP-CJJG-ZEUGRE-ICEQUE-001",
      slot: "unslotted", yyyy: "2026", mm: "12" };
    for (const reserved of ["CON", "PRN", "AUX", "NUL", "COM1", "LPT1"]) {
      const values = { ...base, customer_ref: reserved };
      expect(resolveOrderFolderPlan(source, values).orderFiles).toEqual([]);
      expect(resolveRouteAFileCopyPath(source, { stageKey: "intake", statusKey: "new", kind: "documents" }, values)).toBeNull();
      expect(JSON.stringify(resolveOrderFolderPlan(source, values))).not.toContain("unspecified");
    }
    expect(resolveRouteAFileCopyPath(source, { stageKey: "intake", statusKey: "new", kind: "documents" }, { ...base, customer_ref: "CONTOSO" }))
      .toEqual(["customers", "CONTOSO", "orders", base.order_ref, "intake", "Docs"]);
  });
});

describe("increment 26 (S1): per-phase Document and Audio folder creation switches", () => {
  const ref = "RPCUS-ZEUGRE-12345678";
  const order = "RP-CJJG-ZEUGRE-ICEQUE-001";
  const anchor = ["customers", ref, "orders", order];
  const baseValues = {
    customer_ref: ref,
    order_ref: order,
    order_name: "Ice Queen",
    customer_folder: "Zeus Greene-12345678",
    order_number: order,
    managed_root: anchor,
    slot: "unslotted",
    yyyy: "2026",
    mm: "12",
  };

  it("keeps existing definition plan and hash byte-identical when switches are absent", () => {
    const legacyDef = format3({}, [stage("intake", ["new"]), stage("review", ["done"])]);
    const source = folderPlanSourceOf(legacyDef);
    expect(source.phases.every((p) => p.createFolders === undefined)).toBe(true);
    const plan = resolveOrderFolderPlan(source, baseValues);
    expect(plan.orderFiles).toEqual([
      [...anchor, "intake", "Docs"],
      [...anchor, "intake", "Audio"],
      [...anchor, "review", "Docs"],
      [...anchor, "review", "Audio"],
    ]);
    // Explicit true behaves identically to absent.
    const explicitTrueDef = format3({}, [
      { ...stage("intake", ["new"]), folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: true, createAudio: true } },
      { ...stage("review", ["done"]), folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: true, createAudio: true } },
    ]);
    const explicitPlan = resolveOrderFolderPlan(folderPlanSourceOf(explicitTrueDef), baseValues);
    expect(explicitPlan.orderFiles).toEqual(plan.orderFiles);
  });

  it("omits switched-off phase folders on Route A and Route B while preserving lazy copy paths", () => {
    const def = format3({}, [
      {
        ...stage("intake", ["new"]),
        folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: true, createAudio: false },
        fileSync: { originals: "conn-B" },
      },
      {
        ...stage("work", ["done"]),
        folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: false, createAudio: true },
      },
    ]);
    const source = folderPlanSourceOf(def);
    const plan = resolveOrderFolderPlan(source, baseValues, undefined, { managedPhaseKeys: new Set(["intake"]) });
    // Route A: work/Docs omitted, work/Audio present; intake is managed (Route B).
    expect(plan.orderFiles).toEqual([[...anchor, "work", "Audio"]]);
    // Route B: intake/Docs present, intake/Audio omitted.
    expect(plan.managed).toEqual([{ connectionPublicId: "conn-B", paths: [["intake", "Docs"]], skippedInvalid: 0 }]);
    // Lazy copy path for switched-off folders still resolves cleanly so upload creates on demand.
    expect(resolveRouteAFileCopyPath(source, { stageKey: "work", statusKey: "done", kind: "documents" }, baseValues)).toEqual([
      ...anchor,
      "work",
      "Docs",
    ]);
  });

  it("still creates the order anchor folder on all routes when every phase folder is switched off", () => {
    const allOffRouteA = format3({}, [
      { ...stage("intake", ["new"]), folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: false, createAudio: false } },
    ]);
    const routeAPlan = resolveOrderFolderPlan(folderPlanSourceOf(allOffRouteA), baseValues);
    // Route A (`order_files`) and folder-only (`order_folders`) receive the order anchor itself.
    expect(routeAPlan.orderFiles).toEqual([anchor]);

    // Admin Default folders still apply below the anchor when configured.
    const withDefaultFolders = resolveOrderFolderPlan(folderPlanSourceOf(allOffRouteA), baseValues, [["Notes"]]);
    expect(withDefaultFolders.orderFiles).toEqual([[...anchor, "Notes"]]);

    // Route B (`phase_files`) with every phase folder off emits relative anchor `[]` (resolved to `anchor`).
    const allOffRouteB = format3({}, [
      {
        ...stage("intake", ["new"]),
        folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: false, createAudio: false },
        fileSync: { originals: "conn-B" },
      },
    ]);
    const routeBSource = folderPlanSourceOf(allOffRouteB);
    const routeBPlan = resolveOrderFolderPlan(routeBSource, baseValues, undefined, { managedPhaseKeys: new Set(["intake"]) });
    expect(routeBPlan.managed).toEqual([{ connectionPublicId: "conn-B", paths: [[]], skippedInvalid: 0 }]);
    expect(routeBPlan.managed[0]!.paths.map((p) => [...anchor, ...p])).toEqual([anchor]);
  });

  it("D3: workflowFolderSummaryOf honours createFolders identically to resolveOrderFolderPlan", () => {
    const def = format3({}, [
      { ...stage("both_on", ["new"]), folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" } },
      { ...stage("docs_off", ["new"]), folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: false } },
      { ...stage("audio_off", ["new"]), folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createAudio: false } },
      { ...stage("both_off", ["done"]), folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: false, createAudio: false } },
    ]);
    const source = folderPlanSourceOf(def);
    const summary = workflowFolderSummaryOf({ publicId: "wf-1", name: "Four Phases" }, source);
    expect(summary.phases).toEqual([
      { key: "both_on", label: "Stage both_on", documents: "both_on/Docs", audio: "both_on/Audio" },
      { key: "docs_off", label: "Stage docs_off", documents: "", audio: "docs_off/Audio" },
      { key: "audio_off", label: "Stage audio_off", documents: "audio_off/Docs", audio: "" },
      { key: "both_off", label: "Stage both_off", documents: "", audio: "" },
    ]);
    // Verify exact parity with resolveOrderFolderPlan: every non-empty summary folder appears in plan.orderFiles and no switched-off folder does.
    const plan = resolveOrderFolderPlan(source, baseValues);
    const expectedFromSummary = summary.phases.flatMap((phase) => [
      ...(phase.documents ? [[...anchor, ...phase.documents.split("/")]] : []),
      ...(phase.audio ? [[...anchor, ...phase.audio.split("/")]] : []),
    ]);
    expect(plan.orderFiles).toEqual(expectedFromSummary);
  });

  it("Increment 27 (H-27a.4 / R3): skips disabled phases so zero Route A or Route B folders are planned for them", () => {
    const def = format3({}, [
      { ...stage("intake", ["new"]), folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" }, fileSync: { originals: "conn-1" } },
      { ...stage("disabled_step", ["review"]), disabled: true, folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" }, fileSync: { originals: "conn-1" } },
      { ...stage("delivery", ["done"]), folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" } },
    ]);
    const source = folderPlanSourceOf(def);
    expect(source.phases.map((p) => p.key)).toEqual(["intake", "delivery"]);

    const plan = resolveOrderFolderPlan(source, baseValues, undefined, { managedPhaseKeys: new Set(["intake"]) });
    expect(plan.orderFiles.every((segments) => !segments.includes("disabled_step"))).toBe(true);
    expect(plan.managed).toEqual([
      { connectionPublicId: "conn-1", paths: [["intake", "Docs"], ["intake", "Audio"]], skippedInvalid: 0 },
    ]);
  });
});
