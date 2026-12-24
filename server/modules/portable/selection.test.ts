/**
 * Increment 24 (contract A, review L4–L7): business-records selection for portable export.
 * Synthetic data only (example.test addresses, fixture names).
 */
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { ROLE_CAPABILITIES, type Capability } from "../../../shared/capabilities.js";
import { createBillingProfileModule } from "../billingProfile/index.js";
import * as billingProfileSchema from "../billingProfile/schema.js";
import { orderPolicyAcceptances } from "../compliance/acceptanceSchema.js";
import { createComplianceModule } from "../compliance/index.js";
import { policyEnforcementActions, policyEnforcementPreferences } from "../compliance/policyEnforcementSchema.js";
import { policyAcceptances, policyDocuments, policyVersions } from "../compliance/schema.js";
import { createFilesModule } from "../files/index.js";
import * as filesSchema from "../files/schema.js";
import { effectiveMatchRawBudget, MATCH_RAW_BUDGET } from "../identity/admin.js";
import { createIdentityModule } from "../identity/index.js";
import { factoryResetRuns } from "../factoryReset/schema.js";
import * as identitySchema from "../identity/schema.js";
import { createOrdersModule } from "../orders/index.js";
import * as ordersSchema from "../orders/schema.js";
import { createPortableModule } from "./index.js";
import { portableRouter } from "./router.js";
import * as portableSchema from "./schema.js";
import { queryKindOf, SELECTION_LIMITS } from "./selection.js";
import { PACKAGE_LIMITS, TRANSFER_MAX_OBJECTS, TRANSFER_MAX_RECORDS } from "./transferPolicy.js";

const testSchema = {
  factoryResetRuns, ...identitySchema, ...ordersSchema, ...filesSchema, ...portableSchema, ...billingProfileSchema,
  orderPolicyAcceptances, policyAcceptances, policyDocuments, policyVersions, policyEnforcementActions, policyEnforcementPreferences,
};
const CREATED = new Date("2025-07-15T17:07:33.123Z");
const PASSPHRASE = randomBytes(26).toString("base64url");
const ADMIN_PASSWORD = "synthetic selection verifier password";

let t: TestDb;
let h: TestHarness;
let admin: SessionPrincipal;
let otherAdmin: SessionPrincipal;
let staff: SessionPrincipal;

async function environment() {
  h = createTestDeps({ db: t.db, config: { installationId: "selection-source", canonicalOrigin: "https://selection-source.example.test" } });
  h.services.assurance = {
    getAssuranceState: async () => ({
      mfaEnrolled: true, strongFactorEnrolled: true, recoveryCodesAcknowledged: true, recoveryCodesPending: false,
      passkeyCount: 0, totpEnrolled: true, method: "authenticator",
    }),
  } as unknown as TestHarness["services"]["assurance"];
  const identity = createIdentityModule(h.deps);
  h.services.identity = identity;
  h.services.jobAdmin = { isDraining: async () => false } as TestHarness["services"]["jobAdmin"];
  h.services.orders = createOrdersModule(h.deps);
  h.services.files = createFilesModule(h.deps);
  h.services.billingProfile = createBillingProfileModule(h.deps);
  h.services.compliance = createComplianceModule(h.deps);
  h.services.portable = createPortableModule(h.deps);
  const signIn = async (email: string, role: "admin" | "staff"): Promise<SessionPrincipal> => {
    const user = await t.db.transaction((tx) => identity.auth.insertUser(tx, {
      email, name: "Synthetic operator", role, status: "active", origin: "test", emailVerifiedAt: h.clock.now(),
    }));
    await identity.setPassword(user.id, ADMIN_PASSWORD, { mustChange: false });
    const signed = await identity.auth.signIn({ email, password: ADMIN_PASSWORD }, { userAgent: "vitest" });
    await identity.sessions.markMfaVerified(signed.sessionId, { proof: "strong" });
    const { token } = await identity.sessions.markStepUp(signed.sessionId, { proof: "strong" });
    const principal = await identity.sessionResolver.resolve({ token, transport: "cookie" });
    if (!principal || principal.state !== "full") throw new Error("Expected a full session");
    return principal;
  };
  admin = await signIn("first.admin@example.test", "admin");
  otherAdmin = await signIn("second.admin@example.test", "admin");
  staff = await signIn("staff.member@example.test", "staff");
}

async function customer(name: string, email: string) {
  return t.db.transaction((tx) => h.services.identity.createPendingCustomer({ email, name, createdAt: CREATED }, { tx }));
}
async function order(ownerUserId: number, projectName: string, groupRootOrderId: number | null = null) {
  return t.db.transaction((tx) => h.services.orders.importOrder({
    importId: ulid(), sourceInstallationId: "selection-fixture", sourceOrderPublicId: ulid(), targetOwnerUserId: ownerUserId,
    projectName, statusKey: "submitted", subtotalMinor: 1000, discountMinor: 0, discountLabel: null, totalMinor: 1000,
    promoDiscountMinor: 0, promoLabel: null, currency: "USD", createdAt: CREATED, submittedAt: CREATED, editable: false,
    lineItems: [], statusHistory: [], groupRootOrderId,
  }, tx));
}

const caller = (session: SessionPrincipal) =>
  createCallerFactory(portableRouter)({ services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });

let zeus: Awaited<ReturnType<typeof customer>>;
let hera: Awaited<ReturnType<typeof customer>>;
let apollo: Awaited<ReturnType<typeof customer>>;
let zeusOrder: Awaited<ReturnType<typeof order>>;
let heraRoot: Awaited<ReturnType<typeof order>>;
let heraAddition: Awaited<ReturnType<typeof order>>;

beforeAll(async () => {
  t = await createTestDb({ schema: testSchema });
  await environment();
  zeus = await customer("Zeus Greene", "zeus.greene@example.test");
  hera = await customer("Hera Greene", "hera.greene@example.test");
  apollo = await customer("Apollo Stone", "apollo.stone@example.test");
  zeusOrder = await order(zeus.userId, "Zeus project");
  heraRoot = await order(hera.userId, "Hera project");
  heraAddition = await order(hera.userId, "Hera addition", heraRoot.id);
}, 120_000);
afterAll(() => t?.cleanup());
beforeEach(() => h.audit.clear());
afterEach(() => vi.restoreAllMocks());

describe("selection pickers", () => {
  it("returns only the table fields, needs no step-up, and audits counts and filter shape without the text", async () => {
    const noStepUp = { ...admin, stepUpAt: null };
    const page = await caller(noStepUp).admin.selection.customers({ filter: { query: "Greene" }, limit: 50 });
    expect(page.items.map((c) => c.name).sort()).toEqual(["Hera Greene", "Zeus Greene"]);
    expect(Object.keys(page.items[0]!).sort()).toEqual(["createdAt", "customerId", "customerRef", "email", "name", "status"]);
    const [event] = h.audit.named("portable.selection.searched");
    expect(event).toMatchObject({ attributes: { target: "customers", query_kind: "name", filter_keys: "none" }, safeCounts: { results: 2 } });
    expect(JSON.stringify(h.audit.events)).not.toContain("Greene");

    const orders = await caller(noStepUp).admin.selection.orders({ filter: { customerId: hera.publicId, status: "submitted" } });
    expect(orders.items.map((o) => o.orderId).sort()).toEqual([heraAddition.publicId, heraRoot.publicId].sort());
    expect(orders.items.every((o) => o.inGroup && o.customerId === hera.publicId && o.statusLabel.length > 0)).toBe(true);
    expect(Object.keys(orders.items[0]!).sort()).toEqual(
      ["createdAt", "customerId", "customerName", "inGroup", "orderId", "projectName", "reference", "statusKey", "statusLabel"]);
    expect(h.audit.named("portable.selection.searched")[1]).toMatchObject({ attributes: { target: "orders", query_kind: "none", filter_keys: "customer,status" } });
  });

  it("fails closed: no durable audit, no data", async () => {
    h.audit.failRecords = true;
    try {
      await expect(h.services.portable.selection.customers(admin, { filter: { query: "Greene" } })).rejects.toThrow();
    } finally {
      h.audit.failRecords = false;
    }
  });

  it("refuses roles without the portable capability", async () => {
    await expect(h.services.portable.selection.customers(staff, {})).rejects.toMatchObject({ reasonCode: "CAPABILITY_NOT_GRANTED" });
    await expect(h.services.portable.selection.orders(staff, {})).rejects.toMatchObject({ reasonCode: "CAPABILITY_NOT_GRANTED" });
  });

  it("denies a role that holds portable.export without the list capability, and audits it (N11)", async () => {
    for (const [capability, call] of [
      ["customers.read_all", () => h.services.portable.selection.customers(admin, {})],
      ["orders.read_all", () => h.services.portable.selection.orders(admin, {})],
    ] as const) {
      h.audit.clear();
      await withoutAdminCapability(capability, async () => {
        await expect(call()).rejects.toMatchObject({ reasonCode: "CAPABILITY_NOT_GRANTED" });
      });
      expect(h.audit.named("portable.authorization.denied")).toEqual([expect.objectContaining({ reasonCode: "CAPABILITY_NOT_GRANTED" })]);
      expect(h.audit.named("portable.selection.searched")).toEqual([]);
    }
  });

  it("picker pages and the export matcher agree (one matcher, L5)", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await h.services.portable.selection.customers(admin, { filter: { query: "gre" }, cursor, limit: 1 });
      seen.push(...page.items.map((c) => c.customerId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const matched = await t.db.transaction((tx) => h.services.identity.matchPortableCustomersInTx(tx, { query: "gre" }, 501));
    expect(seen.sort()).toEqual(matched.map((m) => m.publicId).sort());
    expect(seen).toHaveLength(2);
  });

  it("derives the query kind from the text's shape only", () => {
    expect(queryKindOf(undefined)).toBe("none");
    expect(queryKindOf(" zeus.greene@example.test ")).toBe("email");
    expect(queryKindOf("RPCUS-ZEUGREE-A1B2C3D4")).toBe("reference");
    expect(queryKindOf("Zeus")).toBe("name");
  });
});

/** No shipped role holds portable.export without both list capabilities, so the test narrows the admin role briefly. */
async function withoutAdminCapability(capability: Capability, run: () => Promise<void>) {
  const grants = ROLE_CAPABILITIES.admin as Set<Capability>;
  grants.delete(capability);
  try {
    await run();
  } finally {
    grants.add(capability);
  }
}

describe("export scope (least privilege, N10)", () => {
  it("every export kind needs customers.read_all and orders.read_all, refused before any ledger row", async () => {
    const selections = [
      { kind: "all" as const },
      { kind: "customers" as const, ids: [zeus.publicId] },
      { kind: "orders" as const, ids: [zeusOrder.publicId] },
      { kind: "records" as const, customers: { ids: [zeus.publicId] } },
      { kind: "records" as const, orders: { ids: [zeusOrder.publicId] } },
    ];
    for (const capability of ["customers.read_all", "orders.read_all"] as const) {
      for (const selection of selections) {
        h.audit.clear();
        await withoutAdminCapability(capability, async () => {
          await expect(h.services.portable.startExport(admin, { selection, passphrase: PASSPHRASE }))
            .rejects.toMatchObject({ reasonCode: "CAPABILITY_NOT_GRANTED" });
        });
        expect(h.audit.named("portable.authorization.denied")).toHaveLength(1);
        expect(h.audit.named("portable.export.requested")).toEqual([]);
      }
    }
    const [row] = await t.db.select({ n: sql<number>`count(*)` }).from(portableSchema.portableExports);
    expect(Number(row?.n)).toBe(0);
  });
});

describe("select all matching (token, L4)", () => {
  it("binds the order filter's dates: two filters that differ only in dates give different tokens (N9)", async () => {
    const count = (from: string) => h.services.portable.selection.preview(admin, {
      selection: { kind: "records", countOnly: { orders: { customerId: hera.publicId, from } } },
    });
    const early = await count("2025-01-01T00:00:00.000Z");
    const later = await count("2025-02-01T00:00:00.000Z");
    expect(early.matches.orders?.count).toBe(2);
    expect(later.matches.orders?.count).toBe(2);
    expect(early.matches.orders?.token).toMatch(/^[0-9a-f]{64}$/);
    expect(early.matches.orders?.token).not.toBe(later.matches.orders?.token);
    // A token minted for one date range is refused for the other, even though the matched set is equal.
    await expect(h.services.portable.selection.preview(admin, { selection: { kind: "records", orders: {
      filter: { customerId: hera.publicId, from: "2025-02-01T00:00:00.000Z" }, expectedCount: 2, token: early.matches.orders!.token!,
    } } })).rejects.toMatchObject({ reasonCode: "PORTABLE_SELECTION_CHANGED" });
  });

  it("counts, then exports exactly the matched set; the same count with a different set is refused", async () => {
    const filter = { status: "pending_activation" as const };
    const counted = await h.services.portable.selection.preview(admin, { selection: { kind: "records", countOnly: { customers: filter } } });
    expect(counted.matches.customers).toMatchObject({ count: 3, capped: false, token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(counted.totals).toBeNull();
    const part = { filter, expectedCount: 3, token: counted.matches.customers!.token! };

    // Another administrator cannot replay this token.
    await expect(h.services.portable.selection.preview(otherAdmin, { selection: { kind: "records", customers: part } }))
      .rejects.toMatchObject({ reasonCode: "PORTABLE_SELECTION_CHANGED" });

    const full = await h.services.portable.selection.preview(admin, { selection: { kind: "records", customers: part } });
    expect(full.totals).toMatchObject({ customers: 3, orders: 3, groupAddedOrders: 0 });
    expect(full.exceeded).toEqual([]);

    // Swap one member: Apollo leaves the filter, a new pending customer joins. The count stays 3.
    await t.db.update(identitySchema.users).set({ status: "active" }).where(eq(identitySchema.users.id, apollo.userId));
    const newcomer = await customer("Artemis Stone", "artemis.stone@example.test");
    try {
      await expect(h.services.portable.startExport(admin, { selection: { kind: "records", customers: part }, passphrase: PASSPHRASE }))
        .rejects.toMatchObject({ reasonCode: "PORTABLE_SELECTION_CHANGED" });
      expect(h.audit.named("portable.export.refused")).toEqual([
        expect.objectContaining({ reasonCode: "PORTABLE_SELECTION_CHANGED", severity: "WARN" }),
      ]);
      expect(h.audit.named("portable.export.requested")).toEqual([]);
    } finally {
      await t.db.update(identitySchema.users).set({ status: "pending_activation" }).where(eq(identitySchema.users.id, apollo.userId));
      await t.db.update(identitySchema.users).set({ status: "active" }).where(eq(identitySchema.users.id, newcomer.userId));
    }
  });
});

describe("mixed records selection (L6)", () => {
  it("brings the selected customers' orders UNION the selected orders' whole groups, de-duplicated", async () => {
    // Zeus by id; Hera's addition by id (brings Hera's whole group); Zeus's own order selected too (dedup).
    const selection = { kind: "records" as const, customers: { ids: [zeus.publicId] }, orders: { ids: [heraAddition.publicId, zeusOrder.publicId] } };
    const preview = await h.services.portable.selection.preview(admin, { selection });
    expect(preview.totals).toEqual({ customers: 2, orders: 3, groupAddedOrders: 1, fileVersions: 0, fileBytes: 0 });
    expect(h.audit.named("portable.selection.previewed")[0]).toMatchObject({
      attributes: { selection_kind: "records", within_limits: true },
      safeCounts: { customers: 2, orders: 3, group_added_orders: 1, files: 0, file_bytes: 0 },
    });
    const started = await h.services.portable.startExport(admin, { selection, passphrase: PASSPHRASE });
    expect(started.selection).toBe("records");
    expect(started.counts).toMatchObject({ customers: 2, orders: 3 });
    expect(h.audit.named("portable.export.requested")[0]).toMatchObject({
      attributes: { selection_kind: "records" }, safeCounts: { roots_customers: 1, roots_orders: 2 },
    });
  });

  it("a selected customer with no orders still travels", async () => {
    const started = await h.services.portable.startExport(admin, { selection: { kind: "records", customers: { ids: [apollo.publicId] } }, passphrase: PASSPHRASE });
    expect(started.counts).toMatchObject({ customers: 1 });
    expect(started.counts).not.toHaveProperty("orders");
  });

  it("never names an unknown id and refuses before any ledger row", async () => {
    const before = await t.db.select().from(portableSchema.portableExports);
    const unknown = ulid();
    const error = await h.services.portable.startExport(admin, { selection: { kind: "records", orders: { ids: [unknown] } }, passphrase: PASSPHRASE })
      .catch((e: unknown) => e as { reasonCode: string; message: string });
    expect(error).toMatchObject({ reasonCode: "PORTABLE_SELECTION_NOT_FOUND" });
    expect(JSON.stringify(error)).not.toContain(unknown);
    expect(await t.db.select().from(portableSchema.portableExports)).toHaveLength(before.length);
  });
});

describe("scan and package limits (A4)", () => {
  it("the rawBudget test seam can only lower the 20,000-row scan budget, never raise or remove it", () => {
    expect(MATCH_RAW_BUDGET).toBe(20_000);
    expect(effectiveMatchRawBudget()).toBe(20_000);
    expect(effectiveMatchRawBudget(1)).toBe(1);
    expect(effectiveMatchRawBudget(19_999)).toBe(19_999);
    expect(effectiveMatchRawBudget(20_001)).toBe(20_000);
    expect(effectiveMatchRawBudget(1_000_000)).toBe(20_000);
    expect(effectiveMatchRawBudget(Number.MAX_SAFE_INTEGER)).toBe(20_000);
    for (const odd of [0.5, 1.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
      expect(effectiveMatchRawBudget(odd)).toBe(20_000);
    }
  });

  /** The selection reads identity lazily, so a spy that forwards a small raw-row budget reaches the real scan. */
  function withMatchBudget(rawBudget: number) {
    const identity = h.services.identity;
    const real = identity.matchPortableCustomersInTx.bind(identity);
    vi.spyOn(identity, "matchPortableCustomersInTx").mockImplementation((db, filter, stopAt) => real(db, filter, stopAt, rawBudget));
  }

  it("a customer filter whose scan runs out of raw rows is refused PORTABLE_SELECTION_TOO_BROAD at count, preview and export", async () => {
    const filter = { query: "Greene" };
    // The real budget counts both Greene customers.
    const counted = await h.services.portable.selection.preview(admin, { selection: { kind: "records", countOnly: { customers: filter } } });
    expect(counted.matches.customers).toMatchObject({ count: 2, capped: false });
    // A 1-row budget ends the scan before the second match: the count would be wrong, so it is refused instead.
    withMatchBudget(1);
    await expect(h.services.portable.selection.preview(admin, { selection: { kind: "records", countOnly: { customers: filter } } }))
      .rejects.toMatchObject({ code: "VALIDATION", reasonCode: "PORTABLE_SELECTION_TOO_BROAD" });
    const part = { filter, expectedCount: 2, token: counted.matches.customers!.token! };
    await expect(h.services.portable.selection.preview(admin, { selection: { kind: "records", customers: part } }))
      .rejects.toMatchObject({ reasonCode: "PORTABLE_SELECTION_TOO_BROAD" });
    await expect(h.services.portable.startExport(admin, { selection: { kind: "records", customers: part }, passphrase: PASSPHRASE }))
      .rejects.toMatchObject({ reasonCode: "PORTABLE_SELECTION_TOO_BROAD" });
    expect(h.audit.named("portable.export.refused")).toEqual([expect.objectContaining({ reasonCode: "PORTABLE_SELECTION_TOO_BROAD" })]);
    expect(h.audit.named("portable.export.requested")).toEqual([]);
  });

  it("a budget that covers the scan is not refused (the refusal is the budget, not the filter)", async () => {
    withMatchBudget(1000);
    const counted = await h.services.portable.selection.preview(admin, { selection: { kind: "records", countOnly: { customers: { query: "Greene" } } } });
    expect(counted.matches.customers).toMatchObject({ count: 2, capped: false });
  });

  type FilePage = Awaited<ReturnType<TestHarness["services"]["files"]["portableFiles"]>>;
  const filePage = (sizes: number[]): FilePage => ({ items: sizes.map((size) => ({ size })), nextCursor: null }) as unknown as FilePage;
  const cases: { limit: keyof typeof SELECTION_LIMITS; max: number; stub: () => void }[] = [
    {
      limit: "records_per_type", max: TRANSFER_MAX_RECORDS,
      stub: () => {
        const items = Array.from({ length: TRANSFER_MAX_RECORDS + 1 }, (_, i) => ({ id: 1_000_000 + i, publicId: ulid(), ownerUserId: zeus.userId, groupRootOrderId: null }));
        vi.spyOn(h.services.orders.portableSelection, "closureInTx").mockResolvedValue({ groupRoots: [], items });
        vi.spyOn(h.services.files, "portableFiles").mockResolvedValue(filePage([]));
      },
    },
    { limit: "objects", max: TRANSFER_MAX_OBJECTS, stub: () => void vi.spyOn(h.services.files, "portableFiles").mockResolvedValue(filePage(Array.from({ length: TRANSFER_MAX_OBJECTS + 1 }, () => 1))) },
    { limit: "object_bytes", max: PACKAGE_LIMITS.maxObjectBytes, stub: () => void vi.spyOn(h.services.files, "portableFiles").mockResolvedValue(filePage([PACKAGE_LIMITS.maxObjectBytes + 1])) },
    { limit: "total_bytes", max: SELECTION_LIMITS.total_bytes, stub: () => void vi.spyOn(h.services.files, "portableFiles").mockResolvedValue(filePage([100 * 1024 * 1024, 100 * 1024 * 1024])) },
  ];
  for (const { limit, max, stub } of cases) {
    it(`pre-flight: a selection over the ${limit} limit is reported by preview and refused by startExport as PORTABLE_SELECTION_TOO_LARGE ${limit}`, async () => {
      const ledger = async () => Number((await t.db.select({ n: sql<number>`count(*)` }).from(portableSchema.portableExports))[0]?.n);
      const ledgerBefore = await ledger();
      const selection = { kind: "records" as const, customers: { ids: [zeus.publicId] } };
      const clean = await h.services.portable.selection.preview(admin, { selection });
      expect(clean.exceeded).toEqual([]);
      stub();
      const preview = await h.services.portable.selection.preview(admin, { selection });
      expect(preview.exceeded).toEqual([{ limit, max }]);
      h.audit.clear();
      await expect(h.services.portable.startExport(admin, { selection, passphrase: PASSPHRASE }))
        .rejects.toMatchObject({ reasonCode: "PORTABLE_SELECTION_TOO_LARGE", details: { limit, max } });
      expect(h.audit.named("portable.export.refused")).toEqual([
        expect.objectContaining({ reasonCode: "PORTABLE_SELECTION_TOO_LARGE", attributes: expect.objectContaining({ exceeded_limit: limit }) }),
      ]);
      expect(h.audit.named("portable.export.requested")).toEqual([]);
      expect(await ledger()).toBe(ledgerBefore);
    });
  }
});

describe("router contract", () => {
  it("bounds ids at 500 per kind and needs at least one part", async () => {
    const ids = Array.from({ length: 501 }, () => ulid());
    await expect(caller(admin).admin.selection.preview({ selection: { kind: "records", customers: { ids } } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller(admin).admin.selection.preview({ selection: { kind: "records" } } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller(admin).admin.startExport({ selection: { kind: "records", orders: { ids: [heraRoot.publicId, heraRoot.publicId] } }, passphrase: PASSPHRASE }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("a filter counted at 500 gets a token; when it grows past 500 before startExport the export is refused TOO_LARGE roots_customers, and a count over 500 is capped with no token", async () => {
    const filter = { status: "pending_activation" as const };
    const before = await h.services.portable.selection.preview(admin, { selection: { kind: "records", countOnly: { customers: filter } } });
    const existing = before.matches.customers!.count;
    expect(existing).toBeLessThan(500);
    const many = await t.db.transaction(async (tx) => {
      const created = [];
      for (let i = 0; i < 500 - existing; i += 1) {
        created.push(await h.services.identity.createPendingCustomer({ email: `bulk.${i}@example.test`, name: `Bulk Fixture ${i}`, createdAt: CREATED }, { tx }));
      }
      return created;
    });
    expect(many).toHaveLength(500 - existing);
    const atLimit = await h.services.portable.selection.preview(admin, { selection: { kind: "records", countOnly: { customers: filter } } });
    expect(atLimit.matches.customers).toEqual({ count: 500, capped: false, token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const part = { filter, expectedCount: 500, token: atLimit.matches.customers!.token! };

    // One more match after the preview: the export re-runs the filter and refuses by name, before any ledger row.
    await customer("Bulk Fixture Late", "bulk.late@example.test");
    h.audit.clear();
    await expect(h.services.portable.startExport(admin, { selection: { kind: "records", customers: part }, passphrase: PASSPHRASE }))
      .rejects.toMatchObject({ reasonCode: "PORTABLE_SELECTION_TOO_LARGE", details: { limit: "roots_customers", max: 500 } });
    expect(h.audit.named("portable.export.refused")).toEqual([
      expect.objectContaining({ reasonCode: "PORTABLE_SELECTION_TOO_LARGE", attributes: expect.objectContaining({ exceeded_limit: "roots_customers" }) }),
    ]);
    expect(h.audit.named("portable.export.requested")).toEqual([]);

    const capped = await h.services.portable.selection.preview(admin, { selection: { kind: "records", countOnly: { customers: filter } } });
    expect(capped.matches.customers).toEqual({ count: 500, capped: true, token: null });
  }, 120_000);
});
