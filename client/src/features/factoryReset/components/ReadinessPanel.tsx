/**
 * Factory reset readiness checklist and scope options (D2, D3, D4).
 * Options default to off; uses native checkboxes for keyboard and screen-reader accessibility.
 */
import { Link } from "wouter";
import { Badge, Button, Callout, Card, formatDateTime } from "@/ui";
import { RUN_STATE_META, type Readiness, type ResetOptions } from "../api";

interface ReadinessPanelProps {
  readiness: Readiness;
  options: ResetOptions;
  onOptionsChange: (next: ResetOptions) => void;
  onPreview: () => void;
  previewPending: boolean;
  onRefresh: () => void;
  refreshing: boolean;
}

export function ReadinessPanel({
  readiness,
  options,
  onOptionsChange,
  onPreview,
  previewPending,
  onRefresh,
  refreshing,
}: ReadinessPanelProps) {
  const failedChecks = readiness.checks.filter((check) => !check.ok);
  const lastRun = readiness.lastRun ?? null;
  const lastRunMeta = lastRun ? RUN_STATE_META[lastRun.state] : null;

  return (
    <div className="grid min-w-0 gap-4">
      {lastRun && lastRunMeta ? (
        <Callout
          tone={lastRun.state === "expired" || lastRun.state === "failed" || lastRun.state === "abandoned" ? "warning" : "info"}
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
        title="Readiness checks"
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
        <ul className="grid gap-2" aria-label="Factory reset readiness checks">
          {readiness.checks.map((check) => (
            <li
              key={check.code}
              className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border-subtle bg-surface-subtle/40 px-3 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-text-primary">{check.plainReason}</p>
                <p className="text-xs text-text-muted">{check.code}</p>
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
        <fieldset className="grid gap-3">
          <legend className="sr-only">Optional factory reset scope</legend>

          <div className="flex items-start gap-3 rounded-lg border border-border-subtle p-3">
            <input
              id="factory-reset-opt-staff"
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-border-strong accent-brand-primary"
              checked={options.staff}
              onChange={(event) => onOptionsChange({ ...options, staff: event.target.checked })}
            />
            <div className="min-w-0 flex-1">
              <label htmlFor="factory-reset-opt-staff" className="block cursor-pointer text-sm font-medium text-text-primary">
                Remove staff accounts
              </label>
              <p className="text-xs text-text-secondary">
                Removes staff accounts and their sessions, factors, and API keys. Administrators are always kept. Staff still referenced by kept records are erased in place as empty placeholders.
              </p>
            </div>
          </div>

          {readiness.installationKind === "native" ? (
            <div className="flex items-start gap-3 rounded-lg border border-border-subtle p-3">
              <input
                id="factory-reset-opt-backups"
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-border-strong accent-brand-primary"
                checked={options.backups}
                onChange={(event) => onOptionsChange({ ...options, backups: event.target.checked })}
              />
              <div className="min-w-0 flex-1">
                <label htmlFor="factory-reset-opt-backups" className="block cursor-pointer text-sm font-medium text-text-primary">
                  Delete local backup archives
                </label>
                <p className="text-xs text-text-secondary">
                  Native installations only. Deletes the backup archive files the portal lists on this server, including pre-upgrade backups. Off-server copies and copies made outside the portal are not touched. Refused if any unreleased legal hold exists.
                </p>
              </div>
            </div>
          ) : null}

          <div className="flex items-start gap-3 rounded-lg border border-border-subtle p-3">
            <input
              id="factory-reset-opt-config"
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-border-strong accent-brand-primary"
              checked={options.configuration}
              onChange={(event) => onOptionsChange({ ...options, configuration: event.target.checked })}
            />
            <div className="min-w-0 flex-1">
              <label htmlFor="factory-reset-opt-config" className="block cursor-pointer text-sm font-medium text-text-primary">
                Reset configuration to shipped defaults
              </label>
              <p className="text-xs text-text-secondary">
                Resets storefront, branding, catalog, and workflow settings to defaults, and session restrictions return to the shipped default (off). Mail, SIEM, and administrator sign-in settings stay so you keep access and evidence channels.
              </p>
            </div>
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
