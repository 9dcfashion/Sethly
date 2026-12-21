import { describe, expect, it } from "vitest";
import { buildCmp08, cmp08Csv, cmp08DueDate, cmp08DueText, cmp08Json, compositionTax, daysBetween, lateInterest, quarterLabel, quarterOf, type Cmp08Data } from "./cmp08";

// D28: Shree Ganesh Stationery, Mysuru, composition 1 %; Q3 (Oct–Dec 2025) up to the switch on 16 Dec:
// taxable turnover ₹42,60,000 (₹32,500 billed in the app, the rest before Sethly) → ₹21,300 CGST + ₹21,300 SGST.
function data(over: Partial<Cmp08Data> = {}): Cmp08Data {
  return {
    quarter_from: "2025-10-01",
    quarter_to: "2025-12-31",
    until: "2025-12-15",
    cut_at: "2025-12-16T04:35:00Z",
    switched: true,
    scheme: "regular",
    kind: "goods",
    rate: 1,
    gstin: "29AACCG1234E1Z5",
    legal_name: "Shree Ganesh Stationery & Gifts",
    trade_name: null,
    state_code: "29",
    bills: { count: 1, taxable_paise: 32_500_00, exempt_paise: 0 },
    notes: { count: 0, taxable_paise: 0, exempt_paise: 0 },
    inputs: {
      before_taxable_paise: 42_27_500_00,
      before_exempt_paise: 9_80_000_00,
      rcm_value_paise: 0,
      rcm_igst_paise: 0,
      rcm_cgst_paise: 0,
      rcm_sgst_paise: 0,
      rcm_cess_paise: 0,
      paid_on: null,
      interest_paise: null,
    },
    today: "2026-01-10",
    ...over,
  };
}

describe("CMP-08", () => {
  it("works out the case's ₹42,600 in equal halves, due 18 Jan", () => {
    const c = buildCmp08(data());
    expect(c.outward.taxablePaise).toBe(42_60_000_00);
    expect(c.tax).toEqual({ igstPaise: 0, cgstPaise: 21_300_00, sgstPaise: 21_300_00, cessPaise: 0 });
    expect(c.rows[0]).toMatchObject({ key: "outward", valuePaise: 52_40_000_00, cgstPaise: 21_300_00, sgstPaise: 21_300_00 });
    expect(c.dueDate).toBe("2026-01-18");
    expect(c.interest).toMatchObject({ cgstPaise: 0, sgstPaise: 0, days: 0 });
    expect(c.totalPaise).toBe(42_600_00);
    expect(c).toMatchObject({ label: "Oct–Dec 2025", fyQuarter: 3, fyLabel: "2025-26", retPeriod: "122025", switched: true, running: false });
  });

  it("nets returns on composition bills and adds tax on reverse-charge purchases", () => {
    const c = buildCmp08(
      data({
        notes: { count: 1, taxable_paise: 2_500_00, exempt_paise: 0 },
        inputs: { ...data().inputs!, rcm_value_paise: 10_000_00, rcm_cgst_paise: 900_00, rcm_sgst_paise: 900_00 },
      }),
    );
    expect(c.outward.taxablePaise).toBe(42_57_500_00);
    expect(c.rows[0].cgstPaise).toBe(21_287_50);
    expect(c.rows[1]).toMatchObject({ key: "rcm", valuePaise: 10_000_00, cgstPaise: 900_00, sgstPaise: 900_00 });
    expect(c.tax.cgstPaise).toBe(22_187_50);
    expect(c.rows[2]).toMatchObject({ key: "tax", valuePaise: null, cgstPaise: 22_187_50 });
  });

  it("charges 18 % a year from the day after the due date, or takes the typed interest", () => {
    const late = buildCmp08(data({ inputs: { ...data().inputs!, paid_on: "2026-01-28" } }));
    expect(late.interest.days).toBe(10);
    expect(late.interest.cgstPaise).toBe(lateInterest(21_300_00, 10));
    expect(late.interest.cgstPaise).toBe(105_04);
    expect(late.totalPaise).toBe(42_600_00 + 2 * 105_04);
    const unpaid = buildCmp08(data(), "2026-01-20");
    expect(unpaid.interest).toMatchObject({ days: 2, untilDate: "2026-01-20", typed: false });
    const typed = buildCmp08(data({ inputs: { ...data().inputs!, interest_paise: 101 } }), "2026-02-20");
    expect(typed.interest).toMatchObject({ typed: true, cgstPaise: 51, sgstPaise: 50 });
  });

  it("restaurants pay 5 % on the whole turnover, traders 1 % on taxable supplies only", () => {
    expect(compositionTax(1_00_000_00, 5)).toEqual({ cgstPaise: 2_500_00, sgstPaise: 2_500_00 });
    const r = buildCmp08(data({ kind: "restaurant", rate: 5, inputs: null, bills: { count: 3, taxable_paise: 90_000_00, exempt_paise: 10_000_00 } }));
    expect(r.outward.basePaise).toBe(1_00_000_00);
    expect(r.tax.cgstPaise).toBe(2_500_00);
    const g = buildCmp08(data({ inputs: null, bills: { count: 3, taxable_paise: 90_000_00, exempt_paise: 10_000_00 } }));
    expect(g.outward.basePaise).toBe(90_000_00);
    expect(g.tax.cgstPaise).toBe(450_00);
  });

  it("quarters, due dates and the portal layout", () => {
    expect(quarterOf("2026-12-21")).toEqual({ from: "2026-10-01", to: "2026-12-31" });
    expect(quarterOf("2027-02-10")).toEqual({ from: "2027-01-01", to: "2027-03-31" });
    expect(quarterLabel("2027-01-01")).toBe("Jan–Mar 2027");
    expect(cmp08DueDate("2027-03-31")).toBe("2027-04-18");
    expect(daysBetween("2026-01-18", "2026-01-21")).toBe(3);
    const c = buildCmp08(data());
    const csv = cmp08Csv(c);
    expect(csv.headers).toEqual(["Sr. No.", "Description", "Value (₹)", "Integrated tax (₹)", "Central tax (₹)", "State tax (₹)", "Cess (₹)"]);
    expect(csv.rows[0]).toEqual(["1", "Outward supplies (including exempt supplies)", "5240000.00", "0.00", "21300.00", "21300.00", "0.00"]);
    expect(csv.rows[2][1]).toBe("Tax payable (1+2)");
    expect(cmp08Csv(c, "UTGST").headers[5]).toBe("UT tax (₹)");
    const json = cmp08Json(c, data());
    expect(json).toMatchObject({ form: "GST CMP-08", gstin: "29AACCG1234E1Z5", ret_period: "122025", total_payable: 42600 });
    expect(json.tax_details.outward).toEqual({ txval: 5240000, iamt: 0, camt: 21300, samt: 21300, csamt: 0 });
    expect(cmp08DueText(c, "2026-01-10")).toBe("Due by 18/01/2026");
    expect(cmp08DueText(c, "2026-01-19")).toBe("Late by 1 day (due 18/01/2026)");
  });

  it("a quarter still running is marked so", () => {
    const c = buildCmp08(data({ switched: false, cut_at: null, until: "2025-12-31", today: "2025-11-15" }));
    expect(c.running).toBe(true);
  });
});
