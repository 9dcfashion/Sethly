import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Corrections (20261221020000): value-only GST credit notes (D11 price drop) and commercial
// credit notes outside GST (D26 (c), after the section 34 deadline).
let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let tv: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function post(opts: {
  lines: PayloadLine[];
  customerId?: string | null;
  placeOfSupply?: string;
  payments?: (total: number) => Array<{ mode: string; amount_paise: number }>;
}): Promise<{ id: string; number: string; total: number; items: Row[] }> {
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: opts.lines,
    customerId: opts.customerId ?? null,
    customer: opts.customerId ? { name: "Customer" } : {},
    placeOfSupply: opts.placeOfSupply,
  });
  if (opts.payments) payload.payments = opts.payments(payload.total_paise);
  const r = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) }));
  const items = (await db.query<Row>(`select id, line_no, total_paise::int as total from public.sales_invoice_items where invoice_id = $1 order by line_no`, [r.invoice_id])).rows;
  return { id: r.invoice_id, number: r.invoice_number, total: payload.total_paise, items };
}

function valueNote(user: string, invoiceId: string, lines: Array<{ invoice_item_id: string; amount_paise: number }>, over: Record<string, unknown> = {}) {
  return rpc<Row>(user, "create_value_credit_note", {
    p_invoice_id: invoiceId,
    p: JSON.stringify({ client_uuid: randomUUID(), reason: "Price protection: price dropped", lines, refund_mode: "card", ...over }),
  });
}

async function stockOf(productId: string): Promise<number> {
  return Number((await db.query<{ q: string }>(`select coalesce(sum(quantity_delta), 0) as q from public.stock_movements where product_id = $1`, [productId])).rows[0].q);
}

async function balance(customerId: string): Promise<number> {
  return Number((await db.query<{ b: string }>(`select public.khata_balance_of($1) as b`, [customerId])).rows[0].b);
}

async function backdate(invoiceId: string, date: string) {
  await db.exec(`alter table public.sales_invoices disable trigger sales_invoices_guard`);
  await db.query(`update public.sales_invoices set invoice_date = $2::date where id = $1`, [invoiceId, date]);
  await db.exec(`alter table public.sales_invoices enable trigger sales_invoices_guard`);
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "bedi@digitalpoint.in", "Mr Bedi");
  cashier = await createUser(db, "harjit@digitalpoint.in", "Harjit");
  outsider = await createUser(db, "owner@other.in", "Outsider");
  biz = await createBusiness(db, owner, { name: "Digital Point", prefix: "D" });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O", gstin: "27AAACR5055K1Z6" });
  await addMember(db, biz, cashier, "cashier");
  tv = await createProduct(db, biz, { name: "55 inch LED TV X55", sale_price_paise: 47990_00, gst_rate: 18, hsn_code: "852872", opening: 2 });
}, 600_000);

describe("D11: price-protection credit note of ₹2,000 on the TV", () => {
  it("works the GST back at 18 % (1,694.92 + 152.54 + 152.54), refunds to the card and moves no stock", async () => {
    const bill = await post({
      lines: [
        { productId: tv, unitPricePaise: 47990_00, gstRate: 18, hsnCode: "852872", description: "55 inch LED TV X55" },
        { unitPricePaise: 1180_00, gstRate: 18, hsnCode: "998719", description: "Wall-mount installation" },
      ],
      payments: (t) => [{ mode: "card", amount_paise: t }],
    });
    expect(bill.total).toBe(49170_00);
    const stockBefore = await stockOf(tv);

    const r = await valueNote(owner, bill.id, [{ invoice_item_id: bill.items[0].id, amount_paise: 2000_00 }]);
    const note = (await db.query<Row>(`select * from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(Number(note.taxable_paise)).toBe(1694_92);
    expect(Number(note.cgst_paise)).toBe(152_54);
    expect(Number(note.sgst_paise)).toBe(152_54);
    expect(Number(note.igst_paise)).toBe(0);
    expect(Number(note.round_off_paise)).toBe(0);
    expect(Number(note.total_paise)).toBe(2000_00);
    expect(note.refund_mode).toBe("card");
    expect(Number(note.refund_paise)).toBe(2000_00);
    expect(note.restock).toBe(false);
    expect(note.invoice_id).toBe(bill.id);
    // No returned quantity, no stock or serial change: only the value line.
    expect((await db.query(`select 1 from public.credit_note_items where credit_note_id = $1`, [r.credit_note_id])).rows).toEqual([]);
    const lines = (await db.query<Row>(`select hsn_code, amount_paise::int as amount, taxable_paise::int as taxable, gst_rate::text as rate from public.credit_note_value_lines where credit_note_id = $1`, [r.credit_note_id])).rows;
    expect(lines).toEqual([{ hsn_code: "852872", amount: 2000_00, taxable: 1694_92, rate: "18.00" }]);
    expect(await stockOf(tv)).toBe(stockBefore);
    // The bill can still be returned later: no quantity was used up.
    const returnable = (await db.query<Row>(`select coalesce(sum(quantity), 0)::text as q from public.credit_note_items where invoice_item_id = $1`, [bill.items[0].id])).rows[0];
    expect(returnable.q).toBe("0");

    // Only what is left of the line can be credited.
    await expectError(valueNote(owner, bill.id, [{ invoice_item_id: bill.items[0].id, amount_paise: 46000_00 }]), /can still be credited/);
    // A retried Save gives the same note.
    const client = randomUUID();
    const a = await valueNote(owner, bill.id, [{ invoice_item_id: bill.items[1].id, amount_paise: 100_00 }], { client_uuid: client });
    const b = await valueNote(owner, bill.id, [{ invoice_item_id: bill.items[1].id, amount_paise: 100_00 }], { client_uuid: client });
    expect(b.duplicate).toBe(true);
    expect(b.credit_note_id).toBe(a.credit_note_id);
  });

  it("goes against what the customer owes first, and can be kept as store credit", async () => {
    const c = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Sidhu', '+919876500001') returning id`, [biz.id])).rows[0].id;
    const bill = await post({
      lines: [{ unitPricePaise: 10000_00, gstRate: 18, hsnCode: "8528", description: "Monitor" }],
      customerId: c,
      payments: (t) => [{ mode: "cash", amount_paise: t - 3000_00 }, { mode: "credit", amount_paise: 3000_00 }],
    });
    expect(await balance(c)).toBe(3000_00);
    const r = await valueNote(owner, bill.id, [{ invoice_item_id: bill.items[0].id, amount_paise: 5000_00 }], { refund_mode: "store_credit" });
    expect(r.adjusted_paise).toBe(3000_00);
    expect(r.refund_paise).toBe(2000_00);
    expect(await balance(c)).toBe(0);
    const credit = (await db.query<Row>(`select balance_paise::int as b, customer_id from public.store_credits where credit_note_id = $1`, [r.credit_note_id])).rows[0];
    expect(credit).toEqual({ b: 2000_00, customer_id: c });
    const note = (await db.query<Row>(`select refund_mode from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(note.refund_mode).toBeNull();
  });

  it("an inter-state bill gets IGST back", async () => {
    const bill = await post({
      lines: [{ unitPricePaise: 1180_00, gstRate: 18, hsnCode: "8528", description: "Remote" }],
      placeOfSupply: "06",
      payments: (t) => [{ mode: "upi", amount_paise: t }],
    });
    const r = await valueNote(owner, bill.id, [{ invoice_item_id: bill.items[0].id, amount_paise: 118_00 }], { refund_mode: "upi" });
    const note = (await db.query<Row>(`select taxable_paise::int as t, igst_paise::int as i, cgst_paise::int as c, total_paise::int as total from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(note).toEqual({ t: 100_00, i: 18_00, c: 0, total: 118_00 });
  });

  it("needs the credit note permission; another business sees nothing", async () => {
    const bill = await post({ lines: [{ unitPricePaise: 500_00, gstRate: 18, description: "Cable" }] });
    await expectError(valueNote(outsider, bill.id, [{ invoice_item_id: bill.items[0].id, amount_paise: 10_00 }]), /not allowed/);
    await expectError(valueNote(owner, bill.id, [{ invoice_item_id: bill.items[0].id, amount_paise: 10_00 }], { refund_mode: null }), /how the money goes back/);
    const seen = await asUser(db, outsider, (s) => s.query(`select id from public.credit_note_value_lines`));
    expect(seen).toEqual([]);
    expect(other.id).toBeTruthy();
    expect(cashier).toBeTruthy();
  });
});

describe("D26 (c): rate-difference discount on a bill of March 2025", () => {
  it("refuses a GST credit note after 30 Nov 2025 and gives a commercial credit note with no GST", async () => {
    const raj = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone, gstin) values ($1, 'Raj Electricals', '+919876500002', '03AAJFR1234C1Z2') returning id`, [biz.id])).rows[0].id;
    const bill = await post({
      lines: [{ unitPricePaise: 59000_00, gstRate: 18, hsnCode: "9405", description: "LED panels" }],
      customerId: raj,
      payments: (t) => [{ mode: "bank_transfer", amount_paise: t }],
    });
    await backdate(bill.id, "2025-03-15");
    await expectError(valueNote(owner, bill.id, [{ invoice_item_id: bill.items[0].id, amount_paise: 11800_00 }]), /section 34/);

    const taxBefore = (await db.query<Row>(`select coalesce(sum(cgst_paise + sgst_paise + igst_paise), 0)::bigint as t from public.credit_notes where business_id = $1`, [biz.id])).rows[0].t;
    await expectError(
      rpc(owner, "create_commercial_credit_note", { p: JSON.stringify({ client_uuid: randomUUID(), invoice_id: bill.id, amount_paise: 11800_00, reason: "Rate difference" }) }),
      /Choose how it is paid back/,
    );
    const r = await rpc<Row>(owner, "create_commercial_credit_note", {
      p: JSON.stringify({ client_uuid: randomUUID(), invoice_id: bill.id, amount_paise: 11800_00, reason: "Rate difference discount", refund_mode: "bank_transfer" }),
    });
    expect(r.note_number).toMatch(/^CCN\/.+\/00001$/);
    expect(r.khata_paise).toBe(0);
    expect(r.refund_paise).toBe(11800_00);
    // Output tax unchanged: no GST credit note was made.
    const taxAfter = (await db.query<Row>(`select coalesce(sum(cgst_paise + sgst_paise + igst_paise), 0)::bigint as t from public.credit_notes where business_id = $1`, [biz.id])).rows[0].t;
    expect(taxAfter).toBe(taxBefore);
  });

  it("lowers what the customer owes (the named bill first), and the khata statement still adds up", async () => {
    const c = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Mehta', '+919876500003') returning id`, [biz.id])).rows[0].id;
    const first = await post({ lines: [{ unitPricePaise: 2000_00, gstRate: 18, description: "Fan" }], customerId: c, payments: (t) => [{ mode: "credit", amount_paise: t }] });
    const second = await post({ lines: [{ unitPricePaise: 3000_00, gstRate: 18, description: "Cooler" }], customerId: c, payments: (t) => [{ mode: "credit", amount_paise: t }] });
    expect(await balance(c)).toBe(5000_00);
    const r = await rpc<Row>(owner, "create_commercial_credit_note", {
      p: JSON.stringify({ client_uuid: randomUUID(), invoice_id: second.id, amount_paise: 3500_00, reason: "Old rate difference" }),
    });
    expect(r.khata_paise).toBe(3500_00);
    expect(r.refund_paise).toBe(0);
    expect(await balance(c)).toBe(1500_00);
    const dues = (await db.query<Row>(`select id, amount_due_paise::int as d from public.sales_invoices where id in ($1, $2)`, [first.id, second.id])).rows;
    expect(dues.find((x) => x.id === second.id)!.d).toBe(0);
    expect(dues.find((x) => x.id === first.id)!.d).toBe(1500_00);
    const today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
    const st = await rpc<Row>(owner, "khata_statement", { p_customer_id: c, p_from: "2020-01-01", p_to: today });
    expect(Number(st.closing_paise)).toBe(1500_00);
    // No GST document: nothing in the month's credit notes.
    const notes = (await db.query(`select 1 from public.credit_notes where invoice_id in ($1, $2)`, [first.id, second.id])).rows;
    expect(notes).toEqual([]);
    const seen = await asUser(db, outsider, (s) => s.query(`select id from public.commercial_credit_notes`));
    expect(seen).toEqual([]);
  });
});
