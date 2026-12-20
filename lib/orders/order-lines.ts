import type { GstScheme } from "@/lib/gst";
import { computeOrderBill, orderBillOptions, type BillItem, type OrderBill } from "@/lib/restaurant/bill";
import { MAX_BILL_NO, type ItemModifier, type ItemStatus, type KotRow, type OrderItemRow, type OrderRow, type OrderStatus } from "@/lib/restaurant/types";

/**
 * Pure helpers for the order panel: which lines can still be changed, how sent
 * lines group by KOT, the running total, and which unsent line a repeated tap
 * should add to.
 */

/** Items voided because the whole order was cancelled or rejected (not counted as single-item voids). */
export function isOrderLevelVoid(item: Pick<OrderItemRow, "status" | "void_reason">): boolean {
  return item.status === "void" && /^Order (cancelled|rejected):/.test(item.void_reason ?? "");
}

/** Lines not in the kitchen yet: changeable with the stepper, note and remove. */
export function isUnsent(item: Pick<OrderItemRow, "status">): boolean {
  return item.status === "new" || item.status === "pending";
}

export interface KotGroup {
  /** Null for sent items whose KOT is gone. */
  kot: KotRow | null;
  items: OrderItemRow[];
}

export interface GroupedItems {
  /** Not sent yet (new, or pending on an order waiting to be accepted). */
  unsent: OrderItemRow[];
  /** Sent lines (void ones included, shown struck through) by KOT, oldest KOT first. */
  kots: KotGroup[];
  /** Lines cancelled with the whole order before they reached the kitchen. */
  dropped: OrderItemRow[];
  /** Lines voided one by one after the KOT (not by cancelling the whole order). */
  voidCount: number;
  /** Shelf goods taken at the counter (never on a KOT), not cancelled. */
  shelf: OrderItemRow[];
}

/** Group an order's items for the panel. `kots` comes oldest first from loadOrder. */
export function groupOrderItems(items: readonly OrderItemRow[], kots: readonly KotRow[]): GroupedItems {
  const unsent: OrderItemRow[] = [];
  const byKot = new Map<string, OrderItemRow[]>();
  const orphans: OrderItemRow[] = [];
  const dropped: OrderItemRow[] = [];
  const shelf: OrderItemRow[] = [];
  let voidCount = 0;
  const known = new Set(kots.map((k) => k.id));

  for (const item of items) {
    if (item.is_shelf) {
      if (item.status !== "void") shelf.push(item);
      continue;
    }
    if (isUnsent(item)) {
      unsent.push(item);
      continue;
    }
    if (item.status === "void" && !item.kot_id) {
      dropped.push(item);
      continue;
    }
    if (item.status === "void" && !isOrderLevelVoid(item)) voidCount += 1;
    if (item.kot_id && known.has(item.kot_id)) {
      const list = byKot.get(item.kot_id) ?? [];
      list.push(item);
      byKot.set(item.kot_id, list);
    } else {
      orphans.push(item);
    }
  }

  const groups: KotGroup[] = kots.filter((k) => byKot.has(k.id)).map((k) => ({ kot: k, items: byKot.get(k.id)! }));
  if (orphans.length > 0) groups.unshift({ kot: null, items: orphans });
  return { unsent, kots: groups, dropped, voidCount, shelf };
}

/** The status new lines get on this order (`add_order_items`). */
export function newItemStatus(orderStatus: OrderStatus): ItemStatus {
  return orderStatus === "pending" ? "pending" : "new";
}

/** Items can be added, changed or removed: the order is open or waiting to be accepted. */
export function canEditItems(status: OrderStatus): boolean {
  return status === "open" || status === "pending";
}

/**
 * The unsent line a plain tap on this product adds to: same product, no add-ons,
 * no note, not free, on bill 1. Null when a new line is needed.
 */
export function mergeableLine(
  items: readonly OrderItemRow[],
  productId: string,
  orderStatus: OrderStatus,
): OrderItemRow | null {
  const status = newItemStatus(orderStatus);
  return (
    items.find(
      (i) =>
        i.product_id === productId &&
        i.status === status &&
        i.modifiers.length === 0 &&
        !i.note &&
        !i.is_comp &&
        i.bill_no === 1,
    ) ?? null
  );
}

/** Add-on names of a line: "Oat milk, Extra shot". */
export function modifierText(item: Pick<OrderItemRow, "modifiers">): string {
  return item.modifiers.map((m) => m.name).join(", ");
}

/** Unit price of a line with its add-ons (what one costs). */
export function unitWithAddons(item: Pick<OrderItemRow, "unit_price_paise" | "modifiers">): number {
  return item.unit_price_paise + item.modifiers.reduce((s, m) => s + (m.price_paise > 0 ? m.price_paise : 0), 0);
}

/** A line's value before discount (free lines show what they would have cost). */
export function lineValue(item: Pick<OrderItemRow, "unit_price_paise" | "modifiers" | "quantity">, quantity = item.quantity): number {
  return Math.round(unitWithAddons(item) * Number(quantity));
}

export interface OrderTotals {
  bill: OrderBill | null;
  /** Total the guest pays (what the check would say), or the plain sum when the engine refuses the data. */
  totalPaise: number;
  /** Lines counted (not void). */
  itemCount: number;
}

/** What `orderTotals` needs of a line (an `OrderItemRow` fits). */
export type TotalsItem = BillItem & { quantity: number; modifiers: ItemModifier[] };

/**
 * The running total, as the check would show it (lib/restaurant/bill). While a
 * QR order waits to be accepted its items are not billable yet, so they are
 * counted as if accepted to give staff a preview.
 */
export function orderTotals(
  items: readonly TotalsItem[],
  order: Pick<OrderRow, "status" | "discount" | "service_charge_percent">,
  business: { gst_scheme: GstScheme; round_off_enabled: boolean },
  quantities: Readonly<Record<string, number>> = {},
): OrderTotals {
  const billItems = items.map((i) => ({
    ...i,
    quantity: quantities[i.id] ?? i.quantity,
    status: order.status === "pending" && i.status === "pending" ? ("new" as const) : i.status,
  }));
  const itemCount = billItems.filter((i) => i.status !== "void" && i.status !== "pending").length;
  try {
    const bill = computeOrderBill(billItems, orderBillOptions(order, business));
    return { bill, totalPaise: bill.totals.totalPaise, itemCount };
  } catch {
    const totalPaise = billItems
      .filter((i) => i.status !== "void" && i.status !== "pending" && !i.is_comp)
      .reduce((sum, i) => sum + lineValue(i), 0);
    return { bill: null, totalPaise, itemCount };
  }
}

/**
 * The bill new lines go on. Bill 1, unless it is already paid (a split table where
 * the first guest paid): then the lowest unpaid bill that still has lines, else the
 * next free bill number. Without this every new dish asked for bill 1 and was
 * refused with "Bill 1 of this order has already been paid" (case D05).
 */
export function openBillNo(
  items: readonly Pick<OrderItemRow, "bill_no" | "status">[],
  bills: readonly { bill_no: number; invoice_id: string | null }[],
): number {
  const paid = new Set(bills.filter((b) => !!b.invoice_id).map((b) => b.bill_no));
  if (!paid.has(1)) return 1;
  const open = items.filter((i) => i.status !== "void" && !paid.has(i.bill_no)).map((i) => i.bill_no);
  if (open.length > 0) return Math.min(...open);
  const next = Math.max(...items.map((i) => i.bill_no), ...bills.map((b) => b.bill_no)) + 1;
  return Math.min(next, MAX_BILL_NO);
}

/** Ids of lines the kitchen has marked ready (for "Mark all served"). */
export function readyItemIds(items: readonly Pick<OrderItemRow, "id" | "status">[]): string[] {
  return items.filter((i) => i.status === "ready").map((i) => i.id);
}
