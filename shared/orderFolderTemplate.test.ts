import { describe, expect, it } from "vitest";
import {
  ORDER_FOLDER_TEMPLATE_MAX_DEPTH, ORDER_FOLDER_TEMPLATE_MAX_FOLDERS, countOrderFolders, flattenOrderFolderTemplate,
  orderFolderNameIssue, orderFolderNameKey, orderFolderTemplateSchema, parseOrderFolderOutline, validateOrderFolderTemplate,
  type OrderFolderTemplateNode,
} from "./orderFolderTemplate.js";

// Synthetic names only.
const node = (name: string, ...children: OrderFolderTemplateNode[]): OrderFolderTemplateNode => ({ name, children });
const chain = (depth: number): OrderFolderTemplateNode => (depth === 1 ? node(`L${depth}`) : node(`L${depth}`, chain(depth - 1)));

describe("orderFolderNameIssue", () => {
  it.each([
    ["Stage One", null], ["Notes", null], ["Café", null], ["a".repeat(80), null],
    ["", "NAME_EMPTY"], ["   ", "NAME_EMPTY"],
    ["a".repeat(81), "NAME_TOO_LONG"], ["é".repeat(61), "NAME_TOO_LONG"],
    ["a/b", "NAME_INVALID_CHARACTER"], ["a\\b", "NAME_INVALID_CHARACTER"], ["50%", "NAME_INVALID_CHARACTER"], ["#1", "NAME_INVALID_CHARACTER"],
    ["a:b", "NAME_INVALID_CHARACTER"], ["\"q\"", "NAME_INVALID_CHARACTER"], ["<x>", "NAME_INVALID_CHARACTER"], ["why?", "NAME_INVALID_CHARACTER"],
    ["*", "NAME_INVALID_CHARACTER"], ["a|b", "NAME_INVALID_CHARACTER"], ["{order_ref}", "NAME_INVALID_CHARACTER"], ["tab\there", "NAME_INVALID_CHARACTER"],
    ["e\u0301", "NAME_INVALID_CHARACTER"], ["a\u202eb", "NAME_INVALID_CHARACTER"], ["a\u200bb", "NAME_INVALID_CHARACTER"],
    ["a\ud800b", "NAME_INVALID_CHARACTER"], ["a\ue000b", "NAME_INVALID_CHARACTER"], [".", "NAME_TRAILING"],
    ["con.txt", "NAME_RESERVED"], ["COM1.doc", "NAME_RESERVED"], ["Desktop.INI", "NAME_RESERVED"], ["x_VTI_y", "NAME_RESERVED"],
    [" lead", "NAME_TRAILING"], ["trail ", "NAME_TRAILING"], ["dot.", "NAME_TRAILING"], ["..", "NAME_TRAILING"],
    ["CON", "NAME_RESERVED"], ["nul.txt", "NAME_RESERVED"], ["Lpt1", "NAME_RESERVED"], ["desktop.ini", "NAME_RESERVED"],
    ["~$lock", "NAME_RESERVED"], ["x_vti_y", "NAME_RESERVED"], [".lock", "NAME_RESERVED"],
  ])("%j → %s", (name, expected) => {
    expect(orderFolderNameIssue(name)).toBe(expected);
  });
});

describe("validateOrderFolderTemplate", () => {
  it("accepts a valid tree and flattens parents before children in template order", () => {
    const template = { folders: [node("Stage One", node("Notes"), node("Audio", node("Raw"))), node("Stage Two")] };
    expect(validateOrderFolderTemplate(template)).toEqual([]);
    expect(flattenOrderFolderTemplate(template)).toEqual([["Stage One"], ["Stage One", "Notes"], ["Stage One", "Audio"], ["Stage One", "Audio", "Raw"], ["Stage Two"]]);
    expect(countOrderFolders(template)).toBe(5);
    expect(orderFolderTemplateSchema.safeParse(template).success).toBe(true);
  });

  it("caseless key is locale-independent and comparison only", () => {
    expect(orderFolderNameKey("Straße")).toBe(orderFolderNameKey("STRASSE"));
    expect(orderFolderNameKey("Istanbul")).toBe(orderFolderNameKey("ISTANBUL"));
    expect(validateOrderFolderTemplate({ folders: [node("Straße"), node("STRASSE")] })).toEqual([{ path: [1], code: "DUPLICATE_SIBLING" }]);
  });

  it("reports duplicate siblings ignoring case and NFC, but allows the same name at different levels", () => {
    const template = { folders: [node("Notes", node("notes")), node("NOTES"), node("Caf\u00e9"), node("CAF\u00c9")] };
    expect(validateOrderFolderTemplate(template)).toEqual([{ path: [1], code: "DUPLICATE_SIBLING" }, { path: [3], code: "DUPLICATE_SIBLING" }]);
  });

  it("allows 4 levels, refuses a 5th", () => {
    expect(validateOrderFolderTemplate({ folders: [chain(ORDER_FOLDER_TEMPLATE_MAX_DEPTH)] })).toEqual([]);
    expect(validateOrderFolderTemplate({ folders: [chain(5)] })).toEqual([{ path: [0, 0, 0, 0, 0], code: "TOO_DEEP" }]);
    const parsed = orderFolderTemplateSchema.safeParse({ folders: [chain(5)] });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues.map((issue) => (issue as { params?: { code?: string } }).params?.code)).toEqual(["TOO_DEEP"]);
    // Shape bound: 6 levels are refused by the schema itself (never recursive without a bound).
    expect(orderFolderTemplateSchema.safeParse({ folders: [chain(6)] }).success).toBe(false);
  });

  it("allows 60 folders, refuses 61 once", () => {
    const sixty = { folders: Array.from({ length: 6 }, (_, i) => node(`Stage ${i}`, ...Array.from({ length: 9 }, (_, j) => node(`Sub ${j}`)))) };
    expect(countOrderFolders(sixty)).toBe(ORDER_FOLDER_TEMPLATE_MAX_FOLDERS);
    expect(validateOrderFolderTemplate(sixty)).toEqual([]);
    const more = { folders: [...sixty.folders, node("Extra", node("Extra child"))] };
    expect(validateOrderFolderTemplate(more)).toEqual([{ path: [6], code: "TOO_MANY" }]);
  });

  it("names a bad node by its path; the schema is strict and carries the codes", () => {
    expect(validateOrderFolderTemplate({ folders: [node("Ok", node("bad/")), node("")] })).toEqual([{ path: [0, 0], code: "NAME_INVALID_CHARACTER" }, { path: [1], code: "NAME_EMPTY" }]);
    const parsed = orderFolderTemplateSchema.safeParse({ folders: [node("Ok", node("CON"))] });
    expect(parsed.error!.issues[0]).toMatchObject({ path: ["folders", 0, "children", 0], params: { code: "NAME_RESERVED" } });
    expect(orderFolderTemplateSchema.safeParse({ folders: [{ name: "x", children: [], extra: 1 }] }).success).toBe(false);
    expect(orderFolderTemplateSchema.safeParse({ folders: [{ name: 5, children: [] }] }).success).toBe(false);
  });
});

describe("parseOrderFolderOutline", () => {
  it("merges lines into a tree, trims segments, ignores blank lines, matches existing siblings case-insensitively", () => {
    const into = { folders: [node("Stage One", node("Notes"))] };
    const result = parseOrderFolderOutline("stage one/Audio\n\n  Stage Two / Notes  \r\n/Stage Two/Drafts/\nSTAGE ONE/notes", into);
    expect(result.issues).toEqual([]);
    expect(result.folders).toEqual([node("Stage One", node("Notes"), node("Audio")), node("Stage Two", node("Notes"), node("Drafts"))]);
    expect(into.folders[0]!.children).toHaveLength(1); // input untouched
    expect(validateOrderFolderTemplate({ folders: result.folders })).toEqual([]);
  });

  it("reports bad lines with their line number and does not merge them", () => {
    const text = ["Stage One/Notes", "Stage One//Notes", "Stage One/CON", "a/b/c/d/e", "x".repeat(401), "Stage One/{order_ref}", "Stage One/dot."].join("\n");
    const result = parseOrderFolderOutline(text);
    expect(result.issues).toEqual([
      { line: 2, code: "NAME_EMPTY" }, { line: 3, code: "NAME_RESERVED" }, { line: 4, code: "TOO_DEEP" },
      { line: 5, code: "LINE_TOO_LONG" }, { line: 6, code: "NAME_INVALID_CHARACTER" }, { line: 7, code: "NAME_TRAILING" },
    ]);
    expect(result.folders).toEqual([node("Stage One", node("Notes"))]);
  });

  it("enforces 60 folders and 200 lines", () => {
    const lines = Array.from({ length: 61 }, (_, i) => `Folder ${i}`).join("\n");
    expect(parseOrderFolderOutline(lines).issues).toEqual([{ line: 61, code: "TOO_MANY" }]);
    const many = Array.from({ length: 201 }, () => "Stage One").join("\n");
    expect(parseOrderFolderOutline(many).issues).toEqual([{ line: 201, code: "TOO_MANY_LINES" }]);
  });
});
