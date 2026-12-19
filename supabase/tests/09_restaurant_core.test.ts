import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { describeDbError } from "@/lib/actions";
import {
  addMember,
  asAnon,
  asService,
  asUser,
  createBusiness,
  createDb,
  createDish,
  createUser,
  expectError,
  makeRestaurant,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const MIGRATION = path.resolve(__dirname, "../migrations/20261208000100_restaurant_core.sql");
const NEW_KEYS = [
  "orders.take", "orders.void", "kitchen.use", "menu.manage", "tables.manage", "day.close",
  "guests.message", "loyalty.manage", "feedback.view",
];

let db: Db;
let owner: string, manager: string, managerOut1: string, cashier: string, captain: string, captainOut1: string;
let kitchen: string, dispatch: string, viewer: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let outlet2: string, shopOutlet: string;
let stationHot: string, stationBar: string;
let milk: string, extras: string, toppings: string;
let regular: string, oat: string, oldMilk: string, extraShot: string, cream: string, cheese: string;
let chai: string, coffee: string, coffeeSmall: string, coffeeLarge: string, sandwich: string, otherDish: string;
let area: string, t1: string, t2: string, t3: string, tOff: string, tOut2: string;

// ── helpers ─────────────────────────────────────────────────────────────────

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

function openOrder(user: string, over: Record<string, unknown> = {}) {
  return rpc<{ id: string; order_no: number; public_token: string }>(user, "open_order", {
    p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "takeaway", channel: "counter", ...over }),
  });
}

function addItems(user: string, orderId: string, items: Record<string, unknown>[]) {
  return rpc<{ item_ids: string[] }>(user, "add_order_items", { p_order_id: orderId, p_items: JSON.stringify(items) });
}

async function orderRow(id: string): Promise<Row> {
  return (await db.query<Row>(`select * from public.orders where id = $1`, [id])).rows[0];
}

async function itemRow(id: string): Promise<Row> {
  return (await db.query<Row>(`select * from public.order_items where id = $1`, [id])).rows[0];
}

async function audits(action: string, entityId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.audit_log where action = $1 and entity_id = $2`, [action, entityId])).rows;
}

/** Assert that a call fails with this hint (the code the app turns into a friendly message). */
async function expectHint(promise: Promise<unknown>, hint: string): Promise<void> {
  let error: (Error & { hint?: string }) | null = null;
  try {
    await promise;
  } catch (e) {
    error = e as Error & { hint?: string };
  }
  if (!error) throw new Error(`Expected an error with hint "${hint}", but the call succeeded`);
  expect(error.hint, error.message).toBe(hint);
}

/** An order with menu items already sent to the kitchen. */
async function orderWithKot(user = captain, over: Record<string, unknown> = {}) {
  const order = await openOrder(user, over);
  const { item_ids } = await addItems(user, order.id, [
    { product_id: chai, quantity: 2 },
    { product_id: sandwich, quantity: 1 },
  ]);
  const kot = await rpc<{ kot_id: string; kot_no: number; item_count: number }>(user, "send_kot", { p_order_id: order.id });
  return { ...order, itemIds: item_ids, kot };
}

/** Post the invoice for bill n of an order the way the settle screen does, as `actor`. */
async function postBill(actor: string, orderId: string, billNo: number, clientUuid: string) {
  const items = (await db.query<Row>(
    `select * from public.order_items where order_id = $1 and bill_no = $2 and status <> 'void' order by id`,
    [orderId, billNo],
  )).rows;
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    clientUuid,
    lines: items.map((i) => ({
      productId: i.product_id,
      description: i.variant_label ? `${i.name} (${i.variant_label})` : i.name,
      quantity: i.quantity,
      unitPricePaise: i.is_comp ? 0 : Number(i.unit_price_paise),
      priceIncludesTax: i.price_includes_tax,
      gstRate: Number(i.gst_rate),
      hsnCode: i.hsn_code ?? "996331",
    })),
  });
  return asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) }));
}

// ── setup ───────────────────────────────────────────────────────────────────

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@cafe.in", "Owner");
  manager = await createUser(db, "manager@cafe.in");
  managerOut1 = await createUser(db, "manager1@cafe.in");
  cashier = await createUser(db, "cashier@cafe.in");
  captain = await createUser(db, "captain@cafe.in");
  captainOut1 = await createUser(db, "captain1@cafe.in");
  kitchen = await createUser(db, "kitchen@cafe.in");
  dispatch = await createUser(db, "dispatch@cafe.in");
  viewer = await createUser(db, "viewer@cafe.in");
  outsider = await createUser(db, "outsider@cafe.in");

  biz = await createBusiness(db, owner, { name: "Brew and Bun", prefix: "R" });
  other = await createBusiness(db, outsider, { name: "Other Cafe", prefix: "Q" });
  await makeRestaurant(db, biz, { service_charge_percent: 10 });
  await makeRestaurant(db, other);

  [outlet2, shopOutlet] = await asUser(db, owner, async (s) => {
    const two = await s.one<{ id: string }>(
      `insert into public.outlets (business_id, name, state_code, kind) values ($1, 'Cafe Two', '27', 'restaurant') returning id`,
      [biz.id],
    );
    const shop = await s.one<{ id: string }>(
      `insert into public.outlets (business_id, name, state_code) values ($1, 'Gift Shop', '27') returning id`,
      [biz.id],
    );
    return [two.id, shop.id];
  });

  const viewerRole = await asUser(db, owner, async (s) => {
    const role = await s.one<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Viewer') returning id`, [biz.id]);
    await s.query(`insert into public.role_permissions (role_id, permission) values ($1, 'products.view')`, [role.id]);
    return role.id;
  });

  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, managerOut1, "manager", { outletIds: [biz.outletId] });
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, captain, "captain");
  await addMember(db, biz, captainOut1, "captain", { outletIds: [biz.outletId] });
  await addMember(db, biz, kitchen, "kitchen");
  await addMember(db, biz, dispatch, "dispatch");
  await addMember(db, biz, viewer, viewerRole);

  // The menu, entered by the manager (menu.manage) through RLS.
  await asUser(db, manager, async (s) => {
    const ins = async (sql: string, params: unknown[]) => (await s.one<{ id: string }>(sql, params)).id;
    stationHot = await ins(`insert into public.kitchen_stations (business_id, name, sort_order) values ($1, 'Hot kitchen', 1) returning id`, [biz.id]);
    stationBar = await ins(`insert into public.kitchen_stations (business_id, name, sort_order) values ($1, 'Barista', 2) returning id`, [biz.id]);
    const group = `insert into public.modifier_groups (business_id, name, min_select, max_select, sort_order) values ($1, $2, $3, $4, $5) returning id`;
    milk = await ins(group, [biz.id, "Milk", 1, 1, 1]);
    extras = await ins(group, [biz.id, "Extras", 0, null, 2]);
    toppings = await ins(group, [biz.id, "Toppings", 0, 2, 3]);
    const mod = `insert into public.modifiers (business_id, group_id, name, price_paise, sort_order, is_active) values ($1, $2, $3, $4, $5, $6) returning id`;
    regular = await ins(mod, [biz.id, milk, "Regular milk", 0, 1, true]);
    oat = await ins(mod, [biz.id, milk, "Oat milk", 4000, 2, true]);
    oldMilk = await ins(mod, [biz.id, milk, "Soy milk", 3000, 3, false]);
    extraShot = await ins(mod, [biz.id, extras, "Extra shot", 3000, 1, true]);
    cream = await ins(mod, [biz.id, extras, "Whipped cream", 2000, 2, true]);
    cheese = await ins(mod, [biz.id, toppings, "Cheese", 2500, 1, true]);
  });
  chai = await createDish(db, biz, { name: "Masala chai", sale_price_paise: 3000, station_id: stationHot });
  coffee = await createDish(db, biz, { name: "Cappuccino", sale_price_paise: 0, station_id: stationBar, has_variants: true });
  coffeeSmall = await createDish(db, biz, { name: "Cappuccino Small", sale_price_paise: 12000, variant_of: coffee, variant_label: "Small" });
  coffeeLarge = await createDish(db, biz, {
    name: "Cappuccino Large", sale_price_paise: 16000, variant_of: coffee, variant_label: "Large", gst_rate: 18,
  });
  sandwich = await createDish(db, biz, { name: "Chicken sandwich", sale_price_paise: 15000, food_type: "non_veg", station_id: stationHot });
  otherDish = await createDish(db, other, { name: "Other tea" });
  await asUser(db, manager, async (s) => {
    const link = `insert into public.product_modifier_groups (product_id, group_id, business_id, sort_order) values ($1, $2, $3, $4)`;
    await s.query(link, [coffee, milk, biz.id, 1]);
    await s.query(link, [coffee, extras, biz.id, 2]);
    await s.query(link, [sandwich, toppings, biz.id, 1]);
  });

  // Tables, by the manager (tables.manage).
  await asUser(db, manager, async (s) => {
    area = (await s.one<{ id: string }>(
      `insert into public.dining_areas (business_id, outlet_id, name) values ($1, $2, 'Inside') returning id`, [biz.id, biz.outletId],
    )).id;
    const table = `insert into public.dining_tables (business_id, outlet_id, area_id, name, is_active) values ($1, $2, $3, $4, $5) returning id`;
    t1 = (await s.one<{ id: string }>(table, [biz.id, biz.outletId, area, "T1", true])).id;
    t2 = (await s.one<{ id: string }>(table, [biz.id, biz.outletId, area, "T2", true])).id;
    t3 = (await s.one<{ id: string }>(table, [biz.id, biz.outletId, area, "T3", true])).id;
    tOff = (await s.one<{ id: string }>(table, [biz.id, biz.outletId, null, "Old", false])).id;
    tOut2 = (await s.one<{ id: string }>(table, [biz.id, outlet2, null, "A1", true])).id;
  });
});

// ── roles ───────────────────────────────────────────────────────────────────

async function rolePerms(businessId: string): Promise<Record<string, string[]>> {
  const rows = await db.query<{ system_key: string; perms: string[] }>(
    `select r.system_key, coalesce(array_agg(rp.permission order by rp.permission) filter (where rp.permission is not null), '{}') as perms
     from public.roles r left join public.role_permissions rp on rp.role_id = r.id
     where r.business_id = $1 and r.is_system group by r.system_key`,
    [businessId],
  );
  return Object.fromEntries(rows.rows.map((r) => [r.system_key, r.perms]));
}

describe("system roles", () => {
  it("a new business gets Captain and Kitchen, and the counter roles get the restaurant keys", async () => {
    const by = await rolePerms(biz.id);
    expect(by.captain).toEqual(["customers.manage", "customers.view", "orders.take", "products.view"]);
    expect(by.kitchen).toEqual(["kitchen.use", "products.view"]);
    expect(by.cashier).toEqual(expect.arrayContaining(["orders.take", "kitchen.use", "day.close"]));
    expect(by.cashier).not.toContain("orders.void");
    expect(by.owner).toEqual(expect.arrayContaining(NEW_KEYS));
    expect(by.manager).toEqual(expect.arrayContaining(NEW_KEYS));
    const discounts = await db.query<{ system_key: string; d: string }>(
      `select system_key, max_discount_percent::text as d from public.roles where business_id = $1 and system_key in ('captain', 'kitchen')`,
      [biz.id],
    );
    expect(discounts.rows.map((r) => Number(r.d))).toEqual([0, 0]);
    // System roles stay locked.
    await expectError(
      asUser(db, owner, (s) => s.query(`insert into public.role_permissions (role_id, permission) values ($1, 'sales.create')`, [biz.roles.captain])),
      /system roles cannot be changed/i,
    );
  });

  it("the backfill brings a business from before this migration up to date, and is safe to run twice", async () => {
    const sql = readFileSync(MIGRATION, "utf8");
    const start = sql.indexOf("-- ── Captain and Kitchen for businesses created before this migration");
    const end = sql.indexOf("-- ── Kitchen stations");
    expect(start).toBeGreaterThan(0);
    const backfill = sql.slice(start, end);
    expect(backfill).toMatch(/do \$\$[\s\S]*\$\$;\s*$/);

    const legacyOwner = await createUser(db, "legacy@cafe.in");
    const legacy = await createBusiness(db, legacyOwner, { name: "Old Shop", prefix: "L" });
    // Wind the business back to how it looked before this migration.
    await db.transaction(async (tx) => {
      await tx.query(`select set_config('ekdum.seeding', '1', true)`);
      await tx.query(
        `delete from public.role_permissions rp using public.roles r
         where rp.role_id = r.id and r.business_id = $1 and rp.permission = any ($2)`,
        [legacy.id, NEW_KEYS],
      );
      await tx.query(`delete from public.roles where business_id = $1 and system_key in ('captain', 'kitchen')`, [legacy.id]);
    });
    // Custom roles that clash with the new names, one with staff on it.
    const custom = await asUser(db, legacyOwner, async (s) => {
      const k = await s.one<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Kitchen') returning id`, [legacy.id]);
      await s.query(`insert into public.role_permissions (role_id, permission) values ($1, 'inventory.view')`, [k.id]);
      const c = await s.one<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Captain') returning id`, [legacy.id]);
      const taken = await s.one<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Captain (custom)') returning id`, [legacy.id]);
      return { kitchen: k.id, captain: c.id, taken: taken.id };
    });
    const cook = await createUser(db, "cook@legacy.in");
    await addMember(db, legacy, cook, custom.kitchen);
    const before = await rolePerms(legacy.id);
    expect(before.captain).toBeUndefined();
    expect(before.owner).toHaveLength(30); // 26 + khata.manage, approvals.grant and the two exchange keys of later migrations

    await db.exec(backfill);
    await db.exec(backfill);

    const fresh = await rolePerms(biz.id);
    const after = await rolePerms(legacy.id);
    expect(after).toEqual(fresh);
    expect(after.owner).toHaveLength(39);
    expect(after.manager).toHaveLength(37);

    const names = await db.query<{ id: string; name: string; is_system: boolean }>(
      `select id, name, is_system from public.roles where business_id = $1 order by name`,
      [legacy.id],
    );
    const byId = Object.fromEntries(names.rows.map((r) => [r.id, r.name]));
    expect(byId[custom.kitchen]).toBe("Kitchen (custom)");
    expect(byId[custom.captain]).toBe("Captain (custom 2)");
    expect(byId[custom.taken]).toBe("Captain (custom)");
    expect(names.rows.filter((r) => r.name === "Kitchen" || r.name === "Captain").every((r) => r.is_system)).toBe(true);
    // The renamed custom role keeps its staff and permissions.
    const kept = await db.query(`select 1 from public.role_permissions where role_id = $1 and permission = 'inventory.view'`, [custom.kitchen]);
    expect(kept.rows).toHaveLength(1);
    const member = await db.query<{ role_id: string }>(`select role_id from public.business_members where user_id = $1`, [cook]);
    expect(member.rows[0].role_id).toBe(custom.kitchen);
    // Other businesses are untouched, and the guards are back on after the backfill.
    expect(await rolePerms(other.id)).toEqual(fresh);
    await expectError(
      asUser(db, legacyOwner, (s) =>
        s.query(`delete from public.role_permissions rp using public.roles r where rp.role_id = r.id and r.business_id = $1 and r.system_key = 'kitchen'`, [legacy.id]),
      ),
      /system roles cannot be changed/i,
    );
  });
});

// ── settings and guest columns ──────────────────────────────────────────────

describe("restaurant settings", () => {
  it("create_business records the business type", async () => {
    const u = await createUser(db, "new-cafe@cafe.in");
    const id = await rpc<string>(u, "create_business", {
      p: JSON.stringify({ legal_name: "New Cafe", gst_scheme: "unregistered", state_code: "27", business_type: "restaurant" }),
    });
    const row = await db.query<{ business_type: string }>(`select business_type from public.businesses where id = $1`, [id]);
    expect(row.rows[0].business_type).toBe("restaurant");
    const retail = await db.query<{ business_type: string }>(`select business_type from public.businesses where id = $1`, [biz.id]);
    expect(retail.rows[0].business_type).toBe("retail");
    await expectHint(
      rpc(u, "create_business", { p: JSON.stringify({ legal_name: "X", gst_scheme: "unregistered", state_code: "27", business_type: "cafe" }) }),
      "invalid",
    );
    expect((await rolePerms(id)).kitchen).toEqual(["kitchen.use", "products.view"]);
  });

  it("outlet settings are checked, and only settings.manage changes them", async () => {
    await asUser(db, owner, async (s) => {
      const ok = await s.query(
        `update public.outlets set fssai_number = '12345678901234', public_slug = 'brew-and-bun', qr_ordering = 'staff_accept',
                google_review_url = 'https://g.page/r/brew' where id = $1 returning id`,
        [biz.outletId],
      );
      expect(ok).toHaveLength(1);
    });
    for (const bad of [
      `fssai_number = '1234'`, `public_slug = 'Brew Bun'`, `public_slug = 'ab'`, `service_charge_percent = 25`,
      `kds_alert_minutes = 0`, `qr_ordering = 'always'`, `google_review_url = 'http://x'`, `kind = 'bar'`,
    ]) {
      await expectError(asUser(db, owner, (s) => s.query(`update public.outlets set ${bad} where id = $1`, [outlet2])), /check constraint/);
    }
    await expectError(
      asUser(db, owner, (s) => s.query(`update public.outlets set public_slug = 'brew-and-bun' where id = $1`, [outlet2])),
      /outlets_public_slug_key/,
    );
    await asUser(db, cashier, async (s) => {
      expect(await s.query(`update public.outlets set service_charge_percent = 5 where id = $1 returning id`, [biz.outletId])).toHaveLength(0);
    });
    await expectError(
      asUser(db, owner, (s) => s.query(`update public.businesses set fssai_number = '12' where id = $1`, [biz.id])),
      /check constraint/,
    );
  });

  it("stamps the marketing opt-in time like the WhatsApp one", async () => {
    const c = await asUser(db, captain, (s) =>
      s.one<{ id: string; marketing_opt_in_at: Date | null }>(
        `insert into public.customers (business_id, name, phone, marketing_opt_in, birthday)
         values ($1, 'Riya', '+919876543210', true, '1995-08-14') returning id, marketing_opt_in_at`,
        [biz.id],
      ),
    );
    expect(c.marketing_opt_in_at).not.toBeNull();
    const off = await asUser(db, captain, (s) =>
      s.one<{ marketing_opt_in_at: Date | null }>(
        `update public.customers set marketing_opt_in = false where id = $1 returning marketing_opt_in_at`, [c.id]),
    );
    expect(off.marketing_opt_in_at).toBeNull();
  });

  it("accepts the stock movement types used by recipes and transfers", async () => {
    const tracked = await createDish(db, biz, { name: "Milk (litre)", track_inventory: true });
    for (const type of ["consumption", "consumption_reversal", "wastage", "transfer_out", "transfer_in"]) {
      await db.query(
        `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 1, $4)`,
        [biz.id, biz.outletId, tracked, type],
      );
    }
    await expectError(
      db.query(
        `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 1, 'gift')`,
        [biz.id, biz.outletId, tracked],
      ),
      /check constraint/,
    );
  });
});

// ── menu ────────────────────────────────────────────────────────────────────

describe("menu: stations, add-ons and sizes", () => {
  it("every member reads the menu; only menu.manage changes it; other businesses see nothing", async () => {
    for (const user of [captain, kitchen, cashier]) {
      await asUser(db, user, async (s) => {
        expect(await s.query(`select 1 from public.kitchen_stations`)).toHaveLength(2);
        expect(await s.query(`select 1 from public.modifier_groups`)).toHaveLength(3);
        expect(await s.query(`select 1 from public.modifiers`)).toHaveLength(6);
        expect(await s.query(`select 1 from public.product_modifier_groups`)).toHaveLength(3);
      });
    }
    for (const user of [captain, kitchen, cashier]) {
      await expectError(
        asUser(db, user, (s) => s.query(`insert into public.kitchen_stations (business_id, name) values ($1, 'Grill')`, [biz.id])),
        /row-level security/,
      );
      await expectError(
        asUser(db, user, (s) => s.query(`insert into public.modifier_groups (business_id, name) values ($1, 'Sauce')`, [biz.id])),
        /row-level security/,
      );
      await asUser(db, user, async (s) => {
        expect(await s.query(`update public.modifiers set price_paise = 0 returning id`)).toHaveLength(0);
        expect(await s.query(`delete from public.product_modifier_groups returning product_id`)).toHaveLength(0);
        expect(await s.query(`delete from public.kitchen_stations returning id`)).toHaveLength(0);
      });
    }
    await asUser(db, outsider, async (s) => {
      for (const table of ["kitchen_stations", "modifier_groups", "modifiers", "product_modifier_groups"]) {
        expect(await s.query(`select 1 from public.${table} where business_id = $1`, [biz.id]), table).toHaveLength(0);
      }
    });
    await expectError(
      asUser(db, outsider, (s) => s.query(`insert into public.kitchen_stations (business_id, name) values ($1, 'Grill')`, [biz.id])),
      /row-level security/,
    );
    await expectError(asUser(db, captain, (s) => s.query(`truncate public.modifiers`)), /permission denied/);
    // Names are unique per business, ignoring case.
    await expectError(
      asUser(db, manager, (s) => s.query(`insert into public.kitchen_stations (business_id, name) values ($1, 'barista')`, [biz.id])),
      /kitchen_stations_name_uniq/,
    );
    await expectError(
      asUser(db, manager, (s) => s.query(`insert into public.modifier_groups (business_id, name, min_select, max_select) values ($1, 'Sauce', 2, 1)`, [biz.id])),
      /check constraint/,
    );
  });

  it("guards keep add-ons, sizes and stations inside one business", async () => {
    const otherGroup = (await db.query<{ id: string }>(
      `insert into public.modifier_groups (business_id, name) values ($1, 'Their milk') returning id`, [other.id],
    )).rows[0].id;
    await expectError(
      db.query(`insert into public.modifiers (business_id, group_id, name) values ($1, $2, 'Sneaky')`, [biz.id, otherGroup]),
      /does not belong/,
    );
    await expectError(
      db.query(`insert into public.product_modifier_groups (product_id, group_id, business_id) values ($1, $2, $3)`, [chai, otherGroup, biz.id]),
      /must belong to this business/,
    );
    await expectError(
      db.query(`insert into public.product_modifier_groups (product_id, group_id, business_id) values ($1, $2, $3)`, [otherDish, milk, biz.id]),
      /must belong to this business/,
    );
    await expectError(createDish(db, biz, { name: "Borrowed", variant_of: otherDish, variant_label: "Big" }), /same business/);
    await expectError(createDish(db, biz, { name: "Tiny", variant_of: coffeeSmall, variant_label: "Tiny" }), /cannot have sizes/);
    await expectError(createDish(db, biz, { name: "Bad", variant_label: "Big" }), /products_variant_label_pair/);
    await expectError(
      createDish(db, biz, { name: "Both", variant_of: coffee, variant_label: "Mega", has_variants: true }),
      /products_variant_not_parent/,
    );
    await expectError(
      asUser(db, manager, (s) => s.query(`update public.products set variant_of = $1, variant_label = 'X' where id = $2`, [chai, coffee])),
      /has sizes/,
    );
    const theirStation = (await db.query<{ id: string }>(
      `insert into public.kitchen_stations (business_id, name) values ($1, 'Their bar') returning id`, [other.id],
    )).rows[0].id;
    await expectError(
      asUser(db, manager, (s) => s.query(`update public.products set station_id = $1 where id = $2`, [theirStation, chai])),
      /station does not belong/,
    );
    await expectError(
      asUser(db, manager, (s) => s.query(`update public.kitchen_stations set business_id = $1 where id = $2`, [other.id, stationHot])),
      /row-level security|cannot be moved/,
    );
  });
});

// ── tables ──────────────────────────────────────────────────────────────────

describe("dining areas and tables", () => {
  it("are read per outlet and changed with tables.manage", async () => {
    const row = await db.query<{ qr_token: string }>(`select qr_token from public.dining_tables where id = $1`, [t1]);
    expect(row.rows[0].qr_token).toMatch(/^[0-9a-f]{64}$/);

    await asUser(db, captain, async (s) => {
      expect((await s.query(`select id from public.dining_tables`)).map((r) => r.id).sort()).toEqual([t1, t2, t3, tOff, tOut2].sort());
    });
    await asUser(db, captainOut1, async (s) => {
      const ids = (await s.query(`select id from public.dining_tables`)).map((r) => r.id);
      expect(ids).not.toContain(tOut2);
      expect(ids).toHaveLength(4);
      expect(await s.query(`select 1 from public.dining_areas`)).toHaveLength(1);
    });
    await asUser(db, outsider, async (s) => {
      expect(await s.query(`select 1 from public.dining_tables where business_id = $1`, [biz.id])).toHaveLength(0);
      expect(await s.query(`select 1 from public.dining_areas where business_id = $1`, [biz.id])).toHaveLength(0);
    });
    await expectError(
      asUser(db, captain, (s) => s.query(`insert into public.dining_tables (business_id, outlet_id, name) values ($1, $2, 'T9')`, [biz.id, biz.outletId])),
      /row-level security/,
    );
    await asUser(db, captain, async (s) => {
      expect(await s.query(`update public.dining_tables set seats = 9 returning id`)).toHaveLength(0);
      expect(await s.query(`delete from public.dining_areas returning id`)).toHaveLength(0);
    });
    // A manager limited to the first outlet cannot add tables to the second.
    await expectError(
      asUser(db, managerOut1, (s) => s.query(`insert into public.dining_tables (business_id, outlet_id, name) values ($1, $2, 'A9')`, [biz.id, outlet2])),
      /row-level security/,
    );
    await asUser(db, managerOut1, async (s) => {
      expect(await s.query(`update public.dining_tables set seats = 2 where id = $1 returning id`, [tOut2])).toHaveLength(0);
      // Retiring a printed QR code: a fresh token.
      const fresh = await s.one<{ qr_token: string }>(
        `update public.dining_tables set qr_token = public.random_token() where id = $1 returning qr_token`, [t2]);
      expect(fresh.qr_token).toMatch(/^[0-9a-f]{64}$/);
    });
    // A QR token stays long and URL-safe, whoever sets it.
    for (const weak of ["t2", "table two with spaces and more than thirty-two characters"]) {
      await expectError(
        asUser(db, manager, (s) => s.query(`update public.dining_tables set qr_token = $1 where id = $2`, [weak, t2])),
        /check constraint/,
      );
    }
    await expectError(
      asUser(db, manager, (s) => s.query(`insert into public.dining_tables (business_id, outlet_id, area_id, name) values ($1, $2, $3, 'A2')`, [biz.id, outlet2, area])),
      /Area does not belong to this outlet/,
    );
    await expectError(
      db.query(`insert into public.dining_tables (business_id, outlet_id, name) values ($1, $2, 'X1')`, [biz.id, other.outletId]),
      /Outlet does not belong/,
    );
    await expectError(
      asUser(db, manager, (s) => s.query(`insert into public.dining_tables (business_id, outlet_id, name) values ($1, $2, 't1')`, [biz.id, biz.outletId])),
      /dining_tables_name_uniq/,
    );
  });
});

// ── orders ──────────────────────────────────────────────────────────────────

describe("opening orders", () => {
  it("numbers orders per outlet per day, and a retry returns the same order", async () => {
    // Yesterday's counter does not carry over.
    await db.query(
      `insert into public.restaurant_counters (outlet_id, kind, counter_date, last_value) values ($1, 'order', public.ist_today() - 1, 80)`,
      [outlet2],
    );
    const first = await openOrder(captain, { outlet_id: outlet2 });
    expect(first.order_no).toBe(1);
    expect(first.public_token).toMatch(/^[0-9a-f]{64}$/);
    const a = await openOrder(cashier);
    const b = await openOrder(captain);
    expect(b.order_no).toBe(a.order_no + 1);

    const clientUuid = randomUUID();
    const p = { client_uuid: clientUuid, outlet_id: biz.outletId, order_type: "takeaway", channel: "counter" };
    const once = await rpc(cashier, "open_order", { p: JSON.stringify(p) });
    const twice = await rpc(cashier, "open_order", { p: JSON.stringify(p) });
    expect(twice).toEqual(once);
    const count = await db.query(`select 1 from public.orders where client_uuid = $1`, [clientUuid]);
    expect(count.rows).toHaveLength(1);
    await expectHint(rpc(cashier, "open_order", { p: JSON.stringify({ ...p, outlet_id: outlet2 }) }), "invalid");
  });

  it("dine-in gets the outlet's service charge and the table; a captain order records the captain", async () => {
    const dine = await openOrder(captain, { order_type: "dine_in", channel: "captain", table_id: t1, guests: 3, customer_phone: "+919812345678" });
    const row = await orderRow(dine.id);
    expect(row).toMatchObject({ status: "open", table_id: t1, guests: 3, captain_id: captain, order_type: "dine_in", channel: "captain" });
    expect(Number(row.service_charge_percent)).toBe(10);
    const take = await orderRow((await openOrder(cashier)).id);
    expect(Number(take.service_charge_percent)).toBe(0);
    expect(take.captain_id).toBeNull();
    await rpc(manager, "cancel_order", { p_order_id: dine.id, p_reason: "test cleanup" });
  });

  it("refuses busy, inactive and foreign tables, shops and bad input", async () => {
    const first = await openOrder(captain, { order_type: "dine_in", table_id: t2 });
    await expectHint(openOrder(cashier, { order_type: "dine_in", table_id: t2 }), "table_busy");
    await expectHint(openOrder(cashier, { order_type: "dine_in", table_id: tOff }), "table_invalid");
    await expectHint(openOrder(cashier, { order_type: "dine_in", table_id: tOut2 }), "table_invalid");
    await expectHint(openOrder(cashier, { order_type: "takeaway", table_id: t3 }), "invalid");
    await expectHint(openOrder(cashier, { outlet_id: shopOutlet }), "not_restaurant");
    await expectHint(openOrder(cashier, { order_type: "buffet" }), "invalid");
    await expectHint(openOrder(cashier, { channel: "qr" }), "invalid");
    await expectHint(openOrder(cashier, { guests: 0 }), "invalid");
    await expectHint(openOrder(cashier, { customer_phone: "98765" }), "invalid");
    await expectHint(openOrder(cashier, { customer_id: randomUUID() }), "invalid");
    await expectHint(openOrder(cashier, { client_uuid: null }), "invalid");
    // Once the order is closed the table is free again.
    await rpc(captain, "cancel_order", { p_order_id: first.id, p_reason: "guests left" });
    const again = await openOrder(cashier, { order_type: "dine_in", table_id: t2 });
    await rpc(captain, "cancel_order", { p_order_id: again.id, p_reason: "test cleanup" });
  });

  it("needs orders.take and access to the outlet", async () => {
    await expectError(openOrder(kitchen), /not allowed/i);
    await expectError(openOrder(viewer), /not allowed/i);
    await expectError(openOrder(dispatch), /not allowed/i);
    await expectError(openOrder(outsider), /not allowed/i);
    await expectError(openOrder(captainOut1, { outlet_id: outlet2 }), /not allowed/i);
    await expectError(openOrder(owner, { outlet_id: other.outletId }), /not allowed/i);
    await expectError(openOrder(owner, { outlet_id: randomUUID() }), /not allowed/i);
  });
});

describe("orders are read-only and per outlet", () => {
  it("signed-in users cannot write orders, items, KOTs or bills directly", async () => {
    const o = await orderWithKot();
    for (const user of [owner, cashier]) {
      await expectError(
        asUser(db, user, (s) =>
          s.query(`insert into public.orders (business_id, outlet_id, order_no, order_type, channel, client_uuid) values ($1, $2, 999, 'takeaway', 'counter', $3)`,
            [biz.id, biz.outletId, randomUUID()]),
        ),
        /permission denied/,
      );
      await expectError(asUser(db, user, (s) => s.query(`update public.orders set status = 'settled' where id = $1`, [o.id])), /permission denied/);
      await expectError(asUser(db, user, (s) => s.query(`update public.order_items set unit_price_paise = 1 where order_id = $1`, [o.id])), /permission denied/);
      await expectError(asUser(db, user, (s) => s.query(`delete from public.kots where order_id = $1`, [o.id])), /permission denied/);
      await expectError(asUser(db, user, (s) => s.query(`delete from public.order_bills`)), /permission denied/);
      await expectError(asUser(db, user, (s) => s.query(`select * from public.restaurant_counters`)), /permission denied/);
      await expectError(asUser(db, user, (s) => s.query(`select * from public.order_item_removals`)), /permission denied/);
      await expectError(asUser(db, user, (s) => s.query(`update public.kots set printed_at = now() where order_id = $1`, [o.id])), /permission denied/);
    }
  });

  it("staff see their outlets' orders; other roles and businesses see none", async () => {
    const one = await orderWithKot(captain);
    const two = await orderWithKot(captain, { outlet_id: outlet2 });
    const seen = async (user: string, table: string, orderId: string) =>
      (await asUser(db, user, (s) => s.query(`select 1 from public.${table} where ${table === "orders" ? "id" : "order_id"} = $1`, [orderId]))).length;
    for (const table of ["orders", "order_items", "kots"]) {
      for (const user of [owner, manager, cashier, captain, kitchen, dispatch]) {
        expect(await seen(user, table, one.id), `${table} ${user}`).toBeGreaterThan(0);
        expect(await seen(user, table, two.id), `${table} ${user}`).toBeGreaterThan(0);
      }
      expect(await seen(captainOut1, table, one.id)).toBeGreaterThan(0);
      expect(await seen(captainOut1, table, two.id)).toBe(0);
      expect(await seen(viewer, table, one.id)).toBe(0);
      expect(await seen(outsider, table, one.id)).toBe(0);
    }
    // The limited captain cannot act on the other outlet's order either.
    await expectError(addItems(captainOut1, two.id, [{ product_id: chai, quantity: 1 }]), /not allowed/i);
    await expectError(rpc(captainOut1, "send_kot", { p_order_id: two.id }), /not allowed/i);
    await expectError(rpc(outsider, "set_item_status", { p_item_ids: two.itemIds, p_status: "ready" }), /not allowed/i);
  });
});

describe("adding items", () => {
  it("takes price, GST, HSN, unit and station from the menu, whatever the client sends", async () => {
    const o = await openOrder(captain);
    const { item_ids } = await addItems(captain, o.id, [
      { product_id: chai, quantity: 2, unit_price_paise: 1, gst_rate: 0, name: "Free tea", note: " less sugar " },
    ]);
    const row = await itemRow(item_ids[0]);
    expect(row).toMatchObject({
      product_id: chai, name: "Masala chai", variant_label: null, price_includes_tax: true, hsn_code: "996331",
      unit_code: "NOS", status: "new", station_id: stationHot, note: "less sugar", bill_no: 1, created_by: captain,
    });
    expect(Number(row.unit_price_paise)).toBe(3000);
    expect(Number(row.gst_rate)).toBe(5);
    expect(Number(row.quantity)).toBe(2);
    expect(row.modifiers).toEqual([]);
  });

  it("sells a size, never the main dish, and snapshots add-ons in menu order", async () => {
    const o = await openOrder(captain);
    await expectHint(addItems(captain, o.id, [{ product_id: coffee, quantity: 1 }]), "choose_variant");
    // A main dish whose sizes flag was left off is still not sold on its own.
    const juice = await createDish(db, biz, { name: "Fresh juice", sale_price_paise: 0 });
    await createDish(db, biz, { name: "Fresh juice Glass", sale_price_paise: 8000, variant_of: juice, variant_label: "Glass" });
    await expectHint(addItems(captain, o.id, [{ product_id: juice, quantity: 1 }]), "choose_variant");
    const { item_ids } = await addItems(captain, o.id, [
      { product_id: coffeeLarge, quantity: 1, modifier_ids: [cream, oat, extraShot] },
    ]);
    const row = await itemRow(item_ids[0]);
    expect(row).toMatchObject({ product_id: coffeeLarge, name: "Cappuccino", variant_label: "Large", station_id: stationBar });
    expect(Number(row.unit_price_paise)).toBe(16000);
    expect(Number(row.gst_rate)).toBe(18);
    expect(row.modifiers).toEqual([
      { modifier_id: oat, group_id: milk, name: "Oat milk", price_paise: 4000 },
      { modifier_id: extraShot, group_id: extras, name: "Extra shot", price_paise: 3000 },
      { modifier_id: cream, group_id: extras, name: "Whipped cream", price_paise: 2000 },
    ]);
  });

  it("enforces add-on rules", async () => {
    const o = await openOrder(captain);
    const bad = async (modifier_ids: string[], product_id = coffeeSmall) =>
      expectHint(addItems(captain, o.id, [{ product_id, quantity: 1, modifier_ids }]), "modifiers_invalid");
    await bad([]); // milk is required
    await bad([regular, oat]); // at most one milk
    await bad([regular, regular]); // twice
    await bad([regular, cheese]); // cheese is not a coffee add-on
    await bad([oldMilk]); // switched off
    await bad([cheese, cheese]);
    await bad([randomUUID()], sandwich);
    const ok = await addItems(captain, o.id, [{ product_id: sandwich, quantity: 1, modifier_ids: [cheese] }]);
    expect((await itemRow(ok.item_ids[0])).modifiers).toEqual([{ modifier_id: cheese, group_id: toppings, name: "Cheese", price_paise: 2500 }]);
    const items = await db.query(`select 1 from public.order_items where order_id = $1`, [o.id]);
    expect(items.rows).toHaveLength(1);
  });

  it("a required add-on group with every add-on switched off does not block the dish", async () => {
    // Its own group and dishes, so the shared menu above stays as it is.
    const fries = await createDish(db, biz, { name: "Fries" });
    const wrap = await createDish(db, biz, { name: "Paneer wrap", sale_price_paise: 0, has_variants: true });
    const wrapRegular = await createDish(db, biz, { name: "Paneer wrap Regular", sale_price_paise: 14000, variant_of: wrap, variant_label: "Regular" });
    const { dip, mayo, salsa } = await asUser(db, manager, async (s) => {
      const group = await s.one<{ id: string }>(
        `insert into public.modifier_groups (business_id, name, min_select, max_select) values ($1, 'Dip', 1, 1) returning id`,
        [biz.id],
      );
      const mod = `insert into public.modifiers (business_id, group_id, name, price_paise) values ($1, $2, $3, 1000) returning id`;
      const m1 = await s.one<{ id: string }>(mod, [biz.id, group.id, "Mayo"]);
      const m2 = await s.one<{ id: string }>(mod, [biz.id, group.id, "Salsa"]);
      const link = `insert into public.product_modifier_groups (product_id, group_id, business_id) values ($1, $2, $3)`;
      await s.query(link, [fries, group.id, biz.id]);
      await s.query(link, [wrap, group.id, biz.id]); // a size takes its main dish's groups
      return { dip: group.id, mayo: m1.id, salsa: m2.id };
    });
    const setDips = (active: boolean, ids: string[]) =>
      asUser(db, manager, (s) => s.query(`update public.modifiers set is_active = $1 where id = any ($2::uuid[])`, [active, ids]));

    const o = await openOrder(captain);
    // While a dip can be chosen, one must be.
    await expectHint(addItems(captain, o.id, [{ product_id: fries, quantity: 1 }]), "modifiers_invalid");
    await expectHint(addItems(captain, o.id, [{ product_id: wrapRegular, quantity: 1 }]), "modifiers_invalid");
    // One dip left: still required.
    await setDips(false, [mayo]);
    await expectHint(addItems(captain, o.id, [{ product_id: fries, quantity: 1 }]), "modifiers_invalid");
    await expectHint(addItems(captain, o.id, [{ product_id: fries, quantity: 1, modifier_ids: [mayo] }]), "modifiers_invalid");

    // Every dip switched off: the group is skipped and the dish sells without one.
    await setDips(false, [salsa]);
    const { item_ids } = await addItems(captain, o.id, [
      { product_id: fries, quantity: 1 },
      { product_id: wrapRegular, quantity: 1 },
    ]);
    expect((await itemRow(item_ids[0])).modifiers).toEqual([]);
    expect((await itemRow(item_ids[1])).modifiers).toEqual([]);
    // A switched-off dip still cannot be picked.
    await expectHint(addItems(captain, o.id, [{ product_id: fries, quantity: 1, modifier_ids: [salsa] }]), "modifiers_invalid");

    // Back on: required again.
    await setDips(true, [mayo]);
    await expectHint(addItems(captain, o.id, [{ product_id: fries, quantity: 1 }]), "modifiers_invalid");
    const withDip = await addItems(captain, o.id, [{ product_id: fries, quantity: 1, modifier_ids: [mayo] }]);
    expect((await itemRow(withDip.item_ids[0])).modifiers).toEqual([{ modifier_id: mayo, group_id: dip, name: "Mayo", price_paise: 1000 }]);
    await rpc(captain, "cancel_order", { p_order_id: o.id, p_reason: "test cleanup" });
  });

  it("refuses sold-out, inactive and foreign dishes, and bad quantities", async () => {
    const o = await openOrder(captain);
    await rpc(kitchen, "set_sold_out", { p_product_ids: [sandwich], p_sold_out: true });
    await expectHint(addItems(captain, o.id, [{ product_id: sandwich, quantity: 1 }]), "sold_out");
    await rpc(kitchen, "set_sold_out", { p_product_ids: [sandwich], p_sold_out: false });
    // Yesterday's sold-out mark has expired.
    await db.query(`update public.products set sold_out_on = public.ist_today() - 1 where id = $1`, [sandwich]);
    await addItems(captain, o.id, [{ product_id: sandwich, quantity: 1 }]);

    const retired = await createDish(db, biz, { name: "Retired cake" });
    await db.query(`update public.products set is_active = false where id = $1`, [retired]);
    await expectHint(addItems(captain, o.id, [{ product_id: retired, quantity: 1 }]), "item_unavailable");
    await expectHint(addItems(captain, o.id, [{ product_id: otherDish, quantity: 1 }]), "item_unavailable");
    for (const quantity of [0, -1, 10000, 1.2345, null]) {
      await expectHint(addItems(captain, o.id, [{ product_id: chai, quantity }]), "invalid");
    }
    await expectHint(addItems(captain, o.id, [{ product_id: chai, quantity: 1, bill_no: 21 }]), "invalid");
    await expectHint(addItems(captain, o.id, []), "invalid");
    await expectError(addItems(kitchen, o.id, [{ product_id: chai, quantity: 1 }]), /not allowed/i);
    await expectError(addItems(viewer, o.id, [{ product_id: chai, quantity: 1 }]), /not allowed/i);
  });

  it("open items need sales.price_override or menu.manage, a name, a price and a current GST rate", async () => {
    const o = await openOrder(cashier);
    const open = { name: "Birthday cake slice", unit_price_paise: 9000, gst_rate: 5, quantity: 1 };
    await expectError(addItems(cashier, o.id, [open]), /not allowed/i);
    await expectError(addItems(captain, o.id, [open]), /not allowed/i);
    const { item_ids } = await addItems(manager, o.id, [open]);
    const row = await itemRow(item_ids[0]);
    expect(row).toMatchObject({ product_id: null, name: "Birthday cake slice", unit_code: "NOS", station_id: null, price_includes_tax: true });
    expect(Number(row.unit_price_paise)).toBe(9000);
    await expectHint(addItems(manager, o.id, [{ ...open, gst_rate: 12 }]), "invalid"); // old slab
    await expectHint(addItems(manager, o.id, [{ ...open, gst_rate: null }]), "invalid");
    await expectHint(addItems(manager, o.id, [{ ...open, name: " " }]), "invalid");
    await expectHint(addItems(manager, o.id, [{ ...open, unit_price_paise: 10.5 }]), "invalid");
    await expectHint(addItems(manager, o.id, [{ ...open, modifier_ids: [oat] }]), "modifiers_invalid");
  });

  it("is idempotent per item client_uuid", async () => {
    const o = await openOrder(captain);
    const key = randomUUID();
    const first = await addItems(captain, o.id, [{ product_id: chai, quantity: 1, client_uuid: key }]);
    const again = await addItems(captain, o.id, [
      { product_id: chai, quantity: 1, client_uuid: key },
      { product_id: chai, quantity: 3 },
    ]);
    expect(again.item_ids[0]).toBe(first.item_ids[0]);
    expect(again.item_ids).toHaveLength(2);
    const rows = await db.query(`select 1 from public.order_items where order_id = $1`, [o.id]);
    expect(rows.rows).toHaveLength(2);
    const elsewhere = await openOrder(captain);
    await expectHint(addItems(captain, elsewhere.id, [{ product_id: chai, quantity: 1, client_uuid: key }]), "invalid");
  });

  it("only new items can be changed or removed", async () => {
    const o = await openOrder(captain);
    const { item_ids } = await addItems(captain, o.id, [{ product_id: chai, quantity: 1, note: "hot" }]);
    await rpc(captain, "update_order_item", { p_item_id: item_ids[0], p_quantity: 3, p_note: "extra hot" });
    expect(await itemRow(item_ids[0])).toMatchObject({ note: "extra hot" });
    await rpc(captain, "update_order_item", { p_item_id: item_ids[0], p_quantity: null, p_note: "" });
    const row = await itemRow(item_ids[0]);
    expect(Number(row.quantity)).toBe(3);
    expect(row.note).toBeNull();
    await expectHint(rpc(captain, "update_order_item", { p_item_id: item_ids[0], p_quantity: 0, p_note: null }), "invalid");

    const second = await addItems(captain, o.id, [{ product_id: sandwich, quantity: 1 }]);
    const version = async () =>
      (await db.query<{ v: string }>(`select xmin::text as v from public.orders where id = $1`, [o.id])).rows[0].v;
    const before = await version();
    await rpc(captain, "remove_order_item", { p_item_id: second.item_ids[0] });
    expect(await itemRow(second.item_ids[0])).toBeUndefined();
    // The order row changes too, so live screens (which never see deletes) refresh.
    expect(await version()).not.toBe(before);

    await rpc(captain, "send_kot", { p_order_id: o.id });
    await expectHint(rpc(captain, "update_order_item", { p_item_id: item_ids[0], p_quantity: 1, p_note: null }), "item_sent");
    await expectHint(rpc(captain, "remove_order_item", { p_item_id: item_ids[0] }), "item_sent");
    await expectError(rpc(kitchen, "remove_order_item", { p_item_id: item_ids[0] }), /not allowed/i);
    await expectError(rpc(outsider, "update_order_item", { p_item_id: item_ids[0], p_quantity: 1, p_note: null }), /not allowed/i);
  });

  it("a dish removed on another device answers 'stale' to staff of that order, and 'Not allowed' to everyone else", async () => {
    const o = await openOrder(captain, { outlet_id: outlet2 });
    const { item_ids } = await addItems(captain, o.id, [
      { product_id: chai, quantity: 1 },
      { product_id: sandwich, quantity: 1 },
    ]);
    await rpc(cashier, "remove_order_item", { p_item_id: item_ids[0] });
    expect(await itemRow(item_ids[0])).toBeUndefined();

    // The second device is told the order changed, so it refreshes.
    await expectHint(rpc(captain, "update_order_item", { p_item_id: item_ids[0], p_quantity: 2, p_note: null }), "stale");
    await expectHint(rpc(captain, "remove_order_item", { p_item_id: item_ids[0] }), "stale");
    await expectHint(rpc(manager, "void_order_item", { p_item_id: item_ids[0], p_reason: "spilled" }), "stale");
    await expectHint(rpc(manager, "comp_order_item", { p_item_id: item_ids[0], p_comp: true, p_reason: "late" }), "stale");

    // Nobody who could not change that order learns the dish ever existed.
    await expectError(rpc(outsider, "remove_order_item", { p_item_id: item_ids[0] }), /^Not allowed$/);
    await expectError(rpc(captainOut1, "remove_order_item", { p_item_id: item_ids[0] }), /^Not allowed$/);
    await expectError(rpc(kitchen, "update_order_item", { p_item_id: item_ids[0], p_quantity: 1, p_note: null }), /^Not allowed$/);
    await expectError(rpc(captain, "void_order_item", { p_item_id: item_ids[0], p_reason: "spilled" }), /^Not allowed$/);
    // An id that never existed stays "Not allowed", even for the owner.
    await expectError(rpc(owner, "update_order_item", { p_item_id: randomUUID(), p_quantity: 1, p_note: null }), /^Not allowed$/);
    await expectError(rpc(owner, "remove_order_item", { p_item_id: randomUUID() }), /^Not allowed$/);

    // The other dish is untouched.
    await rpc(captain, "update_order_item", { p_item_id: item_ids[1], p_quantity: 2, p_note: null });
    expect(Number((await itemRow(item_ids[1])).quantity)).toBe(2);
    await rpc(captain, "cancel_order", { p_order_id: o.id, p_reason: "test cleanup" });
  });
});

describe("kitchen tickets", () => {
  it("the print page records the first print of a KOT", async () => {
    const o = await orderWithKot(captain);
    const printedAt = async () =>
      (await db.query<{ t: string | null }>(`select printed_at::text as t from public.kots where id = $1`, [o.kot.kot_id])).rows[0].t;
    expect(await printedAt()).toBeNull();
    await rpc(captain, "mark_kot_printed", { p_kot_id: o.kot.kot_id });
    const first = await printedAt();
    expect(first).not.toBeNull();
    // A reprint (here from the kitchen) keeps the first time.
    await rpc(kitchen, "mark_kot_printed", { p_kot_id: o.kot.kot_id });
    expect(await printedAt()).toBe(first);

    // orders.take or kitchen.use, the outlet, the business; unknown tickets look the same.
    for (const user of [dispatch, viewer, outsider]) {
      await expectError(rpc(user, "mark_kot_printed", { p_kot_id: o.kot.kot_id }), /^Not allowed$/);
    }
    await expectError(rpc(owner, "mark_kot_printed", { p_kot_id: randomUUID() }), /^Not allowed$/);
    const elsewhere = await orderWithKot(captain, { outlet_id: outlet2 });
    await expectError(rpc(captainOut1, "mark_kot_printed", { p_kot_id: elsewhere.kot.kot_id }), /^Not allowed$/);
    await rpc(cashier, "mark_kot_printed", { p_kot_id: elsewhere.kot.kot_id });
    expect((await db.query(`select 1 from public.kots where id = $1 and printed_at is not null`, [elsewhere.kot.kot_id])).rows).toHaveLength(1);
    await expectError(asAnon(db, (s) => s.rpc("mark_kot_printed", { p_kot_id: o.kot.kot_id })), /permission denied/);
  });

  it("one KOT per send, numbered per outlet per day", async () => {
    await db.query(
      `insert into public.restaurant_counters (outlet_id, kind, counter_date, last_value) values ($1, 'kot', public.ist_today() - 1, 41)`,
      [outlet2],
    );
    const counts = await db.query<{ n: number }>(`select count(*)::int as n from public.kots where outlet_id = $1`, [outlet2]);
    const a = await orderWithKot(captain, { outlet_id: outlet2 });
    expect(a.kot.kot_no).toBe(counts.rows[0].n + 1);
    const b = await orderWithKot(captain, { outlet_id: outlet2 });
    expect(b.kot.kot_no).toBe(a.kot.kot_no + 1);
    expect(a.kot.item_count).toBe(2);

    const kot = (await db.query<Row>(`select *, kot_date::text as day, public.ist_today()::text as today from public.kots where id = $1`, [a.kot.kot_id])).rows[0];
    expect(kot).toMatchObject({ order_id: a.id, outlet_id: outlet2, business_id: biz.id, created_by: captain });
    expect(kot.day).toBe(kot.today);
    const items = (await db.query<Row>(`select * from public.order_items where order_id = $1`, [a.id])).rows;
    expect(items.every((i) => i.status === "sent" && i.kot_id === a.kot.kot_id && i.sent_at)).toBe(true);

    await expectHint(rpc(captain, "send_kot", { p_order_id: a.id }), "nothing_to_send");
    await addItems(captain, a.id, [{ product_id: chai, quantity: 1 }]);
    const second = await rpc<{ kot_no: number; item_count: number }>(captain, "send_kot", { p_order_id: a.id });
    expect(second).toMatchObject({ kot_no: b.kot.kot_no + 1, item_count: 1 });
    await expectError(rpc(kitchen, "send_kot", { p_order_id: a.id }), /not allowed/i);
  });

  it("kitchen moves items along; the order is ready when every sent item is", async () => {
    const o = await orderWithKot(captain);
    const [tea, sand] = o.itemIds;
    await rpc(kitchen, "set_item_status", { p_item_ids: [tea], p_status: "preparing" });
    await expectHint(rpc(kitchen, "set_item_status", { p_item_ids: [tea], p_status: "served" }), "status_invalid");
    await expectHint(rpc(kitchen, "set_item_status", { p_item_ids: [tea], p_status: "new" }), "invalid");
    await rpc(kitchen, "set_item_status", { p_item_ids: [tea], p_status: "ready" });
    expect((await itemRow(tea)).ready_at).not.toBeNull();
    expect((await orderRow(o.id)).ready_at).toBeNull();

    // A new item not yet sent does not hold the order back.
    const later = await addItems(captain, o.id, [{ product_id: chai, quantity: 1 }]);
    await expectHint(rpc(kitchen, "set_item_status", { p_item_ids: later.item_ids, p_status: "ready" }), "status_invalid");
    await rpc(kitchen, "set_item_status", { p_item_ids: [tea, sand], p_status: "ready" }); // tea is already ready: fine
    expect((await orderRow(o.id)).ready_at).not.toBeNull();

    // Recall clears it again.
    await rpc(captain, "set_item_status", { p_item_ids: [sand], p_status: "preparing" });
    expect((await itemRow(sand)).ready_at).toBeNull();
    expect((await orderRow(o.id)).ready_at).toBeNull();
    await rpc(kitchen, "set_item_status", { p_item_ids: [sand], p_status: "ready" });
    await rpc(kitchen, "set_item_status", { p_item_ids: [sand], p_status: "served" });
    expect((await itemRow(sand)).served_at).not.toBeNull();
    expect((await orderRow(o.id)).ready_at).not.toBeNull();

    await expectError(rpc(viewer, "set_item_status", { p_item_ids: [tea], p_status: "served" }), /not allowed/i);
    await expectError(rpc(kitchen, "set_item_status", { p_item_ids: [tea, randomUUID()], p_status: "served" }), /not allowed/i);
    await expectError(addItems(kitchen, o.id, [{ product_id: chai, quantity: 1 }]), /not allowed/i);
  });

  it("handing over serves the ready items; a new KOT brings the token back", async () => {
    const o = await orderWithKot(cashier);
    await rpc(kitchen, "set_item_status", { p_item_ids: o.itemIds, p_status: "ready" });
    await rpc(cashier, "hand_over_order", { p_order_id: o.id });
    let row = await orderRow(o.id);
    expect(row.handed_over_at).not.toBeNull();
    expect(row.ready_at).not.toBeNull();
    const items = (await db.query<Row>(`select status from public.order_items where order_id = $1`, [o.id])).rows;
    expect(items.map((i) => i.status)).toEqual(["served", "served"]);

    await addItems(cashier, o.id, [{ product_id: chai, quantity: 1 }]);
    await rpc(cashier, "send_kot", { p_order_id: o.id });
    row = await orderRow(o.id);
    expect(row.handed_over_at).toBeNull();
    expect(row.ready_at).toBeNull();
    await expectError(rpc(viewer, "hand_over_order", { p_order_id: o.id }), /not allowed/i);
  });
});

describe("void, comp and cancel", () => {
  it("voiding a sent item needs orders.void and a reason, and is audited", async () => {
    const o = await orderWithKot(captain);
    const fresh = await addItems(captain, o.id, [{ product_id: chai, quantity: 1 }]);
    await expectError(rpc(captain, "void_order_item", { p_item_id: o.itemIds[0], p_reason: "guest changed mind" }), /not allowed/i);
    await expectError(rpc(cashier, "void_order_item", { p_item_id: o.itemIds[0], p_reason: "guest changed mind" }), /not allowed/i);
    await expectHint(rpc(manager, "void_order_item", { p_item_id: o.itemIds[0], p_reason: "no" }), "reason_required");
    await expectHint(rpc(manager, "void_order_item", { p_item_id: fresh.item_ids[0], p_reason: "not needed" }), "item_not_sent");

    await rpc(manager, "void_order_item", { p_item_id: o.itemIds[0], p_reason: " guest changed mind " });
    const row = await itemRow(o.itemIds[0]);
    expect(row).toMatchObject({ status: "void", void_reason: "guest changed mind", voided_by: manager });
    expect(row.voided_at).not.toBeNull();
    const log = await audits("order.item_voided", o.itemIds[0]);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ business_id: biz.id, actor_id: manager, entity: "order_items" });
    expect(log[0].after).toMatchObject({ order_id: o.id, name: "Masala chai", reason: "guest changed mind" });
    await expectHint(rpc(manager, "void_order_item", { p_item_id: o.itemIds[0], p_reason: "again please" }), "item_void");
  });

  it("comping marks a dish free with a reason, and back; both audited", async () => {
    const o = await orderWithKot(captain);
    await expectError(rpc(cashier, "comp_order_item", { p_item_id: o.itemIds[1], p_comp: true, p_reason: "birthday" }), /not allowed/i);
    await expectHint(rpc(owner, "comp_order_item", { p_item_id: o.itemIds[1], p_comp: true, p_reason: "" }), "reason_required");
    await rpc(owner, "comp_order_item", { p_item_id: o.itemIds[1], p_comp: true, p_reason: "Birthday treat" });
    expect(await itemRow(o.itemIds[1])).toMatchObject({ is_comp: true, comp_reason: "Birthday treat" });
    await rpc(owner, "comp_order_item", { p_item_id: o.itemIds[1], p_comp: false, p_reason: null });
    expect(await itemRow(o.itemIds[1])).toMatchObject({ is_comp: false, comp_reason: null });
    const log = await audits("order.item_comped", o.itemIds[1]);
    expect(log.map((l) => l.after.is_comp)).toEqual(expect.arrayContaining([true, false]));
    expect(log).toHaveLength(2);
  });

  it("cancelling: orders.take before the kitchen has anything, orders.void after", async () => {
    const quiet = await openOrder(captain, { order_type: "dine_in", table_id: t3 });
    await addItems(captain, quiet.id, [{ product_id: chai, quantity: 1 }]);
    await expectHint(rpc(captain, "cancel_order", { p_order_id: quiet.id, p_reason: "x" }), "reason_required");
    await rpc(captain, "cancel_order", { p_order_id: quiet.id, p_reason: "Guests left" });
    const row = await orderRow(quiet.id);
    expect(row).toMatchObject({ status: "cancelled", cancel_reason: "Guests left", cancelled_by: captain });
    const items = (await db.query<Row>(`select status, void_reason from public.order_items where order_id = $1`, [quiet.id])).rows;
    expect(items).toEqual([{ status: "void", void_reason: "Order cancelled: Guests left" }]);
    expect(await audits("order.cancelled", quiet.id)).toHaveLength(1);
    await rpc(captain, "cancel_order", { p_order_id: quiet.id, p_reason: "Guests left" }); // twice: no error
    await expectHint(addItems(captain, quiet.id, [{ product_id: chai, quantity: 1 }]), "order_closed");

    const cooking = await orderWithKot(captain);
    await expectError(rpc(captain, "cancel_order", { p_order_id: cooking.id, p_reason: "Guests left" }), /not allowed/i);
    await rpc(manager, "cancel_order", { p_order_id: cooking.id, p_reason: "Guests left" });
    // The kitchen screen drops the items.
    const left = await db.query(`select 1 from public.order_items where order_id = $1 and status <> 'void'`, [cooking.id]);
    expect(left.rows).toHaveLength(0);
  });
});

describe("tables: move and merge", () => {
  it("moves an order to a free table of the outlet", async () => {
    const a = await openOrder(captain, { order_type: "dine_in", table_id: t1 });
    const b = await openOrder(captain, { order_type: "dine_in", table_id: t3 });
    await expectHint(rpc(captain, "move_order", { p_order_id: b.id, p_table_id: t1 }), "table_busy");
    await expectHint(rpc(captain, "move_order", { p_order_id: b.id, p_table_id: tOut2 }), "table_invalid");
    await expectHint(rpc(captain, "move_order", { p_order_id: b.id, p_table_id: tOff }), "table_invalid");
    await rpc(captain, "move_order", { p_order_id: b.id, p_table_id: t2 });
    expect((await orderRow(b.id)).table_id).toBe(t2);
    await rpc(captain, "move_order", { p_order_id: b.id, p_table_id: null });
    expect((await orderRow(b.id)).table_id).toBeNull();
    const takeaway = await openOrder(captain);
    await expectHint(rpc(captain, "move_order", { p_order_id: takeaway.id, p_table_id: t3 }), "invalid");
    await expectError(rpc(kitchen, "move_order", { p_order_id: b.id, p_table_id: t3 }), /not allowed/i);
    for (const id of [a.id, b.id, takeaway.id]) await rpc(captain, "cancel_order", { p_order_id: id, p_reason: "test cleanup" });
  });

  it("merges one open order into another, moving items and KOTs; audited", async () => {
    const into = await orderWithKot(captain, { order_type: "dine_in", table_id: t1, guests: 2 });
    const from = await orderWithKot(captain, { order_type: "dine_in", table_id: t3, guests: 3 });
    await addItems(captain, from.id, [{ product_id: chai, quantity: 1 }]);
    await rpc(captain, "merge_orders", { p_from_order_id: from.id, p_into_order_id: into.id });

    const moved = await db.query(`select 1 from public.order_items where order_id = $1`, [into.id]);
    expect(moved.rows).toHaveLength(5);
    const kots = await db.query(`select 1 from public.kots where order_id = $1`, [into.id]);
    expect(kots.rows).toHaveLength(2);
    const gone = await orderRow(from.id);
    expect(gone).toMatchObject({ status: "cancelled", cancel_reason: `Merged into #${into.order_no}` });
    expect((await orderRow(into.id)).guests).toBe(5);
    const log = await audits("order.merged", into.id);
    expect(log).toHaveLength(1);
    expect(log[0].before).toMatchObject({ order_id: from.id, order_no: from.order_no });
    // T3 is free again.
    const next = await openOrder(captain, { order_type: "dine_in", table_id: t3 });

    await expectHint(rpc(captain, "merge_orders", { p_from_order_id: into.id, p_into_order_id: into.id }), "merge_invalid");
    await expectHint(rpc(captain, "merge_orders", { p_from_order_id: from.id, p_into_order_id: into.id }), "merge_invalid");
    const elsewhere = await openOrder(captain, { outlet_id: outlet2 });
    await expectHint(rpc(captain, "merge_orders", { p_from_order_id: elsewhere.id, p_into_order_id: into.id }), "merge_invalid");
    await rpc(captain, "set_order_billed", { p_order_id: into.id, p_billed: true });
    await expectHint(rpc(captain, "merge_orders", { p_from_order_id: next.id, p_into_order_id: into.id }), "merge_invalid");
    await expectError(rpc(outsider, "merge_orders", { p_from_order_id: next.id, p_into_order_id: into.id }), /not allowed/i);
    for (const id of [into.id, next.id, elsewhere.id]) await rpc(manager, "cancel_order", { p_order_id: id, p_reason: "test cleanup" });
  });
});

describe("waiting QR orders", () => {
  /** A guest's QR order as the public ordering flow will create it. */
  async function pendingOrder() {
    const id = randomUUID();
    await db.query(
      `insert into public.orders (id, business_id, outlet_id, order_no, order_type, channel, status, client_uuid)
       values ($1, $2, $3, public.next_restaurant_number($3, 'order'), 'dine_in', 'qr', 'pending', $4)`,
      [id, biz.id, biz.outletId, randomUUID()],
    );
    await db.query(
      `insert into public.order_items (order_id, business_id, outlet_id, product_id, name, unit_price_paise, price_includes_tax,
                                       gst_rate, unit_code, quantity, status)
       values ($1, $2, $3, $4, 'Masala chai', 3000, true, 5, 'NOS', 2, 'pending')`,
      [id, biz.id, biz.outletId, chai],
    );
    return id;
  }

  it("staff accept or reject them", async () => {
    const a = await pendingOrder();
    const added = await addItems(captain, a, [{ product_id: sandwich, quantity: 1 }]);
    expect((await itemRow(added.item_ids[0])).status).toBe("pending");
    await expectHint(rpc(captain, "set_order_billed", { p_order_id: a, p_billed: true }), "order_pending");
    await expectHint(rpc(cashier, "ensure_order_bill", { p_order_id: a, p_bill_no: 1 }), "order_pending");
    await rpc(captain, "accept_order", { p_order_id: a });
    await rpc(captain, "accept_order", { p_order_id: a }); // already accepted: no error
    expect((await orderRow(a)).status).toBe("open");
    const statuses = (await db.query<Row>(`select status from public.order_items where order_id = $1`, [a])).rows.map((r) => r.status);
    expect(statuses).toEqual(["new", "new"]);
    await expectHint(rpc(captain, "reject_order", { p_order_id: a, p_reason: "Kitchen closed" }), "order_not_pending");

    const b = await pendingOrder();
    await expectError(rpc(kitchen, "reject_order", { p_order_id: b, p_reason: "Kitchen closed" }), /not allowed/i);
    await expectHint(rpc(captain, "reject_order", { p_order_id: b, p_reason: "" }), "reason_required");
    await rpc(captain, "reject_order", { p_order_id: b, p_reason: "Kitchen closed" });
    expect(await orderRow(b)).toMatchObject({ status: "cancelled", cancel_reason: "Kitchen closed" });
    expect(await audits("order.rejected", b)).toHaveLength(1);
    await expectHint(rpc(captain, "accept_order", { p_order_id: b }), "order_closed");
    await rpc(captain, "cancel_order", { p_order_id: a, p_reason: "test cleanup" });
  });

  it("sending a KOT for a waiting order accepts it", async () => {
    const c = await pendingOrder();
    const kot = await rpc<{ item_count: number }>(captain, "send_kot", { p_order_id: c });
    expect(kot.item_count).toBe(1);
    expect((await orderRow(c)).status).toBe("open");
    await rpc(manager, "cancel_order", { p_order_id: c, p_reason: "test cleanup" });
  });
});

describe("order details, check and split", () => {
  it("update_order: discount needs sales.discount within the role limit; service charge only off or back on", async () => {
    const o = await openOrder(captain, { order_type: "dine_in", table_id: t1 });
    await rpc(captain, "update_order", { p_order_id: o.id, p: JSON.stringify({ guests: 4, customer_name: " Riya ", note: "window seat" }) });
    expect(await orderRow(o.id)).toMatchObject({ guests: 4, customer_name: "Riya", note: "window seat" });

    const discount = (d: unknown) => JSON.stringify({ discount: d });
    await expectError(rpc(captain, "update_order", { p_order_id: o.id, p: discount({ kind: "percent", percent: 5 }) }), /not allowed/i);
    await expectError(rpc(cashier, "update_order", { p_order_id: o.id, p: discount({ kind: "percent", percent: 5 }) }), /not allowed/i);
    await rpc(manager, "update_order", { p_order_id: o.id, p: discount({ kind: "percent", percent: 10 }) });
    expect((await orderRow(o.id)).discount).toEqual({ kind: "percent", percent: 10 });
    await expectHint(rpc(manager, "update_order", { p_order_id: o.id, p: discount({ kind: "percent", percent: 30 }) }), "discount_over_limit");
    await rpc(owner, "update_order", { p_order_id: o.id, p: discount({ kind: "amount", paise: 5000 }) });
    expect((await orderRow(o.id)).discount).toEqual({ kind: "amount", paise: 5000 });
    await expectHint(rpc(owner, "update_order", { p_order_id: o.id, p: discount({ kind: "amount", paise: 1.5 }) }), "invalid");
    await expectHint(rpc(owner, "update_order", { p_order_id: o.id, p: discount({ kind: "coupon" }) }), "invalid");
    await rpc(owner, "update_order", { p_order_id: o.id, p: discount(null) });
    expect((await orderRow(o.id)).discount).toBeNull();

    const sc = (v: number) => JSON.stringify({ service_charge_percent: v });
    await rpc(captain, "update_order", { p_order_id: o.id, p: sc(0) });
    expect(Number((await orderRow(o.id)).service_charge_percent)).toBe(0);
    await expectHint(rpc(captain, "update_order", { p_order_id: o.id, p: sc(5) }), "invalid");
    await rpc(captain, "update_order", { p_order_id: o.id, p: sc(10) });
    expect(Number((await orderRow(o.id)).service_charge_percent)).toBe(10);

    // Turning it into a takeaway frees the table and drops the service charge.
    await rpc(captain, "update_order", { p_order_id: o.id, p: JSON.stringify({ order_type: "takeaway" }) });
    let row = await orderRow(o.id);
    expect(row).toMatchObject({ order_type: "takeaway", table_id: null });
    expect(Number(row.service_charge_percent)).toBe(0);
    await expectHint(rpc(captain, "update_order", { p_order_id: o.id, p: sc(10) }), "invalid");
    await rpc(captain, "update_order", { p_order_id: o.id, p: JSON.stringify({ order_type: "dine_in" }) });
    row = await orderRow(o.id);
    expect(Number(row.service_charge_percent)).toBe(10);
    await expectHint(rpc(captain, "update_order", { p_order_id: o.id, p: JSON.stringify({ customer_phone: "12345" }) }), "invalid");
    await expectHint(rpc(captain, "update_order", { p_order_id: o.id, p: JSON.stringify({ customer_id: other.id }) }), "invalid");
    await rpc(captain, "cancel_order", { p_order_id: o.id, p_reason: "test cleanup" });
  });

  it("printing the check locks the order until it is reopened", async () => {
    const o = await openOrder(captain);
    await expectHint(rpc(captain, "set_order_billed", { p_order_id: o.id, p_billed: true }), "order_empty");
    const { item_ids } = await addItems(captain, o.id, [{ product_id: chai, quantity: 1 }]);
    await rpc(captain, "set_order_billed", { p_order_id: o.id, p_billed: true });
    expect((await orderRow(o.id)).billed_at).not.toBeNull();
    expect((await orderRow(o.id)).status).toBe("billed");
    await expectHint(addItems(captain, o.id, [{ product_id: chai, quantity: 1 }]), "order_billed");
    await expectHint(rpc(captain, "remove_order_item", { p_item_id: item_ids[0] }), "order_billed");
    await rpc(captain, "set_order_billed", { p_order_id: o.id, p_billed: false });
    expect(await orderRow(o.id)).toMatchObject({ status: "open", billed_at: null });
    await addItems(captain, o.id, [{ product_id: chai, quantity: 1 }]);
    await rpc(captain, "cancel_order", { p_order_id: o.id, p_reason: "test cleanup" });
  });
});

describe("settling an order", () => {
  it("captains cannot bill; the cashier posts a real invoice with the bill's key and links it", async () => {
    const o = await orderWithKot(captain, { order_type: "dine_in", table_id: t1 });
    await expectError(rpc(captain, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 }), /not allowed/i);
    await expectError(rpc(kitchen, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 }), /not allowed/i);
    await expectHint(rpc(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 2 }), "bill_empty");
    const key = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 });
    expect(await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 })).toBe(key);
    await expectHint(rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 2, p_invoice_id: randomUUID() }), "bill_missing");

    const posted = await postBill(cashier, o.id, 1, key);
    expect(posted.duplicate).toBe(false);

    // Wrong invoices are refused: another sale of this outlet, another business's sale.
    const stray = await asService(db, (s) =>
      s.rpc("post_sales_invoice", {
        p_actor: cashier,
        p: JSON.stringify(buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines: [{ productId: chai, unitPricePaise: 3000, gstRate: 5 }] })),
      }),
    );
    const theirs = await asService(db, (s) =>
      s.rpc("post_sales_invoice", {
        p_actor: outsider,
        p: JSON.stringify(buildInvoicePayload({ businessId: other.id, outletId: other.outletId, lines: [{ productId: otherDish, unitPricePaise: 10000, gstRate: 5 }] })),
      }),
    );
    await expectHint(rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: stray.invoice_id }), "invoice_mismatch");
    await expectHint(rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: theirs.invoice_id }), "invoice_mismatch");
    await expectError(rpc(captain, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: posted.invoice_id }), /not allowed/i);
    await expectError(rpc(outsider, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: posted.invoice_id }), /not allowed/i);

    const linked = await rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: posted.invoice_id });
    expect(linked).toEqual({ settled: true });
    const row = await orderRow(o.id);
    expect(row.status).toBe("settled");
    expect(row.settled_at).not.toBeNull();
    const bill = (await db.query<Row>(`select * from public.order_bills where order_id = $1`, [o.id])).rows[0];
    expect(bill).toMatchObject({ invoice_id: posted.invoice_id, client_uuid: key, bill_no: 1, outlet_id: biz.outletId });

    // Retries are safe all the way through.
    expect(await rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: posted.invoice_id })).toEqual({ settled: true });
    expect(await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 })).toBe(key);
    const retried = await postBill(cashier, o.id, 1, key);
    expect(retried).toMatchObject({ invoice_id: posted.invoice_id, duplicate: true });

    // The table is free; the paid order is closed for changes.
    const next = await openOrder(captain, { order_type: "dine_in", table_id: t1 });
    await expectHint(addItems(captain, o.id, [{ product_id: chai, quantity: 1 }]), "order_closed");
    await expectHint(rpc(manager, "void_order_item", { p_item_id: o.itemIds[0], p_reason: "wrong dish" }), "order_closed");
    await expectHint(rpc(manager, "comp_order_item", { p_item_id: o.itemIds[0], p_comp: true, p_reason: "late" }), "order_closed");
    await expectHint(rpc(manager, "cancel_order", { p_order_id: o.id, p_reason: "changed mind" }), "order_closed");
    await expectHint(rpc(captain, "move_order", { p_order_id: o.id, p_table_id: t2 }), "order_closed");
    // The kitchen can still finish and hand over a paid order.
    await rpc(kitchen, "set_item_status", { p_item_ids: o.itemIds, p_status: "ready" });
    await rpc(kitchen, "hand_over_order", { p_order_id: o.id });
    await rpc(captain, "cancel_order", { p_order_id: next.id, p_reason: "test cleanup" });
  });

  it("split bills: the order is settled when every bill with items is paid", async () => {
    const o = await openOrder(cashier, { order_type: "dine_in", table_id: t2 });
    const { item_ids } = await addItems(cashier, o.id, [
      { product_id: chai, quantity: 2 },
      { product_id: coffeeSmall, quantity: 1, modifier_ids: [regular], bill_no: 2 },
      { product_id: sandwich, quantity: 1 },
    ]);
    await rpc(cashier, "send_kot", { p_order_id: o.id });
    await rpc(cashier, "set_item_bill", { p_item_ids: [item_ids[2]], p_bill_no: 3 });
    await expectHint(rpc(cashier, "set_item_bill", { p_item_ids: [item_ids[2]], p_bill_no: 21 }), "invalid");
    await rpc(cashier, "set_item_bill", { p_item_ids: [item_ids[2]], p_bill_no: 2 });

    const key1 = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 });
    const key2 = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 2 });
    expect(key1).not.toBe(key2);
    const one = await postBill(cashier, o.id, 1, key1);
    expect(await rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: one.invoice_id })).toEqual({ settled: false });
    expect((await orderRow(o.id)).status).toBe("open");

    // A paid bill is frozen; the rest of the order is not.
    await expectHint(rpc(cashier, "set_item_bill", { p_item_ids: [item_ids[1]], p_bill_no: 1 }), "bill_paid");
    await expectHint(addItems(cashier, o.id, [{ product_id: chai, quantity: 1, bill_no: 1 }]), "bill_paid");
    await expectHint(rpc(manager, "void_order_item", { p_item_id: item_ids[0], p_reason: "spilled" }), "bill_paid");
    await expectHint(rpc(manager, "cancel_order", { p_order_id: o.id, p_reason: "walk out" }), "order_part_paid");
    const other1 = await openOrder(cashier);
    await addItems(cashier, other1.id, [{ product_id: chai, quantity: 1 }]);
    await expectHint(rpc(cashier, "merge_orders", { p_from_order_id: other1.id, p_into_order_id: o.id }), "order_part_paid");

    const two = await postBill(cashier, o.id, 2, key2);
    expect(await rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 2, p_invoice_id: two.invoice_id })).toEqual({ settled: true });
    expect((await orderRow(o.id)).status).toBe("settled");
    // Another bill's invoice cannot be linked to bill 1.
    await expectHint(rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: two.invoice_id }), "invoice_mismatch");
    const invoices = await db.query(`select 1 from public.sales_invoices where client_uuid = any ($1)`, [[key1, key2]]);
    expect(invoices.rows).toHaveLength(2);
    await rpc(cashier, "cancel_order", { p_order_id: other1.id, p_reason: "test cleanup" });
  });

  it("a bill posted but not linked yet counts as paid; if that invoice is cancelled the bill gets a new key", async () => {
    const o = await orderWithKot(cashier);
    const key = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 });
    const posted = await postBill(cashier, o.id, 1, key);
    // The link never happened (say the network dropped): the order must not change under the invoice.
    await expectHint(rpc(manager, "cancel_order", { p_order_id: o.id, p_reason: "walked out" }), "order_part_paid");
    await expectHint(addItems(cashier, o.id, [{ product_id: chai, quantity: 1 }]), "bill_paid");
    await expectHint(rpc(manager, "void_order_item", { p_item_id: o.itemIds[0], p_reason: "spilled" }), "bill_paid");
    await expectHint(rpc(manager, "comp_order_item", { p_item_id: o.itemIds[0], p_comp: true, p_reason: "late" }), "bill_paid");
    await expectHint(rpc(cashier, "set_item_bill", { p_item_ids: [o.itemIds[0]], p_bill_no: 2 }), "bill_paid");
    const extra = await openOrder(cashier);
    await addItems(cashier, extra.id, [{ product_id: chai, quantity: 1 }]);
    await expectHint(rpc(cashier, "merge_orders", { p_from_order_id: extra.id, p_into_order_id: o.id }), "order_part_paid");
    await expectHint(rpc(cashier, "merge_orders", { p_from_order_id: o.id, p_into_order_id: extra.id }), "order_part_paid");

    // Someone cancels that invoice from Sales: it can no longer settle the order, and the bill is unpaid again.
    await asUser(db, owner, (s) => s.rpc("cancel_sales_invoice", { p_invoice_id: posted.invoice_id, p_reason: "Posted by mistake" }));
    await expectHint(rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: posted.invoice_id }), "invoice_mismatch");
    const fresh = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 });
    expect(fresh).not.toBe(key);
    expect(await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 })).toBe(fresh);
    const again = await postBill(cashier, o.id, 1, fresh);
    expect(again.invoice_id).not.toBe(posted.invoice_id);
    expect(await rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: again.invoice_id })).toEqual({ settled: true });
    await rpc(cashier, "cancel_order", { p_order_id: extra.id, p_reason: "test cleanup" });
  });

  it("a paid bill freezes its dishes and the order's discount and service charge", async () => {
    const o = await openOrder(cashier, { order_type: "dine_in" });
    expect(Number((await orderRow(o.id)).service_charge_percent)).toBe(10);
    const { item_ids } = await addItems(cashier, o.id, [
      { product_id: chai, quantity: 1 },
      { product_id: sandwich, quantity: 1, bill_no: 2 },
    ]);
    // Bill 1 is paid at the counter before anything went to the kitchen (posted; the link comes later).
    const key1 = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 });
    const one = await postBill(cashier, o.id, 1, key1);

    await expectHint(rpc(cashier, "update_order_item", { p_item_id: item_ids[0], p_quantity: 3, p_note: null }), "bill_paid");
    await expectHint(rpc(cashier, "remove_order_item", { p_item_id: item_ids[0] }), "bill_paid");
    expect(Number((await itemRow(item_ids[0])).quantity)).toBe(1);
    // Bill 2 is not paid: its dish still changes.
    await rpc(cashier, "update_order_item", { p_item_id: item_ids[1], p_quantity: 2, p_note: "no onion" });
    expect(await itemRow(item_ids[1])).toMatchObject({ note: "no onion" });

    const patch = (p: Record<string, unknown>) => JSON.stringify(p);
    await expectHint(rpc(owner, "update_order", { p_order_id: o.id, p: patch({ discount: { kind: "percent", percent: 5 } }) }), "bill_paid");
    await expectHint(rpc(owner, "update_order", { p_order_id: o.id, p: patch({ discount: { kind: "amount", paise: 1000 } }) }), "bill_paid");
    await expectHint(rpc(cashier, "update_order", { p_order_id: o.id, p: patch({ service_charge_percent: 0 }) }), "bill_paid");
    // A takeaway would drop the service charge: refused as well.
    await expectHint(rpc(cashier, "update_order", { p_order_id: o.id, p: patch({ order_type: "takeaway" }) }), "bill_paid");
    // Sending the same values again, and the other details, still works.
    await rpc(owner, "update_order", { p_order_id: o.id, p: patch({ discount: null, service_charge_percent: 10, guests: 3, note: "birthday" }) });
    const row = await orderRow(o.id);
    expect(row).toMatchObject({ guests: 3, note: "birthday", discount: null, order_type: "dine_in" });
    expect(Number(row.service_charge_percent)).toBe(10);

    // Paying the rest settles the order as usual.
    expect(await rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: one.invoice_id })).toEqual({ settled: false });
    const key2 = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 2 });
    const two = await postBill(cashier, o.id, 2, key2);
    expect(await rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 2, p_invoice_id: two.invoice_id })).toEqual({ settled: true });
  });

  it("pay first at the counter, then send the KOT (quick service)", async () => {
    const o = await openOrder(cashier);
    await addItems(cashier, o.id, [{ product_id: chai, quantity: 1 }]);
    const key = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 });
    const inv = await postBill(cashier, o.id, 1, key);
    expect(await rpc(cashier, "link_order_bill", { p_order_id: o.id, p_bill_no: 1, p_invoice_id: inv.invoice_id })).toEqual({ settled: true });
    const kot = await rpc<{ item_count: number }>(cashier, "send_kot", { p_order_id: o.id });
    expect(kot.item_count).toBe(1);
    expect((await orderRow(o.id)).status).toBe("settled");
  });
});

describe("sold out", () => {
  it("a main dish takes its sizes with it; kitchen or menu.manage only", async () => {
    await expectError(rpc(captain, "set_sold_out", { p_product_ids: [coffee], p_sold_out: true }), /not allowed/i);
    await expectError(rpc(outsider, "set_sold_out", { p_product_ids: [coffee], p_sold_out: true }), /not allowed/i);
    await expectError(rpc(kitchen, "set_sold_out", { p_product_ids: [coffee, randomUUID()], p_sold_out: true }), /not allowed/i);
    await expectError(rpc(kitchen, "set_sold_out", { p_product_ids: [coffee, otherDish], p_sold_out: true }), /not allowed/i);

    await rpc(kitchen, "set_sold_out", { p_product_ids: [coffee], p_sold_out: true });
    const soldOut = async () =>
      (await db.query<{ id: string }>(
        `select id from public.products where business_id = $1 and sold_out_on = public.ist_today()`, [biz.id],
      )).rows.map((r) => r.id).sort();
    expect(await soldOut()).toEqual([coffee, coffeeLarge, coffeeSmall].sort());
    const o = await openOrder(captain);
    await expectHint(addItems(captain, o.id, [{ product_id: coffeeSmall, quantity: 1, modifier_ids: [regular] }]), "sold_out");

    // One size back: that size and its main dish are available, the other size stays sold out.
    await rpc(manager, "set_sold_out", { p_product_ids: [coffeeLarge], p_sold_out: false });
    expect(await soldOut()).toEqual([coffeeSmall]);
    await addItems(captain, o.id, [{ product_id: coffeeLarge, quantity: 1, modifier_ids: [regular] }]);
    await expectHint(addItems(captain, o.id, [{ product_id: coffeeSmall, quantity: 1, modifier_ids: [regular] }]), "sold_out");
    await rpc(kitchen, "set_sold_out", { p_product_ids: [coffee], p_sold_out: false });
    expect(await soldOut()).toEqual([]);
    await rpc(captain, "cancel_order", { p_order_id: o.id, p_reason: "test cleanup" });
  });
});

describe("function privileges", () => {
  const rpcs = [
    "open_order(jsonb)", "add_order_items(uuid, jsonb)", "update_order_item(uuid, numeric, text)", "remove_order_item(uuid)",
    "void_order_item(uuid, text)", "comp_order_item(uuid, boolean, text)", "send_kot(uuid)", "mark_kot_printed(uuid)", "set_item_status(uuid[], text)",
    "hand_over_order(uuid)", "move_order(uuid, uuid)", "merge_orders(uuid, uuid)", "update_order(uuid, jsonb)",
    "set_item_bill(uuid[], smallint)", "set_order_billed(uuid, boolean)", "cancel_order(uuid, text)", "accept_order(uuid)",
    "reject_order(uuid, text)", "ensure_order_bill(uuid, smallint)", "link_order_bill(uuid, smallint, uuid)",
    "set_sold_out(uuid[], boolean)", "create_business(jsonb)",
  ];
  const internal = [
    "next_restaurant_number(uuid, text)", "lock_restaurant_order(uuid, text[])", "lock_restaurant_item(uuid, text[])",
    "assert_restaurant_order_editable(text)", "refresh_restaurant_order_ready(uuid)", "restaurant_reason(text)",
    "restaurant_bill_paid(uuid, integer)", "seed_system_roles(uuid)", "stamp_marketing_opt_in()", "guard_kitchen_stations()", "guard_product_menu()",
    "guard_modifier_groups()", "guard_modifiers()", "guard_product_modifier_groups()", "guard_dining_areas()",
    "guard_dining_tables()", "guard_orders()", "guard_order_children()",
  ];

  it("anon can execute none of them; signed-in users only the RPCs", async () => {
    const can = async (role: string, sig: string) =>
      (await db.query<{ ok: boolean }>(`select has_function_privilege($1, $2, 'execute') as ok`, [role, `public.${sig}`])).rows[0].ok;
    for (const sig of [...rpcs, ...internal]) {
      expect(await can("anon", sig), sig).toBe(false);
    }
    for (const sig of rpcs) expect(await can("authenticated", sig), sig).toBe(true);
    for (const sig of internal) expect(await can("authenticated", sig), sig).toBe(false);
    expect(await can("service_role", "next_restaurant_number(uuid, text)")).toBe(true);

    await expectError(
      asAnon(db, (s) => s.rpc("open_order", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId }) })),
      /permission denied/,
    );
    await expectError(asAnon(db, (s) => s.rpc("set_sold_out", { p_product_ids: [chai], p_sold_out: true })), /permission denied/);
    await expectError(asAnon(db, (s) => s.query(`select 1 from public.order_items`)), /permission denied/);
    await expectError(rpc(owner, "lock_restaurant_order", { p_order_id: randomUUID(), p_perms: ["orders.take"] }), /permission denied/);
  });
});

describe("realtime", () => {
  it("publishes orders, items and KOTs when the Supabase publication exists (safe to rerun)", async () => {
    const sql = readFileSync(MIGRATION, "utf8");
    const start = sql.indexOf("-- ── Realtime");
    const block = sql.slice(start, sql.indexOf("-- ── Internal helpers"));
    expect(block).toMatch(/do \$\$[\s\S]*\$\$;\s*$/);
    await db.exec(`create publication supabase_realtime`);
    await db.exec(block);
    await db.exec(block);
    const tables = await db.query<{ tablename: string }>(
      `select tablename from pg_publication_tables where pubname = 'supabase_realtime' order by tablename`,
    );
    expect(tables.rows.map((r) => r.tablename)).toEqual(["kots", "order_items", "orders"]);
    await db.exec(`drop publication supabase_realtime`);
  });
});

describe("duplicates", () => {
  it("each restaurant unique index has a plain message in the app", async () => {
    const caught = async (run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (e) {
        return e as { code?: string; message?: string };
      }
      throw new Error("Expected a duplicate error, but the call succeeded");
    };
    const asManager = (sql: string, params: unknown[]) => asUser(db, manager, (s) => s.query(sql, params));
    const { group, table } = await asUser(db, manager, async (s) => {
      await s.query(`insert into public.kitchen_stations (business_id, name) values ($1, 'Grill')`, [biz.id]);
      const g = await s.one<{ id: string }>(`insert into public.modifier_groups (business_id, name) values ($1, 'Sauces') returning id`, [biz.id]);
      await s.query(`insert into public.modifiers (business_id, group_id, name) values ($1, $2, 'Mint')`, [biz.id, g.id]);
      await s.query(`insert into public.dining_areas (business_id, outlet_id, name) values ($1, $2, 'Terrace')`, [biz.id, biz.outletId]);
      const t = await s.one<{ id: string }>(
        `insert into public.dining_tables (business_id, outlet_id, name) values ($1, $2, 'Patio 9') returning id`, [biz.id, biz.outletId],
      );
      return { group: g.id, table: t.id };
    });
    await asUser(db, owner, (s) => s.query(`update public.outlets set public_slug = 'brew-and-bun' where id = $1`, [biz.outletId]));
    const atTable = await openOrder(captain, { order_type: "dine_in", table_id: table });
    const takeaway = await openOrder(captain);

    const cases: Array<[() => Promise<unknown>, string]> = [
      [() => asManager(`insert into public.kitchen_stations (business_id, name) values ($1, 'GRILL')`, [biz.id]),
        "A kitchen station with this name already exists"],
      [() => asManager(`insert into public.modifier_groups (business_id, name) values ($1, 'sauces')`, [biz.id]),
        "An add-on group with this name already exists"],
      [() => asManager(`insert into public.modifiers (business_id, group_id, name) values ($1, $2, 'MINT')`, [biz.id, group]),
        "This group already has an add-on with this name"],
      [() => asManager(`insert into public.dining_areas (business_id, outlet_id, name) values ($1, $2, 'terrace')`, [biz.id, biz.outletId]),
        "This outlet already has an area with this name"],
      [() => asManager(`insert into public.dining_tables (business_id, outlet_id, name) values ($1, $2, 'PATIO 9')`, [biz.id, biz.outletId]),
        "This outlet already has a table with this name"],
      [() => asUser(db, owner, (s) => s.query(`update public.outlets set public_slug = 'brew-and-bun' where id = $1`, [outlet2])),
        "This web address is already taken"],
      // The RPCs check for a busy table first (hint table_busy); the index catches a race.
      [() => db.query(`update public.orders set table_id = $1 where id = $2`, [table, takeaway.id]),
        "This table already has a running order"],
    ];
    for (const [run, message] of cases) {
      const error = await caught(run);
      expect(error.code, error.message).toBe("23505");
      expect(describeDbError(error), error.message).toBe(message);
    }

    for (const o of [atTable, takeaway]) await rpc(captain, "cancel_order", { p_order_id: o.id, p_reason: "test cleanup" });
  });
});
