/**
 * Increment 08 (D6) — the step-by-step wizard for one phase (audit maintainer). Pure presentation: the caller decides
 * the steps (`buildSteps`), supplies each step's content and the final action. Every step's content stays mounted
 * (hidden when not shown) so selected files and drafts survive moving between steps.
 *
 * WCAG 2.2: the step list is an ordered list with `aria-current="step"` and a written state per item (no colour-only
 * state); focus moves to the step heading on every step change; Back and Next are always visible and Next is
 * disabled only with its reason written next to it (`aria-describedby`); errors are summarised at the top.
 */
import { Check, Circle } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button, Callout } from "@/ui";
import { stepTitle, type WizardStep, type WizardStepKey } from "./wizardModel";

export interface StepWizardFinal {
  /** Button text on the last step, e.g. "Submit phase 1" or "Continue to the next phase". */
  label: string;
  run: () => void;
  busy: boolean;
  /** Why the final action is not available (written next to the disabled button). */
  disabledReason?: string | null;
  /** Optional helper line rendered under the button and linked via aria-describedby (e.g. S2a). */
  hint?: string | null;
}

export interface StepWizardProps {
  /** Accessible name of the step list, e.g. "Steps in Phase 1 intake". */
  label: string;
  steps: readonly WizardStep[];
  /** Step shown first (resume point). */
  initialIndex: number;
  renderStep: (key: WizardStepKey) => ReactNode;
  final?: StepWizardFinal | null;
  /** Errors to summarise at the top (customer wording); `step` makes the line a button that opens that step. */
  errors?: readonly WizardError[];
  /** Incremented on each refusal so repeated identical errors still move focus to the alert summary. */
  errorToken?: number;
  headingLevel?: 3 | 4;
  /** Ref to the error summary, so a dialog that failed can hand focus back to it on close. */
  summaryRef?: RefObject<HTMLDivElement | null>;
  /** Reveals a specific step without stealing focus from the error summary (e.g. after changed-text reload). */
  activeStepRequest?: { key: WizardStepKey; token: number } | null;
  /** Called whenever the user navigates to a different step (e.g. to refresh live upload limits on step entry). */
  onStepChange?: (key: WizardStepKey) => void;
}

export interface WizardError { message: string; step?: WizardStepKey }

export function StepWizard({ label, steps, initialIndex, renderStep, final, errors = [], errorToken = 0, headingLevel = 4, summaryRef, activeStepRequest, onStepChange }: StepWizardProps) {
  const [index, setIndex] = useState(() => Math.min(Math.max(initialIndex, 0), steps.length - 1));
  const [moved, setMoved] = useState(0);
  const [seenRequestToken, setSeenRequestToken] = useState(0);
  if (activeStepRequest && activeStepRequest.token !== seenRequestToken) {
    setSeenRequestToken(activeStepRequest.token);
    const i = steps.findIndex((s) => s.key === activeStepRequest.key);
    if (i >= 0) setIndex(i);
  }
  const headingRef = useRef<HTMLHeadingElement>(null);
  const ownSummaryRef = useRef<HTMLDivElement>(null);
  const errorsRef = summaryRef ?? ownSummaryRef;
  const reasonId = useId();
  const finalHintId = useId();
  const summaryId = useId();
  const safeIndex = Math.min(index, steps.length - 1);
  const step = steps[safeIndex]!;
  const last = safeIndex === steps.length - 1;
  const go = (next: number) => { setIndex(Math.min(Math.max(next, 0), steps.length - 1)); setMoved((n) => n + 1); };
  const goToKey = (key: WizardStepKey) => { const i = steps.findIndex((s) => s.key === key); if (i >= 0) go(i); };
  useEffect(() => { if (moved) headingRef.current?.focus(); }, [moved]);
  const prevStepKeyRef = useRef<WizardStepKey>(step.key);
  useEffect(() => {
    if (prevStepKeyRef.current !== step.key) {
      prevStepKeyRef.current = step.key;
      onStepChange?.(step.key);
    }
  }, [step.key, onStepChange]);
  // A new primary error is announced by moving focus to its summary; updating step items while typing must not steal focus.
  const primaryError = errors[0]?.message ?? "";
  useEffect(() => {
    if (primaryError) errorsRef.current?.focus();
  }, [primaryError, errorToken, errorsRef]);
  const Heading = headingLevel === 3 ? "h3" : "h4";
  const reason = last ? (final?.disabledReason ?? null) : step.blockedReason;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {errors.length ? (
        <div ref={errorsRef} role="alert" tabIndex={-1} className="outline-none" aria-labelledby={summaryId}>
          <Callout tone="danger" title={<span id={summaryId}>Please check the following</span>}>
            <ul className="ml-5 list-disc">
              {errors.map((e, i) => (
                <li key={`${e.step ?? ""}:${e.message}:${i}`} className="break-words">
                  {e.step ? <Button variant="link" onClick={() => goToKey(e.step!)}>{e.message}</Button> : e.message}
                </li>
              ))}
            </ul>
          </Callout>
        </div>
      ) : null}

      <ol aria-label={label} className="grid min-w-0 gap-2 sm:grid-flow-col sm:auto-cols-fr">
        {steps.map((s, i) => {
          const current = i === safeIndex;
          const state = current ? "Current step" : s.complete ? "Done" : "Not done";
          return (
            <li key={s.key} aria-current={current ? "step" : undefined} className="min-w-0">
              <button
                type="button"
                onClick={() => go(i)}
                className={[
                  "flex min-h-11 w-full min-w-0 items-start gap-2 rounded-[var(--radius-control)] border px-3 py-2 text-left",
                  current ? "border-action bg-surface font-semibold text-ink" : "border-line bg-surface text-body hover:underline",
                ].join(" ")}
              >
                <span aria-hidden="true" className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
                  {s.complete && !current ? <Check className="size-4" /> : current ? <span className="text-xs font-bold">{i + 1}</span> : <Circle className="size-4" />}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="break-words text-sm [overflow-wrap:anywhere]">
                    <span className="sr-only">{`Step ${i + 1} of ${steps.length}: `}</span>
                    {s.title}
                  </span>
                  {" "}
                  <span className="text-xs text-muted">{state}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <Heading ref={headingRef} tabIndex={-1} className="min-w-0 break-words text-base font-semibold text-ink outline-none">
        {stepTitle(step, safeIndex, steps.length)}
      </Heading>

      {steps.map((s, i) => (
        <div key={s.key} hidden={i !== safeIndex} className="min-w-0">
          {renderStep(s.key)}
        </div>
      ))}

      {steps.length > 1 || final ? (
        <div className="flex flex-col gap-2 border-t border-line pt-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <Button variant="secondary" size="lg" onClick={() => go(safeIndex - 1)} disabled={safeIndex === 0}>Back</Button>
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
            {reason ? <p id={reasonId} className="min-w-0 break-words text-sm text-body sm:text-right">{reason}</p> : null}
            {last ? (
              final ? (
                <div className="flex min-w-0 flex-col gap-1 sm:items-end">
                  <Button
                    size="lg"
                    onClick={final.run}
                    loading={final.busy}
                    disabled={Boolean(reason)}
                    className="h-auto min-h-11 max-w-full whitespace-normal break-words text-center"
                    aria-describedby={[reason ? reasonId : null, final.hint ? finalHintId : null].filter(Boolean).join(" ") || undefined}
                  >
                    {final.label}
                  </Button>
                  {final.hint ? (
                    <p id={finalHintId} className="min-w-0 break-words text-sm text-body sm:text-right">
                      {final.hint}
                    </p>
                  ) : null}
                </div>
              ) : null
            ) : (
              <Button size="lg" onClick={() => go(safeIndex + 1)} disabled={Boolean(reason)} aria-describedby={reason ? reasonId : undefined}>
                Next
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
