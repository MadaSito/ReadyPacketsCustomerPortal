/**
 * Increment 28.7 — Archive, restore, and permanent delete (if unused) for order workflows.
 * Covers R2–R7, A1–A9: row locks, refusal audits outside rolled-back tx, archived blocks,
 * clone-from-archived, existing-order continuity, 11-table usage guard (incl. policy acceptances),
 * automation-rule reference guard, in-tx production auto-queue cleanup, zero-orphan deletion,
 * workflow transfer export/import behaviour, catalogueOptions exclusion, and router authz.
 * All data SYNTHETIC.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import type { Services } from "../../container.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createTestDeps, type fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { automations } from "../automations/schema.js";
import { buildCataloguePickerOptions } from "../automations/catalogueOptions.js";
import { orderPolicyAcceptances } from "../compliance/schema.js";
import { INTEGRATIONS_PRODUCTION_WORKFLOW_AUTO_QUEUE } from "../integrations/settings.js";
import { readSetting, writeSetting } from "../platform/index.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
import { ordersRouter } from "./router.js";
import {
  orderWorkflowDrafts,
  orderWorkflowImports,
  orderWorkflows,
  orderWorkflowVersionLayouts,
  orderWorkflowVersions,
} from "./schema.js";
import { BLANK_DRAFT } from "./workflowDesign.js";
import { WORKFLOW_LIFECYCLE_REFUSAL_REASON_CODES } from "./workflows.js";
import { FakeEngagement, FakeFiles, fakeIdentity, idemKey, insertUser, type TestUser } from "./testSupport.js";

let t: TestDb;
let h: TestHarness;
let mod: OrdersModule;
let admin: TestUser;
let adminNoStepUp: TestUser;
let staff: TestUser;
let alice: TestUser;
let productId: string;
let standardId: string;

const code = (error: unknown) => (error instanceof DomainError ? `${error.code}:${error.reasonCode}` : String(error));
async function expectError(promise: Promise<unknown>, expected: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(code(error)).toBe(expected);
    return error as DomainError;
  }
  throw new Error(`expected ${expected}`);
}

const call = (principal: ReturnType<typeof fakePrincipal> | null) =>
  createCallerFactory(ordersRouter)({
    services: h.services,
    session: principal,
    request: newRequestContext("test"),
    transport: { issue() {}, clear() {} },
  });

function withActor<T>(principal: SessionPrincipal, fn: () => Promise<T>): Promise<T> {
  const ctx = newRequestContext("test");
  ctx.actor = { userId: principal.userId, role: principal.role, sessionId: principal.sessionId };
  return runWithRequestContext(ctx, fn);
}

async function publishNewWorkflow(workflowKey: string, name: string, makeDefault = false) {
  const draft = await mod.workflows.createDraft(admin.principal, { from: "blank", workflowKey, name });
  const definition = structuredClone(BLANK_DRAFT);
  definition.transitions.push({
    from: "submitted",
    to: "completed",
    allowedBy: ["staff", "admin"],
    notifyCustomer: true,
    requiresNote: false,
  });
  await mod.workflows.saveDraft(admin.principal, {
    draftId: draft.publicId,
    expectedVersion: 1,
    name,
    definition,
    layout: { nodes: [{ key: "submitted", x: 100, y: 100 }] },
  });
  const pub = await mod.workflows.publishDraft(admin.principal, {
    draftId: draft.publicId,
    expectedVersion: 2,
    makeDefault,
  });
  const entry = (await mod.workflows.list()).find((wf) => wf.publicId === pub.workflowPublicId)!;
  return { ...pub, versionPublicId: entry.currentVersionPublicId! };
}

async function wfRow(publicId: string) {
  const [row] = await t.db.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, publicId)).limit(1);
  return row ?? null;
}

beforeAll(async () => {
  // Full migrations verify migration 0026 and provide all 11 child tables + automations.
  t = await createTestDb();
  h = createTestDeps({ db: t.db });
  mod = createOrdersModule(h.deps);
  h.services.orders = mod;
  h.services.identity = fakeIdentity(h, t.db) as unknown as Services["identity"];
  h.services.files = new FakeFiles() as unknown as Services["files"];
  h.services.engagement = new FakeEngagement() as unknown as Services["engagement"];
  admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  adminNoStepUp = await insertUser(h, t.db, { role: "admin" });
  staff = await insertUser(h, t.db, { role: "staff", stepUp: true });
  alice = await insertUser(h, t.db);
  const group = await mod.catalog.createGroup(admin.principal, {
    name: "Synthetic group",
    description: "",
    sortOrder: 0,
    active: true,
  });
  await mod.catalog.createProduct(admin.principal, {
    groupId: group.publicId,
    productKey: "synthetic-arch-1",
    sortOrder: 0,
    active: true,
    name: "Synthetic item",
    description: "",
    features: [],
    priceMinor: 1000,
    currency: "USD",
  });
  productId = (await mod.catalog.listAll())[0]!.products[0]!.publicId;
  await mod.workflows.installStandard(admin.principal);
  standardId = (await mod.workflows.list()).find((wf) => wf.workflowKey === "standard")!.publicId;
});

afterAll(() => t.cleanup());
beforeEach(() => {
  h.audit.failRecords = false;
  h.audit.clear();
});

describe("Increment 28.7 — archive, restore, and archived guards", () => {
  it("refuses archiving the default, an unpublished workflow, an open draft, stale version, or already-archived workflow and audits closed-set refusals outside rolled-back tx", async () => {
    expect([...WORKFLOW_LIFECYCLE_REFUSAL_REASON_CODES].sort()).toEqual([
      "WORKFLOW_ALREADY_ARCHIVED",
      "WORKFLOW_DELETE_CONFIRMATION_MISMATCH",
      "WORKFLOW_DRAFT_EXISTS",
      "WORKFLOW_IN_USE",
      "WORKFLOW_IN_USE_BY_RULES",
      "WORKFLOW_IS_DEFAULT",
      "WORKFLOW_NOT_ARCHIVED",
      "WORKFLOW_NOT_PUBLISHED",
    ]);

    const std = (await wfRow(standardId))!;
    await expectError(
      withActor(admin.principal, () => mod.workflows.archive(admin.principal, { workflowId: standardId, expectedVersion: std.version })),
      "CONFLICT:WORKFLOW_IS_DEFAULT",
    );
    expect(h.audit.named("workflow.archive_refused").at(-1)).toMatchObject({
      outcome: "denied",
      reasonCode: "WORKFLOW_IS_DEFAULT",
      attributes: { reason_code: "WORKFLOW_IS_DEFAULT", workflow_key: "standard" },
    });

    // Audit failure never replaces the original refusal error (C3)
    h.audit.failRecords = true;
    await expectError(
      withActor(admin.principal, () => mod.workflows.archive(admin.principal, { workflowId: standardId, expectedVersion: std.version })),
      "CONFLICT:WORKFLOW_IS_DEFAULT",
    );
    h.audit.failRecords = false;

    // Without matching session actor in request context, no refusal event is written (C3)
    h.audit.clear();
    await expectError(
      mod.workflows.archive(admin.principal, { workflowId: standardId, expectedVersion: std.version }),
      "CONFLICT:WORKFLOW_IS_DEFAULT",
    );
    expect(h.audit.named("workflow.archive_refused")).toHaveLength(0);

    // Unpublished workflow row
    const unpubId = ulid(h.clock.now().getTime());
    await t.db.insert(orderWorkflows).values({
      publicId: unpubId,
      workflowKey: "unpub_arch_test",
      name: "Unpublished Test",
      isDefault: false,
    });
    await expectError(
      withActor(admin.principal, () => mod.workflows.archive(admin.principal, { workflowId: unpubId, expectedVersion: 1 })),
      "VALIDATION:WORKFLOW_NOT_PUBLISHED",
    );
    expect(h.audit.named("workflow.archive_refused").at(-1)).toMatchObject({
      reasonCode: "WORKFLOW_NOT_PUBLISHED",
    });

    // Published workflow with open draft
    const pub = await publishNewWorkflow("arch_draft_block", "Draft Block Flow");
    const row = (await wfRow(pub.workflowPublicId))!;
    const openDraft = await mod.workflows.createDraft(admin.principal, {
      from: "copy",
      copyVersionId: pub.versionPublicId,
      workflowId: pub.workflowPublicId,
    });
    const draftErr = await expectError(
      withActor(admin.principal, () => mod.workflows.archive(admin.principal, { workflowId: pub.workflowPublicId, expectedVersion: row.version })),
      "CONFLICT:WORKFLOW_DRAFT_EXISTS",
    );
    expect(draftErr.details).toMatchObject({ draftId: openDraft.publicId });
    expect(h.audit.named("workflow.archive_refused").at(-1)).toMatchObject({
      reasonCode: "WORKFLOW_DRAFT_EXISTS",
      safeCounts: { open_drafts: 1 },
    });

    // Stale version, missing workflow, and stale step-up emit NO *_refused audit events (C3)
    await mod.workflows.discardDraft(admin.principal, { draftId: openDraft.publicId, expectedVersion: 1 });
    h.audit.clear();
    await expectError(
      withActor(admin.principal, () => mod.workflows.archive(admin.principal, { workflowId: pub.workflowPublicId, expectedVersion: row.version + 99 })),
      "CONFLICT:STALE_VERSION",
    );
    await expectError(
      withActor(admin.principal, () => mod.workflows.archive(admin.principal, { workflowId: ulid(h.clock.now().getTime()), expectedVersion: 1 })),
      "NOT_FOUND:WORKFLOW_NOT_FOUND",
    );
    await expectError(
      withActor(adminNoStepUp.principal, () => mod.workflows.archive(adminNoStepUp.principal, { workflowId: pub.workflowPublicId, expectedVersion: row.version })),
      "STEP_UP_REQUIRED:STEP_UP_REQUIRED",
    );
    await expectError(
      withActor(adminNoStepUp.principal, () => mod.workflows.restore(adminNoStepUp.principal, { workflowId: pub.workflowPublicId, expectedVersion: row.version })),
      "STEP_UP_REQUIRED:STEP_UP_REQUIRED",
    );
    await expectError(
      withActor(adminNoStepUp.principal, () =>
        mod.workflows.deletePermanently(adminNoStepUp.principal, {
          workflowId: pub.workflowPublicId,
          expectedVersion: row.version,
          confirmation: "Draft Block Flow",
        }),
      ),
      "STEP_UP_REQUIRED:STEP_UP_REQUIRED",
    );
    expect(h.audit.named("workflow.archive_refused")).toHaveLength(0);
    expect(h.audit.named("workflow.restore_refused")).toHaveLength(0);
    expect(h.audit.named("workflow.delete_refused")).toHaveLength(0);

    // Success archive
    h.audit.clear();
    const archived = await mod.workflows.archive(admin.principal, {
      workflowId: pub.workflowPublicId,
      expectedVersion: row.version,
    });
    expect(archived.archivedAt).toBeInstanceOf(Date);
    expect(archived.rowVersion).toBe(row.version + 1);
    expect(h.audit.named("workflow.archived")).toHaveLength(1);
    expect(h.audit.named("workflow.archived")[0]).toMatchObject({
      outcome: "completed",
      reasonCode: "WORKFLOW_ARCHIVED",
      attributes: { workflow_key: "arch_draft_block" },
      safeCounts: { order_count: 0, version_count: 1 },
    });

    // Already archived
    await expectError(
      mod.workflows.archive(admin.principal, { workflowId: pub.workflowPublicId, expectedVersion: archived.rowVersion }),
      "CONFLICT:WORKFLOW_ALREADY_ARCHIVED",
    );
  });

  it("blocks setDefault, createDraft, restoreVersion on archived workflows, allows cloning FROM archived, keeps existing orders working, and restores cleanly (never default)", async () => {
    const pub = await publishNewWorkflow("arch_orders_flow", "Orders Flow");
    // Make it default briefly to create a bound order, then switch default back to standard
    await mod.workflows.setDefault(admin.principal, { workflowId: pub.workflowPublicId });
    const createdOrder = await mod.orders.create(alice.principal, {
      projectName: "Existing order on archived workflow",
      items: [{ productPublicId: productId, quantity: 1 }],
      idempotencyKey: idemKey(),
    });
    await mod.workflows.setDefault(admin.principal, { workflowId: standardId });

    const beforeArchive = (await wfRow(pub.workflowPublicId))!;
    const archived = await mod.workflows.archive(admin.principal, {
      workflowId: pub.workflowPublicId,
      expectedVersion: beforeArchive.version,
    });

    // list() returns archivedAt and orderCount === 1
    const listed = await mod.workflows.list();
    const listedEntry = listed.find((wf) => wf.publicId === pub.workflowPublicId)!;
    expect(listedEntry.archivedAt).toBeInstanceOf(Date);
    expect(listedEntry.orderCount).toBe(1);

    // A5: automation rule catalogueOptions excludes archived workflows
    const picker = await buildCataloguePickerOptions(h.deps, admin.principal);
    expect(picker.workflows.some((w) => w.value === "arch_orders_flow")).toBe(false);
    expect(picker.workflows.some((w) => w.value === "standard")).toBe(true);

    // R3: archived blocks setDefault, createDraft (targeting it), restoreVersion
    await expectError(
      mod.workflows.setDefault(admin.principal, { workflowId: pub.workflowPublicId }),
      "CONFLICT:WORKFLOW_ARCHIVED",
    );
    await expectError(
      mod.workflows.createDraft(admin.principal, {
        from: "copy",
        copyVersionId: pub.versionPublicId,
        workflowId: pub.workflowPublicId,
      }),
      "CONFLICT:WORKFLOW_ARCHIVED",
    );
    await expectError(
      mod.workflows.restoreVersion(admin.principal, {
        workflowId: pub.workflowPublicId,
        versionId: pub.versionPublicId,
      }),
      "CONFLICT:WORKFLOW_ARCHIVED",
    );

    // R3: clone FROM an archived workflow stays allowed (creates a separate new draft)
    const cloned = await mod.workflows.createDraft(admin.principal, {
      from: "copy",
      copyVersionId: pub.versionPublicId,
      workflowKey: "cloned_from_archived",
      name: "Cloned From Archived",
    });
    expect(cloned.publicId).toBeTruthy();
    await mod.workflows.discardDraft(admin.principal, { draftId: cloned.publicId, expectedVersion: 1 });

    // R3: existing order on the archived workflow keeps working (read + transition)
    const view = await mod.orders.get(alice.principal, createdOrder.publicId, "customer");
    expect(view.statusKey).toBe("submitted");
    const transitioned = await mod.orders.transition(staff.principal, {
      orderId: createdOrder.publicId,
      expectedVersion: view.version,
      toStatus: "completed",
    });
    expect(transitioned.statusKey).toBe("completed");

    // R4: restore comes back active, never default
    h.audit.clear();
    const restored = await mod.workflows.restore(admin.principal, {
      workflowId: pub.workflowPublicId,
      expectedVersion: archived.rowVersion,
    });
    expect(restored.rowVersion).toBe(archived.rowVersion + 1);
    const afterRestore = (await wfRow(pub.workflowPublicId))!;
    expect(afterRestore.archivedAt).toBeNull();
    expect(afterRestore.isDefault).toBe(false);
    expect(h.audit.named("workflow.restored")).toHaveLength(1);
    expect(h.audit.named("workflow.restored")[0]).toMatchObject({
      outcome: "completed",
      reasonCode: "WORKFLOW_RESTORED",
      safeCounts: { order_count: 1 },
    });

    // Restoring an active workflow is refused + audited
    await expectError(
      withActor(admin.principal, () => mod.workflows.restore(admin.principal, { workflowId: pub.workflowPublicId, expectedVersion: restored.rowVersion })),
      "CONFLICT:WORKFLOW_NOT_ARCHIVED",
    );
    expect(h.audit.named("workflow.restore_refused").at(-1)).toMatchObject({
      reasonCode: "WORKFLOW_NOT_ARCHIVED",
    });
  });
});

describe("Increment 28.7 — deletePermanently (R5, A3, A4, A9)", () => {
  it("refuses deleting active, mismatched confirmation, order-referenced, policy-acceptance-referenced, and rule-referenced workflows", async () => {
    const pub = await publishNewWorkflow("del_guard_flow", "Delete Guard Flow");
    const activeRow = (await wfRow(pub.workflowPublicId))!;

    // Must be archived first
    await expectError(
      mod.workflows.deletePermanently(admin.principal, {
        workflowId: pub.workflowPublicId,
        expectedVersion: activeRow.version,
        confirmation: "Delete Guard Flow",
      }),
      "CONFLICT:WORKFLOW_NOT_ARCHIVED",
    );

    const archived = await mod.workflows.archive(admin.principal, {
      workflowId: pub.workflowPublicId,
      expectedVersion: activeRow.version,
    });

    // A9: server enforces exact trimmed name confirmation
    await expectError(
      withActor(admin.principal, () =>
        mod.workflows.deletePermanently(admin.principal, {
          workflowId: pub.workflowPublicId,
          expectedVersion: archived.rowVersion,
          confirmation: "delete guard flow",
        }),
      ),
      "VALIDATION:WORKFLOW_DELETE_CONFIRMATION_MISMATCH",
    );
    expect(h.audit.named("workflow.delete_refused").at(-1)).toMatchObject({
      reasonCode: "WORKFLOW_DELETE_CONFIRMATION_MISMATCH",
    });

    // A3: refuse if cmp_order_policy_acceptances references a version (even with 0 orders)
    const [verRow] = await t.db
      .select({ id: orderWorkflowVersions.id })
      .from(orderWorkflowVersions)
      .where(eq(orderWorkflowVersions.publicId, pub.versionPublicId))
      .limit(1);
    const fakeAccPublicId = ulid(h.clock.now().getTime());
    await t.db.insert(orderPolicyAcceptances).values({
      publicId: fakeAccPublicId,
      orderId: 999999,
      orderPublicId: ulid(h.clock.now().getTime()),
      userId: alice.principal.userId,
      workflowVersionId: verRow!.id,
      gateKey: "phase_policy:intake",
      policyDocumentId: 1,
      policyVersionId: 1,
      policyPublicId: ulid(h.clock.now().getTime()),
      policyVersionNumber: 1,
      textSha256: "a".repeat(64),
      signatureMode: "checkbox",
      acceptedAt: h.clock.now(),
      requestId: "req-test-1",
    });
    const accErr = await expectError(
      withActor(admin.principal, () =>
        mod.workflows.deletePermanently(admin.principal, {
          workflowId: pub.workflowPublicId,
          expectedVersion: archived.rowVersion,
          confirmation: "  Delete Guard Flow  ",
        }),
      ),
      "CONFLICT:WORKFLOW_IN_USE",
    );
    expect(accErr.details).toMatchObject({ orderCount: 0, relatedCount: 1 });
    expect(h.audit.named("workflow.delete_refused").at(-1)).toMatchObject({
      reasonCode: "WORKFLOW_IN_USE",
      safeCounts: { order_count: 0, related_records: 1 },
    });
    await t.db.delete(orderPolicyAcceptances).where(eq(orderPolicyAcceptances.publicId, fakeAccPublicId));

    // A4: refuse if an automation rule references workflowKey
    const rulePublicId = ulid(h.clock.now().getTime());
    await t.db.insert(automations).values({
      publicId: rulePublicId,
      name: "Workflow rule",
      enabled: true,
      triggerMode: "event",
      triggerEventName: "order.created",
      conditionsJson: JSON.stringify([{ field: "workflow_key", operator: "equals", value: "del_guard_flow" }]),
      actionsJson: JSON.stringify([]),
      createdByUserId: admin.principal.userId,
      updatedByUserId: admin.principal.userId,
      createdAt: h.clock.now(),
      updatedAt: h.clock.now(),
    });
    const ruleErr = await expectError(
      withActor(admin.principal, () =>
        mod.workflows.deletePermanently(admin.principal, {
          workflowId: pub.workflowPublicId,
          expectedVersion: archived.rowVersion,
          confirmation: "Delete Guard Flow",
        }),
      ),
      "CONFLICT:WORKFLOW_IN_USE_BY_RULES",
    );
    expect(ruleErr.details).toMatchObject({ ruleCount: 1 });
    expect(h.audit.named("workflow.delete_refused").at(-1)).toMatchObject({
      reasonCode: "WORKFLOW_IN_USE_BY_RULES",
      safeCounts: { rule_count: 1 },
    });
    await t.db.delete(automations).where(eq(automations.publicId, rulePublicId));

    // C4: malformed JSON containing workflowKey fails closed and still refuses deletion
    const corruptRulePublicId = ulid(h.clock.now().getTime());
    await t.db.insert(automations).values({
      publicId: corruptRulePublicId,
      name: "Corrupt JSON workflow rule",
      enabled: true,
      triggerMode: "event",
      triggerEventName: "order.created",
      conditionsJson: "{not-valid-json:\"del_guard_flow\"",
      actionsJson: JSON.stringify([]),
      createdByUserId: admin.principal.userId,
      updatedByUserId: admin.principal.userId,
      createdAt: h.clock.now(),
      updatedAt: h.clock.now(),
    });
    const corruptRuleErr = await expectError(
      withActor(admin.principal, () =>
        mod.workflows.deletePermanently(admin.principal, {
          workflowId: pub.workflowPublicId,
          expectedVersion: archived.rowVersion,
          confirmation: "Delete Guard Flow",
        }),
      ),
      "CONFLICT:WORKFLOW_IN_USE_BY_RULES",
    );
    expect(corruptRuleErr.details).toMatchObject({ ruleCount: 1 });
    await t.db.delete(automations).where(eq(automations.publicId, corruptRulePublicId));

    // Seed auto-queue entry (A4) and an import history row (A3: must stay untouched)
    await writeSetting(h.deps.settings, INTEGRATIONS_PRODUCTION_WORKFLOW_AUTO_QUEUE, {
      [pub.workflowPublicId]: {
        workflowKey: "del_guard_flow",
        p101OnPaymentConfirmed: true,
        p201OnPhase1Locked: false,
        updatedAt: h.clock.now().toISOString(),
      },
      [standardId]: {
        workflowKey: "standard",
        p101OnPaymentConfirmed: true,
        p201OnPhase1Locked: true,
        updatedAt: h.clock.now().toISOString(),
      },
    });
    const importId = ulid(h.clock.now().getTime());
    await t.db.insert(orderWorkflowImports).values({
      publicId: importId,
      actorUserId: admin.principal.userId,
      idempotencyKey: `imp-${importId}`,
      digest: "b".repeat(64),
      requestHash: "c".repeat(64),
      sourceLabel: "synthetic",
      outcome: [{ key: "del_guard_flow", action: "create", workflowKey: "del_guard_flow", draftPublicId: null }],
      createdAt: h.clock.now(),
    });

    // Warm versionCache before delete
    await mod.workflows.byVersionId(t.db, verRow!.id);

    // Success permanent delete
    h.audit.clear();
    const deleted = await mod.workflows.deletePermanently(admin.principal, {
      workflowId: pub.workflowPublicId,
      expectedVersion: archived.rowVersion,
      confirmation: "  Delete Guard Flow ",
    });
    expect(deleted).toMatchObject({
      workflowPublicId: pub.workflowPublicId,
      workflowKey: "del_guard_flow",
      name: "Delete Guard Flow",
      versionsDeleted: 1,
      autoQueueEntriesRemoved: 1,
    });

    // Zero orphan rows remain
    expect(await wfRow(pub.workflowPublicId)).toBeNull();
    expect(
      await t.db.select().from(orderWorkflowVersions).where(eq(orderWorkflowVersions.id, verRow!.id)),
    ).toHaveLength(0);
    expect(
      await t.db.select().from(orderWorkflowVersionLayouts).where(eq(orderWorkflowVersionLayouts.versionId, verRow!.id)),
    ).toHaveLength(0);
    expect(
      await t.db.select().from(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.workflowKey, "del_guard_flow")),
    ).toHaveLength(0);

    // Import history untouched
    expect(
      await t.db.select().from(orderWorkflowImports).where(eq(orderWorkflowImports.publicId, importId)),
    ).toHaveLength(1);

    // Auto-queue cleaned for deleted workflow, preserved for standard
    const remainingAutoQueue = await readSetting(h.deps.settings, INTEGRATIONS_PRODUCTION_WORKFLOW_AUTO_QUEUE);
    expect(remainingAutoQueue[pub.workflowPublicId]).toBeUndefined();
    expect(remainingAutoQueue[standardId]).toBeDefined();

    // Audit recorded cleanly
    expect(h.audit.named("workflow.deleted")).toHaveLength(1);
    expect(h.audit.named("workflow.deleted")[0]).toMatchObject({
      outcome: "completed",
      reasonCode: "WORKFLOW_DELETED",
      attributes: { workflow_key: "del_guard_flow", auto_queue_cleaned: true },
      safeCounts: {
        versions_deleted: 1,
        layouts_deleted: 1,
        drafts_deleted: 0,
        auto_queue_entries_removed: 1,
      },
    });
  });
});

describe("Increment 28.7 — workflow transfer with archived workflows (A6)", () => {
  it("skips archived on export all, refuses explicit archived export, marks archived in preview, and refuses action: draft on archived", async () => {
    const pub = await publishNewWorkflow("xfer_arch_flow", "Transfer Archive Flow");
    // Export while active so we have a valid package for import testing
    const exportedActive = await mod.workflowTransfer.exportPackage(admin.principal, {
      selection: { workflowKeys: ["xfer_arch_flow"] },
    });

    // Archive it
    const row = (await wfRow(pub.workflowPublicId))!;
    await mod.workflows.archive(admin.principal, {
      workflowId: pub.workflowPublicId,
      expectedVersion: row.version,
    });

    // Export all skips archived
    const exportedAll = await mod.workflowTransfer.exportPackage(admin.principal, {
      selection: { all: true },
    });
    const parsedAll = JSON.parse(exportedAll.packageText) as { workflows: { key: string }[] };
    expect(parsedAll.workflows.some((w) => w.key === "xfer_arch_flow")).toBe(false);
    expect(parsedAll.workflows.some((w) => w.key === "standard")).toBe(true);

    // Explicit export of archived key refuses WORKFLOW_ARCHIVED
    await expectError(
      mod.workflowTransfer.exportPackage(admin.principal, {
        selection: { workflowKeys: ["xfer_arch_flow"] },
      }),
      "CONFLICT:WORKFLOW_ARCHIVED",
    );

    // Preview shows archived truth and blocks action: "draft"
    const preview = await mod.workflowTransfer.preview(admin.principal, {
      packageText: exportedActive.packageText,
    });
    expect(preview.workflows[0]!.existing).toMatchObject({
      workflowPublicId: pub.workflowPublicId,
      archived: true,
    });
    expect(preview.workflows[0]!.blockedActions).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "draft", code: "WORKFLOW_ARCHIVED" })]),
    );

    // applyImport with action: "draft" refuses WORKFLOW_ARCHIVED
    await expectError(
      mod.workflowTransfer.applyImport(admin.principal, {
        packageText: exportedActive.packageText,
        idempotencyKey: idemKey(),
        decisions: [{ key: "xfer_arch_flow", action: "draft" }],
        policyMappings: [],
      }),
      "CONFLICT:WORKFLOW_ARCHIVED",
    );

    // applyImport with action: "create" succeeds with a unique key
    const created = await mod.workflowTransfer.applyImport(admin.principal, {
      packageText: exportedActive.packageText,
      idempotencyKey: idemKey(),
      decisions: [{ key: "xfer_arch_flow", action: "create" }],
      policyMappings: [],
    });
    expect(created.results[0]).toMatchObject({
      key: "xfer_arch_flow",
      action: "create",
      workflowKey: "xfer_arch_flow_2",
    });
  });
});

describe("Increment 28.7 — router authz for archive, restore, deletePermanently", () => {
  it("rejects unauthenticated, customer, staff, malformed input, and admin without step-up", async () => {
    const pub = await publishNewWorkflow("router_auth_flow", "Router Auth Flow");
    const row = (await wfRow(pub.workflowPublicId))!;

    for (const invoke of [
      (p: ReturnType<typeof fakePrincipal> | null) =>
        call(p).admin.workflows.archive({ workflowId: pub.workflowPublicId, expectedVersion: row.version }),
      (p: ReturnType<typeof fakePrincipal> | null) =>
        call(p).admin.workflows.restore({ workflowId: pub.workflowPublicId, expectedVersion: row.version }),
      (p: ReturnType<typeof fakePrincipal> | null) =>
        call(p).admin.workflows.deletePermanently({
          workflowId: pub.workflowPublicId,
          expectedVersion: row.version,
          confirmation: "Router Auth Flow",
        }),
    ]) {
      await expect(invoke(null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(invoke(alice.principal)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(invoke(staff.principal)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(invoke(adminNoStepUp.principal)).rejects.toThrow(/confirm your password/i);
    }

    await expect(
      call(admin.principal).admin.workflows.archive({ workflowId: "not-a-ulid", expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      call(admin.principal).admin.workflows.deletePermanently({
        workflowId: pub.workflowPublicId,
        expectedVersion: 1,
        confirmation: "x".repeat(200),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Happy path via router: archive -> restore -> archive -> deletePermanently
    const arch = await call(admin.principal).admin.workflows.archive({
      workflowId: pub.workflowPublicId,
      expectedVersion: row.version,
    });
    const rest = await call(admin.principal).admin.workflows.restore({
      workflowId: pub.workflowPublicId,
      expectedVersion: arch.rowVersion,
    });
    const arch2 = await call(admin.principal).admin.workflows.archive({
      workflowId: pub.workflowPublicId,
      expectedVersion: rest.rowVersion,
    });
    const del = await call(admin.principal).admin.workflows.deletePermanently({
      workflowId: pub.workflowPublicId,
      expectedVersion: arch2.rowVersion,
      confirmation: "Router Auth Flow",
    });
    expect(del.workflowPublicId).toBe(pub.workflowPublicId);
  });

  it("C2 two-connection lock scope: currentDefault(forShare) blocks concurrent setDefault until commit without blocking non-default workflow publish", async () => {
    const candidateDefault = await publishNewWorkflow("lock_cand_def", "Lock Candidate Default");
    const nonDefaultFlow = await publishNewWorkflow("lock_non_def", "Lock Non-Default");
    const nonDefaultDraft = await mod.workflows.createDraft(admin.principal, {
      from: "copy",
      copyVersionId: nonDefaultFlow.versionPublicId,
      workflowId: nonDefaultFlow.workflowPublicId,
    });

    let releaseTxA!: () => void;
    const txARelease = new Promise<void>((resolve) => {
      releaseTxA = resolve;
    });
    let txAHoldsShare!: () => void;
    const txALocked = new Promise<void>((resolve) => {
      txAHoldsShare = resolve;
    });

    const txAPromise = t.db.transaction(async (txA) => {
      const bound = await mod.workflows.currentDefault(txA, { forShare: true });
      expect(bound?.workflowKey).toBe("standard");
      txAHoldsShare();
      await txARelease;
    });

    await txALocked;

    // Connection B (1): publishing a DIFFERENT, non-default workflow MUST NOT be blocked by Tx A
    const publishedNonDefault = await mod.workflows.publishDraft(admin.principal, {
      draftId: nonDefaultDraft.publicId,
      expectedVersion: 1,
      makeDefault: false,
    });
    expect(publishedNonDefault.versionNumber).toBe(2);

    // Connection B (2): setDefault MUST wait for Tx A's FOR SHARE on the default row
    let setDefaultSettled = false;
    const setDefaultPromise = mod.workflows
      .setDefault(admin.principal, { workflowId: candidateDefault.workflowPublicId })
      .then((res) => {
        setDefaultSettled = true;
        return res;
      });

    // Give InnoDB time to block setDefault on the default row's S-lock
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(setDefaultSettled).toBe(false);

    // Release Tx A -> setDefault completes immediately
    releaseTxA();
    await txAPromise;
    const setResult = await setDefaultPromise;
    expect(setResult.changed).toBe(true);

    // Restore standard as default for test cleanliness
    await mod.workflows.setDefault(admin.principal, { workflowId: standardId });
  });

  it("C2b stale snapshot: tx A takes its snapshot before connection B runs setDefault, then ensureDefault returns the new default without installing a duplicate", async () => {
    const newDefault = await publishNewWorkflow("c2b_new_def", "C2b New Default");
    const beforeCount = (await t.db.select({ id: orderWorkflows.id }).from(orderWorkflows)).length;
    const freshWorkflowsA = createOrdersModule(createTestDeps({ db: t.db }).deps).workflows;

    let markSnapshotTaken!: () => void;
    const snapshotTaken = new Promise<void>((resolve) => {
      markSnapshotTaken = resolve;
    });
    let resumeTxA!: () => void;
    const txAResume = new Promise<void>((resolve) => {
      resumeTxA = resolve;
    });

    const txAPromise = t.db.transaction(async (txA) => {
      // Establish tx A's REPEATABLE READ snapshot while "standard" is still the default.
      await txA.select({ id: orderWorkflows.id }).from(orderWorkflows).limit(1);
      markSnapshotTaken();
      await txAResume;
      return freshWorkflowsA.ensureDefault(txA);
    });

    await snapshotTaken;
    await mod.workflows.setDefault(admin.principal, { workflowId: newDefault.workflowPublicId });
    resumeTxA();

    const bound = await txAPromise;
    expect(bound.workflowKey).toBe("c2b_new_def");
    const afterCount = (await t.db.select({ id: orderWorkflows.id }).from(orderWorkflows)).length;
    expect(afterCount).toBe(beforeCount);

    await mod.workflows.setDefault(admin.principal, { workflowId: standardId });
  });

  it("C2b stale snapshot: tx A takes its snapshot before connection B publishes a new version of the default, then ensureDefault on a fresh service instance returns the new version", async () => {
    const standardEntry = (await mod.workflows.list()).find((wf) => wf.publicId === standardId)!;
    const draft = await mod.workflows.createDraft(admin.principal, {
      from: "copy",
      copyVersionId: standardEntry.currentVersionPublicId!,
      workflowId: standardId,
    });
    // Fresh service instance ensures versionCache is empty and cannot mask the newly committed version.
    const freshWorkflowsA = createOrdersModule(createTestDeps({ db: t.db }).deps).workflows;

    let markSnapshotTaken!: () => void;
    const snapshotTaken = new Promise<void>((resolve) => {
      markSnapshotTaken = resolve;
    });
    let resumeTxA!: () => void;
    const txAResume = new Promise<void>((resolve) => {
      resumeTxA = resolve;
    });

    const txAPromise = t.db.transaction(async (txA) => {
      // Establish tx A's REPEATABLE READ snapshot before connection B publishes the new version.
      await txA.select({ id: orderWorkflows.id }).from(orderWorkflows).limit(1);
      markSnapshotTaken();
      await txAResume;
      return freshWorkflowsA.ensureDefault(txA);
    });

    await snapshotTaken;
    const published = await mod.workflows.publishDraft(admin.principal, {
      draftId: draft.publicId,
      expectedVersion: 1,
      makeDefault: true,
    });
    resumeTxA();

    const bound = await txAPromise;
    expect(bound.workflowKey).toBe("standard");
    expect(bound.versionNumber).toBe(published.versionNumber);
  });
});
