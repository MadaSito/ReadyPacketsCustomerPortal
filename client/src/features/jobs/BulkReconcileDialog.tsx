import { useId, useRef, useState, type RefObject } from "react";
import { Link } from "wouter";
import { Badge, Button, Callout, Checkbox, CopyButton, Dialog } from "@/ui";
import {
  formatReconcileOutcome,
  reconciliationGuidanceForType,
  type ReconcileBatchResult,
  type SelectedTypeGroup,
} from "./bulkReconcile";
import { Id } from "./controls";

export interface BulkReconcileDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedCount: number;
  groups: readonly SelectedTypeGroup[];
  hasExternalEffect: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: (externalSystemsChecked: boolean) => Promise<void>;
  returnFocusRef: RefObject<HTMLElement | null>;
}

const CONFIRMATION_WORD = "RECONCILED";

export function BulkReconcileDialog({
  open,
  onOpenChange,
  selectedCount,
  groups,
  hasExternalEffect,
  busy,
  error,
  onConfirm,
  returnFocusRef,
}: BulkReconcileDialogProps) {
  const [prevOpen, setPrevOpen] = useState(open);
  const [checked, setChecked] = useState(false);
  const [typed, setTyped] = useState("");
  const inputId = useId();
  const initialFocusRef = useRef<HTMLInputElement>(null);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open) {
      setChecked(false);
      setTyped("");
    }
  }

  const wordMatches = typed === CONFIRMATION_WORD;
  const attestationOk = !hasExternalEffect || checked;
  const canSubmit = !busy && selectedCount > 0 && wordMatches && attestationOk;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    await onConfirm(hasExternalEffect ? checked : false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      title={`Record reconciliation for ${selectedCount} ${selectedCount === 1 ? "job" : "jobs"}?`}
      description="This marks the selected unknown-outcome jobs as reviewed. It re-runs nothing, and these jobs cannot be retried afterwards."
      size="lg"
      dismissible={!busy}
      initialFocusRef={initialFocusRef}
      returnFocusRef={returnFocusRef}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!canSubmit} loading={busy} onClick={() => void handleSubmit()}>
            Record reconciliation
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Callout tone="warning" title="Nothing is re-run or retried">
          Recording reconciliation only records that you reviewed these outcomes so maintenance and upgrades can continue.
          Redo any missing external effect through its own feature instead.
        </Callout>

        <section aria-label="Selected jobs by type" className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold text-ink">Selected jobs by type</h3>
          <ul className="flex flex-col gap-2">
            {groups.map((group) => (
              <li
                key={group.type}
                className="rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 text-sm"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Id value={group.type} />
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={group.externalEffect ? "warning" : "neutral"}>
                      {group.externalEffect ? "External effect" : "Housekeeping"}
                    </Badge>
                    <span className="font-medium tabular-nums text-ink">
                      {group.count} {group.count === 1 ? "job" : "jobs"}
                    </span>
                  </div>
                </div>
                <p className="mt-1.5 text-body">
                  {reconciliationGuidanceForType(group.type, group.externalEffect)}
                </p>
              </li>
            ))}
          </ul>
        </section>

        {hasExternalEffect ? (
          <Checkbox
            label="I have checked the other systems for the job types listed"
            checked={checked}
            disabled={busy}
            required
            onCheckedChange={setChecked}
          />
        ) : null}

        <div className="flex flex-col gap-1.5">
          <label htmlFor={inputId} className="text-sm font-medium text-ink">
            Type <strong className="font-mono">{CONFIRMATION_WORD}</strong> to confirm
          </label>
          <input
            ref={initialFocusRef}
            id={inputId}
            type="text"
            value={typed}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setTyped(event.target.value)}
            className="min-h-11 rounded-[var(--radius-control)] border border-control-border bg-surface px-3 font-mono text-sm text-ink"
          />
        </div>

        {error ? (
          <Callout tone="danger" live="assertive">
            {error}
          </Callout>
        ) : null}
      </div>
    </Dialog>
  );
}

export function BatchAuditReference({
  requestId,
  batchId,
  canViewAudit,
}: {
  requestId: string | null | undefined;
  batchId?: string | null;
  canViewAudit: boolean;
}) {
  if (!requestId && !batchId) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-sm">
      {requestId ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 break-all">
            Audit reference: <code className="font-mono text-xs">{requestId}</code>
          </span>
          <CopyButton value={requestId} label="Copy audit reference" />
          {canViewAudit ? (
            <Link
              href={`/admin/audit?correlationId=${encodeURIComponent(requestId)}`}
              className="inline-flex min-h-11 items-center text-sm font-medium text-action underline"
            >
              View audit entries for this batch
            </Link>
          ) : null}
        </div>
      ) : null}
      {batchId ? (
        <p className="min-w-0 break-all text-xs text-muted">Batch {batchId}</p>
      ) : null}
    </div>
  );
}

export function BulkReconcileResultCallout({
  result,
  canViewAudit = false,
  onDismiss,
}: {
  result: ReconcileBatchResult;
  canViewAudit?: boolean;
  onDismiss: () => void;
}) {
  const { counts, items } = result;
  const notRecorded = items.filter((item) => item.outcome !== "reconciled");
  const tone =
    counts.failed > 0
      ? "danger"
      : counts.reconciled === 0 || notRecorded.length > 0
        ? "warning"
        : "success";
  const title =
    counts.failed > 0
      ? "Bulk reconciliation completed with unconfirmed items"
      : notRecorded.length > 0
        ? "Bulk reconciliation completed with skipped items"
        : "Reconciliation recorded";

  return (
    <Callout tone={tone} title={title} live={counts.failed > 0 ? "assertive" : "polite"}>
      <div className="flex min-w-0 flex-col gap-3">
        {counts.failed > 0 ? (
          <p className="font-medium text-ink">
            {`Not confirmed for ${counts.failed} ${counts.failed === 1 ? "job" : "jobs"}. The list has been refreshed - any still marked 'Awaiting reconciliation' can be selected and tried again.`}
          </p>
        ) : null}
        <p>
          Recorded: <strong className="tabular-nums">{counts.reconciled}</strong>
          {" · "}Skipped (already reconciled): <strong className="tabular-nums">{counts.skipped_already_reconciled}</strong>
          {" · "}Skipped (not unknown): <strong className="tabular-nums">{counts.skipped_not_unknown}</strong>
          {" · "}Not found: <strong className="tabular-nums">{counts.not_found}</strong>
          {" · "}Not confirmed: <strong className="tabular-nums">{counts.failed}</strong>
        </p>
        <BatchAuditReference
          requestId={result.requestId}
          batchId={result.batchId}
          canViewAudit={canViewAudit}
        />
        {notRecorded.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            <p className="font-medium text-ink">Jobs not recorded</p>
            <ul className="flex min-w-0 flex-col gap-1.5">
              {notRecorded.map((item) => (
                <li
                  key={item.publicId}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-line bg-surface px-3 py-2 text-sm"
                >
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                    <Id value={item.publicId} />
                    {item.jobType ? <span className="min-w-0 break-all text-muted">({item.jobType})</span> : null}
                    <span className="min-w-0 break-words">{formatReconcileOutcome(item.outcome)}</span>
                  </div>
                  {item.outcome !== "not_found" ? (
                    <Link
                      href={`/admin/jobs/${item.publicId}`}
                      className="inline-flex min-h-11 items-center text-sm font-medium text-action underline"
                    >
                      Details
                    </Link>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div>
          <Button variant="secondary" onClick={onDismiss}>
            Dismiss summary
          </Button>
        </div>
      </div>
    </Callout>
  );
}
