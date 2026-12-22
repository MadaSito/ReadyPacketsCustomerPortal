/**
 * Increment 23 (D9): first-sign-in method choice, cooling stamps and the settings view, against the real identity
 * and assurance modules (real sessions, transitions and tRPC middleware). Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Services } from "../../container.js";
import { randomToken, ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal, SessionTransport, Tx } from "../../core/types.js";
import { appRouter } from "../../trpc/root.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createTestDeps } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { PASSWORD_RESET_JOB } from "../identity/auth.js";
import { deriveNameParts } from "../identity/normalize.js";
import { createIdentityModule } from "../identity/index.js";
import { createMfaMethodService } from "../identity/mfaMethod.js";
import { customerRefHistory, customerRefReservations, identityTokens, sessionRestrictions, signInEvents, ssoIdentities, userSessions, users } from "../identity/schema.js";
import { createAssuranceModule } from "./index.js";
import { lastMethodChangeInTx } from "./methodChange.js";
import * as assuranceSchema from "./schema.js";
import { totp } from "./store.js";

const caller = createCallerFactory(appRouter);
const DAY = 24 * 3_600_000;

describe("increment 23: first-sign-in method choice (real identity + assurance)", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb({ schema: { users, userSessions, identityTokens, sessionRestrictions, signInEvents, ssoIdentities, customerRefReservations, customerRefHistory, ...assuranceSchema } });
  });
  afterAll(() => db?.cleanup());

  function harness(opts: { mailReady?: boolean; methods?: ("authenticator" | "email" | "both")[] } = {}) {
    const h = createTestDeps({ db: db.db });
    h.services.identity = createIdentityModule(h.deps);
    h.services.assurance = createAssuranceModule(h.deps);
    const notify = vi.fn();
    h.services.engagement = { notify } as unknown as Services["engagement"];
    const codes: { userId: number; code: string }[] = [];
    const mail = { ready: opts.mailReady ?? true };
    h.services.jobAdmin = {
      getMailReadiness: async () => ({ ready: mail.ready }),
      getEmailCodeMailReadiness: async () => ({ ready: mail.ready }),
      enqueueEmailCode: async (input: { userId: number; code: string }) => { codes.push(input); },
      purgeEmailCode: async () => {},
    } as unknown as Services["jobAdmin"];
    void h.settings.set("identity.mfa.default_method.customer", "choose");
    void h.settings.set("identity.mfa.customer_methods", opts.methods ?? ["authenticator", "email"]);
    // Services the real data routes would reach; LA4 asserts they are never called for a choosing session.
    const ordersList = vi.fn();
    h.services.orders = { orders: { list: ordersList } } as unknown as Services["orders"];

    function browser() {
      let token: string | undefined;
      const transport: SessionTransport = { issue: (s) => { token = s.token; }, clear: () => { token = undefined; } };
      const resolve = (input = token) => h.services.identity.sessionResolver.resolve({ token: input, transport: "cookie" });
      const api = (session: SessionPrincipal | null) => caller({ session, transport, services: h.services, request: newRequestContext("test") } as never);
      const now = async () => api(await resolve());
      return { api, resolve, now, token: () => token };
    }
    /** A customer created through the real insertUser path (so S1 decides whether a choice is pending). */
    async function customer(input: { verified?: boolean } = {}) {
      const email = `${ulid(+h.clock.now()).toLowerCase()}@example.test`;
      const password = randomToken(24);
      const created = await db.db.transaction((tx) => h.services.identity.auth.insertUser(tx as Tx, {
        email, name: "Zeus Greene", role: "customer", status: "active", origin: "admin",
        emailVerifiedAt: input.verified === false ? null : h.clock.now(),
      }));
      await h.services.identity.setPassword(created.id, password, { mustChange: false });
      return { email, password, userId: created.id, publicId: created.publicId };
    }
    const userRow = async (id: number) => (await db.db.select().from(users).where(eq(users.id, id)).limit(1))[0]!;
    const sessionRows = async (userId: number) => db.db.select().from(userSessions).where(eq(userSessions.userId, userId));
    /** A full administrator session with a fresh step-up (authenticator enrolled through the real flow). */
    async function admin() {
      const publicId = ulid(+h.clock.now());
      const email = `${publicId.toLowerCase()}@example.test`;
      const password = randomToken(24);
      await db.db.insert(users).values({
        publicId, role: "admin", status: "active", emailVerifiedAt: h.clock.now(),
        emailEnc: h.deps.crypto.encrypt(email, `users.email:${publicId}`),
        emailIndex: h.deps.crypto.blindIndex(email, "users.email"),
        nameEnc: h.deps.crypto.encrypt("Hera Stone", `users.name:${publicId}`),
      });
      const [row] = await db.db.select().from(users).where(eq(users.publicId, publicId)).limit(1);
      await h.services.identity.setPassword(row!.id, password, { mustChange: false });
      const b = browser();
      await b.api(null).identity.signIn({ email, password });
      const setup = await (await b.now()).assurance.beginTotpEnrollment();
      const code = () => totp(setup.secret).generate({ timestamp: +h.clock.now() });
      const batch = await (await b.now()).assurance.confirmTotpEnrollment({ code: code() });
      await (await b.now()).assurance.acknowledgeRecoveryCodes({ recoverySetId: batch.recoverySetId! });
      h.clock.advance(30_000);
      await (await b.now()).assurance.stepUp({ password, factor: { method: "totp", code: code() } });
      const principal = (await b.resolve())!;
      expect(principal.state).toBe("full");
      return { ...b, principal, userId: row!.id };
    }
    /** Signs a customer in and records a first-choice pending value on that session. */
    async function choosing(method: "authenticator" | "email" = "email") {
      const c = await customer();
      const b = browser();
      await b.api(null).identity.signIn({ email: c.email, password: c.password });
      await (await b.now()).assurance.chooseMfaMethod({ method });
      return { ...c, b };
    }
    const cooling = async (id: number) => (await userRow(id)).mfaChangeCoolingUntil;
    return { h, mail, notify, codes, ordersList, browser, customer, admin, choosing, cooling, userRow, sessionRows };
  }

  it("asks a new customer to choose only when two methods are possible; existing accounts are untouched", async () => {
    const t = harness();
    const c = await t.customer();
    expect((await t.userRow(c.userId)).mfaChoicePendingSince).not.toBeNull();
    const b = t.browser();
    await expect(b.api(null).identity.signIn({ email: c.email, password: c.password })).resolves.toEqual({ nextStep: "choose_mfa_method" });
    expect((await b.resolve())?.pendingSteps).toEqual(["choose_mfa_method"]);

    // Unverified address: e-mail cannot be offered, so the step is skipped and the app is enrolled as today.
    const unverified = await t.customer({ verified: false });
    const u = t.browser();
    const first = await u.api(null).identity.signIn({ email: unverified.email, password: unverified.password });
    expect(first.nextStep).not.toBe("choose_mfa_method");
    expect((await u.resolve())?.pendingSteps).not.toContain("choose_mfa_method");

    // S2 = authenticator only: no step either (CHOICE_SINGLE_METHOD).
    const single = harness({ methods: ["authenticator"] });
    const s = await single.customer();
    const sb = single.browser();
    await expect(sb.api(null).identity.signIn({ email: s.email, password: s.password })).resolves.toEqual({ nextStep: "enroll_mfa" });
  });

  it("LA4: a session at choose_mfa_method cannot reach a real customer data procedure", async () => {
    const t = harness();
    const c = await t.customer();
    const b = t.browser();
    await b.api(null).identity.signIn({ email: c.email, password: c.password });
    await expect((await b.now()).orders.list({})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect((await b.now()).assurance.listPasskeys()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(t.ordersList).not.toHaveBeenCalled();
  });

  it("choose authenticator → TOTP confirm records the choice once (audit, in-app, mail, last change)", async () => {
    const t = harness();
    const c = await t.customer();
    const b = t.browser();
    await b.api(null).identity.signIn({ email: c.email, password: c.password });
    await expect((await b.now()).assurance.chooseMfaMethod({ method: "authenticator" })).resolves.toEqual({ ok: true });
    expect((await b.resolve())?.pendingSteps[0]).toBe("enroll_mfa");
    expect((await (await b.now()).assurance.getState()).pending).toEqual({ kind: "first_choice", method: "authenticator" });
    const setup = await (await b.now()).assurance.beginTotpEnrollment();
    t.h.clock.advance(30_000);
    await (await b.now()).assurance.confirmTotpEnrollment({ code: totp(setup.secret).generate({ timestamp: +t.h.clock.now() }) });
    const row = await t.userRow(c.userId);
    expect(row.mfaChoicePendingSince).toBeNull();
    expect(row.mfaMethod).toBe("authenticator");
    expect((await t.sessionRows(c.userId)).every((s) => s.mfaPendingKind === null && s.mfaPendingMethod === null)).toBe(true);
    expect(t.h.audit.named("auth.mfa_method.chosen")).toHaveLength(1);
    expect(t.h.audit.named("auth.mfa_method.chosen")[0]).toMatchObject({ attributes: { method: "authenticator", source: "first_sign_in" } });
    expect(t.h.mailer.sent.filter((m) => m.template === "auth.mfa_method_chosen")).toHaveLength(1);
    expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "security.mfa_method_chosen" }), expect.anything());
    const last = await db.db.transaction((tx) => lastMethodChangeInTx(tx as Tx, c.userId));
    expect(last?.source).toBe("first_sign_in");
    // A second choice is refused: the account has its method.
    await expect((await b.now()).assurance.chooseMfaMethod({ method: "email" })).rejects.toBeDefined();
  });

  it("choose e-mail → e-mail challenge records email + marker, queues the mandatory mail", async () => {
    const t = harness();
    const c = await t.customer();
    const b = t.browser();
    await b.api(null).identity.signIn({ email: c.email, password: c.password });
    await (await b.now()).assurance.chooseMfaMethod({ method: "email" });
    expect((await b.resolve())?.pendingSteps[0]).toBe("mfa_challenge");
    await (await b.now()).assurance.sendEmailCode({ purpose: "challenge" });
    const code = t.codes.at(-1)!.code;
    await expect((await b.now()).assurance.challenge({ method: "email_code", code })).resolves.toEqual({ ok: true });
    const row = await t.userRow(c.userId);
    expect(row.mfaMethod).toBe("email");
    expect(row.mfaEmailCapableSince).not.toBeNull();
    expect(row.mfaChoicePendingSince).toBeNull();
    const mail = t.h.mailer.sent.filter((m) => m.template === "auth.mfa_method_chosen");
    expect(mail).toHaveLength(1);
    expect(JSON.stringify(mail[0]!.vars)).not.toContain(code);
    expect(JSON.stringify(mail[0]!.vars)).not.toContain(c.email);
  });

  it("L3/L6: a choice refused at commit (S2 changed) rolls back the proof, clears pending and audits choice_denied", async () => {
    const t = harness();
    const c = await t.customer();
    const b = t.browser();
    await b.api(null).identity.signIn({ email: c.email, password: c.password });
    await (await b.now()).assurance.chooseMfaMethod({ method: "email" });
    await (await b.now()).assurance.sendEmailCode({ purpose: "challenge" });
    const code = t.codes.at(-1)!.code;
    await t.h.settings.set("identity.mfa.customer_methods", ["authenticator"]);
    const before = b.token();
    await expect((await b.now()).assurance.challenge({ method: "email_code", code })).rejects.toBeDefined();
    expect(b.token()).toBe(before);
    const principal = await b.resolve();
    expect(principal?.state).toBe("remediation");
    expect(principal?.mfaVerifiedAt ?? null).toBeNull();
    const row = await t.userRow(c.userId);
    expect(row.mfaMethod).toBe("authenticator");
    expect(row.mfaChoicePendingSince).not.toBeNull();
    expect((await t.sessionRows(c.userId)).every((s) => s.mfaPendingKind === null)).toBe(true);
    expect(t.h.audit.named("auth.mfa_method.choice_denied")).toHaveLength(1);
    expect(t.h.audit.named("auth.mfa_method.chosen")).toHaveLength(0);
    // The code was retired with the refusal; it cannot be redeemed later.
    await t.h.settings.set("identity.mfa.customer_methods", ["authenticator", "email"]);
    await (await b.now()).assurance.chooseMfaMethod({ method: "email" });
    await expect((await b.now()).assurance.challenge({ method: "email_code", code })).rejects.toBeDefined();
  });

  it("resetMfaChoice goes back to the choice and retires this session's setup", async () => {
    const t = harness();
    const c = await t.customer();
    const b = t.browser();
    await b.api(null).identity.signIn({ email: c.email, password: c.password });
    await (await b.now()).assurance.chooseMfaMethod({ method: "authenticator" });
    await (await b.now()).assurance.beginTotpEnrollment();
    await expect((await b.now()).assurance.resetMfaChoice()).resolves.toEqual({ ok: true });
    expect((await b.resolve())?.pendingSteps[0]).toBe("choose_mfa_method");
    const [account] = await db.db.select().from(assuranceSchema.assuranceAccounts).where(eq(assuranceSchema.assuranceAccounts.userId, c.userId));
    expect(account?.pendingTotpSecretEnc ?? null).toBeNull();
    expect(t.h.audit.named("auth.mfa_method.choice_reset")).toHaveLength(1);
    await expect((await b.now()).assurance.resetMfaChoice()).rejects.toBeDefined();
  });

  it("N2: sign-in answers do not reveal a pending choice (wrong password and unknown address look identical)", async () => {
    const t = harness();
    const c = await t.customer();
    const b = t.browser();
    const wrong = await b.api(null).identity.signIn({ email: c.email, password: randomToken(24) }).catch((e: unknown) => e);
    const unknown = await b.api(null).identity.signIn({ email: `nobody.${Date.now()}@example.test`, password: randomToken(24) }).catch((e: unknown) => e);
    const shape = (e: unknown) => { const x = e as { code?: string; message?: string; cause?: { reasonCode?: string } }; return { code: x.code, message: x.message, reason: x.cause?.reasonCode }; };
    expect(shape(wrong)).toEqual(shape(unknown));
  });

  it("cooling (LA1): stamped by reset, change and replacing set-password; not by insertUser or the first password", async () => {
    const t = harness();
    const c = await t.customer();
    expect((await t.userRow(c.userId)).mfaChangeCoolingUntil).toBeNull();
    // Replacing an existing password (admin temporary password path) stamps.
    await t.h.services.identity.setPassword(c.userId, randomToken(24), { mustChange: false });
    expect(+(await t.userRow(c.userId)).mfaChangeCoolingUntil!).toBe(+t.h.clock.now() + DAY);
    // The exported port stamps now + 24 h and is idempotent in shape.
    t.h.clock.advance(60_000);
    const until = await db.db.transaction((tx) => t.h.services.identity.mfa.stampChangeCoolingInTx(tx as Tx, c.userId));
    expect(+until).toBe(+t.h.clock.now() + DAY);
    expect(+(await t.userRow(c.userId)).mfaChangeCoolingUntil!).toBe(+until);
  });

  it("cooling (LA1): forgotten-password reset, admin set-password link and changePassword stamp; activation does not", async () => {
    const t = harness();
    const a = await t.admin();
    // Forgotten-password link.
    const c = await t.customer();
    await t.h.services.identity.auth.requestPasswordReset({ email: c.email });
    await t.h.jobs.runAll(PASSWORD_RESET_JOB);
    const resetLink = new URL(String(t.h.mailer.last("auth.password_reset")?.vars.link), "https://portal.example.test");
    await t.h.services.identity.auth.resetPassword({ token: resetLink.searchParams.get("token")!, password: randomToken(24) });
    expect(+(await t.cooling(c.userId))!).toBe(+t.h.clock.now() + DAY);
    // Administrator set-password link (the other token kind).
    const d = await t.customer();
    await (await a.now()).assurance.admin.setCredential({ customerId: d.publicId, mode: "email_link" });
    const adminLink = new URL(String(t.h.mailer.last("auth.admin_set_password")?.vars.link), "https://portal.example.test");
    expect(await t.cooling(d.userId)).toBeNull();
    await t.h.services.identity.auth.resetPassword({ token: adminLink.searchParams.get("token")!, password: randomToken(24) });
    expect(await t.cooling(d.userId)).not.toBeNull();
    // changePassword from a full session.
    const e = await t.customer();
    await t.h.services.identity.setPassword(e.userId, e.password, { mustChange: false });
    await db.db.update(users).set({ mfaChangeCoolingUntil: null, mfaChoicePendingSince: null, mfaMethod: "email" }).where(eq(users.id, e.userId));
    t.h.clock.advance(60_000);
    const signed = await t.h.services.identity.auth.signIn({ email: e.email, password: e.password }, { userAgent: "vitest" });
    const issued = await t.h.services.identity.sessions.markMfaVerified(signed.sessionId, { proof: "email" });
    const principal = (await t.h.services.identity.sessionResolver.resolve({ token: issued.token, transport: "cookie" }))!;
    expect(principal.state).toBe("full");
    await t.h.services.identity.auth.changePassword(principal, { currentPassword: e.password, newPassword: randomToken(24) });
    expect(+(await t.cooling(e.userId))!).toBe(+t.h.clock.now() + DAY);
    // Invitation → activation sets the FIRST password: no cooling.
    const created = await t.h.services.identity.admin.createCustomer(a.principal, { email: `inv.${Date.now()}@example.test`, nameParts: deriveNameParts("Iris Vale") });
    const invite = new URL(String(t.h.mailer.last("auth.invitation")?.vars.link), "https://portal.example.test");
    await t.h.services.identity.auth.activateAccount({ token: invite.searchParams.get("token")!, password: randomToken(24) });
    const [activated] = await db.db.select().from(users).where(eq(users.publicId, created.customerId)).limit(1);
    expect(activated!.mfaChangeCoolingUntil).toBeNull();
  });

  it("admin Reset MFA stamps cooling and ends every session's pending value", async () => {
    const t = harness();
    const a = await t.admin();
    const c = await t.choosing("email");
    expect((await t.sessionRows(c.userId)).some((s) => s.mfaPendingKind === "first_choice")).toBe(true);
    await (await a.now()).assurance.admin.resetMfa({ customerId: c.publicId });
    expect((await t.sessionRows(c.userId)).every((s) => s.mfaPendingKind === null && s.mfaPendingMethod === null)).toBe(true);
    expect(+(await t.cooling(c.userId))!).toBe(+t.h.clock.now() + DAY);
  });

  it("N3: role change away from customer, Entra linking and host recovery clear the choice and pending values", async () => {
    const t = harness();
    const a = await t.admin();
    const c = await t.choosing("email");
    const before = await t.userRow(c.userId);
    await t.h.services.identity.admin.changeRole(a.principal, c.publicId, "staff", before.version);
    const after = await t.userRow(c.userId);
    expect(after.mfaChoicePendingSince).toBeNull();
    expect((await t.sessionRows(c.userId)).every((s) => s.mfaPendingKind === null)).toBe(true);
    // Entra linking and host recovery both go through forceAuthenticatorInTx (or clearChoiceInTx when already authenticator).
    for (const via of ["force", "clear"] as const) {
      const d = await t.choosing("email");
      const service = createMfaMethodService(t.h.deps, { revokeAllForUserLockedInTx: async () => 0 } as never);
      await db.db.transaction(async (tx) => {
        const [row] = await tx.select().from(users).where(eq(users.id, d.userId)).limit(1).for("update");
        if (via === "force") await service.forceAuthenticatorInTx(tx as Tx, row!, { reason: "host_recovery", revokeSessions: false });
        else await service.clearChoiceInTx(tx as Tx, d.userId);
      });
      expect((await t.userRow(d.userId)).mfaChoicePendingSince).toBeNull();
      expect((await t.sessionRows(d.userId)).every((s) => s.mfaPendingKind === null)).toBe(true);
    }
  });

  it("LA2/LA3: settings view (notices, waiting count, authenticator always allowed) and admin Credentials data", async () => {
    const t = harness({ mailReady: false });
    const a = await t.admin();
    const waiting = await t.customer();
    const view = await t.h.services.identity.mfa.getDefault(a.principal);
    expect(view).toMatchObject({ method: "authenticator", defaultMethod: "choose", customerMethods: ["authenticator", "email"], customerSelfChange: false });
    expect(view.customersWaitingToChoose).toBeGreaterThanOrEqual(1);
    expect(view.notices.map((n) => n.code)).toEqual(["EMAIL_MAIL_NOT_READY"]);
    await expect(t.h.services.identity.mfa.setDefault(a.principal, { customerMethods: ["email"] } as never)).rejects.toMatchObject({ reasonCode: "AUTHENTICATOR_ALWAYS_ALLOWED" });
    const set = await t.h.services.identity.mfa.setDefault(a.principal, { customerMethods: ["authenticator"], customerSelfChange: true });
    expect(set.changed).toBe(true);
    expect(set.notices.map((n) => n.code)).toEqual(["CHOICE_SINGLE_METHOD", "SELF_CHANGE_NOTHING_TO_SWITCH"]);
    expect(t.h.audit.named("admin.settings.mfa_customer_methods_changed")).toHaveLength(1);
    expect(t.h.audit.named("admin.settings.mfa_self_change_changed")).toHaveLength(1);

    const read = await (await a.now()).assurance.admin.getMfaMethod({ customerId: waiting.publicId });
    expect(read).toMatchObject({ method: "authenticator", choicePending: true, lastChange: null });
    await t.h.settings.set("identity.mfa.customer_methods", ["authenticator", "email"]);
    t.mail.ready = true;
    await (await a.now()).assurance.admin.setMfaMethod({ customerId: waiting.publicId, method: "both" });
    const changed = await (await a.now()).assurance.admin.getMfaMethod({ customerId: waiting.publicId });
    expect(changed).toMatchObject({ method: "both", choicePending: false, lastChange: { source: "administrator" } });
  });
});
