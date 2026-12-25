#!/usr/bin/env node
// Decides which jobs are re-run automatically after the runner's pre-flight refusal (scripts/ci/runner-port-check.sh,
// exit 75), for the workflows in WORKFLOWS. Used by .github/workflows/ci-preflight-retry.yml, which embeds an
// identical copy of this file (scripts/ci/preflight-retry-decide.test.ts keeps the two equal).
//
//   node preflight-retry-decide.mjs <run.json> <jobs.json> <log-dir> <runs.json> [<jobs-attempt-1.json>]
//
// run.json is the run from the runs API, jobs.json the jobs of the run's attempt from the jobs API, <log-dir> holds
// job-<id>.log for each failed job whose log was downloaded (of both attempts on attempt 2), runs.json is the latest
// page of runs of the same workflow from the workflow runs API, and on attempt 2 jobs-attempt-1.json is the jobs of
// attempt 1. Prints one line per job that did not pass, then the last line:
// "rerun=failed-jobs", "rerun=job:<id>" or "rerun=none". It decides only; the workflow reads only that last line
// and makes the API call.
//
// The run's workflow is looked up in WORKFLOWS by its name, and its file must be the one in the table; a workflow
// that is not in the table is never re-run. The run must also still be the newest run of its workflow for its branch,
// whatever the event (N-P51): both workflows cancel a run in progress for the same branch, so re-running an older
// run could cancel a newer one. If a newer run exists, or the run is not on the page read, nothing is re-run. A failed job is eligible only when ALL of these hold: the run is
// attempt 1 (attempt 2: below), from this repository and not from Dependabot; the job is not the tests job, and is one of the table's
// jobs when the table names them; its only failed step is that workflow's pre-flight step (by name); every step
// before it succeeded; every step after it was skipped, apart from that workflow's own always-run steps; and its
// complete log has the marker line, followed in the same step by GitHub's exit 75 line. A missing, empty or
// truncated log is not eligible (fail closed).
//
// If every failed job is eligible, all of them are re-run once ("rerun-failed-jobs"). If any failed job is not
// eligible, only the first eligible job is re-run and the other eligible jobs are reported and left red.
//
// Attempt 2 (N-P50) gets one more automatic re-run, the second and last, so a run has at most 3 attempts. It is
// decided only when the run's attempt is exactly 2; any other attempt (3 or more, 0, not an integer, missing) means no
// re-run. On attempt 2 every failed job must be eligible by the rules above, applied to attempt 2, AND the job of the
// same name in attempt 1 must have been eligible by the same rules on attempt 1, with its own complete log. Any other
// failed job, or any gap in the attempt-1 evidence (list missing or incomplete, a name not found exactly once, a log
// missing), means no re-run at all; there is no single-job re-run on attempt 2. The newest-run check applies again.
//
// GitHub's re-run endpoints also re-run any job that depends on a re-run job; neither workflow has one (no
// "needs:"), and scripts/ci/preflight-retry-decide.test.ts pins that.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const MARKER = "RP-PREFLIGHT-REFUSED exit=75";
export const EXIT_LINE = "##[error]Process completed with exit code 75.";
export const LAST_LINE = "Cleaning up orphan processes";

/**
 * One entry per workflow, keyed by the workflow's name. path is the workflow file the run must come from; jobs,
 * when not null, lists the only job names that can be eligible (in container, the compose stack job and never the
 * docker-install matrix jobs); preflightStep and alwaysRun are pinned against each workflow file by the tests.
 */
export const WORKFLOWS = Object.freeze({
  "native-install": Object.freeze({
    path: ".github/workflows/native-install.yml",
    jobs: null,
    preflightStep: "Make the runner look like a new server",
    alwaysRun: Object.freeze({ exact: Object.freeze(["Diagnostics (on failure)", "Complete job"]), prefix: "Post " }),
  }),
  container: Object.freeze({
    path: ".github/workflows/container.yml",
    jobs: Object.freeze(["compose stack (build, start, verify, restart)"]),
    preflightStep: "Ports 80 and 443 are free on the runner",
    alwaysRun: Object.freeze({
      exact: Object.freeze(["Container logs (on failure)", "Remove the stack", "Complete job"]),
      prefix: "Post ",
    }),
  }),
});
/** native-install's pre-flight step and always-run steps, under their earlier names. */
export const PREFLIGHT_STEP = WORKFLOWS["native-install"].preflightStep;
export const ALWAYS_RUN = WORKFLOWS["native-install"].alwaysRun;

const alwaysRuns = (entry, name) => entry.alwaysRun.exact.includes(name) || name.startsWith(entry.alwaysRun.prefix);
const TIMESTAMP = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;

/** Log lines with GitHub's timestamp prefix (and a step's leading byte-order mark) and a trailing CR removed. */
export function logLines(text) {
  return text.split("\n").map((line) => line.replace(/\r$/, "").replace(TIMESTAMP, ""));
}

/** True only for a complete log in which the marker is a whole line followed, in the same step, by exit 75. */
export function hasMarker(text) {
  if (typeof text !== "string" || text === "") return false;
  const lines = logLines(text);
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  if (lines.at(-1) !== LAST_LINE) return false;
  const at = lines.indexOf(MARKER);
  if (at < 0) return false;
  for (const line of lines.slice(at + 1)) {
    if (line === EXIT_LINE) return true;
    if (line.startsWith("##[group]Run ")) return false;
  }
  return false;
}

/**
 * Every returned line has its CR and LF characters collapsed to one space, so no name or other text from the API
 * can add a line of its own (and so never a line starting with "rerun=").
 * @returns {{ mode: "failed-jobs" | "job" | null, rerun: number[], lines: string[] }}
 */
export function decide(input) {
  const result = decideLines(input);
  return { ...result, lines: result.lines.map((line) => String(line).replace(/[\r\n]+/g, " ")) };
}

function decideLines({ run, jobs, logs, totalCount, runs, previous }) {
  const none = (why) => ({ mode: null, rerun: [], lines: [`run: no re-run (${why})`] });
  // Every input must be present and well-formed; anything else means no re-run (fail closed).
  if (!Array.isArray(jobs)) return none("job list missing");
  if (!Number.isInteger(totalCount)) return none("job count missing");
  if (totalCount !== jobs.length) return none(`job list incomplete (${jobs.length} of ${totalCount})`);
  // Only attempts 1 and 2 are acted on, so attempt 3 never leads to a fourth (N-P50).
  const attempt = run?.run_attempt;
  if (attempt !== 1 && attempt !== 2) return none(`attempt ${String(attempt)}`);
  const own = run.repository?.full_name;
  const head = run.head_repository?.full_name;
  if (typeof own !== "string" || own === "" || typeof head !== "string" || head === "") return none("repository missing");
  if (head !== own) return none("fork");
  const actors = [run.actor?.login, run.triggering_actor?.login];
  if (actors.some((login) => typeof login === "string" && login.startsWith("dependabot"))) return none("dependabot");
  // Own properties only, so a name such as "constructor" or "__proto__" is not in the table.
  const entry = typeof run.name === "string" && Object.hasOwn(WORKFLOWS, run.name) ? WORKFLOWS[run.name] : null;
  if (entry === null) return none(`workflow ${JSON.stringify(String(run.name))} is not in the table`);
  if (run.path !== entry.path) return none(`workflow file ${JSON.stringify(String(run.path))} is not ${entry.path}`);
  const stale = notNewest(run, runs);
  if (stale !== null) return none(stale);

  // Every job that did not pass counts, so "rerun-failed-jobs" (which also re-runs cancelled jobs) never re-runs
  // more than the eligible set.
  const failed = jobs.filter((job) => !["success", "skipped", "neutral"].includes(job.conclusion));
  if (failed.length === 0) return none("no failed job");
  // A failed job whose id is not a number cannot be classified, so nothing in the run is re-run (fail closed).
  if (failed.some((job) => !isId(job.id))) return none("a failed job id is not a number");
  const label = (job) => `job ${job.id} (${String(job.name)})`;
  if (attempt === 2) return decideSecond(entry, failed, jobs, logs, previous, label);
  const verdicts = failed.map((job) => ({ job, why: ineligible(entry, job, logs[String(job.id)], 1) }));
  const eligible = verdicts.filter((verdict) => verdict.why === null).map((verdict) => verdict.job);
  const lines = [];

  if (eligible.length === 0) {
    for (const { job, why } of verdicts) lines.push(`${label(job)}: not eligible, ${why}`);
    return { mode: null, rerun: [], lines: [...lines, "run: no re-run (no eligible job)"] };
  }
  if (eligible.length === failed.length) {
    for (const job of eligible) lines.push(`${label(job)}: re-run, pre-flight refusal on attempt 1 (all failed jobs eligible)`);
    return { mode: "failed-jobs", rerun: eligible.map((job) => job.id), lines };
  }
  const [chosen] = eligible;
  for (const { job, why } of verdicts) {
    if (why !== null) lines.push(`${label(job)}: not eligible, ${why}`);
    else if (job === chosen) lines.push(`${label(job)}: re-run, pre-flight refusal on attempt 1 (single job: another failure is not eligible)`);
    else lines.push(`${label(job)}: eligible, left red (single job: another failure is not eligible)`);
  }
  return { mode: "job", rerun: [chosen.id], lines };
}

/**
 * Attempt 2: re-run the failed jobs only when every one of them is a refusal on attempt 2 and the job of the same
 * name was a refusal on attempt 1. Otherwise nothing is re-run. Names must be unique in both job lists.
 */
function decideSecond(entry, failed, jobs, logs, previous, label) {
  const last = "the second and last automatic re-run";
  const none = (lines, why) => ({ mode: null, rerun: [], lines: [...lines, `run: no re-run on attempt 2 (${why})`] });
  const earlier = previous?.jobs;
  if (!Array.isArray(earlier)) return none([], "attempt-1 job list missing");
  if (!Number.isInteger(previous.totalCount) || previous.totalCount !== earlier.length) {
    return none([], `attempt-1 job list incomplete (${earlier.length} of ${String(previous.totalCount)})`);
  }
  if (earlier.some((job) => job?.conclusion === "failure" && !isId(job.id))) {
    return none([], "a failed job id of attempt 1 is not a number");
  }
  const lines = [];
  let ok = true;
  for (const job of failed) {
    const why = ineligible(entry, job, logs[String(job.id)], 2);
    if (why !== null) {
      lines.push(`${label(job)}: not eligible on attempt 2, ${why}`);
      ok = false;
      continue;
    }
    const sameName = (list) => list.filter((other) => other?.name === job.name);
    if (sameName(jobs).length !== 1) {
      lines.push(`${label(job)}: not eligible on attempt 2, name not unique in attempt 2`);
      ok = false;
      continue;
    }
    const before = sameName(earlier);
    if (before.length !== 1) {
      lines.push(`${label(job)}: not eligible on attempt 2, ${before.length} jobs of this name in attempt 1`);
      ok = false;
      continue;
    }
    const whyBefore = ineligible(entry, before[0], logs[String(before[0].id)], 1);
    if (whyBefore !== null) {
      lines.push(`${label(job)}: not eligible on attempt 2, attempt-1 job ${String(before[0].id)} was not a refusal: ${whyBefore}`);
      ok = false;
      continue;
    }
    lines.push(`${label(job)}: re-run, pre-flight refusal on attempt 2 and on attempt 1 (job ${before[0].id}), ${last}`);
  }
  if (!ok) return none(lines, "every failed job must be a refusal on both attempts");
  lines.push(`run: acting on attempt 2, re-run of the failed jobs, ${last}`);
  return { mode: "failed-jobs", rerun: failed.map((job) => job.id), lines };
}

const isId = (value) => Number.isSafeInteger(value) && value > 0;
const isText = (value) => typeof value === "string" && value !== "";

/**
 * Null when the run is the newest run of its workflow for its branch on the page that was read; otherwise why not.
 * Every event counts, because a push and a manual run on one branch share a concurrency group; counting a
 * pull-request run as well only means fewer re-runs. The run number orders runs of one workflow. Anything missing
 * or ambiguous fails closed.
 */
function notNewest(run, runs) {
  if (!isId(run.id) || !isId(run.run_number) || !isId(run.workflow_id) || !isText(run.head_branch)) {
    return "run id, number, workflow or branch missing";
  }
  const list = runs?.workflow_runs;
  if (!Array.isArray(list)) return "list of newer runs missing";
  if (list.some((other) => !isId(other?.id) || !isId(other.run_number) || !isId(other.workflow_id) || typeof other.head_branch !== "string")) {
    return "list of newer runs malformed";
  }
  if (list.some((other) => other.workflow_id !== run.workflow_id)) return "list of newer runs has another workflow";
  const same = list.filter((other) => other.head_branch === run.head_branch);
  const self = same.filter((other) => other.id === run.id);
  if (self.length !== 1 || self[0].run_number !== run.run_number) return "run not found once in the latest runs read";
  if (same.some((other) => other.id !== run.id && other.run_number === run.run_number)) return "two runs with the same number";
  const newer = same.filter((other) => other.run_number > run.run_number).sort((a, b) => b.run_number - a.run_number);
  if (newer.length > 0) return `newer run ${newer[0].id} (number ${newer[0].run_number}) of this workflow for the same branch`;
  return null;
}

function ineligible(entry, job, log, attempt) {
  if (job.conclusion !== "failure") return `conclusion ${job.conclusion}`;
  if (job.run_attempt !== attempt) return `attempt ${job.run_attempt}`;
  if (/^tests\b/.test(job.name)) return "tests job";
  if (entry.jobs !== null && !entry.jobs.includes(job.name)) return "not a job this workflow re-runs";
  const steps = [...(job.steps ?? [])].sort((a, b) => a.number - b.number);
  const failedSteps = steps.filter((step) => step.conclusion === "failure");
  if (failedSteps.length !== 1) return `${failedSteps.length} failed steps`;
  const [step] = failedSteps;
  if (step.name !== entry.preflightStep) return `failed step "${step.name}" is not the pre-flight step`;
  const notOk = steps.find((other) => other.number < step.number && other.conclusion !== "success");
  if (notOk) return `earlier step "${notOk.name}" is ${notOk.conclusion}`;
  const ran = steps.find((other) => other.number > step.number && !alwaysRuns(entry, other.name) && other.conclusion !== "skipped");
  if (ran) return `later step "${ran.name}" is ${ran.conclusion}, not skipped`;
  if (!hasMarker(log)) return "marker missing, or log missing or incomplete";
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [runFile, jobsFile, logDir, runsFile, earlierFile] = process.argv.slice(2);
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  const data = read(jobsFile);
  // A jobs.json without a jobs array still reaches decide(), which then prints "rerun=none".
  const jobs = Array.isArray(data?.jobs) ? data.jobs : null;
  // On attempt 2, the jobs of attempt 1; without the file there is no attempt-1 evidence, so attempt 2 is not re-run.
  const earlierData = earlierFile === undefined ? undefined : read(earlierFile);
  const earlier = Array.isArray(earlierData?.jobs) ? earlierData.jobs : null;
  const previous = earlierData === undefined ? undefined : { jobs: earlier, totalCount: earlierData?.total_count };
  const logs = {};
  for (const job of [...(jobs ?? []), ...(earlier ?? [])]) {
    // Only a numeric id names a log file; decide() gives no re-run when a failed job's id is anything else.
    if (!Number.isSafeInteger(job?.id) || job.id <= 0) continue;
    // Read without a check first: a log that was not downloaded (ENOENT) is left out; any other error stops here.
    try {
      logs[String(job.id)] = readFileSync(join(logDir, `job-${job.id}.log`), "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  // Without a runs file there is no list of newer runs, so decide() prints "rerun=none".
  const runs = runsFile === undefined ? undefined : read(runsFile);
  const { mode, rerun, lines } = decide({ run: read(runFile), jobs, logs, totalCount: data?.total_count, runs, previous });
  for (const line of lines) console.log(line);
  console.log(`rerun=${mode === "failed-jobs" ? "failed-jobs" : mode === "job" ? `job:${rerun[0]}` : "none"}`);
}
