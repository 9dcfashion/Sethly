import { describe, expect, it } from "vitest";
import {
  allowedItems,
  bottomTabsFor,
  canBill,
  navModeOf,
  outletKindOf,
  primaryActionFor,
  secondaryActionFor,
  sellsGoods,
  takesOrders,
} from "@/components/app/nav";
import { homePathFor } from "./context";
import { PERMISSIONS, can, type Permission } from "./permissions";

/** The permissions of the seeded system roles (see seed_system_roles). */
const ROLES: Record<string, Permission[]> = {
  owner: [...PERMISSIONS],
  manager: PERMISSIONS.filter((p) => p !== "staff.manage" && p !== "settings.manage"),
  cashier: [
    "sales.create",
    "sales.view_own",
    "products.view",
    "customers.view",
    "customers.manage",
    "shipments.create",
    "shipments.view",
    "inventory.view",
    "orders.take",
    "kitchen.use",
    "day.close",
  ],
  dispatch: ["shipments.view", "shipments.create", "shipments.update", "sales.view_all"],
  captain: ["orders.take", "products.view", "customers.view", "customers.manage"],
  kitchen: ["kitchen.use", "products.view"],
};

function ctxFor(role: string, kind: "shop" | "restaurant" | null) {
  const perms = new Set<string>(ROLES[role]);
  return { can: (p: Permission | readonly Permission[]) => can(perms, p), outlet: kind ? { kind } : null };
}

const hrefs = (items: Array<{ href: string }>) => items.map((i) => i.href);

describe("permissions", () => {
  it("has the 39 keys of the permissions table, with no duplicates", () => {
    expect(PERMISSIONS).toHaveLength(39);
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
    for (const key of ["orders.take", "orders.void", "kitchen.use", "menu.manage", "tables.manage", "day.close", "guests.message", "loyalty.manage", "feedback.view"]) {
      expect(PERMISSIONS).toContain(key);
    }
  });
});

describe("homePathFor", () => {
  it("keeps the shop chain on a shop outlet", () => {
    expect(homePathFor(ctxFor("owner", "shop"))).toBe("/app/dashboard");
    expect(homePathFor(ctxFor("cashier", "shop"))).toBe("/app/pos");
    expect(homePathFor(ctxFor("dispatch", "shop"))).toBe("/app/shipments");
    expect(homePathFor(ctxFor("captain", "shop"))).toBe("/app/products");
    expect(homePathFor(ctxFor("cashier", null))).toBe("/app/pos");
  });

  it("sends restaurant staff to orders or the kitchen", () => {
    expect(homePathFor(ctxFor("owner", "restaurant"))).toBe("/app/dashboard");
    expect(homePathFor(ctxFor("cashier", "restaurant"))).toBe("/app/orders");
    expect(homePathFor(ctxFor("captain", "restaurant"))).toBe("/app/orders");
    expect(homePathFor(ctxFor("kitchen", "restaurant"))).toBe("/app/kitchen");
    // Shipments are not in the restaurant navigation, so Dispatch starts on Sales there.
    expect(homePathFor(ctxFor("dispatch", "restaurant"))).toBe("/app/sales");
    // May bill but not take orders: the shop POS, as before.
    expect(homePathFor({ can: (p) => can(new Set(["sales.create"]), p), outlet: { kind: "restaurant" } })).toBe("/app/pos");
  });

  it("lands every role on a page its navigation shows", () => {
    for (const role of Object.keys(ROLES)) {
      for (const kind of ["shop", "restaurant"] as const) {
        const home = homePathFor(ctxFor(role, kind));
        const reachable = [...hrefs(allowedItems(ROLES[role], kind)), primaryActionFor(ROLES[role], kind)?.href];
        expect(reachable, `${role} on a ${kind}`).toContain(home);
      }
    }
  });

  it("falls back to no-access", () => {
    const none = { can: () => false, outlet: { kind: "restaurant" as const } };
    expect(homePathFor(none)).toBe("/app/no-access");
  });
});

describe("shell navigation", () => {
  it("treats anything but a restaurant as a shop", () => {
    expect(outletKindOf("restaurant")).toBe("restaurant");
    expect(outletKindOf("shop")).toBe("shop");
    expect(outletKindOf(undefined)).toBe("shop");
    expect(outletKindOf(null)).toBe("shop");
  });

  it("shows restaurant sections only on a restaurant outlet", () => {
    const shop = hrefs(allowedItems(ROLES.owner, "shop"));
    const restaurant = hrefs(allowedItems(ROLES.owner, "restaurant"));
    for (const href of ["/app/orders", "/app/kitchen", "/app/menu", "/app/tables", "/app/guests", "/app/feedback", "/app/campaigns", "/app/loyalty"]) {
      expect(shop).not.toContain(href);
      expect(restaurant).toContain(href);
    }
    // Every counter has a cash drawer: Day close (shifts, paid-outs, the count) is for shops too.
    expect(shop).toContain("/app/day-close");
    expect(restaurant).toContain("/app/day-close");
    expect(shop).toContain("/app/transfers");
    expect(restaurant).toContain("/app/transfers");
    expect(shop).toContain("/app/shipments");
    expect(restaurant).not.toContain("/app/shipments");
    // Online orders: Swiggy / Zomato for a restaurant, Amazon / ONDC marketplaces for a shop.
    expect(shop).toContain("/app/channels");
    expect(restaurant).toContain("/app/channels");
    // The default stays the shop navigation.
    expect(hrefs(allowedItems(ROLES.owner))).toEqual(shop);
  });

  it("still filters by permission", () => {
    // Pre-orders: the baker reads the production list, a captain takes table bookings.
    expect(hrefs(allowedItems(ROLES.kitchen, "restaurant"))).toEqual(["/app/kitchen", "/app/preorders", "/app/menu", "/app/products"]);
    expect(hrefs(allowedItems(ROLES.captain, "restaurant"))).toEqual(["/app/orders", "/app/preorders", "/app/menu", "/app/products", "/app/guests", "/app/customers"]);
  });

  it("shows Rooms only at an outlet with rooms (D19 hotel folio)", () => {
    expect(hrefs(allowedItems(ROLES.owner, "restaurant"))).not.toContain("/app/rooms");
    expect(hrefs(allowedItems(ROLES.owner, "restaurant", 2, true))).toContain("/app/rooms");
    expect(hrefs(allowedItems(ROLES.cashier, "restaurant", 1, true))).toContain("/app/rooms");
    expect(hrefs(allowedItems(ROLES.kitchen, "restaurant", 1, true))).not.toContain("/app/rooms");
  });

  it("puts New order in the middle on a restaurant outlet and New bill on a shop", () => {
    expect(primaryActionFor(ROLES.cashier, "restaurant")?.href).toBe("/app/orders/new");
    expect(primaryActionFor(ROLES.cashier, "shop")?.href).toBe("/app/pos");
    expect(primaryActionFor(ROLES.cashier)?.label).toBe("New bill");
    // Can bill but not take orders: still gets the bill button at a restaurant.
    expect(primaryActionFor(["sales.create"], "restaurant")?.href).toBe("/app/pos");
    expect(primaryActionFor(ROLES.kitchen, "restaurant")).toBeNull();
    expect(canBill(ROLES.captain, "restaurant")).toBe(true);
    expect(canBill(ROLES.captain, "shop")).toBe(false);
  });

  it("prefers orders, kitchen and menu in the restaurant bottom bar", () => {
    expect(hrefs(bottomTabsFor(ROLES.owner, "restaurant", 3))).toEqual(["/app/orders", "/app/kitchen", "/app/menu"]);
    expect(hrefs(bottomTabsFor(ROLES.kitchen, "restaurant", 4))).toEqual(["/app/kitchen", "/app/menu"]);
    expect(hrefs(bottomTabsFor(ROLES.owner, "shop", 3))).toEqual(["/app/dashboard", "/app/sales", "/app/inventory"]);
  });
});

describe("a shop-and-café counter (business runs both)", () => {
  it("is a café outlet of a business that runs both", () => {
    expect(navModeOf("both", "restaurant")).toBe("both");
    expect(navModeOf("both", "shop")).toBe("shop");
    expect(navModeOf("restaurant", "restaurant")).toBe("restaurant");
    expect(navModeOf("retail", "restaurant")).toBe("restaurant");
    expect(navModeOf(undefined, null)).toBe("shop");
    expect([sellsGoods("both"), takesOrders("both")]).toEqual([true, true]);
    expect([sellsGoods("restaurant"), takesOrders("shop")]).toEqual([false, false]);
  });

  it("shows the shop and the café sections together", () => {
    const both = hrefs(allowedItems(ROLES.owner, "both"));
    for (const href of ["/app/orders", "/app/kitchen", "/app/menu", "/app/tables", "/app/shipments", "/app/products", "/app/inventory", "/app/purchases"]) {
      expect(both).toContain(href);
    }
    expect(hrefs(allowedItems(ROLES.kitchen, "both"))).toEqual(hrefs(allowedItems(ROLES.kitchen, "restaurant")));
  });

  it("has New bill and New order side by side, with no switching", () => {
    expect(primaryActionFor(ROLES.owner, "both")?.label).toBe("New bill");
    expect(secondaryActionFor(ROLES.owner, "both")?.label).toBe("New order");
    // One job only: one button.
    expect(primaryActionFor(ROLES.captain, "both")?.label).toBe("New order");
    expect(secondaryActionFor(ROLES.captain, "both")).toBeNull();
    expect(secondaryActionFor(["sales.create"], "both")).toBeNull();
    expect(primaryActionFor(ROLES.kitchen, "both")).toBeNull();
    // Shops and restaurants keep a single button.
    expect(secondaryActionFor(ROLES.owner, "shop")).toBeNull();
    expect(secondaryActionFor(ROLES.owner, "restaurant")).toBeNull();
  });

  it("puts Orders first in the phone bar, next to New bill", () => {
    expect(hrefs(bottomTabsFor(ROLES.owner, "both", 3))).toEqual(["/app/orders", "/app/dashboard", "/app/sales"]);
  });
});

describe("a single shop", () => {
  it("does not show Transfers until it has a second outlet", () => {
    expect(hrefs(allowedItems(ROLES.owner, "shop", 1))).not.toContain("/app/transfers");
    expect(hrefs(allowedItems(ROLES.owner, "shop", 2))).toContain("/app/transfers");
  });
});
