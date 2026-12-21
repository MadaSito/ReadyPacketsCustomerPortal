/**
 * Increment 21 (R24, S20): "Add policies from files" bulk draft upload dialog.
 * Converts .docx/.md/.pdf/.txt in the browser via @/lib/docconvert, enforces pre-flight limits
 * (max 50 files, 180,000 UTF-8 bytes per file, 3 MB total UTF-8 bodyText), previews via
 * compliance.policies.admin.bulkPreview, and creates drafts via bulkCreate.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import { useRef, useState } from "react";
import { importDocumentFile, MAX_DOCCONVERT_BYTES } from "@/lib/docconvert";
import { errorMessage, safeError, useTRPC } from "@/lib/trpc";
import { Badge, Button, Callout, DataTable, Dialog, Select, StepUpCancelledError, useStepUp, useToast } from "@/ui";

export const MAX_BULK_POLICY_FILES = 50;
export const MAX_BULK_FILE_BODY_BYTES = 180_000;
export const MAX_BULK_TOTAL_BODY_BYTES = 3 * 1024 * 1024;

export interface PreparedBulkPolicyFile {
  fileName: string;
  contentFormat: "plain_text" | "safe_markdown";
  bodyText: string;
}

type BulkAction = "create" | "new_version" | "skip";

const ACTION_LABELS: Readonly<Record<BulkAction, string>> = {
  create: "Create new draft",
  new_version: "Add as a new draft version",
  skip: "Skip",
};

const ISSUE_LABELS: Readonly<Record<string, string>> = {
  BODY_INVALID: "Policy text is too short or invalid.",
  TITLE_INVALID: "File name does not produce a valid title.",
  TITLE_INVALID_CHARACTERS: "Title contains unsupported characters.",
};

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Validates pre-flight count and UTF-8 body byte limits before sending to the server. */
export function validateBulkPolicyLimits(files: readonly PreparedBulkPolicyFile[]): string | null {
  if (files.length === 0) return "Select at least one policy file.";
  if (files.length > MAX_BULK_POLICY_FILES) {
    return `Too many files selected (${files.length}). Upload at most ${MAX_BULK_POLICY_FILES} files at a time.`;
  }
  let totalBytes = 0;
  for (const file of files) {
    const bytes = utf8ByteLength(file.bodyText);
    if (bytes > MAX_BULK_FILE_BODY_BYTES) {
      return `“${file.fileName}” exceeds the ${MAX_BULK_FILE_BODY_BYTES.toLocaleString()} byte text limit per policy.`;
    }
    totalBytes += bytes;
  }
  if (totalBytes > MAX_BULK_TOTAL_BODY_BYTES) {
    return "Selected files exceed the 3 MB total text limit. Upload them in smaller batches.";
  }
  return null;
}

export function BulkPoliciesDialog({ onClose }: { onClose: () => void }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const toast = useToast();
  const stepUp = useStepUp();
  const inputRef = useRef<HTMLInputElement>(null);
  const previewMut = useMutation(trpc.compliance.policies.admin.bulkPreview.mutationOptions());
  const createMut = useMutation(trpc.compliance.policies.admin.bulkCreate.mutationOptions());

  const [preparing, setPreparing] = useState(false);
  const [prepared, setPrepared] = useState<PreparedBulkPolicyFile[]>([]);
  const [previewItems, setPreviewItems] = useState<
    Awaited<ReturnType<typeof previewMut.mutateAsync>>["items"] | null
  >(null);
  const [choices, setChoices] = useState<Record<number, BulkAction>>({});
  const [error, setError] = useState<string | null>(null);
  const [stalePreview, setStalePreview] = useState(false);

  async function runPreview(files: PreparedBulkPolicyFile[]) {
    setError(null);
    setStalePreview(false);
    try {
      const result = await stepUp.run(() => previewMut.mutateAsync({ files }), {
        reason: "Verify your identity to preview policy drafts for upload.",
      });
      setPreviewItems(result.items);
      const initial: Record<number, BulkAction> = {};
      for (const item of result.items) {
        initial[item.index] = item.status === "invalid" ? "skip" : item.defaultAction;
      }
      setChoices(initial);
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setError(errorMessage(err, "Could not preview the selected files."));
    }
  }

  async function handleFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const rawFiles = Array.from(fileList);
    setError(null);
    setStalePreview(false);
    setPreviewItems(null);

    if (rawFiles.length > MAX_BULK_POLICY_FILES) {
      setPrepared([]);
      setError(`Too many files selected (${rawFiles.length}). Upload at most ${MAX_BULK_POLICY_FILES} files at a time.`);
      return;
    }

    for (const file of rawFiles) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".txt") || lower.endsWith(".md")) {
        if (file.size > MAX_BULK_FILE_BODY_BYTES) {
          setPrepared([]);
          setError(`"${file.name}" exceeds the ${MAX_BULK_FILE_BODY_BYTES.toLocaleString()}-byte per-file limit.`);
          return;
        }
      } else if (file.size > MAX_DOCCONVERT_BYTES) {
        setPrepared([]);
        setError(`"${file.name}" exceeds the 10 MB file size limit.`);
        return;
      }
    }

    setPreparing(true);
    try {
      const next: PreparedBulkPolicyFile[] = [];
      for (const file of rawFiles) {
        const lowerName = file.name.toLowerCase();
        if (lowerName.endsWith(".txt")) {
          next.push({
            fileName: file.name,
            contentFormat: "plain_text",
            bodyText: await file.text(),
          });
        } else {
          const imported = await importDocumentFile(file);
          const isPlain = imported.sourceKind === "pdf";
          next.push({
            fileName: file.name,
            contentFormat: isPlain ? "plain_text" : "safe_markdown",
            bodyText: isPlain ? imported.plainText : imported.markdown,
          });
        }
      }
      const limitError = validateBulkPolicyLimits(next);
      if (limitError) {
        setPrepared([]);
        setError(limitError);
        return;
      }
      setPrepared(next);
      await runPreview(next);
    } catch (err) {
      setPrepared([]);
      setError(err instanceof Error ? err.message : "One or more files could not be read. Use .docx, .md, .pdf, or .txt files.");
    } finally {
      setPreparing(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function commit() {
    if (!previewItems || prepared.length === 0) return;
    setError(null);
    setStalePreview(false);
    try {
      const choiceList = previewItems.map((item) => ({
        index: item.index,
        sha256: item.sha256,
        action: item.status === "invalid" ? ("skip" as const) : (choices[item.index] ?? item.defaultAction),
      }));
      const result = await stepUp.run(() => createMut.mutateAsync({ files: prepared, choices: choiceList }), {
        reason: "Verify your identity to create policy drafts from uploaded files.",
      });
      await queryClient.invalidateQueries({ queryKey: trpc.compliance.policies.admin.listDocuments.queryKey() });
      toast.show({
        tone: "success",
        title: "Policy drafts created",
        description: `${result.documents.length} new ${result.documents.length === 1 ? "policy" : "policies"}, ${result.versions.length} new draft ${result.versions.length === 1 ? "version" : "versions"}, ${result.skipped.length} skipped.`,
      });
      onClose();
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      const safe = safeError(err);
      if (safe?.reasonCode === "BULK_PREVIEW_STALE") {
        setStalePreview(true);
        setError("Policies changed while you were reviewing. Preview again before creating drafts.");
        return;
      }
      setError(errorMessage(err, "Could not create policy drafts."));
    }
  }

  const actionableCount = previewItems
    ? previewItems.filter((item) => {
        const action = item.status === "invalid" ? "skip" : (choices[item.index] ?? item.defaultAction);
        return action !== "skip";
      }).length
    : 0;

  return (
    <Dialog
      open
      size="xl"
      onOpenChange={(open) => (!open ? onClose() : undefined)}
      title="Add policies from files"
      description="Uploaded policies start as drafts so you can review and publish them."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          {stalePreview && prepared.length > 0 ? (
            <Button variant="secondary" loading={previewMut.isPending} onClick={() => void runPreview(prepared)}>
              Preview again
            </Button>
          ) : null}
          <Button
            loading={createMut.isPending}
            disabled={!previewItems || stalePreview || actionableCount === 0 || preparing || previewMut.isPending}
            onClick={() => void commit()}
          >
            Create drafts
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-line bg-surface-muted p-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-ink">Choose policy files</p>
            <p className="text-xs text-muted">
              Up to {MAX_BULK_POLICY_FILES} files (.docx, .md, .pdf, .txt), up to 3 MB of extracted text in total.
            </p>
          </div>
          <div>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept=".docx,.md,.pdf,.txt,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              aria-label="Choose policy files"
              className="sr-only"
              onChange={(event) => void handleFiles(event.currentTarget.files)}
            />
            <Button
              variant="secondary"
              leadingIcon={<Upload aria-hidden="true" />}
              loading={preparing || previewMut.isPending}
              onClick={() => inputRef.current?.click()}
            >
              {previewItems ? "Choose different files" : "Select files"}
            </Button>
          </div>
        </div>

        {error ? (
          <Callout tone="danger" live="assertive">
            {error}
          </Callout>
        ) : null}

        {previewItems ? (
          <DataTable
            caption="Policies to create as drafts"
            rows={previewItems}
            rowKey={(item) => `${item.index}:${item.fileName}`}
            empty="No files selected."
            columns={[
              {
                key: "file",
                header: "File",
                primary: true,
                cell: (item) => (
                  <span className="flex min-w-0 flex-col">
                    <span className="font-medium break-words text-ink">{item.fileName}</span>
                    {item.title ? (
                      <span className="text-xs break-words text-muted">
                        {item.title} · <code className="break-all">{item.slug}</code>
                      </span>
                    ) : null}
                  </span>
                ),
              },
              {
                key: "status",
                header: "Status",
                cell: (item) =>
                  item.status === "new" ? (
                    <Badge tone="success">New policy</Badge>
                  ) : item.status === "slug_exists" ? (
                    <span className="flex flex-col gap-0.5">
                      <Badge tone="warning">Already exists</Badge>
                      {item.existingDocument ? (
                        <span className="text-xs text-muted">{item.existingDocument.title}</span>
                      ) : null}
                    </span>
                  ) : (
                    <span className="flex flex-col gap-0.5">
                      <Badge tone="danger">Cannot import</Badge>
                      {item.issues.map((issue) => (
                        <span key={issue} className="text-xs text-danger">
                          {ISSUE_LABELS[issue] ?? issue}
                        </span>
                      ))}
                    </span>
                  ),
              },
              {
                key: "action",
                header: "Action",
                cell: (item) =>
                  item.status === "invalid" ? (
                    <span className="text-sm text-muted">Skip</span>
                  ) : (
                    <Select
                      aria-label={`Action for ${item.fileName}`}
                      value={choices[item.index] ?? item.defaultAction}
                      onChange={(event) => {
                        const nextAction = event.currentTarget.value as BulkAction;
                        setChoices((prev) => ({ ...prev, [item.index]: nextAction }));
                      }}
                      options={item.allowedActions.map((action) => ({
                        value: action,
                        label: ACTION_LABELS[action],
                      }))}
                    />
                  ),
              },
            ]}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
