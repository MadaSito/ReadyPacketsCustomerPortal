/**
 * Increment 12 D6 — Pure state, canvas graph, ordering, rule-hint, and validation helpers
 * for the `/admin/onboarding` Welcome Wizard builder.
 *
 * Owner: recovery ops maintainer (`client/src/features/onboarding/admin/model.ts`).
 */
import {
  BLANK_ONBOARDING_DRAFT,
  ONBOARDING_MAX_AUTOMATION_STEPS,
  ONBOARDING_MAX_HIGHLIGHTS,
  ONBOARDING_MAX_STEPS,
  ONBOARDING_STEP_KEY_PATTERN,
  countVisibleSteps,
  pruneOnboardingLayout,
  validateOnboardingDraft,
  type OnboardingAudience,
  type OnboardingCanvasLayout,
  type OnboardingDeclineAction,
  type OnboardingDraftDefinition,
  type OnboardingDraftStep,
  type OnboardingIssue,
  type OnboardingPolicyOption,
  type OnboardingSignatureMode,
  type OnboardingStepType,
} from "@shared/onboardingWizard";
import { type FlowEdge, type FlowNode, type FlowTone } from "@/ui";

const FLOW_GRID = 20;
function snap(value: number): number {
  return Math.round(value / FLOW_GRID) * FLOW_GRID;
}

export const START_NODE_ID = "__start__" as const;
export const ADD_STEP_NODE_ID = "__add_step__" as const;
export const END_NODE_ID = "__end__" as const;

export const ORDER_BEFORE_MFA_RULE_MESSAGE =
  "Only information slides may appear before the two-step verification step.";

export const PRE_MFA_PLAIN_LINKS_HINT =
  "This slide is shown before two-step verification is set up, so links appear as plain text. Customers who already have two-step verification see it right after they sign in.";

export interface StepTypeMeta {
  type: OnboardingStepType;
  label: string;
  shortTag: string;
  tone: FlowTone;
  description: string;
}

export const STEP_TYPE_META: Readonly<Record<OnboardingStepType, StepTypeMeta>> = {
  info: {
    type: "info",
    label: "Information slide",
    shortTag: "Slide",
    tone: "info",
    description:
      "Show a welcome message with up to 6 bullet highlights and a continue button. Links must start with https:.",
  },
  mfa: {
    type: "mfa",
    label: "Two-step verification",
    shortTag: "Security",
    tone: "warning",
    description:
      "Guide customers through setting up an authenticator app and saving recovery codes. At most one step.",
  },
  policy: {
    type: "policy",
    label: "Policy",
    shortTag: "Policy",
    tone: "neutral",
    description:
      "Ask customers to read and accept a published policy from the Policy Centre.",
  },
  custom_acceptance: {
    type: "custom_acceptance",
    label: "Custom acceptance",
    shortTag: "Custom policy",
    tone: "neutral",
    description:
      "Ask customers to accept a welcome-only custom policy created here or managed in the Policy Centre.",
  },
  automation: {
    type: "automation",
    label: "Automation",
    shortTag: "Automation",
    tone: "success",
    description:
      "Run 1 to 5 Automation Centre actions in the background without showing an extra screen.",
  },
};

export const STEP_PALETTE_ORDER: readonly OnboardingStepType[] = [
  "info",
  "mfa",
  "policy",
  "custom_acceptance",
  "automation",
];

export const AUDIENCE_OPTIONS: readonly {
  value: OnboardingAudience;
  label: string;
  description: string;
}[] = [
  {
    value: "all_customers",
    label: "All customers",
    description:
      "Every customer who has not completed the required version is asked at their next sign-in.",
  },
  {
    value: "new_customers",
    label: "New customers",
    description:
      "Only customer accounts created after the wizard was first turned on are asked.",
  },
];

export const SIGNATURE_MODE_OPTIONS: readonly {
  value: OnboardingSignatureMode;
  label: string;
  description: string;
}[] = [
  {
    value: "checkbox",
    label: "Tick a box",
    description: "Customers read to the end and tick the agreement box.",
  },
  {
    value: "typed_name",
    label: "Type their full name",
    description: "Customers read to the end, tick the box, and type the full name on their account.",
  },
];

export const DECLINE_ACTION_OPTIONS: readonly {
  value: OnboardingDeclineAction;
  label: string;
  description: string;
}[] = [
  {
    value: "end_session",
    label: "End the session",
    description:
      "Records the decline and signs the customer out on this device. At their next sign-in they resume at this policy.",
  },
  {
    value: "stay",
    label: "Stay",
    description:
      "Records the decline and keeps the customer on this policy screen until they accept or sign out.",
  },
];

/* ----------------------------------------------------- step keys & factories */

function sanitizeKeyStem(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  const stem = cleaned.length >= 2 ? cleaned.slice(0, 38) : fallback;
  return /^[a-z]/.test(stem) ? stem : `${fallback}_${stem}`.slice(0, 38);
}

export function nextUniqueStepKey(
  prefix: string,
  existingSteps: readonly { key: string }[],
): string {
  const taken = new Set(existingSteps.map((s) => s.key.trim().toLowerCase()).filter(Boolean));
  const stem = sanitizeKeyStem(prefix, "step");
  if (ONBOARDING_STEP_KEY_PATTERN.test(stem) && !taken.has(stem)) {
    return stem;
  }
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${stem}_${i}`.slice(0, 48);
    if (ONBOARDING_STEP_KEY_PATTERN.test(candidate) && !taken.has(candidate)) {
      return candidate;
    }
  }
  return `step_${existingSteps.length + 1}`;
}

export function createDraftStep(
  type: OnboardingStepType,
  existingSteps: readonly OnboardingDraftStep[],
  seed?: {
    policyPublicId?: string;
    slug?: string;
    requiresTypedSignature?: boolean;
    title?: string;
  },
): OnboardingDraftStep {
  switch (type) {
    case "info": {
      const slideNumber = existingSteps.filter((s) => s.type === "info").length + 1;
      return {
        key: nextUniqueStepKey(`slide_${slideNumber}`, existingSteps),
        type: "info",
        title: seed?.title ?? (slideNumber === 1 ? "Welcome aboard" : `Information slide ${slideNumber}`),
        body: "",
        highlights: [],
        buttonLabel: "Continue",
      };
    }
    case "mfa":
      return {
        key: nextUniqueStepKey("mfa_setup", existingSteps),
        type: "mfa",
        intro: "Protect your account with a verification code from your authenticator app.",
      };
    case "policy":
      return {
        key: nextUniqueStepKey(
          seed?.slug ? `policy_${seed.slug}` : "policy_step",
          existingSteps,
        ),
        type: "policy",
        policyPublicId: seed?.policyPublicId ?? "",
        signatureMode: seed?.requiresTypedSignature ? "typed_name" : "checkbox",
        onDecline: "end_session",
      };
    case "custom_acceptance":
      return {
        key: nextUniqueStepKey(
          seed?.slug ? `custom_${seed.slug}` : "custom_acceptance",
          existingSteps,
        ),
        type: "custom_acceptance",
        policyPublicId: seed?.policyPublicId ?? "",
        signatureMode: seed?.requiresTypedSignature ? "typed_name" : "checkbox",
        onDecline: "end_session",
      };
    case "automation": {
      const autoNumber = existingSteps.filter((s) => s.type === "automation").length + 1;
      return {
        key: nextUniqueStepKey(`automation_${autoNumber}`, existingSteps),
        type: "automation",
        label: `Automation ${autoNumber}`,
        actions: [],
      };
    }
  }
}

/* ------------------------------------------- palette availability & ordering */

export interface StepPaletteOptionState {
  type: OnboardingStepType;
  meta: StepTypeMeta;
  disabled: boolean;
  disabledReason: string | null;
}

export function findMfaStepIndex(steps: readonly { type: OnboardingStepType }[]): number {
  return steps.findIndex((step) => step.type === "mfa");
}

/**
 * Default insertion index when adding a step from the palette:
 * - For `mfa`, inserts right after any leading `info` steps so adding two-step verification
 *   to an existing draft does not place policy/automation steps ahead of `mfa` by accident.
 * - For all other step types, appends at the end (or after `afterStepKey` when provided, unless
 *   doing so would place a non-info step before `mfa`, in which case it places right after `mfa`).
 */
export function resolveSafeInsertionIndex(
  steps: readonly OnboardingDraftStep[],
  newType: OnboardingStepType,
  afterStepKey?: string | null,
): number {
  const mfaIndex = findMfaStepIndex(steps);

  if (newType === "mfa") {
    let leadingInfoEnd = 0;
    while (leadingInfoEnd < steps.length && steps[leadingInfoEnd]?.type === "info") {
      leadingInfoEnd += 1;
    }
    return leadingInfoEnd;
  }

  let targetIndex = steps.length;
  if (afterStepKey) {
    const idx = steps.findIndex((s) => s.key === afterStepKey);
    if (idx >= 0) targetIndex = idx + 1;
  }

  if (newType !== "info" && mfaIndex >= 0 && targetIndex <= mfaIndex) {
    return mfaIndex + 1;
  }
  return targetIndex;
}

export function stepPaletteAvailability(
  definition: OnboardingDraftDefinition,
  opts?: { insertIndex?: number | undefined },
): StepPaletteOptionState[] {
  const total = definition.steps.length;
  const mfaIndex = findMfaStepIndex(definition.steps);
  const mfaCount = definition.steps.filter((s) => s.type === "mfa").length;
  const automationCount = definition.steps.filter((s) => s.type === "automation").length;

  return STEP_PALETTE_ORDER.map((type) => {
    const meta = STEP_TYPE_META[type];
    if (total >= ONBOARDING_MAX_STEPS) {
      return {
        type,
        meta,
        disabled: true,
        disabledReason: `Maximum of ${ONBOARDING_MAX_STEPS} steps reached.`,
      };
    }
    if (type === "mfa" && mfaCount >= 1) {
      return {
        type,
        meta,
        disabled: true,
        disabledReason: "At most one two-step verification step may be added.",
      };
    }
    if (type === "automation" && automationCount >= ONBOARDING_MAX_AUTOMATION_STEPS) {
      return {
        type,
        meta,
        disabled: true,
        disabledReason: `At most ${ONBOARDING_MAX_AUTOMATION_STEPS} automation steps may be added.`,
      };
    }
    if (
      opts?.insertIndex !== undefined &&
      type !== "info" &&
      mfaIndex >= 0 &&
      opts.insertIndex <= mfaIndex
    ) {
      return {
        type,
        meta,
        disabled: true,
        disabledReason: ORDER_BEFORE_MFA_RULE_MESSAGE,
      };
    }
    return {
      type,
      meta,
      disabled: false,
      disabledReason: null,
    };
  });
}

/* ----------------------------------------------------- immutable draft edits */

export function insertStepAt(
  definition: OnboardingDraftDefinition,
  step: OnboardingDraftStep,
  index?: number,
): OnboardingDraftDefinition {
  if (definition.steps.length >= ONBOARDING_MAX_STEPS) return definition;
  const clamped =
    index === undefined ? definition.steps.length : Math.max(0, Math.min(definition.steps.length, index));
  const nextSteps = [...definition.steps];
  nextSteps.splice(clamped, 0, step);
  return { ...definition, steps: nextSteps };
}

/**
 * Multi-tick Policy Centre picker helper: adds one `policy` step per ticked choice in order,
 * stopping cleanly at `ONBOARDING_MAX_STEPS`. Returns the updated definition and the newly added keys.
 */
export function insertPolicySteps(
  definition: OnboardingDraftDefinition,
  choices: readonly Pick<
    OnboardingPolicyOption,
    "policyPublicId" | "slug" | "requiresTypedSignature"
  >[],
  afterStepKey?: string | null,
): { definition: OnboardingDraftDefinition; addedKeys: string[]; skippedForCap: number } {
  let next = definition;
  const addedKeys: string[] = [];
  let skippedForCap = 0;
  let insertAt = resolveSafeInsertionIndex(next.steps, "policy", afterStepKey);

  for (const choice of choices) {
    if (next.steps.length >= ONBOARDING_MAX_STEPS) {
      skippedForCap += 1;
      continue;
    }
    const step = createDraftStep("policy", next.steps, {
      policyPublicId: choice.policyPublicId,
      slug: choice.slug,
      requiresTypedSignature: choice.requiresTypedSignature,
    });
    next = insertStepAt(next, step, insertAt);
    addedKeys.push(step.key);
    insertAt += 1;
  }

  return { definition: next, addedKeys, skippedForCap };
}

export function moveStep(
  definition: OnboardingDraftDefinition,
  fromIndex: number,
  toIndex: number,
): OnboardingDraftDefinition {
  if (
    fromIndex < 0 ||
    fromIndex >= definition.steps.length ||
    toIndex < 0 ||
    toIndex >= definition.steps.length ||
    fromIndex === toIndex
  ) {
    return definition;
  }
  const nextSteps = [...definition.steps];
  const [moved] = nextSteps.splice(fromIndex, 1);
  if (!moved) return definition;
  nextSteps.splice(toIndex, 0, moved);
  return { ...definition, steps: nextSteps };
}

export function moveStepByOffset(
  definition: OnboardingDraftDefinition,
  stepKey: string,
  offset: -1 | 1,
): OnboardingDraftDefinition {
  const idx = definition.steps.findIndex((s) => s.key === stepKey);
  if (idx < 0) return definition;
  return moveStep(definition, idx, idx + offset);
}

export function removeStep(
  definition: OnboardingDraftDefinition,
  layout: OnboardingCanvasLayout | null,
  stepKey: string,
): { definition: OnboardingDraftDefinition; layout: OnboardingCanvasLayout | null } {
  const nextDefinition: OnboardingDraftDefinition = {
    ...definition,
    steps: definition.steps.filter((s) => s.key !== stepKey),
  };
  return {
    definition: nextDefinition,
    layout: pruneOnboardingLayout(layout, nextDefinition),
  };
}

export function updateStep(
  definition: OnboardingDraftDefinition,
  stepKey: string,
  updater: (step: OnboardingDraftStep) => OnboardingDraftStep,
): OnboardingDraftDefinition {
  const idx = definition.steps.findIndex((s) => s.key === stepKey);
  if (idx < 0) return definition;
  const current = definition.steps[idx];
  if (!current) return definition;
  const updated = updater(current);
  const nextSteps = [...definition.steps];
  nextSteps[idx] = updated;
  return { ...definition, steps: nextSteps };
}

export function updateHighlightList(highlights: readonly string[], index: number, value: string): string[] {
  const next = [...highlights];
  if (index >= 0 && index < next.length) {
    next[index] = value;
  }
  return next;
}

export function appendHighlight(highlights: readonly string[]): string[] {
  if (highlights.length >= ONBOARDING_MAX_HIGHLIGHTS) return [...highlights];
  return [...highlights, "New highlight"];
}

export function removeHighlightAt(highlights: readonly string[], index: number): string[] {
  return highlights.filter((_, i) => i !== index);
}

/* ------------------------------------------- rule hints for individual steps */

export function isStepBeforeMfa(
  definition: OnboardingDraftDefinition,
  stepKey: string,
): boolean {
  const mfaIndex = findMfaStepIndex(definition.steps);
  if (mfaIndex <= 0) return false;
  const stepIndex = definition.steps.findIndex((s) => s.key === stepKey);
  return stepIndex >= 0 && stepIndex < mfaIndex;
}

/**
 * Checks whether moving `stepKey` by `offset` (`-1` up, `+1` down) would violate the
 * "only information slides before two-step verification" rule, so the UI can show a proactive
 * rule hint while still keeping keyboard reordering predictable.
 */
export function moveOrderRuleHint(
  definition: OnboardingDraftDefinition,
  stepKey: string,
  offset: -1 | 1,
): string | null {
  const idx = definition.steps.findIndex((s) => s.key === stepKey);
  if (idx < 0) return null;
  const candidate = moveStep(definition, idx, idx + offset);
  const mfaIndex = findMfaStepIndex(candidate.steps);
  if (mfaIndex <= 0) return null;
  for (let i = 0; i < mfaIndex; i += 1) {
    const step = candidate.steps[i];
    if (step && step.type !== "info") {
      return ORDER_BEFORE_MFA_RULE_MESSAGE;
    }
  }
  return null;
}

export function stepDisplayTitle(
  step: OnboardingDraftStep,
  index: number,
  policyById?: ReadonlyMap<string, OnboardingPolicyOption>,
): string {
  switch (step.type) {
    case "info":
      return step.title.trim() || `Information slide ${index + 1}`;
    case "mfa":
      return "Two-step verification";
    case "policy": {
      const found = policyById?.get(step.policyPublicId.trim());
      return found ? found.title : "Choose a policy";
    }
    case "custom_acceptance": {
      const found = policyById?.get(step.policyPublicId.trim());
      return found ? found.title : "Choose or create custom acceptance";
    }
    case "automation":
      return step.label?.trim() || `Automation ${index + 1}`;
  }
}

export function stepDisplaySublabel(
  step: OnboardingDraftStep,
  definition: OnboardingDraftDefinition,
  policyById?: ReadonlyMap<string, OnboardingPolicyOption>,
): string {
  switch (step.type) {
    case "info": {
      const beforeMfa = isStepBeforeMfa(definition, step.key);
      const buttonText = step.buttonLabel.trim() || "Continue";
      return beforeMfa
        ? `Plain-text links before MFA · Button: ${buttonText}`
        : `Button: ${buttonText}`;
    }
    case "mfa":
      return "Authenticator app + recovery codes";
    case "policy":
    case "custom_acceptance": {
      const found = policyById?.get(step.policyPublicId.trim());
      const effectiveMode: OnboardingSignatureMode =
        found?.requiresTypedSignature || step.signatureMode === "typed_name"
          ? "typed_name"
          : "checkbox";
      const sigLabel = effectiveMode === "typed_name" ? "Type full name" : "Tick a box";
      const declineLabel = step.onDecline === "stay" ? "Stay on screen" : "End session";
      const versionPart = found?.publishedVersion
        ? `v${found.publishedVersion.versionLabel} · `
        : "";
      return `${versionPart}${sigLabel} · Decline: ${declineLabel}`;
    }
    case "automation": {
      const count = step.actions.length;
      return count === 0
        ? "No actions yet · Background"
        : `${count} action${count === 1 ? "" : "s"} · Background`;
    }
  }
}

/* ----------------------------------------------------- canvas layout & graph */

const CANVAS_COL_SPACING = 300;
const CANVAS_BASE_Y = 120;

function clampCanvasCoordinate(value: number): number {
  return Math.max(-10_000, Math.min(10_000, snap(value)));
}

export function moveCanvasNode(
  layout: OnboardingCanvasLayout | null,
  nodeId: string,
  x: number,
  y: number,
): OnboardingCanvasLayout {
  if (nodeId === ADD_STEP_NODE_ID) {
    return layout ?? { nodes: [] };
  }
  const existing = layout?.nodes ?? [];
  const nextPos = {
    key: nodeId,
    x: clampCanvasCoordinate(x),
    y: clampCanvasCoordinate(y),
  };
  const idx = existing.findIndex((n) => n.key === nodeId);
  if (idx >= 0) {
    const copy = [...existing];
    copy[idx] = nextPos;
    return { nodes: copy };
  }
  return { nodes: [...existing, nextPos] };
}

export function applyArrangedCanvasPositions(
  positions: Readonly<Record<string, { x: number; y: number }>>,
): OnboardingCanvasLayout {
  const nodes = Object.entries(positions)
    .filter(([key]) => key !== ADD_STEP_NODE_ID)
    .map(([key, pos]) => ({
      key,
      x: clampCanvasCoordinate(pos.x),
      y: clampCanvasCoordinate(pos.y),
    }));
  return { nodes };
}

export function toOnboardingFlowGraph(
  definition: OnboardingDraftDefinition,
  layout: OnboardingCanvasLayout | null,
  opts?: {
    policyById?: ReadonlyMap<string, OnboardingPolicyOption>;
    issues?: readonly OnboardingIssue[];
  },
): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const savedCoords = new Map<string, { x: number; y: number }>();
  for (const node of layout?.nodes ?? []) {
    savedCoords.set(node.key, { x: node.x, y: node.y });
  }
  const coordsAt = (key: string, column: number) =>
    savedCoords.get(key) ?? { x: snap(column * CANVAS_COL_SPACING), y: snap(CANVAS_BASE_Y) };

  if (definition.steps.length === 0) {
    const startPos = coordsAt(START_NODE_ID, 0);
    const addPos = { x: snap(CANVAS_COL_SPACING), y: snap(CANVAS_BASE_Y) };
    const endPos = coordsAt(END_NODE_ID, 2);
    return {
      nodes: [
        {
          id: START_NODE_ID,
          kind: "Start",
          label: "Start",
          sublabel: "Customer signs in",
          tone: "neutral",
          x: startPos.x,
          y: startPos.y,
        },
        {
          id: ADD_STEP_NODE_ID,
          kind: "Blank canvas",
          label: "+ Add step",
          sublabel: "Add your first step",
          tone: "info",
          x: addPos.x,
          y: addPos.y,
        },
        {
          id: END_NODE_ID,
          kind: "Finish",
          label: "Enter portal",
          sublabel: "Customer enters the portal",
          tone: "success",
          x: endPos.x,
          y: endPos.y,
        },
      ],
      edges: [
        { id: "edge-start-add", from: START_NODE_ID, to: ADD_STEP_NODE_ID },
        { id: "edge-add-end", from: ADD_STEP_NODE_ID, to: END_NODE_ID },
      ],
    };
  }

  const stepToneByIndex = new Map<number, FlowTone>();
  for (const issue of opts?.issues ?? []) {
    const match = /^steps\.(\d+)(?:\.|$)/.exec(issue.path);
    if (!match) continue;
    const idx = Number(match[1]);
    if (issue.severity === "error") {
      stepToneByIndex.set(idx, "danger");
    } else if (!stepToneByIndex.has(idx)) {
      stepToneByIndex.set(idx, "warning");
    }
  }

  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];

  const startPos = coordsAt(START_NODE_ID, 0);
  nodes.push({
    id: START_NODE_ID,
    kind: "Start",
    label: "Start",
    sublabel: "Customer signs in",
    tone: "neutral",
    x: startPos.x,
    y: startPos.y,
  });

  let previousId: string = START_NODE_ID;
  definition.steps.forEach((step, idx) => {
    const meta = STEP_TYPE_META[step.type];
    const pos = coordsAt(step.key, idx + 1);
    const issueTone = stepToneByIndex.get(idx);
    nodes.push({
      id: step.key,
      kind: `${idx + 1}. ${meta.shortTag}`,
      label: stepDisplayTitle(step, idx, opts?.policyById),
      sublabel: stepDisplaySublabel(step, definition, opts?.policyById),
      tone: issueTone ?? meta.tone,
      x: pos.x,
      y: pos.y,
    });
    edges.push({
      id: `edge-${previousId}-${step.key}`,
      from: previousId,
      to: step.key,
    });
    previousId = step.key;
  });

  const endPos = coordsAt(END_NODE_ID, definition.steps.length + 1);
  nodes.push({
    id: END_NODE_ID,
    kind: "Finish",
    label: "Enter portal",
    sublabel: "Customer enters the portal",
    tone: "success",
    x: endPos.x,
    y: endPos.y,
  });
  edges.push({
    id: `edge-${previousId}-${END_NODE_ID}`,
    from: previousId,
    to: END_NODE_ID,
  });

  return { nodes, edges };
}

/* ------------------------------------------- validation, issues & dirty check */

const SERVER_CROSS_MODULE_CODES = new Set<string>([
  "POLICY_UNAVAILABLE",
  "POLICY_KIND_MISMATCH",
  "AUTOMATION_ACTION_INVALID",
  "AUTOMATIONS_ENGINE_DISABLED",
]);

export function mergeOnboardingIssues(
  definition: OnboardingDraftDefinition,
  serverIssues: readonly OnboardingIssue[],
  opts?: {
    policyById?: ReadonlyMap<string, OnboardingPolicyOption>;
    automationsGloballyEnabled?: boolean;
  },
): OnboardingIssue[] {
  const local = validateOnboardingDraft(definition);
  const seen = new Set(local.map((i) => `${i.severity}:${i.code}:${i.path}:${i.message}`));
  const merged = [...local];

  const pushUnique = (issue: OnboardingIssue) => {
    const key = `${issue.severity}:${issue.code}:${issue.path}:${issue.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(issue);
  };

  // Client-side policy availability check when policyOptions have loaded.
  if (opts?.policyById) {
    definition.steps.forEach((step, idx) => {
      if (step.type !== "policy" && step.type !== "custom_acceptance") return;
      const pid = step.policyPublicId.trim();
      if (!pid) return;
      const choice = opts.policyById?.get(pid);
      if (!choice || !choice.active || !choice.publishedVersion) {
        pushUnique({
          severity: "error",
          code: "POLICY_UNAVAILABLE",
          path: `steps.${idx}.policyPublicId`,
          message: "The selected policy is not currently active and published in the Policy Centre.",
        });
      } else if (
        (step.type === "policy" && choice.kind !== "standard") ||
        (step.type === "custom_acceptance" && choice.kind !== "custom_acceptance")
      ) {
        pushUnique({
          severity: "error",
          code: "POLICY_KIND_MISMATCH",
          path: `steps.${idx}.policyPublicId`,
          message:
            step.type === "custom_acceptance"
              ? "Choose a custom acceptance policy for this step."
              : "Choose a standard Policy Centre policy for this step.",
        });
      }
    });
  }

  // Automation engine global switch warning when draft includes automation steps.
  const hasAutomationSteps = definition.steps.some((s) => s.type === "automation");
  if (hasAutomationSteps && opts?.automationsGloballyEnabled === false) {
    pushUnique({
      severity: "warning",
      code: "AUTOMATIONS_ENGINE_DISABLED",
      path: "steps",
      message:
        "Automations are turned off for the portal. Customers can still complete the wizard, and automation steps will be recorded as skipped until the engine is turned on.",
    });
  }

  // Carry forward server cross-module issues whose step index still matches.
  for (const issue of serverIssues) {
    if (!SERVER_CROSS_MODULE_CODES.has(issue.code)) continue;
    const match = /^steps\.(\d+)(?:\.|$)/.exec(issue.path);
    if (match) {
      const idx = Number(match[1]);
      if (idx < 0 || idx >= definition.steps.length) continue;
    }
    pushUnique(issue);
  }

  return merged;
}

export function errorIssuesOf(issues: readonly OnboardingIssue[]): OnboardingIssue[] {
  return issues.filter((issue) => issue.severity === "error");
}

/**
 * Normalises `ONBOARDING_DRAFT_INVALID` error details from `safeError(err)?.details` whether
 * `details.issues` is an array of `OnboardingIssue` objects or parallel `{ issues, issuePaths, issueCodes }` arrays.
 */
export function extractServerOnboardingIssues(details: unknown): OnboardingIssue[] | null {
  if (!details || typeof details !== "object") return null;
  const record = details as {
    issues?: unknown;
    issuePaths?: unknown;
    issueCodes?: unknown;
  };
  if (!Array.isArray(record.issues) || record.issues.length === 0) return null;
  const paths = Array.isArray(record.issuePaths) ? record.issuePaths : [];
  const codes = Array.isArray(record.issueCodes) ? record.issueCodes : [];
  return record.issues.map((entry, idx) => {
    if (entry && typeof entry === "object" && "message" in entry) {
      const obj = entry as Partial<OnboardingIssue>;
      return {
        severity: obj.severity === "warning" ? "warning" : "error",
        code: typeof obj.code === "string" ? obj.code : String(codes[idx] ?? "VALIDATION"),
        path: typeof obj.path === "string" ? obj.path : String(paths[idx] ?? ""),
        message: String(obj.message ?? ""),
      };
    }
    return {
      severity: "error",
      code: String(codes[idx] ?? "VALIDATION"),
      path: String(paths[idx] ?? ""),
      message: String(entry),
    };
  });
}

export function issuesForStepIndex(
  issues: readonly OnboardingIssue[],
  stepIndex: number,
): OnboardingIssue[] {
  const prefix = `steps.${stepIndex}`;
  return issues.filter((issue) => issue.path === prefix || issue.path.startsWith(`${prefix}.`));
}

export function fieldErrorForPath(
  issues: readonly OnboardingIssue[],
  path: string,
): string | undefined {
  return issues.find((issue) => issue.severity === "error" && issue.path === path)?.message;
}

/**
 * Extracts per-action error messages for `OnboardingStepActionsSlot` (`errors` prop)
 * from `steps.{stepIndex}.actions...` issues.
 */
export function automationSlotErrorsForStep(
  issues: readonly OnboardingIssue[],
  stepIndex: number,
): Record<string, string> {
  const prefix = `steps.${stepIndex}.actions`;
  const map: Record<string, string> = {};
  for (const issue of issues) {
    if (issue.severity !== "error") continue;
    if (issue.path === prefix) {
      map._root = issue.message;
    } else if (issue.path.startsWith(`${prefix}.`)) {
      const subKey = issue.path.slice(prefix.length + 1);
      if (subKey && !map[subKey]) {
        map[subKey] = issue.message;
      }
    }
  }
  return map;
}

export function onboardingPublishBlockers(input: {
  definition: OnboardingDraftDefinition;
  issues: readonly OnboardingIssue[];
  busy?: boolean;
}): string[] {
  const reasons: string[] = [];
  if (!input.definition.welcomeTitle.trim()) {
    reasons.push("Enter a welcome title.");
  }
  if (countVisibleSteps(input.definition.steps) === 0) {
    reasons.push("Add at least one step that customers see before publishing.");
  }
  const errorCount = errorIssuesOf(input.issues).length;
  if (errorCount > 0 && reasons.length === 0) {
    reasons.push(
      `Fix ${errorCount} problem${errorCount === 1 ? "" : "s"} in the draft before publishing.`,
    );
  }
  if (input.busy) {
    reasons.push("Wait until saving finishes.");
  }
  return reasons;
}

export function isDraftDirty(
  currentDef: OnboardingDraftDefinition,
  currentLayout: OnboardingCanvasLayout | null,
  savedDef: OnboardingDraftDefinition,
  savedLayout: OnboardingCanvasLayout | null,
): boolean {
  if (JSON.stringify(currentDef) !== JSON.stringify(savedDef)) return true;
  const normCurrent = pruneOnboardingLayout(currentLayout, currentDef);
  const normSaved = pruneOnboardingLayout(savedLayout, savedDef);
  return JSON.stringify(normCurrent?.nodes ?? []) !== JSON.stringify(normSaved?.nodes ?? []);
}

export function emptyOnboardingDraft(): OnboardingDraftDefinition {
  return {
    welcomeTitle: BLANK_ONBOARDING_DRAFT.welcomeTitle,
    audience: BLANK_ONBOARDING_DRAFT.audience,
    steps: [],
  };
}
