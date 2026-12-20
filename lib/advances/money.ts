/**
 * Money of pre-orders and bookings. Pure functions only, unit tested.
 *
 * The database is the authority (supabase/migrations/20261219050100_advances.sql);
 * these mirror its rules so the screens show the same numbers before saving:
 *   advanceTax   ↔ advance_tax_split    (tax inside a tax-inclusive advance)
 *   taxPortion   ↔ advance_tax_portion  (the share of a receipt a refund or bill takes)
 */
import { computeInvoice } from "@/lib/gst";
import { Decimal, roundPaise } from "@/lib/money";
import type { AdjustmentRow, AdvanceItemRow, AdvanceMoney, VoucherRow } from "./types";

export interface TaxParts {
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
}

/**
 * Tax inside an advance. Goods (rate 0): none. A service advance is tax-inclusive:
 * ₹5,000 at 5% → taxable ₹4,761.90 + CGST ₹119.05 + SGST ₹119.05.
 */
export function advanceTax(amountPaise: number, ratePercent: number | string, interState = false): TaxParts {
  const rate = new Decimal(ratePercent || 0);
  if (!Number.isInteger(amountPaise) || amountPaise <= 0 || rate.isZero()) {
    return { taxablePaise: Math.max(amountPaise, 0) || 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 };
  }
  const totals = computeInvoice({
    lines: [{ quantity: 1, unitPricePaise: amountPaise, priceIncludesTax: true, gstRate: rate.toString() }],
    chargeTax: true,
    isInterState: interState,
    roundOff: false,
  });
  return { taxablePaise: totals.taxablePaise, cgstPaise: totals.cgstPaise, sgstPaise: totals.sgstPaise, igstPaise: totals.igstPaise };
}

/**
 * The share of what is left on a receipt that `partPaise` takes. Taking all that
 * is left takes all of its tax, so refunds and bills always add up to the receipt.
 */
export function taxPortion(leftPaise: number, left: TaxParts, partPaise: number): TaxParts {
  if (leftPaise <= 0 || partPaise >= leftPaise) return { ...left };
  if (left.igstPaise > 0) {
    const tax = roundPaise(new Decimal(left.cgstPaise + left.sgstPaise + left.igstPaise).times(partPaise).dividedBy(leftPaise));
    const igstPaise = Math.min(left.igstPaise, tax);
    return { taxablePaise: partPaise - igstPaise, cgstPaise: 0, sgstPaise: 0, igstPaise };
  }
  // Each half in proportion, so equal halves stay equal (20261221010000 advance_tax_portion).
  const share = (paise: number) => Math.min(paise, roundPaise(new Decimal(paise).times(partPaise).dividedBy(leftPaise)));
  const cgstPaise = share(left.cgstPaise);
  const sgstPaise = share(left.sgstPaise);
  return { taxablePaise: partPaise - cgstPaise - sgstPaise, cgstPaise, sgstPaise, igstPaise: 0 };
}

/** Received, refunded, used on bills, kept on cancellation and still available. */
export function summariseMoney(
  vouchers: ReadonlyArray<Pick<VoucherRow, "kind" | "amount_paise">>,
  adjustments: ReadonlyArray<Pick<AdjustmentRow, "kind" | "amount_paise" | "reversed_at">>,
): AdvanceMoney {
  let receivedPaise = 0;
  let refundedPaise = 0;
  for (const v of vouchers) {
    if (v.kind === "receipt") receivedPaise += Number(v.amount_paise);
    else refundedPaise += Number(v.amount_paise);
  }
  let usedPaise = 0;
  let keptPaise = 0;
  for (const a of adjustments) {
    if (a.reversed_at) continue;
    if (a.kind === "invoice") usedPaise += Number(a.amount_paise);
    else keptPaise += Number(a.amount_paise);
  }
  return {
    receivedPaise,
    refundedPaise,
    usedPaise,
    keptPaise,
    availablePaise: Math.max(receivedPaise - refundedPaise - usedPaise - keptPaise, 0),
  };
}

export type EstimateItem = Pick<AdvanceItemRow, "quantity" | "unit_price_paise" | "price_includes_tax" | "gst_rate">;

/**
 * What the order comes to with the shop's GST settings (the same engine the bill
 * uses). 0 when a line cannot be priced yet (an empty quantity while typing).
 */
export function orderEstimate(items: readonly EstimateItem[], opts: { chargeTax: boolean; roundOff: boolean }): number {
  if (items.length === 0) return 0;
  try {
    return computeInvoice({
      lines: items.map((i) => ({
        quantity: i.quantity,
        unitPricePaise: Number(i.unit_price_paise),
        priceIncludesTax: i.price_includes_tax,
        gstRate: i.gst_rate,
      })),
      chargeTax: opts.chargeTax,
      isInterState: false,
      roundOff: opts.roundOff,
    }).totalPaise;
  } catch {
    return 0;
  }
}

/** quantity × price of one line, rounded to the paisa (0 while the line is incomplete). */
export function lineAmount(quantity: string | number, unitPricePaise: number): number {
  try {
    const q = new Decimal(quantity);
    if (!q.isFinite() || q.lte(0)) return 0;
    return roundPaise(q.times(unitPricePaise));
  } catch {
    return 0;
  }
}

/** The advance used on a bill: all that is available, but never more than the bill. */
export function advanceToApply(availablePaise: number, billTotalPaise: number): number {
  return Math.max(Math.min(availablePaise, billTotalPaise), 0);
}

/**
 * At billing: what the advance covers, what the customer still pays, and any
 * advance left over (to refund) when the bill is smaller than the advance.
 */
export function settlement(billTotalPaise: number, availablePaise: number): { advancePaise: number; balancePaise: number; extraPaise: number } {
  const advancePaise = advanceToApply(availablePaise, billTotalPaise);
  return {
    advancePaise,
    balancePaise: Math.max(billTotalPaise - advancePaise, 0),
    extraPaise: Math.max(availablePaise - advancePaise, 0),
  };
}

/** Cancelling: the refund asked for and what the shop keeps. Refund is capped at what is available. */
export function cancellationSplit(availablePaise: number, refundPaise: number): { refundPaise: number; keptPaise: number } {
  const refund = Math.min(Math.max(Number.isInteger(refundPaise) ? refundPaise : 0, 0), availablePaise);
  return { refundPaise: refund, keptPaise: availablePaise - refund };
}

/** A policy share of the advance, rounded to the rupee: 50% of ₹1,000 → ₹500. */
export function percentOfAdvance(availablePaise: number, percent: number): number {
  if (availablePaise <= 0 || percent <= 0) return 0;
  if (percent >= 100) return availablePaise;
  return Math.min(roundPaise(new Decimal(availablePaise).times(percent).dividedBy(100).dividedBy(100)) * 100, availablePaise);
}
