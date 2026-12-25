// N-P47: apt download limits are written by the CI harness on the runner only, never by the installer, and the
// native-install diagnostics also run when a job is cancelled (for example at its time limit).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(repo, path), "utf8");
const SETTINGS = "/etc/apt/apt.conf.d/99-readypackets-ci-runner-only";
const NAME = "99-readypackets-ci-runner-only";
const prepare = read("scripts/ci/native-install-prepare.sh");
const run = read("scripts/ci/native-install-run.sh");
const native = read(".github/workflows/native-install.yml");

function filesUnder(dir: string): string[] {
  return readdirSync(resolve(repo, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(resolve(repo, path)).isDirectory() ? filesUnder(path) : [path];
  });
}

const settingsBody = () => {
  const match = prepare.match(/^cat > "\$apt_ci_settings" <<'APT_CI_SETTINGS'\n([\s\S]*?)^APT_CI_SETTINGS$/m);
  expect(match).not.toBeNull();
  return match?.[1] ?? "";
};

describe("apt limits for the CI runner only (N-P47)", () => {
  it("writes exactly these settings to a file whose name says it is for the CI runner only", () => {
    expect(prepare).toContain(`readonly apt_ci_settings=${SETTINGS}\n`);
    expect(prepare.match(/apt_ci_settings=/g)).toHaveLength(1);
    expect(settingsBody()).toBe(
      "// Written by scripts/ci/native-install-prepare.sh on a CI runner only; not part of the installer.\n" +
        'Acquire::http::Timeout "60";\n' +
        'Acquire::https::Timeout "60";\n' +
        'Acquire::Retries "3";\n',
    );
    expect(prepare).toContain('echo "apt settings for this CI runner only: $apt_ci_settings"\n');
  });

  it("writes them only after the CI-runner check and before the first apt command", () => {
    const guard = prepare.indexOf("[[ ${GITHUB_ACTIONS:-} == true ]] ||");
    const write = prepare.indexOf('cat > "$apt_ci_settings"');
    const firstApt = prepare.search(/^[^#\n]*\bapt-get\b/m);
    expect(guard).toBeGreaterThan(0);
    expect(write).toBeGreaterThan(guard);
    expect(firstApt).toBeGreaterThan(write);
    // The step fails unless apt reports the new values.
    expect(prepare).toContain(`[[ $limits == "retries='3' http='60' https='60' " ]] ||`);
  });

  it("refuses to run anywhere but a CI runner", () => {
    const result = spawnSync("bash", [resolve(repo, "scripts/ci/native-install-prepare.sh"), "a", "b"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", GITHUB_ACTIONS: "" },
    });
    // Not root: the usage check stops it; as root without GITHUB_ACTIONS=true the CI check does. Either way it
    // exits before anything is written.
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("apt settings for this CI runner only");
  });

  it.skipIf(spawnSync("apt-config", ["--version"]).status !== 0)("is a file apt reads with the intended values", () => {
    const file = join(mkdtempSync(join(tmpdir(), "np47-")), NAME);
    writeFileSync(file, settingsBody());
    const result = spawnSync(
      "apt-config",
      ["-c", file, "shell", "retries", "Acquire::Retries", "http", "Acquire::http::Timeout", "https", "Acquire::https::Timeout"],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n").join(" ") + " ").toBe("retries='3' http='60' https='60' ");
  });

  it("is never written or read by anything under deploy/, and only the harness writes it", () => {
    for (const path of filesUnder("deploy")) {
      const text = readFileSync(resolve(repo, path), "latin1");
      expect(text, path).not.toContain(NAME);
      expect(text, path).not.toContain("apt.conf.d");
      expect(text, path).not.toMatch(/Acquire::/);
    }
    const writers = filesUnder("scripts").filter(
      (path) => !path.endsWith(".test.ts") && readFileSync(resolve(repo, path), "latin1").includes("APT_CI_SETTINGS"),
    );
    expect(writers).toEqual(["scripts/ci/native-install-prepare.sh"]);
    // The harness script is used only by the native-install workflow.
    for (const path of filesUnder(".github/workflows")) {
      const uses = readFileSync(resolve(repo, path), "utf8").includes("native-install-prepare.sh");
      expect(uses, path).toBe(path === ".github/workflows/native-install.yml");
    }
  });
});

describe("native-install diagnostics on a failure or a cancel (N-P47)", () => {
  it("runs the diagnostics step of every job on failure() || cancelled()", () => {
    expect(native.match(/^ {6}- name: Diagnostics \(on failure\)\n {8}if: failure\(\) \|\| cancelled\(\)\n/gm)).toHaveLength(3);
    expect(native).not.toMatch(/^ {8}if: failure\(\)\n/m);
  });

  it("adds no step time limit: only the three job limits", () => {
    expect([...native.matchAll(/^( *)timeout-minutes:/gm)].map(([, indent = ""]) => indent.length)).toEqual([4, 4, 4]);
  });

  it("prints apt and network state in the diagnostics, each command bounded", () => {
    const diagnostics = run.slice(run.indexOf("    diagnostics)"), run.indexOf("    *) echo"));
    for (const heading of [
      "apt and dpkg processes",
      "apt partial downloads",
      "apt settings for this CI runner only",
      "apt log (last 40 lines)",
      "network connections (TCP state)",
    ]) {
      expect(diagnostics).toContain(`printf '\\n--- ${heading}\\n'`);
    }
    expect(diagnostics).toContain(`timeout 20 cat ${SETTINGS} 2>/dev/null || true`);
    expect(diagnostics).toContain("timeout 20 ss -Htinp state established || true");
    // Only apt, apt-get, dpkg and apt's download methods, so other processes' arguments stay out of the log;
    // "[a]pt" keeps grep from listing itself.
    expect(diagnostics).toContain(String.raw`| grep -E '(^|[ /])(apt|apt-get|dpkg)( |$)|/usr/lib/[a]pt/methods/' || true`);
    expect(diagnostics.match(/^ {8}timeout 20 /gm)).toHaveLength(5);
  });
});
