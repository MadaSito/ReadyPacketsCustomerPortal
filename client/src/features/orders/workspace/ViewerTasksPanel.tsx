/**
 * Increment 28 (N-28w): Calm read-only `/orders/:orderId/tasks` view for share recipients with the Viewer role.
 * Never renders an error or any action button a Viewer cannot take.
 */
import { Link } from "wouter";
import { Badge, Button, Callout, Card } from "@/ui";
import { STATE_LABEL, type WizardWorkspace } from "../stages/wizardModel";

export function ViewerTasksPanel({
  orderPublicId,
  workspace,
}: {
  orderPublicId: string;
  workspace: WizardWorkspace | undefined;
}) {
  const stages = workspace?.stages ?? [];

  return (
    <div id="order-wizard-anchor" tabIndex={-1} className="flex flex-col gap-4 outline-none">
      <Callout tone="info" title="View-only access">
        You have view-only access to this order. Only the order owner or a contributor can complete tasks or submit phases.
      </Callout>

      <Card title="Order phases">
        {stages.length === 0 ? (
          <p className="text-sm text-body">No phases are available to display for this order right now.</p>
        ) : (
          <ol className="flex flex-col divide-y divide-line">
            {stages.map((stage) => (
              <li key={stage.key} className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0">
                <span className="min-w-0 break-words text-sm font-medium text-ink">{stage.customerLabel}</span>
                <Badge tone={stage.state === "accepted" ? "success" : stage.state === "open" || stage.state === "reopened" ? "info" : "neutral"}>
                  {STATE_LABEL[stage.state]}
                </Badge>
              </li>
            ))}
          </ol>
        )}
        <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-4">
          <Button asChild variant="secondary" size="sm" className="min-h-11">
            <Link href={`/orders/${orderPublicId}`}>Back to overview</Link>
          </Button>
          <Button asChild variant="secondary" size="sm" className="min-h-11">
            <Link href={`/orders/${orderPublicId}/files`}>View files</Link>
          </Button>
        </div>
      </Card>
    </div>
  );
}
