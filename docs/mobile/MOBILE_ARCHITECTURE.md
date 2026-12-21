# ReadyPackets Mobile — Architecture

Status: design proposal. Nothing in this document is built. It describes how fully native iOS and Android applications would be added to the self-hosted ReadyPackets customer portal, and what the portal itself must gain first. The build is governed by [MOBILE_MASTER_PROMPT.md](MOBILE_MASTER_PROMPT.md), which delivers this design in phases, each needing the owner's approval.

Reading guide: sections 1–4 set scope and the starting point; 5–7 the overall shape; 8–12 the server contract, identity, features, push and links; 13–17 security, data, logging, analytics and accessibility; 18–22 design, delivery, testing, server work items and risks.

## 1. Purpose and scope

### 1.1 Purpose

Give ReadyPackets customers a native application on iPhone, iPad and Android phones and tablets for the work they do most: following an order, completing what is asked of them, sending files and recordings, reading and accepting policies, paying invoices and talking to the team.

### 1.2 In scope for the first release

- Customer role only: owner, contributor and read-only viewer of an order.
- iOS and iPadOS, and Android phones and tablets, built natively on each platform.
- The portal server changes that the applications need (section 21).

### 1.3 Out of scope for the first release

- Staff and administrator consoles. They stay in the web portal. A staff companion is a later, separately approved option.
- Any change to business rules. The server stays the only place where rules are decided.
- Wearables, widgets, desktop applications and in-app purchase.

### 1.4 Principles carried over from the portal

1. Self-hosted. The applications talk only to the owner's portal, plus Apple and Google services that the platforms make unavoidable (push delivery, app attestation, store distribution).
2. No dependency on Perplexity in code, build, sign-in or runtime.
3. Local accounts with multi-factor authentication first; other sign-in types only when an administrator has configured them.
4. Zero trust: every request is authenticated, authorised and validated on the server; the application is never trusted to enforce a rule.
5. Detailed logging with correlation from the tap to the audit record.
6. Accessibility, responsive layout on every screen size, and a professional, calm visual design.
7. Modern delivery practice: version control, reviews, automated checks, signed releases, a context file and session logs in the repository.
8. No certification or compliance claim is made by this document. Targets are named; conformance has to be demonstrated and reviewed.

## 2. Decisions proposed

Each row becomes an architecture decision record in Phase 0 and can be changed there.

| ID | Decision | Proposed choice | Main alternative |
|---|---|---|---|
| D-01 | UI technology | SwiftUI on iOS, Jetpack Compose on Android | One cross-platform UI toolkit |
| D-02 | Shared code | None at run time; shared contract, design tokens, strings and test vectors | Shared core library |
| D-03 | Wire contract | New REST and JSON surface `/api/mobile/v1`, described in OpenAPI, generated from the server's existing schemas | Call the web procedures directly |
| D-04 | Sign-in | Native screens for local accounts and MFA; system browser sheet only for external SSO | System browser sheet for everything |
| D-05 | Session | Short-lived opaque access token plus rotating refresh token, both bound to a device key | Reuse the web cookie |
| D-06 | Push | Direct from the portal worker to APNs and FCM; content-free payloads by default | Third-party push relay |
| D-07 | Offline | Encrypted read cache and an upload queue; no offline state changes | Full offline editing |
| D-08 | Payments | Provider-hosted checkout in a system browser tab, returning by app link | Native payment sheets |
| D-09 | Server address | Fixed at build time in release builds | User-entered server address |
| D-10 | Repository | New private repository for the two applications; server changes stay in the portal repository | Single repository |
| D-11 | Minimum OS | iOS and iPadOS 17; Android 10 (API 29) | Older versions |
| D-12 | Certificate pinning | Off by default; optional key pinning with backup pins | Always on |

Reasons in brief. D-01 and D-02: the owner asked for fully native applications; sharing the contract instead of code keeps each app idiomatic and avoids a third toolchain. D-03: the web client uses typed procedures that suit a TypeScript client; Swift and Kotlin clients are safer generated from an OpenAPI description, and a separate surface lets the mobile contract be versioned without constraining the web client. D-04: native screens are what "fully native" means to a customer; SSO must use the system browser sheet so the identity provider's own protections apply. D-05: the web session is a browser cookie tied to browser protections that do not exist in an app. D-09: a fixed address removes a phishing route. D-11: the lower bounds also match the ranges in which Microsoft's Clarity mobile SDK records sessions (iOS 16 and later, Android API 29 and later; see section 16).

## 3. Users, devices and qualities

| Quality | Target |
|---|---|
| Devices | Smallest supported phone widths up to tablets and foldables; portrait and landscape; split view on tablets |
| Accessibility | WCAG 2.2 level AA as applied to native applications; platform screen readers, text scaling and switch access |
| Security | OWASP MASVS as the verification baseline for the apps; OWASP API Security Top 10 for the new server surface |
| Privacy | Collect the minimum; analytics off until consent; no personal data in push payloads or logs |
| Reliability | Every state change is safe to retry; an interrupted upload resumes |
| Compatibility | The server supports the current and the two previous released app versions; older versions are told to update |
| Parity | iOS and Android ship the same features at the same gate unless the owner approves a split |

## 4. Starting point in the portal

Tags: [R] read in the repository documents on `main`; [C] to confirm against the code in Phase 0; Confirmed: checked against the code on `main` at `a18a052d`, with the file named (see the fact-check record at the end).

| Area | Today | Tag |
|---|---|---|
| Client and server contract | Web client calls typed procedures (tRPC) validated with shared schemas in `shared/` | [R] |
| Public API | Versioned `/api/v1` with an OpenAPI description; off by default; authenticated with scoped service keys meant for system integrations | [R] |
| Public API as a customer | Not callable with a customer's own sign-in: every `/api/v1` call needs a scoped service key (`Authorization: Bearer rpk_…`), and the caller is always that key, never a user | Confirmed (`server/modules/publicApi/engine.ts`, `server/modules/publicApi/ports.ts`) |
| Web session | `__Host-` cookie, Secure, HttpOnly, SameSite=Strict, plus a CSRF token | [R] |
| Sign-in | Local accounts with mandatory MFA; authenticator app, e-mail code or both per account; step-up for sensitive actions | [R] |
| Passkeys | WebAuthn is present in the portal | [R] |
| Passkeys role | A second factor only: a passkey answers the MFA challenge, step-up and recovery-code reissue, never the first step; local sign-in starts with e-mail and password, and Entra single sign-on is available when configured | Confirmed (`server/modules/assurance/API.md`, `server/modules/identity/router.ts`) |
| External sign-in | Entra ID through OpenID Connect and SAML, when configured | [R] |
| Installable web app | Manifest and a service worker that caches only the public shell | [R] |
| App association files | `apple-app-site-association` and `assetlinks.json` are not served until an app exists | [R] |
| Notifications | In-app notifications; no push of any kind | [R] |
| Files | Authorised downloads through short-lived tickets | [R] |
| Uploads | Multipart `POST /api/files/upload/:orderId`; by default 25 MiB per file, 52 MiB per request and 8 files, which an administrator can raise to at most 100 MiB, 256 MiB and 12; no chunked or resumable upload | Confirmed (`server/modules/files/settings.ts`, `server/modules/files/http.ts`) |
| Audio | Recordings are kept and also converted by the server to WebM/Opus | [R] |
| Account deletion by the customer | No self-service request. An administrator-side path exists that moves a suspended customer account to trash and purges it (`trash.purge` capability with step-up), including erasing the accepted policy copies on purge | Confirmed (`server/modules/trash/router.ts`, `server/modules/identity/trash.ts`, `server/modules/compliance/trashParticipant.ts`, `server/modules/community/index.ts`) |
| Payments | Provider-hosted Stripe and Square checkout, off until configured | [R] |
| Analytics | PostHog and Microsoft Clarity for the web, off by default | [R] |
| Order screen fields | The server tells the client what the customer may do: `orders.stages.workspace` returns `customerAcknowledgementsPending` for the order and, per phase, `waitingOn` (`payment`, `team`, `status_action` or null), `canSubmit`, `canNext` and `locked`; `orders.requirements.forOrder` returns `readOnly` and `readOnlyReason`; the customer's choices are the `transitions` list of `orders.get` | Confirmed (`server/modules/orders/stages.ts`, `server/modules/orders/requirements.ts`, `server/modules/orders/orderService.ts`) |
| Customer menu | Administrators choose which menu items customers see | [R] |

Consequence: the portal already has the rules, the data and the audit trail. What it lacks for native apps is a contract they can consume, a session model for a non-browser client, push delivery, app association files and customer account deletion.

## 5. System context

```mermaid
flowchart LR
  subgraph Device
    IOS[iOS app<br/>SwiftUI]
    AND[Android app<br/>Compose]
  end
  subgraph Portal[Self-hosted portal]
    EDGE[Reverse proxy<br/>TLS, rate limits]
    MAPI[Mobile API<br/>/api/mobile/v1]
    WEB[Web procedures]
    SVC[Domain services<br/>orders, files, policies, billing, identity]
    DB[(Database)]
    STORE[(File storage)]
    WORK[Background worker<br/>jobs and outbox]
    AUD[Audit log and SIEM forwarder]
  end
  APNS[Apple push service]
  FCM[Google push service]
  PAY[Payment provider<br/>hosted checkout]
  IDP[External identity provider<br/>optional]

  IOS --> EDGE
  AND --> EDGE
  EDGE --> MAPI
  EDGE --> WEB
  MAPI --> SVC
  WEB --> SVC
  SVC --> DB
  SVC --> STORE
  SVC --> AUD
  SVC --> WORK
  WORK --> APNS
  WORK --> FCM
  APNS --> IOS
  FCM --> AND
  IOS -. system browser tab .-> PAY
  AND -. system browser tab .-> PAY
  IOS -. system browser sheet .-> IDP
  AND -. system browser sheet .-> IDP
```

The mobile API and the web procedures are two doors into the same domain services. No rule is written twice.

## 6. Technology choices

| Concern | iOS and iPadOS | Android |
|---|---|---|
| Language | Swift, strict concurrency | Kotlin |
| UI | SwiftUI; UIKit only where a system component requires it | Jetpack Compose; Material 3 |
| Concurrency | async/await, actors | Coroutines and Flow |
| Navigation | NavigationStack with typed routes | Navigation for Compose with typed routes |
| Networking | URLSession, including background sessions | OkHttp |
| API client | Generated from the OpenAPI description | Generated from the OpenAPI description |
| Serialisation | Codable | kotlinx.serialization |
| Secrets | Keychain; keys in the Secure Enclave | Keystore; StrongBox when present |
| Local data | Encrypted database and files with complete file protection | Encrypted database and files |
| Background work | BGTaskScheduler, background URLSession | WorkManager |
| Dependency injection | Plain initialiser injection | Hilt |
| Passkeys | AuthenticationServices | Credential Manager |
| Push | APNs | FCM |
| Document preview | Quick Look | Platform viewers through a secured content provider |
| Audio capture | AVFoundation | MediaRecorder or AudioRecord |
| Tests | XCTest, XCUITest | JUnit, Compose UI tests |

Third-party libraries are kept few. Each one needs a recorded reason, a licence check and a pinned version.

### 6.1 Shared between the two apps

- `contracts/openapi.json`: copied from a tagged portal release, never edited by hand.
- `design/tokens.json`: colours, type scale, spacing, radii and motion, turned into Swift and Kotlin constants at build time.
- `strings/`: one source of user-facing text, exported to each platform's format.
- `test-vectors/`: sample responses, error bodies and signing vectors used by both test suites.

## 7. Application architecture

Both apps use the same four layers and the same names.

| Layer | Holds | May depend on |
|---|---|---|
| Presentation | Screens, view models, navigation, accessibility labels | Domain |
| Domain | Use cases and plain models; no platform types | Nothing below it by name; interfaces only |
| Data | Repositories, generated API client, cache, upload queue | Platform |
| Platform | Keychain or Keystore, biometrics, push, files, logging | The operating system |

Rules:

1. One-way data flow. A view model exposes one state value and accepts events.
2. The app renders what the server says. Whether a button exists, whether a phase is locked and what the customer must do next come from server fields, never from the app reading workflow settings. This rule comes from defects found in the web client during increment 21.
3. State-changing calls are never optimistic. The screen shows progress, then the server's answer.
4. Every screen has five states designed: loading, content, empty, error with retry, and offline.
5. Feature modules do not import each other; they meet through the domain layer.

### 7.1 Modules

`App` (start-up, navigation shell), `DesignSystem`, `Core` (networking, session, storage, logging, configuration), then features: `SignIn`, `Home`, `Orders`, `OrderWizard`, `Requirements`, `Files`, `Recording`, `Messages`, `Billing`, `Policies`, `Notifications`, `Settings`, `Security`.

## 8. Server contract: the mobile API

### 8.1 Shape

- Base path `/api/mobile/v1`, JSON over HTTPS, described by `/api/mobile/v1/openapi.json`.
- Each operation is a thin adapter that validates input with the existing shared schema and calls the same domain service as the web procedure. Tests assert that both doors give the same answer for the same caller.
- Off by default behind an administrator setting, like the other optional surfaces.

### 8.2 Conventions

| Topic | Rule |
|---|---|
| Versioning | Breaking changes mean a new major path; additive changes within `v1`; the description is the contract and is checked in CI for breaking changes |
| App version gate | Every request carries platform, app version and build. Below the minimum supported version the server answers 426 with an update message; sign-out still works. These values are supplied by the client and can be forged: they are for compatibility and diagnostics, never a security control |
| Errors | One problem body for every error: stable machine code (the portal's existing codes, for example `REQUIREMENTS_UNMET`), human message, correlation ID, field errors, retry hint |
| Idempotency | Every state-changing request carries an idempotency key, scoped to the account, the device and the operation. The server stores a hash of the request body with the key. A repeat with the same body inside the window returns the first result; a repeat with a different body is refused. The window is set in Phase 0 (proposed: 24 hours) |
| Pagination | Cursor based; the server sets the page size limit |
| Caching | Entity tags on read endpoints so unchanged data costs little |
| Time | UTC instants on the wire; the server also returns the business time zone for display of stamped dates |
| Correlation | The app sends a new correlation ID per user action; the server echoes it and writes it to logs and audit records |
| Limits | Per-device, per-account and per-address rate limits; the existing sign-in rate limits and per-account back-off apply unchanged |
| Authorisation | Object-level checks on every identifier; an order the caller cannot read answers as not found |

### 8.3 Operation families

| Family | Examples |
|---|---|
| Configuration | Public bootstrap: branding, enabled sign-in methods, minimum app version, legal links, analytics settings |
| Identity | Sign-in steps, MFA challenge, token refresh, sign-out, registration, e-mail verification, password reset |
| Account | Profile, MFA methods, passkeys, recovery codes, devices, notification preferences, account deletion request |
| Navigation | The customer menu as the administrator configured it |
| Orders | List, detail, timeline, the phase workspace with server-decided actions, start, submit, choose, cancel |
| Requirements | Items to read and accept, typed signature, stamped accepted copies |
| Files | List, upload session, upload part, complete, remove own upload, download ticket |
| Recordings | Create, upload, status of server conversion |
| Messages | Conversations per order, send, mark read |
| Billing | Invoices, payment session start, payment status |
| Policies | Published policies, acceptance history |
| Notifications | In-app list, read state, push device registration |

## 9. Identity, session and device trust

### 9.1 Sign-in for local accounts

```mermaid
sequenceDiagram
  participant U as Customer
  participant A as App
  participant S as Portal
  U->>A: e-mail and password
  A->>S: start sign-in (device public key, attestation if enabled)
  S-->>A: MFA required, allowed methods, challenge ID
  U->>A: code, passkey or recovery code
  A->>S: complete challenge, signed with device key
  S-->>A: access token, refresh token, device ID
  A->>A: store tokens in Keychain or Keystore
  A->>S: API calls with access token and proof signed by device key
```

- The sign-in state machine lives on the server and is the one the web uses: same password rules, same MFA rules, same rate limits and back-off, same audit events. The app only presents steps.
- MFA cannot be skipped or remembered on the device beyond what the portal already allows.
- Registration, e-mail verification and password reset are native screens over the same server flows. Links in e-mails open the app when it is installed (section 12) and the web otherwise.

### 9.2 Device key and proof of possession

- On first launch the app creates a P-256 signing key in the device's secure hardware (Secure Enclave, StrongBox or the trusted execution environment), marked so that it cannot be exported.
- The public key is registered with the device record at sign-in. The server stores its thumbprint, and every token issued to that device is bound to that thumbprint.
- Each request carries a short-lived proof signed by that key over the method, path, a timestamp, a unique proof identifier and a server-supplied nonce, in the manner of DPoP (RFC 9449). This applies to ordinary API calls and to every call that issues or renews a token: completing sign-in, redeeming a single sign-on hand-off code (9.7), refresh and step-up.
- A proof is accepted once. The server keeps a replay cache of proof identifiers for the acceptance window, allows only a small clock difference (proposed: 60 seconds, set in Phase 0) and rotates the nonce. A request with a stale nonce is answered with a new nonce and retried once by the app.
- Devices without hardware-backed keys (some older Android devices, emulators): an administrator setting chooses between refusing them and allowing them with the device recorded as software-keyed. Proposed default: allow and record. Android key attestation can serve as evidence of where the key lives. The device record shows the key type to the customer and the administrator. For a device recorded as software-keyed the binding is weaker, because the key can be copied along with the tokens; the same setting can give such devices shorter session limits.
- What this gives on a device with a hardware-backed key: a token copied off the device, out of a backup or off the network cannot be used anywhere else, and that includes the refresh token. What it does not give: protection against malicious software running on a compromised device, which can ask the hardware to sign for it. That case is answered by short lifetimes, step-up, revocation and the optional attestation in 9.8.

### 9.3 Tokens

| Token | Form | Lifetime | Stored | Notes |
|---|---|---|---|---|
| Access | Opaque random reference, looked up on the server | Minutes | Memory, and Keychain or Keystore for relaunch | Revocable at once; carries no data |
| Refresh | Opaque, single use, rotated on every use | Bounded by idle and absolute limits set by the administrator | Keychain or Keystore, this device only, not backed up | Reuse of an old refresh token revokes the whole device session and raises a security audit event |

Opaque tokens are chosen over self-contained signed tokens so that revocation, role changes and administrator sign-out take effect on the next request.

Refresh needs the device proof of 9.2. A refresh token presented without a valid proof from the key it is bound to is refused, the device session it belongs to is revoked as it would be for a reused refresh token, and a security audit event is recorded.

Lifetimes. The web defaults are a 30-minute idle timeout and a 12-hour absolute lifetime. Device sessions get their own administrator settings for idle and absolute limits instead of sharing the web values, so that neither has to be loosened for the sake of the other. The proposed defaults are decided in Phase 0. As on the web, a stricter setting shortens sessions that are already live.

Revocation. These events end every device session of an account and remove its push registrations: password change or reset, a change or reset of MFA methods, reissue of recovery codes, the account being disabled, moved to trash or purged, a role change, an administrator's "revoke all" and the customer's "sign out everywhere". Where the web keeps the current browser session after one of these events, the current device may be kept in the same way; mobile is never more lenient than the web. The list is matched against the web's behaviour in Phase 0.

### 9.4 Devices

- A customer sees their signed-in devices under Security (name, platform, app version, last used, approximate location only if the portal already records it) and can sign any of them out.
- An administrator can revoke a device or all devices of an account.
- Sign-out deletes tokens, cached data and the push registration, and tells the server.

### 9.5 Step-up and local unlock

- Sensitive actions (changing MFA, adding a passkey, account deletion, anything the portal already steps up) return `STEP_UP_REQUIRED`. The app runs a fresh MFA challenge and retries with the same idempotency key and a proof from the same device key.
- The step-up is recorded on the server against the device session, never in a token and never on the device. It lasts the same 10 minutes as on the web. Refreshing tokens neither extends it nor carries it into a new session.
- App lock: optional biometric or device-passcode unlock after a period in the background. It protects the device session. It is not an MFA factor and never replaces a server challenge.

### 9.6 Passkeys

Native passkey sheets are used with the portal's domain as the relying party, which requires the association files in section 12. Their role follows the portal's existing behaviour: today a passkey is a second factor (MFA challenge and step-up), not a first factor.

Origin check. Today the server accepts a passkey response from one origin only, the portal's canonical web address, and the relying-party ID is that address's host name. iOS presents the same HTTPS origin through associated domains. Android's Credential Manager presents an origin of the form `android:apk-key-hash:<hash of the app's signing certificate>`, so an Android passkey would be refused by the server as it stands. MS-04 therefore adds an administrator-configured list of exact app origins, taken from the same signing fingerprints as `assetlinks.json`. The relying-party ID, the web origin and the requirement for user verification do not change. The origin check is never widened to a pattern and never skipped. A response from a signing hash that is not on the list must be refused, and a test proves it.

### 9.7 External sign-in

When an administrator has enabled external sign-in (Entra ID through OpenID Connect or SAML), the app opens the portal's single sign-on start address in the system browser sheet (ASWebAuthenticationSession, Custom Tabs). Embedded web views are never used for sign-in. The portal's MFA mode for single sign-on applies unchanged.

The identity provider's answer goes to the portal, not to the app. Towards the app, the portal plays the part of the authorisation server (RFC 8252, with PKCE):

1. The app creates a PKCE verifier and a state value and starts the flow with the PKCE challenge, the state and its device public key.
2. The portal completes OpenID Connect or SAML, and its own MFA rule for single sign-on, inside the browser sheet.
3. The portal redirects to an HTTPS link that only the app can claim, carrying a single-use hand-off code that lives about 60 seconds, and the state. Nothing else is in the link.
4. The app checks the state and redeems the code at the mobile API with the PKCE verifier and a proof signed by the device key registered in step 1. Only then are tokens issued, in the response body.

Rules: no token and no session identifier is ever placed in a URL. The code is bound to the PKCE challenge and to the device key, works once and expires quickly; a second or late redemption fails and is recorded as a security audit event. The flow started for the app does not leave a web session in the browser, and a browser cookie never becomes the app session.

### 9.8 App attestation

App Attest on iOS and Play Integrity on Android can be requested at device registration as a risk signal. It is optional, set by the administrator (off, record only, require), and depends on Apple and Google services being reachable.

### 9.9 Account deletion

Apple requires that an app which supports account creation lets people start deleting their account inside the app ([App Review guideline 5.1.1(v)](https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion/)). The portal has no customer self-service deletion today, so this is server work: a stepped-up deletion request, a clear statement of what is kept for legal reasons, the existing retention and audit rules, and an administrator queue if deletion is not immediate. Google Play's corresponding rule is confirmed in Phase 0.

The portal already has an administrator-side path that moves an account to trash and purges it (section 4). MS-11 builds the customer's request on that path instead of writing a second deletion routine. A deletion request revokes the account's device sessions and push registrations at once.

## 10. Feature design

| Feature | Behaviour | Notes |
|---|---|---|
| Home | What needs the customer's attention first, then recent orders | Mirrors the web dashboard |
| Orders | List with status colour and one main action: Start order, Continue order, Open order or View order | Labels come from the server |
| Order workspace | Phase steps, who the order is waiting on, pending items to read and accept, choices, submit with confirmation | All driven by server fields; read-only members see no actions |
| Requirements | Read and accept, typed signature where required, view the stamped accepted copy | Stamp shows client name, date in the business time zone and the legal entity |
| Files | See files shared with the customer, upload from camera, photo library and files, remove own upload before submit | Hidden and staff-only files are never listed or fetched |
| Document scan | Camera capture to PDF using the platform scanner | New value over the web |
| Recording | Record, pause, review, upload; server converts | 30-minute limit as on the web unless the administrator changes it |
| Messages | Conversation per order, attachments, read state | Respects the customer menu setting; still reachable from an order and a notification |
| Billing | Invoices, pay through hosted checkout, receipt | Section 10.2 |
| Policies | Published policies and the customer's acceptance history | |
| Notifications | In-app list and push preferences per category | Section 11 |
| Settings and Security | Profile, MFA methods, passkeys, recovery codes, devices, app lock, analytics consent, account deletion | |
| Welcome wizard | Shown on first sign-in when the administrator has enabled it | |

### 10.1 Files and uploads

- Upload uses a server-issued upload session with parts, so a large file or a recording resumes after a lost connection and continues in the background. The portal has no resumable upload today (multipart only, section 4), so this is server work (section 21).
- Each part is checked on the server; type and size limits are the portal's. The malware-scan hook applies to mobile uploads as to web uploads.
- Downloads use the existing short-lived tickets. A downloaded document is held in the app's protected storage, opened in the platform viewer and removed when the viewer closes, unless the customer saves it elsewhere themselves.

### 10.2 Payments

- The app asks the server to start a payment for an invoice and opens the provider's hosted checkout in a system browser tab. The provider returns to an app link; the app then asks the server for the payment status. The app never decides that an invoice is paid.
- Store rules. Apple's guideline 3.1.3(e) says purchases of goods or services consumed outside the app must use methods other than in-app purchase ([App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/)). Whether ReadyPackets' services fall under that rule is decided with the owner in Phase 0 and, if needed, with Apple, before any payment screen is built. If the answer is uncertain, the first release shows invoices and sends the customer to the web portal to pay.
- Card entry screens are not built in the app; card data never touches the app or the portal.

## 11. Push notifications

| Aspect | Design |
|---|---|
| Sender | The portal's background worker, directly to APNs (token-based key) and FCM (HTTP v1). No relay service |
| Trigger | The same events that create in-app notifications; a push is a pointer to an in-app notification, not a separate message |
| Payload | Content-free by default: a category and an opaque notification ID. The text on the lock screen is generic, for example "There is an update on one of your orders". The app fetches the detail after it is unlocked and authenticated |
| Detail level | Administrator setting: generic (default) or include the order number. Never names, policy titles, message text or amounts. If the order number is included it can be read on a locked screen, and the setting says so |
| Registration | After sign-in, and only after the customer agrees at a moment that explains why. Tied to the device record; removed at sign-out or revocation. A push is sent only to a device whose session is still valid |
| Preferences | Per category in the app; the server enforces them |
| Delivery rules | At most once per notification per device, with a collapse key. A provider answer that the token is gone removes the registration. A failed push never blocks or repeats the business action |
| Job handling | Uses the portal's job system; the job is classified so that an interrupted run cannot leave an order blocked for upgrade |
| Credentials | Apple and Google sending keys are entered by the administrator in write-only fields, encrypted at rest like the portal's other secrets, never shown again and never in a repository |
| Device push tokens | Treated as personal data: encrypted at rest, never returned to any screen or response, deleted at sign-out, revocation and account deletion |
| Audit | Send attempts, outcomes and token removals are audit events without payload text |

Google's push service is a dependency the Android platform makes hard to avoid. It is used only as a wake-up channel; no personal data crosses it.

## 12. Links into the app

- Universal links (iOS) and app links (Android) for the portal's own addresses: an order, messages on an order, an invoice, e-mail verification, password reset, an invitation to share an order, and the payment return.
- The portal serves `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` only when an administrator has entered the app identifiers and signing fingerprints. Until then nothing changes for the web.
- Every link is treated as untrusted input: the app parses it against a fixed list of routes, requires a session, and asks the server for the object. A link never carries authority by itself; single-use tokens in e-mail links are redeemed by the server exactly as on the web.
- Verification, reset and activation tokens that arrive in a link are passed to the server once and nowhere else. The app never logs or stores them. If the app cannot handle a link (an old version, an unknown route), it opens the web address without redeeming the token.
- Custom URL schemes are not used for anything sensitive, because another app can claim them.
- The web portal shows an "open in the app" banner to signed-in customers on phones once an app exists.

## 13. Security architecture

### 13.1 Threats and answers

| Threat | Answer |
|---|---|
| Lost or stolen unlocked phone | App lock, short access tokens, step-up for sensitive actions, remote device sign-out |
| Token copied from a device or backup | Access and refresh tokens bound to a hardware key and useless without a fresh proof from it, excluded from backups, single-use refresh with reuse detection |
| Network interception | TLS only, platform transport security with no exceptions, optional key pinning |
| Malicious app catching a link or redirect | HTTPS app links only; the single sign-on hand-off code is bound to PKCE and the device key (9.7); no token in any URL; no custom schemes for sensitive flows |
| Phishing with a look-alike server | Server address fixed in release builds |
| Tampered or repackaged app | Store signing, optional attestation, server-side authorisation of everything |
| Rooted or jailbroken device | The app's own report is supplied by the client and can be forged, so it is diagnostic only. Only a verdict the server has verified (App Attest, Play Integrity) counts as a risk signal; the policy is set by the administrator; it is never the only control |
| Data left on the device | Encrypted cache, wipe on sign-out and revocation, no private data in logs, screenshots hidden in the app switcher and blocked on sensitive screens where the platform allows |
| Replay of a request | Idempotency keys, signed proofs with nonce and timestamp |
| Push used to leak or spoof | Content-free payloads; a push only causes an authenticated fetch |
| Vulnerable dependency or build | Pinned dependencies, software bill of materials, secret scanning, static analysis, signed builds from CI only |
| Abuse of the new server surface | Object-level authorisation tests, rate limits, schema validation, the API Top 10 used as a review checklist |

### 13.2 Verification baseline

The apps are reviewed against the OWASP MASVS control groups: storage, cryptography, authentication, network, platform interaction, code quality, resilience and privacy. Phase 9 produces a table with one row per control: how it is met, the evidence, and whether it was verified by test, by review or not at all.

### 13.3 Certificate pinning

Off by default. A self-hosted server renews its certificate often, and a wrong pin locks every customer out until an app update passes store review. If the owner wants pinning, the app pins the public key, ships at least one backup key, and the server keeps its key across renewals. The decision and the recovery plan are recorded before it is switched on.

### 13.4 Secrets

No secret is compiled into either app. Anything in the app binary is treated as public. Signing keys, store credentials and push keys live in CI secret storage and the portal's secret store, with named custodians and a rotation note.

## 14. Data on the device

| Data | Kept on device | Protection | Removed |
|---|---|---|---|
| Tokens and device key | Yes | Keychain or Keystore, this device only | Sign-out, revocation |
| Order list and details | Yes, for fast start and reading offline | Encrypted database | Sign-out, revocation, age limit |
| Messages | Recent only | Encrypted database | As above |
| Documents | Only while being viewed | Protected temporary storage | When the viewer closes |
| Uploads waiting to send | Yes | Encrypted files | When sent or cancelled |
| Recordings before upload | Yes | Encrypted files | When sent or discarded |
| Preferences | Yes | App storage | Uninstall |
| Analytics identifiers | Only after consent | App storage | Consent withdrawn |

Offline behaviour: the customer can read what was last loaded, clearly marked with its age, and can queue uploads and recordings. Starting, submitting, accepting, choosing, paying and cancelling need a connection, because only the server can decide them.

## 15. Logging, correlation and audit

- Every user action starts a correlation ID that travels in a request header and appears in the app log, the server log and the audit record, so one identifier follows an action from tap to database.
- App logs are structured, levelled and free of personal data, tokens and document content. They stay on the device. With the customer's agreement a diagnostic bundle can be sent to the portal for support. It is scrubbed on the device and again on the server, is subject to the portal's upload size limits and file scanning, and is stored and access-controlled like other support data.
- New server audit events are added for device registration and removal, token refresh, refresh-token reuse, attestation results, push registration and sending, app-version refusals and account deletion requests. They carry platform, app version and device ID, and flow to the audit log centre and the SIEM forwarder like every other event.
- Crash and performance data come first from the platforms' own reporting. Any additional crash service must be self-hostable or approved by the owner.

## 16. Analytics

- PostHog: the native SDKs, pointed at the host the administrator has configured for the portal.
- Microsoft Clarity: the native mobile SDKs, with the project ID delivered by the server so it is configurable without an app release. Microsoft documents native support for UIKit, SwiftUI and Jetpack Compose and the supported OS ranges ([Clarity for mobile apps](https://learn.microsoft.com/en-us/clarity/mobile-sdk/mobile-sdk-overview)).
- Both are off by default, switched on by the administrator, and start only after the customer consents in the app. Consent can be withdrawn in Settings.
- Sensitive screens are masked or excluded from session capture: sign-in, MFA, documents, policy text, messages, recordings and payment return.
- A server-side kill switch turns either one off for all devices at the next configuration fetch.
- Store privacy declarations are written from what is actually collected.

## 17. Accessibility

Target: WCAG 2.2 level AA applied to native applications.

- Screen readers: every control has a name, role, value and state; reading order matches visual order; status changes are announced.
- Text: follows the system text size up to the largest accessibility sizes without loss of content; no text in images.
- Colour: contrast meets AA in light and dark themes; status is never shown by colour alone.
- Touch: targets at least 44 by 44 points on iOS and 48 by 48 density-independent pixels on Android.
- Motion: respects the system setting to reduce motion.
- Input: full use with an external keyboard and switch access; no gesture without a button alternative.
- Media: recordings have visible state and time; errors are identified in text and tied to their field.
- Evidence: automated checks in UI tests, platform audit tools, and scripted manual passes with VoiceOver and TalkBack on real devices. Results are recorded per screen. No conformance claim is made without them.

## 18. Design system

- Brand: navy `#0D1B2A`, teal `#20A090`, action `#137568`, with the portal's logo and wording.
- Server-delivered branding (name, logo, accent) so the app follows the portal's presentation settings.
- Light and dark themes; system fonts so text scaling works fully.
- Components: buttons, fields, status badge, progress steps, cards, lists, banners, sheets, dialogs, empty and error states, upload row, recorder, document row.
- Layout: single column on phones; two-pane list and detail on tablets and unfolded foldables; safe areas and cut-outs respected; landscape supported.

## 19. Being found

The portal itself stays hidden from search engines by design. For the apps:

- Store listings written for search: name, subtitle, keywords, description, screenshots for each device class, localised where needed.
- App links so results and e-mails for the portal's addresses open the app.
- A banner on the portal and links on the marketing site at `www.readypackets.com` to the store pages.
- Structured data about the apps belongs on the marketing site, which is outside this repository.

## 20. Delivery and testing

### 20.1 Repositories

```text
readypackets-mobile/            new, private
  ios/                          Xcode project and Swift packages
  android/                      Gradle project and modules
  contracts/                    OpenAPI copy from a tagged portal release
  design/                       tokens and assets
  strings/                      shared text source
  test-vectors/
  docs/
    application-context/        context and status
    adr/                        decisions
    session-logs/               one file per working session
    verification/               evidence per phase
ReadyPacketsCustomerPortal/     existing; server work items land here as numbered increments
```

### 20.2 Pipeline

Every pull request: build both apps, unit tests, UI tests on simulators and emulators, lint and formatting, static analysis, dependency audit, secret scanning, software bill of materials, licence check, contract check against the OpenAPI copy. Release builds are produced and signed only by CI from a tagged commit.

### 20.3 Environments

| Environment | Server | Data | Distribution |
|---|---|---|---|
| Development | Developer's own portal instance | Synthetic | Local |
| Test | A dedicated test instance | Synthetic | TestFlight internal, Play internal testing |
| Production | The owner's portal | Real | App Store, Google Play, staged roll-out |

### 20.4 Tests

| Kind | What it proves |
|---|---|
| Unit | Use cases, view models, parsing, error mapping |
| Contract | Generated clients against recorded responses and the server's own test instance |
| Server | Mobile API parity with the web procedures; object-level authorisation; token rotation and reuse detection; rate limits |
| UI | Main journeys on each platform at the smallest and largest supported sizes |
| Accessibility | Automated checks plus manual screen-reader scripts |
| Security | MASVS table; tests for storage, transport and link handling; third-party test before public release |
| Device | A written matrix of real phones and tablets |
| Clicked acceptance | Every acceptance case run by hand on the final build, recorded with the build number. Results from an earlier build do not count |

### 20.5 Releases

Staged roll-out on both stores. The server's minimum-version gate retires unsafe versions. A store release cannot be withdrawn from devices, so the server keeps supporting the current and two previous versions and risky features ship behind server flags.

## 21. Server work items

| ID | Item | Size |
|---|---|---|
| MS-01 | Mobile API framework: adapters, OpenAPI generation, error body, idempotency, version gate, setting to enable | Large |
| MS-02 | Device registry; device-bound tokens with a proof on every token-issuing call; replay cache; rotation and reuse detection; policy for devices without hardware-backed keys; separate idle and absolute limits for device sessions; revocation triggers; step-up held on the device session; customer and administrator revocation | Large |
| MS-03 | Native sign-in, MFA, registration, verification and reset endpoints over the existing state machine; single-use hand-off code for external sign-in (OpenID Connect and SAML) | Medium |
| MS-04 | Passkey support for apps with an exact list of app origins, and the association files, both configurable by the administrator | Medium |
| MS-05 | Read endpoints: configuration, navigation, orders, workspace, policies, invoices, notifications | Medium |
| MS-06 | Action endpoints: start, submit, choose, cancel, accept, sign | Medium |
| MS-07 | Resumable uploads and recordings | Medium to large |
| MS-08 | Messages endpoints | Small |
| MS-09 | Payment start and status for hosted checkout with app-link return | Small |
| MS-10 | Push: device tokens, preferences, APNs and FCM senders, job classification, administrator settings | Large |
| MS-11 | Customer account deletion, built on the existing administrator trash and purge path | Medium |
| MS-12 | Audit events, SIEM field additions, administrator screens for devices and mobile settings | Medium |
| MS-13 | Optional attestation checks | Medium |
| MS-14 | Mobile analytics configuration and kill switch | Small |

Sizes are relative to each other, not durations.

## 22. Risks and open questions

| Risk or question | Why it matters | Handling |
|---|---|---|
| Two native codebases to maintain | Every feature is built and tested twice | Shared contract, tokens, strings and test vectors; parity gate per phase |
| A second door into the server | Rules could drift between web and mobile | Thin adapters over the same services; parity tests |
| Store payment rules | A wrong reading can cause rejection | Decide in Phase 0; fall back to paying on the web |
| Account deletion | Required for App Store submission; not built | MS-11 before any store submission |
| Developer accounts | Must belong to the legal entity; enrolment needs business verification | Owner starts enrolment in Phase 0 |
| Push depends on Apple and Google | Outside the self-hosted boundary | Content-free payloads; the app works without push |
| Portal not yet proven live | Mobile multiplies any server weakness | Start mobile build only after the portal's go-live checks pass |
| No real-device or screen-reader testing has happened on the web portal | The same gaps would carry over | Real-device and assistive-technology passes are gate conditions |
| Certificate pinning | Can lock customers out | Off by default; recorded decision if enabled |
| Staff use on phones | Not in the first release | The responsive web console remains; revisit after release |

## 23. References

- Scope decision for mobile: `docs/adr/0020-delivery-scope-mobile-and-integrations.md` in the portal repository.
- Portal context and status: `docs/application-context/`.
- Apple, account deletion: <https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion/>
- Apple, App Review Guidelines: <https://developer.apple.com/app-store/review/guidelines/>
- Microsoft Clarity for mobile apps: <https://learn.microsoft.com/en-us/clarity/mobile-sdk/mobile-sdk-overview>
- Named standards, without links: OWASP MASVS, OWASP API Security Top 10, WCAG 2.2, RFC 8252, RFC 9449, RFC 9457.

## Fact-check record

Checked against the code on `main` at `a18a052d` by reading the source (no tests run for this record); identity, orders and client items were also confirmed by the engineers who own them. "Confirmed" means the code says what the sentence says; "Corrected" means the sentence was changed to what the code does.

| Item | Result | File reference |
|---|---|---|
| F1 `/api/v1` | Read: customers, orders, order file metadata, invoices, tickets, published knowledge articles and webhook subscriptions (list and get). Write: create an order, move an order to another status, open a ticket. Service keys only (`Authorization: Bearer rpk_…`, scoped, off by default); the caller is always the key, never a signed-in customer. Confirmed (section 4) | `server/modules/publicApi/routes.ts`, `engine.ts`, `ports.ts`, `API.md` |
| F2 Session | Cookies `__Host-rp_session` (HttpOnly) and `__Host-rp_csrf` (readable by the page), both Secure, `Path=/`, SameSite=Strict, expiring at the absolute lifetime (plain-HTTP development uses `rp_session_dev` and `rp_csrf_dev`); the CSRF token is session-bound and sent back in the `x-rp-csrf` header. Idle timeout default 30 minutes (5–240), absolute lifetime default 12 hours (1–72), with optional per-role overrides in the session restrictions; a live session ends at the earliest of its stored expiry, last activity plus idle timeout and sign-in plus the current absolute limit, so a stricter policy shortens live sessions. Step-up window 10 minutes. A customer lists their own sessions and can end one or all others (`identity.sessions.list`, `revoke`, `revokeOthers`). Confirmed (section 4 row is accurate) | `server/config/env.ts`, `server/http/sessionTransport.ts`, `shared/sessionTransportHeaders.ts`, `server/modules/identity/settings.ts`, `server/modules/identity/sessionPolicy.ts`, `server/modules/identity/sessionCentre.ts`, `server/trpc/trpc.ts`, `server/modules/identity/router.ts` |
| F3 MFA | Per-account method `authenticator`, `email` or `both`; factors: authenticator app (TOTP), 6-digit e-mail code (10 minutes), passkey (WebAuthn) and recovery codes. Administrators and external accounts always use `authenticator`. A passkey is a second factor (challenge, step-up, recovery-code reissue), never a first factor; local sign-in takes e-mail and password, and Entra single sign-on is available when configured. WebAuthn RP ID is the host name of the portal's canonical origin. The server accepts one WebAuthn origin today, the canonical web origin (`server/modules/assurance/passkeys.ts`). Corrected section 9.6; section 4 row confirmed | `shared/mfaMethod.ts`, `server/modules/assurance/API.md`, `server/modules/assurance/passkeys.ts`, `server/modules/assurance/router.ts`, `server/modules/identity/router.ts`, `server/modules/identity/API.md` |
| F4 Files | Upload: multipart `POST /api/files/upload/:orderId`; defaults 25 MiB per file, 52 MiB per request, 8 files (hard limits 100 MiB, 256 MiB, 12); no chunked or resumable upload. Download tickets are single-use and live 60 seconds; audio playback uses a 1-minute ticket and a 10-minute grant cookie. Audio formats accepted: WAV, WebM, MP4, M4A, Ogg, MP3, AAC, CAF; the server converts to WebM/Opus with FFmpeg (on by default, 30 minutes, 128 kbps, original kept). Corrected section 10.1; section 4 row confirmed | `server/modules/files/settings.ts`, `http.ts`, `index.ts`, `classification.ts`, `audio.ts`, `API.md` |
| F5 Notifications | In-app notifications per user with kind, category, title, body, link and read time; categories security, order, message, ticket, file, invoice, compliance, system. Procedures list, unread count, mark read, mark all read. Preferences per category: in-app on by default (and always on for security); e-mail on by default for message and ticket, off for the other six. Confirmed | `server/modules/engagement/schema.ts`, `types.ts`, `router.ts`, `notificationsService.ts` |
| F6 Errors and correlation | No single catalogue file: domain codes are in `server/core/errors.ts`, reason codes (for example `REQUIREMENTS_UNMET`) are listed per module in its `API.md`. Every error body carries `requestId` (tRPC `data.safe`, HTTP problem body `request_id`); every response has an `X-Request-Id` header, HTTP errors also `X-Correlation-Id`. Inbound correlation today comes from a trusted proxy's `traceparent`; `/api/v1` also accepts `x-correlation-id`. Section 8.2 is a design rule and was left as written | `server/core/errors.ts`, `server/trpc/trpc.ts`, `server/http/errors.ts`, `server/http/app.ts`, `server/modules/publicApi/engine.ts` |
| F7 Order screen fields | `orders.stages.workspace`: `customerAcknowledgementsPending` (order), and per phase `waitingOn` (`payment`, `team`, `status_action`, null), `canSubmit`, `canNext`, `locked`; `orders.requirements.forOrder`: `readOnly`, `readOnlyReason` (`order_locked` or null); customer choices: `transitions` on `orders.get` (`to`, `label`, `actionLabel`, `kind`, `forward`, `requiresNote`, among others), limited to the transitions the customer may take. Section 4 row confirmed with the exact names | `server/modules/orders/stages.ts`, `requirements.ts`, `orderService.ts` |
| F8 Customer menu | Setting `platform.presentation.customer_nav_hidden`, default hides `messages`. Keys: `dashboard`, `orders`, `new_order`, `cart`, `messages`, `support`, `help`, `community`, `account_settings`, `billing`, `security`, `referrals`, `privacy`; `orders`, `account_settings` and `security` cannot be hidden. Confirmed | `shared/customerNav.ts`, `server/modules/platform/settings.ts` |
| F9 Sign-in limits | Per-address `user_login` budget 15 requests per 5 minutes by default (adjustable 6–30 requests, window up to 10 minutes), per-account key on the e-mail blind index, back-off doubling up to 15 minutes and reset after 30 minutes; high-risk flows (register, reset, verify) 30 per 5 minutes. No password lockout as such; TOTP and e-mail codes have their own doubling delays. Corrected "lockout" in sections 8.2 and 9.1 to rate limits and back-off | `server/security/rateLimiter.ts`, `server/modules/identity/auth.ts`, `docs/adr/0009-rate-limiting.md`, `server/modules/assurance/API.md` |
| F10 Registration and recovery | All by procedure: `register`, `signIn`, `verifyEmail`, `requestPasswordReset`, `resetPassword`, `activateAccount`. The single-use tokens arrive in e-mail links to the web paths `/verify-email`, `/reset-password` and `/activate` (lifetimes 24 hours, 30 minutes, 72 hours; an administrator's set-password link also uses `/reset-password`, 24 hours), so native screens need the app links of section 12 or a hand-off to the web. Confirmed; section 9.1 already says this | `server/modules/identity/router.ts`, `server/modules/identity/tokens.ts`, `server/modules/identity/settings.ts` |
| F11 Account deletion | No customer self-service deletion. The Trash centre (`trash.manage` to move and restore; `trash.purge` with step-up to purge) moves a customer account to trash only when it is suspended; restore leaves it suspended; once a purge has started nothing restores it. The purge tombstones the account (frees the e-mail address, replaces customer IDs with erasure tokens, erases names, password, tokens, sessions and SSO links), the assurance module erases MFA factors, community posts are kept under "Former member", and accepted policy copies lose their encrypted text while the acceptance evidence is kept. Section 4 row confirmed, with "suspended customer account" and the capability added | `server/modules/trash/router.ts`, `server/modules/identity/trash.ts`, `server/modules/compliance/trashParticipant.ts`, `server/modules/compliance/acceptedCopy.ts`, `server/modules/assurance/trash.ts` (erasure of MFA factors), `server/modules/community/index.ts` |

Security review. The proposal was read by the security reviewer on pull request 68 (source reading, no tests run). Its findings were design gaps, not errors of fact, and are written into sections 8.2, 9.2, 9.3, 9.5, 9.6, 9.7, 9.9, 11, 12, 13.1, 15 and 21, and into the master prompt's definition of done, stop conditions and Phases 1 and 3. Fact-check items F5, F8, F9 and F10 were confirmed by the engineer who wrote this record and were not re-checked by the reviewer.
