import { createHash } from "node:crypto";
import { link, lstat, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, expect, it } from "vitest";
import { silentLogger } from "../../../tests/helpers/fakes.js";
import { classifyFile, docxMime } from "./classification.js";
import { exampleDocx } from "./fixtures.test-support.js";
import { createObjectStorage, type LocalObjectStorage } from "./storage.js";

let root: string;
let storageDir: string;
let storage: LocalObjectStorage;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rp-storage-"));
  storageDir = join(root, "private");
  storage = createObjectStorage({ config: { storageDir }, logger: silentLogger });
});
afterEach(() => rm(root, { recursive: true, force: true }));

it.each([
  ["213 KiB document", () => exampleDocx("a".repeat(213 * 1024 - exampleDocx("").length))],
  ["EOCD with a comment", () => exampleDocx("a".repeat(40 * 1024), undefined, { comment: "synthetic comment" })],
  ["full 65,557-byte tail", () => exampleDocx(undefined, undefined, { comment: "a".repeat(65_535) })],
  ["central directory over 32 KiB", () => exampleDocx(undefined, undefined, {
    extraEntries: Array.from({ length: 150 }, (_, i) => `synthetic/${"a".repeat(220)}-${i}.xml`),
  })],
] as const)("classifies a valid DOCX through capped storage: %s", async (label, fixture) => {
  const data = fixture();
  const eocd = data.lastIndexOf(Buffer.from("504b0506", "hex"));
  if (label === "213 KiB document") expect(data.length).toBe(213 * 1024);
  if (label === "EOCD with a comment") expect(data.readUInt16LE(eocd + 20)).toBeGreaterThan(0);
  if (label === "full 65,557-byte tail") expect(data.length - eocd).toBe(65_557);
  if (label === "central directory over 32 KiB") expect(data.readUInt32LE(eocd + 12)).toBeGreaterThan(32_768);
  const key = storage.newKey("staging");
  await storage.put(key, data);
  await expect(storage.inspect(key, (read) => read(0, 32_769))).rejects.toMatchObject({ reasonCode: "INVALID_FILE_RANGE" });
  await expect(storage.inspect(key, classifyFile)).resolves.toEqual({ extension: "docx", mime: docxMime });
});

it("writes restrictively, hashes, atomically moves, ranges, and deletes private bytes", async () => {
  const staging = storage.newKey("staging");
  const file = storage.newKey("files");
  const data = Buffer.from("synthetic");
  const sha256 = createHash("sha256").update(data).digest("hex");
  expect(await storage.put(staging, Readable.from([data.subarray(0, 4), data.subarray(4)]))).toEqual({ key: staging, size: 9, sha256 });
  expect((await lstat(storageDir)).mode & 0o777).toBe(0o700);
  expect((await lstat(join(storageDir, staging))).mode & 0o777).toBe(0o600);
  await expect(storage.put(staging, Buffer.from("other"))).rejects.toMatchObject({ reasonCode: "OBJECT_EXISTS" });
  await storage.move(staging, file);
  expect(await storage.stat(staging)).toBeNull();
  expect(await storage.stat(file)).toEqual({ key: file, size: 9, sha256 });
  expect((await buffer(await storage.get(file, { start: 2, end: 5 }))).toString()).toBe("nthe");
  await expect(storage.get(file, { start: 0, end: 9 })).rejects.toMatchObject({ reasonCode: "INVALID_FILE_RANGE" });
  await storage.delete(file);
  expect(await storage.stat(file)).toBeNull();
});

it("abandons over-limit and interrupted streams without leaving public or temporary objects", async () => {
  const tooLarge = storage.newKey("staging");
  await expect(storage.put(tooLarge, Readable.from([Buffer.alloc(3), Buffer.alloc(4)]), { maxBytes: 6 }))
    .rejects.toMatchObject({ reasonCode: "FILE_TOO_LARGE" });
  const aborted = storage.newKey("staging");
  const started = Buffer.alloc(3);
  const broken = new Readable({
    read() {
      this.push(started);
      this.destroy(new Error("synthetic read interruption"));
    },
  });
  await expect(storage.put(aborted, broken)).rejects.toThrow("synthetic read interruption");
  expect(await readdir(join(storageDir, "staging"))).toEqual([]);
});

it("rejects traversal, malformed keys, symlink namespaces and linked leaves", async () => {
  for (const invalid of ["../outside", "/files/" + "a".repeat(32), `files/${"a".repeat(32)}\n`, `files\\${"a".repeat(32)}`]) {
    await expect(storage.stat(invalid)).rejects.toMatchObject({ reasonCode: "INVALID_OBJECT_KEY" });
  }
  await storage.checkRoot();
  await symlink(root, join(storageDir, "exports"), "dir");
  await expect(storage.put(storage.newKey("exports"), Buffer.from("synthetic"))).rejects.toThrow();
  const genuine = storage.newKey("files");
  const linked = storage.newKey("files");
  const foreign = join(root, "foreign");
  await storage.put(genuine, Buffer.from("synthetic"));
  await writeFile(foreign, "unchanged", { mode: 0o600 });
  await link(foreign, join(storageDir, linked));
  await expect(storage.get(linked)).rejects.toMatchObject({ reasonCode: "STORAGE_UNSAFE" });
  await expect(storage.delete(linked)).rejects.toMatchObject({ reasonCode: "STORAGE_UNSAFE" });
  const throughLink = storage.newKey("files");
  await symlink(foreign, join(storageDir, throughLink));
  await expect(storage.get(throughLink)).rejects.toThrow();
  await expect(storage.move(throughLink, storage.newKey("files"))).rejects.toThrow();
  await expect(storage.delete(throughLink)).rejects.toThrow();
});

it("sweeps only upload-owned staging keys and associated abandoned partials", async () => {
  const uploaded = storage.newUploadKey();
  const portable = storage.newKey("staging");
  await storage.put(uploaded, Buffer.from("synthetic upload"));
  await storage.put(portable, Buffer.from("synthetic portable"));
  const abandoned = storage.newUploadKey().split("/")[1]!;
  await writeFile(join(storageDir, "staging", `.partial-${abandoned}`), "abandoned", { mode: 0o600 });
  expect(await storage.sweepStaging(new Date(Date.now() + 60_000))).toBe(2);
  expect(await storage.stat(uploaded)).toBeNull();
  expect(await storage.stat(portable)).not.toBeNull();
});

it("sweepNamespace (factory reset) stays inside the namespace it is given and refuses any other name", async () => {
  for (const bad of ["", ".", "..", "/", "backups", "files/..", "files/x"]) {
    await expect(storage.sweepNamespace(bad as "files", async () => false)).rejects.toMatchObject({ reasonCode: "INVALID_OBJECT_KEY" });
  }
  const gone = storage.newKey("files");
  const kept = storage.newKey("files");
  const other = storage.newKey("exports");
  for (const key of [gone, kept, other]) await storage.put(key, Buffer.from("synthetic"));
  // Entries the sweep must never follow or remove: a root-level file, a symlink to it, a hard link, a subdirectory.
  await writeFile(join(storageDir, "outside.txt"), "outside", { mode: 0o600 });
  const linkLeaf = storage.newKey("files").split("/")[1]!;
  await symlink(join(storageDir, "outside.txt"), join(storageDir, "files", linkLeaf));
  const hardLeaf = storage.newKey("files").split("/")[1]!;
  await link(join(storageDir, "outside.txt"), join(storageDir, "files", hardLeaf));
  const result = await storage.sweepNamespace("files", async (key) => key === kept);
  expect(result).toMatchObject({ removed: 1, kept: 1, more: false });
  expect(result.refused).toBeGreaterThanOrEqual(2);
  expect(await storage.stat(gone)).toBeNull();
  expect(await storage.stat(kept)).not.toBeNull();
  expect(await storage.stat(other)).not.toBeNull();
  expect((await lstat(join(storageDir, "outside.txt"))).isFile()).toBe(true);
  expect((await readdir(join(storageDir, "files"))).sort()).toEqual([hardLeaf, linkLeaf, kept.split("/")[1]!].sort());
});

it("sweepNamespace resumes from a sorted cursor (each entry examined once, N-u) and keeps objects modified after the floor (N-v)", async () => {
  const keys = Array.from({ length: 5 }, () => storage.newKey("files"));
  const old = new Date(Date.now() - 60 * 60_000);
  for (const key of keys) {
    await storage.put(key, Buffer.from("synthetic"));
    await utimes(join(storageDir, key), old, old);
  }
  const recent = storage.newKey("files");
  await storage.put(recent, Buffer.from("written mid-run"));
  const floor = new Date(Date.now() - 5 * 60_000);
  const asked: string[] = [];
  let after: string | undefined;
  let removed = 0;
  let kept = 0;
  for (let i = 0; i < 10; i += 1) {
    const result = await storage.sweepNamespace("files", async (key) => { asked.push(key); return false; }, { limit: 2, after, modifiedBefore: floor });
    removed += result.removed;
    kept += result.kept;
    after = result.last ?? after;
    if (!result.more) break;
  }
  expect(removed).toBe(5);
  expect(kept).toBe(1);
  expect(asked.sort()).toEqual([...keys, recent].sort()); // once each, never rescanned
  expect(await storage.stat(recent)).not.toBeNull();
  for (const key of keys) expect(await storage.stat(key)).toBeNull();
});
