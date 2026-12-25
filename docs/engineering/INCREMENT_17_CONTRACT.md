# Increment 17 contract — e-mail codes as a second factor, per-user verification method

Owner's message 52 (2026-12-09): "i want to add the ability to use email codes as a form of MFA with the ability
to set a user to use MFA QR code enrollment or receive an email or to have both".

Branch `feat/increment-17-email-mfa`, cut from `main` `f78c738`. This file is the lead's ruling. If the code
shows a rule here is wrong or unsafe, tell the lead before building something else.

## D1 — Verification method per user

Every account has one **verification method** setting with three values:

| Value | Label in the UI | Meaning |
| --- | --- | --- |
| `authenticator` | Authenticator app (QR code) | Today's behaviour, unchanged: the user must enrol an authenticator app (or passkey); e-mail codes are never accepted. |
| `email` | E-mail code | The user is never asked to scan a QR code. At sign-in and step-up a one-time code is sent to the account's verified e-mail address. |
| `both` | Authenticator app or e-mail code | Either works. An authenticator app is optional: the user may set one up at first sign-in or later, and can always fall back to an e-mail code. |

- Default for every existing account and after the upgrade: `authenticator`. Nothing changes until an
  administrator changes a setting.
- "Both" means either method is accepted, not that both are required at each sign-in (lead's reading of the
  request; stated to the owner as an assumption).
- Passkeys and recovery codes belong to the authenticator family: offered in `authenticator` and `both`, not in
  `email`.

## D2 — Who sets it

1. **Per user** — an administrator, on the customer's and the staff member's Credentials tab
   ("Verification method"). Needs the existing credential-administration capability, a fresh step-up, a
   confirmation dialog that states the consequences, and writes a name-free audit event.
2. **Default for new accounts** — two admin settings (new customers; new staff and administrators), each
   one of the three values, default `authenticator`. Applies to accounts created after the change by any path
   (registration, admin create, import, SSO just-in-time). Existing accounts are not touched.
3. Users cannot change their own method. In `both`, they manage their own authenticator app and passkeys on
   the Security page as today.

Changing a user's method:
- to `email`: existing authenticator app, passkeys and recovery codes are removed through the existing reset
  routine (so the "last local administrator" guard applies and refuses when it must). The dialog says so.
- to `authenticator` from `email`/`both` with nothing enrolled: the user must enrol at the next request
  (existing `enroll_mfa` step). Sessions that were verified by e-mail code only are revoked.
- to `both`: nothing is removed.
- Setting `email` or `both` requires the account's e-mail address to be verified and the mail route to be
  ready (`jobAdmin.getMailReadiness()`); otherwise refused with a plain reason.

## D3 — Administrators

- E-mail codes do **not** count as a locally usable factor for the break-glass / last-administrator policy.
  At least one active local administrator must keep an authenticator app or passkey, exactly as today.
- An administrator may be set to `both`. Setting an administrator (role `admin`) to `email` only is allowed
  only when another active local administrator still has an authenticator app or passkey; the dialog carries
  a warning that a compromised mailbox would then be enough to take over the account together with a
  password reset.
- Host recovery (`recover-admin`) is unchanged and always ends in authenticator enrolment.

## D4 — The e-mail code

- 6 decimal digits from OS randomness with rejection sampling (no modulo bias).
- Stored only as a keyed hash (existing `deps.crypto` keyed primitive, own purpose string). Never stored or
  logged in clear; never in audit, SIEM, metrics, analytics, job listings or admin mail logs.
- Bound to: user, session, purpose (`challenge` or `step_up`). A code issued for one session or purpose is
  useless for another.
- Valid 10 minutes. Single use. A new code replaces the previous one for the same session and purpose.
- At most 5 wrong attempts per code; then the code is dead and a new one must be requested.
- Sending: at least 60 seconds between sends for the same session; at most 5 sends per 15 minutes per account
  and a per-IP budget; all enforced server-side under the account row lock. Limits answer with
  `retryAfterSeconds`.
- Wrong or replayed codes feed an account-level failure counter with the same escalating delays as the
  authenticator app (from the tenth consecutive failure, 30 s doubling to 1 hour), so sessions cannot be
  rotated to get more guesses. They also feed the protection module's failed-sign-in signals.
- Constant-time comparison. Uniform error for wrong, expired, used and never-issued codes.
- A code is only ever sent after the password (or SSO in "portal" mode) has been verified, to the address on
  the account. The request takes no e-mail parameter. Nothing about delivery is revealed beyond "sent".
- Sent only to a verified address. Changing the e-mail address of an `email`/`both` account must require a
  fresh step-up and must notify the previous address (verify what exists; close any gap).
- Recovery codes cannot be used to get around a method the account is not allowed to use.

## D5 — Transitions (identity)

- `mfaEnrolled` is true when the method allows e-mail and the address is verified, or when an authenticator
  factor is enrolled (as today). So `email` and `both` accounts never get the forced `enroll_mfa` step.
- `acknowledge_recovery_codes` applies only when recovery codes exist (authenticator enrolled).
- `mfa_challenge` is pending until the session passes any factor the method allows.
- A factor the method does not allow is refused server-side even if the client sends it.
- Entra modes are unchanged; in "portal" mode the local challenge follows D1.
- Welcome wizard `mfa` step: `authenticator` as today; `email` shows a short explanation and continues;
  `both` offers "Set up an authenticator app" or "Use e-mail codes".

## D6 — Mail

- New template `auth.mfa_email_code` (vars `name`, `code`, `minutes`; `code` is a sensitive var): subject
  without the code; body with the code, its lifetime, "if you did not try to sign in, change your password",
  and "ReadyPackets staff will never ask for this code". Uses the branded layout.
- Security mail: not subject to notification preferences, per-template opt-out or digesting; delivered ahead
  of bulk mail; one attempt window that fits inside the code's lifetime (no delivery after expiry).
- The code must not appear in the job row, retries, dead-letter views, mail logs or previews in clear.

## D7 — Step-up

- Local sessions: password + any factor the account's method allows (e-mail code included for `email` and
  `both`).
- Entra sessions: today's rule stays (fresh local passkey or authenticator app). Only when the account's
  method is `email` is a fresh e-mail code accepted instead, because such an account has no other local factor.
- Recovery codes stay excluded from step-up as today.

## D8 — Client

- Challenge page and step-up dialog: method choice when more than one is available; "Send code" /
  "Send a new code" with a visible and politely announced countdown; 6-digit field with
  `autocomplete="one-time-code"`, `inputmode="numeric"`, paste allowed; clear errors; focus management.
- Security page: shows the account's method; authenticator/passkey management only where allowed;
  removing the authenticator app is allowed in `both` (e-mail remains).
- Admin: Credentials tab control (customers and staff), default settings, method shown on the user page.
- WCAG 2.2 AA target, 320 px without horizontal scrolling, same visual language as the existing auth pages.

## D9 — Audit, SIEM, reports, portable

- Events (no code, no address): `auth.email_code.{sent,send_denied,verified,denied,locked}`,
  `admin.user.mfa_method_changed`, `admin.settings.mfa_default_changed`; added to the SIEM catalogue.
- Any report or export that shows MFA enrolment shows the method.
- Portable export/import carries the method value only (never codes); unknown value → `authenticator`.

## D10 — Data

One additive migration `0015_increment_17`: the per-user method, the e-mail code table, the two default
settings, the failure counter. No backfill beyond column defaults. Expired codes are pruned by the existing
ceremony clean-up job; expiry is enforced synchronously regardless.

## D11 — Process

- Security design review by HTTP security maintainer **before** coding (threat model: mailbox takeover,
  code guessing, session/purpose confusion, mail bombing, downgrade from authenticator to e-mail, lock-out).
- Commit only your own paths with `scripts/dev/commit.sh` run plainly; push; report hash, what you ran, what
  you did not verify. Synthetic data only. No secrets, codes or real addresses in tests, logs or docs.
- No claims of certification or guaranteed compliance in any text.

## Honest limits to state to the owner

- An e-mail code is weaker than an authenticator app: whoever controls the mailbox can also reset the
  password. It is offered as a convenience choice per user, not as an equivalent.
- If outgoing mail is down, `email` users cannot sign in until it is restored; `both` users with an app can.

---

## Revision 1 (2026-12-09) — rulings after the security design review and the owners' plans

These override anything above that conflicts.

### R1 — Administrators never use e-mail codes (security review, High)

A mailbox alone can reset a password; with an e-mail code it would then be enough to take over the account.
For an administrator that is the whole portal. Therefore:

- **Effective method.** `effectiveMfaMethod(user)` = `authenticator` when the role is `admin`, otherwise the
  stored `users.mfa_method`. Every server decision (state, challenge, step-up, sending, transitions, client
  state) uses the effective method. One shared function; no second copy of the rule.
- An e-mail code is never issued to, or accepted from, an administrator: not at sign-in, not at step-up,
  whatever is stored.
- Setting an administrator to `email` or `both` is refused (`ADMIN_REQUIRES_AUTHENTICATOR`). The control
  shows "Administrators always use an authenticator app or passkey." D3's "allowed with a warning" is withdrawn.
- Promotion to `admin` (any path): stored method is set to `authenticator` in the same transaction, e-mail
  ceremonies are invalidated and sessions verified only by e-mail are revoked. The user enrols at next sign-in.
- Creation of an administrator by any path (bootstrap, admin create, import, SSO just-in-time, host
  recovery) stores `authenticator`.
- A session flagged "verified by e-mail only" is not treated as verified when the effective method is
  `authenticator` — checked when the session is evaluated, in addition to revocation.
- Because security administration (credentials, verification methods and default, mail, SSO, SIEM settings)
  is administrator-only, e-mail-derived proof can never authorise it. Keep that true: any procedure that
  changes a verification method, the default, or another user's credentials must check the live role.

### R2 — Staff and customers

- Customers: all three methods.
- Staff (role `staff`): all three methods, set individually by an administrator. The dialog warns that
  e-mail codes are weaker and that the account can see customer data.
- **Only one default setting**: `identity.mfa.default_method.customer` (new customer accounts). New staff
  always start as `authenticator`; an administrator may change them afterwards. D2 item 2's staff default
  is withdrawn.

### R3 — Locks and removal (security review, Medium)

- Lock order everywhere: local-administrator policy singleton → user → session → assurance account.
- Removing the authenticator app or last passkey in `both` goes through the same guard as today.
- Host recovery sets the stored method to `authenticator` and invalidates every e-mail ceremony for the user.
- Any method change, credential reset, password reset/change, session revocation or sign-out invalidates
  outstanding e-mail codes for the affected user/session and purges their queued mail payload.

### R4 — Code delivery (security review, Medium; jobs maintainer's plan accepted)

- The issuance records the verified address it was issued for (as a keyed digest or version marker, not a
  second clear copy). The issuance is valid only while: that address is still the account's verified
  address, the session is live, the issuance is the current one for its session and purpose, and it has not
  expired. Checked at issuance, at verification and immediately before the provider handoff.
- The code is recoverable only inside the mail payload, under purpose-scoped authenticated encryption. The job
  row carries an opaque mail/issuance identifier only. Verification uses the keyed digest only.
- One provider handoff per issuance: no automatic retry, no manual resend, no handoff after the deadline.
  A failed handoff retires the issuance; the user asks for a new code. What is promised is "no handoff starts
  after expiry"; arrival time in the inbox cannot be controlled and must not be claimed.
- No development capture, retained preview, audit copy, mail-log body or provider raw log of this message.
- `auth.mfa_email_code` always renders from the built-in template inside the branded layout; published
  overrides are ignored and the Template Centre shows it as locked. Missing built-in → fail closed.
- Dedicated, guarded enqueue used only by assurance; ahead of bulk mail; not subject to preferences,
  opt-out or digest.

### R5 — Sending

- Explicit "Send code" action; never sent automatically on page load.
- `assurance.sendEmailCode({purpose, password?})`: for a local-session step-up the password is verified
  before a code is issued and again with the proof.
- Unverified address: `verify_email` comes first, then the e-mail code challenge. Never falls into QR
  enrolment because of an unverified address.

### R6 — Sessions

- `user_sessions.mfa_verified_by_email_only`: set when the only proof is an e-mail code; cleared by a
  fresh stronger proof; survives rotation; a later e-mail step-up never re-labels a strong session.
- Moving an account to `authenticator` revokes its e-mail-only sessions and invalidates step-up freshness
  that came from an e-mail code.

### R7 — Step-up and recovery codes (corrects D7)

- Recovery-code behaviour at step-up is left exactly as it is on `main`. D7's "excluded as today" was a
  wrong description; do not change existing behaviour in this increment.
- Entra sessions: assurance maintainer and the security reviewer agree the rule under these constraints —
  never e-mail for an administrator; an account whose method is `email` must still have a way to step up;
  no silent widening for accounts that have a stronger local factor enrolled. Record the agreed rule in
  `server/modules/assurance/API.md`.

### R8 — Scope notes

- There is no change-of-e-mail-address feature today and none is built here. The D4 rule stands as a
  documented requirement for any future one (fresh step-up, notify the old address, invalidate e-mail codes).
- Entra "claim" and "entra" modes skip the local factor, so the method only matters for local sign-in and
  "portal" mode.
- Staff control: a "Verification method…" item in the staff row menu plus a column; no new staff detail page.
- An administrator cannot change their own method (hidden and refused server-side).
- Data: `users.mfa_method` (enum, NOT NULL, default `authenticator`), `user_sessions.mfa_verified_by_email_only`
  (bool, NOT NULL, default false), the issuance table, failure/delay columns. DDL in assurance's `0015`;
  identity mirrors its own tables in its schema file.
- Portable import: value carried for customers and staff; administrators and unknown values → `authenticator`.
- Analytics: the code field and the send/verify calls are masked/excluded from PostHog and Clarity exactly as
  the authenticator code field is.

### Honest limits (replaces the list above)

- An e-mail code is weaker than an authenticator app: whoever controls the mailbox can reset the password
  and receive the code. `both` is as weak as `email` against that attacker, because either method is accepted.
- If outgoing mail is down, `email` users cannot sign in until it is restored.
- Administrators cannot use e-mail codes.

---

## Revision 2 (2026-12-09) — rulings on the rest of the security design review

These override anything above that conflicts.

### R9 — Local sign-in only (replaces every Entra rule in D5, D7 and R7)

E-mail codes are for accounts and sessions that sign in with a local password. In this increment:

- `effectiveMfaMethod(user)` is `authenticator` when the role is `admin` **or** the account is an external
  (Entra) account by the existing predicate that `assurance/admin.ts` uses to scope credential administration.
- An e-mail code is never issued to or accepted from a session whose sign-in method is Entra, in any Entra
  mode, including the missing-claim fallback that requires a local challenge. Those sessions behave exactly
  as on `main`.
- Setting an external account to `email` or `both` is refused (`EXTERNAL_ACCOUNT_UNSUPPORTED`). SSO
  just-in-time accounts are created as `authenticator`; a just-in-time e-mail claim is never treated as a
  verified address for this feature.
- Linking an account to Entra, or promoting it to administrator, sets the stored method to `authenticator`
  with the R1 promotion consequences.

### R10 — Session proof (security review, Medium; replaces the boolean in R6)

- `user_sessions` records the proof behind the session's verification and behind its latest step-up
  (`strong` or `email`), written under the session lock by the only two functions that mark them. Timestamps
  alone are never used to infer strength.
- A session with `email` proof is not verified when the effective method is `authenticator`.
- **Any** change of a user's method revokes all of that user's sessions and invalidates outstanding e-mail
  codes and step-up freshness. No selective revocation.

### R11 — Verification and throttling (security review, Medium)

- Verification consumes the current issuance atomically; attempt counters are persisted before the error is
  raised; counters saturate.
- E-mail counters and delays are separate from the authenticator and break-glass counters. Only a valid
  e-mail code clears the e-mail counters. Probing while a delay is active does not extend it.
- An explicit durable ceiling per account per rolling day for failed e-mail codes and for sends, independent
  of session, purpose, resend and server replica.
- The per-IP budget uses the trusted-proxy client address and is taken before any row lock.
- `challenge` purpose only when the session's first pending step is `mfa_challenge`; `step_up` only on a
  full session, with the password verified before sending and again at redemption.
- Existing request protections (POST, origin check, session CSRF) apply to the send and verify calls.

### R12 — Recovery codes (security review, Medium)

- The `acknowledge_recovery_codes` step is derived from the existence of an unacknowledged recovery-code set,
  not from `mfaEnrolled`.
- Recovery codes are shown or reissued only to a session with `strong` proof. A session with `email` proof
  is never shown them and is not held behind the acknowledgement step; the step returns on the next
  strong-proof session.
- Every authenticator, passkey and recovery-code mutation checks the live effective method at start and at
  finish: none are available when it is `email`.
- Whether recovery codes remain acceptable at local step-up is settled between assurance maintainer and the
  security reviewer under one constraint: a user who signed in with a recovery code after losing a device
  must still be able to set up a new authenticator app without an administrator. Record the outcome in
  `server/modules/assurance/API.md` and tell the lead.

### R13 — `both` at first sign-in and in the welcome wizard (replaces D5's wizard line and D8's optional page)

- No optional enrolment page. A `both` account without an authenticator app signs in with an e-mail code and
  can add an app or passkey later on the Security page (which needs a fresh step-up, as today).
- Welcome wizard `mfa` step: `authenticator` as today. For `email` and `both` it is an information step
  ("You sign in with a code sent to your e-mail…"; for `both`: "…you can add an authenticator app under
  Security") with Continue. It is reached only after the normal challenge; the pre-verification read-only
  rules and the `mfa_challenge` refusal in the wizard runner stay as they are.

### R14 — Provisioning and import (security review, Medium)

- The default setting applies only to newly created local customer accounts. Changing it needs an
  administrator with a fresh step-up.
- Import: the method is honoured only for a customer row the import creates. Existing, linked, tombstoned,
  staff and administrator rows are not changed by an import; unknown values → `authenticator`.
- A stored `email`/`both` becomes usable only when the address is verified locally and a real outgoing mail
  route is ready (a capture-only or disabled route does not count). Until then the user is told plainly that
  e-mail codes are unavailable; the account is never silently sent to QR enrolment and never let through.
- Incident path when mail is down: an administrator sets the user to `authenticator` (audited); nothing else.

### R15 — Defaults UI

One "Sign-in verification" card in admin settings with a single select (default for new customers), plus the
explanation of the three methods and the administrator rule. The setting is excluded from the generic editor.

---

## Revision 3 (2026-12-09) — promotion to administrator (security review, High)

Overrides R1's promotion bullet.

### R16 — Promotion needs an enrolled strong factor

On `main` every account that can be promoted already has an authenticator app or passkey, because one is
mandatory. With e-mail methods that is no longer true, and a promoted account without a strong factor could be
taken over through its mailbox (password reset, then first-time QR enrolment). Therefore:

- Changing a role to `admin`, by any path, is refused unless the target already has an enrolled
  authenticator app or passkey (`PROMOTION_REQUIRES_AUTHENTICATOR`). The message tells the administrator to
  set the user to "Authenticator app" (or "both"), have them set up an app, and then promote.
- The check runs under the R3 lock order in the same transaction as the role change.
- On success the stored method is set to `authenticator`, outstanding e-mail codes are invalidated and all of
  the user's sessions are revoked (R10).
- Import never creates or promotes an administrator through an e-mail method (R14 already keeps staff and
  administrator rows unchanged).

Not changed here, recorded as a follow-up for the owner: a brand-new or freshly reset administrator account
(invitation, credential reset, host recovery) is, as on `main`, protected only by its mailbox and password
until its first authenticator enrolment. This increment does not widen that window.

### R17 — Mail outage and `both`

A mail outage or unready route never blocks a `both` user who proves with an enrolled authenticator app or
passkey. It only makes the e-mail option unavailable, with a plain message. It never bypasses verification
and never forces QR enrolment.

### R18 — Recovery codes at step-up (outcome of R12, agreed with the security reviewer)

Main's behaviour is preserved: local recovery codes remain acceptable at local step-up (never on Entra
sessions) and count as strong proof. They are never shown or reissued off e-mail proof; a `both` user adding
an app after an e-mail step-up gets recovery codes only after proving the new factor. The case where the last
recovery code was spent at sign-in (nothing left for step-up) exists on `main` and is not changed here; no new
recovery-enrolment grant is built in this increment. Rolling 24-hour ceilings: 20 sends and 30 failed codes
per account; a valid code clears only the consecutive-failure delay, never the rolling budgets.

---

## Revision 4 (2026-12-09) — factors enrolled under an e-mail-capable method (security review, High)

Tightens R16.

### R19 — "Used e-mail codes" marker and promotion

A `both` user can add a first authenticator app or passkey after an e-mail step-up. A factor enrolled that way
is only as trustworthy as the mailbox, so it must not qualify the account for administrator rights.

- `users.mfa_email_capable_since` (nullable timestamp; in migration `0015`): set, if not already set, in the
  same transaction that stores `email` or `both` on the account (admin change, new-customer default, import).
  Switching to `authenticator`, enrolling another device or removing a factor never clears it.
- It is cleared only by the administrator "Reset multi-factor authentication" routine, and only when the
  stored method is `authenticator` at that moment. That routine already removes every factor and revokes
  every session, so anything enrolled under e-mail proof is gone.
- Promotion to `admin` (R16) is refused unless the marker is empty **and** the target has an enrolled
  authenticator app or passkey. Refusal code `PROMOTION_REQUIRES_AUTHENTICATOR` with a reason:
  `used_email_codes` or `no_authenticator`.
- Message for `used_email_codes`: "This account has used e-mail codes. To make it an administrator: set it to
  Authenticator app, reset its multi-factor authentication, ask the user to set up an authenticator app, then
  promote it. Or create a separate administrator account." R16's "(or both)" hint is withdrawn.
- The marker is internal: not exported by portable, not shown except through the refusal reason.

### R20 — The marker is never cleared (overrides R19's clearing rule and message)

A credential reset does not take the mailbox's password-reset authority away, so it is not a supervised
re-binding. In this increment `users.mfa_email_capable_since` is **never cleared** by any routine. An account
that has ever been set to `email` or `both` cannot be promoted to administrator.

- Refusal reason `used_email_codes`, message: "This account has used e-mail codes, so it cannot be made an
  administrator. Create a separate administrator account for this person."
- The verification-method dialog states this consequence before an administrator sets a staff member to
  `email` or `both` ("This account can then never be made an administrator.").
- Host tooling and imports do not clear it either. A supervised re-binding flow is a possible later increment.

---

## Revision 5 (2026-12-09) — rulings during the rebuild

### R21 — Credential administration needs strong verification

No procedure that acts on another user's credentials or verification (set or reset a password, reset
multi-factor authentication, read or change a verification method) may be authorised by e-mail-derived proof,
and enrolling an authenticator app after an e-mail step-up must not get around that.

- Reading and changing a verification method is administrator-only, checked on the live role.
- Every such procedure refuses the acting account with `STRONG_VERIFICATION_REQUIRED` when its
  `users.mfa_email_capable_since` is set, or when the session's verification proof or the fresh step-up proof
  is `email`.
- Staff who have never been set to e-mail codes are unaffected.

### R22 — Recovery codes when a `both` user sets up an app

Main's flow is kept: confirming the new authenticator code is the proof of the new factor. On success the
session's proof becomes `strong` and recovery codes are returned and acknowledged as on `main`. The
administration risk of that upgrade is covered by R21's marker check.

### R23 — Rebuild note

From about 05:45 EST the shared build machine stopped responding. The parts of this increment not yet
committed at that point were rebuilt by engineers on separate machines from this contract, coordinated
through draft pull request #51. Whole-repository checks for the rebuild run in GitHub CI.
