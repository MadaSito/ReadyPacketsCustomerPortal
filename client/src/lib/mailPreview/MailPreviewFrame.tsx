/**
 * Increment 14 (D6 / D7 / A4 / A6) — Shared sandboxed mail preview frame
 * for `/admin/email-branding` and `/admin/email-templates/:templateKey`.
 *
 * Security invariants:
 * - Loads `GET /api/mail/preview/<previewId>` ONLY when `previewId` matches the exact
 *   32-character base64url token format (`^[A-Za-z0-9_-]{32}$`).
 * - Renders `<iframe sandbox="" referrerPolicy="no-referrer">` (opaque origin, no scripts,
 *   no forms, no top navigation); dedicated response CSP is enforced by the server.
 * - Hosted demo ("preview profile", header-carried session): an iframe `src` cannot send
 *   the preview session header and tokens must never appear in a URL, so the iframe is
 *   skipped in favour of the plain-text preview and an installed-portal note (A6).
 * - Proactively renews active previews before the 60 s server TTL with a bounded count
 *   and displays an explicit "Preview expired" notice with a manual refresh button once expired.
 */
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAuthApi } from "@/lib/authApi";
import { apiUrl, RUNTIME } from "@/lib/runtime";
import { Button, Callout, cn, InertMailPreview, Skeleton, Tabs } from "@/ui";

export const MAIL_PREVIEW_PATH = "/api/mail/preview" as const;
export const MAIL_PREVIEW_TTL_MS = 60_000;
export const MAIL_PREVIEW_RENEW_AFTER_MS = 45_000;
export const MAIL_PREVIEW_MAX_AUTO_RENEWALS = 3;
export const HOSTED_PREVIEW_FALLBACK_NOTE = "The styled preview is available on the installed portal.";

const PREVIEW_ID_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const PRESENTATION_QUERY_KEY = ["rp", "platform", "presentation"] as const;
const HEIGHT_CLASSES = { sm: "h-64", md: "h-96", lg: "h-[36rem]" } as const;

export function isMailPreviewId(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length === 32 && PREVIEW_ID_PATTERN.test(value);
}

export function mailPreviewSrc(previewId: string | null | undefined): string | null {
  if (!isMailPreviewId(previewId)) return null;
  return apiUrl(`${MAIL_PREVIEW_PATH}/${previewId}`);
}

export interface MailPreviewFrameProps {
  /** Accessible name of the preview frame, e.g. "Live e-mail branding preview". */
  title: string;
  /** Server-issued 32-char base64url preview token (`GET /api/mail/preview/<previewId>`). */
  previewId?: string | null;
  /** Optional structure-only HTML fallback when `previewId` is absent. */
  fallbackHtml?: string;
  /** Plain-text rendering returned by the preview mutation. */
  text: string;
  /** When false, renders only the plain-text region (e.g. plain-text-only templates). */
  showHtmlTab?: boolean;
  /** Frame height preset. */
  height?: "sm" | "md" | "lg";
  /** Optional width cap in pixels (360 phone / 640 desktop); fluidly clamped via `max-w-full` at 320 px. */
  frameWidthPx?: 360 | 640;
  /** Surrounds the preview frame with a dark backdrop (`#0D1B2A`) to inspect contrast. */
  darkFraming?: boolean;
  /** True while the initial or refreshed preview mutation is in flight. */
  loading?: boolean;
  /** Requests a fresh `previewId` from the server (used for bounded proactive renewal and manual refresh). */
  onRefresh?: () => void;
  /** Optional helper text shown directly above the frame. */
  helperNote?: ReactNode;
  /** Optional override for deterministic unit testing of the hosted preview profile fallback. */
  previewProfile?: boolean;
}

export function MailPreviewFrame({
  title,
  previewId,
  fallbackHtml,
  text,
  showHtmlTab = true,
  height = "md",
  frameWidthPx,
  darkFraming = false,
  loading = false,
  onRefresh,
  helperNote,
  previewProfile,
}: MailPreviewFrameProps) {
  const api = useAuthApi();
  const presentation = useQuery({
    queryKey: PRESENTATION_QUERY_KEY,
    queryFn: () => api.presentation(),
    enabled: previewProfile === undefined && !RUNTIME.preview,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const isHostedPreview = previewProfile ?? (RUNTIME.preview || presentation.data?.preview === true);

  const src = mailPreviewSrc(previewId);
  const [expiredPreviewId, setExpiredPreviewId] = useState<string | null>(null);

  const onRefreshRef = useRef(onRefresh);
  const autoRenewalsRef = useRef(0);
  const pendingAutoRenewalRef = useRef(false);
  const lastPreviewIdRef = useRef<string | null | undefined>(undefined);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const focusRefreshOnExpiryRef = useRef(false);
  const [needsHorizontalScroll, setNeedsHorizontalScroll] = useState(false);

  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  useEffect(() => {
    if (!isMailPreviewId(previewId)) return;
    if (lastPreviewIdRef.current !== previewId) {
      lastPreviewIdRef.current = previewId;
      if (pendingAutoRenewalRef.current) {
        pendingAutoRenewalRef.current = false;
      } else {
        autoRenewalsRef.current = 0;
      }
    }
  }, [previewId]);

  const isExpired = Boolean(src && previewId && expiredPreviewId === previewId);

  useEffect(() => {
    if (isExpired && focusRefreshOnExpiryRef.current) {
      focusRefreshOnExpiryRef.current = false;
      refreshButtonRef.current?.focus();
    }
  }, [isExpired]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!frameWidthPx || !el || isHostedPreview || !src || isExpired) {
      setNeedsHorizontalScroll(false);
      return;
    }
    const measure = (entries?: ResizeObserverEntry[]) => {
      if (el.scrollWidth > 0 && el.clientWidth > 0) {
        setNeedsHorizontalScroll(el.scrollWidth > el.clientWidth + 1);
        return;
      }
      const entryWidth = entries?.[0]?.contentRect.width;
      const available = entryWidth && entryWidth > 0 ? entryWidth : el.clientWidth;
      setNeedsHorizontalScroll(available > 0 && available < frameWidthPx);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => measure(entries));
    observer.observe(el);
    return () => observer.disconnect();
  }, [darkFraming, frameWidthPx, isExpired, isHostedPreview, src]);

  useEffect(() => {
    if (isHostedPreview || !src || !previewId || isExpired) return;

    const expiryTimer = window.setTimeout(() => {
      focusRefreshOnExpiryRef.current = Boolean(
        typeof document !== "undefined" &&
          iframeRef.current &&
          document.activeElement === iframeRef.current,
      );
      setExpiredPreviewId(previewId);
    }, MAIL_PREVIEW_TTL_MS);

    let renewTimer: number | undefined;
    if (onRefreshRef.current && autoRenewalsRef.current < MAIL_PREVIEW_MAX_AUTO_RENEWALS) {
      renewTimer = window.setTimeout(() => {
        if (typeof document !== "undefined") {
          if (document.visibilityState === "hidden") return;
          if (iframeRef.current && document.activeElement === iframeRef.current) return;
        }
        const refresh = onRefreshRef.current;
        if (!refresh) return;
        autoRenewalsRef.current += 1;
        pendingAutoRenewalRef.current = true;
        refresh();
      }, MAIL_PREVIEW_RENEW_AFTER_MS);
    }

    return () => {
      window.clearTimeout(expiryTimer);
      if (renewTimer !== undefined) window.clearTimeout(renewTimer);
    };
  }, [isHostedPreview, isExpired, previewId, src]);

  const handleManualRefresh = () => {
    autoRenewalsRef.current = 0;
    pendingAutoRenewalRef.current = false;
    setExpiredPreviewId(null);
    onRefreshRef.current?.();
  };

  const textRegion = (
    // A scrollable region must be reachable by keyboard (WCAG 2.1.1), so the <pre> takes focus.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <pre role="region" tabIndex={0} aria-label={`${title}, plain text`} className={cn("overflow-auto rounded-[var(--radius-card)] border border-line bg-surface-sunken p-4 font-mono text-sm break-words whitespace-pre-wrap text-body", HEIGHT_CLASSES[height])}>
      {text}
    </pre>
  );

  if (!showHtmlTab) {
    return textRegion;
  }

  if (isHostedPreview) {
    return (
      <div className="flex min-w-0 flex-col gap-3">
        <Callout tone="info" live="polite">
          {HOSTED_PREVIEW_FALLBACK_NOTE}
        </Callout>
        {textRegion}
      </div>
    );
  }

  if (!src && fallbackHtml) {
    return <InertMailPreview title={title} html={fallbackHtml} text={text} height={height} />;
  }

  const isLoadingFrame = !isExpired && !src && Boolean(loading);

  const htmlContent = (
    <div className="flex min-w-0 flex-col gap-3">
      <span className="sr-only" role="status" aria-live="polite">
        {isLoadingFrame ? "Loading preview…" : ""}
      </span>
      {helperNote ? <div className="text-sm break-words text-muted">{helperNote}</div> : null}
      {isExpired ? (
        <Callout tone="info" live="polite" title="Preview expired">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>Refresh the preview to load a new frame.</span>
            {onRefresh ? (
              <Button
                ref={refreshButtonRef}
                type="button"
                size="sm"
                variant="secondary"
                leadingIcon={<RefreshCw className="size-4" aria-hidden="true" />}
                loading={loading}
                onClick={handleManualRefresh}
              >
                Refresh preview
              </Button>
            ) : null}
          </div>
        </Callout>
      ) : src ? (
        <div className="min-w-0 space-y-2">
          {needsHorizontalScroll && frameWidthPx ? (
            <p className="text-xs text-muted">
              {`Scroll horizontally inside the preview box to inspect the full ${frameWidthPx} px layout.`}
            </p>
          ) : null}
          {/* When the frame is wider than its container, make the scroll box keyboard-reachable (WCAG 2.1.1). */}
          <div
            ref={scrollContainerRef}
            role={needsHorizontalScroll ? "region" : undefined}
            tabIndex={needsHorizontalScroll ? 0 : undefined}
            aria-label={needsHorizontalScroll ? `${title} (scrolls horizontally)` : undefined}
            data-preview-framing={darkFraming ? "dark" : "light"}
            className={cn(
              "w-full max-w-full min-w-0 overflow-x-auto rounded-[var(--radius-card)] transition-colors",
              needsHorizontalScroll && "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action",
              darkFraming ? "border border-line bg-[#0D1B2A] p-2.5" : "p-1.5",
            )}
          >
            <div
              data-preview-width={frameWidthPx}
              style={frameWidthPx ? { width: `${frameWidthPx}px` } : undefined}
              className={cn(frameWidthPx ? "mx-auto shrink-0" : "w-full min-w-0")}
            >
              {/* Sandboxed preview documents can exceed the frame height; tabIndex=0 lets keyboard users scroll (WCAG 2.1.1). */}
              <iframe
                ref={iframeRef}
                key={previewId}
                title={title}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                tabIndex={0}
                sandbox=""
                referrerPolicy="no-referrer"
                src={src}
                className={cn(
                  "block w-full rounded-[var(--radius-card)] border border-line bg-surface",
                  darkFraming && "focus-visible:outline-[var(--color-teal-light)]",
                  HEIGHT_CLASSES[height],
                )}
              />
            </div>
          </div>
        </div>
      ) : isLoadingFrame ? (
        <div>
          <Skeleton className={cn("w-full rounded-[var(--radius-card)]", HEIGHT_CLASSES[height])} />
        </div>
      ) : (
        <Callout tone="info" live="polite">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>Preview is not ready yet.</span>
            {onRefresh ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leadingIcon={<RefreshCw className="size-4" aria-hidden="true" />}
                onClick={handleManualRefresh}
              >
                Refresh preview
              </Button>
            ) : null}
          </div>
        </Callout>
      )}
    </div>
  );

  return (
    <Tabs
      label={`${title}: view`}
      items={[
        { value: "html", label: "Message preview", content: htmlContent },
        { value: "text", label: "Plain text", content: textRegion },
      ]}
    />
  );
}
