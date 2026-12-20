import { Decimal } from "@/lib/money";

/**
 * Pure helpers for the one-screen stock count. They mirror post_stock_count
 * (20261219070100_stock_counts.sql): the difference is counted − stock, a
 * surplus is always a count difference, and a shortfall takes the reason the
 * shop picked.
 */

/** Why a counted quantity is lower than the stock. Stored as is in stock_count_items.reason. */
export const COUNT_REASONS = ["recount", "wasted", "staff_meal", "expired", "damage", "theft"] as const;
export type CountReason = (typeof COUNT_REASONS)[number];

export const COUNT_REASON_LABELS: Record<CountReason, string> = {
  recount: "Count difference",
  wasted: "Wasted (thrown away)",
  staff_meal: "Staff meal",
  expired: "Expired",
  damage: "Damaged",
  theft: "Theft or loss",
};

/** Short labels for chips and tight table cells. */
export const COUNT_REASON_SHORT: Record<CountReason, string> = {
  recount: "Count diff.",
  wasted: "Wasted",
  staff_meal: "Staff meal",
  expired: "Expired",
  damage: "Damaged",
  theft: "Theft/loss",
};

/** The three a bakery picks at closing; offered as one-tap chips above the grid. */
export const QUICK_REASONS: readonly CountReason[] = ["recount", "wasted", "staff_meal"];

export function isCountReason(value: unknown): value is CountReason {
  return typeof value === "string" && (COUNT_REASONS as readonly string[]).includes(value);
}

export function countReasonLabel(reason: string | null | undefined): string {
  return isCountReason(reason) ? COUNT_REASON_LABELS[reason] : (reason ?? "");
}

/** A typed count is 0 or more with up to 3 decimals (kg / litres). "" means "not counted". */
export function parseCounted(text: string | null | undefined): Decimal | null {
  const value = String(text ?? "").trim().replace(/,/g, "");
  if (!/^\d{1,10}(\.\d{0,3})?$/.test(value)) return null;
  return new Decimal(value.endsWith(".") ? value.slice(0, -1) : value);
}

/** True while something is typed that is not a valid count (shown in red, blocks saving). */
export function isInvalidCount(text: string | null | undefined): boolean {
  return String(text ?? "").trim() !== "" && parseCounted(text) === null;
}

/** counted − stock, or null when nothing (valid) is typed. */
export function countVariance(counted: string | null | undefined, stock: string | number | null | undefined): Decimal | null {
  const c = parseCounted(counted);
  if (c === null) return null;
  return c.minus(new Decimal(stock ?? 0));
}

/** The reason the database will store: a surplus or no difference is always a count difference. */
export function effectiveReason(variance: Decimal | null, picked: CountReason): CountReason {
  if (variance === null || variance.gte(0)) return "recount";
  return picked;
}

/** Value of a difference at the purchase price per unit, whole paise (negative for a shortfall). Null without a price. */
export function varianceValuePaise(variance: Decimal | null, costPaise: number | null | undefined): number | null {
  if (variance === null || costPaise === null || costPaise === undefined) return null;
  return variance.times(costPaise).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

export interface CountRowState {
  productId: string;
  stock: string;
  costPaise: number | null;
  counted: string;
  reason: CountReason;
  /** When the row was last typed (ISO): the server works out the difference against the stock at that moment. */
  countedAt?: string;
}

export interface CountSummary {
  /** Rows with a valid count typed. */
  counted: number;
  /** Of those, rows whose count differs from the stock. */
  differing: number;
  /** Rows with something typed that is not a number. */
  invalid: number;
  /** Total value of the differences (negative = stock lost), over rows with a price. */
  valuePaise: number;
  /** Lost value per reason (positive numbers), for the footer line. */
  lossByReason: Partial<Record<CountReason, number>>;
  /** Value of surpluses (counted more than the stock). */
  gainPaise: number;
}

export function summariseCount(rows: readonly CountRowState[]): CountSummary {
  const summary: CountSummary = { counted: 0, differing: 0, invalid: 0, valuePaise: 0, lossByReason: {}, gainPaise: 0 };
  for (const row of rows) {
    if (isInvalidCount(row.counted)) {
      summary.invalid += 1;
      continue;
    }
    const variance = countVariance(row.counted, row.stock);
    if (variance === null) continue;
    summary.counted += 1;
    if (variance.isZero()) continue;
    summary.differing += 1;
    const value = varianceValuePaise(variance, row.costPaise);
    if (value === null) continue;
    summary.valuePaise += value;
    if (value > 0) {
      summary.gainPaise += value;
    } else {
      const reason = effectiveReason(variance, row.reason);
      summary.lossByReason[reason] = (summary.lossByReason[reason] ?? 0) - value;
    }
  }
  return summary;
}

/** The lines to send: only rows with a valid count typed. */
export function countPayloadItems(
  rows: readonly CountRowState[],
): Array<{ product_id: string; counted: string; reason: CountReason; counted_at?: string }> {
  return rows.flatMap((row) => {
    const counted = parseCounted(row.counted);
    if (counted === null) return [];
    const variance = counted.minus(new Decimal(row.stock || 0));
    const item = { product_id: row.productId, counted: counted.toString(), reason: effectiveReason(variance, row.reason) };
    return [row.countedAt ? { ...item, counted_at: row.countedAt } : item];
  });
}

/** "−2.5" / "+3" / "0" with up to 3 decimals, for the difference column. */
export function formatVariance(variance: Decimal | null): string {
  if (variance === null) return "";
  if (variance.isZero()) return "0";
  const text = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 }).format(variance.abs().toNumber());
  return `${variance.isNegative() ? "−" : "+"}${text}`;
}

/** Units weighed or measured, where the count takes decimals and the keypad shows a point. */
export function isMeasuredUnit(unit: string): boolean {
  return ["KGS", "GMS", "LTR", "MLT", "MTR", "CMS", "QTL", "TON", "SQF", "SQM", "YDS"].includes(unit);
}

/** Search across name, SKU and barcode; an exact barcode/SKU match comes first (a scan). */
export function filterCountRows<T extends { name: string; sku: string | null; barcode: string | null; categoryId: string | null }>(
  rows: readonly T[],
  opts: { query: string; categoryId: string | null },
): T[] {
  const q = opts.query.trim().toLowerCase();
  const inCategory = opts.categoryId ? rows.filter((r) => r.categoryId === opts.categoryId) : [...rows];
  if (!q) return inCategory;
  const exact = inCategory.filter((r) => r.barcode?.toLowerCase() === q || r.sku?.toLowerCase() === q);
  if (exact.length > 0) return exact;
  return inCategory.filter((r) => r.name.toLowerCase().includes(q) || r.sku?.toLowerCase().includes(q) || r.barcode?.toLowerCase().includes(q));
}
