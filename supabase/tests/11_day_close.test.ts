import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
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
import { buildInvoicePayload, type PayloadLine } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, manager: string, cashier: string, cashierOut2: string, captain: string, kitchen: string;
let reporter: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let outlet2: string;
let chai: string, sandwich: string;
let guest: string;
let today: string, yesterday: string;
let billA: string;
let orderOne: { id: string; order_no: number }, orderFour: { id: string; order_no: number };

// ── helpers ─────────────────────────────────────────────────────────────────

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

const chaiLine = (quantity: number): PayloadLine => ({
  productId: chai, description: "Masala chai", unitPricePaise: 3000, gstRate: 5, quantity, hsnCode: "996331",
});
const sandwichLine = (quantity: number): PayloadLine => ({
  productId: sandwich, description: "Chicken sandwich", unitPricePaise: 15000, gstRate: 5, quantity, hsnCode: "996331",
});

/** Post a real bill at the restaurant outlet as `actor` (the way postInvoice does). */
async function postBill(
  actor: string,
  lines: PayloadLine[],
  opts: { payments?: Array<{ mode: string; amount_paise: number }>; billDiscountPaise?: number; customerId?: string; clientUuid?: string } = {},
) {
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines,
    billDiscountPaise: opts.billDiscountPaise,
    customerId: opts.customerId,
    clientUuid: opts.clientUuid,
    payments: opts.payments,
  });
  const r = await asService(db, (s) => s.rpc<{ invoice_id: string }>("post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) }));
  return { id: r.invoice_id, total: payload.total_paise };
}

function openOrder(user: string, over: Record<string, unknown> = {}) {
  return rpc<{ id: string; order_no: number }>(user, "open_order", {
    p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "takeaway", channel: "counter", ...over }),
  });
}

function addItems(user: string, orderId: string, items: Record<string, unknown>[]) {
  return rpc<{ item_ids: string[] }>(user, "add_order_items", { p_order_id: orderId, p_items: JSON.stringify(items) });
}

function summary(user = owner, outletId = biz.outletId, date: string | null = today) {
  return rpc<Row>(user, "day_close_summary", { p_outlet_id: outletId, p_date: date });
}

function closeDay(user: string, counted: number | null, over: { outletId?: string; date?: string | null; note?: string | null } = {}) {
  return rpc<string>(user, "close_day", {
    p_outlet_id: over.outletId ?? biz.outletId,
    p_date: over.date === undefined ? today : over.date,
    p_counted_cash_paise: counted,
    p_note: over.note ?? null,
  });
}

async function jobs(where = "true", params: unknown[] = []): Promise<Row[]> {
  return (await db.query<Row>(
    `select * from public.notification_jobs where business_id = $1 and template = 'message' and (${where}) order by dedupe_key`,
    [biz.id, ...params],
  )).rows;
}

// ── setup ───────────────────────────────────────────────────────────────────

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "asha@brewbun.in", "Asha");
  manager = await createUser(db, "ravi@brewbun.in", "Ravi");
  cashier = await createUser(db, "priya@brewbun.in", "Priya");
  cashierOut2 = await createUser(db, "kiran@brewbun.in", "Kiran");
  captain = await createUser(db, "captain@brewbun.in", "Sam");
  kitchen = await createUser(db, "kitchen@brewbun.in", "Chef");
  reporter = await createUser(db, "accounts@brewbun.in", "Accounts");
  outsider = await createUser(db, "owner@other.in", "Other");

  biz = await createBusiness(db, owner, { name: "Brew and Bun Foods", prefix: "D" });
  other = await createBusiness(db, outsider, { name: "Other Cafe", prefix: "E" });
  await makeRestaurant(db, biz);
  await makeRestaurant(db, other);
  await db.query(
    `update public.businesses set trade_name = 'Brew & Bun', email = ' Owner@BrewBun.in ', phone = '98765 43210' where id = $1`,
    [biz.id],
  );
  await db.query(`update public.outlets set name = 'Koramangala' where id = $1`, [biz.outletId]);
  outlet2 = await asUser(db, owner, async (s) =>
    (await s.one<{ id: string }>(
      `insert into public.outlets (business_id, name, state_code, kind) values ($1, 'Indiranagar', '27', 'restaurant') returning id`,
      [biz.id],
    )).id,
  );

  const reportsRole = await asUser(db, owner, async (s) => {
    const role = await s.one<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Accounts') returning id`, [biz.id]);
    await s.query(`insert into public.role_permissions (role_id, permission) values ($1, 'reports.view')`, [role.id]);
    return role.id;
  });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, cashierOut2, "cashier", { outletIds: [outlet2] });
  await addMember(db, biz, captain, "captain");
  await addMember(db, biz, kitchen, "kitchen");
  await addMember(db, biz, reporter, reportsRole);

  chai = await createDish(db, biz, { name: "Masala chai", sale_price_paise: 3000 });
  sandwich = await createDish(db, biz, { name: "Chicken sandwich", sale_price_paise: 15000, food_type: "non_veg" });
  guest = (await db.query<{ id: string }>(
    `insert into public.customers (business_id, name, phone) values ($1, 'Meera', '+919812345678') returning id`,
    [biz.id],
  )).rows[0].id;

  const dates = await db.query<{ today: string; yesterday: string }>(
    `select public.ist_today()::text as today, (public.ist_today() - 1)::text as yesterday`,
  );
  ({ today, yesterday } = dates.rows[0]);

  // ── The day's bills ──
  billA = (await postBill(cashier, [chaiLine(10)])).id; //                                   ₹300 cash
  await postBill(cashier, [sandwichLine(3)], { payments: [{ mode: "upi", amount_paise: 45000 }] }); // ₹450 UPI
  await postBill(owner, [chaiLine(5)], {
    payments: [{ mode: "card", amount_paise: 10000 }, { mode: "cash", amount_paise: 5000 }],
  }); //                                                                                     ₹150 card + cash
  await postBill(manager, [sandwichLine(1)], { billDiscountPaise: 2000, payments: [{ mode: "upi", amount_paise: 13000 }] }); // ₹130
  await postBill(owner, [chaiLine(2)], { billDiscountPaise: 1000 }); //                       ₹50 cash
  const tab = await postBill(owner, [sandwichLine(1)], {
    customerId: guest, payments: [{ mode: "credit", amount_paise: 15000 }],
  }); //                                                                                     ₹150 on a tab
  const cancelled = await postBill(cashier, [chaiLine(1)]); //                              ₹30, cancelled below
  await rpc(owner, "cancel_sales_invoice", { p_invoice_id: cancelled.id, p_reason: "Billed twice" });
  // ₹100 of the tab paid in cash later in the day.
  await rpc(owner, "record_sale_collection", { p_invoice_id: tab.id, p_mode: "cash", p_amount_paise: 10000, p_reference: null });
  // One chai of bill A returned for cash.
  const item = (await db.query<{ id: string }>(`select id from public.sales_invoice_items where invoice_id = $1`, [billA])).rows[0];
  await rpc(owner, "create_credit_note", {
    p_invoice_id: billA, p_items: JSON.stringify([{ invoice_item_id: item.id, quantity: 1 }]), p_reason: "Spilled",
    p_restock: false, p_refund_mode: "cash",
  });

  // ── Restaurant orders ──
  // 1. Dine-in: the sandwich is cancelled after the KOT (by Ravi), the chai given free (by Asha).
  orderOne = await openOrder(captain, { order_type: "dine_in", channel: "captain", guests: 3 });
  const one = await addItems(captain, orderOne.id, [{ product_id: chai, quantity: 2 }, { product_id: sandwich, quantity: 1 }]);
  await rpc(captain, "send_kot", { p_order_id: orderOne.id });
  await rpc(manager, "void_order_item", { p_item_id: one.item_ids[1], p_reason: "Guest changed mind" });
  await rpc(owner, "comp_order_item", { p_item_id: one.item_ids[0], p_comp: true, p_reason: "Regular guest" });

  // 2. Takeaway cancelled after the KOT by Asha; 3. takeaway cancelled before the KOT by Priya.
  const two = await openOrder(cashier);
  await addItems(cashier, two.id, [{ product_id: chai, quantity: 1 }]);
  await rpc(cashier, "send_kot", { p_order_id: two.id });
  await rpc(owner, "cancel_order", { p_order_id: two.id, p_reason: "Guest left" });
  const three = await openOrder(cashier);
  await addItems(cashier, three.id, [{ product_id: chai, quantity: 1 }]);
  await rpc(cashier, "cancel_order", { p_order_id: three.id, p_reason: "Wrong order" });

  // 4 + 5. Two tables joined: 5 is merged into 4 (a merge is not a cancellation). 4 stays open.
  orderFour = await openOrder(captain, { order_type: "dine_in", channel: "captain", guests: 2 });
  const five = await openOrder(captain, { order_type: "dine_in", channel: "captain", guests: 1 });
  await addItems(captain, orderFour.id, [{ product_id: chai, quantity: 1 }]);
  await addItems(captain, five.id, [{ product_id: chai, quantity: 1 }]);
  await rpc(captain, "send_kot", { p_order_id: orderFour.id });
  await rpc(captain, "send_kot", { p_order_id: five.id });
  await rpc(captain, "merge_orders", { p_from_order_id: five.id, p_into_order_id: orderFour.id });

  // 6. Counter takeaway, paid and settled: ₹120 cash.
  const six = await openOrder(cashier);
  await addItems(cashier, six.id, [{ product_id: chai, quantity: 4 }]);
  await rpc(cashier, "send_kot", { p_order_id: six.id });
  const key = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: six.id, p_bill_no: 1 });
  const sixBill = await postBill(cashier, [chaiLine(4)], { clientUuid: key });
  await rpc(cashier, "link_order_bill", { p_order_id: six.id, p_bill_no: 1, p_invoice_id: sixBill.id });

  // 7. A QR order turned down by Priya.
  const seven = randomUUID();
  await db.query(
    `insert into public.orders (id, business_id, outlet_id, order_no, order_type, channel, status, client_uuid)
     values ($1, $2, $3, public.next_restaurant_number($3, 'order'), 'takeaway', 'qr', 'pending', $4)`,
    [seven, biz.id, biz.outletId, randomUUID()],
  );
  await db.query(
    `insert into public.order_items (order_id, business_id, outlet_id, product_id, name, unit_price_paise, price_includes_tax,
                                     gst_rate, unit_code, quantity, status)
     values ($1, $2, $3, $4, 'Masala chai', 3000, true, 5, 'NOS', 2, 'pending')`,
    [seven, biz.id, biz.outletId, chai],
  );
  await rpc(cashier, "reject_order", { p_order_id: seven, p_reason: "Kitchen closed" });
});

// ── the summary ─────────────────────────────────────────────────────────────

describe("day_close_summary: the day's numbers", () => {
  it("counts posted bills, payments by mode, tabs and the cash expected in the drawer", async () => {
    const s = await summary();
    expect(s.version).toBe(1);
    expect(s.date).toBe(today);
    expect(s.outlet).toEqual({ id: biz.outletId, name: "Koramangala" });

    // A ₹300, B ₹450, C ₹150, D ₹130, E ₹50, tab ₹150, order 6 ₹120; the cancelled ₹30 bill is left out.
    expect(s.sales).toMatchObject({ bill_count: 7, total_paise: 135000, average_paise: 19286, discount_paise: 3000, due_paise: 5000 });
    expect(s.cancelled_bills).toEqual({ count: 1, total_paise: 3000 });

    expect(s.payments.modes).toEqual([
      { mode: "cash", bills_paise: 52000, collections_paise: 10000, advances_paise: 0, total_paise: 62000, count: 5 },
      { mode: "upi", bills_paise: 58000, collections_paise: 0, advances_paise: 0, total_paise: 58000, count: 2 },
      { mode: "card", bills_paise: 10000, collections_paise: 0, advances_paise: 0, total_paise: 10000, count: 1 },
    ]);
    expect(s.payments).toMatchObject({ received_paise: 130000, bills_paise: 120000, collections_paise: 10000 });
    expect(s.tabs).toEqual({ count: 1, total_paise: 15000 });

    const refund = (await db.query<{ r: string }>(`select sum(refund_paise)::text as r from public.credit_notes where invoice_id = $1`, [billA])).rows[0];
    expect(Number(refund.r)).toBe(3000);
    expect(s.cash).toEqual({
      bills_paise: 52000, collections_paise: 10000, advances_paise: 0, tips_paise: 0, received_paise: 62000, refunds_paise: 3000, expected_paise: 59000,
    });
  });

  it("attributes discounts, item voids and free dishes to the staff member", async () => {
    const s = await summary();
    expect(s.discounts.count).toBe(2);
    expect(s.discounts.amount_paise).toBe(3000);
    expect(s.discounts.by_staff).toEqual([
      { user_id: manager, name: "Ravi", count: 1, amount_paise: 2000 },
      { user_id: owner, name: "Asha", count: 1, amount_paise: 1000 },
    ]);

    // Only the sandwich voided after its KOT: not the items of cancelled or rejected orders.
    expect(s.voids.count).toBe(1);
    expect(s.voids.amount_paise).toBe(15000);
    expect(s.voids.by_staff).toEqual([{ user_id: manager, name: "Ravi", count: 1, amount_paise: 15000 }]);
    expect(s.voids.items).toHaveLength(1);
    expect(s.voids.items[0]).toMatchObject({
      name: "Chicken sandwich", food_type: "non_veg", quantity: 1, amount_paise: 15000, reason: "Guest changed mind",
      by_name: "Ravi", order_no: orderOne.order_no,
    });

    expect(s.comps.count).toBe(1);
    expect(s.comps.amount_paise).toBe(6000);
    expect(s.comps.by_staff).toEqual([{ user_id: owner, name: "Asha", count: 1, amount_paise: 6000 }]);
    expect(s.comps.items[0]).toMatchObject({ name: "Masala chai", food_type: "veg", quantity: 2, reason: "Regular guest", by_name: "Asha" });
    expect(s.comps.items[0].happened_at).toBeTruthy();
  });

  it("reports orders by type and channel, cancelled orders (not merges) and orders still running", async () => {
    const s = await summary();
    // Orders 1, 4 and 6; 2, 3, 5 (merged) and 7 (rejected) are cancelled.
    expect(s.orders.count).toBe(3);
    expect(s.orders.guests).toBe(6);
    expect(s.orders.by_type).toEqual([
      { order_type: "dine_in", count: 2, sales_paise: 0 },
      { order_type: "takeaway", count: 1, sales_paise: 12000 },
    ]);
    expect(s.orders.by_channel).toEqual([
      { channel: "captain", count: 2 },
      { channel: "counter", count: 1 },
    ]);

    expect(s.orders.cancelled.count).toBe(3);
    expect(s.orders.cancelled.after_kot).toBe(1);
    const byReason = Object.fromEntries((s.orders.cancelled.list as Row[]).map((o) => [o.reason, o]));
    expect(Object.keys(byReason).sort()).toEqual(["Guest left", "Kitchen closed", "Wrong order"]);
    expect(byReason["Guest left"]).toMatchObject({ by_name: "Asha", items_sent: 1, sent_amount_paise: 3000, rejected: false });
    expect(byReason["Wrong order"]).toMatchObject({ by_name: "Priya", items_sent: 0, sent_amount_paise: 0, rejected: false });
    expect(byReason["Kitchen closed"]).toMatchObject({ by_name: "Priya", channel: "qr", rejected: true });

    expect(s.orders.running).toMatchObject({ count: 2, pending: 0, open: 2, billed: 0, amount_paise: 6000 });
    expect((s.orders.running.list as Row[]).map((o) => o.id)).toEqual([orderOne.id, orderFour.id]);

    expect(s.top_dishes).toEqual([
      { product_id: chai, name: "Masala chai", food_type: "veg", quantity: 21, total_paise: 62000 },
      { product_id: sandwich, name: "Chicken sandwich", food_type: "non_veg", quantity: 5, total_paise: 73000 },
    ]);
  });

  it("is empty for a quiet day and refuses a day that has not started", async () => {
    const s = await summary(owner, biz.outletId, yesterday);
    expect(s.sales).toMatchObject({ bill_count: 0, total_paise: 0, average_paise: 0 });
    expect(s.payments.modes).toEqual([]);
    expect(s.cash.expected_paise).toBe(0);
    expect(s.voids).toMatchObject({ count: 0, amount_paise: 0, by_staff: [], items: [] });
    expect(s.top_dishes).toEqual([]);
    // Orders still running are shown on every day they were open.
    expect(s.orders.running.count).toBe(0);

    expect((await summary(owner, biz.outletId, null)).date).toBe(today);
    const tomorrow = (await db.query<{ d: string }>(`select (public.ist_today() + 1)::text as d`)).rows[0].d;
    await expectHint(summary(owner, biz.outletId, tomorrow), "invalid");
  });

  it("is for people who close the day or read reports, at outlets they work at", async () => {
    await expectError(summary(captain), /not allowed/i);
    await expectError(summary(kitchen), /not allowed/i);
    await expectError(summary(outsider), /not allowed/i);
    expect((await summary(reporter)).sales.bill_count).toBe(7);
    expect((await summary(cashier)).sales.bill_count).toBe(7);
    // A cashier who works only at the second outlet.
    await expectError(summary(cashierOut2), /not allowed/i);
    expect((await summary(cashierOut2, outlet2)).sales.bill_count).toBe(0);
    await expectError(summary(owner, randomUUID()), /not allowed/i);
    await expectError(asAnon(db, (s) => s.rpc("day_close_summary", { p_outlet_id: biz.outletId, p_date: today })), /permission denied/);
  });

  it("keeps the internal helpers away from signed-in users", async () => {
    for (const fn of [
      "public.day_close_build_summary(uuid, date)",
      "public.day_close_send_report(uuid, date, jsonb, uuid, uuid)",
      "public.day_close_report(text, jsonb, public.day_closes)",
      "public.queue_auto_night_reports(date)",
      "public.day_close_inr(bigint)",
      "public.day_close_person(uuid)",
      "public.day_close_item_value(numeric, bigint, jsonb)",
    ]) {
      const r = await db.query<{ auth: boolean; anon: boolean }>(
        `select has_function_privilege('authenticated', '${fn}', 'execute') as auth, has_function_privilege('anon', '${fn}', 'execute') as anon`,
      );
      expect(r.rows[0], fn).toEqual({ auth: false, anon: false });
    }
    await expectError(rpc(owner, "day_close_build_summary", { p_outlet_id: biz.outletId, p_date: today }), /permission denied/);
    await expectError(rpc(owner, "queue_auto_night_reports", { p_date: today }), /permission denied/);
  });

  it("writes money the Indian way in messages", async () => {
    const r = await db.query<{ v: string[] }>(
      `select array[public.day_close_inr(0), public.day_close_inr(100), public.day_close_inr(4218000),
                    public.day_close_inr(12345678950), public.day_close_inr(-5000), public.day_close_inr(99999)] as v`,
    );
    expect(r.rows[0].v).toEqual(["₹0", "₹1", "₹42,180", "₹12,34,56,789.50", "-₹50", "₹999.99"]);
  });
});

// ── the automatic night report ──────────────────────────────────────────────

describe("queue_auto_night_reports", () => {
  it("queues a report for a restaurant that billed today and was not closed, once", async () => {
    const queued = await asService(db, (s) => s.rpc<number>("queue_auto_night_reports", { p_date: null }));
    expect(queued).toBe(2); // email + WhatsApp for Koramangala only (no sales anywhere else)
    const auto = await jobs(`dedupe_key like '%:auto'`);
    expect(auto.map((j) => [j.channel, j.recipient, j.dedupe_key, j.related_table, j.related_id])).toEqual([
      ["email", "owner@brewbun.in", `night_report:${biz.outletId}:${today}:email:auto`, "outlets", biz.outletId],
      ["whatsapp", "+919876543210", `night_report:${biz.outletId}:${today}:whatsapp:auto`, "outlets", biz.outletId],
    ]);
    expect(auto[0].payload).toMatchObject({ kind: "night_report", consent: "none", customer_id: null });
    expect(auto[0].payload.text).toContain("Cash drawer: not counted yet, expected ₹590");
    expect(auto[0].payload.text).toContain("The day has not been closed yet.");
    expect(auto[0].created_by).toBeNull();

    expect(await asService(db, (s) => s.rpc<number>("queue_auto_night_reports", { p_date: null }))).toBe(0);
    expect(await jobs(`dedupe_key like '%:auto'`)).toHaveLength(2);
  });
});

// ── closing the day ─────────────────────────────────────────────────────────

describe("close_day", () => {
  let closeId: string;

  it("is refused to captains, the kitchen, report readers and other outlets", async () => {
    await expectError(closeDay(captain, 1000), /not allowed/i);
    await expectError(closeDay(kitchen, 1000), /not allowed/i);
    await expectError(closeDay(reporter, 1000), /not allowed/i);
    await expectError(closeDay(outsider, 1000), /not allowed/i);
    await expectError(closeDay(cashierOut2, 1000), /not allowed/i);
    await expectError(asAnon(db, (s) => s.rpc("close_day", {
      p_outlet_id: biz.outletId, p_date: today, p_counted_cash_paise: 0, p_note: null,
    })), /permission denied/);
    const tomorrow = (await db.query<{ d: string }>(`select (public.ist_today() + 1)::text as d`)).rows[0].d;
    await expectHint(closeDay(cashier, 1000, { date: tomorrow }), "invalid");
    await expectHint(closeDay(cashier, -1), "invalid");
    await expectHint(closeDay(cashier, null), "invalid");
    await expectHint(closeDay(cashier, 1000, { note: "x".repeat(501) }), "invalid");
    expect((await db.query(`select 1 from public.day_closes`)).rows).toHaveLength(0);
  });

  it("stores the cash count with a snapshot of the day, audits it and queues the night report", async () => {
    closeId = await closeDay(cashier, 58000, { note: "  Card machine was down\nfor an hour " });
    const row = (await db.query<Row>(`select * from public.day_closes where id = $1`, [closeId])).rows[0];
    expect(row).toMatchObject({
      business_id: biz.id, outlet_id: biz.outletId, closed_by: cashier, note: "Card machine was down\nfor an hour",
    });
    expect(Number(row.expected_cash_paise)).toBe(59000);
    expect(Number(row.counted_cash_paise)).toBe(58000);
    expect(Number(row.difference_paise)).toBe(-1000);
    expect(row.summary.sales.bill_count).toBe(7);
    expect(row.summary.voids.count).toBe(1);

    const audit = (await db.query<Row>(`select * from public.audit_log where action = 'day.closed' and entity_id = $1`, [closeId])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ business_id: biz.id, actor_id: cashier, entity: "day_closes" });
    expect(audit[0].after).toMatchObject({ outlet_id: biz.outletId, close_date: today, expected_cash_paise: 59000,
      counted_cash_paise: 58000, difference_paise: -1000, bill_count: 7, sales_paise: 135000 });

    const sent = await jobs(`related_table = 'day_closes'`);
    expect(sent.map((j) => [j.channel, j.recipient, j.dedupe_key, j.related_id, j.created_by])).toEqual([
      ["email", "owner@brewbun.in", `night_report:${biz.outletId}:${today}:email`, closeId, cashier],
      ["whatsapp", "+919876543210", `night_report:${biz.outletId}:${today}:whatsapp`, closeId, cashier],
    ]);
    const p = sent[1].payload;
    expect(p).toMatchObject({ kind: "night_report", consent: "none", customer_id: null, business_name: "Brew & Bun", html: null });
    expect(p.subject).toMatch(/^Night report · Koramangala · \d+ \w+: ₹1,350 from 7 bills$/);
    expect(p.meta_template.name_env).toBe("META_WA_NIGHT_REPORT_TEMPLATE_NAME");
    expect(p.meta_template.params).toHaveLength(11);
    expect(p.meta_template.params.slice(2, 11)).toEqual([
      "₹1,350", "7", "₹620", "₹580", "₹100",
      "short by ₹10 (counted ₹580, expected ₹590)",
      "1 item, ₹150 (Ravi 1)",
      "₹30 on 2 bills (Ravi ₹20, Asha ₹10)",
      "1 dish, ₹60 (Asha 1)",
    ]);
    expect(p.meta_template.params[0]).toBe("Brew & Bun – Koramangala");

    const text: string = p.text;
    for (const line of [
      "*Night report · Koramangala*",
      "Sales: *₹1,350* from 7 bills (avg ₹192.86)",
      "Cash ₹620 · UPI ₹580 · Card ₹100",
      "Tabs given: ₹150 on 1 bill",
      "Cash drawer: short by ₹10 (counted ₹580, expected ₹590)",
      "Cancelled after KOT: 1 item, ₹150 (Ravi 1)",
      "Discounts: ₹30 on 2 bills (Ravi ₹20, Asha ₹10)",
      "Free dishes: 1 dish, ₹60 (Asha 1)",
      "Bills cancelled: 1, ₹30",
      "Still open: 2 orders, ₹60 not billed",
      "Top: Masala chai 21, Chicken sandwich 5",
      "Note: Card machine was down for an hour",
    ]) {
      expect(text.split("\n"), line).toContain(line);
    }
    expect(text).toMatch(/^Orders cancelled: 3, 1 after KOT \((Asha, Priya|Priya, Asha)\)$/m);
    expect(text).toMatch(/^Closed by Priya at \d{1,2}:\d{2} (am|pm)\.$/m);
    expect(text.length).toBeLessThan(1500);
    expect(sent[0].payload.text).toBe(text);
  });

  it("happens once per outlet and day; the message jobs are queued once", async () => {
    await expectHint(closeDay(owner, 59000), "already_closed");
    await expectHint(closeDay(cashier, 58000), "already_closed");
    expect((await db.query(`select 1 from public.day_closes where outlet_id = $1`, [biz.outletId])).rows).toHaveLength(1);
    expect(await jobs(`related_table = 'day_closes'`)).toHaveLength(2);

    // The same keys again (a retry) queue nothing.
    const again = await asService(db, (s) => s.rpc<number>("day_close_send_report", {
      p_outlet_id: biz.outletId, p_date: today, p_summary: JSON.stringify({ date: today }), p_close_id: closeId, p_actor: cashier,
    }));
    expect(again).toBe(0);
    expect(await jobs()).toHaveLength(4);
  });

  it("keeps the snapshot when bills come in after closing (they go to the next business day)", async () => {
    await postBill(cashier, [chaiLine(1)]);
    // Wave 2 (D24): a bill made after Day close belongs to the next business day, never the closed one.
    expect((await summary()).sales.bill_count).toBe(7);
    const next = await summary(owner, biz.outletId, null);
    expect(next.date).not.toBe(today);
    expect(next.sales.bill_count).toBe(1);
    const row = (await db.query<Row>(`select summary from public.day_closes where id = $1`, [closeId])).rows[0];
    expect(row.summary.sales.bill_count).toBe(7);
  });

  it("can be read by day closers and report readers at their outlets, and never written directly", async () => {
    const visible = (user: string) =>
      asUser(db, user, (s) => s.query<{ id: string }>(`select id from public.day_closes`)).then((r) => r.map((x) => x.id));
    expect(await visible(owner)).toEqual([closeId]);
    expect(await visible(cashier)).toEqual([closeId]);
    expect(await visible(reporter)).toEqual([closeId]);
    expect(await visible(captain)).toEqual([]);
    expect(await visible(kitchen)).toEqual([]);
    expect(await visible(cashierOut2)).toEqual([]);
    expect(await visible(outsider)).toEqual([]);
    await expectError(asAnon(db, (s) => s.query(`select * from public.day_closes`)), /permission denied/);

    await expectError(
      asUser(db, owner, (s) => s.query(
        `insert into public.day_closes (business_id, outlet_id, close_date, expected_cash_paise, counted_cash_paise, difference_paise, summary)
         values ($1, $2, $3, 0, 0, 0, '{}')`, [biz.id, outlet2, today])),
      /permission denied/,
    );
    await expectError(asUser(db, owner, (s) => s.query(`update public.day_closes set counted_cash_paise = 59000`)), /permission denied/);
    await expectError(asUser(db, owner, (s) => s.query(`delete from public.day_closes`)), /permission denied/);
    await expectError(asUser(db, owner, (s) => s.query(`truncate public.day_closes`)), /permission denied/);

    // Not even the server may change or delete a closed day.
    await expectError(
      db.query(`update public.day_closes set counted_cash_paise = 59000, difference_paise = 0 where id = $1`, [closeId]),
      /cannot be changed/,
    );
    await expectError(db.query(`delete from public.day_closes where id = $1`, [closeId]), /cannot be deleted/);
    // …except clearing the person when their account is deleted.
    await db.query(`update public.day_closes set closed_by = null where id = $1`, [closeId]);
  });

  it("sends only to the channels that are switched on and set up", async () => {
    // Email off: yesterday's close (a quiet day) goes on WhatsApp only.
    await db.query(`update public.businesses set notify_email_enabled = false where id = $1`, [biz.id]);
    const y = await closeDay(owner, 0, { date: yesterday });
    let sent = await jobs(`related_id = $2`, [y]);
    expect(sent.map((j) => [j.channel, j.dedupe_key])).toEqual([["whatsapp", `night_report:${biz.outletId}:${yesterday}:whatsapp`]]);
    expect(sent[0].payload.text).toContain("No bills.");
    expect(sent[0].payload.text).toContain("Cash drawer: matches, ₹0");
    await db.query(`update public.businesses set notify_email_enabled = true where id = $1`, [biz.id]);

    // A landline is not a WhatsApp number: the second outlet's close goes by email only.
    await db.query(`update public.businesses set phone = '022 2345 6789' where id = $1`, [biz.id]);
    const two = await closeDay(cashierOut2, 25000, { outletId: outlet2 });
    sent = await jobs(`related_id = $2`, [two]);
    expect(sent.map((j) => [j.channel, j.recipient])).toEqual([["email", "owner@brewbun.in"]]);
    expect(sent[0].payload.text).toContain("Cash drawer: over by ₹250 (counted ₹250, expected ₹0)");
    const row = (await db.query<Row>(`select * from public.day_closes where id = $1`, [two])).rows[0];
    expect(row.outlet_id).toBe(outlet2);
    expect(Number(row.difference_paise)).toBe(25000);
    // The outlet-limited cashier sees that close, and only that one.
    expect(await asUser(db, cashierOut2, (s) => s.query<{ id: string }>(`select id from public.day_closes`)).then((r) => r.map((x) => x.id)))
      .toEqual([two]);
  });
});

// ── voids that look like an order cancellation ──────────────────────────────

describe("item voids cannot hide behind an order-cancel reason", () => {
  it("counts a single item voided with a reason that starts with 'Order cancelled:', and never counts an item twice", async () => {
    const at2 = (over: Record<string, unknown> = {}) => openOrder(owner, { outlet_id: outlet2, ...over });

    // A running order: one chai voided after the KOT with a typed reason that mimics a whole-order cancel.
    const a = await at2();
    const aItems = await addItems(owner, a.id, [{ product_id: chai, quantity: 1 }, { product_id: sandwich, quantity: 1 }]);
    await rpc(owner, "send_kot", { p_order_id: a.id });
    await rpc(owner, "void_order_item", { p_item_id: aItems.item_ids[0], p_reason: "Order cancelled: by mistake" });

    // An order whose sandwich is voided on its own, then the whole order cancelled.
    const b = await at2();
    const bItems = await addItems(owner, b.id, [{ product_id: chai, quantity: 1 }, { product_id: sandwich, quantity: 1 }]);
    await rpc(owner, "send_kot", { p_order_id: b.id });
    await rpc(owner, "void_order_item", { p_item_id: bItems.item_ids[1], p_reason: "Burnt" });
    await rpc(owner, "cancel_order", { p_order_id: b.id, p_reason: "Guest left" });

    // outlet2 was closed today above, so these orders are in its next business day.
    const s = await summary(owner, outlet2, null);
    expect(s.voids.count).toBe(2);
    expect(s.voids.amount_paise).toBe(3000 + 15000);
    expect((s.voids.items as Row[]).map((i) => i.reason).sort()).toEqual(["Burnt", "Order cancelled: by mistake"]);
    expect(s.orders.cancelled).toMatchObject({ count: 1, after_kot: 1 });
    // Only the chai the kitchen still had when the order was cancelled; the sandwich is under voids.
    expect(s.orders.cancelled.list[0]).toMatchObject({ order_no: b.order_no, items_sent: 1, sent_amount_paise: 3000 });
  });
});
