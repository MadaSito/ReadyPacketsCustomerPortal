import { z } from "zod";
import { mailBrandingSchema } from "../../../shared/mailBranding.js";
import { conflict } from "../../core/errors.js";
import { ULID_PATTERN } from "../../core/ids.js";
import { adminProcedure, publicProcedure, requireCapability, router } from "../../trpc/trpc.js";
import { customerMaintenanceInput } from "./customerMaintenance.js";
import { mailBrandingSampleSchema } from "./mailBrandingSamples.js";
import { JOB_TYPE } from "./queue.js";
import { JOB_STATES, MAIL_STATES } from "./schema.js";

const publicId = z.string().regex(ULID_PATTERN);
const idInput = z.strictObject({ publicId });
const page = { limit: z.number().int().min(1).max(100).optional(), cursor: publicId.optional() };
const read = adminProcedure.use(requireCapability("jobs.read"));
const manage = adminProcedure.use(requireCapability("jobs.manage"));
const maintenanceManage = adminProcedure.use(requireCapability("maintenance.manage"));
const mailManage = adminProcedure.use(requireCapability("mail.manage"));

export const jobsRouter = router({
  maintenanceBanner: publicProcedure.query(({ ctx }) => ctx.services.jobAdmin.maintenanceBanner()),
  maintenance: router({
    customerAccess: publicProcedure.query(({ ctx }) => ctx.services.jobAdmin.maintenance.customerAccess()),
  }),
  mail: router({
    branding: router({
      preview: mailManage.input(z.strictObject({ branding: mailBrandingSchema, sample: mailBrandingSampleSchema }))
        .mutation(({ ctx, input }) => ctx.services.jobAdmin.previewMailBranding(ctx.session, input.branding, input.sample)),
      sendTest: mailManage.meta({ rateLimit: "expensive" }).input(z.strictObject({ sample: mailBrandingSampleSchema }))
        .mutation(({ ctx, input }) => ctx.services.jobAdmin.sendMailBrandingTest(ctx.session, input.sample)),
    }),
    content: adminProcedure.use(requireCapability("mail.content.read")).input(idInput)
      .mutation(({ ctx, input }) => ctx.services.jobAdmin.mailContent(ctx.session, input.publicId)),
    auditCopy: router({
      status: mailManage.query(({ ctx }) => ctx.services.jobAdmin.auditCopyStatus(ctx.session)),
      requestVerification: mailManage.mutation(({ ctx }) => ctx.services.jobAdmin.requestAuditCopyVerification(ctx.session)),
      confirmVerification: mailManage.input(z.strictObject({ code: z.string().regex(/^[a-zA-Z0-9_-]{22}$/) }))
        .mutation(({ ctx, input }) => ctx.services.jobAdmin.confirmAuditCopyVerification(ctx.session, input.code)),
    }),
  }),
  admin: router({
    list: read.input(z.strictObject({ ...page, type: z.string().max(100).regex(JOB_TYPE).optional(), state: z.enum(JOB_STATES).optional(), unreconciledOnly: z.boolean().optional() }))
      .query(({ ctx, input }) => ctx.services.jobAdmin.list(ctx.session, input)),
    detail: read.input(idInput).query(({ ctx, input }) => ctx.services.jobAdmin.detail(ctx.session, input.publicId)),
    cancel: manage.input(idInput).mutation(({ ctx, input }) => ctx.services.jobAdmin.cancel(ctx.session, input.publicId)),
    retry: manage.input(idInput).mutation(({ ctx, input }) => ctx.services.jobAdmin.retry(ctx.session, input.publicId)),
    acknowledgeUnknown: maintenanceManage.input(z.strictObject({ publicId, confirmation: z.literal("RECONCILED") })).mutation(({ ctx, input }) =>
      ctx.services.jobAdmin.acknowledgeUnknown(ctx.session, input.publicId)),
    // Increment 22. Count, uniqueness and the external-effect attestation are checked in the service (stable codes).
    reconcileMany: maintenanceManage.input(z.strictObject({
      publicIds: z.array(z.string().max(26)).max(1000), confirmation: z.literal("RECONCILED"), externalSystemsChecked: z.boolean(),
    })).mutation(({ ctx, input }) => ctx.services.jobAdmin.reconcileMany(ctx.session, input)),
    awaitingReconciliation: read.input(z.strictObject({ type: z.string().max(100).regex(JOB_TYPE).optional() }).optional())
      .query(({ ctx, input }) => ctx.services.jobAdmin.awaitingReconciliation(ctx.session, input ?? {})),
    schedules: read.query(({ ctx }) => ctx.services.jobAdmin.schedules(ctx.session)),
    scheduleAttention: read.query(({ ctx }) => ctx.services.jobAdmin.scheduleAttention(ctx.session)),
    listMail: read.input(z.strictObject({ ...page, state: z.enum(MAIL_STATES).optional() }))
      .query(({ ctx, input }) => ctx.services.jobAdmin.listMail(ctx.session, input)),
    mailDetail: read.input(idInput).query(({ ctx, input }) => ctx.services.jobAdmin.mailDetail(ctx.session, input.publicId)),
    resend: adminProcedure.input(z.strictObject({
      publicId, acknowledgeDuplicateRisk: z.literal(true).optional(), expectedGeneration: z.number().int().min(1).max(20).optional(),
    })).mutation(({ ctx, input }) => ctx.services.jobAdmin.resend(ctx.session, input.publicId, input)),
    capture: adminProcedure.use(requireCapability("jobs.mail.capture")).input(idInput)
      // A mutation (POST) keeps captured content out of GET and shared caches.
      .mutation(({ ctx, input }) => ctx.services.jobAdmin.capture(ctx.session, input.publicId)),
    maintenance: read.query(({ ctx }) => ctx.services.jobAdmin.workerMaintenance(ctx.session)),
    setMaintenance: maintenanceManage.input(z.strictObject({ active: z.boolean(), expectedActive: z.boolean() }))
      .mutation(({ ctx, input }) => ctx.services.jobAdmin.setMaintenance(ctx.session, input)),
    customerMaintenance: read.query(({ ctx }) => ctx.services.jobAdmin.customerMaintenance(ctx.session)),
    setCustomerMaintenance: maintenanceManage.input(customerMaintenanceInput)
      .mutation(({ ctx, input }) => ctx.services.jobAdmin.setCustomerMaintenance(ctx.session, input)),
    endCustomerSessions: adminProcedure.use(requireCapability("sessions.revoke_any")).mutation(async ({ ctx }) => {
      // Identity opens and audits its own transaction; no customer maintenance lock is held during revocation.
      if (!(await ctx.services.jobAdmin.maintenance.customerAccess()).active) {
        throw conflict("CUSTOMER_MAINTENANCE_INACTIVE", "Start customer maintenance before ending sessions from this page.");
      }
      return ctx.services.identity.sessions.endAllCustomers(ctx.session, { reasonCode: "CUSTOMER_MAINTENANCE" });
    }),
  }),
});
