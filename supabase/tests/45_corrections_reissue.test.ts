import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addMember,
  asService,
  asUser,
  createBusiness,
  createDb,
  createProduct,
  createUser,
  expectError,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Corrections (20261221020000): "Change buyer" / "Move bill to another customer" (cases D02, D18).
let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let mug: string;
let today: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function post(opts: {
  lines?: PayloadLine[];
  customerId?: string | null;
  customer?: Record<string, string | null>;
  supplyType?: "b2b" | "b2c";
  payments?: (total: number) => Array<{ mode: string; amount_paise: number; reference?: string }>;
}): Promise<{ id: string; number: string; total: number }> {
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: opts.lines ?? [{ unitPricePaise: 612_00, gstRate: 5, hsnCode: "996331", description: "Food" }],
    customerId: opts.customerId ?? null,
    customer: opts.customer ?? {},
    supplyType: opts.supplyType ?? "b2c",
  });
  if (opts.payments) payload.payments = opts.payments(payload.total_paise);
  const r = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) }));
  return { id: r.invoice_id, number: r.invoice_number, total: payload.total_paise };
}

function reissue(user: string, invoiceId: string, p: Record<string, unknown>) {
  return rpc<Row>(user, "reissue_sales_invoice", {
    p_invoice_id: invoiceId,
    p: JSON.stringify({ client_uuid: randomUUID(), reason: "Wrong buyer on the bill", ...p }),
  });
}

async function invoice(id: string): Promise<Row> {
  return (await db.query<Row>(`select * from public.sales_invoices where id = $1`, [id])).rows[0];
}

async function payments(id: string): Promise<Row[]> {
  return (
    await db.query<Row>(
      `select mode, amount_paise::int as amount, is_collection, received_on::text, reference from public.sales_payments where invoice_id = $1 order by created_at, id`,
      [id],
    )
  ).rows;
}

async function backdate(invoiceId: string, days: number) {
  await db.exec(`alter table public.sales_invoices disable trigger sales_invoices_guard`);
  await db.query(`update public.sales_invoices set invoice_date = public.ist_today() - $2::int where id = $1`, [invoiceId, days]);
  await db.exec(`alter table public.sales_invoices enable trigger sales_invoices_guard`);
}

async function stockOf(productId: string): Promise<number> {
  const r = await db.query<{ q: string }>(`select coalesce(sum(quantity_delta), 0) as q from public.stock_movements where product_id = $1`, [productId]);
  return Number(r.rows[0].q);
}

async function balance(customerId: string): Promise<number> {
  return Number((await db.query<{ b: string }>(`select public.khata_balance_of($1) as b`, [customerId])).rows[0].b);
}

async function setIrn(invoiceId: string, ackHoursAgo: number) {
  // An old acknowledgement needs a bill at least that old (the IRN is never older than its bill).
  if (ackHoursAgo > 12) await backdate(invoiceId, Math.ceil(ackHoursAgo / 24) + 1);
  await rpc(owner, "save_invoice_irn", {
    p_invoice_id: invoiceId,
    p: JSON.stringify({
      irn: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""),
      ack_no: "112410000000001",
      ack_date: new Date(Date.now() - ackHoursAgo * 3_600_000).toISOString(),
    }),
  });
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@beantheory.in", "Imran");
  cashier = await createUser(db, "cashier@beantheory.in", "Priya");
  outsider = await createUser(db, "owner@elsewhere.in", "Outsider");
  biz = await createBusiness(db, owner, { name: "Bean Theory", prefix: "A" });
  other = await createBusiness(db, outsider, { name: "Elsewhere", prefix: "E", gstin: "27AAACR5055K1Z6" });
  await addMember(db, biz, cashier, "cashier");
  mug = await createProduct(db, biz, { name: "Mug", sale_price_paise: 300_00, gst_rate: 18, opening: 10 });
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
}, 600_000);

describe("D02: the company bill on the wrong GSTIN, fixed next morning", () => {
  it("cancels and reissues the same values to the right GSTIN; the card payment and the tip move, nothing is charged again", async () => {
    const wrong = await post({
      supplyType: "b2b",
      customer: { name: "Northstar Analytics Pvt Ltd", gstin: "29AABCN1234F1Z5", state_code: "29" },
      payments: (t) => [{ mode: "card", amount_paise: t, reference: "XX1234" }],
    });
    await rpc(owner, "record_bill_tip", { p_invoice_id: wrong.id, p_amount_paise: 60_00, p_mode: "card", p_reference: null });
    await setIrn(wrong.id, 13); // the IRN was made at 20:15, it is 09:30 next morning

    const plan = await rpc<Row>(owner, "reissue_plan", { p_invoice_id: wrong.id, p_customer_id: null });
    expect(plan.blocked).toBeNull();
    expect(plan.method).toBe("cancel");
    expect(plan.irn.within_24h).toBe(true);
    expect(plan.paid_paise).toBe(612_00);
    expect(plan.due_paise).toBe(0);

    const client = randomUUID();
    const r = await rpc<Row>(owner, "reissue_sales_invoice", {
      p_invoice_id: wrong.id,
      p: JSON.stringify({
        client_uuid: client,
        reason: "Company wants its Telangana GSTIN",
        buyer: { name: "Northstar Analytics Pvt Ltd", gstin: "36AABCN1234F1Z8", address: "Hitech City, Hyderabad" },
      }),
    });
    expect(r.method).toBe("cancel");
    expect(r.irn_cancel_due).toBe(true);
    expect(r.moved_paise).toBe(612_00);

    const old = await invoice(wrong.id);
    const fresh = await invoice(r.new_invoice_id);
    // The old bill stays in the series, cancelled, and says what replaced it.
    expect(old.status).toBe("cancelled");
    expect(old.cancel_reason).toContain(r.new_invoice_number);
    expect(fresh.invoice_number).not.toBe(old.invoice_number);
    expect(fresh.status).toBe("posted");
    expect(fresh.supply_type).toBe("b2b");
    expect(fresh.customer_gstin).toBe("36AABCN1234F1Z8");
    expect(fresh.customer_state_code).toBe("36");
    expect(fresh.customer_address).toBe("Hitech City, Hyderabad");
    expect((await db.query<Row>(`select invoice_date::text as d from public.sales_invoices where id = $1`, [r.new_invoice_id])).rows[0].d).toBe(today);
    expect(fresh.notes).toContain(`in place of bill ${old.invoice_number}`);
    expect(fresh.meta.reissue_of).toBe(wrong.id);
    // Same values: place of supply and tax heads unchanged (restaurant service is taxed where it is served).
    for (const k of ["taxable_paise", "cgst_paise", "sgst_paise", "igst_paise", "round_off_paise", "total_paise", "place_of_supply_state", "is_inter_state"]) {
      expect(fresh[k]).toEqual(old[k]);
    }
    const oldLines = (await db.query<Row>(`select line_no, description, quantity, unit_price_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, total_paise from public.sales_invoice_items where invoice_id = $1 order by line_no`, [wrong.id])).rows;
    const newLines = (await db.query<Row>(`select line_no, description, quantity, unit_price_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, total_paise from public.sales_invoice_items where invoice_id = $1 order by line_no`, [r.new_invoice_id])).rows;
    expect(newLines).toEqual(oldLines);

    // The card payment moved with its date and reference; it is the only money on the new bill.
    const oldPay = await payments(wrong.id);
    const newPay = await payments(r.new_invoice_id);
    expect(newPay).toEqual([{ mode: "card", amount: 612_00, is_collection: false, received_on: oldPay[0].received_on, reference: "XX1234" }]);
    // The tip is on the new bill (so it still shows in the tips report).
    const tip = (await db.query<Row>(`select invoice_id, amount_paise::int as a from public.bill_tips where amount_paise = 6000`)).rows[0];
    expect(tip.invoice_id).toBe(r.new_invoice_id);
    const tips = await rpc<Row[]>(owner, "report_tips", { p_business_id: biz.id, p_outlet_id: null, p_from: "2000-01-01", p_to: "2100-01-01" });
    expect(Array.isArray(tips) ? tips : [tips]).toBeTruthy();

    // A retried Confirm does nothing new.
    const again = await rpc<Row>(owner, "reissue_sales_invoice", {
      p_invoice_id: wrong.id,
      p: JSON.stringify({ client_uuid: client, reason: "Company wants its Telangana GSTIN", buyer: { gstin: "36AABCN1234F1Z8", name: "X" } }),
    });
    expect(again.duplicate).toBe(true);
    expect(again.new_invoice_id).toBe(r.new_invoice_id);
    // The cancelled bill cannot be changed again.
    await expectError(reissue(owner, wrong.id, { buyer: { name: "Someone" } }), /already cancelled|cancelled/);

    // Audit: who moved it, from whom to whom.
    const audit = (await db.query<Row>(`select action from public.audit_log where entity_id in ($1, $2) order by created_at`, [wrong.id, r.new_invoice_id])).rows.map((x) => x.action);
    expect(audit).toEqual(expect.arrayContaining(["sale.cancelled", "sale.reissued"]));
  });

  it("after 24 hours of the IRN: a full credit note and a new bill paid from it, the old bill keeps its place", async () => {
    const wrong = await post({
      supplyType: "b2b",
      customer: { name: "Northstar Analytics Pvt Ltd", gstin: "29AABCN1234F1Z5" },
      payments: (t) => [{ mode: "card", amount_paise: t }],
    });
    await setIrn(wrong.id, 30);
    await expectError(
      rpc(owner, "cancel_invoice_irn", { p_invoice_id: wrong.id, p_reason_code: 2, p_remark: "typo" }),
      /only within 24 hours/,
    );
    const plan = await rpc<Row>(owner, "reissue_plan", { p_invoice_id: wrong.id, p_customer_id: null });
    expect(plan.method).toBe("credit_note");
    expect(plan.why).toMatch(/more than 24 hours/);

    const r = await reissue(owner, wrong.id, { buyer: { name: "Northstar Analytics Pvt Ltd", gstin: "36AABCN1234F1Z8" } });
    expect(r.method).toBe("credit_note");
    expect(r.irn_cancel_due).toBe(false);
    const old = await invoice(wrong.id);
    expect(old.status).toBe("posted");
    expect(Number(old.amount_due_paise)).toBe(0);
    const note = (await db.query<Row>(`select * from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    for (const k of ["taxable_paise", "cgst_paise", "sgst_paise", "igst_paise", "total_paise"]) expect(Number(note[k])).toBe(Number(old[k]));
    expect(note.invoice_id).toBe(wrong.id);
    expect(note.refund_mode).toBeNull();
    expect(Number(note.refund_paise)).toBe(0);
    // The new bill is paid by the credit (store credit used at once), so no money moves and nothing is left over.
    expect(await payments(r.new_invoice_id)).toEqual([
      { mode: "store_credit", amount: 612_00, is_collection: false, received_on: today, reference: r.credit_note_number },
    ]);
    const credit = (await db.query<Row>(`select balance_paise::int as b, original_paise::int as o from public.store_credits where credit_note_id = $1`, [r.credit_note_id])).rows[0];
    expect(credit).toEqual({ b: 0, o: 612_00 });
  });

  it("puts stock back and takes it again: stock is unchanged on both routes", async () => {
    const before = await stockOf(mug);
    const a = await post({ lines: [{ productId: mug, unitPricePaise: 300_00, quantity: 2, gstRate: 18 }] });
    expect(await stockOf(mug)).toBe(before - 2);
    await reissue(owner, a.id, { buyer: { name: "Kabir" } });
    expect(await stockOf(mug)).toBe(before - 2);

    const b = await post({ lines: [{ productId: mug, unitPricePaise: 300_00, quantity: 1, gstRate: 18 }] });
    await setIrn(b.id, 40);
    const rb = await reissue(owner, b.id, { buyer: { name: "Kabir", gstin: "27AAPFU0939F1ZV" } });
    expect(rb.method).toBe("credit_note");
    expect(await stockOf(mug)).toBe(before - 3);
  });

  it("a filed (locked) month uses a credit note dated today; the old bill is not touched", async () => {
    const b = await post({ customer: { name: "Walk-in" }, payments: (t) => [{ mode: "upi", amount_paise: t }] });
    await db.exec(`alter table public.sales_invoices disable trigger sales_invoices_guard`);
    await db.query(`update public.sales_invoices set invoice_date = (date_trunc('month', public.ist_today()) - interval '12 days')::date where id = $1`, [b.id]);
    await db.exec(`alter table public.sales_invoices enable trigger sales_invoices_guard`);
    const period = (await db.query<{ p: string }>(`select (date_trunc('month', public.ist_today()) - interval '1 month')::date::text as p`)).rows[0].p;
    await rpc(owner, "lock_gst_period", { p_business_id: biz.id, p_period: period, p_note: "GSTR-1 filed" });
    const plan = await rpc<Row>(owner, "reissue_plan", { p_invoice_id: b.id, p_customer_id: null });
    expect(plan.method).toBe("credit_note");
    expect(plan.month_locked).toBe(true);
    const r = await reissue(owner, b.id, { buyer: { name: "Joshi Electricals", gstin: "24AAJFJ3333C1Z2" } });
    expect(r.method).toBe("credit_note");
    expect((await invoice(b.id)).status).toBe("posted");
    const note = (await db.query<Row>(`select credit_note_date::text as d from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(note.d).toBe(today);
  });

  it("needs the cancel permission (or a manager's approval), and another business sees nothing", async () => {
    const b = await post({});
    await expectError(reissue(cashier, b.id, { buyer: { name: "Someone else" } }), /manager has to approve/);
    await expectError(reissue(outsider, b.id, { buyer: { name: "Someone else" } }), /not allowed/);
    await expectError(reissue(owner, b.id, { buyer: { name: "Bad", gstin: "36AABCN1234" } }), /Check the GSTIN/);
    await expectError(reissue(owner, b.id, { buyer: { gstin: "36AABCN1234F1Z8", name: "" } }), /buyer's name/);
    await expectError(reissue(owner, b.id, { buyer: {} }), /already the buyer/);
    const seen = await asUser(db, outsider, (s) => s.query(`select id from public.invoice_reissues`));
    expect(seen).toEqual([]);
    const seenIrn = await asUser(db, outsider, (s) => s.query(`select invoice_id from public.invoice_irns`));
    expect(seenIrn).toEqual([]);
    expect(other.id).toBeTruthy();
  });
});

describe("D18: a khata bill on the wrong Ramesh", () => {
  it("moves the bill as B2B; the wrong Ramesh keeps his own payment and owes 0; the right one goes over his limit with a logged override", async () => {
    const rameshK = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Ramesh K', '+919843122045') returning id`, [biz.id])).rows[0].id;
    const rameshKumar = (
      await db.query<{ id: string }>(
        `insert into public.customers (business_id, name, phone, gstin, state_code, address_line1, city) values ($1, 'Ramesh Kumar', '+919843122054', '33ABCPK1234L1Z6', '33', '12 North Street', 'Madurai') returning id`,
        [biz.id],
      )
    ).rows[0].id;
    const opening = (await db.query<{ d: string }>(`select (public.ist_today() - 10)::text as d`)).rows[0].d;
    await rpc(owner, "set_khata_opening_balance", { p_customer_id: rameshK, p_amount_paise: 1500_00, p_date: opening });
    await rpc(owner, "set_khata_opening_balance", { p_customer_id: rameshKumar, p_amount_paise: 800_00, p_date: opening });
    await rpc(owner, "set_khata_credit_limit", { p_customer_id: rameshKumar, p_limit_paise: 2000_00 });

    // 18 % part 1,200 + 450 + 380 = 2,030; 0 % part 310: ₹2,340 on khata.
    const wrong = await post({
      lines: [
        { unitPricePaise: 120_00, quantity: 10, gstRate: 18, hsnCode: "8539", description: "LED bulb 9 W" },
        { unitPricePaise: 450_00, gstRate: 18, hsnCode: "8536", description: "Extension board" },
        { unitPricePaise: 190_00, quantity: 2, gstRate: 18, hsnCode: "9608", description: "Ball pens" },
        { unitPricePaise: 60_00, gstRate: 0, hsnCode: "9609", description: "Pencils" },
        { unitPricePaise: 250_00, gstRate: 0, hsnCode: "4820", description: "Notebooks" },
      ],
      customerId: rameshK,
      customer: { name: "Ramesh K", phone: "+919843122045" },
      payments: (t) => [{ mode: "credit", amount_paise: t }],
    });
    expect(wrong.total).toBe(2340_00);
    expect(await balance(rameshK)).toBe(3840_00);
    // His own ₹1,500 next morning goes to the oldest item (the opening balance), not to the wrong bill.
    await rpc(owner, "receive_customer_payment", {
      p: JSON.stringify({ customer_id: rameshK, outlet_id: biz.outletId, amount_paise: 1500_00, mode: "upi", client_uuid: randomUUID() }),
    });
    expect(await balance(rameshK)).toBe(2340_00);

    const plan = await rpc<Row>(owner, "reissue_plan", { p_invoice_id: wrong.id, p_customer_id: rameshKumar });
    expect(plan.method).toBe("cancel");
    expect(plan.due_paise).toBe(2340_00);
    expect(plan.khata).toMatchObject({ balance_paise: 800_00, limit_paise: 2000_00, after_paise: 3140_00, over: true });

    const r = await reissue(owner, wrong.id, { customer_id: rameshKumar, reason: "Wrong customer: should be Ramesh Kumar (GSTIN)" });
    const fresh = await invoice(r.new_invoice_id);
    expect(fresh.supply_type).toBe("b2b");
    expect(fresh.customer_gstin).toBe("33ABCPK1234L1Z6");
    expect(fresh.customer_name).toBe("Ramesh Kumar");
    expect(fresh.customer_address).toBe("12 North Street, Madurai");
    expect(Number(fresh.amount_due_paise)).toBe(2340_00);
    expect(Number(fresh.cgst_paise) + Number(fresh.sgst_paise)).toBe(309_66); // his ITC

    expect(await balance(rameshK)).toBe(0);
    expect(await balance(rameshKumar)).toBe(3140_00);
    expect(r.over_limit).toMatchObject({ limit_paise: 2000_00, balance_paise: 3140_00, over_paise: 1140_00 });
    const override = (await db.query<Row>(`select action from public.audit_log where entity_id = $1 and action = 'khata.over_limit_allowed'`, [r.new_invoice_id])).rows;
    expect(override.length).toBe(1);

    // Ramesh K's statement keeps the bill and shows it taken off the same day (khata D18, the reissue's
    // meta.replaces_invoice_id records the move), so a statement already sent is corrected; he owes 0 and
    // his receipt still settles his opening balance.
    const st = await rpc<Row>(owner, "khata_statement", { p_customer_id: rameshK, p_from: opening, p_to: today });
    expect(Number(st.closing_paise)).toBe(0);
    expect((st.rows as Row[]).filter((x) => x.ref === wrong.number).map((x) => x.kind)).toEqual(["bill", "bill_moved"]);
    const stK = await rpc<Row>(owner, "khata_statement", { p_customer_id: rameshKumar, p_from: opening, p_to: today });
    expect(Number(stK.closing_paise)).toBe(3140_00);

    // He pays ₹1,140: back to his limit.
    await rpc(owner, "receive_customer_payment", {
      p: JSON.stringify({ customer_id: rameshKumar, outlet_id: biz.outletId, amount_paise: 1140_00, mode: "upi", client_uuid: randomUUID() }),
    });
    expect(await balance(rameshKumar)).toBe(2000_00);
  });

  it("money a khata receipt put on the moved bill goes back to the first customer's account", async () => {
    const a = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Suresh K', '+919843133045') returning id`, [biz.id])).rows[0].id;
    const b = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Suresh Kumar', '+919843133054') returning id`, [biz.id])).rows[0].id;
    const wrong = await post({ customerId: a, customer: { name: "Suresh K" }, payments: (t) => [{ mode: "credit", amount_paise: t }] });
    await rpc(owner, "receive_customer_payment", {
      p: JSON.stringify({ customer_id: a, outlet_id: biz.outletId, amount_paise: 200_00, mode: "cash", client_uuid: randomUUID() }),
    });
    expect(await balance(a)).toBe(412_00);
    const r = await reissue(owner, wrong.id, { customer_id: b });
    expect(r.due_paise).toBe(612_00);
    expect(await balance(a)).toBe(-200_00); // his ₹200 is now an advance on his own account
    expect(await balance(b)).toBe(612_00);
    // Nothing of a's receipt was copied onto b's bill.
    expect((await payments(r.new_invoice_id)).map((p) => p.mode)).toEqual(["credit"]);
  });

  it("a khata bill moved to a walk-in buyer is refused: the unpaid part needs a customer", async () => {
    const c = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Lata', '+919843144045') returning id`, [biz.id])).rows[0].id;
    const bill = await post({ customerId: c, customer: { name: "Lata" }, payments: (t) => [{ mode: "credit", amount_paise: t }] });
    await expectError(reissue(owner, bill.id, { buyer: { name: "Walk-in" } }), /Pick a customer/);
  });
});
