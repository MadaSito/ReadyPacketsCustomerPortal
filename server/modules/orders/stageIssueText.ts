/**
 * Increment 27 (S27-2, lead's ruling): plain sentences for schema issues on draft phases.
 *
 * The validation library's own wording ("Too small: expected array to have >=1 items", "Invalid input") never reaches
 * an issue message. Each issue on a phase names the phase by its 1-based position and, when it has a usable label,
 * that label ("Phase 3 (Review): choose at least one status."). Messages written by our own refinements (code
 * `custom`) are kept and only prefixed. Anything unmapped gets a plain generic sentence with the phase number.
 * The code (`STAGE_FIELD_INVALID` or the refinement's named code) and the path stay as they were.
 *
 * Rendered as plain text. A label inside a message is capped at STAGE_ISSUE_LABEL_MAX graphemes and dropped when it
 * fails the shared plain-text check (control characters, bidirectional override or isolate characters, markup); see
 * `phaseLabelForMessage` in shared/workflowStages.ts. A refinement message that is empty or the library default
 * ("Invalid input") is treated as missing and mapped by field like any other issue (N-27bp).
 */
import type { z } from "zod";
import {
  MAX_STAGE_STATUSES,
  MAX_STAGE_TEMPLATE_QUESTIONS,
  MAX_STAGES,
  STAGE_KEY_MAX,
  STAGE_KEY_MIN,
  STAGE_LABEL_MAX,
  STAGE_WEIGHT_MAX,
  STAGE_WEIGHT_MIN,
  phaseIssueText,
} from "../../../shared/workflowStages.js";

// N-27bn: the label check and the phase name live in shared/workflowStages.ts so every phase message uses one voice.
export { STAGE_ISSUE_LABEL_MAX, phaseLabelForMessage, phaseName } from "../../../shared/workflowStages.js";

type Issue = z.core.$ZodIssue;

/** N-27bp: the library's default wording for a refinement; treated like a missing message. */
const LIBRARY_DEFAULT_MESSAGE = /^invalid input\.?$/iu;

const GOVERNANCE_FIELDS: Readonly<Record<string, string>> = {
  documentCount: "the number of documents",
  documentMaxBytes: "the largest document size",
  audioCount: "the number of audio files",
  audioMaxBytes: "the largest audio file size",
  recordingMaxSeconds: "the longest recording",
  totalAudioMaxSeconds: "the total audio length",
};

const FIELD_NAMES: Readonly<Record<string, string>> = {
  key: "key",
  customerLabel: "customer label",
  staffLabel: "staff label",
  statusKeys: "statuses",
  actions: "customer actions",
  governance: "upload limits",
  folders: "folders",
  fileSync: "file sync",
  acknowledgement: "acknowledgement",
  content: "content",
  decisionMessage: "decision message",
  questions: "questions",
  progression: "progression",
  adminTasks: "staff tasks",
  stageActions: "automatic actions",
  completesOn: "completion rule",
  weight: "weight",
  disabled: "disabled setting",
};

const sizeOf = (issue: Issue, side: "minimum" | "maximum"): number | null => {
  const value = (issue as unknown as Record<string, unknown>)[side];
  return typeof value === "number" || typeof value === "bigint" ? Number(value) : null;
};

/** The sentence after "Phase N (Label): ", always ending with a full stop. */
function phaseSentence(issue: Issue, rest: readonly PropertyKey[]): string {
  const [field, ...sub] = rest;
  const code = issue.code;
  if (code === "custom") {
    const own = issue.message.trim();
    if (own && !LIBRARY_DEFAULT_MESSAGE.test(own)) return own;
  }
  if (code === "unrecognized_keys") return "remove settings the designer does not know.";
  switch (field) {
    case "statusKeys":
      if (typeof sub[0] === "number") return `status ${sub[0] + 1} has an invalid key.`;
      if (code === "too_small") return "choose at least one status.";
      if (code === "too_big") return `choose at most ${MAX_STAGE_STATUSES} statuses.`;
      return "choose the statuses that belong to it.";
    case "key":
      if (code === "too_small" || code === "too_big") return `use a key of ${STAGE_KEY_MIN} to ${STAGE_KEY_MAX} characters.`;
      if (code === "invalid_format") return "start its key with a lowercase letter and use only lowercase letters, digits and underscores.";
      return "give it a key.";
    case "customerLabel":
    case "staffLabel": {
      const name = FIELD_NAMES[field];
      if (code === "too_big") return `use at most ${STAGE_LABEL_MAX} characters for its ${name}.`;
      return `enter a ${name}.`;
    }
    case "questions": {
      if (typeof sub[0] !== "number") {
        if (code === "too_big") return `use at most ${MAX_STAGE_TEMPLATE_QUESTIONS} questions.`;
        return "list its questions.";
      }
      const n = sub[0] + 1;
      if (sub[1] === "key") return `question ${n} needs a key of lowercase letters, digits, underscores or hyphens (up to 48 characters).`;
      if (sub[1] === "prompt") return `question ${n} needs a plain-text prompt.`;
      if (sub[1] === "required") return `question ${n}: choose whether it is required.`;
      return `question ${n} has a setting that is not valid.`;
    }
    case "governance": {
      const what = typeof sub[0] === "string" ? GOVERNANCE_FIELDS[sub[0]] : undefined;
      if (!what) return "check its upload limits.";
      const min = sizeOf(issue, "minimum");
      const max = sizeOf(issue, "maximum");
      if (code === "too_small" && min !== null) return `${what} must be at least ${min.toLocaleString("en-US")}, or empty for the platform limit.`;
      if (code === "too_big" && max !== null) return `${what} must be at most ${max.toLocaleString("en-US")}, or empty for the platform limit.`;
      return `${what} must be a whole number, or empty for the platform limit.`;
    }
    case "weight":
      // N-27bo: the schema bounds (STAGE_WEIGHT_MIN to STAGE_WEIGHT_MAX), whichever side was crossed.
      return `use a whole-number weight from ${STAGE_WEIGHT_MIN} to ${STAGE_WEIGHT_MAX}.`;
    case "progression":
    case "completesOn":
    case "adminTasks":
      return `choose one of the listed options for its ${FIELD_NAMES[field]}.`;
    default: {
      const name = typeof field === "string" ? FIELD_NAMES[field] : undefined;
      return name ? `check its ${name}.` : "check this phase's settings.";
    }
  }
}

/** Ends the sentence with a full stop when it has none. */
const sentence = (text: string) => (/[.!?]$/u.test(text) ? text : `${text}.`);

/**
 * The plain message for one schema issue of `definition.stages` (path relative to the stages array).
 * `rawStages` is the unparsed array, used only to name the phase.
 */
export function stageIssueMessage(issue: Issue, rawStages: readonly unknown[]): string {
  const [first, ...rest] = issue.path;
  if (typeof first !== "number") {
    if (issue.code === "too_small") return "Add at least one phase, or remove phases to keep the classic status workflow.";
    if (issue.code === "too_big") return `Use at most ${MAX_STAGES} phases.`;
    return "Check the list of phases.";
  }
  // N-27cd: the same prefix and capitalisation as every other phase issue.
  return phaseIssueText(first, rawStages[first], sentence(phaseSentence(issue, rest)));
}
