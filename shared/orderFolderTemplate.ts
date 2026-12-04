/**
 * Increment 13 (D1): the default order folder template — literal folder names in a small tree, created inside
 * every order's folder in Microsoft 365. Pure (no I/O); used by the server (save, plan) and the admin page.
 *
 * Names are literal: no tokens, `{` and `}` are refused so tokens can be added later without ambiguity.
 */
import { z } from "zod";
import { isReservedOrderFolderName, isResolvedOrderFileFolder } from "./orderFileFolder.js";

export const ORDER_FOLDER_TEMPLATE_MAX_DEPTH = 4;
export const ORDER_FOLDER_TEMPLATE_MAX_FOLDERS = 60;
export const ORDER_FOLDER_NAME_MAX = 80;
/** UTF-8 byte bound of one name. */
export const ORDER_FOLDER_NAME_MAX_BYTES = 120;
/** "Add several at once" bounds. */
export const ORDER_FOLDER_OUTLINE_MAX_LINES = 200;
export const ORDER_FOLDER_OUTLINE_MAX_LINE = 400;

export interface OrderFolderTemplateNode {
  name: string;
  children: OrderFolderTemplateNode[];
}
export interface OrderFolderTemplate {
  folders: OrderFolderTemplateNode[];
}

export const ORDER_FOLDER_NAME_ISSUES = ["NAME_EMPTY", "NAME_TOO_LONG", "NAME_INVALID_CHARACTER", "NAME_RESERVED", "NAME_TRAILING"] as const;
export type OrderFolderNameIssue = (typeof ORDER_FOLDER_NAME_ISSUES)[number];
export const ORDER_FOLDER_TEMPLATE_ISSUES = [...ORDER_FOLDER_NAME_ISSUES, "DUPLICATE_SIBLING", "TOO_DEEP", "TOO_MANY"] as const;
export type OrderFolderTemplateIssueCode = (typeof ORDER_FOLDER_TEMPLATE_ISSUES)[number];
/** `path` = child indexes from the top level, e.g. [2, 0] = first subfolder of the third folder. */
export interface OrderFolderTemplateIssue {
  path: number[];
  code: OrderFolderTemplateIssueCode;
}
/** Outline issues add two line-level codes. `line` is 1-based. */
export type OrderFolderOutlineIssueCode = OrderFolderTemplateIssueCode | "LINE_TOO_LONG" | "TOO_MANY_LINES";
export interface OrderFolderOutlineIssue {
  line: number;
  code: OrderFolderOutlineIssueCode;
}

const UNSAFE = /[/\\%#:"<>?*|{}\p{C}]/u;
const byteLength = (value: string) => new TextEncoder().encode(value).length;
/**
 * Caseless comparison key (locale-independent): sibling uniqueness, de-duplication and the 80-level budget.
 * Comparison only; the path sent to the provider is always the NFC name as typed.
 */
export const orderFolderNameKey = (name: string) => name.normalize("NFC").toUpperCase().toLowerCase();

/** The first rule a folder name breaks, or null. Same function on server and client. */
export function orderFolderNameIssue(name: string): OrderFolderNameIssue | null {
  if (typeof name !== "string" || name.trim() === "") return "NAME_EMPTY";
  if ([...name].length > ORDER_FOLDER_NAME_MAX || byteLength(name) > ORDER_FOLDER_NAME_MAX_BYTES) return "NAME_TOO_LONG";
  if (name !== name.normalize("NFC") || UNSAFE.test(name)) return "NAME_INVALID_CHARACTER";
  if (name !== name.trim() || name.endsWith(".")) return "NAME_TRAILING";
  if (isReservedOrderFolderName(name)) return "NAME_RESERVED";
  if (!isResolvedOrderFileFolder([name])) return "NAME_INVALID_CHARACTER";
  return null;
}

/** Tree rules: names, unique siblings (case-insensitive, NFC), at most 4 levels and 60 folders. */
export function validateOrderFolderTemplate(template: OrderFolderTemplate): OrderFolderTemplateIssue[] {
  const issues: OrderFolderTemplateIssue[] = [];
  let count = 0;
  let tooMany = false;
  const walk = (nodes: readonly OrderFolderTemplateNode[], prefix: number[]) => {
    const seen = new Set<string>();
    nodes.forEach((node, index) => {
      const path = [...prefix, index];
      if (path.length > ORDER_FOLDER_TEMPLATE_MAX_DEPTH) {
        issues.push({ path, code: "TOO_DEEP" });
        return;
      }
      count += 1;
      if (count > ORDER_FOLDER_TEMPLATE_MAX_FOLDERS && !tooMany) {
        tooMany = true;
        issues.push({ path, code: "TOO_MANY" });
      }
      const nameIssue = orderFolderNameIssue(node.name);
      if (nameIssue) issues.push({ path, code: nameIssue });
      else {
        const key = orderFolderNameKey(node.name);
        if (seen.has(key)) issues.push({ path, code: "DUPLICATE_SIBLING" });
        seen.add(key);
      }
      walk(node.children, path);
    });
  };
  walk(template.folders, []);
  return issues;
}

/** Every folder's path, parents before children, in template order. */
export function flattenOrderFolderTemplate(template: OrderFolderTemplate): string[][] {
  const out: string[][] = [];
  const walk = (nodes: readonly OrderFolderTemplateNode[], prefix: string[]) => {
    for (const node of nodes) {
      const path = [...prefix, node.name];
      out.push(path);
      walk(node.children, path);
    }
  };
  walk(template.folders, []);
  return out;
}

export function countOrderFolders(template: OrderFolderTemplate): number {
  const count = (nodes: readonly OrderFolderTemplateNode[]): number => nodes.reduce((sum, node) => sum + 1 + count(node.children), 0);
  return count(template.folders);
}

function clone(nodes: readonly OrderFolderTemplateNode[]): OrderFolderTemplateNode[] {
  return nodes.map((node) => ({ name: node.name, children: clone(node.children) }));
}

/**
 * "Add several at once": one path per line (`Stage One/Notes`), segments separated by "/", each segment trimmed,
 * blank lines ignored. Lines merge into a tree (siblings matched case-insensitively), optionally on top of
 * `into` (not modified). At most 200 non-blank lines of at most 400 characters. Bad lines are reported with
 * their 1-based line number and are not merged; callers add nothing until `issues` is empty.
 */
export function parseOrderFolderOutline(text: string, into: OrderFolderTemplate = { folders: [] }): { folders: OrderFolderTemplateNode[]; issues: OrderFolderOutlineIssue[] } {
  const folders = clone(into.folders);
  const issues: OrderFolderOutlineIssue[] = [];
  let total = countOrderFolders({ folders });
  let lines = 0;
  String(text).split(/\r\n|\r|\n/u).forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === "") return;
    lines += 1;
    if (lines > ORDER_FOLDER_OUTLINE_MAX_LINES) {
      if (lines === ORDER_FOLDER_OUTLINE_MAX_LINES + 1) issues.push({ line, code: "TOO_MANY_LINES" });
      return;
    }
    if (raw.length > ORDER_FOLDER_OUTLINE_MAX_LINE) return void issues.push({ line, code: "LINE_TOO_LONG" });
    const segments = raw.trim().replace(/^\/+|\/+$/gu, "").split("/").map((segment) => segment.trim().normalize("NFC"));
    const bad = segments.map(orderFolderNameIssue).find((issue) => issue !== null);
    if (bad) return void issues.push({ line, code: bad });
    if (segments.length > ORDER_FOLDER_TEMPLATE_MAX_DEPTH) return void issues.push({ line, code: "TOO_DEEP" });
    // Count what this line would add before touching the tree.
    let level = folders;
    let added = 0;
    for (const [depth, segment] of segments.entries()) {
      const found = level.find((node) => orderFolderNameKey(node.name) === orderFolderNameKey(segment));
      if (!found) {
        added = segments.length - depth;
        break;
      }
      level = found.children;
    }
    if (total + added > ORDER_FOLDER_TEMPLATE_MAX_FOLDERS) return void issues.push({ line, code: "TOO_MANY" });
    total += added;
    level = folders;
    for (const segment of segments) {
      let found = level.find((node) => orderFolderNameKey(node.name) === orderFolderNameKey(segment));
      if (!found) level.push((found = { name: segment, children: [] }));
      level = found.children;
    }
  });
  return { folders, issues };
}

/* Strict, depth-bounded schema (not recursive). Shape bounds are loose so the rules report precise codes:
 * one extra level is accepted by the shape and refused as TOO_DEEP by the refinement. */
const nameShape = z.string().max(ORDER_FOLDER_OUTLINE_MAX_LINE);
const leaf = z.strictObject({ name: nameShape, children: z.array(z.never()).max(0) });
let level: z.ZodType<OrderFolderTemplateNode> = leaf as unknown as z.ZodType<OrderFolderTemplateNode>;
for (let depth = 0; depth < ORDER_FOLDER_TEMPLATE_MAX_DEPTH; depth += 1)
  level = z.strictObject({ name: nameShape, children: z.array(level).max(ORDER_FOLDER_TEMPLATE_MAX_FOLDERS + 1) }) as unknown as z.ZodType<OrderFolderTemplateNode>;
const nodeSchema = level;

/** Parses and enforces every D1 rule; each issue carries `params.code` (the fixed code) and the node path. */
export const orderFolderTemplateSchema = z
  .strictObject({ folders: z.array(nodeSchema).max(ORDER_FOLDER_TEMPLATE_MAX_FOLDERS + 1) })
  .superRefine((template, ctx) => {
    for (const issue of validateOrderFolderTemplate(template))
      ctx.addIssue({ code: "custom", message: issue.code, params: { code: issue.code }, path: ["folders", ...issue.path.flatMap((index, i) => (i === 0 ? [index] : ["children", index]))] });
  });
