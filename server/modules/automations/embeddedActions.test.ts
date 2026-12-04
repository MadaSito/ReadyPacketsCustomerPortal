import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import type { UserRole } from "../../../shared/domain.js";
import type { OnboardingEmbeddedAction } from "../../../shared/onboardingActions.js";
import type { Services } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { ClaimedJob, Db, DbOrTx, JobResult, SessionPrincipal, Tx } from "../../core/types.js";
import { createCallerFactory, router, type TrpcContext } from "../../trpc/trpc.js";
import { createAuditEmitter } from "../audit/emitter.js";
import { createAuditModule, type AuditModule } from "../audit/index.js";
import * as auditTables from "../audit/schema.js";
import * as complianceTables from "../compliance/schema.js";
import { createEngagementModule, type EngagementModule } from "../engagement/index.js";
import * as engagementTables from "../engagement/schema.js";
import { users, type UserStatus } from "../identity/schema.js";
import { createOpsAlertsModule, type OpsAlertsModule } from "../opsAlerts/index.js";
import * as opsAlertTables from "../opsAlerts/schema.js";
import * as orderTables from "../orders/schema.js";
import { platformSettings } from "../platform/schema.js";
import { createSettingsStore } from "../platform/settingsStore.js";
import {
  JOB_EVALUATE_EVENT,
  JOB_EXECUTE_RUN,
  createAutomationsModule,
  registerAutomationTrigger,
  type AutomationResolvedTriggerContext,
  type AutomationsModule,
} from "./index.js";
import { automationsRouter } from "./router.js";
import * as automationTables from "./schema.js";

const testSchema = {
  users,
  platformSettings,
  ...auditTables,
  ...orderTables,
  ...engagementTables,
  ...complianceTables,
  ...opsAlertTables,
  ...automationTables,
};

const appTestRouter = router({
  automations: automationsRouter,
});
const createCaller = createCallerFactory(appTestRouter);

interface SyntheticUser {
  id: number;
  publicId: string;
  email: string;
  name: string;
  role: UserRole;
  principal: SessionPrincipal;
}

interface CapturedStageWebhook {
  targetKey: string;
  orderPublicId: string | null;
  stageKey: string | null;
  triggerSource: "stage_bundle" | "automation_rule";
  idempotencyKey: string;
  correlationId?: string;
  eventKey: string;
  payload: Record<string, unknown>;
}

let seq = 0;

async function insertUser(
  h: TestHarness,
  db: Db,
  opts: {
    role?: UserRole;
    status?: UserStatus;
    name?: string;
    stepUp?: boolean;
    trashedAt?: Date | null;
  } = {},
): Promise<SyntheticUser> {
  seq += 1;
  const publicId = ulid(h.clock.now().getTime() + seq);
  const role = opts.role ?? "customer";
  const email = `inc12.user.${seq}@synthetic.test`;
  const name = opts.name ?? "Zeus Greene";
  const customerRef = role === "customer" ? `CUST-12-${String(seq).padStart(4, "0")}` : null;

  await db.insert(users).values({
    publicId,
    customerRef,
    role,
    status: opts.status ?? "active",
    emailEnc: h.deps.crypto.encrypt(email, `users.email:${publicId}`),
    emailIndex: h.deps.crypto.blindIndex(email, "users.email"),
    emailVerifiedAt: h.clock.now(),
    nameEnc: h.deps.crypto.encrypt(name, `users.name:${publicId}`),
    ...(opts.trashedAt ? { trashedAt: opts.trashedAt } : {}),
  });
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.publicId, publicId));
  const principal = fakePrincipal({
    userId: row!.id,
    userPublicId: publicId,
    role,
    stepUpAt: opts.stepUp ? h.clock.now() : null,
    state: "full",
  });
  return { id: row!.id, publicId, email, name, role, principal };
}

let onboardingTriggersRegistered = false;
function ensureOnboardingTriggersRegistered() {
  if (onboardingTriggersRegistered) return;
  registerAutomationTrigger({
    key: "onboarding.completed",
    entry: {
      key: "onboarding.completed",
      label: "Welcome wizard completed",
      group: "Accounts",
      owner: "onboarding",
      description: "A customer finished the welcome wizard.",
      eventName: "onboarding.completed",
      outcomes: ["completed"],
      resourceType: "user",
      fields: [
        { key: "wizard_version", label: "Wizard version", type: "number", from: "event" },
        { key: "wizard_version_public_id", label: "Wizard version ID", type: "public_id", from: "event" },
        { key: "portal_link", label: "Portal link", type: "string", from: "context" },
        { key: "recipient_name", label: "Recipient name", type: "string", from: "context", personal: true },
      ],
      recipients: [
        { key: "actor", label: "The customer", kind: "user" },
        { key: "administrators", label: "Administrators", kind: "role" },
        { key: "staff", label: "All staff", kind: "role" },
      ],
    },
    async resolveContext({ event, db }): Promise<AutomationResolvedTriggerContext> {
      const userPub = event.resource?.type === "user" ? event.resource.publicId : undefined;
      if (!userPub) return {};
      const [u] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.publicId, userPub))
        .limit(1);
      return {
        fields: { portal_link: "https://portal.synthetic.test/portal" },
        recipients: u ? { actor: [u.id] } : {},
      };
    },
  });
  onboardingTriggersRegistered = true;
}

describe("automations module — Increment 12 D4 embedded onboarding actions & user trash fence", () => {
  let t: TestDb;
  let h: TestHarness;
  let auditCenter: AuditModule;
  let opsAlerts: OpsAlertsModule;
  let engagement: EngagementModule;
  let automationsMod: AutomationsModule;

  let subscriptionPublicId: string;
  let webhookEnabled: boolean;
  let capturedWebhooks: CapturedStageWebhook[];

  function callerFor(principal: SessionPrincipal | null) {
    const ctx: TrpcContext = {
      request: newRequestContext("test", { correlationId: ulid(h.clock.now().getTime() + (++seq)) }),
      services: h.services as Services,
      session: principal,
      transport: { issue: () => {}, clear: () => {} },
    };
    return createCaller(ctx);
  }

  async function drainAllJobs(): Promise<void> {
    for (let round = 0; round < 6; round += 1) {
      if (h.jobs.enqueued.length === 0) break;
      await h.jobs.runAll(JOB_EVALUATE_EVENT);
      await h.jobs.runAll(JOB_EXECUTE_RUN);
    }
  }

  beforeAll(async () => {
    ensureOnboardingTriggersRegistered();
    t = await createTestDb({ schema: testSchema });
  });

  afterAll(async () => {
    await t?.cleanup();
  });

  beforeEach(async () => {
    const [tableRows] = await t.pool.query("SHOW TABLES");
    await t.pool.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const row of tableRows as Array<Record<string, string>>) {
      const tbl = Object.values(row)[0]!;
      await t.pool.query(`TRUNCATE TABLE \`${tbl}\``);
    }
    await t.pool.query("SET FOREIGN_KEY_CHECKS = 1");

    h = createTestDeps({ db: t.db });
    const durableAudit = createAuditEmitter({
      config: h.deps.config,
      db: t.db,
      clock: h.clock,
      logger: h.deps.logger,
      crypto: h.deps.crypto,
    });
    const realSettings = createSettingsStore({
      db: t.db,
      clock: h.clock,
      logger: h.deps.logger,
      crypto: h.deps.crypto,
      audit: durableAudit,
    });

    const mutableDeps = h.deps as unknown as Record<string, unknown>;
    const mutableServices = h.services as unknown as Record<string, unknown>;
    mutableDeps.audit = durableAudit;
    mutableDeps.settings = realSettings;
    mutableServices.audit = durableAudit;
    mutableServices.settings = realSettings;

    subscriptionPublicId = ulid(h.clock.now().getTime() + 900);
    webhookEnabled = true;
    capturedWebhooks = [];

    mutableServices.identity = {
      async getUser(userId: number, opts?: { tx?: DbOrTx }) {
        const [row] = await (opts?.tx ?? t.db).select().from(users).where(eq(users.id, userId)).limit(1);
        if (!row) return null;
        return {
          id: row.id,
          publicId: row.publicId,
          customerRef: row.customerRef,
          role: row.role,
          status: row.status,
          email: h.deps.crypto.decrypt(row.emailEnc, `users.email:${row.publicId}`),
          name: h.deps.crypto.decrypt(row.nameEnc, `users.name:${row.publicId}`),
          emailVerified: row.emailVerifiedAt !== null,
        };
      },
      async getUserByPublicId(publicId: string, opts?: { tx?: DbOrTx }) {
        const [row] = await (opts?.tx ?? t.db).select().from(users).where(eq(users.publicId, publicId)).limit(1);
        if (!row) return null;
        return {
          id: row.id,
          publicId: row.publicId,
          customerRef: row.customerRef,
          role: row.role,
          status: row.status,
          email: h.deps.crypto.decrypt(row.emailEnc, `users.email:${row.publicId}`),
          name: h.deps.crypto.decrypt(row.nameEnc, `users.name:${row.publicId}`),
          emailVerified: row.emailVerifiedAt !== null,
        };
      },
      sessions: {
        assertCurrent: async (principal: SessionPrincipal, tx: Tx) => {
          const [u] = await tx.select().from(users).where(eq(users.id, principal.userId)).limit(1);
          if (!u || u.status !== "active" || u.role !== principal.role || u.trashedAt !== null) {
            throw new DomainError("UNAUTHENTICATED", "SESSION_NOT_CURRENT", "Session inactive.");
          }
          return {
            pendingSteps: [] as string[],
            role: u.role,
            stepUpAt: principal.stepUpAt,
            mfaVerifiedAt: principal.mfaVerifiedAt,
          };
        },
      },
    };

    mutableServices.mailTemplates = {
      async listForAutomations() {
        return {
          items: [
            {
              templateKey: "custom.welcome_customer",
              name: "Welcome Customer",
              category: "account",
              kind: "custom",
              declaredVars: [
                { name: "recipient_name", sensitive: false },
                { name: "wizard_version", sensitive: false },
              ],
            },
          ],
        };
      },
    };

    mutableServices.integrations = {
      egress: {
        async fetchPinned() {
          return { status: 200, headers: new Headers(), body: new Uint8Array() };
        },
      },
      workflowWebhooks: {
        async listOptions() {
          return [
            {
              targetKey: `subscription:${subscriptionPublicId}`,
              kind: "subscription" as const,
              label: "Onboarding CRM Subscription",
              configured: true,
              enabled: webhookEnabled,
              signingEnabled: true,
              subscriptionPublicId,
            },
            {
              targetKey: "production:P101",
              kind: "production" as const,
              label: "Production P101",
              configured: true,
              enabled: true,
              signingEnabled: true,
              productionWebhookId: "P101" as const,
            },
          ];
        },
        async listStageWebhookTargets() {
          return this.listOptions();
        },
        async validateTargetKey(targetKey: string) {
          if (targetKey === `subscription:${subscriptionPublicId}`) {
            return {
              valid: true,
              configured: true,
              enabled: webhookEnabled,
              reasonCode: !webhookEnabled ? "WEBHOOK_SUBSCRIPTION_DISABLED" : null,
              message: !webhookEnabled ? "Subscription is disabled." : "Subscription ready.",
            };
          }
          if (targetKey === "production:P101") {
            return {
              valid: true,
              configured: true,
              enabled: true,
              reasonCode: null,
              message: "Production P101 ready.",
            };
          }
          return {
            valid: false,
            configured: false,
            enabled: false,
            reasonCode: "WEBHOOK_TARGET_NOT_FOUND",
            message: "Unknown webhook target.",
          };
        },
        async enqueueStageWebhook(input: CapturedStageWebhook) {
          if (input.targetKey === `subscription:${subscriptionPublicId}` && !webhookEnabled) {
            return {
              outcome: "disabled" as const,
              targetKey: input.targetKey,
              deliveryPublicId: null,
              dispatchPublicId: null,
              reasonCode: "WEBHOOK_SUBSCRIPTION_DISABLED",
              message: "Subscription disabled.",
            };
          }
          if (input.targetKey !== `subscription:${subscriptionPublicId}`) {
            return {
              outcome: "refused" as const,
              targetKey: input.targetKey,
              deliveryPublicId: null,
              dispatchPublicId: null,
              reasonCode: "WEBHOOK_TARGET_NOT_FOUND",
              message: "Target not found.",
            };
          }
          capturedWebhooks.push(input);
          return {
            outcome: "queued" as const,
            targetKey: input.targetKey,
            deliveryPublicId: ulid(h.clock.now().getTime() + capturedWebhooks.length),
            dispatchPublicId: null,
            reasonCode: null,
            message: "Queued signed webhook delivery.",
          };
        },
      },
    };

    auditCenter = createAuditModule(h.deps);
    mutableServices.auditCenter = auditCenter;

    opsAlerts = createOpsAlertsModule(h.deps);
    mutableServices.opsAlerts = opsAlerts;

    engagement = createEngagementModule(h.deps);
    mutableServices.engagement = engagement;

    automationsMod = createAutomationsModule(h.deps);
    mutableServices.automations = automationsMod;

    auditCenter.init?.();
    opsAlerts.init?.();
    engagement.init?.();
    automationsMod.init?.();
  });

  it("validates embedded actions non-throwingly, rejecting order actions, secrets, raw URLs, P101-P401, and personal vars in alerts/tickets", async () => {
    const emptyCheck = await automationsMod.validateEmbeddedActions([]);
    expect(emptyCheck.valid).toBe(false);
    expect(emptyCheck.issues[0]?.code).toBe("EMBEDDED_ACTIONS_MIN");

    const tooMany = Array.from({ length: 6 }, (_, idx) => ({
      stepKey: `s_${idx + 1}`,
      actionKey: "notification.send_in_app" as const,
      config: { recipientKey: "actor", title: "Hi", body: "Welcome" },
    }));
    const maxCheck = await automationsMod.validateEmbeddedActions(tooMany);
    expect(maxCheck.valid).toBe(false);
    expect(maxCheck.issues.some((i) => i.code === "EMBEDDED_ACTIONS_MAX")).toBe(true);

    // Rejects webhook.call, order.set_completion, production:P101, raw URL, and personal {{recipient_name}} in alerts & tickets
    const forbiddenCheck = await automationsMod.validateEmbeddedActions([
      {
        stepKey: "raw_wh",
        actionKey: "webhook.call",
        config: { url: "https://evil.synthetic.test/hook" },
      },
      {
        stepKey: "ord_comp",
        actionKey: "order.set_completion",
        config: { kind: "fixed", percent: 50, delayMinutes: 0 },
      },
      {
        stepKey: "prod_wh",
        actionKey: "webhook.enqueue_subscription",
        config: { targetKey: "production:P101" },
      },
      {
        stepKey: "pii_alert",
        actionKey: "dashboard.create_alert",
        config: { severity: "warning", titleTemplate: "Alert for {{recipient_name}}" },
      },
      {
        stepKey: "pii_ticket",
        actionKey: "support.create_ticket",
        config: {
          recipientKey: "actor",
          category: "account",
          priority: "normal",
          subject: "Ticket for {{recipient_name}}",
          body: "Body for {{recipient_name}}",
        },
      },
    ] as unknown as OnboardingEmbeddedAction[]);
    expect(forbiddenCheck.valid).toBe(false);
    const codes = forbiddenCheck.issues.map((i) => i.code);
    expect(codes).toContain("EMBEDDED_ACTION_FORBIDDEN");
    expect(codes).toContain("AUTOMATION_ORDER_CONTEXT_REQUIRED");
    expect(
      forbiddenCheck.issues.filter((i) => i.code === "UNKNOWN_TEMPLATE_VARIABLE"),
    ).toHaveLength(2);

    // Accepts all 5 allowed actions with safe non-personal templates and subscription:<ULID>
    const validSteps: OnboardingEmbeddedAction[] = [
      {
        stepKey: "s_mail",
        actionKey: "email.send_template",
        config: {
          recipientMode: "trigger",
          recipientKey: "actor",
          templateKey: "automations.generic_notice",
          subject: "Welcome {{recipient_name}}",
          body: "Completed wizard v{{wizard_version}} step {{step_key}}.",
        },
      },
      {
        stepKey: "s_notify",
        actionKey: "notification.send_in_app",
        config: {
          recipientKey: "actor",
          title: "Welcome {{recipient_name}}",
          body: "Step {{step_key}} complete.",
        },
      },
      {
        stepKey: "s_alert",
        actionKey: "dashboard.create_alert",
        config: {
          severity: "warning",
          titleTemplate: "Wizard v{{wizard_version}} step {{step_key}}",
        },
      },
      {
        stepKey: "s_ticket",
        actionKey: "support.create_ticket",
        config: {
          recipientKey: "actor",
          category: "account",
          priority: "normal",
          subject: "Onboarding check-in v{{wizard_version}}",
          body: "Step {{step_key}} completed.",
        },
      },
      {
        stepKey: "s_webhook",
        actionKey: "webhook.enqueue_subscription",
        config: {
          targetKey: `subscription:${subscriptionPublicId}`,
          includeEvaluatedFields: true,
        },
      },
    ];
    const okCheck = await automationsMod.validateEmbeddedActions(validSteps);
    expect(okCheck.valid).toBe(true);
    expect(okCheck.engineEnabled).toBe(false);
    expect(okCheck.normalizedSteps).toHaveLength(5);

    // Draft-save mode (`checkLiveDependencies: false`) allows temporarily disabled subscriptions while publish mode rejects them
    webhookEnabled = false;
    const draftCheck = await automationsMod.validateEmbeddedActions(validSteps, {
      checkLiveDependencies: false,
    });
    expect(draftCheck.valid).toBe(true);
    const publishCheck = await automationsMod.validateEmbeddedActions(validSteps, {
      checkLiveDependencies: true,
    });
    expect(publishCheck.valid).toBe(false);
    expect(publishCheck.issues.some((i) => i.code === "WEBHOOK_SUBSCRIPTION_UNAVAILABLE")).toBe(true);
  });

  it("runs dry-run preview via automations.embedded.preview with zero side effects and strips personal recipient_name", async () => {
    const admin = await insertUser(h, t.db, { role: "admin", stepUp: false, name: "Ada Admin" });
    const staff = await insertUser(h, t.db, { role: "staff", stepUp: false, name: "Sam Staff" });

    const steps: OnboardingEmbeddedAction[] = [
      {
        stepKey: "s_notify",
        actionKey: "notification.send_in_app",
        config: {
          recipientKey: "actor",
          title: "Hello {{recipient_name}}",
          body: "Finished {{step_key}} on v{{wizard_version}}.",
        },
      },
      {
        stepKey: "s_webhook",
        actionKey: "webhook.enqueue_subscription",
        config: {
          targetKey: `subscription:${subscriptionPublicId}`,
          includeEvaluatedFields: true,
        },
      },
    ];

    // Staff lacks onboarding.manage capability
    await expect(
      callerFor(staff.principal).automations.embedded.preview({ steps }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Admin without step-up can preview while engine is off (default) AND after engine is turned on
    const previewOff = await callerFor(admin.principal).automations.embedded.preview({
      steps,
      triggerKey: "onboarding.step_completed",
    });
    expect(previewOff.dryRun).toBe(true);
    expect(previewOff.valid).toBe(true);
    expect(previewOff.engineEnabled).toBe(false);
    expect(previewOff.plannedSteps.every((p) => !p.wouldRun)).toBe(true);

    const adminStepUp = await insertUser(h, t.db, { role: "admin", stepUp: true, name: "Root Admin" });
    await automationsMod.updateSettings(adminStepUp.principal, { enabled: true });

    const preview = await callerFor(admin.principal).automations.embedded.preview({
      steps,
      triggerKey: "onboarding.step_completed",
      sampleFields: {
        recipient_name: "Zeus Greene",
        step_key: "welcome_notify",
        wizard_version: 2,
      },
    });
    expect(preview.dryRun).toBe(true);
    expect(preview.valid).toBe(true);
    expect(preview.engineEnabled).toBe(true);
    expect(preview.plannedSteps).toHaveLength(2);
    expect(preview.plannedSteps.every((p) => p.wouldRun)).toBe(true);
    for (const planned of preview.plannedSteps) {
      expect(planned.previewSummary).not.toContain("Zeus Greene");
    }

    // Zero side effects in DB / outbox / jobs / webhooks
    expect(h.mailer.sent).toHaveLength(0);
    expect(h.jobs.enqueued).toHaveLength(0);
    expect(capturedWebhooks).toHaveLength(0);
    const runs = await t.db.select().from(automationTables.automationRuns);
    expect(runs).toHaveLength(0);
  });

  it("enqueues embedded actions idempotently with automationId = 0, executes all 5 actions without leaking PII/URLs/secrets, and emits onboarding.action_completed", async () => {
    const admin = await insertUser(h, t.db, { role: "admin", stepUp: true, name: "Ada Admin" });
    await automationsMod.updateSettings(admin.principal, { enabled: true });
    const zeus = await insertUser(h, t.db, { role: "customer", name: "Zeus Greene" });
    const wizardVersionPublicId = ulid(h.clock.now().getTime() + 500);

    const steps: OnboardingEmbeddedAction[] = [
      {
        stepKey: "s_mail",
        actionKey: "email.send_template",
        config: {
          recipientMode: "trigger",
          recipientKey: "actor",
          templateKey: "automations.generic_notice",
          subject: "Welcome {{recipient_name}}",
          body: "Step {{step_key}} complete.",
        },
      },
      {
        stepKey: "s_notify",
        actionKey: "notification.send_in_app",
        config: {
          recipientKey: "actor",
          title: "Welcome {{recipient_name}}",
          body: "Wizard v{{wizard_version}} ready.",
        },
      },
      {
        stepKey: "s_alert",
        actionKey: "dashboard.create_alert",
        config: {
          severity: "warning",
          titleTemplate: "Onboarding step {{step_key}} reached",
        },
      },
      {
        stepKey: "s_ticket",
        actionKey: "support.create_ticket",
        config: {
          recipientKey: "actor",
          category: "account",
          priority: "normal",
          subject: "Welcome check-in v{{wizard_version}}",
          body: "Automated check-in for step {{step_key}}.",
        },
      },
      {
        stepKey: "s_webhook",
        actionKey: "webhook.enqueue_subscription",
        config: {
          targetKey: `subscription:${subscriptionPublicId}`,
          includeEvaluatedFields: true,
        },
      },
    ];

    const enqueueInput = {
      sourcePublicId: wizardVersionPublicId,
      sourceName: "Welcome wizard",
      sourceVersion: 2,
      stepKey: "welcome_notify",
      triggerKey: "onboarding.step_completed",
      idempotencyKey: `onb:v2:u${zeus.id}:s:welcome_notify`,
      actorUserId: zeus.id,
      subjectUserId: zeus.id,
      fields: {
        wizard_version: 2,
        wizard_version_public_id: wizardVersionPublicId,
        step_key: "welcome_notify",
        step_type: "automation",
        portal_link: "https://portal.synthetic.test/portal",
        recipient_name: "Zeus Greene",
      },
      steps,
      parentCorrelationId: "req-zeus-advance-1",
    };

    const first = await t.db.transaction((tx) =>
      automationsMod.enqueueEmbeddedActions(enqueueInput, tx),
    );
    expect(first.status).toBe("queued");
    expect(first.sourceKey).toBe("onboarding:2:welcome_notify");
    expect(first.runPublicId).toBeTruthy();

    // Retry / double-click with identical idempotencyKey deduplicates cleanly
    const second = await t.db.transaction((tx) =>
      automationsMod.enqueueEmbeddedActions(enqueueInput, tx),
    );
    expect(second.status).toBe("deduplicated");
    expect(second.runPublicId).toBe(first.runPublicId);

    const allRunsBeforeDrain = await t.db.select().from(automationTables.automationRuns);
    expect(allRunsBeforeDrain).toHaveLength(1);
    expect(allRunsBeforeDrain[0]!.automationId).toBe(0);

    await drainAllJobs();

    // Verify hydrated run view exposes embeddedSourceKey
    const listed = await callerFor(admin.principal).automations.runs.list({ limit: 10 });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]!.state).toBe("completed");
    expect(listed.items[0]!.embeddedSourceKey).toBe("onboarding:2:welcome_notify");
    expect(listed.items[0]!.steps).toHaveLength(5);
    expect(listed.items[0]!.steps.every((s) => s.state === "completed")).toBe(true);

    // Mailer + notification received personal greeting at render time, while webhook payload stripped recipient_name & holds no URLs/secrets
    expect(h.mailer.sent).toHaveLength(1);
    expect(capturedWebhooks).toHaveLength(1);
    expect(capturedWebhooks[0]!.orderPublicId).toBeNull();
    expect(capturedWebhooks[0]!.targetKey).toBe(`subscription:${subscriptionPublicId}`);
    const whSerialized = JSON.stringify(capturedWebhooks[0]!.payload);
    expect(whSerialized).not.toContain("Zeus Greene");
    expect(whSerialized).not.toContain("recipient_name");
    expect(whSerialized).not.toContain("secret");

    // Verify onboarding.action_completed audit event with correlation propagation
    const auditEvents = await t.db
      .select()
      .from(auditTables.auditEvents)
      .where(eq(auditTables.auditEvents.eventName, "onboarding.action_completed"));
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]!.category).toBe("job");
    expect(auditEvents[0]!.outcome).toBe("completed");
    expect(auditEvents[0]!.resourceType).toBe("onboarding_wizard");
    expect(auditEvents[0]!.resourcePublicId).toBe(wizardVersionPublicId);
    expect(auditEvents[0]!.correlationId).toBe(`automation:${first.runPublicId}`);
    expect(auditEvents[0]!.parentCorrelationId).toBe("req-zeus-advance-1");
    expect(auditEvents[0]!.attributes).toMatchObject({
      source_key: "onboarding:2:welcome_notify",
      run_public_id: first.runPublicId,
      wizard_version: 2,
      step_key: "welcome_notify",
      trigger_key: "onboarding.step_completed",
      final_state: "completed",
    });
    expect(auditEvents[0]!.safeCounts).toEqual({
      completed_steps: 5,
      skipped_steps: 0,
      failed_steps: 0,
    });
  });

  it("handles main-switch off before enqueue (skipped_disabled), main-switch turned off before worker runs (AUTOMATIONS_DISABLED), and rate limits without failing the customer's step", async () => {
    const admin = await insertUser(h, t.db, { role: "admin", stepUp: true, name: "Ada Admin" });
    const zeus = await insertUser(h, t.db, { role: "customer", name: "Zeus Greene" });
    const wizardPubId = ulid(h.clock.now().getTime() + 600);
    const notifySteps: OnboardingEmbeddedAction[] = [
      {
        stepKey: "s_notify",
        actionKey: "notification.send_in_app",
        config: { recipientKey: "actor", title: "Hello", body: "Welcome" },
      },
    ];

    // 1. Main switch off BEFORE enqueue -> skipped_disabled
    await automationsMod.updateSettings(admin.principal, { enabled: false });

    const skippedRes = await t.db.transaction((tx) =>
      automationsMod.enqueueEmbeddedActions(
        {
          sourcePublicId: wizardPubId,
          sourceVersion: 1,
          stepKey: "step_a",
          idempotencyKey: `onb:v1:u${zeus.id}:s:step_a`,
          actorUserId: zeus.id,
          subjectUserId: zeus.id,
          fields: { wizard_version: 1, step_key: "step_a" },
          steps: notifySteps,
        },
        tx,
      ),
    );
    expect(skippedRes).toEqual({
      status: "skipped_disabled",
      runPublicId: null,
      jobId: null,
      reasonCode: "AUTOMATIONS_DISABLED",
      sourceKey: "onboarding:1:step_a",
    });

    // 2. Main switch ON at enqueue, then turned OFF before worker runs -> canceled AUTOMATIONS_DISABLED + onboarding.action_failed
    await automationsMod.updateSettings(admin.principal, {
      enabled: true,
      globalRunsPerMinute: 60,
      defaultPerAutomationRunsPerHour: 1,
    });

    const queuedBeforeOff = await t.db.transaction((tx) =>
      automationsMod.enqueueEmbeddedActions(
        {
          sourcePublicId: wizardPubId,
          sourceVersion: 1,
          stepKey: "step_b",
          idempotencyKey: `onb:v1:u${zeus.id}:s:step_b`,
          actorUserId: zeus.id,
          subjectUserId: zeus.id,
          fields: { wizard_version: 1, step_key: "step_b" },
          steps: notifySteps,
          parentCorrelationId: "req-step-b",
        },
        tx,
      ),
    );
    expect(queuedBeforeOff.status).toBe("queued");

    await automationsMod.updateSettings(admin.principal, {
      enabled: false,
      globalRunsPerMinute: 60,
      defaultPerAutomationRunsPerHour: 1,
    });

    await drainAllJobs();

    const [canceledRun] = await t.db
      .select()
      .from(automationTables.automationRuns)
      .where(eq(automationTables.automationRuns.publicId, queuedBeforeOff.runPublicId!));
    expect(canceledRun?.state).toBe("canceled");
    expect(canceledRun?.reasonCode).toBe("AUTOMATIONS_DISABLED");

    // 3. Rate limits (1 run/hour per embedded step): never throws on enqueue; second run records rate_limited + onboarding.action_failed (refused)
    await automationsMod.updateSettings(admin.principal, {
      enabled: true,
      globalRunsPerMinute: 60,
      defaultPerAutomationRunsPerHour: 1,
    });

    const otherCustomer = await insertUser(h, t.db, { role: "customer", name: "Hera Vance" });
    const r1 = await t.db.transaction((tx) =>
      automationsMod.enqueueEmbeddedActions(
        {
          sourcePublicId: wizardPubId,
          sourceVersion: 1,
          stepKey: "step_cap",
          idempotencyKey: `onb:v1:u${zeus.id}:s:step_cap`,
          actorUserId: zeus.id,
          subjectUserId: zeus.id,
          fields: { wizard_version: 1, step_key: "step_cap" },
          steps: notifySteps,
        },
        tx,
      ),
    );
    const r2 = await t.db.transaction((tx) =>
      automationsMod.enqueueEmbeddedActions(
        {
          sourcePublicId: wizardPubId,
          sourceVersion: 1,
          stepKey: "step_cap",
          idempotencyKey: `onb:v1:u${otherCustomer.id}:s:step_cap`,
          actorUserId: otherCustomer.id,
          subjectUserId: otherCustomer.id,
          fields: { wizard_version: 1, step_key: "step_cap" },
          steps: notifySteps,
        },
        tx,
      ),
    );
    expect(r1.status).toBe("queued");
    expect(r2.status).toBe("queued");

    await drainAllJobs();

    const [run2] = await t.db
      .select()
      .from(automationTables.automationRuns)
      .where(eq(automationTables.automationRuns.publicId, r2.runPublicId!));
    expect(run2?.state).toBe("rate_limited");
    expect(run2?.reasonCode).toBe("AUTOMATION_RATE_LIMITED");

    const failedAudits = await t.db
      .select()
      .from(auditTables.auditEvents)
      .where(eq(auditTables.auditEvents.eventName, "onboarding.action_failed"));
    expect(failedAudits.map((a) => [a.outcome, a.reasonCode])).toEqual(
      expect.arrayContaining([
        ["canceled", "AUTOMATIONS_DISABLED"],
        ["refused", "AUTOMATION_RATE_LIMITED"],
      ]),
    );
  });

  it("enforces subscription re-check, embedded customer trash fence, and standalone user-event trigger trash fence + subscription-only webhooks", async () => {
    const admin = await insertUser(h, t.db, { role: "admin", stepUp: true, name: "Ada Admin" });
    await automationsMod.updateSettings(admin.principal, { enabled: true });
    const trashedCustomer = await insertUser(h, t.db, {
      role: "customer",
      name: "Trashed User",
      trashedAt: h.clock.now(),
    });
    const liveCustomer = await insertUser(h, t.db, { role: "customer", name: "Zeus Greene" });
    const wizardPubId = ulid(h.clock.now().getTime() + 700);

    // 1. Trashed customer BEFORE embedded enqueue -> skipped_trashed
    const trashedEnqueue = await t.db.transaction((tx) =>
      automationsMod.enqueueEmbeddedActions(
        {
          sourcePublicId: wizardPubId,
          sourceVersion: 1,
          stepKey: "s_wh",
          idempotencyKey: `onb:v1:u${trashedCustomer.id}:s:s_wh`,
          actorUserId: trashedCustomer.id,
          subjectUserId: trashedCustomer.id,
          fields: { wizard_version: 1, step_key: "s_wh" },
          steps: [
            {
              stepKey: "wh1",
              actionKey: "webhook.enqueue_subscription",
              config: { targetKey: `subscription:${subscriptionPublicId}` },
            },
          ],
        },
        tx,
      ),
    );
    expect(trashedEnqueue.status).toBe("skipped_trashed");
    expect(trashedEnqueue.reasonCode).toBe("CUSTOMER_TRASHED");

    // 2. Subscription disabled AFTER publish/enqueue -> worker step finishes skipped (WEBHOOK_SUBSCRIPTION_DISABLED)
    const whRun = await t.db.transaction((tx) =>
      automationsMod.enqueueEmbeddedActions(
        {
          sourcePublicId: wizardPubId,
          sourceVersion: 1,
          stepKey: "s_wh_disabled",
          idempotencyKey: `onb:v1:u${liveCustomer.id}:s:s_wh_disabled`,
          actorUserId: liveCustomer.id,
          subjectUserId: liveCustomer.id,
          fields: { wizard_version: 1, step_key: "s_wh_disabled" },
          steps: [
            {
              stepKey: "wh1",
              actionKey: "webhook.enqueue_subscription",
              config: { targetKey: `subscription:${subscriptionPublicId}` },
            },
          ],
        },
        tx,
      ),
    );
    webhookEnabled = false;
    await drainAllJobs();
    const whDetail = await callerFor(admin.principal).automations.runs.get({
      runPublicId: whRun.runPublicId!,
    });
    expect(whDetail.steps[0]?.state).toBe("skipped");
    expect(whDetail.steps[0]?.reasonCode).toBe("WEBHOOK_SUBSCRIPTION_DISABLED");
    webhookEnabled = true;

    // 3. Standalone Automation Center rule on `onboarding.completed` rejects `production:P101` and enforces user-resource trash fence
    await expect(
      callerFor(admin.principal).automations.create({
        name: "Reject P101 on onboarding.completed",
        enabled: true,
        trigger: { kind: "event", triggerKey: "onboarding.completed" },
        conditions: { match: "all", groups: [] },
        actions: [
          {
            stepKey: "step_1",
            actionKey: "webhook.enqueue_subscription",
            config: { targetKey: "production:P101" },
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      cause: { reasonCode: "AUTOMATION_ORDER_CONTEXT_REQUIRED" },
    });

    const rule = await callerFor(admin.principal).automations.create({
      name: "Notify on onboarding.completed",
      enabled: true,
      trigger: { kind: "event", triggerKey: "onboarding.completed" },
      conditions: { match: "all", groups: [] },
      actions: [
        {
          stepKey: "step_1",
          actionKey: "webhook.enqueue_subscription",
          config: { targetKey: `subscription:${subscriptionPublicId}`, includeEvaluatedFields: true },
        },
      ],
    });

    // Emit onboarding.completed with system actor and user resource for liveCustomer, then trash liveCustomer before worker executes
    await h.deps.audit.record({
      category: "business",
      eventName: "onboarding.completed",
      action: "complete",
      outcome: "completed",
      actor: { role: "system" },
      resource: { type: "user", publicId: liveCustomer.publicId },
      attributes: { wizard_version: 2, wizard_version_public_id: wizardPubId },
    });
    // Run evaluate_event so run is queued with subjectUserId = liveCustomer.id
    await h.jobs.runAll(JOB_EVALUATE_EVENT);

    // Trash liveCustomer before execute_run drains
    await t.db
      .update(users)
      .set({ trashedAt: h.clock.now() })
      .where(eq(users.id, liveCustomer.id));

    await h.jobs.runAll(JOB_EXECUTE_RUN);

    const ruleRuns = await callerFor(admin.principal).automations.runs.list({
      automationPublicId: rule.publicId,
    });
    // Trashed customer runs are hidden from admin run lists AND canceled in the DB with CUSTOMER_TRASHED
    expect(ruleRuns.items).toHaveLength(0);
    const persistedRuleRuns = await t.db
      .select()
      .from(automationTables.automationRuns)
      .where(eq(automationTables.automationRuns.automationPublicId, rule.publicId));
    expect(persistedRuleRuns).toHaveLength(1);
    expect(persistedRuleRuns[0]!.state).toBe("canceled");
    expect(persistedRuleRuns[0]!.reasonCode).toBe("CUSTOMER_TRASHED");
    expect(capturedWebhooks).toHaveLength(0);
  });

  it("atomically enforces embedded version+step hourly ceiling and global per-minute ceiling under parallel MySQL starts with idempotent retries", async () => {
    const admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
    const wizardPubId = ulid(h.clock.now().getTime() + 9_100);

    const notifySteps: OnboardingEmbeddedAction[] = [
      {
        stepKey: "notify_1",
        actionKey: "notification.send_in_app",
        config: {
          recipientKey: "actor",
          title: "Welcome aboard",
          body: "Step {{step_key}} completed on v{{wizard_version}}.",
        },
      },
    ];

    async function runQueuedExecuteJobsInParallel(): Promise<JobResult[]> {
      const handler = h.jobs.handlers.get(JOB_EXECUTE_RUN) as
        | ((job: ClaimedJob<{ runPublicId: string }>) => Promise<JobResult>)
        | undefined;
      if (!handler) throw new Error(`missing handler for ${JOB_EXECUTE_RUN}`);
      const pending = h.jobs.enqueued.filter((j) => j.type === JOB_EXECUTE_RUN);
      h.jobs.enqueued = h.jobs.enqueued.filter((j) => j.type !== JOB_EXECUTE_RUN);
      return Promise.all(
        pending.map((job) =>
          handler({
            jobId: job.jobId,
            type: job.type,
            payload: job.payload as { runPublicId: string },
            attempt: 1,
            fencingToken: 1,
            correlationId: job.options?.correlationId ?? job.jobId,
            signal: new AbortController().signal,
            assertStillOwned: async () => {},
          }),
        ),
      );
    }

    // Part A: Embedded (wizard, version, step) hourly ceiling K = 3, start K + M = 8 runs for different customers in parallel
    const K = 3;
    const M = 5;
    await automationsMod.updateSettings(admin.principal, {
      enabled: true,
      globalRunsPerMinute: 120,
      defaultPerAutomationRunsPerHour: K,
      maxPerAutomationRunsPerHour: 600,
    });

    const customers: SyntheticUser[] = [];
    for (let i = 0; i < K + M; i += 1) {
      customers.push(await insertUser(h, t.db, { role: "customer", name: "Zeus Greene" }));
    }
    const v3Customers = [
      await insertUser(h, t.db, { role: "customer", name: "Zeus Greene" }),
      await insertUser(h, t.db, { role: "customer", name: "Zeus Greene" }),
    ];

    const v2RunPubIds: string[] = [];
    for (const cust of customers) {
      const enq = await t.db.transaction((tx) =>
        automationsMod.enqueueEmbeddedActions(
          {
            sourcePublicId: wizardPubId,
            sourceVersion: 2,
            stepKey: "step_parallel_cap",
            idempotencyKey: `onb:v2:u${cust.id}:s:step_parallel_cap`,
            actorUserId: cust.id,
            subjectUserId: cust.id,
            fields: { wizard_version: 2, step_key: "step_parallel_cap" },
            steps: notifySteps,
          },
          tx,
        ),
      );
      expect(enq.status).toBe("queued");
      expect(enq.runPublicId).toBeTruthy();
      v2RunPubIds.push(enq.runPublicId!);
    }

    // Enqueue 2 runs on wizard version 3 (same stepKey) in the same parallel batch to verify version scoping & multi-bucket lock order
    const v3RunPubIds: string[] = [];
    for (const cust of v3Customers) {
      const enq = await t.db.transaction((tx) =>
        automationsMod.enqueueEmbeddedActions(
          {
            sourcePublicId: wizardPubId,
            sourceVersion: 3,
            stepKey: "step_parallel_cap",
            idempotencyKey: `onb:v3:u${cust.id}:s:step_parallel_cap`,
            actorUserId: cust.id,
            subjectUserId: cust.id,
            fields: { wizard_version: 3, step_key: "step_parallel_cap" },
            steps: notifySteps,
          },
          tx,
        ),
      );
      expect(enq.status).toBe("queued");
      v3RunPubIds.push(enq.runPublicId!);
    }

    const preRunRows = await t.db
      .select({
        publicId: automationTables.automationRuns.publicId,
        contextSnapshotEnc: automationTables.automationRuns.contextSnapshotEnc,
      })
      .from(automationTables.automationRuns)
      .where(inArray(automationTables.automationRuns.publicId, v2RunPubIds));
    const originalSnapshotByPubId = new Map(
      preRunRows.map((r) => [r.publicId, r.contextSnapshotEnc]),
    );

    await runQueuedExecuteJobsInParallel();

    const v2Rows = await t.db
      .select()
      .from(automationTables.automationRuns)
      .where(inArray(automationTables.automationRuns.publicId, v2RunPubIds));
    expect(v2Rows).toHaveLength(K + M);

    const v2Admitted = v2Rows.filter((r) => r.state === "completed");
    const v2Refused = v2Rows.filter((r) => r.state === "rate_limited");
    expect(v2Admitted).toHaveLength(K);
    expect(v2Refused).toHaveLength(M);
    for (const r of v2Admitted) {
      expect(r.startedAt).not.toBeNull();
      expect(r.reasonCode).toBeNull();
    }
    for (const r of v2Refused) {
      expect(r.startedAt).toBeNull();
      expect(r.reasonCode).toBe("AUTOMATION_RATE_LIMITED");
    }

    // Both version-3 runs were admitted independently without deadlock
    const v3Rows = await t.db
      .select()
      .from(automationTables.automationRuns)
      .where(inArray(automationTables.automationRuns.publicId, v3RunPubIds));
    expect(v3Rows.filter((r) => r.state === "completed")).toHaveLength(2);

    // Verify refused audit events preserve today's outcome/reasonCode
    const failedAuditRows = await t.db
      .select()
      .from(auditTables.auditEvents)
      .where(eq(auditTables.auditEvents.eventName, "onboarding.action_failed"));
    const v2RefusedCorrSet = new Set(v2Refused.map((r) => r.correlationId));
    const v2RefusedEvents = failedAuditRows.filter((e) =>
      v2RefusedCorrSet.has(e.correlationId ?? ""),
    );
    expect(v2RefusedEvents).toHaveLength(M);
    for (const ev of v2RefusedEvents) {
      expect(ev.outcome).toBe("refused");
      expect(ev.reasonCode).toBe("AUTOMATION_RATE_LIMITED");
    }

    // Retry idempotency: re-running an admitted run (both terminal redelivery and re-entering admission with startedAt set)
    // must NOT change the admitted count or consume an extra slot when capacity is raised to K + 1.
    const admittedTarget = v2Admitted[0]!;
    await automationsMod.updateSettings(admin.principal, {
      enabled: true,
      globalRunsPerMinute: 120,
      defaultPerAutomationRunsPerHour: K + 1,
      maxPerAutomationRunsPerHour: 600,
    });

    const executeHandler = h.jobs.handlers.get(JOB_EXECUTE_RUN) as (
      job: ClaimedJob<{ runPublicId: string }>,
    ) => Promise<JobResult>;

    // 1) Terminal redelivery of an already-completed run
    const terminalRetryRes = await executeHandler({
      jobId: "job_retry_terminal",
      type: JOB_EXECUTE_RUN,
      payload: { runPublicId: admittedTarget.publicId },
      attempt: 2,
      fencingToken: 2,
      correlationId: admittedTarget.correlationId,
      signal: new AbortController().signal,
      assertStillOwned: async () => {},
    });
    expect(terminalRetryRes.outcome).toBe("completed");

    // 2) Simulate lease-reclaim retry of a run that already stamped startedAt during admission before step completion
    await t.db
      .update(automationTables.automationRuns)
      .set({
        state: "queued",
        finishedAt: null,
        contextSnapshotEnc: originalSnapshotByPubId.get(admittedTarget.publicId) ?? null,
      })
      .where(eq(automationTables.automationRuns.id, admittedTarget.id));

    const inFlightRetryRes = await executeHandler({
      jobId: "job_retry_inflight",
      type: JOB_EXECUTE_RUN,
      payload: { runPublicId: admittedTarget.publicId },
      attempt: 3,
      fencingToken: 3,
      correlationId: admittedTarget.correlationId,
      signal: new AbortController().signal,
      assertStillOwned: async () => {},
    });
    expect(inFlightRetryRes.outcome).toBe("completed");

    const startedV2AfterRetry = await t.db
      .select()
      .from(automationTables.automationRuns)
      .where(
        and(
          eq(automationTables.automationRuns.automationId, 0),
          eq(automationTables.automationRuns.automationPublicId, wizardPubId),
          eq(automationTables.automationRuns.automationVersion, 2),
          eq(automationTables.automationRuns.stageStepKey, "step_parallel_cap"),
          isNotNull(automationTables.automationRuns.startedAt),
        ),
      );
    expect(startedV2AfterRetry).toHaveLength(K);

    // Enqueue one new customer under ceiling K + 1 -> must be admitted because retries consumed 0 extra slots
    const extraCustomer = await insertUser(h, t.db, { role: "customer", name: "Zeus Greene" });
    const extraEnq = await t.db.transaction((tx) =>
      automationsMod.enqueueEmbeddedActions(
        {
          sourcePublicId: wizardPubId,
          sourceVersion: 2,
          stepKey: "step_parallel_cap",
          idempotencyKey: `onb:v2:u${extraCustomer.id}:s:step_parallel_cap`,
          actorUserId: extraCustomer.id,
          subjectUserId: extraCustomer.id,
          fields: { wizard_version: 2, step_key: "step_parallel_cap" },
          steps: notifySteps,
        },
        tx,
      ),
    );
    await runQueuedExecuteJobsInParallel();
    const [extraRow] = await t.db
      .select()
      .from(automationTables.automationRuns)
      .where(eq(automationTables.automationRuns.publicId, extraEnq.runPublicId!));
    expect(extraRow?.state).toBe("completed");

    // Part B: Global per-minute ceiling K_global = 5 across distinct embedded steps started concurrently
    h.clock.advance(120_000); // Advance past prior 1-minute window
    const globalK = 5;
    const globalM = 4;
    await automationsMod.updateSettings(admin.principal, {
      enabled: true,
      globalRunsPerMinute: globalK,
      defaultPerAutomationRunsPerHour: 60,
      maxPerAutomationRunsPerHour: 600,
    });

    const globalRunPubIds: string[] = [];
    for (let i = 0; i < globalK + globalM; i += 1) {
      const cust = await insertUser(h, t.db, { role: "customer", name: "Zeus Greene" });
      const stepKey = `step_global_${i}`;
      const enq = await t.db.transaction((tx) =>
        automationsMod.enqueueEmbeddedActions(
          {
            sourcePublicId: wizardPubId,
            sourceVersion: 4,
            stepKey,
            idempotencyKey: `onb:v4:u${cust.id}:s:${stepKey}`,
            actorUserId: cust.id,
            subjectUserId: cust.id,
            fields: { wizard_version: 4, step_key: stepKey },
            steps: notifySteps,
          },
          tx,
        ),
      );
      expect(enq.status).toBe("queued");
      globalRunPubIds.push(enq.runPublicId!);
    }

    await runQueuedExecuteJobsInParallel();

    const globalRows = await t.db
      .select()
      .from(automationTables.automationRuns)
      .where(inArray(automationTables.automationRuns.publicId, globalRunPubIds));
    expect(globalRows).toHaveLength(globalK + globalM);
    expect(globalRows.filter((r) => r.state === "completed")).toHaveLength(globalK);
    const globalRefused = globalRows.filter((r) => r.state === "rate_limited");
    expect(globalRefused).toHaveLength(globalM);
    for (const r of globalRefused) {
      expect(r.startedAt).toBeNull();
      expect(r.reasonCode).toBe("AUTOMATION_GLOBAL_RATE_LIMITED");
    }
  });
});
