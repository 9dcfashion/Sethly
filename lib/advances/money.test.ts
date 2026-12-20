import { describe, expect, it } from "vitest";
import {
  advanceTax,
  advanceToApply,
  cancellationSplit,
  lineAmount,
  orderEstimate,
  percentOfAdvance,
  settlement,
  summariseMoney,
  taxPortion,
} from "./money";

describe("advanceTax", () => {
  it("goods: no tax on the advance", () => {
    expect(advanceTax(1000_00, 0)).toEqual({ taxablePaise: 1000_00, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 });
  });

  it("C14: ₹5,000 inclusive of 5% → ₹4,761.90 + ₹119.05 + ₹119.05", () => {
    expect(advanceTax(5000_00, 5)).toEqual({ taxablePaise: 4761_90, cgstPaise: 119_05, sgstPaise: 119_05, igstPaise: 0 });
  });

  it("odd paisa goes to SGST, inter-state goes to IGST, and parts always add up", () => {
    const t = advanceTax(1001_00, 18);
    expect(t.taxablePaise + t.cgstPaise + t.sgstPaise).toBe(1001_00);
    expect(t.sgstPaise - t.cgstPaise).toBeGreaterThanOrEqual(0);
    const i = advanceTax(1001_00, 18, true);
    expect(i.cgstPaise + i.sgstPaise).toBe(0);
    expect(i.taxablePaise + i.igstPaise).toBe(1001_00);
  });
});

describe("taxPortion (mirrors advance_tax_portion in SQL)", () => {
  const receipt = { taxablePaise: 4761_90, cgstPaise: 119_05, sgstPaise: 119_05, igstPaise: 0 };

  it("half of a ₹5,000 service advance takes half of each half (CGST = SGST)", () => {
    const half = taxPortion(5000_00, receipt, 2500_00);
    expect(half).toMatchObject({ cgstPaise: 59_53, sgstPaise: 59_53 });
    expect(half.taxablePaise + half.cgstPaise + half.sgstPaise).toBe(2500_00);
  });

  it("taking everything left takes all of the tax: two halves add back to the receipt", () => {
    const first = taxPortion(5000_00, receipt, 2500_00);
    const left = {
      taxablePaise: receipt.taxablePaise - first.taxablePaise,
      cgstPaise: receipt.cgstPaise - first.cgstPaise,
      sgstPaise: receipt.sgstPaise - first.sgstPaise,
      igstPaise: 0,
    };
    const second = taxPortion(2500_00, left, 2500_00);
    expect(first.cgstPaise + second.cgstPaise).toBe(119_05);
    expect(first.sgstPaise + second.sgstPaise).toBe(119_05);
    expect(first.taxablePaise + second.taxablePaise).toBe(4761_90);
  });

  it("goods: no tax in any part", () => {
    expect(taxPortion(1000_00, { taxablePaise: 1000_00, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 }, 300_00)).toEqual({
      taxablePaise: 300_00,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
    });
  });
});

describe("summariseMoney", () => {
  it("received − refunded − used − kept = available; reversed uses do not count", () => {
    const m = summariseMoney(
      [
        { kind: "receipt", amount_paise: 1000_00 },
        { kind: "receipt", amount_paise: 500_00 },
        { kind: "refund", amount_paise: 200_00 },
      ],
      [
        { kind: "invoice", amount_paise: 800_00, reversed_at: null },
        { kind: "invoice", amount_paise: 300_00, reversed_at: "2026-12-19T10:00:00Z" },
        { kind: "kept", amount_paise: 100_00, reversed_at: null },
      ],
    );
    expect(m).toEqual({ receivedPaise: 1500_00, refundedPaise: 200_00, usedPaise: 800_00, keptPaise: 100_00, availablePaise: 400_00 });
  });
});

describe("billing with an advance", () => {
  it("C18: ₹2,560 bill, ₹1,000 advance → customer pays ₹1,560", () => {
    expect(settlement(2560_00, 1000_00)).toEqual({ advancePaise: 1000_00, balancePaise: 1560_00, extraPaise: 0 });
  });

  it("advance bigger than the bill: the bill is covered, the rest is left to refund", () => {
    expect(settlement(800_00, 1000_00)).toEqual({ advancePaise: 800_00, balancePaise: 0, extraPaise: 200_00 });
    expect(advanceToApply(0, 500_00)).toBe(0);
  });

  it("cancellation: refund capped at what is available, the rest kept", () => {
    expect(cancellationSplit(1000_00, 500_00)).toEqual({ refundPaise: 500_00, keptPaise: 500_00 });
    expect(cancellationSplit(1000_00, 5000_00)).toEqual({ refundPaise: 1000_00, keptPaise: 0 });
    expect(cancellationSplit(1000_00, -5)).toEqual({ refundPaise: 0, keptPaise: 1000_00 });
  });

  it("policy share rounded to the rupee", () => {
    expect(percentOfAdvance(1000_00, 50)).toBe(500_00);
    expect(percentOfAdvance(999_99, 50)).toBe(500_00);
    expect(percentOfAdvance(1000_00, 100)).toBe(1000_00);
    expect(percentOfAdvance(1000_00, 0)).toBe(0);
  });
});

describe("orderEstimate", () => {
  it("1.5 kg × ₹1,600 inclusive = ₹2,400", () => {
    expect(orderEstimate([{ quantity: "1.5", unit_price_paise: 1600_00, price_includes_tax: true, gst_rate: 5 }], { chargeTax: true, roundOff: true })).toBe(
      2400_00,
    );
  });

  it("25 plates × ₹650 + 5% GST = ₹17,062.50 (₹17,063 rounded)", () => {
    const items = [{ quantity: 25, unit_price_paise: 650_00, price_includes_tax: false, gst_rate: 5 }];
    expect(orderEstimate(items, { chargeTax: true, roundOff: false })).toBe(17062_50);
    expect(orderEstimate(items, { chargeTax: true, roundOff: true })).toBe(17063_00);
    expect(orderEstimate(items, { chargeTax: false, roundOff: false })).toBe(16250_00);
  });

  it("an incomplete line gives 0 instead of failing", () => {
    expect(orderEstimate([{ quantity: "", unit_price_paise: 100, price_includes_tax: true, gst_rate: 5 }], { chargeTax: true, roundOff: true })).toBe(0);
    expect(lineAmount("1.6", 1600_00)).toBe(2560_00);
    expect(lineAmount("abc", 100)).toBe(0);
  });
});
