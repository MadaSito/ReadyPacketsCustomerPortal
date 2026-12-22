/**
 * Increment 24 (C1, C10.2): registry-wide checks on configuration transfer, over the whole built container.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { testConfig } from "../../config/env.js";
import { createContainer } from "../../container.js";
import { configImportHookFor, listConfigImportHooks, registerConfigImportHook } from "./configImportHooks.js";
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

  it("after the container is built the registry holds exactly the six owner hooks and their keys, whatever the module creation order (N-24c)", () => {
    // createPlatformModule empties the registry (platform/module.ts) and runs first in createContainer
    // (container.ts). If a hook-owning module were ever created before it, its hook would be wiped and this map,
    // built from the container alone, would lose that entry.
    const registered = Object.fromEntries(listConfigImportHooks().map((hook) => [hook.id, [...hook.keys].sort()]));
    expect(registered).toEqual({
      backup_offsite: ["backup.offsite.policy"],
      files_rules: ["files.audio_conversion", "files.document_editing"],
      graph: ["feature.integrations.graph", "integrations.graph.config"],
      ops_alerts_attention: ["orders.attention_alert_hours", "orders.attention_alerts_enabled"],
      smtp: ["feature.integrations.smtp", "integrations.smtp.config"],
      stripe: ["feature.integrations.stripe", "integrations.stripe.config"],
    });
  });

  it("the ops alerts hook names both capabilities it requires (review b)", () => {
    const hook = listConfigImportHooks().find((h) => h.id === "ops_alerts_attention")!;
    expect(hook.capability).toBe("platform.settings.manage and ops.alerts.manage");
  });

  it("a new container starts from an empty registry, so no hook from an earlier container survives (review d)", () => {
    registerConfigImportHook({
      id: "leftover",
      keys: ["synthetic.leftover.key"],
      watch: [],
      capability: "none",
      hasCapability: () => false,
      preview: async () => ({ rejected: [], consequences: {}, reenter: [] }),
      apply: async () => undefined,
    });
    expect(configImportHookFor("synthetic.leftover.key")?.id).toBe("leftover");
    const before = configImportHookFor(listConfigImportHooks()[0]!.keys[0]!);
    createContainer(testConfig({ databaseUrl: t.url }), { db: t.db });
    expect(configImportHookFor("synthetic.leftover.key")).toBeUndefined();
    expect(listConfigImportHooks().map((h) => h.id)).toEqual(["backup_offsite", "files_rules", "graph", "ops_alerts_attention", "smtp", "stripe"]);
    expect(configImportHookFor(before!.keys[0]!)).not.toBe(before);
  });
});
