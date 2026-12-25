#!/usr/bin/env node
// CI guard against team role labels in tracked files.
//
//   node scripts/ci/label-guard.mjs [repo-dir=.] [allowlist=scripts/ci/label-guard-allow.txt]
//
// Fails (exit 1) on three kinds of text in any tracked text file:
//   label - a role label: lower-case words joined by underscores and ending in one of the role words below,
//           or the reviewer's label;
//   area  - a bare underscore area name used for a team (the area names below);
//   lead  - "/root" meaning the lead rather than a path. A real path is not matched: "/root/...", "/root:",
//           "x/root", "${drive}/root", or "/root" in double quotes.
// Each finding is printed as "<file>:<line>: <kind>"; the matched text itself is not printed.
//
// The allowlist names the real paths and the source specs that may keep such text. One entry per line:
//   <path>                    the whole file is allowed
//   <path> :: <fragment>      lines of that file containing <fragment> are allowed
// Blank lines and lines starting with "#" are ignored. An entry with an empty or whitespace-only path or
// fragment fails the guard. A fragment entry that allows nothing fails the guard, so
// such entries are removed as soon as they stop being needed. A whole-file entry may allow nothing.
//
// The patterns are built from parts, so this file and its test never contain the text they look for.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

export const PATTERNS = {
  label: new RegExp(String.raw`\b(?:${REVIEWER}|[a-z][a-z_]*${u}(?:${ROLE_WORDS.join("|")}))\b`, "gi"),
  area: new RegExp(String.raw`\b(?:${AREAS.join("|")})\b`, "g"),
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
    for (const hit of scan(text)) {
      const entry = entries.find((one) => one.path === path && (one.fragment === null || hit.text.includes(one.fragment)));
      if (entry) {
        used.add(entry);
        allowed++;
      } else findings.push(`${path}:${hit.line}: ${hit.kind}`);
    }
  }
  const unused = [
    ...errors,
    ...entries.filter((entry) => entry.fragment !== null && !used.has(entry)).map((entry) => `allowlist line ${entry.line}: ${entry.path} allows nothing`),
  ];
  return { findings, allowed, unused };
}

function trackedTextFiles(repo) {
  const names = execFileSync("git", ["-C", repo, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  const files = {};
  for (const name of names) {
    const full = join(repo, name);
    if (!existsSync(full) || !lstatSync(full).isFile()) continue;
    const bytes = readFileSync(full);
    if (bytes.includes(0)) continue;
    files[name] = bytes.toString("utf8");
  }
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = process.argv[2] ?? ".";
  const allowFile = process.argv[3] ?? join(repo, "scripts/ci/label-guard-allow.txt");
  const { findings, allowed, unused } = check({ files: trackedTextFiles(repo), allowlist: readFileSync(allowFile, "utf8") });
  for (const line of [...findings, ...unused]) console.log(line);
  console.log(`label guard: ${findings.length} finding(s), ${allowed} allowed, ${unused.length} allowlist problem(s)`);
  process.exit(findings.length + unused.length > 0 ? 1 : 0);
}
