import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";
import {
  addMember,
  asService,
  asUser,
  createBusiness,
  createDb,
  createDish,
  createProduct,
  createUser,
  expectError,
  makeRestaurant,
  stockOf,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

// Café wave 2 (20261221050000 + 20261221050100): happy hour by KOT time and the
// price lock, wastage from dishes cancelled after cooking, tips split by waiter,
// table handover, "kitchen can't make this", shelf goods served at the table,
// and offline KOTs. Cases D01, D03, D05, D20 of the 30-case run.

let db: Db;
let owner: string, manager: string, cashier: string, karthik: string, divya: string, kitchen: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let paneer: string, mojito: string, chicken65: string, biryani: string, soda: string, iceCream: string, nachos: string;
let chicken: string, oil: string, coke: string;
let starters: string;
let tables: string[] = [];
const HASH = "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef";

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
function service<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  return asService(db, (s) => s.rpc<T>(fn, args));
}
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
async function items(orderId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.order_items where order_id = $1 order by created_at, id`, [orderId])).rows;
}
async function one(sql: string, params: unknown[] = []): Promise<Row> {
  return (await db.query<Row>(sql, params)).rows[0];
}

/** "HH:MM" India time, `minutes` from now. */
function istClock(minutes: number): string {
  const ist = new Date(Date.now() + minutes * 60_000 + 330 * 60_000);
  return `${String(ist.getUTCHours()).padStart(2, "0")}:${String(ist.getUTCMinutes()).padStart(2, "0")}`;
}

let tableNo = 0;
async function openTable(user: string, channel: "captain" | "counter" = "captain"): Promise<{ id: string; table: string }> {
  const table = tables[tableNo++];
  const order = await rpc<Row>(user, "open_order", {
    p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "dine_in", channel, table_id: table, guests: 4 }),
  });
  return { id: order.id, table };
}
function add(user: string, orderId: string, list: Array<{ product_id: string; quantity: number }>) {
  return rpc<Row>(user, "add_order_items", { p_order_id: orderId, p_items: JSON.stringify(list) });
}

function asBillItems(rows: Row[]): BillItem[] {
  return rows.map((r) => ({
    id: r.id,
    product_id: r.product_id,
    name: r.name,
    variant_label: r.variant_label,
    unit_price_paise: Number(r.unit_price_paise),
    price_includes_tax: r.price_includes_tax,
    gst_rate: Number(r.gst_rate),
    cess_rate: Number(r.cess_rate),
    hsn_code: r.hsn_code,
    unit_code: r.unit_code,
    quantity: String(Number(r.quantity)),
    modifiers: r.modifiers,
    status: r.status,
    bill_no: Number(r.bill_no),
    is_comp: r.is_comp,
    is_shelf: r.is_shelf,
    restaurant_service: r.restaurant_service,
    served_by: r.served_by,
  }));
}

/** Settle bill 1 as the settle action does (key, bill from the order lines, post through the trade wrapper, link). */
async function settle(actor: string, orderId: string, opts: { meta?: boolean; payments?: Array<{ mode: string; amount_paise: number }> } = {}) {
  const key = await rpc<string>(actor, "ensure_order_bill", { p_order_id: orderId, p_bill_no: 1 });
  const bill = computeOrderBill(asBillItems(await items(orderId)), { chargeTax: true, roundOff: true, billNo: 1 });
  const payload: any = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    clientUuid: key,
    payments: opts.payments ?? [{ mode: "cash", amount_paise: bill.totals.totalPaise }],
    lines: bill.lines.map((l) => ({
      productId: l.product_id,
      description: l.description,
      quantity: l.quantity,
      unitPricePaise: l.unit_price_paise,
      priceIncludesTax: l.price_includes_tax,
      gstRate: l.gst_rate,
      discountPaise: l.discount_paise,
      hsnCode: l.hsn_code ?? "996331",
    })),
  });
  if (opts.meta !== false) {
    payload.items = payload.items.map((it: any, i: number) => (bill.lines[i].meta ? { ...it, meta: bill.lines[i].meta } : it));
  }
  const posted = await service<Row>("post_sales_invoice_trade", { p_actor: actor, p: JSON.stringify(payload) });
  await rpc(actor, "link_order_bill", { p_order_id: orderId, p_bill_no: 1, p_invoice_id: posted.invoice_id });
  return { invoiceId: posted.invoice_id as string, bill };
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@spiceroute.in", "Owner");
  manager = await createUser(db, "anand@spiceroute.in", "Anand");
  cashier = await createUser(db, "suresh@spiceroute.in", "Suresh");
  karthik = await createUser(db, "karthik@spiceroute.in", "Karthik");
  divya = await createUser(db, "divya@spiceroute.in", "Divya");
  kitchen = await createUser(db, "babu@spiceroute.in", "Babu");
  outsider = await createUser(db, "outsider@other.in", "Outsider");

  biz = await createBusiness(db, owner, { name: "Spice Route", prefix: "S" });
  other = await createBusiness(db, outsider, { name: "Other Cafe", prefix: "Q" });
  await makeRestaurant(db, biz);
  await makeRestaurant(db, other);
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, karthik, "captain");
  await addMember(db, biz, divya, "captain");
  await addMember(db, biz, kitchen, "kitchen");
  await service("set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: manager, p_pin_hash: HASH });

  starters = (await one(`insert into public.product_categories (business_id, name) values ($1, 'Starters') returning id`, [biz.id])).id;
  paneer = await createDish(db, biz, { name: "Paneer tikka", sale_price_paise: 280_00, category_id: starters });
  mojito = await createDish(db, biz, { name: "Virgin mojito", sale_price_paise: 160_00 });
  chicken65 = await createDish(db, biz, { name: "Chicken 65", sale_price_paise: 320_00, food_type: "non_veg" });
  biryani = await createDish(db, biz, { name: "Veg biryani", sale_price_paise: 340_00 });
  soda = await createDish(db, biz, { name: "Fresh lime soda", sale_price_paise: 90_00 });
  iceCream = await createDish(db, biz, { name: "Ice cream", sale_price_paise: 120_00 });
  nachos = await createDish(db, biz, { name: "Loaded nachos", sale_price_paise: 350_00 });

  // Chicken 65's recipe: 200 g chicken (₹400/kg) + 50 ml oil (₹150/L) = ₹87.50 a plate.
  chicken = await createProduct(db, biz, { name: "Chicken", gst_rate: 0, sale_price_paise: 0, opening: 10, cost_paise: 400_00 });
  oil = await createProduct(db, biz, { name: "Oil", gst_rate: 5, sale_price_paise: 0, opening: 20, cost_paise: 150_00 });
  await db.query(`update public.products set unit_code = 'KGS' where id = $1`, [chicken]);
  await db.query(`update public.products set unit_code = 'LTR' where id = $1`, [oil]);
  await db.query(
    `insert into public.recipe_items (business_id, product_id, ingredient_id, quantity, unit_code)
     values ($1, $2, $3, 200, 'GMS'), ($1, $2, $4, 50, 'MLT')`,
    [biz.id, chicken65, chicken, oil],
  );

  // A can of Coke from the chiller: ₹40 (MRP) to take away, ₹60 served at a table.
  coke = await createProduct(db, biz, { name: "Coke 300 ml can", gst_rate: 40, sale_price_paise: 40_00, hsn_code: "22021010", opening: 48 });
  await db.query(`update public.products set unit_code = 'NOS' where id = $1`, [coke]);

  tables = await asUser(db, manager, async (s) => {
    const out: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const t = await s.one<{ id: string }>(`insert into public.dining_tables (business_id, outlet_id, name) values ($1, $2, $3) returning id`, [
        biz.id,
        biz.outletId,
        `T${i}`,
      ]);
      out.push(t.id);
    }
    return out;
  });
}, 600_000);

// ── Happy hour ──────────────────────────────────────────────────────────────

describe("happy hour priced by the KOT's time (D03)", () => {
  let rule: string;

  it("only the menu manager writes happy hours, and another business never sees them", async () => {
    await expectError(
      asUser(db, karthik, (s) =>
        s.query(`insert into public.price_rules (business_id, name, percent_off, starts_at, ends_at, product_ids) values ($1, 'x', 10, '16:00', '19:00', $2)`, [
          biz.id,
          [mojito],
        ]),
      ),
      /row-level security|permission denied/,
    );
    rule = await asUser(db, owner, async (s) => {
      const r = await s.one<{ id: string }>(
        `insert into public.price_rules (business_id, name, percent_off, starts_at, ends_at, product_ids, category_ids)
         values ($1, 'Happy hour', 25, $2, $3, $4, $5) returning id`,
        [biz.id, istClock(-60), istClock(60), [mojito], [starters]],
      );
      return r.id;
    });
    const seen = await asUser(db, outsider, (s) => s.query(`select id from public.price_rules where id = $1`, [rule]));
    expect(seen).toHaveLength(0);
    await expectError(
      asUser(db, outsider, (s) =>
        s.query(`insert into public.price_rules (business_id, name, percent_off, starts_at, ends_at, product_ids) values ($1, 'x', 10, '16:00', '19:00', $2)`, [
          biz.id,
          [mojito],
        ]),
      ),
      /row-level security|permission denied/,
    );
  });

  it("locks each KOT line at its KOT-time price; a later menu change or the end of happy hour does not touch it", async () => {
    const { id: orderId } = await openTable(karthik);
    // KOT-1 in happy hour: paneer (a starter, by category) and mojitos (by dish) at 25 % off; Chicken 65 not covered.
    await add(karthik, orderId, [
      { product_id: paneer, quantity: 2 },
      { product_id: mojito, quantity: 4 },
      { product_id: chicken65, quantity: 1 },
    ]);
    await rpc(karthik, "send_kot", { p_order_id: orderId });
    let rows = await items(orderId);
    const byName = (n: string, list = rows) => list.filter((r) => r.name === n);
    expect(byName("Paneer tikka")[0]).toMatchObject({ unit_price_paise: 21000, list_price_paise: 28000, price_rule_id: rule });
    expect(byName("Virgin mojito")[0]).toMatchObject({ unit_price_paise: 12000, list_price_paise: 16000 });
    expect(byName("Chicken 65")[0]).toMatchObject({ unit_price_paise: 32000, list_price_paise: null, price_rule_id: null });

    // The owner raises paneer to ₹300: KOT-1 stays ₹210, KOT-2 (still in happy hour) is ₹225.
    await db.query(`update public.products set sale_price_paise = 30000 where id = $1`, [paneer]);
    await add(karthik, orderId, [{ product_id: paneer, quantity: 1 }]);
    await rpc(karthik, "send_kot", { p_order_id: orderId });

    // Happy hour ends before KOT-3 goes: a mojito added in the happy hour but sent after it is full price.
    await add(karthik, orderId, [{ product_id: mojito, quantity: 1 }]);
    rows = await items(orderId);
    expect(byName("Virgin mojito").find((r) => r.status === "new")).toMatchObject({ unit_price_paise: 12000 });
    await db.query(`update public.price_rules set is_active = false where id = $1`, [rule]);
    await add(karthik, orderId, [{ product_id: biryani, quantity: 2 }]);
    await rpc(karthik, "send_kot", { p_order_id: orderId });
    rows = await items(orderId);
    expect(byName("Virgin mojito").map((r) => Number(r.unit_price_paise)).sort()).toEqual([12000, 16000]);
    expect(byName("Virgin mojito").find((r) => Number(r.quantity) === 1)).toMatchObject({ list_price_paise: null, price_rule_id: null });
    expect(byName("Paneer tikka").map((r) => Number(r.unit_price_paise)).sort()).toEqual([21000, 22500]);

    // The Chicken 65 goes (cancelled), the rest is billed: 420 + 480 + 225 + 160 + 680 = ₹1,965.
    const c65 = byName("Chicken 65")[0];
    await rpc(manager, "void_order_item", { p_item_id: c65.id, p_reason: "guest changed mind - cooked" });

    // A cashier (no price override) settles it: every price is the one its KOT locked.
    const { invoiceId } = await settle(cashier, orderId, { payments: [{ mode: "card", amount_paise: 1965_00 }] });
    const inv = await one(`select total_paise from public.sales_invoices where id = $1`, [invoiceId]);
    expect(Number(inv.total_paise)).toBe(1965_00);
    // The owner's report: happy-hour discount on billed lines = 2 × 70 + 75 + 4 × 40 = ₹375.
    const hh = await asUser(db, owner, (s) =>
      s.query<Row>(`select sum(discount_paise) as off, sum(billed_paise) as billed from public.report_happy_hour($1, null, '2000-01-01', '2100-01-01')`, [biz.id]),
    );
    expect(Number(hh[0].off)).toBe(375_00);
    expect(Number(hh[0].billed)).toBe(420_00 + 480_00 + 225_00);
    await db.query(`update public.products set sale_price_paise = 28000 where id = $1`, [paneer]);
  });

  it("a cashier cannot bill a dish of another order at a made-up price", async () => {
    const { id: orderId } = await openTable(karthik);
    await add(karthik, orderId, [{ product_id: soda, quantity: 1 }]);
    await rpc(karthik, "send_kot", { p_order_id: orderId });
    const key = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: orderId, p_bill_no: 1 });
    const payload = buildInvoicePayload({
      businessId: biz.id,
      outletId: biz.outletId,
      clientUuid: key,
      lines: [{ productId: soda, unitPricePaise: 50_00, gstRate: 5, hsnCode: "996331" }],
    });
    await expectHint(service("post_sales_invoice_trade", { p_actor: cashier, p: JSON.stringify(payload) }), "price_override_denied");
  });
});

// ── Wastage from dishes cancelled after cooking ─────────────────────────────

describe("dishes cancelled after cooking are wastage (D03)", () => {
  it("logs the dish, its reason, approver and recipe cost, and takes the ingredients out", async () => {
    const { id: orderId } = await openTable(karthik);
    await add(karthik, orderId, [{ product_id: chicken65, quantity: 1 }, { product_id: mojito, quantity: 2 }]);
    await rpc(karthik, "send_kot", { p_order_id: orderId });
    const c65 = (await items(orderId)).find((r) => r.product_id === chicken65)!;
    const moj = (await items(orderId)).find((r) => r.product_id === mojito)!;
    await rpc(kitchen, "set_item_status", { p_item_ids: [c65.id], p_status: "preparing" });
    const chickenBefore = await stockOf(db, chicken, biz.outletId);

    // Karthik (no orders.void) cancels it with Anand's PIN.
    const approval = await service<Row>("grant_manager_approval", {
      p_actor: karthik,
      p: JSON.stringify({ business_id: biz.id, outlet_id: biz.outletId, approver_id: manager, kind: "void_item", document_type: "order_item", document_id: c65.id, amount_paise: 320_00, reason: "guest changed mind - cooked" }),
      p_pin_ok: true,
    });
    await rpc(karthik, "void_order_item_approved", { p_item_id: c65.id, p_reason: "guest changed mind - cooked", p_approval_id: approval.approval_id });

    const w = await one(`select * from public.dish_wastage where order_item_id = $1`, [c65.id]);
    expect(w).toMatchObject({ name: "Chicken 65", reason: "guest changed mind - cooked", voided_by: karthik, approved_by: manager, source: "auto" });
    expect(Number(w.menu_value_paise)).toBe(320_00);
    expect(Number(w.cost_paise)).toBe(87_50);
    expect(await stockOf(db, chicken, biz.outletId)).toBeCloseTo(chickenBefore - 0.2, 3);
    const moves = (await db.query<Row>(`select product_id, quantity_delta, movement_type from public.stock_movements where source_table = 'dish_wastage' and source_id = $1 order by product_id`, [w.id])).rows;
    expect(moves.every((m) => m.movement_type === "wastage")).toBe(true);
    expect(moves).toHaveLength(2);

    // A served mojito sent back (quality return), part of a line: only the returned one is wasted.
    await rpc(kitchen, "set_item_status", { p_item_ids: [moj.id], p_status: "ready" });
    await rpc(karthik, "set_item_status", { p_item_ids: [moj.id], p_status: "served" });
    const part = await rpc<Row>(manager, "void_order_item_part", { p_item_id: moj.id, p_quantity: 1, p_reason: "Quality return: too sweet" });
    const w2 = await one(`select * from public.dish_wastage where order_item_id = $1`, [part.void_item_id]);
    expect(w2).toMatchObject({ name: "Virgin mojito", reason: "Quality return: too sweet", approved_by: null });
    expect(Number(w2.quantity)).toBe(1);
    const report = await asUser(db, owner, (s) =>
      s.query<Row>(`select dish, reason, approved_by, menu_value_paise from public.report_dish_wastage($1, null, '2000-01-01', '2100-01-01') order by dish`, [biz.id]),
    );
    expect(report.map((r) => [r.dish, r.approved_by])).toEqual([
      ["Chicken 65", "Anand"],
      ["Virgin mojito", null],
    ]);
    await expectError(asUser(db, karthik, (s) => s.query(`select * from public.report_dish_wastage($1, null, '2000-01-01', '2100-01-01')`, [biz.id])), /not allowed/);
    expect(Number(w.ordered_value_paise)).toBe(320_00);

    // Ordered in the happy hour: the menu value and the price it was ordered at are both kept (D03: ₹320 / ₹240).
    await db.query(`update public.price_rules set is_active = true where business_id = $1`, [biz.id]);
    const { id: hhOrder } = await openTable(karthik);
    await add(karthik, hhOrder, [{ product_id: mojito, quantity: 1 }]);
    await rpc(karthik, "send_kot", { p_order_id: hhOrder });
    await db.query(`update public.price_rules set is_active = false where business_id = $1`, [biz.id]);
    const hhMoj = (await items(hhOrder))[0];
    expect(Number(hhMoj.list_price_paise)).toBe(160_00);
    await rpc(kitchen, "set_item_status", { p_item_ids: [hhMoj.id], p_status: "preparing" });
    await rpc(manager, "void_order_item", { p_item_id: hhMoj.id, p_reason: "guest left" });
    const w3 = await one(`select menu_value_paise, ordered_value_paise from public.dish_wastage where order_item_id = $1`, [hhMoj.id]);
    expect([Number(w3.menu_value_paise), Number(w3.ordered_value_paise)]).toEqual([160_00, 120_00]);
  });

  it("a dish the kitchen never started is wasted only when the waiter says it was made", async () => {
    const { id: orderId } = await openTable(karthik);
    await add(karthik, orderId, [{ product_id: chicken65, quantity: 1 }, { product_id: soda, quantity: 1 }]);
    await rpc(karthik, "send_kot", { p_order_id: orderId });
    const c65 = (await items(orderId)).find((r) => r.product_id === chicken65)!;
    const sod = (await items(orderId)).find((r) => r.product_id === soda)!;
    await rpc(manager, "void_order_item", { p_item_id: sod.id, p_reason: "Ordered by mistake" });
    expect((await db.query(`select 1 from public.dish_wastage where order_item_id = $1`, [sod.id])).rows).toHaveLength(0);

    await rpc(manager, "void_order_item", { p_item_id: c65.id, p_reason: "Guest left" });
    expect((await db.query(`select 1 from public.dish_wastage where order_item_id = $1`, [c65.id])).rows).toHaveLength(0);
    const r = await rpc<Row>(karthik, "record_void_wastage", { p_item_id: c65.id });
    expect(r.duplicate).toBe(false);
    expect(await one(`select source from public.dish_wastage where order_item_id = $1`, [c65.id])).toMatchObject({ source: "waiter" });
    expect((await rpc<Row>(karthik, "record_void_wastage", { p_item_id: c65.id })).duplicate).toBe(true);
    // Not for a dish that is still on the order, and not from another business.
    const { id: o2 } = await openTable(karthik);
    await add(karthik, o2, [{ product_id: soda, quantity: 1 }]);
    await rpc(karthik, "send_kot", { p_order_id: o2 });
    await expectHint(rpc(karthik, "record_void_wastage", { p_item_id: (await items(o2))[0].id }), "invalid");
    await expectError(rpc(outsider, "record_void_wastage", { p_item_id: c65.id }), /Not allowed/);
    expect((await asUser(db, outsider, (s) => s.query(`select id from public.dish_wastage`)))).toHaveLength(0);
  });
});

// ── Tips split by waiter, table handover ────────────────────────────────────

describe("table handover and tips split by the value each waiter served (D03)", () => {
  it("hands Karthik's tables to Divya in one call, logs it, and splits a tip by the value each one served", async () => {
    const { id: orderId } = await openTable(karthik);
    // Karthik (happy hour over): 2 paneer 560 + 2 mojito 320 + 1 soda 90 = ₹970; the Chicken 65 is cancelled.
    await add(karthik, orderId, [
      { product_id: paneer, quantity: 2 },
      { product_id: mojito, quantity: 2 },
      { product_id: chicken65, quantity: 1 },
    ]);
    await rpc(karthik, "send_kot", { p_order_id: orderId });
    const c65 = (await items(orderId)).find((r) => r.name === "Chicken 65")!;
    await rpc(manager, "void_order_item", { p_item_id: c65.id, p_reason: "guest changed mind" });
    await add(karthik, orderId, [{ product_id: soda, quantity: 1 }]);
    await rpc(karthik, "send_kot", { p_order_id: orderId });

    // 19:00: Karthik's shift ends. Other running tables of his go too.
    const { id: second } = await openTable(karthik);
    await expectHint(rpc(karthik, "hand_over_tables", { p_outlet_id: biz.outletId, p_order_ids: null, p_from_user: karthik, p_to_user: kitchen }), "invalid");
    const moved = await rpc<Row>(karthik, "hand_over_tables", { p_outlet_id: biz.outletId, p_order_ids: null, p_from_user: karthik, p_to_user: divya });
    expect(moved.moved).toBeGreaterThanOrEqual(2);
    expect(await one(`select captain_id from public.orders where id = $1`, [orderId])).toMatchObject({ captain_id: divya });
    expect(await one(`select captain_id from public.orders where id = $1`, [second])).toMatchObject({ captain_id: divya });
    const log = await asUser(db, manager, (s) => s.query(`select from_user, to_user, changed_by from public.order_waiter_changes where order_id = $1`, [orderId]));
    expect(log).toEqual([{ from_user: karthik, to_user: divya, changed_by: karthik }]);
    expect(await asUser(db, outsider, (s) => s.query(`select 1 from public.order_waiter_changes`))).toHaveLength(0);
    await expectError(rpc(outsider, "hand_over_tables", { p_outlet_id: biz.outletId, p_order_ids: null, p_from_user: karthik, p_to_user: divya }), /Not allowed/);

    // Divya serves the rest: 2 biryani (680) + 1 mojito (160) + 1 soda (90) = ₹930. Karthik: 560 + 320 + 90 = ₹970.
    await add(divya, orderId, [{ product_id: biryani, quantity: 2 }, { product_id: mojito, quantity: 1 }, { product_id: soda, quantity: 1 }]);
    await rpc(divya, "send_kot", { p_order_id: orderId });
    const rows = await items(orderId);
    expect(rows.filter((r) => r.status !== "void" && r.served_by === karthik).reduce((s, r) => s + Number(r.quantity) * Number(r.unit_price_paise), 0)).toBe(970_00);
    expect(rows.filter((r) => r.served_by === divya).reduce((s, r) => s + Number(r.quantity) * Number(r.unit_price_paise), 0)).toBe(930_00);

    const { invoiceId, bill } = await settle(cashier, orderId, { payments: [{ mode: "card", amount_paise: 1900_00 }] });
    expect(bill.totals.totalPaise).toBe(1900_00);
    await rpc(cashier, "record_bill_tip", { p_invoice_id: invoiceId, p_amount_paise: 150_00, p_mode: "card", p_reference: null });
    const shares = (await db.query<Row>(
      `select s.staff_id, s.value_paise, s.amount_paise from public.bill_tip_shares s join public.bill_tips t on t.id = s.tip_id where t.invoice_id = $1 order by s.amount_paise desc`,
      [invoiceId],
    )).rows;
    // 150 × 970 / 1900 = 76.578… → ₹76.58; 150 × 930 / 1900 = 73.42. They add up to ₹150.00.
    expect(shares.map((s) => [s.staff_id, Number(s.value_paise), Number(s.amount_paise)])).toEqual([
      [karthik, 970_00, 76_58],
      [divya, 930_00, 73_42],
    ]);
    const report = await asUser(db, owner, (s) =>
      s.query<Row>(`select staff_name, amount_paise from public.report_tips($1, null, '2000-01-01', '2100-01-01')`, [biz.id]),
    );
    const named = Object.fromEntries(report.map((r) => [r.staff_name, Number(r.amount_paise)]));
    expect(named).toMatchObject({ Karthik: 76_58, Divya: 73_42 });
  });

  it("the case's own figures: ₹1,125 and ₹930 split a ₹150 tip 82.12 / 67.88, even without line meta", async () => {
    const { id: orderId } = await openTable(karthik);
    // The case's KOT values as two open items: Karthik's lines ₹1,125, Divya's ₹930.
    await rpc(owner, "add_order_items", {
      p_order_id: orderId,
      p_items: JSON.stringify([{ product_id: null, quantity: 1, name: "Karthik's KOTs", unit_price_paise: 1125_00, gst_rate: 5, price_includes_tax: true }]),
    });
    await db.query(`update public.order_items set served_by = $2 where order_id = $1`, [orderId, karthik]);
    await rpc(owner, "add_order_items", {
      p_order_id: orderId,
      p_items: JSON.stringify([{ product_id: null, quantity: 1, name: "Divya's KOTs", unit_price_paise: 930_00, gst_rate: 5, price_includes_tax: true }]),
    });
    await db.query(`update public.order_items set served_by = $2 where order_id = $1 and name like 'Divya%'`, [orderId, divya]);
    await rpc(owner, "send_kot", { p_order_id: orderId });
    const { invoiceId } = await settle(owner, orderId, { meta: false, payments: [{ mode: "card", amount_paise: 2055_00 }] });
    await rpc(cashier, "record_bill_tip", { p_invoice_id: invoiceId, p_amount_paise: 150_00, p_mode: "card", p_reference: null });
    const shares = (await db.query<Row>(
      `select s.staff_id, s.amount_paise from public.bill_tip_shares s join public.bill_tips t on t.id = s.tip_id where t.invoice_id = $1 order by s.amount_paise desc`,
      [invoiceId],
    )).rows;
    expect(shares.map((s) => [s.staff_id, Number(s.amount_paise)])).toEqual([
      [karthik, 82_12],
      [divya, 67_88],
    ]);
  });
});

// ── The kitchen cannot make a dish ──────────────────────────────────────────

describe("kitchen: can't make this one (D05)", () => {
  it("strikes 1 of 3 ice creams, takes it off the bill, alerts the waiters and marks it sold out", async () => {
    const { id: orderId } = await openTable(karthik);
    await add(karthik, orderId, [{ product_id: iceCream, quantity: 3 }, { product_id: soda, quantity: 1 }]);
    await rpc(karthik, "send_kot", { p_order_id: orderId });
    const ice = (await items(orderId)).find((r) => r.product_id === iceCream)!;
    const sod = (await items(orderId)).find((r) => r.product_id === soda)!;
    await expectHint(rpc(kitchen, "kitchen_cannot_make", { p_item_ids: [ice.id], p_quantity: 1, p_reason: "", p_sold_out: true }), "reason_required");
    await expectError(rpc(outsider, "kitchen_cannot_make", { p_item_ids: [ice.id], p_quantity: 1, p_reason: "Out of stock", p_sold_out: true }), /Not allowed/);
    const r = await rpc<Row>(kitchen, "kitchen_cannot_make", { p_item_ids: [ice.id], p_quantity: 1, p_reason: "Out of stock", p_sold_out: true });
    const rows = await items(orderId);
    const kept = rows.find((x) => x.id === ice.id)!;
    const struck = rows.find((x) => x.id === r.item_ids[0])!;
    expect(Number(kept.quantity)).toBe(2);
    expect(kept.status).toBe("sent");
    expect(struck).toMatchObject({ status: "void", kitchen_issue: "Out of stock", kitchen_issue_seen_at: null, void_seen_at: null, kot_id: ice.kot_id });
    expect(Number(struck.quantity)).toBe(1);
    expect(struck.void_reason).toMatch(/Kitchen can't make it/);
    expect((await one(`select sold_out_on is not null as out from public.products where id = $1`, [iceCream])).out).toBe(true);
    // Not wastage, and off the bill: 2 × 120 + 90.
    expect((await db.query(`select 1 from public.dish_wastage where order_item_id = $1`, [struck.id])).rows).toHaveLength(0);
    expect(computeOrderBill(asBillItems(rows), { chargeTax: true, roundOff: true }).totals.totalPaise).toBe(330_00);

    // A dish already ready cannot be struck; a waiter taps OK on the alert.
    await rpc(kitchen, "set_item_status", { p_item_ids: [sod.id], p_status: "ready" });
    await expectHint(rpc(kitchen, "kitchen_cannot_make", { p_item_ids: [sod.id], p_quantity: null, p_reason: "Out of stock", p_sold_out: false }), "status_invalid");
    expect(await rpc<number>(divya, "ack_kitchen_issues", { p_item_ids: [struck.id] })).toBe(1);
    expect(await rpc<number>(divya, "ack_kitchen_issues", { p_item_ids: [struck.id] })).toBe(0);
    await db.query(`update public.products set sold_out_on = null where id = $1`, [iceCream]);
  });
});

// ── Shelf goods served at the table ─────────────────────────────────────────

describe("one Coke, two treatments (D01)", () => {
  it("serves a shelf Coke at the table at its table price from the same stock; takeaway stays goods", async () => {
    await expectError(rpc(karthik, "save_cafe_rules", { p: JSON.stringify({ outlet_id: biz.outletId, shelf_served_default: true }) }), /Not allowed/);
    await rpc(owner, "save_cafe_rules", {
      p: JSON.stringify({ outlet_id: biz.outletId, shelf_served_default: true, served_prices: [{ product_id: coke, served_price_paise: 60_00 }] }),
    });
    expect(await one(`select served_price_paise from public.products where id = $1`, [coke])).toMatchObject({ served_price_paise: 6000 });

    const { id: orderId } = await openTable(karthik);
    const added = await rpc<Row>(cashier, "add_order_shelf_items", { p_order_id: orderId, p_items: JSON.stringify([{ product_id: coke, quantity: 1 }]) });
    const served = (await items(orderId))[0];
    expect(served).toMatchObject({ restaurant_service: true, unit_price_paise: 6000, is_shelf: true });

    // Two more cans to take home: one tap turns a line back into goods at ₹40.
    const take = await rpc<Row>(cashier, "add_order_shelf_items", { p_order_id: orderId, p_items: JSON.stringify([{ product_id: coke, quantity: 2 }]) });
    await rpc(cashier, "set_shelf_served", { p_item_id: take.item_ids[0], p_served: false });
    const rows = await items(orderId);
    expect(rows.find((r) => r.id === take.item_ids[0])).toMatchObject({ restaurant_service: false, unit_price_paise: 4000 });
    expect(added.item_ids).toHaveLength(1);

    // The bill: the served can is restaurant service (meta), the two cans are goods at 40 %.
    const before = await stockOf(db, coke, biz.outletId);
    const { invoiceId, bill } = await settle(cashier, orderId, { payments: [{ mode: "upi", amount_paise: 140_00 }] });
    expect(bill.totals.totalPaise).toBe(140_00);
    const lines = (await db.query<Row>(`select unit_price_paise, gst_rate, hsn_code, meta from public.sales_invoice_items where invoice_id = $1 order by line_no`, [invoiceId])).rows;
    expect(lines[0]).toMatchObject({ unit_price_paise: 6000, meta: { restaurant_service: true } });
    expect(lines[1]).toMatchObject({ unit_price_paise: 4000, gst_rate: "40.00" });
    expect(await stockOf(db, coke, biz.outletId)).toBe(before - 3);

    // A takeaway order never defaults to served; a paid line cannot be changed.
    const takeaway = await rpc<Row>(cashier, "open_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "takeaway", channel: "counter" }),
    });
    await rpc(cashier, "add_order_shelf_items", { p_order_id: takeaway.id, p_items: JSON.stringify([{ product_id: coke, quantity: 1 }]) });
    expect((await items(takeaway.id))[0]).toMatchObject({ restaurant_service: false, unit_price_paise: 4000 });
    await expectHint(rpc(cashier, "set_shelf_served", { p_item_id: served.id, p_served: false }), "order_closed");
    await expectError(rpc(outsider, "set_shelf_served", { p_item_id: served.id, p_served: false }), /Not allowed/);
  });
});

// ── Offline KOTs ────────────────────────────────────────────────────────────

describe("offline orders and KOTs (D20)", () => {
  function offline(over: Record<string, unknown> = {}) {
    return {
      client_uuid: randomUUID(),
      outlet_id: biz.outletId,
      order_type: "takeaway",
      offline_label: "T1-3",
      taken_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      printed: true,
      items: [
        { product_id: soda, quantity: 2, client_uuid: randomUUID(), name: "Fresh lime soda" },
        { product_id: nachos, quantity: 1, client_uuid: randomUUID(), name: "Loaded nachos" },
      ],
      ...over,
    };
  }

  it("turns a queued KOT into one order + KOT, printed already, timed when it was taken; a retry changes nothing", async () => {
    const p = offline();
    const r = await rpc<Row>(cashier, "sync_offline_order", { p: JSON.stringify(p) });
    expect(r).toMatchObject({ duplicate: false, item_count: 2, notes: [] });
    const kot = await one(`select * from public.kots where id = $1`, [r.kot_id]);
    expect(kot).toMatchObject({ offline_label: "T1-3", client_uuid: p.client_uuid });
    expect(kot.printed_at).not.toBeNull();
    expect(new Date(kot.created_at).getTime()).toBeCloseTo(new Date(p.taken_at).getTime(), -3);
    expect(await one(`select offline_ref, order_type, status from public.orders where id = $1`, [r.order_id])).toMatchObject({
      offline_ref: "T1-3",
      order_type: "takeaway",
      status: "open",
    });
    const rows = await items(r.order_id);
    expect(rows.map((x) => x.status)).toEqual(["sent", "sent"]);
    expect(rows.every((x) => x.kot_id === r.kot_id && x.served_by === cashier)).toBe(true);

    const again = await rpc<Row>(cashier, "sync_offline_order", { p: JSON.stringify(p) });
    expect(again).toMatchObject({ duplicate: true, order_id: r.order_id, kot_id: r.kot_id });
    expect(await items(r.order_id)).toHaveLength(2);
  });

  it("prices an offline KOT by its own time (happy hour then, not now)", async () => {
    const taken = new Date(Date.now() - 3 * 60 * 60_000);
    await asUser(db, owner, (s) =>
      s.query(`insert into public.price_rules (business_id, name, percent_off, starts_at, ends_at, product_ids) values ($1, 'Lunch hour', 50, $2, $3, $4)`, [
        biz.id,
        istClock(-200),
        istClock(-160),
        [soda],
      ]),
    );
    const r = await rpc<Row>(cashier, "sync_offline_order", { p: JSON.stringify(offline({ taken_at: taken.toISOString() })) });
    const sodaRow = (await items(r.order_id)).find((x) => x.product_id === soda)!;
    expect(sodaRow).toMatchObject({ unit_price_paise: 4500, list_price_paise: 9000 });
  });

  it("adds to a table another device opened, and opens a new order when the old one was paid", async () => {
    const { id: running, table } = await openTable(divya);
    await add(divya, running, [{ product_id: biryani, quantity: 1 }]);
    await rpc(divya, "send_kot", { p_order_id: running });
    const r = await rpc<Row>(karthik, "sync_offline_order", { p: JSON.stringify(offline({ order_type: "dine_in", table_id: table })) });
    expect(r.order_id).toBe(running);
    expect(r.notes[0]).toMatch(/had an order from another device/);

    // The order the tablet knew was paid meanwhile: the dishes go on a new order for the table.
    await settle(cashier, running);
    const late = await rpc<Row>(karthik, "sync_offline_order", { p: JSON.stringify(offline({ order_type: "dine_in", table_id: table, order_id: running })) });
    expect(late.order_id).not.toBe(running);
    expect(late.notes[0]).toMatch(/already paid or closed/);
    expect(await one(`select table_id from public.orders where id = $1`, [late.order_id])).toMatchObject({ table_id: table });
  });

  it("flags the same order punched on two tablets within 3 minutes, and keeps both", async () => {
    const at = Date.now() - 30 * 60_000;
    const dishes = () => [
      { product_id: biryani, quantity: 1, client_uuid: randomUUID() },
      { product_id: soda, quantity: 1, client_uuid: randomUUID() },
    ];
    const t1 = await rpc<Row>(cashier, "sync_offline_order", { p: JSON.stringify(offline({ offline_label: "T1-9", taken_at: new Date(at).toISOString(), items: dishes() })) });
    expect(t1.notes).toEqual([]);
    const t2 = await rpc<Row>(karthik, "sync_offline_order", {
      p: JSON.stringify(offline({ offline_label: "T2-4", taken_at: new Date(at + 90_000).toISOString(), items: dishes().reverse() })),
    });
    expect(t2.order_id).not.toBe(t1.order_id);
    expect(t2.notes).toEqual([`Order #${t1.order_no} has the same dishes, taken within 3 minutes: if it is the same guest, cancel one of the two orders.`]);
    // Other dishes, or the same dishes 10 minutes later: no flag.
    const other = await rpc<Row>(karthik, "sync_offline_order", {
      p: JSON.stringify(offline({ taken_at: new Date(at + 60_000).toISOString(), items: [{ product_id: biryani, quantity: 2, client_uuid: randomUUID() }] })),
    });
    expect(other.notes).toEqual([]);
    const later = await rpc<Row>(karthik, "sync_offline_order", { p: JSON.stringify(offline({ taken_at: new Date(at + 10 * 60_000).toISOString(), items: dishes() })) });
    expect(later.notes).toEqual([]);
  });

  it("leaves out a dish no longer on the menu and says so; refuses outsiders", async () => {
    const r = await rpc<Row>(cashier, "sync_offline_order", {
      p: JSON.stringify(offline({ items: [{ product_id: soda, quantity: 1, client_uuid: randomUUID() }, { product_id: randomUUID(), quantity: 1, client_uuid: randomUUID(), name: "Old dish" }] })),
    });
    expect(r.item_count).toBe(1);
    expect(r.notes[0]).toMatch(/no longer on the menu.*Old dish/);
    await expectHint(
      rpc(cashier, "sync_offline_order", { p: JSON.stringify(offline({ items: [{ product_id: randomUUID(), quantity: 1, client_uuid: randomUUID() }] })) }),
      "offline_empty",
    );
    await expectError(rpc(outsider, "sync_offline_order", { p: JSON.stringify(offline()) }), /Not allowed/);
    await expectError(rpc(kitchen, "sync_offline_order", { p: JSON.stringify(offline()) }), /Not allowed/);
  });
});
