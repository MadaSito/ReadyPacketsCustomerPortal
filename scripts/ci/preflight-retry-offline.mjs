#!/usr/bin/env node
// Offline run of the pre-flight retry workflow step, for tests and for replaying a saved run. No real gh is
// involved, and no credential is in the step's environment. That keeps it from writing to GitHub for the
// workflow's own run block as pinned by the tests (only gh, jq, node and coreutils by name; no absolute paths).
// It is environment isolation, not a sandbox: files and the network stay reachable to a block that names them.
//
//   node scripts/ci/preflight-retry-offline.mjs <inputs-dir> <run-id> <owner/repo>
//
// <inputs-dir> holds files fetched beforehand, by hand, with read-only commands: run.json, jobs.json (the jobs of
// attempt 1), runs.json (the latest runs of the run's workflow), job-<id>.log (the raw job log) for each failed job
// and, for a run on attempt 2, jobs-attempt-2.json (the jobs of attempt 2).
//
// The run block of the "Decide, and re-run refused jobs once" step is taken from
// .github/workflows/ci-preflight-retry.yml, so the commands run here are the workflow's own. bash runs it with
// an environment built from scratch (no token, no BASH_ENV, no proxy settings). PATH is one directory that holds
// only a gh stub, node, jq and the coreutils the step uses. The stub never calls another program apart from cat.
// It works by default-deny: it serves exactly five GET shapes from <inputs-dir> and records every call. Any
// other call is answered with exit 1, including every -X/--method/-f/-F/--field/--raw-field/--input. A log
// fetch without --allow-escape-sequences behaves as gh does: it fails when the log has escape sequences. Prints
// the decision, the step summary and the recorded calls; log content is never printed.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const WORKFLOW = ".github/workflows/ci-preflight-retry.yml";
export const STEP_NAME = "Decide, and re-run refused jobs once";
/** Programs the step runs, apart from gh and bash builtins. */
const COREUTILS = ["cat", "tail", "sed", "mkdir", "rm", "tee"];

/** The run block of the named step, dedented; throws if the step or its block is not found. */
export function extractRunBlock(workflowText, stepName = STEP_NAME) {
  const lines = workflowText.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  if (start < 0) throw new Error(`step not found: ${stepName}`);
  const stepIndent = lines[start].indexOf("-");
  let i = start + 1;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() !== "" && line.search(/\S/) <= stepIndent) throw new Error(`no run block in step: ${stepName}`);
    if (/^\s+run: \|$/.test(line)) break;
  }
  if (i >= lines.length) throw new Error(`no run block in step: ${stepName}`);
  const runIndent = lines[i].search(/\S/);
  const body = [];
  for (i += 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() !== "" && line.search(/\S/) <= runIndent) break;
    body.push(line);
  }
  while (body.length && body[body.length - 1].trim() === "") body.pop();
  const indent = Math.min(...body.filter((l) => l.trim() !== "").map((l) => l.search(/\S/)));
  return `${body.map((l) => l.slice(indent)).join("\n")}\n`;
}

/**
 * The gh stub. Default-deny: a call is served only when it is exactly one of these (argument count included):
 *   api repos/$GH_REPO/actions/runs/$RUN_ID                                 -> run.json
 *   api repos/$GH_REPO/actions/runs/$RUN_ID/attempts/1/jobs?per_page=100    -> jobs.json
 *   api repos/$GH_REPO/actions/runs/$RUN_ID/attempts/2/jobs?per_page=100    -> jobs-attempt-2.json
 *   api repos/$GH_REPO/actions/workflows/<digits>/runs?per_page=100         -> runs.json
 *   api --allow-escape-sequences repos/$GH_REPO/actions/jobs/<digits>/logs  -> job-<digits>.log
 * The same log path without the flag is the log shape as gh would treat it: refused when the log has an escape
 * sequence. Everything else is recorded as denied and exits 1.
 */
export const STUB = `#!/usr/bin/bash
set -u
log() { printf '%s %s\\n' "$1" "$2" >> "$STUB_CALLS"; }
call="gh $*"
serve() { [[ -f $1 ]] || { log missing "$call"; exit 1; }; log served "$call"; /usr/bin/cat -- "$1"; exit 0; }
deny() { log denied "$call"; echo "gh stub: denied: $call" >&2; exit 1; }
# Literal match on the log path (no regex built from GH_REPO): returns the job id, or fails.
log_id() { local p="repos/$GH_REPO/actions/jobs/" id; id=\${1#"$p"}; id=\${id%/logs}; [[ $1 == "$p$id/logs" && $id =~ ^[0-9]+$ ]] && echo "$id"; }
if [[ $# -eq 2 && $1 == api && $2 == "repos/$GH_REPO/actions/runs/$RUN_ID" ]]; then serve "$STUB_INPUTS/run.json"; fi
if [[ $# -eq 2 && $1 == api && $2 == "repos/$GH_REPO/actions/runs/$RUN_ID/attempts/1/jobs?per_page=100" ]]; then
  serve "$STUB_INPUTS/jobs.json"
fi
if [[ $# -eq 2 && $1 == api && $2 == "repos/$GH_REPO/actions/runs/$RUN_ID/attempts/2/jobs?per_page=100" ]]; then
  serve "$STUB_INPUTS/jobs-attempt-2.json"
fi
# Literal match on the runs path of one workflow: the workflow id must be digits.
runs_id() { local p="repos/$GH_REPO/actions/workflows/" q="/runs?per_page=100" id; id=\${1#"$p"}; id=\${id%"$q"}; [[ $1 == "$p$id$q" && $id =~ ^[0-9]+$ ]] && echo "$id"; }
if [[ $# -eq 2 && $1 == api ]] && runs_id "$2" > /dev/null; then serve "$STUB_INPUTS/runs.json"; fi
if [[ $# -eq 3 && $1 == api && $2 == --allow-escape-sequences ]] && id=$(log_id "$3"); then
  serve "$STUB_INPUTS/job-$id.log"
fi
if [[ $# -eq 2 && $1 == api ]] && id=$(log_id "$2"); then
  f="$STUB_INPUTS/job-$id.log"
  if [[ -f $f && $(<"$f") == *$'\\x1b'* ]]; then
    log refused-escapes "$call"
    echo "the response contains terminal escape sequences; pass --allow-escape-sequences" >&2
    exit 1
  fi
  serve "$f"
fi
deny
`;


/** Runs the step offline. Returns the step's exit status, its decision, summary and every gh call it made. */
export function offlineRun({ inputs, runId, repo, workflowText, jq = "/usr/bin/jq" }) {
  if (!/^[0-9]+$/.test(String(runId))) throw new Error(`run id must be digits: ${runId}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`repository must be owner/name: ${repo}`);
  const block = extractRunBlock(workflowText);
  const dir = mkdtempSync(join(tmpdir(), "preflight-offline-"));
  const bin = join(dir, "bin");
  const runnerTemp = join(dir, "runner-temp");
  for (const d of [bin, runnerTemp, join(dir, "home")]) mkdirSync(d);
  writeFileSync(join(bin, "gh"), STUB);
  chmodSync(join(bin, "gh"), 0o755);
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync(jq, join(bin, "jq"));
  for (const tool of COREUTILS) symlinkSync(`/usr/bin/${tool}`, join(bin, tool));
  const calls = join(dir, "calls.log");
  const summary = join(dir, "summary.md");
  writeFileSync(calls, "");
  writeFileSync(summary, "");
  writeFileSync(join(dir, "step.sh"), block);
  const env = {
    PATH: bin,
    HOME: join(dir, "home"),
    LANG: "C.UTF-8",
    GH_REPO: repo,
    RUN_ID: String(runId),
    RUNNER_TEMP: runnerTemp,
    GITHUB_STEP_SUMMARY: summary,
    STUB_INPUTS: resolve(inputs),
    STUB_CALLS: calls,
  };
  const bash = (args) => spawnSync("/usr/bin/bash", ["--noprofile", "--norc", ...args], { encoding: "utf8", env });
  // In the step's own shell and environment, gh must be the stub; otherwise nothing is run.
  const probe = bash(["-c", "command -v gh"]);
  if (probe.status !== 0 || probe.stdout.trim() !== join(bin, "gh")) {
    throw new Error(`gh is not the stub in the harness (resolves to ${probe.stdout.trim() || "nothing"}); nothing was run`);
  }
  // Same shell as an Actions run step: bash -e.
  const result = bash(["-e", join(dir, "step.sh")]);
  const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  return {
    dir,
    gh: probe.stdout.trim(),
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    summary: read(summary),
    calls: read(calls).split("\n").filter(Boolean),
    decision: read(join(runnerTemp, "decision.txt")),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputs, runId, repo] = process.argv.slice(2);
  if (!inputs || !runId || !repo) {
    console.error("usage: preflight-retry-offline.mjs <inputs-dir> <run-id> <owner/repo>");
    process.exit(2);
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const out = offlineRun({ inputs, runId, repo, workflowText: readFileSync(join(root, WORKFLOW), "utf8") });
  console.log(`gh in the harness: ${out.gh} (stub)`);
  console.log(`step exit status: ${out.status}`);
  if (out.stderr) console.log(`step stderr:\n${out.stderr.trimEnd()}`);
  console.log(`decision.txt:\n${out.decision.trimEnd()}`);
  console.log(`step summary:\n${out.summary.trimEnd()}`);
  console.log(`gh calls (${out.calls.length}):`);
  for (const line of out.calls) console.log(`  ${line}`);
}
