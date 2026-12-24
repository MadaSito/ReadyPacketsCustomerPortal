/**
 * Identity module — public service surface and factory. Owner: identity module engineer.
 * Other modules import TYPES from here and reach the instance through `deps.services.identity` at call time.
 * See API.md for the contract.
 */
import type { ModuleDeps } from "../../container.js";
import { notFound, validation } from "../../core/errors.js";
import type { DbOrTx, ModuleHealth, ModuleLifecycle, SessionPrincipal, SessionResolver, Tx } from "../../core/types.js";
import type { AuthMethod, TransitionStep, UserRole } from "../../../shared/domain.js";
import type { MfaDefaultChoice, MfaMethod, MfaPendingKind, MfaProof, StepUpFactor } from "../../../shared/mfaMethod.js";
import { createAdminService, type AdminService, type CustomerListItem, type Page, type PortableCustomerFilter } from "./admin.js";
import { createBreakGlassService } from "./breakGlass.js";
import { createSsoService, type SsoService } from "./sso/service.js";
import { registerSamlMetadataCheck } from "../jobs/samlMetadata.js";
import { createAuthService, PASSWORD_RESET_JOB, type PasswordResetJob, type AuthService } from "./auth.js";
import { createCredentialService } from "./credentials.js";
import { IDENTITY_MAIL_TEMPLATES } from "./mail.js";
import { argon2ParamsFor, createPasswordHasher } from "./password/hasher.js";
import { users, type UserStatus } from "./schema.js";
import { createGates } from "./gates.js";
import { createSessionCentre, type SessionCentre } from "./sessionCentre.js";
import { createSessionPolicy, createSignInLog } from "./sessionPolicy.js";
import { createSessionService, type IssuedSession, type SessionListItem, type SessionState } from "./sessions.js";
import { createSignInSignals, type SignInSignals } from "./signals.js";
import { createTokenService } from "./tokens.js";
import { createTransitionService } from "./transitions.js";
import { createOrderRefService, type OrderOwnerRef } from "./orderRef.js";
import { createMfaMethodService, type MeMfa, type MfaMethodState, type MfaSettingsInput, type MfaSettingsView } from "./mfaMethod.js";
import { createUserRepo, eraseCustomerRefsInTx, nameAad, namePartsOf, toView, type LoadOptions, type UserView } from "./users.js";
import type { NameParts } from "./normalize.js";
import { isErasedUserRow, isLiveUserRow, isTrashedUserInTx, liveUserPredicate, lockGoneUsersInTx, type TrashedCheckOptions } from "./live.js";
import { and, eq, ne, sql } from "drizzle-orm";
import { createIdentityTrash, type IdentityTrash } from "./trash.js";
import type { TrashParticipant } from "../trash/ports.js";

/** Other modules may pass a transaction / lock, never `includeGone` (trash paths use `identity.trash`). */
export type PublicLoadOptions = Omit<LoadOptions, "includeGone">;
const publicLoad = (opts?: PublicLoadOptions): LoadOptions | undefined => (opts ? { ...(opts.tx ? { tx: opts.tx } : {}), ...(opts.forUpdate ? { forUpdate: true } : {}) } : undefined);

export type { CustomerListItem, IssuedSession, Page, PortableCustomerFilter, SessionListItem, SessionState, UserStatus, UserView };

/** Increment 12: who asked identity to end sessions (audit attribute `source`). */
export type SessionEndSource = "policy_enforcement" | "onboarding";
const SESSION_END_SOURCES: ReadonlySet<string> = new Set<SessionEndSource>(["policy_enforcement", "onboarding"]);
const END_REASON = /^[a-z][a-z0-9_]{2,39}$/;

export interface IdentityModule extends ModuleLifecycle {
  /** Authoritative session validation; consumed by the HTTP pipeline through `services.sessionResolver`. */
  sessionResolver: SessionResolver;
  /** Increment 09: a trashed or tombstoned account answers null (exactly like an unknown id). */
  getUser(userId: number, opts?: PublicLoadOptions): Promise<UserView | null>;
  getUserByPublicId(publicId: string, opts?: PublicLoadOptions): Promise<UserView | null>;
  /**
   * Batch lookup by internal id for read views (e.g. the acceptance log): one query, at most 500 distinct ids,
   * missing ids are simply absent. Returns decrypted name/e-mail — callers must hold the capability for the
   * view they render and must not log the values.
   */
  getUsersByIds(userIds: readonly number[], opts?: { tx?: DbOrTx }): Promise<Map<number, UserView>>;
  /**
   * Increment 06 D13 port (policy enforcement): ends every live session of `userId`. No capability check —
   * the caller authorizes (admin "End sessions now" needs sessions.revoke_any + step-up). Audited
   * `auth.session.revoked_all` in the same transaction. `reason` matches /^[a-z][a-z0-9_]{2,39}$/
   * (e.g. policy_deadline, policy_declined, policy_admin_ended).
   */
  endSessionsForUser(userId: number, reason: string, opts?: { tx?: Tx; source?: SessionEndSource }): Promise<{ ended: number }>;
  /**
   * Increment 12 (D3) port: ends ONE session (the initiating session of a welcome-wizard decline) inside the
   * caller's transaction. No capability check (the caller authorises, normally after
   * `transitions.assertCurrentStepInTx`). Audited `auth.session.revoked` (reasonCode = reason upper-cased,
   * attribute `source`) in `tx`; the sign-in log records `forced_end`. `{ ended: 0 }` when it was not live.
   */
  endSessionInTx(tx: Tx, sessionId: string, reason: string, opts: { source: SessionEndSource }): Promise<{ ended: number }>;
  /** Increment 06 D7: sign-in step signals to the protection module + the hashed account reference. */
  signInSignals: SignInSignals;
  /** Customer ids matching a search (e-mail exact, reference prefix, name prefix); ≤500; caller authorizes + audits. */
  findCustomerIds(query: string, opts?: { status?: UserStatus; limit?: number; tx?: DbOrTx }): Promise<number[]>;
  /**
   * Increment 16 (read-only): the customer ID the user had at instant `at`, from the append-only customer_ref_history
   * (latest row with changed_at <= at → new_reference; else earliest later row → previous_reference; else the
   * current users.customer_ref). Lets an existing order keep its storage folder after an ID change. Caller authorizes.
   */
  customerRefAt(userId: number, at: Date, opts?: { tx?: DbOrTx }): Promise<string | null>;
  /**
   * Increment 16 (internal; orders/storage): the customer ID of an order from its anchor (orders.owner_ref_history_id)
   * and createdAt. N > 0 exact owner row (else CONFLICT ORDER_REF_ANCHOR_INVALID); 0 earliest previous / current; NULL
   * timestamp rule. Erased owner → always an `erased:` value. Unknown owner → NOT_FOUND. Caller authorizes.
   */
  customerRefForOrder(userId: number, anchor: { refHistoryId?: number | null; createdAt?: Date }, opts?: { tx?: DbOrTx }): Promise<string | null>;
  /** Increment 16 (read-only): true iff `reference` is or was reserved for `userId` (current or retired). */
  isCustomerRefOwnedBy(userId: number, reference: string, opts?: { tx?: DbOrTx }): Promise<boolean>;
  verifyPassword(userId: number, password: string, opts?: { tx?: Tx }): Promise<boolean>;
  setPassword(
    userId: number,
    password: string,
    opts: { mustChange: boolean; tx?: Tx; revokeSessions?: { exceptSessionId?: string; reason: string } },
  ): Promise<void>;
  generateTemporaryPassword(): string;
  issueAdminSetPasswordLink(userId: number, opts: { tx: Tx }): Promise<{ previewLink?: string }>;
  hasActiveAdministrator(): Promise<boolean>;
  /** Service-internal (ops scripts only; never on tRPC/HTTP). See API.md. */
  provisionLocalAccount(
    input: { email: string; name: string; role: UserRole; password: string; mustChangePassword: boolean; customerRef?: string | null },
    opts: { tx: Tx; reason: "bootstrap_admin" | "demo_seed" },
  ): Promise<{ userId: number; publicId: string; customerRef: string | null }>;
  isCustomerRefAvailable(reference: string, tx?: DbOrTx): Promise<boolean>;
  /**
   * Increment 16, purge only (call in the purge transaction): replaces this user's customer IDs (reservations,
   * history, users row) with keyed erasure tokens (`erased:…`); the old IDs can never be issued again. Idempotent.
   */
  eraseCustomerRefsInTx(tx: Tx, userId: number): Promise<{ reservations: number; history: number; current: number }>;
  /** Break-glass (assurance): active local admins with verified e-mail + password, FOR UPDATE, ascending id. */
  listLocalAdministratorCandidates(tx: Tx, options?: { lock?: boolean }): Promise<number[]>;
  /** Host recovery only (ops; never tRPC/HTTP). See API.md "Break-glass". */
  recoverLocalAdministratorPassword(userId: number, password: string, opts: { tx: Tx }): Promise<{ sessionsRevoked: number }>;
  sessions: {
    /**
     * Increment 17 (R10): records what the session proved (`strong` = authenticator app, passkey, recovery code or
     * trusted Entra MFA; `email` = e-mail code). An e-mail proof never re-labels a strong session; a strong step-up
     * upgrades both proofs. `proof` is required: missing/unknown ⇒ throws (generic internal error), nothing is marked.
     */
    markMfaVerified(sessionId: string, opts: { tx?: Tx; proof: MfaProof }): Promise<IssuedSession>;
    markStepUp(sessionId: string, opts: { tx?: Tx; proof: MfaProof }): Promise<IssuedSession>;
    rotate(sessionId: string, opts?: { tx?: Tx }): Promise<IssuedSession>;
    revoke(sessionId: string, reason: string, opts?: { tx?: Tx }): Promise<void>;
    revokeAllForUser(userId: number, opts: { exceptSessionId?: string; reason: string; tx?: Tx }): Promise<number>;
    assertCurrent(
      principal: SessionPrincipal,
      tx: Tx,
      opts?: { lock?: "update" | "share" },
    ): Promise<{ pendingSteps: TransitionStep[]; role: UserRole; stepUpAt: Date | null; mfaVerifiedAt: Date | null; mfaProof?: MfaProof | null; stepUpProof?: MfaProof | null; stepUpFactor?: StepUpFactor | null }>;
    /** Increment 23 (D5.6, L4): the kept session after a self-service method change (commit transaction only). */
    keepAfterMethodChange(sessionId: string, opts: { tx: Tx; proof: MfaProof }): Promise<IssuedSession>;
    getState(sessionId: string, opts?: { tx?: DbOrTx }): Promise<SessionState | null>;
    /** Server-side only (background jobs; never tRPC/HTTP). Full principal of a live session, or throws. See API.md. */
    principalForJob(sessionId: string, expectedUserId: number, opts?: { tx?: Tx }): Promise<SessionPrincipal>;
    /** Idle policy + effective absolute expiry for identity.me. */
    timing(sessionId: string, opts?: { tx?: DbOrTx }): Promise<{ idleTimeoutSeconds: number; absoluteExpiresAt: Date } | null>;
    /** Service-internal (ops scripts only; never on tRPC/HTTP). See API.md "Ops sessions". */
    openOpsSession(userId: number, opts: { reason: "demo_seed"; tx?: Tx }): Promise<SessionPrincipal>;
    /** Increment 04 port (packages E, C). Opens its own transaction; see API.md. */
    endAllCustomers(actor: SessionPrincipal, input: { reasonCode: string }): Promise<{ ended: number }>;
  };
  transitions: {
    /** Increment 17: `mfaProof` missing ⇒ the session counts as not verified (timestamps never imply strength). */
    derive(userId: number, session?: { mfaVerifiedAt: Date | null; mfaProof?: MfaProof | null; authMethod?: AuthMethod; mfaPendingKind?: MfaPendingKind | null; mfaPendingMethod?: MfaMethod | null; tx?: DbOrTx }): Promise<TransitionStep[]>;
    /**
     * Increment 12 (D2): gate for remediation-session procedures (welcome wizard runner). Re-checks the live session
     * and re-derives the pending steps inside `tx` (users row FOR SHARE, or FOR UPDATE with `lock: "update"`, then
     * the session row). First pending step not in `allowed` ⇒ FORBIDDEN TRANSITION_STEP_NOT_AVAILABLE; stale
     * session ⇒ UNAUTHENTICATED SESSION_NOT_CURRENT.
     */
    assertCurrentStepInTx(
      principal: SessionPrincipal,
      allowed: readonly TransitionStep[],
      tx: Tx,
      opts?: { lock?: "update" | "share" },
    ): Promise<{ pendingSteps: TransitionStep[]; role: UserRole; mfaVerifiedAt: Date | null }>;
    /** Increment 12 (D2): `identity.me.welcomeHostsMfa` — see transitions.ts. Customers only; a throwing port throws. */
    welcomeHostsMfa(user: { id: number; role: UserRole }, pendingSteps: readonly TransitionStep[], tx?: DbOrTx): Promise<boolean>;
  };
  createPendingCustomer(
    input: {
      email: string; name: string; nameParts?: NameParts; customerRef?: string | null; publicId?: string; createdAt?: Date;
      trash?: { trashedAt: Date; batchId: string | null; reason: string | null; purgedAt: Date | null } | null;
      /** Increment 17: archived method; unknown → authenticator; omitted → new-customer default. */
      mfaMethod?: MfaMethod;
    },
    opts: { tx: Tx },
  ): Promise<{ userId: number; publicId: string; customerRef: string }>;
  /** Live accounts only unless `includeTrashed` (portable import planning: an account in the trash keeps its address). */
  findUserIdByEmail(
    email: string,
    opts?: { tx?: DbOrTx; includeTrashed?: boolean },
  ): Promise<{ userId: number; publicId: string; role: UserRole; status: UserStatus; trashed: boolean } | null>;
  /** Increment 09: live customers only unless `includeTrashed` (then trashed AND tombstoned rows, with `trash`). */
  portableCustomers(
    tx: DbOrTx,
    after: string | null,
    limit: number,
    publicIds?: readonly string[],
    opts?: { includeTrashed?: boolean },
  ): Promise<
    {
      userId: number;
      publicId: string; email: string; name: string; customerRef: string | null; createdAt: Date;
      /** D1: stored parts only; null while the account has not stored them. */
      firstName: string | null; lastName: string | null; preferredName: string | null;
      /** Increment 17: EFFECTIVE verification method. */
      mfaMethod: MfaMethod;
      trash: { trashedAt: Date; batchId: string | null; reason: string | null; purgeStartedAt: Date | null; purgedAt: Date | null } | null;
    }[]
  >;
  /** Increment 24 (portable picker): one page of live customers; the caller authorises and audits. See API.md. */
  portableSelectionCustomers(
    db: DbOrTx,
    filter: PortableCustomerFilter,
    page: { cursor?: string; limit: number },
  ): Promise<{ items: { publicId: string; customerRef: string | null; name: string; email: string; status: UserStatus; createdAt: Date }[]; nextCursor: string | null }>;
  /** Increment 24 (L5): the live customers a filter matches in the caller's snapshot, at most `stopAt`. */
  matchPortableCustomersInTx(db: DbOrTx, filter: PortableCustomerFilter, stopAt: number, rawBudget?: number): Promise<{ userId: number; publicId: string }[]>;
  /** Increment 09 (portable only): UNGATED reference read by internal id or public id. Never by e-mail. */
  portableCustomerRefInTx(
    tx: DbOrTx,
    key: { userId: number } | { publicId: string },
  ): Promise<{ userId: number; publicId: string; role: UserRole; trashed: boolean; trashedAt: Date | null; purgeStartedAt: Date | null; purged: boolean; purgedAt: Date | null } | null>;
  /** Increment 09 (D2): trusted customer trash functions for the trash coordinator only. See API.md "Trash". */
  trash: IdentityTrash;
  /** D1 port (orders). Name parts (derived when not stored) + customer reference. No lock, no audit. Unknown user → NOT_FOUND USER_NOT_FOUND. */
  users: {
    namePartsInTx(tx: DbOrTx, userId: number): Promise<{ firstName: string; lastName: string; preferredName: string | null; customerRef: string | null }>;
    /** Increment 16: owner row FOR UPDATE + latest history id FOR SHARE (one current read) for order creation/reassignment. */
    orderOwnerRefInTx(tx: Tx, userId: number): Promise<OrderOwnerRef>;
    /** Increment 16: anchor equal to the timestamp rule at `at` (add-ons of pre-anchor roots). Hold the owner row first. */
    refHistoryIdAtInTx(tx: Tx, userId: number, at: Date): Promise<number | null>;
    /**
     * Increment 09 (D2.5): true when the account is in the trash or a tombstone. Plain read: false for live or unknown ids.
     * `{ lock: "share" }` (mutation consumers, Tx only): locking current read held to commit; unknown → true (fail closed).
     */
    isTrashedInTx(tx: DbOrTx, userId: number, opts?: TrashedCheckOptions): Promise<boolean>;
    /**
     * Increment 27 (LD-27-1) port (orders, "last edited by"): the trimmed full name, or null when the id is unknown,
     * trashed, erased or being erased (`isErasedUserRow`), the name is empty or cannot be decrypted. Never the e-mail.
     * A deactivated (not trashed) account keeps its name. No lock, no audit.
     */
    displayNameInTx(tx: DbOrTx, userId: number): Promise<string | null>;
    /** D2.5 for mutation consumers: locks owners FOR SHARE in ascending id order; returns ids that are trashed, tombstoned or unknown. */
    lockGoneInTx(tx: Tx, userIds: readonly number[]): Promise<number[]>;
    /** Increment 17 port (assurance): stored + effective method and facts of a live account; no lock. null when gone. See API.md. */
    mfaMethodInTx(tx: DbOrTx, userId: number, opts?: { sessionId?: string }): Promise<MfaMethodState | null>;
    /** Increment 23 ports (assurance, transaction only). See API.md "Increment 23". */
    setSessionPendingInTx(tx: Tx, input: { userId: number; sessionId: string; pending: { kind: MfaPendingKind; method: MfaMethod } | null }): Promise<boolean>;
    clearSessionPendingInTx(tx: Tx, userId: number, opts?: { kind?: MfaPendingKind; exceptSessionId?: string }): Promise<string[]>;
    firstChoiceInTx(tx: Tx, userId: number, sessionId: string, opts: { commit: boolean }): Promise<{ method: MfaMethod; otherSessionIds: string[] } | null>;
    queueMethodNoticeInTx(tx: Tx, userId: number, input: { method: MfaMethod; factorsRemoved: boolean }): Promise<void>;
    stampChangeCoolingInTx(tx: Tx, userId: number): Promise<Date>;
    /**
     * Increment 17 port (assurance, transaction only): stores the method, users row FOR UPDATE, stamps the e-mail marker
     * (never clears it). Refuses email/both for administrators and external accounts. No revoke/invalidate/audit here.
     */
    setMfaMethodInTx(tx: Tx, userId: number, method: MfaMethod, opts?: { actorUserId?: number }): Promise<{ previous: MfaMethod; changed: boolean }>;
    /** Increment 17 port (assurance): may this session receive / redeem an e-mail code right now? See API.md. */
    isEmailCodeSessionLive(db: DbOrTx, input: { sessionId: string; userId: number; purpose?: string }): Promise<boolean>;
    /** Increment 17 port (assurance, review L1): true when the account has a VERIFIED Entra link. Read in the caller's tx. */
    hasVerifiedEntraLinkInTx(tx: DbOrTx, userId: number): Promise<boolean>;
    /**
     * Increment 24 port (platform configuration import, C7/M3): how many live, active accounts sign in with an
     * e-mail code only (effective method `email`: local, non-admin). Plain read in the caller's snapshot; no lock.
     */
    countEmailCodeAccountsInTx(tx: DbOrTx): Promise<number>;
  };
  searchCustomers(
    principal: SessionPrincipal,
    input: { query?: string; status?: UserStatus; cursor?: string; limit?: number },
  ): Promise<Page<CustomerListItem>>;

  /** Router-facing internals (not for other modules). */
  auth: AuthService;
  /** Increment 17: identity.me `mfa` block + the new-customer default (administrator card). */
  mfa: {
    overview(principal: SessionPrincipal): Promise<MeMfa>;
    /** Increment 23 (D2, LA3): S1/S2/S3 + notices + customersWaitingToChoose (`method` = defaultMethod, back-compat). */
    getDefault(principal: SessionPrincipal): Promise<MfaSettingsView>;
    setDefault(principal: SessionPrincipal, input: MfaDefaultChoice | MfaSettingsInput): Promise<MfaSettingsView & { changed: boolean }>;
    /**
     * Increment 23 (LA1): starts the 24-hour cooling window for moves that add e-mail. ANY future e-mail address
     * change path MUST call this in its transaction (no such path exists today).
     */
    stampChangeCoolingInTx(tx: Tx, userId: number): Promise<Date>;
  };
  admin: AdminService;
  sso: SsoService;
  centre: SessionCentre;
  listSessions(principal: SessionPrincipal): Promise<SessionListItem[]>;
}

export function createIdentityModule(deps: ModuleDeps): IdentityModule {
  const hasher = createPasswordHasher(argon2ParamsFor(deps.config.deploymentProfile));
  const repo = createUserRepo(deps);
  const tokens = createTokenService(deps);
  const transitions = createTransitionService(deps);
  const sessionPolicy = createSessionPolicy(deps);
  const signInLog = createSignInLog(deps, sessionPolicy);
  const sessions = createSessionService(deps, transitions, { policy: sessionPolicy, log: signInLog });
  const gates = createGates(deps);
  const mfa = createMfaMethodService(deps, sessions);
  const internals = { deps, hasher, repo, tokens, sessions, transitions, gates, signInLog, mfa };
  const auth = createAuthService(internals);
  const credentials = createCredentialService(internals);
  const admin = createAdminService(internals, auth);
  const orderRef = createOrderRefService(deps, repo, admin.customerRefAt);
  const breakGlass = createBreakGlassService(internals);
  const sso = createSsoService({ deps, repo, sessions, transitions, auth, gates, signInLog, authorizeInTx: admin.authorizeInTx, mfa });
  const centre = createSessionCentre({ deps, sessions, policy: sessionPolicy, authorizeInTx: admin.authorizeInTx });
  deps.jobs.register("identity.signin_log.prune", async () => {
    const removed = await centre.pruneSignInLog();
    return { outcome: "completed", safeCounts: { removed } };
  }, { retrySafe: true });
  deps.jobs.registerSchedule({ name: "identity.signin_log.prune", type: "identity.signin_log.prune", everyMs: 6 * 60 * 60_000 });
  deps.jobs.register("identity.sso.prune", async () => {
    const removed = await sso.prune();
    return { outcome: "completed", safeCounts: { removed } };
  }, { retrySafe: true });
  deps.jobs.registerSchedule({ name: "identity.sso.prune", type: "identity.sso.prune", everyMs: 60 * 60_000 });
  // Increment 07 (D10): daily SAML certificate expiry / metadata rollover check. No-op unless SAML is selected.
  registerSamlMetadataCheck(deps.jobs, async () => {
    const result = await sso.saml.dailyCheck();
    return { outcome: "completed", safeCounts: { added: result.added, alerts: result.alerts, skipped: result.skipped ? 1 : 0 } };
  });

  for (const template of IDENTITY_MAIL_TEMPLATES) deps.mailer.registerTemplate(template);
  // Public forgot-password work runs here, off the request path (review ID-04). One transaction of pure
  // database work (mail goes to the transactional outbox) ⇒ retry-safe.
  deps.jobs.register<PasswordResetJob>(
    PASSWORD_RESET_JOB,
    async (job) => {
      const outcome = await auth.dispatchPasswordReset(job.payload);
      return { outcome: "completed", safeCounts: { [outcome]: 1 } };
    },
    { retrySafe: true },
  );

  const signInSignals = createSignInSignals(deps);
  const trash = createIdentityTrash({ deps, sessions, tokens });
  const view = (row: Awaited<ReturnType<typeof repo.byId>>) => (row ? toView(deps.crypto, row) : null);

  return {
    sessionResolver: sessions.resolver,
    getUser: async (userId, opts) => view(await repo.byId(userId, publicLoad(opts))),
    getUserByPublicId: async (publicId, opts) => view(await repo.byPublicId(publicId, publicLoad(opts))),
    async getUsersByIds(userIds, opts) {
      const rows = await repo.byIds(userIds, opts);
      return new Map(rows.map((row) => [row.id, toView(deps.crypto, row)]));
    },
    verifyPassword: credentials.verifyPassword,
    setPassword: credentials.setPassword,
    generateTemporaryPassword: credentials.generateTemporaryPassword,
    issueAdminSetPasswordLink: credentials.issueAdminSetPasswordLink,
    hasActiveAdministrator: () => repo.hasActiveAdministrator(),
    provisionLocalAccount: auth.provisionLocalAccount,
    isCustomerRefAvailable: (reference, tx) => repo.isCustomerRefAvailable(reference, tx),
    eraseCustomerRefsInTx: (tx, userId) => eraseCustomerRefsInTx(deps.crypto, tx, userId, deps.clock.now()),
    listLocalAdministratorCandidates: breakGlass.listLocalAdministratorCandidates,
    recoverLocalAdministratorPassword: breakGlass.recoverLocalAdministratorPassword,
    sessions: {
      markMfaVerified: sessions.markMfaVerified,
      markStepUp: sessions.markStepUp,
      rotate: sessions.rotate,
      revoke: sessions.revoke,
      revokeAllForUser: sessions.revokeAllForUser,
      keepAfterMethodChange: sessions.keepAfterMethodChange,
      assertCurrent: sessions.assertCurrent,
      principalForJob: sessions.principalForJob,
      getState: sessions.getState,
      timing: sessions.timing,
      openOpsSession: sessions.openOpsSession,
      endAllCustomers: centre.endAllCustomers,
    },
    transitions: {
      async derive(userId, session) {
        const row = await repo.byId(userId, session?.tx ? { tx: session.tx } : {});
        if (!row) return [];
        return transitions.derive(row, session ? {
          mfaVerifiedAt: session.mfaVerifiedAt, mfaProof: session.mfaProof ?? null, ...(session.authMethod ? { authMethod: session.authMethod } : {}),
          mfaPendingKind: session.mfaPendingKind ?? null, mfaPendingMethod: session.mfaPendingMethod ?? null,
        } : undefined, session?.tx);
      },
      assertCurrentStepInTx: (principal, allowed, tx, opts) => sessions.assertCurrentStepInTx(principal, allowed, tx, opts),
      welcomeHostsMfa: (user, pendingSteps, tx) => transitions.welcomeHostsMfa(user, pendingSteps, tx),
    },
    createPendingCustomer: admin.createPendingCustomer,
    users: {
      async namePartsInTx(tx, userId) {
        const row = await repo.byId(userId, { tx });
        if (!row) throw notFound("USER_NOT_FOUND");
        const parts = namePartsOf(deps.crypto, row);
        return { firstName: parts.firstName, lastName: parts.lastName, preferredName: parts.preferredName, customerRef: row.customerRef ?? null };
      },
      orderOwnerRefInTx: orderRef.orderOwnerRefInTx,
      refHistoryIdAtInTx: orderRef.refHistoryIdAtInTx,
      isTrashedInTx: (tx, userId, opts) => isTrashedUserInTx(tx, userId, opts),
      async displayNameInTx(tx, userId) {
        try {
          const row = await repo.byId(userId, { tx, includeGone: true });
          if (!row || !isLiveUserRow(row) || isErasedUserRow(row)) return null;
          const name = deps.crypto.decrypt(row.nameEnc, nameAad(row.publicId)).trim();
          return name === "" ? null : name;
        } catch {
          return null;
        }
      },
      lockGoneInTx: (tx, userIds) => lockGoneUsersInTx(tx, userIds),
      mfaMethodInTx: mfa.mfaMethodInTx,
      setMfaMethodInTx: mfa.setMfaMethodInTx,
      setSessionPendingInTx: mfa.setSessionPendingInTx,
      clearSessionPendingInTx: mfa.clearSessionPendingInTx,
      firstChoiceInTx: mfa.firstChoiceInTx,
      queueMethodNoticeInTx: mfa.queueMethodNoticeInTx,
      stampChangeCoolingInTx: mfa.stampChangeCoolingInTx,
      isEmailCodeSessionLive: sessions.isEmailCodeSessionLive,
      hasVerifiedEntraLinkInTx: (tx, userId) => mfa.hasVerifiedEntraLinkInTx(tx, userId),
      async countEmailCodeAccountsInTx(tx) {
        const [row] = await tx.select({ n: sql<number>`count(*)` }).from(users).where(and(
          eq(users.status, "active"), ne(users.role, "admin"), eq(users.authSource, "local"), eq(users.mfaMethod, "email"), liveUserPredicate(),
        ));
        return Number(row?.n ?? 0);
      },
    },
    portableCustomerRefInTx: admin.portableCustomerRefInTx,
    trash,
    findUserIdByEmail: admin.findUserIdByEmail,
    portableCustomers: admin.portableCustomers,
    portableSelectionCustomers: admin.portableSelectionCustomers,
    matchPortableCustomersInTx: admin.matchPortableCustomersInTx,
    searchCustomers: admin.searchCustomers,
    findCustomerIds: admin.findCustomerIds,
    customerRefAt: admin.customerRefAt,
    customerRefForOrder: orderRef.customerRefForOrder,
    isCustomerRefOwnedBy: admin.isCustomerRefOwnedBy,
    async endSessionInTx(tx, sessionId, reason, opts) {
      if (!END_REASON.test(reason)) throw validation("REASON_INVALID", "A valid reason is required.");
      if (!SESSION_END_SOURCES.has(opts?.source)) throw validation("SOURCE_INVALID", "A valid source is required.");
      if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 64) return { ended: 0 };
      const ended = await sessions.revokeAny(sessionId, reason, tx);
      if (!ended) return { ended: 0 };
      await deps.audit.record(
        {
          category: "security", eventName: "auth.session.revoked", action: "revoke", outcome: "completed",
          reasonCode: reason.toUpperCase(), resource: { type: "session", publicId: sessionId }, attributes: { source: opts.source },
        },
        tx,
      );
      return { ended: 1 };
    },
    async endSessionsForUser(userId, reason, opts) {
      if (!END_REASON.test(reason)) throw validation("REASON_INVALID", "A valid reason is required.");
      const source = opts?.source ?? "policy_enforcement";
      if (!SESSION_END_SOURCES.has(source)) throw validation("SOURCE_INVALID", "A valid source is required.");
      const run = async (tx: Tx) => {
        const user = await repo.byId(userId, { tx });
        if (!user) throw notFound("USER_NOT_FOUND");
        const ended = await sessions.revokeAllForUser(userId, { reason, tx });
        await deps.audit.record(
          {
            category: "security", eventName: "auth.session.revoked_all", action: "revoke", outcome: "completed",
            reasonCode: reason.toUpperCase(), resource: { type: "user", publicId: user.publicId }, safeCounts: { sessions_revoked: ended },
            attributes: { source },
          },
          tx,
        );
        return { ended };
      };
      return opts?.tx ? run(opts.tx) : deps.db.transaction(run);
    },
    signInSignals,
    auth,
    mfa: {
      overview: (principal) => mfa.overview(principal),
      getDefault: (principal) => mfa.getDefault(principal),
      setDefault: (principal, method) => mfa.setDefault(principal, method, (tx, actor, capability) => admin.authorizeInTx(tx, actor, capability)),
      stampChangeCoolingInTx: mfa.stampChangeCoolingInTx,
    },
    admin,
    sso,
    centre,
    /** Package H: the public API reads customers through this module (customers only, audited as system). */
    init() {
      const publicApi = (deps.services as { publicApi?: { registerProvider?: (key: "customers", provider: typeof admin.apiCustomers) => void } }).publicApi;
      publicApi?.registerProvider?.("customers", admin.apiCustomers);
      // Increment 09 (D2.5): identity's part of a customer purge (tokens, sessions, SSO links).
      const trashRegistry = (deps.services as { trash?: { register?: (participant: TrashParticipant) => void } }).trash;
      trashRegistry?.register?.(trash.participant());
    },
    listSessions: (principal) => sessions.listForUser(principal.userId, principal.sessionId, principal.role),
    async health(): Promise<ModuleHealth[]> {
      const checkedAt = deps.clock.now();
      try {
        const live = await sessions.countLive();
        return [{ component: "identity.sessions", state: "ok", summary: "Session store reachable.", metrics: { live_sessions: live }, checkedAt }];
      } catch {
        return [{ component: "identity.sessions", state: "failing", summary: "Session store unreachable.", checkedAt }];
      }
    },
  };
}
