export interface SettingsNavItem {
  href: string;
  label: string;
  /** Shown only to businesses that run a restaurant (see `showRestaurantSettings`). */
  restaurantOnly?: boolean;
}

export const SETTINGS_NAV: SettingsNavItem[] = [
  { href: "/app/settings", label: "Business profile" },
  { href: "/app/settings/restaurant", label: "Restaurant", restaurantOnly: true },
  { href: "/app/settings/branding", label: "Branding" },
  { href: "/app/settings/payments", label: "Bank and UPI" },
  { href: "/app/settings/invoice", label: "Invoice settings" },
  { href: "/app/settings/quick-items", label: "Quick billing items" },
  { href: "/app/settings/retail", label: "Shop extras" },
  { href: "/app/settings/stock", label: "Stock" },
  { href: "/app/settings/outlets", label: "Outlets" },
  { href: "/app/settings/series", label: "Invoice series" },
  { href: "/app/settings/devices", label: "POS devices" },
  { href: "/app/settings/couriers", label: "Courier partners" },
  { href: "/app/settings/notifications", label: "Notifications" },
  { href: "/app/settings/data", label: "Data export" },
  { href: "/app/settings/audit", label: "Audit log" },
];

/** A business runs a restaurant when it said so at sign-up or when any of its outlets is one. */
export function showRestaurantSettings(
  businessType: string | null | undefined,
  outletKinds: ReadonlyArray<string | null | undefined>,
): boolean {
  return businessType === "restaurant" || businessType === "both" || outletKinds.includes("restaurant");
}

/** The settings tabs to show. The tab of the open page always shows, so a direct link still has its tab. */
export function settingsNavItems(opts: { restaurant: boolean; activeHref?: string }): SettingsNavItem[] {
  return SETTINGS_NAV.filter((item) => !item.restaurantOnly || opts.restaurant || item.href === opts.activeHref);
}

/** The nav item a pathname belongs to (longest matching href wins). */
export function activeSettingsHref(pathname: string): string {
  const match = SETTINGS_NAV.filter((item) => pathname === item.href || pathname.startsWith(`${item.href}/`)).sort(
    (a, b) => b.href.length - a.href.length,
  )[0];
  return match?.href ?? "/app/settings";
}

/** Names only. Tracking links differ by account and change over time, so the owner adds and checks them. */
export const COMMON_COURIERS = [
  "Delhivery",
  "DTDC",
  "Blue Dart",
  "India Post",
  "Ekart",
  "Xpressbees",
  "Shadowfax",
  "Professional Couriers",
] as const;
