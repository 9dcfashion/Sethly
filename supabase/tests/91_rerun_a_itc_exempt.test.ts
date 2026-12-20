import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// Re-run group a (20261222010100): nil-rated bread sold off the shelf counts as exempt turnover
// in the month-end ITC split, so its Rule 42 share of common credit is given back too.
let db: Db;
let owner: string;
let biz: TestBusiness;
let bread: string, cookies: string, cappuccino: string;
let period: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function sell(lines: (PayloadLine & { meta?: Record<string, unknown> })[]) {
  const p: any = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines, roundOff: true });
  p.items = p.items.map((item: any, i: number) => (lines[i].meta ? { ...item, meta: lines[i].meta } : item));
  return asService(db, (s) => s.rpc<any>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) }));
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "crust-owner@test.dev");
  biz = await createBusiness(db, owner, { name: "Crust and Co" });
  await db.query(`update public.businesses set business_type = 'both' where id = $1`, [biz.id]);
  period = (await db.query<{ d: string }>(`select to_char(date_trunc('month', public.ist_today()), 'YYYY-MM-DD') as d`)).rows[0].d;
  bread = await createProduct(db, biz, { name: "Brown bread 400 g", gst_rate: 0, hsn_code: "19059010", sale_price_paise: 100_00, price_includes_tax: false, track_inventory: false });
  cookies = await createProduct(db, biz, { name: "Cookies", gst_rate: 5, hsn_code: "19053100", sale_price_paise: 900_00, price_includes_tax: false, track_inventory: false });
  cappuccino = await createProduct(db, biz, { name: "Cappuccino", gst_rate: 5, hsn_code: "996331", sale_price_paise: 1000_00, price_includes_tax: false, track_inventory: false });

  // Rent ₹10,000 + 18 %: common credit ₹1,800.
  const vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name) values ($1, $2, 'Landlord')`, [vendor, biz.id]);
  const rent = {
    product_id: null, description: "Shop rent", hsn_code: "9972", quantity: "1", unit_code: "PCS", rate_paise: 10_000_00, price_includes_tax: false,
    discount_paise: 0, taxable_paise: 10_000_00, gst_rate: 18, cess_rate: 0, cgst_paise: 900_00, sgst_paise: 900_00, igst_paise: 0, cess_paise: 0, total_paise: 11_800_00,
  };
  const billId = await asService(db, (s) =>
    s.rpc<string>("save_purchase_bill", {
      p_actor: owner,
      p: JSON.stringify({
        id: null, business_id: biz.id, outlet_id: biz.outletId, vendor_id: vendor, vendor_invoice_number: "R-12",
        vendor_invoice_date: period, place_of_supply_state: "27", is_inter_state: false,
        subtotal_paise: 10_000_00, discount_paise: 0, taxable_paise: 10_000_00, cgst_paise: 900_00, sgst_paise: 900_00, igst_paise: 0, cess_paise: 0,
        round_off_paise: 0, total_paise: 11_800_00, attachment_paths: [], notes: null, items: [rent],
      }),
    }),
  );
  await rpc(owner, "post_purchase_bill", { p_bill_id: billId });

  // One bill: bread ₹100 (0 %), cookies ₹900 (5 %, goods), cappuccino ₹1,000 (restaurant service 5 %).
  await sell([
    { productId: bread, description: "Brown bread 400 g", quantity: "1", unitPricePaise: 100_00, priceIncludesTax: false, gstRate: 0, hsnCode: "19059010" },
    { productId: cookies, description: "Cookies", quantity: "1", unitPricePaise: 900_00, priceIncludesTax: false, gstRate: 5, hsnCode: "19053100" },
    { productId: cappuccino, description: "Cappuccino", quantity: "1", unitPricePaise: 1000_00, priceIncludesTax: false, gstRate: 5, hsnCode: "996331" },
  ]);
}, 600_000);

describe("ITC split turnover (D01 bread, D30 method)", () => {
  it("counts nil-rated bread as exempt, so 55 % of the common credit is given back", async () => {
    const s = await rpc<any>(owner, "itc_split", { p_business_id: biz.id, p_period: period });
    expect(s.turnover).toMatchObject({ total_paise: 2000_00, no_itc_paise: 1000_00, exempt_paise: 100_00, with_itc_paise: 900_00 });
    expect(Number(s.turnover.reverse_share)).toBeCloseTo(0.55, 6);
    expect(s.common.reverse).toMatchObject({ cgst_paise: 495_00, sgst_paise: 495_00 });
  });
});
