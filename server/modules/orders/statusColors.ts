/**
 * Increment 10 (D1): resolved badge colour for a status — the pinned workflow state's colour, else the
 * catalogue colour (Order statuses page), else null (the client keeps the tone colour). Read-only.
 */
import type { DbOrTx } from "../../core/types.js";
import type { Services } from "../../container.js";
import { resolveStatusColor, type OrderStatusColor, type StatusCatalogLookup } from "../../../shared/orderStatusCatalog.js";
import type { WorkflowDefinition } from "./workflowTypes.js";

type CatalogPort = { getManyInTx?: (keys: readonly string[], tx?: DbOrTx) => Promise<Map<string, StatusCatalogLookup>> };

export interface StatusColorResolver {
  /** Catalogue colours for `keys` (missing keys / no catalogue → absent). Never throws. */
  catalogColors(db: DbOrTx, keys: readonly string[]): Promise<Map<string, OrderStatusColor | null>>;
  /** Resolved colour for one status of a pinned definition. */
  colorOf(db: DbOrTx, definition: WorkflowDefinition, statusKey: string): Promise<OrderStatusColor | null>;
  /** Resolves with an already-fetched catalogue map. */
  resolveWith(catalog: ReadonlyMap<string, OrderStatusColor | null>, definition: WorkflowDefinition, statusKey: string): OrderStatusColor | null;
}

export function stateColorOf(definition: WorkflowDefinition, statusKey: string): OrderStatusColor | null {
  const state = definition.states.find((s) => s.key === statusKey) as { color?: OrderStatusColor | null } | undefined;
  return state?.color ?? null;
}

export function createStatusColorResolver(services: Services): StatusColorResolver {
  const port = (): CatalogPort | undefined => (services as unknown as { orders?: { statusCatalog?: CatalogPort } }).orders?.statusCatalog;
  async function catalogColors(db: DbOrTx, keys: readonly string[]) {
    const out = new Map<string, OrderStatusColor | null>();
    const unique = [...new Set(keys)];
    const p = port();
    if (unique.length === 0 || !p || typeof p.getManyInTx !== "function") return out;
    try {
      for (const [key, lookup] of await p.getManyInTx(unique, db)) out.set(key, lookup.color ?? null);
    } catch {
      // Colour is presentation only: a catalogue failure leaves the tone colour.
    }
    return out;
  }
  const resolveWith = (catalog: ReadonlyMap<string, OrderStatusColor | null>, definition: WorkflowDefinition, statusKey: string) =>
    resolveStatusColor(stateColorOf(definition, statusKey), catalog.get(statusKey) ?? null);
  return {
    catalogColors,
    resolveWith,
    async colorOf(db, definition, statusKey) {
      return resolveWith(await catalogColors(db, [statusKey]), definition, statusKey);
    },
  };
}
