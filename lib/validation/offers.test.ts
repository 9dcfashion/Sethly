import { describe, expect, it } from "vitest";
import { newOfferValues, offerFieldErrors, offerPayload, offerSchema, type OfferFormValues } from "./offers";

const TODAY = "2026-12-19";
const TEE = "00000000-0000-4000-8000-000000000001";
const COKE = "00000000-0000-4000-8000-000000000002";
const BHUJIA = "00000000-0000-4000-8000-000000000003";
const SUGAR = "00000000-0000-4000-8000-000000000004";

const values = (over: Partial<OfferFormValues>): OfferFormValues => ({ ...newOfferValues(TODAY), name: "Offer", ...over });
const parse = (v: OfferFormValues, billOff: "amount" | "percent" = "amount") => offerSchema.safeParse(offerPayload(v, billOff, null));

describe("offer form", () => {
  it("Buy 2 Get 1 free on T-shirts, from today with no end", () => {
    const r = parse(values({ product_ids: [TEE] }));
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data).toMatchObject({ kind: "buy_get", buy_qty: 2, get_qty: 1, get_percent: 100, free_item: "cheapest", product_ids: [TEE], starts_on: TODAY, ends_on: null });
  });

  it("a combo needs items and a price, and keeps only combo fields", () => {
    const empty = parse(values({ kind: "combo", product_ids: [TEE] }));
    expect(empty.success).toBe(false);
    if (!empty.success) expect(Object.keys(offerFieldErrors(empty.error.issues))).toEqual(expect.arrayContaining(["combo_items", "combo_price"]));

    const r = parse(
      values({
        kind: "combo",
        product_ids: [TEE],
        combo_items: [
          { product_id: COKE, quantity: "1" },
          { product_id: BHUJIA, quantity: "2" },
        ],
        combo_price: "249",
      }),
    );
    expect(r.success).toBe(true);
    if (r.success) expect(r.data).toMatchObject({ combo_price_paise: 249_00, product_ids: [], buy_qty: null });
  });

  it("spend ₹1,000 get sugar for ₹1", () => {
    const r = parse(values({ kind: "bill_item", min_bill: "1000", reward_product_id: SUGAR, reward_price: "1" }));
    expect(r.success).toBe(true);
    if (r.success) expect(r.data).toMatchObject({ min_bill_paise: 1000_00, reward_price_paise: 1_00 });
  });

  it("₹1,000 off a ₹10,000 bill, or 10 % off; never an amount at or above the bill", () => {
    expect(parse(values({ kind: "bill_discount", min_bill: "10000", discount: "1000" })).success).toBe(true);
    const pct = parse(values({ kind: "bill_discount", min_bill: "10000", percent: "10" }), "percent");
    expect(pct.success && pct.data.percent).toBe(10);
    expect(parse(values({ kind: "bill_discount", min_bill: "1000", discount: "1000" })).success).toBe(false);
  });

  it("the last day cannot be before the first; a supplier offer keeps the supplier", () => {
    expect(parse(values({ product_ids: [TEE], ends_on: "2026-12-18" })).success).toBe(false);
    const r = parse(values({ product_ids: [TEE], funded_by: "supplier", vendor_id: COKE }));
    expect(r.success && r.data.vendor_id).toBe(COKE);
    const shop = parse(values({ product_ids: [TEE], funded_by: "shop", vendor_id: COKE }));
    expect(shop.success && shop.data.vendor_id).toBe(null);
  });
});
