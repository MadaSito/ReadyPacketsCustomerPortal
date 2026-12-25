#!/usr/bin/env node
// CI guard against team role labels in tracked files.
//
//   node scripts/ci/label-guard.mjs [repo-dir=.] [allowlist=scripts/ci/label-guard-allow.txt]
//
// Fails (exit 1) on four kinds of text in any tracked text file:
//   label - a role label: lower-case words joined by underscores and ending in one of the role words below,
//           or the reviewer's label;
//   area  - a bare underscore area name used for a team (the area names below);
//   spaced - an area word, optionally "module", then a role word, separated by spaces ("Package <letter>" counts
//           as an area word). The phrase may be wrapped over one line break (a comment leader such as "*", "//"
//           or "#" may start the next line); it is then reported on the line where it starts;
//   lead  - "/root" meaning the lead rather than a path. A real path is not matched: "/root/...", "/root:",
//           "x/root", "${drive}/root", or "/root" in double quotes.
// Each finding is printed as "<file>:<line>: <kind>"; the matched text itself is not printed. A file name with a
// control character is printed JSON-quoted and is a finding of its own, so a name cannot start a workflow command.
// Files with a UTF-16 byte-order mark are decoded and checked; other files with a NUL byte are binary and skipped.
//
// The allowlist names the real paths and the source specs that may keep such text. One entry per line:
//   <path>                    the whole file is allowed
//   <path> :: <fragment>      lines of that file containing <fragment> are allowed
// Blank lines and lines starting with "#" are ignored. An entry with an empty or whitespace-only path or
// fragment fails the guard. A fragment entry that allows nothing fails the guard, so
// such entries are removed as soon as they stop being needed. A whole-file entry may allow nothing, but its
// file must be tracked.
//
// The patterns are built from parts, so this file and its test never contain the text they look for.
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const u = "_";
const ROLE_WORDS = ["engineer", "builder", "tester"];
const REVIEWER = ["mfa", "security", "reviewer"].join(u);
const AREAS = [
  ["ui", "foundation"],
  ["recovery", "ops"],
  ["portable", "ops"],
  ["http", "security"],
  ["portable", "contract"],
  ["storage", "sync"],
].map((parts) => parts.join(u));
const ROOT = ["", "root"].join("/");
// The same area words as a spaced phrase ("<area> <role word>"), plus "Package <letter>". An explicit list, so
// generic phrases ("the engineer", "QA engineer", "software engineer") are not findings.
const SPACED_AREAS = [
  ...["orders", "identity", "audit", "delivery", "integrations", "assurance", "siem", "platform", "observability",
    "compliance", "engagement", "files", "client", "jobs", "portable", "backup"],
  ...AREAS.map((area) => area.split(u)),
  ["package", "[a-z]"],
].map((words) => [words].flat());
// A word gap: one space, or one line break with optional indentation and comment leader.
const GAP = String.raw`(?: |[ \t]*\r?\n[ \t]*(?:(?:\*|//|#+|>|--)[ \t]*)?)`;
const SPACED = String.raw`\b(?:${SPACED_AREAS.map((words) => words.join(GAP)).join("|")})(?:${GAP}module)?${GAP}(?:${ROLE_WORDS.join("|")})s?\b`;

/** True when the string has a C0 control character or DEL. */
const hasControl = (s) => [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
/** A path as printed: JSON-quoted when it has a control character. */
export const printable = (path) => (hasControl(path) ? JSON.stringify(path) : path);

export const PATTERNS = {
  label: new RegExp(String.raw`\b(?:${REVIEWER}|[a-z][a-z_]*${u}(?:${ROLE_WORDS.join("|")}))\b`, "gi"),
  area: new RegExp(String.raw`\b(?:${AREAS.join("|")})\b`, "g"),
  spaced: new RegExp(SPACED, "gi"),
  lead: new RegExp(String.raw`(?<![\w/.@~}"-])${ROOT}(?![\w/:-]|\.\w)`, "g"),
};

/** @returns {{ entries: { path: string, fragment: string | null, line: number }[], errors: string[] }} */
export function parseAllowlist(text) {
  const entries = [];
  const errors = [];
  text.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const at = line.indexOf("::");
    const path = (at < 0 ? line : line.slice(0, at)).trim();
    // The fragment keeps its inner spaces; only the single separator space on each side is removed.
    const fragment = at < 0 ? null : line.slice(at + 2).replace(/^ /, "");
    if (path === "" || (fragment !== null && fragment.trim() === "")) {
      errors.push(`allowlist line ${index + 1}: empty path or fragment`);
      return;
    }
    entries.push({ path, fragment, line: index + 1 });
  });
  return { entries, errors };
}

/** Findings in one file's text: [{ line, kind, text }] (text is the whole source line, for allowlist matching). */
export function scan(text) {
  const lines = text.split("\n");
  const found = [];
  lines.forEach((line, index) => {
    for (const [kind, pattern] of Object.entries(PATTERNS)) {
      pattern.lastIndex = 0;
      if (pattern.test(line)) found.push({ line: index + 1, kind, text: line });
    }
    // A spaced phrase wrapped over this line's break: it starts on this line and ends on the next.
    if (index + 1 < lines.length && !found.some((hit) => hit.line === index + 1 && hit.kind === "spaced")) {
      const pair = `${line}\n${lines[index + 1]}`;
      for (const match of pair.matchAll(PATTERNS.spaced)) {
        if (match.index < line.length && match.index + match[0].length > line.length) {
          found.push({ line: index + 1, kind: "spaced", text: pair });
          break;
        }
      }
    }
  });
  return found;
}

/**
 * @param {{ files: Record<string, string>, allowlist: string }} input  tracked text files by path
 * @returns {{ findings: string[], allowed: number, unused: string[] }}
 */
export function check({ files, allowlist }) {
  const { entries, errors } = parseAllowlist(allowlist);
  const used = new Set();
  const findings = [];
  let allowed = 0;
  for (const [path, text] of Object.entries(files)) {
    if (hasControl(path)) findings.push(`${printable(path)}: control character in file name`);
    for (const hit of scan(text)) {
      const entry = entries.find((one) => one.path === path && (one.fragment === null || hit.text.includes(one.fragment)));
      if (entry) {
        used.add(entry);
        allowed++;
      } else findings.push(`${printable(path)}:${hit.line}: ${hit.kind}`);
    }
  }
  const unused = [
    ...errors,
    ...entries.filter((entry) => entry.fragment === null && !Object.hasOwn(files, entry.path)).map((entry) => `allowlist line ${entry.line}: ${printable(entry.path)} is not tracked`),
    ...entries.filter((entry) => entry.fragment !== null && !used.has(entry)).map((entry) => `allowlist line ${entry.line}: ${printable(entry.path)} allows nothing`),
  ];
  return { findings, allowed, unused };
}

/** Text of a file: UTF-16 with a byte-order mark is decoded; any other file with a NUL byte is binary (null). */
export function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2))).swap16().toString("utf16le");
  return bytes.includes(0) ? null : bytes.toString("utf8");
}

// Opened once: a symlink as the last path component is not followed (O_NOFOLLOW), and a FIFO or device cannot
// block the open. O_NOFOLLOW covers the last component only: a symlinked parent directory is still followed.
// Without O_NOFOLLOW (outside Windows) the guard refuses to load, because it could then follow a tracked symlink.
// On Windows the flag does not exist and is left out. A missing O_RDONLY or O_NONBLOCK is left out.
/** The open flags for this platform; throws when O_NOFOLLOW is missing outside Windows. */
export function openFlags(flags = constants, platform = process.platform) {
  if (flags.O_NOFOLLOW === undefined && platform !== "win32") {
    throw new Error(`label guard: O_NOFOLLOW is not available on ${platform}; refusing to run`);
  }
  return (flags.O_RDONLY ?? 0) | (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0);
}
const OPEN_FLAGS = openFlags(constants, process.platform);

/** An error that stops the guard with one line naming the path and the error code. */
export class ReadError extends Error {}

const cannotRead = (path, error) => new ReadError(`label guard: cannot read ${printable(path)}: ${error.code ?? "unknown error"}`);

/**
 * Text of one tracked file, or null when it is skipped. The file is opened once and checked and read through that
 * descriptor, so nothing can be swapped in between. Skipped: a symlink as the last path component (ELOOP), a file
 * missing from the working tree (ENOENT), and anything that is not a regular file (a directory such as a submodule
 * entry, a FIFO, a device). Skips are counted in the summary line. A binary file is read and then left out (text
 * null), but is not counted as a skip. Any other error fails the guard, including an error when closing the
 * descriptor; when both the read and the close fail, the read error is the one reported. The descriptor is closed
 * once on every path after a successful open.
 * @param {{ openSync: Function, fstatSync: Function, readFileSync: Function, closeSync: Function }} [fs] for tests
 * @returns {{ text: string | null, skipped: boolean }}
 */
export function readTrackedFile(full, path = full, fs = { openSync, fstatSync, readFileSync, closeSync }) {
  let fd;
  try {
    fd = fs.openSync(full, OPEN_FLAGS);
  } catch (error) {
    if (error.code === "ELOOP" || error.code === "ENOENT") return { text: null, skipped: true };
    throw cannotRead(path, error);
  }
  let result;
  let failure = null;
  try {
    result = fs.fstatSync(fd).isFile() ? { text: decode(fs.readFileSync(fd)), skipped: false } : { text: null, skipped: true };
  } catch (error) {
    failure = error;
  }
  try {
    fs.closeSync(fd);
  } catch (error) {
    failure ??= error;
  }
  if (failure !== null) throw cannotRead(path, failure);
  return result;
}

/** Tracked text files by path, and the number of tracked paths skipped as not regular files. */
function trackedTextFiles(repo) {
  const names = execFileSync("git", ["-C", repo, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  const files = Object.create(null); // no prototype, so a file named "__proto__" is scanned like any other
  let skipped = 0;
  for (const name of names) {
    const { text, skipped: skip } = readTrackedFile(join(repo, name), name);
    if (skip) skipped++;
    else if (text !== null) files[name] = text;
  }
  return { files, skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = process.argv[2] ?? ".";
  const allowFile = process.argv[3] ?? join(repo, "scripts/ci/label-guard-allow.txt");
  let tracked;
  try {
    tracked = trackedTextFiles(repo);
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    console.log(error.message);
    process.exit(1);
  }
  const { findings, allowed, unused } = check({ files: tracked.files, allowlist: readFileSync(allowFile, "utf8") });
  for (const line of [...findings, ...unused]) console.log(line);
  console.log(`label guard: ${findings.length} finding(s), ${allowed} allowed, ${unused.length} allowlist problem(s), ${tracked.skipped} skipped`);
  if (findings.length > 0) {
    const list = printable(relative(repo, allowFile) || allowFile);
    console.log(`label guard: to allow a legitimate phrase, add a line "<path> :: <text from that line>" to ${list}`);
  }
  process.exit(findings.length + unused.length > 0 ? 1 : 0);
}
