/**
 * Identity integration tests on an isolated MySQL database (synthetic data only).
 * Covers: registration/sign-in uniformity, throttling keys, tokens (single use, expiry), password reset
 * job (ID-02/03/04), change password rotation, session resolver, CAS rehash (ID-01), in-transaction actor
 * re-validation and lock ordering (ID-05), tx-scoped settings reads (ID-06), admin authz, last-admin,
 * reference reservation, audit-failure ⇒ no write, preview-link profile gating.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Services } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import type { AppConfig } from "../../config/env.js";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { newRequestContext } from "../../core/requestContext.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { PASSWORD_RESET_JOB } from "./auth.js";
import { identityRouter } from "./router.js";
import { CUSTOMER_REF_PATTERN, deriveNameParts } from "./normalize.js";
import { customerRefErasureToken } from "./users.js";
import { createIdentityModule, type IdentityModule } from "./index.js";
import { factoryResetTombstoneColumns } from "./trash.js";
import { isErasedUserRow, SYSTEM_STATUS_REASON_CODES } from "./live.js";
import { erasedSql } from "./admin.js";
import { ZodError } from "zod";
import { createPasswordHasher } from "./password/hasher.js";
import { customerRefHistory, customerRefReservations, identityTokens, sessionRestrictions, signInEvents, ssoIdentities, users, userSessions } from "./schema.js";
import { factoryResetRuns } from "../factoryReset/schema.js";
import { MANIFEST_VERSION } from "../factoryReset/manifest.js";
import { ulid } from "../../core/ids.js";

/** D1: tests written with one display name use the same lazy split as legacy accounts. */
const partsOf = (name: string) => deriveNameParts(name);

const PW = "copper lantern drifts beyond quiet harbor";
const PW2 = "violet glacier hums under amber skies";
const tokenOf = (path: string | undefined) => new URL(`https://x.test${path ?? ""}`).searchParams.get("token") ?? "";
const tokenFromMail = (url: unknown) => new URL(String(url)).searchParams.get("token") ?? "";

async function rejects(promise: Promise<unknown>, reasonCode: string): Promise<DomainError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DomainError);
  expect((error as DomainError).reasonCode).toBe(reasonCode);
  return error as DomainError;
}

describe("identity module (MySQL)", () => {
  let db: TestDb;
  let h: TestHarness;
  let identity: IdentityModule;
  let assurance: Map<number, { mfaEnrolled: boolean; recoveryCodesAcknowledged: boolean }>;
  let seq = 0;
  /** Increment 17: user ids whose e-mail codes the fake assurance port was asked to retire. */
  const emailCodeInvalidations: number[] = [];
  /** Users the fake break-glass policy refuses to let lose access (assurance owns the real rules). */
  const breakGlassBlocked = new Set<number>();

  function build(config: Partial<AppConfig> = {}, dbOverride?: TestDb["db"]) {
    h = createTestDeps({ db: dbOverride ?? db.db, config });
    assurance = new Map();
    h.services.assurance = {
      getAssuranceState: async (userId: number) => {
        const state = assurance.get(userId) ?? { mfaEnrolled: false, recoveryCodesAcknowledged: false };
        return { ...state, passkeyCount: 0, totpEnrolled: state.mfaEnrolled };
      },
      lockLocalAdministratorPolicy: async () => {},
      // Increment 17 fakes (assurance owns the real rules): eligible when a strong factor is enrolled and no marker.
      promotionEligibilityInTx: async (tx: Tx, userId: number) => {
        const [row] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
        if (row?.mfaEmailCapableSince) return { eligible: false, reason: "used_email_codes" };
        return assurance.get(userId)?.mfaEnrolled ? { eligible: true } : { eligible: false, reason: "no_authenticator" };
      },
      invalidateEmailCodesInTx: async (_tx: Tx, input: { userId: number }) => {
        emailCodeInvalidations.push(input.userId);
        return 0;
      },
      assertLocalAdministratorMayLoseAccess: async (_tx: Tx, userId: number) => {
        if (breakGlassBlocked.has(userId)) throw new DomainError("CONFLICT", "LOCAL_MFA_ADMIN_REQUIRED", "Keep a local administrator.");
      },
    } as unknown as Services["assurance"];
    identity = createIdentityModule(h.deps);
    h.services.identity = identity;
  }

  /** Creates an active local account with a password; MFA enrolled + acknowledged unless told otherwise. */
  async function makeUser(opts: { role?: "customer" | "staff" | "admin"; mfa?: boolean; verified?: boolean; status?: "active" | "suspended" | "pending_activation" } = {}) {
    seq += 1;
    const email = `user${seq}.${Date.now().toString(36)}@example.test`;
    const created = await db.db.transaction((tx) =>
      identity.auth.insertUser(tx as Tx, {
        email,
        name: `Synthetic Person${seq}`,
        role: opts.role ?? "customer",
        status: opts.status ?? "active",
        origin: "test",
        emailVerifiedAt: opts.verified === false ? null : h.clock.now(),
      }),
    );
    if (opts.status !== "pending_activation") await identity.setPassword(created.id, PW, { mustChange: false });
    if (opts.mfa !== false) assurance.set(created.id, { mfaEnrolled: true, recoveryCodesAcknowledged: true });
    h.audit.clear();
    h.mailer.sent = [];
    return { ...created, email };
  }

  /** Signs in and completes MFA (and optionally step-up); returns the resolved principal. */
  async function session(email: string, opts: { stepUp?: boolean } = {}): Promise<{ principal: SessionPrincipal; token: string }> {
    const signed = await identity.auth.signIn({ email, password: PW }, { userAgent: "vitest" });
    let issued = await identity.sessions.markMfaVerified(signed.sessionId, { proof: "strong" });
    if (opts.stepUp) issued = await identity.sessions.markStepUp(signed.sessionId, { proof: "strong" });
    const principal = await identity.sessionResolver.resolve({ token: issued.token, transport: "cookie" });
    expect(principal).not.toBeNull();
    return { principal: principal!, token: issued.token };
  }

  const userRow = async (id: number) => (await db.db.select().from(users).where(eq(users.id, id)).limit(1))[0]!;

  beforeAll(async () => {
    db = await createTestDb({ schema: { factoryResetRuns, users, userSessions, identityTokens, customerRefReservations, customerRefHistory, signInEvents, sessionRestrictions, ssoIdentities } });
  });
  afterAll(async () => db?.cleanup());
  beforeEach(() => build());

  /* ------------------------------------------------------------------ registration + sign-in */

  describe("registration", () => {
    it("creates an account, sends verification, audits in tx; preview returns only its own link", async () => {
      build({ deploymentProfile: "preview" });
      const result = await identity.auth.register({ email: `new${Date.now()}@example.test`, nameParts: partsOf("Nova Tester"), password: PW }, {});
      expect(result.previewLink).toMatch(/^\/verify-email\?token=[A-Za-z0-9_-]{43}$/);
      expect(h.mailer.last("auth.verify_email")).toBeDefined();
      expect(h.audit.named("auth.register.requested")[0]?.outcome).toBe("completed");
      expect(h.audit.recordedInTx.every(Boolean)).toBe(true);
    });

    it("existing address: same response shape, no link, notification mail, audited in tx (no enumeration)", async () => {
      build({ deploymentProfile: "preview" });
      const existing = await makeUser();
      const result = await identity.auth.register({ email: existing.email.toUpperCase(), nameParts: partsOf("Other"), password: PW2 }, {});
      expect(result).toEqual({ accepted: true });
      expect(h.mailer.last("auth.account_exists")).toBeDefined();
      expect(h.audit.named("auth.register.requested")[0]).toMatchObject({ outcome: "refused", reasonCode: "EXISTING_ACCOUNT" });
      expect(h.audit.recordedInTx).toEqual([true]);
    });

    it("rejects weak passwords before any lookup, and closed registration", async () => {
      await rejects(identity.auth.register({ email: "weak@example.test", nameParts: partsOf("W"), password: "short" }, {}), "PASSWORD_TOO_SHORT");
      h.settings.values.set("identity.registration.enabled", false);
      await rejects(identity.auth.register({ email: "closed@example.test", nameParts: partsOf("C"), password: PW }, {}), "REGISTRATION_DISABLED");
    });

    it("throttles by account blind index (never the raw address)", async () => {
      await identity.auth.register({ email: `thr${Date.now()}@example.test`, nameParts: partsOf("T"), password: PW }, {});
      const call = h.rateLimiter.calls.find((c) => c.category === "auth_high_risk")!;
      expect(call.key).toMatch(/^register:[0-9a-f]{64}$/);
      h.rateLimiter.blocked.add("auth_high_risk");
      await rejects(identity.auth.register({ email: "x@example.test", nameParts: partsOf("T"), password: PW }, {}), "RATE_LIMITED");
      // I-3: one sampled note per subject per minute; the subject key never appears.
      await rejects(identity.auth.register({ email: "x@example.test", nameParts: partsOf("T"), password: PW }, {}), "RATE_LIMITED");
      const notes = h.audit.notes.filter((n) => n.eventName === "auth.rate_limited");
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ outcome: "denied", attributes: { category: "auth_high_risk", subject: "register" } });
      expect(JSON.stringify(notes)).not.toMatch(/[0-9a-f]{64}|example\.test/);
    });

    it("audit failure ⇒ no account row", async () => {
      const email = `af${Date.now()}@example.test`;
      h.audit.failRecords = true;
      await expect(identity.auth.register({ email, nameParts: partsOf("A"), password: PW }, {})).rejects.toThrow();
      h.audit.failRecords = false;
      expect(await identity.findUserIdByEmail(email)).toBeNull();
    });

    /* ---- increment 08: D1 names + D4 optional billing at registration ---- */

    const BILLING = {
      fullName: "Zeus Greene", company: "", email: "billing@example.test", country: "US", region: "",
      addressLine1: "1 Synthetic Way", addressLine2: "", city: "Testville", postalCode: "00001", taxId: "",
    };
    function fakeBillingPort() {
      const calls: { userId: number; actor: unknown; inTx: boolean }[] = [];
      (h.services as unknown as { billingProfile?: unknown }).billingProfile = {
        saveForUserInTx: async (tx: unknown, userId: number, _details: unknown, actor: unknown) => {
          calls.push({ userId, actor, inTx: Boolean(tx) });
          return { details: BILLING, version: 1, updatedAt: h.clock.now() };
        },
      };
      return calls;
    }

    it("D1: stores the name parts; display name is \"<First> <Last>\"; greeting uses preferred, else first", async () => {
      build({ deploymentProfile: "preview" });
      const email = `parts${Date.now()}@example.test`;
      await identity.auth.register({ email, nameParts: { firstName: "Zeus", lastName: "Greene", preferredName: "Zed" }, password: PW }, {});
      const found = (await identity.findUserIdByEmail(email))!;
      const row = await userRow(found.userId);
      expect(row.firstNameEnc).not.toBeNull();
      expect(row.lastNameEnc).not.toBeNull();
      const view = (await identity.getUser(found.userId))!;
      expect(view).toMatchObject({ name: "Zeus Greene", firstName: "Zeus", lastName: "Greene", preferredName: "Zed", greetingName: "Zed", namePartsStored: true });
      expect(h.mailer.last("auth.verify_email")?.vars).toMatchObject({ name: "Zed" });
      expect(JSON.stringify(h.audit.events)).not.toMatch(/Zeus|Greene|Zed/);
    });

    it("D4: billing is saved in the registration tx only for a NEW account; existing address gets the same response", async () => {
      build({ deploymentProfile: "production" });
      const calls = fakeBillingPort();
      const fresh = await identity.auth.register({ email: `bill${Date.now()}@example.test`, nameParts: partsOf("Zeus Greene"), password: PW, billing: BILLING }, {});
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ actor: { role: "customer", via: "registration" }, inTx: true });
      expect(h.audit.named("auth.register.requested").at(-1)?.attributes).toMatchObject({ billing: "saved" });

      const existing = await makeUser();
      const again = await identity.auth.register({ email: existing.email, nameParts: partsOf("Zeus Greene"), password: PW2, billing: BILLING }, {});
      expect(calls).toHaveLength(1);
      expect(again).toEqual(fresh);
      expect(JSON.stringify(h.audit.events)).not.toMatch(/Synthetic Way|billing@example/);
    });

    it("D4: a missing billing module means 'skip saving' (account still created, audited as skipped)", async () => {
      (h.services as unknown as { billingProfile?: unknown }).billingProfile = undefined;
      const email = `skip${Date.now()}@example.test`;
      await identity.auth.register({ email, nameParts: partsOf("Zeus Greene"), password: PW, billing: BILLING }, {});
      expect(await identity.findUserIdByEmail(email)).not.toBeNull();
      expect(h.audit.named("auth.register.requested").at(-1)?.attributes).toMatchObject({ billing: "skipped" });
    });

    it("D4: a billing save failure rolls the whole registration back (atomic)", async () => {
      (h.services as unknown as { billingProfile?: unknown }).billingProfile = {
        saveForUserInTx: async () => { throw new DomainError("VALIDATION", "BILLING_INVALID", "Check the billing details."); },
      };
      const email = `roll${Date.now()}@example.test`;
      await rejects(identity.auth.register({ email, nameParts: partsOf("Zeus Greene"), password: PW, billing: BILLING }, {}), "BILLING_INVALID");
      expect(await identity.findUserIdByEmail(email)).toBeNull();
    });

    it("D1 router: names are validated (required first/last, ≤50, no markup) and billing is validated before any lookup", async () => {
      const caller = createCallerFactory(identityRouter)({ services: h.services, session: null, request: newRequestContext("test"), transport: { issue() {}, clear() {} } } as never);
      const base = { email: `r${Date.now()}@example.test`, password: PW };
      await expect(caller.register({ ...base, firstName: "", lastName: "Greene" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(caller.register({ ...base, firstName: "Z".repeat(51), lastName: "Greene" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(caller.register({ ...base, firstName: "<b>", lastName: "Greene" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(caller.register({ ...base, firstName: "Zeus", lastName: "Greene", billing: { ...BILLING, city: "" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(h.audit.named("auth.register.requested")).toHaveLength(0);
      expect(h.mailer.sent).toHaveLength(0);
    });
  });

  describe("D1 backward compatibility (pre-08 clients send `name`)", () => {
    const anon = () => createCallerFactory(identityRouter)({ services: h.services, session: null, request: newRequestContext("test"), transport: { issue() {}, clear() {} } } as never);
    it("register still accepts the legacy single name; parts are derived lazily; mixing both forms is refused", async () => {
      const email = `legacy${Date.now()}@example.test`;
      expect(await anon().register({ email, name: "Zeus Greene", password: PW })).toEqual({ accepted: true });
      const found = (await identity.findUserIdByEmail(email))!;
      expect((await userRow(found.userId)).firstNameEnc).toBeNull();
      expect(await identity.getUser(found.userId)).toMatchObject({ name: "Zeus Greene", firstName: "Zeus", lastName: "Greene", namePartsStored: false });
      await expect(anon().register({ email: `mix${Date.now()}@example.test`, name: "Zeus Greene", firstName: "Zeus", lastName: "Greene", password: PW })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(anon().register({ email: `none${Date.now()}@example.test`, password: PW })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("a legacy profile save replaces the display name and clears stored parts", async () => {
      const u = await makeUser();
      const { principal } = await session(u.email);
      await identity.admin.updateOwnProfile(principal, { nameParts: { firstName: "Zeus", lastName: "Greene", preferredName: "Zed" } });
      await identity.admin.updateOwnProfile(principal, { name: "Ice Queen" });
      expect(await identity.getUser(u.id)).toMatchObject({ name: "Ice Queen", firstName: "Ice", lastName: "Queen", preferredName: null, namePartsStored: false });
    });
  });

  describe("D1 name parts (legacy + ports)", () => {
    it("legacy accounts derive parts lazily (first/last token; one token → last \"\"), stored at the next profile save", async () => {
      const u = await makeUser();
      await db.db.update(users).set({ firstNameEnc: null, lastNameEnc: null, preferredNameEnc: null }).where(eq(users.id, u.id));
      const view = (await identity.getUser(u.id))!;
      expect(view).toMatchObject({ firstName: "Synthetic", lastName: view.name.split(" ").at(-1), namePartsStored: false, greetingName: "Synthetic" });
      expect(await identity.users.namePartsInTx(db.db, u.id)).toMatchObject({ firstName: "Synthetic", preferredName: null });
      const { principal } = await session(u.email);
      await identity.admin.updateOwnProfile(principal, { nameParts: { firstName: "Zeus", lastName: "Greene", preferredName: null } });
      const after = (await identity.getUser(u.id))!;
      expect(after).toMatchObject({ name: "Zeus Greene", namePartsStored: true, greetingName: "Zeus" });
      expect(h.audit.named("identity.profile.updated").at(-1)?.attributes).toMatchObject({ name_changed: true });
    });

    it("namePartsInTx: parts + customerRef; unknown user → NOT_FOUND USER_NOT_FOUND; no audit", async () => {
      const u = await makeUser();
      const parts = await identity.users.namePartsInTx(db.db, u.id);
      expect(parts.customerRef).toBe(u.customerRef);
      expect(h.audit.events).toHaveLength(0);
      await rejects(identity.users.namePartsInTx(db.db, 99_999_999), "USER_NOT_FOUND");
    });

    it("admin updateCustomerName: capability-gated, optimistic version, audited without the name", async () => {
      const admin = await makeUser({ role: "admin" });
      const cust = await makeUser();
      const { principal } = await session(admin.email, { stepUp: true });
      const version = (await userRow(cust.id)).version;
      const out = await identity.admin.updateCustomerName(principal, cust.publicId, { nameParts: { firstName: "Zeus", lastName: "Greene", preferredName: "Zed" }, expectedVersion: version });
      expect(out.version).toBe(version + 1);
      expect((await identity.getUser(cust.id))!).toMatchObject({ name: "Zeus Greene", preferredName: "Zed" });
      const [event] = h.audit.named("admin.customer.name_updated");
      expect(event).toMatchObject({ resource: { type: "user", publicId: cust.publicId } });
      expect(JSON.stringify(h.audit.events)).not.toMatch(/Zeus|Greene|Zed/);
      await rejects(identity.admin.updateCustomerName(principal, cust.publicId, { nameParts: partsOf("Other Name"), expectedVersion: version }), "STALE_VERSION");
      const { principal: custPrincipal } = await session(cust.email);
      await rejects(identity.admin.updateCustomerName(custPrincipal, cust.publicId, { nameParts: partsOf("Other Name"), expectedVersion: out.version }), "CAPABILITY_NOT_GRANTED");
    });
  });

  describe("sign-in", () => {
    it("uniform error for unknown account, wrong password, inactive and wrong auth source", async () => {
      const user = await makeUser();
      const suspended = await makeUser({ status: "suspended" });
      const errors = [
        await rejects(identity.auth.signIn({ email: "nobody@example.test", password: PW }, {}), "BAD_CREDENTIALS"),
        await rejects(identity.auth.signIn({ email: user.email, password: PW2 }, {}), "BAD_CREDENTIALS"),
        await rejects(identity.auth.signIn({ email: suspended.email, password: PW }, {}), "BAD_CREDENTIALS"),
      ];
      expect(new Set(errors.map((e) => `${e.code}|${e.safeMessage}`)).size).toBe(1);
      expect(h.audit.named("auth.login.failed").map((e) => e.reasonCode)).toEqual(["UNKNOWN_ACCOUNT", "BAD_PASSWORD", "ACCOUNT_INACTIVE"]);
      expect(h.rateLimiter.calls.every((c) => c.category === "user_login" && /^acct:[0-9a-f]{64}$/.test(c.key))).toBe(true);
    });

    it("a password change racing a sign-in is refused uniformly and recorded after rollback (I-5)", async () => {
      const user = await makeUser();
      const target = db.db as unknown as { transaction: (...args: unknown[]) => Promise<unknown> };
      const original = target.transaction;
      target.transaction = async (...args: unknown[]) => {
        target.transaction = original; // one-shot: the hash changes between verification and the locked re-check
        await db.db.update(users).set({ passwordHash: "$argon2id$changed-concurrently" }).where(eq(users.id, user.id));
        return original.apply(db.db, args);
      };
      try {
        await rejects(identity.auth.signIn({ email: user.email, password: PW }, {}), "BAD_CREDENTIALS");
      } finally {
        target.transaction = original;
      }
      expect(h.audit.named("auth.login.failed").at(-1)).toMatchObject({ reasonCode: "CREDENTIAL_CHANGED_CONCURRENTLY", resource: { publicId: user.publicId } });
      expect(h.audit.recordedInTx.at(-1)).toBe(false);
    });

    it("issues a server-side session whose token is stored only hashed; first step is mfa_challenge", async () => {
      const user = await makeUser();
      const signed = await identity.auth.signIn({ email: user.email, password: PW }, { userAgent: "vitest" });
      expect(signed.nextStep).toBe("mfa_challenge");
      const rows = await db.db.select().from(userSessions).where(eq(userSessions.publicId, signed.sessionId));
      expect(rows[0]!.tokenHash).not.toBe(signed.issued.token);
      expect(rows[0]!.tokenHash).toBe(h.deps.crypto.hashToken(signed.issued.token));
      const principal = await identity.sessionResolver.resolve({ token: signed.issued.token, transport: "cookie" });
      expect(principal).toMatchObject({ state: "remediation", pendingSteps: ["mfa_challenge"] });
    });

    it("transparently rehashes legacy parameters with compare-and-set (ID-01)", async () => {
      const user = await makeUser();
      const weak = createPasswordHasher({ memoryCost: 4096, timeCost: 1, parallelism: 1 });
      const legacy = await weak.hash(PW);
      await db.db.update(users).set({ passwordHash: legacy }).where(eq(users.id, user.id));
      expect(await identity.verifyPassword(user.id, PW)).toBe(true);
      const after = (await userRow(user.id)).passwordHash!;
      expect(after).not.toBe(legacy);
      // A rehash racing a concurrent change must not overwrite it: simulate by changing the hash between
      // verification and the CAS — the CAS matches no row and verification reports "not current".
      await db.db.update(users).set({ passwordHash: legacy }).where(eq(users.id, user.id));
      const ok = await db.db.transaction(async (tx) => {
        const result = identity.verifyPassword(user.id, PW, { tx: tx as Tx });
        return result;
      });
      expect(ok).toBe(true); // under the row lock there is no interleaving; CAS succeeds
      const changed = await weak.hash(PW2);
      const raced = await db.db.transaction(async (tx) => {
        await tx.update(users).set({ passwordHash: changed }).where(eq(users.id, user.id));
        return identity.verifyPassword(user.id, PW, { tx: tx as Tx });
      });
      expect(raced).toBe(false);
      expect((await userRow(user.id)).passwordHash).toBe(changed);
    });
  });

  /* ------------------------------------------------------------------ sessions */

  describe("session resolver", () => {
    it("rejects malformed, unknown, revoked, idle and absolute-expired sessions", async () => {
      const user = await makeUser();
      const { token, principal } = await session(user.email);
      expect(await identity.sessionResolver.resolve({ token: "short", transport: "cookie" })).toBeNull();
      expect(await identity.sessionResolver.resolve({ token: "A".repeat(43), transport: "cookie" })).toBeNull();
      h.clock.advance(31 * 60_000);
      expect(await identity.sessionResolver.resolve({ token, transport: "cookie" })).toBeNull(); // idle 30 min
      const revoked = await db.db.select().from(userSessions).where(eq(userSessions.publicId, principal.sessionId));
      expect(revoked[0]!.revokeReason).toBe("idle_timeout");

      const second = await session(user.email);
      for (let i = 0; i < 25; i++) {
        h.clock.advance(29 * 60_000);
        if (!(await identity.sessionResolver.resolve({ token: second.token, transport: "cookie" }))) break;
      }
      expect(await identity.sessionResolver.resolve({ token: second.token, transport: "cookie" })).toBeNull(); // absolute 12 h
    });

    it("honours changed idle policy for existing sessions", async () => {
      const user = await makeUser();
      const { token } = await session(user.email);
      h.settings.values.set("identity.session.idle_minutes", 5);
      h.clock.advance(6 * 60_000);
      expect(await identity.sessionResolver.resolve({ token, transport: "cookie" })).toBeNull();
    });

    it("revokes sessions of an inactive account at resolve time", async () => {
      const user = await makeUser();
      const { token } = await session(user.email);
      await db.db.update(users).set({ status: "suspended" }).where(eq(users.id, user.id));
      expect(await identity.sessionResolver.resolve({ token, transport: "cookie" })).toBeNull();
    });

    it("preview-header transport is rejected outside the preview profile", async () => {
      const user = await makeUser();
      const { token } = await session(user.email);
      expect(await identity.sessionResolver.resolve({ token, transport: "preview-header" })).toBeNull();
      expect(await identity.sessionResolver.resolve({ token, transport: "cookie" })).not.toBeNull();
    });

    it("rotation invalidates the previous token; fails closed when assurance is unavailable", async () => {
      const user = await makeUser();
      const { token, principal } = await session(user.email);
      const rotated = await identity.sessions.rotate(principal.sessionId);
      expect(await identity.sessionResolver.resolve({ token, transport: "cookie" })).toBeNull();
      expect(await identity.sessionResolver.resolve({ token: rotated.token, transport: "cookie" })).not.toBeNull();
      h.services.assurance = { getAssuranceState: async () => Promise.reject(new Error("down")) } as unknown as Services["assurance"];
      expect(await identity.sessionResolver.resolve({ token: rotated.token, transport: "cookie" })).toBeNull();
    });

    it("assertCurrent rejects a principal whose CSRF secret was rotated (stale) — ID-05", async () => {
      const user = await makeUser();
      const { principal } = await session(user.email);
      await identity.sessions.rotate(principal.sessionId);
      await rejects(db.db.transaction((tx) => identity.sessions.assertCurrent(principal, tx as Tx)), "SESSION_NOT_CURRENT");
    });

    it("never reads settings through the pool while holding a transaction (ID-06)", async () => {
      const user = await makeUser();
      const { principal } = await session(user.email);
      const reads: { key: string; tx: boolean }[] = [];
      const original = h.settings.get.bind(h.settings);
      h.settings.get = (async (key: string, parse: (raw: unknown) => unknown, fallback: unknown, tx?: Tx) => {
        reads.push({ key, tx: tx !== undefined });
        return original(key, parse, fallback);
      }) as typeof h.settings.get;
      await db.db.transaction(async (tx) => {
        await identity.sessions.assertCurrent(principal, tx as Tx);
        await identity.sessions.getState(principal.sessionId, { tx: tx as Tx });
        await identity.sessions.rotate(principal.sessionId, { tx: tx as Tx });
      });
      const sessionReads = reads.filter((r) => r.key.startsWith("identity.session."));
      expect(sessionReads.length).toBeGreaterThan(0);
      expect(sessionReads.every((r) => r.tx)).toBe(true);
    });
  });

  /* ------------------------------------------------------------------ tokens */

  describe("e-mail verification", () => {
    it("is single-use and expires", async () => {
      build({ deploymentProfile: "preview" });
      const r = await identity.auth.register({ email: `v${Date.now()}@example.test`, nameParts: partsOf("V"), password: PW }, {});
      const token = tokenOf(r.previewLink);
      await identity.auth.verifyEmail(token, null);
      await rejects(identity.auth.verifyEmail(token, null), "LINK_INVALID");
      expect(h.audit.named("auth.token.rejected").at(-1)).toMatchObject({ reasonCode: "LINK_INVALID", attributes: { purpose: "verify_email" } });
      expect(JSON.stringify(h.audit.events)).not.toContain(token);

      const r2 = await identity.auth.register({ email: `v2${Date.now()}@example.test`, nameParts: partsOf("V"), password: PW }, {});
      h.clock.advance(24 * 3_600_000 + 1);
      await rejects(identity.auth.verifyEmail(tokenOf(r2.previewLink), null), "LINK_INVALID");
    });

    it("resend: cooldown decided under the row lock; verified accounts get nothing (ID-03)", async () => {
      const user = await makeUser({ verified: false });
      const { principal } = await session(user.email);
      await identity.auth.resendVerification(principal);
      await identity.auth.resendVerification(principal); // inside cooldown
      const count = async () => (await db.db.select().from(identityTokens).where(eq(identityTokens.userId, user.id))).filter((t) => t.purpose === "verify_email").length;
      expect(await count()).toBe(1);
      // Concurrent resends after the cooldown: the row lock serializes them, exactly one token is issued.
      h.clock.advance(61_000);
      await Promise.all([identity.auth.resendVerification(principal), identity.auth.resendVerification(principal)]);
      expect(await count()).toBe(2);
      await db.db.update(users).set({ emailVerifiedAt: h.clock.now() }).where(eq(users.id, user.id));
      h.clock.advance(61_000);
      expect(await identity.auth.resendVerification(principal)).toEqual({ accepted: true });
      expect(await count()).toBe(2);
    });

    it("test/production profiles never return previewLink (registration, resend)", async () => {
      for (const profile of ["test", "production"] as const) {
        build({ deploymentProfile: profile });
        const r = await identity.auth.register({ email: `p${profile}${Date.now()}@example.test`, nameParts: partsOf("P"), password: PW }, {});
        expect(r).toEqual({ accepted: true });
        expect("previewLink" in r).toBe(false);
      }
    });
  });

  describe("password reset (ID-02, ID-03, ID-04)", () => {
    it("public response is identical for known, unknown and ineligible accounts and never has a link — in every profile", async () => {
      for (const profile of ["preview", "test", "production"] as const) {
        build({ deploymentProfile: profile });
        const known = await makeUser();
        const suspended = await makeUser({ status: "suspended" });
        const responses = [
          await identity.auth.requestPasswordReset({ email: known.email }),
          await identity.auth.requestPasswordReset({ email: `unknown${seq}@example.test` }),
          await identity.auth.requestPasswordReset({ email: suspended.email }),
        ];
        for (const r of responses) expect(r).toEqual({ accepted: true });
        expect(h.mailer.sent).toEqual([]); // no synchronous mail on the request path
        expect(h.jobs.enqueued.map((j) => j.type)).toEqual([PASSWORD_RESET_JOB, PASSWORD_RESET_JOB, PASSWORD_RESET_JOB]);
        for (const job of h.jobs.enqueued) expect(Object.keys(job.payload as object)).toEqual(["emailIndex", "userId"]); // blind index + internal id bound at intake (D2.8), never the address
        expect(h.jobs.enqueued.map((j) => typeof (j.payload as { userId: unknown }).userId === "number")).toEqual([true, false, true]);
        expect(h.audit.named("auth.password.reset_requested").map((e) => e.outcome)).toEqual(["attempted", "attempted", "attempted"]);
        const results = await h.jobs.runAll(PASSWORD_RESET_JOB);
        expect(results.map((r) => r.outcome)).toEqual(["completed", "completed", "completed"]);
        expect(h.mailer.sent.map((m) => m.template)).toEqual(["auth.password_reset"]);
        expect(h.jobs.handlerOptions.get(PASSWORD_RESET_JOB)).toEqual({ retrySafe: true });
        // Audit failure at intake ⇒ the request fails and no durable work is accepted.
        h.audit.failRecords = true;
        await expect(identity.auth.requestPasswordReset({ email: known.email })).rejects.toThrow();
        h.audit.failRecords = false;
      }
    });

    it("redeem: single use, revokes all sessions, retires on expiry, refuses non-local accounts", async () => {
      const user = await makeUser();
      const { token: sessionToken } = await session(user.email);
      await identity.auth.requestPasswordReset({ email: user.email });
      await h.jobs.runAll(PASSWORD_RESET_JOB);
      const link = tokenFromMail(h.mailer.last("auth.password_reset")!.vars.link);
      await identity.auth.resetPassword({ token: link, password: PW2 });
      await rejects(identity.auth.resetPassword({ token: link, password: PW2 }), "LINK_INVALID");
      expect(h.audit.named("auth.token.rejected").at(-1)).toMatchObject({ attributes: { purpose: "password_reset" } });
      expect(await identity.sessionResolver.resolve({ token: sessionToken, transport: "cookie" })).toBeNull();
      expect(await identity.verifyPassword(user.id, PW2)).toBe(true);

      h.clock.advance(120_000);
      await identity.auth.requestPasswordReset({ email: user.email });
      await h.jobs.runAll(PASSWORD_RESET_JOB);
      const expired = tokenFromMail(h.mailer.last("auth.password_reset")!.vars.link);
      h.clock.advance(31 * 60_000);
      await rejects(identity.auth.resetPassword({ token: expired, password: PW }), "LINK_INVALID");

      h.clock.advance(120_000);
      await identity.auth.requestPasswordReset({ email: user.email });
      await h.jobs.runAll(PASSWORD_RESET_JOB);
      const nonLocal = tokenFromMail(h.mailer.last("auth.password_reset")!.vars.link);
      await db.db.update(users).set({ authSource: "saml" }).where(eq(users.id, user.id));
      await rejects(identity.auth.resetPassword({ token: nonLocal, password: PW }), "LINK_INVALID");
    });

    it("cooldown inside the job: two dispatches in one minute issue one token", async () => {
      const user = await makeUser();
      const emailIndex = h.deps.crypto.blindIndex(user.email, "users.email");
      expect(await identity.auth.dispatchPasswordReset({ emailIndex, userId: user.id })).toBe("issued");
      expect(await identity.auth.dispatchPasswordReset({ emailIndex, userId: user.id })).toBe("cooldown");
      expect(await identity.auth.dispatchPasswordReset({ emailIndex: "zz" })).toBe("ineligible");
      // Concurrent dispatches (adjoining enqueue slots) after the cooldown: exactly one issues.
      h.clock.advance(61_000);
      const outcomes = await Promise.all([identity.auth.dispatchPasswordReset({ emailIndex, userId: user.id }), identity.auth.dispatchPasswordReset({ emailIndex, userId: user.id })]);
      expect([...outcomes].sort()).toEqual(["cooldown", "issued"]);
    });
  });

  describe("change password", () => {
    it("requires the current password, revokes other sessions and rotates the current one", async () => {
      const user = await makeUser();
      const other = await session(user.email);
      const current = await session(user.email);
      await rejects(identity.auth.changePassword(current.principal, { currentPassword: PW2, newPassword: PW2 }), "CURRENT_PASSWORD_INCORRECT");
      // I-1: recorded durably after the rollback (outside the failed tx).
      expect(h.audit.named("auth.password.change_denied")[0]).toMatchObject({ outcome: "denied", reasonCode: "CURRENT_PASSWORD_INCORRECT", resource: { publicId: user.publicId } });
      expect(h.audit.recordedInTx.at(-1)).toBe(false);
      expect(JSON.stringify(h.audit.events)).not.toContain(PW2);
      const result = await identity.auth.changePassword(current.principal, { currentPassword: PW, newPassword: PW2 });
      expect(await identity.sessionResolver.resolve({ token: other.token, transport: "cookie" })).toBeNull();
      expect(await identity.sessionResolver.resolve({ token: current.token, transport: "cookie" })).toBeNull();
      expect(await identity.sessionResolver.resolve({ token: result.issued.token, transport: "cookie" })).not.toBeNull();
    });

    it("a remediation session may change its password only when change_password is next", async () => {
      const user = await makeUser({ verified: false });
      const signed = await identity.auth.signIn({ email: user.email, password: PW }, {});
      const issued = await identity.sessions.markMfaVerified(signed.sessionId, { proof: "strong" });
      const principal = (await identity.sessionResolver.resolve({ token: issued.token, transport: "cookie" }))!;
      expect(principal.pendingSteps[0]).toBe("verify_email");
      await rejects(identity.auth.changePassword(principal, { currentPassword: PW, newPassword: PW2 }), "ACCOUNT_STEP_PENDING");
    });
  });

  /* ------------------------------------------------------------------ admin */

  describe("admin authorization (ID-05)", () => {
    it("customers, staff without capability, remediation sessions and missing step-up are refused", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const staff = await makeUser({ role: "staff" });
      const c = await session(customer.email, { stepUp: true });
      await rejects(identity.admin.searchCustomers(c.principal, {}), "CAPABILITY_NOT_GRANTED");
      await rejects(identity.admin.createCustomer(c.principal, { email: "n@example.test", nameParts: partsOf("N") }), "CAPABILITY_NOT_GRANTED");
      const s = await session(staff.email, { stepUp: true });
      await rejects(identity.admin.createStaff(s.principal, { email: "n@example.test", nameParts: partsOf("N"), role: "admin" }), "CAPABILITY_NOT_GRANTED");
      const remediation = { ...(await session(admin.email, { stepUp: true })).principal, state: "remediation" as const, pendingSteps: ["change_password" as const] };
      await rejects(identity.admin.createCustomer(remediation, { email: "n@example.test", nameParts: partsOf("N") }), "CAPABILITY_NOT_GRANTED");
      const noStepUp = await session(admin.email);
      await rejects(identity.admin.changeReference(noStepUp.principal, customer.publicId, "ACME-1", (await userRow(customer.id)).version, "CORRECTION"), "STEP_UP_REQUIRED");
    });

    it("re-validates the actor inside the transaction: demoted, suspended or rotated actors are refused", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const { principal } = await session(admin.email, { stepUp: true });
      // Persisted role changed after the request principal was resolved.
      await db.db.update(users).set({ role: "staff" }).where(eq(users.id, admin.id));
      await rejects(identity.admin.setCustomerStatus(principal, customer.publicId, "suspended", "POLICY_VIOLATION"), "SESSION_NOT_CURRENT");
      await db.db.update(users).set({ role: "admin" }).where(eq(users.id, admin.id));
      // Pending step appeared after resolution (e.g. forced password change).
      await db.db.update(users).set({ mustChangePassword: true }).where(eq(users.id, admin.id));
      await rejects(identity.admin.setCustomerStatus(principal, customer.publicId, "suspended", "POLICY_VIOLATION"), "ACCOUNT_STEPS_PENDING");
      await db.db.update(users).set({ mustChangePassword: false }).where(eq(users.id, admin.id));
      // Persisted step-up went stale.
      h.clock.advance(11 * 60_000);
      await db.db.update(userSessions).set({ lastSeenAt: h.clock.now() }).where(eq(userSessions.publicId, principal.sessionId));
      await rejects(identity.admin.changeReference(principal, customer.publicId, "ACME-2", (await userRow(customer.id)).version, "CORRECTION"), "STEP_UP_REQUIRED");
      expect((await userRow(customer.id)).status).toBe("active");
    });

    it("two admins demoting each other concurrently: exactly one succeeds, one active admin remains", async () => {
      const a = await makeUser({ role: "admin" });
      const b = await makeUser({ role: "admin" });
      // Exclude other admins from earlier tests so the invariant under test is the two-admin case.
      await db.db.update(users).set({ status: "deactivated" }).where(eq(users.role, "admin"));
      await db.db.update(users).set({ status: "active" }).where(eq(users.id, a.id));
      await db.db.update(users).set({ status: "active" }).where(eq(users.id, b.id));
      const sa = await session(a.email, { stepUp: true });
      const sb = await session(b.email, { stepUp: true });
      const results = await Promise.allSettled([
        identity.admin.changeRole(sa.principal, b.publicId, "staff", (await userRow(b.id)).version),
        identity.admin.changeRole(sb.principal, a.publicId, "staff", (await userRow(a.id)).version),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      // Serialized by canonical locking (not a deadlock victim): the loser's session was revoked by the winner.
      const loser = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect((loser.reason as DomainError).reasonCode).toBe("SESSION_NOT_CURRENT");
      const roles = [(await userRow(a.id)).role, (await userRow(b.id)).role].sort();
      expect(roles).toEqual(["admin", "staff"]);
    });

    it("two admins suspending each other concurrently: one active admin remains", async () => {
      const a = await makeUser({ role: "admin" });
      const b = await makeUser({ role: "admin" });
      await db.db.update(users).set({ status: "deactivated" }).where(eq(users.role, "admin"));
      await db.db.update(users).set({ status: "active" }).where(eq(users.id, a.id));
      await db.db.update(users).set({ status: "active" }).where(eq(users.id, b.id));
      const sa = await session(a.email, { stepUp: true });
      const sb = await session(b.email, { stepUp: true });
      const results = await Promise.allSettled([
        identity.admin.setStaffStatus(sa.principal, b.publicId, "suspended", "SECURITY_REVIEW"),
        identity.admin.setStaffStatus(sb.principal, a.publicId, "suspended", "SECURITY_REVIEW"),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const loser = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect((loser.reason as DomainError).reasonCode).toBe("SESSION_NOT_CURRENT");
      const statuses = [(await userRow(a.id)).status, (await userRow(b.id)).status].sort();
      expect(statuses).toEqual(["active", "suspended"]);
    });

    it("last-admin protection and self-change refusal", async () => {
      const a = await makeUser({ role: "admin" });
      const b = await makeUser({ role: "admin" });
      await db.db.update(users).set({ status: "deactivated" }).where(eq(users.role, "admin"));
      await db.db.update(users).set({ status: "active" }).where(eq(users.id, a.id));
      await db.db.update(users).set({ status: "suspended" }).where(eq(users.id, b.id));
      const sa = await session(a.email, { stepUp: true });
      await rejects(identity.admin.changeRole(sa.principal, a.publicId, "staff", (await userRow(a.id)).version), "SELF_ROLE_CHANGE");
      await rejects(identity.admin.setStaffStatus(sa.principal, a.publicId, "suspended", "SECURITY_REVIEW"), "SELF_STATUS_CHANGE");
    });

    it("break-glass (I-A01): demoting or deactivating the sole local-MFA admin is refused even with another active admin", async () => {
      const actor = await makeUser({ role: "admin" });
      const sole = await makeUser({ role: "admin" });
      breakGlassBlocked.add(sole.id);
      try {
        const sa = await session(actor.email, { stepUp: true });
        await rejects(identity.admin.changeRole(sa.principal, sole.publicId, "staff", (await userRow(sole.id)).version), "LOCAL_MFA_ADMIN_REQUIRED");
        await rejects(identity.admin.setStaffStatus(sa.principal, sole.publicId, "deactivated", "SECURITY_REVIEW"), "LOCAL_MFA_ADMIN_REQUIRED");
        expect((await userRow(sole.id)).role).toBe("admin");
        expect((await userRow(sole.id)).status).toBe("active");
      } finally {
        breakGlassBlocked.delete(sole.id);
      }
    });

    it("listLocalAdministratorCandidates: active local admins with verified e-mail and a password only", async () => {
      const ok = await makeUser({ role: "admin" });
      const unverified = await makeUser({ role: "admin", verified: false });
      const entra = await makeUser({ role: "admin" });
      await db.db.update(users).set({ authSource: "entra" }).where(eq(users.id, entra.id));
      const staff = await makeUser({ role: "staff" });
      const ids = await db.db.transaction((tx) => identity.listLocalAdministratorCandidates(tx as Tx));
      expect(ids).toContain(ok.id);
      expect(ids).not.toContain(unverified.id);
      expect(ids).not.toContain(entra.id);
      expect(ids).not.toContain(staff.id);
      expect([...ids].sort((x, y) => x - y)).toEqual(ids);
      const plain = await db.db.transaction((tx) => identity.listLocalAdministratorCandidates(tx as Tx, { lock: false }));
      expect(plain).toEqual(ids);
    });

    it("recoverLocalAdministratorPassword: forces change, resets auth source, revokes sessions, refuses non-admins", async () => {
      const admin = await makeUser({ role: "admin" });
      await session(admin.email);
      await db.db.update(users).set({ authSource: "entra" }).where(eq(users.id, admin.id));
      const result = await db.db.transaction((tx) => identity.recoverLocalAdministratorPassword(admin.id, PW2, { tx: tx as Tx }));
      expect(result.sessionsRevoked).toBeGreaterThanOrEqual(1);
      const row = await userRow(admin.id);
      expect(row.mustChangePassword).toBe(true);
      expect(row.authSource).toBe("local");
      expect(h.audit.named("identity.admin.local_password_recovered")).toHaveLength(1);
      const staff = await makeUser({ role: "staff" });
      await rejects(db.db.transaction((tx) => identity.recoverLocalAdministratorPassword(staff.id, PW2, { tx: tx as Tx })), "NOT_ACTIVE_ADMINISTRATOR");
    });
  });

  describe("admin customer management", () => {
    it("create (invitation) → activate; preview returns the invitation link to the admin only in preview", async () => {
      build({ deploymentProfile: "preview" });
      const admin = await makeUser({ role: "admin" });
      const { principal } = await session(admin.email, { stepUp: true });
      const created = await identity.admin.createCustomer(principal, { email: `cust${Date.now()}@example.test`, nameParts: partsOf("Cara Customer") });
      expect(created.customerRef).toMatch(/^RPCUS-CARCUST-[0-9A-Z]{8}$/); // increment 16: NAME7 from "Cara Customer"
      expect(created.previewLink).toMatch(/^\/activate\?token=/);
      await identity.auth.activateAccount({ token: tokenOf(created.previewLink), password: PW2 });
      await rejects(identity.auth.activateAccount({ token: tokenOf(created.previewLink), password: PW2 }), "LINK_INVALID");
      expect(h.audit.named("auth.token.rejected").at(-1)).toMatchObject({ attributes: { purpose: "activation" } });
      expect(h.audit.named("admin.customer.created")).toHaveLength(1);

      for (const profile of ["test", "production"] as const) {
        build({ deploymentProfile: profile });
        const admin2 = await makeUser({ role: "admin" });
        const s = await session(admin2.email, { stepUp: true });
        const c = await identity.admin.createCustomer(s.principal, { email: `c${profile}${Date.now()}@example.test`, nameParts: partsOf("Cara") });
        expect("previewLink" in c).toBe(false);
      }
    });

    it("suspend revokes the customer's sessions; reactivate restores status; audited", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const cs = await session(customer.email);
      const { principal } = await session(admin.email, { stepUp: true });
      await identity.admin.setCustomerStatus(principal, customer.publicId, "suspended", "POLICY_VIOLATION");
      expect(await identity.sessionResolver.resolve({ token: cs.token, transport: "cookie" })).toBeNull();
      await identity.admin.setCustomerStatus(principal, customer.publicId, "active", "REVIEW_CLEARED");
      expect((await userRow(customer.id)).status).toBe("active");
      expect(h.audit.named("admin.customer.status_changed")).toHaveLength(2);
    });

    it("reference change: permanent reservation of retired values, history, optimistic version", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const other = await makeUser();
      const { principal } = await session(admin.email, { stepUp: true });
      const before = await userRow(customer.id);
      const stamp = Date.now().toString(36).toUpperCase();
      await rejects(identity.admin.changeReference(principal, customer.publicId, `NEW-${stamp}`, before.version + 5, "CORRECTION"), "STALE_VERSION");
      const changed = await identity.admin.changeReference(principal, customer.publicId, `NEW-${stamp}`, before.version, "CORRECTION");
      expect(changed.customerRef).toBe(`NEW-${stamp}`);
      // The retired reference can never be reused by anyone.
      const otherRow = await userRow(other.id);
      await expect(identity.admin.changeReference(principal, other.publicId, before.customerRef!, otherRow.version, "CORRECTION")).rejects.toBeInstanceOf(DomainError);
      expect(await identity.isCustomerRefAvailable(before.customerRef!)).toBe(false);
      const detail = await identity.admin.getCustomer(principal, customer.publicId);
      expect(detail.referenceHistory[0]).toMatchObject({ previousReference: before.customerRef, newReference: `NEW-${stamp}` });
    });

    it("increment 16: generated IDs use the name parts on every creation path; a rename never changes the ID", async () => {
      const admin = await makeUser({ role: "admin" });
      const { principal } = await session(admin.email, { stepUp: true });
      const john = await identity.admin.createCustomer(principal, { email: `john${Date.now()}@example.test`, nameParts: { firstName: "John", lastName: "Smithsonville", preferredName: "Johnny" } });
      expect(john.customerRef).toMatch(/^RPCUS-JOHSMIT-[0-9A-Z]{8}$/);
      const legacy = await identity.admin.createCustomer(principal, { email: `legacy${Date.now()}@example.test`, name: "Post-Upgrade Customer" } as never);
      expect(legacy.customerRef).toMatch(/^RPCUS-POSCUST-[0-9A-Z]{8}$/);
      const typed = await identity.admin.createCustomer(principal, { email: `typed${Date.now()}@example.test`, nameParts: partsOf("Ice Queen"), customerRef: `ACME-${Date.now().toString(36).toUpperCase()}` });
      expect(typed.customerRef).toMatch(/^ACME-/); // a typed ID keeps the free-form rule
      // makeUser (legacy single name "Synthetic PersonN") and role change staff → customer both use the name.
      const plain = await makeUser();
      expect((await userRow(plain.id)).customerRef).toMatch(/^RPCUS-SYNPERS-[0-9A-Z]{8}$/);
      const staff = await makeUser({ role: "staff" });
      expect((await userRow(staff.id)).customerRef).toBeNull();
      await identity.admin.changeRole(principal, staff.publicId, "customer", (await userRow(staff.id)).version);
      expect((await userRow(staff.id)).customerRef).toMatch(/^RPCUS-SYNPERS-[0-9A-Z]{8}$/);
      // Frozen: renaming the customer leaves the ID as it was.
      const [johnRow] = await db.db.select().from(users).where(eq(users.publicId, john.customerId)).limit(1);
      await identity.admin.updateCustomerName(principal, john.customerId, { nameParts: partsOf("Zeus Greene"), expectedVersion: johnRow!.version });
      expect((await userRow(johnRow!.id)).customerRef).toBe(john.customerRef);
    });

    it("increment 16: suggestReference builds a fresh candidate from the current name, reserves and changes nothing", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const { principal } = await session(admin.email, { stepUp: true });
      const before = await userRow(customer.id);
      const reservationsBefore = (await db.db.select().from(customerRefReservations)).length;
      h.audit.clear();
      const a = await identity.admin.suggestReference(principal, customer.publicId);
      const b = await identity.admin.suggestReference(principal, customer.publicId);
      expect(a.reference).toMatch(/^RPCUS-SYNPERS-[0-9A-Z]{8}$/);
      expect(b.reference).toMatch(/^RPCUS-SYNPERS-[0-9A-Z]{8}$/);
      expect(a.reference).not.toBe(b.reference); // new random part each call
      const after = await userRow(customer.id);
      expect(after.customerRef).toBe(before.customerRef);
      expect(after.version).toBe(before.version);
      expect((await db.db.select().from(customerRefReservations)).length).toBe(reservationsBefore);
      expect(await identity.isCustomerRefAvailable(a.reference)).toBe(true);
      // A name-free trace per suggestion (resource publicId only), and nothing anywhere carries a name or the ID.
      expect(h.audit.events.map((e) => e.eventName)).toEqual(["admin.customer.reference_suggested", "admin.customer.reference_suggested"]);
      expect(h.audit.events[0]).toMatchObject({ resource: { type: "user", publicId: customer.publicId } });
      expect(JSON.stringify(h.audit.events)).not.toContain(a.reference);
      expect(JSON.stringify(h.audit.notes)).not.toMatch(/Synthetic|Person/i);
      // Uses the CURRENT stored name: after a rename the candidate follows the new name.
      const renamed = await identity.admin.updateCustomerName(principal, customer.publicId, { nameParts: partsOf("Zeus Greene"), expectedVersion: after.version });
      const fresh = await identity.admin.suggestReference(principal, customer.publicId);
      expect(fresh.reference).toMatch(/^RPCUS-ZEUGREE-[0-9A-Z]{8}$/);
      // The admin then submits it through the existing changeReference (step-up, audit, history unchanged).
      h.audit.clear();
      const changed = await identity.admin.changeReference(principal, customer.publicId, fresh.reference, renamed.version, "CORRECTION");
      expect(changed.customerRef).toBe(fresh.reference);
      expect(h.audit.named("admin.customer.reference_changed")).toHaveLength(1);
      expect(JSON.stringify(h.audit.events)).not.toMatch(/Synthetic|Person|Zeus|Greene/i);
    });

    it("increment 16: suggestReference and changeReference by the same administrator on an older customer do not deadlock", async () => {
      const target = await makeUser(); // lower id than the admin below
      const admin = await makeUser({ role: "admin" });
      const { principal } = await session(admin.email, { stepUp: true });
      const runs = await Promise.allSettled(
        Array.from({ length: 6 }, (_, i) =>
          i % 2 === 0
            ? identity.admin.suggestReference(principal, target.publicId)
            : (async () => identity.admin.changeReference(principal, target.publicId, `LOCK${i}${Date.now().toString(36).toUpperCase()}`, (await userRow(target.id)).version, "CORRECTION"))(),
        ),
      );
      for (const r of runs) if (r.status === "rejected") expect((r.reason as DomainError).reasonCode).toBe("STALE_VERSION");
      expect(runs.filter((r, i) => i % 2 === 0 && r.status === "fulfilled")).toHaveLength(3);
    });

    it("increment 16: an exact retired customer ID still finds the customer in the customers search", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const { principal } = await session(admin.email, { stepUp: true });
      const old = `OLD${Date.now().toString(36).toUpperCase()}`;
      const v1 = (await identity.admin.changeReference(principal, customer.publicId, old, (await userRow(customer.id)).version, "CORRECTION")).version;
      const { reference } = await identity.admin.suggestReference(principal, customer.publicId);
      await identity.admin.changeReference(principal, customer.publicId, reference, v1, "CORRECTION");
      for (const q of [old, old.toLowerCase(), reference]) {
        const page = await identity.admin.searchCustomers(principal, { query: q });
        expect(page.items.map((i) => i.publicId)).toContain(customer.publicId);
      }
      // Exact match only: a prefix of the retired ID does not find it.
      const prefix = await identity.admin.searchCustomers(principal, { query: old.slice(0, -1) });
      expect(prefix.items.map((i) => i.publicId)).not.toContain(customer.publicId);
      expect(await identity.findCustomerIds(old)).toContain(customer.id);
    });

    it("increment 16: suggestReference needs customers.reference.change and step-up, and only targets customers", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const staff = await makeUser({ role: "staff" });
      const other = await makeUser({ role: "admin" });
      const s = await session(staff.email, { stepUp: true });
      await rejects(identity.admin.suggestReference(s.principal, customer.publicId), "CAPABILITY_NOT_GRANTED");
      const c = await session(customer.email, { stepUp: true });
      await rejects(identity.admin.suggestReference(c.principal, customer.publicId), "CAPABILITY_NOT_GRANTED");
      const noStepUp = await session(admin.email);
      await rejects(identity.admin.suggestReference(noStepUp.principal, customer.publicId), "STEP_UP_REQUIRED");
      const { principal } = await session(admin.email, { stepUp: true });
      await rejects(identity.admin.suggestReference(principal, staff.publicId), "USER_NOT_FOUND");
      await rejects(identity.admin.suggestReference(principal, other.publicId), "USER_NOT_FOUND");
      // Router: a strict input and the capability middleware.
      const caller = (p: SessionPrincipal) =>
        createCallerFactory(identityRouter)({ services: h.services, session: p, request: newRequestContext("test"), transport: { issue() {}, clear() {} } } as never);
      await expect(caller(s.principal).admin.customers.suggestReference({ customerId: customer.publicId })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(caller(principal).admin.customers.suggestReference({ customerId: customer.publicId, extra: 1 } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const viaRouter = await caller(principal).admin.customers.suggestReference({ customerId: customer.publicId });
      expect(viaRouter.reference).toMatch(/^RPCUS-SYNPERS-[0-9A-Z]{8}$/);
      expect(JSON.stringify(h.audit.events)).not.toMatch(/Synthetic|Person/i);
    });

    it("increment 16 erasure: a purged customer's IDs become keyed tokens and can never be issued again", async () => {
      const admin = await makeUser({ role: "admin" });
      const { principal } = await session(admin.email, { stepUp: true });
      const u = await makeUser();
      const first = (await userRow(u.id)).customerRef!;
      const second = `ERA${Date.now().toString(36).toUpperCase()}`;
      await identity.admin.changeReference(principal, u.publicId, second, (await userRow(u.id)).version, "CORRECTION");

      // Token shape: stable, distinct per ID, case-insensitive input, fits varchar(32), never a customer ID.
      const t1 = customerRefErasureToken(h.deps.crypto, first);
      expect(customerRefErasureToken(h.deps.crypto, first)).toBe(t1);
      expect(customerRefErasureToken(h.deps.crypto, first.toLowerCase())).toBe(t1);
      expect(customerRefErasureToken(h.deps.crypto, second)).not.toBe(t1);
      expect(t1).toMatch(/^erased:[a-z2-7]{25}$/);
      expect(t1).toHaveLength(32);
      expect(CUSTOMER_REF_PATTERN.test(t1)).toBe(false);
      expect(CUSTOMER_REF_PATTERN.test(t1.toUpperCase())).toBe(false);

      const counts = await db.db.transaction((tx) => identity.eraseCustomerRefsInTx(tx, u.id));
      expect(counts).toEqual({ reservations: 2, history: 1, current: 1 }); // sign-up writes no history row; the change wrote one
      expect(await db.db.transaction((tx) => identity.eraseCustomerRefsInTx(tx, u.id))).toEqual({ reservations: 0, history: 0, current: 0 }); // idempotent

      // No plaintext ID remains for that user.
      const reservations = await db.db.select().from(customerRefReservations).where(eq(customerRefReservations.userId, u.id));
      const history = await db.db.select().from(customerRefHistory).where(eq(customerRefHistory.userId, u.id));
      expect((await userRow(u.id)).customerRef).toBeNull();
      const stored = JSON.stringify({ reservations, history });
      expect(stored).not.toContain(first);
      expect(stored).not.toContain(second);
      expect(reservations.every((r) => r.retiredAt !== null && r.reference.startsWith("erased:"))).toBe(true);
      expect(history.every((r) => r.newReference.startsWith("erased:") && (r.previousReference === null || r.previousReference.startsWith("erased:")))).toBe(true);

      // The old IDs can't be reserved again: probe, typed changeReference, ownership still recognised.
      expect(await identity.isCustomerRefAvailable(first)).toBe(false);
      expect(await identity.isCustomerRefAvailable(second)).toBe(false);
      const other = await makeUser();
      await expect(identity.admin.changeReference(principal, other.publicId, second, (await userRow(other.id)).version, "CORRECTION")).rejects.toMatchObject({ reasonCode: "REFERENCE_IN_USE" });
      expect((await db.db.select().from(customerRefReservations).where(eq(customerRefReservations.userId, other.id))).some((r) => r.reference === second)).toBe(false);
      expect(await identity.admin.isCustomerRefOwnedBy(u.id, second)).toBe(true);
      expect(await identity.admin.isCustomerRefOwnedBy(other.id, second)).toBe(false);
      expect(JSON.stringify(h.audit.events)).not.toContain("erased:");

      // Purged, never changed ID, and (old seed) no reservation row: a retired token row is added; customerRefAt answers it.
      const plain = await makeUser();
      const plainRef = (await userRow(plain.id)).customerRef!;
      await db.db.delete(customerRefReservations).where(eq(customerRefReservations.userId, plain.id));
      expect(await db.db.transaction((tx) => identity.eraseCustomerRefsInTx(tx, plain.id))).toEqual({ reservations: 1, history: 0, current: 1 });
      await db.db.update(users).set({ purgedAt: h.clock.now() }).where(eq(users.id, plain.id));
      expect(await identity.isCustomerRefAvailable(plainRef)).toBe(false);
      expect(await identity.admin.customerRefAt(plain.id, h.clock.now())).toBe(customerRefErasureToken(h.deps.crypto, plainRef));

      // Rotate the blind-index key and then remove the old one: the erased ID is still refused (token is lifetime-stable).
      const { createFieldCrypto } = await import("../../security/fieldCrypto.js");
      const { randomBytes } = await import("node:crypto");
      const newIndex = randomBytes(32).toString("base64");
      for (const rotated of [createFieldCrypto({ ...h.deps.config, indexKey: newIndex, previousIndexKey: h.deps.config.indexKey }), createFieldCrypto({ ...h.deps.config, indexKey: newIndex })]) {
        expect(customerRefErasureToken(rotated, second)).toBe(customerRefErasureToken(h.deps.crypto, second));
        const h2 = createTestDeps({ db: db.db });
        h2.services.assurance = h.services.assurance;
        const after = createIdentityModule({ ...h2.deps, crypto: rotated });
        expect(await after.isCustomerRefAvailable(first)).toBe(false);
        expect(await after.isCustomerRefAvailable(second)).toBe(false);
        expect(await after.admin.isCustomerRefOwnedBy(u.id, second)).toBe(true);
        h2.services.identity = after;
        h2.clock.set(h.clock.now());
        await expect(after.admin.changeReference(principal, other.publicId, second, (await userRow(other.id)).version, "CORRECTION")).rejects.toMatchObject({ reasonCode: "REFERENCE_IN_USE" });
      }
    });

    describe("increment 16: order customer-ID anchor", () => {
      const tx = <T,>(fn: (t: Tx) => Promise<T>) => db.db.transaction(fn);
      async function setup() {
        const admin = await makeUser({ role: "admin" });
        const { principal } = await session(admin.email, { stepUp: true });
        const u = await makeUser();
        const change = async (ref: string) => identity.admin.changeReference(principal, u.publicId, ref, (await userRow(u.id)).version, "CORRECTION");
        return { principal, u, change };
      }
      const uniq = (p: string) => `${p}${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;

      it("create → change → create in the same frozen millisecond: old ID, then new ID; clock going backwards changes nothing", async () => {
        const { u, change } = await setup();
        const c0 = (await userRow(u.id)).customerRef!;
        const base = h.clock.now().getTime();
        h.clock.set(new Date(base + 2_000));
        const first = await tx((t) => identity.users.orderOwnerRefInTx(t, u.id));
        expect(first).toMatchObject({ customerRef: c0, refHistoryId: 0, role: "customer", status: "active", firstName: "Synthetic" });
        const c1 = uniq("NEWA");
        await change(c1); // same millisecond as the first order
        const second = await tx((t) => identity.users.orderOwnerRefInTx(t, u.id));
        expect(second.customerRef).toBe(c1);
        expect(second.refHistoryId).toBeGreaterThan(0);
        const at = h.clock.now();
        expect(await identity.customerRefForOrder(u.id, { refHistoryId: first.refHistoryId, createdAt: at })).toBe(c0);
        expect(await identity.customerRefForOrder(u.id, { refHistoryId: second.refHistoryId, createdAt: at })).toBe(c1);
        // A later change stamped EARLIER than both orders (clock stepped back) does not move either order.
        h.clock.set(new Date(base + 1_000));
        const c2 = uniq("NEWB");
        await change(c2);
        expect(await identity.customerRefForOrder(u.id, { refHistoryId: first.refHistoryId, createdAt: at })).toBe(c0);
        expect(await identity.customerRefForOrder(u.id, { refHistoryId: second.refHistoryId, createdAt: at })).toBe(c1);
        const third = await tx((t) => identity.users.orderOwnerRefInTx(t, u.id));
        expect(third.refHistoryId).toBeGreaterThan(second.refHistoryId);
        expect(await identity.customerRefForOrder(u.id, { refHistoryId: third.refHistoryId, createdAt: h.clock.now() })).toBe(c2);
        // Pre-release order (NULL): the timestamp rule, unchanged.
        expect(await identity.customerRefForOrder(u.id, { refHistoryId: null, createdAt: at })).toBe(await identity.admin.customerRefAt(u.id, at));
      });

      it("the owner lock orders a concurrent ID change after an order that read its anchor first", async () => {
        const { u, change } = await setup();
        const c0 = (await userRow(u.id)).customerRef!;
        let releaseOrder!: () => void;
        const hold = new Promise<void>((resolve) => (releaseOrder = resolve));
        let anchored!: (v: number) => void;
        const anchoredP = new Promise<number>((resolve) => (anchored = resolve));
        const events: string[] = [];
        const order = tx(async (t) => {
          const ref = await identity.users.orderOwnerRefInTx(t, u.id);
          anchored(ref.refHistoryId);
          await hold;
          events.push("order-commit");
          return ref;
        });
        const anchor = await anchoredP;
        const c1 = uniq("RACE");
        const changing = change(c1).then(() => events.push("change-commit"));
        await new Promise((r) => setTimeout(r, 300));
        expect(events).toEqual([]); // the change waits on the owner row
        releaseOrder();
        const ref = await order;
        await changing;
        expect(events).toEqual(["order-commit", "change-commit"]);
        expect(ref.customerRef).toBe(c0);
        expect(await identity.customerRefForOrder(u.id, { refHistoryId: anchor })).toBe(c0);
      });

      it("staff → customer: the first customer ID is a history row, so an order anchored before it keeps no customer ID", async () => {
        const admin = await makeUser({ role: "admin" });
        const { principal } = await session(admin.email, { stepUp: true });
        const staff = await makeUser({ role: "staff" });
        await db.db.update(users).set({ customerRef: null }).where(eq(users.id, staff.id));
        const before = await tx((t) => identity.users.orderOwnerRefInTx(t, staff.id));
        expect(before).toMatchObject({ customerRef: null, refHistoryId: 0 });
        await identity.admin.changeRole(principal, staff.publicId, "customer", (await userRow(staff.id)).version);
        const assigned = (await userRow(staff.id)).customerRef!;
        expect(assigned).toMatch(/^RPCUS-SYNPERS-[0-9A-Z]{8}$/);
        const hist = await db.db.select().from(customerRefHistory).where(eq(customerRefHistory.userId, staff.id));
        expect(hist).toHaveLength(1);
        expect(hist[0]).toMatchObject({ previousReference: null, newReference: assigned, reasonCode: "ASSIGNED", changedByUserId: admin.id });
        expect(await identity.customerRefForOrder(staff.id, { refHistoryId: before.refHistoryId, createdAt: h.clock.now() })).toBeNull();
        const after = await tx((t) => identity.users.orderOwnerRefInTx(t, staff.id));
        expect(await identity.customerRefForOrder(staff.id, { refHistoryId: after.refHistoryId })).toBe(assigned);
        expect(JSON.stringify(h.audit.events)).not.toContain(assigned);
        // Live-database case: a customer who already has an ID but no history row resolves anchor 0 to the current ID.
        const existing = await makeUser();
        expect(await db.db.select().from(customerRefHistory).where(eq(customerRefHistory.userId, existing.id))).toHaveLength(0);
        expect(await identity.customerRefForOrder(existing.id, { refHistoryId: 0 })).toBe((await userRow(existing.id)).customerRef);
      });

      it("fails closed on a foreign, missing or malformed anchor; unknown owner is NOT_FOUND", async () => {
        const { u, change } = await setup();
        const other = await makeUser();
        await change(uniq("OWN"));
        const own = (await tx((t) => identity.users.orderOwnerRefInTx(t, u.id))).refHistoryId;
        await expect(identity.customerRefForOrder(other.id, { refHistoryId: own })).rejects.toMatchObject({ reasonCode: "ORDER_REF_ANCHOR_INVALID" });
        await expect(identity.customerRefForOrder(u.id, { refHistoryId: own + 1_000_000 })).rejects.toMatchObject({ reasonCode: "ORDER_REF_ANCHOR_INVALID" });
        await expect(identity.customerRefForOrder(u.id, { refHistoryId: -1 })).rejects.toMatchObject({ reasonCode: "ORDER_REF_ANCHOR_INVALID" });
        await expect(identity.customerRefForOrder(u.id, { refHistoryId: 1.5 })).rejects.toMatchObject({ reasonCode: "ORDER_REF_ANCHOR_INVALID" });
        await expect(identity.customerRefForOrder(99_999_999, { refHistoryId: 0 })).rejects.toMatchObject({ reasonCode: "USER_NOT_FOUND" });
      });

      it("refHistoryIdAtInTx reproduces the timestamp rule, and answers null only when no anchor can", async () => {
        const { u, change } = await setup();
        const c0 = (await userRow(u.id)).customerRef!;
        const base = h.clock.now().getTime();
        h.clock.set(new Date(base + 10_000));
        await change(uniq("AT1"));
        h.clock.set(new Date(base + 20_000));
        await change(uniq("AT2"));
        for (const at of [base + 5_000, base + 10_000, base + 15_000, base + 30_000].map((x) => new Date(x))) {
          const anchorAt = await tx(async (t) => {
            await identity.users.orderOwnerRefInTx(t, u.id);
            return identity.users.refHistoryIdAtInTx(t, u.id, at);
          });
          expect(anchorAt).not.toBeNull();
          expect(await identity.customerRefForOrder(u.id, { refHistoryId: anchorAt })).toBe(await identity.admin.customerRefAt(u.id, at));
        }
        expect(await identity.admin.customerRefAt(u.id, new Date(base + 5_000))).toBe(c0);
        // Dates running backwards against ids (legacy/skewed data): reproduced through the row that set the ID...
        const skew = await makeUser();
        const s0 = (await userRow(skew.id)).customerRef!;
        await db.db.insert(customerRefHistory).values([
          { userId: skew.id, previousReference: s0, newReference: "SKEWA1", changedByUserId: null, reasonCode: "CORRECTION", changedAt: new Date("2026-12-08T10:00:00.000Z") },
          { userId: skew.id, previousReference: "SKEWA1", newReference: "SKEWA2", changedByUserId: null, reasonCode: "CORRECTION", changedAt: new Date("2026-12-08T09:00:00.000Z") },
        ]);
        const early = new Date("2026-12-08T08:00:00.000Z");
        const skewAnchor = await tx(async (t) => {
          await identity.users.orderOwnerRefInTx(t, skew.id);
          return identity.users.refHistoryIdAtInTx(t, skew.id, early);
        });
        expect(skewAnchor).toBeGreaterThan(0);
        expect(await identity.customerRefForOrder(skew.id, { refHistoryId: skewAnchor })).toBe(await identity.admin.customerRefAt(skew.id, early));
        // ...and null when no row set that ID.
        const amb = await makeUser();
        await db.db.insert(customerRefHistory).values([
          { userId: amb.id, previousReference: "AMBX0", newReference: "AMBX1", changedByUserId: null, reasonCode: "IMPORTED", changedAt: new Date("2026-12-08T10:00:00.000Z") },
          { userId: amb.id, previousReference: "AMBY0", newReference: "AMBY1", changedByUserId: null, reasonCode: "CORRECTION", changedAt: new Date("2026-12-08T09:00:00.000Z") },
        ]);
        expect(await tx(async (t) => identity.users.refHistoryIdAtInTx(t, amb.id, early))).toBeNull();
      });

      it("bulk conversion moves new orders only; purge answers an erased value in every branch", async () => {
        const { principal, u } = await setup();
        const legacyRef = uniq("BLK");
        await identity.admin.changeReference(principal, u.publicId, legacyRef, (await userRow(u.id)).version, "CORRECTION");
        const before = await tx((t) => identity.users.orderOwnerRefInTx(t, u.id));
        let cursor: string | null = null;
        for (let i = 0; i < 1000; i += 1) {
          const out = await identity.admin.standardiseReferencesRun(principal, { limit: 100, cursor });
          if (out.done) break;
          cursor = out.nextCursor;
        }
        const after = await tx((t) => identity.users.orderOwnerRefInTx(t, u.id));
        expect(after.customerRef).toMatch(/^RPCUS-SYNPERS-/);
        expect(await identity.customerRefForOrder(u.id, { refHistoryId: before.refHistoryId })).toBe(legacyRef);
        expect(await identity.customerRefForOrder(u.id, { refHistoryId: after.refHistoryId })).toBe(after.customerRef);

        const fresh = await makeUser(); // no history rows: anchor 0 with no rows
        const freshRef = (await userRow(fresh.id)).customerRef!;
        for (const [user, anchors] of [
          [u, [{ refHistoryId: before.refHistoryId }, { refHistoryId: 0 }, { refHistoryId: null, createdAt: h.clock.now() }]],
          [fresh, [{ refHistoryId: 0 }, { refHistoryId: null }]],
        ] as const) {
          await tx((t) => identity.eraseCustomerRefsInTx(t, user.id));
          await db.db.update(users).set({ purgedAt: h.clock.now(), statusReasonCode: "PURGED" }).where(eq(users.id, user.id));
          for (const a of anchors) {
            const v = await identity.customerRefForOrder(user.id, a);
            expect(v).toMatch(/^erased:[a-z2-7]{25}$/);
          }
        }
        expect(await identity.customerRefForOrder(fresh.id, { refHistoryId: 0 })).toBe(customerRefErasureToken(h.deps.crypto, freshRef));
        // An erased owner wins over a foreign anchor (tombstone first, no error).
        expect(await identity.customerRefForOrder(fresh.id, { refHistoryId: before.refHistoryId })).toMatch(/^erased:/);
        // A trashed / tombstoned owner cannot be anchored for a new order.
        await expect(tx((t) => identity.users.orderOwnerRefInTx(t, fresh.id))).rejects.toMatchObject({ reasonCode: "USER_NOT_FOUND" });
      });
    });

    describe("increment 16: standardiseReferences (convert all customers)", () => {
      const legacy = () => `LEG${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      async function setLegacy(principal: SessionPrincipal, userId: number, publicId: string): Promise<string> {
        const ref = legacy();
        await identity.admin.changeReference(principal, publicId, ref, (await userRow(userId)).version, "CORRECTION");
        return ref;
      }
      async function drain(principal: SessionPrincipal, limit = 100) {
        let cursor: string | null = null;
        let converted = 0;
        let failed = 0;
        for (let i = 0; i < 1000; i += 1) {
          const out = await identity.admin.standardiseReferencesRun(principal, { limit, cursor });
          converted += out.converted;
          failed += out.failed;
          if (out.done) return { converted, failed, remaining: out.remaining };
          cursor = out.nextCursor;
        }
        throw new Error("did not finish");
      }

      it("preview counts, batches with a cursor, skips standard and erased accounts, converts trashed/suspended; idempotent", async () => {
        const admin = await makeUser({ role: "admin" });
        const { principal } = await session(admin.email, { stepUp: true });
        await drain(principal); // earlier tests in this file leave some non-standard customers
        const base = await identity.admin.standardiseReferencesPreview(principal);
        expect(base.toConvert).toBe(0);
        const active = await makeUser();
        const suspended = await makeUser({ status: "suspended" });
        const pending = await makeUser({ status: "pending_activation" });
        const trashed = await makeUser();
        const purged = await makeUser();
        const standard = await makeUser(); // already RPCUS-SYNPERS-xxxxxxxx
        const old: Record<number, string> = {};
        for (const u of [active, suspended, pending, trashed, purged]) old[u.id] = await setLegacy(principal, u.id, u.publicId);
        // Real SQL regression: ordinary accounts have status_reason_code NULL.
        await db.db.update(users).set({ statusReasonCode: null }).where(eq(users.id, active.id));
        expect((await userRow(active.id)).statusReasonCode).toBeNull();
        await db.db.update(users).set({ trashedAt: h.clock.now() }).where(eq(users.id, trashed.id));
        await db.db.update(users).set({ purgedAt: h.clock.now(), statusReasonCode: "PURGED" }).where(eq(users.id, purged.id));
        const standardRef = (await userRow(standard.id)).customerRef;
        const preview = await identity.admin.standardiseReferencesPreview(principal);
        expect(preview.toConvert).toBe(4);
        expect(preview.skippedNoName).toBe(base.skippedNoName + 1);
        expect(preview.alreadyStandard).toBe(base.alreadyStandard + 1);
        h.audit.clear();
        const first = await identity.admin.standardiseReferencesRun(principal, { limit: 3, cursor: null });
        expect(first).toMatchObject({ converted: 3, failed: 0, remaining: 1, done: false });
        expect(first.nextCursor).toEqual(expect.any(String));
        const second = await identity.admin.standardiseReferencesRun(principal, { limit: 3, cursor: first.nextCursor });
        expect(second).toMatchObject({ converted: 1, failed: 0, remaining: 0, done: true, nextCursor: null });
        expect(first.converted + second.converted + first.failed + second.failed).toBe(preview.toConvert);
        for (const u of [active, suspended, pending, trashed]) {
          const row = await userRow(u.id);
          expect(row.customerRef).toMatch(/^RPCUS-SYNPERS-[0-9A-Z]{8}$/);
          expect(await identity.isCustomerRefAvailable(old[u.id]!)).toBe(false); // retired, reserved forever
          const hist = await db.db.select().from(customerRefHistory).where(eq(customerRefHistory.userId, u.id));
          expect(hist.filter((r) => r.reasonCode === "FORMAT_STANDARDISED")).toEqual([expect.objectContaining({ previousReference: old[u.id], newReference: row.customerRef })]);
        }
        expect((await userRow(purged.id)).customerRef).toBe(old[purged.id]);
        expect((await userRow(standard.id)).customerRef).toBe(standardRef);
        const changes = h.audit.named("admin.customer.reference_changed");
        expect(changes).toHaveLength(4);
        expect(changes.every((e) => e.reasonCode === "FORMAT_STANDARDISED")).toBe(true);
        expect(h.audit.named("admin.customer.references_standardised").map((e) => e.safeCounts)).toEqual([
          expect.objectContaining({ converted: 3, failed: 0, remaining: 1 }),
          expect.objectContaining({ converted: 1, failed: 0, remaining: 0 }),
        ]);
        expect(JSON.stringify(h.audit.events)).not.toMatch(/Synthetic|Person|RPCUS-|LEG/);
        // Idempotent: a second full run converts nothing.
        expect(await drain(principal)).toEqual({ converted: 0, failed: 0, remaining: 0 });
        expect((await identity.admin.standardiseReferencesPreview(principal)).toConvert).toBe(0);
      });

      it("LD-25-12: the SQL erased test (erasedSql) and isErasedUserRow agree on every timestamp/label combination", async () => {
        const now = h.clock.now();
        const combos: Array<{ purgedAt: Date | null; purgeStartedAt: Date | null; statusReasonCode: string | null }> = [];
        for (const purgedAt of [null, now]) for (const purgeStartedAt of [null, now]) for (const statusReasonCode of [null, "PURGED"]) combos.push({ purgedAt, purgeStartedAt, statusReasonCode });
        const made: Array<{ id: number; expected: boolean }> = [];
        for (const combo of combos) {
          const u = await makeUser();
          await db.db.update(users).set(combo).where(eq(users.id, u.id));
          const row = await userRow(u.id);
          made.push({ id: u.id, expected: isErasedUserRow(row) });
          // Structural only: a PURGED label without purge timestamps is live.
          expect(isErasedUserRow(row)).toBe(combo.purgedAt !== null || combo.purgeStartedAt !== null);
        }
        for (const { id, expected } of made) {
          const [r] = await db.db.select({ erased: erasedSql }).from(users).where(eq(users.id, id));
          expect(Number(r!.erased)).toBe(expected ? 1 : 0);
        }
        // Leave the DB clean for later drains: every row made here becomes a tombstone.
        for (const { id } of made) await db.db.update(users).set({ purgedAt: now }).where(eq(users.id, id));
      });

      it("erased means purge timestamps, not a reason label: purged and reset tombstones are skipped, a live customer labelled PURGED converts; the order display agrees (L-25i)", async () => {
        const admin = await makeUser({ role: "admin" });
        const { principal } = await session(admin.email, { stepUp: true });
        await drain(principal);
        const purged = await makeUser();
        const reset = await makeUser();
        const mislabelled = await makeUser();
        const old: Record<number, string> = {};
        for (const u of [purged, reset, mislabelled]) old[u.id] = await setLegacy(principal, u.id, u.publicId);
        const now = h.clock.now();
        // An ordinary purged account (as tombstoneColumns writes it), a factory-reset tombstone (the shared runner
        // function) and a live customer whose reason code was set to PURGED directly (no purge timestamps).
        await db.db.update(users).set({ purgedAt: now, statusReasonCode: "PURGED" }).where(eq(users.id, purged.id));
        await db.db.update(users).set(factoryResetTombstoneColumns(h.deps.crypto, reset.publicId, now)).where(eq(users.id, reset.id));
        await db.db.update(users).set({ status: "suspended", statusReasonCode: "PURGED" }).where(eq(users.id, mislabelled.id));
        const purgedBefore = await userRow(purged.id);
        const resetBefore = await userRow(reset.id);

        const preview = await identity.admin.standardiseReferencesPreview(principal);
        expect(preview.toConvert).toBe(1);
        expect(await drain(principal)).toEqual({ converted: 1, failed: 0, remaining: 0 });

        // Skipped exactly as before: no reference change, no history row, no version bump.
        for (const [u, before] of [[purged, purgedBefore], [reset, resetBefore]] as const) {
          expect(await userRow(u.id)).toMatchObject({ customerRef: before.customerRef, version: before.version });
          const hist = await db.db.select().from(customerRefHistory).where(eq(customerRefHistory.userId, u.id));
          expect(hist.filter((r) => r.reasonCode === "FORMAT_STANDARDISED")).toEqual([]);
        }
        // Converted: the mislabelled live customer is not erased.
        const converted = (await userRow(mislabelled.id)).customerRef!;
        expect(converted).toMatch(/^RPCUS-SYNPERS-[0-9A-Z]{8}$/);
        const hist = await db.db.select().from(customerRefHistory).where(eq(customerRefHistory.userId, mislabelled.id));
        expect(hist.filter((r) => r.reasonCode === "FORMAT_STANDARDISED")).toEqual([expect.objectContaining({ previousReference: old[mislabelled.id], newReference: converted })]);

        // The erased-orders display (orderRef isErased) agrees: erased label for both tombstones, plain ID for the live one.
        const at = h.clock.now();
        expect(await identity.customerRefForOrder(purged.id, { createdAt: at })).toMatch(/^erased:/);
        expect(await identity.customerRefForOrder(reset.id, { createdAt: at })).toMatch(/^erased:/);
        expect(await identity.customerRefForOrder(mislabelled.id, { createdAt: at })).toBe(converted);
        await db.db.update(users).set({ purgedAt: now }).where(eq(users.id, mislabelled.id)); // leave the DB clean for later drains
      });

      it("a failing customer is counted, the others convert, and the cursor moves past it", async () => {
        const admin = await makeUser({ role: "admin" });
        const { principal } = await session(admin.email, { stepUp: true });
        await drain(principal);
        const bad = await makeUser();
        const goodA = await makeUser();
        const goodB = await makeUser();
        for (const u of [bad, goodA, goodB]) await setLegacy(principal, u.id, u.publicId);
        // Undecryptable stored name ⇒ that conversion throws inside its own transaction.
        await db.db.update(users).set({ firstNameEnc: "corrupt", lastNameEnc: "corrupt" }).where(eq(users.id, bad.id));
        const one = await identity.admin.standardiseReferencesRun(principal, { limit: 1, cursor: null });
        expect(one).toMatchObject({ converted: 0, failed: 1, remaining: 3, done: false });
        const rest = await identity.admin.standardiseReferencesRun(principal, { limit: 10, cursor: one.nextCursor });
        expect(rest).toMatchObject({ converted: 2, failed: 0, remaining: 1, done: true });
        expect((await userRow(goodA.id)).customerRef).toMatch(/^RPCUS-SYNPERS-/);
        expect((await userRow(bad.id)).customerRef).toMatch(/^LEG/);
        await db.db.update(users).set({ purgedAt: h.clock.now(), statusReasonCode: "PURGED" }).where(eq(users.id, bad.id)); // leave the DB clean
      });

      it("permissions: read + reference capabilities; run needs step-up, preview does not; strict input; one run at a time", async () => {
        const admin = await makeUser({ role: "admin" });
        const staff = await makeUser({ role: "staff" });
        const customer = await makeUser();
        const s = await session(staff.email, { stepUp: true });
        await rejects(identity.admin.standardiseReferencesPreview(s.principal), "CAPABILITY_NOT_GRANTED");
        await rejects(identity.admin.standardiseReferencesRun(s.principal, { limit: 5 }), "CAPABILITY_NOT_GRANTED");
        const c = await session(customer.email, { stepUp: true });
        await rejects(identity.admin.standardiseReferencesRun(c.principal, { limit: 5 }), "CAPABILITY_NOT_GRANTED");
        const noStepUp = await session(admin.email);
        await expect(identity.admin.standardiseReferencesPreview(noStepUp.principal)).resolves.toMatchObject({ toConvert: expect.any(Number) });
        await rejects(identity.admin.standardiseReferencesRun(noStepUp.principal, { limit: 5 }), "STEP_UP_REQUIRED");
        const { principal } = await session(admin.email, { stepUp: true });
        const caller = (p: SessionPrincipal) =>
          createCallerFactory(identityRouter)({ services: h.services, session: p, request: newRequestContext("test"), transport: { issue() {}, clear() {} } } as never);
        await expect(caller(principal).admin.customers.standardiseReferences.run({ confirm: "YES" } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(caller(principal).admin.customers.standardiseReferences.run({ confirm: "CONVERT", limit: 101 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(caller(s.principal).admin.customers.standardiseReferences.preview()).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(caller(principal).admin.customers.standardiseReferences.run({ confirm: "CONVERT" })).resolves.toMatchObject({ failed: 0, done: true });
        // Two administrators at once: one runs, the other gets a clear conflict; nothing is converted twice.
        await drain(principal);
        const admin2 = await makeUser({ role: "admin" });
        const p2 = (await session(admin2.email, { stepUp: true })).principal;
        const targets = [await makeUser(), await makeUser(), await makeUser()];
        for (const u of targets) await setLegacy(principal, u.id, u.publicId);
        const results = await Promise.allSettled([
          identity.admin.standardiseReferencesRun(principal, { limit: 50 }),
          identity.admin.standardiseReferencesRun(p2, { limit: 50 }),
        ]);
        const ok = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof identity.admin.standardiseReferencesRun>>> => r.status === "fulfilled");
        const busy = results.filter((r) => r.status === "rejected").map((r) => ((r as PromiseRejectedResult).reason as DomainError).reasonCode);
        expect(busy.every((code) => code === "STANDARDISE_BUSY")).toBe(true);
        expect(ok.reduce((n, r) => n + r.value.converted, 0)).toBe(3);
        expect(ok.reduce((n, r) => n + r.value.failed, 0)).toBe(0);
        for (const u of targets) {
          const hist = await db.db.select().from(customerRefHistory).where(eq(customerRefHistory.userId, u.id));
          expect(hist.filter((r) => r.reasonCode === "FORMAT_STANDARDISED")).toHaveLength(1);
        }
      });

      it("same administrator: a single change during a bulk run neither deadlocks nor fails a row (canonical lock order)", async () => {
        const admin = await makeUser({ role: "admin" });
        const { principal } = await session(admin.email, { stepUp: true });
        await drain(principal);
        const targets: Array<{ id: number; publicId: string }> = [];
        for (let i = 0; i < 6; i += 1) targets.push(await makeUser());
        for (const u of targets) await setLegacy(principal, u.id, u.publicId);
        const single = targets[2]!;
        const [bulk, manual] = await Promise.allSettled([
          identity.admin.standardiseReferencesRun(principal, { limit: 50 }),
          (async () => identity.admin.changeReference(principal, single.publicId, legacy(), (await userRow(single.id)).version, "CORRECTION"))(),
        ]);
        expect(bulk.status).toBe("fulfilled");
        expect((bulk as PromiseFulfilledResult<{ failed: number }>).value.failed).toBe(0);
        // The manual change either won (then the bulk run converted it afterwards or skipped it) or lost on version.
        if (manual.status === "rejected") expect((manual.reason as DomainError).reasonCode).toBe("STALE_VERSION");
        await drain(principal);
        for (const u of targets) expect((await userRow(u.id)).customerRef).toMatch(/^RPCUS-SYNPERS-/);
      });

      it("overlapping runs from two server processes (no shared guard) never double-convert or fail", async () => {
        const admin = await makeUser({ role: "admin" });
        const admin2 = await makeUser({ role: "admin" });
        const { principal } = await session(admin.email, { stepUp: true });
        const p2 = (await session(admin2.email, { stepUp: true })).principal;
        await drain(principal);
        const targets: Array<{ id: number; publicId: string }> = [];
        for (let i = 0; i < 8; i += 1) targets.push(await makeUser());
        for (const u of targets) await setLegacy(principal, u.id, u.publicId);
        // A second process: its own harness, module and in-memory guard, same database.
        const h2 = createTestDeps({ db: db.db });
        h2.clock.set(h.clock.now());
        h2.services.assurance = h.services.assurance;
        const other = createIdentityModule(h2.deps);
        h2.services.identity = other;
        const [a, b] = await Promise.all([
          identity.admin.standardiseReferencesRun(principal, { limit: 50 }),
          other.admin.standardiseReferencesRun(p2, { limit: 50 }),
        ]);
        expect(a.failed + b.failed).toBe(0);
        expect(a.converted + b.converted).toBe(8);
        for (const u of targets) {
          const hist = await db.db.select().from(customerRefHistory).where(eq(customerRefHistory.userId, u.id));
          expect(hist.filter((r) => r.reasonCode === "FORMAT_STANDARDISED")).toHaveLength(1);
        }
      });

      it("runs the whole conversion (and suggest/preview) with a database pool of ONE connection", async () => {
        const { default: mysql } = await import("mysql2/promise");
        const { drizzle } = await import("drizzle-orm/mysql2");
        const pool1 = mysql.createPool({ uri: db.url, connectionLimit: 1, timezone: "Z", supportBigNumbers: true, charset: "utf8mb4" });
        try {
          build({}, drizzle(pool1, { mode: "default" }) as unknown as TestDb["db"]);
          const admin = await makeUser({ role: "admin" });
          const { principal } = await session(admin.email, { stepUp: true });
          const u = await makeUser();
          await setLegacy(principal, u.id, u.publicId);
          const timed = <T,>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("pool starvation")), 15_000))]);
          await timed(identity.admin.standardiseReferencesPreview(principal));
          await timed(identity.admin.suggestReference(principal, u.publicId));
          const out = await timed(drain(principal));
          expect(out.failed).toBe(0);
          expect((await userRow(u.id)).customerRef).toMatch(/^RPCUS-SYNPERS-/);
        } finally {
          await pool1.end();
          build();
        }
      }, 60_000);

      it("customerRefAt and isCustomerRefOwnedBy follow the history", async () => {
        const admin = await makeUser({ role: "admin" });
        const { principal } = await session(admin.email, { stepUp: true });
        const u = await makeUser();
        const t0 = h.clock.now();
        const original = (await userRow(u.id)).customerRef!;
        expect(await identity.customerRefAt(u.id, t0)).toBe(original); // no history yet → current
        h.clock.advance(1000);
        const ref1 = await setLegacy(principal, u.id, u.publicId);
        const t1 = h.clock.now();
        h.clock.advance(1000);
        await drain(principal);
        const ref2 = (await userRow(u.id)).customerRef!;
        expect(await identity.customerRefAt(u.id, new Date(t0.getTime() - 1))).toBe(original);
        expect(await identity.customerRefAt(u.id, t1)).toBe(ref1);
        expect(await identity.customerRefAt(u.id, h.clock.now())).toBe(ref2);
        for (const ref of [original, ref1, ref2]) expect(await identity.isCustomerRefOwnedBy(u.id, ref)).toBe(true);
        expect(await identity.isCustomerRefOwnedBy(admin.id, ref1)).toBe(false);
      });
    });

    it("audit failure ⇒ no status change, no session revocation", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const cs = await session(customer.email);
      const { principal } = await session(admin.email, { stepUp: true });
      h.audit.failRecords = true;
      await expect(identity.admin.setCustomerStatus(principal, customer.publicId, "suspended", "POLICY_VIOLATION")).rejects.toThrow();
      h.audit.failRecords = false;
      expect((await userRow(customer.id)).status).toBe("active");
      expect(await identity.sessionResolver.resolve({ token: cs.token, transport: "cookie" })).not.toBeNull();
    });

    it("search: exact e-mail via blind index, reference prefix, name prefix; cursor pagination", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const { principal } = await session(admin.email);
      const byEmail = await identity.searchCustomers(principal, { query: customer.email });
      expect(byEmail.items.map((i) => i.publicId)).toEqual([customer.publicId]);
      const byName = await identity.searchCustomers(principal, { query: "Synth" });
      expect(byName.items.length).toBeGreaterThan(0);
      const page = await identity.searchCustomers(principal, { limit: 1 });
      expect(page.items).toHaveLength(1);
      expect(page.nextCursor).not.toBeNull();
      const next = await identity.searchCustomers(principal, { limit: 1, cursor: page.nextCursor! });
      expect(next.items[0]?.publicId).not.toBe(page.items[0]?.publicId);
      expect(h.audit.named("admin.customer.searched").length).toBeGreaterThan(0);
      expect(h.audit.notes.some((n) => n.eventName === "admin.customer.searched")).toBe(false);
    });

    it("admin PII reads are durable and fail closed (I-4)", async () => {
      const customer = await makeUser();
      const admin = await makeUser({ role: "admin" });
      const { principal } = await session(admin.email, { stepUp: true });
      await identity.admin.getCustomer(principal, customer.publicId);
      expect(h.audit.named("admin.customer.viewed")[0]?.resource).toEqual({ type: "user", publicId: customer.publicId });
      h.audit.failRecords = true;
      await expect(identity.admin.getCustomer(principal, customer.publicId)).rejects.toThrow();
      await expect(identity.searchCustomers(principal, {})).rejects.toThrow();
      h.audit.failRecords = false;
    });
  });

  describe("getUsersByIds (batch read port)", () => {
    it("resolves a page of users in one query with decrypted name/e-mail and customer reference; caps the batch", async () => {
      const a = await makeUser();
      const b = await makeUser({ role: "staff" });
      const map = await identity.getUsersByIds([a.id, b.id, a.id, 987_654_321]);
      expect([...map.keys()].sort()).toEqual([a.id, b.id].sort());
      expect(map.get(a.id)).toMatchObject({ publicId: a.publicId, email: a.email, name: expect.stringMatching(/^Synthetic Person/), role: "customer" });
      expect(map.get(a.id)!.customerRef).toMatch(/^RPCUS-/);
      expect((await identity.getUsersByIds([])).size).toBe(0);
      await expect(identity.getUsersByIds(Array.from({ length: 501 }, (_, i) => i + 1))).rejects.toThrow(/at most 500/);
    });

    it("findCustomerIds: e-mail exact, reference prefix, name prefix; customers only; empty query ⇒ none", async () => {
      const c = await makeUser();
      const staff = await makeUser({ role: "staff" });
      const ref = (await identity.getUsersByIds([c.id])).get(c.id)!.customerRef!;
      expect(await identity.findCustomerIds(c.email)).toEqual([c.id]);
      expect(await identity.findCustomerIds(staff.email)).toEqual([]);
      expect(await identity.findCustomerIds(ref.toLowerCase())).toContain(c.id);
      const name = (await identity.getUsersByIds([c.id])).get(c.id)!.name;
      expect(await identity.findCustomerIds(name.split(" ")[0]!.toLowerCase())).toContain(c.id);
      expect(await identity.findCustomerIds("   ")).toEqual([]);
      expect(await identity.findCustomerIds("zz-nobody-matches")).toEqual([]);
    });
  });

  describe("provisionLocalAccount (ops scripts)", () => {
    const provision = (role: "admin" | "customer", reason: "bootstrap_admin" | "demo_seed", email = `ops${++seq}.${Date.now()}@example.test`) =>
      db.db.transaction((tx) => identity.provisionLocalAccount({ email, name: "Ops Person", role, password: PW, mustChangePassword: true }, { tx: tx as Tx, reason }));

    it("bootstrap creates an active verified admin (mustChange, no MFA ⇒ first sign-in forces enrolment), audited as system", async () => {
      await db.db.update(users).set({ status: "deactivated" }).where(eq(users.role, "admin"));
      const email = `boot${Date.now()}@example.test`;
      const created = await provision("admin", "bootstrap_admin", email);
      const row = await userRow(created.userId);
      expect(row).toMatchObject({ role: "admin", status: "active", mustChangePassword: true, authSource: "local" });
      expect(row.emailVerifiedAt).not.toBeNull();
      expect(h.audit.named("identity.account.provisioned")[0]).toMatchObject({ actor: { role: "system" }, attributes: { reason: "bootstrap_admin", role: "admin" } });
      expect(JSON.stringify(h.audit.events)).not.toContain(email);
      const signed = await identity.auth.signIn({ email, password: PW }, {});
      expect(signed.nextStep).toBe("enroll_mfa");
    });

    /** Increment 25: an open factory reset run (state `running` holds the gate whatever the clock says, B6.1). */
    const openRun = async () => {
      const at = new Date("2026-12-22T10:00:00.000Z");
      await db.db.insert(factoryResetRuns).values({
        publicId: ulid(), state: "running", optionsJson: JSON.stringify({ staff: false, backups: false, configuration: false }),
        fingerprint: "0".repeat(64), previewTokenHash: ulid().padEnd(64, "0"), actorUserId: 1, actorSessionId: ulid(),
        acknowledgementsJson: "[]", confirmedAt: at, windowEndsAt: at, startDeadline: at, countsJson: "{}",
        notRemovedJson: "{}", evidenceState: "pending", evidenceJson: "{}", manifestVersion: MANIFEST_VERSION, activeSlot: 1,
      });
    };
    const countUsers = async () => (await db.db.select({ id: users.id }).from(users)).length;

    it("create-admin refuses FACTORY_RESET_IN_PROGRESS while a factory reset run is open, even with no active administrator; nothing is written (A3, A5.5)", async () => {
      await db.db.update(users).set({ status: "deactivated" }).where(eq(users.role, "admin"));
      await openRun();
      try {
        const before = await countUsers();
        h.audit.events.length = 0;
        await rejects(provision("admin", "bootstrap_admin"), "FACTORY_RESET_IN_PROGRESS");
        build({ deploymentProfile: "preview" });
        await rejects(provision("customer", "demo_seed"), "FACTORY_RESET_IN_PROGRESS");
        expect(await countUsers()).toBe(before);
        expect(h.audit.named("identity.account.provisioned")).toEqual([]);
      } finally {
        await db.pool.query("DELETE FROM `factory_reset_runs`");
      }
      // Released (no open run): the same bootstrap now succeeds.
      const created = await provision("admin", "bootstrap_admin");
      expect((await userRow(created.userId)).role).toBe("admin");
    });

    it("create-admin fails closed when the factory reset run state cannot be read (A3)", async () => {
      await db.db.update(users).set({ status: "deactivated" }).where(eq(users.role, "admin"));
      const before = await countUsers();
      await db.pool.query("RENAME TABLE `factory_reset_runs` TO `factory_reset_runs_unreadable`");
      try {
        const error = await provision("admin", "bootstrap_admin").then(() => null, (e: unknown) => e);
        expect(error).not.toBeNull();
        // N-25l: the refusal is the unreadable run state itself, not some later check (ADMIN_EXISTS or any other domain refusal).
        expect(error instanceof DomainError ? error.reasonCode : "NOT_A_DOMAIN_ERROR").toBe("NOT_A_DOMAIN_ERROR");
        expect(String((error as Error).message) + String((error as { cause?: unknown }).cause ?? "")).toMatch(/factory_reset_runs/);
        expect(await countUsers()).toBe(before);
      } finally {
        await db.pool.query("RENAME TABLE `factory_reset_runs_unreadable` TO `factory_reset_runs`");
      }
    });

    it("bootstrap refuses when an active administrator exists (ADMIN_EXISTS)", async () => {
      await makeUser({ role: "admin" });
      await rejects(provision("admin", "bootstrap_admin"), "ADMIN_EXISTS");
    });

    it("two concurrent bootstraps on an empty install: exactly one succeeds", async () => {
      await db.db.update(users).set({ status: "deactivated" }).where(eq(users.role, "admin"));
      const results = await Promise.allSettled([provision("admin", "bootstrap_admin"), provision("admin", "bootstrap_admin")]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const loser = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect((loser.reason as DomainError).reasonCode).toBe("ADMIN_EXISTS");
    });

    it("demo_seed is refused in production and allowed elsewhere; policy and duplicates still apply", async () => {
      build({ deploymentProfile: "production" });
      await rejects(provision("customer", "demo_seed"), "DEMO_SEED_FORBIDDEN");
      build({ deploymentProfile: "preview" });
      const email = `seed${Date.now()}@example.test`;
      const created = await provision("customer", "demo_seed", email);
      expect(created.customerRef).toMatch(/^RPCUS-/);
      await rejects(provision("customer", "demo_seed", email), "EMAIL_IN_USE");
      await rejects(
        db.db.transaction((tx) => identity.provisionLocalAccount({ email: "w@example.test", name: "W", role: "customer", password: "short", mustChangePassword: false }, { tx: tx as Tx, reason: "demo_seed" })),
        "PASSWORD_TOO_SHORT",
      );
    });

    it("audit failure ⇒ no account", async () => {
      build({ deploymentProfile: "preview" });
      const email = `seedaf${Date.now()}@example.test`;
      h.audit.failRecords = true;
      await expect(provision("customer", "demo_seed", email)).rejects.toThrow();
      h.audit.failRecords = false;
      expect(await identity.findUserIdByEmail(email)).toBeNull();
    });
  });

  describe("sessions.principalForJob (background jobs)", () => {
    it("re-hydrates the full live principal, which passes assertCurrent, without touching lastSeenAt", async () => {
      const user = await makeUser({ role: "staff" });
      const { principal } = await session(user.email, { stepUp: true });
      const before = (await db.db.select().from(userSessions).where(eq(userSessions.publicId, principal.sessionId)))[0]!;
      h.clock.advance(2 * 60_000);
      const job = await identity.sessions.principalForJob(principal.sessionId, user.id);
      expect(job).toEqual({ ...principal, state: "full", pendingSteps: [] });
      const inTx = await db.db.transaction(async (tx) => {
        const p = await identity.sessions.principalForJob(principal.sessionId, user.id, { tx: tx as Tx });
        return identity.sessions.assertCurrent(p, tx as Tx);
      });
      expect(inTx).toMatchObject({ pendingSteps: [], role: "staff" });
      const after = (await db.db.select().from(userSessions).where(eq(userSessions.publicId, principal.sessionId)))[0]!;
      expect(after.lastSeenAt).toEqual(before.lastSeenAt);
      expect(JSON.stringify(h.audit.events)).not.toContain(job.csrfSecret);
    });

    it("refuses another user, unknown, revoked, idle-expired and inactive sessions", async () => {
      const user = await makeUser();
      const other = await makeUser();
      const { principal } = await session(user.email);
      await rejects(identity.sessions.principalForJob(principal.sessionId, other.id), "SESSION_NOT_CURRENT");
      await rejects(identity.sessions.principalForJob("no-such-session", user.id), "SESSION_NOT_CURRENT");
      await db.db.update(users).set({ status: "suspended" }).where(eq(users.id, user.id));
      await rejects(identity.sessions.principalForJob(principal.sessionId, user.id), "SESSION_NOT_CURRENT");
      await db.db.update(users).set({ status: "active" }).where(eq(users.id, user.id));
      h.clock.advance(31 * 60_000);
      await rejects(identity.sessions.principalForJob(principal.sessionId, user.id), "SESSION_NOT_CURRENT");
      const fresh = (await session(user.email)).principal;
      await identity.sessions.revoke(fresh.sessionId, "test");
      await rejects(identity.sessions.principalForJob(fresh.sessionId, user.id), "SESSION_NOT_CURRENT");
    });

    it("refuses a session with pending account steps", async () => {
      const user = await makeUser();
      const { principal } = await session(user.email);
      await db.db.update(users).set({ mustChangePassword: true }).where(eq(users.id, user.id));
      await rejects(identity.sessions.principalForJob(principal.sessionId, user.id), "ACCOUNT_STEP_PENDING");
    });
  });

  describe("ops sessions (demo seeder)", () => {
    const seed = (email = `seedops${++seq}.${Date.now()}@example.test`) =>
      db.db.transaction((tx) => identity.provisionLocalAccount({ email, name: "Seed Person", role: "customer", password: PW, mustChangePassword: false }, { tx: tx as Tx, reason: "demo_seed" }));

    it("opens a short-lived FULL principal for a demo_seed account that passes assertCurrent, audited in tx", async () => {
      build({ deploymentProfile: "preview" });
      const created = await seed();
      h.audit.clear();
      const principal = await identity.sessions.openOpsSession(created.userId, { reason: "demo_seed" });
      expect(principal).toMatchObject({ userId: created.userId, state: "full", pendingSteps: [], role: "customer" });
      expect(h.audit.named("identity.session.ops_opened")[0]).toMatchObject({ actor: { role: "system" }, attributes: { reason: "demo_seed", ttl_seconds: 600 } });
      expect(h.audit.recordedInTx).toEqual([true]);
      const current = await db.db.transaction((tx) => identity.sessions.assertCurrent(principal, tx as Tx));
      expect(current.pendingSteps).toEqual([]);
      const row = (await db.db.select().from(userSessions).where(eq(userSessions.publicId, principal.sessionId)))[0]!;
      expect(row.absoluteExpiresAt.getTime() - h.clock.now().getTime()).toBe(600_000);
      // The human still enrols MFA at first sign-in: the waiver applies to the ops session only.
      expect((await identity.auth.signIn({ email: (await identity.getUser(created.userId))!.email, password: PW }, {})).nextStep).toBe("enroll_mfa");
      await identity.sessions.revoke(principal.sessionId, "demo_seed_complete");
      await expect(db.db.transaction((tx) => identity.sessions.assertCurrent(principal, tx as Tx))).rejects.toThrow();
    });

    it("is refused in production, for non-seed accounts, and can never be resolved over HTTP", async () => {
      build({ deploymentProfile: "preview" });
      const created = await seed();
      const ordinary = await makeUser({ mfa: false });
      await rejects(identity.sessions.openOpsSession(ordinary.id, { reason: "demo_seed" }), "OPS_SESSION_FORBIDDEN");
      const principal = await identity.sessions.openOpsSession(created.userId, { reason: "demo_seed" });
      const row = (await db.db.select().from(userSessions).where(eq(userSessions.publicId, principal.sessionId)))[0]!;
      expect(row.deviceSummary).toBe("ops:demo_seed");
      build({ deploymentProfile: "production" });
      await rejects(identity.sessions.openOpsSession(created.userId, { reason: "demo_seed" }), "OPS_SESSION_FORBIDDEN");
      // An ops row that survives into a production process is not current there either.
      await expect(db.db.transaction((tx) => identity.sessions.assertCurrent(principal, tx as Tx))).rejects.toThrow();
    });
  });

  /* ------------------------------------------------------------------ increment 06 (D7, D13) */

  describe("sign-in signals (D7)", () => {
    type Signal = { ip: unknown; accountRef?: string; kind: string; outcome: string; correlationId: string; at: Date };
    let signals: Signal[];
    let failPort = false;
    beforeEach(() => {
      signals = [];
      failPort = false;
      (h.services as unknown as { protection: unknown }).protection = {
        recordSignInSignal: async (s: Signal) => {
          if (failPort) throw new Error("protection down");
          signals.push(s);
        },
      };
    });

    it("publishes password failure/success with a blind account ref and never the e-mail", async () => {
      const user = await makeUser();
      await rejects(identity.auth.signIn({ email: user.email, password: PW2 }, {}), "BAD_CREDENTIALS");
      await rejects(identity.auth.signIn({ email: `ghost${seq}@example.test`, password: PW }, {}), "BAD_CREDENTIALS");
      await identity.auth.signIn({ email: user.email, password: PW }, {});
      expect(signals.map((x) => `${x.kind}:${x.outcome}`)).toEqual(["password:failure", "password:failure", "password:success"]);
      const ref = identity.signInSignals.accountRefForEmail(user.email);
      expect(ref).toBeTruthy();
      expect(signals[0]!.accountRef).toBe(ref);
      expect(signals[2]!.accountRef).toBe(ref);
      expect(signals[1]!.accountRef).toBeTruthy(); // unknown accounts are counted too
      expect(signals[1]!.accountRef).not.toBe(ref);
      expect(JSON.stringify(signals)).not.toContain("@example.test");
      expect(await identity.signInSignals.accountRefForUser(user.id)).toBe(ref);
      // Audit correlation attributes.
      const failed = h.audit.named("auth.login.failed");
      expect(failed.length).toBeGreaterThan(0);
      for (const e of failed) {
        expect(e.attributes?.step).toBe("password");
        expect(e.attributes?.account_ref).toBeTruthy();
      }
      expect(h.audit.named("auth.login.succeeded")[0]!.attributes?.account_ref).toBe(ref);
    });

    it("a failing protection port never changes the sign-in result", async () => {
      const user = await makeUser();
      failPort = true;
      await rejects(identity.auth.signIn({ email: user.email, password: PW2 }, {}), "BAD_CREDENTIALS");
      const ok = await identity.auth.signIn({ email: user.email, password: PW }, {});
      expect(ok.sessionId).toBeTruthy();
    });

    it("publishes password_reset failure on a bad link and success on redemption; change-password failure", async () => {
      const user = await makeUser();
      await rejects(identity.auth.resetPassword({ token: "x".repeat(43), password: PW2 }), "LINK_INVALID");
      await identity.auth.requestPasswordReset({ email: user.email });
      await h.jobs.runAll(PASSWORD_RESET_JOB);
      const link = tokenFromMail(h.mailer.last("auth.password_reset")!.vars.link);
      await identity.auth.resetPassword({ token: link, password: PW2 });
      const ref = identity.signInSignals.accountRefForEmail(user.email);
      const resets = signals.filter((x) => x.kind === "password_reset");
      expect(resets.map((x) => x.outcome)).toEqual(["failure", "success"]);
      expect(resets[1]!.accountRef).toBe(ref);
      expect(h.audit.named("auth.password.reset_completed")[0]!.attributes?.step).toBe("password_reset");

      const other = await makeUser();
      const { principal } = await session(other.email);
      signals = [];
      await rejects(identity.auth.changePassword(principal, { currentPassword: PW2, newPassword: PW2 }), "CURRENT_PASSWORD_INCORRECT");
      expect(signals.map((x) => `${x.kind}:${x.outcome}`)).toEqual(["password:failure"]);
    });

    it("publish() by user id never throws, even for unknown users or a failing port", async () => {
      failPort = true;
      await expect(identity.signInSignals.publish({ kind: "mfa", outcome: "failure", userId: 999_999_999 })).resolves.toBeUndefined();
      failPort = false;
      await identity.signInSignals.publish({ kind: "passkey", outcome: "success", userId: 999_999_999 });
      expect(signals).toHaveLength(1);
      expect(signals[0]!.accountRef).toBeUndefined();
    });
  });

  describe("profile name change (D11)", () => {
    it("is audited in the transaction with a flag only, never the name", async () => {
      const user = await makeUser();
      const { principal } = await session(user.email);
      h.audit.clear();
      await identity.admin.updateOwnProfile(principal, { nameParts: partsOf("Renamed Synthetic Person") });
      const [event] = h.audit.named("identity.profile.updated");
      expect(event?.attributes).toEqual({ name_changed: true });
      expect(JSON.stringify(event)).not.toContain("Renamed");
      expect((await identity.getUser(user.id))?.name).toBe("Renamed Person");
    });
  });

  describe("endSessionsForUser (D13)", () => {
    it("ends every session, audits with the reason and validates input", async () => {
      const user = await makeUser();
      const a = await session(user.email);
      const b = await session(user.email);
      await db.db.transaction((tx) => identity.endSessionsForUser(user.id, "policy_declined", { tx: tx as Tx }));
      for (const t of [a.token, b.token]) expect(await identity.sessionResolver.resolve({ token: t, transport: "cookie" })).toBeNull();
      const [event] = h.audit.named("auth.session.revoked_all");
      expect(event?.reasonCode).toBe("POLICY_DECLINED");
      expect(event?.attributes?.source).toBe("policy_enforcement");
      await rejects(identity.endSessionsForUser(user.id, "Bad Reason!"), "REASON_INVALID");
      await rejects(identity.endSessionsForUser(999_999_999, "policy_deadline"), "USER_NOT_FOUND");
    });
  });

  describe("accept_policy step (D13)", () => {
    function enforce(fn: (userId: number, role: string) => Promise<boolean>) {
      (h.services as unknown as { compliance: unknown }).compliance = { policyEnforcement: { requiresRemediation: fn } };
    }

    it("a user with a required policy gets accept_policy as the next step; none when not required", async () => {
      const user = await makeUser();
      enforce(async (id) => id === user.id);
      const signed = await identity.auth.signIn({ email: user.email, password: PW }, {});
      expect(signed.nextStep).toBe("mfa_challenge");
      const issued = await identity.sessions.markMfaVerified(signed.sessionId, { proof: "strong" });
      const principal = await identity.sessionResolver.resolve({ token: issued.token, transport: "cookie" });
      expect(principal?.pendingSteps).toEqual(["accept_policy"]);
      enforce(async () => false);
      const again = await identity.sessionResolver.resolve({ token: issued.token, transport: "cookie" });
      expect(again?.pendingSteps ?? []).toEqual([]);
    });

    it("an existing full session past the deadline is held to accept_policy before any sweeper runs: protected calls refused, full again only after acceptance", async () => {
      const user = await makeUser();
      const { token } = await session(user.email); // full session opened before the policy became overdue
      let accepted = false;
      enforce(async (id) => id === user.id && !accepted);
      const held = await identity.sessionResolver.resolve({ token, transport: "cookie" });
      expect(held?.state).toBe("remediation");
      expect(held?.pendingSteps).toEqual(["accept_policy"]);
      const callerFor = (p: SessionPrincipal) =>
        createCallerFactory(identityRouter)({ services: h.services, session: p, request: newRequestContext("test"), transport: { issue() {}, clear() {} } } as never);
      await expect(callerFor(held!).profile.update({ firstName: "Blocked", lastName: "Change" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(callerFor(held!).sessions.list()).rejects.toThrow();
      accepted = true; // compliance records the acceptance
      const restored = await identity.sessionResolver.resolve({ token, transport: "cookie" });
      expect(restored?.state).toBe("full");
      await expect(callerFor(restored!).sessions.list()).resolves.toBeTruthy();
    });

    it("fails closed when compliance is mounted without the enforcement port (wiring regression)", async () => {
      const user = await makeUser();
      const { token } = await session(user.email);
      (h.services as unknown as { compliance: unknown }).compliance = {};
      const principal = await identity.sessionResolver.resolve({ token, transport: "cookie" }).catch(() => null);
      expect(principal === null || principal.state !== "full").toBe(true);
    });

    it("fails closed when the enforcement port throws", async () => {
      const user = await makeUser();
      const { token } = await session(user.email);
      enforce(async () => Promise.reject(new Error("db down")));
      const principal = await identity.sessionResolver.resolve({ token, transport: "cookie" }).catch(() => null);
      expect(principal === null || principal.pendingSteps.length > 0).toBe(true);
    });
  });

  describe("complete_onboarding step (increment 12, D2)", () => {
    type Port = { requiresOnboarding: (userId: number, role: string, tx?: unknown, opts?: { userCreatedAt?: Date }) => Promise<boolean>; hasPreMfaIntro: (userId: number) => Promise<boolean> };
    const calls: Array<{ userId: number; role: string; userCreatedAt: Date | undefined }> = [];
    function onboard(requires: (userId: number) => Promise<boolean> | boolean, preMfa: (userId: number) => Promise<boolean> | boolean = () => false) {
      calls.length = 0;
      const port: Port = {
        async requiresOnboarding(userId, role, _tx, opts) {
          calls.push({ userId, role, userCreatedAt: opts?.userCreatedAt });
          return requires(userId);
        },
        async hasPreMfaIntro(userId) {
          return preMfa(userId);
        },
      };
      (h.services as unknown as { onboarding: unknown }).onboarding = { port };
    }
    const callerFor = (p: SessionPrincipal) =>
      createCallerFactory(identityRouter)({ services: h.services, session: p, request: newRequestContext("test"), transport: { issue() {}, clear() {} } } as never);

    it("a customer is held at complete_onboarding after every security step and before accept_policy; full once completed", async () => {
      const user = await makeUser();
      let done = false;
      onboard((id) => id === user.id && !done);
      (h.services as unknown as { compliance: unknown }).compliance = { policyEnforcement: { requiresRemediation: async () => true } };
      const { principal, token } = await session(user.email);
      expect(principal.state).toBe("remediation");
      expect(principal.pendingSteps).toEqual(["complete_onboarding", "accept_policy"]);
      expect(calls.at(-1)).toMatchObject({ userId: user.id, role: "customer" });
      expect(calls.at(-1)!.userCreatedAt).toBeInstanceOf(Date);
      (h.services as unknown as { compliance: unknown }).compliance = { policyEnforcement: { requiresRemediation: async () => false } };
      // protectedProcedure refuses it (the HTTP pipeline uses the same principal for raw file routes, see below).
      await expect(callerFor(principal).sessions.list()).rejects.toThrow();
      await expect(callerFor(principal).profile.update({ firstName: "Blocked", lastName: "Change" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      done = true;
      const restored = await identity.sessionResolver.resolve({ token, transport: "cookie" });
      expect(restored?.state).toBe("full");
    });

    it("comes after enroll_mfa: a password-only session is never at complete_onboarding first", async () => {
      const user = await makeUser({ mfa: false });
      onboard(() => true);
      const signed = await identity.auth.signIn({ email: user.email, password: PW }, {});
      expect(signed.nextStep).toBe("enroll_mfa");
      const resolved = await identity.sessionResolver.resolve({ token: signed.issued.token, transport: "cookie" });
      expect(resolved?.pendingSteps).toEqual(["enroll_mfa", "complete_onboarding"]);
    });

    it("staff and administrators are never asked (the port is not called)", async () => {
      onboard(() => true);
      for (const role of ["staff", "admin"] as const) {
        const user = await makeUser({ role });
        const { principal } = await session(user.email);
        expect(principal.pendingSteps).not.toContain("complete_onboarding");
      }
      expect(calls).toEqual([]);
    });

    it("fails closed: mounted without the port, or a throwing port, refuses the session", async () => {
      const user = await makeUser();
      const { token } = await session(user.email);
      (h.services as unknown as { onboarding: unknown }).onboarding = {};
      expect(await identity.sessionResolver.resolve({ token, transport: "cookie" }).then((p) => p?.state ?? null, () => null)).not.toBe("full");
      onboard(() => Promise.reject(new Error("db down")));
      expect(await identity.sessionResolver.resolve({ token, transport: "cookie" }).then((p) => p?.state ?? null, () => null)).not.toBe("full");
      // A malformed answer (wiring regression returning undefined / a truthy non-boolean) is refused, not read as false.
      for (const bad of [undefined, "yes", 0]) {
        onboard(() => bad as never);
        expect(await identity.sessionResolver.resolve({ token, transport: "cookie" }).then((p) => p?.state ?? null, () => null)).not.toBe("full");
      }
      onboard(() => false, () => undefined as never);
      const pre = await identity.transitions.welcomeHostsMfa({ id: user.id, role: "customer" }, ["enroll_mfa"]).then(() => "ok", () => "refused");
      expect(pre).toBe("refused");
    });

    it("a complete_onboarding session is refused by the raw-route helpers (file downloads/uploads)", async () => {
      const user = await makeUser();
      onboard(() => true);
      const { principal } = await session(user.email);
      const { setHttpState, requireFullSession, requireHttpCapability } = await import("../../http/requestState.js");
      const req = {} as never;
      setHttpState(req, { context: newRequestContext("test"), session: principal, transport: { issue() {}, clear() {} }, cspNonce: "n" } as never);
      expect(() => requireFullSession(req)).toThrow(expect.objectContaining({ code: "REMEDIATION_REQUIRED" }));
      expect(() => requireHttpCapability(req, "orders.read" as never, h.clock.now())).toThrow(expect.objectContaining({ code: "REMEDIATION_REQUIRED" }));
    });

    it("identity.me.welcomeHostsMfa: only for a customer's pre-MFA steps when the wizard has an mfa step", async () => {
      const user = await makeUser({ mfa: false });
      onboard(() => true, (id) => id === user.id);
      const signed = await identity.auth.signIn({ email: user.email, password: PW }, {});
      const pre = await identity.sessionResolver.resolve({ token: signed.issued.token, transport: "cookie" });
      expect((await callerFor(pre!).me()).welcomeHostsMfa).toBe(true);
      onboard(() => true, () => false);
      expect((await callerFor(pre!).me()).welcomeHostsMfa).toBe(false);
      const enrolled = await makeUser();
      onboard(() => true, () => true);
      const { principal } = await session(enrolled.email);
      expect(principal.pendingSteps[0]).toBe("complete_onboarding");
      expect((await callerFor(principal).me()).welcomeHostsMfa).toBe(false);
    });

    it("assertCurrentStepInTx re-derives inside the transaction and enforces the allowed steps", async () => {
      const user = await makeUser();
      let required = true;
      onboard(() => required);
      const { principal } = await session(user.email);
      const ok = await db.db.transaction((tx) => identity.transitions.assertCurrentStepInTx(principal, ["complete_onboarding"], tx as Tx, { lock: "update" }));
      expect(ok.pendingSteps).toEqual(["complete_onboarding"]);
      await db.db.transaction((tx) => identity.transitions.assertCurrentStepInTx(principal, ["enroll_mfa", "acknowledge_recovery_codes", "complete_onboarding"], tx as Tx));
      await rejects(db.db.transaction((tx) => identity.transitions.assertCurrentStepInTx(principal, ["enroll_mfa"], tx as Tx)), "TRANSITION_STEP_NOT_AVAILABLE");
      required = false; // completed since the request started: the live derivation wins over the request's snapshot
      await rejects(db.db.transaction((tx) => identity.transitions.assertCurrentStepInTx(principal, ["complete_onboarding"], tx as Tx)), "TRANSITION_STEP_NOT_AVAILABLE");
      required = true;
      await identity.sessions.revoke(principal.sessionId, "logout");
      await rejects(db.db.transaction((tx) => identity.transitions.assertCurrentStepInTx(principal, ["complete_onboarding"], tx as Tx)), "SESSION_NOT_CURRENT");
    });

    it("endSessionInTx ends only the initiating session, audits with the source and logs forced_end; endSessionsForUser takes a source", async () => {
      const user = await makeUser();
      onboard(() => true);
      const a = await session(user.email);
      const b = await session(user.email);
      h.audit.clear();
      const result = await db.db.transaction((tx) => identity.endSessionInTx(tx as Tx, a.principal.sessionId, "onboarding_declined", { source: "onboarding" }));
      expect(result).toEqual({ ended: 1 });
      expect(await identity.sessionResolver.resolve({ token: a.token, transport: "cookie" })).toBeNull();
      expect(await identity.sessionResolver.resolve({ token: b.token, transport: "cookie" })).not.toBeNull();
      const [event] = h.audit.named("auth.session.revoked");
      expect(event).toMatchObject({ reasonCode: "ONBOARDING_DECLINED", resource: { type: "session", publicId: a.principal.sessionId }, attributes: { source: "onboarding" } });
      const logged = await db.db.select().from(signInEvents).where(eq(signInEvents.userId, user.id));
      expect(logged.some((row) => (row as { kind?: string }).kind === "forced_end")).toBe(true);
      expect(await db.db.transaction((tx) => identity.endSessionInTx(tx as Tx, a.principal.sessionId, "onboarding_declined", { source: "onboarding" }))).toEqual({ ended: 0 });
      await rejects(db.db.transaction((tx) => identity.endSessionInTx(tx as Tx, b.principal.sessionId, "Bad!", { source: "onboarding" })), "REASON_INVALID");
      await rejects(db.db.transaction((tx) => identity.endSessionInTx(tx as Tx, b.principal.sessionId, "onboarding_declined", { source: "nope" as never })), "SOURCE_INVALID");
      h.audit.clear();
      await identity.endSessionsForUser(user.id, "onboarding_declined", { source: "onboarding" });
      expect(h.audit.named("auth.session.revoked_all")[0]?.attributes?.source).toBe("onboarding");
    });
  });

  describe("router", () => {
    const createCaller = createCallerFactory(identityRouter);
    const issued: unknown[] = [];
    const caller = (sessionPrincipal: SessionPrincipal | null) =>
      createCaller({ services: h.services, session: sessionPrincipal, request: newRequestContext("test"), transport: { issue: (s: unknown) => issued.push(s), clear() {} } } as never);

    it("forgot-password via the API never carries a link, even in preview", async () => {
      build({ deploymentProfile: "preview" });
      const user = await makeUser();
      expect(await caller(null).requestPasswordReset({ email: user.email })).toEqual({ accepted: true });
    });

    it("signIn issues through the transport only; me requires a session", async () => {
      const user = await makeUser();
      issued.length = 0;
      const result = await caller(null).signIn({ email: user.email, password: PW });
      expect(result).toEqual({ nextStep: "mfa_challenge" });
      expect(JSON.stringify(result)).not.toMatch(/token/i);
      expect(issued).toHaveLength(1);
      await expect(caller(null).me()).rejects.toThrow();
    });

    it("me reports the idle policy and this session's effective absolute expiry", async () => {
      h.settings.values.set("identity.session.idle_minutes", 20);
      const user = await makeUser();
      const { principal } = await session(user.email);
      const me = await caller(principal).me();
      expect(me.session.idleTimeoutSeconds).toBe(1200);
      const state = await identity.sessions.getState(principal.sessionId);
      expect(me.session.absoluteExpiresAt).toBe(state!.absoluteExpiresAt.toISOString());
    });

    it("rejects unknown input keys (strict schemas)", async () => {
      await expect(caller(null).requestPasswordReset({ email: "a@example.test", extra: 1 } as never)).rejects.toThrow();
    });
  });

  /* ------------------------------------------------------------------ increment 17: verification method */

  describe("increment 17: per-user verification method", () => {
    const liveSessions = async (userId: number) =>
      (await db.db.select().from(userSessions).where(eq(userSessions.userId, userId))).filter((row) => row.revokedAt === null).length;
    const setStored = (userId: number, method: "authenticator" | "email" | "both") =>
      db.db.transaction((tx) => identity.users.setMfaMethodInTx(tx as Tx, userId, method));

    it("new local customers take the default; staff, admins and other origins are always authenticator", async () => {
      h.settings.values.set("identity.mfa.default_method.customer", "email");
      const email = `mfa${Date.now()}@example.test`;
      await identity.auth.register({ email, nameParts: partsOf("Zeus Greene"), password: PW }, {});
      const found = await identity.findUserIdByEmail(email);
      const registered = await userRow(found!.userId);
      expect(registered.mfaMethod).toBe("email");
      expect(registered.mfaEmailCapableSince).not.toBeNull();
      const staff = await makeUser({ role: "staff" });
      const admin = await makeUser({ role: "admin" });
      const other = await makeUser({ role: "customer" }); // origin "test": not a default origin
      for (const u of [staff, admin, other]) {
        const row = await userRow(u.id);
        expect(row.mfaMethod).toBe("authenticator");
        expect(row.mfaEmailCapableSince).toBeNull();
      }
    });

    it("setMfaMethodInTx stamps the marker once, never clears it, and refuses e-mail for administrators", async () => {
      const customer = await makeUser();
      expect(await setStored(customer.id, "both")).toEqual({ previous: "authenticator", changed: true });
      const stamped = (await userRow(customer.id)).mfaEmailCapableSince;
      expect(stamped).not.toBeNull();
      expect(await setStored(customer.id, "authenticator")).toEqual({ previous: "both", changed: true });
      expect((await userRow(customer.id)).mfaEmailCapableSince).toEqual(stamped);
      const admin = await makeUser({ role: "admin" });
      await rejects(setStored(admin.id, "email"), "ADMIN_REQUIRES_AUTHENTICATOR");
      expect((await userRow(admin.id)).mfaEmailCapableSince).toBeNull();
      const state = await identity.users.mfaMethodInTx(db.db, customer.id);
      expect(state).toMatchObject({ stored: "authenticator", effective: "authenticator", role: "customer", authSource: "local", emailVerified: true });
    });

    it("isEmailCodeSessionLive: only a live local session of an e-mail-capable, verified account", async () => {
      const customer = await makeUser();
      const signed = await identity.auth.signIn({ email: customer.email, password: PW }, { userAgent: "vitest" });
      const ask = () => identity.users.isEmailCodeSessionLive(db.db, { sessionId: signed.sessionId, userId: customer.id });
      expect(await ask()).toBe(false); // authenticator only
      await setStored(customer.id, "email");
      expect(await ask()).toBe(true);
      expect(await identity.users.isEmailCodeSessionLive(db.db, { sessionId: signed.sessionId, userId: customer.id + 1 })).toBe(false);
      await db.db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, customer.id));
      expect(await ask()).toBe(false);
    });

    it("an e-mail proof never satisfies an administrator and never relabels a strong session", async () => {
      const customer = await makeUser();
      await setStored(customer.id, "both");
      const signed = await identity.auth.signIn({ email: customer.email, password: PW }, { userAgent: "vitest" });
      const strong = await identity.sessions.markMfaVerified(signed.sessionId, { proof: "strong" });
      const after = await identity.sessions.markStepUp(signed.sessionId, { proof: "email" });
      expect(strong.token).not.toBe(after.token);
      const state = await identity.sessions.getState(signed.sessionId);
      expect(state?.mfaProof).toBe("strong");
      expect(state?.stepUpProof).toBe("email");
    });

    it("promotion to administrator is refused after e-mail codes, audited, and the account is unchanged", async () => {
      const admin = await makeUser({ role: "admin" });
      const { principal } = await session(admin.email, { stepUp: true });
      const staff = await makeUser({ role: "customer" });
      await setStored(staff.id, "email");
      await setStored(staff.id, "authenticator");
      const before = await userRow(staff.id);
      const error = await rejects(identity.admin.changeRole(principal, staff.publicId, "admin", before.version), "PROMOTION_REQUIRES_AUTHENTICATOR");
      expect(error.details).toEqual({ reason: "used_email_codes" });
      expect(error.safeMessage).toContain("Create a separate administrator account");
      expect((await userRow(staff.id)).role).toBe("customer");
      expect(h.audit.named("admin.staff.role_change_refused")[0]).toMatchObject({ outcome: "refused", reasonCode: "PROMOTION_REQUIRES_AUTHENTICATOR", attributes: { reason: "used_email_codes", to_role: "admin" } });
    });

    it("promotion without an authenticator is refused (no_authenticator)", async () => {
      const admin = await makeUser({ role: "admin" });
      const { principal } = await session(admin.email, { stepUp: true });
      const staff = await makeUser({ role: "staff", mfa: false });
      const error = await rejects(identity.admin.changeRole(principal, staff.publicId, "admin", (await userRow(staff.id)).version), "PROMOTION_REQUIRES_AUTHENTICATOR");
      expect(error.details).toEqual({ reason: "no_authenticator" });
    });

    it("successful promotion stores authenticator, retires e-mail codes and ends every session", async () => {
      const admin = await makeUser({ role: "admin" });
      const { principal } = await session(admin.email, { stepUp: true });
      const staff = await makeUser({ role: "staff" });
      await session(staff.email);
      expect(await liveSessions(staff.id)).toBeGreaterThan(0);
      emailCodeInvalidations.length = 0;
      await identity.admin.changeRole(principal, staff.publicId, "admin", (await userRow(staff.id)).version);
      const row = await userRow(staff.id);
      expect(row.role).toBe("admin");
      expect(row.mfaMethod).toBe("authenticator");
      expect(await liveSessions(staff.id)).toBe(0);
      expect(emailCodeInvalidations).toContain(staff.id);
      expect(h.audit.named("admin.staff.role_changed")[0]?.attributes).toMatchObject({ to_role: "admin", mfa_method_reset: false });
    });

    it("default setting: administrator with fresh step-up only; audited name-free and code-free", async () => {
      const admin = await makeUser({ role: "admin" });
      const fresh = await session(admin.email, { stepUp: true });
      // Increment 23 (LA3): the full settings view, exactly (mail is not ready in this harness, so e-mail codes warn).
      const mailNotReady = { code: "EMAIL_MAIL_NOT_READY", message: "E-mail codes are offered, but outgoing mail is not ready. Customers cannot use e-mail codes until mail delivery works." };
      expect(await identity.mfa.getDefault(fresh.principal)).toEqual({
        method: "authenticator", defaultMethod: "authenticator", customerMethods: ["authenticator", "email"], customerSelfChange: false,
        notices: [mailNotReady], customersWaitingToChoose: 0,
      });
      expect(await identity.mfa.setDefault(fresh.principal, "both")).toEqual({
        method: "both", defaultMethod: "both", customerMethods: ["authenticator", "email"], customerSelfChange: false,
        notices: [mailNotReady], customersWaitingToChoose: 0, changed: true,
      });
      expect(h.audit.named("admin.settings.mfa_default_changed")[0]).toMatchObject({
        outcome: "completed",
        attributes: { setting_key: "identity.mfa.default_method.customer", from_method: "authenticator", to_method: "both" },
      });
      const stale = await session(admin.email);
      await rejects(identity.mfa.setDefault(stale.principal, "email"), "STEP_UP_REQUIRED");
      const staff = await makeUser({ role: "staff" });
      const s = await session(staff.email, { stepUp: true });
      await rejects(identity.mfa.getDefault(s.principal), "CAPABILITY_NOT_GRANTED");
      await rejects(identity.mfa.setDefault(s.principal, "email"), "CAPABILITY_NOT_GRANTED");
      await rejects(identity.mfa.setDefault(fresh.principal, "sms" as never), "MFA_METHOD_INVALID");
    });

    it("identity.me reports the method block for the caller", async () => {
      const customer = await makeUser();
      await setStored(customer.id, "both");
      const { principal } = await session(customer.email);
      const mfa = await identity.mfa.overview(principal);
      expect(mfa).toMatchObject({
        storedMethod: "both", effectiveMethod: "both", authenticatorAllowed: true, emailAllowed: true, emailVerified: true,
        emailAvailable: true, authenticatorEnrolled: true, sessionProof: "strong", adminRule: false,
      });
    });

    it("an import keeps the archived method (unknown → authenticator); tombstones are authenticator", async () => {
      const imported = await db.db.transaction((tx) =>
        identity.createPendingCustomer({ email: `imp${Date.now()}@example.test`, name: "Zeus Greene", mfaMethod: "email" }, { tx: tx as Tx }),
      );
      const row = await userRow(imported.userId);
      expect(row.mfaMethod).toBe("email");
      expect(row.mfaEmailCapableSince).not.toBeNull();
      const odd = await db.db.transaction((tx) =>
        identity.createPendingCustomer({ email: `imp2${Date.now()}@example.test`, name: "Zeus Greene", mfaMethod: "sms" as never }, { tx: tx as Tx }),
      );
      expect((await userRow(odd.userId)).mfaMethod).toBe("authenticator");
      const [portable] = await identity.portableCustomers(db.db, null, 500, [imported.publicId]);
      expect(portable?.mfaMethod).toBe("email");
    });

    it("review M1 (R21): verification method fields reach administrators only", async () => {
      const customer = await makeUser();
      const admin = await makeUser({ role: "admin" });
      const staff = await makeUser({ role: "staff" });
      const a = await session(admin.email);
      const st = await session(staff.email);
      const adminPage = await identity.searchCustomers(a.principal, { query: customer.email });
      expect(adminPage.items[0]).toMatchObject({ mfaMethod: "authenticator", effectiveMfaMethod: "authenticator" });
      const staffPage = await identity.searchCustomers(st.principal, { query: customer.email });
      expect(staffPage.items[0]).toBeDefined();
      expect(staffPage.items[0]).not.toHaveProperty("mfaMethod");
      expect(staffPage.items[0]).not.toHaveProperty("effectiveMfaMethod");
      const detail = await identity.admin.getCustomer(st.principal, customer.publicId);
      expect(detail.customer).not.toHaveProperty("mfaMethod");
      expect(detail.customer).not.toHaveProperty("effectiveMfaMethod");
      expect((await identity.admin.getCustomer(a.principal, customer.publicId)).customer).toHaveProperty("effectiveMfaMethod", "authenticator");
    });

    it("review L1: a verified Entra link refuses email/both and blocks e-mail-code sessions", async () => {
      const customer = await makeUser();
      await setStored(customer.id, "both");
      const signed = await identity.auth.signIn({ email: customer.email, password: PW }, { userAgent: "vitest" });
      expect(await identity.users.isEmailCodeSessionLive(db.db, { sessionId: signed.sessionId, userId: customer.id })).toBe(true);
      const t = h.clock.now();
      await db.db.insert(ssoIdentities).values({ userId: customer.id, provider: "entra", tenantId: "00000000-0000-4000-8000-000000000001", objectId: "00000000-0000-4000-8000-00000000000a", linkMethod: "self", linkedByUserId: customer.id, linkedAt: t, verifiedAt: t });
      expect(await db.db.transaction((tx) => identity.users.hasVerifiedEntraLinkInTx(tx as Tx, customer.id))).toBe(true);
      expect(await identity.users.isEmailCodeSessionLive(db.db, { sessionId: signed.sessionId, userId: customer.id })).toBe(false);
      await rejects(setStored(customer.id, "email"), "EXTERNAL_ACCOUNT_UNSUPPORTED");
      expect(await setStored(customer.id, "authenticator")).toMatchObject({ changed: true });
    });

    it("review L2/L3/L4: password change retires every e-mail code; revoke without tx retires codes; forced reset bumps version", async () => {
      const customer = await makeUser();
      const { principal } = await session(customer.email);
      emailCodeInvalidations.length = 0;
      await identity.auth.changePassword(principal, { currentPassword: PW, newPassword: PW2 });
      expect(emailCodeInvalidations).toContain(customer.id);
      const other = await makeUser();
      await session(other.email);
      emailCodeInvalidations.length = 0;
      expect(await identity.sessions.revokeAllForUser(other.id, { reason: "test_end" })).toBeGreaterThan(0);
      expect(emailCodeInvalidations).toContain(other.id);
      const admin = await makeUser({ role: "admin" });
      const { principal: adminPrincipal } = await session(admin.email, { stepUp: true });
      const promoted = await makeUser({ role: "staff" });
      await db.db.update(users).set({ mfaMethod: "both" }).where(eq(users.id, promoted.id)); // legacy row without marker
      const before = (await userRow(promoted.id)).version;
      const result = await identity.admin.changeRole(adminPrincipal, promoted.publicId, "admin", before);
      const row = await userRow(promoted.id);
      expect(row.mfaMethod).toBe("authenticator");
      expect(row.version).toBe(before + 2);
      expect(result.version).toBe(row.version);
      expect(h.audit.named("admin.staff.role_changed")[0]?.attributes).toMatchObject({ mfa_method_reset: true });
    });
  });

  describe("increment 25 (B1 condition 2): a customer erased in place by a factory reset", () => {
    /** The runner's write, from the function the runner itself uses (factoryResetTombstoneColumns), so the two cannot drift. */
    async function resetTombstone(user: { id: number; publicId: string }) {
      await db.db.update(users).set(factoryResetTombstoneColumns(h.deps.crypto, user.publicId, h.clock.now())).where(eq(users.id, user.id));
    }
    const codeOf = (promise: Promise<unknown>) => promise.then(() => "RESOLVED", (error: unknown) => (error instanceof DomainError ? error.reasonCode : "THREW"));

    it("appears in no list, search, lookup, trash view or portable export read, cannot sign in and cannot be reactivated", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const before = await userRow(customer.id);
      const reference = before.customerRef!;
      await resetTombstone(customer);
      const { principal } = await session(admin.email, { stepUp: true });

      // Lists and search (customer list, search by e-mail, reference, name and status).
      for (const query of [undefined, customer.email, reference, "Synthetic"]) {
        const page = await identity.admin.searchCustomers(principal, { ...(query ? { query } : {}) });
        expect(page.items.map((item: { publicId: string }) => item.publicId), String(query)).not.toContain(customer.publicId);
      }
      const deactivated = await identity.admin.searchCustomers(principal, { status: "deactivated" });
      expect(deactivated.items.map((item: { publicId: string }) => item.publicId)).not.toContain(customer.publicId);
      expect(await identity.searchCustomers(principal, { status: "deactivated" }).then((page: { items: { publicId: string }[] }) => page.items.map((item) => item.publicId))).not.toContain(customer.publicId);
      // Pickers and lookups other modules use.
      expect(await identity.findCustomerIds(customer.email)).toEqual([]);
      expect(await identity.findCustomerIds(reference)).toEqual([]);
      expect(await identity.findCustomerIds("deleted", { status: "deactivated" })).not.toContain(customer.id);
      expect((await identity.getUsersByIds([customer.id])).has(customer.id)).toBe(false);
      expect(await identity.getUser(customer.id)).toBeNull();
      expect(await identity.getUserByPublicId(customer.publicId)).toBeNull();
      expect(await identity.findUserIdByEmail(customer.email)).toBeNull();
      expect(await identity.findUserIdByEmail(customer.email, { includeTrashed: true })).toBeNull();
      // Detail, trash view ("include trashed").
      expect(await codeOf(identity.admin.getCustomer(principal, customer.publicId))).toBe("USER_NOT_FOUND");
      // No trash read: the trash list (unfiltered, by reference prefix, by a window around the reset) and the trash
      // metadata other modules read (no trash timestamp, no batch, so nothing to restore).
      const now = h.clock.now();
      for (const query of [{}, { q: reference.slice(0, 4) }, { from: new Date(now.getTime() - 60_000), to: new Date(now.getTime() + 60_000) }, { limit: 100 }]) {
        const trashed = await identity.trash.listTrashedCustomers(query);
        expect(trashed.items.map((item: { publicId: string }) => item.publicId), JSON.stringify(query)).not.toContain(customer.publicId);
      }
      expect((await identity.trash.getCustomerTrashMetaByIds([customer.id])).get(customer.id)).toMatchObject({ trashedAt: null, trashBatchId: null, customerRef: null });
      // Portable export reads, live and with trash state.
      for (const opts of [{}, { includeTrashed: true }]) {
        // Scoped to this customer by public id: the shared test table holds rows other tests wrote under other keys.
        const rows = await db.db.transaction((tx) => identity.portableCustomers(tx as Tx, null, 500, [customer.publicId], opts));
        expect(rows.map((row) => row.publicId), JSON.stringify(opts)).not.toContain(customer.publicId);
      }
      // Sign-in and reactivation.
      expect(await codeOf(identity.auth.signIn({ email: customer.email, password: PW }, {}))).toBe("BAD_CREDENTIALS");
      expect(await codeOf(identity.admin.setCustomerStatus(principal, customer.publicId, "active", "REVIEW_CLEARED"))).toBe("USER_NOT_FOUND");
      const after = await userRow(customer.id);
      expect(after).toMatchObject({ status: "deactivated", statusReasonCode: "FACTORY_RESET", passwordHash: null, customerRef: null, trashBatchId: null });
      expect(after.trashedAt).toBeNull(); // T-1 withdrawn (B13.7): never in the trash
      expect(after.purgedAt?.getTime()).toBe(after.purgeStartedAt?.getTime());
      expect(after.purgedAt).not.toBeNull();
      expect(h.audit.named("admin.customer.status_changed")).toEqual([]);
    });

    it("a status change never stores a system reason code, through the router or the service, for customers or staff (L-25i)", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const staff = await makeUser({ role: "staff" });
      const { principal } = await session(admin.email, { stepUp: true });
      const caller = createCallerFactory(identityRouter)({ services: h.services, session: principal, request: newRequestContext("test"), transport: { issue() {}, clear() {} } } as never);
      const before = await userRow(customer.id);
      const staffBefore = await userRow(staff.id);
      expect(SYSTEM_STATUS_REASON_CODES).toEqual(expect.arrayContaining(["FACTORY_RESET", "PURGED", "IMPORTED_IN_TRASH", "ACTIVATED", "RESTORE_QUARANTINE", "RESTORE_MISSING_IN_LIVE"]));
      for (const code of SYSTEM_STATUS_REASON_CODES) {
        for (const status of ["suspended", "deactivated", "active"] as const) {
          // The router refuses at input validation (ZodError → INVALID_INPUT), before the service is reached.
          await expect(caller.admin.customers.setStatus({ customerId: customer.publicId, status, reasonCode: code }), `${code} ${status}`).rejects.toMatchObject({ code: "BAD_REQUEST", cause: expect.any(ZodError) });
          await expect(caller.admin.staff.setStatus({ userId: staff.publicId, status, reasonCode: code }), `staff ${code} ${status}`).rejects.toMatchObject({ code: "BAD_REQUEST", cause: expect.any(ZodError) });
          await rejects(identity.admin.setCustomerStatus(principal, customer.publicId, status, code), "INVALID_INPUT");
          await rejects(identity.admin.setStaffStatus(principal, staff.publicId, status, code), "INVALID_INPUT");
        }
      }
      expect(await userRow(customer.id)).toMatchObject({ status: before.status, statusReasonCode: before.statusReasonCode, version: before.version });
      expect(await userRow(staff.id)).toMatchObject({ status: staffBefore.status, statusReasonCode: staffBefore.statusReasonCode, version: staffBefore.version });
      expect(h.audit.named("admin.customer.status_changed")).toEqual([]);
      expect(h.audit.named("admin.staff.status_changed")).toEqual([]);
      // An ordinary administrator reason still works through the router.
      await expect(caller.admin.customers.setStatus({ customerId: customer.publicId, status: "suspended", reasonCode: "POLICY_REVIEW" })).resolves.toMatchObject({ status: "suspended" });
    });

    it("a live customer whose reason code was set to FACTORY_RESET or PURGED directly still travels in a portable export, appears in searches and keeps a plain customer ID on orders (L-25i)", async () => {
      const admin = await makeUser({ role: "admin" });
      const customer = await makeUser();
      const reference = (await userRow(customer.id)).customerRef!;
      const { principal } = await session(admin.email, { stepUp: true });
      for (const code of ["FACTORY_RESET", "PURGED"]) {
        await db.db.update(users).set({ status: "suspended", statusReasonCode: code }).where(eq(users.id, customer.id));
        for (const opts of [{}, { includeTrashed: true }]) {
          const rows = await db.db.transaction((tx) => identity.portableCustomers(tx as Tx, null, 500, [customer.publicId], opts));
          expect(rows.map((row) => row.publicId), `${code} ${JSON.stringify(opts)}`).toEqual([customer.publicId]);
        }
        for (const query of [customer.email, reference]) {
          const page = await identity.admin.searchCustomers(principal, { query });
          expect(page.items.map((item: { publicId: string }) => item.publicId), `${code} ${query}`).toContain(customer.publicId);
        }
        expect(await identity.findCustomerIds(reference)).toContain(customer.id);
        expect(await identity.customerRefForOrder(customer.id, { createdAt: h.clock.now() }), code).toBe(reference);
      }
    });
  });
});
