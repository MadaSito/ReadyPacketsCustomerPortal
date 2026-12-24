/** Workflow designer — form fields shared by the wizard steps and the canvas side panel. */
import { AlertTriangle, CircleAlert, ExternalLink } from "lucide-react";
import { Callout, Checkbox, Field, Input, Select, StatusColorPicker } from "@/ui";
import { CUSTOMER_TRANSITION_LABEL_WARNING_RE } from "../../stages/wizardModel";
import { ACTORS, fieldError, KIND_OPTIONS, stateLabel, toggleActor, TONE_OPTIONS, type DraftDefinition, type DraftState, type DraftTransition, type WorkflowIssue } from "./model";

export function StatusFields({ state, index, issues, onChange }: { state: DraftState; index: number; issues: readonly WorkflowIssue[]; onChange: (patch: Partial<DraftState>) => void }) {
  const at = (field: string) => fieldError(issues, `states.${index}.${field}`);
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Staff label" required error={at("label")}>
        <Input value={state.label} maxLength={60} onChange={(event) => onChange({ label: event.target.value })} />
      </Field>
      <Field label="Customers see" required hint="Shown to the customer on their order." error={at("customerLabel")}>
        <Input value={state.customerLabel} maxLength={60} onChange={(event) => onChange({ customerLabel: event.target.value })} />
      </Field>
      <Field label="Key" required hint="Lowercase letters, digits and underscores; used in reports and automations." error={at("key")}>
        <Input value={state.key} maxLength={48} spellCheck={false} autoCapitalize="none" className="font-mono" onChange={(event) => onChange({ key: event.target.value })} />
      </Field>
      <Field label="Stage">
        <Select value={state.kind} options={KIND_OPTIONS} onChange={(event) => onChange({ kind: event.target.value as DraftState["kind"] })} />
      </Field>
      <Field label="Badge tone">
        <Select value={state.tone} options={TONE_OPTIONS} onChange={(event) => onChange({ tone: event.target.value as DraftState["tone"] })} />
      </Field>
      <div className="min-w-0 space-y-2 sm:col-span-2">
        <StatusColorPicker
          name={`state-color-${index}`}
          value={state.color ?? null}
          onChange={(color) => onChange({ color })}
          previewLabel={state.label.trim() || state.key || "Status"}
          tone={state.tone}
          hint="Leave on Automatic to follow the colour set on the Order statuses page"
          error={at("color")}
        />
        {/* A new tab keeps unsaved designer edits (the designer has no leave guard). */}
        <a
          href="/admin/workflows/statuses"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Manage shared statuses (opens in a new tab)"
          className="inline-flex min-h-11 items-center gap-1 rounded px-1 text-sm font-semibold text-link underline underline-offset-2 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          Manage shared statuses
          <ExternalLink aria-hidden="true" className="size-4 shrink-0" />
        </a>
      </div>
    </div>
  );
}

export function TransitionRouteFields({ definition, transition, index, issues, onChange }: { definition: DraftDefinition; transition: DraftTransition; index: number; issues: readonly WorkflowIssue[]; onChange: (patch: Partial<DraftTransition>) => void }) {
  const options = uniqueStateOptions(definition);
  const at = (field: string) => fieldError(issues, `transitions.${index}.${field}`) ?? (field === "from" ? fieldError(issues, `transitions.${index}`) : undefined);
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="From status" required error={at("from")}>
        <Select value={transition.from} placeholder="Choose a status" options={withCurrent(options, transition.from)} onChange={(event) => onChange({ from: event.target.value })} />
      </Field>
      <Field label="To status" required error={at("to")}>
        <Select value={transition.to} placeholder="Choose a status" options={withCurrent(options, transition.to)} onChange={(event) => onChange({ to: event.target.value })} />
      </Field>
    </div>
  );
}

export function TransitionWhoFields({ definition, transition, index, issues, onChange }: { definition: DraftDefinition; transition: DraftTransition; index: number; issues: readonly WorkflowIssue[]; onChange: (patch: Partial<DraftTransition>) => void }) {
  const error = fieldError(issues, `transitions.${index}.allowedBy`);
  return (
    <fieldset
      data-issue-path={`transitions.${index}.allowedBy`}
      tabIndex={-1}
      className="flex flex-col gap-2 rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
    >
      <legend className="mb-1 text-sm font-medium text-ink">
        Who may move an order from {stateLabel(definition, transition.from)} to {stateLabel(definition, transition.to)}
      </legend>
      <div className="flex flex-wrap gap-x-6 gap-y-3">
        {ACTORS.map((actor) => (
          <Checkbox
            key={actor.value}
            label={actor.label}
            checked={transition.allowedBy.includes(actor.value)}
            onCheckedChange={(on) => onChange({ allowedBy: toggleActor(transition.allowedBy, actor.value, on) })}
          />
        ))}
      </div>
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

export function TransitionNoticeFields({ definition, transition, index, issues, onChange }: { definition: DraftDefinition; transition: DraftTransition; index: number; issues: readonly WorkflowIssue[]; onChange: (patch: Partial<DraftTransition>) => void }) {
  const name = `${stateLabel(definition, transition.from)} to ${stateLabel(definition, transition.to)}`;
  const customerLabelWarning =
    transition.allowedBy.includes("customer") &&
    CUSTOMER_TRANSITION_LABEL_WARNING_RE.test(transition.actionLabel ?? "");
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-sm font-medium text-ink">{name}</legend>
      <Checkbox label="Notify the customer" description="Sends the order status e-mail and an in-app notice." checked={transition.notifyCustomer} onCheckedChange={(on) => onChange({ notifyCustomer: on })} />
      <Checkbox label="Require a note" description="The person moving the order must explain why." checked={transition.requiresNote} onCheckedChange={(on) => onChange({ requiresNote: on })} />
      <Field
        label="Button label (optional)"
        hint="Customers see this on the phase's submit step when choosing between actions or outside a single forward move. Use words like “Submit” or “Approve”; avoid “Finish order”."
        error={fieldError(issues, `transitions.${index}.actionLabel`)}
      >
        <Input
          value={transition.actionLabel ?? ""}
          maxLength={60}
          onChange={(event) => onChange({ actionLabel: event.target.value || undefined })}
        />
      </Field>
      {customerLabelWarning ? (
        <Callout tone="warning" title="Check this customer-facing label">
          Avoid phrases like “Finish order” or “Start phase” on customer actions. Use clear wording such as “Submit” or “Approve”. You can still save and publish.
        </Callout>
      ) : null}
    </fieldset>
  );
}

/** Server issues as a list; errors first. `title` names the section, e.g. "Problems to fix in this step". */
export function IssueList({ issues, title, live, onJump }: { issues: readonly WorkflowIssue[]; title: string; live?: boolean; onJump?: (issue: WorkflowIssue) => void }) {
  if (issues.length === 0) return null;
  const errors = issues.filter((issue) => issue.severity === "error");
  const warnings = issues.filter((issue) => issue.severity === "warning");
  return (
    <Callout tone={errors.length ? "danger" : "warning"} title={title} live={live ? "polite" : undefined}>
      <ul className="mt-1 flex flex-col gap-1">
        {[...errors, ...warnings].map((issue, i) => (
          <li key={`${issue.code}-${issue.path}-${i}`} className="flex items-start gap-2">
            {issue.severity === "error" ? <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" /> : <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />}
            <span className="min-w-0 flex-1 break-words">
              <span className="sr-only">{issue.severity === "error" ? "Error: " : "Warning: "}</span>
              {issue.message}
            </span>
            {onJump ? (
              <button
                type="button"
                onClick={() => onJump(issue)}
                aria-label={`Show: ${issue.message}`}
                className="inline-flex min-h-6 shrink-0 items-center rounded px-1 text-sm font-semibold text-link underline underline-offset-2 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:min-h-11"
              >
                Show
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </Callout>
  );
}

function uniqueStateOptions(definition: DraftDefinition) {
  const seen = new Set<string>();
  const options: { value: string; label: string }[] = [];
  for (const state of definition.states) {
    const key = state.key.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    options.push({ value: key, label: state.label.trim() || key });
  }
  return options;
}

/** Keeps an unknown current value selectable so the select never silently changes it. */
function withCurrent(options: { value: string; label: string }[], current: string) {
  return !current || options.some((option) => option.value === current) ? options : [...options, { value: current, label: `${current} (not a status)` }];
}
