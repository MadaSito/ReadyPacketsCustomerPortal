/**
 * Increment 28 (§7.2): Right-rail Project team contact card on `/orders/:orderId`.
 * Strict zero-staff-PII specification: accepts ONLY the four explicit props below
 * (zero user, coordinator, or staff fields) and renders public support text strictly as escaped plain text.
 */
import { LifeBuoy, MessageSquare } from "lucide-react";
import { Link } from "wouter";
import { Button, Card } from "@/ui";
import { ACCESS_ROLE_LABELS } from "../shared";

export type ProjectTeamAccessRole = keyof typeof ACCESS_ROLE_LABELS | (string & {});

export interface ProjectTeamCardProps {
  orderPublicId: string;
  orderReference: string;
  accessRole: ProjectTeamAccessRole;
  supportText?: string | null;
}

export const PROJECT_TEAM_ALLOWED_PROPS = new Set<string>([
  "orderPublicId",
  "orderReference",
  "accessRole",
  "supportText",
]);

export function ProjectTeamCard(props: ProjectTeamCardProps) {
  const { orderPublicId, orderReference, accessRole, supportText } = props;
  const trimmedSupport = supportText?.trim() || "";
  const accessLabel = ACCESS_ROLE_LABELS[accessRole] ?? accessRole;

  return (
    <Card title="ReadyPackets team">
      <div className="flex flex-col gap-3">
        <p className="text-sm text-body">Need help with this order? Reach the team directly or open a support ticket.</p>
        <div className="flex flex-col gap-2">
          <Button asChild className="min-h-11 w-full justify-center">
            <Link href={`/orders/${orderPublicId}/messages`}>
              <MessageSquare className="size-4 shrink-0" aria-hidden="true" />
              Message team
            </Link>
          </Button>
          <Button asChild variant="secondary" className="min-h-11 w-full justify-center">
            <Link href="/support/new">
              <LifeBuoy className="size-4 shrink-0" aria-hidden="true" />
              Open a support ticket
            </Link>
          </Button>
        </div>
        {trimmedSupport ? (
          <p className="whitespace-pre-wrap break-words border-t border-line pt-3 text-xs text-body">
            {trimmedSupport}
          </p>
        ) : null}
        <dl className="grid grid-cols-2 gap-2 border-t border-line pt-3 text-xs">
          <div className="min-w-0">
            <dt className="text-muted">Order reference</dt>
            <dd className="mt-0.5 break-all font-medium text-ink">{orderReference}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted">Your access</dt>
            <dd className="mt-0.5 break-words font-medium text-ink">{accessLabel}</dd>
          </div>
        </dl>
      </div>
    </Card>
  );
}
