import { buildAmendments, type Gstr1Amendments } from "@/lib/corrections/gst";
import { validateGstin } from "@/lib/gst/gstin";
import { stateLabel } from "@/lib/gst/states";
import { displayHsn } from "@/lib/gst/validators";
import { Decimal } from "@/lib/money";
import type { GstReturnData, NoteRow, RateRow } from "./types";
import { isServiceCode, uqcFor } from "./uqc";

/**
 * GSTR-1 tables built from the month's data. Pure: the page, the CSV files,
 * the Excel workbook and the portal JSON all read this one result.
 *
 * Rules applied (CGST Rules / GSTR-1 instructions):
 * - Table 4A (B2B): bills to a GSTIN, rate-wise, with the bill's printed value.
 * - Table 5 (B2CL): inter-state bills to unregistered buyers with a value above ₹1,00,000.
 * - Table 7 (B2CS): every other B2C bill, totalled by place of supply and rate,
 *   net of credit notes against such bills.
 * - Table 8: nil-rated (0 %) parts of every bill, by registered/unregistered and
 *   inter/intra-state, net of credit notes on them.
 * - Table 9B: credit notes to registered buyers (CDNR) and on B2C-large bills (CDNUR).
 * - Table 11A/11B: advances (from the advances contract).
 * - Table 12: HSN/SAC summary split B2B / B2C, net of credit notes; services use UQC "NA" and quantity 0.
 * - Table 13: documents issued per series; cancelled bills keep their numbers and are counted here.
 * - Table 14: supplies through e-commerce operators (no such channel yet, so empty).
 * Cancelled bills are in no table except 13.
 */

export interface Tax {
  taxablePaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  cessPaise: number;
}

export interface RateLine extends Tax {
  rate: number;
}

export interface B2bInvoice {
  invoiceId: string;
  ctin: string;
  receiverName: string;
  number: string;
  date: string;
  valuePaise: number;
  pos: string;
  reverseCharge: boolean;
  interState: boolean;
  /** Taxed rates only (the nil part of the bill is in Table 8). */
  rates: RateLine[];
}

export interface B2clInvoice {
  invoiceId: string;
  number: string;
  date: string;
  valuePaise: number;
  pos: string;
  rates: RateLine[];
}

export interface B2csRow extends Tax {
  pos: string;
  interState: boolean;
  rate: number;
}

export type NilSupplyType = "INTRB2B" | "INTRAB2B" | "INTRB2C" | "INTRAB2C";

export interface NilRow {
  supplyType: NilSupplyType;
  label: string;
  nilPaise: number;
  exemptPaise: number;
  nonGstPaise: number;
}

export interface NoteOut {
  noteId: string;
  number: string;
  date: string;
  valuePaise: number;
  pos: string;
  interState: boolean;
  /** CDNR only: the buyer's GSTIN. */
  ctin: string | null;
  receiverName: string;
  invoiceNumber: string;
  invoiceDate: string;
  reason: string;
  rates: RateLine[];
}

export interface AdvanceRate extends Tax {
  rate: number;
}

export interface AdvanceGroup {
  pos: string;
  interState: boolean;
  rates: AdvanceRate[];
}

export interface HsnOut extends Tax {
  num: number;
  hsn: string;
  description: string;
  uqc: string;
  quantity: number;
  rate: number;
  valuePaise: number;
}

export interface DocOut {
  docNum: number;
  docType: string;
  series: string;
  from: string;
  to: string;
  total: number;
  cancelled: number;
  netIssued: number;
  /** Numbers missing between `from` and `to` (counted as cancelled). */
  missing: number;
}

export type WarningLevel = "error" | "warning" | "info";

export interface GstWarning {
  code: string;
  level: WarningLevel;
  message: string;
}

export interface Gstr1 {
  gstin: string | null;
  b2b: B2bInvoice[];
  b2cl: B2clInvoice[];
  b2cs: B2csRow[];
  nil: NilRow[];
  cdnr: NoteOut[];
  cdnur: NoteOut[];
  advancesReceived: AdvanceGroup[];
  advancesAdjusted: AdvanceGroup[];
  hsnB2b: HsnOut[];
  hsnB2c: HsnOut[];
  docs: DocOut[];
  /** Table 14(b): supplies through an operator who pays the tax u/s 9(5) (no tax on our side). */
  eco: Array<{ etin: string; name: string | null; valuePaise: number } & Tax>;
  /** Table 14(a): our taxed supplies through an operator who collects TCS u/s 52 (marketplaces). */
  ecoTcs?: Array<{ etin: string; name: string | null; valuePaise: number } & Tax>;
  warnings: GstWarning[];
  /** Tables 9A / 10: corrections of filed months reported this month (lib/corrections/gst). */
  amendments?: Gstr1Amendments;
}

export const DOC_TYPES: Readonly<Record<number, string>> = {
  1: "Invoices for outward supply",
  2: "Invoices for inward supply from unregistered person",
  3: "Revised invoice",
  4: "Debit note",
  5: "Credit note",
  6: "Receipt voucher",
  7: "Payment voucher",
  8: "Refund voucher",
  9: "Delivery challan for job work",
  10: "Delivery challan for supply on approval",
  11: "Delivery challan in case of liquid gas",
  12: "Delivery challan in cases other than by way of supply",
};

export const NIL_LABELS: Readonly<Record<NilSupplyType, string>> = {
  INTRB2B: "Inter-state supplies to registered persons",
  INTRAB2B: "Intra-state supplies to registered persons",
  INTRB2C: "Inter-state supplies to unregistered persons",
  INTRAB2C: "Intra-state supplies to unregistered persons",
};

const NIL_ORDER: NilSupplyType[] = ["INTRB2B", "INTRAB2B", "INTRB2C", "INTRAB2C"];

/** The portal's HSN description field holds at most 30 characters. */
const HSN_DESC_MAX = 30;

export function zeroTax(): Tax {
  return { taxablePaise: 0, igstPaise: 0, cgstPaise: 0, sgstPaise: 0, cessPaise: 0 };
}

function n(value: unknown): number {
  const v = Number(value ?? 0);
  return Number.isFinite(v) ? v : 0;
}

/** 5.00 / "5" / 5 → 5; 0.25 stays 0.25. */
export function rateOf(value: unknown): number {
  return new Decimal(String(value ?? 0)).toDecimalPlaces(2).toNumber();
}

function taxOf(row: RateRow, sign = 1): Tax {
  return {
    taxablePaise: sign * n(row.taxable_paise),
    igstPaise: sign * n(row.igst_paise),
    cgstPaise: sign * n(row.cgst_paise),
    sgstPaise: sign * n(row.sgst_paise),
    cessPaise: sign * n(row.cess_paise),
  };
}

export function addTax(into: Tax, more: Tax): Tax {
  into.taxablePaise += more.taxablePaise;
  into.igstPaise += more.igstPaise;
  into.cgstPaise += more.cgstPaise;
  into.sgstPaise += more.sgstPaise;
  into.cessPaise += more.cessPaise;
  return into;
}

export function sumTax(items: readonly Tax[]): Tax {
  return items.reduce((acc, t) => addTax(acc, t), zeroTax());
}

export function taxTotal(t: Tax): number {
  return t.igstPaise + t.cgstPaise + t.sgstPaise + t.cessPaise;
}

function isZero(t: Tax): boolean {
  return t.taxablePaise === 0 && taxTotal(t) === 0;
}

function rateLines(rates: readonly RateRow[], keep: (rate: number) => boolean): RateLine[] {
  return rates
    .map((r) => ({ rate: rateOf(r.gst_rate), ...taxOf(r) }))
    .filter((r) => keep(r.rate))
    .sort((a, b) => a.rate - b.rate);
}

function nilKey(registered: boolean, interState: boolean): NilSupplyType {
  if (registered) return interState ? "INTRB2B" : "INTRAB2B";
  return interState ? "INTRB2C" : "INTRAB2C";
}

function nilTaxable(rates: readonly RateRow[], sign = 1): number {
  return rates.filter((r) => rateOf(r.gst_rate) === 0).reduce((sum, r) => sum + sign * n(r.taxable_paise), 0);
}

function noteOut(note: NoteRow, ctin: string | null): NoteOut {
  return {
    noteId: note.id,
    number: note.credit_note_number,
    date: note.credit_note_date,
    valuePaise: n(note.total_paise),
    pos: note.place_of_supply_state,
    interState: note.is_inter_state,
    ctin,
    receiverName: (note.customer_name ?? "").trim(),
    invoiceNumber: note.invoice_number,
    invoiceDate: note.invoice_date,
    reason: note.reason,
    rates: rateLines(note.rates, (r) => r > 0),
  };
}

function groupAdvances(rows: GstReturnData["advances"], kind: "received" | "adjusted"): AdvanceGroup[] {
  const groups = new Map<string, AdvanceGroup>();
  for (const row of rows.filter((r) => r.kind === kind)) {
    const key = `${row.place_of_supply_state}|${row.is_inter_state}`;
    let g = groups.get(key);
    if (!g) {
      g = { pos: row.place_of_supply_state, interState: !!row.is_inter_state, rates: [] };
      groups.set(key, g);
    }
    const rate = rateOf(row.gst_rate);
    let line = g.rates.find((r) => r.rate === rate);
    if (!line) {
      line = { rate, ...zeroTax() };
      g.rates.push(line);
    }
    addTax(line, {
      taxablePaise: n(row.advance_paise),
      igstPaise: n(row.igst_paise),
      cgstPaise: n(row.cgst_paise),
      sgstPaise: n(row.sgst_paise),
      cessPaise: n(row.cess_paise),
    });
  }
  return [...groups.values()]
    .map((g) => ({ ...g, rates: g.rates.sort((a, b) => a.rate - b.rate) }))
    .sort((a, b) => a.pos.localeCompare(b.pos) || Number(a.interState) - Number(b.interState));
}

function buildHsn(data: GstReturnData, section: "b2b" | "b2c", digits: 4 | 6 | 8): HsnOut[] {
  const rows = new Map<string, Omit<HsnOut, "num">>();
  for (const src of data.hsn.filter((h) => h.section === section)) {
    // Services keep their 6-digit SAC (D19): rooms 996311, food 996331 and catering 996334 are
    // different services that a 4-digit "9963" would add together at the same rate.
    const sac = (src.hsn_code ?? "").trim().startsWith("99") && digits === 4;
    const hsn = displayHsn(src.hsn_code, sac ? 6 : digits);
    const uqc = uqcFor(hsn, src.unit_code);
    const rate = rateOf(src.gst_rate);
    const key = `${hsn}|${uqc}|${rate}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        hsn,
        description: (src.description ?? "").trim().slice(0, HSN_DESC_MAX),
        uqc,
        quantity: 0,
        rate,
        valuePaise: 0,
        ...zeroTax(),
      };
      rows.set(key, row);
    }
    if (uqc !== "NA") row.quantity = new Decimal(row.quantity).plus(String(src.quantity ?? 0)).toNumber();
    addTax(row, taxOf(src));
    row.valuePaise = row.taxablePaise + taxTotal(row);
  }
  return [...rows.values()]
    .filter((r) => !(isZero(r) && r.quantity === 0))
    .sort((a, b) => a.hsn.localeCompare(b.hsn) || a.rate - b.rate || a.uqc.localeCompare(b.uqc))
    .map((r, i) => ({ num: i + 1, ...r, quantity: new Decimal(r.quantity).toDecimalPlaces(2).toNumber() }));
}

function buildDocs(data: GstReturnData, warnings: GstWarning[]): DocOut[] {
  const docs: DocOut[] = [];
  for (const d of data.docs) {
    const docNum = d.kind === "invoice" ? 1 : 5;
    const count = n(d.count);
    let total = count;
    let missing = 0;
    if (d.min_seq !== null && d.max_seq !== null && n(d.unparsed_count) === 0) {
      total = n(d.max_seq) - n(d.min_seq) + 1;
      missing = Math.max(0, total - count);
    }
    const cancelled = n(d.cancelled_count) + missing;
    docs.push({
      docNum,
      docType: DOC_TYPES[docNum],
      series: d.prefix,
      from: d.first_number,
      to: d.last_number,
      total,
      cancelled,
      netIssued: total - cancelled,
      missing,
    });
    if (missing > 0) {
      warnings.push({
        code: "series_gap",
        level: "warning",
        message: `${missing} ${missing === 1 ? "number is" : "numbers are"} missing between ${d.first_number} and ${d.last_number} (series ${d.prefix}). They are counted as cancelled in Table 13: check that no bill was made on paper or another device.`,
      });
    }
  }
  for (const a of data.advance_docs) {
    const total = n(a.total_count);
    const cancelled = n(a.cancelled_count);
    docs.push({
      docNum: n(a.doc_num),
      docType: DOC_TYPES[n(a.doc_num)] ?? `Document ${a.doc_num}`,
      series: a.series,
      from: a.first_number,
      to: a.last_number,
      total,
      cancelled,
      netIssued: total - cancelled,
      missing: 0,
    });
  }
  return docs.sort((a, b) => a.docNum - b.docNum || a.series.localeCompare(b.series));
}

export interface BuildOptions {
  /** Digits of HSN to report (defaults to the business setting). */
  hsnDigits?: 4 | 6 | 8;
}

export function buildGstr1(data: GstReturnData, opts: BuildOptions = {}): Gstr1 {
  const warnings: GstWarning[] = [];
  const digits = opts.hsnDigits ?? data.business.hsn_digits ?? 4;
  const nil = new Map<NilSupplyType, number>(NIL_ORDER.map((k) => [k, 0]));
  const addNil = (key: NilSupplyType, paise: number) => nil.set(key, (nil.get(key) ?? 0) + paise);

  // ── 4A B2B and 5 B2CL ────────────────────────────────────────────────────
  const b2b: B2bInvoice[] = [];
  const b2cl: B2clInvoice[] = [];
  const badGstin: string[] = [];
  for (const inv of data.big) {
    const registered = inv.section === "b2b";
    addNil(nilKey(registered, inv.is_inter_state), nilTaxable(inv.rates));
    const rates = rateLines(inv.rates, (r) => r > 0);
    if (rates.length === 0) continue; // a bill of only nil-rated goods is reported in Table 8 alone
    if (registered) {
      const ctin = (inv.customer_gstin ?? "").trim().toUpperCase();
      if (!validateGstin(ctin).valid) badGstin.push(inv.invoice_number);
      b2b.push({
        invoiceId: inv.id,
        ctin,
        receiverName: (inv.customer_name ?? "").trim(),
        number: inv.invoice_number,
        date: inv.invoice_date,
        valuePaise: n(inv.total_paise),
        pos: inv.place_of_supply_state,
        reverseCharge: !!inv.reverse_charge,
        interState: inv.is_inter_state,
        rates,
      });
    } else {
      b2cl.push({
        invoiceId: inv.id,
        number: inv.invoice_number,
        date: inv.invoice_date,
        valuePaise: n(inv.total_paise),
        pos: inv.place_of_supply_state,
        rates,
      });
    }
  }

  // ── 7 B2CS (bills) ───────────────────────────────────────────────────────
  const b2csMap = new Map<string, B2csRow>();
  const b2csRow = (pos: string, interState: boolean, rate: number) => {
    const key = `${pos}|${interState}|${rate}`;
    let row = b2csMap.get(key);
    if (!row) {
      row = { pos, interState, rate, ...zeroTax() };
      b2csMap.set(key, row);
    }
    return row;
  };
  for (const s of data.small) {
    const rate = rateOf(s.gst_rate);
    if (rate === 0) addNil(nilKey(false, s.is_inter_state), n(s.taxable_paise));
    else addTax(b2csRow(s.place_of_supply_state, s.is_inter_state, rate), taxOf(s));
  }

  // ── 9B credit notes (and their effect on B2CS and Table 8) ───────────────
  const cdnr: NoteOut[] = [];
  const cdnur: NoteOut[] = [];
  for (const note of data.notes) {
    const registered = note.invoice_section === "b2b";
    addNil(nilKey(registered, note.is_inter_state), nilTaxable(note.rates, -1));
    if (note.invoice_section === "b2b") {
      const out = noteOut(note, (note.customer_gstin ?? "").trim().toUpperCase());
      if (out.rates.length > 0) cdnr.push(out);
    } else if (note.invoice_section === "b2cl") {
      const out = noteOut(note, null);
      if (out.rates.length > 0) cdnur.push(out);
    } else {
      for (const r of note.rates) {
        const rate = rateOf(r.gst_rate);
        if (rate > 0) addTax(b2csRow(note.place_of_supply_state, note.is_inter_state, rate), taxOf(r, -1));
      }
    }
  }

  const b2cs = [...b2csMap.values()]
    .filter((r) => !isZero(r))
    .sort((a, b) => a.pos.localeCompare(b.pos) || Number(a.interState) - Number(b.interState) || a.rate - b.rate);
  for (const r of b2cs.filter((x) => x.taxablePaise < 0)) {
    warnings.push({
      code: "b2cs_negative",
      level: "info",
      message: `Returns this month are more than sales at ${r.rate}% for ${stateLabel(r.pos) || r.pos}, so that B2C line is negative. The portal accepts this.`,
    });
  }

  const nilRows: NilRow[] = NIL_ORDER.map((k) => ({
    supplyType: k,
    label: NIL_LABELS[k],
    nilPaise: nil.get(k) ?? 0,
    exemptPaise: 0,
    nonGstPaise: 0,
  }));

  // ── 12 HSN, 13 documents ─────────────────────────────────────────────────
  const hsnB2b = buildHsn(data, "b2b", digits);
  const hsnB2c = buildHsn(data, "b2c", digits);
  const docs = buildDocs(data, warnings);

  // ── Checks before filing ─────────────────────────────────────────────────
  if (data.outlets_missing > 0) {
    warnings.unshift({
      code: "outlets_missing",
      level: "error",
      message: `Bills of ${data.outlets_missing} ${data.outlets_missing === 1 ? "outlet" : "outlets"} under this GSTIN are left out because your login cannot see ${data.outlets_missing === 1 ? "it" : "them"}. Ask the owner to give you all outlets before filing.`,
    });
  }
  if (badGstin.length > 0) {
    warnings.push({
      code: "b2b_gstin_invalid",
      level: "error",
      message: `The buyer GSTIN on ${badGstin.length === 1 ? "bill" : "bills"} ${badGstin.slice(0, 5).join(", ")}${badGstin.length > 5 ? ` and ${badGstin.length - 5} more` : ""} is not valid. The portal will reject ${badGstin.length === 1 ? "it" : "them"}: issue a credit note and a new bill with the right GSTIN.`,
    });
  }
  if (data.counts.lines_without_hsn > 0) {
    warnings.push({
      code: "hsn_missing",
      level: "error",
      message: `${data.counts.lines_without_hsn} bill ${data.counts.lines_without_hsn === 1 ? "line has" : "lines have"} no HSN/SAC code. Add the HSN to those products so next month's summary is complete; for this month, fix the HSN summary in the portal.`,
    });
  }
  const shortCodes = [...hsnB2b, ...hsnB2c].filter((h) => h.hsn !== "" && h.hsn.length < 4);
  if (shortCodes.length > 0) {
    warnings.push({
      code: "hsn_short",
      level: "warning",
      message: `HSN ${shortCodes.map((h) => h.hsn).join(", ")} ${shortCodes.length === 1 ? "has" : "have"} fewer than 4 digits. The portal needs at least 4 (6 above ₹5 crore turnover).`,
    });
  }
  const negativeQty = [...hsnB2b, ...hsnB2c].filter((h) => h.quantity < 0);
  if (negativeQty.length > 0) {
    warnings.push({
      code: "hsn_negative_qty",
      level: "warning",
      message: `HSN ${negativeQty.map((h) => h.hsn).join(", ")}: returns are more than sales this month, so the quantity is negative. The portal may reject a negative quantity: enter 0 there and keep the value.`,
    });
  }
  if (data.counts.b2c_with_gstin > 0) {
    warnings.push({
      code: "b2c_with_gstin",
      level: "info",
      message: `${data.counts.b2c_with_gstin} ${data.counts.b2c_with_gstin === 1 ? "bill has" : "bills have"} a GSTIN but ${data.counts.b2c_with_gstin === 1 ? "was" : "were"} made as B2C, so ${data.counts.b2c_with_gstin === 1 ? "it is" : "they are"} reported as B2C (the buyer gets no input tax credit).`,
    });
  }

  return {
    gstin: data.gstin,
    b2b,
    b2cl,
    b2cs,
    nil: nilRows,
    cdnr,
    cdnur,
    advancesReceived: groupAdvances(data.advances, "received"),
    advancesAdjusted: groupAdvances(data.advances, "adjusted"),
    hsnB2b,
    hsnB2c,
    docs,
    eco: (data.eco ?? []).map((e) => ({
      etin: e.operator_gstin,
      name: e.operator_name ?? null,
      valuePaise: n(e.value_paise),
      ...zeroTax(),
      taxablePaise: n(e.value_paise),
    })),
    ecoTcs: (data.eco_tcs ?? []).map((e) => ({
      etin: e.operator_gstin,
      name: e.operator_name ?? null,
      valuePaise: n(e.value_paise),
      taxablePaise: n(e.value_paise),
      igstPaise: n(e.igst_paise),
      cgstPaise: n(e.cgst_paise),
      sgstPaise: n(e.sgst_paise),
      cessPaise: n(e.cess_paise),
    })),
    warnings,
    amendments: buildAmendments(data.corrections),
  };
}

/** Taxed value and tax of a table, for the page's summary line. */
export function tableTotals(rows: ReadonlyArray<{ rates: RateLine[] }>): Tax {
  return sumTax(rows.flatMap((r) => r.rates));
}

/** True when the HSN code is a service (restaurant food is SAC 9963). */
export function isRestaurantService(hsn: string): boolean {
  return hsn.startsWith("9963");
}

export { isServiceCode };
