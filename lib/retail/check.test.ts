import { describe, expect, it } from "vitest";
import { checkRetailSale, type CheckLine, type CheckProduct } from "./check";
import type { Offer } from "./types";

const TEE = "00000000-0000-4000-8000-000000000101";
const KURTA = "00000000-0000-4000-8000-000000000102";
const STYLE = "00000000-0000-4000-8000-000000000103";
const OUTLET = "00000000-0000-4000-8000-000000000999";

const products = new Map<string, CheckProduct>([
  [TEE, { id: TEE, name: "T-shirt", unit_code: "PCS", category_id: null, gst_slab: "apparel", is_style: false }],
  [KURTA, { id: KURTA, name: "Cotton kurta", unit_code: "PCS", category_id: null, gst_slab: "apparel", is_style: false }],
  [STYLE, { id: STYLE, name: "Kurta style", unit_code: "PCS", category_id: null, gst_slab: null, is_style: true }],
]);

const b2g1: Offer = {
  id: "00000000-0000-4000-8000-000000000201",
  name: "Buy 2 Get 1",
  kind: "buy_get",
  buyQty: 2,
  getQty: 1,
  getPercent: 100,
  freeItem: "cheapest",
  productIds: [TEE],
  categoryIds: [],
  outletIds: [],
  startsOn: null,
  endsOn: null,
  fundedBy: "supplier",
  vendorId: null,
};

const line = (over: Partial<CheckLine>): CheckLine => ({
  product_id: TEE,
  description: "T-shirt",
  quantity: "3",
  unit_code: "PCS",
  unit_price_paise: 799_00,
  price_includes_tax: true,
  discount_paise: 799_00,
  gst_rate: 5,
  offer_discount_paise: 799_00,
  ...over,
});

const run = (lines: CheckLine[], offers: Offer[] = [b2g1], billDiscountPaise = 0) =>
  checkRetailSale({ lines, billDiscountPaise, products, offers, today: "2026-12-19", outletId: OUTLET, chargeTax: true });

describe("server re-check of retail bills", () => {
  it("agrees with a correct Buy 2 Get 1 and records it", () => {
    const r = run([line({})]);
    expect(r.offerPaise).toEqual([799_00]);
    expect(r.offerTotalPaise).toBe(799_00);
    expect(r.offersChanged).toBe(false);
    expect(r.problems).toEqual([]);
    expect(r.offers).toEqual([
      { line_no: 1, offer_id: b2g1.id, name: "Buy 2 Get 1", kind: "buy_get", discount_paise: 799_00, funded_by: "supplier", vendor_id: null },
    ]);
  });

  it("a till that missed an offer is not flagged; the bill just goes without it", () => {
    const r = run([line({ discount_paise: 0, offer_discount_paise: 0 })]);
    expect(r.offerPaise).toEqual([0]);
    expect(r.offersChanged).toBe(false);
  });

  it("an offer the server does not know is not an offer (counts as the cashier's discount)", () => {
    const r = run([line({})], []);
    expect(r.offerPaise).toEqual([0]);
    expect(r.offersChanged).toBe(true);
    expect(r.offers).toEqual([]);
  });

  it("claiming more than the offer gives only counts the real offer", () => {
    const r = run([line({ discount_paise: 900_00, offer_discount_paise: 900_00 })]);
    expect(r.offerPaise).toEqual([799_00]);
  });

  it("a slab line must carry the rate its charged price gives", () => {
    // ₹2,699 alone is in the 2,625–2,950 band: 18 %.
    const kurta = line({ product_id: KURTA, description: "Cotton kurta", quantity: "1", unit_price_paise: 2699_00, discount_paise: 0, offer_discount_paise: 0 });
    expect(run([{ ...kurta, gst_rate: 18 }], []).problems).toEqual([]);
    expect(run([{ ...kurta, gst_rate: 5 }], []).problems[0]).toMatch(/must be 18% GST/);
    // A ₹1,000 bill discount on a ₹16,697 bill brings it to ₹2,537.35: 5 %.
    const big = line({ product_id: null, description: "Other goods", quantity: "1", unit_price_paise: 13998_00, discount_paise: 0, offer_discount_paise: 0, gst_rate: 5 });
    expect(run([{ ...kurta, gst_rate: 5 }, big], [], 1000_00).problems).toEqual([]);
  });

  it("refuses a style billed as itself", () => {
    expect(run([line({ product_id: STYLE, offer_discount_paise: 0, discount_paise: 0 })], []).problems[0]).toMatch(/pick a size or colour/);
  });
});
