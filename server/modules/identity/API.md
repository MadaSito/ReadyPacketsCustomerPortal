# Identity module — API (v1, signatures first)

Owner: identity maintainer. Reach the instance as `deps.services.identity` (only inside methods / `init()`).
Types are exported from `server/modules/identity/index.ts`.

## Types

```ts
type UserStatus = "pending_activation" | "active" | "suspended" | "deactivated";
type AuthSource = "local" | "saml";            // only "local" is active in this release

interface UserView {                            // decrypted SERVER-SIDE view — never send whole to browsers
  id: number; publicId: string; role: UserRole; status: UserStatus;
  email: string; name: string; customerRef: string | null;
  emailVerified: boolean; authSource: AuthSource; mustChangePassword: boolean;
  hasPassword: boolean; createdAt: Date;
}

interface IssuedSession { token: string; csrfToken: string; absoluteExpiresAt: Date }
// Caller passes it to ctx.transport.issue(issued) AFTER its transaction commits.
// csrfToken = deriveSessionCsrfToken(sessionId, csrfSecret) from server/security/csrf.ts (HTTP security maintainer).
```

## Service interface (`IdentityModule`)

```ts
sessionResolver: SessionResolver;  // authoritative: token hash, revocation, idle+absolute expiry, account status, pendingSteps

getUser(userId: number, opts?: { tx?: DbOrTx; forUpdate?: boolean }): Promise<UserView | null>;
getUserByPublicId(publicId: string, opts?: { tx?: DbOrTx; forUpdate?: boolean }): Promise<UserView | null>;
// forUpdate requires tx (SELECT … FOR UPDATE — serial admin locks).

verifyPassword(userId: number, password: string, opts?: { tx?: Tx }): Promise<boolean>;   // constant-ish timing, transparent Argon2id rehash
setPassword(userId: number, password: string, opts: {
  mustChange: boolean; tx?: Tx;
  revokeSessions?: { exceptSessionId?: string; reason: string };   // omitted = no revocation
}): Promise<void>;   // enforces policy (throws DomainError VALIDATION/PASSWORD_*); retires all outstanding reset/set-password tokens
generateTemporaryPassword(): string;            // policy-compliant, 20 chars from an unambiguous alphabet
issueAdminSetPasswordLink(userId: number, opts: { tx: Tx }): Promise<{ previewLink?: string }>;
// retires prior tokens, makes the old password unusable (hash cleared), sets must_change, queues
// `auth.admin_set_password` mail in tx. Redeeming the link is the user-chosen change and clears must_change
// (integrator decision). Callers revoke sessions themselves first (lock order users → sessions → tokens).
hasActiveAdministrator(): Promise<boolean>;     // ≥1 user role=admin status=active

// SERVICE-INTERNAL — ops scripts only (scripts/ops/create-admin.ts, seed-demo.ts); never on tRPC/HTTP.
provisionLocalAccount(input: {
  email: string; name: string; role: UserRole; password: string; mustChangePassword: boolean; customerRef?: string | null;
}, opts: { tx: Tx; reason: "bootstrap_admin" | "demo_seed" }): Promise<{ userId: number; publicId: string; customerRef: string | null }>;
// ACTIVE + e-mail-verified local account, Argon2id after the normal policy (VALIDATION PASSWORD_* / CONFLICT
// EMAIL_IN_USE); no session; MFA not enrolled (first sign-in ⇒ enroll_mfa). Audit `identity.account.provisioned`
// (actor system, attributes { reason, role, must_change_password }) in the same tx (audit failure ⇒ no account).
// bootstrap_admin: role must be admin (VALIDATION BOOTSTRAP_ROLE_INVALID); CONFLICT ADMIN_EXISTS when an active
// admin exists — serialized by a per-database MySQL named lock + FOR UPDATE read of the active-admin set
// (CONFLICT BOOTSTRAP_BUSY if the lock is not obtained in 15 s). demo_seed: FORBIDDEN DEMO_SEED_FORBIDDEN in production.

sessions: {
  timing(sessionId: string, opts?: { tx?: DbOrTx }): Promise<{ idleTimeoutSeconds: number; absoluteExpiresAt: Date } | null>;
  // current idle policy (identity.session.idle_minutes) + effective absolute expiry = min(stored expiry, authenticatedAt + current absolute policy)
  // SERVICE-INTERNAL — ops scripts only (scripts/ops/seed-demo.ts); never on tRPC/HTTP. See "Ops sessions".
  openOpsSession(userId: number, opts: { reason: "demo_seed"; tx?: Tx }): Promise<SessionPrincipal>;
  markMfaVerified(sessionId: string, opts?: { tx?: Tx }): Promise<IssuedSession>;  // sets mfaVerifiedAt + rotates
  markStepUp(sessionId: string, opts?: { tx?: Tx }): Promise<IssuedSession>;       // sets stepUpAt (+mfaVerifiedAt) + rotates
  rotate(sessionId: string, opts?: { tx?: Tx }): Promise<IssuedSession>;
  revoke(sessionId: string, reason: string, opts?: { tx?: Tx }): Promise<void>;
  revokeAllForUser(userId: number, opts: { exceptSessionId?: string; reason: string; tx?: Tx }): Promise<number>;
  /** Locks users row FOR UPDATE, then the session row FOR UPDATE; throws UNAUTHENTICATED SESSION_NOT_CURRENT if
   *  revoked/expired/user not active. Use at the start of authenticated credential mutators. */
  assertCurrent(principal: SessionPrincipal, tx: Tx): Promise<{
    pendingSteps: TransitionStep[]; role: UserRole; stepUpAt: Date | null; mfaVerifiedAt: Date | null;
  }>;
  // also rejects if the persisted role or csrfSecret differs from the principal (in-flight rotation/role change);
  // returns PERSISTED authority re-derived inside tx (assurance.getAssuranceState(userId, tx)). Session-policy
  // settings are read through `tx` (never a second pool connection while a transaction is held).
  /** Service-internal (workers): current state of a session by PUBLIC id, without its token. */
  getState(sessionId: string, opts?: { tx?: DbOrTx }): Promise<{
    sessionId: string; userId: number; userPublicId: string; role: UserRole; userStatus: UserStatus;
    live: boolean;            // not revoked, not idle/absolute-expired, user active
    revokedAt: Date | null; mfaVerifiedAt: Date | null; stepUpAt: Date | null; absoluteExpiresAt: Date;
  } | null>;
};
// sessionId is the PUBLIC session id (SessionPrincipal.sessionId), never the bearer token.

transitions: {
  /** Ordered pending steps from identity state + services.assurance.getAssuranceState(userId). */
  derive(userId: number, session?: { mfaVerifiedAt: Date | null; tx?: DbOrTx }): Promise<TransitionStep[]>;
  // calls services.assurance.getAssuranceState(userId, tx)
};

createPendingCustomer(input: {
  email: string; name: string; customerRef?: string | null; publicId?: string;   // publicId = preserve portable identity
  nameParts?: { firstName: string; lastName: string; preferredName: string | null }; // D1: stored encrypted; display name "<First> <Last>"
  createdAt?: Date;                                                                 // preserve archive creation time
}, opts: { tx: Tx }): Promise<{ userId: number; publicId: string; customerRef: string }>;

isCustomerRefAvailable(reference: string, tx?: DbOrTx): Promise<boolean>;  // false for current OR retired references

// CustomerListItem = { publicId, customerRef, name, email, status, role, emailVerified, createdAt, version }
// status pending_activation, role customer (never admin/staff), NO password/MFA/session material.
// Throws CONFLICT EMAIL_IN_USE / REFERENCE_IN_USE (incl. retired references) / PUBLIC_ID_IN_USE.

findUserIdByEmail(email: string, opts?: { tx?: DbOrTx }): Promise<{ userId: number; publicId: string; role: UserRole; status: UserStatus } | null>;
// blind-index exact match. For explicit portable plan decisions ONLY — never link silently by e-mail.

portableCustomers(tx: DbOrTx, after: string | null, limit: number, publicIds?: readonly string[]):
  Promise<{ publicId: string; email: string; name: string; customerRef: string | null; createdAt: Date;
            firstName: string | null; lastName: string | null; preferredName: string | null }[]>;  // D1: stored parts only, null when not stored
// role=customer only, ordered by publicId, `after` = last publicId, limit ≤ 500.

users.namePartsInTx(tx: DbOrTx, userId: number):
  Promise<{ firstName: string; lastName: string; preferredName: string | null; customerRef: string | null }>;
// D1 (orders). Stored parts, else derived lazily (first token / last token; one token → lastName ""). No lock, no audit.
// Unknown user → NOT_FOUND USER_NOT_FOUND.

searchCustomers(principal: SessionPrincipal, input: { query?: string; status?: UserStatus; cursor?: string; limit?: number }):
  Promise<{ items: CustomerListItem[]; nextCursor: string | null }>;
// requires customers.read_all. Strategy: query containing "@" → blind-index exact e-mail match;
// otherwise customerRef prefix (case-insensitive, uppercase-normalised) OR name-index prefix (first 3 chars blind index — see below).
```

Search strategy for names: names are encrypted, so the module stores `name_search` blind indexes of the
lower-cased NFC first token prefix (3 chars). Name search therefore matches the first 3+ letters of the
first or last name token and is post-filtered after decryption within the bounded page. Documented
limitation: no substring search on encrypted names.

## tRPC procedures (`trpc.identity.*`)

| Procedure | Guard | Input → Output |
| --- | --- | --- |
| `passwordPolicy` (query) | public | → `{ minLength, maxLength }` |
| `register` | public (`auth_high_risk`) | `{ email, firstName, lastName, preferredName?, password, referralCode?, billing? }` → `{ accepted: true, previewLink? }` (uniform, never reveals existence). `billing` (D4, `shared/billingDetails.ts`, strict) is validated in full before any lookup and saved through `billingProfile.saveForUserInTx` in the same transaction only when a NEW account is created; a missing billing module means "skip saving" (audit `billing: skipped`) |
| `signIn` | public (`user_login`) | `{ email, password }` → `{ nextStep: TransitionStep \| null }` + session issued via transport |
| `verifyEmail` | public (`auth_high_risk`) | `{ token }` → `{ verified: true }` (rotates the caller's session if present) |
| `requestPasswordReset` | public (`auth_high_risk`) | `{ email }` → `{ accepted: true }` — identical in EVERY profile, never a link. Enqueues job `identity.password_reset.dispatch` `{ emailIndex }` + `attempted` audit in one tx; the retry-safe handler locks the user, checks active + local + 60 s cooldown, issues the token and queues mail |
| `resetPassword` | public (`auth_high_risk`) | `{ token, password }` → `{ reset: true }` (revokes ALL sessions; user signs in again) |
| `activateAccount` | public (`auth_high_risk`) | `{ token, password }` → `{ activated: true }` (invitation; verifies e-mail) |
| `me` (query) | session | → `{ user: { publicId, role, name, email, customerRef, status }, state, pendingSteps, nextStep, session: { idleTimeoutSeconds, absoluteExpiresAt /* ISO */ } }` |
| `resendVerification` | session | → `{ accepted: true, previewLink? }` (throttled; eligibility + 60 s cooldown under the users row lock; preview link is the caller's own) |
| `changePassword` | session (only when full or nextStep = `change_password`) | `{ currentPassword, newPassword }` → `{ nextStep }` (revokes other sessions, rotates current) |
| `signOut` | public | → `{ ok: true }` (revokes server-side session if any + transport.clear) |
| `profile.update` | protected | `{ firstName, lastName, preferredName? }` → `{ ok }` (stores the parts; display name becomes "<First> <Last>") |
| `sessions.list` (query) | protected | → `{ items: { sessionId, current, createdAt, lastSeenAt, expiresAt, userAgentSummary }[] }` |
| `sessions.revoke` | protected | `{ sessionId }` → `{ ok }` (own sessions only, else NOT_FOUND) |
| `sessions.revokeOthers` | protected | → `{ revoked: number }` |
| `admin.customers.list` (query) | staff + `customers.read_all` | `{ query?, status?, cursor?, limit? }` → page |
| `admin.customers.get` (query) | staff + `customers.read_all` | `{ customerId }` → detail (+ reference history) |
| `admin.customers.create` | admin + `customers.manage` | `{ email, firstName, lastName, preferredName?, customerRef? }` → `{ customerId, previewLink? }` (invitation) |
| `admin.customers.updateName` | admin + `customers.manage` | `{ customerId, firstName, lastName, preferredName?, expectedVersion }` → `{ version }`; CONFLICT `STALE_VERSION`; audit `admin.customer.name_updated` (no values) |
| `admin.customers.resendInvitation` | admin + `customers.manage` | `{ customerId }` → `{ previewLink? }` |
| `admin.customers.setStatus` | admin + `customers.manage` | `{ customerId, status: "active"\|"suspended"\|"deactivated", reasonCode }` |
| `admin.customers.changeReference` | admin + `customers.reference.change` (step-up) | `{ customerId, newReference, expectedVersion }` |
| `admin.customers.suggestReference` | admin + `customers.read_all` + `customers.reference.change` (fresh step-up) | `{ customerId }` → `{ reference }`. Reserves and changes nothing; one name-free audit event `admin.customer.reference_suggested`. Both capabilities are checked inside one sorted actor+target lock. Erased customers: NOT_FOUND |
| `admin.customers.standardiseReferences.preview` (query) | admin + `customers.read_all` + `customers.reference.change` (no step-up); `expensive` rate budget | → `{ toConvert, alreadyStandard, skippedNoName }` |
| `admin.customers.standardiseReferences.run` | admin + both capabilities (fresh step-up, re-checked per customer); `expensive` rate budget | `{ confirm: "CONVERT", limit: 1-100 (default 50), cursor? }` → `{ converted, failed, remaining, nextCursor, done }`. Call again with `nextCursor` until `done`. CONFLICT `STANDARDISE_BUSY` while another run is going on in this server process |
| `admin.users.revokeSessions` | admin + `sessions.revoke_any` (step-up) | `{ userId }` → `{ revoked }` |
| `admin.staff.list` (query) | admin + `staff.manage` | page of staff/admin users |
| `admin.staff.create` | admin + `staff.manage` (step-up) | `{ email, firstName, lastName, preferredName?, role }` → `{ userId, previewLink? }` |
| `admin.staff.changeRole` | admin + `staff.manage` (step-up) | `{ userId, role, expectedVersion }` (last-admin protection, revokes sessions) |

`customerId` / `userId` / `sessionId` in API payloads are always publicIds.

## Single-use links (mail templates)

| Template | Var | Link | TTL |
| --- | --- | --- | --- |
| `auth.verify_email` | `link` (sensitive), `name` | `/verify-email?token=…` | 24 h |
| `auth.password_reset` | `link` (sensitive) | `/reset-password?token=…` | 30 min |
| `auth.account_exists` | `signInLink` | `/sign-in` (no token) | — |
| `auth.invitation` | `link` (sensitive), `name` | `/activate?token=…` | 72 h |
| `auth.admin_set_password` | `link` (sensitive) | `/reset-password?token=…` | 24 h |
| `auth.password_changed` | — | — | notice |
| `auth.mfa_method_chosen` | `method` (fixed label) | — | notice, sent regardless of preferences (increment 23) |
| `auth.mfa_method_changed` | `method`, `removed` (fixed labels) | — | notice, sent regardless of preferences (increment 23) |

Tokens: 256-bit random, stored only as `crypto.hashToken`, single-use, newest-only per (user,purpose).
`previewLink` (relative app path, e.g. `/activate?token=…`) exists ONLY when `deploymentProfile === "preview"`, and only for:
(a) the verification link in the response to the `register` call that just created that account (and the
caller's own `resendVerification`), and (b) links created by an authenticated administrator action (invitation,
admin-initiated set-password) returned to that administrator. Never for `requestPasswordReset`, never in
`test`/`production` (negative tests in `identity.test.ts`). Mail idempotency key: `identity.token:<tokenId>`.

## Audit events (category security unless stated)
`auth.register.requested`, `auth.login.succeeded|failed|refused`, `auth.logout`, `auth.email.verified`,
`auth.password.reset_requested` (outcome attempted), `auth.password.reset_dispatch` (system; completed/refused), `auth.password.reset_completed|changed|set_by_admin`, `auth.session.rotated|revoked|revoked_all`,
`admin.customer.created|status_changed|reference_changed|invitation_sent` (admin), `admin.staff.created|role_changed` (admin),
`identity.customer.imported_pending` (portable_transfer).
Denials recorded durably AFTER the failed tx rolls back (outside it, so they survive; degrade to a note only if the
durable write fails; the original error is always rethrown): `auth.password.change_denied` (CURRENT_PASSWORD_INCORRECT),
`auth.token.rejected` { purpose: verify_email | password_reset | activation } (LINK_INVALID; never the token),
`auth.login.failed` CREDENTIAL_CHANGED_CONCURRENTLY (hash changed between verification and the locked re-check).
`auth.rate_limited` { category, subject: register|acct|verify|reset|pwchange } — sampled best-effort note, at most one per
subject per minute per process; the subject key itself is never recorded. `admin.customer.searched|viewed` are durable
`record()` calls awaited before any data is returned (audit unavailable ⇒ the read fails closed).

## Session activity (idle clock)
Every authenticated request the resolver accepts (background refetches included) refreshes `last_seen_at`, at most
once per 60 s. The server idle timeout therefore measures inactivity of the client, not of the person; the client's
own input-idle timer is the "user idle" signal and should sign out / warn on its own (`me.session` gives the policy).

## Ops sessions (demo seeder only)
`sessions.openOpsSession(userId, { reason: "demo_seed", tx? })` returns a FULL `SessionPrincipal` so the seeder can
call module services that run `assertCurrent`. Guarantees: FORBIDDEN `OPS_SESSION_FORBIDDEN` in production and for
any account whose `users.origin` is not `demo_seed` (or inactive); the row carries `device_summary = "ops:demo_seed"`
(unreachable via `deviceSummary()`), a 10-minute absolute expiry, mfaVerifiedAt/stepUpAt = now; its bearer token is
never returned (hash of a discarded random value) and the resolver refuses ops rows, so it cannot be used over HTTP.
`assertCurrent` waives only `enroll_mfa`, `acknowledge_recovery_codes`, `change_password` for such rows (the human
still enrols at first sign-in), and re-checks profile + origin every call. Audit `identity.session.ops_opened`
(actor system, attributes { reason, user_public_id, ttl_seconds }) in the same tx. Revoke with
`sessions.revoke(sessionId, "demo_seed_complete")`.

## Job principals (background jobs only)
`sessions.principalForJob(sessionId, expectedUserId, { tx? }) → Promise<SessionPrincipal>` re-hydrates the FULL
principal of the session that requested a job (e.g. files' ZIP archive build), so the job can call services that run
`assertCurrent`. Server-side only: never exposed on tRPC/HTTP, never returned to a browser, and the CSRF secret is
never logged or audited. Same liveness rules as `assertCurrent`: user active, idle/absolute policy live, not revoked,
session belongs to `expectedUserId`, role/authMethod/authenticatedAt/mfaVerifiedAt/stepUpAt from the persisted rows,
real decrypted CSRF secret (ops rows: same origin check and waived steps). Throws UNAUTHENTICATED
`SESSION_NOT_CURRENT` otherwise, or REMEDIATION_REQUIRED `ACCOUNT_STEP_PENDING` when account steps are pending. Does
not update `lastSeenAt`. With `tx` it locks `users` then `user_sessions` (lock order below); the job still calls
`assertCurrent` in its own transaction before acting.

## Lock ordering (all modules)
`users` row(s) → `user_sessions` row(s) → `identity_tokens` → other modules' rows (e.g. assurance account).
Exception (orders/files, agreed with the HTTP security maintainer): order-scoped mutations lock the `orders` row FIRST, then
`users` → `user_sessions` (via `assertCurrent`) → grants → files. Identity itself never locks an orders row, so the
two orders cannot interleave into a cycle with identity's own transactions.
Identity never locks another module's rows. Admin mutations lock the ACTOR and TARGET users rows together in
ascending `users.id` order (`SELECT … WHERE id IN (…) ORDER BY id FOR UPDATE`), then call `assertCurrent` and
re-check: no pending steps, persisted role grants the capability, persisted step-up ≤ 10 min for
`STEP_UP_CAPABILITIES`. Last-admin checks lock the candidate set (`role=admin AND status=active FOR UPDATE`).
Password rehash is compare-and-set on the verified hash (`WHERE id AND password_hash = <old> AND status = active`).

## Settings keys
`identity.session.idle_minutes` (default 30), `identity.session.absolute_hours` (default 12),
`identity.registration.enabled` (default true; when false `register` returns FORBIDDEN REGISTRATION_DISABLED —
admin-created invitations and provisioning are unaffected). Sign-in throttling is the rate limiter's `user_login` category
(keys `acct:<emailIndex>`; the HTTP layer adds the client-address key); other public flows use `auth_high_risk`.

## Jobs
`identity.password_reset.dispatch` — payload `{ emailIndex }` only (no address, no auth material);
idempotency key `<emailIndex>:<minute slot>`; `retrySafe: true` (pure DB work + transactional outbox mail).

## Health
`identity.sessions` — ok + active session count.

## Single sign-on (Microsoft Entra ID)

Ships **disabled**. Single tenant only (`common`/`organizations` refused). Never available in the preview profile.

Redirect URI to register in Entra (shown read-only to admins): `{canonicalOrigin}/api/identity/sso/callback`.

### HTTP routes (canonical only; `/api/auth/sso/*`, trailing slashes and case variants are not served)
| Route | Notes |
|---|---|
| `GET /api/identity/sso/start?next=` | Plain sign-in. Sets binder cookie `__Host-rp_sso` (dev `rp_sso_dev`): HttpOnly, Secure, SameSite=Lax, Path=/, 10 min. 303 to Entra (PKCE S256, state, nonce held server-side as hashes / encrypted). |
| `GET /api/identity/sso/start?ticket=` | Session-bound start (link / step_up / test) from `identity.sso.prepare`; the ticket's session must be the browser's live session. |
| `GET /api/identity/sso/callback` | Provider redirect (cross-site GET). Consumes state atomically, bound to the binder. `no-store`, `Referrer-Policy: no-referrer`. 303 to `/sso/complete?attempt=<publicId>` or `/sso/refused?reason=<SSO_*>`. |
| `POST /api/identity/sso/complete` `{attempt}` | CSRF-protected JSON. Burns the attempt first. Returns `{purpose, next, nextStep?, test?}`; sign-in signs out any existing session, then issues the new one. |

Rate-limit category: `auth_high_risk`. Access log uses route templates (no query). nginx: pass `/api/identity/sso/callback` with its raw query to the app unchanged and do not log `$request_uri`/`$args` for it.

### Two-step pattern (G-O01)
- `sign_in`: code exchanged at the callback; verified claims stored encrypted (≤ 2 min, single use).
- `link`, `step_up`, `test`: the callback **parks** the code (encrypted, aad `sso_auth_requests.code:<publicId>`, ≤ 2 min) and never exchanges it. `complete` requires the same binder, the live session equal to the initiating session and user, a full session, unchanged config epoch; only then is the code exchanged. Any mismatch fails closed and burns the attempt.

### ID-token validation
RS256 only (node:crypto), `crit` refused, kid lookup with one bounded refetch per 5 min; iss/aud/azp/tid, exp/nbf/iat (120 s skew, 10 min max age), nonce (hash compare), oid GUID. JWKS/token via egress purpose `entra_oidc` (preset must be enabled).

### Linking
By (tid, oid) only — never by e-mail. Self link (fresh step-up + Entra re-auth), admin bind by object ID (pending until the first Entra sign-in verifies it), JIT (`off` / `customers` / `staff` with an app role; never admin; daily limit). Deactivated / suspended accounts and pending local remediation (`mustChangePassword`) are refused.

### tRPC
`identity.sso.publicConfig` (public), `identity.sso.prepare({purpose, next?}) → {startUrl}`, `identity.sso.myLink`, `identity.sso.unlinkSelf`; `identity.admin.sso.{get, update, setEnabled, bindUser, unbindUser}` (capability `identity.sso.manage`). `identity.me.session.authMethod`; staff/customer list items carry `signInMethods {password, sso: "linked"|"pending"|null}`.

### Lock order (I-A02)
`[assurance policy] → sso_configuration FOR UPDATE → users (ascending id) → user_sessions → sso_identities`. Final completion re-reads the configuration under its lock and re-checks enabled / epoch / tenant / MFA trust; `updateConfig` and `setEnabled` take the same lock before the actor re-validation. A config change either precedes the completion (refused or evaluated under the new policy) or follows it (its revocation covers the new session).

### Break-glass
Admin view includes `breakGlass {localMfaAdministrators, soleLocalMfaAdministratorHasPasskey}` from assurance; enabling requires `assertLocalAdministratorRemains`. Host recovery: `recoverLocalAdministratorPassword` returns `{sessionsRevoked}`.

## Increment 04 — session centre, sign-in log, restrictions (package D)

Everything here ships **disabled** (restrictions `enabled=false`); the sign-in log and session centre are read
views and are always on for holders of the capability.

### Ports provided
```ts
// deps.services.identity.sessions
endAllCustomers(actor: SessionPrincipal, input: { reasonCode: string /* ^[A-Z][A-Z0-9_]{2,39}$ */ }): Promise<{ ended: number }>;
```
Opens its own transaction: `authorizeInTx(actor, "sessions.revoke_any")` (fresh step-up) → actor `users` row →
customer `user_sessions` rows (bounded batches). Never touches staff/admin sessions. Audited
`auth.session.ended_all_customers`; one sign-in-log `forced_end` row per session. Callers must NOT hold other
module locks (call after your own transaction commits). Every forced end (one / user / all customers) records the
acting admin explicitly on the sign-in-log row and the audit event.

```ts
// deps.services.publicApi.registerProvider("customers", …) — registered in IdentityModule.init()
list(query: ApiListQuery, caller: ApiCaller): Promise<ApiPage<CustomerDto>>; // role=customer only
get(publicId: string, caller: ApiCaller): Promise<CustomerDto | null>;      // staff/admin ⇒ null
```
Filters `status` (unknown ⇒ `VALIDATION / FILTER_INVALID`), `search` (≤ 100 chars; exact e-mail via blind index,
reference prefix, name-token prefix — same strategy as the admin customer search), `updatedSince`, cursor (id
desc). Each call is durably audited (`api.customer.listed` / `api.customer.read`, actor system, correlationId =
`caller.requestId`, key public id; never e-mail).

### Ports consumed
- `jobAdmin.maintenance.customerAccess(tx?)` (package E) — local sign-in, registration and SSO refuse customers
  with `FORBIDDEN / CUSTOMER_MAINTENANCE`; SSO refusal code `SSO_MAINTENANCE`. Authoritative call inside the
  session-creating transaction after the users row lock.
- SSO refusal codes `SSO_MAINTENANCE` / `SSO_RESTRICTED` (client messages in `sso/messages.ts`).
- `protection.clientCountry()` (package C) — stored on the session and the sign-in log; `null` = unknown.
- `referrals.attributeRegistration(code, newUserId, tx)` (package G) — optional; called only when a NEW customer
  row is created with `referralCode`. Missing module ⇒ ignored.

### tRPC
| Procedure | Guard | Notes |
|---|---|---|
| `identity.security.overview` | protected | Own live sessions (device, method, country, IP, current) + last 20 own sign-in-log rows. |
| `identity.admin.sessions.list` | admin + `sessions.read_all` (not granted to staff) | Live sessions of all users; filters `role, authMethod, country, userId`; cursor, limit ≤ 100. |
| `identity.admin.sessions.end` | admin + `sessions.revoke_any` (step-up) | `{ sessionId, reasonCode }`. Own current session refused (`OWN_SESSION`). |
| `identity.admin.sessions.endForUser` | admin + `sessions.revoke_any` (step-up) | `{ userId, reasonCode }`; keeps the actor's current session. |
| `identity.admin.sessions.endAllCustomers` | admin + `sessions.revoke_any` (step-up) | `{ reasonCode }` → `{ ended }`. |
| `identity.admin.signInLog.list` | admin + `sessions.read_all` | Filters `kind, userId, role, authMethod, country, ip, from, to`; cursor, limit ≤ 100; newest first. |
| `identity.admin.signInLog.export` (mutation) | admin + `sessions.read_all` + fresh step-up | Same filters, ≤ 5 000 rows CSV text (formula cells prefixed `'`); durably audited. |
| `identity.admin.restrictions.get` / `update` | admin + `sessions.policy.manage` (+ fresh step-up for update) | Versioned (`expectedVersion`). Update refused with `WOULD_LOCK_OUT` when the candidate would refuse the acting admin's current IP/country. |

Sign-in log kinds: `success | failure | lock | sign_out | forced_end | expiry | refused`. Rows hold user (when
known; never the typed e-mail), role, method, session id, IP (encrypted; blind index for exact-IP filter),
country, device summary, reason code, actor (forced ends). Retention 180 days (`identity.signin_log.prune`).

### Restrictions (enforced at session creation and on every request)
Concurrent sessions per user (oldest ended, `concurrency_limit`), idle / absolute lifetime per role (replace
the global settings for that role, same bounds), console IP allow-list (CIDR, staff + admin; unknown IP is
refused), country rule (`off | allow | deny`, scope `all | customers | console`, unknown-country policy).
Per-request violations end the session (`restriction_ip` / `restriction_country`). Cached ≤ 5 s per process.
Break-glass: host recovery (`recoverLocalAdministratorPassword`) also clears restrictions; `PROTECTION_DISABLED=1`
disables enforcement.

## Increment 06 — sign-in signals (D7), policy remediation (D13), profile audit (D11) (package K)

### Ports provided

- `signInSignals.publish({ kind, outcome, userId? }): Promise<void>`: never throws. Call it AFTER the transaction that decided the
  outcome. Kinds: `password | mfa | recovery_code | passkey | password_reset | sso_callback`; outcomes: `success | failure`.
  Forwards `{ ip (trusted request context), accountRef?, kind, outcome, correlationId, at }` to
  `services.protection.recordSignInSignal` when it is mounted. It never carries an e-mail, password, token or name.
- `signInSignals.forEmail(kind, outcome, email)`: the same, keyed by the sign-in identifier, including unknown accounts.
- `signInSignals.accountRefForEmail(email): string | undefined` and
  `signInSignals.accountRefForUser(userId, { tx? }): Promise<string | null>` return the keyed blind index of the normalized
  e-mail (purpose `protection.account_ref`). It is the same value as the audit attribute `account_ref`.
- `endSessionsForUser(userId, reason, { tx? }): Promise<void>` ends every session of the user. `reason` must match
  `^[a-z][a-z0-9_]{2,39}$` (e.g. `policy_deadline`, `policy_declined`, `policy_admin_ended`); otherwise it fails with VALIDATION
  `REASON_INVALID`. An unknown user fails with NOT_FOUND `USER_NOT_FOUND`. It is audited as `auth.session.revoked_all`
  (reasonCode = upper-cased reason, `source: "policy_enforcement"`).
- Batch reads (since increment 05): `getUsersByIds(ids)` (at most 500 ids; returns decrypted views for authorised callers) and
  `findCustomerIds(filter)` (customer audience ids for compliance/policy enforcement).

### Ports consumed

- `services.compliance.policyEnforcement.requiresRemediation(userId, role, tx?) → boolean` (assurance maintainer). When it is
  true, transition step `accept_policy` (always last in TRANSITION_STEPS) holds the session in remediation. It is
  evaluated on every resolve, so an extant full session past the deadline is held before any sweeper runs.
  Fail closed: the check throws if compliance is mounted without the port, if the role is missing, or if the port
  throws. Only a container without a compliance module (isolated harnesses) skips the step.
- `services.protection.recordSignInSignal(signal)` (HTTP security maintainer). Optional. The banned-IP precheck runs at the HTTP
  entry points, before credentials are examined.

### Audit attributes

- `step` (`password | password_reset | sso`) and `account_ref` on `auth.login.failed / succeeded`,
  `auth.password.reset_completed`, `auth.token.rejected` (non-verify purposes), `auth.password.change_denied` and
  `identity.sso.callback_refused / completion_refused`. `account_ref` is kept in the local store only (never sent to SIEM).
- `identity.profile.updated` carries `name_changed: true`. It records that the name changed, never the name itself (D11).

### Client

- Route `/accept-policy` (transition) and guard `STEP_PATHS.accept_policy`. The page owns the h1 and an always-visible Sign
  out. The compliance forms mount through `PolicyRemediationSlot` (app/slots.tsx). The only possible actions are reading/accepting
  or signing out (the server enforces this: only sessionProcedure endpoints that check `pendingSteps[0] === "accept_policy"`).

## Increment 07 — SAML 2.0 for Microsoft Entra ID and the Entra MFA mode (D10, package N; ADR 0062)

One tenant, one active protocol (`sso_configuration.protocol`: `oidc` default | `saml`). Both resolve to the same
identity row (`sso_identities`: provider `entra`, tenant id, object id), so links and sessions survive a switch
(the switch bumps `epoch`, so only in-flight attempts die). SP-initiated only; no single logout; no encrypted
assertions; no group claims; no IdP-initiated responses (a response without a stored InResponseTo is refused).

### HTTP (server/modules/identity/http.ts)
| Route | Handler | Notes |
| --- | --- | --- |
| `GET /api/identity/saml/metadata` | in `registerIdentityHttpRoutes` | public SP metadata XML (no keys), `Cache-Control: public, max-age=3600`; 404 unless protocol = saml |
| `GET /api/identity/saml/start?next=…` / `?ticket=…` | in `registerIdentityHttpRoutes` | same contract as `/sso/start` (Lax binder cookie, 303 to Entra HTTP-Redirect AuthnRequest). The Entra "Sign-on URL" / My Apps tile |
| `POST /api/identity/saml/acs` | `createSamlAcsHandler(services): RequestHandler` (mounted isolated by HTTP security maintainer) | expects `req.body = { SAMLResponse: string, RelayState?: string }` (flat urlencoded ≤ 256 KiB, the only CSRF/Origin exemption). No session resolution, sets no cookie, `no-store`, `no-referrer`; always 303 to `/sso/complete?attempt=<publicId>` or `/sso/refused?reason=<SSO_*>` |
`/sso/start` also dispatches to SAML when the protocol is saml, so existing buttons keep working.

### Validation (sso/saml.ts; every failure = generic refusal + audit `identity.sso.callback_refused` reason code + D7 signal)
DTD refused; base64 ≤ 256 KiB; Response status Success; exactly one Assertion in the document, a direct child, no
EncryptedAssertion; assertion signed (enveloped, one Reference), RSA-SHA256/384/512 + SHA-256/384/512 only;
signature verified by node-saml against the pinned certificates only; then, from the VERIFIED assertion bytes:
Issuer `https://sts.windows.net/<tenant>/`, `tenantid` claim = configured tenant, every AudienceRestriction contains
our Entity ID, bearer SubjectConfirmationData Recipient = ACS URL (and Response Destination when sent), exactly
one InResponseTo, Conditions NotBefore / NotOnOrAfter and IssueInstant (≤ 5 min old) with 2 min skew (deps.clock),
one AuthnStatement, `objectidentifier` GUID required. InResponseTo is consumed atomically (conditional UPDATE on
`sso_auth_requests.state_hash` = hash(request ID), status pending, protocol saml, unexpired); the assertion ID hash
is unique. ForceAuthn requests need AuthnInstant ≥ request time − skew. E-mail / NameID never find or link accounts.

### MFA mode (`entra_mfa_mode`; NULL on old rows = `trust_entra_mfa ? claim : portal`)
- `claim` (default): no portal MFA when Entra proves MFA — OIDC `amr` contains `mfa`; SAML `authnmethodsreferences`
  contains `http://schemas.microsoft.com/claims/multipleauthn` or AuthnContextClassRef ∈ `accepted_authn_contexts`.
- `entra`: the portal never asks SSO users for its factor (owner's request). Selecting it needs the typed
  confirmation `ENTRA MANAGES MFA`, a local administrator with MFA must remain, audit `identity.sso.mfa_mode_changed`
  severity WARN. The page recommends a Conditional Access "require MFA" policy for the application.
- `portal`: always the portal factor.
A stricter mode revokes live Entra sessions. Step-up for SSO users without a portal factor: OIDC `max_age=0` /
SAML `ForceAuthn="true"`, then `assurance.completeEntraStepUp` (in `entra` mode a fresh re-authentication suffices).

### Who may use SSO (`sso_allowed_roles`; NULL on old rows = every role, unchanged)
New configurations default to `["admin","staff"]`; customers opt in. A disallowed role is refused with
`SSO_ROLE_NOT_ALLOWED`; narrowing revokes live Entra sessions of the removed roles. JIT never creates an administrator:
`sso_role_mappings` (app-role value → staff | customer, ≤ 20; staff wins), plus the legacy `jit_staff_app_role`.

### Status summary (service-internal, for other modules' status cards / health)
`deps.services.identity.sso.statusSummary(tx?) → SsoStatusSummary` — unprivileged, read-only, not on tRPC/HTTP:
`{ configured, enabled, complete, availableInThisDeployment, protocol, entraMfaMode, trustedCertificates,
nearestCertificateExpiry (SAML only), metadataStatus, metadataCheckedAt, lastSignInAt, settingsPath: "/admin/sso" }`.
Never contains secrets, tenant/client ids, certificate material or user identifiers. Callers must not audit it.

### tRPC (`trpc.identity.admin.sso.*`, admin + `identity.sso.manage`, step-up as before)
- `get` → `SsoAdminView` + `protocol`, `entraMfaMode`, `acceptedAuthnContexts[]`, `allowedRoles[]`,
  `saml: { entityId, entityIdIsDefault, acsUrl, signOnUrl, metadataUrl, idpIssuer, requiredClaims[], metadataSourceUrl,
  metadataRefreshedAt, metadataStatus, certificates: SamlCertificateView[] }`, `roleMappings[]`.
- `update(input)` — `ssoConfigInput` gains `protocol`, `samlEntityId: string|null`, `entraMfaMode`,
  `entraModeConfirmation?: string`, `acceptedAuthnContexts: string[] (≤ 10 URIs)`, `allowedRoles: Role[] (≥ 1)`;
  `trustEntraMfa` is dropped from the input (still in the view, derived).
- `saml.importMetadata({ expectedVersion, url? | xml? })` — exactly one; URL https on login.microsoftonline.com for
  the configured tenant (egress purpose `entra_oidc`), XML ≤ 512 KiB; adds new signing certificates (max 2 trusted).
- `saml.addCertificate({ expectedVersion, pem })`, `saml.retireCertificate({ expectedVersion, certificateId })`.
- `roleMappings.set({ expectedVersion, mappings: [{ appRoleValue, role: "staff"|"customer" }] })`.
- `SamlCertificateView = { id, fingerprintSha256, subject, notBefore, notAfter, source, state: "trusted"|"not_yet_valid"|"expired"|"retired", daysLeft }`.
- `SsoTestResult` gains `protocol`, `claimNames[]` (names only), `mfaProven`, `mfaSkippedByMode`, `roleAllowed`, `jitRole`.

### Jobs and alerts
`identity.saml.metadata_check` (daily, via `jobs/samlMetadata.registerSamlMetadataCheck`): no-op unless protocol =
saml; refreshes the metadata URL when set (adds a rotated certificate as the second trusted one, never removes),
then emits `opsAlerts` source `certificate`, dedup key `saml_cert:<fingerprint>:<30d|7d|1d|expired>` (warning / error /
critical / critical) and `saml_metadata:refresh` on failure; resolves them when the certificate is retired or the
refresh succeeds.

### Audit (category admin unless stated)
`identity.sso.config_updated` (+ `protocol`, `mfa_mode`, `allowed_roles`), `identity.sso.mfa_mode_changed` (WARN for
`entra`), `identity.sso.saml_certificate_added|retired`, `identity.sso.saml_metadata_imported|refreshed|refresh_failed`,
`identity.sso.role_mappings_updated`; security: `identity.sso.callback_refused` (`protocol: saml`), `auth.login.succeeded`
(+ `mfa_basis: claim|entra_mode|none`).

## Increment 08 — D1 names

- Name parts: first and last required, preferred optional (blank → null); each NFC-normalised, whitespace-collapsed,
  at most 50 UTF-16 code units; control characters, `<` `>` and bidi overrides/isolates/marks refused (ZWJ/ZWNJ allowed).
  `name_enc` stays the full display name "<First> <Last>" (≤ 101 units) for search, invoices, legal and billing contexts.
- Accounts from before 08 have no stored parts: they are derived lazily (first token / last token; one token → last "")
  and stored at the next profile save or admin name edit.
- Greeting (mail `vars.name` for `auth.verify_email` and `auth.invitation`, `identity.me.user.greetingName`): preferred
  name, else first name. All identity mail is addressed `to: { userId }`; `auth.account_exists` has no name variable.
- `identity.me.user` and `getUser()` add `firstName`, `lastName`, `preferredName`, `greetingName` (and `namePartsStored`).
- SSO JIT: OIDC `given_name`/`family_name`, SAML `…/claims/givenname` and `…/claims/surname` when present; else the
  display name split; else the e-mail local part as first name. Name claims never affect linking or roles.
- Backward compatible: `register`, `profile.update`, `admin.customers.create` and `admin.staff.create` still accept the
  pre-08 single `name` (1–120) instead of `firstName` + `lastName` (never both). The display name is then stored as
  given and the parts are derived lazily; a legacy `profile.update` clears any stored parts.

## Increment 09 — D2 Trash (customers side)

Identity owns the `users` trash columns (`trashed_at`, `trashed_by_user_id`, `trash_batch_id`, `trash_reason`, `purge_started_at`, `purged_at`; index `users_trashed_idx`). The trash coordinator (`server/modules/trash`) is the only caller of the write functions and emits every `customer.trashed | restored | purge_started | purged` audit event inside its transaction. Identity emits none of them.

### Gate (live.ts)
- `liveUserPredicate(table = users): SQL` gives `trashed_at IS NULL AND purged_at IS NULL`. Reuse it in any query that joins `users`.
- `isLiveUserRow(row)` is the same check for a row already loaded.
- `services.identity.users.isTrashedInTx(tx, userId)` returns true when the account is trashed or tombstoned, and false for unknown ids.
- Mutation consumers (the owner must stay live until their commit): `services.identity.users.isTrashedInTx(tx, userId, { lock: "share" })` or `services.identity.users.lockGoneInTx(tx, userIds)`. These require a Tx.
  - They do a locking current read (`FOR SHARE`, in ascending id order) that is held until commit. A concurrent trash or purge (`FOR UPDATE`) waits.
  - An unknown id counts as gone (fails closed).
  - `lockGoneInTx` returns the ids that are trashed, tombstoned or unknown; an empty result means every owner is live.
  - Lock order: users first, then the owned rows.
- Increment 27 (LD-27-1): `services.identity.users.displayNameInTx(tx, userId)` returns the trimmed full name for "last edited by", or null when the id is unknown, the account is trashed, or its name is erased or being erased (`isErasedUserRow` in live.ts: `purged_at` or `purge_started_at` set; the one definition, structural only, also used by order references and the customer-reference conversion, whose SQL twin is `erasedSql`; a `PURGED` reason code alone never counts, LD-25-12), or the name is empty or unreadable. It never returns the e-mail address. A deactivated account that is not trashed keeps its name. No lock and no audit.
- The repo's `one()` and `byIds()` filter to live accounts by default. Only identity-internal callers pass `includeGone`. `getUser` and `getUserByPublicId` strip that option, so they return null for a trashed or tombstoned account.
- Gated paths:
  - sign-in and password reset (through the repo)
  - session resolution (`sessions.isLive`)
  - token consume (invitation, verification and reset)
  - admin list, detail, status change and resend invitation
  - the customer picker and search
  - the public API customers provider
  - SSO sign-in
- The sign-in log (security centre) hides gone accounts: their kept events show `user: null`, and filtering by their ID matches nothing, exactly as for an unknown ID.
- Password-reset jobs are bound at intake to the immutable `userId` that owned the address (null if there was none). Dispatch serves only that id, so a job queued before a purge never reaches an account registered later on the freed address. A job with no bound id fails closed.
- Each gated path answers exactly as it would for an unknown id or address, so there is no existence oracle. Registration and SSO provisioning check collisions against gone accounts too. Until the tombstone commits, a trashed address gets the same uniform response, no mail is sent, and the audit records reason `TRASHED_ACCOUNT`.

### Coordinator functions (`services.identity.trash`, created by trash.ts)
- `resolveCustomerInTx(tx, publicId)` and `resolveCustomerByIdInTx(tx, id)` are ungated and match customers only.
- `trashCustomerInTx(tx, userId, { actor, batchId, reason? })` returns `{ publicId, customerRef, changed, sessionsRevoked }`.
  - It accepts role customer only. Any other role gets `CUSTOMER_NOT_FOUND`.
  - The account must be suspended. Otherwise it fails with 409 `CUSTOMER_NOT_SUSPENDED` ("Suspend this account first.").
  - It can also fail with `ALREADY_IN_TRASH` (another batch) or `TRASH_STATE_CHANGED` (the CAS lost).
  - On success it revokes all sessions (reason `account_trashed`) and retires all tokens. It is idempotent per batch.
- `restoreCustomerInTx(tx, userId, { actor, batchId })` brings the account back still suspended.
  - It can fail with `PURGE_IN_PROGRESS` or `TRASH_BATCH_MISMATCH`.
  - It is a no-op when the account is not in the trash.
- `markPurgeStartedInTx(tx, userId, { batchId, runId?, actor? })` can fail with `NOT_IN_TRASH`. It is idempotent.
- `tombstoneCustomerInTx(tx, userId, { runId, actor? })` returns `{ publicId, changed, erased }`. It fails with `PURGE_NOT_STARTED` if the purge was not claimed first.
  - Personal fields are overwritten ("Deleted account", `deleted-<ulid>@tombstone.invalid`, a new blind index), which frees the address.
  - It deletes tokens, sessions, SSO identities and SSO auth requests.
  - It keeps `id`, `public_id` and `customer_ref`.
- `listTrashedCustomers(query, db)` is capped at 1000 rows. Each item is `{ id, publicId, customerRef, trashedAt, trashedByUserId, trashedByPublicId, batchId, reason, purgeStartedAt }`, with no names or e-mail.
- `getCustomerTrashMetaByIds(ids, db)`.
- `TrashActor` is `{ kind: "user"; userId; publicId; sessionId? } | { kind: "system"; job }`.
- Concurrency: every write uses `SELECT … FOR UPDATE` plus a CAS on the version and trash columns, and checks affectedRows. Restore and purge have exactly one winner.

### Participant
`init()` calls `deps.services.trash?.register?.(trash.participant())` with module `identity`.
- `summarize` returns `{ sessions, ssoLinks }`.
- `purge(entity, run)` erases sessions, tokens and SSO data in a single transaction. Its first statement is `run.assertCurrentInTx(tx)`, the D2.8 fence: a lost fence throws `PURGE_FENCE_LOST` and changes nothing. It makes no external provider calls and is idempotent.
- MFA, recovery codes and passkeys are erased by the assurance participant, never here.

### Portable ports
- `findUserIdByEmail(email, { includeTrashed? })` returns `trashed`.
- `portableCustomers(…, { includeTrashed? })` returns live accounts by default. With `includeTrashed`, items gain `userId` and `trash`.
- `portableCustomerRefInTx` is ungated.
- `createPendingCustomer(…, { trash })` imports either an in-trash account (suspended and gated) or a tombstone (address free).

### Client
`CustomerDetailPage` has an admin-only Card titled "Trash".
- The button reads "Move to trash" (`MOVE_TO_TRASH_LABEL`). It is disabled unless the account is suspended, and then shows the visible reason "Suspend this account first" (`TRASH_BLOCKED_REASON`) through `aria-describedby="customer-trash-help"`.
- The button opens `MoveToTrashDialog` from `@/features/trash/TrashDialogs` (cross-feature import allowed by D2.7). It passes `itemLabel = customerRef ?? publicId` and never the e-mail.
- D1: e-mail addresses use `EmailLink` from `@/ui` in CustomerDetail, Customers, Staff and AdminSessions.

## Increment 12 — welcome wizard (D2 identity part)

**Transition step.** `TRANSITION_STEPS` = `verify_email`, `mfa_challenge`, `enroll_mfa`, `acknowledge_recovery_codes`, `change_password`, `complete_onboarding`, `accept_policy`. `complete_onboarding` comes after every security step, so a password-only session can never accept or decline a policy, queue an automation or end a session through the wizard.

**Port consumed** (`transitions.ts` `OnboardingPort`, owner integrations maintainer, at `deps.services.onboarding.port`):
- `requiresOnboarding(userId, role, tx?, { userCreatedAt })` and `hasPreMfaIntro(userId, tx?)`.
- They are called for customers only. Staff and administrators are never asked, so an administrator can always sign in and switch the wizard off.
- No onboarding module in the container means no step. If the module is mounted without the port, or the port throws, the session is refused (fail closed, as with `accept_policy`).
- Host break-glass: `ONBOARDING_DISABLED=1` (`config.onboardingDisabled`) makes the port return false; this is implemented in the port, not here.
- Operations demo sessions waive the step (`OPS_WAIVABLE_STEPS`).
- `TransitionFacts.onboardingRequired` feeds `deriveSteps`.

**`identity.me.welcomeHostsMfa: boolean`.** It is true only when all of these hold:
- the caller is a customer;
- the first pending step is `enroll_mfa` or `acknowledge_recovery_codes`;
- `hasPreMfaIntro` is true.

The client guard then hosts those two steps on `/welcome`, which is also canonical for `complete_onboarding`. The standalone `/mfa/enrol` page stays reachable.

**`transitions.assertCurrentStepInTx(principal, allowed, tx, { lock?: "share" | "update" })`** is the gate for remediation-session procedures (the welcome wizard runner).
- It locks the users row (FOR SHARE by default, FOR UPDATE with `lock: "update"`) and then the session row.
- It runs the same liveness, role, auth-method and CSRF checks as `sessions.assertCurrent`, then re-derives the pending steps inside the transaction.
- Returns `{ pendingSteps, role, mfaVerifiedAt }`.
- Errors:
  - the first step is not in `allowed`: `FORBIDDEN TRANSITION_STEP_NOT_AVAILABLE`;
  - the session is stale: `UNAUTHENTICATED SESSION_NOT_CURRENT`.

**`endSessionInTx(tx, sessionId, reason, { source })`** ends ONE session (the one that started a decline) in the caller's transaction.
- `reason` must match `^[a-z][a-z0-9_]{2,39}$`, e.g. `onboarding_declined`. `source` is `"policy_enforcement" | "onboarding"`.
- It writes the audit event `auth.session.revoked` (reasonCode = upper-cased reason, attribute `source`) in `tx`, and the sign-in log records `forced_end`.
- Returns `{ ended: 0 | 1 }`.
- It does not clear the cookie: the router calls `ctx.transport.clear()`.

**`endSessionsForUser(userId, reason, { tx?, source? })`**: `source` defaults to `"policy_enforcement"` (audit attribute `source`).

**Client.**
- `MfaEnrolmentSlot({ onComplete, showHeading? })` in `client/src/app/slots.tsx` is the authenticator enrolment body extracted to `features/auth/components/MfaEnrolmentPanel.tsx`. It shows the QR code, code confirmation and then the recovery codes, using assurance's unchanged procedures and unchanged text.
  - `/mfa/enrol` uses the same panel.
  - A failing slot renders nothing, so the host keeps Sign out and a link to `/mfa/enrol` visible.
- Guard helpers: `stepPathsFor(step, welcomeHostsMfa)` and `stepPath(step, welcomeHostsMfa)`.

## Customer ID format (increment 16)

- New customer IDs are `RPCUS-` + NAME7 + `-` + RAND8, 22 characters, `/^RPCUS-[A-Z0-9]{7}-[A-Z0-9]{8}$/` (`GENERATED_CUSTOMER_REF_PATTERN` in `shared/customerRef.ts`). Example: John Smithsonville → `RPCUS-JOHSMIT-F8DU0JR2`.
  - NAME7 = first 3 folded characters of the first name + first 4 of the last name, padded with `X`. Folding is the same as for order numbers (NFKD, strip marks, upper case, keep A-Z0-9). The preferred name is ignored.
  - RAND8 comes from the OS cryptographic random source with rejection sampling. Uniqueness goes through `customer_ref_reservations`, with up to 6 attempts and then UNAVAILABLE `REFERENCE_GENERATION_FAILED` ("A customer ID could not be generated. Please try again.").
  - The ID is frozen once assigned: renaming a customer never changes it. It contains letters from the name, so treat it like a name: never put it in logs or audit attributes.
  - IDs typed by an admin stay free-form (`CUSTOMER_REF_PATTERN`, 3-32 characters). Order numbers are unchanged.
- Bulk conversion (`standardiseReferences`): every change goes through the same routine as `changeReference` with reasonCode `FORMAT_STANDARDISED` (old ID retired and still reserved, history row, per-customer audit). Each run writes one summary event, `admin.customer.references_standardised`, with counts only.
  - Erased customers are skipped. Trashed, suspended and pending customers are converted. Customers with no usable name are counted in `skippedNoName`.
  - Concurrency: an in-memory single-flight flag (5-minute bound) per server process. There is no database lock and no pinned connection, and it works with a database pool of 1. Runs on separate processes stay safe through the per-customer row lock and the reservation table (tested).
- Search: an exact retired customer ID still finds its customer (admin customer search).
- Internal reads (not on tRPC; the caller authorises): `admin.customerRefAt(userId, at, { tx? })` gives the ID that was current at `at`; `admin.isCustomerRefOwnedBy(userId, reference, { tx? })` is true if the ID is or was this customer's, including after erasure.

### Erasure tokens (purge)

- `eraseCustomerRefsInTx(tx, userId)` → `{ reservations, history, current }` (counts only). Call it inside the purge transaction. It replaces the user's customer IDs in the reservations (also marked retired) and both history columns with erasure tokens, and sets `users.customer_ref` to NULL, so readers show "Deleted account" / "No customer ID". If the current ID had no reservation row, a retired token row is added. It is idempotent.
- Token = `erased:` + 25 lowercase base32 characters (125 bits) of the installation pseudonym HMAC (`crypto.pseudonym`), purpose `identity.customer_ref.erased`. The pseudonym root lives for the lifetime of the installation and does not change when the data keys or blind-index key rotate, so the token keeps matching after any such rotation. `RP_PSEUDONYM_KEY` must never be rotated, or erased IDs could be issued again. That makes 32 characters, which fits varchar(32). The token is keyed and one-way. The `:` and lower case mean it never matches `CUSTOMER_REF_PATTERN` or an upper-cased typed ID.
- `reserveRef`, `isCustomerRefAvailable` (used by sign-up, suggest, the bulk conversion, changeReference and import planning) and `isCustomerRefOwnedBy` also match the token. An erased customer's ID can never be issued again.
- After a purge, `customerRefAt` returns the token, including for a customer who never changed ID (taken from the reservation table). Callers must treat a value starting with `erased:` as "customer deleted" and never use it in a path, folder name or payload.
- Kept by decision: issued invoices and receipts keep `customer_ref_snapshot` after a purge, like the rest of those retained legal records. Existing SharePoint/OneDrive folder names are not changed.

### Order customer-ID anchor (increment 16)

`orders.owner_ref_history_id` (column owned by orders, migration 0014) pins an order to one customer ID without comparing timestamps:
- NULL: an order from before the anchor existed. The timestamp rule `customerRefAt(owner, createdAt)` applies.
- 0: the owner had no `customer_ref_history` row when the order was anchored.
- N > 0: the id of the owner's latest history row at that moment.

Every history writer holds the owner's users row FOR UPDATE, so under that lock a larger history id always means a later change.

Internal methods (never on tRPC):
- `users.orderOwnerRefInTx(tx, userId)` → `{ role, status, firstName, lastName, preferredName, customerRef, refHistoryId }`.
  - It locks the owner's users row FOR UPDATE, then reads the latest history id (`ORDER BY id DESC LIMIT 1 FOR SHARE`). Both are current reads: the order-number stem and the anchor come from one committed state.
  - Callers that already hold the row FOR UPDATE take no new lock.
  - It covers live accounts only: trashed, purging or purged gives NOT_FOUND `USER_NOT_FOUND`. The caller re-checks role and status from the result.
  - Use it at the start of order creation (before other row locks, except an add-on's group-root lock, which comes first: order rows → users rows) and in reassignment (after the target row lock, writing owner and anchor in one UPDATE).
- `users.refHistoryIdAtInTx(tx, userId, at)` → `number | null`: the anchor that reproduces the timestamp rule at `at`. Use it for add-ons whose group root has a NULL anchor; call it while holding the owner row.
  - It returns the latest row with changed_at ≤ at. Otherwise it returns 0 when the earliest row by date is also the earliest by id. Otherwise it returns the row that set the ID the timestamp rule answers.
  - `null` means no anchor can reproduce the timestamp rule: refuse.
- `customerRefForOrder(userId, { refHistoryId?, createdAt? }, { tx? })` → `string | null`.
  - N > 0: that exact row of this owner. A missing row, another owner's row or a malformed value gives CONFLICT `ORDER_REF_ANCHOR_INVALID` (fail closed). Callers treat it like an erased owner: build no folder path, refuse copying, never break a page.
  - 0: the earliest row's previous ID, else the current ID.
  - NULL: the timestamp rule.
  - An erased owner (purge started or done) always gets an `erased:` value, never plaintext and never null; this check comes before any anchor error.
  - An unknown owner gives NOT_FOUND. Otherwise `null` means the owner has no customer ID.
- First customer ID for an EXISTING account (staff → customer role change) writes a history row `previous NULL → new` with reasonCode `ASSIGNED` in the same transaction, so an order anchored before it (anchor 0) keeps resolving to "no customer ID" (public-ID fallback). Accounts that get their ID at creation (self-registration, invitation, SSO JIT, bootstrap/demo provisioning) have no earlier orders and write no row. Admin-created and imported customers write `CREATED` / `IMPORTED`. A customer with an ID but no history row resolves anchor 0 to the current ID.

## Increment 17 — verification method (e-mail codes)

Contract: `docs/engineering/INCREMENT_17_CONTRACT.md`. The stored `users.mfa_method` is never authority on its own:
every decision uses `effectiveMfaMethod()` (`shared/mfaMethod.ts`), which is `authenticator` for administrators and
external (Entra) accounts.

### Ports (other modules)

| Port | Notes |
| --- | --- |
| `users.mfaMethodInTx(db, userId)` | `{ stored, effective, role, authSource, status, emailVerified, emailCapableSince } \| null`. Live accounts, no lock. |
| `users.setMfaMethodInTx(tx, userId, method)` | Transaction only; users row `FOR UPDATE`. Refuses `email`/`both` for administrators (`ADMIN_REQUIRES_AUTHENTICATOR`) and external accounts (`EXTERNAL_ACCOUNT_UNSUPPORTED`). Stamps `mfa_email_capable_since` if empty; never clears it. Does not revoke, invalidate or audit (the caller does). |
| `users.isEmailCodeSessionLive(db, { sessionId, userId })` | True only for a live, non-ops, local-password session of an active, local, verified-address account whose effective method allows e-mail. |
| `sessions.markMfaVerified / markStepUp(sessionId, { tx, proof })` | `proof`: `strong` (app, passkey, recovery code, trusted Entra MFA) or `email`. An e-mail proof never relabels a strong session; a strong step-up upgrades both proofs; proof survives rotation. An e-mail proof on a non-local session is refused (`FACTOR_NOT_ALLOWED`). A missing proof is logged (`identity.session.proof_missing`) and treated as strong; every production caller passes it. |
| `sessions.revokeAllForUserLockedInTx(tx, userId, reason)` | Users row lock first, then every session; ending a session retires its e-mail codes. |
| `createPendingCustomer({ …, mfaMethod? })` | Import: archived method kept (unknown → `authenticator`, `email`/`both` stamp the marker); omitted → new-customer default; tombstones `authenticator`. |
| `portableCustomers()` rows | `mfaMethod` = EFFECTIVE method. |

### Rules identity enforces

- New accounts: only a local customer created by registration, an administrator or an import takes the setting
  `identity.mfa.default_method.customer` (default `authenticator`; owner-write-only, not exportable). Staff,
  administrators, SSO just-in-time, bootstrap and demo accounts are always `authenticator`. An SSO e-mail claim is
  never a verified address.
- Promotion to administrator (`admin.changeRole`, every path) runs under policy → user → assurance account locks and
  is refused with `CONFLICT PROMOTION_REQUIRES_AUTHENTICATOR` `{ reason: used_email_codes | no_authenticator }` (audited
  `admin.staff.role_change_refused`). On success: stored method `authenticator`, e-mail codes retired, every session
  ended (`admin.staff.role_changed` attribute `mfa_method_reset`).
- Entra link verification (sign-in and self link) and host recovery store `authenticator` and retire e-mail codes;
  linking that changes the stored value ends every session. Nothing clears `mfa_email_capable_since`.
- `identity.admin.mfaDefault.get` / `.set` — administrators only; `set` needs a fresh step-up from an authenticator
  app or passkey (capability `platform.settings.manage`), re-checked under lock; audited
  `admin.settings.mfa_default_changed` `{ setting_key, from_method, to_method }`.
- `identity.me.mfa`: `{ storedMethod, effectiveMethod, authenticatorAllowed, emailAllowed, emailVerified, emailAvailable,
  authenticatorEnrolled, sessionProof, adminRule }`. Never the address, a code or the marker.

### No e-mail-address change

There is no way to change a sign-in e-mail address. Any future one must require a fresh step-up, notify the OLD
address, and retire every outstanding e-mail code of the account in the same transaction. Increment 23: it must also call
`mfa.stampChangeCoolingInTx(tx, userId)` in that transaction (no move that adds e-mail codes for 24 hours).

## Increment 23 — customers choose and change their verification method

Contract: `docs/engineering/INCREMENT_23_CONTRACT.md` (r4 "Frozen API" is authoritative for field names).

### Settings (owner-write-only, not exportable; administrators with a fresh strong step-up)

| Key | Values | Default |
| --- | --- | --- |
| `identity.mfa.default_method.customer` | `authenticator` \| `email` \| `both` \| `choose` | `authenticator` |
| `identity.mfa.customer_methods` | non-empty subset of `authenticator`/`email`/`both`; must contain `authenticator` (`AUTHENTICATOR_ALWAYS_ALLOWED`) | `["authenticator","email"]` |
| `identity.mfa.customer_self_change` | boolean | `false` |

`mfaDefault.get` → `{ method, defaultMethod, customerMethods, customerSelfChange, notices, customersWaitingToChoose }`
(`method` stays an `MfaMethod`: `authenticator` when the default is `choose`). `mfaDefault.set({ method?,
customerMethods?, customerSelfChange? })` → the same view plus `changed`. Audited `admin.settings.mfa_default_changed`,
`admin.settings.mfa_customer_methods_changed`, `admin.settings.mfa_self_change_changed` (setting key and values only).

### Ports (other modules)

| Port | Notes |
| --- | --- |
| `users.mfaMethodInTx(db, userId, { sessionId? })` | Adds `choicePending`, `changeCoolingUntil`, `sessionPending`; with a session id, `effective` is the session-effective method (a first choice counts for that session only). |
| `users.setSessionPendingInTx(tx, { userId, sessionId, pending })` / `clearSessionPendingInTx(tx, userId)` | This session's pending `{ kind, method }` (both-or-neither, CHECK `user_sessions_mfa_pending_ck`) / every session's. |
| `users.firstChoiceInTx(tx, userId, sessionId, { commit })` | `null` when not choosing; re-checks the choice under the users lock; on commit stores the method, clears the flag and every pending value, and queues `auth.mfa_method_chosen`. |
| `users.queueMethodNoticeInTx(tx, userId, { kind, method, factorsRemoved })` | The mandatory notice mail in the caller's transaction. |
| `mfa.stampChangeCoolingInTx(tx, userId)` (also on `users`) | Sets `users.mfa_change_cooling_until` to max(current, now + 24 h); returns it. Called by `resetPassword` (both token kinds), `changePassword`, `setPassword` when replacing a password, and `assurance.admin.resetMfa`. Not by `insertUser` or `activateAccount`. Every future e-mail address change must call it. |
| `mfa.clearChoiceInTx(tx, userId)` | Role change away from customer and Entra linking: the pending flag and every session's pending value end. `forceAuthenticatorInTx` (promotion, Entra, host recovery) does the same. |

### Rules

- One session-aware rule (`shared/mfaMethod.ts` `sessionEffectiveMfaMethod`) for step derivation, proof acceptance,
  e-mail-code issuance and the delivery guard. Without a pending choice (every row after the 0020 upgrade) the
  behaviour is exactly increment 17's.
- `choose_mfa_method` is a transition step after `verify_email`, present only for a choosing local customer session
  when the allowed list and a verified address give two methods (database facts only); it replaces the MFA steps.
- A new local customer from registration, an administrator or an import is marked choosing when the default is
  `choose` (`initialChoicePending`); the stored value stays `authenticator` until the first success.
- `identity.me.mfa` adds `choice`, `pending`, `selfChange` (see the contract). Never the address in clear, a code or
  the marker.
