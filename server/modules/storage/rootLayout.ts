/**
 * Increment 18 (R20/R21/R31): "Use customer-ID folders for existing orders".
 *
 * Existing managed roots keep their frozen legacy layout ("<name>-<id>/<order reference>") until an administrator
 * switches them. The switch re-freezes each legacy root onto the customer-ID layout (orderStorageLayout with the
 * order-pinned customer ID), keeps the earlier root encrypted in previous_root_enc (same scheme, own AAD) so it can
 * be listed to administrators, and changes NOTHING in Microsoft 365: later copies go to the customer-ID folder,
 * files already copied stay in the old folder, nothing is moved, renamed or deleted. Folders are not provisioned
 * in bulk; each order's plan is picked up lazily on its next event and only creates missing folders.
 *
 * Security: administrator + storage.manage + fresh step-up (live session check), CSRF (tRPC mutation layer), an
 * idempotency key (durable via the job queue's idempotency hash), batches with root rows FOR UPDATE. Audit carries
 * counts only; no paths, names or customer IDs reach audit, logs, SIEM or job payloads.
 */
import { createHash } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { ModuleDeps } from "../../container.js";
import { validation } from "../../core/errors.js";
import type { JobResult, SessionPrincipal, Tx } from "../../core/types.js";
import { orders } from "../orders/schema.js";
import { assertCurrentStorageAdmin } from "./authz.js";
import { decodeFrozenRoot, managedRootAad, previousRootAad, previousRootJson, type FrozenOrderRoot } from "./managedFileSync.js";
import { resolveOrderStorageCustomerRef } from "./orderCustomerRef.js";
import { storageFileCopies as legacyCopies, storageManagedFileCopies as managedCopies, storageManagedOrderRoots as roots } from "./schema.js";
import { orderFiles } from "../files/schema.js";

export const ROOT_LAYOUT_SWITCH_JOB = "storage.switch_root_layout";
export const ROOT_LAYOUT_SWITCH_EVENT = "storage.file_sync.root_layout_switched";
const BATCH = 100;
const PAGE_MAX = 50;
const PURGE_BATCH = 500;

export const rootLayoutSwitchInput = z.strictObject({
  confirm: z.literal(true),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/u),
});
export const earlierRootsInput = z.strictObject({
  cursor: z.string().regex(/^[0-9]{1,20}$/u).optional(),
  limit: z.number().int().min(1).max(PAGE_MAX).optional(),
});
const jobBody = z.strictObject({
  actorUserId: z.number().int().positive(),
  runKey: z.string().regex(/^[a-f0-9]{64}$/u),
  afterId: z.number().int().min(0),
  switched: z.number().int().min(0),
  skipped: z.number().int().min(0),
});

export interface RootLayoutStatus { legacyRoots: number; customerIdRoots: number; switchedRoots: number }
export interface EarlierRootItem {
  orderPublicId: string;
  /** Earlier folder path below each Microsoft 365 destination's root folder. Administrators only. */
  earlierPath: string;
  currentPath: string;
  switchedAt: string | null;
}

type LiveRoot = (input: { orderPublicId: string; orderReference: string; customerReference: string | null; ownerUserId: number }, tx: Tx)
  => Promise<FrozenOrderRoot | null>;

export function createRootLayoutSwitch(deps: ModuleDeps, liveRoot: LiveRoot) {
  const { db, crypto, clock, audit, jobs, services } = deps;
  const transaction = <T>(f: (tx: Tx) => Promise<T>) => db.transaction(f, { isolationLevel: "read committed" });
  const record = (tx: Tx, actorUserId: number, correlationId: string | undefined, outcome: "attempted" | "completed",
    safeCounts: Record<string, number>) => audit.record({ category: "integration", eventName: ROOT_LAYOUT_SWITCH_EVENT,
    action: "root_layout_switch", outcome, correlationId, actor: { userId: actorUserId, role: "admin" }, safeCounts }, tx);

  async function counts(tx: Tx): Promise<RootLayoutStatus> {
    const [row] = await tx.select({
      legacy: sql<number>`COALESCE(SUM(${roots.layout} = 'legacy_name'), 0)`,
      customer: sql<number>`COALESCE(SUM(${roots.layout} = 'customer_id'), 0)`,
      switched: sql<number>`COALESCE(SUM(${roots.previousRootEnc} IS NOT NULL), 0)`,
    }).from(roots);
    return { legacyRoots: Number(row?.legacy ?? 0), customerIdRoots: Number(row?.customer ?? 0), switchedRoots: Number(row?.switched ?? 0) };
  }

  /** One legacy root, locked FOR UPDATE by the caller's batch read. Returns whether it was switched. */
  async function switchOne(row: { id: number; orderPublicId: string; rootEnc: string }, tx: Tx): Promise<boolean> {
    const frozen = decodeFrozenRoot(JSON.parse(crypto.decrypt(row.rootEnc, managedRootAad(row.orderPublicId))), "legacy_name");
    if (!frozen) return false;
    const order = await services.orders.getOrderRefByPublicId(row.orderPublicId, tx).catch(() => null);
    // The root's owner binding is kept: a reassigned order stays on its frozen root.
    if (!order || order.ownerUserId !== frozen.ownerUserId) return false;
    const owner = await services.identity.getUser(order.ownerUserId, { tx }).catch(() => null);
    if (!owner || owner.status !== "active") return false;
    // The order-pinned (historical) customer ID, as route A uses it; "Convert all to standard IDs" does not move it.
    const customerReference = await resolveOrderStorageCustomerRef(services.identity, owner,
      { orderPublicId: order.publicId, refHistoryId: order.ownerRefHistoryId, createdAt: order.createdAt }, { tx, logger: deps.logger });
    // R26: an erased, missing or unusable customer ID builds no path; the root stays as it is.
    const next = await liveRoot({ orderPublicId: row.orderPublicId, orderReference: order.reference, customerReference,
      ownerUserId: frozen.ownerUserId }, tx);
    if (!next) return false;
    const previous = previousRootJson.parse({ layout: "legacy_name", customer: frozen.customer, order: frozen.order, segments: frozen.segments });
    await tx.update(roots).set({
      layout: "customer_id", layoutSwitchedAt: clock.now(),
      rootEnc: crypto.encrypt(JSON.stringify(next), managedRootAad(row.orderPublicId)),
      previousRootEnc: crypto.encrypt(JSON.stringify(previous), previousRootAad(row.orderPublicId)),
    }).where(and(eq(roots.id, row.id), eq(roots.layout, "legacy_name")));
    return true;
  }

  jobs.register(ROOT_LAYOUT_SWITCH_JOB, async (job): Promise<JobResult> => {
    const parsed = jobBody.safeParse(job.payload);
    if (!parsed.success) return { outcome: "failed", reasonCode: "STORAGE_ROOT_LAYOUT_INVALID_JOB", retryable: false };
    const body = parsed.data;
    return transaction(async (tx) => {
      await job.assertStillOwned(tx);
      const batch = await tx.select({ id: roots.id, orderPublicId: roots.orderPublicId, rootEnc: roots.rootEnc }).from(roots)
        .where(and(gt(roots.id, body.afterId), eq(roots.layout, "legacy_name"))).orderBy(asc(roots.id)).limit(BATCH).for("update");
      let { switched, skipped } = body;
      for (const row of batch) {
        let ok = false;
        try { ok = await switchOne(row, tx); } catch { ok = false; } // An undecodable row stays legacy; never logged with content.
        if (ok) switched += 1; else skipped += 1;
      }
      const last = batch.at(-1)?.id;
      if (batch.length === BATCH && last !== undefined) {
        await jobs.enqueue(ROOT_LAYOUT_SWITCH_JOB, { ...body, afterId: last, switched, skipped },
          { idempotencyKey: `root-layout-switch:${body.runKey}:${last}`, maxAttempts: 3, correlationId: job.correlationId ?? undefined }, tx);
        return { outcome: "completed", safeCounts: { switched: switched - body.switched, skipped: skipped - body.skipped } };
      }
      await record(tx, body.actorUserId, job.correlationId ?? undefined, "completed", { switched, skipped });
      return { outcome: "completed", safeCounts: { switched, skipped } };
    });
  }, { retrySafe: true }); // Each batch is one transaction and only switches rows still legacy_name.

  let attached = false;
  return {
    /** R31: customer erasure (purge) deletes every root bound to that customer, with its earlier root. Counts only. */
    init() {
      if (attached) return;
      attached = true;
      services.trash.register({
        module: "storage-managed-roots",
        async purge(entity, run) {
          if (entity.kind !== "customer") return { deleted: {} as Record<string, number> };
          // Every root bound to this customer goes: the customer's own orders (each also purged by order purge) and
          // orders reassigned to someone else whose frozen root still names this customer. A legacy root holds the
          // display name, so it must not outlive the erasure. The owner binding lives inside rootEnc, so rows are
          // read in id batches; an undecodable row is left alone (it never decodes to a path either).
          let deleted = 0;
          let afterId = 0;
          for (;;) {
            const step = await transaction(async (tx) => {
              await run.assertCurrentInTx(tx);
              const batch = await tx.select({ id: roots.id, orderPublicId: roots.orderPublicId, rootEnc: roots.rootEnc,
                ownerUserId: orders.ownerUserId }).from(roots).leftJoin(orders, eq(orders.publicId, roots.orderPublicId))
                .where(gt(roots.id, afterId)).orderBy(asc(roots.id)).limit(PURGE_BATCH); // No read lock: keeps order -> root lock order.
              const doomed: number[] = [];
              for (const row of batch) {
                let frozenOwner: number | null = null;
                try {
                  const json = JSON.parse(crypto.decrypt(row.rootEnc, managedRootAad(row.orderPublicId))) as { ownerUserId?: unknown };
                  frozenOwner = typeof json.ownerUserId === "number" ? json.ownerUserId : null;
                } catch { frozenOwner = null; }
                if (frozenOwner === entity.id || row.ownerUserId === entity.id) doomed.push(row.id);
              }
              if (doomed.length) await tx.delete(roots).where(inArray(roots.id, doomed));
              return { count: doomed.length, last: batch.at(-1)?.id, full: batch.length === PURGE_BATCH };
            });
            deleted += step.count;
            if (!step.full || step.last === undefined) break;
            afterId = step.last;
          }
          return { deleted: { storageManagedOrderRoots: deleted } };
        },
      });
    },
    async rootLayoutStatus(principal: SessionPrincipal): Promise<RootLayoutStatus> {
      return transaction(async (tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        return counts(tx);
      });
    },
    async switchRootLayout(principal: SessionPrincipal, input: z.infer<typeof rootLayoutSwitchInput>, correlationId: string) {
      const parsed = rootLayoutSwitchInput.safeParse(input);
      if (!parsed.success) throw validation("STORAGE_ROOT_LAYOUT_INPUT", "Confirm the change to continue.");
      return transaction(async (tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        // The key is scoped to the administrator; a repeat with the same key returns the same job.
        const runKey = createHash("sha256").update(`root-layout-switch:${principal.userId}:${parsed.data.idempotencyKey}`).digest("hex");
        const { legacyRoots } = await counts(tx);
        const { jobId } = await jobs.enqueue(ROOT_LAYOUT_SWITCH_JOB,
          { actorUserId: principal.userId, runKey, afterId: 0, switched: 0, skipped: 0 },
          { idempotencyKey: `root-layout-switch:${runKey}`, maxAttempts: 3, correlationId }, tx);
        await record(tx, principal.userId, correlationId, "attempted", { legacy_roots: legacyRoots });
        return { queued: true as const, jobId, legacyRoots };
      });
    },
    /** Administrators only, fresh step-up, paged by root id. The client must not keep the list after it closes. */
    async earlierRoots(principal: SessionPrincipal, input: z.infer<typeof earlierRootsInput>): Promise<{ items: EarlierRootItem[]; nextCursor: string | null }> {
      const parsed = earlierRootsInput.parse(input);
      const limit = parsed.limit ?? 25;
      return transaction(async (tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        const rows = await tx.select().from(roots).where(and(isNotNull(roots.previousRootEnc),
          parsed.cursor ? gt(roots.id, Number(parsed.cursor)) : undefined)).orderBy(asc(roots.id)).limit(limit + 1);
        const items: EarlierRootItem[] = [];
        for (const row of rows.slice(0, limit)) {
          try {
            const previous = previousRootJson.parse(JSON.parse(crypto.decrypt(row.previousRootEnc!, previousRootAad(row.orderPublicId))));
            const current = decodeFrozenRoot(JSON.parse(crypto.decrypt(row.rootEnc, managedRootAad(row.orderPublicId))), row.layout);
            items.push({ orderPublicId: row.orderPublicId, earlierPath: previous.segments.join("/"),
              currentPath: current ? current.segments.join("/") : "", switchedAt: row.layoutSwitchedAt?.toISOString() ?? null });
          } catch { /* An unreadable row is omitted, never echoed. */ }
        }
        return { items, nextCursor: rows.length > limit ? String(rows[limit - 1]!.id) : null };
      });
    },
    /**
     * Increment 18 (R29): whether a remote copy of a file (original or its derived audio) may exist, read inside the
     * caller's transaction after it locked the file rows. "true": a copy completed; "unknown": an attempt was sent and
     * its outcome is not known (in flight or ambiguous); "false": otherwise, including queued but not yet sent.
     */
    async externalCopyState(filePublicId: string, tx: Tx): Promise<"true" | "false" | "unknown"> {
      const related = await tx.select({ publicId: orderFiles.publicId }).from(orderFiles)
        .where(or(eq(orderFiles.publicId, filePublicId), eq(orderFiles.derivedFromPublicId, filePublicId)));
      const ids = [...new Set([filePublicId, ...related.map((row) => row.publicId)])];
      const routeA = await tx.select({ state: legacyCopies.state, reasonCode: legacyCopies.reasonCode }).from(legacyCopies)
        .where(inArray(legacyCopies.filePublicId, ids));
      const managed = await tx.select({ state: managedCopies.state }).from(managedCopies).where(inArray(managedCopies.sourcePublicId, ids));
      if (routeA.some((row) => row.state === "copied") || managed.some((row) => row.state === "copied")) return "true";
      const ambiguous = (code: string | null) => !!code && /UNKNOWN|UNCERTAIN|AMBIGUOUS/u.test(code);
      if (routeA.some((row) => row.state === "copying" || (row.state === "failed" && ambiguous(row.reasonCode))) ||
          managed.some((row) => row.state === "copying" || row.state === "unknown")) return "unknown";
      return "false";
    },
  };
}
