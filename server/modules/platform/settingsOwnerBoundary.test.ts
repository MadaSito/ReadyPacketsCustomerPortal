/**
 * Increment 24 (C10, L9): every setting or flag with an owner page is in exactly one class.
 *  (a) owner-only (`ownerWriteOnly` / `ownerHook`): the generic settings write, `setSecret` and `features.set`
 *      refuse it with SETTING_OWNER_MANAGED and the owner page's href;
 *  (b) generic-writable: it declares a `writeCapability`, which the generic write guard demands.
 * The test walks the whole registry, so a future key cannot reopen the gap.
 */
import { describe, expect, it } from "vitest";
import "../../container.js";
import type { Capability } from "../../../shared/capabilities.js";
import type { SessionPrincipal } from "../../core/types.js";
import { DomainError } from "../../core/errors.js";
import { assertGenericWriteAllowed, isGenericWriteRefused, listSettingDefinitions, type AnySettingDefinition } from "./settingsRegistry.js";
import { settingWriteGuard } from "./router.js";

const managed = listSettingDefinitions().filter((def: AnySettingDefinition) => !!def.managedBy);

const CONNECTION_KEYS = [
  "integrations.smtp.config", "integrations.smtp.password", "feature.integrations.smtp",
  "integrations.graph.config", "integrations.graph.client_secret", "feature.integrations.graph",
  "integrations.stripe.config", "integrations.stripe.secret_key", "integrations.stripe.webhook_secret", "feature.integrations.stripe",
  "backup.offsite.policy",
];

describe("owner-managed settings and the generic write path", () => {
  it("the registry has owner-page settings to check", () => {
    expect(managed.length).toBeGreaterThan(40);
  });

  it.each(managed.map((def) => [def.key, def] as const))("%s is in exactly one class", (_key, def) => {
    const ownerOnly = isGenericWriteRefused(def);
    const capability = def.kind !== "flag" ? def.writeCapability : undefined;
    expect(ownerOnly || !!capability).toBe(true);
    if (ownerOnly) {
      let error: unknown;
      try { assertGenericWriteAllowed(def.key); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: "FORBIDDEN", reasonCode: "SETTING_OWNER_MANAGED", details: { href: def.managedBy!.href } });
    } else {
      expect(() => assertGenericWriteAllowed(def.key)).not.toThrow();
    }
  });

  it.each(managed.filter((def) => !isGenericWriteRefused(def)).map((def) => [def.key, def] as const))(
    "%s: the generic write guard demands its owner capability and refuses without it",
    async (_key, def) => {
      const required = def.kind !== "flag" ? def.writeCapability! : undefined;
      const held = new Set<Capability | "base">(["base"]);
      const actorGuard = (_principal: SessionPrincipal, cap?: Capability) => async () => {
        if (!held.has(cap ?? "base")) throw new DomainError("FORBIDDEN", "ACTOR_NOT_AUTHORIZED", "You do not have permission to perform this action.");
      };
      const guard = settingWriteGuard({ actorGuard } as never, {} as SessionPrincipal, [def.key]);
      await expect(guard({} as never)).rejects.toMatchObject({ reasonCode: "ACTOR_NOT_AUTHORIZED" });
      held.add(required!);
      await expect(guard({} as never)).resolves.toBeUndefined();
    },
  );

  it("every connection setting, secret and flag is owner-only", () => {
    for (const key of CONNECTION_KEYS) {
      const def = listSettingDefinitions().find((d) => d.key === key);
      expect(def, key).toBeDefined();
      expect(isGenericWriteRefused(def), key).toBe(true);
    }
  });
});
