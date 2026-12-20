import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, manager: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let today: string, fy: string;

// ── helpers ─────────────────────────────────────────────────────────────────

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function customer(name: string, phone: string, business = biz): Promise<string> {
  const r = await db.query<{ id: string }>(
    `insert into public.customers (business_id, name, phone) values ($1, $2, $3) returning id`,
    [business.id, name, phone],
  );
  return r.rows[0].id;
}

function daysFromToday(days: number): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A bill made at the POS. `credit` = how much goes on the khata (default: all of it). */
async function bill(
  customerId: string | null,
  rupees: number | PayloadLine[],
  opts: { actor?: string; credit?: number; source?: "pos_online" | "pos_offline"; deviceId?: string; invoiceNumber?: string; business?: TestBusiness } = {},
): Promise<{ id: string; number: string; total: number }> {
  const business = opts.business ?? biz;
  const lines: PayloadLine[] = typeof rupees === "number" ? [{ unitPricePaise: rupees * 100, gstRate: 5, description: "Groceries" }] : rupees;
  const payload = buildInvoicePayload({
    businessId: business.id,
    outletId: business.outletId,
    lines,
    customerId,
    customer: customerId ? { name: "Khata customer" } : {},
    source: opts.source,
    deviceId: opts.deviceId,
    invoiceNumber: opts.invoiceNumber,
  });
  const total = payload.total_paise;
  const credit = opts.credit === undefined ? total : opts.credit * 100;
  payload.payments = [
    ...(total - credit > 0 ? [{ mode: "cash", amount_paise: total - credit }] : []),
    ...(credit > 0 ? [{ mode: "credit", amount_paise: credit }] : []),
  ];
  const r = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: opts.actor ?? business.ownerId, p: JSON.stringify(payload) }));
  return { id: r.invoice_id, number: r.invoice_number, total };
}

function receive(user: string, customerId: string, rupees: number, over: Record<string, unknown> = {}) {
  return rpc<{ receipt_id: string; receipt_number: string; duplicate: boolean; unapplied_paise: number; balance_after_paise: number }>(
    user,
    "receive_customer_payment",
    {
      p: JSON.stringify({
        customer_id: customerId,
        outlet_id: biz.outletId,
        amount_paise: rupees * 100,
        mode: "upi",
        client_uuid: randomUUID(),
        ...over,
      }),
    },
  );
}

async function due(invoiceId: string): Promise<number> {
  return Number((await db.query<{ d: string }>(`select amount_due_paise as d from public.sales_invoices where id = $1`, [invoiceId])).rows[0].d);
}

async function balance(customerId: string): Promise<number> {
  return Number((await db.query<{ b: string }>(`select public.khata_balance_of($1) as b`, [customerId])).rows[0].b);
}

async function statement(customerId: string, from: string, to = today, user = owner): Promise<Row> {
  return rpc(user, "khata_statement", { p_customer_id: customerId, p_from: from, p_to: to });
}

async function dues(asOf: string | null = null, user = owner, business = biz): Promise<Row[]> {
  return asUser(db, user, (s) => s.query(`select * from public.khata_dues($1, $2)`, [business.id, asOf]));
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@kirana.in", "Owner");
  manager = await createUser(db, "manager@kirana.in", "Manager");
  cashier = await createUser(db, "cashier@kirana.in", "Cashier");
  outsider = await createUser(db, "outsider@other.in", "Outsider");
  biz = await createBusiness(db, owner, { name: "Patil Kirana", prefix: "K" });
  other = await createBusiness(db, outsider, { name: "Other Shop", prefix: "O", gstin: "27AAACR5055K1Z6" });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
  fy = (await db.query<{ fy: string }>(`select public.financial_year(public.ist_today()) as fy`)).rows[0].fy;
});

// ── The case from the brief ─────────────────────────────────────────────────

describe("Mrs Sharma's khata: opening balance, three credit bills, one UPI payment", () => {
  let sharma: string;
  let b540: { id: string }, b1210: { id: string }, b800: { id: string };
  const opening = () => daysFromToday(-18);

  beforeAll(async () => {
    sharma = await customer("Mrs Sharma", "+919876500001");
  });

  it("only the owner or a manager sets the opening balance, once", async () => {
    await expectError(
      rpc(cashier, "set_khata_opening_balance", { p_customer_id: sharma, p_amount_paise: 2350_00, p_date: opening() }),
      /Only the owner or a manager/,
    );
    await expectError(
      rpc(owner, "set_khata_opening_balance", { p_customer_id: sharma, p_amount_paise: 2350_00, p_date: daysFromToday(1) }),
      /today or earlier/,
    );
    await rpc(owner, "set_khata_opening_balance", { p_customer_id: sharma, p_amount_paise: 2350_00, p_date: opening(), p_note: "Old bahi" });
    await expectError(
      rpc(manager, "set_khata_opening_balance", { p_customer_id: sharma, p_amount_paise: 100_00, p_date: opening() }),
      /already set \(₹2350\.00/,
    );
    expect(await balance(sharma)).toBe(2350_00);
  });

  it("credit bills add to the balance", async () => {
    b540 = await bill(sharma, 540, { actor: cashier });
    b1210 = await bill(sharma, 1210, { actor: cashier });
    b800 = await bill(sharma, 800, { actor: cashier });
    expect(await due(b540.id)).toBe(540_00);
    expect(await balance(sharma)).toBe(4900_00);
  });

  it("₹3,000 by UPI clears the opening balance and ₹540, puts ₹110 on ₹1,210, leaves ₹1,900", async () => {
    const r = await receive(cashier, sharma, 3000, { reference: "UTR998877" });
    expect(r.receipt_number).toBe(`RCPT/${fy}/00001`);
    expect(r.duplicate).toBe(false);
    expect(Number(r.unapplied_paise)).toBe(0);
    expect(Number(r.balance_after_paise)).toBe(1900_00);

    expect(await due(b540.id)).toBe(0);
    expect(await due(b1210.id)).toBe(1100_00);
    expect(await due(b800.id)).toBe(800_00);
    const openingRow = (await db.query<Row>(`select * from public.khata_entries where customer_id = $1 and kind = 'opening'`, [sharma])).rows[0];
    expect(Number(openingRow.amount_due_paise)).toBe(0);
    expect(await balance(sharma)).toBe(1900_00);

    // Same rows as the per-bill "Record payment": a collection on each bill, dated the receipt date.
    const pays = (
      await db.query<Row>(
        `select sp.invoice_id, sp.mode, sp.amount_paise::int as amt, sp.is_collection, sp.received_on::text as on, sp.reference
         from public.sales_payments sp where sp.invoice_id = any($1) and sp.is_collection order by amt`,
        [[b540.id, b1210.id, b800.id]],
      )
    ).rows;
    expect(pays.map((p) => [p.invoice_id, p.mode, p.amt, p.on])).toEqual([
      [b1210.id, "upi", 110_00, today],
      [b540.id, "upi", 540_00, today],
    ]);
    expect(pays[0].reference).toBe(`Receipt RCPT/${fy}/00001 · UTR998877`);

    const allocations = (await db.query<Row>(`select amount_paise::int as amt from public.khata_allocations where receipt_id = $1 order by created_at, amt desc`, [r.receipt_id])).rows;
    expect(allocations.map((a) => a.amt).sort((a, b) => b - a)).toEqual([2350_00, 540_00, 110_00]);

    const audit = (await db.query<Row>(`select * from public.audit_log where action = 'khata.payment_received' and entity_id = $1`, [r.receipt_id])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_id).toBe(cashier);
  });

  it("the statement shows each item with a running balance that ends at what is owed", async () => {
    const s = await statement(sharma, daysFromToday(-30));
    expect(Number(s.opening_paise)).toBe(0);
    expect(s.rows.map((r: Row) => [r.kind, Number(r.debit_paise), Number(r.credit_paise), Number(r.balance_paise)])).toEqual([
      ["opening", 2350_00, 0, 2350_00],
      ["bill", 540_00, 0, 2890_00],
      ["bill", 1210_00, 0, 4100_00],
      ["bill", 800_00, 0, 4900_00],
      ["receipt", 0, 3000_00, 1900_00],
    ]);
    expect(Number(s.closing_paise)).toBe(1900_00);
    expect(Number(s.balance_now_paise)).toBe(1900_00);
    const receipt = s.rows[4];
    expect(receipt.ref).toBe(`RCPT/${fy}/00001`);
    expect(receipt.settles.map((x: Row) => Number(x.amount_paise))).toEqual([2350_00, 540_00, 110_00]);
    expect(receipt.settles[0].label).toBe("Opening balance");

    // A period that starts after the opening balance carries it in as the opening figure.
    const later = await statement(sharma, daysFromToday(-1));
    expect(Number(later.opening_paise)).toBe(2350_00);
    expect(later.rows).toHaveLength(4);
    expect(Number(later.closing_paise)).toBe(1900_00);
  });

  it("ageing puts what is owed in the right buckets", async () => {
    const now = (await dues()).find((r) => r.customer_id === sharma)!;
    expect(Number(now.balance_paise)).toBe(1900_00);
    expect(Number(now.age_0_30_paise)).toBe(1900_00);
    expect(now.oldest_due_date).toBeTruthy();

    // 45 days on: both bills are 31-60 days old.
    const later = (await dues(daysFromToday(45))).find((r) => r.customer_id === sharma)!;
    expect([later.age_0_30_paise, later.age_31_60_paise, later.age_61_90_paise, later.age_90_plus_paise].map(Number)).toEqual([0, 1900_00, 0, 0]);
    const muchLater = (await dues(daysFromToday(120))).find((r) => r.customer_id === sharma)!;
    expect(Number(muchLater.age_90_plus_paise)).toBe(1900_00);
  });

  it("with a ₹5,000 limit a new ₹3,500 khata bill is over the limit (a warning unless the business blocks)", async () => {
    await expectError(rpc(cashier, "set_khata_credit_limit", { p_customer_id: sharma, p_limit_paise: 5000_00 }), /Only the owner or a manager/);
    await rpc(manager, "set_khata_credit_limit", { p_customer_id: sharma, p_limit_paise: 5000_00 });
    const summary = await rpc(cashier, "khata_customer_summary", { p_customer_id: sharma });
    expect(Number(summary.balance_paise)).toBe(1900_00);
    expect(Number(summary.credit_limit_paise)).toBe(5000_00);
    expect(summary.block_over_limit).toBe(false);
    expect(Number(summary.balance_paise) + 3500_00).toBeGreaterThan(Number(summary.credit_limit_paise));
    expect(summary.open_items.map((i: Row) => [i.kind, Number(i.due_paise)])).toEqual([
      ["invoice", 1100_00],
      ["invoice", 800_00],
    ]);

    // Owner turns blocking on: the cashier's bill is refused, the owner's goes through.
    await expectError(rpc(cashier, "set_khata_block_over_limit", { p_business_id: biz.id, p_block: true }), /Only the owner/);
    await rpc(owner, "set_khata_block_over_limit", { p_business_id: biz.id, p_block: true });
    await expectError(bill(sharma, 3500, { actor: cashier }), /takes the khata to ₹5,400\.00 \(limit ₹5,000\.00\)/);
    // Half paid now keeps it under the limit.
    const half = await bill(sharma, 3500, { actor: cashier, credit: 1750 });
    expect(await due(half.id)).toBe(1750_00);
    const byOwner = await bill(sharma, 3500, { actor: owner });
    expect(await due(byOwner.id)).toBe(3500_00);
    await rpc(owner, "set_khata_block_over_limit", { p_business_id: biz.id, p_block: false });
    expect(await balance(sharma)).toBe(1900_00 + 1750_00 + 3500_00);
  });
});

// ── Advance, cancellation, manual pick ──────────────────────────────────────

describe("money left over and cancelled bills", () => {
  it("extra money stays as an advance and the next khata bill uses it", async () => {
    const ravi = await customer("Ravi", "+919876500002");
    const r = await receive(owner, ravi, 1000, { mode: "cash" });
    expect(Number(r.unapplied_paise)).toBe(1000_00);
    expect(await balance(ravi)).toBe(-1000_00);

    const first = await bill(ravi, 600);
    expect(await due(first.id)).toBe(0);
    const pay = (await db.query<Row>(`select mode, amount_paise::int as amt, is_collection, received_on::text as on from public.sales_payments where invoice_id = $1 and is_collection`, [first.id])).rows;
    expect(pay).toEqual([{ mode: "cash", amt: 600_00, is_collection: true, on: today }]);
    expect(await balance(ravi)).toBe(-400_00);

    const second = await bill(ravi, 700);
    expect(await due(second.id)).toBe(300_00);
    expect(await balance(ravi)).toBe(300_00);
    const receipt = (await db.query<Row>(`select unapplied_paise::int as u from public.customer_receipts where id = $1`, [r.receipt_id])).rows[0];
    expect(receipt.u).toBe(0);

    // A bill paid in full at the counter leaves the advance alone.
    const third = await receive(owner, ravi, 500, { mode: "cash" });
    expect(Number(third.unapplied_paise)).toBe(200_00);
    await bill(ravi, 100, { credit: 0 });
    expect(await balance(ravi)).toBe(-200_00);

    const s = await statement(ravi, daysFromToday(-1));
    expect(Number(s.closing_paise)).toBe(-200_00);
    expect(Number(s.balance_now_paise)).toBe(-200_00);
  });

  it("cancelling a bill a receipt had paid gives the money back to the account", async () => {
    const meena = await customer("Meena", "+919876500003");
    const x = await bill(meena, 500);
    const y = await bill(meena, 300);
    const r = await receive(owner, meena, 500);
    expect(await due(x.id)).toBe(0);
    expect(await due(y.id)).toBe(300_00);

    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: x.id, p_reason: "Wrong customer" });
    // The ₹500 now pays Y (₹300) and ₹200 stays as advance.
    expect(await due(y.id)).toBe(0);
    expect(await balance(meena)).toBe(-200_00);
    const alloc = (await db.query<Row>(`select invoice_id, reversed_at is not null as reversed, amount_paise::int as amt from public.khata_allocations where receipt_id = $1 order by created_at`, [r.receipt_id])).rows;
    expect(alloc).toEqual([
      { invoice_id: x.id, reversed: true, amt: 500_00 },
      { invoice_id: y.id, reversed: false, amt: 300_00 },
    ]);
    const s = await statement(meena, daysFromToday(-1));
    expect(s.rows.map((row: Row) => row.kind)).toEqual(["bill", "receipt"]);
    expect(Number(s.closing_paise)).toBe(-200_00);
  });

  it("a payment can settle picked bills first, then the oldest", async () => {
    const dev = await customer("Dev", "+919876500004");
    const p = await bill(dev, 100);
    const q = await bill(dev, 200);
    await receive(owner, dev, 250, { picks: [{ kind: "invoice", id: q.id }] });
    expect(await due(q.id)).toBe(0);
    expect(await due(p.id)).toBe(50_00);

    const z = await bill(dev, 400);
    await receive(owner, dev, 100, { picks: [{ kind: "invoice", id: z.id, amount_paise: 60_00 }] });
    expect(await due(z.id)).toBe(340_00);
    expect(await due(p.id)).toBe(10_00);

    const otherCustomer = await customer("Someone else", "+919876500005");
    const theirs = await bill(otherCustomer, 50);
    await expectError(receive(owner, dev, 10, { picks: [{ kind: "invoice", id: theirs.id }] }), /not on this customer's khata/);
  });

  it("a retried save never records the money twice", async () => {
    const asha = await customer("Asha", "+919876500006");
    await bill(asha, 900);
    const clientUuid = randomUUID();
    const first = await receive(cashier, asha, 400, { client_uuid: clientUuid });
    const again = await receive(cashier, asha, 400, { client_uuid: clientUuid });
    expect(again.duplicate).toBe(true);
    expect(again.receipt_id).toBe(first.receipt_id);
    expect(await balance(asha)).toBe(500_00);
    const count = (await db.query<Row>(`select count(*)::int as n from public.customer_receipts where customer_id = $1`, [asha])).rows[0].n;
    expect(count).toBe(1);
  });

  it("checks the amount, mode, date and who may take money", async () => {
    const c = await customer("Checks", "+919876500007");
    await expectError(receive(cashier, c, 0), /more than zero/);
    await expectError(receive(cashier, c, 10, { mode: "credit" }), /Choose how the money was paid/);
    await expectError(receive(cashier, c, 10, { receipt_date: daysFromToday(2) }), /future/);
    await expectError(receive(outsider, c, 10), /not allowed/);
    await expectError(receive(cashier, c, 10, { outlet_id: other.outletId }), /not allowed/);
    // A cheque is kept as a cheque on the receipt and as a bank payment on the bill.
    const b = await bill(c, 300);
    const r = await receive(cashier, c, 300, { mode: "cheque", reference: "004512" });
    const rec = (await db.query<Row>(`select mode from public.customer_receipts where id = $1`, [r.receipt_id])).rows[0];
    expect(rec.mode).toBe("cheque");
    const pay = (await db.query<Row>(`select mode, reference from public.sales_payments where invoice_id = $1 and is_collection`, [b.id])).rows[0];
    expect(pay.mode).toBe("bank_transfer");
    expect(pay.reference).toMatch(/· cheque 004512$/);
  });
});

// ── Corrections, returns, per-bill payments ─────────────────────────────────

describe("corrections and returns keep the statement and the balance in step", () => {
  it("debit and credit corrections", async () => {
    const c = await customer("Correction", "+919876500008");
    await rpc(owner, "set_khata_opening_balance", { p_customer_id: c, p_amount_paise: 1000_00, p_date: daysFromToday(-40) });
    await expectError(
      rpc(cashier, "add_khata_adjustment", { p_customer_id: c, p_direction: "credit", p_amount_paise: 100_00, p_date: today, p_note: "Old error" }),
      /Only the owner or a manager/,
    );
    await expectError(
      rpc(owner, "add_khata_adjustment", { p_customer_id: c, p_direction: "credit", p_amount_paise: 100_00, p_date: today, p_note: "" }),
      /reason/,
    );
    await expectError(
      rpc(owner, "add_khata_adjustment", { p_customer_id: c, p_direction: "credit", p_amount_paise: 1500_00, p_date: today, p_note: "Too much" }),
      /up to ₹1000\.00 of the old balance/,
    );
    await rpc(owner, "add_khata_adjustment", { p_customer_id: c, p_direction: "credit", p_amount_paise: 150_00, p_date: today, p_note: "Old bahi was wrong" });
    expect(await balance(c)).toBe(850_00);

    // A bounced cheque: the receipt stays, a debit puts the money back on the khata.
    const r = await receive(owner, c, 850, { mode: "cheque", reference: "111" });
    expect(await balance(c)).toBe(0);
    await rpc(owner, "add_khata_adjustment", { p_customer_id: c, p_direction: "debit", p_amount_paise: 850_00, p_date: today, p_note: "Cheque 111 bounced" });
    expect(await balance(c)).toBe(850_00);

    const s = await statement(c, daysFromToday(-60));
    expect(s.rows.map((row: Row) => [row.kind, Number(row.debit_paise), Number(row.credit_paise)])).toEqual([
      ["opening", 1000_00, 0],
      ["credit", 0, 150_00],
      ["receipt", 0, 850_00],
      ["debit", 850_00, 0],
    ]);
    expect(Number(s.closing_paise)).toBe(850_00);
    expect(r.receipt_number).toMatch(new RegExp(`^RCPT/${fy}/\\d{5}$`));
  });

  it("a return on a khata bill lowers what is owed; a per-bill payment shows on the statement", async () => {
    const c = await customer("Returns", "+919876500009");
    const b = await bill(c, [
      { unitPricePaise: 800_00, gstRate: 5, description: "Atta" },
      { unitPricePaise: 620_00, gstRate: 5, description: "Ghee" },
    ]);
    expect(await due(b.id)).toBe(1420_00);
    const ghee = (await db.query<Row>(`select id from public.sales_invoice_items where invoice_id = $1 and description = 'Ghee'`, [b.id])).rows[0].id;
    await rpc(owner, "create_credit_note", {
      p_invoice_id: b.id,
      p_items: JSON.stringify([{ invoice_item_id: ghee, quantity: 1 }]),
      p_reason: "Wrong brand",
      p_restock: false,
      p_refund_mode: "cash",
    });
    expect(await due(b.id)).toBe(800_00);
    await rpc(owner, "record_sale_collection", { p_invoice_id: b.id, p_mode: "cash", p_amount_paise: 300_00 });
    expect(await balance(c)).toBe(500_00);

    const s = await statement(c, today);
    expect(s.rows.map((row: Row) => [row.kind, Number(row.debit_paise), Number(row.credit_paise), Number(row.balance_paise)])).toEqual([
      ["bill", 1420_00, 0, 1420_00],
      ["return", 0, 620_00, 800_00],
      ["bill_payment", 0, 300_00, 500_00],
    ]);
    expect(s.rows[1].against).toBe(b.number);
    expect(Number(s.rows[1].taxable_paise)).toBe(-590_48);
  });

  it("a bill partly paid at the counter shows the bill and what was paid", async () => {
    const c = await customer("Part paid", "+919876500010");
    await bill(c, 1171, { credit: 171 });
    const s = await statement(c, today);
    expect(s.rows.map((row: Row) => [row.kind, Number(row.debit_paise), Number(row.credit_paise), row.modes])).toEqual([["bill", 1171_00, 1000_00, "cash"]]);
    expect(Number(s.closing_paise)).toBe(171_00);
  });

  it("offline bills are never refused for the limit", async () => {
    const c = await customer("Offline", "+919876500011");
    await rpc(owner, "set_khata_credit_limit", { p_customer_id: c, p_limit_paise: 100_00 });
    await rpc(owner, "set_khata_block_over_limit", { p_business_id: biz.id, p_block: true });
    await expectError(bill(c, 500, { actor: cashier }), /limit ₹100\.00/);
    const key = "a".repeat(64);
    const deviceId = await rpc<string>(owner, "register_pos_device", { p_outlet_id: biz.outletId, p_name: "Till", p_prefix: "KT", p_device_key_hash: key });
    const offline = await bill(c, 500, { actor: cashier, source: "pos_offline", deviceId, invoiceNumber: `KT/${fy}/00001` });
    expect(await due(offline.id)).toBe(500_00);
    await rpc(owner, "set_khata_block_over_limit", { p_business_id: biz.id, p_block: false });
  });
});

// ── Linked payers ───────────────────────────────────────────────────────────

describe("linked payers", () => {
  it("other numbers can buy on the account; one number finds one account", async () => {
    const c = await customer("Office Account", "+919876500020");
    const otherCustomer = await customer("Other", "+919876500021");
    await asUser(db, cashier, (s) =>
      s.query(`insert into public.customer_linked_payers (business_id, customer_id, name, phone) values ($1, $2, 'Admin Priya', '+919811100001')`, [biz.id, c]),
    );
    await expectError(
      asUser(db, cashier, (s) =>
        s.query(`insert into public.customer_linked_payers (business_id, customer_id, name, phone) values ($1, $2, 'Dup', '+919876500021')`, [biz.id, c]),
      ),
      /already the number of customer Other/,
    );
    await expectError(
      asUser(db, cashier, (s) =>
        s.query(`insert into public.customer_linked_payers (business_id, customer_id, name, phone) values ($1, $2, 'Again', '+919811100001')`, [biz.id, otherCustomer]),
      ),
      /duplicate key|unique/,
    );
    const seen = await asUser(db, outsider, (s) => s.query(`select * from public.customer_linked_payers where business_id = $1`, [biz.id]));
    expect(seen).toHaveLength(0);
    await expectError(
      asUser(db, outsider, (s) =>
        s.query(`insert into public.customer_linked_payers (business_id, customer_id, name, phone) values ($1, $2, 'Spy', '+919811100009')`, [biz.id, c]),
      ),
      /row-level security/,
    );
  });
});

// ── Who owes me, receipts, links, RLS ───────────────────────────────────────

describe("reports, receipts and privacy", () => {
  it("who owes me lists only this business, with advances below zero", async () => {
    const rows = await dues();
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.every((r) => Number(r.balance_paise) !== 0)).toBe(true);
    expect(rows.some((r) => Number(r.balance_paise) < 0)).toBe(true);
    for (const r of rows) {
      const sum = Number(r.age_0_30_paise) + Number(r.age_31_60_paise) + Number(r.age_61_90_paise) + Number(r.age_90_plus_paise);
      if (Number(r.balance_paise) > 0) expect(sum).toBe(Number(r.balance_paise));
    }
    await expectError(dues(null, outsider, biz), /Not allowed/);
    expect(await dues(null, outsider, other)).toEqual([]);
  });

  it("a receipt can be read back with what it settled", async () => {
    const c = await customer("Receipt reader", "+919876500030");
    const b = await bill(c, 250);
    const r = await receive(cashier, c, 300, { payer_name: "Mr Reader" });
    const detail = await rpc(cashier, "khata_receipt", { p_receipt_id: r.receipt_id });
    expect(detail.number).toBe(r.receipt_number);
    expect(Number(detail.amount_paise)).toBe(300_00);
    expect(Number(detail.advance_paise)).toBe(50_00);
    expect(Number(detail.balance_after_paise)).toBe(-50_00);
    expect(detail.payer_name).toBe("Mr Reader");
    expect(detail.settled).toEqual([
      expect.objectContaining({ kind: "invoice", id: b.id, label: b.number, amount_paise: 250_00, reversed: false, due_now_paise: 0 }),
    ]);
    await expectError(rpc(outsider, "khata_receipt", { p_receipt_id: r.receipt_id }), /Not allowed/);
  });

  it("the statement link is made once, read by the server only, and can be turned off", async () => {
    const c = await customer("Linked", "+919876500031");
    await bill(c, 120);
    const token = await rpc<string>(cashier, "khata_share_token", { p_customer_id: c });
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(await rpc<string>(owner, "khata_share_token", { p_customer_id: c })).toBe(token);
    const page = await asService(db, (s) => s.rpc("khata_public_statement", { p_token: token, p_from: daysFromToday(-90), p_to: today }));
    expect(page.business.name).toBe("Patil Kirana");
    expect(Number(page.balance_now_paise)).toBe(120_00);
    await expectError(
      asUser(db, cashier, (s) => s.rpc("khata_public_statement", { p_token: token, p_from: today, p_to: today })),
      /permission denied/,
    );
    await rpc(owner, "khata_revoke_share_token", { p_customer_id: c });
    expect(await asService(db, (s) => s.rpc("khata_public_statement", { p_token: token, p_from: today, p_to: today }))).toBeNull();
  });

  it("another business sees nothing and can do nothing", async () => {
    const c = await customer("Private", "+919876500032");
    await bill(c, 75);
    await receive(owner, c, 75);
    for (const table of ["customer_receipts", "khata_entries", "khata_allocations", "customer_khata"]) {
      const rows = await asUser(db, outsider, (s) => s.query(`select * from public.${table} where business_id = $1`, [biz.id]));
      expect(rows, table).toHaveLength(0);
    }
    await expectError(asUser(db, owner, (s) => s.query(`select * from public.khata_receipt_counters`)), /permission denied/);
    await expectError(rpc(outsider, "khata_customer_summary", { p_customer_id: c }), /Not allowed/);
    await expectError(rpc(outsider, "khata_statement", { p_customer_id: c, p_from: today, p_to: today }), /Not allowed/);
    await expectError(rpc(outsider, "set_khata_credit_limit", { p_customer_id: c, p_limit_paise: 1 }), /Only the owner or a manager/);
    await expectError(rpc(outsider, "khata_share_token", { p_customer_id: c }), /Not allowed/);
    // Nobody writes money rows directly.
    await expectError(
      asUser(db, owner, (s) => s.query(`update public.customer_receipts set amount_paise = 1 where customer_id = $1`, [c])),
      /permission denied/,
    );
    await expectError(
      asService(db, (s) => s.query(`update public.customer_receipts set amount_paise = 1 where customer_id = $1`, [c])),
      /cannot be edited/,
    );
    await expectError(asService(db, (s) => s.query(`delete from public.customer_receipts where customer_id = $1`, [c])), /cannot be deleted/);
  });

  it("receipt numbers run per business", async () => {
    const theirs = await customer("Their customer", "+919876500040", other);
    const r = await asUser(db, outsider, (s) =>
      s.rpc("receive_customer_payment", {
        p: JSON.stringify({ customer_id: theirs, outlet_id: other.outletId, amount_paise: 100_00, mode: "cash", client_uuid: randomUUID() }),
      }),
    );
    expect(r.receipt_number).toBe(`RCPT/${fy}/00001`);
  });

  it("owners and managers have khata.manage; cashiers do not", async () => {
    const rows = (
      await db.query<Row>(
        `select r.system_key from public.role_permissions rp join public.roles r on r.id = rp.role_id
         where rp.permission = 'khata.manage' and r.business_id = $1 order by 1`,
        [biz.id],
      )
    ).rows;
    expect(rows.map((r) => r.system_key)).toEqual(["manager", "owner"]);
  });
});
