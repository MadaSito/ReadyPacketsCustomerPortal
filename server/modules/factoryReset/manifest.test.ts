/**
 * Increment 25 (D5.3, D11.4, M1/M2 part 3): the factory-reset manifests must match the live schema and the source.
 * These tests fail when a table is unclassified, when a classified table no longer exists, when a foreign key from a
 * kept row to a removed table is not declared, or when a storage-key caller has no declared owner.
 * SYNTHETIC data only (no rows are written).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import {
  CONFIGURATION_ATOMIC_GROUPS,
  DELETE_ORDER,
  KEPT_ROW_REFERENCES,
  MANIFEST_VERSION,
  OBJECT_KEY_COLUMNS,
  STAGE_TABLES,
  TABLE_STAGES,
  NAMESPACES,
  OBJECT_OWNERS,
  TABLE_CLASSES,
  TABLE_MANIFEST,
  type TableClass,
} from "./manifest.js";
import { CATEGORIES, CATEGORY_LABELS, categoryOf, OWNER_COLUMNS } from "./categories.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const migrationsFolder = path.join(repoRoot, "migrations");
const modulesRoot = path.join(repoRoot, "server/modules");

const removing = (c: TableClass | undefined) => c === "REMOVE" || c === "REMOVE_OWNED";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

describe("factory reset manifest (live schema)", () => {
  let migrated: TestDb;
  let tables: string[];

  beforeAll(async () => {
    migrated = await createTestDb({ schema: {} });
    const connection = await migrated.pool.getConnection();
    try {
      await migrate(drizzle(connection), { migrationsFolder });
    } finally {
      connection.release();
    }
    const [rows] = await migrated.pool.query(
      "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME <> '__drizzle_migrations' ORDER BY TABLE_NAME",
      [migrated.name],
    );
    tables = (rows as { t: string }[]).map((r) => r.t);
  }, 180_000);

  afterAll(async () => {
    await migrated?.cleanup();
  });

  it("classifies every table the migrations create, exactly once", () => {
    const unclassified = tables.filter((t) => !(t in TABLE_MANIFEST));
    expect(unclassified, "tables without a factory-reset class (add them to manifest.ts and the contract appendix)").toEqual([]);
  });

  it("gives every changed table one preview category, and every REMOVE_OWNED table an owner column that exists", async () => {
    const changed = Object.entries(TABLE_MANIFEST).filter(([, e]) => e.class !== "KEEP").map(([t]) => t);
    expect(changed.filter((t) => categoryOf(t) === null)).toEqual([]);
    expect(Object.keys(TABLE_MANIFEST).filter((t) => TABLE_MANIFEST[t]!.class === "KEEP" && categoryOf(t) !== null)).toEqual([]);
    for (const c of CATEGORIES) expect(CATEGORY_LABELS[c], c).toMatch(/\S/u);
    const owned = Object.entries(TABLE_MANIFEST).filter(([, e]) => e.class === "REMOVE_OWNED").map(([t]) => t).sort();
    expect(Object.keys(OWNER_COLUMNS).sort(), "OWNER_COLUMNS must name exactly the REMOVE_OWNED tables").toEqual(owned);
    const [rows] = await migrated.pool.query(
      "SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?", [migrated.name]);
    const columns = new Set((rows as { t: string; c: string }[]).map((r) => `${r.t}.${r.c}`));
    const missing = Object.entries(OWNER_COLUMNS).filter(([t, spec]) => !columns.has(`${t}.${spec.column}`)
      || (spec.kind === "parent" && !(spec.parent in OWNER_COLUMNS)));
    expect(missing).toEqual([]);
  });

  it("names no table that does not exist", () => {
    const live = new Set(tables);
    const absent = Object.keys(TABLE_MANIFEST).filter((t) => !live.has(t));
    expect(absent, "classified but absent from the migrated schema").toEqual([]);
  });

  it("declares every foreign key from a kept row to a table the reset removes rows from", async () => {
    const [rows] = await migrated.pool.query(
      `SELECT k.TABLE_NAME AS t, k.COLUMN_NAME AS c, k.REFERENCED_TABLE_NAME AS rt, r.DELETE_RULE AS d
         FROM information_schema.KEY_COLUMN_USAGE k
         JOIN information_schema.REFERENTIAL_CONSTRAINTS r
           ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL`,
      [migrated.name],
    );
    const live = (rows as { t: string; c: string; rt: string; d: string }[])
      .filter((r) => !removing(TABLE_MANIFEST[r.t]?.class) && removing(TABLE_MANIFEST[r.rt]?.class))
      .map((r) => `${r.t}.${r.c} -> ${r.rt} (${r.d.toLowerCase()})`)
      .sort();
    const declared = KEPT_ROW_REFERENCES.map((r) => `${r.table}.${r.column} -> ${r.references} (${r.onDelete})`).sort();
    expect(live).toEqual(declared);
    // A cascade from a removed table into a kept row would delete kept data silently.
    expect(live.filter((e) => e.endsWith("(cascade)"))).toEqual([]);
  });

  it("lists every table the run acts on exactly once, child-first against the live foreign keys (D9.5)", async () => {
    const acted = Object.entries(TABLE_MANIFEST).filter(([, e]) => e.class !== "KEEP" && e.class !== "ERASE").map(([t]) => t).sort();
    expect([...DELETE_ORDER].sort()).toEqual(acted);
    expect(new Set(DELETE_ORDER).size).toBe(DELETE_ORDER.length);
    const [rows] = await migrated.pool.query(
      `SELECT TABLE_NAME AS t, REFERENCED_TABLE_NAME AS rt FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
      [migrated.name],
    );
    const position = new Map(DELETE_ORDER.map((t, i) => [t, i]));
    const stageOf = new Map(TABLE_STAGES.flatMap((s, i) => STAGE_TABLES[s].map((t) => [t, i] as const)));
    const violations: string[] = [];
    for (const { t, rt } of rows as { t: string; rt: string }[]) {
      if (t === rt) { violations.push(`${t} references itself`); continue; }
      const child = position.get(t);
      const parent = position.get(rt);
      if (child === undefined || parent === undefined) continue;
      if (child < parent) continue;
      // Kept rows (configuration, backups) that reference accounts: declared, and the account is erased in place.
      const declared = KEPT_ROW_REFERENCES.some((r) => r.table === t && r.references === rt);
      if (rt === "users" && declared && stageOf.get(t)! > stageOf.get(rt)!) continue;
      violations.push(`${t} -> ${rt}`);
    }
    expect(violations).toEqual([]);
  });

  it("keeps customer IDs reachable: customer_ref_reservations -> users forces erase-in-place (M-A)", () => {
    const edge = KEPT_ROW_REFERENCES.find((r) => r.table === "customer_ref_reservations" && r.references === "users");
    expect(edge).toMatchObject({ column: "user_id", onDelete: "no action", handling: "erase_in_place" });
  });
});

describe("factory reset manifest (static rules)", () => {
  it("uses only known classes", () => {
    for (const [name, entry] of Object.entries(TABLE_MANIFEST)) {
      expect(TABLE_CLASSES, name).toContain(entry.class);
      expect(entry.note.length, name).toBeGreaterThan(0);
    }
  });

  it("never resets anything that governs the audit trail or its delivery (Q5, K8)", () => {
    for (const name of Object.keys(TABLE_MANIFEST).filter((t) => t.startsWith("audit_"))) {
      expect(TABLE_MANIFEST[name]!.class, name).toBe("KEEP");
    }
    for (const name of ["siem_destinations", "siem_outbox", "audit_retention_policies", "factory_reset_runs"]) {
      expect(TABLE_MANIFEST[name]?.class, name).toBe("KEEP");
    }
  });

  it("keeps kept administrators' policy acceptances so they are not asked again mid-run (A2)", () => {
    for (const name of ["policy_acceptances", "policy_accepted_copies", "policy_declines", "policy_enforcement_actions"]) {
      expect(TABLE_MANIFEST[name]?.class, name).toBe("REMOVE_OWNED");
    }
  });

  it("matches the appendix counts (r2.1 plus factory_reset_runs)", () => {
    const counts: Record<string, number> = {};
    for (const entry of Object.values(TABLE_MANIFEST)) counts[entry.class] = (counts[entry.class] ?? 0) + 1;
    expect(counts).toEqual({ REMOVE: 119, REMOVE_OWNED: 18, ERASE: 1, KEEP: 37, CONFIG: 48, BACKUP: 1 });
    expect(Object.keys(TABLE_MANIFEST)).toHaveLength(224);
    expect(TABLE_MANIFEST.factory_reset_runs?.class).toBe("KEEP");
    // The test, not the prose, is the source of the number: the contract's appendix line must state these counts.
    const contract = readFileSync(path.join(repoRoot, "docs/engineering/INCREMENT_25_CONTRACT.md"), "utf8");
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    const line = `REMOVE ${counts.REMOVE}, REMOVE_OWNED ${counts.REMOVE_OWNED}, ERASE ${counts.ERASE}, KEEP ${counts.KEEP}, `
      + `CONFIG ${counts.CONFIG}, BACKUP ${counts.BACKUP} (${total} tables with \`factory_reset_runs\``;
    expect(contract).toContain(line);
  });

  it("declares object owners that exist and agree with their table classes", () => {
    const fateClass = { removed: ["REMOVE", "REMOVE_OWNED"], configuration: ["CONFIG"], kept: ["KEEP"], option_backups: ["BACKUP"] } as const;
    for (const owner of OBJECT_OWNERS) {
      expect(NAMESPACES).toContain(owner.namespace);
      for (const table of owner.ownerTables) {
        const entry = TABLE_MANIFEST[table];
        expect(entry, `${owner.caller}: ${table}`).toBeDefined();
        expect(fateClass[owner.fate] as readonly string[], `${owner.caller}: ${table}`).toContain(entry!.class);
      }
    }
  });

  it("has a declared owner for every storage-key caller in server/ (D11.4, N-a)", () => {
    const found = new Set<string>();
    for (const file of sourceFiles(modulesRoot)) {
      const rel = path.relative(modulesRoot, file).split(path.sep).join("/");
      if (rel.startsWith("factoryReset/")) continue;
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/\bnewKey\(\s*["']([a-z]+)["']\s*\)/g)) {
        // Doc comments that quote the call are not callers.
        const lineStart = text.lastIndexOf("\n", m.index) + 1;
        const line = text.slice(lineStart, text.indexOf("\n", m.index));
        if (/^\s*(\*|\/\/|\/\*)/.test(line)) continue;
        found.add(`${rel}|${m[1]}`);
      }
      // `newUploadKey()` allocates in the staging namespace (files/storage.ts); its definition is not a caller.
      if (/\bnewUploadKey\?*\.?\(\)/.test(text) && rel !== "files/storage.ts") found.add(`${rel}|staging`);
    }
    const declared = new Set(OBJECT_OWNERS.map((o) => `${o.caller}|${o.namespace}`));
    expect([...found].filter((k) => !declared.has(k)).sort(), "newKey callers without a declared owner").toEqual([]);
    expect([...declared].filter((k) => !found.has(k)).sort(), "declared owners that no longer allocate keys").toEqual([]);
  });

  it("derives a stable manifest version from the content (A4)", () => {
    expect(MANIFEST_VERSION).toMatch(/^[0-9a-f]{32}$/);
  });

  it("keeps CONFIGURATION_ATOMIC_GROUPS contiguous, disjoint, object-key-free, and CONFIG/REMOVE-only (Q25-13 / LD-25-19)", () => {
    const seen = new Set<string>();
    const cfg = STAGE_TABLES.configuration;
    for (const group of CONFIGURATION_ATOMIC_GROUPS) {
      expect(group.length).toBeGreaterThanOrEqual(2);
      const startIdx = cfg.indexOf(group[0]!);
      expect(startIdx, `${group[0]} must be in STAGE_TABLES.configuration`).toBeGreaterThanOrEqual(0);
      for (let i = 0; i < group.length; i += 1) {
        const table = group[i]!;
        expect(seen.has(table), `duplicate table ${table} in CONFIGURATION_ATOMIC_GROUPS`).toBe(false);
        seen.add(table);
        expect(table in OBJECT_KEY_COLUMNS, `atomic group table ${table} must not own object keys`).toBe(false);
        const cls = TABLE_MANIFEST[table]?.class;
        expect(
          cls === "CONFIG" || cls === "REMOVE",
          `atomic group table ${table} must be class CONFIG/REMOVE (predicate TRUE), got ${String(cls)}`,
        ).toBe(true);
        expect(table, `${table} must not be platform_settings`).not.toBe("platform_settings");
        expect(
          cfg[startIdx + i],
          `atomic group ${group.join(",")} must be contiguous and in identical order in STAGE_TABLES.configuration`,
        ).toBe(table);
      }
    }
    // Catalogue, SSO, workflows, storage, and promos child-first invariants.
    expect(cfg.indexOf("catalog_product_versions")).toBeLessThan(cfg.indexOf("catalog_products"));
    expect(cfg.indexOf("catalog_products")).toBeLessThan(cfg.indexOf("catalog_groups"));
    expect(cfg.indexOf("sso_role_mappings")).toBeLessThan(cfg.indexOf("sso_configuration"));
    expect(cfg.indexOf("sso_saml_certificates")).toBeLessThan(cfg.indexOf("sso_configuration"));
    expect(cfg.indexOf("order_workflow_imports")).toBeLessThan(cfg.indexOf("order_workflow_drafts"));
    expect(cfg.indexOf("order_workflows")).toBeLessThan(cfg.indexOf("order_status_catalog"));
    expect(cfg.indexOf("storage_order_folder_templates")).toBeLessThan(cfg.indexOf("storage_connections"));
    expect(cfg.indexOf("sharepoint_sync_config")).toBeLessThan(cfg.indexOf("storage_connections"));
    // promo_codes stays batched (not in an unbounded atomic group) strictly before promo_batches.
    expect(seen.has("promo_codes")).toBe(false);
    expect(seen.has("promo_batches")).toBe(false);
    expect(cfg.indexOf("promo_codes")).toBeLessThan(cfg.indexOf("promo_batches"));
  });
});
