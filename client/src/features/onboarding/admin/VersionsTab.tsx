/**
 * Increment 12 D6 — Versions tab for `/admin/onboarding` (`onboarding.admin.listVersions`,
 * `onboarding.admin.getVersion`, and `onboarding.admin.resetDraft` copy-to-draft).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Eye, History } from "lucide-react";
import { useState } from "react";
import type {
  OnboardingAdminDraftView,
  OnboardingPolicyOption,
  OnboardingVersionListItem,
} from "@shared/onboardingWizard";
import { errorMessage } from "@/lib/trpc";
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  DataTable,
  DateTime,
  Dialog,
  EmptyState,
  Skeleton,
  useToast,
  type Column,
} from "@/ui";
import { useOnboardingAdminApi } from "./api";
import { STEP_TYPE_META, stepDisplaySublabel, stepDisplayTitle } from "./model";

export interface VersionsTabProps {
  expectedDraftVersion: number;
  policyById: ReadonlyMap<string, OnboardingPolicyOption>;
  onCopiedToDraft: (
    nextDraft: OnboardingAdminDraftView & { automationsGloballyEnabled: boolean },
  ) => void;
}

export function VersionsTab({
  expectedDraftVersion,
  policyById,
  onCopiedToDraft,
}: VersionsTabProps) {
  const { onboarding } = useOnboardingAdminApi();
  const queryClient = useQueryClient();
  const toast = useToast();

  const versionsQuery = useQuery(onboarding.listVersions.queryOptions({ limit: 50 }));
  const resetDraftMutation = useMutation(onboarding.resetDraft.mutationOptions());

  const [inspectingVersionId, setInspectingVersionId] = useState<string | null>(null);
  const [copyTarget, setCopyTarget] = useState<OnboardingVersionListItem | null>(null);

  const inspectQuery = useQuery(
    onboarding.getVersion.queryOptions(
      { versionPublicId: inspectingVersionId ?? "" },
      { enabled: inspectingVersionId !== null },
    ),
  );

  const columns: readonly Column<OnboardingVersionListItem>[] = [
    {
      key: "version",
      header: "Version",
      primary: true,
      cell: (row) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-ink">Version {row.versionNumber}</span>
          {row.isActive ? <Badge tone="success">Active</Badge> : null}
          {row.requireRepeat ? <Badge tone="info">Ask again</Badge> : null}
        </div>
      ),
    },
    {
      key: "audience",
      header: "Audience",
      cell: (row) =>
        row.audience === "new_customers" ? "New customers" : "All customers",
    },
    {
      key: "changeSummary",
      header: "Change summary",
      cell: (row) => (
        <span className="break-words text-body">{row.changeSummary || "—"}</span>
      ),
    },
    {
      key: "started",
      header: "Started",
      align: "end",
      cell: (row) => row.counts.started,
    },
    {
      key: "completed",
      header: "Completed",
      align: "end",
      cell: (row) => row.counts.completed,
    },
    {
      key: "declined",
      header: "Declined",
      align: "end",
      cell: (row) => row.counts.declined,
    },
    {
      key: "publishedAt",
      header: "Published",
      cell: (row) => <DateTime value={row.publishedAt} />,
    },
  ];

  const handleConfirmCopy = async () => {
    if (!copyTarget) return;
    try {
      const next = await resetDraftMutation.mutateAsync({
        expectedVersion: expectedDraftVersion,
        fromVersionPublicId: copyTarget.versionPublicId,
      });
      await queryClient.invalidateQueries(onboarding.get.pathFilter());
      onCopiedToDraft(next);
      toast.show({
        title: `Version ${copyTarget.versionNumber} copied to draft`,
        description: "Review and save or publish when ready.",
        tone: "success",
      });
      setCopyTarget(null);
    } catch (err) {
      toast.show({
        title: "Could not copy version to draft",
        description: errorMessage(err),
        tone: "danger",
      });
      throw err;
    }
  };

  return (
    <div className="space-y-4">
      <DataTable
        caption="Published welcome wizard versions"
        columns={columns}
        rows={versionsQuery.data?.versions}
        rowKey={(row) => row.versionPublicId}
        loading={versionsQuery.isLoading}
        error={versionsQuery.isError ? versionsQuery.error : undefined}
        onRetry={() => void versionsQuery.refetch()}
        empty={
          <EmptyState
            icon={History}
            title="No published versions yet"
            description="Build your steps on the Canvas or Steps tab, save the draft, and publish version 1 when you are ready."
          />
        }
        rowActions={(row) => (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              leadingIcon={<Eye aria-hidden="true" />}
              aria-label={`View steps of version ${row.versionNumber}`}
              onClick={() => setInspectingVersionId(row.versionPublicId)}
            >
              View steps
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              leadingIcon={<Copy aria-hidden="true" />}
              aria-label={`Copy version ${row.versionNumber} to draft`}
              onClick={() => setCopyTarget(row)}
            >
              Copy to draft
            </Button>
          </div>
        )}
      />

      {inspectingVersionId ? (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) setInspectingVersionId(null);
          }}
          title={
            inspectQuery.data
              ? `Version ${inspectQuery.data.versionNumber}: ${inspectQuery.data.welcomeTitle}`
              : "Inspect version"
          }
          description="Published versions are immutable. Copy a version to the draft to edit and publish a new version."
          size="lg"
          footer={
            <Button type="button" onClick={() => setInspectingVersionId(null)}>
              Close
            </Button>
          }
        >
          {inspectQuery.isLoading ? (
            <div role="status" aria-label="Loading version details" className="space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : inspectQuery.isError ? (
            <Callout tone="danger" live="assertive">
              {errorMessage(inspectQuery.error, "Could not load version details.")}
            </Callout>
          ) : inspectQuery.data ? (
            <div className="min-w-0 space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
                <Badge tone={inspectQuery.data.isActive ? "success" : "neutral"}>
                  {inspectQuery.data.isActive ? "Active version" : "Historical version"}
                </Badge>
                {inspectQuery.data.requireRepeat ? (
                  <Badge tone="info">Ask again</Badge>
                ) : null}
                <span>
                  Audience:{" "}
                  {inspectQuery.data.audience === "new_customers"
                    ? "New customers"
                    : "All customers"}
                </span>
              </div>
              {inspectQuery.data.changeSummary ? (
                <p className="text-sm break-words text-body">
                  <strong>Change summary:</strong> {inspectQuery.data.changeSummary}
                </p>
              ) : null}
              <ol className="space-y-2">
                {inspectQuery.data.definition.steps.map((step, idx) => {
                  const meta = STEP_TYPE_META[step.type];
                  return (
                    <li
                      key={step.key}
                      className="rounded-[var(--radius-control)] border border-line bg-surface-soft p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-semibold text-ink">
                          {idx + 1}. {stepDisplayTitle(step, idx, policyById)}
                        </p>
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                      </div>
                      <p className="mt-1 text-xs break-words text-muted">
                        {stepDisplaySublabel(step, inspectQuery.data.definition, policyById)}
                      </p>
                    </li>
                  );
                })}
              </ol>
            </div>
          ) : null}
        </Dialog>
      ) : null}

      <ConfirmDialog
        open={copyTarget !== null}
        onOpenChange={(next) => {
          if (!next && !resetDraftMutation.isPending) setCopyTarget(null);
        }}
        title={
          copyTarget ? `Copy version ${copyTarget.versionNumber} to draft?` : "Copy to draft?"
        }
        description="This replaces the current saved draft with the steps and layout from the chosen version. Published versions and active customer sessions are not changed until you publish again."
        confirmLabel="Copy to draft"
        onConfirm={handleConfirmCopy}
      />
    </div>
  );
}
