/**
 * The committed migration journal: positions, tags and `when` values. The migrator skips an entry whose `when` is not
 * later than the last applied one, so a renumbered or merged migration with an earlier `when` would be silently
 * skipped on an upgraded database. This test fails first, before any database is involved.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migrationsFolder = path.resolve(import.meta.dirname, "../migrations");
const journal = JSON.parse(readFileSync(path.join(migrationsFolder, "meta/_journal.json"), "utf8")) as {
  entries: { idx: number; tag: string; when: number }[];
};

describe("migration journal", () => {
  it("has strictly increasing `when` values", () => {
    const out = journal.entries.flatMap((entry, i) => {
      const previous = journal.entries[i - 1];
      return previous && !(entry.when > previous.when) ? [`${previous.tag} (${previous.when}) >= ${entry.tag} (${entry.when})`] : [];
    });
    expect(out).toEqual([]);
  });

  it("numbers every entry by its position, with no gap", () => {
    const out = journal.entries.flatMap((entry, i) =>
      entry.idx === i && entry.tag.startsWith(`${String(i).padStart(4, "0")}_`) ? [] : [`${i}: ${entry.idx} ${entry.tag}`]);
    expect(out).toEqual([]);
  });
});
