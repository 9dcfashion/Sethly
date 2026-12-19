import { describe, expect, it } from "vitest";
import { formatINR } from "@/lib/money";
import { cleanCounts, countTotalPaise, needsReason, parseCount, sourceLabel, suggestedClosingFloat, variance } from "./drawer";

describe("counting the drawer by notes", () => {
  it("adds up notes and coins in paise", () => {
    // C25: 4 × ₹500 + 2 × ₹200 + 1 × ₹10 = ₹2,410
    expect(countTotalPaise({ "500": 4, "200": 2, "10": 1 })).toBe(2410_00);
    expect(countTotalPaise({})).toBe(0);
    expect(countTotalPaise({ "1": 7, "2": 3, "5": 1 })).toBe(18_00);
  });

  it("ignores negative, fractional and missing counts", () => {
    expect(countTotalPaise({ "500": -2, "100": 1.9 })).toBe(100_00);
  });

  it("reads a typed count: blank is zero, anything not a whole number is refused", () => {
    expect(parseCount("")).toBe(0);
    expect(parseCount(" 12 ")).toBe(12);
    expect(parseCount("1.5")).toBeNull();
    expect(parseCount("-3")).toBeNull();
    expect(parseCount("abc")).toBeNull();
  });

  it("keeps only real counts for the server", () => {
    expect(cleanCounts({ "500": 4, "200": 0, "100": 2.7 })).toEqual({ "500": 4, "100": 2 });
  });
});

describe("short and over", () => {
  it("words the difference against what should be in the drawer", () => {
    // C25 after the UPI fix: expected ₹22,380, counted ₹22,230 → short by ₹150.
    expect(variance(22380_00, 22230_00, formatINR)).toMatchObject({ status: "short", differencePaise: -150_00, text: "Short by ₹150.00" });
    expect(variance(2750_00, 2750_00, formatINR)).toMatchObject({ status: "match", text: "Cash matches" });
    expect(variance(2750_00, 2770_00, formatINR)).toMatchObject({ status: "over", differencePaise: 20_00 });
  });

  it("asks for a reason only above the business's threshold, short or over", () => {
    expect(needsReason(-340_00, 100_00)).toBe(true);
    expect(needsReason(340_00, 100_00)).toBe(true);
    expect(needsReason(-100_00, 100_00)).toBe(false);
    expect(needsReason(-1, 0)).toBe(true);
    expect(needsReason(0, 0)).toBe(false);
  });

  it("suggests leaving today's float for tomorrow, never more than was counted", () => {
    expect(suggestedClosingFloat(2000_00, 2410_00)).toBe(2000_00);
    expect(suggestedClosingFloat(2000_00, 1500_00)).toBe(1500_00);
    expect(suggestedClosingFloat(2000_00, null)).toBe(2000_00);
    expect(suggestedClosingFloat(0, 5000_00)).toBe(0);
  });
});

describe("cash sources", () => {
  it("names the known sources and makes a readable label for new ones", () => {
    expect(sourceLabel("paid_out")).toBe("Paid out");
    expect(sourceLabel("pickup")).toBe("Taken out (owner / bank)");
    expect(sourceLabel("khata_receipt")).toBe("Khata payments in cash");
    expect(sourceLabel("gift_voucher_sale")).toBe("Gift voucher sale");
  });
});
