/**
 * Increment 26 (W3): Shared dialog for cloning a workflow, a specific published version,
 * or an open draft as a brand-new unpublished workflow draft.
 * A clone is always a draft, never default, and never published by the clone action.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useLocation } from "wouter";
import { errorMessage, useTRPC } from "@/lib/trpc";
import { Button, Callout, Dialog, Field, Input, Select } from "@/ui";
import { keyFromLabel } from "./model";

export type CloneWorkflowSource =
  | { kind: "workflow"; workflowPublicId: string; workflowName: string; defaultVersionPublicId: string }
  | { kind: "version"; workflowName: string; versionPublicId: string; versionNumber: number }
  | { kind: "draft"; draftPublicId: string; draftName: string };

export interface CloneWorkflowDialogProps {
  source: CloneWorkflowSource | null;
  onClose: () => void;
  onCloned?: (draftPublicId: string) => void;
}

function sourceBaseName(source: CloneWorkflowSource): string {
  return source.kind === "draft" ? source.draftName : source.workflowName;
}

function initialCopyName(source: CloneWorkflowSource): string {
  const base = sourceBaseName(source).trim() || "Workflow";
  const suffix = " (copy)";
  return base.length + suffix.length <= 120 ? `${base}${suffix}` : `${base.slice(0, 120 - suffix.length)}${suffix}`;
}

export function CloneWorkflowDialog({ source, onClose, onCloned }: CloneWorkflowDialogProps) {
  if (!source) return null;
  return <CloneWorkflowDialogInner key={`${source.kind}:${source.kind === "workflow" ? source.workflowPublicId : source.kind === "version" ? source.versionPublicId : source.draftPublicId}`} source={source} onClose={onClose} onCloned={onCloned} />;
}

function CloneWorkflowDialogInner({
  source,
  onClose,
  onCloned,
}: {
  source: CloneWorkflowSource;
  onClose: () => void;
  onCloned?: (draftPublicId: string) => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const createDraft = useMutation(trpc.orders.admin.workflows.drafts.create.mutationOptions());

  const defaultName = initialCopyName(source);
  const [name, setName] = useState(defaultName);
  const [workflowKey, setWorkflowKey] = useState(() => keyFromLabel(defaultName, new Set()));
  const [keyEdited, setKeyEdited] = useState(false);
  const [selectedVersionId, setSelectedVersionId] = useState(
    source.kind === "workflow" ? source.defaultVersionPublicId : source.kind === "version" ? source.versionPublicId : "",
  );
  const [problem, setProblem] = useState<string | null>(null);

  const versionsQuery = useQuery(
    trpc.orders.admin.workflows.versions.queryOptions(
      { workflowId: source.kind === "workflow" ? source.workflowPublicId : "" },
      { enabled: source.kind === "workflow", retry: false },
    ),
  );
  const versionList = versionsQuery.data?.versions ?? [];

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!keyEdited) setWorkflowKey(keyFromLabel(nextName, new Set()));
  };

  const title =
    source.kind === "version"
      ? `Clone version ${source.versionNumber} as new workflow`
      : source.kind === "draft"
        ? `Clone draft “${source.draftName}”`
        : `Clone “${source.workflowName}”`;

  const canSubmit = Boolean(name.trim()) && Boolean(workflowKey.trim()) && (source.kind === "draft" || Boolean(selectedVersionId));

  const submit = async () => {
    setProblem(null);
    if (!name.trim()) {
      setProblem("Enter a name for the cloned workflow.");
      return;
    }
    if (!workflowKey.trim()) {
      setProblem("Enter a workflow key.");
      return;
    }
    try {
      const payload =
        source.kind === "draft"
          ? ({ from: "copy", copyDraftId: source.draftPublicId, name: name.trim(), workflowKey: workflowKey.trim() } as Parameters<
              typeof createDraft.mutateAsync
            >[0])
          : { from: "copy" as const, copyVersionId: selectedVersionId, name: name.trim(), workflowKey: workflowKey.trim() };
      const created = await createDraft.mutateAsync(payload);
      await queryClient.invalidateQueries({ queryKey: trpc.orders.admin.workflows.pathKey() });
      onClose();
      if (onCloned) onCloned(created.publicId);
      else navigate(`/admin/workflows/drafts/${created.publicId}`);
    } catch (err) {
      setProblem(errorMessage(err));
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={title}
      description="Creates a new unpublished draft of a separate workflow. A clone is never set as default and never published automatically."
      footer={
        <>
          <Button variant="secondary" disabled={createDraft.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button loading={createDraft.isPending} disabled={!canSubmit} onClick={() => void submit()}>
            Create cloned draft
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-4">
        {problem ? (
          <Callout tone="danger" live="assertive">
            {problem}
          </Callout>
        ) : null}

        <Field label="Workflow name" required>
          <Input value={name} maxLength={120} onChange={(event) => handleNameChange(event.target.value)} />
        </Field>

        <Field
          label="Workflow key"
          required
          hint="Lowercase letters, digits, and underscores. Used in exports and identifiers."
        >
          <Input
            value={workflowKey}
            maxLength={64}
            className="font-mono"
            onChange={(event) => {
              setKeyEdited(true);
              setWorkflowKey(event.target.value);
            }}
          />
        </Field>

        {source.kind === "workflow" && versionList.length > 1 ? (
          <Field label="Version to clone" required>
            <Select
              value={selectedVersionId}
              options={versionList.map((v) => ({
                value: v.publicId,
                label: `Version ${v.versionNumber}${v.isCurrent ? " (Current)" : ""}${v.changeNote ? ` — ${v.changeNote}` : ""}`,
              }))}
              onChange={(event) => setSelectedVersionId(event.target.value)}
            />
          </Field>
        ) : null}

        <Callout tone="info">
          Existing orders keep their current workflow version and are not affected by cloning.
        </Callout>
      </div>
    </Dialog>
  );
}
