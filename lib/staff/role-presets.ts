import type { Permission } from "@/lib/auth/permissions";

/**
 * Roles beyond the built-in ones (Owner, Manager, Cashier, Dispatch, Captain,
 * Kitchen), offered when inviting someone. Picking one creates it as a custom
 * role for the business the first time, which the owner can fine-tune later
 * under Staff → Roles. A role id, a preset or "other" (a typed title plus an
 * access level) all travel in the invite form's `role_id` field.
 */

export interface RolePreset {
  key: string;
  name: string;
  summary: string;
  /** Who usually needs it. */
  for: "all" | "shop" | "food";
  permissions: Permission[];
  maxDiscountPercent: number;
}

const BILLING: Permission[] = [
  "sales.create",
  "sales.view_own",
  "products.view",
  "customers.view",
  "customers.manage",
  "inventory.view",
];
const STOCK: Permission[] = [
  "products.view",
  "products.manage",
  "inventory.view",
  "inventory.adjust",
  "vendors.manage",
  "purchases.view",
  "purchases.create",
  "purchases.post",
  "shipments.view",
];
const ACCOUNTS: Permission[] = [
  "dashboard.view",
  "sales.view_all",
  "purchases.view",
  "reports.view",
  "reports.export",
  "products.view",
  "products.view_cost",
  "customers.view",
];

export const ROLE_PRESETS: RolePreset[] = [
  {
    key: "salesperson",
    name: "Salesperson",
    summary: "Helps customers and makes bills. Sees own sales.",
    for: "shop",
    permissions: BILLING,
    maxDiscountPercent: 0,
  },
  {
    key: "storekeeper",
    name: "Store keeper",
    summary: "Products, stock and purchases. No billing.",
    for: "all",
    permissions: STOCK,
    maxDiscountPercent: 0,
  },
  {
    key: "accountant",
    name: "Accountant",
    summary: "Sees sales, purchases, reports and the monthly GST returns, and downloads them. Cannot bill or change anything.",
    for: "all",
    permissions: ACCOUNTS,
    maxDiscountPercent: 0,
  },
];

/** What a typed-in role (e.g. "Tailor", "Supervisor") is allowed to do. */
export interface AccessLevel {
  key: string;
  label: string;
  summary: string;
  /** Copy a built-in role's permissions, or use this list. */
  copySystem?: "cashier" | "manager";
  permissions?: Permission[];
}

export const ACCESS_LEVELS: AccessLevel[] = [
  { key: "billing", label: "Billing", summary: "Make bills, see own sales", permissions: BILLING },
  {
    key: "stock",
    label: "Stock & purchases",
    summary: "Products, stock, suppliers",
    permissions: STOCK,
  },
  {
    key: "accounts",
    label: "View reports",
    summary: "See sales and reports only",
    permissions: ACCOUNTS,
  },
  {
    key: "manager",
    label: "Like a manager",
    summary: "Everything but staff and settings",
    copySystem: "manager",
  },
];

/** One line on what each built-in role can do. */
export const SYSTEM_ROLE_SUMMARY: Record<string, string> = {
  owner: "Everything, including staff and settings.",
  manager: "Runs the day: billing, stock, purchases, reports. Not staff or settings.",
  cashier: "Bills at the counter, sees own sales, closes the day.",
  dispatch: "Packs and ships orders, updates delivery status.",
  captain: "Takes orders at the tables and sends them to the kitchen.",
  kitchen: "Sees the kitchen screen only.",
};

export const OTHER_ROLE = "other";
export const PRESET_PREFIX = "preset:";

export function findPreset(key: string): RolePreset | undefined {
  return ROLE_PRESETS.find((p) => p.key === key);
}

export function findAccessLevel(key: string | null | undefined): AccessLevel | undefined {
  return ACCESS_LEVELS.find((a) => a.key === key);
}
