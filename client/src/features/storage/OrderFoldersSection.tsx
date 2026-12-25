/**
 * Increment 11 D4: "Folders in Microsoft 365" on the console order file sync tab. Owner: UI foundation maintainer.
 *
 * One row per Microsoft 365 destination that applies to the order (storage.orderFolders.forOrder, staff with
 * orders.read_all): name, the route in plain words, a state badge (icon + text, never colour alone), the folder
 * count, a plain reason when creation failed or is blocked, and when it last changed. "Create folders now"
 * (storage.orderFolders.ensureNow) is shown only to users with files.manage; the result is announced in a
 * role="status" region and an error is tied to the button with aria-describedby.
 *
 * Increment 13 D5 (+ A2): for users with storage.manage each row has a "Show planned folders" disclosure listing the
 * folders the portal will create there (`paths`, relative to the connection's folder; planned, not confirmed to
 * exist; shown, never logged, masked for session tools). Other staff get `paths: null` and no disclosure. Also the
 * `order_folders` route ("Order folders only"), and a plain sentence when the default folders were skipped
 * because the workflow's storage folder has no folder per order (`templateBase: "missing"`).
 *
 * The panel is presentational (`OrderFoldersPanel`, tested in every state); `OrderFoldersSection` wires it to tRPC.
 * Nothing here shows provider ids or plan details.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { AlertTriangle, Ban, CheckCircle2, ChevronDown, Clock, FolderPlus, FolderTree } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { AppRouter } from "@server/trpc/root";
import { errorMessage, useTRPC } from "@/lib/trpc";
import { Badge, Button, DateTime, Skeleton, type Tone } from "@/ui";
import {
  folderLibraryLabel,
  SharePointFolderLinkControl,
  sortFolderLinkTargets,
  type FolderLinkTarget,
} from "./OrderSharePointFolderLink";

/** One destination row (D4 `storage.orderFolders.forOrder` item). */
export type OrderFolderSetView = inferRouterOutputs<AppRouter>["storage"]["orderFolders"]["forOrder"]["items"][number];
export type OrderFolderState = OrderFolderSetView["state"];
export type OrderFolderRoute = OrderFolderSetView["route"];

export const ORDER_FOLDERS_TITLE = "Folders in Microsoft 365";
export const CREATE_FOLDERS_LABEL = "Create folders now";

const STATE_META: Readonly<Record<OrderFolderState, { label: string; tone: Tone; icon: ReactNode }>> = {
  pending: { label: "Waiting to create", tone: "info", icon: <Clock aria-hidden="true" /> },
  created: { label: "Folders ready", tone: "success", icon: <CheckCircle2 aria-hidden="true" /> },
  failed: { label: "Could not create", tone: "danger", icon: <AlertTriangle aria-hidden="true" /> },
  blocked: { label: "Blocked", tone: "warning", icon: <Ban aria-hidden="true" /> },
};

export const ROUTE_LABELS: Readonly<Record<OrderFolderRoute, string>> = {
  order_files: "Order files: every file of this order is copied here",
  phase_files: "Phase file sync: files of the phases that send to this destination",
  order_folders: "Order folders only: the folders are created here, no files are copied",
};

export const SHOW_FOLDERS_LABEL = "Show planned folders";
export const HIDE_FOLDERS_LABEL = "Hide planned folders";
export const PLANNED_FOLDERS_NOTE = "These are the folders the portal will create here, not a confirmation that they exist. Each path starts at this connection's folder.";
/** `templateBase: "missing"`: the default folders were skipped for this destination. */
export const TEMPLATE_BASE_MISSING_TEXT =
  "The default folders were skipped here: the workflow's storage folder setting has no folder for each order (it needs {order_ref} before {phase}). Change the folder setting in the workflow to create them.";
/** `templateBase: "missing"` on an order-folders-only destination: nothing at all is created there (A2). */
export const TEMPLATE_BASE_MISSING_ORDER_FOLDERS_TEXT =
  "No folders are created here: the workflow's storage folder setting has no folder for each order (it needs {order_ref} before {phase}). Change the folder setting in the workflow to create them.";

const KIND_LABELS: Readonly<Record<OrderFolderSetView["kind"], string>> = { sharepoint: "SharePoint", onedrive: "OneDrive for Business" };

/** Plain-language reasons (fixed reason codes from the folder job). Unknown codes get the generic line. */
export const FOLDER_REASON_TEXT: Readonly<Record<string, string>> = {
  ORDER_NOT_LIVE: "This order is in the trash or was deleted, so no folders are created. After a restore they are created again.",
  DESTINATION_INACTIVE: "This destination is turned off, or no longer used for this order. Turn it back on in Storage connections or File sync, then choose Create folders now.",
  PLAN_CHANGED: "The order or this destination changed while the folders were being created. A new attempt is usually queued; if this stays, choose Create folders now.",
  PROVIDER_RETRY: "Microsoft 365 was busy or could not be reached. The portal tries again automatically.",
  PROVIDER_FAILED: "Microsoft 365 refused, or the retries ran out. Check the storage connection, then choose Create folders now.",
  PROVIDER_PATH_TOO_LONG:
    "A folder path is too long for Microsoft 365. Shorten the connection's folder, the workflow's folder setting or the default folder names, then choose Create folders now.",
  INVALID_FOLDER_PLAN: "None of the folders set in the workflow can be used: they are too deep or have names that are not allowed. Fix the folder settings in the workflow and publish a new version.",
};
export const FOLDER_REASON_FALLBACK = "The folders could not be created. Choose Create folders now to try again.";

export function folderReasonText(row: Pick<OrderFolderSetView, "state" | "reasonCode">): string | null {
  if (row.reasonCode && Object.hasOwn(FOLDER_REASON_TEXT, row.reasonCode)) return FOLDER_REASON_TEXT[row.reasonCode] ?? null;
  if (row.state === "failed" || row.state === "blocked") return FOLDER_REASON_FALLBACK;
  return null;
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** Pending with no attempt recorded yet (for example an order saved before this feature). */
export const NOT_CREATED_LABEL = "Not created yet";
export function notCreatedText(canManage: boolean): string {
  return canManage
    ? "Not created yet. Choose Create folders now, or they are created the next time this order changes."
    : "Not created yet. They are created the next time this order changes.";
}
const neverAttempted = (row: Pick<OrderFolderSetView, "state" | "updatedAt">) => row.state === "pending" && !row.updatedAt;

/** Final line after a requested run ends: counts per state, in the badge words. */
export function finishedResultText(items: readonly Pick<OrderFolderSetView, "state">[]): string {
  const count = (state: OrderFolderState) => items.filter((item) => item.state === state).length;
  const parts = [
    count("created") ? `${plural(count("created"), "destination", "destinations")} ready` : "",
    count("failed") ? `${plural(count("failed"), "destination", "destinations")} could not create` : "",
    count("blocked") ? `${plural(count("blocked"), "destination is", "destinations are")} blocked` : "",
  ].filter(Boolean);
  return `Folder creation finished: ${parts.join(", ") || "nothing changed"}.`;
}

/** Automatic refresh window (ms) after Create folders now, a manual reload, or a recent update. */
export const FOLDER_POLL_WINDOW_MS = 120_000;
export const FOLDER_POLL_INTERVAL_MS = 5_000;

/**
 * Pure polling decision: never after a read error; only while a row is pending and either the user started a run
 * within the window or a pending row was updated within the window. Rows never attempted do not poll by themselves.
 */
export function folderPollInterval(
  query: { status: string; items: readonly Pick<OrderFolderSetView, "state" | "updatedAt">[] | undefined },
  watchUntil: number | null,
  now: number = Date.now(),
): number | false {
  if (query.status === "error") return false;
  const pending = (query.items ?? []).filter((item) => item.state === "pending");
  if (!pending.length) return false;
  if (watchUntil !== null && now < watchUntil) return FOLDER_POLL_INTERVAL_MS;
  const recent = pending.some((item) => item.updatedAt && now - Date.parse(item.updatedAt) < FOLDER_POLL_WINDOW_MS);
  return recent ? FOLDER_POLL_INTERVAL_MS : false;
}

/** Replaces the started line when the automatic refresh window ends with a destination still pending. */
export const STILL_WORKING_TEXT = "Still working. Choose Reload to check again.";
export const RELOAD_LABEL = "Reload";

export function ensureResultText(result: { queued: boolean; destinations: number }): string {
  return result.queued
    ? `Folder creation started for ${plural(result.destinations, "destination", "destinations")}. This list updates when it finishes.`
    : "Nothing to create: no Microsoft 365 destination applies to this order.";
}

export interface OrderFoldersPanelProps {
  items: readonly OrderFolderSetView[] | undefined;
  loading?: boolean;
  /** Message when the list could not be read. */
  loadError?: string | null;
  onRetryLoad?: () => void;
  /** Shown as a Reload button next to the status line (after the automatic refresh window ended). */
  onReload?: () => void;
  canManage: boolean;
  onEnsure?: () => void;
  ensuring?: boolean;
  /** Text announced after "Create folders now" succeeded. */
  ensureResult?: string | null;
  ensureError?: string | null;
  /** Increment 19: folder link targets for this order (matched per row by `${connectionPublicId}:${route}`). */
  orderId?: string;
  linkTargets?: readonly FolderLinkTarget[];
  onRequestFolderLink?: (targetId: string) => Promise<{ url: string }>;
}

export function OrderFoldersPanel({
  items,
  loading,
  loadError,
  onRetryLoad,
  onReload,
  canManage,
  onEnsure,
  ensuring = false,
  ensureResult,
  ensureError,
  orderId = "",
  linkTargets,
  onRequestFolderLink,
}: OrderFoldersPanelProps) {
  const uid = useId().replace(/:/g, "");
  const headingId = `${uid}-h`;
  const errorId = `${uid}-err`;
  const sortedTargets = linkTargets ? sortFolderLinkTargets(linkTargets) : [];
  const targetById = new Map(sortedTargets.map((target, index) => [target.targetId, { target, index }]));
  const rawRows = items ?? [];
  const rows =
    sortedTargets.length > 0
      ? [...rawRows].sort((a, b) => {
          const aMeta = targetById.get(`${a.connectionPublicId}:${a.route}`);
          const bMeta = targetById.get(`${b.connectionPublicId}:${b.route}`);
          if (aMeta && bMeta) return aMeta.index - bMeta.index;
          if (aMeta) return -1;
          if (bMeta) return 1;
          return 0;
        })
      : rawRows;
  const matchedRowKeys = new Set(rows.map((row) => `${row.connectionPublicId}:${row.route}`));
  const attachedPhaseTargets = new Map<string, FolderLinkTarget>();
  for (const row of rows) {
    if (row.route === "order_files") {
      const phaseKey = `${row.connectionPublicId}:phase_files`;
      if (!matchedRowKeys.has(phaseKey)) {
        const phaseEntry = targetById.get(phaseKey);
        if (phaseEntry) {
          attachedPhaseTargets.set(row.connectionPublicId, phaseEntry.target);
          matchedRowKeys.add(phaseKey);
        }
      }
    }
  }
  const extraTargets = onRequestFolderLink ? sortedTargets.filter((target) => !matchedRowKeys.has(target.targetId)) : [];
  const showButton = canManage && !loading && !loadError && rows.length > 0;

  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-surface p-4 rp-forced-border" data-rp-order-folders="">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-60">
          <h3 id={headingId} className="flex items-center gap-2 text-base font-semibold text-ink">
            <FolderTree aria-hidden="true" className="size-5 shrink-0 text-action" />
            {ORDER_FOLDERS_TITLE}
          </h3>
          <p className="mt-1 text-sm break-words text-muted">
            The folders set in the workflow are created for this order as soon as it is saved, if they do not exist yet. Existing folders and files are never changed or deleted.
          </p>
        </div>
        {showButton ? (
          <div className="flex min-w-0 flex-col items-start gap-1">
            <Button
              variant="secondary"
              className="min-h-11"
              loading={ensuring}
              disabled={ensuring}
              aria-describedby={ensureError ? errorId : undefined}
              onClick={() => onEnsure?.()}
            >
              <FolderPlus aria-hidden="true" />
              {CREATE_FOLDERS_LABEL}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <p role="status" className="min-w-0 text-sm break-words text-body empty:hidden" data-rp-order-folders-status="">
          {ensuring ? "Starting folder creation…" : (ensureResult ?? "")}
        </p>
        {onReload ? (
          <Button size="sm" variant="ghost" className="min-h-11" onClick={onReload}>
            {RELOAD_LABEL}
          </Button>
        ) : null}
      </div>
      {ensureError ? (
        <p id={errorId} className="flex items-start gap-1.5 text-sm font-medium break-words text-danger" data-rp-order-folders-error="">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{ensureError}</span>
        </p>
      ) : null}

      {loading ? (
        <div role="status" aria-label="Loading Microsoft 365 folders" className="flex flex-col gap-2">
          <Skeleton className="h-16" />
          <span className="sr-only">Loading Microsoft 365 folders</span>
        </div>
      ) : loadError ? (
        <div className="flex flex-wrap items-center gap-2 text-sm text-body" role="alert">
          <span className="min-w-0 break-words">Folder information could not be loaded. {loadError}</span>
          {onRetryLoad ? (
            <Button size="sm" variant="ghost" className="min-h-11" onClick={onRetryLoad}>
              Try again
            </Button>
          ) : null}
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm break-words text-muted" data-rp-order-folders-empty="">
          No Microsoft 365 destination applies to this order, so no folders are created. Folders are made for SharePoint or OneDrive connections assigned to order files, and for phase file sync destinations chosen in the workflow.
        </p>
      ) : (
        <ul aria-label="Microsoft 365 destinations" className="flex min-w-0 flex-col gap-2">
          {rows.map((row) => {
            const linkTarget = targetById.get(`${row.connectionPublicId}:${row.route}`)?.target;
            const extraPhaseTarget = row.route === "order_files" ? attachedPhaseTargets.get(row.connectionPublicId) : undefined;
            return (
              <FolderRow
                canManage={canManage}
                key={`${row.connectionPublicId}-${row.route}`}
                row={row}
                orderId={orderId}
                linkTarget={linkTarget}
                extraPhaseTarget={extraPhaseTarget}
                onRequestFolderLink={onRequestFolderLink}
              />
            );
          })}
        </ul>
      )}
      {extraTargets.length > 0 && onRequestFolderLink ? (
        <ul aria-label="Additional SharePoint folder links" className="flex min-w-0 flex-col gap-2">
          {extraTargets.map((target) => (
            <li
              key={target.targetId}
              className="flex min-w-0 flex-col gap-2 rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 rp-forced-border"
            >
              <p className="font-medium break-words text-ink">{folderLibraryLabel(target)}</p>
              <SharePointFolderLinkControl
                target={target}
                orderId={orderId}
                placement="row"
                onRequestLink={onRequestFolderLink}
              />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function FolderRow({
  row,
  canManage,
  orderId,
  linkTarget,
  extraPhaseTarget,
  onRequestFolderLink,
}: {
  row: OrderFolderSetView;
  canManage: boolean;
  orderId: string;
  linkTarget?: FolderLinkTarget;
  extraPhaseTarget?: FolderLinkTarget;
  onRequestFolderLink?: (targetId: string) => Promise<{ url: string }>;
}) {
  const fresh = neverAttempted(row);
  const meta = fresh ? { ...STATE_META.pending, label: NOT_CREATED_LABEL } : (STATE_META[row.state] ?? STATE_META.pending);
  const reason = fresh ? notCreatedText(canManage) : folderReasonText(row);
  const kind = Object.hasOwn(KIND_LABELS, row.kind) ? KIND_LABELS[row.kind] : null;
  const displayName = row.name.trim() || "Unnamed destination";
  const headingLabel = row.route === "order_folders" ? `${displayName} (folders only)` : displayName;
  return (
    <li className="min-w-0 rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 rp-forced-border" data-rp-order-folder-row={row.state}>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-48">
          <p className="font-medium break-words text-ink">{headingLabel}</p>
          {kind ? <p className="text-xs text-muted">{kind}</p> : null}
        </div>
        <Badge tone={meta.tone} icon={meta.icon} className="whitespace-normal">
          {meta.label}
        </Badge>
      </div>
      <dl className="mt-2 grid min-w-0 grid-cols-1 gap-x-3 gap-y-1 text-sm xs:grid-cols-[minmax(6rem,auto)_1fr]">
        <dt className="text-muted">Used for</dt>
        <dd className="min-w-0 break-words text-body">{ROUTE_LABELS[row.route] ?? row.route}</dd>
        <dt className="text-muted">Folders</dt>
        <dd className="min-w-0 break-words text-body">
          {plural(row.folderCount, "folder", "folders")}
          {row.skippedInvalid > 0 ? `; ${plural(row.skippedInvalid, "folder was", "folders were")} left out because the folder setting is not valid` : ""}
        </dd>
        <dt className="text-muted">Last updated</dt>
        <dd className="min-w-0 text-body">{row.updatedAt ? <DateTime value={row.updatedAt} format="datetime" /> : "Not yet"}</dd>
      </dl>
      {reason ? (
        <p className="mt-2 flex items-start gap-1.5 text-sm break-words text-body" data-rp-order-folder-reason="">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
          <span>{reason}</span>
        </p>
      ) : null}
      {row.templateBase === "missing" ? (
        <p className="mt-2 flex items-start gap-1.5 text-sm break-words text-body" data-rp-order-folder-template-missing="">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
          <span>{row.route === "order_folders" ? TEMPLATE_BASE_MISSING_ORDER_FOLDERS_TEXT : TEMPLATE_BASE_MISSING_TEXT}</span>
        </p>
      ) : null}
      {row.paths ? <FolderPaths name={displayName} paths={row.paths} /> : null}
      {(linkTarget || extraPhaseTarget) && onRequestFolderLink ? (
        <div className="mt-3 flex flex-col gap-3 border-t border-line pt-2.5">
          {linkTarget ? (
            <SharePointFolderLinkControl
              target={linkTarget}
              orderId={orderId}
              placement="row"
              onRequestLink={onRequestFolderLink}
            />
          ) : null}
          {extraPhaseTarget ? (
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-xs font-medium text-muted">Phase files folder</p>
              <SharePointFolderLinkControl
                target={extraPhaseTarget}
                orderId={orderId}
                placement="row"
                onRequestLink={onRequestFolderLink}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * "Show planned folders" disclosure: a real button with aria-expanded/aria-controls; the note and list are rendered
 * only while open.
 * Paths wrap anywhere (long names, no horizontal scroll at 320 px). Hidden when the destination has no paths.
 */
function FolderPaths({ name, paths }: { name: string; paths: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (paths.length === 0) return null;
  return (
    <div className="mt-2 min-w-0" data-rp-order-folder-paths="">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="min-h-11 whitespace-normal"
        aria-expanded={open}
        aria-controls={listId}
        trailingIcon={<ChevronDown aria-hidden="true" className={open ? "rotate-180 motion-safe:transition-transform" : "motion-safe:transition-transform"} />}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? HIDE_FOLDERS_LABEL : SHOW_FOLDERS_LABEL} ({paths.length}){" "}
        <span className="sr-only">for {name}</span>
      </Button>
      <div id={listId} hidden={!open} className="mt-1 min-w-0 rounded-[var(--radius-control)] border border-line bg-surface p-2 rp-forced-border">
        {open ? (
          <>
            <p className="text-xs break-words text-muted">{PLANNED_FOLDERS_NOTE}</p>
            <ul aria-label={`Planned folders for ${name}`} className="ph-no-capture mt-2 flex min-w-0 flex-col gap-1" data-clarity-mask="true">
              {paths.map((path, index) => (
                <li key={`${index}-${path}`} className="min-w-0 font-mono text-xs leading-5 break-words text-body [overflow-wrap:anywhere]">
                  {path}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Connected section for the console order file sync tab. Refreshes automatically only within a short window after
 * Create folders now (or a manual reload, or a recent update), never after a read error.
 */
export function OrderFoldersSection({
  orderId,
  canManage,
  pollWindowMs = FOLDER_POLL_WINDOW_MS,
  linkTargets,
  onRequestFolderLink,
}: {
  orderId: string;
  canManage: boolean;
  /** Automatic refresh window; tests pass a short one. */
  pollWindowMs?: number;
  linkTargets?: readonly FolderLinkTarget[];
  onRequestFolderLink?: (targetId: string) => Promise<{ url: string }>;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Set while a requested run is being followed: the started line is replaced by the final state when no row is pending. */
  const [watching, setWatching] = useState<{ until: number; text: string; expired: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  /** Follows a run for one window; when it ends, the status line says so instead of keeping a stale "started". */
  function follow(text: string) {
    const until = Date.now() + pollWindowMs;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setWatching((current) => (current && current.until === until ? { ...current, expired: true } : current)), pollWindowMs);
    setWatching({ until, text, expired: false });
  }
  const query = useQuery(
    trpc.storage.orderFolders.forOrder.queryOptions(
      { orderPublicId: orderId },
      {
        staleTime: 15_000,
        refetchInterval: (current) =>
          folderPollInterval({ status: current.state.status, items: current.state.data?.items }, watching?.until ?? null),
      },
    ),
  );
  const ensure = useMutation(trpc.storage.orderFolders.ensureNow.mutationOptions());

  async function handleEnsure() {
    setError(null);
    setResult(null);
    clearTimeout(timer.current);
    setWatching(null);
    try {
      const outcome = await ensure.mutateAsync({ orderPublicId: orderId });
      // Read the list first so the started line is never judged against the rows from before the request.
      await queryClient.invalidateQueries({ queryKey: trpc.storage.orderFolders.forOrder.queryKey({ orderPublicId: orderId }) });
      if (outcome.queued) follow(ensureResultText(outcome));
      else setResult(ensureResultText(outcome));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  const items = query.data?.items;
  const stillPending = !!items?.some((item) => item.state === "pending");
  const shown = watching ? (stillPending ? (watching.expired ? STILL_WORKING_TEXT : watching.text) : finishedResultText(items ?? [])) : result;
  const reload = () => {
    if (watching) follow(watching.text);
    void query.refetch();
  };

  return (
    <OrderFoldersPanel
      items={items}
      loading={query.isPending}
      loadError={query.isError ? errorMessage(query.error) : null}
      onRetryLoad={reload}
      onReload={watching?.expired && stillPending && !query.isError ? reload : undefined}
      canManage={canManage}
      onEnsure={() => void handleEnsure()}
      ensuring={ensure.isPending}
      ensureResult={shown}
      ensureError={error}
      orderId={orderId}
      linkTargets={linkTargets}
      onRequestFolderLink={onRequestFolderLink}
    />
  );
}
