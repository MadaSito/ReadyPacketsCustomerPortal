/**
 * "Add several at once" dialog for Default order folders (/admin/storage/order-folders).
 *
 * Parses one `/` path per line with `parseOrderFolderOutline(text, { folders })`.
 * Lists every invalid line with its 1-based line number and adds nothing until all lines pass.
 */
import { useRef, useState } from "react";
import { Button, Callout, Dialog, Field, Textarea } from "@/ui";
import {
  describeFolderIssue,
  normalizeFolderInput,
  parseOrderFolderOutline,
  type OrderFolderOutlineIssue,
  type OrderFolderTemplateNode,
} from "./orderFolderTemplateModel";

export interface OrderFolderOutlineDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existingFolders: readonly OrderFolderTemplateNode[];
  onApply: (mergedFolders: OrderFolderTemplateNode[]) => void;
}

export function OrderFolderOutlineDialog({
  open,
  onOpenChange,
  existingFolders,
  onApply,
}: OrderFolderOutlineDialogProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [emptyError, setEmptyError] = useState<string | null>(null);
  const [lineIssues, setLineIssues] = useState<OrderFolderOutlineIssue[]>([]);

  function resetAndChangeOpen(nextOpen: boolean) {
    setText("");
    setEmptyError(null);
    setLineIssues([]);
    onOpenChange(nextOpen);
  }

  function handleSubmit() {
    if (text.trim() === "") {
      setEmptyError("Enter at least one folder path.");
      setLineIssues([]);
      textareaRef.current?.focus();
      return;
    }
    const parsed = parseOrderFolderOutline(text, { folders: [...existingFolders] });
    if (parsed.issues.length > 0) {
      setEmptyError(null);
      setLineIssues(parsed.issues);
      textareaRef.current?.focus();
      return;
    }
    onApply(parsed.folders);
    resetAndChangeOpen(false);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={resetAndChangeOpen}
      title="Add several at once"
      description="Enter one folder path per line, using / between levels (for example Stage One/Notes). Blank lines are ignored."
      size="md"
      initialFocusRef={textareaRef}
      footer={
        <>
          <Button variant="secondary" onClick={() => resetAndChangeOpen(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit}>Add folders</Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-4">
        <Field
          label="Folder paths"
          required
          hint="Up to 4 levels deep and 60 folders in total across the template. Existing folders with the same name at the same level are reused."
          error={emptyError ?? undefined}
        >
          <Textarea
            ref={textareaRef}
            rows={7}
            value={text}
            placeholder={"Stage One\nStage One/Notes\nStage Two/Review"}
            autoComplete="off"
            spellCheck={false}
            className="ph-no-capture font-mono text-sm"
            data-clarity-mask="true"
            aria-invalid={emptyError || lineIssues.length > 0 ? true : undefined}
            onChange={(event) => {
              setText(normalizeFolderInput(event.target.value));
              if (emptyError) setEmptyError(null);
              if (lineIssues.length > 0) setLineIssues([]);
            }}
          />
        </Field>

        {lineIssues.length > 0 ? (
          <Callout tone="danger" title="Fix these lines before adding folders">
            <p className="mb-2">Nothing was added. Update the lines below and try again:</p>
            <ul className="list-disc space-y-1 pl-5">
              {lineIssues.map((issue, idx) => (
                <li key={`${issue.line}-${issue.code}-${idx}`} className="break-words">
                  <span className="font-semibold">Line {issue.line}:</span>{" "}
                  {describeFolderIssue(issue.code)}
                </li>
              ))}
            </ul>
          </Callout>
        ) : null}
      </div>
    </Dialog>
  );
}
