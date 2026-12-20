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
  createProduct,
  createUser,
  expectError,
  makeRestaurant,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, manager: string, cashier: string, captain: string, canceller: string, outsider: string;
let shopOwner: string, shopCashier: string;
let biz: TestBusiness, other: TestBusiness, shop: TestBusiness;
let shirt: string, chai: string, biryani: string;
let shopTee: string, shopSweet: string;
let today: string;

const HASH = "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef";

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
function service<T = any>(fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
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

/** What the app server does after checking the PIN hash: record the attempt (and the approval). */
function grant(actor: string, b: TestBusiness, approver: string, kind: string, pinOk: boolean, extra: Record<string, unknown> = {}) {
  return service<Row>("grant_manager_approval", {
    p_actor: actor,
    p: JSON.stringify({ business_id: b.id, outlet_id: b.outletId, approver_id: approver, kind, ...extra }),
    p_pin_ok: pinOk,
  });
}

function payload(b: TestBusiness, lines: PayloadLine[], opts: { billDiscountPaise?: number; clientUuid?: string; payments?: Array<{ mode: string; amount_paise: number }> } = {}) {
  return buildInvoicePayload({
    businessId: b.id,
    outletId: b.outletId,
    lines,
    billDiscountPaise: opts.billDiscountPaise,
    clientUuid: opts.clientUuid,
    payments: opts.payments,
  });
}

async function post(actor: string, b: TestBusiness, lines: PayloadLine[], opts: Parameters<typeof payload>[2] = {}) {
  const p = payload(b, lines, opts);
  const r = await service<Row>("post_sales_invoice", { p_actor: actor, p: JSON.stringify(p) });
  return { id: r.invoice_id as string, total: p.total_paise, number: r.invoice_number as string };
}

const shirtLine = (quantity: number): PayloadLine => ({ productId: shirt, unitPricePaise: 1000_00, gstRate: 5, quantity, hsnCode: "6105" });

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@controls.test", "Suresh Owner");
  manager = await createUser(db, "manager@controls.test", "Suresh Manager");
  cashier = await createUser(db, "cashier@controls.test", "Pooja");
  captain = await createUser(db, "captain@controls.test", "Imran");
  canceller = await createUser(db, "canceller@controls.test", "Custom");
  outsider = await createUser(db, "outsider@controls.test");
  shopOwner = await createUser(db, "shopowner@controls.test", "Kanpur Owner");
  shopCashier = await createUser(db, "shopcashier@controls.test", "Ravi");

  biz = await createBusiness(db, owner);
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });
  shop = await createBusiness(db, shopOwner, { name: "Kanpur Sweets", prefix: "K" });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, captain, "captain");
  await addMember(db, shop, shopCashier, "cashier");

  // A custom role that may cancel bills but not approve (for the closed-day lock).
  const role = (await db.query<{ id: string }>(
    `insert into public.roles (business_id, name, max_discount_percent) values ($1, 'Supervisor', 0) returning id`, [biz.id])).rows[0].id;
  await db.query(`insert into public.role_permissions (role_id, permission) values ($1, 'sales.create'), ($1, 'sales.cancel'), ($1, 'sales.view_all')`, [role]);
  await addMember(db, biz, canceller, role);

  await makeRestaurant(db, biz);
  shirt = await createProduct(db, biz, { name: "Shirt", gst_rate: 5, sale_price_paise: 1000_00, opening: 100 });
  chai = await createDish(db, biz, { name: "Masala chai", sale_price_paise: 30_00 });
  biryani = await createDish(db, biz, { name: "Veg biryani", sale_price_paise: 300_00 });
  shopTee = await createProduct(db, shop, { name: "Ladoo box", gst_rate: 5, sale_price_paise: 590_00, track_inventory: false });
  shopSweet = await createProduct(db, shop, { name: "Barfi", gst_rate: 5, sale_price_paise: 320_00, track_inventory: false });

  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
});

describe("permission and PINs", () => {
  it("gives approvals.grant to owners and managers only", async () => {
    const rows = await db.query<{ system_key: string }>(
      `select r.system_key from public.role_permissions rp join public.roles r on r.id = rp.role_id
       where rp.permission = 'approvals.grant' and r.business_id = $1 order by 1`, [biz.id]);
    expect(rows.rows.map((r) => r.system_key)).toEqual(["manager", "owner"]);
  });

  it("lets an approver set their own PIN and the owner set a manager's; never a cashier's", async () => {
    await service("set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: owner, p_pin_hash: HASH });
    await service("set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: manager, p_pin_hash: HASH });
    await expectHint(service("set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: cashier, p_pin_hash: HASH }), "not_approver");
    await expectError(service("set_staff_pin", { p_actor: cashier, p_business_id: biz.id, p_user_id: manager, p_pin_hash: HASH }), /Not allowed/);
    await expectError(service("set_staff_pin", { p_actor: outsider, p_business_id: biz.id, p_user_id: outsider, p_pin_hash: HASH }), /Not allowed/);
    await service("set_staff_pin", { p_actor: shopOwner, p_business_id: shop.id, p_user_id: shopOwner, p_pin_hash: HASH });
  });

  it("keeps PIN hashes away from every signed-in user, and only the server may grant", async () => {
    await expectError(asUser(db, owner, (s) => s.query(`select * from public.staff_pins`)), /permission denied/);
    await expectError(rpc(owner, "grant_manager_approval", { p_actor: owner, p: "{}", p_pin_ok: true }), /permission denied/);
    await expectError(rpc(owner, "set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: owner, p_pin_hash: HASH }), /permission denied/);
    await expectError(asAnon(db, (s) => s.query(`select * from public.manager_approvals`)), /permission denied/);
  });

  it("lists the people who can approve at the outlet, with whether they have a PIN", async () => {
    const list = await rpc<Row[]>(cashier, "approvers_for", { p_outlet_id: biz.outletId, p_kind: "discount", p_percent: 15 });
    const byName = Object.fromEntries(list.map((p) => [p.name, p]));
    expect(Object.keys(byName).sort()).toEqual(["Suresh Manager", "Suresh Owner"]);
    expect(byName["Suresh Owner"].has_pin).toBe(true);
    expect(byName["Suresh Manager"].can).toBe(true); // the manager's own limit is 25%
  });
});

describe("PIN attempts", () => {
  it("counts wrong PINs, locks after five for 15 minutes, and refuses the right PIN while locked", async () => {
    for (let i = 1; i <= 4; i++) {
      const r = await grant(cashier, biz, manager, "reprint", false);
      expect(r).toMatchObject({ ok: false, error: "wrong_pin", attempts_left: 5 - i });
    }
    const locked = await grant(cashier, biz, manager, "reprint", false);
    expect(locked).toMatchObject({ ok: false, error: "locked" });
    expect((await grant(cashier, biz, manager, "reprint", true))).toMatchObject({ ok: false, error: "locked" });
    // The owner clears the lock by setting the PIN again.
    await service("set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: manager, p_pin_hash: HASH });
    const audit = await db.query<{ n: number }>(`select count(*)::int as n from public.audit_log where business_id = $1 and action = 'approval.pin_locked'`, [biz.id]);
    expect(audit.rows[0].n).toBe(1);
  });

  it("refuses an approver who cannot approve it, has no PIN, or is the person asking", async () => {
    expect(await grant(cashier, biz, cashier, "reprint", true)).toMatchObject({ ok: false, error: "not_allowed" });
    expect(await grant(cashier, biz, captain, "reprint", true)).toMatchObject({ ok: false, error: "not_allowed" });
    // The manager's own limit is 25%: they cannot approve 40%.
    expect(await grant(cashier, biz, manager, "discount", true, { percent: 40, document_type: "cart", document_ref: randomUUID() }))
      .toMatchObject({ ok: false, error: "not_allowed" });
    expect(await grant(outsider, biz, owner, "reprint", true).catch((e: Error) => e.message)).toMatch(/Not allowed/);
  });
});

describe("discount above the limit (C10, C23)", () => {
  it("lets a cashier post a 15% POS discount once the manager approves that cart", async () => {
    const client = randomUUID();
    const p = payload(biz, [shirtLine(2)], { billDiscountPaise: 300_00, clientUuid: client }); // 15% of ₹2,000
    await expectHint(service("post_sales_invoice", { p_actor: cashier, p: JSON.stringify(p) }), "discount_over_limit");

    const approval = await grant(cashier, biz, manager, "discount", true, { percent: 15, document_type: "cart", document_ref: client, reason: "Friend" });
    expect(approval).toMatchObject({ ok: true, approver_name: "Suresh Manager" });
    const r = await service<Row>("post_sales_invoice_approved", { p_actor: cashier, p: JSON.stringify(p), p_approval_id: approval.approval_id });
    expect(r.duplicate).toBe(false);
    // A retry of the same bill is fine; the approval does not work for another bill.
    const again = await service<Row>("post_sales_invoice_approved", { p_actor: cashier, p: JSON.stringify(p), p_approval_id: approval.approval_id });
    expect(again.duplicate).toBe(true);
    const p2 = payload(biz, [shirtLine(2)], { billDiscountPaise: 300_00 });
    await expectHint(service("post_sales_invoice_approved", { p_actor: cashier, p: JSON.stringify(p2), p_approval_id: approval.approval_id }), "approval_invalid");

    const row = await db.query<Row>(`select requested_by, approved_by, percent, used_document_id from public.manager_approvals where id = $1`, [approval.approval_id]);
    expect(row.rows[0]).toMatchObject({ requested_by: cashier, approved_by: manager, percent: "15.00", used_document_id: r.invoice_id });
    // Outside the wrapper nothing changed: the cashier's limit is still 0.
    const limit = await rpc<string>(cashier, "max_discount_for", { p_user: cashier, p_business_id: biz.id }).catch(() => null);
    expect(limit === null || Number(limit) === 0).toBe(true);
  });

  it("does not allow more than the approved percent", async () => {
    const client = randomUUID();
    const approval = await grant(cashier, biz, manager, "discount", true, { percent: 10, document_type: "cart", document_ref: client });
    const p = payload(biz, [shirtLine(1)], { billDiscountPaise: 150_00, clientUuid: client }); // 15%
    await expectHint(service("post_sales_invoice_approved", { p_actor: cashier, p: JSON.stringify(p), p_approval_id: approval.approval_id }), "discount_over_limit");
  });

  it("puts an approved discount on a running order and lets any cashier settle its bills", async () => {
    const order = await rpc<Row>(cashier, "open_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "takeaway", channel: "counter" }),
    });
    await rpc(cashier, "add_order_items", { p_order_id: order.id, p_items: JSON.stringify([{ product_id: chai, quantity: 10 }]) });
    const discount = { discount: { kind: "percent", percent: 10 } };
    await expectError(rpc(cashier, "update_order", { p_order_id: order.id, p: JSON.stringify(discount) }), /Not allowed/);

    const approval = await grant(cashier, biz, owner, "discount", true, { percent: 10, document_type: "order", document_id: order.id });
    await rpc(cashier, "update_order_approved", { p_order_id: order.id, p: JSON.stringify(discount), p_approval_id: approval.approval_id });
    await expectHint(
      rpc(cashier, "update_order_approved", { p_order_id: order.id, p: JSON.stringify({ discount: { kind: "percent", percent: 20 } }), p_approval_id: approval.approval_id }),
      "approval_invalid",
    );
    const saved = await db.query<Row>(`select discount from public.orders where id = $1`, [order.id]);
    expect(saved.rows[0].discount).toEqual({ kind: "percent", percent: 10 });

    await rpc(cashier, "send_kot", { p_order_id: order.id });
    const key = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: order.id, p_bill_no: 1 });
    const p = payload(biz, [{ productId: chai, unitPricePaise: 30_00, gstRate: 5, quantity: 10, hsnCode: "996331" }], { billDiscountPaise: 30_00, clientUuid: key });
    await expectHint(service("post_sales_invoice", { p_actor: cashier, p: JSON.stringify(p) }), "discount_over_limit");
    const posted = await service<Row>("post_sales_invoice_approved", { p_actor: cashier, p: JSON.stringify(p), p_approval_id: approval.approval_id });
    expect(posted.invoice_id).toBeTruthy();
  });
});

describe("cancel a dish after the KOT (C09)", () => {
  it("needs the manager's PIN for a waiter, records both names, and works once", async () => {
    const order = await rpc<Row>(captain, "open_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "dine_in", channel: "captain", guests: 3 }),
    });
    const added = await rpc<Row>(captain, "add_order_items", { p_order_id: order.id, p_items: JSON.stringify([{ product_id: biryani, quantity: 1 }, { product_id: chai, quantity: 3 }]) });
    await rpc(captain, "send_kot", { p_order_id: order.id });
    const [biryaniItem, chaiItem] = added.item_ids as string[];
    await expectError(rpc(captain, "void_order_item", { p_item_id: biryaniItem, p_reason: "Guest changed mind" }), /Not allowed/);

    const approval = await grant(captain, biz, manager, "void_item", true, { document_type: "order_item", document_id: biryaniItem, amount_paise: 300_00, reason: "Guest changed mind" });
    await rpc(captain, "void_order_item_approved", { p_item_id: biryaniItem, p_reason: "Guest changed mind", p_approval_id: approval.approval_id });
    const item = await db.query<Row>(`select status, voided_by from public.order_items where id = $1`, [biryaniItem]);
    expect(item.rows[0]).toMatchObject({ status: "void", voided_by: captain });
    // Not for another dish, and not twice.
    await expectHint(rpc(captain, "void_order_item_approved", { p_item_id: chaiItem, p_reason: "x reason", p_approval_id: approval.approval_id }), "approval_invalid");
    // After the wrapper, the waiter still cannot void on their own.
    await expectError(rpc(captain, "void_order_item", { p_item_id: chaiItem, p_reason: "Wrong item" }), /Not allowed/);
  });
});

describe("bill cancel, reprints and the closed-day lock (C23)", () => {
  let bill: { id: string; number: string };

  it("lets a cashier cancel a bill only with an approval", async () => {
    bill = await post(cashier, biz, [shirtLine(1)]);
    await expectError(rpc(cashier, "cancel_sales_invoice", { p_invoice_id: bill.id, p_reason: "Customer left" }), /not allowed/i);
    const approval = await grant(cashier, biz, manager, "cancel_bill", true, { document_type: "bill", document_id: bill.id, reason: "Customer left" });
    expect(approval.ok).toBe(true);
    await rpc(cashier, "cancel_sales_invoice_approved", { p_invoice_id: bill.id, p_reason: "Customer left", p_approval_id: approval.approval_id });
    const row = await db.query<Row>(`select status, cancelled_by from public.sales_invoices where id = $1`, [bill.id]);
    expect(row.rows[0]).toMatchObject({ status: "cancelled", cancelled_by: cashier });
    const label = await db.query<Row>(`select document_label from public.manager_approvals where id = $1`, [approval.approval_id]);
    expect(label.rows[0].document_label).toBe(bill.number);
  });

  it("logs prints: the first is the original, one reprint is free, the next needs a PIN", async () => {
    const b = await post(cashier, biz, [shirtLine(1)]);
    expect(await rpc<Row>(cashier, "log_bill_print", { p_invoice_id: b.id, p_format: "thermal_80" })).toMatchObject({ allowed: true, reprint: false, print_no: 1 });
    expect(await rpc<Row>(cashier, "log_bill_print", { p_invoice_id: b.id, p_format: "thermal_80" })).toMatchObject({ allowed: true, reprint: true, reprint_no: 1 });
    const blocked = await rpc<Row>(cashier, "log_bill_print", { p_invoice_id: b.id, p_format: "thermal_80" });
    expect(blocked).toMatchObject({ allowed: false, needs_approval: true, reprint_no: 2 });
    const approval = await grant(cashier, biz, manager, "reprint", true, { document_type: "bill", document_id: b.id });
    expect(await rpc<Row>(cashier, "log_bill_print", { p_invoice_id: b.id, p_format: "thermal_80", p_approval_id: approval.approval_id }))
      .toMatchObject({ allowed: true, print_no: 3 });
    await expectHint(rpc(cashier, "log_bill_print", { p_invoice_id: b.id, p_format: "thermal_80", p_approval_id: approval.approval_id }), "approval_used");
    // The owner can approve, so no PIN for them.
    expect(await rpc<Row>(owner, "log_bill_print", { p_invoice_id: b.id, p_format: "a4" })).toMatchObject({ allowed: true, print_no: 4 });
    const prints = await asUser(db, cashier, (s) => s.query(`select print_no, printed_by, approval_id from public.bill_prints where invoice_id = $1 order by print_no`, [b.id]));
    // A cashier sees only their own prints (no sales.view_all, but day.close: sees all at the outlet).
    expect(prints.length).toBe(4);
    expect(prints[2].approval_id).toBe(approval.approval_id);
    // Another business sees nothing.
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.bill_prints`))).toHaveLength(0);
    await expectError(rpc(outsider, "log_bill_print", { p_invoice_id: b.id, p_format: null }), /Not allowed/);
  });
});

describe("C25: a day with a ₹340 shortfall", () => {
  let shiftId: string;
  let sweetBill: { id: string };

  it("opens a shift with a ₹2,000 float", async () => {
    shiftId = await rpc<string>(shopCashier, "open_cash_shift", { p_outlet_id: shop.outletId, p_float_paise: 2000_00, p_denominations: JSON.stringify({ "500": 4 }) });
    await expectHint(rpc(shopCashier, "open_cash_shift", { p_outlet_id: shop.outletId, p_float_paise: 0 }), "shift_open");
    await expectHint(rpc(shopCashier, "open_cash_shift", { p_outlet_id: shop.outletId, p_float_paise: 100_00, p_denominations: JSON.stringify({ "500": 1 }) }), "invalid");
  });

  it("works out expected cash from float, sales, paid-outs and the owner's pickup", async () => {
    await post(shopCashier, shop, [{ productId: shopTee, unitPricePaise: 590_00, gstRate: 5, quantity: 10, hsnCode: "1704" }]); // ₹5,900 cash
    sweetBill = await post(shopCashier, shop, [{ productId: shopSweet, unitPricePaise: 320_00, gstRate: 5, quantity: 1, hsnCode: "1704" }]); // ₹320 "cash"
    await post(shopCashier, shop, [{ productId: shopTee, unitPricePaise: 590_00, gstRate: 5, quantity: 1, hsnCode: "1704" }], { payments: [{ mode: "upi", amount_paise: 590_00 }] });

    await rpc(shopCashier, "record_cash_movement", { p_outlet_id: shop.outletId, p: JSON.stringify({ kind: "paid_out", amount_paise: 150_00, category: "Milk", note: "Milk vendor" }) });
    await expectHint(rpc(shopCashier, "record_cash_movement", { p_outlet_id: shop.outletId, p: JSON.stringify({ kind: "paid_out", amount_paise: 100 }) }), "invalid");

    // The owner takes ₹5,000: their PIN on the cashier's phone.
    await expectHint(rpc(shopCashier, "record_cash_movement", { p_outlet_id: shop.outletId, p: JSON.stringify({ kind: "pickup", amount_paise: 5000_00 }) }), "approval_invalid");
    const pickup = await grant(shopCashier, shop, shopOwner, "cash_pickup", true, { amount_paise: 5000_00 });
    await rpc(shopCashier, "record_cash_movement", { p_outlet_id: shop.outletId, p: JSON.stringify({ kind: "pickup", amount_paise: 5000_00, category: "Owner", approval_id: pickup.approval_id }) });
    const move = await db.query<Row>(`select taken_by, shift_id from public.cash_movements where approval_id = $1`, [pickup.approval_id]);
    expect(move.rows[0]).toMatchObject({ taken_by: shopOwner, shift_id: shiftId });

    const day = await rpc<Row>(shopOwner, "cash_drawer_day", { p_outlet_id: shop.outletId, p_date: today });
    // 2,000 + 5,900 + 320 − 150 − 5,000
    expect(Number(day.drawer.expected_paise)).toBe(3070_00);
    const parts = Object.fromEntries((day.drawer.components as Row[]).map((c) => [c.source, Number(c.amount_paise)]));
    expect(parts).toEqual({ cash_sale: 6220_00, paid_out: -150_00, pickup: -5000_00 });
    expect(day.float).toMatchObject({ source: "shift" });
    expect(Number(day.open_shift.drawer.expected_paise)).toBe(3070_00);
    expect(day.open_shift.sales.modes).toEqual([{ mode: "cash", amount_paise: 6220_00 }, { mode: "upi", amount_paise: 590_00 }]);
  });

  it("fixes a UPI payment recorded as cash, with the manager's approval and both modes in the audit", async () => {
    const payment = (await db.query<{ id: string }>(`select id from public.sales_payments where invoice_id = $1`, [sweetBill.id])).rows[0].id;
    await expectHint(rpc(shopCashier, "correct_payment_mode", { p_payment_id: payment, p: JSON.stringify({ to_mode: "upi", reason: "UPI app shows it" }) }), "approval_invalid");
    const approval = await grant(shopCashier, shop, shopOwner, "payment_mode", true, { document_type: "payment", document_id: payment, amount_paise: 320_00 });
    await rpc(shopCashier, "correct_payment_mode", { p_payment_id: payment, p: JSON.stringify({ to_mode: "upi", reason: "UPI app shows it", approval_id: approval.approval_id }) });
    await expectHint(rpc(shopOwner, "correct_payment_mode", { p_payment_id: payment, p: JSON.stringify({ to_mode: "card", reason: "again" }) }), "already_fixed");
    const audit = await db.query<Row>(`select before, after from public.audit_log where business_id = $1 and action = 'payment.mode_corrected'`, [shop.id]);
    expect(audit.rows[0].before.mode).toBe("cash");
    expect(audit.rows[0].after.mode).toBe("upi");
    const day = await rpc<Row>(shopOwner, "cash_drawer_day", { p_outlet_id: shop.outletId, p_date: today });
    expect(Number(day.drawer.expected_paise)).toBe(2750_00);
    expect(day.modes.modes).toEqual([{ mode: "cash", amount_paise: 5900_00 }, { mode: "upi", amount_paise: 910_00 }]);
  });

  it("needs a reason for the ₹340 difference, then closes the day with the shift, takes the Z snapshot and locks the day", async () => {
    const notes = { "500": 4, "200": 2, "10": 1 }; // ₹2,410
    const base = { counted_cash_paise: 2410_00, denominations: notes, expected_cash_paise: 2750_00, closing_float_paise: 2000_00 };
    await expectHint(rpc(shopCashier, "close_day_counted", { p_outlet_id: shop.outletId, p_date: today, p: JSON.stringify(base) }), "reason_needed");
    await expectHint(rpc(shopCashier, "close_day_counted", { p_outlet_id: shop.outletId, p_date: today, p: JSON.stringify({ ...base, counted_cash_paise: 2400_00, variance_reason: "x" }) }), "invalid");
    await expectHint(rpc(shopCashier, "close_day_counted", { p_outlet_id: shop.outletId, p_date: today, p: JSON.stringify({ ...base, expected_cash_paise: 3070_00, variance_reason: "x" }) }), "expected_changed");

    const id = await rpc<string>(shopCashier, "close_day_counted", {
      p_outlet_id: shop.outletId, p_date: today, p: JSON.stringify({ ...base, variance_reason: "₹150 not found, Ravi to explain" }),
    });
    const close = await db.query<Row>(`select * from public.day_closes where id = $1`, [id]);
    expect(Number(close.rows[0].expected_cash_paise)).toBe(2750_00);
    expect(Number(close.rows[0].difference_paise)).toBe(-340_00);
    expect(close.rows[0].denominations).toEqual(notes);
    expect(Number(close.rows[0].closing_float_paise)).toBe(2000_00);
    const z = close.rows[0].summary;
    expect(Number(z.cash.expected_paise)).toBe(2750_00);
    expect(z.z).toMatchObject({ difference_paise: -34000, taken_out_paise: 41000 });
    expect(z.shifts).toHaveLength(1);
    expect(z.exceptions.mode_fixes.count).toBe(1);

    const shift = await db.query<Row>(`select status, difference_paise from public.cash_shifts where id = $1`, [shiftId]);
    expect(shift.rows[0]).toMatchObject({ status: "closed" });
    expect(Number(shift.rows[0].difference_paise)).toBe(-340_00);

    // The owner hears about it.
    const jobs = await db.query<Row>(`select payload from public.notification_jobs where business_id = $1 and dedupe_key like 'exceptions:%'`, [shop.id]);
    for (const j of jobs.rows) expect(j.payload.text).toMatch(/short by ₹340/);

    // Locked: cash after the close goes to the next business day, never into the closed one (wave 2, D24).
    const late = await rpc<string>(shopCashier, "record_cash_movement", { p_outlet_id: shop.outletId, p: JSON.stringify({ kind: "paid_out", amount_paise: 100_00, category: "Tea" }) });
    const lateRow = await db.query<Row>(`select movement_date::text as d, (public.ist_today() + 1)::text as tomorrow from public.cash_movements where id = $1`, [late]);
    expect(lateRow.rows[0].d).toBe(lateRow.rows[0].tomorrow);
    await rpc(shopCashier, "void_cash_movement", { p_movement_id: late, p_reason: "Test entry" });
    await expectError(db.query(`update public.cash_shifts set variance_reason = 'edited' where id = $1`, [shiftId]), /cannot be changed/);
    await expectError(db.query(`delete from public.day_closes where id = $1`, [id]), /cannot be deleted/);
  });

  it("carries tomorrow's float from the closed day", async () => {
    const tomorrowFloat = await asService(db, (s) => s.one<Row>(`select public.drawer_day_float($1, public.ist_today() + 1) as f`, [shop.outletId]));
    expect(tomorrowFloat.f).toMatchObject({ source: "carried", float_paise: 200000 });
  });
});

describe("closed-day lock for bills", () => {
  it("refuses a cancel on a closed day without approval, except for people who can approve", async () => {
    const b1 = await post(cashier, biz, [shirtLine(1)]);
    const b2 = await post(cashier, biz, [shirtLine(1)]);
    const b3 = await post(cashier, biz, [shirtLine(1)]);
    await rpc<string>(owner, "close_day_counted", {
      p_outlet_id: biz.outletId, p_date: today,
      p: JSON.stringify({ counted_cash_paise: 0, variance_reason: "Test day, cash with the owner" }),
    });
    await expectHint(rpc(canceller, "cancel_sales_invoice", { p_invoice_id: b1.id, p_reason: "Wrong bill" }), "day_locked");
    const approval = await grant(canceller, biz, manager, "cancel_bill", true, { document_type: "bill", document_id: b1.id });
    await rpc(canceller, "cancel_sales_invoice_approved", { p_invoice_id: b1.id, p_reason: "Wrong bill", p_approval_id: approval.approval_id });
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: b2.id, p_reason: "Owner fixed it" });
    // A voided bill whose cash was taken shows up as a risk: cancelled after the close, so in the
    // next business day's exceptions (wave 2, D24).
    const day = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: today });
    expect(day.closed).toBe(true);
    const next = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    expect(next.date).not.toBe(today);
    expect(next.exceptions.bills_cancelled.cash_taken).toBeGreaterThanOrEqual(2);
    expect(b3.id).toBeTruthy();
  });
});

describe("shifts and row level security", () => {
  it("starts the next shift from the last count and keeps shifts to their business", async () => {
    const first = await rpc<string>(outsider, "open_cash_shift", { p_outlet_id: other.outletId, p_float_paise: 1000_00 });
    await post(outsider, other, [{ unitPricePaise: 500_00, gstRate: 5, quantity: 1, description: "Thing", hsnCode: "1704" }]);
    await expectHint(rpc(outsider, "close_cash_shift", { p_shift_id: first, p: JSON.stringify({ counted_cash_paise: 1200_00 }) }), "reason_needed");
    const closed = await rpc<Row>(outsider, "close_cash_shift", { p_shift_id: first, p: JSON.stringify({ counted_cash_paise: 1500_00 }) });
    expect(Number(closed.difference_paise)).toBe(0);
    const second = await rpc<string>(outsider, "open_cash_shift", { p_outlet_id: other.outletId, p_float_paise: 1400_00 });
    const row = await db.query<Row>(`select shift_no, carried_float_paise from public.cash_shifts where id = $1`, [second]);
    expect(row.rows[0]).toMatchObject({ shift_no: 2 });
    expect(Number(row.rows[0].carried_float_paise)).toBe(1500_00);
    const day = await rpc<Row>(outsider, "cash_drawer_day", { p_outlet_id: other.outletId, p_date: today });
    expect(day.exceptions.cash.float_gaps[0]).toMatchObject({ gap_paise: -10000 });

    // Nobody else sees or touches it.
    expect(await asUser(db, owner, (s) => s.query(`select * from public.cash_shifts where business_id = $1`, [other.id]))).toHaveLength(0);
    expect(await asUser(db, owner, (s) => s.query(`select * from public.cash_movements where business_id = $1`, [shop.id]))).toHaveLength(0);
    expect(await asUser(db, owner, (s) => s.query(`select * from public.manager_approvals where business_id = $1`, [shop.id]))).toHaveLength(0);
    expect(await asUser(db, owner, (s) => s.query(`select * from public.payment_corrections`))).toHaveLength(0);
    await expectError(rpc(owner, "cash_drawer_day", { p_outlet_id: other.outletId, p_date: today }), /Not allowed/);
    await expectError(rpc(owner, "record_cash_movement", { p_outlet_id: other.outletId, p: JSON.stringify({ kind: "cash_in", amount_paise: 100 }) }), /Not allowed/);
    await expectError(rpc(owner, "close_cash_shift", { p_shift_id: second, p: JSON.stringify({ counted_cash_paise: 0 }) }), /Not allowed/);
    await expectError(asUser(db, owner, (s) => s.query(`insert into public.cash_movements (business_id, outlet_id, movement_date, kind, amount_paise) values ($1, $2, current_date, 'cash_in', 100)`, [biz.id, biz.outletId])), /permission denied/);
    // A captain (no day.close, no sales.create) cannot work the drawer.
    await expectError(rpc(captain, "open_cash_shift", { p_outlet_id: biz.outletId, p_float_paise: 0 }), /Not allowed/);
  });

  it("lets a mistaken entry be taken back before the shift closes", async () => {
    const shiftOther = await db.query<{ id: string }>(`select id from public.cash_shifts where outlet_id = $1 and status = 'open'`, [other.outletId]);
    expect(shiftOther.rows).toHaveLength(1);
    const id = await rpc<string>(outsider, "record_cash_movement", { p_outlet_id: other.outletId, p: JSON.stringify({ kind: "cash_in", amount_paise: 200_00, note: "Change" }) });
    await rpc(outsider, "void_cash_movement", { p_movement_id: id, p_reason: "Typed twice" });
    const day = await rpc<Row>(outsider, "cash_drawer_day", { p_outlet_id: other.outletId, p_date: today });
    expect((day.drawer.components as Row[]).some((c) => c.source === "cash_in")).toBe(false);
  });
});
