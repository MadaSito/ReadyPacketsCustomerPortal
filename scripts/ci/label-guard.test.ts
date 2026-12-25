import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

type Finding = { line: number; kind: string; text: string };
const root = resolve(import.meta.dirname, "../..");
const scriptPath = join(root, "scripts/ci/label-guard.mjs");
const load = (file: string) => readFileSync(join(root, file), "utf8");
type FakeFs = { openSync: () => number; fstatSync: () => { isFile: () => boolean }; readFileSync: () => Buffer; closeSync: () => void };
const { scan, check, parseAllowlist, decode, openFlags, readTrackedFile, ReadError } = (await import(scriptPath)) as {
  decode: (bytes: Buffer) => string | null;
  openFlags: (flags: Record<string, number | undefined>, platform: string) => number;
  readTrackedFile: (full: string, path?: string, fs?: FakeFs) => { text: string | null; skipped: boolean };
  ReadError: new (message: string) => Error;
  scan: (text: string) => Finding[];
  check: (input: { files: Record<string, string>; allowlist: string }) => { findings: string[]; allowed: number; unused: string[] };
  parseAllowlist: (text: string) => { entries: { path: string; fragment: string | null; line: number }[]; errors: string[] };
};

// The texts the guard looks for are built here from parts, so this file does not trip the guard itself.
const u = "_";
const label = (...parts: string[]) => parts.join(u);
const lead = ["", "root"].join("/");
const kinds = (text: string) => scan(text).map((hit) => hit.kind);
const spaced = (...words: string[]) => words.join(" ");
const ROLES = ["engineer", "builder", "tester"];
const SPACED_AREAS = [
  "orders", "identity", "audit", "delivery", "integrations", "assurance", "siem", "platform", "observability",
  "compliance", "engagement", "files", "client", "jobs", "portable", "ui foundation", "recovery ops", "portable ops",
  "http security", "portable contract", "storage sync", "Package C", "backup",
];

describe("label guard patterns", () => {
  it("finds role labels, the reviewer label and bare area names", () => {
    expect(kinds(`Owner: ${label("orders", "engineer")}.`)).toEqual(["label"]);
    expect(kinds(`(${label("ui", "foundation", "builder")}, package A)`)).toEqual(["label"]);
    expect(kinds(`checked by ${label("assurance", "tester")}`)).toEqual(["label"]);
    expect(kinds(`read by ${label("mfa", "security", "reviewer")}`)).toEqual(["label"]);
    expect(kinds(`Owner: ${label("Orders", "Engineer")}`)).toEqual(["label"]);
    for (const area of [["ui", "foundation"], ["recovery", "ops"], ["portable", "ops"], ["http", "security"], ["portable", "contract"], ["storage", "sync"]]) {
      expect(kinds(`owned by ${label(...area)} (L)`)).toEqual(["area"]);
    }
  });

  it("finds each area word followed by a role word, in a comment and in a string", () => {
    for (const area of SPACED_AREAS) {
      for (const role of ROLES) {
        expect(kinds(`// Owner: ${spaced(area, role)}.`), area + role).toEqual(["spaced"]);
        expect(kinds(`const owner = "${spaced(area, role)}";`), area + role).toEqual(["spaced"]);
      }
    }
    expect(kinds(`Owner: ${spaced("UI", "foundation", "Engineer")}`)).toEqual(["spaced"]);
    expect(kinds(`asked the ${spaced("audit", "engineers")}`)).toEqual(["spaced"]);
  });

  it("finds the phrase with the single word module between the area word and the role word", () => {
    for (const area of SPACED_AREAS) {
      expect(kinds(` * Owner: ${spaced(area, "module", "engineer")}.`), area).toEqual(["spaced"]);
      expect(kinds(`owner = "${spaced(area, "module", "tester")}"`), area).toEqual(["spaced"]);
    }
    expect(kinds(spaced("audit", "other", "module", "engineer"))).toEqual([]);
  });

  it("finds a phrase wrapped over one line break and reports the line where it starts", () => {
    const at = (text: string) => scan(text).map((hit) => `${hit.line}:${hit.kind}`);
    expect(at(`published by the UI\n  ${spaced("foundation", "engineer")} - do not`)).toEqual(["1:spaced"]);
    expect(at(`/**\n * Owner: ${"audit"}\n * engineer.\n */`)).toEqual(["2:spaced"]);
    expect(at(`// Owner: ${spaced("identity", "module")}\n// builder`)).toEqual(["1:spaced"]);
    expect(at(`# owned by ${"platform"}\r\n# tester`)).toEqual(["1:spaced"]);
    expect(at(`x\n${spaced("audit", "engineer")} here`)).toEqual(["2:spaced"]);
    expect(at(`${"audit"}\n\n${"engineer"}`)).toEqual([]);
  });

  it("leaves generic role phrases alone when they are wrapped over a line break", () => {
    for (const [first, second] of [["the", "engineer"], ["QA", "engineer"], ["report", "builder"], ["software", "engineer"]]) {
      expect(kinds(`asked ${first}\n * ${second} today`), first).toEqual([]);
      expect(kinds(`asked ${first}\n${second} today`), first).toEqual([]);
    }
  });

  it("leaves generic role phrases alone", () => {
    for (const text of [
      "the engineer", "an engineer", "the engineers", "QA engineer", "software engineer", "the builder", "report builder",
      "query builder", "the tester", "audit trail builder output", "Package engineer", "orders engineering",
    ]) {
      expect(kinds(text), text).toEqual([]);
    }
  });

  it("finds the lead written as a path-like name", () => {
    for (const text of [
      `Owner: integrator (${lead}).`,
      `ask ${lead} for changes`,
      `Mounted by \`${lead}\` in registry.ts`,
      `imported by ${lead}'s direction`,
      `Approved by ${lead}.`,
      `// ${lead} ruling (final)`,
    ]) {
      expect(kinds(text), text).toEqual(["lead"]);
    }
  });

  it("leaves real paths, longer words and ordinary names alone", () => {
    for (const text of [
      `credentials=${lead}/readypackets-initial-admin.txt`,
      `path: "/drives/d${lead}:/a.bin:/content"`,
      `\`\${drive}${lead}\``,
      `rest === "${lead}"`,
      `import { appRouter } from "../trpc${lead}.js";`,
      `cat "$work${lead}.crt"`,
      `https://s3.example.test${lead}`,
      `~${lead}`,
      label("data", "engineering"),
      label("rebuilder", "x"),
      "orderBuilder, testerName, http security",
    ]) {
      expect(kinds(text), text).toEqual([]);
    }
  });

  it("finds labels in string literals, identifiers and test names, not only in comments", () => {
    for (const text of [
      `const owner = "${label("orders", "engineer")}";`,
      `const ${label("orders", "engineer")} = 1;`,
      `describe("lock order (${label("http", "security")} findings)", () => {});`,
      `it(\`asks ${lead} first\`, () => {});`,
      `{ "owner": "${label("mfa", "security", "reviewer")}" }`,
      `run: echo ${label("siem", "tester")}`,
    ]) {
      expect(scan(text), text).toHaveLength(1);
    }
  });

  it("reports each kind once per line, with the line number", () => {
    const text = ["clean", `${label("orders", "engineer")} and ${label("audit", "engineer")} (${lead})`].join("\n");
    expect(scan(text).map(({ line, kind }) => [line, kind])).toEqual([
      [2, "label"],
      [2, "lead"],
    ]);
  });
});

describe("label guard allowlist", () => {
  const files = {
    "docs/spec.md": `by ${label("orders", "engineer")}`,
    "docs/install.md": `outside \`/home\` and \`${lead}\``,
    "src/a.ts": `// ${label("audit", "builder")}\nconst x = 1; // ${lead}`,
  };

  it("parses whole-file and fragment entries, ignoring comments and blank lines", () => {
    expect(parseAllowlist("# note\n\ndocs/spec.md\ndocs/install.md :: and `/r\n")).toEqual({
      entries: [
        { path: "docs/spec.md", fragment: null, line: 3 },
        { path: "docs/install.md", fragment: "and `/r", line: 4 },
      ],
      errors: [],
    });
  });

  it("refuses an entry with an empty or whitespace-only fragment or path, which would allow every line", () => {
    for (const bad of ["src/a.ts ::", "src/a.ts :: ", "src/a.ts ::    \t", "src/a.ts::", ":: const x", "  :: const x"]) {
      expect(parseAllowlist(bad), JSON.stringify(bad)).toEqual({ entries: [], errors: ["allowlist line 1: empty path or fragment"] });
      const result = check({ files, allowlist: bad });
      expect(result.findings).toHaveLength(4);
      expect(result.unused).toEqual(["allowlist line 1: empty path or fragment"]);
    }
  });

  it("fails on every finding that is not allowed", () => {
    expect(check({ files, allowlist: "" })).toEqual({
      findings: ["docs/spec.md:1: label", "docs/install.md:1: lead", "src/a.ts:1: label", "src/a.ts:2: lead"],
      allowed: 0,
      unused: [],
    });
  });

  it("allows a whole file or only the lines containing a fragment", () => {
    const result = check({ files, allowlist: "docs/spec.md\ndocs/install.md :: outside `/home`\nsrc/a.ts :: const x" });
    expect(result).toEqual({ findings: ["src/a.ts:1: label"], allowed: 3, unused: [] });
  });

  it("fails on a fragment entry that allows nothing, but not on an unused whole-file entry for a tracked file", () => {
    const result = check({ files: { ...files, "docs/clean.md": "clean" }, allowlist: "docs/clean.md\nsrc/a.ts :: no such text\ndocs/spec.md\ndocs/install.md\nsrc/a.ts" });
    expect(result.findings).toEqual([]);
    expect(result.unused).toEqual(["allowlist line 2: src/a.ts allows nothing"]);
  });

  it("fails on a whole-file entry for a file that is not tracked, so a future file cannot be allowed in advance", () => {
    const result = check({ files, allowlist: "docs/spec.md\ndocs/future.md" });
    expect(result.unused).toEqual(["allowlist line 2: docs/future.md is not tracked"]);
  });

  it("prints a file name with a control character JSON-quoted, and reports the name as a finding", () => {
    const name = "z\n::error::injected";
    const result = check({ files: { [name]: `// ${label("orders", "engineer")}` }, allowlist: "" });
    expect(result.findings).toEqual([`"z\\n::error::injected": control character in file name`, `"z\\n::error::injected":1: label`]);
    expect(result.findings.every((line) => !line.includes("\n"))).toBe(true);
    expect(check({ files: { "tab\tname.ts": "clean" }, allowlist: "" }).findings).toEqual([`"tab\\tname.ts": control character in file name`]);
  });
});

describe("label guard object keys", () => {
  it("scans a file named __proto__ and does not treat inherited names as tracked", () => {
    const files: Record<string, string> = Object.create(null);
    files["__proto__"] = `// ${label("orders", "engineer")}`;
    expect(check({ files, allowlist: "" }).findings).toEqual(["__proto__:1: label"]);
    const result = check({ files: { "src/a.ts": "clean" }, allowlist: "constructor\ntoString" });
    expect(result.unused).toEqual(["allowlist line 1: constructor is not tracked", "allowlist line 2: toString is not tracked"]);
  });
});

describe("label guard file decoding", () => {
  const text = `// Owner: ${label("orders", "engineer")}\n`;
  it("decodes UTF-16 with a byte-order mark (both byte orders), so a label in such a file is found", () => {
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);
    for (const bytes of [le, be, Buffer.concat([be, Buffer.from([0x41])])]) {
      expect(kinds(decode(bytes) ?? "")).toEqual(["label"]);
    }
    expect(kinds(decode(Buffer.from(`\uFEFF${text}`, "utf8")) ?? "")).toEqual(["label"]);
  });

  it("treats any other file with a NUL byte as binary", () => {
    expect(decode(Buffer.concat([Buffer.from(text), Buffer.from([0])]))).toBeNull();
  });
});

describe("label guard command line", () => {
  it("exits 1 on a finding in a tracked file, says how to allow a legitimate phrase, ignores untracked and binary files, and exits 0 once allowed", () => {
    const dir = mkdtempSync(join(tmpdir(), "label-guard-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    const write = (file: string, text: string | Buffer) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    };
    const run = () => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [scriptPath, dir, join(dir, "allow.txt")], { encoding: "utf8" }) };
      } catch (error) {
        const failed = error as { status: number; stdout: string };
        return { code: failed.status, out: failed.stdout };
      }
    };
    git("init", "-q");
    write("src/a.ts", `// Owner: ${label("orders", "engineer")}\n`);
    write("bin/blob.dat", Buffer.concat([Buffer.from(`${label("orders", "engineer")}`), Buffer.from([0])]));
    write("untracked.ts", `// ${lead}\n`);
    write("allow.txt", "");
    git("add", "src/a.ts", "bin/blob.dat");
    expect(run()).toEqual({ code: 1, out: "src/a.ts:1: label\nlabel guard: 1 finding(s), 0 allowed, 0 allowlist problem(s), 0 skipped\nlabel guard: to allow a legitimate phrase, add a line \"<path> :: <text from that line>\" to allow.txt\n" });
    write("allow.txt", "src/a.ts :: // Owner:\n");
    expect(run()).toEqual({ code: 0, out: "label guard: 0 finding(s), 1 allowed, 0 allowlist problem(s), 0 skipped\n" });
    write("allow.txt", "src/a.ts :: // Owner:\nsrc/b.ts :: gone\n");
    expect(run().code).toBe(1);
    write("allow.txt", "src/a.ts :: // Owner:\n");
    write("__proto__", `// ${label("orders", "engineer")}\n`);
    git("add", "__proto__");
    expect(run()).toEqual({ code: 1, out: "__proto__:1: label\nlabel guard: 1 finding(s), 1 allowed, 0 allowlist problem(s), 0 skipped\nlabel guard: to allow a legitimate phrase, add a line \"<path> :: <text from that line>\" to allow.txt\n" });
    rmSync(dir, { recursive: true, force: true });
  });

  const repoWith = () => {
    const dir = mkdtempSync(join(tmpdir(), "label-guard-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    const run = () => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [scriptPath, dir, join(dir, "allow.txt")], { encoding: "utf8", stdio: "pipe", timeout: 20_000 }) };
      } catch (error) {
        // A blocked open (a FIFO opened without O_NONBLOCK) ends here through the timeout, with a null status.
        const failed = error as { status: number | null; stdout: string; stderr: string };
        return { code: failed.status, out: failed.stdout, err: failed.stderr };
      }
    };
    git("init", "-q");
    writeFileSync(join(dir, "allow.txt"), "");
    return { dir, git, run, done: () => rmSync(dir, { recursive: true, force: true }) };
  };
  const text = `// ${label("orders", "engineer")}\n`;

  it("skips a tracked symlink, a deleted tracked file, a directory entry and a FIFO, counts them, and still scans a normal file", () => {
    const { dir, git, run, done } = repoWith();
    writeFileSync(join(dir, "outside.txt"), text);
    symlinkSync("outside.txt", join(dir, "link.ts"));
    writeFileSync(join(dir, "gone.ts"), text);
    writeFileSync(join(dir, "pipe.ts"), "clean\n");
    writeFileSync(join(dir, "normal.ts"), text);
    git("add", "link.ts", "gone.ts", "pipe.ts", "normal.ts");
    // A submodule entry: a gitlink in the index, a directory in the working tree.
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "inner.ts"), text);
    rmSync(join(dir, "gone.ts"));
    rmSync(join(dir, "pipe.ts"));
    execFileSync("mkfifo", [join(dir, "pipe.ts")]);
    const { code, out } = run();
    expect({ code, out }).toEqual({
      code: 1,
      out:
        "normal.ts:1: label\nlabel guard: 1 finding(s), 0 allowed, 0 allowlist problem(s), 4 skipped\n" +
        'label guard: to allow a legitimate phrase, add a line "<path> :: <text from that line>" to allow.txt\n',
    });
    done();
  });

  it.skipIf(process.getuid?.() === 0)("fails closed, in one line naming the path and the error code, on a file it cannot read", () => {
    const { dir, git, run, done } = repoWith();
    writeFileSync(join(dir, "locked.ts"), "clean\n");
    git("add", "locked.ts");
    chmodSync(join(dir, "locked.ts"), 0o000);
    const result = run();
    chmodSync(join(dir, "locked.ts"), 0o644);
    expect(result.code).toBe(1);
    expect(result.out).toBe("label guard: cannot read locked.ts: EACCES\n");
    expect(result.err ?? "").toBe("");
    done();
  });
});

describe("label guard open flags (N-P46 b)", () => {
  const flags = { O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 };
  const { O_NOFOLLOW: _gone, ...withoutNoFollow } = flags;

  // Mutation caught: leaving O_NOFOLLOW out silently (\`?? 0\`) instead of refusing to load.
  it("refuses to load outside Windows when O_NOFOLLOW is missing, naming the platform", () => {
    for (const platform of ["linux", "darwin", "freebsd"]) {
      expect(() => openFlags(withoutNoFollow, platform)).toThrow(`label guard: O_NOFOLLOW is not available on ${platform}; refusing to run`);
    }
  });

  // Mutation caught: refusing on Windows too, where the flag does not exist.
  it("leaves the flag out on Windows, where it does not exist", () => {
    expect(openFlags(withoutNoFollow, "win32")).toBe(0x800);
  });

  // Mutation caught: dropping O_NOFOLLOW (or O_NONBLOCK) from the flags when they exist.
  it("opens with O_NOFOLLOW and O_NONBLOCK when they exist", () => {
    expect(openFlags(flags, "linux")).toBe(0x20800);
    expect(openFlags(flags, "win32")).toBe(0x20800);
  });

  // Mutation caught: computing the flags without the check at load (the check must run when the script loads).
  it("computes the flags through the check when the script loads", () => {
    expect(load("scripts/ci/label-guard.mjs")).toMatch(/^const OPEN_FLAGS = openFlags\(constants, process\.platform\);$/m);
  });
});

describe("label guard descriptor close (N-P46 c)", () => {
  const err = (code: string) => Object.assign(new Error(code), { code });
  /** A fake fs whose closeSync records each close of descriptor 7, then runs the override (if any). */
  const fakeFs = (over: Partial<FakeFs> = {}) => {
    const closed: number[] = [];
    const fs: FakeFs = {
      openSync: () => 7,
      fstatSync: () => ({ isFile: () => true }),
      readFileSync: () => Buffer.from("clean\n"),
      ...over,
      closeSync: () => {
        closed.push(7);
        over.closeSync?.();
      },
    };
    return { fs, closed };
  };
  const failure = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return error as Error;
    }
    throw new Error("expected a throw");
  };

  // Mutations caught: a bare closeSync in finally (a raw error escapes, not a ReadError), and a swallowed close error.
  it("reports a close error as a read error naming the path and the code", () => {
    const { fs, closed } = fakeFs({ closeSync: () => { throw err("EIO"); } });
    const error = failure(() => readTrackedFile("/x/a.ts", "a.ts", fs));
    expect(error).toBeInstanceOf(ReadError);
    expect(error.message).toBe("label guard: cannot read a.ts: EIO");
    expect(closed).toEqual([7]);
  });

  // Mutation caught: the close error replacing the read error that came first.
  it("reports the read error, not the close error, when both fail, and still closes once", () => {
    const { fs, closed } = fakeFs({ readFileSync: () => { throw err("EISDIR"); }, closeSync: () => { throw err("EIO"); } });
    expect(failure(() => readTrackedFile("/x/a.ts", "a.ts", fs)).message).toBe("label guard: cannot read a.ts: EISDIR");
    expect(closed).toEqual([7]);
  });

  // Mutation caught: a close error after a skip (not a regular file) being ignored.
  it("fails on a close error after a skipped entry too", () => {
    const { fs } = fakeFs({ fstatSync: () => ({ isFile: () => false }), closeSync: () => { throw err("EBADF"); } });
    expect(failure(() => readTrackedFile("/x/sub", "sub", fs)).message).toBe("label guard: cannot read sub: EBADF");
  });

  // Mutation caught: not closing the descriptor on the skip, read and read-error paths.
  it("closes the descriptor exactly once on the read, skip and read-error paths", () => {
    const read = fakeFs();
    expect(readTrackedFile("/x/a.ts", "a.ts", read.fs)).toEqual({ text: "clean\n", skipped: false });
    const skip = fakeFs({ fstatSync: () => ({ isFile: () => false }) });
    expect(readTrackedFile("/x/sub", "sub", skip.fs)).toEqual({ text: null, skipped: true });
    const bad = fakeFs({ readFileSync: () => { throw err("EIO"); } });
    expect(failure(() => readTrackedFile("/x/a.ts", "a.ts", bad.fs))).toBeInstanceOf(ReadError);
    expect([read.closed, skip.closed, bad.closed]).toEqual([[7], [7], [7]]);
  });

  it("does not close when the open itself fails, and skips ELOOP and ENOENT", () => {
    for (const code of ["ELOOP", "ENOENT"]) {
      const { fs, closed } = fakeFs({ openSync: () => { throw err(code); } });
      expect(readTrackedFile("/x/a.ts", "a.ts", fs)).toEqual({ text: null, skipped: true });
      expect(closed).toEqual([]);
    }
  });
});

describe("label guard wiring", () => {
  it("does not trip on its own files", () => {
    for (const file of ["scripts/ci/label-guard.mjs", "scripts/ci/label-guard.test.ts", "scripts/ci/label-guard-allow.txt"]) {
      expect(scan(load(file)), file).toEqual([]);
    }
  });

  it("runs in the ci workflow, before the install, with the default allowlist", () => {
    const ci = load(".github/workflows/ci.yml");
    expect(ci).toContain("      - name: Role labels in tracked files\n        run: node scripts/ci/label-guard.mjs\n");
    expect(ci.indexOf("node scripts/ci/label-guard.mjs")).toBeLessThan(ci.indexOf("run: pnpm install --frozen-lockfile"));
  });
});
