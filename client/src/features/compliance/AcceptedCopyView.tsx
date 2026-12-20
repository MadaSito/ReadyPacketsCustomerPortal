/**
 * Increment 21 (R28, LA3, S21, S23, S25): read-only view of a stamped accepted policy copy.
 * - `bodyText` renders through `SafePolicyText` (never innerHTML).
 * - The signature block renders at the END of the document as plain escaped React text (never spliced into bodyText),
 *   so hostile names like `**x**` or `[a](javascript:alert(1))` or `<img>` render literally.
 * - Supports "Print or save as PDF" (`window.print()` with `.rp-no-print` / `.rp-print-avoid-break`) and "Copy fingerprint".
 */
import { Check, Copy, Printer } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, Callout } from "@/ui";
import { SafePolicyText } from "./shared";

export const PRINTING_ACCEPTED_COPY_CLASS = "rp-printing-accepted-copy";

export interface StampedAcceptedCopyData {
  bodyText: string;
  contentFormat: string;
  title: string;
  versionLabel: string;
  legalEntity: string;
  signerName: string | null;
  acceptedAtUtc: string;
  displayTimeZone: string;
  displayedAt: string;
  method: string;
}

export const NO_STAMPED_COPY_MESSAGE = "No stamped copy: accepted before stamped copies were available.";
export const PRE_ACCEPTANCE_STAMP_NOTE = "Your name and the date are added here when you accept.";

/** Pre-acceptance placeholder shown at the end of a stamped policy before the customer accepts (LA3). */
export function PreAcceptanceStampPlaceholder() {
  return (
    <div className="mt-4 rounded-[var(--radius-control)] border border-dashed border-line bg-surface-muted p-4 text-sm text-body">
      <p className="font-semibold text-ink">Accepted and agreed</p>
      <p className="mt-1">{PRE_ACCEPTANCE_STAMP_NOTE}</p>
    </div>
  );
}

/** Stamped signature block rendered at the end of an accepted copy (LA3, S21). Plain escaped React text only. */
export function AcceptedCopySignatureBlock({ copy }: { copy: Pick<StampedAcceptedCopyData, "legalEntity" | "signerName" | "displayedAt" | "acceptedAtUtc"> }) {
  return (
    <section
      aria-label="Accepted and agreed"
      className="rp-print-avoid-break mt-6 rounded-[var(--radius-control)] border border-line bg-surface-muted p-4 text-sm text-ink"
    >
      <p className="font-semibold text-ink">Accepted and agreed</p>
      <p className="mt-2 break-words">{copy.legalEntity}</p>
      <p className="mt-1 break-words">{`Client: ${copy.signerName ?? "Account holder"}`}</p>
      <p className="mt-1 break-words">{`Date: ${copy.displayedAt}`}</p>
      <p className="mt-0.5 break-all font-mono text-xs text-body">{`${copy.acceptedAtUtc} UTC`}</p>
    </section>
  );
}

export function AcceptedCopyView({
  copy,
  copySha256,
  headingLevel = 3,
}: {
  copy: StampedAcceptedCopyData | null;
  copySha256?: string | null;
  headingLevel?: 2 | 3 | 4;
}) {
  const [copied, setCopied] = useState(false);
  const printCleanupRef = useRef<(() => void) | null>(null);
  const Heading = `h${headingLevel}` as const;

  useEffect(() => {
    return () => {
      printCleanupRef.current?.();
      document.body.classList.remove(PRINTING_ACCEPTED_COPY_CLASS);
    };
  }, []);

  if (!copy) {
    return (
      <Callout tone="info">
        {NO_STAMPED_COPY_MESSAGE}
      </Callout>
    );
  }

  const handlePrint = () => {
    printCleanupRef.current?.();
    document.body.classList.add(PRINTING_ACCEPTED_COPY_CLASS);
    const cleanup = () => {
      window.clearTimeout(fallbackTimer);
      window.removeEventListener("afterprint", cleanup);
      document.body.classList.remove(PRINTING_ACCEPTED_COPY_CLASS);
      if (printCleanupRef.current === cleanup) {
        printCleanupRef.current = null;
      }
    };
    const fallbackTimer = window.setTimeout(cleanup, 60_000);
    printCleanupRef.current = cleanup;
    window.addEventListener("afterprint", cleanup, { once: true });
    window.print();
  };

  const copyFingerprint = async () => {
    if (!copySha256) return;
    try {
      await navigator.clipboard.writeText(copySha256);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard may be unavailable in restricted contexts; fingerprint stays selectable below.
    }
  };

  return (
    <div className="rp-accepted-copy-print-root flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Heading className="text-lg font-semibold text-ink break-words">Your accepted copy</Heading>
          <p className="mt-0.5 text-sm text-muted break-words">
            {copy.title} · {copy.versionLabel}
          </p>
        </div>
        <div className="rp-no-print flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            leadingIcon={<Printer aria-hidden="true" />}
            onClick={handlePrint}
          >
            Print or save as PDF
          </Button>
          {copySha256 ? (
            <Button
              size="sm"
              variant="secondary"
              leadingIcon={copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              onClick={() => void copyFingerprint()}
            >
              {copied ? "Fingerprint copied" : "Copy fingerprint"}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="rounded-[var(--radius-control)] border border-line bg-surface p-4 sm:p-6">
        <SafePolicyText
          bodyText={copy.bodyText}
          format={copy.contentFormat === "plain_text" ? "plain_text" : "safe_markdown"}
        />
        <AcceptedCopySignatureBlock copy={copy} />
      </div>

      {copySha256 ? (
        <div className="rp-print-avoid-break rounded-[var(--radius-control)] border border-line bg-surface-muted px-3 py-2 text-xs text-body">
          <span className="font-semibold text-ink">Fingerprint (SHA-256): </span>
          <span className="break-all font-mono">{copySha256}</span>
        </div>
      ) : null}

      <p role="status" aria-live="polite" className="sr-only">
        {copied ? "Fingerprint copied to clipboard." : ""}
      </p>
    </div>
  );
}
