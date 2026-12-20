/**
 * Transfers between outlets (D21): which document, at what price, and the e-way bill check.
 * Database: 20261221070200_stock_w2_transfers.sql.
 */

export type TransferDoc = "challan" | "tax_invoice";

/** Same GSTIN: a delivery challan (no tax). Another GSTIN (a "distinct person"): a tax invoice. */
export function transferDocKind(fromGstin: string | null | undefined, toGstin: string | null | undefined): TransferDoc {
  return (fromGstin ?? "") === (toGstin ?? "") ? "challan" : "tax_invoice";
}

/**
 * The transfer price before GST: cost + markup % (the valuation rule when the receiving outlet cannot
 * take ITC and there is no open market value). Null when the cost is unknown: the price is then typed.
 */
export function transferPricePaise(costPaise: number | null | undefined, markupPercent: number): number | null {
  if (costPaise === null || costPaise === undefined || !Number.isFinite(costPaise)) return null;
  return Math.round((costPaise * (100 + markupPercent)) / 100);
}

/** An e-way bill is needed above ₹50,000 of taxable consignment value (value + GST of the taxed goods). */
export const EWAY_LIMIT_PAISE = 50_000_00;

export function consignmentValuePaise(lines: ReadonlyArray<{ quantity: number; ratePaise: number; gstRate: number }>): number {
  return lines.reduce((sum, l) => {
    if (!(l.gstRate > 0)) return sum;
    const value = Math.round(l.quantity * l.ratePaise);
    return sum + value + Math.round((value * l.gstRate) / 100);
  }, 0);
}

export function needsEwayBill(lines: ReadonlyArray<{ quantity: number; ratePaise: number; gstRate: number }>): boolean {
  return consignmentValuePaise(lines) > EWAY_LIMIT_PAISE;
}

/** Received less than sent: what happened to the rest. */
export const RECEIVE_REASONS = [
  { value: "damaged", label: "Broken / damaged" },
  { value: "spoilt", label: "Spoilt" },
  { value: "short", label: "Missing" },
  { value: "rejected", label: "Refused" },
] as const;
export type ReceiveReason = (typeof RECEIVE_REASONS)[number]["value"];
