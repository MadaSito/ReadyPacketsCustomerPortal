/**
 * Active factory reset run view: scheduled cancel window + start deadline,
 * stage-by-stage progress, lease status, and continue/cancel/start/abandon controls (D5, D6, D9.5, D10).
 */
import { useEffect, useRef, useState } from "react";
import {
  Badge,
  Button,
  Callout,
  Card,
  Field,
  formatDateTime,
  Input,
  KeyValueList,
  NAVIGATION_FOCUS_HEADING_CLASS,
  PROGRAMMATIC_FOCUS_TARGET_CLASS,
} from "@/ui";
import {
  describeEvidenceDelivery,
  formatRemaining,
  RUN_STATE_META,
  STAGE_LABELS,
  type RunView,
} from "../api";

interface RunActivePanelProps {
  run: RunView;
  actionPending: "cancel" | "start" | "continue" | "abandon" | null;
  actionError: string | null;
  errorNonce?: number;
  onCancel: () => void;
  onStart: () => void;
  onContinue: () => void;
  onAbandon: (confirmationHost: string) => void;
  onRefresh: () => void;
  refreshing: boolean;
  autoFocusHeading?: boolean;
  focusNonce?: number;
}

export function RunActivePanel({
  run,
  actionPending,
  actionError,
  errorNonce = 0,
  onCancel,
  onStart,
  onContinue,
  onAbandon,
  onRefresh,
  refreshing,
  autoFocusHeading = false,
  focusNonce = 0,
}: RunActivePanelProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showAbandonForm, setShowAbandonForm] = useState(false);
  const [abandonHost, setAbandonHost] = useState("");
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const prevStateRef = useRef(run.state);

  useEffect(() => {
    if (autoFocusHeading) {
      headingRef.current?.focus();
    }
  }, [autoFocusHeading, focusNonce]);

  useEffect(() => {
    if (prevStateRef.current !== run.state) {
      prevStateRef.current = run.state;
      headingRef.current?.focus();
    }
  }, [run.state]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (actionError) {
      errorRef.current?.focus();
    }
  }, [actionError, errorNonce]);

  const stateMeta = RUN_STATE_META[run.state];
  const evidenceMeta = describeEvidenceDelivery(run.evidence);
  const notCountedTotal = (run.evidence.notCounted?.mail ?? 0) + (run.evidence.notCounted?.siem ?? 0);
  const windowOpen = new Date(run.windowEndsAt).getTime() > nowMs;
  const startExpired = new Date(run.startDeadline).getTime() <= nowMs;
  // Server `stageIndex` is 0-based: index of the current stage and count of completed stages before it.
  const completedStages =
    run.state === "completed" ? run.stageCount : Math.min(run.stageCount, Math.max(0, run.stageIndex));
  const currentStageNumber = run.stage ? Math.min(run.stageCount, run.stageIndex + 1) : completedStages;
  const progressPct =
    run.stageCount > 0 ? Math.min(100, Math.round((completedStages / run.stageCount) * 100)) : 0;
  const backupsOutcome = run.effectiveOptions?.backups;
  const removedBackupsCount = run.removed.find((line) => line.category === "backups")?.count ?? 0;
  const backupsDeleted = backupsOutcome === "deleted";
  const backupsPartlyDeleted =
    backupsOutcome === "partly_deleted" || (backupsOutcome === "to_delete" && removedBackupsCount > 0);
  const abandonMaintenanceAdvice = backupsDeleted
    ? "leaves maintenance mode enabled so you can inspect the portal. Local backups on this server were already deleted by this run; restore from an external backup if needed."
    : backupsPartlyDeleted
      ? "leaves maintenance mode enabled so you can inspect the portal. Some local backup archives were already deleted by this run before it stopped; inspect remaining archives or restore from an external backup if needed."
      : "leaves maintenance mode enabled so you can inspect or restore from backup.";

  return (
    <div className="grid min-w-0 gap-4">
      <Callout
        tone={run.state === "failed" ? "danger" : "warning"}
        titleAs="h2"
        titleRef={headingRef}
        titleTabIndex={-1}
        titleClassName={`inline-block ${NAVIGATION_FOCUS_HEADING_CLASS}`}
        title={`Factory reset ${stateMeta.label.toLowerCase()}`}
      >
        <p>{run.plainStatus}</p>
      </Callout>

      {actionError ? (
        <div
          ref={errorRef}
          tabIndex={-1}
          className={`rounded-[var(--radius-card)] ${PROGRAMMATIC_FOCUS_TARGET_CLASS}`}
        >
          <Callout tone="danger" title="Action could not be completed" live="assertive">
            {actionError}
          </Callout>
        </div>
      ) : null}

      <Card
        title="Run status"
        description={`Run ${run.runId}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={stateMeta.tone}>{stateMeta.label}</Badge>
            <Button variant="ghost" size="sm" className="min-h-11 min-w-11" onClick={onRefresh} loading={refreshing}>
              Refresh
            </Button>
          </div>
        }
      >
        {run.state === "scheduled" ? (
          <div className="grid gap-4">
            <KeyValueList
              columns={2}
              items={[
                { label: "Confirmed at", value: formatDateTime(run.confirmedAt) },
                {
                  label: "Cancel window ends",
                  value: (
                    <span className="tabular-nums">
                      {formatDateTime(run.windowEndsAt)} ({windowOpen ? `${formatRemaining(run.windowEndsAt, nowMs)} left` : "ended"})
                    </span>
                  ),
                },
                {
                  label: "Start deadline",
                  value: (
                    <span className="tabular-nums">
                      {formatDateTime(run.startDeadline)} ({startExpired ? "expired" : `${formatRemaining(run.startDeadline, nowMs)} left`})
                    </span>
                  ),
                },
                {
                  label: "Acting administrator",
                  value: run.actingAdministrator.isYou
                    ? `${run.actingAdministrator.publicId} (you)`
                    : run.actingAdministrator.publicId,
                },
              ]}
            />

            <div className="flex flex-wrap items-center gap-2">
              {run.can.cancel ? (
                <Button
                  variant="secondary"
                  aria-disabled={actionPending !== null || undefined}
                  loading={actionPending === "cancel"}
                  onClick={() => {
                    if (actionPending !== null) return;
                    onCancel();
                  }}
                >
                  Cancel reset
                </Button>
              ) : null}
              <Button
                variant="danger"
                disabled={!run.can.start}
                aria-disabled={!run.can.start || actionPending !== null || undefined}
                loading={actionPending === "start"}
                onClick={() => {
                  if (!run.can.start || actionPending !== null) return;
                  onStart();
                }}
              >
                Start reset
              </Button>
            </div>

            {windowOpen || run.evidence.state === "pending" ? (
              <p className="text-sm text-muted">
                No data is deleted until you start the reset. Start becomes available once the cancel window ends and evidence delivery completes.
              </p>
            ) : null}
          </div>
        ) : (
          <div className="grid gap-4">
            <div>
              <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <span className="font-medium text-ink">
                  {run.stage ? STAGE_LABELS[run.stage] : "Preparing next stage"}
                </span>
                <span className="tabular-nums text-muted">
                  {run.state === "completed" || !run.stage
                    ? `${completedStages} of ${run.stageCount} stages completed (${progressPct}%)`
                    : `Stage ${currentStageNumber} of ${run.stageCount} (${completedStages} completed, ${progressPct}%)`}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="Factory reset progress"
                aria-valuemin={0}
                aria-valuemax={run.stageCount}
                aria-valuenow={completedStages}
                aria-valuetext={`${completedStages} of ${run.stageCount} stages completed (${progressPct}%)`}
                className="h-2.5 w-full overflow-hidden rounded-full bg-surface-sunken"
              >
                <div
                  className="h-full rounded-full bg-action transition-all"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>

            <KeyValueList
              columns={2}
              items={[
                { label: "Started at", value: run.startedAt ? formatDateTime(run.startedAt) : "Not started" },
                {
                  label: "Active lease",
                  value: run.lease.held
                    ? run.lease.byYou
                      ? `Held by you${run.lease.expiresAt ? ` (${formatRemaining(run.lease.expiresAt, nowMs)} left)` : ""}`
                      : `Held by another administrator${run.lease.expiresAt ? ` (${formatRemaining(run.lease.expiresAt, nowMs)} left)` : ""}`
                    : "Not held",
                },
                {
                  label: "Last status code",
                  value: run.lastReasonCode ?? "None",
                },
                {
                  label: "Acting administrator",
                  value: run.actingAdministrator.isYou
                    ? `${run.actingAdministrator.publicId} (you)`
                    : run.actingAdministrator.publicId,
                },
              ]}
            />

            <div className="flex flex-wrap items-center gap-2">
              {run.can.cancel ? (
                <Button
                  variant="secondary"
                  aria-disabled={actionPending !== null || undefined}
                  loading={actionPending === "cancel"}
                  onClick={() => {
                    if (actionPending !== null) return;
                    onCancel();
                  }}
                >
                  Cancel reset
                </Button>
              ) : null}

              {run.can.continue ? (
                <Button
                  variant="primary"
                  aria-disabled={actionPending !== null || undefined}
                  loading={actionPending === "continue"}
                  onClick={() => {
                    if (actionPending !== null) return;
                    onContinue();
                  }}
                >
                  Continue reset
                </Button>
              ) : null}

              {run.can.abandon ? (
                <Button
                  variant="danger"
                  aria-disabled={actionPending !== null || undefined}
                  onClick={() => {
                    if (actionPending !== null) return;
                    setShowAbandonForm((prev) => !prev);
                  }}
                >
                  {showAbandonForm ? "Hide abandon form" : "Abandon reset"}
                </Button>
              ) : null}
            </div>

            {showAbandonForm && run.can.abandon ? (
              <form
                className="grid gap-3 rounded-lg border border-line bg-surface-soft p-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!abandonHost.trim() || actionPending !== null) return;
                  onAbandon(abandonHost.trim());
                }}
              >
                <p className="text-sm text-ink">
                  Abandoning stops the reset at stage {currentStageNumber} of {run.stageCount} ({completedStages} completed), writes the partial report, releases the reset gate, and {abandonMaintenanceAdvice}
                </p>
                <Field
                  label="Type this installation's canonical host name to abandon"
                  id="factory-reset-abandon-host"
                >
                  <Input
                    id="factory-reset-abandon-host"
                    value={abandonHost}
                    onChange={(event) => setAbandonHost(event.target.value)}
                    placeholder="portal.example.com"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </Field>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="submit"
                    variant="danger"
                    disabled={!abandonHost.trim()}
                    aria-disabled={!abandonHost.trim() || actionPending !== null || undefined}
                    loading={actionPending === "abandon"}
                  >
                    Confirm abandon
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setShowAbandonForm(false);
                      setAbandonHost("");
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            ) : null}
          </div>
        )}
      </Card>

      <Card
        title="Evidence delivery"
        actions={<Badge tone={evidenceMeta.tone}>{evidenceMeta.label}</Badge>}
      >
        <KeyValueList
          columns={2}
          items={[
            { label: "Mail recipients", value: <span className="tabular-nums">{run.evidence.mail.recipients}</span> },
            { label: "Mail sent / failed", value: <span className="tabular-nums">{run.evidence.mail.sent} / {run.evidence.mail.failed}</span> },
            { label: "Recipients other than actor", value: <span className="tabular-nums">{run.evidence.mail.otherThanActor}</span> },
            { label: "SIEM destinations", value: <span className="tabular-nums">{run.evidence.siem.length}</span> },
          ]}
        />
        {notCountedTotal > 0 ? (
          <p className="mt-3 text-sm text-muted">
            {notCountedTotal} {notCountedTotal === 1 ? "delivery was" : "deliveries were"} sent on channels changed within 24 hours before confirmation and did not count as independent evidence.
          </p>
        ) : null}
        {run.evidence.siem.length > 0 ? (
          <ul className="mt-3 grid gap-2 sm:grid-cols-2">
            {run.evidence.siem.map((dest) => (
              <li
                key={dest.destinationName}
                className="flex items-center justify-between gap-2 rounded-lg border border-line px-3 py-2 text-sm"
              >
                <span className="text-ink">{dest.destinationName}</span>
                <Badge tone={dest.status === "delivered" ? "success" : dest.status === "failed" ? "danger" : "neutral"}>
                  {dest.status}
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
      </Card>

      {run.notices.length > 0 ? (
        <Card title="Notices">
          <ul className="grid gap-1.5 text-sm text-muted">
            {run.notices.map((notice) => (
              <li key={notice} className="flex items-start gap-2">
                <span aria-hidden="true">-</span>
                <span>{notice}</span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}
