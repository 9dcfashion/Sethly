import { describe, expect, it } from "vitest";
import { computeInvoice } from "@/lib/gst";
import {
  cashLimitWarning,
  formatVoucherCode,
  isVoucherCode,
  jewelleryPlan,
  kitAvailability,
  kitRate,
  kitTaxNote,
  marginLines,
  normaliseVoucherCode,
  oldGoldValue,
  voucherUse,
} from "./money";
import { parseSerialList, serialIssue, serialNote, warrantyState } from "./serials";

const usedTv = { serialId: "00000000-0000-4000-8000-000000000001", serial: "EX-2627-00001", description: 'Old 32" LED TV', hsnCode: "8528", gstRate: 18, costPaise: 6_000_00 };

describe("margin scheme (Rule 32(5))", () => {
  it("D11: a used TV bought for ₹6,000 sold for ₹6,500 pays GST only inside the ₹500 margin", () => {
    const plan = marginLines(usedTv, 6_500_00, { chargeTax: true, isInterState: false });
    expect(plan.lines.map((l) => [l.unit_price_paise, l.gst_rate, l.margin?.role])).toEqual([
      [6_000_00, 0, "cost"],
      [500_00, 18, "margin"],
    ]);
    expect(plan.marginPaise).toBe(500_00);
    expect(plan.taxablePaise).toBe(423_72); // CGST = SGST = 38.14 backed out of the ₹500 margin
    expect(plan.taxPaise).toBe(76_28);
    expect(plan.totalPaise).toBe(6_500_00);
  });

  it("charges nothing when sold at or below what was paid", () => {
    const below = marginLines(usedTv, 5_500_00, { chargeTax: true, isInterState: false });
    expect(below.lines).toHaveLength(1);
    expect(below.lines[0].unit_price_paise).toBe(5_500_00);
    expect([below.marginPaise, below.taxPaise]).toEqual([0, 0]);
    expect(marginLines(usedTv, 6_000_00, { chargeTax: true, isInterState: false }).lines).toHaveLength(1);
  });

  it("C06: a used phone bought for ₹6,000 resold for ₹8,000 (inter-state IGST on ₹2,000 margin)", () => {
    const plan = marginLines({ ...usedTv, description: "Used phone" }, 8_000_00, { chargeTax: true, isInterState: true });
    expect(plan.taxablePaise).toBe(1_694_92);
    expect(plan.taxPaise).toBe(305_08);
  });

  it("refuses a missing price", () => {
    expect(() => marginLines(usedTv, 0, { chargeTax: true, isInterState: false })).toThrow(/selling price/);
  });
});

describe("exchange and bank offers do not lower the taxable value", () => {
  it("D11: TV ₹47,990 + installation ₹1,180 stays taxable ₹41,669.49 whatever the payments", () => {
    const totals = computeInvoice({
      lines: [
        { quantity: 1, unitPricePaise: 47_990_00, priceIncludesTax: true, discountPaise: 0, gstRate: 18, cessRate: 0 },
        { quantity: 1, unitPricePaise: 1_180_00, priceIncludesTax: true, discountPaise: 0, gstRate: 18, cessRate: 0 },
      ],
      billDiscountPaise: 0,
      chargeTax: true,
      isInterState: false,
      roundOff: true,
    });
    expect(totals.taxablePaise).toBe(41_669_50); // case 41,669.49: within the 1-2 paise per rate the case allows
    expect(totals.totalPaise).toBe(49_170_00);
    // A shop-funded discount of the same ₹3,000 WOULD lower it: that is the difference the payment dialog explains.
    const discounted = computeInvoice({
      lines: [{ quantity: 1, unitPricePaise: 47_990_00, priceIncludesTax: true, discountPaise: 3_000_00, gstRate: 18, cessRate: 0 }],
      billDiscountPaise: 0,
      chargeTax: true,
      isInterState: false,
      roundOff: true,
    });
    expect(discounted.taxablePaise).toBeLessThan(40_669_49);
  });
});

describe("gift vouchers", () => {
  it("reads codes however they are typed and prints them in groups", () => {
    expect(normaliseVoucherCode("k7mx 9qpa-3trw")).toBe("K7MX9QPA3TRW");
    expect(formatVoucherCode("0A1B2C3D4E5F")).toBe("0A1B-2C3D-4E5F");
    expect(isVoucherCode("0a1b-2c3d-4e5f")).toBe(true);
    expect(isVoucherCode("0A1B-2C3D")).toBe(false);
    expect(isVoucherCode("ZZZZ-ZZZZ-ZZZZ")).toBe(false);
  });

  it("uses what is left on the voucher, never more than the bill needs", () => {
    expect(voucherUse(1_000_00, 1_350_00)).toBe(1_000_00);
    expect(voucherUse(1_000_00, 600_00)).toBe(600_00);
    expect(voucherUse(0, 600_00)).toBe(0);
  });
});

describe("kits / hampers", () => {
  const parts = [
    { name: "Chocolate box", gstRate: 5, hsnCode: "1806", quantity: "1", stock: 50 },
    { name: "Almonds", gstRate: 5, hsnCode: "0802", quantity: "1", stock: 50 },
    { name: "Perfume 100 ml", gstRate: 18, hsnCode: "3303", quantity: "1", stock: 34 },
    { name: "Ribbon", gstRate: 5, hsnCode: "5807", quantity: "0.5", stock: null },
  ];

  it("C07: is taxed at the highest component rate", () => {
    expect(kitRate(parts)).toEqual({ gstRate: 18, hsnCode: "3303", setBy: "Perfume 100 ml" });
    expect(kitTaxNote(18, "Perfume 100 ml")).toBe("Mixed supply: taxed at 18% (highest item: Perfume 100 ml)");
    // 40 hampers at ₹1,800 + GST to a Karnataka company: IGST 18 % on ₹72,000.
    const totals = computeInvoice({
      lines: [{ quantity: 40, unitPricePaise: 1_800_00, priceIncludesTax: false, discountPaise: 0, gstRate: 18, cessRate: 0 }],
      billDiscountPaise: 0,
      chargeTax: true,
      isInterState: true,
      roundOff: true,
    });
    expect([totals.taxablePaise, totals.igstPaise, totals.totalPaise]).toEqual([72_000_00, 12_960_00, 84_960_00]);
  });

  it("shows the shortage before dispatch: 34 perfumes make 34 hampers", () => {
    expect(kitAvailability(parts, 40)).toEqual({ makes: 34, short: [{ name: "Perfume 100 ml", need: "40", have: "34" }] });
    expect(kitAvailability(parts, 10).short).toEqual([]);
    expect(kitAvailability([{ name: "Service", gstRate: 18, hsnCode: null, quantity: "1", stock: null }]).makes).toBeNull();
  });
});

describe("jewellery", () => {
  it("C08: 20.250 g net at ₹12,000/g, making 12 %, stones ₹6,000, hallmarking ₹45", () => {
    const plan = jewelleryPlan({
      description: "Necklace",
      purity: "22K",
      huid: "ab12cd",
      grossWeightG: "21.100",
      stoneWeightG: "0.850",
      ratePerGPaise: 12_000_00,
      making: { kind: "percent", percent: "12" },
      stonesPaise: 6_000_00,
      hallmarkPaise: 45_00,
    });
    expect(plan.netWeightG).toBe("20.250");
    expect([plan.metalPaise, plan.makingPaise, plan.taxablePaise]).toEqual([2_43_000_00, 29_160_00, 2_78_205_00]);
    expect(plan.lines[0].description).toContain("HUID AB12CD");
    const totals = computeInvoice({
      lines: plan.lines.map((l) => ({ quantity: l.quantity, unitPricePaise: l.unitPricePaise, priceIncludesTax: false, discountPaise: 0, gstRate: 3, cessRate: 0 })),
      billDiscountPaise: 0,
      chargeTax: true,
      isInterState: false,
      roundOff: true,
    });
    expect(totals.taxablePaise).toBe(2_78_205_00);
    expect(totals.cgstPaise + totals.sgstPaise).toBe(8_346_16); // 1.5 % each: 4,173.08 + 4,173.08
    expect(totals.totalPaise).toBe(2_86_551_00);
  });

  it("values old gold by its fine weight", () => {
    expect(oldGoldValue("12.000", "83", 13_000_00)).toEqual({ fineWeightG: "9.960", valuePaise: 1_29_480_00 });
    expect(() => oldGoldValue("12", "120", 1)).toThrow(/Purity/);
  });

  it("refuses stones heavier than the piece", () => {
    expect(() =>
      jewelleryPlan({ description: "Ring", purity: "22K", huid: "", grossWeightG: "2", stoneWeightG: "2", ratePerGPaise: 100, making: { kind: "amount", paise: 0 }, stonesPaise: 0, hallmarkPaise: 0 }),
    ).toThrow(/stone weight/);
  });

  it("warns at ₹2 lakh cash (s.269ST)", () => {
    expect(cashLimitWarning(1_99_999_00)).toBeNull();
    expect(cashLimitWarning(2_00_000_00)).toMatch(/269ST/);
  });
});

describe("serials", () => {
  it("reads a pasted or scanned list", () => {
    expect(parseSerialList("tv55-a1001\nTV55-A1002, tv55-a1001\n3569 8712 3456 789;bad serial!")).toEqual({
      serials: ["TV55-A1001", "TV55-A1002", "356987123456789"],
      invalid: ["BADSERIAL!"],
      repeated: ["TV55-A1001"],
    });
  });

  it("asks for one serial per piece", () => {
    expect(serialIssue({ name: "Phone", quantity: "2", serials: ["A"] })).toBe('Scan the serial number of each "Phone" (1 of 2 scanned)');
    expect(serialIssue({ name: "Phone", quantity: "1", serials: ["A"] })).toBeNull();
    expect(serialIssue({ name: "Phone", quantity: "1" })).toBeNull();
    expect(serialNote(["A1", "A2"])).toBe("S/N: A1, A2");
  });

  it("tells whether a piece is under warranty", () => {
    expect(warrantyState("2027-12-13", "2026-12-19").active).toBe(true);
    expect(warrantyState("2026-12-13", "2026-12-19").active).toBe(false);
    expect(warrantyState(null, "2026-12-19").label).toBe("No warranty recorded");
  });
});
