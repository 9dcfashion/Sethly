import { describe, expect, it } from "vitest";
import { consignmentValuePaise, needsEwayBill, transferDocKind, transferPricePaise } from "./pricing";

describe("transfers by GSTIN (D21)", () => {
  it("same GSTIN is a challan, another GSTIN a tax invoice", () => {
    expect(transferDocKind("29AAPFU0939F1ZV", "29AAPFU0939F1ZV")).toBe("challan");
    expect(transferDocKind("29AAPFU0939F1ZV", "33AAPFU0939F1ZV")).toBe("tax_invoice");
    expect(transferDocKind(null, null)).toBe("challan");
  });

  it("transfer price = cost + 10 %: batter ₹52.80, chutney ₹99", () => {
    expect(transferPricePaise(48_00, 10)).toBe(52_80);
    expect(transferPricePaise(90_00, 10)).toBe(99_00);
    expect(transferPricePaise(null, 10)).toBeNull();
    expect(transferPricePaise(2_100_00, 0)).toBe(2_100_00);
  });

  it("taxable consignment value ₹5,462.10 for Hosur: no e-way bill; over ₹50,000 needs one", () => {
    const hosur = [
      { quantity: 40, ratePaise: 52_80, gstRate: 5 },
      { quantity: 10, ratePaise: 99_00, gstRate: 5 },
      { quantity: 1, ratePaise: 2_100_00, gstRate: 5 },
      { quantity: 40, ratePaise: 56_00, gstRate: 0 },
    ];
    expect(consignmentValuePaise(hosur)).toBe(5_462_10);
    expect(needsEwayBill(hosur)).toBe(false);
    expect(needsEwayBill([{ quantity: 100, ratePaise: 500_00, gstRate: 5 }])).toBe(true);
  });
});
