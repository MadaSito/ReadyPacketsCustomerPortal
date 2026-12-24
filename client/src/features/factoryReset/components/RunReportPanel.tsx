/**
 * Factory reset final report view (B1.5, D10, D11).
 * Shows outcome, honest removed/erased counts, notRemoved reasons, evidence and spool status, and external systems.
 */
import { useEffect, useRef } from "react";
import { Link } from "wouter";
import { Badge, Button, Callout, Card, formatDateTime, KeyValueList, NAVIGATION_FOCUS_HEADING_CLASS } from "@/ui";
import {
  describeEffectiveBackups,
  describeEvidenceDelivery,
  honestCategoryNote,
  NOT_REMOVED_REASON_LABELS,
  RUN_STATE_META,
  type RunView,
} from "../api";

interface RunReportPanelProps {
  run: RunView;
  onStartAnother?: () => void;
  autoFocusHeading?: boolean;
  focusNonce?: number;
}

const SPOOL_TONES: Record<
  RunView["spool"][number]["state"],
  "success" | "warning" | "neutral" | "danger"
> = {
  spooled: "success",
  spool_full: "warning",
  disabled: "neutral",
  failing: "danger",
};

export function RunReportPanel({ run, onStartAnother, autoFocusHeading = false, focusNonce = 0 }: RunReportPanelProps) {
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    if (autoFocusHeading) {
      headingRef.current?.focus();
    }
  }, [autoFocusHeading, focusNonce]);

  const stateMeta = RUN_STATE_META[run.state];
  const evidenceMeta = describeEvidenceDelivery(run.evidence);
  const notCountedTotal = (run.evidence.notCounted?.mail ?? 0) + (run.evidence.notCounted?.siem ?? 0);
  const removedBackupsCount = run.removed.find((line) => line.category === "backups")?.count ?? 0;
  // Server `stageIndex` is 0-based: index of the stage stopped on and count of completed stages before it.
  const completedStages =
    run.state === "completed" ? run.stageCount : Math.min(run.stageCount, Math.max(0, run.stageIndex));
  const currentStageNumber = run.stage ? Math.min(run.stageCount, run.stageIndex + 1) : completedStages;
  const requestedOptionsSummary =
    [
      run.options.staff ? "Remove staff" : null,
      run.options.backups ? "Delete local backups" : null,
      run.options.configuration ? "Reset configuration" : null,
    ]
      .filter(Boolean)
      .join(", ") || "Core operational data only";
  const backupsOutcomeSummary = run.effectiveOptions
    ? describeEffectiveBackups(run.effectiveOptions.backups, run.options.backups, removedBackupsCount)
    : null;
  // Server-provided fact: `startedAt` is null whenever a run ended before execution started
  // (cancelled, expired, or failed before start at evidence delivery).
  const didNotStart = run.startedAt === null;

  return (
    <div className="grid min-w-0 gap-4">
      <Callout
        tone={run.state === "completed" ? "success" : run.state === "abandoned" ? "danger" : "info"}
        titleAs="h2"
        titleRef={headingRef}
        titleTabIndex={-1}
        titleClassName={`inline-block ${NAVIGATION_FOCUS_HEADING_CLASS}`}
        title={`Factory reset ${stateMeta.label.toLowerCase()}`}
      >
        <p>{run.plainStatus}</p>
        {run.state === "abandoned" ? (
          <p className="mt-1 text-sm">
            Stopped at stage {currentStageNumber} of {run.stageCount} ({completedStages} of {run.stageCount} completed). Abandoned by:{" "}
            {run.abandonedBy === "host_operator" ? "Host operator" : "Administrator"}.
          </p>
        ) : null}
      </Callout>

      <Card
        title="Reset report summary"
        description={`Run ${run.runId}`}
        actions={<Badge tone={stateMeta.tone}>{stateMeta.label}</Badge>}
      >
        <KeyValueList
          columns={2}
          items={[
            { label: "Confirmed at", value: formatDateTime(run.confirmedAt) },
            { label: "Started at", value: run.startedAt ? formatDateTime(run.startedAt) : "Not started" },
            { label: "Finished at", value: run.finishedAt ? formatDateTime(run.finishedAt) : "Not finished" },
            {
              label: "Acting administrator",
              value: run.actingAdministrator.isYou
                ? `${run.actingAdministrator.publicId} (you)`
                : run.actingAdministrator.publicId,
            },
            {
              label: "Options requested",
              value: requestedOptionsSummary,
            },
            ...(backupsOutcomeSummary
              ? [
                  {
                    label: "Backups",
                    value: backupsOutcomeSummary,
                  },
                ]
              : []),
            ...(run.abandonedBy
              ? [
                  {
                    label: "Abandoned by",
                    value: run.abandonedBy === "host_operator" ? "Host operator" : "Administrator",
                  },
                ]
              : []),
          ]}
        />

        <div className="mt-4 flex flex-wrap gap-2">
          {onStartAnother ? (
            <Button variant="secondary" onClick={onStartAnother}>
              Return to readiness checks
            </Button>
          ) : (
            <Button asChild variant="secondary">
              <Link href="/admin/factory-reset">Back to factory reset</Link>
            </Button>
          )}
          <Button asChild variant="ghost">
            <Link href="/admin/maintenance">Maintenance settings</Link>
          </Button>
        </div>
      </Card>

      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Card title="Removed or erased">
          {run.removed.length > 0 ? (
            <ul className="grid gap-2">
              {run.removed.map((line) => {
                const honestNote = honestCategoryNote(line.category);
                return (
                  <li
                    key={line.category}
                    className="rounded-lg border border-line bg-surface-soft px-3 py-2"
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-sm font-medium text-ink">{line.label}</span>
                      <span className="text-sm font-semibold tabular-nums text-ink">
                        {line.count.toLocaleString()}
                      </span>
                    </div>
                    {honestNote ? (
                      <p className="mt-1 text-sm text-muted">{honestNote}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-sm text-muted">No data was removed in this run.</p>
          )}
        </Card>

        <Card title="Not removed" description="Items kept or skipped safely with their reason.">
          {run.notRemoved.length > 0 ? (
            <ul className="grid gap-2">
              {run.notRemoved.map((line) => (
                <li
                  key={`${line.category}-${line.reason}`}
                  className="rounded-lg border border-line bg-surface-soft px-3 py-2"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-sm font-medium text-ink">{line.label}</span>
                    <span className="text-sm font-semibold tabular-nums text-ink">
                      {line.count.toLocaleString()}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-muted">
                    Reason: {NOT_REMOVED_REASON_LABELS[line.reason]}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">No skipped or held items recorded.</p>
          )}
        </Card>
      </div>

      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Card
          title="Evidence delivery"
          actions={<Badge tone={evidenceMeta.tone}>{evidenceMeta.label}</Badge>}
        >
          <KeyValueList
            columns={2}
            items={[
              { label: "Status", value: evidenceMeta.label },
              { label: "Mail recipients", value: <span className="tabular-nums">{run.evidence.mail.recipients}</span> },
              { label: "Mail sent / failed", value: <span className="tabular-nums">{run.evidence.mail.sent} / {run.evidence.mail.failed}</span> },
              { label: "Recipients other than actor", value: <span className="tabular-nums">{run.evidence.mail.otherThanActor}</span> },
            ]}
          />
          {notCountedTotal > 0 ? (
            <p className="mt-3 text-sm text-muted">
              {notCountedTotal} {notCountedTotal === 1 ? "delivery was" : "deliveries were"} sent on channels changed within 24 hours before confirmation and did not count as independent evidence.
            </p>
          ) : null}
          {run.evidence.siem.length > 0 ? (
            <ul className="mt-3 grid gap-2">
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

        <Card title="Audit SIEM spool">
          {run.spool.length > 0 ? (
            <ul className="grid gap-2">
              {run.spool.map((item) => (
                <li
                  key={item.destinationName}
                  className="flex items-center justify-between gap-2 rounded-lg border border-line px-3 py-2 text-sm"
                >
                  <span className="text-ink">{item.destinationName}</span>
                  <Badge tone={SPOOL_TONES[item.state]}>{item.state}</Badge>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">
              {didNotStart
                ? "Reset did not start, so no audit entries were queued for SIEM."
                : run.state !== "completed"
                  ? "No audit entries were queued for SIEM because this reset did not complete."
                  : run.evidence.siem.length > 0
                    ? "No audit entries were queued for SIEM in this run."
                    : "No SIEM spool destinations configured."}
            </p>
          )}
        </Card>
      </div>

      {run.external.length > 0 ? (
        <Card title="External systems not deleted by ReadyPackets">
          <ul className="grid gap-2 sm:grid-cols-2">
            {run.external.map((entry) => (
              <li
                key={entry.label}
                className="flex items-baseline justify-between gap-2 rounded-lg border border-line px-3 py-2"
              >
                <span className="text-sm text-ink">{entry.label}</span>
                <span className="text-sm font-semibold tabular-nums text-muted">
                  {entry.count === null ? "Not counted by this portal" : `${entry.count.toLocaleString()} local`}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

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
