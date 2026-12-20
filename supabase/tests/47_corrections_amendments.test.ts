import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Corrections (20261221020000): GST amendments of a filed month (D26), the IRN of an e-invoice,
// and what the month's GST pack reads (gst_corrections_data).
let db: Db;
let owner: string, manager: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let prevMonth: string, thisMonth: string, today: string;
let patel: { id: string }, joshi: { id: string }, mehta: { id: string }, walkin: { id: string }, fresh: { id: string; items: Row[] };

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function post(opts: {
  lines: PayloadLine[];
  customer?: Record<string, string | null>;
  supplyType?: "b2b" | "b2c";
  placeOfSupply?: string;
  posOverrideReason?: string;
}): Promise<{ id: string; number: string; items: Row[] }> {
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: opts.lines,
    customer: opts.customer ?? {},
    supplyType: opts.supplyType ?? "b2c",
    placeOfSupply: opts.placeOfSupply,
    posOverrideReason: opts.posOverrideReason,
  });
  const r = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) }));
  const items = (await db.query<Row>(`select id from public.sales_invoice_items where invoice_id = $1 order by line_no`, [r.invoice_id])).rows;
  return { id: r.invoice_id, number: r.invoice_number, items };
}

async function toPrevMonth(invoiceId: string, day: number) {
  await db.exec(`alter table public.sales_invoices disable trigger sales_invoices_guard`);
  await db.query(`update public.sales_invoices set invoice_date = $2::date + ($3::int - 1) where id = $1`, [invoiceId, prevMonth, day]);
  await db.exec(`alter table public.sales_invoices enable trigger sales_invoices_guard`);
}

function amend(user: string, invoiceId: string, p: Record<string, unknown>) {
  return rpc<string>(user, "record_gst_amendment", { p_invoice_id: invoiceId, p: JSON.stringify({ reason: "Found by the accountant", ...p }) });
}

const irnOf = () => (randomUUID() + randomUUID()).replace(/-/g, "");

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "shah@shivshakti.in", "Mr Shah");
  manager = await createUser(db, "mehul@shivshakti.in", "Mehul");
  outsider = await createUser(db, "owner@other.in", "Outsider");
  biz = await createBusiness(db, owner, { name: "Shiv Shakti Electricals", prefix: "S" });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O", gstin: "27AAACR5055K1Z6" });
  await addMember(db, biz, manager, "manager");
  const dates = (await db.query<Row>(
    `select (date_trunc('month', public.ist_today()) - interval '1 month')::date::text as prev,
            date_trunc('month', public.ist_today())::date::text as this, public.ist_today()::text as today`,
  )).rows[0];
  prevMonth = dates.prev;
  thisMonth = dates.this;
  today = dates.today;

  // Last month's bills, then the month is filed and locked.
  patel = await post({
    lines: [{ unitPricePaise: 100000_00, priceIncludesTax: false, gstRate: 18, hsnCode: "940540", description: "LED fittings" }],
    supplyType: "b2b",
    customer: { name: "Patel Traders", gstin: "27AAGFP1111A1Z1" },
  });
  joshi = await post({ lines: [{ unitPricePaise: 25000_00, priceIncludesTax: false, gstRate: 18, hsnCode: "940542", description: "LED panels" }], customer: { name: "Mr Joshi" } });
  walkin = await post({ lines: [{ unitPricePaise: 5000_00, priceIncludesTax: false, gstRate: 18, hsnCode: "940542", description: "LED panels" }] });
  mehta = await post({
    lines: [{ unitPricePaise: 40000_00, priceIncludesTax: false, gstRate: 18, hsnCode: "853650", description: "Switchgear" }],
    supplyType: "b2b",
    customer: { name: "Mehta Industries", gstin: "27ABCFM4444D1Z9" },
    placeOfSupply: "29",
    posOverrideReason: "keyed by the clerk",
  });
  await toPrevMonth(mehta.id, 1);
  await toPrevMonth(patel.id, 18);
  await toPrevMonth(joshi.id, 25);
  await toPrevMonth(walkin.id, 26);
  await rpc(owner, "lock_gst_period", { p_business_id: biz.id, p_period: prevMonth, p_note: "GSTR-1 filed" });
  fresh = await post({ lines: [{ unitPricePaise: 1180_00, gstRate: 18, hsnCode: "8536", description: "MCB" }], supplyType: "b2b", customer: { name: "Today Buyer", gstin: "27AAGFP2222B1Z4" } });
}, 600_000);

describe("D26: fixing last month after it was filed", () => {
  it("(a) wrong buyer GSTIN: a Table 9A amendment with no change to tax", async () => {
    const id = await amend(owner, patel.id, { kind: "buyer_gstin", gstin: "27AAGFP2222B1Z4", name: "Patel Builders", address: "GIDC, Vadodara" });
    const a = (await db.query<Row>(`select * from public.gst_amendments where id = $1`, [id])).rows[0];
    expect(a.original.customer_gstin).toBe("27AAGFP1111A1Z1");
    expect(a.revised.customer_gstin).toBe("27AAGFP2222B1Z4");
    expect(a.revised.customer_name).toBe("Patel Builders");
    expect([a.igst_delta_paise, a.cgst_delta_paise, a.sgst_delta_paise].map(Number)).toEqual([0, 0, 0]);
    expect(a.report_period.toISOString().slice(0, 10)).toBe(thisMonth);
    // The bill itself is never edited.
    const bill = (await db.query<Row>(`select customer_gstin from public.sales_invoices where id = $1`, [patel.id])).rows[0];
    expect(bill.customer_gstin).toBe("27AAGFP1111A1Z1");
  });

  it("(b) B2C bill that should be B2B", async () => {
    await expectError(amend(owner, joshi.id, { kind: "buyer_gstin", gstin: "27AAJFJ3333C1Z2", name: "Joshi" }), /reported as B2C/);
    const id = await amend(owner, joshi.id, { kind: "b2c_to_b2b", gstin: "27AAJFJ3333C1Z2", name: "Joshi Electricals" });
    const a = (await db.query<Row>(`select revised, cgst_delta_paise::int as c from public.gst_amendments where id = $1`, [id])).rows[0];
    expect(a.revised.supply_type).toBe("b2b");
    expect(a.c).toBe(0);
  });

  it("(d) IGST charged to a local buyer: place of supply 29 → 27 moves IGST 7,200 into CGST 3,600 + SGST 3,600", async () => {
    const id = await amend(owner, mehta.id, { kind: "place_of_supply", place_of_supply_state: "27" });
    const a = (await db.query<Row>(`select * from public.gst_amendments where id = $1`, [id])).rows[0];
    expect(Number(a.original.igst_paise)).toBe(7200_00);
    expect(a.revised.is_inter_state).toBe(false);
    expect(Number(a.revised.cgst_paise)).toBe(3600_00);
    expect(Number(a.revised.sgst_paise)).toBe(3600_00);
    expect(Number(a.revised.igst_paise)).toBe(0);
    expect(Number(a.revised.total_paise)).toBe(47200_00);
    expect(Number(a.igst_delta_paise)).toBe(-7200_00);
    expect(Number(a.cgst_delta_paise)).toBe(3600_00);
    expect(Number(a.sgst_delta_paise)).toBe(3600_00);
  });

  it("refuses an amendment of a month that is not filed, and lets only the owner record one", async () => {
    await expectError(amend(owner, fresh.id, { kind: "buyer_gstin", gstin: "27AAGFP1111A1Z1", name: "X" }), /not locked as filed/);
    await expectError(amend(manager, patel.id, { kind: "buyer_gstin", gstin: "27AAGFP1111A1Z1", name: "X" }), /Only the owner/);
    await expectError(amend(outsider, patel.id, { kind: "buyer_gstin", gstin: "27AAGFP1111A1Z1", name: "X" }), /Only the owner/);
    await expectError(amend(owner, patel.id, { kind: "buyer_gstin", gstin: "27AAGFP2222B1Z4", name: "Patel Builders" }), /already on the bill/);
    const seen = await asUser(db, outsider, (s) => s.query(`select id from public.gst_amendments`));
    expect(seen).toEqual([]);
  });

  it("the filed month's figures stay as filed; this month's pack gets the amendments", async () => {
    const prev = await rpc<Row>(owner, "gst_return_data", { p_business_id: biz.id, p_period: prevMonth, p_gstin: null });
    expect(prev.lock.locked).toBe(true);
    expect(prev.lock.current_snapshot).toEqual(prev.lock.last_snapshot);

    const value = await rpc<Row>(owner, "create_value_credit_note", {
      p_invoice_id: fresh.id,
      p: JSON.stringify({ client_uuid: randomUUID(), reason: "Rate difference", kind: "rate_difference", lines: [{ invoice_item_id: fresh.items[0].id, amount_paise: 118_00 }], refund_mode: "cash" }),
    });
    await rpc(owner, "create_commercial_credit_note", {
      p: JSON.stringify({ client_uuid: randomUUID(), invoice_id: patel.id, amount_paise: 11800_00, reason: "Goodwill", refund_mode: "bank_transfer" }),
    });

    const data = await rpc<Row>(owner, "gst_corrections_data", { p_business_id: biz.id, p_period: thisMonth, p_gstin: null });
    expect((data.amendments as Row[]).map((a) => a.kind).sort()).toEqual(["b2c_to_b2b", "buyer_gstin", "place_of_supply"]);
    const net = (data.amendments as Row[]).reduce(
      (s, a) => ({ igst: s.igst + Number(a.igst_delta_paise), cgst: s.cgst + Number(a.cgst_delta_paise), sgst: s.sgst + Number(a.sgst_delta_paise) }),
      { igst: 0, cgst: 0, sgst: 0 },
    );
    expect(net).toEqual({ igst: -7200_00, cgst: 3600_00, sgst: 3600_00 });
    // Table 10: last month's B2CS at 18 % for place of supply 27 was 25,000 + 5,000; 25,000 moved out.
    expect(data.b2cs_base).toHaveLength(1);
    expect(Number(data.b2cs_base[0].original.taxable_paise)).toBe(30000_00);
    expect(Number(data.b2cs_base[0].moved.taxable_paise)).toBe(25000_00);
    expect(data.value_lines).toEqual([expect.objectContaining({ credit_note_id: value.credit_note_id, taxable_paise: 100_00, cgst_paise: 9_00, sgst_paise: 9_00 })]);
    expect(data.commercial).toHaveLength(1);
    expect(Number(data.commercial[0].amount_paise)).toBe(11800_00);
    // The value note is in the month's credit notes (with no item rows: its rates come from value_lines).
    const pack = await rpc<Row>(owner, "gst_return_data", { p_business_id: biz.id, p_period: thisMonth, p_gstin: null });
    const note = (pack.notes as Row[]).find((n) => n.id === value.credit_note_id);
    expect(note?.rates).toEqual([]);
    await expectError(rpc(outsider, "gst_corrections_data", { p_business_id: biz.id, p_period: thisMonth, p_gstin: null }), /not allowed/);
  });

  it("an amendment can be withdrawn before its month is filed, latest first", async () => {
    const second = await amend(owner, patel.id, { kind: "buyer_gstin", gstin: "27AAGFP1111A1Z1", name: "Patel Traders" });
    const first = (await db.query<Row>(`select id from public.gst_amendments where invoice_id = $1 and id <> $2`, [patel.id, second])).rows[0].id;
    await expectError(rpc(owner, "withdraw_gst_amendment", { p_id: first, p_reason: "Wrong" }), /later amendment/);
    await rpc(owner, "withdraw_gst_amendment", { p_id: second, p_reason: "Recorded twice" });
    await expectError(rpc(owner, "withdraw_gst_amendment", { p_id: second, p_reason: "Again" }), /already withdrawn/);
    const standing = (await db.query<Row>(`select id from public.gst_amendments where invoice_id = $1 and withdrawn_at is null`, [patel.id])).rows;
    expect(standing.map((r) => r.id)).toEqual([first]);
  });
});

describe("IRN of an e-invoice", () => {
  it("is saved once per bill, refuses bad numbers, and is cancelled only within 24 hours", async () => {
    const a = await post({ lines: [{ unitPricePaise: 1180_00, gstRate: 18, description: "MCB" }], supplyType: "b2b", customer: { name: "A", gstin: "27AAGFP2222B1Z4" } });
    const b = await post({ lines: [{ unitPricePaise: 1180_00, gstRate: 18, description: "MCB" }], supplyType: "b2b", customer: { name: "B", gstin: "27AAGFP2222B1Z4" } });
    const irn = irnOf();
    const save = (id: string, over: Record<string, unknown> = {}) =>
      rpc(owner, "save_invoice_irn", { p_invoice_id: id, p: JSON.stringify({ irn, ack_no: "112410000123456", ack_date: new Date().toISOString(), signed_qr: "eyJhbGciOiJSUzI1NiJ9.e30.sig-abcdefgh", ...over }) });
    await expectError(save(a.id, { irn: "ABC" }), /64-character/);
    await expectError(save(a.id, { ack_no: "12A" }), /acknowledgement number/);
    await expectError(save(a.id, { ack_date: new Date(Date.now() + 86_400_000).toISOString() }), /future/);
    await save(a.id, { irn: irn.toUpperCase(), source: "irp_json" });
    const row = (await db.query<Row>(`select irn, source, status from public.invoice_irns where invoice_id = $1`, [a.id])).rows[0];
    expect(row).toEqual({ irn, source: "irp_json", status: "active" });
    await save(a.id); // same IRN again: fine (ack details refreshed)
    await expectError(save(b.id), /belongs to bill/);
    await expectError(save(a.id, { irn: irnOf() }), /already has an IRN/);
    await expectError(rpc(manager, "cancel_invoice_irn", { p_invoice_id: a.id, p_reason_code: 9, p_remark: null }), /Pick why/);
    await rpc(manager, "cancel_invoice_irn", { p_invoice_id: a.id, p_reason_code: 2, p_remark: "Wrong GSTIN" });
    await expectError(save(a.id), /was cancelled/);
    await expectError(rpc(outsider, "save_invoice_irn", { p_invoice_id: b.id, p: JSON.stringify({ irn: irnOf(), ack_no: "1", ack_date: new Date().toISOString() }) }), /not allowed/);
    expect(today).toBeTruthy();
    expect(other.id).toBeTruthy();
  });
});
