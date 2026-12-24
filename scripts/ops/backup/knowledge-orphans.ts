/**
 * Operator CLI — knowledge attachment rows whose file is absent from storage (LD-P4b).
 *
 * A backup refused with MISSING_STORAGE_OBJECT for `knowledge_article_attachments` cannot complete while such rows
 * exist, and an administrator cannot remove them from the application (removal only soft-deletes). This command
 * lists them and, on explicit request, removes them (download tickets first, one transaction).
 *
 * Runs with the INSTALLED release (current/dist/ops/knowledge-orphans.js; wrapper deploy/knowledge-orphans.sh), with
 * the application running or stopped. No upgrade is needed.
 *
 * Usage:
 *   tsx scripts/ops/backup/knowledge-orphans.ts            dry run (default): prints what would be removed
 *   tsx scripts/ops/backup/knowledge-orphans.ts --apply    asks for "REMOVE <count>" on standard input, then removes
 *
 * Output: one JSON object on stdout (attachment / article public ids, article slug, soft-deleted flag — never a
 * storage key or file name). Exit codes: 0 done · 1 refused or failed · 64 usage · 78 configuration.
 */
import { createInterface } from "node:readline/promises";
import mysql from "mysql2/promise";
import { connectionOptionsFromUrl } from "../../../server/db/connectionOptions.js";
import { KnowledgeOrphansRefusal, confirmationPhrase, runKnowledgeOrphans } from "../../../server/modules/backup/knowledgeOrphans.js";
import { assertNoSecretsInArgv, handleCliError, withBackupCliRuntime } from "./_runtime.js";

const USAGE = "Usage: knowledge-orphans [--apply]";

function parseKnowledgeOrphansArgs(argv: readonly string[]): { apply: boolean } | null {
  assertNoSecretsInArgv(argv);
  if (argv.length === 0) return { apply: false };
  if (argv.length === 1 && argv[0] === "--apply") return { apply: true };
  return null;
}

async function readConfirmation(count: number): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  try {
    process.stderr.write(`Type ${confirmationPhrase(count)} to remove ${String(count)} knowledge attachment row(s) without files: `);
    for await (const line of rl) return line;
    return "";
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  let args: { apply: boolean } | null;
  try {
    args = parseKnowledgeOrphansArgs(process.argv.slice(2));
  } catch (error) {
    return handleCliError("backup.knowledge_orphans", error);
  }
  if (!args) {
    process.stderr.write(`${USAGE}\n`);
    return 64;
  }
  const { apply } = args;
  try {
    return await withBackupCliRuntime(async (_backup, deps) => {
      const conn = await mysql.createConnection(connectionOptionsFromUrl(deps.config.databaseUrl));
      try {
        await conn.query("SET SESSION time_zone = '+00:00'");
        const report = await runKnowledgeOrphans(
          { conn, storage: deps.storage, storageDir: deps.config.storageDir, audit: deps.audit, logger: deps.logger, clock: deps.clock },
          { apply, confirm: readConfirmation },
        );
        console.log(JSON.stringify({ ok: true, operation: "backup.knowledge_orphans", ...report }));
        return 0;
      } catch (error) {
        if (error instanceof KnowledgeOrphansRefusal) {
          console.error(
            JSON.stringify({
              ok: false,
              operation: "backup.knowledge_orphans",
              reasonCode: error.reasonCode,
              safeMessage: error.safeMessage,
              detail: error.detail,
            }),
          );
          return 1;
        }
        throw error;
      } finally {
        await conn.end().catch(() => undefined);
      }
    });
  } catch (error) {
    return handleCliError("backup.knowledge_orphans", error);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 1;
  },
);
