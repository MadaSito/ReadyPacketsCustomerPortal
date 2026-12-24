# Increment 10 — order status colours, and policy acknowledgement on phases

Owner request (2026-11-28, prompt 38; four screenshots of the owner's server):

1. **"add the ability to set, change or create new statuses with color coding for order workflows. This may
   already be in the code but double check and make sure that full functionality is still there"**
2. **"Add the ability to require an acknowledgement of a policy and to be able to pull the policy from the
   policy center and track the acceptance in addition to being able to manually put in a note of acceptance
   or add both"** (the screenshots show the phase editor section "Customer submission acknowledgement").

`BUILD_CONTRACT.md` and the contracts of increments 04–09 still govern everything (module shape, ownership
checks on every read and write, audit events, safe errors, step-up, idempotency, strict inputs, public ids only
across the wire, no secrets or personal data in logs, WCAG 2.2 AA in both themes, no horizontal overflow from
240 px to 1440 px). This file adds only what increment 10 needs.

## 0. Working rules

- Branch `feat/increment-10` is checked out in the shared tree. Nobody switches branches, pushes, builds,
  stashes or starts servers (only the lead).
- Commit only your own paths with `scripts/dev/commit.sh "<message>" <paths>` (it adds the trailer; never add
  a second one).
- Verify with the FULL type check (`scripts/dev/tc.sh`), `pnpm exec eslint <your paths> --max-warnings 0` and
  your tests one file at a time (`source scripts/dev/env.sh; NO_COLOR=1 pnpm exec vitest run <file>`), eslint
  and vitest under `flock /tmp/rp-light.lock`. Add or update tests for everything you change. 2 vCPUs: never
  run the full suite.
- Jobs maintainer assembles `migrations/0010_increment_10.sql` once. **Additive only**: new nullable columns
  or columns with defaults, new indexes, enum widening. Declare columns in your module's `schema.ts`, send the
  exact DDL to jobs maintainer, and report **"schema final"** to the lead early. No `drizzle-kit`. No backfill.
- New capabilities, module mounts, container ports and raw HTTP routes are added by the lead. Ask with exact
  names and signatures. None are expected in this increment.
- Synthetic examples only (`Zeus Greene`, `RPCUS-A1B2CJJG5`, project `Ice Queen`). No real names, addresses,
  keys or secrets anywhere.
- CodeQL blocks security severity ≥ 7 (also in tests: no first-match `.replace("x", …)` sanitisers).
- Existing data, published workflow versions, older export files and API v1 responses keep working. Every new
  field is optional and additive; absent means today's behaviour.
- Report to the lead in 150 words or fewer: commits, what was verified and how, what is not verified, risks.

## 1. Decisions (settled; do not reopen without the lead)

### D1 — Order statuses and colour coding

**What exists today (lead checked on the QA server, 2026-11-28):** `/admin/workflows/statuses` lists the shared
status catalogue with Add, Edit, Move up/down, Retire and Restore; each status has a staff label, a customer
label, a permanent key, a category, a default attention and one of five badge tones (grey, blue, green, amber,
red). The workflow designer adds, renames and removes statuses in a draft and sets their tone. Nothing was
found broken. The gaps are: only five colours; a colour set in the catalogue does not reach workflows of
format 1 and 2 (they keep their own snapshot, and the owner's `Standard` workflow is one of them); and the
status page is one small header link away from where the owner looks.

**D1.1 Colour palette.** `shared/orderStatusCatalog.ts` (recovery ops maintainer) adds:

```ts
export const ORDER_STATUS_COLORS = ["slate","blue","indigo","purple","pink","red","orange","amber","lime","green","teal","brown"] as const;
export type OrderStatusColor = (typeof ORDER_STATUS_COLORS)[number];
export const orderStatusColorSchema = z.enum(ORDER_STATUS_COLORS);
export const ORDER_STATUS_COLOR_LABELS: Record<OrderStatusColor, string>; // "Slate", "Blue", …
/** state colour (format 1/2 snapshot) → catalogue colour → null (= derive from tone). */
export function resolveStatusColor(stateColor: OrderStatusColor | null | undefined, catalogColor: OrderStatusColor | null | undefined): OrderStatusColor | null;
```

- A named palette only. No free hex input (arbitrary colours cannot be held to contrast rules, and a value
  that reaches a style attribute is an injection surface). `null` / absent = "Automatic (from the tone)".
- `tone` stays as it is and keeps its meaning (icon, semantics, fallbacks, e-mail, API v1 `tone`). Colour is
  presentation only and never drives logic, filters, attention or categories.
- Storage: `order_status_catalog.color varchar(16) NULL` (catalogue), and optional `color` on a workflow
  status in the definition (`server/modules/orders/workflowTypes.ts` state schema, orders maintainer).
  `StatusCatalogLookup`, `StatusCatalogItem` and `fallbackStatusCatalogLookup` gain `color: OrderStatusColor | null`.
- **Resolution, every workflow format:** the status's own `color` in the pinned version when set, else the
  catalogue colour for that key (live), else `null`. Labels and tone keep today's rules. So setting a colour on
  the status page shows at once on orders of every workflow that has not set its own colour for that status.
- Every DTO that carries a status `tone` also carries `color` (customer and console order lists and details,
  status history, pipeline widget, workflow list chips, designer, version pages, status selects, reports that
  show a badge, phase "set status" pickers). Orders maintainer owns the server DTOs; files maintainer sweeps the
  client consumers. API v1 adds `color` beside `tone` where `tone` is returned (integrations maintainer; additive).
- Audit: `order.status_catalog.created` / `.updated` attributes gain `color` (`none` when null).

**D1.2 Rendering (UI foundation maintainer).** Tokens `--status-<color>-bg`, `-fg`, `-border` for light and dark
themes; text on background ≥ 4.5:1, border against the page surface ≥ 3:1, checked by a unit test that reads
the token values. `OrderStatusBadge` gains `color?: string | null`; an unknown value falls back to the tone.
The tone icon and the text label always stay (colour is never the only cue). Forced-colours mode: system
colours, visible border. A shared `StatusColorPicker` (radio group, 13 options including "Automatic", each
with a visible name, roving focus, 44 px targets on touch, wraps at 240 px) with the live badge preview.

**D1.3 Where it is set.** Status page Add and Edit dialogs: "Badge colour" under "Badge tone"
(recovery ops maintainer). Designer status form: the same picker with the hint "Leave on Automatic to follow
the colour set on the Order statuses page", plus a "Manage shared statuses" link (orders maintainer).
`/admin/workflows`: the header action becomes "Statuses and colours" and the page intro names it
(orders maintainer). Status page intro is rewritten in plain words (no "format-3"): what changes at once
(colour everywhere; labels on workflows with phases) and what needs a new workflow version (labels of older
workflows).

**D1.4 Transfer.** Workflow export/import and portable transfer carry `color` (portable contract maintainer,
portable ops maintainer). Files without it import as before; an unknown colour value in a file is refused with a
field-level message, never stored.

**D1.5 Regression proof (assurance maintainer, and the lead live).** One integration test and one live pass:
create a status with a colour; rename it; recolour it; reorder; add it to a draft with transitions; publish;
move an order into it from the console; the customer and the console both show label and colour; filter the
console list by it; retire it (refused while a draft uses it, allowed after) and restore it; export and
re-import the workflow with the colour intact; an order on a format-1 workflow picks up the catalogue colour.

### D2 — Policy acknowledgement on a phase

**Reading of the request.** In the phase editor the acknowledgement can be: a note the administrator writes
(today's "Acknowledgement message"), a policy pulled from the policy centre, or both. Acceptance of the policy
is recorded as policy acceptance evidence and shows in the policy acceptance log.

**D2.1 Definition (`shared/workflowStages.ts`, orders maintainer).** `stageAcknowledgementSchema` gains optional
fields; absent = today's behaviour:

```ts
export const STAGE_ACK_SOURCES = ["message", "policy", "both"] as const;   // absent = "message"
export const STAGE_ACK_SIGNATURES = ["checkbox", "typed_name"] as const;   // absent = "checkbox"
{ policy, message?, source?, policyPublicId?: ULID, signatureMode? }
```

Rules (schema refine + designer issues): `source` other than `message` needs `policy` ≠ `none` and a
`policyPublicId`; `policyPublicId` / `signatureMode` are refused when `source` is `message` or absent; with
`both` the note is the `message` (blank = the standard lock warning, as today). Draft validation
(`workflowDesign.ts`) adds blocking issues `STAGE_ACK_POLICY_REQUIRED` (none chosen) and
`STAGE_ACK_POLICY_UNAVAILABLE` (not an active document for customers or everyone with a published portal
version). As today, the acknowledgement is asked on "Submit and lock" phases; the editor says so when the
phase uses "Next".

**D2.2 Evidence (identity maintainer, `server/modules/compliance/acceptance*`).** Reuse
`order_policy_acceptances` (append-only). A phase acceptance is a row whose `gate_key` is `phase:<stageKey>`
(workflow gate keys cannot contain `:`, so no collision), plus a new nullable column `stage_key varchar(48)`.
Same content as every acceptance row: policy document and version, SHA-256 of the exact text shown, signature
mode, typed name (encrypted), time from `deps.clock`, source address (encrypted), user agent, request id.
The policy version is always the published portal version in effect at the moment of acceptance.

Port (orders never imports compliance; extend `OrderGateProvider` in `server/modules/orders/gates.ts`, both
optional so older fakes compile):

```ts
phasePolicy?(input: { tx: DbOrTx; policyPublicId: string }): Promise<
  | { available: true; title: string; versionId: string; versionNumber: number; effectiveAt: string; textSha256: string }
  | { available: false }>;
acceptPhaseInTx?(input: {
  tx: Tx; orderId: number; orderPublicId: string; workflowVersionId: number; stageKey: string;
  policyPublicId: string; signatureMode: "checkbox" | "typed_name";
  actor: SessionPrincipal; policyVersionId: string; textSha256: string; typedName?: string;
}): Promise<{ acceptancePublicId: string; versionNumber: number; duplicate: boolean }>;
```

`acceptPhaseInTx` re-reads the current version under `FOR SHARE`; stale id or hash → `CONFLICT
POLICY_TEXT_CHANGED`; unavailable → `CONFLICT POLICY_UNAVAILABLE`; typed-name mode without a valid name →
`VALIDATION TYPED_NAME_REQUIRED`; staff → `FORBIDDEN STAFF_NOT_GATED`. It writes the row and the
`order.acceptance.recorded` audit event (attributes gain `stage_key`) in the caller's transaction, with the
request metadata the existing `accept` uses. Same order, user, policy version and stage → `duplicate: true`,
no second row. The policy text for display comes from a new scoped query `compliance.acceptance.forPhase
{ orderId, stageKey }` (owner, grantee or staff with order access; `NOT_FOUND` otherwise) returning title,
version number, effective date, version id, text hash, safe-rendered text, signature mode and whether it is
available. Phase policies never appear in the order-wide blocking banner and never block uploads or answers.

**D2.3 Submit (orders maintainer, `stages.ts`).** `orders.stages.submit` input gains
`policyAck?: { policyVersionId: string; textSha256: string; typedName?: string }` (strict). In the submit
transaction, after the existing checks:

| `policy` | `source` | Needed to submit | Recorded |
|---|---|---|---|
| required | message | `ack` (as today) | note hash |
| required | policy | `policyAck` | acceptance row |
| required | both | `ack` and `policyAck` | both |
| optional | any | nothing; whatever is sent is recorded | what was sent |
| none | – | nothing; `ack` / `policyAck` ignored | nothing |

Missing → `VALIDATION ACK_REQUIRED` / `VALIDATION ACK_POLICY_REQUIRED`. Required and the policy is unavailable
or the provider lacks the port → fail closed: `CONFLICT POLICY_UNAVAILABLE` with the customer message "This
phase cannot be submitted right now. Our team has been told." and a deduplicated operational alert (warning)
"Policy for phase <phase> of workflow <name> is not available"; nothing is submitted. Optional and
unavailable → the policy part is left out and the phase submits. `order_stage_progress` gains nullable
`ack_source varchar(16)`, `ack_policy_acceptance_public_id char(26)`, `ack_policy_version int`.
`order.stage.submitted` attributes gain `ack_source`, `policy_public_id`, `policy_version`,
`acceptance_public_id` (or `none`). The workspace DTO's `acknowledgement` gains `source` and
`policy: { policyPublicId, signatureMode } | null`, and for staff and the owner the recorded evidence
`{ acceptancePublicId, policyTitle, versionNumber, acceptedAt }` once submitted. A reopened phase asks again on
the next submit; an unchanged policy version reuses the existing row.

**D2.4 Phase editor (UI foundation maintainer, `client/src/ui/phases/**`; slot data from orders maintainer).**
Under "Acknowledgement policy" (None / Optional / Required), when not None:
"What the customer acknowledges" — "A note you write" / "A policy from the policy centre" / "Both, the policy
and a note". Policy: a select of published customer-facing policies (title and current version), a link
"Open the policy centre", "How the customer signs" (Tick a box / Type their full name), and the line "The
customer always accepts the version that is published when they submit. Each acceptance is recorded in the
policy acceptance log." A chosen policy that is no longer available shows as "(not available)" with the
error at the field. The note field keeps its 2,000-character limit and counter.

**D2.5 Customer (engagement maintainer, `client/src/features/orders/stages/**`).** In "Review and accept" and
the submit dialog: the policy title, version and effective date; the full text in a keyboard-scrollable,
labelled region; a link to open it in a new tab; then the note when the source is `both`; one checkbox per
item ("I have read and accept <title>, version N" and the note's checkbox); the typed-name field when asked.
Required items block Submit with a field message, never a disabled button without a reason. A changed text
(`POLICY_TEXT_CHANGED` / `ACK_TEXT_CHANGED`) reloads the text, clears the tick, moves focus to the message.
After submitting, the locked phase shows "You accepted <title>, version N on <date>" with the receipt link.
No browser storage.

**D2.6 Console and log (audit maintainer for the order page; compliance maintainer for the policy centre).**
Console phase panel: "Acknowledgement" block with what was asked, what was accepted, by whom, when, policy
version and receipt link. Order "Acceptances" tab shows phase rows with the phase name. Policy acceptance log:
source "Order phase" in the list, detail, filter and CSV export, with order reference and phase name. Policy
page: "Used by workflow phases" (workflow name, phase, published version or draft) and a warning in the
archive / unpublish / move-to-trash confirmation when a published workflow needs the policy.
SIEM maintainer: catalogue entries for the new attributes.

**D2.7 Transfer.** Workflow export/import and portable transfer map a phase's policy the way
`acceptanceGates` are mapped today (policy reference table; unresolved → placeholder and the blocking draft
issue), portable contract maintainer and portable ops maintainer.

**D2.8 Security review (HTTP security maintainer).** Authorisation and no-oracle behaviour of `forPhase`;
evidence cannot be replayed onto another order, phase or user; acceptance cannot be recorded without the
submit succeeding or by staff; text shown = text hashed; no policy text, names or addresses in logs or audit
attributes; colour values never reach a style attribute or class name unvalidated; import paths.

### D3 — Documents (platform maintainer)

`CHANGELOG.md`, `STATUS.md`, `APPLICATION_CONTEXT.md`, `docs/guides/ADMIN_GUIDE.md` (status colours; policy
acknowledgement on a phase, with a worked example), customer guide note, `docs/operations/UPGRADE.md`
(migration 0010), `GO_LIVE_CHECKLIST.md` rows (prefix `STC` for status colours, `PAK` for policy
acknowledgement), module `API.md` / `VERIFICATION.md` files by their owners. Session log by the lead.

## 2. Owners

| Peer | Scope |
|---|---|
| recovery ops maintainer | D1.1 shared palette, catalogue server and router, status page dialogs and intro |
| orders maintainer | D1 state `color`, resolution and server DTOs, designer and workflows page; D2.1, D2.3, slot data |
| UI foundation maintainer | D1.2 tokens, badge, picker, contrast test; D2.4 phase editor |
| files maintainer | D1 client sweep: every place a status badge renders passes `color` |
| identity maintainer | D2.2 evidence, port, `forPhase`, receipts |
| engagement maintainer | D2.5 customer wizard and dialog |
| audit maintainer | D2.6 console phase panel, Acceptances tab, audit catalogue |
| compliance maintainer | D2.6 acceptance log, policy usage and warnings |
| SIEM maintainer | SIEM catalogue additions |
| portable contract maintainer, portable ops maintainer | D1.4, D2.7 |
| integrations maintainer | API v1 `color`; check webhooks and automations that name statuses still work |
| jobs maintainer | `migrations/0010_increment_10.sql`, migration test, upgrade from 0009 data |
| assurance maintainer | D1.5 and D2 integration tests (assembled path), accessibility tests |
| HTTP security maintainer | D2.8 review; findings to owners and the lead |
| platform maintainer | D3 |

## 3. Definition of done

Full type check clean, eslint zero warnings, every touched test file green, migration applies on a copy of
increment-09 data and on an empty database, security review CLEAR, the lead live pass on the QA server
(D1.5 list; D2 with note, policy, both; optional and required; typed name; changed policy text; unavailable
policy; reopen and resubmit; log and export; axe in light and dark; 240–1440 px), documents updated.

## 4. Amendments during the build

Rulings by the lead after the contract was written. Where they differ from the text above, these apply.

- **Business archives (D1.4, D2.7).** A portable business archive carries no shared status colour and never changes the receiving installation's status catalogue. A phase acknowledgement travels as sealed history: it is not displayed and not mapped to a local policy, and no phase progress is created from it. Workflow export and import do carry the colour and the phase's policy.
- **Workflow transfer format.** Format 4 is written only when a colour or a phase policy is used. Installations older than increment 10 refuse format 4 files.
- **Field and code names.** The phase DTO field is `policyDocument`. The unavailable-policy alert reuses the source `stage_bundle` with the code `PHASE_POLICY_UNAVAILABLE`. API v1 adds `status.tone` and `status.color`.
- **Who may accept.** Only the order owner can submit a phase and accept its policy. A person an order is shared with sees the policy title, the version number and the time, and no receipt.
- **Evidence time.** `acceptedAt` is the immutable receipt time for every source.
- **Mid-submit changes.** A policy that becomes unavailable during a submit takes the unavailable path. The public accept call refuses `phase:` keys.
- **SIEM.** `policy_public_id` and `acceptance_public_id` stay withheld.
- **Automations.** Phase automation slots and reports are unchanged; they show no status badge.
- **Customer wizard (review finding).** Consent given in the wizard is deleted, not hidden, whenever the presented note or policy changes, becomes unavailable or cannot be read (`76a447f`).
