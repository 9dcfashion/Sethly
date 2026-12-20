import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";
import { expectedNet } from "@/lib/channels/payout";
import {
  asService,
  asUser,
  createBusiness,
  createDb,
  createDish,
  createProduct,
  createUser,
  expectError,
  makeRestaurant,
  stockOf,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload } from "./payload";

/**
 * Wave 2 channels, case D06: a week of Zomato orders at a restaurant. The bills
 * carry no GST (section 9(5)) and are "paid on Zomato"; a duplicate is cancelled,
 * a refunded order is marked "refunded by the app" (credit note, nothing paid
 * out, food cost kept); the payout check nets both; the payout books the fees
 * with their GST as a cost (no ITC for a 5 % restaurant) and keeps the TDS.
 */

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string;
let biz: TestBusiness;
let biryani: string, chicken: string;
let zomato: string;
let today: string;
const bills: Record<string, string> = {};

const ZOMATO_GSTIN = "27AADCZ9281Z1ZO";

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

/** Enter a Zomato order with one biryani and settle it the way the settle action does. */
async function zomatoOrder(ref: string, mode = "channel"): Promise<string> {
  const order = await rpc<{ id: string }>(owner, "open_channel_order", {
    p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, channel_id: zomato, channel_order_ref: ref }),
  });
  await rpc(owner, "add_order_items", { p_order_id: order.id, p_items: JSON.stringify([{ product_id: biryani, quantity: 1 }]) });
  await rpc(owner, "send_kot", { p_order_id: order.id });
  const o = (await db.query<Row>(`select * from public.orders where id = $1`, [order.id])).rows[0];
  const items = (await db.query<Row>(`select * from public.order_items where order_id = $1 order by created_at, id`, [order.id])).rows.map(
    (r): BillItem => ({
      id: r.id, product_id: r.product_id, name: r.name, variant_label: r.variant_label, unit_price_paise: Number(r.unit_price_paise),
      price_includes_tax: r.price_includes_tax, gst_rate: Number(r.gst_rate), cess_rate: Number(r.cess_rate), hsn_code: r.hsn_code,
      unit_code: r.unit_code, quantity: Number(r.quantity), modifiers: r.modifiers, status: r.status, bill_no: Number(r.bill_no),
      is_comp: r.is_comp, is_shelf: r.is_shelf,
    }),
  );
  const bill = computeOrderBill(items, {
    billNo: 1, chargeTax: true, roundOff: true, serviceChargePercent: 0, taxByOperator: o.tax_by_operator,
    packingChargePaise: Number(o.packing_charge_paise), deliveryChargePaise: 0,
  });
  const key = await rpc<string>(owner, "ensure_order_bill", { p_order_id: order.id, p_bill_no: 1 });
  const payload = buildInvoicePayload({
    businessId: biz.id, outletId: biz.outletId, clientUuid: key,
    lines: bill.lines.map((l) => ({
      productId: l.product_id, description: l.description, quantity: l.quantity, unitPricePaise: l.unit_price_paise,
      priceIncludesTax: l.price_includes_tax, discountPaise: l.discount_paise, gstRate: l.gst_rate, cessRate: l.cess_rate,
      hsnCode: l.hsn_code ?? undefined,
    })),
    payments: [{ mode, amount_paise: bill.totals.totalPaise, reference: `Zomato order ${ref}` }],
  });
  payload.items.forEach((item, i) => {
    item.unit_code = bill.lines[i].unit_code;
  });
  const posted = await asService(db, (s) => s.rpc<{ invoice_id: string }>("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) }));
  await rpc(owner, "link_order_bill", { p_order_id: order.id, p_bill_no: 1, p_invoice_id: posted.invoice_id });
  return posted.invoice_id;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "faizan@biryanibros.in", "Faizan");
  biz = await createBusiness(db, owner, { name: "Biryani Bros", prefix: "B" });
  await db.query(`update public.businesses set business_type = 'restaurant' where id = $1`, [biz.id]);
  await makeRestaurant(db, biz, { service_mode: "counter" });
  biryani = await createDish(db, biz, { name: "Chicken biryani", sale_price_paise: 250_00, price_includes_tax: true });
  chicken = await createProduct(db, biz, { name: "Chicken", hsn_code: "0207", gst_rate: 0, sale_price_paise: 0, opening: 10, cost_paise: 200_00 });
  await db.query(`update public.products set unit_code = 'KGS' where id = $1`, [chicken]);
  await rpc(owner, "save_recipe", { p_product_id: biryani, p_items: JSON.stringify([{ ingredient_id: chicken, quantity: "200", unit_code: "GMS" }]) });
  zomato = await asUser(db, owner, async (s) =>
    (await s.one<{ id: string }>(
      `insert into public.sales_channels (business_id, name, operator_name, operator_gstin, packing_charge_paise, commission_percent)
       values ($1, 'Zomato', 'Zomato Ltd', $2, 1500, 22) returning id`,
      [biz.id, ZOMATO_GSTIN],
    )).id,
  );
  await asUser(db, owner, (s) => s.query(`insert into public.sales_channel_prices (channel_id, product_id, business_id, price_paise) values ($1, $2, $3, 29000)`, [zomato, biryani, biz.id]));
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
}, 600_000);

describe("a Zomato week (D06)", () => {
  it("app orders are billed at the app price with no GST and paid on Zomato; the old bank-transfer way still works", async () => {
    bills.Z5001 = await zomatoOrder("Z5001");
    bills.Z5003 = await zomatoOrder("Z5003");
    bills.Z50044 = await zomatoOrder("Z50044");
    bills.Z5002 = await zomatoOrder("Z5002", "bank_transfer");
    const heads = (await db.query<Row>(`select id, total_paise, cgst_paise, sgst_paise, tax_by_operator from public.sales_invoices where business_id = $1`, [biz.id])).rows;
    expect(heads).toHaveLength(4);
    for (const h of heads) {
      expect(Number(h.total_paise)).toBe(305_00);
      expect(Number(h.cgst_paise) + Number(h.sgst_paise)).toBe(0);
      expect(h.tax_by_operator).toBe(true);
    }
    const modes = (await db.query<Row>(`select mode from public.sales_payments where invoice_id = $1`, [bills.Z5001])).rows;
    expect(modes).toEqual([{ mode: "channel" }]);
    expect(await stockOf(db, chicken, biz.outletId)).toBeCloseTo(10 - 0.8, 3);
  });

  it("the duplicate is cancelled (its stock comes back); the refunded order gets a credit note with nothing paid out and the food cost kept", async () => {
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: bills.Z50044, p_reason: "Entered twice (not in the Zomato statement)" });
    expect(await stockOf(db, chicken, biz.outletId)).toBeCloseTo(10 - 0.6, 3);

    const r = await rpc<Row>(owner, "refund_channel_bill", { p: JSON.stringify({ invoice_id: bills.Z5003, condition: "not_returned" }) });
    const note = (await db.query<Row>(`select * from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(note).toMatchObject({ refund_mode: "channel", restock: false, reason: "Refunded by Zomato to the customer" });
    expect(Number(note.total_paise)).toBe(305_00);
    expect(Number(note.refund_paise)).toBe(305_00);
    // The food was cooked: its ingredients stay used.
    expect(await stockOf(db, chicken, biz.outletId)).toBeCloseTo(10 - 0.6, 3);
    // No cash went out of the drawer for it.
    const cash = await db.query<Row>(`select count(*)::int as n from public.credit_notes where business_id = $1 and refund_mode = 'cash'`, [biz.id]);
    expect(cash.rows[0].n).toBe(0);
  });

  it("the payout check nets the credit note and shows the cancelled bill; the missing order is added and matches", async () => {
    bills.Z5005 = await zomatoOrder("Z5005");
    const ours = await rpc<Row[]>(owner, "channel_orders_for_payout", { p_channel_id: zomato, p_outlet_id: null, p_from: today, p_to: today });
    const byRef = Object.fromEntries(ours.map((o) => [o.channel_order_ref, o]));
    expect(byRef.Z5001).toMatchObject({ kind: "order", status: "settled", invoice_id: bills.Z5001 });
    expect(Number(byRef.Z5001.total_paise)).toBe(305_00);
    expect(Number(byRef.Z5001.taxable_paise)).toBe(305_00);
    expect(byRef.Z5003).toMatchObject({ status: "refunded" });
    expect([byRef.Z5003.total_paise, byRef.Z5003.billed_paise, byRef.Z5003.app_refunded_paise].map(Number)).toEqual([0, 305_00, 305_00]);
    expect(byRef.Z50044).toMatchObject({ status: "cancelled", invoice_id: bills.Z50044 });
    expect(Number(byRef.Z50044.total_paise)).toBe(0);
    expect(byRef.Z5005).toMatchObject({ status: "settled" });
    // Our net for the week: Z5001 + Z5002 + Z5005.
    expect(ours.filter((o) => o.status === "settled").reduce((s, o) => s + Number(o.total_paise), 0)).toBe(915_00);
  });

  it("the payout books the fees and their GST as a cost (no ITC), keeps the TDS, and adds up", async () => {
    // Statement for Z5001, Z5002, Z5005 (net ₹915): commission 22 %, gateway 2 %, one ₹50 penalty, 18 % GST on all fees, TDS 0.1 %.
    const amounts = {
      orders_gross_paise: 915_00, commission_paise: 201_30, commission_gst_paise: 36_23, pg_fee_paise: 18_30, pg_fee_gst_paise: 3_29,
      ads_paise: 0, ads_gst_paise: 0, shipping_paise: 0, shipping_gst_paise: 0, penalty_paise: 50_00, penalty_gst_paise: 9_00,
      tds_paise: 92, tcs_paise: 0, refunds_paise: 0, other_deductions_paise: 0, compensation_paise: 0, net_paid_paise: 595_96,
    };
    expect(expectedNet(amounts)).toBe(595_96);
    const id = await rpc<string>(owner, "save_channel_payout", {
      p: JSON.stringify({ channel_id: zomato, period_from: today, period_to: today, paid_on: today, reference: "N1234", fee_invoice_number: "zom/fee 77", book_fees: true, ...amounts }),
    });
    const payout = (await db.query<Row>(`select * from public.channel_payouts where id = $1`, [id])).rows[0];
    expect(payout.fee_invoice_number).toBe("ZOM/FEE77");
    const bill = (await db.query<Row>(`select * from public.purchase_bills where id = $1`, [payout.fee_bill_id])).rows[0];
    // Zomato's GSTIN is in the same state: CGST + SGST halves of the GST on each fee.
    expect(bill).toMatchObject({ status: "posted", payment_status: "paid", is_inter_state: false, vendor_invoice_number: "ZOM/FEE77" });
    expect(Number(bill.taxable_paise)).toBe(269_60);
    expect(Number(bill.cgst_paise) + Number(bill.sgst_paise)).toBe(48_52);
    const lines = (await db.query<Row>(`select hsn_code, cgst_paise, sgst_paise, itc_eligible from public.purchase_bill_items where purchase_bill_id = $1 order by line_no`, [bill.id])).rows;
    expect(lines.map((l) => [l.hsn_code, Number(l.cgst_paise), Number(l.sgst_paise), l.itc_eligible])).toEqual([
      ["998599", 18_11, 18_12, false],
      ["997158", 1_64, 1_65, false],
      ["998599", 4_50, 4_50, false],
    ]);
    // GSTR-3B: the GST on Zomato's fees is shown and reversed in full (a cost, not ITC).
    const pack = await rpc<Row>(owner, "gst_return_data", { p_business_id: biz.id, p_period: today });
    const itc = Number(pack.purchases.itc.cgst_paise) + Number(pack.purchases.itc.sgst_paise);
    const blocked = Number(pack.purchases.ineligible.cgst_paise) + Number(pack.purchases.ineligible.sgst_paise);
    expect([itc, blocked]).toEqual([48_52, 48_52]);
    // GSTR-1 table 14(b) (9(5)): Zomato ₹915, net of the refunded order; nothing in 14(a).
    expect(pack.eco).toEqual([{ operator_gstin: ZOMATO_GSTIN, operator_name: "Zomato Ltd", value_paise: 915_00 }]);
    const eco = await rpc<Row>(owner, "gst_eco_details", { p_business_id: biz.id, p_period: today });
    expect(eco.tcs).toEqual([]);
    expect(eco.operator_parts).toHaveLength(4);
    expect(eco.operator_parts.every((p: Row) => Number(p.operator_paise) === 305_00)).toBe(true);

    // Sales by app: Zomato net ₹915; fees + GST ₹318.12; TDS ₹0.92; received ₹595.96; nothing left unpaid.
    const r = await rpc<Row>(owner, "channel_brand_sales", { p_business_id: biz.id, p_outlet_id: null, p_from: today, p_to: today });
    const z = r.channels.find((c: Row) => c.channel_id === zomato);
    expect([z.bills, z.gross_paise, z.credit_paise, z.total_paise, z.operator_paise, z.taxed_paise].map(Number)).toEqual([4, 1_220_00, 305_00, 915_00, 915_00, 0]);
    expect(Number(z.payouts.fees_paise) + Number(z.payouts.fees_gst_paise)).toBe(318_12);
    expect([z.payouts.tds_paise, z.payouts.received_paise].map(Number)).toEqual([92, 595_96]);
    expect(Number(z.unpaid_paise)).toBe(0);
  });

  it("saving the payout again books the fees again from the new figures (the old fee bill is cancelled)", async () => {
    const payout = (await db.query<Row>(`select * from public.channel_payouts where channel_id = $1`, [zomato])).rows[0];
    const old = payout.fee_bill_id;
    await rpc(owner, "save_channel_payout", {
      p: JSON.stringify({
        id: payout.id, channel_id: zomato, period_from: today, period_to: today, paid_on: today,
        orders_gross_paise: 915_00, commission_paise: 201_30, commission_gst_paise: 36_23, pg_fee_paise: 0, pg_fee_gst_paise: 0,
        ads_paise: 0, ads_gst_paise: 0, tds_paise: 92, tcs_paise: 0, refunds_paise: 0, other_deductions_paise: 0, compensation_paise: 0,
        net_paid_paise: 676_55,
      }),
    });
    const now = (await db.query<Row>(`select fee_bill_id from public.channel_payouts where id = $1`, [payout.id])).rows[0].fee_bill_id;
    expect(now).not.toBe(old);
    expect((await db.query<Row>(`select status from public.purchase_bills where id = $1`, [old])).rows[0].status).toBe("cancelled");
    expect(Number((await db.query<Row>(`select total_paise from public.purchase_bills where id = $1`, [now])).rows[0].total_paise)).toBe(237_53);
    // A settled payout cannot be taken off.
    await rpc(owner, "settle_channel_payout", { p_payout_id: payout.id, p_settled: true });
    await expectError(rpc(owner, "delete_channel_payout", { p_payout_id: payout.id }), /marked settled/);
  });
});
