import { formatINR } from "@/lib/money";
import { computeCart } from "./cart";
import type { CartState, Discount, PosContext } from "./types";

/**
 * Round figure: the cashier brings a shop bill down to a round total ("₹1,247? Make it ₹1,240").
 * The difference becomes the bill discount, in rupees, so it is spread over the items before tax
 * and GST is worked out again: the bill stays a correct tax invoice and the server re-checks it
 * like any other discount (the cashier's limit, a manager's approval). Item discounts, offers and
 * a coupon stay as they are; only the bill discount is replaced.
 */

/** The steps the quick buttons round down to, in paise: ₹10, ₹50, ₹100, ₹500 and ₹1,000. */
const STEPS_PAISE = [10, 50, 100, 500, 1000].map((rupees) => rupees * 100);
/** A quick button never takes more than this share off the total; a bigger cut is typed in. */
const MAX_CUT_PERCENT = 15;
/** How far either side of the search result to look for an exact hit (tax rounding is not monotonic). */
const WINDOW_PAISE = 8;

/** ₹1,240.00 → "₹1,240": round figures are shown without the paise. */
export function formatRoundFigure(paise: number): string {
  return formatINR(paise).replace(/\.00$/, "");
}

/**
 * Round totals just below `totalPaise` for the quick buttons, highest first and at most `max`:
 * ₹1,247 → ₹1,240, ₹1,200. None at or above the total, none at ₹0, none more than 15% off.
 */
export function roundFigureTargets(totalPaise: number, max = 3): number[] {
  if (!Number.isInteger(totalPaise) || totalPaise <= 0) return [];
  const targets = new Set<number>();
  for (const step of STEPS_PAISE) {
    const target = Math.floor(totalPaise / step) * step;
    if (target > 0 && target < totalPaise && target * 100 >= totalPaise * (100 - MAX_CUT_PERCENT)) targets.add(target);
  }
  return [...targets].sort((a, b) => b - a).slice(0, max);
}

export type RoundFigureResult =
  | {
      ok: true;
      /** The bill discount to set (replaces the one on the cart). Zero paise when no discount is needed. */
      discount: Discount;
      discountPaise: number;
      /** The bill total with that discount: the round figure asked for. */
      totalPaise: number;
      /** The round-off left on the bill (0 unless GST rounding needed it). */
      roundOffPaise: number;
    }
  | { ok: false; error: string };

const fail = (error: string): RoundFigureResult => ({ ok: false, error });

/**
 * The bill discount (₹) that makes this cart's total exactly `targetPaise`. It is looked for, not
 * worked out backwards, because tax on prices without GST is rounded line by line: the same engine
 * the bill and the server use is run for each try, so the total it finds is the total that posts.
 * It prefers a discount that needs no round-off (₹7.00 off, not ₹6.51 off and −₹0.49 round off).
 */
export function discountForTotal(cart: CartState, ctx: PosContext, targetPaise: number): RoundFigureResult {
  if (cart.lines.length === 0) return fail("Add an item first");
  if (!Number.isInteger(targetPaise) || targetPaise <= 0) return fail("Enter the new total");
  if (ctx.roundOff && targetPaise % 100 !== 0) return fail("Bills are rounded to the rupee here: enter a whole rupee amount");

  const at = (paise: number) => {
    const t = computeCart({ ...cart, billDiscount: { kind: "amount", paise } }, ctx).totals;
    return { paise, total: t.totalPaise, beforeRoundOff: t.totalPaise - t.roundOffPaise, roundOff: t.roundOffPaise };
  };
  const none = computeCart({ ...cart, billDiscount: { kind: "amount", paise: 0 } }, ctx).totals;
  if (targetPaise > none.totalPaise) {
    return fail(`The bill is ${formatINR(none.totalPaise)} before a bill discount. A round figure can only bring it down.`);
  }
  // The most a bill discount can be: what is left after item discounts, offers and a coupon.
  const maxPaise = none.subtotalPaise - none.discountPaise;

  // Smallest discount whose total before round-off is at or below the target.
  let lo = 0;
  let hi = maxPaise;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (at(mid).beforeRoundOff <= targetPaise) hi = mid;
    else lo = mid + 1;
  }

  const tries = [];
  for (let p = Math.max(0, lo - WINDOW_PAISE); p <= Math.min(maxPaise, lo + WINDOW_PAISE); p++) tries.push(at(p));
  const exact = tries.find((t) => t.beforeRoundOff === targetPaise);
  const rounded = tries
    .filter((t) => t.total === targetPaise)
    .sort((a, b) => Math.abs(a.roundOff) - Math.abs(b.roundOff) || a.paise - b.paise)[0];
  const hit = exact ?? rounded;
  if (!hit) {
    const nearest = tries.filter((t) => t.total <= targetPaise).sort((a, b) => b.total - a.total)[0];
    return fail(
      `GST rounding cannot make this bill exactly ${formatINR(targetPaise)}${nearest ? `. The nearest is ${formatINR(nearest.total)}` : ""}.`,
    );
  }
  return {
    ok: true,
    discount: { kind: "amount", paise: hit.paise },
    discountPaise: hit.paise,
    totalPaise: hit.total,
    roundOffPaise: hit.roundOff,
  };
}
