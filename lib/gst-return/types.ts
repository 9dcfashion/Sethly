/**
 * The building blocks returned by the `gst_return_data` database function
 * (supabase/migrations/20261219080100_gst_return_data.sql). Money is integer
 * paise. Every GSTR-1 table, the portal JSON and the GSTR-3B summary are built
 * from these by pure functions in this folder.
 */

export interface RateRow {
  gst_rate: number | string;
  taxable_paise: number;
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
}

/** A B2B or B2C-large bill with its rate-wise totals (every rate, nil included). */
export interface BigInvoice {
  id: string;
  section: "b2b" | "b2cl";
  invoice_number: string;
  /** YYYY-MM-DD */
  invoice_date: string;
  document_type: string;
  customer_gstin: string | null;
  customer_name: string | null;
  place_of_supply_state: string;
  is_inter_state: boolean;
  reverse_charge: boolean;
  /** Invoice value as printed (tax and round-off included). */
  total_paise: number;
  rates: RateRow[];
}

/** B2C-small totals for one place of supply, inter/intra and rate. */
export interface SmallRow extends RateRow {
  place_of_supply_state: string;
  is_inter_state: boolean;
  invoice_count: number;
}

export interface NoteRow {
  id: string;
  credit_note_number: string;
  credit_note_date: string;
  series_id: string;
  reason: string;
  total_paise: number;
  taxable_paise: number;
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
  invoice_id: string;
  invoice_number: string;
  invoice_date: string;
  invoice_supply_type: string;
  customer_gstin: string | null;
  customer_name: string | null;
  /** The original bill's place of supply (a credit note follows its bill). */
  place_of_supply_state: string;
  is_inter_state: boolean;
  invoice_total_paise: number;
  invoice_section: "b2b" | "b2cl" | "b2cs";
  rates: RateRow[];
}

/** HSN/SAC totals of bills minus credit notes, before trimming the code to the business's digits. */
export interface HsnSourceRow extends RateRow {
  section: "b2b" | "b2c";
  hsn_code: string;
  unit_code: string;
  quantity: number | string;
  description: string | null;
}

export interface DocSourceRow {
  kind: "invoice" | "credit_note";
  series_id: string;
  prefix: string;
  device: boolean;
  count: number;
  cancelled_count: number;
  min_seq: number | null;
  max_seq: number | null;
  /** Numbers that did not parse in their series' format (then from/to fall back to text order). */
  unparsed_count: number;
  first_number: string;
  last_number: string;
}

export interface TaxAmounts {
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
}

export interface PurchaseSummary {
  bills: number;
  taxable_paise: number;
  /** Tax on every posted purchase bill of the month (by the vendor's bill date). */
  itc: TaxAmounts;
  /** Part of `itc` on lines marked not eligible (Section 17(5) and the like). */
  ineligible: TaxAmounts;
  zero_tax_inter_paise: number;
  zero_tax_intra_paise: number;
  /** Bills with tax but no vendor GSTIN: tax that cannot be claimed as entered. */
  tax_without_gstin_bills: number;
  /** False until purchase lines carry an ITC-eligible flag: everything counts as eligible. */
  itc_flag_present: boolean;
  /** Suppliers' credit notes for goods returned, dated in the month (gst_supplier_credit_notes). */
  supplier_credit_notes?: SupplierCreditNotes | null;
}

/** One operator's 9(5) supplies in the month (net of credit notes on them). */
export interface EcoRow {
  operator_gstin: string;
  operator_name: string | null;
  value_paise: number;
}

/**
 * Table 14(a): our taxed supplies through an operator who collects TCS u/s 52 (Amazon,
 * Flipkart, ONDC, packed goods on a food app), by the operator's GSTIN, net of credit
 * notes. They are also in B2B / B2CL / B2CS as usual (lib/gst-return/eco.ts).
 */
export interface EcoTcsRow {
  operator_gstin: string;
  operator_name: string | null;
  value_paise: number;
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
  /** Value of the month's credit notes in it (already taken off value_paise). */
  returned_paise: number;
}

/** Goods returned to suppliers: their credit notes lower the month's ITC (as GSTR-2B shows them). */
export interface SupplierCreditNotes {
  count: number;
  credit_notes: TaxAmounts;
  /** Part of credit_notes on lines whose ITC was not claimable (already in 4(B)(1)). */
  credit_notes_ineligible: TaxAmounts;
  /** Returns made by the month's end that have no supplier credit note yet. */
  waiting_count: number;
  waiting_tax_paise: number;
}

/** One row of the advances contract (Tables 11A / 11B). */
export interface AdvanceRow extends TaxAmounts {
  kind: "received" | "adjusted";
  place_of_supply_state: string;
  is_inter_state: boolean;
  gst_rate: number | string;
  advance_paise: number;
}

/** Receipt / refund voucher series for Table 13. */
export interface AdvanceDocRow {
  doc_num: number;
  series: string;
  first_number: string;
  last_number: string;
  total_count: number;
  cancelled_count: number;
}

export interface PeriodSnapshot {
  invoices: number;
  cancelled: number;
  taxable_paise: number;
  tax_paise: number;
  credit_notes: number;
  credit_taxable_paise: number;
  credit_tax_paise: number;
}

export interface LockInfo {
  locked: boolean;
  locked_at: string | null;
  locked_by: string | null;
  note: string | null;
  last_snapshot: PeriodSnapshot | null;
  last_locked_at: string | null;
  unlocked_at: string | null;
  unlock_reason: string | null;
  current_snapshot: PeriodSnapshot;
}

export interface GstReturnData {
  period: { from: string; to: string };
  /**
   * Month-end ITC split (itc_split, 20261221010200), read with the pack for roles that can
   * see purchases. Its reversal goes into GSTR-3B 4(B)(1). Absent = not loaded.
   */
  itc_split?: import("./itc-split").ItcSplitData | null;
  business: {
    legal_name: string;
    trade_name: string | null;
    gst_scheme: "regular" | "composition" | "unregistered";
    state_code: string;
    hsn_digits: 4 | 6 | 8;
    gstin: string | null;
  };
  gstin: string | null;
  gstins: string[];
  outlets_missing: number;
  b2cl_threshold_paise: number;
  counts: {
    invoices: number;
    cancelled: number;
    credit_notes: number;
    b2c_with_gstin: number;
    lines_without_hsn: number;
  };
  big: BigInvoice[];
  small: SmallRow[];
  notes: NoteRow[];
  hsn: HsnSourceRow[];
  docs: DocSourceRow[];
  purchases: PurchaseSummary | null;
  advances: AdvanceRow[];
  advance_docs: AdvanceDocRow[];
  /** Table 14(b): food on which an app (Swiggy, Zomato) pays the GST u/s 9(5), by its GSTIN. */
  eco: EcoRow[];
  /** Table 14(a), added by applyEcoDetails (gst_eco_details). Absent: none. */
  eco_tcs?: EcoTcsRow[];
  lock: LockInfo;
  /** Corrections reported this month: amendments, value-only credit notes (lib/corrections/gst). */
  corrections?: import("@/lib/corrections/gst").CorrectionsData;
}
