/**
 * Increment 12 D6 — "Create custom acceptance" dialog in `/admin/onboarding`.
 * Imports `.docx`, `.md`, or `.pdf` via `DocumentImportButton` (`@/lib/docconvert`) and
 * creates + publishes a welcome-only policy via `compliance.policies.admin.createCustomAcceptance`
 * (`policies.manage` + fresh step-up).
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import type { OnboardingPolicyOption } from "@shared/onboardingWizard";
import { SafePolicyText, type SafePolicyContentFormat } from "@/lib/agreementGate";
import { DocumentImportButton, type DocumentImportResult } from "@/lib/docconvert";
import { errorMessage } from "@/lib/trpc";
import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  Field,
  Input,
  Select,
  StepUpCancelledError,
  Textarea,
  useStepUp,
  useToast,
} from "@/ui";
import { useOnboardingAdminApi } from "./api";

export interface CreateCustomAcceptanceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (policy: OnboardingPolicyOption) => void;
}

const FORMAT_OPTIONS = [
  { value: "safe_markdown", label: "Formatted text (Markdown)" },
  { value: "plain_text", label: "Plain text" },
] as const;

function stripFileExtension(fileName: string): string {
  return fileName
    .replace(/\.(docx|markdown|md|pdf)$/i, "")
    .replace(/[_-]+/g, " ")
    .trim()
    .slice(0, 160);
}

export function CreateCustomAcceptanceDialog({
  open,
  onOpenChange,
  onCreated,
}: CreateCustomAcceptanceDialogProps) {
  const { onboarding, compliancePoliciesAdmin } = useOnboardingAdminApi();
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const toast = useToast();
  const createMutation = useMutation(compliancePoliciesAdmin.createCustomAcceptance.mutationOptions());

  const [title, setTitle] = useState("");
  const [contentFormat, setContentFormat] = useState<SafePolicyContentFormat>("safe_markdown");
  const [versionLabel, setVersionLabel] = useState("1.0");
  const [bodyText, setBodyText] = useState("");
  const [requiresTypedSignature, setRequiresTypedSignature] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const reset = () => {
    setTitle("");
    setContentFormat("safe_markdown");
    setVersionLabel("1.0");
    setBodyText("");
    setRequiresTypedSignature(false);
    setProblem(null);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (createMutation.isPending) return;
    if (!nextOpen) reset();
    onOpenChange(nextOpen);
  };

  const handleDocumentImport = (result: DocumentImportResult) => {
    setProblem(null);
    const nextFormat = result.suggestedPolicyFormat;
    setContentFormat(nextFormat);
    setBodyText(nextFormat === "safe_markdown" ? result.markdown : result.plainText);
    if (!title.trim()) {
      const derived = stripFileExtension(result.fileName);
      if (derived) setTitle(derived);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    const trimmedBody = bodyText.trim();
    const trimmedVersion = versionLabel.trim() || "1.0";

    if (!trimmedTitle) {
      setProblem("Enter a title for this custom acceptance policy.");
      return;
    }
    if (!trimmedBody) {
      setProblem("Enter or import the policy text customers will read.");
      return;
    }

    setProblem(null);
    try {
      const created = await stepUp.run(
        () =>
          createMutation.mutateAsync({
            title: trimmedTitle,
            contentFormat,
            bodyText: trimmedBody,
            versionLabel: trimmedVersion,
            requiresTypedSignature,
          }),
        {
          reason:
            "Creating and publishing a custom acceptance policy requires a fresh confirmation.",
        },
      );

      await queryClient.invalidateQueries(onboarding.policyOptions.pathFilter());

      const option: OnboardingPolicyOption = {
        policyPublicId: created.documentPublicId,
        slug: created.slug,
        title: created.title,
        kind: "custom_acceptance",
        audience: "customer",
        active: true,
        requiresAcceptance: false,
        requiresTypedSignature: created.requiresTypedSignature,
        publishedVersion: {
          versionPublicId: created.versionPublicId,
          versionNumber: created.versionNumber,
          versionLabel: created.versionLabel,
          contentFormat: created.contentFormat,
          contentHash: created.contentHash,
          effectiveAt: new Date(created.effectiveAt),
        },
      };

      toast.show({
        title: `“${created.title}” published in the Policy Centre`,
        description: "Added to this welcome wizard draft.",
        tone: "success",
      });
      reset();
      onOpenChange(false);
      onCreated(option);
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setProblem(
        errorMessage(err, "Could not create the custom acceptance policy. Please try again."),
      );
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={handleOpenChange}
      dismissible={!createMutation.isPending}
      title="Create custom acceptance"
      description="Saved and published in the Policy Centre as a welcome-only policy. It does not appear on public legal pages, at registration, or in portal-wide banners."
      size="lg"
      footer={
        <>
          <Button
            type="button"
            variant="secondary"
            disabled={createMutation.isPending}
            onClick={() => handleOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form="create-custom-acceptance-form"
            loading={createMutation.isPending}
            data-testid="create-custom-acceptance-submit"
          >
            Create and publish
          </Button>
        </>
      }
    >
      <form
        id="create-custom-acceptance-form"
        onSubmit={(event) => void handleSubmit(event)}
        className="min-w-0 space-y-4"
        noValidate
      >
        {problem ? (
          <Callout tone="danger" live="assertive">
            {problem}
          </Callout>
        ) : null}

        <DocumentImportButton
          label="Import from file"
          disabled={createMutation.isPending}
          onImport={handleDocumentImport}
          className="flex flex-col gap-2 [&>div:first-child]:flex [&>div:first-child]:flex-col [&>div:first-child]:items-start [&>div:first-child]:gap-1.5 [&>div:first-child>span]:block [&>div:first-child>span]:text-xs [&>div:first-child>span]:break-words [&>div:first-child>span]:text-muted"
        />

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <Field label="Policy title" required>
              <Input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={160}
                disabled={createMutation.isPending}
                placeholder="For example: Data handling acknowledgement"
              />
            </Field>
          </div>
          <Field label="Version label" hint="Shown above the policy text.">
            <Input
              value={versionLabel}
              onChange={(event) => setVersionLabel(event.target.value)}
              maxLength={40}
              disabled={createMutation.isPending}
            />
          </Field>
        </div>

        <Field
          label="Content format"
          hint="Formatted text supports headings, lists, emphasis, and https:// links."
        >
          <Select
            value={contentFormat}
            onChange={(event) =>
              setContentFormat(
                event.target.value === "plain_text" ? "plain_text" : "safe_markdown",
              )
            }
            options={FORMAT_OPTIONS}
            disabled={createMutation.isPending}
          />
        </Field>

        <Field
          label="Policy text"
          hint="Customers read to the end of this text before they can accept."
          required
        >
          <Textarea
            value={bodyText}
            onChange={(event) => setBodyText(event.target.value)}
            rows={8}
            disabled={createMutation.isPending}
            placeholder="Write or import the policy text customers will read and accept…"
          />
        </Field>

        <Checkbox
          label="Require customers to type their full name"
          description="Sets the policy default in the Policy Centre so every wizard step using it requires a typed full-name signature."
          checked={requiresTypedSignature}
          onCheckedChange={setRequiresTypedSignature}
          disabled={createMutation.isPending}
        />

        {bodyText.trim() ? (
          <div className="space-y-2 rounded-[var(--radius-control)] border border-line bg-surface-sunken p-4">
            <p className="text-xs font-semibold tracking-wide text-muted uppercase">
              Customer text preview
            </p>
            <div className="max-h-48 overflow-y-auto">
              <SafePolicyText bodyText={bodyText} format={contentFormat} />
            </div>
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
