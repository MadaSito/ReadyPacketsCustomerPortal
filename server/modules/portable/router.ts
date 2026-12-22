import { z } from "zod";
import { adminProcedure, requireCapability, router } from "../../trpc/trpc.js";
import { ULID_PATTERN } from "../../core/ids.js";

const id = z.string().regex(ULID_PATTERN, "Enter a valid public ID.");
const digest = z.string().regex(/^[0-9a-f]{64}$/, "Enter a valid plan digest.");
const page = z.strictObject({ cursor: id.optional(), limit: z.int().min(1).max(100).optional() });
const importById = z.strictObject({ importId: id });
const exportAction = adminProcedure.use(requireCapability("portable.export")).meta({ rateLimit: "expensive" });
const importAction = adminProcedure.use(requireCapability("portable.import")).meta({ rateLimit: "expensive" });
// Increment 24 (A): business-records selection. Filters mirror the existing admin lists; ids are capped at 500 per kind.
const statusKey = z.string().regex(/^[a-z][a-z0-9_]{1,47}$/);
const isoDate = z.iso.datetime({ offset: true }).or(z.iso.date());
const customerFilter = z.strictObject({
  query: z.string().trim().min(1).max(120).optional(),
  status: z.enum(["pending_activation", "active", "suspended", "deactivated"]).optional(),
});
const orderFilter = z.strictObject({
  customerId: id.optional(),
  status: statusKey.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  referencePrefix: z.string().regex(/^[A-Za-z0-9-]{1,32}$/).optional(),
});
const selectionToken = z.string().regex(/^[0-9a-f]{64}$/, "Count the matching records again.");
const ids500 = z.array(id).min(1).max(500).refine((list) => new Set(list).size === list.length, "Remove duplicate IDs.");
const part = <F extends z.ZodType>(filter: F) =>
  z.union([z.strictObject({ ids: ids500 }), z.strictObject({ filter, expectedCount: z.int().min(1).max(500), token: selectionToken })]);
const recordsSelection = z
  .strictObject({ kind: z.literal("records"), customers: part(customerFilter).optional(), orders: part(orderFilter).optional() })
  .refine((value) => value.customers !== undefined || value.orders !== undefined, "Select at least one customer or order.");
const countOnly = z
  .strictObject({ kind: z.literal("records"), countOnly: z.strictObject({ customers: customerFilter.optional(), orders: orderFilter.optional() }) })
  .refine((value) => value.countOnly.customers !== undefined || value.countOnly.orders !== undefined, "Choose customers or orders to count.");
const exportSelection = z.union([
  z.strictObject({ kind: z.literal("all") }),
  z.strictObject({ kind: z.literal("customers"), ids: z.array(id).min(1).max(100) }),
  z.strictObject({ kind: z.literal("orders"), ids: z.array(id).min(1).max(100) }),
  recordsSelection,
]);
// No step-up for selection reads (D1): authorisation, including the list capabilities, is in the service.
const selectionRead = adminProcedure.meta({ rateLimit: "api" });

export const portableRouter = router({
  admin: router({
    selection: router({
      customers: selectionRead
        .input(z.strictObject({ filter: customerFilter.optional(), cursor: z.string().max(64).optional(), limit: z.int().min(1).max(50).optional() }))
        .query(({ ctx, input }) => ctx.services.portable.selection.customers(ctx.session, input)),
      orders: selectionRead
        .input(z.strictObject({ filter: orderFilter.optional(), cursor: z.string().max(40).optional(), limit: z.int().min(1).max(50).optional() }))
        .query(({ ctx, input }) => ctx.services.portable.selection.orders(ctx.session, input)),
      preview: adminProcedure.meta({ rateLimit: "expensive" })
        .input(z.strictObject({ selection: z.union([countOnly, recordsSelection]) }))
        .mutation(({ ctx, input }) => ctx.services.portable.selection.preview(ctx.session, input)),
    }),
    listExports: adminProcedure.input(page).query(({ ctx, input }) => ctx.services.portable.listExports(ctx.session, input)),
    listImports: adminProcedure.input(page).query(({ ctx, input }) => ctx.services.portable.listImports(ctx.session, input)),
    getImport: adminProcedure.input(importById).query(({ ctx, input }) => ctx.services.portable.getImport(ctx.session, input.importId)),
    startExport: exportAction.input(z.strictObject({ selection: exportSelection, passphrase: z.string().min(16).max(512) }))
      .mutation(({ ctx, input }) => ctx.services.portable.startExport(ctx.session, input)),
    verifyAndPlan: importAction.input(z.strictObject({ importId: id, passphrase: z.string().min(1).max(512) }))
      .mutation(({ ctx, input }) => ctx.services.portable.verifyAndPlan(ctx.session, input)),
    approve: importAction.input(z.strictObject({ importId: id, planDigest: digest }))
      .mutation(({ ctx, input }) => ctx.services.portable.approve(ctx.session, input)),
    cancel: importAction.input(importById).mutation(({ ctx, input }) => ctx.services.portable.cancel(ctx.session, input.importId)),
    accept: importAction.input(z.strictObject({ importId: id, planDigest: digest, independentChecks: z.literal(true) }))
      .mutation(({ ctx, input }) => ctx.services.portable.accept(ctx.session, input)),
  }),
});
