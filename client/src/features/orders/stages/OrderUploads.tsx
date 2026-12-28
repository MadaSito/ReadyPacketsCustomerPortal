/**
 * Increment 15 (orders maintainer) — what the customer already provided on an order, for the customer wizard.
 * The derived wizard (workflows without phase upload actions) reads the unscoped `files.list` of the order; this
 * file turns that list into: the customer's own uploads by kind (document / audio), the uploads of the current
 * status (they make a step "Done"), and the order's uploads grouped by phase ("Your files"), so nothing the customer
 * sent disappears from their view when the order moves on. Download / Listen are files maintainer's `PhaseFileItems`.
 *
 * WCAG 2.2: every list has an accessible name; a new upload is announced politely (role="status") and focus stays
 * where it is (the upload form is not re-mounted); file names wrap at 320 px.
 */
import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@server/trpc/root";
import { Link } from "wouter";
import { useTRPC } from "@/lib/trpc";
import { Card } from "@/ui";
import { PhaseFileItems } from "../../files/PhaseFiles";

type FilesPage = inferRouterOutputs<AppRouter>["files"]["list"];
export type OrderFile = FilesPage["items"][number];

/** Pages read at most for the order's own uploads (100 each); more is offered with "Load more" in the list. */
export const ORDER_UPLOAD_PAGE_SIZE = 100;
const AUTO_PAGES = 5;

interface UploadedFileLike {
  visibility: string; deletedAt: unknown; supersededAt: unknown; category: string; contentType: string;
  /** files maintainer (increment 15): true when staff/admin published the upload (from the upload audit event). */
  uploadedByTeam?: boolean;
}

/**
 * A customer's own upload (current, customer-visible, not a deliverable, not published by our team). Only these
 * are listed under the customer's steps, named in Review and counted toward a step being "Done".
 */
export function isCustomerUpload(file: UploadedFileLike, audio: boolean): boolean {
  return file.visibility === "customer_visible" && !file.deletedAt && !file.supersededAt && file.uploadedByTeam !== true &&
    file.category !== "deliverable" && file.contentType.startsWith("audio/") === audio;
}

/** A current, customer-visible file from our team: a deliverable, or any file staff uploaded (never the customer's). */
export function isTeamDelivery(file: UploadedFileLike): boolean {
  return file.visibility === "customer_visible" && !file.deletedAt && !file.supersededAt &&
    (file.category === "deliverable" || file.uploadedByTeam === true);
}

/** The customer's uploads of one kind, optionally only those made while the order had `statusKey`. */
export function uploadsOf<F extends UploadedFileLike & { statusKey?: string | null }>(
  files: readonly F[], kind: "document" | "audio", statusKey?: string | null,
): F[] {
  return files.filter((f) => isCustomerUpload(f, kind === "audio") && (statusKey === undefined || (f.statusKey ?? null) === statusKey));
}

/** Files grouped by phase in the order the workflow lists its phases; files without a known phase come last. */
export function groupByPhase<F extends { groupStageKey?: string | null; stageKey?: string | null }>(
  files: readonly F[], phases: readonly { key: string; label: string }[],
): { key: string | null; label: string | null; files: F[] }[] {
  const keyOf = (f: F) => f.groupStageKey ?? f.stageKey ?? null;
  const known = new Set(phases.map((p) => p.key));
  const groups = phases.map((p) => ({ key: p.key as string | null, label: p.label as string | null, files: files.filter((f) => keyOf(f) === p.key) }))
    .filter((g) => g.files.length > 0);
  const rest = files.filter((f) => { const k = keyOf(f); return k === null || !known.has(k); });
  return rest.length ? [...groups, { key: null, label: null, files: rest }] : groups;
}

/** The unscoped order file list (same cache for the wizard and "Your files"); reads up to five pages by itself. */
export function useOrderFiles(orderId: string, enabled = true) {
  const trpc = useTRPC();
  const query = useInfiniteQuery({
    ...trpc.files.list.infiniteQueryOptions(
      { orderId, limit: ORDER_UPLOAD_PAGE_SIZE },
      {
        getNextPageParam: (page: { nextCursor: string | null }) => page.nextCursor,
        retry: false,
        refetchOnMount: "always",
        refetchOnWindowFocus: true,
      },
    ),
    enabled,
  });
  const pages = query.data?.pages.length ?? 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && pages > 0 && pages < AUTO_PAGES) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, pages, fetchNextPage]);
  return query;
}

/** A fixed list in the shape `PhaseFileItems` reads (one page, no paging of its own). */
const staticList = (items: OrderFile[]) => ({
  data: { pages: [{ items }] }, isPending: false, isError: false, hasNextPage: false, isFetchingNextPage: false,
  fetchNextPage: () => Promise.resolve(), refetch: () => Promise.resolve(),
});

/**
 * Politely announces a file that appeared in a list after the first render (an upload or recording finished).
 * Files that only arrive because another page of the order list was read (`pageCount` changed) are not announced.
 */
export function useAddedAnnouncement(files: readonly Pick<OrderFile, "publicId" | "displayName">[], pageCount: number): string {
  const seen = useRef<Set<string> | null>(null);
  const pagesSeen = useRef(pageCount);
  const [message, setMessage] = useState("");
  useEffect(() => {
    const ids = new Set(files.map((f) => f.publicId));
    const before = seen.current;
    const morePages = pagesSeen.current !== pageCount;
    seen.current = ids;
    pagesSeen.current = pageCount;
    if (!before || morePages) return;
    const added = files.filter((f) => !before.has(f.publicId));
    if (!added.length) return;
    setMessage(added.length === 1 ? `${added[0]!.displayName} was added to your files.` : `${added.length} files were added to your files.`);
  }, [files, pageCount]);
  return message;
}

/** The files the customer uploaded for one step (this status), with Download / Listen, under the upload form. */
export function StepUploadedFiles({ orderId, files, pageCount, label, headingLevel = 5 }: {
  orderId: string; files: OrderFile[];
  /** Pages of the order list read so far; files arriving with a new page are not announced as new uploads. */
  pageCount: number;
  label: string; headingLevel?: 4 | 5 | 6;
}) {
  const announcement = useAddedAnnouncement(files, pageCount);
  const Heading = `h${headingLevel}` as const;
  return (
    <div className="grid min-w-0 gap-2" data-step-uploads="">
      <Heading className="text-sm font-semibold text-ink">{label}</Heading>
      <PhaseFileItems files={staticList(files)} label={label} empty="Nothing uploaded yet." orderId={orderId} />
      <p role="status" aria-live="polite" className="sr-only">{announcement}</p>
    </div>
  );
}

/** File names for the review summary ("Review and submit"), one list per step. */
export function UploadedNames({ names, label }: { names: readonly string[]; label: string }) {
  if (!names.length) return null;
  return (
    <ul aria-label={label} className="mt-1 grid min-w-0 gap-0.5 text-sm text-body">
      {names.map((name, i) => <li key={`${i}:${name}`} className="min-w-0 [overflow-wrap:anywhere]">{name}</li>)}
    </ul>
  );
}

/**
 * "Your files": every document and recording the customer provided on this order, grouped by phase, at every
 * status (also after the order moved on or was completed), and the files our team delivered (customer-visible
 * deliverables). Read-only; the Files tab has every order file.
 */
export function OrderYourFiles({ orderId, headingLevel = 3 }: { orderId: string; headingLevel?: 2 | 3 | 4 }) {
  const headingId = useId();
  const files = useOrderFiles(orderId);
  const items = (files.data?.pages ?? []).flatMap((p) => p.items as OrderFile[]);
  const phases = files.data?.pages[0]?.phases ?? [];
  const mine = items.filter((f) => isCustomerUpload(f, false) || isCustomerUpload(f, true));
  const team = items.filter(isTeamDelivery);
  if (files.isPending || (!mine.length && !team.length)) return null;
  const groups = groupByPhase(mine, phases);
  const Heading = `h${headingLevel}` as const;
  const Sub = `h${Math.min(6, headingLevel + 1)}` as "h3" | "h4" | "h5";
  return (
    <section aria-labelledby={headingId} className="mb-6 min-w-0" data-your-files="">
      <Card>
        <div className="p-4 sm:p-6">
        <Heading id={headingId} className="mb-1 text-base font-semibold text-ink">Your files</Heading>
        <p className="mb-4 text-sm text-body">Documents and recordings you sent for this order, and files from our team. They stay here as your order moves on.</p>
        <div className="grid min-w-0 gap-4">
          {groups.map((g) => {
            const name = g.label ?? (groups.length > 1 ? "Other files" : null);
            const listLabel = name ? `Your files: ${name}` : "Your files";
            return (
              <div key={g.key ?? "none"} className="grid min-w-0 gap-2">
                {name ? <Sub className="text-sm font-semibold text-ink [overflow-wrap:anywhere]">{name}</Sub> : null}
                <PhaseFileItems files={staticList(g.files)} label={listLabel} empty="Nothing uploaded yet." orderId={orderId} />
              </div>
            );
          })}
          {team.length ? (
            <div className="grid min-w-0 gap-2">
              <Sub className="text-sm font-semibold text-ink">Files from our team</Sub>
              <PhaseFileItems files={staticList(team)} label="Files from our team" empty="No files from our team yet." orderId={orderId} />
            </div>
          ) : null}
        </div>
        <Link href={`/orders/${encodeURIComponent(orderId)}/files`}
          className="mt-4 inline-flex min-h-11 items-center font-semibold text-action underline underline-offset-2">
          All order files, including files from our team
        </Link>
        {files.hasNextPage && !files.isFetchingNextPage ? (
          <button type="button" className="mt-4 inline-flex min-h-11 items-center font-semibold text-action underline underline-offset-2"
            onClick={() => { void files.fetchNextPage(); }}>Load more files</button>
        ) : null}
        </div>
      </Card>
    </section>
  );
}
