import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addMember,
  asService,
  asUser,
  createBusiness,
  createDb,
  createDish,
  createProduct,
  createUser,
  makeRestaurant,
  stockOf,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

// Wave 3 café (20261223040000): a bill punched on the billing screen of a café sends
// its dishes to the kitchen (D20 Kettle & Co.: two tablets K1/K2, token 58 punched twice,
// an outage and a power cut, the duplicate cancelled).

let db: Db;
let owner: string, priya: string, aman: string, cook: string, outsider: string;
let biz: TestBusiness, shop: TestBusiness, other: TestBusiness;
let wrap: string, coffee: string, chai: string, coke: string;
let fy: string, today: string;
const devices: Record<string, string> = {};

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function one(sql: string, params: unknown[] = []): Promise<Row> {
  return (await db.query<Row>(sql, params)).rows[0];
}
async function all(sql: string, params: unknown[] = []): Promise<Row[]> {
  return (await db.query<Row>(sql, params)).rows;
}

const WRAP: PayloadLine = { unitPricePaise: 180_00, gstRate: 5, description: "Paneer wrap", hsnCode: "996331" };
const COFFEE: PayloadLine = { unitPricePaise: 230_00, gstRate: 5, description: "Cold coffee", hsnCode: "996331" };

interface Bill {
  business?: TestBusiness;
  lines: PayloadLine[];
  kot?: Record<string, unknown> | null;
  meta?: Record<string, unknown>;
  device?: string;
  seq?: number;
  actor?: string;
  clientUuid?: string;
  payments?: Array<{ mode: string; amount_paise: number }>;
}

/** A bill as the till posts it: online (outlet series) or from a registered tablet (its own number). */
async function bill(b: Bill): Promise<Row> {
  const business = b.business ?? biz;
  const p: any = buildInvoicePayload({
    businessId: business.id,
    outletId: business.outletId,
    lines: b.lines,
    clientUuid: b.clientUuid,
    payments: b.payments,
    ...(b.device
      ? {
          source: "pos_offline" as const,
          deviceId: devices[b.device],
          invoiceNumber: `${b.device}/${fy}/${String(b.seq).padStart(5, "0")}`,
          invoiceDate: today,
        }
      : {}),
  });
  const meta = { ...(b.meta ?? {}), ...(b.kot === null ? {} : { kot: b.kot ?? { at: new Date().toISOString() } }) };
  if (Object.keys(meta).length > 0) p.meta = meta;
  return asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: b.actor ?? priya, p: JSON.stringify(p) }));
}

async function kitchenOrder(invoiceId: string): Promise<Row | undefined> {
  return one(`select * from public.orders where pos_invoice_id = $1`, [invoiceId]);
}
async function kotOf(orderId: string): Promise<Row> {
  return one(`select * from public.kots where order_id = $1`, [orderId]);
}
async function itemsOf(orderId: string): Promise<Row[]> {
  return all(`select * from public.order_items where order_id = $1 order by created_at, name`, [orderId]);
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "sahil@kettle.test", "Sahil");
  priya = await createUser(db, "priya@kettle.test", "Priya");
  aman = await createUser(db, "aman@kettle.test", "Aman");
  cook = await createUser(db, "cook@kettle.test", "Cook");
  outsider = await createUser(db, "x@other.test", "Other");
  biz = await createBusiness(db, owner, { name: "Kettle & Co.", prefix: "K" });
  shop = await createBusiness(db, owner, { name: "Kettle Shop", prefix: "S" });
  other = await createBusiness(db, outsider, { name: "Other Cafe", prefix: "Q" });
  await makeRestaurant(db, biz, { service_mode: "counter" });
  await makeRestaurant(db, other);
  await addMember(db, biz, priya, "cashier");
  await addMember(db, biz, aman, "cashier");
  await addMember(db, biz, cook, "kitchen");

  wrap = await createDish(db, biz, { name: "Paneer wrap", sale_price_paise: 180_00, track_inventory: true });
  coffee = await createDish(db, biz, { name: "Cold coffee", sale_price_paise: 230_00 });
  chai = await createDish(db, biz, { name: "Masala chai", sale_price_paise: 40_00 });
  coke = await createProduct(db, biz, { name: "Coke 300 ml can", gst_rate: 40, sale_price_paise: 40_00, hsn_code: "22021010", opening: 24 });
  // System stock of the wrap: 4 (the kitchen made 6 more at 11:00 but did not enter them).
  await db.query(`insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 4, 'opening')`, [
    biz.id,
    biz.outletId,
    wrap,
  ]);
  WRAP.productId = wrap;
  COFFEE.productId = coffee;

  const r = await one(`select public.financial_year(public.ist_today()) as fy, public.ist_today()::text as t`);
  fy = r.fy;
  today = r.t;
  for (const prefix of ["K1", "K2"]) {
    devices[prefix] = await rpc<string>(owner, "register_pos_device", {
      p_outlet_id: biz.outletId,
      p_name: prefix === "K1" ? "Counter" : "Pick-up window",
      p_prefix: prefix,
      p_device_key_hash: prefix.toLowerCase().repeat(32),
    });
  }
}, 600_000);

describe("a bill from the billing screen sends its dishes to the kitchen", () => {
  let invoiceId: string;
  let clientUuid: string;

  it("makes one paid counter order with one KOT holding only the menu dishes", async () => {
    clientUuid = randomUUID();
    const posted = await bill({
      lines: [WRAP, { productId: coke, unitPricePaise: 40_00, gstRate: 40, description: "Coke 300 ml can", hsnCode: "22021010" }],
      clientUuid,
    });
    invoiceId = posted.invoice_id;
    const order = await kitchenOrder(invoiceId);
    expect(order).toBeTruthy();
    expect(order!).toMatchObject({ status: "settled", order_type: "takeaway", channel: "counter", outlet_id: biz.outletId, created_by: priya });
    const kot = await kotOf(order!.id);
    expect(kot.bill_number).toBe(posted.invoice_number);
    expect(kot.offline_label).toBeNull();
    expect(kot.duplicate_of).toBeNull();
    const items = await itemsOf(order!.id);
    expect(items.map((i) => [i.name, Number(i.quantity), i.status, i.kot_id])).toEqual([["Paneer wrap", 1, "sent", kot.id]]);
    expect(Number(items[0].unit_price_paise)).toBe(180_00);
  });

  it("takes stock once, through the bill (the kitchen order takes none)", async () => {
    expect(await stockOf(db, wrap, biz.outletId)).toBe(3);
  });

  it("the same bill sent again (a retry) makes no second KOT", async () => {
    const again = await bill({ lines: [WRAP, { productId: coke, unitPricePaise: 40_00, gstRate: 40, description: "Coke", hsnCode: "22021010" }], clientUuid });
    expect(again.duplicate).toBe(true);
    expect((await all(`select id from public.orders where pos_invoice_id = $1`, [invoiceId])).length).toBe(1);
    expect(await stockOf(db, wrap, biz.outletId)).toBe(3);
  });

  it("the kitchen screen's user sees the ticket; another business does not", async () => {
    const seen = await asUser(db, cook, (s) =>
      s.query(`select k.bill_number, i.name from public.kots k join public.order_items i on i.kot_id = k.id where k.order_id = (select id from public.orders where pos_invoice_id = $1)`, [
        invoiceId,
      ]),
    );
    expect(seen).toHaveLength(1);
    const hidden = await asUser(db, outsider, (s) => s.query(`select id from public.orders where pos_invoice_id = $1`, [invoiceId]));
    expect(hidden).toHaveLength(0);
  });

  it("nothing for the kitchen: no meta.kot, only shelf goods, or a shop outlet", async () => {
    const plain = await bill({ lines: [WRAP], kot: null });
    expect(await kitchenOrder(plain.invoice_id)).toBeUndefined();
    const shelf = await bill({ lines: [{ productId: coke, unitPricePaise: 40_00, gstRate: 40, description: "Coke", hsnCode: "22021010" }] });
    expect(await kitchenOrder(shelf.invoice_id)).toBeUndefined();
    const shopItem = await createProduct(db, shop, { name: "Notebook", gst_rate: 18, sale_price_paise: 50_00, opening: 5 });
    const atShop = await bill({ business: shop, actor: owner, lines: [{ productId: shopItem, unitPricePaise: 50_00, gstRate: 18, description: "Notebook" }] });
    expect(await kitchenOrder(atShop.invoice_id)).toBeUndefined();
  });

  it("a KOT that cannot be made never stops the bill", async () => {
    await db.exec(`
      create or replace function public.test_fail_kot() returns trigger language plpgsql as $$
      begin
        if current_setting('test.fail_kot', true) = 'on' then raise exception 'printer on fire'; end if;
        return new;
      end; $$;
      create trigger test_fail_kot before insert on public.kots for each row execute function public.test_fail_kot();`);
    const p: any = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines: [{ ...COFFEE }] });
    p.meta = { kot: { at: new Date().toISOString() } };
    const posted = await asService(db, async (s) => {
      await s.query(`select set_config('test.fail_kot', 'on', true)`);
      return s.rpc<Row>("post_sales_invoice_trade", { p_actor: priya, p: JSON.stringify(p) });
    });
    await db.exec(`drop trigger test_fail_kot on public.kots; drop function public.test_fail_kot();`);
    expect((await one(`select status from public.sales_invoices where id = $1`, [posted.invoice_id])).status).toBe("posted");
    expect(await kitchenOrder(posted.invoice_id)).toBeUndefined();
    const log = await one(`select action, after from public.audit_log where entity_id = $1 and action = 'order.bill_kot_failed'`, [posted.invoice_id]);
    expect(log.after.error).toMatch(/printer on fire/);
  });
});

describe("D20: two tablets offline, then sync", () => {
  const t0 = Date.now() - 40 * 60_000; // 13:05 — the internet is down
  let k1Token58: Row, k2Token58: Row;

  it("an offline bill's KOT is timed when it was punched and labelled with its bill number", async () => {
    const at = new Date(t0).toISOString();
    const posted = await bill({ device: "K1", seq: 1, lines: [WRAP, COFFEE], kot: { at, printed: true }, meta: { offline: { made_at: at } } });
    const order = await kitchenOrder(posted.invoice_id);
    const kot = await kotOf(order!.id);
    expect(posted.invoice_number).toBe(`K1/${fy}/00001`);
    expect(kot.offline_label).toBe(posted.invoice_number);
    expect(kot.bill_number).toBe(posted.invoice_number);
    expect(new Date(kot.created_at).getTime()).toBe(t0);
    expect(new Date(kot.printed_at).getTime()).toBe(t0);
    const items = await itemsOf(order!.id);
    expect(items.every((i) => new Date(i.sent_at).getTime() === t0)).toBe(true);
    expect(order!.offline_ref).toBe(posted.invoice_number);
  });

  it("a time in the future or garbage falls back to the server's clock", async () => {
    const future = await bill({ lines: [{ ...COFFEE }], kot: { at: new Date(Date.now() + 3600_000).toISOString() } });
    const fk = await kotOf((await kitchenOrder(future.invoice_id))!.id);
    expect(new Date(fk.created_at).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    const junk = await bill({ lines: [{ ...COFFEE }], kot: { at: "2026-13-45Tnope" } });
    expect(await kitchenOrder(junk.invoice_id)).toBeTruthy();
  });

  it("token 58 punched on both tablets within 2 minutes: the second KOT says so; the first does not", async () => {
    const at1 = new Date(t0 + 25 * 60_000).toISOString(); // 13:30 on T1, paid cash
    const at2 = new Date(t0 + 26 * 60_000).toISOString(); // 13:31 on T2
    k1Token58 = await bill({ device: "K1", seq: 2, lines: [WRAP, COFFEE], kot: { at: at1 }, meta: { offline: { made_at: at1 } } });
    k2Token58 = await bill({ device: "K2", seq: 1, actor: aman, lines: [WRAP, COFFEE], kot: { at: at2 }, meta: { offline: { made_at: at2 } } });
    const first = await kotOf((await kitchenOrder(k1Token58.invoice_id))!.id);
    const second = await kotOf((await kitchenOrder(k2Token58.invoice_id))!.id);
    expect(first.duplicate_of).toBeNull();
    expect(second.duplicate_of).toBe(first.id);
    // Both orders reach the kitchen screen in the order they were punched.
    const board = await all(
      `select k.bill_number from public.order_items i join public.kots k on k.id = i.kot_id
       where i.outlet_id = $1 and i.status = 'sent' and k.bill_number like 'K_/%' group by k.bill_number, k.created_at order by min(i.sent_at)`,
      [biz.outletId],
    );
    expect(board.map((r) => r.bill_number)).toEqual([`K1/${fy}/00001`, `K1/${fy}/00002`, `K2/${fy}/00001`]);
  });

  it("the same dishes from the same tablet and person (two guests, same order) are not flagged", async () => {
    const at = new Date(t0 + 25.5 * 60_000).toISOString();
    const again = await bill({ device: "K1", seq: 3, lines: [{ ...COFFEE }], kot: { at }, meta: { offline: { made_at: at } } });
    const kot = await kotOf((await kitchenOrder(again.invoice_id))!.id);
    expect(kot.duplicate_of).toBeNull();
  });

  it("Sahil cancels K2's duplicate: its kitchen order is cancelled, the dishes show as cancelled, stock comes back", async () => {
    const before = await stockOf(db, wrap, biz.outletId);
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: k2Token58.invoice_id, p_reason: "duplicate order" });
    const order = await kitchenOrder(k2Token58.invoice_id);
    expect(order!.status).toBe("cancelled");
    expect(order!.cancel_reason).toBe(`Bill ${k2Token58.invoice_number} cancelled (duplicate order)`);
    const items = await itemsOf(order!.id);
    expect(items.map((i) => i.status)).toEqual(["void", "void"]);
    expect(items[0].void_reason).toBe(`Order cancelled: Bill ${k2Token58.invoice_number} cancelled (duplicate order)`);
    expect(await stockOf(db, wrap, biz.outletId)).toBe(before + 1);
    // The bill number stays, cancelled (never deleted).
    expect((await one(`select status from public.sales_invoices where id = $1`, [k2Token58.invoice_id])).status).toBe("cancelled");
    // T1's order is untouched.
    expect((await kitchenOrder(k1Token58.invoice_id))!.status).toBe("settled");
  });

  it("a dish the kitchen already made stays as it was when the bill is cancelled", async () => {
    const posted = await bill({ lines: [{ ...WRAP }] });
    const order = await kitchenOrder(posted.invoice_id);
    await db.query(`update public.order_items set status = 'ready', ready_at = now() where order_id = $1`, [order!.id]);
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: posted.invoice_id, p_reason: "guest left" });
    expect((await itemsOf(order!.id)).map((i) => i.status)).toEqual(["ready"]);
    expect((await kitchenOrder(posted.invoice_id))!.status).toBe("cancelled");
  });
});

describe("Change buyer on a café bill", () => {
  it("moves the kitchen order to the new bill: no second KOT, nothing cancelled in the kitchen", async () => {
    const posted = await bill({ lines: [{ ...COFFEE }], actor: owner });
    const order = await kitchenOrder(posted.invoice_id);
    const r = await rpc<Row>(owner, "reissue_sales_invoice", {
      p_invoice_id: posted.invoice_id,
      p: JSON.stringify({ client_uuid: randomUUID(), reason: "Company bill asked for", buyer: { name: "Infotech Pvt Ltd", gstin: "27AABCN1234F1Z5" } }),
    });
    expect(r.method).toBe("cancel");
    const moved = await kitchenOrder(r.new_invoice_id);
    expect(moved!.id).toBe(order!.id);
    expect(moved!.status).toBe("settled");
    expect((await itemsOf(order!.id)).map((i) => i.status)).toEqual(["sent"]);
    expect(await kitchenOrder(posted.invoice_id)).toBeUndefined();
  });
});

describe("D20: UPI shown on a phone while offline, never received (20261223040100)", () => {
  it("K1-0457 ₹220 'Not received': the sale stands and ₹220 is due on the bill; 'came after all' clears it", async () => {
    const posted = await bill({
      device: "K1",
      seq: 4,
      lines: [{ ...WRAP }, { productId: chai, unitPricePaise: 40_00, gstRate: 5, description: "Masala chai", hsnCode: "996331" }],
      payments: [{ mode: "upi", amount_paise: 220_00 }],
      meta: { offline: { made_at: new Date().toISOString() } },
    });
    const attempt = await one(`select id, status from public.payment_attempts where invoice_id = $1`, [posted.invoice_id]);
    expect(attempt.status).toBe("to_verify");
    const due = async () => Number((await one(`select amount_due_paise from public.sales_invoices where id = $1`, [posted.invoice_id])).amount_due_paise);
    expect(await due()).toBe(0);
    await rpc(owner, "update_payment_attempt", { p_attempt_id: attempt.id, p_status: "not_received", p: JSON.stringify({ note: "Fake screenshot" }) });
    expect(await due()).toBe(220_00);
    expect((await one(`select status from public.sales_invoices where id = $1`, [posted.invoice_id])).status).toBe("posted");
    // Listed with the bills that have money due (Sales → Has dues).
    const dues = await asUser(db, owner, (s) => s.query(`select id from public.sales_invoices where business_id = $1 and amount_due_paise > 0 and status = 'posted'`, [biz.id]));
    expect(dues.map((r) => r.id)).toContain(posted.invoice_id);
    await rpc(owner, "update_payment_attempt", { p_attempt_id: attempt.id, p_status: "verified", p: JSON.stringify({}) });
    expect(await due()).toBe(0);
  });

  it("a verified UPI leaves the bill fully paid", async () => {
    const posted = await bill({ device: "K1", seq: 5, lines: [{ ...COFFEE }], payments: [{ mode: "upi", amount_paise: 230_00 }], meta: { offline: { made_at: new Date().toISOString() } } });
    const attempt = await one(`select id from public.payment_attempts where invoice_id = $1`, [posted.invoice_id]);
    await rpc(owner, "update_payment_attempt", { p_attempt_id: attempt.id, p_status: "verified", p: JSON.stringify({}) });
    expect(Number((await one(`select amount_due_paise from public.sales_invoices where id = $1`, [posted.invoice_id])).amount_due_paise)).toBe(0);
  });
});
