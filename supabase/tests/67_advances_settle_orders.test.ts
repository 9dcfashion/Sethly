import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addMember,
  asService,
  asUser,
  createBusiness,
  createDb,
  createProduct,
  createUser,
  expectError,
  stockOf,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

// Wave 2 advances (20261221060100): settle a booking with a cancellation charge, failed refunds,
// sales orders delivered in parts to several places, a pre-order billed at another outlet.
let db: Db;
let owner: string, manager: string, cashier: string, outsider: string;
const HASH = "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef";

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

async function grant(b: TestBusiness, actor: string, approver: string, kind: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await asService(db, (s) =>
    s.rpc<Row>("grant_manager_approval", {
      p_actor: actor,
      p: JSON.stringify({ business_id: b.id, outlet_id: b.outletId, approver_id: approver, kind, ...extra }),
      p_pin_ok: true,
    }),
  );
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.approval_id as string;
}

async function saveOrder(actor: string, p: Record<string, unknown>, fn = "save_advance_order_v2") {
  return rpc<{ id: string; order_no: number; voucher_id: string | null; voucher_number: string | null }>(actor, fn, { p: JSON.stringify(p) });
}

/** Post a bill the way the app server does (through the trade wrapper, with meta). */
async function post(
  b: TestBusiness,
  actor: string,
  opts: {
    lines: Array<PayloadLine & { meta?: Row }>;
    payments: Array<{ mode: string; amount_paise: number; reference?: string; details?: Row }>;
    outletId?: string;
    customerId?: string | null;
    customer?: Record<string, string | null>;
    sellerState?: string;
    placeOfSupply?: string;
    supplyType?: "b2b" | "b2c";
    clientUuid?: string;
  },
) {
  const payload: Row = buildInvoicePayload({
    businessId: b.id,
    outletId: opts.outletId ?? b.outletId,
    lines: opts.lines,
    customerId: opts.customerId ?? null,
    customer: opts.customer ?? {},
    sellerState: opts.sellerState,
    placeOfSupply: opts.placeOfSupply,
    supplyType: opts.supplyType,
    clientUuid: opts.clientUuid,
  });
  payload.items = payload.items.map((item: Row, i: number) => (opts.lines[i].meta ? { ...item, meta: opts.lines[i].meta } : item));
  payload.payments = opts.payments;
  const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice_trade", { p_actor: actor, p: JSON.stringify(payload) }));
  return { id: r.invoice_id as string, number: r.invoice_number as string, total: payload.total_paise as number };
}

async function order(id: string): Promise<Row> {
  return (await db.query<Row>(`select * from public.advance_orders where id = $1`, [id])).rows[0];
}

async function items(id: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.advance_order_items where order_id = $1 order by line_no`, [id])).rows;
}

async function available(orderId: string): Promise<number> {
  return Number((await db.query<{ a: string }>(`select public.advance_available($1) as a`, [orderId])).rows[0].a);
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@greenleaf.in", "Owner");
  manager = await createUser(db, "manoj@greenleaf.in", "Manoj");
  cashier = await createUser(db, "pooja@greenleaf.in", "Pooja");
  outsider = await createUser(db, "x@other.in", "Other");
}, 600_000);

describe("D04 party booking: settle with a cancellation charge (manager PIN), refund fails on UPI, given back in cash", () => {
  let biz: TestBusiness;
  let booking: { id: string; voucher_number: string | null };

  beforeAll(async () => {
    biz = await createBusiness(db, owner, { name: "Green Leaf", prefix: "R" });
    await addMember(db, biz, manager, "manager");
    await addMember(db, biz, cashier, "cashier");
    await asService(db, (s) => s.rpc("set_staff_pin", { p_actor: owner, p_business_id: biz.id, p_user_id: manager, p_pin_hash: HASH }));
    booking = await saveOrder(cashier, {
      client_uuid: randomUUID(),
      outlet_id: biz.outletId,
      kind: "booking",
      supply_kind: "service",
      service_gst_rate: 5,
      customer: { name: "Harish Jain", phone: "+919826044556" },
      due_at: tomorrow(),
      party_size: 40,
      estimate_paise: 25200_00,
      items: [{ description: "Party buffet", quantity: "40", unit_code: "PCS", unit_price_paise: 630_00, gst_rate: 5, hsn_code: "996331" }],
      advance: { amount_paise: 10500_00, mode: "upi", client_uuid: randomUUID() },
    });
    // Guests cut to 12 à la carte; the bill goes in the firm's name.
    await saveOrder(cashier, {
      id: booking.id,
      kind: "booking",
      supply_kind: "service",
      service_gst_rate: 5,
      customer: { name: "Jain Textiles", phone: "+919826044556" },
      due_at: tomorrow(),
      party_size: 12,
      estimate_paise: 0,
      items: [],
    });
  });

  function settleLines(approvalId: string | null): Array<PayloadLine & { meta?: Row }> {
    return [
      { description: "Dinner (12 guests)", unitPricePaise: 7350_00, gstRate: 5, hsnCode: "996331" },
      {
        description: "Booking cancellation charge",
        unitPricePaise: 2100_00,
        gstRate: 5,
        hsnCode: "996331",
        meta: { sales_order_id: booking.id, kind: "cancellation_charge", ...(approvalId ? { approval_id: approvalId } : {}) },
      },
    ];
  }

  it("a cashier cannot keep part of the advance without a manager's approval for that amount", async () => {
    const pay = [{ mode: "advance", amount_paise: 9450_00, reference: booking.voucher_number! }];
    await expectHint(post(biz, cashier, { lines: settleLines(null), payments: pay }), "approval_invalid");
    const small = await grant(biz, cashier, manager, "other", { amount_paise: 2000_00, reason: "Guests cut from 40 to 12" });
    await expectHint(post(biz, cashier, { lines: settleLines(small), payments: pay }), "approval_invalid");
    expect(await available(booking.id)).toBe(10500_00);
  });

  it("with Manoj's PIN one bill has the dinner and the charge, both at 5 %, paid by the advance", async () => {
    const ok = await grant(biz, cashier, manager, "other", { amount_paise: 2100_00, reason: "20% of the advance" });
    const inv = await post(biz, cashier, { lines: settleLines(ok), payments: [{ mode: "advance", amount_paise: 9450_00, reference: booking.voucher_number! }] });
    const row = (await db.query<Row>(`select total_paise, taxable_paise, cgst_paise, sgst_paise from public.sales_invoices where id = $1`, [inv.id])).rows[0];
    expect(row).toEqual({ total_paise: 945000, taxable_paise: 900000, cgst_paise: 22500, sgst_paise: 22500 });
    const charge = (await db.query<Row>(`select taxable_paise, gst_rate from public.sales_invoice_items where invoice_id = $1 and line_no = 2`, [inv.id])).rows[0];
    expect(charge).toMatchObject({ taxable_paise: 200000 });
    expect(Number(charge.gst_rate)).toBe(5);
    expect((await db.query<Row>(`select used_at from public.manager_approvals where id = $1`, [ok])).rows[0].used_at).not.toBeNull();
    expect((await order(booking.id)).status).toBe("delivered");
    expect(await available(booking.id)).toBe(1050_00);
    const log = await db.query<Row>(`select summary from public.advance_order_changes where order_id = $1 order by created_at`, [booking.id]);
    expect(log.rows.map((r) => r.summary).join(" | ")).toContain("Cancellation charge ₹2,100.00 on bill");
  });

  it("the UPI refund fails: recorded, nothing refunded yet; trying UPI again is refused", async () => {
    await expectError(
      rpc(cashier, "record_advance_refund_failure", { p_order_id: booking.id, p: JSON.stringify({ amount_paise: 1050_00, mode: "upi", reason: "closed", client_uuid: randomUUID() }) }),
      /Not allowed/,
    );
    const f = await rpc<Row>(manager, "record_advance_refund_failure", {
      p_order_id: booking.id,
      p: JSON.stringify({ amount_paise: 1050_00, mode: "upi", reason: "Beneficiary account closed", client_uuid: randomUUID() }),
    });
    expect(await available(booking.id)).toBe(1050_00);
    expect(await db.query(`select id from public.advance_vouchers where order_id = $1 and kind = 'refund'`, [booking.id]).then((r) => r.rows)).toEqual([]);
    await expectError(rpc(manager, "refund_advance_after_failure", { p_attempt_id: f.id, p: JSON.stringify({ mode: "upi", client_uuid: randomUUID() }) }), /Pick another way/);

    const out = await rpc<Row>(manager, "refund_advance_after_failure", { p_attempt_id: f.id, p: JSON.stringify({ mode: "cash", client_uuid: randomUUID() }) });
    expect(out.vouchers).toHaveLength(1);
    const v = (await db.query<Row>(`select * from public.advance_vouchers where id = $1`, [out.vouchers[0].id])).rows[0];
    expect(v).toMatchObject({ mode: "cash", amount_paise: 105000, taxable_paise: 100000, cgst_paise: 2500, sgst_paise: 2500 });
    // Rule 51: the refund voucher names the person who paid the advance, not the firm on the bill.
    expect(v.customer_name).toBe("Harish Jain");
    expect(v.note).toContain("UPI refund failed (Beneficiary account closed)");
    expect(await available(booking.id)).toBe(0);
    const attempt = (await db.query<Row>(`select resolved_mode, approved_by from public.advance_refund_attempts where id = $1`, [f.id])).rows[0];
    expect(attempt).toEqual({ resolved_mode: "cash", approved_by: manager });
    // A retry hands back the same vouchers.
    const again = await rpc<Row>(manager, "refund_advance_after_failure", { p_attempt_id: f.id, p: JSON.stringify({ mode: "cash", client_uuid: randomUUID() }) });
    expect(again.duplicate).toBe(true);
  });

  it("another business sees no failed refunds", async () => {
    await createBusiness(db, outsider, { name: "Other", prefix: "O", gstin: "27AAACR5055K1Z6" });
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.advance_refund_attempts`))).toEqual([]);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.sales_order_deliveries`))).toEqual([]);
  });
});

describe("D07 Diwali order: one order, two ship-to states, part deliveries, advance from head office", () => {
  let biz: TestBusiness;
  let hq: string, branch: string, assorted: string, sugarFree: string;
  let so: { id: string; voucher_number: string | null };
  let lines: Row[];
  let invB: { id: string; number: string };

  beforeAll(async () => {
    const jaipurOwner = await createUser(db, "mahesh@mithai.in", "Mahesh");
    biz = await createBusiness(db, jaipurOwner, { name: "Shree Mithai", prefix: "S", gstin: "08AABCS1234M1ZC", stateCode: "08" });
    owner = jaipurOwner;
    hq = (await db.query<Row>(`insert into public.customers (business_id, name, phone, gstin) values ($1, 'Arora HQ', '+919829100001', '08AAACA1111B1ZQ') returning id`, [biz.id])).rows[0].id;
    branch = (await db.query<Row>(`insert into public.customers (business_id, name, phone, gstin) values ($1, 'Arora Gurugram', '+919829100002', '06AAACA1111B1ZU') returning id`, [biz.id])).rows[0].id;
    assorted = await createProduct(db, biz, { name: "Assorted box 1 kg", gst_rate: 5, sale_price_paise: 850_00, price_includes_tax: false, hsn_code: "21069099", opening: 300 });
    sugarFree = await createProduct(db, biz, { name: "Sugar-free box 1 kg", gst_rate: 5, sale_price_paise: 1050_00, price_includes_tax: false, hsn_code: "21069099", opening: 20 });
    so = await saveOrder(owner, {
      client_uuid: randomUUID(),
      outlet_id: biz.outletId,
      kind: "preorder",
      supply_kind: "goods",
      customer_id: hq,
      customer: { name: "Arora HQ", phone: "+919829100001", gstin: "08AAACA1111B1ZQ" },
      due_at: tomorrow(),
      estimate_paise: 0,
      items: [
        { product_id: assorted, description: "Assorted box 1 kg", quantity: "180", unit_code: "PCS", unit_price_paise: 850_00, price_includes_tax: false, gst_rate: 5, ship_to_customer_id: hq, ship_to_state: "08" },
        { product_id: assorted, description: "Assorted box 1 kg", quantity: "100", unit_code: "PCS", unit_price_paise: 850_00, price_includes_tax: false, gst_rate: 5, ship_to_customer_id: branch, ship_to_state: "06" },
        { product_id: sugarFree, description: "Sugar-free box 1 kg", quantity: "20", unit_code: "PCS", unit_price_paise: 1050_00, price_includes_tax: false, gst_rate: 5, ship_to_customer_id: hq, ship_to_state: "08" },
      ],
      advance: { amount_paise: 100000_00, mode: "bank_transfer", client_uuid: randomUUID() },
    });
    lines = await items(so.id);
  });

  it("each line keeps its ship-to; the goods advance carries no GST", async () => {
    expect(lines.map((l) => [l.ship_to_customer_id, l.ship_to_state])).toEqual([
      [hq, "08"],
      [branch, "06"],
      [hq, "08"],
    ]);
    const rv = (await db.query<Row>(`select cgst_paise, sgst_paise, igst_paise from public.advance_vouchers where order_id = $1`, [so.id])).rows[0];
    expect(rv).toEqual({ cgst_paise: 0, sgst_paise: 0, igst_paise: 0 });
  });

  it("invoice A (Jaipur, CGST + SGST) uses the advance; the Gurugram 100 boxes stay open on the order", async () => {
    const inv = await post(biz, owner, {
      sellerState: "08",
      customerId: hq,
      customer: { name: "Arora HQ", gstin: "08AAACA1111B1ZQ", state_code: "08" },
      supplyType: "b2b",
      lines: [
        { productId: assorted, description: "Assorted box 1 kg", quantity: 180, unitPricePaise: 850_00, priceIncludesTax: false, gstRate: 5, meta: { sales_order_id: so.id, sales_order_line_id: lines[0].id } },
        { productId: sugarFree, description: "Sugar-free box 1 kg", quantity: 20, unitPricePaise: 1050_00, priceIncludesTax: false, gstRate: 5, meta: { sales_order_id: so.id, sales_order_line_id: lines[2].id } },
      ],
      payments: [
        { mode: "advance", amount_paise: 100000_00, reference: so.voucher_number! },
        { mode: "credit", amount_paise: 82700_00 },
      ],
    });
    expect(inv.total).toBe(182700_00);
    const row = (await db.query<Row>(`select cgst_paise, sgst_paise, igst_paise, amount_due_paise from public.sales_invoices where id = $1`, [inv.id])).rows[0];
    expect(row).toEqual({ cgst_paise: 435000, sgst_paise: 435000, igst_paise: 0, amount_due_paise: 8270000 });
    const o = await order(so.id);
    expect(o.status).not.toBe("delivered");
    const left = await rpc<Row>(owner, "advance_order_lines_left", { p_order_id: so.id });
    expect(left.lines.map((l: Row) => Number(l.remaining))).toEqual([0, 100, 0]);
    expect(left.bills).toHaveLength(1);
  });

  it("invoice B to the branch's GSTIN is IGST (place of supply Haryana); the order is then fully billed", async () => {
    invB = await post(biz, owner, {
      sellerState: "08",
      placeOfSupply: "06",
      customerId: branch,
      customer: { name: "Arora Gurugram", gstin: "06AAACA1111B1ZU", state_code: "06" },
      supplyType: "b2b",
      lines: [{ productId: assorted, description: "Assorted box 1 kg", quantity: 100, unitPricePaise: 850_00, priceIncludesTax: false, gstRate: 5, meta: { sales_order_id: so.id, sales_order_line_id: lines[1].id } }],
      payments: [{ mode: "credit", amount_paise: 89250_00 }],
    });
    const row = (await db.query<Row>(`select igst_paise, place_of_supply_state, customer_gstin from public.sales_invoices where id = $1`, [invB.id])).rows[0];
    expect(row).toEqual({ igst_paise: 425000, place_of_supply_state: "06", customer_gstin: "06AAACA1111B1ZU" });
    expect((await order(so.id)).status).toBe("delivered");
  });

  it("cancelling invoice B puts the 100 boxes back on the order; a delivered line cannot be dropped from the order", async () => {
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: invB.id, p_reason: "Wrong vehicle number, made again" });
    expect((await order(so.id)).status).toBe("ready");
    const left = await rpc<Row>(owner, "advance_order_lines_left", { p_order_id: so.id });
    expect(left.lines.map((l: Row) => Number(l.remaining))).toEqual([0, 100, 0]);
    await expectError(
      saveOrder(owner, {
        id: so.id,
        kind: "preorder",
        supply_kind: "goods",
        customer: { name: "Arora HQ", phone: "+919829100001" },
        due_at: tomorrow(),
        items: [{ product_id: assorted, description: "Assorted box 1 kg", quantity: "100", unit_code: "PCS", unit_price_paise: 850_00, price_includes_tax: false, gst_rate: 5 }],
      }),
      /Line 3 was already delivered \(20 so far\)/,
    );
  });

  it("the customer cuts the rest: close it, and the order counts as billed", async () => {
    await expectError(rpc(owner, "close_advance_order_rest", { p_order_id: so.id, p_reason: "x" }), /reason/);
    await rpc(owner, "close_advance_order_rest", { p_order_id: so.id, p_reason: "Branch order cancelled by phone" });
    const o = await order(so.id);
    expect(o.status).toBe("delivered");
    expect(o.rest_closed_reason).toBe("Branch order cancelled by phone");
  });
});

describe("D12 contractor: invoice the loaded quantity, the rest stays pending (no advance)", () => {
  it("40 of 60 bags billed today, 20 tomorrow; then the order is billed", async () => {
    const hwOwner = await createUser(db, "patil@hardware.in", "Patil");
    const biz = await createBusiness(db, hwOwner, { name: "Patil Hardware", prefix: "P" });
    const cement = await createProduct(db, biz, { name: "Cement OPC 53", gst_rate: 18, sale_price_paise: 310_00, price_includes_tax: false, hsn_code: "2523", opening: 60 });
    const o = await saveOrder(hwOwner, {
      client_uuid: randomUUID(),
      outlet_id: biz.outletId,
      kind: "preorder",
      supply_kind: "goods",
      customer: { name: "Sai Constructions", phone: "+919822000012" },
      due_at: tomorrow(),
      items: [{ product_id: cement, description: "Cement OPC 53", quantity: "60", unit_code: "PCS", unit_price_paise: 310_00, price_includes_tax: false, gst_rate: 18 }],
    });
    const [line] = await items(o.id);
    const bag = (qty: number) => [{ productId: cement, description: "Cement OPC 53", quantity: qty, unitPricePaise: 310_00, priceIncludesTax: false, gstRate: 18, meta: { sales_order_id: o.id, sales_order_line_id: line.id } }];
    const first = await post(biz, hwOwner, { lines: bag(40), payments: [{ mode: "cash", amount_paise: 14632_00 }] });
    expect(first.total).toBe(14632_00);
    expect((await order(o.id)).status).toBe("pending");
    expect(Number((await rpc<Row>(hwOwner, "advance_order_lines_left", { p_order_id: o.id })).lines[0].remaining)).toBe(20);
    await post(biz, hwOwner, { lines: bag(20), payments: [{ mode: "cash", amount_paise: 7316_00 }] });
    expect((await order(o.id)).status).toBe("delivered");
    expect(await stockOf(db, cement, biz.outletId)).toBe(0);
    // A line id from another order is refused.
    await expectHint(
      post(biz, hwOwner, { lines: [{ ...bag(1)[0], meta: { sales_order_id: o.id, sales_order_line_id: randomUUID() } }], payments: [{ mode: "cash", amount_paise: 366_00 }] }),
      "invalid",
    );
  });
});

describe("D16 fridge pre-order: billed at the other outlet, in the husband's name, old fridge in exchange, excess back to card", () => {
  it("the advance taken at Kochi settles Rahim's bill at Thrissur; stock leaves Thrissur", async () => {
    const homeOwner = await createUser(db, "thomas@homestyle.in", "Thomas");
    const biz = await createBusiness(db, homeOwner, { name: "HomeStyle", prefix: "H" });
    const thrissur = (await db.query<Row>(`insert into public.outlets (business_id, name, state_code) values ($1, 'Thrissur', '27') returning id`, [biz.id])).rows[0].id;
    await db.query(
      `insert into public.invoice_series (business_id, outlet_id, document_type, prefix, financial_year)
       values ($1, $2, 'invoice', 'T', public.financial_year(public.ist_today()))`,
      [biz.id, thrissur],
    );
    const fridge = await createProduct(db, biz, { name: "Fridge RF-520", gst_rate: 18, sale_price_paise: 44990_00, hsn_code: "8418" });
    const stab = await createProduct(db, biz, { name: "Stabiliser", gst_rate: 18, sale_price_paise: 3490_00, hsn_code: "8504" });
    for (const p of [fridge, stab]) {
      await db.query(`insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 2, 'opening')`, [biz.id, thrissur, p]);
    }
    const o = await saveOrder(homeOwner, {
      client_uuid: randomUUID(),
      outlet_id: biz.outletId,
      kind: "preorder",
      supply_kind: "goods",
      customer: { name: "Rahim (Fathima's husband)", phone: "+919847000001" },
      due_at: tomorrow(),
      items: [
        { product_id: fridge, description: "Fridge RF-520", quantity: "1", unit_code: "PCS", unit_price_paise: 44990_00, gst_rate: 18 },
        { product_id: stab, description: "Stabiliser", quantity: "1", unit_code: "PCS", unit_price_paise: 3490_00, gst_rate: 18 },
      ],
      advance: { amount_paise: 30000_00, mode: "card", reference: "1234", client_uuid: randomUUID() },
    });
    await rpc(homeOwner, "take_advance_payment", { p_order_id: o.id, p: JSON.stringify({ amount_paise: 20000_00, mode: "cash", client_uuid: randomUUID() }) });
    const lines = await items(o.id);
    const inv = await post(biz, homeOwner, {
      outletId: thrissur,
      customer: { name: "Rahim (Fathima's husband)", phone: "+919847000001" },
      lines: lines.map((l) => ({
        productId: l.product_id,
        description: l.description,
        unitPricePaise: Number(l.unit_price_paise),
        gstRate: 18,
        meta: { sales_order_id: o.id, sales_order_line_id: l.id },
      })),
      payments: [
        { mode: "exchange", amount_paise: 4000_00, details: { description: "Old fridge (exchange)", kind: "item", seller_name: "Fathima" } },
        { mode: "advance", amount_paise: 44480_00, reference: o.voucher_number! },
      ],
    });
    expect(inv.total).toBe(48480_00);
    const row = (await db.query<Row>(`select outlet_id, taxable_paise from public.sales_invoices where id = $1`, [inv.id])).rows[0];
    // CGST = SGST in equal halves (gst wave 2): 41,084.74 + 3,697.63 + 3,697.63.
    expect(row).toEqual({ outlet_id: thrissur, taxable_paise: 4108474 });
    expect(await stockOf(db, fridge, thrissur)).toBe(1);
    expect(await stockOf(db, fridge, biz.outletId)).toBe(0);
    expect((await order(o.id)).status).toBe("delivered");
    // Both receipts are used (oldest first); ₹5,520 is left to give back.
    expect(await available(o.id)).toBe(5520_00);
    const adj = (await db.query<Row>(`select outlet_id, amount_paise from public.advance_adjustments where invoice_id = $1 order by created_at`, [inv.id])).rows;
    expect(adj.map((a) => [a.outlet_id, Number(a.amount_paise)])).toEqual([
      [thrissur, 30000_00],
      [thrissur, 14480_00],
    ]);
    const refund = await rpc<Row>(homeOwner, "refund_advance", { p_order_id: o.id, p: JSON.stringify({ amount_paise: 5520_00, mode: "card", client_uuid: randomUUID() }) });
    expect(refund.vouchers.map((v: Row) => Number(v.amount_paise))).toEqual([5520_00]);
    expect(await available(o.id)).toBe(0);
  });
});

describe("old callers keep working", () => {
  it("save_advance_order without ship-to, and a bill without meta, behave as before", async () => {
    const bakeOwner = await createUser(db, "baker@cake.in", "Baker");
    const biz = await createBusiness(db, bakeOwner, { name: "Cakes", prefix: "C" });
    const o = await saveOrder(
      bakeOwner,
      {
        client_uuid: randomUUID(),
        outlet_id: biz.outletId,
        kind: "preorder",
        supply_kind: "goods",
        customer: { name: "Riya", phone: "+919876543210" },
        due_at: tomorrow(),
        items: [{ description: "Custom cake", quantity: "1.5", unit_code: "KGS", unit_price_paise: 1600_00, gst_rate: 5 }],
        advance: { amount_paise: 1000_00, mode: "upi", client_uuid: randomUUID() },
      },
      "save_advance_order",
    );
    await post(biz, bakeOwner, {
      lines: [{ description: "Custom cake", quantity: "1.6", unitPricePaise: 1600_00, gstRate: 5 }],
      payments: [
        { mode: "advance", amount_paise: 1000_00, reference: o.voucher_number! },
        { mode: "cash", amount_paise: 1560_00 },
      ],
    });
    expect((await order(o.id)).status).toBe("delivered");
    expect(await db.query(`select id from public.sales_order_deliveries where order_id = $1`, [o.id]).then((r) => r.rows)).toEqual([]);
  });
});
