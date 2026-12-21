import { z } from "zod";

/**
 * Canonical customer navigation keys shared between the server settings schema and the client shell.
 * Hiding an item is presentation-only; locked keys can never be hidden.
 */
export const CUSTOMER_NAV_KEYS = [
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
] as const;

export type CustomerNavKey = (typeof CUSTOMER_NAV_KEYS)[number];

export const LOCKED_CUSTOMER_NAV_KEYS = ["orders", "security", "account_settings"] as const satisfies readonly CustomerNavKey[];
export type LockedCustomerNavKey = (typeof LOCKED_CUSTOMER_NAV_KEYS)[number];

/** Default hidden customer menu keys when `platform.presentation.customer_nav_hidden` has never been saved. */
export const DEFAULT_CUSTOMER_NAV_HIDDEN = ["messages"] as const satisfies readonly CustomerNavKey[];

export const LOCKED_CUSTOMER_NAV_KEY_SET: ReadonlySet<CustomerNavKey> = new Set<CustomerNavKey>(LOCKED_CUSTOMER_NAV_KEYS);

export interface CustomerNavDefinition {
  readonly key: CustomerNavKey;
  readonly label: string;
  readonly href: string;
  readonly section: "main" | "Support" | "Account";
  readonly locked: boolean;
}

export const CUSTOMER_NAV_ITEMS: readonly CustomerNavDefinition[] = [
  { key: "dashboard", label: "Dashboard", href: "/", section: "main", locked: false },
  { key: "orders", label: "My orders", href: "/orders", section: "main", locked: true },
  { key: "new_order", label: "Create an order", href: "/orders/new", section: "main", locked: false },
  { key: "cart", label: "Cart", href: "/cart", section: "main", locked: false },
  { key: "messages", label: "Messages", href: "/messages", section: "main", locked: false },
  { key: "support", label: "Support", href: "/support", section: "Support", locked: false },
  { key: "help", label: "Help", href: "/help", section: "Support", locked: false },
  { key: "community", label: "Community", href: "/community", section: "Support", locked: false },
  { key: "account_settings", label: "Settings", href: "/account", section: "Account", locked: true },
  { key: "billing", label: "Billing", href: "/account/billing", section: "Account", locked: false },
  { key: "security", label: "Security", href: "/account/security", section: "Account", locked: true },
  { key: "referrals", label: "Referrals", href: "/account/referrals", section: "Account", locked: false },
  { key: "privacy", label: "Privacy and cookies", href: "/account/privacy", section: "Account", locked: false },
] as const;

export function isLockedCustomerNavKey(key: CustomerNavKey): boolean {
  return LOCKED_CUSTOMER_NAV_KEY_SET.has(key);
}

/**
 * Zod schema for `platform.presentation.customer_nav_hidden`.
 * Refuses unknown keys, duplicate keys, and any locked key (`NAV_ITEM_LOCKED`).
 */
export const customerNavHiddenSchema: z.ZodType<CustomerNavKey[]> = z
  .array(z.enum(CUSTOMER_NAV_KEYS))
  .max(CUSTOMER_NAV_KEYS.length)
  .superRefine((keys, ctx) => {
    const seen = new Set<CustomerNavKey>();
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (LOCKED_CUSTOMER_NAV_KEY_SET.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: "NAV_ITEM_LOCKED",
          params: { reasonCode: "NAV_ITEM_LOCKED" },
        });
      }
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: "menu item keys must be unique",
        });
      }
      seen.add(key);
    }
  });
