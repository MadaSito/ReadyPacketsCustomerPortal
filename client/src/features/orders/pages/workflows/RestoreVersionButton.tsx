/**
 * Increment 21 (R18, S13–S16): "Restore this version" button + confirmation dialog for earlier published workflow versions.
 * Creates a new draft copied from the selected version and opens it, or offers "Open the draft" on WORKFLOW_DRAFT_EXISTS.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { errorMessage, safeError, useTRPC } from "@/lib/trpc";
import { Button, Callout, ConfirmDialog, Dialog, useToast } from "@/ui";

export function RestoreVersionButton({
  workflowId,
  versionId,
  versionNumber,
  isCurrent,
  size = "md",
}: {
  workflowId: string;
  versionId: string;
  versionNumber: number;
  isCurrent: boolean;
  size?: "sm" | "md";
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [, setLocation] = useLocation();
  const restore = useMutation(trpc.orders.admin.workflows.restoreVersion.mutationOptions());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [existingDraftId, setExistingDraftId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  if (isCurrent) return null;

  return (
    <>
      <Button
        ref={triggerRef}
        size={size}
        variant="secondary"
        className="min-h-11"
        leadingIcon={size === "md" ? <RotateCcw aria-hidden="true" /> : undefined}
        title={`Create a new draft of this same workflow copied from version ${versionNumber}`}
        onClick={() => setConfirmOpen(true)}
      >
        Restore this version
        {size === "sm" ? <span className="sr-only">{` (new draft of this workflow from version ${versionNumber})`}</span> : null}
      </Button>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Restore version ${versionNumber}?`}
        description={`This creates a new draft copied from version ${versionNumber}. Nothing changes until you publish. Publishing creates a new version used by new orders only; orders already started keep the version they started on.`}
        confirmLabel={`Create draft from version ${versionNumber}`}
        onConfirm={async () => {
          try {
            const result = await restore.mutateAsync({ workflowId, versionId });
            setConfirmOpen(false);
            await queryClient.invalidateQueries({ queryKey: trpc.orders.admin.workflows.pathKey() });
            setLocation(`/admin/workflows/drafts/${result.draftId}`);
          } catch (error) {
            const safe = safeError(error);
            const details = (safe as { details?: Record<string, unknown> } | undefined)?.details;
            const draftId = typeof details?.draftId === "string" ? details.draftId : null;
            if (safe?.reasonCode === "WORKFLOW_DRAFT_EXISTS" && draftId) {
              setConfirmOpen(false);
              setExistingDraftId(draftId);
              return;
            }
            toast.show({
              tone: "danger",
              title: `Could not restore version ${versionNumber}`,
              description: errorMessage(error),
            });
          }
        }}
      />

      <Dialog
        open={existingDraftId !== null}
        onOpenChange={(open) => (!open ? setExistingDraftId(null) : undefined)}
        returnFocusRef={triggerRef}
        title="A draft already exists"
        description="Finish or discard the existing draft before restoring another version."
        footer={
          <>
            <Button variant="secondary" onClick={() => setExistingDraftId(null)}>
              Close
            </Button>
            {existingDraftId ? (
              <Button asChild>
                <Link href={`/admin/workflows/drafts/${existingDraftId}`}>Open the draft</Link>
              </Button>
            ) : null}
          </>
        }
      >
        <Callout tone="info">
          Only one draft can be open for a workflow at a time. Open the current draft to continue editing or discard it first.
        </Callout>
      </Dialog>
    </>
  );
}
