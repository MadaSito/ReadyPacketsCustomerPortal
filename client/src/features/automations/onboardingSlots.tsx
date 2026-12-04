/**
 * Increment 12 (D4) — `OnboardingStepActionsSlot` for the Welcome Wizard builder (`/admin/onboarding`).
 *
 * Loaded lazily by `client/src/app/slots.tsx` so the `onboarding` and `automations` client features
 * never import each other directly.
 *
 * Security, privacy & accessibility invariants:
 *  - Offers only allowlisted non-order, secret-free actions (`ONBOARDING_EMBEDDED_ACTION_KEYS`).
 *  - Filters `webhook.enqueue_subscription` targets to saved `subscription:<ULID>` entries only
 *    (excluding `production:P101..P401`).
 *  - Labels the `actor` recipient key `"The customer"`.
 *  - Shows an engine-off warning banner linking to `/admin/automations` when `globallyEnabled === false`.
 *  - Dry-run preview calls `automations.embedded.preview` and sends nothing.
 *  - Designed and tested against WCAG 2.2 AA from 320 px wide with >= 44 px interactive targets.
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Eye, Trash2 } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import {
  ONBOARDING_EMBEDDED_ACTION_KEYS,
  type OnboardingEmbeddedAction,
  type OnboardingEmbeddedActionKey,
  type OnboardingStepActionsSlotProps,
  type PreviewEmbeddedActionsResult,
} from "@shared/onboardingActions";
import { errorMessage } from "@/lib/trpc";
import { Button, Callout, Field, IconButton, Select } from "@/ui";
import { useAutomationsApi } from "./api";
import {
  BASE,
  emptyDraft,
  nextId,
  type Catalogue,
  type Draft,
  type DraftAction,
  type Errors,
  type TriggerEntry,
} from "./model";
import { ActionForm } from "./parts";

const ALLOWED_ACTION_SET = new Set<string>(ONBOARDING_EMBEDDED_ACTION_KEYS);
const MAX_EMBEDDED_ACTIONS = 5;
const DEFAULT_TRIGGER_KEY = "onboarding.step_completed";

const FALLBACK_ONBOARDING_TRIGGER: TriggerEntry = {
  key: DEFAULT_TRIGGER_KEY,
  label: "Welcome wizard step completed",
  group: "Accounts",
  owner: "onboarding",
  description: "A customer completed a step in the welcome wizard.",
  eventName: "onboarding.step_completed",
  outcomes: ["completed"],
  resourceType: "user",
  fields: [
    { key: "wizard_version", label: "Wizard version", type: "number", from: "event" },
    { key: "wizard_version_public_id", label: "Wizard version ID", type: "public_id", from: "event" },
    { key: "step_key", label: "Step key", type: "string", from: "event" },
    { key: "step_type", label: "Step type", type: "string", from: "event" },
    { key: "policy_public_id", label: "Policy ID", type: "public_id", from: "event" },
    { key: "policy_version", label: "Policy version", type: "number", from: "event" },
    { key: "acceptance_public_id", label: "Acceptance ID", type: "public_id", from: "event" },
    { key: "session_ended", label: "Session ended", type: "boolean", from: "event" },
    { key: "portal_link", label: "Portal link", type: "string", from: "context" },
    { key: "recipient_name", label: "Recipient name", type: "string", from: "context", personal: true },
  ],
  recipients: [
    { key: "actor", label: "The customer", kind: "user" },
    { key: "administrators", label: "Administrators", kind: "role" },
    { key: "staff", label: "All staff", kind: "role" },
  ],
};

/**
 * Produces a restricted catalogue view for the embedded Welcome Wizard action editor:
 *  - Filters actions to `ONBOARDING_EMBEDDED_ACTION_KEYS` (non-order, no secrets).
 *  - Ensures `triggerKey` has `"The customer"` as the label for `actor`.
 *  - Removes `production:*` webhook targets from picker options.
 *  - Caps actions at 5 per step.
 */
export function buildEmbeddedOnboardingCatalogue(
  catalogue: Catalogue,
  triggerKey = DEFAULT_TRIGGER_KEY,
): Catalogue {
  const actions = catalogue.actions.filter(
    (action) =>
      ALLOWED_ACTION_SET.has(action.key) &&
      !action.requiresOrderContext &&
      !action.configFields.some((field) => field.type === "secret" || field.secret === true),
  );

  const existingTrigger = catalogue.triggers.find((t) => t.key === triggerKey);
  const normalizedTrigger: TriggerEntry = existingTrigger
    ? {
        ...existingTrigger,
        recipients: existingTrigger.recipients.map((r) =>
          r.key === "actor" ? { ...r, label: "The customer" } : r,
        ),
      }
    : { ...FALLBACK_ONBOARDING_TRIGGER, key: triggerKey };

  const triggers = existingTrigger
    ? catalogue.triggers.map((t) => (t.key === triggerKey ? normalizedTrigger : t))
    : [...catalogue.triggers, normalizedTrigger];

  const pickerOptions = catalogue.pickerOptions
    ? {
        ...catalogue.pickerOptions,
        webhookTargets: catalogue.pickerOptions.webhookTargets.filter(
          (target) => !target.targetKey.startsWith("production:"),
        ),
      }
    : undefined;

  return {
    ...catalogue,
    actions,
    triggers,
    limits: {
      ...catalogue.limits,
      maxActionsPerAutomation: MAX_EMBEDDED_ACTIONS,
    },
    ...(pickerOptions ? { pickerOptions } : {}),
  };
}

/**
 * Maps both index-prefixed (`0.config.targetKey`, `0.actionKey`, `_root`) and `stepKey`-prefixed
 * (`step_1.targetKey`, `step_1.action`) errors onto `ActionForm`'s `${stepKey}.${field}` format.
 */
export function normalizeEmbeddedActionErrors(
  steps: readonly OnboardingEmbeddedAction[],
  rawErrors?: Readonly<Record<string, string>>,
): Errors {
  const mapped: Errors = {};
  if (!rawErrors) return mapped;

  for (const [rawKey, message] of Object.entries(rawErrors)) {
    if (!message) continue;
    if (rawKey === "" || rawKey === "_root" || rawKey === "actions") {
      if (!mapped.actions) mapped.actions = message;
      continue;
    }

    const indexed = /^(\d+)(?:\.(.+))?$/.exec(rawKey);
    if (indexed) {
      const idx = Number(indexed[1]);
      const step = steps[idx];
      if (!step) {
        if (!mapped.actions) mapped.actions = message;
        continue;
      }
      const rest = indexed[2];
      if (!rest || rest === "actionKey" || rest === "action" || rest === "stepKey" || rest === "config") {
        mapped[`${step.stepKey}.action`] = message;
      } else if (rest.startsWith("config.")) {
        mapped[`${step.stepKey}.${rest.slice("config.".length)}`] = message;
      } else {
        mapped[`${step.stepKey}.${rest}`] = message;
      }
      continue;
    }

    const byStepConfig = /^([^.]+)\.config\.(.+)$/.exec(rawKey);
    if (byStepConfig) {
      mapped[`${byStepConfig[1]}.${byStepConfig[2]}`] = message;
      continue;
    }
    const byStepAction = /^([^.]+)\.(?:actionKey|stepKey|config)$/.exec(rawKey);
    if (byStepAction) {
      mapped[`${byStepAction[1]}.action`] = message;
      continue;
    }

    mapped[rawKey] = message;
  }

  return mapped;
}

function defaultEmbeddedConfig(
  actionKey: OnboardingEmbeddedActionKey,
  catalogue: Catalogue,
): Record<string, unknown> {
  if (actionKey === "email.send_template") {
    const firstTpl = catalogue.pickerOptions?.emailTemplates?.[0]?.templateKey;
    return {
      recipientMode: "trigger",
      recipientKey: "actor",
      ...(firstTpl ? { templateKey: firstTpl } : { templateKey: "automations.generic_notice" }),
    };
  }
  if (actionKey === "notification.send_in_app") {
    return {
      recipientKey: "actor",
      title: "",
      body: "",
    };
  }
  if (actionKey === "dashboard.create_alert") {
    return {
      severity: "warning",
      titleTemplate: "",
    };
  }
  if (actionKey === "support.create_ticket") {
    return {
      recipientKey: "actor",
      category: "account",
      priority: "normal",
      subject: "",
      body: "",
    };
  }
  if (actionKey === "webhook.enqueue_subscription") {
    return {
      targetKey: "",
      includeEvaluatedFields: true,
    };
  }
  return {};
}

function toDraft(steps: readonly OnboardingEmbeddedAction[], triggerKey: string): Draft {
  return {
    ...emptyDraft(),
    trigger: { kind: "event", triggerKey },
    actions: steps.map(
      (step): DraftAction => ({
        stepKey: step.stepKey,
        actionKey: step.actionKey,
        label: step.label ?? "",
        config: { ...step.config },
        secrets: {},
        secretStatus: {},
      }),
    ),
  };
}

function fromDraftActions(actions: readonly DraftAction[]): OnboardingEmbeddedAction[] {
  return actions
    .filter((step): step is DraftAction & { actionKey: OnboardingEmbeddedActionKey } =>
      ALLOWED_ACTION_SET.has(step.actionKey),
    )
    .map((step) => ({
      stepKey: step.stepKey,
      actionKey: step.actionKey,
      ...(step.label.trim() ? { label: step.label } : {}),
      config: { ...step.config },
    }));
}

export function OnboardingStepActionsSlot({
  value,
  onChange,
  triggerKey = DEFAULT_TRIGGER_KEY,
  errors,
  disabled = false,
  idPrefix = "onboarding-actions",
}: OnboardingStepActionsSlotProps) {
  const api = useAutomationsApi();
  const catalogueQuery = useQuery(api.catalogue.queryOptions(undefined, { retry: false, staleTime: 60_000 }));
  const previewMutation = useMutation(api.embedded.preview.mutationOptions());
  const [previewResult, setPreviewResult] = useState<PreviewEmbeddedActionsResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  if (catalogueQuery.isPending) {
    return (
      <p className="text-sm text-muted" role="status" aria-live="polite">
        Loading automation actions…
      </p>
    );
  }

  if (catalogueQuery.error || !catalogueQuery.data) {
    return (
      <Callout tone="danger" title="Automation actions could not be loaded">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{errorMessage(catalogueQuery.error)}</span>
          <Button size="sm" variant="secondary" onClick={() => void catalogueQuery.refetch()}>
            Try again
          </Button>
        </div>
      </Callout>
    );
  }

  const embeddedCatalogue = buildEmbeddedOnboardingCatalogue(catalogueQuery.data, triggerKey);
  const draft = toDraft(value, triggerKey);
  const mappedErrors = normalizeEmbeddedActionErrors(value, errors);
  const full = value.length >= MAX_EMBEDDED_ACTIONS;

  const commitDraft = (nextDraft: Draft) => {
    setPreviewResult(null);
    setPreviewError(null);
    onChange(fromDraftActions(nextDraft.actions));
  };

  const handleAddAction = (rawActionKey: string) => {
    if (!rawActionKey || !ALLOWED_ACTION_SET.has(rawActionKey) || full) return;
    const actionKey = rawActionKey as OnboardingEmbeddedActionKey;
    const stepKey = nextId("act_", value.map((s) => s.stepKey));
    const nextAction: OnboardingEmbeddedAction = {
      stepKey,
      actionKey,
      config: defaultEmbeddedConfig(actionKey, embeddedCatalogue),
    };
    setPreviewResult(null);
    setPreviewError(null);
    onChange([...value, nextAction]);
  };

  const handleMoveAction = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (index < 0 || target < 0 || target >= value.length) return;
    const next = [...value];
    [next[index], next[target]] = [next[target]!, next[index]!];
    setPreviewResult(null);
    setPreviewError(null);
    onChange(next);
  };

  const handleRemoveAction = (stepKey: string) => {
    setPreviewResult(null);
    setPreviewError(null);
    onChange(value.filter((item) => item.stepKey !== stepKey));
  };

  const handlePreview = async () => {
    setPreviewError(null);
    try {
      const res = await previewMutation.mutateAsync({
        steps: [...value],
        triggerKey,
      });
      setPreviewResult(res);
    } catch (err) {
      setPreviewResult(null);
      setPreviewError(errorMessage(err));
    }
  };

  const addOptions = embeddedCatalogue.actions.map((action) => ({
    value: action.key,
    label: `${action.category}: ${action.label}`,
  }));

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid={`${idPrefix}-slot`}>
      {!embeddedCatalogue.globallyEnabled ? (
        <Callout tone="warning" title="Automations are turned off" live="polite">
          <div className="flex min-w-0 flex-col gap-2">
            <p>
              The main switch in the Automation Centre is currently off. Customers can still complete
              the welcome wizard, and this step will be recorded as skipped (automations_disabled)
              until automations are turned back on.
            </p>
            <div>
              <Link
                href={BASE}
                className="inline-flex min-h-11 items-center font-medium text-brand underline underline-offset-2"
              >
                Open Automation Centre
              </Link>
            </div>
          </div>
        </Callout>
      ) : null}

      {mappedErrors.actions ? (
        <Callout tone="danger" live="polite">
          {mappedErrors.actions}
        </Callout>
      ) : null}

      {value.length === 0 ? (
        <p className="text-sm text-muted">
          No actions added yet. Add 1 to 5 background actions that run after the customer reaches
          this point in the welcome wizard.
        </p>
      ) : (
        <ol className="flex min-w-0 flex-col gap-4">
          {draft.actions.map((step, i) => {
            const def = embeddedCatalogue.actions.find((a) => a.key === step.actionKey);
            const actionTitleId = `${idPrefix}-action-${i + 1}-title`;
            return (
              <li
                key={step.stepKey}
                aria-labelledby={actionTitleId}
                className="min-w-0 rounded-[var(--radius-card)] border border-line bg-surface p-3 sm:p-4 rp-forced-border"
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <p id={actionTitleId} className="min-w-0 text-sm font-semibold text-ink">
                    {`Action ${i + 1}: ${def?.label ?? step.actionKey}`}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    <IconButton
                      label={`Move action ${i + 1} up`}
                      variant="ghost"
                      disabled={disabled || i === 0}
                      onClick={() => handleMoveAction(i, -1)}
                      icon={<ArrowUp aria-hidden="true" />}
                    />
                    <IconButton
                      label={`Move action ${i + 1} down`}
                      variant="ghost"
                      disabled={disabled || i === value.length - 1}
                      onClick={() => handleMoveAction(i, 1)}
                      icon={<ArrowDown aria-hidden="true" />}
                    />
                    <IconButton
                      label={`Remove action ${i + 1}`}
                      variant="ghost"
                      disabled={disabled}
                      onClick={() => handleRemoveAction(step.stepKey)}
                      icon={<Trash2 aria-hidden="true" />}
                    />
                  </div>
                </div>
                <ActionForm
                  step={step}
                  index={i}
                  draft={draft}
                  onChange={commitDraft}
                  catalogue={embeddedCatalogue}
                  errors={mappedErrors}
                  disabled={disabled}
                />
              </li>
            );
          })}
        </ol>
      )}

      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 flex-1">
          <Field
            id={`${idPrefix}-add-action`}
            label="Add an action"
            hint={
              full
                ? `At most ${MAX_EMBEDDED_ACTIONS} actions per welcome-wizard step.`
                : "Runs in the background without delaying the customer. Saved definitions hold catalogue keys only, never raw URLs or secrets."
            }
          >
            <Select
              placeholder="Choose an action…"
              value=""
              disabled={disabled || full}
              options={addOptions}
              onChange={(event) => {
                if (event.currentTarget.value) {
                  handleAddAction(event.currentTarget.value);
                }
              }}
            />
          </Field>
        </div>

        {value.length > 0 ? (
          <div className="shrink-0">
            <Button
              type="button"
              variant="secondary"
              disabled={disabled || previewMutation.isPending}
              leadingIcon={<Eye className="size-4" aria-hidden />}
              onClick={() => void handlePreview()}
            >
              {previewMutation.isPending ? "Previewing…" : "Preview actions"}
            </Button>
          </div>
        ) : null}
      </div>

      {previewError ? (
        <Callout tone="danger" title="Preview failed" live="polite">
          {previewError}
        </Callout>
      ) : null}

      {previewResult ? (
        <div
          className="flex min-w-0 flex-col gap-2 rounded-[var(--radius-card)] border border-line bg-surface-soft p-3 text-sm rp-forced-border"
          role="status"
          aria-live="polite"
        >
          <p className="font-medium text-ink">
            {previewResult.valid
              ? "Dry-run preview (nothing is sent)"
              : "Actions need attention before previewing"}
          </p>
          {!previewResult.valid ? (
            <ul className="list-disc pl-5 text-danger">
              {previewResult.issues.map((issue, idx) => (
                <li key={`${issue.actionIndex}-${issue.stepKey}-${issue.field ?? ""}-${idx}`}>
                  {issue.message}
                </li>
              ))}
            </ul>
          ) : (
            <ol className="list-decimal pl-5 text-ink">
              {previewResult.plannedSteps.map((planned) => (
                <li key={planned.stepKey}>
                  {`${
                    planned.wouldRun
                      ? "Would run"
                      : previewResult.engineEnabled
                        ? "Would not run"
                        : "Skipped while automations are off"
                  }: ${planned.previewSummary}`}
                </li>
              ))}
            </ol>
          )}
        </div>
      ) : null}
    </div>
  );
}
