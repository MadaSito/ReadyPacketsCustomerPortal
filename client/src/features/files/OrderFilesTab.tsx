import { useEffect, useRef, useState } from "react";
import { Download, FileText, History, Lock, MoreHorizontal, Trash2, Unlock } from "lucide-react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearch } from "wouter";
import type { inferRouterOutputs } from "@trpc/server";
import type { FileRecord, UploadIntent } from "@server/modules/files/index";
import type { AppRouter } from "@server/trpc/root";
import { orderDocumentEditHref } from "@/lib/docconvert";
import { apiUrl } from "@/lib/runtime";
import { sessionFetch } from "@/lib/sessionTransport";
import { errorMessage, useTRPC, useTRPCClient } from "@/lib/trpc";
import {
  Badge, Button, Callout, Card, Checkbox, ConfirmDialog, DataTable, DateTime, Dialog, DropdownMenu,
  EmptyState, Field, IconButton, LoadMore, Section, Select, useToast,
} from "@/ui";
import {
  CustomerFileRemoveDialog,
  EARLIER_SUBMISSION_HINT,
  FILE_REMOVED_ANNOUNCEMENT,
  LOCKED_FILE_HINT,
} from "./CustomerFileRemoveDialog";
import { FileAudioDialog } from "./FileAudioDialog";
import { categoryLabels, FileUploadPanel, type UploadedFileSummary } from "./FileUploadPanel";
import { OrderArchiveAction, PhaseArchiveAction } from "./archives/ArchiveAction";
import { PhaseUploadPanel } from "./PhaseFiles";
import { formatBytes } from "./format";
import { saveFileBlob } from "./fileDownload";
import { audioFileExtensions } from "./recordingDevice";

type Props = { orderId: string; area: "customer" | "console" };
type LibraryFileRecord = inferRouterOutputs<AppRouter>["files"]["list"]["items"][number];
type FileAction = { file: LibraryFileRecord; kind: "remove" | "restore" | "visibility" };

const ORDER_FILE_LIBRARY_LIMIT = 100;
const MAX_AUTO_UPLOAD_PAGES = 10;

const rowVisibilityLabels = {
  customer_visible: "Visible to customer",
  staff_only: "Staff only",
} as const;

const descriptions = {
  remove: "This version will stop being available to order readers. Staff may restore it until the retention window closes.",
  restore: "This version will become available again according to its existing visibility.",
  visibility: "Access will change immediately and previously issued download tickets will be invalidated.",
};
const intentChoices = [
  { value: "document", label: "Upload documents" },
  { value: "recording", label: "Record audio" },
  { value: "prerecorded_audio", label: "Upload prerecorded audio" },
] satisfies Array<{ value: UploadIntent; label: string }>;

export default function OrderFilesTab({ orderId, area }: Props) {
  const consoleArea = area === "console";
  const trpc = useTRPC();
  const api = useTRPCClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [versions, setVersions] = useState(false);
  const [trash, setTrash] = useState(false);
  const [replacement, setReplacement] = useState<LibraryFileRecord | null>(null);
  const [action, setAction] = useState<FileAction | null>(null);
  const [customerRemoveTarget, setCustomerRemoveTarget] = useState<LibraryFileRecord | null>(null);
  const [customerRemoveError, setCustomerRemoveError] = useState<string | null>(null);
  const [removedAnnouncement, setRemovedAnnouncement] = useState("");
  const removeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const removeReturnFocusRef = useRef<HTMLElement | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const search = useSearch();
  const params = new URLSearchParams(search);
  const requestedSlot = params.get("slot") ?? "";
  const [slotSelection, setSlotSelection] = useState<{ search: string; key: string } | null>(null);
  const panelHeading = useRef<HTMLSpanElement>(null);
  const librarySectionRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState<FileRecord | null>(null);
  const [showVersionConfirm, setShowVersionConfirm] = useState<LibraryFileRecord | null>(null);
  const [historyTarget, setHistoryTarget] = useState<LibraryFileRecord | null>(null);
  const [lockConfirm, setLockConfirm] = useState<
    | { kind: "unlock_file"; file: LibraryFileRecord }
    | { kind: "lock_phase"; phaseKey: string; phaseLabel: string }
    | { kind: "unlock_phase"; phaseKey: string; phaseLabel: string }
    | null
  >(null);
  const lockConfirmReturnFocusRef = useRef<HTMLElement | null>(null);
  const [uploadPhaseKey, setUploadPhaseKey] = useState("");
  const [archivePhaseKey, setArchivePhaseKey] = useState("");
  const [intent, setIntent] = useState<UploadIntent>("document");
  const [recentUploads, setRecentUploads] = useState<{ orderId: string; files: UploadedFileSummary[] } | null>(null);
  const listInput = {
    orderId,
    limit: ORDER_FILE_LIBRARY_LIMIT,
    ...(versions ? { includeVersions: true } : {}),
    ...(consoleArea && trash ? { includeDeleted: true } : {}),
  };
  const list = useInfiniteQuery(trpc.files.list.infiniteQueryOptions(
    listInput,
    { getNextPageParam: (page) => page.nextCursor, retry: false,
      refetchInterval: (query) => query.state.data?.pages.some((page) => page.items.some((file) => file.conversionState === "converting")) ? 5000 : false },
  ));
  const visibility = useMutation(trpc.files.setVisibility.mutationOptions());
  const setCustomerVersionMut = useMutation({
    mutationFn: (input: { orderPublicId: string; filePublicId: string; expectedVersion: number | null; makeVisible?: true }) =>
      api.files.setCustomerVersion.mutate(input),
  });
  const remove = useMutation(trpc.files.remove.mutationOptions());
  const restore = useMutation(trpc.files.restore.mutationOptions());
  const lockFileMut = useMutation({
    mutationFn: (input: { orderPublicId: string; filePublicId: string }) => api.files.lock.mutate(input),
  });
  const unlockFileMut = useMutation({
    mutationFn: (input: { orderPublicId: string; filePublicId: string }) => api.files.unlock.mutate(input),
  });
  const lockPhaseMut = useMutation({
    mutationFn: (input: { orderPublicId: string; stageKey: string }) => api.files.lockPhase.mutate(input),
  });
  const unlockPhaseMut = useMutation({
    mutationFn: (input: { orderPublicId: string; stageKey: string }) => api.files.unlockPhase.mutate(input),
  });
  const historyQuery = useQuery({
    queryKey: ["files.history", orderId, historyTarget?.publicId ?? null],
    queryFn: () => api.files.history.query({ orderPublicId: orderId, filePublicId: historyTarget!.publicId }),
    enabled: consoleArea && !!historyTarget,
    retry: false,
  });
  const loadedRows = list.data?.pages.flatMap((page) => page.items) ?? [];
  const first = list.data?.pages[0];
  const phases = first?.phases ?? [];
  const uploadedHere = recentUploads?.orderId === orderId ? recentUploads.files : [];
  const recentIds = new Set(uploadedHere.flatMap((item) => item.publicId ? [item.publicId] : []));
  const loadedIds = new Set(loadedRows.map((file) => file.publicId));
  const missingUploadedOnLoadedPages = [...recentIds].some((id) => !loadedIds.has(id));
  const loadedPageCount = list.data?.pages.length ?? 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = list;
  useEffect(() => {
    if (missingUploadedOnLoadedPages && hasNextPage && !isFetchingNextPage && loadedPageCount > 0 && loadedPageCount < MAX_AUTO_UPLOAD_PAGES) {
      void fetchNextPage();
    }
  }, [missingUploadedOnLoadedPages, hasNextPage, isFetchingNextPage, loadedPageCount, fetchNextPage]);
  const fallbackUploadedRows = list.data && !list.isError ? uploadedHere.flatMap(({ record }) => {
    if (!record || loadedIds.has(record.publicId)) return [];
    if (!consoleArea && record.visibility !== "customer_visible") return [];
    if (record.deletedAt && !(consoleArea && trash)) return [];
    if (record.supersededAt && !versions) return [];
    const fallbackGroupStage = record.groupStageKey ?? record.stageKey ?? first?.currentStageKey ?? null;
    const fallbackPhaseLabel = (fallbackGroupStage ? phases.find((phase) => phase.key === fallbackGroupStage)?.label : undefined) ?? "No phase";
    return [{
      ...record,
      groupStageKey: fallbackGroupStage,
      phaseLabel: fallbackPhaseLabel,
      uploadedByTeam: consoleArea,
      uploadedByLabel: consoleArea ? "Team" : "You",
      canRemove: false,
      removeBlockedReason: null,
      removedByCustomer: false,
      locked: false,
      lockSource: null,
      lockLabel: null,
      lockedAt: null,
      canLock: false,
      canUnlock: false,
    }];
  }) : [];
  const rows = fallbackUploadedRows.length ? [...loadedRows, ...fallbackUploadedRows] : loadedRows;
  const sortedRows = [...rows].sort((a, b) => a.logicalPublicId.localeCompare(b.logicalPublicId) || b.version - a.version);
  const uploadPhase = phases.find((phase) => phase.key === (uploadPhaseKey || first?.currentStageKey)) ?? phases.at(-1);
  const rowPhaseKeys = new Set(rows.flatMap((file) => {
    const key = file.groupStageKey ?? file.stageKey;
    return key ? [key] : [];
  }));
  const archivePhases = phases.filter((phase) => rowPhaseKeys.has(phase.key));
  const selectedArchivePhase = archivePhases.find((phase) => phase.key === archivePhaseKey) ?? archivePhases[0] ?? null;
  const policy = first?.uploadPolicy;
  const slots = first?.uploadSlots;
  const uploadSlots = slots?.slots.filter((slot) => slot.acceptsUpload !== false) ?? [];
  const activeSlot = slotSelection?.search === search ? slotSelection.key : requestedSlot;
  const chosenSlot = uploadSlots.find((slot) => slot.key === activeSlot);
  const routedSlot = !!chosenSlot && requestedSlot === chosenSlot.key && slotSelection?.search !== search;
  const launchRecording = routedSlot && params.get("mode") === "record" && first?.audio?.enabled === true &&
    chosenSlot.kind === "audio" && chosenSlot.capture !== "upload" && audioFileExtensions.some((ext) =>
      policy?.extensions.includes(ext) && (!chosenSlot.allowedTypes.length || chosenSlot.allowedTypes.includes(ext)));
  useEffect(() => {
    if (routedSlot && !launchRecording) panelHeading.current?.focus();
  }, [routedSlot, launchRecording, requestedSlot]);
  const replacementSlot = replacement?.slotKey && slots?.statusKey === replacement.statusKey
    ? slots?.slots.find((slot) => slot.key === replacement.slotKey) : undefined;
  const canChange = first?.canUpload === true;
  const recentNames = new Set(uploadedHere.map((item) => item.displayName));
  const isRecentlyUploaded = (file: FileRecord) =>
    recentIds.size > 0 ? recentIds.has(file.publicId) : recentNames.has(file.displayName);

  function handleUploaded(files: UploadedFileSummary[]) {
    setRecentUploads({ orderId, files });
    if (replacement) setReplacement(null);
  }

  function openCustomerRemove(file: LibraryFileRecord, trigger: HTMLButtonElement) {
    removeTriggerRef.current = trigger;
    removeReturnFocusRef.current = trigger;
    setCustomerRemoveError(null);
    setRemovedAnnouncement("");
    setCustomerRemoveTarget(file);
  }

  function focusUploadedRow(target: UploadedFileSummary) {
    const container = librarySectionRef.current;
    if (!container) return;
    const rowsInDom = Array.from(container.querySelectorAll<HTMLElement>("[data-file-row]"));
    const matching = rowsInDom.filter((el) =>
      target.publicId
        ? el.getAttribute("data-file-row") === target.publicId
        : el.getAttribute("data-file-name") === target.displayName,
    );
    const preferred = matching.find((el) => el.getClientRects().length > 0) ?? matching[0] ?? container;
    const prefersReducedMotion = typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    preferred.scrollIntoView?.({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "center" });
    preferred.focus({ preventScroll: true });
  }

  const reload = async () => {
    const invalidations: Promise<unknown>[] = [
      queryClient.invalidateQueries({ queryKey: trpc.files.list.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.orders.requirements.forOrder.queryKey({ orderId }) }),
    ];
    const filesTrpc = trpc.files as Partial<typeof trpc.files>;
    const ordersTrpc = trpc.orders as Partial<typeof trpc.orders>;
    if (filesTrpc.phasePolicy?.pathKey) invalidations.push(queryClient.invalidateQueries({ queryKey: filesTrpc.phasePolicy.pathKey() }));
    if (filesTrpc.teamFiles?.pathKey) invalidations.push(queryClient.invalidateQueries({ queryKey: filesTrpc.teamFiles.pathKey() }));
    if (ordersTrpc.stages?.workspace?.queryKey) {
      invalidations.push(queryClient.invalidateQueries({ queryKey: ordersTrpc.stages.workspace.queryKey({ orderId }) }));
    }
    await Promise.all([...invalidations, list.refetch()]);
  };

  async function readBlob(file: FileRecord, signal?: AbortSignal) {
    // Keep the one-time bearer ticket out of the client query/mutation caches.
    const { ticket } = await api.files.issueDownloadTicket.mutate({ fileId: file.publicId });
    const response = await sessionFetch(apiUrl("/api/files/download"), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket }), cache: "no-store", signal,
    });
    if (!response.ok || !/^attachment[;\s]/iu.test(response.headers.get("content-disposition") ?? "")) return null;
    return response.blob();
  }

  async function download(file: FileRecord) {
    if (downloading) return;
    setDownloading(file.publicId);
    try {
      const blob = await readBlob(file);
      if (!blob) {
        toast.show({ title: "Download not available", description: "The request could not be authorized or completed. Refresh this order and try again.", tone: "danger" });
        return;
      }
      if (blob.size !== file.size) {
        toast.show({ title: "Incomplete download", description: "The server did not return the expected file size.", tone: "danger" });
        return;
      }
      saveFileBlob(blob, file.displayName);
    } catch (error) {
      toast.show({ title: "Download not available", description: errorMessage(error, "The download could not be completed."), tone: "danger" });
    } finally {
      setDownloading(null);
    }
  }

  async function perform() {
    if (!action) return;
    const { file, kind } = action;
    try {
      if (kind === "visibility") {
        const nextVisibility = file.visibility === "staff_only" ? "customer_visible" : "staff_only";
        await visibility.mutateAsync({ fileId: file.publicId, visibility: nextVisibility });
        setRecentUploads((prior) => prior && prior.orderId === orderId ? {
          orderId,
          files: prior.files.map((item) => item.publicId === file.publicId && item.record
            ? { ...item, record: { ...item.record, visibility: nextVisibility } }
            : item),
        } : prior);
      } else if (kind === "remove") {
        await remove.mutateAsync({ fileId: file.publicId });
        setRecentUploads((prior) => prior && prior.orderId === orderId ? {
          orderId,
          files: prior.files.filter((item) => item.publicId !== file.publicId),
        } : prior);
      } else await restore.mutateAsync({ fileId: file.publicId });
      await reload();
      toast.show({ tone: "success", title: kind === "visibility" ? "Visibility updated" : kind === "remove" ? "Moved to trash" : "File restored" });
    } catch (error) {
      toast.show({ tone: "danger", title: "File change not confirmed", description: errorMessage(error, "Reload the order before trying again.") });
      throw error;
    }
  }

  function fileTable(items: LibraryFileRecord[], caption: string) {
    return <DataTable<LibraryFileRecord>
              caption={caption}
              stackBelow="container-1120px"
              rowKey={(file) => file.publicId}
              rows={list.isPending ? undefined : items} loading={list.isPending} error={list.error} onRetry={() => { void list.refetch(); }}
              empty={<EmptyState icon={FileText} title="No files to show" description="Uploaded documents and deliverables will appear here when you have access to them." headingLevel={3} />}
              columns={[
                { key: "name", header: "File name", primary: true, className: "min-w-36 px-3", cell: (file) => <div
                  className="min-w-0 @[70rem]:max-w-48 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-action"
                  tabIndex={-1}
                  data-file-row={file.publicId}
                  data-file-name={file.displayName}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="block min-w-0 max-w-full break-words [overflow-wrap:anywhere] font-medium text-ink">{file.displayName}</span>
                    {isRecentlyUploaded(file) ? <Badge tone="success">Just uploaded</Badge> : null}
                    {consoleArea && file.isCustomerVersion === true ? (
                      <Badge tone="info">Shown to customer</Badge>
                    ) : null}
                    {consoleArea && file.deletedAt && file.removedByCustomer ? (
                      <Badge tone="neutral">Removed by customer</Badge>
                    ) : null}
                    {file.locked && file.lockLabel ? (
                      <Badge tone="warning">{file.lockLabel}</Badge>
                    ) : null}
                  </div>
                  <span className="text-sm text-muted">{file.extension.toUpperCase()} · {formatBytes(file.size)}</span>
                  {!consoleArea && !file.deletedAt && !file.canRemove && file.removeBlockedReason === "earlier_submission" ? (
                    <span className="block text-xs text-muted">{EARLIER_SUBMISSION_HINT}</span>
                  ) : null}
                  {!consoleArea && !file.deletedAt && !file.canRemove && file.removeBlockedReason === "locked" ? (
                    <span className="block text-xs text-muted">{LOCKED_FILE_HINT}</span>
                  ) : null}
                  {file.conversionState ? <span className="block text-sm text-body">
                    {file.conversionState === "converting" ? "Re-encoding to WebM/Opus. Original kept." : file.conversionState === "converted" ? "Original audio. WebM/Opus copy available." :
                      file.conversionReason === "AUDIO_CONVERSION_DISABLED" ? "Re-encoding is off. Original kept." :
                        file.conversionReason === "AUDIO_CONVERSION_UNAVAILABLE" ? "Re-encoding unavailable. Original kept." : "Re-encoding failed. Original kept."}
                  </span> : null}
                  {file.derivedFromPublicId ? <span className="block text-sm text-body">WebM/Opus audio</span> : null}
                </div> },
                { key: "phase", header: "Phase", className: "min-w-24 px-2.5", cell: (file) => (
                  <span className="block min-w-0 @[70rem]:max-w-36 break-words">{file.phaseLabel ?? "No phase"}</span>
                ) },
                { key: "uploadedBy", header: "Uploaded by", className: "min-w-24 px-2.5", cell: (file) => (
                  <span className="block min-w-0 @[70rem]:max-w-28 break-words">{file.uploadedByLabel ?? "Not recorded"}</span>
                ) },
                { key: "category", header: "Category", className: "min-w-24 px-2.5", cell: (file) => <div className="min-w-0 @[70rem]:max-w-28">
                  <span className="break-words">{categoryLabels[file.category]}</span>
                  {file.statusKey ? <span className="block break-words text-sm text-muted">Status: {file.statusKey.replace(/[_-]/gu, " ")}</span> : null}
                  {file.slotKey ? <span className="block break-words text-sm text-muted">Slot: {slots?.slots.find((slot) => slot.key === file.slotKey)?.label ?? file.slotKey.replace(/[_-]/gu, " ")}</span> : null}
                </div> },
                { key: "visibility", header: "Visibility", className: "whitespace-nowrap px-2.5", cell: (file) => <Badge tone={file.visibility === "staff_only" ? "warning" : "neutral"}>{rowVisibilityLabels[file.visibility]}</Badge> },
                { key: "version", header: "Version", className: "whitespace-nowrap px-2.5", cell: (file) => <span className="whitespace-nowrap tabular-nums">v{file.version}{file.deletedAt ? " · Trash" : file.supersededAt ? " · Previous" : ""}</span> },
                { key: "created", header: "Uploaded", className: "whitespace-nowrap px-2.5", cell: (file) => <span className="whitespace-nowrap"><DateTime value={file.createdAt} format="date" /></span> },
              ]}
              rowActions={(file) => {
                const canReplace = canChange && !file.locked && !!policy?.extensions.length && !file.deletedAt && !file.supersededAt && !file.derivedFromPublicId &&
                  (!first?.stageUploadsRequired || !!file.stageKey) &&
                  (consoleArea || (file.category !== "deliverable" && file.uploadedByTeam !== true)) &&
                  (!file.slotKey || (!!slots?.slots.some((slot) => slot.key === file.slotKey) && file.statusKey === slots?.statusKey));
                const staffActions = consoleArea && canChange && !file.derivedFromPublicId;
                const staffMutate = staffActions && !file.locked;
                const menuItems = [
                  ...(canReplace ? [{ label: "Upload new version", onSelect: () => setReplacement(file) }] : []),
                  ...(consoleArea && file.canLock ? [{
                    label: "Lock file",
                    onSelect: () => {
                      void (async () => {
                        try {
                          await lockFileMut.mutateAsync({ orderPublicId: orderId, filePublicId: file.publicId });
                          await reload();
                          toast.show({ tone: "success", title: "File locked" });
                        } catch (error) {
                          toast.show({ tone: "danger", title: "Could not lock file", description: errorMessage(error, "Try again.") });
                        }
                      })();
                    },
                  }] : []),
                  ...(consoleArea && file.canUnlock ? [{
                    label: "Unlock file",
                    onSelect: () => {
                      lockConfirmReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                      setLockConfirm({ kind: "unlock_file", file });
                    },
                  }] : []),
                  ...(consoleArea ? [{ label: "File history", onSelect: () => setHistoryTarget(file) }] : []),
                  ...(staffMutate && !file.deletedAt ? [
                    { label: "Move to trash", destructive: true, onSelect: () => setAction({ file, kind: "remove" }) },
                  ] : []),
                  ...(staffMutate && file.deletedAt ? [{ label: "Restore file", onSelect: () => setAction({ file, kind: "restore" }) }] : []),
                ];
                return <div className="flex flex-wrap items-center gap-1">
                  {!file.deletedAt ? <Button size="sm" variant="secondary" leadingIcon={<Download aria-hidden />} aria-disabled={!!downloading || undefined}
                    loading={downloading === file.publicId} onClick={() => { void download(file); }} aria-label={`Download ${file.displayName}`}>Download</Button> : null}
                  {!file.deletedAt && !file.supersededAt && file.contentType.startsWith("audio/") ?
                    <Button size="sm" variant="secondary" onClick={() => setPlaying(file)} aria-label={`Listen to ${file.displayName}`}>Listen</Button> : null}
                  {!file.deletedAt && !file.supersededAt && !file.locked && file.extension === "docx" ? <Button asChild size="sm" variant="secondary">
                    <Link href={orderDocumentEditHref(orderId, file.publicId, { area })}>Edit document<span className="sr-only">: {file.displayName}</span></Link>
                  </Button> : null}
                  {!consoleArea && !file.deletedAt && !file.locked && file.canRemove === true ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      leadingIcon={<Trash2 aria-hidden />}
                      aria-label={`Remove ${file.displayName}`}
                      onClick={(event) => {
                        openCustomerRemove(file, event.currentTarget);
                      }}
                    >
                      Remove
                    </Button>
                  ) : null}
                  {staffMutate && !file.deletedAt ? (
                    <Button size="sm" variant="secondary" onClick={() => setAction({ file, kind: "visibility" })}>
                      {file.visibility === "staff_only" ? "Show to customer" : "Hide from customer"}
                      <span className="sr-only">: {file.displayName}</span>
                    </Button>
                  ) : null}
                  {staffMutate && !file.deletedAt && !file.slotKey && file.isCustomerVersion === false ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={setCustomerVersionMut.isPending && setCustomerVersionMut.variables?.filePublicId === file.publicId}
                      onClick={() => {
                        if (file.visibility === "staff_only") {
                          setShowVersionConfirm(file);
                          return;
                        }
                        void (async () => {
                          try {
                            await setCustomerVersionMut.mutateAsync({
                              orderPublicId: orderId,
                              filePublicId: file.publicId,
                              expectedVersion: file.customerVersionLock ?? null,
                            });
                            await reload();
                            toast.show({ tone: "success", title: "Customer version updated" });
                          } catch (error) {
                            toast.show({
                              tone: "danger",
                              title: "Could not change customer version",
                              description: errorMessage(error, "Reload the order before trying again."),
                            });
                          }
                        })();
                      }}
                    >
                      Show this version to the customer
                      <span className="sr-only">: {file.displayName} v{file.version}</span>
                    </Button>
                  ) : null}
                  {menuItems.length > 0 ? <DropdownMenu
                    trigger={<IconButton variant="ghost" label={`Actions for ${file.displayName}`} icon={<MoreHorizontal aria-hidden />} />}
                    items={menuItems}
                  /> : null}
                </div>;
              }}
            />;
  }

  return (
    <Section id="order-files" title="Order files" description="View order documents, supporting evidence, and deliverables. Downloads are limited to your current access.">
      <div className="grid min-w-0 gap-5">
        {canChange && policy ? <Card title={<span tabIndex={-1} ref={panelHeading}>
          {chosenSlot?.label ?? (consoleArea ? "Add an order file" : "Upload supporting files")}
        </span>} headingLevel={3}
          description={consoleArea ? "Staff may add deliverables and choose who can see them." : "Add documents requested by your ReadyPackets team."}>
          <div className="grid min-w-0 gap-4">
            {uploadSlots.length ? <Field label="Upload to" hint="Choose a workflow requirement or add a file to a phase.">
              <Select value={chosenSlot?.key ?? ""} onChange={(event) => setSlotSelection({ search, key: event.target.value })}
                options={[{ value: "", label: first.stageUploadsRequired ? "Phase files" : "General order files" },
                  ...uploadSlots.map((slot) => ({ value: slot.key, label: slot.label }))]} />
            </Field> : null}
            {first.stageUploadsRequired && chosenSlot && !first.currentStageKey
              ? <p className="text-sm text-body">No current phase is available for this requirement.</p>
              : first.stageUploadsRequired && !chosenSlot ? uploadPhase ? <>
              <Field label="Upload phase">
                <Select value={uploadPhase.key} onChange={(event) => setUploadPhaseKey(event.target.value)}
                  options={phases.map((phase) => ({ value: phase.key, label: phase.label }))} />
              </Field>
              <Field label="Upload action">
                <Select value={intent} onChange={(event) => setIntent(event.target.value as UploadIntent)} options={intentChoices} />
              </Field>
              <PhaseUploadPanel key={`${uploadPhase.key}:${intent}`} orderId={orderId} stageKey={uploadPhase.key}
                intent={intent} staff={consoleArea} onUploaded={handleUploaded} onChanged={reload} />
            </> : <p className="text-sm text-body">No phase currently accepts files.</p> :
              <FileUploadPanel key={`${slots?.statusKey ?? ""}:${chosenSlot?.key ?? ""}:${launchRecording ? "record" : "files"}`}
                orderId={orderId} staff={consoleArea} policy={policy}
                slot={chosenSlot && slots ? { ...chosenSlot, statusKey: slots.statusKey } : undefined}
                phase={first.stageUploadsRequired && chosenSlot && first.currentStageKey ? { key: first.currentStageKey } : undefined}
                audio={first.audio} launchRecording={launchRecording} onUploaded={handleUploaded} onChanged={reload} />}
          </div>
        </Card> : first ? <Callout tone="info" title="File changes unavailable">
          Your access or the order’s current state does not allow file changes.
        </Callout> : null}
        {uploadedHere.length > 0 ? (
          <Callout tone="success" title="Uploaded — now in File library" live="polite">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {uploadedHere.length === 1
                  ? `${uploadedHere[0]!.displayName} has been saved to this order.`
                  : `${uploadedHere.length} files (${uploadedHere.map((item) => item.displayName).join(", ")}) have been saved to this order.`}
              </span>
              <a
                href="#order-file-library"
                className="font-semibold text-action underline underline-offset-2"
                onClick={(event) => {
                  event.preventDefault();
                  focusUploadedRow(uploadedHere[0]!);
                }}
              >
                {uploadedHere.length === 1
                  ? `View ${uploadedHere[0]!.displayName} in File library`
                  : "View uploaded files in File library"}
              </a>
            </div>
          </Callout>
        ) : null}
        <div id="order-file-library" ref={librarySectionRef} tabIndex={-1} className="min-w-0 rounded-[var(--radius-card)] focus:outline-none focus-visible:ring-2 focus-visible:ring-action">
          <p role="status" aria-live="polite" className="sr-only">{removedAnnouncement}</p>
          <Card title="File library" headingLevel={3} description="Current versions appear by default. Include previous versions to see file history."
            actions={consoleArea && first?.canArchiveOrder ? <OrderArchiveAction orderId={orderId} /> : undefined}>
            <div className="grid min-w-0 gap-3">
              {customerRemoveError ? (
                <Callout tone="warning" live="polite" title="Could not remove file">
                  {customerRemoveError}
                </Callout>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap gap-x-6 gap-y-3">
                  <Checkbox label="Include previous versions" checked={versions} onCheckedChange={setVersions} />
                  {consoleArea ? <Checkbox label="Include trash" checked={trash} onCheckedChange={setTrash} /> : null}
                </div>
                {selectedArchivePhase && !list.isError ? (
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {archivePhases.length > 1 ? (
                      <div className="min-w-0 max-w-full sm:w-64">
                        <Select
                          aria-label="Phase for ZIP download"
                          value={selectedArchivePhase.key}
                          onChange={(event) => setArchivePhaseKey(event.target.value)}
                          options={archivePhases.map((phase) => ({ value: phase.key, label: phase.label }))}
                        />
                      </div>
                    ) : null}
                    <PhaseArchiveAction orderId={orderId} stageKey={selectedArchivePhase.key} phaseName={selectedArchivePhase.label} />
                    {consoleArea && first?.canLockPhase ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="min-h-11"
                        leadingIcon={<Lock aria-hidden />}
                        loading={lockPhaseMut.isPending}
                        onClick={(event) => {
                          lockConfirmReturnFocusRef.current = event.currentTarget;
                          setLockConfirm({ kind: "lock_phase", phaseKey: selectedArchivePhase.key, phaseLabel: selectedArchivePhase.label });
                        }}
                      >
                        Lock all in phase
                      </Button>
                    ) : null}
                    {consoleArea && first?.canUnlockPhase ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="min-h-11"
                        leadingIcon={<Unlock aria-hidden />}
                        loading={unlockPhaseMut.isPending}
                        onClick={(event) => {
                          lockConfirmReturnFocusRef.current = event.currentTarget;
                          setLockConfirm({ kind: "unlock_phase", phaseKey: selectedArchivePhase.key, phaseLabel: selectedArchivePhase.label });
                        }}
                      >
                        Unlock all in phase
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {consoleArea ? (
                <p className="text-xs text-muted">
                  Files lock automatically when a phase is submitted. Files added later to a submitted phase, or phases submitted before file locking was enabled, are not locked automatically; use Lock all in phase when needed.
                </p>
              ) : null}
              {fileTable(sortedRows, "Files for this order")}
              <LoadMore hasMore={list.hasNextPage} loading={list.isFetchingNextPage} onLoadMore={() => { void list.fetchNextPage(); }}
                summary={rows.length ? `Showing ${rows.length} ${rows.length === 1 ? "file" : "files"}` : undefined} />
            </div>
          </Card>
        </div>
      </div>
      <Dialog title="Upload a new version" description={replacement ? `Choose a replacement for ${replacement.displayName}. Earlier versions remain in file history.` : undefined}
        open={!!replacement} onOpenChange={(open) => { if (!open) setReplacement(null); }}>
        {replacement && policy && (!first?.stageUploadsRequired || replacement.stageKey)
          ? <FileUploadPanel key={replacement.publicId} orderId={orderId} staff={consoleArea} policy={policy} onUploaded={handleUploaded} onChanged={reload}
          audio={first?.audio} slot={replacementSlot && slots ? { ...replacementSlot, statusKey: slots.statusKey } : undefined}
          phase={replacement.stageKey ? { key: replacement.stageKey,
            intent: replacementSlot ? undefined : replacement.contentType.startsWith("audio/") ? "prerecorded_audio" : "document" } : undefined}
          replace={{
            id: replacement.publicId,
            category: replacement.category,
            visibility: replacement.visibility,
            customerVersionLock: replacement.customerVersionLock ?? null,
            canChangeCustomerVersion: consoleArea && !replacement.slotKey && replacement.visibility !== "staff_only",
          }} /> : null}
      </Dialog>
      <FileAudioDialog orderId={orderId} file={playing} onClose={() => setPlaying(null)} />
      {consoleArea ? (
        <Dialog
          title="File history"
          description={historyTarget ? historyTarget.displayName : undefined}
          open={!!historyTarget}
          onOpenChange={(open) => { if (!open) setHistoryTarget(null); }}
        >
          {historyQuery.isPending ? (
            <p className="text-sm text-muted">Loading file history...</p>
          ) : historyQuery.isError ? (
            <Callout tone="danger" title="Could not load file history">
              {errorMessage(historyQuery.error, "Reload and try again.")}
            </Callout>
          ) : historyQuery.data ? (
            <div className="grid gap-4 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <History className="h-4 w-4 text-muted" aria-hidden />
                <span className="font-medium text-ink">Lock status:</span>
                {historyQuery.data.lockLabel ? (
                  <Badge tone="warning">{historyQuery.data.lockLabel}</Badge>
                ) : (
                  <Badge tone="neutral">Unlocked</Badge>
                )}
              </div>
              <div>
                <h4 className="mb-1 font-medium text-ink">Versions ({historyQuery.data.versions.length})</h4>
                <ul className="grid gap-1 text-muted">
                  {historyQuery.data.versions.map((v) => (
                    <li key={v.filePublicId}>
                      v{v.version} · {formatBytes(v.byteSize)} · {v.uploadedByLabel} · {rowVisibilityLabels[v.visibility]}
                      {v.deletedAt ? " · Trash" : v.supersededAt ? " · Previous" : " · Current"}
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <h4 className="mb-1 font-medium text-ink">Changes ({historyQuery.data.events.length})</h4>
                <p className="mb-2 text-xs text-muted">
                  Event history is limited by the workspace&apos;s audit retention window.
                </p>
                {historyQuery.data.hasMore ? (
                  <p className="mb-2 text-xs font-medium text-ink">Showing the latest 100 changes</p>
                ) : null}
                {historyQuery.data.events.length === 0 ? (
                  <p className="text-muted">No recorded changes yet.</p>
                ) : (
                  <ul className="grid gap-1 text-muted">
                    {historyQuery.data.events.map((ev, idx) => (
                      <li key={`${ev.occurredAt}-${ev.label}-${idx}`}>
                        <span className="font-medium text-ink">{ev.label}</span> · {ev.actorLabel} · <DateTime value={ev.occurredAt} format="datetime" />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : null}
        </Dialog>
      ) : null}
      <ConfirmDialog
        open={!!lockConfirm}
        onOpenChange={(open) => {
          if (!open) {
            setLockConfirm(null);
            const target = lockConfirmReturnFocusRef.current;
            lockConfirmReturnFocusRef.current = null;
            queueMicrotask(() => target?.focus());
          }
        }}
        title={
          lockConfirm?.kind === "unlock_file"
            ? "Unlock file?"
            : lockConfirm?.kind === "lock_phase"
              ? `Lock all files in ${lockConfirm.phaseLabel}?`
              : lockConfirm?.kind === "unlock_phase"
                ? `Unlock all files in ${lockConfirm.phaseLabel}?`
                : ""
        }
        description={
          lockConfirm?.kind === "unlock_file"
            ? `Unlocking lets team members change this file again. Customer permissions continue to follow the phase rules as before. File: ${lockConfirm.file.displayName}`
            : lockConfirm?.kind === "lock_phase"
              ? `Locking stops both customers and team members from changing, replacing, or deleting files in ${lockConfirm.phaseLabel} until an administrator unlocks them.`
              : lockConfirm?.kind === "unlock_phase"
                ? `Unlocking lets team members change locked files in ${lockConfirm.phaseLabel} again. Customer permissions continue to follow the phase rules as before.`
                : undefined
        }
        confirmLabel={
          lockConfirm?.kind === "unlock_file"
            ? "Unlock file"
            : lockConfirm?.kind === "lock_phase"
              ? "Lock all in phase"
              : "Unlock all in phase"
        }
        onConfirm={async () => {
          const pending = lockConfirm;
          if (!pending) return;
          try {
            if (pending.kind === "unlock_file") {
              await unlockFileMut.mutateAsync({ orderPublicId: orderId, filePublicId: pending.file.publicId });
              await reload();
              toast.show({ tone: "success", title: "File unlocked" });
            } else if (pending.kind === "lock_phase") {
              const res = await lockPhaseMut.mutateAsync({ orderPublicId: orderId, stageKey: pending.phaseKey });
              await reload();
              toast.show({
                tone: "success",
                title: `Locked files in ${pending.phaseLabel}`,
                description: `${res.lockedCount + res.promotedCount} updated.${res.capped ? " First batch processed; run again for remaining files." : ""}`,
              });
            } else {
              const res = await unlockPhaseMut.mutateAsync({ orderPublicId: orderId, stageKey: pending.phaseKey });
              await reload();
              toast.show({
                tone: "success",
                title: `Unlocked files in ${pending.phaseLabel}`,
                description: `${res.unlockedCount} unlocked.${res.capped ? " First batch processed; run again for remaining files." : ""}`,
              });
            }
          } catch (error) {
            toast.show({
              tone: "danger",
              title: pending.kind === "unlock_file"
                ? "Could not unlock file"
                : pending.kind === "lock_phase"
                  ? "Could not lock phase files"
                  : "Could not unlock phase files",
              description: errorMessage(error, "Try again."),
            });
          } finally {
            setLockConfirm(null);
            const target = lockConfirmReturnFocusRef.current;
            lockConfirmReturnFocusRef.current = null;
            queueMicrotask(() => target?.focus());
          }
        }}
      />
      <ConfirmDialog open={!!action} onOpenChange={(open) => { if (!open) setAction(null); }}
        title={action?.kind === "remove" ? "Move file to trash?" : action?.kind === "restore" ? "Restore this file?" : "Change file visibility?"}
        description={action ? `${descriptions[action.kind]} File: ${action.file.displayName}` : undefined}
        confirmLabel={action?.kind === "remove" ? "Move to trash" : action?.kind === "restore" ? "Restore file" : "Change visibility"}
        destructive={action?.kind === "remove"} onConfirm={perform} />
      <ConfirmDialog
        open={!!showVersionConfirm}
        onOpenChange={(open) => { if (!open) setShowVersionConfirm(null); }}
        title={showVersionConfirm ? `Show version ${showVersionConfirm.version} to the customer?` : "Show version to the customer?"}
        description={showVersionConfirm
          ? `Make version ${showVersionConfirm.version} visible to the customer and show it to them? The customer will be able to see and download this version. File: ${showVersionConfirm.displayName}`
          : undefined}
        confirmLabel="Show to customer"
        onConfirm={async () => {
          if (!showVersionConfirm) return;
          const target = showVersionConfirm;
          try {
            await setCustomerVersionMut.mutateAsync({
              orderPublicId: orderId,
              filePublicId: target.publicId,
              expectedVersion: target.customerVersionLock ?? null,
              makeVisible: true,
            });
            setRecentUploads((prior) => prior && prior.orderId === orderId ? {
              orderId,
              files: prior.files.map((item) => item.publicId === target.publicId && item.record
                ? { ...item, record: { ...item.record, visibility: "customer_visible" } }
                : item),
            } : prior);
            await reload();
            toast.show({ tone: "success", title: "Customer version updated" });
          } catch (error) {
            toast.show({
              tone: "danger",
              title: "Could not change customer version",
              description: errorMessage(error, "Reload the order before trying again."),
            });
            throw error;
          }
        }}
      />
      {!consoleArea ? (
        <CustomerFileRemoveDialog
          orderId={orderId}
          file={customerRemoveTarget}
          returnFocusRef={removeReturnFocusRef}
          onClose={() => {
            setCustomerRemoveTarget(null);
          }}
          onRemoved={async () => {
            const removedId = customerRemoveTarget?.publicId;
            removeReturnFocusRef.current = librarySectionRef.current;
            setCustomerRemoveTarget(null);
            setCustomerRemoveError(null);
            setRemovedAnnouncement(FILE_REMOVED_ANNOUNCEMENT);
            if (removedId) {
              setRecentUploads((prior) => prior && prior.orderId === orderId ? {
                orderId,
                files: prior.files.filter((item) => item.publicId !== removedId),
              } : prior);
            }
            await reload();
            window.requestAnimationFrame(() => librarySectionRef.current?.focus());
          }}
          onError={(message, shouldRefresh) => {
            removeReturnFocusRef.current = removeTriggerRef.current ?? librarySectionRef.current;
            setCustomerRemoveTarget(null);
            setCustomerRemoveError(message);
            if (shouldRefresh) {
              void reload();
            }
          }}
        />
      ) : null}
    </Section>
  );
}
