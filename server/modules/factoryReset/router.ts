/**
 * Increment 25 (Frozen API): the `factoryReset` router. Checkpoint 2 mounts `start`, `continue` and `abandon`
 * (the deletion stages, runner.ts) after the reviewer's read of checkpoint 1.
 */
import { z } from "zod";
import { ULID_PATTERN } from "../../core/ids.js";
import { adminProcedure, requireCapability, router } from "../../trpc/trpc.js";
import { resetOptions } from "./token.js";

const reset = adminProcedure.use(requireCapability("platform.factory_reset"));
const runInput = z.strictObject({ runId: z.string().regex(ULID_PATTERN) });

export const factoryResetRouter = router({
  readiness: reset.query(({ ctx }) => ctx.services.factoryReset.service.readiness(ctx.session)),
  current: reset.query(({ ctx }) => ctx.services.factoryReset.service.current(ctx.session)),
  report: reset.input(runInput).query(({ ctx, input }) => ctx.services.factoryReset.service.report(ctx.session, input.runId)),
  preview: reset.meta({ rateLimit: "auth_high_risk" }).input(z.strictObject({ options: resetOptions }))
    .mutation(({ ctx, input }) => ctx.services.factoryReset.service.preview(ctx.session, input.options)),
  confirm: reset.meta({ rateLimit: "auth_high_risk" }).input(z.strictObject({
    previewToken: z.string().min(1).max(4096),
    confirmationHost: z.string().min(1).max(255),
    acknowledgements: z.strictObject({
      evidence_exported: z.literal(true).optional(),
      no_off_box_evidence: z.literal(true).optional(),
      evidence_channels_changed: z.literal(true).optional(),
    }),
  })).mutation(({ ctx, input }) => ctx.services.factoryReset.service.confirm(ctx.session, input)),
  cancel: reset.input(runInput).mutation(({ ctx, input }) => ctx.services.factoryReset.service.cancel(ctx.session, input.runId)),
  start: reset.meta({ rateLimit: "auth_high_risk" }).input(runInput)
    .mutation(({ ctx, input }) => ctx.services.factoryReset.service.start(ctx.session, input.runId)),
  continue: reset.meta({ rateLimit: "auth_high_risk" }).input(runInput)
    .mutation(({ ctx, input }) => ctx.services.factoryReset.service.continue(ctx.session, input.runId)),
  abandon: reset.meta({ rateLimit: "auth_high_risk" }).input(z.strictObject({
    runId: z.string().regex(ULID_PATTERN), confirmationHost: z.string().min(1).max(255),
  })).mutation(({ ctx, input }) => ctx.services.factoryReset.service.abandon(ctx.session, input)),
});
