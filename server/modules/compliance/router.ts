/**
 * Compliance tRPC router — mounted at `compliance` on `appRouter`.
 * Every input uses bounded `z.strictObject` schemas and `publicId` ULIDs (never internal numeric IDs).
 */
import { z } from "zod";
import { bulkPolicyCreateSchema, bulkPolicyPreviewSchema } from "./bulkPoliciesSchema.js";
import {
  protectedProcedure,
  publicProcedure,
  requireCapability,
  router,
  staffProcedure,
} from "../../trpc/trpc.js";
import {
  acceptanceLogCoverageSchema,
  acceptanceLogFilterSchema,
  acceptanceLogForCustomerSchema,
  acceptanceLogListSchema,
  acceptanceLogUpdatesSchema,
  acceptedCopyInputSchema,
  acceptPolicySchema,
  staffAcceptedCopyInputSchema,
  createCustomAcceptanceSchema,
  createInvoiceDraftSchema,
  createPolicyDocumentSchema,
  createPolicyDraftSchema,
  createQuestionnaireSchema,
  intakeAnswersRecordSchema,
  invoiceStatusSchema,
  publicIdSchema,
  recordManualPaymentSchema,
  recordRefundSchema,
  settleOrderPaymentSchema,
  saveQuestionnaireDraftSchema,
  slugSchema,
  updateInvoiceDraftSchema,
  updatePolicyDocumentSchema,
  updatePolicyDraftSchema,
  updateQuestionnaireSchema,
} from "./domain.js";
import { acceptanceRouter } from "./acceptanceRouter.js";
import { policyEnforcementRouter } from "./policyEnforcementRouter.js";
import { policyNoticesRouter } from "./policyNoticesRouter.js";
import { issuerLogoSettingSchema, signatureNameCheckSettingSchema } from "./settings.js";

const policiesManageProc = protectedProcedure.use(requireCapability("policies.manage"));
const policiesManageStaffProc = staffProcedure.use(requireCapability("policies.manage"));
const acceptanceLogReadProc = staffProcedure.use(requireCapability("policies.acceptances.read"));
const acceptanceLogExportProc = staffProcedure.use(
  requireCapability("policies.acceptances.export"),
);
const intakeManageProc = protectedProcedure.use(requireCapability("intake.manage"));
const intakeReviewProc = staffProcedure.use(requireCapability("intake.review"));
const invoicesManageProc = staffProcedure.use(requireCapability("invoices.manage"));
const invoicesReadAllProc = staffProcedure.use(requireCapability("invoices.read_all"));
const paymentsRefundProc = staffProcedure.use(requireCapability("payments.refund"));

export const complianceRouter = router({
  /** Order policy acceptance gateway (package V). */
  acceptance: acceptanceRouter,
  /* ---------------------------------------------------------------- policies */
  policies: router({
    /** Public read of currently published policies (used by `/register` and `/legal`). */
    listPublished: publicProcedure
      .meta({ rateLimit: "standard_browsing" })
      .input(z.strictObject({ slug: slugSchema.optional() }).optional())
      .query(async ({ ctx, input }) => {
        const all = await ctx.services.compliance.policies.listPublished();
        if (input?.slug) {
          return all.filter((p) => p.slug === input.slug);
        }
        return all;
      }),

    /**
     * Increment 21 (R31): public Terms of Use for `/terms`. Only slug `terms-of-use`, active, audience
     * all/customer, effective now; otherwise null (the page shows its built-in fallback).
     */
    publicTerms: publicProcedure
      .meta({ rateLimit: "standard_browsing" })
      .query(async ({ ctx }) => {
        return ctx.services.compliance.publicTerms();
      }),

    /** Current customer/staff user's policy status: published docs, pending required re-acceptances, and history. */
    myStatus: protectedProcedure
      .meta({ rateLimit: "api" })
      .query(async ({ ctx }) => {
        return ctx.services.compliance.policies.myStatus(ctx.session);
      }),

    /** Increment 21 (R28): the caller's own stamped accepted copy (NOT_FOUND otherwise). Session responses are no-store. */
    myAcceptedCopy: protectedProcedure
      .meta({ rateLimit: "api" })
      .input(acceptedCopyInputSchema)
      .query(async ({ ctx, input }) => {
        return ctx.services.compliance.policies.myAcceptedCopy(ctx.session, input);
      }),

    /** Records cryptographic SHA-256-bound acceptance evidence for a published policy version. */
    accept: protectedProcedure
      .meta({ rateLimit: "form_submission" })
      .input(acceptPolicySchema)
      .mutation(async ({ ctx, input }) => {
        return ctx.services.compliance.policies.accept(ctx.session, input);
      }),

    notices: policyNoticesRouter,
    enforcement: policyEnforcementRouter,

    admin: router({
      listDocuments: policiesManageProc
        .meta({ rateLimit: "api" })
        .query(async ({ ctx }) => {
          return ctx.services.compliance.policies.admin.listDocuments(ctx.session);
        }),

      getDocument: policiesManageProc
        .meta({ rateLimit: "api" })
        .input(z.strictObject({ documentPublicId: publicIdSchema }))
        .query(async ({ ctx, input }) => {
          return ctx.services.compliance.policies.admin.getDocument(ctx.session, input.documentPublicId);
        }),

      /** Increment 21 (R24): validate and preview converted policy files (nothing is written). */
      bulkPreview: policiesManageProc
        .meta({ rateLimit: "expensive" })
        .input(bulkPolicyPreviewSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.bulkPolicies.bulkPreview(ctx.session, input);
        }),

      /** Increment 21 (R24): all-or-nothing commit of the previewed files as drafts. */
      bulkCreate: policiesManageProc
        .meta({ rateLimit: "expensive" })
        .input(bulkPolicyCreateSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.bulkPolicies.bulkCreate(ctx.session, input);
        }),

      createDocument: policiesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(createPolicyDocumentSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.policies.admin.createDocument(ctx.session, input);
        }),

      createCustomAcceptance: policiesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(createCustomAcceptanceSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.policies.admin.createCustomAcceptance(ctx.session, input);
        }),

      updateDocument: policiesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(updatePolicyDocumentSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.policies.admin.updateDocument(ctx.session, input);
        }),

      createDraftVersion: policiesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(createPolicyDraftSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.policies.admin.createDraftVersion(ctx.session, input);
        }),

      updateDraftVersion: policiesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(updatePolicyDraftSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.policies.admin.updateDraftVersion(ctx.session, input);
        }),

      deleteDraftVersion: policiesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(z.strictObject({ versionPublicId: publicIdSchema }))
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.policies.admin.deleteDraftVersion(ctx.session, input.versionPublicId);
        }),

      publishVersion: policiesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(
          z.strictObject({
            versionPublicId: publicIdSchema,
            effectiveAt: z.coerce.date().optional(),
          }),
        )
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.policies.admin.publishVersion(ctx.session, input);
        }),

      listAcceptances: policiesManageProc
        .meta({ rateLimit: "api" })
        .input(
          z
            .strictObject({
              documentPublicId: publicIdSchema.optional(),
              versionPublicId: publicIdSchema.optional(),
              userPublicId: publicIdSchema.optional(),
              cursor: z.string().max(128).optional(),
              limit: z.number().int().min(1).max(100).default(50),
            })
            .optional(),
        )
        .query(async ({ ctx, input }) => {
          return ctx.services.compliance.policies.admin.listAcceptances(ctx.session, input ?? {});
        }),

      /**
       * Policy Acceptance Log Centre (Increment 05 Package D1 / Decision D4).
       * Guarded before `.input()` with `staffProcedure.use(requireCapability("policies.acceptances.read"))`
       * (and `policies.acceptances.export` for CSV export); service-side live-session + capability checks
       * remain as defence in depth.
       */
      acceptanceLog: router({
        filterOptions: acceptanceLogReadProc
          .meta({ rateLimit: "api" })
          .input(z.strictObject({}).optional())
          .query(async ({ ctx }) => {
            return ctx.services.compliance.policies.admin.acceptanceLog.filterOptions(ctx.session);
          }),

        list: acceptanceLogReadProc
          .meta({ rateLimit: "api" })
          .input(acceptanceLogListSchema.optional())
          .query(async ({ ctx, input }) => {
            return ctx.services.compliance.policies.admin.acceptanceLog.list(
              ctx.session,
              input ?? {},
            );
          }),

        detail: acceptanceLogReadProc
          .meta({ rateLimit: "api" })
          .input(z.strictObject({ publicId: publicIdSchema }))
          .query(async ({ ctx, input }) => {
            return ctx.services.compliance.policies.admin.acceptanceLog.detail(ctx.session, input);
          }),

        coverage: acceptanceLogReadProc
          .meta({ rateLimit: "api" })
          .input(acceptanceLogCoverageSchema.optional())
          .query(async ({ ctx, input }) => {
            return ctx.services.compliance.policies.admin.acceptanceLog.coverage(
              ctx.session,
              input ?? {},
            );
          }),

        updates: acceptanceLogReadProc
          .meta({ rateLimit: "api" })
          .input(acceptanceLogUpdatesSchema.optional())
          .query(async ({ ctx, input }) => {
            return ctx.services.compliance.policies.admin.acceptanceLog.updates(
              ctx.session,
              input ?? {},
            );
          }),

        forCustomer: acceptanceLogReadProc
          .meta({ rateLimit: "api" })
          .input(acceptanceLogForCustomerSchema)
          .query(async ({ ctx, input }) => {
            return ctx.services.compliance.policies.admin.acceptanceLog.forCustomer(
              ctx.session,
              input,
            );
          }),

        versionText: acceptanceLogReadProc
          .meta({ rateLimit: "api" })
          .input(z.strictObject({ versionPublicId: publicIdSchema }))
          .query(async ({ ctx, input }) => {
            return ctx.services.compliance.policies.admin.acceptanceLog.versionText(
              ctx.session,
              input,
            );
          }),

        /** Increment 21 (R28): staff read of a stamped accepted copy. */
        acceptedCopy: acceptanceLogReadProc
          .meta({ rateLimit: "api" })
          .input(staffAcceptedCopyInputSchema)
          .query(async ({ ctx, input }) => {
            return ctx.services.compliance.policies.admin.acceptanceLog.acceptedCopy(ctx.session, input);
          }),

        export: acceptanceLogExportProc
          .meta({ rateLimit: "form_submission" })
          .input(acceptanceLogFilterSchema.optional())
          .mutation(async ({ ctx, input }) => {
            return ctx.services.compliance.policies.admin.acceptanceLog.export(
              ctx.session,
              input ?? {},
            );
          }),
      }),

      signatureNameCheck: router({
        get: policiesManageStaffProc
          .meta({ rateLimit: "api" })
          .input(z.strictObject({}).optional())
          .query(async ({ ctx }) => {
            return ctx.services.compliance.policies.admin.getSignatureNameCheck(ctx.session);
          }),

        update: policiesManageStaffProc
          .meta({ rateLimit: "form_submission" })
          .input(signatureNameCheckSettingSchema)
          .mutation(async ({ ctx, input }) => {
            return ctx.services.compliance.policies.admin.updateSignatureNameCheck(
              ctx.session,
              input,
            );
          }),
      }),
    }),
  }),

  /* ------------------------------------------------------------------ intake */
  intake: router({
    listForOrder: protectedProcedure
      .meta({ rateLimit: "api" })
      .input(z.strictObject({ orderPublicId: publicIdSchema }))
      .query(async ({ ctx, input }) => {
        return ctx.services.compliance.intake.listForOrder(ctx.session, input.orderPublicId);
      }),

    getSubmission: protectedProcedure
      .meta({ rateLimit: "api" })
      .input(
        z.strictObject({
          orderPublicId: publicIdSchema,
          questionnairePublicId: publicIdSchema,
          cursor: z.string().max(128).optional(),
          limit: z.number().int().min(1).max(25).default(10),
        }),
      )
      .query(async ({ ctx, input }) => {
        return ctx.services.compliance.intake.getSubmission(ctx.session, input);
      }),

    saveDraft: protectedProcedure
      .meta({ rateLimit: "form_submission" })
      .input(
        z.strictObject({
          orderPublicId: publicIdSchema,
          questionnairePublicId: publicIdSchema,
          answers: intakeAnswersRecordSchema,
        }),
      )
      .mutation(async ({ ctx, input }) => {
        return ctx.services.compliance.intake.saveDraft(ctx.session, input);
      }),

    submit: protectedProcedure
      .meta({ rateLimit: "form_submission" })
      .input(
        z.strictObject({
          orderPublicId: publicIdSchema,
          questionnairePublicId: publicIdSchema,
          answers: intakeAnswersRecordSchema,
        }),
      )
      .mutation(async ({ ctx, input }) => {
        return ctx.services.compliance.intake.submit(ctx.session, input);
      }),

    review: intakeReviewProc
      .meta({ rateLimit: "form_submission" })
      .input(
        z.strictObject({
          submissionPublicId: publicIdSchema,
          decision: z.enum(["accepted", "returned_for_changes"]),
          reviewNote: z.string().max(2000).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        return ctx.services.compliance.intake.review(ctx.session, input);
      }),

    admin: router({
      listQuestionnaires: intakeManageProc
        .meta({ rateLimit: "api" })
        .query(async ({ ctx }) => {
          return ctx.services.compliance.intake.admin.listQuestionnaires(ctx.session);
        }),

      getQuestionnaire: intakeManageProc
        .meta({ rateLimit: "api" })
        .input(z.strictObject({ questionnairePublicId: publicIdSchema }))
        .query(async ({ ctx, input }) => {
          return ctx.services.compliance.intake.admin.getQuestionnaire(
            ctx.session,
            input.questionnairePublicId,
          );
        }),

      createQuestionnaire: intakeManageProc
        .meta({ rateLimit: "form_submission" })
        .input(createQuestionnaireSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.intake.admin.createQuestionnaire(ctx.session, input);
        }),

      updateQuestionnaire: intakeManageProc
        .meta({ rateLimit: "form_submission" })
        .input(updateQuestionnaireSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.intake.admin.updateQuestionnaire(ctx.session, input);
        }),

      saveDraftVersion: intakeManageProc
        .meta({ rateLimit: "form_submission" })
        .input(saveQuestionnaireDraftSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.intake.admin.saveDraftVersion(ctx.session, input);
        }),

      publishVersion: intakeManageProc
        .meta({ rateLimit: "form_submission" })
        .input(z.strictObject({ versionPublicId: publicIdSchema }))
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.intake.admin.publishVersion(ctx.session, input.versionPublicId);
        }),
    }),
  }),

  /* ---------------------------------------------------------------- invoices */
  invoices: router({
    listMine: protectedProcedure
      .meta({ rateLimit: "api" })
      .input(
        z
          .strictObject({
            status: invoiceStatusSchema.optional(),
            cursor: z.string().max(128).optional(),
            limit: z.number().int().min(1).max(100).default(25),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) => {
        return ctx.services.compliance.invoices.listMine(ctx.session, input ?? {});
      }),

    listForOrder: protectedProcedure
      .meta({ rateLimit: "api" })
      .input(z.strictObject({ orderPublicId: publicIdSchema }))
      .query(async ({ ctx, input }) => {
        return ctx.services.compliance.invoices.listForOrder(ctx.session, input.orderPublicId);
      }),

    get: protectedProcedure
      .meta({ rateLimit: "api" })
      .input(z.strictObject({ invoicePublicId: publicIdSchema }))
      .query(async ({ ctx, input }) => {
        return ctx.services.compliance.invoices.get(ctx.session, input.invoicePublicId);
      }),

    admin: router({
      list: staffProcedure
        .meta({ rateLimit: "api" })
        .input(
          z
            .strictObject({
              status: invoiceStatusSchema.optional(),
              orderPublicId: publicIdSchema.optional(),
              cursor: z.string().max(128).optional(),
              limit: z.number().int().min(1).max(100).default(50),
            })
            .optional(),
        )
        .query(async ({ ctx, input }) => {
          return ctx.services.compliance.invoices.admin.list(ctx.session, input ?? {});
        }),

      createDraft: invoicesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(createInvoiceDraftSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.invoices.admin.createDraft(ctx.session, input);
        }),

      updateDraft: invoicesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(updateInvoiceDraftSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.invoices.admin.updateDraft(ctx.session, input);
        }),

      issue: invoicesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(
          z.strictObject({
            invoicePublicId: publicIdSchema,
            dueAt: z.coerce.date().optional().nullable(),
          }),
        )
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.invoices.admin.issue(ctx.session, input);
        }),

      void: invoicesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(
          z.strictObject({
            invoicePublicId: publicIdSchema,
            reason: z.string().trim().min(3).max(500),
          }),
        )
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.invoices.admin.void(ctx.session, input);
        }),

      recordManualPayment: invoicesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(recordManualPaymentSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.invoices.admin.recordManualPayment(ctx.session, input);
        }),

      settleOrderPayment: invoicesManageProc
        .meta({ rateLimit: "form_submission" })
        .input(settleOrderPaymentSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.invoices.admin.settleOrderPayment(ctx.session, input);
        }),

      recordRefund: paymentsRefundProc
        .meta({ rateLimit: "form_submission" })
        .input(recordRefundSchema)
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.invoices.admin.recordRefund(ctx.session, input);
        }),

      companyProfile: router({
        get: invoicesManageProc
          .meta({ rateLimit: "api" })
          .input(z.strictObject({}).optional())
          .query(async ({ ctx }) => {
            return ctx.services.compliance.invoices.admin.getCompanyProfile(ctx.session);
          }),

        update: invoicesManageProc
          .meta({ rateLimit: "form_submission" })
          .input(
            z.strictObject({
              issuerName: z.string().trim().min(1).max(160),
              issuerAddress: z.string().trim().max(400),
              issuerContact: z.string().trim().max(240),
              issuerTaxId: z.string().trim().max(80),
              issuerLogo: issuerLogoSettingSchema,
              paymentInstructions: z.string().trim().max(1000).optional(),
            }),
          )
          .mutation(async ({ ctx, input }) => {
            return ctx.services.compliance.invoices.admin.updateCompanyProfile(
              ctx.session,
              input,
            );
          }),
      }),
    }),
  }),

  /* ------------------------------------------------ Increment 06 D15: receipts */
  receipts: router({
    myList: protectedProcedure
      .meta({ rateLimit: "api" })
      .input(
        z
          .strictObject({
            cursor: z.string().max(128).optional(),
            limit: z.number().int().min(1).max(100).default(20),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) => {
        return ctx.services.compliance.receipts.myList(ctx.session, input ?? {});
      }),

    forOrder: protectedProcedure
      .meta({ rateLimit: "api" })
      .input(z.strictObject({ orderPublicId: publicIdSchema }))
      .query(async ({ ctx, input }) => {
        return ctx.services.compliance.receipts.forOrder(ctx.session, input.orderPublicId);
      }),

    get: protectedProcedure
      .meta({ rateLimit: "api" })
      .input(z.strictObject({ receiptPublicId: publicIdSchema }))
      .query(async ({ ctx, input }) => {
        return ctx.services.compliance.receipts.get(ctx.session, input.receiptPublicId);
      }),

    admin: router({
      forOrder: invoicesReadAllProc
        .meta({ rateLimit: "api" })
        .input(z.strictObject({ orderPublicId: publicIdSchema }))
        .query(async ({ ctx, input }) => {
          return ctx.services.compliance.receipts.admin.listForOrder(ctx.session, input.orderPublicId);
        }),

      forCustomer: invoicesReadAllProc
        .meta({ rateLimit: "api" })
        .input(
          z.strictObject({
            customerPublicId: publicIdSchema,
            cursor: z.string().max(128).optional(),
            limit: z.number().int().min(1).max(100).default(20),
          }),
        )
        .query(async ({ ctx, input }) => {
          return ctx.services.compliance.receipts.admin.listForCustomer(ctx.session, input);
        }),

      resend: invoicesReadAllProc
        .meta({ rateLimit: "form_submission" })
        .input(z.strictObject({ receiptPublicId: publicIdSchema }))
        .mutation(async ({ ctx, input }) => {
          return ctx.services.compliance.receipts.admin.resend(ctx.session, input);
        }),
    }),
  }),
});

export type ComplianceRouter = typeof complianceRouter;
