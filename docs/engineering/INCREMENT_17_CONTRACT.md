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

- Security design review by `http_security_engineer` **before** coding (threat model: mailbox takeover,
  code guessing, session/purpose confusion, mail bombing, downgrade from authenticator to e-mail, lock-out).
- Commit only your own paths with `scripts/dev/commit.sh` run plainly; push; report hash, what you ran, what
  you did not verify. Synthetic data only. No secrets, codes or real addresses in tests, logs or docs.
- No claims of certification or guaranteed compliance in any text.

## Honest limits to state to the owner

- An e-mail code is weaker than an authenticator app: whoever controls the mailbox can also reset the
  password. It is offered as a convenience choice per user, not as an equivalent.
- If outgoing mail is down, `email` users cannot sign in until it is restored; `both` users with an app can.
