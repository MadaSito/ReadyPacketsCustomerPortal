# Storage Connections & SharePoint Order Sync Client Feature (`client/src/features/storage`)

Owner: SIEM maintainer (Increment 03, Package E)

## Routes & Console Navigation
- **Storage connections**: `/admin/storage` (`group: "Integrations"`, `order: 63`, `access: "admin"`, `capability: "storage.manage"`).
- **Add / Edit connection wizard**: `/admin/storage/new` and `/admin/storage/:publicId/edit` (`capability: "storage.manage"`).
- **SharePoint order sync**: `/admin/sharepoint-sync` (`group: "Integrations"`, `order: 64`, `access: "admin"`, `capability: "storage.manage"`). Uses sibling path `/admin/sharepoint-sync` (not `/admin/storage/sharepoint`) so `ConsoleShell` prefix active state highlights each entry independently.
- **Copy log**: `/admin/storage/copies` (`group: "Integrations"`, `order: 64.5`, `access: "admin"`, `capability: "storage.copies.read"`), supporting `?orderPublicId=<orderId>` scoping (portable ops maintainer).
- **Console order file sync tab (`OrderFileSyncTab`)**: `orderTabs` contribution at `key: "sync"`, `order: 60`, `access: "staff"` (recovery ops maintainer, Increment 04 Part B Package W / Decision B7). Dynamic `labelComponent` (`OrderFileSyncTabLabel`) renders `"SharePoint sync (n)"` when a SharePoint/OneDrive connection is assigned to `order_files` and `"File sync (n)"` otherwise; customers never see this tab.

## Consumed Server Procedures & Endpoints
- `trpc.storage.connections.{list,get,create,update,test}` (`server/modules/storage/router.ts`)
- `trpc.storage.assignments.{list,set}` (`order_files` up to 8, `backups` up to 8, `order_data` max 1)
- `trpc.storage.copies.{list,detail,connections,exportCsv,retry}` (`storage.copies.read`, retry gated on `backup.run`)
- `trpc.storage.copies.forOrder` (`orders.read_all`, staff/admin) and `trpc.storage.copies.retryOrderFile` (`files.manage`, staff/admin, no step-up)
- `trpc.integrations.admin.egress.{presets,setPreset}` (`server/modules/integrations/router.ts`)
- `trpc.sharepoint.admin.{discoverSite,listDrives,resolveOneDrive,listFolders}` (`server/modules/sharepoint/router.ts`)
- `trpc.sharepoint.admin.orderSync.{get,listLists,createList,update,test,backfill,resyncAll,status}` (`server/modules/sharepoint/router.ts`)
- Raw OAuth HTTP routes (`server/modules/storage/oauth/http.ts`):
  - `GET /api/storage/oauth/redirect-uri/:provider`
  - `POST /api/storage/oauth/start`
  - `POST /api/storage/oauth/disconnect`
  - `POST /api/storage/oauth/finish` (`{ attemptHandle }` parsed once from `?oauth=finish#oauth-attempt=<43-char-handle>` after pre-refreshing `GET /api/csrf`, with immediate `history.replaceState` URL cleanup).

## Increment 07: Microsoft 365 phase file sync

`/admin/storage/file-sync` is the destination approval and health page. The shared phase slot `PhaseFileSyncSlot` reads approved target labels and writes only into the host editor value. The workspace's existing File sync tab shows a separate managed transfer section when records exist. Administrator resync is an explicit dry run followed by a confirmation; unknown outcomes trigger inspection only.

## Folders in Microsoft 365 on the order page (`OrderFoldersSection.tsx`)

Owner: UI foundation maintainer. Increment 11 D4/D5, extended in increment 13 D5 with amendments A2 and A3.

- `OrderFoldersSection({ orderId, canManage, pollWindowMs? })` is the connected section. It reads `storage.orderFolders.forOrder` and runs `storage.orderFolders.ensureNow`. `OrderFoldersPanel` is presentational.
- Each destination row shows:
  - the name and kind;
  - "Used for" (`ROUTE_LABELS`: `order_files`, `phase_files`, and `order_folders` = "Order folders only: the folders are created here, no files are copied");
  - a state badge, the folder count, the reason (`FOLDER_REASON_TEXT`, including `PROVIDER_PATH_TOO_LONG`) and when it last changed.
- `templateBase: "missing"` shows `TEMPLATE_BASE_MISSING_TEXT`. On an `order_folders` row it shows `TEMPLATE_BASE_MISSING_ORDER_FOLDERS_TEXT` instead, because nothing is created there.
- `paths` (only for `storage.manage`; `null` for other staff, and then nothing is rendered) appear behind a "Show planned folders (n)" / "Hide planned folders" disclosure:
  - It is a real button with `aria-expanded` and `aria-controls`. Its accessible name ends with "for {destination}".
  - The open panel holds `PLANNED_FOLDERS_NOTE` and a list labelled "Planned folders for {destination}".
  - Paths are relative to the connection's folder and wrap anywhere.
  - The list carries `ph-no-capture` and `data-clarity-mask`. Paths are never logged.
