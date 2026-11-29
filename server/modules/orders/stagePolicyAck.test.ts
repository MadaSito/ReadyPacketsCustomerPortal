/**
 * Increment 10 (D2.1 / D2.3): policy acknowledgement on a "Submit and lock" phase, against real MySQL.
 * One test per row of the D2.3 table, plus fail-closed (alert, nothing submitted), stale text, typed name,
 * reopen-asks-again, the workspace DTO (evidence; no receipt id for grantees) and the draft rules.
 * All data SYNTHETIC (Zeus Greene, RPCUS-A1B2CJJG5, project "Ice Queen").
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { stageAcknowledgementSchema, type StageAcknowledgement } from "../../../shared/workflowStages.js";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import type { PhaseAcceptanceInput, PhasePolicyInfo } from "./gates.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
import { ordersRouter } from "./router.js";
import { orders, orderStageProgress, orderWorkflowDrafts, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { STANDARD_V3_DEFINITION } from "./stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";
import { validateDraft, toDraft } from "./workflowDesign.js";
import { workflowDefinitionSchema } from "./workflowTypes.js";

const POLICY_ID = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
const VERSION_ID = "01JYYYYYYYYYYYYYYYYYYYYYYY";
const TEXT_SHA = "a".repeat(64);
const STAGE = "phase_1_intake";

let t: TestDb;
let h: TestHarness;
let mod: OrdersModule;
let admin: TestUser;
let customer: TestUser;
let policyInfo: PhasePolicyInfo = { available: true, title: "Ice Queen terms", versionId: VERSION_ID, versionNumber: 3, effectiveAt: "2026-11-01T00:00:00.000Z", textSha256: TEXT_SHA };
let withPorts = true;
let acceptRace = false;
const firstAcceptedAt = new Map<string, Date>();
const receiptIds = new Map<string, string>();
const receipts = new Map<string, { policyTitle: string; versionNumber: number; acceptedAt: string }>();
const accepted: PhaseAcceptanceInput[] = [];
const rollbackTasks: string[] = [];
const alerts: { dedupKey: string; code: string; title: string; severity: string }[] = [];

const caller = createCallerFactory(ordersRouter);
const as = (session: SessionPrincipal) => caller({ services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
const code = (error: unknown) => {
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof DomainError ? `${cause.code}:${cause.reasonCode}` : String(error);
};
async function expectCode(promise: Promise<unknown>, expected: string) {
  try {
    await promise;
  } catch (error) {
    expect(code(error)).toBe(expected);
    return;
  }
  throw new Error(`expected ${expected}`);
}

/** A pinned format-3 version whose phase 1 asks `ack`, and a paid order of `customer` sitting in phase 1. */
async function orderWith(ack: StageAcknowledgement, name = "Ice Queen phases") {
  const definition = workflowDefinitionSchema.parse({
    ...STANDARD_V3_DEFINITION,
    stages: STANDARD_V3_DEFINITION.stages!.map((stage) => (stage.key === STAGE ? { ...stage, acknowledgement: ack } : stage)),
  });
  const [workflow] = await t.db.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: `wf_${ulid().toLowerCase().slice(-10)}`, name }).$returningId();
  const [pinned] = await t.db.insert(orderWorkflowVersions).values({ publicId: ulid(), workflowId: workflow!.id, versionNumber: 1, createdByUserId: admin.id, definition }).$returningId();
  const orderId = ulid();
  await t.db.insert(orders).values({
    publicId: orderId, reference: orderId, projectName: "Ice Queen", ownerUserId: customer.id, workflowVersionId: pinned!.id,
    statusKey: "awaiting_payment", subtotalMinor: 1000, totalMinor: 1000, currency: "USD", paymentState: "unpaid",
  });
  await t.db.transaction((tx) =>
    mod.payments.onInvoicePaidInTx({ orderPublicId: orderId, invoicePublicId: ulid(), paidAt: h.clock.now(), method: "manual", amountMinor: 1000, currency: "USD" }, tx));
  const buyer = as(customer.principal);
  const workspace = await buyer.stages.workspace({ orderId });
  expect(workspace.currentStageKey).toBe(STAGE);
  const phase = workspace.stages.find((stage) => stage.key === STAGE)!;
  const progress = async () => (await t.db.select().from(orderStageProgress).where(and(eq(orderStageProgress.workflowVersionId, pinned!.id), eq(orderStageProgress.stageKey, STAGE))))[0];
  const submit = (extra: { ack?: { accepted: true; textSha256: string }; policyAck?: { policyVersionId: string; textSha256: string; typedName?: string } } = {}) =>
    buyer.stages.submit({ orderId, stageKey: STAGE, expectedVersion: workspace.version, ...extra });
  return { orderId, versionId: pinned!.id, phase, submit, progress, buyer };
}

const noteAck = (sha: string | null) => ({ accepted: true as const, textSha256: sha ?? "" });
const policyAck = (extra: { typedName?: string } = {}) => ({ policyVersionId: VERSION_ID, textSha256: TEXT_SHA, ...extra });
const submittedEvents = () => h.audit.events.filter((event) => event.eventName === "order.stage.submitted");

beforeAll(async () => {
  t = await createTestDb({ schema: ordersTestSchema });
  h = createTestDeps({ db: t.db });
  mod = createOrdersModule(h.deps);
  Object.assign(h.services, {
    orders: mod,
    identity: fakeIdentity(h, t.db),
    opsAlerts: { emit: async (alert: { dedupKey: string; code: string; title: string; severity: string }) => void alerts.push(alert) },
  });
  mod.gates.registerProvider("acceptance", {
    async assertMet() {},
    get phasePolicy() {
      return withPorts ? async () => policyInfo : undefined;
    },
    get acceptPhaseInTx() {
      return withPorts
        ? async (input: PhaseAcceptanceInput) => {
            // The provider's locked re-read lost a race with an archive / audience change.
            if (acceptRace) throw new DomainError("CONFLICT", "POLICY_UNAVAILABLE", "This policy is not available.");
            if (input.typedName === "Not Zeus") {
              throw new DomainError("VALIDATION", "SIGNER_NAME_MISMATCH", "The typed name does not match your account name.");
            }
            const key = `${input.orderId}:${input.stageKey}:${input.policyVersionId}`;
            const duplicate = firstAcceptedAt.has(key);
            if (!duplicate) firstAcceptedAt.set(key, h.clock.now());
            accepted.push(input);
            const acceptancePublicId = duplicate ? receiptIds.get(key)! : ulid();
            receiptIds.set(key, acceptancePublicId);
            receipts.set(acceptancePublicId, { policyTitle: "Ice Queen terms", versionNumber: 3, acceptedAt: firstAcceptedAt.get(key)!.toISOString() });
            return { acceptancePublicId, versionNumber: 3, duplicate };
          }
        : undefined;
    },
    async phaseAcceptanceDenied({ orderPublicId, error }: { orderPublicId: string; error: unknown }) {
      rollbackTasks.push(`denied:${orderPublicId}:${error instanceof DomainError ? error.reasonCode : "other"}`);
      throw new Error("a provider failure never reaches the customer");
    },
    async phaseAcceptance({ acceptancePublicId }: { acceptancePublicId: string }) {
      return receipts.get(acceptancePublicId) ?? null;
    },
  });
  admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  customer = await insertUser(h, t.db);
}, 120_000);

afterAll(async () => {
  await t?.cleanup();
});

describe("D2.1 definition rules", () => {
  it("absent fields keep today's behaviour; a policy source needs a policy and policy ≠ none; policy fields refused for a note", () => {
    expect(stageAcknowledgementSchema.parse({ policy: "required" })).toEqual({ policy: "required" });
    const issues = (value: unknown) => {
      const parsed = stageAcknowledgementSchema.safeParse(value);
      return parsed.success ? [] : parsed.error.issues.map((issue) => (issue as { params?: { code?: string } }).params?.code);
    };
    expect(issues({ policy: "required", source: "policy" })).toEqual(["STAGE_ACK_POLICY_REQUIRED"]);
    expect(issues({ policy: "none", source: "both", policyPublicId: POLICY_ID })).toEqual(["STAGE_ACK_SOURCE_NEEDS_POLICY"]);
    expect(issues({ policy: "required", policyPublicId: POLICY_ID, signatureMode: "typed_name" })).toEqual(["STAGE_ACK_POLICY_NOT_USED", "STAGE_ACK_SIGNATURE_NOT_USED"]);
    expect(issues({ policy: "optional", source: "both", policyPublicId: POLICY_ID, signatureMode: "typed_name" })).toEqual([]);
  });

  it("draft validation names the rule at the acknowledgement field", () => {
    const definition = workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION);
    const draft = toDraft(definition);
    const index = draft.stages!.findIndex((stage) => (stage as { key: string }).key === STAGE);
    (draft.stages![index] as { acknowledgement: unknown }).acknowledgement = { policy: "required", source: "policy" };
    expect(validateDraft(draft).map((issue) => `${issue.code}@${issue.path}`)).toContain(`STAGE_ACK_POLICY_REQUIRED@stages.${index}.acknowledgement.policyPublicId`);
  });
});

describe("D2.3 submit table", () => {
  it("required + message: the note as today; recorded as the note hash with source message", async () => {
    const o = await orderWith({ policy: "required" });
    expect(o.phase.acknowledgement).toMatchObject({ policy: "required", source: "message", policyDocument: null, evidence: null });
    await expectCode(o.submit(), "VALIDATION:ACK_REQUIRED");
    await o.submit({ ack: noteAck(o.phase.acknowledgement.textSha256) });
    expect(await o.progress()).toMatchObject({ ackSource: "message", ackTextSha256: o.phase.acknowledgement.textSha256, ackPolicyAcceptancePublicId: null, ackPolicyVersion: null });
    expect(submittedEvents().at(-1)!.attributes).toMatchObject({ ack_source: "message", policy_public_id: "none", policy_version: "none", acceptance_public_id: "none" });
  });

  it("required + policy: policyAck is needed (stale text, typed name checked); the acceptance row is recorded, the note is not", async () => {
    const o = await orderWith({ policy: "required", source: "policy", policyPublicId: POLICY_ID, signatureMode: "typed_name" });
    expect(o.phase.acknowledgement).toMatchObject({ source: "policy", message: null, textSha256: null, policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" } });
    const before = accepted.length;
    await expectCode(o.submit(), "VALIDATION:ACK_POLICY_REQUIRED");
    await expectCode(o.submit({ policyAck: { ...policyAck({ typedName: "Zeus Greene" }), textSha256: "b".repeat(64) } }), "CONFLICT:POLICY_TEXT_CHANGED");
    await expectCode(o.submit({ policyAck: { ...policyAck({ typedName: "Zeus Greene" }), policyVersionId: ulid() } }), "CONFLICT:POLICY_TEXT_CHANGED");
    await expectCode(o.submit({ policyAck: policyAck() }), "VALIDATION:TYPED_NAME_REQUIRED");
    expect(accepted.length).toBe(before);
    await o.submit({ policyAck: policyAck({ typedName: "Zeus Greene" }) });
    const call = accepted.at(-1)!;
    // Trusted association: the pinned phase, policy and mode, never values from the request.
    expect(call).toMatchObject({ orderPublicId: o.orderId, workflowVersionId: o.versionId, stageKey: STAGE, policyPublicId: POLICY_ID, signatureMode: "typed_name", typedName: "Zeus Greene" });
    const row = await o.progress();
    expect(row).toMatchObject({ ackSource: "policy", ackTextSha256: null, ackPolicyVersion: 3 });
    expect(row!.ackPolicyAcceptancePublicId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(submittedEvents().at(-1)!.attributes).toMatchObject({ ack_source: "policy", policy_public_id: POLICY_ID, policy_version: 3, acceptance_public_id: row!.ackPolicyAcceptancePublicId });
    expect(JSON.stringify(submittedEvents().at(-1))).not.toContain("Zeus Greene");
    const evidence = (await o.buyer.stages.workspace({ orderId: o.orderId })).stages.find((stage) => stage.key === STAGE)!.acknowledgement.evidence;
    expect(evidence).toEqual({ acceptancePublicId: row!.ackPolicyAcceptancePublicId, policyTitle: "Ice Queen terms", versionNumber: 3, acceptedAt: expect.any(String) });
  });

  it("required + both: the note and the policy are both needed and both recorded", async () => {
    const o = await orderWith({ policy: "required", source: "both", policyPublicId: POLICY_ID, message: "I confirm the files are final." });
    const sha = o.phase.acknowledgement.textSha256;
    expect(o.phase.acknowledgement).toMatchObject({ source: "both", message: "I confirm the files are final.", policyDocument: { signatureMode: "checkbox" } });
    await expectCode(o.submit({ policyAck: policyAck() }), "VALIDATION:ACK_REQUIRED");
    await expectCode(o.submit({ ack: noteAck(sha) }), "VALIDATION:ACK_POLICY_REQUIRED");
    await o.submit({ ack: noteAck(sha), policyAck: policyAck() });
    expect(await o.progress()).toMatchObject({ ackSource: "both", ackTextSha256: sha, ackPolicyVersion: 3 });
  });

  it("optional: nothing is needed; whatever is sent is recorded", async () => {
    const empty = await orderWith({ policy: "optional", source: "both", policyPublicId: POLICY_ID });
    const calls = accepted.length;
    await empty.submit();
    expect(accepted.length).toBe(calls);
    expect(await empty.progress()).toMatchObject({ ackSource: "both", ackTextSha256: null, ackPolicyAcceptancePublicId: null, ackAt: null });
    const noteOnly = await orderWith({ policy: "optional", source: "both", policyPublicId: POLICY_ID });
    await noteOnly.submit({ ack: noteAck(noteOnly.phase.acknowledgement.textSha256) });
    expect(await noteOnly.progress()).toMatchObject({ ackTextSha256: noteOnly.phase.acknowledgement.textSha256, ackPolicyAcceptancePublicId: null });
    const policyOnly = await orderWith({ policy: "optional", source: "policy", policyPublicId: POLICY_ID });
    await policyOnly.submit({ policyAck: policyAck() });
    expect(await policyOnly.progress()).toMatchObject({ ackTextSha256: null, ackPolicyVersion: 3 });
  });

  it("optional and unavailable: the policy part is left out and the phase submits (no alert)", async () => {
    const o = await orderWith({ policy: "optional", source: "policy", policyPublicId: POLICY_ID });
    policyInfo = { available: false };
    try {
      const calls = accepted.length;
      const alertCount = alerts.length;
      await o.submit({ policyAck: policyAck() });
      expect(accepted.length).toBe(calls);
      expect(alerts.length).toBe(alertCount);
      expect(await o.progress()).toMatchObject({ state: "submitted", ackPolicyAcceptancePublicId: null });
    } finally {
      policyInfo = { available: true, title: "Ice Queen terms", versionId: VERSION_ID, versionNumber: 3, effectiveAt: "2026-11-01T00:00:00.000Z", textSha256: TEXT_SHA };
    }
  });

  it("none: nothing is needed; ack and policyAck are ignored and nothing is recorded", async () => {
    const o = await orderWith({ policy: "none" });
    const calls = accepted.length;
    await o.submit({ ack: noteAck("0".repeat(64)), policyAck: policyAck() });
    expect(accepted.length).toBe(calls);
    expect(await o.progress()).toMatchObject({ ackPolicy: "none", ackSource: null, ackTextSha256: null, ackAt: null, ackPolicyAcceptancePublicId: null });
    expect(submittedEvents().at(-1)!.attributes).toMatchObject({ ack_source: "none", acknowledged: false });
  });
});

describe("D2.3 fail closed", () => {
  it("required and unavailable: POLICY_UNAVAILABLE with the customer message, one deduplicated warning, nothing submitted", async () => {
    const o = await orderWith({ policy: "required", source: "policy", policyPublicId: POLICY_ID }, "Ice Queen flow");
    policyInfo = { available: false };
    try {
      const alertCount = alerts.length;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await o.submit({ policyAck: policyAck() });
          throw new Error("expected POLICY_UNAVAILABLE");
        } catch (error) {
          expect(code(error)).toBe("CONFLICT:POLICY_UNAVAILABLE");
          expect(((error as { cause: DomainError }).cause).safeMessage).toBe("This phase cannot be submitted right now. Our team has been told.");
        }
      }
      const raised = alerts.slice(alertCount);
      expect(raised).toHaveLength(2);
      expect(new Set(raised.map((alert) => alert.dedupKey)).size).toBe(1);
      expect(raised[0]).toMatchObject({ severity: "warning", code: "PHASE_POLICY_UNAVAILABLE", title: "Policy for phase Phase 1 intake of workflow Ice Queen flow is not available" });
      expect((await o.progress())?.submittedAt ?? null).toBeNull();
    } finally {
      policyInfo = { available: true, title: "Ice Queen terms", versionId: VERSION_ID, versionNumber: 3, effectiveAt: "2026-11-01T00:00:00.000Z", textSha256: TEXT_SHA };
    }
  });

  it("a policy that becomes unavailable under the provider's lock: required fails closed, optional leaves it out", async () => {
    const required = await orderWith({ policy: "required", source: "policy", policyPublicId: POLICY_ID });
    const optional = await orderWith({ policy: "optional", source: "policy", policyPublicId: POLICY_ID });
    acceptRace = true;
    try {
      const alertCount = alerts.length;
      await expectCode(required.submit({ policyAck: policyAck() }), "CONFLICT:POLICY_UNAVAILABLE");
      expect(alerts.length).toBe(alertCount + 1);
      expect((await required.progress())?.submittedAt ?? null).toBeNull();
      await optional.submit({ policyAck: policyAck() });
      expect(await optional.progress()).toMatchObject({ state: "submitted", ackPolicyAcceptancePublicId: null, ackAt: null });
    } finally {
      acceptRace = false;
    }
  });

  it("required and the provider lacks the ports: fail closed the same way", async () => {
    const o = await orderWith({ policy: "required", source: "both", policyPublicId: POLICY_ID });
    withPorts = false;
    try {
      await expectCode(o.submit({ ack: noteAck(o.phase.acknowledgement.textSha256), policyAck: policyAck() }), "CONFLICT:POLICY_UNAVAILABLE");
      expect((await o.progress())?.submittedAt ?? null).toBeNull();
    } finally {
      withPorts = true;
    }
  });
});

describe("D2.2 / D2.3 context, reopen and grantees", () => {
  it("context().phases carries the pinned phase settings, normalised", async () => {
    const o = await orderWith({ policy: "required", source: "policy", policyPublicId: POLICY_ID });
    const context = await mod.gates.context(o.orderId, customer.principal);
    expect(context?.phases?.find((phase) => phase.key === STAGE)).toEqual({
      key: STAGE, customerLabel: "Phase 1 intake", staffLabel: "Phase 1 intake",
      acknowledgement: { policy: "required", source: "policy", policyPublicId: POLICY_ID, signatureMode: "checkbox" },
    });
    // A phase the workspace does not show this customer yet is absent (same not-found for forPhase).
    expect(context?.phases?.some((phase) => phase.key === "phase_2_synthesis")).toBe(false);
    const staffContext = await mod.gates.context(o.orderId, admin.principal);
    expect(staffContext?.phases?.find((phase) => phase.key === "phase_2_synthesis")?.acknowledgement).toEqual({ policy: "none", source: "message", policyPublicId: null, signatureMode: "checkbox" });
  });

  it("a reopened phase asks again on the next submit; an unchanged version reuses the acceptance", async () => {
    const o = await orderWith({ policy: "required", source: "policy", policyPublicId: POLICY_ID });
    await o.submit({ policyAck: policyAck() });
    const first = (await o.progress())!;
    h.clock.advance(60_000);
    const staffSide = as(admin.principal);
    const submitted = await staffSide.stages.workspace({ orderId: o.orderId });
    await staffSide.stages.reopen({ orderId: o.orderId, stageKey: STAGE, expectedVersion: submitted.version, reason: "Customer needs to add one more file.", confirm: true });
    const reopened = await o.buyer.stages.workspace({ orderId: o.orderId });
    const again = { orderId: o.orderId, stageKey: STAGE, expectedVersion: reopened.version };
    await expectCode(o.buyer.stages.submit(again), "VALIDATION:ACK_POLICY_REQUIRED");
    await o.buyer.stages.submit({ ...again, policyAck: policyAck() });
    expect(accepted.at(-1)).toMatchObject({ orderPublicId: o.orderId, stageKey: STAGE });
    const after = (await o.progress())!;
    expect(after.ackPolicyAcceptancePublicId).toBe(first.ackPolicyAcceptancePublicId);
    // ackAt is the new submit time; the evidence date is the receipt's own (original) time.
    expect(after.ackAt!.getTime()).toBe(first.ackAt!.getTime() + 60_000);
    const evidence = (await o.buyer.stages.workspace({ orderId: o.orderId })).stages.find((stage) => stage.key === STAGE)!.acknowledgement.evidence;
    expect(evidence?.acceptedAt).toBe(first.ackAt!.toISOString());
  });

  it("staff cannot submit; a strict input refuses unknown policyAck fields", async () => {
    const o = await orderWith({ policy: "required", source: "policy", policyPublicId: POLICY_ID });
    await expect(as(admin.principal).stages.submit({ orderId: o.orderId, stageKey: STAGE, expectedVersion: 1, policyAck: policyAck() })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      o.buyer.stages.submit({ orderId: o.orderId, stageKey: STAGE, expectedVersion: 1, policyAck: { ...policyAck(), stageKey: "other" } as never }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await o.progress())?.submittedAt ?? null).toBeNull();
  });
});

describe("compliance read ports", () => {
  it("listWorkflowPhasePolicyUsages finds published phases (current version only) and drafts; resolveWorkflowStageLabels maps pinned versions", async () => {
    const usedBy = ulid();
    const { versionId } = await orderWith({ policy: "required", source: "policy", policyPublicId: usedBy }, "Ice Queen usage");
    const [wf] = await t.db.select({ id: orderWorkflows.id, publicId: orderWorkflows.publicId, key: orderWorkflows.workflowKey }).from(orderWorkflows).where(eq(orderWorkflows.name, "Ice Queen usage"));
    await t.db.update(orderWorkflows).set({ currentVersionId: versionId }).where(eq(orderWorkflows.id, wf!.id));
    const draftId = ulid();
    const draftDefinition = { ...STANDARD_V3_DEFINITION, stages: STANDARD_V3_DEFINITION.stages!.map((stage) => (stage.key === STAGE ? { ...stage, acknowledgement: { policy: "optional", source: "both", policyPublicId: usedBy } } : stage)) };
    await t.db.insert(orderWorkflowDrafts).values({ publicId: draftId, workflowKey: "wf_ice_queen_new", name: "Ice Queen new", source: "blank", definition: draftDefinition as never });
    const usages = await mod.listWorkflowPhasePolicyUsages(usedBy);
    expect(usages).toEqual([
      { workflowPublicId: draftId, workflowKey: "wf_ice_queen_new", workflowName: "Ice Queen new", stageKey: STAGE, stageName: "Phase 1 intake", status: "draft", versionNumber: null, draftPublicId: draftId, policyMode: "optional" },
      { workflowPublicId: wf!.publicId, workflowKey: wf!.key, workflowName: "Ice Queen usage", stageKey: STAGE, stageName: "Phase 1 intake", status: "published", versionNumber: 1, draftPublicId: null, policyMode: "required" },
    ]);
    expect(await mod.listWorkflowPhasePolicyUsages(ulid())).toEqual([]);
    const labels = await mod.resolveWorkflowStageLabels([versionId, versionId, 999_999]);
    expect([...labels.keys()]).toEqual([versionId]);
    expect(labels.get(versionId)!.get(STAGE)).toBe("Phase 1 intake");
    expect((await mod.resolveWorkflowStageLabels([])).size).toBe(0);
  });
});

describe("denied-signature hand-off", () => {
  it("a refused submit calls phaseAcceptanceDenied after the rollback with the unchanged error; success never calls it", async () => {
    const { orderId, submit, progress } = await orderWith({ policy: "required", source: "policy", policyPublicId: POLICY_ID, signatureMode: "typed_name" }, "Ice Queen rollback");
    rollbackTasks.length = 0;
    await expectCode(submit({ policyAck: policyAck({ typedName: "Not Zeus" }) }), "VALIDATION:SIGNER_NAME_MISMATCH");
    expect(rollbackTasks).toEqual([`denied:${orderId}:SIGNER_NAME_MISMATCH`]);
    expect((await progress())?.ackAt ?? null).toBeNull();
    await submit({ policyAck: policyAck({ typedName: "Zeus Greene" }) });
    expect(rollbackTasks).toEqual([`denied:${orderId}:SIGNER_NAME_MISMATCH`]);
  });
});
