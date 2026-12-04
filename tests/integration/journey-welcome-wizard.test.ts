/** Increment 12 assembled welcome wizard journey. See INCREMENT_12_PLAN.md for expected evidence. */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { OnboardingAdminGetResult, OnboardingDraftStep, OnboardingRunnerDeclineResult, OnboardingRunnerState } from "../../shared/onboardingWizard.js";
import { automationRuns } from "../../server/modules/automations/schema.js";
import { userSessions, users } from "../../server/modules/identity/schema.js";
import { policyAcceptances, policyDeclines, policyDocuments } from "../../server/modules/compliance/schema.js";
import { exampleDocx } from "../../server/modules/files/fixtures.test-support.js";
import { mailEngineFor } from "../../server/modules/jobs/mail.js";
import { jobRuns, mailOutbox } from "../../server/modules/jobs/schema.js";
import { onboardingProgress } from "../../server/modules/onboarding/schema.js";
import { operationalAlerts } from "../../server/modules/opsAlerts/schema.js";
import {
  bootstrapAdmin, createSystem, linkToken, nextTotpStep, seedProduct, stepUp, STRONG_PASSWORD, totpCode,
  type Browser, type ReadyAdmin, type System, type TrpcResult,
} from "./harness.js";

const policyAdmin = "compliance.policies.admin";
const builder = "onboarding.admin";
const runner = "onboarding.runner";
const customerName = "Zeus Greene";
let sys: System;
let admin: ReadyAdmin;
let productPublicId: string;

/** Result helpers deliberately omit request/response bodies, signer inputs and factor material in failures. */
function ok<T>(result: TrpcResult<T>): T {
  expect(result.status).toBe(200);
  expect(result.error?.safe.reasonCode).toBeUndefined();
  return result.data;
}

function expectReason(result: TrpcResult, domainCode: string, reasonCode: string) {
  expect({ domainCode: result.error?.safe.domainCode, reasonCode: result.error?.safe.reasonCode }).toEqual({ domainCode, reasonCode });
}

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "welcome.admin@example.test");
  productPublicId = await seedProduct(admin);
}, 120_000);

afterAll(async () => sys?.close());

const elevate = async () => { ok(await stepUp(sys, admin.browser, admin.password, admin.secret)); };

type Me = {
  user: { publicId: string; customerRef: string | null };
  state: "full" | "remediation";
  nextStep: string | null;
  pendingSteps: string[];
  welcomeHostsMfa?: boolean;
};
const me = (browser: Browser) => browser.query<Me>("identity.me").then(ok);

async function customer(label: string) {
  const email = `welcome.${label}@example.test`;
  const browser = sys.browser();
  const registration = await browser.mutate("identity.register", { email, name: customerName, password: STRONG_PASSWORD });
  ok(registration);
  const [registered] = await sys.audit({ requestId: registration.requestId, eventName: "auth.register.requested" });
  if (!registered?.actorUserId) throw new Error("Missing synthetic registration event");
  await sys.drainJobs();
  // Open the new account's captured verification email, never other recipients' possibly expired mail.
  const [capture] = await sys.t.db.select({ publicId: mailOutbox.publicId }).from(mailOutbox).where(and(
    eq(mailOutbox.recipientAccountId, registered.actorUserId), eq(mailOutbox.template, "auth.verify_email"), eq(mailOutbox.state, "captured"),
  ));
  const mail = mailEngineFor(sys.container.services.mailer);
  if (!capture || !mail) throw new Error("Missing synthetic verification capture");
  const message = await sys.t.db.transaction((tx) => mail.viewCapture(tx, capture.publicId));
  expect(message.to === email).toBe(true);
  ok(await browser.mutate("identity.verifyEmail", { token: linkToken(message.text) }));
  ok(await browser.mutate("identity.signIn", { email, password: STRONG_PASSWORD }));
  const { user: { publicId, customerRef } } = await me(browser);
  const [row] = await sys.t.db.select({ id: users.id }).from(users).where(eq(users.publicId, publicId));
  if (!row || !customerRef) throw new Error("Missing synthetic customer fixture");
  expect(row.id).toBe(registered.actorUserId);
  return { browser, email, id: row.id, publicId, customerRef };
}
type Customer = Awaited<ReturnType<typeof customer>>;

async function beginMfa(browser: Browser) {
  const { secret } = ok(await browser.mutate<{ secret: string }>("assurance.beginTotpEnrollment"));
  const { recoverySetId } = ok(await browser.mutate<{ recoverySetId: string }>("assurance.confirmTotpEnrollment", {
    code: totpCode(secret, sys.clock),
  }));
  return { secret, recoverySetId };
}
async function finishMfa(browser: Browser, recoverySetId: string) {
  ok(await browser.mutate("assurance.acknowledgeRecoveryCodes", { recoverySetId }));
}
async function enrol(browser: Browser) {
  const { secret, recoverySetId } = await beginMfa(browser);
  await finishMfa(browser, recoverySetId);
  return secret;
}
async function anotherSession(account: { email: string }, secret: string, password = STRONG_PASSWORD) {
  const browser = sys.browser();
  ok(await browser.mutate("identity.signIn", { email: account.email, password }));
  nextTotpStep(sys.clock);
  ok(await browser.mutate("assurance.challenge", { method: "totp", code: totpCode(secret, sys.clock) }));
  return browser;
}
async function staffSession() {
  await elevate();
  const email = "welcome.staff@example.test";
  ok(await admin.browser.mutate("identity.admin.staff.create", { email, name: "Synthetic Staff", role: "staff" }));
  const [message] = await sys.inbox(email);
  if (!message) throw new Error("Missing synthetic staff invitation");
  const browser = sys.browser();
  ok(await browser.mutate("identity.activateAccount", { token: linkToken(message.text), password: STRONG_PASSWORD }));
  ok(await browser.mutate("identity.signIn", { email, password: STRONG_PASSWORD }));
  const secret = await enrol(browser);
  return anotherSession({ email }, secret);
}

async function standardPolicy(label: string) {
  await elevate();
  const result = ok(await admin.browser.mutate<{ documentPublicId: string; draftVersionPublicId: string }>(`${policyAdmin}.createDocument`, {
    slug: `wizard-synthetic-${label}`, title: "Synthetic portal policy", audience: "customer",
    requiresAcceptance: false, requiresTypedSignature: false, versionLabel: "First version",
    contentFormat: "plain_text", bodyText: `Synthetic acknowledgement fixture ${label}.`,
  }));
  ok(await admin.browser.mutate(`${policyAdmin}.publishVersion`, { versionPublicId: result.draftVersionPublicId }));
  return result.documentPublicId;
}

function acceptances(account: Customer) {
  return sys.t.db.select().from(policyAcceptances).where(eq(policyAcceptances.userId, account.id));
}

async function revisePolicy(documentPublicId: string) {
  await elevate();
  const { versionPublicId } = ok(await admin.browser.mutate<{ versionPublicId: string }>(`${policyAdmin}.createDraftVersion`, {
    documentPublicId, versionLabel: "Synthetic policy revision", contentFormat: "plain_text",
    bodyText: "Synthetic replacement version for hash checks.",
  }));
  ok(await admin.browser.mutate(`${policyAdmin}.publishVersion`, { versionPublicId }));
  return versionPublicId;
}

const infoStep = (key: string) => ({
  key, type: "info" as const, title: "Welcome to the sample portal", body: "Synthetic introductory slide.",
  highlights: ["Synthetic highlight"], buttonLabel: "Continue",
});
const mfaStep = { key: "account_security", type: "mfa" as const, intro: "Enable multi-factor authentication." };
const policyStep = (policyPublicId: string, onDecline: "end_session" | "stay" = "end_session") => ({
  key: "standard_policy", type: "policy" as const, policyPublicId, signatureMode: "checkbox" as const, onDecline,
});
const definition = (steps: OnboardingDraftStep[]) => ({
  welcomeTitle: "Synthetic welcome wizard", audience: "all_customers", steps,
});

const readBuilder = () => admin.browser.query<OnboardingAdminGetResult>(`${builder}.get`).then(ok);

async function saveAndPublish(steps: OnboardingDraftStep[], requireRepeat = false) {
  await elevate();
  const { draft } = await readBuilder();
  const saved = ok(await admin.browser.mutate<{ rowVersion: number; publishable: boolean; issues: { code: string }[] }>(`${builder}.saveDraft`, {
    expectedVersion: draft.rowVersion, definition: definition(steps), layout: null,
  }));
  expect(saved.publishable, saved.issues.map((issue) => issue.code).join(", ")).toBe(true);
  ok(await admin.browser.mutate(`${builder}.publish`, {
    expectedDraftVersion: saved.rowVersion, changeSummary: "Synthetic welcome wizard version", requireRepeat,
  }));
  return (await readBuilder()).head;
}

async function setEnabled(enabled: boolean) {
  await elevate();
  const { head } = await readBuilder();
  return admin.browser.mutate(`${builder}.setEnabled`, { enabled, expectedHeadVersion: head.rowVersion });
}

async function publishEnabled(steps: OnboardingDraftStep[], requireRepeat = false) {
  const head = await saveAndPublish(steps, requireRepeat);
  if (!head.enabled) ok(await setEnabled(true));
  if (!head.currentVersion) throw new Error("Wizard publication missing");
  return head.currentVersion;
}

async function automationsEnabled(enabled: boolean) {
  await elevate();
  ok(await admin.browser.mutate("automations.settings.update", { enabled }));
}

async function policyDeclineEvents(account: Customer) {
  return (await sys.audit({ eventName: ["onboarding.declined", "policy.declined", "onboarding.session_ended"] }))
    .filter((event) => event.actorUserId === account.id);
}

async function orderFor(account: Customer) {
  const { publicId } = ok(await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
    customerPublicId: account.publicId, projectName: "Ice Queen", items: [{ productPublicId, quantity: 1 }],
    idempotencyKey: `welcome-order-${account.publicId}`,
  }));
  return publicId;
}

async function seedDownload(orderId: string) {
  const axes = ok(await admin.browser.query<{ workflowFormat: number; currentStageKey: string | null }>("orders.stages.workspace", { orderId }));
  const query = axes.workflowFormat === 3 ? `?${new URLSearchParams({ stageKey: axes.currentStageKey!, intent: "document" })}` : "";
  const bytes = exampleDocx();
  const uploaded = await admin.browser.raw("post", `/api/files/upload/${orderId}${query}`).attach("files", bytes, "welcome-fixture.docx");
  expect(uploaded.status).toBe(200);
  expect(uploaded.body.results?.[0]?.outcome).toBe("completed");
  const fileId: string = uploaded.body.results[0].file.publicId;
  return { fileId, bytes };
}

async function expectPortalBlocked(account: Customer, orderId: string) {
  const browser = account.browser;
  expectReason(await browser.query("orders.get", { orderId }), "REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING");
  expectReason(await browser.query("engagement.notifications.list", {}), "REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING");
  const download = await browser.raw("post", "/api/files/download").send({ ticket: "T".repeat(43) });
  const upload = await browser.raw("post", `/api/files/upload/${orderId}`).attach("files", exampleDocx(), "welcome-fixture.docx");
  const playback = await browser.raw("get", `/api/files/playback/${orderId}`);
  for (const result of [download, upload, playback]) {
    expect(result.status).toBe(403);
    expect(result.body.safe).toMatchObject({ domainCode: "REMEDIATION_REQUIRED", reasonCode: "ACCOUNT_STEP_PENDING" });
    expect(result.headers["content-disposition"]).toBeUndefined();
  }
}

const automationStep = {
  key: "welcome_notification", type: "automation",
  actions: [{
    stepKey: "notify_customer", actionKey: "notification.send_in_app",
    config: { recipientKey: "actor", title: "Synthetic welcome", body: "Synthetic wizard step {{step_key}}." },
  }],
} satisfies OnboardingDraftStep;

const policyFixture = (policyPublicId: string, onDecline: "end_session" | "stay" = "end_session") =>
  [policyStep(policyPublicId, onDecline)];
const progress = (account: Customer) => sys.t.db.select().from(onboardingProgress).where(eq(onboardingProgress.userId, account.id));
const declines = (account: Customer) => sys.t.db.select().from(policyDeclines).where(eq(policyDeclines.userId, account.id));
const runs = (account: Customer) => sys.t.db.select().from(automationRuns).where(eq(automationRuns.subjectUserId, account.id));
const customerEvents = async (account: Customer, eventName: string | string[]) =>
  (await sys.audit({ eventName })).filter((event) => event.actorUserId === account.id || event.resourcePublicId === account.publicId);
const state = (browser: Browser) => browser.query<OnboardingRunnerState>(`${runner}.state`).then(ok);
const enter = (browser: Browser) => browser.mutate<OnboardingRunnerState>(`${runner}.enter`).then(ok);
const advance = (browser: Browser, input: object) => browser.mutate<OnboardingRunnerState>(`${runner}.advance`, input);
const decline = (browser: Browser, input: object) => browser.mutate<OnboardingRunnerDeclineResult>(`${runner}.decline`, input);

function screen<S extends "info" | "policy" | "custom_acceptance">(value: OnboardingRunnerState, type: S, key: string) {
  if (value.phase !== "active" || value.currentScreen?.type !== type || value.currentScreen.stepKey !== key) {
    // Report only discriminants, never entire policy screens or names.
    const current = value.phase === "active" ? value.currentScreen : null;
    throw new Error(`Expected ${type} ${key}; got ${value.phase} ${current?.type ?? ""} ${current?.stepKey ?? ""}`);
  }
  const displayed = value.currentScreen;
  const base = { wizardVersionPublicId: value.wizardVersionPublicId, stepKey: key, expectedRowVersion: value.rowVersion };
  const input = displayed.type === "info" ? base : {
    ...base, policyVersionPublicId: displayed.policyVersionPublicId, contentHash: displayed.contentHash,
  };
  return { input, displayed, wizardVersionNumber: value.wizardVersionNumber };
}

const policyScreen = (value: OnboardingRunnerState) => screen(value, "policy", "standard_policy");
const expectFinished = (value: OnboardingRunnerState) =>
  expect(value.phase === "active" ? value.status : value.phase).toMatch(/^(completed|not_required)$/u);

async function signedInPending(label: string) {
  const account = await customer(label);
  const secret = await enrol(account.browser);
  expect((await me(account.browser)).nextStep).toBe("complete_onboarding");
  return { ...account, secret };
}

async function queuedJob(publicId: string) {
  return (await sys.t.db.select({ state: jobRuns.state, type: jobRuns.type })
    .from(jobRuns).where(eq(jobRuns.publicId, publicId)))[0];
}

it("publishes, hosts MFA without side effects, then records exact checkbox and typed evidence and releases the portal", async () => {
  const standard = await standardPolicy("completion");
  await elevate();
  const { documentPublicId: custom } = ok(await admin.browser.mutate<{ documentPublicId: string }>(`${policyAdmin}.createCustomAcceptance`, {
    title: "Synthetic custom acceptance", contentFormat: "plain_text", bodyText: "Synthetic typed acceptance fixture.",
  }));
  const steps: OnboardingDraftStep[] = [
    infoStep("preflight"), mfaStep, infoStep("portal_intro"), policyStep(standard),
    { key: "custom_policy", type: "custom_acceptance", policyPublicId: custom, signatureMode: "typed_name", onDecline: "stay" },
    automationStep,
  ];
  await automationsEnabled(true);
  const before = await Promise.all([
    sys.t.db.select({ id: onboardingProgress.id }).from(onboardingProgress),
    sys.t.db.select({ id: policyAcceptances.id }).from(policyAcceptances),
    sys.t.db.select({ id: policyDeclines.id }).from(policyDeclines),
    sys.t.db.select({ id: automationRuns.id }).from(automationRuns),
  ]);
  ok(await admin.browser.mutate(`${builder}.preview`, { definition: definition(steps) }));
  const after = await Promise.all([
    sys.t.db.select({ id: onboardingProgress.id }).from(onboardingProgress),
    sys.t.db.select({ id: policyAcceptances.id }).from(policyAcceptances),
    sys.t.db.select({ id: policyDeclines.id }).from(policyDeclines),
    sys.t.db.select({ id: automationRuns.id }).from(automationRuns),
  ]);
  expect(after).toEqual(before);
  const version = await publishEnabled(steps);
  ok(await admin.browser.query(`${builder}.getVersion`, { versionPublicId: version.versionPublicId }));
  const liveAdmin = await anotherSession(admin, admin.secret, admin.password);
  const liveStaff = await staffSession();
  for (const browser of [liveAdmin, liveStaff]) {
    expect((await me(browser)).nextStep).toBeNull();
    ok(await browser.query("orders.admin.list", {}));
  }

  const account = await customer("complete");
  const { browser } = account;
  const orderId = await orderFor(account);
  const { fileId, bytes } = await seedDownload(orderId);
  expect((await me(browser)).nextStep).toBe("enroll_mfa");
  expect((await me(browser)).welcomeHostsMfa).toBe(true);
  const pre = await state(browser);
  if (pre.phase !== "pre_mfa") throw new Error("Pre-MFA welcome phase missing");
  expect(pre.preMfaSlides.map((slide) => slide.stepKey)).toEqual(["preflight"]);
  expect(pre.mfaStep.stepKey).toBe(mfaStep.key);
  expect(pre.mfaPendingStep).toBe("enroll_mfa");
  expectReason(await advance(browser, { wizardVersionPublicId: pre.wizardVersionPublicId, stepKey: "preflight", expectedRowVersion: 1 }),
    "FORBIDDEN", "TRANSITION_STEP_NOT_AVAILABLE");
  const { recoverySetId } = await beginMfa(browser);
  const recovery = await state(browser);
  expect(recovery.phase === "pre_mfa" && recovery.mfaPendingStep).toBe("acknowledge_recovery_codes");
  expectReason(await browser.mutate(`${runner}.enter`), "FORBIDDEN", "TRANSITION_STEP_NOT_AVAILABLE");
  expect(await progress(account)).toHaveLength(0);
  expect(await acceptances(account)).toHaveLength(0);
  expect(await declines(account)).toHaveLength(0);
  expect(await runs(account)).toHaveLength(0);
  expect(await customerEvents(account, ["onboarding.started", "onboarding.step_completed", "onboarding.action_queued", "onboarding.completed"])).toHaveLength(0);

  await finishMfa(browser, recoverySetId);
  expect((await me(browser)).nextStep).toBe("complete_onboarding");
  expect((await state(browser)).phase).toBe("needs_enter");
  expect(await progress(account)).toHaveLength(0);
  await expectPortalBlocked(account, orderId);
  const intro = screen(await enter(browser), "info", "portal_intro");
  screen(await enter(browser), "info", "portal_intro");
  expect(await progress(account)).toHaveLength(1);
  expect(await customerEvents(account, "onboarding.started")).toHaveLength(1);
  const standardScreen = policyScreen(ok(await advance(browser, intro.input)));
  expectReason(await advance(browser, intro.input), "CONFLICT", "ONBOARDING_STEP_CHANGED");
  expectReason(await advance(browser, { ...standardScreen.input, expectedRowVersion: intro.input.expectedRowVersion }),
    "CONFLICT", "ONBOARDING_STEP_CHANGED");
  expect(await acceptances(account)).toHaveLength(0);
  const typed = screen(ok(await advance(browser, standardScreen.input)), "custom_acceptance", "custom_policy");
  expect((await advance(browser, typed.input)).status).not.toBe(200);
  expect((await acceptances(account)).length).toBe(1);
  const acceptedTyped = await advance(browser, { ...typed.input, signerName: customerName });
  expectFinished(ok(acceptedTyped));
  const evidence = await acceptances(account);
  expect(evidence.map(({ context, method, versionContentHash, signerNameEnc }) => ({
    context, method, versionContentHash, encryptedSigner: Boolean(signerNameEnc),
  }))).toEqual(expect.arrayContaining([
    { context: "onboarding", method: "portal_checkbox", versionContentHash: standardScreen.displayed.type === "info" ? null : standardScreen.displayed.contentHash, encryptedSigner: false },
    { context: "onboarding", method: "typed_signature", versionContentHash: typed.displayed.type === "info" ? null : typed.displayed.contentHash, encryptedSigner: true },
  ]));
  expect(evidence).toHaveLength(2);
  const log = ok(await admin.browser.query<{ items: { publicId: string; source: string }[] }>(`${policyAdmin}.acceptanceLog.list`, { source: "onboarding" }));
  for (const row of evidence) expect(log.items.some((item) => item.source === "onboarding" && item.publicId === row.publicId)).toBe(true);
  const [row] = await progress(account);
  expect(row?.state).toBe("completed");
  const privacy = JSON.stringify({ stepResults: row?.stepResults, audit: await sys.audit({ requestId: acceptedTyped.requestId }) });
  expect(privacy.includes(customerName)).toBe(false);
  if (typed.displayed.type !== "info") expect(privacy.includes(typed.displayed.bodyText)).toBe(false);
  expect(await customerEvents(account, "onboarding.completed")).toHaveLength(1);
  expect((await me(browser)).nextStep).toBeNull();
  ok(await browser.query("orders.get", { orderId }));
  ok(await browser.query("engagement.notifications.list", {}));
  const { ticket } = ok(await browser.mutate<{ ticket: string }>("files.issueDownloadTicket", { fileId }));
  const afterDownload = await browser.raw("post", "/api/files/download").buffer(true)
    .parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      response.on("end", () => done(null, Buffer.concat(chunks)));
    }).send({ ticket });
  expect(afterDownload.status).toBe(200);
  expect(afterDownload.headers["content-disposition"]).toMatch(/^attachment;/u);
  expect(Buffer.isBuffer(afterDownload.body) && bytes.equals(afterDownload.body)).toBe(true);

  const [run] = await runs(account);
  expect(run?.dedupKey).toBe(`onb:v${version.versionNumber}:u${account.id}:s:${automationStep.key}`);
  expect(await queuedJob(run!.jobPublicId!)).toEqual({ type: "automations.execute_run", state: "queued" });
  expect((await advance(browser, { ...typed.input, signerName: customerName })).status).not.toBe(200);
  expect(await runs(account)).toHaveLength(1);
  expect(await acceptances(account)).toHaveLength(2);
  await sys.drainJobs();
  expect((await runs(account))[0]?.state).toBe("completed");
});

it("ends only the initiating session, deduplicates declines, and resumes the same policy on sign-in", async () => {
  const doc = await standardPolicy("end-session");
  const wizard = await publishEnabled(policyFixture(doc));
  const account = await signedInPending("end-session");
  const { browser } = account;
  const survivor = await anotherSession(account, account.secret);
  const pending = policyScreen(await enter(browser));
  const firstDecline = await decline(browser, pending.input);
  expect(ok(firstDecline)).toEqual({ outcome: "session_ended", signedOutReason: "onboarding_declined" });
  expect(Boolean(browser.sessionToken)).toBe(false);
  expect((await decline(browser, pending.input)).status).toBe(401);
  expect((await me(survivor)).nextStep).toBe("complete_onboarding");
  const revocations = await sys.audit({ requestId: firstDecline.requestId, eventName: "auth.session.revoked" });
  expect(revocations.map(({ reasonCode, attributes }) => ({ reasonCode, source: attributes?.source }))).toEqual([
    { reasonCode: "ONBOARDING_DECLINED", source: "onboarding" },
  ]);
  const sessionRows = () => sys.t.db.select({ revokedAt: userSessions.revokedAt, revokeReason: userSessions.revokeReason })
    .from(userSessions).where(eq(userSessions.userId, account.id));
  expect((await sessionRows()).filter(({ revokedAt }) => revokedAt === null)).toHaveLength(1);
  expect((await sessionRows()).filter(({ revokeReason }) => revokeReason === "onboarding_declined")).toHaveLength(1);
  expect(await declines(account)).toMatchObject([{ context: "onboarding", sessionEnded: true, wizardVersion: wizard.versionNumber }]);
  expect(await progress(account)).toMatchObject([{ state: "declined", currentStepKey: "standard_policy" }]);

  const repeat = await anotherSession(account, account.secret);
  const resumed = policyScreen(await enter(repeat));
  expect(resumed.input).toMatchObject({ wizardVersionPublicId: pending.input.wizardVersionPublicId, stepKey: pending.input.stepKey });
  expect(ok(await decline(repeat, resumed.input)).outcome).toBe("session_ended");
  expect(Boolean(repeat.sessionToken)).toBe(false);
  expect((await me(survivor)).nextStep).toBe("complete_onboarding");
  expect(await declines(account)).toHaveLength(1);
  const events = await policyDeclineEvents(account);
  expect(events.filter(({ eventName }) => eventName === "policy.declined")).toHaveLength(1);
  expect(events.filter(({ eventName }) => eventName === "onboarding.declined")).toHaveLength(1);
  expect(events.filter(({ eventName }) => eventName === "onboarding.session_ended")).toHaveLength(2);
  const returning = await anotherSession(account, account.secret);
  expectFinished(ok(await advance(returning, policyScreen(await enter(returning)).input)));
  expect((await me(returning)).nextStep).toBeNull();
  expect(await acceptances(account)).toHaveLength(1);
});

it("records stay once, refuses stale decline and leaves the customer on the same screen until acceptance", async () => {
  const doc = await standardPolicy("stay");
  await publishEnabled(policyFixture(doc, "stay"));
  const account = await signedInPending("stay");
  const { browser } = account;
  const current = policyScreen(await enter(browser));
  const response = ok(await decline(browser, current.input));
  if (response.outcome !== "stay") throw new Error("Expected stay outcome");
  const stayed = policyScreen(response.state);
  expect(stayed.displayed.type !== "info" && stayed.displayed.declinedStay).toBe(true);
  expect((await me(browser)).nextStep).toBe("complete_onboarding");
  expectReason(await browser.query("orders.list", {}), "REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING");
  expectReason(await decline(browser, current.input), "CONFLICT", "ONBOARDING_STEP_CHANGED");
  expect(ok(await decline(browser, stayed.input)).outcome).toBe("stay");
  expect(await declines(account)).toMatchObject([{ context: "onboarding", sessionEnded: false }]);
  expect(await acceptances(account)).toHaveLength(0);
  expect((await policyDeclineEvents(account)).map(({ eventName }) => eventName).sort()).toEqual(["onboarding.declined", "policy.declined"]);
  expectFinished(ok(await advance(browser, policyScreen(await state(browser)).input)));
});

it("refuses a stale wizard version, reconciles existing acceptance, and only opens a completed customer on require-repeat", async () => {
  const doc = await standardPolicy("wizard-version");
  const old = await publishEnabled([...policyFixture(doc), infoStep("old_summary")]);
  const account = await signedInPending("wizard-version");
  const { browser } = account;
  const accepted = ok(await advance(browser, policyScreen(await enter(browser)).input));
  const last = screen(accepted, "info", "old_summary");
  expect(last.input.wizardVersionPublicId).toBe(old.versionPublicId);
  const next = await publishEnabled([...policyFixture(doc), infoStep("new_summary")]);
  expectReason(await advance(browser, last.input), "CONFLICT", "ONBOARDING_VERSION_CHANGED");
  expect(await acceptances(account)).toHaveLength(1);
  expect(await progress(account)).toMatchObject([{ versionNumber: old.versionNumber, state: "in_progress", currentStepKey: "old_summary" }]);
  const reconciled = screen(await enter(browser), "info", "new_summary");
  expect(reconciled.input.wizardVersionPublicId).toBe(next.versionPublicId);
  expectFinished(ok(await advance(browser, reconciled.input)));
  expect(await acceptances(account)).toHaveLength(1);

  await publishEnabled([...policyFixture(doc), infoStep("normal_publish")]);
  const unchanged = await anotherSession(account, account.secret);
  expect((await me(unchanged)).nextStep).toBeNull();
  const repeated = await publishEnabled([...policyFixture(doc), infoStep("repeat_publish")], true);
  const reopened = await anotherSession(account, account.secret);
  expect((await me(reopened)).nextStep).toBe("complete_onboarding");
  const repeatScreen = screen(await enter(reopened), "info", "repeat_publish");
  expect(repeatScreen.input.wizardVersionPublicId).toBe(repeated.versionPublicId);
  expectFinished(ok(await advance(reopened, repeatScreen.input)));
  expect(await acceptances(account)).toHaveLength(1);
});

it("refuses a previous policy version or wrong hash and accepts the current proof", async () => {
  const doc = await standardPolicy("policy-version");
  await publishEnabled(policyFixture(doc));
  const account = await signedInPending("policy-version");
  const { browser } = account;
  const stale = policyScreen(await enter(browser));
  const nextVersion = await revisePolicy(doc);
  expectReason(await advance(browser, stale.input), "CONFLICT", "POLICY_VERSION_CHANGED");
  expect(await acceptances(account)).toHaveLength(0);
  const current = policyScreen(await state(browser));
  expect(current.input).toMatchObject({ policyVersionPublicId: nextVersion, expectedRowVersion: stale.input.expectedRowVersion });
  expectReason(await advance(browser, { ...current.input, contentHash: "0".repeat(64) }), "CONFLICT", "POLICY_VERSION_CHANGED");
  expect(await acceptances(account)).toHaveLength(0);
  expectFinished(ok(await advance(browser, current.input)));
  expect(await acceptances(account)).toMatchObject([{ context: "onboarding", versionContentHash: current.displayed.type === "info" ? null : current.displayed.contentHash }]);
});

it("blocks retirement through Policy Centre, fails closed when a dependency disappears, and releases on disable", async () => {
  const doc = await standardPolicy("unavailable");
  await publishEnabled(policyFixture(doc));
  const account = await signedInPending("unavailable");
  const { browser } = account;
  await elevate();
  const { document } = ok(await admin.browser.query<{ document: { version: number } }>(`${policyAdmin}.getDocument`, { documentPublicId: doc }));
  expectReason(await admin.browser.mutate(`${policyAdmin}.updateDocument`, {
    documentPublicId: doc, expectedVersion: document.version, title: "Synthetic portal policy", audience: "customer",
    active: false, requiresAcceptance: false, requiresTypedSignature: false,
  }), "CONFLICT", "POLICY_IN_USE_BY_WELCOME_WIZARD");
  const [before] = await sys.t.db.select({ active: policyDocuments.active }).from(policyDocuments).where(eq(policyDocuments.publicId, doc));
  expect(before?.active).toBe(true);
  // Fault injection only: a normal retirement cannot create this invalid state.
  await sys.t.db.update(policyDocuments).set({ active: false }).where(eq(policyDocuments.publicId, doc));
  for (let attempt = 0; attempt < 2; attempt++) {
    const blocked = await enter(browser);
    if (blocked.phase !== "active") throw new Error(`Expected blocked runner, got ${blocked.phase}`);
    expect({ status: blocked.status, blockedCode: blocked.blockedCode, noScreen: blocked.currentScreen === null }).toEqual({
      status: "blocked", blockedCode: "ONBOARDING_POLICY_UNAVAILABLE", noScreen: true,
    });
  }
  const alerts = await sys.t.db.select({ state: operationalAlerts.state }).from(operationalAlerts).where(and(
    eq(operationalAlerts.code, "ONBOARDING_POLICY_UNAVAILABLE"), eq(operationalAlerts.source, "onboarding"),
  ));
  expect(alerts).toEqual([{ state: "open" }]);
  expect((await customerEvents(account, "onboarding.step_blocked_unavailable")).length).toBeGreaterThan(0);
  expect(await customerEvents(account, "onboarding.completed")).toHaveLength(0);
  expect(await acceptances(account)).toHaveLength(0);
  expectReason(await browser.query("orders.list", {}), "REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING");
  ok(await setEnabled(false));
  ok(await browser.query("orders.list", {}));
  expect((await progress(account)).some((row) => row.state === "completed")).toBe(false);
  expectReason(await setEnabled(true), "CONFLICT", "ONBOARDING_PUBLISHED_VERSION_BROKEN");
});

it("completes without creating an embedded run when the automations main switch is off", async () => {
  await automationsEnabled(false);
  try {
    await publishEnabled([infoStep("visible_slide"), automationStep]);
    const account = await signedInPending("disabled-actions");
    const visible = screen(await enter(account.browser), "info", "visible_slide");
    const before = await sys.t.db.select({ id: jobRuns.id }).from(jobRuns).where(eq(jobRuns.type, "automations.execute_run"));
    expectFinished(ok(await advance(account.browser, visible.input)));
    expect(await runs(account)).toHaveLength(0);
    expect(await sys.t.db.select({ id: jobRuns.id }).from(jobRuns).where(eq(jobRuns.type, "automations.execute_run"))).toEqual(before);
    const [row] = await progress(account);
    expect(row?.stepResults).toEqual(expect.arrayContaining([expect.objectContaining({ stepKey: automationStep.key, outcome: "skipped" })]));
    const events = await customerEvents(account, "onboarding.action_skipped");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events).toLowerCase().includes("automations_disabled")).toBe(true);
  } finally { await automationsEnabled(true); }
});

it("purges customer progress and declines while retaining unrelated progress", async () => {
  const doc = await standardPolicy("purge");
  await publishEnabled(policyFixture(doc, "stay"));
  const removed = await signedInPending("purge");
  const other = await signedInPending("purge-control");
  ok(await decline(removed.browser, policyScreen(await enter(removed.browser)).input));
  policyScreen(await enter(other.browser));
  expect(await declines(removed)).toHaveLength(1);
  expect(await progress(removed)).toHaveLength(1);
  const before = (await progress(other)).map(({ publicId }) => publicId);
  expect(before).toHaveLength(1);
  await elevate();
  ok(await admin.browser.mutate("identity.admin.customers.setStatus", {
    customerId: removed.publicId, status: "suspended", reasonCode: "SYNTHETIC_WIZARD_TEST",
  }));
  const target = { kind: "customer", publicId: removed.publicId };
  const { batchId } = ok(await admin.browser.mutate<{ batchId: string }>("trash.moveToTrash", {
    ...target, idempotencyKey: "welcome-customers-trash-purge",
  }));
  expect(await progress(removed)).toHaveLength(1);
  expect(await declines(removed)).toHaveLength(1);
  const result = ok(await admin.browser.mutate<{ results: unknown[] }>("trash.purge", {
    items: [{ ...target, batchId }], confirmation: removed.customerRef, idempotencyKey: "welcome-customers-purge-final",
  }));
  expect(result.results).toMatchObject([{ ...target, ok: true }]);
  expect(await declines(removed)).toHaveLength(0);
  expect(await progress(removed)).toHaveLength(0);
  expect((await progress(other)).map(({ publicId }) => publicId)).toEqual(before);
});
