/**
 * Increment 12 D6 — Publish dialog for `/admin/onboarding` (`onboarding.admin.publish` + step-up).
 * Includes required change summary, "Ask customers who already finished to go through it again"
 * (`requireRepeat`), automation-off warning when applicable, and `ONBOARDING_DRAFT_INVALID` recovery.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Upload } from "lucide-react";
import { useId, useRef, useState, type FormEvent, type RefObject } from "react";
import {
  ONBOARDING_MAX_CHANGE_SUMMARY_LENGTH,
  type OnboardingIssue,
} from "@shared/onboardingWizard";
import { Link } from "wouter";
import { errorMessage, safeError } from "@/lib/trpc";
import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  Field,
  StepUpCancelledError,
  Textarea,
  useStepUp,
} from "@/ui";
import { useOnboardingAdminApi, type PublishOnboardingOutput } from "./api";
import { extractServerOnboardingIssues } from "./model";

export interface PublishOnboardingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  welcomeTitle: string;
  expectedDraftVersion: number;
  wizardEnabled: boolean;
  hasAutomationSteps: boolean;
  automationsGloballyEnabled: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onPublished: (result: PublishOnboardingOutput) => void;
  onInvalidDraft: (issues: OnboardingIssue[]) => void;
  onViewVersions?: () => void;
}

export function PublishOnboardingDialog({
  open,
  onOpenChange,
  welcomeTitle,
  expectedDraftVersion,
  wizardEnabled,
  hasAutomationSteps,
  automationsGloballyEnabled,
  returnFocusRef,
  onPublished,
  onInvalidDraft,
  onViewVersions,
}: PublishOnboardingDialogProps) {
  const { onboarding } = useOnboardingAdminApi();
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const publishMutation = useMutation(onboarding.publish.mutationOptions());

  const [changeSummary, setChangeSummary] = useState("");
  const [requireRepeat, setRequireRepeat] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [publishedResult, setPublishedResult] = useState<PublishOnboardingOutput | null>(null);

  const confirmationRef = useRef<HTMLDivElement>(null);
  const confirmationId = useId();

  const resetState = () => {
    setChangeSummary("");
    setRequireRepeat(false);
    setProblem(null);
    setPublishedResult(null);
  };

  const handleClose = (nextOpen: boolean) => {
    if (publishMutation.isPending) return;
    if (!nextOpen) {
      if (publishedResult) {
        void Promise.all([
          queryClient.invalidateQueries(onboarding.get.pathFilter()),
          queryClient.invalidateQueries(onboarding.listVersions.pathFilter()),
        ]);
      }
      resetState();
    }
    onOpenChange(nextOpen);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedSummary = changeSummary.trim();
    if (!trimmedSummary) {
      setProblem("Enter a short change summary before publishing.");
      return;
    }

    setProblem(null);
    try {
      const result = await stepUp.run(
        () =>
          publishMutation.mutateAsync({
            expectedDraftVersion,
            changeSummary: trimmedSummary,
            requireRepeat,
          }),
        {
          reason:
            "Publishing a welcome wizard version updates what customers see at sign-in and requires a fresh confirmation.",
        },
      );
      setPublishedResult(result);
      onPublished(result);
      window.setTimeout(() => confirmationRef.current?.focus(), 0);
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      const safe = safeError(err);
      const parsedIssues = extractServerOnboardingIssues(safe?.details);
      if (parsedIssues && parsedIssues.length > 0) {
        onInvalidDraft(parsedIssues);
        const errCount = parsedIssues.filter((i) => i.severity === "error").length || parsedIssues.length;
        setProblem(
          `The draft has ${errCount} problem${errCount === 1 ? "" : "s"} to fix before it can be published.`,
        );
        return;
      }
      setProblem(
        errorMessage(err, "The welcome wizard version could not be published. Please try again."),
      );
    }
  };

  if (publishedResult) {
    return (
      <Dialog
        open={open}
        onOpenChange={handleClose}
        title="Welcome wizard published"
        returnFocusRef={returnFocusRef}
        footer={
          <>
            {onViewVersions ? (
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  handleClose(false);
                  onViewVersions();
                }}
              >
                View versions
              </Button>
            ) : null}
            <Button type="button" onClick={() => handleClose(false)}>
              Done
            </Button>
          </>
        }
      >
        <div
          ref={confirmationRef}
          tabIndex={-1}
          role="status"
          aria-labelledby={confirmationId}
          className="space-y-3 rounded-[var(--radius-control)] outline-none"
          data-testid="onboarding-published-confirmation"
        >
          <div className="flex items-start gap-3">
            <CheckCircle2 aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-success" />
            <div className="min-w-0 space-y-1 break-words">
              <p id={confirmationId} className="font-semibold text-ink">
                Version {publishedResult.versionNumber} of “{welcomeTitle.trim() || "Welcome wizard"}” is published.
              </p>
              <p className="text-sm text-body">
                {wizardEnabled
                  ? "The welcome wizard is enabled, so this version is active for customers immediately."
                  : "The welcome wizard is currently switched off. Turn on the Enabled switch in the header when you are ready for customers to see it."}
              </p>
            </div>
          </div>

          {publishedResult.warnings.length > 0 ? (
            <Callout tone="warning">
              <ul className="space-y-1">
                {publishedResult.warnings.map((warn) => (
                  <li key={`${warn.code}-${warn.path}`}>{warn.message}</li>
                ))}
              </ul>
            </Callout>
          ) : null}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={handleClose}
      dismissible={!publishMutation.isPending}
      title="Publish welcome wizard version"
      description="Publishing creates an immutable version from the saved draft. Customers never see un-published draft edits."
      returnFocusRef={returnFocusRef}
      footer={
        <>
          <Button
            type="button"
            variant="secondary"
            disabled={publishMutation.isPending}
            onClick={() => handleClose(false)}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form="publish-onboarding-form"
            leadingIcon={<Upload aria-hidden="true" />}
            loading={publishMutation.isPending}
            data-testid="publish-onboarding-confirm"
          >
            Publish version
          </Button>
        </>
      }
    >
      <form
        id="publish-onboarding-form"
        onSubmit={(event) => void handleSubmit(event)}
        className="min-w-0 space-y-4"
        noValidate
      >
        {problem ? (
          <Callout tone="danger" live="assertive">
            {problem}
          </Callout>
        ) : null}

        {hasAutomationSteps && !automationsGloballyEnabled ? (
          <Callout tone="warning" title="Automations are turned off for the portal">
            <p>
              Wizard automation steps run only while the Automation Centre engine is switched on.
              Customers can still finish the wizard, and actions will be recorded as skipped until
              you turn automations on under{" "}
              <Link href="/admin/automations" className="font-medium underline">
                Settings → Automations
              </Link>
              .
            </p>
          </Callout>
        ) : null}

        <Field
          label="Change summary"
          hint="Shown in the Versions history so administrators know what changed and why."
          required
        >
          <Textarea
            rows={3}
            maxLength={ONBOARDING_MAX_CHANGE_SUMMARY_LENGTH}
            value={changeSummary}
            disabled={publishMutation.isPending}
            placeholder="For example: Added refund policy step and welcome email action"
            onChange={(event) => setChangeSummary(event.target.value)}
          />
        </Field>

        <Checkbox
          label="Ask customers who already finished to go through it again"
          description="When ticked, every customer in the chosen audience goes through this new version at their next sign-in. Policies they already accepted in the current published version (with the same signature mode) are passed over automatically."
          checked={requireRepeat}
          onCheckedChange={setRequireRepeat}
          disabled={publishMutation.isPending}
        />
      </form>
    </Dialog>
  );
}
