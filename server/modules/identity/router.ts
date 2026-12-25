/**
 * Identity module — tRPC router (mounted at `trpc.identity.*`). Owner: identity module maintainer.
 * Routers validate + guard + call the service. Business rules and scope live in the service.
 */
import { z } from "zod";
import { USER_ROLES, PASSWORD_POLICY } from "../../../shared/domain.js";
import { DomainError } from "../../core/errors.js";
import { ULID_PATTERN } from "../../core/ids.js";
import {
  adminProcedure,
  protectedProcedure,
  publicProcedure,
  requireCapability,
  router,
  sessionProcedure,
  staffProcedure,
} from "../../trpc/trpc.js";
import { isSystemStatusReasonCode } from "./live.js";
import { emailSchema, newCustomerRefSchema, nameInputOf, nameInputShape, namePartsShape, refineNameInput, type NameParts } from "./normalize.js";
import { billingDetailsSchema } from "../../../shared/billingDetails.js";
import { AUTH_METHODS } from "../../../shared/domain.js";
import { MFA_DEFAULT_CHOICES, MFA_METHODS } from "../../../shared/mfaMethod.js";
import {
  COUNTRY_RULE_MODES, ENTRA_MFA_MODES, RESTRICTION_SCOPES, SIGN_IN_EVENT_KINDS, SSO_JIT_MODES, SSO_MAPPED_ROLES, SSO_PROTOCOLS, USER_STATUSES,
} from "./schema.js";
import type { SignInMethods } from "./sso/service.js";
import type { Services } from "../../container.js";

/** Raw bound only (policy is enforced by the service with code-point counting; never truncated). */
const password = z.string().min(1).max(1024);
const token = z.string().min(1).max(128);
const publicId = z.string().regex(ULID_PATTERN, "Invalid identifier.");
const reasonCode = z.string().regex(/^[A-Z][A-Z0-9_]{2,39}$/);
const listInput = z
  .strictObject({
    query: z.string().max(120).optional(),
    status: z.enum(USER_STATUSES).optional(),
    cursor: z.string().max(64).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .optional();
const guid = z.string().trim().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "Enter a GUID.");
const ssoConfigInput = z.strictObject({
  expectedVersion: z.number().int().min(1),
  tenantId: guid.nullable(),
  clientId: guid.nullable(),
  /** Write-only: omit = keep, null = clear, string = replace. */
  clientSecret: z.string().min(1).max(512).nullable().optional(),
  buttonLabel: z.string().trim().max(60).nullable(),
  allowedDomains: z.array(z.string().trim().min(1).max(253)).max(50),
  jitMode: z.enum(SSO_JIT_MODES),
  jitStaffAppRole: z.string().trim().max(120).nullable(),
  jitDailyLimit: z.number().int().min(1).max(500),
  protocol: z.enum(SSO_PROTOCOLS),
  samlEntityId: z.string().trim().min(1).max(255).nullable(),
  entraMfaMode: z.enum(ENTRA_MFA_MODES),
  entraModeConfirmation: z.string().max(40).optional(),
  acceptedAuthnContexts: z.array(z.string().trim().min(1).max(255)).max(10),
  allowedRoles: z.array(z.enum(USER_ROLES)).min(1).max(USER_ROLES.length),
});
const ssoManage = adminProcedure.use(requireCapability("identity.sso.manage"));
const expectedVersion = z.number().int().min(1);

/** Adds the sign-in method column (password / Microsoft) to list pages. */
async function withSignInMethods<T extends { publicId: string }>(services: Services, page: { items: T[]; nextCursor: string | null }) {
  const methods = await services.identity.sso.signInMethods(page.items.map((item) => item.publicId));
  const none: SignInMethods = { password: false, sso: null };
  return { ...page, items: page.items.map((item) => ({ ...item, signInMethods: methods.get(item.publicId) ?? none })) };
}

const country = z.string().regex(/^[A-Z]{2}$/, "Use a two-letter country code.");
const cursor = z.string().max(64).optional();
const limit = z.number().int().min(1).max(100).optional();
const signInLogFilter = z.strictObject({
  kind: z.enum(SIGN_IN_EVENT_KINDS).optional(),
  userId: publicId.optional(),
  role: z.enum(USER_ROLES).optional(),
  authMethod: z.enum(AUTH_METHODS).optional(),
  country: country.optional(),
  ip: z.string().trim().min(2).max(64).optional(),
  from: z.date().optional(),
  to: z.date().optional(),
  cursor,
  limit,
});
const perRole = (min: number, max: number) =>
  z.strictObject({ customer: z.number().int().min(min).max(max).nullable(), staff: z.number().int().min(min).max(max).nullable(), admin: z.number().int().min(min).max(max).nullable() });
const restrictionsInput = z.strictObject({
  expectedVersion: z.number().int().min(1),
  enabled: z.boolean(),
  maxConcurrentPerUser: z.number().int().min(1).max(50).nullable(),
  idleMinutes: perRole(5, 240),
  absoluteHours: perRole(1, 72),
  consoleIpAllowList: z.array(z.string().trim().min(1).max(64)).max(100),
  countryMode: z.enum(COUNTRY_RULE_MODES),
  countryScope: z.enum(RESTRICTION_SCOPES),
  countries: z.array(z.string().trim().min(2).max(2)).max(250),
  allowUnknownCountry: z.boolean(),
});

/** L-25i: a status change never carries a system reason code (refused here as INVALID_INPUT, and again in setStatus). */
const statusReasonCode = reasonCode.refine((code) => !isSystemStatusReasonCode(code), { message: "That reason code is reserved for the system." });
const statusInput = z.strictObject({ customerId: publicId, status: z.enum(["active", "suspended", "deactivated"]), reasonCode: statusReasonCode });

const partsOf = (input: { firstName: string; lastName: string; preferredName: string | null }): NameParts => ({
  firstName: input.firstName, lastName: input.lastName, preferredName: input.preferredName,
});

export const identityRouter = router({
  passwordPolicy: publicProcedure.query(() => ({ minLength: PASSWORD_POLICY.minLength, maxLength: PASSWORD_POLICY.maxLength })),

  register: publicProcedure
    .meta({ rateLimit: "auth_high_risk" })
    // D1/D4 (increment 08): name parts; optional billing information validated IN FULL here, before any account
    // lookup, so an invalid billing section fails identically for new and existing addresses.
    .input(z.strictObject({ email: emailSchema, ...nameInputShape, password, referralCode: z.string().trim().max(16).optional(), billing: billingDetailsSchema.nullish() }).superRefine(refineNameInput))
    .mutation(({ ctx, input }) =>
      ctx.services.identity.auth.register(
        { email: input.email, ...nameInputOf(input), password: input.password, ...(input.referralCode !== undefined ? { referralCode: input.referralCode } : {}), billing: input.billing ?? null },
        { ipAddress: ctx.request.ipAddress, userAgent: ctx.request.userAgent },
      ),
    ),

  signIn: publicProcedure
    .meta({ rateLimit: "user_login" })
    .input(z.strictObject({ email: z.string().max(320), password }))
    .mutation(async ({ ctx, input }) => {
      // An existing session on this browser is ended before a new identity is established (no fixation).
      if (ctx.session) await ctx.services.identity.auth.signOut(ctx.session);
      const result = await ctx.services.identity.auth.signIn(input, { ipAddress: ctx.request.ipAddress, userAgent: ctx.request.userAgent });
      ctx.transport.issue(result.issued);
      return { nextStep: result.nextStep };
    }),

  verifyEmail: publicProcedure
    .meta({ rateLimit: "auth_high_risk" })
    .input(z.strictObject({ token }))
    .mutation(async ({ ctx, input }) => {
      const result = await ctx.services.identity.auth.verifyEmail(input.token, ctx.session);
      if (result.issued) ctx.transport.issue(result.issued);
      return { verified: true as const };
    }),

  requestPasswordReset: publicProcedure
    .meta({ rateLimit: "auth_high_risk" })
    .input(z.strictObject({ email: emailSchema }))
    .mutation(({ ctx, input }) => ctx.services.identity.auth.requestPasswordReset(input)),

  resetPassword: publicProcedure
    .meta({ rateLimit: "auth_high_risk" })
    .input(z.strictObject({ token, password }))
    .mutation(async ({ ctx, input }) => {
      const result = await ctx.services.identity.auth.resetPassword(input);
      if (ctx.session) ctx.transport.clear(); // all sessions were revoked
      return result;
    }),

  activateAccount: publicProcedure
    .meta({ rateLimit: "auth_high_risk" })
    .input(z.strictObject({ token, password }))
    .mutation(({ ctx, input }) => ctx.services.identity.auth.activateAccount(input)),

  signOut: publicProcedure.mutation(async ({ ctx }) => {
    await ctx.services.identity.auth.signOut(ctx.session);
    ctx.transport.clear();
    return { ok: true as const };
  }),

  /** The single next-action endpoint: the client renders `nextStep` and nothing else decides routing. */
  me: sessionProcedure.meta({ sessionProbe: true }).query(async ({ ctx }) => {
    const user = await ctx.services.identity.getUser(ctx.session.userId);
    if (!user) throw new DomainError("UNAUTHENTICATED", "NO_SESSION", "Please sign in to continue.");
    const timing = await ctx.services.identity.sessions.timing(ctx.session.sessionId);
    if (!timing) throw new DomainError("UNAUTHENTICATED", "NO_SESSION", "Please sign in to continue.");
    return {
      user: {
        publicId: user.publicId, role: user.role, name: user.name, email: user.email, customerRef: user.customerRef, status: user.status,
        // D1: greeting uses preferred, else first name; parts are derived for accounts from before 08 until saved.
        firstName: user.firstName ?? "", lastName: user.lastName ?? "", preferredName: user.preferredName ?? null, greetingName: user.greetingName ?? user.name,
      },
      state: ctx.session.state,
      pendingSteps: [...ctx.session.pendingSteps],
      nextStep: ctx.session.pendingSteps[0] ?? null,
      // Increment 12 (D2): the client guard hosts enroll_mfa / acknowledge_recovery_codes on /welcome when true.
      welcomeHostsMfa: await ctx.services.identity.transitions.welcomeHostsMfa({ id: ctx.session.userId, role: ctx.session.role }, ctx.session.pendingSteps),
      // Increment 17: verification method facts for the sign-in / security screens (no address, code or marker).
      mfa: await ctx.services.identity.mfa.overview(ctx.session),
      session: {
        idleTimeoutSeconds: timing.idleTimeoutSeconds,
        absoluteExpiresAt: timing.absoluteExpiresAt.toISOString(),
        authMethod: ctx.session.authMethod,
      },
    };
  }),

  resendVerification: sessionProcedure
    .meta({ rateLimit: "auth_high_risk" })
    .mutation(({ ctx }) => ctx.services.identity.auth.resendVerification(ctx.session)),

  changePassword: sessionProcedure
    .meta({ rateLimit: "auth_high_risk" })
    .input(z.strictObject({ currentPassword: password, newPassword: password }))
    .mutation(async ({ ctx, input }) => {
      const result = await ctx.services.identity.auth.changePassword(ctx.session, input);
      ctx.transport.issue(result.issued);
      return { nextStep: result.nextStep };
    }),

  profile: router({
    update: protectedProcedure.input(z.strictObject(nameInputShape).superRefine(refineNameInput)).mutation(async ({ ctx, input }) => {
      await ctx.services.identity.admin.updateOwnProfile(ctx.session, nameInputOf(input));
      return { ok: true as const };
    }),
  }),

  sessions: router({
    list: protectedProcedure.query(async ({ ctx }) => ({ items: await ctx.services.identity.listSessions(ctx.session) })),
    revoke: protectedProcedure.input(z.strictObject({ sessionId: publicId })).mutation(async ({ ctx, input }) => {
      await ctx.services.identity.admin.revokeOwnSession(ctx.session, input.sessionId);
      if (input.sessionId === ctx.session.sessionId) ctx.transport.clear();
      return { ok: true as const };
    }),
    revokeOthers: protectedProcedure.mutation(async ({ ctx }) => ({
      revoked: await ctx.services.identity.admin.revokeOtherSessions(ctx.session),
    })),
  }),

  /** Increment 04: the caller's own security overview (sessions + recent sign-in activity). */
  security: router({
    overview: protectedProcedure.query(({ ctx }) => ctx.services.identity.centre.securityOverview(ctx.session)),
  }),

  /** Microsoft Entra ID single sign-on (raw start/callback/complete routes live in http.ts). */
  sso: router({
    publicConfig: publicProcedure.query(({ ctx }) => ctx.services.identity.sso.publicConfig()),
    prepare: protectedProcedure
      .meta({ rateLimit: "auth_high_risk" })
      .input(z.strictObject({ purpose: z.enum(["link", "step_up", "test"]), next: z.string().max(512).optional() }))
      .mutation(({ ctx, input }) => ctx.services.identity.sso.prepare(ctx.session, input.purpose, input.next)),
    myLink: protectedProcedure.query(({ ctx }) => ctx.services.identity.sso.myLink(ctx.session)),
    unlinkSelf: protectedProcedure.meta({ rateLimit: "auth_high_risk" }).mutation(async ({ ctx }) => {
      await ctx.services.identity.sso.unlinkSelf(ctx.session);
      return { ok: true as const };
    }),
  }),

  admin: router({
    sessions: router({
      list: staffProcedure
        .use(requireCapability("sessions.read_all"))
        .input(z.strictObject({ role: z.enum(USER_ROLES).optional(), authMethod: z.enum(AUTH_METHODS).optional(), country: country.optional(), userId: publicId.optional(), cursor, limit }).optional())
        .query(({ ctx, input }) => ctx.services.identity.centre.listSessions(ctx.session, input ?? {})),
      end: adminProcedure
        .use(requireCapability("sessions.revoke_any"))
        .input(z.strictObject({ sessionId: publicId, reasonCode }))
        .mutation(({ ctx, input }) => ctx.services.identity.centre.endSession(ctx.session, input.sessionId, input.reasonCode)),
      endForUser: adminProcedure
        .use(requireCapability("sessions.revoke_any"))
        .input(z.strictObject({ userId: publicId, reasonCode }))
        .mutation(({ ctx, input }) => ctx.services.identity.centre.endForUser(ctx.session, input.userId, input.reasonCode)),
      endAllCustomers: adminProcedure
        .use(requireCapability("sessions.revoke_any"))
        .input(z.strictObject({ reasonCode }))
        .mutation(({ ctx, input }) => ctx.services.identity.centre.endAllCustomers(ctx.session, input)),
    }),
    signInLog: router({
      list: staffProcedure
        .use(requireCapability("sessions.read_all"))
        .input(signInLogFilter.optional())
        .query(({ ctx, input }) => ctx.services.identity.centre.listSignInLog(ctx.session, input ?? {})),
      export: adminProcedure
        .use(requireCapability("sessions.read_all"))
        .input(signInLogFilter.omit({ cursor: true, limit: true }).optional())
        .mutation(({ ctx, input }) => ctx.services.identity.centre.exportSignInLog(ctx.session, input ?? {})),
    }),
    /**
     * Increment 17 (R14/R15): verification method stored on NEW local customer accounts. Administrators only; the
     * change needs a fresh (authenticator/passkey) step-up — re-checked under lock in the service. Audited.
     */
    mfaDefault: router({
      get: adminProcedure.query(({ ctx }) => ctx.services.identity.mfa.getDefault(ctx.session)),
      set: adminProcedure
        .use(requireCapability("platform.settings.manage"))
        // Increment 23 (D2): any of S1 (now also "choose"), S2, S3; at least one. The service validates again.
        .input(z.strictObject({
          method: z.enum(MFA_DEFAULT_CHOICES).optional(),
          customerMethods: z.array(z.enum(MFA_METHODS)).min(1).max(3).optional(),
          customerSelfChange: z.boolean().optional(),
        }).refine((v) => v.method !== undefined || v.customerMethods !== undefined || v.customerSelfChange !== undefined, { message: "Change at least one setting." }))
        .mutation(({ ctx, input }) => ctx.services.identity.mfa.setDefault(ctx.session, {
          ...(input.method !== undefined ? { method: input.method } : {}),
          ...(input.customerMethods !== undefined ? { customerMethods: input.customerMethods } : {}),
          ...(input.customerSelfChange !== undefined ? { customerSelfChange: input.customerSelfChange } : {}),
        })),
    }),
    restrictions: router({
      get: adminProcedure.use(requireCapability("sessions.policy.manage")).query(({ ctx }) => ctx.services.identity.centre.getRestrictions(ctx.session)),
      update: adminProcedure
        .use(requireCapability("sessions.policy.manage"))
        .input(restrictionsInput)
        .mutation(({ ctx, input }) => ctx.services.identity.centre.updateRestrictions(ctx.session, input)),
    }),
    sso: router({
      get: adminProcedure.use(requireCapability("identity.sso.manage")).query(({ ctx }) => ctx.services.identity.sso.adminView()),
      update: adminProcedure
        .use(requireCapability("identity.sso.manage"))
        .input(ssoConfigInput)
        .mutation(({ ctx, input }) => ctx.services.identity.sso.updateConfig(ctx.session, input)),
      setEnabled: adminProcedure
        .use(requireCapability("identity.sso.manage"))
        .input(z.strictObject({ enabled: z.boolean(), expectedVersion: z.number().int().min(1) }))
        .mutation(({ ctx, input }) => ctx.services.identity.sso.setEnabled(ctx.session, input.enabled, input.expectedVersion)),
      bindUser: adminProcedure
        .use(requireCapability("identity.sso.manage"))
        .input(z.strictObject({ userId: publicId, objectId: guid }))
        .mutation(({ ctx, input }) => ctx.services.identity.sso.bindUser(ctx.session, input.userId, input.objectId)),
      unbindUser: adminProcedure
        .use(requireCapability("identity.sso.manage"))
        .input(z.strictObject({ userId: publicId }))
        .mutation(async ({ ctx, input }) => {
          await ctx.services.identity.sso.unbindUser(ctx.session, input.userId);
          return { ok: true as const };
        }),
      /* increment 07 — SAML 2.0 (D10). Each mutation returns the refreshed admin view. */
      saml: router({
        importMetadata: ssoManage
          .input(z.union([
            z.strictObject({ expectedVersion, url: z.string().trim().min(10).max(2048) }),
            z.strictObject({ expectedVersion, xml: z.string().min(100).max(512 * 1024) }),
          ]))
          .mutation(async ({ ctx, input }) => {
            const result = await ctx.services.identity.sso.saml.importMetadata(ctx.session, input);
            return { result, view: await ctx.services.identity.sso.adminView() };
          }),
        addCertificate: ssoManage
          .input(z.strictObject({ expectedVersion, pem: z.string().min(100).max(16 * 1024) }))
          .mutation(async ({ ctx, input }) => {
            await ctx.services.identity.sso.saml.addCertificate(ctx.session, input);
            return ctx.services.identity.sso.adminView();
          }),
        retireCertificate: ssoManage
          .input(z.strictObject({ expectedVersion, certificateId: publicId }))
          .mutation(async ({ ctx, input }) => {
            await ctx.services.identity.sso.saml.retireCertificate(ctx.session, input);
            return ctx.services.identity.sso.adminView();
          }),
      }),
      roleMappings: router({
        set: ssoManage
          .input(z.strictObject({
            expectedVersion,
            mappings: z.array(z.strictObject({ appRoleValue: z.string().trim().min(1).max(120), role: z.enum(SSO_MAPPED_ROLES) })).max(20),
          }))
          .mutation(async ({ ctx, input }) => {
            await ctx.services.identity.sso.saml.setRoleMappings(ctx.session, input);
            return ctx.services.identity.sso.adminView();
          }),
      }),
    }),
    customers: router({
      list: staffProcedure
        .use(requireCapability("customers.read_all"))
        .input(listInput)
        .query(async ({ ctx, input }) => withSignInMethods(ctx.services, await ctx.services.identity.searchCustomers(ctx.session, input ?? {}))),
      get: staffProcedure
        .use(requireCapability("customers.read_all"))
        .input(z.strictObject({ customerId: publicId }))
        .query(({ ctx, input }) => ctx.services.identity.admin.getCustomer(ctx.session, input.customerId)),
      create: adminProcedure
        .use(requireCapability("customers.manage"))
        .input(z.strictObject({ email: emailSchema, ...nameInputShape, customerRef: newCustomerRefSchema.optional() }).superRefine(refineNameInput))
        .mutation(({ ctx, input }) =>
          ctx.services.identity.admin.createCustomer(ctx.session, { email: input.email, ...nameInputOf(input), ...(input.customerRef ? { customerRef: input.customerRef } : {}) }),
        ),
      updateName: adminProcedure
        .use(requireCapability("customers.manage"))
        .input(z.strictObject({ customerId: publicId, ...namePartsShape, expectedVersion: z.number().int().min(1) }))
        .mutation(({ ctx, input }) =>
          ctx.services.identity.admin.updateCustomerName(ctx.session, input.customerId, { nameParts: partsOf(input), expectedVersion: input.expectedVersion }),
        ),
      resendInvitation: adminProcedure
        .use(requireCapability("customers.manage"))
        .input(z.strictObject({ customerId: publicId }))
        .mutation(({ ctx, input }) => ctx.services.identity.admin.resendInvitation(ctx.session, input.customerId)),
      setStatus: adminProcedure
        .use(requireCapability("customers.manage"))
        .input(statusInput)
        .mutation(({ ctx, input }) => ctx.services.identity.admin.setCustomerStatus(ctx.session, input.customerId, input.status, input.reasonCode)),
      /** Increment 16: a fresh candidate customer ID from the current name; reserves and changes nothing. */
      suggestReference: adminProcedure
        .use(requireCapability("customers.reference.change"))
        .input(z.strictObject({ customerId: publicId }))
        .mutation(({ ctx, input }) => ctx.services.identity.admin.suggestReference(ctx.session, input.customerId)),
      /**
       * Increment 16: "Convert all customers to the standard ID format". preview only counts (read capability on the
       * route, customers.reference.change checked in the service, no step-up); run converts a batch and needs
       * customers.reference.change with a fresh step-up. Call run with the returned nextCursor until `done`.
       */
      standardiseReferences: router({
        preview: adminProcedure
          .meta({ rateLimit: "expensive" })
          .use(requireCapability("customers.read_all"))
          .query(({ ctx }) => ctx.services.identity.admin.standardiseReferencesPreview(ctx.session)),
        run: adminProcedure
          .meta({ rateLimit: "expensive" })
          .use(requireCapability("customers.reference.change"))
          .input(z.strictObject({ confirm: z.literal("CONVERT"), limit: z.number().int().min(1).max(100).default(50), cursor: z.string().max(40).nullish() }))
          .mutation(({ ctx, input }) => ctx.services.identity.admin.standardiseReferencesRun(ctx.session, { limit: input.limit, cursor: input.cursor ?? null })),
      }),
      changeReference: adminProcedure
        .use(requireCapability("customers.reference.change"))
        .input(z.strictObject({ customerId: publicId, newReference: newCustomerRefSchema, expectedVersion: z.number().int().min(1), reasonCode }))
        .mutation(({ ctx, input }) =>
          ctx.services.identity.admin.changeReference(ctx.session, input.customerId, input.newReference, input.expectedVersion, input.reasonCode),
        ),
    }),
    users: router({
      revokeSessions: adminProcedure
        .use(requireCapability("sessions.revoke_any"))
        .input(z.strictObject({ userId: publicId }))
        .mutation(({ ctx, input }) => ctx.services.identity.admin.revokeUserSessions(ctx.session, input.userId)),
    }),
    staff: router({
      list: adminProcedure
        .use(requireCapability("staff.manage"))
        .input(listInput)
        .query(async ({ ctx, input }) => withSignInMethods(ctx.services, await ctx.services.identity.admin.listStaff(ctx.session, input ?? {}))),
      create: adminProcedure
        .use(requireCapability("staff.manage"))
        .input(z.strictObject({ email: emailSchema, ...nameInputShape, role: z.enum(["staff", "admin"]) }).superRefine(refineNameInput))
        .mutation(({ ctx, input }) => ctx.services.identity.admin.createStaff(ctx.session, { email: input.email, ...nameInputOf(input), role: input.role })),
      resendInvitation: adminProcedure
        .use(requireCapability("staff.manage"))
        .input(z.strictObject({ userId: publicId }))
        .mutation(({ ctx, input }) => ctx.services.identity.admin.resendInvitation(ctx.session, input.userId, ["staff", "admin"])),
      changeRole: adminProcedure
        .use(requireCapability("staff.manage"))
        .input(z.strictObject({ userId: publicId, role: z.enum(USER_ROLES), expectedVersion: z.number().int().min(1) }))
        .mutation(({ ctx, input }) => ctx.services.identity.admin.changeRole(ctx.session, input.userId, input.role, input.expectedVersion)),
      setStatus: adminProcedure
        .use(requireCapability("staff.manage"))
        .input(z.strictObject({ userId: publicId, status: z.enum(["active", "suspended", "deactivated"]), reasonCode: statusReasonCode }))
        .mutation(({ ctx, input }) => ctx.services.identity.admin.setStaffStatus(ctx.session, input.userId, input.status, input.reasonCode)),
    }),
  }),
});
