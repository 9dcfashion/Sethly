import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

/*
 * Wave 2 integration (20261221090400): stock losses reach the Damaged bin and GSTR-3B once.
 *   * an app return that came back damaged (channels) lands in the Damaged bin, sellable stock
 *     unchanged;
 *   * month-end ITC (gst itc_split, the one source for 3B) counts a damaged return written off
 *     from the return screen as written off, once.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

let db: Db;
let owner: string;
let biz: TestBusiness;
let speaker: string;
let period: string;

function rpc<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, owner, (s) => s.rpc<T>(fn, args));
}

async function sell(meta?: Row, mode = "card"): Promise<{ id: string; item: string }> {
  const p: Row = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ productId: speaker, unitPricePaise: 2360_00, gstRate: 18, hsnCode: "8518", description: "Speaker" }],
  });
  if (meta) p.meta = meta;
  p.payments = [{ mode, amount_paise: p.total_paise }];
  const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) }));
  const item = (await db.query<{ id: string }>(`select id from public.sales_invoice_items where invoice_id = $1`, [r.invoice_id])).rows[0].id;
  return { id: r.invoice_id, item };
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@sound.test", "Owner");
  biz = await createBusiness(db, owner, { name: "Sound Shop", prefix: "S" });
  period = (await db.query<{ d: string }>(`select to_char(date_trunc('month', public.ist_today()), 'YYYY-MM-DD') as d`)).rows[0].d;
  speaker = await createProduct(db, biz, { name: "Speaker", gst_rate: 18, hsn_code: "8518", sale_price_paise: 2360_00 });
  // 10 speakers bought this month with ITC.
  const vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name) values ($1, $2, 'Audio Distributors')`, [vendor, biz.id]);
  const taxable = 10 * 1500_00;
  const half = Math.round((taxable * 18) / 200);
  const items = [
    {
      product_id: speaker, description: "Speaker", hsn_code: "8518", quantity: "10", unit_code: "PCS", rate_paise: 1500_00,
      price_includes_tax: false, discount_paise: 0, taxable_paise: taxable, gst_rate: 18, cess_rate: 0, cgst_paise: half,
      sgst_paise: half, igst_paise: 0, cess_paise: 0, total_paise: taxable + 2 * half,
    },
  ];
  const today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
  const billId = await asService(db, (s) =>
    s.rpc<string>("save_purchase_bill", {
      p_actor: owner,
      p: JSON.stringify({
        id: null, business_id: biz.id, outlet_id: biz.outletId, vendor_id: vendor, vendor_invoice_number: "AD-1",
        vendor_invoice_date: today,
        place_of_supply_state: "27", is_inter_state: false, subtotal_paise: taxable, discount_paise: 0, taxable_paise: taxable,
        cgst_paise: half, sgst_paise: half, igst_paise: 0, cess_paise: 0, round_off_paise: 0, total_paise: taxable + 2 * half,
        attachment_paths: [], notes: null, items,
      }),
    }),
  );
  await rpc("post_purchase_bill", { p_bill_id: billId });
});

describe("a damaged app return (channels → stock)", () => {
  it("lands in the Damaged bin; sellable stock does not change", async () => {
    const ondc = (await db.query<{ id: string }>(`insert into public.sales_channels (business_id, name, kind) values ($1, 'ONDC', 'marketplace') returning id`, [biz.id])).rows[0].id;
    const s = await sell({ channel_id: ondc, channel_order_ref: "ONDC-77" }, "channel");
    const before = await stockOf(db, speaker, biz.outletId);
    await rpc("refund_channel_bill", { p: JSON.stringify({ invoice_id: s.id, condition: "damaged", claim_paise: 2360_00 }) });
    expect(await stockOf(db, speaker, biz.outletId)).toBe(before);
    const bins = await asUser(db, owner, (q) => q.query<Row>(`select * from public.stock_bins($1)`, [biz.outletId]));
    expect(bins.map((b) => [b.product_name, b.bin, Number(b.quantity)])).toEqual([["Speaker", "damaged", 1]]);
  });
});

describe("month-end ITC counts a written-off damaged return once", () => {
  it("the damaged speaker is written off (ITC reversed), the one kept by the buyer is a sale", async () => {
    const split = async () =>
      (await db.query<Row>(`select * from public.itc_split_items($1, $2, array[$3]::uuid[], date_trunc('month', public.ist_today())::date, public.ist_today(), false)`, [
        biz.id, "27AAPFU0939F1ZV", biz.outletId,
      ])).rows.find((r) => r.product_id === speaker)!;
    // So far: one sold on ONDC and returned damaged (above): sold 0, written off 1.
    const r = await split();
    expect([Number(r.goods_qty), Number(r.written_off_qty)]).toEqual([0, 1]);
    // A counter sale kept by the buyer, and one returned damaged on the return screen.
    await sell();
    const back = await sell();
    await asService(db, (s) =>
      s.rpc("post_exchange", {
        p_actor: owner,
        p: JSON.stringify({
          business_id: biz.id, outlet_id: biz.outletId, client_uuid: randomUUID(),
          exchange: { invoice_id: back.id, lines: [{ invoice_item_id: back.item, quantity: 1, reason: "defect", restock: false }], refund_mode: "card" },
        }),
      }),
    );
    const r2 = await split();
    expect([Number(r2.goods_qty), Number(r2.written_off_qty)]).toEqual([1, 2]);
    expect(Number(r2.reverse_cgst)).toBeGreaterThan(0);
    expect(period).toBeTruthy();
  });
});
