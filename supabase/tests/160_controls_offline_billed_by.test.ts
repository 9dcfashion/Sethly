/**
 * Wave 3 controls (item 3): a late offline bill is attributed to the person who MADE it on the
 * till (meta.offline.billed_by), not to whoever is signed in when it syncs. The owner's own
 * bill is still accepted on its own; a cashier's bill synced on the owner's login is not, until
 * the owner accepts it (one tap: meta.offline.accepted_by) or a manager approves it.
 * Migration 20261223050100_controls_w3_offline_billed_by.sql.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, manager: string, vicky: string, pinky: string, outsider: string;
let biz: TestBusiness;
let fy: string, today: string, yesterday: string, twoDaysAgo: string;
let device: string;
let seq = 0;

const HASH = "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef";
const ist = (date: string, time: string) => `${date}T${time}:00+05:30`;

async function expectHint(promise: Promise<unknown>, hint: string): Promise<Error & { hint?: string }> {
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

/** A bill made on the tablet two days ago by `billedBy`, synced now on `syncedBy`'s login. */
function lateBill(o: { syncedBy: string; offline: Record<string, unknown>; date?: string; clientUuid?: string; meta?: Record<string, unknown> }) {
  seq += 1;
  const date = o.date ?? twoDaysAgo;
  const p = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ unitPricePaise: 640_00, gstRate: 5, description: `Bakery items ${seq}`, hsnCode: "190590" }],
    source: "pos_offline",
    deviceId: device,
    invoiceNumber: `T2/${fy}/${String(seq).padStart(5, "0")}`,
    invoiceDate: date,
    clientUuid: o.clientUuid,
  });
  const meta = { ...(o.meta ?? {}), offline: { made_at: ist(date, "15:30"), last_sync_at: ist(date, "15:00"), device_id: device, ...o.offline } };
  return asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: o.syncedBy, p: JSON.stringify({ ...p, meta }) }));
}

const eventOf = async (invoiceId: string) =>
  (await db.query<Row>(`select kind, user_id, detail from public.control_events where document_id = $1 and kind = 'backdated'`, [invoiceId])).rows[0];

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "kapoor@hotoven.test", "Mrs Kapoor");
  manager = await createUser(db, "sethi@hotoven.test", "Mr Sethi");
  vicky = await createUser(db, "vicky@hotoven.test", "Vicky");
  pinky = await createUser(db, "pinky@hotoven.test", "Pinky");
  outsider = await createUser(db, "outsider@elsewhere.test", "Outsider");
  biz = await createBusiness(db, owner, { name: "Hot Oven Bakery" });
  await createBusiness(db, outsider, { name: "Elsewhere", prefix: "E" });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, vicky, "cashier");
  await addMember(db, biz, pinky, "cashier");
  await asService(db, (s) => s.rpc("set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: manager, p_pin_hash: HASH }));
  const r = (await db.query<Row>(
    `select public.financial_year(public.ist_today()) as fy, public.ist_today()::text as t, (public.ist_today() - 1)::text as y, (public.ist_today() - 2)::text as y2`,
  )).rows[0];
  fy = r.fy;
  today = r.t;
  yesterday = r.y;
  twoDaysAgo = r.y2;
  device = await asUser(db, owner, (s) => s.rpc<string>("register_pos_device", {
    p_outlet_id: biz.outletId, p_name: "T2", p_prefix: "T2", p_device_key_hash: "t2".repeat(32),
  }));
});

describe("the owner's own late bill", () => {
  it("is accepted on its date when she made it and she syncs it", async () => {
    const r = await lateBill({ syncedBy: owner, offline: { billed_by: owner } });
    const ev = await eventOf(r.invoice_id);
    expect(ev).toMatchObject({ user_id: owner, detail: { accepted: "own_ok", billed_by: owner, billed_by_name: "Mrs Kapoor", synced_by_name: "Mrs Kapoor", device_id: device } });
  });

  it("from a till that does not say who billed it (the app before wave 3) keeps the old rule", async () => {
    const r = await lateBill({ syncedBy: owner, offline: {} });
    const ev = await eventOf(r.invoice_id);
    expect(ev.detail.accepted).toBe("own_ok");
    expect(ev.detail.billed_by).toBeUndefined();
  });
});

describe("Vicky's late bill synced while the owner is signed in on the tablet", () => {
  const stuck = randomUUID();

  it("is NOT accepted as the owner's own: it waits for the manager, saying who billed it", async () => {
    const e = await expectHint(lateBill({ syncedBy: owner, offline: { billed_by: vicky }, clientUuid: stuck }), "backdated_needs_ok");
    expect(e.message).toContain("Billed offline by Vicky, not by you");
    expect((await db.query(`select 1 from public.sales_invoices where client_uuid = $1`, [stuck])).rows).toHaveLength(0);
  });

  it("the owner accepts it in one tap: posted on its date, logged as Vicky's bill accepted by the owner", async () => {
    const r = await lateBill({ syncedBy: owner, offline: { billed_by: vicky, accepted_by: owner }, clientUuid: stuck });
    const inv = (await db.query<Row>(`select invoice_date::text as d, created_by, meta from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    // created_by is who was signed in at sync, never the till's claim; the maker stays in meta.
    expect(inv).toMatchObject({ d: twoDaysAgo, created_by: owner });
    expect(inv.meta.offline).toMatchObject({ billed_by: vicky, device_id: device });
    const ev = await eventOf(r.invoice_id);
    expect(ev).toMatchObject({
      user_id: vicky,
      detail: { accepted: "manager_ok", approved_by: "Mrs Kapoor", billed_by: vicky, billed_by_name: "Vicky", synced_by: owner, synced_by_name: "Mrs Kapoor" },
    });
  });

  it("a one-tap accept claimed for someone else, or by a cashier, does not work", async () => {
    // accepted_by must be the person syncing.
    await expectHint(lateBill({ syncedBy: owner, offline: { billed_by: vicky, accepted_by: manager } }), "backdated_needs_ok");
    // Pinky syncs Vicky's bill and claims to accept it herself: a cashier cannot accept back-dated bills.
    await expectHint(lateBill({ syncedBy: pinky, offline: { billed_by: vicky, accepted_by: pinky } }), "backdated_needs_ok");
    // Vicky cannot pass her bill off as the owner's.
    await expectHint(lateBill({ syncedBy: vicky, offline: { billed_by: owner } }), "backdated_needs_ok");
  });

  it("someone who is not on the staff list counts as someone else", async () => {
    await expectHint(lateBill({ syncedBy: owner, offline: { billed_by: outsider } }), "backdated_needs_ok");
    const r = await lateBill({ syncedBy: owner, offline: { billed_by: outsider, accepted_by: owner } });
    const ev = await eventOf(r.invoice_id);
    expect(ev).toMatchObject({ user_id: owner, detail: { accepted: "manager_ok", billed_by: null, billed_by_name: "someone not on the staff list" } });
  });

  it("with the manager's approval (PIN on the tablet) it goes through, naming both people", async () => {
    const cart = randomUUID();
    const granted = await asService(db, (s) => s.rpc<Row>("grant_manager_approval", {
      p_actor: owner,
      p: JSON.stringify({ business_id: biz.id, outlet_id: biz.outletId, approver_id: manager, kind: "backdated_bill", document_type: "cart", document_ref: cart }),
      p_pin_ok: true,
    }));
    expect(granted.ok).toBe(true);
    const r = await lateBill({ syncedBy: owner, offline: { billed_by: vicky }, clientUuid: cart, meta: { backdate_approval_id: granted.approval_id } });
    const ev = await eventOf(r.invoice_id);
    expect(ev).toMatchObject({ user_id: vicky, detail: { accepted: "approved", approved_by: "Mr Sethi", billed_by_name: "Vicky", synced_by_name: "Mrs Kapoor" } });
  });
});

describe("a manager's own bill and a closed day", () => {
  it("the manager's own late bill is his own OK; synced on the owner's login it is not", async () => {
    // Sethi has approvals.grant + day.close (manager role).
    const own = await lateBill({ syncedBy: manager, offline: { billed_by: manager } });
    expect((await eventOf(own.invoice_id)).detail.accepted).toBe("own_ok");
    await expectHint(lateBill({ syncedBy: owner, offline: { billed_by: manager } }), "backdated_needs_ok");
  });

  it("a closed day is never written into; dated today it still needs the OK unless the owner accepts it", async () => {
    const day = await asUser(db, owner, (s) => s.rpc<Row>("cash_drawer_day", { p_outlet_id: biz.outletId, p_date: yesterday }));
    await asUser(db, owner, (s) => s.rpc("close_day_counted", {
      p_outlet_id: biz.outletId, p_date: yesterday,
      p: JSON.stringify({ counted_cash_paise: Math.max(0, Number(day.drawer.expected_paise)), variance_reason: "test" }),
    }));
    const stuck = randomUUID();
    const offline = { billed_by: vicky, made_at: ist(yesterday, "23:50"), last_sync_at: ist(yesterday, "23:00") };
    await expectHint(lateBill({ syncedBy: owner, offline, date: yesterday, clientUuid: stuck }), "backdated_closed_day");
    const e = await expectHint(lateBill({ syncedBy: owner, offline: { ...offline, redated_from: yesterday }, date: today, clientUuid: stuck }), "backdated_needs_ok");
    expect(e.message).toContain("billed offline by Vicky");
    const r = await lateBill({ syncedBy: owner, offline: { ...offline, redated_from: yesterday, accepted_by: owner }, date: today, clientUuid: stuck });
    const ev = await eventOf(r.invoice_id);
    expect(ev.detail).toMatchObject({ accepted: "manager_ok", redated_from: yesterday, billed_by_name: "Vicky" });
  });
});
