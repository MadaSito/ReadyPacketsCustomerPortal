/**
 * Regression for the MySQL driver and its SQL escaping library. Awkward values must round-trip byte for byte
 * through the normal Drizzle parameterised insert, select and WHERE match on real MySQL, using the production
 * pool settings (createDatabase), and bound directly by the driver. This test owns temporary tables in an isolated test database. Synthetic values only.
 */
import { asc, eq, sql } from "drizzle-orm";
import { boolean, customType, datetime, int, mysqlTable, text, varchar } from "drizzle-orm/mysql-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabase, type DatabaseHandle } from "../server/db/client.js";
import { createTestDb, type TestDb } from "./helpers/testDb.js";

const probe = mysqlTable("sql_escaping_probe", {
  id: int("id").autoincrement().primaryKey(),
  label: varchar("label", { length: 40 }).notNull(),
  value: text("value").notNull(),
});

const bytes = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "varbinary(64)" });
const typedProbe = mysqlTable("sql_escaping_typed_probe", {
  id: int("id").autoincrement().primaryKey(),
  label: varchar("label", { length: 40 }).notNull(),
  bin: bytes("bin").notNull(),
  at: datetime("at", { mode: "date", fsp: 3 }).notNull(),
  flag: boolean("flag").notNull(),
});

const TYPED: ReadonlyArray<{ label: string; bin: Buffer; at: Date; flag: boolean }> = [
  { label: "quote_bytes", bin: Buffer.from("'\\\"\u0000\r\n\u001a", "utf8"), at: new Date("2026-01-02T03:04:05.678Z"), flag: true },
  { label: "high_bytes", bin: Buffer.from([0x00, 0x27, 0x5c, 0x80, 0xff, 0xfe, 0x22]), at: new Date("1999-12-31T23:59:59.999Z"), flag: false },
  { label: "empty_bytes", bin: Buffer.alloc(0), at: new Date("2038-01-19T03:14:08.001Z"), flag: true },
];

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
  t = await createTestDb({ schema: { probe, typedProbe } });
  handle = createDatabase(t.url, 2);
});
afterAll(async () => {
  await handle?.close();
  await t?.cleanup();
});

describe("SQL escaping through Drizzle on real MySQL", () => {
  it("round-trips every awkward value byte for byte and leaves exactly the expected rows", async () => {
    const { db } = handle;
    // Pin the driver path: Drizzle's insert and select go through pool.query (text protocol, client-side
    // escaping), not pool.execute. If Drizzle changes that, this test must be revisited.
    const query = vi.spyOn(handle.pool, "query");
    const execute = vi.spyOn(handle.pool, "execute");
    try {
      for (const [label, value] of VALUES) await db.insert(probe).values({ label, value });
      await db.select().from(probe).limit(1);
      expect(query.mock.calls.length).toBeGreaterThanOrEqual(VALUES.length + 1);
      expect(execute).not.toHaveBeenCalled();
    } finally { query.mockRestore(); execute.mockRestore(); }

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

    // The same values bound directly by the driver (pool.query, client-side escaping).
    for (const [, value] of VALUES) {
      const [direct] = await handle.pool.query("SELECT ? AS v", [value]) as unknown as [{ v: string }[]];
      expect(Buffer.from(direct[0]!.v, "utf8").equals(Buffer.from(value, "utf8"))).toBe(true);
    }

    const [count] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(probe);
    expect(count!.n).toBe(VALUES.length);
  });

  it("round-trips Buffer, Date and boolean parameters through Drizzle and the driver", async () => {
    const { db } = handle;
    for (const row of TYPED) await db.insert(typedProbe).values(row);
    const rows = await db.select().from(typedProbe).orderBy(asc(typedProbe.id));
    expect(rows.map((row) => row.label)).toEqual(TYPED.map((row) => row.label));
    for (const [index, expected] of TYPED.entries()) {
      const stored = rows[index]!;
      expect(Buffer.isBuffer(stored.bin) && stored.bin.equals(expected.bin)).toBe(true);
      expect(stored.at.toISOString()).toBe(expected.at.toISOString());
      expect(stored.flag).toBe(expected.flag);
      const [hex] = await t.pool.query("SELECT HEX(bin) AS h FROM sql_escaping_typed_probe WHERE id = ?", [stored.id]) as unknown as [{ h: string }[]];
      expect(hex[0]!.h.toLowerCase()).toBe(expected.bin.toString("hex"));
      // A parameterised WHERE on the Buffer finds exactly its own row.
      const matched = await db.select({ label: typedProbe.label }).from(typedProbe).where(eq(typedProbe.bin, expected.bin));
      expect(matched.map((row) => row.label)).toEqual([expected.label]);

      const [direct] = await handle.pool.query(
        "SELECT ? AS bin, CAST(? AS DATETIME(3)) AS at, ? AS flag", [expected.bin, expected.at, expected.flag],
      ) as unknown as [{ bin: Buffer; at: Date; flag: number }[]];
      expect(Buffer.isBuffer(direct[0]!.bin) && direct[0]!.bin.equals(expected.bin)).toBe(true);
      expect(direct[0]!.at.toISOString()).toBe(expected.at.toISOString());
      expect(direct[0]!.flag).toBe(expected.flag ? 1 : 0);
    }
    const [count] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(typedProbe);
    expect(count!.n).toBe(TYPED.length);
    const [tables] = await t.pool.query("SHOW TABLES") as unknown as [Record<string, string>[]];
    expect(tables.map((row) => Object.values(row)[0]).sort()).toEqual(["sql_escaping_probe", "sql_escaping_typed_probe"]);
  });
});
