import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";

// Wave 2 stock 5/6 + 6/6 (20261221070400, 20261221070500): count with bins and approval, write-off ITC (D25),
// staff meal and production with waste (D29).

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, tiwari: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let vendor: string;
let salt: string, oil: string, sugar: string, noodles: string, butter: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function one(sql: string, params: unknown[] = []): Promise<Row> {
  return (await db.query<Row>(sql, params)).rows[0];
}
async function expectError(p: Promise<unknown>, re: RegExp) {
  await expect(p).rejects.toThrow(re);
}
const pause = () => new Promise((r) => setTimeout(r, 15));
/** The moment a row is counted (the screen sends it with the row). */
async function now(): Promise<string> {
  await pause();
  const t = new Date().toISOString();
  await pause();
  return t;
}
async function sold(productId: string, qty: number) {
  await db.query(`insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, $4, 'sale')`, [biz.id, biz.outletId, productId, -qty]);
}

async function purchase(lines: Array<{ productId: string; qty: number; rate: number; gst: number }>) {
  const items = lines.map((l) => {
    const taxable = Math.round(l.qty * l.rate);
    const half = Math.round((taxable * l.gst) / 200);
    return {
      product_id: l.productId, description: "Goods", hsn_code: "1902", quantity: String(l.qty), unit_code: "PCS",
      rate_paise: l.rate, price_includes_tax: false, discount_paise: 0, taxable_paise: taxable, gst_rate: l.gst, cess_rate: 0,
      cgst_paise: half, sgst_paise: half, igst_paise: 0, cess_paise: 0, total_paise: taxable + 2 * half,
    };
  });
  const sum = (k: "taxable_paise" | "cgst_paise" | "sgst_paise" | "total_paise") => items.reduce((a, i) => a + i[k], 0);
  const payload = {
    id: null, business_id: biz.id, outlet_id: biz.outletId, vendor_id: vendor, vendor_invoice_number: `AB-${randomUUID().slice(0, 6)}`,
    vendor_invoice_date: "2026-12-15", place_of_supply_state: "22", is_inter_state: false, subtotal_paise: sum("taxable_paise"),
    discount_paise: 0, taxable_paise: sum("taxable_paise"), cgst_paise: sum("cgst_paise"), sgst_paise: sum("sgst_paise"), igst_paise: 0,
    cess_paise: 0, round_off_paise: 0, total_paise: sum("total_paise"), attachment_paths: [], notes: null, items,
  };
  const id = await asService(db, (s) => s.rpc<string>("save_purchase_bill", { p_actor: owner, p: JSON.stringify(payload) }));
  await rpc(owner, "post_purchase_bill", { p_bill_id: id });
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "agrawal@annapurna.in", "Mr Agrawal");
  tiwari = await createUser(db, "tiwari@annapurna.in", "Tiwari");
  cashier = await createUser(db, "neelam@annapurna.in", "Neelam");
  outsider = await createUser(db, "x@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "Annapurna Super Bazaar", gstin: "22AAPFU0939F1ZV", stateCode: "22", prefix: "AS" });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });
  await addMember(db, biz, tiwari, "manager");
  await addMember(db, biz, cashier, "cashier");
  vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name) values ($1, $2, 'Wholesale')`, [vendor, biz.id]);
  salt = await createProduct(db, biz, { name: "Salt 1 kg", gst_rate: 0 });
  oil = await createProduct(db, biz, { name: "Sunflower oil 1 L", gst_rate: 5 });
  sugar = await createProduct(db, biz, { name: "Sugar loose", gst_rate: 5 });
  await db.query(`update public.products set unit_code = 'KGS' where id = $1`, [sugar]);
  noodles = await createProduct(db, biz, { name: "Instant noodles", gst_rate: 5 });
  butter = await createProduct(db, biz, { name: "Butter 100 g", gst_rate: 5 });
}, 600_000);

describe("D25: counting on a Sunday morning while the shop sells", () => {
  let countId: string;
  let items: Array<Record<string, unknown>>;
  it("counts per row at its own moment, with cartons, tare, damaged and expired", async () => {
    // 09:00 snapshot: the stock comes from the supplier bills (so each item has its cost and GST rate).
    await purchase([
      { productId: salt, qty: 140, rate: 22_00, gst: 0 },
      { productId: oil, qty: 64, rate: 128_00, gst: 5 },
      { productId: sugar, qty: 182.4, rate: 40_00, gst: 5 },
      { productId: noodles, qty: 300, rate: 12_00, gst: 5 },
      { productId: butter, qty: 40, rate: 52_00, gst: 5 },
    ]);
    const oilAt = await now(); // 09:15
    await sold(noodles, 6);
    const noodlesAt = await now(); // 09:20
    await sold(sugar, 4.5);
    const sugarAt = await now(); // 09:30
    await sold(salt, 5);
    const saltAt = await now(); // 09:40
    const butterAt = await now(); // 09:50
    await purchase([{ productId: noodles, qty: 48, rate: 12_00, gst: 5 }]); // 10:00 delivery
    await sold(oil, 4);
    await sold(noodles, 11);
    await sold(sugar, 6);
    await sold(salt, 4);
    await sold(butter, 3);
    items = [
      { product_id: oil, counted: "63", counted_at: oilAt, detail: { packs: 5, pack_unit: "BOX", factor: 12, pieces: 3 } },
      { product_id: noodles, counted: "262", damaged: "32", first_counted: "262", counted_at: noodlesAt, detail: { packs: 2, pack_unit: "CTN", factor: 96, pieces: 70 } },
      { product_id: sugar, counted: "176", counted_at: sugarAt, detail: { full: "150", gross: "26.150", tare: "0.150" } },
      { product_id: salt, counted: "133", counted_at: saltAt, detail: { packs: 6, pack_unit: "CTN", factor: 20, pieces: 13 } },
      { product_id: butter, counted: "36", expired: "4", counted_at: butterAt },
    ];
  });

  it("Tiwari cannot post write-offs over ₹100 an item without the owner's or a manager's PIN", async () => {
    await expectError(
      rpc(tiwari, "post_stock_count", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items }) }),
      /Sunflower oil 1 L.*Instant noodles.*Butter 100 g|need the owner/,
    );
    // Nothing was written.
    expect(await stockOf(db, oil, biz.outletId)).toBe(60);
  });

  it("with Mr Agrawal's approval: stock is kept for sales and the delivery, damaged and expired go to their bins", async () => {
    const appr = await one(
      `insert into public.manager_approvals (business_id, outlet_id, kind, requested_by, approved_by, reason, expires_at)
       values ($1, $2, 'other', $3, $4, 'Stock count write-offs', now() + interval '10 minutes') returning id`,
      [biz.id, biz.outletId, tiwari, owner],
    );
    const r = await rpc<Row>(tiwari, "post_stock_count", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items, approval_id: appr.id }) });
    countId = r.id;
    expect(await stockOf(db, oil, biz.outletId)).toBe(59);
    expect(await stockOf(db, noodles, biz.outletId)).toBe(299);
    expect(await stockOf(db, sugar, biz.outletId)).toBe(170);
    expect(await stockOf(db, salt, biz.outletId)).toBe(129);
    expect(await stockOf(db, butter, biz.outletId)).toBe(33);
    const bins = await asUser(db, cashier, (s) => s.query<Row>(`select product_name, bin, quantity from public.stock_bins($1)`, [biz.outletId]));
    expect(bins.map((b) => [b.product_name, b.bin, Number(b.quantity)])).toEqual([["Butter 100 g", "expired", 4], ["Instant noodles", "damaged", 32]]);
    const lines = (await db.query<Row>(`select product_id, variance, damaged_qty, expired_qty, loss_paise, count_detail from public.stock_count_items where count_id = $1`, [countId])).rows;
    const loss = Object.fromEntries(lines.map((l) => [l.product_id, Number(l.loss_paise)]));
    expect([loss[salt], loss[oil], loss[sugar], loss[noodles], loss[butter]]).toEqual([44_00, 128_00, 76_00, 384_00, 208_00]);
    expect(lines.find((l) => l.product_id === oil)!.count_detail).toEqual({ packs: 5, pack_unit: "BOX", factor: 12, pieces: 3 });
    expect((await one(`select used_document_id from public.manager_approvals where id = $1`, [appr.id])).used_document_id).toBe(countId);
  });

  it("ITC to reverse for the goods lost: ₹39.80 (salt is nil-rated)", async () => {
    const rows = await asUser(db, owner, (s) => s.query<Row>(`select category, product_name, cost_paise, itc_paise, gst_rate from public.stock_write_off_itc($1, current_date - 1, current_date + 1) where source_id = $2`, [biz.id, countId]));
    const by = Object.fromEntries(rows.map((r) => [`${r.product_name}:${r.category}`, Number(r.itc_paise)]));
    expect(by).toEqual({
      "Salt 1 kg:shortage": 0,
      "Sunflower oil 1 L:shortage": 6_40,
      "Sugar loose:shortage": 3_80,
      "Instant noodles:damaged": 19_20,
      "Butter 100 g:expired": 10_40,
    });
    expect(rows.reduce((a, r) => a + Number(r.itc_paise), 0)).toBe(39_80);
    const total = await rpc<Row>(owner, "stock_write_off_itc_total", { p_business_id: biz.id, p_period: new Date().toISOString().slice(0, 10), p_gstin: null });
    expect(Number(total.itc_paise)).toBeGreaterThanOrEqual(39_80);
    await expectError(asUser(db, cashier, (s) => s.query(`select * from public.stock_write_off_itc($1, current_date, current_date)`, [biz.id])), /Not allowed/);
  });

  it("the bins are cleared: torn noodles thrown away, one butter back on the shelf", async () => {
    await expectError(rpc(owner, "clear_stock_bin", { p: JSON.stringify({ outlet_id: biz.outletId, product_id: noodles, bin: "damaged", quantity: "33", action: "thrown" }) }), /Only 32/);
    await rpc(owner, "clear_stock_bin", { p: JSON.stringify({ outlet_id: biz.outletId, product_id: noodles, bin: "damaged", quantity: "32", action: "thrown" }) });
    await rpc(owner, "clear_stock_bin", { p: JSON.stringify({ outlet_id: biz.outletId, product_id: butter, bin: "expired", quantity: "1", action: "to_shelf", note: "Date misread" }) });
    expect(await stockOf(db, noodles, biz.outletId)).toBe(299);
    expect(await stockOf(db, butter, biz.outletId)).toBe(34);
    const bins = await asUser(db, owner, (s) => s.query<Row>(`select product_name, quantity from public.stock_bins($1)`, [biz.outletId]));
    expect(bins.map((b) => [b.product_name, Number(b.quantity)])).toEqual([["Butter 100 g", 3]]);
    await expectError(rpc(cashier, "clear_stock_bin", { p: JSON.stringify({ outlet_id: biz.outletId, product_id: butter, bin: "expired", quantity: "1", action: "thrown" }) }), /Not allowed/);
  });

  it("the owner posts without asking; an old screen's count works as before", async () => {
    await rpc(owner, "post_stock_count", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items: [{ product_id: oil, counted: "50" }] }) });
    expect(await stockOf(db, oil, biz.outletId)).toBe(50);
  });

  it("settings: the owner changes the limits; a cashier cannot", async () => {
    await expectError(rpc(cashier, "save_stock_settings", { p: JSON.stringify({ business_id: biz.id, recount_percent: 3 }) }), /Not allowed/);
    await rpc(owner, "save_stock_settings", { p: JSON.stringify({ business_id: biz.id, recount_percent: 3, count_approval_paise: null, transfer_markup_percent: 12 }) });
    const s = await asUser(db, tiwari, (x) => x.one<Row>(`select recount_percent, count_approval_paise, transfer_markup_percent from public.stock_settings where business_id = $1`, [biz.id]));
    expect([Number(s.recount_percent), s.count_approval_paise, Number(s.transfer_markup_percent)]).toEqual([3, null, 12]);
    // No limit any more: Tiwari posts a big write-off alone.
    await rpc(tiwari, "post_stock_count", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items: [{ product_id: oil, counted: "40" }] }) });
    expect(await stockOf(db, oil, biz.outletId)).toBe(40);
  });
});

describe("D29: staff meal in one step, production with burnt pieces", () => {
  it("staff breakfast: 3 croissants, not a sale", async () => {
    const croissant = await createProduct(db, biz, { name: "Butter croissant", gst_rate: 5, cost_paise: 13_33, opening: 20 });
    const meal = { client_uuid: randomUUID(), outlet_id: biz.outletId, note: "Breakfast", items: [{ product_id: croissant, quantity: "3" }] };
    await expectError(rpc(cashier, "post_staff_meal", { p: JSON.stringify(meal) }), /Not allowed/);
    await rpc(tiwari, "post_staff_meal", { p: JSON.stringify(meal) });
    await rpc(tiwari, "post_staff_meal", { p: JSON.stringify(meal) }); // a double tap
    expect(await stockOf(db, croissant, biz.outletId)).toBe(17);
    const m = await one(`select movement_type, reason from public.stock_movements where product_id = $1 and quantity_delta = -3`, [croissant]);
    expect(m).toEqual({ movement_type: "staff_meal", reason: "staff_meal" });
  });

  it("146 good + 4 burnt: ingredients for 150, 146 on the shelf, 4 wasted; cancelling undoes it all", async () => {
    const dough = await createProduct(db, biz, { name: "Croissant dough", gst_rate: 5, opening: 20 });
    await db.query(`update public.products set unit_code = 'KGS' where id = $1`, [dough]);
    const croissant = await createProduct(db, biz, { name: "Croissant (bakery)", gst_rate: 5 });
    await rpc(owner, "save_recipe", { p_product_id: croissant, p_items: JSON.stringify([{ ingredient_id: dough, quantity: "80", unit_code: "GMS" }]) });
    const r = await rpc<Row>(owner, "post_production", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items: [{ product_id: croissant, quantity: "146", wasted: "4" }] }) });
    expect(await stockOf(db, croissant, biz.outletId)).toBe(146);
    expect(await stockOf(db, dough, biz.outletId)).toBe(8); // 20 − 150 × 0.08
    const line = await one(`select quantity, wasted_quantity from public.production_items where entry_id = $1`, [r.id]);
    expect([Number(line.quantity), Number(line.wasted_quantity)]).toEqual([150, 4]);
    const w = await one(`select reason, quantity_delta from public.stock_movements where source_id = $1 and movement_type = 'wastage'`, [r.id]);
    expect([w.reason, Number(w.quantity_delta)]).toEqual(["burnt", -4]);
    await rpc(owner, "cancel_production", { p_entry_id: r.id, p_reason: "Wrong batch" });
    expect(await stockOf(db, croissant, biz.outletId)).toBe(0);
    expect(await stockOf(db, dough, biz.outletId)).toBe(20);
  });

  it("other businesses see no bins or staff meals", async () => {
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.stock_bin_moves`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.staff_meals`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.stock_settings`))).toHaveLength(0);
    await expectError(asUser(db, outsider, (s) => s.query(`select * from public.stock_bins($1)`, [biz.outletId])), /Not allowed/);
    expect(other.id).toBeTruthy();
  });
});
