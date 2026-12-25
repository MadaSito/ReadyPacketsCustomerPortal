import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

type Offline = (input: { inputs: string; runId: string; repo: string; workflowText: string }) => {
  dir: string;
  gh: string;
  status: number | null;
  stdout: string;
  stderr: string;
  summary: string;
  calls: string[];
  decision: string;
};

const root = resolve(import.meta.dirname, "../..");
const load = (file: string) => readFileSync(join(root, file), "utf8");
const { offlineRun, extractRunBlock, STUB, WORKFLOW, STEP_NAME } = (await import(join(root, "scripts/ci/preflight-retry-offline.mjs"))) as {
  offlineRun: Offline;
  extractRunBlock: (text: string, step?: string) => string;
  STUB: string;
  WORKFLOW: string;
  STEP_NAME: string;
};
const { PREFLIGHT_STEP, MARKER } = (await import(join(root, "scripts/ci/preflight-retry-decide.mjs"))) as {
  PREFLIGHT_STEP: string;
  MARKER: string;
};
const workflow = load(WORKFLOW);
const rawLog = load("scripts/ci/fixtures/preflight-refusal-log-raw.txt");
const REPO = "example/portal";

/** The log fetch line, as it must appear in the workflow step. */
const FETCH =
  'gh api --allow-escape-sequences "repos/$GH_REPO/actions/jobs/$id/logs" > "logs/job-$id.log" || rm -f -- "logs/job-$id.log"';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type ListedRun = { id: number; run_number: number; workflow_id: number; event: string; head_branch: string };
/** The workflow runs list: the run itself, and with newer = true a newer run on the same branch before it. */
function runsList(run: ListedRun, newer = false) {
  const self = { id: run.id, run_number: run.run_number, workflow_id: run.workflow_id, event: run.event, head_branch: run.head_branch };
  const list = newer ? [{ ...self, id: run.id + 1, run_number: run.run_number + 1 }, self] : [self];
  return { total_count: list.length, workflow_runs: list };
}

type FailedJob = { id: number; preflight: "failure" | "success"; log?: string };
/** Inputs as they would be fetched by hand: run.json, jobs.json and one raw log per failed job. */
function inputs(failed: FailedJob[], newer = false) {
  const dir = mkdtempSync(join(tmpdir(), "offline-inputs-"));
  dirs.push(dir);
  const repo = { full_name: REPO };
  const run = { id: 7, run_number: 40, workflow_id: 101, event: "pull_request", head_branch: "feature/x", run_attempt: 1, name: "native-install", path: ".github/workflows/native-install.yml", actor: { login: "maintainer" }, triggering_actor: { login: "maintainer" }, repository: repo, head_repository: repo };
  const jobs = failed.map(({ id, preflight }) => ({
    id,
    name: `upgrade ${id}`,
    conclusion: "failure",
    run_attempt: 1,
    steps: ["Set up job", "Run actions/checkout@v7", PREFLIGHT_STEP, "Install and verify", "Complete job"].map((name, i) => ({
      number: i + 1,
      name,
      conclusion: name === PREFLIGHT_STEP ? preflight : name === "Install and verify" ? (preflight === "failure" ? "skipped" : "failure") : "success",
    })),
  }));
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  writeFileSync(join(dir, "jobs.json"), JSON.stringify({ total_count: jobs.length, jobs }));
  writeFileSync(join(dir, "runs.json"), JSON.stringify(runsList(run, newer)));
  for (const { id, log } of failed) if (log !== undefined) writeFileSync(join(dir, `job-${id}.log`), log);
  return dir;
}

/**
 * Inputs for a run on attempt 2: jobs.json is attempt 1 and jobs-attempt-2.json attempt 2. Each job of attempt 1 has
 * a job of the same name in attempt 2 with id + 100; `again` says how each one failed on attempt 2.
 */
function secondInputs(failed: (FailedJob & { again: "failure" | "success" })[], attempt = 2) {
  const dir = inputs(failed);
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
  const run = read("run.json");
  writeFileSync(join(dir, "run.json"), JSON.stringify({ ...run, run_attempt: attempt }));
  const first = read("jobs.json").jobs as ApiJob[];
  const second = first.map((one, i) => {
    const again = failed[i]!.again;
    return {
      ...one,
      id: one.id + 100,
      run_attempt: 2,
      steps: one.steps.map((step) => ({
        ...step,
        conclusion: step.name === PREFLIGHT_STEP ? again : step.name === "Install and verify" ? (again === "failure" ? "skipped" : "failure") : step.conclusion,
      })),
    };
  });
  writeFileSync(join(dir, "jobs-attempt-2.json"), JSON.stringify({ total_count: second.length, jobs: second }));
  for (const [i, one] of second.entries()) writeFileSync(join(dir, `job-${one.id}.log`), failed[i]!.again === "failure" ? rawLog : "plain\n");
  return dir;
}

const containerLog = load("scripts/ci/fixtures/container-preflight-refusal-log-raw.txt");
type ApiJob = { id: number; name: string; conclusion: string; run_attempt: number; steps: { number: number; name: string; conclusion: string }[] };
/** The compose stack job of container.yml: refused at the pre-flight step, or failed in the end-to-end checks. */
function stackJob(id: number, how: "refusal" | "end-to-end"): ApiJob {
  const refused = how === "refusal";
  const names: [number, string, string][] = [
    [1, "Set up job", "success"],
    [2, "Run actions/checkout@v7", "success"],
    [3, "Shell scripts (ShellCheck)", "success"],
    [4, "Compose file is valid", "success"],
    [5, "Ports 80 and 443 are free on the runner", refused ? "failure" : "success"],
    [6, "Set up the stack exactly as an operator would (self-signed certificate for localhost)", refused ? "skipped" : "success"],
    [7, "End-to-end checks", refused ? "skipped" : "failure"],
    [8, "Image contents", "skipped"],
    [9, "Container logs (on failure)", "success"],
    [10, "Remove the stack", "success"],
    [20, "Post Run actions/checkout@v7", "success"],
    [21, "Complete job", "success"],
  ];
  const steps = names.map(([number, name, conclusion]) => ({ number, name, conclusion }));
  return { id, name: "compose stack (build, start, verify, restart)", conclusion: "failure", run_attempt: 1, steps };
}
function dockerInstallJob(id: number): ApiJob {
  const steps = [
    [1, "Set up job", "success"],
    [2, "Run actions/checkout@v7", "success"],
    [3, "install-vps.sh installs Docker from the signed repository on a clean system", "failure"],
    [6, "Post Run actions/checkout@v7", "success"],
    [7, "Complete job", "success"],
  ].map(([number, name, conclusion]) => ({ number: number as number, name: name as string, conclusion: conclusion as string }));
  return { id, name: "Docker install path (debian:12)", conclusion: "failure", run_attempt: 1, steps };
}
/** Inputs for a container run, as they would be fetched by hand. */
function containerInputs(jobs: ApiJob[], logsById: Record<number, string>) {
  const dir = mkdtempSync(join(tmpdir(), "offline-inputs-"));
  dirs.push(dir);
  const repo = { full_name: REPO };
  const run = { id: 7, run_number: 40, workflow_id: 102, event: "pull_request", head_branch: "feature/x", run_attempt: 1, name: "container", path: ".github/workflows/container.yml", actor: { login: "maintainer" }, triggering_actor: { login: "maintainer" }, repository: repo, head_repository: repo };
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  writeFileSync(join(dir, "jobs.json"), JSON.stringify({ total_count: jobs.length, jobs }));
  writeFileSync(join(dir, "runs.json"), JSON.stringify(runsList(run)));
  for (const [id, log] of Object.entries(logsById)) writeFileSync(join(dir, `job-${id}.log`), log);
  return dir;
}

const offline = (dir: string, text = workflow) => {
  const out = offlineRun({ inputs: dir, runId: "7", repo: REPO, workflowText: text });
  dirs.push(out.dir);
  return out;
};
const lastLine = (text: string) => text.trim().split("\n").at(-1);

describe("pre-flight retry step, run offline", () => {
  it("is the step's own run block, which fetches each log with --allow-escape-sequences", () => {
    const block = extractRunBlock(workflow, STEP_NAME);
    expect(block.startsWith("set -euo pipefail\n")).toBe(true);
    expect(block).toContain("cat > decide.mjs <<'DECIDE'");
    expect(block.split("\n").filter((line) => line.includes("/logs")).map((line) => line.trim())).toEqual([FETCH]);
    // The workflow has exactly one run block, so the whole step is what runs here.
    expect(workflow.match(/^\s+run: \|$/gm)).toHaveLength(1);
  });

  it("names only gh, jq, node, coreutils and builtins, and no absolute path (what keeps it from writing)", () => {
    const block = extractRunBlock(workflow, STEP_NAME);
    // The embedded decide.mjs is pinned byte-equal to the repository copy elsewhere; here only its imports.
    const shell = block.replace(/^cat > decide\.mjs <<'DECIDE'\n[\s\S]*?\nDECIDE$/m, "cat > decide.mjs");
    expect(shell).not.toContain("DECIDE");
    const uncommented = shell
      .split("\n")
      .map((line) => line.replace(/(^|\s)#.*$/, ""))
      .join("\n");
    const allowed = new Set(["gh", "jq", "node", "cat", "tail", "sed", "mkdir", "rm", "tee", "set", "cd", "echo", "case", "esac", "for", "in", "do", "done", "continue", "exit"]);
    // Command substitutions are checked before quotes are blanked, so one inside "..." is seen too; no backticks.
    expect(uncommented).not.toContain("`");
    const substituted = [...uncommented.matchAll(/\$\(\s*([^\s)]*)/g)].map((m) => m[1] ?? "");
    expect(substituted.filter((word) => !allowed.has(word))).toEqual([]);
    // The step has exactly these command substitutions, all unquoted assignments; anything else (a quoted one,
    // whose later commands would be blanked with the quotes, or a process substitution) must be reviewed here.
    expect([...uncommented.matchAll(/\S*\$\(\S*/g)].map((m) => m[0])).toEqual(["attempt=$(jq", "wid=$(jq", "ids=$(jq", "rerun=$(tail"]);
    expect(uncommented).not.toMatch(/[<>]\(/);
    const code = uncommented
      .replace(/'[^'\n]*'|"(?:[^"\\\n]|\\.)*"/g, "S")
      // Redirections (">&2", "2>/dev/null") are not commands.
      .replace(/\d*[<>]+&?\d*/g, " > ")
      .replace(/\$\{[^}\n]*\}/g, "V");
    // No absolute or relative executable path, no indirection that could run something unnamed.
    expect(code).not.toMatch(/(^|[\s;|&(`])\.?\.?\/[\w./-]/m);
    expect(code).not.toMatch(/\b(eval|exec|source|command|builtin|env|xargs|nohup|sudo|curl|wget|git|python3?|perl|nc)\b/);
    expect(code).not.toMatch(/\/dev\/(tcp|udp)/);
    const words = new Set<string>();
    for (const segment of code.split(/;;|[;|&\n{}]|\$\(|\bthen\b|\bdo\b|\)/)) {
      const first = segment.trim().split(/\s+/)[0];
      if (!first || /^\w+=/.test(first) || first === "[[" || first === ">") continue;
      // A quoted or expanded command word ("$x", "S/bin/x") is not allowed: the command must be named.
      words.add(first);
      // The quoted "${earlier[@]}" (attempt 2: the jobs of attempt 1) is blanked to S with the other quotes.
      if (first === "node") expect(segment.trim()).toBe("node decide.mjs run.json jobs.json logs runs.json S");
    }
    expect([...words].filter((word) => !allowed.has(word) && !/^(failed-jobs|job:\*|none|\*|id|rerun|ids|wid)$/.test(word))).toEqual([]);
    const decideImports = [...load("scripts/ci/preflight-retry-decide.mjs").matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(decideImports).toEqual(["node:fs", "node:path", "node:url"]);
    expect(load("scripts/ci/preflight-retry-decide.mjs")).not.toMatch(/\b(import\(|require\(|fetch\(|child_process|node:net|node:http)/);
  });

  it("raw log with escape sequences: re-run of the failed jobs; the POST is recorded and not served", () => {
    const out = offline(inputs([{ id: 42, preflight: "failure", log: rawLog }]));
    expect(out.gh).toBe(join(out.dir, "bin", "gh"));
    expect(lastLine(out.decision)).toBe("rerun=failed-jobs");
    expect(out.calls).toEqual([
      `served gh api repos/${REPO}/actions/runs/7`,
      `served gh api repos/${REPO}/actions/runs/7/attempts/1/jobs?per_page=100`,
      `served gh api repos/${REPO}/actions/workflows/101/runs?per_page=100`,
      `served gh api --allow-escape-sequences repos/${REPO}/actions/jobs/42/logs`,
      `denied gh api -X POST repos/${REPO}/actions/runs/7/rerun-failed-jobs --silent`,
    ]);
    // The denied POST fails the step (set -e), as a failed request would.
    expect(out.status).toBe(1);
    expect(out.summary).not.toContain(MARKER);
    expect(out.summary).not.toContain("\u001b");
  });

  it("attempt 2 (N-P50): a job refused on both attempts is re-run a second and last time; the POST is recorded and not served", () => {
    const out = offline(secondInputs([{ id: 42, preflight: "failure", log: rawLog, again: "failure" }]));
    expect(lastLine(out.decision)).toBe("rerun=failed-jobs");
    expect(out.decision).toContain("run: acting on attempt 2, re-run of the failed jobs, the second and last automatic re-run");
    expect(out.calls).toEqual([
      `served gh api repos/${REPO}/actions/runs/7`,
      `served gh api repos/${REPO}/actions/runs/7/attempts/2/jobs?per_page=100`,
      `served gh api repos/${REPO}/actions/runs/7/attempts/1/jobs?per_page=100`,
      `served gh api repos/${REPO}/actions/workflows/101/runs?per_page=100`,
      `served gh api --allow-escape-sequences repos/${REPO}/actions/jobs/142/logs`,
      `served gh api --allow-escape-sequences repos/${REPO}/actions/jobs/42/logs`,
      `denied gh api -X POST repos/${REPO}/actions/runs/7/rerun-failed-jobs --silent`,
    ]);
    expect(out.status).toBe(1);
    expect(out.summary).toContain("### Pre-flight refusal retry (run 7, attempt 2)");
    expect(out.summary).not.toContain(MARKER);
  });

  it("attempt 2: a job that was not a refusal on attempt 1, or another failure on attempt 2, means no POST", () => {
    for (const failed of [
      [{ id: 42, preflight: "success" as const, log: "plain\n", again: "failure" as const }],
      [
        { id: 42, preflight: "failure" as const, log: rawLog, again: "failure" as const },
        { id: 43, preflight: "failure" as const, log: rawLog, again: "success" as const },
      ],
    ]) {
      const out = offline(secondInputs(failed));
      expect(lastLine(out.decision)).toBe("rerun=none");
      expect(out.calls.filter((c) => !c.startsWith("served "))).toEqual([]);
      expect(out.status).toBe(0);
    }
  });

  it("a failed job id that is not all digits: no fetch for it, one line without the value, and no re-run (LD-P28)", () => {
    for (const id of ["4x2", "*", "null", "1 2"]) {
      const dir = inputs([{ id: 42, preflight: "failure", log: rawLog }]);
      const data = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      data.jobs.push({ ...data.jobs[0], id, name: "other cell" });
      data.total_count = data.jobs.length;
      writeFileSync(join(dir, "jobs.json"), JSON.stringify(data));
      const out = offline(dir);
      expect(lastLine(out.decision)).toBe("rerun=none");
      // No POST; the only log fetches are for digit ids ("1 2" is split by the shell into 1 and 2, and decide.mjs
      // then refuses the id itself).
      expect(out.calls.filter((c) => c.startsWith("denied "))).toEqual([]);
      expect(out.calls.filter((c) => c.includes("/logs")).every((c) => /\/actions\/jobs\/(42|1|2)\/logs$/.test(c))).toBe(true);
      expect(out.status).toBe(0);
      expect(out.summary).toContain("run: no re-run (a failed job id is not a number)");
      if (id !== "1 2") expect(out.stdout).toContain("a failed job id is not all digits; its log is not fetched, and nothing is re-run");
      expect(out.stdout).not.toContain("4x2");
    }
  });

  it("attempt 3: reads the jobs of attempt 1 only, and re-runs nothing", () => {
    const out = offline(secondInputs([{ id: 42, preflight: "failure", log: rawLog, again: "failure" }], 3));
    expect(lastLine(out.decision)).toBe("rerun=none");
    expect(out.decision).toContain("run: no re-run (attempt 3)");
    expect(out.calls.some((c) => c.includes("/attempts/2/") || c.includes("/attempts/3/"))).toBe(false);
    expect(out.calls.filter((c) => !c.startsWith("served "))).toEqual([]);
    expect(out.status).toBe(0);
  });

  it("one eligible job among other failures: the single-job POST is recorded and not served", () => {
    const out = offline(inputs([{ id: 42, preflight: "failure", log: rawLog }, { id: 43, preflight: "success", log: "plain\n" }]));
    expect(lastLine(out.decision)).toBe("rerun=job:42");
    expect(out.calls.filter((c) => !c.startsWith("served "))).toEqual([`denied gh api -X POST repos/${REPO}/actions/jobs/42/rerun --silent`]);
    expect(out.status).toBe(1);
  });

  it("without the flag (main before this fix) the raw log is refused and nothing is posted", () => {
    const out = offline(inputs([{ id: 42, preflight: "failure", log: rawLog }]), workflow.replace("gh api --allow-escape-sequences ", "gh api "));
    expect(out.status).toBe(0);
    expect(lastLine(out.decision)).toBe("rerun=none");
    expect(out.calls.at(-1)).toBe(`refused-escapes gh api repos/${REPO}/actions/jobs/42/logs`);
    expect(out.calls.some((c) => c.includes("POST"))).toBe(false);
  });

  it("raw log with the marker removed, or cut before the exit-75 line: no re-run, nothing posted", () => {
    const lines = rawLog.split("\n");
    const cut = lines.slice(0, lines.findIndex((line) => line.endsWith(MARKER))).join("\n");
    for (const log of [lines.filter((line) => !line.endsWith(MARKER)).join("\n"), cut]) {
      const out = offline(inputs([{ id: 42, preflight: "failure", log }]));
      expect(lastLine(out.decision)).toBe("rerun=none");
      expect(out.calls.some((c) => c.includes("POST"))).toBe(false);
    }
  });

  it("a log that was not fetched means no re-run", () => {
    const out = offline(inputs([{ id: 42, preflight: "failure" }]));
    expect(lastLine(out.decision)).toBe("rerun=none");
    expect(out.calls.at(-1)).toBe(`missing gh api --allow-escape-sequences repos/${REPO}/actions/jobs/42/logs`);
  });

  it("does not take BASH_ENV or the caller's PATH into the step", () => {
    const dir = mkdtempSync(join(tmpdir(), "offline-env-"));
    dirs.push(dir);
    writeFileSync(join(dir, "env.bash"), `echo sourced > ${JSON.stringify(join(dir, "sourced"))}\n`);
    const saved = process.env.BASH_ENV;
    process.env.BASH_ENV = join(dir, "env.bash");
    try {
      const out = offline(inputs([{ id: 42, preflight: "failure", log: rawLog }]));
      expect(lastLine(out.decision)).toBe("rerun=failed-jobs");
    } finally {
      if (saved === undefined) delete process.env.BASH_ENV;
      else process.env.BASH_ENV = saved;
    }
    expect(existsSync(join(dir, "sourced"))).toBe(false);
  });

  it("container refusal (raw log of the compose stack job): re-run of the failed jobs; the POST is recorded and not served (N-P49)", () => {
    const out = offline(containerInputs([stackJob(70, "refusal")], { 70: containerLog }));
    expect(lastLine(out.decision)).toBe("rerun=failed-jobs");
    expect(out.calls).toEqual([
      `served gh api repos/${REPO}/actions/runs/7`,
      `served gh api repos/${REPO}/actions/runs/7/attempts/1/jobs?per_page=100`,
      `served gh api repos/${REPO}/actions/workflows/102/runs?per_page=100`,
      `served gh api --allow-escape-sequences repos/${REPO}/actions/jobs/70/logs`,
      `denied gh api -X POST repos/${REPO}/actions/runs/7/rerun-failed-jobs --silent`,
    ]);
    expect(out.status).toBe(1);
    expect(out.summary).not.toContain(MARKER);
  });

  it("container end-to-end failure: rerun=none, nothing posted (N-P49)", () => {
    const out = offline(containerInputs([stackJob(71, "end-to-end")], { 71: containerLog }));
    expect(out.status).toBe(0);
    expect(lastLine(out.decision)).toBe("rerun=none");
    expect(out.calls.some((c) => c.includes("POST"))).toBe(false);
  });

  it("container docker-install failure, even with the refusal log: rerun=none, nothing posted (N-P49)", () => {
    const out = offline(containerInputs([dockerInstallJob(72)], { 72: containerLog }));
    expect(out.status).toBe(0);
    expect(lastLine(out.decision)).toBe("rerun=none");
    expect(out.decision).toContain("not a job this workflow re-runs");
    expect(out.calls.some((c) => c.includes("POST"))).toBe(false);
  });

  it("a newer run of the workflow on the same branch: rerun=none, nothing posted (N-P51)", () => {
    const out = offline(inputs([{ id: 42, preflight: "failure", log: rawLog }], true));
    expect(out.status).toBe(0);
    expect(lastLine(out.decision)).toBe("rerun=none");
    expect(out.decision).toContain("newer run 8 (number 41) of this workflow for the same branch");
    expect(out.calls).toContain(`served gh api repos/${REPO}/actions/workflows/101/runs?per_page=100`);
    expect(out.calls.some((c) => c.includes("POST"))).toBe(false);
  });

  it("a workflow id that is not digits stops the step before any further call (N-P51)", () => {
    const dir = inputs([{ id: 42, preflight: "failure", log: rawLog }]);
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    writeFileSync(join(dir, "run.json"), JSON.stringify({ ...run, workflow_id: "101/../../x" }));
    const out = offline(dir);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("unexpected workflow id");
    expect(out.calls.some((c) => c.includes("/workflows/"))).toBe(false);
    expect(out.calls.some((c) => c.includes("POST"))).toBe(false);
  });

  it("refuses to run when the step cannot be found", () => {
    expect(() => offline(inputs([]), workflow.replace(`- name: ${STEP_NAME}`, "- name: renamed"))).toThrow(/step not found/);
  });
});

describe("gh stub (default-deny)", () => {
  const dir = mkdtempSync(join(tmpdir(), "offline-stub-"));
  writeFileSync(join(dir, "gh"), STUB);
  writeFileSync(join(dir, "run.json"), "{}\n");
  writeFileSync(join(dir, "jobs.json"), "{}\n");
  writeFileSync(join(dir, "runs.json"), "{}\n");
  writeFileSync(join(dir, "jobs-attempt-2.json"), "{\"attempt\":2}\n");
  writeFileSync(join(dir, "job-5.log"), rawLog);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const gh = (...args: string[]) => {
    writeFileSync(join(dir, "calls.log"), "");
    const r = spawnSync("/usr/bin/bash", ["--noprofile", "--norc", join(dir, "gh"), ...args], {
      encoding: "utf8",
      env: { PATH: "/nonexistent", GH_REPO: REPO, RUN_ID: "7", STUB_INPUTS: dir, STUB_CALLS: join(dir, "calls.log") },
    });
    return { status: r.status, out: r.stdout, call: readFileSync(join(dir, "calls.log"), "utf8").trim() };
  };

  it("serves the five GET shapes only", () => {
    expect(gh("api", `repos/${REPO}/actions/runs/7`)).toMatchObject({ status: 0, out: "{}\n" });
    expect(gh("api", `repos/${REPO}/actions/runs/7/attempts/1/jobs?per_page=100`)).toMatchObject({ status: 0, out: "{}\n" });
    expect(gh("api", `repos/${REPO}/actions/runs/7/attempts/2/jobs?per_page=100`)).toMatchObject({ status: 0, out: '{"attempt":2}\n' });
    expect(gh("api", "--allow-escape-sequences", `repos/${REPO}/actions/jobs/5/logs`)).toMatchObject({ status: 0, out: rawLog });
    expect(gh("api", `repos/${REPO}/actions/workflows/101/runs?per_page=100`)).toMatchObject({ status: 0, out: "{}\n" });
  });

  it.each([
    [["api", "-X", "POST", `repos/${REPO}/actions/runs/7/rerun-failed-jobs`, "--silent"]],
    [["api", "-X", "POST", `repos/${REPO}/actions/jobs/5/rerun`, "--silent"]],
    [["api", "-X", "GET", `repos/${REPO}/actions/runs/7`]],
    [["api", "--method", "GET", `repos/${REPO}/actions/runs/7`]],
    [["api", `repos/${REPO}/actions/runs/7`, "-f", "x=1"]],
    [["api", `repos/${REPO}/actions/runs/7`, "-F", "x=1"]],
    [["api", `repos/${REPO}/actions/runs/7`, "--field", "x=1"]],
    [["api", `repos/${REPO}/actions/runs/7`, "--raw-field", "x=1"]],
    [["api", `repos/${REPO}/actions/runs/7`, "--input", "run.json"]],
    [["api", `repos/${REPO}/actions/runs/8`]],
    [["api", `repos/${REPO}/actions/runs/7/attempts/3/jobs?per_page=100`]],
    [["api", `repos/${REPO}/actions/runs/7/attempts/2/jobs`]],
    [["api", `repos/${REPO}/actions/workflows/101/runs`]],
    [["api", `repos/${REPO}/actions/workflows/101/runs?per_page=100&branch=main`]],
    [["api", `repos/${REPO}/actions/workflows/x/runs?per_page=100`]],
    [["api", `repos/${REPO}/actions/workflows/101/runs?per_page=100`, "--paginate"]],
    [["api", "-X", "POST", `repos/${REPO}/actions/workflows/101/runs?per_page=100`]],
    [["api", `repos/other/portal/actions/runs/7`]],
    [["api", "--allow-escape-sequences", `repos/${REPO}/actions/jobs/5/logs`, "--silent"]],
    [["run", "rerun", "7"]],
    [[]],
  ])("denies and records %j", (args) => {
    const r = gh(...args);
    expect(r.status).toBe(1);
    expect(r.out).toBe("");
    expect(r.call).toBe(`denied gh ${args.join(" ")}`.trimEnd());
  });

  it("matches the repository literally (a dot is not a wildcard)", () => {
    const r = spawnSync("/usr/bin/bash", ["--noprofile", "--norc", join(dir, "gh"), "api", "repos/exampleXportal/actions/runs/7"], {
      encoding: "utf8",
      env: { PATH: "/nonexistent", GH_REPO: "example.portal", RUN_ID: "7", STUB_INPUTS: dir, STUB_CALLS: join(dir, "calls.log") },
    });
    expect(r.status).toBe(1);
    const logs = spawnSync("/usr/bin/bash", ["--noprofile", "--norc", join(dir, "gh"), "api", "--allow-escape-sequences", "repos/exampleXportal/actions/jobs/5/logs"], {
      encoding: "utf8",
      env: { PATH: "/nonexistent", GH_REPO: "example.portal", RUN_ID: "7", STUB_INPUTS: dir, STUB_CALLS: join(dir, "calls.log") },
    });
    expect(logs.status).toBe(1);
  });

  it("refuses a raw log fetched without --allow-escape-sequences, as gh does", () => {
    expect(gh("api", `repos/${REPO}/actions/jobs/5/logs`)).toMatchObject({ status: 1, out: "" });
  });
});
