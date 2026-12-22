/**
 * Regression for the MySQL driver and its SQL escaping library. Awkward values must round-trip byte for byte
 * through the normal Drizzle parameterised insert, select and WHERE match on real MySQL, using the production
 * pool settings (createDatabase). This test owns a temporary table in an isolated test database. Synthetic values only.
 */
import { asc, eq, sql } from "drizzle-orm";
import { int, mysqlTable, text, varchar } from "drizzle-orm/mysql-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../server/db/client.js";
import { createTestDb, type TestDb } from "./helpers/testDb.js";

const probe = mysqlTable("sql_escaping_probe", {
  id: int("id").autoincrement().primaryKey(),
  label: varchar("label", { length: 40 }).notNull(),
  value: text("value").notNull(),
});

const VALUES: ReadonlyArray<readonly [string, string]> = [
  ["single_quote", "it's"],
  ["double_quote", 'say "hi"'],
  ["backslash", "C:\\temp\\file"],
  ["backslash_quote", "end\\'"],
  ["backslash_double_quote", 'end\\"'],
  ["trailing_backslash", "trail\\"],
  ["nul", "a\u0000b"],
  ["newline", "line1\nline2"],
  ["carriage_return", "line1\r\nline2\r"],
  ["ctrl_z", "a\u001ab"],
  ["percent_underscore", "100%_done_%"],
  ["multibyte", "Grüße, 東京, Ελληνικά"],
  ["emoji", "parcel \u{1F4E6} ok \u{1F44D}\u{1F3FD}"],
  ["injection", "' OR 1=1 -- "],
  ["injection_stacked", "x'); DROP TABLE sql_escaping_probe; -- "],
  ["injection_backslash", "\\' OR '1'='1"],
];

let t: TestDb;
let handle: DatabaseHandle;
beforeAll(async () => {
  t = await createTestDb({ schema: { probe } });
  handle = createDatabase(t.url, 2);
});
afterAll(async () => {
  await handle?.close();
  await t?.cleanup();
});

describe("SQL escaping through Drizzle on real MySQL", () => {
  it("round-trips every awkward value byte for byte and leaves exactly the expected rows", async () => {
    const { db } = handle;
    for (const [label, value] of VALUES) await db.insert(probe).values({ label, value });

    const rows = await db.select().from(probe).orderBy(asc(probe.id));
    expect(rows.map((row) => row.label)).toEqual(VALUES.map(([label]) => label));
    for (const [index, [label, value]] of VALUES.entries()) {
      const stored = rows[index]!;
      expect(stored.label).toBe(label);
      expect(Buffer.from(stored.value, "utf8").equals(Buffer.from(value, "utf8"))).toBe(true);
    }

    // The server stored the same bytes the client sent (not just a symmetric decode).
    const hex = await db.select({ label: probe.label, hex: sql<string>`hex(${probe.value})` }).from(probe).orderBy(asc(probe.id));
    expect(hex.map((row) => row.hex.toLowerCase())).toEqual(VALUES.map(([, value]) => Buffer.from(value, "utf8").toString("hex")));

    // A parameterised WHERE on each value matches exactly its own row. Compared under utf8mb4_bin: the
    // database's default accent/case-insensitive collation treats some control characters as ignorable, so
    // "a\0b" and "a\x1ab" compare equal there; that is collation, not escaping.
    for (const [label, value] of VALUES) {
      const matched = await db.select({ label: probe.label }).from(probe)
        .where(sql`${probe.value} COLLATE utf8mb4_bin = ${value}`);
      expect(matched.map((row) => row.label)).toEqual([label]);
    }
    // The ordinary eq() binding finds every value too (its own row is always among the matches).
    for (const [label, value] of VALUES) {
      const matched = await db.select({ label: probe.label }).from(probe).where(eq(probe.value, value));
      expect(matched.map((row) => row.label)).toContain(label);
    }

    const [count] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(probe);
    expect(count!.n).toBe(VALUES.length);
    const [tables] = await t.pool.query("SHOW TABLES") as unknown as [Record<string, string>[]];
    expect(tables.map((row) => Object.values(row)[0])).toEqual(["sql_escaping_probe"]);
  });
});
