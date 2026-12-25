# Increment 19 contract — "Open SharePoint folder" link on the admin order page

Source: owner request relayed by the lead (2026-12-10 20:06 EST), verbatim: "add a feature that will add the link button to the order sharepoint sync folder on the admin portal so the admin can easily find the sharepoint files". The lead's guard rails are binding unless contradicted below. Investigated against main 8b922a92. Synthetic examples only (Zeus Greene, RPCUS-ZEUGREE-A1B2C3D4, RP-C3D4-ZEUGRE-ICEQUE-001, contoso.sharepoint.com).

Owners: design and server — identity maintainer (storage paths); UI — client maintainer; SIEM catalogue — observability maintainer; design review — security reviewer. No feature code before the design verdict has no open High or Medium.

## A. What exists today (code facts)

- **Sync tab gating.** `OrderFileSyncTab` is registered `access: "staff"` and also checks `area === "console"` and `orders.read_all` (client/src/features/storage/OrderFileSyncTab.tsx:1-15, :331). Its file actions (`storage.copies.liveFiles`, `copyNow`, `retryOrderFile`) need `files.manage` (server/modules/storage/router.ts:57-64). The "Folders in Microsoft 365" section reads `storage.orderFolders.forOrder` (`staffProcedure` + `orders.read_all`, router.ts:25-26). Its authorisation (server/modules/storage/orderFolders.ts `authorize`) requires a full session, role admin or staff, the capability, a live session re-check (`identity.sessions.assertCurrent`) and `orders.assertCanReadOrder`. That check applies the central trash gate, so a trashed or purged order does not exist for any principal (server/modules/orders/policy.ts:56).
- **Staff hold both capabilities.** Both `orders.read_all` and `files.manage` are in `STAFF_CAPABILITIES` (shared/capabilities.ts). Customers hold only `orders.create`.
- **Where an order's folders are.** One resolver (server/modules/storage/index.ts:198-330, passed to `createOrderFolders`) already computes, per Microsoft 365 connection and route, the folder paths for an order. Each path is relative to the connection's configured **Root folder** (`config.rootFolderPath`). The routes:
  - `order_files` (Route A, connection assigned to **Order files**). The order's own folder is the workflow storage folder's part before `{phase}` (`orderFolderBaseOf`), only when it contains `{order_ref}` and the reference survives sanitising (`routeAOrderAnchorOk`). Otherwise there is no per-order folder (`templateBase: "missing"`). This applies to every workflow format; formats 1 and 2 also copy here.
  - `phase_files` (Route B, phase file sync, format 3 only). The order's folder is the frozen root `segments` (`legacy_name`: `[CustomerName-ID, OrderNumber]`; `customer_id`: the anchor, by default `customers/<ID>/orders/<ref>`). It exists only once a root row is frozen.
  - `order_folders` (folder-only libraries ticked under **Where folders are created**). The order's folder is `extraRoot`, the same anchor as Route A.
- **Folder ledger.** `storage_order_folder_sets` keeps, per order and connection, `state` (`pending` | `created` | `failed` | `blocked`) and a reason. **Create folders now** (`orderFolders.ensureNow`, `files.manage`) always re-queues and only creates missing folders.
- **Graph access.** The Graph drive adapter (server/modules/storage/adapters/graphDrive.ts) talks to Graph only through the integrations Graph port (pinned egress, application credentials, `Sites.Selected` on the site). It already has a by-path lookup (`itemByPath`, `$select` id/name/folder/remoteItem/package/parentReference) and a location check (`checkedFolderAt` / `parentIs`: the item's `parentReference.driveId` equals `config.driveId` and its parent path equals the expected path). It reads the drive's own `webUrl` (`describeDrive`, `$select=id,webUrl`). The tenant lineage helper `sharePointTenantOf` (adapters/graphDriveUrls.ts) accepts only `<t>.sharepoint.com` and `<t>-my.sharepoint.com`. A 429 maps to `StorageAdapterError("RATE_LIMITED", retryable, retryAfterSeconds)` (graphDriveErrors.ts `fromStatus`), and a 404 or 410 to `DESTINATION_NOT_FOUND`.
- **Cache headers.** Every `/api` response, including `/api/trpc`, already gets `Cache-Control: no-store` centrally (server/http/app.ts:236-240 → server/security/headers.ts:73; test tests/http/app.test.ts:217).
- **Rate limits.** tRPC budgets are per session. `expensive` is 30 per 60 s by default (server/security/rateLimiter.ts:51; trpc.ts `rateLimited`).
- **Nothing stores a web address today.** No column holds a `webUrl`.

## B. Scope

R1. Console only. Disclosure (DL4): the address contains the customer ID, and for `legacy_name` roots the customer's display name. Once opened it stays in the staff member's browser history and in Microsoft 365's own access logs. `rel` and `referrerPolicy` keep the portal's address from Microsoft 365. The admin guide says: "The folder address shows the customer ID, or for older orders the customer's name. It stays in your browser history." No code change.

R1a. The feature adds "Open SharePoint folder" to the admin and staff order page (order header and the order's SharePoint sync tab). Nothing is added to customer pages, customer tabs, customer payloads, e-mails, notifications, the public API, webhooks, portable export, logs or the audit log.

R2. Folder link only. A per-file "Open in SharePoint" is NOT built in this increment (see R22 for its cost). No sharing links: the server never calls `createLink`, `invite`, `permissions` or any write endpoint, and no Microsoft 365 permission changes. The link works only for people who already have their own Microsoft 365 access to that library.

R3. No change to sync, copy, folder provisioning or folder names. No migration: the address is resolved live on each request and never stored (R9).

## C. Server

R4. **List query (no Graph).** `storage.orderFolders.links` (query), input `{ orderPublicId }`. Authorisation is the same as the sync tab's file actions: full session, admin or staff, `orders.read_all` AND `files.manage`, live session re-check, and `orders.assertCanReadOrder` (trash gate included). It is the same `authorize(..., write=false)` path as `forOrder` with the extra capability. It returns `{ items: FolderLinkTarget[] }`, with no address and no path:

```ts
interface FolderLinkTarget {
  targetId: string;            // opaque: `${connectionPublicId}:${route}`; re-derived and re-checked by the server on use
  connectionName: string;      // the admin-facing connection name (already shown on the sync tab)
  kind: "sharepoint" | "onedrive";
  route: "order_files" | "phase_files" | "order_folders";
  primary: boolean;            // exactly one item is primary when the list is non-empty
  available: boolean;
  reasonCode: FolderLinkReason | null;  // set when available is false
}
```

It uses the existing resolver with `freeze = false`, so no root row and no folder is created by asking. It makes no Graph call, so the header can use it on page load. It is rate limited `api`. Customers and other roles get the uniform forbidden or not-found answers that `forOrder` gives today.

R5. **Issue mutation (one Graph lookup).** `storage.orderFolders.openLink` (mutation, POST, CSRF through the existing middleware, rate limit `expensive`), input `{ orderPublicId, targetId }`. It re-runs R4's authorisation and re-derives the target from the server's own resolver; `targetId` only selects among the server-derived targets, and a `targetId` not in the current list gets `STORAGE_FOLDER_LINK_UNAVAILABLE`. No path, host or address is ever accepted from input. It returns `{ url: string }` on success. A mutation is used, not a query, so the address is never put in a GET URL, browser history or a query cache, and so it can be audited.

R6. **Which folder.** For the selected target the folder is:
- `order_files` and `order_folders`: the order anchor (`orderFolderBaseOf(template)` expanded with the order's values);
- `phase_files`: the frozen root's `segments`, whether `legacy_name` or `customer_id`.

It is always prefixed by the connection's configured **Root folder**. The phase folders below the anchor are not linked: the order folder shows them. If one connection is both Route A and Route B for an order with different anchors (the `{order_name}` two-trees case, increment 18 `orderNameAnchorFallback`), the list has two items for that connection, one per route. Note (as built, 0e69d808): the folder ledger and `forOrder` keep one row per connection, whose `route` is `order_files`. The client therefore shows the extra `phase_files` item under that same row, matching on `targetId`.

R7. **Order of the list and primary.**
1. `order_files` first, then `phase_files`, then `order_folders`.
2. Within a route, by connection name, then public ID.
3. The primary item is the first `order_files` or `phase_files` item with `available: true`. If none is available, it is the first `order_files` or `phase_files` item. `order_folders` items are never primary (lead decision H4). If the list holds only `order_folders` items, none is primary and the header shows nothing.

At most 16 items: 8 order-file assignments + 5 folder-only libraries + phase targets, deduplicated by connection, route and anchor. Folder-only libraries are listed and labelled; files are not copied there.

R8. **Graph lookup.** A new adapter method, `folderWebUrl(segments, signal)`, exists on the Graph drive adapter only. It is optional on `StorageAdapter`, so other kinds have none and get `STORAGE_FOLDER_LINK_UNSUPPORTED`. It makes two read-only GETs through the existing pinned-egress port:
- `GET /drives/{driveId}` `$select=id,webUrl` (the drive's own address);
- `GET /drives/{driveId}/root:/{root + segments}:` `$select=id,name,webUrl,folder,remoteItem,package,parentReference`.

The item must be an ordinary folder (no `remoteItem`, no `package`) at the expected location (`checkedFolderAt` on the full path, so a shortcut or a same-named file is refused). A 10-second deadline applies. No retries inside the request.

R9. **Address validation (all must pass, else refuse).** The `webUrl` is parsed with `URL`.
- Scheme `https:`; no username or password; port empty or 443; no fragment; no query string; at most 2,048 characters.
- Host: the item host equals the drive `webUrl` host exactly (lower-cased).
- Tenant lineage for that host: `sharePointTenantOf(host)` is not null.
  - SharePoint: the host is `<t>.sharepoint.com`, and when the connection has a `siteUrl`, equals that site's host.
  - OneDrive: the host is `<t>-my.sharepoint.com`.
- Path (DL1): compare on `URL.pathname`, which WHATWG has already normalised, segment by segment.
  - Split both the drive and the item pathname on `/`.
  - The item's segments must begin with all of the drive's segments, compared case-insensitively after `decodeURIComponent`, and have at least one more.
  - Refuse the address if any item segment contains `%2F`, `%5C` (either case), a backslash, or an encoded control character (`%00`–`%1F`, `%7F`), or decodes to `.`, `..` or an empty string.
  - A `decodeURIComponent` throw is a refusal.

The server returns the `URL.href` it validated, never a string it built or concatenated. It is not stored, not cached and not logged. A failure gives `STORAGE_FOLDER_LINK_ADDRESS_REFUSED`.

R10. **Reasons (staff-visible, fixed text, no path).** `FolderLinkReason`:

| Code | When | Where decided |
| --- | --- | --- |
| `STORAGE_FOLDER_LINK_NO_DESTINATION` | no enabled SharePoint or OneDrive connection applies to the order | R4 (empty list) |
| `STORAGE_FOLDER_LINK_NO_ORDER_FOLDER` | workflow storage folder has no `{order_ref}` before `{phase}` (route A or folder-only) | R4 |
| `STORAGE_FOLDER_LINK_NOT_CREATED` | ledger state not `created`, or Route B root not frozen yet | R4 |
| `STORAGE_FOLDER_LINK_NO_PATH` | no path can be built (erased customer, customer ID not folder-safe, owner not active) | R4 |
| `STORAGE_FOLDER_LINK_NOT_FOUND` | Graph 404/410, or the item is not an ordinary folder at the expected place | R5 |
| `STORAGE_FOLDER_LINK_DENIED` | Graph 401/403 | R5 |
| `STORAGE_FOLDER_LINK_BUSY` | Graph 429, or cool-down active (R11) | R5 |
| `STORAGE_FOLDER_LINK_UNAVAILABLE` | Graph unavailable, timeout, egress denied, target no longer in the list | R5 |
| `STORAGE_FOLDER_LINK_ADDRESS_REFUSED` | R9 failed | R5 |
| `STORAGE_FOLDER_LINK_UNSUPPORTED` | connection kind has no `folderWebUrl` | R4 |

R5 refusals are `DomainError`s with the code and the R25 text, and `retryAfterSeconds` for BUSY. They never carry provider bodies, addresses or names.

R11. **Throttling.**
- (DL3) Before any Graph call, `openLink` consumes a durable, restart-safe per-user budget from the database-backed limiter: `rateLimiter.consume("expensive", "storage-folder-link:u:<userId>")`, so 30 per 60 s per user across all sessions (the `expensive` defaults, server/security/rateLimiter.ts:51). This is on top of the per-session tRPC budget.
- It also takes a token from an in-process per-connection bucket, 30 per minute, refilled continuously. An empty bucket answers BUSY with the seconds until the next token, and no Graph call is made. Both limits protect the app registration's Graph budget that file sync shares.
- On a Graph 429 or 503 the server keeps an in-memory cool-down per connection: Retry-After seconds, default 30 s, clamped to 5–300 s. Until it ends, `openLink` for that connection answers BUSY with the remaining seconds and makes no Graph call. There is no automatic retry, client or server, and the client disables the button until the time has passed. This sits on top of the per-session `expensive` budget. The cool-down is per process; the supported install is single-node.

R12. **404 does not mutate.** A NOT_FOUND result changes no ledger row and queues nothing. The UI offers **Create folders now** to users with `files.manage`; it creates a new, empty folder at the planned place and moves nothing.

R13. **Trash and purge.** A trashed or purged order is not found (trash gate). Nothing is stored, so nothing needs purging.

## D. Audit and logging

R14. Every `openLink` call records `storage.order_folder.link_issued` (category `integration`, action `open_folder_link`):
- outcome `completed` or `failed`;
- resource `{ type: "order", publicId }`;
- actor role and user ID;
- correlation ID;
- attributes `route`, `library_kind` (`sharepoint` | `onedrive`), and `reason_code` on failure.

It records no address, path, folder name, site, library, connection name or customer ID. Authorisation denials keep the existing `authz.access.denied`. The list query (R4) is not audited, the same as `forOrder`.

R15. The SIEM catalogue entry is added by observability maintainer with exactly these safe attributes. The application log writes only the reason code and correlation ID on failure.

R16. No new `Cache-Control` code: the central `/api` no-store (A) covers both procedures. The server test asserts it on the mutation response.

## E. Client (client maintainer; placement confirmed in its audit)

R17. **Header.** In `OrderDetailView`, only when `consoleArea`, a secondary action goes in `PageHeader.actions` for the primary target only (lead decision H3).
- Rendered only when `links` returns a primary item.
- With no primary item (no Microsoft 365 destination, folder-only libraries only, or no permission) nothing is rendered.
- When more than one target exists, the header stays primary-only and shows the link "See all folders on the SharePoint sync tab".
- When the primary item is not available: a real disabled `<Button aria-describedby>` with the visible reason (R25) next to it, and a link "See SharePoint sync" to the tab.

R18. **Sync tab.**
- The section `actions` of `OrderFileSyncTab` gets the same primary action, next to **Open Copy log**.
- Each `FolderRow` in `OrderFoldersSection` gets its own "Find SharePoint folder" control and link for its target, so orders with several libraries are covered.
- The tab lists all targets: primary first, then the others in R7 order. Folder-only libraries (`order_folders`) appear only here, after the primary, labelled as folder-only (lead decision H4).
- Labels name the library: the connection name, and "folders only" for `order_folders`.

R19. **Two-step open (popup-safe, exact address), made to feel like one action (lead decision H2).**
1. The first control is a button "Find SharePoint folder" ("Find OneDrive folder" for OneDrive). It calls `openLink` and shows a busy state ("Finding folder…", `aria-busy`).
2. On success the button is replaced in place by a real anchor `<a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">` with the visible text "Open SharePoint folder" and focus moved to it. The polite live region announces "Folder link ready". On failure the button stays, with the reason (R25) as visible text and in the live region.
3. The user activates the anchor to open the folder.
4. **Lifetime.** The anchor reverts to the button after 5 minutes, when the user leaves the page or the order changes, and on unmount.

The client opens exactly the returned address. It re-checks `new URL(url).protocol === "https:"` before rendering and renders nothing otherwise. It never calls `window.open` after an `await`, because Safari and others block that. The address lives in component state only (DL2). `openLink` is called through the vanilla tRPC client (`client.storage.orderFolders.openLink.mutate`), not `useMutation`, so neither the MutationCache nor the QueryCache ever holds the address. A client test asserts both caches hold no address after success. It is is cleared on unmount, on order change and after 5 minutes, and is never logged or sent to analytics. The element is masked for PostHog and Clarity, as for folder names (increment 13).

R20. **Isolation.** No customer-area component, customer tab, wizard or customer route imports or queries these procedures (client tests assert no call in the customer area).

R21. **Accessibility and layout.**
- Accessible names keep the visible label first (WCAG 2.5.3) and add the library in visually hidden text, for example "Find SharePoint folder for Contoso Orders".
- The anchor reads "Open SharePoint folder" plus the visually hidden text " for {connection name} (opens in a new tab)". Its `ExternalLink` icon is `aria-hidden`.
- The anchor and the live region are masked for analytics with `className="ph-no-capture"` and `data-clarity-mask="true"`, as at OrderFoldersSection.tsx:305.
- Disabled reasons are visible text tied by `aria-describedby`, never tooltip-only.
- A polite live region announces the fixed text "Folder link ready".
- `connectionName` is admin-defined and rendered strictly as text.
- Minimum target height 44 px, 0 axe violations, no horizontal overflow at 320 and 1280.

## F. Not built, and costs

R22. Per-file "Open in SharePoint" on sync-tab rows is deferred. Cost:
- one Graph GET per file (`/items/{remoteId}` `$select=webUrl,parentReference`) under the same validation, plus a location check against the stored encrypted target path;
- `files.manage` authorisation per copy row;
- audit per issue;
- a UI element per row.

The data exists (encrypted `remoteId` and target path in `storage_managed_file_copies` and Route A copies), so no migration is needed. It is moderate: about one more day. Default: folder link only.

R23. Dropbox, Google Drive and object stores are out of scope (R10 `UNSUPPORTED`; not listed by R4 because the resolver only covers Microsoft 365).

## G. Tests (fake Graph only, synthetic data)

R24. Server (storage):
- **Authorisation:** customer, missing capability, pending MFA step and a trashed order are all refused.
- **List:**
  - no destination gives an empty list;
  - route A ok and `templateBase` missing;
  - Route B with a `legacy_name` root and a `customer_id` root, and with no root yet;
  - a folder-only library;
  - two trees on one connection;
  - OneDrive;
  - primary ordering;
  - the list query makes no Graph call.
- **Issue:**
  - success returns the fake folder's `webUrl`;
  - 404, a shortcut (`remoteItem`) and a same-named file give NOT_FOUND;
  - 403 gives DENIED;
  - 429 with Retry-After gives BUSY, and a second call within the window makes no Graph call;
  - wrong host, `http:`, userinfo, fragment, query, a path outside the drive and an over-long address all give ADDRESS_REFUSED;
  - an unknown `targetId`.
- **Address refusal (DL1):** encoded separator `%2F` / `%5C`, backslash, `%00`-style control character, `.`/`..` segment, empty segment, a malformed percent-encoding, and a path whose segments only share a string prefix with the drive (`/Shared Documents2/...`).
- **Budgets (DL3):** the per-user durable budget refusal, an empty per-connection bucket answering BUSY with no Graph call, and a 503 with Retry-After starting the cool-down.
- **Logs:** the captured logger output for a successful and a failed `openLink` contains neither the drive path nor the webUrl.
- **Guarantees:**
  - no write, `createLink` or `invite` calls in the fake Graph log;
  - the audit event's attributes are exact and contain no address;
  - `Cache-Control: no-store` on the mutation response.

Client (client maintainer): the two-step flow, the https guard, disabled reason, focus, live region, customer-area isolation, axe, 320 px.

## H. Decisions (lead, 2026-12-10 20:11 EST; owner informed, owner may change)

1. **Capability.** As proposed in R4: admin or staff with `orders.read_all` + `files.manage`, live session re-check, `assertCanReadOrder`. No new capability, and no step-up unless the security review argues for one.
2. **Two-step open.** Accepted, made to feel like one action (R19): "Find SharePoint folder" is replaced in place by the real link "Open SharePoint folder (opens in a new tab)", with focus moved to it. The link lives 5 minutes, or until the user leaves the page. It is never persisted, never in a URL and never in the query cache.
3. **Header.** Primary target only. When more than one target exists, the header stays primary-only and the sync tab lists all (R17, R18).
4. **Folder-only libraries.** Listed on the sync tab only, labelled as folder-only, after the primary. Never primary (R7).
5. **Per-file links.** Deferred; R22 stays as the write-up.

## I. What cannot be verified without real Microsoft 365

- The real `webUrl` format for folders in SharePoint document libraries and OneDrive, including sovereign clouds (`sharepoint.us`, `sharepoint.cn`), which the current lineage helper does not accept (such tenants get ADDRESS_REFUSED).
- Whether Graph returns a `webUrl` with a query string for some libraries (R9 refuses it).
- That `Sites.Selected` read access returns `webUrl` for folders.
- Throttling behaviour and Retry-After values.
- That opening the address shows the folder to a person with library access, and an access-denied page to others.
- Safari, iOS, Android and screen-reader behaviour of the new-tab link.

These go to "not verified" in the increment 19 verification record (R25 of increment 18 applies: lead-verified, engineer-reported and not verified, kept separate).

## J. UI strings (proposed; client maintainer confirms placement)

R25. Strings:

| Place | Text |
| --- | --- |
| First control (header, tab, each row) | Find SharePoint folder (OneDrive: Find OneDrive folder) |
| First control accessible name | Find SharePoint folder for {connection name} |
| Busy state | Finding folder… |
| Link after fetch (visible) | Open SharePoint folder (OneDrive: Open OneDrive folder) |
| Link hidden suffix | for {connection name} (opens in a new tab) |
| Folder-only label | {connection name} (folders only) |
| Live region | Folder link ready |
| Access note (on the sync tab under the control; in the header only once the link is ready, `max-w-xs text-xs`) | Opens in Microsoft 365. You need your own access to this library; the portal does not share it. |
| Link to tab when several (header only) | See all folders on the SharePoint sync tab |
| NO_ORDER_FOLDER | This workflow's storage folder has no folder for each order, so there is no order folder to open. |
| NOT_CREATED | The order's folder hasn't been created in Microsoft 365 yet. |
| NO_PATH | No folder can be built for this order. In the header add: See the SharePoint sync tab. |
| NOT_FOUND | The folder wasn't found in Microsoft 365. It may have been moved, renamed or deleted there. Create folders now makes a new, empty folder; nothing is moved. In the header, followed by the link "See SharePoint sync". |
| DENIED | The portal's Microsoft 365 connection can no longer read this library. Ask an administrator to check Storage connections. |
| BUSY | Microsoft 365 is busy. Try again in {n} seconds. (n = 1: Try again in 1 second.) |
| UNAVAILABLE | Microsoft 365 couldn't be reached. Try again later. |
| ADDRESS_REFUSED | Microsoft 365 returned an address the portal doesn't trust, so it isn't shown. Ask an administrator to check Storage connections. |
| UNSUPPORTED | This storage connection has no folder link. |

The admin guide gets a section "Open SharePoint folder (increment 19)", with the DL4 disclosure sentence, and storage API.md documents both procedures.

## K. Security design review

Security reviewer, design review of 3ae9f34f: no High, no Medium. Lows DL1–DL4 are folded in above (R9 path rule, R19 caches, R11 budgets, R1 disclosure). Advisories are folded in at R24 (logs), R19 and R21 (masking, `connectionName` as text). Step-up: not warranted, per the reviewer (H1).
