import { describe, expect, it } from "vitest";
import { addProduct, computeCart, emptyCart, setBillDiscount, setLineDiscount } from "./cart";
import { discountForTotal, formatRoundFigure, roundFigureTargets } from "./round-figure";
import type { CartResult, CartState, CatalogProduct, PosContext } from "./types";

const ctx: PosContext = {
  outletId: "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b22",
  sellerStateCode: "27",
  gstScheme: "regular",
  roundOff: true,
  bosForExemptOnly: true,
  allowNegativeStock: false,
  canDiscount: true,
  maxDiscountPercent: 10,
  canOverridePrice: false,
};

const product = (over: Partial<CatalogProduct> = {}): CatalogProduct => ({
  id: "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0001",
  name: "Cotton Kurta",
  sku: "KUR-001",
  barcode: "8901234567890",
  hsn_code: "6109",
  unit_code: "PCS",
  allow_decimal: false,
  gst_rate: 5,
  cess_rate: 0,
  sale_price_paise: 499_00,
  price_includes_tax: true,
  track_inventory: true,
  stock: 100,
  ...over,
});
const kurta = product();
const shirt = product({ id: "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0003", name: "Shirt", sku: "SH-1", barcode: "8900000000031", gst_rate: 12, sale_price_paise: 1249_00 });
// Price without GST: tax is added and rounded line by line.
const rice = product({
  id: "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0002",
  name: "Basmati Rice",
  sku: "RICE-1",
  barcode: "8900000000017",
  hsn_code: "1006",
  unit_code: "KGS",
  allow_decimal: true,
  gst_rate: 18,
  sale_price_paise: 123_45,
  price_includes_tax: false,
});

function must(result: CartResult): CartState {
  if (!result.ok) throw new Error(result.error);
  return result.cart;
}
function cartOf(items: Array<[CatalogProduct, number | string]>, c: PosContext = ctx): CartState {
  let cart = emptyCart("0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11");
  for (const [p, qty] of items) cart = must(addProduct(cart, p, c, qty));
  return cart;
}
const totalWith = (cart: CartState, paise: number, c: PosContext = ctx) =>
  computeCart({ ...cart, billDiscount: { kind: "amount", paise } }, c).totals;

describe("round figure buttons", () => {
  it("offers the nearest lower ₹10, ₹50/₹100 and ₹500/₹1,000, highest first, without repeats", () => {
    expect(roundFigureTargets(1247_00)).toEqual([1240_00, 1200_00]);
    expect(roundFigureTargets(2347_00)).toEqual([2340_00, 2300_00, 2000_00]);
    expect(roundFigureTargets(1283_50)).toEqual([1280_00, 1250_00, 1200_00]);
  });

  it("never offers the total itself, ₹0, or more than 15% off", () => {
    expect(roundFigureTargets(1240_00)).toEqual([1200_00]);
    expect(roundFigureTargets(87_50)).toEqual([80_00]);
    expect(roundFigureTargets(9_00)).toEqual([]);
    expect(roundFigureTargets(0)).toEqual([]);
    expect(roundFigureTargets(1000_00)).toEqual([]);
  });

  it("shows round figures without paise", () => {
    expect(formatRoundFigure(1240_00)).toBe("₹1,240");
    expect(formatRoundFigure(1239_50)).toBe("₹1,239.50");
  });
});

describe("discount for a round total", () => {
  it("on MRP prices (GST included) the discount is just the difference, with no round-off", () => {
    const cart = cartOf([[kurta, 1], [shirt, 1]]); // ₹499 + ₹1,249 = ₹1,748
    expect(computeCart(cart, ctx).totals.totalPaise).toBe(1748_00);
    const result = discountForTotal(cart, ctx, 1700_00);
    expect(result).toEqual({ ok: true, discount: { kind: "amount", paise: 48_00 }, discountPaise: 48_00, totalPaise: 1700_00, roundOffPaise: 0 });
    const next = must(setBillDiscount(cart, result.ok ? result.discount : { kind: "amount", paise: 0 }, ctx));
    const totals = computeCart(next, ctx).totals;
    expect(totals.totalPaise).toBe(1700_00);
    expect(totals.roundOffPaise).toBe(0);
  });

  it("on prices without GST it finds the discount that lands on the round figure after tax", () => {
    const cart = cartOf([[rice, "2.5"], [kurta, 2]]);
    const before = computeCart(cart, ctx).totals.totalPaise;
    for (const target of roundFigureTargets(before, 3)) {
      const result = discountForTotal(cart, ctx, target);
      if (!result.ok) throw new Error(result.error);
      const totals = totalWith(cart, result.discountPaise);
      expect(totals.totalPaise).toBe(target);
      expect(Math.abs(totals.roundOffPaise)).toBeLessThan(5);
    }
  });

  it("always reaches a whole-rupee total when round-off is on, on any mix of lines", () => {
    const cart = cartOf([[rice, "1.234"], [kurta, 3], [shirt, 1]]);
    const before = computeCart(cart, ctx).totals.totalPaise;
    for (let target = before; target > before - 300_00; target -= 7_00) {
      const whole = Math.floor(target / 100) * 100;
      const result = discountForTotal(cart, ctx, whole);
      if (!result.ok) throw new Error(`${whole}: ${result.error}`);
      expect(totalWith(cart, result.discountPaise).totalPaise).toBe(whole);
    }
  });

  it("without round-off it is exact, or says GST rounding cannot get there", () => {
    const noRound = { ...ctx, roundOff: false };
    const cart = cartOf([[rice, "3.7"]], noRound);
    const before = computeCart(cart, noRound).totals.totalPaise;
    let reached = 0;
    for (let target = before - 1; target > before - 50_00; target -= 13) {
      const result = discountForTotal(cart, noRound, target);
      if (result.ok) {
        reached++;
        expect(totalWith(cart, result.discountPaise, noRound).totalPaise).toBe(target);
        expect(result.roundOffPaise).toBe(0);
      } else {
        expect(result.error).toMatch(/^GST rounding cannot make this bill exactly ₹/);
      }
    }
    expect(reached).toBeGreaterThan(0);
  });

  it("keeps item discounts and replaces the bill discount already on the cart", () => {
    let cart = cartOf([[kurta, 2], [shirt, 1]]); // ₹998 + ₹1,249 = ₹2,247, ₹2,227 after ₹20 off the kurtas
    cart = must(setLineDiscount(cart, kurta.id, { kind: "amount", paise: 20_00 }, ctx));
    cart = must(setBillDiscount(cart, { kind: "percent", percent: 5 }, ctx));
    const result = discountForTotal(cart, ctx, 2150_00);
    expect(result).toMatchObject({ ok: true, discount: { kind: "amount", paise: 77_00 }, totalPaise: 2150_00 });
    const next = must(setBillDiscount(cart, result.ok ? result.discount : { kind: "amount", paise: 0 }, ctx));
    expect(next.lines.find((l) => l.key === kurta.id)?.discount).toEqual({ kind: "amount", paise: 20_00 });
    expect(computeCart(next, ctx).totals.totalPaise).toBe(2150_00);
  });

  it("taking a bill discount back off: a target equal to the bill before the discount sets ₹0", () => {
    const cart = must(setBillDiscount(cartOf([[shirt, 1]]), { kind: "amount", paise: 9_00 }, ctx));
    expect(discountForTotal(cart, ctx, 1249_00)).toMatchObject({ ok: true, discountPaise: 0, totalPaise: 1249_00 });
  });

  it("refuses a total above the bill, a paise amount when bills round to the rupee, ₹0 and an empty bill", () => {
    const cart = cartOf([[shirt, 1]]);
    expect(discountForTotal(cart, ctx, 1250_00)).toEqual({ ok: false, error: "The bill is ₹1,249.00 before a bill discount. A round figure can only bring it down." });
    expect(discountForTotal(cart, ctx, 1240_50)).toMatchObject({ ok: false, error: expect.stringMatching(/whole rupee/) });
    expect(discountForTotal(cart, { ...ctx, roundOff: false }, 1240_50)).toMatchObject({ ok: true, totalPaise: 1240_50 });
    expect(discountForTotal(cart, ctx, 0)).toMatchObject({ ok: false });
    expect(discountForTotal(emptyCart("x"), ctx, 100_00)).toEqual({ ok: false, error: "Add an item first" });
  });

  it("is still checked against the cashier's limit when it is applied", () => {
    const cart = cartOf([[shirt, 1]]);
    const small = discountForTotal(cart, ctx, 1200_00);
    const big = discountForTotal(cart, ctx, 1000_00);
    if (!small.ok || !big.ok) throw new Error("expected discounts");
    expect(setBillDiscount(cart, small.discount, ctx).ok).toBe(true);
    expect(setBillDiscount(cart, big.discount, ctx)).toMatchObject({ ok: false, error: expect.stringMatching(/above your limit of 10%/) });
  });

  it("composition shops (no GST on the bill) get the plain difference", () => {
    const composition = { ...ctx, gstScheme: "composition" as const };
    const cart = cartOf([[rice, 2], [kurta, 1]], composition);
    const before = computeCart(cart, composition).totals.totalPaise;
    const result = discountForTotal(cart, composition, 700_00);
    expect(result).toMatchObject({ ok: true, totalPaise: 700_00 });
    expect(before).toBeGreaterThan(700_00);
  });
});
