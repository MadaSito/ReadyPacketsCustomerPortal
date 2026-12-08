/**
 * Increment 16: "Convert all to standard IDs" — one administrator action that gives every customer whose customer ID is
 * not in the standard format (RPCUS-NAME7-RAND8) a new one built from their current name. The server converts in
 * batches (`standardiseReferences.run`, up to 50 per call, each customer in its own transaction); this dialog calls it
 * with the previous `nextCursor` until the server says `done`, behind a typed CONVERT confirmation and step-up.
 *
 * Honest outcomes: a batch can commit and still fail to answer (expired step-up, lost response), so after any error or
 * cancelled verification the dialog never claims what was or was not changed. It asks the server again (preview) and
 * reports the actual state; if that also fails it says so and points to the refreshed list.
 *
 * WCAG 2.2: progress and results are text (never colour only, 1.4.1); one persistent polite status region carries the
 * progress (4.1.3); focus moves to the stage summary when the buttons it was on disappear (2.4.3); the dialog cannot be
 * dismissed mid-batch, but "Stop after this batch" is always reachable by keyboard; Radix returns focus to the opener.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { errorMessage, safeError, useTRPC } from "@/lib/trpc";
import { Button, Callout, Dialog, ErrorState, Field, Input, Skeleton, StepUpCancelledError, useStepUp } from "@/ui";

export const CONVERT_ALL_LABEL = "Convert all to standard IDs";
export const CONVERT_ALL_TITLE = "Convert all customers to the standard customer ID format";
export const CONVERT_WORD = "CONVERT";
const BATCH = 50;
/** Longest single wait honoured from a rate-limit answer, and how many waits in a row before giving up. */
const MAX_WAIT_SECONDS = 60;
const MAX_WAITS = 5;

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
  /** Stopped by the administrator between batches: every count shown was confirmed by the server. */
  | { kind: "paused" }
  /** Stopped by an error or a cancelled verification; `left` is the server's count after the stop (null if unknown). */
  | { kind: "interrupted"; cancelled: boolean; left: number | null; message?: string }
  | { kind: "busy" }
  | { kind: "done" };

export const BUSY_MESSAGE = "A conversion is already running. Wait for it to finish, then check the list.";
export const UNKNOWN_STATE_MESSAGE = "The conversion stopped early. Some customers may already have a new ID. Reload the page to see the current list.";

function interruptedText(left: number): string {
  return left === 0
    ? "The conversion stopped early. Every customer now uses the standard format."
    : `The conversion stopped early. ${customers(left)} still ${has(left)} an old-format ID.`;
}

/**
 * `left` is the server's `remaining` from the final batch: the authoritative count of customers still not in the
 * standard format (failed ones, ones behind a resumed cursor, ones that became eligible during the run).
 */
export function doneText(converted: number, left: number, resumed: boolean): string {
  const who = resumed ? `${converted} more ${converted === 1 ? "customer" : "customers"}` : customers(converted);
  const first = `${who} now ${has(converted)} a new customer ID.`;
  return left > 0
    ? `${first} ${left} still ${has(left)} an old-format ID. You can try again, or change them one at a time from each customer's page.`
    : first;
}

function retryAfterSeconds(err: unknown): number | undefined {
  const safe = safeError(err);
  if (safe?.domainCode !== "RATE_LIMITED") return undefined;
  const raw = (safe.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
  const seconds = typeof raw === "number" && Number.isFinite(raw) ? Math.ceil(raw) : 1;
  return Math.min(MAX_WAIT_SECONDS, Math.max(1, seconds));
}

const isBusy = (err: unknown) => {
  const safe = safeError(err);
  return safe?.domainCode === "CONFLICT" && safe.reasonCode === "STANDARDISE_BUSY";
};

const wait = (seconds: number) => new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000));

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
  const [total, setTotal] = useState(0);
  const [left, setLeft] = useState(0);
  const [resumed, setResumed] = useState(false);
  const [waitingSeconds, setWaitingSeconds] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const stopRef = useRef(false);
  const cursorRef = useRef<string | null>(null);
  const summaryRef = useRef<HTMLDivElement>(null);

  const running = stage.kind === "running";

  useEffect(() => {
    if (stage.kind !== "confirm") summaryRef.current?.focus();
  }, [stage.kind]);

  const reset = () => {
    stopRef.current = true;
    cursorRef.current = null;
    setStage({ kind: "confirm" }); setTyped(""); setTypedError(undefined);
    setConverted(0); setFailed(0); setTotal(0); setLeft(0); setResumed(false); setWaitingSeconds(null); setAnnouncement("");
  };
  const close = () => {
    if (running) return;
    reset();
    onOpenChange(false);
  };

  const refreshList = () => queryClient.invalidateQueries({ queryKey: trpc.identity.admin.customers.pathKey() });

  /** Runs batches from the current cursor; the starting counts are ones the server has confirmed. */
  async function runFrom(fromConverted: number, fromFailed: number, ofTotal: number, isResumed: boolean) {
    stopRef.current = false;
    setConverted(fromConverted); setFailed(fromFailed); setTotal(ofTotal); setResumed(isResumed); setWaitingSeconds(null);
    setStage({ kind: "running" });
    let done = fromConverted;
    let failedCount = fromFailed;
    let waits = 0;
    let lastRemaining: number;
    try {
      for (;;) {
        let batch;
        try {
          batch = await stepUp.run(() => runBatch.mutateAsync({ confirm: CONVERT_WORD, limit: BATCH, cursor: cursorRef.current }), {
            reason: "Converting customer IDs needs verification.",
          });
        } catch (err) {
          const seconds = retryAfterSeconds(err);
          if (seconds === undefined || waits >= MAX_WAITS) throw err;
          waits += 1;
          setWaitingSeconds(seconds);
          setAnnouncement(`The server asked to slow down. Continuing in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`);
          await wait(seconds);
          setWaitingSeconds(null);
          if (stopRef.current) { setStage({ kind: "paused" }); void refreshList(); return; }
          continue;
        }
        waits = 0;
        lastRemaining = batch.remaining;
        cursorRef.current = batch.nextCursor;
        done += batch.converted;
        failedCount += batch.failed;
        const of = Math.max(ofTotal, done + failedCount);
        setConverted(done); setFailed(failedCount); setTotal(of); setLeft(batch.remaining);
        setAnnouncement(`Converted ${done} of ${of}.`);
        if (batch.done) break;
        if (stopRef.current) { setStage({ kind: "paused" }); void refreshList(); return; }
      }
      setStage({ kind: "done" });
      setAnnouncement(doneText(done, lastRemaining, isResumed));
    } catch (err) {
      if (isBusy(err)) {
        setStage({ kind: "busy" });
      } else {
        // The last call may have committed before failing: ask the server for the real state instead of guessing.
        const cancelled = err instanceof StepUpCancelledError;
        const message = cancelled ? undefined : errorMessage(err);
        const after = await preview.refetch();
        const left = after.isSuccess && after.data ? after.data.toConvert : null;
        setStage({ kind: "interrupted", cancelled, left, message });
        setAnnouncement(left === null ? UNKNOWN_STATE_MESSAGE : interruptedText(left));
      }
    } finally {
      setWaitingSeconds(null);
    }
    void refreshList();
  }

  const onConfirm = (event: FormEvent) => {
    event.preventDefault();
    if (typed.trim().toUpperCase() !== CONVERT_WORD) {
      setTypedError(`Type ${CONVERT_WORD} to confirm.`);
      return;
    }
    setTypedError(undefined);
    cursorRef.current = null;
    void runFrom(0, 0, preview.data?.toConvert ?? 0, false);
  };

  /** Continue after an interruption: progress restarts from the server's count, keeping the last confirmed cursor. */
  const continueAfterInterruption = (left: number) => {
    void runFrom(0, failed, left, true);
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
    const pct = total > 0 ? Math.min(100, Math.round(((converted + failed) / total) * 100)) : 0;
    const showProgress = stage.kind === "running" || stage.kind === "paused" || stage.kind === "done";
    body = (
      <div ref={summaryRef} tabIndex={-1} className="flex min-w-0 flex-col gap-4 rounded-[var(--radius-control)] outline-none focus-visible:ring-2 focus-visible:ring-action">
        {stage.kind === "running" ? (
          <p className="text-sm font-medium text-ink">Converting customer IDs. Keep this window open.</p>
        ) : null}
        {showProgress ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            <p className="text-sm break-words text-body tabular-nums">{`Converted ${converted} of ${total}.`}</p>
            <div aria-hidden="true" className="h-2 w-full overflow-hidden rounded-full bg-surface-sunken rp-forced-border">
              <div className="h-full bg-action" style={{ width: `${pct}%` }} />
            </div>
          </div>
        ) : null}
        {stage.kind === "running" && waitingSeconds !== null ? (
          <p className="text-sm break-words text-body">{`The server asked to slow down. Continuing in ${waitingSeconds} ${waitingSeconds === 1 ? "second" : "seconds"}.`}</p>
        ) : null}
        {stage.kind === "done" ? (
          <Callout tone={left > 0 ? "warning" : "success"} title={left > 0 ? "Finished, with some problems" : "All done"}>
            {doneText(converted, left, resumed)}
          </Callout>
        ) : null}
        {stage.kind === "paused" ? (
          <Callout tone="warning" title="Stopped">
            {`${customers(converted)} ${has(converted)} a new customer ID so far. Select Continue to convert the rest.`}
          </Callout>
        ) : null}
        {stage.kind === "busy" ? (
          <Callout tone="warning" title="A conversion is already running">{BUSY_MESSAGE}</Callout>
        ) : null}
        {stage.kind === "interrupted" ? (
          <Callout tone="danger" title={stage.cancelled ? "Verification was cancelled" : "The conversion stopped early"}>
            {stage.left === null ? UNKNOWN_STATE_MESSAGE : interruptedText(stage.left)}
            {stage.message ? <span className="mt-1 block break-words">{`Details: ${stage.message}`}</span> : null}
          </Callout>
        ) : null}
      </div>
    );
    if (stage.kind === "running") {
      footer = (
        <Button variant="secondary" onClick={() => { stopRef.current = true; setAnnouncement("Stopping after this batch."); }}>Stop after this batch</Button>
      );
    } else if (stage.kind === "paused") {
      footer = (
        <>
          <Button variant="secondary" onClick={close}>Close</Button>
          <Button onClick={() => void runFrom(converted, failed, total, resumed)}>Continue</Button>
        </>
      );
    } else if (stage.kind === "interrupted" && stage.left !== null && stage.left > 0) {
      const left = stage.left;
      footer = (
        <>
          <Button variant="secondary" onClick={close}>Close</Button>
          <Button onClick={() => continueAfterInterruption(left)}>Continue</Button>
        </>
      );
    } else if (stage.kind === "done" && left > 0) {
      footer = (
        <>
          <Button variant="secondary" onClick={close}>Close</Button>
          <Button onClick={() => { reset(); void preview.refetch(); }}>Try again</Button>
        </>
      );
    } else {
      footer = <Button onClick={close}>Close</Button>;
    }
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
