/**
 * Increment 27 (N-27ck, N-27co, N-27cp): shared focus-target resolver for Studio
 * validation and publish-refusal `Show` actions.
 *
 * Resolution order:
 * 1. Exact field by `id` (`issueFieldId`) or `data-issue-path` (fieldsets keep first-checkbox;
 *    tagged `DIV`/`SECTION` containers resolve only to safe text-entry fields, never buttons,
 *    switches, checkboxes, or links).
 * 2. Safe `[aria-invalid="true"]` inside the active `[role="tabpanel"]`.
 * 3. First enabled text-entry field (`input` excluding checkbox/radio/button/submit/reset/hidden,
 *    `textarea`, `select`) inside the active `[role="tabpanel"]`.
 * 4. The active `[role="tabpanel"]` heading (`h1..h4[tabindex="-1"]`).
 */
import { issueFieldId } from "../model";

const TEXT_ENTRY_SELECTOR =
  'input:not([disabled]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])';

const PANEL_HEADING_SELECTOR =
  'h1[tabindex="-1"], h2[tabindex="-1"], h3[tabindex="-1"], h4[tabindex="-1"]';

function isDisallowedFallbackTarget(el: HTMLElement): boolean {
  const tag = el.tagName;
  if (tag === "BUTTON" || tag === "A") return true;
  const role = el.getAttribute("role");
  if (role === "button" || role === "switch" || role === "checkbox" || role === "radio" || role === "link") return true;
  if (tag === "INPUT") {
    const type = (el.getAttribute("type") ?? "text").toLowerCase();
    if (type === "checkbox" || type === "radio" || type === "button" || type === "submit" || type === "reset") {
      return true;
    }
  }
  return false;
}

function firstSafeInvalidIn(container: HTMLElement | null): HTMLElement | null {
  if (!container) return null;
  const candidates = Array.from(container.querySelectorAll<HTMLElement>('[aria-invalid="true"]'));
  return candidates.find((el) => !el.hasAttribute("disabled") && !isDisallowedFallbackTarget(el)) ?? null;
}

function firstTextEntryIn(container: HTMLElement | null): HTMLElement | null {
  return container?.querySelector<HTMLElement>(TEXT_ENTRY_SELECTOR) ?? null;
}

function resolveTaggedContainer(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  if (el.tagName === "FIELDSET") {
    return el.hasAttribute("tabindex") ? el : null;
  }
  if (el.tagName === "DIV" || el.tagName === "SECTION") {
    const fileSyncTargets = el.querySelector<HTMLElement>("[data-rp-file-sync-targets]");
    const scope = fileSyncTargets ?? el;
    return firstSafeInvalidIn(scope) ?? firstTextEntryIn(scope);
  }
  return isDisallowedFallbackTarget(el) ? null : el;
}

export function findTaggedIssueElement(issuePath: string): HTMLElement | null {
  if (!issuePath) return null;
  const tagged = Array.from(document.querySelectorAll<HTMLElement>("[data-issue-path]"));
  return (
    tagged.find((el) => el.getAttribute("data-issue-path") === issuePath) ??
    tagged.find((el) => {
      const p = el.getAttribute("data-issue-path");
      return Boolean(p && p !== "stages" && issuePath.startsWith(`${p}.`));
    }) ??
    null
  );
}

export function resolveStudioIssueFocusTarget(
  issuePath: string,
  options?: {
    fallbackMessage?: string;
    includeWizardFallbacks?: boolean;
    allowStudioPanelFallback?: boolean;
  },
): HTMLElement | null {
  const byId = issuePath ? document.getElementById(issueFieldId(issuePath)) : null;
  const byDataRaw = findTaggedIssueElement(issuePath);
  const exact = byId ?? resolveTaggedContainer(byDataRaw);
  if (exact?.isConnected) return exact;

  if (options?.includeWizardFallbacks) {
    if (options.fallbackMessage) {
      const byMessage =
        Array.from(document.querySelectorAll<HTMLElement>('[aria-invalid="true"]')).find(
          (element) =>
            !isDisallowedFallbackTarget(element) &&
            (element.getAttribute("aria-describedby") ?? "")
              .split(" ")
              .some((id) => id && document.getElementById(id)?.textContent?.includes(options.fallbackMessage!)),
        ) ?? null;
      if (byMessage?.isConnected) return byMessage;
    }
    const stepProblems = document.getElementById("wf-step-problems");
    if (stepProblems?.isConnected) return stepProblems;
    const reviewProblems = document.getElementById("wf-review-problems");
    if (reviewProblems?.isConnected) return reviewProblems;
    const wizardHeading =
      document.getElementById("wf-wizard-root")?.querySelector<HTMLElement>('h2[tabindex="-1"]') ?? null;
    if (wizardHeading?.isConnected) return wizardHeading;
  }

  if (options?.allowStudioPanelFallback === false) return null;

  const studioRoot = document.getElementById("studio-phase-settings");
  const activePanel = studioRoot?.querySelector<HTMLElement>('[role="tabpanel"]') ?? null;
  if (!activePanel?.isConnected) {
    const phasesHeading = document.getElementById("studio-phases-heading");
    return phasesHeading?.isConnected ? phasesHeading : null;
  }

  const panelHeading = activePanel.querySelector<HTMLElement>(PANEL_HEADING_SELECTOR);
  const fallback = firstSafeInvalidIn(activePanel) ?? firstTextEntryIn(activePanel) ?? panelHeading;
  return fallback?.isConnected ? fallback : null;
}

export function focusIssueTarget(target: HTMLElement | null): boolean {
  if (!target?.isConnected) return false;
  target.scrollIntoView?.({
    block: "center",
    behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
  });
  target.focus({ preventScroll: true });
  return target.isConnected && document.activeElement === target;
}
