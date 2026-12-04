/**
 * Increment 12 D6 — Multi-tick Policy Centre picker dialog for `/admin/onboarding`.
 * Ticking multiple policies adds one `policy` step per selected policy.
 */
import { ExternalLink, FileCheck2 } from "lucide-react";
import { useMemo, useState } from "react";
import { ONBOARDING_MAX_STEPS, type OnboardingPolicyOption } from "@shared/onboardingWizard";
import {
  Badge,
  Button,
  Callout,
  Checkbox,
  Dialog,
  EmptyState,
  Field,
  Input,
  buttonClasses,
} from "@/ui";

export interface PolicyPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  choices: readonly OnboardingPolicyOption[];
  alreadyIncludedPolicyIds: ReadonlySet<string>;
  currentStepCount: number;
  loading?: boolean;
  onConfirm: (selected: OnboardingPolicyOption[]) => void;
}

export function PolicyPickerDialog({
  open,
  onOpenChange,
  choices,
  alreadyIncludedPolicyIds,
  currentStepCount,
  loading = false,
  onConfirm,
}: PolicyPickerDialogProps) {
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const standardChoices = useMemo(
    () =>
      choices.filter(
        (c) => c.kind === "standard" && c.active && c.publishedVersion !== null,
      ),
    [choices],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return standardChoices;
    return standardChoices.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        c.slug.toLowerCase().includes(q),
    );
  }, [query, standardChoices]);

  const remainingCapacity = Math.max(0, ONBOARDING_MAX_STEPS - currentStepCount);

  const toggleChoice = (policyPublicId: string, checked: boolean) => {
    setSelectedIds((prev) => {
      if (checked) {
        if (prev.includes(policyPublicId)) return prev;
        return [...prev, policyPublicId];
      }
      return prev.filter((id) => id !== policyPublicId);
    });
  };

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) {
      setQuery("");
      setSelectedIds([]);
    }
    onOpenChange(nextOpen);
  };

  const handleAdd = () => {
    const ordered = standardChoices.filter((c) => selectedIds.includes(c.policyPublicId));
    if (ordered.length === 0) return;
    onConfirm(ordered.slice(0, remainingCapacity));
    setQuery("");
    setSelectedIds([]);
    onOpenChange(false);
  };

  const overCapacity = selectedIds.length > remainingCapacity;

  return (
    <Dialog
      open={open}
      onOpenChange={handleClose}
      title="Add Policy Centre steps"
      description="Tick one or more published policies. Each ticked policy is added as its own step, and always shows the policy's current published version."
      size="lg"
      footer={
        <div className="flex w-full flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
          <a
            href="/admin/policies"
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClasses("ghost", "sm")}
          >
            <span>Open the Policy Centre</span>
            <ExternalLink aria-hidden="true" className="size-4 shrink-0" />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" onClick={() => handleClose(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleAdd}
              disabled={selectedIds.length === 0 || remainingCapacity === 0 || overCapacity}
              data-testid="policy-picker-confirm"
            >
              {selectedIds.length <= 1
                ? "Add policy step"
                : `Add ${selectedIds.length} policy steps`}
            </Button>
          </div>
        </div>
      }
    >
      <div className="min-w-0 space-y-4">
        {standardChoices.length > 3 ? (
          <Field label="Filter policies">
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search by policy title or slug"
            />
          </Field>
        ) : null}

        {overCapacity ? (
          <Callout tone="warning" live="polite">
            You ticked {selectedIds.length} policies, and only {remainingCapacity} step slot
            {remainingCapacity === 1 ? " remains" : "s remain"} (maximum {ONBOARDING_MAX_STEPS} steps).
            Untick {selectedIds.length - remainingCapacity} to continue.
          </Callout>
        ) : null}

        {loading ? (
          <p className="text-sm text-muted" role="status">
            Loading published policies from the Policy Centre…
          </p>
        ) : standardChoices.length === 0 ? (
          <EmptyState
            icon={FileCheck2}
            title="No customer-facing policy is published yet"
            description="Publish a customer or all-users policy in the Policy Centre first, then add it here."
            action={
              <a
                href="/admin/policies"
                target="_blank"
                rel="noopener noreferrer"
                className={buttonClasses("secondary", "md")}
              >
                <span>Open the Policy Centre</span>
                <ExternalLink aria-hidden="true" className="size-4 shrink-0" />
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            }
          />
        ) : filtered.length === 0 ? (
          <p className="text-sm text-muted" role="status">
            No published policies match “{query.trim()}”.
          </p>
        ) : (
          <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
            {filtered.map((choice) => {
              const checked = selectedIds.includes(choice.policyPublicId);
              const alreadyAdded = alreadyIncludedPolicyIds.has(choice.policyPublicId);
              const versionLabel = choice.publishedVersion?.versionLabel ?? "1.0";
              return (
                <div
                  key={choice.policyPublicId}
                  className="rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 rp-forced-border"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <Checkbox
                        label={`${choice.title} (version ${versionLabel})`}
                        description={`Slug: ${choice.slug}${choice.requiresTypedSignature ? " · Policy requires typed full-name signature" : ""}`}
                        checked={checked}
                        onCheckedChange={(next) => toggleChoice(choice.policyPublicId, next)}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="neutral">
                        {choice.audience === "all" ? "All users" : "Customers"}
                      </Badge>
                      {choice.requiresTypedSignature ? (
                        <Badge tone="info">Typed name</Badge>
                      ) : null}
                      {alreadyAdded ? (
                        <Badge tone="warning">Already in draft</Badge>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Dialog>
  );
}
