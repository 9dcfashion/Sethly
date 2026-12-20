import { describe, expect, it } from "vitest";
import { applyEcoDetails } from "./eco";
import { sampleReturnData, testGstin } from "./fixtures";
import { buildGstr1 } from "./gstr1";
import { buildGstr1Json } from "./json";
import { periodFromKey } from "./period";
import { getGstTable } from "./tables";

const ONDC = testGstin("29AAFCO1234D1Z");

describe("GSTR-1 table 14 and the 9(5) edge (applyEcoDetails)", () => {
  it("leaves the pack as it is without details", () => {
    const data = sampleReturnData();
    expect(applyEcoDetails(data, null)).toBe(data);
  });

  it("a big inter-state B2C bill whose own part is ₹1,00,000 or less is B2C small, and its credit notes follow", () => {
    const base = sampleReturnData();
    // inv-3: ₹1,26,000, of which ₹30,000 is food on which the app pays the GST (9(5)).
    const data = applyEcoDetails(
      { ...base, notes: [...base.notes, { ...base.notes[0], id: "cn-3", invoice_id: "inv-3", invoice_section: "b2cl" }] },
      { tcs: [], operator_parts: [{ invoice_id: "inv-3", operator_paise: 30_000_00 }] },
    );
    expect(data.big.map((b) => b.id)).toEqual(["inv-1", "inv-2"]);
    const gujarat = data.small.find((r) => r.place_of_supply_state === "24" && Number(r.gst_rate) === 5);
    expect(gujarat).toMatchObject({ invoice_count: 2, taxable_paise: 47_619_05 + 1_20_000_00, igst_paise: 2_380_95 + 6_000_00 });
    expect(data.notes.find((n) => n.id === "cn-3")?.invoice_section).toBe("b2cs");
    expect(data.notes.find((n) => n.id === "cn-1")?.invoice_section).toBe("b2b");
    const gstr1 = buildGstr1(data);
    expect(gstr1.b2cl).toEqual([]);
  });

  it("above the limit it stays B2C large, with the shop's own value; a B2B bill shows its own value too", () => {
    const data = applyEcoDetails(sampleReturnData(), {
      tcs: [],
      operator_parts: [
        { invoice_id: "inv-3", operator_paise: 10_000_00 },
        { invoice_id: "inv-1", operator_paise: 300_00 },
      ],
    });
    const gstr1 = buildGstr1(data);
    expect(gstr1.b2cl.map((i) => i.valuePaise)).toEqual([1_16_000_00]);
    expect(gstr1.b2b.find((i) => i.invoiceId === "inv-1")?.valuePaise).toBe(12_000_00);
  });

  it("table 14(a): marketplace sales by the operator's GSTIN with their tax, in the tables, the JSON (clttx) and next to 14(b)", () => {
    const data = applyEcoDetails(sampleReturnData({ eco: [{ operator_gstin: "27AADCZ9281Z1ZO", operator_name: "Zomato", value_paise: 45_020_00 }] }), {
      tcs: [
        { operator_gstin: ONDC, operator_name: "ONDC", value_paise: 2_000_00, igst_paise: 360_00, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, returned_paise: 0 },
        // A month where everything sold through it came back: nothing to report.
        { operator_gstin: "29AAACA0000A1ZZ", operator_name: "Amazon", value_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, returned_paise: 0 },
      ],
      operator_parts: [],
    });
    const gstr1 = buildGstr1(data);
    expect(gstr1.ecoTcs).toEqual([{ etin: ONDC, name: "ONDC", valuePaise: 2_000_00, taxablePaise: 2_000_00, igstPaise: 360_00, cgstPaise: 0, sgstPaise: 0, cessPaise: 0 }]);
    const json = buildGstr1Json(gstr1, periodFromKey("2026-11")!);
    expect(json.supeco?.clttx).toEqual([{ etin: ONDC, suppval: 2000, igst: 360, cgst: 0, sgst: 0, cess: 0, flag: "N" }]);
    expect(json.supeco?.paytx?.[0]).toMatchObject({ etin: "27AADCZ9281Z1ZO", suppval: 45020 });
    const table = getGstTable("eco")!;
    const rows = table.rows(gstr1, {} as never);
    expect(rows.map((r) => [r.nature, r.etin, r.value_paise])).toEqual([
      ["14(a) TCS u/s 52", ONDC, 2_000_00],
      ["14(b) Tax paid by operator u/s 9(5)", "27AADCZ9281Z1ZO", 45_020_00],
    ]);
  });

  it("a return in the month is netted but the row stays, so the reversal is visible", () => {
    const data = applyEcoDetails(sampleReturnData(), {
      tcs: [{ operator_gstin: ONDC, operator_name: "ONDC", value_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, returned_paise: 2_000_00 }],
      operator_parts: [],
    });
    expect(data.eco_tcs).toHaveLength(1);
    expect(buildGstr1(data).ecoTcs?.[0].valuePaise).toBe(0);
  });
});
