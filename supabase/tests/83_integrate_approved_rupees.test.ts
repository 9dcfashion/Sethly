import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { expectedLineRate, isServedLine } from "@/lib/gst/outlet";
import { computeOrderBill, orderBillOptions, type BillItem } from "@/lib/restaurant/bill";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, makeRestaurant, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/*
 * Wave 2 integration (20261221090300):
 *   * the rupees a manager approved for a POS discount are checked in the database too: a bill
 *     whose discount grew past them is refused unless the cashier's own limit covers it;
 *   * a dine-in order with a Coke served at the table settles at a hotel café (18 %): the bill
 *     the settle screen builds (computeOrderBill with the outlet's rate) passes the app's rate
 *     check and the database posts it as restaurant service.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

let db: Db;
let shop: TestBusiness, owner: string, manager: string, cashier: string;
let cake: string, patty: string;

function service<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  return asService(db, (s) => s.rpc<T>(fn, args));
}

async function hintOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (e) {
    return (e as { hint?: string }).hint ?? (e as Error).message;
  }
  throw new Error("Expected the call to fail");
}

async function approve(cart: string, paise: number, percent = 10): Promise<string> {
  const r = await service<Row>("grant_manager_approval", {
    p_actor: cashier,
    p: JSON.stringify({ business_id: shop.id, outlet_id: shop.outletId, approver_id: manager, kind: "discount", percent, amount_paise: paise, document_type: "cart", document_ref: cart }),
    p_pin_ok: true,
  });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.approval_id;
}

function cakeBill(cart: string, cakeDiscount: number, pattyDiscount: number) {
  const lines: PayloadLine[] = [
    { productId: cake, unitPricePaise: 900_00, gstRate: 5, hsnCode: "190590", description: "Black forest cake", discountPaise: cakeDiscount },
    { productId: patty, unitPricePaise: 30_00, quantity: 36, gstRate: 5, hsnCode: "190590", description: "Veg patty", discountPaise: pattyDiscount },
  ];
  const p: Row = buildInvoicePayload({ businessId: shop.id, outletId: shop.outletId, lines, clientUuid: cart });
  p.payments = [{ mode: "card", amount_paise: p.total_paise }];
  return p;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@bakery.test", "Mrs Kapoor");
  manager = await createUser(db, "manager@bakery.test", "Sethi");
  cashier = await createUser(db, "cashier@bakery.test", "Vicky");
  shop = await createBusiness(db, owner, { name: "Kapoor Bakery", prefix: "B" });
  await addMember(db, shop, manager, "manager");
  await addMember(db, shop, cashier, "cashier");
  await service("set_staff_pin", { p_actor: owner, p_business_id: shop.id, p_user_id: manager, p_pin_hash: "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef" });
  cake = await createProduct(db, shop, { name: "Black forest cake", gst_rate: 5, hsn_code: "190590", sale_price_paise: 900_00, opening: 10 });
  patty = await createProduct(db, shop, { name: "Veg patty", gst_rate: 5, hsn_code: "190590", sale_price_paise: 30_00, opening: 100 });
});

describe("the rupees a manager approved (D23)", () => {
  it("refuses a bill whose discount grew past the approved ₹162, and posts one within it", async () => {
    const cart = randomUUID();
    const approval = await approve(cart, 162_00);
    // ₹90 on the cake + ₹108 on 36 patties = ₹198 > ₹162 (and 10 % is above Vicky's own limit).
    const over = service("post_sales_invoice_approved", { p_actor: cashier, p: JSON.stringify(cakeBill(cart, 90_00, 108_00)), p_approval_id: approval });
    await expect(over).rejects.toThrow(/₹198\.00, more than the ₹162\.00 the manager approved/);
    expect(await hintOf(service("post_sales_invoice_approved", { p_actor: cashier, p: JSON.stringify(cakeBill(cart, 90_00, 108_00)), p_approval_id: approval }))).toBe(
      "discount_over_limit",
    );
    // The refused attempt did not spend the approval: within ₹162 it posts.
    const ok = await service<Row>("post_sales_invoice_approved", { p_actor: cashier, p: JSON.stringify(cakeBill(cart, 90_00, 72_00)), p_approval_id: approval });
    expect(ok.invoice_id).toBeTruthy();
  });

  it("an approval without a rupee cap (or the owner's own limit) is not limited by it", async () => {
    const cart = randomUUID();
    const r = await service<Row>("grant_manager_approval", {
      p_actor: cashier,
      p: JSON.stringify({ business_id: shop.id, outlet_id: shop.outletId, approver_id: manager, kind: "discount", percent: 10, document_type: "cart", document_ref: cart }),
      p_pin_ok: true,
    });
    const ok = await service<Row>("post_sales_invoice_approved", { p_actor: cashier, p: JSON.stringify(cakeBill(cart, 90_00, 108_00)), p_approval_id: r.approval_id });
    expect(ok.invoice_id).toBeTruthy();
  });
});

describe("a Coke served at the table settles at a hotel café (D01 + D19)", () => {
  it("the settle bill uses the outlet's 18 %, passes the app's rate check and posts as restaurant service", async () => {
    const cafe = await createBusiness(db, owner, { name: "Boutique Stay Cafe", prefix: "C", gstin: "30AAJFB3031A1ZI", stateCode: "30" });
    await makeRestaurant(db, cafe);
    const coke = await createProduct(db, cafe, { name: "Coke 300 ml can", gst_rate: 40, hsn_code: "22021010", sale_price_paise: 40_00, opening: 24 });
    await db.query(`update public.products set served_price_paise = 6000 where id = $1`, [coke]);
    await asUser(db, owner, (s) => s.rpc("set_outlet_restaurant_gst", { p_outlet_id: cafe.outletId, p_rate: 18 }));
    const outletRate = 18;

    const items: BillItem[] = [
      {
        id: randomUUID(), product_id: coke, name: "Coke 300 ml can", unit_price_paise: 60_00, price_includes_tax: true, gst_rate: 40,
        cess_rate: 0, hsn_code: "22021010", unit_code: "NOS", quantity: 1, status: "served", bill_no: 1, is_comp: false,
        is_shelf: true, restaurant_service: true,
      },
    ];
    const order = { discount: null, service_charge_percent: 0 } as any;
    const bill = computeOrderBill(items, orderBillOptions(order, { gst_scheme: "regular", round_off_enabled: true }, { restaurantServiceGstRate: outletRate }));
    const [l] = bill.lines;
    expect([l.hsn_code, l.gst_rate, isServedLine(l.meta)]).toEqual(["996331", 18, true]);
    // lib/sales/post.ts accepts it: the rate it expects for a served shelf item is the outlet's.
    expect(expectedLineRate({ ownRate: 40, hsn: l.hsn_code, served: true, outletRate })).toBe(l.gst_rate);

    const p: Row = buildInvoicePayload({
      businessId: cafe.id,
      outletId: cafe.outletId,
      sellerState: "30",
      lines: bill.lines.map((x) => ({ productId: x.product_id, description: x.description, unitPricePaise: x.unit_price_paise, gstRate: x.gst_rate, hsnCode: x.hsn_code ?? undefined, quantity: x.quantity })),
    });
    p.items = p.items.map((it: Row, i: number) => ({ ...it, unit_code: bill.lines[i].unit_code, ...(bill.lines[i].meta ? { meta: bill.lines[i].meta } : {}) }));
    expect(p.total_paise).toBe(bill.totals.totalPaise);
    p.payments = [{ mode: "upi", amount_paise: p.total_paise }];
    const r = await service<Row>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) });
    const line = (await db.query<Row>(`select hsn_code, gst_rate, meta from public.sales_invoice_items where invoice_id = $1`, [r.invoice_id])).rows[0];
    expect([line.hsn_code, Number(line.gst_rate), line.meta.restaurant_service]).toEqual(["996331", 18, true]);
  });
});
