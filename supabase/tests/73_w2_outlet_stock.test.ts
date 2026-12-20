import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

// Wave 2 stock 4/6 (20261221070300): other outlets' stock at billing, kept at B and handed over there (D14).

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, kiranA: string, cashierB: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let vesu: string;
let strideMax: string, socks: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function one(sql: string, params: unknown[] = []): Promise<Row> {
  return (await db.query<Row>(sql, params)).rows[0];
}
async function expectError(p: Promise<unknown>, re: RegExp) {
  await expect(p).rejects.toThrow(re);
}
function billAtA(handOverAt: string | null) {
  const p: any = buildInvoicePayload({ // eslint-disable-line @typescript-eslint/no-explicit-any
    businessId: biz.id,
    outletId: biz.outletId,
    sellerState: "24",
    customer: { name: "Neel", phone: "+919800000001" },
    lines: [
      { productId: strideMax, description: "Stride Max 10", quantity: 1, unitPricePaise: 3_299_00, gstRate: 18, hsnCode: "6404" },
      { productId: socks, description: "Sports socks", quantity: 1, unitPricePaise: 299_00, gstRate: 5, hsnCode: "6115" },
    ],
  });
  if (handOverAt) p.items[0].meta = { handover_outlet_id: handOverAt };
  return p;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@stepup.in", "Owner");
  kiranA = await createUser(db, "kiran@stepup.in", "Kiran");
  cashierB = await createUser(db, "vesu@stepup.in", "Vesu cashier");
  outsider = await createUser(db, "x@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "StepUp Shoes", gstin: "24AAPFU0939F1ZV", stateCode: "24", prefix: "A" });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });
  vesu = (await one(`insert into public.outlets (business_id, name, state_code) values ($1, 'B Vesu', '24') returning id`, [biz.id])).id;
  await addMember(db, biz, kiranA, "cashier", { outletIds: [biz.outletId] });
  await addMember(db, biz, cashierB, "cashier", { outletIds: [vesu] });
  strideMax = await createProduct(db, biz, { name: "Stride Max 10", gst_rate: 18, hsn_code: "6404", sale_price_paise: 3_299_00 });
  socks = await createProduct(db, biz, { name: "Sports socks", gst_rate: 5, hsn_code: "6115", sale_price_paise: 299_00, opening: 10 });
  await db.query(`insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 2, 'opening')`, [biz.id, vesu, strideMax]);
}, 600_000);

describe("the shoe is only at B Vesu (D14)", () => {
  it("a cashier at A sees 'B Vesu has 2' though she does not work there", async () => {
    const rows = await asUser(db, kiranA, (s) => s.query<Row>(`select * from public.outlet_stock_elsewhere($1, $2::uuid[])`, [biz.id, `{${strideMax},${socks}}`]));
    const shoe = rows.filter((r) => r.product_id === strideMax).map((r) => [r.outlet_name, Number(r.quantity), Number(r.kept)]);
    expect(shoe).toEqual([["B Vesu", 2, 0]]);
  });

  let billId: string;
  it("billed at A, handed over at B: A never goes negative, B has one less and keeps it for Neel", async () => {
    const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: kiranA, p: JSON.stringify(billAtA(vesu)) }));
    billId = r.invoice_id;
    expect(await stockOf(db, strideMax, biz.outletId)).toBe(0);
    expect(await stockOf(db, strideMax, vesu)).toBe(1);
    expect(await stockOf(db, socks, biz.outletId)).toBe(9);
    const res = await one(`select status, quantity, outlet_id, billed_outlet_id, customer_name, invoice_number from public.stock_reservations where sales_invoice_id = $1`, [billId]);
    expect(res).toMatchObject({ status: "kept", outlet_id: vesu, billed_outlet_id: biz.outletId, customer_name: "Neel" });
    const rows = await asUser(db, kiranA, (s) => s.query<Row>(`select * from public.outlet_stock_elsewhere($1, $2::uuid[])`, [biz.id, `{${strideMax}}`]));
    expect(rows.map((r) => [r.outlet_name, Number(r.quantity), Number(r.kept)])).toEqual([["B Vesu", 1, 1], ["Main Shop", 0, 0]]);
    // One trigger for the key (shared with the exchange screen), whatever was merged before.
    const triggers = await db.query<Row>(
      `select tgname from pg_trigger where tgrelid = 'public.sales_invoice_items'::regclass and not tgisinternal and (tgname like '%handover%' or tgname like '%reserve%')`,
    );
    expect(triggers.rows.map((t) => t.tgname)).toEqual(["sales_invoice_items_handover"]);
  });

  it("B's cashier hands it over next morning (A's cashier cannot); stock does not move again", async () => {
    const res = await one(`select id from public.stock_reservations where sales_invoice_id = $1`, [billId]);
    await expectError(rpc(kiranA, "hand_over_reservation", { p_reservation_id: res.id }), /Not allowed/);
    const seen = await asUser(db, cashierB, (s) => s.query<Row>(`select id, product_name from public.stock_reservations where status = 'kept'`));
    expect(seen.map((r) => r.product_name)).toEqual(["Stride Max 10"]);
    await rpc(cashierB, "hand_over_reservation", { p_reservation_id: res.id });
    expect(await stockOf(db, strideMax, vesu)).toBe(1);
    expect(await stockOf(db, strideMax, biz.outletId)).toBe(0);
    expect((await one(`select status, handed_over_by from public.stock_reservations where id = $1`, [res.id]))).toMatchObject({ status: "handed_over", handed_over_by: cashierB });
    await expectError(rpc(cashierB, "hand_over_reservation", { p_reservation_id: res.id }), /already handed over/);
  });

  it("refuses when B has none left and the shop blocks negative stock; refuses another business's outlet", async () => {
    await db.query(`update public.businesses set allow_negative_stock = false where id = $1`, [biz.id]);
    const p = billAtA(vesu);
    p.items[0].quantity = 2;
    await expectError(asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) })), /Not enough stock/);
    await db.query(`update public.businesses set allow_negative_stock = true where id = $1`, [biz.id]);
    await expectError(asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(billAtA(other.outletId)) })), /not one of yours/);
  });

  it("cancelling a bill puts the pair back on B's shelf; a manager can release one (A gives its own)", async () => {
    const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(billAtA(vesu)) }));
    expect(await stockOf(db, strideMax, vesu)).toBe(0);
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: r.invoice_id, p_reason: "Changed his mind" });
    expect(await stockOf(db, strideMax, biz.outletId)).toBe(0);
    expect(await stockOf(db, strideMax, vesu)).toBe(1);
    expect((await one(`select status from public.stock_reservations where sales_invoice_id = $1`, [r.invoice_id])).status).toBe("released");

    const r2 = await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(billAtA(vesu)) }));
    const res2 = await one(`select id from public.stock_reservations where sales_invoice_id = $1`, [r2.invoice_id]);
    await expectError(rpc(cashierB, "release_reservation", { p_reservation_id: res2.id, p_reason: "Taken at A" }), /Not allowed/);
    await rpc(owner, "release_reservation", { p_reservation_id: res2.id, p_reason: "Given at A after all" });
    expect(await stockOf(db, strideMax, biz.outletId)).toBe(-1); // A gave it from its own stock after all
    expect(await stockOf(db, strideMax, vesu)).toBe(1);
  });

  it("a bill without the hand-over key takes A's stock as before; other businesses see nothing", async () => {
    await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(billAtA(null)) }));
    expect(await stockOf(db, strideMax, biz.outletId)).toBe(-2);
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.stock_reservations`))).toHaveLength(0);
    await expectError(asUser(db, outsider, (s) => s.query(`select * from public.outlet_stock_elsewhere($1, $2::uuid[])`, [biz.id, `{${strideMax}}`])), /Not allowed/);
    expect(other.id).toBeTruthy();
  });
});
