import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";
import {
  addMember,
  asUser,
  asService,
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
 * "Both" counter (migration 20261219010000_both_one_bill.sql): shelf goods on a
 * café order (one bill, one payment, stock leaves once, never in the kitchen)
 * and cancelled dishes that stay on the kitchen screen until it has seen them.
 */

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, manager: string, cashier: string, captain: string, kitchen: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let barista: string, table4: string, table5: string;
let cappuccino: string, vegPuff: string, thali: string;
let bread: string, cola: string, kajuKatli: string, otherBread: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

function openOrder(user: string, over: Record<string, unknown> = {}) {
  return rpc<{ id: string; order_no: number }>(user, "open_order", {
    p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "takeaway", channel: "counter", ...over }),
  });
}

function addDishes(user: string, orderId: string, items: Record<string, unknown>[]) {
  return rpc<{ item_ids: string[] }>(user, "add_order_items", { p_order_id: orderId, p_items: JSON.stringify(items) });
}

function addShelf(user: string, orderId: string, items: Record<string, unknown>[]) {
  return rpc<{ item_ids: string[]; reopened: boolean }>(user, "add_order_shelf_items", { p_order_id: orderId, p_items: JSON.stringify(items) });
}

async function itemRow(id: string): Promise<Row> {
  return (await db.query<Row>(`select * from public.order_items where id = $1`, [id])).rows[0];
}

async function orderItems(orderId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.order_items where order_id = $1 order by created_at, id`, [orderId])).rows;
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

/** What the kitchen screen reads: items in the kitchen, plus cancelled ones it has not seen. */
async function kitchenRows(orderId: string): Promise<Row[]> {
  return (await db.query<Row>(
    `select name, quantity::text as quantity, status, void_reason from public.order_items
     where order_id = $1 and kot_id is not null
       and (status in ('sent', 'preparing', 'ready') or (status = 'void' and served_at is null and void_seen_at is null))
     order by created_at, status`,
    [orderId],
  )).rows;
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

/** Settle bill 1 the way the settle screen does: price with computeOrderBill, post, link. */
async function settle(actor: string, orderId: string, opts: { serviceChargePercent?: number } = {}) {
  const items = (await orderItems(orderId)).map(asBillItem);
  const bill = computeOrderBill(items, { billNo: 1, chargeTax: true, roundOff: true, serviceChargePercent: opts.serviceChargePercent ?? 0 });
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
    payments: [{ mode: "upi", amount_paise: bill.totals.totalPaise }],
  });
  payload.items.forEach((item, i) => {
    item.unit_code = bill.lines[i].unit_code;
  });
  expect(payload.total_paise).toBe(bill.totals.totalPaise);
  const posted = await asService(db, (s) => s.rpc<{ invoice_id: string }>("post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) }));
  const linked = await rpc<{ settled: boolean }>(actor, "link_order_bill", { p_order_id: orderId, p_bill_no: 1, p_invoice_id: posted.invoice_id });
  return { bill, invoiceId: posted.invoice_id, settled: linked.settled };
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@bakecafe.in", "Owner");
  manager = await createUser(db, "manager@bakecafe.in");
  cashier = await createUser(db, "cashier@bakecafe.in");
  captain = await createUser(db, "captain@bakecafe.in");
  kitchen = await createUser(db, "kitchen@bakecafe.in");
  outsider = await createUser(db, "outsider@other.in");

  biz = await createBusiness(db, owner, { name: "Bake and Brew", prefix: "B" });
  other = await createBusiness(db, outsider, { name: "Other Bakery", prefix: "O" });
  // A shop that never sells what it does not have (the default allows going below zero).
  await db.query(`update public.businesses set business_type = 'both', allow_negative_stock = false where id = $1`, [biz.id]);
  await makeRestaurant(db, biz, { service_mode: "both" });
  await makeRestaurant(db, other);
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, captain, "captain");
  await addMember(db, biz, kitchen, "kitchen");

  await asUser(db, manager, async (s) => {
    barista = (await s.one<{ id: string }>(`insert into public.kitchen_stations (business_id, name) values ($1, 'Barista') returning id`, [biz.id])).id;
    const table = `insert into public.dining_tables (business_id, outlet_id, name, is_active) values ($1, $2, $3, true) returning id`;
    table4 = (await s.one<{ id: string }>(table, [biz.id, biz.outletId, "4"])).id;
    table5 = (await s.one<{ id: string }>(table, [biz.id, biz.outletId, "5"])).id;
  });

  // Café menu: prices before GST (5%, SAC 996331).
  cappuccino = await createDish(db, biz, { name: "Cappuccino", sale_price_paise: 190_00, price_includes_tax: false, station_id: barista });
  vegPuff = await createDish(db, biz, { name: "Veg puff", sale_price_paise: 60_00, price_includes_tax: false });
  thali = await createDish(db, biz, { name: "Thali", sale_price_paise: 250_00, price_includes_tax: true });
  // Shelf goods: their own HSN and rate, MRP-inclusive prices, stock.
  bread = await createProduct(db, biz, { name: "Brown bread loaf", hsn_code: "1905", gst_rate: 0, sale_price_paise: 60_00, opening: 10 });
  cola = await createProduct(db, biz, { name: "Cola 300 ml can", hsn_code: "2202", gst_rate: 40, sale_price_paise: 45_00, opening: 24 });
  kajuKatli = await createProduct(db, biz, { name: "Kaju katli", hsn_code: "1704", gst_rate: 5, sale_price_paise: 1200_00, opening: 5 });
  await db.query(`update public.products set unit_code = 'KGS' where id = $1`, [kajuKatli]);
  otherBread = await createProduct(db, other, { name: "Their bread", hsn_code: "1905", gst_rate: 0, opening: 5 });
});

describe("shelf goods on a café table order (C17)", () => {
  it("one bill: food at 5%, bread and cola at their own rates, one payment, stock leaves once, kitchen never sees them", async () => {
    const order = await openOrder(captain, { order_type: "dine_in", channel: "captain", table_id: table4, guests: 2 });
    await addDishes(captain, order.id, [
      { product_id: cappuccino, quantity: 2 },
      { product_id: vegPuff, quantity: 1 },
    ]);
    const kot = await rpc<{ kot_no: number; item_count: number }>(captain, "send_kot", { p_order_id: order.id });
    expect(kot.item_count).toBe(2);

    const shelf = await addShelf(captain, order.id, [
      { product_id: bread, quantity: 1, client_uuid: randomUUID() },
      { product_id: cola, quantity: 2 },
    ]);
    expect(shelf.item_ids).toHaveLength(2);
    expect(shelf.reopened).toBe(false);

    const breadLine = await itemRow(shelf.item_ids[0]);
    expect(breadLine).toMatchObject({ is_shelf: true, status: "served", kot_id: null, station_id: null, hsn_code: "1905", unit_code: "PCS" });
    expect(Number(breadLine.gst_rate)).toBe(0);
    expect(breadLine.served_at).not.toBeNull();
    const colaLine = await itemRow(shelf.item_ids[1]);
    expect(Number(colaLine.gst_rate)).toBe(40);
    expect(Number(colaLine.unit_price_paise)).toBe(45_00);

    // Nothing new for the kitchen, and the kitchen screen holds only the food.
    await expectHint(rpc(captain, "send_kot", { p_order_id: order.id }), "nothing_to_send");
    expect((await kitchenRows(order.id)).map((r) => r.name)).toEqual(["Cappuccino", "Veg puff"]);
    // Stock has not moved yet: it leaves when the bill is paid.
    expect(await stockOf(db, bread, biz.outletId)).toBe(10);
    expect(await stockOf(db, cola, biz.outletId)).toBe(24);

    const { bill, invoiceId, settled } = await settle(cashier, order.id);
    expect(settled).toBe(true);
    // Food 2 × 190 + 60 = 440 + 5% (22); bread 60 nil; cola 2 × 45 incl. 40%: total 612.
    expect(bill.totals.totalPaise).toBe(612_00);

    const lines = (await db.query<Row>(
      `select description, hsn_code, gst_rate::text as rate, taxable_paise, cgst_paise, sgst_paise, quantity::text as qty
       from public.sales_invoice_items where invoice_id = $1 order by gst_rate, hsn_code desc, description`,
      [invoiceId],
    )).rows;
    // Lines added in one call share a time; the order on the bill does not matter here.
    expect(lines.map((l) => [l.description, l.hsn_code, Number(l.rate)])).toEqual([
      ["Brown bread loaf", "1905", 0],
      ["Cappuccino", "996331", 5],
      ["Veg puff", "996331", 5],
      ["Cola 300 ml can", "2202", 40],
    ]);
    const [nil, ...rest] = lines;
    expect(rest.slice(0, 2).map((l) => [Number(l.taxable_paise), Number(l.cgst_paise), Number(l.sgst_paise)])).toEqual([
      [380_00, 9_50, 9_50],
      [60_00, 1_50, 1_50],
    ]);
    expect(Number(nil.cgst_paise) + Number(nil.sgst_paise)).toBe(0);
    expect(Number(rest[2].taxable_paise)).toBe(64_28); // CGST = SGST backed out of the ₹90 (40 %)
    const payments = (await db.query<Row>(`select mode, amount_paise from public.sales_payments where invoice_id = $1`, [invoiceId])).rows;
    expect(payments).toEqual([{ mode: "upi", amount_paise: 61200 }]);

    // Stock left exactly once, through the normal sale movement.
    expect(await stockOf(db, bread, biz.outletId)).toBe(9);
    expect(await stockOf(db, cola, biz.outletId)).toBe(22);
    const moves = (await db.query<Row>(
      `select product_id, movement_type, quantity_delta::text as d from public.stock_movements
       where source_id = $1 order by quantity_delta`,
      [invoiceId],
    )).rows;
    expect(moves).toEqual([
      { product_id: cola, movement_type: "sale", d: "-2.000" },
      { product_id: bread, movement_type: "sale", d: "-1.000" },
    ]);
  });

  it("sweet shop: dine-in thali + 0.750 kg kaju katli on one bill", async () => {
    const order = await openOrder(cashier, { order_type: "dine_in", channel: "counter", table_id: table5 });
    await addDishes(cashier, order.id, [{ product_id: thali, quantity: 1 }]);
    await rpc(cashier, "send_kot", { p_order_id: order.id });
    const { item_ids } = await addShelf(cashier, order.id, [{ product_id: kajuKatli, quantity: 0.75 }]);
    const sweet = await itemRow(item_ids[0]);
    expect(sweet).toMatchObject({ unit_code: "KGS", hsn_code: "1704", is_shelf: true });
    expect(Number(sweet.quantity)).toBe(0.75);

    const { bill, settled } = await settle(cashier, order.id);
    expect(settled).toBe(true);
    // ₹250 thali + 0.750 × ₹1,200 = ₹900: ₹1,150, all prices include GST.
    expect(bill.totals.totalPaise).toBe(1150_00);
    expect(await stockOf(db, kajuKatli, biz.outletId)).toBe(4.25);
  });

  it("a weighed quantity only for kg items, never more than the stock, and only real products", async () => {
    const order = await openOrder(cashier);
    await expectError(addShelf(cashier, order.id, [{ product_id: bread, quantity: 1.5 }]), /whole units only/);
    await expectHint(addShelf(cashier, order.id, [{ product_id: bread, quantity: 50 }]), "insufficient_stock");
    await expectError(addShelf(cashier, order.id, [{ product_id: bread, quantity: 50 }]), /Only 9 PCS of "Brown bread loaf" in stock/);
    // The order already holding 8 counts: 2 more is too many.
    await addShelf(cashier, order.id, [{ product_id: bread, quantity: 8 }]);
    await expectHint(addShelf(cashier, order.id, [{ product_id: bread, quantity: 2 }]), "insufficient_stock");
    await expectHint(addShelf(cashier, order.id, [{ product_id: otherBread, quantity: 1 }]), "item_unavailable");
    await expectHint(addShelf(cashier, order.id, [{ product_id: randomUUID(), quantity: 1 }]), "item_unavailable");
    await rpc(cashier, "cancel_order", { p_order_id: order.id, p_reason: "Test done" }).catch(() => undefined);
  });

  it("a cashier can cancel an order that holds only shelf goods (nothing went to the kitchen)", async () => {
    const order = await openOrder(cashier);
    await addShelf(cashier, order.id, [{ product_id: cola, quantity: 1 }]);
    await rpc(cashier, "cancel_order", { p_order_id: order.id, p_reason: "Guest left" });
    const r = await db.query<{ status: string }>(`select status from public.orders where id = $1`, [order.id]);
    expect(r.rows[0].status).toBe("cancelled");
  });

  it("a retry with the same request id adds nothing twice; a printed check is reopened", async () => {
    const order = await openOrder(cashier);
    await addDishes(cashier, order.id, [{ product_id: vegPuff, quantity: 1 }]);
    await rpc(cashier, "set_order_billed", { p_order_id: order.id, p_billed: true });
    const id = randomUUID();
    const first = await addShelf(cashier, order.id, [{ product_id: cola, quantity: 1, client_uuid: id }]);
    expect(first.reopened).toBe(true);
    const again = await addShelf(cashier, order.id, [{ product_id: cola, quantity: 1, client_uuid: id }]);
    expect(again.item_ids).toEqual(first.item_ids);
    expect((await orderItems(order.id)).filter((i) => i.is_shelf)).toHaveLength(1);
    const row = (await db.query<Row>(`select status, billed_at from public.orders where id = $1`, [order.id])).rows[0];
    expect(row).toEqual({ status: "open", billed_at: null });
  });

  it("shelf lines change and come off with orders.take; dishes are not changed this way", async () => {
    const order = await openOrder(captain);
    const { item_ids } = await addShelf(captain, order.id, [{ product_id: cola, quantity: 1 }]);
    await rpc(captain, "update_shelf_item", { p_item_id: item_ids[0], p_quantity: 3 });
    expect(Number((await itemRow(item_ids[0])).quantity)).toBe(3);
    await expectHint(rpc(captain, "update_shelf_item", { p_item_id: item_ids[0], p_quantity: 99 }), "insufficient_stock");
    await expectError(rpc(captain, "update_shelf_item", { p_item_id: item_ids[0], p_quantity: 1.5 }), /whole units only/);
    // The ordinary dish functions refuse it (it is not waiting for the kitchen).
    await expectHint(rpc(captain, "update_order_item", { p_item_id: item_ids[0], p_quantity: 2, p_note: null }), "item_sent");
    const { item_ids: dish } = await addDishes(captain, order.id, [{ product_id: vegPuff, quantity: 1 }]);
    await expectHint(rpc(captain, "update_shelf_item", { p_item_id: dish[0], p_quantity: 2 }), "invalid");
    await expectHint(rpc(captain, "remove_shelf_item", { p_item_id: dish[0] }), "invalid");

    await rpc(captain, "remove_shelf_item", { p_item_id: item_ids[0] });
    expect(await itemRow(item_ids[0])).toBeUndefined();
    // A second device changing the removed line is told the order changed.
    await expectHint(rpc(captain, "update_shelf_item", { p_item_id: item_ids[0], p_quantity: 1 }), "stale");
  });

  it("closed, waiting and paid orders take no shelf goods", async () => {
    const order = await openOrder(cashier);
    await addShelf(cashier, order.id, [{ product_id: bread, quantity: 1 }]);
    await settle(cashier, order.id);
    await expectHint(addShelf(cashier, order.id, [{ product_id: bread, quantity: 1 }]), "order_closed");
    const pending = await asService(db, (s) =>
      s.one<{ id: string }>(
        `insert into public.orders (business_id, outlet_id, order_no, order_type, channel, status, client_uuid)
         values ($1, $2, 900, 'takeaway', 'qr', 'pending', $3) returning id`,
        [biz.id, biz.outletId, randomUUID()],
      ),
    );
    await expectHint(addShelf(cashier, pending.id, [{ product_id: bread, quantity: 1 }]), "order_pending");
  });

  it("no service charge on shelf goods, and its GST rate follows the food only", () => {
    const base = { id: "", product_id: "p", variant_label: null, cess_rate: 0, modifiers: [], status: "served" as const, bill_no: 1, is_comp: false };
    const items: BillItem[] = [
      { ...base, id: "f", name: "Cappuccino", unit_price_paise: 100_00, price_includes_tax: false, gst_rate: 5, hsn_code: "996331", unit_code: "NOS", quantity: 2 },
      { ...base, id: "s", name: "Cola", unit_price_paise: 45_00, price_includes_tax: true, gst_rate: 40, hsn_code: "2202", unit_code: "PCS", quantity: 1, is_shelf: true },
    ];
    const bill = computeOrderBill(items, { chargeTax: true, roundOff: false, serviceChargePercent: 10 });
    expect(bill.serviceChargePaise).toBe(20_00);
    const charge = bill.lines.at(-1)!;
    expect(charge.gst_rate).toBe(5);
    const shelfOnly = computeOrderBill([items[1]], { chargeTax: true, roundOff: false, serviceChargePercent: 10 });
    expect(shelfOnly.serviceChargePaise).toBe(0);
  });

  it("another business can neither add to nor change our order", async () => {
    const order = await openOrder(cashier);
    const { item_ids } = await addShelf(cashier, order.id, [{ product_id: bread, quantity: 1 }]);
    await expectError(addShelf(outsider, order.id, [{ product_id: bread, quantity: 1 }]), /Not allowed/);
    await expectError(rpc(outsider, "update_shelf_item", { p_item_id: item_ids[0], p_quantity: 2 }), /Not allowed/);
    await expectError(rpc(outsider, "remove_shelf_item", { p_item_id: item_ids[0] }), /Not allowed/);
    // The kitchen role cannot take orders.
    await expectError(addShelf(kitchen, order.id, [{ product_id: bread, quantity: 1 }]), /Not allowed/);
    const seen = await asUser(db, outsider, (s) => s.query(`select id from public.order_items where id = $1`, [item_ids[0]]));
    expect(seen).toEqual([]);
  });
});

describe("cancelled dishes reach the kitchen (C09)", () => {
  it("cancelling 1 of 2 cappuccinos after the KOT shows Cappuccino x1 CANCELLED until the kitchen has seen it", async () => {
    const order = await openOrder(captain, { order_type: "dine_in", channel: "captain", table_id: table4 });
    const { item_ids } = await addDishes(captain, order.id, [{ product_id: cappuccino, quantity: 2 }]);
    await rpc(captain, "send_kot", { p_order_id: order.id });

    // A waiter cannot cancel food the kitchen has (orders.void).
    await expectError(rpc(captain, "void_order_item_part", { p_item_id: item_ids[0], p_quantity: 1, p_reason: "guest changed mind" }), /Not allowed/);
    const result = await rpc<{ void_item_id: string; part: boolean }>(manager, "void_order_item_part", {
      p_item_id: item_ids[0],
      p_quantity: 1,
      p_reason: "guest changed mind",
    });
    expect(result.part).toBe(true);
    expect(result.void_item_id).not.toBe(item_ids[0]);

    const kept = await itemRow(item_ids[0]);
    expect(kept.status).toBe("sent");
    expect(Number(kept.quantity)).toBe(1);
    const cancelled = await itemRow(result.void_item_id);
    expect(cancelled).toMatchObject({ status: "void", kot_id: kept.kot_id, station_id: barista, void_reason: "guest changed mind", void_seen_at: null });
    expect(Number(cancelled.quantity)).toBe(1);

    expect(await kitchenRows(order.id)).toEqual([
      { name: "Cappuccino", quantity: "1.000", status: "sent", void_reason: null },
      { name: "Cappuccino", quantity: "1.000", status: "void", void_reason: "guest changed mind" },
    ]);
    const audit = (await db.query<Row>(`select after from public.audit_log where action = 'order.item_voided' and entity_id = $1`, [item_ids[0]])).rows;
    expect(audit[0].after).toMatchObject({ part: true, remaining: 1, reason: "guest changed mind" });

    // The kitchen taps "Seen": it leaves the screen. A second tap marks nothing.
    await expectError(rpc(outsider, "ack_kitchen_cancels", { p_item_ids: [result.void_item_id] }), /Not allowed/);
    expect(await rpc<number>(kitchen, "ack_kitchen_cancels", { p_item_ids: [result.void_item_id] })).toBe(1);
    expect(await rpc<number>(kitchen, "ack_kitchen_cancels", { p_item_ids: [result.void_item_id] })).toBe(0);
    expect((await kitchenRows(order.id)).map((r) => r.status)).toEqual(["sent"]);

    // The bill has one cappuccino.
    const items = (await orderItems(order.id)).map(asBillItem);
    expect(computeOrderBill(items, { chargeTax: true, roundOff: false }).totals.totalPaise).toBe(199_50);
  });

  it("cancelling the whole quantity (or a whole line, or the whole order) also reaches the kitchen", async () => {
    const order = await openOrder(manager);
    const { item_ids } = await addDishes(manager, order.id, [
      { product_id: cappuccino, quantity: 2 },
      { product_id: vegPuff, quantity: 1 },
    ]);
    await rpc(manager, "send_kot", { p_order_id: order.id });
    const whole = await rpc<{ void_item_id: string; part: boolean }>(manager, "void_order_item_part", {
      p_item_id: item_ids[0],
      p_quantity: 5,
      p_reason: "Wrong item entered",
    });
    expect(whole).toEqual({ void_item_id: item_ids[0], part: false });
    await rpc(manager, "void_order_item", { p_item_id: item_ids[1], p_reason: "Took too long" });
    expect((await kitchenRows(order.id)).map((r) => [r.name, r.status])).toEqual([
      ["Cappuccino", "void"],
      ["Veg puff", "void"],
    ]);

    const second = await openOrder(manager);
    await addDishes(manager, second.id, [{ product_id: vegPuff, quantity: 1 }]);
    await rpc(manager, "send_kot", { p_order_id: second.id });
    await rpc(manager, "cancel_order", { p_order_id: second.id, p_reason: "Guest left" });
    expect((await kitchenRows(second.id)).map((r) => r.void_reason)).toEqual(["Order cancelled: Guest left"]);
  });

  it("a part cancel needs a reason, whole units of counted dishes, and food that went to the kitchen", async () => {
    const order = await openOrder(manager);
    const { item_ids } = await addDishes(manager, order.id, [{ product_id: cappuccino, quantity: 3 }]);
    await expectHint(rpc(manager, "void_order_item_part", { p_item_id: item_ids[0], p_quantity: 1, p_reason: "Guest left" }), "item_not_sent");
    await rpc(manager, "send_kot", { p_order_id: order.id });
    await expectHint(rpc(manager, "void_order_item_part", { p_item_id: item_ids[0], p_quantity: 1, p_reason: "x" }), "reason_required");
    await expectError(rpc(manager, "void_order_item_part", { p_item_id: item_ids[0], p_quantity: 0.5, p_reason: "Guest left" }), /whole units/);
    const { item_ids: shelf } = await addShelf(manager, order.id, [{ product_id: cola, quantity: 2 }]);
    await expectHint(rpc(manager, "void_order_item_part", { p_item_id: shelf[0], p_quantity: 1, p_reason: "Guest left" }), "invalid");
  });

  it("a dish already served when cancelled does not go back to the kitchen screen", async () => {
    const order = await openOrder(manager);
    const { item_ids } = await addDishes(manager, order.id, [{ product_id: vegPuff, quantity: 1 }]);
    await rpc(manager, "send_kot", { p_order_id: order.id });
    await rpc(kitchen, "set_item_status", { p_item_ids: item_ids, p_status: "ready" });
    await rpc(manager, "set_item_status", { p_item_ids: item_ids, p_status: "served" });
    await rpc(manager, "void_order_item", { p_item_id: item_ids[0], p_reason: "Guest did not like it" });
    expect(await kitchenRows(order.id)).toEqual([]);
  });
});
