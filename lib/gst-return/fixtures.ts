import { gstinCheckChar } from "@/lib/gst/gstin";
import type { GstReturnData, RateRow } from "./types";

/** A valid GSTIN from its first 14 characters (adds the check character). */
export function testGstin(first14: string): string {
  return first14 + gstinCheckChar(first14);
}

export const SELLER_GSTIN = "27AAPFU0939F1ZV";
export const BUYER_MH = testGstin("27AABCU9603R1Z");
export const BUYER_KA = testGstin("29AABCT1332L1Z");

function rate(gst_rate: number, taxable: number, tax: { i?: number; c?: number; s?: number; cess?: number }): RateRow {
  return {
    gst_rate,
    taxable_paise: taxable,
    igst_paise: tax.i ?? 0,
    cgst_paise: tax.c ?? 0,
    sgst_paise: tax.s ?? 0,
    cess_paise: tax.cess ?? 0,
  };
}

/**
 * November 2026 at a Pune bakery-café (Maharashtra, GSTIN 27…): two B2B bills (one in
 * Maharashtra with bread on it, one to Karnataka), one large inter-state B2C bill, a small
 * one to Gujarat, the counter's B2C sales, a cancelled bill, a credit note to the
 * registered buyer and one on a counter sale.
 */
export function sampleReturnData(over: Partial<GstReturnData> = {}): GstReturnData {
  return {
    period: { from: "2026-11-01", to: "2026-11-30" },
    business: {
      legal_name: "Crumbs & Co LLP",
      trade_name: "Crumbs Bakery Cafe",
      gst_scheme: "regular",
      state_code: "27",
      hsn_digits: 4,
      gstin: SELLER_GSTIN,
    },
    gstin: SELLER_GSTIN,
    gstins: [SELLER_GSTIN],
    outlets_missing: 0,
    b2cl_threshold_paise: 1_00_000_00,
    counts: { invoices: 7, cancelled: 1, credit_notes: 2, b2c_with_gstin: 0, lines_without_hsn: 0 },
    big: [
      {
        id: "inv-1",
        section: "b2b",
        invoice_number: "A/2627/00001",
        invoice_date: "2026-11-05",
        document_type: "tax_invoice",
        customer_gstin: BUYER_MH,
        customer_name: "Acme Foods Pvt Ltd",
        place_of_supply_state: "27",
        is_inter_state: false,
        reverse_charge: false,
        total_paise: 12_300_00,
        rates: [rate(0, 500_00, {}), rate(18, 10_000_00, { c: 900_00, s: 900_00 })],
      },
      {
        id: "inv-2",
        section: "b2b",
        invoice_number: "A/2627/00002",
        invoice_date: "2026-11-09",
        document_type: "tax_invoice",
        customer_gstin: BUYER_KA,
        customer_name: "Bengaluru Retail LLP",
        place_of_supply_state: "29",
        is_inter_state: true,
        reverse_charge: false,
        total_paise: 59_000_00,
        rates: [rate(18, 50_000_00, { i: 9_000_00 })],
      },
      {
        id: "inv-3",
        section: "b2cl",
        invoice_number: "A/2627/00003",
        invoice_date: "2026-11-12",
        document_type: "tax_invoice",
        customer_gstin: null,
        customer_name: "Mr Shah (wedding order)",
        place_of_supply_state: "24",
        is_inter_state: true,
        reverse_charge: false,
        total_paise: 1_26_000_00,
        rates: [rate(5, 1_20_000_00, { i: 6_000_00 })],
      },
    ],
    small: [
      { place_of_supply_state: "24", is_inter_state: true, invoice_count: 1, ...rate(5, 47_619_05, { i: 2_380_95 }) },
      { place_of_supply_state: "27", is_inter_state: false, invoice_count: 3, ...rate(0, 38_000_00, {}) },
      { place_of_supply_state: "27", is_inter_state: false, invoice_count: 3, ...rate(5, 2_00_000_00, { c: 5_000_00, s: 5_000_00 }) },
      { place_of_supply_state: "27", is_inter_state: false, invoice_count: 2, ...rate(40, 30_000_00, { c: 6_000_00, s: 6_000_00 }) },
    ],
    notes: [
      {
        id: "cn-1",
        credit_note_number: "ACN/2627/00001",
        credit_note_date: "2026-11-20",
        series_id: "s-cn",
        reason: "Damaged cartons returned",
        total_paise: 1_180_00,
        taxable_paise: 1_000_00,
        igst_paise: 0,
        cgst_paise: 90_00,
        sgst_paise: 90_00,
        cess_paise: 0,
        invoice_id: "inv-1",
        invoice_number: "A/2627/00001",
        invoice_date: "2026-11-05",
        invoice_supply_type: "b2b",
        customer_gstin: BUYER_MH,
        customer_name: "Acme Foods Pvt Ltd",
        place_of_supply_state: "27",
        is_inter_state: false,
        invoice_total_paise: 12_300_00,
        invoice_section: "b2b",
        rates: [rate(18, 1_000_00, { c: 90_00, s: 90_00 })],
      },
      {
        id: "cn-2",
        credit_note_number: "ACN/2627/00002",
        credit_note_date: "2026-11-25",
        series_id: "s-cn",
        reason: "Cake returned",
        total_paise: 1_000_00,
        taxable_paise: 952_38,
        igst_paise: 0,
        cgst_paise: 23_81,
        sgst_paise: 23_81,
        cess_paise: 0,
        invoice_id: "inv-5",
        invoice_number: "A/2627/00005",
        invoice_date: "2026-11-15",
        invoice_supply_type: "b2c",
        customer_gstin: null,
        customer_name: null,
        place_of_supply_state: "27",
        is_inter_state: false,
        invoice_total_paise: 3_000_00,
        invoice_section: "b2cs",
        rates: [rate(5, 952_38, { c: 23_81, s: 23_81 })],
      },
    ],
    hsn: [
      { section: "b2b", hsn_code: "19059010", unit_code: "PCS", quantity: 200, description: "Cookies tin 500 g", ...rate(18, 9_000_00, { c: 810_00, s: 810_00 }) },
      { section: "b2b", hsn_code: "19059010", unit_code: "PCS", quantity: 100, description: "Cookies tin 500 g", ...rate(18, 50_000_00, { i: 9_000_00 }) },
      { section: "b2b", hsn_code: "19051000", unit_code: "KGS", quantity: "12.5", description: "Bread loaf", ...rate(0, 500_00, {}) },
      { section: "b2c", hsn_code: "996331", unit_code: "PCS", quantity: 410, description: "Cafe food", ...rate(5, 2_00_000_00, { c: 5_000_00, s: 5_000_00 }) },
      { section: "b2c", hsn_code: "1905", unit_code: "PCS", quantity: 60, description: "Wedding cake", ...rate(5, 1_66_666_67, { i: 8_380_95, c: -23_81, s: -23_81 }) },
      { section: "b2c", hsn_code: "1905", unit_code: "KGS", quantity: "95.25", description: "Bread", ...rate(0, 38_000_00, {}) },
      { section: "b2c", hsn_code: "2202", unit_code: "BTL", quantity: 300, description: "Cola 750 ml", ...rate(40, 30_000_00, { c: 6_000_00, s: 6_000_00 }) },
    ],
    docs: [
      { kind: "invoice", series_id: "s-inv", prefix: "A", device: false, count: 8, cancelled_count: 1, min_seq: 1, max_seq: 8, unparsed_count: 0, first_number: "A/2627/00001", last_number: "A/2627/00008" },
      { kind: "credit_note", series_id: "s-cn", prefix: "ACN", device: false, count: 2, cancelled_count: 0, min_seq: 1, max_seq: 2, unparsed_count: 0, first_number: "ACN/2627/00001", last_number: "ACN/2627/00002" },
    ],
    purchases: {
      bills: 4,
      taxable_paise: 80_000_00,
      itc: { igst_paise: 1_800_00, cgst_paise: 2_000_00, sgst_paise: 2_000_00, cess_paise: 0 },
      ineligible: { igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 },
      zero_tax_inter_paise: 0,
      zero_tax_intra_paise: 12_000_00,
      tax_without_gstin_bills: 0,
      itc_flag_present: false,
    },
    advances: [],
    advance_docs: [],
    eco: [],
    lock: {
      locked: false,
      locked_at: null,
      locked_by: null,
      note: null,
      last_snapshot: null,
      last_locked_at: null,
      unlocked_at: null,
      unlock_reason: null,
      current_snapshot: {
        invoices: 7,
        cancelled: 1,
        taxable_paise: 0,
        tax_paise: 0,
        credit_notes: 2,
        credit_taxable_paise: 0,
        credit_tax_paise: 0,
      },
    },
    ...over,
  };
}
