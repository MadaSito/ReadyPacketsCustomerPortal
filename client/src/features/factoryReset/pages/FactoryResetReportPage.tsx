/**
 * Factory reset report page (/admin/factory-reset/report/:runId).
 * Loads any terminal or historical factory reset run report by runId.
 */
import { useQuery } from "@tanstack/react-query";
import { useRoute } from "wouter";
import { ErrorState, PageHeader, Skeleton } from "@/ui";
import { useFactoryResetApi } from "../api";
import { RunReportPanel } from "../components/RunReportPanel";

export default function FactoryResetReportPage() {
  const api = useFactoryResetApi();
  const [, params] = useRoute("/admin/factory-reset/report/:runId");
  const runId = params?.runId ?? "";

  const reportQuery = useQuery({
    queryKey: ["factoryReset", "report", runId],
    queryFn: () => api.report({ runId }),
    enabled: runId.length > 0,
  });

  return (
    <>
      <PageHeader
        title="Factory reset report"
        description="Recorded outcome, removed counts, skipped items, and evidence delivery summary."
      />
      {reportQuery.isError ? (
        <ErrorState error={reportQuery.error} onRetry={() => void reportQuery.refetch()} />
      ) : null}
      {reportQuery.isPending ? <Skeleton lines={6} /> : null}
      {reportQuery.data ? <RunReportPanel run={reportQuery.data} /> : null}
    </>
  );
}
