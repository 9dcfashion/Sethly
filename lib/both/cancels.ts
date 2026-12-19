/**
 * Cancelled dishes on the kitchen screen: a dish the kitchen already had and
 * that was cancelled (or cut down, "1 of 2 cappuccinos") stays on its ticket,
 * struck through with the reason, until the kitchen taps "Seen". Pure
 * functions, unit tested (cancels.test.ts).
 */
import { formatQty } from "@/lib/money";
import { itemDisplayName } from "@/lib/restaurant/labels";
import type { OrderChannel, OrderStatus, OrderType } from "@/lib/restaurant/types";
import type { KdsCancelledItem, KdsTicket } from "@/lib/kitchen/tickets";

/** One cancelled dish as the loader reads it, with its KOT and order. */
export interface CancelRow {
  item: KdsCancelledItem;
  kot: { id: string; kot_no: number; created_at: string };
  order: {
    id: string;
    order_no: number;
    order_type: OrderType;
    channel: OrderChannel;
    status: OrderStatus;
    table_name: string | null;
    customer_name: string | null;
    note: string | null;
  };
}

const ORDER_CANCELLED = /^Order (cancelled|rejected):\s*/;

/** The reason staff gave, without the "Order cancelled:" prefix the database adds when the whole order goes. */
export function cancelReason(voidReason: string | null | undefined): { reason: string | null; wholeOrder: boolean } {
  const text = voidReason?.trim() ?? "";
  if (!text) return { reason: null, wholeOrder: false };
  const wholeOrder = ORDER_CANCELLED.test(text);
  return { reason: text.replace(ORDER_CANCELLED, "").trim() || null, wholeOrder };
}

/** "Cappuccino ×1 CANCELLED (guest changed mind)": how a cancellation reads for the kitchen. */
export function cancelLine(item: Pick<KdsCancelledItem, "name" | "variant_label" | "quantity" | "reason">): string {
  const reason = item.reason ? ` (${item.reason})` : "";
  return `${itemDisplayName(item)} ×${formatQty(item.quantity)} CANCELLED${reason}`;
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Put cancelled dishes on their tickets. A ticket whose other dishes all went
 * out (or that only had the cancelled dish) comes back with just the cancelled
 * lines, so the cancellation never vanishes from the kitchen.
 */
export function mergeCancels<T extends KdsTicket>(tickets: readonly T[], rows: readonly CancelRow[], now: number): KdsTicket[] {
  const out: KdsTicket[] = tickets.map((t) => ({ ...t, cancelled: [...(t.cancelled ?? [])] }));
  const byKot = new Map(out.map((t) => [t.kot_id, t]));
  for (const row of rows) {
    let ticket = byKot.get(row.kot.id);
    if (!ticket) {
      ticket = {
        kot_id: row.kot.id,
        kot_no: row.kot.kot_no,
        order_id: row.order.id,
        order_no: row.order.order_no,
        order_type: row.order.order_type,
        channel: row.order.channel,
        table_name: row.order.table_name,
        customer_name: row.order.customer_name,
        order_note: row.order.note,
        created_at: row.kot.created_at,
        age_minutes: Math.max(0, Math.floor((now - Date.parse(row.kot.created_at)) / 60_000)),
        items: [],
        all_ready: false,
        cancelled: [],
      };
      byKot.set(row.kot.id, ticket);
      out.push(ticket);
    }
    if (row.order.status === "cancelled") ticket.order_cancelled = true;
    if (!ticket.cancelled!.some((c) => c.id === row.item.id)) ticket.cancelled!.push(row.item);
  }
  return out.sort((a, b) => compareText(a.created_at, b.created_at) || a.kot_no - b.kot_no);
}
