import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, makeRestaurant, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// D19 month-end ITC (20261223030100_itc_outlet_tags.sql), at the case's numbers: beans ₹50,000 + 5 %
// used 40 % at the hotel café (18 % with credit) and 60 % at the standalone café (5 %, no credit);
// software ₹10,000 + 18 % common, split by turnover A ₹6,00,000 · B café ₹2,50,000 · rooms ₹3,00,000 ·
// catering ₹72,000.
let db: Db;
let owner: string, outsider: string, cashier: string;
let biz: TestBusiness, other: TestBusiness;
let hotel: string;
let beans: string;
let beansLine: string, softwareLine: string;
let period: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function sell(outletId: string, lines: PayloadLine[]) {
  const p: any = buildInvoicePayload({ businessId: biz.id, outletId, lines, roundOff: true, sellerState: "30", customer: { name: "Guest", address: "Goa", state_code: "30" } });
  return asService(db, (s) => s.rpc<any>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) }));
}

const service = (hsn: string, rate: number, taxable: number): PayloadLine => ({ productId: null, description: `SAC ${hsn}`, unitPricePaise: taxable, gstRate: rate, priceIncludesTax: false, hsnCode: hsn });

function purchaseLine(productId: string | null, description: string, qty: number, taxable: number, rate: number) {
  const half = Math.round((taxable * rate) / 200);
  return {
    product_id: productId, description, hsn_code: productId ? "0901" : "997331", quantity: String(qty), unit_code: "PCS",
    rate_paise: Math.round(taxable / qty), price_includes_tax: false, discount_paise: 0, taxable_paise: taxable,
    gst_rate: rate, cess_rate: 0, cgst_paise: half, sgst_paise: half, igst_paise: 0, cess_paise: 0, total_paise: taxable + 2 * half,
  };
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "itco-owner@test.dev");
  outsider = await createUser(db, "itco-outsider@test.dev");
  cashier = await createUser(db, "itco-cashier@test.dev");
  biz = await createBusiness(db, owner, { name: "Brew Theory Hospitality LLP", gstin: "30AAJFB3031A1ZI", stateCode: "30" });
  other = await createBusiness(db, outsider, { name: "Other Cafe", gstin: "30AAJFO3031A1ZI", stateCode: "30", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  hotel = (await db.query<{ id: string }>(`insert into public.outlets (business_id, name, state_code) values ($1, 'Assagao Boutique Stay', '30') returning id`, [biz.id])).rows[0].id;
  await db.query(`insert into public.invoice_series (business_id, outlet_id, document_type, prefix, financial_year) values ($1, $2, 'invoice', 'B', public.financial_year(public.ist_today()))`, [biz.id, hotel]);
  await makeRestaurant(db, biz);
  await makeRestaurant(db, biz, { outletId: hotel });
  await rpc(owner, "set_outlet_restaurant_gst", { p_outlet_id: biz.outletId, p_rate: 5 });
  await rpc(owner, "set_outlet_restaurant_gst", { p_outlet_id: hotel, p_rate: 18 });
  period = (await db.query<{ d: string }>(`select to_char(date_trunc('month', public.ist_today()), 'YYYY-MM-DD') as d`)).rows[0].d;

  // The month's turnover.
  await sell(biz.outletId, [service("996331", 5, 6_00_000_00)]);
  await sell(biz.outletId, [service("996334", 5, 72_000_00)]);
  await sell(hotel, [service("996331", 18, 2_50_000_00), service("996311", 18, 3_00_000_00)]);

  beans = await createProduct(db, biz, { name: "Coffee beans", gst_rate: 5, hsn_code: "0901", sale_price_paise: 1200_00, price_includes_tax: false });
  const vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name) values ($1, $2, 'Goa Roasters')`, [vendor, biz.id]);
  const items = [purchaseLine(beans, "Coffee beans", 50, 50_000_00, 5), purchaseLine(null, "Accounting software", 1, 10_000_00, 18)];
  const sum = (k: string) => items.reduce((a, i: any) => a + i[k], 0);
  const billId = await asService(db, (s) =>
    s.rpc<string>("save_purchase_bill", {
      p_actor: owner,
      p: JSON.stringify({
        id: null, business_id: biz.id, outlet_id: biz.outletId, vendor_id: vendor, vendor_invoice_number: "GR-1201",
        vendor_invoice_date: period, place_of_supply_state: "30", is_inter_state: false,
        subtotal_paise: sum("taxable_paise"), discount_paise: 0, taxable_paise: sum("taxable_paise"),
        cgst_paise: sum("cgst_paise"), sgst_paise: sum("sgst_paise"), igst_paise: 0, cess_paise: 0, round_off_paise: 0,
        total_paise: sum("total_paise"), attachment_paths: [], notes: null, items,
      }),
    }),
  );
  await rpc(owner, "post_purchase_bill", { p_bill_id: billId });
  const lines = (await db.query<any>(`select id, product_id from public.purchase_bill_items where purchase_bill_id = $1`, [billId])).rows;
  beansLine = lines.find((l: any) => l.product_id === beans).id;
  softwareLine = lines.find((l: any) => !l.product_id).id;
}, 600_000);

describe("D19 ITC tagged to an outlet or common", () => {
  it("turnover: food at 5 % and catering earn no credit; the hotel café and rooms at 18 % do", async () => {
    const s = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    expect(s.turnover).toMatchObject({ total_paise: 12_22_000_00, no_itc_paise: 6_72_000_00, exempt_paise: 0, with_itc_paise: 5_50_000_00 });
    const byOutlet = Object.fromEntries(s.outlets.turnover.map((t: any) => [t.outlet_id, t]));
    expect(Number(byOutlet[biz.outletId].reverse_share)).toBe(1);
    expect(Number(byOutlet[hotel].reverse_share)).toBe(0);
  });

  it("only the shop's own people tag a line, the shares must add up to 100 and stay under the GSTIN", async () => {
    await expectError(rpc(outsider, "set_itc_line_outlets", { p_item_id: beansLine, p_shares: JSON.stringify([{ outlet_id: hotel, percent: 100 }]) }), /not allowed/);
    await expectError(rpc(cashier, "set_itc_line_outlets", { p_item_id: beansLine, p_shares: JSON.stringify([{ outlet_id: hotel, percent: 100 }]) }), /not allowed/);
    await expectError(
      rpc(owner, "set_itc_line_outlets", { p_item_id: beansLine, p_shares: JSON.stringify([{ outlet_id: hotel, percent: 40 }, { outlet_id: biz.outletId, percent: 50 }]) }),
      /add up to 90 %, not 100 %/,
    );
    await expectError(
      rpc(owner, "set_itc_line_outlets", { p_item_id: beansLine, p_shares: JSON.stringify([{ outlet_id: other.outletId, percent: 100 }]) }),
      /not under the GSTIN/,
    );
  });

  it("beans ₹2,500: ₹1,000 claimable (the hotel café's 40 %), ₹1,500 given back (the standalone café's 60 %)", async () => {
    await rpc(owner, "set_itc_line_outlets", { p_item_id: beansLine, p_shares: JSON.stringify([{ outlet_id: hotel, percent: 40 }, { outlet_id: biz.outletId, percent: 60 }]) });
    const s = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    const total = (h: any) => Number(h.igst_paise) + Number(h.cgst_paise) + Number(h.sgst_paise) + Number(h.cess_paise);
    expect(total(s.outlets.itc)).toBe(2_500_00);
    expect(total(s.outlets.reverse)).toBe(1_500_00);
    expect(Number(s.outlets.reverse.cgst_paise)).toBe(Number(s.outlets.reverse.sgst_paise));
    const parts = Object.fromEntries(s.outlets.parts.map((p: any) => [p.outlet_id, p]));
    expect([Number(parts[hotel].tax_paise), Number(parts[hotel].reverse_paise)]).toEqual([1_000_00, 0]);
    expect([Number(parts[biz.outletId].tax_paise), Number(parts[biz.outletId].reverse_paise)]).toEqual([1_500_00, 1_500_00]);
    // Tagged to outlets, the beans are no longer traced through sales.
    expect(s.items.find((i: any) => i.product_id === beans)).toBeUndefined();
    const line = s.lines.find((l: any) => l.id === beansLine);
    expect(line.tag).toBe("outlet");
    expect(line.outlet_shares).toHaveLength(2);
  });

  it("software ₹1,800 common: given back 1,800 × 6,72,000 ÷ 12,22,000 (₹989.86 in equal halves), ₹810.14 claimable", async () => {
    const s = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    const line = s.lines.find((l: any) => l.id === softwareLine);
    expect(line.tag).toBe("common");
    // ₹989.8527… : CGST = SGST = ₹494.93 (one paisa from the case's ₹989.85, inside its 1-2 paise rule).
    expect([Number(s.common.reverse.cgst_paise), Number(s.common.reverse.sgst_paise)]).toEqual([494_93, 494_93]);
  });

  it("a room up to ₹7,500 a night (5 %, no credit) counts with the turnover that earns none", async () => {
    await sell(hotel, [service("996311", 5, 1_00_000_00)]);
    const s = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    expect(s.turnover).toMatchObject({ total_paise: 13_22_000_00, no_itc_paise: 7_72_000_00 });
    const hotelRow = s.outlets.turnover.find((t: any) => t.outlet_id === hotel);
    expect(Number(hotelRow.no_itc_paise)).toBe(1_00_000_00);
  });

  it("going back to common or by use drops the outlet split", async () => {
    await rpc(owner, "set_itc_line_tag", { p_item_id: beansLine, p_tag: "by_use" });
    const s = await rpc(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    expect(s.outlets.parts).toEqual([]);
    expect(s.items.find((i: any) => i.product_id === beans)).toBeTruthy();
  });
});
