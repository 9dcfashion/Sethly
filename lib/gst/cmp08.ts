/**
 * CMP-08 (D28): the quarterly statement of a composition dealer. The database gives the
 * quarter's composition sales from the bills (made before a switch to regular), returns on
 * those bills and what the owner typed (sales before Sethly, reverse charge, payment date):
 * composition_cmp08_data, migration 20261223060000. This file works out the tax, the due date
 * and the interest, and lays it out like the portal's Table 3.
 *
 * Tax: goods traders 1 % (0.5 % CGST + 0.5 % SGST) of the turnover of taxable supplies;
 * restaurants 5 % of the whole turnover in the state (exempt sales included); services under
 * section 10(2A) 6 % of taxable supplies. Each half is worked out on its own and rounded to the
 * paisa. Due on the 18th of the month after the quarter; interest 18 % a year from the day after.
 */
import { addDays, formatDate } from "@/lib/dates";
import { Decimal, paiseToRupees, roundPaise, type Paise } from "@/lib/money";
import type { CompositionKind } from "./composition";

export interface Cmp08Inputs {
  before_taxable_paise: number;
  before_exempt_paise: number;
  rcm_value_paise: number;
  rcm_igst_paise: number;
  rcm_cgst_paise: number;
  rcm_sgst_paise: number;
  rcm_cess_paise: number;
  paid_on: string | null;
  interest_paise: number | null;
  updated_at?: string;
}

export interface Cmp08Data {
  quarter_from: string;
  quarter_to: string;
  /** Last day under composition in the quarter (the quarter end when there was no switch). */
  until: string;
  cut_at: string | null;
  switched: boolean;
  scheme: "regular" | "composition" | "unregistered";
  kind: CompositionKind;
  rate: number;
  gstin: string | null;
  legal_name: string;
  trade_name: string | null;
  state_code: string;
  bills: { count: number; taxable_paise: number; exempt_paise: number };
  notes: { count: number; taxable_paise: number; exempt_paise: number };
  inputs: Cmp08Inputs | null;
  today: string;
}

export interface TaxHeads {
  igstPaise: Paise;
  cgstPaise: Paise;
  sgstPaise: Paise;
  cessPaise: Paise;
}

export const NO_TAX: TaxHeads = { igstPaise: 0, cgstPaise: 0, sgstPaise: 0, cessPaise: 0 };

export function headsTotal(h: TaxHeads): Paise {
  return h.igstPaise + h.cgstPaise + h.sgstPaise + h.cessPaise;
}

export function addHeads(a: TaxHeads, b: TaxHeads): TaxHeads {
  return { igstPaise: a.igstPaise + b.igstPaise, cgstPaise: a.cgstPaise + b.cgstPaise, sgstPaise: a.sgstPaise + b.sgstPaise, cessPaise: a.cessPaise + b.cessPaise };
}

export type Cmp08RowKey = "outward" | "rcm" | "tax" | "interest";

export interface Cmp08Row extends TaxHeads {
  key: Cmp08RowKey;
  /** The portal's words for the row. */
  label: string;
  /** Value column (blank for the tax and interest rows on the portal). */
  valuePaise: Paise | null;
}

export interface Cmp08 {
  /** "Oct–Dec 2026" */
  label: string;
  /** Quarter of the financial year, 1 (Apr–Jun) to 4 (Jan–Mar). */
  fyQuarter: 1 | 2 | 3 | 4;
  /** "2026-27" */
  fyLabel: string;
  /** The portal's return period: the quarter's last month, "MMYYYY". */
  retPeriod: string;
  from: string;
  until: string;
  /** True when the business left composition inside the quarter. */
  switched: boolean;
  /** True while the quarter is still running (figures so far). */
  running: boolean;
  dueDate: string;
  rate: number;
  outward: {
    billsTaxablePaise: Paise;
    billsExemptPaise: Paise;
    returnsTaxablePaise: Paise;
    returnsExemptPaise: Paise;
    beforeTaxablePaise: Paise;
    beforeExemptPaise: Paise;
    taxablePaise: Paise;
    exemptPaise: Paise;
    /** Taxable + exempt: the portal's value of outward supplies. */
    valuePaise: Paise;
    /** What the rate applies to. */
    basePaise: Paise;
  };
  rows: Cmp08Row[];
  /** Outward tax + reverse charge. */
  tax: TaxHeads;
  interest: TaxHeads & { days: number; typed: boolean; untilDate: string | null };
  /** Tax + interest: what to pay. */
  totalPaise: Paise;
  paidOn: string | null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The calendar quarter of a "YYYY-MM-DD" date. */
export function quarterOf(date: string): { from: string; to: string } {
  const year = Number(date.slice(0, 4));
  const q = Math.floor((Number(date.slice(5, 7)) - 1) / 3);
  const fromMonth = q * 3 + 1;
  const toMonth = fromMonth + 2;
  const last = new Date(Date.UTC(year, toMonth, 0)).getUTCDate();
  return { from: `${year}-${String(fromMonth).padStart(2, "0")}-01`, to: `${year}-${String(toMonth).padStart(2, "0")}-${String(last).padStart(2, "0")}` };
}

export function quarterLabel(from: string): string {
  const m = Number(from.slice(5, 7));
  return `${MONTHS[m - 1]}–${MONTHS[m + 1]} ${from.slice(0, 4)}`;
}

/** CMP-08 is due on the 18th of the month after the quarter. */
export function cmp08DueDate(quarterTo: string): string {
  const y = Number(quarterTo.slice(0, 4));
  const m = Number(quarterTo.slice(5, 7));
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-18`;
}

/** Whole days from `from` to `to` ("YYYY-MM-DD"); negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Interest at 18 % a year on `paise` for `days` days (section 50(1)), to the paisa. */
export function lateInterest(paise: Paise, days: number): Paise {
  if (days <= 0 || paise <= 0) return 0;
  return roundPaise(new Decimal(paise).times(18).times(days).dividedBy(36500));
}

/** What the composition rate applies to: restaurants pay on the whole turnover, traders on taxable supplies. */
export function cmp08Base(kind: CompositionKind, taxablePaise: Paise, exemptPaise: Paise): Paise {
  return kind === "restaurant" ? taxablePaise + exemptPaise : taxablePaise;
}

/** Composition tax: each of CGST and SGST is half the rate on the base, rounded to the paisa. */
export function compositionTax(basePaise: Paise, ratePercent: number): { cgstPaise: Paise; sgstPaise: Paise } {
  const half = roundPaise(new Decimal(Math.max(basePaise, 0)).times(ratePercent).dividedBy(200));
  return { cgstPaise: half, sgstPaise: half };
}

const n = (v: unknown) => Number(v ?? 0) || 0;

export function buildCmp08(data: Cmp08Data, today: string = data.today): Cmp08 {
  const inputs = data.inputs;
  const beforeTaxable = n(inputs?.before_taxable_paise);
  const beforeExempt = n(inputs?.before_exempt_paise);
  const taxable = n(data.bills.taxable_paise) - n(data.notes.taxable_paise) + beforeTaxable;
  const exempt = n(data.bills.exempt_paise) - n(data.notes.exempt_paise) + beforeExempt;
  const rate = n(data.rate);
  const base = cmp08Base(data.kind, taxable, exempt);
  const out = compositionTax(base, rate);
  const outward: TaxHeads = { igstPaise: 0, cgstPaise: out.cgstPaise, sgstPaise: out.sgstPaise, cessPaise: 0 };
  const rcm: TaxHeads = {
    igstPaise: n(inputs?.rcm_igst_paise),
    cgstPaise: n(inputs?.rcm_cgst_paise),
    sgstPaise: n(inputs?.rcm_sgst_paise),
    cessPaise: n(inputs?.rcm_cess_paise),
  };
  const tax = addHeads(outward, rcm);
  const dueDate = cmp08DueDate(data.quarter_to);
  const paidOn = inputs?.paid_on ?? null;

  let interest: Cmp08["interest"];
  if (inputs?.interest_paise !== null && inputs?.interest_paise !== undefined) {
    const typed = n(inputs.interest_paise);
    const cgst = Math.round(typed / 2);
    interest = { igstPaise: 0, cgstPaise: cgst, sgstPaise: typed - cgst, cessPaise: 0, days: 0, typed: true, untilDate: null };
  } else {
    const untilDate = paidOn ?? today;
    const days = Math.max(daysBetween(dueDate, untilDate), 0);
    interest = {
      igstPaise: lateInterest(tax.igstPaise, days),
      cgstPaise: lateInterest(tax.cgstPaise, days),
      sgstPaise: lateInterest(tax.sgstPaise, days),
      cessPaise: lateInterest(tax.cessPaise, days),
      days,
      typed: false,
      untilDate: days > 0 ? untilDate : null,
    };
  }

  const fromMonth = Number(data.quarter_from.slice(5, 7));
  const fyQuarter = (fromMonth >= 4 ? (fromMonth - 1) / 3 : 4) as 1 | 2 | 3 | 4;
  const fyStart = fromMonth >= 4 ? Number(data.quarter_from.slice(0, 4)) : Number(data.quarter_from.slice(0, 4)) - 1;

  return {
    label: quarterLabel(data.quarter_from),
    fyQuarter,
    fyLabel: `${fyStart}-${String((fyStart + 1) % 100).padStart(2, "0")}`,
    retPeriod: `${data.quarter_to.slice(5, 7)}${data.quarter_to.slice(0, 4)}`,
    from: data.quarter_from,
    until: data.until,
    switched: !!data.switched,
    running: !data.switched && today < data.quarter_to,
    dueDate,
    rate,
    outward: {
      billsTaxablePaise: n(data.bills.taxable_paise),
      billsExemptPaise: n(data.bills.exempt_paise),
      returnsTaxablePaise: n(data.notes.taxable_paise),
      returnsExemptPaise: n(data.notes.exempt_paise),
      beforeTaxablePaise: beforeTaxable,
      beforeExemptPaise: beforeExempt,
      taxablePaise: taxable,
      exemptPaise: exempt,
      valuePaise: taxable + exempt,
      basePaise: base,
    },
    rows: [
      { key: "outward", label: "Outward supplies (including exempt supplies)", valuePaise: taxable + exempt, ...outward },
      { key: "rcm", label: "Inward supplies attracting reverse charge including import of services", valuePaise: n(inputs?.rcm_value_paise), ...rcm },
      { key: "tax", label: "Tax payable (1+2)", valuePaise: null, ...tax },
      { key: "interest", label: "Interest payable, if any", valuePaise: null, ...interest },
    ],
    tax,
    interest,
    totalPaise: headsTotal(tax) + headsTotal(interest),
    paidOn,
  };
}

/** The statement as the portal's Table 3, one row per line, amounts in rupees. */
export function cmp08Csv(c: Cmp08, stateTax: "SGST" | "UTGST" = "SGST"): { headers: string[]; rows: string[][] } {
  return {
    headers: ["Sr. No.", "Description", "Value (₹)", "Integrated tax (₹)", "Central tax (₹)", `${stateTax === "UTGST" ? "UT" : "State"} tax (₹)`, "Cess (₹)"],
    rows: c.rows.map((r, i) => [
      String(i + 1),
      r.label,
      r.valuePaise === null ? "" : paiseToRupees(r.valuePaise),
      paiseToRupees(r.igstPaise),
      paiseToRupees(r.cgstPaise),
      paiseToRupees(r.sgstPaise),
      paiseToRupees(r.cessPaise),
    ]),
  };
}

const amounts = (h: TaxHeads) => ({
  iamt: Number(paiseToRupees(h.igstPaise)),
  camt: Number(paiseToRupees(h.cgstPaise)),
  samt: Number(paiseToRupees(h.sgstPaise)),
  csamt: Number(paiseToRupees(h.cessPaise)),
});

/** The statement as JSON with the portal's field names (txval, iamt, camt, samt, csamt). */
export function cmp08Json(c: Cmp08, data: Pick<Cmp08Data, "gstin" | "legal_name" | "trade_name">) {
  return {
    form: "GST CMP-08",
    gstin: data.gstin,
    legal_name: data.legal_name,
    trade_name: data.trade_name,
    fy: c.fyLabel,
    ret_period: c.retPeriod,
    quarter: `Q${c.fyQuarter} (${c.label})`,
    composition_period: { from: c.from, to: c.until },
    rate_percent: c.rate,
    due_date: c.dueDate,
    tax_details: {
      outward: { txval: Number(paiseToRupees(c.rows[0].valuePaise ?? 0)), ...amounts(c.rows[0]) },
      inward_rcm: { txval: Number(paiseToRupees(c.rows[1].valuePaise ?? 0)), ...amounts(c.rows[1]) },
      tax_payable: amounts(c.tax),
      interest: amounts(c.interest),
    },
    total_payable: Number(paiseToRupees(c.totalPaise)),
  };
}

/** "Due 18/01/2027" / "Paid on 10/01/2027" / "Late by 3 days". */
export function cmp08DueText(c: Cmp08, today: string): string {
  if (c.paidOn) return `Paid on ${formatDate(c.paidOn)}`;
  const late = daysBetween(c.dueDate, today);
  if (late > 0) return `Late by ${late} ${late === 1 ? "day" : "days"} (due ${formatDate(c.dueDate)})`;
  return `Due by ${formatDate(c.dueDate)}`;
}

/** The day after the due date (interest runs from here). */
export function interestFrom(c: Cmp08): string {
  return addDays(c.dueDate, 1);
}
