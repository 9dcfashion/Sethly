import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  addMember,
  asAnon,
  asService,
  asUser,
  createBusiness,
  createDb,
  createDish,
  createUser,
  expectError,
  makeRestaurant,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload, type PayloadOptions } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

let db: Db;
let owner: string, manager: string, cashier: string, captain: string, kitchen: string, stranger: string;
let biz: TestBusiness, other: TestBusiness;
let fy: string;

const tomorrow = () => new Date(Date.now() + 24 * 3600 * 1000).toISOString();

async function post(actor: string, opts: Omit<PayloadOptions, "businessId" | "outletId">, b: TestBusiness = biz) {
  const payload = buildInvoicePayload({ businessId: b.id, outletId: b.outletId, ...opts });
  const result = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) }));
  return { ...result, payload } as { invoice_id: string; invoice_number: string; payload: any };
}

async function saveOrder(actor: string, p: Record<string, unknown>) {
  return asUser(db, actor, (s) => s.rpc("save_advance_order", { p: JSON.stringify(p) })) as Promise<{
    id: string;
    order_no: number;
    voucher_id: string | null;
    voucher_number: string | null;
  }>;
}

function cakeOrder(over: Record<string, unknown> = {}) {
  return {
    client_uuid: randomUUID(),
    outlet_id: biz.outletId,
    kind: "preorder",
    supply_kind: "goods",
    customer: { name: "Riya", phone: "+919876543210" },
    due_at: tomorrow(),
    fulfilment: "pickup",
    estimate_paise: 2400_00,
    items: [
      {
        description: "Custom cake chocolate truffle",
        quantity: "1.5",
        unit_code: "KGS",
        unit_price_paise: 1600_00,
        gst_rate: 5,
        note: "Message: Happy 30th Riya",
      },
    ],
    advance: { amount_paise: 1000_00, mode: "upi", reference: "UPI123", client_uuid: randomUUID() },
    ...over,
  };
}

async function available(orderId: string): Promise<number> {
  const r = await asService(db, (s) => s.one<{ a: string }>(`select public.advance_available($1) as a`, [orderId]));
  return Number(r.a);
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@bakery.in", "Owner");
  manager = await createUser(db, "manager@bakery.in", "Manager");
  cashier = await createUser(db, "cashier@bakery.in", "Cashier");
  captain = await createUser(db, "captain@bakery.in", "Captain");
  kitchen = await createUser(db, "baker@bakery.in", "Baker");
  stranger = await createUser(db, "owner@other.in", "Other owner");
  biz = await createBusiness(db, owner, { prefix: "B" });
  other = await createBusiness(db, stranger, { prefix: "O", name: "Other Shop" });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, captain, "captain");
  await addMember(db, biz, kitchen, "kitchen");
  await makeRestaurant(db, biz, { service_mode: "both" });
  fy = (await db.query<{ fy: string }>(`select public.financial_year(public.ist_today()) as fy`)).rows[0].fy;
});

describe("C18: custom cake with an advance (goods)", () => {
  let orderId: string;
  let rv: string;

  it("takes the order and a ₹1,000 UPI advance on a receipt voucher with no GST", async () => {
    const r = await saveOrder(cashier, cakeOrder());
    orderId = r.id;
    rv = r.voucher_number as string;
    expect(r.order_no).toBe(1);
    expect(rv).toBe(`RV/${fy}/00001`);

    const v = (await db.query<any>(`select * from public.advance_vouchers where id = $1`, [r.voucher_id])).rows[0];
    expect(v.kind).toBe("receipt");
    expect(Number(v.amount_paise)).toBe(1000_00);
    expect(Number(v.taxable_paise)).toBe(1000_00);
    expect(Number(v.cgst_paise) + Number(v.sgst_paise) + Number(v.igst_paise)).toBe(0);
    expect(v.mode).toBe("upi");
    expect(v.seller_gstin).toBe("27AAPFU0939F1ZV");
    expect(v.customer_name).toBe("Riya");
    expect(v.description).toMatch(/^Advance for order #1: Custom cake/);
    expect(await available(orderId)).toBe(1000_00);

    const items = (await db.query<any>(`select * from public.advance_order_items where order_id = $1`, [orderId])).rows;
    expect(items).toHaveLength(1);
    expect(items[0].unit_code).toBe("KGS");
    expect(items[0].note).toBe("Message: Happy 30th Riya");
  });

  it("a retried save returns the same order and voucher", async () => {
    const p = cakeOrder();
    const a = await saveOrder(cashier, p);
    const b = await saveOrder(cashier, p);
    expect(b.id).toBe(a.id);
    expect(b.voucher_number).toBe(a.voucher_number);
    const n = await db.query<any>(`select count(*)::int as n from public.advance_vouchers where order_id = $1`, [a.id]);
    expect(n.rows[0].n).toBe(1);
  });

  it("logs a change with who made it", async () => {
    await saveOrder(cashier, { ...cakeOrder(), id: orderId, change_summary: "Weight 1.5 kg → 1.6 kg", advance: null });
    const rows = (await db.query<any>(`select * from public.advance_order_changes where order_id = $1 order by created_at`, [orderId])).rows;
    expect(rows.map((r) => r.summary)).toContain("Weight 1.5 kg → 1.6 kg");
    expect(rows.at(-1).created_by).toBe(cashier);
  });

  it("moves through production statuses (the baker can mark it ready)", async () => {
    await asUser(db, kitchen, (s) => s.rpc("set_advance_order_status", { p_order_id: orderId, p_status: "in_production" }));
    await asUser(db, kitchen, (s) => s.rpc("set_advance_order_status", { p_order_id: orderId, p_status: "ready" }));
    const o = (await db.query<any>(`select status from public.advance_orders where id = $1`, [orderId])).rows[0];
    expect(o.status).toBe("ready");
  });

  it("refuses to use more advance than is left, or an unknown receipt", async () => {
    await expectError(
      post(cashier, {
        lines: [{ unitPricePaise: 2560_00, gstRate: 5, description: "Cake" }],
        payments: [
          { mode: "advance", amount_paise: 1500_00, reference: rv },
          { mode: "upi", amount_paise: 1060_00 },
        ],
      }),
      /left to use/,
    );
    await expectError(
      post(cashier, {
        lines: [{ unitPricePaise: 2560_00, gstRate: 5, description: "Cake" }],
        payments: [
          { mode: "advance", amount_paise: 1000_00, reference: "RV/9999/00042" },
          { mode: "upi", amount_paise: 1560_00 },
        ],
      }),
      /not found/,
    );
  });

  it("bills ₹2,560 at pickup with the ₹1,000 advance applied; the customer pays ₹1,560", async () => {
    const r = await post(cashier, {
      lines: [{ quantity: "1.6", unitPricePaise: 1600_00, gstRate: 5, description: "Custom cake chocolate truffle" }],
      payments: [
        { mode: "advance", amount_paise: 1000_00, reference: rv },
        { mode: "upi", amount_paise: 1560_00 },
      ],
    });
    expect(r.payload.total_paise).toBe(2560_00);
    const inv = (await db.query<any>(`select * from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect(Number(inv.amount_due_paise)).toBe(0);
    const pays = (await db.query<any>(`select mode, amount_paise, reference from public.sales_payments where invoice_id = $1 order by mode`, [r.invoice_id])).rows;
    expect(pays.map((p) => [p.mode, Number(p.amount_paise)])).toEqual([
      ["advance", 1000_00],
      ["upi", 1560_00],
    ]);

    const adj = (await db.query<any>(`select * from public.advance_adjustments where invoice_id = $1`, [r.invoice_id])).rows;
    expect(adj).toHaveLength(1);
    expect(Number(adj[0].amount_paise)).toBe(1000_00);
    expect(adj[0].kind).toBe("invoice");

    const o = (await db.query<any>(`select * from public.advance_orders where id = $1`, [orderId])).rows[0];
    expect(o.status).toBe("delivered");
    expect(o.invoice_id).toBe(r.invoice_id);
    expect(await available(orderId)).toBe(0);

    // The same advance cannot be used twice.
    await expectError(
      post(cashier, {
        lines: [{ unitPricePaise: 1000_00, gstRate: 5, description: "Again" }],
        payments: [{ mode: "advance", amount_paise: 1000_00, reference: rv }],
      }),
      /left to use/,
    );
  });

  it("cancelling the bill frees the advance and reopens the order", async () => {
    const inv = (await db.query<any>(`select invoice_id from public.advance_orders where id = $1`, [orderId])).rows[0].invoice_id;
    await asUser(db, owner, (s) => s.rpc("cancel_sales_invoice", { p_invoice_id: inv, p_reason: "Wrong weight" }));
    const o = (await db.query<any>(`select * from public.advance_orders where id = $1`, [orderId])).rows[0];
    expect(o.status).toBe("ready");
    expect(o.invoice_id).toBeNull();
    expect(await available(orderId)).toBe(1000_00);
    const reg = (await db.query<any>(`select event, amount_paise from public.advance_gst_register where order_id = $1 order by event`, [orderId])).rows;
    expect(reg.map((x) => [x.event, Number(x.amount_paise)])).toEqual([
      ["adjusted", 1000_00],
      ["adjustment_reversed", -1000_00],
      ["received", 1000_00],
    ]);
  });

  it("an advance bigger than the bill: part is used, the rest refunded on a refund voucher", async () => {
    const r = await post(cashier, {
      lines: [{ unitPricePaise: 800_00, gstRate: 5, description: "Small cake" }],
      payments: [{ mode: "advance", amount_paise: 800_00, reference: rv }],
    });
    expect(r.invoice_id).toBeTruthy();
    expect(await available(orderId)).toBe(200_00);
    // A cashier cannot give money back; a manager can.
    await expectError(
      asUser(db, cashier, (s) => s.rpc("refund_advance", { p_order_id: orderId, p: JSON.stringify({ amount_paise: 200_00, mode: "cash", client_uuid: randomUUID() }) })),
      /Not allowed/,
    );
    const key = randomUUID();
    const out = await asUser(db, manager, (s) =>
      s.rpc("refund_advance", { p_order_id: orderId, p: JSON.stringify({ amount_paise: 200_00, mode: "cash", client_uuid: key }) }),
    );
    expect(out.vouchers).toHaveLength(1);
    expect(out.vouchers[0].voucher_number).toBe(`RF/${fy}/00001`);
    // Retried: nothing new.
    const again = await asUser(db, manager, (s) =>
      s.rpc("refund_advance", { p_order_id: orderId, p: JSON.stringify({ amount_paise: 200_00, mode: "cash", client_uuid: key }) }),
    );
    expect(again.vouchers[0].voucher_number).toBe(`RF/${fy}/00001`);
    expect(await available(orderId)).toBe(0);
    const rf = (await db.query<any>(`select * from public.advance_vouchers where kind = 'refund' and order_id = $1`, [orderId])).rows;
    expect(rf).toHaveLength(1);
    expect(rf[0].against_voucher_id).toBeTruthy();
  });
});

describe("C14: team lunch booking (service: GST on the advance)", () => {
  let bookingId: string;
  let rv: string;
  let thaliId: string;
  let tableId: string;

  beforeAll(async () => {
    thaliId = await createDish(db, biz, { name: "Team lunch package", sale_price_paise: 650_00, gst_rate: 5, price_includes_tax: false });
    const t = await db.query<{ id: string }>(
      `insert into public.dining_tables (business_id, outlet_id, name, seats) values ($1, $2, 'T7', 8) returning id`,
      [biz.id, biz.outletId],
    );
    tableId = t.rows[0].id;
  });

  it("a waiter can book a table but not take money", async () => {
    await expectError(
      saveOrder(captain, {
        client_uuid: randomUUID(),
        outlet_id: biz.outletId,
        kind: "booking",
        supply_kind: "service",
        service_gst_rate: 5,
        customer: { name: "Acme HR" },
        due_at: tomorrow(),
        items: [],
        advance: { amount_paise: 100_00, mode: "upi", client_uuid: randomUUID() },
      }),
      /cannot take money/,
    );
    // Not a pre-order either.
    await expectError(saveOrder(captain, cakeOrder({ advance: null })), /Not allowed/);
  });

  it("₹5,000 advance inclusive of 5% GST: taxable ₹4,761.90 + CGST ₹119.05 + SGST ₹119.05", async () => {
    const r = await saveOrder(manager, {
      client_uuid: randomUUID(),
      outlet_id: biz.outletId,
      kind: "booking",
      supply_kind: "service",
      service_gst_rate: 5,
      customer: { name: "Acme HR", gstin: "29AAACA1234A1Z5" },
      due_at: tomorrow(),
      party_size: 25,
      fulfilment: "dine_in",
      estimate_paise: 17062_50,
      items: [{ product_id: thaliId, quantity: "25", unit_price_paise: 650_00, gst_rate: 5, price_includes_tax: false }],
      table_ids: [tableId],
      advance: { amount_paise: 5000_00, mode: "upi", client_uuid: randomUUID() },
    });
    bookingId = r.id;
    rv = r.voucher_number as string;
    const v = (await db.query<any>(`select * from public.advance_vouchers where id = $1`, [r.voucher_id])).rows[0];
    expect(Number(v.gst_rate)).toBe(5);
    expect(Number(v.taxable_paise)).toBe(4761_90);
    expect(Number(v.cgst_paise)).toBe(119_05);
    expect(Number(v.sgst_paise)).toBe(119_05);
    expect(Number(v.igst_paise)).toBe(0);
    // Restaurant service: place of supply stays the outlet's state even for a Karnataka GSTIN.
    expect(v.place_of_supply_state).toBe("27");
    expect(v.is_inter_state).toBe(false);
  });

  it("refuses a second booking on the same table at the same time", async () => {
    await expectError(
      saveOrder(manager, {
        client_uuid: randomUUID(),
        outlet_id: biz.outletId,
        kind: "booking",
        supply_kind: "service",
        service_gst_rate: 5,
        customer: { name: "Clash" },
        due_at: tomorrow(),
        items: [],
        table_ids: [tableId],
      }),
      /already booked/,
    );
  });

  it("seats the booking: opens the table order with the package loaded", async () => {
    const r = await asUser(db, captain, (s) => s.rpc("seat_booking", { p_order_id: bookingId, p_client_uuid: randomUUID() }));
    expect(r.order_id).toBeTruthy();
    expect(r.items_added).toBe(true);
    const order = (await db.query<any>(`select * from public.orders where id = $1`, [r.order_id])).rows[0];
    expect(order.table_id).toBe(tableId);
    expect(order.guests).toBe(25);
    const items = (await db.query<any>(`select product_id, quantity from public.order_items where order_id = $1`, [r.order_id])).rows;
    expect(items.map((i) => [i.product_id, Number(i.quantity)])).toEqual([[thaliId, 25]]);
    const b = (await db.query<any>(`select status, restaurant_order_id from public.advance_orders where id = $1`, [bookingId])).rows[0];
    expect(b.status).toBe("ready");
    expect(b.restaurant_order_id).toBe(r.order_id);
    // Seating again hands back the same order.
    const again = await asUser(db, captain, (s) => s.rpc("seat_booking", { p_order_id: bookingId, p_client_uuid: randomUUID() }));
    expect(again.order_id).toBe(r.order_id);
  });

  it("final bill ₹21,420 with the advance adjusted: balance ₹16,420; 11B carries the ₹238.10 tax", async () => {
    const r = await post(manager, {
      lines: [
        { quantity: 28, unitPricePaise: 650_00, gstRate: 5, priceIncludesTax: false, description: "Team lunch package" },
        { quantity: 2, unitPricePaise: 350_00, gstRate: 5, priceIncludesTax: false, description: "Kids plate" },
        { quantity: 10, unitPricePaise: 150_00, gstRate: 5, priceIncludesTax: false, description: "Mocktail" },
      ],
      payments: [
        { mode: "advance", amount_paise: 5000_00, reference: rv },
        { mode: "card", amount_paise: 16420_00 },
      ],
    });
    expect(r.payload.taxable_paise).toBe(20400_00);
    expect(r.payload.cgst_paise + r.payload.sgst_paise).toBe(1020_00);
    expect(r.payload.total_paise).toBe(21420_00);
    const adj = (await db.query<any>(`select * from public.advance_adjustments where invoice_id = $1`, [r.invoice_id])).rows[0];
    expect(Number(adj.cgst_paise) + Number(adj.sgst_paise)).toBe(238_10);
    expect(Number(adj.taxable_paise)).toBe(4761_90);

    const reg = (
      await db.query<any>(
        `select event, sum(taxable_paise)::bigint as taxable, sum(cgst_paise + sgst_paise)::bigint as tax
         from public.advance_gst_register where order_id = $1 group by event order by event`,
        [bookingId],
      )
    ).rows;
    expect(reg.map((x) => [x.event, Number(x.taxable), Number(x.tax)])).toEqual([
      ["adjusted", 4761_90, 238_10],
      ["received", 4761_90, 238_10],
    ]);
  });
});

describe("cancelling with a partial refund (refund voucher, rest kept)", () => {
  it("service advance: refund ₹2,500 of ₹5,000 reverses half the tax, ₹2,500 is kept", async () => {
    const r = await saveOrder(manager, {
      client_uuid: randomUUID(),
      outlet_id: biz.outletId,
      kind: "booking",
      supply_kind: "service",
      service_gst_rate: 5,
      customer: { name: "Birthday party" },
      due_at: new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString(),
      party_size: 12,
      items: [],
      advance: { amount_paise: 5000_00, mode: "cash", client_uuid: randomUUID() },
    });
    await expectError(
      asUser(db, cashier, (s) =>
        s.rpc("cancel_advance_order", { p_order_id: r.id, p: JSON.stringify({ refund_paise: 2500_00, mode: "cash", reason: "Party called off", client_uuid: randomUUID() }) }),
      ),
      /Ask a manager/,
    );
    const out = await asUser(db, manager, (s) =>
      s.rpc("cancel_advance_order", {
        p_order_id: r.id,
        p: JSON.stringify({ refund_paise: 2500_00, mode: "cash", reason: "Party called off", client_uuid: randomUUID() }),
      }),
    );
    expect(Number(out.refunded_paise)).toBe(2500_00);
    expect(Number(out.kept_paise)).toBe(2500_00);
    const rf = (await db.query<any>(`select * from public.advance_vouchers where order_id = $1 and kind = 'refund'`, [r.id])).rows[0];
    expect(Number(rf.amount_paise)).toBe(2500_00);
    expect(Number(rf.cgst_paise) + Number(rf.sgst_paise)).toBe(119_06); // CGST = SGST 59.53, each half in proportion
    expect(Number(rf.taxable_paise) + Number(rf.cgst_paise) + Number(rf.sgst_paise)).toBe(2500_00);
    const kept = (await db.query<any>(`select * from public.advance_adjustments where order_id = $1 and kind = 'kept'`, [r.id])).rows[0];
    expect(Number(kept.amount_paise)).toBe(2500_00);
    // Kept + refunded add back up to the receipt, tax included.
    expect(Number(kept.cgst_paise) + Number(kept.sgst_paise) + Number(rf.cgst_paise) + Number(rf.sgst_paise)).toBe(238_10);
    expect(await available(r.id)).toBe(0);
    const o = (await db.query<any>(`select status, cancel_reason from public.advance_orders where id = $1`, [r.id])).rows[0];
    expect(o.status).toBe("cancelled");
    expect(o.cancel_reason).toBe("Party called off");

    // Money view: + cash in, − cash out.
    const money = (await db.query<any>(`select kind, mode, amount_paise from public.advance_money_movements where order_id = $1 order by created_at`, [r.id])).rows;
    expect(money.map((m) => [m.kind, m.mode, Number(m.amount_paise)])).toEqual([
      ["receipt", "cash", 5000_00],
      ["refund", "cash", -2500_00],
    ]);

    // A cancelled order's advance cannot be used on a bill.
    const rv = (await db.query<any>(`select voucher_number from public.advance_vouchers where order_id = $1 and kind = 'receipt'`, [r.id])).rows[0].voucher_number;
    await expectError(
      post(manager, {
        lines: [{ unitPricePaise: 100_00, gstRate: 5, description: "x" }],
        payments: [{ mode: "advance", amount_paise: 100_00, reference: rv }],
      }),
      /cancelled/,
    );
  });

  it("composition shop: never any tax on a service advance", async () => {
    const compOwner = await createUser(db, "owner@comp.in", "Comp");
    const comp = await createBusiness(db, compOwner, { scheme: "composition", prefix: "C", name: "Comp Eatery" });
    const r = await asUser(db, compOwner, (s) =>
      s.rpc("save_advance_order", {
        p: JSON.stringify({
          client_uuid: randomUUID(),
          outlet_id: comp.outletId,
          kind: "booking",
          supply_kind: "service",
          service_gst_rate: 5,
          customer: { name: "Party" },
          due_at: tomorrow(),
          items: [],
          advance: { amount_paise: 1000_00, mode: "cash", client_uuid: randomUUID() },
        }),
      }),
    );
    const v = (await db.query<any>(`select * from public.advance_vouchers where id = $1`, [r.voucher_id])).rows[0];
    expect(Number(v.taxable_paise)).toBe(1000_00);
    expect(Number(v.gst_rate)).toBe(0);
  });
});

describe("who can see and change advances", () => {
  it("another business sees nothing and cannot touch the order", async () => {
    const rows = await asUser(db, stranger, (s) => s.query(`select id from public.advance_orders`));
    expect(rows).toHaveLength(0);
    const vouchers = await asUser(db, stranger, (s) => s.query(`select id from public.advance_vouchers`));
    expect(vouchers).toHaveLength(0);
    const reg = await asUser(db, stranger, (s) => s.query(`select * from public.advance_gst_register`));
    expect(reg).toHaveLength(0);
    const anyOrder = (await db.query<any>(`select id from public.advance_orders where business_id = $1 and status <> 'cancelled' limit 1`, [biz.id])).rows[0];
    await expectError(
      asUser(db, stranger, (s) => s.rpc("take_advance_payment", { p_order_id: anyOrder.id, p: JSON.stringify({ amount_paise: 100, mode: "cash", client_uuid: randomUUID() }) })),
      /Not allowed/,
    );
    await expectError(
      asUser(db, stranger, (s) => s.rpc("save_advance_order", { p: JSON.stringify({ ...cakeOrder({ advance: null }), outlet_id: biz.outletId }) })),
      /Not allowed/,
    );
    // An advance of business A cannot pay a bill of business B.
    const rv = (await db.query<any>(`select voucher_number from public.advance_vouchers where business_id = $1 and kind = 'receipt' limit 1`, [biz.id])).rows[0].voucher_number;
    await expectError(
      post(
        stranger,
        { lines: [{ unitPricePaise: 100_00, gstRate: 5, description: "x" }], payments: [{ mode: "advance", amount_paise: 100_00, reference: rv }] },
        other,
      ),
      /not found/,
    );
  });

  it("staff of the shop, including the kitchen, can read orders; nobody writes the tables directly", async () => {
    for (const user of [cashier, captain, kitchen, manager]) {
      const rows = await asUser(db, user, (s) => s.query(`select id from public.advance_orders`));
      expect(rows.length).toBeGreaterThan(0);
    }
    await expectError(
      asUser(db, owner, (s) =>
        s.query(`insert into public.advance_orders (business_id, outlet_id, order_no, kind, supply_kind, customer_name, due_at, client_uuid)
                 values ($1, $2, 999, 'preorder', 'goods', 'X', now(), gen_random_uuid())`, [biz.id, biz.outletId]),
      ),
      /permission denied/,
    );
    await expectError(asUser(db, owner, (s) => s.query(`update public.advance_vouchers set amount_paise = 1`)), /permission denied/);
    await expectError(asAnon(db, (s) => s.query(`select id from public.advance_orders`)), /permission denied/);
  });

  it("vouchers can never be edited, even by the server", async () => {
    await expectError(asService(db, (s) => s.query(`update public.advance_vouchers set amount_paise = amount_paise + 1`)), /append-only/);
  });
});
