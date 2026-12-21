/**
 * The retail step of the cart: runs before every total (lib/pos/cart computeCart
 * and buildSaleInput call it, and the POS screen shows its result).
 *
 *  1. Full boxes first (15 pieces → 1 box + 3 pieces) and stock shared across
 *     the lines of one product.
 *  2. Offers, applied automatically and re-checked on every change: each
 *     line's `offerDiscountPaise` is its share (part of its discount).
 *  3. The clothing/footwear slab: each slab line's GST rate decided on what is
 *     charged per piece after offers, line and bill discounts.
 *
 * Pure and idempotent: running it on its own result changes nothing. The
 * server re-check (lib/retail/verify.ts) runs the same functions.
 */
import { lineGross, percentOf } from "@/lib/gst/engine";
import { istDateString } from "@/lib/dates";
import { allocateProportionally } from "@/lib/money";
import { spreadCoupon } from "@/lib/coupons/engine";
import type { CartLine, CartState, Discount, PosContext } from "@/lib/pos/types";
import { evaluateOffers } from "./offers";
import { slabLowCeiling, slabRate } from "./slab";
import type { OfferLine, SlabNote } from "./types";
import { fillPacks, isPackLine, shareStock } from "./units";

/** Same rule as lib/pos/cart resolveDiscount (kept here so the two modules do not import each other). */
function resolve(discount: Discount, basePaise: number): number {
  const paise = discount.kind === "amount" ? discount.paise : percentOf(Math.max(basePaise, 0), discount.percent);
  return Math.min(Math.max(paise, 0), Math.max(basePaise, 0));
}

export function toOfferLine(line: CartLine): OfferLine {
  return {
    key: line.key,
    productId: line.productId,
    categoryId: line.categoryId ?? null,
    styleId: line.styleId ?? null,
    isPack: isPackLine(line),
    quantity: line.quantity,
    unitPricePaise: line.unitPricePaise,
  };
}

const sameNames = (a: string[] | undefined, b: string[]) => (a ?? []).length === b.length && b.every((n, i) => a?.[i] === n);
const sameSlab = (a: SlabNote | null | undefined, b: SlabNote | null) =>
  (a ?? null) === b || (!!a && !!b && a.rate === b.rate && a.pieceValuePaise === b.pieceValuePaise && a.deadZone === b.deadZone);

/**
 * Per-line slab rates from the line amounts after every discount. `lines` must
 * already carry their offer discounts. Shared with the server re-check.
 */
/** What each line is charged after offers, its own discount and its share of the bill discount. */
function chargedNets(
  lines: Array<Pick<CartLine, "quantity" | "unitPricePaise" | "discount" | "offerDiscountPaise">>,
  billDiscount: Discount,
): number[] {
  const gross = lines.map((l) => lineGross(l.quantity, l.unitPricePaise));
  const netBefore = lines.map((l, i) => {
    const offer = Math.min(l.offerDiscountPaise ?? 0, gross[i]);
    return gross[i] - offer - resolve(l.discount, gross[i] - offer);
  });
  const bill = resolve(billDiscount, netBefore.reduce((a, b) => a + b, 0));
  const shares = allocateProportionally(bill, netBefore);
  return netBefore.map((n, i) => n - shares[i]);
}

/**
 * The cashier discount (an amount on the line) that brings a slab line down to
 * ₹2,625 a piece incl. GST (5 %). Iterates because a smaller line takes a
 * smaller share of a bill discount. Null when it cannot be done.
 */
export function slabFixDiscount(lines: CartLine[], billDiscount: Discount, index: number): number | null {
  const line = lines[index];
  const gross = lineGross(line.quantity, line.unitPricePaise);
  const offer = Math.min(line.offerDiscountPaise ?? 0, gross);
  const ceiling = slabLowCeiling(line.quantity, line.priceIncludesTax);
  let amount = resolve(line.discount, gross - offer);
  for (let round = 0; round < 8; round++) {
    const trial = lines.map((l, i) => (i === index ? { ...l, discount: { kind: "amount" as const, paise: amount } } : l));
    const over = chargedNets(trial, billDiscount)[index] - ceiling;
    if (over <= 0) return amount;
    amount += over;
    if (amount > gross - offer) return null;
  }
  return null;
}

export function slabNotes(
  lines: Array<Pick<CartLine, "quantity" | "unitPricePaise" | "discount" | "offerDiscountPaise" | "priceIncludesTax" | "gstSlab">>,
  billDiscount: Discount,
): Array<SlabNote | null> {
  const nets = chargedNets(lines, billDiscount);
  return lines.map((l, i) =>
    l.gstSlab ? slabRate({ netPaise: nets[i], quantity: l.quantity, priceIncludesTax: l.priceIncludesTax }) : null,
  );
}

/** Lines with their own discount and the coupon's share as one amount (lib/pos/cart computeCart spreads it the same way). */
function withCouponDiscounts(lines: CartLine[], coupon: NonNullable<CartState["coupon"]>): CartLine[] {
  const own = lines.map((l) => {
    const gross = lineGross(l.quantity, l.unitPricePaise);
    const offer = Math.min(Math.max(l.offerDiscountPaise ?? 0, 0), gross);
    return offer + resolve(l.discount, gross - offer);
  });
  const spread = spreadCoupon(coupon, lines.map((l, i) => lineGross(l.quantity, l.unitPricePaise) - own[i]));
  if (!spread.ok) return lines;
  return lines.map((l, i) => ({ ...l, offerDiscountPaise: 0, discount: { kind: "amount" as const, paise: own[i] + spread.shares[i] } }));
}

export function applyRetailPricing(cart: CartState, ctx: PosContext): CartState {
  let lines = shareStock(fillPacks(cart.lines));

  // ── Offers ────────────────────────────────────────────────────────────────
  const offers = ctx.retail?.offers ?? [];
  const result =
    offers.length > 0 && lines.length > 0
      ? evaluateOffers(lines.map(toOfferLine), offers, { today: ctx.retail?.today ?? istDateString(), outletId: ctx.outletId })
      : null;
  lines = lines.map((l) => {
    const offerDiscountPaise = result?.perLine[l.key] ?? 0;
    const offerNames = result ? [...new Set(result.applications.filter((a) => a.lineKey === l.key).map((a) => a.name))] : [];
    return (l.offerDiscountPaise ?? 0) === offerDiscountPaise && sameNames(l.offerNames, offerNames)
      ? l
      : { ...l, offerDiscountPaise, offerNames };
  });

  // ── Clothing / footwear slab ──────────────────────────────────────────────
  if (lines.some((l) => l.gstSlab || l.slab)) {
    const chargeTax = ctx.gstScheme === "regular";
    // Wave 3: a coupon is part of what each piece is charged (as the server re-checks it: the
    // line's whole discount as one amount), so it can bring a piece under ₹2,500 too.
    const notes = slabNotes(cart.coupon ? withCouponDiscounts(lines, cart.coupon) : lines, cart.billDiscount);
    lines = lines.map((l, i) => {
      const note = chargeTax ? notes[i] : null;
      const gstRate = note ? note.rate : (l.baseGstRate ?? l.gstRate);
      return sameSlab(l.slab, note) && l.gstRate === gstRate ? l : { ...l, slab: note, gstRate };
    });
    // In the ₹2,625–₹2,950 band: the one-tap price that makes it 5 %.
    const priced = lines;
    lines = priced.map((l, i) => {
      const fix = l.slab?.deadZone ? slabFixDiscount(priced, cart.billDiscount, i) : null;
      return (l.slabFixPaise ?? null) === fix ? l : { ...l, slabFixPaise: fix };
    });
  }

  return {
    ...cart,
    lines,
    offerApplications: result?.applications ?? [],
    offerHints: result?.hints ?? [],
  };
}
