import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { computeOrderBill, type BillItem, type OrderBillOptions } from "@/lib/restaurant/bill";
import { expectedNet } from "@/lib/channels/payout";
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

/**
 * Online channels and own delivery (migrations 20261219090000_channels.sql and
 * 20261219090100_delivery.sql): a Swiggy / Zomato night (C11), a cloud kitchen
 * brand (C12) and a phone delivery with the restaurant's own rider (C13).
 */

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, manager: string, cashier: string, captain: string, kitchen: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let biryani: string, roll: string, thali: string, pbm: string, roti: string, jamun: string;
let cola: string, chicken: string, rice: string;
let swiggy: string, zomato: string, theirSwiggy: string, biryaniBros: string;

const SWIGGY_GSTIN = "29AABCB1234C1ZT";

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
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

function openOrder(user: string, over: Record<string, unknown> = {}) {
  return rpc<{ id: string; order_no: number }>(user, "open_order", {
    p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "takeaway", channel: "counter", ...over }),
  });
}

function openAppOrder(user: string, over: Record<string, unknown> = {}) {
  return rpc<{ id: string; order_no: number; existing: boolean }>(user, "open_channel_order", {
    p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, channel_id: swiggy, ...over }),
  });
}

function addDishes(user: string, orderId: string, items: Record<string, unknown>[]) {
  return rpc<{ item_ids: string[] }>(user, "add_order_items", { p_order_id: orderId, p_items: JSON.stringify(items) });
}

function addShelf(user: string, orderId: string, items: Record<string, unknown>[]) {
  return rpc<{ item_ids: string[] }>(user, "add_order_shelf_items", { p_order_id: orderId, p_items: JSON.stringify(items) });
}

async function orderRow(id: string): Promise<Row> {
  return (await db.query<Row>(`select * from public.orders where id = $1`, [id])).rows[0];
}

async function orderItems(orderId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.order_items where order_id = $1 order by created_at, id`, [orderId])).rows;
}

function asBillItem(r: Row): BillItem {
  return {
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
    quantity: Number(r.quantity),
    modifiers: r.modifiers,
    status: r.status,
    bill_no: Number(r.bill_no),
    is_comp: r.is_comp,
    is_shelf: r.is_shelf,
  };
}

/** The bill options the app uses for an order (orderBillOptions), from the stored row. */
async function billOptions(orderId: string): Promise<OrderBillOptions> {
  const o = await orderRow(orderId);
  return {
    billNo: 1,
    chargeTax: true,
    roundOff: true,
    serviceChargePercent: Number(o.service_charge_percent),
    taxByOperator: o.tax_by_operator,
    packingChargePaise: Number(o.packing_charge_paise),
    deliveryChargePaise: Number(o.delivery_charge_paise),
  };
}

async function priceBill(orderId: string, over: Partial<OrderBillOptions> = {}) {
  const items = (await orderItems(orderId)).map(asBillItem);
  return computeOrderBill(items, { ...(await billOptions(orderId)), ...over });
}

/** Settle bill 1 the way the settle action does: price with computeOrderBill, post, link. */
async function settle(
  actor: string,
  orderId: string,
  opts: { mode?: string; reference?: string; over?: Partial<OrderBillOptions> } = {},
) {
  const bill = await priceBill(orderId, opts.over);
  const key = await rpc<string>(actor, "ensure_order_bill", { p_order_id: orderId, p_bill_no: 1 });
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    clientUuid: key,
    lines: bill.lines.map((l) => ({
      productId: l.product_id,
      description: l.description,
      quantity: l.quantity,
      unitPricePaise: l.unit_price_paise,
      priceIncludesTax: l.price_includes_tax,
      discountPaise: l.discount_paise,
      gstRate: l.gst_rate,
      cessRate: l.cess_rate,
      hsnCode: l.hsn_code ?? undefined,
    })),
    payments: [{ mode: opts.mode ?? "cash", amount_paise: bill.totals.totalPaise, reference: opts.reference }],
  });
  payload.items.forEach((item, i) => {
    item.unit_code = bill.lines[i].unit_code;
  });
  expect(payload.total_paise).toBe(bill.totals.totalPaise);
  const posted = await asService(db, (s) => s.rpc<{ invoice_id: string }>("post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) }));
  await rpc(actor, "link_order_bill", { p_order_id: orderId, p_bill_no: 1, p_invoice_id: posted.invoice_id });
  return { bill, invoiceId: posted.invoice_id };
}

async function invoice(id: string): Promise<{ head: Row; lines: Row[] }> {
  const head = (await db.query<Row>(`select * from public.sales_invoices where id = $1`, [id])).rows[0];
  const lines = (await db.query<Row>(`select * from public.sales_invoice_items where invoice_id = $1 order by line_no`, [id])).rows;
  return { head, lines };
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@tandoor.in", "Owner");
  manager = await createUser(db, "manager@tandoor.in");
  cashier = await createUser(db, "cashier@tandoor.in");
  captain = await createUser(db, "captain@tandoor.in");
  kitchen = await createUser(db, "kitchen@tandoor.in");
  outsider = await createUser(db, "outsider@other.in");

  biz = await createBusiness(db, owner, { name: "Tandoor House", prefix: "T" });
  other = await createBusiness(db, outsider, { name: "Other Kitchen", prefix: "O" });
  await db.query(`update public.businesses set business_type = 'both' where id = $1`, [biz.id]);
  await makeRestaurant(db, biz, { service_mode: "both" });
  await makeRestaurant(db, other);
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, captain, "captain");
  await addMember(db, biz, kitchen, "kitchen");

  // Restaurant menu: prices before GST (5%, SAC 996331).
  biryani = await createDish(db, biz, { name: "Chicken biryani", sale_price_paise: 320_00, price_includes_tax: false, food_type: "non_veg" });
  roll = await createDish(db, biz, { name: "Paneer roll", sale_price_paise: 179_00, price_includes_tax: false });
  thali = await createDish(db, biz, { name: "Veg thali", sale_price_paise: 220_00, price_includes_tax: false });
  pbm = await createDish(db, biz, { name: "Paneer butter masala", sale_price_paise: 260_00, price_includes_tax: false });
  roti = await createDish(db, biz, { name: "Tandoori roti", sale_price_paise: 25_00, price_includes_tax: false });
  jamun = await createDish(db, biz, { name: "Gulab jamun", sale_price_paise: 60_00, price_includes_tax: false });
  // Shelf goods and ingredients.
  cola = await createProduct(db, biz, { name: "Cola 300 ml can", hsn_code: "2202", gst_rate: 40, sale_price_paise: 45_00, opening: 24 });
  chicken = await createProduct(db, biz, { name: "Chicken", hsn_code: "0207", gst_rate: 0, sale_price_paise: 0, opening: 28, cost_paise: 200_00 });
  rice = await createProduct(db, biz, { name: "Basmati rice", hsn_code: "1006", gst_rate: 5, sale_price_paise: 0, opening: 25, cost_paise: 100_00 });
  await db.query(`update public.products set unit_code = 'KGS' where id in ($1, $2)`, [chicken, rice]);
  await rpc(manager, "save_recipe", {
    p_product_id: biryani,
    p_items: JSON.stringify([
      { ingredient_id: chicken, quantity: "180", unit_code: "GMS" },
      { ingredient_id: rice, quantity: "150", unit_code: "GMS" },
    ]),
  });

  // The other business has its own Swiggy.
  theirSwiggy = await asUser(db, outsider, async (s) =>
    (await s.one<{ id: string }>(`insert into public.sales_channels (business_id, name) values ($1, 'Swiggy') returning id`, [other.id])).id,
  );
});

// ── C11: Swiggy and Zomato ───────────────────────────────────────────────────

describe("channels, app prices and brands", () => {
  it("a manager sets up Swiggy (exact price list) and Zomato (15% markup); a cashier cannot, another business cannot see them", async () => {
    await asUser(db, manager, async (s) => {
      swiggy = (await s.one<{ id: string }>(
        `insert into public.sales_channels (business_id, name, operator_name, operator_gstin, price_markup_percent, packing_charge_paise, commission_percent)
         values ($1, 'Swiggy', 'Swiggy Limited', $2, 15, 2000, 22) returning id`,
        [biz.id, SWIGGY_GSTIN],
      )).id;
      zomato = (await s.one<{ id: string }>(
        `insert into public.sales_channels (business_id, name, price_markup_percent, packing_charge_paise) values ($1, 'Zomato', 15, 2000) returning id`,
        [biz.id],
      )).id;
      await s.query(`insert into public.sales_channel_prices (channel_id, product_id, business_id, price_paise) values ($1, $2, $3, 36900)`, [swiggy, biryani, biz.id]);
      biryaniBros = (await s.one<{ id: string }>(`insert into public.brands (business_id, name) values ($1, 'Biryani Bros') returning id`, [biz.id])).id;
    });
    await expectError(
      asUser(db, cashier, (s) => s.query(`insert into public.sales_channels (business_id, name) values ($1, 'Dunzo')`, [biz.id])),
      /row-level security/,
    );
    await expectError(
      asUser(db, outsider, (s) => s.query(`insert into public.sales_channel_prices (channel_id, product_id, business_id, price_paise) values ($1, $2, $3, 1)`, [swiggy, biryani, other.id])),
      /row-level security|does not belong/,
    );
    // Their price cannot point at our dish either.
    await expectError(
      asUser(db, outsider, (s) => s.query(`insert into public.sales_channel_prices (channel_id, product_id, business_id, price_paise) values ($1, $2, $3, 1)`, [theirSwiggy, biryani, other.id])),
      /does not belong/,
    );
    const seen = await asUser(db, outsider, (s) => s.query(`select id from public.sales_channels where business_id = $1`, [biz.id]));
    expect(seen).toEqual([]);
    const cashierSees = await asUser(db, cashier, (s) => s.query(`select name from public.sales_channels where business_id = $1 order by name`, [biz.id]));
    expect(cashierSees.map((r) => r.name)).toEqual(["Swiggy", "Zomato"]);
  });

  it("a brand goes on dishes through assign_brand (menu.manage only)", async () => {
    await expectError(rpc(cashier, "assign_brand", { p_business_id: biz.id, p_brand_id: biryaniBros, p_category_ids: [], p_product_ids: [biryani] }), /Not allowed/);
    await expectError(rpc(outsider, "assign_brand", { p_business_id: other.id, p_brand_id: null, p_category_ids: [], p_product_ids: [biryani] }), /Not allowed/);
    await rpc(manager, "assign_brand", { p_business_id: biz.id, p_brand_id: biryaniBros, p_category_ids: [], p_product_ids: [biryani] });
    expect((await db.query<Row>(`select brand_id from public.products where id = $1`, [biryani])).rows[0].brand_id).toBe(biryaniBros);
    // A brand of another business cannot go on our dish.
    const theirBrand = await asUser(db, outsider, (s) => s.one<{ id: string }>(`insert into public.brands (business_id, name) values ($1, 'Theirs') returning id`, [other.id]));
    await expectError(db.query(`update public.products set brand_id = $1 where id = $2`, [theirBrand.id, cola]), /Brand does not belong/);
  });
});

describe("a Swiggy order (C11)", () => {
  let order: { id: string; order_no: number; existing: boolean };
  let invoiceId: string;

  it("a cashier enters it in one step: channel, app order number, brand; app prices on the dishes; entering it twice opens the same order", async () => {
    order = await openAppOrder(cashier, { channel_order_ref: "#1234 5678 9", brand_id: biryaniBros, customer_name: "Rahul" });
    expect(order.existing).toBe(false);
    const row = await orderRow(order.id);
    expect(row).toMatchObject({
      sales_channel_id: swiggy, channel_order_ref: "123456789", tax_by_operator: true, brand_id: biryaniBros,
      order_type: "delivery", channel: "counter", collect_mode: null, status: "open",
    });
    expect(Number(row.packing_charge_paise)).toBe(2000);
    expect(Number(row.delivery_charge_paise)).toBe(0);

    const again = await openAppOrder(cashier, { channel_order_ref: "#123456789" });
    expect(again).toMatchObject({ id: order.id, existing: true });

    // One call per dish: lines added in one call share created_at, and the list is read in that order.
    await addDishes(cashier, order.id, [{ product_id: biryani, quantity: 2 }]);
    await addDishes(cashier, order.id, [{ product_id: roll, quantity: 1 }]);
    await addShelf(cashier, order.id, [{ product_id: cola, quantity: 1 }]);
    const items = await orderItems(order.id);
    // Biryani from the Swiggy price list, the roll with the 15% markup (₹179 → ₹206), the cola at its own price.
    expect(items.map((i) => [i.name, Number(i.unit_price_paise)])).toEqual([
      ["Chicken biryani", 36900],
      ["Paneer roll", 20600],
      ["Cola 300 ml can", 4500],
    ]);
    const kot = await rpc<{ item_count: number }>(cashier, "send_kot", { p_order_id: order.id });
    expect(kot.item_count).toBe(2);
  });

  it("the bill charges no GST on the food (section 9(5)), GST on the cola, and records Swiggy and its GSTIN", async () => {
    const bill = await priceBill(order.id);
    expect(bill.operatorTaxed).toEqual([true, true, false, true]);
    expect(bill.lines.map((l) => [l.description, l.gst_rate])).toEqual([
      ["Chicken biryani", 0],
      ["Paneer roll", 0],
      ["Cola 300 ml can", 40],
      ["Packing charge", 0],
    ]);
    // 2 × 369 + 206 + 45 (incl. 40% GST) + 20 packing = ₹1,009.
    expect(bill.totals.totalPaise).toBe(100900);
    expect(bill.totals.cgstPaise + bill.totals.sgstPaise).toBe(1286);

    // The cashier may not override prices, yet the app prices pass: they are what was ordered.
    const settled = await settle(cashier, order.id, { mode: "bank_transfer", reference: "Swiggy order 123456789" });
    invoiceId = settled.invoiceId;
    const { head, lines } = await invoice(invoiceId);
    expect(head).toMatchObject({
      sales_channel_id: swiggy, channel_name: "Swiggy", channel_order_ref: "123456789",
      tax_by_operator: true, operator_gstin: SWIGGY_GSTIN, operator_name: "Swiggy Limited", brand_id: biryaniBros,
    });
    expect(lines.map((l) => [l.description, Number(l.gst_rate), Number(l.cgst_paise) + Number(l.sgst_paise), l.tax_by_operator])).toEqual([
      ["Chicken biryani", 0, 0, true],
      ["Paneer roll", 0, 0, true],
      ["Cola 300 ml can", 40, 1286, false],
      ["Packing charge", 0, 0, true],
    ]);
    // GSTR-1 table 14 / 3B 3.1.1(ii): restaurant service through Swiggy, by its GSTIN.
    const t14 = await db.query<Row>(
      `select s.operator_gstin, sum(i.taxable_paise)::int as taxable from public.sales_invoices s
       join public.sales_invoice_items i on i.invoice_id = s.id
       where s.business_id = $1 and s.status = 'posted' and i.tax_by_operator group by s.operator_gstin`,
      [biz.id],
    );
    expect(t14.rows).toEqual([{ operator_gstin: SWIGGY_GSTIN, taxable: 2 * 36900 + 20600 + 2000 }]);
    // Recipe stock still goes out with the bill: 2 × 180 g chicken.
    expect(await stockOf(db, chicken, biz.outletId)).toBeCloseTo(28 - 0.36, 3);
    expect(await stockOf(db, cola, biz.outletId)).toBe(23);
    expect((await orderRow(order.id)).status).toBe("settled");
  });

  it("refuses a Swiggy bill that charges GST on the food", async () => {
    const o = await openAppOrder(cashier, { channel_order_ref: "222333444" });
    await addDishes(cashier, o.id, [{ product_id: roll, quantity: 1 }]);
    await rpc(cashier, "send_kot", { p_order_id: o.id });
    await expectHint(settle(cashier, o.id, { mode: "bank_transfer", over: { taxByOperator: false } }), "operator_tax");
  });

  it("keeps the price check for everything else: a counter order at another price is refused for a cashier", async () => {
    const o = await openOrder(cashier);
    await addDishes(cashier, o.id, [{ product_id: biryani, quantity: 1 }]);
    expect(Number((await orderItems(o.id))[0].unit_price_paise)).toBe(32000);
    // Café wave 2 (20261221050100): an order's bill may use the price a dish was ordered at
    // (its KOT price), but never a price none of the order's lines has.
    const key = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: o.id, p_bill_no: 1 });
    const payload = buildInvoicePayload({
      businessId: biz.id,
      outletId: biz.outletId,
      clientUuid: key,
      lines: [{ productId: biryani, unitPricePaise: 36900, priceIncludesTax: false, gstRate: 5, hsnCode: "996331" }],
    });
    await expectHint(asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: cashier, p: JSON.stringify(payload) })), "price_override_denied");
    await rpc(manager, "cancel_order", { p_order_id: o.id, p_reason: "test order" });
  });

  it("moves a counter order onto Zomato and back: every dish is priced again; an app order number is entered only once", async () => {
    const o = await openOrder(cashier);
    await addDishes(cashier, o.id, [{ product_id: biryani, quantity: 1 }]);
    await rpc(cashier, "set_order_channel", { p_order_id: o.id, p_channel_id: zomato, p_ref: "Z-77", p_brand_id: null });
    let row = await orderRow(o.id);
    expect(row).toMatchObject({ sales_channel_id: zomato, channel_order_ref: "Z-77", tax_by_operator: true });
    expect(Number(row.packing_charge_paise)).toBe(2000);
    expect(Number((await orderItems(o.id))[0].unit_price_paise)).toBe(36800);
    await expectHint(rpc(cashier, "set_order_channel", { p_order_id: o.id, p_channel_id: swiggy, p_ref: "123456789", p_brand_id: null }), "channel_ref_taken");
    await rpc(cashier, "set_order_channel", { p_order_id: o.id, p_channel_id: null, p_ref: null, p_brand_id: null });
    row = await orderRow(o.id);
    expect(row).toMatchObject({ sales_channel_id: null, channel_order_ref: null });
    expect(Number(row.packing_charge_paise)).toBe(0);
    expect(Number((await orderItems(o.id))[0].unit_price_paise)).toBe(32000);
    await expectError(rpc(outsider, "set_order_channel", { p_order_id: o.id, p_channel_id: null, p_ref: null, p_brand_id: null }), /Not allowed/);
    await rpc(cashier, "cancel_order", { p_order_id: o.id, p_reason: "test order" });
  });

  it("an order Swiggy cancels after cooking: needs orders.void, writes the food off, notes the compensation", async () => {
    const o = await openAppOrder(cashier, { channel_order_ref: "555000111" });
    await addDishes(cashier, o.id, [{ product_id: biryani, quantity: 1 }]);
    await rpc(cashier, "send_kot", { p_order_id: o.id });
    const chickenBefore = await stockOf(db, chicken, biz.outletId);
    await expectError(
      rpc(cashier, "cancel_channel_order", { p_order_id: o.id, p_reason: "customer cancelled", p_compensation_paise: 15000, p_food: "wasted" }),
      /Not allowed/,
    );
    const r = await rpc<{ written_off_paise: number }>(manager, "cancel_channel_order", {
      p_order_id: o.id, p_reason: "customer cancelled", p_compensation_paise: 15000, p_food: "wasted",
    });
    // 180 g chicken at ₹200/kg + 150 g rice at ₹100/kg = ₹36 + ₹15.
    expect(Number(r.written_off_paise)).toBe(5100);
    const row = await orderRow(o.id);
    expect(row).toMatchObject({ status: "cancelled", cancel_reason: "Cancelled by Swiggy: customer cancelled" });
    expect(Number(row.expected_compensation_paise)).toBe(15000);
    expect(Number(row.written_off_paise)).toBe(5100);
    expect(await stockOf(db, chicken, biz.outletId)).toBeCloseTo(chickenBefore - 0.18, 3);
    const moves = await db.query<Row>(`select movement_type, note from public.stock_movements where source_table = 'orders' and source_id = $1`, [o.id]);
    expect(moves.rows).toHaveLength(2);
    expect(moves.rows[0]).toMatchObject({ movement_type: "wastage" });
    expect(moves.rows[0].note).toMatch(/Thrown away · Swiggy order 555000111/);
    // Cooked and thrown away: no "stop" for the kitchen.
    expect((await orderItems(o.id)).every((i) => i.status === "void" && i.void_seen_at !== null)).toBe(true);
  });

  it("an order cancelled before cooking tells the kitchen to stop and writes nothing off", async () => {
    const o = await openAppOrder(cashier, { channel_order_ref: "555000222" });
    await addDishes(cashier, o.id, [{ product_id: roll, quantity: 1 }]);
    await rpc(cashier, "send_kot", { p_order_id: o.id });
    const r = await rpc<{ written_off_paise: number }>(manager, "cancel_channel_order", {
      p_order_id: o.id, p_reason: "restaurant busy", p_compensation_paise: null, p_food: "not_made",
    });
    expect(Number(r.written_off_paise)).toBe(0);
    const items = await orderItems(o.id);
    expect(items[0]).toMatchObject({ status: "void", void_seen_at: null });
  });
});

describe("a payout from Swiggy (C11)", () => {
  let payoutId: string;
  const amounts = {
    orders_gross_paise: 120_000_00,
    commission_paise: 26_400_00,
    commission_gst_paise: 4_752_00,
    pg_fee_paise: 2_160_00,
    pg_fee_gst_paise: 388_80,
    ads_paise: 3_000_00,
    ads_gst_paise: 540_00,
    tds_paise: 120_00,
    tcs_paise: 0,
    refunds_paise: 0,
    other_deductions_paise: 0,
    compensation_paise: 450_00,
    net_paid_paise: 83_089_20,
  };

  it("matches the statement: net ₹83,089.20 after every deduction", () => {
    expect(expectedNet(amounts)).toBe(83_089_20);
  });

  it("records the payout with its order lines, matched to our orders; lists our orders for the period", async () => {
    const today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
    payoutId = await rpc<string>(owner, "save_channel_payout", {
      p: JSON.stringify({
        channel_id: swiggy, period_from: today, period_to: today, paid_on: today, reference: "UTR123", ...amounts,
        lines: [{ channel_order_ref: "#123456789", amount_paise: 100900 }, { channel_order_ref: "999", amount_paise: 5000 }],
      }),
    });
    const lines = (await db.query<Row>(`select channel_order_ref, order_id from public.channel_payout_lines where payout_id = $1 order by line_no`, [payoutId])).rows;
    expect(lines[0].order_id).not.toBeNull();
    expect(lines[1].order_id).toBeNull();
    const ours = await rpc<Row[]>(owner, "channel_orders_for_payout", { p_channel_id: swiggy, p_outlet_id: null, p_from: today, p_to: today });
    const refs = ours.map((o) => [o.channel_order_ref, o.status, Number(o.total_paise), Number(o.expected_compensation_paise)]);
    expect(refs).toContainEqual(["123456789", "settled", 100900, 0]);
    expect(refs).toContainEqual(["555000111", "cancelled", 0, 15000]);
    // Not for a cashier (no reports.view) nor another business.
    await expectError(rpc(cashier, "channel_orders_for_payout", { p_channel_id: swiggy, p_outlet_id: null, p_from: today, p_to: today }), /Not allowed/);
    expect(await asUser(db, cashier, (s) => s.query(`select id from public.channel_payouts`))).toEqual([]);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.channel_payouts`))).toEqual([]);
    await expectError(rpc(outsider, "save_channel_payout", { p: JSON.stringify({ channel_id: swiggy, period_from: today, period_to: today, ...amounts }) }), /Not allowed/);
  });

  it("marks it settled; a settled payout cannot be changed until opened again", async () => {
    await rpc(owner, "settle_channel_payout", { p_payout_id: payoutId, p_settled: true });
    expect((await db.query<Row>(`select status from public.channel_payouts where id = $1`, [payoutId])).rows[0].status).toBe("settled");
    const today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
    await expectHint(
      rpc(owner, "save_channel_payout", { p: JSON.stringify({ id: payoutId, channel_id: swiggy, period_from: today, period_to: today, ...amounts }) }),
      "payout_settled",
    );
    await rpc(owner, "settle_channel_payout", { p_payout_id: payoutId, p_settled: false });
  });

  it("reports sales by channel (the 9(5) part apart) and by brand", async () => {
    const today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
    const r = await rpc<Row>(owner, "channel_brand_sales", { p_business_id: biz.id, p_outlet_id: null, p_from: today, p_to: today });
    const sw = r.channels.find((c: Row) => c.name === "Swiggy");
    expect(sw).toMatchObject({ bills: 1, total_paise: 100900, operator_paise: 2 * 36900 + 20600 + 2000, taxed_paise: 3214 });
    // The order came in as Biryani Bros: its lines count for the brand (a dish of another brand would count for that one).
    const bros = r.brands.find((b: Row) => b.name === "Biryani Bros");
    expect(Number(bros.quantity)).toBe(2 + 1 + 1 + 1);
    expect(Number(bros.sales_paise)).toBe(100900 - 1286);
    expect(Number(bros.cost_paise)).toBe(2 * 5100);
    await expectError(rpc(cashier, "channel_brand_sales", { p_business_id: biz.id, p_outlet_id: null, p_from: today, p_to: today }), /Not allowed/);
  });
});

// ── C13: phone delivery with the restaurant's own rider ───────────────────────

describe("own delivery (C13)", () => {
  let ramesh: string;
  let first: { id: string; order_no: number };
  const orderIds: string[] = [];

  async function deliveryOrder(user = cashier) {
    return openOrder(user, { order_type: "delivery", channel: "phone", customer_phone: "+919876543210", customer_name: "Mrs Shah", delivery_address: "12 CG Road" });
  }

  /** A delivery order whose bill is exactly `rupees` (one dish at a GST-inclusive price, no delivery charge). */
  async function comboOrder(rupees: number, mode: string) {
    const o = await deliveryOrder();
    await rpc(cashier, "set_order_charges", { p_order_id: o.id, p_packing_paise: null, p_delivery_paise: 0 });
    const dish = await createDish(db, biz, { name: `Family meal ${rupees}`, sale_price_paise: rupees * 100, price_includes_tax: true });
    await addDishes(cashier, o.id, [{ product_id: dish, quantity: 1 }]);
    await rpc(cashier, "send_kot", { p_order_id: o.id });
    await rpc(cashier, "update_order_delivery", { p_order_id: o.id, p: JSON.stringify({ rider_id: ramesh, collect_mode: mode }) });
    return o;
  }

  it("the delivery charge is set per outlet by menu.manage; riders are added by day.close at their outlet", async () => {
    await expectError(rpc(cashier, "set_delivery_charge", { p_outlet_id: biz.outletId, p_paise: 3000 }), /Not allowed/);
    await rpc(manager, "set_delivery_charge", { p_outlet_id: biz.outletId, p_paise: 3000 });
    ramesh = await asUser(db, cashier, async (s) =>
      (await s.one<{ id: string }>(
        `insert into public.riders (business_id, outlet_id, name, phone, float_paise) values ($1, $2, 'Ramesh', '+919812345678', 100000) returning id`,
        [biz.id, biz.outletId],
      )).id,
    );
    await expectError(
      asUser(db, kitchen, (s) => s.query(`insert into public.riders (business_id, outlet_id, name) values ($1, $2, 'Suresh')`, [biz.id, biz.outletId])),
      /row-level security/,
    );
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.riders`))).toEqual([]);
    expect(await asUser(db, kitchen, (s) => s.query(`select name from public.riders`))).toEqual([{ name: "Ramesh" }]);
  });

  it("phone order: delivery ₹30 added, add-on after the KOT, bill ₹1,050 with GST 5% on food and delivery", async () => {
    first = await deliveryOrder();
    const row = await orderRow(first.id);
    expect(row).toMatchObject({ collect_mode: "cash", sales_channel_id: null });
    expect(Number(row.delivery_charge_paise)).toBe(3000);
    await addDishes(cashier, first.id, [
      { product_id: thali, quantity: 2 },
      { product_id: pbm, quantity: 1 },
      { product_id: roti, quantity: 6 },
    ]);
    await rpc(cashier, "send_kot", { p_order_id: first.id });
    await addDishes(cashier, first.id, [{ product_id: jamun, quantity: 2 }]);
    const kot2 = await rpc<{ kot_no: number }>(cashier, "send_kot", { p_order_id: first.id });
    expect(kot2.kot_no).toBeGreaterThan(0);
    const bill = await priceBill(first.id);
    expect(bill.lines.at(-1)).toMatchObject({ description: "Delivery charge", unit_price_paise: 3000, gst_rate: 5, hsn_code: "996331" });
    expect(bill.chargesPaise).toBe(3000);
    expect(bill.totals.taxablePaise).toBe(100000);
    expect(bill.totals.totalPaise).toBe(105000);
  });

  it("a rider is needed to send it out; the slip data (pays with ₹2,000) is on the order; dispatch serves the dishes", async () => {
    await expectHint(rpc(cashier, "dispatch_order", { p_order_id: first.id }), "rider_required");
    await expectError(
      rpc(outsider, "update_order_delivery", { p_order_id: first.id, p: JSON.stringify({ rider_id: ramesh }) }),
      /Not allowed/,
    );
    await rpc(cashier, "update_order_delivery", { p_order_id: first.id, p: JSON.stringify({ rider_id: ramesh, pay_with_paise: 200000 }) });
    await rpc(cashier, "dispatch_order", { p_order_id: first.id });
    const row = await orderRow(first.id);
    expect(row.rider_id).toBe(ramesh);
    expect(Number(row.pay_with_paise)).toBe(200000);
    expect(row.dispatched_at).not.toBeNull();
    expect((await orderItems(first.id)).every((i) => i.status === "served")).toBe(true);
    await rpc(cashier, "mark_delivered", { p_order_id: first.id });
    expect((await orderRow(first.id)).delivered_at).not.toBeNull();
    orderIds.push(first.id);
  });

  it("hand-over: 6 orders ₹5,820 (cash ₹4,400 + float ₹1,000, UPI to rider ₹640, prepaid ₹780): settled only when it adds up", async () => {
    // A rider's other five orders of the night.
    const upi = await comboOrder(640, "rider_upi");
    const prepaid = await comboOrder(780, "prepaid");
    const c1 = await comboOrder(1120, "cash");
    const c2 = await comboOrder(890, "cash");
    const c3 = await comboOrder(1340, "cash");
    // Prepaid to the shop's QR before it left.
    await settle(cashier, prepaid.id, { mode: "upi" });
    for (const o of [upi, prepaid, c1, c2, c3]) {
      await rpc(cashier, "dispatch_order", { p_order_id: o.id });
      await rpc(cashier, "mark_delivered", { p_order_id: o.id });
    }
    // Not paid yet: cannot be handed over.
    const all = [first.id, upi.id, prepaid.id, c1.id, c2.id, c3.id];
    const handover = (ids: string[], cash: number, upiPaise: number, client = randomUUID()) =>
      rpc<Row>(cashier, "record_rider_handover", {
        p: JSON.stringify({ client_uuid: client, outlet_id: biz.outletId, rider_id: ramesh, order_ids: ids, cash_paise: cash, rider_upi_paise: upiPaise, float_paise: 100000 }),
      });
    await expectHint(handover(all, 540000, 64000), "not_paid");

    // At 11 pm the app posts each bill with how it was paid.
    await settle(cashier, first.id, { mode: "cash" });
    await settle(cashier, upi.id, { mode: "upi", reference: "Rider UPI · Ramesh" });
    for (const o of [c1, c2, c3]) await settle(cashier, o.id, { mode: "cash" });

    await expectError(
      rpc(captain, "record_rider_handover", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, rider_id: ramesh, order_ids: all, cash_paise: 0, float_paise: 0 }) }),
      /Not allowed/,
    );
    const client = randomUUID();
    const h = await handover(all, 540000, 64000, client);
    expect(h).toMatchObject({ order_count: 6, duplicate: false });
    expect(Number(h.orders_total_paise)).toBe(582000);
    expect(Number(h.prepaid_paise)).toBe(78000);
    expect(Number(h.expected_cash_paise)).toBe(440000);
    expect(Number(h.expected_rider_upi_paise)).toBe(64000);
    expect(Number(h.short_paise)).toBe(0);
    // A retry is the same hand-over.
    expect(await handover(all, 540000, 64000, client)).toMatchObject({ id: h.id, duplicate: true });
    // The orders are his, once.
    await expectHint(handover([c1.id], 112000, 0), "handed_over");
    expect((await orderRow(c1.id)).rider_handover_id).toBe(h.id);
    // A hand-over is never edited.
    await expectError(db.query(`update public.rider_handovers set cash_paise = 0 where id = $1`, [h.id]), /cannot|not allowed|immutable/i);
    orderIds.push(upi.id, prepaid.id, c1.id, c2.id, c3.id);
  });

  it("refused at the door (unpaid): needs orders.void, cooked food written off, shelf goods never left stock", async () => {
    const o = await deliveryOrder();
    await addDishes(cashier, o.id, [{ product_id: biryani, quantity: 1 }]);
    await addShelf(cashier, o.id, [{ product_id: cola, quantity: 2 }]);
    await rpc(cashier, "send_kot", { p_order_id: o.id });
    await rpc(cashier, "update_order_delivery", { p_order_id: o.id, p: JSON.stringify({ rider_id: ramesh }) });
    await rpc(cashier, "dispatch_order", { p_order_id: o.id });
    const colaBefore = await stockOf(db, cola, biz.outletId);
    const chickenBefore = await stockOf(db, chicken, biz.outletId);
    await expectError(rpc(cashier, "refuse_delivery", { p_order_id: o.id, p_reason: "ordered no onion" }), /Not allowed/);
    const r = await rpc<{ written_off_paise: number }>(manager, "refuse_delivery", { p_order_id: o.id, p_reason: "ordered no onion" });
    expect(Number(r.written_off_paise)).toBe(5100);
    const row = await orderRow(o.id);
    expect(row).toMatchObject({ status: "cancelled", cancel_reason: "Refused at door: ordered no onion" });
    expect(row.refused_at).not.toBeNull();
    expect(await stockOf(db, cola, biz.outletId)).toBe(colaBefore);
    expect(await stockOf(db, chicken, biz.outletId)).toBeCloseTo(chickenBefore - 0.18, 3);
    // Refused orders go into the hand-over with nothing due.
    const h = await rpc<Row>(cashier, "record_rider_handover", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, rider_id: ramesh, order_ids: [o.id], cash_paise: 0, rider_upi_paise: 0, float_paise: 0 }),
    });
    expect(Number(h.short_paise)).toBe(0);
    expect(Number(h.orders_total_paise)).toBe(0);
  });

  it("refused at the door after paying: the bill is cancelled, the cola goes back to stock, the biryani is written off once", async () => {
    const o = await deliveryOrder();
    await addDishes(cashier, o.id, [{ product_id: biryani, quantity: 1 }]);
    await addShelf(cashier, o.id, [{ product_id: cola, quantity: 1 }]);
    await rpc(cashier, "send_kot", { p_order_id: o.id });
    await rpc(cashier, "update_order_delivery", { p_order_id: o.id, p: JSON.stringify({ rider_id: ramesh, collect_mode: "prepaid" }) });
    const colaBefore = await stockOf(db, cola, biz.outletId);
    const chickenBefore = await stockOf(db, chicken, biz.outletId);
    const { invoiceId } = await settle(cashier, o.id, { mode: "upi" });
    expect(await stockOf(db, cola, biz.outletId)).toBe(colaBefore - 1);
    await rpc(cashier, "dispatch_order", { p_order_id: o.id });
    // A manager may cancel dishes but not bills: the owner does it.
    await expectError(rpc(cashier, "refuse_delivery", { p_order_id: o.id, p_reason: "wrong address" }), /Not allowed/);
    await rpc(owner, "refuse_delivery", { p_order_id: o.id, p_reason: "wrong address" });
    expect((await invoice(invoiceId)).head.status).toBe("cancelled");
    expect(await stockOf(db, cola, biz.outletId)).toBe(colaBefore);
    expect(await stockOf(db, chicken, biz.outletId)).toBeCloseTo(chickenBefore - 0.18, 3);
    expect((await orderRow(o.id)).status).toBe("cancelled");
  });

  it("app orders have no delivery charge and no cash to collect", async () => {
    const o = await openAppOrder(cashier, { channel_order_ref: "777888999" });
    const row = await orderRow(o.id);
    expect(row).toMatchObject({ collect_mode: null });
    expect(Number(row.delivery_charge_paise)).toBe(0);
    await expectHint(rpc(cashier, "update_order_delivery", { p_order_id: o.id, p: JSON.stringify({ collect_mode: "cash" }) }), "invalid");
    // Picked up by the app's rider: no rider of ours is needed.
    await addDishes(cashier, o.id, [{ product_id: roll, quantity: 1 }]);
    await rpc(cashier, "send_kot", { p_order_id: o.id });
    await rpc(cashier, "dispatch_order", { p_order_id: o.id });
    expect((await orderRow(o.id)).dispatched_at).not.toBeNull();
  });
});
