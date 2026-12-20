/**
 * 30-case re-run (group c): the owner's own back-dated offline bill.
 * Migration 20261222030000_owner_backdated_offline.sql. Nobody else can OK the owner's
 * bill (the asker is left out of the approvers), so it is accepted and logged instead;
 * everyone else's bill still needs the OK. A closed day still refuses it; the till then
 * sends the owner's bill again dated today (lib/offline/queue ownerAcceptBackdatedBill),
 * which goes in with no PIN and keeps the original date in the log.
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

function offline(o: { device: string; seq: number; date: string; meta: Record<string, unknown>; actor: string; clientUuid?: string }) {
  const p = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ unitPricePaise: (100 + o.seq) * 100, gstRate: 5, description: `${o.device} bill ${o.seq}`, hsnCode: "3305" }],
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
  owner = await createUser(db, "mohan@freshmart.test", "Mohan");
  cashier = await createUser(db, "lipsa@freshmart.test", "Lipsa");
  biz = await createBusiness(db, owner, { name: "FreshMart" });
  await addMember(db, biz, cashier, "cashier");
  const r = (await db.query<Row>(
    `select public.financial_year(public.ist_today()) as fy, public.ist_today()::text as t, (public.ist_today() - 1)::text as y, (public.ist_today() - 2)::text as y2`,
  )).rows[0];
  fy = r.fy;
  today = r.t;
  yesterday = r.y;
  twoDaysAgo = r.y2;
  for (const prefix of ["O1", "C1", "O2"]) {
    devices[prefix] = await rpc<string>(owner, "register_pos_device", {
      p_outlet_id: biz.outletId, p_name: prefix, p_prefix: prefix, p_device_key_hash: prefix.toLowerCase().repeat(32),
    });
  }
});

describe("an offline bill that syncs more than 24 hours late", () => {
  const meta = () => ({ offline: { made_at: ist(twoDaysAgo, "18:00"), last_sync_at: ist(twoDaysAgo, "17:00") } });

  it("made by the owner: accepted on its own date and listed for the owner", async () => {
    const r = await offline({ device: "O1", seq: 1, date: twoDaysAgo, meta: meta(), actor: owner });
    const inv = (await db.query<Row>(`select invoice_date::text as d from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect(inv.d).toBe(twoDaysAgo);
    const ev = (await db.query<Row>(`select kind, approval_id, detail from public.control_events where document_id = $1`, [r.invoice_id])).rows[0];
    expect(ev).toMatchObject({ kind: "backdated", approval_id: null, detail: { accepted: "owner", flags: ["too_old"] } });
  });

  it("made by a cashier: still needs a manager's OK", async () => {
    const e = await expectHint(offline({ device: "C1", seq: 1, date: twoDaysAgo, meta: meta(), actor: cashier }), "backdated_needs_ok");
    expect(e.message).toMatch(/older than 24 hours/);
  });

  it("made by a manager: still needs the OK (only the owner is exempt)", async () => {
    const manager = await createUser(db, "biswajit@freshmart.test", "Biswajit");
    await addMember(db, biz, manager, "manager");
    await expectHint(offline({ device: "C1", seq: 2, date: twoDaysAgo, meta: meta(), actor: manager }), "backdated_needs_ok");
  });
});

describe("a day that has been closed", () => {
  beforeAll(async () => {
    const day = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: yesterday });
    await rpc(owner, "close_day_counted", {
      p_outlet_id: biz.outletId, p_date: yesterday,
      p: JSON.stringify({ counted_cash_paise: Math.max(0, Number(day.drawer.expected_paise)), variance_reason: "test" }),
    });
  });

  const stuck = randomUUID();
  const made = { made_at: ist(yesterday, "23:59"), last_sync_at: ist(yesterday, "23:00") };

  it("never puts the owner's bill into the closed day", async () => {
    await expectHint(offline({ device: "O2", seq: 1, date: yesterday, meta: { offline: made }, actor: owner, clientUuid: stuck }), "backdated_closed_day");
  });

  it("takes it dated today when the till sends it again as the owner's, with no PIN, and logs the original date", async () => {
    const r = await offline({ device: "O2", seq: 1, date: today, meta: { offline: { ...made, redated_from: yesterday } }, actor: owner, clientUuid: stuck });
    const inv = (await db.query<Row>(
      `select invoice_date::text as d, (select min(received_on)::text from public.sales_payments p where p.invoice_id = i.id) as paid
         from public.sales_invoices i where id = $1`, [r.invoice_id])).rows[0];
    expect(inv.d).toBe(today);
    if (inv.paid) expect(inv.paid).toBe(today); // the money counts in today's drawer, not the closed day
    const ev = (await db.query<Row>(`select kind, approval_id, detail from public.control_events where document_id = $1`, [r.invoice_id])).rows[0];
    expect(ev).toMatchObject({ kind: "backdated", approval_id: null, detail: { accepted: "owner", redated_from: yesterday } });
  });

  it("a cashier's bill for the closed day still needs a manager's OK to be dated today", async () => {
    const m = { offline: { made_at: ist(yesterday, "22:00"), last_sync_at: ist(yesterday, "21:00"), redated_from: yesterday } };
    await expectHint(offline({ device: "C1", seq: 3, date: today, meta: m, actor: cashier, clientUuid: randomUUID() }), "backdated_needs_ok");
  });
});
