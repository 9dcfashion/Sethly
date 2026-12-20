import { describe, expect, it } from "vitest";
import { gstCreditDeadline, spreadAmount, valueNoteTotals, valueTax } from "./value-note";

describe("valueTax (credit note for an amount only)", () => {
  it("D11: ₹2,000 at 18 % → taxable 1,694.92, CGST 152.54, SGST 152.54", () => {
    expect(valueTax(2000_00, 18, 0, false)).toEqual({
      taxablePaise: 1694_92,
      cgstPaise: 152_54,
      sgstPaise: 152_54,
      igstPaise: 0,
      cessPaise: 0,
      totalPaise: 2000_00,
    });
  });

  it("another state: IGST", () => {
    expect(valueTax(118_00, 18, 0, true)).toMatchObject({ taxablePaise: 100_00, igstPaise: 18_00, cgstPaise: 0, totalPaise: 118_00 });
  });

  it("nil-rated or app-taxed lines carry no tax", () => {
    expect(valueTax(310_00, 0, 0, false)).toMatchObject({ taxablePaise: 310_00, totalPaise: 310_00 });
    expect(valueTax(100_00, 5, 0, false, true)).toMatchObject({ taxablePaise: 100_00, cgstPaise: 0 });
  });

  it("the note is exactly the amount entered: rounding goes on the round-off", () => {
    // 5 % on ₹100.01: taxable 95.25, CGST = SGST = 2.38 → 100.01; on ₹100.03: 95.27 + 2.38 + 2.38 = 100.03
    const t = valueNoteTotals(
      [
        { amountPaise: 100_01, gstRate: 5, cessRate: 0 },
        { amountPaise: 33_33, gstRate: 18, cessRate: 0 },
      ],
      false,
    );
    expect(t.notePaise).toBe(133_34);
    expect(t.totalPaise + t.roundOffPaise).toBe(133_34);
    expect(Math.abs(t.roundOffPaise)).toBeLessThanOrEqual(2);
  });
});

describe("spreadAmount (whole bill)", () => {
  it("splits in proportion to what is left, the odd paise on the largest lines, adding up exactly", () => {
    const out = spreadAmount(100_00, [
      { id: "a", leftPaise: 200_00 },
      { id: "b", leftPaise: 100_00 },
      { id: "c", leftPaise: 0 },
    ]);
    expect(out.get("a")).toBe(66_67);
    expect(out.get("b")).toBe(33_33);
    expect(out.has("c")).toBe(false);
    expect([...out.values()].reduce((s, v) => s + v, 0)).toBe(100_00);
  });

  it("never gives a line more than it has left", () => {
    const out = spreadAmount(1000_00, [
      { id: "a", leftPaise: 10_00 },
      { id: "b", leftPaise: 5_00 },
    ]);
    expect(out.get("a")).toBe(10_00);
    expect(out.get("b")).toBe(5_00);
  });
});

describe("gstCreditDeadline (section 34)", () => {
  it("is 30 November after the bill's financial year", () => {
    expect(gstCreditDeadline("2025-03-15")).toBe("2025-11-30");
    expect(gstCreditDeadline("2026-11-18")).toBe("2027-11-30");
  });
});
