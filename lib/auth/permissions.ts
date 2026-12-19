/**
 * Permission keys. Mirrors the `permissions` table: seeded in the tenancy migration,
 * plus the restaurant and guest keys added by `20261208000100_restaurant_core.sql`
 * and khata.manage from `20261219020000_khata_ledger.sql`.
 */
export const PERMISSIONS = [
  "dashboard.view",
  "sales.create",
  "sales.view_own",
  "sales.view_all",
  "sales.cancel",
  "sales.credit_note",
  "sales.discount",
  "sales.price_override",
  // Returns and exchanges (20261219030100_exchange.sql)
  "sales.exchange",
  "sales.return_override",
  "products.view",
  "products.manage",
  "products.view_cost",
  "inventory.view",
  "inventory.adjust",
  "customers.view",
  "customers.manage",
  "vendors.manage",
  "purchases.view",
  "purchases.create",
  "purchases.post",
  "shipments.view",
  "shipments.create",
  "shipments.update",
  "reports.view",
  "reports.export",
  "staff.manage",
  "settings.manage",
  // Restaurant (cafés and quick-service restaurants)
  "orders.take",
  "orders.void",
  "kitchen.use",
  "menu.manage",
  "tables.manage",
  "day.close",
  // Guests
  "guests.message",
  "loyalty.manage",
  "feedback.view",
  // Khata (customer accounts)
  "khata.manage",
  // Manager approval by PIN (lib/approvals)
  "approvals.grant",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export type PermissionSet = ReadonlySet<string>;

/** True when the set contains the permission (or ANY of the permissions, for an array). */
export function can(perms: PermissionSet | readonly string[], perm: Permission | readonly Permission[]): boolean {
  const set = perms instanceof Set ? perms : new Set(perms as readonly string[]);
  return Array.isArray(perm) ? perm.some((p) => set.has(p)) : set.has(perm as Permission);
}
