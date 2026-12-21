import { describe, expect, it } from "vitest";
import { computeInvoice } from "@/lib/gst/engine";
import { buildGstr1 } from "@/lib/gst-return/gstr1";
import { sampleReturnData } from "@/lib/gst-return/fixtures";
import { summariseItcSplit, type ItcSplitData } from "@/lib/gst-return/itc-split";
import { folioTotals, nightsStayed, roomBillTotals, roomGstLabel, roomGstRate, sacLabel, sacSummary, splitCheckoutTenders } from "./money";

// D19 (30-cases.md): the same menu at three GST treatments, room service on the folio,
// check-out by card. Prices are "+ GST".
const plus = (unitPricePaise: number, gstRate: number, quantity = 1) => ({ quantity, unitPricePaise, priceIncludesTax: false, discountPaise: 0, gstRate, cessRate: 0 });
const bill = (lines: ReturnType<typeof plus>[]) => computeInvoice({ lines, chargeTax: true, isInterState: false, roundOff: true });

describe("D19 bills at the case's numbers", () => {
  it("outlet A (5 %): ₹750 + 18.75 + 18.75 = 787.50, round-off +0.50, ₹788", () => {
    const t = bill([plus(200_00, 5, 2), plus(350_00, 5)]);
    expect([t.taxablePaise, t.cgstPaise, t.sgstPaise, t.roundOffPaise, t.totalPaise]).toEqual([750_00, 18_75, 18_75, 50, 788_00]);
  });

  it("outlet B (18 %, specified premises): ₹750 + 67.50 + 67.50 = ₹885.00", () => {
    const t = bill([plus(200_00, 18, 2), plus(350_00, 18)]);
    expect([t.taxablePaise, t.cgstPaise, t.sgstPaise, t.totalPaise]).toEqual([750_00, 67_50, 67_50, 885_00]);
  });

  it("room service at B: ₹350 + 18 % = ₹413.00", () => {
    expect(bill([plus(350_00, 18)]).totalPaise).toBe(413_00);
  });

  it("check-out: 2 nights × ₹8,200 + CGST 1,476 + SGST 1,476 = ₹19,352; folio ₹19,765", () => {
    const t = roomBillTotals(8_200_00, 2, { chargeTax: true, roundOff: true });
    expect([t.taxablePaise, t.cgstPaise, t.sgstPaise, t.totalPaise]).toEqual([16_400_00, 1_476_00, 1_476_00, 19_352_00]);
    expect(t.totalPaise + 413_00).toBe(19_765_00);
  });

  it("catering at a lawn: 120 × ₹600 + 5 % = ₹75,600", () => {
    const t = bill([plus(600_00, 5, 120)]);
    expect([t.taxablePaise, t.cgstPaise, t.sgstPaise, t.totalPaise]).toEqual([72_000_00, 1_800_00, 1_800_00, 75_600_00]);
  });
});

describe("room GST and nights", () => {
  it("follows the price per night: 18 % above ₹7,500, 5 % up to it", () => {
    expect(roomGstRate(8_200_00)).toBe(18);
    expect(roomGstRate(7_500_00)).toBe(5);
    expect(roomGstRate(7_500_01)).toBe(18);
    expect(roomGstLabel(8_200_00)).toMatch(/18%/);
    // A composition / unregistered seller charges no GST on the room bill.
    expect(roomBillTotals(8_200_00, 1, { chargeTax: false, roundOff: true }).totalPaise).toBe(8_200_00);
  });

  it("counts the nights slept over; a same-day stay is one night", () => {
    expect(nightsStayed("2026-12-17", "2026-12-19")).toBe(2);
    expect(nightsStayed("2026-12-31", "2027-01-02")).toBe(2);
    expect(nightsStayed("2026-12-19", "2026-12-19")).toBe(1);
  });
});

describe("splitting the check-out money", () => {
  it("D19: ₹19,765 on card → ₹413 for room service, ₹19,352 on the room bill", () => {
    const s = splitCheckoutTenders([{ mode: "card", amount_paise: 19_765_00, reference: "4242" }], 413_00, 19_352_00);
    expect(s.collect).toEqual([{ mode: "card", amount_paise: 413_00, reference: "4242" }]);
    expect(s.room).toEqual([{ mode: "card", amount_paise: 19_352_00, reference: "4242" }]);
    expect([s.owedPaise, s.overPaise]).toEqual([0, 0]);
  });

  it("several ways: the earlier bills first, then the room bill; one payment can span both", () => {
    const s = splitCheckoutTenders(
      [
        { mode: "cash", amount_paise: 300_00 },
        { mode: "upi", amount_paise: 5_000_00 },
        { mode: "card", amount_paise: 14_465_00 },
      ],
      413_00,
      19_352_00,
    );
    expect(s.collect).toEqual([
      { mode: "cash", amount_paise: 300_00, reference: null },
      { mode: "upi", amount_paise: 113_00, reference: null },
    ]);
    expect(s.room).toEqual([
      { mode: "upi", amount_paise: 4_887_00, reference: null },
      { mode: "card", amount_paise: 14_465_00, reference: null },
    ]);
    expect(s.owedPaise).toBe(0);
  });

  it("pay later keeps everything owed; part payment keeps the rest owed; more than owed is flagged", () => {
    expect(splitCheckoutTenders([], 413_00, 19_352_00)).toEqual({ collect: [], room: [], owedPaise: 19_765_00, overPaise: 0 });
    const part = splitCheckoutTenders([{ mode: "cash", amount_paise: 10_000_00 }], 413_00, 19_352_00);
    expect([part.owedPaise, part.room[0].amount_paise]).toEqual([9_765_00, 9_587_00]);
    expect(splitCheckoutTenders([{ mode: "card", amount_paise: 20_000_00 }], 413_00, 19_352_00).overPaise).toBe(235_00);
  });
});

describe("the folio summary", () => {
  const lines = [
    { hsn_code: "996331", gst_rate: 18, taxable_paise: 350_00, cgst_paise: 31_50, sgst_paise: 31_50, igst_paise: 0, cess_paise: 0, total_paise: 413_00 },
    { hsn_code: "996311", gst_rate: "18", taxable_paise: 16_400_00, cgst_paise: 1_476_00, sgst_paise: 1_476_00, igst_paise: 0, cess_paise: 0, total_paise: 19_352_00 },
    { hsn_code: "996331", gst_rate: 18, taxable_paise: 700_00, cgst_paise: 63_00, sgst_paise: 63_00, igst_paise: 0, cess_paise: 0, total_paise: 826_00 },
  ];

  it("shows each SAC separately with its GST", () => {
    expect(sacSummary(lines)).toEqual([
      { sac: "996311", rate: 18, taxablePaise: 16_400_00, cgstPaise: 1_476_00, sgstPaise: 1_476_00, igstPaise: 0, cessPaise: 0 },
      { sac: "996331", rate: 18, taxablePaise: 1_050_00, cgstPaise: 94_50, sgstPaise: 94_50, igstPaise: 0, cessPaise: 0 },
    ]);
    expect(sacLabel("996311")).toBe("Room");
    expect(sacLabel("996331")).toMatch(/restaurant service/);
    expect(sacLabel("996334")).toBe("Outdoor catering");
  });

  it("totals: bills, paid at the counter, owed; cancelled bills left out", () => {
    const t = folioTotals([
      { kind: "charge", status: "posted", total_paise: 413_00, charged_paise: 413_00, owed_paise: 0 },
      { kind: "charge", status: "posted", total_paise: 826_00, charged_paise: 500_00, owed_paise: 500_00 },
      { kind: "charge", status: "cancelled", total_paise: 999_00, charged_paise: 999_00, owed_paise: 0 },
      { kind: "room", status: "posted", total_paise: 19_352_00, charged_paise: 0, owed_paise: 0 },
    ]);
    expect(t).toEqual({ billsPaise: 20_591_00, paidAtCounterPaise: 326_00, owedPaise: 500_00, creditedPaise: 0 });
  });
});

describe("GST returns for D19", () => {
  it("the HSN/SAC summary keeps 996331 at 5 %, 996331 at 18 %, 996311 and 996334 apart (4-digit business)", () => {
    const row = (hsn_code: string, gst_rate: number, taxable: number) => ({
      section: "b2c" as const,
      hsn_code,
      unit_code: "NOS",
      quantity: 1,
      description: hsn_code,
      gst_rate,
      taxable_paise: taxable,
      igst_paise: 0,
      cgst_paise: Math.round((taxable * gst_rate) / 200),
      sgst_paise: Math.round((taxable * gst_rate) / 200),
      cess_paise: 0,
    });
    const data = sampleReturnData({
      hsn: [row("996331", 5, 6_00_000_00), row("996331", 18, 2_50_000_00), row("996311", 18, 3_00_000_00), row("996334", 5, 72_000_00)],
    });
    const g = buildGstr1(data, { hsnDigits: 4 });
    expect(g.hsnB2c.map((h) => [h.hsn, h.rate, h.taxablePaise])).toEqual([
      ["996311", 18, 3_00_000_00],
      ["996331", 5, 6_00_000_00],
      ["996331", 18, 2_50_000_00],
      ["996334", 5, 72_000_00],
    ]);
  });

  it("ITC tagged to outlets goes into the GSTR-3B 4(B) reversal with the traced and common parts", () => {
    const heads = (c: number) => ({ igst_paise: 0, cgst_paise: c, sgst_paise: c, cess_paise: 0 });
    const data: ItcSplitData = {
      period: { from: "2026-12-01", to: "2026-12-31" },
      gstin: "30AAJFB3031A1ZI",
      turnover: { total_paise: 12_22_000_00, no_itc_paise: 6_72_000_00, exempt_paise: 0, with_itc_paise: 5_50_000_00, reverse_share: 0.549918 },
      common: { itc: heads(900_00), reverse: heads(494_93) },
      outlets: { turnover: [], parts: [], itc: heads(1_250_00), reverse: heads(750_00) },
      items: [],
      lines: [],
    };
    const s = summariseItcSplit(data);
    expect(s.reverse).toEqual(heads(494_93 + 750_00));
    expect([s.outletItcPaise, s.outletReversePaise, s.commonReversePaise]).toEqual([2_500_00, 1_500_00, 989_86]);
    // A database before 20261223030100 sends no "outlets": nothing changes.
    expect(summariseItcSplit({ ...data, outlets: undefined }).reverse).toEqual(heads(494_93));
  });
});
