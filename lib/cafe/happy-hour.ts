/**
 * Happy hour: "25 % off starters 4–7 pm, Mon–Fri", priced by the time the KOT
 * goes to the kitchen and locked on the line (the database does the pricing:
 * price_order_item_by_kot_time in 20261221050000_cafe_wave2.sql). These pure
 * helpers mirror its rules for the screens: whether a happy hour is on now,
 * the price it gives, and how a window reads. Unit tested (happy-hour.test.ts).
 */

/** ISO days: 1 = Monday … 7 = Sunday. */
export const WEEK_DAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export const DAY_SHORT: Record<number, string> = { 1: "Mon", 2: "Tue", 3: "Wed", 4: "Thu", 5: "Fri", 6: "Sat", 7: "Sun" };

export interface HappyHourRule {
  id: string;
  name: string;
  outlet_id: string | null;
  percent_off: number;
  /** "16:00" or "16:00:00", India time. An end before the start runs past midnight. */
  starts_at: string;
  ends_at: string;
  days: number[];
  product_ids: string[];
  category_ids: string[];
  is_active: boolean;
}

const IST_OFFSET_MS = 330 * 60_000;

/** Minutes since midnight of "HH:MM[:SS]", or null when unreadable. */
export function timeToMinutes(value: string | null | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec((value ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** India-time minutes since midnight and ISO weekday of a moment (ms). */
export function istClock(at: number): { minutes: number; day: number } {
  const ist = new Date(at + IST_OFFSET_MS);
  const day = ist.getUTCDay() === 0 ? 7 : ist.getUTCDay();
  return { minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(), day };
}

/**
 * Whether the happy hour is on at `at` (ms). A window past midnight belongs to the
 * day it started: "Fri 22:00–01:00" is on at 00:30 on Saturday. Same as price_rule_active.
 */
export function ruleActiveAt(rule: Pick<HappyHourRule, "starts_at" | "ends_at" | "days" | "is_active">, at: number): boolean {
  if (!rule.is_active) return false;
  const start = timeToMinutes(rule.starts_at);
  const end = timeToMinutes(rule.ends_at);
  if (start === null || end === null || start === end) return false;
  const { minutes, day } = istClock(at);
  const prevDay = day === 1 ? 7 : day - 1;
  if (end > start) return minutes >= start && minutes < end && rule.days.includes(day);
  return (minutes >= start && rule.days.includes(day)) || (minutes < end && rule.days.includes(prevDay));
}

/** The happy-hour price of a menu price, rounded to the paisa (as the database rounds). */
export function happyHourPrice(listPaise: number, percentOff: number): number {
  return Math.round((listPaise * (100 - percentOff)) / 100);
}

export interface RuleTarget {
  id: string;
  variant_of?: string | null;
  category_id?: string | null;
  /** The main dish's category, for a size. */
  parent_category_id?: string | null;
}

/** The happy hour that prices a dish at `at`: the biggest one that covers it, or null. */
export function ruleFor<R extends HappyHourRule>(rules: readonly R[], dish: RuleTarget, at: number, outletId?: string | null): R | null {
  let best: R | null = null;
  for (const rule of rules) {
    if (rule.outlet_id && outletId && rule.outlet_id !== outletId) continue;
    const covers =
      rule.product_ids.includes(dish.id) ||
      (!!dish.variant_of && rule.product_ids.includes(dish.variant_of)) ||
      (!!dish.category_id && rule.category_ids.includes(dish.category_id)) ||
      (!!dish.parent_category_id && rule.category_ids.includes(dish.parent_category_id));
    if (!covers || !ruleActiveAt(rule, at)) continue;
    if (!best || rule.percent_off > best.percent_off) best = rule;
  }
  return best;
}

/** "4 pm", "4:30 pm", "12 noon", "12 midnight". */
export function clockLabel(value: string): string {
  const minutes = timeToMinutes(value);
  if (minutes === null) return value;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (m === 0 && h === 12) return "12 noon";
  if (m === 0 && h === 0) return "12 midnight";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "am" : "pm"}`;
}

/** "Every day", "Mon–Fri", "Sat, Sun", "Mon, Wed, Fri". */
export function daysLabel(days: readonly number[]): string {
  const set = [...new Set(days)].filter((d) => d >= 1 && d <= 7).sort((a, b) => a - b);
  if (set.length === 7) return "Every day";
  if (set.length === 0) return "No days";
  const runs: number[][] = [];
  for (const d of set) {
    const last = runs[runs.length - 1];
    if (last && d === last[last.length - 1] + 1) last.push(d);
    else runs.push([d]);
  }
  return runs.map((r) => (r.length >= 3 ? `${DAY_SHORT[r[0]]}–${DAY_SHORT[r[r.length - 1]]}` : r.map((d) => DAY_SHORT[d]).join(", "))).join(", ");
}

/** "25 % off · 4 pm – 7 pm · Mon–Fri". */
export function ruleSummary(rule: Pick<HappyHourRule, "percent_off" | "starts_at" | "ends_at" | "days">): string {
  return `${Number(rule.percent_off)}% off · ${clockLabel(rule.starts_at)} – ${clockLabel(rule.ends_at)} · ${daysLabel(rule.days)}`;
}

/** "Happy hour −25%" on an order line whose price a happy hour set (null when none). */
export function lineOfferLabel(line: { list_price_paise?: number | null; unit_price_paise: number }): string | null {
  const list = Number(line.list_price_paise ?? 0);
  if (!list || list <= line.unit_price_paise) return null;
  const pct = Math.round(((list - line.unit_price_paise) * 100) / list);
  return `Happy hour −${pct}%`;
}
