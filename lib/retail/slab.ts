/**
 * Clothing and footwear GST slab (GST 2.0, from 22 Sep 2025): 5 % when the
 * value of one piece (after every discount and offer, before GST) is ₹2,500 or
 * less, 18 % above. Decided per piece on what is actually charged, so a bill
 * coupon can move a kurta from 18 % to 5 %.
 *
 * With a tax-inclusive tag there is a band with no consistent answer: between
 * ₹2,625 and ₹2,950 a piece, 5 % gives a value above ₹2,500 and 18 % gives one
 * below it. The shop charges 18 % there and the cashier is warned (with a
 * one-tap "make it ₹2,625" price that brings it to 5 %).
 *
 * Fabric (an unstitched saree, dress material) is not on the slab: it is an
 * ordinary 5 % item whatever its price.
 */
import { Decimal, roundPaise } from "@/lib/money";
import type { SlabNote } from "./types";

/** ₹2,500: the most one piece may be worth (before GST) for 5 %. */
export const SLAB_LIMIT_PAISE = 2_500_00;
export const SLAB_LOW_RATE = 5;
export const SLAB_HIGH_RATE = 18;
/** Highest tax-inclusive price per piece that is still 5 % (₹2,625). */
export const SLAB_LOW_CEILING_PAISE = 2_625_00;
/** Tax-inclusive price per piece above which it is surely 18 % (₹2,950). */
export const SLAB_HIGH_FLOOR_PAISE = 2_950_00;

/**
 * The rate for a slab line, from the amount actually charged for the line
 * (`netPaise`: after line, offer and bill discounts) and its quantity.
 */
export function slabRate(args: { netPaise: number; quantity: string | number; priceIncludesTax: boolean }): SlabNote {
  const qty = new Decimal(args.quantity);
  if (!qty.isFinite() || qty.lessThanOrEqualTo(0)) {
    return { rate: SLAB_LOW_RATE, pieceValuePaise: 0, deadZone: false };
  }
  const net = new Decimal(Math.max(args.netPaise, 0));
  const perPiece = net.dividedBy(qty);
  if (!args.priceIncludesTax) {
    const rate = perPiece.lessThanOrEqualTo(SLAB_LIMIT_PAISE) ? SLAB_LOW_RATE : SLAB_HIGH_RATE;
    return { rate, pieceValuePaise: roundPaise(perPiece), deadZone: false };
  }
  const valueAt = (rate: number) => roundPaise(perPiece.dividedBy(new Decimal(1).plus(new Decimal(rate).dividedBy(100))));
  if (perPiece.lessThanOrEqualTo(SLAB_LOW_CEILING_PAISE)) {
    return { rate: SLAB_LOW_RATE, pieceValuePaise: valueAt(SLAB_LOW_RATE), deadZone: false };
  }
  return {
    rate: SLAB_HIGH_RATE,
    pieceValuePaise: valueAt(SLAB_HIGH_RATE),
    deadZone: perPiece.lessThanOrEqualTo(SLAB_HIGH_FLOOR_PAISE),
  };
}

/** The most a slab line may be charged in total to stay at 5 % (₹2,625 a piece incl. GST, ₹2,500 without). */
export function slabLowCeiling(quantity: string | number, priceIncludesTax: boolean): number {
  const per = priceIncludesTax ? SLAB_LOW_CEILING_PAISE : SLAB_LIMIT_PAISE;
  return new Decimal(quantity).times(per).floor().toNumber();
}

/** "5% (₹2,416.52 a piece, up to ₹2,500)" style hint for the line. */
export function slabHint(note: SlabNote): string {
  const value = `₹${new Decimal(note.pieceValuePaise).dividedBy(100).toNumber().toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (note.deadZone) return `18% (price is between ₹2,625 and ₹2,950 a piece, where 5% cannot apply)`;
  return note.rate === SLAB_LOW_RATE
    ? `5% (${value} a piece, up to ₹2,500)`
    : `18% (${value} a piece, above ₹2,500)`;
}
