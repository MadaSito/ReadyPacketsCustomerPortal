/**
 * Default order folders administration page (/admin/storage/order-folders).
 *
 * Covers Increment 13 D5 + amendments A1/A2 + security and accessibility review fixes:
 *   1. Default folders — accessible nested-list tree editor (ordinary buttons with full folder
 *      paths, deterministic focus after Add, Move up/down, Remove, Outline apply, and Discard,
 *      dual polite live regions, 44 px targets, capped indentation at 320 px, dark theme and
 *      forced-colours support, IME-safe NFC normalisation, PostHog + Microsoft Clarity masking,
 *      "Add several at once" outline dialog, step-up Save, Discard, unsaved-changes leave guard,
 *      and permanent Microsoft 365 non-deletion notice).
 *   2. Where folders are created — Microsoft 365 connections included for every order
 *      (`order_files`), phase-selected connections (`phase_files`), selectable extra destinations
 *      pinned by `destinationVersion` with masked "Configured location" summaries,
 *      `needsReapproval` warnings, `ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED` live reload
 *      preserving unsaved folder edits (with fail-closed lock + "Try again" if refetch fails),
 *      no-destination warning, and order-folder hint.
 *   3. Create folders for existing orders — Open / All scope with eligible counts, confirmation
 *      dialog, step-up start, bounded polling of `bulkStatus`, step-up-free Cancel (`runPublicId`),
 *      disabled-while-unsaved explanation, and plain-language `TEMPLATE_CHANGED` / `BULK_STALLED` notices.
 *   4. Folders your workflows create — masked read-only summary per published workflow and phase,
 *      flagging workflows whose storage folder lacks `{order_ref}` before `{phase}`.
 */
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Link, useLocation } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Folder,
  FolderPlus,
  ListPlus,
  Pencil,
  Trash2,
} from "lucide-react";
import { errorMessage, safeError } from "@/lib/trpc";
import {
  Badge,
  Breadcrumbs,
  Button,
  Callout,
  Card,
  Checkbox,
  ConfirmDialog,
  DataTable,
  DateTime,
  EmptyState,
  ErrorState,
  Field,
  Input,
  PageHeader,
  RadioGroup,
  Skeleton,
  StepUpCancelledError,
  useStepUp,
  useToast,
  type Column,
} from "@/ui";
import { CustomerIdFolderSwitchCard } from "./CustomerIdFolderSwitchCard";
import { OrderFolderOutlineDialog } from "./OrderFolderOutlineDialog";
import {
  useOrderFolderTemplateMutations,
  useOrderFolderTemplateQueries,
  type BulkOrderFoldersScope,
  type BulkOrderFoldersStatusView,
  type OrderFolderDestinationSummary,
  type OrderFolderTemplateConnectionView,
  type OrderFolderTemplateGetView,
  type WorkflowPhaseFolderSummary,
} from "./orderFolderTemplateApi";
import {
  addChildFolder,
  addTopLevelFolder,
  BULK_POLL_WINDOW_MS,
  countDescendants,
  countDraftFolders,
  findFolderWithPath,
  formatFolderPath,
  fromTemplateNodesDeterministic,
  isDraftEqualToBaseline,
  moveFolder,
  nextBulkPollInterval,
  normalizeFolderInput,
  ORDER_FOLDER_NAME_MAX,
  ORDER_FOLDER_TEMPLATE_MAX_DEPTH,
  ORDER_FOLDER_TEMPLATE_MAX_FOLDERS,
  parseServerSaveError,
  removeFolder,
  syncDraftNodesFromTemplate,
  toTemplateNodes,
  updateFolderName,
  validateDraftFolderTree,
  type DraftExtraSelection,
  type DraftFolderNode,
  type OrderFolderTemplateNode,
  type ParsedServerSaveError,
  type PostRemoveFocusTarget,
} from "./orderFolderTemplateModel";

type PendingFocusAction =
  | { kind: "input"; nodeId: string; select?: boolean; scroll?: boolean }
  | { kind: "move"; nodeId: string; direction: "up" | "down" }
  | PostRemoveFocusTarget;

interface PendingRemoveConfirm {
  nodeId: string;
  nodeLabel: string;
  fullPath: string;
  descendants: number;
}

interface EditorDraftState {
  baseVersion: number;
  baseFolders: OrderFolderTemplateNode[];
  baseExtras: DraftExtraSelection[];
  folders: DraftFolderNode[];
  extras: DraftExtraSelection[];
}

const PHASE_COLUMNS: readonly Column<WorkflowPhaseFolderSummary>[] = [
  {
    key: "label",
    header: "Phase",
    cell: (row) => <span className="font-medium break-words text-ink">{row.label}</span>,
  },
  {
    key: "documents",
    header: "Documents folder",
    cell: (row) =>
      row.documents ? (
        <code className="text-xs break-all text-ink">{row.documents}</code>
      ) : (
        <span className="text-muted">Not configured</span>
      ),
  },
  {
    key: "audio",
    header: "Audio folder",
    cell: (row) =>
      row.audio ? (
        <code className="text-xs break-all text-ink">{row.audio}</code>
      ) : (
        <span className="text-muted">Not configured</span>
      ),
  },
];

function providerKindLabel(kind: "sharepoint" | "onedrive"): string {
  return kind === "sharepoint" ? "SharePoint" : "OneDrive";
}

function ConfiguredLocationBlock({
  summary,
}: {
  summary: OrderFolderDestinationSummary | null | undefined;
}) {
  const hasLines = Boolean(summary && summary.lines.length > 0);
  return (
    <div className="rounded-[var(--radius-control)] border border-line/80 bg-surface-sunken/50 px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <span className="text-xs font-semibold text-ink">Configured location</span>
        <span className="text-xs text-muted">As entered on Storage connections.</span>
      </div>
      {hasLines && summary ? (
        <dl
          className="ph-no-capture mt-1.5 grid grid-cols-1 gap-1 text-xs sm:grid-cols-[max-content_1fr] sm:gap-x-3"
          data-clarity-mask="true"
        >
          {summary.lines.map((line) => (
            <div key={line.label} className="contents">
              <dt className="font-medium text-muted">{line.label}</dt>
              <dd className="min-w-0 [overflow-wrap:anywhere] text-ink">{line.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="mt-1 text-xs text-muted">
          Location details are not available. Open{" "}
          <Link href="/admin/storage" className="font-medium text-action underline">
            Storage connections
          </Link>{" "}
          to check it.
        </p>
      )}
    </div>
  );
}

/**
 * Extracts currently active extra destinations from `get`, excluding any connection flagged
 * `needsReapproval` so an unrelated save never implicitly re-approves a retargeted location.
 */
function activeApprovedExtras(data: OrderFolderTemplateGetView): DraftExtraSelection[] {
  const byId = new Map(data.connections.map((conn) => [conn.publicId, conn]));
  const result: DraftExtraSelection[] = [];
  for (const id of data.extraConnectionPublicIds) {
    const conn = byId.get(id);
    if (!conn || conn.needsReapproval || !conn.selectable) continue;
    result.push({
      connectionPublicId: conn.publicId,
      destinationVersion: conn.destinationVersion,
    });
  }
  return result;
}

function buildCleanDraftFromServer(data: OrderFolderTemplateGetView): EditorDraftState {
  const extras = activeApprovedExtras(data);
  return {
    baseVersion: data.version,
    baseFolders: data.folders,
    baseExtras: extras,
    folders: fromTemplateNodesDeterministic(data.folders, `v${data.version}`),
    extras,
  };
}

export function OrderFolderTemplatePage() {
  const queries = useOrderFolderTemplateQueries();
  const mutations = useOrderFolderTemplateMutations();
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const toast = useToast();
  const [, navigate] = useLocation();

  const idCounterRef = useRef(0);
  const makeNodeId = () => {
    idCounterRef.current += 1;
    return `folder-node-${idCounterRef.current}`;
  };

  const templateQuery = useQuery(queries.templateGet.queryOptions());
  const workflowFoldersQuery = useQuery(queries.workflowFolders.queryOptions());

  const [pollState, setPollState] = useState<{ startedAt: number; expired: boolean }>(() => ({
    startedAt: Date.now(),
    expired: false,
  }));

  const bulkStatusQuery = useQuery({
    ...queries.bulkStatus.queryOptions(),
    refetchInterval: (query) =>
      nextBulkPollInterval(
        query.state.data?.run?.state,
        query.state.status === "error",
        pollState.startedAt,
      ),
  });

  const activeRun = bulkStatusQuery.data?.run ?? null;
  const activeRunState = activeRun?.state;

  // Schedule the bounded 2-minute live-polling expiry without synchronous setState in useEffect.
  useEffect(() => {
    if (activeRunState !== "running" || bulkStatusQuery.isError) return;
    const remaining = Math.max(0, BULK_POLL_WINDOW_MS - (Date.now() - pollState.startedAt));
    const timer = setTimeout(() => {
      setPollState((prev) => ({ ...prev, expired: true }));
    }, remaining + 50);
    return () => clearTimeout(timer);
  }, [activeRunState, bulkStatusQuery.isError, pollState.startedAt]);

  const isPollExpired =
    activeRunState === "running" && !bulkStatusQuery.isError && pollState.expired;

  const [editorDraft, setEditorDraft] = useState<EditorDraftState | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<PendingRemoveConfirm | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [pendingLeaveHref, setPendingLeaveHref] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [retryingDestinations, setRetryingDestinations] = useState(false);
  const [saveError, setSaveError] = useState<ParsedServerSaveError | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [showValidationSaveBanner, setShowValidationSaveBanner] = useState(false);
  const [changedWhileEditingIds, setChangedWhileEditingIds] = useState<string[]>([]);
  const [staleUnverifiedIds, setStaleUnverifiedIds] = useState<string[]>([]);
  const [destinationRefetchFailed, setDestinationRefetchFailed] = useState(false);
  const [announcementState, setAnnouncementState] = useState<{ seq: number; text: string }>({
    seq: 0,
    text: "",
  });

  function setAnnouncement(text: string) {
    setAnnouncementState((prev) => ({ seq: prev.seq + 1, text }));
  }

  // Bulk section controls.
  const [bulkScope, setBulkScope] = useState<BulkOrderFoldersScope>("open");
  const [confirmBulkOpen, setConfirmBulkOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkCancelBusy, setBulkCancelBusy] = useState(false);
  const [bulkActionError, setBulkActionError] = useState<string | null>(null);

  // Focus and IME management refs.
  const addRootButtonRef = useRef<HTMLButtonElement>(null);
  const addOutlineButtonRef = useRef<HTMLButtonElement>(null);
  const tryAgainButtonRef = useRef<HTMLButtonElement>(null);
  const nameInputRefs = useRef(new Map<string, HTMLInputElement>());
  const renameButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const moveUpButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const moveDownButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const composingNodeIdsRef = useRef(new Set<string>());
  const pendingFocusRef = useRef<PendingFocusAction | null>(null);
  const confirmRemoveReturnFocusRef = useRef<HTMLElement | null>(null);
  const outlineReturnFocusRef = useRef<HTMLElement | null>(null);
  const discardReturnFocusRef = useRef<HTMLElement | null>(null);
  const preFailureDestinationStateRef = useRef<{
    selections: DraftExtraSelection[];
    explicitStaleIds: string[];
    discardAllOnRetry: boolean;
  } | null>(null);

  // Derive the active editor state without setState-in-effect.
  const activeDraft: EditorDraftState | null = useMemo(() => {
    const serverData = templateQuery.data;
    if (!serverData) return editorDraft;
    if (!editorDraft) return buildCleanDraftFromServer(serverData);
    const dirty = !isDraftEqualToBaseline(
      editorDraft.folders,
      editorDraft.extras,
      editorDraft.baseFolders,
      editorDraft.baseExtras,
    );
    if (!dirty && editorDraft.baseVersion !== serverData.version) {
      return buildCleanDraftFromServer(serverData);
    }
    return editorDraft;
  }, [templateQuery.data, editorDraft]);

  const draftFolders = useMemo(() => activeDraft?.folders ?? [], [activeDraft]);
  const draftExtras = useMemo(() => activeDraft?.extras ?? [], [activeDraft]);

  const isDirty = useMemo(() => {
    if (!activeDraft) return false;
    return !isDraftEqualToBaseline(
      activeDraft.folders,
      activeDraft.extras,
      activeDraft.baseFolders,
      activeDraft.baseExtras,
    );
  }, [activeDraft]);

  function mutateDraft(updater: (current: EditorDraftState) => EditorDraftState) {
    const serverData = templateQuery.data;
    if (showValidationSaveBanner && activeDraft) {
      const previewNext = updater(activeDraft);
      if (!validateDraftFolderTree(previewNext.folders).hasErrors) {
        setShowValidationSaveBanner(false);
      }
    }
    setEditorDraft((prev) => {
      const seed =
        prev ?? (serverData ? buildCleanDraftFromServer(serverData) : null);
      if (!seed) return prev;
      return updater(seed);
    });
  }

  function firstAvailableTreeControl(): HTMLElement | null {
    if (addRootButtonRef.current && !addRootButtonRef.current.disabled) {
      return addRootButtonRef.current;
    }
    const firstId = draftFolders[0]?.id;
    if (firstId) {
      const btn = renameButtonRefs.current.get(firstId);
      if (btn && !btn.disabled) return btn;
    }
    return addRootButtonRef.current;
  }

  // Execute pending focus movements after DOM updates.
  useEffect(() => {
    const action = pendingFocusRef.current;
    if (!action) return;
    pendingFocusRef.current = null;

    if (action.kind === "input") {
      const input = nameInputRefs.current.get(action.nodeId);
      if (input) {
        if (action.scroll) {
          input.scrollIntoView?.({ block: "center" });
        }
        input.focus();
        if (action.select) input.select();
      }
      return;
    }

    if (action.kind === "move") {
      const preferred =
        action.direction === "up"
          ? moveUpButtonRefs.current.get(action.nodeId)
          : moveDownButtonRefs.current.get(action.nodeId);
      const fallback =
        action.direction === "up"
          ? moveDownButtonRefs.current.get(action.nodeId)
          : moveUpButtonRefs.current.get(action.nodeId);
      if (preferred && !preferred.disabled) {
        preferred.focus();
        return;
      }
      if (fallback && !fallback.disabled) {
        fallback.focus();
        return;
      }
      const renameBtn = renameButtonRefs.current.get(action.nodeId);
      if (renameBtn && !renameBtn.disabled) {
        renameBtn.focus();
        return;
      }
      firstAvailableTreeControl()?.focus();
      return;
    }

    if (action.kind === "node") {
      const target =
        renameButtonRefs.current.get(action.nodeId) ??
        nameInputRefs.current.get(action.nodeId) ??
        firstAvailableTreeControl();
      target?.focus();
      return;
    }

    firstAvailableTreeControl()?.focus();
  });

  // Browser unload warning while unsaved changes exist.
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  // Intercept in-app link clicks (sidebar nav, breadcrumbs, Storage connections link) while dirty.
  useEffect(() => {
    if (!isDirty) return;
    const onDocumentClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.target && anchor.target !== "_self") return;
      if (anchor.hasAttribute("download")) return;
      const rawHref = anchor.getAttribute("href");
      if (
        !rawHref ||
        rawHref.startsWith("#") ||
        rawHref.startsWith("mailto:") ||
        rawHref.startsWith("tel:")
      ) {
        return;
      }
      let url: URL;
      try {
        url = new URL(anchor.href, window.location.origin);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) return;
      const dest = `${url.pathname}${url.search}${url.hash}`;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (dest === current) return;
      event.preventDefault();
      event.stopPropagation();
      setPendingLeaveHref(dest);
    };
    document.addEventListener("click", onDocumentClick, true);
    return () => document.removeEventListener("click", onDocumentClick, true);
  }, [isDirty]);

  const limits = templateQuery.data?.limits ?? {
    maxDepth: ORDER_FOLDER_TEMPLATE_MAX_DEPTH,
    maxFolders: ORDER_FOLDER_TEMPLATE_MAX_FOLDERS,
    maxNameLength: ORDER_FOLDER_NAME_MAX,
    maxExtraDestinations: 5,
  };

  const folderCount = useMemo(() => countDraftFolders(draftFolders), [draftFolders]);
  const atFolderCapacity = folderCount >= limits.maxFolders;
  const validation = useMemo(() => validateDraftFolderTree(draftFolders), [draftFolders]);

  function clearSaveFeedback() {
    if (saveError) setSaveError(null);
    if (saveNotice) setSaveNotice(null);
  }

  function handleAddTopLevelFolder() {
    if (atFolderCapacity) return;
    clearSaveFeedback();
    const newId = makeNodeId();
    mutateDraft((cur) => ({
      ...cur,
      folders: addTopLevelFolder(cur.folders, newId),
    }));
    setEditingId(newId);
    pendingFocusRef.current = { kind: "input", nodeId: newId };
    setAnnouncement("Added top-level folder. Enter a folder name.");
  }

  function handleAddSubfolder(parentId: string) {
    if (atFolderCapacity) return;
    clearSaveFeedback();
    const newId = makeNodeId();
    const result = addChildFolder(draftFolders, parentId, newId);
    mutateDraft((cur) => ({
      ...cur,
      folders: addChildFolder(cur.folders, parentId, newId).nodes,
    }));
    setEditingId(newId);
    pendingFocusRef.current = { kind: "input", nodeId: newId };
    const parentLabel = result.parentPath ? formatFolderPath(result.parentPath) : "folder";
    setAnnouncement(`Added subfolder inside ${parentLabel}. Enter a folder name.`);
  }

  function handleStartRename(nodeId: string, fullPath: string) {
    clearSaveFeedback();
    setEditingId(nodeId);
    pendingFocusRef.current = { kind: "input", nodeId, select: true };
    setAnnouncement(`Editing folder name for ${fullPath}.`);
  }

  function handleNameInputChange(nodeId: string, event: ChangeEvent<HTMLInputElement>) {
    clearSaveFeedback();
    const rawValue = event.target.value;
    const isComposing =
      composingNodeIdsRef.current.has(nodeId) ||
      (event.nativeEvent instanceof InputEvent && event.nativeEvent.isComposing);

    if (isComposing) {
      mutateDraft((cur) => ({
        ...cur,
        folders: updateFolderName(cur.folders, nodeId, rawValue, { normalize: false }),
      }));
      return;
    }

    const normalized = normalizeFolderInput(rawValue);
    if (normalized !== rawValue) {
      const start = event.target.selectionStart;
      const end = event.target.selectionEnd;
      const nextStart =
        start !== null ? normalizeFolderInput(rawValue.slice(0, start)).length : null;
      const nextEnd =
        end !== null ? normalizeFolderInput(rawValue.slice(0, end)).length : null;
      mutateDraft((cur) => ({
        ...cur,
        folders: updateFolderName(cur.folders, nodeId, normalized),
      }));
      if (nextStart !== null && nextEnd !== null) {
        queueMicrotask(() => {
          nameInputRefs.current.get(nodeId)?.setSelectionRange(nextStart, nextEnd);
        });
      }
      return;
    }

    mutateDraft((cur) => ({
      ...cur,
      folders: updateFolderName(cur.folders, nodeId, rawValue, { normalize: false }),
    }));
  }

  function normalizeNodeAfterComposition(nodeId: string, currentValue: string) {
    composingNodeIdsRef.current.delete(nodeId);
    const normalized = normalizeFolderInput(currentValue);
    if (normalized !== currentValue) {
      mutateDraft((cur) => ({
        ...cur,
        folders: updateFolderName(cur.folders, nodeId, normalized),
      }));
    }
  }

  function handleFinishEditing(nodeId: string) {
    composingNodeIdsRef.current.delete(nodeId);
    mutateDraft((cur) => {
      const foundNode = findFolderWithPath(cur.folders, nodeId);
      if (!foundNode) return cur;
      const normalized = normalizeFolderInput(foundNode.node.name);
      if (normalized === foundNode.node.name) return cur;
      return {
        ...cur,
        folders: updateFolderName(cur.folders, nodeId, normalized),
      };
    });

    const issueMessage = validation.byNodeId.get(nodeId);
    if (issueMessage) {
      setAnnouncement(issueMessage);
      nameInputRefs.current.get(nodeId)?.focus();
      return;
    }
    const found = findFolderWithPath(draftFolders, nodeId);
    const label = found ? formatFolderPath(found.path) : "folder";
    setEditingId(null);
    pendingFocusRef.current = { kind: "node", nodeId };
    setAnnouncement(`Folder named ${label}.`);
  }

  function handleMoveFolder(nodeId: string, direction: "up" | "down") {
    clearSaveFeedback();
    const preview = moveFolder(draftFolders, nodeId, direction);
    mutateDraft((cur) => ({
      ...cur,
      folders: moveFolder(cur.folders, nodeId, direction).nodes,
    }));
    pendingFocusRef.current = { kind: "move", nodeId, direction };
    if (preview.movedPath) {
      setAnnouncement(`Moved ${formatFolderPath(preview.movedPath)} ${direction}.`);
    }
  }

  function resolveFocusElement(target: PostRemoveFocusTarget): HTMLElement | null {
    if (target.kind === "addRoot") {
      return addRootButtonRef.current;
    }
    return (
      renameButtonRefs.current.get(target.nodeId) ??
      nameInputRefs.current.get(target.nodeId) ??
      addRootButtonRef.current
    );
  }

  function handleRequestRemove(node: DraftFolderNode, pathSegments: readonly string[]) {
    const descendants = countDescendants(node);
    const fullPath = formatFolderPath(pathSegments);
    if (descendants > 0) {
      confirmRemoveReturnFocusRef.current = null;
      setConfirmRemove({
        nodeId: node.id,
        nodeLabel: node.name.trim() === "" ? "Untitled folder" : node.name,
        fullPath,
        descendants,
      });
      return;
    }
    clearSaveFeedback();
    const result = removeFolder(draftFolders, node.id);
    if (editingId === node.id) setEditingId(null);
    mutateDraft((cur) => ({
      ...cur,
      folders: removeFolder(cur.folders, node.id).nodes,
    }));
    pendingFocusRef.current = result.focusTarget;
    setAnnouncement(`Removed ${fullPath}.`);
  }

  function handleConfirmRemoveSubtree() {
    if (!confirmRemove) return;
    clearSaveFeedback();
    const targetId = confirmRemove.nodeId;
    const result = removeFolder(draftFolders, targetId);
    confirmRemoveReturnFocusRef.current = resolveFocusElement(result.focusTarget);
    if (editingId === targetId) setEditingId(null);
    mutateDraft((cur) => ({
      ...cur,
      folders: removeFolder(cur.folders, targetId).nodes,
    }));
    pendingFocusRef.current = result.focusTarget;
    const noun = confirmRemove.descendants === 1 ? "subfolder" : "subfolders";
    setAnnouncement(
      `Removed ${confirmRemove.fullPath} and ${confirmRemove.descendants} ${noun}.`,
    );
    setConfirmRemove(null);
  }

  function handleApplyOutline(mergedTemplateNodes: OrderFolderTemplateNode[]) {
    clearSaveFeedback();
    const previousCount = folderCount;
    const synced = syncDraftNodesFromTemplate(draftFolders, mergedTemplateNodes, makeNodeId);
    const nextCount = countDraftFolders(synced);
    const addedCount = Math.max(0, nextCount - previousCount);
    mutateDraft((cur) => ({
      ...cur,
      folders: synced,
    }));
    setEditingId(null);

    if (nextCount >= limits.maxFolders) {
      const firstId = synced[0]?.id;
      outlineReturnFocusRef.current = firstId
        ? (renameButtonRefs.current.get(firstId) ?? null)
        : null;
      if (firstId) {
        pendingFocusRef.current = { kind: "node", nodeId: firstId };
      }
    } else {
      outlineReturnFocusRef.current = addOutlineButtonRef.current;
    }

    setAnnouncement(
      addedCount === 1
        ? "Added 1 folder from list."
        : `Added ${addedCount} folders from list (${nextCount} of ${limits.maxFolders} folders).`,
    );
  }

  function handleToggleExtraDestination(conn: OrderFolderTemplateConnectionView, checked: boolean) {
    if (staleUnverifiedIds.includes(conn.publicId)) return;
    clearSaveFeedback();
    setChangedWhileEditingIds((prev) => prev.filter((id) => id !== conn.publicId));
    mutateDraft((cur) => {
      if (checked) {
        if (
          cur.extras.some((item) => item.connectionPublicId === conn.publicId) ||
          cur.extras.length >= limits.maxExtraDestinations
        ) {
          return cur;
        }
        return {
          ...cur,
          extras: [
            ...cur.extras,
            {
              connectionPublicId: conn.publicId,
              destinationVersion: conn.destinationVersion,
            },
          ],
        };
      }
      return {
        ...cur,
        extras: cur.extras.filter((item) => item.connectionPublicId !== conn.publicId),
      };
    });
  }

  function handleDiscardConfirmed() {
    const baselineCount = activeDraft ? countDraftFolders(fromTemplateNodesDeterministic(activeDraft.baseFolders, "chk")) : 0;
    discardReturnFocusRef.current =
      baselineCount < limits.maxFolders ? addRootButtonRef.current : null;
    if (destinationRefetchFailed || staleUnverifiedIds.length > 0) {
      preFailureDestinationStateRef.current = {
        selections: [],
        explicitStaleIds: preFailureDestinationStateRef.current?.explicitStaleIds ?? [],
        discardAllOnRetry: true,
      };
    }
    mutateDraft((cur) => ({
      ...cur,
      folders: fromTemplateNodesDeterministic(cur.baseFolders, `v${cur.baseVersion}`),
      extras: cur.baseExtras.filter((entry) => !staleUnverifiedIds.includes(entry.connectionPublicId)),
    }));
    setEditingId(null);
    if (!destinationRefetchFailed) setSaveError(null);
    setSaveNotice(null);
    setShowValidationSaveBanner(false);
    setChangedWhileEditingIds([]);
    setConfirmDiscardOpen(false);
    pendingFocusRef.current = { kind: "addRoot" };
    setAnnouncement("Discarded unsaved changes.");
  }

  async function handleReloadLatestFromServer() {
    const refreshed = await templateQuery.refetch();
    const ok = !refreshed.isError && !refreshed.error && Boolean(refreshed.data);
    if (ok && refreshed.data) {
      preFailureDestinationStateRef.current = null;
      setEditorDraft(buildCleanDraftFromServer(refreshed.data));
      setEditingId(null);
      setSaveError(null);
      setSaveNotice(null);
      setShowValidationSaveBanner(false);
      setChangedWhileEditingIds([]);
      setStaleUnverifiedIds([]);
      setDestinationRefetchFailed(false);
      setAnnouncement("Reloaded the latest default folders.");
    }
  }

  function applyVerifiedFreshDestinations(
    freshData: OrderFolderTemplateGetView,
    explicitStaleIds: readonly string[],
    currentExtras: readonly DraftExtraSelection[],
  ) {
    const freshMap = new Map(freshData.connections.map((conn) => [conn.publicId, conn]));
    const explicitStale = new Set(explicitStaleIds);

    const untickedIds: string[] = [];
    const keptExtras: DraftExtraSelection[] = [];

    for (const entry of currentExtras) {
      const freshConn = freshMap.get(entry.connectionPublicId);
      const changed =
        explicitStale.has(entry.connectionPublicId) ||
        !freshConn ||
        !freshConn.selectable ||
        freshConn.needsReapproval ||
        freshConn.destinationVersion !== entry.destinationVersion;
      if (changed) {
        untickedIds.push(entry.connectionPublicId);
      } else {
        keptExtras.push(entry);
      }
    }

    const finalExtras = untickedIds.length > 0 ? keptExtras : [];
    const flaggedIds =
      untickedIds.length > 0
        ? untickedIds
        : currentExtras.map((entry) => entry.connectionPublicId);

    preFailureDestinationStateRef.current = null;
    mutateDraft((cur) => {
      // Preserve any intervening valid selections added on non-locked connections while failed.
      const mergedExtras = [...finalExtras];
      const seen = new Set(mergedExtras.map((item) => item.connectionPublicId));
      const flaggedSet = new Set(flaggedIds);
      for (const extra of cur.extras) {
        if (seen.has(extra.connectionPublicId) || flaggedSet.has(extra.connectionPublicId)) continue;
        const freshConn = freshMap.get(extra.connectionPublicId);
        if (
          freshConn &&
          freshConn.selectable &&
          !freshConn.needsReapproval &&
          freshConn.destinationVersion === extra.destinationVersion &&
          mergedExtras.length < freshData.limits.maxExtraDestinations
        ) {
          seen.add(extra.connectionPublicId);
          mergedExtras.push(extra);
        }
      }
      return {
        ...cur,
        baseExtras: activeApprovedExtras(freshData),
        extras: mergedExtras,
      };
    });
    setStaleUnverifiedIds([]);
    setDestinationRefetchFailed(false);
    setChangedWhileEditingIds(flaggedIds);
    setSaveError({
      kind: "destination_changed",
      title: "Storage connection changed",
      message: "This connection changed while you were editing. Check it and tick it again to approve it.",
      connectionPublicIds: flaggedIds,
    });
  }

  async function handleDestinationChangedOnSave(
    parsed: Extract<ParsedServerSaveError, { kind: "destination_changed" }>,
  ) {
    const preFailureSelections = [...draftExtras];
    const fallbackAffectedIds =
      parsed.connectionPublicIds.length > 0
        ? parsed.connectionPublicIds
        : preFailureSelections.map((entry) => entry.connectionPublicId);

    const refreshed = await templateQuery.refetch();
    const refetchSucceeded = !refreshed.isError && !refreshed.error && Boolean(refreshed.data);

    if (refetchSucceeded && refreshed.data) {
      applyVerifiedFreshDestinations(
        refreshed.data,
        parsed.connectionPublicIds,
        preFailureSelections,
      );
      return;
    }

    // Fail closed when the reload fails: retain pre-failure pinned selections for reconciliation
    // once retry succeeds, keep editor + unsaved folder edits intact, untick & lock affected
    // connections, and block Save until a fresh snapshot is loaded.
    preFailureDestinationStateRef.current = {
      selections: preFailureSelections,
      explicitStaleIds: [...parsed.connectionPublicIds],
      discardAllOnRetry: false,
    };
    const lockedSet = new Set(fallbackAffectedIds);
    mutateDraft((cur) => ({
      ...cur,
      extras: cur.extras.filter((entry) => !lockedSet.has(entry.connectionPublicId)),
    }));
    setStaleUnverifiedIds(fallbackAffectedIds);
    setChangedWhileEditingIds(fallbackAffectedIds);
    setDestinationRefetchFailed(true);
    setSaveError(null);
    setAnnouncement(
      "A storage connection changed and its latest location could not be loaded. Reload the connections before saving.",
    );
  }

  async function handleRetryRefreshDestinations() {
    setRetryingDestinations(true);
    try {
      const refreshed = await templateQuery.refetch();
      const refetchSucceeded = !refreshed.isError && !refreshed.error && Boolean(refreshed.data);
      if (refetchSucceeded && refreshed.data) {
        const snapshotBeforeFailure = preFailureDestinationStateRef.current;
        if (snapshotBeforeFailure?.discardAllOnRetry) {
          preFailureDestinationStateRef.current = null;
          setEditorDraft(buildCleanDraftFromServer(refreshed.data));
          setEditingId(null);
          setSaveError(null);
          setSaveNotice(null);
          setShowValidationSaveBanner(false);
          setChangedWhileEditingIds([]);
          setStaleUnverifiedIds([]);
          setDestinationRefetchFailed(false);
          setAnnouncement("Loaded updated storage connection details.");
        } else {
          applyVerifiedFreshDestinations(
            refreshed.data,
            snapshotBeforeFailure?.explicitStaleIds ?? [],
            snapshotBeforeFailure?.selections ?? draftExtras,
          );
          setAnnouncement("Loaded updated storage connection details.");
        }
      }
    } finally {
      setRetryingDestinations(false);
    }
  }

  const saveBlockedByStaleConnections =
    destinationRefetchFailed || staleUnverifiedIds.length > 0;

  async function handleSave() {
    if (!activeDraft) return;
    if (saveBlockedByStaleConnections) {
      setAnnouncement("Reload the connections before saving.");
      tryAgainButtonRef.current?.focus();
      return;
    }
    setSaveError(null);
    setSaveNotice(null);

    if (validation.hasErrors) {
      setShowValidationSaveBanner(true);
      const firstInvalidId = validation.byNodeId.keys().next().value as string | undefined;
      if (firstInvalidId) {
        setEditingId(firstInvalidId);
        pendingFocusRef.current = {
          kind: "input",
          nodeId: firstInvalidId,
          select: true,
          scroll: true,
        };
        const existingInput = nameInputRefs.current.get(firstInvalidId);
        if (existingInput) {
          existingInput.scrollIntoView?.({ block: "center" });
          existingInput.focus();
          existingInput.select();
        }
        const msg = validation.byNodeId.get(firstInvalidId) ?? "Fix folder issues before saving.";
        setAnnouncement(msg);
      } else if (validation.globalMessages[0]) {
        setAnnouncement(validation.globalMessages[0]);
      }
      return;
    }

    setShowValidationSaveBanner(false);

    const nextTemplateNodes = toTemplateNodes(draftFolders);
    const nextExtras = draftExtras.map((entry) => ({
      connectionPublicId: entry.connectionPublicId,
      destinationVersion: entry.destinationVersion,
    }));
    const nextExtraIds = nextExtras.map((entry) => entry.connectionPublicId);

    setSaving(true);
    try {
      const output = await stepUp.run(() =>
        mutations.saveTemplate({
          expectedVersion: activeDraft.baseVersion,
          folders: nextTemplateNodes,
          extraConnectionPublicIds: nextExtraIds,
          expectedExtraDestinationVersions: nextExtras,
        }),
      );
      setEditingId(null);
      setChangedWhileEditingIds([]);
      setStaleUnverifiedIds([]);
      setDestinationRefetchFailed(false);
      setEditorDraft({
        baseVersion: output.version,
        baseFolders: nextTemplateNodes,
        baseExtras: nextExtras,
        folders: draftFolders,
        extras: nextExtras,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queries.templateGet.queryKey() }),
        queryClient.invalidateQueries({ queryKey: queries.bulkStatus.queryKey() }),
      ]);
      if (output.changed === false) {
        setSaveNotice("No changes to save.");
        setAnnouncement("No changes to save.");
      } else {
        setSaveNotice(null);
        toast.show({ tone: "success", title: "Default order folders saved." });
        setAnnouncement("Default order folders saved.");
      }
    } catch (error) {
      if (error instanceof StepUpCancelledError) return;
      const parsed = parseServerSaveError(error, draftFolders);
      if (parsed.kind === "destination_changed") {
        await handleDestinationChangedOnSave(parsed);
      } else {
        setSaveError(parsed);
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmBulkStart() {
    setConfirmBulkOpen(false);
    setBulkActionError(null);
    setBulkBusy(true);
    try {
      const nextStatus: BulkOrderFoldersStatusView = await stepUp.run(() =>
        mutations.bulkStart({ scope: bulkScope }),
      );
      setPollState({ startedAt: Date.now(), expired: false });
      queryClient.setQueryData(queries.bulkStatus.queryKey(), nextStatus);
      await queryClient.invalidateQueries({ queryKey: queries.bulkStatus.queryKey() });
      setAnnouncement(
        bulkScope === "open"
          ? "Started creating folders for open orders."
          : "Started creating folders for all orders.",
      );
    } catch (error) {
      if (error instanceof StepUpCancelledError) return;
      const reason = safeError(error)?.reasonCode;
      if (reason === "ORDER_FOLDERS_BULK_RUNNING") {
        setBulkActionError("A folder creation run is already in progress.");
        setPollState({ startedAt: Date.now(), expired: false });
        void bulkStatusQuery.refetch();
      } else {
        setBulkActionError(errorMessage(error, "Could not start the folder creation run."));
      }
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleBulkCancel(runPublicId: string) {
    setBulkActionError(null);
    setBulkCancelBusy(true);
    try {
      await mutations.bulkCancel({ runPublicId });
      await bulkStatusQuery.refetch();
      setAnnouncement(
        "Stopped scheduling further orders. Folder jobs already queued will still be created.",
      );
    } catch (error) {
      setBulkActionError(errorMessage(error, "Could not cancel the folder creation run."));
    } finally {
      setBulkCancelBusy(false);
    }
  }

  function renderFolderTree(
    nodes: readonly DraftFolderNode[],
    parentSegments: readonly string[],
    depth: number,
  ) {
    return nodes.map((node, index) => {
      const pathSegments = [...parentSegments, node.name];
      const fullPath = formatFolderPath(pathSegments);
      const isEditing = editingId === node.id;
      const nodeError = validation.byNodeId.get(node.id);
      const rowErrorId = `folder-error-${node.id}`;
      const canAddChild = depth < limits.maxDepth && !atFolderCapacity;
      const canMoveUp = index > 0;
      const canMoveDown = index < nodes.length - 1;
      const childListIndent =
        depth < 3
          ? "mt-2 ml-2.5 flex min-w-0 flex-col gap-2 border-l-2 border-line pl-2.5 sm:ml-4 sm:pl-4"
          : "mt-2 ml-1.5 flex min-w-0 flex-col gap-2 border-l-2 border-line pl-2 sm:ml-3 sm:pl-3";

      return (
        <li key={node.id} className="min-w-0">
          <div
            className={`flex min-w-0 flex-col gap-2.5 rounded-[var(--radius-card)] border bg-surface p-3 rp-forced-border ${
              nodeError ? "border-danger" : "border-line"
            }`}
          >
            {isEditing ? (
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
                <Field
                  label="Folder name"
                  required
                  hint={
                    depth > 1
                      ? `Level ${depth} inside ${formatFolderPath(parentSegments)}`
                      : "Level 1 inside each order's folder"
                  }
                  error={nodeError}
                  className="min-w-0 flex-1"
                >
                  <Input
                    ref={(el) => {
                      if (el) nameInputRefs.current.set(node.id, el);
                      else nameInputRefs.current.delete(node.id);
                    }}
                    value={node.name}
                    maxLength={limits.maxNameLength}
                    autoComplete="off"
                    spellCheck={false}
                    className="ph-no-capture"
                    data-clarity-mask="true"
                    onCompositionStart={() => {
                      composingNodeIdsRef.current.add(node.id);
                    }}
                    onCompositionEnd={(event) => {
                      normalizeNodeAfterComposition(node.id, event.currentTarget.value);
                    }}
                    onBlur={(event) => {
                      if (composingNodeIdsRef.current.has(node.id)) return;
                      normalizeNodeAfterComposition(node.id, event.currentTarget.value);
                    }}
                    onChange={(event) => handleNameInputChange(node.id, event)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !composingNodeIdsRef.current.has(node.id)) {
                        event.preventDefault();
                        handleFinishEditing(node.id);
                      }
                    }}
                  />
                </Field>
                <div className="flex shrink-0 items-center sm:pt-6">
                  <Button
                    size="sm"
                    variant="secondary"
                    className="min-h-11"
                    aria-label={`Done editing ${fullPath}`}
                    onClick={() => handleFinishEditing(node.id)}
                  >
                    Done
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Folder aria-hidden="true" className="size-4 shrink-0 text-muted" />
                  <span className="min-w-0 font-medium [overflow-wrap:anywhere] text-ink">
                    {node.name.trim() === "" ? "Untitled folder" : node.name}
                  </span>
                  <Badge tone="neutral">Level {depth}</Badge>
                  {node.children.length > 0 ? (
                    <Badge tone="info">
                      {node.children.length}{" "}
                      {node.children.length === 1 ? "subfolder" : "subfolders"}
                    </Badge>
                  ) : null}
                </div>
                {depth > 1 ? (
                  <p className="text-xs [overflow-wrap:anywhere] text-muted">Path: {fullPath}</p>
                ) : null}
                {nodeError ? (
                  <p
                    id={rowErrorId}
                    className="mt-1 flex items-start gap-1.5 text-sm font-medium text-danger"
                  >
                    <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                    <span>{nodeError}</span>
                  </p>
                ) : null}
              </div>
            )}

            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {!isEditing ? (
                <Button
                  ref={(el) => {
                    if (el) renameButtonRefs.current.set(node.id, el);
                    else renameButtonRefs.current.delete(node.id);
                  }}
                  size="sm"
                  variant="secondary"
                  className="min-h-11"
                  leadingIcon={<Pencil aria-hidden="true" />}
                  aria-label={`Rename ${fullPath}`}
                  aria-describedby={nodeError ? rowErrorId : undefined}
                  onClick={() => handleStartRename(node.id, fullPath)}
                >
                  Rename
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="secondary"
                className="min-h-11"
                leadingIcon={<FolderPlus aria-hidden="true" />}
                disabled={!canAddChild}
                aria-label={`Add subfolder in ${fullPath}`}
                onClick={() => handleAddSubfolder(node.id)}
              >
                Add subfolder
              </Button>
              <Button
                ref={(el) => {
                  if (el) moveUpButtonRefs.current.set(node.id, el);
                  else moveUpButtonRefs.current.delete(node.id);
                }}
                size="sm"
                variant="ghost"
                className="min-h-11"
                leadingIcon={<ArrowUp aria-hidden="true" />}
                disabled={!canMoveUp}
                aria-label={`Move up ${fullPath}`}
                onClick={() => handleMoveFolder(node.id, "up")}
              >
                Move up
              </Button>
              <Button
                ref={(el) => {
                  if (el) moveDownButtonRefs.current.set(node.id, el);
                  else moveDownButtonRefs.current.delete(node.id);
                }}
                size="sm"
                variant="ghost"
                className="min-h-11"
                leadingIcon={<ArrowDown aria-hidden="true" />}
                disabled={!canMoveDown}
                aria-label={`Move down ${fullPath}`}
                onClick={() => handleMoveFolder(node.id, "down")}
              >
                Move down
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="min-h-11 text-danger hover:text-danger"
                leadingIcon={<Trash2 aria-hidden="true" />}
                aria-label={`Remove ${fullPath}`}
                onClick={() => handleRequestRemove(node, pathSegments)}
              >
                Remove
              </Button>
            </div>
          </div>

          {node.children.length > 0 ? (
            <ul aria-label={`Subfolders of ${fullPath}`} className={childListIndent}>
              {renderFolderTree(node.children, pathSegments, depth + 1)}
            </ul>
          ) : null}
        </li>
      );
    });
  }

  if (templateQuery.isLoading && !templateQuery.data) {
    return (
      <div className="flex min-w-0 flex-col gap-6">
        <Breadcrumbs
          items={[
            { label: "Storage connections", href: "/admin/storage" },
            { label: "Order folders" },
          ]}
        />
        <PageHeader
          title="Order folders"
          description="Choose the default folders and subfolders created in Microsoft 365 inside each order's folder."
        />
        <Card title="Default folders" headingLevel={2}>
          <Skeleton lines={5} />
        </Card>
      </div>
    );
  }

  // Only replace the page with ErrorState when initial load failed and no snapshot/draft exists.
  // Background refetch failures keep the editor and unsaved draft intact.
  if (!templateQuery.data) {
    return (
      <div className="flex min-w-0 flex-col gap-6">
        <Breadcrumbs
          items={[
            { label: "Storage connections", href: "/admin/storage" },
            { label: "Order folders" },
          ]}
        />
        <PageHeader
          title="Order folders"
          description="Choose the default folders and subfolders created in Microsoft 365 inside each order's folder."
        />
        <ErrorState
          title="Could not load default order folders"
          error={templateQuery.error}
          onRetry={() => void templateQuery.refetch()}
        />
      </div>
    );
  }

  const data = templateQuery.data;
  const selectedExtraIdSet = new Set(draftExtras.map((entry) => entry.connectionPublicId));
  const changedWhileEditingSet = new Set(changedWhileEditingIds);
  const staleUnverifiedSet = new Set(staleUnverifiedIds);

  const orderFilesConnections = data.connections.filter((conn) =>
    conn.usedFor.includes("order_files"),
  );
  const otherConnections = data.connections.filter(
    (conn) => !conn.usedFor.includes("order_files"),
  );

  const activeOrderFilesCount = orderFilesConnections.filter((conn) => conn.enabled).length;
  const activePhaseFilesCount = otherConnections.filter(
    (conn) => conn.enabled && conn.usedFor.includes("phase_files"),
  ).length;
  const activeSelectedExtrasCount = otherConnections.filter(
    (conn) => conn.enabled && conn.selectable && selectedExtraIdSet.has(conn.publicId),
  ).length;
  const noDestinationWillReceiveFolders =
    activeOrderFilesCount === 0 &&
    activePhaseFilesCount === 0 &&
    activeSelectedExtrasCount === 0;

  const eligibleOrders = bulkStatusQuery.data?.eligibleOrders ?? { open: 0, all: 0 };
  const isRunActive = activeRun?.state === "running";
  const selectedScopeCount =
    bulkScope === "open" ? eligibleOrders.open : eligibleOrders.all;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {/* Dual polite live regions ensure repeated identical messages are always announced (L4), masked for privacy (S2). */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="ph-no-capture sr-only"
        data-clarity-mask="true"
      >
        {announcementState.seq % 2 === 1 ? announcementState.text : ""}
      </div>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="ph-no-capture sr-only"
        data-clarity-mask="true"
      >
        {announcementState.seq % 2 === 0 ? announcementState.text : ""}
      </div>

      <Breadcrumbs
        items={[
          { label: "Storage connections", href: "/admin/storage" },
          { label: "Order folders" },
        ]}
      />

      <PageHeader
        title="Order folders"
        description="Choose the default folders and subfolders created in Microsoft 365 inside each order's folder."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={folderCount > limits.maxFolders ? "danger" : "neutral"}>
              {folderCount} of {limits.maxFolders} folders
            </Badge>
            {isDirty ? <Badge tone="warning">Unsaved changes</Badge> : null}
          </div>
        }
      />

      {data.updatedAt ? (
        <p className="text-xs text-muted">
          Version {activeDraft?.baseVersion ?? data.version} · Last saved{" "}
          <DateTime value={data.updatedAt} />
          {data.updatedByName ? ` by ${data.updatedByName}` : ""}
        </p>
      ) : null}

      {/* Section 1: Default folders tree editor */}
      <Card
        as="section"
        title="Default folders"
        headingLevel={2}
        description="Literal folder names created inside each order's folder, up to 4 levels deep and 60 folders in total."
        actions={
          <Badge tone={folderCount > limits.maxFolders ? "danger" : "neutral"}>
            {folderCount} of {limits.maxFolders} folders
          </Badge>
        }
      >
        <div className="flex min-w-0 flex-col gap-4">
          <Callout tone="info" title="Existing Microsoft 365 folders are never deleted">
            Removing a folder here does not delete anything in Microsoft 365. Folders already
            created stay where they are.
          </Callout>

          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                ref={addRootButtonRef}
                variant="secondary"
                leadingIcon={<FolderPlus aria-hidden="true" />}
                disabled={atFolderCapacity}
                onClick={handleAddTopLevelFolder}
              >
                Add folder
              </Button>
              <Button
                ref={addOutlineButtonRef}
                variant="secondary"
                leadingIcon={<ListPlus aria-hidden="true" />}
                disabled={atFolderCapacity}
                onClick={() => {
                  outlineReturnFocusRef.current = addOutlineButtonRef.current;
                  setOutlineOpen(true);
                }}
              >
                Add several at once
              </Button>
            </div>
            {atFolderCapacity ? (
              <p className="text-xs text-muted">
                You have {limits.maxFolders} folders, the most allowed. Remove one to add another.
              </p>
            ) : null}
          </div>

          {validation.globalMessages.length > 0 ? (
            <Callout tone="danger" title="Folder limit reached">
              <ul className="list-disc space-y-1 pl-5">
                {validation.globalMessages.map((msg) => (
                  <li key={msg}>{msg}</li>
                ))}
              </ul>
            </Callout>
          ) : null}

          {draftFolders.length === 0 ? (
            <EmptyState
              headingLevel={3}
              title="No default folders yet"
              description="Add folders one by one or add several paths at once (for example Stage One/Notes)."
            />
          ) : (
            <div className="ph-no-capture min-w-0" data-clarity-mask="true">
              <ul aria-label="Default folders" className="flex min-w-0 flex-col gap-2.5">
                {renderFolderTree(draftFolders, [], 1)}
              </ul>
            </div>
          )}
        </div>
      </Card>

      {/* Section 2: Where folders are created */}
      <Card
        as="section"
        title="Where folders are created"
        headingLevel={2}
        description="Choose which Microsoft 365 connections receive the default order folders."
      >
        <div className="flex min-w-0 flex-col gap-4">
          <p className="text-sm break-words text-body">
            Inside each order&apos;s folder, for example{" "}
            <code className="rounded bg-surface-sunken px-1.5 py-0.5 text-xs break-all text-ink">
              customers/RPCUS-ZEUGREE-A1B2C3D4/orders/RP-000123
            </code>{" "}
            — a workflow&apos;s own storage folder setting changes this.
          </p>

          {noDestinationWillReceiveFolders ? (
            <Callout tone="warning" title="No storage connection will receive folders">
              No enabled Microsoft 365 connection is currently set to receive order folders.
              Configure or enable a connection in{" "}
              <Link href="/admin/storage" className="font-semibold underline">
                Storage connections
              </Link>
              .
            </Callout>
          ) : null}

          {data.connections.length === 0 ? (
            <p className="text-sm text-muted">
              No Microsoft 365 connections are configured yet.{" "}
              <Link href="/admin/storage" className="font-medium text-action underline">
                Open Storage connections
              </Link>
              .
            </p>
          ) : (
            <div className="flex min-w-0 flex-col gap-4">
              {orderFilesConnections.length > 0 ? (
                <div className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-sm font-semibold text-ink">Always included</h3>
                  <ul
                    aria-label="Connections included for every order"
                    className="flex min-w-0 flex-col gap-2"
                  >
                    {orderFilesConnections.map((conn) => (
                      <li
                        key={conn.publicId}
                        className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[var(--radius-card)] border border-line bg-surface-sunken/50 px-3 py-2.5 rp-forced-border"
                      >
                        <div className="min-w-0">
                          <span
                            className="ph-no-capture font-medium break-words text-ink"
                            data-clarity-mask="true"
                          >
                            {conn.name}
                          </span>{" "}
                          <span className="text-xs text-muted">
                            ({providerKindLabel(conn.kind)})
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="success">Included for every order</Badge>
                          {!conn.enabled ? <Badge tone="warning">Disabled</Badge> : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {otherConnections.length > 0 ? (
                <div className="flex min-w-0 flex-col gap-2.5">
                  <h3 className="text-sm font-semibold text-ink">
                    Extra destinations (up to {limits.maxExtraDestinations})
                  </h3>
                  <p className="text-xs text-muted">
                    Ticking a connection and saving approves it at its configured storage location
                    for default folder creation on every order. Extra destinations are used for
                    folder creation only and never copy files.
                  </p>
                  <ul
                    aria-label="Selectable Microsoft 365 destinations"
                    className="flex min-w-0 flex-col gap-2.5"
                  >
                    {otherConnections.map((conn: OrderFolderTemplateConnectionView) => {
                      const checked = selectedExtraIdSet.has(conn.publicId);
                      const atCap =
                        !checked && draftExtras.length >= limits.maxExtraDestinations;
                      const staleLocked = staleUnverifiedSet.has(conn.publicId);
                      const disabled = !conn.selectable || atCap || staleLocked;
                      const isPhaseDestination = conn.usedFor.includes("phase_files");
                      const changedDuringEdit = changedWhileEditingSet.has(conn.publicId);

                      const helperParts: string[] = [providerKindLabel(conn.kind)];
                      if (isPhaseDestination) {
                        helperParts.push("Included for orders whose workflow phase selects it");
                      }
                      if (staleLocked) {
                        helperParts.push(
                          "Latest location could not be loaded — select Try again below before approving",
                        );
                      } else if (!conn.enabled) {
                        helperParts.push("Disabled in Storage connections");
                      } else if (!conn.selectable) {
                        helperParts.push(
                          "Test and enable this connection in Storage connections before selecting it",
                        );
                      } else if (atCap) {
                        helperParts.push(
                          `Maximum of ${limits.maxExtraDestinations} extra destinations reached`,
                        );
                      }

                      return (
                        <li
                          key={conn.publicId}
                          className="flex min-w-0 flex-col gap-2.5 rounded-[var(--radius-card)] border border-line bg-surface p-3 rp-forced-border"
                        >
                          <div
                            className="ph-no-capture flex min-w-0 flex-wrap items-start justify-between gap-2"
                            data-clarity-mask="true"
                          >
                            <Checkbox
                              label={`Create default folders for every order on ${conn.name}`}
                              description={helperParts.join(" · ")}
                              checked={checked}
                              disabled={disabled}
                              onCheckedChange={(next) =>
                                handleToggleExtraDestination(conn, next)
                              }
                            />
                            {isPhaseDestination ? (
                              <Badge tone="info">
                                Included for orders whose workflow phase selects it
                              </Badge>
                            ) : null}
                          </div>

                          {conn.needsReapproval && !changedDuringEdit ? (
                            <div className="flex items-start gap-2 rounded-[var(--radius-control)] border border-warning bg-warning-soft px-3 py-2 text-xs text-ink rp-forced-border">
                              <AlertTriangle
                                aria-hidden="true"
                                className="mt-0.5 size-4 shrink-0 text-warning"
                              />
                              <span>
                                {conn.selectable ? (
                                  "This connection now points to the location shown below. Check it, then tick it to approve creating folders there."
                                ) : (
                                  <>
                                    This connection now points to the location shown below, and it
                                    is not ready yet. Open{" "}
                                    <Link
                                      href="/admin/storage"
                                      className="font-semibold underline"
                                    >
                                      Storage connections
                                    </Link>
                                    , then tick it to approve creating folders there.
                                  </>
                                )}
                              </span>
                            </div>
                          ) : null}

                          <ConfiguredLocationBlock summary={conn.destinationSummary} />
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </div>
          )}

          {/* Shared Save / Discard footer for Default folders + Where folders are created */}
          <div className="flex min-w-0 flex-col gap-3 border-t border-line pt-4">
            {saveBlockedByStaleConnections ? (
              <div className="ph-no-capture" data-clarity-mask="true">
                <Callout tone="warning" live="assertive" title="Storage connection changed">
                  <div className="flex min-w-0 flex-col items-start gap-2">
                    <p>
                      This connection changed while you were editing, and its latest location could
                      not be loaded. Your folder changes are still here. Select Try again to load
                      the updated connection before saving.
                    </p>
                    <Button
                      ref={tryAgainButtonRef}
                      size="sm"
                      variant="secondary"
                      className="min-h-11"
                      loading={retryingDestinations}
                      onClick={() => void handleRetryRefreshDestinations()}
                    >
                      Try again
                    </Button>
                  </div>
                </Callout>
              </div>
            ) : null}

            {showValidationSaveBanner && validation.hasErrors ? (
              <Callout tone="danger" live="assertive" title="Fix folder names before saving">
                {validation.byNodeId.size > 0
                  ? `${validation.byNodeId.size} folder ${
                      validation.byNodeId.size === 1 ? "name needs" : "names need"
                    } attention. The first one is selected above.`
                  : (validation.globalMessages[0] ?? "Resolve the folder limit above before saving.")}
              </Callout>
            ) : null}

            {saveError ? (
              <div className="ph-no-capture" data-clarity-mask="true">
                <Callout
                  tone={
                    saveError.kind === "conflict" || saveError.kind === "destination_changed"
                      ? "warning"
                      : "danger"
                  }
                  live="assertive"
                  title={saveError.title}
                >
                  {saveError.kind === "invalid" ? (
                    <ul className="list-disc space-y-1 pl-5">
                      {saveError.items.map((item) => (
                        <li key={item} className="break-words">
                          {item}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="flex min-w-0 flex-col items-start gap-2">
                      <p>{saveError.message}</p>
                      {saveError.kind === "conflict" || saveError.kind === "destination" ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="min-h-11"
                          onClick={() => void handleReloadLatestFromServer()}
                        >
                          Reload latest folders
                        </Button>
                      ) : null}
                    </div>
                  )}
                </Callout>
              </div>
            ) : null}

            {saveNotice ? (
              <Callout tone="info" title={saveNotice}>
                The template and extra destinations already match what is saved.
              </Callout>
            ) : null}

            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <p className="text-xs text-muted">
                  Saving requires multi-factor verification and applies to new and updated orders.
                </p>
                {saveBlockedByStaleConnections ? (
                  <p id="order-folders-save-blocked-reason" className="text-xs font-medium text-ink">
                    Reload the connections before saving.
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  disabled={!isDirty || saving}
                  onClick={() => {
                    discardReturnFocusRef.current = addRootButtonRef.current;
                    setConfirmDiscardOpen(true);
                  }}
                >
                  Discard changes
                </Button>
                <Button
                  loading={saving}
                  aria-disabled={saveBlockedByStaleConnections || undefined}
                  aria-describedby={
                    saveBlockedByStaleConnections
                      ? "order-folders-save-blocked-reason"
                      : undefined
                  }
                  className={saveBlockedByStaleConnections ? "opacity-60" : undefined}
                  onClick={() => void handleSave()}
                >
                  Save changes
                </Button>
              </div>
            </div>
          </div>
        </div>
      </Card>

      {/* Section 3: Existing orders */}
      <Card
        as="section"
        title="Create folders for existing orders"
        headingLevel={2}
        description="Bring existing orders in line with the saved default folders. Orders already up to date are skipped without calling Microsoft 365."
      >
        {bulkStatusQuery.isLoading ? (
          <Skeleton lines={3} />
        ) : bulkStatusQuery.isError ? (
          <ErrorState
            title="Could not load existing-order folder status"
            error={bulkStatusQuery.error}
            onRetry={() => {
              setPollState({ startedAt: Date.now(), expired: false });
              void bulkStatusQuery.refetch();
            }}
          />
        ) : (
          <div className="flex min-w-0 flex-col gap-4">
            {isDirty ? (
              <Callout tone="warning" title="Save or discard your changes first">
                Save or discard your unsaved folder changes before creating folders for existing
                orders.
              </Callout>
            ) : null}

            {bulkActionError ? (
              <Callout tone="danger" live="assertive" title="Could not update folder run">
                {bulkActionError}
              </Callout>
            ) : null}

            {activeRun ? (
              <div className="flex min-w-0 flex-col gap-3">
                {activeRun.state === "running" ? (
                  <div className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-surface-sunken/50 p-4 rp-forced-border">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone="info">Running</Badge>
                        <span className="text-sm font-medium text-ink">
                          Scope: {activeRun.scope === "open" ? "Open orders" : "All orders"}
                        </span>
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        className="min-h-11"
                        loading={bulkCancelBusy}
                        onClick={() => void handleBulkCancel(activeRun.publicId)}
                      >
                        Cancel run
                      </Button>
                    </div>
                    <p className="text-sm text-body">
                      Scanned {activeRun.scanned}{" "}
                      {activeRun.scanned === 1 ? "order" : "orders"} · queued folder updates for{" "}
                      {activeRun.staged} {activeRun.staged === 1 ? "order" : "orders"}.
                    </p>
                    <p className="text-xs text-muted">
                      Runs in small batches and pauses automatically while Microsoft 365 is busy.
                      Cancelling stops further orders from being scheduled; folders already queued
                      will still be created.
                    </p>
                    {isPollExpired ? (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <span className="text-xs text-muted">
                          Automatic status updates paused after 2 minutes.
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          className="min-h-11"
                          onClick={() => {
                            setPollState({ startedAt: Date.now(), expired: false });
                            void bulkStatusQuery.refetch();
                          }}
                        >
                          Refresh status
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {activeRun.state === "canceled" && activeRun.reasonCode === "TEMPLATE_CHANGED" ? (
                  <Callout tone="warning" title="Stopped because default folders changed">
                    The default folders changed. Start again to apply them. ({activeRun.scanned}{" "}
                    scanned, {activeRun.staged} queued before stopping — folders already queued
                    will still be created.)
                  </Callout>
                ) : null}

                {activeRun.state === "canceled" && activeRun.reasonCode !== "TEMPLATE_CHANGED" ? (
                  <Callout tone="info" title="Folder run cancelled">
                    Stopped scheduling further orders ({activeRun.scanned} scanned,{" "}
                    {activeRun.staged} queued). Folders already queued will still be created.
                  </Callout>
                ) : null}

                {activeRun.state === "failed" && activeRun.reasonCode === "BULK_STALLED" ? (
                  <Callout tone="danger" title="Folder run stalled">
                    This run made no progress for 6 hours while Microsoft 365 remained busy or
                    unreachable ({activeRun.scanned} scanned, {activeRun.staged} queued). Check
                    Storage connections and start again when ready.
                  </Callout>
                ) : null}

                {activeRun.state === "failed" && activeRun.reasonCode !== "BULK_STALLED" ? (
                  <Callout tone="danger" title="Folder run failed">
                    The background folder run stopped before finishing ({activeRun.scanned}{" "}
                    scanned, {activeRun.staged} queued). Start again when ready — orders already
                    up to date will be skipped.
                  </Callout>
                ) : null}

                {activeRun.state === "completed" ? (
                  <Callout tone="success" title="Folder run completed">
                    Scanned {activeRun.scanned}{" "}
                    {activeRun.scope === "open" ? "open " : ""}
                    {activeRun.scanned === 1 ? "order" : "orders"} and queued folder updates for{" "}
                    {activeRun.staged} {activeRun.staged === 1 ? "order" : "orders"}.
                  </Callout>
                ) : null}
              </div>
            ) : null}

            <RadioGroup
              legend="Orders to include"
              name="bulk-order-folders-scope"
              value={bulkScope}
              onValueChange={(val) => {
                if (val === "open" || val === "all") setBulkScope(val);
              }}
              variant="cards"
              options={[
                {
                  value: "open",
                  label: `Open orders (${eligibleOrders.open})`,
                  description:
                    "Active orders that have not reached a completed or cancelled status.",
                  disabled: isDirty || isRunActive || bulkBusy,
                },
                {
                  value: "all",
                  label: `All orders (${eligibleOrders.all})`,
                  description: "Every live order in the portal, including completed orders.",
                  disabled: isDirty || isRunActive || bulkBusy,
                },
              ]}
            />

            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="secondary"
                loading={bulkBusy}
                disabled={isDirty || isRunActive || selectedScopeCount === 0}
                onClick={() => setConfirmBulkOpen(true)}
              >
                Create folders for existing orders
              </Button>
              {selectedScopeCount === 0 && !isDirty && !isRunActive ? (
                <span className="text-xs text-muted">
                  No eligible orders in the selected scope.
                </span>
              ) : null}
            </div>
          </div>
        )}
      </Card>

      {/* Section 4: Folders your workflows create */}
      <Card
        as="section"
        title="Folders your workflows create"
        headingLevel={2}
        description="Read-only summary of phase document and audio folders from published workflows so you can keep default folder names consistent."
      >
        {workflowFoldersQuery.isLoading ? (
          <Skeleton lines={4} />
        ) : workflowFoldersQuery.isError &&
          safeError(workflowFoldersQuery.error)?.domainCode === "FORBIDDEN" ? (
          <Callout tone="info" title="Workflow summary requires workflow management access">
            Your role can manage storage order folders, and roles with workflow management access
            also see each published workflow&apos;s phase folder paths here.
          </Callout>
        ) : workflowFoldersQuery.isError ? (
          <ErrorState
            title="Could not load workflow folder summary"
            error={workflowFoldersQuery.error}
            onRetry={() => void workflowFoldersQuery.refetch()}
          />
        ) : !workflowFoldersQuery.data || workflowFoldersQuery.data.length === 0 ? (
          <EmptyState
            headingLevel={3}
            title="No published workflows yet"
            description="Published workflows and their phase document and audio folders will appear here."
          />
        ) : (
          <div className="ph-no-capture flex min-w-0 flex-col gap-5" data-clarity-mask="true">
            {workflowFoldersQuery.data.map((wf) => {
              const hasValidOrderAnchor = wf.hasOrderRef ?? wf.hasOrderToken;
              return (
                <div
                  key={wf.workflowPublicId}
                  className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-surface p-4 rp-forced-border"
                >
                  <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="text-base font-semibold break-words text-ink">{wf.name}</h3>
                      <p className="mt-0.5 text-xs break-words text-muted">
                        Order folder base:{" "}
                        {wf.storageFolderBase ? (
                          <code className="break-all text-ink">{wf.storageFolderBase}</code>
                        ) : (
                          <span>None</span>
                        )}
                      </p>
                    </div>
                    {!hasValidOrderAnchor ? (
                      <Badge tone="warning">Default folders skipped</Badge>
                    ) : null}
                  </div>

                  {!hasValidOrderAnchor ? (
                    <Callout tone="warning" title="No per-order folder in workflow path">
                      This workflow&apos;s storage folder has no <code>{"{order_ref}"}</code>{" "}
                      before <code>{"{phase}"}</code>, so default folders are not created for its
                      orders.
                    </Callout>
                  ) : null}

                  {wf.orderNameAnchorFallback ? (
                    <Callout tone="info" title="Customer-ID folder used for Microsoft 365 file sync">
                      This folder template uses the order name, so Microsoft 365 file sync uses{" "}
                      <code className="break-all text-ink">
                        {"customers/<customer ID>/orders/<order reference>"}
                      </code>{" "}
                      instead.
                    </Callout>
                  ) : null}

                  {wf.phases.length === 0 ? (
                    <p className="text-sm text-muted">No phases configured in this workflow.</p>
                  ) : (
                    <DataTable
                      caption={`Phase folders for ${wf.name}`}
                      columns={PHASE_COLUMNS}
                      rows={wf.phases}
                      rowKey={(row) => row.key}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* Section 5: Customer-ID order folders for existing orders (Increment 18 R21 + R31) */}
      <CustomerIdFolderSwitchCard />

      {/* Dialog: Add several at once */}
      <OrderFolderOutlineDialog
        open={outlineOpen}
        onOpenChange={setOutlineOpen}
        existingFolders={toTemplateNodes(draftFolders)}
        onApply={handleApplyOutline}
        returnFocusRef={outlineReturnFocusRef}
      />

      {/* Confirm removing a folder that has subfolders (masked inside portal — S2) */}
      <ConfirmDialog
        open={confirmRemove !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmRemove(null);
        }}
        destructive
        title={
          confirmRemove ? (
            <span className="ph-no-capture" data-clarity-mask="true">
              {`Remove "${confirmRemove.nodeLabel}" and ${confirmRemove.descendants} ${
                confirmRemove.descendants === 1 ? "subfolder" : "subfolders"
              }?`}
            </span>
          ) : (
            "Remove folder?"
          )
        }
        description={
          confirmRemove ? (
            <span className="ph-no-capture" data-clarity-mask="true">
              {`This removes "${confirmRemove.fullPath}" and ${confirmRemove.descendants} ${
                confirmRemove.descendants === 1 ? "subfolder" : "subfolders"
              } from the default template. Removing a folder here does not delete anything in Microsoft 365.`}
            </span>
          ) : undefined
        }
        confirmLabel="Remove folders"
        cancelLabel="Cancel"
        returnFocusRef={confirmRemoveReturnFocusRef}
        onConfirm={handleConfirmRemoveSubtree}
      />

      {/* Confirm discarding unsaved changes (returnFocusRef -> Add folder — L5) */}
      <ConfirmDialog
        open={confirmDiscardOpen}
        onOpenChange={setConfirmDiscardOpen}
        destructive
        title="Discard unsaved changes?"
        description="Your unsaved changes to default folders and extra destinations will be lost."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        returnFocusRef={discardReturnFocusRef}
        onConfirm={handleDiscardConfirmed}
      />

      {/* Confirm leaving the page with unsaved changes */}
      <ConfirmDialog
        open={pendingLeaveHref !== null}
        onOpenChange={(open) => {
          if (!open) setPendingLeaveHref(null);
        }}
        destructive
        title="Leave without saving?"
        description="You have unsaved changes to default order folders. Leaving this page will discard them."
        confirmLabel="Leave page"
        cancelLabel="Stay on page"
        onConfirm={() => {
          const dest = pendingLeaveHref;
          setPendingLeaveHref(null);
          if (dest) navigate(dest);
        }}
      />

      {/* Confirm starting bulk existing-orders folder creation */}
      <ConfirmDialog
        open={confirmBulkOpen}
        onOpenChange={setConfirmBulkOpen}
        title={
          bulkScope === "open"
            ? `Create default folders for ${eligibleOrders.open} open ${
                eligibleOrders.open === 1 ? "order" : "orders"
              }?`
            : `Create default folders for all ${eligibleOrders.all} ${
                eligibleOrders.all === 1 ? "order" : "orders"
              }?`
        }
        description="Orders whose folders already match the saved template are skipped without calling Microsoft 365. Continue to verify your identity and start the background run."
        confirmLabel="Start folder run"
        cancelLabel="Cancel"
        onConfirm={handleConfirmBulkStart}
      />
    </div>
  );
}
