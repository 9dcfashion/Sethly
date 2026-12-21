import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, makeRestaurant, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

// Run-3 group a, D01/D02 (20261224010000): "UPI slow? Mark waiting" on a TABLE bill records its
// attempt as 'order:<order>:<bill no>'. The bill posted for that order bill must pick the attempt
// up, so Day close lists a failed UPI ("It came in late") and a waiting UPI paid on the bill is received.

let db: Db;
let owner: string, cashier: string;
let biz: TestBusiness;
let cookies: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function orderBill(): Promise<{ orderId: string; key: string }> {
  const order = await rpc<Row>(cashier, "open_order", {
    p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "takeaway", channel: "counter" }),
  });
  // ensure_order_bill needs something on bill 1
  await rpc(cashier, "add_order_shelf_items", { p_order_id: order.id, p_items: JSON.stringify([{ product_id: cookies, quantity: 1 }]) });
  const key = await rpc<string>(cashier, "ensure_order_bill", { p_order_id: order.id, p_bill_no: 1 });
  return { orderId: order.id, key: String(key) };
}

async function post(rupees: number, mode: string, clientUuid: string) {
  const p = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ unitPricePaise: rupees * 100, gstRate: 5, description: "Cappuccino", hsnCode: "996331" }],
    clientUuid,
  });
  const payload = { ...p, payments: [{ mode, amount_paise: p.total_paise }] };
  return (await asService(db, (s) => s.rpc<Row>("post_sales_invoice", { p_actor: cashier, p: JSON.stringify(payload) }))).invoice_id as string;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "sameer@crust.test", "Sameer");
  cashier = await createUser(db, "neha@crust.test", "Neha");
  biz = await createBusiness(db, owner, { name: "Crust & Co", prefix: "C" });
  await makeRestaurant(db, biz);
  await addMember(db, biz, cashier, "cashier");
  cookies = await createProduct(db, biz, { name: "Cookies", gst_rate: 5, sale_price_paise: 150_00, hsn_code: "19053100", opening: 50 });
}, 600_000);

describe("attempts on a table bill (D01, D02)", () => {
  it("links the failed UPI to the card bill, so Day close can take a late success", async () => {
    const { orderId, key } = await orderBill();
    const attempt = await rpc<string>(cashier, "record_payment_attempt", {
      p: JSON.stringify({ outlet_id: biz.outletId, mode: "upi", amount_paise: 915_00, client_ref: `order:${orderId}:1` }),
    });
    await rpc(cashier, "update_payment_attempt", { p_attempt_id: attempt, p_status: "failed", p: JSON.stringify({}) });
    const invoice = await post(915, "card", key);
    const a = (await db.query<Row>(`select status, invoice_id from public.payment_attempts where id = $1`, [attempt])).rows[0];
    expect(a).toEqual({ status: "failed", invoice_id: invoice });
    const attention = await rpc<Row>(owner, "controls_attention", { p_outlet_id: biz.outletId });
    expect((attention.recent_failed as Row[]).map((x) => x.id)).toContain(attempt);

    await rpc(owner, "update_payment_attempt", { p_attempt_id: attempt, p_status: "late_success", p: JSON.stringify({ reference: "UTR 1" }) });
    const after = await rpc<Row>(owner, "controls_attention", { p_outlet_id: biz.outletId });
    expect((after.late_payments as Row[]).map((x) => x.id)).toEqual([attempt]);
  });

  it("marks a waiting UPI received when the table bill is paid by UPI", async () => {
    const { orderId, key } = await orderBill();
    const waiting = await rpc<string>(cashier, "record_payment_attempt", {
      p: JSON.stringify({ outlet_id: biz.outletId, mode: "upi", amount_paise: 300_00, client_ref: `order:${orderId}:1` }),
    });
    await post(300, "upi", key);
    expect((await db.query<Row>(`select status from public.payment_attempts where id = $1`, [waiting])).rows[0].status).toBe("success");
  });

  it("still links a POS cart's attempt by the bill's own client uuid, and leaves other bills alone", async () => {
    const cart = randomUUID();
    const pos = await rpc<string>(cashier, "record_payment_attempt", {
      p: JSON.stringify({ outlet_id: biz.outletId, mode: "upi", amount_paise: 100_00, client_ref: cart }),
    });
    const { orderId } = await orderBill();
    const stray = await rpc<string>(cashier, "record_payment_attempt", {
      p: JSON.stringify({ outlet_id: biz.outletId, mode: "upi", amount_paise: 50_00, client_ref: `order:${orderId}:2` }),
    });
    const invoice = await post(100, "card", cart);
    const rows = (await db.query<Row>(`select id, invoice_id from public.payment_attempts where id = any($1)`, [[pos, stray]])).rows;
    expect(Object.fromEntries(rows.map((r) => [r.id, r.invoice_id]))).toEqual({ [pos]: invoice, [stray]: null });
  });
});
