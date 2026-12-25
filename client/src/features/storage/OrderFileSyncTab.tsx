/**
 * Console-only order tab ("SharePoint sync (x of y copied)" / "File sync (x of y copied)", key "sync", order 60).
 * Owner: recovery ops maintainer (Increment 04 Part B, Package W client / Decision B7; Increment 15 D4).
 *
 * Security & role-isolation invariants:
 *  - Registered with `access: "staff"` and guarded defensively (`area === "console"` +
 *    `orders.read_all`); customers never see the tab and never issue `storage.copies.*`.
 *  - Live per-file inventory (`storage.copies.liveFiles`), exact-target `"Copy now"` / Route B `"Retry"`
 *    (`storage.copies.copyNow`), and Route A attempt `"Retry"` (`storage.copies.retryOrderFile`) are
 *    all `files.manage`-guarded on both server and client, with zero `targetPath` or storage keys in
 *    `liveFiles` payloads.
 *  - "Open Copy log" (`/admin/storage/copies?orderPublicId=<orderId>`) is shown only when the
 *    signed-in user holds `storage.copies.read`.
 *  - Admin configuration links (`/admin/storage`, `/admin/integrations/egress`) are shown only
 *    when the signed-in user holds `storage.manage`.
 */
import type { inferRouterOutputs } from "@trpc/server";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Clock, HardDrive, HardDriveDownload, ScrollText } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import type { AppRouter } from "@server/trpc/root";
import { roleHasCapability } from "@shared/capabilities";
import { useSession } from "@/lib/session";
import { errorMessage, useTRPC } from "@/lib/trpc";
import {
  Badge,
  Button,
  buttonClasses,
  Callout,
  DateTime,
  EmptyState,
  ErrorState,
  LoadMore,
  Section,
  Skeleton,
  StatCard,
  StatGrid,
  useToast,
  type Tone,
} from "@/ui";
import { ManagedOrderFileSync } from "./ManagedFileSyncPage";
import { OrderFoldersSection } from "./OrderFoldersSection";
import { SharePointFolderLinkControl, useOrderFolderLinks } from "./OrderSharePointFolderLink";

export type OrderFileSyncPage = inferRouterOutputs<AppRouter>["storage"]["copies"]["forOrder"];
export type OrderFileSyncItem = OrderFileSyncPage["items"][number];
export type OrderFileSyncState = OrderFileSyncItem["state"];
export type OrderFileSyncTotals = OrderFileSyncPage["totals"];
export type OrderLiveFilesView = inferRouterOutputs<AppRouter>["storage"]["copies"]["liveFiles"];
export type OrderLiveFileSyncItem = OrderLiveFilesView["items"][number];
export type OrderLiveFileSyncState = OrderLiveFileSyncItem["state"];
export type OrderFileSyncSummary = OrderLiveFilesView["summary"];

export interface OrderFileSyncTabProps {
  orderId: string;
  area: "customer" | "console";
}

const STATE_META: Record<OrderFileSyncState, { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "info" },
  copying: { label: "Copying", tone: "info" },
  written: { label: "Copied, checking", tone: "info" },
  verified: { label: "Copied", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  not_written: { label: "Not copied", tone: "neutral" },
};

const LIVE_STATE_META: Record<OrderLiveFileSyncState, { label: string; tone: Tone }> = {
  synced: { label: "Copied", tone: "success" },
  in_progress: { label: "In progress", tone: "info" },
  waiting_conversion: { label: "Waiting for audio conversion", tone: "info" },
  failed: { label: "Failed", tone: "danger" },
  not_copied: { label: "Not copied", tone: "warning" },
};

const PROVIDER_LABELS: Record<string, string> = {
  sharepoint: "SharePoint",
  onedrive: "OneDrive for Business",
  onedrive_business: "OneDrive for Business",
  onedrive_personal: "OneDrive",
  s3: "S3-compatible",
  azure_blob: "Azure Blob Storage",
  dropbox: "Dropbox",
  google_drive: "Google Drive",
};

const ROLE_LABELS: Record<NonNullable<OrderLiveFileSyncItem["role"]>, string> = {
  originals: "Original",
  conversionStaging: "Audio before conversion",
  intakeDelivery: "Intake copy",
};

const OUTBOUND_BLOCKED_CODES = new Set([
  "STORAGE_EGRESS_DENIED",
  "STORAGE_FILE_SYNC_EGRESS_DENIED",
  "INTEGRATION_EGRESS_DENIED",
  "EGRESS_DENIED",
]);

const M365_OUTBOUND_BLOCKED_REASON =
  "Files can't be copied to Microsoft 365 because Microsoft 365 file uploads are switched off. An administrator can turn them on in Integrations → Outbound connections. Folders can still be created.";
const GENERIC_OUTBOUND_BLOCKED_REASON =
  "Files can't be copied because uploads to this storage are switched off in Integrations → Outbound connections.";

function isMicrosoftProvider(provider: string | null | undefined, code?: string | null): boolean {
  return (
    provider === "sharepoint" ||
    provider === "onedrive" ||
    provider === "onedrive_business" ||
    provider === "onedrive_personal" ||
    code === "STORAGE_FILE_SYNC_EGRESS_DENIED"
  );
}

function plainCopyReason(opts: {
  code?: string | null;
  provider?: string | null;
  serverReason?: string | null;
  route?: OrderLiveFileSyncItem["route"];
  state?: OrderLiveFileSyncState;
  canCopyNow?: boolean;
}): string | null {
  const { code, provider, serverReason, route, state, canCopyNow } = opts;
  const trimmed = serverReason?.trim();
  if (trimmed) {
    if (/egress/iu.test(trimmed) || /preset/iu.test(trimmed)) {
      return isMicrosoftProvider(provider, code)
        ? M365_OUTBOUND_BLOCKED_REASON
        : GENERIC_OUTBOUND_BLOCKED_REASON;
    }
    if (/microsoft graph/iu.test(trimmed)) {
      return trimmed.replace(/Microsoft Graph/giu, "Microsoft 365");
    }
    return trimmed;
  }
  if (code && OUTBOUND_BLOCKED_CODES.has(code)) {
    return isMicrosoftProvider(provider, code)
      ? M365_OUTBOUND_BLOCKED_REASON
      : GENERIC_OUTBOUND_BLOCKED_REASON;
  }
  if (code === "STORAGE_FILE_SYNC_RATE_LIMITED") {
    return "Microsoft 365 is limiting uploads right now. Try again in a few minutes.";
  }
  if (code === "STORAGE_FILE_SYNC_PROVIDER_UNAVAILABLE") {
    return "Microsoft 365 was temporarily unavailable. Try again in a few minutes.";
  }
  if (code === "STORAGE_CONNECTION_NOT_CONNECTED") {
    return isMicrosoftProvider(provider, code)
      ? "This storage location is not connected to Microsoft 365. Connect it under Storage connections, then select Copy now."
      : "This storage location is not connected. Connect it under Storage connections, then select Copy now.";
  }
  if (code === "STORAGE_CONNECTION_DISABLED") {
    return "This storage location is turned off. Turn it on under Storage connections, then select Copy now.";
  }
  if (code === "STORAGE_CONNECTION_UNASSIGNED") {
    return "This storage location is no longer assigned to order files. An administrator can assign one under Storage connections.";
  }
  if (code === "STORAGE_DESTINATION_CHANGED") {
    return "This storage location was changed after the file was uploaded. Select Copy now to copy it to the current location.";
  }
  if (code === "AUDIO_CONVERSION_FAILED") {
    return "Audio conversion failed, so there is no converted file to copy.";
  }
  if (route === "order_folders" && state === "not_copied") {
    return "Not copied: this storage connection only creates folders, and no place to copy files has been set.";
  }
  if (route === "unassigned" && state === "not_copied") {
    return "Not copied: no storage location is set for this file.";
  }
  if (canCopyNow && state === "not_copied") {
    return "Not copied yet. Select Copy now to send this file to its storage location.";
  }
  if (state === "waiting_conversion") {
    return "Waiting for audio conversion";
  }
  return null;
}

function useOrderFileSyncPages(orderId: string, enabled: boolean) {
  const trpc = useTRPC();
  return useInfiniteQuery(
    trpc.storage.copies.forOrder.infiniteQueryOptions(
      { orderPublicId: orderId },
      {
        getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
        enabled,
        staleTime: 30_000,
      },
    ),
  );
}

function useOrderLiveFiles(orderId: string, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.storage.copies.liveFiles.queryOptions(
      { orderPublicId: orderId },
      {
        enabled,
        staleTime: 30_000,
      },
    ),
  );
}

function fileDisplayName(row: { fileName: string | null; filePublicId: string }): string {
  const trimmed = row.fileName?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : `ID: ${row.filePublicId}`;
}

function destinationLabel(row: { connectionName: string | null; connectionPublicId: string | null }): string {
  const trimmed = row.connectionName?.trim();
  if (trimmed && trimmed.length > 0) return trimmed;
  if (row.connectionPublicId) return row.connectionPublicId;
  return "No storage location set";
}

function actionButtonLabel(
  verb: "Copy now" | "Retry",
  row: {
    fileName: string | null;
    filePublicId: string;
    connectionName: string | null;
    connectionPublicId: string | null;
    role?: OrderLiveFileSyncItem["role"];
  },
  contextNote?: string,
): string {
  const name = fileDisplayName(row);
  const dest = destinationLabel(row);
  const qualifier = row.role ? ROLE_LABELS[row.role] : contextNote;
  const suffix = qualifier ? ` (${qualifier})` : "";
  return `${verb}: ${name} to ${dest}${suffix}`;
}

export function liveFileRowKey(row: OrderLiveFileSyncItem): string {
  return `${row.filePublicId}:${row.connectionPublicId ?? "none"}:${row.route}:${row.role ?? "default"}:${row.fileName}`;
}

export function formatSyncTabLabel(
  firstPage: OrderFileSyncPage | undefined,
  liveView: OrderLiveFilesView | undefined,
): string {
  if (!firstPage && !liveView) return "File sync";
  const hasSharePoint = Boolean(liveView?.hasSharePoint || firstPage?.hasSharePoint || firstPage?.managedCount);
  const prefix = hasSharePoint ? "SharePoint sync" : "File sync";
  if (liveView) {
    const { copiedFiles, totalFiles } = liveView.summary;
    if (totalFiles === 0) return `${prefix} (0 files)`;
    return `${prefix} (${copiedFiles} of ${totalFiles} copied)`;
  }
  if (!firstPage) return prefix;
  const totalAttempts = firstPage.totals.total + (firstPage.managedCount ?? 0);
  if (totalAttempts === 0) return `${prefix} (0 files)`;
  return `${prefix} (${firstPage.totals.synced} of ${totalAttempts} copied)`;
}

/**
 * Dynamic text-only tab label ("SharePoint sync (x of y copied)" or "File sync (x of y copied)").
 * Never runs a query for customers or sessions without `orders.read_all`, and never makes an
 * uncopied, converting, or failed file look synced.
 */
export function OrderFileSyncTabLabel({ orderId, area }: OrderFileSyncTabProps) {
  const { view } = useSession();
  const canRead =
    area === "console" &&
    Boolean(orderId) &&
    view.status === "full" &&
    roleHasCapability(view.role, "orders.read_all");
  const canManageFiles =
    canRead && view.status === "full" && roleHasCapability(view.role, "files.manage");
  const query = useOrderFileSyncPages(orderId, canRead);
  const liveQuery = useOrderLiveFiles(orderId, canManageFiles);

  if (!canRead) return null;
  return formatSyncTabLabel(query.data?.pages[0], liveQuery.data);
}

export function OrderFileSyncTab({ orderId, area }: OrderFileSyncTabProps) {
  const { view } = useSession();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const toast = useToast();
  const containerRef = useRef<HTMLDivElement>(null);
  const lastActionTargetRef = useRef<{ rowId: string; layout: "table" | "card" } | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);

  const canRead =
    area === "console" &&
    Boolean(orderId) &&
    view.status === "full" &&
    roleHasCapability(view.role, "orders.read_all");
  const canManageFiles =
    canRead && view.status === "full" && roleHasCapability(view.role, "files.manage");

  const query = useOrderFileSyncPages(orderId, canRead);
  const liveQuery = useOrderLiveFiles(orderId, canManageFiles);
  const folderLinks = useOrderFolderLinks(orderId, canManageFiles);
  const primaryFolderLink = folderLinks.items.find((item) => item.primary && item.route !== "order_folders") ?? null;
  const retryMutation = useMutation(trpc.storage.copies.retryOrderFile.mutationOptions());
  const copyNowMutation = useMutation(trpc.storage.copies.copyNow.mutationOptions());

  useEffect(() => {
    if (retryingId !== null) return;
    const pendingTarget = lastActionTargetRef.current;
    if (!pendingTarget) return;
    lastActionTargetRef.current = null;
    if (document.activeElement !== document.body && document.activeElement !== null) return;
    const candidates = containerRef.current?.querySelectorAll<HTMLElement>(
      `[data-sync-layout="${pendingTarget.layout}"] [data-sync-row]`,
    );
    if (!candidates) return;
    for (const candidate of candidates) {
      if (candidate.getAttribute("data-sync-row") === pendingTarget.rowId) {
        candidate.focus();
        return;
      }
    }
  }, [retryingId, query.dataUpdatedAt, liveQuery.dataUpdatedAt]);

  // Never render anything in the customer area or for sessions lacking `orders.read_all`.
  if (area !== "console") return null;
  if (view.status === "loading") {
    return (
      <div role="status" aria-label="Loading file sync" className="flex flex-col gap-3 py-2">
        <Skeleton className="h-20" />
        <Skeleton className="h-32" />
        <span className="sr-only">Loading file sync</span>
      </div>
    );
  }
  if (view.status !== "full" || !roleHasCapability(view.role, "orders.read_all")) {
    return null;
  }

  const canReadCopyLog = roleHasCapability(view.role, "storage.copies.read");
  const canManageStorage = roleHasCapability(view.role, "storage.manage");

  const firstPage = query.data?.pages[0];
  const liveData = liveQuery.data;
  if (query.isError && !firstPage) {
    return (
      <ErrorState
        error={query.error}
        onRetry={() => {
          void query.refetch();
          if (canManageFiles) void liveQuery.refetch();
        }}
      />
    );
  }

  if ((query.isPending && !firstPage) || (canManageFiles && liveQuery.isPending && !liveData)) {
    return (
      <div role="status" aria-label="Loading file sync" className="flex flex-col gap-4 py-2">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-24" />
          ))}
        </div>
        <Skeleton className="h-40" />
        <span className="sr-only">Loading file sync</span>
      </div>
    );
  }

  const rows = query.data?.pages.flatMap((page) => page.items) ?? [];
  const liveFiles = liveData?.items;
  const removedByCustomer = liveData?.removedByCustomer ?? [];
  const fileSummary = liveData?.summary;
  const totals: OrderFileSyncTotals = firstPage?.totals ?? {
    total: 0,
    synced: 0,
    inProgress: 0,
    failed: 0,
  };
  const hasSharePoint = Boolean(liveData?.hasSharePoint || firstPage?.hasSharePoint);
  const hasAssignedConnection = Boolean(
    liveData?.hasAssignedConnection ?? firstPage?.hasAssignedConnection ?? (hasSharePoint || totals.total > 0),
  );
  const foldersOnlyCount = fileSummary?.foldersOnlyConnections ?? 0;
  const hasAnyPhaseDestination =
    Boolean(firstPage?.managedCount) || Boolean(liveFiles?.some((item) => item.route === "phase_files"));
  const sectionTitle = hasSharePoint || firstPage?.managedCount ? "SharePoint sync" : "File sync";
  const copyLogHref = `/admin/storage/copies?orderPublicId=${encodeURIComponent(orderId)}`;

  const hasOutboundBlock =
    Boolean(liveFiles?.some((item) => item.reasonCode !== null && OUTBOUND_BLOCKED_CODES.has(item.reasonCode))) ||
    rows.some((item) => Boolean(item.errorCode && OUTBOUND_BLOCKED_CODES.has(item.errorCode)));
  const hasMicrosoftOutboundBlock =
    hasOutboundBlock &&
    (hasSharePoint ||
      Boolean(
        liveFiles?.some(
          (item) =>
            item.reasonCode !== null &&
            OUTBOUND_BLOCKED_CODES.has(item.reasonCode) &&
            isMicrosoftProvider(item.provider, item.reasonCode),
        ),
      ) ||
      rows.some(
        (item) =>
          Boolean(
            item.errorCode &&
              OUTBOUND_BLOCKED_CODES.has(item.errorCode) &&
              isMicrosoftProvider(item.provider, item.errorCode),
          ),
      ));
  const hasFailedLiveFile = Boolean(liveFiles?.some((item) => item.state === "failed"));

  async function invalidateSyncQueries() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.storage.copies.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.storage.fileSync.pathKey() }),
    ]);
  }

  async function handleAttemptRetry(attemptPublicId: string, displayName: string, actionKey: string, layout: "table" | "card") {
    setRetryError(null);
    lastActionTargetRef.current = { rowId: actionKey, layout };
    setRetryingId(actionKey);
    try {
      const result = await retryMutation.mutateAsync({
        orderPublicId: orderId,
        publicId: attemptPublicId,
      });
      await invalidateSyncQueries();
      const summary = result.queued
        ? `${displayName} will be copied again shortly.`
        : `${displayName} is already waiting to copy or has been copied.`;
      toast.show({
        tone: result.queued ? "success" : "info",
        title: summary,
      });
    } catch (err) {
      setRetryError(errorMessage(err));
      await invalidateSyncQueries().catch(() => undefined);
    } finally {
      setRetryingId(null);
    }
  }

  async function handleCopyNowTarget(
    row: OrderLiveFileSyncItem,
    mode: "copy_now" | "retry",
    actionKey: string,
    layout: "table" | "card",
  ) {
    if (!row.connectionPublicId || (row.route !== "order_files" && row.route !== "phase_files")) return;
    if (row.route === "phase_files" && !row.role) return;
    const displayName = fileDisplayName(row);
    setRetryError(null);
    lastActionTargetRef.current = { rowId: actionKey, layout };
    setRetryingId(actionKey);
    try {
      const result = await copyNowMutation.mutateAsync({
        orderPublicId: orderId,
        filePublicId: row.filePublicId,
        connectionPublicId: row.connectionPublicId,
        route: row.route,
        ...(row.route === "phase_files" ? { role: row.role } : {}),
      });
      await invalidateSyncQueries();
      const summary = result.queued
        ? mode === "copy_now"
          ? `${displayName} will be copied shortly.`
          : `${displayName} will be copied again shortly.`
        : `${displayName} is already waiting to copy or has been copied.`;
      toast.show({
        tone: result.queued ? "success" : "info",
        title: summary,
      });
    } catch (err) {
      setRetryError(errorMessage(err));
      await invalidateSyncQueries().catch(() => undefined);
    } finally {
      setRetryingId(null);
    }
  }

  function renderFileCell(row: { fileName: string | null; filePublicId: string; role?: OrderLiveFileSyncItem["role"] }) {
    const roleLabel = row.role ? ROLE_LABELS[row.role] : null;
    const trimmedName = row.fileName?.trim();
    if (trimmedName && trimmedName.length > 0) {
      return (
        <div className="min-w-0" data-file-id={row.filePublicId}>
          <div className="font-medium break-words text-ink">{trimmedName}</div>
          {roleLabel ? <div className="text-xs text-muted">{roleLabel}</div> : null}
        </div>
      );
    }
    return (
      <div className="min-w-0" data-file-id={row.filePublicId}>
        <div className="text-xs break-all text-ink">{`ID: ${row.filePublicId}`}</div>
        {roleLabel ? <div className="text-xs text-muted">{roleLabel}</div> : null}
      </div>
    );
  }

  function renderDestinationCell(row: {
    connectionName: string | null;
    connectionPublicId: string | null;
    provider: string | null;
    route?: OrderLiveFileSyncItem["route"];
  }) {
    if (row.route === "unassigned" || (!row.connectionName && !row.connectionPublicId)) {
      return <span className="text-muted">No storage location set</span>;
    }
    const providerText = row.provider
      ? (PROVIDER_LABELS as Record<string, string | undefined>)[row.provider] ?? row.provider
      : null;
    const routeNote =
      row.route === "order_folders"
        ? "Folders only"
        : row.route === "phase_files"
          ? "Phase files"
          : null;
    const secondary = [providerText, routeNote].filter(Boolean).join(" · ");
    return (
      <div className="min-w-0">
        <div className="font-medium break-words text-ink">{destinationLabel(row)}</div>
        {secondary ? <div className="text-xs text-muted">{secondary}</div> : null}
      </div>
    );
  }

  function renderLiveReason(row: OrderLiveFileSyncItem) {
    const resolved = plainCopyReason({
      code: row.reasonCode,
      provider: row.provider,
      serverReason: row.reason,
      route: row.route,
      state: row.state,
      canCopyNow: row.canCopyNow,
    });
    if (resolved) {
      return <span className="block max-w-[26rem] text-sm break-words whitespace-normal text-body">{resolved}</span>;
    }
    if (row.state === "synced") {
      return <span className="text-sm text-muted">Copied to connected storage</span>;
    }
    if (row.state === "in_progress") {
      return <span className="text-sm text-muted">Waiting to copy or copying</span>;
    }
    return <span className="text-muted">—</span>;
  }

  function canRenderLiveAction(row: OrderLiveFileSyncItem): boolean {
    if (!canManageFiles) return false;
    if (row.canRetry && row.attemptPublicId) return true;
    if (
      row.canRetry &&
      row.attemptPublicId === null &&
      row.route === "phase_files" &&
      Boolean(row.connectionPublicId) &&
      Boolean(row.role)
    ) {
      return true;
    }
    if (
      row.canCopyNow &&
      Boolean(row.connectionPublicId) &&
      (row.route === "order_files" || (row.route === "phase_files" && Boolean(row.role)))
    ) {
      return true;
    }
    return false;
  }

  function renderLiveAction(row: OrderLiveFileSyncItem, rowKey: string, layout: "table" | "card") {
    const displayName = fileDisplayName(row);
    if (canManageFiles && row.canRetry && row.attemptPublicId) {
      const busy = retryingId === rowKey;
      return (
        <Button
          size="sm"
          variant="secondary"
          loading={busy}
          disabled={retryingId !== null && !busy}
          onClick={() => void handleAttemptRetry(row.attemptPublicId!, displayName, rowKey, layout)}
          aria-label={actionButtonLabel("Retry", row)}
        >
          Retry
        </Button>
      );
    }
    if (
      canManageFiles &&
      row.canRetry &&
      row.attemptPublicId === null &&
      row.route === "phase_files" &&
      row.connectionPublicId &&
      row.role
    ) {
      const busy = retryingId === rowKey;
      return (
        <Button
          size="sm"
          variant="secondary"
          loading={busy}
          disabled={retryingId !== null && !busy}
          onClick={() => void handleCopyNowTarget(row, "retry", rowKey, layout)}
          aria-label={actionButtonLabel("Retry", row)}
        >
          Retry
        </Button>
      );
    }
    if (
      canManageFiles &&
      row.canCopyNow &&
      row.connectionPublicId &&
      (row.route === "order_files" || (row.route === "phase_files" && row.role))
    ) {
      const busy = retryingId === rowKey;
      return (
        <Button
          size="sm"
          variant="secondary"
          loading={busy}
          disabled={retryingId !== null && !busy}
          onClick={() => void handleCopyNowTarget(row, "copy_now", rowKey, layout)}
          aria-label={actionButtonLabel("Copy now", row)}
        >
          Copy now
        </Button>
      );
    }
    return <span className="text-xs text-muted">—</span>;
  }

  function renderTargetPath(row: OrderFileSyncItem) {
    if (!row.targetPath) return <span className="text-muted">—</span>;
    return (
      <code className="block max-w-[22rem] font-mono text-xs break-all whitespace-normal text-body">
        {row.targetPath}
      </code>
    );
  }

  function renderAttemptAction(row: OrderFileSyncItem, layout: "table" | "card") {
    const displayName = fileDisplayName(row);
    if (row.state === "failed" && row.canRetry && canManageFiles) {
      const busy = retryingId === row.publicId;
      return (
        <Button
          size="sm"
          variant="secondary"
          loading={busy}
          disabled={retryingId !== null && !busy}
          onClick={() => void handleAttemptRetry(row.publicId, displayName, row.publicId, layout)}
          aria-label={actionButtonLabel("Retry", row, hasLiveRows ? "recent attempt" : undefined)}
        >
          Retry
        </Button>
      );
    }
    if (row.state === "failed" && !row.canRetry) {
      return <span className="text-xs text-muted">Original file is no longer available</span>;
    }
    return <span className="text-xs text-muted">—</span>;
  }

  const hasLiveRows = Boolean(liveFiles && liveFiles.length > 0);
  const showEmptyState = !hasLiveRows && rows.length === 0 && !firstPage?.managedCount && !liveQuery.isError;

  return (
    <Section
      id="order-file-sync"
      title={sectionTitle}
      description="Copies of this order's uploads, saved recordings and converted audio in your connected storage. The original files always stay in ReadyPackets."
      actions={
        primaryFolderLink || canReadCopyLog ? (
          <div className="flex min-w-0 flex-wrap items-start gap-2">
            {primaryFolderLink ? (
              <SharePointFolderLinkControl
                target={primaryFolderLink}
                orderId={orderId}
                placement="sync-tab"
                onRequestLink={folderLinks.openLink}
              />
            ) : null}
            {canReadCopyLog ? (
              <Link href={copyLogHref} className={buttonClasses("secondary", "sm")}>
                <ScrollText aria-hidden="true" />
                Open Copy log
              </Link>
            ) : null}
          </div>
        ) : undefined
      }
    >
      <div ref={containerRef} className="flex flex-col gap-4">
        <OrderFoldersSection
          orderId={orderId}
          canManage={canManageFiles}
          linkTargets={folderLinks.items}
          onRequestFolderLink={folderLinks.openLink}
        />
        {firstPage?.managedCount ? <ManagedOrderFileSync orderId={orderId} canManage={canManageStorage} /> : null}
        <div role="alert">
          {retryError ? (
            <Callout tone="danger" title="Couldn't start the copy">
              {retryError}
            </Callout>
          ) : null}
        </div>

        {canManageFiles && liveQuery.isError && !liveData ? (
          <ErrorState error={liveQuery.error} onRetry={() => void liveQuery.refetch()} />
        ) : null}

        {foldersOnlyCount > 0 && !hasAssignedConnection && !hasAnyPhaseDestination ? (
          <Callout tone="warning" title="Storage only creates folders for this order">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>
                Order folders are set up in Microsoft 365, but no place to copy files has been chosen.
                Files stay in ReadyPackets until an administrator chooses where order files or phase files are copied.
              </span>
              {canManageStorage ? (
                <Link href="/admin/storage" className={buttonClasses("secondary", "sm")}>
                  Configure storage connections
                </Link>
              ) : null}
            </div>
          </Callout>
        ) : null}

        {hasOutboundBlock ? (
          <Callout
            tone="danger"
            title={
              hasMicrosoftOutboundBlock
                ? "Files can't be copied to Microsoft 365 yet"
                : "Files can't be copied to connected storage yet"
            }
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>
                {hasMicrosoftOutboundBlock
                  ? "Folders can still be created, but sending files to Microsoft 365 is switched off. An administrator can turn on Microsoft 365 file uploads in Integrations → Outbound connections, then select Retry or Copy now below."
                  : "Sending files to connected storage is switched off. An administrator can turn on uploads in Integrations → Outbound connections, then select Retry or Copy now below."}
              </span>
              {canManageStorage ? (
                <Link href="/admin/integrations/egress" className={buttonClasses("secondary", "sm")}>
                  Open Outbound connections
                </Link>
              ) : null}
            </div>
          </Callout>
        ) : null}

        {!hasAssignedConnection && !hasAnyPhaseDestination && foldersOnlyCount === 0 && rows.length > 0 ? (
          <Callout tone="warning" title="No storage is set up for order files">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>
                Earlier copies are listed below, but no storage is set up for order files now.
                New files stay in ReadyPackets until it is.
              </span>
              {canManageStorage ? (
                <Link href="/admin/storage" className={buttonClasses("secondary", "sm")}>
                  Configure storage connections
                </Link>
              ) : null}
            </div>
          </Callout>
        ) : null}

        {fileSummary ? (
          <StatGrid label={`${sectionTitle} summary`}>
            <StatCard label="Files on this order" value={fileSummary.totalFiles} icon={HardDriveDownload} tone="neutral" />
            <StatCard label="Copied" value={fileSummary.copiedFiles} icon={CheckCircle2} tone="success" />
            <StatCard label="In progress" value={fileSummary.inProgressFiles} icon={Clock} tone="info" />
            <StatCard
              label="Needs attention"
              value={fileSummary.attentionFiles}
              icon={AlertTriangle}
              tone={hasFailedLiveFile ? "danger" : fileSummary.attentionFiles > 0 ? "warning" : "neutral"}
            />
          </StatGrid>
        ) : (!firstPage?.managedCount || rows.length > 0) ? (
          <StatGrid label={firstPage?.managedCount ? "Earlier copy totals" : `${sectionTitle} totals`}>
            <StatCard label="Total" value={totals.total} icon={HardDriveDownload} tone="neutral" />
            <StatCard label="Copied" value={totals.synced} icon={CheckCircle2} tone="success" />
            <StatCard label="In progress" value={totals.inProgress} icon={Clock} tone="info" />
            <StatCard
              label="Failed"
              value={totals.failed}
              icon={AlertTriangle}
              tone={totals.failed > 0 ? "danger" : "neutral"}
            />
          </StatGrid>
        ) : null}

        {hasLiveRows && liveFiles ? (
          <div className="flex flex-col gap-3">
            <h3 className="text-base font-semibold text-ink">Files on this order</h3>
            <div
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
              tabIndex={0}
              role="region"
              aria-label="Files on this order table"
              data-sync-layout="table"
              className="hidden overflow-x-auto rounded-[var(--radius-card)] border border-line bg-surface shadow-[var(--shadow-card)] sm:block rp-forced-border"
            >
              <table className="w-full border-collapse text-left text-sm">
                <caption className="sr-only">Files on this order</caption>
                <thead className="bg-surface-soft">
                  <tr>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      File
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Phase
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Status
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Reason
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Storage location
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Last update
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-right text-xs font-semibold tracking-wide text-muted uppercase">
                      Action
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {liveFiles.map((row) => {
                    const rowKey = liveFileRowKey(row);
                    const statusMeta = LIVE_STATE_META[row.state];
                    return (
                      <tr
                        key={rowKey}
                        data-sync-row={rowKey}
                        tabIndex={-1}
                        className="border-b border-line last:border-b-0 hover:bg-surface-soft focus:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset"
                      >
                        <td className="px-4 py-3 align-top text-ink">{renderFileCell(row)}</td>
                        <td className="px-4 py-3 align-top break-words text-ink">{row.phase ?? "—"}</td>
                        <td className="px-4 py-3 align-top whitespace-nowrap">
                          <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                        </td>
                        <td className="px-4 py-3 align-top text-ink">{renderLiveReason(row)}</td>
                        <td className="px-4 py-3 align-top text-ink">{renderDestinationCell(row)}</td>
                        <td className="px-4 py-3 align-top whitespace-nowrap text-ink">
                          <DateTime value={row.updatedAt} format="datetime" />
                        </td>
                        <td className="px-4 py-3 text-right align-top whitespace-nowrap">
                          {renderLiveAction(row, rowKey, "table")}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <ul aria-label="Files on this order" data-sync-layout="card" className="flex flex-col gap-3 sm:hidden">
              {liveFiles.map((row) => {
                const rowKey = liveFileRowKey(row);
                const statusMeta = LIVE_STATE_META[row.state];
                const showFooterAction = canRenderLiveAction(row);
                return (
                  <li
                    key={rowKey}
                    data-sync-row={rowKey}
                    tabIndex={-1}
                    className="rounded-[var(--radius-card)] border border-line bg-surface p-4 shadow-[var(--shadow-card)] focus:outline-none focus-visible:ring-2 focus-visible:ring-action rp-forced-border"
                  >
                    <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">{renderFileCell(row)}</div>
                      <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                    </div>
                    <dl className="grid grid-cols-[minmax(6.5rem,auto)_1fr] gap-x-3 gap-y-1.5 text-sm">
                      <div className="contents">
                        <dt className="text-muted">Phase</dt>
                        <dd className="min-w-0 break-words text-ink">{row.phase ?? "—"}</dd>
                      </div>
                      <div className="contents">
                        <dt className="text-muted">Reason</dt>
                        <dd className="min-w-0 break-words text-ink">{renderLiveReason(row)}</dd>
                      </div>
                      <div className="contents">
                        <dt className="text-muted">Storage location</dt>
                        <dd className="min-w-0 break-words text-ink">{renderDestinationCell(row)}</dd>
                      </div>
                      <div className="contents">
                        <dt className="text-muted">Last update</dt>
                        <dd className="min-w-0 text-ink">
                          <DateTime value={row.updatedAt} format="datetime" />
                        </dd>
                      </div>
                    </dl>
                    {showFooterAction ? (
                      <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
                        {renderLiveAction(row, rowKey, "card")}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        {removedByCustomer.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-3">
            <h3 className="text-base font-semibold text-ink">Removed by customer</h3>
            <ul
              aria-label="Removed by customer"
              className="ph-no-capture divide-y divide-line rounded-[var(--radius-card)] border border-line bg-surface rp-forced-border"
              data-clarity-mask="true"
            >
              {removedByCustomer.map((item) => (
                <li
                  key={`${item.filePublicId}:${String(item.removedAt)}`}
                  className="flex min-w-0 flex-col gap-1.5 px-4 py-3 text-sm"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <span className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">
                      {item.fileName}
                    </span>
                    <Badge tone="warning">
                      {item.copyRetained === "true"
                        ? "Removed by customer after copy"
                        : "Removed by customer; copy may exist"}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted [overflow-wrap:anywhere]">{item.reason}</p>
                  <p className="text-xs text-muted">
                    Removed <DateTime value={item.removedAt} format="datetime" />
                  </p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {showEmptyState ? (
          !hasAssignedConnection && !hasAnyPhaseDestination && foldersOnlyCount === 0 ? (
            <EmptyState
              headingLevel={3}
              icon={HardDrive}
              title="No storage connection is assigned"
              description={
                canManageStorage
                  ? "No SharePoint library, OneDrive, or other storage connection is set up for order files yet. The original files always stay in ReadyPackets; set up a connection to copy order files automatically."
                  : "No storage connection is set up for order files yet. The original files always stay in ReadyPackets; an administrator can choose where order files are copied in Storage connections."
              }
              action={
                canManageStorage ? (
                  <Link href="/admin/storage" className={buttonClasses("secondary", "md")}>
                    Configure storage connections
                  </Link>
                ) : undefined
              }
            />
          ) : (
            <EmptyState
              headingLevel={3}
              icon={HardDriveDownload}
              title="No files copied yet"
              description={
                foldersOnlyCount > 0 && !hasAssignedConnection && !hasAnyPhaseDestination
                  ? "No files have been uploaded to this order yet, and no place to copy files has been chosen. Your connected storage only creates folders."
                  : "Uploads, saved recordings, and converted audio on this order will copy automatically to your connected storage."
              }
            />
          )
        ) : null}

        {rows.length > 0 ? (
          <div className="flex flex-col gap-3">
            {hasLiveRows ? (
              <h3 className="text-base font-semibold text-ink">Recent copy attempts</h3>
            ) : null}
            {/* Table at >= 640 px (Tailwind `sm`). Focusable scroll region satisfies WCAG 2.1.1 / axe scrollable-region-focusable. */}
            <div
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
              tabIndex={0}
              role="region"
              aria-label="Recent copy attempts table"
              data-sync-layout="table"
              className="hidden overflow-x-auto rounded-[var(--radius-card)] border border-line bg-surface shadow-[var(--shadow-card)] sm:block rp-forced-border"
            >
              <table className="w-full border-collapse text-left text-sm">
                <caption className="sr-only">Recent copy attempts</caption>
                <thead className="bg-surface-soft">
                  <tr>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      File
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Phase
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Status
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Storage location
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Folder and file name
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
                      Last update
                    </th>
                    <th scope="col" className="border-b border-line px-4 py-2.5 text-right text-xs font-semibold tracking-wide text-muted uppercase">
                      Action
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const statusMeta = STATE_META[row.state];
                    const attemptReason = plainCopyReason({
                      code: row.errorCode,
                      provider: row.provider,
                      serverReason: row.reason,
                    });
                    return (
                      <tr
                        key={row.publicId}
                        data-sync-row={row.publicId}
                        tabIndex={-1}
                        className="border-b border-line last:border-b-0 hover:bg-surface-soft focus:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset"
                      >
                        <td className="px-4 py-3 align-top text-ink">{renderFileCell(row)}</td>
                        <td className="px-4 py-3 align-top break-words text-ink">{row.phase ?? "—"}</td>
                        <td className="px-4 py-3 align-top">
                          <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                          {attemptReason ? (
                            <p className="mt-1 max-w-[22rem] text-xs break-words whitespace-normal text-body">
                              {attemptReason}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 align-top text-ink">{renderDestinationCell(row)}</td>
                        <td className="px-4 py-3 align-top text-ink">{renderTargetPath(row)}</td>
                        <td className="px-4 py-3 align-top whitespace-nowrap text-ink">
                          <DateTime value={row.updatedAt} format="datetime" />
                        </td>
                        <td className="px-4 py-3 text-right align-top whitespace-nowrap">
                          {renderAttemptAction(row, "table")}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Stacked cards below 640 px (`sm:hidden`). */}
            <ul aria-label="Recent copy attempts" data-sync-layout="card" className="flex flex-col gap-3 sm:hidden">
              {rows.map((row) => {
                const statusMeta = STATE_META[row.state];
                const attemptReason = plainCopyReason({
                  code: row.errorCode,
                  provider: row.provider,
                  serverReason: row.reason,
                });
                const showFooterAction = row.state === "failed" && ((row.canRetry && canManageFiles) || !row.canRetry);
                return (
                  <li
                    key={row.publicId}
                    data-sync-row={row.publicId}
                    tabIndex={-1}
                    className="rounded-[var(--radius-card)] border border-line bg-surface p-4 shadow-[var(--shadow-card)] focus:outline-none focus-visible:ring-2 focus-visible:ring-action rp-forced-border"
                  >
                    <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">{renderFileCell(row)}</div>
                      <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                    </div>
                    <dl className="grid grid-cols-[minmax(6.5rem,auto)_1fr] gap-x-3 gap-y-1.5 text-sm">
                      <div className="contents">
                        <dt className="text-muted">Phase</dt>
                        <dd className="min-w-0 break-words text-ink">{row.phase ?? "—"}</dd>
                      </div>
                      {attemptReason ? (
                        <div className="contents">
                          <dt className="text-muted">Reason</dt>
                          <dd className="min-w-0 break-words text-ink">{attemptReason}</dd>
                        </div>
                      ) : null}
                      <div className="contents">
                        <dt className="text-muted">Storage location</dt>
                        <dd className="min-w-0 break-words text-ink">{renderDestinationCell(row)}</dd>
                      </div>
                      <div className="contents">
                        <dt className="text-muted">Folder and file name</dt>
                        <dd className="min-w-0 text-ink">
                          {row.targetPath ? (
                            <code className="block font-mono text-xs break-all whitespace-normal text-body">
                              {row.targetPath}
                            </code>
                          ) : (
                            <span className="text-muted">—</span>
                          )}
                        </dd>
                      </div>
                      <div className="contents">
                        <dt className="text-muted">Last update</dt>
                        <dd className="min-w-0 text-ink">
                          <DateTime value={row.updatedAt} format="datetime" />
                        </dd>
                      </div>
                    </dl>
                    {showFooterAction ? (
                      <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
                        {renderAttemptAction(row, "card")}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>

            <LoadMore
              hasMore={Boolean(query.hasNextPage)}
              loading={query.isFetchingNextPage}
              onLoadMore={() => void query.fetchNextPage()}
            />
          </div>
        ) : null}
      </div>
    </Section>
  );
}

export default OrderFileSyncTab;
