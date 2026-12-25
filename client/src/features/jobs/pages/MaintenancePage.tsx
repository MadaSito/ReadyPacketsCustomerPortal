import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "wouter";
import { errorMessage, useTRPC } from "@/lib/trpc";
import {
  Badge, Button, Callout, Card, ConfirmDialog, ErrorState, KeyValueList, PageHeader,
  Skeleton, StepUpCancelledError, useStepUp,
} from "@/ui";
import { CustomerMaintenanceControls } from "./CustomerMaintenanceControls";
import { ScheduleAttentionCallouts } from "../ScheduleAttentionCallouts";

export default function MaintenancePage() {
  const trpc = useTRPC();
  const qc = useQueryClient();
  const stepUp = useStepUp();
  const query = useQuery(trpc.jobs.admin.maintenance.queryOptions(undefined, { refetchInterval: 5_000 }));
  const awaitingQuery = useQuery(trpc.jobs.admin.awaitingReconciliation.queryOptions(undefined, { refetchInterval: 5_000 }));
  const setMaintenance = useMutation(trpc.jobs.admin.setMaintenance.mutationOptions());
  const [expectedActive, setExpectedActive] = useState<boolean | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const status = query.data as
    | (NonNullable<typeof query.data> & {
        factoryReset?: { state: string; stage: string | null; stageIndex: number; stageCount: number } | null;
      })
    | undefined;
  const factoryResetGate = status?.factoryReset ?? null;
  const awaitingTotal = awaitingQuery.data?.total ?? 0;
  const blocked = Boolean((status?.active && (status.running || status.unresolved)) || (status?.active && factoryResetGate));
  const confirm = async () => {
    if (expectedActive === null) return;
    setError(null);
    setMessage(null);
    try {
      const updated = await stepUp.run(() => setMaintenance.mutateAsync({ active: !expectedActive, expectedActive }),
        { reason: "Changing maintenance mode requires fresh verification." });
      setMessage(updated.active ? "Maintenance is on. Workers will not start new jobs." : "Maintenance is off. Workers can start queued jobs.");
      void qc.invalidateQueries(trpc.jobs.admin.pathFilter());
      void qc.invalidateQueries(trpc.jobs.maintenanceBanner.pathFilter());
    } catch (failure) {
      if (failure instanceof StepUpCancelledError) return;
      setError(errorMessage(failure));
      throw failure;
    }
  };
  return <>
    <PageHeader title="Maintenance" description="Manage customer access and background worker admission independently." />
    <ScheduleAttentionCallouts />
    <CustomerMaintenanceControls />
    {query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : null}
    {query.isPending ? <Skeleton lines={5} /> : null}
    {message ? <Callout tone="success" live="polite">{message}</Callout> : null}
    {factoryResetGate ? (
      <div className="mb-4">
        <Callout title="Factory reset holds the system gate" tone="danger" live="polite">
          <p>
            {factoryResetGate.state === "scheduled"
              ? "A factory reset is scheduled and holds the system gate. Maintenance mode cannot be ended until the reset finishes, is cancelled, or is abandoned."
              : factoryResetGate.state === "unknown"
                ? "Factory reset state could not be verified and holds the system gate. Maintenance mode stays on until the reset state is resolved."
                : `A factory reset is ${factoryResetGate.state} at stage ${factoryResetGate.stageIndex} of ${factoryResetGate.stageCount}. Maintenance mode stays on until the reset finishes or is abandoned.`}
          </p>
          <div className="mt-3">
            <Button asChild variant="secondary" size="sm">
              <Link href="/admin/factory-reset">Open factory reset</Link>
            </Button>
          </div>
        </Callout>
      </div>
    ) : null}
    {status ? <div className="grid min-w-0 gap-4">
      <Card title="Queue admission" actions={<Badge tone={status.active ? "warning" : "success"}>{status.active ? "Maintenance on" : "Open"}</Badge>}>
        <KeyValueList columns={2} items={[
          { label: "Running jobs", value: <span className="tabular-nums">{status.running}</span> },
          { label: "Unresolved outcomes", value: <span className="tabular-nums">{status.unresolved}</span> },
          { label: "Drain status", value: status.state === "queue_drained" ? "Queue drained" : status.state === "unproved"
            ? "Needs reconciliation" : status.state === "draining" ? "Waiting for active jobs" : "Accepting claims" },
        ]} />
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant={status.active ? "secondary" : "danger"} disabled={blocked} onClick={() => setExpectedActive(status.active)}>
            {status.active ? "End maintenance" : "Start maintenance"}
          </Button>
          {awaitingTotal > 0 ? (
            <Button asChild variant="secondary">
              <Link href="/admin/jobs?awaitingReconciliation=1">
                {`Review ${awaitingTotal} ${awaitingTotal === 1 ? "job" : "jobs"} awaiting reconciliation`}
              </Link>
            </Button>
          ) : null}
          <Button asChild variant="ghost"><Link href="/admin/jobs">Inspect jobs</Link></Button>
        </div>
        {awaitingQuery.isError ? (
          <div className="mt-3">
            <Callout tone="warning" title="Could not check jobs awaiting reconciliation" live="polite">
              {errorMessage(awaitingQuery.error, "Unable to load the count of jobs awaiting reconciliation.")}
            </Callout>
          </div>
        ) : null}
      </Card>
      {blocked ? <Callout title="Maintenance remains on" tone="warning">
        Wait for running jobs and resolve uncertain outcomes before reopening. If an interrupted job has a retry waiting, cancel the retry and reconcile its earlier attempt.
      </Callout> : null}
      <Callout title="Scope of this status" tone="info">
        Queue drained means no running jobs or unresolved outcomes are recorded here. Confirm all other writers and remote systems have stopped before a backup or deployment that requires a full drain.
      </Callout>
    </div> : null}
    {expectedActive !== null ? <ConfirmDialog open
      onOpenChange={(open) => { if (!open) { setExpectedActive(null); setError(null); } }}
      title={expectedActive ? "End maintenance?" : "Start maintenance?"}
      confirmLabel={expectedActive ? "End maintenance" : "Start maintenance"}
      description={expectedActive ? "Workers can resume claiming queued jobs and processing current schedule slots."
        : "Workers stop starting new jobs. Running jobs can finish, and the portal shows a maintenance notice."}
      destructive={!expectedActive} onConfirm={confirm}>
      {error ? <Callout tone="danger" live="assertive">{error}</Callout> : null}
    </ConfirmDialog> : null}
  </>;
}
