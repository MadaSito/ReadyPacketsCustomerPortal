/**
 * Increment 23 (D9): first-sign-in method choice, self-service change, cooling stamps and the settings view, against the real identity
 * and assurance modules (real sessions, transitions and tRPC middleware). Synthetic data only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Services } from "../../container.js";
import { randomToken, ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal, SessionTransport, Tx } from "../../core/types.js";
import { appRouter } from "../../trpc/root.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createTestDeps, type FakeAudit } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { PASSWORD_RESET_JOB } from "../identity/auth.js";
import { deriveNameParts } from "../identity/normalize.js";
import { createIdentityModule } from "../identity/index.js";
import { createMfaMethodService } from "../identity/mfaMethod.js";
import { acceptedStepUpFactor } from "../identity/sessions.js";
import { customerRefHistory, customerRefReservations, identityTokens, sessionRestrictions, signInEvents, ssoIdentities, userSessions, users } from "../identity/schema.js";
import { findSiemCatalogueEntry, SIEM_EVENT_CATALOGUE } from "../siem/catalogue.js";
import { EXTERNAL_BOOLEAN_ATTRIBUTE_KEYS, EXTERNAL_NUMERIC_ATTRIBUTE_KEYS, EXTERNAL_SAFE_COUNT_KEYS, EXTERNAL_STRING_ATTRIBUTE_KEYS } from "../siem/projection.js";
import { createAssuranceModule } from "./index.js";
import { lastMethodChangeInTx } from "./methodChange.js";
import * as assuranceSchema from "./schema.js";
import { totp } from "./store.js";
import { factoryResetRuns } from "../factoryReset/schema.js";

const caller = createCallerFactory(appRouter);
const DAY = 24 * 3_600_000;

describe("increment 23: first-sign-in method choice (real identity + assurance)", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb({ schema: { factoryResetRuns, users, userSessions, identityTokens, sessionRestrictions, signInEvents, ssoIdentities, customerRefReservations, customerRefHistory, ...assuranceSchema } });
  });
  afterAll(() => db?.cleanup());

  /**
   * Lead T2 (runtime half): every audit event these tests make whose catalogue entry is increment 23 (plus the
   * older event that gained an increment 23 attribute) carries only keys its SIEM catalogue entry names, either
   * forwarded or explicitly withheld. Scoped to this file's harnesses only.
   */
  const audits: FakeAudit[] = [];
  // auth.email_code.* is left out for now: since Increment 17 those events carry `factor`, which their catalogue
  // entries do not list (dropped on export, so nothing leaks). Open note L-S2 (catalogue owner, later increment); add them back then.
  const INC23_TOUCHED = (name: string) => name === "admin.user.mfa_method_changed";
  // Not vacuous (lead review note 1): every checked event is counted, and afterAll requires each increment 23 event
  // and admin.user.mfa_method_changed to have been checked at least once across this file.
  const checked = new Map<string, number>();
  afterEach(() => {
    for (const audit of audits.splice(0)) {
      for (const event of [...audit.events, ...audit.notes]) {
        const entry = findSiemCatalogueEntry(event.eventName);
        if (event.eventName.startsWith("auth.mfa_method.") || event.eventName.startsWith("admin.settings.mfa_")) expect(entry?.eventName, event.eventName).toBe(event.eventName);
        if (!entry || !(entry.increment === "23" || INC23_TOUCHED(event.eventName))) continue;
        checked.set(event.eventName, (checked.get(event.eventName) ?? 0) + 1);
        const known = new Set([...entry.forwardedAttributes, ...entry.withheldLocalKeys]);
        for (const key of Object.keys(event.attributes ?? {})) expect(known.has(key), `${event.eventName} attribute ${key}`).toBe(true);
        for (const key of Object.keys(event.safeCounts ?? {})) expect(entry.forwardedSafeCounts.includes(key) || entry.withheldLocalKeys.includes(key), `${event.eventName} safeCount ${key}`).toBe(true);
      }
    }
  });

  afterAll(() => {
    const required = [...SIEM_EVENT_CATALOGUE.filter((e) => e.increment === "23").map((e) => e.eventName), "admin.user.mfa_method_changed"];
    expect(required.length).toBe(11);
    expect(required.filter((name) => !checked.has(name)), "increment 23 events never emitted by this file").toEqual([]);
  });

  it("T2 (static): increment 23 catalogue keys are all in the external allowlists", () => {
    const entries = SIEM_EVENT_CATALOGUE.filter((e) => e.increment === "23" || e.eventName === "admin.user.mfa_method_changed");
    expect(entries.length).toBeGreaterThanOrEqual(11);
    for (const entry of entries) {
      for (const key of entry.forwardedAttributes) {
        expect(EXTERNAL_STRING_ATTRIBUTE_KEYS.has(key) || EXTERNAL_BOOLEAN_ATTRIBUTE_KEYS.has(key) || EXTERNAL_NUMERIC_ATTRIBUTE_KEYS.has(key), `${entry.eventName} ${key}`).toBe(true);
      }
      for (const key of entry.forwardedSafeCounts) expect(EXTERNAL_SAFE_COUNT_KEYS.has(key), `${entry.eventName} ${key}`).toBe(true);
    }
  });

  function harness(opts: { mailReady?: boolean; methods?: ("authenticator" | "email" | "both")[] } = {}) {
    const h = createTestDeps({ db: db.db });
    audits.push(h.audit);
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

  it("review F5: cooling is decided on an existing hash, so a legacy row (hash, NULL password_changed_at) is stamped", async () => {
    const t = harness();
    const c = await t.customer();
    await db.db.update(users).set({ passwordChangedAt: null, mfaChangeCoolingUntil: null }).where(eq(users.id, c.userId));
    expect((await t.userRow(c.userId)).passwordHash).not.toBeNull();
    await t.h.services.identity.setPassword(c.userId, randomToken(24), { mustChange: true });
    expect(+(await t.userRow(c.userId)).mfaChangeCoolingUntil!).toBe(+t.h.clock.now() + DAY);
    // A first password (no hash yet, even with a stray timestamp) is not a replacement.
    const created = await db.db.transaction((tx) => t.h.services.identity.auth.insertUser(tx as Tx, {
      email: `${ulid(+t.h.clock.now() + 1).toLowerCase()}@example.test`, name: "Zeus Greene", role: "customer", status: "active", origin: "admin",
      emailVerifiedAt: t.h.clock.now(),
    }));
    await db.db.update(users).set({ passwordChangedAt: t.h.clock.now() }).where(eq(users.id, created.id));
    expect((await t.userRow(created.id)).passwordHash).toBeNull();
    await t.h.services.identity.setPassword(created.id, randomToken(24), { mustChange: false });
    expect((await t.userRow(created.id)).mfaChangeCoolingUntil).toBeNull();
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

  // ───────────────────────── Phase 2: self-service change (D5, D9 #6–#8) ─────────────────────────

  /** S3 on, S2 = all three; a full customer session on `method` with a fresh step-up of `stepUp`. */
  async function selfHarness(opts: { methods?: ("authenticator" | "email" | "both")[] } = {}) {
    const t = harness({ methods: opts.methods ?? ["authenticator", "email", "both"] });
    await t.h.settings.set("identity.mfa.customer_self_change", true);
    async function account(method: "authenticator" | "email" | "both", stepUp: "totp" | "recovery_code" | "email_code" | null = method === "email" ? "email_code" : "totp") {
      const c = await t.customer();
      await db.db.update(users).set({ mfaChoicePendingSince: null, mfaMethod: method === "email" ? "email" : "authenticator", mfaChangeCoolingUntil: null })
        .where(eq(users.id, c.userId));
      const b = t.browser();
      await b.api(null).identity.signIn({ email: c.email, password: c.password });
      let secret: string | null = null;
      let recovery: string[] = [];
      if (method === "email") {
        await (await b.now()).assurance.sendEmailCode({ purpose: "challenge" });
        await (await b.now()).assurance.challenge({ method: "email_code", code: t.codes.at(-1)!.code });
      } else {
        const setup = await (await b.now()).assurance.beginTotpEnrollment();
        secret = setup.secret;
        const batch = await (await b.now()).assurance.confirmTotpEnrollment({ code: totp(secret).generate({ timestamp: +t.h.clock.now() }) });
        recovery = batch.recoveryCodes ?? [];
        await (await b.now()).assurance.acknowledgeRecoveryCodes({ recoverySetId: batch.recoverySetId! });
        if (method === "both") await db.db.update(users).set({ mfaMethod: "both", mfaEmailCapableSince: t.h.clock.now() }).where(eq(users.id, c.userId));
      }
      const code = () => totp(secret!).generate({ timestamp: +t.h.clock.now() });
      async function doStepUp(kind: "totp" | "recovery_code" | "email_code") {
        t.h.clock.advance(30_000);
        if (kind === "totp") await (await b.now()).assurance.stepUp({ password: c.password, factor: { method: "totp", code: code() } });
        else if (kind === "recovery_code") await (await b.now()).assurance.stepUp({ password: c.password, factor: { method: "recovery_code", code: recovery.pop()! } });
        else {
          t.h.clock.advance(61_000); // the per-session resend delay after the sign-in code
          await (await b.now()).assurance.sendEmailCode({ purpose: "step_up", password: c.password });
          await (await b.now()).assurance.stepUp({ password: c.password, factor: { method: "email_code", code: t.codes.at(-1)!.code } });
        }
      }
      if (stepUp) await doStepUp(stepUp);
      const principal = (await b.resolve())!;
      expect(principal.state).toBe("full");
      return { ...c, b, code, secret, doStepUp };
    }
    const assurance = async (userId: number) =>
      (await db.db.select().from(assuranceSchema.assuranceAccounts).where(eq(assuranceSchema.assuranceAccounts.userId, userId)).limit(1))[0];
    const recoveryLeft = async (userId: number) =>
      (await db.db.select().from(assuranceSchema.assuranceRecoveryCodes).where(eq(assuranceSchema.assuranceRecoveryCodes.userId, userId))).length;
    return { ...t, account, assurance, recoveryLeft };
  }

  it("D5.3 authenticator → email: method_change code, factors removed, other sessions end, this one kept (L4, M2, M3)", async () => {
    const t = await selfHarness();
    const c = await t.account("authenticator");
    // A second session of the same account (ends at commit).
    const other = t.browser();
    await other.api(null).identity.signIn({ email: c.email, password: c.password });
    const currentId = (await c.b.resolve())!.sessionId;
    const before = (await t.sessionRows(c.userId)).find((s) => s.publicId === currentId);
    const view = await (await c.b.now()).assurance.getState();
    expect(view.selfChange).toMatchObject({ allowed: true, reason: null });
    expect(view.selfChange.maskedEmail).toMatch(/^.•+@example\.test$/);
    expect(view.selfChange.options).toEqual([
      { method: "authenticator", current: true, available: false, unavailableReason: null, availableAt: null, removesFactors: false, needsProof: null, stepUp: "any" },
      { method: "email", current: false, available: true, unavailableReason: null, availableAt: null, removesFactors: true, needsProof: "email", stepUp: "strong" },
      { method: "both", current: false, available: true, unavailableReason: null, availableAt: null, removesFactors: false, needsProof: "email", stepUp: "strong" },
    ]);
    expect((await (await c.b.now()).identity.me()).mfa.selfChange).toEqual(view.selfChange);

    // M3: no method_change code without a live self_change target.
    await expect((await c.b.now()).assurance.sendEmailCode({ purpose: "method_change" })).rejects.toMatchObject({ cause: { reasonCode: "EMAIL_CODE_NOT_ALLOWED" } });
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "email" })).resolves.toEqual({ ok: true, method: "email", committed: false, needsProof: "email", sessionsRevoked: 0 });
    expect((await (await c.b.now()).assurance.getState()).pending).toEqual({ kind: "self_change", method: "email" });
    await (await c.b.now()).assurance.sendEmailCode({ purpose: "method_change" });
    const code = t.codes.at(-1)!.code;
    const [issue] = await db.db.select().from(assuranceSchema.assuranceEmailCodes).where(eq(assuranceSchema.assuranceEmailCodes.userId, c.userId));
    expect(issue!.purpose).toBe("method_change");
    expect(await t.h.services.assurance.canDeliverEmailCode({ issueId: issue!.publicId, userId: c.userId, recipientAddress: c.email })).toBe(true);
    // M3: the code is accepted by nothing but the commit.
    await expect((await c.b.now()).assurance.stepUp({ password: c.password, factor: { method: "email_code", code } })).rejects.toBeDefined();
    expect(await t.h.services.assurance.verifySecondFactor(c.userId, { method: "email_code", code }, { sessionId: (await c.b.resolve())!.sessionId, purpose: "step_up" })).toBe(false);
    // A wrong code is refused (and counted); the right one commits.
    await expect((await c.b.now()).assurance.commitMfaMethodChange({ code: code === "000000" ? "111111" : "000000" })).rejects.toMatchObject({ cause: { reasonCode: "AUTHENTICATION_PROOF_INVALID" } });
    const tokenBefore = c.b.token();
    await expect((await c.b.now()).assurance.commitMfaMethodChange({ code })).resolves.toEqual({ ok: true, method: "email", sessionsRevoked: 1 });
    expect(c.b.token()).not.toBe(tokenBefore);

    const row = await t.userRow(c.userId);
    expect(row.mfaMethod).toBe("email");
    expect(row.mfaEmailCapableSince).not.toBeNull();
    // Same assertions as the administrator downgrade: app, passkeys and recovery codes are gone.
    const account = await t.assurance(c.userId);
    expect(account?.totpSecretEnc ?? null).toBeNull();
    expect(account?.recoverySetId ?? null).toBeNull();
    expect(await t.recoveryLeft(c.userId)).toBe(0);
    expect(account?.mfaSelfChangeTimes).toEqual([+t.h.clock.now()]);
    expect(account?.mfaMethodChangeSource).toBe("self_service");
    // L4: the kept session — same id, sign-in time and absolute expiry; e-mail proof; step-up and pending cleared.
    const kept = await c.b.resolve();
    expect(kept?.sessionId).toBe(before!.publicId);
    expect(kept?.state).toBe("full");
    const after = (await t.sessionRows(c.userId)).find((s) => s.publicId === before!.publicId)!;
    expect(+after.authenticatedAt).toBe(+before!.authenticatedAt);
    expect(+after.absoluteExpiresAt).toBe(+before!.absoluteExpiresAt);
    expect(after).toMatchObject({ mfaProof: "email", stepUpAt: null, stepUpProof: null, stepUpFactor: null, mfaPendingKind: null, mfaPendingMethod: null, revokedAt: null });
    expect(await other.resolve()).toBeNull();
    // M2: mandatory mail (no address or code in it) and the in-app item; D5.5 audit events.
    const mail = t.h.mailer.sent.filter((m) => m.template === "auth.mfa_method_changed");
    expect(mail).toHaveLength(1);
    expect(JSON.stringify(mail[0]!.vars)).not.toContain(c.email);
    expect(JSON.stringify(mail[0]!.vars)).not.toContain(code);
    expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "security.mfa_method_changed" }), expect.anything());
    expect(t.h.audit.named("auth.mfa_method.self_change_started")[0]).toMatchObject({ attributes: { previous_method: "authenticator", method: "email" } });
    expect(t.h.audit.named("auth.mfa_method.self_changed")[0]).toMatchObject({
      attributes: { previous_method: "authenticator", method: "email", factors_removed: true, source: "self_service" }, safeCounts: { revoked_count: 1 },
    });
    // The code is spent; no delivery for a session without a target.
    expect(await t.h.services.assurance.canDeliverEmailCode({ issueId: issue!.publicId, userId: c.userId, recipientAddress: c.email })).toBe(false);
  });

  it("D5.2 step-up families: recovery code refused for → email, accepted for → authenticator; e-mail step-up refused when strong exists", async () => {
    const t = await selfHarness();
    const r = await t.account("authenticator", "recovery_code");
    await expect((await r.b.now()).assurance.beginMfaMethodChange({ method: "email" })).rejects.toMatchObject({ cause: { reasonCode: "STRONG_VERIFICATION_REQUIRED" } });
    expect(t.h.audit.named("auth.mfa_method.self_change_denied").at(-1)).toMatchObject({ reasonCode: "STRONG_VERIFICATION_REQUIRED" });
    await expect((await r.b.now()).assurance.beginMfaMethodChange({ method: "both" })).rejects.toMatchObject({ cause: { reasonCode: "STRONG_VERIFICATION_REQUIRED" } });

    // both (with app) → authenticator: a recovery-code step-up is enough and the change commits at begin.
    const b = await t.account("both", "recovery_code");
    const other = t.browser();
    await other.api(null).identity.signIn({ email: b.email, password: b.password });
    await expect((await b.b.now()).assurance.beginMfaMethodChange({ method: "authenticator" })).resolves.toEqual({ ok: true, method: "authenticator", committed: true, needsProof: null, sessionsRevoked: 1 });
    expect((await t.userRow(b.userId)).mfaMethod).toBe("authenticator");
    expect((await b.b.resolve())?.state).toBe("full");
    expect(await other.resolve()).toBeNull();

    // both (with app), e-mail step-up → authenticator: refused (a strong factor exists).
    const e = await t.account("both", null);
    await e.doStepUp("email_code");
    await expect((await e.b.now()).assurance.beginMfaMethodChange({ method: "authenticator" })).rejects.toMatchObject({ cause: { reasonCode: "STRONG_VERIFICATION_REQUIRED" } });
    // No step-up at all.
    const n = await t.account("authenticator", null);
    await expect((await n.b.now()).assurance.beginMfaMethodChange({ method: "email" })).rejects.toMatchObject({ cause: { reasonCode: "STEP_UP_REQUIRED" } });
  });

  it("D5.3 email → authenticator: TOTP enrolment allowed only with the target; the confirm commits (strong, session kept)", async () => {
    const t = await selfHarness();
    const c = await t.account("email");
    await expect((await c.b.now()).assurance.beginTotpEnrollment()).rejects.toMatchObject({ cause: { reasonCode: "AUTHENTICATOR_NOT_ALLOWED" } });
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "authenticator" })).resolves.toMatchObject({ committed: false, needsProof: "totp" });
    // Commit without the enrolment is refused; passkeys stay refused until the commit.
    await expect((await c.b.now()).assurance.commitMfaMethodChange({})).rejects.toMatchObject({ cause: { reasonCode: "TOTP_ENROLLMENT_REQUIRED" } });
    await expect((await c.b.now()).assurance.beginPasskeyRegistration()).rejects.toBeDefined();
    const sessionId = (await c.b.resolve())!.sessionId;
    const setup = await (await c.b.now()).assurance.beginTotpEnrollment();
    t.h.clock.advance(30_000);
    const batch = await (await c.b.now()).assurance.confirmTotpEnrollment({ code: totp(setup.secret).generate({ timestamp: +t.h.clock.now() }) });
    expect(batch.recoveryCodes?.length).toBeGreaterThan(0);
    expect((await t.userRow(c.userId)).mfaMethod).toBe("authenticator");
    const kept = (await t.sessionRows(c.userId)).find((s) => s.publicId === sessionId)!;
    expect(kept).toMatchObject({ mfaProof: "strong", stepUpAt: null, mfaPendingKind: null, revokedAt: null });
    expect(t.h.audit.named("auth.mfa_method.self_changed")[0]).toMatchObject({ attributes: { previous_method: "email", method: "authenticator", factors_removed: false } });
  });

  it("L3/L6: a refusal under lock at commit (S3 turned off) rolls back the proof, clears the target, audits; the code is retired", async () => {
    const t = await selfHarness();
    const c = await t.account("authenticator");
    await (await c.b.now()).assurance.beginMfaMethodChange({ method: "email" });
    await (await c.b.now()).assurance.sendEmailCode({ purpose: "method_change" });
    const code = t.codes.at(-1)!.code;
    await t.h.settings.set("identity.mfa.customer_self_change", false);
    await expect((await c.b.now()).assurance.commitMfaMethodChange({ code })).rejects.toMatchObject({ cause: { reasonCode: "SELF_CHANGE_DISABLED" } });
    expect((await t.userRow(c.userId)).mfaMethod).toBe("authenticator");
    expect((await t.assurance(c.userId))?.totpSecretEnc).not.toBeNull();
    expect((await t.sessionRows(c.userId)).every((s) => s.mfaPendingKind === null)).toBe(true);
    expect(t.h.audit.named("auth.mfa_method.self_change_denied").at(-1)).toMatchObject({ reasonCode: "SELF_CHANGE_DISABLED", outcome: "denied" });
    expect(t.h.audit.named("auth.mfa_method.self_changed")).toHaveLength(0);
    // Re-enabled and restarted: the old code was retired with the refusal.
    await t.h.settings.set("identity.mfa.customer_self_change", true);
    await (await c.b.now()).assurance.beginMfaMethodChange({ method: "email" });
    await expect((await c.b.now()).assurance.commitMfaMethodChange({ code })).rejects.toMatchObject({ cause: { reasonCode: "AUTHENTICATION_PROOF_INVALID" } });
  });

  it("D5.7 cooling and the 3-per-24h limit: visible with server availableAt, enforced at begin, issuance and commit", async () => {
    const t = await selfHarness();
    const c = await t.account("authenticator");
    const until = await db.db.transaction((tx) => t.h.services.identity.mfa.stampChangeCoolingInTx(tx as Tx, c.userId));
    const options = (await (await c.b.now()).assurance.getState()).selfChange.options;
    expect(options.find((o) => o.method === "email")).toMatchObject({ available: false, unavailableReason: "COOLING", availableAt: until.toISOString(), removesFactors: true, needsProof: "email" });
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "both" })).rejects.toMatchObject({ cause: { reasonCode: "MFA_CHANGE_COOLING", details: { retryAfterSeconds: DAY / 1000 } } });

    // Cooling stamped after begin and issuance is re-checked under lock at commit.
    const d = await t.account("authenticator");
    await (await d.b.now()).assurance.beginMfaMethodChange({ method: "both" });
    await (await d.b.now()).assurance.sendEmailCode({ purpose: "method_change" });
    await db.db.transaction((tx) => t.h.services.identity.mfa.stampChangeCoolingInTx(tx as Tx, d.userId));
    await expect((await d.b.now()).assurance.commitMfaMethodChange({ code: t.codes.at(-1)!.code })).rejects.toMatchObject({ cause: { reasonCode: "MFA_CHANGE_COOLING" } });
    expect((await t.userRow(d.userId)).mfaMethod).toBe("authenticator");

    // Limit: three commits inside the window block a fourth, at issuance too.
    const e = await t.account("authenticator");
    const now = +t.h.clock.now();
    const times = [now - 3_600_000, now - 7_200_000, now - 60_000];
    await db.db.update(assuranceSchema.assuranceAccounts).set({ mfaSelfChangeTimes: times }).where(eq(assuranceSchema.assuranceAccounts.userId, e.userId));
    const limited = (await (await e.b.now()).assurance.getState()).selfChange.options.find((o) => o.method === "email");
    expect(limited).toMatchObject({ unavailableReason: "CHANGE_LIMIT", availableAt: new Date(now - 7_200_000 + DAY).toISOString() });
    await expect((await e.b.now()).assurance.beginMfaMethodChange({ method: "email" })).rejects.toMatchObject({ cause: { reasonCode: "SELF_CHANGE_LIMIT" } });
  });

  it("D6 refusals: S3 off, S2 excludes the target, forced input, administrators, not started, already set", async () => {
    const t = await selfHarness({ methods: ["authenticator", "email"] });
    const c = await t.account("authenticator");
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "both" })).rejects.toMatchObject({ cause: { reasonCode: "MFA_METHOD_NOT_OFFERED" } });
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "authenticator" })).rejects.toMatchObject({ cause: { reasonCode: "MFA_METHOD_ALREADY_SET" } });
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "sms" } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect((await c.b.now()).assurance.commitMfaMethodChange({})).rejects.toMatchObject({ cause: { reasonCode: "MFA_CHANGE_NOT_STARTED" } });
    await expect((await c.b.now()).assurance.cancelMfaMethodChange()).rejects.toMatchObject({ cause: { reasonCode: "MFA_CHANGE_NOT_STARTED" } });
    await (await c.b.now()).assurance.beginMfaMethodChange({ method: "email" });
    await expect((await c.b.now()).assurance.cancelMfaMethodChange()).resolves.toEqual({ ok: true });
    expect(t.h.audit.named("auth.mfa_method.self_change_cancelled")[0]).toMatchObject({ attributes: { method: "email" } });
    await t.h.settings.set("identity.mfa.customer_self_change", false);
    expect((await (await c.b.now()).assurance.getState()).selfChange).toEqual({ allowed: false, reason: "SETTING_OFF", maskedEmail: null, options: [] });
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "email" })).rejects.toMatchObject({ cause: { reasonCode: "SELF_CHANGE_DISABLED" } });
    await t.h.settings.set("identity.mfa.customer_self_change", true);
    const a = await t.admin();
    expect((await (await a.now()).assurance.getState()).selfChange).toMatchObject({ allowed: false, reason: "NOT_A_CUSTOMER", options: [] });
    await expect((await a.now()).assurance.beginMfaMethodChange({ method: "email" })).rejects.toMatchObject({ cause: { reasonCode: "NOT_A_CUSTOMER" } });
  });

  it("D9 #8: an administrator change while a self-change is pending wins; a choosing account set to authenticator ends the choice", async () => {
    const t = await selfHarness();
    const a = await t.admin();
    const c = await t.account("authenticator");
    await (await c.b.now()).assurance.beginMfaMethodChange({ method: "email" });
    await (await c.b.now()).assurance.sendEmailCode({ purpose: "method_change" });
    const code = t.codes.at(-1)!.code;
    await (await a.now()).assurance.admin.setMfaMethod({ customerId: c.publicId, method: "both" });
    expect(t.h.audit.named("admin.user.mfa_method_changed").at(-1)).toMatchObject({ attributes: { method: "both", source: "administrator" } });
    expect(await c.b.resolve()).toBeNull();
    expect((await t.userRow(c.userId)).mfaMethod).toBe("both");
    expect(code).toMatch(/^\d{6}$/);
    // Same stored method on a choosing account: the administrator's choice is recorded (no silent no-op).
    const w = await t.customer();
    expect((await t.userRow(w.userId)).mfaChoicePendingSince).not.toBeNull();
    await (await a.now()).assurance.admin.setMfaMethod({ customerId: w.publicId, method: "authenticator" });
    expect((await t.userRow(w.userId)).mfaChoicePendingSince).toBeNull();
    expect((await (await a.now()).assurance.admin.getMfaMethod({ customerId: w.publicId })).lastChange).toMatchObject({ source: "administrator" });
  });
  it("review F1: both → authenticator labels the kept session by the step-up factor (an e-mail sign-in stays fully signed in)", async () => {
    const t = await selfHarness();
    // A both customer whose session label is "email" (as after an e-mail-code sign-in) with a fresh strong step-up.
    const c = await t.account("both", "totp");
    const sessionId = (await c.b.resolve())!.sessionId;
    await db.db.update(userSessions).set({ mfaProof: "email" }).where(eq(userSessions.publicId, sessionId));
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "authenticator" })).resolves.toMatchObject({ committed: true, method: "authenticator" });
    expect((await t.sessionRows(c.userId)).find((s) => s.publicId === sessionId)).toMatchObject({ mfaProof: "strong", revokedAt: null });
    const kept = await c.b.resolve();
    expect(kept?.state).toBe("full");
    // A recovery-code step-up is labelled as a recovery-code sign-in is labelled ("strong"), never more.
    const r = await t.account("both", "recovery_code");
    await (await r.b.now()).assurance.beginMfaMethodChange({ method: "authenticator" });
    const rid = (await r.b.resolve())!.sessionId;
    expect((await t.sessionRows(r.userId)).find((s) => s.publicId === rid)).toMatchObject({ mfaProof: "strong" });
    // A commit proved by the e-mail code is labelled "email" even after a strong step-up (not stronger than the new proof).
    const e = await t.account("authenticator", "totp");
    await (await e.b.now()).assurance.beginMfaMethodChange({ method: "both" });
    await (await e.b.now()).assurance.sendEmailCode({ purpose: "method_change" });
    await (await e.b.now()).assurance.commitMfaMethodChange({ code: t.codes.at(-1)!.code });
    const eid = (await e.b.resolve())!.sessionId;
    expect((await t.sessionRows(e.userId)).find((s) => s.publicId === eid)).toMatchObject({ mfaProof: "email", revokedAt: null });
    expect((await e.b.resolve())?.state).toBe("full");
  });

  it("review F2: the step-up factor counts only when it agrees with the step-up proof (both directions fail closed)", async () => {
    expect(acceptedStepUpFactor("totp", "strong")).toBe("totp");
    expect(acceptedStepUpFactor("recovery_code", "strong")).toBe("recovery_code");
    expect(acceptedStepUpFactor("email_code", "email")).toBe("email_code");
    expect(acceptedStepUpFactor("email_code", "strong")).toBeNull();
    expect(acceptedStepUpFactor("totp", "email")).toBeNull();
    expect(acceptedStepUpFactor("passkey", null)).toBeNull();
    expect(acceptedStepUpFactor(null, "strong")).toBeNull();
    const t = await selfHarness();
    // Stale strong factor next to an e-mail step-up proof (older build): refused, nothing changes.
    const c = await t.account("both", "totp");
    const sid = (await c.b.resolve())!.sessionId;
    await db.db.update(userSessions).set({ stepUpProof: "email", stepUpFactor: "totp" }).where(eq(userSessions.publicId, sid));
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "authenticator" })).rejects.toMatchObject({ cause: { reasonCode: "STRONG_VERIFICATION_REQUIRED" } });
    expect((await t.userRow(c.userId)).mfaMethod).toBe("both");
    // Stale e-mail factor next to a strong proof: also NULL, so a recovery-accepting move is refused too.
    const d = await t.account("both", "totp");
    const did = (await d.b.resolve())!.sessionId;
    await db.db.update(userSessions).set({ stepUpProof: "strong", stepUpFactor: "email_code" }).where(eq(userSessions.publicId, did));
    await expect((await d.b.now()).assurance.beginMfaMethodChange({ method: "authenticator" })).rejects.toMatchObject({ cause: { reasonCode: "STRONG_VERIFICATION_REQUIRED" } });
    expect((await t.userRow(d.userId)).mfaMethod).toBe("both");
  });

  it("review F3: a recovery-code step-up is accepted only for a move to authenticator (email → both is refused)", async () => {
    const t = await selfHarness();
    // An e-mail account that still holds a strong factor (an app from before), stepped up with a recovery code.
    const c = await t.account("both", "recovery_code");
    await db.db.update(users).set({ mfaMethod: "email" }).where(eq(users.id, c.userId));
    const option = (await (await c.b.now()).assurance.getState()).selfChange.options.find((o) => o.method === "both");
    expect(option).toMatchObject({ stepUp: "strong" });
    await expect((await c.b.now()).assurance.beginMfaMethodChange({ method: "both" })).rejects.toMatchObject({ cause: { reasonCode: "STRONG_VERIFICATION_REQUIRED" } });
    expect((await t.userRow(c.userId)).mfaMethod).toBe("email");
  });

  it("D6: a local-password customer in an Entra session is refused (EXTERNAL_SESSION); staff are refused (NOT_A_CUSTOMER)", async () => {
    const t = await selfHarness();
    const c = await t.account("authenticator", "totp");
    const sid = (await c.b.resolve())!.sessionId;
    await db.db.update(userSessions).set({ authMethod: "entra" }).where(eq(userSessions.publicId, sid));
    const principal = await c.b.resolve();
    expect(principal?.authMethod).toBe("entra");
    expect((await c.b.api(principal).assurance.getState()).selfChange).toMatchObject({ allowed: false, reason: "EXTERNAL_SESSION", options: [] });
    await expect(c.b.api(principal).assurance.beginMfaMethodChange({ method: "email" })).rejects.toMatchObject({ cause: { reasonCode: "EXTERNAL_SESSION" } });
    await expect(c.b.api(principal).assurance.commitMfaMethodChange({})).rejects.toMatchObject({ cause: { reasonCode: expect.stringMatching(/EXTERNAL_SESSION|MFA_CHANGE_NOT_STARTED/) } });
    expect((await t.userRow(c.userId)).mfaMethod).toBe("authenticator");
    // A pending target from a local session cannot be committed once the session is an Entra one.
    const d = await t.account("authenticator", "totp");
    await (await d.b.now()).assurance.beginMfaMethodChange({ method: "both" });
    await (await d.b.now()).assurance.sendEmailCode({ purpose: "method_change" });
    const code = t.codes.at(-1)!.code;
    const did = (await d.b.resolve())!.sessionId;
    await db.db.update(userSessions).set({ authMethod: "entra" }).where(eq(userSessions.publicId, did));
    await expect((await d.b.now()).assurance.commitMfaMethodChange({ code })).rejects.toMatchObject({ cause: { reasonCode: "EXTERNAL_SESSION" } });
    expect((await t.userRow(d.userId)).mfaMethod).toBe("authenticator");
    // Staff (a customer whose role became staff) cannot use the customer path.
    const s = await t.account("authenticator", "totp");
    await db.db.update(users).set({ role: "staff" }).where(eq(users.id, s.userId));
    const sp = await s.b.resolve();
    expect(sp?.role).toBe("staff");
    expect((await s.b.api(sp).assurance.getState()).selfChange).toMatchObject({ allowed: false, reason: "NOT_A_CUSTOMER", options: [] });
    await expect(s.b.api(sp).assurance.beginMfaMethodChange({ method: "email" })).rejects.toMatchObject({ cause: { reasonCode: "NOT_A_CUSTOMER" } });
    expect((await t.userRow(s.userId)).mfaMethod).toBe("authenticator");
  });
  it("T1: natural flow — e-mail sign-in on both, TOTP step-up, move to authenticator: the kept session stays full and strong", async () => {
    const t = await selfHarness();
    const c = await t.account("both", null);
    const b = t.browser();
    await b.api(null).identity.signIn({ email: c.email, password: c.password });
    await (await b.now()).assurance.sendEmailCode({ purpose: "challenge" });
    await (await b.now()).assurance.challenge({ method: "email_code", code: t.codes.at(-1)!.code });
    const sid = (await b.resolve())!.sessionId;
    expect((await t.sessionRows(c.userId)).find((s) => s.publicId === sid)).toMatchObject({ mfaProof: "email" });
    t.h.clock.advance(30_000);
    await (await b.now()).assurance.stepUp({ password: c.password, factor: { method: "totp", code: c.code() } });
    await expect((await b.now()).assurance.beginMfaMethodChange({ method: "authenticator" })).resolves.toMatchObject({ committed: true, method: "authenticator", sessionsRevoked: 1 });
    expect((await t.userRow(c.userId)).mfaMethod).toBe("authenticator");
    expect((await t.sessionRows(c.userId)).find((s) => s.publicId === sid)).toMatchObject({ mfaProof: "strong", revokedAt: null });
    expect((await b.resolve())?.state).toBe("full");
    expect(await c.b.resolve()).toBeNull();
    await expect((await b.now()).assurance.getState()).resolves.toBeDefined();
  });
});
