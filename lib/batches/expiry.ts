/**
 * Pure helpers for the near-expiry screen. Dates are YYYY-MM-DD (India time).
 * How much of a batch is left comes from batch_stock() (oldest batch sold first).
 */

export type ExpiryState = "expired" | "soon" | "later" | "none";

/** Days from today to the expiry date (negative once expired). */
export function daysLeft(expiry: string, today: string): number {
  return Math.round((Date.parse(`${expiry}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

/** A pack is expired the day after its best-before date. */
export function expiryState(expiry: string | null, today: string, windowDays: number): ExpiryState {
  if (!expiry) return "none";
  const left = daysLeft(expiry, today);
  if (left < 0) return "expired";
  return left <= windowDays ? "soon" : "later";
}

/** "Expired 1 day ago" / "Expires today" / "In 4 days". */
export function expiryLabel(expiry: string, today: string): string {
  const left = daysLeft(expiry, today);
  if (left < 0) return `Expired ${-left} ${left === -1 ? "day" : "days"} ago`;
  if (left === 0) return "Expires today";
  if (left === 1) return "Expires tomorrow";
  return `In ${left} days`;
}

export interface BatchLeft {
  batch_id: string;
  product_id: string;
  batch_no: string | null;
  expiry_date: string | null;
  mrp_paise: number | null;
  received_on: string;
  remaining_qty: string;
}

/**
 * Which batch of each product to sell first: the one with stock left that
 * expires first (no date counts as last), then the one received first. With
 * `today`, an expired batch is never the one to sell (D09: it goes back or is
 * written off).
 */
export function sellFirst(batches: readonly BatchLeft[], today?: string): Map<string, string> {
  const best = new Map<string, BatchLeft>();
  for (const b of batches) {
    if (Number(b.remaining_qty) <= 0) continue;
    if (today && b.expiry_date && daysLeft(b.expiry_date, today) < 0) continue;
    const current = best.get(b.product_id);
    if (!current || compareForSale(b, current) < 0) best.set(b.product_id, b);
  }
  return new Map([...best.entries()].map(([productId, b]) => [productId, b.batch_id]));
}

function compareForSale(a: BatchLeft, b: BatchLeft): number {
  const ea = a.expiry_date ?? "9999-12-31";
  const eb = b.expiry_date ?? "9999-12-31";
  return ea.localeCompare(eb) || a.received_on.localeCompare(b.received_on) || a.batch_id.localeCompare(b.batch_id);
}

/** Products that have stock in batches with different MRPs (C03: ₹135 and ₹140 on the shelf). */
export function mixedMrpProducts(batches: readonly BatchLeft[]): Set<string> {
  const mrps = new Map<string, Set<number>>();
  for (const b of batches) {
    if (Number(b.remaining_qty) <= 0 || b.mrp_paise === null) continue;
    const set = mrps.get(b.product_id) ?? new Set<number>();
    set.add(Number(b.mrp_paise));
    mrps.set(b.product_id, set);
  }
  return new Set([...mrps.entries()].filter(([, set]) => set.size > 1).map(([id]) => id));
}

/** Batches with less than this many days left are "short expiry" when bought (most chemists refuse under 6 months). */
export const SHORT_EXPIRY_DAYS = 182;

/**
 * Warning for a batch on a purchase bill (D27): already expired, or under six
 * months left. Null when the date is fine or not a full date.
 */
export function purchaseExpiryWarning(expiry: string | null | undefined, today: string): string | null {
  if (!expiry || !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return null;
  const left = daysLeft(expiry, today);
  if (left < 0) return "Already expired. Send it back; do not add it to stock.";
  if (left < SHORT_EXPIRY_DAYS) return `Short expiry: only ${left} ${left === 1 ? "day" : "days"} left (under 6 months).`;
  return null;
}
