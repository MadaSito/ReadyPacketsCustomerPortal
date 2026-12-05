import { randomBytes } from "node:crypto";
import { validation } from "../../core/errors.js";

export const MAIL_PREVIEW_PATH = "/api/mail/preview";
export const MAIL_PREVIEW_TTL_MS = 60_000;
const MAX_DOCUMENT_BYTES = 512 * 1024;
const MAX_GLOBAL_DOCUMENTS = 32;
const MAX_USER_DOCUMENTS = 4;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const PREVIEW_ID = /^[A-Za-z0-9_-]{32}$/;
type Scope = { userId: number; sessionId: string; now: Date };
type Record = Omit<Scope, "now"> & { html: string; bytes: number; expiresAt: number };

export function isMailPreviewId(value: string): boolean {
  return value.length === 32 && PREVIEW_ID.test(value);
}

export function createMailPreviewStore() {
  const docs = new Map<string, Record>();
  let totalBytes = 0;
  function remove(id: string, entry: Record): void {
    if (docs.delete(id)) totalBytes -= entry.bytes;
  }
  return {
    store({ userId, sessionId, now }: Scope, html: string): string {
      const bytes = Buffer.byteLength(html);
      if (bytes > MAX_DOCUMENT_BYTES) throw validation("MAIL_PREVIEW_TOO_LARGE", "The preview is too large to display.");
      const timestamp = now.getTime();
      const owned: [string, Record][] = [];
      for (const [id, entry] of docs) {
        if (entry.expiresAt <= timestamp) remove(id, entry);
        else if (entry.userId === userId) owned.push([id, entry]);
      }
      for (const [id, entry] of owned.slice(0, Math.max(0, owned.length - MAX_USER_DOCUMENTS + 1))) remove(id, entry);
      for (const [id, entry] of docs) {
        if (docs.size < MAX_GLOBAL_DOCUMENTS && totalBytes + bytes <= MAX_TOTAL_BYTES) break;
        remove(id, entry);
      }
      const id = randomBytes(24).toString("base64url");
      docs.set(id, { userId, sessionId, html, bytes, expiresAt: timestamp + MAIL_PREVIEW_TTL_MS });
      totalBytes += bytes;
      return id;
    },
    read({ userId, sessionId, now }: Scope, id: string): string | null {
      if (!isMailPreviewId(id)) return null;
      const entry = docs.get(id);
      if (!entry) return null;
      if (entry.expiresAt <= now.getTime()) {
        remove(id, entry);
        return null;
      }
      return entry.userId === userId && entry.sessionId === sessionId ? entry.html : null;
    },
  };
}

const previews = createMailPreviewStore();
export const storeMailPreview = previews.store;
export const readMailPreview = previews.read;
