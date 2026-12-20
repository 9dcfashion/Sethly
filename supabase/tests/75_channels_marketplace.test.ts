import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addMember,
  asService,
  asUser,
  createBusiness,
  createDb,
  createProduct,
  createUser,
  expectError,
  stockOf,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload } from "./payload";

/**
 * Wave 2 channels (20261221080000_channel_payment_mode.sql, 20261221080100_channels_w2.sql),
 * case D22: a toy shop that also sells on ONDC and Amazon. The last carrom board is sold at
 * the counter, the Amazon order for it is recorded as cancelled (no bill); an ONDC order to
 * Kerala is billed with IGST and "Paid on ONDC"; it comes back damaged and ONDC refunds the
 * buyer (credit note, no money out, not back on the shelf, claim open); the payout books the
 * fees with their GST as a purchase bill, keeps TCS and TDS; GSTR-1 table 14(a).
 */

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let carrom: string, speaker: string;
let ondc: string, amazon: string, theirOndc: string;
let ondcBill: string;
let today: string;

const ONDC_GSTIN = "29AAFCO1234D1ZX";

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

function sale(
  lines: Array<{ productId: string; unitPricePaise: number; gstRate: number; hsnCode?: string }>,
  opts: { placeOfSupply?: string; meta?: Record<string, unknown>; mode?: string; customer?: Record<string, string | null> } = {},
) {
  const p: Row = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines,
    placeOfSupply: opts.placeOfSupply,
    customer: opts.customer,
  });
  if (opts.mode) p.payments = [{ mode: opts.mode, amount_paise: p.total_paise, reference: "app order" }];
  if (opts.meta) p.meta = opts.meta;
  return p;
}

async function post(actor: string, p: Row): Promise<{ invoice_id: string; invoice_number: string }> {
  return asService(db, (s) => s.rpc("post_sales_invoice_trade", { p_actor: actor, p: JSON.stringify(p) }));
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "raghu@rangoli.in", "Raghu");
  cashier = await createUser(db, "divya@rangoli.in", "Divya");
  outsider = await createUser(db, "someone@other.in");
  biz = await createBusiness(db, owner, { name: "Rangoli Toys", prefix: "R" });
  other = await createBusiness(db, outsider, { name: "Other Shop", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  carrom = await createProduct(db, biz, { name: "Wooden carrom board", hsn_code: "9504", gst_rate: 5, sale_price_paise: 2_100_00, opening: 1 });
  speaker = await createProduct(db, biz, { name: "Bluetooth speaker", hsn_code: "8518", gst_rate: 18, sale_price_paise: 2_360_00, opening: 5 });
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
  theirOndc = await asUser(db, outsider, async (s) =>
    (await s.one<{ id: string }>(`insert into public.sales_channels (business_id, name, kind) values ($1, 'ONDC', 'marketplace') returning id`, [other.id])).id,
  );
}, 600_000);

describe("marketplaces for a shop", () => {
  it("the owner adds ONDC and Amazon as marketplaces (TCS 0.5 %, TDS 0.1 %, GST on fees claimable)", async () => {
    await asUser(db, owner, async (s) => {
      ondc = (await s.one<{ id: string }>(
        `insert into public.sales_channels (business_id, name, kind, tax_by_operator, operator_name, operator_gstin, tcs_percent, tds_percent, fees_itc)
         values ($1, 'ONDC', 'marketplace', false, 'Seller App Pvt Ltd', $2, 0.5, 0.1, true) returning id`,
        [biz.id, ONDC_GSTIN],
      )).id;
      amazon = (await s.one<{ id: string }>(
        `insert into public.sales_channels (business_id, name, kind, tax_by_operator, tcs_percent, fees_itc) values ($1, 'Amazon', 'marketplace', false, 0.5, true) returning id`,
        [biz.id],
      )).id;
    });
    const row = (await db.query<Row>(`select kind, tcs_percent, tds_percent, fees_itc from public.sales_channels where id = $1`, [ondc])).rows[0];
    expect(row).toMatchObject({ kind: "marketplace", fees_itc: true });
    expect(Number(row.tcs_percent)).toBe(0.5);
    expect(Number(row.tds_percent)).toBe(0.1);
    // Existing food apps keep the old behaviour by default.
    const food = await asUser(db, owner, (s) => s.one<Row>(`insert into public.sales_channels (business_id, name) values ($1, 'Swiggy') returning kind, tds_percent, fees_itc`, [biz.id]));
    expect(food).toMatchObject({ kind: "food_app", fees_itc: false });
    await expectError(db.query(`update public.sales_channels set kind = 'shop' where id = $1`, [ondc]), /sales_channels_kind_check/);
  });

  it("the last carrom is sold at the counter; the Amazon order for it is recorded as cancelled, with no bill", async () => {
    await post(cashier, sale([{ productId: carrom, unitPricePaise: 2_100_00, gstRate: 5, hsnCode: "9504" }]));
    expect(await stockOf(db, carrom, biz.outletId)).toBe(0);

    const before = Number((await db.query<Row>(`select count(*) from public.sales_invoices where business_id = $1`, [biz.id])).rows[0].count);
    const id = await rpc<string>(cashier, "record_channel_order_cancel", {
      p: JSON.stringify({ outlet_id: biz.outletId, channel_id: amazon, channel_order_ref: " 405-1234567 ", reason: "out_of_stock",
                          items: [{ product_id: carrom, name: "Wooden carrom board", quantity: "1" }, { product_id: randomUUID(), name: "x" }] }),
    });
    const again = await rpc<string>(cashier, "record_channel_order_cancel", {
      p: JSON.stringify({ outlet_id: biz.outletId, channel_id: amazon, channel_order_ref: "405-1234567", reason: "out_of_stock" }),
    });
    expect(again).toBe(id);
    const row = (await db.query<Row>(`select * from public.channel_cancelled_orders where id = $1`, [id])).rows[0];
    expect(row).toMatchObject({ channel_order_ref: "405-1234567", reason: "out_of_stock", outlet_id: biz.outletId });
    // A product of another business (or an unknown id) is not linked.
    expect(row.items).toEqual([
      { product_id: carrom, name: "Wooden carrom board", quantity: 1 },
      { product_id: null, name: "x", quantity: 1 },
    ]);
    const after = Number((await db.query<Row>(`select count(*) from public.sales_invoices where business_id = $1`, [biz.id])).rows[0].count);
    expect(after).toBe(before);
    // The cancelled order cannot be billed afterwards.
    await expectError(
      post(cashier, sale([{ productId: speaker, unitPricePaise: 2_360_00, gstRate: 18 }], { mode: "channel", meta: { channel_id: amazon, channel_order_ref: "405-1234567" } })),
      /recorded as cancelled/,
    );
    // Audit entry; another business cannot record one on our channel.
    const audit = await db.query<Row>(`select action from public.audit_log where entity_id = $1`, [id]);
    expect(audit.rows.map((r) => r.action)).toEqual(["channel.order_cancelled"]);
    await expectError(
      rpc(outsider, "record_channel_order_cancel", { p: JSON.stringify({ outlet_id: other.id, channel_id: amazon, channel_order_ref: "1", reason: "other" }) }),
      /Not allowed/,
    );
    await expectError(
      rpc(outsider, "record_channel_order_cancel", { p: JSON.stringify({ outlet_id: biz.outletId, channel_id: amazon, channel_order_ref: "1", reason: "other" }) }),
      /Not allowed/,
    );
  });

  it("the ONDC order to Kerala is billed with IGST, stamped with ONDC and its GSTIN, and paid on ONDC", async () => {
    const p = sale([{ productId: speaker, unitPricePaise: 2_360_00, gstRate: 18, hsnCode: "8518" }], {
      placeOfSupply: "32",
      mode: "channel",
      meta: { channel_id: ondc, channel_order_ref: "#2412 0001" },
      customer: { name: "Anil", address: "Thrissur", state_code: "32" },
    });
    expect(p.igst_paise).toBe(360_00);
    const r = await post(cashier, p);
    ondcBill = r.invoice_id;
    const head = (await db.query<Row>(`select * from public.sales_invoices where id = $1`, [ondcBill])).rows[0];
    expect(head).toMatchObject({
      sales_channel_id: ondc, channel_name: "ONDC", channel_order_ref: "24120001", operator_gstin: ONDC_GSTIN,
      operator_name: "Seller App Pvt Ltd", tax_by_operator: false, is_inter_state: true, place_of_supply_state: "32",
    });
    expect(Number(head.igst_paise)).toBe(360_00);
    const pay = (await db.query<Row>(`select mode, amount_paise from public.sales_payments where invoice_id = $1`, [ondcBill])).rows;
    expect(pay.map((x) => [x.mode, Number(x.amount_paise)])).toEqual([["channel", 2_360_00]]);
    expect(await stockOf(db, speaker, biz.outletId)).toBe(4);
  });

  it("refuses: the same ONDC order twice, 'Paid on the app' on a counter bill, a food app or another business's channel on a counter bill", async () => {
    await expectError(
      post(cashier, sale([{ productId: speaker, unitPricePaise: 2_360_00, gstRate: 18 }], { mode: "channel", meta: { channel_id: ondc, channel_order_ref: "24120001" } })),
      /ONDC order 24120001 is already billed/,
    );
    await expectError(post(cashier, sale([{ productId: speaker, unitPricePaise: 2_360_00, gstRate: 18 }], { mode: "channel" })), /only for an order that came through an app/);
    const swiggy = (await db.query<Row>(`select id from public.sales_channels where business_id = $1 and name = 'Swiggy'`, [biz.id])).rows[0].id;
    await expectError(
      post(cashier, sale([{ productId: speaker, unitPricePaise: 2_360_00, gstRate: 18 }], { meta: { channel_id: swiggy, channel_order_ref: "9" } })),
      /entered on the Orders screen/,
    );
    await expectError(
      post(cashier, sale([{ productId: speaker, unitPricePaise: 2_360_00, gstRate: 18 }], { meta: { channel_id: theirOndc, channel_order_ref: "9" } })),
      /does not belong/,
    );
    await expectError(
      post(cashier, sale([{ productId: speaker, unitPricePaise: 2_360_00, gstRate: 18 }], { meta: { channel_id: ondc } })),
      /Type the ONDC order number/,
    );
    // An ordinary bill (no meta, cash) is untouched.
    const plain = await post(cashier, sale([{ productId: speaker, unitPricePaise: 2_360_00, gstRate: 18 }]));
    const head = (await db.query<Row>(`select sales_channel_id, is_inter_state, cgst_paise from public.sales_invoices where id = $1`, [plain.invoice_id])).rows[0];
    // The Kerala tourist at the counter: goods handed over here, CGST + SGST.
    expect(head).toMatchObject({ sales_channel_id: null, is_inter_state: false });
    expect(Number(head.cgst_paise)).toBe(180_00);
    expect(await stockOf(db, speaker, biz.outletId)).toBe(3);
  });

  it("GSTR-1 table 14(a): ONDC's GSTIN, ₹2,000 with IGST ₹360", async () => {
    const eco = await rpc<Row>(owner, "gst_eco_details", { p_business_id: biz.id, p_period: today });
    expect(eco.tcs).toEqual([
      { operator_gstin: ONDC_GSTIN, operator_name: "Seller App Pvt Ltd", value_paise: 2_000_00, igst_paise: 360_00, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, returned_paise: 0 },
    ]);
    expect(eco.operator_parts).toEqual([]);
    await expectError(rpc(cashier, "gst_eco_details", { p_business_id: biz.id, p_period: today }), /not allowed/);
    await expectError(rpc(outsider, "gst_eco_details", { p_business_id: biz.id, p_period: today }), /not allowed/);
  });

  it("the buyer returns it damaged and ONDC refunds him: credit note with no money out, not back on the shelf, claim open", async () => {
    // A cashier has no credit-note permission; another business cannot touch our bill.
    await expectError(rpc(cashier, "refund_channel_bill", { p: JSON.stringify({ invoice_id: ondcBill, condition: "damaged" }) }), /Not allowed/);
    await expectError(rpc(outsider, "refund_channel_bill", { p: JSON.stringify({ invoice_id: ondcBill, condition: "damaged" }) }), /Not allowed/);
    const counterBill = (await db.query<Row>(`select id from public.sales_invoices where business_id = $1 and sales_channel_id is null limit 1`, [biz.id])).rows[0].id;
    await expectError(rpc(owner, "refund_channel_bill", { p: JSON.stringify({ invoice_id: counterBill, condition: "damaged" }) }), /did not come through an app/);

    const r = await rpc<Row>(owner, "refund_channel_bill", {
      p: JSON.stringify({ invoice_id: ondcBill, condition: "damaged", claim_paise: 2_360_00, reason: "Returned with a cracked grille; ONDC refunded the buyer" }),
    });
    expect(Number(r.total_paise)).toBe(2_360_00);
    const note = (await db.query<Row>(`select * from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(note).toMatchObject({ refund_mode: "channel", restock: false, is_inter_state: true });
    expect(Number(note.refund_paise)).toBe(2_360_00);
    expect(Number(note.igst_paise)).toBe(360_00);
    // Not back in sellable stock (5 − counter − ONDC = 3, the returned one stays out).
    expect(await stockOf(db, speaker, biz.outletId)).toBe(3);
    const refund = (await db.query<Row>(`select * from public.channel_refunds where id = $1`, [r.refund_id])).rows[0];
    expect(refund).toMatchObject({ channel_id: ondc, invoice_id: ondcBill, condition: "damaged", claim_status: "open" });
    // The flag is gone after the call: an ordinary credit note in the same transaction stays a bank refund.
    const plainNote = await asUser(db, owner, async (s) => {
      const b = (await s.one<Row>(`select id from public.sales_invoices where business_id = $1 and sales_channel_id is null and status = 'posted' order by created_at desc limit 1`, [biz.id])).id;
      const item = (await s.one<Row>(`select id from public.sales_invoice_items where invoice_id = $1`, [b])).id;
      const id = await s.rpc<string>("create_credit_note", {
        p_invoice_id: b, p_items: JSON.stringify([{ invoice_item_id: item, quantity: 1 }]), p_reason: "Changed mind", p_restock: true, p_refund_mode: "cash",
      });
      return (await s.one<Row>(`select refund_mode from public.credit_notes where id = $1`, [id])).refund_mode;
    });
    expect(plainNote).toBe("cash");
    // Everything already returned: a second refund is refused.
    await expectError(rpc(owner, "refund_channel_bill", { p: JSON.stringify({ invoice_id: ondcBill, condition: "damaged" }) }), /already been returned/);
    // Table 14(a) nets the return.
    const eco = await rpc<Row>(owner, "gst_eco_details", { p_business_id: biz.id, p_period: today });
    expect(eco.tcs[0]).toMatchObject({ value_paise: 0, igst_paise: 0, returned_paise: 2_000_00 });
    // RLS: the owner sees the refund, a cashier and another business do not.
    expect(await asUser(db, owner, (s) => s.query(`select id from public.channel_refunds`))).toHaveLength(1);
    expect(await asUser(db, cashier, (s) => s.query(`select id from public.channel_refunds`))).toEqual([]);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.channel_refunds`))).toEqual([]);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.channel_cancelled_orders`))).toEqual([]);
    expect(await asUser(db, cashier, (s) => s.query(`select id from public.channel_cancelled_orders`))).toHaveLength(1);
    await expectError(asUser(db, owner, (s) => s.query(`update public.channel_refunds set claim_status = 'paid'`)), /permission denied/);
  });

  it("the ONDC payout: ₹2,041.20 after TCS ₹10, commission ₹236, shipping ₹70.80 and TDS ₹2; the fees are booked with ITC", async () => {
    const amounts = {
      orders_gross_paise: 2_360_00, commission_paise: 200_00, commission_gst_paise: 36_00, pg_fee_paise: 0, pg_fee_gst_paise: 0,
      ads_paise: 0, ads_gst_paise: 0, shipping_paise: 60_00, shipping_gst_paise: 10_80, penalty_paise: 0, penalty_gst_paise: 0,
      tds_paise: 2_00, tcs_paise: 10_00, refunds_paise: 0, other_deductions_paise: 0, compensation_paise: 0, net_paid_paise: 2_041_20,
    };
    const id = await rpc<string>(owner, "save_channel_payout", {
      p: JSON.stringify({ channel_id: ondc, period_from: today, period_to: today, paid_on: today, reference: "UTR778", book_fees: true, ...amounts,
                          lines: [{ channel_order_ref: "24120001", amount_paise: 2_360_00 }] }),
    });
    const payout = (await db.query<Row>(`select * from public.channel_payouts where id = $1`, [id])).rows[0];
    expect(payout.fee_bill_id).not.toBeNull();
    expect(Number(payout.shipping_gst_paise)).toBe(10_80);
    const bill = (await db.query<Row>(`select * from public.purchase_bills where id = $1`, [payout.fee_bill_id])).rows[0];
    // ONDC's GSTIN is from Karnataka (29), the shop in Maharashtra (27): IGST.
    expect(bill).toMatchObject({ status: "posted", payment_status: "paid", is_inter_state: true });
    expect(Number(bill.taxable_paise)).toBe(260_00);
    expect(Number(bill.igst_paise)).toBe(46_80);
    expect(Number(bill.total_paise)).toBe(306_80);
    const lines = (await db.query<Row>(`select description, hsn_code, taxable_paise, igst_paise, gst_rate, itc_eligible from public.purchase_bill_items where purchase_bill_id = $1 order by line_no`, [bill.id])).rows;
    expect(lines.map((l) => [l.hsn_code, Number(l.taxable_paise), Number(l.igst_paise), Number(l.gst_rate), l.itc_eligible])).toEqual([
      ["998599", 200_00, 36_00, 18, true],
      ["996812", 60_00, 10_80, 18, true],
    ]);
    const vendor = (await db.query<Row>(`select name, gstin from public.vendors where id = $1`, [bill.vendor_id])).rows[0];
    expect(vendor).toEqual({ name: "Seller App Pvt Ltd", gstin: ONDC_GSTIN });
    expect((await db.query<Row>(`select vendor_id from public.sales_channels where id = $1`, [ondc])).rows[0].vendor_id).toBe(bill.vendor_id);
    // GSTR-3B: ITC on fees ₹46.80 claimable.
    const pack = await rpc<Row>(owner, "gst_return_data", { p_business_id: biz.id, p_period: today });
    expect(Number(pack.purchases.itc.igst_paise)).toBe(46_80);
    expect(Number(pack.purchases.ineligible.igst_paise)).toBe(0);

    // Our ONDC bill in the payout check: refunded by the app (net ₹0).
    const ours = await rpc<Row[]>(owner, "channel_orders_for_payout", { p_channel_id: ondc, p_outlet_id: null, p_from: today, p_to: today });
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatchObject({ kind: "bill", invoice_id: ondcBill, channel_order_ref: "24120001", status: "refunded", order_id: null });
    expect([ours[0].total_paise, ours[0].billed_paise, ours[0].app_refunded_paise].map(Number)).toEqual([0, 2_360_00, 2_360_00]);
    // Amazon: the cancelled order.
    const amz = await rpc<Row[]>(owner, "channel_orders_for_payout", { p_channel_id: amazon, p_outlet_id: null, p_from: today, p_to: today });
    expect(amz).toEqual([expect.objectContaining({ kind: "cancelled_order", status: "cancelled", channel_order_ref: "405-1234567", cancel_reason: "Out of stock" })]);

    // Sales by app: ONDC net ₹0 after the app refund; what the payout paid and kept; ONDC will take back ₹2,360.
    const r = await rpc<Row>(owner, "channel_brand_sales", { p_business_id: biz.id, p_outlet_id: null, p_from: today, p_to: today });
    const o = r.channels.find((c: Row) => c.channel_id === ondc);
    expect([o.bills, o.gross_paise, o.credit_paise, o.app_refund_paise, o.total_paise, o.taxed_paise].map(Number)).toEqual([1, 2_360_00, 2_360_00, 2_360_00, 0, 0]);
    expect(o.payouts).toMatchObject({ count: 1 });
    expect([o.payouts.fees_paise, o.payouts.fees_gst_paise, o.payouts.tds_paise, o.payouts.tcs_paise, o.payouts.received_paise].map(Number)).toEqual([260_00, 46_80, 2_00, 10_00, 2_041_20]);
    expect(Number(o.unpaid_paise)).toBe(-2_360_00);
    const own = r.channels.find((c: Row) => c.channel_id === null);
    // Counter: carrom ₹2,100 + speaker ₹2,360, less the speaker's credit note.
    expect([own.gross_paise, own.credit_paise, own.total_paise].map(Number)).toEqual([4_460_00, 2_360_00, 2_100_00]);
  });

  it("the claim is paid; a payout typed wrongly is taken off and its fee bill cancelled", async () => {
    const refund = (await db.query<Row>(`select id from public.channel_refunds where invoice_id = $1`, [ondcBill])).rows[0].id;
    await expectError(rpc(owner, "settle_channel_claim", { p_refund_id: refund, p_status: "paid", p_paid_paise: 0, p_note: null }), /Enter what was paid/);
    await rpc(owner, "settle_channel_claim", { p_refund_id: refund, p_status: "paid", p_paid_paise: 2_360_00, p_note: "Courier paid" });
    expect((await db.query<Row>(`select claim_status, claim_paid_paise from public.channel_refunds where id = $1`, [refund])).rows[0]).toMatchObject({ claim_status: "paid" });
    await expectError(rpc(cashier, "settle_channel_claim", { p_refund_id: refund, p_status: "open", p_paid_paise: null, p_note: null }), /Not allowed/);

    const payout = (await db.query<Row>(`select id, fee_bill_id from public.channel_payouts where channel_id = $1`, [ondc])).rows[0];
    await expectError(rpc(cashier, "delete_channel_payout", { p_payout_id: payout.id }), /Not allowed/);
    await rpc(owner, "delete_channel_payout", { p_payout_id: payout.id });
    expect((await db.query<Row>(`select count(*)::int as n from public.channel_payouts where channel_id = $1`, [ondc])).rows[0].n).toBe(0);
    const bill = (await db.query<Row>(`select status, amount_paid_paise from public.purchase_bills where id = $1`, [payout.fee_bill_id])).rows[0];
    expect(bill).toMatchObject({ status: "cancelled" });
    expect(Number(bill.amount_paid_paise)).toBe(0);
    const audit = await db.query<Row>(`select action from public.audit_log where entity_id = $1 order by created_at`, [payout.id]);
    expect(audit.rows.map((x) => x.action)).toEqual(["channel.payout_saved", "channel.payout_deleted"]);
  });
});
