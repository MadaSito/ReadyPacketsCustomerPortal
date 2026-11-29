/**
 * Increment 10 (D1): every server DTO that returns a status tone also returns the resolved colour —
 * the pinned state's colour, else the Order statuses page (catalogue) colour, else null. Real MySQL.
 * All data SYNTHETIC (Zeus Greene, project "Ice Queen").
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
import { ordersRouter } from "./router.js";
import { orders, orderStatusCatalog, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { STANDARD_V3_DEFINITION } from "./stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";
import { workflowDefinitionSchema } from "./workflowTypes.js";

let t: TestDb;
let h: TestHarness;
let mod: OrdersModule;
let admin: TestUser;
let customer: TestUser;
let apiProvider: { get?: (id: string, caller: unknown) => Promise<unknown>; list: (query: unknown, caller: unknown) => Promise<{ items: { id: string; status: unknown }[] }> } | null = null;

const caller = createCallerFactory(ordersRouter);
const as = (session: SessionPrincipal) => caller({ services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });

beforeAll(async () => {
  t = await createTestDb({ schema: ordersTestSchema });
  h = createTestDeps({ db: t.db });
  mod = createOrdersModule(h.deps);
  Object.assign(h.services, {
    orders: mod,
    identity: fakeIdentity(h, t.db),
    publicApi: { registerProvider: (_key: string, provider: typeof apiProvider) => void (apiProvider = provider) },
  });
  mod.init?.();
  admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  customer = await insertUser(h, t.db);
}, 120_000);

afterAll(async () => {
  await t?.cleanup();
});

describe("D1 resolved status colour in server DTOs", () => {
  it("state colour wins, else the catalogue colour, else null — on list, detail, summary, history, transitions, search, group and API v1", async () => {
    // awaiting_payment has its own colour on the pinned version; the next status follows the catalogue.
    const definition = workflowDefinitionSchema.parse({
      ...STANDARD_V3_DEFINITION,
      states: STANDARD_V3_DEFINITION.states.map((state) => (state.key === "awaiting_payment" ? { ...state, color: "teal" } : state)),
    });
    const [workflow] = await t.db.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: "wf_ice_queen_colour", name: "Ice Queen colours" }).$returningId();
    const [pinned] = await t.db.insert(orderWorkflowVersions).values({ publicId: ulid(), workflowId: workflow!.id, versionNumber: 1, createdByUserId: admin.id, definition }).$returningId();
    const orderId = ulid();
    await t.db.insert(orders).values({
      publicId: orderId, reference: "RPCUS-A1B2CJJG5", projectName: "Ice Queen", ownerUserId: customer.id, workflowVersionId: pinned!.id,
      statusKey: "awaiting_payment", subtotalMinor: 1000, totalMinor: 1000, currency: "USD", paymentState: "unpaid",
    });
    await mod.statusCatalog.ensureSeeded();
    await t.db.update(orderStatusCatalog).set({ color: "teal" }).where(eq(orderStatusCatalog.key, "awaiting_payment"));

    const buyer = as(customer.principal);
    const before = await buyer.get({ orderId });
    expect(before.statusColor).toBe("teal");

    await t.db.transaction((tx) =>
      mod.payments.onInvoicePaidInTx({ orderPublicId: orderId, invoicePublicId: ulid(), paidAt: h.clock.now(), method: "manual", amountMinor: 1000, currency: "USD" }, tx));
    const [row] = await t.db.select({ statusKey: orders.statusKey }).from(orders).where(eq(orders.publicId, orderId));
    const nextKey = row!.statusKey;
    expect(nextKey).not.toBe("awaiting_payment");
    const nextTone = definition.states.find((state) => state.key === nextKey)!.tone;

    // No catalogue colour yet → null (tone colour).
    expect((await buyer.get({ orderId })).statusColor).toBeNull();
    // A catalogue colour shows at once on every DTO.
    await t.db.update(orderStatusCatalog).set({ color: "purple" }).where(eq(orderStatusCatalog.key, nextKey));
    // The state colour wins over the catalogue for awaiting_payment.
    await t.db.update(orderStatusCatalog).set({ color: "red" }).where(eq(orderStatusCatalog.key, "awaiting_payment"));

    const detail = await buyer.get({ orderId });
    expect(detail).toMatchObject({ statusTone: nextTone, statusColor: "purple" });
    const paid = detail.history.find((entry) => entry.toStatus === nextKey)!;
    expect(paid).toMatchObject({ fromColor: "teal", toTone: nextTone, toColor: "purple" });
    expect(typeof paid.fromTone).toBe("string");
    for (const option of detail.transitions) {
      expect(typeof option.tone).toBe("string");
      expect(option.color === null || typeof option.color === "string").toBe(true);
    }
    expect(detail.group.orders[0]).toMatchObject({ statusTone: nextTone, statusColor: "purple" });

    const list = await buyer.list({});
    expect(list.items.find((item) => item.publicId === orderId)).toMatchObject({ statusTone: nextTone, statusColor: "purple" });
    expect(await buyer.summary({ orderId })).toMatchObject({ statusTone: nextTone, statusColor: "purple" });

    const [order] = await t.db.select({ id: orders.id }).from(orders).where(eq(orders.publicId, orderId));
    const history = await mod.listStatusTransitions(order!.id, { limit: 10, customerView: true });
    expect(history.items[0]).toMatchObject({ from: "awaiting_payment", fromColor: "teal", to: nextKey, toTone: nextTone, toColor: "purple" });

    expect((await mod.searchOrders(customer.principal, "Ice Queen"))[0]).toMatchObject({ publicId: orderId, statusTone: nextTone, statusColor: "purple" });

    expect(apiProvider).not.toBeNull();
    const api = await apiProvider!.list({ cursor: null, limit: 10, filter: {} }, { kind: "api_key" });
    expect(api.items.find((item) => item.id === orderId)!.status).toEqual({ key: nextKey, label: expect.any(String), tone: nextTone, color: "purple" });
  });
});
