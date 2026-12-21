/**
 * Increment 21 journey (contract R15–R18, T5): restore an earlier workflow version as a draft and publish it.
 * Synthetic data only. Real HTTP, CSRF, step-up, audit and MySQL through the assembled harness.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { orders } from "../../server/modules/orders/schema.js";
import { isPlatformSettingsStore } from "../../server/modules/platform/settingsStore.js";
import {
  Browser, bootstrapAdmin, createSystem, registerCustomer, seedProduct, stepUp,
  type ReadyAdmin, type ReadyCustomer, type System, type TrpcResult,
} from "./harness.js";

const workflows = "orders.admin.workflows";
const drafts = `${workflows}.drafts`;
const workflowKey = "restore_fixture";
const stageKey = "synthetic_restore_phase";

type VersionList = { workflow: { publicId: string }; versions: { publicId: string; versionNumber: number; isCurrent: boolean; changeNote: string | null }[] };
type Restored = { draftId: string; rowVersion: number; restoredFromVersionNumber: number };
type Draft = { publicId: string; rowVersion: number; source: string; definition: { stages?: { customerLabel: string }[] } };

let sys: System;
let admin: ReadyAdmin;
let customer: ReadyCustomer;
let productPublicId: string;

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys);
  customer = await registerCustomer(sys, "restore.customer@example.test", "Synthetic Restore Customer");
  const { settings } = sys.container.services;
  if (!isPlatformSettingsStore(settings)) throw new Error("Expected the assembled settings store");
  await settings.set("orders.workflow_rules.enabled", true);
  productPublicId = await seedProduct(admin);
}, 120_000);

afterAll(async () => sys?.close());

const state = (key: string, title: string, kind: string, tone: string) => ({ key, label: title, customerLabel: title, kind, tone });
const edge = (to: string) => ({ from: "submitted", to, allowedBy: ["customer", "staff", "admin"], notifyCustomer: false, requiresNote: false });
const definitionWith = (phaseLabel: string) => ({
  states: [state("submitted", "Submitted", "initial", "info"), state("completed", "Completed", "terminal", "success"), state("canceled", "Canceled", "terminal", "neutral")],
  transitions: [edge("completed"), edge("canceled")],
  stages: [{
    key: stageKey, customerLabel: phaseLabel, staffLabel: `${phaseLabel} (staff)`, statusKeys: ["submitted"],
    actions: { uploadDocuments: true, answerQuestions: false },
    folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" },
    fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
    acknowledgement: { policy: "none" },
    progression: "submit_lock", adminTasks: ["review_submission"],
  }],
});

async function saveAndPublish(draftId: string, expectedVersion: number, phaseLabel: string, changeNote?: string) {
  const saved = Browser.ok(await admin.browser.mutate<{ rowVersion: number; issues: unknown[]; publishable: boolean }>(`${drafts}.save`, {
    draftId, expectedVersion, name: "Synthetic restore workflow", definition: definitionWith(phaseLabel),
  }));
  expect(saved, JSON.stringify(saved.issues)).toMatchObject({ publishable: true });
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  return admin.browser.mutate(`${drafts}.publish`, { draftId, expectedVersion: saved.rowVersion, makeDefault: true, ...(changeNote ? { changeNote } : {}) });
}

const versions = async (workflowId: string) => Browser.ok(await admin.browser.query<VersionList>(`${workflows}.versions`, { workflowId }));
const restore = (workflowId: string, versionId: string, actor = admin.browser) => actor.mutate<Restored>(`${workflows}.restoreVersion`, { workflowId, versionId });

function expectRefused(result: TrpcResult, status: number, domainCode: string, reasonCode: string) {
  expect(result.status, result.res.text).toBe(status);
  expect(result.error?.safe).toMatchObject({ domainCode, reasonCode, requestId: result.requestId });
}

it("restores version 1 as a draft, publishes it as version 3 with step-up, and never moves pinned orders", async () => {
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  const first = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${drafts}.create`, { from: "blank", workflowKey, name: "Synthetic restore workflow" }));
  Browser.ok(await saveAndPublish(first.publicId, 1, "Synthetic phase A"));
  const workflowId = (await versions((Browser.ok(await admin.browser.query<{ publicId: string; workflowKey: string }[]>(`${workflows}.list`)))
    .find((w) => w.workflowKey === workflowKey)!.publicId)).workflow.publicId;

  // Version 2 with a different phase label.
  const v1 = (await versions(workflowId)).versions.find((v) => v.versionNumber === 1)!;
  const second = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${drafts}.create`, { from: "copy", workflowId, copyVersionId: v1.publicId }));
  Browser.ok(await saveAndPublish(second.publicId, 1, "Synthetic phase B"));
  const listed = await versions(workflowId);
  expect(listed.versions.map((v) => [v.versionNumber, v.isCurrent])).toEqual([[2, true], [1, false]]);

  // An order started on version 2 stays on version 2.
  const { publicId: orderId } = Browser.ok(await customer.browser.mutate<{ publicId: string }>("orders.create", {
    items: [{ productPublicId, quantity: 1 }], idempotencyKey: "restore-synthetic-order", projectName: "Synthetic restore order",
  }));
  const [pinnedBefore] = await sys.t.db.select({ v: orders.workflowVersionId }).from(orders).where(eq(orders.publicId, orderId));

  // Refusals: current version, another workflow's version (same answer as a missing one), customer caller.
  expectRefused(await restore(workflowId, listed.versions[0]!.publicId), 409, "CONFLICT", "WORKFLOW_VERSION_IS_CURRENT");
  const other = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${drafts}.create`, { from: "blank", workflowKey: "restore_other", name: "Synthetic other workflow" }));
  Browser.ok(await saveAndPublish(other.publicId, 1, "Synthetic other phase"));
  const otherWorkflow = Browser.ok(await admin.browser.query<{ publicId: string; workflowKey: string }[]>(`${workflows}.list`)).find((w) => w.workflowKey === "restore_other")!;
  const otherVersion = (await versions(otherWorkflow.publicId)).versions[0]!;
  const foreign = await restore(workflowId, otherVersion.publicId);
  const missing = await restore(workflowId, "01JZZZZZZZZZZZZZZZZZZZZZZZ");
  expectRefused(foreign, 404, "NOT_FOUND", "WORKFLOW_VERSION_NOT_FOUND");
  expectRefused(missing, 404, "NOT_FOUND", "WORKFLOW_VERSION_NOT_FOUND");
  // Same answer for a version of another workflow and a missing one (no existence oracle).
  const neutral = (r: TrpcResult) => ({ ...r.error, safe: { ...r.error?.safe, requestId: "-" } });
  expect(neutral(foreign)).toEqual(neutral(missing));
  expect((await restore(workflowId, v1.publicId, customer.browser)).status).toBe(403);

  // Restore version 1.
  const restored = await restore(workflowId, v1.publicId);
  const draft = Browser.ok(restored);
  expect(draft).toMatchObject({ rowVersion: 1, restoredFromVersionNumber: 1 });
  const loaded = Browser.ok(await admin.browser.query<Draft>(`${drafts}.get`, { draftId: draft.draftId }));
  expect(loaded.source).toBe("copy");
  expect(loaded.definition.stages?.[0]?.customerLabel).toBe("Synthetic phase A");
  expect(await sys.audit({ requestId: restored.requestId, eventName: "workflow.draft.changed" })).toEqual([
    expect.objectContaining({ attributes: expect.objectContaining({ source: "copy", existing_workflow: true, restored_from_version_number: 1 }) }),
  ]);

  // A second restore while the draft exists names that draft.
  const again = await restore(workflowId, v1.publicId);
  expectRefused(again, 409, "CONFLICT", "WORKFLOW_DRAFT_EXISTS");
  expect(JSON.stringify(again.error?.safe)).toContain(draft.draftId);

  // Publishing (with step-up, as every publish) creates version 3; versions 1 and 2 are unchanged.
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  const published = await admin.browser.mutate(`${drafts}.publish`, { draftId: draft.draftId, expectedVersion: loaded.rowVersion, makeDefault: true, changeNote: "Restored from version 1" });
  Browser.ok(published);
  expect(await sys.audit({ requestId: published.requestId, eventName: "workflow.changed" })).toEqual([
    expect.objectContaining({ attributes: expect.objectContaining({ restored_from_version_number: 1 }) }),
  ]);
  const after = await versions(workflowId);
  expect(after.versions.map((v) => [v.versionNumber, v.isCurrent])).toEqual([[3, true], [2, false], [1, false]]);
  expect(after.versions.find((v) => v.versionNumber === 1)).toEqual(listed.versions.find((v) => v.versionNumber === 1));
  const [pinnedAfter] = await sys.t.db.select({ v: orders.workflowVersionId }).from(orders).where(eq(orders.publicId, orderId));
  expect(pinnedAfter).toEqual(pinnedBefore);
}, 180_000);
