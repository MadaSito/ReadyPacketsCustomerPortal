/**
 * Increment 19: "Open SharePoint folder" on the admin and staff order page (docs/engineering/INCREMENT_19_CONTRACT.md).
 * `links` lists the order's folders per connection and route with no Graph call. `openLink` re-derives one target on the
 * server, makes one read-only lookup through the Graph adapter and returns the validated provider address. Nothing
 * from input becomes a path. The address is never stored, cached, logged or audited.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { roleHasCapability } from "../../../shared/capabilities.js";
import type { ModuleDeps } from "../../container.js";
import { DomainError, forbidden, notFound } from "../../core/errors.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import {
  type FolderLinkReason, type FolderLinkTarget, type OrderFolderStateView, type StorageAdapter, StorageAdapterError,
} from "./contracts.js";
import { type OrderFolderDestination, type OrderFolderResolveProbe, type OrderFolderResolver, orderFolderPlanHash } from "./orderFolders.js";
import { validateFolderLinkUrl } from "./orderFolderLinkUrl.js";
import { storageOrderFolderSets as folderSets } from "./schema.js";
import { storagePublicId } from "./validation.js";

type Connection = OrderFolderDestination["connection"];
type Route = OrderFolderStateView["route"];

const ROUTES = ["order_files", "phase_files", "order_folders"] as const satisfies readonly Route[];
const MAX_ITEMS = 16;
export const FOLDER_LINK_LIMITS = {
  /** Per-connection in-process token bucket (DL3). */
  bucketSize: 30, bucketPerMinute: 30,
  /** Cool-down after a Graph 429/503 (R11), seconds. */
  coolDownDefault: 30, coolDownMin: 5, coolDownMax: 300,
} as const;

export const folderLinksInput = z.strictObject({ orderPublicId: storagePublicId });
export const openFolderLinkInput = z.strictObject({
  orderPublicId: storagePublicId,
  targetId: z.string().max(80).regex(/^[0-9A-HJKMNP-TV-Z]{26}:(?:order_files|phase_files|order_folders)$/u),
});

const MESSAGES: Record<FolderLinkReason, string> = {
  STORAGE_FOLDER_LINK_NO_DESTINATION: "No Microsoft 365 library is connected to this order.",
  STORAGE_FOLDER_LINK_NO_ORDER_FOLDER: "This workflow's storage folder has no folder for each order, so there is no order folder to open.",
  STORAGE_FOLDER_LINK_NOT_CREATED: "The order's folder hasn't been created in Microsoft 365 yet.",
  STORAGE_FOLDER_LINK_NO_PATH: "No folder can be built for this order.",
  STORAGE_FOLDER_LINK_NOT_FOUND: "The folder wasn't found in Microsoft 365. It may have been moved, renamed or deleted there.",
  STORAGE_FOLDER_LINK_DENIED: "The portal's Microsoft 365 connection can no longer read this library. Ask an administrator to check Storage connections.",
  STORAGE_FOLDER_LINK_BUSY: "Microsoft 365 is busy. Try again shortly.",
  STORAGE_FOLDER_LINK_UNAVAILABLE: "Microsoft 365 couldn't be reached. Try again later.",
  STORAGE_FOLDER_LINK_ADDRESS_REFUSED: "Microsoft 365 returned an address the portal doesn't trust, so it isn't shown. Ask an administrator to check Storage connections.",
  STORAGE_FOLDER_LINK_UNSUPPORTED: "This storage connection has no folder link.",
};

class Refusal extends Error {
  constructor(readonly reason: FolderLinkReason, readonly retryAfterSeconds?: number) { super(reason); }
}

function domainErrorOf(refusal: Refusal): DomainError {
  const { reason, retryAfterSeconds } = refusal;
  if (reason === "STORAGE_FOLDER_LINK_BUSY") {
    return new DomainError("RATE_LIMITED", reason, MESSAGES[reason], { retryAfterSeconds: retryAfterSeconds ?? FOLDER_LINK_LIMITS.coolDownDefault });
  }
  if (reason === "STORAGE_FOLDER_LINK_UNAVAILABLE") return new DomainError("UNAVAILABLE", reason, MESSAGES[reason]);
  return new DomainError("CONFLICT", reason, MESSAGES[reason]);
}

interface Target {
  connection: Connection;
  route: Route;
  segments: string[] | null;
  reason: FolderLinkReason | null;
}

const clampSeconds = (value: number | undefined) => {
  const seconds = value !== undefined && Number.isFinite(value) ? Math.ceil(value) : FOLDER_LINK_LIMITS.coolDownDefault;
  return Math.min(FOLDER_LINK_LIMITS.coolDownMax, Math.max(FOLDER_LINK_LIMITS.coolDownMin, seconds));
};

export function createOrderFolderLinks(
  deps: ModuleDeps,
  adapterFor: (row: Connection) => StorageAdapter,
  resolve: OrderFolderResolver,
) {
  const { audit, clock, db, logger, rateLimiter, services } = deps;
  const transaction = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn, { isolationLevel: "read committed" });
  // Per process; the supported install is single-node (R11).
  const coolDownUntil = new Map<string, number>();
  const buckets = new Map<string, { tokens: number; at: number }>();

  const granted = (role: SessionPrincipal["role"]) =>
    roleHasCapability(role, "orders.read_all") && roleHasCapability(role, "files.manage");

  /** R4: same as the sync tab's file actions. */
  async function authorize(principal: SessionPrincipal, orderPublicId: string, tx: Tx) {
    if (principal.state !== "full" || (principal.role !== "admin" && principal.role !== "staff") || !granted(principal.role)) {
      throw forbidden("CAPABILITY_NOT_GRANTED");
    }
    const live = await services.identity.sessions.assertCurrent(principal, tx);
    if (live.role !== principal.role || live.pendingSteps.length || !granted(live.role)) throw forbidden("CAPABILITY_NOT_GRANTED");
    await services.orders.assertCanReadOrder(principal, orderPublicId, { tx });
  }

  async function targetsOf(principal: SessionPrincipal, orderPublicId: string, tx: Tx): Promise<Target[]> {
    await authorize(principal, orderPublicId, tx);
    const probe: OrderFolderResolveProbe = {};
    const destinations = await resolve(orderPublicId, tx, false, undefined, probe);
    if (probe.noPath) return probe.noPath.map(({ connection, route }) => ({ connection, route, segments: null, reason: "STORAGE_FOLDER_LINK_NO_PATH" }));
    if (!destinations) throw notFound("ORDER_NOT_FOUND");
    const rows = destinations.length ? await tx.select().from(folderSets).where(eq(folderSets.orderPublicId, orderPublicId)) : [];
    const byConnection = new Map(rows.map((row) => [row.connectionPublicId, row]));
    const out: Target[] = [];
    for (const destination of destinations) {
      const row = byConnection.get(destination.connection.publicId);
      const created = row?.state === "created" && row.destinationVersion === destination.connection.destinationVersion &&
        row.planHash === orderFolderPlanHash(destination.paths);
      for (const anchor of destination.anchors ?? []) {
        const reason: FolderLinkReason | null = !anchor.segments
          ? anchor.route === "phase_files" ? "STORAGE_FOLDER_LINK_NOT_CREATED" : "STORAGE_FOLDER_LINK_NO_ORDER_FOLDER"
          : created ? null : "STORAGE_FOLDER_LINK_NOT_CREATED";
        out.push({ connection: destination.connection, route: anchor.route, segments: anchor.segments, reason });
      }
    }
    return out;
  }

  /** R7: order_files, phase_files, order_folders; then name, then public ID. At most 16. */
  function ordered(targets: Target[]): Target[] {
    const seen = new Set<string>();
    return [...targets]
      .sort((a, b) => ROUTES.indexOf(a.route) - ROUTES.indexOf(b.route) ||
        a.connection.name.localeCompare(b.connection.name) || a.connection.publicId.localeCompare(b.connection.publicId))
      .filter((target) => {
        const id = `${target.connection.publicId}:${target.route}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .slice(0, MAX_ITEMS);
  }

  function takeToken(connectionPublicId: string, now: number): number {
    const { bucketSize, bucketPerMinute } = FOLDER_LINK_LIMITS;
    const perMs = bucketPerMinute / 60_000;
    const current = buckets.get(connectionPublicId) ?? { tokens: bucketSize, at: now };
    const tokens = Math.min(bucketSize, current.tokens + Math.max(0, now - current.at) * perMs);
    if (tokens < 1) {
      buckets.set(connectionPublicId, { tokens, at: now });
      return Math.max(1, Math.ceil((1 - tokens) / perMs / 1000));
    }
    buckets.set(connectionPublicId, { tokens: tokens - 1, at: now });
    return 0;
  }

  async function lookup(target: Target, signal: AbortSignal): Promise<string> {
    const id = target.connection.publicId;
    const now = clock.now().getTime();
    const until = coolDownUntil.get(id);
    if (until !== undefined && until > now) throw new Refusal("STORAGE_FOLDER_LINK_BUSY", Math.ceil((until - now) / 1000));
    if (until !== undefined) coolDownUntil.delete(id);
    const wait = takeToken(id, now);
    if (wait > 0) throw new Refusal("STORAGE_FOLDER_LINK_BUSY", wait);
    let adapter: StorageAdapter;
    try {
      adapter = adapterFor(target.connection);
    } catch {
      throw new Refusal("STORAGE_FOLDER_LINK_UNAVAILABLE");
    }
    if (!adapter.folderWebUrl) throw new Refusal("STORAGE_FOLDER_LINK_UNSUPPORTED");
    let found: { itemWebUrl: string; driveWebUrl: string };
    try {
      found = await adapter.folderWebUrl(target.segments!, signal);
    } catch (error) {
      const code = error instanceof StorageAdapterError ? error.code : "PROVIDER_UNAVAILABLE";
      if (code === "RATE_LIMITED") {
        const seconds = clampSeconds((error as StorageAdapterError).retryAfterSeconds);
        coolDownUntil.set(id, clock.now().getTime() + seconds * 1000);
        throw new Refusal("STORAGE_FOLDER_LINK_BUSY", seconds);
      }
      if (code === "DESTINATION_NOT_FOUND") throw new Refusal("STORAGE_FOLDER_LINK_NOT_FOUND");
      if (code === "AUTH_FAILED" || code === "DESTINATION_DENIED") throw new Refusal("STORAGE_FOLDER_LINK_DENIED");
      if (code === "INVALID_INPUT" || code === "PATH_TOO_LONG") throw new Refusal("STORAGE_FOLDER_LINK_NO_PATH");
      throw new Refusal("STORAGE_FOLDER_LINK_UNAVAILABLE");
    }
    const siteUrl = target.connection.kind === "sharepoint" && typeof target.connection.config.siteUrl === "string"
      ? target.connection.config.siteUrl : null;
    const url = validateFolderLinkUrl({ ...found, kind: target.connection.kind, siteUrl });
    if (!url) throw new Refusal("STORAGE_FOLDER_LINK_ADDRESS_REFUSED");
    return url;
  }

  function auditIssue(principal: SessionPrincipal, orderPublicId: string, correlationId: string,
    target: Pick<Target, "route" | "connection"> | null, reason: FolderLinkReason | null) {
    return audit.record({
      eventName: "storage.order_folder.link_issued", category: "integration", action: "open_folder_link",
      outcome: reason ? "failed" : "completed", correlationId,
      actor: { role: principal.role, userId: principal.userId }, resource: { type: "order", publicId: orderPublicId },
      ...(reason ? { reasonCode: reason } : {}),
      ...(target ? { attributes: { route: target.route, library_kind: target.connection.kind } } : {}),
    });
  }

  return {
    links(principal: SessionPrincipal, { orderPublicId }: z.infer<typeof folderLinksInput>): Promise<{ items: FolderLinkTarget[] }> {
      return transaction(async (tx) => {
        const items = ordered(await targetsOf(principal, orderPublicId, tx)).map((target): FolderLinkTarget => ({
          targetId: `${target.connection.publicId}:${target.route}`, connectionName: target.connection.name,
          kind: target.connection.kind, route: target.route, primary: false,
          available: target.reason === null, reasonCode: target.reason,
        }));
        const fileRoutes = items.filter((item) => item.route !== "order_folders");
        const primary = fileRoutes.find((item) => item.available) ?? fileRoutes[0];
        if (primary) primary.primary = true;
        return { items };
      });
    },

    async openLink(principal: SessionPrincipal, input: z.infer<typeof openFolderLinkInput>, correlationId: string): Promise<{ url: string }> {
      const { orderPublicId, targetId } = input;
      // Authorisation errors propagate unaudited here (authz.access.denied covers them, R14).
      const target = await transaction(async (tx) =>
        ordered(await targetsOf(principal, orderPublicId, tx)).find((item) => `${item.connection.publicId}:${item.route}` === targetId) ?? null);
      try {
        if (!target) throw new Refusal("STORAGE_FOLDER_LINK_UNAVAILABLE");
        if (target.reason) throw new Refusal(target.reason);
        // DL3: durable per-user budget across sessions, before any Graph call.
        const verdict = await rateLimiter.consume("expensive", `storage-folder-link:u:${principal.userId}`);
        if (!verdict.allowed) throw new Refusal("STORAGE_FOLDER_LINK_BUSY", Math.max(1, verdict.retryAfterSeconds));
        const url = await lookup(target, new AbortController().signal);
        await auditIssue(principal, orderPublicId, correlationId, target, null);
        return { url };
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        // Reason code and correlation only: never the address, path, folder, site or library.
        logger.info("Order folder link refused", { reasonCode: error.reason, correlationId });
        // SL2: an audit failure on a refusal must not replace the refusal's uniform error (no url is returned either way).
        try {
          await auditIssue(principal, orderPublicId, correlationId, target, error.reason);
        } catch {
          logger.warn("Order folder link refusal audit failed", { reasonCode: error.reason, correlationId });
        }
        throw domainErrorOf(error);
      }
    },
  };
}

export type OrderFolderLinks = ReturnType<typeof createOrderFolderLinks>;
