import { describe, expect, it } from "vitest";
import { createMailPreviewStore, isMailPreviewId, MAIL_PREVIEW_TTL_MS } from "./mailPreviewStore.js";

const owner = { userId: 12, sessionId: "synthetic-session", now: new Date("2026-12-05T00:00:00Z") };
describe("mail preview store", () => {
  it("expires, hides and never consumes a preview for a different session or user", () => {
    const store = createMailPreviewStore();
    const id = store.store(owner, "<p>Test</p>");
    expect(isMailPreviewId(id)).toBe(true);
    expect(store.read({ ...owner, userId: 13 }, id)).toBeNull();
    expect(store.read({ ...owner, sessionId: "another-session" }, id)).toBeNull();
    expect(store.read(owner, id)).toBe("<p>Test</p>");
    expect(store.read({ ...owner, now: new Date(owner.now.getTime() + MAIL_PREVIEW_TTL_MS) }, id)).toBeNull();
    expect(store.read(owner, id)).toBeNull();
  });

  it("bounds per-user count, total bytes and individual document size", () => {
    const store = createMailPreviewStore();
    const old = store.store(owner, "first");
    for (let i = 0; i < 4; i++) store.store({ ...owner, sessionId: `session-${i}` }, "next");
    expect(store.read(owner, old)).toBeNull();
    const large = "a".repeat(512 * 1024);
    const early = store.store(owner, large);
    for (let i = 0; i < 8; i++) store.store({ ...owner, userId: 20 + i }, large);
    expect(store.read(owner, early)).toBeNull();
    expect(() => store.store(owner, `${large}a`)).toThrow();
  });
});
