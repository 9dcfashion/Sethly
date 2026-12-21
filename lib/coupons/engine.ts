/**
 * Coupon codes (wave 3, D01 "LOYAL50"). Pure: the till (POS and the table settle
 * screen), the server re-check in lib/sales/post.ts and the unit tests all use it.
 *
 * A coupon is a bill discount the shop lists in advance: ₹ or % off (with an optional
 * cap), from a minimum bill. It is spread over the bill's lines in proportion to their
 * value after offers (the last paisa to the line with the biggest remainder, so the
 * parts add up exactly), and each line's GST is worked out on what is left: the
 * customer pays GST on the discounted value, and a later return credits exactly what
 * was charged. Being the shop's own listed offer, it does not count against the
 * cashier's discount limit.
 */
import { Decimal, allocateProportionally, formatINR, roundPaise } from "@/lib/money";

export type CouponKind = "amount" | "percent";
/** Where a coupon may be used: shop counter bills, café table / order bills, or both. */
export type CouponWhere = "any" | "shop" | "cafe";

/** What the till needs to work a coupon out (a row of `public.coupons`). */
export interface CouponTerms {
  id: string;
  code: string;
  kind: CouponKind;
  /** amount: paise off. */
  amountPaise: number | null;
  /** percent: % off. */
  percent: number | null;
  /** percent: never more than this off one bill. */
  maxDiscountPaise: number | null;
  /** The bill (after offers, before the coupon) must reach this. 0 = any bill. */
  minBillPaise: number;
}

/** Capitals and digits, 3 to 24 characters ("LOYAL50", "DIWALI-24"). */
export const COUPON_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,23}$/;

/** What staff type or a scanner reads, as stored: capitals, no spaces. */
export function normaliseCouponCode(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, "").toUpperCase();
}

export function isCouponCode(raw: string | null | undefined): boolean {
  return COUPON_CODE_PATTERN.test(normaliseCouponCode(raw));
}

export type CouponAmount =
  | { ok: true; paise: number }
  | { ok: false; reason: "below_min"; shortPaise: number }
  | { ok: false; reason: "empty" };

/** The amount off a bill worth `basePaise` (after offers, before the coupon). Never more than the bill. */
export function couponAmount(terms: CouponTerms, basePaise: number): CouponAmount {
  const base = Math.max(Math.floor(basePaise), 0);
  if (base <= 0) return { ok: false, reason: "empty" };
  const min = Math.max(terms.minBillPaise ?? 0, 0);
  if (base < min) return { ok: false, reason: "below_min", shortPaise: min - base };
  let paise: number;
  if (terms.kind === "amount") {
    paise = Math.max(Math.floor(terms.amountPaise ?? 0), 0);
  } else {
    paise = roundPaise(new Decimal(base).times(terms.percent ?? 0).dividedBy(100));
    if (terms.maxDiscountPaise && terms.maxDiscountPaise > 0) paise = Math.min(paise, terms.maxDiscountPaise);
  }
  paise = Math.min(paise, base);
  return paise > 0 ? { ok: true, paise } : { ok: false, reason: "empty" };
}

export type CouponSpread =
  | { ok: true; paise: number; shares: number[] }
  | { ok: false; reason: "below_min" | "empty"; shortPaise: number; shares: number[] };

/**
 * The coupon spread over lines worth `weights` (each line's value after offers and any
 * line discount; 0 for a line the coupon does not cover, such as a free dish).
 */
export function spreadCoupon(terms: CouponTerms, weights: readonly number[]): CouponSpread {
  const clean = weights.map((w) => (Number.isFinite(w) && w > 0 ? Math.floor(w) : 0));
  const base = clean.reduce((a, b) => a + b, 0);
  const amount = couponAmount(terms, base);
  if (!amount.ok) {
    return { ok: false, reason: amount.reason, shortPaise: amount.reason === "below_min" ? amount.shortPaise : 0, shares: clean.map(() => 0) };
  }
  return { ok: true, paise: amount.paise, shares: allocateProportionally(amount.paise, clean) };
}

/** "₹50 off bills of ₹500 or more" / "10% off, up to ₹100" (plain words for staff and the list). */
export function describeCoupon(terms: Pick<CouponTerms, "kind" | "amountPaise" | "percent" | "maxDiscountPaise" | "minBillPaise">): string {
  const off =
    terms.kind === "amount"
      ? `${rupees(terms.amountPaise ?? 0)} off`
      : `${Number(terms.percent ?? 0)}% off${terms.maxDiscountPaise ? `, up to ${rupees(terms.maxDiscountPaise)}` : ""}`;
  return terms.minBillPaise > 0 ? `${off} bills of ${rupees(terms.minBillPaise)} or more` : `${off} any bill`;
}

/** Why a coupon gives nothing on this bill, in words the cashier can read out. */
export function couponShortMessage(terms: Pick<CouponTerms, "code" | "minBillPaise">, spread: CouponSpread): string | null {
  if (spread.ok) return null;
  if (spread.reason === "below_min") {
    return `Add ${formatINR(spread.shortPaise)} more to use ${terms.code} (bills of ${formatINR(terms.minBillPaise)} or more).`;
  }
  return `${terms.code} gives nothing on this bill.`;
}

function rupees(paise: number): string {
  return `₹${new Decimal(paise).dividedBy(100).toNumber().toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

// ── Server re-check ─────────────────────────────────────────────────────────

/** One posted line as the re-check sees it. */
export interface CouponCheckLine {
  /** Quantity × unit price (the exact one when it has fractions of a paisa), whole paise. */
  grossPaise: number;
  /** The line's own discount as posted (offers + the cashier's line discount + the coupon share). */
  discountPaise: number;
  /** The coupon share the till put on this line (items[i].meta.coupon_paise); null = not covered. */
  couponPaise: number | null;
  /** A product line must be covered; only open lines (service charge, packing) may be left out. */
  isProduct: boolean;
}

export type CouponCheck = { ok: true; totalPaise: number; shares: number[] } | { ok: false; problem: string };

/**
 * The server's check of the coupon shares a till posted: the same terms, spread over the
 * same lines (every product line, plus any open line the till covered), must give exactly
 * these shares. The base is each covered line's value before its coupon share.
 */
export function checkCouponShares(terms: CouponTerms, lines: readonly CouponCheckLine[]): CouponCheck {
  const redo = `The amount off for coupon ${terms.code} does not match the bill. Remove the coupon and apply it again.`;
  for (const l of lines) {
    if (l.couponPaise === null) {
      if (l.isProduct && l.grossPaise > 0) return { ok: false, problem: redo };
      continue;
    }
    if (!Number.isInteger(l.couponPaise) || l.couponPaise < 0 || l.couponPaise > l.discountPaise) return { ok: false, problem: redo };
  }
  const weights = lines.map((l) => (l.couponPaise === null ? 0 : Math.max(l.grossPaise - (l.discountPaise - l.couponPaise), 0)));
  const spread = spreadCoupon(terms, weights);
  if (!spread.ok) {
    const short = couponShortMessage(terms, spread);
    return { ok: false, problem: short ?? redo };
  }
  const claimed = lines.map((l) => l.couponPaise ?? 0);
  if (claimed.some((c, i) => c !== spread.shares[i])) return { ok: false, problem: redo };
  return { ok: true, totalPaise: spread.paise, shares: spread.shares };
}
