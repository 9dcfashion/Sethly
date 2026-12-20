/**
 * Wave 2 controls · payment attempts. D01: UPI pending → failed → card, then the UPI comes in late
 * and is given back. D20: UPI taken while offline is "to verify"; one never arrives.
 * Migration 20261221040300_controls_w2_payments_drawer.sql.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let fy: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function expectHint(promise: Promise<unknown>, hint: string): Promise<void> {
  let error: (Error & { hint?: string }) | null = null;
  try {
    await promise;
  } catch (e) {
    error = e as Error & { hint?: string };
  }
  if (!error) throw new Error(`Expected an error with hint "${hint}", but the call succeeded`);
  expect(error.hint, error.message).toBe(hint);
}

async function bill(rupees: number, mode: string, opts: { clientUuid?: string; deviceId?: string; number?: string } = {}) {
  const p = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ unitPricePaise: rupees * 100, gstRate: 5, description: "Cappuccino", hsnCode: "996331" }],
    clientUuid: opts.clientUuid,
    deviceId: opts.deviceId,
    invoiceNumber: opts.number,
    source: opts.deviceId ? "pos_offline" : "pos_online",
  });
  const payload = { ...p, payments: [{ mode, amount_paise: p.total_paise, reference: mode === "upi" ? "UTR 1234" : undefined }] };
  const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice", { p_actor: cashier, p: JSON.stringify(payload) }));
  return r.invoice_id as string;
}

const modesOf = (list: Row[]) => Object.fromEntries(list.map((m) => [m.mode, Number(m.amount_paise)]));

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "sameer@crust.test", "Sameer");
  cashier = await createUser(db, "neha@crust.test", "Neha");
  outsider = await createUser(db, "outsider@crust.test");
  biz = await createBusiness(db, owner, { name: "Crust & Co." });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  fy = (await db.query<Row>(`select public.financial_year(public.ist_today()) as f`)).rows[0].f;
});

describe("D01: the ₹915 UPI that came in late", () => {
  let attempt: string;
  let invoice: string;

  it("records the wait at the counter, the failure, and links it to the card bill", async () => {
    await bill(270, "upi"); // Aditi's own bill
    const cart = randomUUID();
    attempt = await rpc<string>(cashier, "record_payment_attempt", {
      p: JSON.stringify({ outlet_id: biz.outletId, mode: "upi", amount_paise: 915_00, client_ref: cart }),
    });
    await rpc(cashier, "update_payment_attempt", { p_attempt_id: attempt, p_status: "failed", p: JSON.stringify({ note: "No credit after 90 s" }) });
    invoice = await bill(915, "card", { clientUuid: cart });
    const a = (await db.query<Row>(`select status, invoice_id from public.payment_attempts where id = $1`, [attempt])).rows[0];
    expect(a).toEqual({ status: "failed", invoice_id: invoice });
    // Listed (not counted) in case it comes in late after all.
    const attention = await rpc<Row>(owner, "controls_attention", { p_outlet_id: biz.outletId });
    expect((attention.recent_failed as Row[]).map((x) => x.id)).toEqual([attempt]);
    expect(Number(attention.count)).toBe(0);
  });

  it("marks a waiting attempt received when the bill is paid in that mode", async () => {
    const cart = randomUUID();
    const waiting = await rpc<string>(cashier, "record_payment_attempt", {
      p: JSON.stringify({ outlet_id: biz.outletId, mode: "upi", amount_paise: 120_00, client_ref: cart }),
    });
    await bill(120, "upi", { clientUuid: cart });
    expect((await db.query<Row>(`select status from public.payment_attempts where id = $1`, [waiting])).rows[0].status).toBe("success");
  });

  it("10:59 the late success is an excess receipt; 11:05 it goes back by UPI and nets to zero", async () => {
    await expectHint(rpc(cashier, "update_payment_attempt", { p_attempt_id: attempt, p_status: "refunded", p: JSON.stringify({}) }), "invalid");
    await rpc(cashier, "update_payment_attempt", { p_attempt_id: attempt, p_status: "late_success", p: JSON.stringify({ reference: "UTR 998877" }) });
    let day = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    expect(day.modes.late_payments).toMatchObject({ in_paise: 915_00, open_paise: 915_00 });
    // Never counted as a second payment of the bill.
    expect(modesOf(day.modes.modes)).toEqual({ upi: 390_00, card: 915_00 });
    const attention = await rpc<Row>(owner, "controls_attention", { p_outlet_id: biz.outletId });
    expect((attention.late_payments as Row[]).map((x) => x.id)).toEqual([attempt]);

    // Cash back needs a manager; back to the guest's UPI does not.
    await expectHint(rpc(cashier, "update_payment_attempt", { p_attempt_id: attempt, p_status: "refunded", p: JSON.stringify({ refund_mode: "cash" }) }), "invalid");
    await rpc(cashier, "update_payment_attempt", { p_attempt_id: attempt, p_status: "refunded", p: JSON.stringify({ refund_mode: "upi", refund_reference: "Refund 4455" }) });
    day = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    expect(day.modes.late_payments).toMatchObject({ in_paise: 915_00, refunded_paise: 915_00, open_paise: 0 });
    expect(day.modes.out).toEqual([{ mode: "upi", kind: "late_payment_refund", amount_paise: 915_00 }]);
    // Money in by mode: ₹270 + ₹120 UPI and ₹915 card; the late UPI in and out nets to zero.
    expect(modesOf(day.modes.net)).toEqual({ upi: 390_00, card: 915_00 });
    const s = await rpc<Row>(owner, "day_close_summary", { p_outlet_id: biz.outletId, p_date: null });
    expect(s.payments.checks).toMatchObject({ excess_paise: 915_00, excess_refunded_paise: 915_00, excess_open_paise: 0 });
    // Done is done.
    await expectHint(rpc(owner, "update_payment_attempt", { p_attempt_id: attempt, p_status: "late_success", p: JSON.stringify({}) }), "invalid");
  });

  it("gives a late payment back in cash out of the drawer (manager)", async () => {
    const late = await rpc<string>(cashier, "record_payment_attempt", {
      p: JSON.stringify({ outlet_id: biz.outletId, mode: "upi", amount_paise: 50_00, status: "late_success", invoice_id: invoice }),
    });
    const before = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    await rpc(owner, "update_payment_attempt", { p_attempt_id: late, p_status: "refunded", p: JSON.stringify({ refund_mode: "cash" }) });
    const after = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    expect(Number(after.drawer.expected_paise)).toBe(Number(before.drawer.expected_paise) - 50_00);
    expect((after.drawer.components as Row[]).find((c) => c.source === "excess_refund")?.amount_paise).toBe(-50_00);
    // A late payment needs a bill of this outlet.
    await expectHint(rpc(cashier, "record_payment_attempt", { p: JSON.stringify({ outlet_id: biz.outletId, mode: "upi", amount_paise: 100, status: "late_success" }) }), "invalid");
  });
});

describe("D20: UPI taken while the tablet was offline", () => {
  let paid: string;
  let missing: string;

  it("is 'to verify', never paid by itself", async () => {
    const deviceId = await rpc<string>(owner, "register_pos_device", { p_outlet_id: biz.outletId, p_name: "T1", p_prefix: "K1", p_device_key_hash: "k".repeat(64) });
    const i1 = await bill(340, "upi", { deviceId, number: `K1/${fy}/00001` });
    const i2 = await bill(220, "upi", { deviceId, number: `K1/${fy}/00002` });
    await bill(410, "cash", { deviceId, number: `K1/${fy}/00003` });
    const rows = await db.query<Row>(`select id, invoice_id, status, source, amount_paise from public.payment_attempts where invoice_id in ($1, $2) order by amount_paise desc`, [i1, i2]);
    expect(rows.rows.map((r) => [r.status, r.source, Number(r.amount_paise)])).toEqual([["to_verify", "offline", 340_00], ["to_verify", "offline", 220_00]]);
    paid = rows.rows[0].id;
    missing = rows.rows[1].id;
    const attention = await rpc<Row>(owner, "controls_attention", { p_outlet_id: biz.outletId });
    expect((attention.upi_to_verify as Row[]).map((x) => Number(x.amount_paise))).toEqual([340_00, 220_00]);
    const day = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    expect(day.modes.checks).toMatchObject({ to_verify_paise: 560_00, to_verify_count: 2 });
  });

  it("is checked by the owner: ₹340 came, ₹220 did not (the bill stays, UPI received drops)", async () => {
    await expectHint(rpc(cashier, "update_payment_attempt", { p_attempt_id: paid, p_status: "verified", p: JSON.stringify({}) }), "invalid");
    const before = modesOf((await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null })).modes.modes);
    await rpc(owner, "update_payment_attempt", { p_attempt_id: paid, p_status: "verified", p: JSON.stringify({}) });
    await rpc(owner, "update_payment_attempt", { p_attempt_id: missing, p_status: "not_received", p: JSON.stringify({ note: "Fake screenshot" }) });
    const day = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    expect(modesOf(day.modes.modes).upi).toBe(before.upi - 220_00);
    expect(day.modes.checks).toMatchObject({ to_verify_paise: 0, not_received_paise: 220_00 });
    const s = await rpc<Row>(owner, "day_close_summary", { p_outlet_id: biz.outletId, p_date: null });
    expect(s.payments.checks).toMatchObject({ not_received_paise: 220_00, not_received_count: 1, to_verify_count: 0 });
    const upi = (s.payments.modes as Row[]).find((m) => m.mode === "upi");
    expect(Number(upi?.total_paise)).toBe(before.upi - 220_00);
    expect((await rpc<Row>(owner, "controls_attention", { p_outlet_id: biz.outletId })).upi_to_verify).toEqual([]);
    // If it turns up later after all.
    await rpc(owner, "update_payment_attempt", { p_attempt_id: missing, p_status: "verified", p: JSON.stringify({}) });
    expect(modesOf((await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null })).modes.modes).upi).toBe(before.upi);
  });

  it("keeps attempts to the business and the outlet's people", async () => {
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.payment_attempts`))).toEqual([]);
    await expectError(rpc(outsider, "update_payment_attempt", { p_attempt_id: paid, p_status: "not_received", p: JSON.stringify({}) }), /Not allowed/);
    await expectError(rpc(outsider, "record_payment_attempt", { p: JSON.stringify({ outlet_id: biz.outletId, mode: "upi", amount_paise: 100 }) }), /Not allowed/);
    await expectError(rpc(outsider, "controls_attention", { p_outlet_id: biz.outletId }), /Not allowed/);
    expect(other.id).toBeTruthy();
  });
});
