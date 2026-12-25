/**
 * Increment 28 Slice 4 (B2): Exhaustive registry guard ensuring every customer-area
 * contributed tab in `ORDER_TABS` has a home in `CustomerOrderWorkspace` and is never
 * silently discarded.
 */
import { describe, expect, it } from "vitest";
import { ORDER_TABS } from "@/app/registry";
import { CUSTOMER_WORKSPACE_HANDLED_TAB_KEYS } from "./CustomerOrderWorkspace";

describe("Increment 28 — customer ORDER_TABS exhaustiveness (B2, D4)", () => {
  it("every customer-area tab in ORDER_TABS has an explicit home in CustomerOrderWorkspace and matches the expected set", () => {
    const customerTabs = ORDER_TABS.filter((tab) => tab.access === "customer");
    expect(customerTabs.length).toBeGreaterThan(0);

    const customerKeys = customerTabs.map((tab) => tab.key).sort();
    // D4: pin the exact customer keys expected today so a partially loaded registry cannot pass.
    expect(customerKeys).toEqual(["files", "history", "intake", "invoices", "messages"]);

    const unhandled = customerKeys.filter((key) => !CUSTOMER_WORKSPACE_HANDLED_TAB_KEYS.has(key));
    expect(unhandled).toEqual([]);
  });
});
