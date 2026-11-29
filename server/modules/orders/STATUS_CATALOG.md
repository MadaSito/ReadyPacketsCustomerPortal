# Order Status Catalogue (Increment 07 D2; Increment 10 D1)

Owner: `recovery_ops_engineer`
Paths:
- `shared/orderStatusCatalog.ts`
- `server/modules/orders/statusCatalogSchema.ts`
- `server/modules/orders/statusCatalog.ts`
- `server/modules/orders/statusCatalogRouter.ts`
- `server/modules/orders/statusCatalog.test.ts`
- `client/src/features/orders/pages/workflows/AdminWorkflowStatusesPage.tsx`
- `client/src/features/orders/statusCatalog.test.tsx`

## 1. Schema, Colour Palette & Domain Rules (`order_status_catalog`)

- Table `order_status_catalog` (`migrations/0007_increment_07.sql` + `migrations/0010_increment_10.sql`):
  - `id` (`bigint unsigned` PK), `public_id` (`char(26)` ULID, unique `order_status_catalog_public_id_uq`), `key` (`varchar(48)` lowercase snake_case, unique `order_status_catalog_key_uq`), `staff_label` (`varchar(60)` NFC plain text), `customer_label` (`varchar(60)` NFC plain text), `tone` (`neutral | info | success | warning | danger`), `color` (`varchar(16)` nullable; one of the 12 named palette colours or `NULL` for Automatic), `category` (`start | working | waiting | done | canceled`), `attention` (`none | staff_review | customer_response`), `position` (`int unsigned`), `retired` (`boolean`), `retired_at` (`timestamp(3)` nullable), `version` (`int unsigned` CAS), `created_at`, `updated_at`.
- **12-colour named palette (`ORDER_STATUS_COLORS`)**:
  - `slate`, `blue`, `indigo`, `purple`, `pink`, `red`, `orange`, `amber`, `lime`, `green`, `teal`, `brown` (`orderStatusColorSchema`, `ORDER_STATUS_COLOR_LABELS`).
  - Named palette only — arbitrary hex/CSS values are rejected on write (`orderStatusColorSchema` + `normalizeInputColor`) and defensively mapped to `null` on read (`parseOrderStatusColor`).
  - `null` / absent means **Automatic (from the tone)**. `tone` retains full ownership of icons, semantics, fallbacks, e-mail copy, and API `tone`.
  - **Resolution (`resolveStatusColor(stateColor, catalogColor)`)**: pinned workflow state `color` when set -> live catalogue `color` for that key -> `null` (derive from `tone`). Setting a colour on `/admin/workflows/statuses` applies immediately across every workflow format unless a workflow sets its own colour for that status.
- **Startup seed (`ensureSeeded`)**: Idempotently inserts the 10 standard workflow statuses plus legacy `submitted` (`color: null`) and any unseeded custom keys in published workflow versions without overwriting administrator edits.
- **Bidirectional cancel invariant (`validateStatusCancelCategoryRule`)**: A status key containing `cancel` must have category `canceled`, and a status in category `canceled` must contain `cancel` in its key.
- **Draft-aware retirement**: `retire` inspects open `order_workflow_drafts` inside the serializable transaction and refuses retirement with `CONFLICT:STATUS_USED_BY_DRAFT` while any open draft references `key` (`states`, `transitions`, `acceptanceGates`, `stages[].statusKeys`, `stages[].stageActions.setStatusKey`). Existing orders and published workflow versions keep working when a status is retired.
- **Backward compatibility**: `getManyInTx(keys, tx)` and `getOneInTx(key, tx)` resolve known keys from `order_status_catalog` and synthesize safe fallback entries (`fallbackStatusCatalogLookup(key)`) for legacy workflow keys not yet in the catalogue. Older workflow versions without phases retain their own snapshot labels while picking up catalogue colours when the version has not overridden `color`.

## 2. Service Ports (`OrdersModule.statusCatalog`) & Router (`trpc.orders.statusCatalog.*`)

- Service ports (`OrderStatusCatalogService`):
  - `ensureSeeded(tx?: DbOrTx): Promise<void>`
  - `list(options?: { includeRetired?: boolean; includeUsage?: boolean }, tx?: DbOrTx): Promise<StatusCatalogItem[]>`
  - `getOneInTx(key: string, tx?: DbOrTx): Promise<StatusCatalogLookup>`
  - `getManyInTx(keys: readonly string[], tx?: DbOrTx): Promise<Map<string, StatusCatalogLookup>>`
  - `attentionCounts(tx?: DbOrTx): Promise<{ staffReview: number; customerResponse: number }>`
  - `create`, `update` (`color?: OrderStatusColor | null`; `undefined` on `update` preserves existing colour, `null` resets to Automatic), `reorder`, `retire`, `restore`
- tRPC procedures (`server/modules/orders/statusCatalogRouter.ts`):
  - `orders.statusCatalog.list` (`staffProcedure` + `requireCapability("orders.read_all")` before `.input()`)
  - `orders.statusCatalog.attentionCounts` (`staffProcedure` + `requireCapability("orders.read_all")`)
  - `orders.statusCatalog.create` (`adminProcedure` + `requireCapability("orders.statuses.manage")` before `.input()`, step-up required)
  - `orders.statusCatalog.update` (`adminProcedure` + `requireCapability("orders.statuses.manage")` before `.input()`, step-up required, `expectedVersion` CAS)
  - `orders.statusCatalog.reorder` (`adminProcedure` + `requireCapability("orders.statuses.manage")` before `.input()`, step-up required)
  - `orders.statusCatalog.retire` (`adminProcedure` + `requireCapability("orders.statuses.manage")` before `.input()`, step-up required)
  - `orders.statusCatalog.restore` (`adminProcedure` + `requireCapability("orders.statuses.manage")` before `.input()`, step-up required)

## 3. Audit Events

- `order.status_catalog.created` and `order.status_catalog.updated` include `color` (`OrderStatusColor` or `"none"` when `null`) alongside `status_key`, `status_category`, `status_tone`, `status_attention`, and `version` (withholding display labels).
- `order.status_catalog.reordered`, `order.status_catalog.retired`, `order.status_catalog.restored` (`category: "admin"`, `resource.type: "order_status_catalog"`).

## 4. Console UI & Accessibility

- `/admin/workflows/statuses` (`AdminWorkflowStatusesPage`): plain-words page intro explaining what changes immediately (badge colours across every workflow; labels on workflows with phases) versus what needs a new published version (labels on older workflows without phases).
- Add and Edit dialogs include **Badge colour** (`StatusColorPicker` from `@/ui`, 13 options: **Automatic (from the tone)** + 12 named colours, roving focus, live badge preview) beneath **Badge tone**.
- Designed and tested against WCAG 2.2 AA in light and dark themes (`pageA11y` + `expectNoAxeViolations`), with explicit tone icons and text labels on every status badge and zero browser storage APIs.
