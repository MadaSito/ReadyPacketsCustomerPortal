/**
 * S27-24 (LD-27-29): `workflow.publish.denied` for every audited refusal of publishDraft, none for the routine or
 * lookup refusals, never without the authenticated session in the request context, and the refusal stands when the
 * audit write fails. All data SYNTHETIC.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { count, eq } from "drizzle-orm";
import { DomainError, forbidden, notFound } from "../../core/errors.js";
import { getRequestContext, newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import { ulid } from "../../core/ids.js";
import type { AuditEventInput, RequestContext, SessionPrincipal } from "../../core/types.js";
import { buildEnvelope } from "../audit/envelope.js";
import type { Services } from "../../container.js";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createActorCheck, type ActorCheck } from "./actor.js";
import { orderWorkflowDrafts, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { STANDARD_V3_DEFINITION } from "./stageModel.js";
import { BLANK_DRAFT, type WorkflowDraftDefinition } from "./workflowDesign.js";
import type * as WorkflowDesignModule from "./workflowDesign.js";
import { DEFAULT_WORKFLOW } from "./workflowTypes.js";
import { createWorkflowService, PUBLISH_DENIED_REASON_CODES, UNSPECIFIED_ISSUE_CODES } from "./workflows.js";
import { fakeIdentity, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";
import type { WorkflowStage } from "../../../shared/workflowStages.js";

/**
 * N-27dq: the phase-parse failure of disabledGatedStageKeysForPublish (WORKFLOW_DRAFT_INVALID without details) is not
 * reachable through a saved draft (the draft check refuses malformed phases first), so this switch makes the real
 * function see malformed phases for one publish. Off by default: every other test uses the real function unchanged.
 */
const designSwitch = vi.hoisted(() => ({ malformedPhases: false }));
vi.mock("./workflowDesign.js", async (importOriginal) => {
  const actual = await importOriginal<typeof WorkflowDesignModule>();
  return {
    ...actual,
    disabledGatedStageKeysForPublish: (definition: Parameters<typeof actual.disabledGatedStageKeysForPublish>[0]) =>
      actual.disabledGatedStageKeysForPublish(
        designSwitch.malformedPhases ? ({ stages: [{ key: "INVALID KEY WITH SPACES!", disabled: true }] } as unknown as typeof definition) : definition,
      ),
  };
});

let t: TestDb;
let h: TestHarness;
let service: ReturnType<typeof createWorkflowService>;
let admin: TestUser;
let adminNoStepUp: TestUser;
let staff: TestUser;
let realActorCheck: ActorCheck;

// Switches for the stubbed dependencies (reset before each test).
let actorRefusal: (() => never) | null = null;
let rulesOn = true;
let targetsWired = true;

const code = (error: unknown) => (error instanceof DomainError ? `${error.code}:${error.reasonCode}` : String(error));
async function expectError(promise: Promise<unknown>, expected: string): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    expect(code(error)).toBe(expected);
    return error;
  }
  throw new Error(`expected ${expected}`);
}

const contextFor = (principal: SessionPrincipal): RequestContext => ({
  ...newRequestContext("test"),
  correlationId: ulid(),
  actor: { userId: principal.userId, role: principal.role, sessionId: principal.sessionId },
});

/** A valid two-status workflow (the blank draft plus its one missing transition). */
function simpleDraft(): WorkflowDraftDefinition {
  const definition = structuredClone(BLANK_DRAFT);
  definition.transitions.push({ from: "submitted", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false });
  return definition;
}

/** The simple workflow with a phase: publishable only while workflow rules are on. */
function rulesDraft(): WorkflowDraftDefinition {
  const definition = simpleDraft();
  definition.phases = [{ key: "intake", label: "Intake" }];
  definition.states = definition.states.map((state) => ({ ...state, phase: "intake" }));
  return definition;
}

/** Three phases; optionally the middle one is a disabled payment phase that is bypassed (needs acknowledgement). */
function stagedDraft(disabledGate: boolean): WorkflowDraftDefinition {
  const base = JSON.parse(JSON.stringify(STANDARD_V3_DEFINITION.stages!)) as WorkflowStage[];
  const none = { uploadDocuments: false, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false };
  const plain = { actions: none, progression: "next" as const, completesOn: "manual" as const, acknowledgement: { policy: "none" as const }, adminTasks: [], disabled: false };
  const stages: WorkflowStage[] = [
    { ...base[0]!, ...plain, key: "intake", customerLabel: "Intake", staffLabel: "Intake", statusKeys: ["submitted"] },
    {
      ...base[1]!,
      ...plain,
      key: "review_step",
      customerLabel: "Review",
      staffLabel: "Review",
      statusKeys: ["in_review"],
      completesOn: disabledGate ? "payment" : "manual",
      disabled: disabledGate ? true : undefined,
    },
    { ...base[2]!, ...plain, key: "done_step", customerLabel: "Completed", staffLabel: "Completed", statusKeys: ["completed"] },
  ];
  const roles = ["staff", "admin"] as ("staff" | "admin" | "customer")[];
  return {
    states: [
      { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", tone: "info" },
      { key: "in_review", label: "In review", customerLabel: "In review", kind: "active", tone: "warning" },
      { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
    ],
    transitions: disabledGate
      ? [
          { from: "submitted", to: "completed", allowedBy: roles, notifyCustomer: true, requiresNote: false },
          { from: "in_review", to: "completed", allowedBy: roles, notifyCustomer: true, requiresNote: false },
        ]
      : [
          { from: "submitted", to: "in_review", allowedBy: roles, notifyCustomer: true, requiresNote: false },
          { from: "in_review", to: "completed", allowedBy: roles, notifyCustomer: true, requiresNote: false },
        ],
    stages,
  };
}

let keySeq = 0;
async function newDraft(definition: WorkflowDraftDefinition, workflowKey = `s27_24_k${++keySeq}`) {
  const created = await service.createDraft(admin.principal, { from: "blank", workflowKey, name: "Synthetic publish denied" });
  const saved = await service.saveDraft(admin.principal, { draftId: created.publicId, expectedVersion: 1, name: "Synthetic publish denied", definition });
  return { draftId: created.publicId, expectedVersion: saved.rowVersion, workflowKey };
}

async function published() {
  const [versions] = await t.db.select({ n: count() }).from(orderWorkflowVersions);
  const [workflows] = await t.db.select({ n: count() }).from(orderWorkflows);
  return { versions: versions!.n, workflows: workflows!.n };
}

function envelopeOf(event: AuditEventInput, request: RequestContext) {
  return buildEnvelope(event, {
    config: { serviceName: "readypackets", installationId: "inst_test", releaseRef: "test", deploymentProfile: "self_hosted" },
    crypto: h.deps.crypto,
    request,
    eventId: ulid(),
    observedAt: h.clock.now(),
    durability: "durable",
  });
}

beforeAll(async () => {
  t = await createTestDb({ schema: ordersTestSchema });
  h = createTestDeps({ db: t.db });
  h.services.identity = fakeIdentity(h, t.db) as unknown as Services["identity"];
  realActorCheck = createActorCheck(h.services, h.deps.clock);
  service = createWorkflowService({
    db: t.db,
    clock: h.deps.clock,
    audit: h.audit,
    actorCheck: async (principal, tx, capability) => {
      if (actorRefusal) actorRefusal();
      return realActorCheck(principal, tx, capability);
    },
    rulesEnabled: async () => rulesOn,
    get checkStageTargets() {
      return targetsWired ? async () => [] : undefined;
    },
    phasePolicyAvailable: async () => true,
  });
  admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  adminNoStepUp = await insertUser(h, t.db, { role: "admin" });
  staff = await insertUser(h, t.db, { role: "staff", stepUp: true });
});
afterAll(() => t.cleanup());
beforeEach(() => {
  h.audit.failRecords = false;
  h.audit.clear();
  actorRefusal = null;
  rulesOn = true;
  targetsWired = true;
  designSwitch.malformedPhases = false;
});

interface AuditedCase {
  reason: string;
  expected: string;
  /** Prepares the refusal; returns who publishes what, and the draft's workflow public id (or "none"). */
  setup: () => Promise<{ principal: SessionPrincipal; draftId: string; expectedVersion: number; workflowPublicId: string; resourceLoaded: boolean }>;
}

const actorCase = (reason: string, expected: string, refusal: (() => never) | null, who: () => TestUser): AuditedCase => ({
  reason,
  expected,
  setup: async () => {
    const draft = await newDraft(simpleDraft());
    actorRefusal = refusal;
    return { principal: who().principal, draftId: draft.draftId, expectedVersion: draft.expectedVersion, workflowPublicId: "none", resourceLoaded: false };
  },
});

const AUDITED: AuditedCase[] = [
  {
    reason: "WORKFLOW_DRAFT_INVALID",
    expected: "VALIDATION:WORKFLOW_DRAFT_INVALID",
    setup: async () => {
      const draft = await newDraft(BLANK_DRAFT);
      return { principal: admin.principal, draftId: draft.draftId, expectedVersion: draft.expectedVersion, workflowPublicId: "none", resourceLoaded: true };
    },
  },
  actorCase("ACTOR_NOT_AUTHORIZED", "FORBIDDEN:ACTOR_NOT_AUTHORIZED", null, () => staff),
  actorCase("ACTOR_UNVERIFIABLE", "FORBIDDEN:ACTOR_UNVERIFIABLE", () => { throw forbidden("ACTOR_UNVERIFIABLE"); }, () => admin),
  actorCase(
    "ACCOUNT_STEP_PENDING",
    "REMEDIATION_REQUIRED:ACCOUNT_STEP_PENDING",
    () => { throw new DomainError("REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING", "Please finish securing your account to continue."); },
    () => admin,
  ),
  actorCase("STEP_UP_REQUIRED", "STEP_UP_REQUIRED:STEP_UP_REQUIRED", null, () => adminNoStepUp),
  {
    reason: "WORKFLOW_RULES_DISABLED",
    expected: "VALIDATION:WORKFLOW_RULES_DISABLED",
    setup: async () => {
      const draft = await newDraft(rulesDraft());
      rulesOn = false;
      return { principal: admin.principal, draftId: draft.draftId, expectedVersion: draft.expectedVersion, workflowPublicId: "none", resourceLoaded: true };
    },
  },
  {
    reason: "STAGE_DISABLED_GATE_UNACKNOWLEDGED",
    expected: "VALIDATION:STAGE_DISABLED_GATE_UNACKNOWLEDGED",
    setup: async () => {
      const draft = await newDraft(stagedDraft(true));
      return { principal: admin.principal, draftId: draft.draftId, expectedVersion: draft.expectedVersion, workflowPublicId: "none", resourceLoaded: true };
    },
  },
  {
    reason: "STAGE_TARGETS_UNCHECKED",
    expected: "VALIDATION:STAGE_TARGETS_UNCHECKED",
    setup: async () => {
      const draft = await newDraft(stagedDraft(false));
      targetsWired = false;
      return { principal: admin.principal, draftId: draft.draftId, expectedVersion: draft.expectedVersion, workflowPublicId: "none", resourceLoaded: true };
    },
  },
  {
    reason: "WORKFLOW_KEY_TAKEN",
    expected: "CONFLICT:WORKFLOW_KEY_TAKEN",
    setup: async () => {
      const draft = await newDraft(simpleDraft());
      // The unmounted internal create claims the key after the draft was started.
      await service.create(admin.principal, { workflowKey: draft.workflowKey, name: "Synthetic key holder", definition: DEFAULT_WORKFLOW });
      return { principal: admin.principal, draftId: draft.draftId, expectedVersion: draft.expectedVersion, workflowPublicId: "none", resourceLoaded: true };
    },
  },
  {
    reason: "WORKFLOW_CHANGED_SINCE_DRAFT",
    expected: "CONFLICT:WORKFLOW_CHANGED_SINCE_DRAFT",
    setup: async () => {
      const key = `s27_24_k${++keySeq}`;
      const { publicId: workflowPublicId } = await service.create(admin.principal, { workflowKey: key, name: "Synthetic changed", definition: DEFAULT_WORKFLOW });
      const draft = await service.createDraft(admin.principal, { from: "standard", workflowId: workflowPublicId });
      const [row] = await t.db.select({ version: orderWorkflows.version }).from(orderWorkflows).where(eq(orderWorkflows.publicId, workflowPublicId));
      await service.publish(admin.principal, { workflowId: workflowPublicId, expectedVersion: row!.version, name: "Synthetic changed", definition: DEFAULT_WORKFLOW, makeDefault: false });
      return { principal: admin.principal, draftId: draft.publicId, expectedVersion: 1, workflowPublicId, resourceLoaded: true };
    },
  },
  {
    reason: "WORKFLOW_ARCHIVED",
    expected: "CONFLICT:WORKFLOW_ARCHIVED",
    setup: async () => {
      const key = `s27_24_k${++keySeq}`;
      const { publicId: workflowPublicId } = await service.create(admin.principal, { workflowKey: key, name: "Synthetic archived", definition: DEFAULT_WORKFLOW });
      const draft = await service.createDraft(admin.principal, { from: "standard", workflowId: workflowPublicId });
      await t.db.update(orderWorkflows).set({ archivedAt: new Date() }).where(eq(orderWorkflows.publicId, workflowPublicId));
      return { principal: admin.principal, draftId: draft.publicId, expectedVersion: 1, workflowPublicId, resourceLoaded: true };
    },
  },
];

describe("S27-24: workflow.publish.denied (LD-27-29)", () => {
  it("covers exactly the closed reason-code set", () => {
    expect([...PUBLISH_DENIED_REASON_CODES].sort()).toEqual(AUDITED.map((entry) => entry.reason).sort());
  });

  it.each(AUDITED)("$reason: exactly one denied event, nothing dropped, nothing published; audit down still refuses", async (entry) => {
    const { principal, draftId, expectedVersion, workflowPublicId, resourceLoaded } = await entry.setup();
    const before = await published();
    h.audit.clear(); // the setup's own create/publish events
    const request = contextFor(principal);
    const seen: { event: AuditEventInput; inTx: boolean; requestId: string | undefined }[] = [];
    const original = h.audit.record.bind(h.audit);
    h.audit.record = async (event, tx) => {
      seen.push({ event, inTx: tx !== undefined, requestId: getRequestContext()?.requestId });
      return original(event, tx);
    };
    try {
      // Audit down: the original refusal, unchanged.
      h.audit.failRecords = true;
      await runWithRequestContext(request, () => expectError(service.publishDraft(principal, { draftId, expectedVersion, makeDefault: false }), entry.expected));
      h.audit.failRecords = false;
      expect(h.audit.named("workflow.publish.denied")).toHaveLength(0);
      seen.length = 0;

      const refusal = await runWithRequestContext(request, () => expectError(service.publishDraft(principal, { draftId, expectedVersion, makeDefault: false }), entry.expected));
      const denied = h.audit.named("workflow.publish.denied");
      expect(denied).toHaveLength(1);
      expect(h.audit.named("workflow.changed")).toHaveLength(0);
      const event = denied[0]!;
      expect(event).toMatchObject({
        category: "admin",
        action: "publish",
        outcome: "denied",
        severity: "WARN",
        reasonCode: entry.reason,
        actor: { userId: principal.userId, role: principal.role },
        resource: { type: "order_workflow_draft", publicId: resourceLoaded ? draftId : null },
        attributes: { workflow_public_id: resourceLoaded ? workflowPublicId : "none" },
      });
      if (entry.reason === "WORKFLOW_DRAFT_INVALID") {
        // L-27dt: codes only, never paths or messages: the exact key sets.
        expect(Object.keys(event.attributes ?? {}).sort()).toEqual(["issue_codes", "workflow_public_id"]);
        expect(Object.keys(event.safeCounts ?? {}).sort()).toEqual(["issues"]);
        const details = (refusal as DomainError).details!;
        expect(event.safeCounts).toEqual({ issues: (details.issueCodes as readonly string[]).length });
        const text = JSON.stringify(event);
        for (const message of details.issues as readonly string[]) expect(text).not.toContain(message);
        for (const issuePath of details.issuePaths as readonly string[]) expect(text).not.toContain(`"${issuePath}"`);
      } else {
        expect(Object.keys(event.attributes ?? {}).sort()).toEqual(["workflow_public_id"]);
        expect(event.safeCounts).toBeUndefined();
      }
      expect(JSON.stringify(event)).not.toContain("Synthetic");
      const record = seen.find((item) => item.event.eventName === "workflow.publish.denied")!;
      expect(record.inTx).toBe(false);
      expect(record.requestId).toBe(request.requestId);
      const envelope = envelopeOf(event, request);
      expect(envelope.dropped_attributes).toBe(0);
      expect(envelope.correlation_id).toBe(request.correlationId);
      expect(await published()).toEqual(before);
    } finally {
      h.audit.record = original;
      h.audit.failRecords = false;
      actorRefusal = null;
    }
  });

  it("N-27dq: an invalid draft whose phases cannot be read records issue_codes UNSPECIFIED with 0 issues; the error is unchanged", async () => {
    const draft = await newDraft(simpleDraft());
    const request = contextFor(admin.principal);
    const before = await published();
    designSwitch.malformedPhases = true;
    let error: unknown;
    try {
      error = await runWithRequestContext(request, () =>
        expectError(service.publishDraft(admin.principal, { draftId: draft.draftId, expectedVersion: draft.expectedVersion, makeDefault: false }), "VALIDATION:WORKFLOW_DRAFT_INVALID"));
    } finally {
      designSwitch.malformedPhases = false;
    }
    // The error the client reads is the one disabledGatedStageKeysForPublish throws: no details added.
    expect(error).toMatchObject({ safeMessage: "The workflow's phases could not be read. Fix the problems listed before publishing." });
    expect((error as DomainError).details).toBeUndefined();
    const denied = h.audit.named("workflow.publish.denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({
      reasonCode: "WORKFLOW_DRAFT_INVALID",
      resource: { type: "order_workflow_draft", publicId: draft.draftId },
      attributes: { workflow_public_id: "none", issue_codes: UNSPECIFIED_ISSUE_CODES },
      safeCounts: { issues: 0 },
    });
    expect(UNSPECIFIED_ISSUE_CODES).toBe("UNSPECIFIED");
    expect(Object.keys(denied[0]!.attributes ?? {}).sort()).toEqual(["issue_codes", "workflow_public_id"]);
    expect(Object.keys(denied[0]!.safeCounts ?? {}).sort()).toEqual(["issues"]);
    expect(envelopeOf(denied[0]!, request).dropped_attributes).toBe(0);
    expect(await published()).toEqual(before);
  });

  it("an actor refusal looks the same for an existing and a missing draft (no existence oracle)", async () => {
    const draft = await newDraft(simpleDraft());
    const request = contextFor(staff.principal);
    for (const draftId of [draft.draftId, ulid()]) {
      await runWithRequestContext(request, () =>
        expectError(service.publishDraft(staff.principal, { draftId, expectedVersion: draft.expectedVersion, makeDefault: false }), "FORBIDDEN:ACTOR_NOT_AUTHORIZED"));
    }
    const [first, second] = h.audit.named("workflow.publish.denied");
    expect(first).toEqual(second);
    expect(first!.resource).toEqual({ type: "order_workflow_draft", publicId: null });
  });

  it.each([
    ["STALE_VERSION", "CONFLICT:STALE_VERSION"],
    ["WORKFLOW_DRAFT_NOT_FOUND", "NOT_FOUND:WORKFLOW_DRAFT_NOT_FOUND"],
    ["WORKFLOW_NOT_FOUND", "NOT_FOUND:WORKFLOW_NOT_FOUND"],
  ])("%s is not audited by this event and is rethrown unchanged", async (reason, expected) => {
    const draft = await newDraft(simpleDraft());
    let draftId = draft.draftId;
    let expectedVersion = draft.expectedVersion;
    let thrown: DomainError | null = null;
    if (reason === "STALE_VERSION") expectedVersion += 5;
    if (reason === "WORKFLOW_DRAFT_NOT_FOUND") draftId = ulid();
    if (reason === "WORKFLOW_NOT_FOUND") {
      // Not reachable through the schema (the draft's workflow row is locked in the same transaction); injected here
      // to show the reason passes through the helper untouched.
      thrown = notFound("WORKFLOW_NOT_FOUND");
      actorRefusal = () => { throw thrown!; };
    }
    const before = await published();
    const error = await runWithRequestContext(contextFor(admin.principal), () =>
      expectError(service.publishDraft(admin.principal, { draftId, expectedVersion, makeDefault: false }), expected));
    if (thrown) expect(error).toBe(thrown);
    expect(h.audit.named("workflow.publish.denied")).toHaveLength(0);
    expect(await published()).toEqual(before);
  });

  it("other errors pass through untouched and write nothing", async () => {
    const draft = await newDraft(simpleDraft());
    const boom = new Error("synthetic infrastructure failure");
    actorRefusal = () => { throw boom; };
    await expect(runWithRequestContext(contextFor(admin.principal), () => service.publishDraft(admin.principal, { draftId: draft.draftId, expectedVersion: draft.expectedVersion, makeDefault: false }))).rejects.toBe(boom);
    expect(h.audit.named("workflow.publish.denied")).toHaveLength(0);
  });

  it("writes nothing without the authenticated session of the same principal in the request context", async () => {
    const draft = await newDraft(BLANK_DRAFT);
    const publish = () => service.publishDraft(admin.principal, { draftId: draft.draftId, expectedVersion: draft.expectedVersion, makeDefault: false });
    // No request context at all.
    await expectError(publish(), "VALIDATION:WORKFLOW_DRAFT_INVALID");
    // A request context without a resolved session.
    await runWithRequestContext(newRequestContext("test"), () => expectError(publish(), "VALIDATION:WORKFLOW_DRAFT_INVALID"));
    // Someone else's session, and the same user on another session.
    await runWithRequestContext(contextFor(staff.principal), () => expectError(publish(), "VALIDATION:WORKFLOW_DRAFT_INVALID"));
    await runWithRequestContext({ ...contextFor(admin.principal), actor: { userId: admin.principal.userId, role: "admin", sessionId: "sess_other" } }, () =>
      expectError(publish(), "VALIDATION:WORKFLOW_DRAFT_INVALID"));
    // N-27ds: the same session id carried by a different user.
    await runWithRequestContext({ ...contextFor(admin.principal), actor: { userId: staff.principal.userId, role: "admin", sessionId: admin.principal.sessionId } }, () =>
      expectError(publish(), "VALIDATION:WORKFLOW_DRAFT_INVALID"));
    expect(h.audit.named("workflow.publish.denied")).toHaveLength(0);
  });

  it("a successful publish writes workflow.changed only", async () => {
    const draft = await newDraft(simpleDraft());
    const before = await published();
    await runWithRequestContext(contextFor(admin.principal), () => service.publishDraft(admin.principal, { draftId: draft.draftId, expectedVersion: draft.expectedVersion, makeDefault: false }));
    expect(h.audit.named("workflow.publish.denied")).toHaveLength(0);
    expect(h.audit.named("workflow.changed").filter((event) => event.action === "publish")).toHaveLength(1);
    expect(await published()).toEqual({ versions: before.versions + 1, workflows: before.workflows + 1 });
    expect(await t.db.select().from(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.publicId, draft.draftId))).toHaveLength(0);
  });
});
