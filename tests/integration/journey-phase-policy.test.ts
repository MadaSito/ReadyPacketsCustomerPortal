import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ulid } from "../../server/core/ids.js";
import { orderPolicyAcceptances } from "../../server/modules/compliance/acceptanceSchema.js";
import { exampleDocx } from "../../server/modules/files/fixtures.test-support.js";
import { operationalAlerts } from "../../server/modules/opsAlerts/schema.js";
import { orderStageProgress, orders } from "../../server/modules/orders/schema.js";
import { isPlatformSettingsStore } from "../../server/modules/platform/settingsStore.js";
import {
  Browser, bootstrapAdmin, createSystem, registerCustomer, seedProduct, stepUp,
  type ReadyAdmin, type ReadyCustomer, type System, type TrpcResult,
} from "./harness.js";

const policyAdmin = "compliance.policies.admin";
const log = `${policyAdmin}.acceptanceLog`;
const drafts = "orders.admin.workflows.drafts";
const stageKey = "synthetic_phase";
const phaseName = "Synthetic customer phase";
const staffPhaseName = "Synthetic staff phase";
const note = "Synthetic phase lock warning.";
const text = "Synthetic policy text shown before the phase is submitted.";
const ownerName = "Synthetic Policy Signer";
const safeUnavailable = "This phase cannot be submitted right now. Our team has been told.";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
type AckSource = "message" | "policy" | "both";
type PolicyMode = "required" | "optional" | "none";
type PolicyProof = { policyVersionId: string; textSha256: string; typedName?: string };
type Proofs = { ack?: { accepted: true; textSha256: string }; policyAck?: PolicyProof };
type PhasePolicy = { available: boolean; required: boolean; signatureMode: string; policy: { versionId: string; versionNumber: number; title: string; text: string; textSha256: string } | null };
type Workspace = { version: number; stages: { key: string; locked: boolean; acknowledgement: { textSha256: string | null } }[] };

let sys: System;
let owner: ReadyCustomer;
let outsider: ReadyCustomer;
let admin: ReadyAdmin;
let productPublicId: string;
let documentPublicId: string;
let documentVersionId: string;

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys);
  owner = await registerCustomer(sys, "phase.owner@example.test", ownerName);
  outsider = await registerCustomer(sys, "phase.outsider@example.test", "Synthetic Grantee");
  const { settings } = sys.container.services;
  if (!isPlatformSettingsStore(settings)) throw new Error("Expected the assembled settings store");
  await settings.set("orders.workflow_rules.enabled", true);
  productPublicId = await seedProduct(admin);
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  const doc = Browser.ok(await admin.browser.mutate<{ documentPublicId: string; draftVersionPublicId: string }>(`${policyAdmin}.createDocument`, {
    slug: "phase-synthetic-terms", title: "Synthetic phase terms", audience: "customer",
    requiresAcceptance: false, requiresTypedSignature: false, versionLabel: "Initial", contentFormat: "plain_text", bodyText: text,
  }));
  documentPublicId = doc.documentPublicId;
  documentVersionId = doc.draftVersionPublicId;
  Browser.ok(await admin.browser.mutate(`${policyAdmin}.publishVersion`, { versionPublicId: documentVersionId }));
}, 120_000);

afterAll(async () => sys?.close());

async function publish(label: string, policy: PolicyMode, source?: AckSource, signatureMode = "checkbox") {
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  const workflowKey = `phase_fixture_${label}`;
  const name = `Synthetic phase ${label}`;
  const { publicId: draftId } = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${drafts}.create`, { from: "blank", workflowKey, name }));
  const state = (key: string, title: string, kind: string, tone: string) => ({ key, label: title, customerLabel: title, kind, tone });
  const edge = (to: string) => ({ from: "submitted", to, allowedBy: ["customer", "staff", "admin"], notifyCustomer: false, requiresNote: false });
  const definition = {
    states: [state("submitted", "Submitted", "initial", "info"), state("completed", "Completed", "terminal", "success"), state("canceled", "Canceled", "terminal", "neutral")],
    transitions: [edge("completed"), edge("canceled")],
    stages: [{
      key: stageKey, customerLabel: phaseName, staffLabel: staffPhaseName, statusKeys: ["submitted"],
      actions: { uploadDocuments: true, answerQuestions: true },
      folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" },
      fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
      acknowledgement: { policy, ...source === undefined ? {} : { source },
        ...source === "policy" || source === "both" ? { policyPublicId: documentPublicId, signatureMode } : {},
        ...source === "both" || source === "message" ? { message: note } : {} },
      progression: "submit_lock", adminTasks: ["assign_questions", "review_submission"],
    }],
  };
  const saved = Browser.ok(await admin.browser.mutate<{ rowVersion: number; issues: unknown[]; publishable: boolean }>(`${drafts}.save`, {
    draftId, definition, expectedVersion: 1, name,
  }));
  expect(saved, JSON.stringify(saved.issues)).toMatchObject({ publishable: true });
  Browser.ok(await admin.browser.mutate(`${drafts}.publish`, { draftId, expectedVersion: saved.rowVersion, makeDefault: true }));
  return { name };
}

async function newOrder(label: string) {
  const { publicId } = Browser.ok(await owner.browser.mutate<{ publicId: string }>("orders.create", {
    items: [{ productPublicId, quantity: 1 }], idempotencyKey: `phase-policy-synthetic-${label}`, projectName: `Synthetic phase ${label}`,
  }));
  return publicId;
}

const phaseRead = (orderId: string, actor = owner.browser) => actor.query<PhasePolicy>("compliance.acceptance.forPhase", { orderId, stageKey });
const workspace = async (orderId: string, actor = owner.browser) => Browser.ok(await actor.query<Workspace>("orders.stages.workspace", { orderId }));
const progress = (view: Workspace) => view.stages.find((stage) => stage.key === stageKey)!;
const receipts = async (orderId: string) =>
  sys.t.db.select().from(orderPolicyAcceptances).where(eq(orderPolicyAcceptances.orderPublicId, orderId));
const persistedProgress = async (orderId: string) =>
  (await sys.t.db.select({ progress: orderStageProgress }).from(orders)
    .innerJoin(orderStageProgress, and(eq(orderStageProgress.orderId, orders.id), eq(orderStageProgress.stageKey, stageKey)))
    .where(eq(orders.publicId, orderId)))[0]?.progress;
const noteProof = async (orderId: string): Promise<Proofs["ack"]> => {
  const { textSha256 } = progress(await workspace(orderId)).acknowledgement;
  expect(textSha256).toMatch(/^[0-9a-f]{64}$/);
  return { accepted: true, textSha256: textSha256! };
};
function proof(policy: NonNullable<PhasePolicy["policy"]>, typedName?: string): PolicyProof {
  return { policyVersionId: policy.versionId, textSha256: policy.textSha256, ...(typedName === undefined ? {} : { typedName }) };
}
const submit = async (orderId: string, proofs: Proofs = {}, actor = owner.browser, expectedVersion?: number) =>
  actor.mutate("orders.stages.submit", { orderId, stageKey, expectedVersion: expectedVersion ?? (await workspace(orderId)).version, ...proofs });

function expectSafe(result: TrpcResult, status: number, domainCode: string, reasonCode?: string) {
  expect(result.status, result.res.text).toBe(status);
  expect(result.error?.safe).toMatchObject({ domainCode, requestId: result.requestId, ...(reasonCode ? { reasonCode } : {}) });
}

async function unchanged(orderId: string, run: () => Promise<TrpcResult>, status: number, domainCode: string, reasonCode?: string) {
  const before = await workspace(orderId);
  const row = await persistedProgress(orderId);
  const evidence = await receipts(orderId);
  const result = await run();
  expectSafe(result, status, domainCode, reasonCode);
  expect(await workspace(orderId)).toMatchObject({ version: before.version });
  expect(progress(await workspace(orderId)).locked).toBe(progress(before).locked);
  expect(await receipts(orderId)).toEqual(evidence);
  expect(await persistedProgress(orderId)).toEqual(row);
  expect(await sys.audit({ requestId: result.requestId, eventName: ["order.stage.submitted", "order.acceptance.recorded"] })).toEqual([]);
  return result;
}

async function submitted(orderId: string, proofs: Proofs, source: AckSource | null, policyVersion?: number, configuredSource = source) {
  const response = await submit(orderId, proofs);
  Browser.ok(response);
  expect(progress(await workspace(orderId)).locked).toBe(true);
  const all = await receipts(orderId);
  const receipt = all.find((row) => row.policyVersionNumber === policyVersion);
  const noteHash = source === "message" || source === "both" ? proofs.ack!.textSha256 : null;
  const row = await persistedProgress(orderId);
  expect(row).toMatchObject({
    submittedAt: expect.any(Date), ackTextSha256: noteHash, ackSource: configuredSource,
    ackPolicyAcceptancePublicId: receipt?.publicId ?? null, ackPolicyVersion: policyVersion ?? null,
  });
  if (policyVersion === undefined) expect(all).toHaveLength(0);
  else expect(receipt).toMatchObject({
    stageKey, gateKey: `phase:${stageKey}`, orderPublicId: orderId, policyPublicId: documentPublicId, userId: row?.submittedByUserId,
  });
  expect.soft((await sys.audit({ requestId: response.requestId, eventName: "order.stage.submitted" }))[0]?.attributes).toMatchObject({
    ack_source: configuredSource ?? "none", policy_public_id: configuredSource === "policy" || configuredSource === "both" ? documentPublicId : "none",
    policy_version: policyVersion ?? "none", acceptance_public_id: receipt?.publicId ?? "none",
  });
  return { receipt, response };
}

it("enforces the complete submit matrix and records only the evidence that applies", async () => {
  await publish("legacy_message", "required");
  let orderId = await newOrder("legacy-message");
  let ack = await noteProof(orderId);
  expect(ack?.textSha256).toBe(sha("When you submit this phase it is locked. You will not be able to add, change or remove anything in it unless our team reopens it."));
  await unchanged(orderId, () => submit(orderId), 400, "VALIDATION", "ACK_REQUIRED");
  await submitted(orderId, { ack }, "message");

  await publish("policy", "required", "policy");
  orderId = await newOrder("required-policy");
  const display = Browser.ok(await phaseRead(orderId));
  expect(display).toMatchObject({
    available: true, required: true, signatureMode: "checkbox",
    policy: { title: "Synthetic phase terms", text, versionId: documentVersionId, versionNumber: 1, textSha256: sha(text) },
  });
  const policyAck = proof(display.policy!);
  await unchanged(orderId, () => submit(orderId, { ack }), 400, "VALIDATION", "ACK_POLICY_REQUIRED");
  await submitted(orderId, { policyAck }, "policy", 1);

  await publish("both", "required", "both");
  orderId = await newOrder("required-both");
  ack = await noteProof(orderId);
  expect(ack?.textSha256).toBe(sha(note));
  await unchanged(orderId, () => submit(orderId, { policyAck }), 400, "VALIDATION", "ACK_REQUIRED");
  await unchanged(orderId, () => submit(orderId, { ack }), 400, "VALIDATION", "ACK_POLICY_REQUIRED");
  await unchanged(orderId, () => submit(orderId, { ack: { accepted: true, textSha256: "0".repeat(64) }, policyAck }), 409, "CONFLICT", "ACK_TEXT_CHANGED");
  await submitted(orderId, { ack, policyAck }, "both", 1);

  await publish("optional", "optional", "both");
  for (const source of [null, "message", "policy", "both"] as const) {
    orderId = await newOrder(`optional-${source ?? "neither"}`);
    const sent: Proofs = {};
    if (source === "message" || source === "both") sent.ack = await noteProof(orderId);
    if (source === "policy" || source === "both") sent.policyAck = policyAck;
    await submitted(orderId, sent, source, sent.policyAck ? 1 : undefined, "both");
  }
  await publish("optional_message", "optional", "message");
  await submitted(await newOrder("optional-message-omitted"), {}, null, undefined, "message");
  await publish("optional_policy", "optional", "policy");
  await submitted(await newOrder("optional-policy-omitted"), {}, null, undefined, "policy");

  await publish("none", "none");
  orderId = await newOrder("none");
  await submitted(orderId, { ack: { accepted: true, textSha256: "0".repeat(64) }, policyAck }, null);
}, 120_000);

it("protects the owner-only typed signature and shows append-only evidence after reopening and a policy edit", async () => {
  await publish("typed", "required", "policy", "typed_name");
  const orderId = await newOrder("typed");
  const shown = Browser.ok(await phaseRead(orderId));
  expect(shown).toMatchObject({ signatureMode: "typed_name", expectedSignerName: ownerName, acceptance: null });
  const initial = shown.policy!;
  const foreign = await phaseRead(orderId, outsider.browser);
  const missing = await phaseRead(ulid(), outsider.browser);
  expect(foreign.status).toBe(404);
  expect(foreign.error?.safe.reasonCode).toBe(missing.error?.safe.reasonCode);
  const version = (await workspace(orderId)).version;
  const foreignSubmit = await submit(orderId, { policyAck: proof(initial, ownerName) }, outsider.browser, version);
  const missingSubmit = await submit(ulid(), { policyAck: proof(initial, ownerName) }, outsider.browser, version);
  expect(foreignSubmit.status).toBe(404);
  expect(foreignSubmit.error?.safe.reasonCode).toBe(missingSubmit.error?.safe.reasonCode);
  const typedProof = proof(initial, ownerName);
  await unchanged(orderId, () => owner.browser.mutate("orders.stages.submit", {
    orderId, stageKey: "different_synthetic_phase", expectedVersion: version, policyAck: typedProof,
  }), 404, "NOT_FOUND", "STAGE_NOT_FOUND");
  for (const role of ["viewer", "contributor"] as const) {
    const grant = Browser.ok(await owner.browser.mutate<{ publicId: string }>("orders.sharing.invite", { orderId, email: outsider.email, role }));
    Browser.ok(await outsider.browser.mutate("orders.sharing.respond", { grantId: grant.publicId, accept: true }));
    expect(Browser.ok(await phaseRead(orderId, outsider.browser))).toMatchObject({ available: true, expectedSignerName: "Synthetic Grantee", policy: { text } });
    await unchanged(orderId, () => submit(orderId, { policyAck: typedProof }, outsider.browser, version), 403, "FORBIDDEN");
    Browser.ok(await owner.browser.mutate("orders.sharing.revoke", { orderId, grantId: grant.publicId }));
    expect((await phaseRead(orderId, outsider.browser)).status).toBe(404);
  }
  expect(Browser.ok(await phaseRead(orderId, admin.browser))).toMatchObject({ available: true, required: false, policy: { text } });
  await unchanged(orderId, () => submit(orderId, { policyAck: typedProof }, admin.browser, version), 403, "FORBIDDEN", "STAGE_OWNER_ONLY");
  expect(Browser.ok(await owner.browser.query("compliance.acceptance.forOrder", { orderId }))).toMatchObject({ blocking: false, gates: [] });
  const orderGateResponse = await owner.browser.mutate("compliance.acceptance.accept", { orderId, gateKey: `phase:${stageKey}`, ...typedProof });
  expect(orderGateResponse.status).toBeGreaterThanOrEqual(400);
  expect(await receipts(orderId)).toEqual([]);

  const { questionId } = Browser.ok(await admin.browser.mutate<{ questionId: string }>("orders.questions.ask", {
    orderId, stageKey, prompt: "Synthetic phase question", required: true,
  }));
  Browser.ok(await owner.browser.mutate("orders.questions.answer", { orderId, stageKey, questionId, body: "Synthetic phase answer", expectedVersion: 0 }));
  const upload = await owner.browser.raw("post", `/api/files/upload/${orderId}?stageKey=${stageKey}&intent=document`)
    .attach("files", exampleDocx(), "phase-policy-proof.docx");
  expect(upload.status).toBe(200);
  expect(upload.body.results).toEqual([expect.objectContaining({ outcome: "completed", file: expect.objectContaining({ stageKey }) })]);
  expect(await receipts(orderId)).toEqual([]);

  await unchanged(orderId, () => submit(orderId, { policyAck: proof(initial) }), 400, "VALIDATION", "TYPED_NAME_REQUIRED");
  await unchanged(orderId, () => submit(orderId, { policyAck: proof(initial, " ") }), 400, "BAD_INPUT", "INVALID_INPUT");
  const { receipt, response } = await submitted(orderId, { policyAck: typedProof }, "policy", 1);
  expect(receipt).toMatchObject({ textSha256: sha(text), signatureMode: "typed_name", acceptedAt: expect.any(Date), requestId: response.requestId });
  expect(receipt?.typedNameEnc).toEqual(expect.any(String));
  expect(receipt?.typedNameEnc).not.toContain(ownerName);
  expect(receipt?.sourceAddressEnc).toEqual(expect.any(String));
  expect(receipt?.sourceAddressEnc).not.toContain("198.51.100.");
  const acceptanceAudit = (await sys.audit({ requestId: response.requestId, eventName: "order.acceptance.recorded" }))[0];
  expect(acceptanceAudit?.attributes).toMatchObject({ stage_key: stageKey });
  expect(JSON.stringify(acceptanceAudit)).not.toContain(ownerName);
  expect(JSON.stringify(acceptanceAudit)).not.toContain(text);

  const reopen = async () => Browser.ok(await admin.browser.mutate("orders.stages.reopen", {
    orderId, stageKey, confirm: true, reason: "Synthetic request to reopen the phase", expectedVersion: (await workspace(orderId)).version,
  }));
  sys.clock.advance(10_000);
  await reopen();
  await unchanged(orderId, () => submit(orderId), 400, "VALIDATION", "ACK_POLICY_REQUIRED");
  const again = await submitted(orderId, { policyAck: typedProof }, "policy", 1);
  expect(again.receipt).toEqual(receipt);
  expect(await receipts(orderId)).toHaveLength(1);
  expect(await sys.audit({ requestId: again.response.requestId, eventName: "order.acceptance.recorded" })).toEqual([]);
  expect.soft(progress(await workspace(orderId)).acknowledgement).toMatchObject({
    evidence: { acceptancePublicId: receipt!.publicId, acceptedAt: receipt!.acceptedAt.toISOString() },
  });

  await reopen();
  const newerText = "Synthetic policy revision. The newly published version replaces the previous text.";
  const next = Browser.ok(await admin.browser.mutate<{ versionPublicId: string }>(`${policyAdmin}.createDraftVersion`, {
    documentPublicId, versionLabel: "Revised", contentFormat: "plain_text", bodyText: newerText,
  }));
  Browser.ok(await admin.browser.mutate(`${policyAdmin}.publishVersion`, { versionPublicId: next.versionPublicId }));
  const current = Browser.ok(await phaseRead(orderId)).policy!;
  expect(current).toMatchObject({ text: newerText, versionId: next.versionPublicId, versionNumber: 2, textSha256: sha(newerText) });
  await unchanged(orderId, () => submit(orderId, { policyAck: typedProof }), 409, "CONFLICT", "POLICY_TEXT_CHANGED");
  await unchanged(orderId, () => submit(orderId, { policyAck: { ...proof(current, ownerName), textSha256: sha(text) } }), 409, "CONFLICT", "POLICY_TEXT_CHANGED");
  const revised = await submitted(orderId, { policyAck: proof(current, ownerName) }, "policy", 2);
  expect(await receipts(orderId)).toEqual(expect.arrayContaining([receipt, revised.receipt]));
  expect(await receipts(orderId)).toHaveLength(2);

  const evidence = { acceptancePublicId: revised.receipt!.publicId, policyTitle: "Synthetic phase terms", versionNumber: 2, acceptedAt: expect.anything() };
  for (const actor of [owner.browser, admin.browser]) expect(progress(await workspace(orderId, actor))).toMatchObject({ acknowledgement: { evidence } });
  const receiptView = Browser.ok(await owner.browser.query("compliance.acceptance.receipt", { receiptId: revised.receipt!.publicId }));
  expect(receiptView).toMatchObject({ stageKey, phaseName, textSha256: sha(newerText) });
  expect(Browser.ok(await admin.browser.query("compliance.acceptance.console.list", { orderId }))).toMatchObject({
    total: 2, items: [expect.objectContaining({ receiptId: revised.receipt!.publicId, stageKey, phaseName: staffPhaseName, signerRole: "owner" }),
      expect.objectContaining({ receiptId: receipt!.publicId, stageKey, phaseName: staffPhaseName, signerRole: "owner" })],
  });
  expect((await outsider.browser.query("compliance.acceptance.receipt", { receiptId: revised.receipt!.publicId })).status).toBe(404);
  const latestGrant = Browser.ok(await owner.browser.mutate<{ publicId: string }>("orders.sharing.invite", {
    orderId, email: outsider.email, role: "viewer",
  }));
  Browser.ok(await outsider.browser.mutate("orders.sharing.respond", { grantId: latestGrant.publicId, accept: true }));
  expect(Browser.ok(await phaseRead(orderId, outsider.browser))).toMatchObject({ acceptance: null, policy: { text: newerText } });
  const sharedAck = progress(await workspace(orderId, outsider.browser)).acknowledgement;
  expect(sharedAck).toMatchObject({ evidence: { policyTitle: evidence.policyTitle, versionNumber: 2, acceptedAt: expect.anything() } });
  expect(JSON.stringify(sharedAck)).not.toContain(revised.receipt!.publicId);
  expect(JSON.stringify(sharedAck)).not.toContain(ownerName);
  expect((await outsider.browser.query("compliance.acceptance.receipt", { receiptId: revised.receipt!.publicId })).status).toBe(404);
  const logFilter = { source: "order_phase", policyDocumentPublicId: documentPublicId };
  const staffLog = Browser.ok(await admin.browser.query<{ items: unknown[] }>(`${log}.list`, logFilter));
  expect(staffLog.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ publicId: receipt!.publicId, source: "order_phase", stageKey, phaseName: staffPhaseName }),
    expect.objectContaining({ publicId: revised.receipt!.publicId, source: "order_phase", stageKey, phaseName: staffPhaseName }),
  ]));
  expect(Browser.ok(await admin.browser.query(`${log}.detail`, { publicId: revised.receipt!.publicId }))).toMatchObject({
    publicId: revised.receipt!.publicId, source: "order_phase", stageKey, phaseName: staffPhaseName,
  });
  const csv = Browser.ok(await admin.browser.mutate<{ csv: string }>(`${log}.export`, logFilter)).csv;
  const [header, ...rows] = csv.split("\r\n");
  const columns = header?.split(",") ?? [];
  expect(columns).toContain("phase_name");
  expect(header).not.toMatch(/typed|signature_name/);
  const row = rows.find((entry) => entry.startsWith(revised.receipt!.publicId))?.split(",");
  const { reference } = Browser.ok(await admin.browser.query<{ reference: string }>("orders.admin.get", { orderId }));
  expect(row?.[columns.indexOf("phase_name")]).toBe(staffPhaseName);
  expect(row?.[columns.indexOf("source")]).toBe("order_phase");
  expect(row?.[columns.indexOf("order_reference")]).toBe(reference);
  expect(csv).not.toContain(revised.receipt!.typedNameEnc);
  expect([403, 404]).toContain((await owner.browser.query(`${log}.list`, {})).status);
  expect([403, 404]).toContain((await owner.browser.mutate(`${log}.export`, {})).status);
}, 120_000);

it("fails a required unavailable phase closed with one warning, but still submits optional acknowledgement", async () => {
  const required = await publish("unavailable_required", "required", "policy");
  const requiredOrder = await newOrder("unavailable-required");
  const prior = proof(Browser.ok(await phaseRead(requiredOrder)).policy!);
  await publish("unavailable_optional", "optional", "both");
  const optionalOrder = await newOrder("unavailable-optional");
  const { document, usedByWorkflowPhases } = Browser.ok(await admin.browser.query<{
    document: { version: number }; usedByWorkflowPhases: unknown[];
  }>(`${policyAdmin}.getDocument`, { documentPublicId }));
  expect.soft(usedByWorkflowPhases).toEqual(expect.arrayContaining([
    expect.objectContaining({ stageKey, workflowName: required.name, status: "published", policyMode: "required" }),
    expect.objectContaining({ stageKey, workflowName: "Synthetic phase unavailable_optional", status: "published", policyMode: "optional" }),
  ]));
  Browser.ok(await admin.browser.mutate(`${policyAdmin}.updateDocument`, {
    documentPublicId, expectedVersion: document.version, title: "Synthetic staff-only terms", audience: "staff", active: true,
    requiresAcceptance: false, requiresTypedSignature: false,
  }));
  expect(Browser.ok(await phaseRead(requiredOrder))).toMatchObject({ available: false, policy: null });
  expect(Browser.ok(await phaseRead(optionalOrder))).toMatchObject({ available: false, policy: null });
  for (const proofs of [{}, { policyAck: prior }]) {
    const refused = await unchanged(requiredOrder, () => submit(requiredOrder, proofs), 409, "CONFLICT", "POLICY_UNAVAILABLE");
    expect(refused.res.body.error.json.message).toBe(safeUnavailable);
  }
  const warnings = (await sys.t.db.select().from(operationalAlerts)).filter((alert) => alert.title.includes(required.name));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({ severity: "warning", title: `Policy for phase ${staffPhaseName} of workflow ${required.name} is not available` });
  await submitted(optionalOrder, { ack: await noteProof(optionalOrder), policyAck: prior }, "message", undefined, "both");
}, 120_000);
