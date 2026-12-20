/**
 * Wave 2 controls · offline back-dating guard and the "needs attention" list (D20, and the
 * back-dated bills two case runners made by setting a tablet's clock).
 * Migration 20261221040400_controls_w2_offline_guard.sql.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, cashier: string;
let biz: TestBusiness;
let fy: string, today: string, yesterday: string, twoDaysAgo: string;
let wrap: string;
const devices: Record<string, string> = {};

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function expectHint(promise: Promise<unknown>, hint: string): Promise<Error> {
  let error: (Error & { hint?: string }) | null = null;
  try {
    await promise;
  } catch (e) {
    error = e as Error & { hint?: string };
  }
  if (!error) throw new Error(`Expected an error with hint "${hint}", but the call succeeded`);
  expect(error.hint, error.message).toBe(hint);
  return error;
}

const ist = (date: string, time: string) => `${date}T${time}:00+05:30`;

interface Offline {
  device: string;
  seq: number;
  date: string;
  meta?: Record<string, unknown>;
  clientUuid?: string;
  lines?: PayloadLine[];
  actor?: string;
}

/** An offline bill from a registered tablet, through the same wrapper the app uses. */
function offline(o: Offline) {
  const prefix = o.device;
  const p = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: o.lines ?? [{ unitPricePaise: (100 + o.seq) * 100, gstRate: 5, description: `${prefix} bill ${o.seq}`, hsnCode: "996331" }],
    source: "pos_offline",
    deviceId: devices[prefix],
    invoiceNumber: `${prefix}/${fy}/${String(o.seq).padStart(5, "0")}`,
    invoiceDate: o.date,
    clientUuid: o.clientUuid,
  });
  const payload = o.meta ? { ...p, meta: o.meta } : p;
  return asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: o.actor ?? cashier, p: JSON.stringify(payload) }));
}

function backdateOk(clientUuid: string) {
  return asService(db, (s) => s.rpc<Row>("grant_manager_approval", {
    p_actor: cashier,
    p: JSON.stringify({ business_id: biz.id, outlet_id: biz.outletId, approver_id: owner, kind: "backdated_bill", document_type: "cart", document_ref: clientUuid }),
    p_pin_ok: true,
  })).then((r) => {
    if (!r.ok) throw new Error(`approval refused: ${r.error}`);
    return r.approval_id as string;
  });
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "sahil@kettle.test", "Sahil");
  cashier = await createUser(db, "priya@kettle.test", "Priya");
  biz = await createBusiness(db, owner, { name: "Kettle & Co." });
  await addMember(db, biz, cashier, "cashier");
  await asService(db, (s) => s.rpc("set_staff_pin", {
    p_actor: owner, p_business_id: biz.id, p_user_id: owner, p_pin_hash: "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef",
  }));
  const r = (await db.query<Row>(
    `select public.financial_year(public.ist_today()) as fy, public.ist_today()::text as t, (public.ist_today() - 1)::text as y, (public.ist_today() - 2)::text as y2`,
  )).rows[0];
  fy = r.fy;
  today = r.t;
  yesterday = r.y;
  twoDaysAgo = r.y2;
  for (const prefix of ["T1", "T2", "T3", "T4", "T5"]) {
    devices[prefix] = await rpc<string>(owner, "register_pos_device", {
      p_outlet_id: biz.outletId, p_name: prefix, p_prefix: prefix, p_device_key_hash: prefix.toLowerCase().repeat(32),
    });
  }
  wrap = await createProduct(db, biz, { name: "Paneer wrap", gst_rate: 5, sale_price_paise: 180_00, opening: 1, hsn_code: "996331" });
});

describe("a bill dated before the tablet's last bill", () => {
  const late = randomUUID();

  it("needs the manager's OK from this version of the till", async () => {
    await offline({ device: "T1", seq: 1, date: today, meta: { offline: { made_at: new Date().toISOString(), last_sync_at: new Date(Date.now() - 3600_000).toISOString() } } });
    const meta = { offline: { made_at: ist(yesterday, "23:59"), last_sync_at: ist(yesterday, "23:00") } };
    const e = await expectHint(offline({ device: "T1", seq: 2, date: yesterday, meta, clientUuid: late }), "backdated_needs_ok");
    expect(e.message).toMatch(/clock looks set back/);
    // An OK for another bill does not fit.
    const wrong = await backdateOk(randomUUID());
    await expectHint(offline({ device: "T1", seq: 2, date: yesterday, meta: { ...meta, backdate_approval_id: wrong }, clientUuid: late }), "approval_invalid");
    // With the manager's OK for this bill it goes in, dated as printed, and is listed.
    const ok = await backdateOk(late);
    const r = await offline({ device: "T1", seq: 2, date: yesterday, meta: { ...meta, backdate_approval_id: ok }, clientUuid: late });
    const inv = (await db.query<Row>(`select invoice_date::text as d from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect(inv.d).toBe(yesterday);
    const ev = (await db.query<Row>(`select kind, approval_id, detail from public.control_events where document_id = $1`, [r.invoice_id])).rows[0];
    expect(ev).toMatchObject({ kind: "backdated", approval_id: ok, detail: { accepted: "approved", approved_by: "Sahil", flags: ["dated_before_last_bill"] } });
  });

  it("from the till already on the shop's tablets (no offline facts) is accepted as before, and listed", async () => {
    const r = await offline({ device: "T1", seq: 3, date: yesterday });
    const ev = (await db.query<Row>(`select detail from public.control_events where document_id = $1`, [r.invoice_id])).rows[0];
    expect(ev.detail).toMatchObject({ accepted: "old_app", flags: ["dated_before_last_bill"] });
  });
});

describe("a tablet whose clock was set back, or a bill too old", () => {
  it("refuses a bill made before the tablet's own last sync", async () => {
    await expectHint(offline({ device: "T2", seq: 1, date: yesterday, meta: { offline: { made_at: ist(yesterday, "22:00"), last_sync_at: ist(today, "00:30") } } }),
      "backdated_needs_ok");
  });

  it("refuses a bill made more than 24 hours ago, and takes a recent one from last night as it is", async () => {
    const e = await expectHint(offline({ device: "T3", seq: 1, date: twoDaysAgo, meta: { offline: { made_at: ist(twoDaysAgo, "12:00"), last_sync_at: ist(twoDaysAgo, "11:00") } } }),
      "backdated_needs_ok");
    expect(e.message).toMatch(/older than 24 hours/);
    const r = await offline({ device: "T4", seq: 1, date: yesterday, meta: { offline: { made_at: ist(yesterday, "23:59"), last_sync_at: ist(yesterday, "23:00") } } });
    expect((await db.query(`select 1 from public.control_events where document_id = $1`, [r.invoice_id])).rows).toHaveLength(0);
  });
});

describe("a bill for a day that has been closed", () => {
  const stuck = randomUUID();

  beforeAll(async () => {
    const day = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: yesterday });
    await rpc(owner, "close_day_counted", {
      p_outlet_id: biz.outletId, p_date: yesterday,
      p: JSON.stringify({ counted_cash_paise: Math.max(0, Number(day.drawer.expected_paise)), variance_reason: "test" }),
    });
  });

  it("never goes into the closed day, even with an OK", async () => {
    const meta = { offline: { made_at: ist(yesterday, "23:59"), last_sync_at: ist(yesterday, "23:00") } };
    const ok = await backdateOk(stuck);
    await expectHint(offline({ device: "T5", seq: 1, date: yesterday, meta: { ...meta, backdate_approval_id: ok }, clientUuid: stuck }), "backdated_closed_day");
  });

  it("can be posted dated today with the manager's OK", async () => {
    const meta = { offline: { made_at: ist(yesterday, "23:59"), last_sync_at: ist(yesterday, "23:00"), redated_from: yesterday } };
    await expectHint(offline({ device: "T5", seq: 1, date: today, meta, clientUuid: stuck }), "backdated_needs_ok");
    const ok = await backdateOk(stuck);
    const r = await offline({ device: "T5", seq: 1, date: today, meta: { ...meta, backdate_approval_id: ok }, clientUuid: stuck });
    const ev = (await db.query<Row>(`select detail from public.control_events where document_id = $1`, [r.invoice_id])).rows[0];
    expect(ev.detail).toMatchObject({ accepted: "approved", redated_from: yesterday });
  });

  it("from an old till is accepted and listed (nothing stuck on deploy day)", async () => {
    const r = await offline({ device: "T4", seq: 2, date: yesterday });
    const ev = (await db.query<Row>(`select detail from public.control_events where document_id = $1`, [r.invoice_id])).rows[0];
    expect(ev.detail).toMatchObject({ accepted: "old_app", closed_day: yesterday });
  });
});

describe("D20: the needs attention list after the sync", () => {
  it("finds token 58 billed on both tablets within 2 minutes, stock below zero and the back-dated bills", async () => {
    const combo: PayloadLine[] = [
      { productId: wrap, unitPricePaise: 180_00, gstRate: 5, description: "Paneer wrap", hsnCode: "996331" },
      { unitPricePaise: 230_00, gstRate: 5, description: "Cold coffee", hsnCode: "996331" },
    ];
    const madeAt = new Date(Date.now() - 30 * 60_000);
    const k1 = await offline({ device: "T1", seq: 4, date: today, lines: combo, meta: { offline: { made_at: madeAt.toISOString(), last_sync_at: ist(yesterday, "23:00") } } });
    const k2 = await offline({ device: "T2", seq: 1, date: today, lines: combo, actor: owner,
                               meta: { offline: { made_at: new Date(madeAt.getTime() + 70_000).toISOString(), last_sync_at: ist(yesterday, "23:00") } } });
    const a = await rpc<Row>(owner, "controls_attention", { p_outlet_id: biz.outletId });
    expect(a.duplicates).toHaveLength(1);
    expect(a.duplicates[0]).toMatchObject({ later_id: k2.invoice_id, later_number: k2.invoice_number });
    expect([a.duplicates[0].a_id, a.duplicates[0].b_id].sort()).toEqual([k1.invoice_id, k2.invoice_id].sort());
    // Two wraps sold against a stock of 1.
    expect(a.negative_stock).toEqual([{ product_id: wrap, name: "Paneer wrap", quantity: -1, unit_code: "PCS" }]);
    expect((a.events as Row[]).filter((e) => e.kind === "backdated")).toHaveLength(4);
    expect(Number(a.count)).toBeGreaterThanOrEqual(6);

    // "Not a duplicate" (or cancel it from the bill): it leaves the list. A back-dated bill is ticked off.
    await rpc(owner, "review_duplicate_pair", { p_outlet_id: biz.outletId, p_a: k2.invoice_id, p_b: k1.invoice_id });
    const first = (a.events as Row[]).find((e) => e.kind === "backdated");
    await rpc(owner, "review_control_event", { p_event_id: first?.id });
    const b = await rpc<Row>(owner, "controls_attention", { p_outlet_id: biz.outletId });
    expect(b.duplicates).toEqual([]);
    expect((b.events as Row[]).filter((e) => e.kind === "backdated")).toHaveLength(3);
  });
});
