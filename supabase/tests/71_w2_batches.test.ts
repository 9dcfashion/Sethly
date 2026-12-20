import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

// Wave 2 stock 2/6 (20261221070100): pharmacy batch till (D09).

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, cashier: string, manager: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let vendor: string;
let azithro: string, para: string, panto: string;
const batch: Record<string, string> = {};

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function one(sql: string, params: unknown[] = []): Promise<Row> {
  return (await db.query<Row>(sql, params)).rows[0];
}
async function expectError(p: Promise<unknown>, re: RegExp) {
  await expect(p).rejects.toThrow(re);
}

async function postBill(date: string, lines: Array<{ productId: string; qty: number; unit?: string; taxable: number; batchNo: string; expiry: string; mrp: number }>) {
  const items = lines.map((l) => {
    const half = Math.round((l.taxable * 5) / 200);
    return {
      product_id: l.productId, description: "Medicine", hsn_code: "3004", quantity: String(l.qty), unit_code: l.unit ?? "PCS",
      rate_paise: Math.round(l.taxable / l.qty), price_includes_tax: false, discount_paise: 0, taxable_paise: l.taxable, gst_rate: 5,
      cess_rate: 0, cgst_paise: half, sgst_paise: half, igst_paise: 0, cess_paise: 0, total_paise: l.taxable + 2 * half,
      batch_no: l.batchNo, expiry_date: l.expiry, mrp_paise: l.mrp,
    };
  });
  const sum = (k: "taxable_paise" | "cgst_paise" | "sgst_paise" | "total_paise") => items.reduce((a, i) => a + i[k], 0);
  const payload = {
    id: null, business_id: biz.id, outlet_id: biz.outletId, vendor_id: vendor, vendor_invoice_number: `SPA-${randomUUID().slice(0, 6)}`,
    vendor_invoice_date: date, place_of_supply_state: "24", is_inter_state: false, subtotal_paise: sum("taxable_paise"), discount_paise: 0,
    taxable_paise: sum("taxable_paise"), cgst_paise: sum("cgst_paise"), sgst_paise: sum("sgst_paise"), igst_paise: 0, cess_paise: 0,
    round_off_paise: 0, total_paise: sum("total_paise"), attachment_paths: [], notes: null, items,
  };
  const id = await asService(db, (s) => s.rpc<string>("save_purchase_bill", { p_actor: owner, p: JSON.stringify(payload) }));
  await rpc(owner, "post_purchase_bill", { p_bill_id: id });
  const rows = (await db.query<Row>(`select id, batch_no from public.stock_batches where purchase_bill_id = $1`, [id])).rows;
  for (const r of rows) batch[r.batch_no] = r.id;
}

type SaleLine = PayloadLine & { meta?: Record<string, unknown>; unitCode?: string };
function sale(lines: SaleLine[], meta?: Record<string, unknown>) {
  const p: any = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines, sellerState: "24" }); // eslint-disable-line @typescript-eslint/no-explicit-any
  p.items = p.items.map((it: Row, i: number) => ({ ...it, ...(lines[i].unitCode ? { unit_code: lines[i].unitCode } : {}), ...(lines[i].meta ? { meta: lines[i].meta } : {}) }));
  if (meta) p.meta = meta;
  return p;
}
function post(actor: string, p: unknown) {
  return asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: actor, p: JSON.stringify(p) }));
}
async function left(): Promise<Record<string, number>> {
  const rows = await asUser(db, owner, (s) => s.query<Row>(`select batch_id, remaining_qty from public.batch_stock($1, $2)`, [biz.id, biz.outletId]));
  const byId = Object.fromEntries(rows.map((r) => [r.batch_id, Number(r.remaining_qty)]));
  return Object.fromEntries(Object.entries(batch).map(([no, id]) => [no, byId[id]]));
}
async function approval(requestedBy: string) {
  const r = await one(
    `insert into public.manager_approvals (business_id, outlet_id, kind, requested_by, approved_by, reason, expires_at)
     values ($1, $2, 'other', $3, $4, 'Expired batch', now() + interval '10 minutes') returning id`,
    [biz.id, biz.outletId, requestedBy, manager],
  );
  return r.id as string;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "hetal@sanjeevani.in", "Hetal");
  cashier = await createUser(db, "jay@sanjeevani.in", "Jay");
  manager = await createUser(db, "mgr@sanjeevani.in", "Manager");
  outsider = await createUser(db, "x@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "Sanjeevani Medicals", gstin: "24AAPFU0939F1ZV", stateCode: "24", prefix: "SM" });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, manager, "manager");
  vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name) values ($1, $2, 'Shah Pharma')`, [vendor, biz.id]);
  azithro = await createProduct(db, biz, { name: "Azithromycin 500", gst_rate: 5, hsn_code: "3004", sale_price_paise: 112_00 });
  para = await createProduct(db, biz, { name: "Paracetamol 650", gst_rate: 5, hsn_code: "3004", sale_price_paise: 2_06 });
  await db.query(`update public.products set unit_code = 'TBS' where id = $1`, [para]);
  await db.query(`insert into public.product_units (business_id, product_id, unit_code, factor, price_paise) values ($1, $2, 'PAC', 15, 3094)`, [biz.id, para]);
  panto = await createProduct(db, biz, { name: "Pantoprazole 40", gst_rate: 5, hsn_code: "3004", sale_price_paise: 160_00 });
  await db.query(`update public.products set requires_prescription = true where id in ($1, $2)`, [azithro, panto]);

  await postBill("2026-09-01", [
    { productId: azithro, qty: 6, taxable: 600_00, batchNo: "B1", expiry: "2027-03-31", mrp: 119_00 },
    { productId: para, qty: 2, unit: "PAC", taxable: 50_00, batchNo: "P0", expiry: "2025-11-30", mrp: 33_00 },
    { productId: panto, qty: 12, taxable: 1_400_00, batchNo: "PT9", expiry: "2028-05-31", mrp: 160_00 },
  ]);
  await postBill("2026-10-01", [
    { productId: azithro, qty: 10, taxable: 1_000_00, batchNo: "B2", expiry: "2028-01-31", mrp: 112_00 },
    { productId: para, qty: 20, unit: "PAC", taxable: 500_00, batchNo: "P1", expiry: "2027-08-31", mrp: 33_00 },
  ]);
}, 600_000);

describe("batches at the till (D09)", () => {
  it("buys tablets by the strip: 30 + 300 tablets, MRP per strip of 15", async () => {
    expect(await stockOf(db, para, biz.outletId)).toBe(330);
    expect(await left()).toMatchObject({ B1: 6, B2: 10, P0: 30, P1: 300, PT9: 12 });
    const p0 = await one(`select unit_factor from public.stock_batches where id = $1`, [batch.P0]);
    expect(Number(p0.unit_factor)).toBe(15);
  });

  it("revised MRP per batch; the till price is the lower of the product price and the batch MRP", async () => {
    await expectError(rpc(cashier, "set_batch_price", { p_batch_id: batch.B1, p_sale_mrp_paise: 111_56 }), /Not allowed/);
    await expectError(rpc(owner, "set_batch_price", { p_batch_id: batch.B1, p_sale_mrp_paise: 125_00 }), /more than the printed MRP/);
    await rpc(owner, "set_batch_price", { p_batch_id: batch.B1, p_sale_mrp_paise: 111_56 });
    await rpc(owner, "set_batch_price", { p_batch_id: batch.P1, p_sale_mrp_paise: 30_94 });
    const bs = await asUser(db, cashier, (s) => s.query<Row>(`select * from public.pos_batches($1)`, [biz.outletId]));
    const az = bs.filter((b) => b.product_id === azithro).map((b) => b.batch_no);
    expect(az).toEqual(["B1", "B2"]); // first expiry first
    expect(Number(bs.find((b) => b.batch_no === "B1")!.sale_mrp_paise)).toBe(111_56);
    const price = (id: string, f: number) => asService(db, (s) => s.one<Row>(`select public.batch_unit_price($1, $2) as p`, [id, f]));
    expect(Number((await price(batch.B1, 1)).p)).toBe(111_56);
    expect(Number((await price(batch.P1, 1)).p)).toBe(2_06); // ₹30.94 ÷ 15 = 2.0627
    expect(Number((await price(batch.P1, 15)).p)).toBe(30_94); // a full strip
    const ok = (item: Row) => asService(db, (s) => s.one<Row>(`select public.batch_price_ok($1, $2, $3) as ok`, [biz.id, azithro, JSON.stringify(item)]));
    expect((await ok({ unit_price_paise: 111_56, unit_code: "PCS", meta: { batch_id: batch.B1 } })).ok).toBe(true);
    expect((await ok({ unit_price_paise: 112_00, unit_code: "PCS", meta: { batch_id: batch.B1 } })).ok).toBe(false);
    expect((await ok({ unit_price_paise: 111_56, unit_code: "PCS", meta: { batch_id: batch.P1 } })).ok).toBe(false);
    expect((await ok({ unit_price_paise: 111_56 })).ok).toBe(false);
  });

  let desaiBill: string;
  it("Desai's bill: each line takes its own batch; the prescription is kept", async () => {
    const p = sale(
      [
        { productId: azithro, quantity: 1, unitPricePaise: 111_56, discountPaise: 11_16, gstRate: 5, hsnCode: "3004", meta: { batch_id: batch.B1 } },
        { productId: para, quantity: 10, unitPricePaise: 2_06, gstRate: 5, hsnCode: "3004", unitCode: "TBS", meta: { batch_id: batch.P1 } },
        { productId: panto, quantity: 2, unitPricePaise: 160_00, discountPaise: 32_00, gstRate: 5, hsnCode: "3004", meta: { batch_id: batch.PT9 } },
      ],
      { prescription: { doctor: "Dr. Mehta", reg_no: "G-22871", patient: "Mr. Desai", rx_no: "RX-1" } },
    );
    const r = await post(owner, p);
    desaiBill = r.invoice_id;
    expect(await left()).toMatchObject({ B1: 5, B2: 10, P0: 30, P1: 290, PT9: 10 });
    const rx = await one(`select doctor_name, doctor_reg_no, patient_name from public.sale_prescriptions where invoice_id = $1`, [desaiBill]);
    expect(rx).toEqual({ doctor_name: "Dr. Mehta", doctor_reg_no: "G-22871", patient_name: "Mr. Desai" });
    const reg = await asUser(db, owner, (s) => s.query<Row>(`select item, batch_no, doctor_reg_no from public.prescription_register($1, '2026-01-01', '2027-12-31')`, [biz.id]));
    expect(reg.map((x) => x.batch_no).sort()).toEqual(["B1", "PT9"]);
  });

  it("a batch of another product is ignored, never blocks the sale, and is logged", async () => {
    const before = await left();
    const p = sale([{ productId: azithro, quantity: 1, unitPricePaise: 112_00, gstRate: 5, meta: { batch_id: batch.PT9 } }]);
    const r = await post(owner, p);
    expect((await left()).PT9).toBe(before.PT9);
    const log = await one(`select action from public.audit_log where entity_id = $1 and action = 'sale.batch_ignored'`, [r.invoice_id]);
    expect(log.action).toBe("sale.batch_ignored");
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: r.invoice_id, p_reason: "Test bill" });
    expect(await left()).toMatchObject(before);
  });

  it("the expired P0 is blocked without a manager's PIN; with one it goes through once", async () => {
    const line = { productId: para, quantity: 10, unitPricePaise: 2_06, gstRate: 5, hsnCode: "3004", unitCode: "TBS" };
    await expectError(post(cashier, sale([{ ...line, meta: { batch_id: batch.P0 } }])), /expired on 30-11-2025/);
    // An approval asked for by someone else does not count.
    const wrong = await approval(owner);
    await expectError(post(cashier, sale([{ ...line, meta: { batch_id: batch.P0, batch_approval_id: wrong } }])), /something else/);
    const id = await approval(cashier);
    const r = await post(cashier, sale([{ ...line, meta: { batch_id: batch.P0, batch_approval_id: id } }]));
    expect(await left()).toMatchObject({ P0: 20, P1: 290 });
    const used = await one(`select used_at, used_document_id from public.manager_approvals where id = $1`, [id]);
    expect(used.used_document_id).toBe(r.invoice_id);
    await expectError(post(cashier, sale([{ ...line, meta: { batch_id: batch.P0, batch_approval_id: id } }])), /already been used/);
    // Cancelling the bill puts the tablets back into P0.
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: r.invoice_id, p_reason: "Should not have sold it" });
    expect(await left()).toMatchObject({ P0: 30, P1: 290 });
  });

  it("Desai returns one Pantoprazole strip: it goes back into PT9", async () => {
    const item = await one(`select id from public.sales_invoice_items where invoice_id = $1 and product_id = $2`, [desaiBill, panto]);
    await rpc(owner, "create_credit_note", { p_invoice_id: desaiBill, p_items: JSON.stringify([{ invoice_item_id: item.id, quantity: 1 }]), p_reason: "Doctor changed the medicine", p_restock: true });
    expect(await left()).toMatchObject({ PT9: 11 });
    expect(await stockOf(db, panto, biz.outletId)).toBe(11);
    // The credit note line and the stock it put back carry the batch (same columns as the refunds builder's).
    const cn = await one(`select ci.batch_id, ci.credit_note_id from public.credit_note_items ci join public.credit_notes c on c.id = ci.credit_note_id where c.invoice_id = $1`, [desaiBill]);
    expect(cn.batch_id).toBe(batch.PT9);
    const mv = await one(`select batch_id from public.stock_movements where source_table = 'credit_notes' and source_id = $1`, [cn.credit_note_id]);
    expect(mv.batch_id).toBe(batch.PT9);
    expect(Number((await one(`select count(*) as n from public.stock_batch_moves where source_table = 'credit_notes' and source_id = $1`, [cn.credit_note_id])).n)).toBe(1);
  });

  it("a return that came back damaged (refunds' screens write it off at once) leaves the batch as it was and goes to the Damaged bin", async () => {
    const cn = await one(`select credit_note_id from public.credit_note_items ci join public.credit_notes c on c.id = ci.credit_note_id where c.invoice_id = $1`, [desaiBill]);
    await db.query(
      `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type, source_table, source_id, note, batch_id)
       values ($1, $2, $3, 1, 'sale_return', 'credit_notes', $4, 'Return', $5)`,
      [biz.id, biz.outletId, panto, cn.credit_note_id, batch.PT9],
    );
    await db.query(
      `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type, source_table, source_id, reason, note, batch_id)
       values ($1, $2, $3, -1, 'adjustment', 'credit_notes', $4, 'damage', 'Damaged return', $5)`,
      [biz.id, biz.outletId, panto, cn.credit_note_id, batch.PT9],
    );
    expect(await left()).toMatchObject({ PT9: 11 });
    const bins = await asUser(db, owner, (s) => s.query<Row>(`select * from public.stock_bins($1)`, [biz.outletId]));
    expect(bins.map((b) => [b.product_name, b.bin, Number(b.quantity)])).toEqual([["Pantoprazole 40", "damaged", 1]]);
  });

  it("writing off the expired batch takes it from that batch", async () => {
    await expectError(rpc(cashier, "write_off_batch", { p_batch_id: batch.P0, p_quantity: 30, p_reason: "expired", p_note: null }), /Not allowed/);
    await rpc(owner, "write_off_batch", { p_batch_id: batch.P0, p_quantity: 30, p_reason: "expired", p_note: null });
    expect(await left()).toMatchObject({ P0: 0, P1: 290 });
    expect(await stockOf(db, para, biz.outletId)).toBe(290);
  });

  it("sales without a batch (an old till) still come off the oldest batch", async () => {
    await post(owner, sale([{ productId: azithro, quantity: 2, unitPricePaise: 112_00, gstRate: 5, hsnCode: "3004" }]));
    expect(await left()).toMatchObject({ B1: 3, B2: 10 });
  });

  it("wave 2 integration: a cashier bills a batch at its batch MRP; any other changed price is still refused", async () => {
    // B1's revised MRP is ₹111.56 while the product price is ₹112 (20261221090300: batch_price_ok in the price check).
    const r = await post(cashier, sale([{ productId: azithro, quantity: 1, unitPricePaise: 111_56, gstRate: 5, hsnCode: "3004", meta: { batch_id: batch.B1 } }]));
    expect(r.invoice_id).toBeTruthy();
    expect(await left()).toMatchObject({ B1: 2 });
    await expectError(
      post(cashier, sale([{ productId: azithro, quantity: 1, unitPricePaise: 111_56, gstRate: 5, hsnCode: "3004" }])),
      /not allowed to change the price/,
    );
  });

  it("another business sees no batch moves or prescriptions", async () => {
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.stock_batch_moves`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.sale_prescriptions`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.pos_batches($1)`, [biz.outletId]))).toHaveLength(0);
    await expectError(asUser(db, outsider, (s) => s.query(`select * from public.prescription_register($1, '2026-01-01', '2027-01-01')`, [biz.id])), /Not allowed/);
    expect(other.id).toBeTruthy();
  });
});
