# Increment 23 contract — customers choose and change their own sign-in verification method

Status: revision 4, in build under the lead's go-ahead (8:12 PM GO). Reviewer verdict on r3: approved for build. r4
writes in the lead's rulings LA1–LA4, the cooling stamp list and the LA2 columns (approved before they were added),
and freezes the API field names (section "r4 — Frozen API").

Branch `feat/increment-23-mfa-self-choice`, cut from `main` `d6e3afa4`. Server: assurance maintainer. Client: client maintainer
(after increment 22's UI). This contract builds on `docs/engineering/INCREMENT_17_CONTRACT.md` (D1–D11 and
revisions R1–R23, called "17-Rn" below). Where this file changes a 17 rule it says so explicitly.

Owner's need, summarised: today a new customer is put on the administrator's default method without being asked,
and cannot change it. The owner wants (1) new customers to be asked at first sign-in (e-mail code or authenticator
app) and (2) customers to be able to switch later on their Security page.

## Where the code contradicts the brief (read first)

| # | Brief / earlier rule | What the code does today | Proposal |
| --- | --- | --- | --- |
| C1 | 17-D2.3 "Users cannot change their own method" | Enforced: every method write is admin-only (`assurance/admin.ts` `setMfaMethod`, live role `admin`). | This increment deliberately reverses it, for **customers only** and only when setting S3 is on (D5). |
| C2 | Brief R4 "end the account's OTHER sessions" | 17-R10: "Any change of a user's method revokes **all** of that user's sessions … No selective revocation." | Self-service keeps the current session, rotated, with its proof re-labelled (D5.6). This needs the reviewer to amend 17-R10 for the self-service path only. The administrator path still revokes everything. |
| C3 | Brief R2 "existing installations keep their current default" | Settings are read through the registry. An unwritten setting returns the **code** default (`readSetting`). Most installs have never written `identity.mfa.default_method.customer`. | Changing the code default would silently change every such install. Either keep the code defaults conservative (proposal A, recommended), or seed explicit rows for existing installs in the migration (proposal B). See D2.4. |
| C4 | Brief R3 "the method is recorded only when the first challenge succeeds" | Every server decision (step derivation, `sendEmailCode`, e-mail-code proof, the jobs pre-handoff guard `canDeliverEmailCode`, TOTP-family guards) reads the **user-level** effective method (`mfaMethodInTx` → `effectiveMfaMethod`). Nothing is per session. | An unrecorded choice must still let the session use the chosen factor. The rule becomes session-aware in one place (D3.3) and the port gains a session argument. This is the largest part of the change. |
| C5 | Brief R3 "If only one method is available, no choice step" | Step derivation is a pure function of DB facts, evaluated on every request, sometimes inside a transaction. Mail readiness (`jobAdmin.getEmailCodeMailReadiness`) reads settings and the mail route and "must never run inside the transaction" (`factors.ts`). | The step's presence depends only on DB facts: the allowed list (S2) ∩ verified address. Mail readiness only marks e-mail **unavailable** in the list and refuses it if forced. So "mail down" shows the step with one usable option instead of skipping it (D3.2). Open question Q1 has an alternative. |
| C6 | 17-R20 sticky marker | Storing `email`/`both` stamps `users.mfa_email_capable_since`, never cleared. The account can then never be promoted to administrator. | It applies to customer self-choice too (unchanged rule). Customers are not promotable to administrator without the existing checks anyway. Stated so nobody is surprised (D7). |
| C7 | Brief R2 "Staff stay administrator-set" | Already true. `initialMfaMethod` gives non-customers `authenticator`. | No change. A customer whose role changes to staff loses any pending choice (D3.6). |

## r4 — Lead rulings LA1–LA4 (as built)

LA1 — cooling is visible and its stamps are listed.
- `selfChange.options[].unavailableReason` adds `"COOLING"` and `"CHANGE_LIMIT"`. `availableAt` is an ISO-8601 UTC
  instant computed by the server (cooling end, or the moment the oldest of the 3 commits leaves the 24 h window);
  `null` when the option is available or the reason is not time-bound. The client never computes it.
- Stamping transactions (each calls `identity.mfa.stampChangeCoolingInTx(tx, userId)` inside the write transaction):
  1. `identity.auth.resetPassword` — both token kinds (`password_reset` from "Forgot password" and
     `admin_set_password` from the administrator's e-mail link) share that one transaction;
  2. `identity.auth.changePassword`;
  3. `identity.setPassword` when it **replaces** an existing password (`password_changed_at` not NULL: administrator
     temporary password, generated or entered);
  4. `assurance.admin.resetMfa` (which also clears every session's pending value).
- Not stamped: `insertUser` and `activateAccount` (they set the first password; there is nothing to protect yet).
- The port is exported on `identity.mfa` and `identity.users` and tested directly. **Any future e-mail address
  change path must call it in its own transaction.** There is no customer e-mail address change today (D7).

LA2 — administrator Credentials data. `assurance.admin.getMfaMethod` returns `choicePending` (the account is waiting
to choose at next sign-in; the stored value is `authenticator` meanwhile) and `lastChange: null | { at, source }`,
`source` ∈ `self_service` | `administrator` | `first_sign_in`. Reading the audit log was not cheap (it is keyed by an
audit-module pseudonym and subject to retention), so with the lead's approval 0020 adds two nullable columns on
assurance's own table: `assurance_accounts.mfa_method_changed_at` and `mfa_method_change_source`. They are written in
the same transaction as the method write, only by `assurance/methodChange.ts` (`writeStoredMethodInTx` for the
administrator and self-service writes, `recordMethodChangeInTx` for the first-sign-in record). Existing rows stay NULL,
so `lastChange` is `null`; the UI words that as "No change recorded since this feature was installed".

LA3 — `identity.admin.mfaDefault.get` (and `set`'s answer) returns `notices` and `customersWaitingToChoose` (local
customer accounts, not deleted, with a pending choice; a count only, never names or addresses):
- `CHOICE_SINGLE_METHOD` — S1 = `choose` but S2 offers only the authenticator app (no one is asked);
- `EMAIL_MAIL_NOT_READY` — e-mail codes are offered (S1 or S2) but outgoing mail is not ready;
- `SELF_CHANGE_NOTHING_TO_SWITCH` — S3 on with a single method in S2.

LA4 — `TransitionStep` stays a `Record` key on the client (`STEP_PATHS`), so the type-check forces a screen. An
integration test signs a choosing customer in and shows that `orders.list` (a real customer data procedure) and
`assurance.listPasskeys` refuse the session with no service call.

L6 — as written in r3; built: in `challenge` and `confirmTotpEnrollment` the D3.5 re-checks run under lock before the
code is evaluated; wrong-code counters are committed in every outcome; the refusal path (`choice_denied`) clears this
session's pending value and retires its pending TOTP setup and e-mail codes in its own transaction.

As-built corrections found while testing (phase 1):
- `signIn` derived its first `nextStep` without the session's sign-in method, so a choosing customer was told
  `enroll_mfa` while the resolver said `choose_mfa_method`. Fixed (the derivation input now carries `authMethod`).
- Entra linking when the stored method is already `authenticator` now also clears a pending choice and every
  session's pending value (`clearChoiceInTx`), not only when the stored method changes [N3].

As built (phase 2, self-service change):
- `beginMfaMethodChange` answers `{ ok, method, committed, needsProof, sessionsRevoked }`. `committed` is `true` only for
  `both` → `authenticator` when the account already has a strong factor enrolled (authenticator app or passkey), so
  no new proof is needed (D5.3; the step-up rule still applies); then
  `needsProof` is `null` and `sessionsRevoked` is the count of other sessions ended. Otherwise `committed` is `false`
  and `needsProof` is `"totp"` or `"email"`. `commitMfaMethodChange` answers `{ ok, method, sessionsRevoked }`.
- `selfChange.options` always lists all three methods. The current method is listed with `current: true`,
  `available: false` and `stepUp: "any"`.
- Cooling (L2) refuses targets that add e-mail codes (`email`, `both`) only; moving to `authenticator` is never cooled.
- One new error code, additive to the frozen list: `TOTP_ENROLLMENT_REQUIRED`. `commitMfaMethodChange` gives it when the
  target needs a new authenticator; that commit goes through `begin/confirmTotpEnrollment` instead.
- `applyMethodChangeInTx` (`assurance/methodChange.ts`) is the one shared write: end sessions (all, or all but the kept
  one), remove second factors when the target is `email`, write the stored method with the LA2 columns, retire e-mail
  codes. It writes no audit event and sends no notice. Each caller does that (administrator: `admin.ts`; self-service:
  `factors.ts`), so the audit event names stay as they were (D5.4 wording corrected).
- New audit event `auth.mfa_method.self_change_cancelled` `{ method }` (customer cancelled the pending change).
- The administrator writing the same method to an account that is waiting to choose ends the choice and now records
  `lastChange` `{ source: "administrator" }` (identity `setMfaMethodInTx` reports `changed: true` in that case).
- Intended (review N4): an administrator writing the stored method again to an account that is waiting to choose
  ends the waiting state, records `lastChange` with source `administrator` and revokes the account's sessions.

Review fixes (on aada1802, reviewer + lead):
- F1: when a change commits with no new-factor proof (`both` → `authenticator`), the kept session's label comes
  from the step-up factor of this change, mapped as sign-in maps it (`proofOf`: app, passkey and recovery code →
  `strong`, e-mail code → `email`). `email` is kept only if the new method allows e-mail; otherwise it is refused.
  A commit proved by a `method_change` code is labelled `email`; a TOTP confirm is labelled `strong`.
- F2: `assertCurrent` returns `stepUpFactor` only when it agrees with the accepted `stepUpProof`
  (`email_code` ⇔ `email`); a disagreement reads as NULL (fails closed).
- F3: with a strong factor enrolled, a recovery-code step-up is accepted only for a move to `authenticator`.
- F4: the 3-per-24 h window is read with a locking read inside the transaction (lock order: users row in
  `assertCurrent`, then the assurance account). No concurrent-commit test: a commit revokes the user's other
  sessions under the users-row lock, so a second session of the same user cannot reach its own commit.
- F5: `setPassword` stamps cooling when a password hash existed before the write (not on `password_changed_at`).
- D6 tests added: a local customer in an Entra session is refused with `EXTERNAL_SESSION` (begin and commit); a
  staff account is refused with `NOT_A_CUSTOMER`.

## r4 — Frozen API

- `TransitionStep` gains `choose_mfa_method` (after `verify_email`); client route `/mfa/choose`.
- `identity.me.mfa` gains `choice`, `pending` and `selfChange`:
  - `choice: null | { methods: [{ method: "authenticator" | "email", available, unavailableReason: null | "EMAIL_NOT_VERIFIED" | "MAIL_NOT_READY" }] }`
  - `pending: null | { kind: "first_choice" | "self_change", method }`
  - `selfChange: { allowed, reason: null | "SETTING_OFF" | "NOT_A_CUSTOMER" | "EXTERNAL_ACCOUNT" | "EXTERNAL_SESSION" | "CHOICE_PENDING", maskedEmail, options: [{ method, current, available, unavailableReason: null | "NOT_OFFERED" | "MAIL_NOT_READY" | "EMAIL_NOT_VERIFIED" | "COOLING" | "CHANGE_LIMIT", availableAt, removesFactors, needsProof: null | "totp" | "email", stepUp: "strong" | "strong_or_recovery" | "any" }] }`
    (`maskedEmail` uses the orders `maskEmail`; `null` when the address is unverified).
- `assurance.getState` also returns `pending` and `selfChange`.
- Procedures: `assurance.chooseMfaMethod({ method })`, `resetMfaChoice()`, `beginMfaMethodChange({ method })`,
  `cancelMfaMethodChange()`, `commitMfaMethodChange({ code? })`, `sendEmailCode({ purpose: "method_change" })`;
  `beginTotpEnrollment`/`confirmTotpEnrollment` commit an authenticator self-change target.
- Errors: `MFA_METHOD_NOT_OFFERED`, `MAIL_NOT_READY`, `EMAIL_NOT_VERIFIED`, `MFA_METHOD_ALREADY_SET`,
  `MFA_CHOICE_PENDING`, `SELF_CHANGE_DISABLED`, `STEP_UP_REQUIRED`, `STRONG_VERIFICATION_REQUIRED`,
  `MFA_CHANGE_NOT_STARTED`, `MFA_CHANGE_COOLING` / `SELF_CHANGE_LIMIT` / `RATE_LIMITED` (with `retryAfterSeconds`),
  `NOT_A_CUSTOMER`, `AUTHENTICATOR_ALWAYS_ALLOWED`, `TOTP_ENROLLMENT_REQUIRED` (added as built, phase 2).
- `assurance.admin.getMfaMethod` gains `choicePending` and `lastChange: null | { at, source }`.
- `identity.admin.mfaDefault.get` → `{ method, defaultMethod, customerMethods, customerSelfChange, notices: [{ code, message }], customersWaitingToChoose }`.
  `method` is the back-compatible `MfaMethod` (`authenticator` when S1 = `choose`). `set` takes
  `{ method?, customerMethods?, customerSelfChange? }` (at least one) and answers the same shape plus `changed`.
- Migration 0020 is frozen after checkpoint (1); later schema needs go to the lead first.

## D1 — Scope

1. Customer accounts (`role = customer`) whose `authSource = local` and that have **no verified Entra link** (the 17-R9
   predicate `hasVerifiedEntraLinkInTx`). Staff, administrators, SSO/external accounts: unchanged, refused
   server-side (D6).
2. Local-password sessions only (17-R9). An Entra session never sees the choice step and cannot self-change.
3. Unchanged rules: administrators never use e-mail codes (17-R1). Promotion needs a strong factor and an empty marker
   (17-R16/R19/R20). Lock order (17-R3). E-mail code mechanics (17-D4, R4, R11, R18).

## D2 — Administrator settings ("Settings → Sign-in verification")

All three settings are owner-managed. Each needs an administrator with a fresh **strong** step-up (same
`authorizeInTx` as today's default), writes a name-free audit event and is excluded from the generic editor and
configuration import (`ownerWriteOnly`, `exportable: false`).

| Key | Values | Code default (proposal A) |
| --- | --- | --- |
| S1 `identity.mfa.default_method.customer` (exists) | `authenticator` \| `email` \| `both` \| **`choose`** (new: "Let the customer choose at first sign-in") | `authenticator` (unchanged) |
| S2 `identity.mfa.customer_methods` (new) | Non-empty set ⊆ {`authenticator`, `email`, `both`}. Must contain `authenticator` (refused otherwise: `AUTHENTICATOR_ALWAYS_ALLOWED`). | {`authenticator`, `email`} |
| S3 `identity.mfa.customer_self_change` (new) | boolean | `false` |

D2.1 S2 limits **both** the first-sign-in choice and self-change. It never changes an existing account's stored
method. An account already on a method outside S2 keeps it (an administrator can change it). It may only move to
methods inside S2.

D2.2 Saving S1 = `choose` while S2 = {`authenticator`} is allowed. The UI warns that customers will not be asked,
because only one method is offered (D3.2).

D2.3 The administrator's per-customer "Change" (`assurance.admin.setMfaMethod`) and "Reset MFA" keep working. They
win at that moment:
- "Change" clears a pending choice (D3) and revokes all sessions (17-R10), so any in-progress choice or self-change
  dies with its session.
- "Reset MFA" keeps the stored method and the pending flag as they are, clears every session's pending values,
  and starts the D5.7 cooling window [L2].

D2.4 Existing installations (contradiction C3):
- **Proposal A (recommended).** Code defaults stay conservative (table above). Fresh installs and existing installs
  behave identically until an administrator opts in. Nothing about a security setting changes on upgrade, and no
  data migration touches the settings table. The owner's own install is an existing install, so the owner switches
  S1 to `choose` and S3 on once. The admin guide says so.
- Proposal B (if the lead wants "choose" as the fresh-install default). Code default S1 = `choose`, S3 = `true`.
  Migration 0020 inserts explicit rows S1 = `authenticator` and S3 = `false` **only if** the settings rows are absent
  and the `users` table is non-empty (an existing install). Drawback: a data migration on another module's table,
  and an install upgraded with zero users would be treated as fresh.

## D3 — First sign-in choice (a server state, one for web and apps)

D3.1 Data (migration `0020_increment_23`, additive, nullable, no backfill):
- `users.mfa_choice_pending_since` (UTC datetime, NULL). Non-NULL = "this customer has not chosen yet". While it is
  set, the stored `users.mfa_method` stays `authenticator`. Every code path that does not know about choices
  therefore sees the safest value, and the 17-R20 marker is not stamped.
- [M3] `user_sessions.mfa_pending_kind` (enum `first_choice` \| `self_change`, NULL) and
  `user_sessions.mfa_pending_method` (enum `authenticator` \| `email` \| `both`, NULL). They are set and cleared
  together (both NULL or both set; a DB CHECK enforces it). Each reader names the kind it accepts:
  - the first-sign-in rules (D3.3–D3.5) read only `first_choice`;
  - self-service (D5) reads only `self_change`.

  The values die with the session, and rotation keeps them only on the same user's rotated session.
- [M1] `user_sessions.step_up_factor` (enum `totp` \| `passkey` \| `recovery_code` \| `email_code`, NULL). Written
  by `markStepUp` alongside `step_up_proof`, and cleared with it. `proofOf()` keeps mapping a recovery code to
  `strong` for every existing rule; only D5.2 reads the factor family.
- Existing rows: all new columns NULL ⇒ behaviour identical to `main` (upgrade test pins it).

D3.2 Who is "choosing", and the offered list. One shared pure function in `shared/mfaMethod.ts`:

```
choiceOffer({ role, authSource, entraLinked, choicePendingSince, emailVerified, allowed /* S2 */, mailReady? })
  → null                                   // not a choosing account
  | { methods: [{ method, available, unavailableReason }] , stepRequired: boolean }
```

- `null` unless customer ∧ local ∧ not Entra-linked ∧ `choicePendingSince ≠ NULL`.
- `methods` = S2 ∩ {`authenticator`, `email`} in that order. [L1] `both` is never offered at first sign-in. A
  customer adds the second method later on the Security page (D5), when `both` ∈ S2.
- `available = false` with a reason:
  - `EMAIL_NOT_VERIFIED`: the address is not verified. It never is at this point, because `verify_email` comes first.
  - `MAIL_NOT_READY`: only when the caller passed `mailReady = false`.
- `stepRequired` = at least two methods are available by **DB facts** (S2 ∩ verified address). Mail readiness is
  not a DB fact (C5).
- When `stepRequired` is false, the session behaves as the single offered method (`authenticator` in practice),
  and the method is recorded on its first success, as below.

D3.3 New transition step `choose_mfa_method`, placed after `verify_email` and before `mfa_challenge` in
`TRANSITION_STEPS`. Derivation rules, all local sessions only:
- **Step pending:** the account is choosing, `stepRequired` is true and the session has no `first_choice` pending value.
- **Session effective method:** the session's `first_choice` pending method when the account is choosing, otherwise the
  user-level `effectiveMfaMethod`. One function, `sessionEffectiveMethod(user, session)`, in `shared/mfaMethod.ts`.
  It is used by:
  - step derivation (`mfaFacts`);
  - `sendEmailCode`;
  - e-mail-code proof;
  - TOTP-family guards (`familyTx`);
  - `getSecurityState`;
  - `identity.me`;
  - the jobs pre-handoff guard (it has the issuance's session id).

  The identity port becomes `mfaMethodInTx(db, userId, { sessionId? })`. Without a session id the user-level
  value applies, which is `authenticator` while choosing: fail safe.
  A `self_change` pending value never changes the session effective method. The account keeps its stored method
  until the D5 commit.
- **Then:** `authenticator` → `enroll_mfa` (today's QR flow); `email` → `mfa_challenge` with the e-mail code
  ("Send code" flow, purpose `challenge`). 17-R13 is unchanged: there is no optional enrolment page.

D3.4 Procedures (tRPC, `assurance.*`, POST, origin and CSRF checks as today):
- `chooseMfaMethod({ method })`: only when the first pending step is `choose_mfa_method`. Refused when:
  - the method is not offered or not available (`MFA_METHOD_NOT_OFFERED`, `MAIL_NOT_READY`, `EMAIL_NOT_VERIFIED`);
  - the account has already chosen (`MFA_METHOD_ALREADY_SET`).

  Writes the `first_choice` pending value under the user → session lock. Audit `auth.mfa_method.choice_started`
  `{ method }`. Rate-limited (`auth_high_risk`).
- `resetMfaChoice()`: a choosing session may go back to the choice before success. It clears
  the pending value, retires this session's pending TOTP setup and e-mail codes, and is audited.
- [N2] Both procedures start with `requireTransition(actor, "choose_mfa_method")`, or for the reset, a
  `first_choice` pending value. The `signIn` and `register` answers are unchanged, so choosing adds no enumeration
  signal. A test pins identical sign-in answers for choosing and non-choosing accounts.

D3.5 Recording (the only place a choice becomes the account's method). In the **same transaction** as the first
successful proof of the chosen factor:
- `confirmTotpEnrollment` success (authenticator), or
- `challenge` success with an e-mail code (`email`).

The commit is one identity port, `commitChosenMethodInTx(tx, userId, sessionId)`, under the locks the proof already
holds (user → session → assurance account). It re-checks the D6 refusals and S2 under lock, then:
1. stores `users.mfa_method`, stamping the 17-R20 marker for `email`/`both` (existing `setMfaMethodInTx`);
2. clears `mfa_choice_pending_since`;
3. [M3] clears the `first_choice` pending values on **all** of the user's sessions, and retires every other
   session's pending TOTP setup and unredeemed e-mail codes;
4. writes audit `auth.mfa_method.chosen` `{ method, source: "first_sign_in" }`;
5. [L5] queues the security notice (D5.8) "Two-step verification is set up: <method>".

Sessions are not revoked: this is the account's first method and the session just proved it. [L3] If the re-check
under lock refuses, the whole transaction rolls back, **including the proof**: the code or TOTP step stays
unconsumed, the session stays unverified, and no method is recorded. The procedure then clears this session's
pending value **and retires this session's pending TOTP setup and e-mail codes** [L6] in its own transaction, writes `auth.mfa_method.choice_denied` `{ reasonCode }`, and answers with the
refusal. The next request shows the choice step again. Anything
half-finished (abandoned QR, unused code, ended session) records nothing, and the next sign-in asks again.

D3.6 Interactions:
- An administrator sets a method → pending cleared (D2.3).
- Role change away from customer, Entra linking, host recovery → `mfa_choice_pending_since` **and** [N3] every
  session's pending kind/method (both kinds) cleared, in the existing `forceAuthenticatorInTx` and role-change
  transactions.
- Import with an explicit method → that method, no pending.
- New accounts:
  - S1 = `choose`: a local customer created by registration, an administrator or an import without a value is
    stored `authenticator` with `mfa_choice_pending_since = now`;
  - S1 = anything else: as today (`initialMfaMethod` gains the `choose` case only).
- Existing accounts never become choosing. Switching S1 to `choose` affects only accounts created afterwards.

## D4 — Server fields for the client (no client derivation)

`identity.me.mfa` (existing block) gains:
- `choice`: `null` | `{ methods: [{ method, available, unavailableReason }] }`. Present only while the first
  pending step is `choose_mfa_method`. Mail readiness is read outside any transaction, as in `getSecurityState`.
- `pending`: `null` | `{ kind: "first_choice" | "self_change", method }` (this session's pending values), so the
  challenge/enrol screen can offer "Choose a different method" (calls `resetMfaChoice`).
- `selfChange`: `{ allowed: boolean, reason: null | "SETTING_OFF" | "NOT_A_CUSTOMER" | "EXTERNAL_ACCOUNT" | "EXTERNAL_SESSION", options: [{ method, current, available, unavailableReason, removesFactors, needsProof: "totp" | "email" | null }] }`. Superseded by "r4 — Frozen API".
- Unchanged: `storedMethod`, `effectiveMethod` (now session-effective), `authenticatorEnrolled`, `emailAvailable`,
  `sessionProof`, `adminRule`.

`assurance.getSecurityState` mirrors `selfChange` for the Security page. `TransitionStep` gains `choose_mfa_method`.
The client's `STEP_PATHS` is a `Record<TransitionStep, …>`, so the type-check forces a screen for it.

## D5 — Self-service change (Security page)

D5.1 Preconditions, checked before the transaction and again under lock:
- S3 on;
- customer, local, not Entra-linked;
- local-password session, full state;
- the account is not choosing;
- target ∈ S2, target ≠ current stored method.

D5.2 Fresh step-up with the **current** method, never weaker, read from `user_sessions.step_up_factor` [M1]:
- **A move that removes strong factors or adds e-mail** (to `email`, or `authenticator` → `both`) needs a `totp`
  or `passkey` step-up. A `recovery_code` step-up is refused (`STRONG_VERIFICATION_REQUIRED`), and so is an
  `email_code` one when a strong factor exists.
- **A move to `authenticator`** (from `email` or `both`) accepts a `totp`, `passkey` or `recovery_code` step-up. If
  the account has no strong factor (an `email` account, or `both` without an app or passkey), it accepts an
  `email_code` step-up.
- Freshness: the existing `STEP_UP_MAX_AGE_MS`. The factor family is checked again under lock at commit.

D5.3 Two-phase change. `beginMfaMethodChange({ method })` validates D5.1/D5.2/D5.7 and records the target in
the session's pending value with kind `self_change` [M3]. The change commits only after proof of the **new** factor, in the same
transaction as that proof:

| From → to | Proof before commit | Factors removed at commit |
| --- | --- | --- |
| `email` → `authenticator` / `both`; `both` (no app) → `authenticator` | Enrol and confirm an authenticator code in this session (`beginTotpEnrollment` / `confirmTotpEnrollment`, allowed because the session's pending target includes the authenticator family) | none |
| `both` (with app/passkey) → `authenticator` | none (the strong step-up is the proof); commits immediately | none |
| `authenticator` → `both` | an e-mail code sent to the verified address and verified in this session (new purpose `method_change`) | none |
| `authenticator` / `both` → `email` | an e-mail code (`method_change`), then commit | authenticator app, passkeys, recovery codes, through the **same** `resetSecondFactors` routine as the administrator path |

- Proving the new e-mail factor before switching is my addition to the brief. It stops a customer locking
  themselves out to a mailbox that never receives codes.
- Moving to `email` needs a verified address and ready mail at begin and at commit. The UI must say plainly before
  begin: "Your authenticator app, passkeys and recovery codes will be removed. You will sign in with a code sent to
  <masked address>."
- Safer variant offered in the UI copy: "Keep your app and add e-mail codes (both)", when `both` ∈ S2.
- `cancelMfaMethodChange()` clears the target and retires this session's pending setup/codes.
- TOTP enrolment for an `email` account: today `familyTx` refuses authenticator-family work when the effective
  method is `email`. It is allowed **only** for `begin/confirmTotpEnrollment` in a session whose `self_change`
  target includes the authenticator family. Passkey and recovery-code mutations stay refused until the commit. The
  confirm is the commit: one transaction, one shared rule.
- [M3] `method_change` e-mail codes:
  - Issued by `sendEmailCode({ purpose: "method_change" })` only for a full session with a live `self_change`
    target of `email` or `both`, the D5.2 step-up still fresh, and the cooling and limit rules passed.
  - Redeemed only by `commitMfaMethodChange({ code })`, for that session's target. They are never accepted by
    `challenge`, `stepUp`, `verifySecondFactor` or recovery-code reissue, and those purposes' codes are never
    accepted by the commit.
  - Delivery guard (`canDeliverEmailCode`): today it refuses unless the user-level method allows e-mail, which
    would block authenticator → email. For purpose `method_change` it instead requires the issuance's session to
    be live with a `self_change` target of `email` or `both`, the address unchanged and verified. The guard keys on
    purpose plus target; the other purposes keep today's rule.
- [L6] Order inside every commit transaction (D3.5 and D5): the D5/D6 re-checks run under lock **before** the code
  or TOTP is evaluated. A refusal answers without looking at the code, so the two answers can't be told apart and
  reveal nothing (no oracle). Once the code is evaluated, a wrong-code answer always commits its attempt counter
  and lock-out accounting; the L3 rollback never covers it.
- [L3] Refused commit (any re-check under lock fails: S3, S2, role or source, step-up freshness or family, cooling,
  limit, mail or address, the target changed):
  - the whole transaction rolls back, **including the proof**, so nothing is consumed or recorded;
  - a second transaction clears the session's `self_change` value, retires its pending TOTP setup and
    `method_change` codes, and writes `auth.mfa_method.self_change_denied` `{ reasonCode }`;
  - the answer is the refusal.

D5.4 One rule, two callers. The administrator's `setMfaMethod` and the self-service path share:
- `planMethodChange(facts, target, { actor: "administrator" | "self", mailReady, strongEnrolled })` — pure, returns
  refusal or `{ removesFactors, needsProof }`. The administrator plan always has `needsProof: null`.
- `applyMethodChangeInTx(tx, target, method, { source, keepSessionId? })`. It:
  - revokes sessions;
  - runs `resetSecondFactors` when moving to `email`;
  - calls `setMfaMethodInTx`;
  - invalidates e-mail codes;
  - writes the audit event and sends the notification.

  The administrator path keeps today's behaviour exactly (its tests stay as they are). No copied logic.

D5.5 Audit events (name-free, no address, no code, no secret; correlation id from the request context as for every
audit event):
- `auth.mfa_method.self_change_started` `{ previous_method, method }`;
- `auth.mfa_method.self_changed` `{ previous_method, method, factors_removed, source: "self_service" }` with
  `safeCounts.revoked_count`;
- `auth.mfa_method.self_change_denied` `{ reasonCode }`.
- `auth.mfa_method.self_change_cancelled` `{ method }` (added as built).

`admin.user.mfa_method_changed` gains `source: "administrator"`. All are added to the SIEM catalogue.

D5.6 Sessions after a self-service change (contradiction C2; reviewer ruling 1 amends 17-R10 **for self-service
only**, following the `changePassword` precedent, `identity/auth.ts` 754–760):
- Every **other** session of the account is revoked.
- The current session is **kept**:
  - its id is rotated (anti-fixation);
  - its `mfaProof` is set to the proof just made for the new factor (`strong` for TOTP, `email` for an e-mail
    code; the immediate `both` → `authenticator` case keeps its strong proof);
  - its step-up proof, factor and freshness are cleared;
  - its pending values are cleared.
- [L4] The kept session keeps its original sign-in time and absolute expiry. Rotation never extends either.
- Rotation, revocation of the other sessions, clearing step-up, and invalidating every session's e-mail codes and
  pending TOTP setups all happen in the **commit transaction**.
- The administrator path is unchanged: it revokes all sessions.

D5.7 Abuse controls:
- Per-account `auth_high_risk` throttle on begin and commit.
- At most 3 committed self-changes per rolling 24 hours per account, stored as a window column on
  `assurance_accounts` like the e-mail windows (`SELF_CHANGE_LIMIT`, `retryAfterSeconds`).
- **Cooling rule (accepted, reviewer ruling 4 + L2):** no move that **adds e-mail** (to `email` or `both`) within
  24 hours after any of:
  - a password reset or change;
  - an administrator "Reset MFA";
  - an e-mail address change (a rule for future code: there is no customer e-mail address change today; see LA1).

  Stored as `users.mfa_change_cooling_until` (UTC datetime, NULL). Those transactions set it to
  max(current, now + 24 h) through the one identity port `identity.mfa.stampChangeCoolingInTx(tx, userId)`. Checked at begin, at `method_change` code issuance and again under lock at commit.
  Refused `MFA_CHANGE_COOLING` with `retryAfterSeconds`. Rationale: a mailbox attacker who resets the password must
  not be able to stay on, in case a session is ever obtained.
- Moves to `authenticator` are never cooled.

D5.8 Notification [M2]. Today only the **in-app** item is forced for `security.*`
(`engagement/notificationsService.ts` `resolvePreference`). The e-mail follows the preference, which is off by
default. So the notice is two things, both queued in the commit transaction:
1. a **mandatory transactional security mail**, template `auth.mfa_method_changed`. It is a new identity
   template, also added to the system mail catalogue, and is sent like `auth.password_changed`, regardless of
   notification preferences. The mail has no links that carry tokens and no code;
2. the in-app item, `engagement.notify` kind `security.mfa_method_changed`.

Tested with default preferences (no preference rows): the mail is queued.
- Title: "You changed how you verify your sign-in". Body states the new method and whether the app, passkeys and
  recovery codes were removed, then "If this was not you, reset your password and contact support". Link:
  `/account/security`.
- Sent to the account address, also when moving to `email` (the address is unchanged).
- [L5] First-sign-in recording also sends the mail and the in-app item, with the text "Two-step verification is
  now set up for your account: <method>. If this was not you, reset your password and contact support."
  (template variant `auth.mfa_method_chosen`).

## D6 — Server-side refusals (even if no UI sends them)

| Case | Code |
| --- | --- |
| Not a customer (staff, administrator) | `NOT_A_CUSTOMER` (403); administrators also `ADMIN_REQUIRES_AUTHENTICATOR` from the port |
| External account / verified Entra link / Entra session | `EXTERNAL_ACCOUNT_UNSUPPORTED` / `EXTERNAL_SESSION` |
| Method outside S2 or unknown | `MFA_METHOD_NOT_OFFERED` |
| S3 off (self-change) | `SELF_CHANGE_DISABLED` |
| Stale or too weak step-up (D5.2) | `STEP_UP_REQUIRED` / `STRONG_VERIFICATION_REQUIRED` |
| Mail not ready / address not verified (e-mail targets) | `MAIL_NOT_READY` / `EMAIL_NOT_VERIFIED` |
| Choice on an account that already has a method; self-change while choosing | `MFA_METHOD_ALREADY_SET` / `MFA_CHOICE_PENDING` |
| Commit with no matching pending target in this session | `MFA_CHANGE_NOT_STARTED` |
| Cooling, rate limits | `MFA_CHANGE_COOLING`, `SELF_CHANGE_LIMIT`, `RATE_LIMITED` (with `retryAfterSeconds`) |

## D7 — Honest limits

- E-mail codes stay weaker than an authenticator app (17 limits unchanged). Self-service lets a customer choose the
  weaker option. The UI says so in one plain sentence.
- A customer who ever stores `email` or `both` gets the 17-R20 marker and can never be promoted to administrator.
- Mail outage: an `email` customer cannot sign in until mail is restored (17). A choosing customer sees e-mail as
  unavailable and can still pick the app.
- There is no customer e-mail address change today. The cooling trigger for an address change is therefore a rule
  for future code (any such path must call `stampChangeCoolingInTx`), not something this increment enforces.
- `lastChange` starts empty: accounts that existed before 0020 show "No change recorded since this feature was
  installed" until their method next changes. The audit log remains the record of earlier changes.
- Cooling and the change limit are server-side time windows. They slow an attacker who controls the mailbox; they do
  not stop one who also holds a signed-in session past the window.

## D8 — Mobile

`choose_mfa_method` is a server transition step with server-provided options. The mobile app presents it the same
way as the web (docs/mobile: one state machine). No app ships today (MS-03 not built). When one does, an unknown
step must show "Update the app to continue", never skip.

## D9 — Tests (each fails without the change)

1. Pure matrix for `choiceOffer` and `sessionEffectiveMethod`: role × source × Entra link × pending × S2 × verified ×
   mail.
2. `deriveSteps`: `choose_mfa_method` order and presence. Single-method ⇒ no step.
3. Integration, S1 = `choose`:
   - register → verify → `choose_mfa_method`;
   - authenticator path completes (method recorded at confirm);
   - e-mail path completes (recorded at the code);
   - `both` is never offered and `chooseMfaMethod(both)` is refused [L1];
   - recording clears pending values and retires setups/codes on all of the user's sessions [M3];
   - the first-sign-in notice (mail + in-app) is queued [L5];
   - a refusal under lock at recording rolls back the proof and clears pending [L3].
4. Half-finished choice records nothing (abandoned QR, unused code, ended session); next sign-in asks again;
   `resetMfaChoice` works.
5. Mail not ready ⇒ e-mail listed unavailable; `chooseMfaMethod(email)` refused; `sendEmailCode` refused.
6. Self-change matrix (S3 on), every row of D5.3:
   - fresh step-up required with the current method; an e-mail step-up is refused when a strong factor exists;
   - a recovery-code step-up is refused for moves to `email`/`both` and accepted for moves to `authenticator` [M1];
   - `method_change` codes: refused by `challenge`/`stepUp`/`verifySecondFactor`; other purposes refused by the
     commit; delivered during authenticator → email; not delivered without a live `self_change` target [M3];
   - a downgrade to `email` removes app, passkeys and recovery codes exactly as the administrator path (same
     assertions as the administrator test);
   - other sessions end, the current one is kept and rotated with unchanged sign-in time and absolute expiry [L4];
   - with default preferences (no rows) the mandatory security mail and the in-app item are queued [M2];
   - a refusal under lock at commit rolls back the proof, clears the target and is audited [L3];
   - audit events are written;
   - limit and cooling are enforced; cooling starts after a password reset/change, an administrator Reset MFA and an
     e-mail change, and is re-checked at commit [L2].
7. Refusals (D6): staff, administrator, SSO / Entra session; S3 off; S2 excludes the method; forced input.
8. Administrator change while a choice or self-change is pending ⇒ the administrator wins, pending cleared, sessions
   revoked. Role change and Entra linking clear the account flag and every session's pending values [N3].
9a. [N2] `signIn`/`register` answers are identical for choosing and non-choosing accounts; the choice procedures
   refuse sessions not at `choose_mfa_method`.
9. Migration: existing users and sessions unchanged (columns NULL); the upgrade test passes; existing settings
   unchanged (proposal A: no settings rows written).
10. The administrator `setMfaMethod` suite passes unchanged after the shared-rule refactor.

## D10 — Files (server)

- **identity:** `schema.ts` (users: choice flag, cooling; sessions: pending kind/method, step-up factor), `mail.ts`
  (`auth.mfa_method_changed`, `auth.mfa_method_chosen`), password/e-mail change paths (cooling stamp), `mfaMethod.ts` (ports: session-aware method, commit, pending clear),
  `transitions.ts`, `settings.ts` (S1 `choose`, S2, S3), `auth.ts` (`initialMfaMethod` `choose`), `API.md`.
- **assurance:** `factors.ts`, `admin.ts` (shared rule), a new `methodChange.ts`, `emailCodes.ts` + `schema.ts`
  (purpose `method_change`, self-change window), `router.ts`, `input.ts`, `API.md`.
- **shared:** `mfaMethod.ts` (`choiceOffer`, `sessionEffectiveMethod`), `domain.ts` (step).
- **assurance `canDeliverEmailCode`** (the jobs pre-handoff guard, owned by assurance): the purpose + target rule (M3).
- **mailTemplates:** `systemCatalogue.ts` entries for the two new templates.
- **Migration:** `migrations/0020_increment_23.sql` plus meta. Additive only:
  - `users.mfa_choice_pending_since`, `users.mfa_change_cooling_until`;
  - `user_sessions.mfa_pending_kind`, `user_sessions.mfa_pending_method` (+ CHECK both-or-neither),
    `user_sessions.step_up_factor`;
  - `assurance_email_codes.purpose` enum + `method_change`;
  - `assurance_accounts` self-change window, `mfa_method_changed_at`, `mfa_method_change_source` (LA2).

  It does nothing to existing rows (proposal A).

## Process

- Design review by security reviewer before any service code. Then the lead's go-ahead, then client maintainer
  gets this file.
- Usual rules:
  - type-check and whole-repo lint before every push; pull --rebase, then a plain push; no force push;
  - trailer once;
  - one heavy check at a time;
  - synthetic data only, no codes, addresses or names in tests, logs or docs;
  - no claims of certification or guaranteed compliance.

## Revision log

- r1 (8cebd240): first draft.
- r2: security design review written in.
  - M1: step-up factor family; recovery code only for moves to the authenticator app.
  - M2: mandatory security mail.
  - M3: pending kind, `method_change` code scope and delivery rule, all-session clearing.
  - L1: no `both` at first sign-in.
  - L2: cooling triggers, checked at commit.
  - L3: refusal under lock.
  - L4: kept-session times.
  - L5: notice at first choice.
  - N2: enumeration test.
  - N3: role change and Entra link clear session pending values.
- r3: reviewer L6 (re-checks before the code is evaluated; wrong-code counters always committed; the D3.5 refusal
  retires this session's setups and codes). Reviewer verdict: approved for build at the lead's go-ahead.
  - Rulings: 1–6 accepted, 7 = no. Proposal A endorsed. The Q1 skip alternative was rejected.
- r4: lead rulings LA1 (cooling visible with server `availableAt`; stamp list; `stampChangeCoolingInTx` port; no
  e-mail address change today), LA2 (columns approved by the lead), LA3 (notices, waiting count), LA4 (route-guard
  integration test); L6 as built; frozen API; two as-built corrections (sign-in `nextStep`, Entra clear).
