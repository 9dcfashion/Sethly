import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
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
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/*
 * Wave 1 joined up: the features built side by side (khata, exchange, advances,
 * table bills, manager approvals, cash drawer, GST pack) working on the same
 * money. Each rupee in the drawer is counted once; a manager's PIN lets the
 * cashier through exactly where each feature asked for it.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

let db: Db;
let today: string;
// Shop: khata, exchange, pre-orders, the drawer.
let shop: TestBusiness, owner: string, manager: string, cashier: string;
// Café: bookings on split tables, part cancels, GST.
let cafe: TestBusiness, cafeOwner: string, cafeManager: string, cafeCashier: string, captain: string;
let other: TestBusiness, outsider: string;
let shirt: string, kurta: string, thali: string, cappuccino: string;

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

/** The app server after checking the approver's PIN hash. */
async function grant(b: TestBusiness, actor: string, approver: string, kind: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await service<Row>("grant_manager_approval", {
    p_actor: actor,
    p: JSON.stringify({ business_id: b.id, outlet_id: b.outletId, approver_id: approver, kind, ...extra }),
    p_pin_ok: true,
  });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.approval_id as string;
}

async function bill(
  b: TestBusiness,
  actor: string,
  lines: PayloadLine[],
  opts: { payments?: Array<{ mode: string; amount_paise: number; reference?: string }>; customerId?: string | null; clientUuid?: string } = {},
): Promise<{ id: string; number: string; total: number }> {
  const payload = buildInvoicePayload({
    businessId: b.id,
    outletId: b.outletId,
    lines,
    customerId: opts.customerId ?? null,
    customer: opts.customerId ? { name: "Khata customer" } : {},
    clientUuid: opts.clientUuid,
  });
  if (opts.payments) payload.payments = opts.payments;
  const r = await service<Row>("post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) });
  return { id: r.invoice_id, number: r.invoice_number, total: payload.total_paise };
}

async function customer(b: TestBusiness, name: string, phone: string): Promise<string> {
  const r = await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, $2, $3) returning id`, [b.id, name, phone]);
  return r.rows[0].id;
}

async function itemsOf(invoiceId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.sales_invoice_items where invoice_id = $1 order by line_no`, [invoiceId])).rows;
}

function exchangePayload(
  b: TestBusiness,
  invoiceId: string,
  lines: Array<{ invoice_item_id: string; quantity: number }>,
  opts: { refundMode?: string | null; overrideReason?: string; approvalId?: string; clientUuid?: string; newLines?: PayloadLine[]; pays?: Row[]; customerId?: string } = {},
) {
  const clientUuid = opts.clientUuid ?? randomUUID();
  const exchange: Row = {
    invoice_id: invoiceId,
    lines: lines.map((l) => ({ ...l, reason: "size", restock: true })),
    refund_mode: opts.refundMode === undefined ? "cash" : opts.refundMode,
    override_reason: opts.overrideReason ?? null,
    approved_by: null,
    ...(opts.approvalId ? { approval_id: opts.approvalId } : {}),
  };
  if (opts.newLines) {
    const p = buildInvoicePayload({
      businessId: b.id,
      outletId: b.outletId,
      lines: opts.newLines,
      clientUuid,
      payments: (opts.pays ?? []) as Array<{ mode: string; amount_paise: number }>,
      customerId: opts.customerId ?? null,
      customer: opts.customerId ? { name: "Khata customer" } : {},
    });
    return { ...p, exchange };
  }
  return { business_id: b.id, outlet_id: b.outletId, client_uuid: clientUuid, exchange };
}

async function drawerDay(user: string, b: TestBusiness): Promise<Row> {
  return rpc<Row>(user, "cash_drawer_day", { p_outlet_id: b.outletId, p_date: today });
}

function parts(day: Row): Record<string, number> {
  return Object.fromEntries((day.drawer.components as Row[]).map((c) => [c.source, Number(c.amount_paise)]));
}

async function backdateInvoice(invoiceId: string, days: number) {
  await db.exec(`alter table public.sales_invoices disable trigger sales_invoices_guard`);
  await db.query(`update public.sales_invoices set invoice_date = public.ist_today() - $2::int where id = $1`, [invoiceId, days]);
  await db.exec(`alter table public.sales_invoices enable trigger sales_invoices_guard`);
}

const shirtLine = (n = 1): PayloadLine => ({ productId: shirt, unitPricePaise: 1000_00, gstRate: 5, quantity: n, hsnCode: "6105", description: "Shirt" });
const kurtaLine = (): PayloadLine => ({ productId: kurta, unitPricePaise: 2999_00, gstRate: 18, quantity: 1, hsnCode: "6211", description: "Kurta" });
const goods = (rupees: number): PayloadLine => ({ unitPricePaise: rupees * 100, gstRate: 5, description: "Groceries", hsnCode: "1905" });

beforeAll(async () => {
  db = await createDb();
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;

  owner = await createUser(db, "owner@shop.test", "Shop Owner");
  manager = await createUser(db, "manager@shop.test", "Meena Manager");
  cashier = await createUser(db, "cashier@shop.test", "Ravi Cashier");
  shop = await createBusiness(db, owner, { name: "Kapoor Stores", prefix: "S" });
  await addMember(db, shop, manager, "manager");
  await addMember(db, shop, cashier, "cashier");

  cafeOwner = await createUser(db, "owner@cafe.test", "Cafe Owner");
  cafeManager = await createUser(db, "manager@cafe.test", "Cafe Manager");
  cafeCashier = await createUser(db, "cashier@cafe.test", "Cafe Cashier");
  captain = await createUser(db, "captain@cafe.test", "Imran Captain");
  cafe = await createBusiness(db, cafeOwner, { name: "Brew Cafe", prefix: "C" });
  await addMember(db, cafe, cafeManager, "manager");
  await addMember(db, cafe, cafeCashier, "cashier");
  await addMember(db, cafe, captain, "captain");
  await makeRestaurant(db, cafe);

  outsider = await createUser(db, "owner@other.test", "Other Owner");
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });

  for (const [b, people] of [[shop, [owner, manager]], [cafe, [cafeOwner, cafeManager]], [other, [outsider]]] as const) {
    for (const p of people) await service("set_staff_pin", { p_actor: b.ownerId, p_business_id: b.id, p_user_id: p, p_pin_hash: HASH });
  }

  shirt = await createProduct(db, shop, { name: "Shirt", gst_rate: 5, sale_price_paise: 1000_00, opening: 50, hsn_code: "6105" });
  kurta = await createProduct(db, shop, { name: "Kurta", gst_rate: 18, sale_price_paise: 2999_00, opening: 50, hsn_code: "6211" });
  thali = await createDish(db, cafe, { name: "Thali", sale_price_paise: 300_00 });
  cappuccino = await createDish(db, cafe, { name: "Cappuccino", sale_price_paise: 150_00 });
});

// ── 1. The drawer counts every rupee once (C25 with every feature) ─────────

describe("C25 with khata, advances, exchanges and tips: each rupee counted once", () => {
  let sharma: string;
  let khataBill: { id: string };
  let rv: string;

  it("opens the shift with a ₹1,000 float", async () => {
    await rpc(cashier, "open_cash_shift", { p_outlet_id: shop.outletId, p_float_paise: 1000_00, p_denominations: JSON.stringify({ "500": 2 }) });
  });

  it("counts a khata payment in cash once, also the part kept as advance and used on a later bill", async () => {
    sharma = await customer(shop, "Mrs Sharma", "+919811111111");
    khataBill = await bill(shop, cashier, [goods(540)], { customerId: sharma, payments: [{ mode: "credit", amount_paise: 540_00 }] });
    const r = await rpc<Row>(cashier, "receive_customer_payment", {
      p: JSON.stringify({ customer_id: sharma, outlet_id: shop.outletId, amount_paise: 1000_00, mode: "cash", client_uuid: randomUUID() }),
    });
    expect(Number(r.unapplied_paise)).toBe(460_00);
    // The next khata bill uses ₹300 of the advance (a bill payment row dated the receipt day).
    await bill(shop, cashier, [goods(300)], { customerId: sharma, payments: [{ mode: "credit", amount_paise: 300_00 }] });
    const allocated = await db.query<Row>(
      `select sp.mode, sp.amount_paise, sp.is_collection from public.khata_allocations a join public.sales_payments sp on sp.id = a.sales_payment_id
       where a.customer_id = $1 order by sp.amount_paise`, [sharma]);
    expect(allocated.rows.map((x) => [x.mode, Number(x.amount_paise), x.is_collection])).toEqual([["cash", 300_00, true], ["cash", 540_00, true]]);

    const day = await drawerDay(owner, shop);
    expect(parts(day)).toEqual({ khata_receipt: 1000_00 });
    expect(Number(day.drawer.expected_paise)).toBe(2000_00);
  });

  it("adds a pre-order's cash advance, a sale returned for cash, and a cash tip", async () => {
    const order = await rpc<Row>(cashier, "save_advance_order", {
      p: JSON.stringify({
        client_uuid: randomUUID(),
        outlet_id: shop.outletId,
        kind: "preorder",
        supply_kind: "goods",
        customer: { name: "Riya", phone: "+919876543210" },
        due_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        fulfilment: "pickup",
        estimate_paise: 800_00,
        items: [{ description: "Custom cake", quantity: "1", unit_code: "NOS", unit_price_paise: 800_00, gst_rate: 5 }],
        advance: { amount_paise: 500_00, mode: "cash", client_uuid: randomUUID() },
      }),
    });
    rv = order.voucher_number;

    const sale = await bill(shop, cashier, [shirtLine()]);
    const [line] = await itemsOf(sale.id);
    const ex = await service<Row>("post_exchange", {
      p_actor: cashier,
      p: JSON.stringify(exchangePayload(shop, sale.id, [{ invoice_item_id: line.id, quantity: 1 }], { refundMode: "cash" })),
    });
    expect(Number(ex.refund_paise)).toBe(1000_00);

    const tipped = await bill(shop, cashier, [goods(200)]);
    await rpc(cashier, "record_bill_tip", { p_invoice_id: tipped.id, p_amount_paise: 20_00, p_mode: "cash", p_reference: null });

    const day = await drawerDay(owner, shop);
    expect(parts(day)).toEqual({ cash_sale: 1200_00, khata_receipt: 1000_00, advance_receipt: 500_00, cash_tip: 20_00, cash_refund: -1000_00 });
    expect(Number(day.drawer.expected_paise)).toBe(2720_00);
    const sources = (day.drawer.components as Row[]).map((c) => c.source);
    expect(sources).toEqual(["cash_sale", "khata_receipt", "advance_receipt", "cash_tip", "cash_refund"]);
  });

  it("takes nothing out of the drawer when a bill a khata receipt paid is cancelled: the money goes back to the khata", async () => {
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: khataBill.id, p_reason: "Billed twice" });
    const day = await drawerDay(owner, shop);
    expect(parts(day).bill_cancelled).toBeUndefined();
    expect(Number(day.drawer.expected_paise)).toBe(2720_00);
    expect(Number((await db.query<Row>(`select public.khata_balance_of($1) as b`, [sharma])).rows[0].b)).toBe(-700_00); // ₹460 + ₹540 back − ₹300 used
  });

  it("keeps bills paid with an advance or a credit note out of the money received, and lists them apart", async () => {
    // A credit note kept as store credit, then spent on a bill with ₹200 cash on top.
    const upiSale = await bill(shop, cashier, [shirtLine()], { payments: [{ mode: "upi", amount_paise: 1000_00 }] });
    const [line] = await itemsOf(upiSale.id);
    const kept = await service<Row>("post_exchange", {
      p_actor: cashier,
      p: JSON.stringify(exchangePayload(shop, upiSale.id, [{ invoice_item_id: line.id, quantity: 1 }], { refundMode: null })),
    });
    const code = kept.store_credit_code as string;
    expect(code).toBeTruthy();
    await bill(shop, cashier, [goods(1200)], { payments: [{ mode: "store_credit", amount_paise: 1000_00, reference: code }, { mode: "cash", amount_paise: 200_00 }] });
    // The cake is billed: ₹500 advance paid earlier + ₹300 cash.
    await bill(shop, cashier, [goods(800)], { payments: [{ mode: "advance", amount_paise: 500_00, reference: rv }, { mode: "cash", amount_paise: 300_00 }] });

    const day = await drawerDay(owner, shop);
    expect(Number(day.drawer.expected_paise)).toBe(3220_00);
    expect(parts(day).cash_sale).toBe(1700_00);
    // Money in by mode: bills + the khata receipt + the advance taken; nothing for advance / credit note.
    expect(day.modes.modes).toEqual([{ mode: "cash", amount_paise: 3200_00 }, { mode: "upi", amount_paise: 1000_00 }]);
    expect(day.modes.settled).toEqual([{ mode: "advance", amount_paise: 500_00 }, { mode: "store_credit", amount_paise: 1000_00 }]);
    expect(day.open_shift.sales.settled).toHaveLength(2);

    // Day close: the same split, and the khata receipt counted once at this counter.
    const summary = await rpc<Row>(owner, "day_close_summary", { p_outlet_id: shop.outletId, p_date: today });
    const modes = Object.fromEntries((summary.payments.modes as Row[]).map((m) => [m.mode, m]));
    expect(Object.keys(modes).sort()).toEqual(["cash", "upi"]);
    expect(Number(modes.cash.bills_paise)).toBe(1700_00);
    expect(Number(modes.cash.collections_paise)).toBe(1000_00);
    expect(Number(modes.cash.advances_paise)).toBe(500_00);
    expect(Number(summary.payments.received_paise)).toBe(4200_00);
    expect((summary.payments.settled as Row[]).map((m) => [m.mode, Number(m.total_paise)])).toEqual([["advance", 500_00], ["store_credit", 1000_00]]);
    expect(Number(summary.cash.tips_paise)).toBe(20_00);
    expect(Number(summary.cash.advances_paise)).toBe(500_00);
  });

  it("closes the day against the same expected cash", async () => {
    const id = await rpc<string>(cashier, "close_day_counted", {
      p_outlet_id: shop.outletId, p_date: today, p: JSON.stringify({ counted_cash_paise: 3220_00, expected_cash_paise: 3220_00 }),
    });
    const close = (await db.query<Row>(`select expected_cash_paise, difference_paise, summary from public.day_closes where id = $1`, [id])).rows[0];
    expect(Number(close.expected_cash_paise)).toBe(3220_00);
    expect(Number(close.difference_paise)).toBe(0);
    expect(close.summary.drawer_modes.settled).toHaveLength(2);
  });
});

// ── 2. Exchange after the return window, approved by PIN ────────────────────

describe("a return after the window, approved by the manager's PIN", () => {
  it("lets the cashier take it with the manager's approval, once, and records who approved", async () => {
    const sale = await bill(shop, owner, [shirtLine(2)]);
    await backdateInvoice(sale.id, 12);
    const [line] = await itemsOf(sale.id);
    const reason = "Customer was out of town";

    await expectHint(service("post_exchange", {
      p_actor: cashier,
      p: JSON.stringify(exchangePayload(shop, sale.id, [{ invoice_item_id: line.id, quantity: 1 }], { overrideReason: reason })),
    }), "return_window");

    // The approval is for a bill, and from someone who may accept late returns.
    await expectError(grant(shop, cashier, manager, "return_override", {}), /Not allowed/);
    const approvers = await rpc<Row[]>(cashier, "approvers_for", { p_outlet_id: shop.outletId, p_kind: "return_override" });
    expect(approvers.filter((a) => a.can).map((a) => a.name).sort()).toEqual(["Meena Manager", "Shop Owner"]);
    const approval = await grant(shop, cashier, manager, "return_override", { document_type: "bill", document_id: sale.id, reason });

    // Signed-in users cannot call it: only the server does, like post_exchange.
    await expectError(rpc(cashier, "post_exchange_approved", { p_actor: cashier, p: "{}" }), /permission denied/);

    const clientUuid = randomUUID();
    const payload = exchangePayload(shop, sale.id, [{ invoice_item_id: line.id, quantity: 1 }], { overrideReason: reason, approvalId: approval, clientUuid });
    const r = await service<Row>("post_exchange_approved", { p_actor: cashier, p: JSON.stringify(payload) });
    expect(Number(r.refund_paise)).toBe(1000_00);
    const ex = (await db.query<Row>(`select approved_by, outside_window, override_reason from public.exchanges where client_uuid = $1`, [clientUuid])).rows[0];
    expect(ex).toMatchObject({ approved_by: manager, outside_window: true, override_reason: reason });
    const used = (await db.query<Row>(`select used_at from public.manager_approvals where id = $1`, [approval])).rows[0];
    expect(used.used_at).not.toBeNull();

    // A retry of the same exchange gets it back without asking again; a second exchange needs a new approval.
    const again = await service<Row>("post_exchange_approved", { p_actor: cashier, p: JSON.stringify(payload) });
    expect(again.duplicate).toBe(true);
    await expectHint(service("post_exchange_approved", {
      p_actor: cashier,
      p: JSON.stringify(exchangePayload(shop, sale.id, [{ invoice_item_id: line.id, quantity: 1 }], { overrideReason: reason, approvalId: approval })),
    }), "approval_used");

    // An approval for another bill does not fit.
    const otherSale = await bill(shop, owner, [shirtLine()]);
    await backdateInvoice(otherSale.id, 12);
    const [otherLine] = await itemsOf(otherSale.id);
    const wrong = await grant(shop, cashier, manager, "return_override", { document_type: "bill", document_id: sale.id, reason });
    await expectHint(service("post_exchange_approved", {
      p_actor: cashier,
      p: JSON.stringify(exchangePayload(shop, otherSale.id, [{ invoice_item_id: otherLine.id, quantity: 1 }], { overrideReason: reason, approvalId: wrong })),
    }), "approval_invalid");
  });
});

// ── 3. Khata bill over the credit limit, approved by PIN ────────────────────

describe("a khata bill over the credit limit, approved by the manager's PIN", () => {
  it("refuses it, then lets exactly that much through once", async () => {
    const gupta = await customer(shop, "Gupta ji", "+919822222222");
    await rpc(manager, "set_khata_credit_limit", { p_customer_id: gupta, p_limit_paise: 1000_00 });
    await rpc(owner, "set_khata_block_over_limit", { p_business_id: shop.id, p_block: true });
    const onKhata = (rupees: number) => bill(shop, cashier, [goods(rupees)], { customerId: gupta, payments: [{ mode: "credit", amount_paise: rupees * 100 }] });

    await expectHint(onKhata(1500), "credit_limit_exceeded");

    // Asked for ₹1,500 on the khata; the approver needs khata.manage.
    const approvers = await rpc<Row[]>(cashier, "approvers_for", { p_outlet_id: shop.outletId, p_kind: "credit_limit" });
    expect(approvers.every((a) => a.can)).toBe(true);
    await expectError(grant(shop, cashier, manager, "credit_limit", { document_type: "customer", document_id: gupta }), /Not allowed/);
    const small = await grant(shop, cashier, manager, "credit_limit", { document_type: "customer", document_id: gupta, amount_paise: 1200_00 });
    // Approved for less than the bill makes it: still refused (and the approval is not used).
    await expectHint(onKhata(1500), "credit_limit_exceeded");
    expect((await db.query<Row>(`select used_at from public.manager_approvals where id = $1`, [small])).rows[0].used_at).toBeNull();

    const ok = await grant(shop, cashier, manager, "credit_limit", { document_type: "customer", document_id: gupta, amount_paise: 1500_00 });
    const b = await onKhata(1500);
    expect(Number((await db.query<Row>(`select amount_due_paise from public.sales_invoices where id = $1`, [b.id])).rows[0].amount_due_paise)).toBe(1500_00);
    expect((await db.query<Row>(`select used_at from public.manager_approvals where id = $1`, [ok])).rows[0].used_at).not.toBeNull();
    // Used once: the next bill over the limit is refused again.
    await expectHint(onKhata(100), "credit_limit_exceeded");
    // Another customer's approval does not fit this one.
    const mehta = await customer(shop, "Mehta", "+919833333333");
    await grant(shop, cashier, manager, "credit_limit", { document_type: "customer", document_id: mehta, amount_paise: 99999_00 });
    await expectHint(onKhata(100), "credit_limit_exceeded");
    // Another business's customer cannot be approved here.
    const stranger = await customer(other, "Stranger", "+919844444444");
    await expectError(grant(shop, cashier, manager, "credit_limit", { document_type: "customer", document_id: stranger, amount_paise: 100 }), /Not allowed/);
    await rpc(owner, "set_khata_block_over_limit", { p_business_id: shop.id, p_block: false });
  });
});

// ── 4. Khata statement with store credit from an exchange ───────────────────

describe("khata statement and store credit", () => {
  it("shows the store credit made from a return and used on the new bill once, so the rows add up to what is owed", async () => {
    const kapoor = await customer(shop, "Kapoor", "+919855555555");
    // ₹1,000 shirt: ₹400 cash now, ₹600 on khata.
    const first = await bill(shop, cashier, [shirtLine()], {
      customerId: kapoor,
      payments: [{ mode: "cash", amount_paise: 400_00 }, { mode: "credit", amount_paise: 600_00 }],
    });
    const [line] = await itemsOf(first.id);
    // Exchanged for a ₹2,999 kurta: the credit note first clears the ₹600 owed, ₹400 pays for the kurta, ₹2,599 on khata.
    const r = await service<Row>("post_exchange", {
      p_actor: cashier,
      p: JSON.stringify(exchangePayload(shop, first.id, [{ invoice_item_id: line.id, quantity: 1 }], {
        refundMode: "cash",
        newLines: [kurtaLine()],
        pays: [{ mode: "credit", amount_paise: 2599_00 }],
        customerId: kapoor,
      })),
    });
    expect(r.duplicate).toBe(false);
    const ex = (await db.query<Row>(`select * from public.exchanges where original_invoice_id = $1`, [first.id])).rows[0];
    expect([Number(ex.set_against_due_paise), Number(ex.applied_paise), Number(ex.refund_paise), Number(ex.kept_paise)]).toEqual([600_00, 400_00, 0, 0]);

    const balance = Number((await db.query<Row>(`select public.khata_balance_of($1) as b`, [kapoor])).rows[0].b);
    expect(balance).toBe(2599_00);
    const st = await rpc<Row>(owner, "khata_statement", { p_customer_id: kapoor, p_from: today, p_to: today });
    const rows = (st.rows as Row[]).map((x) => [x.kind, Number(x.debit_paise), Number(x.credit_paise)]);
    expect(rows).toEqual([
      ["bill", 1000_00, 400_00],
      ["return", 0, 1000_00],
      ["store_credit", 400_00, 0],
      ["bill", 2999_00, 0],
      ["store_credit_used", 0, 400_00],
    ]);
    expect(Number(st.closing_paise)).toBe(balance);
    expect(Number(st.balance_now_paise)).toBe(balance);

    // Mrs Sharma's khata (receipt, advance used, a cancelled bill) still adds up too.
    const sharma = (await db.query<Row>(`select id from public.customers where business_id = $1 and name = 'Mrs Sharma'`, [shop.id])).rows[0].id;
    const st2 = await rpc<Row>(owner, "khata_statement", { p_customer_id: sharma, p_from: today, p_to: today });
    expect(Number(st2.closing_paise)).toBe(Number(st2.balance_now_paise));
  });
});

// ── 5. Part of a dish cancelled with a manager's PIN ────────────────────────

describe("a waiter cancels 1 of 2 cappuccinos with the manager's PIN", () => {
  let orderId: string;
  let itemId: string;

  it("keeps the other cappuccino and shows the cancelled one to the kitchen", async () => {
    const order = await rpc<Row>(captain, "open_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: cafe.outletId, order_type: "dine_in", channel: "captain", guests: 2 }),
    });
    orderId = order.id;
    const added = await rpc<Row>(captain, "add_order_items", { p_order_id: orderId, p_items: JSON.stringify([{ product_id: cappuccino, quantity: 2 }]) });
    itemId = added.item_ids[0];
    await rpc(captain, "send_kot", { p_order_id: orderId });

    await expectError(rpc(captain, "void_order_item_part", { p_item_id: itemId, p_quantity: 1, p_reason: "Guest changed mind" }), /Not allowed/);
    const approval = await grant(cafe, captain, cafeManager, "void_item", { document_type: "order_item", document_id: itemId, amount_paise: 150_00, reason: "Guest changed mind" });
    const r = await rpc<Row>(captain, "void_order_item_part_approved", { p_item_id: itemId, p_quantity: 1, p_reason: "Guest changed mind", p_approval_id: approval });
    expect(r.part).toBe(true);

    const lines = (await db.query<Row>(`select id, quantity, status, voided_by, kot_id, void_seen_at from public.order_items where order_id = $1 order by status`, [orderId])).rows;
    expect(lines.map((l) => [l.status, Number(l.quantity)])).toEqual([["sent", 1], ["void", 1]]);
    const voidLine = lines.find((l) => l.status === "void")!;
    expect(voidLine.id).toBe(r.void_item_id);
    expect(voidLine.voided_by).toBe(captain);
    expect(voidLine.kot_id).toBe(lines.find((l) => l.status === "sent")!.kot_id);
    expect(voidLine.void_seen_at).toBeNull();

    // Once only, and still no void on their own.
    await expectHint(rpc(captain, "void_order_item_part_approved", { p_item_id: itemId, p_quantity: 1, p_reason: "again", p_approval_id: approval }), "approval_used");
    await expectError(rpc(captain, "void_order_item_part", { p_item_id: itemId, p_quantity: 1, p_reason: "Wrong" }), /Not allowed/);
  });

  it("puts a discount above the cashier's limit on one split bill once the manager approves it", async () => {
    await expectError(rpc(cafeCashier, "set_bill_discount", { p_order_id: orderId, p_bill_no: 1, p_discount: JSON.stringify({ kind: "percent", percent: 10 }) }), /Not allowed|above your limit/);
    const approval = await grant(cafe, cafeCashier, cafeManager, "discount", { percent: 10, document_type: "order", document_id: orderId });
    await expectHint(
      rpc(cafeCashier, "set_bill_discount_approved", { p_order_id: orderId, p_bill_no: 1, p_discount: JSON.stringify({ kind: "percent", percent: 15 }), p_approval_id: approval }),
      "approval_invalid",
    );
    await rpc(cafeCashier, "set_bill_discount_approved", { p_order_id: orderId, p_bill_no: 1, p_discount: JSON.stringify({ kind: "percent", percent: 10 }), p_approval_id: approval });
    const b = (await db.query<Row>(`select discount from public.order_bills where order_id = $1 and bill_no = 1`, [orderId])).rows[0];
    expect(b.discount).toEqual({ kind: "percent", percent: 10 });
    // Another business's approval never fits.
    const foreign = await grant(shop, cashier, manager, "discount", { percent: 10 });
    await expectHint(
      rpc(cafeCashier, "set_bill_discount_approved", { p_order_id: orderId, p_bill_no: 1, p_discount: JSON.stringify({ kind: "percent", percent: 5 }), p_approval_id: foreign }),
      "approval_invalid",
    );
  });
});

// ── 6. A booking's advance on a split table, and GST on advances ────────────

describe("a booking's advance on a split table, and GSTR-1 11A / 11B / 13", () => {
  let bookingId: string;
  let rv: string;
  let orderId: string;
  let bill1: string, bill2: string;

  async function available(): Promise<number> {
    return Number((await db.query<Row>(`select public.advance_available($1) as a`, [bookingId])).rows[0].a);
  }

  async function payBill(billNo: number, payments: Array<{ mode: string; amount_paise: number; reference?: string }>) {
    const key = await rpc<string>(cafeCashier, "ensure_order_bill", { p_order_id: orderId, p_bill_no: billNo });
    const payload = buildInvoicePayload({
      businessId: cafe.id,
      outletId: cafe.outletId,
      clientUuid: key,
      lines: [{ productId: thali, description: "Thali", quantity: 2, unitPricePaise: 300_00, gstRate: 5, hsnCode: "996331" }],
      payments,
    });
    const posted = await service<Row>("post_sales_invoice", { p_actor: cafeCashier, p: JSON.stringify(payload) });
    await rpc(cafeCashier, "link_order_bill", { p_order_id: orderId, p_bill_no: billNo, p_invoice_id: posted.invoice_id });
    return posted.invoice_id as string;
  }

  it("takes a ₹1,000 booking advance with GST and seats it on a table", async () => {
    const table = (await db.query<Row>(`insert into public.dining_tables (business_id, outlet_id, name, seats) values ($1, $2, 'T4', 4) returning id`, [cafe.id, cafe.outletId])).rows[0].id;
    const r = await rpc<Row>(cafeManager, "save_advance_order", {
      p: JSON.stringify({
        client_uuid: randomUUID(),
        outlet_id: cafe.outletId,
        kind: "booking",
        supply_kind: "service",
        service_gst_rate: 5,
        customer: { name: "Office lunch" },
        due_at: new Date(Date.now() + 3600 * 1000).toISOString(),
        party_size: 4,
        fulfilment: "dine_in",
        items: [{ product_id: thali, quantity: "4", unit_price_paise: 300_00, gst_rate: 5, price_includes_tax: true }],
        table_ids: [table],
        advance: { amount_paise: 1000_00, mode: "upi", client_uuid: randomUUID() },
      }),
    });
    bookingId = r.id;
    rv = r.voucher_number;
    const seated = await rpc<Row>(captain, "seat_booking", { p_order_id: bookingId, p_client_uuid: randomUUID() });
    orderId = seated.order_id;
  });

  it("uses the advance once across the split bills: bill 1 takes ₹600, bill 2 only the ₹400 left", async () => {
    const [line] = (await db.query<Row>(`select id, quantity from public.order_items where order_id = $1`, [orderId])).rows;
    expect(Number(line.quantity)).toBe(4);
    await rpc(cafeCashier, "apply_split_plan", {
      p_order_id: orderId,
      p_plan: JSON.stringify([{ keep: line.id, absorb: [], share_parts: null, parts: [{ bill_no: 1, quantity: 2 }, { bill_no: 2, quantity: 2 }] }]),
    });

    bill1 = await payBill(1, [{ mode: "advance", amount_paise: 600_00, reference: rv }]);
    expect(await available()).toBe(400_00);
    await expectHint(payBill(2, [{ mode: "advance", amount_paise: 600_00, reference: rv }]), "advance_short");
    bill2 = await payBill(2, [{ mode: "advance", amount_paise: 400_00, reference: rv }, { mode: "cash", amount_paise: 200_00 }]);
    expect(await available()).toBe(0);
    const booking = (await db.query<Row>(`select status, invoice_id from public.advance_orders where id = $1`, [bookingId])).rows[0];
    expect(booking).toMatchObject({ status: "delivered", invoice_id: bill2 });
    const order = (await db.query<Row>(`select status from public.orders where id = $1`, [orderId])).rows[0];
    expect(order.status).toBe("settled");
    // Neither bill's advance is money in today; the ₹200 cash is.
    const day = await drawerDay(cafeOwner, cafe);
    expect(parts(day)).toEqual({ cash_sale: 200_00 });
    expect(day.modes.settled).toEqual([{ mode: "advance", amount_paise: 1000_00 }]);
  });

  it("keeps the booking billed when one split bill is cancelled, and frees only that bill's share", async () => {
    await rpc(cafeOwner, "cancel_sales_invoice", { p_invoice_id: bill2, p_reason: "Wrong table" });
    expect(await available()).toBe(400_00);
    const booking = (await db.query<Row>(`select status, invoice_id from public.advance_orders where id = $1`, [bookingId])).rows[0];
    expect(booking).toMatchObject({ status: "delivered", invoice_id: bill1 });
    await rpc(cafeOwner, "cancel_sales_invoice", { p_invoice_id: bill1, p_reason: "Wrong table" });
    expect(await available()).toBe(1000_00);
    const after = (await db.query<Row>(`select status, invoice_id from public.advance_orders where id = $1`, [bookingId])).rows[0];
    expect(after).toMatchObject({ status: "ready", invoice_id: null });
  });

  it("reports advances in GSTR-1: 11A for this month's unused advance, 11B for last month's used now, Table 13 vouchers", async () => {
    // Use ₹600 of the first advance again on a bill (bill 1 was cancelled above).
    const used = await bill(cafe, cafeCashier, [{ productId: thali, description: "Thali", quantity: 2, unitPricePaise: 300_00, gstRate: 5, hsnCode: "996331" }], {
      payments: [{ mode: "advance", amount_paise: 600_00, reference: rv }],
    });
    // A second booking: ₹500 advance, not used yet.
    const second = await rpc<Row>(cafeManager, "save_advance_order", {
      p: JSON.stringify({
        client_uuid: randomUUID(), outlet_id: cafe.outletId, kind: "booking", supply_kind: "service", service_gst_rate: 5,
        customer: { name: "Birthday" }, due_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(), party_size: 6, items: [],
        advance: { amount_paise: 500_00, mode: "upi", client_uuid: randomUUID() },
      }),
    });
    const v2 = (await db.query<Row>(`select * from public.advance_vouchers where id = $1`, [second.voucher_id])).rows[0];

    const pack = async () => rpc<Row>(cafeOwner, "gst_return_data", { p_business_id: cafe.id, p_period: today, p_gstin: null });
    const rowsOf = (data: Row, kind: string) => (data.advances as Row[]).filter((a) => a.kind === kind);

    // Same month: what an invoice of this month used is in neither table; the ₹400 of the
    // first advance still unused and the whole second advance are in 11A.
    const v1 = (await db.query<Row>(`select * from public.advance_vouchers where voucher_number = $1 and business_id = $2`, [rv, cafe.id])).rows[0];
    const adj = (await db.query<Row>(
      `select sum(taxable_paise)::bigint as t, sum(cgst_paise + sgst_paise)::bigint as tax from public.advance_adjustments
       where order_id = $1 and invoice_id = $2 and reversed_at is null`, [bookingId, used.id])).rows[0];
    const tax = (v: Row) => Number(v.cgst_paise) + Number(v.sgst_paise);
    let data = await pack();
    expect(rowsOf(data, "received").map((a) => [a.place_of_supply_state, Number(a.gst_rate), Number(a.advance_paise), Number(a.cgst_paise) + Number(a.sgst_paise)]))
      .toEqual([["27", 5, Number(v1.taxable_paise) - Number(adj.t) + Number(v2.taxable_paise), tax(v1) - Number(adj.tax) + tax(v2)]]);
    expect(rowsOf(data, "adjusted")).toEqual([]);
    const docs = (data.advance_docs as Row[]).map((d) => [d.doc_num, d.first_number, d.last_number, d.total_count, d.cancelled_count]);
    expect(docs).toEqual([[6, rv, v2.voucher_number, 2, 0]]);

    // The first advance was really taken last month: it is in last month's 11A, and this month's use is 11B.
    await db.exec(`alter table public.advance_vouchers disable trigger advance_vouchers_immutable`);
    await db.query(`update public.advance_vouchers set voucher_date = (date_trunc('month', public.ist_today()) - interval '1 day')::date where voucher_number = $1 and business_id = $2`, [rv, cafe.id]);
    await db.exec(`alter table public.advance_vouchers enable trigger advance_vouchers_immutable`);
    data = await pack();
    expect(rowsOf(data, "adjusted").map((a) => [Number(a.advance_paise), Number(a.cgst_paise) + Number(a.sgst_paise)])).toEqual([[Number(adj.t), Number(adj.tax)]]);
    expect(rowsOf(data, "received").map((a) => Number(a.advance_paise))).toEqual([Number(v2.taxable_paise)]);
    const lastMonth = await rpc<Row>(cafeOwner, "gst_return_data", {
      p_business_id: cafe.id,
      p_period: (await db.query<Row>(`select (date_trunc('month', public.ist_today()) - interval '1 day')::date::text as d`)).rows[0].d,
      p_gstin: null,
    });
    expect(rowsOf(lastMonth, "received").map((a) => Number(a.advance_paise))).toEqual([Number(v1.taxable_paise)]);
    expect((lastMonth.advance_docs as Row[]).map((d) => d.first_number)).toEqual([rv]);

    // Nobody else sees them.
    await expectError(rpc(outsider, "gst_return_data", { p_business_id: cafe.id, p_period: today, p_gstin: null }), /not allowed/i);
    await expectError(rpc(cafeOwner, "gst_advances_for_period", { p_business_id: cafe.id, p_gstin: null, p_from: today, p_to: today }), /permission denied/);
  });
});

// ── 7. Stock joins: suppliers paid in cash from the counter; returns in GSTR-3B ──

describe("suppliers paid in cash come out of the drawer; goods returned lower the ITC", () => {
  let vendor: string;
  let billId: string;
  let milk: string, cola: string;

  function line(productId: string, qty: number, taxable: number, rate: number, itc: boolean) {
    const half = Math.round((taxable * rate) / 200);
    return {
      product_id: productId, description: "Item", hsn_code: "0401", quantity: String(qty), unit_code: "PCS",
      rate_paise: Math.round(taxable / qty), price_includes_tax: false, discount_paise: 0, taxable_paise: taxable,
      gst_rate: rate, cess_rate: 0, cgst_paise: half, sgst_paise: half, igst_paise: 0, cess_paise: 0,
      total_paise: taxable + 2 * half, itc_eligible: itc,
    };
  }

  beforeAll(async () => {
    vendor = randomUUID();
    await db.query(`insert into public.vendors (id, business_id, name) values ($1, $2, 'Gokul Dairy')`, [vendor, cafe.id]);
    milk = await createProduct(db, cafe, { name: "Milk 1L", gst_rate: 5, sale_price_paise: 60_00 });
    cola = await createProduct(db, cafe, { name: "Cola crate", gst_rate: 18, sale_price_paise: 50_00 });
    const items = [line(milk, 20, 1000_00, 5, true), line(cola, 10, 400_00, 18, false)];
    const sum = (k: "taxable_paise" | "cgst_paise" | "sgst_paise" | "total_paise") => items.reduce((a, i) => a + i[k], 0);
    billId = await asService(db, (s) => s.rpc<string>("save_purchase_bill", {
      p_actor: cafeOwner,
      p: JSON.stringify({
        id: null, business_id: cafe.id, outlet_id: cafe.outletId, vendor_id: vendor, vendor_invoice_number: "GD-101",
        vendor_invoice_date: today, place_of_supply_state: "27", is_inter_state: false,
        subtotal_paise: sum("taxable_paise"), discount_paise: 0, taxable_paise: sum("taxable_paise"),
        cgst_paise: sum("cgst_paise"), sgst_paise: sum("sgst_paise"), igst_paise: 0, cess_paise: 0, round_off_paise: 0,
        total_paise: sum("total_paise"), attachment_paths: [], notes: null, items,
      }),
    }));
    await rpc(cafeOwner, "post_purchase_bill", { p_bill_id: billId });
  });

  it("counts a cash 'Pay supplier' as money out of the counter's drawer once, and drops it when removed", async () => {
    const before = parts(await drawerDay(cafeOwner, cafe));
    const cash = await rpc<Row>(cafeOwner, "pay_vendor", { p: JSON.stringify({ client_uuid: randomUUID(), vendor_id: vendor, amount_paise: 300_00, mode: "cash" }) });
    await rpc<Row>(cafeOwner, "pay_vendor", { p: JSON.stringify({ client_uuid: randomUUID(), vendor_id: vendor, amount_paise: 200_00, mode: "upi", outlet_id: cafe.outletId }) });
    // One outlet: the payment knows its counter without being told.
    expect((await db.query<Row>(`select outlet_id from public.supplier_payments where id = $1`, [cash.id])).rows[0].outlet_id).toBe(cafe.outletId);

    const day = await drawerDay(cafeOwner, cafe);
    expect(parts(day).supplier_payment).toBe(-300_00);
    expect(Number(day.drawer.expected_paise)).toBe(Object.values(before).reduce((a, b) => a + b, 0) + Number(day.drawer.float_paise) - 300_00);
    const entry = (day.entries as Row[]).find((e) => e.source === "supplier_payment")!;
    expect(entry.label).toBe("Gokul Dairy");

    await rpc(cafeOwner, "delete_supplier_payment", { p_id: cash.id });
    expect(parts(await drawerDay(cafeOwner, cafe)).supplier_payment).toBeUndefined();

    // A counter of another business cannot be named.
    await expectError(rpc(cafeOwner, "pay_vendor", { p: JSON.stringify({ client_uuid: randomUUID(), vendor_id: vendor, amount_paise: 100, mode: "cash", outlet_id: other.outletId }) }), /Not allowed/);
  });

  it("puts blocked credit in 4(B)(1) and takes a supplier's credit note for returned goods off the month's ITC", async () => {
    const pack = await rpc<Row>(cafeOwner, "gst_return_data", { p_business_id: cafe.id, p_period: today, p_gstin: null });
    expect(pack.purchases.itc_flag_present).toBe(true);
    expect(Number(pack.purchases.itc.cgst_paise)).toBe(25_00 + 36_00);
    expect(Number(pack.purchases.ineligible.cgst_paise)).toBe(36_00);

    const items = (await db.query<Row>(`select id, product_id from public.purchase_bill_items where purchase_bill_id = $1 order by line_no`, [billId])).rows;
    const ret = await rpc<Row>(cafeOwner, "post_purchase_return", { p: JSON.stringify({
      client_uuid: randomUUID(), purchase_bill_id: billId, reason: "Leaking",
      items: [{ purchase_bill_item_id: items[0].id, quantity: "4" }, { purchase_bill_item_id: items[1].id, quantity: "5" }],
    }) });
    const credit = (p: string) => rpc<Row>(cafeOwner, "gst_supplier_credit_notes", { p_business_id: cafe.id, p_period: p, p_gstin: null });
    let cn = await credit(today);
    expect(cn).toMatchObject({ count: 0, waiting_count: 1 });
    const returnTax = (await db.query<Row>(`select cgst_paise from public.purchase_return_items where return_id = $1 order by line_no`, [ret.id])).rows.map((r) => Number(r.cgst_paise));
    expect(Number(cn.waiting_tax_paise)).toBe(2 * (returnTax[0] + returnTax[1]));

    await rpc(cafeOwner, "match_purchase_return", { p_return_id: ret.id, p_credit_note_no: "GD-CN-9", p_credit_note_date: today });
    cn = await credit(today);
    expect(cn).toMatchObject({ count: 1, waiting_count: 0 });
    expect(Number(cn.credit_notes.cgst_paise)).toBe(returnTax[0] + returnTax[1]);
    expect(Number(cn.credit_notes_ineligible.cgst_paise)).toBe(returnTax[1]);

    // Not for other businesses; a role without purchases gets none.
    await expectError(rpc(outsider, "gst_supplier_credit_notes", { p_business_id: cafe.id, p_period: today, p_gstin: null }), /not allowed/i);
  });
});

// ── 8. One bill-posting function: offers, clearance and approvals together; trade money ──

describe("one post_sales_invoice: offers, clearance and a manager's approval are counted the same way", () => {
  let store: TestBusiness, storeOwner: string, storeManager: string, storeCashier: string;
  let tee: string, bread: string, soap: string;

  async function storeBill(lines: PayloadLine[], opts: { payments?: Row[]; offers?: number[]; approvalId?: string; trade?: Record<number, Row> } = {}) {
    const payload: Row = buildInvoicePayload({ businessId: store.id, outletId: store.outletId, lines });
    payload.items = payload.items.map((it: Row, i: number) => ({ ...it, offer_discount_paise: opts.offers?.[i] ?? 0 }));
    if (opts.payments) payload.payments = opts.payments.map((pay, i) => (opts.trade?.[i] ? { ...pay, details: opts.trade[i] } : pay));
    return opts.approvalId
      ? service<Row>("post_sales_invoice_approved", { p_actor: storeCashier, p: JSON.stringify(payload), p_approval_id: opts.approvalId })
      : service<Row>("post_sales_invoice_trade", { p_actor: storeCashier, p: JSON.stringify(payload) });
  }

  beforeAll(async () => {
    storeOwner = await createUser(db, "owner@store.test", "Store Owner");
    storeManager = await createUser(db, "manager@store.test", "Store Manager");
    storeCashier = await createUser(db, "cashier@store.test", "Store Cashier");
    store = await createBusiness(db, storeOwner, { name: "Corner Store", prefix: "K" });
    await addMember(db, store, storeManager, "manager");
    await addMember(db, store, storeCashier, "cashier");
    // The cashier may give 5 % (system roles change only while seeding).
    await db.transaction(async (tx) => {
      await tx.query(`select set_config('ekdum.seeding', '1', true)`);
      await tx.query(`update public.roles set max_discount_percent = 5 where id = $1`, [store.roles.cashier]);
      await tx.query(`insert into public.role_permissions (role_id, permission) values ($1, 'sales.discount') on conflict do nothing`, [store.roles.cashier]);
    });
    await service("set_staff_pin", { p_actor: storeOwner, p_business_id: store.id, p_user_id: storeManager, p_pin_hash: HASH });
    tee = await createProduct(db, store, { name: "T-shirt", gst_rate: 5, sale_price_paise: 1000_00, hsn_code: "6109", opening: 20 });
    bread = await createProduct(db, store, { name: "Bread", gst_rate: 0, sale_price_paise: 100_00, hsn_code: "1905", opening: 20 });
    soap = await createProduct(db, store, { name: "Soap box", gst_rate: 18, sale_price_paise: 30_00, hsn_code: "3401", opening: 240 });
    // Bread is 50 % off all day (the owner's clearance rule).
    await db.query(
      `insert into public.clearance_rules (business_id, name, percent_off, starts_at, ends_at, product_ids) values ($1, 'Day-old bread', 50, '00:00', '23:59:59', $2)`,
      [store.id, [bread]],
    );
  });

  it("is one definition holding the clearance, offers, box sizes and app-price rules", async () => {
    const def = (await db.query<Row>(`select pg_get_functiondef('public.post_sales_invoice(uuid, jsonb)'::regprocedure) as d`)).rows[0].d as string;
    for (const part of ["clearance_allowance_paise", "v_offer_discount", "channel_price_matches", "product_units", "record_sale_offers"]) {
      expect(def, part).toContain(part);
    }
  });

  it("leaves offers and clearance out of the cashier's 5 % limit, and counts the rest", async () => {
    const tee335 = { productId: tee, unitPricePaise: 1000_00, gstRate: 5, hsnCode: "6109", discountPaise: 335_00, description: "T-shirt" };
    const bread50 = { productId: bread, unitPricePaise: 100_00, gstRate: 0, hsnCode: "1905", discountPaise: 50_00, quantity: 2, description: "Bread" };
    // ₹300 offer + ₹35 cashier on the tee, ₹100 clearance on the bread: ₹35 of ₹1,200 = 2.92 %.
    const ok = await storeBill([tee335, bread50], { offers: [300_00, 0] });
    expect(ok.invoice_id).toBeTruthy();
    // Without the offer, the ₹335 is the cashier's: 27.9 %.
    await expectHint(storeBill([tee335, bread50]), "discount_over_limit");
    // The same ₹50 off a product with no clearance rule is the cashier's too.
    await expectHint(storeBill([tee335, { ...bread50, productId: tee, unitPricePaise: 1000_00, gstRate: 5, discountPaise: 500_00, quantity: 1 }], { offers: [300_00, 0] }), "discount_over_limit");
  });

  it("lets a manager's PIN approve more, through the same wrapper as every bill (trade tenders work)", async () => {
    const line = { productId: tee, unitPricePaise: 1000_00, gstRate: 5, hsnCode: "6109", discountPaise: 150_00, description: "T-shirt" };
    await expectHint(storeBill([line]), "discount_over_limit");
    const clientUuid = randomUUID();
    const approval = await grant(store, storeCashier, storeManager, "discount", { percent: 15, document_type: "cart", document_ref: clientUuid });
    const payload: Row = buildInvoicePayload({ businessId: store.id, outletId: store.outletId, lines: [line], clientUuid });
    // ₹892.50 bill: ₹300 by a bank offer (a trade tender: only accepted through post_sales_invoice_trade), rest card.
    payload.payments = [
      { mode: "bank_offer", amount_paise: 300_00, reference: "HDFC 10%", details: { partner_name: "HDFC Bank" } },
      { mode: "card", amount_paise: payload.total_paise - 300_00 },
    ];
    const r = await service<Row>("post_sales_invoice_approved", { p_actor: storeCashier, p: JSON.stringify(payload), p_approval_id: approval });
    expect(r.invoice_id).toBeTruthy();
    const due = (await db.query<Row>(`select kind, status from public.partner_dues where invoice_id = $1`, [r.invoice_id])).rows;
    expect(due).toEqual([{ kind: "bank_offer", status: "open" }]);
  });

  it("puts gift vouchers sold for cash in the drawer, and keeps vouchers, bank offers and finance out of money received", async () => {
    const sold = await rpc<Row>(storeCashier, "sell_gift_vouchers", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: store.outletId, quantity: 2, value_paise: 500_00, mode: "cash" }),
    });
    const code = (await db.query<Row>(`select code from public.gift_vouchers where sale_id = $1 order by code limit 1`, [sold.sale_id])).rows[0].code;
    // A voucher spent on a ₹600 bill with ₹100 cash.
    await storeBill([{ productId: bread, unitPricePaise: 100_00, gstRate: 0, hsnCode: "1905", quantity: 6, description: "Bread" }], {
      payments: [{ mode: "voucher", amount_paise: 500_00, reference: code }, { mode: "cash", amount_paise: 100_00 }],
    });
    const day = await drawerDay(storeOwner, store);
    expect(parts(day).gift_voucher).toBe(1000_00);
    expect(parts(day).cash_sale).toBeGreaterThan(0);
    const settled = Object.fromEntries((day.modes.settled as Row[]).map((m) => [m.mode, Number(m.amount_paise)]));
    expect(settled).toMatchObject({ voucher: 500_00, bank_offer: 300_00 });
    expect((day.modes.modes as Row[]).map((m) => m.mode)).not.toContain("bank_offer");

    const summary = await rpc<Row>(storeOwner, "day_close_summary", { p_outlet_id: store.outletId, p_date: today });
    const modes = (summary.payments.modes as Row[]).map((m) => m.mode);
    expect(modes).not.toContain("voucher");
    expect(modes).not.toContain("bank_offer");
    expect((summary.payments.settled as Row[]).map((m) => m.mode).sort()).toEqual(["bank_offer", "voucher"]);
    expect(Number((summary.payments.modes as Row[]).find((m) => m.mode === "cash")!.advances_paise)).toBe(1000_00);
  });

  it("allows every payment mode of every feature in one check", async () => {
    const def = (await db.query<Row>(`select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'sales_payments_mode_check'`)).rows[0].d as string;
    for (const mode of ["cash", "upi", "card", "bank_transfer", "credit", "advance", "store_credit", "exchange", "finance", "bank_offer", "voucher"]) {
      expect(def, mode).toMatch(new RegExp(`[{',]${mode}['},]`));
    }
  });

  it("returns a box line written off as damaged in pieces, once", async () => {
    await db.query(`insert into public.product_units (business_id, product_id, unit_code, factor, price_paise) values ($1, $2, 'BOX', 12, 340_00)`, [store.id, soap]);
    const before = await stockOf(db, soap, store.outletId);
    const payload: Row = buildInvoicePayload({
      businessId: store.id, outletId: store.outletId,
      lines: [{ productId: soap, unitPricePaise: 340_00, gstRate: 18, hsnCode: "3401", description: "Soap box (12)" }],
    });
    payload.items[0].unit_code = "BOX";
    const posted = await service<Row>("post_sales_invoice_trade", { p_actor: storeCashier, p: JSON.stringify(payload) });
    const sale = { id: posted.invoice_id as string };
    // One box out = 12 pieces.
    expect(await stockOf(db, soap, store.outletId)).toBe(before - 12);
    const [line] = await itemsOf(sale.id);
    expect(line.unit_code).toBe("BOX");
    await service("post_exchange", {
      p_actor: storeCashier,
      p: JSON.stringify({
        business_id: store.id, outlet_id: store.outletId, client_uuid: randomUUID(),
        exchange: { invoice_id: sale.id, lines: [{ invoice_item_id: line.id, quantity: 1, reason: "defect", restock: false }], refund_mode: "cash" },
      }),
    });
    const moves = (await db.query<Row>(
      `select movement_type, quantity_delta from public.stock_movements where product_id = $1 and source_table = 'credit_notes' order by created_at, movement_type desc`, [soap])).rows;
    expect(moves.map((m) => [m.movement_type, Number(m.quantity_delta)])).toEqual([["sale_return", 12], ["adjustment", -12]]);
    // Back in and written off as damaged: the 12 pieces are gone, not 1 (and not 24).
    expect(await stockOf(db, soap, store.outletId)).toBe(before - 12);
  });
});

// ── 9. Swiggy / Zomato, riders and second-hand goods with the drawer, PIN and GST pack ──

describe("app orders and riders: drawer, manager PIN and GSTR-1 table 14", () => {
  const SWIGGY_GSTIN = "29AABCB0000A1Z5";
  let swiggy: string;
  let rider: string;

  function asBillItem(r: Row): BillItem {
    return {
      id: r.id, product_id: r.product_id, name: r.name, variant_label: r.variant_label,
      unit_price_paise: Number(r.unit_price_paise), price_includes_tax: r.price_includes_tax,
      gst_rate: Number(r.gst_rate), cess_rate: Number(r.cess_rate), hsn_code: r.hsn_code, unit_code: r.unit_code,
      quantity: Number(r.quantity), modifiers: r.modifiers, status: r.status, bill_no: Number(r.bill_no),
      is_comp: r.is_comp, is_shelf: r.is_shelf,
    };
  }

  /** Pay bill 1 of an order the way the settle action does. */
  async function settleOrder(orderId: string, mode = "cash") {
    const order = (await db.query<Row>(`select * from public.orders where id = $1`, [orderId])).rows[0];
    const items = (await db.query<Row>(`select * from public.order_items where order_id = $1 and status <> 'void' order by created_at, id`, [orderId])).rows;
    const bill = computeOrderBill(items.map(asBillItem), {
      billNo: 1, chargeTax: true, roundOff: true, serviceChargePercent: 0, taxByOperator: order.tax_by_operator,
      packingChargePaise: Number(order.packing_charge_paise), deliveryChargePaise: Number(order.delivery_charge_paise),
    });
    const key = await rpc<string>(cafeCashier, "ensure_order_bill", { p_order_id: orderId, p_bill_no: 1 });
    const payload = buildInvoicePayload({
      businessId: cafe.id, outletId: cafe.outletId, clientUuid: key,
      lines: bill.lines.map((l) => ({
        productId: l.product_id, description: l.description, quantity: l.quantity, unitPricePaise: l.unit_price_paise,
        priceIncludesTax: l.price_includes_tax, discountPaise: l.discount_paise, gstRate: l.gst_rate, cessRate: l.cess_rate,
        hsnCode: l.hsn_code ?? undefined,
      })),
      payments: [{ mode, amount_paise: bill.totals.totalPaise }],
    });
    payload.items.forEach((item, i) => { item.unit_code = bill.lines[i].unit_code; });
    const posted = await service<Row>("post_sales_invoice_trade", { p_actor: cafeCashier, p: JSON.stringify(payload) });
    await rpc(cafeCashier, "link_order_bill", { p_order_id: orderId, p_bill_no: 1, p_invoice_id: posted.invoice_id });
    return { invoiceId: posted.invoice_id as string, bill };
  }

  async function deliveryOrder() {
    const o = await rpc<Row>(cafeCashier, "open_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: cafe.outletId, order_type: "delivery", channel: "phone",
        customer_phone: "+919876500000", customer_name: "Mrs Rao", delivery_address: "4 MG Road" }),
    });
    await rpc(cafeCashier, "add_order_items", { p_order_id: o.id, p_items: JSON.stringify([{ product_id: thali, quantity: 1 }]) });
    await rpc(cafeCashier, "send_kot", { p_order_id: o.id });
    await rpc(cafeCashier, "update_order_delivery", { p_order_id: o.id, p: JSON.stringify({ rider_id: rider }) });
    await rpc(cafeCashier, "dispatch_order", { p_order_id: o.id });
    return o.id as string;
  }

  beforeAll(async () => {
    swiggy = await asUser(db, cafeManager, async (s) => (await s.one<{ id: string }>(
      `insert into public.sales_channels (business_id, name, operator_name, operator_gstin, price_markup_percent, packing_charge_paise)
       values ($1, 'Swiggy', 'Swiggy Limited', $2, 0, 0) returning id`, [cafe.id, SWIGGY_GSTIN])).id);
    rider = await asUser(db, cafeCashier, async (s) => (await s.one<{ id: string }>(
      `insert into public.riders (business_id, outlet_id, name, phone, float_paise) values ($1, $2, 'Ramesh', '+919812345678', 50000) returning id`,
      [cafe.id, cafe.outletId])).id);
  });

  it("puts Swiggy food (GST paid by the app) in table 14 and 3.1.1(ii) by its GSTIN, not in B2C, nil or HSN", async () => {
    const before = await rpc<Row>(cafeOwner, "gst_return_data", { p_business_id: cafe.id, p_period: today, p_gstin: null });
    const o = await rpc<Row>(cafeCashier, "open_channel_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: cafe.outletId, channel_id: swiggy, channel_order_ref: "SW-9001" }),
    });
    await rpc(cafeCashier, "add_order_items", { p_order_id: o.id, p_items: JSON.stringify([{ product_id: thali, quantity: 2 }]) });
    const { invoiceId, bill } = await settleOrder(o.id, "bank_transfer");
    const lines = (await db.query<Row>(`select tax_by_operator, gst_rate, taxable_paise from public.sales_invoice_items where invoice_id = $1`, [invoiceId])).rows;
    expect(lines.every((l) => l.tax_by_operator && Number(l.gst_rate) === 0)).toBe(true);

    const after = await rpc<Row>(cafeOwner, "gst_return_data", { p_business_id: cafe.id, p_period: today, p_gstin: null });
    expect(after.eco).toEqual([{ operator_gstin: SWIGGY_GSTIN, operator_name: "Swiggy Limited", value_paise: bill.totals.taxablePaise }]);
    // Nothing of it in B2C small or the HSN summary.
    const sum = (rows: Row[]) => rows.reduce((t, r) => t + Number(r.taxable_paise), 0);
    expect(sum(after.small)).toBe(sum(before.small));
    expect(sum(after.hsn)).toBe(sum(before.hsn));
    // Cancelled by Swiggy before it was cooked is not the case here: the bill stands.
  });

  it("leaves the purchase value of a margin-scheme sale out of the supply values", async () => {
    const phone = await createProduct(db, cafe, { name: "Used phone", gst_rate: 18, sale_price_paise: 6500_00, hsn_code: "8517", track_inventory: false });
    const before = await rpc<Row>(cafeOwner, "gst_return_data", { p_business_id: cafe.id, p_period: today, p_gstin: null });
    const payload: Row = buildInvoicePayload({
      businessId: cafe.id, outletId: cafe.outletId,
      lines: [
        { description: "Used phone (purchase value)", unitPricePaise: 6000_00, gstRate: 0, hsnCode: "8517" },
        { description: "Used phone (margin)", unitPricePaise: 500_00, gstRate: 18, hsnCode: "8517" },
      ],
    });
    const posted = await service<Row>("post_sales_invoice", { p_actor: cafeOwner, p: JSON.stringify(payload) });
    const [cost, margin] = await itemsOf(posted.invoice_id);
    const serial = (await db.query<Row>(
      `insert into public.product_serials (business_id, product_id, outlet_id, serial, status, condition, cost_paise, source)
       values ($1, $2, $3, 'IMEI-0001', 'sold', 'used', 600000, 'trade_in') returning id`, [cafe.id, phone, cafe.outletId])).rows[0].id;
    await db.query(
      `insert into public.margin_sales (business_id, invoice_id, serial_id, cost_item_id, margin_item_id, purchase_paise, sale_paise, margin_paise, taxable_paise, tax_paise)
       values ($1, $2, $3, $4, $5, 600000, 650000, 50000, $6, $7)`,
      [cafe.id, posted.invoice_id, serial, cost.id, margin.id, Number(margin.taxable_paise), Number(margin.cgst_paise) + Number(margin.sgst_paise)]);
    const after = await rpc<Row>(cafeOwner, "gst_return_data", { p_business_id: cafe.id, p_period: today, p_gstin: null });
    const sum = (rows: Row[]) => rows.reduce((t, r) => t + Number(r.taxable_paise), 0);
    // Only the margin (₹423.73 before tax) is a supply; the ₹6,000 purchase value is not.
    expect(sum(after.small) - sum(before.small)).toBe(Number(margin.taxable_paise));
    expect(sum(after.hsn) - sum(before.hsn)).toBe(Number(margin.taxable_paise));
  });

  it("counts a rider's hand-over once: his cash bills are sales, only the cash short or extra is added", async () => {
    const before = parts(await drawerDay(cafeOwner, cafe));
    const o = await deliveryOrder();
    await rpc(cafeCashier, "mark_delivered", { p_order_id: o });
    const { bill } = await settleOrder(o, "cash");
    // He brings back his ₹500 float and ₹50 less than the bill.
    const h = await rpc<Row>(cafeCashier, "record_rider_handover", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: cafe.outletId, rider_id: rider, order_ids: [o],
        cash_paise: 50000 + bill.totals.totalPaise - 5000, rider_upi_paise: 0, float_paise: 50000 }),
    });
    expect(Number(h.short_paise)).toBe(5000);
    const after = parts(await drawerDay(cafeOwner, cafe));
    expect(after.cash_sale - (before.cash_sale ?? 0)).toBe(bill.totals.totalPaise);
    expect(after.rider_difference).toBe(-5000);
  });

  it("lets a waiter cancel a cooked app order, or a refused delivery and its bill, once a manager types the PIN", async () => {
    const app = await rpc<Row>(cafeCashier, "open_channel_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: cafe.outletId, channel_id: swiggy, channel_order_ref: "SW-9002" }),
    });
    await rpc(cafeCashier, "add_order_items", { p_order_id: app.id, p_items: JSON.stringify([{ product_id: thali, quantity: 1 }]) });
    await rpc(cafeCashier, "send_kot", { p_order_id: app.id });
    const cancel = { p_order_id: app.id, p_reason: "Customer cancelled", p_compensation_paise: null, p_food: "wasted" };
    await expectError(rpc(captain, "cancel_channel_order", cancel), /Not allowed/);
    const a1 = await grant(cafe, captain, cafeManager, "cancel_order", { document_type: "order", document_id: app.id, reason: "Customer cancelled" });
    await rpc(captain, "cancel_channel_order_approved", { ...cancel, p_approval_id: a1 });
    expect((await db.query<Row>(`select status from public.orders where id = $1`, [app.id])).rows[0].status).toBe("cancelled");

    // Prepaid delivery refused at the door: the order and its bill (sales.cancel) with one approval.
    const d = await deliveryOrder();
    const { invoiceId } = await settleOrder(d, "upi");
    await expectError(rpc(captain, "refuse_delivery", { p_order_id: d, p_reason: "Guest not at home" }), /Not allowed|not allowed/);
    const a2 = await grant(cafe, captain, cafeManager, "cancel_order", { document_type: "order", document_id: d, reason: "Guest not at home" });
    await rpc(captain, "refuse_delivery_approved", { p_order_id: d, p_reason: "Guest not at home", p_approval_id: a2 });
    expect((await db.query<Row>(`select status from public.sales_invoices where id = $1`, [invoiceId])).rows[0].status).toBe("cancelled");
    // The approval was for that order only, once.
    await expectHint(rpc(captain, "refuse_delivery_approved", { p_order_id: d, p_reason: "again", p_approval_id: a2 }), "approval_used");
  });
});
