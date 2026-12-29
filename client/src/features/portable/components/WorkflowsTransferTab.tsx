import { useQuery, useQueryClient } from "@tanstack/react-query";
import { GitBranch } from "lucide-react";
import { Link } from "wouter";
import { useTRPC } from "@/lib/trpc";
import { Badge, Button, Callout, Card, EmptyState, ErrorState, Section, Skeleton } from "@/ui";
import { useWorkflowTransfer } from "@/features/orders/pages/workflows/useWorkflowTransfer";

export function WorkflowsTransferTab() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const workflows = useQuery(trpc.orders.admin.workflows.list.queryOptions());
  const drafts = useQuery(trpc.orders.admin.workflows.drafts.list.queryOptions());

  const refresh = () => {
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.orders.admin.workflows.list.queryKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.orders.admin.workflows.drafts.list.queryKey() }),
    ]);
  };

  // Increment 28.7 (A5, A6): exclude archived workflows from the export picker.
  const publishedRows = (workflows.data ?? []).filter((wf) => !wf.archivedAt);
  const draftRows = drafts.data ?? [];
  const transfer = useWorkflowTransfer(publishedRows, draftRows, refresh);

  const standaloneDrafts = draftRows.filter((draft) => !draft.workflowPublicId);
  const rows = [
    ...publishedRows.map((wf) => ({
      key: wf.workflowKey,
      name: wf.name,
      kind: wf.isDefault ? "Default workflow" : "Published workflow",
      version: wf.versionNumber > 0 ? `Version ${wf.versionNumber}` : "Published",
    })),
    ...standaloneDrafts.map((draft) => ({
      key: draft.workflowKey,
      name: draft.name,
      kind: "Unpublished draft",
      version: "Draft only",
    })),
  ];

  return (
    <div className="space-y-5">
      <Callout tone="info" title="Order workflow definitions only">
        Exports include the current published version (or latest draft for unpublished workflows) without version history. Imports always create drafts and never publish or change existing orders.
      </Callout>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {transfer.importAction}
        </div>
        <Button asChild variant="ghost" size="sm">
          <Link href="/admin/workflows">Open workflow designer</Link>
        </Button>
      </div>

      {transfer.toolbar}

      <Section
        title="Workflows available to export"
        description="Select one or more workflows to download as a workflow transfer file, or export all of them."
      >
        {workflows.isPending || drafts.isPending ? (
          <Skeleton lines={4} />
        ) : workflows.error || drafts.error ? (
          <ErrorState
            title="Workflows could not load"
            error={workflows.error ?? drafts.error}
            onRetry={refresh}
          />
        ) : rows.length === 0 ? (
          <Card>
            <EmptyState
              headingLevel={3}
              icon={GitBranch}
              title="No workflows to export"
              description="Create or import a workflow before exporting."
            />
          </Card>
        ) : (
          <div className="overflow-x-auto rounded-[var(--radius-card)] border border-line bg-surface">
            <table className="block w-full border-collapse text-left text-sm md:table">
              <caption className="sr-only">Order workflows available for export</caption>
              <thead className="hidden border-b border-line bg-surface-soft text-xs font-semibold uppercase tracking-wide text-muted md:table-header-group">
                <tr className="md:table-row">
                  <th scope="col" className="px-4 py-3">Select</th>
                  <th scope="col" className="px-4 py-3">Workflow</th>
                  <th scope="col" className="px-4 py-3">Key</th>
                  <th scope="col" className="px-4 py-3">State</th>
                  <th scope="col" className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="block divide-y divide-line md:table-row-group">
                {rows.map((row) => (
                  <tr
                    key={row.key}
                    className="block space-y-2 p-4 md:table-row md:space-y-0 md:p-0"
                  >
                    <td className="block align-middle md:table-cell md:px-4 md:py-3">
                      {transfer.selectionControl(row.key, row.name)}
                    </td>
                    <td className="block align-middle font-medium text-ink [overflow-wrap:anywhere] md:table-cell md:px-4 md:py-3">
                      {row.name}
                    </td>
                    <td className="block align-middle font-mono text-xs text-muted [overflow-wrap:anywhere] md:table-cell md:px-4 md:py-3">
                      <span className="mr-1 font-sans text-xs font-medium text-muted md:hidden">Key:</span>
                      {row.key}
                    </td>
                    <td className="block align-middle md:table-cell md:px-4 md:py-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={row.kind === "Unpublished draft" ? "warning" : "info"}>{row.kind}</Badge>
                        <span className="text-xs text-muted">{row.version}</span>
                      </div>
                    </td>
                    <td className="block align-middle md:table-cell md:px-4 md:py-3 md:text-right">
                      {transfer.exportAction(row.key, row.name)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {transfer.dialog}
    </div>
  );
}
