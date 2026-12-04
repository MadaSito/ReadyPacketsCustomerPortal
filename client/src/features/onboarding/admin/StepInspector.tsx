/**
 * Increment 12 D6 — Add-step palette and step inspector for `/admin/onboarding`
 * (used in both the Canvas inspector column and the Steps inline list).
 */
import { ArrowDown, ArrowUp, ExternalLink, Plus, Trash2 } from "lucide-react";
import {
  ONBOARDING_MAX_AUTOMATION_LABEL_LENGTH,
  ONBOARDING_MAX_BUTTON_LABEL_LENGTH,
  ONBOARDING_MAX_HIGHLIGHTS,
  ONBOARDING_MAX_HIGHLIGHT_LENGTH,
  ONBOARDING_MAX_INFO_BODY_LENGTH,
  ONBOARDING_MAX_MFA_INTRO_LENGTH,
  ONBOARDING_MAX_STEP_TITLE_LENGTH,
  type OnboardingDeclineAction,
  type OnboardingDraftDefinition,
  type OnboardingDraftStep,
  type OnboardingIssue,
  type OnboardingPolicyOption,
  type OnboardingSignatureMode,
  type OnboardingStepType,
} from "@shared/onboardingWizard";
import { OnboardingStepActionsSlot, hasOnboardingStepActionsSlot } from "@/app/slots";
import {
  Badge,
  Button,
  Callout,
  Card,
  Field,
  Input,
  RadioGroup,
  Select,
  Textarea,
  buttonClasses,
} from "@/ui";
import { WelcomeSlideContent } from "../shared/WelcomeSlideContent";
import {
  DECLINE_ACTION_OPTIONS,
  PRE_MFA_PLAIN_LINKS_HINT,
  SIGNATURE_MODE_OPTIONS,
  STEP_TYPE_META,
  appendHighlight,
  automationSlotErrorsForStep,
  fieldErrorForPath,
  isStepBeforeMfa,
  issuesForStepIndex,
  moveOrderRuleHint,
  removeHighlightAt,
  stepDisplayTitle,
  stepPaletteAvailability,
  updateHighlightList,
} from "./model";

export interface AddStepPaletteProps {
  definition: OnboardingDraftDefinition;
  insertIndex?: number | undefined;
  onAddStepType: (type: OnboardingStepType) => void;
  title?: string;
  description?: string;
}

export function AddStepPalette({
  definition,
  insertIndex,
  onAddStepType,
  title = "Add step",
  description = "Choose a step to add to the welcome wizard.",
}: AddStepPaletteProps) {
  const options = stepPaletteAvailability(definition, { insertIndex });

  return (
    <Card title={title} description={description}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
        {options.map((option) => (
          <div
            key={option.type}
            className="flex flex-col justify-between gap-3 rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 rp-forced-border"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <p className="text-sm font-semibold text-ink">{option.meta.label}</p>
                <Badge tone={option.meta.tone}>{option.meta.shortTag}</Badge>
              </div>
              <p className="text-sm break-words text-muted">{option.meta.description}</p>
              {option.disabledReason ? (
                <p className="text-xs font-medium break-words text-warning">
                  {option.disabledReason}
                </p>
              ) : null}
            </div>
            <div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leadingIcon={<Plus aria-hidden="true" />}
                disabled={option.disabled}
                aria-label={`Add ${option.meta.label}`}
                onClick={() => onAddStepType(option.type)}
                data-testid={`add-step-${option.type}`}
              >
                Add
              </Button>
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

export interface StepInspectorProps {
  definition: OnboardingDraftDefinition;
  step: OnboardingDraftStep;
  stepIndex: number;
  issues: readonly OnboardingIssue[];
  policyChoices: readonly OnboardingPolicyOption[];
  policyById: ReadonlyMap<string, OnboardingPolicyOption>;
  automationsGloballyEnabled: boolean;
  onChangeStep: (updater: (current: OnboardingDraftStep) => OnboardingDraftStep) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
  onOpenPolicyPicker: () => void;
  onOpenCreateCustomAcceptance: () => void;
}

export function StepInspector({
  definition,
  step,
  stepIndex,
  issues,
  policyChoices,
  policyById,
  automationsGloballyEnabled,
  onChangeStep,
  onMoveUp,
  onMoveDown,
  onRemove,
  onOpenPolicyPicker,
  onOpenCreateCustomAcceptance,
}: StepInspectorProps) {
  const meta = STEP_TYPE_META[step.type];
  const stepIssues = issuesForStepIndex(issues, stepIndex);
  const canMoveUp = stepIndex > 0;
  const canMoveDown = stepIndex < definition.steps.length - 1;
  const moveUpRuleHint = canMoveUp ? moveOrderRuleHint(definition, step.key, -1) : null;
  const moveDownRuleHint = canMoveDown ? moveOrderRuleHint(definition, step.key, 1) : null;
  const beforeMfa = isStepBeforeMfa(definition, step.key);

  const typeIssue = fieldErrorForPath(issues, `steps.${stepIndex}.type`);
  const keyIssue = fieldErrorForPath(issues, `steps.${stepIndex}.key`);
  const displayName = stepDisplayTitle(step, stepIndex, policyById);

  const standardOptions = policyChoices
    .filter((c) => c.kind === "standard" && c.active && c.publishedVersion !== null)
    .map((c) => ({
      value: c.policyPublicId,
      label: `${c.title} (version ${c.publishedVersion?.versionLabel ?? "1.0"})`,
    }));

  const customOptions = policyChoices
    .filter((c) => c.kind === "custom_acceptance" && c.active && c.publishedVersion !== null)
    .map((c) => ({
      value: c.policyPublicId,
      label: `${c.title} (version ${c.publishedVersion?.versionLabel ?? "1.0"})`,
    }));

  const selectedPolicy =
    step.type === "policy" || step.type === "custom_acceptance"
      ? policyById.get(step.policyPublicId.trim())
      : undefined;

  return (
    <Card
      title={`Step ${stepIndex + 1}: ${displayName}`}
      description={meta.description}
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={meta.tone}>{meta.label}</Badge>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            leadingIcon={<ArrowUp aria-hidden="true" />}
            disabled={!canMoveUp}
            aria-label={`Move step ${stepIndex + 1} up`}
            onClick={onMoveUp}
          >
            Move up
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            leadingIcon={<ArrowDown aria-hidden="true" />}
            disabled={!canMoveDown}
            aria-label={`Move step ${stepIndex + 1} down`}
            onClick={onMoveDown}
          >
            Move down
          </Button>
          <Button
            type="button"
            size="sm"
            variant="danger"
            leadingIcon={<Trash2 aria-hidden="true" />}
            aria-label={`Remove step ${stepIndex + 1}`}
            onClick={onRemove}
          >
            Remove
          </Button>
        </div>
      }
    >
      <div className="min-w-0 space-y-4">
        {typeIssue ? (
          <Callout tone="danger" live="polite">
            {typeIssue}
          </Callout>
        ) : null}

        {!typeIssue && (moveUpRuleHint || moveDownRuleHint) ? (
          <Callout tone="info">
            {moveUpRuleHint ?? moveDownRuleHint}
          </Callout>
        ) : null}

        {stepIssues
          .filter((issue) => issue.severity === "warning")
          .map((warn) => (
            <Callout key={`${warn.code}-${warn.path}`} tone="warning">
              {warn.message}
            </Callout>
          ))}

        {step.type === "info" ? (
          <div className="space-y-4">
            {beforeMfa ? (
              <Callout tone="info">{PRE_MFA_PLAIN_LINKS_HINT}</Callout>
            ) : null}

            <Field
              label="Slide title"
              required
              error={fieldErrorForPath(issues, `steps.${stepIndex}.title`)}
            >
              <Input
                value={step.title}
                maxLength={ONBOARDING_MAX_STEP_TITLE_LENGTH}
                onChange={(event) =>
                  onChangeStep((cur) =>
                    cur.type === "info" ? { ...cur, title: event.target.value } : cur,
                  )
                }
              />
            </Field>

            <Field
              label="Slide text"
              hint="Supports paragraphs, lists, bold text, and https:// links (up to 8,000 characters). Images and HTML are not allowed."
              error={fieldErrorForPath(issues, `steps.${stepIndex}.body`)}
            >
              <Textarea
                rows={5}
                maxLength={ONBOARDING_MAX_INFO_BODY_LENGTH}
                value={step.body}
                onChange={(event) =>
                  onChangeStep((cur) =>
                    cur.type === "info" ? { ...cur, body: event.target.value } : cur,
                  )
                }
              />
            </Field>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium text-ink">
                  Highlights ({step.highlights.length}/{ONBOARDING_MAX_HIGHLIGHTS})
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  leadingIcon={<Plus aria-hidden="true" />}
                  disabled={step.highlights.length >= ONBOARDING_MAX_HIGHLIGHTS}
                  onClick={() =>
                    onChangeStep((cur) =>
                      cur.type === "info"
                        ? { ...cur, highlights: appendHighlight(cur.highlights) }
                        : cur,
                    )
                  }
                >
                  Add highlight
                </Button>
              </div>
              {step.highlights.map((item, hIdx) => (
                <div key={`highlight-${step.key}-${hIdx}`} className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <Field
                      label={`Highlight ${hIdx + 1}`}
                      hideLabel
                      error={fieldErrorForPath(
                        issues,
                        `steps.${stepIndex}.highlights.${hIdx}`,
                      )}
                    >
                      <Input
                        value={item}
                        maxLength={ONBOARDING_MAX_HIGHLIGHT_LENGTH}
                        aria-label={`Highlight ${hIdx + 1}`}
                        onChange={(event) =>
                          onChangeStep((cur) =>
                            cur.type === "info"
                              ? {
                                  ...cur,
                                  highlights: updateHighlightList(
                                    cur.highlights,
                                    hIdx,
                                    event.target.value,
                                  ),
                                }
                              : cur,
                          )
                        }
                      />
                    </Field>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove highlight ${hIdx + 1}`}
                    onClick={() =>
                      onChangeStep((cur) =>
                        cur.type === "info"
                          ? { ...cur, highlights: removeHighlightAt(cur.highlights, hIdx) }
                          : cur,
                      )
                    }
                  >
                    Remove
                  </Button>
                </div>
              ))}
            </div>

            <Field
              label="Continue button label"
              hint="Defaults to “Continue” when left blank."
              error={fieldErrorForPath(issues, `steps.${stepIndex}.buttonLabel`)}
            >
              <Input
                value={step.buttonLabel}
                maxLength={ONBOARDING_MAX_BUTTON_LABEL_LENGTH}
                placeholder="Continue"
                onChange={(event) =>
                  onChangeStep((cur) =>
                    cur.type === "info" ? { ...cur, buttonLabel: event.target.value } : cur,
                  )
                }
              />
            </Field>

            <div className="space-y-2 rounded-[var(--radius-control)] border border-line bg-surface-sunken p-4">
              <p className="text-xs font-semibold tracking-wide text-muted uppercase">
                Slide preview
              </p>
              <WelcomeSlideContent
                title={step.title.trim() || "Untitled slide"}
                body={step.body}
                highlights={step.highlights.filter((h) => h.trim().length > 0)}
                linksAsText={beforeMfa}
                headingLevel={3}
              />
            </div>
          </div>
        ) : null}

        {step.type === "mfa" ? (
          <div className="space-y-4">
            <Field
              label="Short introduction"
              hint="Shown above the authenticator QR code, verification code check, and recovery codes. Customers who already enrolled MFA or sign in with Microsoft Entra pass straight past this step."
              error={fieldErrorForPath(issues, `steps.${stepIndex}.intro`)}
            >
              <Textarea
                rows={3}
                maxLength={ONBOARDING_MAX_MFA_INTRO_LENGTH}
                value={step.intro}
                onChange={(event) =>
                  onChangeStep((cur) =>
                    cur.type === "mfa" ? { ...cur, intro: event.target.value } : cur,
                  )
                }
              />
            </Field>
          </div>
        ) : null}

        {step.type === "policy" || step.type === "custom_acceptance" ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-2">
              <div className="min-w-0 flex-1">
                <Field
                  label={
                    step.type === "custom_acceptance"
                      ? "Custom acceptance policy"
                      : "Policy from the Policy Centre"
                  }
                  hint="The wizard always displays the current published version from the Policy Centre."
                  required
                  error={fieldErrorForPath(issues, `steps.${stepIndex}.policyPublicId`)}
                >
                  <Select
                    value={step.policyPublicId}
                    placeholder={
                      step.type === "custom_acceptance"
                        ? "Choose a custom acceptance policy…"
                        : "Choose a published policy…"
                    }
                    options={
                      step.type === "custom_acceptance" ? customOptions : standardOptions
                    }
                    onChange={(event) => {
                      const nextId = event.target.value;
                      const chosen = policyById.get(nextId);
                      onChangeStep((cur) =>
                        cur.type === "policy" || cur.type === "custom_acceptance"
                          ? {
                              ...cur,
                              policyPublicId: nextId,
                              signatureMode: chosen?.requiresTypedSignature
                                ? "typed_name"
                                : cur.signatureMode,
                            }
                          : cur,
                      );
                    }}
                  />
                </Field>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {step.type === "policy" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={onOpenPolicyPicker}
                  >
                    Tick multiple policies…
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    leadingIcon={<Plus aria-hidden="true" />}
                    onClick={onOpenCreateCustomAcceptance}
                    data-testid="open-create-custom-acceptance"
                  >
                    Create custom acceptance
                  </Button>
                )}
                <a
                  href={
                    selectedPolicy
                      ? `/admin/policies/${selectedPolicy.policyPublicId}`
                      : "/admin/policies"
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonClasses("ghost", "sm")}
                >
                  <span>Open the Policy Centre</span>
                  <ExternalLink aria-hidden="true" className="size-4 shrink-0" />
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              </div>
            </div>

            {selectedPolicy?.requiresTypedSignature ? (
              <Callout tone="info">
                “{selectedPolicy.title}” requires a typed full-name signature in the Policy
                Centre, so customers will always be asked to type their full name on this step.
              </Callout>
            ) : null}

            <RadioGroup
              legend="How the customer signs"
              options={SIGNATURE_MODE_OPTIONS.map((opt) => ({
                value: opt.value,
                label: opt.label,
                description: opt.description,
                disabled:
                  opt.value === "checkbox" && selectedPolicy?.requiresTypedSignature === true,
              }))}
              value={
                selectedPolicy?.requiresTypedSignature ? "typed_name" : step.signatureMode
              }
              onValueChange={(value) =>
                onChangeStep((cur) =>
                  cur.type === "policy" || cur.type === "custom_acceptance"
                    ? {
                        ...cur,
                        signatureMode:
                          value === "typed_name"
                            ? ("typed_name" satisfies OnboardingSignatureMode)
                            : ("checkbox" satisfies OnboardingSignatureMode),
                      }
                    : cur,
                )
              }
            />

            <RadioGroup
              legend="If the customer declines"
              options={DECLINE_ACTION_OPTIONS}
              value={step.onDecline}
              onValueChange={(value) =>
                onChangeStep((cur) =>
                  cur.type === "policy" || cur.type === "custom_acceptance"
                    ? {
                        ...cur,
                        onDecline:
                          value === "stay"
                            ? ("stay" satisfies OnboardingDeclineAction)
                            : ("end_session" satisfies OnboardingDeclineAction),
                      }
                    : cur,
                )
              }
            />
          </div>
        ) : null}

        {step.type === "automation" ? (
          <div className="space-y-4">
            {!automationsGloballyEnabled ? (
              <Callout tone="warning">
                The Automations engine is currently off. Customers can still complete the wizard,
                and these actions will be recorded as skipped until automations are turned on.
              </Callout>
            ) : null}

            <Field
              label="Step label (internal)"
              hint="Shown only in the builder and run history."
              error={fieldErrorForPath(issues, `steps.${stepIndex}.label`)}
            >
              <Input
                value={step.label ?? ""}
                maxLength={ONBOARDING_MAX_AUTOMATION_LABEL_LENGTH}
                placeholder="For example: Send welcome email and open onboarding ticket"
                onChange={(event) =>
                  onChangeStep((cur) =>
                    cur.type === "automation"
                      ? { ...cur, label: event.target.value }
                      : cur,
                  )
                }
              />
            </Field>

            {hasOnboardingStepActionsSlot() ? (
              <OnboardingStepActionsSlot
                value={step.actions}
                triggerKey="onboarding.step_completed"
                idPrefix={`onb-step-${step.key}`}
                errors={automationSlotErrorsForStep(issues, stepIndex)}
                onChange={(nextActions) =>
                  onChangeStep((cur) =>
                    cur.type === "automation" ? { ...cur, actions: nextActions } : cur,
                  )
                }
              />
            ) : (
              <>
                {fieldErrorForPath(issues, `steps.${stepIndex}.actions`) ? (
                  <Callout tone="danger" live="polite">
                    {fieldErrorForPath(issues, `steps.${stepIndex}.actions`)}
                  </Callout>
                ) : null}
                <Callout tone="info">
                  Automation action editor is loading from the Automation Centre module.
                  {step.actions.length > 0
                    ? ` (${step.actions.length} configured action${step.actions.length === 1 ? "" : "s"})`
                    : ""}
                </Callout>
              </>
            )}
          </div>
        ) : null}

        <Field
          label="Step key"
          hint="Stable identifier used in audit events and progress records (lowercase letters, digits, underscores, or hyphens)."
          error={keyIssue}
        >
          <Input
            value={step.key}
            maxLength={48}
            onChange={(event) =>
              onChangeStep((cur) => ({ ...cur, key: event.target.value }))
            }
          />
        </Field>
      </div>
    </Card>
  );
}
