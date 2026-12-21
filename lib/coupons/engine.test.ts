import { describe, expect, it } from "vitest";
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";
import { buildOrderSaleInput, discountWithinLimit } from "@/lib/settle/sale";
import { saleInputSchema } from "@/lib/validation/sales";
import {
  checkCouponShares,
  couponAmount,
  couponShortMessage,
  describeCoupon,
  isCouponCode,
  normaliseCouponCode,
  spreadCoupon,
  type CouponTerms,
} from "./engine";
import { availabilityProblem, couponRowToValues, invoiceCoupon, usesProblem, type CouponRow } from "./rules";
import { couponSchema } from "./schema";

const LOYAL50: CouponTerms = {
  id: "c0c0c0c0-0000-4000-8000-000000000050",
  code: "LOYAL50",
  kind: "amount",
  amountPaise: 50_00,
  percent: null,
  maxDiscountPaise: null,
  minBillPaise: 500_00,
};

const TEN_PCT: CouponTerms = { ...LOYAL50, code: "TEN", kind: "percent", amountPaise: null, percent: 10, maxDiscountPaise: 75_00, minBillPaise: 0 };

describe("coupon amount and spread", () => {
  it("D01: LOYAL50 over ₹965 splits exactly as the case (₹50.00 over 7 lines)", () => {
    // cappuccino 180, puff 90, table Coke 60, bread 55, cookies 150, plum cake 350, chiller Cokes 2 × 40
    const spread = spreadCoupon(LOYAL50, [180_00, 90_00, 60_00, 55_00, 150_00, 350_00, 80_00]);
    expect(spread.ok).toBe(true);
    if (!spread.ok) return;
    expect(spread.paise).toBe(50_00);
    expect(spread.shares).toEqual([9_33, 4_66, 3_11, 2_85, 7_77, 18_13, 4_15]);
    expect(spread.shares.reduce((a, b) => a + b, 0)).toBe(50_00);
  });

  it("needs the minimum bill and says how much more", () => {
    const spread = spreadCoupon(LOYAL50, [300_00, 165_00]);
    expect(spread.ok).toBe(false);
    expect(couponShortMessage(LOYAL50, spread)).toBe("Add ₹35.00 more to use LOYAL50 (bills of ₹500.00 or more).");
    expect(spread.shares).toEqual([0, 0]);
    expect(couponAmount(LOYAL50, 500_00)).toEqual({ ok: true, paise: 50_00 });
  });

  it("% off with a cap, never more than the bill; free lines weigh nothing", () => {
    expect(couponAmount(TEN_PCT, 500_00)).toEqual({ ok: true, paise: 50_00 });
    expect(couponAmount(TEN_PCT, 1_000_00)).toEqual({ ok: true, paise: 75_00 });
    expect(couponAmount({ ...LOYAL50, minBillPaise: 0 }, 30_00)).toEqual({ ok: true, paise: 30_00 });
    const spread = spreadCoupon(TEN_PCT, [0, 200_00, 0]);
    expect(spread.ok && spread.shares).toEqual([0, 20_00, 0]);
  });

  it("codes are capitals without spaces", () => {
    expect(normaliseCouponCode(" loyal 50 ")).toBe("LOYAL50");
    expect(isCouponCode("loyal50")).toBe(true);
    expect(isCouponCode("ab")).toBe(false);
    expect(describeCoupon(LOYAL50)).toBe("₹50 off bills of ₹500 or more");
    expect(describeCoupon(TEN_PCT)).toBe("10% off, up to ₹75 any bill");
  });
});

describe("server re-check of the shares", () => {
  const lines = (shares: Array<number | null>, own = [0, 0, 0]) =>
    [100_00, 300_00, 200_00].map((gross, i) => ({
      grossPaise: gross,
      discountPaise: own[i] + (shares[i] ?? 0),
      couponPaise: shares[i],
      isProduct: true,
    }));

  it("accepts exactly the spread the terms give, after offers already on the lines", () => {
    const own = [10_00, 0, 0]; // an offer took ₹10 off line 1: the coupon is spread over 90 / 300 / 200
    const spread = spreadCoupon(LOYAL50, [90_00, 300_00, 200_00]);
    expect(spread.ok).toBe(true);
    if (!spread.ok) return;
    const check = checkCouponShares(LOYAL50, lines(spread.shares, own));
    expect(check).toEqual({ ok: true, totalPaise: 50_00, shares: spread.shares });
  });

  it("refuses moved paise, a bigger coupon, a product line left out and a bill below the minimum", () => {
    expect(checkCouponShares(LOYAL50, lines([8_33, 25_00, 16_67])).ok).toBe(true);
    expect(checkCouponShares(LOYAL50, lines([0, 25_00, 25_00])).ok).toBe(false);
    expect(checkCouponShares(LOYAL50, lines([10_00, 30_00, 20_00])).ok).toBe(false);
    expect(checkCouponShares(LOYAL50, lines([null, 30_00, 20_00])).ok).toBe(false);
    const small = [{ grossPaise: 400_00, discountPaise: 50_00, couponPaise: 50_00, isProduct: true }];
    const check = checkCouponShares(LOYAL50, small);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.problem).toMatch(/Add ₹100\.00 more/);
  });

  it("an open line (service charge) may be left out", () => {
    const check = checkCouponShares({ ...LOYAL50, minBillPaise: 0 }, [
      { grossPaise: 100_00, discountPaise: 50_00, couponPaise: 50_00, isProduct: true },
      { grossPaise: 10_00, discountPaise: 0, couponPaise: null, isProduct: false },
    ]);
    expect(check.ok).toBe(true);
  });
});

// ── D01: Kabir's table bill (one tax invoice: service, nil bread, 5 % packs, 40 % Cokes) ──
let n = 0;
function item(over: Partial<BillItem>): BillItem {
  n += 1;
  return {
    id: `d01-${n}`,
    product_id: `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`,
    name: "Item",
    variant_label: null,
    unit_price_paise: 0,
    price_includes_tax: true,
    gst_rate: 5,
    cess_rate: 0,
    hsn_code: "996331",
    unit_code: "PCS",
    quantity: 1,
    modifiers: [],
    status: "sent",
    bill_no: 1,
    is_comp: false,
    ...over,
  };
}

function kabirItems(): BillItem[] {
  n = 0;
  return [
    item({ name: "Cappuccino", unit_price_paise: 180_00 }),
    item({ name: "Chicken puff", unit_price_paise: 90_00 }),
    // The same Coke, served at the table: restaurant service at 5 %.
    item({ name: "Coke 300 ml can", unit_price_paise: 60_00, gst_rate: 40, hsn_code: "22021010", is_shelf: true, restaurant_service: true }),
    item({ name: "Brown bread 400 g", unit_price_paise: 55_00, gst_rate: 0, hsn_code: "19059010", is_shelf: true }),
    item({ name: "Choco-chip cookies 200 g", unit_price_paise: 150_00, gst_rate: 5, hsn_code: "190531", is_shelf: true }),
    item({ name: "Plum cake 500 g", unit_price_paise: 350_00, gst_rate: 5, hsn_code: "19059020", is_shelf: true }),
    // Two cans from the chiller, taken away: goods at 40 %.
    item({ name: "Coke 300 ml can", unit_price_paise: 40_00, quantity: 2, gst_rate: 40, hsn_code: "22021010", is_shelf: true }),
  ];
}

describe("D01 Kabir's bill with LOYAL50", () => {
  const bill = computeOrderBill(kabirItems(), { chargeTax: true, roundOff: true, billNo: 1, coupon: LOYAL50 });

  it("spreads ₹50 over every line, service and goods alike, and the bill comes to ₹915", () => {
    expect(bill.couponPaise).toBe(50_00);
    expect(bill.coupon).toEqual({ id: LOYAL50.id, code: "LOYAL50" });
    expect(bill.lines.map((l) => l.discount_paise)).toEqual([9_33, 4_66, 3_11, 2_85, 7_77, 18_13, 4_15]);
    expect(bill.lines.map((l) => l.meta?.coupon_paise)).toEqual([9_33, 4_66, 3_11, 2_85, 7_77, 18_13, 4_15]);
    expect(bill.lines.map((l) => l.gst_rate)).toEqual([5, 5, 5, 0, 5, 5, 40]);
    expect(bill.totals.subtotalPaise).toBe(965_00);
    expect(bill.totals.discountPaise).toBe(50_00);
    expect(bill.totals.totalPaise).toBe(915_00);
    // Bread stays nil-rated after the coupon: no tax on ₹52.15.
    const bread = bill.computed.lines[3];
    expect(bread.taxablePaise).toBe(52_15);
    expect(bread.cgstPaise + bread.sgstPaise).toBe(0);
    // Chiller Cokes: ₹75.85 at 40 % (case: taxable ₹54.18, CGST = SGST ₹10.84; the line adds up to
    // ₹75.85 exactly, one paisa of rounding against the case's per-rate ₹75.86, which it allows).
    const cokes = bill.computed.lines[6];
    expect(Math.abs(cokes.taxablePaise - 54_18)).toBeLessThanOrEqual(1);
    expect(cokes.cgstPaise).toBe(10_84);
    expect(cokes.sgstPaise).toBe(10_84);
    expect(cokes.totalPaise).toBe(75_85);
    // The case's per-rate figures, within the paisa a line-by-line system may differ by.
    expect(Math.abs(bill.totals.taxablePaise - 855_85)).toBeLessThanOrEqual(2);
    expect(bill.totals.cgstPaise).toBe(bill.totals.sgstPaise);
    expect(Math.abs(bill.totals.cgstPaise - 29_58)).toBeLessThanOrEqual(2);
  });

  it("a cashier with a 5 % limit can take it: ₹50 of ₹965 is 5.18 %, but a listed coupon is not her discount", () => {
    expect(discountWithinLimit(bill, 5).ok).toBe(true);
    expect(discountWithinLimit({ totals: bill.totals }, 5).ok).toBe(false);
  });

  it("the sale payload carries the coupon on the bill and each line's share", () => {
    const input = buildOrderSaleInput({
      bill,
      clientUuid: "0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11",
      outletId: "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b22",
      guest: { customerId: null, name: "Kabir", phone: "9822011223", email: null },
      payments: [{ mode: "card", amount_paise: 915_00, reference: null }],
      notify: { email: false, whatsapp: false },
      whatsappOptIn: false,
      notes: "Order #1 · Table 4",
    });
    expect(input.meta).toEqual({ coupon_id: LOYAL50.id, coupon_code: "LOYAL50", coupon_paise: 50_00 });
    const parsed = saleInputSchema.parse(input);
    expect(parsed.lines.map((l) => (l.meta as { coupon_paise?: number } | null)?.coupon_paise)).toEqual([9_33, 4_66, 3_11, 2_85, 7_77, 18_13, 4_15]);
    // The server's re-check agrees with what the till worked out.
    const check = checkCouponShares(
      LOYAL50,
      parsed.lines.map((l) => ({
        grossPaise: Math.round(Number(l.quantity) * l.unit_price_paise),
        discountPaise: l.discount_paise,
        couponPaise: (l.meta as { coupon_paise?: number }).coupon_paise ?? null,
        isProduct: !!l.product_id,
      })),
    );
    expect(check.ok).toBe(true);
  });

  it("below ₹500 the coupon gives nothing and says why; other bills of the order are not touched", () => {
    const small = computeOrderBill(kabirItems().slice(0, 3), { chargeTax: true, roundOff: true, billNo: 1, coupon: LOYAL50 });
    expect(small.couponPaise).toBe(0);
    expect(small.coupon).toBeNull();
    expect(small.couponProblem).toBe("Add ₹170.00 more to use LOYAL50 (bills of ₹500.00 or more).");
    expect(small.totals.discountPaise).toBe(0);
  });
});

describe("coupon rows", () => {
  const row: CouponRow = {
    id: LOYAL50.id,
    business_id: "b0000000-0000-4000-8000-000000000001",
    code: "LOYAL50",
    name: null,
    kind: "amount",
    amount_paise: 5000,
    percent: null,
    max_discount_paise: null,
    min_bill_paise: 50000,
    starts_on: "2026-12-01",
    ends_on: "2026-12-31",
    outlet_ids: [],
    applies_to: "any",
    total_uses: 1,
    uses_per_customer: null,
    is_active: true,
  };
  const at = { today: "2026-12-21", outletId: "o1", where: "cafe" as const };

  it("says why a coupon cannot be used today", () => {
    expect(availabilityProblem(row, at)).toBeNull();
    expect(availabilityProblem({ ...row, is_active: false }, at)).toBe("Coupon LOYAL50 is switched off.");
    expect(availabilityProblem(row, { ...at, today: "2027-01-01" })).toBe("Coupon LOYAL50 ended on 31/12/2026.");
    expect(availabilityProblem(row, { ...at, today: "2026-11-30" })).toBe("Coupon LOYAL50 starts on 01/12/2026.");
    expect(availabilityProblem({ ...row, outlet_ids: ["o2"] }, at)).toBe("Coupon LOYAL50 is not for this outlet.");
    expect(availabilityProblem({ ...row, applies_to: "shop" }, at)).toBe("Coupon LOYAL50 is for shop counter bills only.");
    expect(usesProblem(row, { total: 1, mine: null })).toBe("Coupon LOYAL50 has already been used.");
    expect(usesProblem({ ...row, total_uses: null, uses_per_customer: 1 }, { total: 9, mine: 1 })).toBe("This customer has already used coupon LOYAL50.");
  });

  it("round-trips through the form and reads the coupon off a saved bill", () => {
    const parsed = couponSchema.parse({ ...couponRowToValues(row), id: row.id });
    expect(parsed).toMatchObject({ code: "LOYAL50", kind: "amount", amount_paise: 5000, min_bill_paise: 50000, total_uses: 1, percent: null });
    expect(couponSchema.safeParse({ ...couponRowToValues(row), amount: "600" }).success).toBe(false);
    expect(invoiceCoupon({ coupon_id: row.id, coupon_code: "LOYAL50", coupon_paise: 5000 })).toEqual({ code: "LOYAL50", paise: 5000 });
    expect(invoiceCoupon({ batch_id: "x" })).toBeNull();
  });
});
