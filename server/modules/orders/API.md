# Orders, catalog, workflow, locks, sharing — API

Owner: orders maintainer. Status: v2. Server implementation committed; see VERIFICATION.md for what is tested.

Import types from `server/modules/orders/index.ts`; reach the instance as `deps.services.orders` **at call time**.

## 1. Access policy (the resource-authorization authority)

```ts
type OrderAccessRole = "owner" | "contributor" | "viewer" | "staff" | "admin";
type OrderWriteKind =
  | "order"      // edit order fields / notes
  | "sharing"    // manage grants (owner, or staff with orders.manage)
  | "file"       // upload / replace / delete / visibility
  | "message"    // post a message on the order thread
  | "intake"     // submit / edit intake forms
  | "invoice"    // staff-only invoice writes
  | "status";    // workflow transition
type OrderLockState = "none" | "review" | "finalized" | "legal_hold" | "imported_read_only";

interface OrderAccessView {
  id: number;                 // internal numeric id — server-side only, never send to clients
  publicId: string;           // ULID
  reference: string;          // current human-facing order reference (e.g. RP-JJG5-ZEUGRE-ICEQUE-001; older orders keep RP-2026-000123)
  ownerUserId: number;
  ownerPublicId: string;
  statusKey: string;
  lockState: OrderLockState;
  locked: boolean;            // lockState !== "none"
  readOnlyImported: boolean;  // lockState === "imported_read_only"
  accessRole: OrderAccessRole;
  /** Whether *this principal* may write kind=order right now (cosmetic hint for UIs). */
  canWrite: boolean;
  origin: "portal" | "import";
}

interface AccessOptions { tx?: Tx; forUpdate?: boolean }
// forUpdate (inside tx) => the order row is SELECT … FOR UPDATE and the grant re-check is a locking read
// (FOR SHARE), so a grant revoked after the caller's REPEATABLE READ snapshot is still seen. Lock order is
// always order row first, then grant rows; revocation (sharing.revoke, reassign) follows the same order.

assertCanReadOrder(principal: SessionPrincipal, orderPublicId: string, options?: AccessOptions): Promise<OrderAccessView>
assertCanWriteOrder(principal: SessionPrincipal, orderPublicId: string, options: AccessOptions & { kind: OrderWriteKind }): Promise<OrderAccessView>
/** Same checks by internal id (for modules that stored orderId). */
assertCanReadOrderById(principal, orderId: number, options?): Promise<OrderAccessView>
assertCanWriteOrderById(principal, orderId: number, options: AccessOptions & { kind }): Promise<OrderAccessView>
/** Bounded (max 500). Customers: owned + currently accepted, unrevoked grants. Staff/admin with orders.read_all: `{ all: true }`. */
listAccessibleOrderIds(principal, options?: { limit?: number; tx?: Tx }): Promise<{ all: true } | { all: false; orderIds: number[]; truncated: boolean }>
/** Read-checked summary for cards, notifications, invoices, search hits. */
getOrderSummary(principal, orderPublicId): Promise<OrderSummary>
/** Trusted server-side lookup (no principal) — ONLY for jobs/collectors that already authorised. */
getOrderRefById(orderId: number, tx?: Tx, options?: { forUpdate?: boolean /* requires tx, else VALIDATION TX_REQUIRED */ }):
  Promise<{ id; publicId; reference; ownerUserId; lockState; statusKey } | null>
```

Rules (all re-evaluated on every call, no caching):

- Principal must be a **full** session (`state === "full"`, no pending steps), else `NOT_FOUND` (defence in depth; guards already refuse).
- Unknown id, malformed id, other customer's order, revoked/declined/pending grant ⇒ `NOT_FOUND` (`ORDER_NOT_FOUND`) — no existence oracle. Cross-tenant denials are audited `authz.order.denied` (security, denied).
- Customer read: owner, or holder of an **accepted, unrevoked** grant (viewer or contributor).
- Customer write: owner, or contributor grant, for kinds `order*`, `file`, `message`, `intake`. Viewers ⇒ `FORBIDDEN` (`GRANT_READ_ONLY`) — they can already see the order, so FORBIDDEN leaks nothing. `invoice` is never a customer write. Sharing management (kind `sharing`) and customer transitions (kind `status`) are owner-only (`FORBIDDEN OWNER_ONLY`).
- Staff: read needs `orders.read_all`. Writes need a capability per kind: order/sharing/message/intake → `orders.manage`, file → `files.manage`, invoice → `invoices.manage`, status → `orders.transition`. No read capability ⇒ `NOT_FOUND`; read but no write capability ⇒ `FORBIDDEN`.
- `ownerPublicId` comes from a join on the team-contract `users.publicId` column (read-only, no identity internals).
- Denials raised while the caller holds a transaction are queued as durable audit writes, not awaited (no second-connection wait inside a caller transaction).
- **Locks** (writes only; reads/downloads are never blocked by a lock):

  | lockState | customer writes | staff/admin writes |
  | --- | --- | --- |
  | `none` | allowed | allowed |
  | `review` | `LOCKED` (`ORDER_LOCKED`) | allowed |
  | `finalized` | `LOCKED` | allowed only for kind `status` and `invoice` |
  | `legal_hold` | `LOCKED` | `LOCKED` (all kinds; only an admin unlock changes it) |
  | `imported_read_only` | `LOCKED` | `LOCKED` (admin must explicitly convert to editable) |

  `LOCKED` errors carry `details.lockState`.

## 2. Hooks other modules call

```ts
// Portable (portable ops maintainer)
portableOrders(tx: DbOrTx, sel: { after?: number; limit: number /* ≤ 200 */; customerIds?: number[]; orderIds?: number[] }):
  Promise<{ items: PortableOrder[]; nextAfter: number | null }>
// PortableOrder = { id, publicId, reference, retiredReferences: string[], ownerUserId, projectName, statusKey,
//   workflowKey, lockState, totalMinor, currency, createdAt, updatedAt, submittedAt,
//   lineItems: { publicId, productPublicId, productVersion, name, description, features: string[], unitPriceMinor, currency, quantity, lineTotalMinor }[],
//   statusHistory: { publicId, fromStatus, toStatus, actorRole, reasonCode, customerVisibleNote: boolean, occurredAt }[],
//   customerNotes: { publicId, body, createdAt }[] }      // internal notes and grants are NOT portable (grants are authority)
importOrder(input: ImportOrderInput, tx: Tx): Promise<{ id; publicId; reference; created: boolean;
  receipts: { lineItems: {sourcePublicId|null, publicId}[]; statusHistory: …; customerNotes: … } }>   // fresh target ids; receipts map optional child sourcePublicId
// ImportOrderInput = { importId: string; sourceInstallationId: string; sourceOrderPublicId: string; sourceReference?: string;
//   targetOwnerUserId: number /* resolved by portable mapping, re-validated here: must be an existing customer */;
//   projectName (1..160); statusKey /* must exist in the target default workflow, else VALIDATION IMPORT_STATUS_UNSUPPORTED (never guessed) */;
//   totalMinor; currency; createdAt; submittedAt?; lineItems: ImportLineItem[]; statusHistory?: …; customerNotes?: …;
//   editable?: false /* default; true only with explicit approved operation, still audited */ }
// Limits: name ≤160, description ≤2000, features ≤50×≤200, quantity 1..10000, safe-int money, ISO currency (single currency),
//   ≤200 line items, ≤500 history entries, ≤200 notes, note ≤5000. Existing link + same owner ⇒ created:false; different owner ⇒ CONFLICT IMPORT_LINK_CONFLICT.
// Behaviour: idempotent on (sourceInstallationId, sourceOrderPublicId) via order_import_provenance; dates + money preserved;
// NO workflow replay, NO notifications, NO mail; lockState = imported_read_only unless editable; reference collision ⇒
// a fresh target reference is generated and the source reference stored as provenance only; audit `order.imported` in tx.
findImportedOrder(sourceInstallationId, sourceOrderPublicId, tx?): Promise<{ id; publicId; reference; ownerUserId; lockState; createdAt; submittedAt; totalMinor; currency; importId } | null>
isPortableStatusSupported(statusKey: string, tx?): Promise<boolean>   // write-free; current default workflow or built-in default
preflightImportOrder(raw: unknown): { ok: true; input } | { ok: false; reasonCode: "IMPORT_ORDER_INVALID" | "IMPORT_CURRENCY_UNSUPPORTED" |
  "IMPORT_MIXED_CURRENCY" | "IMPORT_LINE_TOTAL_MISMATCH" | "IMPORT_TOTAL_MISMATCH"; paths: string[] }   // pure; importOrder re-runs it
checkCatalogViability(items: { productPublicId?: string; name: string; currency: string }[]): Promise<{ matched: number; unmatched: number }>
// Imported line items are snapshots — they never need a live catalog product; this is informational for dry-run plans.

// Increment 02 (packets). PortableOrder also carries subtotalMinor, discountMinor, discountLabel (string|null);
//   line items carry packetNumber (number|null), tier ("Basic"|"Standard"|"Premium"|null), outcome, timeline, deliverables {title, detail}[].
//   ImportOrderInput accepts the same fields as OPTIONAL (absent ⇒ subtotal = total + discount, discount 0, label null, no packet).
//   Preflight: subtotal − discount = total, 0 ≤ discount ≤ subtotal, Σ lines = subtotal, packetNumber/tier both set or both null.

// Production webhooks (integrations maintainer): trusted — the caller authorises first. Runs in the caller's tx, no locks.
getProductionScope(orderId: number, opts?: { tx?: DbOrTx }): Promise<{ orderId; orderPublicId; reference; createdAt: Date; projectName: string; ownerUserId; statusKey; statusCanceled: boolean;
  lockState; origin; packets: { packetNumber: number; tier: "Basic" | "Standard" | "Premium" }[] /* ascending */; otherItemCount: number } | null>

// Offerings import (scripts/ops/catalog-import.ts, portable contract maintainer)
catalog.upsertFromOfferings(actor: SessionPrincipal | { system: "ops.catalog_import" }, doc: OfferingsImportInput, opts?: { dryRun?: boolean }):
  Promise<{ dryRun; groups: { created; updated; unchanged }; products: { created; versioned; unchanged }; bundleRule: "created" | "updated" | "unchanged" | "skipped" }>
// One transaction. A session actor is re-validated in-tx (catalog.manage); the system actor is in-process only (never routed) and is
// audited as role "system". Matches groupKey/productKey; new version only when terms differ; never deletes; never changes `active`;
// writes orders.bundle_rule (enabled) when the doc has a bundle. dryRun runs every check, skips the bundle write, and rolls back.
// Errors: OFFERINGS_INVALID, OFFERINGS_DUPLICATE_KEY, GROUP_KEY_TAKEN, PACKET_NUMBER_TAKEN, PACKET_TIER_TAKEN, PRODUCT_KEY_TAKEN.

// Engagement search provider (bounded)
searchOrders(principal, query: string /* 2..64 chars */, limit ≤ 20): Promise<{ publicId; reference; projectName; statusLabel; updatedAt }[]>
```

On reassignment orders calls (inside its transaction): `services.files.reassignOrderFiles(orderId, newOwnerUserId, tx)` (which also revokes outstanding download tickets). If files is missing the method the reassignment is refused (fail closed).

Orders consumes: `services.identity.getUser(userId, { tx?, forUpdate? })` and `getUserByPublicId(publicId, { tx?, forUpdate? })`; `services.engagement.notify({ userId, kind, title, body, link, idempotencyKey, skipEmail: true })` after commit; optionally `services.compliance.assertRequiredPoliciesAccepted(userId, { audience: "customer" })` before a customer creates an order (skipped if compliance is absent). All missing required hooks fail closed (`UNAVAILABLE`).

Every mutation (create, update, addNote, transition, setLock, changeReference, reassign, sharing invite/revoke/respond, catalog and workflow writes) re-validates the ACTOR inside its transaction through `identity.sessions.assertCurrent(principal, tx)` (`actor.ts`). Revoked, expired or rotated sessions, inactive users and role changes are refused with `UNAUTHENTICATED SESSION_NOT_CURRENT`. Authority comes from the PERSISTED result: pending steps give `REMEDIATION_REQUIRED ACCOUNT_STEP_PENDING`, a persisted role lacking the capability gives `FORBIDDEN ACTOR_NOT_AUTHORIZED`, and a stale persisted step-up for step-up capabilities gives `STEP_UP_REQUIRED`. A missing identity session API fails closed with `FORBIDDEN ACTOR_UNVERIFIABLE`.
Canonical lock order (shared with files): order row only (the owner users row is NOT locked with it) → policy grant re-check FOR SHARE → users rows (ascending id; reassign locks actor and target together) → actor session → grant rows FOR UPDATE → files. The order row serializes all writers of one order. Mutations on an existing order lock the order row first. Create, catalog and workflow writes lock no order row and run the actor check as their first statement. `sharing.respond` locks order → actor (users, session) → grant, and re-reads the verified e-mail with a locking read.
Reads (O-02): `orders.get`, `getOrderSummary` and `sharing.list` authorize and project inside one `REPEATABLE READ WITH CONSISTENT SNAPSHOT` transaction (no locks; not `READ ONLY`, because Drizzle renders that combination as invalid MySQL). `searchOrders` applies the access predicate in the same statement as the match.

## 3. tRPC (`trpc.orders.*`)

| Procedure | Guard | Notes |
| --- | --- | --- |
| `catalog.list` | protected | active products of active groups, current version; groups carry `groupKey`, `packetNumber`; products carry `packetNumber`, `tier`, `outcome`, `timeline`, `deliverables` |
| `quote` | protected | `{ items }` (same shape as create) ⇒ `OrderQuote { currency, subtotalMinor, discountMinor, discountLabel, totalMinor, bundle \| null }`; same validation and pricing as create; writes nothing |
| `list` | protected | accessible orders, cursor pagination, `status?` filter |
| `get` | protected | read-checked detail: items, customer-visible history + notes, my accessRole, lock, allowed transitions for me |
| `summary` | protected | read-checked `OrderSummary` |
| `create` | protected + `orders.create` | `{ projectName, items: [{ productPublicId, quantity }], note? , idempotencyKey }`. Packet items: quantity exactly 1 (`PACKET_QUANTITY_ONE`), one tier per packet (`PACKET_TIER_CONFLICT`). Subtotal, discount and total are computed on the server and stored on the order; the client never sends amounts |
| `update` | protected | `{ orderId, expectedVersion, projectName }` write kind=order |
| `addNote` | protected | customer-visible note (staff may pass `visibility: "internal"`) |
| `transition` | protected | `{ orderId, expectedVersion, toStatus, note? }` — workflow decides who may trigger |
| `sharing.list/invite/revoke` | protected | owner (or staff with orders.manage) |
| `sharing.myInvitations`, `sharing.respond({ grantId, accept })` | protected | grantee side; verified matching e-mail required |
| `admin.list` | staff + `orders.read_all` | filters: status, customerPublicId, from/to, referencePrefix; cursor |
| `admin.get` | staff + `orders.read_all` | includes internal notes, full history, grants |
| `admin.referenceHistory` | staff + `orders.read_all` | active + retired references |
| `admin.createForCustomer` | staff + `orders.manage` | create on behalf of an active customer |
| `admin.setLock` | staff + `orders.manage` (legal_hold / unlock imported: admin) | |
| `admin.changeReference` | admin + `orders.identifiers.change` (step-up) | retired reference reserved forever |
| `admin.reassign` | admin + `orders.reassign` (step-up) | `{ orderId, targetCustomerPublicId, expectedVersion, operationId, reasonCode }` |
| `admin.catalog.*` | admin + `catalog.manage` | groups/products CRUD; price/name/description/features/outcome/timeline/deliverables change ⇒ new immutable product version. Packet placement: `packetNumber` + `tier` both set or both null and equal to the group's packet number (`PACKET_PLACEMENT_INCOMPLETE`, `PACKET_GROUP_MISMATCH`, `PACKET_TIER_TAKEN`). `bundleRule` (query) / `updateBundleRule({ rule })` (`BUNDLE_RULE_INVALID`) |
| `admin.workflows.*` | admin + `workflows.manage` | versioned definitions; orders keep their bound version |

## 4. Audit events (fixed names)

`order.created`, `order.updated`, `order.note.added`, `order.status.changed`, `order.transition.denied`, `order.lock.changed`,
`order.reference.changed`, `order.reassigned`, `order.reassign.refused`, `order.share.invited`, `order.share.accepted`,
`order.share.declined`, `order.share.revoked`, `order.imported`, `authz.order.denied`, `catalog.group.changed`,
`catalog.product.changed`, `catalog.bundle_rule.changed`, `workflow.changed`. Catalog events carry `packet_number`, `tier` and, for the import, `source: "offerings_import"`; `order.created` carries `discount_minor`.

## 5. Mail templates, settings, health

- Mail: `orders.status_changed` (vars: `reference`, `statusLabel`, `link`), `orders.share_invited` (vars: `reference`, `link`).
- Settings: `orders.reference.prefix` (default `RP`), `orders.notify.mail` (default false — in-app notifications always), `orders.sharing.invite_ttl_days` (default 14), `orders.bundle_rule` `{ enabled, requiredPacketNumbers, discountPercent, label }` (default disabled). Discount = round-half-up(subtotal × percent / 100) in minor units on the whole order subtotal, applied only when every required packet is present; capped at the subtotal.
- Health: `orders.catalog` (`not_configured` while the catalog is empty), `orders.workflow` (`failing` if no default workflow).
- Demo seed: `seedOrdersDemo(ordersModule, adminPrincipal, { currency? })` exported from `server/modules/orders/demoSeed.ts` — clearly synthetic, never run automatically, and only when the catalog is empty. For a packet demo, import the offerings file through `catalog.upsertFromOfferings` and create orders with `orders.create` using `{ productPublicId, quantity: 1 }` per packet.

## Increment 03 — workflow designer

All procedures are under `orders.admin.workflows.*`, need an admin session with the `workflows.manage` capability (re-validated in-transaction by `assertDesigner`), and are audited inside the transaction. Ids are ULID `publicId`s. Every write takes `expectedVersion` (optimistic concurrency).

| Procedure | Kind | Input | Output | Step-up |
| --- | --- | --- | --- | --- |
| `list` | query | — | `{ publicId, workflowKey, name, isDefault, rowVersion, versionNumber, currentVersionPublicId, draftPublicId, definition }[]` | no |
| `installStandard` | mutation | — | `{ installed, workflowPublicId, versionNumber }` (idempotent; audit reason `STANDARD_INSTALLED`) | yes |
| `versions` | query | `{ workflowId }` | `{ workflow, versions: { publicId, versionNumber, isCurrent, createdAt, changeNote, stateCount, transitionCount, orderCount }[] }` | no |
| `version` | query | `{ versionId }` | `{ publicId, workflowPublicId, workflowName, versionNumber, isCurrent, createdAt, definition, layout, changeNote }` (read-only) | no |
| `drafts.list` | query | — | `{ publicId, workflowPublicId, workflowKey, name, source, rowVersion, updatedAt, errorCount, warningCount }[]` | no |
| `drafts.get` | query | `{ draftId }` | `{ …draft, definition, layout, rowVersion, issues, publishable, baseVersionNumber, updatedByDisplayName }` | no |
| `drafts.create` | mutation | `{ from: "standard" \| "blank" \| "copy", copyVersionId?, workflowId?, workflowKey?, name? }` | `{ publicId, rowVersion }` | no |
| `drafts.save` | mutation | `{ draftId, expectedVersion, name, definition, layout? }` | `{ rowVersion, issues, publishable, updatedByDisplayName }` | no |
| `drafts.validate` | mutation (POST, no write, no audit) | `{ definition }` | `{ issues, publishable }` | no |
| `drafts.discard` | mutation | `{ draftId, expectedVersion }` | `{ discarded: true }` | no |
| `drafts.publish` | mutation | `{ draftId, expectedVersion, makeDefault, changeNote? (≤500) }` | `{ workflowPublicId, versionNumber, isDefault }` | yes (fresh, persisted) |
| `compareVersions` (27) | query (read-only, rate limit `expensive`) | `{ workflowId, fromVersionId, toVersionId? \| toDraftId? }` (exactly one target) | `{ workflowId, fromVersionId, fromVersionNumber, toVersionId, toVersionNumber, toDraftId, omittedDraftStages, …diff }` | no |
| `setDefault` (07.2) | mutation | `{ workflowId }` | `{ workflowPublicId, name, versionNumber, changed, previousWorkflowPublicId }` | yes (fresh, persisted) |

- Draft `definition`: `{ states: { key, label, customerLabel, kind: initial|active|terminal, tone }[] (≤30), transitions: { from, to, allowedBy: (customer|staff|admin)[], notifyCustomer, requiresNote, actionLabel? }[] (≤200) }`. Drafts may be incomplete; `issues` are `{ severity: "error"|"warning", code, path (e.g. "states.2.key"), message }`.
- `layout` (canvas positions): `{ nodes: { key, x, y }[] }`, integer coordinates within ±10000, pruned to existing state keys; stored per draft and copied to the published version.
- Publish: lock order users row → draft → workflow; creates a NEW immutable version (existing orders keep their bound version); the first workflow becomes default only if none exists; deletes the draft. Audit: `workflow.changed` (action `publish`, attributes `version_number`, `make_default`, `source`, `draft_id`, `warnings`) and `workflow.draft.changed` (create/update/delete). S27-24 (LD-27-29): a publish refused for a reason in the closed set `PUBLISH_DENIED_REASON_CODES` writes `workflow.publish.denied` (category `admin`, action `publish`, outcome `denied`, severity `WARN`, `reason_code`; actor; resource `order_workflow_draft`; attribute `workflow_public_id`). The set: `WORKFLOW_DRAFT_INVALID` (draft check or phase-policy check), the in-service actor re-check (`ACTOR_NOT_AUTHORIZED`, `ACTOR_UNVERIFIABLE`, `ACCOUNT_STEP_PENDING`, persisted `STEP_UP_REQUIRED`), `WORKFLOW_RULES_DISABLED`, `STAGE_DISABLED_GATE_UNACKNOWLEDGED`, `STAGE_TARGETS_UNCHECKED`, `WORKFLOW_KEY_TAKEN` and `WORKFLOW_CHANGED_SINCE_DRAFT`. Only `WORKFLOW_DRAFT_INVALID` adds `issue_codes` (the distinct issue codes, sorted, comma-joined while they fit 128 characters), `issue_codes_truncated: true` when some were left out, and safe count `issues` (the listed errors, at most 50); codes only, never issue messages, paths, labels or draft content. When the draft is refused as invalid without any usable issue code (for example its phases could not be read at all, which refuses with no issue list), `issue_codes` is `UNSPECIFIED` and there is no truncated flag, while the `issues` count stays the number of listed errors (0 when the refusal carries no list, as for unreadable phases); the error returned to the client is unchanged (N-27dq). The event is written only when the request context carries the authenticated session of the same principal (never without a session). The resource public id is the draft's only once the draft was loaded for that principal, and `workflow_public_id` is the draft's workflow (`none` for a new workflow); an actor refusal happens before the lookup, so it records resource id null and `workflow_public_id: none` whether or not the draft exists. It is written after the publish transaction rolled back, never through it, with the request's correlation; the refusal stands unchanged if the audit write fails. SIEM forwards `reason_code` and the `issues` count; `issue_codes`, `issue_codes_truncated` and `workflow_public_id` stay local. NOT audited by this event (routine or lookups, rethrown unchanged): `STALE_VERSION`, `WORKFLOW_DRAFT_NOT_FOUND`, `WORKFLOW_NOT_FOUND`, and any other error. The router's session, role and capability refusals are audited separately as `authz.access.denied`. The in-service actor refusals of the other designer actions (save, discard, clone, import) are not audited (L-27dp), nor are the unmounted internal `workflows.publish` / `create` (N-27do).
- Error codes: `WORKFLOW_DRAFT_EXISTS` (details.draftId), `WORKFLOW_KEY_TAKEN`, `WORKFLOW_NAME_REQUIRED`, `COPY_VERSION_REQUIRED`, `STALE_VERSION`, `WORKFLOW_CHANGED_SINCE_DRAFT`, `WORKFLOW_DRAFT_INVALID` (details `issues`, `issuePaths`, `issueCodes`), `INVALID_WORKFLOW_DRAFT`, `INVALID_WORKFLOW_LAYOUT`, `WORKFLOW_DRAFT_NOT_FOUND`, `WORKFLOW_VERSION_NOT_FOUND`, `WORKFLOW_NOT_FOUND`, `STEP_UP_REQUIRED`, `ACTOR_NOT_AUTHORIZED`.
- Phase key lineage (increment 27, contract §6.4): reusing a phase key retired in an earlier published version of the same workflow (outside the draft's base and restored-from versions) is a blocking issue on `drafts.save` and `drafts.validate` (`STAGE_KEY_RETIRED_REUSE` on `stages.N.key`, message names the phase and the key, e.g. "Phase 3 (Review): Phase key “intake” was used in an earlier published version of this workflow and retired. Restore that version or choose a new key.", `publishable: false`; the draft is kept); `drafts.publish` refuses (`WORKFLOW_DRAFT_INVALID` with the issues in `details`) and a transfer import onto that workflow refuses (`STAGE_KEY_RETIRED_REUSE`).
- Phase issue text (increment 27, S27-2, N-27bn–N-27bq): every issue on a phase (`STAGE_FIELD_INVALID` and the named schema refinements, `validateStages`/`stageAutoAcceptIssues` cross-field rules, disabled-phase rules, `STAGE_ACK_POLICY_*`, `TEXT_MARKUP`, `STAGE_ACCEPTANCE_UNUSED`, `STAGE_KEY_RETIRED_REUSE`) is a plain sentence of the form "Phase N (Label): …", for example "Phase 3 (Review): Choose at least one status."; transition issues that point at a disabled phase name it the same way. The label is checked and capped for all of them by `phaseLabelForMessage` (shared/workflowStages.ts): customer label, else staff label, cut to 160 code points before checking, omitted when it has control, bidirectional override/isolate or markup characters, capped at 40 graphemes. The validation library's wording (including a refinement's default "Invalid input") is never returned. Codes and paths are unchanged. Also covered (L-27az): the `stageTargets.ts` webhook/file-sync warnings and the thrown `STAGE_WEBHOOK_TARGET_*` refusals on a phase path, the transfer findings on a phase (`STAGE_ACK_POLICY_ID_FOREIGN`, `STAGE_ACK_REFERENCE_UNKNOWN`, `STAGE_ACK_POLICY_UNRESOLVED`, `STAGE_FILE_SYNC_CLEARED`, `STAGE_WEBHOOK_CLEARED`) and the phase named in `WORKFLOW_FOLDER_INVALID`. The sentence after the prefix starts with a capital letter when its first character is an ASCII a-z letter; any other first character is left as written. A label with a lone surrogate, a bidirectional mark (U+200E, U+200F, U+061C; N-27dm), or nothing left to show after the cut is omitted; a zero-width space is allowed. Not covered: `STAGE_FILE_SYNC_UNAVAILABLE` (no phase path) and file-sync refusals thrown by the storage module for enabled phases (its own text).
- Last editor (increment 27): `drafts.get` and `drafts.save` return `updatedByDisplayName`, the trimmed display name of the user who last saved the draft. It is `null` when there is no editor, the user is in the trash or purged, the name is empty or cannot be read. It never falls back to the e-mail address.
- Compare (increment 27, contract §6.6/§6.7): `admin.workflows.compareVersions` compares a published version with another version of the same workflow or with that workflow's open draft. Admin + `workflows.manage`, rate-limited (`expensive`), no write and no audit. Checks run in this order before any definition is read: exactly one target (`VALIDATION COMPARE_TARGET_REQUIRED`; the router refuses extra keys as `BAD_REQUEST`), the workflow (`WORKFLOW_NOT_FOUND`), both versions belong to it (`WORKFLOW_VERSION_NOT_FOUND`), the draft belongs to it (`WORKFLOW_DRAFT_NOT_FOUND`). The diff comes from `shared/workflowDiff.ts` and is passed through unchanged, including `beforeTruncated`/`afterTruncated`; field values are capped at 500 characters, and the diff body (`stages`, `summary`, `truncated`) at 128 KiB; the envelope IDs and numbers (`workflowId`, `fromVersionId`/`fromVersionNumber`, `toVersionId`/`toVersionNumber`, `toDraftId`, `omittedDraftStages`) sit outside that budget. Draft phases that fail the phase schema are left out and counted in `omittedDraftStages`; their text is not echoed. When a draft has no `stages` array or an empty `stages` array, it is compared as a status-only workflow with phases derived from its statuses (matching the rest of the studio); when `stages` has at least one entry (`stagesExplicit`), comparison uses only its parseable entries (even zero) and never falls back to derived phases.
- Set default (increment 07.2): `admin.workflows.setDefault` makes a PUBLISHED workflow the default for new orders. Same gates as `drafts.publish` (admin + `workflows.manage`, fresh persisted step-up). One transaction locks the target and every current default `FOR UPDATE` in id order, clears the other defaults and sets the target, so exactly one default remains even under concurrent switches (a legacy double default is repaired). Already default ⇒ `changed: false`, nothing written, no audit. Refusals: `NOT_FOUND WORKFLOW_NOT_FOUND`, `VALIDATION WORKFLOW_NOT_PUBLISHED` (no current version; there is no archived state for workflows). Audit `workflow.default.changed` (action `update`, reason `DEFAULT_WORKFLOW_SET`, attributes `workflow_key`, `version_number`, `previous_workflow_id`, `previous_workflow_key` (`none` when there was none), safeCounts `previous_defaults`). No schema change (`order_workflows.is_default`).
- Which workflow a new order uses: every create path (customer wizard `create`, cart checkout `createOrderFromCheckoutInTx`, staff `create` with `onBehalfOfCustomerPublicId`, public API `createAsSystem`) calls `ensureDefault` inside its transaction and binds the order to the default's CURRENT version at that moment. Portable import validates statuses against the same default. There is no per-product, per-group or per-package workflow binding. Existing orders keep the version they were created with.
- The former direct `admin.workflows.create` / `admin.workflows.publish` procedures are no longer mounted (bc092eb). The internal service methods remain with the same gates as `drafts.publish` (admin, fresh step-up, designer validation).
- Internal ports (no principal, system callers only): `registerChangeListener(listener)` (runs in-tx after audit on create/update/setLock/changeReference/transition/reassign; a throw aborts the write), `getOrderSyncView(orderPublicId, tx?)`, `getOrderRefByPublicId(id, tx?, { forUpdate? })`, `listOrderPublicIdsForSync({ afterPublicId?, limit ≤500 }, tx?)` (ascending publicId keyset, ids only). Automation triggers `order.created`, `order.status_changed`, `order.assigned` (context `order_reference`, `order_status_label`, `order_link`).

## Increment 04 — workflow rules, phase locks, console order actions (package A, published day one; may gain fields, never lose them)

### Definition extension (published versions and drafts; all optional, so every existing version parses unchanged)

```ts
phases?: { key: Key; label: string /* ≤60 */ }[]                 // ≤12, ordered
states[n].phase?: Key                                             // must name a phase; statuses of one phase should be contiguous
states[n].requirements?: {
  uploads: { key: Key; label: string; hint?: string /* ≤200 */; kind: "document" | "audio";
             minCount: number /* 0–20 */; maxCount: number /* 1–20, ≥ minCount */;
             allowedTypes: string[] /* canonical extensions without dot, lowercase, ≤20; [] = any Files-approved format of the kind */;
             uploadedBy: ("customer" | "staff" | "admin" | "api")[] /* ≥1 */ }[];            // ≤10 per status
  acknowledgements: { key: Key; title: string /* ≤120 */; body: string /* plain text, ≤8000, no markup */;
                      acceptedBy: "customer" | "staff"; requireTypedName: boolean }[]; // ≤5 per status
}
// Key = /^[a-z][a-z0-9_]{1,47}$/ (a subset of the Files slot-key format)
```
Setting `orders.workflow_rules.enabled` (default **false**, audited by the settings registry): while off, publishing a definition that contains phases or requirements is refused (`WORKFLOW_RULES_DISABLED`); already published rules are always enforced.

### Semantics
- **Requirements** of the order's current status must be met before ANY transition out of it (`VALIDATION:REQUIREMENTS_UNMET`, details `{ uploads: string[], acknowledgements: string[] }`). Upload count = `files.countFilesInSlot(orderId, slotKey, tx, { statusKey })` ≥ `minCount`. An acknowledgement is met when a record exists for (order, version, status, key) by the required side (customer = owner or contributor; staff = staff/admin).
- **Phase lock:** a transition whose target status is in a different phase locks the phase being left (row in `order_phase_locks`). A locked phase's uploads, acknowledgements and customer-editable data are read-only. Re-entering a phase through a permitted transition reopens it (audited). Order-level `lockState` always wins.
- **Acknowledgement record** (`order_acknowledgements`, insert-only, no update/withdraw): SHA-256 of the exact `title + "\n\n" + body` shown, workflow version, status, key, user, role, session id, time, optional typed name (encrypted). IP is captured in the audit event `order.acknowledgement.recorded` under the existing audit rules (not in the table).

### tRPC
| Procedure | Who | Input | Output / notes |
| --- | --- | --- | --- |
| `orders.requirements.forOrder` (query) | anyone with read access to the order | `{ orderId }` | `{ phases: { key, label, position: "done"\|"current"\|"upcoming", locked, lockedAt }[], status: { key, label, phaseKey }, uploads: { key, label, hint, kind, minCount, maxCount, allowedTypes, count, met, canUpload }[], acknowledgements: { key, title, body, textSha256, acceptedBy, requireTypedName, met, acceptedAt, canAccept }[], unmet: number, readOnly, readOnlyReason: "order_locked"\|"phase_locked"\|null, canUnlock }` |
| `orders.requirements.acknowledge` (mutation) | required side with write access | `{ orderId, statusKey, ackKey, textSha256, typedName? (≤120) }` | `{ acknowledgementId, acceptedAt }`; `ACK_TEXT_CHANGED` if the hash differs, `ACK_ALREADY_RECORDED`, `PHASE_LOCKED`, `ORDER_LOCKED` |
| `orders.phases.unlock` (mutation) | staff/admin + `orders.phase.unlock` | `{ orderId, phaseKey, reason (10–500), notifyCustomer }` | `{ unlocked: true }`; reason stored as a staff-only encrypted note; audit `order.phase.unlocked` |
| `orders.admin.customerLookup` (query) | staff + `customers.read_all` | `{ query (2–120) }` | `{ publicId, name, customerRef, emailMasked }[]` (≤20, active customers only; the full e-mail is never returned, only a masked form such as `s***@example.com`) |
| `orders.admin.createForCustomer` (mutation) | staff + `orders.manage` | `{ customerPublicId, projectName, items, note?, idempotencyKey }` | same as `orders.create`; owner = the customer; audit `order.created` with `created_for_customer: true` |
| `orders.admin.access.list` (query) | staff + `orders.read_all` | `{ orderId } \| { customerPublicId }` | `{ items: { grantId, scope: "order"\|"customer", role, status, granteeName, granteeEmailMasked, grantedAt }[] }` |
| `orders.admin.access.grant` (mutation, step-up) | admin + `orders.access.grant` | `{ scope: { orderId } \| { customerPublicId }, email, role: "viewer"\|"contributor" }` | grantee must be an existing active customer account other than the owner (`GRANTEE_NOT_FOUND` is the same answer for unknown and ineligible); a customer-scope grant covers all current and future orders of that customer; both parties notified; audit `order.access.granted` |
| `orders.admin.access.revoke` (mutation, step-up) | admin + `orders.access.grant` | `{ grantId }` | revokes the grant (customer scope: and every order grant derived from it); audit `order.access.revoked` |
Setting `orders.console_access.enabled` (default **false**) gates `access.grant`; `createForCustomer` and reassign follow their capabilities.

### Ports for other modules
- `getFileUploadSlots(principal, orderPublicId, tx?) → { statusKey, slots: { key, label, kind, maxCount, allowedTypes }[] }` — current status of the order's pinned version; only slots whose `uploadedBy` includes the actor's side; empty when the order is locked, the phase is locked or the actor lacks write access.
- `assertFileStatusWritable(principal, orderPublicId, statusKey, tx?) → void` — throws `FORBIDDEN:PHASE_LOCKED` when `statusKey` belongs to a locked phase, `FORBIDDEN:ORDER_LOCKED` for an order lock; otherwise resolves (Files still applies its own rules).
- Both re-read the order under the caller's tx; call them after locking the order row for final mutations.
- `getFileSlotForCustody(orderPublicId, statusKey, slotKey, tx) → FileUploadSlot | null` — slot definition from the order's pinned version regardless of the caller (custody/retention checks); `null` for unknown order, status or slot.
- `isStatusPhaseLocked(orderId, workflowVersionId, statusKey, tx) → boolean` — internal ids; true when the status's phase has a `locked` row.
- `OrderRef.workflowVersionId` — the pinned version id (internal), for the call above.
- `createOrderFromCheckoutInTx(principal, { projectName, items, note?, idempotencyKey }, tx)` — checkout (cart) creates the order inside ITS transaction; customer + `orders.create`; same pricing, policy gate, requirements and audit as `orders.create`; no second connection.

### Workflow actor `api` and the public API provider
- `WORKFLOW_ACTORS = ["customer", "staff", "admin", "api"]`. `api` may appear in `allowedBy` and `uploadedBy`; the designer labels it "API integration". Only the public API (`/api/v1`, API-key callers) acts as `api`; no session ever does.
- `OrdersModule.init()` registers the `orders` provider with the public API module (`publicApiProvider.ts`): `list` (keyset, newest first, ≤100, filters `customerId`, `status`, `updatedSince`), `get`, `create` (`createAsSystem`, owner = the given customer, item `tierKey` = the product tier in lowercase or `default`, mismatch refused) and `transition` (`transitionAsSystem`, allowed only where the pinned workflow lists `api`; requirements and phase locks apply). Writes audit as `system` with the API request id as correlation id; scopes are checked by the public API module before the provider runs.


## Increment 04 part B (S1) — console order workspace

### tRPC
| Procedure | Who | Input | Output / notes |
| --- | --- | --- | --- |
| `orders.console.rename` (mutation) | staff/admin + `orders.rename` | `{ orderId, expectedVersion, name }` | `{ version, changed }`. Name is NFC and trimmed, 1–120 characters, no control characters (`VALIDATION:ORDER_NAME_INVALID`). Stale → `CONFLICT:STALE_VERSION`. The reference does not change. It bumps `updatedAt`, emits change kind `updated`, writes `order_name_history`, and records the audit event `order.renamed` `{ order_public_id, renamed, old_length, new_length }`, which never carries names. |
| `orders.admin.get` | staff | (unchanged) | adds `console: { customer: { publicId, name, customerRef } \| null, payment: { state, totalMinor, currency } \| null }` (payment comes from the registered payment-summary provider; null when none is registered). |

### Workflow definition (pinned per version)
- `acceptanceGates?: { key, policyPublicId, point: "order_start" \| { stepKey }, signatureMode: "checkbox" \| "typed_name", askAgainOnNewVersion }[]` (at most 10). Key format `^[a-z][a-z0-9_]{1,47}$`, unique; step must exist and must not be final. Designer codes: `GATE_KEY_FORMAT`, `GATE_KEY_DUPLICATE`, `GATE_POLICY_REQUIRED`, `GATE_STEP_REQUIRED`, `GATE_STEP_UNKNOWN`, `GATE_STEP_TERMINAL`. Gates count as workflow rules, so publishing needs `orders.workflow_rules.enabled` (`WORKFLOW_RULES_DISABLED`).
- `storageFolder?` on the workflow and on each upload slot: validated with `isOrderFileFolderTemplate` (shared/orderFileFolder.ts). Codes: `WORKFLOW_FOLDER_INVALID`, `UPLOAD_FOLDER_INVALID`. Precedence at copy time: slot, then workflow, then assignment default.

### Ports
- `gates` (`services.orders.gates`): `registerProvider("acceptance", { assertMet({ tx, orderId, workflowVersionId, gates, actor: { userId, role }, point }) })`. Other members:
  - `context(orderPublicId, actor, tx?)` returns `{ orderId, orderPublicId, reference, name, customerUserId, workflowVersionId, currentStatusKey, gates, actorAccess }`, or null when the actor cannot read the order.
  - `assertCustomerMayWork({ tx, orderId, actor, action, statusKey })` and `assertSystemMayWork({ tx, orderId, action, statusKey })`. The system variant checks the owner.
  - `gatesOf(definition)`.
  - Rules: staff pass. `order_start` gates always apply. A step gate applies when `statusKey ?? order.statusKey` equals its step; phase_submit passes the FROM status. Gates with no provider registered → `UNAVAILABLE:ORDER_GATES_UNAVAILABLE`. Cancellation is never gated. Orders calls the port in `transition` (customer side) and in `transitionAsSystem`.
- `getOrderFileFolderRouting({ orderPublicId, statusKey, slotKey }, tx)` returns `{ slotTemplate, workflowTemplate, phaseLabel }`, or null for an unknown order. It is trusted and reads the pinned version.
- `listStatusTransitions(orderId, { cursor, limit, customerView, tx })` returns `{ items: { at, from, fromLabel, to, toLabel, note, actorUserId, actorRole }[], nextCursor }`. It is trusted (the caller authorizes). customerView uses customer labels and only customer-visible notes.
- `listNameHistory(orderId, { cursor, limit, customerView, tx })` returns `{ items: { at, oldName, newName, actorUserId, actorRole }[], nextCursor }`. It is ordered by (created_at, id) DESC with a keyset cursor on that pair. customerView returns null names and a null actor, which shows as a generic "Order renamed".
- `registerPaymentSummaryProvider(fn: (orderIds, tx) => Promise<Map<orderId, { state, totalMinor, currency }>>)` supplies the console header payment badge.
- `OrderRef.name`: the order name, used for folder tokens.

### Client
- `FeatureRoutes.orderBanners?: OrderBanner[]` (`{ key, order, area: "customer" | "console" | "both", component({ orderId, area }) }`) renders full width between the order header and the tabs. Each banner is in Suspense with no fallback.
- `DetailTab.labelComponent?`: a live tab label, with `label` as the fallback and as the narrow-screen select text.
- Tab order: Overview 0, Phases 10 (console), Intake 20, Files 30, Messages 40, Automation 50, Sync 60, Invoices 70, Refund 80, Order history 90, Acceptances 100, Notes 105, Sharing 110. `/activity` opens Notes.

## Increment 05 — C3 discount codes on orders, A1 workflow export / import

### C3: tRPC

| Procedure | Guard | Notes |
| --- | --- | --- |
| `quote` | protected (GET) | unchanged; **does not accept** `promoCode` (a code must never travel in a URL) |
| `quoteWithPromo` | protected, rate limit `form_submission` (POST mutation) | `{ items, promoCode, forCustomerPublicId? }` ⇒ `OrderQuote & { promo: { label, promoDiscountMinor } \| null }`. `discountMinor` / `discountLabel` / `totalMinor` already include the code. Preview only: nothing is redeemed |
| `create` | as before | optional `promoCode`; redeemed by the promotions port **inside** the create transaction **before** the order row is inserted; failure ⇒ nothing written |
| `admin.createForCustomer` | as before | optional `promoCode`; eligibility is judged for the customer, never for the staff member |

- Uniform refusal: `VALIDATION PROMO_NOT_APPLICABLE` "This code cannot be applied." for every reason a code cannot be used, **including** `feature.promotions` off and the promotions module absent. Without a code nothing changes.
- An inconsistent outcome from the promotions port (negative total, wrong currency, more than the subtotal) is refused (fail closed).
- API v1 (system) order creation does not accept codes in this increment.
- `createOrderFromCheckoutInTx(tx, principal, { …, promoCode? })` (cart) returns `promoDiscountMinor` and `promoLabel`.

### C3: stored figures and views

- `orders.promo_discount_minor` (int, default 0) and `orders.promo_label` (nullable, ≤ 120 characters) are written once at create.
- Order detail and summary views expose `promoDiscountMinor` and `promoLabel`.
- `OrderAccessView` (ports) gains these optional fields: `discountMinor`, `discountLabel` (the combined label), `promoDiscountMinor`, `promoLabel` and `bundleDiscountMinor`. They are used for compliance invoices; no bundle label is stored separately.
- `catalog.listActive(tx?, { forShare? })`: pass the caller's `tx` so the read uses that connection. `forShare` adds `FOR SHARE` to the group and product reads, so a concurrent deactivation or repricing waits for the cart's transaction.
- With a code, `quote`, `create` and `admin.createForCustomer` run under the optional `promotions.guardAttempt(actorUserId, fn)` **outside** the orders transaction. That function applies the rate limits and the lockout check, and records a refusal after rollback. Checkout (a tx the caller holds) is not wrapped.
- A code that contributes nothing (the bundle wins, or the cap leaves 0) is returned as `promo: null`. The order stores no promo figures or label for it, and promotions writes no redemption.
- Portable order records carry `promoDiscountMinor` / `promoLabel` (optional on import, default 0 / null).

### C3: release on cancel (decision G-C3-02)

On cancellation the orders transaction asks `services.compliance.orderPaymentExposureInTx(tx, orderPublicId)`. It calls `promotions.releaseForOrderInTx(tx, { orderPublicId, reason: "order_cancelled" })` only when the answer is **exactly** `{ grossPaidMinor: 0, payableInvoiceOpen: false, providerCapturePending: false, providerAttemptEver: false }`. Under the lead's conservative scope decision, a provider payment attempt row that has **ever** existed for the order, in any status (failed, cancelled, expired or ambiguous), keeps the code used. A missing field counts as exposure.

Any exposure, a missing port or an error keeps the redemption used, and the cancel still succeeds. A refund never releases a redemption. A manual release is `promotions.admin.releaseRedemption`, which the promotions module owns.

### C3: ports

`PromotionsPort { preview, redeemInTx, releaseForOrderInTx, isEnabled? }` and `OrderPaymentExposure` / `releaseIsSafe` are defined in `ports.ts`, matching contract §3.

### A1: tRPC `orders.admin.workflows.transfer.*`

All procedures are admin only. Customers and staff get `FORBIDDEN`, the existing `adminProcedure` behaviour. When the setting `orders.workflow_transfer.enabled` (env `ORDER_WORKFLOW_TRANSFER_ENABLED`, default **false**) is off, every step except `status` fails with `FORBIDDEN WORKFLOW_TRANSFER_DISABLED`.

| Procedure | Capability | Input ⇒ output |
| --- | --- | --- |
| `status` (query) | `workflows.manage` | ⇒ `{ enabled, canExport, canImport, maxBytes: 2097152, maxWorkflows: 50 }` |
| `export` (mutation) | `workflows.export` | `{ selection: { all: true } \| { workflowKeys: string[1..50] } }` ⇒ `{ fileName, packageText }` (the digest is inside the package); unknown key ⇒ `NOT_FOUND` |
| `preview` (mutation, `form_submission`) | `workflows.import` + step-up | `{ packageText ≤ 2 MiB }` ⇒ `TransferPreview` |
| `applyImport` (mutation, `form_submission`) | `workflows.import` + step-up (re-checked in the tx) | `TransferApplyInput` ⇒ `TransferApplyResult`. Named `applyImport` because `apply` is reserved by tRPC |

`TransferPreview`:

```
{ digest, formatVersion, exportedAt, source: { release, label },
  blocking: { code, message }[],
  workflows: { key, name, unpublished, valid, findings: { severity, code, path, message }[],
               existing: { workflowPublicId, name, hasDraft } | null, suggestedKey }[],
  references: { policies: { ref, slug, title, audience, usedBy: string[],
                            resolution: { status: "matched", localPolicyPublicId, title } | { status: "not_found" } }[] } }
```

`TransferApplyInput`:

```
{ packageText, idempotencyKey /^[A-Za-z0-9_-]{16,80}$/,
  decisions: { key, action: "create" | "draft" | "skip" }[],        // one per workflow in the package
  policyMappings: { ref, localPolicyPublicId } | { ref, removeGates: true } [] }
```

The result is `{ importPublicId, replayed, results: { key, action, workflowKey, draftPublicId }[] }`.

**Package format** `readypackets.workflows` v1:

```
{ format, formatVersion: 1, exportedAt, source: { release, label },
  workflows: [{ key, name, description: null, unpublished, definition, layout }],
  references: { policies: [{ ref: "policy_N", slug, title, audience }] },
  integrity: { algorithm: "sha256", digest } }
```

- The digest is sha256 over the canonical JSON (keys sorted at every level) of `{ references, workflows }`.
- Gates carry `policyRef` instead of a local id. No local ids, customers, orders or users are exported.
- An unpublished policy is exported with slug `""` and must be mapped on import.
- `description` is always null, because there is no column for it.

**Errors**

- Structural (thrown, `VALIDATION`): `PACKAGE_TOO_LARGE` (UTF-8 bytes), `PACKAGE_TOO_DEEP` (> 24), `PACKAGE_NOT_JSON`, `PACKAGE_FORBIDDEN_KEY` (`__proto__`, `constructor`, `prototype`), `PACKAGE_FORMAT_UNSUPPORTED`, `PACKAGE_INVALID` (strict schemas, unknown keys refused).
- Blocking (returned in the preview; `applyImport` ⇒ `PACKAGE_BLOCKED`): `DIGEST_MISMATCH` (there is no "import anyway"), `NO_WORKFLOWS`, `TOO_MANY_WORKFLOWS`, `WORKFLOW_KEY_INVALID`, `DUPLICATE_WORKFLOW_KEY`, `DUPLICATE_REFERENCE`.
- Per-workflow findings: `TEXT_MARKUP`, `NAME_INVALID`, `GATE_REFERENCE_UNKNOWN`, the designer's `validateDraft` codes, `DEFINITION_INVALID`, and `RULES_DISABLED` (warning). An invalid workflow can only be skipped (`WORKFLOW_INVALID`).
- `applyImport`:
  - `DECISION_DUPLICATE`, `DECISIONS_INCOMPLETE`;
  - `POLICY_MAPPING_DUPLICATE`, `POLICY_MAPPING_UNKNOWN_REF`, `POLICY_MAPPING_REQUIRED`;
  - `POLICY_MAPPING_INVALID` (the target must be a published `all` or `customer` policy);
  - `IMPORT_NO_EXISTING_WORKFLOW` ("draft" needs an existing workflow);
  - `CONFLICT WORKFLOW_DRAFT_EXISTS`;
  - `CONFLICT IDEMPOTENCY_KEY_REUSED` (same actor and key, different request).

**Semantics**

- An import only creates **drafts**; nothing is published.
  - `create` makes a new workflow under a unique key (`key_2`, …).
  - `draft` attaches a draft to the existing workflow with that key.
- The draft's source is stored as `"blank"`, because the schema is frozen and has no `import` value. Provenance lives in `order_workflow_imports`: actor, key, requestHash, digest and source label.
- The same actor, key and request is replayed with `replayed: true`. A concurrent duplicate falls back to the replay.

**Audit** (in the tx, snake_case, safe values):

- `workflow.exported` (digest, keys, selection; counts);
- `workflow.import_previewed` (outcome `denied` plus reason_code when blocked);
- `workflow.imported` (digest, source_label, outcome, gates_removed; counts created / drafted / skipped; import id).

**Body size:** `packageText` is capped at 2 MiB by zod. The per-path HTTP body cap (about 6 MiB for preview and applyImport) is owned by HTTP security maintainer.

## Increment 06 — D8 customer tasks, D10 transfer default, D14 order agreement gate

Additive. Existing workflow definitions stay valid; every new field is optional and old stored values parse with defaults.

### D8: definition fields (per status `requirements`)

| Field | Values | Notes |
| --- | --- | --- |
| `uploads[].kind` | `document` \| `audio` | `audio` with `capture` is a **record** task |
| `uploads[].capture` | `either` \| `record` \| `upload` | audio only; default `either` |
| `uploads[].maxMinutes` | 1–120 | audio only; `RECORD_MINUTES_RANGE` outside the range |
| `uploads[].allowedTypes` | server extension list | the designer offers presets: Word (docx), PDF, Images (png, jpg), Audio (mp3, m4a, wav, ogg, webm, mp4, aac) |
| `acknowledgements[].source` | `definition` \| `order_note` | `order_note`: staff write a per-order note the customer acknowledges with the definition text |
| `documents[]` | `{ key, label, hint?, required, responseModes[], allowedTypes[] }`, ≤ 5 per status | `responseModes` ⊆ `edit_in_portal`, `upload_reply`, `acknowledge`; `edit_in_portal` needs `docx` |

Workflow transfer packages are `formatVersion: 2`; import accepts 1 and 2.

### D8: `orders.requirements.*`

| Procedure | Guard | Notes |
| --- | --- | --- |
| `forOrder` (query) | order access | adds `uploads[].{taskKind, capture, maxMinutes, waived}`, `acknowledgements[].{source, orderNote, canEditNote, waived}` (`canAccept` false until the note exists), `documents[]` (`replySlotKey` = `<key>_reply`, `sourceCount`, `replyCount`, `acknowledged`, `textSha256` of `label\n\nhint`, `met`, `waived`, `canStaffUpload`, `canReply` false until a source exists, `canEdit`, `canAcknowledge`), top-level `canWaive`, `agreementPending: { policyPublicId, signatureMode } \| null` |
| `setTaskNote` | staff, `orders.manage` | `{ orderId, statusKey, ackKey, body ≤ 4000 plain text, expectedVersion? }`. Errors `TASK_NOTE_MARKUP`, `TASK_NOTE_LENGTH`, `TASK_NOT_FOUND`, `TASK_NOTE_ACKNOWLEDGED`, `STALE_VERSION`. Audit `order.task_note.saved` |
| `waive` | staff, `orders.phase.unlock` | `{ orderId, statusKey, taskKey, reason 10–500 }`; the reason is kept as an internal note. Errors `TASK_NOT_FOUND`, `TASK_ALREADY_WAIVED`. Audit `order.task.waived` |
| `acknowledge` | as before | new errors `ACK_NOTE_MISSING`, `DOCUMENT_NOT_READY` |

Files port: `FileUploadSlot` gains `task { kind: upload \| record \| document_source \| document_reply, taskKey }`, `capture`, `maxMinutes`, `acceptsUpload`, `acceptsEdit`, `sourceSlotKey`. Source slot `K` is staff-only; `K_reply` is customer-only. The client links to `/orders/:id/files?slot=K[&mode=record]` (console `/admin/orders/:id/files?…`); the Files tab owns the recorder and focus.

### D10: workflow transfer default

`orders.workflow_transfer.enabled` now defaults to **true** (an old stored `false` stays false). `transfer.status` adds `canToggle`. `transfer.setEnabled({ enabled })` (admin + `workflows.manage`; no step-up, as export needs none) ⇒ `{ enabled, changed }`; audit `workflow.transfer_setting_changed` with `setting_key`, `from_value`, `to_value`, `via=workflows_page`. The switch is on the Workflows page.

### D14: order agreement gate (setting `orders.agreement_gate`)

- Shape `{ enabled (default false), policyPublicId, applyTo: { placeOrder, workOnOrder }, signatureMode: checkbox \| typed_name, askAgainOnNewVersion }`. A damaged stored value parses to "off" for display, but enforcement fails closed with `UNAVAILABLE ORDER_GATES_UNAVAILABLE`.
- `orders.admin.agreementGate.get` / `update({ setting, expectedEnabled? })` (admin + `policies.manage`, which needs a fresh step-up, re-checked from the database; otherwise `STEP_UP_REQUIRED`). Errors `AGREEMENT_SETTING_INVALID`, `AGREEMENT_POLICY_INVALID`, `AGREEMENT_SETTING_CHANGED`. Audit `order.agreement_gate.updated` in the tx with `setting_key`, `enabled_from`, `enabled_to`, `policy_from`, `policy_public_id`, `apply_place_order`, `apply_work_on_order`, `signature_mode`, `ask_again_on_new_version`. The admin card (`/admin/policies#order-agreement`) belongs to compliance.
- `orders.agreement.status({ scope: placeOrder \| workOnOrder })` ⇒ `{ required, met, policyPublicId, signatureMode }`.
- Enforcement is an implicit gate (`gate.key = "order_agreement"`) on the ADR 0039 gateway. Ports for other modules: `assertCustomerMayPlaceOrder` (cart; also enforced inside `createOrderFromCheckoutInTx`) and `assertCustomerMayWork` (files). Staff and API v1 (`assertSystemMayWork`) are exempt.
- Refusal: `CONFLICT AGREEMENT_REQUIRED` with `details { policyPublicId, signatureMode }`. The order wizard, the order page status change and the customer task panel open the shared `AgreementDialog` (`@/lib/agreementGate`) and retry once after acceptance (the wizard reuses its idempotency key; a status change resends the identical request with the same `expectedVersion`).

## Increment 07 — phases-first workflows (D1), progress (D3), attention and payment state (package B)

Status: **landed** (77cdfc3 service and ports, 6bc604b module wiring, 927c1eb router, 4e1db2a target checks and transfer v3). Shapes may gain fields, never lose them. Words: the UI says "Phase"; code says `stage`.

### Format 3 definition (`shared/workflowStages.ts`)

- `workflowStageSchema`, `workflowStagesSchema`, types `WorkflowStage` / `WorkflowStageInput`, constants (`MAX_STAGES` 20, `STAGE_ACTION_KEYS`, `STAGE_ACK_POLICIES`, `STAGE_PROGRESSIONS`, `STAGE_ADMIN_TASKS`, `STAGE_COMPLETES_ON`, `STAGE_ALERT_SEVERITIES`, `STAGE_UPLOAD_INTENTS`, `STAGE_WEBHOOK_TARGET`), `validateStages(stages, statusKeys)` → `StageIssue[]` (`path` like `stages.2.statusKeys.0`, codes `STAGE_*`), `deriveStages(definition)` for formats 1/2, `computeProgress(...)` (pure D3 formula).
- `workflowDefinitionSchema.stages` (optional, 1–20). A definition with `stages` is format 3 and must not also use `phases` / `state.phase`. Each status belongs to at most one stage; `stageActions.setStatusKey` must be a status of the workflow. At most one stage `completesOn: "payment"`.
- Stage fields: `key`, `customerLabel`, `staffLabel`, `statusKeys[1..10]`, `actions {uploadDocuments, answerQuestions, recordAudio, uploadAudio, teamFileReview}`, `governance?` (D8, nullable ints: `documentCount`, `documentMaxBytes`, `audioCount`, `audioMaxBytes`, `recordingMaxSeconds`, `totalAudioMaxSeconds`), `folders? {documents?, audio?}`, `fileSync? {originals, conversionStaging, intakeDelivery}` (storage target public id or null = do not transfer; validated by the portable ops maintainer's port at save), `acknowledgement {policy, message?}`, `content? {markdown ≤ 4000}`, `progression`, `adminTasks[]`, `stageActions? {emailTemplateKey?, setStatusKey?, completion?, webhookTargetKey?, dashboardAlert?}`, `completesOn`, `weight`.
- Transfer packages become `formatVersion: 3` when any exported definition has stages; import accepts 1–3. On import, installation-local phase targets are cleared with a warning: `fileSync` targets (`STAGE_FILE_SYNC_CLEARED`) and managed webhook subscriptions (`STAGE_WEBHOOK_CLEARED`); canonical `production:P*01` targets are kept.
- Draft save (phases that parse) and publish (all phases) call `integrations.workflowWebhooks.validateTargetKey` for each `stageActions.webhookTargetKey` and `storageConnections.validateStageFileSyncTargets(stages, tx)` when any `fileSync` target is set (`stageTargets.ts`). A missing port fails closed (`STAGE_WEBHOOK_TARGET_UNAVAILABLE`, `STAGE_FILE_SYNC_UNAVAILABLE`, or `STAGE_TARGETS_UNCHECKED` on publish). For disabled phases (Increment 27, N-27au), unavailable-policy warnings surface on `drafts.get` and `drafts.save`, broken webhook/file-sync target warnings surface on `drafts.save` only, and `publishDraft` returns no issue list (recording only the total warning count in `workflow.changed`).
- Start-up job `orders.increment07.startup` (every 10 min, idempotent): a fresh install with no workflow and no order gets the format-3 "ReadyPackets standard workflow" (`readypackets_standard`) as default. Otherwise, when no published version or draft has phases, the default workflow gets one draft with phases derived from its statuses, ready to review and publish. Nothing is published automatically and no order is re-pinned.

### `orders.stages.*` (tRPC)

| Procedure | Guard | Input ⇒ output |
| --- | --- | --- |
| `workspace` (query) | order access (customer: readable order; staff: `orders.read_all` or grant) | `{ orderId }` ⇒ `StageWorkspace` |
| `next` | order owner only (`STAGE_OWNER_ONLY` otherwise) | `{ orderId, stageKey, expectedVersion }` ⇒ `{ version, currentStageKey, progressPercent }` |
| `submit` | order owner only | `{ orderId, stageKey, ack?: { accepted: true, textSha256 }, expectedVersion }` ⇒ same |
| `review` | staff, `orders.stage.review` | `{ orderId, stageKey, outcome: "accepted" \| "changes_requested", note?: ≤ 2000 (required for `changes_requested`: `NOTE_REQUIRED`), expectedVersion }` ⇒ `{ version }` |
| `reopen` | admin, `orders.stage.reopen` (step-up) | `{ orderId, stageKey, reason: 10–500, confirm: true, expectedVersion }` ⇒ `{ version, progressPercent }` |

`expectedVersion` is `StageWorkspace.version` (the order's row version). Errors: `STAGE_NOT_OPEN` (working ahead or a closed stage), `STAGE_LOCKED`, `STAGE_NOT_FOUND`, `ACK_REQUIRED`, `ACK_TEXT_CHANGED`, `QUESTIONS_UNANSWERED` (assurance's `assertStageQuestionsAnswered`), `REQUIREMENTS_UNMET`, `STAGE_NOT_SUBMITTED` (review), `STAGE_NOT_REOPENABLE`, `STALE_VERSION`, `AGREEMENT_REQUIRED` / `POLICY_ACCEPTANCE_REQUIRED` (gates are never bypassed).

```ts
type StageWorkspace = {
  orderId: string; version: number; workflowFormat: 1 | 2 | 3; derived: boolean;
  progress: { percent: number; canceled: boolean; currentIndex: number; total: number; currentLabel: string | null };
  currentStageKey: string | null; orderLocked: boolean;
  stages: Array<{
    key: string; customerLabel: string; staffLabel?: string /* staff only */; index: number;
    state: "future" | "open" | "submitted" | "in_review" | "accepted" | "reopened";
    completed: boolean; locked: boolean; viewable: boolean; futureReason?: "PREVIOUS_PHASE_OPEN" | "NOT_REACHED";
    progression: "next" | "submit_lock";
    acknowledgement: { policy: "required" | "optional" | "none"; message: string | null; textSha256: string | null };
    contentMarkdown: string | null; actions: Record<StageActionKey, boolean>;
    governance: StageGovernance | null; adminTasks?: StageAdminTask[] /* staff only */;
    submittedAt: string | null; review: { outcome: "accepted" | "changes_requested"; note: string | null; at: string } | null;
    canNext: boolean; canSubmit: boolean; canReview: boolean; canReopen: boolean;
    waitingOn: "payment" | "team" | "status_action" | null; // current phase, owner: why there is no Next/Submit (null = they have one, or not theirs)
  }>;
};
```

Rules: only the current stage is writable for the customer; earlier stages are viewable read-only; later stages are `future`. "Next" completes the stage without a lock; "Submit and lock" records the submission (acknowledgement evidence: policy, text hash, time, actor) and creates the `order_phase_locks` row keyed by the stage key (administrator unlock only, via `reopen`). When the next stage's first status is reachable by an allowed transition for the actor in the pinned version, the order moves there in the same transaction; otherwise the status waits for staff. `changes_requested` records the outcome and note. On the current phase without a lock row (progression `next`), it reopens the phase for the customer in the same action: the state becomes `reopened`, the note shows, Submit is offered again, and attention is `customer_response`. A locked phase (`submit_lock`) stays `in_review` with its lock and `waitingOn: "team"` until an administrator reopens it. `order.stage.reviewed` carries `reopened_for_changes` and `reopen_needed`. Lead ruling (fd47cee6): a lock is never released by Request changes (administrator reopen only, step-up + reason). `orders.stages.review` returns `{ version, reopenedForChanges, reopenNeeded }` so the staff screen can say at once whether the customer can now edit. Workspace stages add `requestChangesReopens` (staff: current phase, no lock) and `reopenNeeded` (locked, `in_review`, outcome `changes_requested`). Staff list rows (`orders.admin.list`, dashboards) add `attentionReason: "reopen_needed" | null` on `staff_review` orders whose locked phase waits for an administrator reopen (two batched queries per page; customers always get null). Phases configured before increment 21 (`submit_lock`, locked on submit) behave exactly as before on Request changes. Derived (format 1/2) workflows refuse `next` / `submit` / `review` / `reopen` with `STAGE_ACTION_OFF`. The legacy `orders.phases.unlock` refuses format-3 orders with `USE_STAGE_REOPEN`. Ack text hash = SHA-256 of the message shown (the standard warning when empty).

Lead rulings (QA on e8fe1ec):
- Customer Next only on a `next` phase with at least one enabled customer action that does not complete on payment (`customerMayNext`); otherwise `canNext: false`, `waitingOn` is `payment` (completesOn payment) or `team`, and `orders.stages.next` refuses with `STAGE_NOT_CUSTOMER_ACTIONABLE` (409).
- QA Case 8 (locked phase + status requirement): `orders.stages.workspace` adds `customerAcknowledgementsPending` (number). It is the count of acknowledgements of the order's current status that this viewer can accept now (the same `canAccept` as `orders.requirements.forOrder`). It is independent of the phase state, the lock and `waitingOn`, because accepting a requirement is not a phase edit; `orders.requirements.acknowledge` already works while the phase is submitted or locked. It is 0 for staff, read-only viewers (whose accept is refused `GRANT_READ_ONLY`) and blocked orders; other customers get `ORDER_NOT_FOUND`. It is display only: if the requirements read fails, the count is 0 and a `warn` log "pending acknowledgements unavailable" (order id, correlation id, reason code) is written, and the workspace still answers (review L-S4). The client shows the requirement block from this field. The lock still withholds the customer's status choices. Before this fix (pre-existing at a853de0f) a Submit-and-lock phase whose review status had a customer acknowledgement told the customer nothing was needed, while the staff move was refused `REQUIREMENTS_UNMET`.
- Older-format orders (formats 1/2, no stages; e.g. the shipped default workflow, pins from before increment 07, or an admin Import of a formatVersion 1/2 export): the workspace shows one derived stage for the current status. The customer's offered status choices come from the same `customerChoicesFrom` rule as format 3 (there is no longer a derived early return). The current derived stage has `waitingOn: "status_action"` when the owner has a non-cancel customer transition (rendered with buttons, plus requirements via `requirements.forOrder`), else `"team"` (was `null`, which the client already showed as team). `customerOrderAction` is `continue` for such orders in `orders.get` and `orders.list`. Derived orders are never phase-locked; stage actions stay refused with `STAGE_ACTION_OFF`. Before this fix (pre-existing at a853de0f and 3d314197) an older-format order at a customer-decision status showed no Next, no Submit and `waitingOn: null`.
- QA click-through 3d314197: one shared predicate, `customerPhaseStep` (stageModel.ts), decides `canSubmit` / `canNext` / `waitingOn`, the customer's offered status choices on `orders.get`, the status-change guard (`customerExitBlocked` → `phaseExitBlock`), the Next/Submit mutation (`customerStepKind`) and `customerOrderAction`. A phase the customer submits (Submit and lock, or completes on customer submit, whatever its progression) offers Submit until submitted; then `waitingOn: "team"` while the team reviews; once accepted, `waitingOn: "status_action"` when the customer has a non-cancel choice (rendered with buttons), else `"team"`. After an automatic accept the order moves by itself only along the customer's single forward choice (moves inside the phase do not count); after a team accept, one forward customer choice is a system move (`actorRole: "system"`, reason `STAGE_REVIEW_ACCEPTED_CUSTOMER_STEP`), customer choices → the customer decides, none → the first staff transition into the next phase. `order.stage.reviewed` carries `moved_by` (`system` | `staff` | `none`) and `customer_decides`. Invariant (unit matrix): an owner on their current phase always has exactly one of Submit, Next or a non-null `waitingOn`. Second QA commit (L-S1): the accept (automatic or team) always stands. A system or staff move runs in a savepoint. Review L-S3: only `ORDER_ACCEPTANCE_REQUIRED`, `AGREEMENT_REQUIRED`, `ORDER_GATES_UNAVAILABLE` and `REQUIREMENTS_UNMET` count as a refusal (`AUTOMATIC_MOVE_REFUSALS`); any other error propagates and rolls back the whole submit or review, which the caller can retry; when it fails, the status stays, `moved_by` is `none`, `move_refused` holds the reason code, a `warn` log "automatic phase move refused" is written, and the customer gets the forward choice (`waitingOn: "status_action"`, `customer_decides: true`). After a customer submit the same applies, with `moved_to: "none"` and `move_refused` on the step audit. An accepted phase where the customer has a non-cancel choice that leaves the phase has attention `customer_response`, else `staff_review`. (L-S2) `orders.list` works out `customerOrderAction` for all owned rows with two batched queries (`ownerCanActForOrders`), not two per row.
- Submit-and-lock cannot be bypassed: on format 3, a customer `orders.transition` out of a status owned by a `submit_lock` phase is refused with `STAGE_SUBMIT_REQUIRED` (409) until that phase is `submitted`, `in_review` or `accepted`; cancel targets stay allowed; staff, admin and API actors are unaffected. `orders.get` omits those transitions for the customer.
- Increment 21 (R12a): the guard covers every phase the customer submits (`submit_lock`, or `completesOn: "customer"`). Before the submit, `STAGE_SUBMIT_REQUIRED` (409, "Submit this phase first.") refuses every non-cancel customer change. After the submit, while a phase with `review_submission` waits for the team, `STAGE_REVIEW_PENDING` (409, "Our team is reviewing this phase.") refuses customer changes that LEAVE the phase; changes between its own statuses stay allowed. `orders.get` omits the refused transitions for the customer.
- Increment 21 (R4a): each `orders.get` transition carries `forward` and `forwardWording` (`"complete" | "submit" | "continue" | null`), display only.
- Increment 21 (R6/R7): `orders.list` items and `orders.get` carry `customerOrderAction` (`"start" | "continue" | "open" | "view"`). `orders.start({ orderId })` (owner only, idempotent, no version bump, no status change) stamps `customer_started_at` and audits `order.customer_started` (`workflow_format`).
- Increment 21 (R15–R17): `admin.workflows.restoreVersion({ workflowId, versionId })` starts a `copy` draft from an older version of the same workflow (`WORKFLOW_VERSION_NOT_FOUND`, `WORKFLOW_VERSION_IS_CURRENT`, `WORKFLOW_DRAFT_EXISTS` with `draftId`); audit `workflow.draft.changed` action `restore`. `getDraft` returns `restoredFromVersionNumber`. Publishing re-runs the full validation and `workflow.changed` gains `restored_from_version_number`. `drafts.create` with `workflowId` and `from: "copy"` refuses a version of another workflow.
- Progress (D3 as changed): every phase counts by weight; a phase is complete when accepted or passed; derived = floor(doneWeight × 100 ÷ totalWeight), capped at 99 until the status category is `done` (100); shown = max(derived, explicit); canceled frozen. The start-up job (`orders.increment07.startup`) recalculates stored `progress_percent` for orders on format-3 versions (may lower a stale value; up to 25 batches of 200 per run, once per process).

List rows (`orders.list`, `orders.admin.list`, dashboard recent orders) gain `progressPercent`, `progressCanceled`, `phaseLabel` (customer label for customers, staff label for staff), `phaseIndex` (0-based, null when the status is in no phase), `phaseTotal`, `paymentState`, `attention`. Rows with a null progress cache are filled on read. `orders.admin.list` accepts `attention?: "staff_review" | "customer_response"`.

### Ports (`services.orders.*`, all in the caller's transaction, order row locked `FOR UPDATE`)

```ts
stages.resolveStageForUpload(input: { orderPublicId: string; stageKey?: string | null; intent: StageUploadIntent; actor: SessionPrincipal | null /* null = system */; slotKey?: string }, tx)
  : Promise<{ stageKey: string; statusKey: string; governance: StageGovernance | null } | null>
  // null = format 1/2 (legacy behaviour). Format 3: customer writes need the current open/reopened stage with the matching action on
  // (document → uploadDocuments, recording → recordAudio, prerecorded_audio → uploadAudio, document_edit → uploadDocuments or a D8 document task);
  // staff may write to any reached stage. Errors STAGE_REQUIRED (v3 general upload without stageKey), STAGE_NOT_OPEN, STAGE_LOCKED, STAGE_ACTION_OFF.
stages.listForOrder(input: { orderPublicId: string; actor: SessionPrincipal | null; stageKey?: string }, tx?)
  : Promise<{ format: 1 | 2 | 3; stages: Array<{ key; customerLabel; staffLabel; index; statusKeys: string[]; viewable: boolean; governance; folders; fileSync }>; statusToStage: Record<string, string> }>
stages.assertStageAccess(input: { orderPublicId: string; actor: SessionPrincipal; stageKey: string; mode: "customer_write" | "staff_manage" | "read" }, tx)
  : Promise<{ orderId: number; orderPublicId: string; workflowVersionId: number; stage: WorkflowStage; state: StageRunState | "future"; locked: boolean }>
stages.refreshAttentionInTx(orderId: number, tx): Promise<void>   // after a question is asked / answered / withdrawn
stages.contextForRun(orderPublicId: string, tx): Promise<{ orderId; workflowVersionId; statusKey; paymentState: OrderPaymentState; currentStageKey: string | null; stages: WorkflowStage[]; completionRevision: number; progressPercent: number }>
stages.applyStageStatus(input: { orderPublicId: string; toStatus: string; actor: SessionPrincipal; runPublicId: string; override?: { reason: string } }, tx)
  : Promise<{ fromStatus: string; toStatus: string; version: number }>   // allowed transition of the pinned version, or audited admin override; gates enforced
stages.applyCompletionPercent(input: { orderPublicId: string; percent: number; expectedRevision: number; source: "stage_run" | "rule" | "job"; sourceRef: string }, tx)
  : Promise<{ applied: boolean; revision: number; progressPercent: number }>   // stale revision ⇒ applied: false (superseded), never throws for that
payments.onInvoicePaidInTx(input: { orderPublicId: string; invoicePublicId: string; paidAt: Date; method: "stripe" | "manual"; amountMinor: number; currency: string }, tx)
  : Promise<{ paymentState: OrderPaymentState; stageCompleted: string | null; advancedTo: string | null }>   // history reason INVOICE_PAID
stages.resolveQuestionStage(order: OrderAccessView, stageKey: string, db): Promise<ResolvedQuestionStage | null>   // assurance's D4 resolver (wired into phaseWork)
stages.getOrderStageFileSync(input: { orderPublicId: string; stageKey: string }, tx): Promise<StageFileSyncPlan | null>   // the portable ops maintainer's D6 plan; null = unknown order/stage
phaseWork.questions / phaseWork.adminTasks   // assurance's D4/D5 services, created with resolveQuestionStage + refreshAttentionInTx
payments.onPaymentEventInTx(input: { orderPublicId: string; kind: "pending_async" | "failed" | "refunded" | "partially_refunded"; eventRef: string }, tx)
  : Promise<{ paymentState: OrderPaymentState }>
```

`OrderPaymentState = "not_required" | "unpaid" | "pending_async" | "paid" | "partially_refunded" | "refunded"`.

### Columns on `orders` (declared by orders, all additive)

`progress_percent` tinyint null (cache; null = fill on first read), `completion_percent` tinyint null, `completion_revision` int default 0, `attention` enum(`none`, `staff_review`, `customer_response`) default `none`, `attention_since` datetime null, `payment_state` enum(as above) default `not_required`, `paid_at` datetime null. Index `orders_attention_idx (attention, attention_since, id)`.

Attention = stage state first (`submitted` / `in_review` ⇒ `staff_review`; open required question ⇒ `customer_response`), else the status's catalogue attention; written in the same transaction as every status or stage change; `attention_since` changes only when the value changes.

### Audit events (names agreed with audit maintainer)

`order.stage.advanced`, `order.stage.submitted`, `order.stage.reviewed`, `order.stage.reopened`, `order.stage.status_overridden`, `order.progress.lowered`, `order.progress.completion_applied`, `order.payment_state.changed`; system events `workflow.changed` (reason `STANDARD_V3_INSTALLED`) and `workflow.draft.changed` (reason `PHASES_UPGRADE_DRAFT`) from the start-up job.

### Phase questions and checklist

See [D4 phase work API](./questions/API.md) for the `orders.questions` and `orders.adminTasks` procedures, version and ownership rules, customer wizard and console slots, and encrypted storage.

## Increment 08 — order numbers (D2) and add-on orders (D3)

**References.** New orders get `RP-<C4>-<F3><L3>-<P6>-<NNN>`, for example `RP-JJG5-ZEUGRE-ICEQUE-001`. Pure `buildReferenceStem({ prefix, customerRef, firstName, lastName, projectName })` folds each part (NFKD, accents stripped, upper case, A–Z0–9). C4 is the last 4 characters of the customer ID, padded left with `0` (or `0000` when there is none). F3, L3 and P6 are padded right with `X`. `NNN` is a per-stem counter (`order_reference_counters.scope` is now varchar(32)) that skips reserved values and never reuses one; if allocation fails you get `CONFLICT:REFERENCE_ALLOCATION_FAILED`. The stem is frozen on `orders.reference_stem`. Existing orders keep their references. References contain name fragments, so URLs and new log fields use public ids only (see the admin guide).

**Groups.** Column `orders.group_root_order_id` (nullable, index `orders_group_root_idx`). The root's value is null, and each add-on order points at the root. An add-on order reuses the root's stem and project name.

| Surface | Change |
| --- | --- |
| `orders.create`, `admin.createForCustomer` | optional `addToOrderPublicId` (any order in the group; resolved to the root). Errors: `CONFLICT:ADD_ON_TARGET_UNAVAILABLE` (not found, other owner, cancelled root, other currency), `CONFLICT:PACKET_ALREADY_IN_PROJECT` (a packet number already in a non-cancelled group order). |
| `orders.addOnTarget({ orderId })` | customer + `orders.create`: `{ rootPublicId, rootReference, projectName, currency, packetNumbers } \| null` (null when the order is missing, belongs to someone else or the root is cancelled; staff get null). |
| `orders.get` | adds `group: { rootPublicId, orders: [{ publicId, reference, createdAt, statusLabel, packetNumbers, current }] }` (owner, staff and admin see the whole group; grantees see only the current order), `canAddPackets`, and `transitions[].kind: "forward" \| "cancel"`. |
| `orders.list`, admin list | items add `group: { rootPublicId, rootReference } \| null`. |
| Ports (`OrdersModule`) | `addOnTargetInTx(tx, ownerUserId, publicId)`, `lockAddOnRootInTx(tx, ownerUserId, publicId) → { rootPublicId } \| null` (cart checkout locks the root before its actor check). `createOrderFromCheckoutInTx` accepts `addToOrderPublicId`. |
| Portable | order records carry `groupRootOrderId` (and `groupRootPublicId` on export). On import the root must already be imported and be its own root, with the same owner and currency (`VALIDATION:IMPORT_GROUP_ROOT_INVALID`). A kept reference records its stem and bumps the counter. |

## Increment 11 — order folders in Microsoft 365 (D1 plan source, D2 phase folders)

Shared, pure (no I/O): `shared/orderFolderPlan.ts`. Storage (portable ops maintainer) owns the job, ledger and resolution values.

### Ports (`services.orders.*`, trusted, PINNED workflow version only)

- `getOrderFolderPlanSource({ orderPublicId }, tx)` → `OrderFolderPlanSource | null` (null for an unknown order). Built with `folderPlanSourceOf(definition)` from the compiled runtime definition of `workflows.byVersionId`:
  - `format` 1 | 2 | 3; `template` = `definition.storageFolder ?? DEFAULT_ORDER_FILE_FOLDER_TEMPLATE`;
  - `phases[]` = `stageModelOf` phases: `{ key, label, statusKeys, literal, folders: { documents, audio }, fileSync: string[] }`. Format 3: `literal: false`, the stage's Document / Audio folder templates (stage tokens, may be several segments), `fileSync` = selected connection public ids (any role, de-duplicated; `[]` = "Do not transfer"). Formats 1/2: `literal: true`, one segment = the phase label (legacy phase label, else the status staff label), `fileSync: []`;
  - `slots[]` = `{ statusKey, slotKey, kind, template }` for every upload slot with its own storage folder.
- `getOrderFileFolderRouting({ orderPublicId, statusKey, slotKey, stageKey?, kind? }, tx)` now also returns `phaseKey` (the file's `stageKey` when it names a phase, else the phase owning `statusKey`), `phaseFolder: string[] | null` (that phase's UNRESOLVED folder for `kind`, default `documents`) and `source`. `phaseLabel` falls back to the derived phase label for formats 1/2 with loose statuses. `slotTemplate` / `workflowTemplate` are unchanged.

### Resolution (`shared/orderFolderPlan.ts`)

- `resolveOrderFolderPlan(source, values)` → `{ orderFiles, orderFilesSkippedInvalid, managed: { connectionPublicId, paths, skippedInvalid }[], skippedInvalid }`. `values` = `{ customer_ref, order_ref, order_name, customer_folder, order_number }` (`phase_key` comes from each phase). Route A: the template with `{phase}` replaced by every phase-folder segment, one entry per phase and kind; slot templates with `{slot}` = slot key. Route B (format 3): phase folders relative to the frozen `[customer_folder, order_number]` root for each selected destination. A segment needing `{slot}` (outside slot templates), `{yyyy}` or `{mm}`, and everything after it, is not pre-created. ≤8 segments per path (route B counts the 2 root segments), ≤80 entries per destination, exact de-duplication; invalid or over-limit entries are dropped and counted, never thrown.
- `phaseFolderFor(source, { stageKey?, statusKey?, kind }, values)` → resolved segments or null (null ⇒ the copy worker keeps `unphased`: a file without status, or a status outside every phase, e.g. `canceled` in format 1). Give `slot` / `yyyy` / `mm` at copy time.
- `resolveOrderFileFolderWithPhase(template, values, phaseSegments)` in `shared/orderFileFolder.ts`: like `resolveOrderFileFolder`, but `{phase}` expands to several segments (an exact `{phase}` segment becomes all of them; text around an embedded `{phase}` joins the first / last one).
- Designer helpers: `phaseFolderTemplateOf(source, stageKey, kind)`, `phaseOf`, `folderKindOf(contentType)` (audio/video → audio), `routeASegmentCount(source)`.

### Workflow save rule

- Format 3: when the default storage folder contains `{phase}` and, with the longest phase Document or Audio folder in its place, has more than 8 parts, `validateDraft` reports the error `WORKFLOW_FOLDER_INVALID` on `storageFolder`: "Default storage folder: with the Document folder of phase “Review” in place of {phase}, the path has 9 parts; use at most 8. Shorten the default storage folder or that phase folder." (`Audio` for the audio folder; the phase staff label, else its key). One issue per workflow.
- Every format (security ruling): a workflow default storage folder or an upload slot storage folder without `{order_ref}` gets the WARNING `WORKFLOW_FOLDER_SHARED` (on `storageFolder`, or the slot's `states.N.requirements.uploads.M.storageFolder` with the slot name prefixed): "Orders on this workflow will share folders because the path has no {order_ref}. Add {order_ref} to keep each order in its own folder." A warning never blocks publishing; routing is unchanged. The default template contains `{order_ref}`, so it never warns.

## Increment 13 — default order folders (D2 plan, D4/D6 ports)

Template rules and helpers: `shared/orderFolderTemplate.ts` (D1; `orderFolderNameIssue`, `orderFolderNameKey`, `validateOrderFolderTemplate`, `flattenOrderFolderTemplate`, `parseOrderFolderOutline`, `countOrderFolders`, `orderFolderTemplateSchema`). The reserved-name rule is exported from `shared/orderFileFolder.ts` (`ORDER_FOLDER_RESERVED_NAME`, `isReservedOrderFolderName`).

### Plan (`shared/orderFolderPlan.ts`)

- `resolveOrderFolderPlan(source, values, template?: string[][])` — `template` = flattened template paths. Every path is validated again (names, ≤4 levels, first segment not `Forms` ignoring case); bad ones are dropped and counted. Workflow folders come first, unchanged; template folders follow in template order:
  - route A: below the order folder `orderFolderBaseOf(source.template)` (expanded with the order tokens), only when `routeAOrderAnchorOk` (the base holds `{order_ref}` and the order reference survives `safeOrderFileFolderValue` unchanged); otherwise every template path is counted in `orderFilesSkippedInvalid` and `templateBase` is `missing`;
  - route B: relative to the frozen `[customer_folder, order_number]` root for every managed destination of the order (the root is always a valid anchor).
  - de-duplication against everything already in the destination uses `orderFolderNameKey` (caseless) for template paths; workflow paths keep their exact de-duplication. Same 8-segment and 80-entry limits.
- New field `templateBase: "ok" | "missing" | "not_applicable"` (`not_applicable` = no or empty template). A view field, never hashed. With no template or an empty one, `orderFiles`, `orderFilesSkippedInvalid`, `managed` and `skippedInvalid` are byte-identical to increment 11 (golden tests in `shared/orderFolderPlan.test.ts`).
- `orderFolderBaseOf(template)` → `{ segments (unresolved), hasOrderRef, hasOrderToken }`: the segments before the first one holding `{phase}`, `{slot}`, `{yyyy}` or `{mm}`. `routeAOrderAnchorOk(source, { order_ref })` is the check storage also uses for extra destinations.

### Ports (`services.orders.*`, trusted, read-only; authorization is the caller's)

- `listOrderIdsForFolders({ afterId, throughId?, limit, scope: "open" | "all" }, tx)` → `{ id, publicId }[]`: live orders (not trashed, not purged) with `afterId < id ≤ throughId`, ascending, `limit` clamped to 1–200. `open` = the status is not terminal in the order's pinned version.
- `countOrderIdsForFolders(tx)` → `{ open, all, upperOrderId }` from one aggregate SELECT (`upperOrderId` = highest live order id, 0 when none).
- `listWorkflowFolderSummaries(tx)` → `WorkflowFolderSummary[]` (type in `shared/orderFolderPlan.ts`): workflows with a current version, by name, at most 100: `{ workflowPublicId, name, format, storageFolderBase, hasOrderRef, hasOrderToken, phases: [{ key, label, documents, audio }] }` with `{phase_key}` replaced and other tokens as written (formats 1/2: the phase label). Exposed by storage behind `storage.manage` plus the workflow-list capability.
- `orderMatchesFolderScope({ workflowVersionId, statusKey }, scope, tx)` → boolean: the same scope check for a row the caller already holds locked (live-ness is the caller's); reads only that pinned version (cached).
- `countOrderIdsForFolders` is one aggregate SELECT grouped by pinned version and status; terminal keys are read once per distinct version within the call (cheap enough to poll).
- `isOrderInFolderScope({ orderId, scope }, tx)` → boolean: the per-order re-check the bulk run does under its lock of that order row (security review): live and, for `open`, not terminal in that row's pinned version. Reads one row and one (cached) version; no scan. `listOrderIdsForFolders` builds its `open` predicate only from the pinned versions inside the requested id window.

## Increment 18 — next phase, decision message, transfer format 5

- `stages.workspace` adds `next: { number, label, opensImmediately } | null` (R8). `number` is 1-based; `label` is the next phase's customer label (staff label for staff). `opensImmediately` is true when finishing the current phase moves the order straight into the next phase through an allowed customer transition (Next, or Submit without the `review_submission` task); false when a payment confirmation, team review or staff status change sits in between. `null` = the current phase is the last one, or there is no current phase (canceled or unknown status). Computed the same way for format 1/2 (derived) orders. The server supplies no button wording (R11).
- Phases gain optional `decisionMessage` (`stagePlainText(STAGE_DECISION_MESSAGE_MAX = 1000)` in `shared/workflowStages.ts`, shared by designer save and transfer import). The workspace returns `decisionMessage: string | null` per viewable phase, to be rendered as text only as the body of "Your decision is needed". It applies to orders bound to a version that contains it. It is never used in e-mails, notifications, push, audit or SIEM; workflow audits keep counts only.
- Transfer packages are written as `formatVersion: 5` only when a phase has a `decisionMessage`; import accepts 1–5. A `decisionMessage` in a package stamped 1–4 is refused (`PACKAGE_INVALID`, issue path `workflows.N.definition.stages.M.decisionMessage`). Installations that read only 1–4 refuse version 5 with `PACKAGE_FORMAT_UNSUPPORTED`.

- `stages.customerRemovalWindow({ orderPublicId, actor, stageKey }, tx)` (trusted, for files.customerRemove and the list's `canRemove`): order row FOR UPDATE through the file write policy, customer side only, format 3, current phase open or reopened and not locked; locks the phase progress row and returns `removableAfter` = latest of submitted, reviewed and completed time, plus whether the phase offers documents and audio.

## Increment 28.6 — admin order payment choices, automatic phase completion, and workflow header label

- `orders.admin.createForCustomer` accepts optional `paymentChoice` (`"decide_later" | "invoice_customer" | "paid_outside" | "no_charge"`, default `"decide_later"`), plus `paymentMethod` (`"cash" | "check" | "bank_transfer" | "card_offline" | "other"`, required for `paid_outside`) and optional `paymentReference`. Capability checks (`orders.manage`, plus `invoices.manage` + fresh MFA step-up for `invoice_customer` / `paid_outside` / `no_charge`) run up front all-or-nothing inside the transaction. All order, invoice, and payment audit events share one `correlationId`.
- `orders.admin.get` returns `console.workflow: { name, versionNumber, label }` (e.g. `"Standard (version 2)"`) so the console order header displays the pinned workflow version.
- Automatic `stageActions.completion`: on all five forward phase-completion paths (customer submit auto-accept, staff review acceptance, payment confirmation, normal forward status transition, and admin forward status override), `stageRuntime.applyStageCompletionInTx` calls `services.automations.applyStageCompletionInTx` for each newly completed enabled stage in phase order (only `stageActions.completion` runs automatically; status, e-mail, dashboard alert, and webhook actions stay manual). Reopening a phase bumps `completionRevision` and cancels any pending delayed completion update. `computeProgress` takes the higher of the phase-weight figure and the configured completion-percentage figure, and caps explicit completion percentages at `99` on non-`done` statuses.

