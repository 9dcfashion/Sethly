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
/**
 * A saved row's difference by reason (D25): what went to the Damaged or Expired bin is not a count
 * difference; only what is still missing after that keeps the row's own reason. Quantities are negative.
 */
export function countReasonParts(line: {
  variance: string | number;
  reason: string | null;
  damaged_qty?: string | number | null;
  expired_qty?: string | number | null;
}): Array<{ reason: CountReason; qty: Decimal }> {
  const damaged = new Decimal(line.damaged_qty ?? 0);
  const expired = new Decimal(line.expired_qty ?? 0);
  const rest = new Decimal(line.variance).plus(damaged).plus(expired);
  const parts: Array<{ reason: CountReason; qty: Decimal }> = [];
  if (damaged.greaterThan(0)) parts.push({ reason: "damage", qty: damaged.negated() });
  if (expired.greaterThan(0)) parts.push({ reason: "expired", qty: expired.negated() });
  if (!rest.isZero() || parts.length === 0) parts.push({ reason: isCountReason(line.reason) ? line.reason : "recount", qty: rest });
  return parts;
}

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
  // Wave 2 (D25): counted but not sellable (to the Damaged / Expired bin), how it was counted, the first count.
  damaged?: string;
  expired?: string;
  detail?: Record<string, string | number>;
  firstCounted?: string;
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
    if (isInvalidCount(row.counted) || isInvalidCount(row.damaged) || isInvalidCount(row.expired)) {
      summary.invalid += 1;
      continue;
    }
    const variance = countVariance(row.counted, row.stock);
    if (variance === null) continue;
    summary.counted += 1;
    const bins = binQty(row);
    if (variance.isZero() && bins.isZero()) continue;
    summary.differing += 1;
    const value = varianceValuePaise(variance, row.costPaise);
    if (value === null) continue;
    summary.valuePaise += value;
    // The damaged / expired ones set aside are their own loss; what is left is the real difference.
    const residual = residualVariance(row) ?? variance;
    const damaged = varianceValuePaise(parseCounted(row.damaged) ?? new Decimal(0), row.costPaise) ?? 0;
    const expired = varianceValuePaise(parseCounted(row.expired) ?? new Decimal(0), row.costPaise) ?? 0;
    if (damaged > 0) summary.lossByReason.damage = (summary.lossByReason.damage ?? 0) + damaged;
    if (expired > 0) summary.lossByReason.expired = (summary.lossByReason.expired ?? 0) + expired;
    const rest = varianceValuePaise(residual, row.costPaise) ?? 0;
    if (rest > 0) {
      summary.gainPaise += rest;
    } else if (rest < 0) {
      const reason = effectiveReason(residual, row.reason);
      summary.lossByReason[reason] = (summary.lossByReason[reason] ?? 0) - rest;
    }
  }
  return summary;
}

/** Damaged + expired set aside on a row (0 when none typed). */
export function binQty(row: Pick<CountRowState, "damaged" | "expired">): Decimal {
  return (parseCounted(row.damaged) ?? new Decimal(0)).plus(parseCounted(row.expired) ?? new Decimal(0));
}

/** The real difference once damaged and expired are set aside: counted + bins − stock. Null when nothing typed. */
export function residualVariance(row: Pick<CountRowState, "counted" | "stock" | "damaged" | "expired">): Decimal | null {
  const v = countVariance(row.counted, row.stock);
  return v === null ? null : v.plus(binQty(row));
}

/** What a row writes off at cost (shortage + damaged + expired), whole paise. Null without a price. */
export function rowLossPaise(row: CountRowState): number | null {
  if (row.costPaise === null || row.costPaise === undefined) return null;
  const residual = residualVariance(row);
  if (residual === null) return null;
  const lost = Decimal.max(residual.negated(), 0).plus(binQty(row));
  return lost.times(row.costPaise).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

/** A difference bigger than `percent` of the stock: the screen asks to count it again (D25: noodles −32 of 294). */
export function needsRecount(row: Pick<CountRowState, "counted" | "stock" | "damaged" | "expired">, percent: number): boolean {
  const residual = residualVariance(row);
  if (residual === null || residual.isZero()) return false;
  const stock = new Decimal(row.stock || 0);
  if (stock.lte(0)) return false;
  return residual.abs().times(100).gt(stock.times(percent));
}

/** Cartons + pieces → pieces: 5 boxes of 12 + 3 = 63. Null while a box is not a number. */
export function countFromPacks(packs: string, factor: number, pieces: string): string | null {
  const p = parseCounted(packs || "0");
  const q = parseCounted(pieces || "0");
  if (p === null || q === null || !(factor > 0)) return null;
  return p.times(factor).plus(q).toString();
}

/** Sealed sacks + what is on the scale less the sack: 150 + 26.150 − 0.150 = 176. Null while not numbers or below zero. */
export function countFromWeight(full: string, gross: string, tare: string): string | null {
  const f = parseCounted(full || "0");
  const g = parseCounted(gross || "0");
  const t = parseCounted(tare || "0");
  if (f === null || g === null || t === null) return null;
  const net = f.plus(g).minus(t);
  return net.isNegative() ? null : net.toDecimalPlaces(3).toString();
}

/** The lines to send: only rows with a valid count typed. */
export function countPayloadItems(rows: readonly CountRowState[]): Array<{
  product_id: string;
  counted: string;
  reason: CountReason;
  counted_at?: string;
  damaged?: string;
  expired?: string;
  detail?: Record<string, string | number>;
  first_counted?: string;
}> {
  return rows.flatMap((row) => {
    const counted = parseCounted(row.counted);
    if (counted === null) return [];
    const damaged = parseCounted(row.damaged);
    const expired = parseCounted(row.expired);
    const first = parseCounted(row.firstCounted);
    // The reason is for what is left after the damaged / expired ones are set aside.
    const residual = counted.minus(new Decimal(row.stock || 0)).plus(damaged ?? 0).plus(expired ?? 0);
    return [
      {
        product_id: row.productId,
        counted: counted.toString(),
        reason: effectiveReason(residual, row.reason),
        ...(row.countedAt ? { counted_at: row.countedAt } : {}),
        ...(damaged && damaged.gt(0) ? { damaged: damaged.toString() } : {}),
        ...(expired && expired.gt(0) ? { expired: expired.toString() } : {}),
        ...(row.detail && Object.keys(row.detail).length > 0 ? { detail: row.detail } : {}),
        ...(first !== null ? { first_counted: first.toString() } : {}),
      },
    ];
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
