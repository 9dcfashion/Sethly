import { describe, expect, it } from "vitest";
import { addMonths, buildItc01, capitalKeptPercent, itc01Csv, itc01Json, oneYearBefore, quartersOrPart, type Itc01Data } from "./itc01";

// D28: stock held on 15 Dec 2025 (switch on 16 Dec) carries ₹3,10,000 of GST; ₹37,800 of it is on bills
// more than one year old → ITC-01 claim ₹2,72,200, to be filed by 15 Jan 2026.
function data(over: Partial<Itc01Data> = {}): Itc01Data {
  return {
    business: { legal_name: "Shree Ganesh Stationery & Gifts", trade_name: null, gstin: "29AACCG1234E1Z5", state_code: "29" },
    scheme: "regular",
    switched: true,
    effective_from: "2025-12-16",
    effective_at: "2025-12-16T04:35:00Z",
    stock_day: "2025-12-15",
    claim_by: "2026-01-15",
    lines: [
      {
        id: "l1", bill_id: "b1", product_id: "calc", product_name: "Calculator", unit_code: "PCS", hsn_code: "8470",
        supplier_gstin: "29AABCM1234E1Z5", supplier_name: "Mysuru Office Supplies", invoice_number: "MOS-1421", invoice_date: "2025-11-15",
        description: "Calculators", gst_rate: 18, itc_eligible: true, quantity: 2000, bought: 2000,
        value_paise: 15_12_222_22, igst_paise: 0, cgst_paise: 1_36_100_00, sgst_paise: 1_36_100_00, cess_paise: 0,
      },
      {
        id: "l2", bill_id: "b2", product_id: "pens", product_name: "Ball-pen box", unit_code: "BOX", hsn_code: "9608",
        supplier_gstin: "29AABCM1234E1Z5", supplier_name: "Mysuru Office Supplies", invoice_number: "MOS-0912", invoice_date: "2024-11-10",
        description: "Ball-pen boxes", gst_rate: 18, itc_eligible: true, quantity: 1000, bought: 1000,
        value_paise: 2_10_000_00, igst_paise: 0, cgst_paise: 18_900_00, sgst_paise: 18_900_00, cess_paise: 0,
      },
    ],
    manual: [],
    uncovered: [],
    ...over,
  };
}

describe("ITC-01", () => {
  it("claims ₹2,72,200 and leaves out the ₹37,800 on bills more than a year old", () => {
    const itc = buildItc01(data());
    expect(itc.oldBefore).toBe("2024-12-16");
    expect(itc.paid.cgstPaise + itc.paid.sgstPaise).toBe(3_10_000_00);
    expect(itc.old.cgstPaise + itc.old.sgstPaise).toBe(37_800_00);
    expect(itc.claim).toEqual({ igstPaise: 0, cgstPaise: 1_36_100_00, sgstPaise: 1_36_100_00, cessPaise: 0 });
    expect(itc.byRate).toEqual([{ rate: 18, valuePaise: 15_12_222_22, igstPaise: 0, cgstPaise: 1_36_100_00, sgstPaise: 1_36_100_00, cessPaise: 0 }]);
    expect(itc.lines.map((l) => [l.invoiceNumber, l.status])).toEqual([["MOS-0912", "old"], ["MOS-1421", "claim"]]);
  });

  it("a bill dated exactly one year before the switch still counts; one day older does not", () => {
    const at = (date: string) => buildItc01(data({ lines: [{ ...data().lines[0], invoice_date: date }] })).lines[0].status;
    expect(at("2024-12-16")).toBe("claim");
    expect(at("2024-12-15")).toBe("old");
    expect(oneYearBefore("2028-02-29")).toBe("2027-02-28");
  });

  it("capital goods: less 5 points for every quarter or part of one since the bill", () => {
    expect(quartersOrPart("2025-06-10", "2025-12-16")).toBe(3);
    expect(quartersOrPart("2025-06-16", "2025-12-16")).toBe(2);
    expect(quartersOrPart("2025-12-16", "2025-12-16")).toBe(0);
    expect(capitalKeptPercent("2025-06-10", "2025-12-16")).toBe(85);
    expect(addMonths("2025-11-30", 3)).toBe("2026-02-28");
    const itc = buildItc01(
      data({
        lines: [],
        manual: [
          {
            id: "m1", kind: "capital", supplier_gstin: null, supplier_name: "Rack Works", invoice_number: "RW-7", invoice_date: "2025-06-10",
            description: "Billing counter", product_id: null, quantity: 1, unit_code: "NOS", taxable_paise: 1_00_000_00, gst_rate: 18,
            igst_paise: 0, cgst_paise: 9_000_00, sgst_paise: 9_000_00, cess_paise: 0,
          },
        ],
      }),
    );
    expect(itc.lines[0]).toMatchObject({ section: "7b3", quarters: 3, keptPercent: 85, status: "claim" });
    expect(itc.claim).toEqual({ igstPaise: 0, cgstPaise: 7_650_00, sgstPaise: 7_650_00, cessPaise: 0 });
    expect(itc.capitalCut.cgstPaise + itc.capitalCut.sgstPaise).toBe(2_700_00);
    expect(itc.bySection["7b3"].cgstPaise).toBe(7_650_00);
  });

  it("blocked purchase lines and lines with no GST earn nothing", () => {
    const itc = buildItc01(data({ lines: [{ ...data().lines[0], itc_eligible: false }, { ...data().lines[0], id: "z", cgst_paise: 0, sgst_paise: 0 }] }));
    expect(itc.lines).toHaveLength(1);
    expect(itc.lines[0].status).toBe("not_eligible");
    expect(itc.notEligible.cgstPaise).toBe(1_36_100_00);
    expect(itc.claim.cgstPaise).toBe(0);
  });

  it("stock no bill covers is listed until a typed bill names the product", () => {
    const uncovered = [{ product_id: "calc", product_name: "Calculator", unit_code: "PCS", hsn_code: "8470", gst_rate: 18, on_hand: 120, quantity: 120 }];
    expect(buildItc01(data({ uncovered })).uncovered).toEqual([expect.objectContaining({ product_id: "calc", left: 120 })]);
    const manual = [
      {
        id: "m2", kind: "input" as const, supplier_gstin: "29AABCM1234E1Z5", supplier_name: null, invoice_number: "OLD-1", invoice_date: "2025-09-01",
        description: "Calculators", product_id: "calc", quantity: 100, unit_code: "PCS", taxable_paise: 50_000_00, gst_rate: 18,
        igst_paise: 0, cgst_paise: 4_500_00, sgst_paise: 4_500_00, cess_paise: 0,
      },
    ];
    expect(buildItc01(data({ uncovered, manual })).uncovered).toEqual([expect.objectContaining({ left: 20 })]);
  });

  it("CSV and JSON in the ITC-01 Table 7(b) layout, only claimed lines", () => {
    const itc = buildItc01(data());
    const csv = itc01Csv(itc);
    expect(csv.headers.slice(2, 9)).toEqual(["GSTIN of supplier", "Invoice number", "Invoice date", "Description", "UQC", "Quantity", "Value (₹)"]);
    expect(csv.rows).toEqual([
      ["7(b)(1)", "Inputs held in stock", "29AABCM1234E1Z5", "MOS-1421", "15-11-2025", "Calculator", "PCS", "2000", "1512222.22", "136100.00", "136100.00", "0.00", "0.00", "0.00"],
    ]);
    expect(itc01Csv(itc, "UTGST").rows[0].slice(9, 12)).toEqual(["136100.00", "0.00", "136100.00"]);
    const json = itc01Json(itc, data());
    expect(json).toMatchObject({ form: "GST ITC-01", claim_under: "18(1)(c)", ceased_composition_from: "16-12-2025", stock_held_on: "15-12-2025", total_claim: 272200 });
    expect(json["7b"].inputs_in_stock).toEqual([
      { ctin: "29AABCM1234E1Z5", inum: "MOS-1421", idt: "15-11-2025", desc: "Calculator", uqc: "PCS", qty: 2000, val: 1512222.22, camt: 136100, samt: 136100, utamt: 0, iamt: 0, csamt: 0 },
    ]);
    expect(json.left_out.more_than_one_year_old).toBe(37800);
  });
});
