import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MailOpen } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { errorMessage, useTRPC, useTRPCClient } from "@/lib/trpc";
import {
  Button, Callout, CodeBlock, ConfirmDialog, DataTable, DateTime, Dialog, EmptyState,
  Field, FilterBar, KeyValueList, LoadMore, PageHeader, Select, StepUpCancelledError, useStepUp,
} from "@/ui";
import { AuditLink, Id, mailLabels, mailStates, MailStatus } from "../controls";

type Capture = { to: string; subject: string; text: string; html?: string };
type StoredMessage = Capture & { html: string };
const purposeLabel = {
  legacy: "Earlier attempt", primary: "Primary", secondary: "Secondary", audit_copy: "Audit copy",
  manual_resend_after_unknown: "Manual resend after unknown outcome",
};
const stateOptions = [{ value: "", label: "All delivery states" }, ...mailStates.map((state) => ({ value: state, label: mailLabels[state] }))];

export default function MailPage() {
  const trpc = useTRPC();
  const rpc = useTRPCClient();
  const qc = useQueryClient();
  const stepUp = useStepUp();
  const [status, setStatus] = useState<(typeof mailStates)[number] | "">("");
  const [selected, setSelected] = useState<{ publicId: string; correlationId: string; jobPublicId: string | null } | null>(null);
  const [pendingResend, setPendingResend] = useState<{ publicId: string; generation: number; unknown: boolean } | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [capture, setCapture] = useState<Capture | null>(null);
  const [storedMessage, setStoredMessage] = useState<StoredMessage | null>(null);
  const [openingMessage, setOpeningMessage] = useState(false);
  const captureOpener = useRef<HTMLButtonElement | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);
  const resend = useMutation(trpc.jobs.admin.resend.mutationOptions());
  const result = useInfiniteQuery(trpc.jobs.admin.listMail.infiniteQueryOptions(
    { state: status || undefined, limit: 25 }, { getNextPageParam: (page) => page.nextCursor ?? undefined },
  ));
  const attempts = useQuery(trpc.jobs.admin.mailDetail.queryOptions({ publicId: selected?.publicId ?? "" }, { enabled: !!selected }));
  const rows = result.data?.pages.flatMap((page) => page.items) ?? [];

  const closeCapture = useCallback(() => {
    setCapture(null);
    setStoredMessage(null);
    const opener = captureOpener.current;
    captureOpener.current = null;
    requestAnimationFrame(() => opener?.isConnected && opener.focus());
  }, []);

  useEffect(() => {
    if (!capture && !storedMessage) return;
    const timer = setTimeout(closeCapture, 120_000);
    return () => clearTimeout(timer);
  }, [capture, storedMessage, closeCapture]);

  const viewCapture = async (publicId: string) => {
    setCaptureError(null);
    setCapturing(true);
    try {
      // Bypass the mutation cache: rendered sensitive content belongs only in this dialog's state.
      setCapture(await stepUp.run(() => rpc.jobs.admin.capture.mutate({ publicId }), { reason: "Opening captured mail requires fresh verification." }));
    } catch (failure) {
      if (!(failure instanceof StepUpCancelledError)) setCaptureError(errorMessage(failure));
    } finally {
      setCapturing(false);
    }
  };

  const viewMessage = async (publicId: string) => {
    setCaptureError(null);
    setOpeningMessage(true);
    try {
      setStoredMessage(await stepUp.run(() => rpc.jobs.mail.content.mutate({ publicId }), {
        reason: "Opening retained mail requires fresh verification.",
      }));
    } catch (failure) {
      if (!(failure instanceof StepUpCancelledError)) setCaptureError(errorMessage(failure));
    } finally {
      setOpeningMessage(false);
    }
  };

  const confirmResend = async () => {
    if (!pendingResend) return;
    setResendError(null);
    setMessage(null);
    try {
      const { publicId, generation: expectedGeneration, unknown } = pendingResend;
      const input = { publicId, expectedGeneration, ...(unknown ? { acknowledgeDuplicateRisk: true as const } : {}) };
      if (unknown) {
        await stepUp.run(() => resend.mutateAsync(input), { reason: "Resending after an unknown outcome requires fresh verification." });
      } else {
        await resend.mutateAsync(input);
      }
      setMessage("The message is queued for another attempt. It has not been sent.");
      void qc.invalidateQueries(trpc.jobs.admin.pathFilter());
    } catch (failure) {
      if (failure instanceof StepUpCancelledError) return;
      setResendError(errorMessage(failure));
      throw failure;
    }
  };

  return <>
    <PageHeader title="Mail" description="Review the outgoing mail queue and delivery attempts." />
    <FilterBar activeCount={Number(Boolean(status))} onReset={() => setStatus("")}>
      <Field label="Delivery state"><Select options={stateOptions} value={status} onChange={(event) =>
        setStatus(mailStates.find((value) => value === event.target.value) ?? "")} /></Field>
    </FilterBar>
    <Callout title="Acceptance is not delivery" tone="info">
      Provider acceptance confirms submission, not arrival in the recipient’s inbox.
    </Callout>
    <Callout title="Viewing what was sent" tone="info">
      A View message action appears on messages sent while stored message content is turned on. It is off by
      default; turn it on under <Link href="/admin/email-delivery" className="underline underline-offset-2">E-mail delivery</Link>.
      Messages sent while it was off cannot be shown later.
    </Callout>
    {message ? <Callout tone="success" live="polite">{message}</Callout> : null}
    {captureError ? <Callout tone="danger" live="assertive">{captureError}</Callout> : null}
    <DataTable caption="Outgoing mail" rows={rows} rowKey={(row) => row.publicId} loading={result.isPending}
      error={result.error} onRetry={() => void result.refetch()}
      empty={<EmptyState icon={MailOpen} title="No matching messages" description="Mail appears here after it is queued by portal activity." />}
      columns={[
        { key: "template", header: "Template", primary: true, cell: (row) => <Id value={row.template} /> },
        { key: "status", header: "Status", cell: (row) => <div className="space-y-1">
          <MailStatus state={row.state} />
          {row.state === "expired" ? (
            <p className="text-xs text-[var(--color-text-muted)]">
              Not sent within its validity window; content removed and cannot be resent.
            </p>
          ) : (row.canResend || row.state === "queued") && row.expiresAt ? (
            <p className="text-xs text-[var(--color-text-muted)]">
              Valid until <DateTime value={row.expiresAt} />
            </p>
          ) : null}
        </div> },
        { key: "reason", header: "Reason", cell: (row) => <Id value={row.reasonCode} /> },
        { key: "updated", header: "Updated", cell: (row) => <DateTime value={row.updatedAt} format="relative" /> },
      ]}
      rowActions={(row) => <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => setSelected(row)} aria-label={`Attempts for message ${row.publicId}`}>Attempts</Button>
        {row.canResend ? <Button variant="secondary" aria-label={`Resend message ${row.publicId}`}
          onClick={() => setPendingResend({ publicId: row.publicId, generation: row.generation, unknown: row.state === "unknown" })}>Resend</Button> : null}
        {row.canViewCapture ? <Button variant="secondary" aria-label={`View capture for message ${row.publicId}`}
          disabled={capturing || openingMessage} onClick={(event) => {
            captureOpener.current = event.currentTarget;
            void viewCapture(row.publicId);
          }}>View capture</Button> : null}
        {row.canViewContent ? <Button variant="secondary" aria-label={`View message ${row.publicId}`}
          disabled={capturing || openingMessage} onClick={(event) => {
            captureOpener.current = event.currentTarget;
            void viewMessage(row.publicId);
          }}>View message</Button> : null}
      </div>} />
    <LoadMore hasMore={result.hasNextPage} loading={result.isFetchingNextPage} onLoadMore={() => void result.fetchNextPage()}
      summary={!result.isPending && !result.isError ? `Showing ${rows.length} messages` : undefined} />
    <Dialog title="Mail attempts" description="This history does not expose recipients or message content." size="lg"
      open={!!selected} onOpenChange={(open) => { if (!open) setSelected(null); }}
      footer={selected ? <>
        <AuditLink correlationId={selected.correlationId} />
        {selected.jobPublicId ? <Button asChild variant="secondary"><Link href={`/admin/jobs/${selected.jobPublicId}`}>View related job</Link></Button> : null}
      </> : null}>
      <DataTable caption="Message attempt history" rowKey={(row) => `${row.generation}:${row.purpose}`} rows={attempts.data?.attempts ?? []}
        loading={attempts.isPending} error={attempts.error} onRetry={() => void attempts.refetch()}
        empty={<EmptyState title="No delivery attempts yet" description="Attempts appear after a worker processes the message." />}
        columns={[
          { key: "attempt", header: "Attempt", primary: true, cell: (row) => <span className="tabular-nums">{row.generation}</span> },
          { key: "purpose", header: "Purpose", cell: (row) => purposeLabel[row.purpose] },
          { key: "transport", header: "Transport", cell: (row) => row.transport === "smtp" ? "SMTP" : row.transport === "graph" ? "Microsoft Graph" : "Not recorded" },
          { key: "state", header: "Outcome", cell: (row) => <MailStatus state={row.state} /> },
          { key: "reason", header: "Reason", cell: (row) => <Id value={row.reasonCode} /> },
          { key: "finished", header: "Recorded at", cell: (row) => <DateTime value={row.finishedAt} /> },
        ]} />
    </Dialog>
    {pendingResend ? <ConfirmDialog open onOpenChange={(open) => { if (!open) { setPendingResend(null); setResendError(null); } }}
      title={pendingResend.unknown ? "Resend after an unknown outcome?" : "Queue this message again?"}
      description={pendingResend.unknown
        ? "The provider may already have accepted this message. If you resend it, the recipient may receive the message twice."
        : "The existing attempt history is preserved. A worker will make a new attempt if the message has not expired."}
      destructive={pendingResend.unknown} confirmLabel={pendingResend.unknown ? "Acknowledge risk and queue resend" : "Queue resend"} onConfirm={confirmResend}>
      {resendError ? <Callout tone="danger" live="assertive">{resendError}</Callout> : null}
    </ConfirmDialog> : null}
    {capture ? <Dialog title="Captured mail" description="Testing only. This message was not sent, and viewing it is audited."
      open onOpenChange={(open) => { if (!open) closeCapture(); }}>
      <div className="ph-no-capture" data-clarity-mask="true">
        <KeyValueList items={[{ label: "Recipient", value: <span className="break-all">{capture.to}</span> },
          { label: "Subject", value: capture.subject }]} />
        <CodeBlock label="Plain-text message" wrap>{capture.text}</CodeBlock>
        {capture.html ? <CodeBlock label="HTML source (not rendered)" wrap>{capture.html}</CodeBlock> : null}
      </div>
    </Dialog> : null}
    {storedMessage ? <Dialog title="Retained message" description="Sensitive template values are redacted. Viewing this message is audited."
      open size="lg" onOpenChange={(open) => { if (!open) closeCapture(); }}>
      <div className="ph-no-capture space-y-4" data-clarity-mask="true">
        <KeyValueList items={[{ label: "Recipient", value: <span className="break-all">{storedMessage.to}</span> },
          { label: "Subject", value: <span className="break-words">{storedMessage.subject}</span> }]} />
        <CodeBlock label="Plain-text body" wrap>{storedMessage.text}</CodeBlock>
        <CodeBlock label="HTML source (not rendered)" wrap>{storedMessage.html}</CodeBlock>
      </div>
    </Dialog> : null}
  </>;
}
