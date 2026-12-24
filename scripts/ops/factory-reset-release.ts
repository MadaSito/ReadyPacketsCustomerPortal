/**
 * Release a started factory reset that cannot be continued from the web (contract A4), from a private host terminal.
 * No web listener. It never turns maintenance off, deletes, restores or starts anything.
 * Exit codes: 0 released · 1 refused or failed · 64 usage/confirmation · 78 configuration.
 */
import readline from "node:readline";
import { ConfigError, loadConfig } from "../../server/config/env.js";
import { createContainer } from "../../server/container.js";
import { DomainError } from "../../server/core/errors.js";
import { newRequestContext, runWithRequestContext } from "../../server/core/requestContext.js";
import { canonicalHost, describeOpenRun, releaseFactoryReset, RELEASE_WORD } from "./lib/factoryResetRelease.js";

async function ask(questions: string[]): Promise<(string | undefined)[]> {
  const prompt = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    const input = prompt[Symbol.asyncIterator]();
    const answers: (string | undefined)[] = [];
    for (const q of questions) {
      process.stderr.write(q);
      answers.push((await input.next()).value as string | undefined);
    }
    return answers;
  } finally {
    prompt.close();
  }
}

async function main(): Promise<number> {
  if (process.argv.length > 2) {
    console.error("Usage: node dist/ops/factory-reset-release.js");
    return 64;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
    console.error("Releasing a factory reset requires a private interactive terminal; do not pipe input or redirect output.");
    return 64;
  }
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(error instanceof ConfigError ? error.message : "Configuration could not be loaded.");
    return 78;
  }
  const request = newRequestContext("cli");
  const container = createContainer(config);
  try {
    const { services } = container;
    await services.platform.assertSchemaContract();
    const open = await describeOpenRun(services);
    if (!open) {
      console.error("No factory reset is open. Nothing was changed.");
      return 1;
    }
    const host = canonicalHost(services);
    process.stderr.write(`Open factory reset ${open.runId}: state ${open.state}, stage ${open.stage ?? "-"}, confirmed ${open.confirmedAt}.\n`);
    process.stderr.write(`Removed so far: ${JSON.stringify(open.removedSoFar)}\n`);
    process.stderr.write(`Portal host: ${host}. Abandoning keeps maintenance on and keeps the partial report.\n`);
    const [typedHost, typedWord] = await ask(["Retype the portal host exactly: ", `Type ${RELEASE_WORD} to release the reset: `]);
    if ((typedHost ?? "").trim().toLowerCase() !== host || (typedWord ?? "").trim() !== RELEASE_WORD) {
      console.error("The host or the word did not match. Nothing was changed.");
      return 64;
    }
    const result = await runWithRequestContext(request, () => releaseFactoryReset(services, typedHost!, typedWord!));
    process.stderr.write(`Released ${result.runId} at stage ${result.stage} (${request.requestId}). `
      + `${result.noticesQueued} administrator notice(s) queued. Maintenance is still on.\n`);
    return 0;
  } catch (error) {
    const message = error instanceof DomainError ? error.safeMessage : "Unexpected release error.";
    console.error(`Release did not complete (${request.requestId}): ${message}`);
    return 1;
  } finally {
    await container.close().catch(() => undefined);
  }
}

main().then(
  (code) => { process.exitCode = code; },
  () => { console.error("Factory reset release failed."); process.exitCode = 1; },
);
