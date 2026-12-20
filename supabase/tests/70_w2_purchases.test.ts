import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asUser, asService, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";

// Wave 2 stock 1/6 (20261221070000): buy by the box (D08), supplier rate-difference credit note and landed cost (D27).

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let vendor: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function one(sql: string, params: unknown[] = []): Promise<Row> {
  return (await db.query<Row>(sql, params)).rows[0];
}
async function expectError(p: Promise<unknown>, re: RegExp) {
  await expect(p).rejects.toThrow(re);
}

interface Line {
  productId: string | null;
  description?: string;
  qty: number;
  unit?: string;
  unitFactor?: string;
  free?: number;
  taxable: number;
  gstRate?: number;
  batch?: string | null;
  expiry?: string | null;
  mrp?: number | null;
}

function billPayload(lines: Line[], over: Record<string, unknown> = {}) {
  const items = lines.map((l) => {
    const rate = l.gstRate ?? 5;
    const half = Math.round((l.taxable * rate) / 200);
    return {
      product_id: l.productId,
      description: l.description ?? "Item",
      hsn_code: "3004",
      quantity: String(l.qty),
      unit_code: l.unit ?? "PCS",
      ...(l.unitFactor ? { unit_factor: l.unitFactor } : {}),
      rate_paise: Math.round(l.taxable / l.qty),
      price_includes_tax: false,
      discount_paise: 0,
      taxable_paise: l.taxable,
      gst_rate: rate,
      cess_rate: 0,
      cgst_paise: half,
      sgst_paise: half,
      igst_paise: 0,
      cess_paise: 0,
      total_paise: l.taxable + 2 * half,
      free_quantity: l.free === undefined ? undefined : String(l.free),
      batch_no: l.batch ?? null,
      expiry_date: l.expiry ?? null,
      mrp_paise: l.mrp ?? null,
    };
  });
  const sum = (k: "taxable_paise" | "cgst_paise" | "sgst_paise" | "total_paise") => items.reduce((a, i) => a + i[k], 0);
  return {
    id: null,
    business_id: biz.id,
    outlet_id: biz.outletId,
    vendor_id: vendor,
    vendor_invoice_number: `MAH-${randomUUID().slice(0, 6)}`,
    vendor_invoice_date: "2026-12-05",
    place_of_supply_state: "27",
    is_inter_state: false,
    subtotal_paise: sum("taxable_paise"),
    discount_paise: 0,
    taxable_paise: sum("taxable_paise"),
    cgst_paise: sum("cgst_paise"),
    sgst_paise: sum("sgst_paise"),
    igst_paise: 0,
    cess_paise: 0,
    round_off_paise: 0,
    total_paise: sum("total_paise"),
    attachment_paths: [],
    notes: null,
    items,
    ...over,
  };
}

async function postedBill(lines: Line[], over: Record<string, unknown> = {}): Promise<string> {
  const id = await asService(db, (s) => s.rpc<string>("save_purchase_bill", { p_actor: owner, p: JSON.stringify(billPayload(lines, over)) }));
  await rpc(owner, "post_purchase_bill", { p_bill_id: id });
  return id;
}
async function items(billId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.purchase_bill_items where purchase_bill_id = $1 order by line_no`, [billId])).rows;
}
async function cost(productId: string): Promise<number> {
  return Number((await one(`select purchase_price_paise from public.product_costs where product_id = $1`, [productId])).purchase_price_paise);
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "kulkarni@wellness.in", "Dr Kulkarni");
  cashier = await createUser(db, "sneha@wellness.in", "Sneha");
  outsider = await createUser(db, "x@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "Wellness Pharmacy", prefix: "W" });
  other = await createBusiness(db, outsider, { name: "Other Shop", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name, credit_days) values ($1, $2, 'Mahavir Pharma', 30)`, [vendor, biz.id]);
}, 600_000);

describe("buy by the box (D08)", () => {
  it("6 BOX of a biscuit sold in pieces with a Box of 12 adds 72 pieces and costs per piece", async () => {
    const goodDay = await createProduct(db, biz, { name: "Good Day", gst_rate: 5, hsn_code: "1905" });
    await db.query(`insert into public.product_units (business_id, product_id, unit_code, factor, price_paise) values ($1, $2, 'BOX', 12, 34000)`, [biz.id, goodDay]);
    // Sold 15 before the bill was entered: −5.
    await db.query(`insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 10, 'opening'), ($1, $2, $3, -15, 'sale')`, [biz.id, biz.outletId, goodDay]);
    expect(await stockOf(db, goodDay, biz.outletId)).toBe(-5);

    const bill = await postedBill([{ productId: goodDay, qty: 6, unit: "BOX", taxable: 1_800_00, gstRate: 5 }]);
    expect(await stockOf(db, goodDay, biz.outletId)).toBe(67);
    const [line] = await items(bill);
    expect(Number(line.unit_factor)).toBe(12);
    expect(await cost(goodDay)).toBe(25_00); // ₹1,800 ÷ 72, not ₹300

    // Sending one box back takes 12 pieces out.
    const r = await rpc<Row>(owner, "post_purchase_return", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, items: [{ purchase_bill_item_id: line.id, quantity: "1" }] }) });
    expect(Number(r.total_paise)).toBe(315_00);
    expect(await stockOf(db, goodDay, biz.outletId)).toBe(55);
    await rpc(owner, "cancel_purchase_return", { p_return_id: r.id, p_reason: "Wrong box" });
    expect(await stockOf(db, goodDay, biz.outletId)).toBe(67);
  });

  it("a typed factor is used when the product has no such pack; the product's own unit has no factor", async () => {
    const rice = await createProduct(db, biz, { name: "Rice", gst_rate: 5 });
    await db.query(`update public.products set unit_code = 'KGS' where id = $1`, [rice]);
    const bill = await postedBill([
      { productId: rice, qty: 2, unit: "BAG", unitFactor: "25", taxable: 2_500_00 },
    ]);
    expect(await stockOf(db, rice, biz.outletId)).toBe(50);
    expect(await cost(rice)).toBe(50_00);
    const bill2 = await postedBill([{ productId: rice, qty: 10, unit: "KGS", taxable: 600_00 }]);
    expect((await items(bill2))[0].unit_factor).toBeNull();
    expect(await stockOf(db, rice, biz.outletId)).toBe(60);
    expect((await items(bill))[0].unit_code).toBe("BAG");
  });
});

describe("D27: free goods, returns, a rate-difference credit note and courier in landed cost", () => {
  let bill: string;
  let dolo: string, calcium: string, diapers: string, sanitizer: string;
  let lines: Row[];

  it("posts MAH/7721 and the courier bill", async () => {
    dolo = await createProduct(db, biz, { name: "Paracetamol 650", gst_rate: 5 });
    calcium = await createProduct(db, biz, { name: "Calcium 500", gst_rate: 5 });
    diapers = await createProduct(db, biz, { name: "Diapers M", gst_rate: 5 });
    sanitizer = await createProduct(db, biz, { name: "Sanitizer 500 ml", gst_rate: 18 });
    bill = await postedBill([
      { productId: dolo, qty: 100, free: 10, taxable: 2_286_00, batch: "D5512", expiry: "2027-08-31", mrp: 32_00 },
      { productId: calcium, qty: 20, taxable: 1_904_80, batch: "S331", expiry: "2027-03-31", mrp: 125_00 },
      { productId: diapers, qty: 6, taxable: 3_672_00 },
      { productId: sanitizer, qty: 12, taxable: 1_440_00, gstRate: 18, batch: "H09", expiry: "2027-10-31", mrp: 249_00 },
    ]);
    lines = await items(bill);
    expect(await stockOf(db, dolo, biz.outletId)).toBe(110);
    expect(await cost(dolo)).toBe(20_78); // 2,286 ÷ 110 before the courier
  });

  it("Calcium sent back the same day; then the courier ₹300 is spread over the goods kept", async () => {
    await rpc(owner, "post_purchase_return", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, items: [{ purchase_bill_item_id: lines[1].id, quantity: "20" }] }) });
    expect(await stockOf(db, calcium, biz.outletId)).toBe(0);
    // The Calcium return took the stock from its batch.
    const moved = await one(`select sum(quantity_delta) as q from public.stock_batch_moves where product_id = $1`, [calcium]);
    expect(Number(moved.q)).toBe(-20);

    const courierBill = await postedBill([{ productId: null, description: "Courier SC/5512", qty: 1, taxable: 300_00, gstRate: 18 }], { vendor_invoice_number: "SC/5512" });
    const courierLine = (await items(courierBill))[0];
    const r = await rpc<Row>(owner, "add_landed_cost", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, amount_paise: 300_00, source_item_id: courierLine.id, description: "Courier" }) });
    const shares = Object.fromEntries((r.lines as Row[]).map((l) => [l.purchase_bill_item_id, Number(l.share_paise)]));
    expect(shares[lines[0].id]).toBe(92_70);
    expect(shares[lines[2].id]).toBe(148_91);
    expect(shares[lines[3].id]).toBe(58_39);
    expect(shares[lines[1].id]).toBeUndefined();
    expect(await cost(dolo)).toBe(21_62);
    expect(await cost(diapers)).toBe(636_82);
    expect(await cost(sanitizer)).toBe(124_87);
    // The courier line cannot be spread twice.
    await expectError(rpc(owner, "add_landed_cost", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, amount_paise: 1_00, source_item_id: courierLine.id }) }), /left to spread/);
  });

  it("4 leaking bottles go back; their courier share stays on the 8 kept", async () => {
    await rpc(owner, "post_purchase_return", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, items: [{ purchase_bill_item_id: lines[3].id, quantity: "4" }] }) });
    expect(await stockOf(db, sanitizer, biz.outletId)).toBe(8);
    expect(await cost(sanitizer)).toBe(127_30);
  });

  it("the supplier's rate-difference credit note: ₹192 + ₹9.60, ledger ₹7,187, ITC reversed, no stock moves", async () => {
    const before = await one(`select total_paise, returned_paise from public.purchase_bills where id = $1`, [bill]);
    const req = { client_uuid: randomUUID(), purchase_bill_id: bill, vendor_credit_note_no: "CN-0466", vendor_credit_note_date: "2026-12-20", items: [{ purchase_bill_item_id: lines[2].id, quantity: "6", rate_cut_paise: 32_00 }] };
    await expectError(rpc(cashier, "post_supplier_rate_credit", { p: JSON.stringify(req) }), /Not allowed/);
    const r = await rpc<Row>(owner, "post_supplier_rate_credit", { p: JSON.stringify(req) });
    expect(Number(r.total_paise)).toBe(201_60);
    // Retry returns the same note.
    const again = await rpc<Row>(owner, "post_supplier_rate_credit", { p: JSON.stringify(req) });
    expect(again.id).toBe(r.id);
    const note = await one(`select kind, cgst_paise, sgst_paise, taxable_paise, matched_at, vendor_credit_note_no from public.purchase_returns where id = $1`, [r.id]);
    expect(note.kind).toBe("rate");
    expect(Number(note.taxable_paise)).toBe(192_00);
    expect(Number(note.cgst_paise) + Number(note.sgst_paise)).toBe(9_60);
    expect(note.matched_at).not.toBeNull();
    expect(await stockOf(db, diapers, biz.outletId)).toBe(6);
    expect(await cost(diapers)).toBe(604_82);
    // The bill itself never changes; what is owed does.
    const after = await one(`select total_paise, returned_paise from public.purchase_bills where id = $1`, [bill]);
    expect(Number(after.total_paise)).toBe(Number(before.total_paise));
    // 9,955.14 (no round-off typed here) − 2,000.04 − 566.40 − 201.60 = ₹7,187.10 (the case rounds its bill to ₹9,955.00).
    expect(Number(after.total_paise) - Number(after.returned_paise)).toBe(7_187_10);
    // GSTR-3B: the supplier credit notes dated this month reverse 95.24 + 86.40 + 9.60 only once matched.
    const gst = await rpc<Row>(owner, "gst_supplier_credit_notes", { p_business_id: biz.id, p_period: "2026-12-01", p_gstin: null });
    expect(Number(gst.credit_notes.cgst_paise) + Number(gst.credit_notes.sgst_paise)).toBe(9_60);
    // More than the line is worth is refused.
    await expectError(rpc(owner, "post_supplier_rate_credit", { p: JSON.stringify({ ...req, client_uuid: randomUUID(), items: [{ purchase_bill_item_id: lines[2].id, quantity: "6", rate_cut_paise: 600_00 }] }) }), /more than the line/);
  });

  it("CN-0412 says ₹2,000.00 for our ₹2,000.04 debit note: what is owed follows the supplier (within ₹1)", async () => {
    const dn = await one(`select id, total_paise from public.purchase_returns where purchase_bill_id = $1 and kind = 'return' order by created_at limit 1`, [bill]);
    expect(Number(dn.total_paise)).toBe(2_000_04);
    await rpc(owner, "match_purchase_return", { p_return_id: dn.id, p_credit_note_no: "CN-0412", p_credit_note_date: "2026-12-05" });
    await expectError(rpc(cashier, "set_purchase_return_vendor_total", { p_return_id: dn.id, p_total_paise: 2_000_00 }), /Not allowed/);
    await expectError(rpc(owner, "set_purchase_return_vendor_total", { p_return_id: dn.id, p_total_paise: 1_990_00 }), /more than ₹1/);
    await rpc(owner, "set_purchase_return_vendor_total", { p_return_id: dn.id, p_total_paise: 2_000_00 });
    const after = await one(`select total_paise, returned_paise from public.purchase_bills where id = $1`, [bill]);
    // 9,955.14 − 2,000.00 − 566.40 − 201.60 = 7,187.14; with the paper bill's −₹0.14 round-off: ₹7,187.00.
    expect(Number(after.total_paise) - Number(after.returned_paise)).toBe(7_187_14);
    // Our debit note and its GST are not changed.
    const note = await one(`select total_paise, cgst_paise, sgst_paise, vendor_total_paise from public.purchase_returns where id = $1`, [dn.id]);
    expect([Number(note.total_paise), Number(note.cgst_paise) + Number(note.sgst_paise), Number(note.vendor_total_paise)]).toEqual([2_000_04, 95_24, 2_000_00]);
    // Typing our own figure again clears it.
    await rpc(owner, "set_purchase_return_vendor_total", { p_return_id: dn.id, p_total_paise: 2_000_04 });
    expect((await one(`select vendor_total_paise from public.purchase_returns where id = $1`, [dn.id])).vendor_total_paise).toBeNull();
    await rpc(owner, "set_purchase_return_vendor_total", { p_return_id: dn.id, p_total_paise: 2_000_00 });
  });

  it("a wrong rate note can be taken back; landed cost can be removed", async () => {
    const note = await one(`select id from public.purchase_returns where purchase_bill_id = $1 and kind = 'rate'`, [bill]);
    await rpc(owner, "cancel_purchase_return", { p_return_id: note.id, p_reason: "Typed twice" });
    expect(await cost(diapers)).toBe(636_82);
    const lc = await one(`select id from public.purchase_landed_costs where purchase_bill_id = $1`, [bill]);
    await rpc(owner, "cancel_landed_cost", { p_id: lc.id, p_reason: "Wrong bill" });
    expect(await cost(diapers)).toBe(612_00);
  });

  it("another business sees none of it", async () => {
    const seen = await asUser(db, outsider, (s) => s.query(`select * from public.purchase_landed_costs`));
    expect(seen).toHaveLength(0);
    const seenLines = await asUser(db, outsider, (s) => s.query(`select * from public.purchase_landed_cost_lines`));
    expect(seenLines).toHaveLength(0);
    const own = await asUser(db, owner, (s) => s.query(`select * from public.purchase_landed_costs`));
    expect(own.length).toBeGreaterThan(0);
    await expectError(rpc(outsider, "add_landed_cost", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, amount_paise: 100 }) }), /Not allowed/);
    expect(other.id).toBeTruthy();
  });
});
