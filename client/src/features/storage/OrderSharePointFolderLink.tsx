/**
 * Increment 19 — "Open SharePoint folder" two-step control for the console order header and SharePoint sync tab.
 *
 * Security & privacy invariants (INCREMENT_19_CONTRACT.md R17–R21, DL2):
 *  - Console-only: never rendered or queried in the customer area.
 *  - `storage.orderFolders.openLink` is called through the vanilla tRPC client (`useTRPCClient()`), NEVER `useMutation`
 *    or `useQuery`, so neither TanStack Query's QueryCache nor MutationCache ever holds the returned address.
 *  - The returned URL lives in local React state only, is re-checked for `https:` before rendering, is masked for
 *    PostHog (`ph-no-capture`) and Microsoft Clarity (`data-clarity-mask="true"`), and is cleared on unmount, on
 *    order/target change, and after 5 minutes (configurable for tests).
 *  - Never calls `window.open` after an await: renders a real `<a target="_blank" rel="noopener noreferrer"
 *    referrerPolicy="no-referrer">` in place and moves focus to it.
 */
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { roleHasCapability } from "@shared/capabilities";
import { useSession } from "@/lib/session";
import { safeError, useTRPCClient } from "@/lib/trpc";
import { Button, buttonClasses } from "@/ui";
import { cn } from "@/ui/cn";

export type FolderLinkKind = "sharepoint" | "onedrive";
export type FolderLinkRoute = "order_files" | "phase_files" | "order_folders";

export type FolderLinkReason =
  | "STORAGE_FOLDER_LINK_NO_DESTINATION"
  | "STORAGE_FOLDER_LINK_NO_ORDER_FOLDER"
  | "STORAGE_FOLDER_LINK_NOT_CREATED"
  | "STORAGE_FOLDER_LINK_NO_PATH"
  | "STORAGE_FOLDER_LINK_NOT_FOUND"
  | "STORAGE_FOLDER_LINK_DENIED"
  | "STORAGE_FOLDER_LINK_BUSY"
  | "STORAGE_FOLDER_LINK_UNAVAILABLE"
  | "STORAGE_FOLDER_LINK_ADDRESS_REFUSED"
  | "STORAGE_FOLDER_LINK_UNSUPPORTED";

export interface FolderLinkTarget {
  targetId: string;
  connectionName: string;
  kind: FolderLinkKind;
  route: FolderLinkRoute;
  primary: boolean;
  available: boolean;
  reasonCode: FolderLinkReason | null;
}

export interface FolderLinksResult {
  items: FolderLinkTarget[];
}

export type FolderLinkPlacement = "header" | "sync-tab" | "row";

/** Default lifetime for a resolved folder URL in local component state (5 minutes, R19). */
export const FOLDER_LINK_LIFETIME_MS = 5 * 60 * 1000;

export const FOLDER_LINK_BUSY_LABEL = "Finding folder…";
export const FOLDER_LINK_READY_ANNOUNCEMENT = "Folder link ready";
export const FOLDER_LINK_ACCESS_NOTE = "Opens in Microsoft 365. You need your own access to this library; the portal does not share it.";
export const SEE_SYNC_TAB_LABEL = "See SharePoint sync";
export const SEE_ALL_FOLDERS_LABEL = "See all folders on the SharePoint sync tab";

const KNOWN_REASONS = new Set<FolderLinkReason>([
  "STORAGE_FOLDER_LINK_NO_DESTINATION",
  "STORAGE_FOLDER_LINK_NO_ORDER_FOLDER",
  "STORAGE_FOLDER_LINK_NOT_CREATED",
  "STORAGE_FOLDER_LINK_NO_PATH",
  "STORAGE_FOLDER_LINK_NOT_FOUND",
  "STORAGE_FOLDER_LINK_DENIED",
  "STORAGE_FOLDER_LINK_BUSY",
  "STORAGE_FOLDER_LINK_UNAVAILABLE",
  "STORAGE_FOLDER_LINK_ADDRESS_REFUSED",
  "STORAGE_FOLDER_LINK_UNSUPPORTED",
]);

const ROUTE_RANK: Readonly<Record<FolderLinkRoute, number>> = {
  order_files: 0,
  phase_files: 1,
  order_folders: 2,
};

export function findFolderButtonLabel(kind: FolderLinkKind): string {
  return kind === "onedrive" ? "Find OneDrive folder" : "Find SharePoint folder";
}

export function openFolderLinkLabel(kind: FolderLinkKind): string {
  return kind === "onedrive" ? "Open OneDrive folder" : "Open SharePoint folder";
}

export function folderLibraryLabel(target: Pick<FolderLinkTarget, "connectionName" | "route">): string {
  const base = target.connectionName.trim() || "Microsoft 365";
  return target.route === "order_folders" ? `${base} (folders only)` : base;
}

/** Client-side safety re-check (R19): accept only well-formed `https:` URLs without control characters. */
export function isSafeHttpsFolderUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (raw.length === 0 || raw.length > 2048) return false;
  if (raw.trim() !== raw) return false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function formatBusyWaitText(seconds: number): string {
  const n = Math.max(1, Math.ceil(seconds));
  return n === 1 ? "Microsoft 365 is busy. Try again in 1 second." : `Microsoft 365 is busy. Try again in ${n} seconds.`;
}

export function folderLinkReasonText(
  reasonCode: FolderLinkReason | null | undefined,
  placement: FolderLinkPlacement,
  retryAfterSeconds?: number,
): string {
  switch (reasonCode) {
    case "STORAGE_FOLDER_LINK_NO_ORDER_FOLDER":
      return "This workflow's storage folder has no folder for each order, so there is no order folder to open.";
    case "STORAGE_FOLDER_LINK_NOT_CREATED":
      return "The order's folder hasn't been created in Microsoft 365 yet.";
    case "STORAGE_FOLDER_LINK_NO_PATH":
      return placement === "header"
        ? "No folder can be built for this order. See the SharePoint sync tab."
        : "No folder can be built for this order.";
    case "STORAGE_FOLDER_LINK_NOT_FOUND":
      return "The folder wasn't found in Microsoft 365. It may have been moved, renamed or deleted there. Create folders now makes a new, empty folder; nothing is moved.";
    case "STORAGE_FOLDER_LINK_DENIED":
      return "The portal's Microsoft 365 connection can no longer read this library. Ask an administrator to check Storage connections.";
    case "STORAGE_FOLDER_LINK_BUSY":
      return formatBusyWaitText(retryAfterSeconds ?? 30);
    case "STORAGE_FOLDER_LINK_ADDRESS_REFUSED":
      return "Microsoft 365 returned an address the portal doesn't trust, so it isn't shown. Ask an administrator to check Storage connections.";
    case "STORAGE_FOLDER_LINK_UNSUPPORTED":
      return "This storage connection has no folder link.";
    case "STORAGE_FOLDER_LINK_UNAVAILABLE":
    case "STORAGE_FOLDER_LINK_NO_DESTINATION":
    default:
      return "Microsoft 365 couldn't be reached. Try again later.";
  }
}

function parsePositiveSeconds(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.min(600, Math.ceil(raw));
  }
  if (typeof raw === "string" && /^[0-9]{1,4}$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    return parsed > 0 ? Math.min(600, parsed) : null;
  }
  return null;
}

export function extractFolderLinkError(error: unknown): { reasonCode: FolderLinkReason; retryAfterSeconds?: number } {
  const safe = safeError(error) as
    | (ReturnType<typeof safeError> & { retryAfterSeconds?: unknown; details?: { retryAfterSeconds?: unknown } })
    | undefined;
  const direct = error as { reasonCode?: unknown; retryAfterSeconds?: unknown; meta?: { response?: Response } } | undefined;
  const rawCode = safe?.reasonCode ?? (typeof direct?.reasonCode === "string" ? direct.reasonCode : undefined);

  const isKnown = typeof rawCode === "string" && KNOWN_REASONS.has(rawCode as FolderLinkReason);
  let reasonCode: FolderLinkReason = isKnown
    ? (rawCode as FolderLinkReason)
    : safe?.domainCode === "RATE_LIMITED"
      ? "STORAGE_FOLDER_LINK_BUSY"
      : "STORAGE_FOLDER_LINK_UNAVAILABLE";

  if (reasonCode === "STORAGE_FOLDER_LINK_BUSY") {
    const headerRetry = direct?.meta?.response?.headers?.get?.("Retry-After");
    const retryAfterSeconds =
      parsePositiveSeconds(safe?.details?.retryAfterSeconds) ??
      parsePositiveSeconds(safe?.retryAfterSeconds) ??
      parsePositiveSeconds(direct?.retryAfterSeconds) ??
      parsePositiveSeconds(headerRetry) ??
      30;
    return { reasonCode, retryAfterSeconds };
  }

  // Fallback for non-typed generic rate-limit responses.
  if (safe?.domainCode === "RATE_LIMITED") {
    reasonCode = "STORAGE_FOLDER_LINK_BUSY";
    const retryAfterSeconds = parsePositiveSeconds(safe?.details?.retryAfterSeconds) ?? 30;
    return { reasonCode, retryAfterSeconds };
  }

  return { reasonCode };
}

/** Sorts targets with the primary target first, then R7 route order (`order_files`, `phase_files`, `order_folders`). */
export function sortFolderLinkTargets(items: readonly FolderLinkTarget[]): FolderLinkTarget[] {
  return [...items].sort((a, b) => {
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    const rankDiff = (ROUTE_RANK[a.route] ?? 9) - (ROUTE_RANK[b.route] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    const nameDiff = a.connectionName.localeCompare(b.connectionName, undefined, { sensitivity: "base" });
    if (nameDiff !== 0) return nameDiff;
    return a.targetId.localeCompare(b.targetId);
  });
}

/**
 * Typed runtime bridge to `storage.orderFolders.links` and `storage.orderFolders.openLink`.
 * Uses the vanilla tRPC client for `openLink` so the returned URL never enters any React Query cache (DL2).
 */
interface OrderFolderLinksProcedureClient {
  storage?: {
    orderFolders?: {
      links?: { query: (input: { orderPublicId: string }) => Promise<FolderLinksResult> };
      openLink?: { mutate: (input: { orderPublicId: string; targetId: string }) => Promise<{ url: string }> };
    };
  };
}

export function useOrderFolderLinks(orderId: string, enabled: boolean) {
  const trpcClient = useTRPCClient() as unknown as OrderFolderLinksProcedureClient;
  const { view } = useSession();
  const canUse =
    enabled &&
    Boolean(orderId) &&
    view.status === "full" &&
    roleHasCapability(view.role, "orders.read_all") &&
    roleHasCapability(view.role, "files.manage");

  const query = useQuery<FolderLinksResult>({
    queryKey: ["storage", "orderFolders", "links", orderId],
    queryFn: async () => {
      const proc = trpcClient.storage?.orderFolders?.links;
      if (!proc) return { items: [] };
      return proc.query({ orderPublicId: orderId });
    },
    enabled: canUse,
    retry: false,
  });

  const openLink = useCallback(
    async (targetId: string): Promise<{ url: string }> => {
      const proc = trpcClient.storage?.orderFolders?.openLink;
      if (!proc) {
        throw { reasonCode: "STORAGE_FOLDER_LINK_UNAVAILABLE" };
      }
      return proc.mutate({ orderPublicId: orderId, targetId });
    },
    [orderId, trpcClient],
  );

  return {
    items: query.data?.items ?? [],
    isPending: canUse && query.isPending,
    isError: query.isError,
    canUse,
    openLink,
  };
}

export interface SharePointFolderLinkControlProps {
  target: FolderLinkTarget;
  orderId: string;
  placement: FolderLinkPlacement;
  syncTabHref?: string;
  showAllFoldersLink?: boolean;
  onRequestLink: (targetId: string) => Promise<{ url: string }>;
  lifetimeMs?: number;
}

/**
 * Two-step "Find SharePoint folder" -> "Open SharePoint folder" control.
 * Holds any resolved URL in local React state only and clears it on unmount, order/target change, or timeout.
 */
export function SharePointFolderLinkControl(props: SharePointFolderLinkControlProps) {
  return (
    <SharePointFolderLinkControlInner
      key={`${props.orderId}:${props.target.targetId}`}
      {...props}
    />
  );
}

function SharePointFolderLinkControlInner({
  target,
  placement,
  syncTabHref,
  showAllFoldersLink = false,
  onRequestLink,
  lifetimeMs = FOLDER_LINK_LIFETIME_MS,
}: SharePointFolderLinkControlProps) {
  const uid = useId().replace(/:/g, "");
  const reasonId = `${uid}-reason`;
  const errorId = `${uid}-error`;

  const [phase, setPhase] = useState<"idle" | "busy" | "ready">("idle");
  const [readyUrl, setReadyUrl] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{ reasonCode: FolderLinkReason; message: string } | null>(null);
  const [throttleRemaining, setThrottleRemaining] = useState<number>(0);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>("");

  const linkRef = useRef<HTMLAnchorElement | null>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const libLabel = folderLibraryLabel(target);
  const findText = findFolderButtonLabel(target.kind);
  const openText = openFolderLinkLabel(target.kind);

  // Track unmount so in-flight promises never update state after unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  // Expire resolved URL after lifetimeMs (default 5 minutes, R19).
  useEffect(() => {
    if (phase !== "ready" || !readyUrl) return;
    const timer = window.setTimeout(() => {
      setReadyUrl(null);
      setPhase("idle");
      setLiveAnnouncement("");
    }, lifetimeMs);
    return () => window.clearTimeout(timer);
  }, [phase, readyUrl, lifetimeMs]);

  // Move focus to the rendered anchor as soon as it replaces the button (R19).
  useEffect(() => {
    if (phase === "ready" && readyUrl) {
      linkRef.current?.focus();
    }
  }, [phase, readyUrl]);

  // Countdown timer for BUSY cool-down (R11). No automatic retry when it reaches 0.
  const isThrottled = throttleRemaining > 0;
  useEffect(() => {
    if (!isThrottled) return;
    const interval = window.setInterval(() => {
      setThrottleRemaining((prev) => {
        if (prev <= 1) {
          window.clearInterval(interval);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [isThrottled]);

  const handleFind = async () => {
    if (!target.available || phase === "busy" || throttleRemaining > 0) return;
    const seq = ++requestSeqRef.current;
    setPhase("busy");
    setReadyUrl(null);
    setErrorState(null);
    setLiveAnnouncement(FOLDER_LINK_BUSY_LABEL);

    try {
      const result = await onRequestLink(target.targetId);
      if (!mountedRef.current || requestSeqRef.current !== seq) return;

      if (!result || !isSafeHttpsFolderUrl(result.url)) {
        const message = folderLinkReasonText("STORAGE_FOLDER_LINK_ADDRESS_REFUSED", placement);
        setPhase("idle");
        setReadyUrl(null);
        setErrorState({ reasonCode: "STORAGE_FOLDER_LINK_ADDRESS_REFUSED", message });
        setLiveAnnouncement(message);
        return;
      }

      setReadyUrl(result.url);
      setPhase("ready");
      setErrorState(null);
      setLiveAnnouncement(FOLDER_LINK_READY_ANNOUNCEMENT);
    } catch (error) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      const parsed = extractFolderLinkError(error);
      setPhase("idle");
      setReadyUrl(null);

      if (parsed.reasonCode === "STORAGE_FOLDER_LINK_BUSY") {
        const waitSeconds = parsed.retryAfterSeconds ?? 30;
        const message = formatBusyWaitText(waitSeconds);
        setThrottleRemaining(waitSeconds);
        setErrorState({ reasonCode: "STORAGE_FOLDER_LINK_BUSY", message });
        setLiveAnnouncement(message);
        return;
      }

      const message = folderLinkReasonText(parsed.reasonCode, placement);
      setErrorState({ reasonCode: parsed.reasonCode, message });
      setLiveAnnouncement(message);
    }
  };

  const hintWidthClass = placement === "header" ? "max-w-xs" : "max-w-prose";
  const showSyncLink = Boolean(
    placement === "header" &&
      syncTabHref &&
      (!target.available || errorState?.reasonCode === "STORAGE_FOLDER_LINK_NOT_FOUND"),
  );
  const showAccessNote =
    (placement === "header" && phase === "ready" && Boolean(readyUrl)) ||
    (placement !== "header" && target.available);

  const activeErrorMessage = isThrottled ? formatBusyWaitText(throttleRemaining) : errorState?.message ?? null;

  return (
    <div
      className={cn(
        "ph-no-capture flex min-w-0 flex-col gap-1.5",
        placement === "header" ? "items-start sm:items-end" : "items-start",
      )}
      data-clarity-mask="true"
      data-rp-sharepoint-link={placement}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {!target.available ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="min-h-11 whitespace-normal"
            disabled
            aria-describedby={reasonId}
          >
            {findText}{" "}
            <span className="sr-only">for {libLabel}</span>
          </Button>
        ) : phase === "ready" && readyUrl ? (
          <a
            ref={linkRef}
            href={readyUrl}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
            className={cn(buttonClasses("secondary", "sm"), "ph-no-capture min-h-11 whitespace-normal")}
            data-clarity-mask="true"
          >
            {openText}{" "}
            <span className="sr-only">for {libLabel} (opens in a new tab)</span>
            <ExternalLink aria-hidden="true" className="size-4 shrink-0" />
          </a>
        ) : (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="min-h-11 whitespace-normal"
            loading={phase === "busy"}
            disabled={phase === "busy" || isThrottled}
            aria-busy={phase === "busy" || undefined}
            aria-describedby={activeErrorMessage ? errorId : undefined}
            onClick={() => void handleFind()}
          >
            {phase === "busy" ? (
              FOLDER_LINK_BUSY_LABEL
            ) : (
              <>
                {findText}{" "}
                <span className="sr-only">for {libLabel}</span>
              </>
            )}
          </Button>
        )}
      </div>

      {!target.available ? (
        <p id={reasonId} className={cn("min-w-0 text-xs break-words text-body", hintWidthClass)}>
          {folderLinkReasonText(target.reasonCode, placement)}
        </p>
      ) : activeErrorMessage ? (
        <p id={errorId} className={cn("min-w-0 text-xs tabular-nums break-words text-body", hintWidthClass)}>
          {activeErrorMessage}
        </p>
      ) : null}

      {showAccessNote ? (
        <p className={cn("min-w-0 text-xs break-words text-body", hintWidthClass)}>{FOLDER_LINK_ACCESS_NOTE}</p>
      ) : null}

      {showSyncLink && syncTabHref ? (
        <Link
          href={syncTabHref}
          className="inline-flex min-h-11 items-center text-xs font-semibold break-words text-action underline underline-offset-2 hover:no-underline"
        >
          {SEE_SYNC_TAB_LABEL}
        </Link>
      ) : null}

      {placement === "header" && showAllFoldersLink && syncTabHref ? (
        <Link
          href={syncTabHref}
          className="inline-flex min-h-11 items-center text-xs font-semibold break-words text-action underline underline-offset-2 hover:no-underline"
        >
          {SEE_ALL_FOLDERS_LABEL}
        </Link>
      ) : null}

      <span role="status" aria-live="polite" aria-atomic="true" className="ph-no-capture sr-only" data-clarity-mask="true">
        {liveAnnouncement}
      </span>
    </div>
  );
}

/**
 * Console order header action (`OrderDetailView.tsx`, `PageHeader.actions`).
 * Shows the primary target only (R17 / H3). Renders nothing when there is no primary item or no permission.
 */
export function OrderSharePointHeaderAction({ orderId, syncTabHref }: { orderId: string; syncTabHref: string }) {
  const { items, openLink } = useOrderFolderLinks(orderId, true);
  const primary = useMemo(() => items.find((item) => item.primary && item.route !== "order_folders") ?? null, [items]);
  if (!primary) return null;

  return (
    <SharePointFolderLinkControl
      target={primary}
      orderId={orderId}
      placement="header"
      syncTabHref={syncTabHref}
      showAllFoldersLink={items.length > 1}
      onRequestLink={openLink}
    />
  );
}
