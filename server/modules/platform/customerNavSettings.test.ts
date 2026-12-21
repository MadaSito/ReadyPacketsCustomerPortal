import { describe, expect, it } from "vitest";
import {
  CUSTOMER_NAV_ITEMS,
  CUSTOMER_NAV_KEYS,
  DEFAULT_CUSTOMER_NAV_HIDDEN,
  LOCKED_CUSTOMER_NAV_KEYS,
  customerNavHiddenSchema,
  isLockedCustomerNavKey,
  type CustomerNavKey,
} from "../../../shared/customerNav.js";
import { fakePrincipal } from "../../../tests/helpers/fakes.js";
import { DomainError } from "../../core/errors.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { AuditEmitter, Clock, Db, FieldCrypto, Logger, SessionTransport, SettingsStore } from "../../core/types.js";
import type { Services } from "../../container.js";
import { createCallerFactory, router, type TrpcContext } from "../../trpc/trpc.js";
import { createConsentService } from "./consent.js";
import { platformRouter } from "./router.js";
import {
  PLATFORM_BUSINESS_TIME_ZONE,
  PRESENTATION_CUSTOMER_NAV_HIDDEN,
  PRESENTATION_KEYS,
  businessTimeZoneSchema,
  isValidIanaTimeZone,
} from "./settings.js";
import { getSettingDefinition, readSetting } from "./settingsRegistry.js";
import { createSettingsStore } from "./settingsStore.js";

const stubLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => stubLogger,
};

const stubClock: Clock = { now: () => new Date("2026-12-20T12:00:00.000Z") };

const stubCrypto: FieldCrypto = {
  encrypt: (v: string) => v,
  decrypt: (v: string) => v,
  blindIndex: () => "b".repeat(32),
  pseudonym: () => "a".repeat(32),
  hashToken: () => "c".repeat(64),
};

const stubAudit: AuditEmitter = {
  record: async () => undefined,
  note: () => undefined,
};

describe("Increment 21: customer navigation & business time zone settings", () => {
  it("declares the 13 canonical customer navigation keys with the 3 locked keys", () => {
    expect(CUSTOMER_NAV_KEYS).toEqual([
      "dashboard",
      "orders",
      "new_order",
      "cart",
      "messages",
      "support",
      "help",
      "community",
      "account_settings",
      "billing",
      "security",
      "referrals",
      "privacy",
    ]);
    expect(LOCKED_CUSTOMER_NAV_KEYS).toEqual(["orders", "security", "account_settings"]);
    expect(CUSTOMER_NAV_ITEMS.map((item) => item.key)).toEqual([...CUSTOMER_NAV_KEYS]);
    for (const key of LOCKED_CUSTOMER_NAV_KEYS) {
      expect(isLockedCustomerNavKey(key)).toBe(true);
      expect(CUSTOMER_NAV_ITEMS.find((item) => item.key === key)?.locked).toBe(true);
    }
    expect(isLockedCustomerNavKey("cart")).toBe(false);
    expect(isLockedCustomerNavKey("community")).toBe(false);
    expect(isLockedCustomerNavKey("messages")).toBe(false);
    expect(CUSTOMER_NAV_ITEMS.find((item) => item.key === "messages")?.locked).toBe(false);
    expect(DEFAULT_CUSTOMER_NAV_HIDDEN).toEqual(["messages"]);
  });

  it("registers platform.presentation.customer_nav_hidden as public, exportable, and in PRESENTATION_KEYS", () => {
    const def = getSettingDefinition("platform.presentation.customer_nav_hidden");
    expect(def).toBeDefined();
    expect(def?.kind).toBe("value");
    expect(def?.key).toBe(PRESENTATION_CUSTOMER_NAV_HIDDEN.key);
    expect(def?.group).toBe("presentation");
    expect(def?.sensitivity).toBe("public");
    expect(def?.exportable).toBe(true);
    if (def?.kind === "value") {
      expect(def.default).toEqual([...DEFAULT_CUSTOMER_NAV_HIDDEN]);
    }
    expect(PRESENTATION_KEYS).toContain("platform.presentation.customer_nav_hidden");
  });

  it("validates customerNavHiddenSchema: allows non-locked subsets, refuses locked, unknown, and duplicate keys", () => {
    expect(customerNavHiddenSchema.safeParse([]).success).toBe(true);
    expect(customerNavHiddenSchema.safeParse(["cart", "community", "referrals"]).success).toBe(true);

    // Unknown key refused
    expect(customerNavHiddenSchema.safeParse(["nonexistent_key"]).success).toBe(false);

    // Duplicate keys refused
    expect(customerNavHiddenSchema.safeParse(["cart", "cart"]).success).toBe(false);

    // Locked keys refused with NAV_ITEM_LOCKED issue
    for (const locked of LOCKED_CUSTOMER_NAV_KEYS) {
      const parsed = customerNavHiddenSchema.safeParse(["cart", locked]);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.some((issue) => issue.code === "custom" && issue.message === "NAV_ITEM_LOCKED")).toBe(true);
      }
    }
  });

  it("SettingsStore.update throws DomainError NAV_ITEM_LOCKED when hiding any locked navigation item", async () => {
    const store = createSettingsStore({
      db: {} as unknown as Db,
      crypto: stubCrypto,
      audit: stubAudit,
      clock: stubClock,
      logger: stubLogger,
    });

    for (const locked of LOCKED_CUSTOMER_NAV_KEYS) {
      await expect(
        store.update("platform.presentation.customer_nav_hidden", [locked], { expectedVersion: 0 }),
      ).rejects.toMatchObject({
        code: "VALIDATION",
        reasonCode: "NAV_ITEM_LOCKED",
        safeMessage: "This menu item is always shown.",
      });
    }

    await expect(
      store.update("platform.presentation.customer_nav_hidden", ["not_a_key"], { expectedVersion: 0 }),
    ).rejects.toSatisfy((err: unknown) => err instanceof DomainError && err.reasonCode === "INVALID_SETTING_VALUE");
  });

  it("exposes customerNavHidden in consent.bootstrap(), strips locked keys defensively, and falls back to DEFAULT_CUSTOMER_NAV_HIDDEN", async () => {
    let storedHidden: CustomerNavKey[] = ["cart", "community", "orders"];
    let shouldThrow = false;

    const fakeSettings: SettingsStore = {
      get: async <T>(key: string, _parse: (raw: unknown) => T, fallback: T): Promise<T> => {
        if (key === PRESENTATION_CUSTOMER_NAV_HIDDEN.key) {
          if (shouldThrow) throw new Error("db unavailable");
          return storedHidden as unknown as T;
        }
        return fallback;
      },
      set: async () => undefined,
      getSecret: async () => null,
      setSecret: async () => undefined,
      isFeatureEnabled: async () => false,
    };

    const consent = createConsentService({
      db: {} as unknown as Db,
      settings: fakeSettings,
      crypto: stubCrypto,
      audit: stubAudit,
      clock: stubClock,
      logger: stubLogger,
    });

    const boot = await consent.bootstrap();
    expect(boot.customerNavHidden).toEqual(["cart", "community"]);

    storedHidden = [];
    const bootEmpty = await consent.bootstrap();
    expect(bootEmpty.customerNavHidden).toEqual([]);

    shouldThrow = true;
    const bootFallback = await consent.bootstrap();
    expect(bootFallback.customerNavHidden).toEqual([...DEFAULT_CUSTOMER_NAV_HIDDEN]);
  });

  it("upgrade behaviour in SettingsStore + consent.bootstrap: no row gets ['messages'], saved [] keeps [], saved ['messages'] keeps ['messages']", async () => {
    const now = stubClock.now();
    const makeDb = (rows: Array<Record<string, unknown>>): Db =>
      ({
        select: () => ({
          from: () => ({
            limit: async () => rows,
          }),
        }),
      }) as unknown as Db;

    const makeRow = (valueJson: unknown, version = 1) => ({
      id: 1,
      settingKey: PRESENTATION_CUSTOMER_NAV_HIDDEN.key,
      kind: "value",
      valueJson,
      secretEnc: null,
      version,
      updatedByUserId: null,
      createdAt: now,
      updatedAt: now,
    });

    // 1. No row (install that never saved Customer menu) -> default ['messages']
    const storeNoRow = createSettingsStore({ db: makeDb([]), crypto: stubCrypto, audit: stubAudit, clock: stubClock, logger: stubLogger });
    expect(await readSetting(storeNoRow, PRESENTATION_CUSTOMER_NAV_HIDDEN)).toEqual(["messages"]);
    expect(await storeNoRow.describeOne(PRESENTATION_CUSTOMER_NAV_HIDDEN.key)).toMatchObject({
      configured: false,
      value: ["messages"],
      defaultValue: ["messages"],
    });
    const consentNoRow = createConsentService({ db: makeDb([]), settings: storeNoRow, crypto: stubCrypto, audit: stubAudit, clock: stubClock, logger: stubLogger });
    expect((await consentNoRow.bootstrap()).customerNavHidden).toEqual(["messages"]);

    // 2. Saved [] (install that explicitly saved all items shown) -> keeps []
    const storeEmpty = createSettingsStore({ db: makeDb([makeRow([])]), crypto: stubCrypto, audit: stubAudit, clock: stubClock, logger: stubLogger });
    expect(await readSetting(storeEmpty, PRESENTATION_CUSTOMER_NAV_HIDDEN)).toEqual([]);
    expect(await storeEmpty.describeOne(PRESENTATION_CUSTOMER_NAV_HIDDEN.key)).toMatchObject({
      configured: true,
      value: [],
      defaultValue: ["messages"],
    });
    const consentEmpty = createConsentService({ db: makeDb([makeRow([])]), settings: storeEmpty, crypto: stubCrypto, audit: stubAudit, clock: stubClock, logger: stubLogger });
    expect((await consentEmpty.bootstrap()).customerNavHidden).toEqual([]);

    // 3. Saved ['messages'] -> keeps ['messages']
    const storeHidden = createSettingsStore({ db: makeDb([makeRow(["messages"])]), crypto: stubCrypto, audit: stubAudit, clock: stubClock, logger: stubLogger });
    expect(await readSetting(storeHidden, PRESENTATION_CUSTOMER_NAV_HIDDEN)).toEqual(["messages"]);
    expect(await storeHidden.describeOne(PRESENTATION_CUSTOMER_NAV_HIDDEN.key)).toMatchObject({
      configured: true,
      value: ["messages"],
      defaultValue: ["messages"],
    });
    const consentHidden = createConsentService({ db: makeDb([makeRow(["messages"])]), settings: storeHidden, crypto: stubCrypto, audit: stubAudit, clock: stubClock, logger: stubLogger });
    expect((await consentHidden.bootstrap()).customerNavHidden).toEqual(["messages"]);
  });

  it("registers platform.business_time_zone with default UTC and validates IANA time zones", () => {
    const def = getSettingDefinition("platform.business_time_zone");
    expect(def).toBeDefined();
    expect(def?.kind).toBe("value");
    expect(def?.key).toBe(PLATFORM_BUSINESS_TIME_ZONE.key);
    expect(def?.group).toBe("general");
    expect(def?.sensitivity).toBe("internal");
    expect(def?.exportable).toBe(true);
    if (def?.kind === "value") {
      expect(def.default).toBe("UTC");
    }

    for (const valid of ["UTC", "Etc/UTC", "America/New_York", "Europe/London", "Asia/Tokyo"]) {
      expect(isValidIanaTimeZone(valid)).toBe(true);
      expect(businessTimeZoneSchema.safeParse(valid).success).toBe(true);
    }

    for (const invalid of ["", "   ", "Mars/Olympus", "Invalid/Zone", "America/New York", "UTC\u0000", "UTC\n"]) {
      expect(businessTimeZoneSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("enforces fresh step-up server-side when updating platform.business_time_zone through platform.admin.settings.update", async () => {
    const notedEvents: Array<{ eventName: string; reasonCode?: string }> = [];
    const auditSpy: AuditEmitter = {
      record: async () => undefined,
      note: (event) => {
        notedEvents.push({ eventName: event.eventName, reasonCode: event.reasonCode });
      },
    };
    const appRouter = router({ platform: platformRouter });
    const createCaller = createCallerFactory(appRouter);
    const transport: SessionTransport = { issue() {}, clear() {} };
    const noStepUpAdmin = fakePrincipal({ role: "admin", mfaVerifiedAt: stubClock.now(), stepUpAt: null });
    const ctx: TrpcContext = {
      services: {
        clock: stubClock,
        audit: auditSpy,
        logger: stubLogger,
        rateLimiter: { consume: async () => ({ allowed: true, retryAfterSeconds: 0 }) },
      } as unknown as Services,
      session: noStepUpAdmin,
      request: newRequestContext("test", { ipAddress: "127.0.0.1" }),
      transport,
    };

    const caller = createCaller(ctx);
    await expect(
      caller.platform.admin.settings.update({
        key: "platform.business_time_zone",
        value: "America/New_York",
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({
      cause: {
        code: "STEP_UP_REQUIRED",
        reasonCode: "STEP_UP_REQUIRED",
      },
    });
    expect(notedEvents).toContainEqual({ eventName: "authz.step_up.required", reasonCode: "STEP_UP_REQUIRED" });
  });
});
