import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, makeRestaurant, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// D19 / D01 / D09 (20261221010100_outlet_gst.sql): GST on food per outlet, a shelf item served at a
// table at its served price, and unit prices with fractions of a paisa.
let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let hotelOutlet: string;
let coke: string, cappuccino: string, tablet: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

function payload(lines: (PayloadLine & { meta?: Record<string, unknown>; exact?: number })[], outletId = biz.outletId) {
  const p: any = buildInvoicePayload({ businessId: biz.id, outletId, lines, roundOff: true, sellerState: "30" });
  p.items = p.items.map((item: any, i: number) => ({
    ...item,
    ...(lines[i].meta ? { meta: lines[i].meta } : {}),
    ...(lines[i].exact !== undefined ? { unit_price_paise: Math.round(lines[i].exact!), unit_price_exact_paise: lines[i].exact } : {}),
  }));
  return p;
}

async function orderItem(outletId: string, hsn: string, isShelf = false) {
  const order = randomUUID();
  await db.query(
    `insert into public.orders (id, business_id, outlet_id, order_no, order_type, channel, status, client_uuid)
     values ($1, $2, $3, (select coalesce(max(order_no), 0) + 1 from public.orders), 'dine_in', 'captain', 'open', $4)`,
    [order, biz.id, outletId, randomUUID()],
  );
  const row = await db.query<any>(
    `insert into public.order_items (order_id, business_id, outlet_id, product_id, name, unit_price_paise, price_includes_tax,
                                     gst_rate, hsn_code, unit_code, quantity, is_shelf)
     values ($1, $2, $3, $4, 'Cappuccino', 20000, false, 5, $5, 'NOS', 2, $6) returning id, gst_rate`,
    [order, biz.id, outletId, cappuccino, hsn, isShelf],
  );
  return { order, item: row.rows[0] };
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "og-owner@test.dev");
  cashier = await createUser(db, "og-cashier@test.dev");
  outsider = await createUser(db, "og-outsider@test.dev");
  biz = await createBusiness(db, owner, { name: "Brew Theory Hospitality", gstin: "30AAJFB3031A1ZI", stateCode: "30" });
  other = await createBusiness(db, outsider, { name: "Other Cafe", gstin: "30AAJFO3031A1ZI", stateCode: "30", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  hotelOutlet = (await db.query<{ id: string }>(`insert into public.outlets (business_id, name, state_code) values ($1, 'Assagao Boutique Stay cafe', '30') returning id`, [biz.id])).rows[0].id;
  await db.query(
    `insert into public.invoice_series (business_id, outlet_id, document_type, prefix, financial_year) values ($1, $2, 'invoice', 'B', public.financial_year(public.ist_today()))`,
    [biz.id, hotelOutlet],
  );
  await makeRestaurant(db, biz);
  await makeRestaurant(db, biz, { outletId: hotelOutlet });
  coke = await createProduct(db, biz, { name: "Coke 300 ml can", gst_rate: 40, hsn_code: "22021010", sale_price_paise: 40_00, opening: 48 });
  await db.query(`update public.products set served_price_paise = 6000 where id = $1`, [coke]);
  cappuccino = await createProduct(db, biz, { name: "Cappuccino", gst_rate: 5, hsn_code: "996331", sale_price_paise: 200_00, price_includes_tax: false, track_inventory: false });
  tablet = await createProduct(db, biz, { name: "Paracetamol 650 (tablet)", gst_rate: 5, hsn_code: "3004", sale_price_paise: 206, opening: 300 });
  await db.query(`update public.products set sale_price_exact_paise = 206.27 where id = $1`, [tablet]);
}, 600_000);

describe("GST on food per outlet (D19)", () => {
  it("only the owner sets it; another business cannot", async () => {
    await expectError(rpc(cashier, "set_outlet_restaurant_gst", { p_outlet_id: hotelOutlet, p_rate: 18 }), /not allowed/i);
    await expectError(rpc(outsider, "set_outlet_restaurant_gst", { p_outlet_id: hotelOutlet, p_rate: 18 }), /not allowed/i);
    await expectError(rpc(owner, "set_outlet_restaurant_gst", { p_outlet_id: hotelOutlet, p_rate: 12 }), /5 % or 18 %/);
  });

  it("new and running food lines at the hotel café take 18 %, the standalone café keeps 5 %, shelf goods keep theirs", async () => {
    const running = await orderItem(hotelOutlet, "996331");
    expect(Number(running.item.gst_rate)).toBe(5);
    await rpc(owner, "set_outlet_restaurant_gst", { p_outlet_id: hotelOutlet, p_rate: 18 });
    await rpc(owner, "set_outlet_restaurant_gst", { p_outlet_id: biz.outletId, p_rate: 5 });
    const rerated = (await db.query<any>(`select gst_rate from public.order_items where id = $1`, [running.item.id])).rows[0];
    expect(Number(rerated.gst_rate)).toBe(18);
    expect(Number((await orderItem(hotelOutlet, "996331")).item.gst_rate)).toBe(18);
    expect(Number((await orderItem(biz.outletId, "996331")).item.gst_rate)).toBe(5);
    // Outdoor catering and packed shelf goods are not restaurant service at the premises.
    expect(Number((await orderItem(hotelOutlet, "996334")).item.gst_rate)).toBe(5);
    expect(Number((await orderItem(hotelOutlet, "996331", true)).item.gst_rate)).toBe(5);
    const audit = await db.query(`select 1 from public.audit_log where action = 'outlet.restaurant_gst' and business_id = $1`, [biz.id]);
    expect(audit.rows.length).toBe(2);
  });

  it("the hotel café bill: ₹750 + CGST 67.50 + SGST 67.50 = ₹885", async () => {
    const r = await asService(db, (s) =>
      s.rpc<any>("post_sales_invoice_trade", {
        p_actor: cashier,
        p: JSON.stringify(payload([
          { productId: cappuccino, unitPricePaise: 200_00, gstRate: 18, priceIncludesTax: false, quantity: 2, hsnCode: "996331" },
          { productId: null, description: "Club sandwich", unitPricePaise: 350_00, gstRate: 18, priceIncludesTax: false, hsnCode: "996331" },
        ], hotelOutlet)),
      }),
    );
    const inv = (await db.query<any>(`select cgst_paise, sgst_paise, total_paise from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect([inv.cgst_paise, inv.sgst_paise, inv.total_paise].map(Number)).toEqual([67_50, 67_50, 885_00]);
  });
});

describe("the same Coke two ways (D01)", () => {
  it("a cashier may bill the served Coke at its served price, as restaurant service, stock from the same item", async () => {
    const before = Number((await db.query<any>(`select quantity from public.stock_levels where product_id = $1 and outlet_id = $2`, [coke, biz.outletId])).rows[0].quantity);
    const r = await asService(db, (s) =>
      s.rpc<any>("post_sales_invoice_trade", {
        p_actor: cashier,
        p: JSON.stringify(payload([
          { productId: coke, unitPricePaise: 60_00, gstRate: 5, hsnCode: "996331", meta: { restaurant_service: true } },
          { productId: coke, unitPricePaise: 40_00, gstRate: 40, hsnCode: "22021010", quantity: 2 },
        ])),
      }),
    );
    const lines = (await db.query<any>(`select hsn_code, gst_rate, unit_price_paise, meta from public.sales_invoice_items where invoice_id = $1 order by line_no`, [r.invoice_id])).rows;
    expect(lines.map((l: any) => [l.hsn_code, Number(l.gst_rate), Number(l.unit_price_paise)])).toEqual([
      ["996331", 5, 6000],
      ["22021010", 40, 4000],
    ]);
    expect(lines[0].meta).toEqual({ restaurant_service: true });
    const after = Number((await db.query<any>(`select quantity from public.stock_levels where product_id = $1 and outlet_id = $2`, [coke, biz.outletId])).rows[0].quantity);
    expect(before - after).toBe(3);
  });

  it("the served price only goes with restaurant service; any other price is a price change", async () => {
    await expectError(
      asService(db, (s) => s.rpc("post_sales_invoice_trade", { p_actor: cashier, p: JSON.stringify(payload([{ productId: coke, unitPricePaise: 60_00, gstRate: 40, hsnCode: "22021010" }])) })),
      /not allowed to change the price/i,
    );
    await expectError(
      asService(db, (s) =>
        s.rpc("post_sales_invoice_trade", {
          p_actor: cashier,
          p: JSON.stringify(payload([{ productId: coke, unitPricePaise: 55_00, gstRate: 5, hsnCode: "996331", meta: { restaurant_service: true } }])),
        }),
      ),
      /not allowed to change the price/i,
    );
  });
});

describe("prices below a paisa (D09)", () => {
  it("10 tablets at ₹2.0627 = ₹20.63, stored with the exact price", async () => {
    const r = await asService(db, (s) =>
      s.rpc<any>("post_sales_invoice_trade", {
        p_actor: cashier,
        p: JSON.stringify(payload([{ productId: tablet, unitPricePaise: 206.27, gstRate: 5, hsnCode: "3004", quantity: 10, exact: 206.27 }])),
      }),
    );
    const line = (await db.query<any>(`select unit_price_paise, unit_price_exact_paise, total_paise from public.sales_invoice_items where invoice_id = $1`, [r.invoice_id])).rows[0];
    expect([line.unit_price_paise, line.unit_price_exact_paise, line.total_paise].map(Number)).toEqual([206, 206.27, 20_63]);
  });

  it("refuses an exact price that does not round to the unit price, or a cashier's own fraction", async () => {
    const bad = payload([{ productId: tablet, unitPricePaise: 206.27, gstRate: 5, hsnCode: "3004", quantity: 10, exact: 206.27 }]);
    bad.items[0].unit_price_paise = 207;
    await expectError(asService(db, (s) => s.rpc("post_sales_invoice_trade", { p_actor: cashier, p: JSON.stringify(bad) })), /unit price is not valid/i);
    await expectError(
      asService(db, (s) =>
        s.rpc("post_sales_invoice_trade", {
          p_actor: cashier,
          p: JSON.stringify(payload([{ productId: tablet, unitPricePaise: 206.31, gstRate: 5, hsnCode: "3004", quantity: 10, exact: 206.31 }])),
        }),
      ),
      /not allowed to change the price/i,
    );
    expect(other.id).toBeTruthy();
  });

  it("a price changed by a screen that does not know the exact price drops the old fraction", async () => {
    const extra = await createProduct(db, biz, { name: "Cetirizine (tablet)", gst_rate: 5, hsn_code: "3004", sale_price_paise: 206 });
    await db.query(`update public.products set sale_price_exact_paise = 206.27 where id = $1`, [extra]);
    // A bulk price edit sets only sale_price_paise: no constraint error, the exact price goes.
    await db.query(`update public.products set sale_price_paise = 250 where id = $1`, [extra]);
    let row = (await db.query<any>(`select sale_price_paise, sale_price_exact_paise from public.products where id = $1`, [extra])).rows[0];
    expect([Number(row.sale_price_paise), row.sale_price_exact_paise]).toEqual([250, null]);
    // The product form sends both: kept.
    await db.query(`update public.products set sale_price_paise = 206, sale_price_exact_paise = 206.27 where id = $1`, [extra]);
    row = (await db.query<any>(`select sale_price_exact_paise from public.products where id = $1`, [extra])).rows[0];
    expect(Number(row.sale_price_exact_paise)).toBe(206.27);
    // An exact price that does not round to the price is dropped, not stored.
    await db.query(`update public.products set sale_price_exact_paise = 299.5 where id = $1`, [extra]);
    row = (await db.query<any>(`select sale_price_exact_paise from public.products where id = $1`, [extra])).rows[0];
    expect(row.sale_price_exact_paise).toBeNull();
  });
});
