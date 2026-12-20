import type { RateLine, Tax } from "@/lib/gst-return/gstr1";
import type { GstReturnData, HsnSourceRow, RateRow } from "@/lib/gst-return/types";

/**
 * What the month's GST pack needs from the corrections (gst_corrections_data,
 * supabase/migrations/20261221020000_corrections.sql), and the pure functions that put it
 * into GSTR-1 (Tables 9A and 10, credit notes for an amount only) and GSTR-3B.
 * The filed month is never touched: every amendment is reported in the month it is recorded.
 */

export type AmendmentKind = "buyer_gstin" | "b2c_to_b2b" | "place_of_supply";

export interface AmendmentSnapshot {
  customer_gstin: string | null;
  customer_name: string | null;
  customer_address: string | null;
  customer_state_code: string | null;
  supply_type: "b2b" | "b2c";
  place_of_supply_state: string;
  is_inter_state: boolean;
  taxable_paise: number;
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
  total_paise: number;
  rates: RateRow[];
}

export interface AmendmentRow {
  id: string;
  kind: AmendmentKind;
  invoice_id: string;
  invoice_number: string;
  invoice_date: string;
  reverse_charge: boolean;
  invoice_period: string;
  original: AmendmentSnapshot;
  revised: AmendmentSnapshot;
  reason: string;
  created_at: string;
  igst_delta_paise: number;
  cgst_delta_paise: number;
  sgst_delta_paise: number;
  cess_delta_paise: number;
}

interface TaxCells {
  taxable_paise: number;
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
}

export interface B2csBaseRow {
  invoice_period: string;
  place_of_supply_state: string;
  is_inter_state: boolean;
  gst_rate: number | string;
  original: TaxCells;
  moved: TaxCells;
}

export interface ValueLineRow extends TaxCells {
  credit_note_id: string;
  gst_rate: number | string;
  hsn_code: string | null;
  description: string;
  unit_code: string;
}

export interface CommercialRow {
  id: string;
  note_number: string;
  note_date: string;
  amount_paise: number;
  customer_name: string | null;
  reason: string;
  invoice_number: string | null;
}

export interface ReissueRow {
  id: string;
  method: "cancel" | "credit_note";
  old_invoice_number: string;
  new_invoice_number: string;
  credit_note_id: string | null;
}

export interface CorrectionsData {
  amendments: AmendmentRow[];
  b2cs_base: B2csBaseRow[];
  value_lines: ValueLineRow[];
  commercial: CommercialRow[];
  reissues: ReissueRow[];
}

export const EMPTY_CORRECTIONS: CorrectionsData = { amendments: [], b2cs_base: [], value_lines: [], commercial: [], reissues: [] };

export const AMENDMENT_LABELS: Record<AmendmentKind, string> = {
  buyer_gstin: "Wrong buyer GSTIN",
  b2c_to_b2b: "B2C bill should be B2B",
  place_of_supply: "Wrong place of supply (tax head)",
};

const num = (v: unknown) => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
const rate = (v: unknown) => Math.round(num(v) * 100) / 100;

function cellsToTax(c: TaxCells, sign = 1): Tax {
  return {
    taxablePaise: sign * num(c.taxable_paise),
    igstPaise: sign * num(c.igst_paise),
    cgstPaise: sign * num(c.cgst_paise),
    sgstPaise: sign * num(c.sgst_paise),
    cessPaise: sign * num(c.cess_paise),
  };
}

/**
 * Adds the corrections to the month's pack: a value-only credit note has no item rows, so its
 * rate-wise rows (CDNR / CDNUR / B2CS netting) and its HSN rows come from its value lines.
 */
export function mergeCorrections(pack: GstReturnData, corr: CorrectionsData): GstReturnData {
  const byNote = new Map<string, ValueLineRow[]>();
  for (const l of corr.value_lines ?? []) {
    const list = byNote.get(l.credit_note_id) ?? [];
    list.push(l);
    byNote.set(l.credit_note_id, list);
  }
  const hsn: HsnSourceRow[] = pack.hsn.map((h) => ({ ...h }));
  const notes = pack.notes.map((note) => {
    const lines = byNote.get(note.id);
    if (!lines || note.rates.length > 0) return note;
    const rates = new Map<number, RateRow>();
    for (const l of lines) {
      const r = rate(l.gst_rate);
      const row = rates.get(r) ?? { gst_rate: r, taxable_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
      row.taxable_paise += num(l.taxable_paise);
      row.igst_paise += num(l.igst_paise);
      row.cgst_paise += num(l.cgst_paise);
      row.sgst_paise += num(l.sgst_paise);
      row.cess_paise += num(l.cess_paise);
      rates.set(r, row);
      // HSN: bills minus credit notes; a value note lowers the value, not the quantity.
      const section = note.invoice_section === "b2b" ? "b2b" : "b2c";
      const code = (l.hsn_code ?? "").trim();
      const found = hsn.find((h) => h.section === section && (h.hsn_code ?? "") === code && h.unit_code === l.unit_code && rate(h.gst_rate) === r);
      const target = found ?? { section, hsn_code: code, unit_code: l.unit_code, gst_rate: r, quantity: 0, description: l.description, taxable_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
      target.taxable_paise = num(target.taxable_paise) - num(l.taxable_paise);
      target.igst_paise = num(target.igst_paise) - num(l.igst_paise);
      target.cgst_paise = num(target.cgst_paise) - num(l.cgst_paise);
      target.sgst_paise = num(target.sgst_paise) - num(l.sgst_paise);
      target.cess_paise = num(target.cess_paise) - num(l.cess_paise);
      if (!found) hsn.push(target);
    }
    return { ...note, rates: [...rates.values()].sort((a, b) => num(a.gst_rate) - num(b.gst_rate)) };
  });
  return { ...pack, notes, hsn, corrections: corr };
}

/** Table 9A: an amended B2B invoice, with the original number and date. */
export interface AmendedB2b {
  amendmentId: string;
  invoiceId: string;
  kind: AmendmentKind;
  ctin: string;
  receiverName: string;
  originalCtin: string | null;
  originalNumber: string;
  originalDate: string;
  number: string;
  date: string;
  valuePaise: number;
  pos: string;
  originalPos: string;
  reverseCharge: boolean;
  interState: boolean;
  rates: RateLine[];
}

/** Table 10: the revised B2C (small) total of an earlier month for one place of supply and rate. */
export interface AmendedB2cs extends Tax {
  /** YYYY-MM-01 of the original month. */
  period: string;
  /** MMYYYY, as the portal writes the original month. */
  omon: string;
  pos: string;
  interState: boolean;
  rate: number;
  movedPaise: number;
}

export interface Gstr1Amendments {
  b2ba: AmendedB2b[];
  b2csa: AmendedB2cs[];
  /** Tax change by head, for GSTR-3B 3.1(a) of this month (taxable value does not change). */
  taxDelta: Tax;
  count: number;
}

function snapshotRates(s: AmendmentSnapshot): RateLine[] {
  return (s.rates ?? [])
    .map((r) => ({ rate: rate(r.gst_rate), ...cellsToTax(r as unknown as TaxCells) }))
    .filter((r) => r.rate > 0)
    .sort((a, b) => a.rate - b.rate);
}

export function buildAmendments(corr: CorrectionsData | null | undefined): Gstr1Amendments {
  const out: Gstr1Amendments = {
    b2ba: [],
    b2csa: [],
    taxDelta: { taxablePaise: 0, igstPaise: 0, cgstPaise: 0, sgstPaise: 0, cessPaise: 0 },
    count: 0,
  };
  if (!corr) return out;
  // The latest standing amendment of a bill is what this month's return reports for it.
  const latest = new Map<string, AmendmentRow>();
  for (const a of corr.amendments ?? []) {
    out.taxDelta.igstPaise += num(a.igst_delta_paise);
    out.taxDelta.cgstPaise += num(a.cgst_delta_paise);
    out.taxDelta.sgstPaise += num(a.sgst_delta_paise);
    out.taxDelta.cessPaise += num(a.cess_delta_paise);
    out.count += 1;
    const seen = latest.get(a.invoice_id);
    if (!seen || seen.created_at < a.created_at) latest.set(a.invoice_id, a);
  }
  for (const a of latest.values()) {
    const r = a.revised;
    if (r.supply_type !== "b2b" || !r.customer_gstin) continue;
    out.b2ba.push({
      amendmentId: a.id,
      invoiceId: a.invoice_id,
      kind: a.kind,
      ctin: r.customer_gstin,
      receiverName: r.customer_name ?? "",
      originalCtin: a.original.customer_gstin,
      originalNumber: a.invoice_number,
      originalDate: a.invoice_date,
      number: a.invoice_number,
      date: a.invoice_date,
      valuePaise: num(r.total_paise),
      pos: r.place_of_supply_state,
      originalPos: a.original.place_of_supply_state,
      reverseCharge: !!a.reverse_charge,
      interState: !!r.is_inter_state,
      rates: snapshotRates(r),
    });
  }
  out.b2ba.sort((x, y) => x.originalDate.localeCompare(y.originalDate) || x.originalNumber.localeCompare(y.originalNumber));
  for (const b of corr.b2cs_base ?? []) {
    const revised = cellsToTax(b.original);
    const moved = cellsToTax(b.moved);
    const period = String(b.invoice_period).slice(0, 10);
    out.b2csa.push({
      period,
      omon: `${period.slice(5, 7)}${period.slice(0, 4)}`,
      pos: b.place_of_supply_state,
      interState: !!b.is_inter_state,
      rate: rate(b.gst_rate),
      movedPaise: moved.taxablePaise,
      taxablePaise: revised.taxablePaise - moved.taxablePaise,
      igstPaise: revised.igstPaise - moved.igstPaise,
      cgstPaise: revised.cgstPaise - moved.cgstPaise,
      sgstPaise: revised.sgstPaise - moved.sgstPaise,
      cessPaise: revised.cessPaise - moved.cessPaise,
    });
  }
  return out;
}

const rupees = (paise: number) => Math.round(paise) / 100;
const portal = (date: string) => {
  const [y, m, d] = date.slice(0, 10).split("-");
  return `${d}-${m}-${y}`;
};

function taxJson(t: Tax, interState: boolean) {
  return interState
    ? { iamt: rupees(t.igstPaise), csamt: rupees(t.cessPaise) }
    : { camt: rupees(t.cgstPaise), samt: rupees(t.sgstPaise), csamt: rupees(t.cessPaise) };
}

export interface AmendmentsJson {
  b2ba?: Array<{
    ctin: string;
    inv: Array<{
      oinum: string;
      oidt: string;
      inum: string;
      idt: string;
      val: number;
      pos: string;
      rchrg: "Y" | "N";
      inv_typ: "R";
      itms: Array<{ num: number; itm_det: { rt: number; txval: number; iamt?: number; camt?: number; samt?: number; csamt: number } }>;
    }>;
  }>;
  b2csa?: Array<{
    omon: string;
    sply_ty: "INTER" | "INTRA";
    typ: "OE";
    pos: string;
    itms: Array<{ rt: number; txval: number; iamt?: number; camt?: number; samt?: number; csamt: number }>;
  }>;
}

/** Tables 9A (b2ba) and 10 (b2csa) in the portal JSON's structure. Empty sections are left out. */
export function amendmentsJson(a: Gstr1Amendments | null | undefined): AmendmentsJson {
  const json: AmendmentsJson = {};
  if (!a) return json;
  if (a.b2ba.length > 0) {
    const byCtin = new Map<string, AmendedB2b[]>();
    for (const i of a.b2ba) byCtin.set(i.ctin, [...(byCtin.get(i.ctin) ?? []), i]);
    json.b2ba = [...byCtin].map(([ctin, list]) => ({
      ctin,
      inv: list.map((i) => ({
        oinum: i.originalNumber,
        oidt: portal(i.originalDate),
        inum: i.number,
        idt: portal(i.date),
        val: rupees(i.valuePaise),
        pos: i.pos,
        rchrg: i.reverseCharge ? ("Y" as const) : ("N" as const),
        inv_typ: "R" as const,
        itms: i.rates.map((r, n) => ({ num: n + 1, itm_det: { rt: r.rate, txval: rupees(r.taxablePaise), ...taxJson(r, i.interState) } })),
      })),
    }));
  }
  if (a.b2csa.length > 0) {
    const groups = new Map<string, AmendedB2cs[]>();
    for (const r of a.b2csa) {
      const key = `${r.omon}|${r.pos}|${r.interState}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    json.b2csa = [...groups.values()].map((rows) => ({
      omon: rows[0].omon,
      sply_ty: rows[0].interState ? ("INTER" as const) : ("INTRA" as const),
      typ: "OE" as const,
      pos: rows[0].pos,
      itms: rows.map((r) => ({ rt: r.rate, txval: rupees(r.taxablePaise), ...taxJson(r, r.interState) })),
    }));
  }
  return json;
}

/** The owner's one-line summary of the month's corrections. */
export function correctionsSummary(corr: CorrectionsData | null | undefined) {
  const a = buildAmendments(corr);
  const commercial = corr?.commercial ?? [];
  const valueNotes = new Set((corr?.value_lines ?? []).map((l) => l.credit_note_id));
  return {
    amendments: a.count,
    taxDelta: a.taxDelta,
    netTaxPaise: a.taxDelta.igstPaise + a.taxDelta.cgstPaise + a.taxDelta.sgstPaise + a.taxDelta.cessPaise,
    commercialCount: commercial.length,
    commercialPaise: commercial.reduce((s, c) => s + num(c.amount_paise), 0),
    valueNoteCount: valueNotes.size,
    reissues: corr?.reissues?.length ?? 0,
  };
}
