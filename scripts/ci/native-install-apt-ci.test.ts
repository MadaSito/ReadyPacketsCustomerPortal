// N-P47: the CI harness only reads the runner's own apt download limits (it writes no apt settings), the
// installer is not touched, and the native-install diagnostics also run when a job is cancelled (for example at
// its time limit) and show what was running.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(repo, path), "utf8");
const prepare = read("scripts/ci/native-install-prepare.sh");
const run = read("scripts/ci/native-install-run.sh");
const native = read(".github/workflows/native-install.yml");

function filesUnder(dir: string): string[] {
  return readdirSync(resolve(repo, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(resolve(repo, path)).isDirectory() ? filesUnder(path) : [path];
  });
}

describe("apt limits on the native-install runner are only read (N-P47)", () => {
  it("prints the runner's own apt limits with one read-only line", () => {
    // A whole line of its own, so a commented-out copy does not count.
    expect(prepare.split("\n")).toContain(
      `echo "apt limits on this runner: $(apt-config shell retries Acquire::Retries http Acquire::http::Timeout https Acquire::https::Timeout | tr '\\n' ' ')"`,
    );
    expect(prepare.match(/apt-config/g)).toHaveLength(1);
  });

  it("writes no apt settings: the only /etc/apt path is the existing universe switch in the package sources", () => {
    expect(prepare).not.toMatch(/apt\.conf/);
    expect(prepare).not.toMatch(/Acquire::\S+ "/);
    const etcApt = prepare.split("\n").filter((line) => line.includes("/etc/apt"));
    expect(etcApt).toEqual(["    sources=/etc/apt/sources.list.d/ubuntu.sources"]);
    // That file is only edited in the "without-universe" mode, as before N-P47.
    expect(prepare).toContain("if [[ ${3:-} == without-universe ]]; then\n    sources=/etc/apt/sources.list.d/ubuntu.sources\n");
    expect(run).not.toMatch(/apt\.conf|Acquire::/);
  });

  it("leaves the installer alone: nothing under deploy/ sets apt download limits", () => {
    for (const path of filesUnder("deploy")) {
      const text = readFileSync(resolve(repo, path), "latin1");
      expect(text, path).not.toContain("apt.conf.d");
      expect(text, path).not.toMatch(/Acquire::/);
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

  it("prints what was running, apt state and only apt's own connections, each command bounded", () => {
    const diagnostics = run.slice(run.indexOf("    diagnostics)"), run.indexOf("    *) echo"));
    const headings = [...diagnostics.matchAll(/printf '\\n--- (.+?)\\n'/g)].map(([, heading]) => heading);
    expect(headings.slice(-5)).toEqual([
      "processes by command name, newest first (kernel threads left out)",
      "apt and dpkg processes",
      "apt partial downloads",
      "apt log (last 40 lines)",
      "connections of apt download methods (TCP state)",
    ]);
    // Command names only (comm, never args), newest first (shortest elapsed), about 60 lines.
    expect(diagnostics).toContain(
      "timeout 20 ps --ppid 2 -p 2 --deselect -o pid,ppid,etime,stat,comm --sort=etimes | head -n 61 || true",
    );
    // Arguments only for apt, apt-get, dpkg and apt's download methods; "[a]pt" keeps grep from listing itself.
    expect(diagnostics).toContain(String.raw`| grep -E '(^|[ /])(apt|apt-get|dpkg)( |$)|/usr/lib/[a]pt/methods/' || true`);
    // TCP state only for sockets of processes named http or https (apt's methods), "none" when there are none.
    expect(diagnostics).toContain(String.raw`apt_sockets=$(timeout 20 ss -Htinp state established | grep -A1 -E 'users:\(\("https?",' || true)`);
    expect(diagnostics).toContain(`printf '%s\\n' "\${apt_sockets:-none}"`);
    // No other connection dump: the only other ss call is the existing list of listening ports.
    expect([...diagnostics.matchAll(/\bss -H\S*/g)].map(([flags]) => flags)).toEqual(["ss -Hltnp", "ss -Htinp"]);
    expect(diagnostics).not.toContain("99-readypackets-ci-runner-only");
    expect(diagnostics.match(/timeout 20 /g)).toHaveLength(5);
  });
});
