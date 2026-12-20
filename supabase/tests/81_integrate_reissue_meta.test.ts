import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

/*
 * Wave 2 integration (20261221090100): Change buyer copies the bill's meta.
 *   * A line handed over at another outlet (meta.handover_outlet_id): after Change buyer
 *     the stock at both outlets still shows ONE sale, by the cancel route and by the
 *     credit-note route (month filed); a piece already handed over stays handed over.
 *   * D18: the reissued bill carries meta.replaces_invoice_id, so khata records the move and
 *     the wrong customer's statement shows the bill taken off (closing 0).
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

let db: Db;
let shop: TestBusiness, owner: string;
let outletB: string;
let shoe: string;
let today: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function billHandedOverAtB(opts: { customerId?: string; credit?: boolean } = {}): Promise<{ id: string; number: string; item: string }> {
  const payload: Row = buildInvoicePayload({
    businessId: shop.id,
    outletId: shop.outletId,
    lines: [{ productId: shoe, unitPricePaise: 3299_00, gstRate: 18, hsnCode: "6404", description: "Stride Max 10" }],
    customerId: opts.customerId ?? null,
    customer: opts.customerId ? { name: "Customer" } : {},
  });
  payload.items[0].meta = { handover_outlet_id: outletB };
  payload.payments = [{ mode: opts.credit ? "credit" : "card", amount_paise: payload.total_paise }];
  const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(payload) }));
  const item = (await db.query<{ id: string }>(`select id from public.sales_invoice_items where invoice_id = $1`, [r.invoice_id])).rows[0].id;
  return { id: r.invoice_id, number: r.invoice_number, item };
}

function changeBuyer(invoiceId: string, p: Record<string, unknown>) {
  return rpc<Row>(owner, "reissue_sales_invoice", {
    p_invoice_id: invoiceId,
    p: JSON.stringify({ client_uuid: randomUUID(), reason: "Wrong buyer on the bill", ...p }),
  });
}

async function reservations(invoiceId: string): Promise<Row[]> {
  return (await db.query<Row>(`select status from public.stock_reservations where sales_invoice_id = $1`, [invoiceId])).rows;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@stride.test", "Kiran Owner");
  shop = await createBusiness(db, owner, { name: "Stride Shoes", prefix: "S" });
  outletB = (await db.query<{ id: string }>(`insert into public.outlets (business_id, name, state_code) values ($1, 'B Vesu', '27') returning id`, [shop.id])).rows[0].id;
  shoe = await createProduct(db, shop, { name: "Stride Max 10", gst_rate: 18, sale_price_paise: 3299_00, hsn_code: "6404" });
  await db.query(
    `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 5, 'opening')`,
    [shop.id, outletB, shoe],
  );
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
});

describe("Change buyer on a bill handed over at another outlet", () => {
  it("cancel route: the stock at both outlets still shows one sale; the kept piece moves to the new bill", async () => {
    const [a0, b0] = [await stockOf(db, shoe, shop.outletId), await stockOf(db, shoe, outletB)];
    const sale = await billHandedOverAtB();
    expect([await stockOf(db, shoe, shop.outletId), await stockOf(db, shoe, outletB)]).toEqual([a0, b0 - 1]);
    const r = await changeBuyer(sale.id, { buyer: { name: "Northstar Pvt Ltd", gstin: "27AABCN1234F1Z5" } });
    expect(r.method).toBe("cancel");
    expect([await stockOf(db, shoe, shop.outletId), await stockOf(db, shoe, outletB)]).toEqual([a0, b0 - 1]);
    expect((await reservations(sale.id)).map((x) => x.status)).toEqual(["released"]);
    expect((await reservations(r.new_invoice_id)).map((x) => x.status)).toEqual(["kept"]);
  });

  it("cancel route: a piece already handed over at B stays handed over on the new bill", async () => {
    const sale = await billHandedOverAtB();
    const res = (await db.query<{ id: string }>(`select id from public.stock_reservations where sales_invoice_id = $1`, [sale.id])).rows[0].id;
    await rpc(owner, "hand_over_reservation", { p_reservation_id: res });
    const [a0, b0] = [await stockOf(db, shoe, shop.outletId), await stockOf(db, shoe, outletB)];
    const r = await changeBuyer(sale.id, { buyer: { name: "Northstar Pvt Ltd", gstin: "27AABCN1234F1Z5" } });
    expect([await stockOf(db, shoe, shop.outletId), await stockOf(db, shoe, outletB)]).toEqual([a0, b0]);
    expect((await reservations(r.new_invoice_id)).map((x) => x.status)).toEqual(["handed_over"]);
  });

  it("credit-note route (month filed): the kept piece is not moved again", async () => {
    const sale = await billHandedOverAtB();
    await db.exec(`alter table public.sales_invoices disable trigger sales_invoices_guard`);
    await db.query(`update public.sales_invoices set invoice_date = (date_trunc('month', public.ist_today()) - interval '12 days')::date where id = $1`, [sale.id]);
    await db.exec(`alter table public.sales_invoices enable trigger sales_invoices_guard`);
    const period = (await db.query<{ p: string }>(`select (date_trunc('month', public.ist_today()) - interval '1 month')::date::text as p`)).rows[0].p;
    await rpc(owner, "lock_gst_period", { p_business_id: shop.id, p_period: period, p_note: "GSTR-1 filed" });
    const [a0, b0] = [await stockOf(db, shoe, shop.outletId), await stockOf(db, shoe, outletB)];
    const r = await changeBuyer(sale.id, { buyer: { name: "Joshi Electricals", gstin: "27AAJFJ3333C1Z2" } });
    expect(r.method).toBe("credit_note");
    expect([await stockOf(db, shoe, shop.outletId), await stockOf(db, shoe, outletB)]).toEqual([a0, b0]);
    expect((await reservations(sale.id)).map((x) => x.status)).toEqual(["kept"]);
    expect(await reservations(r.new_invoice_id)).toEqual([]);
    // The GUC is cleared after the reissue: a normal bill moves stock as usual.
    const next = await billHandedOverAtB();
    expect(await stockOf(db, shoe, outletB)).toBe(b0 - 1);
    expect((await reservations(next.id)).map((x) => x.status)).toEqual(["kept"]);
  });
});

describe("D18: the wrong customer's statement shows the bill taken off", () => {
  it("records the move from the reissue's meta", async () => {
    const wrongK = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Ramesh K', '+919843122045') returning id`, [shop.id])).rows[0].id;
    const rightK = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Ramesh Kumar', '+919843122054') returning id`, [shop.id])).rows[0].id;
    const sale = await billHandedOverAtB({ customerId: wrongK, credit: true });
    const r = await changeBuyer(sale.id, { customer_id: rightK, reason: "Wrong customer: should be Ramesh Kumar" });
    const fresh = (await db.query<Row>(`select meta from public.sales_invoices where id = $1`, [r.new_invoice_id])).rows[0];
    expect(fresh.meta.replaces_invoice_id).toBe(sale.id);
    const move = (await db.query<Row>(`select * from public.khata_bill_moves where from_invoice_id = $1`, [sale.id])).rows[0];
    expect([move.to_invoice_id, move.from_customer_id, move.to_customer_id]).toEqual([r.new_invoice_id, wrongK, rightK]);
    const st = await rpc<Row>(owner, "khata_statement", { p_customer_id: wrongK, p_from: today, p_to: today });
    expect(Number(st.closing_paise)).toBe(0);
    expect((st.rows as Row[]).map((x) => x.kind)).toEqual(expect.arrayContaining(["bill", "bill_moved"]));
  });
});
