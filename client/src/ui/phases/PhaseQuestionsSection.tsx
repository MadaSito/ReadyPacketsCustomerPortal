/**
 * Increment 26 W4: phase-level workflow questions editor inside PhaseForm.
 *
 * Administrators can add, edit, reorder, and remove up to 20 workflow questions per phase.
 * Each question gets an auto-generated immutable key (shown read-only inside "Advanced"),
 * a plain-text prompt (1..2,000 characters), and a "Require an answer" checkbox that gates
 * customer submission (not staff actions). Adding the first question enables
 * `stage.actions.answerQuestions` automatically.
 */
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { WORKFLOW_MARKUP_MESSAGE, WORKFLOW_MARKUP_RE } from "@shared/workflowStages";
import { Button, Checkbox, Field, IconButton, Textarea } from "@/ui";

export const MAX_STAGE_QUESTIONS = 20;
export const MAX_STAGE_QUESTION_PROMPT = 2_000;

export interface StageQuestionTemplate {
  key: string;
  prompt: string;
  required: boolean;
}

function nextQuestionKey(existing: readonly StageQuestionTemplate[]): string {
  const used = new Set(existing.map((q) => q.key));
  for (let i = 1; i <= 1000; i += 1) {
    const candidate = `q_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `q_${Date.now().toString(36)}`;
}

function computeRowKeys(questions: readonly StageQuestionTemplate[]): string[] {
  const seen = new Map<string, number>();
  return questions.map((q) => {
    const count = seen.get(q.key) ?? 0;
    seen.set(q.key, count + 1);
    return count === 0 ? q.key : `${q.key}__dup_${count}`;
  });
}

export function PhaseQuestionsSection({
  questions,
  onChange,
  errors,
  disabled,
  id,
  stageIndex,
  stageLabel,
}: {
  questions: readonly StageQuestionTemplate[];
  onChange: (next: StageQuestionTemplate[]) => void;
  errors: Readonly<Record<string, string>>;
  disabled: boolean;
  id: (suffix: string) => string;
  stageIndex?: number;
  stageLabel?: string;
}) {
  const [touchedKeys, setTouchedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const listRef = useRef<HTMLOListElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const pendingFocusKey = useRef<string | null>(null);
  const pendingFocusAdd = useRef(false);
  const pendingMoveFocus = useRef<{ index: number; direction: "up" | "down" } | null>(null);

  useEffect(() => {
    if (pendingMoveFocus.current) {
      const { index: targetIndex, direction } = pendingMoveFocus.current;
      pendingMoveFocus.current = null;
      const row = listRef.current?.querySelector<HTMLElement>(`li[data-rp-question-index="${targetIndex}"]`);
      if (row) {
        const sameDir = row.querySelector<HTMLButtonElement>(`button[data-rp-question-move="${direction}"]`);
        const oppositeDir = row.querySelector<HTMLButtonElement>(
          `button[data-rp-question-move="${direction === "up" ? "down" : "up"}"]`,
        );
        const targetBtn =
          sameDir && !sameDir.disabled ? sameDir : oppositeDir && !oppositeDir.disabled ? oppositeDir : null;
        targetBtn?.focus();
      }
    } else if (pendingFocusKey.current) {
      const targetKey = pendingFocusKey.current;
      pendingFocusKey.current = null;
      const el = document.getElementById(id(`question-${targetKey}-prompt`));
      el?.focus();
    } else if (pendingFocusAdd.current) {
      pendingFocusAdd.current = false;
      addButtonRef.current?.focus();
    }
  }, [questions, id]);

  const markTouched = (key: string) => {
    setTouchedKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const addQuestion = () => {
    if (disabled || questions.length >= MAX_STAGE_QUESTIONS) return;
    const key = nextQuestionKey(questions);
    pendingMoveFocus.current = null;
    pendingFocusKey.current = key;
    pendingFocusAdd.current = false;
    onChange([...questions, { key, prompt: "", required: false }]);
  };

  const updateAt = (index: number, patch: Partial<StageQuestionTemplate>) => {
    onChange(questions.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= questions.length) return;
    pendingFocusKey.current = null;
    pendingFocusAdd.current = false;
    pendingMoveFocus.current = { index: target, direction: delta === -1 ? "up" : "down" };
    const copy = [...questions];
    const [moved] = copy.splice(index, 1);
    copy.splice(target, 0, moved!);
    onChange(copy);
  };

  const removeAt = (index: number) => {
    pendingMoveFocus.current = null;
    const nextQuestions = questions.filter((_, i) => i !== index);
    const nextRowKeys = computeRowKeys(nextQuestions);
    const nextFocusIdx = index < nextQuestions.length ? index : nextQuestions.length - 1;
    if (nextFocusIdx >= 0) {
      pendingFocusKey.current = nextRowKeys[nextFocusIdx]!;
      pendingFocusAdd.current = false;
    } else {
      pendingFocusKey.current = null;
      pendingFocusAdd.current = true;
    }
    onChange(nextQuestions);
  };

  const rowKeys = computeRowKeys(questions);

  return (
    <div className="grid min-w-0 gap-3">
      {errors[""] ? <p role="alert" className="text-sm font-medium text-danger">{errors[""]}</p> : null}
      {questions.length === 0 ? (
        <p className="text-sm text-muted">
          No workflow questions configured for this phase. Staff can still ask ad-hoc questions on individual orders.
        </p>
      ) : (
        <ol ref={listRef} className="grid min-w-0 gap-3">
          {questions.map((question, index) => {
            const number = index + 1;
            const rowKey = rowKeys[index]!;
            const touched = touchedKeys.has(rowKey);
            const clientPromptError = touched
              ? WORKFLOW_MARKUP_RE.test(question.prompt)
                ? WORKFLOW_MARKUP_MESSAGE
                : question.prompt.trim().length === 0
                  ? "Enter a question prompt."
                  : undefined
              : undefined;
            const promptError = errors[`${index}.prompt`] ?? clientPromptError;
            const keyError = errors[`${index}.key`];
            return (
              <li
                key={rowKey}
                data-rp-question-index={index}
                className="grid min-w-0 gap-3 rounded-[var(--radius-control)] border border-line bg-surface p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-ink">Question {number}</span>
                  <div className="flex flex-wrap items-center gap-1">
                    <IconButton
                      size="sm"
                      variant="ghost"
                      label={`Move question ${number} up`}
                      icon={<ArrowUp />}
                      data-rp-question-move="up"
                      disabled={disabled || index === 0}
                      onClick={() => move(index, -1)}
                    />
                    <IconButton
                      size="sm"
                      variant="ghost"
                      label={`Move question ${number} down`}
                      icon={<ArrowDown />}
                      data-rp-question-move="down"
                      disabled={disabled || index === questions.length - 1}
                      onClick={() => move(index, 1)}
                    />
                    <IconButton
                      size="sm"
                      variant="ghost"
                      label={stageLabel ? `Remove question ${number}: ${stageLabel}` : `Remove question ${number}`}
                      icon={<Trash2 />}
                      disabled={disabled}
                      onClick={() => removeAt(index)}
                    />
                  </div>
                </div>
                <div
                  className="grid min-w-0 gap-1"
                  data-issue-path={stageIndex !== undefined ? `stages.${stageIndex}.questions.${index}.key` : undefined}
                >
                  <Field
                    id={id(`question-${rowKey}-prompt`)}
                    label={`Question ${number} prompt`}
                    required
                    hint={`Plain text without markup, 1 to ${MAX_STAGE_QUESTION_PROMPT.toLocaleString()} characters.`}
                    error={promptError}
                  >
                    <Textarea
                      rows={3}
                      maxLength={MAX_STAGE_QUESTION_PROMPT}
                      disabled={disabled}
                      value={question.prompt}
                      data-issue-path={stageIndex !== undefined ? `stages.${stageIndex}.questions.${index}.prompt` : undefined}
                      onBlur={() => markTouched(rowKey)}
                      onChange={(event) => updateAt(index, { prompt: event.currentTarget.value })}
                    />
                  </Field>
                  <p className="text-xs text-muted">
                    {question.prompt.length} of {MAX_STAGE_QUESTION_PROMPT.toLocaleString()} characters
                  </p>
                </div>
                <Checkbox
                  id={id(`question-${rowKey}-required`)}
                  checked={question.required}
                  disabled={disabled}
                  className="min-h-11 justify-center"
                  label="Require an answer"
                  description="Required answers must be provided before the customer can submit this phase. Staff can still move the order on."
                  onCheckedChange={(checked) => updateAt(index, { required: checked })}
                />
                <details className="text-xs text-muted">
                  <summary className="inline-flex min-h-11 cursor-pointer items-center font-medium text-ink">
                    Advanced
                  </summary>
                  <div className="mt-1 flex flex-wrap items-center gap-2 rounded-[var(--radius-control)] bg-surface-soft px-3 py-2">
                    <span className="font-medium text-ink">Question key:</span>
                    <code className="font-mono break-all text-body">{question.key}</code>
                    <span className="text-muted">(read-only; keeps questions matched across workflow updates)</span>
                    {keyError ? <p className="w-full text-danger">{keyError}</p> : null}
                  </div>
                </details>
              </li>
            );
          })}
        </ol>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          ref={addButtonRef}
          size="sm"
          variant="secondary"
          leadingIcon={<Plus aria-hidden="true" />}
          disabled={disabled || questions.length >= MAX_STAGE_QUESTIONS}
          onClick={addQuestion}
        >
          Add question
        </Button>
        {questions.length >= MAX_STAGE_QUESTIONS ? (
          <p className="text-xs text-muted">Maximum {MAX_STAGE_QUESTIONS} workflow questions per phase.</p>
        ) : (
          <p className="text-xs text-muted">{questions.length} of {MAX_STAGE_QUESTIONS} workflow questions</p>
        )}
      </div>
    </div>
  );
}
