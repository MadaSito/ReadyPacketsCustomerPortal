/**
 * Increment 10 (D2.6) — console phase panel "Acknowledgement" block. Owner: audit maintainer.
 * Shows what the phase asks the customer to acknowledge (a note, a policy or both), what was accepted, by whom,
 * when, the policy version and the receipt link. Data: the staff workspace DTO (orders) and, once a policy was
 * accepted, the scoped receipt (identity) for the signer — the workspace never carries names.
 */
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { Link } from "wouter";
import type { AppRouter } from "@server/trpc/root";
import { useTRPC } from "@/lib/trpc";
import { Badge, DateTime } from "@/ui";
import { receiptHref } from "@/features/compliance/acceptance/AcceptanceGate";

type Workspace = inferRouterOutputs<AppRouter>["orders"]["stages"]["workspace"];
export type PhaseForAcknowledgement = Pick<Workspace["stages"][number], "acknowledgement" | "submittedAt" | "progression">;
type Ack = PhaseForAcknowledgement["acknowledgement"];

const SIGNATURE_TEXT = { checkbox: "by ticking a box", typed_name: "by typing their full name" } as const;

export function askedText(ack: Ack): string {
  const level = ack.policy === "required" ? "Required" : "Optional";
  const source = ack.source ?? "message";
  if (source === "message") return `${level}: a note you wrote`;
  const what = source === "both" ? "a policy and a note" : "a policy";
  const sign = ack.policyDocument ? SIGNATURE_TEXT[ack.policyDocument.signatureMode] : null;
  return sign ? `${level}: ${what}, signed ${sign}` : `${level}: ${what}`;
}

function acceptedText(ack: Ack, submitted: boolean): string {
  const source = ack.source ?? "message";
  if (!submitted) return "Nothing yet. The customer acknowledges when they submit this phase.";
  const parts: string[] = [];
  if (ack.evidence) parts.push(`${ack.evidence.policyTitle ?? "The policy"}, version ${ack.evidence.versionNumber}`);
  else if (source !== "message") parts.push(ack.policy === "required" ? "No policy acceptance is recorded" : "The policy was not accepted (it was optional)");
  if (source !== "policy") parts.push(ack.policy === "required" ? "the note" : "the note, if they ticked it (it was optional)");
  const text = parts.join(" and ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function Signer({ receiptId }: { receiptId: string }) {
  const trpc = useTRPC();
  const receipt = useQuery(trpc.compliance.acceptance.receipt.queryOptions({ receiptId }));
  if (receipt.isPending) return <>The order owner (loading the signature)</>;
  if (receipt.isError || !receipt.data) return <>The order owner</>;
  const r = receipt.data;
  return <>{r.signatureMode === "typed_name" ? `${r.typedName ?? r.signerName}, typed signature` : `${r.signerName}, ticked the box`}</>;
}

export function PhaseAcknowledgementBlock({ phase }: { phase: PhaseForAcknowledgement }) {
  const headingId = useId();
  // Older workspace payloads (and fakes) may omit the block; render nothing rather than fail the panel.
  const ack = phase.acknowledgement as Ack | undefined;
  if (!ack || ack.policy === "none") return null;
  const submitted = phase.submittedAt !== null;
  const source = ack.source ?? "message";
  const evidence = ack.evidence ?? null;
  const receiptId = evidence?.acceptancePublicId ?? null;
  return (
    <section aria-labelledby={headingId} className="min-w-0 space-y-2 rounded-md border border-line p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h4 id={headingId} className="font-semibold text-ink">Acknowledgement</h4>
        <Badge tone={submitted ? "success" : "neutral"}>{submitted ? "Recorded" : "Not yet given"}</Badge>
      </div>
      {phase.progression !== "submit_lock" ? (
        <p className="text-sm text-muted">This phase uses Next, so the customer is not asked to acknowledge anything.</p>
      ) : null}
      <dl className="space-y-2 text-sm">
        <div>
          <dt className="font-medium text-ink">What was asked</dt>
          <dd className="break-words text-muted">{askedText(ack)}</dd>
        </div>
        {source !== "policy" && ack.message ? (
          <div>
            <dt className="font-medium text-ink">Note</dt>
            <dd className="whitespace-pre-wrap break-words text-body">{ack.message}</dd>
          </div>
        ) : null}
        <div>
          <dt className="font-medium text-ink">What was accepted</dt>
          <dd className="break-words text-muted">{acceptedText(ack, submitted)}</dd>
        </div>
        {submitted ? (
          <>
            <div className="ph-no-capture" data-clarity-mask="true">
              <dt className="font-medium text-ink">By</dt>
              <dd className="break-words text-muted">{receiptId ? <Signer receiptId={receiptId} /> : "The order owner"}</dd>
            </div>
            <div>
              <dt className="font-medium text-ink">When</dt>
              <dd className="text-muted"><DateTime value={evidence?.acceptedAt ?? phase.submittedAt!} /></dd>
            </div>
          </>
        ) : null}
        {evidence ? (
          <>
            <div>
              <dt className="font-medium text-ink">Policy version</dt>
              <dd className="text-muted">Version {evidence.versionNumber}</dd>
            </div>
            {receiptId ? <div>
              <dt className="font-medium text-ink">Receipt</dt>
              <dd>
                <Link href={receiptHref("console", receiptId)} className="break-words font-semibold text-action underline underline-offset-2">
                  Open the acceptance receipt
                </Link>
              </dd>
            </div> : null}
          </>
        ) : null}
      </dl>
    </section>
  );
}
