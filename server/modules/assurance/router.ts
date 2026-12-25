/**
 * Assurance module — tRPC router (mounted at `trpc.assurance.*`). Owner: assurance module maintainer.
 * Nest customer/staff/admin sub-routers as needed. Use only the guards from server/trpc/trpc.ts.
 */
import { z } from "zod";
import { adminProcedure, protectedProcedure, requireCapability, router, sessionProcedure, staffProcedure } from "../../trpc/trpc.js";
import {
  adminCredentialInput, adminMfaTarget, adminSetMfaMethodInput, factorInput, passkeyName, passwordInput, publicId, registrationResponse,
  reissueFactor, sendEmailCodeInput, totpCode,
} from "./input.js";

const proofProcedure = sessionProcedure.meta({ rateLimit: "auth_high_risk" });
const highRisk = protectedProcedure.meta({ rateLimit: "auth_high_risk" });
const administer = staffProcedure.meta({ rateLimit: "auth_high_risk" }).use(requireCapability("customers.credentials.administer"));
/** Verification-method administration: live administrator role (R1); the service re-checks role and capability. */
const administerMethod = adminProcedure.meta({ rateLimit: "auth_high_risk" }).use(requireCapability("customers.credentials.administer"));
const readMethod = adminProcedure.meta({ rateLimit: "auth_high_risk" });
const ok = { ok: true } as const;

export const assuranceRouter = router({
  getState: sessionProcedure.query(({ ctx }) => ctx.services.assurance.getSecurityState(ctx.session)),
  beginTotpEnrollment: proofProcedure.mutation(({ ctx }) => ctx.services.assurance.beginTotpEnrollment(ctx.session)),
  confirmTotpEnrollment: proofProcedure.input(z.strictObject({ code: totpCode })).mutation(async ({ ctx, input }) => {
    const result = await ctx.services.assurance.confirmTotpEnrollment(ctx.session, input.code);
    if (result.issued) ctx.transport.issue(result.issued);
    return result.data;
  }),
  acknowledgeRecoveryCodes: sessionProcedure.input(z.strictObject({ recoverySetId: publicId }))
    .mutation(({ ctx, input }) => ctx.services.assurance.acknowledgeRecoveryCodes(ctx.session, input.recoverySetId)),
  recoverUnacknowledgedCodes: proofProcedure.input(z.strictObject({ factor: reissueFactor }))
    .mutation(({ ctx, input }) => ctx.services.assurance.recoverUnacknowledgedCodes(ctx.session, input.factor)),
  regenerateRecoveryCodes: highRisk.mutation(({ ctx }) => ctx.services.assurance.regenerateRecoveryCodes(ctx.session)),
  /** Increment 23 (D3.4): first-sign-in choice (first pending step choose_mfa_method) and going back to it. */
  chooseMfaMethod: proofProcedure.input(z.strictObject({ method: z.enum(["authenticator", "email"]) }))
    .mutation(({ ctx, input }) => ctx.services.assurance.chooseMfaMethod(ctx.session, input)),
  resetMfaChoice: proofProcedure.mutation(({ ctx }) => ctx.services.assurance.resetMfaChoice(ctx.session)),
  /** Increment 23 (D5): self-service change on the Security page (full session; per-account auth_high_risk). */
  beginMfaMethodChange: highRisk.input(z.strictObject({ method: z.enum(["authenticator", "email", "both"]) })).mutation(async ({ ctx, input }) => {
    const result = await ctx.services.assurance.beginMfaMethodChange(ctx.session, input);
    if (result.issued) ctx.transport.issue(result.issued);
    return result.data;
  }),
  cancelMfaMethodChange: highRisk.mutation(({ ctx }) => ctx.services.assurance.cancelMfaMethodChange(ctx.session)),
  commitMfaMethodChange: highRisk.input(z.strictObject({ code: totpCode.optional() })).mutation(async ({ ctx, input }) => {
    const result = await ctx.services.assurance.commitMfaMethodChange(ctx.session, input);
    ctx.transport.issue(result.issued);
    return result.data;
  }),
  /** Increment 17: explicit "Send code" only; never on page load. */
  sendEmailCode: proofProcedure.input(sendEmailCodeInput)
    .mutation(({ ctx, input }) => ctx.services.assurance.sendEmailCode(ctx.session, input)),
  challenge: proofProcedure.input(factorInput).mutation(async ({ ctx, input }) => {
    ctx.transport.issue(await ctx.services.assurance.challenge(ctx.session, input));
    return ok;
  }),
  stepUp: highRisk.input(z.strictObject({ password: passwordInput.optional(), factor: factorInput })).mutation(async ({ ctx, input }) => {
    ctx.transport.issue(await ctx.services.assurance.stepUp(ctx.session, input.password, input.factor));
    return ok;
  }),
  disableTotp: highRisk.mutation(({ ctx }) => ctx.services.assurance.disableTotp(ctx.session)),
  listPasskeys: protectedProcedure.query(({ ctx }) => ctx.services.assurance.listPasskeys(ctx.session)),
  beginPasskeyAuthentication: proofProcedure.input(z.strictObject({ purpose: z.enum(["challenge", "step_up", "recovery_reissue"]) }))
    .mutation(({ ctx, input }) => ctx.services.assurance.beginPasskeyAuthentication(ctx.session, input.purpose)),
  beginPasskeyRegistration: highRisk.mutation(({ ctx }) => ctx.services.assurance.beginPasskeyRegistration(ctx.session)),
  finishPasskeyRegistration: highRisk.input(z.strictObject({ challengeId: publicId, response: registrationResponse, name: passkeyName }))
    .mutation(({ ctx, input }) => ctx.services.assurance.finishPasskeyRegistration(ctx.session, input.challengeId, input.response, input.name)),
  renamePasskey: highRisk.input(z.strictObject({ publicId, name: passkeyName }))
    .mutation(({ ctx, input }) => ctx.services.assurance.renamePasskey(ctx.session, input.publicId, input.name)),
  removePasskey: highRisk.input(z.strictObject({ publicId }))
    .mutation(({ ctx, input }) => ctx.services.assurance.removePasskey(ctx.session, input.publicId)),
  admin: router({
    mailReadiness: administer.query(({ ctx }) => ctx.services.assurance.mailReadiness(ctx.session)),
    setCredential: administer.input(adminCredentialInput)
      .mutation(({ ctx, input }) => ctx.services.assurance.administerCredential(ctx.session, input)),
    resetMfa: administer.input(z.strictObject({ customerId: publicId }))
      .mutation(({ ctx, input }) => ctx.services.assurance.resetMfa(ctx.session, input.customerId)),
    getMfaMethod: readMethod.input(adminMfaTarget).query(({ ctx, input }) => ctx.services.assurance.getMfaMethod(ctx.session, input)),
    setMfaMethod: administerMethod.input(adminSetMfaMethodInput)
      .mutation(({ ctx, input }) => ctx.services.assurance.setMfaMethod(ctx.session, input)),
  }),
});
