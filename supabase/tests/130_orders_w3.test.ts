import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, stockOf, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

// Wave 3 orders (20261223020000): coils on sales orders (a coil billed against a line in metres
// counts 90 m), and the owner's credit allowance for one order ("up to ₹90,000, this order only").
let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let cement: string, wire: string, putty: string;
let sai: string;

const tomorrow = () => new Date(Date.now() + 24 * 3600 * 1000).toISOString();

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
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

type Line = PayloadLine & { unitCode?: string; meta?: Row };

/** Post a bill the way the app server does (trade wrapper, bill + line meta). */
async function post(actor: string, opts: { lines: Line[]; credit?: boolean; orderId?: string | null; customerId?: string | null }) {
  const payload: Row = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: opts.lines,
    customerId: opts.customerId === undefined ? sai : opts.customerId,
    customer: { name: "Sai Constructions", gstin: "27AAKFS2345C1Z9" },
    supplyType: "b2b",
  });
  payload.items = payload.items.map((item: Row, i: number) => ({
    ...item,
    ...(opts.lines[i].unitCode ? { unit_code: opts.lines[i].unitCode } : {}),
    ...(opts.lines[i].meta ? { meta: opts.lines[i].meta } : {}),
  }));
  payload.payments = [{ mode: opts.credit === false ? "cash" : "credit", amount_paise: payload.total_paise }];
  if (opts.orderId) payload.meta = { sales_order_id: opts.orderId };
  const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: actor, p: JSON.stringify(payload) }));
  return { id: r.invoice_id as string, number: r.invoice_number as string, total: payload.total_paise as number, clientUuid: payload.client_uuid as string };
}

async function saveOrder(actor: string, items: Row[]): Promise<{ id: string; order_no: number }> {
  return rpc(actor, "save_advance_order_v2", {
    p: JSON.stringify({
      client_uuid: randomUUID(),
      outlet_id: biz.outletId,
      kind: "preorder",
      supply_kind: "goods",
      customer_id: sai,
      customer: { name: "Sai Constructions", phone: "+919822000012", gstin: "27AAKFS2345C1Z9" },
      due_at: tomorrow(),
      items,
    }),
  });
}

async function orderItems(id: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.advance_order_items where order_id = $1 order by line_no`, [id])).rows;
}

async function left(id: string): Promise<Array<[number, number, number]>> {
  const r = await rpc<Row>(owner, "advance_order_lines_left", { p_order_id: id });
  return r.lines.map((l: Row) => [Number(l.line_no), Number(l.delivered), Number(l.remaining)]);
}

async function status(id: string): Promise<string> {
  return (await db.query<Row>(`select status from public.advance_orders where id = $1`, [id])).rows[0].status;
}

const cementLine = (orderId: string, lineId: string, qty: number): Line => ({
  productId: cement, description: "Cement OPC 53", quantity: qty, unitPricePaise: 310_00, priceIncludesTax: false, gstRate: 18, hsnCode: "2523",
  meta: { sales_order_id: orderId, sales_order_line_id: lineId },
});
const coilLine = (orderId: string, lineId: string, qty = 1): Line => ({
  productId: wire, description: "House wire (Coil of 90 mtr)", quantity: qty, unitPricePaise: 1850_00, priceIncludesTax: false, gstRate: 18, hsnCode: "8544",
  unitCode: "ROL", meta: { sales_order_id: orderId, sales_order_line_id: lineId },
});
const metreLine = (orderId: string, lineId: string, qty: number): Line => ({
  productId: wire, description: "House wire", quantity: qty, unitPricePaise: 22_00, priceIncludesTax: false, gstRate: 18, hsnCode: "8544",
  unitCode: "MTR", meta: { sales_order_id: orderId, sales_order_line_id: lineId },
});

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "patil@hardware.in", "Mr Patil");
  cashier = await createUser(db, "vinod@hardware.in", "Vinod");
  outsider = await createUser(db, "x@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "Patil Hardware & Paints", prefix: "P" });
  other = await createBusiness(db, outsider, { name: "Other Shop", prefix: "O", gstin: "27AAACR5055K1Z6" });
  await addMember(db, biz, cashier, "cashier");
  cement = await createProduct(db, biz, { name: "Cement OPC 53", gst_rate: 18, sale_price_paise: 310_00, price_includes_tax: false, hsn_code: "2523", opening: 60 });
  wire = await createProduct(db, biz, { name: "House wire", gst_rate: 18, sale_price_paise: 22_00, price_includes_tax: false, hsn_code: "8544", opening: 772 });
  putty = await createProduct(db, biz, { name: "Wall putty 40 kg", gst_rate: 18, sale_price_paise: 780_00, price_includes_tax: false, hsn_code: "3214", opening: 50 });
  await db.query(`update public.products set unit_code = 'MTR' where id = $1`, [wire]);
  await db.query(
    `insert into public.product_units (business_id, product_id, unit_code, factor, price_paise, auto_pack) values ($1, $2, 'ROL', 90, 185000, true)`,
    [biz.id, wire],
  );
  sai = (await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone, gstin, state_code) values ($1, 'Sai Constructions', '+919822000012', '27AAKFS2345C1Z9', '27') returning id`, [biz.id])).rows[0].id;
  await rpc(owner, "set_khata_credit_limit", { p_customer_id: sai, p_limit_paise: 50000_00 });
  await rpc(owner, "set_khata_block_over_limit", { p_business_id: biz.id, p_block: true });
  await rpc(owner, "set_khata_opening_balance", { p_customer_id: sai, p_amount_paise: 41200_00, p_date: new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10) });
}, 600_000);

describe("D12 coils on a sales order: 1 coil + 35 m is ₹2,620, and the coil counts as 90 m", () => {
  it("an order saved as 1 coil + 35 m (as the app saves 125 m) bills exactly the case's invoice 1, stock 772 → 647 m", async () => {
    const o = await saveOrder(owner, [
      { product_id: cement, description: "Cement OPC 53", quantity: "60", unit_code: "PCS", unit_price_paise: 310_00, price_includes_tax: false, gst_rate: 18 },
      { product_id: wire, description: "House wire (Coil of 90 mtr)", quantity: "1", unit_code: "ROL", unit_price_paise: 1850_00, price_includes_tax: false, gst_rate: 18 },
      { product_id: wire, description: "House wire", quantity: "35", unit_code: "MTR", unit_price_paise: 22_00, price_includes_tax: false, gst_rate: 18 },
      { product_id: putty, description: "Wall putty 40 kg", quantity: "10", unit_code: "PCS", unit_price_paise: 780_00, price_includes_tax: false, gst_rate: 18 },
    ]);
    const lines = await orderItems(o.id);
    expect(lines.map((l) => [l.unit_code, Number(l.quantity)])).toEqual([["PCS", 60], ["ROL", 1], ["MTR", 35], ["PCS", 10]]);
    const inv = await post(owner, {
      orderId: o.id,
      lines: [
        cementLine(o.id, lines[0].id, 40),
        coilLine(o.id, lines[1].id),
        metreLine(o.id, lines[2].id, 35),
        { productId: putty, description: "Wall putty 40 kg", quantity: 10, unitPricePaise: 780_00, priceIncludesTax: false, gstRate: 18, meta: { sales_order_id: o.id, sales_order_line_id: lines[3].id } },
      ],
      credit: false,
    });
    // 40 × 310 + 1,850 + 35 × 22 + 10 × 780 = ₹22,820 (the case's invoice 1 without the two tinted tins).
    const row = (await db.query<Row>(`select taxable_paise, cgst_paise, sgst_paise from public.sales_invoices where id = $1`, [inv.id])).rows[0];
    expect(Number(row.taxable_paise)).toBe(22820_00);
    expect(Number(row.cgst_paise)).toBe(2053_80);
    expect(Number(row.sgst_paise)).toBe(2053_80);
    expect(await stockOf(db, wire, biz.outletId)).toBe(647);
    expect(await left(o.id)).toEqual([[1, 40, 20], [2, 1, 0], [3, 35, 0], [4, 10, 0]]);
    expect(await status(o.id)).toBe("pending");
    // The bill line in coils is stored with its pack size (90 m each).
    const coilRow = (await db.query<Row>(`select unit_code, unit_factor from public.sales_invoice_items where invoice_id = $1 and unit_code = 'ROL'`, [inv.id])).rows[0];
    expect(Number(coilRow.unit_factor)).toBe(90);
  });
});

describe("an order line in metres billed as full coils first (an older order, or more cut than the line says)", () => {
  it("125 m billed as 1 coil + 35 m delivers 125 m; the line is done", async () => {
    const o = await saveOrder(owner, [{ product_id: wire, description: "House wire", quantity: "125", unit_code: "MTR", unit_price_paise: 22_00, price_includes_tax: false, gst_rate: 18 }]);
    const [line] = await orderItems(o.id);
    const before = await stockOf(db, wire, biz.outletId);
    const inv = await post(owner, { orderId: o.id, lines: [coilLine(o.id, line.id), metreLine(o.id, line.id, 35)], credit: false });
    expect(inv.total).toBe(3092_00); // ₹2,620 + 18 % = 3,091.60 → 3,092
    expect(await left(o.id)).toEqual([[1, 125, 0]]);
    expect(await status(o.id)).toBe("delivered");
    expect(before - (await stockOf(db, wire, biz.outletId))).toBe(125);
    const deliveries = (await db.query<Row>(`select quantity from public.sales_order_deliveries where order_id = $1 order by quantity`, [o.id])).rows;
    expect(deliveries.map((d) => Number(d.quantity))).toEqual([35, 90]);
  });

  it("a line kept in coils takes metres as part of a coil; a same-unit line counts exactly as before", async () => {
    const o = await saveOrder(owner, [
      { product_id: wire, description: "House wire (Coil of 90 mtr)", quantity: "2", unit_code: "ROL", unit_price_paise: 1850_00, price_includes_tax: false, gst_rate: 18 },
    ]);
    const [line] = await orderItems(o.id);
    await post(owner, { orderId: o.id, lines: [coilLine(o.id, line.id, 1)], credit: false });
    expect(await left(o.id)).toEqual([[1, 1, 1]]);
    await post(owner, { orderId: o.id, lines: [{ ...metreLine(o.id, line.id, 45), unitPricePaise: 22_00 }], credit: false });
    expect(await left(o.id)).toEqual([[1, 1.5, 0.5]]);
  });
});

describe("D12 credit: the owner allows this order up to ₹90,000 (from the phone), the cashier bills it", () => {
  let order: { id: string; order_no: number };
  let lines: Row[];

  beforeAll(async () => {
    order = await saveOrder(owner, [
      { product_id: cement, description: "Cement OPC 53", quantity: "60", unit_code: "PCS", unit_price_paise: 310_00, price_includes_tax: false, gst_rate: 18 },
      { product_id: putty, description: "Wall putty 40 kg", quantity: "38", unit_code: "PCS", unit_price_paise: 780_00, price_includes_tax: false, gst_rate: 18 },
    ]);
    lines = await orderItems(order.id);
  });

  // 40 bags + 25 tins of putty = 12,400 + 19,500 = 31,900 + 18 % = ₹37,642 → khata 41,200 + 37,642 = ₹78,842.
  const firstBill = () => [cementLine(order.id, lines[0].id, 40), { productId: putty, description: "Wall putty 40 kg", quantity: 25, unitPricePaise: 780_00, priceIncludesTax: false, gstRate: 18, meta: { sales_order_id: order.id, sales_order_line_id: lines[1].id } }];

  it("over the ₹50,000 limit the cashier's order bill is refused", async () => {
    await expectHint(post(cashier, { orderId: order.id, lines: firstBill() }), "credit_limit_exceeded");
  });

  it("the cashier asks on the phone; the owner sees the order and allows up to ₹90,000; the cashier cannot allow it", async () => {
    const req = await rpc<Row>(cashier, "request_remote_approval", {
      p: JSON.stringify({
        outlet_id: biz.outletId, kind: "credit_limit", amount_paise: 78842_00, document_type: "customer", document_id: sai,
        document_ref: `sales_order:${order.id}`, document_label: `Order #${order.order_no} · Sai Constructions`, summary: "Put ₹37,642 on Sai's khata",
      }),
    });
    await expectError(rpc(cashier, "order_credit_request", { p_request_id: req.request_id }), /Not allowed/);
    const seen = await rpc<Row>(owner, "order_credit_request", { p_request_id: req.request_id });
    expect(seen).toMatchObject({ order_id: order.id, order_no: order.order_no, customer_name: "Sai Constructions" });
    expect(Number(seen.limit_paise)).toBe(50000_00);
    await expectError(rpc(cashier, "set_order_credit_cap", { p_order_id: order.id, p_cap_paise: 90000_00 }), /owner or a manager/);
    await expectHint(rpc(owner, "set_order_credit_cap", { p_order_id: order.id, p_cap_paise: 40000_00 }), "invalid");
    const cap = await rpc<Row>(owner, "set_order_credit_cap", { p_order_id: order.id, p_cap_paise: 90000_00, p_request_id: req.request_id });
    expect(cap).toMatchObject({ approved_by_name: "Mr Patil", via_phone: true });
    expect(Number((await rpc<Row>(cashier, "order_credit_cap", { p_order_id: order.id })).cap_paise)).toBe(90000_00);
    const log = (await db.query<Row>(`select summary from public.advance_order_changes where order_id = $1 order by created_at desc limit 1`, [order.id])).rows[0];
    expect(log.summary).toContain("up to ₹90,000.00");
    expect(log.summary).toContain("Mr Patil");
  });

  it("the cashier's bill from this order now goes through; the approval is logged as the owner's and used once", async () => {
    const inv = await post(cashier, { orderId: order.id, lines: firstBill() });
    expect(inv.total).toBe(37642_00);
    const a = (await db.query<Row>(`select * from public.manager_approvals where document_ref = $1`, [inv.clientUuid])).rows[0];
    expect(a).toMatchObject({ kind: "credit_limit", document_type: "cart", requested_by: cashier, approved_by: owner, via: "remote" });
    expect(a.used_at).not.toBeNull();
    expect(Number(a.amount_paise)).toBe(90000_00);
    const audit = (await db.query<Row>(`select after from public.audit_log where action = 'khata.over_limit' and entity_id = $1`, [inv.id])).rows[0];
    expect(audit.after.allowed_by).toBe("manager_pin");
  });

  it("only this order: a bill not made from it is refused; past ₹90,000 is refused; 'take back' ends it", async () => {
    await expectHint(
      post(cashier, { lines: [{ productId: putty, description: "Wall putty 40 kg", quantity: 1, unitPricePaise: 780_00, priceIncludesTax: false, gstRate: 18 }] }),
      "credit_limit_exceeded",
    );
    // 20 bags = ₹7,316 → 86,158 ≤ 90,000: goes. Then 13 tins (₹11,965) → 98,123 > 90,000: refused.
    await post(cashier, { orderId: order.id, lines: [cementLine(order.id, lines[0].id, 20)] });
    const putty13 = [{ productId: putty, description: "Wall putty 40 kg", quantity: 13, unitPricePaise: 780_00, priceIncludesTax: false, gstRate: 18, meta: { sales_order_id: order.id, sales_order_line_id: lines[1].id } }];
    await expectHint(post(cashier, { orderId: order.id, lines: putty13 }), "credit_limit_exceeded");
    await rpc(owner, "set_order_credit_cap", { p_order_id: order.id, p_cap_paise: 0 });
    expect(await rpc(cashier, "order_credit_cap", { p_order_id: order.id })).toBeNull();
    await expectHint(post(cashier, { orderId: order.id, lines: [{ ...putty13[0], quantity: 1 }] }), "credit_limit_exceeded");
  });

  it("allowances are records; another business can neither see nor set them", async () => {
    await expectError(db.query(`update public.sales_order_credit_caps set cap_paise = 1 where order_id = $1`, [order.id]), /append-only/);
    const seen = await asUser(db, outsider, (s) => s.query(`select id from public.sales_order_credit_caps`));
    expect(seen).toHaveLength(0);
    await expectError(rpc(outsider, "order_credit_cap", { p_order_id: order.id }), /Not allowed/);
    await expectError(rpc(outsider, "set_order_credit_cap", { p_order_id: order.id, p_cap_paise: 90000_00 }), /Not allowed/);
    void other;
  });
});
