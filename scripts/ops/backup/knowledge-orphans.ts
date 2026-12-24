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
 *   tsx scripts/ops/backup/knowledge-orphans.ts --apply --assert-storage-mounted
 *       LAST RESORT (LD-P5c), terminal only: when no witness file older than the rows without files exists, the
 *       operator asserts that RP_STORAGE_DIR is the mounted storage volume. Prints the mount source and filesystem
 *       type (from /proc/self/mountinfo) and then asks for a second phrase "MOUNTED <RP_STORAGE_DIR> REMOVE <count>".
 *
 * Output: one JSON object on stdout (attachment / article public ids, article slug, soft-deleted flag — never a
 * storage key or file name). Exit codes: 0 done · 1 refused or failed · 64 usage · 78 configuration.
 */
import { createInterface } from "node:readline/promises";
import mysql from "mysql2/promise";
import { connectionOptionsFromUrl } from "../../../server/db/connectionOptions.js";
import {
  KnowledgeOrphansRefusal,
  assertionPhrase,
  confirmationPhrase,
  runKnowledgeOrphans,
  type StorageMountInfo,
} from "../../../server/modules/backup/knowledgeOrphans.js";
import { assertNoSecretsInArgv, handleCliError, withBackupCliRuntime } from "./_runtime.js";

const USAGE = "Usage: knowledge-orphans [--apply [--assert-storage-mounted]]";
const ASSERT_FLAG = "--assert-storage-mounted";

interface Args { apply: boolean; assertStorage: boolean }

function parseKnowledgeOrphansArgs(argv: readonly string[]): Args | null {
  assertNoSecretsInArgv(argv);
  const set = new Set(argv);
  if (set.size !== argv.length || argv.some((a) => a !== "--apply" && a !== ASSERT_FLAG)) return null;
  const args = { apply: set.has("--apply"), assertStorage: set.has(ASSERT_FLAG) };
  // The assertion is apply-only.
  if (args.assertStorage && !args.apply) return null;
  return args;
}

/** One line reader for the whole run, so a second answer is not lost when the first prompt's reader closes. */
function lineReader() {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  return {
    async ask(prompt: string): Promise<string> {
      process.stderr.write(prompt);
      const next = await lines.next();
      return next.done ? "" : String(next.value);
    },
    close: () => rl.close(),
  };
}

function describeMount(mount: StorageMountInfo): string {
  if (mount.undetermined !== null) {
    return (
      `The mount of ${mount.storageDir} could NOT be determined: ${mount.undetermined}. Check it yourself (findmnt -T, df) before you continue.\n` +
      mount.warnings.slice(1).map((w) => `WARNING: ${w}.\n`).join("")
    );
  }
  return (
    `${mount.storageDir} (read from /proc/self/mountinfo inside the ops sandbox): mount point ${String(mount.mountPoint)}, ` +
    `source ${String(mount.source)}, filesystem type ${String(mount.fsType)}, device ${String(mount.device)}, ` +
    `root ${String(mount.root)}; the "/" filesystem is device ${String(mount.rootFilesystemDevice)}.\n` +
    mount.warnings.map((w) => `WARNING: ${w}.\n`).join("")
  );
}

async function main(): Promise<number> {
  let args: Args | null;
  try {
    args = parseKnowledgeOrphansArgs(process.argv.slice(2));
  } catch (error) {
    return handleCliError("backup.knowledge_orphans", error);
  }
  if (!args) {
    process.stderr.write(`${USAGE}\n`);
    return 64;
  }
  const { apply, assertStorage } = args;
  if (assertStorage && !process.stdin.isTTY) {
    process.stderr.write(`${ASSERT_FLAG} needs an interactive terminal.\n${USAGE}\n`);
    return 64;
  }
  try {
    return await withBackupCliRuntime(async (_backup, deps) => {
      const conn = await mysql.createConnection(connectionOptionsFromUrl(deps.config.databaseUrl));
      const reader = lineReader();
      try {
        await conn.query("SET SESSION time_zone = '+00:00'");
        const report = await runKnowledgeOrphans(
          { conn, storage: deps.storage, storageDir: deps.config.storageDir, audit: deps.audit, logger: deps.logger, clock: deps.clock },
          {
            apply,
            assertStorage,
            confirm: (count) =>
              reader.ask(`Type ${confirmationPhrase(count)} to remove ${String(count)} knowledge attachment row(s) without files: `),
            confirmAssertion: (count, mount) => {
              process.stderr.write(
                "LAST RESORT: no file older than these rows proves that RP_STORAGE_DIR is the storage volume.\n" + describeMount(mount),
              );
              return reader.ask(`If you have checked that this is the mounted storage volume and that it holds earlier files, type ${assertionPhrase(count, mount.storageDir)}: `);
            },
          },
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
        reader.close();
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
