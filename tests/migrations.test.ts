/**
 * Schema contract: the committed migrations must produce exactly the schema the application code declares.
 * A module that changes its Drizzle schema without `pnpm db:generate` fails here (and in the CI drift check).
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { createTestDb, type TestDb } from "./helpers/testDb.js";

const migrationsFolder = path.resolve(import.meta.dirname, "../migrations");
const journal = JSON.parse(readFileSync(path.join(migrationsFolder, "meta/_journal.json"), "utf8")) as { entries: { idx: number; tag: string }[] };
const statementsOf = (tag: string) =>
  readFileSync(path.join(migrationsFolder, `${tag}.sql`), "utf8")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter((statement) => statement.replace(/^\s*--.*$/gm, "").trim() !== "");

async function describeSchema(t: TestDb) {
  const [columns] = await t.pool.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS ty, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, EXTRA AS e, COLLATION_NAME AS co
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME <> '__drizzle_migrations'
      ORDER BY TABLE_NAME, COLUMN_NAME`,
    [t.name],
  );
  const [indexes] = await t.pool.query(
    `SELECT TABLE_NAME AS t, INDEX_NAME AS i, NON_UNIQUE AS nu, SEQ_IN_INDEX AS s, COLUMN_NAME AS c
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME <> '__drizzle_migrations'
      ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    [t.name],
  );
  const [foreignKeys] = await t.pool.query(
    `SELECT k.TABLE_NAME AS t, k.CONSTRAINT_NAME AS k, k.COLUMN_NAME AS c, k.REFERENCED_TABLE_NAME AS rt, k.REFERENCED_COLUMN_NAME AS rc,
            r.UPDATE_RULE AS u, r.DELETE_RULE AS d
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    [t.name],
  );
  return { columns, indexes, foreignKeys };
}

describe("migrations", () => {
  let declared: TestDb;
  let migrated: TestDb;

  beforeAll(async () => {
    declared = await createTestDb();
    migrated = await createTestDb({ schema: {} });
    const connection = await migrated.pool.getConnection();
    try {
      await migrate(drizzle(connection), { migrationsFolder });
    } finally {
      connection.release();
    }
  }, 120_000);

  afterAll(async () => {
    await declared?.cleanup();
    await migrated?.cleanup();
  });

  it("produce the same tables, columns, indexes and foreign keys as the declared schema", async () => {
    const want = await describeSchema(declared);
    const got = await describeSchema(migrated);
    expect((got.columns as unknown[]).length).toBeGreaterThan(400);
    expect(got.columns).toEqual(want.columns);
    expect(got.indexes).toEqual(want.indexes);
    expect(got.foreignKeys).toEqual(want.foreignKeys);
  });

  it("are idempotent when applied again", async () => {
    const connection = await migrated.pool.getConnection();
    try {
      await migrate(drizzle(connection), { migrationsFolder });
      const [rows] = await connection.query("SELECT COUNT(*) AS n FROM `__drizzle_migrations`");
      expect((rows as { n: number }[])[0]?.n).toBe(journal.entries.length);
    } finally {
      connection.release();
    }
  });

  it("0010 upgrades a populated 0009 database without rewriting legacy status or acceptance data", async () => {
    const upgraded = await createTestDb({ schema: {} });
    const previousFolder = mkdtempSync(path.join(tmpdir(), "rp-migrations-0009-"));
    try {
      const priorJournal = { ...journal, entries: journal.entries.filter(({ idx }) => idx <= 9) };
      expect(priorJournal.entries.at(-1)?.tag).toBe("0009_increment_09");
      mkdirSync(path.join(previousFolder, "meta"));
      writeFileSync(path.join(previousFolder, "meta", "_journal.json"), JSON.stringify(priorJournal));
      for (const { tag } of priorJournal.entries) {
        copyFileSync(path.join(migrationsFolder, `${tag}.sql`), path.join(previousFolder, `${tag}.sql`));
      }
      const connection = await upgraded.pool.getConnection();
      try {
        const db = drizzle(connection);
        const applied = async () => {
          const [rows] = await connection.query("SELECT `id`, `hash`, `created_at` FROM `__drizzle_migrations` ORDER BY `id`");
          return rows as { id: number; hash: string; created_at: number }[];
        };
        await migrate(db, { migrationsFolder: previousFolder });
        const priorMigrations = await applied();
        expect(priorMigrations).toHaveLength(priorJournal.entries.length);
        await connection.query(`
          INSERT INTO users (id, public_id, status, email_enc, email_index, name_enc)
          VALUES (101, '01AAAAAAAAAAAAAAAAAAAAAAAA', 'active', 'synthetic', REPEAT('a', 64), 'synthetic')
        `);
        await connection.query(`
          INSERT INTO order_workflows (id, public_id, workflow_key, name)
          VALUES (102, '01BBBBBBBBBBBBBBBBBBBBBBBB', 'synthetic', 'Synthetic workflow')
        `);
        await connection.query(`
          INSERT INTO order_workflow_versions (id, public_id, workflow_id, version_number, definition)
          VALUES (103, '01CCCCCCCCCCCCCCCCCCCCCCCC', 102, 1, JSON_OBJECT('format', 3))
        `);
        await connection.query(`
          INSERT INTO orders (id, public_id, reference, owner_user_id, project_name, workflow_version_id,
                              status_key, subtotal_minor, total_minor, currency)
          VALUES (104, '01DDDDDDDDDDDDDDDDDDDDDDDD', 'RP-A1B2-ZEUGRE-ICEQUE-001', 101, 'Ice Queen', 103, 'review', 2500, 2500, 'USD')
        `);
        await connection.query(`
          INSERT INTO order_status_catalog (id, public_id, \`key\`, staff_label, customer_label, tone, category, position)
          VALUES (105, '01EEEEEEEEEEEEEEEEEEEEEEEE', 'review', 'Staff review', 'In review', 'warning', 'waiting', 7)
        `);
        await connection.query(`
          INSERT INTO order_stage_progress (
            id, order_id, workflow_version_id, stage_key, state, opened_at, submitted_at, submitted_by_user_id,
            ack_policy, ack_text_sha256, ack_at, ack_by_user_id
          )
          VALUES (
            106, 104, 103, 'review', 'submitted', '2026-11-27 12:00:00.000', '2026-11-27 12:01:00.000',
            101, 'required', SHA2('Synthetic acknowledgement note.', 256), '2026-11-27 12:01:00.000', 101
          )
        `);
        await connection.query(`
          INSERT INTO policy_documents (id, public_id, slug, title)
          VALUES (107, '01FFFFFFFFFFFFFFFFFFFFFFFF', 'synthetic-policy', 'Synthetic policy')
        `);
        await connection.query(`
          INSERT INTO policy_versions (id, public_id, document_id, version_number, version_label, status, body_text, content_hash, effective_at)
          VALUES (108, '01GGGGGGGGGGGGGGGGGGGGGGGG', 107, 1, '1', 'published', 'Synthetic policy text.',
                  SHA2('Synthetic policy text.', 256), '2026-11-26 12:00:00.000')
        `);
        await connection.query("UPDATE policy_documents SET current_published_version_id = 108 WHERE id = 107");
        await connection.query(`
          INSERT INTO order_policy_acceptances (
            id, public_id, order_id, order_public_id, user_id, gate_key, workflow_version_id, policy_document_id,
            policy_version_id, policy_public_id, policy_version_number, text_sha256, signature_mode, accepted_at, request_id
          )
          VALUES (
            109, '01HHHHHHHHHHHHHHHHHHHHHHHH', 104, '01DDDDDDDDDDDDDDDDDDDDDDDD', 101, 'order_start', 103, 107,
            108, '01FFFFFFFFFFFFFFFFFFFFFFFF', 1, SHA2('Synthetic policy text.', 256), 'checkbox',
            '2026-11-27 12:00:00.000', 'synthetic-request'
          )
        `);
        const readRows = async () => {
          const [statuses] = await connection.query("SELECT * FROM order_status_catalog WHERE id = 105");
          const [stages] = await connection.query("SELECT * FROM order_stage_progress WHERE id = 106");
          const [acceptances] = await connection.query("SELECT * FROM order_policy_acceptances WHERE id = 109");
          return {
            statuses: statuses as Record<string, unknown>[],
            stages: stages as Record<string, unknown>[],
            acceptances: acceptances as Record<string, unknown>[],
          };
        };
        const before = await readRows();
        expect(before.statuses).toHaveLength(1);
        expect(before.stages).toHaveLength(1);
        expect(before.acceptances).toHaveLength(1);
        const expected = {
          statuses: [{ ...before.statuses[0], color: null }],
          stages: [{ ...before.stages[0], ack_source: null, ack_policy_acceptance_public_id: null, ack_policy_version: null }],
          acceptances: [{ ...before.acceptances[0], stage_key: null }],
        };

        await migrate(db, { migrationsFolder });
        expect(await readRows()).toEqual(expected);
        const upgradedMigrations = await applied();
        expect(upgradedMigrations.slice(0, priorMigrations.length)).toEqual(priorMigrations);
        expect(upgradedMigrations).toHaveLength(journal.entries.length);
        await migrate(db, { migrationsFolder });
        expect(await applied()).toEqual(upgradedMigrations);
        expect(await readRows()).toEqual(expected);
      } finally {
        connection.release();
      }
    } finally {
      rmSync(previousFolder, { recursive: true, force: true });
      await upgraded.cleanup();
    }
  }, 120_000);

  it("0020 (increment 23) upgrades a populated 0019 database: every new column is NULL and behaviour is unchanged", async () => {
    const upgraded = await createTestDb({ schema: {} });
    const previousFolder = mkdtempSync(path.join(tmpdir(), "rp-migrations-0019-"));
    try {
      const priorJournal = { ...journal, entries: journal.entries.filter(({ idx }) => idx <= 19) };
      expect(priorJournal.entries.at(-1)?.tag).toBe("0019_increment_21_copy_sequence");
      mkdirSync(path.join(previousFolder, "meta"));
      writeFileSync(path.join(previousFolder, "meta", "_journal.json"), JSON.stringify(priorJournal));
      for (const { tag } of priorJournal.entries) copyFileSync(path.join(migrationsFolder, `${tag}.sql`), path.join(previousFolder, `${tag}.sql`));
      const connection = await upgraded.pool.getConnection();
      try {
        const db = drizzle(connection);
        await migrate(db, { migrationsFolder: previousFolder });
        await connection.query(`
          INSERT INTO users (id, public_id, status, email_enc, email_index, name_enc, mfa_method)
          VALUES (201, '01FFFFFFFFFFFFFFFFFFFFFFFF', 'active', 'synthetic', REPEAT('b', 64), 'synthetic', 'email')
        `);
        await connection.query(`
          INSERT INTO user_sessions (id, public_id, user_id, token_hash, csrf_secret_enc, authenticated_at, last_seen_at, absolute_expires_at, step_up_proof)
          VALUES (202, '01GGGGGGGGGGGGGGGGGGGGGGGG', 201, REPEAT('c', 64), 'synthetic', NOW(3), NOW(3), NOW(3) + INTERVAL 1 DAY, 'email')
        `);
        await connection.query(`INSERT INTO assurance_accounts (id, public_id, user_id) VALUES (203, '01HHHHHHHHHHHHHHHHHHHHHHHH', 201)`);
        await migrate(db, { migrationsFolder });
        const [userRows] = await connection.query("SELECT `mfa_method` AS m, `mfa_choice_pending_since` AS p, `mfa_change_cooling_until` AS c FROM `users` WHERE `id` = 201");
        expect(userRows).toEqual([{ m: "email", p: null, c: null }]);
        const [sessionRows] = await connection.query("SELECT `step_up_proof` AS s, `step_up_factor` AS f, `mfa_pending_kind` AS k, `mfa_pending_method` AS pm FROM `user_sessions` WHERE `id` = 202");
        expect(sessionRows).toEqual([{ s: "email", f: null, k: null, pm: null }]);
        const [accountRows] = await connection.query("SELECT `mfa_self_change_times` AS t, `mfa_method_changed_at` AS a, `mfa_method_change_source` AS src FROM `assurance_accounts` WHERE `id` = 203");
        // LA2: no change recorded since this upgrade → lastChange is null for every existing account.
        expect(accountRows).toEqual([{ t: null, a: null, src: null }]);
        // The pending pair is all-or-nothing (CHECK user_sessions_mfa_pending_ck).
        await expect(connection.query("UPDATE `user_sessions` SET `mfa_pending_kind` = 'first_choice' WHERE `id` = 202")).rejects.toThrow();
        await connection.query("UPDATE `user_sessions` SET `mfa_pending_kind` = 'self_change', `mfa_pending_method` = 'both' WHERE `id` = 202");
      } finally {
        connection.release();
      }
    } finally {
      rmSync(previousFolder, { recursive: true, force: true });
      await upgraded.cleanup();
    }
  }, 120_000);

  it("0001 and every later migration upgrade a baseline database that already holds orders and catalog rows", async () => {
    const upgraded = await createTestDb({ schema: {} });
    try {
      const connection = await upgraded.pool.getConnection();
      try {
        for (const statement of statementsOf("0000_baseline")) await connection.query(statement);
        await connection.query("SET FOREIGN_KEY_CHECKS = 0");
        await connection.query(
          "INSERT INTO `orders` (`public_id`,`reference`,`owner_user_id`,`project_name`,`workflow_version_id`,`status_key`,`total_minor`,`currency`) VALUES ('01AAAAAAAAAAAAAAAAAAAAAAAA','RP-TEST-000001',1,'Existing order',1,'submitted',2500,'USD')",
        );
        await connection.query(
          "INSERT INTO `catalog_product_versions` (`public_id`,`product_id`,`version_number`,`name`,`features`,`price_minor`,`currency`) VALUES ('01BBBBBBBBBBBBBBBBBBBBBBBB',1,1,'Existing product',JSON_ARRAY('a'),2500,'USD')",
        );
        await connection.query(
          "INSERT INTO `order_line_items` (`public_id`,`order_id`,`name`,`features`,`unit_price_minor`,`currency`,`quantity`,`line_total_minor`) VALUES ('01CCCCCCCCCCCCCCCCCCCCCCCC',1,'Existing item',JSON_ARRAY('a'),2500,'USD',1,2500)",
        );
        await connection.query("SET FOREIGN_KEY_CHECKS = 1");
        for (const statement of statementsOf("0001_offerings_and_production_dispatch")) await connection.query(statement);
        const [orders] = await connection.query("SELECT `subtotal_minor` AS s, `discount_minor` AS d, `total_minor` AS t, `discount_label` AS l FROM `orders`");
        expect((orders as { s: number | string; d: number | string; t: number | string; l: string | null }[]).map((r) => [Number(r.s), Number(r.d), Number(r.t), r.l])).toEqual([[2500, 0, 2500, null]]);
        const [versions] = await connection.query("SELECT JSON_LENGTH(`deliverables`) AS n, `outcome` AS o, `timeline` AS tl FROM `catalog_product_versions`");
        expect(versions).toEqual([{ n: 0, o: "", tl: "" }]);
        const [items] = await connection.query("SELECT JSON_LENGTH(`deliverables`) AS n, `packet_number` AS p, `tier` AS t FROM `order_line_items`");
        expect(items).toEqual([{ n: 0, p: null, t: null }]);
        // 0002 (increment 03) is additive: it must apply on top of a database that already holds rows and leave them as they were.
        for (const statement of statementsOf("0002_integrations_mail_sso_automations")) await connection.query(statement);
        const [after] = await connection.query("SELECT `reference` AS r, `total_minor` AS t, `workflow_version_id` AS w FROM `orders`");
        expect((after as { r: string; t: number | string; w: number | string }[]).map((r) => [r.r.startsWith("RP-TEST"), Number(r.t)])).toEqual([[true, 2500]]);
        // Every later migration (increment 04 onwards) is additive too: apply each in journal order on top of the same rows.
        for (const entry of journal.entries.filter((item) => item.idx >= 3).sort((a, b) => a.idx - b.idx)) {
          for (const statement of statementsOf(entry.tag)) await connection.query(statement);
        }
        const [lineItems] = await connection.query("SELECT COUNT(*) AS n FROM `order_line_items`");
        expect(Number((lineItems as { n: number | string }[])[0]?.n)).toBe(1);
        const [later] = await connection.query("SELECT `reference` AS r, `total_minor` AS t FROM `orders`");
        expect((later as { r: string; t: number | string }[]).map((r) => [r.r.startsWith("RP-TEST"), Number(r.t)])).toEqual([[true, 2500]]);
      } finally {
        connection.release();
      }
      // The upgraded database has exactly the declared shape.
      const want = await describeSchema(declared);
      const got = await describeSchema(upgraded);
      expect(got.columns).toEqual(want.columns);
      expect(got.indexes).toEqual(want.indexes);
    } finally {
      await upgraded.cleanup();
    }
  }, 120_000);

  it("include the security-relevant columns later code depends on", async () => {
    const [rows] = await migrated.pool.query(
      `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND COLUMN_NAME IN ('totp_failures','totp_locked_until','interruption_pending')`,
      [migrated.name],
    );
    expect((rows as { c: string }[]).map((r) => r.c).sort()).toEqual(["interruption_pending", "totp_failures", "totp_locked_until"]);
  });
});
