/** Published versions of one workflow (/admin/workflows/:workflowId/versions). Owner: orders maintainer. Read-only. */
import { useQuery } from "@tanstack/react-query";
import { Copy, GitCompareArrows } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useParams } from "wouter";
import { useTRPC } from "@/lib/trpc";
import { Badge, Breadcrumbs, Button, Card, DataTable, DateTime, ErrorState, Field, PageHeader, Select, Skeleton } from "@/ui";
import { CloneWorkflowDialog, type CloneWorkflowSource } from "./CloneWorkflowDialog";
import { RestoreVersionButton } from "./RestoreVersionButton";

export default function WorkflowVersionsPage() {
  const { workflowId = "" } = useParams<{ workflowId: string }>();
  const [, navigate] = useLocation();
  const trpc = useTRPC();
  const versions = useQuery(trpc.orders.admin.workflows.versions.queryOptions({ workflowId }));
  const [cloning, setCloning] = useState<CloneWorkflowSource | null>(null);
  const [fromId, setFromId] = useState("");
  const [toId, setToId] = useState("");
  const compareCardRef = useRef<HTMLDivElement>(null);
  const sameVersionHintId = useId();
  const hasMultipleVersions = (versions.data?.versions.length ?? 0) >= 2;

  useEffect(() => {
    if (!hasMultipleVersions || typeof window === "undefined") return;
    if (window.location.hash !== "#compare") return;
    const card = compareCardRef.current;
    if (!card) return;
    if (typeof card.scrollIntoView === "function") {
      card.scrollIntoView({ block: "start" });
    }
    const heading = card.querySelector<HTMLElement>("h2");
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus();
    }
  }, [hasMultipleVersions]);
  const name = versions.data?.workflow.name;
  const header = (
    <PageHeader
      title={name ? `${name}: versions` : "Workflow versions"}
      description="Each publish creates a new version. Orders stay on the version they started with."
      breadcrumbs={<Breadcrumbs items={[{ label: "Workflows", href: "/admin/workflows" }, { label: name ?? "Versions" }]} />}
    />
  );
  if (versions.isPending)
    return (
      <>
        {header}
        <Skeleton lines={6} />
      </>
    );
  if (versions.error)
    return (
      <>
        {header}
        <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
      </>
    );
  const list = versions.data.versions;
  const effectiveFromId = fromId || list[1]?.publicId || list[0]?.publicId || "";
  const effectiveToId = toId || list[0]?.publicId || "";
  const sameVersion = list.length >= 2 && Boolean(effectiveFromId && effectiveFromId === effectiveToId);
  const canCompare = list.length >= 2 && Boolean(effectiveFromId && effectiveToId && !sameVersion);

  return (
    <>
      {header}
      {list.length >= 2 ? (
        <div ref={compareCardRef} id="compare" className="mb-4">
          <Card title="Compare two versions" headingLevel={2}>
            <div className="flex flex-wrap items-end gap-3">
              <Field label="From version" className="min-w-44">
                <Select
                  value={effectiveFromId}
                  options={list.map((v) => ({ value: v.publicId, label: `Version ${v.versionNumber}${v.isCurrent ? " (Current)" : ""}` }))}
                  onChange={(e) => setFromId(e.currentTarget.value)}
                />
              </Field>
              <Field label="To version" className="min-w-44">
                <Select
                  value={effectiveToId}
                  options={list.map((v) => ({ value: v.publicId, label: `Version ${v.versionNumber}${v.isCurrent ? " (Current)" : ""}` }))}
                  onChange={(e) => setToId(e.currentTarget.value)}
                />
              </Field>
              <Button
                variant="secondary"
                leadingIcon={<GitCompareArrows aria-hidden="true" />}
                disabled={!canCompare}
                aria-describedby={sameVersion ? sameVersionHintId : undefined}
                onClick={() =>
                  navigate(
                    `/admin/workflows/${encodeURIComponent(versions.data.workflow.publicId)}/compare?from=${encodeURIComponent(effectiveFromId)}&to=${encodeURIComponent(effectiveToId)}`,
                  )
                }
              >
                Compare versions
              </Button>
            </div>
            {sameVersion ? (
              <p id={sameVersionHintId} className="mt-2 text-xs text-muted">
                Choose two different versions.
              </p>
            ) : null}
          </Card>
        </div>
      ) : null}
      <DataTable
        caption={`Versions of ${versions.data.workflow.name}`}
        rows={versions.data.versions}
        rowKey={(version) => version.publicId}
        empty="No published versions."
        columns={[
          {
            key: "version",
            header: "Version",
            primary: true,
            cell: (version) => (
              <span className="inline-flex flex-wrap items-center gap-2">
                <Link href={`/admin/workflows/versions/${version.publicId}`} className="inline-flex min-h-11 items-center font-semibold text-link underline-offset-2 hover:underline">
                  {`Version ${version.versionNumber}`}
                </Link>
                {version.isCurrent ? <Badge tone="brand">Current</Badge> : null}
              </span>
            ),
          },
          { key: "created", header: "Published", cell: (version) => <DateTime value={version.createdAt} /> },
          {
            key: "shape",
            header: "Shape",
            hideOnMobile: true,
            cell: (version) => `${version.stageCount ? `${version.stageCount} phase${version.stageCount === 1 ? "" : "s"}, ` : ""}${version.stateCount} statuses, ${version.transitionCount} transitions`,
          },
          { key: "orders", header: "Orders on it", align: "end", cell: (version) => version.orderCount },
          { key: "note", header: "Change note", hideOnMobile: true, cell: (version) => version.changeNote ?? "—" },
        ]}
        rowActions={(version) => (
          <div className="flex flex-wrap gap-2 md:justify-end">
            <Button
              size="sm"
              variant="secondary"
              className="min-h-11"
              leadingIcon={<Copy aria-hidden="true" />}
              onClick={() =>
                setCloning({
                  kind: "version",
                  workflowName: versions.data.workflow.name,
                  versionPublicId: version.publicId,
                  versionNumber: version.versionNumber,
                })
              }
            >
              Clone as new workflow
              <span className="sr-only">{` (version ${version.versionNumber})`}</span>
            </Button>
            <RestoreVersionButton
              workflowId={versions.data.workflow.publicId}
              versionId={version.publicId}
              versionNumber={version.versionNumber}
              isCurrent={version.isCurrent}
              size="sm"
            />
          </div>
        )}
      />
      <CloneWorkflowDialog source={cloning} onClose={() => setCloning(null)} />
    </>
  );
}
