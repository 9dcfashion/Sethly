import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

// Wave 2 khata (20261221060000): cheques that clear or bounce, money not matched yet, over-limit log.
let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let today: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function customer(name: string, phone: string, business = biz): Promise<string> {
  const r = await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, $2, $3) returning id`, [
    business.id,
    name,
    phone,
  ]);
  return r.rows[0].id;
}

function daysFromToday(days: number): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A 0 % bill so the rupees are exact. `credit` = rupees on the khata (default all), the rest in cash. */
async function bill(customerId: string, rupees: number, opts: { actor?: string; credit?: number; business?: TestBusiness } = {}) {
  const business = opts.business ?? biz;
  const payload: Row = buildInvoicePayload({
    businessId: business.id,
    outletId: business.outletId,
    lines: [{ unitPricePaise: rupees * 100, gstRate: 0, description: "Groceries" }],
    customerId,
    customer: { name: "Khata customer" },
  });
  const credit = (opts.credit ?? rupees) * 100;
  payload.payments = [
    ...(rupees * 100 - credit > 0 ? [{ mode: "cash", amount_paise: rupees * 100 - credit }] : []),
    ...(credit > 0 ? [{ mode: "credit", amount_paise: credit }] : []),
  ];
  const r = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: opts.actor ?? business.ownerId, p: JSON.stringify(payload) }));
  return { id: r.invoice_id as string, number: r.invoice_number as string };
}

function receive(user: string, customerId: string, rupees: number, over: Record<string, unknown> = {}) {
  return rpc<Row>(user, "receive_customer_payment", {
    p: JSON.stringify({ customer_id: customerId, outlet_id: biz.outletId, amount_paise: rupees * 100, mode: "upi", client_uuid: randomUUID(), ...over }),
  });
}

async function balance(customerId: string): Promise<number> {
  return Number((await db.query<{ b: string }>(`select public.khata_balance_of($1) as b`, [customerId])).rows[0].b);
}

async function due(table: "sales_invoices" | "khata_entries", id: string): Promise<number> {
  return Number((await db.query<{ d: string }>(`select amount_due_paise as d from public.${table} where id = $1`, [id])).rows[0].d);
}

async function summary(customerId: string, user = owner): Promise<Row> {
  return rpc(user, "khata_customer_summary", { p_customer_id: customerId });
}

async function statement(customerId: string, from = daysFromToday(-120)): Promise<Row> {
  return rpc(owner, "khata_statement", { p_customer_id: customerId, p_from: from, p_to: today });
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "gupta@kirana.in", "Mr Gupta");
  cashier = await createUser(db, "ankit@kirana.in", "Ankit");
  outsider = await createUser(db, "other@shop.in", "Other owner");
  biz = await createBusiness(db, owner, { name: "Gupta General Store", prefix: "G" });
  other = await createBusiness(db, outsider, { name: "Other Shop", prefix: "O", gstin: "27AAACR5055K1Z6" });
  await addMember(db, biz, cashier, "cashier");
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
}, 600_000);

describe("D17 Sharma family: opening balance, unknown UPI, bounced cheque, limit hit exactly then crossed", () => {
  let sharma: string;
  let opening: string;
  let unmatched: string;
  let cheque: Row;

  beforeAll(async () => {
    sharma = await customer("Sharma family", "+919835011447");
    await rpc(owner, "set_khata_credit_limit", { p_customer_id: sharma, p_limit_paise: 10000_00 });
    await rpc(owner, "set_khata_block_over_limit", { p_business_id: biz.id, p_block: true });
    opening = await rpc(owner, "set_khata_opening_balance", { p_customer_id: sharma, p_amount_paise: 6850_00, p_date: daysFromToday(-80), p_note: "Paper bahi" });
    await bill(sharma, 1240, { actor: cashier });
    await bill(sharma, 1780, { actor: cashier });
    expect(await balance(sharma)).toBe(9870_00);
  });

  it("an unknown UPI credit is parked, not put on anyone's khata", async () => {
    const r = await rpc<Row>(cashier, "park_unmatched_receipt", {
      p: JSON.stringify({ outlet_id: biz.outletId, amount_paise: 2000_00, mode: "upi", payer_name: "ROHIT S", client_uuid: randomUUID() }),
    });
    unmatched = r.id;
    expect(await balance(sharma)).toBe(9870_00);
    const open = await asUser(db, cashier, (s) => s.query(`select status, payer_name, amount_paise from public.unmatched_receipts where business_id = $1`, [biz.id]));
    expect(open).toEqual([{ status: "open", payer_name: "ROHIT S", amount_paise: 200000 }]);
    // Another shop cannot see or match it.
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.unmatched_receipts`))).toEqual([]);
    const stranger = await customer("Stranger", "+919900000001", other);
    await expectError(rpc(outsider, "match_unmatched_receipt", { p_id: unmatched, p: JSON.stringify({ customer_id: stranger, client_uuid: randomUUID() }) }), /Not allowed/);
    // Only the owner or a manager can close it as "not ours".
    await expectError(rpc(cashier, "close_unmatched_receipt", { p_id: unmatched, p_note: "sent back" }), /owner or a manager/);
  });

  it("matched later to the Sharma khata: it settles the opening balance (oldest first), dated the day it came", async () => {
    const r = await rpc<Row>(owner, "match_unmatched_receipt", { p_id: unmatched, p: JSON.stringify({ customer_id: sharma, client_uuid: randomUUID() }) });
    expect(r.receipt_number).toMatch(/^RCPT\//);
    expect(await due("khata_entries", opening)).toBe(4850_00);
    expect(await balance(sharma)).toBe(7870_00);
    const receipt = (await db.query<Row>(`select payer_name, mode, receipt_date::text as d from public.customer_receipts where id = $1`, [r.receipt_id])).rows[0];
    expect(receipt).toEqual({ payer_name: "ROHIT S", mode: "upi", d: today });
    await expectError(
      rpc(owner, "match_unmatched_receipt", { p_id: unmatched, p: JSON.stringify({ customer_id: await customer("Someone", "+919900000002"), client_uuid: randomUUID() }) }),
      /already matched/,
    );
  });

  it("a cheque is shown but not counted until it clears: the limit check uses ₹8,850, not ₹3,850", async () => {
    await bill(sharma, 980, { actor: cashier });
    expect(await balance(sharma)).toBe(8850_00);
    cheque = await receive(cashier, sharma, 5000, { mode: "cheque", reference: "118822 SBI", cheque_pending: true });
    expect(cheque.cheque_pending).toBe(true);
    expect(Number(cheque.unapplied_paise)).toBe(0);
    expect(await balance(sharma)).toBe(8850_00);
    expect(await due("khata_entries", opening)).toBe(4850_00);
    const s = await summary(sharma);
    expect(Number(s.pending_cheque_paise)).toBe(5000_00);
    expect(s.pending_cheques.map((c: Row) => c.reference)).toEqual(["118822 SBI"]);
    const st = await statement(sharma);
    const row = st.rows.find((x: Row) => x.kind === "cheque_pending");
    expect(row).toMatchObject({ debit_paise: 0, credit_paise: 0, pending_paise: 5000_00 });
    expect(Number(st.closing_paise)).toBe(8850_00);
  });

  it("only the owner or a manager marks it bounced; nothing had been settled, the opening keeps its October date", async () => {
    await expectError(rpc(cashier, "bounce_khata_cheque", { p_receipt_id: cheque.receipt_id, p: JSON.stringify({ charge_paise: 250_00 }) }), /owner or a manager/);
    const r = await rpc<Row>(owner, "bounce_khata_cheque", { p_receipt_id: cheque.receipt_id, p: JSON.stringify({ charge_paise: 250_00 }) });
    expect(r.was_counted).toBe(false);
    expect(r.reopened).toEqual([]);
    expect(await balance(sharma)).toBe(9100_00);
    const s = await summary(sharma);
    expect(s.open_items[0]).toMatchObject({ kind: "opening", date: daysFromToday(-80), due_paise: 4850_00 });
    expect(Number(s.pending_cheque_paise)).toBe(0);
    expect(s.bounced_cheques).toHaveLength(1);
    // The charge is a plain khata entry (no GST) and becomes next time's default.
    const charge = (await db.query<Row>(`select kind, amount_paise, note from public.khata_entries where id = $1`, [r.charge_entry_id])).rows[0];
    expect(charge).toEqual({ kind: "debit", amount_paise: 25000, note: "Cheque bounce charge (cheque 118822 SBI)" });
    expect(Number(s.cheque_bounce_charge_paise)).toBe(250_00);
    await expectError(rpc(owner, "bounce_khata_cheque", { p_receipt_id: cheque.receipt_id, p: "{}" }), /already marked returned/);
    await expectError(rpc(owner, "clear_khata_cheque", { p_receipt_id: cheque.receipt_id }), /already marked returned/);
  });

  it("a bill that lands exactly on ₹10,000 is allowed for the cashier; ₹150 more is refused with rupees written properly", async () => {
    await bill(sharma, 1300, { actor: cashier, credit: 900 });
    expect(await balance(sharma)).toBe(10000_00);
    await expectError(bill(sharma, 150, { actor: cashier }), /takes the khata to ₹10,150\.00 \(limit ₹10,000\.00\)/);
    // The owner may (and it is logged as an override).
    const b = await bill(sharma, 150, { actor: owner });
    expect(await balance(sharma)).toBe(10150_00);
    const log = (await db.query<Row>(`select actor_id, after from public.audit_log where action = 'khata.over_limit' and entity_id = $1`, [b.id])).rows[0];
    expect(log.actor_id).toBe(owner);
    expect(log.after).toMatchObject({ allowed_by: "owner_or_manager", after_paise: 1015000, limit_paise: 1000000, over_by_paise: 15000 });
  });

  it("open items oldest first add up to ₹10,150; the statement shows the cheque returned and the charge", async () => {
    const s = await summary(sharma);
    expect(s.open_items.map((i: Row) => Number(i.due_paise))).toEqual([4850_00, 1240_00, 1780_00, 980_00, 250_00, 900_00, 150_00]);
    const st = await statement(sharma);
    expect(Number(st.closing_paise)).toBe(10150_00);
    expect(Number(st.balance_now_paise)).toBe(10150_00);
    const bounced = st.rows.find((x: Row) => x.kind === "cheque_bounced");
    expect(bounced).toMatchObject({ debit_paise: 0, credit_paise: 0, note: "118822 SBI" });
    expect(bounced.cheque).toMatchObject({ status: "bounced", was_counted: false });
    const flags = await asUser(db, owner, (s2) => s2.query(`select * from public.khata_dues_flags($1)`, [biz.id]));
    expect(flags.find((f: Row) => f.customer_id === sharma)).toMatchObject({ bounced_cheques: 1 });
  });

  it("a bill that goes over the limit while only warning is logged too", async () => {
    await rpc(owner, "set_khata_block_over_limit", { p_business_id: biz.id, p_block: false });
    const b = await bill(sharma, 100, { actor: cashier });
    const log = (await db.query<Row>(`select after from public.audit_log where action = 'khata.over_limit' and entity_id = $1`, [b.id])).rows[0];
    expect(log.after.allowed_by).toBe("warning_only");
  });
});

describe("D12 Sai Constructions: the cheque counts only when it clears, then settles the oldest bills", () => {
  let sai: string, nov12: string, nov28: { id: string; number: string };

  beforeAll(async () => {
    sai = await customer("Sai Constructions", "+919822000012");
    await rpc(owner, "set_khata_credit_limit", { p_customer_id: sai, p_limit_paise: 50000_00 });
    nov12 = await rpc(owner, "set_khata_opening_balance", { p_customer_id: sai, p_amount_paise: 18700_00, p_date: daysFromToday(-38) });
    nov28 = await bill(sai, 22500);
  });

  it("an uncleared ₹30,000 cheque does not lower the balance the limit uses", async () => {
    const r = await receive(cashier, sai, 30000, { mode: "cheque", reference: "004512", cheque_pending: true, receipt_date: daysFromToday(-1) });
    expect(await balance(sai)).toBe(41200_00);
    expect(Number(r.balance_after_paise)).toBe(41200_00);
    // 41,200 + 37,264 = 78,464 > 50,000: still over (the cheque is not counted).
    const status = await summary(sai, cashier);
    expect(Number(status.balance_paise) + 37264_00).toBeGreaterThan(Number(status.credit_limit_paise));
    await expectError(rpc(cashier, "clear_khata_cheque", { p_receipt_id: r.receipt_id }), /owner or a manager/);
    await expectError(rpc(owner, "clear_khata_cheque", { p_receipt_id: r.receipt_id, p_cleared_on: daysFromToday(-3) }), /Pick the day the cheque cleared/);

    const cleared = await rpc<Row>(owner, "clear_khata_cheque", { p_receipt_id: r.receipt_id, p_cleared_on: today });
    expect(Number(cleared.balance_after_paise)).toBe(11200_00);
    expect(await due("khata_entries", nov12)).toBe(0);
    expect(await due("sales_invoices", nov28.id)).toBe(11200_00);
    // The bill payment is dated the day the money cleared.
    const pay = (await db.query<Row>(`select received_on::text as d, mode, reference from public.sales_payments where invoice_id = $1 and is_collection`, [nov28.id])).rows[0];
    expect(pay).toMatchObject({ d: today, mode: "bank_transfer" });
    expect(pay.reference).toContain("cheque 004512");
    const st = await statement(sai);
    const receipt = st.rows.find((x: Row) => x.kind === "receipt");
    expect(receipt).toMatchObject({ date: today, credit_paise: 30000_00 });
    expect(receipt.cheque).toMatchObject({ status: "cleared", received_on: daysFromToday(-1), cleared_on: today });
    expect(Number(st.closing_paise)).toBe(11200_00);
    const printed = await rpc<Row>(owner, "khata_receipt", { p_receipt_id: r.receipt_id });
    expect(printed).toMatchObject({ cheque_status: "cleared", cheque_cleared_on: today });
  });

  it("a cheque that had cleared and then comes back reopens exactly what it settled, with the old dates", async () => {
    const r = (await db.query<Row>(`select id from public.customer_receipts where customer_id = $1 and mode = 'cheque'`, [sai])).rows[0];
    const bounced = await rpc<Row>(owner, "bounce_khata_cheque", { p_receipt_id: r.id, p: "{}" });
    expect(bounced.was_counted).toBe(true);
    expect(bounced.reopened.map((x: Row) => [x.label, Number(x.amount_paise)])).toEqual([
      ["Opening balance", 18700_00],
      [nov28.number, 11300_00],
    ]);
    expect(await balance(sai)).toBe(41200_00);
    expect(await due("khata_entries", nov12)).toBe(18700_00);
    expect(await due("sales_invoices", nov28.id)).toBe(22500_00);
    const reversals = await asUser(db, owner, (s) => s.query(`select amount_paise from public.khata_payment_reversals where receipt_id = $1 order by amount_paise`, [r.id]));
    expect(reversals.map((x: Row) => Number(x.amount_paise))).toEqual([11300_00, 18700_00]);
    const st = await statement(sai);
    expect(st.rows.find((x: Row) => x.kind === "cheque_bounced")).toMatchObject({ debit_paise: 30000_00 });
    expect(Number(st.closing_paise)).toBe(41200_00);
    expect((await summary(sai)).open_items[0]).toMatchObject({ kind: "opening", date: daysFromToday(-38) });
  });
});

describe("a cheque saved the old way (counted at once) can still be bounced", () => {
  it("old callers keep the old behaviour; the bounce gives every item back", async () => {
    const mehta = await customer("Mehta", "+919822000099");
    const b1 = await bill(mehta, 500);
    const b2 = await bill(mehta, 700);
    const r = await receive(cashier, mehta, 1000, { mode: "cheque", reference: "77" });
    expect(r.cheque_pending).toBe(false);
    expect(await due("sales_invoices", b1.id)).toBe(0);
    expect(await due("sales_invoices", b2.id)).toBe(200_00);
    const out = await rpc<Row>(owner, "bounce_khata_cheque", { p_receipt_id: r.receipt_id, p: JSON.stringify({ charge_paise: 100_00 }) });
    expect(out.was_counted).toBe(true);
    expect(await due("sales_invoices", b1.id)).toBe(500_00);
    expect(await due("sales_invoices", b2.id)).toBe(700_00);
    expect(await balance(mehta)).toBe(1300_00);
    const st = await statement(mehta);
    expect(Number(st.closing_paise)).toBe(1300_00);
    // Cash is not a cheque.
    const cash = await receive(cashier, mehta, 10, { mode: "cash" });
    await expectError(rpc(owner, "bounce_khata_cheque", { p_receipt_id: cash.receipt_id, p: "{}" }), /not a cheque/);
  });

  it("receipts still cannot be edited by hand", async () => {
    const r = (await db.query<Row>(`select id from public.customer_receipts limit 1`)).rows[0];
    await expectError(asService(db, (s) => s.query(`update public.customer_receipts set amount_paise = 1 where id = $1`, [r.id])), /cannot be edited/);
    await expectError(
      asService(db, (s) => s.query(`update public.customer_receipts set cheque_status = 'pending' where id = $1`, [r.id])),
      /already been marked|cannot settle/,
    );
  });
});
