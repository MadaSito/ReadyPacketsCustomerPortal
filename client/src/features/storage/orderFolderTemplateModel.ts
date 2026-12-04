/**
 * Pure tree state, validation, server-error formatting, and polling helpers for
 * the Default order folders admin page (/admin/storage/order-folders).
 */
import {
  countOrderFolders,
  flattenOrderFolderTemplate,
  ORDER_FOLDER_NAME_MAX,
  ORDER_FOLDER_NAME_MAX_BYTES,
  ORDER_FOLDER_OUTLINE_MAX_LINE,
  ORDER_FOLDER_OUTLINE_MAX_LINES,
  ORDER_FOLDER_TEMPLATE_ISSUES,
  ORDER_FOLDER_TEMPLATE_MAX_DEPTH,
  ORDER_FOLDER_TEMPLATE_MAX_FOLDERS,
  orderFolderNameIssue,
  orderFolderNameKey,
  parseOrderFolderOutline,
  validateOrderFolderTemplate,
  type OrderFolderOutlineIssue,
  type OrderFolderOutlineIssueCode,
  type OrderFolderTemplateIssueCode,
  type OrderFolderTemplateNode,
} from "@shared/orderFolderTemplate";
import { errorMessage, safeError } from "@/lib/trpc";

export {
  countOrderFolders,
  flattenOrderFolderTemplate,
  ORDER_FOLDER_NAME_MAX,
  ORDER_FOLDER_NAME_MAX_BYTES,
  ORDER_FOLDER_OUTLINE_MAX_LINE,
  ORDER_FOLDER_OUTLINE_MAX_LINES,
  ORDER_FOLDER_TEMPLATE_MAX_DEPTH,
  ORDER_FOLDER_TEMPLATE_MAX_FOLDERS,
  orderFolderNameIssue,
  orderFolderNameKey,
  parseOrderFolderOutline,
  validateOrderFolderTemplate,
  type OrderFolderOutlineIssue,
  type OrderFolderOutlineIssueCode,
  type OrderFolderTemplateIssueCode,
  type OrderFolderTemplateNode,
};

export interface DraftFolderNode {
  id: string;
  name: string;
  children: DraftFolderNode[];
}

export type PostRemoveFocusTarget =
  | { kind: "node"; nodeId: string }
  | { kind: "addRoot" };

export const BULK_POLL_INTERVAL_MS = 4_000;
export const BULK_POLL_WINDOW_MS = 120_000;

const KNOWN_ISSUE_CODES = new Set<string>(ORDER_FOLDER_TEMPLATE_ISSUES);

/** Normalises administrator input to Unicode NFC immediately on type or paste. */
export function normalizeFolderInput(raw: string): string {
  return raw.normalize("NFC");
}

/** Formats a folder's path segments for accessible button labels and announcements. */
export function formatFolderPath(segments: readonly string[]): string {
  if (segments.length === 0) return "Untitled folder";
  return segments.map((segment) => (segment.trim() === "" ? "Untitled folder" : segment)).join("/");
}

export function toTemplateNodes(nodes: readonly DraftFolderNode[]): OrderFolderTemplateNode[] {
  return nodes.map((node) => ({
    name: normalizeFolderInput(node.name),
    children: toTemplateNodes(node.children),
  }));
}

export function fromTemplateNodes(
  nodes: readonly OrderFolderTemplateNode[],
  makeId: () => string,
): DraftFolderNode[] {
  return nodes.map((node) => ({
    id: makeId(),
    name: normalizeFolderInput(node.name),
    children: fromTemplateNodes(node.children, makeId),
  }));
}

/** Pure, render-safe conversion from server template nodes using deterministic path IDs. */
export function fromTemplateNodesDeterministic(
  nodes: readonly OrderFolderTemplateNode[],
  prefix = "srv",
): DraftFolderNode[] {
  return nodes.map((node, index) => {
    const id = `${prefix}-${index}`;
    return {
      id,
      name: normalizeFolderInput(node.name),
      children: fromTemplateNodesDeterministic(node.children, id),
    };
  });
}

/**
 * Reconciles merged `OrderFolderTemplateNode[]` (such as from `parseOrderFolderOutline`)
 * back onto existing `DraftFolderNode` IDs where caseless sibling keys match.
 */
export function syncDraftNodesFromTemplate(
  existing: readonly DraftFolderNode[],
  next: readonly OrderFolderTemplateNode[],
  makeId: () => string,
): DraftFolderNode[] {
  return next.map((target) => {
    const targetKey = orderFolderNameKey(target.name);
    const match = existing.find((candidate) => orderFolderNameKey(candidate.name) === targetKey);
    return {
      id: match ? match.id : makeId(),
      name: normalizeFolderInput(target.name),
      children: syncDraftNodesFromTemplate(match ? match.children : [], target.children, makeId),
    };
  });
}

export function countDraftFolders(nodes: readonly DraftFolderNode[]): number {
  return nodes.reduce((sum, node) => sum + 1 + countDraftFolders(node.children), 0);
}

/** Counts subfolders strictly inside `node` (excluding `node` itself). */
export function countDescendants(node: DraftFolderNode): number {
  return countDraftFolders(node.children);
}

export function findFolderWithPath(
  nodes: readonly DraftFolderNode[],
  targetId: string,
  prefix: readonly string[] = [],
): { node: DraftFolderNode; path: string[]; depth: number } | null {
  for (const node of nodes) {
    const path = [...prefix, node.name];
    if (node.id === targetId) {
      return { node, path, depth: path.length };
    }
    const found = findFolderWithPath(node.children, targetId, path);
    if (found) return found;
  }
  return null;
}

export function addTopLevelFolder(nodes: readonly DraftFolderNode[], newId: string): DraftFolderNode[] {
  return [...nodes, { id: newId, name: "", children: [] }];
}

export function addChildFolder(
  nodes: readonly DraftFolderNode[],
  parentId: string,
  newId: string,
): { nodes: DraftFolderNode[]; parentPath: string[] | null } {
  let parentPath: string[] | null = null;
  const walk = (list: readonly DraftFolderNode[], prefix: readonly string[]): DraftFolderNode[] =>
    list.map((node) => {
      const currentPath = [...prefix, node.name];
      if (node.id === parentId) {
        parentPath = currentPath;
        return {
          ...node,
          children: [...node.children, { id: newId, name: "", children: [] }],
        };
      }
      if (node.children.length === 0) return node;
      return { ...node, children: walk(node.children, currentPath) };
    });
  return { nodes: walk(nodes, []), parentPath };
}

export function updateFolderName(
  nodes: readonly DraftFolderNode[],
  targetId: string,
  rawName: string,
  options?: { normalize?: boolean },
): DraftFolderNode[] {
  const nextName = options?.normalize === false ? rawName : normalizeFolderInput(rawName);
  const walk = (list: readonly DraftFolderNode[]): DraftFolderNode[] =>
    list.map((node) => {
      if (node.id === targetId) {
        return { ...node, name: nextName };
      }
      if (node.children.length === 0) return node;
      return { ...node, children: walk(node.children) };
    });
  return walk(nodes);
}

export function moveFolder(
  nodes: readonly DraftFolderNode[],
  targetId: string,
  direction: "up" | "down",
): { nodes: DraftFolderNode[]; movedPath: string[] | null } {
  let movedPath: string[] | null = null;
  const walk = (list: readonly DraftFolderNode[], prefix: readonly string[]): DraftFolderNode[] => {
    const idx = list.findIndex((item) => item.id === targetId);
    if (idx !== -1) {
      const swapIdx = direction === "up" ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= list.length) return [...list];
      const copy = [...list];
      const current = copy[idx]!;
      copy[idx] = copy[swapIdx]!;
      copy[swapIdx] = current;
      movedPath = [...prefix, current.name];
      return copy;
    }
    return list.map((node) =>
      node.children.length === 0 ? node : { ...node, children: walk(node.children, [...prefix, node.name]) },
    );
  };
  return { nodes: walk(nodes, []), movedPath };
}

/**
 * Computes the focus destination required by the contract after removing `targetId`:
 * previous sibling -> else parent -> else top-level Add folder button.
 */
export function findPostRemoveFocusTarget(
  nodes: readonly DraftFolderNode[],
  targetId: string,
  parentId: string | null = null,
): PostRemoveFocusTarget {
  const idx = nodes.findIndex((node) => node.id === targetId);
  if (idx !== -1) {
    if (idx > 0) {
      return { kind: "node", nodeId: nodes[idx - 1]!.id };
    }
    if (parentId !== null) {
      return { kind: "node", nodeId: parentId };
    }
    return { kind: "addRoot" };
  }
  for (const node of nodes) {
    if (node.children.length > 0) {
      const foundInSubtree = findFolderWithPath(node.children, targetId);
      if (foundInSubtree) {
        return findPostRemoveFocusTarget(node.children, targetId, node.id);
      }
    }
  }
  return { kind: "addRoot" };
}

export function removeFolder(
  nodes: readonly DraftFolderNode[],
  targetId: string,
): {
  nodes: DraftFolderNode[];
  removedPath: string[] | null;
  removedDescendants: number;
  focusTarget: PostRemoveFocusTarget;
} {
  const focusTarget = findPostRemoveFocusTarget(nodes, targetId);
  let removedPath: string[] | null = null;
  let removedDescendants = 0;

  const walk = (list: readonly DraftFolderNode[], prefix: readonly string[]): DraftFolderNode[] => {
    const out: DraftFolderNode[] = [];
    for (const node of list) {
      const currentPath = [...prefix, node.name];
      if (node.id === targetId) {
        removedPath = currentPath;
        removedDescendants = countDescendants(node);
        continue;
      }
      out.push(
        node.children.length === 0 ? node : { ...node, children: walk(node.children, currentPath) },
      );
    }
    return out;
  };

  return {
    nodes: walk(nodes, []),
    removedPath,
    removedDescendants,
    focusTarget,
  };
}

export function describeFolderIssue(code: OrderFolderOutlineIssueCode): string {
  switch (code) {
    case "NAME_EMPTY":
      return "Enter a folder name.";
    case "NAME_TOO_LONG":
      return `Keep folder names within ${ORDER_FOLDER_NAME_MAX} characters (and ${ORDER_FOLDER_NAME_MAX_BYTES} UTF-8 bytes).`;
    case "NAME_INVALID_CHARACTER":
      return "Folder names cannot contain / \\ % # : \" < > ? * | { } or control characters, and cannot be . or .. Use Add subfolder for nested folders.";
    case "NAME_RESERVED":
      return "This name is reserved by Windows and SharePoint (for example CON, NUL, .lock, desktop.ini, _vti_, or names starting with ~$).";
    case "NAME_TRAILING":
      return "Remove leading or trailing spaces and do not end a folder name with a period.";
    case "DUPLICATE_SIBLING":
      return "Another folder at this level already uses this name (SharePoint compares names without case sensitivity).";
    case "TOO_DEEP":
      return `Folders can be nested at most ${ORDER_FOLDER_TEMPLATE_MAX_DEPTH} levels deep.`;
    case "TOO_MANY":
      return `A template can have at most ${ORDER_FOLDER_TEMPLATE_MAX_FOLDERS} folders in total.`;
    case "LINE_TOO_LONG":
      return `Keep each line within ${ORDER_FOLDER_OUTLINE_MAX_LINE} characters.`;
    case "TOO_MANY_LINES":
      return `Enter at most ${ORDER_FOLDER_OUTLINE_MAX_LINES} non-blank folder paths at once.`;
  }
}

export interface DraftValidationSummary {
  byNodeId: Map<string, string>;
  globalMessages: string[];
  hasErrors: boolean;
}

export function resolveDraftNodeAtIndexPath(
  nodes: readonly DraftFolderNode[],
  indexPath: readonly number[],
): { node: DraftFolderNode; segments: string[] } | null {
  let currentList: readonly DraftFolderNode[] = nodes;
  let currentNode: DraftFolderNode | undefined;
  const segments: string[] = [];
  for (const idx of indexPath) {
    currentNode = currentList[idx];
    if (!currentNode) return null;
    segments.push(currentNode.name);
    currentList = currentNode.children;
  }
  return currentNode ? { node: currentNode, segments } : null;
}

export function validateDraftFolderTree(nodes: readonly DraftFolderNode[]): DraftValidationSummary {
  const issues = validateOrderFolderTemplate({ folders: toTemplateNodes(nodes) });
  const byNodeId = new Map<string, string>();
  const globalSet = new Set<string>();

  for (const issue of issues) {
    const message = describeFolderIssue(issue.code);
    const resolved = resolveDraftNodeAtIndexPath(nodes, issue.path);
    if (resolved) {
      if (!byNodeId.has(resolved.node.id)) {
        byNodeId.set(resolved.node.id, message);
      }
    } else {
      globalSet.add(message);
    }
  }

  return {
    byNodeId,
    globalMessages: [...globalSet],
    hasErrors: issues.length > 0,
  };
}

export type ParsedServerSaveError =
  | { kind: "conflict"; title: string; message: string }
  | { kind: "destination_changed"; title: string; message: string; connectionPublicIds: string[] }
  | { kind: "destination"; title: string; message: string }
  | { kind: "invalid"; title: string; items: string[] }
  | { kind: "generic"; title: string; message: string };

/**
 * Maps server errors from `storage.orderFolderTemplate.save` into plain-language
 * messages with deduplicated issue entries so nothing is shown twice.
 */
export function parseServerSaveError(
  error: unknown,
  draftNodes: readonly DraftFolderNode[],
): ParsedServerSaveError {
  const safe = safeError(error);
  const reason = safe?.reasonCode;

  if (reason === "ORDER_FOLDER_TEMPLATE_CHANGED") {
    return {
      kind: "conflict",
      title: "Default folders changed elsewhere",
      message:
        "Someone else updated the default folders while you were editing. Reload the latest version and apply your changes again.",
    };
  }

  if (reason === "ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED") {
    const detailRecord = safe?.details as
      | { connectionPublicId?: unknown; connectionPublicIds?: unknown }
      | undefined;
    const ids: string[] = [];
    if (typeof detailRecord?.connectionPublicId === "string") {
      ids.push(detailRecord.connectionPublicId);
    }
    if (Array.isArray(detailRecord?.connectionPublicIds)) {
      for (const id of detailRecord.connectionPublicIds) {
        if (typeof id === "string" && !ids.includes(id)) ids.push(id);
      }
    }
    return {
      kind: "destination_changed",
      title: "Storage connection changed",
      message:
        "This connection changed while you were editing. Check it and tick it again to approve it.",
      connectionPublicIds: ids,
    };
  }

  if (reason === "ORDER_FOLDER_TEMPLATE_DESTINATION_INVALID") {
    return {
      kind: "destination",
      title: "Selected destination unavailable",
      message:
        "One of the selected Microsoft 365 destinations is disabled or no longer eligible for order folders. Refresh destinations and review your selection.",
    };
  }

  if (reason === "ORDER_FOLDER_TEMPLATE_INVALID") {
    const rawIssues = Array.isArray((safe?.details as { issues?: unknown } | undefined)?.issues)
      ? ((safe?.details as { issues: unknown[] }).issues.filter(
          (entry): entry is string => typeof entry === "string",
        ))
      : [];
    const items: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawIssues) {
      const colonIdx = raw.indexOf(":");
      const rawPath = colonIdx === -1 ? "" : raw.slice(0, colonIdx);
      const rawCode = colonIdx === -1 ? raw : raw.slice(colonIdx + 1);
      const code: OrderFolderTemplateIssueCode = KNOWN_ISSUE_CODES.has(rawCode)
        ? (rawCode as OrderFolderTemplateIssueCode)
        : "NAME_INVALID_CHARACTER";
      const indexPath = rawPath
        ? rawPath
            .split(".")
            .map((part) => Number.parseInt(part, 10))
            .filter((n) => Number.isInteger(n) && n >= 0)
        : [];
      const resolved = indexPath.length > 0 ? resolveDraftNodeAtIndexPath(draftNodes, indexPath) : null;
      const prefix = resolved ? `${formatFolderPath(resolved.segments)}: ` : "";
      const formatted = `${prefix}${describeFolderIssue(code)}`;
      if (!seen.has(formatted)) {
        seen.add(formatted);
        items.push(formatted);
      }
    }
    if (items.length === 0) {
      items.push(safe?.safeMessage ?? "One or more default folders are not valid.");
    }
    return {
      kind: "invalid",
      title: "Fix folder issues before saving",
      items,
    };
  }

  return {
    kind: "generic",
    title: "Could not save default folders",
    message: errorMessage(error, "Could not save default folders. Please try again."),
  };
}

function templateTreesEqual(
  left: readonly OrderFolderTemplateNode[],
  right: readonly OrderFolderTemplateNode[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.name !== b.name) return false;
    if (!templateTreesEqual(a.children, b.children)) return false;
  }
  return true;
}

export interface DraftExtraSelection {
  connectionPublicId: string;
  destinationVersion: number;
}

export function isDraftEqualToBaseline(
  draftNodes: readonly DraftFolderNode[],
  draftExtras: readonly DraftExtraSelection[],
  baselineNodes: readonly OrderFolderTemplateNode[],
  baselineExtras: readonly DraftExtraSelection[],
): boolean {
  if (!templateTreesEqual(toTemplateNodes(draftNodes), baselineNodes)) return false;
  if (draftExtras.length !== baselineExtras.length) return false;
  const sortExtras = (items: readonly DraftExtraSelection[]) =>
    [...items].sort((a, b) => a.connectionPublicId.localeCompare(b.connectionPublicId));
  const sortedDraft = sortExtras(draftExtras);
  const sortedBase = sortExtras(baselineExtras);
  return sortedDraft.every(
    (entry, idx) =>
      entry.connectionPublicId === sortedBase[idx]?.connectionPublicId &&
      entry.destinationVersion === sortedBase[idx]?.destinationVersion,
  );
}

export function nextBulkPollInterval(
  runState: "running" | "completed" | "failed" | "canceled" | null | undefined,
  isError: boolean,
  pollStartedAtMs: number,
  nowMs: number = Date.now(),
): number | false {
  if (isError) return false;
  if (runState !== "running") return false;
  if (nowMs - pollStartedAtMs >= BULK_POLL_WINDOW_MS) return false;
  return BULK_POLL_INTERVAL_MS;
}
