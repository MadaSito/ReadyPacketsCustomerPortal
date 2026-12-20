/**
 * Increment 21 journey (contract R19–R23, T6): staff replace a document but keep the original visible to the customer,
 * then choose "Show this version". Synthetic data only. Real HTTP, CSRF, download tickets, audit and MySQL.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { exampleDocx } from "../../server/modules/files/fixtures.test-support.js";
import {
  Browser, bootstrapAdmin, createSystem, registerCustomer, seedProduct, stepUp,
  type ReadyAdmin, type ReadyCustomer, type System, type TrpcResult,
} from "./harness.js";

type Item = { publicId: string; logicalPublicId: string; version: number; visibility: string; isCustomerVersion?: boolean; customerVersionLock?: number | null };
type Upload = { results: { outcome: string; reason?: string; file?: Item }[] };

let sys: System;
let admin: ReadyAdmin;
let customerA: ReadyCustomer;
let customerB: ReadyCustomer;
let orderId: string;
let stageKey: string;

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys);
  customerA = await registerCustomer(sys, "versions.a@example.test", "Synthetic Versions A");
  customerB = await registerCustomer(sys, "versions.b@example.test", "Synthetic Versions B");
  const productPublicId = await seedProduct(admin);
  ({ publicId: orderId } = Browser.ok(await customerA.browser.mutate<{ publicId: string }>("orders.create", {
    items: [{ productPublicId, quantity: 1 }], idempotencyKey: "versions-synthetic-order", projectName: "Synthetic versions order",
  })));
  // Phase-based default workflow: uploads name the current phase.
  stageKey = Browser.ok(await admin.browser.query<{ currentStageKey: string }>("orders.stages.workspace", { orderId })).currentStageKey;
}, 120_000);

afterAll(async () => sys?.close());

const list = async (actor: Browser, includeVersions = false) =>
  Browser.ok(await actor.query<{ items: Item[] }>("files.list", { orderId, includeVersions })).items;

const send = (bytes: Buffer, query: string) =>
  admin.browser.raw("post", `/api/files/upload/${orderId}?stageKey=${stageKey}&intent=document${query}`).attach("files", bytes, "synthetic-brief.docx");

async function upload(bytes: Buffer, query = "") {
  const res = await send(bytes, query);
  expect(res.status, res.text).toBe(200);
  return res.body as Upload;
}

async function download(actor: Browser, fileId: string): Promise<{ status: number; bytes?: Buffer; ticket?: TrpcResult }> {
  const ticket = await actor.mutate<{ ticket: string }>("files.issueDownloadTicket", { fileId });
  if (ticket.status !== 200) return { status: ticket.status, ticket };
  const res = await actor.raw("post", "/api/files/download").buffer(true)
    .parse((r, done) => { const chunks: Buffer[] = []; r.on("data", (c: Buffer) => chunks.push(c)); r.on("end", () => done(null, Buffer.concat(chunks))); })
    .send({ ticket: Browser.ok(ticket).ticket });
  return { status: res.status, bytes: res.body as Buffer };
}

function expectNotFound(result: TrpcResult) {
  expect(result.status, result.res.text).toBe(404);
  expect(result.error?.safe).toMatchObject({ domainCode: "NOT_FOUND", reasonCode: "FILE_NOT_FOUND" });
}

it("keeps the original for the customer, moves the pointer once with Show this version, and never leaks to another customer", async () => {
  const original = exampleDocx("Synthetic original text");
  const updated = exampleDocx("Synthetic updated text");

  // Staff upload a customer-visible file; customer A downloads the same bytes.
  const first = (await upload(original)).results[0]!;
  expect(first.outcome).toBe("completed");
  const v1 = first.file!;
  expect(v1.visibility).toBe("customer_visible");
  expect(Buffer.compare((await download(customerA.browser, v1.publicId)).bytes!, original)).toBe(0);

  // "original" needs the lock; with it, the new version is staff-only and the pointer keeps version 1.
  const noLock = await send(updated, `&versionOf=${v1.publicId}&customerVersion=original`);
  expect(noLock.status, noLock.text).toBe(400);
  expect(JSON.stringify(noLock.body)).toContain("FILE_CUSTOMER_VERSION_LOCK_REQUIRED");
  const second = (await upload(updated, `&versionOf=${v1.publicId}&customerVersion=original&customerVersionLock=0`)).results[0]!;
  expect(second.outcome).toBe("completed");
  const v2 = second.file!;
  expect(v2).toMatchObject({ version: 2, visibility: "staff_only", logicalPublicId: v1.logicalPublicId });

  // Customer A sees only the original, on every path; the new version is NOT_FOUND.
  for (const includeVersions of [false, true]) expect((await list(customerA.browser, includeVersions)).map((f) => f.publicId)).toEqual([v1.publicId]);
  expect(Buffer.compare((await download(customerA.browser, v1.publicId)).bytes!, original)).toBe(0);
  const hiddenTicket = await download(customerA.browser, v2.publicId);
  expectNotFound(hiddenTicket.ticket!);
  const staffTicket = Browser.ok(await admin.browser.mutate<{ ticket: string }>("files.issueDownloadTicket", { fileId: v2.publicId }));
  const redeemed = await customerA.browser.raw("post", "/api/files/download").send({ ticket: staffTicket.ticket });
  expect(redeemed.status).toBe(404);

  // Staff see both versions and the pointer lock.
  const staffRows = await list(admin.browser, true);
  expect(staffRows.map((f) => f.publicId).sort()).toEqual([v1.publicId, v2.publicId].sort());
  const lock = staffRows.find((f) => f.publicId === v1.publicId)!.customerVersionLock;
  expect(staffRows.find((f) => f.publicId === v1.publicId)).toMatchObject({ isCustomerVersion: true });
  expect(lock).toEqual(expect.any(Number));

  // Show this version on a staff-only row is refused; after it is made customer-visible the customer still sees v1.
  const refusedHidden = await admin.browser.mutate("files.setCustomerVersion", { orderPublicId: orderId, filePublicId: v2.publicId, expectedVersion: lock });
  expect(refusedHidden.error?.safe).toMatchObject({ reasonCode: "FILE_CUSTOMER_VERSION_HIDDEN" });
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  const shown = await admin.browser.mutate("files.setVisibility", { fileId: v2.publicId, visibility: "customer_visible" });
  Browser.ok(shown);
  expect(await sys.audit({ requestId: shown.requestId, eventName: "file.visibility.changed" })).toHaveLength(1);
  expect((await list(customerA.browser)).map((f) => f.publicId)).toEqual([v1.publicId]);

  // Two concurrent "Show this version" calls with the same lock: exactly one moves the pointer.
  const input = { orderPublicId: orderId, filePublicId: v2.publicId, expectedVersion: lock };
  const both = await Promise.all([admin.browser.mutate("files.setCustomerVersion", input), admin.browser.mutate("files.setCustomerVersion", input)]);
  const winners = both.filter((r) => r.status === 200);
  const losers = both.filter((r) => r.status !== 200);
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(1);
  expect(losers[0]!.status).toBe(409);
  expect(losers[0]!.error?.safe).toMatchObject({ domainCode: "CONFLICT" });
  expect(Browser.ok(winners[0]!)).toEqual({ filePublicId: v2.publicId, customerVersionLock: null });
  const changed = await sys.audit({ requestId: winners[0]!.requestId, eventName: "file.customer_version.changed" });
  expect(changed).toHaveLength(1);
  // The stored event names the order and file by public id only (no file names); SIEM forwards from/to only.
  expect(changed[0]!.attributes).toEqual({ from_version: 1, to_version: 2, order_public_id: orderId, file_public_id: expect.any(String) });
  expect(JSON.stringify(changed[0])).not.toContain("synthetic-brief");

  // Customer A now sees only the new version, with the new bytes; the original is NOT_FOUND.
  expect((await list(customerA.browser, true)).map((f) => f.publicId)).toEqual([v2.publicId]);
  expect(Buffer.compare((await download(customerA.browser, v2.publicId)).bytes!, updated)).toBe(0);
  expectNotFound((await download(customerA.browser, v1.publicId)).ticket!);

  // Hide and show still work on the visible version.
  Browser.ok(await admin.browser.mutate("files.setVisibility", { fileId: v2.publicId, visibility: "staff_only" }));
  expect(await list(customerA.browser)).toEqual([]);
  Browser.ok(await admin.browser.mutate("files.setVisibility", { fileId: v2.publicId, visibility: "customer_visible" }));
  expect((await list(customerA.browser)).map((f) => f.publicId)).toEqual([v2.publicId]);

  // Customer B never sees either version.
  expect((await customerB.browser.query("files.list", { orderId })).status).toBe(404);
  for (const fileId of [v1.publicId, v2.publicId]) expect((await customerB.browser.mutate("files.issueDownloadTicket", { fileId })).status).toBe(404);
}, 180_000);

it("defects A/B (click-through): an upload never takes away the customer's version; 'Show this version' on a staff-only row in one step", async () => {
  const bytes = (label: string) => exampleDocx(`Synthetic chain ${label}`);
  const sees = async (fileId: string, expected: Buffer) => {
    expect((await list(customerA.browser, true)).map((f) => f.publicId)).toContain(fileId);
    expect(Buffer.compare((await download(customerA.browser, fileId)).bytes!, expected)).toBe(0);
  };
  const lockOf = async (fileId: string) => (await list(admin.browser, true)).find((f) => f.publicId === fileId)!.customerVersionLock ?? 0;
  const first = (await upload(bytes("v1"))).results[0]!.file!;
  await sees(first.publicId, bytes("v1"));
  const v2 = (await upload(bytes("v2"), `&versionOf=${first.publicId}&customerVersion=original&customerVersionLock=0`)).results[0]!.file!;
  expect(v2.visibility).toBe("staff_only");
  await sees(first.publicId, bytes("v1"));

  // The click-through request: "Show updated version" while asking for staff only. Refused; the customer keeps v1.
  const inconsistent = await send(bytes("v3"), `&versionOf=${v2.publicId}&customerVersion=updated&visibility=staff_only`);
  // Multi-file upload: the refusal is per file (HTTP 200, outcome "refused"), with the plain message.
  expect(inconsistent.status, inconsistent.text).toBe(200);
  expect((inconsistent.body as Upload).results[0]).toMatchObject({
    outcome: "refused", reason: "FILE_CUSTOMER_VERSION_INCONSISTENT", message: "To show the new version to the customer, upload it as customer visible.",
  });
  expect((await list(admin.browser, true)).filter((f) => f.logicalPublicId === first.logicalPublicId)).toHaveLength(2);
  await sees(first.publicId, bytes("v1"));
  const v3 = (await upload(bytes("v3"), `&versionOf=${v2.publicId}&customerVersion=updated&visibility=customer_visible`)).results[0]!.file!;
  expect(v3.visibility).toBe("customer_visible");
  await sees(v3.publicId, bytes("v3"));
  expectNotFound((await download(customerA.browser, first.publicId)).ticket!);

  // No choice + staff only: the customer keeps v3 (pinned in the upload transaction).
  const v4 = (await upload(bytes("v4"), `&versionOf=${v3.publicId}&visibility=staff_only`)).results[0]!.file!;
  expect(v4.visibility).toBe("staff_only");
  await sees(v3.publicId, bytes("v3"));
  expectNotFound((await download(customerA.browser, v4.publicId)).ticket!);

  // Defect A: one confirmed action makes v4 visible and shows it; without makeVisible it is still refused.
  const lock = await lockOf(v3.publicId);
  const withoutFlag = await admin.browser.mutate("files.setCustomerVersion", { orderPublicId: orderId, filePublicId: v4.publicId, expectedVersion: lock });
  expect(withoutFlag.error?.safe).toMatchObject({ reasonCode: "FILE_CUSTOMER_VERSION_HIDDEN" });
  await sees(v3.publicId, bytes("v3"));
  const combined = await admin.browser.mutate("files.setCustomerVersion", { orderPublicId: orderId, filePublicId: v4.publicId, expectedVersion: lock, makeVisible: true });
  expect(Browser.ok(combined)).toEqual({ filePublicId: v4.publicId, customerVersionLock: null });
  expect(await sys.audit({ requestId: combined.requestId, eventName: "file.visibility.changed" })).toHaveLength(1);
  expect(await sys.audit({ requestId: combined.requestId, eventName: "file.customer_version.changed" })).toHaveLength(1);
  await sees(v4.publicId, bytes("v4"));
  // A customer can't use the staff action at all.
  expect((await customerA.browser.mutate("files.setCustomerVersion", { orderPublicId: orderId, filePublicId: v4.publicId, expectedVersion: null, makeVisible: true })).status)
    .toBe(403);
}, 180_000);
