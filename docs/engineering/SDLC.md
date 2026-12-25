# Software development lifecycle

How changes to the ReadyPackets portal are proposed, verified, released and recorded. It complements
`BUILD_CONTRACT.md` (the working agreement and coding rules) and `DEPENDENCIES.md` (the dependency
register). Where this guide and the source specifications disagree, the specifications win.

This document describes process controls. It is not a certification and does not claim compliance with any
standard.

## 1. Branching and review

- **Trunk-based.** `main` is always releasable. Work happens on short-lived branches
  (`feat/…`, `fix/…`, `security/…`, `docs/…`, `chore/…`) that live days, not weeks, and merge by pull request.
- **Protect `main`** (repository settings — must be configured by an administrator):
  - require a pull request; no direct pushes, no force-pushes, no branch deletion;
  - require at least one approving review, and a Code Owner review (`.github/CODEOWNERS` — replace the
    placeholder handles first); dismiss stale approvals when new commits are pushed;
  - require the status checks `ci / typecheck + lint`, `ci / tests (node + jsdom, MySQL 8.4)`,
    `ci / build (standard + preview) + migration check`, `ci / portable golden fixture + schemas`,
    `security / CodeQL (javascript-typescript)`, `security / pnpm audit (production, fail on high)`,
    `security / Secret scanning (gitleaks)` and, on pull requests, `security / Dependency review`;
  - require branches to be up to date before merging; require linear history (squash or rebase merge);
  - enable GitHub secret scanning with push protection, Dependabot alerts and private vulnerability reporting.
- **Signed commits are recommended** (SSH or GPG signing, "Require signed commits" once every contributor
  has signing configured).
- **Conventional commits**: `type(scope): summary` — `feat`, `fix`, `security`, `refactor`, `docs`, `test`,
  `chore`, `ci`. One logical change per commit. Commits made with assistance carry the required trailer.
- Security-sensitive paths (HTTP edge, security primitives, config, identity, assurance, audit, SIEM,
  portable, capabilities, migrations, deploy, CI) require a security reviewer (see CODEOWNERS).

## 2. Versioning and changelog

- **Semantic Versioning** (`MAJOR.MINOR.PATCH`). While the version is `0.x`, minor releases may contain
  breaking changes; they are called out under **Changed/Removed** in the changelog. Breaking changes to the
  portable package contract, the database contract or public HTTP/tRPC behaviour require an ADR in
  `docs/adr/`.
- `CHANGELOG.md` follows Keep a Changelog. Every user-visible or operator-visible change adds a line under
  **[Unreleased]** in the same pull request. Security fixes are listed under **Security** (with an advisory
  link once disclosed).
- The application version lives in `package.json` `version`; the release tag is `vX.Y.Z` on `main`.

## 3. Release procedure

1. Confirm `main` is green on every required check, including the latest scheduled security run.
2. Review open Dependabot and code-scanning alerts; nothing high or critical may be open without a recorded,
   time-boxed exception in the release notes.
3. Move **[Unreleased]** entries into a new `## [X.Y.Z] - YYYY-MM-DD` section; bump `package.json` `version`;
   open a release pull request; merge after review.
4. Create an annotated, signed tag `vX.Y.Z` on the merge commit and publish a GitHub release with the
   changelog section and the CycloneDX SBOM artifact from the `security` workflow.
5. Operators install from the tagged source with the frozen lockfile (`pnpm install --frozen-lockfile`),
   build with `pnpm build`, apply migrations with `pnpm db:migrate`, and follow `deploy/README.md`.
6. Record the release in the session log and update `docs/application-context/APPLICATION_CONTEXT.md`.

### Anti-downgrade

- Releases and migrations are **forward-only**. Never install an older release over a newer database, and
  never "fix" a release by reverting migrations; ship a new forward-only migration instead.
- Restoring an old backup can rewind security state (revocations, spent MFA/reset codes, session families,
  key history, anti-replay ledgers). See `docs/source-specs/ARCHITECTURE.md` §7.3. An application version
  floor alone does not prevent that; recovery must reconcile current security state before traffic, using
  code from a trusted approved release, never executables taken from an archive.
- Status: the installer's anti-downgrade floor and update verification are **not yet implemented**
  (requirement MP-10.4 in `docs/verification/REQUIREMENTS_REGISTER.md`). Until they are, operators must check
  the target tag is newer than the installed version before upgrading.

## 4. Dependency policy

- Add dependencies only through `scripts/dev/add-dep.sh`, and only when the standard library or an existing
  dependency cannot reasonably do the job. Each addition gets a row in
  [`DEPENDENCIES.md`](DEPENDENCIES.md): why, licence, alternatives rejected.
- Exact versions (`save-exact=true`) and a committed `pnpm-lock.yaml`; CI installs with
  `--frozen-lockfile`. `engine-strict=true` pins Node 22 LTS.
- Native installer pin changes must update each version and both architecture-specific hashes together in
  `deploy/auto-install.sh`. Match Node SHA-256 values to the Linux x64 and arm64 archives listed in the
  corresponding `nodejs.org` `SHASUMS256.txt`. Verify the npm registry release tarballs for
  `@pnpm/exe.linux-x64` and `@pnpm/exe.linux-arm64`, then record their SHA-512 hex digests. Keep pnpm aligned
  with `package.json`'s `packageManager` and the lockfile; update the version checks in
  `scripts/ci/native-install-smoke.sh`. Use the native workflow to exercise the changed pins.
- Install/build scripts may run only for the reviewed packages listed in `pnpm-workspace.yaml`
  (`allowBuilds`).
- Dependabot opens grouped weekly minor/patch PRs and individual major PRs for npm, and weekly PRs for GitHub
  Actions. Each update is reviewed like any other change; nothing auto-merges.
- `pnpm audit --prod` must show no high or critical advisories; dependency review blocks PRs that introduce
  high-severity vulnerabilities. A CycloneDX SBOM is produced on `main` and on the weekly schedule.
- Third-party GitHub Actions are to be pinned by full commit SHA; the current workflows use official major
  tags with `TODO(pin)` markers until each SHA is confirmed.
- No runtime dependency on a hosted AI or builder service.

## 5. Secure coding rules (summary of BUILD_CONTRACT.md §2 and §5)

- **Zero trust:** identity is re-derived from server-side session state on every request; every list,
  detail, search, export, upload, download and job re-checks capability **and** resource scope in the
  service. Client checks are cosmetic. Hidden records answer `NOT_FOUND`.
- **Local authentication with mandatory MFA** is the only active sign-in method; every other provider is off
  by default and shown as not configured until fully configured.
- **Fail closed:** if durable audit, key material, schema contract or authorization data is unavailable, the
  privileged action does not happen. High-impact writes call `audit.record(event, tx)` inside the transaction.
- **Validation:** Zod with explicit bounds; `z.strictObject` for mutations; NFC where identity matters;
  bounded cursor pagination (≤ 100); allowlisted sort/filter columns.
- **No dynamic code or shell strings:** no `eval`, `new Function`, `child_process.exec`, `sql.raw`, sourced
  config or admin-supplied HTML/scripts; `execFile`/`spawn` with argument arrays only.
- **Secrets:** never in code, logs, audit, URLs, exports, error messages or tests. Sensitive columns are
  encrypted with context binding; single-use tokens are stored only as hashes; tests use synthetic
  `*.example.test` data.
- **Errors:** throw `DomainError` with fixed reason codes and safe sentences; nothing else reaches clients.
  Authentication failures are uniform in message and timing.
- **Logging and audit:** `deps.logger` only (never `console.*`), fixed dotted event names, `UPPER_SNAKE`
  reason codes, allowlisted attributes, `publicId` references, automatic correlation identifiers.
- **Client:** no web storage or cookies from feature code, no `dangerouslySetInnerHTML`, design-system
  components and semantic tokens only; WCAG 2.2 AA target, 320–1920 px, keyboard-complete.
- **Honesty:** never fabricate evidence or claim certifications; `unknown` outcomes stay `unknown`.

## 6. Definition of done

A change is done when:

1. The requirement is implemented, or recorded as a target/limitation in the module `VERIFICATION.md`.
2. Typecheck, lint and tests pass locally for the touched paths, and every required CI check is green.
3. Tests cover the positive path, negative authorization (other customer, revoked grant, wrong role,
   remediation session, missing step-up, locked resource, tampered identifier), validation and failure
   paths; high-impact writes are proven to be audited transactionally.
4. UI changes include a jsdom component test with an `axe-core` check and work from 320 px to 1920 px.
5. Schema changes include committed forward-only migrations (`pnpm db:generate`; CI fails on drift).
6. `API.md`, `VERIFICATION.md`, `CHANGELOG.md` (Unreleased), the application context file and the session
   log are updated as applicable.
7. The pull request template checklist is complete and a reviewer (and Code Owner where required) approved.

## 7. Session logs and application context

- **Session logs** — `docs/session-logs/`: one file per working session named `YYYY-MM-DD-session-NN.md`
  recording the prompts received, the responses given and the results (commits, tests run and their
  outcome, open items). Redact secrets, tokens, credentials and personal data. Add a row to
  `docs/session-logs/README.md` for each new file (newest last). Commit the log with, or right after, the
  session's work.
- **Application context** — `docs/application-context/APPLICATION_CONTEXT.md`: the living description of the
  product, architecture, deployment model, module status and key decisions for anyone continuing the work.
  Update it in the same pull request as any substantive change (new module, changed trust boundary, new
  integration, release). It describes intent and current state; it is not a guarantee.
- Both folders are committed to the repository and pushed with the regular version-controlled history.

## 8. Continuous integration reference

| Workflow | Trigger | What it checks |
| --- | --- | --- |
| `.github/workflows/ci.yml` | push to `main`, pull requests, manual | frozen install; TypeScript 7 typecheck; ESLint; node and jsdom tests against a MySQL 8.4 service; standard and preview builds; migration drift (`db:generate` must not change `migrations/`); portable golden fixture and JSON Schemas regenerate byte-identically and verify with the standalone CLI |
| `.github/workflows/security.yml` | push to `main`, pull requests, weekly, manual | CodeQL (`security-extended`); dependency review (PRs, fail on high); `pnpm audit --prod` (fail on high); gitleaks over full history; CycloneDX SBOM artifact (non-PR runs) |
| `.github/workflows/native-install.yml` | push to `main`, pull requests, manual | prepares disposable Ubuntu 26.04 amd64/arm64 runners; exercises first install, repeat install, host validation and self-signed TLS; a separate local Pebble ACME job exercises certificate issuance, renewal and switching modes. Verification uses synthetic data and masks the temporary admin password in CI output. It does not exercise the live Let's Encrypt service. |
| `.github/workflows/ci-preflight-retry.yml` | a native-install or container run on this repository ends in failure (attempt 1 only) | re-runs, once, jobs whose pre-flight port check refused the runner (see the note on pre-flight refusals below) |

Workflows use `contents: read` by default (CodeQL additionally `security-events: write`; the pre-flight retry
workflow has only `actions: write` and no checkout), never persist
checkout credentials and need no repository secrets.

Notes on how the checks behave on this repository:

- **Pre-flight refusals.** Some hosted runners hold port 443 on a loopback address with their own
  outbound-proxy. `scripts/ci/runner-port-check.sh` then stops the job with exit 75 and prints a fixed marker
  line. `ci-preflight-retry.yml` treats a failed job as eligible only when the failed step is the pre-flight
  step, every earlier step succeeded, every later step (apart from diagnostics and cleanup) was skipped, the
  complete log has the marker line and the run is on attempt 1 (attempt 2: see N-P50 below). If every failed job is eligible, the failed jobs
  are re-run once on fresh runners; if any failure is not eligible, only the first eligible job is re-run and
  the rest stay red. GitHub's re-run endpoints also re-run any job that depends on a re-run job;
  native-install has no dependent jobs today (no `needs:`), and a unit test fails if one is added. A missing or
  incomplete log means no re-run. The decision is
  `scripts/ci/preflight-retry-decide.mjs`, with unit tests. Forks and Dependabot runs are skipped. The token
  can only manage Actions runs; no code is checked out. Any other failure is handled by hand; a second refusal
  of the same job gets one more automatic re-run, and a third needs the lead's word (N-P50 below). Results then name the attempt, for example "green on attempt 2 after pre-flight refusal on attempt 1
  (log saved)"; the attempt-1 log stays on GitHub and is saved as before. The first live refusal (PR #105,
  2026-12-24) was not re-run because the log fetch failed (`gh api` will not write a response with terminal escape
  sequences, which job logs contain, so the missing log failed closed); the fetch now passes
  `--allow-escape-sequences`, and `scripts/ci/preflight-retry-offline.mjs` runs the step's own run block offline from
  saved inputs with a default-deny `gh` stub that never calls GitHub, because the checks before merge had not used the
  workflow's own fetch command. Attempt 2 of that run was caused by an earlier replay tool (a wrapper around the real
  gh, which the shell environment put behind the real gh on PATH) and is recorded as operator-caused, not as a retry.
- **Pre-flight refusals in the container workflow (N-P49).** The same retry covers `container.yml`. The decision
  script has one table entry per workflow, keyed by the workflow name and checked against its file: native-install
  (pre-flight step "Make the runner look like a new server"; always-run steps "Diagnostics (on failure)", "Complete
  job" and the "Post " steps) and container (pre-flight step "Ports 80 and 443 are free on the runner"; always-run
  steps "Container logs (on failure)", "Remove the stack", "Complete job" and the "Post " steps). A run of any other
  workflow, or from another file, is never re-run. In container only the compose stack job can be eligible; the
  `docker-install` matrix jobs never are, and a failure in one of them next to a refusal means only the compose
  stack job is re-run. Unit tests pin the step names, the always-run lists and the absence of `needs:` against
  both workflow files. Limits: the retry is bounded to two automatic re-runs, as N-P50 below describes; it does not change either port check script; it cannot turn a real failure
  green; both workflows cancel a run in progress for the same branch, so a newer run can still cancel a re-run
  (the other direction is guarded, see N-P51 below); and
  the container end-to-end steps are skipped on a refusal, so the decision rests on the job's step list and log,
  never on the stack itself. The workflow file is compared exactly, with no suffix allowed, because a pull
  request could add a file named like the table's file followed by "@" and carrying the same workflow name. If
  GitHub ever appends a suffix such as "@main" to a run's workflow file, both retries turn off quietly (fail
  closed): the sign would be pre-flight refusals in the refusal table with no retry run after them. A unit test
  pins that a file with an "@" suffix gives no re-run, so this is a deliberate choice.
- **Only the newest run is re-run (N-P51).** Before any re-run, the retry reads the latest 100 runs of the same
  workflow (by its numeric workflow id, checked to be digits only) and re-runs nothing if a newer run (higher run
  number) exists for the same branch from any event, so a re-run can no longer cancel a newer run of that branch.
  The run must appear exactly once in that list, and a missing or malformed list, a run of another workflow in it,
  or two runs with one number all mean no re-run. The check is part of the same pure decision function, with
  fixture tests. "Newest run of the workflow" was chosen over "the run's commit is still the branch head" because
  it needs only the numeric workflow id in the request (no branch name is ever put into a URL or the shell), it
  also covers manual runs, and the branch-head check would need the branch name or a pull request number, which
  is empty once a pull request is merged. Limits: a push made seconds before or after the decision may not yet
  have a run, so a re-run can still race with it and cancel it, or be cancelled by it; a refused run that is
  no longer among the latest 100 runs of its workflow is not re-run (fail closed); matching is by branch name
  only, so a fork's pull request run on a branch of the same name also counts as newer and can block a re-run,
  and counting every event means a push run can block a re-run of a pull request run on the same branch; both
  only give fewer re-runs.
  A run on that page whose branch name is not a string (for example null) makes the whole list malformed, so
  every retry for that workflow is off until that run is no longer among the latest 100 (fail closed; the sign is
  again pre-flight refusals in the refusal table with no retry run after them). Another run with an empty branch
  name is simply never equal to the refused run's branch, and the refused run's own branch name must not be empty.
- **A second and last automatic re-run (N-P50).** Twice on 2026-12-25 a job refused on attempt 1 was refused
  again on attempt 2 (L-CI43, and PR #114 at `5805f48b`), so one re-run was not enough. The retry now also acts on
  attempt 2, and on no other attempt: the decision gives no re-run for attempt 3 or higher, 0, a value that is not
  an integer or a missing value, and unit tests pin each of these. A run therefore has at most 3 attempts. On
  attempt 2 the step also reads the jobs of attempt 1 and their logs. The failed jobs are re-run only when every
  failed job of attempt 2 is a refusal by the same rules as on attempt 1, and the job of the same name in attempt 1
  was a refusal by those rules, with its own complete log. Any other failed job on attempt 2, a job name found
  more or less than once in either attempt, or any gap in the attempt-1 evidence means no re-run; there is no
  single-job re-run on attempt 2. The newest-run check (N-P51) applies again. The decision line names the attempt
  and says that this is the second and last automatic re-run. Cost: at most one more runner job per refused job,
  and one more retry run that reads the jobs and logs. A refusal on attempt 3 still needs the lead's word for a
  hand re-run. What counts as a refusal, the install scripts and the port check are unchanged.
- **Job ids must be digits (LD-P28).** A job id goes into a log URL and a log file name, so the step fetches a log
  only for an id made of digits. Any other id of a failed job is not fetched; the step prints one line saying a
  job id was rejected (without the value) and sets the decision to no re-run for the whole run. The decision
  script refuses such an id on its own as well: a failed job whose id is not a positive integer, in the current
  attempt or (on attempt 2) in attempt 1, means no re-run, never that job being left out of the "every failed job
  is a refusal" test, and the script reads no log file for it. Tests in `preflight-retry-decide.test.ts` and
  `preflight-retry-offline.test.ts` show no re-run for such ids; the mutations are in the PR body.
- **Stalled package downloads in native-install (N-P47).** Two native-install jobs (PR #107 and PR #108) stopped
  producing output during the installer's package download and were cancelled at their job time limit, so their
  diagnostics did not run. On PR #114 (head `6c41563c`) every job, on both architectures, showed that the runner
  image already sets `Acquire::Retries "1"` and 15-second `Acquire::http::Timeout` and `Acquire::https::Timeout`,
  in a place that apt reads after `/etc/apt/apt.conf.d/`. A runner-only override file in that directory was tried
  there, did not take (the harness checked the values and failed the step), and was withdrawn. The earlier stalls
  therefore happened with those limits already in force, and their cause is still unknown. The change kept is
  for evidence only, and it does not prevent stalls:
  - `scripts/ci/native-install-prepare.sh` prints the runner's own limits in one read-only line ("apt limits on
    this runner: ..."). It writes no apt settings, and nothing under `deploy/` changes; unit tests pin both.
  - "Diagnostics (on failure)" in all three jobs runs on `failure() || cancelled()`, so a job cancelled at its time
    limit still leaves evidence. No step time limit was added.
  - The diagnostics also print, each command limited to 20 seconds:
    - processes by command name only (no arguments), newest first, kernel threads left out, about 60 lines, so
      a stalled installer's whole process tree is kept and the runner's boot services drop off;
    - apt, apt-get, dpkg and apt download-method processes with their arguments;
    - apt's partial downloads;
    - the last 40 lines of the apt log;
    - the TCP state of connections owned by apt's download methods only ("none" when there are none), never the
      whole machine's connections.
  - Limits: a download failure is an ordinary step failure, not a pre-flight refusal, so it is not retried
    automatically and needs a hand re-run on the lead's word; and diagnostics now also run when a newer push
    cancels a run, which only adds log output.
- **MySQL client tools.** The test job installs the Oracle MySQL 8.4 client from the vendor APT repository
  (signing key fingerprint checked before it is trusted), because the backup module calls `mysqldump` /
  `mysql` 8.4 and the hosted runner image ships 8.0. This mirrors the install requirement in
  `docs/operations/INSTALL.md`.
- **CodeQL without code scanning.** GitHub accepts code-scanning uploads only on public repositories or
  private ones with GitHub Code Security. Until the repository variable `CODE_SCANNING_ENABLED` is set to
  `true`, the analysis still runs on every push and pull request, the SARIF file is kept as a workflow
  artifact for 30 days, and `scripts/ci/sarif-gate.mjs` fails the job on any finding with
  `security-severity` 7.0 or higher. Dependency review needs the same GitHub feature and is skipped until
  the variable is set; `pnpm audit --prod` runs in every case.
- **Reviewed exceptions.** `.github/codeql-baseline.json` lists CodeQL findings accepted after review, each
  with a written justification; an entry that no longer matches a finding fails the gate so it gets removed.
  On pull requests CodeQL reports only findings on the changed lines, so unmatched entries are listed
  without failing there; the complete analysis on `main` enforces them.
  `.gitleaksignore` lists exact gitleaks fingerprints of synthetic test fixtures. Adding to either file is a
  security-relevant change and needs the same review as code.
