/**
 * Factory reset console page (/admin/factory-reset).
 * Orchestrates readiness checks, preview + confirmation, scheduled cancel window,
 * staged execution (start/continue/abandon), and final report views against the frozen r2.1 API.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { errorMessage, safeError } from "@/lib/trpc";
import { Callout, ErrorState, formatDateTime, PageHeader, Skeleton, StepUpCancelledError, useStepUp } from "@/ui";
import {
  isTerminalRun,
  REASON_FALLBACK_MESSAGES,
  useFactoryResetApi,
  type ConfirmInput,
  type PreviewView,
  type ReasonCode,
  type ResetOptions,
  type RunView,
} from "../api";
import { PreviewConfirmPanel } from "../components/PreviewConfirmPanel";
import { ReadinessPanel } from "../components/ReadinessPanel";
import { RunActivePanel } from "../components/RunActivePanel";
import { RunReportPanel } from "../components/RunReportPanel";

const DEFAULT_OPTIONS: ResetOptions = {
  staff: false,
  backups: false,
  configuration: false,
};

function formatFactoryResetError(error: unknown): { code: ReasonCode | null; message: string } {
  const safe = safeError(error);
  const code = (safe?.domainCode as ReasonCode | undefined) ?? null;
  const windowEndsAt =
    code === "WINDOW_OPEN" && typeof safe?.details?.windowEndsAt === "string"
      ? safe.details.windowEndsAt
      : null;
  const baseMessage =
    safe?.safeMessage ??
    (code && REASON_FALLBACK_MESSAGES[code]) ??
    errorMessage(error, "The factory reset action could not be completed.");
  if (windowEndsAt) {
    const formattedEnd = formatDateTime(windowEndsAt);
    if (!baseMessage.includes(formattedEnd)) {
      return { code, message: `${baseMessage} The cancel window ends at ${formattedEnd}.` };
    }
  }
  return { code, message: baseMessage };
}

export default function FactoryResetPage() {
  const api = useFactoryResetApi();
  const qc = useQueryClient();
  const stepUp = useStepUp();

  const [options, setOptions] = useState<ResetOptions>(DEFAULT_OPTIONS);
  const [preview, setPreview] = useState<PreviewView | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [confirmPending, setConfirmPending] = useState(false);
  const [confirmRecovering, setConfirmRecovering] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [previewStale, setPreviewStale] = useState(false);
  const [terminalRun, setTerminalRun] = useState<RunView | null>(null);
  const [actionPending, setActionPending] = useState<"cancel" | "start" | "continue" | "abandon" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [errorNonce, setErrorNonce] = useState(0);
  const [pendingFocusView, setPendingFocusView] = useState<"readiness" | "preview" | "active" | "report" | null>(null);
  const [focusNonce, setFocusNonce] = useState(0);
  const panelContainerRef = useRef<HTMLDivElement | null>(null);
  const lastRunHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const lastActiveRunIdRef = useRef<string | null>(null);
  const handledEndedRunIdRef = useRef<string | null>(null);
  const awaitingFallbackReadinessFocusRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const readinessQuery = useQuery({
    queryKey: ["factoryReset", "readiness"],
    queryFn: () => api.readiness(),
  });

  const hasReadinessOpenRun = Boolean(readinessQuery.data?.openRun);
  const currentQuery = useQuery({
    queryKey: ["factoryReset", "current"],
    queryFn: () => api.current(),
    enabled: hasReadinessOpenRun || confirmPending || confirmRecovering,
    refetchInterval: (query) => {
      if (confirmPending || confirmRecovering) return 3_000;
      if (query.state.status === "success") {
        const state = query.state.data?.state;
        return state === "scheduled" || state === "running" || state === "paused" || state === "failed"
          ? 5_000
          : false;
      }
      const openState = readinessQuery.data?.openRun?.state;
      return openState === "scheduled" || openState === "running" || openState === "paused" || openState === "failed"
        ? 5_000
        : false;
    },
  });

  const refreshAll = async () => {
    await qc.invalidateQueries({ queryKey: ["factoryReset"] });
  };

  const previewMutation = useMutation({
    mutationFn: (nextOptions: ResetOptions) => api.preview({ options: nextOptions }),
    onMutate: () => {
      setPreviewError(null);
      setConfirmError(null);
      setConfirmRecovering(false);
      setPreviewStale(false);
    },
    onSuccess: (data) => {
      setPreview(data);
    },
    onError: (error) => {
      setPreviewError(formatFactoryResetError(error).message);
    },
  });

  const handleConfirm = async (input: ConfirmInput) => {
    setConfirmError(null);
    setConfirmRecovering(false);
    setPreviewStale(false);
    setConfirmPending(true);
    try {
      const run = await stepUp.run(() => api.confirm(input), {
        reason: "Scheduling a factory reset requires fresh administrator verification.",
      });
      setPendingFocusView(isTerminalRun(run) ? "report" : "active");
      if (!isTerminalRun(run)) {
        qc.setQueryData(["factoryReset", "current"], run);
      }
      setPreview(null);
      setConfirmRecovering(false);
      if (isTerminalRun(run)) {
        setTerminalRun(run);
      } else {
        setTerminalRun(null);
      }
      await refreshAll();
    } catch (error) {
      if (error instanceof StepUpCancelledError) return;
      const formatted = formatFactoryResetError(error);
      if (formatted.code === null) {
        // Confirm can take up to ~100s while evidence is delivered; a proxy timeout or network drop
        // may happen after the server already scheduled the run. Poll read-only `current` to recover.
        setConfirmRecovering(true);
        const latest = await currentQuery.refetch();
        if (latest.data && !isTerminalRun(latest.data)) {
          setPendingFocusView("active");
          setPreview(null);
          setConfirmRecovering(false);
          setConfirmError(null);
          await refreshAll();
          return;
        }
      }
      setConfirmError(formatted.message);
      if (formatted.code === "PREVIEW_STALE") {
        setPreviewStale(true);
      }
    } finally {
      setConfirmPending(false);
    }
  };

  const runAction = async (
    kind: "cancel" | "start" | "continue" | "abandon",
    reason: string,
    fn: () => Promise<RunView>,
  ) => {
    setActionError(null);
    setActionPending(kind);
    try {
      const updated = await stepUp.run(fn, { reason });
      if (isTerminalRun(updated)) {
        lastActiveRunIdRef.current = null;
        handledEndedRunIdRef.current = updated.runId;
        qc.setQueryData(["factoryReset", "current"], null);
        setPendingFocusView("report");
        setFocusNonce((n) => n + 1);
        setTerminalRun(updated);
      } else {
        qc.setQueryData(["factoryReset", "current"], updated);
        setPendingFocusView("active");
        setFocusNonce((n) => n + 1);
      }
      await refreshAll();
    } catch (error) {
      if (error instanceof StepUpCancelledError) return;
      setActionError(formatFactoryResetError(error).message);
      setErrorNonce((n) => n + 1);
    } finally {
      setActionPending(null);
    }
  };

  const readiness = readinessQuery.data;
  const effectiveOptions: ResetOptions =
    readiness?.installationKind === "docker" ? { ...options, backups: false } : options;
  const openRun =
    currentQuery.isSuccess ? currentQuery.data : (readiness?.openRun ?? null);
  const activeRun = openRun && !isTerminalRun(openRun) ? openRun : null;

  type PanelView = "readiness" | "preview" | "active" | "report";
  const currentView: PanelView | null = activeRun
    ? "active"
    : terminalRun
      ? "report"
      : preview
        ? "preview"
        : readiness
          ? "readiness"
          : null;
  const shouldAutoFocus =
    currentView !== null && pendingFocusView === currentView;

  const currentData = currentQuery.data;
  const currentSucceeded = currentQuery.isSuccess;
  const refetchReadiness = readinessQuery.refetch;
  const lastRunId = readiness?.lastRun?.runId ?? null;

  useEffect(() => {
    if (activeRun) {
      lastActiveRunIdRef.current = activeRun.runId;
      handledEndedRunIdRef.current = null;
      awaitingFallbackReadinessFocusRef.current = false;
      return;
    }

    const endedRunId = lastActiveRunIdRef.current;
    if (endedRunId && terminalRun?.runId === endedRunId) {
      lastActiveRunIdRef.current = null;
      handledEndedRunIdRef.current = endedRunId;
      return;
    }

    if (
      !endedRunId ||
      !currentSucceeded ||
      handledEndedRunIdRef.current === endedRunId ||
      actionPending !== null ||
      preview !== null
    ) {
      return;
    }

    handledEndedRunIdRef.current = endedRunId;
    lastActiveRunIdRef.current = null;

    const activeEl = document.activeElement;
    const focusWasInPanelOrBody =
      activeEl === null ||
      activeEl === document.body ||
      Boolean(panelContainerRef.current?.contains(activeEl));

    void (async () => {
      const canStillFocus = () => {
        const el = document.activeElement;
        return (
          focusWasInPanelOrBody &&
          (el === null || el === document.body || Boolean(panelContainerRef.current?.contains(el)))
        );
      };

      try {
        if (currentData && isTerminalRun(currentData) && currentData.runId === endedRunId) {
          if (!mountedRef.current) return;
          if (canStillFocus()) {
            setPendingFocusView("report");
            setFocusNonce((n) => n + 1);
          }
          setTerminalRun(currentData);
          void qc.invalidateQueries({ queryKey: ["factoryReset", "readiness"] });
          return;
        }

        const report = await api.report({ runId: endedRunId });
        if (!mountedRef.current) return;
        if (canStillFocus()) {
          setPendingFocusView("report");
          setFocusNonce((n) => n + 1);
        }
        setTerminalRun(report);
        void qc.invalidateQueries({ queryKey: ["factoryReset", "readiness"] });
      } catch {
        if (!mountedRef.current) return;
        awaitingFallbackReadinessFocusRef.current = focusWasInPanelOrBody;
        await refetchReadiness();
        if (!mountedRef.current) return;
        if (awaitingFallbackReadinessFocusRef.current && lastRunHeadingRef.current && canStillFocus()) {
          lastRunHeadingRef.current.focus();
          awaitingFallbackReadinessFocusRef.current = false;
        }
      }
    })();
  }, [activeRun, actionPending, api, currentData, currentSucceeded, preview, qc, refetchReadiness, terminalRun?.runId]);

  useEffect(() => {
    if (awaitingFallbackReadinessFocusRef.current && currentView === "readiness" && lastRunHeadingRef.current) {
      const activeEl = document.activeElement;
      const focusInPanelOrBody =
        activeEl === null ||
        activeEl === document.body ||
        Boolean(panelContainerRef.current?.contains(activeEl));
      if (focusInPanelOrBody) {
        lastRunHeadingRef.current.focus();
      }
      awaitingFallbackReadinessFocusRef.current = false;
    } else if (currentView !== "readiness") {
      awaitingFallbackReadinessFocusRef.current = false;
    }
  }, [currentView, lastRunId]);

  return (
    <>
      <PageHeader
        title="Factory reset"
        description="Erase operational data and start fresh while keeping the audit log and administrator accounts."
      />

      {readinessQuery.isError ? (
        <ErrorState error={readinessQuery.error} onRetry={() => void readinessQuery.refetch()} />
      ) : null}

      {readinessQuery.isPending ? <Skeleton lines={6} /> : null}

      {previewError ? (
        <div className="mb-4">
          <Callout tone="danger" title="Could not generate preview" live="assertive">
            {previewError}
          </Callout>
        </div>
      ) : null}

      <div ref={panelContainerRef} className="min-w-0">
      {activeRun ? (
        <RunActivePanel
          run={activeRun}
          actionPending={actionPending}
          actionError={actionError}
          errorNonce={errorNonce}
          autoFocusHeading={shouldAutoFocus}
          focusNonce={focusNonce}
          onCancel={() =>
            void runAction(
              "cancel",
              "Cancelling a scheduled factory reset requires fresh verification.",
              () => api.cancel({ runId: activeRun.runId }),
            )
          }
          onStart={() =>
            void runAction(
              "start",
              "Starting a factory reset requires fresh administrator verification.",
              () => api.start({ runId: activeRun.runId }),
            )
          }
          onContinue={() =>
            void runAction(
              "continue",
              "Continuing a factory reset may require fresh administrator verification.",
              () => api.continue({ runId: activeRun.runId }),
            )
          }
          onAbandon={(confirmationHost) =>
            void runAction(
              "abandon",
              "Abandoning a factory reset requires fresh administrator verification.",
              () => api.abandon({ runId: activeRun.runId, confirmationHost }),
            )
          }
          onRefresh={() => {
            void currentQuery.refetch();
            void readinessQuery.refetch();
          }}
          refreshing={currentQuery.isFetching || readinessQuery.isFetching}
        />
      ) : terminalRun ? (
        <RunReportPanel
          run={terminalRun}
          autoFocusHeading={shouldAutoFocus}
          focusNonce={focusNonce}
          onStartAnother={() => {
            lastActiveRunIdRef.current = null;
            handledEndedRunIdRef.current = terminalRun.runId;
            setPendingFocusView("readiness");
            setFocusNonce((n) => n + 1);
            setTerminalRun(null);
            setPreview(null);
            setConfirmRecovering(false);
            void readinessQuery.refetch();
          }}
        />
      ) : preview ? (
        <PreviewConfirmPanel
          preview={preview}
          installationKind={readinessQuery.data?.installationKind}
          confirmPending={confirmPending}
          confirmRecovering={confirmRecovering}
          confirmError={confirmError}
          previewStale={previewStale}
          refreshPending={previewMutation.isPending}
          autoFocusHeading={shouldAutoFocus}
          focusNonce={focusNonce}
          onConfirm={(input) => void handleConfirm(input)}
          onRefreshPreview={() => {
            setPendingFocusView(null);
            previewMutation.mutate(effectiveOptions);
          }}
          onBack={() => {
            setPendingFocusView("readiness");
            setFocusNonce((n) => n + 1);
            setPreview(null);
            setConfirmError(null);
            setConfirmRecovering(false);
            setPreviewStale(false);
          }}
        />
      ) : readiness ? (
        <ReadinessPanel
          readiness={readiness}
          options={effectiveOptions}
          onOptionsChange={setOptions}
          onPreview={() => {
            setPendingFocusView("preview");
            setFocusNonce((n) => n + 1);
            previewMutation.mutate(effectiveOptions);
          }}
          previewPending={previewMutation.isPending}
          onRefresh={() => void readinessQuery.refetch()}
          refreshing={readinessQuery.isFetching}
          autoFocusHeading={shouldAutoFocus}
          focusNonce={focusNonce}
          lastRunHeadingRef={lastRunHeadingRef}
        />
      ) : null}
      </div>
    </>
  );
}
