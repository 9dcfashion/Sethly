/**
 * Wave 2 controls · D23: approval from the owner's phone (with a cap, for some lines only),
 * a borrowed PIN flagged, refused attempts and the owner's alert.
 * Migration 20261221040200_controls_w2_remote_approvals.sql.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let kapoor: string, sethi: string, vicky: string, pinky: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;

const HASH = "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef";
const CART = randomUUID();

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
function service<T = any>(fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asService(db, (s) => s.rpc<T>(fn, args));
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

/** Mr Bhalla's order: 1 cake ₹900, n veg patties ₹30, 2 Coke 2 L ₹100. */
const lines = (patties: number) => [
  { key: "cake", label: "Black forest cake 1 kg", amount_paise: 900_00 },
  { key: "patty", label: `Veg patty × ${patties}`, amount_paise: patties * 30_00 },
  { key: "coke", label: "Coke 2 L × 2", amount_paise: 200_00 },
];

function ask(user: string, extra: Record<string, unknown>) {
  return rpc<Row>(user, "request_remote_approval", {
    p: JSON.stringify({ outlet_id: biz.outletId, document_type: "cart", document_ref: CART, device_key: "vicky-till-t1-key", device_label: "T1", ...extra }),
  });
}

beforeAll(async () => {
  db = await createDb();
  kapoor = await createUser(db, "kapoor@hotoven.test", "Mrs Kapoor");
  sethi = await createUser(db, "sethi@hotoven.test", "Mr Sethi");
  vicky = await createUser(db, "vicky@hotoven.test", "Vicky");
  pinky = await createUser(db, "pinky@hotoven.test", "Pinky");
  outsider = await createUser(db, "outsider@hotoven.test", "Outsider");
  biz = await createBusiness(db, kapoor, { name: "Hot Oven Bakery" });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });
  await addMember(db, biz, sethi, "manager");
  await addMember(db, biz, vicky, "cashier");
  await addMember(db, biz, pinky, "cashier");
  await db.query(`update public.roles set max_discount_percent = 20 where id = $1`, [biz.roles.manager]);
  await db.query(`update public.businesses set phone = '9811122233' where id = $1`, [biz.id]);
  for (const u of [kapoor, sethi]) {
    await service("set_staff_pin", { p_actor: kapoor, p_business_id: biz.id, p_user_id: u, p_pin_hash: HASH });
  }
});

describe("15:10–15:16 the owner approves from her phone", () => {
  let first: string;
  let second: string;
  let approvalId: string;

  it("puts Vicky's request in the approvers' inbox, not in the cashiers'", async () => {
    const r = await ask(vicky, { kind: "discount", percent: 15, amount_paise: 273_00, document_label: "POS bill, ₹1,820.00",
                                 summary: "15% off this bill (₹273.00 before tax, on ₹1,820.00). Your limit is 0%.", lines: lines(24) });
    first = r.request_id;
    expect(r.approvers).toEqual(["Mr Sethi", "Mrs Kapoor"]);
    const inbox = await rpc<Row[]>(kapoor, "pending_approval_requests", { p_business_id: biz.id });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ id: first, requested_by_name: "Vicky", can: true, device_label: "T1" });
    expect(inbox[0].lines).toHaveLength(3);
    expect(await rpc<Row[]>(pinky, "pending_approval_requests", { p_business_id: biz.id })).toEqual([]);
    expect(await rpc<Row[]>(outsider, "pending_approval_requests", { p_business_id: biz.id })).toEqual([]);
    // The bell counts it, and a WhatsApp goes to the business phone (sent only if the template is set up).
    const beat = await rpc<Row>(kapoor, "approvals_heartbeat", { p_business_id: biz.id, p_device_key: "kapoor-phone-key", p_device_label: "Phone" });
    expect(Number(beat.pending)).toBe(1);
    const job = await db.query<Row>(`select payload from public.notification_jobs where business_id = $1 and payload ->> 'kind' = 'approval_request'`, [biz.id]);
    expect(job.rows).toHaveLength(1);
    expect(job.rows[0].payload.meta_template.name_env).toBe("META_WA_APPROVAL_TEMPLATE_NAME");
  });

  it("lets nobody but an approver answer, and never the person who asked", async () => {
    await expectHint(rpc(pinky, "decide_approval_request", { p_request_id: first, p_approve: true, p: JSON.stringify({}) }), "not_allowed");
    await expectError(rpc(outsider, "decide_approval_request", { p_request_id: first, p_approve: true, p: JSON.stringify({}) }), /Not allowed/);
    await expectError(rpc(outsider, "approval_request_status", { p_request_id: first }), /Not allowed/);
    // More than asked is refused.
    await expectHint(rpc(kapoor, "decide_approval_request", { p_request_id: first, p_approve: true, p: JSON.stringify({ percent: 16 }) }), "invalid");
    await expectHint(rpc(kapoor, "decide_approval_request", { p_request_id: first, p_approve: true, p: JSON.stringify({ percent: 10, lines: [] }) }), "invalid");
  });

  it("approves 10% on bakery items only: the cap is ₹162 (cake ₹90 + patties ₹72), Vicky's screen sees it", async () => {
    const d = await rpc<Row>(kapoor, "decide_approval_request", {
      p_request_id: first, p_approve: true, p: JSON.stringify({ percent: 10, lines: ["cake", "patty"] }),
    });
    expect(d).toMatchObject({ ok: true, status: "approved", amount_paise: 162_00 });
    const st = await rpc<Row>(vicky, "approval_request_status", { p_request_id: first });
    expect(st.status).toBe("approved");
    expect(st.approval).toMatchObject({ approver_name: "Mrs Kapoor", amount_paise: 162_00 });
    expect(Number(st.approval.percent)).toBe(10);
    expect((st.approval.lines as Row[]).map((l) => l.key)).toEqual(["cake", "patty"]);
    const a = (await db.query<Row>(`select * from public.manager_approvals where id = $1`, [d.approval_id])).rows[0];
    expect(a).toMatchObject({ via: "remote", requested_by: vicky, approved_by: kapoor, kind: "discount", document_ref: CART, request_id: first });
    // Answered once.
    await expectHint(rpc(sethi, "decide_approval_request", { p_request_id: first, p_approve: false, p: JSON.stringify({}) }), "request_closed");
  });

  it("15:14 twelve more patties: asked again, ₹198 on bakery approved; the bill is ₹1,982 by card and the Coke keeps its price", async () => {
    const r = await ask(vicky, { kind: "discount", percent: 15, amount_paise: 327_00, lines: lines(36) });
    second = r.request_id;
    const d = await rpc<Row>(kapoor, "decide_approval_request", {
      p_request_id: second, p_approve: true, p: JSON.stringify({ percent: 10, lines: ["cake", "patty"] }),
    });
    expect(Number(d.amount_paise)).toBe(198_00);
    approvalId = d.approval_id;

    const order: PayloadLine[] = [
      { unitPricePaise: 900_00, gstRate: 5, description: "Black forest cake 1 kg", hsnCode: "190590", discountPaise: 90_00 },
      { unitPricePaise: 30_00, quantity: 36, gstRate: 5, description: "Veg patty", hsnCode: "190590", discountPaise: 108_00 },
      { unitPricePaise: 100_00, quantity: 2, gstRate: 40, description: "Coke 2 L", hsnCode: "220210" },
    ];
    const p = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines: order, clientUuid: CART });
    const payload = { ...p, payments: [{ mode: "card", amount_paise: p.total_paise }] };
    const bill = await service<Row>("post_sales_invoice_approved", { p_actor: vicky, p: JSON.stringify(payload), p_approval_id: approvalId });
    const inv = (await db.query<Row>(`select total_paise, discount_paise from public.sales_invoices where id = $1`, [bill.invoice_id])).rows[0];
    expect(Number(inv.total_paise)).toBe(1982_00);
    expect(Number(inv.discount_paise)).toBe(198_00);
    const coke = (await db.query<Row>(`select discount_paise from public.sales_invoice_items where invoice_id = $1 and description = 'Coke 2 L'`, [bill.invoice_id])).rows[0];
    expect(Number(coke.discount_paise)).toBe(0);
  });

  it("says no with a reason, and runs out after 10 minutes", async () => {
    const cart2 = randomUUID();
    const r = await rpc<Row>(pinky, "request_remote_approval", {
      p: JSON.stringify({ outlet_id: biz.outletId, kind: "discount", percent: 25, document_type: "cart", document_ref: cart2, summary: "25% off" }),
    });
    // 25% is above the manager's 20%: only the owner can approve it.
    const inbox = await rpc<Row[]>(sethi, "pending_approval_requests", { p_business_id: biz.id });
    expect(inbox.find((x) => x.id === r.request_id)?.can).toBe(false);
    await rpc(kapoor, "decide_approval_request", { p_request_id: r.request_id, p_approve: false, p: JSON.stringify({ note: "Not on a Saturday" }) });
    const st = await rpc<Row>(pinky, "approval_request_status", { p_request_id: r.request_id });
    expect(st).toMatchObject({ status: "denied", decided_by_name: "Mrs Kapoor", decision_note: "Not on a Saturday", approval: null });

    const late = await rpc<Row>(pinky, "request_remote_approval", {
      p: JSON.stringify({ outlet_id: biz.outletId, kind: "reprint", document_type: "cart", document_ref: randomUUID(), summary: "Reprint" }),
    });
    await db.query(`update public.approval_requests set expires_at = now() - interval '1 minute' where id = $1`, [late.request_id]);
    expect((await rpc<Row>(pinky, "approval_request_status", { p_request_id: late.request_id })).status).toBe("expired");
    await expectHint(rpc(kapoor, "decide_approval_request", { p_request_id: late.request_id, p_approve: true, p: JSON.stringify({}) }), "request_expired");
    // Wave 3 (20261223050000): the owner's "no" and a request that ran out are both refused
    // attempts, so Pinky's two in 10 minutes have already alerted the owner.
    const early = await db.query<Row>(`select detail from public.control_events where kind = 'alert' and user_id = $1`, [pinky]);
    expect(early.rows).toHaveLength(1);
    expect(early.rows[0].detail).toMatchObject({ count: 2, name: "Pinky" });
    // A cashier can withdraw her own request, nobody else's.
    const mine = await rpc<Row>(pinky, "request_remote_approval", {
      p: JSON.stringify({ outlet_id: biz.outletId, kind: "cancel_bill", summary: "Cancel" }),
    });
    await expectError(rpc(vicky, "cancel_approval_request", { p_request_id: mine.request_id }), /Not allowed/);
    await rpc(pinky, "cancel_approval_request", { p_request_id: mine.request_id });
    expect((await rpc<Row>(pinky, "approval_request_status", { p_request_id: mine.request_id })).status).toBe("cancelled");
  });

  it("keeps requests and events away from other businesses", async () => {
    const seen = await asUser(db, outsider, (s) => s.query(`select id from public.approval_requests`));
    expect(seen).toEqual([]);
    const events = await asUser(db, outsider, (s) => s.query(`select id from public.control_events`));
    expect(events).toEqual([]);
    const cashierSees = await asUser(db, vicky, (s) => s.query<Row>(`select id, requested_by from public.approval_requests`));
    expect(cashierSees.every((r) => r.requested_by === vicky)).toBe(true);
    await expectError(rpc(outsider, "request_remote_approval", { p: JSON.stringify({ outlet_id: biz.outletId, kind: "other" }) }), /Not allowed/);
    await expectError(rpc(other.ownerId, "approvals_heartbeat", { p_business_id: biz.id, p_device_key: "x".repeat(10) }), /Not allowed/);
  });
});

describe("16:40 Sethi's PIN typed on Vicky's till while he works on the back-office tablet", () => {
  const grant = (actor: string, approver: string, deviceKey: string, extra: Record<string, unknown> = {}) =>
    service<Row>("grant_manager_approval", {
      p_actor: actor,
      p: JSON.stringify({ business_id: biz.id, outlet_id: biz.outletId, approver_id: approver, kind: "discount", percent: 20,
                          amount_paise: 240_00, document_type: "cart", document_ref: randomUUID(), device_key: deviceKey, device_label: "T1", ...extra }),
      p_pin_ok: true,
    });

  it("flags the approval and logs which till and whose bill", async () => {
    await rpc(sethi, "approvals_heartbeat", { p_business_id: biz.id, p_device_key: "backoffice-tab-key", p_device_label: "Back-office tablet" });
    const approvers = await rpc<Row[]>(vicky, "approvers_for", { p_outlet_id: biz.outletId, p_kind: "discount", p_percent: 20 });
    expect(approvers.find((a) => a.user_id === sethi)).toMatchObject({ online: true, can: true });

    const r = await grant(vicky, sethi, "vicky-till-t1-key");
    expect(r.ok).toBe(true);
    expect(r.flags).toEqual(["approver_elsewhere"]);
    const ev = (await db.query<Row>(`select * from public.control_events where kind = 'pin_borrowed' and approval_id = $1`, [r.approval_id])).rows[0];
    expect(ev.user_id).toBe(vicky);
    expect(ev.detail).toMatchObject({ approver: "Mr Sethi", requested_by: "Vicky", typed_on: "T1", approver_on: "Back-office tablet" });
    const a = (await db.query<Row>(`select via, device_label, flags from public.manager_approvals where id = $1`, [r.approval_id])).rows[0];
    expect(a).toMatchObject({ via: "pin", device_label: "T1", flags: ["approver_elsewhere"] });
  });

  it("does not flag a manager who was not on another device, or typed on the device he was using", async () => {
    // Kapoor's phone pinged earlier, but more than 5 minutes ago now.
    await db.query(`update public.staff_presence set last_seen_at = now() - interval '6 minutes' where user_id = $1`, [kapoor]);
    expect((await grant(vicky, kapoor, "vicky-till-t1-key")).flags).toEqual([]);
    expect((await grant(vicky, sethi, "backoffice-tab-key")).flags).toEqual([]);
  });
});

describe("15:31–15:34 Pinky tries what her role cannot do", () => {
  it("records each refusal; the owner was alerted at the second one in 10 minutes, and is told once", async () => {
    const bill = randomUUID();
    await rpc(pinky, "log_control_event", { p: JSON.stringify({ outlet_id: biz.outletId, action: "cancel_bill", document_type: "bill", document_id: bill, document_label: "A/2627/00002" }) });
    await rpc(pinky, "log_control_event", { p: JSON.stringify({ outlet_id: biz.outletId, action: "page", document_label: "Credit note page", detail: { from: "/app/sales/x" } }) });
    expect((await db.query(`select 1 from public.control_events where kind = 'refused' and user_id = $1 and action in ('cancel_bill', 'page')`, [pinky])).rows).toHaveLength(2);
    // (Alerted already by the owner's "no" and the request that ran out, above: see 161 for the alert itself.)
    const alerts = await db.query<Row>(`select detail from public.control_events where kind = 'alert' and user_id = $1`, [pinky]);
    expect(alerts.rows).toHaveLength(1);
    expect(alerts.rows[0].detail).toMatchObject({ count: 2, name: "Pinky" });
    // A wrong PIN counts too, but the owner is told once per 10 minutes.
    const wrong = await service<Row>("grant_manager_approval", {
      p_actor: pinky, p: JSON.stringify({ business_id: biz.id, outlet_id: biz.outletId, approver_id: sethi, kind: "cancel_bill" }), p_pin_ok: false,
    });
    expect(wrong.error).toBe("wrong_pin");
    expect((await db.query(`select 1 from public.control_events where kind = 'alert' and user_id = $1`, [pinky])).rows).toHaveLength(1);
    const jobs = await db.query<Row>(`select payload from public.notification_jobs where business_id = $1 and payload ->> 'kind' = 'control_alert'`, [biz.id]);
    expect(jobs.rows).toHaveLength(1);
    expect(jobs.rows[0].payload.text).toContain("Pinky");
    // The bell shows the alert and the borrowed PIN.
    expect(Number((await rpc<Row>(kapoor, "approvals_heartbeat", { p_business_id: biz.id, p_device_key: "kapoor-phone-key" })).alerts)).toBe(2);
    await expectError(rpc(pinky, "log_control_event", { p: JSON.stringify({ outlet_id: other.outletId, action: "x" }) }), /Not allowed/);
  });

  it("puts all of it in the owner's exceptions for the day", async () => {
    const day = await rpc<Row>(kapoor, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    const x = day.exceptions;
    // The owner's "no", the request that ran out, cancel, the credit note page and the wrong PIN (wave 3 rule).
    expect(Number(x.refused.count)).toBe(5);
    expect(x.refused.by_person).toEqual([{ name: "Pinky", count: 5 }]);
    expect(x.flagged_approvals).toHaveLength(1);
    expect(x.flagged_approvals[0]).toMatchObject({ approved_by_name: "Mr Sethi", requested_by_name: "Vicky", device_label: "T1" });
    expect(Number(x.approvals.remote)).toBe(2);
    expect(x.events).toMatchObject({ alerts: 1, denied: 1 });
    // The owner ticks the alert off; it leaves the bell.
    const alert = (await db.query<Row>(`select id from public.control_events where kind = 'alert'`)).rows[0];
    await expectError(rpc(vicky, "review_control_event", { p_event_id: alert.id }), /Not allowed/);
    await rpc(kapoor, "review_control_event", { p_event_id: alert.id, p_detail: JSON.stringify({ note: "Spoke to Pinky" }) });
    expect(Number((await rpc<Row>(kapoor, "approvals_heartbeat", { p_business_id: biz.id, p_device_key: "kapoor-phone-key" })).alerts)).toBe(1);
    await expectError(db.query(`update public.control_events set action = 'x' where id = $1`, [alert.id]), /cannot be changed/);
  });
});
