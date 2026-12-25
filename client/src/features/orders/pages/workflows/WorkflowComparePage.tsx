/**
 * Increment 27 (C10, D6, L-27d, L-27aa, N-27t, N-27al — Version Compare Route & View).
 * Route: `/admin/workflows/:workflowId/compare?from=<versionId>&to=<versionId>` or `?draft=<draftId>` (optional `&from=`).
 * Pure, plain-text-only phase-by-phase workflow diff renderer: every label, `before`, and `after` string is rendered
 * strictly as a React text node (never Markdown or HTML).
 */
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, EyeOff } from "lucide-react";
import { useParams, useSearch } from "wouter";
import { STUDIO_SETTING_GROUP_LABELS } from "@shared/workflowStages";
import type { WorkflowStageDiff, WorkflowVersionDiff } from "@shared/workflowDiff";
import { safeError, useTRPC } from "@/lib/trpc";
import { Badge, Breadcrumbs, Button, Callout, Card, ErrorState, PageHeader, Skeleton, type Tone } from "@/ui";

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

export interface WorkflowCompareResponse extends WorkflowVersionDiff {
  workflowId: string;
  fromVersionId: string;
  fromVersionNumber: number;
  toVersionId: string | null;
  toVersionNumber: number | null;
  toDraftId: string | null;
  omittedDraftStages?: number;
}

export interface WorkflowCompareViewProps {
  workflowName: string;
  fromLabel: string;
  toLabel: string;
  diff: WorkflowVersionDiff;
  omittedDraftStages?: number;
}

const KIND_BADGE: Record<WorkflowStageDiff["kind"], { label: string; tone: Tone }> = {
  added: { label: "Added", tone: "success" },
  removed: { label: "Removed", tone: "danger" },
  changed: { label: "Changed", tone: "info" },
  reordered: { label: "Reordered", tone: "warning" },
  unchanged: { label: "Unchanged", tone: "neutral" },
};

export function WorkflowCompareView({
  workflowName,
  fromLabel,
  toLabel,
  diff,
  omittedDraftStages = 0,
}: WorkflowCompareViewProps) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex flex-wrap items-center gap-2 text-sm text-body">
        <span className="font-semibold text-ink">{workflowName}</span>
        <span aria-hidden="true">·</span>
        <span>{fromLabel}</span>
        <ArrowRight aria-hidden="true" className="size-4 text-muted" />
        <span className="font-medium text-ink">{toLabel}</span>
      </div>
      <p className="text-xs text-muted">
        This comparison covers workflow phases only; statuses, transitions, and acceptance gates are not shown.
      </p>

      <div className="flex flex-wrap items-center gap-2" role="region" aria-label="Comparison summary">
        <Badge tone="success">Added: {diff.summary.added}</Badge>
        <Badge tone="danger">Removed: {diff.summary.removed}</Badge>
        <Badge tone="info">Changed: {diff.summary.changed}</Badge>
        <Badge tone="warning">Reordered: {diff.summary.reordered}</Badge>
        {diff.summary.disabledChanged > 0 ? (
          <Badge tone="warning">Disabled changed: {diff.summary.disabledChanged}</Badge>
        ) : null}
        <Badge tone="neutral">Unchanged: {diff.summary.unchanged}</Badge>
      </div>

      {omittedDraftStages > 0 ? (
        <Callout tone="warning" title="Some draft phases omitted">
          {omittedDraftStages} draft phases could not be compared
        </Callout>
      ) : null}

      {diff.truncated ? (
        <Callout tone="warning" title="Comparison output was truncated">
          This diff exceeded the maximum response size and shows the first set of phase changes. Inspect individual phases in the Studio for complete details.
        </Callout>
      ) : null}

      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
        {diff.stages.map((stage) => {
          const badge = KIND_BADGE[stage.kind];
          const moved =
            stage.fromIndex !== null &&
            stage.toIndex !== null &&
            stage.fromIndex !== stage.toIndex;

          return (
            <Card key={stage.stageKey} className="min-w-0 overflow-hidden">
              <div className="flex min-w-0 flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
                <div className="min-w-0">
                  <h2 className="text-base font-semibold break-words text-ink">
                    {stage.label}
                  </h2>
                  <p className="font-mono text-xs break-all text-muted">{stage.stageKey}</p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={badge.tone}>{badge.label}</Badge>
                  {moved ? (
                    <Badge tone="warning">
                      Moved from #{stage.fromIndex! + 1} to #{stage.toIndex! + 1}
                    </Badge>
                  ) : null}
                  {stage.disabledChanged ? (
                    <Badge tone="warning">
                      <EyeOff aria-hidden="true" className="mr-1 inline size-3" />
                      {stage.toDisabled ? "Disabled in target" : "Re-enabled in target"}
                    </Badge>
                  ) : null}
                </div>
              </div>

              {stage.changes.length === 0 ? (
                <p className="text-xs text-muted">
                  {moved
                    ? `Phase position changed from #${stage.fromIndex! + 1} to #${stage.toIndex! + 1} with no field edits.`
                    : "No field changes in this phase."}
                </p>
              ) : (
                <div
                  // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WCAG scrollable region must be keyboard-focusable (S27-13)
                  tabIndex={0}
                  role="region"
                  aria-label={`Changes for ${stage.label} (${stage.stageKey})`}
                  className="min-w-0 max-w-full overflow-x-auto rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
                >
                  <table className="w-full min-w-[28rem] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-line text-muted">
                        <th scope="col" className="py-2 pr-3 font-semibold">Group</th>
                        <th scope="col" className="py-2 pr-3 font-semibold">Field</th>
                        <th scope="col" className="py-2 pr-3 font-semibold">Before</th>
                        <th scope="col" className="py-2 font-semibold">After</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stage.changes.map((change, idx) => (
                        <tr key={`${change.field}-${idx}`} className="border-b border-line/60 align-top">
                          <td className="py-2 pr-3 whitespace-nowrap text-muted">
                            {STUDIO_SETTING_GROUP_LABELS[change.group]}
                          </td>
                          <th scope="row" className="py-2 pr-3 font-medium text-ink">
                            {change.label}
                          </th>
                          <td className="max-w-[20rem] py-2 pr-3 [overflow-wrap:anywhere] whitespace-pre-wrap text-body">
                            {change.before ?? "—"}
                          </td>
                          <td className="max-w-[20rem] py-2 [overflow-wrap:anywhere] whitespace-pre-wrap text-ink">
                            {change.after ?? "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {stage.changesTruncated ? (
                <p className="text-xs font-medium text-muted">More changes not shown.</p>
              ) : null}
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

/** Route page: `/admin/workflows/:workflowId/compare` (L-27aa). */
export default function WorkflowComparePage() {
  const { workflowId = "" } = useParams<{ workflowId: string }>();
  const search = useSearch();
  const params = new URLSearchParams(search);
  const fromParam = params.get("from")?.trim() ?? "";
  const toParam = params.get("to")?.trim() ?? "";
  const draftParam = params.get("draft")?.trim() ?? "";

  const workflowIdValid = ULID_RE.test(workflowId);
  const fromValid = !fromParam || ULID_RE.test(fromParam);
  const toValid = !toParam || ULID_RE.test(toParam);
  const draftValid = !draftParam || ULID_RE.test(draftParam);
  const hasTarget = Boolean((fromParam && toParam && !draftParam) || (draftParam && !toParam));
  const paramsValid = workflowIdValid && fromValid && toValid && draftValid && hasTarget;

  const trpc = useTRPC();
  const versions = useQuery({
    ...trpc.orders.admin.workflows.versions.queryOptions({ workflowId }),
    enabled: paramsValid,
  });

  const resolvedFromVersionId =
    fromParam ||
    versions.data?.versions.find((v) => v.isCurrent)?.publicId ||
    versions.data?.versions[0]?.publicId ||
    "";

  const compareInput =
    paramsValid && resolvedFromVersionId
      ? draftParam
        ? { workflowId, fromVersionId: resolvedFromVersionId, toDraftId: draftParam }
        : { workflowId, fromVersionId: resolvedFromVersionId, toVersionId: toParam }
      : null;

  const compareQuery = useQuery({
    ...trpc.orders.admin.workflows.compareVersions.queryOptions(
      compareInput ?? { workflowId, fromVersionId: resolvedFromVersionId, toVersionId: toParam },
    ),
    enabled: Boolean(compareInput),
    retry: false,
  });

  const workflowName = versions.data?.workflow.name ?? "Workflow";
  const header = (
    <PageHeader
      title={`${workflowName}: compare versions`}
      description="Phase-by-phase plain-text comparison between published versions or an open draft."
      breadcrumbs={
        <Breadcrumbs
          items={[
            { label: "Workflows", href: "/admin/workflows" },
            ...(workflowIdValid
              ? [{ label: workflowName, href: `/admin/workflows/${encodeURIComponent(workflowId)}/versions` }]
              : []),
            { label: "Compare" },
          ]}
        />
      }
    />
  );

  if (!paramsValid) {
    return (
      <>
        {header}
        <ErrorState
          title="Invalid comparison parameters"
          message="Provide a valid workflow ID and either two version IDs (?from=&to=) or a draft ID (?draft=)."
        />
      </>
    );
  }

  if (versions.isPending || (compareInput && compareQuery.isPending)) {
    return (
      <>
        {header}
        <Skeleton lines={8} />
      </>
    );
  }

  const isRateLimitedError = (err: unknown): boolean => {
    const safe = safeError(err);
    return safe?.domainCode === "RATE_LIMITED" || safe?.reasonCode === "RATE_LIMITED";
  };

  if (isRateLimitedError(versions.error) || isRateLimitedError(compareQuery.error)) {
    return (
      <>
        {header}
        <Callout tone="warning" title="Too many comparisons right now" live="assertive">
          <p className="text-sm text-body">
            Please wait a moment before comparing versions again.
          </p>
          <div className="mt-3">
            <Button
              variant="secondary"
              onClick={() => {
                if (versions.error) void versions.refetch();
                if (compareQuery.error) void compareQuery.refetch();
              }}
            >
              Try again
            </Button>
          </div>
        </Callout>
      </>
    );
  }

  if (versions.error) {
    return (
      <>
        {header}
        <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
      </>
    );
  }

  if (!resolvedFromVersionId) {
    return (
      <>
        {header}
        <ErrorState
          title="No published version to compare against"
          message="Publish at least one version of this workflow before comparing with a draft."
        />
      </>
    );
  }

  if (compareQuery.error) {
    return (
      <>
        {header}
        <ErrorState error={compareQuery.error} onRetry={() => void compareQuery.refetch()} />
      </>
    );
  }

  if (!compareQuery.data) return null;

  const data = compareQuery.data;
  const fromLabel = `Version ${data.fromVersionNumber}`;
  const toLabel = data.toDraftId ? "Current draft" : `Version ${data.toVersionNumber ?? ""}`;

  return (
    <>
      {header}
      <WorkflowCompareView
        workflowName={workflowName}
        fromLabel={fromLabel}
        toLabel={toLabel}
        diff={data}
        omittedDraftStages={data.omittedDraftStages ?? 0}
      />
    </>
  );
}
