/**
 * Month-end ITC split (D30, D19, D08): the shape returned by the `itc_split` database
 * function (supabase/migrations/20261221010200_itc_split.sql) and pure helpers that turn
 * it into the GSTR-3B 4(B)(1) reversal and the screen's numbers. Money is integer paise.
 *
 *  - Inputs traced by use (a purchase line with a product): ITC kept for goods sold with
 *    tax, reversed for restaurant service at 5 %, exempt sales, write-offs and staff meals,
 *    held on what is still in stock (claimed now, looked at again next month).
 *  - Common inputs (rent, software; any line tagged "common"): reversed in the share of
 *    turnover that earns no ITC (restaurant service at 5 % + exempt) in total turnover.
 *  - Inputs tagged to outlets (D19, 20261223030100): each outlet's share is reversed in the
 *    no-ITC share of THAT outlet's turnover (beans for the hotel café keep their credit).
 */

export interface TaxHeads {
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
}

export interface ItcSplitUses {
  goods: number;
  restaurant: number;
  exempt: number;
  dishes_keep: number;
  dishes_reverse: number;
  made_goods: number;
  made_dishes: number;
  written_off: number;
  staff_meal: number;
}

export interface ItcSplitItem {
  product_id: string;
  name: string;
  unit_code: string;
  purchased_qty: number;
  itc_paise: number;
  opening_qty: number;
  opening_paise: number;
  uses: ItcSplitUses;
  reverse: TaxHeads;
  kept_paise: number;
  written_off_paise: number;
  held_qty: number;
  held_paise: number;
}

export interface ItcSplitLine {
  id: string;
  description: string;
  product_id: string | null;
  vendor: string | null;
  bill_number: string | null;
  bill_date: string;
  taxable_paise: number;
  tax_paise: number;
  eligible: boolean;
  tag: "common" | "by_use" | "outlet";
  /** True when someone chose the tag; false for the default (no product → common). */
  tagged: boolean;
  /** tag "outlet": each outlet's share of this purchase, in percent (adds up to 100). */
  outlet_shares?: Array<{ outlet_id: string; percent: number | string }> | null;
}

/** Lines tagged to outlets (itc_split "outlets"): each outlet's turnover and its part of each line. */
export interface ItcSplitOutlets {
  turnover: Array<{ outlet_id: string; name: string; total_paise: number; no_itc_paise: number; exempt_paise: number; reverse_share: number | string }>;
  parts: Array<{
    line_id: string;
    description: string;
    outlet_id: string;
    name: string;
    percent: number | string;
    tax_paise: number;
    reverse_paise: number;
    reverse_share: number | string;
  }>;
  itc: TaxHeads;
  reverse: TaxHeads;
}

export interface ItcSplitData {
  period: { from: string; to: string };
  gstin: string | null;
  turnover: { total_paise: number; no_itc_paise: number; exempt_paise: number; with_itc_paise: number; reverse_share: number | string };
  common: { itc: TaxHeads; reverse: TaxHeads };
  /** Absent from a database without 20261223030100. */
  outlets?: ItcSplitOutlets | null;
  items: ItcSplitItem[];
  lines: ItcSplitLine[];
}

export interface ItcSplitSummary {
  /** Reversal for GSTR-3B 4(B)(1), by tax head. */
  reverse: TaxHeads;
  tracedReversePaise: number;
  commonReversePaise: number;
  commonItcPaise: number;
  /** Lines tagged to outlets: their ITC and the part given back. */
  outletItcPaise: number;
  outletReversePaise: number;
  writtenOffPaise: number;
  heldPaise: number;
  /** Share of turnover that earns no ITC, 0..1. */
  reverseShare: number;
  /** Traced inputs whose ITC was partly reversed (for the summary line). */
  itemsReversed: number;
}

const ZERO: TaxHeads = { igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function headsTotal(t: TaxHeads): number {
  return num(t.igst_paise) + num(t.cgst_paise) + num(t.sgst_paise) + num(t.cess_paise);
}

function addHeads(a: TaxHeads, b: TaxHeads): TaxHeads {
  return {
    igst_paise: num(a.igst_paise) + num(b.igst_paise),
    cgst_paise: num(a.cgst_paise) + num(b.cgst_paise),
    sgst_paise: num(a.sgst_paise) + num(b.sgst_paise),
    cess_paise: num(a.cess_paise) + num(b.cess_paise),
  };
}

/** The month's reversal and the figures shown on the ITC split screen. */
export function summariseItcSplit(data: ItcSplitData | null | undefined): ItcSplitSummary {
  if (!data) {
    return {
      reverse: { ...ZERO },
      tracedReversePaise: 0,
      commonReversePaise: 0,
      commonItcPaise: 0,
      outletItcPaise: 0,
      outletReversePaise: 0,
      writtenOffPaise: 0,
      heldPaise: 0,
      reverseShare: 0,
      itemsReversed: 0,
    };
  }
  const traced = data.items.reduce((sum, i) => addHeads(sum, i.reverse), { ...ZERO });
  const common = data.common?.reverse ?? ZERO;
  const outlets = data.outlets?.reverse ?? ZERO;
  return {
    reverse: addHeads(addHeads(traced, common), outlets),
    tracedReversePaise: headsTotal(traced),
    commonReversePaise: headsTotal(common),
    commonItcPaise: headsTotal(data.common?.itc ?? ZERO),
    outletItcPaise: headsTotal(data.outlets?.itc ?? ZERO),
    outletReversePaise: headsTotal(outlets),
    writtenOffPaise: data.items.reduce((s, i) => s + num(i.written_off_paise), 0),
    heldPaise: data.items.reduce((s, i) => s + num(i.held_paise), 0),
    reverseShare: Math.min(Math.max(num(data.turnover?.reverse_share), 0), 1),
    itemsReversed: data.items.filter((i) => headsTotal(i.reverse) > 0).length,
  };
}

/** Quantity that went where the ITC is reversed (tables at 5 %, exempt, written off, staff). */
export function reversedQuantity(u: ItcSplitUses): number {
  return num(u.restaurant) + num(u.exempt) + num(u.dishes_reverse) + num(u.made_dishes) + num(u.written_off) + num(u.staff_meal);
}

/** Quantity whose ITC is kept (sold with tax, made into goods, dishes at 18 %). */
export function keptQuantity(u: ItcSplitUses): number {
  return num(u.goods) + num(u.dishes_keep) + num(u.made_goods);
}

/** "77.5%" */
export function shareLabel(share: number): string {
  return `${(Math.round(share * 1000) / 10).toString()}%`;
}
