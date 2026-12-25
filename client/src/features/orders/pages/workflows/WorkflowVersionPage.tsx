/** Read-only view of one published workflow version (/admin/workflows/versions/:versionId). Owner: orders maintainer. */
import { useQuery } from "@tanstack/react-query";
import { Copy, GitCompareArrows } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams } from "wouter";
import { useTRPC } from "@/lib/trpc";
import { Badge, Breadcrumbs, Button, Callout, DateTime, ErrorState, FlowCanvas, KeyValueList, PageHeader, Skeleton, type FlowSelection } from "@/ui";
import { useCatalogColors } from "./catalogColors";
import { CloneWorkflowDialog, type CloneWorkflowSource } from "./CloneWorkflowDialog";
import { RestoreVersionButton } from "./RestoreVersionButton";
import { DefinitionTables, toCanvas } from "./WorkflowDesignerPage";

export default function WorkflowVersionPage() {
  const { versionId = "" } = useParams<{ versionId: string }>();
  const trpc = useTRPC();
  const version = useQuery(trpc.orders.admin.workflows.version.queryOptions({ versionId }));
  const [selected, setSelected] = useState<FlowSelection>(null);
  const [cloning, setCloning] = useState<CloneWorkflowSource | null>(null);
  const data = version.data;
  const siblingVersions = useQuery({
    ...trpc.orders.admin.workflows.versions.queryOptions({ workflowId: data?.workflowPublicId ?? "" }),
    enabled: Boolean(data && data.versionNumber > 1),
  });
  const previousVersion = siblingVersions.data?.versions.find((v) => v.versionNumber === (data?.versionNumber ?? 0) - 1);
  const catalogColors = useCatalogColors();
  const graph = useMemo(() => (data ? toCanvas(data.definition, data.layout ?? { nodes: [] }, catalogColors) : { nodes: [], edges: [] }), [data, catalogColors]);
  const title = data ? `${data.workflowName}: version ${data.versionNumber}` : "Workflow version";
  const header = (
    <PageHeader
      title={title}
      meta={data?.isCurrent ? <Badge tone="brand">Current</Badge> : data ? <Badge tone="neutral">Earlier version</Badge> : null}
      actions={
        data ? (
          <div className="flex flex-wrap gap-2">
            {previousVersion ? (
              <Link
                href={`/admin/workflows/${encodeURIComponent(data.workflowPublicId)}/compare?from=${encodeURIComponent(previousVersion.publicId)}&to=${encodeURIComponent(data.publicId)}`}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-[var(--radius-control)] border border-line bg-surface-soft px-3 text-sm font-semibold text-ink hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
              >
                <GitCompareArrows aria-hidden="true" className="size-4" />
                Compare with previous version
              </Link>
            ) : null}
            <Button
              variant="secondary"
              leadingIcon={<Copy aria-hidden="true" />}
              onClick={() =>
                setCloning({
                  kind: "version",
                  workflowName: data.workflowName,
                  versionPublicId: data.publicId,
                  versionNumber: data.versionNumber,
                })
              }
            >
              Clone as new workflow
            </Button>
            {!data.isCurrent ? (
              <RestoreVersionButton
                workflowId={data.workflowPublicId}
                versionId={data.publicId}
                versionNumber={data.versionNumber}
                isCurrent={data.isCurrent}
              />
            ) : null}
          </div>
        ) : undefined
      }
      breadcrumbs={
        <Breadcrumbs items={[{ label: "Workflows", href: "/admin/workflows" }, ...(data ? [{ label: data.workflowName, href: `/admin/workflows/${data.workflowPublicId}/versions` }] : []), { label: data ? `Version ${data.versionNumber}` : "Version" }]} />
      }
    />
  );
  if (version.isPending)
    return (
      <>
        {header}
        <Skeleton lines={8} />
      </>
    );
  if (version.error || !data)
    return (
      <>
        {header}
        <ErrorState error={version.error} onRetry={() => void version.refetch()} />
      </>
    );
  return (
    <>
      {header}
      <div className="flex flex-col gap-6">
        <Callout tone="info">Published versions cannot be changed. To change this workflow, edit it from the Workflows page; publishing creates a new version.</Callout>
        <KeyValueList
          items={[
            { label: "Published", value: <DateTime value={data.createdAt} /> },
            { label: "Change note", value: data.changeNote ?? "—" },
          ]}
        />
        <FlowCanvas label={`Workflow canvas, version ${data.versionNumber} (read-only)`} readOnly height="md" nodes={graph.nodes} edges={graph.edges} selected={selected} onSelect={setSelected} />
        <DefinitionTables definition={data.definition} caption={` in version ${data.versionNumber}`} catalogColors={catalogColors} />
      </div>
      <CloneWorkflowDialog source={cloning} onClose={() => setCloning(null)} />
    </>
  );
}
