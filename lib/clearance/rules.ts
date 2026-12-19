import { percentOf } from "@/lib/gst";

/**
 * Timed clearance prices ("50 % off puffs and croissants after 8:30 pm").
 * Pure and safe in the browser: the till applies the rule when an item is
 * added, and the server uses the same maths to let that discount through the
 * cashier's discount limit (it is the owner's rule, not the cashier's choice).
 *
 * Rules come from clearance_rules with the categories already turned into
 * product ids (lib/clearance/server.ts), so the till needs no category data.
 */

export interface ClearanceRule {
  id: string;
  name: string;
  /** 0 < percent ≤ 90. */
  percentOff: number;
  /** India time of day, "HH:MM" or "HH:MM:SS". The rule runs from startsAt up to and including endsAt. */
  startsAt: string;
  endsAt: string;
  /** Every product the rule covers (listed items, items in listed categories, sizes of listed items). */
  productIds: string[];
}

export interface ClearanceMatch {
  ruleId: string;
  percent: number;
  label: string;
}

const IST_OFFSET_MINUTES = 5 * 60 + 30;

/** Minutes since midnight, India time. */
export function istMinutes(at: Date): number {
  const utc = at.getUTCHours() * 60 + at.getUTCMinutes();
  return (utc + IST_OFFSET_MINUTES) % (24 * 60);
}

/** "20:30" / "20:30:00" → 1230. Null when not a time. */
export function timeToMinutes(time: string): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(time.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

export function isRuleActive(rule: Pick<ClearanceRule, "startsAt" | "endsAt">, at: Date): boolean {
  const start = timeToMinutes(rule.startsAt);
  const end = timeToMinutes(rule.endsAt);
  if (start === null || end === null) return false;
  const now = istMinutes(at);
  return now >= start && now <= end;
}

export function clearanceLabel(percent: number): string {
  return `Clearance ${Number(percent.toFixed(2))}% off`;
}

/** The clearance for a product right now: the biggest active rule that covers it, else null. */
export function clearanceFor(rules: readonly ClearanceRule[] | undefined, productId: string, at: Date): ClearanceMatch | null {
  if (!rules || rules.length === 0) return null;
  let best: ClearanceRule | null = null;
  for (const rule of rules) {
    if (!rule.productIds.includes(productId) || !isRuleActive(rule, at)) continue;
    if (!best || rule.percentOff > best.percentOff) best = rule;
  }
  return best ? { ruleId: best.id, percent: best.percentOff, label: clearanceLabel(best.percentOff) } : null;
}

/**
 * The part of the bill's discounts that clearance rules account for: on each
 * covered line, the line discount up to the rule's percentage of the line.
 * The cashier's discount limit is checked on the rest.
 */
export function clearanceAllowancePaise(
  lines: ReadonlyArray<{ productId: string | null; grossPaise: number; lineDiscountPaise: number }>,
  rules: readonly ClearanceRule[] | undefined,
  at: Date,
): number {
  let allowed = 0;
  for (const line of lines) {
    if (!line.productId || line.lineDiscountPaise <= 0) continue;
    const match = clearanceFor(rules, line.productId, at);
    if (!match) continue;
    allowed += Math.min(line.lineDiscountPaise, percentOf(line.grossPaise, match.percent));
  }
  return allowed;
}

/** "8:30 pm" for a rule's time. */
export function formatTime(time: string): string {
  const minutes = timeToMinutes(time);
  if (minutes === null) return time;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const suffix = h >= 12 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}
