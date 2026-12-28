/**
 * Scoped tests for `server/modules/trash` (Increment 09, Decision D2 & D2.8). Owner: recovery ops maintainer.
 *
 * Uses synthetic fixtures only (`Zeus Greene`, `RPCUS-A1B2CJJG5`, project `Ice Queen`).
 */
import { createHash } from "node:crypto";
import mysql from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory, router } from "../../trpc/trpc.js";
import { createAcceptanceLogService } from "../compliance/acceptanceLogService.js";
import * as acceptanceSchema from "../compliance/acceptanceSchema.js";
import { createComplianceModule } from "../compliance/index.js";
import * as policyEnforcementSchema from "../compliance/policyEnforcementSchema.js";
import * as policyNoticesSchema from "../compliance/policyNoticesSchema.js";
import * as complianceSchema from "../compliance/schema.js";
import { createIdentityModule } from "../identity/index.js";
import {
  customerRefHistory,
  customerRefReservations,
  identityTokens,
  sessionRestrictions,
  signInEvents,
  ssoAuthRequests,
  ssoConfiguration,
  ssoIdentities,
  userSessions,
  users,
} from "../identity/schema.js";
import { nameColumns, emailColumns } from "../identity/users.js";
import { orderAdminTasks, orderQuestionAnswers, orderQuestions } from "../orders/questionsSchema.js";
import {
  orderAcknowledgements,
  orderGrants,
  orderLineItems,
  orderLockHistory,
  orderNameHistory,
  orderNotes,
  orderPhaseLocks,
  orderStageProgress,
  orderStatusHistory,
  orderTaskNotes,
  orderTaskWaivers,
  orders,
} from "../orders/schema.js";
import { createOrderTrash } from "../orders/trash.js";
import { createJobQueue, engineFor } from "../jobs/queue.js";
import {
  jobAttempts,
  jobMaintenance,
  jobRuns,
  mailAttempts,
  mailOutbox,
  mailTransportAttempts,
} from "../jobs/schema.js";
import * as paymentsSchema from "../payments/schema.js";
import { platformSettings } from "../platform/schema.js";
import { storageCopyAttempts } from "../storage/schema.js";
import { createTrashModule, TRASH_JOB_RETENTION_CLEANUP, type TrashCoordinatorModule } from "./index.js";
import type { TrashEntityRef, TrashParticipant, TrashPurgeResult, TrashPurgeRun } from "./ports.js";
import { trashRouter } from "./router.js";
import {
  trashCleanupSweeps,
  trashIdempotencyKeys,
  trashPurgeRuns,
  trashPurgeRunTargets,
  trashRetentionDeferrals,
  trashRetentionState,
} from "./schema.js";
import type { Db } from "../../core/types.js";
import {
  TRASH_AUTO_PURGE_ENABLED,
  TRASH_RETENTION_CUSTOMER_DAYS,
  TRASH_RETENTION_DEFAULT_DAYS,
  TRASH_RETENTION_ORDER_DAYS,
} from "./settings.js";
import { factoryResetRuns } from "../factoryReset/schema.js";

const schema = {
  factoryResetRuns, // Increment 25 D10.4: the purge reads the reset gate
  users,
  customerRefReservations,
  customerRefHistory,
  userSessions,
  identityTokens,
  ssoConfiguration,
  ssoIdentities,
  ssoAuthRequests,
  signInEvents,
  sessionRestrictions,
  orders,
  orderLineItems,
  orderStatusHistory,
  orderNameHistory,
  orderLockHistory,
  orderNotes,
  orderGrants,
  orderStageProgress,
  orderPhaseLocks,
  orderAcknowledgements,
  orderTaskNotes,
  orderTaskWaivers,
  orderQuestions,
  orderQuestionAnswers,
  orderAdminTasks,
  platformSettings,
  storageCopyAttempts,
  jobMaintenance,
  jobRuns,
  jobAttempts,
  mailOutbox,
  mailAttempts,
  mailTransportAttempts,
  trashPurgeRuns,
  trashPurgeRunTargets,
  trashCleanupSweeps,
  trashRetentionDeferrals,
  trashIdempotencyKeys,
  trashRetentionState,
};

let t: TestDb;
let h: TestHarness;
let trash: TrashCoordinatorModule;
let adminPrincipal: SessionPrincipal;
let adminStepUpPrincipal: SessionPrincipal;
let adminPublicId: string;
let opsEmitted: { code: string; dedupKey: string; severity: string }[];

const appRouter = router({ trash: trashRouter });
const makeCaller = createCallerFactory(appRouter);

beforeAll(async () => {
  t = await createTestDb({ schema });
});

afterAll(() => {
  t?.cleanup();
});

beforeEach(async () => {
  for (const table of [...Object.values(schema)].reverse()) {
    await t.db.delete(table);
  }
  h = createTestDeps({ db: t.db });
  opsEmitted = [];

  h.services.opsAlerts = {
    emit: async (input: { code: string; dedupKey: string; severity: string }) => {
      opsEmitted.push({ code: input.code, dedupKey: input.dedupKey, severity: input.severity });
    },
    resolve: async () => true,
  } as never;

  h.services.assurance = {
    getAssuranceState: async () => ({
      mfaEnrolled: true,
      strongFactorEnrolled: true,
      totpEnrolled: true,
      recoveryCodesAcknowledged: true,
    }),
  } as never;

  h.services.jobAdmin = {
    isDraining: async () => false,
    maintenance: {
      customerAccess: async () => ({ active: false, message: null, updatedAt: null }),
    },
  } as never;

  const identity = createIdentityModule(h.deps);
  h.services.identity = identity;

  const orderTrash = createOrderTrash({
    db: t.db,
    clock: h.clock,
    services: h.services,
    workflows: { byVersionId: async () => ({ definition: { states: [] } }) as never },
  });
  h.services.orders = {
    trash: orderTrash,
  } as never;

  trash = createTrashModule(h.deps, {
    expectedParticipants: ["identity", "orders", "files"],
  });
  h.services.trash = trash;

  identity.init?.();
  trash.register(orderTrash.participant);
  trash.register({
    module: "files",
    summarize: async () => ({ files: 2 }),
    purge: async () => ({ deleted: { files: 2 } }),
  });
  trash.init?.();

  const now = h.clock.now();
  adminPublicId = ulid(now.getTime());
  const baseSessPublicId = ulid(now.getTime() + 1);
  const stepUpSessPublicId = ulid(now.getTime() + 2);
  await t.db.insert(users).values({
    id: 1,
    publicId: adminPublicId,
    role: "admin",
    status: "active",
    emailVerifiedAt: now,
    ...emailColumns(h.deps.crypto, adminPublicId, "admin@synthetic.invalid"),
    ...nameColumns(h.deps.crypto, adminPublicId, "Admin Operator"),
  });

  const csrf1 = "csrf-secret-1";
  const csrf2 = "csrf-secret-2";
  await t.db.insert(userSessions).values([
    {
      publicId: baseSessPublicId,
      userId: 1,
      tokenHash: "1".repeat(64),
      csrfSecretEnc: h.deps.crypto.encrypt(csrf1, `user_sessions.csrf:${baseSessPublicId}`),
      authMethod: "local",
      authenticatedAt: now,
      mfaVerifiedAt: now,
      mfaProof: "strong",
      stepUpAt: null,
      createdAt: now,
      lastSeenAt: now,
      absoluteExpiresAt: new Date(now.getTime() + 60 * 86_400_000),
    },
    {
      publicId: stepUpSessPublicId,
      userId: 1,
      tokenHash: "2".repeat(64),
      csrfSecretEnc: h.deps.crypto.encrypt(csrf2, `user_sessions.csrf:${stepUpSessPublicId}`),
      authMethod: "local",
      authenticatedAt: now,
      mfaVerifiedAt: now,
      mfaProof: "strong",
      stepUpAt: now,
      stepUpProof: "strong",
      createdAt: now,
      lastSeenAt: now,
      absoluteExpiresAt: new Date(now.getTime() + 60 * 86_400_000),
    },
  ]);

  adminPrincipal = {
    sessionId: baseSessPublicId,
    userId: 1,
    userPublicId: adminPublicId,
    role: "admin",
    state: "full",
    pendingSteps: [],
    authMethod: "local",
    authenticatedAt: now,
    mfaVerifiedAt: now,
    stepUpAt: null,
    csrfSecret: csrf1,
  };
  adminStepUpPrincipal = {
    ...adminPrincipal,
    sessionId: stepUpSessPublicId,
    csrfSecret: csrf2,
    stepUpAt: now,
  };
});

async function seedCustomer(opts: {
  id: number;
  status?: "active" | "suspended";
  customerRef?: string;
  first?: string;
  last?: string;
}) {
  const publicId = ulid();
  const customerRef = opts.customerRef ?? "RPCUS-A1B2CJJG5";
  await t.db.insert(users).values({
    id: opts.id,
    publicId,
    customerRef,
    role: "customer",
    status: opts.status ?? "suspended",
    ...emailColumns(h.deps.crypto, publicId, `zeus.${opts.id}@synthetic.invalid`),
    ...nameColumns(
      h.deps.crypto,
      publicId,
      `${opts.first ?? "Zeus"} ${opts.last ?? "Greene"}`,
    ),
  });
  return { id: opts.id, publicId, customerRef };
}

async function seedOrder(opts: {
  id: number;
  ownerUserId: number;
  reference: string;
  projectName?: string;
  groupRootOrderId?: number | null;
  lockState?: "none" | "review" | "finalized" | "legal_hold" | "imported_read_only";
}) {
  const publicId = ulid();
  await t.db.insert(orders).values({
    id: opts.id,
    publicId,
    reference: opts.reference,
    ownerUserId: opts.ownerUserId,
    projectName: opts.projectName ?? "Ice Queen",
    groupRootOrderId: opts.groupRootOrderId ?? null,
    lockState: opts.lockState ?? "none",
    workflowVersionId: 1,
    statusKey: "intake",
    subtotalMinor: 1000,
    totalMinor: 1000,
    currency: "USD",
  });
  return { id: opts.id, publicId, reference: opts.reference };
}

describe("trash settings registration", () => {
  it("marks trash.auto_purge_enabled ownerWriteOnly and non-exportable with 30-day defaults", () => {
    expect(TRASH_AUTO_PURGE_ENABLED.ownerWriteOnly).toBe(true);
    expect(TRASH_AUTO_PURGE_ENABLED.exportable).toBe(false);
    expect(TRASH_RETENTION_ORDER_DAYS.ownerWriteOnly).toBe(true);
    expect(TRASH_RETENTION_CUSTOMER_DAYS.ownerWriteOnly).toBe(true);
    expect(TRASH_RETENTION_DEFAULT_DAYS).toBe(30);
  });
});

describe("moveToTrash & restore invariants", () => {
  it("trashes a root order with its group addition, sanitizes reason, and never logs raw reason in audit", async () => {
    const cust = await seedCustomer({ id: 10, status: "active" });
    const root = await seedOrder({ id: 100, ownerUserId: cust.id, reference: "ORD-2026-0100" });
    const child = await seedOrder({
      id: 101,
      ownerUserId: cust.id,
      reference: "ORD-2026-0101",
      groupRootOrderId: root.id,
    });

    const rawSecretNote = "Zeus Greene requested cancellation via phone 555-0100";
    const res = await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: root.publicId,
      reason: `  ${rawSecretNote}\u0007  `,
      idempotencyKey: "idem-move-root-01",
    });

    expect(res.cascadedOrders).toBe(1);
    const trashedEvents = h.audit.named("order.trashed");
    expect(trashedEvents).toHaveLength(2);
    for (const ev of trashedEvents) {
      expect(ev.attributes).toMatchObject({ reason_present: true, trash_batch_id: res.batchId });
      expect(JSON.stringify(ev)).not.toContain("Zeus");
      expect(JSON.stringify(ev)).not.toContain("555-0100");
    }

    // Restoring addition before root is vetoed with ROOT_IN_TRASH
    await expect(
      trash.restore(adminPrincipal, {
        items: [{ kind: "order", publicId: child.publicId, batchId: res.batchId }],
        idempotencyKey: "idem-restore-child-first",
      }),
    ).rejects.toMatchObject({ reasonCode: "ROOT_IN_TRASH" });

    // Restoring root restores the root cleanly
    const restored = await trash.restore(adminPrincipal, {
      items: [{ kind: "order", publicId: root.publicId, batchId: res.batchId }],
      idempotencyKey: "idem-restore-root-ok",
    });
    expect(restored.results[0]?.ok).toBe(true);
  });

  it("requires customer to be suspended before trashing, cascades orders, and blocks order restore while owner is trashed", async () => {
    const activeCust = await seedCustomer({ id: 20, status: "active", customerRef: "RPCUS-ACTV00001" });
    await expect(
      trash.moveToTrash(adminPrincipal, {
        kind: "customer",
        publicId: activeCust.publicId,
        idempotencyKey: "idem-active-cust-refused",
      }),
    ).rejects.toMatchObject({ reasonCode: "CUSTOMER_NOT_SUSPENDED" });

    const suspCust = await seedCustomer({ id: 21, status: "suspended", customerRef: "RPCUS-A1B2CJJG5" });
    const ord = await seedOrder({ id: 201, ownerUserId: suspCust.id, reference: "ORD-2026-0201" });

    const moved = await trash.moveToTrash(adminPrincipal, {
      kind: "customer",
      publicId: suspCust.publicId,
      idempotencyKey: "idem-susp-cust-move",
    });
    expect(moved.cascadedOrders).toBe(1);

    // Order cannot be restored alone while its customer owner is in trash
    await expect(
      trash.restore(adminPrincipal, {
        items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
        idempotencyKey: "idem-restore-ord-owner-trashed",
      }),
    ).rejects.toMatchObject({ reasonCode: "OWNER_IN_TRASH" });

    // Restoring customer restores same-batch orders and keeps customer status suspended
    const restoredCust = await trash.restore(adminPrincipal, {
      items: [{ kind: "customer", publicId: suspCust.publicId, batchId: moved.batchId }],
      idempotencyKey: "idem-restore-cust-cascade",
    });
    expect(restoredCust.results[0]?.ok).toBe(true);
    const [custAfter] = await t.db.select().from(users).where(eq(users.id, suspCust.id));
    expect(custAfter?.status).toBe("suspended");
    expect(custAfter?.trashedAt).toBeNull();
    const [ordAfter] = await t.db.select().from(orders).where(eq(orders.id, ord.id));
    expect(ordAfter?.trashedAt).toBeNull();
  });
});

describe("legal hold veto across trash, customer cascade, purge, and retention", () => {
  it("blocks trashing or purging a held order or its customer, and skips held trashed orders in retention sweep", async () => {
    const cust = await seedCustomer({ id: 30, status: "suspended" });
    const heldOrder = await seedOrder({
      id: 300,
      ownerUserId: cust.id,
      reference: "ORD-2026-0300",
      lockState: "legal_hold",
    });

    await expect(
      trash.moveToTrash(adminPrincipal, {
        kind: "order",
        publicId: heldOrder.publicId,
        idempotencyKey: "idem-hold-order-trash",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "ORDER_ON_LEGAL_HOLD",
      safeMessage: "Release the legal hold first.",
    });

    await expect(
      trash.moveToTrash(adminPrincipal, {
        kind: "customer",
        publicId: cust.publicId,
        idempotencyKey: "idem-hold-cust-trash",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "ORDER_ON_LEGAL_HOLD",
      safeMessage: "Release the legal hold first.",
    });

    // Unlock, move order to trash, then place legal hold while in trash
    await t.db.update(orders).set({ lockState: "none" }).where(eq(orders.id, heldOrder.id));
    const moved = await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: heldOrder.publicId,
      idempotencyKey: "idem-unlocked-order-trash",
    });
    await t.db.update(orders).set({ lockState: "legal_hold" }).where(eq(orders.id, heldOrder.id));

    await expect(
      trash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: heldOrder.publicId, batchId: moved.batchId }],
        confirmation: heldOrder.reference,
        idempotencyKey: "idem-hold-order-purge",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "ORDER_ON_LEGAL_HOLD",
    });

    // Advance clock past 30-day retention; retention sweep skips held order & emits ORDER_ON_LEGAL_HOLD alert without tombstoning
    h.clock.advance(31 * 86_400_000);
    const sweep = await trash.runRetentionCleanup("job-hold-sweep");
    expect(sweep.failed).toBe(0);
    expect(sweep.purged).toBe(0);
    const [stillInTrash] = await t.db.select().from(orders).where(eq(orders.id, heldOrder.id));
    expect(stillInTrash?.purgedAt).toBeNull();
    expect(stillInTrash?.trashedAt).not.toBeNull();
    expect(opsEmitted.some((a) => a.code === "ORDER_ON_LEGAL_HOLD")).toBe(true);
  });
});

describe("resumable fenced purge, fail-closed participant manifest, and unreachable external-copy gate", () => {
  it("fails closed when an expected participant is missing from the registry", async () => {
    const cust = await seedCustomer({ id: 40, status: "active" });
    const ord = await seedOrder({ id: 400, ownerUserId: cust.id, reference: "ORD-2026-0400" });

    const incompleteTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "files", "payments"],
    });
    for (const p of trash.participants()) incompleteTrash.register(p);
    incompleteTrash.init?.();

    const moved = await incompleteTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord.publicId,
      idempotencyKey: "idem-incomplete-move",
    });

    await expect(
      incompleteTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
        confirmation: ord.reference,
        idempotencyKey: "idem-incomplete-purge",
      }),
    ).rejects.toMatchObject({ reasonCode: "TRASH_PARTICIPANT_MISSING" });

    // Manifest module registered WITHOUT a `purge` handler (and not in `manifestNoDataToPurge`) fails closed!
    const noPurgeTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "files", "noPurgeMod"],
    });
    for (const p of trash.participants()) noPurgeTrash.register(p);
    noPurgeTrash.register({ module: "noPurgeMod" });
    noPurgeTrash.init?.();

    await expect(
      noPurgeTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
        confirmation: ord.reference,
        idempotencyKey: "idem-no-purge-handler",
      }),
    ).rejects.toMatchObject({ reasonCode: "TRASH_PARTICIPANT_NO_PURGE_HANDLER" });

    // Explicitly documenting the module in `manifestNoDataToPurge` with a reason permits intentional no-op
    const documentedNoOpTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "files", "documentedNoOp"],
      manifestNoDataToPurge: {
        documentedNoOp: "Synthetic stateless module owns zero order or customer rows.",
      },
    });
    for (const p of trash.participants()) documentedNoOpTrash.register(p);
    documentedNoOpTrash.register({ module: "documentedNoOp" });
    documentedNoOpTrash.init?.();

    const okPurge = await documentedNoOpTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
      confirmation: ord.reference,
      idempotencyKey: "idem-documented-noop-ok",
    });
    expect(okPurge.results[0]?.ok).toBe(true);
  });

  it("checkpoints participant completion on failure and resumes without re-running completed participants", async () => {
    const cust = await seedCustomer({ id: 41, status: "active" });
    const ord = await seedOrder({ id: 401, ownerUserId: cust.id, reference: "ORD-2026-0401" });

    let flakyCalls = 0;
    const earlyCalls = vi.fn(async (): Promise<TrashPurgeResult> => ({ deleted: { earlyRows: 3 } }));
    const flakyParticipant: TrashParticipant = {
      module: "flaky",
      purge: async () => {
        flakyCalls += 1;
        if (flakyCalls === 1) {
          throw new DomainError("UNAVAILABLE", "SYNTHETIC_PARTICIPANT_DOWN", "Temporary downstream outage.");
        }
        return { deleted: { flakyRows: 1 } };
      },
    };

    const resumableTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "early", "flaky"],
    });
    for (const p of trash.participants()) {
      if (p.module === "identity" || p.module === "orders") resumableTrash.register(p);
    }
    resumableTrash.register({ module: "early", purge: earlyCalls });
    resumableTrash.register(flakyParticipant);
    resumableTrash.init?.();

    const moved = await resumableTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord.publicId,
      idempotencyKey: "idem-resume-move",
    });

    await expect(
      resumableTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
        confirmation: ord.reference,
        idempotencyKey: "idem-resume-purge-1",
      }),
    ).rejects.toMatchObject({ reasonCode: "SYNTHETIC_PARTICIPANT_DOWN" });

    expect(earlyCalls).toHaveBeenCalledTimes(1);

    // Purge is in progress: restore must be vetoed
    await expect(
      resumableTrash.restore(adminPrincipal, {
        items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
        idempotencyKey: "idem-restore-during-purge",
      }),
    ).rejects.toMatchObject({ reasonCode: "PURGE_IN_PROGRESS" });

    // Second attempt resumes from checkpoint: `early` is NOT called again!
    const completed = await resumableTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
      confirmation: ord.reference,
      idempotencyKey: "idem-resume-purge-2",
    });
    expect(completed.results[0]?.ok).toBe(true);
    expect(earlyCalls).toHaveBeenCalledTimes(1);
    expect(flakyCalls).toBe(2);

    const [tombstoned] = await t.db.select().from(orders).where(eq(orders.id, ord.id));
    expect(tombstoned?.purgedAt).not.toBeNull();
    expect(tombstoned?.projectName).toBe("Deleted order");
  });

  it("enforces single-order typed acknowledgment for EXTERNAL_COPIES_UNREACHABLE and never forwards it in retention", async () => {
    const cust = await seedCustomer({ id: 42, status: "active" });
    const ord = await seedOrder({ id: 402, ownerUserId: cust.id, reference: "ORD-2026-0402" });
    const connPubId = ulid();

    const seenAckFlags: boolean[] = [];
    const extTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "files"],
    });
    for (const p of trash.participants()) {
      if (p.module === "identity" || p.module === "orders") extTrash.register(p);
    }
    extTrash.register({
      module: "files",
      purge: async (_entity: TrashEntityRef, run: TrashPurgeRun): Promise<TrashPurgeResult> => {
        seenAckFlags.push(Boolean(run.acknowledgedUnreachableCopies));
        if (!run.acknowledgedUnreachableCopies) {
          throw new DomainError(
            "UNAVAILABLE",
            "EXTERNAL_COPIES_UNREACHABLE",
            "External storage destination is unreachable.",
            {
              unreachableCopies: 2,
              unreachableCopyCounts: [`${connPubId}:2`],
            },
          );
        }
        return {
          deleted: { files: 1 },
          kept: { acknowledgedExternalCopies: 2 },
        };
      },
    });
    extTrash.init?.();

    const moved = await extTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord.publicId,
      idempotencyKey: "idem-ext-move",
    });

    await expect(
      extTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
        confirmation: ord.reference,
        idempotencyKey: "idem-ext-purge-1",
      }),
    ).rejects.toMatchObject({ reasonCode: "EXTERNAL_COPIES_UNREACHABLE" });

    // Listed row surfaces failed run with unreachableExternalCopies = 2
    const listed = await extTrash.list(adminPrincipal, {
      kind: "order",
      sort: "movedAt",
      dir: "desc",
      limit: 20,
    });
    const row = listed.items.find((r) => r.publicId === ord.publicId);
    expect(row?.state).toBe("failed");
    expect(row?.failureCode).toBe("EXTERNAL_COPIES_UNREACHABLE");
    expect(row?.unreachableExternalCopies).toBe(2);
    const runId = row!.failedRunId!;

    // Retention cleanup never sets acknowledgedUnreachableCopies
    h.clock.advance(31 * 86_400_000);
    // Refresh session expiry & step-up after clock advance
    const freshNow = h.clock.now();
    await t.db
      .update(userSessions)
      .set({
        authenticatedAt: freshNow,
        lastSeenAt: freshNow,
        stepUpAt: freshNow,
        stepUpProof: "strong",
        absoluteExpiresAt: new Date(freshNow.getTime() + 60 * 86_400_000),
      })
      .where(eq(userSessions.publicId, adminStepUpPrincipal.sessionId));
    adminStepUpPrincipal = { ...adminStepUpPrincipal, stepUpAt: freshNow };

    const retentionSweep = await extTrash.runRetentionCleanup("job-ext-never-ack");
    expect(retentionSweep.failed).toBe(1);
    expect(seenAckFlags).toEqual([false, false]);

    // Wrong typed confirmation is rejected
    await expect(
      extTrash.finishLeavingExternalCopies(adminStepUpPrincipal, {
        kind: "order",
        publicId: ord.publicId,
        batchId: moved.batchId,
        runId,
        confirmation: "WRONG-REF",
        idempotencyKey: "idem-ext-wrong-confirm",
      }),
    ).rejects.toMatchObject({ reasonCode: "CONFIRMATION_MISMATCH" });

    // Correct typed order reference records `order.purge_external_left` and completes with keptExternalCopies = 2
    const finished = await extTrash.finishLeavingExternalCopies(adminStepUpPrincipal, {
      kind: "order",
      publicId: ord.publicId,
      batchId: moved.batchId,
      runId,
      confirmation: ord.reference,
      idempotencyKey: "idem-ext-finish-ok",
    });
    expect(finished.keptExternalCopies).toBe(2);
    expect(seenAckFlags).toEqual([false, false, true]);
    const ackAudit = h.audit.named("order.purge_external_left");
    expect(ackAudit).toHaveLength(1);
    expect(ackAudit[0]?.attributes).toMatchObject({
      run_public_id: runId,
      kept_count: 2,
      connection_public_ids: connPubId,
      order_public_id: ord.publicId,
      trash_batch_id: moved.batchId,
    });
  });
});

describe("idempotency cross-batch protection, retention CAS, and router step-up", () => {
  it("rejects reusing an idempotency key after an order enters a new trash batch", async () => {
    const cust = await seedCustomer({ id: 50, status: "active" });
    const ord = await seedOrder({ id: 500, ownerUserId: cust.id, reference: "ORD-2026-0500" });

    const b1 = await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord.publicId,
      idempotencyKey: "idem-batch-1",
    });
    await trash.restore(adminPrincipal, {
      items: [{ kind: "order", publicId: ord.publicId, batchId: b1.batchId }],
      idempotencyKey: "idem-restore-shared-key",
    });

    const b2 = await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord.publicId,
      idempotencyKey: "idem-batch-2",
    });
    expect(b2.batchId).not.toBe(b1.batchId);

    // Replaying `idem-batch-2` on `moveToTrash` returns the same batch idempotently
    const r1 = await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord.publicId,
      idempotencyKey: "idem-batch-2",
    });
    expect(r1.batchId).toBe(b2.batchId);

    // Reusing `idem-restore-shared-key` (bound to `b1.batchId`) against `b2.batchId` fails closed (`IDEMPOTENCY_KEY_REUSED`)
    await expect(
      trash.restore(adminPrincipal, {
        items: [{ kind: "order", publicId: ord.publicId, batchId: b2.batchId }],
        idempotencyKey: "idem-restore-shared-key",
      }),
    ).rejects.toMatchObject({ reasonCode: "IDEMPOTENCY_KEY_REUSED" });

    // Router rejects omitted `batchId` on manual `restore` and `purge`
    const stepUpCaller = makeCaller({
      request: newRequestContext("http"),
      transport: {} as never,
      session: adminStepUpPrincipal,
      services: h.services,
    });
    await expect(
      stepUpCaller.trash.restore({
        items: [{ kind: "order", publicId: ord.publicId } as never],
        idempotencyKey: "idem-missing-batch-restore",
      }),
    ).rejects.toThrow();
    await expect(
      stepUpCaller.trash.purge({
        items: [{ kind: "order", publicId: ord.publicId } as never],
        confirmation: ord.reference,
        idempotencyKey: "idem-missing-batch-purge",
      }),
    ).rejects.toThrow();
  });

  it("atomically links reservation to claim, protects incomplete runs past 24h TTL, refuses cross-fingerprint reuse, and resumes on same-fingerprint retry", async () => {
    const cust = await seedCustomer({ id: 52, status: "active" });
    const ord = await seedOrder({ id: 502, ownerUserId: cust.id, reference: "ORD-2026-0502" });
    const ordOther = await seedOrder({ id: 503, ownerUserId: cust.id, reference: "ORD-2026-0503" });

    let shouldFail = true;
    const failingTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "failingMod"],
    });
    for (const p of trash.participants()) {
      if (p.module === "identity" || p.module === "orders") failingTrash.register(p);
    }
    failingTrash.register({
      module: "failingMod",
      purge: async (_entity, run) => {
        await t.db.transaction(async (tx) => {
          await run.assertCurrentInTx(tx);
        });
        if (shouldFail) {
          throw new DomainError("UNAVAILABLE", "DOWNSTREAM_TIMEOUT", "Downstream timed out.");
        }
        return { deleted: { rows: 1 } };
      },
    });
    failingTrash.init?.();

    const moved1 = await failingTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord.publicId,
      idempotencyKey: "idem-fail-move-1",
    });
    const moved2 = await failingTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ordOther.publicId,
      idempotencyKey: "idem-fail-move-2",
    });

    await expect(
      failingTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ord.publicId, batchId: moved1.batchId }],
        confirmation: ord.reference,
        idempotencyKey: "idem-retained-after-claim",
      }),
    ).rejects.toMatchObject({ reasonCode: "DOWNSTREAM_TIMEOUT" });

    // Verify durable atomic claim <-> reservation link in DB
    const idemRows = await t.db.select().from(trashIdempotencyKeys);
    const linkedIdem = idemRows.find((r) => r.claimedRunPublicId !== null);
    expect(linkedIdem).toBeDefined();
    expect(linkedIdem?.status).toBe("failed");

    // Advance clock > 24 h (25 hours) while run is STILL incomplete (`failed`): 24 h TTL clean-up MUST NOT drop it!
    h.clock.advance(25 * 3_600_000);
    const laterNow = h.clock.now();
    await t.db
      .update(userSessions)
      .set({
        authenticatedAt: laterNow,
        lastSeenAt: laterNow,
        stepUpAt: laterNow,
        stepUpProof: "strong",
        absoluteExpiresAt: new Date(laterNow.getTime() + 60 * 86_400_000),
      })
      .where(inArray(userSessions.publicId, [adminStepUpPrincipal.sessionId, adminPrincipal.sessionId]));
    adminStepUpPrincipal = { ...adminStepUpPrincipal, stepUpAt: laterNow };

    // Reusing the same key for a different item/batch even after 25 hours STILL fails `IDEMPOTENCY_KEY_REUSED`!
    await expect(
      failingTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ordOther.publicId, batchId: moved2.batchId }],
        confirmation: ordOther.reference,
        idempotencyKey: "idem-retained-after-claim",
      }),
    ).rejects.toMatchObject({ reasonCode: "IDEMPOTENCY_KEY_REUSED" });

    // Same-fingerprint retry on the same `idempotencyKey` resumes that exact run and completes once downstream recovers!
    shouldFail = false;
    const resumedSameKey = await failingTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "order", publicId: ord.publicId, batchId: moved1.batchId }],
      confirmation: ord.reference,
      idempotencyKey: "idem-retained-after-claim",
    });
    expect(resumedSameKey.results[0]?.ok).toBe(true);
    expect(resumedSameKey.runIds[0]).toBe(linkedIdem?.claimedRunPublicId);

    // Multi-run bulk idempotency: item 1 completes (`ordOther`), item 2 fails (`ordBulk2`) -> BOTH runs tracked in `claimedRunPublicIds`!
    const ordBulk2 = await seedOrder({ id: 504, ownerUserId: cust.id, reference: "ORD-2026-0504" });
    const movedBulk2 = await failingTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ordBulk2.publicId,
      idempotencyKey: "idem-fail-move-bulk-2",
    });
    let failSecondOnly = true;
    const bulkTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "selectiveBulkMod"],
      runLeaseMs: 10_000,
    });
    for (const p of trash.participants()) {
      if (p.module === "identity" || p.module === "orders") bulkTrash.register(p);
    }
    bulkTrash.register({
      module: "selectiveBulkMod",
      purge: async (entity, run) => {
        await t.db.transaction(async (tx) => {
          await run.assertCurrentInTx(tx);
        });
        if (failSecondOnly && entity.publicId === ordBulk2.publicId) {
          throw new DomainError("UNAVAILABLE", "SECOND_BULK_FAILED", "Second item failed.");
        }
        return { deleted: { rows: 1 } };
      },
    });
    bulkTrash.init?.();

    const bulkPartial = await bulkTrash.purge(adminStepUpPrincipal, {
      items: [
        { kind: "order", publicId: ordOther.publicId, batchId: moved2.batchId },
        { kind: "order", publicId: ordBulk2.publicId, batchId: movedBulk2.batchId },
      ],
      confirmation: "DELETE 2",
      idempotencyKey: "idem-bulk-multi-run",
    });
    expect(bulkPartial.results[0]?.ok).toBe(true);
    expect(bulkPartial.results[1]?.ok).toBe(false);

    // Advance 25h: even though run 1 is `completed`, run 2 is `failed`, so 24h TTL MUST NOT drop `idem-bulk-multi-run`!
    h.clock.advance(25 * 3_600_000);
    const bulkLater = h.clock.now();
    await t.db
      .update(userSessions)
      .set({
        authenticatedAt: bulkLater,
        lastSeenAt: bulkLater,
        stepUpAt: bulkLater,
        stepUpProof: "strong",
        absoluteExpiresAt: new Date(bulkLater.getTime() + 60 * 86_400_000),
      })
      .where(inArray(userSessions.publicId, [adminStepUpPrincipal.sessionId, adminPrincipal.sessionId]));
    adminStepUpPrincipal = { ...adminStepUpPrincipal, stepUpAt: bulkLater };

    // Cross-fingerprint reuse after 25h STILL rejected because run 2 is incomplete!
    await expect(
      bulkTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ordBulk2.publicId, batchId: movedBulk2.batchId }],
        confirmation: ordBulk2.reference,
        idempotencyKey: "idem-bulk-multi-run",
      }),
    ).rejects.toMatchObject({ reasonCode: "IDEMPOTENCY_KEY_REUSED" });

    // If run 2 currently has a live lease (`status = running`), `reserveIdempotency` assesses ALL linked runs (not just run 1!) and rejects `REQUEST_IN_PROGRESS`!
    const [secondRunRow] = await t.db
      .select()
      .from(trashPurgeRuns)
      .where(eq(trashPurgeRuns.entityPublicId, ordBulk2.publicId));
    await t.db
      .update(trashPurgeRuns)
      .set({ status: "running", leaseExpiresAt: new Date(bulkLater.getTime() + 10_000) })
      .where(eq(trashPurgeRuns.id, secondRunRow!.id));
    await expect(
      bulkTrash.purge(adminStepUpPrincipal, {
        items: [
          { kind: "order", publicId: ordOther.publicId, batchId: moved2.batchId },
          { kind: "order", publicId: ordBulk2.publicId, batchId: movedBulk2.batchId },
        ],
        confirmation: "DELETE 2",
        idempotencyKey: "idem-bulk-multi-run",
      }),
    ).rejects.toMatchObject({ reasonCode: "REQUEST_IN_PROGRESS" });

    // Once run 2's lease expires and downstream recovers, same-fingerprint retry resumes run 2 and completes BOTH!
    h.clock.advance(15_000);
    const bulkRecoveredAt = h.clock.now();
    await t.db
      .update(userSessions)
      .set({
        authenticatedAt: bulkRecoveredAt,
        lastSeenAt: bulkRecoveredAt,
        stepUpAt: bulkRecoveredAt,
        stepUpProof: "strong",
        absoluteExpiresAt: new Date(bulkRecoveredAt.getTime() + 60 * 86_400_000),
      })
      .where(inArray(userSessions.publicId, [adminStepUpPrincipal.sessionId, adminPrincipal.sessionId]));
    adminStepUpPrincipal = { ...adminStepUpPrincipal, stepUpAt: bulkRecoveredAt };
    failSecondOnly = false;
    const bulkCompleted = await bulkTrash.purge(adminStepUpPrincipal, {
      items: [
        { kind: "order", publicId: ordOther.publicId, batchId: moved2.batchId },
        { kind: "order", publicId: ordBulk2.publicId, batchId: movedBulk2.batchId },
      ],
      confirmation: "DELETE 2",
      idempotencyKey: "idem-bulk-multi-run",
    });
    expect(bulkCompleted.results.every((r) => r.ok)).toBe(true);

    // Pre-claim `in_progress` crash recovery: simulate a worker that crashed right after `reserveIdempotency` (before any claim tx committed)!
    const ordPreCrash = await seedOrder({ id: 505, ownerUserId: cust.id, reference: "ORD-2026-0505" });
    let crashBeforeClaim = true;
    const preCrashTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders"],
      runLeaseMs: 5_000,
    });
    for (const p of trash.participants()) {
      if (p.module === "identity" || p.module === "orders") preCrashTrash.register(p);
    }
    preCrashTrash.init?.();
    const movedPreCrash = await preCrashTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ordPreCrash.publicId,
      idempotencyKey: "idem-move-pre-crash",
    });

    // Inject a transient error in `isDraining` and simulate `releaseUnmutatedIdempotency` NOT running (hard process crash) by re-inserting/keeping `in_progress`!
    const origJobAdmin = h.services.jobAdmin;
    let holdPreClaimGate!: () => void;
    const preClaimEntered = new Promise<void>((resolve) => {
      holdPreClaimGate = resolve;
    });
    let releasePreClaimHang!: () => void;
    const preClaimHang = new Promise<void>((resolve) => {
      releasePreClaimHang = resolve;
    });
    h.services.jobAdmin = {
      isDraining: async () => {
        if (crashBeforeClaim) {
          holdPreClaimGate();
          await preClaimHang;
          throw new Error("SIMULATED_PRE_CLAIM_CRASH");
        }
        return false;
      },
      maintenance: origJobAdmin!.maintenance,
    } as never;

    const hungPreClaim = preCrashTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "order", publicId: ordPreCrash.publicId, batchId: movedPreCrash.batchId }],
      confirmation: ordPreCrash.reference,
      idempotencyKey: "idem-pre-claim-crash-key",
    });
    await preClaimEntered;

    // While pre-claim `in_progress` lease is active (< 5_000ms), duplicate retry is rejected with `REQUEST_IN_PROGRESS`!
    await expect(
      preCrashTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ordPreCrash.publicId, batchId: movedPreCrash.batchId }],
        confirmation: ordPreCrash.reference,
        idempotencyKey: "idem-pre-claim-crash-key",
      }),
    ).rejects.toMatchObject({ reasonCode: "REQUEST_IN_PROGRESS" });

    // Advance past `runLeaseMs` (6_000ms) while Worker A is still hung pre-claim (simulating dead worker whose cleanup never ran!):
    // Same-fingerprint retry recovers the expired `in_progress` reservation, purges cleanly, and Worker A's late failure cannot delete/overwrite `completed`!
    h.clock.advance(6_000);
    const afterPreCrash = h.clock.now();
    await t.db
      .update(userSessions)
      .set({
        authenticatedAt: afterPreCrash,
        lastSeenAt: afterPreCrash,
        stepUpAt: afterPreCrash,
        stepUpProof: "strong",
        absoluteExpiresAt: new Date(afterPreCrash.getTime() + 60 * 86_400_000),
      })
      .where(eq(userSessions.publicId, adminStepUpPrincipal.sessionId));
    adminStepUpPrincipal = { ...adminStepUpPrincipal, stepUpAt: afterPreCrash };
    crashBeforeClaim = false;

    const recoveredPreClaim = await preCrashTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "order", publicId: ordPreCrash.publicId, batchId: movedPreCrash.batchId }],
      confirmation: ordPreCrash.reference,
      idempotencyKey: "idem-pre-claim-crash-key",
    });
    expect(recoveredPreClaim.results[0]?.ok).toBe(true);

    releasePreClaimHang();
    await expect(hungPreClaim).rejects.toThrow("SIMULATED_PRE_CLAIM_CRASH");
    h.services.jobAdmin = origJobAdmin;

    // Replaying `idem-pre-claim-crash-key` STILL returns the `completed` result (Worker A's late `releaseUnmutatedIdempotency` was fenced by `attemptOwner`!)
    const replayRecovered = await preCrashTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "order", publicId: ordPreCrash.publicId, batchId: movedPreCrash.batchId }],
      confirmation: ordPreCrash.reference,
      idempotencyKey: "idem-pre-claim-crash-key",
    });
    expect(replayRecovered).toEqual(recoveredPreClaim);
  });

  it("enforces exact preview counts, DELETE <N> confirmation, cohort STALE check, and tRPC step-up", async () => {
    const cust = await seedCustomer({ id: 60, status: "active" });
    const ord1 = await seedOrder({ id: 601, ownerUserId: cust.id, reference: "ORD-2026-0601" });
    const ord2 = await seedOrder({ id: 602, ownerUserId: cust.id, reference: "ORD-2026-0602" });

    await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord1.publicId,
      idempotencyKey: "idem-ret-ord1",
    });

    // Advance 10 days: under 30-day default `ord1` is not due, under 7-day proposed `ord1` IS due!
    h.clock.advance(10 * 86_400_000);
    const now = h.clock.now();
    await t.db
      .update(userSessions)
      .set({
        authenticatedAt: now,
        lastSeenAt: now,
        stepUpAt: now,
        stepUpProof: "strong",
        absoluteExpiresAt: new Date(now.getTime() + 60 * 86_400_000),
      })
      .where(eq(userSessions.publicId, adminStepUpPrincipal.sessionId));
    await t.db
      .update(userSessions)
      .set({
        authenticatedAt: now,
        lastSeenAt: now,
        absoluteExpiresAt: new Date(now.getTime() + 60 * 86_400_000),
      })
      .where(eq(userSessions.publicId, adminPrincipal.sessionId));
    adminStepUpPrincipal = { ...adminStepUpPrincipal, stepUpAt: now };

    const preview = await trash.previewSettings(adminPrincipal, {
      autoPurgeEnabled: true,
      orderDays: 7,
      customerDays: 30,
    });
    expect(preview.becomeDue).toBe(1);
    expect(preview.requiresConfirmation).toBe(true);
    expect(preview.confirmationPhrase).toBe("DELETE 1");

    // Base session without step-up is rejected on `trash.settings.update` via tRPC router
    const baseCaller = makeCaller({
      request: newRequestContext("http"),
      transport: {} as never,
      session: adminPrincipal,
      services: h.services,
    });
    await expect(
      baseCaller.trash.settings.update({
        autoPurgeEnabled: true,
        orderDays: 7,
        customerDays: 30,
        expectedVersion: preview.version,
        reviewedDueCount: 1,
        confirmation: "DELETE 1",
        idempotencyKey: "idem-router-no-stepup",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Mutate due cohort (trash ord2 backdated or restore ord1) -> STALE when reviewedDueCount mismatches!
    await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord2.publicId,
      idempotencyKey: "idem-ret-ord2",
    });
    await t.db
      .update(orders)
      .set({ trashedAt: new Date(now.getTime() - 9 * 86_400_000) })
      .where(eq(orders.id, ord2.id));

    const stepUpCaller = makeCaller({
      request: newRequestContext("http"),
      transport: {} as never,
      session: adminStepUpPrincipal,
      services: h.services,
    });

    await expect(
      stepUpCaller.trash.settings.update({
        autoPurgeEnabled: true,
        orderDays: 7,
        customerDays: 30,
        expectedVersion: preview.version,
        reviewedDueCount: 1,
        confirmation: "DELETE 1",
        idempotencyKey: "idem-stale-cohort",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Re-preview sees 2 due items and succeeds with `DELETE 2`
    const preview2 = await stepUpCaller.trash.settings.preview({
      autoPurgeEnabled: true,
      orderDays: 7,
      customerDays: 30,
    });
    expect(preview2.becomeDue).toBe(2);

    const updated = await stepUpCaller.trash.settings.update({
      autoPurgeEnabled: true,
      orderDays: 7,
      customerDays: 30,
      expectedVersion: preview2.version,
      reviewedDueCount: 2,
      confirmation: "DELETE 2",
      idempotencyKey: "idem-ret-update-ok",
    });
    expect(updated.orderDays).toBe(7);
    expect(updated.version).toBe(preview2.version + 1);

    // Disabling auto clean-up is non-destructive (no confirmation required)
    const disabled = await stepUpCaller.trash.settings.update({
      autoPurgeEnabled: false,
      orderDays: 30,
      customerDays: 30,
      expectedVersion: updated.version,
      idempotencyKey: "idem-ret-disable",
    });
    expect(disabled.autoPurgeEnabled).toBe(false);

    // Shortening while disabled is non-destructive (no confirmation required)
    const previewDisabledShorten = await stepUpCaller.trash.settings.preview({
      autoPurgeEnabled: false,
      orderDays: 14,
      customerDays: 14,
    });
    expect(previewDisabledShorten.requiresConfirmation).toBe(false);
    expect(previewDisabledShorten.confirmationPhrase).toBeNull();

    // Enabling auto clean-up when 0 items become due STILL requires `DELETE 0` typed confirmation (D2.8)!
    const previewEnableZero = await stepUpCaller.trash.settings.preview({
      autoPurgeEnabled: true,
      orderDays: 365,
      customerDays: 365,
    });
    expect(previewEnableZero.becomeDue).toBe(0);
    expect(previewEnableZero.requiresConfirmation).toBe(true);
    expect(previewEnableZero.confirmationPhrase).toBe("DELETE 0");

    await expect(
      stepUpCaller.trash.settings.update({
        autoPurgeEnabled: true,
        orderDays: 365,
        customerDays: 365,
        expectedVersion: previewEnableZero.version,
        reviewedDueCount: 0,
        idempotencyKey: "idem-enable-zero-missing-phrase",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const enabledZero = await stepUpCaller.trash.settings.update({
      autoPurgeEnabled: true,
      orderDays: 365,
      customerDays: 365,
      expectedVersion: previewEnableZero.version,
      reviewedDueCount: 0,
      confirmation: "DELETE 0",
      idempotencyKey: "idem-enable-zero-ok",
    });
    expect(enabledZero.autoPurgeEnabled).toBe(true);
    expect(enabledZero.orderDays).toBe(365);
  });
});

describe("durable per-target ownership, pure row-lock participant fence, and retention single-flight progression", () => {
  it("enforces permanent per-target ownership across root/reassigned cascades and supports scoped per-order external-copy acknowledgment", async () => {
    const ownerA = await seedCustomer({ id: 70, status: "suspended", customerRef: "RPCUS-A1B2CJJG5" });
    const ownerB = await seedCustomer({ id: 71, status: "suspended", customerRef: "RPCUS-B2C3DKKH6" });
    const rootOrder = await seedOrder({
      id: 700,
      ownerUserId: ownerA.id,
      reference: "RP-2026-0700",
    });
    // Addition order in rootOrder's group, reassigned to ownerB!
    const reassignedChild = await seedOrder({
      id: 701,
      ownerUserId: ownerB.id,
      reference: "RP-2026-0701",
      groupRootOrderId: rootOrder.id,
    });
    const plainOrderA = await seedOrder({
      id: 702,
      ownerUserId: ownerA.id,
      reference: "RP-2026-0702",
    });

    const connPubId = ulid(h.clock.now().getTime() + 50);
    const srcPubIds = [
      ulid(h.clock.now().getTime() + 51),
      ulid(h.clock.now().getTime() + 52),
      ulid(h.clock.now().getTime() + 53),
    ];
    const copyPubIds = [
      ulid(h.clock.now().getTime() + 61),
      ulid(h.clock.now().getTime() + 62),
      ulid(h.clock.now().getTime() + 63),
    ];
    const seenByOrder = new Map<string, boolean[]>();
    const cascadeTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "files"],
    });
    for (const p of trash.participants()) {
      if (p.module === "identity" || p.module === "orders") cascadeTrash.register(p);
    }
    cascadeTrash.register({
      module: "files",
      purge: async (entity: TrashEntityRef, run: TrashPurgeRun): Promise<TrashPurgeResult> => {
        await t.db.transaction(async (tx) => {
          await run.assertCurrentInTx(tx);
        });
        if (entity.kind !== "order") return { deleted: {} };
        const arr = seenByOrder.get(entity.publicId) ?? [];
        arr.push(Boolean(run.acknowledgedUnreachableCopies));
        seenByOrder.set(entity.publicId, arr);
        // Only `reassignedChild` has unreachable external copies; stamp the per-run `storage_copy_attempts` journal (`21b4149`)!
        if (entity.publicId === reassignedChild.publicId && !run.acknowledgedUnreachableCopies) {
          const jNow = h.clock.now();
          for (let i = 0; i < 3; i += 1) {
            await t.db.insert(storageCopyAttempts).values({
              publicId: ulid(jNow.getTime() + 70 + i),
              kind: "order_file",
              sourcePublicId: srcPubIds[i]!,
              orderPublicId: reassignedChild.publicId,
              connectionPublicId: connPubId,
              jobPublicId: `trash-un:${run.runId}:${copyPubIds[i]!}`,
              attempt: 1,
              state: "not_written",
              errorCode: "EXTERNAL_COPIES_UNREACHABLE",
              createdAt: jNow,
              finishedAt: jNow,
            });
          }
          throw new DomainError(
            "UNAVAILABLE",
            "EXTERNAL_COPIES_UNREACHABLE",
            "External destination rotated.",
            { unreachableCopies: 3, unreachableCopyCounts: [`${connPubId}:3`] },
          );
        }
        return {
          deleted: { files: 1 },
          ...(run.acknowledgedUnreachableCopies ? { kept: { acknowledgedExternalCopies: 3 } } : {}),
        };
      },
    });
    cascadeTrash.init?.();

    const childTrashMove = await cascadeTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: reassignedChild.publicId,
      idempotencyKey: "idem-reassigned-child-trash",
    });
    const custBTrashMove = await cascadeTrash.moveToTrash(adminPrincipal, {
      kind: "customer",
      publicId: ownerB.publicId,
      idempotencyKey: "idem-cust-b-trash",
    });
    const custATrashMove = await cascadeTrash.moveToTrash(adminPrincipal, {
      kind: "customer",
      publicId: ownerA.publicId,
      idempotencyKey: "idem-cust-a-trash",
    });

    // Purging customer A claims `[rootOrder, reassignedChild, plainOrderA, ownerA]` in `trash_purge_run_targets` and halts on `reassignedChild`!
    await expect(
      cascadeTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "customer", publicId: ownerA.publicId, batchId: custATrashMove.batchId }],
        confirmation: ownerA.customerRef,
        idempotencyKey: "idem-purge-cust-a-1",
      }),
    ).rejects.toMatchObject({ reasonCode: "EXTERNAL_COPIES_UNREACHABLE" });

    // Even while failed, `ownerA`'s run exclusively owns `reassignedChild` AND `rootOrder`!
    // Attempting a standalone purge of `reassignedChild` OR `ownerB` fails with `PURGE_ALREADY_OWNED` (never creates a second run)!
    await expect(
      cascadeTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: reassignedChild.publicId, batchId: childTrashMove.batchId }],
        confirmation: reassignedChild.reference,
        idempotencyKey: "idem-competing-child-purge",
      }),
    ).rejects.toMatchObject({ reasonCode: "PURGE_ALREADY_OWNED" });

    await expect(
      cascadeTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "customer", publicId: ownerB.publicId, batchId: custBTrashMove.batchId }],
        confirmation: ownerB.customerRef,
        idempotencyKey: "idem-competing-cust-b-purge",
      }),
    ).rejects.toMatchObject({ reasonCode: "PURGE_ALREADY_OWNED" });

    const allRuns = await t.db.select().from(trashPurgeRuns);
    expect(allRuns).toHaveLength(1);
    const owningRunId = allRuns[0]!.publicId;

    // `trash.list` on customers surfaces `failedRunId`, `failedTargetPublicId` (`reassignedChild`), and `failedTargetReference` (`RP-2026-0701`)!
    const custList = await cascadeTrash.list(adminPrincipal, {
      kind: "customer",
      sort: "movedAt",
      dir: "desc",
      limit: 20,
    });
    const custARow = custList.items.find((r) => r.publicId === ownerA.publicId);
    expect(custARow).toMatchObject({
      state: "failed",
      failureCode: "EXTERNAL_COPIES_UNREACHABLE",
      unreachableExternalCopies: 3,
      failedRunId: owningRunId,
      failedTargetPublicId: reassignedChild.publicId,
      failedTargetReference: reassignedChild.reference,
    });

    // Blanket confirmation with customer ID or root order reference is REJECTED — must type `reassignedChild.reference`!
    await expect(
      cascadeTrash.finishLeavingExternalCopies(adminStepUpPrincipal, {
        kind: "customer",
        publicId: ownerA.publicId,
        batchId: custATrashMove.batchId,
        runId: owningRunId,
        confirmation: ownerA.customerRef,
        idempotencyKey: "idem-blanket-cust-confirm-rejected",
      }),
    ).rejects.toMatchObject({ reasonCode: "CONFIRMATION_MISMATCH" });

    await expect(
      cascadeTrash.finishLeavingExternalCopies(adminStepUpPrincipal, {
        kind: "customer",
        publicId: ownerA.publicId,
        batchId: custATrashMove.batchId,
        runId: owningRunId,
        confirmation: rootOrder.reference,
        idempotencyKey: "idem-wrong-order-confirm-rejected",
      }),
    ).rejects.toMatchObject({ reasonCode: "CONFIRMATION_MISMATCH" });

    // Attempting to acknowledge an incomplete SIBLING order (`plainOrderA`) that has NOT failed is REFUSED (`EXTERNAL_COPIES_ACK_NOT_APPLICABLE`)!
    await expect(
      cascadeTrash.finishLeavingExternalCopies(adminStepUpPrincipal, {
        kind: "customer",
        publicId: ownerA.publicId,
        batchId: custATrashMove.batchId,
        runId: owningRunId,
        targetOrderPublicId: plainOrderA.publicId,
        confirmation: plainOrderA.reference,
        idempotencyKey: "idem-sibling-order-ack-refused",
      }),
    ).rejects.toMatchObject({ reasonCode: "EXTERNAL_COPIES_ACK_NOT_APPLICABLE" });

    // Typing `RP-2026-0701` (`reassignedChild.reference`) scopes acknowledgment ONLY to `reassignedChild` and binds to its exact journal proof stamps!
    const finished = await cascadeTrash.finishLeavingExternalCopies(adminStepUpPrincipal, {
      kind: "customer",
      publicId: ownerA.publicId,
      batchId: custATrashMove.batchId,
      runId: owningRunId,
      targetOrderPublicId: reassignedChild.publicId,
      confirmation: reassignedChild.reference,
      idempotencyKey: "idem-scoped-child-ack-ok",
    });
    expect(finished).toMatchObject({ ok: true, runId: owningRunId, keptExternalCopies: 3 });

    const [childTargetAfter] = await t.db
      .select()
      .from(trashPurgeRunTargets)
      .where(eq(trashPurgeRunTargets.entityPublicId, reassignedChild.publicId));
    const savedProof = JSON.parse(childTargetAfter!.leaveExternalCopiesProofJson ?? "{}") as {
      runId: string;
      orderPublicId: string;
      stamps: string[];
      unreachableTotal: number;
    };
    expect(savedProof.runId).toBe(owningRunId);
    expect(savedProof.orderPublicId).toBe(reassignedChild.publicId);
    expect(savedProof.stamps).toHaveLength(3);
    expect(savedProof.unreachableTotal).toBe(3);

    const extLeftAudits = h.audit.named("order.purge_external_left");
    expect(extLeftAudits).toHaveLength(1);
    expect(extLeftAudits[0]?.attributes).toMatchObject({
      order_public_id: reassignedChild.publicId,
      kept_count: 3,
      connection_public_ids: connPubId,
    });

    // `plainOrderA` (executed AFTER `reassignedChild` in `id ASC`) NEVER received `acknowledgedUnreachableCopies: true`!
    expect(seenByOrder.get(reassignedChild.publicId)).toEqual([false, true]);
    expect(seenByOrder.get(plainOrderA.publicId)).toEqual([false]);
  });

  it("fences takeover in run-first lock order without opposite-lock deadlock and prevents stale worker from overwriting completed idempotency", async () => {
    const cust = await seedCustomer({ id: 80, status: "active" });
    const ord = await seedOrder({ id: 800, ownerUserId: cust.id, reference: "RP-2026-0800" });

    let notifyW1HoldingShare!: () => void;
    const w1HoldingSharePromise = new Promise<void>((resolve) => {
      notifyW1HoldingShare = resolve;
    });
    let releaseW1ToLockTarget!: () => void;
    const w1FirstTxGate = new Promise<void>((resolve) => {
      releaseW1ToLockTarget = resolve;
    });
    let releaseW1BeforeSecondTx!: () => void;
    const w1SecondTxGate = new Promise<void>((resolve) => {
      releaseW1BeforeSecondTx = resolve;
    });

    let w1LockedTargetRow = false;
    let secondDestructiveWriteCommitted = false;
    let participantAttempt = 0;

    const raceTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "destructiveMod"],
      runLeaseMs: 1_000,
      runHeartbeatMs: 60_000,
    });
    for (const part of trash.participants()) {
      if (part.module === "identity" || part.module === "orders") raceTrash.register(part);
    }
    raceTrash.register({
      module: "destructiveMod",
      purge: async (entity, run) => {
        const myAttempt = ++participantAttempt;
        if (myAttempt === 1) {
          // Worker 1 opens an in-flight destructive DB transaction holding `FOR SHARE` on `trash_purge_runs` (`run S`),
          // waits until takeover Worker 2 enters Phase 1 (`run X`), and THEN locks `orders FOR UPDATE` (`target X`)!
          // If Worker 2 had locked `orders` BEFORE `trash_purge_runs`, MySQL would deadlock (`ER_LOCK_DEADLOCK`) right here!
          await t.db.transaction(async (tx) => {
            await run.assertCurrentInTx(tx);
            notifyW1HoldingShare();
            await w1FirstTxGate;
            const [lockedOrd] = await tx
              .select({ id: orders.id })
              .from(orders)
              .where(eq(orders.id, Number(entity.id)))
              .for("update");
            expect(lockedOrd?.id).toBe(ord.id);
            w1LockedTargetRow = true;
          });
          // Wait until Worker 2 finishes taking over and storing `completed` on the shared idempotency key,
          // then attempt a second local DB mutation — MUST fail `PURGE_FENCE_LOST`!
          await w1SecondTxGate;
          await t.db.transaction(async (tx) => {
            await run.assertCurrentInTx(tx);
            secondDestructiveWriteCommitted = true;
          });
          return { deleted: { rows: 1 } };
        }
        // Worker 2 (takeover worker): locks `run S` -> `target X` cleanly under `fencingToken = 2`!
        await t.db.transaction(async (tx) => {
          await run.assertCurrentInTx(tx);
          await tx
            .select({ id: orders.id })
            .from(orders)
            .where(eq(orders.id, Number(entity.id)))
            .for("update");
        });
        return { deleted: { rows: 1 } };
      },
    });
    raceTrash.init?.();

    const moved = await raceTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord.publicId,
      idempotencyKey: "idem-race-move",
    });

    const sharedIdemKey = "idem-race-shared-retry-key";

    const worker1Promise = raceTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
      confirmation: ord.reference,
      idempotencyKey: sharedIdemKey,
    });

    await w1HoldingSharePromise;

    // Advance fake clock past `runLeaseMs` while Worker 1 STILL holds `FOR SHARE` on `trash_purge_runs`!
    h.clock.advance(5_000);
    const later = h.clock.now();
    await t.db
      .update(userSessions)
      .set({
        authenticatedAt: later,
        lastSeenAt: later,
        stepUpAt: later,
        stepUpProof: "strong",
        absoluteExpiresAt: new Date(later.getTime() + 60 * 86_400_000),
      })
      .where(eq(userSessions.publicId, adminStepUpPrincipal.sessionId));
    adminStepUpPrincipal = { ...adminStepUpPrincipal, stepUpAt: later };

    // Start Worker 2 takeover NOW with the SAME `idempotencyKey` while Worker 1's `FOR SHARE` tx is STILL open!
    let worker2Settled = false;
    const worker2Promise = raceTrash
      .purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
        confirmation: ord.reference,
        idempotencyKey: sharedIdemKey,
      })
      .then((res) => {
        worker2Settled = true;
        return res;
      });

    // Give MySQL 60ms: Worker 2 MUST be waiting on `trash_purge_runs FOR UPDATE` (NOT holding `orders FOR UPDATE`)!
    await new Promise((r) => setTimeout(r, 60));
    expect(worker2Settled).toBe(false);
    expect(participantAttempt).toBe(1);

    // Release Worker 1 to acquire `orders FOR UPDATE` (`target X`) and commit -> zero deadlock, then Worker 2 completes!
    releaseW1ToLockTarget();
    const w2Done = await worker2Promise;
    expect(w1LockedTargetRow).toBe(true);
    expect(w2Done.results[0]?.ok).toBe(true);

    const [runAfterTakeover] = await t.db.select().from(trashPurgeRuns);
    expect(runAfterTakeover?.fencingToken).toBe(2);
    expect(runAfterTakeover?.status).toBe("completed");

    // Unblock Worker 1's second transaction: `run.assertCurrentInTx(tx)` fails `PURGE_FENCE_LOST`, and Worker 1 enters `catch -> failIdempotency`!
    releaseW1BeforeSecondTx();
    await expect(worker1Promise).rejects.toMatchObject({ reasonCode: "PURGE_FENCE_LOST" });
    expect(secondDestructiveWriteCommitted).toBe(false);

    // CRITICAL: Verify stale Worker 1's `failIdempotency` did NOT overwrite Worker 2's `completed` reservation, and replaying `sharedIdemKey` succeeds!
    const idemAfterRace = await t.db.select().from(trashIdempotencyKeys);
    const sharedRow = idemAfterRace.find((r) => r.claimedRunPublicId === runAfterTakeover?.publicId);
    expect(sharedRow?.status).toBe("completed");

    const replayedSharedKey = await raceTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "order", publicId: ord.publicId, batchId: moved.batchId }],
      confirmation: ord.reference,
      idempotencyKey: sharedIdemKey,
    });
    expect(replayedSharedKey).toEqual(w2Done);
    expect(replayedSharedKey.results[0]?.ok).toBe(true);

    // Also verify `finishLeavingExternalCopies` (`ack` resume path) obeys `run-first` lock order when an external reader/tx holds `run S` -> `orders X`!
    const ordAckRace = await seedOrder({ id: 802, ownerUserId: cust.id, reference: "RP-2026-0802" });
    const ackConnPubId = ulid(h.clock.now().getTime() + 90);
    const ackTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "files"],
      runLeaseMs: 1_000,
    });
    for (const part of trash.participants()) {
      if (part.module === "identity" || part.module === "orders") ackTrash.register(part);
    }
    ackTrash.register({
      module: "files",
      purge: async (entity, run) => {
        await t.db.transaction(async (tx) => {
          await run.assertCurrentInTx(tx);
        });
        if (!run.acknowledgedUnreachableCopies) {
          const jNow = h.clock.now();
          await t.db.insert(storageCopyAttempts).values({
            publicId: ulid(jNow.getTime() + 91),
            kind: "order_file",
            sourcePublicId: ulid(jNow.getTime() + 92),
            orderPublicId: entity.publicId,
            connectionPublicId: ackConnPubId,
            jobPublicId: `trash-un:${run.runId}:${ulid(jNow.getTime() + 93)}`,
            attempt: 1,
            state: "not_written",
            errorCode: "EXTERNAL_COPIES_UNREACHABLE",
            createdAt: jNow,
            finishedAt: jNow,
          });
          throw new DomainError(
            "UNAVAILABLE",
            "EXTERNAL_COPIES_UNREACHABLE",
            "External copy unreachable.",
            { unreachableCopies: 1, unreachableCopyCounts: [`${ackConnPubId}:1`] },
          );
        }
        return { deleted: { files: 1 }, kept: { acknowledgedExternalCopies: 1 } };
      },
    });
    ackTrash.init?.();
    const movedAck = await ackTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ordAckRace.publicId,
      idempotencyKey: "idem-ack-race-move",
    });
    await expect(
      ackTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ordAckRace.publicId, batchId: movedAck.batchId }],
        confirmation: ordAckRace.reference,
        idempotencyKey: "idem-ack-race-fail",
      }),
    ).rejects.toMatchObject({ reasonCode: "EXTERNAL_COPIES_UNREACHABLE" });

    const [ackRunRow] = await t.db
      .select()
      .from(trashPurgeRuns)
      .where(eq(trashPurgeRuns.entityPublicId, ordAckRace.publicId));

    let notifyAckShareHeld!: () => void;
    const ackShareHeld = new Promise<void>((resolve) => {
      notifyAckShareHeld = resolve;
    });
    let releaseAckShareTx!: () => void;
    const ackShareGate = new Promise<void>((resolve) => {
      releaseAckShareTx = resolve;
    });
    const holdRunThenOrderTx = t.db.transaction(async (tx) => {
      await tx
        .select({ id: trashPurgeRuns.id })
        .from(trashPurgeRuns)
        .where(eq(trashPurgeRuns.id, ackRunRow!.id))
        .for("share");
      notifyAckShareHeld();
      await ackShareGate;
      await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, ordAckRace.id)).for("update");
    });
    await ackShareHeld;

    let ackSettled = false;
    const ackResumePromise = ackTrash
      .finishLeavingExternalCopies(adminStepUpPrincipal, {
        kind: "order",
        publicId: ordAckRace.publicId,
        batchId: movedAck.batchId,
        runId: ackRunRow!.publicId,
        targetOrderPublicId: ordAckRace.publicId,
        confirmation: ordAckRace.reference,
        idempotencyKey: "idem-ack-race-resume",
      })
      .then((res) => {
        ackSettled = true;
        return res;
      });
    await new Promise((r) => setTimeout(r, 60));
    expect(ackSettled).toBe(false);
    releaseAckShareTx();
    await holdRunThenOrderTx;
    const ackFinished = await ackResumePromise;
    expect(ackFinished).toMatchObject({ ok: true, runId: ackRunRow!.publicId, keptExternalCopies: 1 });

    // Also verify background heartbeat timer extends `leaseExpiresAt` during a long step so an active worker is NOT stolen!
    const ordHb = await seedOrder({ id: 801, ownerUserId: cust.id, reference: "RP-2026-0801" });
    const hbTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "longStepMod"],
      runLeaseMs: 1_000,
      runHeartbeatMs: 25,
    });
    for (const part of trash.participants()) {
      if (part.module === "identity" || part.module === "orders") hbTrash.register(part);
    }
    hbTrash.register({
      module: "longStepMod",
      purge: async (_entity, run) => {
        h.clock.advance(400);
        await new Promise((r) => setTimeout(r, 70));
        await t.db.transaction(async (tx) => {
          await run.assertCurrentInTx(tx);
        });
        return { deleted: { rows: 1 } };
      },
    });
    hbTrash.init?.();

    const movedHb = await hbTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ordHb.publicId,
      idempotencyKey: "idem-hb-move",
    });
    const hbDone = await hbTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "order", publicId: ordHb.publicId, batchId: movedHb.batchId }],
      confirmation: ordHb.reference,
      idempotencyKey: "idem-hb-purge",
    });
    expect(hbDone.results[0]?.ok).toBe(true);
  });

  it("operates end-to-end with RP_DB_POOL_SIZE = 1 and real ClaimedJob without self-deadlock", async () => {
    const cust = await seedCustomer({ id: 85, status: "active" });
    const ord1 = await seedOrder({ id: 850, ownerUserId: cust.id, reference: "RP-2026-0850" });
    const ord2 = await seedOrder({ id: 851, ownerUserId: cust.id, reference: "RP-2026-0851" });
    const ord3 = await seedOrder({ id: 852, ownerUserId: cust.id, reference: "RP-2026-0852" });

    const singlePool = mysql.createPool({
      uri: t.url,
      connectionLimit: 1,
      timezone: "Z",
      supportBigNumbers: true,
      charset: "utf8mb4",
    });
    try {
      const singleDb = drizzle(singlePool, { mode: "default" }) as unknown as Db;
      const h1 = createTestDeps({ db: singleDb, now: h.clock.now() });
      // Wire the REAL `JobQueue` (`jobs/queue.ts`) onto the 1-connection pool (`RP_DB_POOL_SIZE = 1`)!
      const realQueue = createJobQueue(h1.deps);
      (h1.deps as { jobs: typeof realQueue }).jobs = realQueue;
      const realEngine = engineFor(realQueue)!;

      h1.services.assurance = h.services.assurance;
      h1.services.jobAdmin = h.services.jobAdmin;
      h1.services.opsAlerts = h.services.opsAlerts;
      h1.services.identity = createIdentityModule(h1.deps);
      const ordTrash1 = createOrderTrash({
        db: singleDb,
        clock: h1.clock,
        services: h1.services,
        workflows: { byVersionId: async () => ({ definition: { states: [] } }) as never },
      });
      h1.services.orders = { trash: ordTrash1 } as never;

      const trash1 = createTrashModule(h1.deps, {
        expectedParticipants: ["identity", "orders", "files"],
      });
      h1.services.trash = trash1;
      h1.services.identity.init?.();
      trash1.register(ordTrash1.participant);
      trash1.register({
        module: "files",
        purge: async (_entity, run) => {
          return singleDb.transaction(async (tx) => {
            await run.assertCurrentInTx(tx);
            return { deleted: { files: 1 } };
          });
        },
      });
      trash1.init?.();

      const m1 = await trash1.moveToTrash(adminPrincipal, {
        kind: "order",
        publicId: ord1.publicId,
        idempotencyKey: "idem-pool1-move-1",
      });
      const p1 = await trash1.purge(adminStepUpPrincipal, {
        items: [{ kind: "order", publicId: ord1.publicId, batchId: m1.batchId }],
        confirmation: ord1.reference,
        idempotencyKey: "idem-pool1-purge-1",
      });
      expect(p1.results[0]?.ok).toBe(true);

      await trash1.moveToTrash(adminPrincipal, {
        kind: "order",
        publicId: ord2.publicId,
        idempotencyKey: "idem-pool1-move-2",
      });
      h1.clock.advance(31 * 86_400_000);

      // Enqueue, claim, and execute `trash.retention_cleanup` through the REAL `JobEngine` & `ClaimedJob` on `connectionLimit: 1`!
      const enq1 = await realQueue.enqueue(TRASH_JOB_RETENTION_CLEANUP, {});
      const claim1 = await realEngine.claim();
      expect(claim1?.job.jobId).toBe(enq1.jobId);
      await realEngine.execute(claim1!);

      const [ord2After] = await t.db.select().from(orders).where(eq(orders.id, ord2.id));
      expect(ord2After?.purgedAt).not.toBeNull();
      const [job1Row] = await t.db.select().from(jobRuns).where(eq(jobRuns.publicId, enq1.jobId));
      expect(job1Row?.state).toBe("completed");

      // Also verify real `ClaimedJob.assertStillOwned(tx)` inside Phase 1 when `job_runs.fencing_token` advances right before item claim!
      const adminNow2 = h1.clock.now();
      await t.db
        .update(userSessions)
        .set({
          authenticatedAt: adminNow2,
          lastSeenAt: adminNow2,
          absoluteExpiresAt: new Date(adminNow2.getTime() + 60 * 86_400_000),
        })
        .where(eq(userSessions.publicId, adminPrincipal.sessionId));
      await trash1.moveToTrash(adminPrincipal, {
        kind: "order",
        publicId: ord3.publicId,
        idempotencyKey: "idem-pool1-move-3",
      });
      h1.clock.advance(31 * 86_400_000);

      const enq2 = await realQueue.enqueue(TRASH_JOB_RETENTION_CLEANUP, {});
      const claim2 = await realEngine.claim();
      expect(claim2?.job.jobId).toBe(enq2.jobId);

      // Wrap ONLY to advance `job_runs.fencing_token` right before the Phase 1 `assertStillOwned(tx)` call (#4: execute -> sweep-claim -> pre-item-renew -> Phase 1),
      // then delegate 100% to the real `ClaimedJob.assertStillOwned(tx)` on `singleDb`!
      const realAssertStillOwned = claim2!.job.assertStillOwned.bind(claim2!.job);
      let realAssertCalls = 0;
      claim2!.job.assertStillOwned = async (passedTx) => {
        realAssertCalls += 1;
        if (realAssertCalls === 4) {
          // Called inside Phase 1 `tx`: `passedTx` MUST be defined! Advance `job_runs.fencing_token` on a separate connection first?
          // Wait: inside Phase 1 `tx`, `job_runs` is NOT locked yet before `realAssertStillOwned(passedTx)` runs, so an autocommit update on `t.db` commits immediately!
          expect(passedTx).toBeDefined();
          await t.db
            .update(jobRuns)
            .set({ fencingToken: claim2!.job.fencingToken + 1 })
            .where(eq(jobRuns.publicId, enq2.jobId));
        }
        return realAssertStillOwned(passedTx);
      };

      await realEngine.execute(claim2!);
      expect(realAssertCalls).toBe(4);
      expect(claim2!.controller.signal.aborted).toBe(true);
      const [ord3After] = await t.db.select().from(orders).where(eq(orders.id, ord3.id));
      expect(ord3After?.purgeStartedAt).toBeNull();
      expect(ord3After?.purgedAt).toBeNull();
    } finally {
      await singlePool.end();
    }
  });

  it("enforces row-fenced single-active sweep, persistent backoff (cap 24h) & single-shot alerts across held/failing items, job lease recheck, and drain gate", async () => {
    const cust = await seedCustomer({ id: 90, status: "active" });
    const failingHead = await seedOrder({ id: 901, ownerUserId: cust.id, reference: "RP-2026-0901" });
    const heldItems = [];
    for (let i = 0; i < 8; i++) {
      heldItems.push(
        await seedOrder({
          id: 910 + i,
          ownerUserId: cust.id,
          reference: `RP-2026-09${10 + i}`,
        }),
      );
    }
    const healthyTail = await seedOrder({ id: 999, ownerUserId: cust.id, reference: "RP-2026-0999" });

    const sweepTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "selectiveFail"],
      sweepLeaseMs: 60_000,
    });
    for (const part of trash.participants()) {
      if (part.module === "identity" || part.module === "orders") sweepTrash.register(part);
    }
    let failHeadCalls = 0;
    sweepTrash.register({
      module: "selectiveFail",
      purge: async (entity: TrashEntityRef, run: TrashPurgeRun) => {
        await t.db.transaction(async (tx) => {
          await run.assertCurrentInTx(tx);
        });
        if (entity.publicId === failingHead.publicId) {
          failHeadCalls += 1;
          throw new DomainError("UNAVAILABLE", "HEAD_ITEM_BROKEN", "Head item storage error.");
        }
        return { deleted: { rows: 1 } };
      },
    });
    sweepTrash.init?.();

    await sweepTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: failingHead.publicId,
      idempotencyKey: "idem-sweep-head",
    });
    for (const hi of heldItems) {
      h.clock.advance(500);
      await sweepTrash.moveToTrash(adminPrincipal, {
        kind: "order",
        publicId: hi.publicId,
        idempotencyKey: `idem-sweep-held-${hi.id}`,
      });
      await t.db.update(orders).set({ lockState: "legal_hold" }).where(eq(orders.id, hi.id));
    }
    h.clock.advance(500);
    await sweepTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: healthyTail.publicId,
      idempotencyKey: "idem-sweep-tail",
    });

    h.clock.advance(31 * 86_400_000);

    // 1. Row-based single-active sweep check: an unexpired `active_slot = 1` row skips with `SWEEP_ALREADY_RUNNING`
    const sweepNow = h.clock.now();
    await t.db.insert(trashCleanupSweeps).values({
      publicId: ulid(sweepNow.getTime()),
      status: "running",
      activeSlot: 1,
      fencingToken: 1,
      leaseOwner: "other-worker",
      leaseExpiresAt: new Date(sweepNow.getTime() + 60_000),
      purgedCount: 0,
      failedCount: 0,
      startedAt: sweepNow,
    });
    const skippedActive = await sweepTrash.runRetentionCleanup("job-single-flight");
    expect(skippedActive.skippedReason).toBe("SWEEP_ALREADY_RUNNING");

    // Advance past the stale sweep's `leaseExpiresAt`: next sweep reclaims `active_slot = 1`!
    h.clock.advance(61_000);

    // 2. Fail-closed if `jobAdmin` drain gate is missing, and skips when `isDraining(tx)` returns true
    const savedJobAdmin = h.services.jobAdmin;
    delete (h.services as { jobAdmin?: unknown }).jobAdmin;
    await expect(sweepTrash.runRetentionCleanup("job-missing-drain-gate")).rejects.toMatchObject({
      reasonCode: "MAINTENANCE_GATE_UNAVAILABLE",
    });

    let sawTxInIsDraining = false;
    h.services.jobAdmin = {
      isDraining: async (passedTx?: unknown) => {
        if (passedTx) sawTxInIsDraining = true;
        return true;
      },
      maintenance: { customerAccess: async () => ({ active: false, message: null, updatedAt: null }) },
    } as never;
    const drainSkip = await sweepTrash.runRetentionCleanup("job-draining");
    expect(drainSkip.skippedReason).toBe("WORKER_DRAINING");
    expect(sawTxInIsDraining).toBe(true);
    h.services.jobAdmin = savedJobAdmin;

    // 3. Sweep 1 progresses past `failingHead` AND all 8 `heldItems` to purge `healthyTail`, rechecking `jobFence` before EVERY target!
    opsEmitted = [];
    let leaseChecks = 0;
    let everySweepCheckPassedTx = true;
    const abortCtrl = new AbortController();
    const sweep1 = await sweepTrash.runRetentionCleanup("job-fair-sweep-1", {
      signal: abortCtrl.signal,
      assertStillOwned: async (passedTx) => {
        leaseChecks += 1;
        if (!passedTx) everySweepCheckPassedTx = false;
      },
    });
    expect(everySweepCheckPassedTx).toBe(true);
    expect(leaseChecks).toBeGreaterThanOrEqual(10);
    expect(sweep1.failed).toBe(1);
    expect(sweep1.purged).toBe(1);
    expect(failHeadCalls).toBe(1);

    const legalHoldAlertsAfterSweep1 = opsEmitted.filter((a) => a.code === "ORDER_ON_LEGAL_HOLD");
    expect(legalHoldAlertsAfterSweep1).toHaveLength(heldItems.length);

    const [tailAfter] = await t.db.select().from(orders).where(eq(orders.id, healthyTail.id));
    expect(tailAfter?.purgedAt).not.toBeNull();

    // 4. Immediate Sweep 2 skips ALL held items AND `failingHead` in SQL (`due === 0`, `0` new alerts, `failHeadCalls` stays 1)!
    const sweep2 = await sweepTrash.runRetentionCleanup("job-fair-sweep-2");
    expect(sweep2.due).toBe(0);
    expect(failHeadCalls).toBe(1);

    // 5. Even after advancing 2 hours (when 1-hour initial deferral elapses), held items re-defer with doubled backoff (2h -> 4h ... -> 24h cap) and DO NOT emit duplicate alerts (`alertedAt` already set)!
    h.clock.advance(2 * 3_600_000);
    await sweepTrash.runRetentionCleanup("job-fair-sweep-3");
    const legalHoldAlertsAfterSweep3 = opsEmitted.filter((a) => a.code === "ORDER_ON_LEGAL_HOLD");
    expect(legalHoldAlertsAfterSweep3).toHaveLength(heldItems.length);

    // 6. Phase 1 atomic sweep lease + exact candidate batch check: if sweep lease is lost right inside Phase 1 (after pre-loop check), claim rolls back cleanly!
    const fencedItem = await seedOrder({ id: 1000, ownerUserId: cust.id, reference: "RP-2026-1000" });
    const latestAdminNow = h.clock.now();
    await t.db
      .update(userSessions)
      .set({
        authenticatedAt: latestAdminNow,
        lastSeenAt: latestAdminNow,
        absoluteExpiresAt: new Date(latestAdminNow.getTime() + 60 * 86_400_000),
      })
      .where(eq(userSessions.publicId, adminPrincipal.sessionId));
    await sweepTrash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: fencedItem.publicId,
      idempotencyKey: "idem-sweep-phase1-fence",
    });
    h.clock.advance(31 * 86_400_000);
    let callNum = 0;
    const fencedSweep = await sweepTrash.runRetentionCleanup("job-phase1-fence-lost", {
      signal: abortCtrl.signal,
      assertStillOwned: async (passedTx) => {
        expect(passedTx).toBeDefined();
        callNum += 1;
        // Pass sweep-claim (`callNum === 1`) and pre-item renew (`callNum === 2`), then fail inside `executePurgeOne` Phase 1 (`callNum === 3`)!
        if (callNum >= 3) {
          throw new Error("JOB_LEASE_STOLEN_BEFORE_CLAIM");
        }
      },
    });
    expect(fencedSweep.purged).toBe(0);
    const [fencedItemAfter] = await t.db.select().from(orders).where(eq(orders.id, fencedItem.id));
    expect(fencedItemAfter?.purgeStartedAt).toBeNull();
    expect(fencedItemAfter?.purgedAt).toBeNull();
  });
});

describe("Increment 16 — customer ID erasure, opaque checkpoints, downstream readers & pre-upgrade resume", () => {
  let e2eDb: TestDb;

  beforeAll(async () => {
    e2eDb = await createTestDb({
      schema: {
        ...schema,
        ...complianceSchema,
        ...acceptanceSchema,
        ...policyNoticesSchema,
        ...policyEnforcementSchema,
        ...paymentsSchema,
      },
    });
  });

  afterAll(() => {
    e2eDb?.cleanup();
  });

  it("erases current and historical customer IDs on purge, persists only ULIDs + keyed fingerprints, blocks reuse, and renders placeholders across downstream readers", async () => {
    const eh = createTestDeps({ db: e2eDb.db });
    eh.services.opsAlerts = { emit: async () => undefined, resolve: async () => true } as never;
    eh.services.assurance = {
      getAssuranceState: async () => ({ mfaEnrolled: true, strongFactorEnrolled: true, totpEnrolled: true, recoveryCodesAcknowledged: true }),
    } as never;
    eh.services.jobAdmin = {
      isDraining: async () => false,
      maintenance: { customerAccess: async () => ({ active: false, message: null, updatedAt: null }) },
    } as never;

    const identity = createIdentityModule(eh.deps);
    eh.services.identity = identity;

    const orderTrash = createOrderTrash({
      db: e2eDb.db,
      clock: eh.clock,
      services: eh.services,
      workflows: { byVersionId: async () => ({ definition: { states: [] } }) as never },
    });
    eh.services.orders = {
      trash: orderTrash,
      listAccessibleOrderIds: async () => ({ all: true as const }),
      assertCanReadOrder: async (_p: SessionPrincipal, pubId: string) => {
        const [o] = await e2eDb.db.select().from(orders).where(eq(orders.publicId, pubId)).limit(1);
        if (!o || o.trashedAt || o.purgedAt) throw new DomainError("NOT_FOUND", "ORDER_NOT_FOUND", "Not found.");
        return {
          id: o.id,
          publicId: o.publicId,
          reference: o.reference,
          ownerUserId: o.ownerUserId,
          ownerPublicId: "",
          statusKey: o.statusKey,
          lockState: o.lockState,
          locked: false,
          readOnlyImported: false,
          accessRole: "admin" as const,
          canWrite: true,
          origin: "portal" as const,
          version: 1,
          workflowVersionId: 1,
        };
      },
      retainedOrderRefInTx: async (txOrDb: Db, orderId: number) => {
        const [o] = await txOrDb.select().from(orders).where(eq(orders.id, orderId)).limit(1);
        if (!o) return null;
        return {
          id: o.id,
          publicId: o.publicId,
          reference: o.reference,
          ownerUserId: o.ownerUserId,
          origin: "portal" as const,
          trashed: o.trashedAt !== null,
          purged: o.purgedAt !== null,
        };
      },
      gates: { registerProvider: () => undefined },
      registerPaymentSummaryProvider: () => undefined,
    } as never;

    const e2eTrash = createTrashModule(eh.deps, {
      expectedParticipants: ["identity", "orders", "compliance", "files"],
    });
    eh.services.trash = e2eTrash;

    const compliance = createComplianceModule(eh.deps);
    eh.services.compliance = compliance;

    await identity.init?.();
    e2eTrash.register(orderTrash.participant);
    e2eTrash.register({ module: "files", summarize: async () => ({}), purge: async () => ({ deleted: {} }) });
    await compliance.init?.();
    e2eTrash.init?.();

    const now = eh.clock.now();
    const e2eAdminPub = ulid(now.getTime() + 10);
    const e2eAdminSessPub = ulid(now.getTime() + 11);
    await e2eDb.db.insert(users).values({
      id: 1,
      publicId: e2eAdminPub,
      role: "admin",
      status: "active",
      emailVerifiedAt: now,
      ...emailColumns(eh.deps.crypto, e2eAdminPub, "admin.inc16@synthetic.invalid"),
      ...nameColumns(eh.deps.crypto, e2eAdminPub, "Admin Operator"),
    });
    await e2eDb.db.insert(userSessions).values({
      publicId: e2eAdminSessPub,
      userId: 1,
      tokenHash: "a".repeat(64),
      csrfSecretEnc: eh.deps.crypto.encrypt("csrf-inc16", `user_sessions.csrf:${e2eAdminSessPub}`),
      authMethod: "local",
      authenticatedAt: now,
      mfaVerifiedAt: now,
      mfaProof: "strong",
      stepUpAt: now,
      stepUpProof: "strong",
      createdAt: now,
      lastSeenAt: now,
      absoluteExpiresAt: new Date(now.getTime() + 60 * 86_400_000),
    });
    const e2eAdmin: SessionPrincipal = {
      sessionId: e2eAdminSessPub,
      userId: 1,
      userPublicId: e2eAdminPub,
      role: "admin",
      state: "full",
      pendingSteps: [],
      authMethod: "local",
      authenticatedAt: now,
      mfaVerifiedAt: now,
      stepUpAt: now,
      csrfSecret: "csrf-inc16",
    };

    // 1. Create synthetic customer John Smithsonville -> generated ID `RPCUS-JOHSMIT-<RAND8>`.
    const created = await identity.admin.createCustomer(e2eAdmin, {
      email: "john.smithsonville@synthetic.invalid",
      nameParts: { firstName: "John", lastName: "Smithsonville", preferredName: null },
    });
    const createdPub = created.customerId;
    const initialRef = created.customerRef!;
    expect(initialRef).toMatch(/^RPCUS-JOHSMIT-[A-Z0-9]{8}$/);

    // 2. Change the customer ID once so both `customer_ref_reservations` and `customer_ref_history` hold plaintext IDs.
    const [custInitial] = await e2eDb.db.select().from(users).where(eq(users.publicId, createdPub));
    const renamedRef = "RPCUS-ZEUGREE-F8DU0JR2";
    await identity.admin.changeReference(e2eAdmin, createdPub, renamedRef, custInitial!.version, "ADMIN_CORRECTION");

    const [custBefore] = await e2eDb.db.select().from(users).where(eq(users.publicId, createdPub));
    expect(custBefore?.customerRef).toBe(renamedRef);

    // 3. Record a policy acceptance row for this customer so we verify Acceptance Log (`list` + `export`) after purge!
    const docPub = ulid();
    const [docIns] = await e2eDb.db.insert(complianceSchema.policyDocuments).values({
      publicId: docPub,
      slug: "terms-inc16",
      title: "Terms of Service",
      audience: "customer",
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    const docId = Number(docIns.insertId);
    const verPub = ulid();
    const [verIns] = await e2eDb.db.insert(complianceSchema.policyVersions).values({
      publicId: verPub,
      documentId: docId,
      versionNumber: 1,
      versionLabel: "v1.0",
      bodyText: "Synthetic terms body.",
      contentHash: "c".repeat(64),
      status: "published",
      effectiveAt: now,
      publishedAt: now,
      publishedByUserId: 1,
      createdAt: now,
      updatedAt: now,
    });
    await e2eDb.db.insert(complianceSchema.policyAcceptances).values({
      publicId: ulid(),
      userId: custBefore!.id,
      documentId: docId,
      policyVersionId: Number(verIns.insertId),
      versionContentHash: "c".repeat(64),
      acceptedAt: now,
      requestId: "req-inc16-acc",
      method: "registration",
      context: "registration",
      createdAt: now,
    });

    // Clear pre-purge admin audit events (`changeReference` audited the admin edit) so we inspect purge persistence cleanly,
    // while keeping DB tables intact.
    eh.audit.events.length = 0;

    // 4. Suspend -> move to trash -> permanently delete using visible `renamedRef` typed confirmation.
    await identity.admin.setCustomerStatus(e2eAdmin, createdPub, "suspended", "POLICY_VIOLATION");
    const moved = await e2eTrash.moveToTrash(e2eAdmin, {
      kind: "customer",
      publicId: createdPub,
      reason: "Customer erasure request",
      idempotencyKey: "idem-inc16-move-1",
    });

    const purgedOut = await e2eTrash.purge(e2eAdmin, {
      items: [{ kind: "customer", publicId: createdPub, batchId: moved.batchId }],
      confirmation: renamedRef,
      idempotencyKey: "idem-inc16-purge-1",
    });
    expect(purgedOut.results).toMatchObject([{ kind: "customer", publicId: createdPub, ok: true }]);

    // 5. Grep-style DB & audit scan: NEITHER `initialRef` NOR `renamedRef` (nor name fragments nor unkeyed fingerprint hash) exists!
    const [
      afterUsers,
      afterReservations,
      afterHistory,
      afterTargets,
      afterRuns,
      afterIdem,
    ] = await Promise.all([
      e2eDb.db.select().from(users).where(eq(users.id, custBefore!.id)),
      e2eDb.db.select().from(customerRefReservations).where(eq(customerRefReservations.userId, custBefore!.id)),
      e2eDb.db.select().from(customerRefHistory).where(eq(customerRefHistory.userId, custBefore!.id)),
      e2eDb.db.select().from(trashPurgeRunTargets),
      e2eDb.db.select().from(trashPurgeRuns),
      e2eDb.db.select().from(trashIdempotencyKeys),
    ]);

    const fullDump = JSON.stringify({
      afterUsers,
      afterReservations,
      afterHistory,
      afterTargets,
      afterRuns,
      afterIdem,
      purgedOut,
      auditEvents: eh.audit.events,
    });
    expect(fullDump).not.toContain(initialRef);
    expect(fullDump).not.toContain(renamedRef);
    expect(fullDump).not.toContain("JOHSMIT");
    expect(fullDump).not.toContain("ZEUGREE");
    expect(fullDump).not.toContain("Smithsonville");

    // Unkeyed SHA-256 of the purge fingerprint MUST NOT match the stored `fingerprint_hash` (keyed HMAC is used instead).
    const unkeyedSha = createHash("sha256")
      .update(
        `trash.fp:purge:${JSON.stringify({
          items: [{ kind: "customer", publicId: createdPub, batchId: moved.batchId }],
          confirmation: renamedRef,
        })}`,
      )
      .digest("hex");
    expect(fullDump).not.toContain(unkeyedSha);

    // Verify exact tombstoned & checkpoint values.
    expect(afterUsers[0]?.customerRef).toBeNull();
    expect(afterUsers[0]?.purgedAt).toBeInstanceOf(Date);
    expect(afterTargets).toHaveLength(1);
    expect(afterTargets[0]?.entityKind).toBe("customer");
    expect(afterTargets[0]?.targetReference).toBe(createdPub);
    expect(afterReservations).toHaveLength(2);
    for (const r of afterReservations) {
      expect(r.reference).toMatch(/^erased:[a-z2-7]{25}$/);
      expect(r.retiredAt).toBeInstanceOf(Date);
    }
    expect(afterHistory).toHaveLength(2); // CREATED + ADMIN_CORRECTION
    for (const hRow of afterHistory) {
      if (hRow.previousReference !== null) {
        expect(hRow.previousReference).toMatch(/^erased:[a-z2-7]{25}$/);
      }
      expect(hRow.newReference).toMatch(/^erased:[a-z2-7]{25}$/);
    }

    // 6. Non-reuse: BOTH `initialRef` and `renamedRef` are permanently refused, and raw `erased:...` tokens are rejected as manual IDs!
    expect(await identity.isCustomerRefAvailable(initialRef)).toBe(false);
    expect(await identity.isCustomerRefAvailable(renamedRef)).toBe(false);
    await expect(
      identity.admin.createCustomer(e2eAdmin, {
        email: "other1@synthetic.invalid",
        nameParts: { firstName: "Ice", lastName: "Queen", preferredName: null },
        customerRef: initialRef,
      }),
    ).rejects.toMatchObject({ reasonCode: "REFERENCE_IN_USE" });
    await expect(
      identity.admin.createCustomer(e2eAdmin, {
        email: "other2@synthetic.invalid",
        nameParts: { firstName: "Ice", lastName: "Queen", preferredName: null },
        customerRef: renamedRef,
      }),
    ).rejects.toMatchObject({ reasonCode: "REFERENCE_IN_USE" });

    const otherLive = await identity.admin.createCustomer(e2eAdmin, {
      email: "other.live@synthetic.invalid",
      nameParts: { firstName: "Ice", lastName: "Queen", preferredName: null },
    });
    const [otherLiveRow] = await e2eDb.db.select().from(users).where(eq(users.publicId, otherLive.customerId));
    await expect(
      identity.admin.changeReference(e2eAdmin, otherLive.customerId, initialRef, otherLiveRow!.version, "ADMIN_CORRECTION"),
    ).rejects.toMatchObject({ reasonCode: "REFERENCE_IN_USE" });
    await expect(
      identity.admin.changeReference(
        e2eAdmin,
        otherLive.customerId,
        afterReservations[0]!.reference,
        otherLiveRow!.version,
        "ADMIN_CORRECTION",
      ),
    ).rejects.toThrow();

    // 7. Downstream readers: Acceptance Log (list + CSV), unfrozen Invoice fallback, Portable export, and Trash Orders tab
    //    NEVER expose an `erased:...` token or either plaintext customer ID!
    await runWithRequestContext(newRequestContext("test"), async () => {
      const acceptanceLog = createAcceptanceLogService(eh.deps);
      const accList = await acceptanceLog.list(e2eAdmin, { limit: 25 });
      expect(accList.items).toHaveLength(1);
      expect(accList.items[0]?.customer).toMatchObject({
        name: "Deleted account",
        email: "",
        customerRef: null,
      });
      const accCsv = await acceptanceLog.export(e2eAdmin, {});
      expect(accCsv.csv).toContain("Deleted account");
      expect(accCsv.csv).not.toContain("erased:");
      expect(accCsv.csv).not.toContain(initialRef);
      expect(accCsv.csv).not.toContain(renamedRef);

      // Seed an imported/retained order + unfrozen invoice tied to the tombstoned customer to exercise unfrozen invoice buyer fallback & Trash Orders tab!
      const tombOrderPub = ulid();
      const [ordIns] = await e2eDb.db.insert(orders).values({
        publicId: tombOrderPub,
        reference: "RP-0001-ICEQUE-P00001",
        ownerUserId: custBefore!.id,
        projectName: "Ice Queen Archive",
        workflowVersionId: 1,
        statusKey: "intake",
        subtotalMinor: 2500,
        totalMinor: 2500,
        currency: "USD",
        trashedAt: now,
        trashBatchId: ulid(),
      });
      const unfrozenInvPub = ulid();
      await e2eDb.db.insert(complianceSchema.complianceInvoices).values({
        publicId: unfrozenInvPub,
        invoiceNumber: "INV-2026-880001",
        orderId: Number(ordIns.insertId),
        orderPublicId: tombOrderPub,
        status: "issued",
        origin: "portal",
        currency: "USD",
        subtotalMinor: 2500,
        discountMinor: 0,
        taxMinor: 0,
        totalMinor: 2500,
        issuedAt: now,
        issuerNameSnapshot: "ReadyPackets Synthetic",
        issuerAddressSnapshot: "100 Glacier Way",
        issuerContactSnapshot: "billing@synthetic.invalid",
        createdByUserId: 1,
        createdAt: now,
        updatedAt: now,
      });

      const invDetail = await compliance.invoices.get(e2eAdmin, unfrozenInvPub);
      expect(invDetail.buyer).toEqual({
        name: "Deleted account",
        email: "",
        customerRef: null,
      });
      expect(JSON.stringify(invDetail)).not.toContain("erased:");

      const portableRows = await e2eDb.db.transaction((tx) =>
        identity.portableCustomers(tx, null, 500, [createdPub], { includeTrashed: true }),
      );
      expect(portableRows).toHaveLength(1);
      expect(portableRows[0]).toMatchObject({
        publicId: createdPub,
        name: "Deleted account",
        customerRef: null,
      });
      expect(JSON.stringify(portableRows)).not.toContain("erased:");

      const trashedOrdersList = await e2eTrash.list(e2eAdmin, { kind: "order" });
      const tombOwnedRow = trashedOrdersList.items.find((r) => r.publicId === tombOrderPub);
      expect(tombOwnedRow?.ownerCustomerId).toBe("Deleted account");
      expect(JSON.stringify(trashedOrdersList)).not.toContain("erased:");
    });
  });

  it("resumes failed new and pre-Increment-16 customer purge runs while keeping typed confirmation in-memory and scrubbing legacy target_reference", async () => {
    let failParticipant = true;
    const resumableCustTrash = createTrashModule(h.deps, {
      expectedParticipants: ["identity", "orders", "flakyCustMod"],
      runLeaseMs: 10_000,
    });
    for (const p of trash.participants()) {
      if (p.module === "identity" || p.module === "orders") resumableCustTrash.register(p);
    }
    resumableCustTrash.register({
      module: "flakyCustMod",
      purge: async (entity, run) => {
        await t.db.transaction(async (tx) => {
          await run.assertCurrentInTx(tx);
        });
        if (failParticipant && entity.kind === "customer") {
          throw new DomainError("UNAVAILABLE", "CUST_STEP_TEMP_DOWN", "Temporary downstream error.");
        }
        return { deleted: { extra: 1 } };
      },
    });
    resumableCustTrash.init?.();

    // Part A: New failed customer purge stores ULID in `target_reference`, masks `failedTargetReference` to ULID,
    // still verifies typed visible customer ID on retry, and erases all refs on completion.
    const custA = await h.services.identity.admin.createCustomer(adminStepUpPrincipal, {
      email: "resume.a@synthetic.invalid",
      nameParts: { firstName: "John", lastName: "Smithsonville", preferredName: null },
    });
    const custAPub = custA.customerId;
    const custARef = custA.customerRef!;
    await h.services.identity.admin.setCustomerStatus(adminStepUpPrincipal, custAPub, "suspended", "POLICY_VIOLATION");
    const movedA = await resumableCustTrash.moveToTrash(adminPrincipal, {
      kind: "customer",
      publicId: custAPub,
      idempotencyKey: "idem-inc16-res-move-a",
    });

    await expect(
      resumableCustTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "customer", publicId: custAPub, batchId: movedA.batchId }],
        confirmation: custARef,
        idempotencyKey: "idem-inc16-res-purge-a1",
      }),
    ).rejects.toMatchObject({ reasonCode: "CUST_STEP_TEMP_DOWN" });

    const [targetWhileFailed] = await t.db
      .select()
      .from(trashPurgeRunTargets)
      .where(eq(trashPurgeRunTargets.entityPublicId, custAPub));
    expect(targetWhileFailed?.targetReference).toBe(custAPub);

    const listWhileFailed = await resumableCustTrash.list(adminPrincipal, { kind: "customer" });
    const rowA = listWhileFailed.items.find((r) => r.publicId === custAPub);
    expect(rowA).toMatchObject({
      state: "failed",
      reference: custARef,
      failedTargetPublicId: custAPub,
      failedTargetReference: custAPub,
    });

    // Wrong typed confirmation on retry is still rejected!
    failParticipant = false;
    await expect(
      resumableCustTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "customer", publicId: custAPub, batchId: movedA.batchId }],
        confirmation: "RPCUS-WRONGID-00000000",
        idempotencyKey: "idem-inc16-res-purge-a-wrong",
      }),
    ).rejects.toMatchObject({ reasonCode: "CONFIRMATION_MISMATCH" });

    // Correct visible customer ID resumes the exact run and finishes erasure.
    const resumedA = await resumableCustTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "customer", publicId: custAPub, batchId: movedA.batchId }],
      confirmation: custARef,
      idempotencyKey: "idem-inc16-res-purge-a2",
    });
    expect(resumedA.results).toMatchObject([{ kind: "customer", publicId: custAPub, ok: true }]);
    expect(resumedA.runIds[0]).toBe(rowA?.failedRunId);

    // Part B: Pre-Increment-16 unfinished customer purge run whose `target_reference` still held a legacy plaintext ID
    // AND whose `trash_idempotency_keys` row still held an unkeyed SHA-256 fingerprint remains compatible on SAME-KEY
    // resume, upgrades the idempotency row to the keyed HMAC, and scrubs `target_reference` to `entity_public_id`!
    failParticipant = true;
    const custB = await h.services.identity.admin.createCustomer(adminStepUpPrincipal, {
      email: "resume.b@synthetic.invalid",
      nameParts: { firstName: "Zeus", lastName: "Greene", preferredName: null },
    });
    const custBPub = custB.customerId;
    const custBRef = custB.customerRef!;
    await h.services.identity.admin.setCustomerStatus(adminStepUpPrincipal, custBPub, "suspended", "POLICY_VIOLATION");
    const movedB = await resumableCustTrash.moveToTrash(adminPrincipal, {
      kind: "customer",
      publicId: custBPub,
      idempotencyKey: "idem-inc16-res-move-b",
    });
    const samePurgeKey = "idem-inc16-res-purge-b-same-key";
    await expect(
      resumableCustTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "customer", publicId: custBPub, batchId: movedB.batchId }],
        confirmation: custBRef,
        idempotencyKey: samePurgeKey,
      }),
    ).rejects.toMatchObject({ reasonCode: "CUST_STEP_TEMP_DOWN" });

    // Rewrite BOTH `target_reference` and the durable `trash_idempotency_keys` row to exact pre-Increment-16 format.
    const legacyCheckpointRef = "RPCUS-OLD0001";
    await t.db
      .update(trashPurgeRunTargets)
      .set({ targetReference: legacyCheckpointRef })
      .where(eq(trashPurgeRunTargets.entityPublicId, custBPub));

    const purgeFpPayload = `trash.fp:purge:${JSON.stringify({
      items: [{ kind: "customer", publicId: custBPub, batchId: movedB.batchId }],
      confirmation: custBRef,
    })}`;
    const legacyPurgeSha = createHash("sha256").update(purgeFpPayload).digest("hex");
    const expectedKeyedPurgeFp = h.deps.crypto.pseudonym(purgeFpPayload, "trash.idempotency.fingerprint");
    const purgeKeyHash = createHash("sha256")
      .update(`trash.idem:trash.purge:purge:${samePurgeKey}`)
      .digest("hex");
    const [idemPurgeBefore] = await t.db
      .select()
      .from(trashIdempotencyKeys)
      .where(eq(trashIdempotencyKeys.keyHash, purgeKeyHash));
    expect(idemPurgeBefore).toBeDefined();
    const idemPurgeEnvBefore = JSON.parse(idemPurgeBefore!.responseJson) as Record<string, unknown>;
    await t.db
      .update(trashIdempotencyKeys)
      .set({
        fingerprintHash: legacyPurgeSha,
        responseJson: JSON.stringify({ ...idemPurgeEnvBefore, fingerprintHash: legacyPurgeSha }),
      })
      .where(eq(trashIdempotencyKeys.id, idemPurgeBefore!.id));

    // Even before completion, `trash.list` masks customer `failedTargetReference` to the ULID!
    const listPreUpgrade = await resumableCustTrash.list(adminPrincipal, { kind: "customer" });
    const rowB = listPreUpgrade.items.find((r) => r.publicId === custBPub);
    expect(rowB?.failedTargetReference).toBe(custBPub);

    // Different payload with the SAME pre-upgrade idempotency key MUST still fail `IDEMPOTENCY_KEY_REUSED`!
    await expect(
      resumableCustTrash.purge(adminStepUpPrincipal, {
        items: [{ kind: "customer", publicId: custBPub, batchId: movedB.batchId }],
        confirmation: custARef,
        idempotencyKey: samePurgeKey,
      }),
    ).rejects.toMatchObject({ reasonCode: "IDEMPOTENCY_KEY_REUSED" });

    // Resuming with the SAME `idempotencyKey` and identical payload succeeds, resumes `rowB.failedRunId`,
    // upgrades `trash_idempotency_keys` to the keyed HMAC, and overwrites `target_reference` with `custBPub`!
    failParticipant = false;
    const resumedB = await resumableCustTrash.purge(adminStepUpPrincipal, {
      items: [{ kind: "customer", publicId: custBPub, batchId: movedB.batchId }],
      confirmation: custBRef,
      idempotencyKey: samePurgeKey,
    });
    expect(resumedB.results).toMatchObject([{ kind: "customer", publicId: custBPub, ok: true }]);
    expect(resumedB.runIds[0]).toBe(rowB?.failedRunId);

    const [idemPurgeAfter] = await t.db
      .select()
      .from(trashIdempotencyKeys)
      .where(eq(trashIdempotencyKeys.id, idemPurgeBefore!.id));
    expect(idemPurgeAfter?.fingerprintHash).toBe(expectedKeyedPurgeFp);
    expect(JSON.parse(idemPurgeAfter!.responseJson)).toMatchObject({
      status: "completed",
      fingerprintHash: expectedKeyedPurgeFp,
    });

    const [allUsers, allRes, allHist, allTargets, allIdem] = await Promise.all([
      t.db.select().from(users),
      t.db.select().from(customerRefReservations),
      t.db.select().from(customerRefHistory),
      t.db.select().from(trashPurgeRunTargets),
      t.db.select().from(trashIdempotencyKeys),
    ]);
    const serialized = JSON.stringify({ allUsers, allRes, allHist, allTargets, allIdem });
    expect(serialized).not.toContain(custARef);
    expect(serialized).not.toContain(custBRef);
    expect(serialized).not.toContain(legacyCheckpointRef);
    expect(serialized).not.toContain(legacyPurgeSha);
  });

  it("replays and upgrades pre-upgrade unkeyed SHA-256 idempotency rows on same-key partial restore and unexpired completed requests while preserving batch & payload guards", async () => {
    const owner = await seedCustomer({ id: 20, status: "active" });
    const ord1 = await seedOrder({ id: 201, ownerUserId: owner.id, reference: "RP-2026-LEG001" });
    const ord2 = await seedOrder({ id: 202, ownerUserId: owner.id, reference: "RP-2026-LEG002" });
    const ord3 = await seedOrder({ id: 203, ownerUserId: owner.id, reference: "RP-2026-LEG003" });

    const m1 = await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord1.publicId,
      idempotencyKey: "idem-leg-m1",
    });
    const m2 = await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord2.publicId,
      idempotencyKey: "idem-leg-m2",
    });

    // --- Scenario 1: Partial bulk restore with pre-upgrade unkeyed SHA-256 fingerprint & SAME idempotencyKey ---
    // Restore `ord1` first (simulating a worker that committed item 1's restore + checkpoint before crashing pre-upgrade).
    await trash.restore(adminPrincipal, {
      items: [{ kind: "order", publicId: ord1.publicId, batchId: m1.batchId }],
      idempotencyKey: "idem-leg-seed-ord1-restore",
    });

    const partialRestoreKey = "idem-preupgrade-partial-restore";
    const restoreItems = [
      { kind: "order" as const, publicId: ord1.publicId, batchId: m1.batchId },
      { kind: "order" as const, publicId: ord2.publicId, batchId: m2.batchId },
    ];
    const restoreFpPayload = `trash.fp:restore:${JSON.stringify(restoreItems)}`;
    const legacyRestoreSha = createHash("sha256").update(restoreFpPayload).digest("hex");
    const expectedKeyedRestoreFp = h.deps.crypto.pseudonym(restoreFpPayload, "trash.idempotency.fingerprint");
    const restoreKeyHash = createHash("sha256")
      .update(`trash.idem:trash.manage:restore:${partialRestoreKey}`)
      .digest("hex");
    const now = h.clock.now();
    const expiredMs = now.getTime() - 60_000;
    const [partialIns] = await t.db.insert(trashIdempotencyKeys).values({
      actorUserId: adminPrincipal.userId,
      action: "trash.manage:restore",
      keyHash: restoreKeyHash,
      status: "claimed",
      claimedRunPublicId: null,
      fingerprintHash: legacyRestoreSha,
      responseJson: JSON.stringify({
        status: "in_progress",
        fingerprintHash: legacyRestoreSha,
        batchBindings: {
          [`order:${ord1.publicId}`]: m1.batchId,
          [`order:${ord2.publicId}`]: m2.batchId,
        },
        attemptOwner: "crashed-preupgrade-worker",
        leaseExpiresAtMs: expiredMs,
        restoredItems: {
          [`order:${ord1.publicId}`]: {
            kind: "order",
            publicId: ord1.publicId,
            batchId: m1.batchId,
            ok: true,
          },
        },
      }),
      createdAt: new Date(expiredMs - 10_000),
      updatedAt: new Date(expiredMs - 10_000),
    });

    // Different payload on SAME key still fails `IDEMPOTENCY_KEY_REUSED` and does not upgrade the row.
    await expect(
      trash.restore(adminPrincipal, {
        items: [{ kind: "order", publicId: ord2.publicId, batchId: m2.batchId }],
        idempotencyKey: partialRestoreKey,
      }),
    ).rejects.toMatchObject({ reasonCode: "IDEMPOTENCY_KEY_REUSED" });

    // Identical retry on SAME key resumes from `restoredItems` (ord1 already live, ord2 restored now) and upgrades fingerprint!
    const resumedRestore = await trash.restore(adminPrincipal, {
      items: restoreItems,
      idempotencyKey: partialRestoreKey,
    });
    expect(resumedRestore.restored).toBe(2);
    expect(resumedRestore.results).toEqual([
      { kind: "order", publicId: ord1.publicId, batchId: m1.batchId, ok: true },
      { kind: "order", publicId: ord2.publicId, batchId: m2.batchId, ok: true },
    ]);

    const [partialAfter] = await t.db
      .select()
      .from(trashIdempotencyKeys)
      .where(eq(trashIdempotencyKeys.id, Number(partialIns.insertId)));
    expect(partialAfter?.fingerprintHash).toBe(expectedKeyedRestoreFp);
    expect(JSON.parse(partialAfter!.responseJson)).toMatchObject({
      status: "completed",
      fingerprintHash: expectedKeyedRestoreFp,
    });

    // --- Scenario 2: Unexpired completed request with pre-upgrade unkeyed SHA-256 fingerprint & SAME idempotencyKey ---
    const completedMoveKey = "idem-preupgrade-completed-move";
    const firstMove3 = await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord3.publicId,
      reason: "Archive request",
      idempotencyKey: completedMoveKey,
    });
    const moveFpPayload = `trash.fp:move:${JSON.stringify({
      kind: "order",
      publicId: ord3.publicId,
      reason: "Archive request",
    })}`;
    const legacyCompletedSha = createHash("sha256").update(moveFpPayload).digest("hex");
    const expectedKeyedMoveFp = h.deps.crypto.pseudonym(moveFpPayload, "trash.idempotency.fingerprint");
    const moveKeyHash = createHash("sha256")
      .update(`trash.idem:trash.manage:move_to_trash:${completedMoveKey}`)
      .digest("hex");
    const [compBefore] = await t.db
      .select()
      .from(trashIdempotencyKeys)
      .where(eq(trashIdempotencyKeys.keyHash, moveKeyHash));
    const compEnvBefore = JSON.parse(compBefore!.responseJson) as Record<string, unknown>;
    await t.db
      .update(trashIdempotencyKeys)
      .set({
        fingerprintHash: legacyCompletedSha,
        responseJson: JSON.stringify({ ...compEnvBefore, fingerprintHash: legacyCompletedSha }),
      })
      .where(eq(trashIdempotencyKeys.id, compBefore!.id));

    // Different payload with SAME key -> `IDEMPOTENCY_KEY_REUSED`.
    await expect(
      trash.moveToTrash(adminPrincipal, {
        kind: "order",
        publicId: ord3.publicId,
        reason: "Different reason",
        idempotencyKey: completedMoveKey,
      }),
    ).rejects.toMatchObject({ reasonCode: "IDEMPOTENCY_KEY_REUSED" });

    // Identical replay with SAME key -> returns stored result (`firstMove3`) and atomically upgrades row to keyed HMAC!
    const replayedMove3 = await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord3.publicId,
      reason: "Archive request",
      idempotencyKey: completedMoveKey,
    });
    expect(replayedMove3).toEqual(firstMove3);

    const [compAfter] = await t.db
      .select()
      .from(trashIdempotencyKeys)
      .where(eq(trashIdempotencyKeys.id, compBefore!.id));
    expect(compAfter?.fingerprintHash).toBe(expectedKeyedMoveFp);
    expect(JSON.parse(compAfter!.responseJson)).toMatchObject({
      status: "completed",
      fingerprintHash: expectedKeyedMoveFp,
    });

    // Batch-generation guard (`verifyBatchGenerations`) still holds even if row carried a legacy fingerprint:
    await t.db
      .update(trashIdempotencyKeys)
      .set({
        fingerprintHash: legacyCompletedSha,
        responseJson: JSON.stringify({ ...compEnvBefore, fingerprintHash: legacyCompletedSha }),
      })
      .where(eq(trashIdempotencyKeys.id, compBefore!.id));
    await trash.restore(adminPrincipal, {
      items: [{ kind: "order", publicId: ord3.publicId, batchId: firstMove3.batchId }],
      idempotencyKey: "idem-leg-restore-ord3",
    });
    await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ord3.publicId,
      reason: "Second trash batch",
      idempotencyKey: "idem-leg-move-ord3-b2",
    });
    await expect(
      trash.moveToTrash(adminPrincipal, {
        kind: "order",
        publicId: ord3.publicId,
        reason: "Archive request",
        idempotencyKey: completedMoveKey,
      }),
    ).rejects.toMatchObject({ reasonCode: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("28.2 moveManyToTrash: moves valid orders, skips legal-hold and already-trashed items, audits per item + batch summary with shared correlationId, and enforces idempotency and caps", async () => {
    const cust = await seedCustomer({ id: 9101, customerRef: "RPCUS-BULK0001" });
    const ordOk = await seedOrder({ id: 9201, ownerUserId: cust.id, reference: "RP-BULK-000001" });
    const ordHeld = await seedOrder({ id: 9202, ownerUserId: cust.id, reference: "RP-BULK-000002", lockState: "legal_hold" });
    const ordAlready = await seedOrder({ id: 9203, ownerUserId: cust.id, reference: "RP-BULK-000003" });
    await trash.moveToTrash(adminPrincipal, {
      kind: "order",
      publicId: ordAlready.publicId,
      idempotencyKey: "idem-bulk-pre-trash-03",
    });

    const staffPrincipal: SessionPrincipal = {
      ...adminPrincipal,
      userId: 999,
      userPublicId: ulid(),
      role: "staff",
    };
    await expect(
      trash.moveManyToTrash(staffPrincipal, {
        kind: "order",
        publicIds: [ordOk.publicId],
        idempotencyKey: "idem-bulk-staff-denied",
      }),
    ).rejects.toMatchObject({ reasonCode: "ROLE_NOT_PERMITTED" });

    await expect(
      trash.moveManyToTrash(adminPrincipal, {
        kind: "order",
        publicIds: [ordOk.publicId, ordOk.publicId],
        idempotencyKey: "idem-bulk-dup-01",
      }),
    ).rejects.toMatchObject({ reasonCode: "DUPLICATE_TARGETS" });

    const auditBefore = h.audit.events.length;
    const bulkKey = "idem-bulk-move-orders-01";
    const out = await trash.moveManyToTrash(adminPrincipal, {
      kind: "order",
      publicIds: [ordOk.publicId, ordHeld.publicId, ordAlready.publicId],
      reason: "End-of-quarter cleanup",
      idempotencyKey: bulkKey,
    });

    expect(out.moved).toBe(1);
    expect(out.refused).toBe(2);
    expect(out.correlationId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(out.results).toEqual([
      expect.objectContaining({ kind: "order", publicId: ordOk.publicId, ok: true }),
      expect.objectContaining({ kind: "order", publicId: ordHeld.publicId, ok: false, reasonCode: "ORDER_ON_LEGAL_HOLD" }),
      expect.objectContaining({ kind: "order", publicId: ordAlready.publicId, ok: false, reasonCode: "ORDER_ALREADY_IN_TRASH" }),
    ]);

    const newEvents = h.audit.events.slice(auditBefore);
    const perItemEvents = newEvents.filter((e) => e.eventName === "order.trashed");
    const summaryEvents = newEvents.filter((e) => e.eventName === "order.trash.bulk_moved");
    expect(perItemEvents).toHaveLength(3);
    expect(summaryEvents).toHaveLength(1);
    for (const ev of [...perItemEvents, ...summaryEvents]) {
      expect(ev.correlationId).toBe(out.correlationId);
    }
    expect(summaryEvents[0]?.safeCounts).toEqual({ requested: 3, moved: 1, refused: 2 });

    // Idempotent replay returns exact stored result without writing extra audit events.
    const auditAfterFirst = h.audit.events.length;
    const replayed = await trash.moveManyToTrash(adminPrincipal, {
      kind: "order",
      publicIds: [ordOk.publicId, ordHeld.publicId, ordAlready.publicId],
      reason: "End-of-quarter cleanup",
      idempotencyKey: bulkKey,
    });
    expect(replayed).toEqual(out);
    expect(h.audit.events.length).toBe(auditAfterFirst);

    // Same key with different payload is rejected.
    await expect(
      trash.moveManyToTrash(adminPrincipal, {
        kind: "order",
        publicIds: [ordOk.publicId],
        reason: "Different payload",
        idempotencyKey: bulkKey,
      }),
    ).rejects.toMatchObject({ reasonCode: "IDEMPOTENCY_KEY_REUSED" });

    // 101 IDs is refused upfront.
    await expect(
      trash.moveManyToTrash(adminPrincipal, {
        kind: "order",
        publicIds: Array.from({ length: 101 }, () => ulid()),
        idempotencyKey: "idem-bulk-over-cap-101",
      }),
    ).rejects.toMatchObject({ reasonCode: "INVALID_BULK_COUNT" });
  });

  it("28.2 moveManyToTrash: handles unknown id, root+addition cascade in one batch, and non-allowlisted item CONFLICT as per-item refusals", async () => {
    const cust = await seedCustomer({ id: 9102, customerRef: "RPCUS-BULK0002" });
    const root = await seedOrder({ id: 9211, ownerUserId: cust.id, reference: "RP-BULK-000011" });
    const addition = await seedOrder({
      id: 9212,
      ownerUserId: cust.id,
      reference: "RP-BULK-000012",
      groupRootOrderId: root.id,
    });
    const ordRace = await seedOrder({ id: 9213, ownerUserId: cust.id, reference: "RP-BULK-000013" });
    const ordAfter = await seedOrder({ id: 9214, ownerUserId: cust.id, reference: "RP-BULK-000014" });
    const missingId = ulid();

    // Simulate a real item-specific CONFLICT outside the original 5-code list (ORDER_TRASH_STATE_CHANGED) on ordRace.
    const realOrdersTrash = h.services.orders!.trash;
    const wrappedTrashOrderInTx: typeof realOrdersTrash.trashOrderInTx = async (tx, input) => {
      if (input.orderPublicId === ordRace.publicId) {
        throw new DomainError(
          "CONFLICT",
          "ORDER_TRASH_STATE_CHANGED",
          "This order changed while you were working. Refresh and try again.",
        );
      }
      return realOrdersTrash.trashOrderInTx(tx, input);
    };
    h.services.orders = {
      trash: {
        ...realOrdersTrash,
        trashOrderInTx: wrappedTrashOrderInTx,
      },
    } as never;

    const out = await trash.moveManyToTrash(adminPrincipal, {
      kind: "order",
      publicIds: [missingId, root.publicId, addition.publicId, ordRace.publicId, ordAfter.publicId],
      idempotencyKey: "idem-bulk-cascade-and-conflict-01",
    });

    expect(out.moved).toBe(2);
    expect(out.refused).toBe(3);
    expect(out.results).toEqual([
      expect.objectContaining({ kind: "order", publicId: missingId, ok: false, reasonCode: "ORDER_NOT_FOUND" }),
      expect.objectContaining({ kind: "order", publicId: root.publicId, ok: true, cascadedOrders: 1 }),
      expect.objectContaining({ kind: "order", publicId: addition.publicId, ok: false, reasonCode: "ORDER_ALREADY_IN_TRASH" }),
      expect.objectContaining({ kind: "order", publicId: ordRace.publicId, ok: false, reasonCode: "ORDER_TRASH_STATE_CHANGED" }),
      expect.objectContaining({ kind: "order", publicId: ordAfter.publicId, ok: true, cascadedOrders: 0 }),
    ]);
  });
});
