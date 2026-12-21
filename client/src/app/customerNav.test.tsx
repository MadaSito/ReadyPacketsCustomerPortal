// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CUSTOMER_NAV_KEYS, DEFAULT_CUSTOMER_NAV_HIDDEN, LOCKED_CUSTOMER_NAV_KEYS } from "@shared/customerNav";
import { ALL_NAV } from "@/app/registry";
import { CustomerShell } from "@/app/shell/CustomerShell";
import { filterHiddenCustomerNav } from "@/app/shell/common";
import { CustomerMenuEditor } from "@/features/platform/pages/PresentationPage";
import type { MeUser } from "@/lib/authApi";
import { fakeAuthApi, renderUi } from "@/ui/testing";

vi.mock("@/app/slots", () => ({
  NotificationSlot: () => null,
  GlobalSearchSlot: () => null,
  AnalyticsConsentSlot: () => null,
  CookieConsentSlot: () => null,
  CustomerMaintenanceSlot: () => null,
  CartBadgeSlot: () => null,
  SsoSignInSlot: () => null,
}));

const customerUser: MeUser = {
  publicId: "u1",
  role: "customer",
  name: "Avery Example",
  email: "a@example.test",
  status: "active",
};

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

  it("hides Messages by default in CustomerMenuEditor and lets an admin switch it back on", () => {
    expect(DEFAULT_CUSTOMER_NAV_HIDDEN).toEqual(["messages"]);
    expect(LOCKED_CUSTOMER_NAV_KEYS).not.toContain("messages");

    const onSave = vi.fn();
    render(<CustomerMenuEditor initialHidden={DEFAULT_CUSTOMER_NAV_HIDDEN} saving={false} onSave={onSave} />);

    const messagesSwitch = screen.getByRole("switch", { name: /Messages/i });
    expect(messagesSwitch).toHaveAttribute("aria-checked", "false");
    expect((messagesSwitch as HTMLButtonElement).disabled).toBe(false);

    const preview = screen.getByLabelText("Customer menu preview");
    expect(within(preview).queryByText("Messages")).toBeNull();

    fireEvent.click(messagesSwitch);
    expect(messagesSwitch).toHaveAttribute("aria-checked", "true");
    expect(within(preview).getByText("Messages")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save customer menu" }));
    expect(onSave).toHaveBeenCalledWith([]);
  });

  it("hides Messages in CustomerShell sidebar, mobile drawer, and phone bar by default, and shows it when admin enables it", async () => {
    // 1. Default / unconfigured bootstrap (and pre-bootstrap fallback) hides Messages everywhere in customer nav
    const defaultApi = fakeAuthApi({
      bootstrap: () => Promise.resolve({ features: {}, customerNavHidden: [...DEFAULT_CUSTOMER_NAV_HIDDEN] }),
    });
    const first = renderUi(
      <CustomerShell user={customerUser}>
        <h1>Page</h1>
      </CustomerShell>,
      { path: "/", api: defaultApi },
    );

    const side = screen.getByRole("navigation", { name: "Customer" });
    expect(within(side).queryByRole("link", { name: "Messages" })).toBeNull();
    expect(within(side).getByRole("link", { name: "My orders" })).toBeTruthy();

    const quick = screen.getByRole("navigation", { name: "Quick navigation" });
    expect(within(quick).queryByRole("link", { name: "Messages" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
    const drawer = await screen.findByRole("dialog", { name: "Menu" });
    expect(within(drawer).queryByRole("link", { name: "Messages" })).toBeNull();
    first.unmount();

    // 2. Saved [] (admin turned Messages back on) shows Messages in sidebar and phone bar
    const shownApi = fakeAuthApi({
      bootstrap: () => Promise.resolve({ features: {}, customerNavHidden: [] }),
    });
    renderUi(
      <CustomerShell user={customerUser}>
        <h1>Page</h1>
      </CustomerShell>,
      { path: "/", api: shownApi },
    );

    await waitFor(() => {
      const sideShown = screen.getByRole("navigation", { name: "Customer" });
      expect(within(sideShown).getByRole("link", { name: "Messages" })).toBeTruthy();
    });
    const quickShown = screen.getByRole("navigation", { name: "Quick navigation" });
    expect(within(quickShown).getByRole("link", { name: "Messages" })).toBeTruthy();
  });
});
