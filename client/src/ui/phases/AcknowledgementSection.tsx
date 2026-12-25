/**
 * Increment 10 (D2.4): "Customer submission acknowledgement" region of the phase form. Owner: UI foundation maintainer.
 *
 * Acknowledgement policy (None / Optional / Required); when not None, what the customer acknowledges (a note, a
 * policy from the policy centre, or both), the policy select (published customer-facing policies), how the
 * customer signs, and the note with its 2,000-character counter. Controlled: reports a whole acknowledgement
 * value. Fields that do not apply are removed, never sent: `source`, `policyPublicId` and `signatureMode` stay
 * absent for "A note you write" (today's behaviour), and "Tick a box" is the absent default signature.
 *
 * Policy data: `policies` from the host, else the policy block reads the public
 * `compliance.policies.listPublished` query (available = present in that list).
 */
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Info } from "lucide-react";
import {
  STAGE_ACK_MESSAGE_MAX,
  stageAckSource,
  type StageAckSignature,
  type StageAckSource,
  type WorkflowStage,
} from "@shared/workflowStages";
import { useTRPC } from "@/lib/trpc";
import { Field, RadioGroup, Select, Textarea } from "../Field";
import type { PhaseAckPolicyData, PhaseAckPolicyOption } from "./model";

type Ack = WorkflowStage["acknowledgement"];
type AckLevel = Ack["policy"];

export const ACK_SOURCE_LABELS: Readonly<Record<StageAckSource, string>> = {
  message: "A note you write",
  policy: "A policy from the policy centre",
  both: "Both, the policy and a note",
};
export const ACK_SIGNATURE_LABELS: Readonly<Record<StageAckSignature, string>> = {
  checkbox: "Tick a box",
  typed_name: "Type their full name",
};
export const ACK_POLICY_EXPLANATION =
  "The customer always accepts the version that is published when they submit. Each acceptance is recorded in the policy acceptance log.";
export const ACK_POLICY_UNAVAILABLE_ERROR = "This policy is no longer available to customers. Choose a published policy.";
export const POLICY_CENTRE_HREF = "/admin/policies";

const SOURCES: readonly StageAckSource[] = ["message", "policy", "both"];
const SIGNATURES: readonly StageAckSignature[] = ["checkbox", "typed_name"];

/** Next acknowledgement value with only the fields that apply (see the module comment). */
export function normalizeAck(next: { policy: AckLevel; message?: string | undefined; source?: StageAckSource | undefined; policyPublicId?: string | undefined; signatureMode?: StageAckSignature | undefined }): Ack {
  const out: Ack = { policy: next.policy };
  if (next.policy === "none") return out;
  const source = next.source ?? "message";
  const usesNote = source !== "policy";
  if (usesNote && next.message) out.message = next.message;
  if (source === "message") return out;
  out.source = source;
  if (next.policyPublicId) out.policyPublicId = next.policyPublicId;
  if (next.signatureMode === "typed_name") out.signatureMode = "typed_name";
  return out;
}

export interface AcknowledgementSectionProps {
  value: Ack;
  onChange: (next: Ack) => void;
  /** Errors relative to the acknowledgement ("policy", "message", "source", "policyPublicId", "signatureMode"). */
  errors: Readonly<Record<string, string>>;
  disabled: boolean;
  progression: WorkflowStage["progression"];
  /** Builds a unique element id from a part name. */
  id: (part: string) => string;
  /** Published policies; absent = read from compliance.policies.listPublished while a policy is chosen. */
  policies?: PhaseAckPolicyData | undefined;
}

export function AcknowledgementSection({ value, onChange, errors, disabled, progression, id, policies }: AcknowledgementSectionProps) {
  const level = value.policy;
  const source = stageAckSource(value);
  const withPolicy = level !== "none" && source !== "message";
  const withNote = level !== "none" && source !== "policy";
  const message = value.message ?? "";
  const update = (patch: Partial<Ack>) => onChange(normalizeAck({ ...value, ...patch }));

  return (
    <div className="grid min-w-0 gap-3" data-rp-ack-section="">
      <Field id={id("ack-policy")} label="Acknowledgement policy" error={errors.policy}>
        <Select
          value={level}
          disabled={disabled}
          onChange={(event) => update({ policy: event.currentTarget.value as AckLevel })}
          options={[
            { value: "required", label: "Required acknowledgement" },
            { value: "optional", label: "Optional acknowledgement" },
            { value: "none", label: "No acknowledgement" },
          ]}
        />
      </Field>

      {level !== "none" ? (
        <>
          {progression === "next" ? (
            <p className="flex items-start gap-2 rounded-[var(--radius-control)] border border-line bg-surface p-3 text-sm break-words text-body" data-rp-ack-next-note="">
              <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-info" />
              <span>The customer is asked to acknowledge only when a phase uses Submit and lock. This phase uses Next, so nothing is asked until you change Customer progression below.</span>
            </p>
          ) : null}

          <RadioGroup
            legend="What the customer acknowledges"
            name={id("ack-source")}
            value={source}
            error={errors.source ?? (withPolicy ? undefined : (errors.policyPublicId ?? errors.signatureMode))}
            onValueChange={(next) => {
              const nextSource = SOURCES.find((candidate) => candidate === next) ?? "message";
              update(nextSource === "message" ? { source: undefined, policyPublicId: undefined, signatureMode: undefined } : { source: nextSource });
            }}
            options={SOURCES.map((option) => ({ value: option, label: ACK_SOURCE_LABELS[option], disabled }))}
          />

          {withPolicy ? (
            policies ? (
              <PolicyBlock value={value} update={update} errors={errors} disabled={disabled} id={id} policies={policies} />
            ) : (
              <PublishedPolicyBlock value={value} update={update} errors={errors} disabled={disabled} id={id} />
            )
          ) : null}

          {withNote ? (
            <div className="grid min-w-0 gap-1">
              <Field
                id={id("ack-message")}
                label="Acknowledgement message"
                hint={`Optional, plain text, up to ${STAGE_ACK_MESSAGE_MAX.toLocaleString("en-US")} characters. When blank, the portal uses its standard lock warning.${source === "both" ? " The customer ticks it separately from the policy." : ""}`}
                error={errors.message}
              >
                <Textarea rows={6} className="min-h-36 resize-y" maxLength={STAGE_ACK_MESSAGE_MAX} value={message} disabled={disabled} onChange={(event) => update({ message: event.currentTarget.value })} />
              </Field>
              <p className="text-xs text-muted" data-rp-ack-counter="">
                {message.length.toLocaleString("en-US")} of {STAGE_ACK_MESSAGE_MAX.toLocaleString("en-US")} characters
              </p>
              <p className="sr-only" role="status">
                {message.length >= STAGE_ACK_MESSAGE_MAX ? "Character limit reached." : message.length >= STAGE_ACK_MESSAGE_MAX * 0.9 ? "Approaching the character limit." : ""}
              </p>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** Same-origin console path only (a new tab keeps the unsaved draft in this one). */
function safeInternalHref(href: string): string {
  return /^\/admin\/[a-z0-9/_-]*$/.test(href) ? href : POLICY_CENTRE_HREF;
}

function policyLabel(option: PhaseAckPolicyOption): string {
  return option.versionNumber === null ? option.title : `${option.title} (version ${option.versionNumber})`;
}

interface PolicyBlockProps {
  value: Ack;
  update: (patch: Partial<Ack>) => void;
  errors: Readonly<Record<string, string>>;
  disabled: boolean;
  id: (part: string) => string;
  policies: PhaseAckPolicyData;
}

function PolicyBlock({ value, update, errors, disabled, id, policies }: PolicyBlockProps) {
  const available = policies.options.filter((option) => option.available);
  const chosen = value.policyPublicId ? policies.options.find((option) => option.policyPublicId === value.policyPublicId) : undefined;
  const ready = (policies.status ?? "ready") === "ready";
  const chosenUnavailable = Boolean(value.policyPublicId) && ready && !chosen?.available;
  const policyOptions = available.map((option) => ({ value: option.policyPublicId, label: policyLabel(option) }));
  if (value.policyPublicId && !chosen?.available) {
    policyOptions.unshift({
      value: value.policyPublicId,
      label: ready ? `${chosen?.title ?? "Chosen policy"} (not available)` : chosen?.title ?? "Chosen policy",
    });
  }
  const policyError = errors.policyPublicId ?? (chosenUnavailable ? ACK_POLICY_UNAVAILABLE_ERROR : undefined);
  const policyHint =
    policies.status === "loading"
      ? "Loading published policies…"
      : policies.status === "error"
        ? "The policy list could not be loaded right now. The chosen policy is kept; try again later."
        : available.length === 0
          ? "No customer-facing policy is published yet. Publish one in the policy centre first."
          : "Published policies shown to customers, with their current version.";

  return (
          <div className="grid min-w-0 gap-3" data-rp-ack-policy="">
            <Field id={id("ack-policy-doc")} label="Policy" required hint={policyHint} error={policyError}>
              <Select
                value={value.policyPublicId ?? ""}
                disabled={disabled}
                placeholder="Choose a policy"
                aria-busy={policies.status === "loading" || undefined}
                onChange={(event) => update({ policyPublicId: event.currentTarget.value || undefined })}
                options={policyOptions}
              />
            </Field>
            <p className="text-sm">
              <a
                href={safeInternalHref(policies.policyCentreHref)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-11 items-center gap-1 font-semibold break-words text-action underline underline-offset-2"
              >
                Open the policy centre
                <ExternalLink aria-hidden="true" className="size-4 shrink-0" />
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            </p>
            <RadioGroup
              legend="How the customer signs"
              name={id("ack-signature")}
              value={value.signatureMode ?? "checkbox"}
              error={errors.signatureMode}
              orientation="horizontal"
              onValueChange={(next) => update({ signatureMode: SIGNATURES.find((candidate) => candidate === next) ?? "checkbox" })}
              options={SIGNATURES.map((option) => ({ value: option, label: ACK_SIGNATURE_LABELS[option], disabled }))}
            />
            <p className="flex items-start gap-2 text-sm break-words text-body" data-rp-ack-explanation="">
              <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-info" />
              <span>{ACK_POLICY_EXPLANATION}</span>
            </p>
          </div>
  );
}

/** Reads the public published-policy list; mounted only while a policy is part of the acknowledgement. */
function PublishedPolicyBlock(props: Omit<PolicyBlockProps, "policies">) {
  const trpc = useTRPC();
  const query = useQuery(trpc.compliance.policies.listPublished.queryOptions());
  const options: PhaseAckPolicyOption[] = [
    ...new Map((query.data ?? []).map((doc) => [doc.documentPublicId, { policyPublicId: doc.documentPublicId, title: doc.title, versionNumber: doc.versionNumber ?? null, available: true }] as const)).values(),
  ];
  const status: PhaseAckPolicyData["status"] = query.isError ? "error" : query.isPending ? "loading" : "ready";
  return <PolicyBlock {...props} policies={{ options, status, policyCentreHref: POLICY_CENTRE_HREF }} />;
}
