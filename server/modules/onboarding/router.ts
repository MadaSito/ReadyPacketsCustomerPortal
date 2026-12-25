/**
 * Increment 12 — tRPC router for the Customer Welcome Wizard (`appRouter.onboarding`).
 *
 * Owner: integrations maintainer (`server/modules/onboarding/router.ts`).
 *
 * Sub-routers:
 *  - `onboarding.admin.*`: `adminProcedure.use(requireCapability("onboarding.manage"))`
 *    (fresh step-up enforced inside `publish` and `setEnabled`, never on read/draft/preview/policyOptions).
 *  - `onboarding.runner.*`: `sessionProcedure` (allows remediation sessions; writes rate-limited with `form_submission`).
 */
import { z } from "zod";
import {
  ONBOARDING_MAX_CHANGE_SUMMARY_LENGTH,
  onboardingCanvasLayoutSchema,
  onboardingDraftDefinitionSchema,
  onboardingStepKeySchema,
  ulidSchema,
} from "../../../shared/onboardingWizard.js";
import {
  adminProcedure,
  requireCapability,
  router,
  sessionProcedure,
} from "../../trpc/trpc.js";

const onboardingAdminProcedure = adminProcedure.use(requireCapability("onboarding.manage")).meta({ rateLimit: "form_submission" });
const onboardingAdminQueryProcedure = adminProcedure.use(requireCapability("onboarding.manage"));
const runnerWriteProcedure = sessionProcedure.meta({ rateLimit: "form_submission" });

const sha256HexSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{64}$/i, "Invalid content hash.")
  .transform((value) => value.toLowerCase());

const adminRouter = router({
  get: onboardingAdminQueryProcedure.query(({ ctx }) => ctx.services.onboarding.admin.get(ctx.session)),

  saveDraft: onboardingAdminProcedure
    .input(
      z.strictObject({
        expectedVersion: z.number().int().min(1),
        definition: onboardingDraftDefinitionSchema,
        layout: onboardingCanvasLayoutSchema.nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) => ctx.services.onboarding.admin.saveDraft(ctx.session, input)),

  resetDraft: onboardingAdminProcedure
    .input(
      z.strictObject({
        expectedVersion: z.number().int().min(1),
        fromVersionPublicId: ulidSchema.optional(),
      }),
    )
    .mutation(({ ctx, input }) => ctx.services.onboarding.admin.resetDraft(ctx.session, input)),

  publish: onboardingAdminProcedure
    .input(
      z.strictObject({
        expectedDraftVersion: z.number().int().min(1),
        changeSummary: z
          .string()
          .transform((value) => value.normalize("NFC").trim())
          .pipe(
            z
              .string()
              .min(1, "Enter a short summary of what changed.")
              .max(ONBOARDING_MAX_CHANGE_SUMMARY_LENGTH),
          ),
        requireRepeat: z.boolean().default(false),
      }),
    )
    .mutation(({ ctx, input }) => ctx.services.onboarding.admin.publish(ctx.session, input)),

  setEnabled: onboardingAdminProcedure
    .input(
      z.strictObject({
        enabled: z.boolean(),
        expectedHeadVersion: z.number().int().min(1),
      }),
    )
    .mutation(({ ctx, input }) => ctx.services.onboarding.admin.setEnabled(ctx.session, input)),

  listVersions: onboardingAdminQueryProcedure
    .input(
      z
        .strictObject({
          limit: z.number().int().min(1).max(100).optional(),
        })
        .optional(),
    )
    .query(({ ctx, input }) => ctx.services.onboarding.admin.listVersions(ctx.session, input)),

  getVersion: onboardingAdminQueryProcedure
    .input(
      z.strictObject({
        versionPublicId: ulidSchema,
      }),
    )
    .query(({ ctx, input }) => ctx.services.onboarding.admin.getVersion(ctx.session, input)),

  preview: onboardingAdminProcedure
    .input(
      z.strictObject({
        definition: onboardingDraftDefinitionSchema,
      }),
    )
    .mutation(({ ctx, input }) => ctx.services.onboarding.admin.preview(ctx.session, input)),

  policyOptions: onboardingAdminQueryProcedure
    .input(
      z
        .strictObject({
          kind: z.enum(["standard", "custom_acceptance"]).optional(),
        })
        .optional(),
    )
    .query(({ ctx, input }) => ctx.services.onboarding.admin.policyOptions(ctx.session, input)),
});

const runnerRouter = router({
  state: sessionProcedure.query(({ ctx }) => ctx.services.onboarding.runner.state(ctx.session)),

  enter: runnerWriteProcedure
    .input(
      z
        .strictObject({
          wizardVersionPublicId: ulidSchema.optional(),
          stepKey: onboardingStepKeySchema.optional(),
          expectedRowVersion: z.number().int().min(1).optional(),
        })
        .optional(),
    )
    .mutation(({ ctx, input }) => ctx.services.onboarding.runner.enter(ctx.session, input)),

  advance: runnerWriteProcedure
    .input(
      z.strictObject({
        wizardVersionPublicId: ulidSchema,
        stepKey: onboardingStepKeySchema,
        expectedRowVersion: z.number().int().min(1),
        policyVersionPublicId: ulidSchema.optional(),
        contentHash: sha256HexSchema.optional(),
        signerName: z.string().max(200).optional(),
      }),
    )
    .mutation(({ ctx, input }) => ctx.services.onboarding.runner.advance(ctx.session, input)),

  goBack: runnerWriteProcedure
    .input(
      z.strictObject({
        wizardVersionPublicId: ulidSchema,
        stepKey: onboardingStepKeySchema,
        expectedRowVersion: z.number().int().min(1),
      }),
    )
    .mutation(({ ctx, input }) => ctx.services.onboarding.runner.goBack(ctx.session, input)),

  decline: runnerWriteProcedure
    .input(
      z.strictObject({
        wizardVersionPublicId: ulidSchema,
        stepKey: onboardingStepKeySchema,
        expectedRowVersion: z.number().int().min(1),
        policyVersionPublicId: ulidSchema,
        contentHash: sha256HexSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const result = await ctx.services.onboarding.runner.decline(ctx.session, input);
      if (result.outcome === "session_ended") {
        ctx.transport.clear();
      }
      return result;
    }),
});

export const onboardingRouter = router({
  admin: adminRouter,
  runner: runnerRouter,
});
