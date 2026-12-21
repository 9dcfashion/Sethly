import { describe, expect, it } from "vitest";
import { addProduct, buildSaleInput, cartIssues, computeCart, discountNote, emptyCart } from "@/lib/pos/cart";
import type { CartState, CatalogProduct, PosContext } from "@/lib/pos/types";
import { saleInputSchema } from "@/lib/validation/sales";
import { checkCouponShares, type CouponTerms } from "./engine";

// Wave 3: a coupon at the POS counter: spread after offers and line discounts, outside the
// cashier's limit, carried to the server in the bill's and each line's meta.

const ctx: PosContext = {
  outletId: "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b22",
  sellerStateCode: "27",
  gstScheme: "regular",
  roundOff: true,
  bosForExemptOnly: true,
  allowNegativeStock: false,
  canDiscount: true,
  maxDiscountPercent: 5,
  canOverridePrice: false,
};

const product = (id: string, name: string, pricePaise: number, gstRate: number, over: Partial<CatalogProduct> = {}): CatalogProduct => ({
  id,
  name,
  sku: name.slice(0, 6),
  barcode: null,
  hsn_code: "1905",
  unit_code: "PCS",
  allow_decimal: false,
  gst_rate: gstRate,
  cess_rate: 0,
  sale_price_paise: pricePaise,
  price_includes_tax: true,
  track_inventory: false,
  stock: null,
  ...over,
});

const LOYAL50: CouponTerms = {
  id: "c0c0c0c0-0000-4000-8000-000000000050",
  code: "LOYAL50",
  kind: "amount",
  amountPaise: 50_00,
  percent: null,
  maxDiscountPaise: null,
  minBillPaise: 500_00,
};

function cartWith(...items: CatalogProduct[]): CartState {
  let cart = emptyCart("0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11");
  for (const p of items) {
    const r = addProduct(cart, p, ctx);
    if (!r.ok) throw new Error(r.error);
    cart = r.cart;
  }
  return cart;
}

const cookies = product("a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0001", "Cookies", 150_00, 5);
const cake = product("a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0002", "Plum cake", 350_00, 5);
const bread = product("a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0003", "Brown bread", 55_00, 0);

describe("coupon at the POS", () => {
  it("₹50 off ₹555: spread over the lines, not the cashier's discount (her limit is 5 %)", () => {
    const cart = { ...cartWith(cookies, cake, bread), coupon: LOYAL50 };
    const summary = computeCart(cart, ctx);
    expect(summary.couponPaise).toBe(50_00);
    expect(summary.couponShares).toEqual([13_51, 31_53, 4_96]);
    expect(summary.totals.discountPaise).toBe(50_00);
    expect(summary.totals.totalPaise).toBe(505_00);
    expect(summary.limitDiscountPaise).toBe(0);
    expect(summary.discountPercent).toBe(0);
    expect(discountNote(summary)).toBe("coupon");
    expect(cartIssues(cart, ctx, summary)).toEqual([]);
  });

  it("the sale payload carries the coupon; the server's check agrees", () => {
    const cart = { ...cartWith(cookies, cake, bread), coupon: LOYAL50 };
    const built = buildSaleInput(cart, ctx, [{ mode: "upi", amountPaise: 505_00, reference: "" }]);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const parsed = saleInputSchema.parse(built.input);
    expect(parsed.meta).toEqual({ coupon_id: LOYAL50.id, coupon_code: "LOYAL50", coupon_paise: 50_00 });
    expect(parsed.lines.map((l) => (l.meta as { coupon_paise: number }).coupon_paise)).toEqual([13_51, 31_53, 4_96]);
    // The coupon is not an offer: offer_discount_paise stays the offers' share (0 here).
    expect(parsed.lines.map((l) => l.offer_discount_paise)).toEqual([0, 0, 0]);
    const check = checkCouponShares(
      LOYAL50,
      parsed.lines.map((l) => ({
        grossPaise: Number(l.quantity) * l.unit_price_paise,
        discountPaise: l.discount_paise,
        couponPaise: (l.meta as { coupon_paise: number }).coupon_paise,
        isProduct: !!l.product_id,
      })),
    );
    expect(check).toMatchObject({ ok: true, totalPaise: 50_00 });
  });

  it("under the minimum: nothing off, the reason shown, and no coupon sent", () => {
    const cart = { ...cartWith(cookies, bread), coupon: LOYAL50 };
    const summary = computeCart(cart, ctx);
    expect(summary.couponPaise).toBe(0);
    expect(summary.couponProblem).toBe("Add ₹295.00 more to use LOYAL50 (bills of ₹500.00 or more).");
    const built = buildSaleInput(cart, ctx, [{ mode: "cash", amountPaise: summary.totals.totalPaise, reference: "" }]);
    expect(built.ok && built.input.meta).toBeFalsy();
  });

  it("clothing slab: a coupon that brings a kurta under ₹2,500 a piece makes it 5 %", () => {
    const kurta = product("a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0004", "Cotton kurta", 2699_00, 18, { hsn_code: "6211", gst_slab: "apparel" } as Partial<CatalogProduct>);
    const big: CouponTerms = { ...LOYAL50, code: "KURTA200", amountPaise: 200_00, minBillPaise: 0 };
    const plain = computeCart(cartWith(kurta), ctx);
    expect(Number(plain.totals.lines[0].gstRate)).toBe(18);
    const withCoupon = computeCart({ ...cartWith(kurta), coupon: big }, ctx);
    // ₹2,499 incl. GST at 5 % = ₹2,380 a piece, under ₹2,500.
    expect(Number(withCoupon.totals.lines[0].gstRate)).toBe(5);
    expect(withCoupon.totals.totalPaise).toBe(2499_00);
  });
});
