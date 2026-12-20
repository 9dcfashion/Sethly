import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

/*
 * Wave 2 integration (20261221090200): every rupee once in the drawer, Day close and the
 * payment-mode report.
 *   * mode 'channel' (paid on the app) is no money in; an app refund is no money out;
 *   * a split refund (store credit + cash) takes only the cash out of the drawer;
 *   * a refund that failed and was paid another way counts once, in the way it was paid;
 *   * refund_failed after an early Day close goes into the next business day;
 *   * a khata cheque is "in hand" until it clears, counts when it clears, comes off when it
 *     bounces (also in the payment-mode report); money not matched yet counts once.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

let db: Db;
let owner: string;
let today: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
function service<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  return asService(db, (s) => s.rpc<T>(fn, args));
}

async function sale(biz: TestBusiness, product: string, rupees: number, payments: (t: number) => Row[], meta?: Row): Promise<{ id: string; item: string; total: number }> {
  const payload: Row = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ productId: product, unitPricePaise: rupees * 100, gstRate: 5, hsnCode: "6109", description: "Item" }],
  });
  payload.payments = payments(payload.total_paise);
  if (meta) payload.meta = meta;
  const r = await service<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(payload) });
  const item = (await db.query<{ id: string }>(`select id from public.sales_invoice_items where invoice_id = $1`, [r.invoice_id])).rows[0].id;
  return { id: r.invoice_id, item, total: payload.total_paise };
}

function giveBack(biz: TestBusiness, invoiceId: string, item: string, refunds: Row[]) {
  return service<Row>("post_exchange", {
    p_actor: owner,
    p: JSON.stringify({
      business_id: biz.id,
      outlet_id: biz.outletId,
      client_uuid: randomUUID(),
      exchange: { invoice_id: invoiceId, lines: [{ invoice_item_id: item, quantity: 1, reason: "changed_mind", restock: true }], refunds },
    }),
  });
}

async function drawer(biz: TestBusiness): Promise<{ modes: Row; settled: Row; out: Row[]; cash: Row[]; inHand: Row }> {
  const window = { p_outlet_id: biz.outletId, p_from: new Date(Date.now() - 86_400_000).toISOString(), p_to: new Date(Date.now() + 86_400_000).toISOString() };
  const m = await service<Row>("drawer_modes", window);
  const cash = (await db.query<Row>(`select * from public.drawer_cash_entries($1, $2, $3)`, [window.p_outlet_id, window.p_from, window.p_to])).rows;
  const byMode = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.mode, Number(r.amount_paise)]));
  return { modes: byMode(m.modes), settled: byMode(m.settled), out: m.out, cash, inHand: m.cheques_in_hand };
}

const outOf = (out: Row[], mode: string, kind: string) =>
  out.filter((o) => o.mode === mode && o.kind === kind).reduce((s, o) => s + Number(o.amount_paise), 0);

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@money.test", "Meera Owner");
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
});

describe("paid on the app (channels)", () => {
  it("is not money in, and an app refund is not money out", async () => {
    const biz = await createBusiness(db, owner, { name: "App Mart", prefix: "P" });
    const speaker = await createProduct(db, biz, { name: "Speaker", gst_rate: 5, sale_price_paise: 1000_00, opening: 5 });
    const amazon = (await db.query<{ id: string }>(`insert into public.sales_channels (business_id, name, kind) values ($1, 'Amazon', 'marketplace') returning id`, [biz.id])).rows[0].id;
    const s = await sale(biz, speaker, 1000, (t) => [{ mode: "channel", amount_paise: t }], { channel_id: amazon, channel_order_ref: "405-1234567" });
    let d = await drawer(biz);
    expect(d.modes.channel).toBeUndefined();
    expect(d.settled.channel).toBe(s.total);
    expect(d.cash).toEqual([]);
    const summary = await service<Row>("day_close_build_summary", { p_outlet_id: biz.outletId, p_date: today });
    expect(summary.payments.modes.map((m: Row) => m.mode)).not.toContain("channel");
    expect(Number(summary.payments.received_paise)).toBe(0);
    expect(summary.payments.settled.map((m: Row) => m.mode)).toContain("channel");

    const refund = await rpc<Row>(owner, "refund_channel_bill", { p: JSON.stringify({ invoice_id: s.id, condition: "not_returned" }) });
    const n = (await db.query<Row>(`select refund_mode from public.credit_notes where id = $1`, [refund.credit_note_id])).rows[0];
    expect(n.refund_mode).toBe("channel");
    d = await drawer(biz);
    expect(d.out).toEqual([]);
    expect(d.cash).toEqual([]);
  });
});

describe("refunds", () => {
  let biz: TestBusiness, tee: string;
  beforeAll(async () => {
    biz = await createBusiness(db, owner, { name: "Refund Mart", prefix: "R" });
    tee = await createProduct(db, biz, { name: "Tee", gst_rate: 5, sale_price_paise: 2000_00, opening: 20 });
  });

  it("a split refund (store credit + cash) takes only the cash out of the drawer", async () => {
    const s = await sale(biz, tee, 2000, (t) => [{ mode: "cash", amount_paise: t }]);
    await giveBack(biz, s.id, s.item, [{ mode: "store_credit", amount_paise: 500_00 }, { mode: "cash", amount_paise: 1500_00 }]);
    const d = await drawer(biz);
    expect(d.cash.filter((e) => e.source === "cash_refund").map((e) => Number(e.amount_paise))).toEqual([-1500_00]);
    expect(outOf(d.out, "cash", "refund")).toBe(1500_00);
    expect(d.modes.cash).toBe(2000_00);
  });

  it("a UPI refund that failed counts once, in the way it was paid instead", async () => {
    const s1 = await sale(biz, tee, 1000, (t) => [{ mode: "upi", amount_paise: t }]);
    const r1 = await giveBack(biz, s1.id, s1.item, [{ mode: "upi", amount_paise: 1000_00 }]);
    await service("refund_failed", { p_actor: owner, p: JSON.stringify({ credit_note_id: r1.credit_note_id, mode: "cash", client_uuid: randomUUID() }) });
    const s2 = await sale(biz, tee, 800, (t) => [{ mode: "upi", amount_paise: t }]);
    const r2 = await giveBack(biz, s2.id, s2.item, [{ mode: "upi", amount_paise: 800_00 }]);
    await service("refund_failed", { p_actor: owner, p: JSON.stringify({ credit_note_id: r2.credit_note_id, mode: "card", client_uuid: randomUUID() }) });
    const s3 = await sale(biz, tee, 600, (t) => [{ mode: "upi", amount_paise: t }]);
    const r3 = await giveBack(biz, s3.id, s3.item, [{ mode: "upi", amount_paise: 600_00 }]);
    await service("refund_failed", { p_actor: owner, p: JSON.stringify({ credit_note_id: r3.credit_note_id, mode: "store_credit", client_uuid: randomUUID() }) });
    const d = await drawer(biz);
    expect(outOf(d.out, "upi", "refund")).toBe(0);
    expect(outOf(d.out, "card", "refund")).toBe(800_00);
    expect(outOf(d.out, "cash", "paid_out")).toBe(1000_00);
    expect(d.cash.filter((e) => e.source === "paid_out").map((e) => Number(e.amount_paise))).toEqual([-1000_00]);
  });

  it("refund_failed after an early Day close pays out cash in the next business day", async () => {
    const s = await sale(biz, tee, 500, (t) => [{ mode: "upi", amount_paise: t }]);
    const r = await giveBack(biz, s.id, s.item, [{ mode: "upi", amount_paise: 500_00 }]);
    await db.query(
      `insert into public.day_closes (business_id, outlet_id, close_date, expected_cash_paise, counted_cash_paise, difference_paise, summary, closed_by)
       values ($1, $2, public.ist_today(), 0, 0, 0, '{}'::jsonb, $3)`,
      [biz.id, biz.outletId, owner],
    );
    await service("refund_failed", { p_actor: owner, p: JSON.stringify({ credit_note_id: r.credit_note_id, mode: "cash", client_uuid: randomUUID() }) });
    const m = (await db.query<{ d: string; next: string }>(
      `select movement_date::text as d, (public.ist_today() + 1)::text as next from public.cash_movements where outlet_id = $1 order by created_at desc limit 1`,
      [biz.outletId],
    )).rows[0];
    expect(m.d).toBe(m.next);
  });
});

describe("khata cheques and money not matched yet", () => {
  it("a cheque is in hand until it clears, counts when it clears and comes off when it bounces", async () => {
    const biz = await createBusiness(db, owner, { name: "Cheque Traders", prefix: "K" });
    const cement = await createProduct(db, biz, { name: "Cement", gst_rate: 5, sale_price_paise: 3000_00, opening: 20 });
    const sharma = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Sharma', '+919811100001') returning id`, [biz.id])).rows[0].id;
    const payload: Row = buildInvoicePayload({
      businessId: biz.id,
      outletId: biz.outletId,
      lines: [{ productId: cement, unitPricePaise: 3000_00, gstRate: 5, hsnCode: "2523", description: "Cement" }],
      customerId: sharma,
      customer: { name: "Sharma", phone: "+919811100001" },
    });
    payload.payments = [{ mode: "credit", amount_paise: payload.total_paise }];
    await service("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) });

    const cheque = await rpc<Row>(owner, "receive_customer_payment", {
      p: JSON.stringify({ customer_id: sharma, outlet_id: biz.outletId, amount_paise: 5000_00, mode: "cheque", reference: "118822 SBI", cheque_pending: true, client_uuid: randomUUID() }),
    });
    let d = await drawer(biz);
    expect(d.modes.cheque).toBeUndefined();
    expect(d.inHand).toEqual({ count: 1, amount_paise: 5000_00 });
    let summary = await service<Row>("day_close_build_summary", { p_outlet_id: biz.outletId, p_date: today });
    expect(Number(summary.payments.collections_paise)).toBe(0);
    expect(Number(summary.payments.cheques_in_hand.amount_paise)).toBe(5000_00);

    await rpc(owner, "clear_khata_cheque", { p_receipt_id: cheque.receipt_id, p_cleared_on: null });
    d = await drawer(biz);
    expect(d.modes.cheque).toBe(5000_00);
    expect(Number(d.inHand.amount_paise)).toBe(0);
    summary = await service<Row>("day_close_build_summary", { p_outlet_id: biz.outletId, p_date: today });
    expect(Number(summary.payments.collections_paise)).toBe(5000_00);

    await rpc(owner, "bounce_khata_cheque", { p_receipt_id: cheque.receipt_id, p: JSON.stringify({}) });
    d = await drawer(biz);
    expect(d.modes.cheque ?? 0).toBe(0);
    summary = await service<Row>("day_close_build_summary", { p_outlet_id: biz.outletId, p_date: today });
    expect(Number(summary.payments.collections_paise)).toBe(0);

    // The payment-mode report: the bill payment the cheque wrote comes off the day it bounced.
    const rows = await asUser(db, owner, (s) =>
      s.query<Row>(`select * from public.report_payment_modes($1, null, $2::date, $2::date)`, [biz.id, today]),
    );
    const collected = rows.filter((r) => r.kind === "collection").reduce((s, r) => s + Number(r.amount_paise), 0);
    const bounced = rows.filter((r) => r.kind === "bounced").reduce((s, r) => s + Number(r.amount_paise), 0);
    expect(collected).toBe(payload.total_paise);
    expect(bounced).toBe(-payload.total_paise);
  });

  it("money not matched yet counts once: the day it came, not again when it is matched", async () => {
    const biz = await createBusiness(db, owner, { name: "Parked Traders", prefix: "U" });
    const rohit = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Rohit', '+919811100002') returning id`, [biz.id])).rows[0].id;
    const parked = await rpc<Row>(owner, "park_unmatched_receipt", {
      p: JSON.stringify({ outlet_id: biz.outletId, amount_paise: 700_00, mode: "upi", payer_name: "ROHIT S", client_uuid: randomUUID() }),
    });
    expect((await drawer(biz)).modes.upi).toBe(700_00);
    await rpc(owner, "match_unmatched_receipt", { p_id: parked.id, p: JSON.stringify({ customer_id: rohit, client_uuid: randomUUID() }) });
    expect((await drawer(biz)).modes.upi).toBe(700_00);
    const summary = await service<Row>("day_close_build_summary", { p_outlet_id: biz.outletId, p_date: today });
    expect(Number(summary.payments.collections_paise)).toBe(700_00);
  });
});
