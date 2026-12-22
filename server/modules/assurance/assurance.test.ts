import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import type { Services } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { liveUserPredicate } from "../identity/live.js";
import { users, userSessions } from "../identity/schema.js";
import { effectiveMfaMethod, type MfaMethod } from "../../../shared/mfaMethod.js";
import { createTrashRegistry, unfencedPurgeRunForTests } from "../trash/ports.js";
import { generateEmailCode } from "./emailCodes.js";
import { assessEntraSignIn, isFreshEntraAuthentication } from "./entra.js";
import { createAssuranceModule } from "./index.js";
import { assuranceRouter } from "./router.js";
import * as assuranceSchema from "./schema.js";
import { totp, totpStep } from "./store.js";
import { createAssuranceTrashParticipant } from "./trash.js";
import { syntheticAuthenticator } from "./webauthn.test-fixture.js";

const { assuranceAccounts, assuranceChallenges, assuranceEmailCodes, assurancePasskeys, assuranceRecoveryCodes } = assuranceSchema;
const createCaller = createCallerFactory(assuranceRouter);

describe("assurance: isolated transactional model", () => {
  let db: TestDb;
  let h: TestHarness;
  const issue = vi.fn();
  const notify = vi.fn();
  const mailReadiness = vi.fn<Services["jobAdmin"]["getMailReadiness"]>();
  const emailMailReadiness = vi.fn<Services["jobAdmin"]["getEmailCodeMailReadiness"]>();
  /** Captured e-mail-code mail (the only place a code exists outside its digest). */
  const sentMail: { issueId: string; userId: number; code: string }[] = [];
  const purged: string[] = [];
  const entraLinked = new Set<number>();
  function issued() {
    return { token: randomBytes(32).toString("base64url"), csrfToken: randomBytes(32).toString("base64url"), absoluteExpiresAt: h.clock.now() };
  }
  const markMfaVerified = vi.fn(async (sessionId: string, opts?: { tx?: Tx; proof?: "strong" | "email" }) => {
    await (opts?.tx ?? db.db).update(userSessions).set({ mfaProof: opts?.proof ?? "strong", mfaVerifiedAt: h.clock.now() })
      .where(eq(userSessions.publicId, sessionId));
    return issued();
  });
  const markStepUp = vi.fn(async (sessionId: string, opts?: { tx?: Tx; proof?: "strong" | "email" }) => {
    const proof = opts?.proof ?? "strong";
    await (opts?.tx ?? db.db).update(userSessions).set({ stepUpProof: proof, stepUpAt: h.clock.now(), ...(proof === "strong" && { mfaProof: "strong" }) })
      .where(eq(userSessions.publicId, sessionId));
    return issued();
  });

  function caller(session: SessionPrincipal) {
    return createCaller({ services: h.services, session, request: newRequestContext("test"), transport: { issue, clear() {} } });
  }

  async function fixture(overrides: Partial<SessionPrincipal> = {}, authSource: "local" | "saml" = "local") {
    const publicId = ulid(+h.clock.now());
    const email = `${publicId.toLowerCase()}@example.test`;
    const role = overrides.role ?? "customer";
    await db.db.insert(users).values({
      publicId, role, status: "active", authSource, emailVerifiedAt: h.clock.now(),
      emailEnc: h.deps.crypto.encrypt(email, `users.email:${publicId}`),
      emailIndex: h.deps.crypto.blindIndex(email, "users.email"), nameEnc: h.deps.crypto.encrypt("Synthetic User", `users.name:${publicId}`),
      passwordHash: randomBytes(16).toString("hex"),
    });
    const [user] = await db.db.select().from(users).where(eq(users.publicId, publicId)).limit(1);
    const id = user!.id;
    const sessionId = ulid(+h.clock.now());
    const now = h.clock.now();
    await db.db.insert(userSessions).values({
      publicId: sessionId, userId: id, tokenHash: randomBytes(32).toString("hex"),
      csrfSecretEnc: h.deps.crypto.encrypt(randomBytes(32).toString("base64url"), `user_sessions.csrf:${sessionId}`),
      authenticatedAt: now, lastSeenAt: now, absoluteExpiresAt: new Date(+now + 3_600_000),
    });
    return fakePrincipal({ userId: id, userPublicId: publicId, sessionId, role, ...overrides });
  }

  async function enroll(role: SessionPrincipal["role"] = "customer") {
    const account = await fixture({ role, state: "remediation", pendingSteps: ["enroll_mfa"], mfaVerifiedAt: null });
    const result = await caller(account).beginTotpEnrollment();
    const code = totp(result.secret).generate({ timestamp: +h.clock.now() });
    const recovery = await caller(account).confirmTotpEnrollment({ code });
    const ack = { ...account, pendingSteps: ["acknowledge_recovery_codes"] as const, mfaVerifiedAt: h.clock.now() };
    return { account, result, code, recovery, ack };
  }

  beforeAll(async () => {
    db = await createTestDb({ schema: { users, userSessions, ...assuranceSchema } });
  });
  afterAll(async () => db?.cleanup());
  beforeEach(() => {
    vi.clearAllMocks();
    h = createTestDeps({ db: db.db });
    h.services.assurance = createAssuranceModule(h.deps);
    h.services.engagement = { notify } as unknown as Services["engagement"];
    mailReadiness.mockResolvedValue({ ready: true });
    emailMailReadiness.mockResolvedValue({ ready: true });
    sentMail.length = 0; purged.length = 0; entraLinked.clear();
    h.services.jobAdmin = {
      getMailReadiness: () => mailReadiness(),
      getEmailCodeMailReadiness: () => emailMailReadiness(),
      enqueueEmailCode: async (input: { issueId: string; userId: number; code: string }) => { sentMail.push(input); },
      purgeEmailCode: async (issueId: string) => { purged.push(issueId); },
    } as unknown as Services["jobAdmin"];
    async function mfaFacts(tx: DbOrTx, userId: number) {
      const [row] = await tx.select().from(users).where(and(eq(users.id, userId), liveUserPredicate())).limit(1);
      if (!row) return null;
      return {
        stored: row.mfaMethod, effective: effectiveMfaMethod(row), role: row.role, authSource: row.authSource, status: row.status,
        emailVerified: !!row.emailVerifiedAt, emailCapableSince: row.mfaEmailCapableSince,
      };
    }
    async function findUser(where: ReturnType<typeof eq>, opts?: { tx?: DbOrTx; forUpdate?: boolean }) {
      const query = (opts?.tx ?? db.db).select().from(users).where(and(where, liveUserPredicate())).limit(1);
      const [row] = await (opts?.forUpdate ? query.for("update") : query);
      if (!row) return null;
      return { ...row, email: h.deps.crypto.decrypt(row.emailEnc, `users.email:${row.publicId}`), emailVerified: !!row.emailVerifiedAt };
    }
    h.services.identity = {
      getUser: (id: number, opts?: { tx?: DbOrTx; forUpdate?: boolean }) => findUser(eq(users.id, id), opts),
      getUserByPublicId: (id: string, opts?: { tx?: DbOrTx; forUpdate?: boolean }) => findUser(eq(users.publicId, id), opts),
      listLocalAdministratorCandidates: async (tx: Tx, options: { lock?: boolean } = {}) => {
        const query = tx.select({ id: users.id }).from(users).where(and(
          eq(users.role, "admin"), eq(users.status, "active"), eq(users.authSource, "local"),
          isNotNull(users.passwordHash), isNotNull(users.emailVerifiedAt),
        )).orderBy(asc(users.id));
        return (options.lock === false ? await query : await query.for("update")).map(({ id }) => id);
      },
      verifyPassword: vi.fn().mockResolvedValue(true),
      setPassword: async (id: number, password: string, opts: { mustChange: boolean; tx: Tx }) => {
        if (password.length < 15) throw new DomainError("VALIDATION", "PASSWORD_TOO_SHORT", "Choose a longer password.");
        await opts.tx.update(users).set({
          mustChangePassword: opts.mustChange, passwordHash: h.deps.crypto.hashToken(password),
        }).where(eq(users.id, id));
      },
      generateTemporaryPassword: () => randomBytes(24).toString("base64url"),
      issueAdminSetPasswordLink: async (id: number, { tx }: { tx: Tx }) => {
        await tx.update(users).set({ mustChangePassword: true, passwordHash: null }).where(eq(users.id, id));
        return { previewLink: `https://portal.example.test/${randomBytes(32).toString("base64url")}` };
      },
      sessions: {
        async assertCurrent(actor: SessionPrincipal, tx: Tx) {
          const user = await findUser(eq(users.id, actor.userId), { tx, forUpdate: true });
          const [session] = await tx.select().from(userSessions).where(and(
            eq(userSessions.userId, actor.userId), eq(userSessions.publicId, actor.sessionId), isNull(userSessions.revokedAt),
          )).limit(1).for("update");
          if (!session || !user || user.role !== actor.role || user.status !== "active")
            throw new DomainError("UNAUTHENTICATED", "SESSION_NOT_CURRENT", "Sign in again.");
          const fallback = (at: Date | null | undefined) => (at ? "strong" as const : null);
          return {
            pendingSteps: actor.pendingSteps,
            mfaProof: session.mfaProof ?? fallback(actor.mfaVerifiedAt),
            stepUpProof: session.stepUpProof ?? fallback(actor.stepUpAt),
          };
        },
        markMfaVerified, markStepUp,
        async revokeAllForUser(userId: number, { tx, reason }: { tx: Tx; reason: string }) {
          const [result] = await tx.update(userSessions).set({ revokedAt: h.clock.now(), revokeReason: reason })
            .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
          return result.affectedRows;
        },
      },
      users: {
        mfaMethodInTx: mfaFacts,
        async setMfaMethodInTx(tx: Tx, userId: number, method: MfaMethod) {
          const [row] = await tx.select().from(users).where(eq(users.id, userId)).limit(1).for("update");
          const previous = row!.mfaMethod;
          await tx.update(users).set({
            mfaMethod: method,
            ...(method !== "authenticator" && !row!.mfaEmailCapableSince && { mfaEmailCapableSince: h.clock.now() }),
          }).where(eq(users.id, userId));
          return { previous, changed: previous !== method };
        },
        hasVerifiedEntraLinkInTx: async (_tx: Tx, userId: number) => entraLinked.has(userId),
        // Increment 23 harness ports (the real ones are tested in increment23.test.ts).
        clearSessionPendingInTx: async () => [],
        stampChangeCoolingInTx: async (tx: Tx, userId: number) => {
          const until = new Date(+h.clock.now() + 24 * 3_600_000);
          await tx.update(users).set({ mfaChangeCoolingUntil: until }).where(eq(users.id, userId));
          return until;
        },
        async isEmailCodeSessionLive(tx: DbOrTx, input: { sessionId: string; userId: number }) {
          const facts = await mfaFacts(tx, input.userId);
          const [session] = await tx.select().from(userSessions).where(and(
            eq(userSessions.userId, input.userId), eq(userSessions.publicId, input.sessionId), isNull(userSessions.revokedAt),
          )).limit(1);
          return !!session && !!facts && facts.status === "active" && facts.emailVerified && facts.effective !== "authenticator";
        },
      },
    } as unknown as Services["identity"];
  });

  it.each(["trashedAt", "purgedAt"] as const)("excludes %s accounts from public and trusted factor reads", async (flag) => {
    const { account } = await enroll();
    const principal = { ...account, state: "full", pendingSteps: [] } as const;
    const admin = await fixture({ role: "admin", stepUpAt: h.clock.now() });
    expect((await h.services.assurance.getAssuranceState(account.userId)).totpEnrolled).toBe(true);

    await db.db.update(users).set({ [flag]: h.clock.now() }).where(eq(users.id, account.userId));

    await expect(caller(principal).getState()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller(principal).listPasskeys()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller(admin).admin.resetMfa({ customerId: account.userPublicId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(h.services.assurance.getAssuranceState(account.userId)).resolves.toEqual({
      totpEnrolled: false, mfaEnrolled: false, passkeyCount: 0, recoveryCodesAcknowledged: false,
      strongFactorEnrolled: false, recoveryCodesPending: false, method: "authenticator",
    });
  });

  it("cancels pending assurance ceremonies on trash and erases only the purged customer's factors", async () => {
    const { account } = await enroll();
    const other = (await enroll()).account;
    const now = h.clock.now();
    const expiresAt = new Date(+now + 60_000);
    const passkeyPublicId = ulid(+now);
    await db.db.update(assuranceAccounts).set({
      pendingTotpSecretEnc: h.deps.crypto.encrypt("Synthetic setup value", "test"), pendingTotpSessionId: account.sessionId,
      pendingTotpExpiresAt: expiresAt,
    }).where(eq(assuranceAccounts.userId, account.userId));
    await db.db.insert(assurancePasskeys).values({
      publicId: passkeyPublicId, userId: account.userId, credentialId: "synthetic-credential",
      credentialIndex: h.deps.crypto.blindIndex(passkeyPublicId, "test"), publicKey: "synthetic-public-key",
      counter: 0, nameEnc: h.deps.crypto.encrypt("Synthetic passkey", `assurance_passkeys.name_enc:${passkeyPublicId}`),
    });
    await db.db.insert(assuranceChallenges).values([
      { userId: account.userId, sessionId: account.sessionId, purpose: "step_up", challengeHash: "synthetic-step", expiresAt },
      { userId: account.userId, sessionId: account.sessionId, purpose: "register", challengeHash: "synthetic-setup", expiresAt },
      { userId: other.userId, sessionId: other.sessionId, purpose: "step_up", challengeHash: "synthetic-other", expiresAt },
    ]);
    const registry = createTrashRegistry();
    h.services.trash = { ...h.services.trash, ...registry };
    h.services.assurance.init?.();
    expect(registry.participants().map((participant) => participant.module)).toEqual(["assurance"]);
    const participant = registry.participants()[0]!;
    const entity = { kind: "customer", id: account.userId, publicId: account.userPublicId, batchId: ulid(+now) } as const;
    const run = unfencedPurgeRunForTests(ulid(+now));
    const order = { ...entity, kind: "order" } as const;
    const admin = await fixture({ role: "admin" });
    const actor = { kind: "user", userId: admin.userId, publicId: admin.userPublicId } as const;
    await expect(participant.purge!(order, run)).resolves.toEqual({ deleted: {} });
    await db.db.transaction(async (tx) => {
      await participant.onTrashedInTx!(tx, order, actor);
      await expect(tx.select().from(assuranceChallenges).where(eq(assuranceChallenges.userId, account.userId))).resolves.toHaveLength(2);
      await participant.onTrashedInTx!(tx, entity, actor);
      await participant.onTrashedInTx!(tx, entity, actor);
    });
    const [row] = await db.db.select().from(assuranceAccounts).where(eq(assuranceAccounts.userId, account.userId));
    expect(row).toMatchObject({
      totpSecretEnc: expect.any(String), pendingTotpSecretEnc: null, pendingTotpSessionId: null, pendingTotpExpiresAt: null,
    });
    expect(await db.db.select().from(assuranceChallenges).where(eq(assuranceChallenges.userId, account.userId))).toHaveLength(0);
    expect(await db.db.select().from(assuranceRecoveryCodes).where(eq(assuranceRecoveryCodes.userId, account.userId))).toHaveLength(10);
    // Purge must erase a residual challenge even if it survived the earlier trash hook.
    await db.db.insert(assuranceChallenges).values({
      userId: account.userId, sessionId: account.sessionId, purpose: "step_up", challengeHash: "synthetic-residual", expiresAt,
    });
    expect(await participant.purge!(entity, run)).toEqual({ deleted: {
      assuranceAccounts: 1, assuranceChallenges: 1, assurancePasskeys: 1, assuranceRecoveryCodes: 10, assuranceEmailCodes: 0,
    } });
    expect(await participant.purge!(entity, run)).toEqual({ deleted: {
      assuranceAccounts: 0, assuranceChallenges: 0, assurancePasskeys: 0, assuranceRecoveryCodes: 0, assuranceEmailCodes: 0,
    } });
    expect(await h.services.assurance.getAssuranceState(other.userId)).toMatchObject({ totpEnrolled: true });
    expect(await db.db.select().from(assuranceChallenges).where(eq(assuranceChallenges.userId, other.userId))).toHaveLength(1);
  });

  it("checks purge ownership before deleting any assurance rows", async () => {
    const { account } = await enroll();
    const now = h.clock.now();
    const expiresAt = new Date(+now + 60_000);
    const passkeyPublicId = ulid(+now);
    await db.db.insert(assurancePasskeys).values({
      publicId: passkeyPublicId, userId: account.userId, credentialId: "synthetic-fenced-credential",
      credentialIndex: h.deps.crypto.blindIndex(passkeyPublicId, "test"), publicKey: "synthetic-public-key",
      counter: 0, nameEnc: h.deps.crypto.encrypt("Synthetic passkey", `assurance_passkeys.name_enc:${passkeyPublicId}`),
    });
    await db.db.insert(assuranceChallenges).values({
      userId: account.userId, sessionId: account.sessionId, purpose: "step_up", challengeHash: "synthetic-fenced-step", expiresAt,
    });
    const assertRowsIntact = async (tx: DbOrTx) => {
      await expect(tx.select().from(assuranceAccounts).where(eq(assuranceAccounts.userId, account.userId))).resolves.toHaveLength(1);
      await expect(tx.select().from(assurancePasskeys).where(eq(assurancePasskeys.userId, account.userId))).resolves.toHaveLength(1);
      await expect(tx.select().from(assuranceChallenges).where(eq(assuranceChallenges.userId, account.userId))).resolves.toHaveLength(1);
      await expect(tx.select().from(assuranceRecoveryCodes).where(eq(assuranceRecoveryCodes.userId, account.userId))).resolves.toHaveLength(10);
    };
    const assertCurrentInTx = vi.fn(async (tx: Tx) => {
      await assertRowsIntact(tx);
      throw new DomainError("CONFLICT", "PURGE_FENCE_LOST", "This worker no longer owns the purge run.");
    });
    const participant = createAssuranceTrashParticipant(h.deps);
    const entity = { kind: "customer", id: account.userId, publicId: account.userPublicId, batchId: ulid(+now) } as const;
    const run = unfencedPurgeRunForTests(ulid(+now), { assertCurrentInTx });
    await expect(participant.purge!(entity, run)).rejects.toMatchObject({ reasonCode: "PURGE_FENCE_LOST" });
    expect(assertCurrentInTx).toHaveBeenCalledTimes(1);
    await assertRowsIntact(db.db);
  });

  it("trusts only a validated explicit MFA assertion when the trust switch is enabled", () => {
    expect(assessEntraSignIn(["pwd", "mfa"], true)).toEqual({ mfaVerified: true });
    for (const amr of [undefined, [], ["pwd"], ["MFA"], ["urn:example:mfa"]]) {
      expect(assessEntraSignIn(amr, true)).toEqual({ mfaVerified: false });
    }
    expect(assessEntraSignIn(["mfa"], false)).toEqual({ mfaVerified: false });
  });

  it("requires a fresh auth_time for the same validated Entra transaction and audits rotation", async () => {
    const actor = await fixture({ authMethod: "entra" });
    const requestedAt = h.clock.now();
    const authTime = Math.floor(+requestedAt / 1000);
    h.clock.advance(1000);
    const proof = { amr: ["mfa"], trustEntraMfa: true, requestedAt, authTime };
    const complete = (input: typeof proof, principal = actor) => db.db.transaction(
      (tx) => h.services.assurance.completeEntraStepUp(principal, input, tx),
    );
    for (const invalid of [
      { ...proof, authTime: authTime - 1 }, { ...proof, authTime: authTime + 2 },
      { ...proof, authTime: Number.NaN }, { ...proof, authTime: authTime + 0.5 },
      { ...proof, amr: ["pwd"] }, { ...proof, trustEntraMfa: false },
    ]) await expect(complete(invalid)).rejects.toMatchObject({ reasonCode: "AUTHENTICATION_PROOF_INVALID" });
    await expect(complete(proof, { ...actor, authMethod: "local" })).rejects.toMatchObject({ reasonCode: "AUTHENTICATION_PROOF_INVALID" });
    expect(markStepUp).not.toHaveBeenCalled();
    await expect(complete(proof)).resolves.toMatchObject({ token: expect.any(String) });
    expect(markStepUp).toHaveBeenCalledTimes(1);
    expect(h.audit.events).toContainEqual(expect.objectContaining({ eventName: "auth.step_up.verified" }));
    h.clock.advance(5 * 60_000);
    expect(isFreshEntraAuthentication(authTime, requestedAt, h.clock.now())).toBe(false);
    await expect(complete(proof)).rejects.toMatchObject({ reasonCode: "AUTHENTICATION_PROOF_INVALID" });
  });

  it("keeps local password step-up mandatory and permits an Entra session a fresh local factor, not recovery codes", async () => {
    const { account, result, ack, recovery } = await enroll();
    await caller(ack).acknowledgeRecoveryCodes({ recoverySetId: recovery.recoverySetId! });
    markStepUp.mockClear();
    const local = { ...account, state: "full", pendingSteps: [] } as const;
    const entra = { ...local, authMethod: "entra" } as const;
    h.clock.advance(30_000);
    const factor = { method: "totp", code: totp(result.secret).generate({ timestamp: +h.clock.now() }) } as const;
    await expect(caller(local).stepUp({ factor })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller(entra).stepUp({ factor: { method: "recovery_code", code: recovery.recoveryCodes![0]! } }))
      .rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller(entra).stepUp({ factor })).resolves.toEqual({ ok: true });
    expect(h.services.identity.verifyPassword).not.toHaveBeenCalled();
    expect(markStepUp).toHaveBeenCalledTimes(1);
  });

  it("requires a local MFA administrator for SSO enablement and serializes concurrent MFA resets", async () => {
    const assurance = h.services.assurance;
    const inPolicy = <T>(work: (tx: Tx) => Promise<T>) => db.db.transaction(async (tx) => {
      await assurance.lockLocalAdministratorPolicy(tx);
      return work(tx);
    });
    const breakGlassConflict = { reasonCode: "LOCAL_MFA_ADMIN_REQUIRED" };
    const external = await fixture({ role: "admin", stepUpAt: h.clock.now() }, "saml");
    const unenrolled = await fixture({ role: "admin" });
    try {
      await expect(inPolicy(assurance.assertLocalAdministratorRemains)).rejects.toMatchObject(breakGlassConflict);
      const first = await enroll("admin");
      try {
        await expect(assurance.breakGlassHealth()).resolves.toEqual({
          localMfaAdministrators: 1, soleLocalMfaAdministratorHasPasskey: false,
        });
        await db.db.insert(assurancePasskeys).values({
          userId: first.account.userId, credentialId: "synthetic-health-check",
          credentialIndex: h.deps.crypto.blindIndex(first.account.userPublicId, "test.passkey"), publicKey: "synthetic", counter: 0, nameEnc: "synthetic",
        });
        await expect(assurance.breakGlassHealth()).resolves.toEqual({
          localMfaAdministrators: 1, soleLocalMfaAdministratorHasPasskey: true,
        });
        await db.db.delete(assurancePasskeys).where(eq(assurancePasskeys.userId, first.account.userId));
        await expect(caller(external).admin.resetMfa({ customerId: first.account.userPublicId }))
          .rejects.toMatchObject({ cause: breakGlassConflict });
        await expect(caller(external).admin.setCredential({ customerId: first.account.userPublicId, mode: "email_link" }))
          .rejects.toMatchObject({ cause: breakGlassConflict });
        await expect(inPolicy(assurance.assertLocalAdministratorRemains)).resolves.toBeUndefined();
        const second = await enroll("admin");
        try {
          await expect(assurance.breakGlassHealth()).resolves.toEqual({
            localMfaAdministrators: 2, soleLocalMfaAdministratorHasPasskey: null,
          });
          const results = await Promise.allSettled([first, second].map(({ account }) =>
            inPolicy((tx) => assurance.resetSecondFactors(account.userId, tx))));
          expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
          expect(results.find(({ status }) => status === "rejected")).toMatchObject({ reason: breakGlassConflict });
          await expect(inPolicy(assurance.assertLocalAdministratorRemains)).resolves.toBeUndefined();
        } finally {
          await db.db.update(users).set({ status: "deactivated" }).where(eq(users.id, second.account.userId));
        }
      } finally {
        await db.db.update(users).set({ status: "deactivated" }).where(eq(users.id, first.account.userId));
      }
    } finally {
      for (const { userId } of [external, unenrolled]) {
        await db.db.update(users).set({ status: "deactivated" }).where(eq(users.id, userId));
      }
    }
  });

  it("retains hourly TOTP recovery instead of permanently locking the last usable local admin", async () => {
    const { account, result, ack, recovery } = await enroll("admin");
    try {
      await caller(ack).acknowledgeRecoveryCodes({ recoverySetId: recovery.recoverySetId! });
      await db.db.update(assuranceAccounts).set({ totpFailures: 49 }).where(eq(assuranceAccounts.userId, account.userId));
      const loginMfa = caller({ ...account, pendingSteps: ["mfa_challenge"] });
      h.clock.advance(30_000);
      const codeAt = () => totp(result.secret).generate({ timestamp: +h.clock.now() });
      const wrong = () => {
        let n = 0;
        while (totpStep(result.secret, String(n).padStart(6, "0"), h.clock.now()) !== null) n += 1;
        return String(n).padStart(6, "0");
      };
      const lockedAt = h.clock.now();
      await expect(loginMfa.challenge({ method: "totp", code: wrong() })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      const read = () => db.db.select().from(assuranceAccounts).where(eq(assuranceAccounts.userId, account.userId)).limit(1);
      expect((await read())[0]).toMatchObject({ totpFailures: 49, totpLockedUntil: new Date(+lockedAt + 3_600_000) });
      expect(h.audit.named("auth.totp.locked")).toMatchObject([{ reasonCode: "LOCAL_MFA_ADMIN_COOLDOWN", severity: "ERROR" }]);
      await expect(loginMfa.challenge({ method: "totp", code: codeAt() })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect((await read())[0]).toMatchObject({ totpFailures: 49, totpLockedUntil: new Date(+lockedAt + 3_600_000) });
      h.clock.advance(3_600_000);
      await expect(loginMfa.challenge({ method: "totp", code: wrong() })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect((await read())[0]).toMatchObject({ totpFailures: 49, totpLockedUntil: new Date(+lockedAt + 7_200_000) });
      expect(h.audit.named("auth.totp.locked")).toHaveLength(2);
      h.clock.advance(3_600_000);
      await expect(loginMfa.challenge({ method: "totp", code: codeAt() })).resolves.toEqual({ ok: true });
      expect((await read())[0]).toMatchObject({ totpFailures: 0, totpLockedUntil: null });
    } finally {
      await db.db.update(users).set({ status: "deactivated" }).where(eq(users.id, account.userId));
    }
  });

  it("binds timed setup to one session, encrypts its secret and issues recovery codes only at confirmation", async () => {
    const { account, result, recovery, ack } = await enroll();
    expect(result.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(result.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    expect(recovery.recoveryCodes).toHaveLength(10);
    expect(new Set(recovery.recoveryCodes).size).toBe(10);
    expect(issue).toHaveBeenCalledTimes(1);
    const [row] = await db.db.select().from(assuranceAccounts).where(eq(assuranceAccounts.userId, account.userId));
    expect(row?.totpSecretEnc).not.toContain(result.secret);
    expect(row?.pendingTotpSecretEnc).toBeNull();
    const hashes = await db.db.select().from(assuranceRecoveryCodes).where(eq(assuranceRecoveryCodes.userId, account.userId));
    expect(hashes.every((entry) => !recovery.recoveryCodes?.includes(entry.codeHash))).toBe(true);
    await expect(caller(ack).getState()).resolves.toMatchObject({ recoveryCodesAcknowledged: false, recoveryCodesRemaining: 10 });
    await expect(caller(ack).acknowledgeRecoveryCodes({ recoverySetId: ulid() })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(caller(ack).acknowledgeRecoveryCodes({ recoverySetId: recovery.recoverySetId! })).resolves.toEqual({ ok: true });
    await expect(caller(ack).getState()).resolves.toMatchObject({ recoveryCodesAcknowledged: true, recoveryCodesRemaining: 10 });
    await expect(caller(account).beginTotpEnrollment()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects confirmation from a different session and after expiry", async () => {
    const account = await fixture({ state: "remediation", pendingSteps: ["enroll_mfa"] });
    const nextSessionId = ulid(+h.clock.now());
    const [oldSession] = await db.db.select().from(userSessions).where(eq(userSessions.publicId, account.sessionId));
    await db.db.insert(userSessions).values({
      userId: account.userId, publicId: nextSessionId, tokenHash: randomBytes(32).toString("hex"),
      csrfSecretEnc: oldSession!.csrfSecretEnc, authenticatedAt: h.clock.now(), lastSeenAt: h.clock.now(), absoluteExpiresAt: oldSession!.absoluteExpiresAt,
    });
    const { secret } = await caller(account).beginTotpEnrollment();
    const secondSession = caller({ ...account, sessionId: nextSessionId });
    await expect(secondSession.confirmTotpEnrollment({ code: totp(secret).generate({ timestamp: +h.clock.now() }) }))
      .rejects.toMatchObject({ code: "CONFLICT", cause: { reasonCode: "TOTP_SETUP_REPLACED" } });
    h.clock.advance(10 * 60_000);
    await expect(caller(account).confirmTotpEnrollment({ code: totp(secret).generate({ timestamp: +h.clock.now() }) }))
      .rejects.toMatchObject({ code: "CONFLICT", cause: { reasonCode: "TOTP_SETUP_EXPIRED" } });
    const [row] = await db.db.select().from(assuranceAccounts).where(eq(assuranceAccounts.userId, account.userId));
    expect(row?.totpSecretEnc).toBeNull();
    const refusals = h.audit.named("auth.totp.enrollment_denied");
    expect(refusals.map((event) => event.reasonCode)).toEqual(["TOTP_SETUP_REPLACED", "TOTP_SETUP_EXPIRED"]);
    expect(refusals.every((event) => event.outcome === "denied")).toBe(true);
  });

  it("lets a new sign-in replace an abandoned authenticator setup with a new secret", async () => {
    const account = await fixture({ state: "remediation", pendingSteps: ["enroll_mfa"] });
    const nextSessionId = ulid(+h.clock.now());
    const [oldSession] = await db.db.select().from(userSessions).where(eq(userSessions.publicId, account.sessionId));
    await db.db.insert(userSessions).values({
      userId: account.userId, publicId: nextSessionId, tokenHash: randomBytes(32).toString("hex"),
      csrfSecretEnc: oldSession!.csrfSecretEnc, authenticatedAt: h.clock.now(), lastSeenAt: h.clock.now(), absoluteExpiresAt: oldSession!.absoluteExpiresAt,
    });
    const abandoned = await caller(account).beginTotpEnrollment();
    // The same session resumes its own setup and sees the same key.
    await expect(caller(account).beginTotpEnrollment()).resolves.toMatchObject({ secret: abandoned.secret });
    h.clock.advance(60_000);
    const next = { ...account, sessionId: nextSessionId };
    const replacement = await caller(next).beginTotpEnrollment();
    expect(replacement.secret).not.toBe(abandoned.secret);
    expect(h.audit.named("auth.totp.enrollment_superseded")).toMatchObject([
      { outcome: "completed", reasonCode: "TOTP_SETUP_SUPERSEDED", severity: "WARN" },
    ]);
    expect(h.audit.named("auth.totp.enrollment_started")).toHaveLength(2);
    // The abandoned key no longer works anywhere, and the earlier session is told to start again.
    const oldCode = totp(abandoned.secret).generate({ timestamp: +h.clock.now() });
    await expect(caller(account).confirmTotpEnrollment({ code: oldCode }))
      .rejects.toMatchObject({ code: "CONFLICT", cause: { reasonCode: "TOTP_SETUP_REPLACED" } });
    await expect(caller(next).confirmTotpEnrollment({ code: oldCode })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    h.clock.advance(30_000);
    const recovery = await caller(next).confirmTotpEnrollment({ code: totp(replacement.secret).generate({ timestamp: +h.clock.now() }) });
    expect(recovery.recoveryCodes).toHaveLength(10);
    const [row] = await db.db.select().from(assuranceAccounts).where(eq(assuranceAccounts.userId, account.userId));
    expect(row).toMatchObject({ pendingTotpSecretEnc: null, pendingTotpSessionId: null });
    expect(row?.totpSecretEnc).not.toBeNull();
  });

  it("rejects enrollment-code replay, serializes fresh code replay, and throttles per account", async () => {
    const { account, result, code } = await enroll();
    const factor = { method: "totp", code } as const;
    await expect(h.services.assurance.verifySecondFactor(account.userId, factor)).resolves.toBe(false);
    h.clock.advance(30_000);
    const fresh = { ...factor, code: totp(result.secret).generate({ timestamp: +h.clock.now() + 30_000 }) };
    const results = await Promise.all([
      h.services.assurance.verifySecondFactor(account.userId, fresh), h.services.assurance.verifySecondFactor(account.userId, fresh),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(h.audit.named("auth.totp.replay_denied")).toHaveLength(2);
    h.rateLimiter.blocked.add("auth_high_risk");
    const blocked = () => h.services.assurance.verifySecondFactor(account.userId, fresh);
    await expect(blocked()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await expect(blocked()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const rateLimitNotes = () => h.audit.notes.filter((event) => event.eventName === "auth.rate_limited");
    expect(rateLimitNotes()).toEqual([{
      category: "security",
      eventName: "auth.rate_limited",
      action: "throttle",
      outcome: "denied",
      reasonCode: "RATE_LIMITED",
      resource: { type: "user", id: account.userId },
      attributes: { category: "auth_high_risk" },
    }]);
    h.clock.advance(10_000);
    await expect(blocked()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(rateLimitNotes()).toHaveLength(2);
  });

  function wrongTotp(secret: string) {
    const code = ["000000", "000001", "000002", "000003"]
      .find((candidate) => totpStep(secret, candidate, h.clock.now()) === null)!;
    return { method: "totp", code } as const;
  }

  it("serializes consecutive TOTP failures, escalates cooldowns, and resets after a valid proof", async () => {
    const { account, result } = await enroll();
    const verify = (factor: { method: "totp"; code: string }) =>
      h.services.assurance.verifySecondFactor(account.userId, factor);
    const [where, app] = [eq(assuranceAccounts.userId, account.userId), totp(result.secret)];
    const state = async () => (await db.db.select().from(assuranceAccounts).where(where))[0]!;
    for (let i = 0; i < 9; i++)
      await expect(verify(wrongTotp(result.secret))).resolves.toBe(false);
    expect(await state()).toMatchObject({ totpFailures: 9, totpLockedUntil: null });

    h.audit.failRecords = true;
    await expect(verify(wrongTotp(result.secret))).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    expect(await state()).toMatchObject({ totpFailures: 9, totpLockedUntil: null });
    h.audit.failRecords = false;

    const until = new Date(+h.clock.now() + 30_000);
    const failed = wrongTotp(result.secret);
    await expect(Promise.all([verify(failed), verify(failed), verify(failed)])).resolves.toEqual([false, false, false]);
    expect(await state()).toMatchObject({ totpFailures: 10, totpLockedUntil: until });
    expect(h.audit.named("auth.totp.locked")).toMatchObject([{ reasonCode: "TOTP_COOLDOWN" }]);
    expect(h.audit.recordedInTx.at(-1)).toBe(true);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: account.userId, kind: "security.totp_locked", skipEmail: true }),
      expect.anything(),
    );

    h.clock.advance(29_999);
    await expect(verify({ method: "totp", code: app.generate({ timestamp: +h.clock.now() + 30_000 }) })).resolves.toBe(false);
    expect(await state()).toMatchObject({ totpFailures: 10, totpLockedUntil: until });
    h.clock.advance(1);
    await expect(verify(wrongTotp(result.secret))).resolves.toBe(false);
    expect(await state()).toMatchObject({ totpFailures: 11, totpLockedUntil: new Date(+h.clock.now() + 60_000) });
    h.clock.advance(60_000);
    await expect(verify({ method: "totp", code: app.generate({ timestamp: +h.clock.now() }) })).resolves.toBe(true);
    expect(await state()).toMatchObject({ totpFailures: 0, totpLockedUntil: null });
    expect(h.audit.named("auth.totp.locked")).toHaveLength(1);
  });

  it("hard-locks enrolled TOTP until independently authorized replacement without disabling recovery", async () => {
    const { account, result, recovery } = await enroll();
    const where = eq(assuranceAccounts.userId, account.userId);
    const state = async () => (await db.db.select().from(assuranceAccounts).where(where))[0]!;
    await db.db.update(assuranceAccounts).set({ totpFailures: 49 }).where(where);
    await expect(h.services.assurance.verifySecondFactor(account.userId, wrongTotp(result.secret))).resolves.toBe(false);
    expect(await state()).toMatchObject({ totpFailures: 50, totpLockedUntil: null });
    expect(h.audit.named("auth.totp.locked")).toMatchObject([{ reasonCode: "TOTP_REPLACEMENT_REQUIRED" }]);
    h.clock.advance(3_600_000);
    const current = (secret: string) => ({ method: "totp", code: totp(secret).generate({ timestamp: +h.clock.now() }) }) as const;
    await expect(h.services.assurance.verifySecondFactor(account.userId, current(result.secret))).resolves.toBe(false);
    const full = { ...account, state: "full", pendingSteps: [], mfaVerifiedAt: h.clock.now() } as const;
    await expect(caller(full).stepUp({
      password: "synthetic-password", factor: { method: "recovery_code", code: recovery.recoveryCodes![0]! },
    })).resolves.toEqual({ ok: true });
    expect(await state()).toMatchObject({ totpFailures: 50, totpLockedUntil: null });

    const withStepUp = caller({ ...full, stepUpAt: h.clock.now() });
    const replacement = await withStepUp.beginTotpEnrollment();
    await withStepUp.confirmTotpEnrollment({ code: current(replacement.secret).code });
    expect(await state()).toMatchObject({ totpFailures: 0, totpLockedUntil: null });
    h.clock.advance(30_000);
    await expect(h.services.assurance.verifySecondFactor(account.userId, current(replacement.secret))).resolves.toBe(true);
  });

  it("redeems a recovery code exactly once concurrently and notifies only once", async () => {
    const { account, recovery } = await enroll();
    const factor = { method: "recovery_code", code: recovery.recoveryCodes![0]! } as const;
    const verify = () => h.services.assurance.verifySecondFactor(account.userId, factor);
    const results = await Promise.all([verify(), verify(), verify()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(h.audit.named("auth.recovery_code.redeemed")).toHaveLength(1);
    await expect(caller(account).getState()).resolves.toMatchObject({ recoveryCodesRemaining: 9 });
  });

  it("rolls back redemption when required audit is unavailable", async () => {
    const { account, recovery } = await enroll();
    const factor = { method: "recovery_code", code: recovery.recoveryCodes![0]! } as const;
    h.audit.failRecords = true;
    await expect(h.services.assurance.verifySecondFactor(account.userId, factor)).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    expect(notify).not.toHaveBeenCalled();
    h.audit.failRecords = false;
    await expect(h.services.assurance.verifySecondFactor(account.userId, factor)).resolves.toBe(true);
  });

  it("invalidates the old recovery batch on regeneration and binds explicit acknowledgment to the new batch", async () => {
    const { account, ack, recovery } = await enroll();
    await caller(ack).acknowledgeRecoveryCodes({ recoverySetId: recovery.recoverySetId! });
    const full = { ...account, state: "full" as const, pendingSteps: [], stepUpAt: h.clock.now() };
    const batch = await caller(full).regenerateRecoveryCodes();
    expect(batch.recoveryCodes).toHaveLength(10);
    expect(batch.recoverySetId).not.toBe(recovery.recoverySetId);
    await expect(h.services.assurance.verifySecondFactor(account.userId, {
      method: "recovery_code", code: recovery.recoveryCodes![0]!,
    })).resolves.toBe(false);
    await expect(caller(ack).acknowledgeRecoveryCodes({ recoverySetId: recovery.recoverySetId! })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(caller(ack).acknowledgeRecoveryCodes({ recoverySetId: batch.recoverySetId })).resolves.toEqual({ ok: true });
  });

  it("cleans expired pending TOTP and challenges without affecting active biometric credentials", async () => {
    const actor = await fixture({ stepUpAt: h.clock.now() });
    await caller(actor).beginTotpEnrollment();
    await caller(actor).beginPasskeyRegistration();
    h.clock.advance(10 * 60_000);
    await h.jobs.enqueue("assurance.prune_ceremonies", {});
    const [result] = await h.jobs.runAll();
    expect(result?.outcome).toBe("completed");
    const [row] = await db.db.select().from(assuranceAccounts).where(eq(assuranceAccounts.userId, actor.userId));
    expect(row?.pendingTotpSecretEnc).toBeNull();
    await expect(db.db.select().from(assuranceChallenges).where(eq(assuranceChallenges.userId, actor.userId))).resolves.toEqual([]);
    // Once the clean-up has removed the setup, the page is still told to show a new QR code.
    await expect(caller(actor).confirmTotpEnrollment({ code: "000000" }))
      .rejects.toMatchObject({ code: "CONFLICT", cause: { reasonCode: "TOTP_SETUP_EXPIRED" } });
  });

  it("rotates a successful sign-in challenge and step-up, and rejects password failures without consuming the factor", async () => {
    const { account, recovery } = await enroll();
    const challenge = { ...account, pendingSteps: ["mfa_challenge"] as const };
    const full = { ...account, state: "full" as const, pendingSteps: [] };
    await expect(caller(challenge).challenge({ method: "recovery_code", code: recovery.recoveryCodes![0]! })).resolves.toEqual({ ok: true });
    const password = randomBytes(28).toString("base64url");
    const factor = { method: "recovery_code", code: recovery.recoveryCodes![1]! } as const;
    vi.mocked(h.services.identity.verifyPassword).mockResolvedValueOnce(false);
    await expect(caller(full).stepUp({ password, factor })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller(full).stepUp({ password, factor })).resolves.toEqual({ ok: true });
    expect(markMfaVerified).toHaveBeenCalledWith(account.sessionId, { tx: expect.anything(), proof: "strong" });
    expect(markStepUp).toHaveBeenCalledWith(account.sessionId, { tx: expect.anything(), proof: "strong", factor: "recovery_code" });
    expect(issue).toHaveBeenCalledTimes(3);
  });

  it("D7: publishes sign-in step signals after the outcome; a failing publisher never changes the result", async () => {
    const { account, recovery } = await enroll();
    const challenge = { ...account, pendingSteps: ["mfa_challenge"] as const };
    const publish = vi.fn().mockRejectedValueOnce(new Error("protection down")).mockResolvedValue(undefined);
    (h.services.identity as unknown as { signInSignals: unknown }).signInSignals = { publish };
    const used = recovery.recoveryCodes![0]!;
    await expect(caller(challenge).challenge({ method: "recovery_code", code: used })).resolves.toEqual({ ok: true });
    await expect(caller(challenge).challenge({ method: "recovery_code", code: used })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(publish.mock.calls.map(([x]) => x)).toEqual([
      { kind: "recovery_code", outcome: "success", userId: account.userId },
      { kind: "recovery_code", outcome: "failure", userId: account.userId },
    ]);
  });

  it("rejects remediation, stale, future, wrong-role, self and unknown-target management", async () => {
    const target = await fixture();
    const now = h.clock.now();
    const actor = await fixture({ role: "admin", stepUpAt: now });
    const staff = await fixture({ role: "staff", stepUpAt: now });
    const remediation = { ...actor, state: "remediation" as const, pendingSteps: ["change_password"] as const };
    const refused = { cause: expect.objectContaining({ code: "STEP_UP_REQUIRED" }) };
    await expect(caller({ ...actor, stepUpAt: new Date(+now - 600_001) }).admin.resetMfa({ customerId: target.userPublicId })).rejects.toMatchObject(refused);
    await expect(caller({ ...actor, stepUpAt: new Date(+now + 1) }).admin.resetMfa({ customerId: target.userPublicId })).rejects.toMatchObject(refused);
    await expect(caller(remediation).listPasskeys()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(remediation).regenerateRecoveryCodes()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(remediation).beginTotpEnrollment()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(staff).admin.resetMfa({ customerId: target.userPublicId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(actor).admin.resetMfa({ customerId: actor.userPublicId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(actor).admin.resetMfa({ customerId: ulid() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller(actor).admin.resetMfa({ customerId: "tampered" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const external = await fixture({}, "saml");
    await expect(caller(actor).admin.resetMfa({ customerId: external.userPublicId })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(["email_link", "generate_temporary", "enter_temporary"] as const)("revokes all target sessions and forces change in %s mode", async (mode) => {
    const target = await fixture();
    const actor = await fixture({ role: "admin", stepUpAt: h.clock.now() });
    const customerId = target.userPublicId;
    const generated = randomBytes(24).toString("base64url");
    const result = await caller(actor).admin.setCredential(mode === "enter_temporary"
      ? { customerId, mode, password: generated } : { customerId, mode });
    expect(result.ok).toBe(true);
    if (mode === "generate_temporary") expect(result.temporaryPassword).toHaveLength(32);
    else expect(result).toEqual({ ok: true });
    const [updated] = await db.db.select().from(users).where(eq(users.id, target.userId));
    expect(updated?.mustChangePassword).toBe(true);
    if (mode === "email_link") expect(updated?.passwordHash).toBeNull();
    const liveSessions = await db.db.select().from(userSessions).where(and(eq(userSessions.userId, target.userId), isNull(userSessions.revokedAt)));
    expect(liveSessions).toHaveLength(0);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ userId: target.userId, kind: "security.credential_changed" }), expect.anything());
    expect(h.audit.recordedInTx.at(-1)).toBe(true);
    expect(JSON.stringify(h.audit.events)).not.toContain(generated);
  });

  it("keeps sessions and password unchanged on invalid temporary input or failed audit", async () => {
    const target = await fixture();
    const actor = await fixture({ role: "admin", stepUpAt: h.clock.now() });
    const customerId = target.userPublicId;
    await expect(caller(actor).admin.setCredential({ customerId, mode: "enter_temporary", password: "too-short" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    h.audit.failRecords = true;
    await expect(caller(actor).admin.setCredential({ customerId, mode: "generate_temporary" })).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    const [updated] = await db.db.select().from(users).where(eq(users.id, target.userId));
    expect(updated?.mustChangePassword).toBe(false);
    expect(updated?.passwordHash).toBeTruthy();
    const [session] = await db.db.select().from(userSessions).where(eq(userSessions.publicId, target.sessionId));
    expect(session?.revokedAt).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });

  it("refuses email reset while the selected mail route is unavailable without locking the target out", async () => {
    mailReadiness.mockResolvedValue({ ready: false });
    const target = await fixture();
    const actor = await fixture({ role: "admin", stepUpAt: h.clock.now() });
    await expect(caller(target).admin.mailReadiness()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(actor).admin.mailReadiness()).resolves.toEqual({ ready: false });
    await expect(caller(actor).admin.setCredential({ customerId: target.userPublicId, mode: "email_link" }))
      .rejects.toMatchObject({ cause: { reasonCode: "MAIL_NOT_READY" } });
    const [updated] = await db.db.select().from(users).where(eq(users.id, target.userId));
    expect(updated?.mustChangePassword).toBe(false);
    expect(updated?.passwordHash).toBeTruthy();
    const [session] = await db.db.select().from(userSessions).where(eq(userSessions.publicId, target.sessionId));
    expect(session?.revokedAt).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });

  it("refuses email reset for an unverified address without altering credentials or sessions", async () => {
    const target = await fixture();
    const actor = await fixture({ role: "admin", stepUpAt: h.clock.now() });
    await db.db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, target.userId));
    const [before] = await db.db.select().from(users).where(eq(users.id, target.userId));
    await expect(caller(actor).admin.setCredential({ customerId: target.userPublicId, mode: "email_link" }))
      .rejects.toMatchObject({ cause: { reasonCode: "TARGET_EMAIL_UNVERIFIED" } });
    const [updated] = await db.db.select().from(users).where(eq(users.id, target.userId));
    expect(updated?.mustChangePassword).toBe(false);
    expect(updated?.passwordHash).toBe(before?.passwordHash);
    const [session] = await db.db.select().from(userSessions).where(eq(userSessions.publicId, target.sessionId));
    expect(session?.revokedAt).toBeNull();
    expect(mailReadiness).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("resets MFA, makes the target re-enroll, and prevents a revoked principal from writing a new factor", async () => {
    const { account, recovery } = await enroll();
    const actor = await fixture({ role: "admin", stepUpAt: h.clock.now() });
    await expect(caller(actor).admin.resetMfa({ customerId: account.userPublicId })).resolves.toEqual({ ok: true });
    await expect(h.services.assurance.getAssuranceState(account.userId)).resolves.toEqual({
      mfaEnrolled: false, totpEnrolled: false, passkeyCount: 0, recoveryCodesAcknowledged: false,
      strongFactorEnrolled: false, recoveryCodesPending: false, method: "authenticator",
    });
    await expect(h.services.assurance.verifySecondFactor(account.userId, { method: "recovery_code", code: recovery.recoveryCodes![0]! })).resolves.toBe(false);
    await expect(caller(account).beginTotpEnrollment()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("consumes a passkey registration challenge even when verification fails and never reveals the nonce in storage", async () => {
    const actor = await fixture({ stepUpAt: h.clock.now() });
    const { challengeId, options } = await caller(actor).beginPasskeyRegistration();
    const [row] = await db.db.select().from(assuranceChallenges).where(eq(assuranceChallenges.publicId, challengeId));
    expect(row?.challengeHash).not.toBe(options.challenge);
    expect(options.rp.id).toBe(new URL(h.config.canonicalOrigin).hostname);
    const response = {
      id: "AQ", rawId: "AQ", type: "public-key" as const, clientExtensionResults: {},
      response: { clientDataJSON: "e30", attestationObject: "AQ" },
    };
    await expect(caller(actor).finishPasskeyRegistration({ challengeId, response, name: "Synthetic key" }))
      .rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(db.db.select().from(assuranceChallenges).where(eq(assuranceChallenges.publicId, challengeId))).resolves.toEqual([]);
    await expect(db.db.select().from(assurancePasskeys).where(eq(assurancePasskeys.userId, actor.userId))).resolves.toEqual([]);
  });

  it("supports a signed WebAuthn registration and authentication, binding origin, purpose, TTL and monotonic counters", async () => {
    const { account, ack, recovery } = await enroll();
    await caller(ack).acknowledgeRecoveryCodes({ recoverySetId: recovery.recoverySetId! });
    const actor: SessionPrincipal = { ...account, state: "full", pendingSteps: [], stepUpAt: h.clock.now() };
    const full = caller(actor);
    await expect(full.disableTotp()).rejects.toMatchObject({ code: "CONFLICT" });
    const device = syntheticAuthenticator(h.config.canonicalOrigin);
    const { challengeId, options } = await full.beginPasskeyRegistration();
    await expect(full.finishPasskeyRegistration({ challengeId, response: device.registration(options.challenge), name: "Synthetic key" }))
      .resolves.toEqual({ ok: true });
    const [key] = await full.listPasskeys();
    expect(key?.name).toBe("Synthetic key");
    const other = caller(await fixture({ stepUpAt: h.clock.now() }));
    await expect(other.removePasskey({ publicId: key!.publicId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(full.disableTotp()).resolves.toEqual({ ok: true });
    await expect(full.removePasskey({ publicId: key!.publicId })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(full.renamePasskey({ publicId: key!.publicId, name: "Security key" })).resolves.toEqual({ ok: true });

    const password = randomBytes(24).toString("base64url");
    async function optionsForStepUp() {
      const { challengeId: id, options: authOptions } = await full.beginPasskeyAuthentication({ purpose: "step_up" });
      return { id, challenge: authOptions.challenge };
    }
    async function submit(proof: { id: string; challenge: string }, counter: number, origin?: string) {
      return full.stepUp({ password, factor: { method: "passkey", challengeId: proof.id, response: device.authentication(proof.challenge, counter, origin) } });
    }
    const first = await optionsForStepUp();
    await expect(full.stepUp({ password, factor: { method: "passkey", challengeId: first.id, response: {
      ...device.authentication(first.challenge, 2), clientExtensionResults: { unexpected: true },
    } } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // A verification challenge can be consumed for its matching purpose only.
    const challengeCaller = caller({ ...actor, state: "remediation", pendingSteps: ["mfa_challenge"] });
    await expect(challengeCaller.challenge({
      method: "passkey", challengeId: first.id, response: device.authentication(first.challenge, 2),
    })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(submit(first, 2)).resolves.toEqual({ ok: true });
    await expect(submit(first, 3)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(submit(await optionsForStepUp(), 3, "https://wrong-origin.example.test")).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(submit(await optionsForStepUp(), 1)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(h.audit.named("auth.passkey.counter_regression")).toHaveLength(1);
    const expired = await optionsForStepUp();
    h.clock.advance(120_000);
    await expect(submit(expired, 3)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(submit(await optionsForStepUp(), 3)).resolves.toEqual({ ok: true });
    const [stored] = await db.db.select().from(assurancePasskeys).where(eq(assurancePasskeys.publicId, key!.publicId));
    expect(stored?.counter).toBe(3);
    expect(stored?.nameEnc).not.toContain("Security key");
  });

  describe("increment 17: e-mail codes", () => {
    const codeShape = /\b\d{6}\b/;

    async function withMethod(method: MfaMethod, overrides: Partial<SessionPrincipal> = {}, authSource: "local" | "saml" = "local") {
      const principal = await fixture(overrides, authSource);
      await db.db.update(users).set({ mfaMethod: method, ...(method !== "authenticator" && { mfaEmailCapableSince: h.clock.now() }) })
        .where(eq(users.id, principal.userId));
      return principal;
    }
    const atChallenge = (p: SessionPrincipal) => ({ ...p, state: "remediation" as const, pendingSteps: ["mfa_challenge"] as const, mfaVerifiedAt: null });
    const lastCode = () => sentMail.at(-1)!.code;
    function expectNoCodeLeak(...codes: string[]) {
      const audit = JSON.stringify([h.audit.events, h.audit.notes]);
      for (const code of codes) expect(audit).not.toContain(code);
      for (const event of [...h.audit.events, ...h.audit.notes]) {
        expect(JSON.stringify(event.attributes ?? {})).not.toMatch(codeShape);
      }
    }

    it("generates uniform 6-digit codes by rejection sampling and pads leading zeros", () => {
      const values = [0xffff_ffff, 7];
      const source = (size: number) => { const b = Buffer.alloc(size); b.writeUInt32BE(values.shift()!, 0); return b; };
      expect(generateEmailCode(source)).toBe("000007");
      for (let i = 0; i < 200; i += 1) expect(generateEmailCode()).toMatch(/^[0-9]{6}$/);
      expect(() => generateEmailCode(() => Buffer.from([0xff, 0xff, 0xff, 0xff]))).toThrow("EMAIL_CODE_RANDOMNESS_UNAVAILABLE");
    });

    it("sends a challenge code, verifies it once with e-mail proof, and never records the code", async () => {
      const account = atChallenge(await withMethod("email"));
      await expect(caller(account).sendEmailCode({ purpose: "challenge" }))
        .resolves.toEqual({ sent: true, expiresInSeconds: 600, resendAfterSeconds: 60 });
      const code = lastCode();
      expect(code).toMatch(/^[0-9]{6}$/);
      const [row] = await db.db.select().from(assuranceEmailCodes).where(eq(assuranceEmailCodes.userId, account.userId));
      expect(JSON.stringify(row)).not.toContain(code);
      await expect(caller(account).challenge({ method: "email_code", code })).resolves.toEqual({ ok: true });
      expect(markMfaVerified).toHaveBeenCalledWith(account.sessionId, { tx: expect.anything(), proof: "email" });
      await expect(caller(account).challenge({ method: "email_code", code })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect(h.audit.events.map((e) => e.eventName)).toEqual(expect.arrayContaining(["auth.email_code.sent", "auth.email_code.verified"]));
      expect(h.audit.events.find((e) => e.eventName === "auth.email_code.sent")?.attributes).toEqual({ purpose: "challenge", factor: "email_code" });
      expectNoCodeLeak(code);
    });

    it("binds a code to its session and purpose, expires it after 10 minutes and supersedes it on resend", async () => {
      const account = await withMethod("email");
      const other = { ...account, sessionId: (await fixture()).sessionId };
      await caller(atChallenge(account)).sendEmailCode({ purpose: "challenge" });
      const first = lastCode();
      // Another session (even of a different user) and the step-up purpose cannot redeem it.
      await expect(caller({ ...account, state: "full", pendingSteps: [] }).stepUp({ password: "synthetic-password-value", factor: { method: "email_code", code: first } }))
        .rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(caller(atChallenge(other)).challenge({ method: "email_code", code: first })).rejects.toBeDefined();
      await expect(caller(atChallenge(account)).sendEmailCode({ purpose: "challenge" }))
        .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", cause: { reasonCode: "EMAIL_CODE_RESEND_TOO_SOON", details: { retryAfterSeconds: expect.any(Number) } } });
      h.clock.advance(61_000);
      await caller(atChallenge(account)).sendEmailCode({ purpose: "challenge" });
      const second = lastCode();
      if (second !== first) {
        await expect(caller(atChallenge(account)).challenge({ method: "email_code", code: first })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      }
      h.clock.advance(10 * 60_000 + 1);
      await expect(caller(atChallenge(account)).challenge({ method: "email_code", code: second })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expectNoCodeLeak(first, second);
    });

    it("retires a code after 5 wrong attempts with uniform errors", async () => {
      const account = atChallenge(await withMethod("email"));
      await caller(account).sendEmailCode({ purpose: "challenge" });
      const code = lastCode();
      const wrong = code === "000000" ? "000001" : "000000";
      const errors = [];
      for (let i = 0; i < 5; i += 1) errors.push(await caller(account).challenge({ method: "email_code", code: wrong }).catch((e: unknown) => e));
      errors.push(await caller(account).challenge({ method: "email_code", code }).catch((e: unknown) => e));
      for (const error of errors) expect(error).toMatchObject({ code: "UNAUTHORIZED", message: (errors[0] as Error).message });
      expect(purged).toHaveLength(1);
    });

    it("escalates a delay from the 10th consecutive failure, does not extend it on probing, and keeps rolling budgets", async () => {
      const account = atChallenge(await withMethod("email"));
      for (let i = 0; i < 10; i += 1) {
        await expect(caller(account).challenge({ method: "email_code", code: "000000" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      }
      expect(h.audit.events.filter((e) => e.eventName === "auth.email_code.locked")).toHaveLength(1);
      await expect(caller(account).challenge({ method: "email_code", code: "000000" }))
        .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", cause: { reasonCode: "EMAIL_CODE_COOLDOWN", details: { retryAfterSeconds: 30 } } });
      h.clock.advance(10_000);
      await expect(caller(account).challenge({ method: "email_code", code: "000000" }))
        .rejects.toMatchObject({ cause: { reasonCode: "EMAIL_CODE_COOLDOWN", details: { retryAfterSeconds: 20 } } });
      h.clock.advance(21_000);
      await expect(caller(account).challenge({ method: "email_code", code: "000000" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(caller(account).challenge({ method: "email_code", code: "000000" }))
        .rejects.toMatchObject({ cause: { reasonCode: "EMAIL_CODE_COOLDOWN", details: { retryAfterSeconds: 60 } } });
      h.clock.advance(61_000);
      await caller(account).sendEmailCode({ purpose: "challenge" });
      await expect(caller(account).challenge({ method: "email_code", code: lastCode() })).resolves.toEqual({ ok: true });
      const [row] = await db.db.select().from(assuranceAccounts).where(eq(assuranceAccounts.userId, account.userId));
      expect(row).toMatchObject({ emailCodeFailures: 0, emailCodeLockedUntil: null });
      expect(row!.emailCodeFailureTimes).toHaveLength(11);
    });

    it("stops verification after 30 failed codes in 24 hours and sending after 20 sends or 5 in 15 minutes", async () => {
      const account = atChallenge(await withMethod("email"));
      await caller(account).sendEmailCode({ purpose: "challenge" });
      const now = +h.clock.now();
      await db.db.update(assuranceAccounts).set({ emailCodeFailureTimes: Array.from({ length: 29 }, (_, i) => now - i * 1000) })
        .where(eq(assuranceAccounts.userId, account.userId));
      await expect(caller(account).challenge({ method: "email_code", code: "000000" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(caller(account).challenge({ method: "email_code", code: lastCode() }))
        .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", cause: { reasonCode: "EMAIL_CODE_DAILY_LIMIT" } });

      const sender = atChallenge(await withMethod("email"));
      for (let i = 0; i < 5; i += 1) { await caller(sender).sendEmailCode({ purpose: "challenge" }); h.clock.advance(61_000); }
      await expect(caller(sender).sendEmailCode({ purpose: "challenge" }))
        .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", cause: { reasonCode: "EMAIL_CODE_SEND_LIMIT" } });
      const daily = atChallenge(await withMethod("email"));
      await caller(daily).sendEmailCode({ purpose: "challenge" });
      h.clock.advance(61_000);
      await db.db.update(assuranceAccounts).set({ emailCodeSendTimes: Array.from({ length: 20 }, (_, i) => +h.clock.now() - 3_600_000 - i) })
        .where(eq(assuranceAccounts.userId, daily.userId));
      await expect(caller(daily).sendEmailCode({ purpose: "challenge" }))
        .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", cause: { reasonCode: "EMAIL_CODE_DAILY_LIMIT" } });
    });

    it("applies the 60-second wait per session across purposes and the per-IP budget before any lock", async () => {
      const account = await withMethod("email");
      await caller(atChallenge(account)).sendEmailCode({ purpose: "challenge" });
      await expect(caller({ ...account, state: "full", pendingSteps: [] }).sendEmailCode({ purpose: "step_up", password: "synthetic-password-value" }))
        .rejects.toMatchObject({ cause: { reasonCode: "EMAIL_CODE_RESEND_TOO_SOON" } });
      const fresh = atChallenge(await withMethod("email"));
      const consume = h.rateLimiter.consume.bind(h.rateLimiter);
      vi.spyOn(h.rateLimiter, "consume").mockImplementation(async (category, key) =>
        key.startsWith("email_code:ip:") ? { allowed: false, retryAfterSeconds: 42 } : consume(category, key));
      await expect(caller(fresh).sendEmailCode({ purpose: "challenge" }))
        .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", cause: { reasonCode: "RATE_LIMITED", details: { retryAfterSeconds: 42 } } });
      // Refused before any assurance row was created or locked.
      await expect(db.db.select().from(assuranceAccounts).where(eq(assuranceAccounts.userId, fresh.userId))).resolves.toEqual([]);
      expect(sentMail).toHaveLength(1);
    });

    it("refuses sends for administrators, external sessions, authenticator-only accounts, unverified addresses and unready mail", async () => {
      const admin = await withMethod("authenticator", { role: "admin" });
      await db.db.update(users).set({ mfaMethod: "email" }).where(eq(users.id, admin.userId));
      await expect(caller(atChallenge(admin)).sendEmailCode({ purpose: "challenge" })).rejects.toMatchObject({ code: "FORBIDDEN", cause: { reasonCode: "EMAIL_CODE_NOT_ALLOWED" } });
      const entra = await withMethod("email", { authMethod: "entra" } as Partial<SessionPrincipal>);
      await expect(caller({ ...entra, pendingSteps: [] }).sendEmailCode({ purpose: "step_up", password: "synthetic-password-value" }))
        .rejects.toMatchObject({ cause: { reasonCode: "EMAIL_CODE_NOT_ALLOWED" } });
      const external = await withMethod("authenticator", {}, "saml");
      await db.db.update(users).set({ mfaMethod: "email" }).where(eq(users.id, external.userId));
      await expect(caller(atChallenge(external)).sendEmailCode({ purpose: "challenge" })).rejects.toMatchObject({ cause: { reasonCode: "EMAIL_CODE_NOT_ALLOWED" } });
      const appOnly = await withMethod("authenticator");
      await expect(caller(atChallenge(appOnly)).sendEmailCode({ purpose: "challenge" })).rejects.toMatchObject({ cause: { reasonCode: "EMAIL_CODE_NOT_ALLOWED" } });
      const unverified = await withMethod("email");
      await db.db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, unverified.userId));
      await expect(caller(atChallenge(unverified)).sendEmailCode({ purpose: "challenge" })).rejects.toMatchObject({ code: "CONFLICT", cause: { reasonCode: "EMAIL_NOT_VERIFIED" } });
      const notReady = await withMethod("both");
      emailMailReadiness.mockResolvedValue({ ready: false });
      await expect(caller(atChallenge(notReady)).sendEmailCode({ purpose: "challenge" })).rejects.toMatchObject({ cause: { reasonCode: "MAIL_NOT_READY" } });
      emailMailReadiness.mockResolvedValue({ ready: true });
      // R11: challenge codes only when the first pending step is the MFA challenge.
      await expect(caller({ ...notReady, state: "remediation", pendingSteps: ["acknowledge_recovery_codes"] }).sendEmailCode({ purpose: "challenge" }))
        .rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(sentMail).toHaveLength(0);
      expect(h.audit.events.filter((e) => e.eventName === "auth.email_code.send_denied").length).toBeGreaterThanOrEqual(5);
    });

    it("verifies the password before a step-up send and again at redemption, then marks e-mail step-up proof", async () => {
      const account = { ...await withMethod("both"), state: "full" as const, pendingSteps: [] };
      const password = "synthetic-password-value";
      await expect(caller(account).sendEmailCode({ purpose: "step_up" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      vi.mocked(h.services.identity.verifyPassword).mockResolvedValueOnce(false);
      await expect(caller(account).sendEmailCode({ purpose: "step_up", password })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect(sentMail).toHaveLength(0);
      await caller(account).sendEmailCode({ purpose: "step_up", password });
      const code = lastCode();
      vi.mocked(h.services.identity.verifyPassword).mockResolvedValueOnce(false);
      await expect(caller(account).stepUp({ password, factor: { method: "email_code", code } })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(caller(account).stepUp({ password, factor: { method: "email_code", code } })).resolves.toEqual({ ok: true });
      expect(markStepUp).toHaveBeenCalledWith(account.sessionId, { tx: expect.anything(), proof: "email", factor: "email_code" });
      expectNoCodeLeak(code);
    });

    it("reports method and e-mail availability, and keeps e-mail-only accounts out of the authenticator family", async () => {
      const email = { ...await withMethod("email"), stepUpAt: h.clock.now() };
      await expect(caller(email).getState()).resolves.toMatchObject({
        method: "email", mfaEnrolled: true, strongFactorEnrolled: false, emailCodeAvailable: true, emailCodeUnavailableReason: null,
      });
      await expect(caller(email).beginTotpEnrollment()).rejects.toMatchObject({ code: "FORBIDDEN", cause: { reasonCode: "AUTHENTICATOR_NOT_ALLOWED" } });
      await expect(caller(email).beginPasskeyRegistration()).rejects.toMatchObject({ cause: { reasonCode: "AUTHENTICATOR_NOT_ALLOWED" } });
      await expect(caller(atChallenge(email)).challenge({ method: "recovery_code", code: "AAAA-BBBB-CCCC" })).rejects.toBeDefined();
      const app = { ...await withMethod("authenticator"), stepUpAt: h.clock.now() };
      await expect(caller(app).getState()).resolves.toMatchObject({ method: "authenticator", emailCodeAvailable: false, emailCodeUnavailableReason: "METHOD_NOT_ALLOWED" });
      const both = { ...await withMethod("both"), stepUpAt: h.clock.now() };
      await expect(caller(both).beginTotpEnrollment()).resolves.toMatchObject({ secret: expect.any(String) });
    });

    it("lets only a delivery guard pass for the current issuance, live session and same verified mailbox", async () => {
      const account = atChallenge(await withMethod("email"));
      await caller(account).sendEmailCode({ purpose: "challenge" });
      const { issueId } = sentMail.at(-1)!;
      const user = await h.services.identity.getUser(account.userId);
      const guard = (recipientAddress: string) => h.services.assurance.canDeliverEmailCode({ issueId, userId: account.userId, recipientAddress });
      await expect(guard(user!.email)).resolves.toBe(true);
      await expect(guard("someone.else@example.test")).resolves.toBe(false);
      await db.db.update(users).set({ mfaMethod: "authenticator" }).where(eq(users.id, account.userId));
      await expect(guard(user!.email)).resolves.toBe(false);
      await db.db.update(users).set({ mfaMethod: "email" }).where(eq(users.id, account.userId));
      await db.db.update(userSessions).set({ revokedAt: h.clock.now() }).where(eq(userSessions.publicId, account.sessionId));
      await expect(guard(user!.email)).resolves.toBe(false);
    });

    it("invalidates outstanding codes on session end and prunes expired rows in the ceremony job", async () => {
      const account = atChallenge(await withMethod("email"));
      await caller(account).sendEmailCode({ purpose: "challenge" });
      const code = lastCode();
      await db.db.transaction((tx) => h.services.assurance.invalidateEmailCodesInTx(tx, { userId: account.userId, sessionIds: [account.sessionId] }));
      await expect(caller(account).challenge({ method: "email_code", code })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect(purged).toHaveLength(1);
      h.clock.advance(11 * 60_000);
      await h.jobs.enqueue("assurance.prune_ceremonies", {});
      const [result] = await h.jobs.runAll();
      expect(result).toMatchObject({ outcome: "completed", safeCounts: { expiredEmailCodes: expect.any(Number) } });
      await expect(db.db.select().from(assuranceEmailCodes).where(eq(assuranceEmailCodes.userId, account.userId))).resolves.toEqual([]);
    });

    describe("administration (D2, R1, R9, R10, R21)", () => {
      async function admin(overrides: Partial<SessionPrincipal> = {}) {
        return fixture({ role: "admin", stepUpAt: h.clock.now(), ...overrides });
      }

      it("sets a customer to e-mail codes: removes factors, revokes all sessions, invalidates codes and audits without names", async () => {
        const { account } = await enroll();
        await db.db.update(users).set({ mfaMethod: "both" }).where(eq(users.id, account.userId));
        await caller(atChallenge(account)).sendEmailCode({ purpose: "challenge" });
        const actor = await admin();
        await expect(caller(actor).admin.getMfaMethod({ customerId: account.userPublicId })).resolves.toMatchObject({
          method: "both", effectiveMethod: "both", totpEnrolled: true, emailMethodsAllowed: true, mailReady: true, self: false,
        });
        await expect(caller(actor).admin.setMfaMethod({ customerId: account.userPublicId, method: "email" }))
          .resolves.toEqual({ ok: true, method: "email", sessionsRevoked: 1 });
        await expect(h.services.assurance.getAssuranceState(account.userId)).resolves.toMatchObject({ totpEnrolled: false, method: "email", mfaEnrolled: true });
        const live = await db.db.select().from(assuranceEmailCodes).where(and(eq(assuranceEmailCodes.userId, account.userId), isNull(assuranceEmailCodes.retiredAt)));
        expect(live).toEqual([]);
        const event = h.audit.events.find((e) => e.eventName === "admin.user.mfa_method_changed");
        expect(event).toMatchObject({ category: "admin", attributes: { previous_method: "both", method: "email", factors_removed: true }, safeCounts: { revoked_count: 1 } });
        expect(JSON.stringify(event)).not.toMatch(/Synthetic User|@example\.test/);
        await expect(caller(actor).admin.setMfaMethod({ customerId: account.userPublicId, method: "email" }))
          .resolves.toEqual({ ok: true, method: "email", sessionsRevoked: 0 });
      });

      it("refuses e-mail methods for administrators, external or unverified accounts, and when mail is not ready", async () => {
        const actor = await admin();
        const otherAdmin = await admin();
        const external = await fixture({}, "saml");
        const unverified = await fixture();
        await db.db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, unverified.userId));
        const customer = await fixture();
        const set = (input: Parameters<ReturnType<typeof caller>["admin"]["setMfaMethod"]>[0]) => caller(actor).admin.setMfaMethod(input);
        await expect(set({ staffId: otherAdmin.userPublicId, method: "both" })).rejects.toMatchObject({ cause: { reasonCode: "ADMIN_REQUIRES_AUTHENTICATOR" } });
        await expect(set({ customerId: external.userPublicId, method: "email" })).rejects.toMatchObject({ cause: { reasonCode: "EXTERNAL_ACCOUNT_UNSUPPORTED" } });
        await expect(set({ customerId: unverified.userPublicId, method: "email" })).rejects.toMatchObject({ cause: { reasonCode: "EMAIL_NOT_VERIFIED" } });
        // Advisory L1: a local account with a verified Entra link is treated as external.
        const linked = await fixture();
        entraLinked.add(linked.userId);
        await expect(set({ customerId: linked.userPublicId, method: "both" })).rejects.toMatchObject({ cause: { reasonCode: "EXTERNAL_ACCOUNT_UNSUPPORTED" } });
        await expect(set({ customerId: linked.userPublicId, method: "authenticator" })).resolves.toMatchObject({ ok: true, sessionsRevoked: 0 });
        emailMailReadiness.mockResolvedValue({ ready: false });
        await expect(set({ customerId: customer.userPublicId, method: "both" })).rejects.toMatchObject({ cause: { reasonCode: "MAIL_NOT_READY" } });
        await expect(set({ customerId: actor.userPublicId, method: "authenticator" })).rejects.toMatchObject({ code: "FORBIDDEN" });
        // A customer ID cannot address a staff account and vice versa.
        await expect(set({ customerId: otherAdmin.userPublicId, method: "authenticator" })).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(set({ staffId: customer.userPublicId, method: "authenticator" })).rejects.toMatchObject({ code: "NOT_FOUND" });
        const staff = await fixture({ role: "staff", stepUpAt: h.clock.now() });
        await expect(caller(staff).admin.setMfaMethod({ customerId: customer.userPublicId, method: "authenticator" })).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(caller(staff).admin.getMfaMethod({ customerId: customer.userPublicId })).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(caller({ ...actor, stepUpAt: null }).admin.setMfaMethod({ customerId: customer.userPublicId, method: "authenticator" })).rejects.toBeDefined();
        const [row] = await db.db.select().from(users).where(eq(users.id, customer.userId));
        expect(row?.mfaMethod).toBe("authenticator");
      });

      it("R21: refuses an actor whose step-up or sign-in proof is e-mail, or whose account was ever e-mail-capable", async () => {
        const customer = await fixture();
        const emailStepUp = await admin();
        await db.db.update(userSessions).set({ stepUpProof: "email" }).where(eq(userSessions.publicId, emailStepUp.sessionId));
        const emailSignIn = await admin();
        await db.db.update(userSessions).set({ mfaProof: "email" }).where(eq(userSessions.publicId, emailSignIn.sessionId));
        const marked = await admin();
        await db.db.update(users).set({ mfaEmailCapableSince: h.clock.now() }).where(eq(users.id, marked.userId));
        for (const actor of [emailStepUp, emailSignIn, marked]) {
          const strong = { cause: { reasonCode: "STRONG_VERIFICATION_REQUIRED" } };
          await expect(caller(actor).admin.setMfaMethod({ customerId: customer.userPublicId, method: "authenticator" })).rejects.toMatchObject(strong);
          await expect(caller(actor).admin.resetMfa({ customerId: customer.userPublicId })).rejects.toMatchObject(strong);
          await expect(caller(actor).admin.setCredential({ customerId: customer.userPublicId, mode: "generate_temporary" })).rejects.toMatchObject(strong);
          await expect(caller(actor).admin.getMfaMethod({ customerId: customer.userPublicId })).rejects.toMatchObject(strong);
          await expect(caller(actor).admin.mailReadiness()).rejects.toMatchObject(strong);
        }
        // An app enrolled after an e-mail step-up does not launder the marker.
        await expect(caller(await admin()).admin.getMfaMethod({ customerId: customer.userPublicId })).resolves.toMatchObject({ method: "authenticator" });
      });

      it("promotion eligibility: refused once e-mail-capable or without an authenticator, allowed with a strong factor", async () => {
        const { account } = await enroll("staff");
        const bare = await fixture({ role: "staff" });
        const marked = await fixture({ role: "staff" });
        await db.db.update(users).set({ mfaEmailCapableSince: h.clock.now() }).where(eq(users.id, marked.userId));
        const check = (userId: number) => db.db.transaction((tx) => h.services.assurance.promotionEligibilityInTx(tx, userId));
        await expect(check(account.userId)).resolves.toEqual({ eligible: true });
        await expect(check(bare.userId)).resolves.toEqual({ eligible: false, reason: "no_authenticator" });
        await expect(check(marked.userId)).resolves.toEqual({ eligible: false, reason: "used_email_codes" });
      });
    });
  });
});
