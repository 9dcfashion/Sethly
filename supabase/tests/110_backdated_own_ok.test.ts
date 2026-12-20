/**
 * Re-run fix (group e, D26/D20): an owner billing on his own tablet can accept his own
 * back-dated offline bill; a cashier still needs the OK; a closed day is never written into.
 * Migration 20261222050000_backdated_own_ok.sql.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, cashier: string;
let biz: TestBusiness;
let fy: string, today: string, yesterday: string, twoDaysAgo: string;
const devices: Record<string, string> = {};

async function expectHint(promise: Promise<unknown>, hint: string) {
  let error: (Error & { hint?: string }) | null = null;
  try {
    await promise;
  } catch (e) {
    error = e as Error & { hint?: string };
  }
  if (!error) throw new Error(`Expected an error with hint "${hint}", but the call succeeded`);
  expect(error.hint, error.message).toBe(hint);
}

const ist = (date: string, time: string) => `${date}T${time}:00+05:30`;

function offline(o: { device: string; seq: number; date: string; meta: Record<string, unknown>; actor: string; clientUuid?: string }) {
  const p = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ unitPricePaise: (500 + o.seq) * 100, gstRate: 18, description: `${o.device} bill ${o.seq}`, hsnCode: "940542" }],
    source: "pos_offline",
    deviceId: devices[o.device],
    invoiceNumber: `${o.device}/${fy}/${String(o.seq).padStart(5, "0")}`,
    invoiceDate: o.date,
    clientUuid: o.clientUuid,
  });
  return asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: o.actor, p: JSON.stringify({ ...p, meta: o.meta }) }));
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "shah@shivshakti.test", "Mr Shah");
  cashier = await createUser(db, "mehul@shivshakti.test", "Mehul");
  biz = await createBusiness(db, owner, { name: "Shiv Shakti Electricals" });
  await addMember(db, biz, cashier, "cashier");
  const r = (await db.query<Row>(
    `select public.financial_year(public.ist_today()) as fy, public.ist_today()::text as t, (public.ist_today() - 1)::text as y, (public.ist_today() - 2)::text as y2`,
  )).rows[0];
  fy = r.fy;
  today = r.t;
  yesterday = r.y;
  twoDaysAgo = r.y2;
  for (const prefix of ["S1", "S2", "S3"]) {
    devices[prefix] = await asUser(db, owner, (s) => s.rpc<string>("register_pos_device", {
      p_outlet_id: biz.outletId, p_name: prefix, p_prefix: prefix, p_device_key_hash: prefix.toLowerCase().repeat(32),
    }));
  }
});

describe("a back-dated offline bill made by the owner himself", () => {
  it("is accepted on its own date and listed as the owner's own OK (nobody else could approve it)", async () => {
    const meta = { offline: { made_at: ist(twoDaysAgo, "11:00"), last_sync_at: ist(twoDaysAgo, "10:00") } };
    const r = await offline({ device: "S1", seq: 1, date: twoDaysAgo, meta, actor: owner });
    const inv = (await db.query<Row>(`select invoice_date::text as d, status from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect(inv).toMatchObject({ d: twoDaysAgo, status: "posted" });
    const ev = (await db.query<Row>(`select kind, user_id, detail from public.control_events where document_id = $1`, [r.invoice_id])).rows[0];
    expect(ev).toMatchObject({ kind: "backdated", user_id: owner, detail: { accepted: "own_ok", flags: ["too_old"] } });
  });

  it("from a cashier still needs the manager's OK", async () => {
    const meta = { offline: { made_at: ist(twoDaysAgo, "12:00"), last_sync_at: ist(twoDaysAgo, "11:30") } };
    await expectHint(offline({ device: "S2", seq: 1, date: twoDaysAgo, meta, actor: cashier }), "backdated_needs_ok");
  });
});

describe("a closed day", () => {
  const stuck = randomUUID();

  beforeAll(async () => {
    const day = await asUser(db, owner, (s) => s.rpc<Row>("cash_drawer_day", { p_outlet_id: biz.outletId, p_date: yesterday }));
    await asUser(db, owner, (s) => s.rpc("close_day_counted", {
      p_outlet_id: biz.outletId, p_date: yesterday,
      p: JSON.stringify({ counted_cash_paise: Math.max(0, Number(day.drawer.expected_paise)), variance_reason: "test" }),
    }));
  });

  it("is never written into, even by the owner", async () => {
    const meta = { offline: { made_at: ist(yesterday, "23:50"), last_sync_at: ist(yesterday, "23:00") } };
    await expectHint(offline({ device: "S3", seq: 1, date: yesterday, meta, actor: owner, clientUuid: stuck }), "backdated_closed_day");
  });

  it("the owner posts it dated today on his own OK", async () => {
    const meta = { offline: { made_at: ist(yesterday, "23:50"), last_sync_at: ist(yesterday, "23:00"), redated_from: yesterday } };
    const r = await offline({ device: "S3", seq: 1, date: today, meta, actor: owner, clientUuid: stuck });
    const ev = (await db.query<Row>(`select detail from public.control_events where document_id = $1`, [r.invoice_id])).rows[0];
    expect(ev.detail).toMatchObject({ accepted: "own_ok", redated_from: yesterday });
  });
});
