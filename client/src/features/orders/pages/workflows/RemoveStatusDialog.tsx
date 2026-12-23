/**
 * Increment 26 (W1): One-step confirmed removal of a status from an open workflow draft.
 * Lists every reference in the draft (transitions, phase statusKeys, phase action setStatusKey,
 * acceptance gates naming each policy) and either removes all references or remaps them to a
 * valid replacement status in one step. Published versions and existing orders are never touched.
 */
import { useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState, type RefObject } from "react";
import { useTRPC } from "@/lib/trpc";
import { Button, Callout, Dialog, Field, Select } from "@/ui";
import { cn } from "@/ui/cn";
import {
  inspectStatusReferences,
  replacementStatusExclusions,
  stateLabel,
  validReplacementStatuses,
  type DraftDefinition,
  type ReplacementExclusions,
  type StatusRemovalResolution,
} from "./model";

function formatExclusionReasons(exclusions: ReplacementExclusions): string | null {
  const parts: string[] = [];
  if (exclusions.usedByOtherPhase) parts.push("statuses already used by another phase");
  if (exclusions.finalStatuses) parts.push("final statuses");
  if (exclusions.cancelledStatuses) parts.push("cancelled statuses");
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0]!;
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts[0]}, ${parts[1]}, and ${parts[2]}`;
}

export interface RemoveStatusDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  definition: DraftDefinition;
  index: number | null;
  onConfirm: (index: number, resolution: StatusRemovalResolution) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function RemoveStatusDialog({ open, onOpenChange, definition, index, onConfirm, returnFocusRef }: RemoveStatusDialogProps) {
  const trpc = useTRPC();
  const baseId = useId();
  const refs = useMemo(
    () => (index !== null ? inspectStatusReferences(definition, index) : null),
    [definition, index],
  );
  const replacements = useMemo(
    () => (index !== null ? validReplacementStatuses(definition, index) : []),
    [definition, index],
  );

  const hasGates = Boolean(refs && refs.acceptanceGates.length > 0);
  const policies = useQuery(
    trpc.compliance.policies.listPublished.queryOptions(undefined, { enabled: open && hasGates, retry: false }),
  );
  const policyTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const doc of policies.data ?? []) map.set(doc.documentPublicId, doc.title);
    return map;
  }, [policies.data]);

  const [modeChoice, setModeChoice] = useState<{ index: number | null; mode: "remove" | "remap" }>({ index: null, mode: "remove" });
  const [replacementChoice, setReplacementChoice] = useState<{ index: number | null; key: string }>({ index: null, key: "" });

  const isOpen = Boolean(open && index !== null && refs);
  const defaultMode: "remove" | "remap" = refs?.requiresReplacement ? "remap" : "remove";
  const mode: "remove" | "remap" = modeChoice.index === index ? modeChoice.mode : defaultMode;
  const setMode = (next: "remove" | "remap") => setModeChoice({ index, mode: next });

  const defaultReplacement = replacements[0]?.key ?? "";
  const replacementKey =
    replacementChoice.index === index && replacements.some((s) => s.key === replacementChoice.key)
      ? replacementChoice.key
      : defaultReplacement;
  const setReplacementKey = (key: string) => setReplacementChoice({ index, key });

  const hasRefsOrInitial = Boolean(refs && (refs.totalReferences > 0 || refs.isSoleInitial));
  const gateNames = (refs?.acceptanceGates ?? []).map((gate) => {
    const title = policyTitleById.get(gate.policyPublicId);
    return title ? `${title} (${gate.key})` : gate.key;
  });

  const exclusionSummary = useMemo(
    () => (refs ? formatExclusionReasons(replacementStatusExclusions(refs)) : null),
    [refs],
  );
  const replacementHint = exclusionSummary
    ? `Only eligible statuses are offered. Excluded: ${exclusionSummary}.`
    : "Any other status in this draft can replace this one.";
  const noReplacementMessage = !refs
    ? ""
    : refs.isSoleInitial
      ? `No remaining status in this draft can become the Start status for “${refs.label}”${exclusionSummary ? ` (excluded: ${exclusionSummary})` : ""}. Add a non-final, non-cancelled status first.`
      : `No remaining status in this draft can validly replace “${refs.label}”${exclusionSummary ? ` (excluded: ${exclusionSummary})` : ""}. Add another status or adjust those references first.`;

  const canRemap = replacements.length > 0;
  const canConfirm = !refs
    ? false
    : !hasRefsOrInitial
      ? true
      : mode === "remap"
        ? Boolean(replacementKey) && replacements.some((s) => s.key === replacementKey)
        : !refs.requiresReplacement;

  const handleConfirm = () => {
    if (!canConfirm || index === null) return;
    const resolution: StatusRemovalResolution =
      !hasRefsOrInitial || mode === "remove" ? { mode: "remove" } : { mode: "remap", replacementKey };
    onConfirm(index, resolution);
    onOpenChange(false);
  };

  return (
    <Dialog
      open={isOpen}
      onOpenChange={onOpenChange}
      returnFocusRef={returnFocusRef}
      title={refs ? `Remove status “${refs.label}”?` : "Remove status"}
      description="Changes apply to this draft only. Published workflow versions and existing orders are never changed."
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="danger" disabled={!canConfirm} onClick={handleConfirm}>
            {!hasRefsOrInitial
              ? "Remove status"
              : mode === "remap"
                ? "Remap and remove status"
                : "Remove status and references"}
          </Button>
        </>
      }
    >
      {refs ? (
      <div className="flex min-w-0 flex-col gap-4">
        {!hasRefsOrInitial ? (
          <p className="text-body">
            This status is not referenced by any transition, phase, or policy acceptance gate in this draft.
          </p>
        ) : (
          <>
            <div className="rounded-[var(--radius-control)] border border-line bg-surface-sunken p-3 text-sm">
              <p className="font-medium text-ink">References in this draft</p>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-muted">
                {refs.isSoleInitial ? (
                  <li className="text-ink">
                    This is the workflow&apos;s only Start (initial) status. Choose a replacement status to become the new Start status.
                  </li>
                ) : null}
                {refs.transitions.map((t) => (
                  <li key={`t-${t.index}`}>
                    {`Transition: ${stateLabel(definition, t.from)} to ${stateLabel(definition, t.to)}`}
                  </li>
                ))}
                {refs.phaseStatusKeys.map((p) => (
                  <li key={`ps-${p.stageIndex}`}>
                    {p.isSoleStatus
                      ? `Phase “${p.stageLabel}” (only status in this phase — requires a replacement)`
                      : `Phase “${p.stageLabel}” status list`}
                  </li>
                ))}
                {refs.phaseActions.map((p) => (
                  <li key={`pa-${p.stageIndex}`}>
                    {`Phase “${p.stageLabel}” completion action (set status)`}
                  </li>
                ))}
                {refs.acceptanceGates.map((gate, i) => (
                  <li key={`g-${gate.index}`}>
                    {`Policy acceptance gate: ${gateNames[i]}`}
                  </li>
                ))}
              </ul>
            </div>

            <fieldset className="grid min-w-0 gap-2">
              <legend className="text-sm font-medium text-ink">How should these references be handled?</legend>
              <div
                className={cn(
                  "flex min-h-11 items-start gap-3 rounded-[var(--radius-control)] border p-3 text-sm transition-colors focus-within:ring-2 focus-within:ring-action",
                  mode === "remap" ? "border-action bg-action-soft" : "border-line bg-surface",
                  !canRemap && "opacity-60",
                )}
              >
                <input
                  id={`${baseId}-remap`}
                  type="radio"
                  name={`${baseId}-mode`}
                  value="remap"
                  checked={mode === "remap"}
                  disabled={!canRemap}
                  onChange={() => setMode("remap")}
                  className="mt-0.5 size-5 shrink-0 cursor-pointer accent-[var(--color-action)] disabled:cursor-not-allowed"
                />
                <div className="min-w-0 flex-1">
                  <label htmlFor={`${baseId}-remap`} className="block cursor-pointer font-medium text-ink">
                    Remap references to another status
                  </label>
                  <p className="mt-0.5 text-sm text-muted">
                    {refs.isSoleInitial
                      ? "Moves all references to the chosen status and sets it as the workflow's Start status."
                      : "Moves transitions, phase memberships, phase actions, and policy gates to the chosen status."}
                  </p>
                </div>
              </div>

              <div
                className={cn(
                  "flex min-h-11 items-start gap-3 rounded-[var(--radius-control)] border p-3 text-sm transition-colors focus-within:ring-2 focus-within:ring-action",
                  mode === "remove" ? "border-action bg-action-soft" : "border-line bg-surface",
                  refs.requiresReplacement && "opacity-60",
                )}
              >
                <input
                  id={`${baseId}-remove`}
                  type="radio"
                  name={`${baseId}-mode`}
                  value="remove"
                  checked={mode === "remove"}
                  disabled={refs.requiresReplacement}
                  onChange={() => setMode("remove")}
                  className="mt-0.5 size-5 shrink-0 cursor-pointer accent-[var(--color-action)] disabled:cursor-not-allowed"
                />
                <div className="min-w-0 flex-1">
                  <label htmlFor={`${baseId}-remove`} className="block cursor-pointer font-medium text-ink">
                    Remove all references
                  </label>
                  <p className="mt-0.5 text-sm text-muted">
                    {refs.requiresReplacement
                      ? "Unavailable because removing this status without a replacement would leave the workflow without a Start status or leave a phase empty."
                      : "Deletes referencing transitions, clears phase status references, and deletes referencing policy acceptance gates."}
                  </p>
                </div>
              </div>
            </fieldset>

            {mode === "remap" ? (
              canRemap ? (
                <Field label="Replacement status" required hint={replacementHint}>
                  <Select
                    value={replacementKey}
                    options={replacements.map((state) => ({
                      value: state.key,
                      label: `${state.label.trim() || state.key} (${state.key})`,
                    }))}
                    onChange={(event) => setReplacementKey(event.target.value)}
                  />
                </Field>
              ) : (
                <Callout tone="warning">{noReplacementMessage}</Callout>
              )
            ) : null}

            {mode === "remove" && gateNames.length > 0 ? (
              <Callout tone="warning">
                {`Removing all references will delete ${gateNames.length === 1 ? "this policy acceptance gate" : "these policy acceptance gates"} from the draft: ${gateNames.join(", ")}.`}
              </Callout>
            ) : null}
          </>
        )}
      </div>
      ) : null}
    </Dialog>
  );
}
