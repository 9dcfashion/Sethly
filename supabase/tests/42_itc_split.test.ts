import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// D30 month-end ITC split for a "Both" outlet (20261221010200_itc_split.sql), at the case's numbers:
// Coke 480 (300 shelf, 150 served, 30 left), cookies 200 (170 sold, 12 expired), beans 20 kg (15 kg brewed,
// 4 kg into retail packs), rent + POS subscription common; turnover restaurant ₹6,20,000 / goods ₹1,80,000.
let db: Db;
let owner: string, accountant: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let coke: string, cookies: string, beans: string, beanPack: string, cappuccino: string, otherGoods: string;
let period: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function sell(lines: (PayloadLine & { meta?: Record<string, unknown> })[]) {
  const p: any = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines, roundOff: true });
  p.items = p.items.map((item: any, i: number) => (lines[i].meta ? { ...item, meta: lines[i].meta } : item));
  return asService(db, (s) => s.rpc<any>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) }));
}

function purchaseLine(productId: string | null, description: string, qty: number, taxable: number, rate: number) {
  const half = Math.round((taxable * rate) / 200);
  return {
    product_id: productId, description, hsn_code: productId ? "2202" : "9972", quantity: String(qty), unit_code: "PCS",
    rate_paise: Math.round(taxable / qty), price_includes_tax: false, discount_paise: 0, taxable_paise: taxable,
    gst_rate: rate, cess_rate: 0, cgst_paise: half, sgst_paise: half, igst_paise: 0, cess_paise: 0, total_paise: taxable + 2 * half,
  };
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "itc-owner@test.dev");
  accountant = await createUser(db, "itc-accountant@test.dev");
  outsider = await createUser(db, "itc-outsider@test.dev");
  biz = await createBusiness(db, owner, { name: "Cafe Mocha and Mart" });
  other = await createBusiness(db, outsider, { name: "Other Mart", gstin: "27AAACO0000A1Z5", prefix: "O" });
  await addMember(db, biz, accountant, "manager");
  await db.query(`update public.businesses set business_type = 'both' where id = $1`, [biz.id]);
  period = (await db.query<{ d: string }>(`select to_char(date_trunc('month', public.ist_today()), 'YYYY-MM-DD') as d`)).rows[0].d;

  coke = await createProduct(db, biz, { name: "Coke 300 ml can", gst_rate: 40, hsn_code: "22021010", sale_price_paise: 30_00, price_includes_tax: false });
  await db.query(`update public.products set served_price_paise = 6000 where id = $1`, [coke]);
  cookies = await createProduct(db, biz, { name: "Cookies", gst_rate: 5, hsn_code: "19053100", sale_price_paise: 100_00, price_includes_tax: false });
  beans = await createProduct(db, biz, { name: "Coffee beans", gst_rate: 5, hsn_code: "0901", sale_price_paise: 1200_00, price_includes_tax: false });
  beanPack = await createProduct(db, biz, { name: "Beans 250 g pack", gst_rate: 5, hsn_code: "0901", sale_price_paise: 400_00, price_includes_tax: false });
  cappuccino = await createProduct(db, biz, { name: "Cappuccino", gst_rate: 5, hsn_code: "996331", sale_price_paise: 611_000_00, price_includes_tax: false, track_inventory: false });
  otherGoods = await createProduct(db, biz, { name: "Shelf goods", gst_rate: 5, hsn_code: "2106", sale_price_paise: 154_000_00, price_includes_tax: false, track_inventory: false });

  // December purchases (one bill): stock lines are traced by use, expense lines are common.
  const vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name) values ($1, $2, 'Vizag Distributors')`, [vendor, biz.id]);
  const items = [
    purchaseLine(coke, "Coke cans", 480, 12_000_00, 40),
    purchaseLine(cookies, "Cookies", 200, 16_000_00, 5),
    purchaseLine(beans, "Coffee beans", 20, 18_000_00, 5),
    purchaseLine(null, "Shop rent", 1, 60_000_00, 18),
    purchaseLine(null, "POS subscription", 1, 5_000_00, 18),
  ];
  const sum = (k: string) => items.reduce((a, i: any) => a + i[k], 0);
  const billId = await asService(db, (s) =>
    s.rpc<string>("save_purchase_bill", {
      p_actor: owner,
      p: JSON.stringify({
        id: null, business_id: biz.id, outlet_id: biz.outletId, vendor_id: vendor, vendor_invoice_number: "VD-1231",
        vendor_invoice_date: period, place_of_supply_state: "27", is_inter_state: false,
        subtotal_paise: sum("taxable_paise"), discount_paise: 0, taxable_paise: sum("taxable_paise"),
        cgst_paise: sum("cgst_paise"), sgst_paise: sum("sgst_paise"), igst_paise: 0, cess_paise: 0, round_off_paise: 0,
        total_paise: sum("total_paise"), attachment_paths: [], notes: null, items,
      }),
    }),
  );
  await rpc(owner, "post_purchase_bill", { p_bill_id: billId });

  // Sales: Coke 300 off the shelf (40 %) and 150 served at tables (restaurant service 5 %, served price ₹60).
  await sell([
    { productId: coke, unitPricePaise: 30_00, gstRate: 40, priceIncludesTax: false, quantity: 300, hsnCode: "22021010" },
    { productId: cookies, unitPricePaise: 100_00, gstRate: 5, priceIncludesTax: false, quantity: 170, hsnCode: "19053100" },
    { productId: otherGoods, unitPricePaise: 154_000_00, gstRate: 5, priceIncludesTax: false, hsnCode: "2106" },
  ]);
  const cafe = await sell([
    { productId: coke, unitPricePaise: 60_00, gstRate: 5, priceIncludesTax: false, quantity: 150, hsnCode: "996331", meta: { restaurant_service: true } },
    { productId: cappuccino, unitPricePaise: 611_000_00, gstRate: 5, priceIncludesTax: false, hsnCode: "996331" },
  ]);
  // 15 kg of beans brewed for the café bills (recipe use), 4 kg made into 16 retail packs, 12 cookies expired.
  await db.query(
    `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type, source_table, source_id)
     values ($1, $2, $3, -15, 'consumption', 'sales_invoices', $4)`,
    [biz.id, biz.outletId, beans, cafe.invoice_id],
  );
  const entry = randomUUID();
  await db.query(
    `insert into public.production_entries (id, business_id, outlet_id, entry_no, outlet_name, client_uuid) values ($1, $2, $3, 1, 'Main Shop', $4)`,
    [entry, biz.id, biz.outletId, randomUUID()],
  );
  await db.query(
    `insert into public.production_items (entry_id, business_id, line_no, product_id, product_name, quantity, unit_code) values ($1, $2, 1, $3, 'Beans 250 g pack', 16, 'PCS')`,
    [entry, biz.id, beanPack],
  );
  await db.query(
    `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type, source_table, source_id)
     values ($1, $2, $3, -4, 'production_use', 'production_entries', $4)`,
    [biz.id, biz.outletId, beans, entry],
  );
  await db.query(
    `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type, reason)
     values ($1, $2, $3, -12, 'wastage', 'expired')`,
    [biz.id, biz.outletId, cookies],
  );
}, 600_000);

describe("D30 month-end ITC split", () => {
  it("splits turnover: restaurant service 77.5 % earns no ITC", async () => {
    const s = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    expect(s.turnover).toMatchObject({ total_paise: 8_00_000_00, no_itc_paise: 6_20_000_00, exempt_paise: 0, with_itc_paise: 1_80_000_00 });
    expect(Number(s.turnover.reverse_share)).toBeCloseTo(0.775, 6);
  });

  it("traces Coke, cookies and beans by use: ₹1,500 + ₹48 + ₹675 reversed, ₹345 + ₹72 held", async () => {
    const s = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    const item = (id: string) => s.items.find((i: any) => i.product_id === id);
    const rev = (i: any) => Number(i.reverse.cgst_paise) + Number(i.reverse.sgst_paise) + Number(i.reverse.igst_paise);
    expect(rev(item(coke))).toBe(1_500_00);
    expect(item(coke)).toMatchObject({ kept_paise: 3_000_00, held_paise: 300_00 });
    expect(Number(item(coke).uses.goods)).toBe(300);
    expect(Number(item(coke).uses.restaurant)).toBe(150);
    expect(Number(item(coke).held_qty)).toBe(30);
    expect(rev(item(cookies))).toBe(48_00);
    expect(item(cookies)).toMatchObject({ written_off_paise: 48_00, held_paise: 72_00 });
    expect(rev(item(beans))).toBe(675_00);
    expect(item(beans)).toMatchObject({ kept_paise: 180_00, held_paise: 45_00 });
    expect(Number(item(beans).uses.dishes_reverse)).toBe(15);
    expect(Number(item(beans).uses.made_goods)).toBe(4);
    // CGST = SGST on every reversal.
    for (const i of s.items) expect(Number(i.reverse.cgst_paise)).toBe(Number(i.reverse.sgst_paise));
  });

  it("splits common rent and POS ITC by turnover: ₹9,067.50 reversed, total reversal ₹11,290.50", async () => {
    const s = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    expect(s.common.itc).toMatchObject({ cgst_paise: 5_850_00, sgst_paise: 5_850_00 });
    expect(Number(s.common.reverse.cgst_paise) + Number(s.common.reverse.sgst_paise)).toBe(9_067_50);
    const traced = s.items.reduce((a: number, i: any) => a + Number(i.reverse.cgst_paise) + Number(i.reverse.sgst_paise), 0);
    expect(traced + 9_067_50).toBe(11_290_50);
    expect(s.lines.filter((l: any) => l.tag === "common").map((l: any) => l.description).sort()).toEqual(["POS subscription", "Shop rent"]);
  });

  it("a line tagged common is split by turnover instead of by use, and the tag can be cleared", async () => {
    const s0 = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    const cookieLine = s0.lines.find((l: any) => l.description === "Cookies");
    await rpc(owner, "set_itc_line_tag", { p_item_id: cookieLine.id, p_tag: "common" });
    const s1 = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    expect(s1.items.find((i: any) => i.product_id === cookies)).toBeUndefined();
    expect(Number(s1.common.itc.cgst_paise)).toBe(5_850_00 + 400_00);
    await rpc(owner, "set_itc_line_tag", { p_item_id: cookieLine.id, p_tag: null });
    const s2 = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    expect(Number(s2.common.itc.cgst_paise)).toBe(5_850_00);
  });

  it("another business cannot read the split or the tags, nor tag this business's lines", async () => {
    await expectError(rpc(outsider, "itc_split", { p_business_id: biz.id, p_period: period }), /not allowed/i);
    const s = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    await expectError(rpc(outsider, "set_itc_line_tag", { p_item_id: s.lines[0].id, p_tag: "common" }), /not allowed/i);
    await rpc(owner, "set_itc_line_tag", { p_item_id: s.lines[0].id, p_tag: "by_use" });
    const seen = await asUser(db, outsider, (x) => x.query(`select id from public.itc_line_tags`));
    expect(seen).toEqual([]);
    await expectError(
      asUser(db, outsider, (x) => x.query(`insert into public.itc_line_tags (business_id, purchase_bill_item_id, tag) values ($1, $2, 'common')`, [other.id, s.lines[0].id])),
      /permission denied|row-level security/i,
    );
    // The manager-level member of the business can read it.
    const m = await rpc(accountant, "itc_split", { p_business_id: biz.id, p_period: period });
    expect(m.items.length).toBe(3);
  });
});
