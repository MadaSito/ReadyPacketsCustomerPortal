/**
 * Increment 21 journey (contract R25–R30, T7): accept a policy that stamps an accepted copy, then read the copy as the
 * customer and as staff. Synthetic data only; no owner policy text. Real HTTP, CSRF, step-up, audit and MySQL.
 */
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { policyAcceptedCopies } from "../../server/modules/compliance/schema.js";
import { isPlatformSettingsStore } from "../../server/modules/platform/settingsStore.js";
import {
  Browser, bootstrapAdmin, createSystem, registerCustomer, stepUp,
  type ReadyAdmin, type ReadyCustomer, type System,
} from "./harness.js";

const policyAdmin = "compliance.policies.admin";
const entity = "Ready Packets Consulting LLC";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const stampedText = "Synthetic stamped policy text.";
const plainText = "Synthetic policy text without a stamped copy.";
const typedName = "**Synthetic** <Signer> & Co";

type Copy = {
  bodyText: string; contentFormat: string; title: string; versionLabel: string; legalEntity: string; signerName: string;
  acceptedAtUtc: string; displayTimeZone: string; displayedAt: string; method: string;
};
type CopyRead = { acceptancePublicId: string; state: "available" | "erased" | "none"; copyPublicId: string | null; sourceContentHash: string | null; copy: Copy | null; fingerprint: string | null };

let sys: System;
let admin: ReadyAdmin;
let customerA: ReadyCustomer;
let customerB: ReadyCustomer;

async function publishPolicy(slug: string, body: string, stampAcceptedCopy: boolean) {
  const doc = Browser.ok(await admin.browser.mutate<{ documentPublicId: string; draftVersionPublicId: string }>(`${policyAdmin}.createDocument`, {
    slug, title: `Synthetic ${slug}`, audience: "customer", requiresAcceptance: true, requiresTypedSignature: true,
    versionLabel: "1.0", contentFormat: "plain_text", bodyText: body, stampAcceptedCopy,
  }));
  Browser.ok(await admin.browser.mutate(`${policyAdmin}.publishVersion`, { versionPublicId: doc.draftVersionPublicId }));
  return doc;
}

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys);
  customerA = await registerCustomer(sys, "copy.a@example.test", typedName);
  customerB = await registerCustomer(sys, "copy.b@example.test", "Synthetic Copy B");
  const { settings } = sys.container.services;
  if (!isPlatformSettingsStore(settings)) throw new Error("Expected the assembled settings store");
  await settings.set("compliance.invoices.issuer_name", entity);
  await settings.set("platform.business_time_zone", "America/New_York");
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
}, 120_000);

afterAll(async () => sys?.close());

it("stamps one copy in the acceptance transaction, serves it no-store to its owner and staff, and never changes it", async () => {
  const stamped = await publishPolicy("synthetic-stamped", stampedText, true);
  const plain = await publishPolicy("synthetic-plain", plainText, false);

  // Customer A accepts the stamped policy with a typed name containing markup characters.
  const accepted = await customerA.browser.mutate<{ acceptancePublicId: string; duplicate: boolean }>("compliance.policies.accept", {
    versionPublicId: stamped.draftVersionPublicId, contentHash: sha(stampedText), signerName: typedName,
  });
  const { acceptancePublicId } = Browser.ok(accepted);
  const rows = await sys.t.db.select().from(policyAcceptedCopies);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.sourceContentHash).toBe(sha(stampedText));
  expect(rows[0]!.copyEnc).not.toContain(typedName);

  // The owner reads the copy: entity, typed name as typed, UTC time from the fake clock, zone and local display time.
  const read = await customerA.browser.query<CopyRead>("compliance.policies.myAcceptedCopy", { acceptancePublicId });
  const mine = Browser.ok(read);
  expect(read.res.headers["cache-control"]).toContain("no-store");
  expect(mine).toMatchObject({ acceptancePublicId, state: "available", sourceContentHash: sha(stampedText) });
  expect(mine.copy).toMatchObject({
    bodyText: stampedText, legalEntity: entity, signerName: typedName, acceptedAtUtc: sys.clock.now().toISOString(),
    displayTimeZone: "America/New_York", displayedAt: "November 20, 2026, 4:00 AM EST (UTC-05:00)",
  });
  const canonical = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(canonical)
      : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])])) : value;
  expect(mine.fingerprint).toBe(sha(JSON.stringify(canonical(mine.copy))));
  expect(await sys.audit({ requestId: read.requestId, eventName: "policy.accepted_copy.viewed" })).toEqual([
    expect.objectContaining({ attributes: expect.objectContaining({ viewer_role: "customer" }) }),
  ]);

  // Later changes leave the stored copy unchanged: profile rename, a new policy version, a new business time zone.
  Browser.ok(await customerA.browser.mutate("identity.profile.update", { firstName: "Renamed", lastName: "Synthetic" }));
  const next = Browser.ok(await admin.browser.mutate<{ versionPublicId: string }>(`${policyAdmin}.createDraftVersion`, {
    documentPublicId: stamped.documentPublicId, versionLabel: "2.0", contentFormat: "plain_text", bodyText: "Synthetic stamped policy text, revised.",
  }));
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  Browser.ok(await admin.browser.mutate(`${policyAdmin}.publishVersion`, { versionPublicId: next.versionPublicId }));
  const { settings } = sys.container.services;
  if (!isPlatformSettingsStore(settings)) throw new Error("Expected the assembled settings store");
  await settings.set("platform.business_time_zone", "UTC");
  const again = Browser.ok(await customerA.browser.query<CopyRead>("compliance.policies.myAcceptedCopy", { acceptancePublicId }));
  expect(again.copy).toEqual(mine.copy);
  expect(again.fingerprint).toBe(mine.fingerprint);

  // Customer B asking for A's acceptance gets NOT_FOUND; staff read it through the acceptance log.
  const stolen = await customerB.browser.query("compliance.policies.myAcceptedCopy", { acceptancePublicId });
  expect(stolen.status).toBe(404);
  expect(stolen.error?.safe).toMatchObject({ domainCode: "NOT_FOUND", reasonCode: "ACCEPTANCE_NOT_FOUND" });
  const staffRead = await admin.browser.query<CopyRead>(`${policyAdmin}.acceptanceLog.acceptedCopy`, { acceptancePublicId });
  expect(Browser.ok(staffRead).copy).toEqual(mine.copy);
  expect(staffRead.res.headers["cache-control"]).toContain("no-store");
  expect(await sys.audit({ requestId: staffRead.requestId, eventName: "policy.accepted_copy.viewed" })).toEqual([
    expect.objectContaining({ attributes: expect.objectContaining({ viewer_role: "staff" }) }),
  ]);
  expect((await customerA.browser.query(`${policyAdmin}.acceptanceLog.acceptedCopy`, { acceptancePublicId })).status).toBe(403);

  // An acceptance of a policy without the stamp flag has no copy.
  const plainAccepted = Browser.ok(await customerA.browser.mutate<{ acceptancePublicId: string }>("compliance.policies.accept", {
    versionPublicId: plain.draftVersionPublicId, contentHash: sha(plainText), signerName: "Renamed Synthetic",
  }));
  expect(Browser.ok(await customerA.browser.query<CopyRead>("compliance.policies.myAcceptedCopy", { acceptancePublicId: plainAccepted.acceptancePublicId })))
    .toMatchObject({ state: "none", copy: null });
  expect(await sys.t.db.select().from(policyAcceptedCopies)).toHaveLength(1);
  expect((await sys.t.db.select().from(policyAcceptedCopies).where(eq(policyAcceptedCopies.publicId, rows[0]!.publicId)))[0]).toEqual(rows[0]);
}, 180_000);
