import { describe, expect, it } from "vitest";
import { buildGstr1 } from "@/lib/gst-return/gstr1";
import { buildGstr3b } from "@/lib/gst-return/gstr3b";
import { buildGstr1Json } from "@/lib/gst-return/json";
import { periodFromKey } from "@/lib/gst-return/period";
import { sampleReturnData } from "@/lib/gst-return/fixtures";
import { getGstTable, tableCsv } from "@/lib/gst-return/tables";
import type { NoteRow } from "@/lib/gst-return/types";
import { buildAmendments, correctionsSummary, mergeCorrections, type AmendmentRow, type AmendmentSnapshot, type CorrectionsData } from "./gst";

function snap(over: Partial<AmendmentSnapshot>): AmendmentSnapshot {
  return {
    customer_gstin: null,
    customer_name: null,
    customer_address: null,
    customer_state_code: null,
    supply_type: "b2b",
    place_of_supply_state: "27",
    is_inter_state: false,
    taxable_paise: 0,
    igst_paise: 0,
    cgst_paise: 0,
    sgst_paise: 0,
    cess_paise: 0,
    total_paise: 0,
    rates: [],
    ...over,
  };
}

// D26 recorded in December for November bills.
const posFix: AmendmentRow = {
  id: "a-d",
  kind: "place_of_supply",
  invoice_id: "inv-1102",
  invoice_number: "SSE/1102",
  invoice_date: "2026-11-01",
  reverse_charge: false,
  invoice_period: "2026-11-01",
  original: snap({
    customer_gstin: "27ABCFM4444D1Z9",
    customer_name: "Mehta Industries",
    place_of_supply_state: "29",
    is_inter_state: true,
    taxable_paise: 40000_00,
    igst_paise: 7200_00,
    total_paise: 47200_00,
    rates: [{ gst_rate: 18, taxable_paise: 40000_00, igst_paise: 7200_00, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 }],
  }),
  revised: snap({
    customer_gstin: "27ABCFM4444D1Z9",
    customer_name: "Mehta Industries",
    place_of_supply_state: "27",
    is_inter_state: false,
    taxable_paise: 40000_00,
    cgst_paise: 3600_00,
    sgst_paise: 3600_00,
    total_paise: 47200_00,
    rates: [{ gst_rate: 18, taxable_paise: 40000_00, igst_paise: 0, cgst_paise: 3600_00, sgst_paise: 3600_00, cess_paise: 0 }],
  }),
  reason: "POS keyed as 27",
  created_at: "2026-12-22T06:00:00Z",
  igst_delta_paise: -7200_00,
  cgst_delta_paise: 3600_00,
  sgst_delta_paise: 3600_00,
  cess_delta_paise: 0,
};

const b2cToB2b: AmendmentRow = {
  ...posFix,
  id: "a-b",
  kind: "b2c_to_b2b",
  invoice_id: "inv-1201",
  invoice_number: "SSE/1201",
  invoice_date: "2026-11-25",
  original: snap({ supply_type: "b2c", customer_name: "Mr Joshi", taxable_paise: 25000_00, cgst_paise: 2250_00, sgst_paise: 2250_00, total_paise: 29500_00 }),
  revised: snap({
    customer_gstin: "27AAJFJ3333C1Z2",
    customer_name: "Joshi Electricals",
    taxable_paise: 25000_00,
    cgst_paise: 2250_00,
    sgst_paise: 2250_00,
    total_paise: 29500_00,
    rates: [{ gst_rate: 18, taxable_paise: 25000_00, igst_paise: 0, cgst_paise: 2250_00, sgst_paise: 2250_00, cess_paise: 0 }],
  }),
  igst_delta_paise: 0,
  cgst_delta_paise: 0,
  sgst_delta_paise: 0,
};

const corrections: CorrectionsData = {
  amendments: [posFix, b2cToB2b],
  b2cs_base: [
    {
      invoice_period: "2026-11-01",
      place_of_supply_state: "27",
      is_inter_state: false,
      gst_rate: "18.00",
      original: { taxable_paise: 30000_00, igst_paise: 0, cgst_paise: 2700_00, sgst_paise: 2700_00, cess_paise: 0 },
      moved: { taxable_paise: 25000_00, igst_paise: 0, cgst_paise: 2250_00, sgst_paise: 2250_00, cess_paise: 0 },
    },
  ],
  value_lines: [],
  commercial: [{ id: "c1", note_number: "CCN/2627/00001", note_date: "2026-12-22", amount_paise: 11800_00, customer_name: "Raj Electricals", reason: "Rate difference", invoice_number: "SSE/2988" }],
  reissues: [],
};

describe("amendments in December's GSTR-1 and GSTR-3B (D26)", () => {
  it("Table 9A has the original number and date with the revised details; Table 10 the revised B2C total", () => {
    const a = buildAmendments(corrections);
    expect(a.count).toBe(2);
    expect(a.taxDelta).toEqual({ taxablePaise: 0, igstPaise: -7200_00, cgstPaise: 3600_00, sgstPaise: 3600_00, cessPaise: 0 });
    expect(a.b2ba.map((x) => [x.originalNumber, x.ctin, x.pos, x.interState])).toEqual([
      ["SSE/1102", "27ABCFM4444D1Z9", "27", false],
      ["SSE/1201", "27AAJFJ3333C1Z2", "27", false],
    ]);
    expect(a.b2csa).toEqual([
      expect.objectContaining({ omon: "112026", pos: "27", rate: 18, taxablePaise: 5000_00, cgstPaise: 450_00, sgstPaise: 450_00, movedPaise: 25000_00 }),
    ]);
  });

  it("goes into the portal JSON, the tables and 3.1(a); the filed month's own data is untouched", () => {
    const data = sampleReturnData({ corrections });
    const g = buildGstr1(data);
    const b = buildGstr3b(data, g);
    const plain = buildGstr3b(sampleReturnData(), buildGstr1(sampleReturnData()));
    expect(b.outward[0].igstPaise - plain.outward[0].igstPaise).toBe(-7200_00);
    expect(b.outward[0].cgstPaise - plain.outward[0].cgstPaise).toBe(3600_00);
    expect(b.outward[0].taxablePaise).toBe(plain.outward[0].taxablePaise);
    const json = buildGstr1Json(g, periodFromKey("2026-12")!);
    expect(json.b2ba?.[0].inv[0]).toMatchObject({ oinum: "SSE/1102", oidt: "01-11-2026", inum: "SSE/1102", pos: "27", val: 47200 });
    expect(json.b2ba?.[0].inv[0].itms[0].itm_det).toEqual({ rt: 18, txval: 40000, camt: 3600, samt: 3600, csamt: 0 });
    expect(json.b2csa).toEqual([{ omon: "112026", sply_ty: "INTRA", typ: "OE", pos: "27", itms: [{ rt: 18, txval: 5000, camt: 450, samt: 450, csamt: 0 }] }]);
    expect(tableCsv(getGstTable("b2ba")!, g, b).rows).toHaveLength(2);
    expect(tableCsv(getGstTable("b2csa")!, g, b).rows).toHaveLength(1);
    // Without corrections the JSON has no amendment sections.
    expect(buildGstr1Json(buildGstr1(sampleReturnData()), periodFromKey("2026-12")!).b2ba).toBeUndefined();
  });

  it("summarises the month for the owner", () => {
    expect(correctionsSummary(corrections)).toMatchObject({ amendments: 2, netTaxPaise: 0, commercialCount: 1, commercialPaise: 11800_00 });
  });
});

describe("credit notes for an amount only in the pack", () => {
  it("get their rates and HSN rows from their value lines", () => {
    const base = sampleReturnData();
    const valueNote: NoteRow = {
      ...base.notes[0],
      id: "vn-1",
      credit_note_number: "ACN/2627/00009",
      taxable_paise: 1694_92,
      cgst_paise: 152_54,
      sgst_paise: 152_54,
      igst_paise: 0,
      total_paise: 2000_00,
      rates: [],
    };
    const pack = mergeCorrections(
      { ...base, notes: [...base.notes, valueNote] },
      {
        ...corrections,
        amendments: [],
        b2cs_base: [],
        value_lines: [
          { credit_note_id: "vn-1", gst_rate: "18.00", hsn_code: "852872", description: "TV", unit_code: "PCS", taxable_paise: 1694_92, igst_paise: 0, cgst_paise: 152_54, sgst_paise: 152_54, cess_paise: 0 },
        ],
      },
    );
    const note = pack.notes.find((n) => n.id === "vn-1")!;
    expect(note.rates).toEqual([{ gst_rate: 18, taxable_paise: 1694_92, igst_paise: 0, cgst_paise: 152_54, sgst_paise: 152_54, cess_paise: 0 }]);
    const hsn = pack.hsn.find((h) => h.hsn_code === "852872")!;
    expect(hsn.taxable_paise).toBe(-1694_92);
    expect(Number(hsn.quantity)).toBe(0);
    // Other notes are unchanged.
    expect(pack.notes[0]).toEqual(base.notes[0]);
    expect(pack.corrections?.value_lines).toHaveLength(1);
  });
});
