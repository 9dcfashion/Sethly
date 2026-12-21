/**
 * Composition turnover meter (D28). A composition dealer leaves the scheme from the day the
 * financial year's aggregate turnover crosses the limit: ₹1.5 crore for goods and restaurants
 * (₹75 lakh in Manipur, Mizoram, Nagaland and Tripura), ₹50 lakh for services (section 10(2A)).
 * The database works the turnover out (composition_status / composition_turnover_for,
 * migration 20261221010300); these helpers decide what the screens say.
 */

export type CompositionKind = "goods" | "restaurant" | "services";

export interface CompositionStatus {
  scheme: "regular" | "composition" | "unregistered";
  kind: CompositionKind;
  rate: number;
  fy: string;
  opening_paise: number;
  opening_fy: string | null;
  sales_paise: number;
  turnover_paise: number;
  limit_paise: number;
  percent: number | string;
  switch: {
    effective_from: string;
    effective_at: string;
    invoice_prefix: string | null;
    turnover_paise: number | null;
    intimation_by: string;
    itc_on_stock_by: string;
  } | null;
  period_part: {
    from: string;
    until: string;
    /** The moment of the switch when it falls in this month (wave 3). */
    until_at?: string | null;
    invoices: number;
    taxable_paise: number;
    nil_paise: number;
    tax_paise: number;
  } | null;
  quarter: { from: string; until: string; taxable_paise: number; tax_paise: number } | null;
  today: string;
}

/** Share of the limit at which the meter turns amber. */
export const COMPOSITION_WARN_PERCENT = 90;

export type MeterLevel = "ok" | "warn" | "crossed";

export function meterLevel(turnoverPaise: number, limitPaise: number): MeterLevel {
  if (limitPaise <= 0) return "ok";
  if (turnoverPaise > limitPaise) return "crossed";
  return (turnoverPaise * 100) / limitPaise >= COMPOSITION_WARN_PERCENT ? "warn" : "ok";
}

/** True when this bill takes the year's turnover past the limit (the bill must be a tax invoice). */
export function crossesCompositionLimit(turnoverPaise: number, limitPaise: number, billTaxablePaise: number): boolean {
  return limitPaise > 0 && turnoverPaise + Math.max(billTaxablePaise, 0) > limitPaise;
}

export const COMPOSITION_KIND_LABELS: Record<CompositionKind, string> = {
  goods: "Goods (shop or trader)",
  restaurant: "Food (restaurant)",
  services: "Services",
};
