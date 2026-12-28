import { useRef, useState } from "react";
import { Download, Headphones, Trash2 } from "lucide-react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { UploadIntent } from "@server/modules/files/index";
import type { AppRouter } from "@server/trpc/root";
import { apiUrl } from "@/lib/runtime";
import { sessionFetch } from "@/lib/sessionTransport";
import { useTRPC, useTRPCClient } from "@/lib/trpc";
import { Badge, Button, Callout, DateTime, LoadMore } from "@/ui";
import {
  CustomerFileRemoveDialog,
  EARLIER_SUBMISSION_HINT,
  FILE_REMOVED_ANNOUNCEMENT,
  LOCKED_FILE_HINT,
} from "./CustomerFileRemoveDialog";
import { FileAudioDialog } from "./FileAudioDialog";
import { FileUploadPanel, type FileUploadPanelProps } from "./FileUploadPanel";
import { formatAudioTimeRemaining, formatBytes } from "./format";
import { saveFileBlob } from "./fileDownload";

const disabledMessages: Record<string, string> = {
  STAGE_ACTION_OFF: "This phase does not use this upload action.",
  STAGE_LOCKED: "This phase is locked for changes.",
  STAGE_NOT_OPEN: "This phase is not open for changes.",
  ORDER_LOCKED: "This order is locked for file changes.",
  ORDER_ACCEPTANCE_REQUIRED: "Accept the order’s required policy before adding files.",
  RECORDING_DISABLED: "Recording is currently disabled.",
  FILE_TYPE_DISABLED: "No approved formats are currently available for this action.",
  PHASE_CAPACITY_REACHED: "This phase has reached its limit for this type of file.",
};

type PhaseUploadProps = {
  orderId: string; stageKey: string; intent: UploadIntent; staff?: boolean;
  onChanged?: FileUploadPanelProps["onChanged"];
  onUploaded?: FileUploadPanelProps["onUploaded"];
  /** Counts selected files still awaiting a definitive result; reports zero when the form unmounts. */
  onPendingChange?: FileUploadPanelProps["onPendingChange"];
  readOnly?: boolean;
};

export function PhaseUploadPanel({ readOnly, ...props }: PhaseUploadProps) {
  return readOnly ? <PhaseUploadedFiles orderId={props.orderId} stageKey={props.stageKey} intent={props.intent} /> : <PhaseUploadForm {...props} />;
}

function PhaseUploadForm({ orderId, stageKey, intent, staff = false, onPendingChange, onUploaded, onChanged }: PhaseUploadProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const phase = useQuery(trpc.files.phasePolicy.queryOptions(
    { orderPublicId: orderId, stageKey, intent },
    { retry: false, refetchOnMount: "always", refetchOnWindowFocus: true },
  ));
  if (phase.isPending) return <p role="status" className="text-sm text-body">Checking phase upload limits…</p>;
  if (!phase.data) return <Callout tone="warning" title="Upload settings unavailable">
    <Button variant="secondary" onClick={() => { void phase.refetch(); }}>Retry settings check</Button>
  </Callout>;
  if (!phase.data.enabled && phase.data.disabledReason !== "PHASE_CAPACITY_REACHED") {
    return <Callout tone="info" title="Upload unavailable">
      {disabledMessages[phase.data.disabledReason ?? ""] ?? "Your access or the current phase state does not allow this action."}
    </Callout>;
  }
  const { maxSeconds, policy, remainingAudio, remainingAudioSeconds, remainingDocuments } = phase.data;
  const available = intent === "document" ? remainingDocuments : remainingAudio;
  // Keep the form mounted after a successful final upload so the user keeps the result and focus.
  const maxFiles = Math.min(available ?? policy.maxFiles, policy.maxFiles);
  return <div className="grid min-w-0 gap-4">
    {available !== null ? <p className="text-sm text-body">
      {available} {available === 1 ? "file" : "files"} remaining{remainingAudioSeconds !== null && intent !== "document"
        ? ` · ${formatAudioTimeRemaining(remainingAudioSeconds)} of audio remaining` : ""}
    </p> : null}
    {phase.data.disabledReason === "PHASE_CAPACITY_REACHED" ? <Callout tone="info" title="Phase limit reached">
      {disabledMessages.PHASE_CAPACITY_REACHED}
    </Callout> : null}
    <FileUploadPanel key={`${stageKey}:${intent}`} orderId={orderId} staff={staff}
      phase={{ key: stageKey, intent }} disabled={!phase.data.enabled} policy={{ ...policy, maxFiles: Math.max(1, maxFiles) }}
      audio={intent === "recording" ? { enabled: true, maxMinutes: Math.ceil(maxSeconds / 60) } : null} maxSeconds={maxSeconds}
      onPendingChange={onPendingChange}
      onUploaded={onUploaded}
      onPolicyRefused={() => { void phase.refetch(); }}
      onChanged={async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: trpc.files.phasePolicy.pathKey() }),
          queryClient.invalidateQueries({ queryKey: trpc.files.list.pathKey() }),
          queryClient.invalidateQueries({ queryKey: trpc.files.teamFiles.pathKey() }),
          onChanged?.(),
        ]);
      }} />
  </div>;
}

export function PhaseTeamFiles({ orderId, stageKey }: { orderId: string; stageKey: string }) {
  const trpc = useTRPC();
  const files = useInfiniteQuery(trpc.files.teamFiles.infiniteQueryOptions(
    { orderPublicId: orderId, stageKey }, { getNextPageParam: (page) => page.nextCursor, retry: false },
  ));
  return <PhaseFileItems files={files} label="Team files" empty="There are no team files to review in this phase." />;
}

export type ListedFileRecord =
  | inferRouterOutputs<AppRouter>["files"]["list"]["items"][number]
  | inferRouterOutputs<AppRouter>["files"]["teamFiles"]["items"][number];

const isUploadedKind = (file: ListedFileRecord, phaseUploadKind: "document" | "audio") =>
  file.visibility === "customer_visible" && !file.deletedAt && !file.supersededAt &&
  (!("uploadedByTeam" in file) || file.uploadedByTeam !== true) && file.category !== "deliverable" &&
  (file.contentType.split("/")[0] === "audio") === (phaseUploadKind === "audio");

export function PhaseUploadedFiles({ orderId, stageKey, intent, headingLevel = 5 }:
  Pick<PhaseUploadProps, "orderId" | "stageKey" | "intent"> & { headingLevel?: 3 | 4 | 5 | 6 }) {
  const trpc = useTRPC();
  const phaseUploadKind = intent === "document" ? "document" : "audio";
  const files = useInfiniteQuery(trpc.files.list.infiniteQueryOptions(
    { orderId, stageKey, phaseUploadKind, limit: 25 }, { getNextPageParam: (page) => page.nextCursor, retry: false },
  ));
  const Heading = `h${headingLevel}` as const;
  return <div className="grid min-w-0 gap-2">
    <Heading className="text-sm font-semibold text-ink">Uploaded in this phase</Heading>
    <PhaseFileItems files={files} label="Uploaded in this phase" empty="Nothing uploaded yet." orderId={orderId}
      include={(file) => isUploadedKind(file, phaseUploadKind)} />
  </div>;
}

/**
 * Increment 18 (R7): file rows on the final review step (name, size, Download or Listen, Remove).
 * Shares the exact React Query cache key with `PhaseUploadedFiles` and `CustomerPhaseWizard`.
 */
export function PhaseReviewFiles({ orderId, stageKey, kind, label }: {
  orderId: string;
  stageKey: string;
  kind: "documents" | "audio";
  label: string;
}) {
  const trpc = useTRPC();
  const phaseUploadKind = kind === "documents" ? "document" : "audio";
  const files = useInfiniteQuery(trpc.files.list.infiniteQueryOptions(
    { orderId, stageKey, phaseUploadKind, limit: 25 }, { getNextPageParam: (page) => page.nextCursor, retry: false },
  ));
  const allItems = files.data?.pages.flatMap((page) => page.items) ?? [];
  const matching = allItems.filter((file) => isUploadedKind(file, phaseUploadKind));
  if (!files.isPending && !files.isError && matching.length === 0) return null;
  return (
    <div className="mt-2">
      <PhaseFileItems
        files={files}
        label={label}
        empty=""
        orderId={orderId}
        include={(file) => isUploadedKind(file, phaseUploadKind)}
      />
    </div>
  );
}

const isPhaseVisibleFile = (file: ListedFileRecord) =>
  file.visibility === "customer_visible" && !file.deletedAt && !file.supersededAt;

const isPhaseTeamFile = (file: ListedFileRecord) =>
  isPhaseVisibleFile(file) && (("uploadedByTeam" in file && file.uploadedByTeam === true) || file.category === "deliverable");

const isPhaseCustomerUpload = (file: ListedFileRecord) =>
  isPhaseVisibleFile(file) && (!("uploadedByTeam" in file) || file.uploadedByTeam !== true) && file.category !== "deliverable";

/**
 * Increment 18 (R12/R13): "Files for this phase" with two groups ("From our team" and "Your uploads"),
 * each with a count, Download or Listen, and Remove where allowed; plain empty state.
 */
export function PhaseOverviewFiles({ orderId, stageKey, headingLevel = 4, allFilesHref, onSeeAllFiles }: {
  orderId: string;
  stageKey: string;
  headingLevel?: 3 | 4 | 5;
  allFilesHref?: string;
  onSeeAllFiles?: () => void;
}) {
  const trpc = useTRPC();
  const files = useInfiniteQuery(trpc.files.list.infiniteQueryOptions(
    { orderId, stageKey, limit: 25 }, { getNextPageParam: (page) => page.nextCursor, retry: false },
  ));
  const allItems = files.data?.pages.flatMap((page) => page.items) ?? [];
  const teamCount = allItems.filter(isPhaseTeamFile).length;
  const uploadCount = allItems.filter(isPhaseCustomerUpload).length;
  const Heading = `h${headingLevel}` as const;
  const Subheading = `h${Math.min(6, headingLevel + 1) as 4 | 5 | 6}` as const;
  return (
    <div className="grid min-w-0 gap-3">
      <Heading className="text-sm font-semibold text-ink">Files for this phase</Heading>
      {files.isPending ? (
        <p role="status" className="text-sm text-body">Loading phase files…</p>
      ) : files.isError && !allItems.length ? (
        <Callout tone="warning" title="Phase files unavailable">
          <Button variant="secondary" onClick={() => { void files.refetch(); }}>Retry phase files</Button>
        </Callout>
      ) : (
        <div className="grid min-w-0 gap-3">
          <div className="grid min-w-0 gap-2">
            <Subheading className="text-xs font-semibold uppercase tracking-wide text-muted">
              From our team ({teamCount})
            </Subheading>
            <PhaseFileItems
              files={{ ...files, hasNextPage: false }}
              label="Files from our team"
              empty="No files from our team for this phase yet."
              orderId={orderId}
              include={isPhaseTeamFile}
            />
          </div>
          <div className="grid min-w-0 gap-2">
            <Subheading className="text-xs font-semibold uppercase tracking-wide text-muted">
              Your uploads ({uploadCount})
            </Subheading>
            <PhaseFileItems
              files={{ ...files, hasNextPage: false }}
              label="Your uploads for this phase"
              empty="No uploads from you for this phase yet."
              orderId={orderId}
              include={isPhaseCustomerUpload}
            />
          </div>
          <LoadMore hasMore={files.hasNextPage} loading={files.isFetchingNextPage} onLoadMore={() => { void files.fetchNextPage(); }} />
        </div>
      )}
      {allFilesHref || onSeeAllFiles ? (
        <div className="pt-1">
          {!files.isPending && !files.isError && teamCount === 0 && uploadCount === 0 ? (
            <p className="mb-1 text-sm text-body">Files from other phases are on the Files tab.</p>
          ) : null}
          <a
            href={allFilesHref ?? `/orders/${orderId}/files`}
            onClick={(event) => {
              if (
                onSeeAllFiles &&
                event.button === 0 &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.shiftKey &&
                !event.altKey
              ) {
                event.preventDefault();
                onSeeAllFiles();
              }
            }}
            className="inline-flex min-h-11 items-center rounded text-sm font-semibold text-action underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
          >
            See all files for this order
          </a>
        </div>
      ) : null}
    </div>
  );
}

export function PhaseFileItems({ files, label, empty, include, orderId }: {
  files: { data?: { pages: Array<{ items: ListedFileRecord[] }> }; isPending: boolean; isError: boolean; hasNextPage: boolean;
    isFetchingNextPage: boolean; fetchNextPage: () => Promise<unknown>; refetch: () => Promise<unknown> };
  label: string; empty: string; include?: (file: ListedFileRecord) => boolean; orderId?: string;
}) {
  const trpc = useTRPC();
  const api = useTRPCClient();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState(false);
  const [playing, setPlaying] = useState<ListedFileRecord | null>(null);
  const [removing, setRemoving] = useState<ListedFileRecord | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removedAnnouncement, setRemovedAnnouncement] = useState("");
  const listenTrigger = useRef<HTMLButtonElement | null>(null);
  const removeTrigger = useRef<HTMLButtonElement | null>(null);
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const returnFocusAfterRemove = useRef<HTMLElement | null>(null);
  const allItems = files.data?.pages.flatMap((page) => page.items) ?? [];
  const items = include ? allItems.filter(include) : allItems;

  async function refreshAfterRemove() {
    const tasks: Promise<unknown>[] = [
      queryClient.invalidateQueries({ queryKey: trpc.files.list.pathKey() }),
      files.refetch(),
    ];
    const filesTrpc = trpc.files as Partial<typeof trpc.files>;
    const ordersTrpc = trpc.orders as Partial<typeof trpc.orders>;
    if (filesTrpc.phasePolicy?.pathKey) {
      tasks.push(queryClient.invalidateQueries({ queryKey: filesTrpc.phasePolicy.pathKey() }));
    }
    if (filesTrpc.teamFiles?.pathKey) {
      tasks.push(queryClient.invalidateQueries({ queryKey: filesTrpc.teamFiles.pathKey() }));
    }
    if (orderId && ordersTrpc.stages?.workspace?.queryKey) {
      tasks.push(queryClient.invalidateQueries({ queryKey: ordersTrpc.stages.workspace.queryKey({ orderId }) }));
    }
    if (orderId && ordersTrpc.requirements?.forOrder?.queryKey) {
      tasks.push(queryClient.invalidateQueries({ queryKey: ordersTrpc.requirements.forOrder.queryKey({ orderId }) }));
    }
    await Promise.all(tasks);
  }

  async function download(file: ListedFileRecord) {
    if (busy) return;
    setBusy(file.publicId);
    setNotice(false);
    try {
      const { ticket } = await api.files.issueDownloadTicket.mutate({ fileId: file.publicId });
      const response = await sessionFetch(apiUrl("/api/files/download"), {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket }),
      });
      if (!response.ok || !/^attachment[;\s]/iu.test(response.headers.get("content-disposition") ?? "")) throw Error();
      const blob = await response.blob();
      if (blob.size !== file.size) throw Error();
      saveFileBlob(blob, file.displayName);
    } catch { setNotice(true); }
    finally { setBusy(null); }
  }
  if (files.isPending) return <p role="status" className="text-sm text-body">Loading phase files…</p>;
  if (files.isError && !items.length) return <Callout tone="warning" title="Phase files unavailable">
    <Button variant="secondary" onClick={() => { void files.refetch(); }}>Retry phase files</Button>
  </Callout>;
  return <div ref={listContainerRef} tabIndex={-1} className="grid min-w-0 gap-3 outline-none">
    <p role="status" aria-live="polite" className="sr-only">{removedAnnouncement}</p>
    {items.length ? <ul className="grid min-w-0 gap-2" aria-label={label}>
      {items.map((file) => <li key={file.publicId} className="grid min-w-0 items-center gap-2 rounded-md border border-line p-3 sm:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="block font-medium text-ink [overflow-wrap:anywhere]">{file.displayName}</span>
            {"locked" in file && file.locked && file.lockLabel ? (
              <Badge tone="warning">{file.lockLabel}</Badge>
            ) : null}
          </div>
          <span className="text-sm text-body">{orderId
            ? <>{file.extension.toUpperCase()} · {formatBytes(file.size)} · <DateTime value={file.createdAt} format="date" /></>
            : <>{formatBytes(file.size)} · Version {file.version}</>}</span>
          {orderId && "canRemove" in file && !file.canRemove && file.removeBlockedReason === "earlier_submission" ? (
            <p className="mt-1 text-xs text-muted">{EARLIER_SUBMISSION_HINT}</p>
          ) : null}
          {orderId && "canRemove" in file && !file.canRemove && file.removeBlockedReason === "locked" ? (
            <p className="mt-1 text-xs text-muted">{LOCKED_FILE_HINT}</p>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap gap-2">
          <Button size="sm" variant="secondary" leadingIcon={<Download aria-hidden />} aria-disabled={busy !== null || undefined}
            loading={busy === file.publicId} aria-label={`Download ${file.displayName}`} onClick={() => { void download(file); }}>Download</Button>
          {orderId && file.contentType.split("/")[0] === "audio" ? <Button size="sm" variant="secondary" leadingIcon={<Headphones aria-hidden />}
            aria-label={`Listen to ${file.displayName}`} onClick={(event) => {
              listenTrigger.current = event.currentTarget;
              setPlaying(file);
            }}>Listen</Button> : null}
          {orderId && "canRemove" in file && file.canRemove === true ? (
            <Button
              size="sm"
              variant="secondary"
              leadingIcon={<Trash2 aria-hidden />}
              aria-label={`Remove ${file.displayName}`}
              onClick={(event) => {
                removeTrigger.current = event.currentTarget;
                returnFocusAfterRemove.current = event.currentTarget;
                setRemoveError(null);
                setRemovedAnnouncement("");
                setRemoving(file);
              }}
            >
              Remove
            </Button>
          ) : null}
        </div>
      </li>)}
    </ul> : empty ? <p className="text-sm text-body">{files.hasNextPage ? "No matching files on this page." : empty}</p> : null}
    {notice ? <Callout tone="warning" live="polite" title="Download not available">Refresh this phase and try again.</Callout> : null}
    {removeError ? <Callout tone="warning" live="polite" title="Could not remove file">{removeError}</Callout> : null}
    <LoadMore hasMore={files.hasNextPage} loading={files.isFetchingNextPage} onLoadMore={() => { void files.fetchNextPage(); }} />
    {orderId ? <FileAudioDialog orderId={orderId} file={playing} onClose={() => {
      setPlaying(null);
      window.requestAnimationFrame(() => listenTrigger.current?.focus());
    }} /> : null}
    {orderId ? (
      <CustomerFileRemoveDialog
        orderId={orderId}
        file={removing}
        returnFocusRef={returnFocusAfterRemove}
        onClose={() => {
          setRemoving(null);
        }}
        onRemoved={async () => {
          returnFocusAfterRemove.current = listContainerRef.current;
          setRemoving(null);
          setRemoveError(null);
          setRemovedAnnouncement(FILE_REMOVED_ANNOUNCEMENT);
          await refreshAfterRemove();
          window.requestAnimationFrame(() => listContainerRef.current?.focus());
        }}
        onError={(message, shouldRefresh) => {
          returnFocusAfterRemove.current = removeTrigger.current ?? listContainerRef.current;
          setRemoving(null);
          setRemoveError(message);
          if (shouldRefresh) {
            void refreshAfterRemove();
          }
        }}
      />
    ) : null}
  </div>;
}
