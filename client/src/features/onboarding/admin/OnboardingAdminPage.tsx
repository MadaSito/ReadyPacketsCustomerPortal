/**
 * Increment 12 D6 — `/admin/onboarding` Welcome Wizard builder page.
 *
 * Owner: recovery ops maintainer (`client/src/features/onboarding/admin/OnboardingAdminPage.tsx`).
 *
 * Designed and tested against WCAG 2.2 AA (44 px minimum touch targets, single visible h1,
 * keyboard controls for every canvas drag operation, and responsive layout from 320 px).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, RotateCcw, Save, Upload } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import {
  ONBOARDING_MAX_STEPS,
  ONBOARDING_MAX_WELCOME_TITLE_LENGTH,
  type OnboardingAdminGetResult,
  type OnboardingAudience,
  type OnboardingCanvasLayout,
  type OnboardingDraftDefinition,
  type OnboardingIssue,
  type OnboardingPolicyOption,
  type OnboardingStepType,
} from "@shared/onboardingWizard";
import { Link } from "wouter";
import { errorMessage, safeError } from "@/lib/trpc";
import {
  Badge,
  Breadcrumbs,
  Button,
  Callout,
  Card,
  ConfirmDialog,
  ConfirmSwitch,
  EmptyState,
  ErrorState,
  Field,
  FlowCanvas,
  Input,
  PageHeader,
  RadioGroup,
  Skeleton,
  StepUpCancelledError,
  Tabs,
  useStepUp,
  useToast,
  type FlowSelection,
} from "@/ui";
import { CreateCustomAcceptanceDialog } from "./CreateCustomAcceptanceDialog";
import { OnboardingPreviewDialog } from "./OnboardingPreviewDialog";
import { PolicyPickerDialog } from "./PolicyPickerDialog";
import { PublishOnboardingDialog } from "./PublishOnboardingDialog";
import { AddStepPalette, StepInspector } from "./StepInspector";
import { VersionsTab } from "./VersionsTab";
import { useOnboardingAdminApi } from "./api";
import {
  ADD_STEP_NODE_ID,
  AUDIENCE_OPTIONS,
  END_NODE_ID,
  START_NODE_ID,
  applyArrangedCanvasPositions,
  createDraftStep,
  errorIssuesOf,
  extractServerOnboardingIssues,
  fieldErrorForPath,
  insertPolicySteps,
  insertStepAt,
  isDraftDirty,
  mergeOnboardingIssues,
  moveCanvasNode,
  moveStepByOffset,
  onboardingPublishBlockers,
  removeStep,
  resolveSafeInsertionIndex,
  toOnboardingFlowGraph,
  updateStep,
} from "./model";

export default function OnboardingAdminPage() {
  const { onboarding } = useOnboardingAdminApi();
  const getQuery = useQuery(onboarding.get.queryOptions());

  if (getQuery.isLoading && !getQuery.data) {
    return (
      <div className="space-y-6">
        <PageHeader
          breadcrumbs={<Breadcrumbs items={[{ label: "Operations" }, { label: "Welcome wizard" }]} />}
          title="Welcome wizard"
          description="Loading welcome wizard configuration…"
        />
        <div role="status" aria-label="Loading welcome wizard builder" className="space-y-4">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-96 w-full" />
        </div>
      </div>
    );
  }

  if (getQuery.isError && !getQuery.data) {
    return (
      <div className="space-y-6">
        <PageHeader
          breadcrumbs={<Breadcrumbs items={[{ label: "Operations" }, { label: "Welcome wizard" }]} />}
          title="Welcome wizard"
        />
        <ErrorState error={getQuery.error} onRetry={() => void getQuery.refetch()} />
      </div>
    );
  }

  if (!getQuery.data) return null;
  return <OnboardingBuilder initial={getQuery.data} />;
}

function OnboardingBuilder({ initial }: { initial: OnboardingAdminGetResult }) {
  const { onboarding } = useOnboardingAdminApi();
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const toast = useToast();

  const policyOptionsQuery = useQuery(onboarding.policyOptions.queryOptions());
  const saveDraftMutation = useMutation(onboarding.saveDraft.mutationOptions());
  const resetDraftMutation = useMutation(onboarding.resetDraft.mutationOptions());
  const setEnabledMutation = useMutation(onboarding.setEnabled.mutationOptions());

  const firstInitialStepKey = initial.draft.definition.steps[0]?.key ?? null;

  const [definition, setDefinition] = useState<OnboardingDraftDefinition>(
    () => initial.draft.definition,
  );
  const [layout, setLayout] = useState<OnboardingCanvasLayout | null>(() => initial.draft.layout);
  const [savedDefinition, setSavedDefinition] = useState<OnboardingDraftDefinition>(
    () => initial.draft.definition,
  );
  const [savedLayout, setSavedLayout] = useState<OnboardingCanvasLayout | null>(
    () => initial.draft.layout,
  );
  const [draftRowVersion, setDraftRowVersion] = useState(() => initial.draft.rowVersion);
  const [headRowVersion, setHeadRowVersion] = useState(() => initial.head.rowVersion);
  const [wizardEnabled, setWizardEnabled] = useState(() => initial.head.enabled);
  const [publishedVersionNumber, setPublishedVersionNumber] = useState<number | null>(
    () => initial.head.currentVersion?.versionNumber ?? null,
  );
  const [automationsGloballyEnabled, setAutomationsGloballyEnabled] = useState(
    () => initial.automationsGloballyEnabled,
  );
  const [serverIssues, setServerIssues] = useState<OnboardingIssue[]>(
    () => initial.draft.issues,
  );
  const [localPolicies, setLocalPolicies] = useState<OnboardingPolicyOption[]>([]);

  const [activeTab, setActiveTab] = useState<string>("canvas");
  const [canvasSelection, setCanvasSelection] = useState<FlowSelection>(() =>
    firstInitialStepKey ? { type: "node", id: firstInitialStepKey } : null,
  );
  const [selectedStepKey, setSelectedStepKey] = useState<string | null>(() => firstInitialStepKey);
  const [bannerProblem, setBannerProblem] = useState<string | null>(null);

  const [policyPickerOpen, setPolicyPickerOpen] = useState(false);
  const [policyPickerTargetKey, setPolicyPickerTargetKey] = useState<string | null>(null);
  const [createCustomOpen, setCreateCustomOpen] = useState(false);
  const [createCustomTargetKey, setCreateCustomTargetKey] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);

  const publishButtonRef = useRef<HTMLButtonElement>(null);
  const publishReasonId = useId();

  const policyChoices = useMemo(() => {
    const map = new Map<string, OnboardingPolicyOption>();
    for (const choice of policyOptionsQuery.data?.choices ?? []) {
      map.set(choice.policyPublicId, choice);
    }
    for (const choice of localPolicies) {
      if (!map.has(choice.policyPublicId)) {
        map.set(choice.policyPublicId, choice);
      }
    }
    return Array.from(map.values());
  }, [policyOptionsQuery.data?.choices, localPolicies]);

  const policyById = useMemo(() => {
    const map = new Map<string, OnboardingPolicyOption>();
    for (const choice of policyChoices) {
      map.set(choice.policyPublicId, choice);
    }
    return map;
  }, [policyChoices]);

  const alreadyIncludedPolicyIds = useMemo(() => {
    const ids = new Set<string>();
    for (const step of definition.steps) {
      if ((step.type === "policy" || step.type === "custom_acceptance") && step.policyPublicId) {
        ids.add(step.policyPublicId);
      }
    }
    return ids;
  }, [definition.steps]);

  const mergedIssues = useMemo(
    () =>
      mergeOnboardingIssues(definition, serverIssues, {
        ...(policyOptionsQuery.data ? { policyById } : {}),
        automationsGloballyEnabled,
      }),
    [
      definition,
      serverIssues,
      policyOptionsQuery.data,
      policyById,
      automationsGloballyEnabled,
    ],
  );

  const errorIssues = useMemo(() => errorIssuesOf(mergedIssues), [mergedIssues]);
  const dirty = useMemo(
    () => isDraftDirty(definition, layout, savedDefinition, savedLayout),
    [definition, layout, savedDefinition, savedLayout],
  );

  const graph = useMemo(
    () => toOnboardingFlowGraph(definition, layout, { policyById, issues: mergedIssues }),
    [definition, layout, policyById, mergedIssues],
  );

  const selectedStepIndex = selectedStepKey
    ? definition.steps.findIndex((s) => s.key === selectedStepKey)
    : -1;
  const selectedStep =
    selectedStepIndex >= 0 ? definition.steps[selectedStepIndex] : undefined;

  const selectStep = (stepKey: string | null) => {
    setSelectedStepKey(stepKey);
    setCanvasSelection(stepKey ? { type: "node", id: stepKey } : null);
  };

  const handleAddStepFromPalette = (type: OnboardingStepType) => {
    setBannerProblem(null);
    if (type === "policy") {
      setPolicyPickerTargetKey(null);
      setPolicyPickerOpen(true);
      return;
    }

    const insertAt = resolveSafeInsertionIndex(definition.steps, type, selectedStepKey);
    if (type === "custom_acceptance") {
      const existingCustom = policyChoices.filter(
        (c) => c.kind === "custom_acceptance" && c.active && c.publishedVersion !== null,
      );
      const firstCustom = existingCustom[0];
      const newStep = createDraftStep(
        "custom_acceptance",
        definition.steps,
        firstCustom
          ? {
              policyPublicId: firstCustom.policyPublicId,
              slug: firstCustom.slug,
              requiresTypedSignature: firstCustom.requiresTypedSignature,
            }
          : undefined,
      );
      setDefinition((prev) => insertStepAt(prev, newStep, insertAt));
      selectStep(newStep.key);
      if (!firstCustom) {
        setCreateCustomTargetKey(newStep.key);
        setCreateCustomOpen(true);
      }
      return;
    }

    const newStep = createDraftStep(type, definition.steps);
    setDefinition((prev) => insertStepAt(prev, newStep, insertAt));
    selectStep(newStep.key);
  };

  const handlePolicyPickerConfirm = (selected: OnboardingPolicyOption[]) => {
    if (selected.length === 0) return;

    if (policyPickerTargetKey) {
      const targetIdx = definition.steps.findIndex((s) => s.key === policyPickerTargetKey);
      const targetStep = targetIdx >= 0 ? definition.steps[targetIdx] : undefined;
      if (targetStep && targetStep.type === "policy" && !targetStep.policyPublicId.trim()) {
        const [first, ...rest] = selected;
        if (!first) return;
        let updated = updateStep(definition, targetStep.key, (cur) =>
          cur.type === "policy"
            ? {
                ...cur,
                policyPublicId: first.policyPublicId,
                signatureMode: first.requiresTypedSignature ? "typed_name" : cur.signatureMode,
              }
            : cur,
        );
        if (rest.length > 0) {
          const added = insertPolicySteps(updated, rest, targetStep.key);
          updated = added.definition;
        }
        setDefinition(updated);
        setPolicyPickerTargetKey(null);
        return;
      }
    }

    const added = insertPolicySteps(definition, selected, policyPickerTargetKey ?? selectedStepKey);
    setDefinition(added.definition);
    if (added.addedKeys[0]) {
      selectStep(added.addedKeys[0]);
    }
    if (added.skippedForCap > 0) {
      toast.show({
        title: "Step limit reached",
        description: `Added ${added.addedKeys.length} steps (maximum ${ONBOARDING_MAX_STEPS}).`,
        tone: "warning",
      });
    }
    setPolicyPickerTargetKey(null);
  };

  const handleCustomAcceptanceCreated = (created: OnboardingPolicyOption) => {
    setLocalPolicies((prev) => [...prev, created]);
    if (createCustomTargetKey) {
      const exists = definition.steps.some((s) => s.key === createCustomTargetKey);
      if (exists) {
        setDefinition((prev) =>
          updateStep(prev, createCustomTargetKey, (cur) =>
            cur.type === "custom_acceptance"
              ? {
                  ...cur,
                  policyPublicId: created.policyPublicId,
                  signatureMode: created.requiresTypedSignature ? "typed_name" : cur.signatureMode,
                }
              : cur,
          ),
        );
        selectStep(createCustomTargetKey);
        setCreateCustomTargetKey(null);
        return;
      }
    }
    const insertAt = resolveSafeInsertionIndex(
      definition.steps,
      "custom_acceptance",
      selectedStepKey,
    );
    const step = createDraftStep("custom_acceptance", definition.steps, {
      policyPublicId: created.policyPublicId,
      slug: created.slug,
      requiresTypedSignature: created.requiresTypedSignature,
    });
    setDefinition((prev) => insertStepAt(prev, step, insertAt));
    selectStep(step.key);
    setCreateCustomTargetKey(null);
  };

  const handleRemoveStep = (stepKey: string) => {
    const currentIdx = definition.steps.findIndex((s) => s.key === stepKey);
    const next = removeStep(definition, layout, stepKey);
    setDefinition(next.definition);
    setLayout(next.layout);
    if (selectedStepKey === stepKey) {
      const neighbor =
        next.definition.steps[Math.min(currentIdx, next.definition.steps.length - 1)];
      selectStep(neighbor?.key ?? null);
    }
  };

  const saveNow = async (announceToast: boolean): Promise<{
    rowVersion: number;
    issues: OnboardingIssue[];
    publishable: boolean;
  } | null> => {
    setBannerProblem(null);
    try {
      const res = await saveDraftMutation.mutateAsync({
        expectedVersion: draftRowVersion,
        definition,
        layout,
      });
      setDraftRowVersion(res.rowVersion);
      setSavedDefinition(definition);
      setSavedLayout(layout);
      setServerIssues(res.issues);
      setAutomationsGloballyEnabled(res.automationsGloballyEnabled);
      if (announceToast) {
        const errCount = errorIssuesOf(res.issues).length;
        toast.show({
          title: "Draft saved",
          description:
            errCount > 0
              ? `${errCount} item${errCount === 1 ? " needs" : "s need"} attention before publishing.`
              : "Ready to preview or publish.",
          tone: errCount > 0 ? "warning" : "success",
        });
      }
      return {
        rowVersion: res.rowVersion,
        issues: res.issues,
        publishable: res.publishable,
      };
    } catch (err) {
      const safe = safeError(err);
      const parsed = extractServerOnboardingIssues(safe?.details);
      if (parsed) setServerIssues(parsed);
      const msg = errorMessage(err, "Could not save the draft. Please try again.");
      setBannerProblem(msg);
      return null;
    }
  };

  const handleOpenPublish = async () => {
    setBannerProblem(null);
    if (dirty) {
      const saved = await saveNow(false);
      if (!saved) return;
      if (!saved.publishable || errorIssuesOf(saved.issues).length > 0) {
        setBannerProblem("Fix the problems listed below before publishing.");
        return;
      }
    } else if (errorIssues.length > 0) {
      setBannerProblem("Fix the problems listed below before publishing.");
      return;
    }
    setPublishOpen(true);
  };

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    setBannerProblem(null);
    try {
      const res = await stepUp.run(
        () =>
          setEnabledMutation.mutateAsync({
            enabled: nextEnabled,
            expectedHeadVersion: headRowVersion,
          }),
        {
          reason: nextEnabled
            ? "Turning on the welcome wizard asks customers to complete it at sign-in and requires a fresh confirmation."
            : "Turning off the welcome wizard stops asking customers immediately and requires a fresh confirmation.",
        },
      );
      setWizardEnabled(res.enabled);
      setHeadRowVersion(res.rowVersion);
      if (res.enabled) {
        setAutomationsGloballyEnabled(res.automationsGloballyEnabled);
      }
      await queryClient.invalidateQueries(onboarding.get.pathFilter());
      toast.show({
        title: res.enabled ? "Welcome wizard enabled" : "Welcome wizard turned off",
        tone: "success",
      });
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setBannerProblem(
        errorMessage(err, "Could not change the welcome wizard status. Please try again."),
      );
    }
  };

  const handleConfirmResetDraft = async () => {
    setBannerProblem(null);
    try {
      const next = await resetDraftMutation.mutateAsync({
        expectedVersion: draftRowVersion,
      });
      setDefinition(next.definition);
      setLayout(next.layout);
      setSavedDefinition(next.definition);
      setSavedLayout(next.layout);
      setDraftRowVersion(next.rowVersion);
      setServerIssues(next.issues);
      setAutomationsGloballyEnabled(next.automationsGloballyEnabled);
      selectStep(next.definition.steps[0]?.key ?? null);
      setResetConfirmOpen(false);
      toast.show({
        title: "Draft reset",
        description:
          next.baseVersionNumber !== null
            ? `Restored from published version ${next.baseVersionNumber}.`
            : "Cleared back to a blank canvas.",
        tone: "success",
      });
    } catch (err) {
      setBannerProblem(errorMessage(err, "Could not reset the draft."));
      throw err;
    }
  };

  const onboardingDisabledByHost = initial.onboardingDisabledByHost === true;
  const hasAutomationSteps = definition.steps.some((s) => s.type === "automation");
  const busySaving = saveDraftMutation.isPending || resetDraftMutation.isPending;
  const blockers = onboardingPublishBlockers({
    definition,
    issues: mergedIssues,
    busy: busySaving,
  });

  const jumpToIssue = (issue: OnboardingIssue) => {
    const match = /^steps\.(\d+)(?:\.|$)/.exec(issue.path);
    if (match) {
      const idx = Number(match[1]);
      const step = definition.steps[idx];
      if (step) {
        if (activeTab === "versions") setActiveTab("canvas");
        selectStep(step.key);
      }
    }
  };

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        breadcrumbs={<Breadcrumbs items={[{ label: "Operations" }, { label: "Welcome wizard" }]} />}
        title="Welcome wizard"
        description="Build the guided setup flow customers see at sign-in. Customers see only published versions while Enabled is on."
        meta={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={wizardEnabled ? "success" : "neutral"}>
              {wizardEnabled ? "Enabled" : "Disabled"}
            </Badge>
            <Badge tone={publishedVersionNumber !== null ? "info" : "neutral"}>
              {publishedVersionNumber !== null
                ? `Published v${publishedVersionNumber}`
                : "Not published yet"}
            </Badge>
            <Badge tone={dirty ? "warning" : "neutral"}>
              {dirty ? "Unsaved changes" : "Draft saved"}
            </Badge>
          </div>
        }
        actions={
          <div className="flex max-w-full flex-col items-stretch gap-2 sm:items-end">
            <div className="flex flex-wrap items-center gap-3 sm:justify-end">
              <div className="rounded-[var(--radius-control)] border border-line bg-surface px-3 py-1">
                <ConfirmSwitch
                  label="Enabled"
                  description={
                    publishedVersionNumber === null && !wizardEnabled
                      ? "Publish a version first"
                      : undefined
                  }
                  checked={wizardEnabled}
                  disabled={
                    setEnabledMutation.isPending ||
                    (publishedVersionNumber === null && !wizardEnabled)
                  }
                  confirmOn={{
                    title: "Turn on the welcome wizard?",
                    description:
                      publishedVersionNumber !== null
                        ? `Customers in the chosen audience will be asked to go through version ${publishedVersionNumber} at their next sign-in.`
                        : "Customers in the chosen audience will be asked to go through the published version at their next sign-in.",
                    confirmLabel: "Turn on",
                  }}
                  onConfirmedChange={handleToggleEnabled}
                />
              </div>
              <Button
                type="button"
                variant="secondary"
                leadingIcon={<Eye aria-hidden="true" />}
                onClick={() => setPreviewOpen(true)}
                data-testid="onboarding-preview-button"
              >
                Preview
              </Button>
              <Button
                type="button"
                variant="ghost"
                leadingIcon={<RotateCcw aria-hidden="true" />}
                disabled={busySaving}
                onClick={() => setResetConfirmOpen(true)}
              >
                Reset draft
              </Button>
              <Button
                type="button"
                variant="secondary"
                leadingIcon={<Save aria-hidden="true" />}
                loading={saveDraftMutation.isPending}
                disabled={busySaving}
                onClick={() => void saveNow(true)}
                data-testid="onboarding-save-draft"
              >
                Save draft
              </Button>
              <Button
                ref={publishButtonRef}
                type="button"
                leadingIcon={<Upload aria-hidden="true" />}
                disabled={blockers.length > 0}
                aria-describedby={blockers.length > 0 ? publishReasonId : undefined}
                onClick={() => void handleOpenPublish()}
                data-testid="onboarding-publish-button"
              >
                Publish
              </Button>
            </div>
            {blockers.length > 0 ? (
              <p
                id={publishReasonId}
                className="max-w-md text-xs text-muted sm:text-right"
                data-testid="onboarding-publish-reasons"
              >
                {blockers[0]}
              </p>
            ) : null}
          </div>
        }
      />

      {onboardingDisabledByHost ? (
        <Callout tone="warning" title="Bypassed by host break-glass setting">
          The server environment variable <code className="text-xs">ONBOARDING_DISABLED</code> is
          active, so customers currently bypass the welcome wizard even when Enabled is switched on.
        </Callout>
      ) : null}

      {!automationsGloballyEnabled ? (
        <div data-testid="onboarding-automations-off-banner">
          <Callout
            tone="warning"
            title="Automations are turned off for the portal"
          >
            <p>
              Wizard automation actions run only while the Automation Centre engine is switched on.
              Customers can still complete the wizard, and automation steps are recorded as skipped
              until you turn on <strong>Enable automations engine</strong> in{" "}
              <Link href="/admin/automations" className="font-medium underline">
                Settings → Automations
              </Link>
              .
            </p>
          </Callout>
        </div>
      ) : null}

      {bannerProblem ? (
        <Callout tone="danger" live="assertive">
          {bannerProblem}
        </Callout>
      ) : null}

      <Card
        title="Wizard settings"
        description="Shown across every screen of the customer welcome wizard."
      >
        <div className="grid gap-6 lg:grid-cols-2">
          <Field
            label="Welcome title"
            hint="Displayed at the top of every welcome wizard screen."
            required
            error={fieldErrorForPath(mergedIssues, "welcomeTitle")}
          >
            <Input
              value={definition.welcomeTitle}
              maxLength={ONBOARDING_MAX_WELCOME_TITLE_LENGTH}
              onChange={(event) =>
                setDefinition((prev) => ({ ...prev, welcomeTitle: event.target.value }))
              }
            />
          </Field>

          <RadioGroup
            legend="Who is asked"
            variant="cards"
            options={AUDIENCE_OPTIONS}
            value={definition.audience}
            onValueChange={(value) =>
              setDefinition((prev) => ({
                ...prev,
                audience:
                  value === "new_customers"
                    ? ("new_customers" satisfies OnboardingAudience)
                    : ("all_customers" satisfies OnboardingAudience),
              }))
            }
          />
        </div>
      </Card>

      {errorIssues.length > 0 ? (
        <Callout
          tone="warning"
          title={`${errorIssues.length} item${errorIssues.length === 1 ? " needs" : "s need"} attention before publishing`}
        >
          <ul className="space-y-1.5">
            {errorIssues.map((issue, idx) => {
              const stepMatch = /^steps\.(\d+)(?:\.|$)/.exec(issue.path);
              const stepNum = stepMatch ? Number(stepMatch[1]) + 1 : null;
              return (
                <li
                  key={`${issue.code}-${issue.path}-${idx}`}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span className="text-sm break-words">
                    {stepNum !== null ? <strong>Step {stepNum}: </strong> : null}
                    {issue.message}
                  </span>
                  {stepNum !== null ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => jumpToIssue(issue)}
                    >
                      Edit step {stepNum}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </Callout>
      ) : null}

      <Tabs
        label="Welcome wizard builder sections"
        value={activeTab}
        onValueChange={setActiveTab}
        items={[
          {
            value: "canvas",
            label: "Canvas",
            content: (
              <div className="space-y-6">
                {definition.steps.length === 0 ? (
                  <Callout tone="info" title="Blank canvas: Start → + Add step → Enter portal">
                    Select <strong>+ Add step</strong> on the canvas or choose a step type from the
                    palette below to start building the customer welcome flow.
                  </Callout>
                ) : null}

                <FlowCanvas
                  label="Welcome wizard flow canvas"
                  nodes={graph.nodes}
                  edges={graph.edges}
                  selected={canvasSelection}
                  onSelect={(sel) => {
                    setCanvasSelection(sel);
                    if (!sel || sel.type !== "node") {
                      setSelectedStepKey(null);
                      return;
                    }
                    if (
                      sel.id === START_NODE_ID ||
                      sel.id === ADD_STEP_NODE_ID ||
                      sel.id === END_NODE_ID
                    ) {
                      setSelectedStepKey(null);
                      return;
                    }
                    setSelectedStepKey(sel.id);
                  }}
                  onMove={(nodeId, x, y) => {
                    setLayout((prev) => moveCanvasNode(prev, nodeId, x, y));
                  }}
                  onArrange={(positions) => {
                    setLayout(applyArrangedCanvasPositions(positions));
                  }}
                  onDelete={(sel) => {
                    if (
                      sel.type === "node" &&
                      sel.id !== START_NODE_ID &&
                      sel.id !== ADD_STEP_NODE_ID &&
                      sel.id !== END_NODE_ID
                    ) {
                      handleRemoveStep(sel.id);
                    }
                  }}
                  height="md"
                />

                {selectedStep && selectedStepIndex >= 0 ? (
                  <div className="grid gap-6 xl:grid-cols-12">
                    <div className="min-w-0 xl:col-span-7">
                      <StepInspector
                        definition={definition}
                        step={selectedStep}
                        stepIndex={selectedStepIndex}
                        issues={mergedIssues}
                        policyChoices={policyChoices}
                        policyById={policyById}
                        automationsGloballyEnabled={automationsGloballyEnabled}
                        onChangeStep={(updater) =>
                          setDefinition((prev) => updateStep(prev, selectedStep.key, updater))
                        }
                        onMoveUp={() =>
                          setDefinition((prev) => moveStepByOffset(prev, selectedStep.key, -1))
                        }
                        onMoveDown={() =>
                          setDefinition((prev) => moveStepByOffset(prev, selectedStep.key, 1))
                        }
                        onRemove={() => handleRemoveStep(selectedStep.key)}
                        onOpenPolicyPicker={() => {
                          setPolicyPickerTargetKey(selectedStep.key);
                          setPolicyPickerOpen(true);
                        }}
                        onOpenCreateCustomAcceptance={() => {
                          setCreateCustomTargetKey(selectedStep.key);
                          setCreateCustomOpen(true);
                        }}
                      />
                    </div>
                    <div className="min-w-0 xl:col-span-5">
                      <AddStepPalette
                        definition={definition}
                        onAddStepType={handleAddStepFromPalette}
                        title="Add another step"
                        description={`Steps in draft: ${definition.steps.length} of ${ONBOARDING_MAX_STEPS}.`}
                      />
                    </div>
                  </div>
                ) : (
                  <AddStepPalette
                    definition={definition}
                    onAddStepType={handleAddStepFromPalette}
                    title="Add step"
                    description={
                      definition.steps.length === 0
                        ? "Start your blank canvas by adding the first step customers should see."
                        : "Select a step node on the canvas to edit it, or add another step here."
                    }
                  />
                )}
              </div>
            ),
          },
          {
            value: "steps",
            label: "Steps",
            badge: (
              <Badge tone="neutral">
                {definition.steps.length}/{ONBOARDING_MAX_STEPS}
              </Badge>
            ),
            content: (
              <div className="space-y-6">
                {definition.steps.length === 0 ? (
                  <EmptyState
                    title="No steps in this draft yet"
                    description="Choose a step type below to add your first welcome wizard step."
                  />
                ) : (
                  <div className="space-y-4">
                    {definition.steps.map((step, idx) => (
                      <StepInspector
                        key={`${step.type}-${idx}`}
                        definition={definition}
                        step={step}
                        stepIndex={idx}
                        issues={mergedIssues}
                        policyChoices={policyChoices}
                        policyById={policyById}
                        automationsGloballyEnabled={automationsGloballyEnabled}
                        onChangeStep={(updater) =>
                          setDefinition((prev) => updateStep(prev, step.key, updater))
                        }
                        onMoveUp={() =>
                          setDefinition((prev) => moveStepByOffset(prev, step.key, -1))
                        }
                        onMoveDown={() =>
                          setDefinition((prev) => moveStepByOffset(prev, step.key, 1))
                        }
                        onRemove={() => handleRemoveStep(step.key)}
                        onOpenPolicyPicker={() => {
                          setPolicyPickerTargetKey(step.key);
                          setPolicyPickerOpen(true);
                        }}
                        onOpenCreateCustomAcceptance={() => {
                          setCreateCustomTargetKey(step.key);
                          setCreateCustomOpen(true);
                        }}
                      />
                    ))}
                  </div>
                )}

                <AddStepPalette
                  definition={definition}
                  onAddStepType={handleAddStepFromPalette}
                  title="Add step"
                  description={`Steps in draft: ${definition.steps.length} of ${ONBOARDING_MAX_STEPS}.`}
                />
              </div>
            ),
          },
          {
            value: "versions",
            label: "Versions",
            content: (
              <VersionsTab
                expectedDraftVersion={draftRowVersion}
                policyById={policyById}
                onCopiedToDraft={(nextDraft) => {
                  setDefinition(nextDraft.definition);
                  setLayout(nextDraft.layout);
                  setSavedDefinition(nextDraft.definition);
                  setSavedLayout(nextDraft.layout);
                  setDraftRowVersion(nextDraft.rowVersion);
                  setServerIssues(nextDraft.issues);
                  setAutomationsGloballyEnabled(nextDraft.automationsGloballyEnabled);
                  selectStep(nextDraft.definition.steps[0]?.key ?? null);
                  setActiveTab("canvas");
                }}
              />
            ),
          },
        ]}
      />

      <PolicyPickerDialog
        open={policyPickerOpen}
        onOpenChange={(next) => {
          setPolicyPickerOpen(next);
          if (!next) setPolicyPickerTargetKey(null);
        }}
        choices={policyChoices}
        alreadyIncludedPolicyIds={alreadyIncludedPolicyIds}
        currentStepCount={definition.steps.length}
        loading={policyOptionsQuery.isLoading}
        onConfirm={handlePolicyPickerConfirm}
      />

      <CreateCustomAcceptanceDialog
        open={createCustomOpen}
        onOpenChange={(next) => {
          setCreateCustomOpen(next);
          if (!next) setCreateCustomTargetKey(null);
        }}
        onCreated={handleCustomAcceptanceCreated}
      />

      {previewOpen ? (
        <OnboardingPreviewDialog
          open
          onOpenChange={setPreviewOpen}
          definition={definition}
        />
      ) : null}

      <PublishOnboardingDialog
        open={publishOpen}
        onOpenChange={setPublishOpen}
        welcomeTitle={definition.welcomeTitle}
        expectedDraftVersion={draftRowVersion}
        wizardEnabled={wizardEnabled}
        hasAutomationSteps={hasAutomationSteps}
        automationsGloballyEnabled={automationsGloballyEnabled}
        returnFocusRef={publishButtonRef}
        onPublished={(res) => {
          setPublishedVersionNumber(res.versionNumber);
          setHeadRowVersion(res.headRowVersion);
          setDraftRowVersion(res.draftRowVersion);
          setAutomationsGloballyEnabled(res.automationsGloballyEnabled);
          setServerIssues(res.warnings);
          setSavedDefinition(definition);
          setSavedLayout(layout);
        }}
        onInvalidDraft={(issues) => {
          setServerIssues(issues);
        }}
        onViewVersions={() => setActiveTab("versions")}
      />

      <ConfirmDialog
        open={resetConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !resetDraftMutation.isPending) setResetConfirmOpen(false);
        }}
        title="Reset welcome wizard draft?"
        description={
          publishedVersionNumber !== null
            ? `This discards unsaved and saved draft changes and restores the steps from published version ${publishedVersionNumber}.`
            : "This clears all steps in the draft back to a blank canvas."
        }
        confirmLabel="Reset draft"
        destructive
        onConfirm={handleConfirmResetDraft}
      />
    </div>
  );
}
