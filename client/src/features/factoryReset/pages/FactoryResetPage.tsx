/**
 * Factory reset console page (/admin/factory-reset).
 * Orchestrates readiness checks, preview + confirmation, scheduled cancel window,
 * staged execution (start/continue/abandon), and final report views against the frozen r2.1 API.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage, safeError } from "@/lib/trpc";
import { Callout, ErrorState, PageHeader, Skeleton, StepUpCancelledError, useStepUp } from "@/ui";
import {
  isTerminalRunState,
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
  if (safe?.safeMessage) return { code, message: safe.safeMessage };
  if (code && REASON_FALLBACK_MESSAGES[code]) {
    return { code, message: REASON_FALLBACK_MESSAGES[code] };
  }
  return { code, message: errorMessage(error, "The factory reset action could not be completed.") };
}

export default function FactoryResetPage() {
  const api = useFactoryResetApi();
  const qc = useQueryClient();
  const stepUp = useStepUp();

  const [options, setOptions] = useState<ResetOptions>(DEFAULT_OPTIONS);
  const [preview, setPreview] = useState<PreviewView | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [confirmPending, setConfirmPending] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [previewStale, setPreviewStale] = useState(false);
  const [terminalRun, setTerminalRun] = useState<RunView | null>(null);
  const [actionPending, setActionPending] = useState<"cancel" | "start" | "continue" | "abandon" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const readinessQuery = useQuery({
    queryKey: ["factoryReset", "readiness"],
    queryFn: () => api.readiness(),
    refetchInterval: (query) => {
      const openState = query.state.data?.openRun?.state;
      return openState === "scheduled" || openState === "running" || openState === "paused" ? 5_000 : false;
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
    setPreviewStale(false);
    setConfirmPending(true);
    try {
      const run = await stepUp.run(() => api.confirm(input), {
        reason: "Scheduling a factory reset requires fresh administrator verification.",
      });
      setPreview(null);
      if (isTerminalRunState(run.state)) {
        setTerminalRun(run);
      } else {
        setTerminalRun(null);
      }
      await refreshAll();
    } catch (error) {
      if (error instanceof StepUpCancelledError) return;
      const formatted = formatFactoryResetError(error);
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
      if (isTerminalRunState(updated.state)) {
        setTerminalRun(updated);
      }
      await refreshAll();
    } catch (error) {
      if (error instanceof StepUpCancelledError) return;
      setActionError(formatFactoryResetError(error).message);
    } finally {
      setActionPending(null);
    }
  };

  const readiness = readinessQuery.data;
  const openRun = readiness?.openRun ?? null;
  const activeRun = openRun && !isTerminalRunState(openRun.state) ? openRun : null;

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

      {activeRun ? (
        <RunActivePanel
          run={activeRun}
          actionPending={actionPending}
          actionError={actionError}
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
          onRefresh={() => void readinessQuery.refetch()}
          refreshing={readinessQuery.isFetching}
        />
      ) : terminalRun ? (
        <RunReportPanel
          run={terminalRun}
          onStartAnother={() => {
            setTerminalRun(null);
            setPreview(null);
            void readinessQuery.refetch();
          }}
        />
      ) : preview ? (
        <PreviewConfirmPanel
          key={preview.previewToken}
          preview={preview}
          confirmPending={confirmPending}
          confirmError={confirmError}
          previewStale={previewStale}
          onConfirm={(input) => void handleConfirm(input)}
          onRefreshPreview={() => previewMutation.mutate(options)}
          onBack={() => {
            setPreview(null);
            setConfirmError(null);
            setPreviewStale(false);
          }}
        />
      ) : readiness ? (
        <ReadinessPanel
          readiness={readiness}
          options={options}
          onOptionsChange={setOptions}
          onPreview={() => previewMutation.mutate(options)}
          previewPending={previewMutation.isPending}
          onRefresh={() => void readinessQuery.refetch()}
          refreshing={readinessQuery.isFetching}
        />
      ) : null}
    </>
  );
}
