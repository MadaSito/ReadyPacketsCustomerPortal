/** Increment 10 (D1): resolved badge colours for workflow states (state colour, else catalogue colour, else tone). Owner: orders maintainer. */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useTRPC } from "@/lib/trpc";
import { parseOrderStatusColor, resolveStatusColor, type OrderStatusColor } from "@shared/orderStatusCatalog";

/** Increment 10 (D1): catalogue colours by status key, for resolving each state's badge colour (state, else catalogue). */
export function useCatalogColors(): ReadonlyMap<string, OrderStatusColor | null> {
  const trpc = useTRPC();
  const catalog = useQuery(trpc.orders.statusCatalog.list.queryOptions({ includeRetired: true }, { retry: false, staleTime: 60_000 }));
  return useMemo(() => new Map((catalog.data ?? []).map((entry) => [entry.key, parseOrderStatusColor(entry.color)] as const)), [catalog.data]);
}

/** The badge colour a state shows: its own colour, else the catalogue colour, else null (the tone colour). */
export function stateColor(state: { key: string; color?: string | null | undefined }, catalogColors?: ReadonlyMap<string, OrderStatusColor | null>): OrderStatusColor | null {
  return resolveStatusColor(parseOrderStatusColor(state.color), catalogColors?.get(state.key) ?? null);
}
