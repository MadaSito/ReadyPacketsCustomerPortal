/**
 * Increment 12 D6 — Inert customer preview dialog for `/admin/onboarding`
 * (`onboarding.admin.preview`). Uses `WelcomeSlideContent` and `PolicyStepReviewForm`
 * identically to the `/welcome` runner at desktop and phone widths.
 */
import { useMutation } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, Monitor, ShieldCheck, Smartphone } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  OnboardingDraftDefinition,
  OnboardingPreviewResult,
} from "@shared/onboardingWizard";
import { PolicyStepReviewForm } from "@/lib/agreementGate";
import { errorMessage } from "@/lib/trpc";
import {
  Badge,
  Button,
  Callout,
  Card,
  Dialog,
  EmptyState,
  SegmentedControl,
  Skeleton,
} from "@/ui";
import { WelcomeSlideContent } from "../shared/WelcomeSlideContent";
import { useOnboardingAdminApi } from "./api";

type PreviewViewport = "desktop" | "phone";

const VIEWPORT_OPTIONS = [
  { value: "desktop" as const, label: "Desktop", icon: Monitor },
  { value: "phone" as const, label: "Phone", icon: Smartphone },
] as const;

export interface OnboardingPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  definition: OnboardingDraftDefinition;
}

export function OnboardingPreviewDialog({
  open,
  onOpenChange,
  definition,
}: OnboardingPreviewDialogProps) {
  const { onboarding } = useOnboardingAdminApi();
  const previewMutation = useMutation(onboarding.preview.mutationOptions());

  const [viewport, setViewport] = useState<PreviewViewport>("desktop");
  const [screenIndex, setScreenIndex] = useState(0);
  const [finished, setFinished] = useState(false);
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);
  const [result, setResult] = useState<OnboardingPreviewResult | null>(null);

  const { mutate: requestPreview } = previewMutation;
  useEffect(() => {
    if (!open) return;
    requestPreview(
      { definition },
      {
        onSuccess: (data) => {
          setResult(data);
        },
      },
    );
  }, [open, definition, requestPreview]);

  const screens = result?.screens ?? [];
  const currentScreen = !finished ? screens[screenIndex] : undefined;
  const activeScreenData = currentScreen?.screen;

  const advancePreview = () => {
    setPreviewNotice(null);
    if (screenIndex + 1 < screens.length) {
      setScreenIndex(screenIndex + 1);
    } else {
      setFinished(true);
    }
  };

  const stepBackPreview = () => {
    setPreviewNotice(null);
    if (finished && screens.length > 0) {
      setFinished(false);
      setScreenIndex(screens.length - 1);
      return;
    }
    if (screenIndex > 0) {
      setScreenIndex(screenIndex - 1);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Preview welcome wizard"
      description="Preview only: no policy acceptance is recorded, no automation action runs, and your administrator session stays signed in."
      size="lg"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          {screens.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setFinished(false);
                setScreenIndex(0);
                setPreviewNotice(null);
              }}
            >
              Restart preview
            </Button>
          ) : (
            <span />
          )}
          <Button type="button" onClick={() => onOpenChange(false)}>
            Close preview
          </Button>
        </div>
      }
    >
      <div className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SegmentedControl
            label="Preview screen width"
            options={VIEWPORT_OPTIONS}
            value={viewport}
            onValueChange={setViewport}
            size="sm"
          />
          {result ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={result.publishable ? "success" : "warning"}>
                {result.publishable ? "Ready to publish" : "Draft has issues"}
              </Badge>
              <Badge tone="neutral">
                {result.audience === "new_customers" ? "New customers" : "All customers"}
              </Badge>
            </div>
          ) : null}
        </div>

        {previewMutation.isPending ? (
          <div role="status" aria-label="Loading preview" className="space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : previewMutation.isError ? (
          <Callout tone="danger" live="assertive">
            {errorMessage(previewMutation.error, "Could not load the preview.")}
          </Callout>
        ) : result ? (
          <div className="space-y-4">
            <div
              data-testid="onboarding-preview-frame"
              data-viewport={viewport}
              className={
                viewport === "phone"
                  ? "mx-auto w-full max-w-[22.5rem] rounded-[var(--radius-card)] border-2 border-line bg-surface p-4 shadow-sm"
                  : "mx-auto w-full max-w-3xl rounded-[var(--radius-card)] border border-line bg-surface p-5 shadow-sm"
              }
            >
              {screens.length === 0 ? (
                <EmptyState
                  title="No customer-visible screens yet"
                  description="Add an information slide, two-step verification step, or policy step to preview what customers will see."
                />
              ) : finished ? (
                <div className="space-y-4 py-4">
                  <div className="flex items-start gap-3">
                    <CheckCircle2
                      aria-hidden="true"
                      className="mt-0.5 size-6 shrink-0 text-success"
                    />
                    <div className="min-w-0 space-y-1">
                      <p className="text-lg font-semibold text-ink">
                        Preview complete — customer enters the portal
                      </p>
                      <p className="text-sm text-body">
                        In the live wizard, completing the final step finishes{" "}
                        <code className="text-xs">complete_onboarding</code> and sends the
                        customer into the portal.
                      </p>
                    </div>
                  </div>
                  <div>
                    <Button type="button" variant="secondary" onClick={stepBackPreview}>
                      Review last step
                    </Button>
                  </div>
                </div>
              ) : currentScreen ? (
                <div className="min-w-0 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
                    <div className="min-w-0">
                      <p className="text-base font-semibold break-words text-ink">
                        {result.welcomeTitle || "Welcome"}
                      </p>
                      <p className="text-xs text-muted">
                        Step {currentScreen.stepNumber} of {currentScreen.totalSteps}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        setPreviewNotice(
                          "Preview only: in the live wizard, Sign out ends the customer session immediately.",
                        )
                      }
                    >
                      Sign out
                    </Button>
                  </div>

                  {previewNotice ? (
                    <Callout tone="info" live="polite">
                      {previewNotice}
                    </Callout>
                  ) : null}

                  {currentScreen.screen.type === "info" ? (
                    <div className="space-y-4">
                      {currentScreen.linksAsText ? (
                        <p className="text-xs text-muted">
                          Shown before two-step verification is set up: links appear as plain text
                          during setup, while customers who already have two-step verification see
                          this slide right after they sign in.
                        </p>
                      ) : null}
                      <WelcomeSlideContent
                        title={currentScreen.screen.title || "Untitled slide"}
                        body={currentScreen.screen.body}
                        highlights={currentScreen.screen.highlights}
                        linksAsText={currentScreen.linksAsText}
                        headingLevel={3}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                        {currentScreen.canGoBack && screenIndex > 0 ? (
                          <Button
                            type="button"
                            variant="secondary"
                            leadingIcon={<ArrowLeft aria-hidden="true" />}
                            onClick={stepBackPreview}
                          >
                            Back
                          </Button>
                        ) : (
                          <span />
                        )}
                        <Button type="button" onClick={advancePreview}>
                          {currentScreen.screen.buttonLabel.trim() || "Continue"}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {currentScreen.screen.type === "mfa" ? (
                    <div className="space-y-4">
                      <div className="flex items-start gap-3 rounded-[var(--radius-control)] border border-line bg-surface-soft p-4">
                        <ShieldCheck
                          aria-hidden="true"
                          className="mt-0.5 size-5 shrink-0 text-action"
                        />
                        <div className="min-w-0 space-y-2">
                          <p className="text-base font-semibold text-ink">
                            Set up two-step verification
                          </p>
                          {currentScreen.screen.intro.trim() ? (
                            <p className="text-sm whitespace-pre-wrap break-words text-body">
                              {currentScreen.screen.intro}
                            </p>
                          ) : null}
                          <p className="text-xs text-muted">
                            Live customers scan the authenticator QR code, confirm a 6-digit
                            code, and save their recovery codes here. Customers who already
                            enrolled MFA or sign in with Microsoft Entra skip this screen.
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                        {currentScreen.canGoBack && screenIndex > 0 ? (
                          <Button
                            type="button"
                            variant="secondary"
                            leadingIcon={<ArrowLeft aria-hidden="true" />}
                            onClick={stepBackPreview}
                          >
                            Back
                          </Button>
                        ) : (
                          <span />
                        )}
                        <Button type="button" onClick={advancePreview}>
                          Continue preview
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {activeScreenData &&
                  (activeScreenData.type === "policy" ||
                    activeScreenData.type === "custom_acceptance") ? (
                    activeScreenData.available ? (
                      <div className="space-y-3">
                        <PolicyStepReviewForm
                          title={activeScreenData.title}
                          versionLabel={activeScreenData.versionLabel}
                          text={activeScreenData.bodyText}
                          contentFormat={activeScreenData.contentFormat}
                          signatureMode={activeScreenData.effectiveSignatureMode}
                          expectedNameHint={
                            activeScreenData.effectiveSignatureMode === "typed_name"
                              ? "Zeus Greene"
                              : null
                          }
                          onAccept={() => advancePreview()}
                          onDecline={() =>
                            setPreviewNotice(
                              activeScreenData.onDecline === "end_session"
                                ? "Preview only: declining this step asks the customer to confirm, records policy.declined and onboarding.declined, and ends their session to /signed-out?reason=onboarding_declined."
                                : "Preview only: declining this step asks the customer to confirm, records policy.declined and onboarding.declined, and keeps them on this screen until they accept.",
                            )
                          }
                        />
                        {currentScreen.canGoBack && screenIndex > 0 ? (
                          <div>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              leadingIcon={<ArrowLeft aria-hidden="true" />}
                              onClick={stepBackPreview}
                            >
                              Back to previous slide
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <Callout
                        tone="warning"
                        title="Policy currently unavailable"
                      >
                        {activeScreenData.reason}
                      </Callout>
                    )
                  ) : null}
                </div>
              ) : null}
            </div>

            {result.automations.length > 0 ? (
              <Card
                title="Background automation dry-run"
                description="Shows what embedded Automation Centre actions would queue as the customer advances. Nothing is queued or sent during preview."
              >
                <div className="space-y-3">
                  {result.automations.map((auto) => (
                    <div
                      key={auto.stepKey}
                      className="space-y-2 rounded-[var(--radius-control)] border border-line bg-surface-soft p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-semibold text-ink">
                          Step <code className="text-xs">{auto.stepKey}</code>
                          {auto.afterScreenStepKey
                            ? ` (runs after ${auto.afterScreenStepKey})`
                            : " (runs at wizard start)"}
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={auto.engineEnabled ? "success" : "warning"}>
                            Engine {auto.engineEnabled ? "on" : "off"}
                          </Badge>
                          <Badge tone={auto.valid ? "info" : "danger"}>
                            {auto.valid ? "Valid" : "Needs attention"}
                          </Badge>
                        </div>
                      </div>
                      {auto.plannedSteps.length > 0 ? (
                        <ul className="space-y-1 text-sm text-body">
                          {auto.plannedSteps.map((planned) => (
                            <li
                              key={`${auto.stepKey}-${planned.stepIndex}-${planned.stepKey}`}
                              className="flex flex-wrap items-center justify-between gap-2"
                            >
                              <span className="break-words">{planned.previewSummary}</span>
                              <Badge tone={planned.wouldRun ? "success" : "neutral"}>
                                {planned.wouldRun ? "Would queue" : "Skipped"}
                              </Badge>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {auto.issues.length > 0 ? (
                        <ul className="space-y-1 text-xs text-danger">
                          {auto.issues.map((iss, idx) => (
                            <li key={`${auto.stepKey}-issue-${idx}`}>{iss.message}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ))}
                </div>
              </Card>
            ) : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
