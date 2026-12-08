/**
 * Increment 16: "Convert all to standard IDs" — one administrator action that gives every customer whose customer ID is
 * not in the standard format (RPCUS-NAME7-RAND8) a new one built from their current name. The server converts in
 * batches (`standardiseReferences.run`, up to 50 per call, each customer in its own transaction); this dialog calls it
 * until nothing remains, behind a typed CONVERT confirmation and step-up.
 *
 * WCAG 2.2: progress and results are text (never colour only, 1.4.1); one persistent polite status region carries the
 * progress (4.1.3); focus moves to the stage summary when the buttons it was on disappear (2.4.3); the dialog cannot be
 * dismissed mid-batch, but "Stop after this batch" is always reachable by keyboard; Radix returns focus to the opener.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { errorMessage, useTRPC } from "@/lib/trpc";
import { Button, Callout, Dialog, ErrorState, Field, Input, Skeleton, StepUpCancelledError, useStepUp } from "@/ui";

export const CONVERT_ALL_LABEL = "Convert all to standard IDs";
export const CONVERT_ALL_TITLE = "Convert all customers to the standard customer ID format";
export const CONVERT_WORD = "CONVERT";
const BATCH = 50;

const customers = (n: number) => `${n} ${n === 1 ? "customer" : "customers"}`;
const has = (n: number) => (n === 1 ? "has" : "have");
const uses = (n: number) => (n === 1 ? "uses" : "use");

/** "12 customers will get a new customer ID. 3 already use the standard format. 1 has no name on file and will be left as is." */
export function previewSentence(p: { toConvert: number; alreadyStandard: number; skippedNoName: number }): string {
  const parts = [`${customers(p.toConvert)} will get a new customer ID.`];
  if (p.alreadyStandard > 0) parts.push(`${p.alreadyStandard} already ${uses(p.alreadyStandard)} the standard format.`);
  if (p.skippedNoName > 0) parts.push(`${p.skippedNoName} ${has(p.skippedNoName)} no name on file and will be left as is.`);
  return parts.join(" ");
}

export const CONSEQUENCES = [
  "Old customer IDs are retired and can never be used again.",
  "Order numbers already issued do not change.",
  "Orders that already exist keep their current folders in SharePoint or OneDrive. Only new orders get folders named with the new ID.",
  "Receipts and invoices already issued keep the old ID.",
  "Outside systems that receive order updates from ReadyPackets will see the new ID on new orders. Orders already sent keep the old one.",
  "This can't be undone in one step. To change an ID back, you would edit each customer one at a time, and a retired ID can't be reused.",
] as const;

export const HISTORY_NOTE = "Each customer's old IDs stay visible in the customer ID history on their page.";

type Stage =
  | { kind: "confirm" }
  | { kind: "running" }
  | { kind: "stopped"; reason: "error" | "cancelled" | "stopped" | "stuck"; message?: string }
  | { kind: "done" };

export function StandardiseCustomerIdsDialog({ open, onOpenChange, returnFocusRef }: {
  open: boolean; onOpenChange: (open: boolean) => void; returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const preview = useQuery(trpc.identity.admin.customers.standardiseReferences.preview.queryOptions(undefined, { enabled: open, staleTime: 0, gcTime: 0 }));
  const runBatch = useMutation(trpc.identity.admin.customers.standardiseReferences.run.mutationOptions());
  const [stage, setStage] = useState<Stage>({ kind: "confirm" });
  const [typed, setTyped] = useState("");
  const [typedError, setTypedError] = useState<string>();
  const [converted, setConverted] = useState(0);
  const [failed, setFailed] = useState(0);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const stopRef = useRef(false);
  const summaryRef = useRef<HTMLDivElement>(null);

  const total = Math.max(preview.data?.toConvert ?? 0, converted + (remaining ?? 0));
  const running = stage.kind === "running";

  useEffect(() => {
    if (stage.kind !== "confirm") summaryRef.current?.focus();
  }, [stage.kind]);

  const reset = () => {
    stopRef.current = true;
    setStage({ kind: "confirm" }); setTyped(""); setTypedError(undefined);
    setConverted(0); setFailed(0); setRemaining(null); setAnnouncement("");
  };
  const close = () => {
    if (running) return;
    reset();
    onOpenChange(false);
  };

  const refreshList = () => queryClient.invalidateQueries({ queryKey: trpc.identity.admin.customers.pathKey() });

  async function convertAll() {
    stopRef.current = false;
    setStage({ kind: "running" });
    let done = converted;
    try {
      for (;;) {
        const batch = await stepUp.run(() => runBatch.mutateAsync({ confirm: CONVERT_WORD, limit: BATCH }), {
          reason: "Converting customer IDs needs verification.",
        });
        done += batch.converted;
        // Failed customers stay unconverted and may be retried by the next batch, so keep the latest batch's count.
        setConverted(done); setFailed(batch.failed); setRemaining(batch.remaining);
        const of = Math.max(preview.data?.toConvert ?? 0, done + batch.remaining);
        setAnnouncement(`Converted ${done} of ${of}.`);
        if (batch.remaining === 0) break;
        // A batch that converts nothing would loop forever (for example every remaining customer failed): stop and say so.
        if (batch.converted === 0) { setStage({ kind: "stopped", reason: "stuck" }); void refreshList(); return; }
        if (stopRef.current) { setStage({ kind: "stopped", reason: "stopped" }); void refreshList(); return; }
      }
      setStage({ kind: "done" });
    } catch (err) {
      setStage(err instanceof StepUpCancelledError
        ? { kind: "stopped", reason: "cancelled" }
        : { kind: "stopped", reason: "error", message: errorMessage(err) });
    }
    void refreshList();
    void preview.refetch();
  }

  const onConfirm = (event: FormEvent) => {
    event.preventDefault();
    if (typed.trim().toUpperCase() !== CONVERT_WORD) {
      setTypedError(`Type ${CONVERT_WORD} to confirm.`);
      return;
    }
    setTypedError(undefined);
    void convertAll();
  };

  const p = preview.data;
  const nothingToDo = stage.kind === "confirm" && p !== undefined && p.toConvert === 0;

  let body: ReactNode;
  let footer: ReactNode;
  if (stage.kind === "confirm") {
    if (preview.isPending) {
      body = (
        <div className="flex flex-col gap-3">
          <p role="status" className="text-sm text-body">Counting customers…</p>
          <Skeleton className="h-16" />
        </div>
      );
      footer = <Button variant="secondary" onClick={close}>Cancel</Button>;
    } else if (preview.isError || !p) {
      body = <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />;
      footer = <Button variant="secondary" onClick={close}>Close</Button>;
    } else if (nothingToDo) {
      body = (
        <Callout tone="success" title="Every customer already uses the standard format">
          {p.skippedNoName > 0
            ? `No customer IDs need converting. ${p.skippedNoName} ${has(p.skippedNoName)} no name on file and will be left as is.`
            : "No customer IDs need converting."}
        </Callout>
      );
      footer = <Button onClick={close}>Close</Button>;
    } else {
      body = (
        <form id="convert-all-form" onSubmit={onConfirm} noValidate className="flex min-w-0 flex-col gap-4">
          <p className="text-sm break-words text-ink">{previewSentence(p)}</p>
          <div className="min-w-0">
            <p className="text-sm font-medium text-ink">Before you continue:</p>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-sm break-words text-body">
              {CONSEQUENCES.map((line) => <li key={line}>{line}</li>)}
            </ul>
            <p className="mt-2 text-sm break-words text-body">{HISTORY_NOTE}</p>
          </div>
          <Field label={`Type ${CONVERT_WORD} to confirm`} required error={typedError}>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} autoCapitalize="characters" maxLength={20} />
          </Field>
        </form>
      );
      footer = (
        <>
          <Button variant="secondary" onClick={close}>Cancel</Button>
          <Button type="submit" form="convert-all-form" variant="danger">{`Convert ${customers(p.toConvert)}`}</Button>
        </>
      );
    }
  } else {
    const pct = total > 0 ? Math.min(100, Math.round((converted / total) * 100)) : 0;
    body = (
      <div ref={summaryRef} tabIndex={-1} className="flex min-w-0 flex-col gap-4 rounded-[var(--radius-control)] outline-none focus-visible:ring-2 focus-visible:ring-action">
        {stage.kind === "running" ? (
          <p className="text-sm font-medium text-ink">Converting customer IDs. Keep this window open.</p>
        ) : null}
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="text-sm break-words text-body tabular-nums">{`Converted ${converted} of ${total}.`}</p>
          <div aria-hidden="true" className="h-2 w-full overflow-hidden rounded-full bg-surface-sunken rp-forced-border">
            <div className="h-full bg-action" style={{ width: `${pct}%` }} />
          </div>
        </div>
        {stage.kind === "done" ? (
          <Callout tone={failed > 0 ? "warning" : "success"} title={failed > 0 ? "Finished, with some problems" : "All done"}>
            {`${customers(converted)} now ${uses(converted)} the standard customer ID format.`}
            {failed > 0 ? ` ${customers(failed)} could not be converted. You can change them one at a time from each customer's page.` : ""}
          </Callout>
        ) : null}
        {stage.kind === "stopped" ? (
          <Callout tone={stage.reason === "error" || stage.reason === "stuck" ? "danger" : "warning"} title={
            stage.reason === "cancelled" ? "Verification was cancelled"
              : stage.reason === "stopped" ? "Stopped"
                : stage.reason === "stuck" ? "Some customers could not be converted"
                  : "The conversion stopped before it finished"}>
            {stage.reason === "stuck"
              ? `${customers(remaining ?? 0)} still ${(remaining ?? 0) === 1 ? "needs" : "need"} a new customer ID and could not be converted. Select Continue to try again, or change them one at a time from each customer's page.`
              : `${customers(converted)} ${converted === 1 ? "was" : "were"} converted. Nothing else was changed. Select Continue to convert the rest.`}
            {stage.reason === "error" && stage.message ? <span className="mt-1 block break-words">{`Details: ${stage.message}`}</span> : null}
          </Callout>
        ) : null}
      </div>
    );
    footer = stage.kind === "running" ? (
      <Button variant="secondary" onClick={() => { stopRef.current = true; setAnnouncement("Stopping after this batch."); }}>Stop after this batch</Button>
    ) : stage.kind === "stopped" ? (
      <>
        <Button variant="secondary" onClick={close}>Close</Button>
        <Button onClick={() => void convertAll()}>Continue</Button>
      </>
    ) : (
      <Button onClick={close}>Close</Button>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())} title={CONVERT_ALL_TITLE}
      description="Gives customers a new customer ID: RPCUS, the first 3 letters of the first name and the first 4 of the last name, then 8 random letters or digits."
      size="md" dismissible={!running} returnFocusRef={returnFocusRef} footer={footer}>
      {body}
      <p role="status" aria-live="polite" className="sr-only">{announcement}</p>
    </Dialog>
  );
}
