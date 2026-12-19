import { describe, expect, it } from "vitest";
import { addProduct, buildSaleInput, cartIssues, computeCart, emptyCart, proposedDiscountPercent } from "@/lib/pos/cart";
import type { CartState, CatalogProduct, PosContext } from "@/lib/pos/types";
import { clearanceAllowancePaise, clearanceFor, formatTime, isRuleActive, istMinutes, timeToMinutes, type ClearanceRule } from "./rules";

const PUFF = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0001";
const LOAF = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0002";

const night: ClearanceRule = { id: "r1", name: "Night clearance", percentOff: 50, startsAt: "20:30:00", endsAt: "23:59:59", productIds: [PUFF] };
const ist = (hhmm: string) => new Date(`2026-12-19T${hhmm}:00+05:30`);

describe("clearance rules", () => {
  it("reads India time and rule times", () => {
    expect(istMinutes(ist("20:30"))).toBe(20 * 60 + 30);
    expect(istMinutes(new Date("2026-12-19T18:45:00Z"))).toBe(15); // 00:15 IST next day
    expect(timeToMinutes("20:30:00")).toBe(1230);
    expect(timeToMinutes("25:00")).toBeNull();
    expect(formatTime("20:30:00")).toBe("8:30 pm");
    expect(formatTime("00:05")).toBe("12:05 am");
  });

  it("C21: 50 % off puffs from 8:30 pm, not before", () => {
    expect(isRuleActive(night, ist("20:29"))).toBe(false);
    expect(isRuleActive(night, ist("20:30"))).toBe(true);
    expect(isRuleActive(night, ist("23:59"))).toBe(true);
    expect(clearanceFor([night], PUFF, ist("21:00"))).toEqual({ ruleId: "r1", percent: 50, label: "Clearance 50% off" });
    expect(clearanceFor([night], LOAF, ist("21:00"))).toBeNull();
    expect(clearanceFor([night], PUFF, ist("19:00"))).toBeNull();
  });

  it("the biggest active rule wins", () => {
    const late: ClearanceRule = { ...night, id: "r2", percentOff: 70, startsAt: "22:00" };
    expect(clearanceFor([night, late], PUFF, ist("21:00"))?.percent).toBe(50);
    expect(clearanceFor([night, late], PUFF, ist("22:30"))?.percent).toBe(70);
  });

  it("only the rule's share of a line's discount is allowed past the limit", () => {
    const lines = [
      { productId: PUFF, grossPaise: 400_00, lineDiscountPaise: 250_00 }, // 50 % = 200 allowed
      { productId: LOAF, grossPaise: 50_00, lineDiscountPaise: 5_00 },
      { productId: null, grossPaise: 10_00, lineDiscountPaise: 0 },
    ];
    expect(clearanceAllowancePaise(lines, [night], ist("21:00"))).toBe(200_00);
    expect(clearanceAllowancePaise(lines, [night], ist("20:00"))).toBe(0);
  });
});

describe("clearance at the till", () => {
  const ctx: PosContext = {
    outletId: "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b22",
    sellerStateCode: "23",
    gstScheme: "regular",
    roundOff: true,
    bosForExemptOnly: true,
    allowNegativeStock: true,
    canDiscount: false, // a cashier who may not give discounts
    maxDiscountPercent: 0,
    canOverridePrice: false,
    clearance: [night],
    now: () => ist("20:45"),
  };
  const product = (over: Partial<CatalogProduct>): CatalogProduct => ({
    id: PUFF,
    name: "Veg puff",
    sku: null,
    barcode: null,
    hsn_code: "1905",
    unit_code: "PCS",
    allow_decimal: false,
    gst_rate: 5,
    cess_rate: 0,
    sale_price_paise: 25_00,
    price_includes_tax: true,
    track_inventory: true,
    stock: 10,
    ...over,
  });

  it("puts 50 % off on the line by itself and lets the cashier bill it", () => {
    const r = addProduct(emptyCart("0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11"), product({}), ctx, 10);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const line = r.cart.lines[0];
    expect(line.discount).toEqual({ kind: "percent", percent: 50 });
    expect(line.clearance).toEqual({ percent: 50, label: "Clearance 50% off" });
    const summary = computeCart(r.cart, ctx);
    expect(summary.totals.totalPaise).toBe(125_00);
    expect(summary.limitDiscountPaise).toBe(0);
    expect(cartIssues(r.cart, ctx, summary).map((i) => i.code)).not.toContain("discount_not_allowed");
    // The bill line says why the price is lower.
    const built = buildSaleInput(r.cart, ctx, [{ mode: "cash", amountPaise: 125_00, reference: "" }]);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.input.lines[0].description).toBe("Veg puff (Clearance 50% off)");
    expect(built.input.lines[0].discount_paise).toBe(125_00);
  });

  it("leaves clearance out of the cashier's discount and of what a manager approves", () => {
    const r = addProduct(emptyCart("0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11"), product({}), ctx, 10);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // ₹125 clearance on the puffs, then ₹6.25 off the bill by the cashier: 2.5 % of ₹250 is theirs.
    const cart: CartState = { ...r.cart, billDiscount: { kind: "amount", paise: 6_25 } };
    const summary = computeCart(cart, ctx);
    expect(summary.limitDiscountPaise).toBe(6_25);
    expect(summary.limitDiscountPercent).toBe(2.5);
    expect(proposedDiscountPercent(r.cart, { kind: "amount", paise: 6_25 }, ctx)).toBe(2.5);
    expect(cartIssues(cart, ctx).map((i) => i.code)).toContain("discount_not_allowed");
    // A manager's 2.5 % covers it (post_sales_invoice compares the same figure).
    const approved: CartState = { ...cart, discountApproval: { id: "a1", percent: 2.5, approverName: "Meena" } };
    expect(cartIssues(approved, ctx).map((i) => i.code).filter((c) => c.startsWith("discount"))).toEqual([]);
    const tooLittle: CartState = { ...cart, discountApproval: { id: "a1", percent: 2, approverName: "Meena" } };
    expect(cartIssues(tooLittle, ctx).map((i) => i.code)).toContain("discount_over_limit");
  });

  it("before 8:30 pm the item sells at full price", () => {
    const r = addProduct(emptyCart("0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11"), product({}), { ...ctx, now: () => ist("19:00") }, 1);
    expect(r.ok && r.cart.lines[0].discount).toEqual({ kind: "amount", paise: 0 });
    expect(r.ok && r.cart.lines[0].clearance).toBeUndefined();
  });
});
