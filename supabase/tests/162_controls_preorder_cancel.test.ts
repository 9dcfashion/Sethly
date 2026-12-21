/**
 * Wave 3 controls · D23 16:05: a message cake already at the decorating table is cancelled.
 * A cashier needs the manager's approval (logged); the owner's exceptions show the cancellation
 * after the order was sent, with who approved it. An order not started cancels as before.
 * Migration 20261223050200_controls_w3_preorder_cancel.sql.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, expectError, type Db, type TestBusiness } from "./harness";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let kapoor: string, sethi: string, pinky: string, outsider: string;
let biz: TestBusiness;

const HASH = "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef";
const later = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString();

async function hint(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (e) {
    return (e as { hint?: string }).hint;
  }
  throw new Error("Expected an error");
}

async function messageCake(status: "pending" | "in_production") {
  const r = await asUser(db, pinky, (s) => s.rpc<Row>("save_advance_order", {
    p: JSON.stringify({
      client_uuid: randomUUID(), outlet_id: biz.outletId, kind: "preorder", supply_kind: "goods",
      customer: { name: "Mr Bhalla", phone: "+919811100000" }, due_at: later(), fulfilment: "pickup", estimate_paise: 1100_00,
      items: [{ description: "Message cake 1 kg", quantity: "1", unit_code: "PCS", unit_price_paise: 1100_00, gst_rate: 5, note: "Happy birthday Riya" }],
      advance: null,
    }),
  }));
  if (status === "in_production") {
    await asUser(db, pinky, (s) => s.rpc("set_advance_order_status", { p_order_id: r.id, p_status: "in_production" }));
  }
  return r.id as string;
}

const cancel = (user: string, orderId: string, approvalId: string | null = null) =>
  asUser(db, user, (s) => s.rpc<Row>("cancel_advance_order_controlled", {
    p_order_id: orderId, p: JSON.stringify({ reason: "Customer called it off", client_uuid: randomUUID(), refund_paise: 0 }), p_approval_id: approvalId,
  }));

beforeAll(async () => {
  db = await createDb();
  kapoor = await createUser(db, "kapoor@hotoven.test", "Mrs Kapoor");
  sethi = await createUser(db, "sethi@hotoven.test", "Mr Sethi");
  pinky = await createUser(db, "pinky@hotoven.test", "Pinky");
  outsider = await createUser(db, "outsider@elsewhere.test", "Outsider");
  biz = await createBusiness(db, kapoor, { name: "Hot Oven Bakery" });
  await createBusiness(db, outsider, { name: "Elsewhere", prefix: "E" });
  await addMember(db, biz, sethi, "manager");
  await addMember(db, biz, pinky, "cashier");
  await asService(db, (s) => s.rpc("set_staff_pin", { p_actor: kapoor, p_business_id: biz.id, p_user_id: sethi, p_pin_hash: HASH }));
});

describe("16:05 the message cake at the decorating table is cancelled", () => {
  let orderId: string;

  beforeAll(async () => {
    orderId = await messageCake("in_production");
  });

  it("Pinky cannot cancel it alone", async () => {
    expect(await hint(cancel(pinky, orderId))).toBe("approval_required");
    const o = (await db.query<Row>(`select status from public.advance_orders where id = $1`, [orderId])).rows[0];
    expect(o.status).toBe("in_production");
    await expectError(cancel(outsider, orderId), /Not allowed/);
  });

  it("with Sethi's PIN it is cancelled, logged with his approval, and listed in the owner's exceptions", async () => {
    const granted = await asService(db, (s) => s.rpc<Row>("grant_manager_approval", {
      p_actor: pinky,
      p: JSON.stringify({ business_id: biz.id, outlet_id: biz.outletId, approver_id: sethi, kind: "cancel_order", document_type: "cart", document_ref: orderId, document_label: "Order #1" }),
      p_pin_ok: true,
    }));
    // An approval for another order does not fit.
    const other = await messageCake("in_production");
    expect(await hint(cancel(pinky, other, granted.approval_id))).toBe("approval_invalid");

    const r = await cancel(pinky, orderId, granted.approval_id);
    expect(r).toMatchObject({ started: true, approved_by: "Mr Sethi" });
    expect((await db.query<Row>(`select status, cancelled_by from public.advance_orders where id = $1`, [orderId])).rows[0]).toMatchObject({ status: "cancelled", cancelled_by: pinky });
    const ev = (await db.query<Row>(`select kind, user_id, approval_id, document_label, detail from public.control_events where document_id = $1`, [orderId])).rows[0];
    expect(ev).toMatchObject({
      kind: "order_cancelled", user_id: pinky, approval_id: granted.approval_id, document_label: "Order #1",
      detail: { status_before: "in_production", approved_by: "Mr Sethi", approved_via: "pin", items: "1 PCS Message cake 1 kg (Happy birthday Riya)" },
    });
    const log = (await db.query<Row>(`select summary from public.advance_order_changes where order_id = $1 and summary like 'Cancelled%' order by summary`, [orderId])).rows;
    expect(log.map((l) => l.summary)).toEqual(["Cancelled after it went for making, approved by Mr Sethi", "Cancelled: Customer called it off"]);

    const day = await asUser(db, kapoor, (s) => s.rpc<Row>("cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null }));
    expect(day.exceptions.events.orders_cancelled).toBe(1);
    expect((day.exceptions.events.list as Row[]).find((e) => e.kind === "order_cancelled")).toMatchObject({ by_name: "Pinky", document: "Order #1" });
  });

  it("the manager cancels one himself without a PIN (still listed for the owner)", async () => {
    const id = await messageCake("in_production");
    const r = await cancel(sethi, id);
    expect(r.started).toBe(true);
    const ev = (await db.query<Row>(`select detail from public.control_events where document_id = $1`, [id])).rows[0];
    expect(ev.detail).toMatchObject({ approved_by: "Mr Sethi", approved_via: "own" });
  });

  it("an order not started yet cancels as before, with no exception", async () => {
    const id = await messageCake("pending");
    const r = await cancel(pinky, id);
    expect(r.started).toBe(false);
    expect((await db.query(`select 1 from public.control_events where document_id = $1`, [id])).rows).toHaveLength(0);
  });
});
