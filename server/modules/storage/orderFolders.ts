import { createHash } from "node:crypto";
import { and, asc, DrizzleQueryError, eq } from "drizzle-orm";
import { z } from "zod";
import { roleHasCapability } from "../../../shared/capabilities.js";
import type { ModuleDeps } from "../../container.js";
import { forbidden, notFound } from "../../core/errors.js";
import type { AuditEventInput, ClaimedJob, JobResult, SessionPrincipal, Tx } from "../../core/types.js";
import { type OrderFolderStateView, type StorageAdapter, StorageAdapterError } from "./contracts.js";
import { type storageConnections, storageOrderFolderSets as folderSets } from "./schema.js";
import { storagePublicId } from "./validation.js";

type Connection = typeof storageConnections.$inferSelect & { kind: "sharepoint" | "onedrive" };
type FolderSet = typeof folderSets.$inferSelect;
export interface OrderFolderDestination {
  connection: Connection;
  route: OrderFolderStateView["route"];
  paths: string[][];
  skippedInvalid: number;
}

export const ENSURE_ORDER_FOLDERS_JOB = "storage.ensure_order_folders";
export const orderFolderInput = z.strictObject({ orderPublicId: storagePublicId });
const MAX_TRIES = 5;
const reason = {
  order: "ORDER_NOT_LIVE", destination: "DESTINATION_INACTIVE", plan: "PLAN_CHANGED", invalid: "INVALID_FOLDER_PLAN",
  retry: "PROVIDER_RETRY", failed: "PROVIDER_FAILED",
} as const;
type StopCode = typeof reason.order | typeof reason.destination | typeof reason.plan | typeof reason.invalid;
class Stop extends Error {
  constructor(readonly code: StopCode) { super(code); }
}
const hash = (paths: string[][]) => createHash("sha256").update(JSON.stringify(paths.map((path) => JSON.stringify(path)).sort())).digest("hex");
const scope = (orderId: string) => eq(folderSets.orderPublicId, orderId);
const ownerScope = (row: FolderSet, job: ClaimedJob) => and(eq(folderSets.id, row.id), eq(folderSets.jobPublicId, job.jobId));
const mysqlError = (error: unknown) => error instanceof DrizzleQueryError ||
  (error instanceof Error && "sqlState" in error && typeof error.sqlState === "string");

export function createOrderFolders(
  deps: ModuleDeps,
  adapterFor: (row: Connection) => StorageAdapter,
  resolve: (orderPublicId: string, tx: Tx, freeze: boolean) => Promise<OrderFolderDestination[] | null>,
) {
  const { audit, clock, db, jobs, services } = deps;
  const transaction = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn, { isolationLevel: "read committed" });
  let attached = false;

  async function authorize(principal: SessionPrincipal, orderPublicId: string, tx: Tx, write: boolean) {
    const capability = write ? "files.manage" : "orders.read_all";
    if (principal.state !== "full" || (principal.role !== "admin" && principal.role !== "staff") ||
      !roleHasCapability(principal.role, capability)) throw forbidden("CAPABILITY_NOT_GRANTED");
    const live = await services.identity.sessions.assertCurrent(principal, tx);
    if (live.role !== principal.role || live.pendingSteps.length || !roleHasCapability(live.role, capability)) throw forbidden("CAPABILITY_NOT_GRANTED");
    await services.orders.assertCanReadOrder(principal, orderPublicId, { tx });
  }

  async function stage(orderPublicId: string, tx: Tx, mode: "auto" | "restored" | "manual", correlationId?: string) {
    const destinations = await resolve(orderPublicId, tx, true);
    if (!destinations) {
      if (mode === "manual") throw notFound("ORDER_NOT_FOUND");
      return 0;
    }
    if (!destinations.length) return 0;
    const entries = await tx.select().from(folderSets).where(scope(orderPublicId)).for("update");
    const previous = new Map(entries.map((row) => [row.connectionPublicId, row]));
    const next = destinations.flatMap(({ connection, paths, skippedInvalid }) => {
      const current = previous.get(connection.publicId);
      const planHash = hash(paths);
      if (mode !== "manual" && current?.destinationVersion === connection.destinationVersion && current.planHash === planHash &&
        !(mode === "restored" && current.reasonCode === reason.order)) return [];
      return [{ connectionPublicId: connection.publicId, destinationVersion: connection.destinationVersion, planHash,
        folderCount: paths.length, skippedInvalid }];
    });
    if (!next.length) return 0;
    const { jobId } = await jobs.enqueue(ENSURE_ORDER_FOLDERS_JOB, { orderPublicId }, { correlationId, maxAttempts: MAX_TRIES }, tx);
    const now = clock.now();
    for (const entry of next) {
      const values = { ...entry, state: "pending" as const, attempts: 0, reasonCode: null, finishedAt: null, updatedAt: now, jobPublicId: jobId };
      await tx.insert(folderSets).values({ ...values, orderPublicId, createdAt: now }).onDuplicateKeyUpdate({ set: values });
    }
    return next.length;
  }

  async function stageInOrderTx(orderPublicId: string, tx: Tx, restored = false) {
    try {
      await tx.transaction((savepoint) => stage(orderPublicId, savepoint, restored ? "restored" : "auto"));
    } catch (error) {
      if (mysqlError(error)) throw error;
      // An unavailable optional folder plan or queue must not roll back an order change.
      deps.logger.warn("Order folder provisioning could not be staged", { orderPublicId, reasonCode: "ORDER_FOLDERS_STAGING_UNAVAILABLE" });
    }
  }

  async function readCurrent(row: FolderSet, job: ClaimedJob, tx: Tx) {
    job.signal.throwIfAborted();
    await job.assertStillOwned(tx);
    if (!await services.orders.getOrderRefByPublicId(row.orderPublicId, tx, { forUpdate: true })) throw new Stop(reason.order);
    const [current] = await tx.select().from(folderSets).where(ownerScope(row, job)).for("update");
    if (!current || current.state !== "pending") throw new Stop(reason.plan);
    const destinations = await resolve(row.orderPublicId, tx, false);
    if (!destinations) throw new Stop(reason.order);
    const destination = destinations.find((value) => value.connection.publicId === row.connectionPublicId);
    if (!destination || destination.connection.destinationVersion !== row.destinationVersion) throw new Stop(reason.destination);
    if (hash(destination.paths) !== row.planHash) throw new Stop(reason.plan);
    if (!destination.paths.length && destination.skippedInvalid > 0) throw new Stop(reason.invalid);
    return { current, destination };
  }

  function auditWorker(row: FolderSet, job: ClaimedJob, action: "attempted" | "completed" | "failed", tx: Tx, code?: string) {
    const names = { attempted: "storage.order_folders.attempted", completed: "storage.order_folders.completed",
      failed: "storage.order_folders.failed" } as const;
    return audit.record({ eventName: names[action], category: "integration", action: "ensure_folders", outcome: action,
      actor: { role: "system" }, resource: { type: "storage_connection", publicId: row.connectionPublicId },
      orderPublicId: row.orderPublicId, jobId: job.jobId, correlationId: job.correlationId,
      safeCounts: { folders: row.folderCount, skipped_invalid: row.skippedInvalid }, ...(code ? { reasonCode: code } : {}),
    }, tx);
  }

  async function alert(row: FolderSet, job: ClaimedJob, tx: Tx, code?: string) {
    const reference = { source: "file_sync" as const, dedupKey: `order-folders:${row.orderPublicId}:${row.connectionPublicId}`, correlationId: job.correlationId };
    try {
      await tx.transaction(async (savepoint) => {
        if (code) await services.opsAlerts.emit({ ...reference, code, orderPublicId: row.orderPublicId, severity: "error",
          title: "Microsoft 365 order folders could not be created" }, savepoint);
        else await services.opsAlerts.resolve(reference, savepoint);
      });
    } catch (error) {
      if (mysqlError(error)) throw error;
      // Non-database alert failures don't overwrite the durable folder result.
    }
  }

  async function provision(row: FolderSet, job: ClaimedJob) {
    let attempts = row.attempts;
    try {
      const { connection, paths } = await transaction(async (tx) => {
        const { current, destination } = await readCurrent(row, job, tx);
        attempts = current.attempts;
        if (attempts >= MAX_TRIES) throw new StorageAdapterError("PROVIDER_UNAVAILABLE");
        attempts += 1;
        await tx.update(folderSets).set({ attempts, updatedAt: clock.now() }).where(ownerScope(row, job));
        await auditWorker(row, job, "attempted", tx);
        return destination;
      });
      const beforeWrite = () => transaction(async (tx) => { await readCurrent(row, job, tx); });
      if (paths.length) {
        let adapter: StorageAdapter;
        try { adapter = adapterFor(connection); }
        catch { throw new StorageAdapterError("NOT_CONFIGURED"); }
        for (const path of paths) {
          await beforeWrite();
          await adapter.ensureFolder(path, job.signal, beforeWrite);
        }
      }
      await transaction(async (tx) => {
        await readCurrent(row, job, tx);
        const now = clock.now();
        await tx.update(folderSets).set({ state: "created", reasonCode: null, updatedAt: now, finishedAt: now }).where(ownerScope(row, job));
        await auditWorker(row, job, "completed", tx);
        await alert(row, job, tx);
      });
      return "created";
    } catch (error) {
      job.signal.throwIfAborted();
      if (!(error instanceof Stop) && !(error instanceof StorageAdapterError)) throw error;
      return transaction(async (tx) => {
        await job.assertStillOwned(tx);
        const [current] = await tx.select().from(folderSets).where(ownerScope(row, job)).for("update");
        if (!current || current.state !== "pending") return "superseded";
        const now = clock.now();
        if (error instanceof StorageAdapterError && error.retryable && attempts < MAX_TRIES) {
          const providerDelay = error.retryAfterSeconds ?? 0;
          const delay = Math.min(86_400, Math.max(30 * 2 ** (attempts - 1), Number.isFinite(providerDelay) ? providerDelay : 0));
          const { jobId } = await jobs.enqueue(ENSURE_ORDER_FOLDERS_JOB, { orderPublicId: row.orderPublicId }, {
            runAt: new Date(now.getTime() + delay * 1000), correlationId: job.correlationId, maxAttempts: MAX_TRIES,
          }, tx);
          await tx.update(folderSets).set({ reasonCode: reason.retry, jobPublicId: jobId, updatedAt: now }).where(ownerScope(row, job));
          await auditWorker(row, job, "failed", tx, reason.retry);
          return "retry";
        }
        const code = error instanceof Stop ? error.code : reason.failed;
        const state = error instanceof Stop ? "blocked" : "failed";
        await tx.update(folderSets).set({ state, reasonCode: code, updatedAt: now, finishedAt: now }).where(ownerScope(row, job));
        await auditWorker(row, job, "failed", tx, code);
        if (code !== reason.order && code !== reason.plan) await alert(row, job, tx, code);
        return state;
      });
    }
  }

  jobs.register(ENSURE_ORDER_FOLDERS_JOB, async (job): Promise<JobResult> => {
    const input = orderFolderInput.safeParse(job.payload);
    if (!input.success) return { outcome: "failed", reasonCode: "ORDER_FOLDERS_INVALID_JOB", retryable: false };
    const pending = await db.select().from(folderSets).where(and(scope(input.data.orderPublicId),
      eq(folderSets.state, "pending"), eq(folderSets.jobPublicId, job.jobId))).orderBy(asc(folderSets.id));
    const counts = { created: 0, blocked: 0, failed: 0, retry: 0, superseded: 0 };
    for (const row of pending) counts[await provision(row, job)] += 1;
    return { outcome: "completed", safeCounts: counts };
  }, { retrySafe: true }); // Graph's conflict-fail create and case-insensitive lookup make folder provisioning idempotent.

  return {
    init() {
      if (attached) return;
      attached = true;
      services.orders.registerChangeListener((event, tx) =>
        event.kind === "deleted" ? Promise.resolve() : stageInOrderTx(event.orderPublicId, tx));
      services.trash.register({
        module: "storage-order-folders",
        async onTrashedInTx(tx, entity) {
          if (entity.kind !== "order") return;
          const now = clock.now();
          await tx.update(folderSets).set({ state: "blocked", reasonCode: reason.order, updatedAt: now, finishedAt: now })
            .where(and(scope(entity.publicId), eq(folderSets.state, "pending")));
        },
        async onRestoredInTx(tx, entity) {
          if (entity.kind === "order") await stageInOrderTx(entity.publicId, tx, true);
        },
        async purge(entity, run) {
          if (entity.kind !== "order") return { deleted: {} };
          return transaction(async (tx) => {
            await run.assertCurrentInTx(tx);
            const [result] = await tx.delete(folderSets).where(scope(entity.publicId));
            return { deleted: { storageOrderFolderSets: result.affectedRows } };
          });
        },
      });
    },
    forOrder(principal: SessionPrincipal, { orderPublicId }: z.infer<typeof orderFolderInput>): Promise<{ items: OrderFolderStateView[] }> {
      return transaction(async (tx) => {
        await authorize(principal, orderPublicId, tx, false);
        const destinations = await resolve(orderPublicId, tx, false);
        if (!destinations) throw notFound("ORDER_NOT_FOUND");
        const rows = await tx.select().from(folderSets).where(scope(orderPublicId));
        const byDestination = new Map(rows.map((row) => [row.connectionPublicId, row]));
        return { items: destinations.map(({ connection, paths, route, skippedInvalid }) => {
          const current = byDestination.get(connection.publicId);
          const row = current?.destinationVersion === connection.destinationVersion && current.planHash === hash(paths) ? current : undefined;
          return { connectionPublicId: connection.publicId, name: connection.name, kind: connection.kind, route,
            state: row?.state ?? "pending", reasonCode: row?.reasonCode ?? null, folderCount: paths.length, skippedInvalid,
            updatedAt: row?.updatedAt.toISOString() ?? null };
        }) };
      });
    },
    ensureNow(principal: SessionPrincipal, { orderPublicId }: z.infer<typeof orderFolderInput>, correlationId: string) {
      return transaction(async (tx) => {
        await authorize(principal, orderPublicId, tx, true);
        if (!await services.orders.getOrderRefByPublicId(orderPublicId, tx, { forUpdate: true })) throw notFound("ORDER_NOT_FOUND");
        const destinations = await stage(orderPublicId, tx, "manual", correlationId);
        const event: AuditEventInput = { eventName: "storage.order_folders.requested", category: "integration", action: "ensure_folders",
          outcome: "completed", correlationId, resource: { type: "order", publicId: orderPublicId },
          actor: { role: principal.role, userId: principal.userId }, safeCounts: { destinations } };
        await audit.record(event, tx);
        return { queued: destinations > 0, destinations };
      });
    },
  };
}
