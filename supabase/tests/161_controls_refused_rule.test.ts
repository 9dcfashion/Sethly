/**
 * Wave 3 controls · D23: what counts as a refused attempt, and the owner's alert.
 *   counts:  the owner says no · a wrong PIN · a phone request that runs out (10 minutes) ·
 *            backing out of the prompt for a sensitive action (cancel / void, reprint, payment
 *            mode, dish or order after KOT, refund / return, edit)
 *   ignored: backing out of a discount request (or another non-sensitive prompt)
 * Two in 10 minutes alert the owner with who, what and when.
 * Migration 20261223050000_controls_w3_refused.sql.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, type Db, type TestBusiness } from "./harness";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let kapoor: string, sethi: string, vicky: string, pinky: string, raju: string;
let biz: TestBusiness;

const HASH = "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef";
const BILL = randomUUID();

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
const backOut = (user: string, action: string, extra: Record<string, unknown> = {}) =>
  rpc<string | null>(user, "log_control_event", {
    p: JSON.stringify({ outlet_id: biz.outletId, action, document_type: "bill", document_id: BILL, document_label: "A/2627/00002", detail: { why: "backed_out" }, ...extra }),
  });
const eventsOf = async (user: string, kind: string) =>
  (await db.query<Row>(`select action, detail, document_label, created_at from public.control_events where user_id = $1 and kind = $2 order by created_at`, [user, kind])).rows;

beforeAll(async () => {
  db = await createDb();
  kapoor = await createUser(db, "kapoor@hotoven.test", "Mrs Kapoor");
  sethi = await createUser(db, "sethi@hotoven.test", "Mr Sethi");
  vicky = await createUser(db, "vicky@hotoven.test", "Vicky");
  pinky = await createUser(db, "pinky@hotoven.test", "Pinky");
  raju = await createUser(db, "raju@hotoven.test", "Raju");
  biz = await createBusiness(db, kapoor, { name: "Hot Oven Bakery" });
  await addMember(db, biz, sethi, "manager");
  await addMember(db, biz, vicky, "cashier");
  await addMember(db, biz, pinky, "cashier");
  await addMember(db, biz, raju, "cashier");
  await db.query(`update public.businesses set phone = '9811122233' where id = $1`, [biz.id]);
  for (const u of [kapoor, sethi]) {
    await asService(db, (s) => s.rpc("set_staff_pin", { p_actor: kapoor, p_business_id: biz.id, p_user_id: u, p_pin_hash: HASH }));
  }
});

describe("15:31–15:34 Pinky's reprint, void, edit and refund", () => {
  it("backing out of a discount request is not a refused attempt", async () => {
    expect(await backOut(pinky, "discount")).toBeNull();
    expect(await backOut(pinky, "comp_item")).toBeNull();
    expect(await eventsOf(pinky, "refused")).toHaveLength(0);
  });

  it("backing out of cancelling (voiding) the paid bill is one; the owner is not alerted yet", async () => {
    expect(await backOut(pinky, "cancel_bill")).toBeTruthy();
    expect(await eventsOf(pinky, "refused")).toHaveLength(1);
    expect(await eventsOf(pinky, "alert")).toHaveLength(0);
  });

  it("the second (editing the bill) alerts the owner with who, what and when; the third (a refund) is logged too", async () => {
    await backOut(pinky, "edit");
    const alerts = await eventsOf(pinky, "alert");
    expect(alerts).toHaveLength(1);
    const d = alerts[0].detail;
    expect(d).toMatchObject({ count: 2, name: "Pinky" });
    expect((d.attempts as Row[]).map((a) => a.action)).toEqual(["cancel_bill", "edit"]);
    expect(d.attempts[0].words).toBe("cancelling a bill (A/2627/00002), backed out");
    expect(d.summary).toMatch(/^\d{1,2}:\d{2} [ap]m cancelling a bill \(A\/2627\/00002\), backed out; \d{1,2}:\d{2} [ap]m editing a paid bill/);
    const job = (await db.query<Row>(`select payload from public.notification_jobs where business_id = $1 and payload ->> 'kind' = 'control_alert'`, [biz.id])).rows;
    expect(job).toHaveLength(1);
    expect(job[0].payload.text).toContain("Pinky was refused 2 times in the last 10 minutes:");
    expect(job[0].payload.text).toContain("editing a paid bill");
    // The refund: logged, and the owner is told only once in 10 minutes.
    await backOut(pinky, "refund");
    expect(await eventsOf(pinky, "refused")).toHaveLength(3);
    expect(await eventsOf(pinky, "alert")).toHaveLength(1);
  });

  it("the day's exceptions show 3 refused actions by Pinky", async () => {
    const day = await rpc<Row>(kapoor, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    expect(Number(day.exceptions.refused.count)).toBe(3);
    expect(day.exceptions.refused.by_person).toEqual([{ name: "Pinky", count: 3 }]);
  });
});

describe("a request to the owner's phone", () => {
  it("waits 10 minutes", async () => {
    const r = await rpc<Row>(vicky, "request_remote_approval", {
      p: JSON.stringify({ outlet_id: biz.outletId, kind: "discount", percent: 15, document_type: "cart", document_ref: randomUUID(), summary: "15% off" }),
    });
    const row = (await db.query<Row>(`select extract(epoch from expires_at - created_at)::int as secs from public.approval_requests where id = $1`, [r.request_id])).rows[0];
    expect(row.secs).toBe(600);
    await rpc(vicky, "cancel_approval_request", { p_request_id: r.request_id });
    // Withdrawn by the cashier: the server logs nothing (the till logs a back-out only for a sensitive action).
    expect(await eventsOf(vicky, "refused")).toHaveLength(0);
  });

  it("that runs out unanswered is a refused attempt, logged once (by the cashier's screen or the owner's bell)", async () => {
    const r = await rpc<Row>(vicky, "request_remote_approval", {
      p: JSON.stringify({ outlet_id: biz.outletId, kind: "reprint", document_type: "bill", document_id: null, document_label: "A/2627/00009", summary: "Reprint" }),
    });
    await db.query(`update public.approval_requests set expires_at = now() - interval '1 minute' where id = $1`, [r.request_id]);
    expect((await rpc<Row>(vicky, "approval_request_status", { p_request_id: r.request_id })).status).toBe("expired");
    expect((await rpc<Row>(vicky, "approval_request_status", { p_request_id: r.request_id })).status).toBe("expired");
    await rpc(kapoor, "approvals_heartbeat", { p_business_id: biz.id, p_device_key: "kapoor-phone-key" });
    const refused = await eventsOf(vicky, "refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ action: "reprint", document_label: "A/2627/00009", detail: { why: "expired", request_id: r.request_id } });

    // Nobody polls this one: the bell logs it.
    const quiet = await rpc<Row>(vicky, "request_remote_approval", {
      p: JSON.stringify({ outlet_id: biz.outletId, kind: "cancel_bill", summary: "Cancel A/2627/00010", document_label: "A/2627/00010" }),
    });
    await db.query(`update public.approval_requests set expires_at = now() - interval '1 minute' where id = $1`, [quiet.request_id]);
    await rpc(sethi, "approvals_heartbeat", { p_business_id: biz.id, p_device_key: "sethi-tablet-key" });
    expect(await eventsOf(vicky, "refused")).toHaveLength(2);
    // Two in 10 minutes: the owner is alerted.
    const alert = (await eventsOf(vicky, "alert"))[0];
    expect(alert.detail.summary).toContain("a reprint (A/2627/00009), no answer in 10 minutes");
  });

  it("the owner saying no counts as a refused attempt: a no, then a wrong PIN, alert the owner", async () => {
    const r = await rpc<Row>(raju, "request_remote_approval", {
      p: JSON.stringify({ outlet_id: biz.outletId, kind: "discount", percent: 25, document_type: "cart", document_ref: randomUUID(), summary: "25% off" }),
    });
    await rpc(kapoor, "decide_approval_request", { p_request_id: r.request_id, p_approve: false, p: JSON.stringify({ note: "Not today" }) });
    expect(await eventsOf(raju, "alert")).toHaveLength(0);
    const wrong = await asService(db, (s) => s.rpc<Row>("grant_manager_approval", {
      p_actor: raju, p: JSON.stringify({ business_id: biz.id, outlet_id: biz.outletId, approver_id: sethi, kind: "cancel_bill" }), p_pin_ok: false,
    }));
    expect(wrong.error).toBe("wrong_pin");
    const alert = (await eventsOf(raju, "alert"))[0];
    expect(alert.detail.count).toBe(2);
    expect((alert.detail.attempts as Row[]).map((a) => a.words)).toEqual(["a discount over the limit, the owner said no", "a wrong PIN"]);

    const day = await rpc<Row>(kapoor, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    const people = Object.fromEntries((day.exceptions.refused.by_person as Row[]).map((p) => [p.name, p.count]));
    expect(people).toEqual({ Pinky: 3, Vicky: 2, Raju: 2 });
    expect(day.exceptions.events.denied).toBe(1);
  });
});
