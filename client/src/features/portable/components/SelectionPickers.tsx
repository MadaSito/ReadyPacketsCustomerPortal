import { useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { PackageSearch, Users } from "lucide-react";
import {
  Badge,
  Button,
  Callout,
  DateTime,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Select,
  Skeleton,
  Tabs,
} from "@/ui";
import {
  CUSTOMER_STATUS_OPTIONS,
  PORTABLE_SCOPE_EXPLANATION,
  type CustomerFilter,
  type CustomerStatus,
  type OrderFilter,
  type PortableSelectionApi,
  type RecordsSelection,
} from "../api";

export type CustomerSelectionState =
  | { mode: "ids"; ids: Set<string> }
  | { mode: "filter"; filter: CustomerFilter; expectedCount: number; token: string };

export type OrderSelectionState =
  | { mode: "ids"; ids: Set<string> }
  | { mode: "filter"; filter: OrderFilter; expectedCount: number; token: string };

export interface PickerSelectionState {
  customers: CustomerSelectionState;
  orders: OrderSelectionState;
}

export function createEmptyPickerSelection(): PickerSelectionState {
  return {
    customers: { mode: "ids", ids: new Set() },
    orders: { mode: "ids", ids: new Set() },
  };
}

export function selectionCount(part: CustomerSelectionState | OrderSelectionState): number {
  return part.mode === "filter" ? part.expectedCount : part.ids.size;
}

export function buildRecordsSelection(state: PickerSelectionState): RecordsSelection | null {
  const customers =
    state.customers.mode === "filter"
      ? { filter: state.customers.filter, expectedCount: state.customers.expectedCount, token: state.customers.token }
      : state.customers.ids.size > 0
        ? { ids: [...state.customers.ids] }
        : undefined;

  const orders =
    state.orders.mode === "filter"
      ? { filter: state.orders.filter, expectedCount: state.orders.expectedCount, token: state.orders.token }
      : state.orders.ids.size > 0
        ? { ids: [...state.orders.ids] }
        : undefined;

  if (!customers && !orders) return null;
  return { kind: "records", ...(customers ? { customers } : {}), ...(orders ? { orders } : {}) };
}

function cleanCustomerFilter(draft: { query: string; status: string }): CustomerFilter {
  const out: CustomerFilter = {};
  const q = draft.query.trim();
  if (q) out.query = q;
  if (draft.status) out.status = draft.status as CustomerStatus;
  return out;
}

function cleanOrderFilter(draft: {
  referencePrefix: string;
  customerId: string;
  status: string;
  from: string;
  to: string;
}): OrderFilter {
  const out: OrderFilter = {};
  const ref = draft.referencePrefix.trim();
  if (ref) out.referencePrefix = ref;
  const cust = draft.customerId.trim();
  if (cust) out.customerId = cust;
  const st = draft.status.trim();
  if (st) out.status = st;
  if (draft.from) out.from = new Date(`${draft.from}T00:00:00.000Z`).toISOString();
  if (draft.to) out.to = new Date(`${draft.to}T23:59:59.999Z`).toISOString();
  return out;
}

export function SelectionPickers({
  api,
  value,
  onChange,
}: {
  api: PortableSelectionApi;
  value: PickerSelectionState;
  onChange: (next: PickerSelectionState) => void;
}) {
  const [activeTab, setActiveTab] = useState("customers");
  const [announcement, setAnnouncement] = useState("");

  const customerCount = selectionCount(value.customers);
  const orderCount = selectionCount(value.orders);

  function announce(message: string) {
    setAnnouncement(message);
  }

  return (
    <div className="space-y-4">
      <Callout tone="info" title="What each selection includes">
        <ul className="list-disc space-y-1 pl-4 text-sm">
          <li>{PORTABLE_SCOPE_EXPLANATION.customer}</li>
          <li>{PORTABLE_SCOPE_EXPLANATION.order}</li>
        </ul>
      </Callout>

      <div className="rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <p className="font-semibold text-ink">Current selection</p>
            <p className="text-body">
              {customerCount === 0 && orderCount === 0 ? (
                "No customers or orders selected yet."
              ) : (
                <>
                  {value.customers.mode === "filter"
                    ? `All ${value.customers.expectedCount.toLocaleString()} matching customers`
                    : `${customerCount.toLocaleString()} ${customerCount === 1 ? "customer" : "customers"}`}
                  {" · "}
                  {value.orders.mode === "filter"
                    ? `All ${value.orders.expectedCount.toLocaleString()} matching orders`
                    : `${orderCount.toLocaleString()} ${orderCount === 1 ? "order" : "orders"}`}
                </>
              )}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {customerCount > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  onChange({ ...value, customers: { mode: "ids", ids: new Set() } });
                  announce("Customer selection cleared.");
                }}
              >
                Clear customers
              </Button>
            ) : null}
            {orderCount > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  onChange({ ...value, orders: { mode: "ids", ids: new Set() } });
                  announce("Order selection cleared.");
                }}
              >
                Clear orders
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>

      <Tabs
        label="Record picker"
        value={activeTab}
        onValueChange={setActiveTab}
        items={[
          {
            value: "customers",
            label: customerCount > 0 ? `Customers (${customerCount})` : "Customers",
            content: (
              <CustomerPicker
                api={api}
                selection={value.customers}
                onSelectionChange={(customers, msg) => {
                  onChange({ ...value, customers });
                  announce(msg);
                }}
              />
            ),
          },
          {
            value: "orders",
            label: orderCount > 0 ? `Orders (${orderCount})` : "Orders",
            content: (
              <OrderPicker
                api={api}
                selection={value.orders}
                onSelectionChange={(orders, msg) => {
                  onChange({ ...value, orders });
                  announce(msg);
                }}
              />
            ),
          },
        ]}
      />
    </div>
  );
}

function CustomerPicker({
  api,
  selection,
  onSelectionChange,
}: {
  api: PortableSelectionApi;
  selection: CustomerSelectionState;
  onSelectionChange: (next: CustomerSelectionState, announcement: string) => void;
}) {
  const [draftQuery, setDraftQuery] = useState("");
  const [draftStatus, setDraftStatus] = useState("");
  const [filter, setFilter] = useState<CustomerFilter>({});
  const [cursors, setCursors] = useState<string[]>([]);

  const filterKey = useMemo(() => JSON.stringify(filter), [filter]);
  const cursor = cursors.at(-1);

  const listQuery = useQuery({
    queryKey: ["portable", "selection", "customers", filterKey, cursor ?? ""],
    queryFn: () => api.customers({ filter, cursor, limit: 25 }),
  });

  const countQuery = useQuery({
    queryKey: ["portable", "selection", "customers", "count", filterKey],
    queryFn: () => api.preview({ selection: { kind: "records", countOnly: { customers: filter } } }),
  });
  const matchCount = countQuery.data?.matches.customers ?? null;
  const countLoading = countQuery.isPending;

  function applyFilter(event: FormEvent) {
    event.preventDefault();
    setCursors([]);
    setFilter(cleanCustomerFilter({ query: draftQuery, status: draftStatus }));
  }

  function resetFilter() {
    setDraftQuery("");
    setDraftStatus("");
    setCursors([]);
    setFilter({});
  }

  function toggleRow(id: string, name: string, checked: boolean) {
    const next = new Set(selection.mode === "ids" ? selection.ids : []);
    if (checked) next.add(id);
    else next.delete(id);
    onSelectionChange(
      { mode: "ids", ids: next },
      `${name} ${checked ? "selected" : "deselected"}. ${next.size} ${next.size === 1 ? "customer" : "customers"} selected.`,
    );
  }

  const rows = listQuery.data?.items ?? [];

  return (
    <div className="space-y-4 pt-2">
      <form onSubmit={applyFilter} className="grid gap-3 sm:grid-cols-3 sm:items-end">
        <Field label="Search customers" hint="Exact e-mail, customer ID prefix, or name prefix">
          <Input
            value={draftQuery}
            onChange={(e) => setDraftQuery(e.target.value)}
            maxLength={120}
            placeholder="Name, ID prefix, or e-mail"
          />
        </Field>
        <Field label="Customer status">
          <Select
            value={draftStatus}
            onChange={(e) => setDraftStatus(e.target.value)}
            options={[...CUSTOMER_STATUS_OPTIONS]}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="secondary">Apply filter</Button>
          <Button type="button" variant="ghost" onClick={resetFilter}>Reset</Button>
        </div>
      </form>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-line bg-surface-soft px-3 py-2 text-sm">
        {countLoading ? (
          <span className="text-muted">Counting matching customers…</span>
        ) : matchCount?.capped ? (
          <span className="text-body">
            More than 500 customers match this filter. Narrow the filter to select all matching.
          </span>
        ) : matchCount && matchCount.count > 0 && matchCount.token ? (
          <>
            <span className="text-body">
              {matchCount.count.toLocaleString()} {matchCount.count === 1 ? "customer matches" : "customers match"} this filter.
            </span>
            <Button
              type="button"
              variant={selection.mode === "filter" ? "primary" : "secondary"}
              size="sm"
              onClick={() => {
                if (!matchCount.token) return;
                onSelectionChange(
                  { mode: "filter", filter, expectedCount: matchCount.count, token: matchCount.token },
                  `All ${matchCount.count.toLocaleString()} matching customers selected.`,
                );
              }}
            >
              Select all {matchCount.count.toLocaleString()} matching customers
            </Button>
          </>
        ) : (
          <span className="text-muted">0 customers match this filter.</span>
        )}
      </div>

      {selection.mode === "filter" ? (
        <Callout tone="info" title={`All ${selection.expectedCount.toLocaleString()} matching customers selected`}>
          The server will re-run this filter when the export starts. Tick individual rows below to switch to manual row selection.
        </Callout>
      ) : null}

      {listQuery.isPending ? (
        <Skeleton lines={5} />
      ) : listQuery.error ? (
        <ErrorState
          title="Customers could not load"
          error={listQuery.error}
          onRetry={() => void listQuery.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyState
          headingLevel={3}
          icon={Users}
          title="No matching customers"
          description="Try a different search term or clear the status filter."
        />
      ) : (
        <div className="overflow-x-auto rounded-[var(--radius-card)] border border-line bg-surface">
          <table className="block w-full border-collapse text-left text-sm md:table">
            <caption className="sr-only">Customers available for portable export</caption>
            <thead className="hidden border-b border-line bg-surface-soft text-xs font-semibold uppercase tracking-wide text-muted md:table-header-group">
              <tr className="md:table-row">
                <th scope="col" className="px-3 py-2">Select</th>
                <th scope="col" className="px-3 py-2">Customer</th>
                <th scope="col" className="px-3 py-2">Customer ID</th>
                <th scope="col" className="px-3 py-2">Email</th>
                <th scope="col" className="px-3 py-2">Status</th>
                <th scope="col" className="px-3 py-2">Created</th>
              </tr>
            </thead>
            <tbody className="block divide-y divide-line md:table-row-group">
              {rows.map((row) => {
                const checked = selection.mode === "filter" || selection.ids.has(row.customerId);
                const id = `pick-customer-${row.customerId}`;
                return (
                  <tr key={row.customerId} className="block space-y-1.5 p-3 md:table-row md:space-y-0 md:p-0">
                    <td className="block align-middle md:table-cell md:px-3 md:py-2.5">
                      <label htmlFor={id} className="inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-2 md:min-h-0 md:min-w-0">
                        <input
                          id={id}
                          type="checkbox"
                          className="size-4 accent-[var(--color-action)]"
                          aria-label={`Select customer ${row.name}`}
                          checked={checked}
                          onChange={(e) => toggleRow(row.customerId, row.name, e.target.checked)}
                        />
                        <span className="font-medium text-ink [overflow-wrap:anywhere] md:hidden">{row.name}</span>
                      </label>
                    </td>
                    <td className="hidden align-middle font-medium text-ink [overflow-wrap:anywhere] md:table-cell md:px-3 md:py-2.5">
                      {row.name}
                    </td>
                    <td className="block align-middle font-mono text-xs text-body [overflow-wrap:anywhere] md:table-cell md:px-3 md:py-2.5">
                      <span className="mr-1 font-sans font-medium text-muted md:hidden">Customer ID:</span>
                      {row.customerRef ?? "—"}
                    </td>
                    <td className="block align-middle text-xs text-body [overflow-wrap:anywhere] md:table-cell md:px-3 md:py-2.5">
                      <span className="mr-1 font-medium text-muted md:hidden">Email:</span>
                      {row.email}
                    </td>
                    <td className="block align-middle md:table-cell md:px-3 md:py-2.5">
                      <Badge tone={row.status === "active" ? "success" : "neutral"}>{row.status}</Badge>
                    </td>
                    <td className="block align-middle text-xs text-muted md:table-cell md:px-3 md:py-2.5">
                      <span className="mr-1 font-medium md:hidden">Created:</span>
                      <DateTime value={row.createdAt} format="date" />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {cursors.length > 0 || listQuery.data?.nextCursor ? (
        <nav aria-label="Customer picker pages" className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="ghost"
            disabled={cursors.length === 0}
            onClick={() => setCursors((prev) => prev.slice(0, -1))}
          >
            Previous page
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={!listQuery.data?.nextCursor}
            onClick={() => {
              const next = listQuery.data?.nextCursor;
              if (next) setCursors((prev) => [...prev, next]);
            }}
          >
            Next page
          </Button>
        </nav>
      ) : null}
    </div>
  );
}

function OrderPicker({
  api,
  selection,
  onSelectionChange,
}: {
  api: PortableSelectionApi;
  selection: OrderSelectionState;
  onSelectionChange: (next: OrderSelectionState, announcement: string) => void;
}) {
  const [draftRef, setDraftRef] = useState("");
  const [draftCustomerId, setDraftCustomerId] = useState("");
  const [draftStatus, setDraftStatus] = useState("");
  const [draftFrom, setDraftFrom] = useState("");
  const [draftTo, setDraftTo] = useState("");
  const [filter, setFilter] = useState<OrderFilter>({});
  const [cursors, setCursors] = useState<string[]>([]);

  const filterKey = useMemo(() => JSON.stringify(filter), [filter]);
  const cursor = cursors.at(-1);

  const listQuery = useQuery({
    queryKey: ["portable", "selection", "orders", filterKey, cursor ?? ""],
    queryFn: () => api.orders({ filter, cursor, limit: 25 }),
  });

  const countQuery = useQuery({
    queryKey: ["portable", "selection", "orders", "count", filterKey],
    queryFn: () => api.preview({ selection: { kind: "records", countOnly: { orders: filter } } }),
  });
  const matchCount = countQuery.data?.matches.orders ?? null;
  const countLoading = countQuery.isPending;

  function applyFilter(event: FormEvent) {
    event.preventDefault();
    setCursors([]);
    setFilter(
      cleanOrderFilter({
        referencePrefix: draftRef,
        customerId: draftCustomerId,
        status: draftStatus,
        from: draftFrom,
        to: draftTo,
      }),
    );
  }

  function resetFilter() {
    setDraftRef("");
    setDraftCustomerId("");
    setDraftStatus("");
    setDraftFrom("");
    setDraftTo("");
    setCursors([]);
    setFilter({});
  }

  function toggleRow(id: string, reference: string, checked: boolean) {
    const next = new Set(selection.mode === "ids" ? selection.ids : []);
    if (checked) next.add(id);
    else next.delete(id);
    onSelectionChange(
      { mode: "ids", ids: next },
      `Order ${reference} ${checked ? "selected" : "deselected"}. ${next.size} ${next.size === 1 ? "order" : "orders"} selected.`,
    );
  }

  const rows = listQuery.data?.items ?? [];

  return (
    <div className="space-y-4 pt-2">
      <form onSubmit={applyFilter} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Order reference prefix">
          <Input
            value={draftRef}
            onChange={(e) => setDraftRef(e.target.value)}
            maxLength={32}
            placeholder="e.g. RP-2026"
          />
        </Field>
        <Field label="Customer public ID">
          <Input
            value={draftCustomerId}
            onChange={(e) => setDraftCustomerId(e.target.value)}
            maxLength={26}
            placeholder="Optional 26-character ULID"
          />
        </Field>
        <Field label="Order status key">
          <Input
            value={draftStatus}
            onChange={(e) => setDraftStatus(e.target.value)}
            maxLength={48}
            placeholder="e.g. in_progress"
          />
        </Field>
        <Field label="Created from">
          <Input type="date" value={draftFrom} onChange={(e) => setDraftFrom(e.target.value)} />
        </Field>
        <Field label="Created to">
          <Input type="date" value={draftTo} onChange={(e) => setDraftTo(e.target.value)} />
        </Field>
        <div className="flex flex-wrap items-end gap-2">
          <Button type="submit" variant="secondary">Apply filter</Button>
          <Button type="button" variant="ghost" onClick={resetFilter}>Reset</Button>
        </div>
      </form>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-line bg-surface-soft px-3 py-2 text-sm">
        {countLoading ? (
          <span className="text-muted">Counting matching orders…</span>
        ) : matchCount?.capped ? (
          <span className="text-body">
            More than 500 orders match this filter. Narrow the filter to select all matching.
          </span>
        ) : matchCount && matchCount.count > 0 && matchCount.token ? (
          <>
            <span className="text-body">
              {matchCount.count.toLocaleString()} {matchCount.count === 1 ? "order matches" : "orders match"} this filter.
            </span>
            <Button
              type="button"
              variant={selection.mode === "filter" ? "primary" : "secondary"}
              size="sm"
              onClick={() => {
                if (!matchCount.token) return;
                onSelectionChange(
                  { mode: "filter", filter, expectedCount: matchCount.count, token: matchCount.token },
                  `All ${matchCount.count.toLocaleString()} matching orders selected.`,
                );
              }}
            >
              Select all {matchCount.count.toLocaleString()} matching orders
            </Button>
          </>
        ) : (
          <span className="text-muted">0 orders match this filter.</span>
        )}
      </div>

      {selection.mode === "filter" ? (
        <Callout tone="info" title={`All ${selection.expectedCount.toLocaleString()} matching orders selected`}>
          The server will re-run this filter when the export starts. Tick individual rows below to switch to manual row selection.
        </Callout>
      ) : null}

      {listQuery.isPending ? (
        <Skeleton lines={5} />
      ) : listQuery.error ? (
        <ErrorState
          title="Orders could not load"
          error={listQuery.error}
          onRetry={() => void listQuery.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyState
          headingLevel={3}
          icon={PackageSearch}
          title="No matching orders"
          description="Try adjusting your order filters or date range."
        />
      ) : (
        <div className="overflow-x-auto rounded-[var(--radius-card)] border border-line bg-surface">
          <table className="block w-full border-collapse text-left text-sm md:table">
            <caption className="sr-only">Orders available for portable export</caption>
            <thead className="hidden border-b border-line bg-surface-soft text-xs font-semibold uppercase tracking-wide text-muted md:table-header-group">
              <tr className="md:table-row">
                <th scope="col" className="px-3 py-2">Select</th>
                <th scope="col" className="px-3 py-2">Reference</th>
                <th scope="col" className="px-3 py-2">Project</th>
                <th scope="col" className="px-3 py-2">Customer</th>
                <th scope="col" className="px-3 py-2">Status</th>
                <th scope="col" className="px-3 py-2">Created</th>
              </tr>
            </thead>
            <tbody className="block divide-y divide-line md:table-row-group">
              {rows.map((row) => {
                const checked = selection.mode === "filter" || selection.ids.has(row.orderId);
                const id = `pick-order-${row.orderId}`;
                return (
                  <tr key={row.orderId} className="block space-y-1.5 p-3 md:table-row md:space-y-0 md:p-0">
                    <td className="block align-middle md:table-cell md:px-3 md:py-2.5">
                      <label htmlFor={id} className="inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-2 md:min-h-0 md:min-w-0">
                        <input
                          id={id}
                          type="checkbox"
                          className="size-4 accent-[var(--color-action)]"
                          aria-label={`Select order ${row.reference}`}
                          checked={checked}
                          onChange={(e) => toggleRow(row.orderId, row.reference, e.target.checked)}
                        />
                        <span className="font-mono text-xs font-semibold text-ink [overflow-wrap:anywhere] md:hidden">{row.reference}</span>
                      </label>
                    </td>
                    <td className="hidden align-middle font-mono text-xs font-semibold text-ink [overflow-wrap:anywhere] md:table-cell md:px-3 md:py-2.5">
                      {row.reference}
                    </td>
                    <td className="block align-middle text-body [overflow-wrap:anywhere] md:table-cell md:px-3 md:py-2.5">
                      <span className="mr-1 text-xs font-medium text-muted md:hidden">Project:</span>
                      {row.projectName}
                      {row.inGroup ? (
                        <span className="ml-2 inline-block">
                          <Badge tone="neutral">Order group</Badge>
                        </span>
                      ) : null}
                    </td>
                    <td className="block align-middle text-xs text-body [overflow-wrap:anywhere] md:table-cell md:px-3 md:py-2.5">
                      <span className="mr-1 font-medium text-muted md:hidden">Customer:</span>
                      {row.customerName ?? "—"}
                    </td>
                    <td className="block align-middle md:table-cell md:px-3 md:py-2.5">
                      <Badge tone="info">{row.statusLabel}</Badge>
                    </td>
                    <td className="block align-middle text-xs text-muted md:table-cell md:px-3 md:py-2.5">
                      <span className="mr-1 font-medium md:hidden">Created:</span>
                      <DateTime value={row.createdAt} format="date" />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {cursors.length > 0 || listQuery.data?.nextCursor ? (
        <nav aria-label="Order picker pages" className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="ghost"
            disabled={cursors.length === 0}
            onClick={() => setCursors((prev) => prev.slice(0, -1))}
          >
            Previous page
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={!listQuery.data?.nextCursor}
            onClick={() => {
              const next = listQuery.data?.nextCursor;
              if (next) setCursors((prev) => [...prev, next]);
            }}
          >
            Next page
          </Button>
        </nav>
      ) : null}
    </div>
  );
}
