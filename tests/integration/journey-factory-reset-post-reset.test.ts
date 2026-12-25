/**
 * Increment 25 (lead's 2:26 PM ruling, post-reset reads): after a completed reset (staff option on), the account
 * reads outside identity never return or address a reset tombstone:
 *   1. the reports `customers` dataset (custom preview) and the built-in customers report;
 *   2. the policy-notice audience count (the `audienceUserFilter` predicate that `audienceCounts` uses, for every audience);
 *   3. automation recipients (a manual automation addressing staff, run through the job queue);
 *   4. the ticket assignee lookup (assigning to a tombstone public id is refused at the lookup);
 *   5. the orders console list filtered by a tombstone's public id;
 *   6. mail addressed to a tombstone's userId (never delivered).
 * The identity-side reads (lists, search, pickers, select-all, export, sign-in, reactivate) are identity maintainer's
 * file. SYNTHETIC data only (example.test).
 */
import { and, count as drizzleCount, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "../../server/db/schema/index.js";
import { audienceUserFilter } from "../../server/modules/compliance/policyNotices.js";
import { ulid } from "../../server/core/ids.js";
import {
  HOST, bootstrapAdmin, Browser, createSystem, enrolTotp, linkToken, registerCustomer, stepUp, STRONG_PASSWORD,
  type ReadyAdmin, type System,
} from "./harness.js";

let sys: System;
let admin: ReadyAdmin;
let tombstones: { id: number; publicId: string; role: string }[] = [];

type Preview = { previewToken: string; requiredAcknowledgements: string[] };
type Run = { runId: string; state: string };

async function freshStepUp() {
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
}

async function rows<T>(query: string, params: unknown[] = []): Promise<T[]> {
  const [result] = await sys.t.pool.query(query, params);
  return result as T[];
}

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "zeus.greene@example.test");
  await registerCustomer(sys, "hera.example@example.test", "Hera Example");
  await registerCustomer(sys, "iris.example@example.test", "Iris Example");
  await freshStepUp();
  Browser.ok(await admin.browser.mutate("identity.admin.staff.create", { email: "apollo.staff@example.test", name: "Apollo Staff", role: "staff" }));
  const [invite] = await sys.inbox("apollo.staff@example.test");
  const staff = sys.browser();
  Browser.ok(await staff.mutate("identity.activateAccount", { token: linkToken(invite!.text), password: STRONG_PASSWORD }));
  Browser.ok(await staff.mutate("identity.signIn", { email: "apollo.staff@example.test", password: STRONG_PASSWORD }));
  await enrolTotp(sys, staff);

  await freshStepUp();
  Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: true, expectedActive: false }));
  await sys.drainJobs();
  const current = Browser.ok(await admin.browser.query<{ version: number }>("jobs.admin.customerMaintenance"));
  Browser.ok(await admin.browser.mutate("jobs.admin.setCustomerMaintenance", {
    enabled: true, message: "Planned maintenance.", startsAt: null, endsAt: null, expectedVersion: current.version,
  }));

  const options = { staff: true, backups: false, configuration: false };
  await freshStepUp();
  const p = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options }));
  await freshStepUp();
  const acknowledgements = Object.fromEntries(p.requiredAcknowledgements.map((key) => [key, true]));
  const run = Browser.ok(await admin.browser.mutate<Run>("factoryReset.confirm", { previewToken: p.previewToken, confirmationHost: HOST, acknowledgements }));
  sys.clock.advance(11 * 60_000);
  await freshStepUp();
  let state = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: run.runId }));
  for (let i = 0; i < 40 && state.state === "running"; i += 1) {
    state = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: run.runId }));
  }
  expect(state.state).toBe("completed");

  // Back in service: worker maintenance off (customer maintenance may stay on; these are staff reads).
  await freshStepUp();
  Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: false, expectedActive: true }));
  await sys.drainJobs();
  tombstones = await rows("SELECT id, public_id AS publicId, role FROM users WHERE status_reason_code = 'FACTORY_RESET'");
}, 300_000);

afterAll(async () => { await sys?.close(); });

describe("after a factory reset, reads outside identity never return or address a tombstone", () => {
  it("has reset tombstones to look for (both customers)", () => {
    expect(tombstones.filter((t) => t.role === "customer")).toHaveLength(2);
    tombstones.forEach((t) => expect(Number.isSafeInteger(Number(t.id))).toBe(true));
  });

  it("1. the reports customers dataset and the built-in customers report", async () => {
    const preview = Browser.ok(await admin.browser.mutate<{ rows: unknown[][]; rowCount: number }>("reports.custom.preview", {
      spec: { dataset: "customers", columns: ["customerPublicId"] },
    }));
    const ids = preview.rows.map((r) => r[0]);
    for (const t of tombstones) expect(ids).not.toContain(t.publicId);
    expect(preview.rows).toHaveLength(0);
    const range = { from: new Date(sys.clock.now().getTime() - 86_400_000), to: new Date(sys.clock.now().getTime() + 60_000) };
    const builtIn = await admin.browser.query<{ metrics: { key: string; value: number }[] }>("reports.builtIn.run", { key: "customers", range });
    const report = Browser.ok(builtIn);
    expect(report.metrics.find((m) => m.key === "new")?.value).toBe(0);
    for (const t of tombstones) expect(JSON.stringify(builtIn)).not.toContain(t.publicId);
  });

  it("2. the policy-notice audience count excludes every tombstone, for every audience", async () => {
    const ids = tombstones.map((t) => Number(t.id));
    for (const audience of ["customer", "staff", "all"] as const) {
      const [hit] = await sys.t.db.select({ n: drizzleCount() }).from(users).where(and(audienceUserFilter(audience), inArray(users.id, ids)));
      expect(hit!.n).toBe(0);
    }
    // The audience that remains is the administrator alone.
    const [all] = await sys.t.db.select({ n: drizzleCount() }).from(users).where(audienceUserFilter("all"));
    expect(all!.n).toBe(1);
  });

  it("3. automation recipients: a manual automation addressing staff reaches the administrator and no tombstone", async () => {
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("automations.settings.update", { enabled: true }));
    const auto = Browser.ok(await admin.browser.mutate<{ publicId: string }>("automations.create", {
      name: "Post-reset staff notice (synthetic)", enabled: true, trigger: { kind: "manual" },
      actions: [{ stepKey: "staff_alert", actionKey: "notification.send_in_app", config: { recipientKey: "staff", title: "Synthetic notice", body: "Synthetic body" } }],
    }));
    Browser.ok(await admin.browser.mutate("automations.triggerManual", { publicId: auto.publicId }));
    await sys.drainJobs();
    const sent = await rows<{ userId: number }>("SELECT user_id AS userId FROM engagement_notifications WHERE title = 'Synthetic notice'");
    expect(sent.length).toBeGreaterThan(0);
    const ids = new Set(tombstones.map((t) => Number(t.id)));
    expect(sent.filter((s) => ids.has(Number(s.userId)))).toEqual([]);
  });

  it("4. the ticket assignee lookup refuses a tombstone public id before it looks at the ticket", async () => {
    await freshStepUp();
    for (const t of tombstones) {
      const result = await admin.browser.mutate("engagement.tickets.admin.assign", { ticketId: ulid(sys.clock.now().getTime()), assigneeUserId: t.publicId });
      expect(result.error?.safe.reasonCode).toBe("INVALID_ASSIGNEE");
    }
  });

  it("5. the orders console list filtered by a tombstone public id is empty and names nothing", async () => {
    for (const t of tombstones) {
      const result = await admin.browser.query<{ items: unknown[] }>("orders.admin.list", { customerPublicId: t.publicId });
      expect(Browser.ok(result).items).toEqual([]);
    }
  });

  it("6. mail addressed to a tombstone userId is never delivered", async () => {
    const customer = tombstones.find((t) => t.role === "customer")!;
    const before = (await rows<{ n: number }>("SELECT COUNT(*) AS n FROM mail_outbox WHERE state = 'captured'"))[0]!.n;
    const enqueued = await sys.container.services.mailer.enqueue({
      template: "auth.password_reset", to: { userId: Number(customer.id) },
      vars: { link: new URL("/reset-password?token=synthetic-post-reset", sys.config.canonicalOrigin).href },
      idempotencyKey: `post-reset-tombstone:${customer.publicId}`,
    }).then(() => "queued", () => "refused");
    await sys.drainJobs();
    expect((await rows<{ n: number }>("SELECT COUNT(*) AS n FROM mail_outbox WHERE state = 'captured'"))[0]!.n).toBe(before);
    // Either the outbox refuses it up front (no row), or the delivery job fails it before any send.
    const [row] = await rows<{ state: string; reason: string | null }>(
      "SELECT state, reason_code AS reason FROM mail_outbox WHERE template = 'auth.password_reset' AND recipient_account_id = ? ORDER BY id DESC LIMIT 1",
      [Number(customer.id)]);
    if (enqueued === "queued" && row) {
      expect(row.state).toBe("failed");
      expect(["MAIL_RECIPIENT_UNAVAILABLE", "MAIL_SCOPE_UNAVAILABLE"]).toContain(row.reason);
    }
  });
});
