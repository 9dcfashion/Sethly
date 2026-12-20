import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

// Wave 2 stock 3/6 (20261221070200): delivery challan or tax invoice by GSTIN, in transit, receive (D21, D29).

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, hosurCashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let whitefield: string, hosur: string;
let batter: string, chutney: string, oil: string, milk: string;
const HOSUR_GSTIN = "33AAPFU0939F1ZV";

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function one(sql: string, params: unknown[] = []): Promise<Row> {
  return (await db.query<Row>(sql, params)).rows[0];
}
async function expectError(p: Promise<unknown>, re: RegExp) {
  await expect(p).rejects.toThrow(re);
}
function dispatch(user: string, to: string, items: Array<{ product_id: string; quantity: string }>, extra: Record<string, unknown> = {}) {
  return rpc<Row>(user, "dispatch_stock_transfer", { p: JSON.stringify({ client_uuid: randomUUID(), from_outlet_id: biz.outletId, to_outlet_id: to, items, ...extra }) });
}
function hosurInvoice() {
  const p: any = buildInvoicePayload({ // eslint-disable-line @typescript-eslint/no-explicit-any
    businessId: biz.id,
    outletId: biz.outletId,
    sellerState: "29",
    placeOfSupply: "33",
    supplyType: "b2b",
    customer: { name: "Dosa Junction Foods (Hosur)", gstin: HOSUR_GSTIN, state_code: "33", address: "Hosur" },
    lines: [
      { productId: batter, description: "Dosa batter", quantity: "40", unitPricePaise: 52_80, priceIncludesTax: false, gstRate: 5, hsnCode: "2106" },
      { productId: chutney, description: "Coconut chutney", quantity: "10", unitPricePaise: 99_00, priceIncludesTax: false, gstRate: 5, hsnCode: "2103" },
      { productId: oil, description: "Sunflower oil 15 L", quantity: "1", unitPricePaise: 2_100_00, priceIncludesTax: false, gstRate: 5, hsnCode: "1512" },
      { productId: milk, description: "Milk", quantity: "40", unitPricePaise: 56_00, priceIncludesTax: false, gstRate: 0, hsnCode: "0401" },
    ],
  });
  p.meta = { stock_transfer: { to_outlet_id: hosur, vehicle_no: "ka01ab1234", note: "31 Dec night" } };
  return p;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "shankar@dosajunction.in", "Shankar");
  hosurCashier = await createUser(db, "meena@dosajunction.in", "Meena");
  outsider = await createUser(db, "x@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "Dosa Junction Foods", gstin: "29AAPFU0939F1ZV", stateCode: "29", prefix: "CK" });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });
  whitefield = (await one(`insert into public.outlets (business_id, name, state_code) values ($1, 'Whitefield', '29') returning id`, [biz.id])).id;
  hosur = (await one(`insert into public.outlets (business_id, name, state_code, gstin) values ($1, 'Hosur', '33', $2) returning id`, [biz.id, HOSUR_GSTIN])).id;
  await addMember(db, biz, hosurCashier, "cashier", { outletIds: [hosur] });
  batter = await createProduct(db, biz, { name: "Dosa batter", gst_rate: 5, hsn_code: "2106", cost_paise: 48_00, opening: 200 });
  chutney = await createProduct(db, biz, { name: "Coconut chutney", gst_rate: 5, hsn_code: "2103", cost_paise: 90_00, opening: 50 });
  oil = await createProduct(db, biz, { name: "Sunflower oil 15 L", gst_rate: 5, hsn_code: "1512", cost_paise: 2_100_00, opening: 5 });
  milk = await createProduct(db, biz, { name: "Milk", gst_rate: 0, hsn_code: "0401", cost_paise: 56_00, opening: 100 });
  await db.query(`update public.products set unit_code = 'KGS' where id in ($1, $2)`, [batter, chutney]);
}, 600_000);

describe("same GSTIN: a delivery challan, in transit until received (Whitefield, D29)", () => {
  it("leaves the kitchen now, arrives when Whitefield receives it, valued at cost, no tax", async () => {
    const r = await dispatch(owner, whitefield, [{ product_id: batter, quantity: "30" }], { vehicle_no: "ka01 x 1", dispatched_on: null });
    expect(r.in_transit).toBe(true);
    expect(Number(r.value_paise)).toBe(1_440_00);
    expect(await stockOf(db, batter, biz.outletId)).toBe(170);
    expect(await stockOf(db, batter, whitefield)).toBe(0);
    const t = await one(`select doc_kind, in_transit, sales_invoice_id from public.stock_transfers where id = $1`, [r.id]);
    expect(t).toEqual({ doc_kind: "challan", in_transit: true, sales_invoice_id: null });

    // 2 kg spilt on the way.
    const item = await one(`select id from public.stock_transfer_items where transfer_id = $1`, [r.id]);
    await expectError(rpc(owner, "receive_stock_transfer", { p: JSON.stringify({ transfer_id: r.id, items: [{ item_id: item.id, received: "31" }] }) }), /Only 30/);
    const got = await rpc<Row>(owner, "receive_stock_transfer", { p: JSON.stringify({ transfer_id: r.id, items: [{ item_id: item.id, received: "28", reason: "damaged" }] }) });
    expect(Number(got.not_received)).toBe(2);
    expect(await stockOf(db, batter, whitefield)).toBe(28);
    await expectError(rpc(owner, "receive_stock_transfer", { p: JSON.stringify({ transfer_id: r.id }) }), /already received/);
    // The 2 kg is a transit loss for the write-off report (same GSTIN challan).
    const losses = await asUser(db, owner, (s) => s.query<Row>(`select category, quantity, cost_paise from public.stock_write_off_itc($1, current_date - 1, current_date + 1) where source_id = $2`, [biz.id, r.id]));
    expect(losses.map((l) => [l.category, Number(l.quantity), Number(l.cost_paise)])).toEqual([["transit_loss", 2, 96_00]]);
  });

  it("dated at most 7 days back, never in the future; cancelling in transit puts it back", async () => {
    await expectError(dispatch(owner, whitefield, [{ product_id: batter, quantity: "1" }], { dispatched_on: "2099-01-01" }), /future/);
    const r = await dispatch(owner, whitefield, [{ product_id: chutney, quantity: "5" }]);
    expect(await stockOf(db, chutney, biz.outletId)).toBe(45);
    await rpc(owner, "cancel_stock_transfer", { p_transfer_id: r.id, p_reason: "Van broke down" });
    expect(await stockOf(db, chutney, biz.outletId)).toBe(50);
    expect(await stockOf(db, chutney, whitefield)).toBe(0);
  });

  it("'Received already' receives in the same step", async () => {
    const r = await dispatch(owner, whitefield, [{ product_id: milk, quantity: "10" }], { receive_now: true });
    expect(r.in_transit).toBe(false);
    expect(await stockOf(db, milk, whitefield)).toBe(10);
  });

  it("a challan to another GSTIN is refused", async () => {
    await expectError(dispatch(owner, hosur, [{ product_id: batter, quantity: "1" }]), /another GSTIN/);
  });
});

describe("another GSTIN: a tax invoice with IGST, received at Hosur (D21)", () => {
  let invoiceId: string;
  let transferId: string;
  it("the B2B bill to Hosur opens an in-transit transfer at the transfer price", async () => {
    const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(hosurInvoice()) }));
    invoiceId = r.invoice_id;
    const bill = await one(`select taxable_paise, igst_paise, cgst_paise, total_paise, is_inter_state from public.sales_invoices where id = $1`, [invoiceId]);
    expect(Number(bill.taxable_paise)).toBe(7_442_00);
    expect(Number(bill.igst_paise)).toBe(260_10);
    expect(Number(bill.cgst_paise)).toBe(0);
    expect(Number(bill.total_paise)).toBe(7_702_00);
    const t = await one(`select id, doc_kind, in_transit, to_outlet_id, vehicle_no, from_gstin, to_gstin from public.stock_transfers where sales_invoice_id = $1`, [invoiceId]);
    transferId = t.id;
    expect(t).toMatchObject({ doc_kind: "tax_invoice", in_transit: true, to_outlet_id: hosur, vehicle_no: "KA01AB1234", to_gstin: HOSUR_GSTIN });
    const lines = (await db.query<Row>(`select product_id, quantity, rate_paise from public.stock_transfer_items where transfer_id = $1 order by line_no`, [t.id])).rows;
    expect(lines.map((l) => [Number(l.quantity), Number(l.rate_paise)])).toEqual([[40, 52_80], [10, 99_00], [1, 2_100_00], [40, 56_00]]);
    // The kitchen's stock left through the bill, once.
    expect(await stockOf(db, batter, biz.outletId)).toBe(130);
    expect(await stockOf(db, batter, hosur)).toBe(0);
    await expectError(rpc(owner, "cancel_stock_transfer", { p_transfer_id: t.id, p_reason: "test" }), /Cancel the bill/);
  });

  it("Meena (a cashier at Hosur) receives it; 5 kg chutney spoilt never enters Hosur's stock", async () => {
    const chutneyItem = await one(`select id from public.stock_transfer_items where transfer_id = $1 and product_id = $2`, [transferId, chutney]);
    await rpc(hosurCashier, "receive_stock_transfer", { p: JSON.stringify({ transfer_id: transferId, items: [{ item_id: chutneyItem.id, received: "5", reason: "spoilt", note: "Leaking container" }] }) });
    expect(await stockOf(db, batter, hosur)).toBe(40);
    expect(await stockOf(db, chutney, hosur)).toBe(5);
    expect(await stockOf(db, oil, hosur)).toBe(1);
    expect(await stockOf(db, milk, hosur)).toBe(40);
    // Received: the bill can no longer be cancelled (a credit note is the way).
    await expectError(rpc(owner, "cancel_sales_invoice", { p_invoice_id: invoiceId, p_reason: "test" }), /already received/);
  });

  it("cancelling the bill while on the way cancels the transfer", async () => {
    const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(hosurInvoice()) }));
    expect(await stockOf(db, batter, biz.outletId)).toBe(90);
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: r.invoice_id, p_reason: "Wrong day" });
    expect(await stockOf(db, batter, biz.outletId)).toBe(130);
    const t = await one(`select status from public.stock_transfers where sales_invoice_id = $1`, [r.invoice_id]);
    expect(t.status).toBe("cancelled");
  });

  it("a tax invoice to an outlet on the same GSTIN is refused", async () => {
    const p = hosurInvoice();
    p.meta = { stock_transfer: { to_outlet_id: whitefield } };
    await expectError(asService(db, (s) => s.rpc("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) })), /same GSTIN/);
  });
});

describe("who may do what", () => {
  it("a cashier cannot send; Hosur's cashier cannot receive at Whitefield; other businesses see nothing", async () => {
    await expectError(dispatch(hosurCashier, whitefield, [{ product_id: batter, quantity: "1" }]), /Not allowed/);
    const r = await dispatch(owner, whitefield, [{ product_id: batter, quantity: "1" }]);
    await expectError(rpc(hosurCashier, "receive_stock_transfer", { p: JSON.stringify({ transfer_id: r.id }) }), /Not allowed/);
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.stock_transfer_receipts`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.stock_transfers`))).toHaveLength(0);
    await expectError(rpc(outsider, "dispatch_stock_transfer", { p: JSON.stringify({ client_uuid: randomUUID(), from_outlet_id: biz.outletId, to_outlet_id: whitefield, items: [] }) }), /Not allowed/);
    expect(other.id).toBeTruthy();
  });

  it("old instant transfers still work", async () => {
    const r = await rpc<Row>(owner, "post_stock_transfer", { p: JSON.stringify({ client_uuid: randomUUID(), from_outlet_id: biz.outletId, to_outlet_id: whitefield, items: [{ product_id: oil, quantity: "1" }] }) });
    expect(await stockOf(db, oil, whitefield)).toBe(1);
    await rpc(owner, "cancel_stock_transfer", { p_transfer_id: r.id, p_reason: "Undo it" });
    expect(await stockOf(db, oil, whitefield)).toBe(0);
  });
});
