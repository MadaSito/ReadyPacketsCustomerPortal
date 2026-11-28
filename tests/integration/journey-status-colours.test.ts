import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { orders } from "../../server/modules/orders/schema.js";
import { isPlatformSettingsStore } from "../../server/modules/platform/settingsStore.js";
import {
  Browser, bootstrapAdmin, createSystem, registerCustomer, seedProduct, stepUp,
  type ReadyAdmin, type ReadyCustomer, type System,
} from "./harness.js";

const catalogue = "orders.statusCatalog";
const workflows = "orders.admin.workflows";
const drafts = `${workflows}.drafts`;
const transfer = `${workflows}.transfer`;
const key = "synthetic_colour_review";
const workflowKey = "synthetic_coloured_workflow";
const labels = { staffLabel: "Colour proof in review", customerLabel: "Your packet is in review" };
const semantics = { tone: "warning", category: "working", attention: "none" } as const;
type Colour = "indigo" | "teal" | "pink" | "lime" | null;
type CatalogStatus = typeof labels & typeof semantics & { key: string; retired: boolean; version: number; color: Colour; position: number };
type StatusView = { publicId: string; version: number; statusKey: string; statusLabel: string; statusTone: string; statusColor: Colour; history?: { toStatus: string }[] };
type DraftView = { definition: { states: { key: string; color?: Colour }[] } };

let sys: System;
let admin: ReadyAdmin;
let customer: ReadyCustomer;
let productPublicId: string;

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "status.admin@example.test");
  customer = await registerCustomer(sys, "status.customer@example.test", "Synthetic Customer");
  productPublicId = await seedProduct(admin);
  const { settings } = sys.container.services;
  if (!isPlatformSettingsStore(settings)) throw new Error("Expected the assembled settings store");
  await settings.set("orders.workflow_rules.enabled", true);
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
}, 120_000);

afterAll(async () => sys?.close());

function definition(format: 1 | 2 | 3, color?: Colour) {
  const statusPhase = format === 2 ? { phase: "review" } : {};
  const edge = (from: string, to: string) => ({ from, to, allowedBy: ["admin", "staff"], notifyCustomer: false, requiresNote: false });
  const values = {
    states: [
      { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", tone: "info", ...statusPhase },
      { key, label: labels.staffLabel, customerLabel: labels.customerLabel, kind: "active", tone: semantics.tone, ...statusPhase,
        ...(color === undefined ? {} : { color }) },
      { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
      { key: "canceled", label: "Canceled", customerLabel: "Canceled", kind: "terminal", tone: "neutral" },
    ],
    transitions: [edge("submitted", key), edge(key, "completed"), edge("submitted", "canceled")],
  };
  if (format === 3) {
    return { ...values, stages: [{
      key: "review", customerLabel: "Review", staffLabel: "Review", statusKeys: ["submitted", key], actions: {},
      folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" },
      fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
    }] };
  }
  if (format === 2) return { ...values, phases: [{ key: "review", label: "Review" }] };
  return values;
}

async function savedDraft(flowKey: string, value: ReturnType<typeof definition>) {
  const name = `Synthetic ${flowKey}`;
  const { publicId: draftId } = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${drafts}.create`, { from: "blank", workflowKey: flowKey, name }));
  const saved = Browser.ok(await admin.browser.mutate<{ rowVersion: number; publishable: boolean; issues: unknown[] }>(`${drafts}.save`, {
    draftId, expectedVersion: 1, name, definition: value,
  }));
  expect(saved, JSON.stringify(saved.issues)).toMatchObject({ publishable: true });
  return { draftId, expectedVersion: saved.rowVersion };
}

async function publish(flowKey: string, value: ReturnType<typeof definition>) {
  return Browser.ok(await admin.browser.mutate<{ workflowPublicId: string; versionNumber: number }>(`${drafts}.publish`, {
    ...await savedDraft(flowKey, value), makeDefault: true,
  }));
}

async function createOrder(label: string) {
  return Browser.ok(await customer.browser.mutate<{ publicId: string }>("orders.create", {
    items: [{ productPublicId, quantity: 1 }], projectName: `Synthetic colour proof ${label}`, idempotencyKey: `status-colour-proof-${label}`,
  }));
}

async function moveIntoStatus(orderId: string) {
  const { version } = Browser.ok(await admin.browser.query<StatusView>("orders.admin.get", { orderId }));
  Browser.ok(await admin.browser.mutate("orders.transition", { orderId, expectedVersion: version, toStatus: key }));
}

async function pinnedVersion(orderId: string) {
  const [row] = await sys.t.db.select({ id: orders.workflowVersionId }).from(orders).where(eq(orders.publicId, orderId));
  expect(row?.id).toEqual(expect.any(Number));
  return row!.id;
}

async function expectStatus(orderId: string, color: Colour) {
  const expected = { publicId: orderId, statusKey: key, statusTone: semantics.tone, statusColor: color };
  const owner = Browser.ok(await customer.browser.query<StatusView>("orders.get", { orderId }));
  const staff = Browser.ok(await admin.browser.query<StatusView>("orders.admin.get", { orderId }));
  const owners = Browser.ok(await customer.browser.query<{ items: StatusView[] }>("orders.list", { limit: 50 }));
  const staffList = Browser.ok(await admin.browser.query<{ items: StatusView[] }>("orders.admin.list", { status: key, limit: 50 }));
  const customerStatus = { ...expected, statusLabel: labels.customerLabel };
  const staffStatus = { ...expected, statusLabel: labels.staffLabel };
  // Report all affected read surfaces even if one projection is missing the colour; this still fails the test.
  expect.soft({
    customerDetail: owner,
    staffDetail: staff,
    customerHistory: owner.history?.find((item) => item.toStatus === key),
    staffHistory: staff.history?.find((item) => item.toStatus === key),
    customerList: owners.items.find((item) => item.publicId === orderId),
    staffList: staffList.items.find((item) => item.publicId === orderId),
  }).toMatchObject({
    customerDetail: customerStatus, staffDetail: staffStatus,
    customerHistory: { toLabel: labels.customerLabel, toColor: color, toTone: semantics.tone },
    staffHistory: { toLabel: labels.staffLabel, toColor: color, toTone: semantics.tone },
    customerList: customerStatus, staffList: staffStatus,
  });
}

it("carries a status colour through catalogue, workflow, customer and console views, retirement, transfer and every format", async () => {
  const readCatalogue = (includeRetired = false) =>
    admin.browser.query<CatalogStatus[]>(`${catalogue}.list`, { includeRetired }).then(Browser.ok);
  const updateColour = async (color: Colour) => {
    const status = (await readCatalogue()).find((row) => row.key === key)!;
    const response = await admin.browser.mutate<CatalogStatus>(`${catalogue}.update`, {
      key, expectedVersion: status.version, ...labels, ...semantics, color,
    });
    const updated = Browser.ok(response);
    expect((await sys.audit({ requestId: response.requestId, eventName: "order.status_catalog.updated" }))[0]?.attributes)
      .toMatchObject({ color: color ?? "none" });
    return updated;
  };
  const invalid = await admin.browser.mutate(`${catalogue}.create`, {
    key: "synthetic_invalid_colour", ...labels, ...semantics, color: "#050505",
  });
  expect(invalid.status).toBe(400);
  expect((await readCatalogue()).some((row) => row.key === "synthetic_invalid_colour")).toBe(false);
  const create = await admin.browser.mutate<CatalogStatus>(`${catalogue}.create`, {
    key, staffLabel: "Before colour proof", customerLabel: "Before review", ...semantics, color: "indigo",
  });
  expect(Browser.ok(create)).toMatchObject({ key, color: "indigo" });
  expect((await sys.audit({ requestId: create.requestId, eventName: "order.status_catalog.created" }))[0]?.attributes).toMatchObject({ color: "indigo" });
  expect(await updateColour("teal")).toMatchObject({ ...labels, color: "teal" });

  const before = (await readCatalogue()).map((row) => row.key);
  const after = [key, ...before.filter((statusKey) => statusKey !== key)];
  expect(after).not.toEqual(before);
  Browser.ok(await admin.browser.mutate(`${catalogue}.reorder`, { orderedKeys: after }));
  expect((await readCatalogue()).map((row) => row.key)).toEqual(after);

  const published = await publish(workflowKey, definition(3, "pink"));
  const { versions } = Browser.ok(await admin.browser.query<{ versions: { publicId: string; isCurrent: boolean }[] }>(`${workflows}.versions`, {
    workflowId: published.workflowPublicId,
  }));
  const versionId = versions.find((row) => row.isCurrent)!.publicId;
  const version = Browser.ok(await admin.browser.query<DraftView>(`${workflows}.version`, { versionId }));
  expect(version.definition.states.find((state) => state.key === key)).toMatchObject({ color: "pink" });
  const { publicId: orderId } = await createOrder("explicit");
  const { publicId: unfilteredOrderId } = await createOrder("initial");
  await moveIntoStatus(orderId);
  await expectStatus(orderId, "pink");
  const filtered = Browser.ok(await admin.browser.query<{ items: StatusView[] }>("orders.admin.list", { status: key, limit: 50 }));
  expect(filtered.items.map((item) => item.publicId)).not.toContain(unfilteredOrderId);

  const retirementDraft = await savedDraft("synthetic_retirement_draft", definition(1));
  const retire = async () => admin.browser.mutate<CatalogStatus>(`${catalogue}.retire`, {
    key, expectedVersion: (await readCatalogue()).find((row) => row.key === key)!.version,
  });
  const refused = await retire();
  expect(refused.status).toBe(409);
  expect(refused.error?.safe.reasonCode).toBe("STATUS_USED_BY_DRAFT");
  expect((await readCatalogue()).find((row) => row.key === key)?.retired).toBe(false);
  Browser.ok(await admin.browser.mutate(`${drafts}.discard`, retirementDraft));
  const retired = Browser.ok(await retire());
  expect(retired.retired).toBe(true);
  expect((await readCatalogue()).some((row) => row.key === key)).toBe(false);
  expect((await readCatalogue(true)).find((row) => row.key === key)).toMatchObject({ retired: true, color: "teal" });
  await expectStatus(orderId, "pink");
  expect(Browser.ok(await admin.browser.mutate<CatalogStatus>(`${catalogue}.restore`, { key, expectedVersion: retired.version })))
    .toMatchObject({ retired: false, color: "teal" });

  Browser.ok(await admin.browser.mutate(`${transfer}.setEnabled`, { enabled: true }));
  const { packageText } = Browser.ok(await admin.browser.mutate<{ packageText: string }>(`${transfer}.export`, { selection: { workflowKeys: [workflowKey] } }));
  expect(JSON.parse(packageText)).toMatchObject({
    formatVersion: 4, workflows: [{ key: workflowKey, definition: { states: expect.arrayContaining([expect.objectContaining({ key, color: "pink" })]) } }],
  });
  Browser.ok(await admin.browser.mutate(`${transfer}.preview`, { packageText }));
  const { results } = Browser.ok(await admin.browser.mutate<{ results: { draftPublicId: string | null }[] }>(`${transfer}.applyImport`, {
    packageText, idempotencyKey: "status-colour-workflow-restore", decisions: [{ key: workflowKey, action: "draft" }], policyMappings: [],
  }));
  const imported = Browser.ok(await admin.browser.query<DraftView>(`${drafts}.get`, { draftId: results[0]!.draftPublicId }));
  expect(imported.definition.states.find((state) => state.key === key)).toMatchObject({ color: "pink" });

  const inheritedOrders: { format: number; publicId: string; versionId: number }[] = [];
  for (const format of [1, 2, 3] as const) {
    await publish(`synthetic_inherited_format_${format}`, definition(format));
    const { publicId } = await createOrder(`format-${format}`);
    await moveIntoStatus(publicId);
    const workspace = Browser.ok(await customer.browser.query("orders.stages.workspace", { orderId: publicId }));
    expect(workspace).toMatchObject({ workflowFormat: format });
    await expectStatus(publicId, "teal");
    inheritedOrders.push({ format, publicId, versionId: await pinnedVersion(publicId) });
  }
  await updateColour("lime");
  for (const { format, publicId, versionId } of inheritedOrders) {
    await expectStatus(publicId, "lime");
    expect(Browser.ok(await customer.browser.query("orders.stages.workspace", { orderId: publicId }))).toMatchObject({ workflowFormat: format });
    expect(await pinnedVersion(publicId)).toBe(versionId);
  }
  await expectStatus(orderId, "pink");
  await updateColour(null);
  for (const { publicId } of inheritedOrders) await expectStatus(publicId, null);
  await expectStatus(orderId, "pink");
}, 120_000);
