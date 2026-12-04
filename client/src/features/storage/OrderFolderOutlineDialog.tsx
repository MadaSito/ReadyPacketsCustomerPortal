/**
 * "Add several at once" dialog for Default order folders (/admin/storage/order-folders).
 *
 * Parses one `/` path per line with `parseOrderFolderOutline(text, { folders })`.
 * Lists every invalid line with its 1-based line number and adds nothing until all lines pass.
 */
import { useId, useRef, useState, type ChangeEvent, type RefObject } from "react";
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
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function OrderFolderOutlineDialog({
  open,
  onOpenChange,
  existingFolders,
  onApply,
  returnFocusRef,
}: OrderFolderOutlineDialogProps) {
  const autoId = useId().replace(/:/g, "");
  const fieldId = `outline-paths-${autoId}`;
  const calloutId = `outline-issues-${autoId}`;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const [text, setText] = useState("");
  const [emptyError, setEmptyError] = useState<string | null>(null);
  const [lineIssues, setLineIssues] = useState<OrderFolderOutlineIssue[]>([]);

  function resetAndChangeOpen(nextOpen: boolean) {
    composingRef.current = false;
    setText("");
    setEmptyError(null);
    setLineIssues([]);
    onOpenChange(nextOpen);
  }

  function handleTextChange(event: ChangeEvent<HTMLTextAreaElement>) {
    const raw = event.target.value;
    const nativeComposing =
      composingRef.current ||
      (event.nativeEvent instanceof InputEvent && event.nativeEvent.isComposing);

    if (nativeComposing) {
      setText(raw);
    } else {
      const normalized = normalizeFolderInput(raw);
      if (normalized !== raw) {
        const start = event.target.selectionStart;
        const end = event.target.selectionEnd;
        const nextStart =
          start !== null ? normalizeFolderInput(raw.slice(0, start)).length : null;
        const nextEnd =
          end !== null ? normalizeFolderInput(raw.slice(0, end)).length : null;
        setText(normalized);
        if (nextStart !== null && nextEnd !== null) {
          queueMicrotask(() => {
            textareaRef.current?.setSelectionRange(nextStart, nextEnd);
          });
        }
      } else {
        setText(raw);
      }
    }

    if (emptyError) setEmptyError(null);
    if (lineIssues.length > 0) setLineIssues([]);
  }

  function handleSubmit() {
    const normalizedText = normalizeFolderInput(text);
    if (normalizedText !== text) setText(normalizedText);

    if (normalizedText.trim() === "") {
      setEmptyError("Enter at least one folder path.");
      setLineIssues([]);
      textareaRef.current?.focus();
      return;
    }
    const parsed = parseOrderFolderOutline(normalizedText, { folders: [...existingFolders] });
    if (parsed.issues.length > 0) {
      setEmptyError(null);
      setLineIssues(parsed.issues);
      textareaRef.current?.focus();
      return;
    }
    onApply(parsed.folders);
    resetAndChangeOpen(false);
  }

  const fieldError =
    emptyError ??
    (lineIssues.length > 0
      ? `Fix ${lineIssues.length} ${lineIssues.length === 1 ? "line" : "lines"} listed below.`
      : undefined);

  const describedByIds = [
    `${fieldId}-hint`,
    fieldError ? `${fieldId}-error` : undefined,
    lineIssues.length > 0 ? calloutId : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Dialog
      open={open}
      onOpenChange={resetAndChangeOpen}
      title="Add several at once"
      description="Enter one folder path per line, using / between levels (for example Stage One/Notes). Blank lines are ignored."
      size="md"
      initialFocusRef={textareaRef}
      returnFocusRef={returnFocusRef}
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
          id={fieldId}
          label="Folder paths"
          required
          hint="Up to 4 levels deep and 60 folders in total across the template. Existing folders with the same name at the same level are reused."
          error={fieldError}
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
            aria-describedby={describedByIds}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              const normalized = normalizeFolderInput(event.currentTarget.value);
              if (normalized !== text) setText(normalized);
            }}
            onBlur={(event) => {
              if (composingRef.current) return;
              const normalized = normalizeFolderInput(event.currentTarget.value);
              if (normalized !== text) setText(normalized);
            }}
            onChange={handleTextChange}
          />
        </Field>

        {lineIssues.length > 0 ? (
          <div id={calloutId} className="ph-no-capture" data-clarity-mask="true">
            <Callout tone="danger" live="polite" title="Fix these lines before adding folders">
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
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
