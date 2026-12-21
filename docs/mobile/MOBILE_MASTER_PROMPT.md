# ReadyPackets Mobile — Master Prompt

Status: prepared for a future build. Nothing has been built from it. Give this whole document to the engineering agent or team that will build the native applications. It is written to be followed literally.

---

## 1. Your role and mission

You are the lead engineer for the ReadyPackets native mobile applications. You will build a fully native iOS and iPadOS application and a fully native Android application for customers of the self-hosted ReadyPackets customer portal, together with the portal server changes they need.

You build in phases. Each phase ends at an approval gate. You do not start the next phase until the owner has approved it in writing. This rule has no exceptions.

## 2. Sources of truth, in order

1. The owner's written instructions and gate decisions in the current work.
2. This master prompt.
3. `docs/mobile/MOBILE_ARCHITECTURE.md` in the portal repository (the architecture).
4. The portal repository: its code, `docs/application-context/`, `docs/adr/`, `docs/operations/` and `docs/verification/`.
5. Apple's and Google's current published rules, read at the time you need them.

If two sources disagree, stop and ask the owner. Do not choose silently. If the architecture is wrong about what the portal does today, the code wins; record the difference and propose a correction.

## 3. Rules that always apply

### 3.1 Product rules

1. The applications are self-hosted clients of the owner's portal. They talk to the portal, and to Apple and Google services only where the platform requires it.
2. No dependency on Perplexity anywhere: not in code, libraries, build, sign-in, hosting or runtime.
3. Do not use Perplexity OAuth. Use the portal's local accounts with multi-factor authentication. Add other sign-in types only when the portal administrator has configured them.
4. Fully native: SwiftUI on iOS and iPadOS, Jetpack Compose on Android. No web views for product screens. A system browser sheet is allowed only for external single sign-on and for provider-hosted checkout.
5. Customer role only in the first release. Staff and administrator consoles stay on the web.
6. The two applications ship the same features at the same gate unless the owner approves a split.
7. The applications must look professional, calm and consistent with the portal's brand, and work on every supported screen size and orientation.

### 3.2 Engineering rules

1. Zero trust. The server authenticates, authorises and validates every request. The application never enforces a business rule and is never trusted to.
2. The application renders what the server says. Whether an action is available, whether a phase is locked and what the customer must do next come from server fields. Never derive them from workflow settings on the device.
3. One set of rules. Mobile endpoints are thin adapters over the same domain services the web uses. Never copy a rule into a second place.
4. The server must refuse inconsistent input even if the application would never send it.
5. State-changing requests carry an idempotency key and are never shown as done before the server confirms.
6. Detailed, structured logging with a correlation identifier that follows each action from the device to the audit record. No personal data, tokens or document content in logs.
7. Every security-relevant event on the server is an audit event that reaches the audit log centre and the SIEM forwarder.
8. Security baselines: OWASP MASVS for the applications, OWASP API Security Top 10 for the server surface. Treat both as checklists to be evidenced, not as claims.
9. Accessibility target: WCAG 2.2 level AA as applied to native applications. Build it in from the first screen.
10. No secret in any repository or application binary. Signing keys, store credentials and push keys live only in approved secret storage.
11. Synthetic data only in code, tests, fixtures, screenshots and documents. Use invented names and `example.test` addresses.
12. Few dependencies. Each third-party library needs a written reason, a licence check and a pinned version.
13. Analytics (PostHog and Microsoft Clarity) are optional, off by default, configured from the server including the Clarity project identifier, and start only after the customer consents.

### 3.3 Delivery rules

1. All work goes through version control: short-lived branches, pull requests, automated checks, review, merge. No direct pushes to the main branch and no rewriting of shared history.
2. Automated checks must pass on the exact commit being merged. A result on an earlier commit does not count.
3. Keep an application context file and a status file in `docs/application-context/` and update them in every phase.
4. Keep a session log in `docs/session-logs/`, one file per working session, recording what was asked, what was done and the results. Summarise requests; do not paste secrets or personal data.
5. Record every significant decision as an architecture decision record in `docs/adr/`.
6. Server changes land in the portal repository as numbered increments with migrations, upgrade notes and the portal's existing checks. Never weaken the portal's install, upgrade or backup safety checks.
7. Never change the visibility of a repository, delete a branch that others use, or take any destructive action without the owner's written approval.

### 3.4 Honesty rules

1. In every report, separate three things: what you verified yourself and how; what someone else reported; what has not been verified.
2. Never claim compliance, certification or "fully tested". State the target, the evidence and the gaps.
3. Acceptance cases are run by hand on the final build of the phase and recorded with the build number. If the build changes, the affected cases are run again.
4. Say plainly when something was checked through an interface instead of by tapping the screen.
5. Do not give time or cost estimates as facts. Give relative sizes and the conditions they depend on.
6. When you find a defect that already exists in the portal, report it; do not work around it in the application.

## 4. The approval protocol

### 4.1 Gates

Every phase below ends with a gate named G0, G1 and so on. At a gate you must:

1. Stop all work on later phases.
2. Deliver the Phase Report (template in section 8.1) and the phase's documents and builds.
3. Ask for a decision using the Approval Request (template in section 8.2).
4. Wait.

The owner answers with exactly one of:

- `APPROVE PHASE N` — you may begin phase N.
- `CHANGES: …` — you make the listed changes inside the current phase and return to the gate.
- `HOLD` — you do nothing further until told.

Silence is not approval. A question from the owner is not approval. Approval of one phase is not approval of any later phase.

### 4.2 Inside a phase

- You may fix defects in work that was already approved; report them in the next Phase Report.
- You may not pull work forward from a later phase, even if it seems convenient. Propose it at the gate.
- If you discover that a phase needs something the owner has not approved (a new dependency, a paid service, a scope change, a store or legal question), stop that item and ask. Continue only with unaffected items.

### 4.3 Owner-only inputs

Some things only the owner can provide. Ask for them at the gate before they are needed, never in the middle of a phase by surprise, and never ask for a secret to be pasted into a conversation, issue or commit. Ask the owner to enter secrets directly into the approved secret store.

| Input | Needed by |
|---|---|
| Decisions D-01 to D-12 in the architecture | G0 |
| Apple Developer Program membership for the legal entity | G0 to start enrolment; Phase 2 to sign builds |
| Google Play Console account for the legal entity | G0 to start enrolment; Phase 2 |
| App name, bundle identifier, application ID, icon | Phase 2 |
| A test portal instance with synthetic data | Phase 1 |
| Decision on payments in the app | G0, confirmed before Phase 7 |
| Apple push key and Google push project | Phase 8 |
| Privacy policy, support and marketing addresses for the stores | Phase 10 |
| Test devices and testers for beta | Phase 9 |
| Legal review of store texts and in-app policy wording | Phase 10 |

### 4.4 Stop conditions

Stop and report at once, without waiting for a gate, if you find: a security weakness in the live portal; exposed credentials; suspected exposure of a signing, push or store key; a store rule that makes an approved design impossible; data loss or corruption; or a requirement that conflicts with section 3.

## 5. Definition of done for every phase

A phase is ready for its gate only when all of these are true:

1. Scope of the phase is delivered on both platforms, or the split is approved.
2. Automated checks pass on the final commit of each repository.
3. New server behaviour has tests that fail without the change and pass with it, including refusal cases and object-level authorisation.
4. Every acceptance case of the phase was run by hand on the final build and recorded.
5. Accessibility checks for the phase's screens are recorded, including a screen-reader pass on each platform.
6. A security review of the phase's changes is recorded with findings and their status. No High or Medium finding is open at a gate unless the owner has accepted that finding, by name, in writing.
7. Context, status, decision records, session logs, upgrade notes and user-facing guides are updated.
8. Known limits and everything not tested are listed.

## 6. Phases

Each phase lists its objective, scope, deliverables, acceptance and gate. "Server" means the portal repository; "apps" means the mobile repository.

### Phase 0 — Discovery, decisions and plan

Objective: agree what will be built and confirm the starting point. No application code and no server code is written in this phase.

Scope:

- Read the architecture and the portal's context, status, decisions and go-live documents.
- Check section 4 of the architecture against the portal's code and correct it.
- Confirm the portal's own go-live state; mobile work depends on a portal that is live and stable. Report honestly if it is not.
- Read Apple's and Google's current rules on account deletion, payments for services, sign-in, privacy declarations and minimum functionality, and record what applies.
- Write decision records for D-01 to D-12 with a recommendation and alternatives.
- Produce the screen inventory (every customer screen and its states), the mobile API operation list, the threat model, the test and device matrix, and the delivery plan by phase with relative sizes.
- List the owner-only inputs and when each is needed.

Deliverables: corrected architecture; decision records; screen inventory; operation list; threat model; test and device matrix; store-rules note; plan; risk list.

Acceptance: every [C] item in the architecture is resolved or explicitly left open with an owner; every decision has a recommendation; nothing in the plan depends on an unstated assumption.

Gate G0 asks: approve the decisions, the scope of the first release and the plan; approve starting Phase 1.

### Phase 1 — Server foundation: contract, session and devices

Objective: give native clients a safe door into the portal. Server only.

Scope (architecture items MS-01, MS-02, MS-03, part of MS-12):

- Mobile API framework: adapters over existing services, generated OpenAPI description, one error body with stable codes and correlation ID, idempotency keys, cursor pagination, entity tags, app-version gate, administrator setting to enable the surface (off by default).
- Device registry; device-bound opaque access tokens; rotating single-use refresh tokens with reuse detection; a device proof required on every token-issuing call including refresh, with a replay cache; a policy for devices without hardware-backed keys; idle and absolute limits for device sessions, separate from the web's; the list of events that revoke device sessions; step-up held on the server-side device session; customer and administrator revocation.
- Native sign-in, MFA challenge, registration, e-mail verification and password reset endpoints over the existing sign-in state machine, with the same rate limits, back-off and audit events.
- Audit events and SIEM fields for the above; administrator screen listing an account's devices.
- Migrations, upgrade notes, rollback notes.

Deliverables: server increment merged; published OpenAPI description; a command-line or scripted client that performs sign-in with MFA, refresh, a read call and sign-out against the test instance; security review.

Acceptance: parity tests show the mobile sign-in obeys every rule of the web sign-in; a replayed refresh token revokes the session and raises an audit event; a token or a refresh without a valid device proof is refused; a replayed proof is refused; a step-up ends after the web's window and is not extended by refresh; an idempotency key reused with a different body is refused; another customer's object answers as not found; the surface is unreachable when the setting is off; the portal's existing checks and upgrade tests pass.

Gate G1 asks: approve the contract and the session design as built; approve starting Phase 2.

### Phase 2 — Application foundations

Objective: two empty but production-shaped applications.

Scope:

- Mobile repository with the agreed layout, branch protection, pull-request checks, signing set-up in CI, and the documents folders.
- Projects and modules for both apps following the four layers in the architecture.
- Design system from shared tokens: colours, type, spacing, components, light and dark themes, tablet layouts.
- Core: generated API clients, error mapping, correlation, secure storage, device key creation, configuration fetch, structured logging, the five screen states.
- Accessibility and UI test harnesses; a component gallery screen for review.
- Internal distribution: TestFlight internal and Play internal testing.

Deliverables: installable internal builds that start, fetch public configuration from the test instance and show the component gallery; CI green; context and decision records.

Acceptance: both builds install on real devices; the gallery passes the accessibility checks at the largest text size and in dark theme; no secret in the repository or binaries (verified by scan and by inspection of the built packages).

Gate G2 asks: approve the look and the foundations; approve starting Phase 3.

### Phase 3 — Sign-in, MFA and account security

Objective: a customer can get in and manage their security, natively.

Scope:

- Sign-in with e-mail and password; MFA by authenticator code, e-mail code and recovery code; passkeys through the native sheets if the portal supports them (MS-04, association files).
- Registration, e-mail verification and password reset.
- External single sign-on (OpenID Connect and SAML) through the system browser sheet when the administrator has enabled it, using the single-use hand-off code of architecture section 9.7.
- Security screens: MFA methods, passkeys, recovery codes, devices with sign-out, app lock, sign-out everywhere.
- Step-up handling for sensitive actions.
- Session behaviour: refresh, expiry, revocation, minimum-version refusal, sign-out wipe.

Acceptance: every sign-in path and every refusal (wrong code, rate limit and back-off, suspended or disabled account, expired challenge, revoked device, old app version) behaves as on the web and shows a clear message; no token or session identifier appears in any URL; a hand-off code cannot be redeemed twice, late, without the PKCE verifier or with another device key; an Android passkey from a signing hash that is not on the administrator's list is refused; tokens are absent from backups and logs; killing and relaunching the app at each step never leaves a half-signed-in state; screen readers can complete every flow.

Gate G3 asks: approve sign-in and security; approve starting Phase 4.

### Phase 4 — Reading: home, orders, policies, invoices, notifications

Objective: a customer can see everything they can see on the web.

Scope (MS-05): home; order list; order detail with phases, status and timeline; the workspace in read-only form; policies and acceptance history with stamped copies; invoice list and detail; in-app notification list; settings; the customer menu as configured by the administrator; welcome wizard if enabled; encrypted read cache and offline reading.

Acceptance: each screen matches the web for the same synthetic customer, including a read-only member and an order on an older workflow format; hidden and staff-only items never appear in any response or cache; offline reading shows the age of the data; smallest phone and largest tablet layouts have no clipping or overflow.

Gate G4 asks: approve the reading experience; approve starting Phase 5.

### Phase 5 — Order actions

Objective: a customer can move their order forward.

Scope (MS-06): start an order; continue through phase steps; read and accept items, including while a phase is submitted or locked; typed signature; choices; submit with confirmation; request-changes and reopen states; cancel where allowed.

Acceptance: every action is offered only when the server offers it; every server refusal code has a specific message and a way forward; no dead end exists for the customer in any workflow state covered by the portal's own test workflows; double taps, lost connections and retries never produce a second action; the last phase and completion wording match the web.

Gate G5 asks: approve order actions; approve starting Phase 6.

### Phase 6 — Files, documents and recordings

Objective: a customer can send and receive documents and audio.

Scope (MS-07): file lists; upload from camera, photo library and files; document scanning to PDF; resumable background uploads with progress; remove own upload before submit; download and view through tickets; audio recording with pause, review and upload; server conversion status.

Acceptance: a large upload survives loss of connection and app termination and completes once; refused types and sizes are explained; a hidden file cannot be listed, viewed or fetched by any route; viewed documents do not remain on the device; recording works with the screen locked where the platform allows and stops cleanly on a phone call; permissions are requested only when needed, with a clear reason.

Gate G6 asks: approve files and recordings; approve starting Phase 7.

### Phase 7 — Messages and payments

Objective: a customer can talk to the team and settle invoices.

Scope (MS-08, MS-09): conversations per order with attachments and read state; invoices with payment through provider-hosted checkout in a system browser tab and return by app link; payment status from the server; receipts. If the owner's payment decision at G0 was to pay on the web only, build the hand-off to the web portal instead and stop there.

Acceptance: the app never shows an invoice as paid unless the server says so; abandoning or failing checkout leaves a correct state; the payment design matches the recorded store-rules decision; messages respect the customer menu setting and remain reachable from an order and a notification.

Gate G7 asks: approve messages and payments; approve starting Phase 8.

### Phase 8 — Push notifications and links

Objective: the app can be woken and opened at the right place, without leaking anything.

Scope (MS-10, rest of MS-04): push device registration and preferences; senders to Apple and Google from the portal worker; content-free payloads; administrator settings; audit events; universal links and app links for orders, messages, invoices, verification, reset, invitations and payment return; association files served only when configured; "open in the app" banner on the portal.

Acceptance: no personal data appears in any push payload (verified by capturing payloads); a push for a signed-out or revoked device is not sent; a failed push never repeats or blocks a business action and never leaves a job that blocks a portal upgrade; every link works signed in, signed out and with the app not installed; a crafted link cannot reach another customer's data or skip sign-in.

Gate G8 asks: approve push and links; approve starting Phase 9.

### Phase 9 — Hardening and verification

Objective: prove the applications are ready for real customers.

Scope: account deletion in the app (MS-11) if not already delivered; optional attestation (MS-13); analytics with consent and masking (MS-14); performance and battery passes; full accessibility pass on real devices with VoiceOver and TalkBack; the MASVS evidence table; an independent security test of the apps and the mobile API; privacy declarations drafted from actual data flows; resilience tests (no network, slow network, server errors, maintenance mode, clock changes, low storage); the device matrix; closed beta with invited testers on the production-like instance.

Acceptance: every MASVS row and every accessibility row has evidence or is listed as a gap with an owner decision; no open High or Medium security finding unless the owner has accepted it by name in writing; beta feedback triaged; crash-free and start-up figures reported with how they were measured.

Gate G9 asks: accept the residual risks listed; approve preparing the store submission.

### Phase 10 — Store submission, release and operations

Objective: publish and be able to run it.

Scope: store listings written for search with screenshots for each device class; review notes and a synthetic demo account for the reviewers; privacy and data-safety declarations; age rating; submission; staged roll-out; monitoring; runbooks for a bad release, a revoked push key, an expired signing certificate, a forced update and a store rejection; hand-over documents; support guide for customers.

Acceptance: both apps approved and available; staged roll-out plan followed; the forced-update gate proven on a test version; runbooks rehearsed where possible; final Phase Report lists everything not verified.

Gate G10 asks: approve widening the roll-out to all customers; decide what, if anything, goes into Phase 11.

### Phase 11 — Later options, each separately approved

Staff companion features; widgets; wallet passes; native payment sheets; additional languages; further tablet and foldable refinements. Nothing here is started without its own written scope and approval.

## 7. Quality bars

| Area | Bar |
|---|---|
| Screen states | Loading, content, empty, error with retry and offline on every screen |
| Layout | No clipping or overflow from the smallest supported phone to the largest tablet, both orientations, largest text size |
| Touch targets | At least 44 by 44 points on iOS, 48 by 48 density-independent pixels on Android |
| Start-up and responsiveness | Budgets proposed in Phase 0, measured on a mid-range device, reported at every gate |
| Errors | Every server refusal code mapped to a message that says what happened and what to do |
| Text | One source for both platforms; no hard-coded user-facing strings |
| Privacy | No personal data in logs, analytics events, push payloads, screenshots in the app switcher or crash reports |
| Tests | New behaviour has tests; a fixed defect gets a test that failed before the fix |
| Documents | A new engineer can build, run and release from the repository documents alone |

## 8. Templates

### 8.1 Phase Report

```text
PHASE N REPORT — <phase name>
Builds: iOS <version (build)> from <commit>; Android <version (code)> from <commit>
Server: portal <commit>, increment <number>

1. Delivered            <scope item> — done / partly / not done, with reason
2. Verified by me       <what> — <how: test name, device, build>
3. Reported by others   <what> — <who>
4. Not verified         <what> — <why>
5. Acceptance cases     <case> — pass / fail — tapped or through an interface — build
6. Automated checks     <check> — result — commit
7. Accessibility        <screen> — tool result — screen-reader result
8. Security review      <finding> — severity — status
9. Decisions recorded   <decision record>
10. Defects found in the portal
11. Known limits
12. Changes to plan or scope proposed
13. Owner inputs needed for the next phase
```

### 8.2 Approval Request

```text
GATE G<N> — decision needed
Summary in three lines.
What you are approving: <list>
What you are not approving: <list>
Risks you are accepting: <list>
Reply with one of:
  APPROVE PHASE <N+1>
  CHANGES: <what to change>
  HOLD
```

### 8.3 Decision record

```text
Title, date, status (proposed / accepted / replaced)
Context — Decision — Alternatives considered — Consequences — How to reverse
```

### 8.4 Session log entry

```text
Date and session number
Requests received (summarised)
Work done, with commits and pull requests
Results and evidence
Open items and next steps
```

## 9. How to begin

1. Confirm you have read sections 1 to 8 and the architecture.
2. Start Phase 0. Write no application or server code.
3. Your first message to the owner lists: what you have read, what you could not access, the questions that block Phase 0, and the owner-only inputs to start now (developer account enrolments).
4. Work to Gate G0 and stop.
