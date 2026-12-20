// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CUSTOMER_NAV_KEYS, LOCKED_CUSTOMER_NAV_KEYS } from "@shared/customerNav";
import { ALL_NAV } from "@/app/registry";
import { filterHiddenCustomerNav } from "@/app/shell/common";
import { CustomerMenuEditor } from "@/features/platform/pages/PresentationPage";

afterEach(cleanup);

describe("Increment 21 T9: customer navigation keys and hiding (R33, R36)", () => {
  it("attaches every canonical CUSTOMER_NAV_KEYS key to a registered customer NavItem", () => {
    const customerNavKeys = new Set(
      ALL_NAV.filter((item) => item.area === "customer" && item.navKey).map((item) => item.navKey),
    );
    for (const key of CUSTOMER_NAV_KEYS) {
      expect(customerNavKeys.has(key), `Missing customer NavItem with navKey="${key}"`).toBe(true);
    }
  });

  it("hides non-locked customer nav items and never hides locked keys", () => {
    const customerItems = ALL_NAV.filter((item) => item.area === "customer");
    const filtered = filterHiddenCustomerNav(customerItems, [
      "messages",
      "community",
      "billing",
      ...LOCKED_CUSTOMER_NAV_KEYS,
    ]);
    const remainingKeys = new Set(filtered.map((item) => item.navKey));

    expect(remainingKeys.has("messages")).toBe(false);
    expect(remainingKeys.has("community")).toBe(false);
    expect(remainingKeys.has("billing")).toBe(false);

    for (const locked of LOCKED_CUSTOMER_NAV_KEYS) {
      expect(remainingKeys.has(locked)).toBe(true);
    }
  });

  it("renders CustomerMenuEditor with locked switches disabled, live preview updates, and saves hidden keys", () => {
    const onSave = vi.fn();
    render(<CustomerMenuEditor initialHidden={["community"]} saving={false} onSave={onSave} />);

    // Locked items are disabled and stay checked.
    const ordersSwitch = screen.getByRole("switch", { name: /My orders/i });
    const securitySwitch = screen.getByRole("switch", { name: /Security/i });
    const settingsSwitch = screen.getByRole("switch", { name: /Settings/i });
    expect((ordersSwitch as HTMLButtonElement).disabled).toBe(true);
    expect((securitySwitch as HTMLButtonElement).disabled).toBe(true);
    expect((settingsSwitch as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText("Always shown").length).toBe(LOCKED_CUSTOMER_NAV_KEYS.length);

    // Community starts hidden (not in preview); toggle Messages off and check preview updates.
    const preview = screen.getByLabelText("Customer menu preview");
    expect(within(preview).queryByText("Community")).toBeNull();
    expect(within(preview).getByText("Messages")).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: /Messages/i }));
    expect(within(preview).queryByText("Messages")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save customer menu" }));
    expect(onSave).toHaveBeenCalledWith(["messages", "community"]);
  });
});
