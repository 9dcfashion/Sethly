import { describe, expect, it } from "vitest";
import { computeInvoice } from "@/lib/gst";
import {
  creditNoteFor,
  daysBetween,
  paidEach,
  remainingQuantity,
  returnShare,
  returnWindowOf,
  settleExchange,
  windowWarning,
  type BillLine,
} from "./math";

const NONE = { quantity: "0", taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0 };

/** A bill line exactly as the server posts it (same GST engine). */
function line(id: string, input: { quantity: number; unitPricePaise: number; gstRate: number; discountPaise?: number }, inter = false): BillLine {
  const t = computeInvoice({
    lines: [{ quantity: input.quantity, unitPricePaise: input.unitPricePaise, priceIncludesTax: true, gstRate: input.gstRate, discountPaise: input.discountPaise ?? 0 }],
    chargeTax: true,
    isInterState: inter,
    roundOff: true,
  }).lines[0];
  return {
    id,
    quantity: String(input.quantity),
    taxablePaise: t.taxablePaise,
    cgstPaise: t.cgstPaise,
    sgstPaise: t.sgstPaise,
    igstPaise: t.igstPaise,
    cessPaise: t.cessPaise,
    totalPaise: t.totalPaise,
    returned: { ...NONE },
  };
}

describe("returnShare", () => {
  it("C04 Buy-2-Get-1: one of '3 for ₹1,598' is worth ₹532.67, not ₹799", () => {
    const tees = line("t", { quantity: 3, unitPricePaise: 799_00, gstRate: 5, discountPaise: 799_00 });
    expect(tees.totalPaise).toBe(1598_00);
    expect(tees.taxablePaise).toBe(1521_90);
    expect(paidEach(tees)).toBe(532_67);
    const one = returnShare(tees, 1);
    expect(one).toEqual({ taxablePaise: 507_30, cgstPaise: 12_68, sgstPaise: 12_69, igstPaise: 0, cessPaise: 0, totalPaise: 532_67 });
  });

  it("the last unit gets exactly what is left, so shares add up to the line", () => {
    const tees = line("t", { quantity: 3, unitPricePaise: 799_00, gstRate: 5, discountPaise: 799_00 });
    const first = returnShare(tees, 1);
    const afterOne: BillLine = { ...tees, returned: { quantity: "1", ...first } };
    const second = returnShare(afterOne, 1);
    const afterTwo: BillLine = {
      ...tees,
      returned: {
        quantity: "2",
        taxablePaise: first.taxablePaise + second.taxablePaise,
        cgstPaise: first.cgstPaise + second.cgstPaise,
        sgstPaise: first.sgstPaise + second.sgstPaise,
        igstPaise: 0,
        cessPaise: 0,
      },
    };
    const last = returnShare(afterTwo, 1);
    expect([first.totalPaise, second.totalPaise, last.totalPaise]).toEqual([532_67, 532_67, 532_66]);
    expect(first.taxablePaise + second.taxablePaise + last.taxablePaise).toBe(tees.taxablePaise);
    expect(first.cgstPaise + second.cgstPaise + last.cgstPaise).toBe(tees.cgstPaise);
    expect(first.sgstPaise + second.sgstPaise + last.sgstPaise).toBe(tees.sgstPaise);
    expect(remainingQuantity(afterTwo).toString()).toBe("1");
  });

  it("inter-state lines come back as IGST", () => {
    const l = line("x", { quantity: 2, unitPricePaise: 1180_00, gstRate: 18 }, true);
    const s = returnShare(l, 1);
    expect(s.cgstPaise + s.sgstPaise).toBe(0);
    expect(s.igstPaise).toBe(180_00);
    expect(s.totalPaise).toBe(1180_00);
  });

  it("weighed goods return a part quantity", () => {
    const l = line("w", { quantity: 1.5, unitPricePaise: 200_00, gstRate: 0 });
    expect(returnShare(l, "0.25").totalPaise).toBe(50_00);
  });

  it("refuses more than what is left", () => {
    const l = line("a", { quantity: 2, unitPricePaise: 100_00, gstRate: 5 });
    expect(() => returnShare({ ...l, returned: { ...NONE, quantity: "2" } }, 1)).toThrow(/Only 0/);
  });
});

describe("creditNoteFor", () => {
  it("C04 shirt: full return gives back the bill's round-off → ₹1,039.00", () => {
    const shirt = line("s", { quantity: 1, unitPricePaise: 1299_00, gstRate: 5, discountPaise: 259_80 });
    expect(shirt.taxablePaise).toBe(989_72);
    expect(shirt).toMatchObject({ cgstPaise: 24_74, sgstPaise: 24_74 });
    const note = creditNoteFor({ lines: [shirt], roundOffPaise: -20, returnedRoundOffPaise: 0 }, [{ lineId: "s", quantity: 1 }], { roundOff: true });
    expect(note.fullyReturned).toBe(true);
    expect(note.subtotalPaise).toBe(1039_20);
    expect(note.roundOffPaise).toBe(-20);
    expect(note.totalPaise).toBe(1039_00);
  });

  it("C05 sports shoes: part of a bill, rounded to the rupee → ₹2,549.00", () => {
    const shoes = line("a", { quantity: 1, unitPricePaise: 2999_00, gstRate: 5, discountPaise: 449_85 });
    const sandals = line("b", { quantity: 1, unitPricePaise: 1299_00, gstRate: 5 });
    expect(shoes.taxablePaise).toBe(2427_77);
    const note = creditNoteFor({ lines: [shoes, sandals], roundOffPaise: -15, returnedRoundOffPaise: 0 }, [{ lineId: "a", quantity: 1 }], { roundOff: true });
    expect(note.fullyReturned).toBe(false);
    expect(note.cgstPaise + note.sgstPaise).toBe(121_38);
    expect(note.roundOffPaise).toBe(-15);
    expect(note.totalPaise).toBe(2549_00);
    // No round-off when the business does not round.
    expect(creditNoteFor({ lines: [shoes, sandals], roundOffPaise: 0, returnedRoundOffPaise: 0 }, [{ lineId: "a", quantity: 1 }], { roundOff: false }).totalPaise).toBe(2549_15);
  });

  it("skips zero quantities, refuses unknown and repeated lines", () => {
    const a = line("a", { quantity: 1, unitPricePaise: 100_00, gstRate: 5 });
    const note = creditNoteFor({ lines: [a], roundOffPaise: 0, returnedRoundOffPaise: 0 }, [{ lineId: "a", quantity: 0 }], { roundOff: true });
    expect(note.lines).toHaveLength(0);
    expect(note.totalPaise).toBe(0);
    expect(() => creditNoteFor({ lines: [a], roundOffPaise: 0, returnedRoundOffPaise: 0 }, [{ lineId: "zz", quantity: 1 }], { roundOff: true })).toThrow(/does not belong/);
    expect(() =>
      creditNoteFor({ lines: [a], roundOffPaise: 0, returnedRoundOffPaise: 0 }, [{ lineId: "a", quantity: 1 }, { lineId: "a", quantity: 1 }], { roundOff: true }),
    ).toThrow(/twice/);
  });
});

describe("settleExchange", () => {
  it("C04: credit ₹1,039 on a ₹2,999 kurta → customer pays ₹1,960", () => {
    expect(settleExchange({ returnPaise: 1039_00, amountDuePaise: 0, newBillPaise: 2999_00, refundMode: "cash" })).toEqual({
      setAgainstDuePaise: 0,
      appliedPaise: 1039_00,
      customerPaysPaise: 1960_00,
      giveBackPaise: 0,
      keptPaise: 0,
    });
  });

  it("C05: credit ₹2,549 on a ₹3,499 pair → pays ₹950", () => {
    expect(settleExchange({ returnPaise: 2549_00, amountDuePaise: 0, newBillPaise: 3499_00, refundMode: null }).customerPaysPaise).toBe(950_00);
  });

  it("cheaper new item: the rest is given back, or kept as store credit", () => {
    const back = settleExchange({ returnPaise: 2999_00, amountDuePaise: 0, newBillPaise: 799_00, refundMode: "upi" });
    expect(back).toMatchObject({ appliedPaise: 799_00, customerPaysPaise: 0, giveBackPaise: 2200_00, keptPaise: 0 });
    const kept = settleExchange({ returnPaise: 2999_00, amountDuePaise: 0, newBillPaise: 799_00, refundMode: null });
    expect(kept).toMatchObject({ giveBackPaise: 0, keptPaise: 2200_00 });
  });

  it("khata first: the credit reduces what is owed on that bill before anything else", () => {
    expect(settleExchange({ returnPaise: 1299_00, amountDuePaise: 2000_00, newBillPaise: 2999_00, refundMode: "cash" })).toEqual({
      setAgainstDuePaise: 1299_00,
      appliedPaise: 0,
      customerPaysPaise: 2999_00,
      giveBackPaise: 0,
      keptPaise: 0,
    });
    expect(settleExchange({ returnPaise: 1000_00, amountDuePaise: 300_00, newBillPaise: 0, refundMode: "cash" })).toMatchObject({
      setAgainstDuePaise: 300_00,
      giveBackPaise: 700_00,
    });
  });
});

describe("return window", () => {
  it("counts whole days and words the warning plainly", () => {
    expect(daysBetween("2026-12-13", "2026-12-19")).toBe(6);
    expect(windowWarning(6, 7)).toBeNull();
    expect(windowWarning(9, 7)).toBe("Bought 9 days ago. Returns are accepted within 7 days.");
    expect(windowWarning(1, 0)).toBe("Bought yesterday. Returns are accepted on the day of purchase only.");
    expect(windowWarning(400, null)).toBeNull();
  });

  it("defaults: shops and 'both' get the window, restaurants do not unless turned on", () => {
    expect(returnWindowOf({ return_window_days: 7, return_window_on: null, business_type: "retail" })).toBe(7);
    expect(returnWindowOf({ return_window_days: 7, return_window_on: null, business_type: "both" })).toBe(7);
    expect(returnWindowOf({ return_window_days: 7, return_window_on: null, business_type: "restaurant" })).toBeNull();
    expect(returnWindowOf({ return_window_days: 2, return_window_on: true, business_type: "restaurant" })).toBe(2);
    expect(returnWindowOf({ return_window_days: 7, return_window_on: false, business_type: "retail" })).toBeNull();
  });
});
