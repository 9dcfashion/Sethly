/**
 * ITC-01 (D28): on leaving composition, a dealer claims the GST paid on the inputs, the
 * inputs in semi-finished and finished goods, and the capital goods it holds on the day
 * before the switch (section 18(1)(c), rule 40), in form ITC-01 within 30 days.
 *
 * The database matches the stock held at the switch to the latest purchase bills first and
 * adds the bills from before Sethly that the owner typed (composition_itc01_data, migration
 * 20261223060000). The rules applied here:
 *   - A bill more than one year old on the switch date earns nothing (section 18(2)).
 *   - Capital goods: the GST less 5 percentage points for every quarter or part of a quarter
 *     from the bill date (rule 40(1)(a)).
 *   - A purchase line marked "no ITC" (blocked credit) earns nothing.
 */
import { formatQty, paiseToRupees, roundPaise, Decimal, type Paise } from "@/lib/money";
import { uqcFor } from "@/lib/gst-return/uqc";
import { addHeads, headsTotal, NO_TAX, type TaxHeads } from "./cmp08";

export type Itc01Kind = "input" | "finished" | "capital";

export interface Itc01BillLine {
  id: string;
  bill_id: string;
  product_id: string;
  product_name: string;
  unit_code: string;
  hsn_code: string | null;
  supplier_gstin: string | null;
  supplier_name: string | null;
  invoice_number: string | null;
  invoice_date: string;
  description: string;
  gst_rate: number | string;
  itc_eligible: boolean;
  /** Units of this bill still in stock at the switch. */
  quantity: number | string;
  /** Units the bill brought in (after returns). */
  bought: number | string;
  value_paise: number;
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
}

export interface Itc01ManualLine {
  id: string;
  kind: Itc01Kind;
  supplier_gstin: string | null;
  supplier_name: string | null;
  invoice_number: string;
  invoice_date: string;
  description: string;
  product_id: string | null;
  quantity: number | string | null;
  unit_code: string | null;
  taxable_paise: number;
  gst_rate: number | string;
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
  created_at?: string;
}

export interface Itc01Uncovered {
  product_id: string;
  product_name: string;
  unit_code: string;
  hsn_code: string | null;
  gst_rate: number | string;
  on_hand: number | string;
  /** Units no purchase bill in Sethly covers. */
  quantity: number | string;
}

export interface Itc01Data {
  business: { legal_name: string; trade_name: string | null; gstin: string | null; state_code: string };
  scheme: "regular" | "composition" | "unregistered";
  /** False while still under composition: the figures are for stock held now. */
  switched: boolean;
  effective_from: string;
  effective_at: string;
  stock_day: string;
  claim_by: string;
  lines: Itc01BillLine[];
  manual: Itc01ManualLine[];
  uncovered: Itc01Uncovered[];
}

export type Itc01Section = "7b1" | "7b2" | "7b3";

export const ITC01_SECTIONS: Record<Itc01Section, string> = {
  "7b1": "Inputs held in stock",
  "7b2": "Inputs contained in semi-finished or finished goods held in stock",
  "7b3": "Capital goods",
};

export const ITC01_KIND_LABELS: Record<Itc01Kind, string> = {
  input: "Goods for sale or raw material",
  finished: "In goods you made (finished or half-made)",
  capital: "Machine, furniture or other capital goods",
};

export type Itc01Status = "claim" | "old" | "not_eligible";

export interface Itc01Line {
  key: string;
  source: "bill" | "manual";
  /** The typed line's id (manual lines only), to change or remove it. */
  manualId: string | null;
  section: Itc01Section;
  supplierGstin: string | null;
  supplierName: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  description: string;
  uqc: string;
  quantity: string | null;
  valuePaise: Paise;
  gstRate: number;
  /** GST on the bill for this stock. */
  paid: TaxHeads;
  /** What can be claimed. */
  claim: TaxHeads;
  status: Itc01Status;
  /** Capital goods: quarters (or part) since the bill and the share of the GST kept, in percent. */
  quarters: number | null;
  keptPercent: number | null;
}

export interface Itc01RateRow extends TaxHeads {
  rate: number;
  valuePaise: Paise;
}

export interface Itc01 {
  switched: boolean;
  effectiveFrom: string;
  stockDay: string;
  claimBy: string;
  /** Bills dated before this are more than one year old on the switch date. */
  oldBefore: string;
  lines: Itc01Line[];
  bySection: Record<Itc01Section, TaxHeads>;
  byRate: Itc01RateRow[];
  /** GST on all the stock found (claimed or not). */
  paid: TaxHeads;
  claim: TaxHeads;
  old: TaxHeads;
  notEligible: TaxHeads;
  /** The 5-points-a-quarter cut on capital goods. */
  capitalCut: TaxHeads;
  /** Stock no bill covers yet, after the typed lines that name the product. */
  uncovered: Array<Itc01Uncovered & { left: number }>;
}

/** The same date one year earlier (29 Feb → 28 Feb). */
export function oneYearBefore(date: string): string {
  const y = Number(date.slice(0, 4)) - 1;
  const m = date.slice(5, 7);
  let d = Number(date.slice(8, 10));
  const last = new Date(Date.UTC(y, Number(m), 0)).getUTCDate();
  if (d > last) d = last;
  return `${y}-${m}-${String(d).padStart(2, "0")}`;
}

/** `months` months after a date, clamped to the month's last day. */
export function addMonths(date: string, months: number): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7)) - 1 + months;
  const ty = y + Math.floor(m / 12);
  const tm = ((m % 12) + 12) % 12;
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  const d = Math.min(Number(date.slice(8, 10)), last);
  return `${ty}-${String(tm + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Quarters or part of a quarter from the bill date to the switch date (rule 40(1)(a)). */
export function quartersOrPart(invoiceDate: string, effectiveFrom: string): number {
  if (invoiceDate >= effectiveFrom) return 0;
  let q = 0;
  while (addMonths(invoiceDate, 3 * q) < effectiveFrom) q += 1;
  return q;
}

/** Share of a capital good's GST that can be claimed, in percent: 100 less 5 for each quarter or part. */
export function capitalKeptPercent(invoiceDate: string, effectiveFrom: string): number {
  return Math.max(100 - 5 * quartersOrPart(invoiceDate, effectiveFrom), 0);
}

function scale(h: TaxHeads, percent: number): TaxHeads {
  const f = (p: Paise) => roundPaise(new Decimal(p).times(percent).dividedBy(100));
  return { igstPaise: f(h.igstPaise), cgstPaise: f(h.cgstPaise), sgstPaise: f(h.sgstPaise), cessPaise: f(h.cessPaise) };
}

function minus(a: TaxHeads, b: TaxHeads): TaxHeads {
  return { igstPaise: a.igstPaise - b.igstPaise, cgstPaise: a.cgstPaise - b.cgstPaise, sgstPaise: a.sgstPaise - b.sgstPaise, cessPaise: a.cessPaise - b.cessPaise };
}

const num = (v: unknown) => Number(v ?? 0) || 0;
const heads = (l: { igst_paise: number; cgst_paise: number; sgst_paise: number; cess_paise: number }): TaxHeads => ({
  igstPaise: num(l.igst_paise),
  cgstPaise: num(l.cgst_paise),
  sgstPaise: num(l.sgst_paise),
  cessPaise: num(l.cess_paise),
});

const SECTION_OF: Record<Itc01Kind, Itc01Section> = { input: "7b1", finished: "7b2", capital: "7b3" };

export function buildItc01(data: Itc01Data): Itc01 {
  const effectiveFrom = data.effective_from;
  const oldBefore = oneYearBefore(effectiveFrom);
  const lines: Itc01Line[] = [];

  const judge = (paid: TaxHeads, invoiceDate: string, section: Itc01Section, eligible: boolean) => {
    if (!eligible) return { status: "not_eligible" as const, claim: NO_TAX, quarters: null, keptPercent: null };
    if (invoiceDate < oldBefore) return { status: "old" as const, claim: NO_TAX, quarters: null, keptPercent: null };
    if (section === "7b3") {
      const quarters = quartersOrPart(invoiceDate, effectiveFrom);
      const keptPercent = capitalKeptPercent(invoiceDate, effectiveFrom);
      return { status: "claim" as const, claim: scale(paid, keptPercent), quarters, keptPercent };
    }
    return { status: "claim" as const, claim: paid, quarters: null, keptPercent: null };
  };

  for (const l of data.lines ?? []) {
    const paid = heads(l);
    if (headsTotal(paid) <= 0) continue;
    const j = judge(paid, l.invoice_date, "7b1", l.itc_eligible !== false);
    lines.push({
      key: `bill:${l.id}`,
      source: "bill",
      manualId: null,
      section: "7b1",
      supplierGstin: l.supplier_gstin,
      supplierName: l.supplier_name,
      invoiceNumber: l.invoice_number ?? "",
      invoiceDate: l.invoice_date,
      description: l.product_name || l.description,
      uqc: uqcFor(l.hsn_code, l.unit_code),
      quantity: formatQty(l.quantity).replace(/,/g, ""),
      valuePaise: num(l.value_paise),
      gstRate: num(l.gst_rate),
      paid,
      ...j,
    });
  }
  for (const l of data.manual ?? []) {
    const paid = heads(l);
    const section = SECTION_OF[l.kind] ?? "7b1";
    const j = judge(paid, l.invoice_date, section, true);
    lines.push({
      key: `manual:${l.id}`,
      source: "manual",
      manualId: l.id,
      section,
      supplierGstin: l.supplier_gstin,
      supplierName: l.supplier_name,
      invoiceNumber: l.invoice_number,
      invoiceDate: l.invoice_date,
      description: l.description,
      uqc: uqcFor(null, l.unit_code ?? "OTH"),
      quantity: l.quantity === null || l.quantity === undefined ? null : formatQty(l.quantity).replace(/,/g, ""),
      valuePaise: num(l.taxable_paise),
      gstRate: num(l.gst_rate),
      paid,
      ...j,
    });
  }

  let paid = NO_TAX;
  let claim = NO_TAX;
  let old = NO_TAX;
  let notEligible = NO_TAX;
  let capitalCut = NO_TAX;
  const bySection: Record<Itc01Section, TaxHeads> = { "7b1": NO_TAX, "7b2": NO_TAX, "7b3": NO_TAX };
  const rates = new Map<number, Itc01RateRow>();
  for (const l of lines) {
    paid = addHeads(paid, l.paid);
    if (l.status === "old") old = addHeads(old, l.paid);
    if (l.status === "not_eligible") notEligible = addHeads(notEligible, l.paid);
    if (l.status !== "claim") continue;
    claim = addHeads(claim, l.claim);
    bySection[l.section] = addHeads(bySection[l.section], l.claim);
    if (l.section === "7b3") capitalCut = addHeads(capitalCut, minus(l.paid, l.claim));
    const row = rates.get(l.gstRate) ?? { rate: l.gstRate, valuePaise: 0, ...NO_TAX };
    rates.set(l.gstRate, { ...addHeads(row, l.claim), rate: l.gstRate, valuePaise: row.valuePaise + l.valuePaise });
  }

  const typedQty = new Map<string, number>();
  for (const m of data.manual ?? []) {
    if (m.product_id && m.quantity) typedQty.set(m.product_id, (typedQty.get(m.product_id) ?? 0) + num(m.quantity));
  }
  const uncovered = (data.uncovered ?? [])
    .map((u) => ({ ...u, left: Math.max(new Decimal(num(u.quantity)).minus(typedQty.get(u.product_id) ?? 0).toNumber(), 0) }))
    .filter((u) => u.left > 0);

  return {
    switched: !!data.switched,
    effectiveFrom,
    stockDay: data.stock_day,
    claimBy: data.claim_by,
    oldBefore,
    lines: lines.sort((a, b) => (a.section === b.section ? (a.invoiceDate === b.invoiceDate ? a.key.localeCompare(b.key) : a.invoiceDate.localeCompare(b.invoiceDate)) : a.section.localeCompare(b.section))),
    bySection,
    byRate: [...rates.values()].sort((a, b) => a.rate - b.rate),
    paid,
    claim,
    old,
    notEligible,
    capitalCut,
    uncovered,
  };
}

/** "16-12-2025": dates as the ITC-01 offline tool writes them. */
function portalDate(date: string): string {
  return `${date.slice(8, 10)}-${date.slice(5, 7)}-${date.slice(0, 4)}`;
}

/**
 * The claimed lines in the layout of ITC-01 Table 7(b) (claim under section 18(1)(c)): one row
 * per bill line, the state half under State Tax or UT Tax.
 */
export function itc01Csv(itc: Itc01, stateTax: "SGST" | "UTGST" = "SGST"): { headers: string[]; rows: string[][] } {
  const ut = stateTax === "UTGST";
  return {
    headers: [
      "Table",
      "Type",
      "GSTIN of supplier",
      "Invoice number",
      "Invoice date",
      "Description",
      "UQC",
      "Quantity",
      "Value (₹)",
      "Central Tax (₹)",
      "State Tax (₹)",
      "UT Tax (₹)",
      "Integrated Tax (₹)",
      "Cess (₹)",
    ],
    rows: itc.lines
      .filter((l) => l.status === "claim" && headsTotal(l.claim) > 0)
      .map((l) => [
        `7(b)(${l.section.slice(2)})`,
        ITC01_SECTIONS[l.section],
        l.supplierGstin ?? "",
        l.invoiceNumber,
        portalDate(l.invoiceDate),
        l.description,
        l.uqc,
        l.quantity ?? "",
        paiseToRupees(l.valuePaise),
        paiseToRupees(l.claim.cgstPaise),
        ut ? "0.00" : paiseToRupees(l.claim.sgstPaise),
        ut ? paiseToRupees(l.claim.sgstPaise) : "0.00",
        paiseToRupees(l.claim.igstPaise),
        paiseToRupees(l.claim.cessPaise),
      ]),
  };
}

const rupees = (p: Paise) => Number(paiseToRupees(p));

/** The claim as JSON with the portal's field names, plus the per-rate summary and what was left out. */
export function itc01Json(itc: Itc01, data: Pick<Itc01Data, "business">, stateTax: "SGST" | "UTGST" = "SGST") {
  const ut = stateTax === "UTGST";
  const item = (l: Itc01Line) => ({
    ctin: l.supplierGstin ?? "",
    inum: l.invoiceNumber,
    idt: portalDate(l.invoiceDate),
    desc: l.description,
    uqc: l.uqc,
    qty: l.quantity === null ? 0 : Number(l.quantity),
    val: rupees(l.valuePaise),
    camt: rupees(l.claim.cgstPaise),
    samt: ut ? 0 : rupees(l.claim.sgstPaise),
    utamt: ut ? rupees(l.claim.sgstPaise) : 0,
    iamt: rupees(l.claim.igstPaise),
    csamt: rupees(l.claim.cessPaise),
  });
  const claimed = itc.lines.filter((l) => l.status === "claim" && headsTotal(l.claim) > 0);
  return {
    form: "GST ITC-01",
    gstin: data.business.gstin,
    legal_name: data.business.legal_name,
    trade_name: data.business.trade_name,
    claim_under: "18(1)(c)",
    ceased_composition_from: portalDate(itc.effectiveFrom),
    stock_held_on: portalDate(itc.stockDay),
    file_by: portalDate(itc.claimBy),
    "7b": {
      inputs_in_stock: claimed.filter((l) => l.section === "7b1").map(item),
      inputs_in_semi_finished_or_finished_goods: claimed.filter((l) => l.section === "7b2").map(item),
      capital_goods: claimed.filter((l) => l.section === "7b3").map(item),
    },
    summary_by_rate: itc.byRate.map((r) => ({
      rate: r.rate,
      val: rupees(r.valuePaise),
      camt: rupees(r.cgstPaise),
      samt: ut ? 0 : rupees(r.sgstPaise),
      utamt: ut ? rupees(r.sgstPaise) : 0,
      iamt: rupees(r.igstPaise),
      csamt: rupees(r.cessPaise),
    })),
    total_claim: rupees(headsTotal(itc.claim)),
    left_out: {
      more_than_one_year_old: rupees(headsTotal(itc.old)),
      not_eligible: rupees(headsTotal(itc.notEligible)),
      capital_goods_cut: rupees(headsTotal(itc.capitalCut)),
    },
  };
}
