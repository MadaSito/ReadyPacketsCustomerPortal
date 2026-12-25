/**
 * Factory reset readiness checklist and scope options (D2, D3, D4).
 * Options default to off; uses accessible 44 px checkboxes for keyboard and screen-reader accessibility.
 */
import { useEffect, useRef, type RefObject } from "react";
import { Link } from "wouter";
import { Badge, Button, Callout, Card, Checkbox, formatDateTime, NAVIGATION_FOCUS_HEADING_CLASS } from "@/ui";
import { RUN_STATE_META, type Readiness, type ResetOptions } from "../api";

interface ReadinessPanelProps {
  readiness: Readiness;
  options: ResetOptions;
  onOptionsChange: (next: ResetOptions) => void;
  onPreview: () => void;
  previewPending: boolean;
  onRefresh: () => void;
  refreshing: boolean;
  autoFocusHeading?: boolean;
  focusNonce?: number;
  lastRunHeadingRef?: RefObject<HTMLHeadingElement | null>;
}

export function ReadinessPanel({
  readiness,
  options,
  onOptionsChange,
  onPreview,
  previewPending,
  onRefresh,
  refreshing,
  autoFocusHeading = false,
  focusNonce = 0,
  lastRunHeadingRef,
}: ReadinessPanelProps) {
  const headingRef = useRef<HTMLSpanElement | null>(null);
  const internalLastRunHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const resolvedLastRunHeadingRef = lastRunHeadingRef ?? internalLastRunHeadingRef;

  useEffect(() => {
    if (autoFocusHeading) {
      if (readiness.lastRun && resolvedLastRunHeadingRef.current) {
        resolvedLastRunHeadingRef.current.focus();
      } else {
        headingRef.current?.focus();
      }
    }
  }, [autoFocusHeading, focusNonce, readiness.lastRun, resolvedLastRunHeadingRef]);

  const failedChecks = readiness.checks.filter((check) => !check.ok);
  const lastRun = readiness.lastRun;
  const lastRunMeta = lastRun ? RUN_STATE_META[lastRun.state] : null;

  return (
    <div className="grid min-w-0 gap-4">
      {lastRun && lastRunMeta ? (
        <Callout
          tone={
            lastRun.state === "failed"
              ? "danger"
              : lastRun.state === "expired" || lastRun.state === "abandoned"
                ? "warning"
                : "info"
          }
          titleAs="h2"
          titleRef={resolvedLastRunHeadingRef}
          titleTabIndex={-1}
          titleClassName={`inline-block ${NAVIGATION_FOCUS_HEADING_CLASS}`}
          title={`Latest factory reset run: ${lastRunMeta.label.toLowerCase()}`}
          actions={
            <Button asChild variant="secondary" size="sm" className="min-h-11 min-w-11">
              <Link href={`/admin/factory-reset/report/${encodeURIComponent(lastRun.runId)}`}>
                View report
              </Link>
            </Button>
          }
        >
          <p>
            Run {lastRun.runId} ended as {lastRunMeta.label.toLowerCase()} on {formatDateTime(lastRun.finishedAt)}.
          </p>
        </Callout>
      ) : null}

      <Card
        title={
          <span
            ref={headingRef}
            tabIndex={-1}
            className={`inline-block ${NAVIGATION_FOCUS_HEADING_CLASS}`}
          >
            Readiness checks
          </span>
        }
        description="Every check must pass before you can preview or schedule a factory reset."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={readiness.canPreview ? "success" : "warning"}>
              {readiness.canPreview ? "Ready to preview" : `${failedChecks.length} check${failedChecks.length === 1 ? "" : "s"} blocking`}
            </Badge>
            <Button variant="ghost" size="sm" className="min-h-11 min-w-11" onClick={onRefresh} loading={refreshing}>
              Recheck
            </Button>
          </div>
        }
      >
        <ul className="grid min-w-0 gap-2" aria-label="Factory reset readiness checks">
          {readiness.checks.map((check) => (
            <li
              key={check.code}
              className="flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-lg border border-line bg-surface-soft px-3 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-medium text-ink">{check.plainReason}</p>
                <p className="[overflow-wrap:anywhere] text-sm text-muted">{check.code}</p>
              </div>
              <Badge tone={check.ok ? "success" : "danger"}>{check.ok ? "Pass" : "Blocked"}</Badge>
            </li>
          ))}
        </ul>
      </Card>

      <Card
        title="Optional reset scope"
        description="All optional items are off by default. Core operational data is always included; the audit log and administrators are kept."
      >
        <fieldset className="grid min-w-0 gap-3">
          <legend className="sr-only">Optional factory reset scope</legend>

          <div className="min-w-0 rounded-lg border border-line p-3">
            <Checkbox
              id="factory-reset-opt-staff"
              label="Remove staff accounts"
              description="Removes staff accounts and their sessions, factors, and API keys. Administrators are always kept. Staff still referenced by kept records are erased in place as empty placeholders."
              checked={options.staff}
              onCheckedChange={(checked) => onOptionsChange({ ...options, staff: checked })}
            />
          </div>

          {readiness.installationKind === "native" ? (
            <div className="rounded-lg border border-line p-3">
              <Checkbox
                id="factory-reset-opt-backups"
                label="Delete local backup archives"
                description="Native installations only. Deletes the backup archive files the portal lists on this server, including pre-upgrade backups. Copies stored outside this server and copies made outside the portal are not touched. Refused if any unreleased legal hold exists."
                checked={options.backups}
                onCheckedChange={(checked) => onOptionsChange({ ...options, backups: checked })}
              />
            </div>
          ) : null}

          <div className="rounded-lg border border-line p-3">
            <Checkbox
              id="factory-reset-opt-config"
              label="Reset configuration to shipped defaults"
              description="Resets storefront, branding, catalog, workflow, and mail settings to defaults, and session restrictions return to the shipped default (off). SIEM and administrator sign-in settings stay; set up mail again after the reset before sending notices."
              checked={options.configuration}
              onCheckedChange={(checked) => onOptionsChange({ ...options, configuration: checked })}
            />
          </div>
        </fieldset>

        {!readiness.canPreview ? (
          <div className="mt-4">
            <Callout tone="warning" title="Preview unavailable until checks pass">
              Resolve the blocking checks above, then select Recheck to generate a factory reset preview.
            </Callout>
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button
            variant="danger"
            disabled={!readiness.canPreview}
            loading={previewPending}
            onClick={onPreview}
          >
            Preview factory reset
          </Button>
        </div>
      </Card>
    </div>
  );
}
