/**
 * Increment 24 (C1, C10.2): registry-wide checks on configuration transfer, over the whole built container.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { testConfig } from "../../config/env.js";
import { createContainer } from "../../container.js";
import { configImportHookFor, listConfigImportHooks } from "./configImportHooks.js";
import { categoryOf, skipReasonOf } from "./configTransferPolicy.js";
import { getSettingDefinition, listSettingDefinitions } from "./settingsRegistry.js";

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
  createContainer(testConfig({ databaseUrl: t.url }), { db: t.db });
});
afterAll(() => t.cleanup());

describe("configuration import hooks registry", () => {
  it("every ownerHook setting and flag (secrets excepted) has a registered owner hook", () => {
    const missing = listSettingDefinitions()
      .filter((def) => def.ownerHook && def.kind !== "secret" && skipReasonOf(def) === null)
      .filter((def) => !configImportHookFor(def.key))
      .map((def) => def.key);
    expect(missing).toEqual([]);
  });

  it("each hook imports only ownerHook keys of one category and watches only registered keys", () => {
    const hooks = listConfigImportHooks();
    expect(hooks.map((h) => h.id).sort()).toEqual(["backup_offsite", "files_rules", "graph", "ops_alerts_attention", "smtp", "stripe"]);
    for (const hook of hooks) {
      const defs = hook.keys.map((key) => getSettingDefinition(key));
      expect(defs.every((def) => def?.ownerHook === true && def.kind !== "secret"), hook.id).toBe(true);
      expect(new Set(defs.map((def) => categoryOf(def!))).size, hook.id).toBe(1);
      for (const key of [...hook.keys, ...hook.watch]) expect(getSettingDefinition(key), `${hook.id}: ${key}`).toBeDefined();
      for (const key of hook.keys) expect(hook.watch, `${hook.id} watches ${key}`).toContain(key);
    }
  });

  it("settings bound to this server (origins, hosts, paths, installation id) never travel as plain settings", () => {
    const serverBound = /(?<![-\w])(origins?|host ?names?|hosts?|paths?|directory|directories|installation id|sandbox root|base url)\b/i;
    // Reviewed exceptions: the same value is right for every server of one organisation.
    const reviewed: Record<string, string> = {
      // The PostHog project's ingestion origin (cloud region). A self-hosted origin must also be in the
      // environment-bound allowlist `integrations.analytics.posthog_allowed_origins` on the destination.
      "integrations.analytics.posthog_host": "organisation-wide",
    };
    const travelling = listSettingDefinitions()
      .filter((def) => def.kind !== "secret" && skipReasonOf(def) === null && def.transfer !== "connection" && !reviewed[def.key])
      .filter((def) => serverBound.test(`${def.label} ${def.description}`))
      .map((def) => def.key);
    expect(travelling).toEqual([]);
  });
});
