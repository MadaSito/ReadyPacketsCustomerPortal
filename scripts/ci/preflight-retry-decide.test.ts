import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

type Step = { number: number; name: string; conclusion: string | null };
type Job = { id: number; name: string; conclusion: string | null; run_attempt: number; steps: Step[] };
type Run = {
  id?: number;
  run_number?: number;
  workflow_id?: number;
  event?: string;
  head_branch?: string;
  run_attempt: unknown;
  name?: string;
  path?: string;
  actor?: { login: string };
  triggering_actor?: { login: string };
  repository?: { full_name: string };
  head_repository?: { full_name: string };
};
type Runs = { total_count?: number; workflow_runs?: unknown };
type Previous = { jobs?: unknown; totalCount?: unknown };
type Decide = (input: { run: Run; jobs: Job[]; logs: Record<string, string>; totalCount?: number; runs?: Runs; previous?: Previous }) => {
  mode: "failed-jobs" | "job" | null;
  rerun: number[];
  lines: string[];
};

const root = resolve(import.meta.dirname, "../..");
const scriptPath = join(root, "scripts/ci/preflight-retry-decide.mjs");
const load = (file: string) => readFileSync(join(root, file), "utf8");
type Entry = { path: string; jobs: string[] | null; preflightStep: string; alwaysRun: { exact: string[]; prefix: string } };
const { decide, hasMarker, MARKER, PREFLIGHT_STEP, ALWAYS_RUN, WORKFLOWS } = (await import(scriptPath)) as {
  decide: Decide;
  hasMarker: (text: unknown) => boolean;
  MARKER: string;
  PREFLIGHT_STEP: string;
  ALWAYS_RUN: { exact: string[]; prefix: string };
  WORKFLOWS: { "native-install": Entry; container: Entry };
};
/** Synthetic excerpt shaped like a real saved exit-75 job log (address and process ids replaced). */
const refusalLog = load("scripts/ci/fixtures/preflight-refusal-log.txt");
const withoutMarker = refusalLog.split("\n").filter((line) => !line.endsWith(MARKER)).join("\n");

const repo = { full_name: "example/portal" };
const run = (over: Partial<Run> = {}): Run => ({
  id: 7000,
  run_number: 40,
  workflow_id: 101,
  event: "pull_request",
  head_branch: "feature/x",
  run_attempt: 1,
  name: "native-install",
  path: ".github/workflows/native-install.yml",
  actor: { login: "maintainer" },
  triggering_actor: { login: "maintainer" },
  repository: repo,
  head_repository: repo,
  ...over,
});

/** An upgrade-style job: the pre-flight step is step 3, followed by the product step and the diagnostics. */
const job = (id: number, conclusions: Partial<Record<string, string | null>> = {}, over: Partial<Job> = {}): Job => {
  const names = [
    "Set up job",
    "Run actions/checkout@v7",
    PREFLIGHT_STEP,
    "Install baseline, create live state, upgrade to HEAD and run smoke checks",
    "Diagnostics (on failure)",
    "Post Run actions/checkout@v7",
    "Complete job",
  ];
  const defaults: Record<string, string> = {
    [PREFLIGHT_STEP]: "failure",
    "Install baseline, create live state, upgrade to HEAD and run smoke checks": "skipped",
  };
  const steps = names.map((name, index) => ({
    number: index + 1,
    name,
    conclusion: name in conclusions ? (conclusions[name] ?? null) : (defaults[name] ?? "success"),
  }));
  return { id, name: "upgrade from f251a10 on ubuntu-26.04 (pre-existing admin, customer and order)", conclusion: "failure", run_attempt: 1, steps, ...over };
};
const product = "Install baseline, create live state, upgrade to HEAD and run smoke checks";

/** One entry of the workflow runs list, as the API returns it, for a run. */
const listed = (one: Run, over: Partial<Run> = {}) => ({
  id: one.id,
  run_number: one.run_number,
  workflow_id: one.workflow_id,
  event: one.event,
  head_branch: one.head_branch,
  ...over,
});
/**
 * The decision with a complete job list (total_count equal to the jobs read), as the jobs API returns it, and a
 * runs list in which the run is the newest of its workflow for its event and branch.
 */
const dec: Decide = (input) =>
  decide({ totalCount: input.jobs.length, runs: { total_count: 1, workflow_runs: input.run ? [listed(input.run)] : [] }, ...input });
const logs = (...ids: number[]) => Object.fromEntries(ids.map((id) => [String(id), refusalLog]));
const productFailure = (id: number) => job(id, { [PREFLIGHT_STEP]: "success", [product]: "failure" });

describe("pre-flight retry decision (L-CI22 fixtures)", () => {
  it("re-runs a job whose pre-flight step refused with the marker in its log", () => {
    const result = dec({ run: run(), jobs: [job(11)], logs: logs(11) });
    expect(result).toMatchObject({ mode: "failed-jobs", rerun: [11] });
    expect(result.lines).toEqual([expect.stringMatching(/^job 11 \(upgrade from f251a10.*\): re-run, pre-flight refusal/)]);
  });

  it("does not re-run when the product step failed", () => {
    expect(dec({ run: run(), jobs: [productFailure(12)], logs: logs(12) })).toMatchObject({ mode: null, rerun: [] });
  });

  it("does not re-run the tests job", () => {
    const result = dec({ run: run(), jobs: [job(13, {}, { name: "tests (node + jsdom, MySQL 8.4)" })], logs: logs(13) });
    expect(result.mode).toBeNull();
    expect(result.lines[0]).toContain("tests job");
  });

  it("does not re-run when the marker is missing from the log", () => {
    const result = dec({ run: run(), jobs: [job(14)], logs: { "14": withoutMarker } });
    expect(result.mode).toBeNull();
    expect(result.lines[0]).toContain("marker missing");
  });

  it("does not re-run attempt 2 without the attempt-1 evidence, or a job from another attempt", () => {
    expect(dec({ run: run({ run_attempt: 2 }), jobs: [job(15, {}, { run_attempt: 2 })], logs: logs(15) }).mode).toBeNull();
    expect(dec({ run: run(), jobs: [job(15, {}, { run_attempt: 2 })], logs: logs(15) }).mode).toBeNull();
  });

  it("does not re-run when an earlier step failed or did not succeed", () => {
    for (const conclusion of ["failure", "cancelled", "skipped", null]) {
      const earlier = job(16, { "Run actions/checkout@v7": conclusion });
      expect(dec({ run: run(), jobs: [earlier], logs: logs(16) }).mode).toBeNull();
    }
  });

  it("does not re-run when a later product step was not skipped", () => {
    for (const conclusion of ["success", "failure", "cancelled"]) {
      expect(dec({ run: run(), jobs: [job(17, { [product]: conclusion })], logs: logs(17) }).mode).toBeNull();
    }
  });

  it("with two failed jobs and one eligible, re-runs only the eligible one, as a single job", () => {
    const result = dec({ run: run(), jobs: [productFailure(18), job(19)], logs: logs(18, 19) });
    expect(result).toMatchObject({ mode: "job", rerun: [19] });
    expect(result.lines).toEqual([
      expect.stringMatching(/^job 18 .*: not eligible, failed step/),
      expect.stringMatching(/^job 19 .*: re-run, pre-flight refusal on attempt 1 \(single job/),
    ]);
  });

  it("2 eligible and no other failure: re-runs the failed jobs, listing each", () => {
    const result = dec({ run: run(), jobs: [job(20), job(21), job(22, {}, { conclusion: "success" })], logs: logs(20, 21) });
    expect(result).toMatchObject({ mode: "failed-jobs", rerun: [20, 21] });
    expect(result.lines).toHaveLength(2);
    for (const line of result.lines) expect(line).toMatch(/: re-run, pre-flight refusal on attempt 1 \(all failed jobs eligible\)$/);
  });

  it("3 eligible and no other failure: re-runs the failed jobs", () => {
    const result = dec({ run: run(), jobs: [job(23), job(24), job(25)], logs: logs(23, 24, 25) });
    expect(result).toMatchObject({ mode: "failed-jobs", rerun: [23, 24, 25] });
    expect(result.lines).toHaveLength(3);
  });

  it("2 eligible and 1 product failure: re-runs one job only and leaves the other eligible job red", () => {
    const result = dec({ run: run(), jobs: [job(26), productFailure(27), job(28)], logs: logs(26, 27, 28) });
    expect(result).toMatchObject({ mode: "job", rerun: [26] });
    expect(result.lines[0]).toMatch(/^job 26 .*: re-run/);
    expect(result.lines[1]).toMatch(/^job 27 .*: not eligible/);
    expect(result.lines[2]).toMatch(/^job 28 .*: eligible, left red/);
  });

  it("0 eligible: nothing is re-run", () => {
    const result = dec({ run: run(), jobs: [productFailure(29), job(30)], logs: { "30": withoutMarker } });
    expect(result).toMatchObject({ mode: null, rerun: [] });
    expect(result.lines.at(-1)).toBe("run: no re-run (no eligible job)");
    expect(dec({ run: run(), jobs: [job(31, {}, { conclusion: "success" })], logs: {} }).mode).toBeNull();
  });

  it("never re-runs the failed jobs when a cancelled or timed-out job is among them", () => {
    for (const conclusion of ["cancelled", "timed_out"]) {
      const result = dec({ run: run(), jobs: [job(32), job(33, {}, { conclusion })], logs: logs(32, 33) });
      expect(result).toMatchObject({ mode: "job", rerun: [32] });
    }
  });

  it("does not re-run when the job list is longer than the page that was read", () => {
    const result = decide({ run: run(), jobs: [job(39)], logs: logs(39), totalCount: 101 });
    expect(result).toMatchObject({ mode: null, rerun: [] });
    expect(result.lines[0]).toContain("job list incomplete (1 of 101)");
  });

  it("fails closed when the job count, the attempt or the repository fields are missing or malformed", () => {
    const missingCount = decide({ run: run(), jobs: [job(40)], logs: logs(40) });
    expect(missingCount).toMatchObject({ mode: null, lines: ["run: no re-run (job count missing)"] });
    expect(decide({ run: run(), jobs: [job(40)], logs: logs(40), totalCount: "1" as unknown as number }).mode).toBeNull();
    expect(decide({ run: run(), jobs: undefined as unknown as Job[], logs: {}, totalCount: 0 }).mode).toBeNull();
    for (const attempt of [undefined, "1", 1.5, 0, null]) {
      expect(dec({ run: run({ run_attempt: attempt as unknown as number }), jobs: [job(41)], logs: logs(41) }).mode).toBeNull();
    }
    const cases: Partial<Run>[] = [
      { repository: undefined, head_repository: undefined },
      { repository: { full_name: "" }, head_repository: { full_name: "" } },
      { head_repository: undefined },
      { repository: undefined },
      { head_repository: { full_name: 5 as unknown as string } },
    ];
    for (const over of cases) {
      const result = dec({ run: { ...run(), ...over }, jobs: [job(42)], logs: logs(42) });
      expect(result.mode).toBeNull();
      expect(result.lines[0]).toMatch(/repository missing|fork/);
    }
    expect(dec({ run: undefined as unknown as Run, jobs: [job(43)], logs: logs(43) }).mode).toBeNull();
  });

  it("keeps every job on one line, so a job name cannot add a decision line", () => {
    const name = "upgrade x\nrerun=job:999\r\nrerun=failed-jobs";
    const result = dec({ run: run(), jobs: [job(44, {}, { name }), productFailure(45)], logs: logs(44, 45) });
    expect(result.lines.every((line) => !line.includes("\n") && !line.includes("\r"))).toBe(true);
    expect(result.lines.filter((line) => line.startsWith("rerun="))).toEqual([]);
    expect(result).toMatchObject({ mode: "job", rerun: [44] });
  });

  it("collapses CR and LF in every returned line, so a step name cannot add a decision line (L-CI30)", () => {
    const evil = "Build\nrerun=failed-jobs\r\nrerun=job:999";
    // A failed step with that name (not the pre-flight step), and the same text in an earlier and a later step.
    const failedStep = job(46, { [PREFLIGHT_STEP]: "success", [product]: "failure" });
    failedStep.steps = failedStep.steps.map((step) => (step.name === product ? { ...step, name: evil } : step));
    const earlier = job(47, { "Run actions/checkout@v7": "failure" });
    earlier.steps = earlier.steps.map((step) => (step.name === "Run actions/checkout@v7" ? { ...step, name: evil } : step));
    const later = job(48, { [product]: "success" });
    later.steps = later.steps.map((step) => (step.name === product ? { ...step, name: evil } : step));
    const clean = (text: string) => text.replace(/[\r\n]+/g, " ");
    for (const jobs of [[failedStep, job(49)], [earlier, job(49)], [later, job(49)], [failedStep, earlier, later]]) {
      const ids = jobs.map((one) => one.id);
      const result = dec({ run: run(), jobs, logs: logs(...ids) });
      expect(result.lines.every((line) => !/[\r\n]/.test(line))).toBe(true);
      expect(result.lines.filter((line) => line.startsWith("rerun="))).toEqual([]);
      // The decision is the same as with plain names.
      const plain = jobs.map((one) => ({ ...one, steps: one.steps.map((step) => ({ ...step, name: clean(step.name) })) }));
      const expected = dec({ run: run(), jobs: plain, logs: logs(...ids) });
      expect({ mode: result.mode, rerun: result.rerun }).toEqual({ mode: expected.mode, rerun: expected.rerun });
      expect(result.lines).toEqual(expected.lines);
    }
    expect(dec({ run: run(), jobs: [failedStep, job(49)], logs: logs(46, 49) })).toMatchObject({ mode: "job", rerun: [49] });
    expect(dec({ run: run(), jobs: [failedStep, earlier, later], logs: logs(46, 47, 48) }).mode).toBeNull();
  });

  it("skips forks and Dependabot", () => {
    const fork = run({ head_repository: { full_name: "someone/portal" } });
    expect(dec({ run: fork, jobs: [job(34)], logs: logs(34) }).mode).toBeNull();
    for (const over of [{ actor: { login: "dependabot[bot]" } }, { triggering_actor: { login: "dependabot[bot]" } }]) {
      expect(dec({ run: run(over), jobs: [job(35)], logs: logs(35) }).mode).toBeNull();
    }
  });

  it("prints the decision from the command line, and a log that was not downloaded fails closed", () => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-retry-"));
    writeFileSync(join(dir, "run.json"), JSON.stringify(run()));
    writeFileSync(join(dir, "jobs.json"), JSON.stringify({ total_count: 2, jobs: [job(36), job(37)] }));
    writeFileSync(join(dir, "runs.json"), JSON.stringify({ total_count: 1, workflow_runs: [listed(run())] }));
    mkdirSync(join(dir, "logs"));
    const cli = (withRuns = true) =>
      execFileSync(process.execPath, [scriptPath, join(dir, "run.json"), join(dir, "jobs.json"), join(dir, "logs"), ...(withRuns ? [join(dir, "runs.json")] : [])], { encoding: "utf8" })
        .trim()
        .split("\n")
        .at(-1);
    writeFileSync(join(dir, "logs", "job-36.log"), refusalLog);
    expect(cli()).toBe("rerun=job:36");
    writeFileSync(join(dir, "logs", "job-37.log"), refusalLog);
    expect(cli()).toBe("rerun=failed-jobs");
    // Without the runs file, or with a newer run in it, nothing is re-run (N-P51).
    expect(cli(false)).toBe("rerun=none");
    writeFileSync(join(dir, "runs.json"), JSON.stringify({ total_count: 2, workflow_runs: [listed(run(), { id: 7001, run_number: 41 }), listed(run())] }));
    expect(cli()).toBe("rerun=none");
    writeFileSync(join(dir, "runs.json"), JSON.stringify({ total_count: 1, workflow_runs: [listed(run())] }));
    rmSync(join(dir, "logs", "job-36.log"));
    rmSync(join(dir, "logs", "job-37.log"));
    expect(cli()).toBe("rerun=none");
  });

  it("prints rerun=none from the command line when jobs.json has no jobs array, instead of throwing (L-CI30)", () => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-retry-"));
    writeFileSync(join(dir, "run.json"), JSON.stringify(run()));
    mkdirSync(join(dir, "logs"));
    writeFileSync(join(dir, "logs", "job-50.log"), refusalLog);
    writeFileSync(join(dir, "runs.json"), JSON.stringify({ total_count: 1, workflow_runs: [listed(run())] }));
    const cli = () =>
      execFileSync(process.execPath, [scriptPath, join(dir, "run.json"), join(dir, "jobs.json"), join(dir, "logs"), join(dir, "runs.json")], { encoding: "utf8" })
        .trim()
        .split("\n");
    for (const body of [{ total_count: 1 }, { total_count: 1, jobs: { 50: job(50) } }, { total_count: 1, jobs: "x" }, null]) {
      writeFileSync(join(dir, "jobs.json"), JSON.stringify(body));
      expect(cli()).toEqual(["run: no re-run (job list missing)", "rerun=none"]);
    }
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("pre-flight retry marker in the job log", () => {
  const lines = refusalLog.split("\n");

  it("finds the marker as a whole line after the timestamp, between the refusal output and the exit 75 line", () => {
    expect(hasMarker(refusalLog)).toBe(true);
    const at = lines.findIndex((line) => line.endsWith(` ${MARKER}`));
    expect(lines[at]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z RP-PREFLIGHT-REFUSED exit=75$/);
    expect(lines[at - 1]).toContain('users:(("sshd"');
    expect(lines[at + 1]).toMatch(/Z ##\[error\]Process completed with exit code 75\.$/);
    expect(hasMarker(refusalLog.replaceAll("\n", "\r\n"))).toBe(true);
  });

  it("does not accept the marker inside a longer line", () => {
    for (const variant of [`echo ${MARKER}`, `${MARKER} `, `x${MARKER}`, `${MARKER}0`]) {
      expect(hasMarker(refusalLog.replace(` ${MARKER}\n`, ` ${variant}\n`))).toBe(false);
    }
  });

  it("needs GitHub's exit 75 line after the marker in the same step", () => {
    expect(hasMarker(refusalLog.replace("exit code 75.", "exit code 1."))).toBe(false);
    const moved = lines.filter((line) => !line.endsWith("exit code 75."));
    expect(hasMarker(moved.join("\n"))).toBe(false);
  });

  it("fails closed on a missing, empty or truncated log", () => {
    expect(hasMarker(undefined)).toBe(false);
    expect(hasMarker(null)).toBe(false);
    expect(hasMarker("")).toBe(false);
    const cut = lines.findIndex((line) => line.endsWith("exit code 75."));
    expect(hasMarker(lines.slice(0, cut + 1).join("\n"))).toBe(false);
    expect(hasMarker(lines.slice(0, -3).join("\n"))).toBe(false);
    expect(dec({ run: run(), jobs: [job(38)], logs: { "38": lines.slice(0, cut + 1).join("\n") } }).mode).toBeNull();
  });
});

describe("pre-flight retry decision on the raw log format (L-CI33)", () => {
  // Cut from a real job log as the logs endpoint returns it: byte-order mark, timestamps and colour codes kept;
  // addresses and process ids replaced.
  const raw = load("scripts/ci/fixtures/preflight-refusal-log-raw.txt");
  const lines = raw.split("\n");
  const markerAt = lines.findIndex((line) => line.endsWith(MARKER));

  it("is the raw format", () => {
    expect(raw.startsWith("\ufeff")).toBe(true);
    expect(raw).toContain("\u001b[36;1m");
    expect(markerAt).toBeGreaterThan(0);
  });

  it("finds the marker, and the job is eligible", () => {
    expect(hasMarker(raw)).toBe(true);
    expect(dec({ run: run(), jobs: [job(11)], logs: { "11": raw } })).toMatchObject({ mode: "failed-jobs", rerun: [11] });
  });

  it("does not find it with the marker line removed, or with the log cut before the exit-75 line", () => {
    for (const log of [lines.filter((_, i) => i !== markerAt).join("\n"), lines.slice(0, markerAt).join("\n")]) {
      expect(hasMarker(log)).toBe(false);
      expect(dec({ run: run(), jobs: [job(11)], logs: { "11": log } })).toMatchObject({ mode: null, rerun: [] });
    }
  });
});

describe("pre-flight retry wiring", () => {
  const workflow = load(".github/workflows/ci-preflight-retry.yml");
  const native = load(".github/workflows/native-install.yml");

  it("embeds an identical copy of the decision script", () => {
    const embedded = /^ {10}cat > decide\.mjs <<'DECIDE'\n([\s\S]*?)\n {10}DECIDE$/m.exec(workflow)?.[1];
    expect(embedded).toBeDefined();
    const dedented = embedded!.split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
    expect(`${dedented}\n`).toBe(load("scripts/ci/preflight-retry-decide.mjs"));
    // Actions would expand an expression inside the run block; the embedded script has none.
    expect(embedded).not.toContain("${{");
  });

  it("has exactly actions: write, no checkout, no actions and no secrets", () => {
    expect(/^permissions:\n {2}actions: write\n\n/m.test(workflow)).toBe(true);
    expect(workflow.match(/^\s*permissions:/gm)).toHaveLength(1);
    expect(workflow).not.toMatch(/^\s*-?\s*uses:/m);
    expect(workflow).not.toContain("secrets.");
    expect(workflow).toContain("group: preflight-retry-${{ github.event.workflow_run.id }}");
    expect(workflow).toContain(
      "(github.event.workflow_run.run_attempt == 1 || github.event.workflow_run.run_attempt == 2) &&",
    );
    expect(workflow).toContain("workflows: [native-install, container]");
    expect(workflow).toContain('"repos/$GH_REPO/actions/jobs/$id/rerun"');
    expect(workflow).toContain('"repos/$GH_REPO/actions/runs/$RUN_ID/rerun-failed-jobs"');
    expect(workflow).toContain('|| rm -f -- "logs/job-$id.log"');
    expect(workflow).toContain('gh api "repos/$GH_REPO/actions/runs/$RUN_ID" > run.json');
    expect(workflow).not.toContain("toJSON(");
    expect(workflow).toContain("rerun=$(tail -n 1 decision.txt | sed -n 's/^rerun=//p')");
    // The failed ids are read into a variable first, so a jq failure stops the step under set -e (L-CI30).
    expect(workflow).toContain(
      `ids=$(jq -r '.jobs[]? | select(.conclusion == "failure") | .id' jobs.json "\${earlier[@]}")\n          rejected=0\n          for id in $ids; do\n            [[ $id =~ ^[0-9]+$ ]] || { rejected=1; echo "a failed job id is not all digits; its log is not fetched, and nothing is re-run"; continue; }\n`,
    );
    expect(workflow).not.toMatch(/for id in \$\(/);
    // A rejected id means no re-run even if decide.mjs were to print one (LD-P28).
    expect(workflow).toContain("rerun=$(tail -n 1 decision.txt | sed -n 's/^rerun=//p')\n          [[ $rejected == 0 ]] || rerun=none\n");
  });

  it("lists exactly the workflows in the table as triggers (N-P49)", () => {
    expect(workflow).toContain("    workflows: [native-install, container]\n");
    expect(workflow.match(/^ {4}workflows:/gm)).toHaveLength(1);
    expect(Object.keys(WORKFLOWS)).toEqual(["native-install", "container"]);
    // Each key is the name of the workflow file in its entry.
    for (const [name, entry] of Object.entries(WORKFLOWS)) expect(load(entry.path)).toMatch(new RegExp(`^name: ${name}$`, "m"));
  });

  it("prints the marker only on the exit 75 branch of the port check", () => {
    const check = load("scripts/ci/runner-port-check.sh");
    expect(check.split(MARKER)).toHaveLength(2);
    expect(check).toContain(`echo '${MARKER}'\nexit 75\n`);
    expect(check.match(/^exit 75$/gm)).toHaveLength(1);
  });

  it("pins the pre-flight and always-run step names of the three native-install jobs", () => {
    const jobs = native.split(/^ {2}(?=[a-z-]+:\n {4}name:)/m).slice(1);
    expect(jobs.map((text) => text.split(":")[0])).toEqual(["self-signed", "acme", "upgrade"]);
    for (const text of jobs) {
      const steps = [...text.matchAll(/^ {6}- (?:name: (.+)|uses: (\S+))/gm)].map(([, name, uses]) => name ?? `uses ${uses}`);
      expect(steps[0]).toBe("uses actions/checkout@v7");
      expect(steps.filter((name) => name === PREFLIGHT_STEP)).toHaveLength(1);
      expect(steps.at(-1)).toBe(ALWAYS_RUN.exact[0]);
      expect(text).toMatch(/^ {6}- name: Diagnostics \(on failure\)\n {8}if: failure\(\) \|\| cancelled\(\)\n/m);
      expect(text.match(/^ {8}if:/gm)).toHaveLength(1);
      expect(text.match(/^ {6}- uses:/gm)).toHaveLength(1);
      expect(text).toMatch(new RegExp(`^ {6}- name: ${PREFLIGHT_STEP}\\n {8}run: sudo [^\\n]*native-install-prepare\\.sh`, "m"));
    }
    expect(ALWAYS_RUN).toEqual({ exact: ["Diagnostics (on failure)", "Complete job"], prefix: "Post " });
    expect(load("scripts/ci/native-install-prepare.sh")).toContain('runner-port-check.sh" 80 443 3306 5000');
  });

  it("re-runs no dependent jobs, because native-install has none, and promises no fixed job count (L-CI30)", () => {
    // GitHub's re-run endpoints also re-run the jobs that depend on a re-run job.
    expect(native).not.toMatch(/^\s*needs:/m);
    expect(workflow).toContain("      - name: Decide, and re-run refused jobs once\n");
    for (const text of [workflow, load("docs/engineering/SDLC.md")]) expect(text).not.toMatch(/exactly one job|at most one job/i);
  });
});

describe("pre-flight retry decision for the container workflow (N-P49)", () => {
  const entry = WORKFLOWS.container;
  const containerRun = (over: Partial<Run> = {}) => run({ name: "container", path: ".github/workflows/container.yml", workflow_id: 102, ...over });
  const STACK = "compose stack (build, start, verify, restart)";
  const SETUP = "Set up the stack exactly as an operator would (self-signed certificate for localhost)";
  const E2E = "End-to-end checks";
  // Cut from the real container refusal log (run 51739228519, compose stack job, attempt 1) as the logs endpoint
  // returns it: byte-order mark, timestamps and colour codes kept; addresses, process ids and paths replaced.
  const raw = load("scripts/ci/fixtures/container-preflight-refusal-log-raw.txt");
  const rawLines = raw.split("\n");

  /** The compose stack job, with the step list and numbers of that real run; the pre-flight step refused. */
  const stack = (id: number, conclusions: Partial<Record<string, string | null>> = {}, over: Partial<Job> = {}): Job => {
    const names: [number, string][] = [
      [1, "Set up job"],
      [2, "Run actions/checkout@v7"],
      [3, "Shell scripts (ShellCheck)"],
      [4, "Compose file is valid"],
      [5, entry.preflightStep],
      [6, SETUP],
      [7, E2E],
      [8, "Image contents"],
      [9, "Container logs (on failure)"],
      [10, "Remove the stack"],
      [20, "Post Run actions/checkout@v7"],
      [21, "Complete job"],
    ];
    const defaults: Record<string, string> = { [entry.preflightStep]: "failure", [SETUP]: "skipped", [E2E]: "skipped", "Image contents": "skipped" };
    const steps = names.map(([number, name]) => ({ number, name, conclusion: name in conclusions ? (conclusions[name] ?? null) : (defaults[name] ?? "success") }));
    return { id, name: STACK, conclusion: "failure", run_attempt: 1, steps, ...over };
  };
  /** A docker-install matrix job whose only real step failed. */
  const dockerInstall = (id: number, image = "debian:12", failedStep = "install-vps.sh installs Docker from the signed repository on a clean system"): Job => ({
    id,
    name: `Docker install path (${image})`,
    conclusion: "failure",
    run_attempt: 1,
    steps: [
      { number: 1, name: "Set up job", conclusion: "success" },
      { number: 2, name: "Run actions/checkout@v7", conclusion: "success" },
      { number: 3, name: failedStep, conclusion: "failure" },
      { number: 6, name: "Post Run actions/checkout@v7", conclusion: "success" },
      { number: 7, name: "Complete job", conclusion: "success" },
    ],
  });
  const e2eFailure = (id: number) => stack(id, { [entry.preflightStep]: "success", [SETUP]: "success", [E2E]: "failure" });
  const rawLogs = (...ids: number[]) => Object.fromEntries(ids.map((id) => [String(id), raw]));

  it("is the raw format, with the marker followed by exit 75 in the pre-flight step", () => {
    expect(raw.startsWith("\ufeff")).toBe(true);
    expect(raw).toContain("\u001b[36;1m");
    expect(raw).toContain("Complete job name: compose stack (build, start, verify, restart)\n");
    expect(raw).toContain("##[group]Run sudo bash scripts/ci/runner-port-check.sh 80 443\n");
    expect(hasMarker(raw)).toBe(true);
    // No address, process id of the runner or random runner path is left in the fixture.
    expect(raw).not.toMatch(/\b\d+\.\d+\.\d+\.\d+\b|\/home\/runner|_temp\/[0-9a-f-]{8,}/);
  });

  it("re-runs the compose stack job on a refusal, with the always-run steps of container", () => {
    const result = dec({ run: containerRun(), jobs: [stack(51)], logs: rawLogs(51) });
    expect(result).toMatchObject({ mode: "failed-jobs", rerun: [51] });
    expect(result.lines).toEqual([`job 51 (${STACK}): re-run, pre-flight refusal on attempt 1 (all failed jobs eligible)`]);
  });

  it("does not re-run an end-to-end failure of the compose stack job", () => {
    const result = dec({ run: containerRun(), jobs: [e2eFailure(52)], logs: rawLogs(52) });
    expect(result).toMatchObject({ mode: null, rerun: [] });
    expect(result.lines[0]).toContain(`failed step "${E2E}" is not the pre-flight step`);
  });

  it("never re-runs a docker-install matrix job, even with the pre-flight step's name and the marker", () => {
    for (const job of [dockerInstall(53), dockerInstall(54, "ubuntu:24.04", entry.preflightStep)]) {
      const result = dec({ run: containerRun(), jobs: [job], logs: rawLogs(job.id) });
      expect(result).toMatchObject({ mode: null, rerun: [] });
      expect(result.lines[0]).toContain("not a job this workflow re-runs");
    }
  });

  it("with a docker-install failure next to a refusal, re-runs the compose stack job only, as a single job", () => {
    const result = dec({ run: containerRun(), jobs: [stack(55), dockerInstall(56)], logs: rawLogs(55, 56) });
    expect(result).toMatchObject({ mode: "job", rerun: [55] });
    expect(result.lines[1]).toMatch(/^job 56 \(Docker install path \(debian:12\)\): not eligible, not a job this workflow re-runs$/);
  });

  it("uses each workflow's own pre-flight step and always-run steps, never the other's", () => {
    // native-install's pre-flight step name in a container job, and the reverse: not the pre-flight step.
    const swapped = stack(57);
    swapped.steps = swapped.steps.map((step) => (step.name === entry.preflightStep ? { ...step, name: PREFLIGHT_STEP } : step));
    expect(dec({ run: containerRun(), jobs: [swapped], logs: rawLogs(57) }).mode).toBeNull();
    const nativeJob = job(58);
    nativeJob.steps = nativeJob.steps.map((step) => (step.name === PREFLIGHT_STEP ? { ...step, name: entry.preflightStep } : step));
    expect(dec({ run: run(), jobs: [nativeJob], logs: logs(58) }).mode).toBeNull();
    // "Remove the stack" ran after the refusal: allowed in container, not in native-install.
    const removeInNative = job(59);
    removeInNative.steps.splice(5, 0, { number: 99, name: "Remove the stack", conclusion: "success" });
    removeInNative.steps.sort((a, b) => a.number - b.number);
    expect(dec({ run: run(), jobs: [removeInNative], logs: logs(59) })).toMatchObject({ mode: null });
    // native-install's "Diagnostics (on failure)" after the refusal in a container job: not skipped, not eligible.
    const diagnostics = stack(60);
    diagnostics.steps.push({ number: 11, name: "Diagnostics (on failure)", conclusion: "success" });
    expect(dec({ run: containerRun(), jobs: [diagnostics], logs: rawLogs(60) }).mode).toBeNull();
    // A later product step that ran is not eligible in container either.
    for (const conclusion of ["success", "failure", "cancelled"]) {
      expect(dec({ run: containerRun(), jobs: [stack(61, { [SETUP]: conclusion })], logs: rawLogs(61) }).mode).toBeNull();
    }
  });

  it("does not re-run a workflow that is not in the table, or a run from another workflow file", () => {
    for (const name of ["ci", "security", "Container", "container ", "constructor", "__proto__", "toString", undefined, 5]) {
      const result = dec({ run: containerRun({ name: name as unknown as string }), jobs: [stack(62)], logs: rawLogs(62) });
      expect(result).toMatchObject({ mode: null, rerun: [] });
      expect(result.lines[0]).toMatch(/^run: no re-run \(workflow .* is not in the table\)$/);
    }
    for (const path of [".github/workflows/native-install.yml", ".github/workflows/container.yaml", ".github/workflows/other.yml", undefined]) {
      const result = dec({ run: containerRun({ path }), jobs: [stack(63)], logs: rawLogs(63) });
      expect(result).toMatchObject({ mode: null, rerun: [] });
      expect(result.lines[0]).toMatch(/^run: no re-run \(workflow file .* is not \.github\/workflows\/container\.yml\)$/);
    }
    // A path with an "@" suffix is not the table's file, deliberately (LD-P25): a pull request could add a file
    // named like the table path followed by "@", with the same workflow name, so the compare stays exact.
    for (const [over, ids] of [
      [containerRun({ path: ".github/workflows/container.yml@main" }), [stack(63)]],
      [containerRun({ path: ".github/workflows/container.yml@refs/heads/main" }), [stack(63)]],
      [run({ path: ".github/workflows/native-install.yml@main" }), [job(63)]],
    ] as [Run, Job[]][]) {
      const result = dec({ run: over, jobs: ids, logs: { "63": ids[0]!.name.startsWith("compose") ? raw : refusalLog } });
      expect(result).toMatchObject({ mode: null, rerun: [] });
      expect(result.lines[0]).toMatch(/^run: no re-run \(workflow file ".*@.*" is not \.github\/workflows\/(container|native-install)\.yml\)$/);
    }
    // native-install's name with container's file, and the reverse.
    expect(dec({ run: run({ path: ".github/workflows/container.yml" }), jobs: [job(64)], logs: logs(64) }).mode).toBeNull();
  });

  it("keeps the eligibility rules of native-install for container: attempt, fork, Dependabot, marker, earlier steps", () => {
    expect(dec({ run: containerRun({ run_attempt: 2 }), jobs: [stack(65)], logs: rawLogs(65) }).mode).toBeNull();
    expect(dec({ run: containerRun(), jobs: [stack(65, {}, { run_attempt: 2 })], logs: rawLogs(65) }).mode).toBeNull();
    expect(dec({ run: containerRun({ head_repository: { full_name: "someone/portal" } }), jobs: [stack(65)], logs: rawLogs(65) }).mode).toBeNull();
    expect(dec({ run: containerRun({ triggering_actor: { login: "dependabot[bot]" } }), jobs: [stack(65)], logs: rawLogs(65) }).mode).toBeNull();
    const markerAt = rawLines.findIndex((line) => line.endsWith(MARKER));
    for (const log of [rawLines.filter((_, i) => i !== markerAt).join("\n"), rawLines.slice(0, markerAt + 2).join("\n"), ""]) {
      expect(dec({ run: containerRun(), jobs: [stack(65)], logs: { "65": log } }).mode).toBeNull();
    }
    expect(dec({ run: containerRun(), jobs: [stack(65)], logs: {} }).mode).toBeNull();
    for (const conclusion of ["failure", "cancelled", "skipped", null]) {
      expect(dec({ run: containerRun(), jobs: [stack(65, { "Compose file is valid": conclusion })], logs: rawLogs(65) }).mode).toBeNull();
    }
    expect(dec({ run: containerRun(), jobs: [stack(65), stack(66, {}, { conclusion: "cancelled" })], logs: rawLogs(65, 66) })).toMatchObject({ mode: "job", rerun: [65] });
  });
});

describe("container workflow wiring (N-P49)", () => {
  const container = load(".github/workflows/container.yml");
  const entry = WORKFLOWS.container;
  const jobsOf = (text: string) => text.split(/^ {2}(?=[a-z-]+:\n {4}name:)/m).slice(1);
  const stepsOf = (text: string) => [...text.matchAll(/^ {6}- (?:name: (.+)|uses: (\S+))/gm)].map(([, name, uses]) => name ?? `uses ${uses}`);

  it("pins the jobs, the pre-flight step and the always-run steps of container.yml", () => {
    const [stackJob = "", dockerJob = "", ...rest] = jobsOf(container);
    expect(rest).toEqual([]);
    expect(stackJob.split(":")[0]).toBe("stack");
    expect(dockerJob.split(":")[0]).toBe("docker-install");
    expect(stackJob).toContain(`    name: ${entry.jobs![0]}\n`);
    expect(entry.jobs).toEqual(["compose stack (build, start, verify, restart)"]);
    const steps = stepsOf(stackJob);
    expect(steps).toEqual([
      "uses actions/checkout@v7",
      "Shell scripts (ShellCheck)",
      "Compose file is valid",
      entry.preflightStep,
      "Set up the stack exactly as an operator would (self-signed certificate for localhost)",
      "End-to-end checks",
      "Image contents",
      "Container logs (on failure)",
      "Remove the stack",
    ]);
    // After the pre-flight step, only the table's always-run steps have a condition, and every step that has one is in it.
    expect([...stackJob.matchAll(/^ {6}- name: (.+)\n {8}if: (.+)$/gm)].map(([, name, cond]) => `${name} | ${cond}`)).toEqual([
      "Container logs (on failure) | failure()",
      "Remove the stack | always()",
    ]);
    expect(stackJob.match(/^ {8}if:/gm)).toHaveLength(2);
    expect(entry.alwaysRun).toEqual({ exact: ["Container logs (on failure)", "Remove the stack", "Complete job"], prefix: "Post " });
    expect(stackJob).toMatch(new RegExp(`^ {6}- name: ${entry.preflightStep}\\n {8}run: sudo bash scripts/ci/runner-port-check\\.sh 80 443\\n`, "m"));
    // The matrix jobs have no pre-flight step, so nothing in them can look like a refusal of the runner.
    expect(stepsOf(dockerJob)).not.toContain(entry.preflightStep);
    expect(dockerJob).not.toContain("runner-port-check");
    expect(dockerJob).toContain("    name: Docker install path (${{ matrix.image }})\n");
  });

  it("re-runs no dependent jobs, because container has none", () => {
    expect(container).not.toMatch(/^\s*needs:/m);
  });
});

describe("pre-flight retry: only the newest run of the workflow for its branch (N-P51)", () => {
  const one = run();
  const runsOf = (...entries: unknown[]) => ({ total_count: entries.length, workflow_runs: entries });
  const decideWith = (runs: Runs | undefined, over: Partial<Run> = {}) => decide({ run: run(over), jobs: [job(80)], logs: logs(80), totalCount: 1, runs });
  const containerOne = run({ name: "container", path: ".github/workflows/container.yml", workflow_id: 102 });

  it("re-runs when the run is the newest for its branch, whatever else is in the list", () => {
    const list = runsOf(
      listed(one, { id: 7005, run_number: 45, head_branch: "main", event: "push" }),
      listed(one, { id: 7004, run_number: 44, head_branch: "feature/x-2" }),
      listed(one, { id: 7003, run_number: 43, head_branch: "feature/y" }),
      listed(one),
      listed(one, { id: 6990, run_number: 39 }),
    );
    expect(decideWith(list)).toMatchObject({ mode: "failed-jobs", rerun: [80] });
  });

  it("does not re-run when a newer run of the workflow exists for the same branch, from any event", () => {
    for (const newer of [
      listed(one, { id: 7001, run_number: 41 }),
      listed(one, { id: 6000, run_number: 99 }),
      listed(one, { id: 7002, run_number: 42, event: "push" }),
      listed(one, { id: 7003, run_number: 43, event: "workflow_dispatch" }),
    ]) {
      const result = decideWith(runsOf(newer, listed(one)));
      expect(result).toMatchObject({ mode: null, rerun: [] });
      expect(result.lines).toEqual([`run: no re-run (newer run ${newer.id} (number ${newer.run_number}) of this workflow for the same branch)`]);
    }
    // The same for container: a newer compose run on the branch means the refused run is not re-run.
    const result = decide({ run: containerOne, jobs: [job(81)], logs: logs(81), totalCount: 1, runs: runsOf(listed(containerOne, { id: 7002, run_number: 42 }), listed(containerOne)) });
    expect(result.mode).toBeNull();
  });

  it("fails closed when the list is missing or malformed, or the run is not on it exactly once", () => {
    const cases: [Runs | undefined, RegExp][] = [
      [undefined, /list of newer runs missing/],
      [{ total_count: 0 }, /list of newer runs missing/],
      [{ workflow_runs: "x" }, /list of newer runs missing/],
      [runsOf(), /run not found once/],
      [runsOf(listed(one, { id: 6990, run_number: 39 })), /run not found once/],
      [runsOf(listed(one), listed(one)), /run not found once/],
      [runsOf(listed(one, { run_number: 41 })), /run not found once/],
      [runsOf(listed(one), listed(one, { id: 7009 })), /two runs with the same number/],
      [runsOf(listed(one), null), /malformed/],
      [runsOf(listed(one), listed(one, { id: 7001, run_number: "41" as unknown as number })), /malformed/],
      [runsOf(listed(one), listed(one, { id: 7001, run_number: 41, head_branch: undefined })), /malformed/],
      [runsOf(listed(one), listed(one, { id: 7001, run_number: 41, workflow_id: 0 })), /malformed/],
      [runsOf(listed(one), listed(one, { id: 7001, run_number: 41, workflow_id: 102 })), /another workflow/],
    ];
    for (const [runs, why] of cases) {
      const result = decideWith(runs);
      expect(result).toMatchObject({ mode: null, rerun: [] });
      expect(result.lines[0]).toMatch(why);
    }
  });

  it("fails closed when the run's own id, number, workflow or branch is missing", () => {
    for (const over of [{ id: undefined }, { run_number: 0 }, { workflow_id: "101" as unknown as number }, { head_branch: "" }, { head_branch: undefined }, { id: 1.5 }]) {
      const result = decideWith(runsOf(listed(one)), over);
      expect(result).toMatchObject({ mode: null, rerun: [] });
      expect(result.lines[0]).toBe("run: no re-run (run id, number, workflow or branch missing)");
    }
  });

  it("compares branch names as data: a name that looks like a pattern or carries a newline matches only itself", () => {
    for (const branch of ["feature/*", ".*", "a\nrerun=failed-jobs", "$(id)"]) {
      const mine = run({ head_branch: branch });
      const result = decide({ run: mine, jobs: [job(82)], logs: logs(82), totalCount: 1, runs: runsOf(listed(mine, { id: 7001, run_number: 41, head_branch: "feature/x" }), listed(mine)) });
      expect(result).toMatchObject({ mode: "failed-jobs", rerun: [82] });
      const stale = decide({ run: mine, jobs: [job(82)], logs: logs(82), totalCount: 1, runs: runsOf(listed(mine, { id: 7001, run_number: 41 }), listed(mine)) });
      expect(stale.mode).toBeNull();
      expect(stale.lines.every((line) => !/[\r\n]/.test(line))).toBe(true);
    }
  });

  it("reads the list with the numeric workflow id only, and passes it to the decision", () => {
    const workflow = load(".github/workflows/ci-preflight-retry.yml");
    expect(workflow).toContain(
      "          wid=$(jq -r '.workflow_id' run.json)\n" +
        "          [[ $wid =~ ^[0-9]+$ ]] || { echo \"unexpected workflow id\" >&2; exit 1; }\n" +
        '          gh api "repos/$GH_REPO/actions/workflows/$wid/runs?per_page=100" > runs.json\n',
    );
    expect(workflow).toContain('          node decide.mjs run.json jobs.json logs runs.json "${earlier[@]}" | tee decision.txt\n');
    // No branch name or other run field is used by the shell of the step (the embedded script reads them as data).
    const shell = workflow.replace(/^ {10}cat > decide\.mjs <<'DECIDE'\n[\s\S]*?\n {10}DECIDE$/m, "");
    expect(shell).not.toContain("DECIDE");
    expect(shell).not.toMatch(/head_branch|head_sha|\.event\b(?!\.workflow_run\.(id|conclusion|run_attempt|head_repository\.full_name|actor\.login|triggering_actor\.login)\b)/);
  });
});

describe("pre-flight retry: a second and last re-run after attempt 2 (N-P50)", () => {
  const name = (id: number) => `upgrade cell ${id}`;
  /** A refused job of attempt 1, and the job of the same name in attempt 2 (id + 100). */
  const first = (id: number, over: Partial<Job> = {}) => job(id, {}, { name: name(id), ...over });
  const second = (id: number, over: Partial<Job> = {}) => job(id + 100, {}, { name: name(id), run_attempt: 2, ...over });
  const previousOf = (...jobs: Job[]) => ({ jobs, totalCount: jobs.length });
  const two = (over: Partial<Run> = {}) => run({ run_attempt: 2, ...over });

  it("re-runs the failed jobs when each was refused on attempt 2 and its namesake on attempt 1, and says so", () => {
    const result = dec({ run: two(), jobs: [second(1), second(2)], logs: logs(1, 2, 101, 102), previous: previousOf(first(1), first(2)) });
    expect(result).toMatchObject({ mode: "failed-jobs", rerun: [101, 102] });
    expect(result.lines).toEqual([
      `job 101 (${name(1)}): re-run, pre-flight refusal on attempt 2 and on attempt 1 (job 1), the second and last automatic re-run`,
      `job 102 (${name(2)}): re-run, pre-flight refusal on attempt 2 and on attempt 1 (job 2), the second and last automatic re-run`,
      "run: acting on attempt 2, re-run of the failed jobs, the second and last automatic re-run",
    ]);
    // A job that passed on attempt 1 and is copied into attempt 2 as a success does not count.
    const passed = job(3, { [PREFLIGHT_STEP]: "success", [product]: "success" }, { name: name(3), conclusion: "success" });
    const copied = { ...passed, id: 103, run_attempt: 2 };
    expect(dec({ run: two(), jobs: [second(1), copied], logs: logs(1, 101), previous: previousOf(first(1), passed) }).mode).toBe("failed-jobs");
  });

  it.each([
    ["3", 3],
    ["4", 4],
    ["0", 0],
    ["a non-integer", 1.5],
    ["a string", "2"],
    ["null", null],
    ["missing", undefined],
  ])("never re-runs on attempt %s, even with full evidence of refusals", (_label, attempt) => {
    const result = dec({ run: run({ run_attempt: attempt }), jobs: [second(1, { run_attempt: attempt as number })], logs: logs(1, 101), previous: previousOf(first(1)) });
    expect(result).toEqual({ mode: null, rerun: [], lines: [`run: no re-run (attempt ${String(attempt)})`] });
  });

  it("does not re-run when another job failed on attempt 2 for any other reason, and never as a single job", () => {
    for (const other of [
      job(102, { [PREFLIGHT_STEP]: "success", [product]: "failure" }, { name: name(2), run_attempt: 2 }),
      second(2, { conclusion: "cancelled" }),
      second(2, { conclusion: "timed_out" }),
    ]) {
      const result = dec({ run: two(), jobs: [second(1), other], logs: logs(1, 2, 101, 102), previous: previousOf(first(1), first(2)) });
      expect(result).toMatchObject({ mode: null, rerun: [] });
      expect(result.lines.at(-1)).toBe("run: no re-run on attempt 2 (every failed job must be a refusal on both attempts)");
    }
    // The marker missing from the attempt-2 log.
    const noMarker = dec({ run: two(), jobs: [second(1)], logs: { ...logs(1), "101": withoutMarker }, previous: previousOf(first(1)) });
    expect(noMarker.mode).toBeNull();
  });

  it("does not re-run when the job of the same name was not a refusal on attempt 1", () => {
    for (const before of [
      job(1, { [PREFLIGHT_STEP]: "success", [product]: "failure" }, { name: name(1) }),
      first(1, { run_attempt: 2 }),
      first(1, { conclusion: "cancelled" }),
    ]) {
      const result = dec({ run: two(), jobs: [second(1)], logs: logs(1, 101), previous: previousOf(before) });
      expect(result.mode).toBeNull();
      expect(result.lines[0]).toContain("attempt-1 job 1 was not a refusal");
    }
    // Its attempt-1 log missing, or without the marker.
    expect(dec({ run: two(), jobs: [second(1)], logs: logs(101), previous: previousOf(first(1)) }).mode).toBeNull();
    expect(dec({ run: two(), jobs: [second(1)], logs: { ...logs(101), "1": withoutMarker }, previous: previousOf(first(1)) }).mode).toBeNull();
  });

  it("fails closed on any gap in the attempt-1 evidence", () => {
    const base = { run: two(), jobs: [second(1)], logs: logs(1, 101) };
    expect(dec({ ...base }).lines).toEqual(["run: no re-run on attempt 2 (attempt-1 job list missing)"]);
    expect(dec({ ...base, previous: { jobs: null, totalCount: 1 } }).mode).toBeNull();
    expect(dec({ ...base, previous: { jobs: [first(1)] } }).mode).toBeNull();
    expect(dec({ ...base, previous: { jobs: [first(1)], totalCount: 2 } }).lines).toEqual([
      "run: no re-run on attempt 2 (attempt-1 job list incomplete (1 of 2))",
    ]);
    // No job of that name in attempt 1, or two of them; or two of that name in attempt 2.
    expect(dec({ ...base, previous: previousOf(first(9)) }).lines[0]).toContain("0 jobs of this name in attempt 1");
    expect(dec({ ...base, previous: previousOf(first(1), job(5, {}, { name: name(1) })) }).lines[0]).toContain("2 jobs of this name in attempt 1");
    const twin = second(1, { id: 150 });
    expect(dec({ run: two(), jobs: [second(1), twin], logs: logs(1, 101, 150), previous: previousOf(first(1)) }).mode).toBeNull();
  });

  it("applies the newest-run check again on attempt 2", () => {
    const one = two();
    const result = decide({
      run: one,
      jobs: [second(1)],
      logs: logs(1, 101),
      totalCount: 1,
      previous: previousOf(first(1)),
      runs: { total_count: 2, workflow_runs: [listed(one, { id: 7001, run_number: 41 }), listed(one)] },
    });
    expect(result).toEqual({ mode: null, rerun: [], lines: ["run: no re-run (newer run 7001 (number 41) of this workflow for the same branch)"] });
  });

  it("reads the jobs of attempt 1 as a fifth argument on the command line, and without it re-runs nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-retry-"));
    writeFileSync(join(dir, "run.json"), JSON.stringify(two()));
    writeFileSync(join(dir, "jobs.json"), JSON.stringify({ total_count: 1, jobs: [second(1)] }));
    writeFileSync(join(dir, "jobs-attempt-1.json"), JSON.stringify({ total_count: 1, jobs: [first(1)] }));
    writeFileSync(join(dir, "runs.json"), JSON.stringify({ total_count: 1, workflow_runs: [listed(two())] }));
    mkdirSync(join(dir, "logs"));
    writeFileSync(join(dir, "logs", "job-101.log"), refusalLog);
    writeFileSync(join(dir, "logs", "job-1.log"), refusalLog);
    const cli = (...extra: string[]) =>
      execFileSync(process.execPath, [scriptPath, join(dir, "run.json"), join(dir, "jobs.json"), join(dir, "logs"), join(dir, "runs.json"), ...extra], { encoding: "utf8" })
        .trim()
        .split("\n")
        .at(-1);
    expect(cli(join(dir, "jobs-attempt-1.json"))).toBe("rerun=failed-jobs");
    expect(cli()).toBe("rerun=none");
    rmSync(join(dir, "logs", "job-1.log"));
    expect(cli(join(dir, "jobs-attempt-1.json"))).toBe("rerun=none");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("pre-flight retry: a failed job id that is not a number (LD-P28)", () => {
  const bad = (id: unknown) => ({ ...job(1), id }) as unknown as Job;

  it.each([["a string of digits", "12"], ["a path", "../x"], ["a fraction", 1.5], ["zero", 0], ["a negative number", -3], ["null", null]])(
    "means no re-run for the run on attempt 1 when one failed job's id is %s, even next to an eligible job",
    (_label, id) => {
      const result = dec({ run: run(), jobs: [job(15), bad(id)], logs: logs(15) });
      expect(result).toEqual({ mode: null, rerun: [], lines: ["run: no re-run (a failed job id is not a number)"] });
      expect(result.lines.join("\n")).not.toContain("../x");
    },
  );

  it("means no re-run on attempt 2 when a failed job id of either attempt is not a number", () => {
    const first = job(1, {}, { name: "cell" });
    const second = job(101, {}, { name: "cell", run_attempt: 2 });
    const previous = (...jobs: Job[]) => ({ jobs, totalCount: jobs.length });
    const ok = dec({ run: run({ run_attempt: 2 }), jobs: [second], logs: logs(1, 101), previous: previous(first) });
    expect(ok.mode).toBe("failed-jobs");
    const badNow = dec({ run: run({ run_attempt: 2 }), jobs: [second, { ...bad("x"), run_attempt: 2 }], logs: logs(1, 101), previous: previous(first) });
    expect(badNow.lines).toEqual(["run: no re-run (a failed job id is not a number)"]);
    const badBefore = dec({ run: run({ run_attempt: 2 }), jobs: [second], logs: logs(1, 101), previous: previous(first, { ...bad("x"), name: "other" }) });
    expect(badBefore.lines).toEqual(["run: no re-run on attempt 2 (a failed job id of attempt 1 is not a number)"]);
  });

  it("reads no log file for such an id on the command line, and prints rerun=none", () => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-retry-"));
    writeFileSync(join(dir, "run.json"), JSON.stringify(run()));
    writeFileSync(join(dir, "jobs.json"), JSON.stringify({ total_count: 2, jobs: [job(36), bad("../secret")] }));
    writeFileSync(join(dir, "runs.json"), JSON.stringify({ total_count: 1, workflow_runs: [listed(run())] }));
    mkdirSync(join(dir, "logs"));
    writeFileSync(join(dir, "logs", "job-36.log"), refusalLog);
    // A directory where that id would point: reading it would throw (EISDIR), so the test sees any attempt.
    mkdirSync(join(dir, "logs", "job-..", "secret.log"), { recursive: true });
    const out = execFileSync(process.execPath, [scriptPath, join(dir, "run.json"), join(dir, "jobs.json"), join(dir, "logs"), join(dir, "runs.json")], { encoding: "utf8" });
    expect(out.trim().split("\n")).toEqual(["run: no re-run (a failed job id is not a number)", "rerun=none"]);
    rmSync(dir, { recursive: true, force: true });
  });
});
