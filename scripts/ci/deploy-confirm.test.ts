import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The typed confirmations of the install, upgrade and uninstall scripts (deploy/lib.sh `confirm`).
// The real function is run on a real pseudo-terminal, because it reads from /dev/tty, not from standard input.
const repo = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(repo, path), "utf8");
const QUESTION = "Type BACKUP-VERIFIED to continue, or EXIT to stop: ";
const STOP_QUESTION = "go back to the question: ";
const NOTE = "Fixture note: stopping leaves the fixture fenced.";

let dir = "";
let fixture = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rp-confirm-"));
  fixture = join(dir, "fixture.sh");
  writeFileSync(fixture, [
    "set -euo pipefail",
    "# Source the actual functions without reading a host's site configuration.",
    "source <(sed '/^load_site$/d' \"$1\")",
    "trap 'printf \"exit-status=%s\\n\" \"$?\"' EXIT",
    `confirm 'Proceed with the fixture?' BACKUP-VERIFIED '${NOTE}'`,
    "printf 'continued past the gate\\n'",
    "",
  ].join("\n"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Answers the prompts in order: each pair is [text to wait for, what to type]. "^D" presses Ctrl-D. */
function dialogue(...steps: Array<[string, string]>) {
  return spawnSync("python3", [
    resolve(repo, "scripts/ci/pty-dialogue.py"), "30", ...steps.flat(), "--", "bash", fixture, resolve(repo, "deploy/lib.sh"),
  ], { encoding: "utf8", timeout: 45_000 });
}
const asked = (out: string) => out.split(QUESTION).length - 1;

describe("deploy confirm()", () => {
  it("continues on the exact word, asking once", () => {
    const run = dialogue([QUESTION, "BACKUP-VERIFIED"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("continued past the gate\nexit-status=0");
    expect(asked(run.stdout)).toBe(1);
  });

  it("asks again after a misspelt word and after the wrong case, then continues without stopping the run", () => {
    const run = dialogue([QUESTION, "BACKUP-VERFIED"], [QUESTION, "backup-verified"], [QUESTION, "BACKUP-VERIFIED"]);
    expect(run.status).toBe(0);
    expect(asked(run.stdout)).toBe(3);
    expect(run.stdout).toContain("That does not match, so nothing was done. Type BACKUP-VERIFIED exactly as shown (capital letters), or EXIT to stop.");
    expect(run.stdout).toContain("That is the right word, but it must be typed in capital letters exactly as shown: BACKUP-VERIFIED");
    expect(run.stdout).not.toContain("ReadyPackets: ");
    expect(run.stdout).toContain("continued past the gate\nexit-status=0");
  });

  it("accepts the word with spaces around it, and never an empty answer", () => {
    const run = dialogue([QUESTION, ""], [QUESTION, "  BACKUP-VERIFIED  "]);
    expect(run.status).toBe(0);
    expect(asked(run.stdout)).toBe(2);
    expect(run.stdout).toContain("continued past the gate");
  });

  it("never treats a near miss as the word", () => {
    const run = dialogue(
      [QUESTION, "BACKUP-VERIFIED!"], [QUESTION, "BACKUP VERIFIED"], [QUESTION, "yes"], [QUESTION, "*"], [QUESTION, "^D"],
    );
    expect(run.status).toBe(1);
    expect(asked(run.stdout)).toBe(5);
    expect(run.stdout).not.toContain("continued past the gate");
  });

  it("EXIT explains what stopping leaves behind and stops only when EXIT is typed again", () => {
    const run = dialogue([QUESTION, "exit"], [STOP_QUESTION, "EXIT"]);
    expect(run.status).toBe(1);
    expect(run.stdout.indexOf(NOTE)).toBeGreaterThan(-1);
    expect(run.stdout.indexOf(NOTE)).toBeLessThan(run.stdout.indexOf("Stop now? Type EXIT again to stop"));
    expect(run.stdout).toContain("ReadyPackets: stopped at the BACKUP-VERIFIED confirmation, as you asked\nexit-status=1");
    expect(run.stdout).not.toContain("continued past the gate");
  });

  it("EXIT followed by Enter goes back to the question, and the run can still continue", () => {
    const run = dialogue([QUESTION, "EXIT"], [STOP_QUESTION, ""], [QUESTION, "BACKUP-VERIFIED"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Not stopped.");
    expect(asked(run.stdout)).toBe(2);
    expect(run.stdout).toContain("continued past the gate\nexit-status=0");
  });

  it("the stop question never continues the run, whatever is typed there", () => {
    const run = dialogue([QUESTION, "EXIT"], [STOP_QUESTION, "BACKUP-VERIFIED"], [QUESTION, "EXIT"], [STOP_QUESTION, "exit"]);
    expect(run.status).toBe(1);
    expect(run.stdout).not.toContain("continued past the gate");
  });

  it("stays case-sensitive even when the shell was told to ignore case", () => {
    const loose = join(dir, "loose.sh");
    writeFileSync(loose, `shopt -s nocasematch extglob\n${readFileSync(fixture, "utf8")}`);
    const run = spawnSync("python3", [
      resolve(repo, "scripts/ci/pty-dialogue.py"), "30", QUESTION, "backup-verified", QUESTION, "BACKUP-VERIFIE?", QUESTION, "^D",
      "--", "bash", loose, resolve(repo, "deploy/lib.sh"),
    ], { encoding: "utf8", timeout: 45_000 });
    expect(run.status).toBe(1);
    expect(asked(run.stdout)).toBe(3);
    expect(run.stdout).not.toContain("continued past the gate");
  });

  it("stops instead of looping when the terminal input ends", () => {
    const run = dialogue([QUESTION, "nope"], [QUESTION, "^D"]);
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("ReadyPackets: no answer from the terminal; nothing was confirmed\nexit-status=1");
  });

  it("stops when there is no terminal at all", () => {
    // setsid: a new session, so the fixture has no controlling terminal even when the tests are run from one.
    const run = spawnSync("setsid", ["--wait", "bash", fixture, resolve(repo, "deploy/lib.sh")], { encoding: "utf8", input: "BACKUP-VERIFIED\n", timeout: 20_000 });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no answer from the terminal; nothing was confirmed");
    expect(run.stdout).toBe("exit-status=1\n");
  });
});

describe("the confirmations in the deploy scripts", () => {
  it.each([
    ["deploy/upgrade.sh", "DRAINED", "Stopping here leaves the portal running: public traffic is not fenced and no service was stopped."],
    ["deploy/upgrade.sh", "BACKUP-VERIFIED", 'follow "Stopped at BACKUP-VERIFIED" in docs/operations/UPGRADE.md'],
    ["deploy/upgrade.sh", "REOPEN", 'follow "Stopped at REOPEN" in docs/operations/UPGRADE.md'],
    ["deploy/install.sh", "INSTALL", "Stopping here installs nothing"],
    ["deploy/uninstall.sh", "UNINSTALL", "Stopping here disables nothing"],
  ])("%s says what stopping at %s leaves behind", (file, word, note) => {
    const call = new RegExp(`^ *confirm .* ${word} \\\\\\n +'([^'\\n]+)'$`, "m").exec(read(file));
    expect(call?.[1]).toContain(note);
  });

  it("the recovery headings named by the upgrade prompts exist in the upgrade guide", () => {
    const guide = read("docs/operations/UPGRADE.md");
    expect(guide).toContain("**Stopped at `BACKUP-VERIFIED`**");
    expect(guide).toContain("**Stopped at `REOPEN`.**");
  });

  it("keeps the three upgrade gates skipped only by --yes", () => {
    const upgrade = read("deploy/upgrade.sh");
    expect(upgrade.match(/^if \(\(!assume_yes\)\); then\n(?: +printf .*\n)* +confirm /gm)).toHaveLength(3);
    expect(upgrade.match(/^ *confirm /gm)).toHaveLength(3);
  });
});
