import {
  ArrowLeftRight,
  Barcode,
  BarChart3,
  BedDouble,
  Boxes,
  Building2,
  CakeSlice,
  CalendarCheck,
  ChefHat,
  ClipboardList,
  ClipboardPlus,
  Contact,
  Gift,
  HandCoins,
  Home,
  Megaphone,
  Package,
  QrCode,
  ReceiptText,
  ScanBarcode,
  Settings,
  ShieldCheck,
  ShoppingBag,
  Smartphone,
  Star,
  Tag,
  Trash2,
  Truck,
  Users,
  UsersRound,
  UtensilsCrossed,
  type LucideIcon,
} from "lucide-react";
import type { Permission } from "@/lib/auth/permissions";
import type { OutletKind } from "@/lib/types/db";

export type { OutletKind };

/**
 * How the menus work at the outlet in use. "both": a café counter of a business that
 * runs a shop and a café, so the same counter bills packed goods and takes café orders.
 */
export type NavMode = OutletKind | "both";

export interface NavItem {
  href: string;
  label: string;
  /** One line shown on the phone "More" screen. */
  hint: string;
  icon: LucideIcon;
  /** Shown when the user has ANY of these permissions. */
  perms: Permission[];
  group: "Sell" | "Stock" | "People" | "Business";
  /** Icon tint on the phone "More" screen. */
  tint: "navy" | "orange" | "teal" | "violet" | "sky" | "rose";
  /** Shown only when the active outlet is of this kind. Unset = every outlet. */
  only?: OutletKind;
  /** Only useful with two or more outlets (moving stock between them): hidden for a single shop. */
  multiOutlet?: boolean;
  /** Shown only at an outlet with rooms (a hotel of its own: lib/folio). */
  rooms?: boolean;
}

/** The big saffron button above the menu and in the middle of the phone bar. */
export interface PrimaryAction {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Shown when the user has ANY of these permissions. */
  perms: Permission[];
}

/** Billing is the main job of a shop, so it is a button of its own rather than a list item. */
export const NEW_BILL: PrimaryAction = { href: "/app/pos", label: "New bill", icon: ScanBarcode, perms: ["sales.create"] };

/** On a restaurant outlet the main job is taking an order (table, counter or takeaway). */
export const NEW_ORDER: PrimaryAction = { href: "/app/orders/new", label: "New order", icon: ClipboardPlus, perms: ["orders.take"] };

export const NAV_ITEMS: NavItem[] = [
  // Sell
  { href: "/app/dashboard", label: "Home", hint: "Today's sales at a glance", icon: Home, perms: ["dashboard.view"], group: "Sell", tint: "navy" },
  { href: "/app/orders", label: "Orders", hint: "Tables, counter and takeaway", icon: ClipboardList, perms: ["orders.take"], group: "Sell", tint: "orange", only: "restaurant" },
  { href: "/app/kitchen", label: "Kitchen", hint: "Tickets to cook, tap when ready", icon: ChefHat, perms: ["kitchen.use"], group: "Sell", tint: "rose", only: "restaurant" },
  { href: "/app/sales", label: "Sales", hint: "Every bill you've made", icon: ReceiptText, perms: ["sales.view_all", "sales.view_own"], group: "Sell", tint: "orange" },
  { href: "/app/preorders", label: "Pre-orders", hint: "Custom orders, bookings and advances", icon: CakeSlice, perms: ["sales.create", "orders.take", "kitchen.use"], group: "Sell", tint: "rose" },
  { href: "/app/rooms", label: "Rooms", hint: "Guests staying, room service on the room, check-out", icon: BedDouble, perms: ["sales.create", "sales.view_all"], group: "Sell", tint: "sky", rooms: true },
  { href: "/app/day-close", label: "Day close", hint: "Shifts, cash in and out, count and close", icon: CalendarCheck, perms: ["day.close"], group: "Sell", tint: "violet" },
  { href: "/app/shipments", label: "Shipments", hint: "Courier parcels and tracking", icon: Truck, perms: ["shipments.view"], group: "Sell", tint: "sky", only: "shop" },
  { href: "/app/trade", label: "Serials & vouchers", hint: "IMEI lookup, swaps, old items, gift vouchers, finance dues", icon: Barcode, perms: ["sales.create", "products.manage"], group: "Sell", tint: "teal", only: "shop" },
  // Stock
  { href: "/app/menu", label: "Menu", hint: "Dishes, sizes, add-ons, sold out", icon: UtensilsCrossed, perms: ["menu.manage", "products.view"], group: "Stock", tint: "teal", only: "restaurant" },
  { href: "/app/products", label: "Products", hint: "What you sell, with prices", icon: Package, perms: ["products.view"], group: "Stock", tint: "teal" },
  { href: "/app/offers", label: "Offers", hint: "Buy 2 get 1, combos, % off", icon: Tag, perms: ["products.manage"], group: "Stock", tint: "rose", only: "shop" },
  { href: "/app/inventory", label: "Stock", hint: "How much is on the shelf", icon: Boxes, perms: ["inventory.view"], group: "Stock", tint: "violet" },
  { href: "/app/purchases", label: "Purchases", hint: "Bills from your suppliers", icon: ShoppingBag, perms: ["purchases.view"], group: "Stock", tint: "orange" },
  { href: "/app/transfers", label: "Transfers", hint: "Move stock between outlets", icon: ArrowLeftRight, perms: ["inventory.view"], group: "Stock", tint: "sky", multiOutlet: true },
  { href: "/app/wastage", label: "Wastage", hint: "Log stock thrown away", icon: Trash2, perms: ["inventory.view"], group: "Stock", tint: "rose" },
  // People
  { href: "/app/guests", label: "Guests", hint: "Regulars, visits and birthdays", icon: Contact, perms: ["customers.view"], group: "People", tint: "teal", only: "restaurant" },
  { href: "/app/customers", label: "Customers", hint: "Buyers and their dues", icon: UsersRound, perms: ["customers.view"], group: "People", tint: "teal" },
  { href: "/app/khata", label: "Khata", hint: "Who owes you, and reminders", icon: HandCoins, perms: ["sales.create", "khata.manage"], group: "People", tint: "orange" },
  { href: "/app/feedback", label: "Feedback", hint: "Ratings from your guests", icon: Star, perms: ["feedback.view"], group: "People", tint: "orange", only: "restaurant" },
  { href: "/app/campaigns", label: "WhatsApp offers", hint: "Send offers to your guests", icon: Megaphone, perms: ["guests.message"], group: "People", tint: "violet", only: "restaurant" },
  { href: "/app/loyalty", label: "Rewards", hint: "Points and rewards for regulars", icon: Gift, perms: ["loyalty.manage"], group: "People", tint: "rose", only: "restaurant" },
  { href: "/app/vendors", label: "Vendors", hint: "Suppliers you buy from", icon: Building2, perms: ["vendors.manage", "purchases.view"], group: "People", tint: "sky" },
  { href: "/app/staff", label: "Staff", hint: "Logins and what they can do", icon: Users, perms: ["staff.manage"], group: "People", tint: "rose" },
  // Business
  { href: "/app/tables", label: "Tables & QR", hint: "Tables, areas and table QR codes", icon: QrCode, perms: ["tables.manage"], group: "Business", tint: "sky", only: "restaurant" },
  { href: "/app/channels", label: "Online orders", hint: "Swiggy, Zomato, Amazon, ONDC: payouts and fees", icon: Smartphone, perms: ["menu.manage", "reports.view"], group: "Business", tint: "orange" },
  { href: "/app/reports", label: "Reports", hint: "Downloads for your CA", icon: BarChart3, perms: ["reports.view"], group: "Business", tint: "violet" },
  { href: "/app/approvals", label: "Approvals", hint: "Manager PIN, approvals and reprints", icon: ShieldCheck, perms: ["approvals.grant"], group: "Business", tint: "rose" },
  { href: "/app/settings", label: "Settings", hint: "Shop, invoice and printer", icon: Settings, perms: ["settings.manage"], group: "Business", tint: "navy" },
];

export const NAV_GROUPS: NavItem["group"][] = ["Sell", "Stock", "People", "Business"];

export const TINTS: Record<NavItem["tint"], string> = {
  navy: "bg-navy/10 text-navy",
  orange: "bg-saffron/15 text-[#b85f00]",
  teal: "bg-mint/15 text-[#0b7f76]",
  violet: "bg-violet-100 text-violet-700",
  sky: "bg-sky-100 text-sky-700",
  rose: "bg-rose-100 text-rose-700",
};

/**
 * The phone bottom bar shows the first of these the user may open, in this order.
 * A restaurant outlet runs on orders and the kitchen; a shop on bills and stock.
 */
const BOTTOM_TABS: Record<NavMode, string[]> = {
  shop: ["/app/dashboard", "/app/sales", "/app/inventory", "/app/purchases", "/app/products", "/app/shipments", "/app/customers"],
  restaurant: ["/app/orders", "/app/kitchen", "/app/menu", "/app/dashboard", "/app/sales", "/app/guests", "/app/day-close", "/app/inventory"],
  both: ["/app/orders", "/app/dashboard", "/app/sales", "/app/kitchen", "/app/inventory", "/app/products", "/app/menu"],
};

/** Anything that is not a restaurant (including an outlet loaded before the column existed) is a shop. */
export function outletKindOf(kind: string | null | undefined): OutletKind {
  return kind === "restaurant" ? "restaurant" : "shop";
}

/**
 * A café counter of a shop-and-café business does both jobs at once: nobody should have
 * to switch modes between selling a packed cake and taking a coffee order.
 */
export function navModeOf(businessType: string | null | undefined, outletKind: string | null | undefined): NavMode {
  const kind = outletKindOf(outletKind);
  return kind === "restaurant" && businessType === "both" ? "both" : kind;
}

/** Packed goods are sold here (shop sections such as barcode labels and shipments apply). */
export function sellsGoods(mode: NavMode): boolean {
  return mode !== "restaurant";
}

/** Café orders are taken here (orders, kitchen, menu, tables). */
export function takesOrders(mode: NavMode): boolean {
  return mode !== "shop";
}

function hasAny(permissions: readonly string[], perms: readonly Permission[]): boolean {
  return perms.some((p) => permissions.includes(p));
}

/** Nav items this user may see on an outlet of this kind. Hiding a link is UX only; pages re-check. */
export function allowedItems(permissions: string[], outletKind: NavMode = "shop", outletCount = 2, hasRooms = false): NavItem[] {
  const allowed = new Set(permissions);
  return NAV_ITEMS.filter(
    (item) =>
      (!item.only || outletKind === "both" || item.only === outletKind) &&
      (!item.multiOutlet || outletCount > 1) &&
      (!item.rooms || hasRooms) &&
      item.perms.some((p) => allowed.has(p)),
  );
}

/**
 * The main button: "New order" on a restaurant outlet, "New bill" on a shop and on a
 * shop-and-café counter (which also gets "New order" beside it, see secondaryActionFor).
 * Someone who may do only one of the two gets that one. Null when the user can do neither.
 */
export function primaryActionFor(permissions: string[], outletKind: NavMode = "shop"): PrimaryAction | null {
  if (outletKind === "restaurant" && hasAny(permissions, NEW_ORDER.perms)) return NEW_ORDER;
  if (hasAny(permissions, NEW_BILL.perms)) return NEW_BILL;
  return outletKind === "both" && hasAny(permissions, NEW_ORDER.perms) ? NEW_ORDER : null;
}

/** The second button of a shop-and-café counter: "New order" next to "New bill". */
export function secondaryActionFor(permissions: string[], outletKind: NavMode = "shop"): PrimaryAction | null {
  if (outletKind !== "both") return null;
  return primaryActionFor(permissions, outletKind) === NEW_BILL && hasAny(permissions, NEW_ORDER.perms) ? NEW_ORDER : null;
}

export function canBill(permissions: string[], outletKind: NavMode = "shop"): boolean {
  return primaryActionFor(permissions, outletKind) !== null;
}

/** Up to `count` sections for the phone bottom bar, most used first. */
export function bottomTabsFor(permissions: string[], outletKind: NavMode, count: number): NavItem[] {
  const byHref = new Map(allowedItems(permissions, outletKind).map((i) => [i.href, i]));
  return BOTTOM_TABS[outletKind]
    .map((href) => byHref.get(href))
    .filter((i): i is NavItem => !!i)
    .slice(0, count);
}

export function isActivePath(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}
