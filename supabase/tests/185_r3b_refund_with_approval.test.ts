import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, expectError, type Db, type TestBusiness } from "./harness";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

// Run 3 · D04 (20261224020000): the cashier settling the booking gives the advance left over back
// on the same screen with the manager's PIN (refund_advance_approved). Nothing old is re-created.
let db: Db;
let owner: string, manager: string, cashier: string, waiter: string, outsider: string;
let biz: TestBusiness;
let booking: { id: string; voucher_number: string | null };
const HASH = "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef";

const rpc = <T = any>(user: string, fn: string, args: Record<string, unknown>) => asUser(db, user, (s) => s.rpc<T>(fn, args));
const available = async (id: string) => Number((await db.query<{ a: string }>(`select public.advance_available($1) as a`, [id])).rows[0].a);

async function expectHint(promise: Promise<unknown>, hint: string) {
  let error: (Error & { hint?: string }) | null = null;
  try {
    await promise;
  } catch (e) {
    error = e as Error & { hint?: string };
  }
  if (!error) throw new Error(`Expected an error with hint "${hint}"`);
  expect(error.hint, error.message).toBe(hint);
}

async function grant(actor: string, approver: string, kind: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await asService(db, (s) =>
    s.rpc<Row>("grant_manager_approval", {
      p_actor: actor,
      p: JSON.stringify({ business_id: biz.id, outlet_id: biz.outletId, approver_id: approver, kind, ...extra }),
      p_pin_ok: true,
    }),
  );
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.approval_id as string;
}

const refund = (user: string, p: Record<string, unknown>) => rpc<Row>(user, "refund_advance_approved", { p_order_id: booking.id, p: JSON.stringify(p) });

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@greenleaf.in", "Owner");
  manager = await createUser(db, "manoj@greenleaf.in", "Manoj");
  cashier = await createUser(db, "pooja@greenleaf.in", "Pooja");
  waiter = await createUser(db, "ravi@greenleaf.in", "Ravi");
  outsider = await createUser(db, "x@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "Green Leaf", prefix: "R" });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, waiter, "cashier");
  await asService(db, (s) => s.rpc("set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: manager, p_pin_hash: HASH }));
  booking = await rpc(cashier, "save_advance_order_v2", {
    p: JSON.stringify({
      client_uuid: randomUUID(),
      outlet_id: biz.outletId,
      kind: "booking",
      supply_kind: "service",
      service_gst_rate: 5,
      customer: { name: "Harish Jain", phone: "+919826044556" },
      due_at: new Date(Date.now() + 86400_000).toISOString(),
      party_size: 40,
      estimate_paise: 25200_00,
      items: [{ description: "Party buffet", quantity: "40", unit_code: "PCS", unit_price_paise: 630_00, gst_rate: 5, hsn_code: "996331" }],
      advance: { amount_paise: 10500_00, mode: "upi", client_uuid: randomUUID() },
    }),
  });
}, 600_000);

describe("D04: the cashier gives the advance back with the manager's PIN", () => {
  it("without an approval, or with a wrong / small / foreign one, nothing is refunded", async () => {
    await expectError(rpc(cashier, "refund_advance", { p_order_id: booking.id, p: JSON.stringify({ amount_paise: 1050_00, mode: "cash", client_uuid: randomUUID() }) }), /Not allowed/);
    await expectHint(refund(cashier, { amount_paise: 1050_00, mode: "cash", client_uuid: randomUUID() }), "approval_invalid");
    const small = await grant(cashier, manager, "payment_mode", { amount_paise: 1000_00, reason: "refund" });
    await expectHint(refund(cashier, { amount_paise: 1050_00, mode: "cash", client_uuid: randomUUID(), approval_id: small }), "approval_invalid");
    const wrongKind = await grant(cashier, manager, "other", { amount_paise: 1050_00, reason: "charge" });
    await expectHint(refund(cashier, { amount_paise: 1050_00, mode: "cash", client_uuid: randomUUID(), approval_id: wrongKind }), "approval_invalid");
    // Asked by another cashier: not Pooja's approval.
    const ravis = await grant(waiter, manager, "payment_mode", { amount_paise: 1050_00, reason: "refund" });
    await expectHint(refund(cashier, { amount_paise: 1050_00, mode: "cash", client_uuid: randomUUID(), approval_id: ravis }), "approval_invalid");
    await expectError(rpc(outsider, "refund_advance_approved", { p_order_id: booking.id, p: JSON.stringify({ amount_paise: 1050_00, mode: "cash", client_uuid: randomUUID(), approval_id: ravis }) }), /Not allowed/);
    expect(await available(booking.id)).toBe(10500_00);
  });

  it("UPI failed, cash with Manoj's PIN: the failure is recorded, one refund voucher, the approval used once", async () => {
    const ok = await grant(cashier, manager, "payment_mode", { amount_paise: 1050_00, reason: "UPI refund failed" });
    await expectHint(refund(cashier, { amount_paise: 1050_00, mode: "upi", client_uuid: randomUUID(), approval_id: ok, failed: { mode: "upi", reason: "closed" } }), "invalid");
    const client = randomUUID();
    const out = await refund(cashier, { amount_paise: 1050_00, mode: "cash", client_uuid: client, approval_id: ok, failed: { mode: "upi", reason: "Beneficiary account closed" } });
    expect(out.vouchers).toHaveLength(1);
    const v = (await db.query<Row>(`select * from public.advance_vouchers where id = $1`, [out.vouchers[0].id])).rows[0];
    expect(v).toMatchObject({ kind: "refund", mode: "cash", amount_paise: 105000, taxable_paise: 100000, cgst_paise: 2500, sgst_paise: 2500, customer_name: "Harish Jain" });
    expect(v.note).toContain("UPI refund failed (Beneficiary account closed)");
    expect(await available(booking.id)).toBe(9450_00);
    const attempt = (await db.query<Row>(`select mode, resolved_mode, approved_by, created_by from public.advance_refund_attempts where order_id = $1`, [booking.id])).rows;
    expect(attempt).toEqual([{ mode: "upi", resolved_mode: "cash", approved_by: manager, created_by: cashier }]);
    expect((await db.query<Row>(`select used_at from public.manager_approvals where id = $1`, [ok])).rows[0].used_at).not.toBeNull();
    const log = (await db.query<Row>(`select summary from public.advance_order_changes where order_id = $1 order by created_at`, [booking.id])).rows.map((r) => r.summary).join(" | ");
    expect(log).toContain("Refund of ₹1,050.00 by upi failed");
    expect(log).toContain("Refunded ₹1,050.00 by cash after the UPI refund failed, approved by Manoj");
    // A retry (same request id) returns the same voucher and uses nothing again.
    const again = await refund(cashier, { amount_paise: 1050_00, mode: "cash", client_uuid: client, approval_id: ok });
    expect(again).toMatchObject({ duplicate: true });
    expect(again.vouchers.map((x: Row) => x.id)).toEqual(out.vouchers.map((x: Row) => x.id));
    // The used approval cannot pay out a second refund.
    await expectHint(refund(cashier, { amount_paise: 1050_00, mode: "cash", client_uuid: randomUUID(), approval_id: ok }), "approval_used");
    expect(await available(booking.id)).toBe(9450_00);
  });

  it("an approval from someone who may not refund is refused", async () => {
    // A custom "Supervisor" role: may approve with a PIN, may not refund.
    const role = (await db.query<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Supervisor') returning id`, [biz.id])).rows[0].id;
    await db.query(`insert into public.role_permissions (role_id, permission) values ($1, 'approvals.grant'), ($1, 'sales.create')`, [role]);
    const sup = await createUser(db, "sup@greenleaf.in", "Sup");
    await addMember(db, biz, sup, role);
    await asService(db, (s) => s.rpc("set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: sup, p_pin_hash: HASH }));
    const id = await grant(cashier, sup, "payment_mode", { amount_paise: 500_00, reason: "refund" });
    await expectHint(refund(cashier, { amount_paise: 500_00, mode: "cash", client_uuid: randomUUID(), approval_id: id }), "approval_invalid");
    expect((await db.query<Row>(`select used_at from public.manager_approvals where id = $1`, [id])).rows[0].used_at).toBeNull();
    expect(await available(booking.id)).toBe(9450_00);
  });
});
