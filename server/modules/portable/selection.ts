/**
 * Increment 24 (contract A, review L4–L7): business-records selection for portable export.
 *
 *  - Pickers: one page of live customers or orders, only the fields the table shows. They need `portable.export` AND
 *    the matching list capability (`customers.read_all` / `orders.read_all`), a full session and no step-up. The
 *    audit row (`portable.selection.searched`: target, query kind, filter keys, result count; never the text) is
 *    written durably before the data is returned; no audit ⇒ no data.
 *  - Matching: the owners' single in-snapshot matchers (identity / orders), shared by preview and export.
 *  - "Select all matching": the preview returns a server token = HMAC(index key, domain tag, actor, kind, canonical
 *    filter, sorted matched public ids). The export recomputes it in its snapshot; any change in the matched set (not
 *    only its size) refuses PORTABLE_SELECTION_CHANGED.
 *  - Pre-flight: counts what the selection brings (selected customers' orders UNION whole groups of selected orders,
 *    their owners, current file versions and bytes) against the package limits before any ciphertext is written.
 */
import { timingSafeEqual } from "node:crypto";
import type { ModuleDeps } from "../../container.js";
import { DomainError, forbidden, notFound, validation } from "../../core/errors.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { roleHasCapability } from "../../../shared/capabilities.js";
import type { PortableCustomerFilter } from "../identity/index.js";
import type { PortableOrderFilter } from "../orders/index.js";
import { authorizeTransfer, PACKAGE_LIMITS, TRANSFER_MAX_BYTES, TRANSFER_MAX_OBJECTS, TRANSFER_MAX_RECORDS } from "./transferPolicy.js";

export const SELECTION_MAX_IDS = 500;
const COUNT_STOP_AT = SELECTION_MAX_IDS + 1;
const TOKEN_PURPOSE = "portable.selection.token.v1";

/** Wire filters (dates as ISO strings). */
export interface CustomerFilterInput { query?: string; status?: PortableCustomerFilter["status"] }
export interface OrderFilterInput { customerId?: string; status?: string; from?: string; to?: string; referencePrefix?: string }
export type SelectionPart<F> = { ids: string[] } | { filter: F; expectedCount: number; token: string };
export interface RecordsSelection {
  kind: "records";
  customers?: SelectionPart<CustomerFilterInput>;
  orders?: SelectionPart<OrderFilterInput>;
}
export interface CountOnlySelection { kind: "records"; countOnly: { customers?: CustomerFilterInput; orders?: OrderFilterInput } }

export type LimitName = "roots_customers" | "roots_orders" | "records_per_type" | "objects" | "object_bytes" | "total_bytes";
export const SELECTION_LIMITS: Readonly<Record<LimitName, number>> = Object.freeze({
  roots_customers: SELECTION_MAX_IDS,
  roots_orders: SELECTION_MAX_IDS,
  records_per_type: TRANSFER_MAX_RECORDS,
  objects: TRANSFER_MAX_OBJECTS,
  object_bytes: PACKAGE_LIMITS.maxObjectBytes,
  total_bytes: TRANSFER_MAX_BYTES,
});

export interface SelectionTotals { customers: number; orders: number; groupAddedOrders: number; fileVersions: number; fileBytes: number }
export interface ResolvedSelection {
  customerIds: number[];
  customerPublicIds: string[];
  orderIds: number[];
  roots: { customers: number; orders: number };
}

const customerFilter = (input: CustomerFilterInput): PortableCustomerFilter => ({
  ...(input.query?.trim() ? { query: input.query.normalize("NFC").trim() } : {}),
  ...(input.status ? { status: input.status } : {}),
});
function orderFilter(input: OrderFilterInput): PortableOrderFilter {
  const date = (value: string | undefined) => {
    if (value === undefined) return undefined;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw validation("PORTABLE_SELECTION_INVALID", "Enter valid dates.");
    return parsed;
  };
  return {
    ...(input.customerId ? { customerId: input.customerId } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(input.from ? { from: date(input.from) } : {}),
    ...(input.to ? { to: date(input.to) } : {}),
    ...(input.referencePrefix ? { referencePrefix: input.referencePrefix } : {}),
  };
}

/** Deterministic, sorted-key JSON (token input). */
function canonical(value: unknown): string {
  // N9: a Date has no own enumerable entries, so bind its instant explicitly.
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

/** N2: the query kind is decided by the text's shape only (never by which branch matched). */
export function queryKindOf(query: string | undefined): "none" | "email" | "reference" | "name" {
  const q = query?.normalize("NFC").trim() ?? "";
  if (!q) return "none";
  if (q.includes("@")) return "email";
  if (/^[A-Za-z0-9-]{1,32}$/.test(q) && /\d/.test(q)) return "reference";
  return "name";
}

export function customerFilterKeys(filter: CustomerFilterInput | undefined): string {
  return filter?.status ? "status" : "none";
}
export function orderFilterKeys(filter: OrderFilterInput | undefined): string {
  const keys = [
    filter?.customerId ? "customer" : null,
    filter?.from ? "from" : null,
    filter?.referencePrefix ? "reference_prefix" : null,
    filter?.status ? "status" : null,
    filter?.to ? "to" : null,
  ].filter((key): key is string => key !== null);
  return keys.length ? keys.join(",") : "none";
}

const tooLarge = (limit: LimitName) =>
  new DomainError("VALIDATION", "PORTABLE_SELECTION_TOO_LARGE", tooLargeMessage(limit), { limit, max: SELECTION_LIMITS[limit] });
function tooLargeMessage(limit: LimitName): string {
  switch (limit) {
    case "roots_customers": return `Select at most ${SELECTION_MAX_IDS} customers in one export.`;
    case "roots_orders": return `Select at most ${SELECTION_MAX_IDS} orders in one export.`;
    case "records_per_type": return `The selection brings more than ${TRANSFER_MAX_RECORDS.toLocaleString("en-US")} records of one kind. Make a smaller selection.`;
    case "objects": return `The selection has more than ${TRANSFER_MAX_OBJECTS.toLocaleString("en-US")} files. Make a smaller selection.`;
    case "object_bytes": return "The selection has a file larger than 128 MiB, the largest file one package can hold.";
    case "total_bytes": return "The selection's files add up to more than 192 MiB, the most one package can hold. Make a smaller selection.";
  }
}
const changed = () =>
  new DomainError("CONFLICT", "PORTABLE_SELECTION_CHANGED", "The matching records changed since you selected them. Review the selection and try again.");

export function createSelectionService(deps: ModuleDeps) {
  const identity = () => deps.services.identity;
  const orderPorts = () => deps.services.orders.portableSelection;

  async function authorizeRead(principal: SessionPrincipal, listCapability: "customers.read_all" | "orders.read_all") {
    await authorizeTransfer(deps, principal, "portable.export", false);
    if (!roleHasCapability(principal.role, listCapability)) {
      await deps.audit.record({
        category: "security", eventName: "portable.authorization.denied", action: "authorize", outcome: "denied",
        reasonCode: "CAPABILITY_NOT_GRANTED", actor: { userId: principal.userId, role: principal.role }, resource: { type: "portable_transfer" },
      });
      throw forbidden("CAPABILITY_NOT_GRANTED");
    }
  }

  function token(principal: SessionPrincipal, kind: "customers" | "orders", filter: unknown, publicIds: readonly string[]): string {
    return deps.crypto.blindIndex(canonical({ actor: principal.userPublicId, kind, filter, ids: [...publicIds].sort() }), TOKEN_PURPOSE);
  }
  const sameToken = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

  async function matchCustomers(tx: DbOrTx, filter: CustomerFilterInput) {
    return identity().matchPortableCustomersInTx(tx, customerFilter(filter), COUNT_STOP_AT);
  }
  async function matchOrders(tx: DbOrTx, filter: OrderFilterInput) {
    return orderPorts().matchInTx(tx, orderFilter(filter), COUNT_STOP_AT);
  }

  /** Resolves a records selection to internal ids inside `tx` (the snapshot). Refuses on any mismatch. */
  async function resolveInTx(tx: Tx, principal: SessionPrincipal, selection: RecordsSelection): Promise<ResolvedSelection> {
    if (!selection.customers && !selection.orders) throw validation("PORTABLE_SELECTION_INVALID", "Select at least one customer or order.");
    let customers: { userId: number; publicId: string }[] = [];
    let orders: { id: number; publicId: string }[] = [];
    const part = selection.customers;
    if (part) {
      if ("ids" in part) {
        assertIds(part.ids);
        customers = (await identity().portableCustomers(tx, null, SELECTION_MAX_IDS, part.ids)).map((c) => ({ userId: c.userId, publicId: c.publicId }));
        if (customers.length !== part.ids.length) throw notFound("PORTABLE_SELECTION_NOT_FOUND");
      } else {
        customers = await matchCustomers(tx, part.filter);
        if (customers.length > SELECTION_MAX_IDS) throw tooLarge("roots_customers");
        if (customers.length !== part.expectedCount || !sameToken(token(principal, "customers", customerFilter(part.filter), customers.map((c) => c.publicId)), part.token)) throw changed();
      }
    }
    const orderPart = selection.orders;
    if (orderPart) {
      if ("ids" in orderPart) {
        assertIds(orderPart.ids);
        orders = await orderPorts().byPublicIdsInTx(tx, orderPart.ids);
        if (orders.length !== orderPart.ids.length) throw notFound("PORTABLE_SELECTION_NOT_FOUND");
      } else {
        orders = await matchOrders(tx, orderPart.filter);
        if (orders.length > SELECTION_MAX_IDS) throw tooLarge("roots_orders");
        if (orders.length !== orderPart.expectedCount || !sameToken(token(principal, "orders", orderFilter(orderPart.filter), orders.map((o) => o.publicId)), orderPart.token)) throw changed();
      }
      // The owners' read gate, as for the legacy orders selection.
      for (const order of orders) await deps.services.orders.assertCanReadOrder(principal, order.publicId, { tx });
    }
    return {
      customerIds: customers.map((c) => c.userId),
      customerPublicIds: customers.map((c) => c.publicId),
      orderIds: orders.map((o) => o.id),
      roots: { customers: customers.length, orders: orders.length },
    };
  }

  function assertIds(ids: readonly string[]) {
    if (ids.length < 1 || ids.length > SELECTION_MAX_IDS || new Set(ids).size !== ids.length) {
      throw validation("PORTABLE_SELECTION_INVALID", `Provide 1 to ${SELECTION_MAX_IDS} distinct valid public IDs.`);
    }
  }

  /** What the resolved selection brings, measured against the package limits (first breach of each kind). */
  async function preflightInTx(tx: Tx, principal: SessionPrincipal, resolved: ResolvedSelection): Promise<{ totals: SelectionTotals; exceeded: LimitName[] }> {
    const exceeded = new Set<LimitName>();
    const closure = await orderPorts().closureInTx(tx, { customerIds: resolved.customerIds, orderIds: resolved.orderIds, stopAt: TRANSFER_MAX_RECORDS + 1 });
    if (closure.items.length > TRANSFER_MAX_RECORDS) exceeded.add("records_per_type");
    const selectedOrders = new Set(resolved.orderIds);
    const selectedCustomers = new Set(resolved.customerIds);
    const owners = new Set(resolved.customerIds);
    let groupAddedOrders = 0;
    for (const order of closure.items) {
      owners.add(order.ownerUserId);
      if (!selectedOrders.has(order.id) && !selectedCustomers.has(order.ownerUserId)) groupAddedOrders += 1;
    }
    if (owners.size > TRANSFER_MAX_RECORDS) exceeded.add("records_per_type");
    let fileVersions = 0;
    let fileBytes = 0;
    const orderIds = closure.items.map((o) => o.id);
    scan: for (let batch = 0; batch < orderIds.length; batch += 250) {
      let after: string | undefined;
      do {
        const page = await deps.services.files.portableFiles(tx, { principal, after, limit: 100, orderIds: orderIds.slice(batch, batch + 250) });
        for (const file of page.items) {
          fileVersions += 1;
          fileBytes += file.size;
          if (file.size > PACKAGE_LIMITS.maxObjectBytes) exceeded.add("object_bytes");
          if (fileVersions > TRANSFER_MAX_OBJECTS) {
            exceeded.add("objects");
            break scan;
          }
        }
        if (page.nextCursor !== null && page.nextCursor === after) break scan;
        after = page.nextCursor ?? undefined;
      } while (after !== undefined);
    }
    if (fileBytes > TRANSFER_MAX_BYTES) exceeded.add("total_bytes");
    const order: LimitName[] = ["roots_customers", "roots_orders", "records_per_type", "objects", "object_bytes", "total_bytes"];
    return {
      totals: { customers: owners.size, orders: closure.items.length, groupAddedOrders, fileVersions, fileBytes },
      exceeded: order.filter((name) => exceeded.has(name)),
    };
  }

  const snapshot = <T>(work: (tx: Tx) => Promise<T>) =>
    deps.db.transaction(work, { isolationLevel: "repeatable read", accessMode: "read only" });

  return {
    resolveInTx,
    preflightInTx,
    tooLarge,

    async customers(principal: SessionPrincipal, input: { filter?: CustomerFilterInput; cursor?: string; limit?: number }) {
      await authorizeRead(principal, "customers.read_all");
      const page = await identity().portableSelectionCustomers(deps.db, customerFilter(input.filter ?? {}), { cursor: input.cursor, limit: input.limit ?? 25 });
      await deps.audit.record({
        category: "portable_transfer", eventName: "portable.selection.searched", action: "search", outcome: "completed",
        actor: { role: principal.role, userId: principal.userId }, resource: { type: "portable_export" },
        attributes: { target: "customers", query_kind: queryKindOf(input.filter?.query), filter_keys: customerFilterKeys(input.filter) },
        safeCounts: { results: page.items.length },
      });
      return {
        items: page.items.map((c) => ({ customerId: c.publicId, customerRef: c.customerRef, name: c.name, email: c.email, status: c.status, createdAt: c.createdAt })),
        nextCursor: page.nextCursor,
      };
    },

    async orders(principal: SessionPrincipal, input: { filter?: OrderFilterInput; cursor?: string; limit?: number }) {
      await authorizeRead(principal, "orders.read_all");
      const page = await orderPorts().page(deps.db, orderFilter(input.filter ?? {}), { cursor: input.cursor, limit: input.limit ?? 25 });
      await deps.audit.record({
        category: "portable_transfer", eventName: "portable.selection.searched", action: "search", outcome: "completed",
        actor: { role: principal.role, userId: principal.userId }, resource: { type: "portable_export" },
        attributes: { target: "orders", query_kind: input.filter?.referencePrefix ? "reference" : "none", filter_keys: orderFilterKeys(input.filter) },
        safeCounts: { results: page.items.length },
      });
      return page;
    },

    async preview(principal: SessionPrincipal, input: { selection: RecordsSelection | CountOnlySelection }) {
      await authorizeRead(principal, "customers.read_all");
      await authorizeRead(principal, "orders.read_all");
      const { selection } = input;
      const result = await snapshot(async (tx) => {
        if ("countOnly" in selection) {
          const { customers, orders } = selection.countOnly;
          if (!customers && !orders) throw validation("PORTABLE_SELECTION_INVALID", "Choose customers or orders to count.");
          const count = (kind: "customers" | "orders", filter: unknown, ids: string[]) => ({
            count: Math.min(ids.length, SELECTION_MAX_IDS),
            capped: ids.length > SELECTION_MAX_IDS,
            token: ids.length > SELECTION_MAX_IDS || ids.length === 0 ? null : token(principal, kind, filter, ids),
          });
          return {
            matches: {
              customers: customers ? count("customers", customerFilter(customers), (await matchCustomers(tx, customers)).map((c) => c.publicId)) : null,
              orders: orders ? count("orders", orderFilter(orders), (await matchOrders(tx, orders)).map((o) => o.publicId)) : null,
            },
            totals: null,
            exceeded: [] as LimitName[],
          };
        }
        const resolved = await resolveInTx(tx, principal, selection);
        const plan = await preflightInTx(tx, principal, resolved);
        const capped = (n: number) => ({ count: n, capped: false, token: null });
        return {
          matches: {
            customers: selection.customers ? capped(resolved.roots.customers) : null,
            orders: selection.orders ? capped(resolved.roots.orders) : null,
          },
          totals: plan.totals,
          exceeded: plan.exceeded,
        };
      });
      await deps.audit.record({
        category: "portable_transfer", eventName: "portable.selection.previewed", action: "read", outcome: "completed",
        actor: { role: principal.role, userId: principal.userId }, resource: { type: "portable_export" },
        attributes: {
          selection_kind: "records",
          within_limits: result.exceeded.length === 0,
          ...(result.exceeded[0] ? { exceeded_limit: result.exceeded[0] } : {}),
        },
        safeCounts: {
          customers: result.totals?.customers ?? result.matches.customers?.count ?? 0,
          orders: result.totals?.orders ?? result.matches.orders?.count ?? 0,
          group_added_orders: result.totals?.groupAddedOrders ?? 0,
          files: result.totals?.fileVersions ?? 0,
          file_bytes: result.totals?.fileBytes ?? 0,
        },
      });
      return { ...result, exceeded: result.exceeded.map((limit) => ({ limit, max: SELECTION_LIMITS[limit] })) };
    },
  };
}
export type SelectionService = ReturnType<typeof createSelectionService>;
