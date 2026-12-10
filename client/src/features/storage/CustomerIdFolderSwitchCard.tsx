/**
 * Administrator action on Integrations -> Order folders (/admin/storage/order-folders)
 * for Increment 18 R21 + R31:
 *   - "Use customer-ID folders for existing orders" (admin + storage.manage + fresh step-up +
 *     confirmation dialog explaining nothing in Microsoft 365 is moved, renamed, or deleted +
 *     per-dialog idempotency key).
 *   - Paged "Earlier folder paths" dialog, shown only after fresh step-up, rendered as plain
 *     text with analytics masking, and cleared from both component state and the React Query
 *     cache on dialog close and unmount.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@server/trpc/root";
import { createIdempotencyKey, CryptoUnavailableError } from "@/lib/idempotencyKey";
import { errorMessage, useTRPC, useTRPCClient } from "@/lib/trpc";
import {
  Button,
  Callout,
  Card,
  ConfirmDialog,
  DateTime,
  Dialog,
  StepUpCancelledError,
  useStepUp,
  useToast,
} from "@/ui";

type FileSyncOutputs = inferRouterOutputs<AppRouter>["storage"]["fileSync"];
export type EarlierRootItem = FileSyncOutputs["earlierRoots"]["items"][number];
export type RootLayoutStatusView = FileSyncOutputs["rootLayoutStatus"];
export type SwitchRootLayoutResult = FileSyncOutputs["switchRootLayout"];

const EARLIER_ROOTS_PAGE_SIZE = 25;

/**
 * Generates a URL-safe CSPRNG idempotency key matching /^[A-Za-z0-9_-]{16,80}$/.
 */
export function generateSwitchIdempotencyKey(): string {
  return createIdempotencyKey();
}

export function CustomerIdFolderSwitchCard() {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const toast = useToast();

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [switchResult, setSwitchResult] = useState<SwitchRootLayoutResult | null>(null);
  const [status, setStatus] = useState<RootLayoutStatusView | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [earlierOpen, setEarlierOpen] = useState(false);
  const [earlierItems, setEarlierItems] = useState<EarlierRootItem[]>([]);
  const [earlierNextCursor, setEarlierNextCursor] = useState<string | null>(null);
  const [earlierLoading, setEarlierLoading] = useState(false);
  const [earlierLoadingMore, setEarlierLoadingMore] = useState(false);
  const [earlierError, setEarlierError] = useState<string | null>(null);

  const switchTriggerRef = useRef<HTMLButtonElement>(null);
  const earlierTriggerRef = useRef<HTMLButtonElement>(null);

  const evictEarlierRootsCache = useCallback(() => {
    queryClient.removeQueries({
      queryKey: trpc.storage.fileSync.earlierRoots.pathKey(),
    });
  }, [queryClient, trpc]);

  const clearEarlierRoots = useCallback(() => {
    setEarlierItems([]);
    setEarlierNextCursor(null);
    setEarlierError(null);
    evictEarlierRootsCache();
  }, [evictEarlierRootsCache]);

  // R31: never keep earlier-folder paths in the query cache after leaving the page.
  useEffect(() => {
    return () => {
      evictEarlierRootsCache();
    };
  }, [evictEarlierRootsCache]);

  function handleOpenConfirm() {
    setActionError(null);
    try {
      setIdempotencyKey(generateSwitchIdempotencyKey());
    } catch (error) {
      setActionError(
        error instanceof CryptoUnavailableError
          ? error.message
          : "Could not switch existing order folders.",
      );
      return;
    }
    setConfirmOpen(true);
  }

  async function handleConfirmSwitch() {
    let key = idempotencyKey;
    if (!key) {
      try {
        key = generateSwitchIdempotencyKey();
      } catch (error) {
        setConfirmOpen(false);
        setActionError(
          error instanceof CryptoUnavailableError
            ? error.message
            : "Could not switch existing order folders.",
        );
        return;
      }
    }
    setConfirmOpen(false);
    setActionError(null);
    setSwitching(true);
    try {
      const result = await stepUp.run(() =>
        client.storage.fileSync.switchRootLayout.mutate({
          confirm: true,
          idempotencyKey: key,
        }),
      );
      setSwitchResult(result);
      toast.show({
        tone: "success",
        title: "Customer-ID folders queued for existing orders.",
      });

      // Refresh status counts while step-up is fresh (best-effort).
      try {
        const nextStatus = await client.storage.fileSync.rootLayoutStatus.query();
        setStatus(nextStatus);
      } catch {
        // Non-fatal: the queued banner still displays result.legacyRoots.
      }
    } catch (error) {
      if (error instanceof StepUpCancelledError) return;
      setActionError(errorMessage(error, "Could not switch existing order folders."));
    } finally {
      setSwitching(false);
    }
  }

  async function handleOpenEarlierRoots() {
    setActionError(null);
    setEarlierError(null);
    setEarlierLoading(true);
    try {
      const page = await stepUp.run(() =>
        client.storage.fileSync.earlierRoots.query({
          limit: EARLIER_ROOTS_PAGE_SIZE,
        }),
      );
      setEarlierItems(page.items);
      setEarlierNextCursor(page.nextCursor);
      setEarlierOpen(true);
    } catch (error) {
      if (error instanceof StepUpCancelledError) return;
      setActionError(errorMessage(error, "Could not load earlier folder paths."));
    } finally {
      setEarlierLoading(false);
    }
  }

  async function handleLoadMoreEarlierRoots() {
    if (!earlierNextCursor || earlierLoadingMore) return;
    setEarlierError(null);
    setEarlierLoadingMore(true);
    try {
      const page = await stepUp.run(() =>
        client.storage.fileSync.earlierRoots.query({
          cursor: earlierNextCursor,
          limit: EARLIER_ROOTS_PAGE_SIZE,
        }),
      );
      setEarlierItems((prev) => [...prev, ...page.items]);
      setEarlierNextCursor(page.nextCursor);
    } catch (error) {
      if (error instanceof StepUpCancelledError) return;
      setEarlierError(errorMessage(error, "Could not load more earlier folder paths."));
    } finally {
      setEarlierLoadingMore(false);
    }
  }

  function handleEarlierOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setEarlierOpen(false);
      clearEarlierRoots();
    } else {
      setEarlierOpen(true);
    }
  }

  return (
    <>
      <Card
        title="Customer-ID order folders"
        headingLevel={2}
        description="New orders copy files into customer-ID folders. Existing orders keep their earlier folder until you switch them."
      >
        <div className="flex min-w-0 flex-col gap-4">
          <p className="text-sm text-muted">
            Later copies go to{" "}
            <code className="break-all text-ink">
              {"customers/<customer ID>/orders/<order reference>"}
            </code>
            . Files already copied stay where they are; nothing is moved or deleted.
          </p>

          {actionError ? (
            <Callout tone="danger" title="Could not complete folder action">
              {actionError}
            </Callout>
          ) : null}

          {switchResult ? (
            <Callout tone="success" title="Customer-ID folders queued for existing orders">
              {switchResult.legacyRoots === 0
                ? "All existing orders already use customer-ID folders."
                : `${switchResult.legacyRoots} existing ${
                    switchResult.legacyRoots === 1 ? "order is" : "orders are"
                  } queued to use customer-ID folders for later copies.`}
              {status ? (
                <span className="mt-1 block text-xs text-muted">
                  {`${status.customerIdRoots} using customer-ID folders, ${status.legacyRoots} remaining on earlier folders, ${status.switchedRoots} switched with earlier paths recorded.`}
                </span>
              ) : null}
            </Callout>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              ref={switchTriggerRef}
              type="button"
              variant="secondary"
              onClick={handleOpenConfirm}
              disabled={switching}
              loading={switching}
            >
              Use customer-ID folders for existing orders
            </Button>
            <Button
              ref={earlierTriggerRef}
              type="button"
              variant="secondary"
              onClick={() => void handleOpenEarlierRoots()}
              disabled={earlierLoading}
              loading={earlierLoading}
            >
              View earlier folder paths
            </Button>
          </div>
        </div>
      </Card>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Use customer-ID folders for existing orders?"
        description="Later copies go to customers/<customer ID>/orders/<order reference>. Files already copied stay where they are; nothing is moved or deleted."
        confirmLabel="Switch existing orders"
        cancelLabel="Cancel"
        returnFocusRef={switchTriggerRef}
        onConfirm={handleConfirmSwitch}
      />

      <Dialog
        open={earlierOpen}
        onOpenChange={handleEarlierOpenChange}
        size="lg"
        title="Earlier folder paths"
        description="Orders switched to customer-ID folders list their earlier path below so you can tidy earlier folders in Microsoft 365 by hand. Nothing in Microsoft 365 is moved or deleted."
        returnFocusRef={earlierTriggerRef}
        footer={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {earlierNextCursor ? (
              <Button
                type="button"
                variant="secondary"
                onClick={() => void handleLoadMoreEarlierRoots()}
                disabled={earlierLoadingMore}
                loading={earlierLoadingMore}
              >
                Load more
              </Button>
            ) : null}
            <Button
              type="button"
              variant="primary"
              onClick={() => handleEarlierOpenChange(false)}
            >
              Close
            </Button>
          </div>
        }
      >
        <div className="ph-no-capture flex min-w-0 flex-col gap-3" data-clarity-mask="true">
          {earlierError ? (
            <Callout tone="danger" title="Could not load more paths">
              {earlierError}
            </Callout>
          ) : null}

          {earlierItems.length === 0 ? (
            <p className="text-sm text-muted">No earlier folder paths are recorded.</p>
          ) : (
            <ul className="divide-y divide-line rounded-[var(--radius-control)] border border-line bg-surface">
              {earlierItems.map((item) => (
                <li
                  key={`${item.orderPublicId}:${item.earlierPath}`}
                  className="flex min-w-0 flex-col gap-1.5 px-3 py-2.5 text-sm"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-medium text-ink [overflow-wrap:anywhere]">
                      {item.orderPublicId}
                    </span>
                    {item.switchedAt ? (
                      <span className="text-xs text-muted">
                        Switched <DateTime value={item.switchedAt} />
                      </span>
                    ) : null}
                  </div>
                  <dl className="grid grid-cols-1 gap-1 text-xs sm:grid-cols-[max-content_1fr] sm:gap-x-3">
                    <div className="contents">
                      <dt className="font-medium text-muted">Earlier folder</dt>
                      <dd className="min-w-0 font-mono text-ink [overflow-wrap:anywhere]">
                        {item.earlierPath}
                      </dd>
                    </div>
                    <div className="contents">
                      <dt className="font-medium text-muted">Current folder</dt>
                      <dd className="min-w-0 font-mono text-ink [overflow-wrap:anywhere]">
                        {item.currentPath}
                      </dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Dialog>
    </>
  );
}
