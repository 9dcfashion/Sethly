/**
 * Re-run fix (group e, D20): Day close → Needs attention stops asking about the offline UPI
 * of a bill that was cancelled (the duplicate of token 58).
 * Migration 20261222050100_attention_skip_cancelled.sql.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createBusiness, createDb, createUser, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string;
let biz: TestBusiness;
let fy: string, today: string;
let device: string;

function offlineUpi(seq: number, rupees: number) {
  const p = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ unitPricePaise: rupees * 100, gstRate: 5, description: `T2 bill ${seq}`, hsnCode: "996331" }],
    source: "pos_offline",
    deviceId: device,
    invoiceNumber: `K2/${fy}/${String(seq).padStart(5, "0")}`,
    invoiceDate: today,
    payments: [{ mode: "upi", amount_paise: rupees * 100 }],
  });
  const meta = { offline: { made_at: new Date(Date.now() - 20 * 60_000).toISOString(), last_sync_at: new Date(Date.now() - 3600_000).toISOString() } };
  return asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify({ ...p, meta }) }));
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "sahil@kettle.test", "Sahil");
  biz = await createBusiness(db, owner, { name: "Kettle & Co." });
  const r = (await db.query<Row>(`select public.financial_year(public.ist_today()) as fy, public.ist_today()::text as t`)).rows[0];
  fy = r.fy;
  today = r.t;
  device = await asUser(db, owner, (s) => s.rpc<string>("register_pos_device", {
    p_outlet_id: biz.outletId, p_name: "T2", p_prefix: "K2", p_device_key_hash: "k2".repeat(32),
  }));
});

describe("offline UPI to verify", () => {
  it("is listed while the bill stands, and leaves the list when the bill is cancelled", async () => {
    const kept = await offlineUpi(1, 340);
    const dup = await offlineUpi(2, 410);
    const before = await asUser(db, owner, (s) => s.rpc<Row>("controls_attention", { p_outlet_id: biz.outletId }));
    expect((before.upi_to_verify as Row[]).map((u) => u.invoice_id).sort()).toEqual([kept.invoice_id, dup.invoice_id].sort());

    await asUser(db, owner, (s) => s.rpc("cancel_sales_invoice", { p_invoice_id: dup.invoice_id, p_reason: "duplicate order, token 58" }));
    const after = await asUser(db, owner, (s) => s.rpc<Row>("controls_attention", { p_outlet_id: biz.outletId }));
    expect((after.upi_to_verify as Row[]).map((u) => u.invoice_id)).toEqual([kept.invoice_id]);
    expect(Number(after.count)).toBe(Number(before.count) - 1);
  });
});
