/**
 * A marketplace order (Amazon, Flipkart, ONDC) billed on the shop's billing
 * screen. Pure helpers, unit tested; the database stamps the bill with the
 * channel and refuses the same order number twice (20261221080100).
 *
 *   - The bill carries meta {channel_id, channel_order_ref}.
 *   - The goods go where the order says: a delivery to another state makes the
 *     bill IGST by itself (the cart's delivery state), never a manual tax choice.
 *   - It is paid "on the marketplace" (payment mode 'channel'): the marketplace
 *     owes it until its payout, so it is not money received at the counter.
 *   - The last piece sold at the counter and then ordered online is oversold:
 *     the order is better cancelled on the marketplace, with the reason kept.
 */
import { exceedsStock } from "@/lib/pos/cart";
import type { CartLine, PaymentEntry } from "@/lib/pos/types";

export interface ChannelOrder {
  channelId: string;
  channelName: string;
  /** The marketplace's order number as typed ("405-1234567-1234567"). */
  ref: string;
  /** Where the goods are delivered (state code). Null: handed over at the shop's own state. */
  shipToState: string | null;
}

/** "#405 123" → "405123"; null when nothing usable is left. */
export function normaliseChannelRef(value: string | null | undefined): string | null {
  const v = (value ?? "").replace(/\s/g, "").replace(/^#+/, "");
  return v && /^[A-Za-z0-9#/_-]{1,40}$/.test(v) ? v : null;
}

/** What the sale payload's meta says about the order (read by the database trigger). */
export function channelOrderMeta(order: ChannelOrder): { channel_id: string; channel_order_ref: string } {
  return { channel_id: order.channelId, channel_order_ref: normaliseChannelRef(order.ref) ?? order.ref };
}

/** The bill's one payment: the whole amount, owed by the marketplace. */
export function channelPayment(order: ChannelOrder, totalPaise: number): PaymentEntry {
  return { mode: "channel", amountPaise: totalPaise, reference: `${order.channelName} order ${order.ref}`.slice(0, 100) };
}

/**
 * The cart's delivery state for this order: another state's code makes the bill
 * IGST; the shop's own state (or none) leaves it CGST + SGST.
 */
export function deliveryStateFor(order: ChannelOrder | null, sellerStateCode: string): string | null {
  if (!order?.shipToState || order.shipToState === sellerStateCode) return null;
  return order.shipToState;
}

/** Lines of the order that the shop no longer has: the order is oversold (sold at the counter meanwhile). */
export function oversoldLines(lines: readonly CartLine[]): CartLine[] {
  return lines.filter((l) => l.productId && exceedsStock(l));
}

/** The order's items, for the cancellation record. */
export function cancelledItems(lines: readonly CartLine[]): Array<{ product_id: string | null; name: string; quantity: number }> {
  return lines.map((l) => ({ product_id: l.productId, name: l.name.slice(0, 120), quantity: Number(l.quantity) || 1 }));
}
