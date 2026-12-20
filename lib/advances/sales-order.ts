/**
 * Orders delivered in parts and to several places (D07, D12), and the
 * cancellation charge kept from an advance (D04). Pure functions, unit tested.
 * The database records deliveries from each bill line's meta
 * (supabase/migrations/20261221060100_advances_wave2.sql).
 */
import { Decimal } from "@/lib/money";
import type { BillLine } from "./bill";
import type { AdvanceItemRow, AdvanceOrderRow } from "./types";

/** An order line with what is still to deliver (advance_order_lines_left). */
export interface LineLeft {
  line_no: number;
  item_id: string;
  ordered: number;
  delivered: number;
  remaining: number;
  ship_to_customer_id: string | null;
  ship_to_state: string | null;
}

/** One place the order goes to: a customer (a branch's GSTIN) and/or a state. */
export interface ShipToGroup {
  key: string;
  customerId: string | null;
  state: string | null;
  lineNos: number[];
}

export function shipToKey(customerId: string | null | undefined, state: string | null | undefined): string {
  return `${customerId ?? "-"}|${state ?? "-"}`;
}

/** Places that still have something to deliver, in the order of their first line. */
export function shipToGroups(lines: readonly LineLeft[]): ShipToGroup[] {
  const groups = new Map<string, ShipToGroup>();
  for (const l of lines) {
    if (l.remaining <= 0) continue;
    const key = shipToKey(l.ship_to_customer_id, l.ship_to_state);
    const g = groups.get(key) ?? { key, customerId: l.ship_to_customer_id, state: l.ship_to_state, lineNos: [] };
    g.lineNos.push(l.line_no);
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** "180" for a line never delivered, "100" when 200 of 300 went: the quantity to bill now. */
export function quantityToBill(item: Pick<AdvanceItemRow, "line_no" | "quantity">, left: readonly LineLeft[]): string {
  const l = left.find((x) => x.line_no === item.line_no);
  const qty = l ? l.remaining : Number(item.quantity);
  return new Decimal(qty).toDecimalPlaces(3).toString();
}

/** True when nothing is left to deliver once `billed` (line_no → quantity) is billed. */
export function nothingLeftAfter(left: readonly LineLeft[], billed: ReadonlyMap<number, number>): boolean {
  return left.every((l) => new Decimal(l.remaining).minus(billed.get(l.line_no) ?? 0).lte(0));
}

/**
 * The line for a cancellation charge kept from the advance. A cancellation
 * charge is consideration for the original supply, so it is taxed like it:
 * a booking / service at the order's service rate with its SAC; goods at the
 * highest rate on the order with that line's HSN.
 */
export function cancellationChargeLine(
  order: Pick<AdvanceOrderRow, "id" | "kind" | "supply_kind" | "service_gst_rate">,
  items: ReadonlyArray<Pick<AdvanceItemRow, "hsn_code" | "gst_rate">>,
  amountPaise: number,
  approvalId: string | null,
  fallbackSac: string,
): BillLine {
  const service = order.supply_kind === "service";
  const top = [...items].sort((a, b) => Number(b.gst_rate) - Number(a.gst_rate))[0];
  return {
    product_id: null,
    description: order.kind === "booking" ? "Booking cancellation charge" : "Order cancellation charge",
    hsn_code: service ? (items.find((i) => i.hsn_code?.startsWith("99"))?.hsn_code ?? fallbackSac) : (top?.hsn_code ?? null),
    quantity: "1",
    unit_code: "PCS",
    unit_price_paise: amountPaise,
    price_includes_tax: true,
    gst_rate: service ? Number(order.service_gst_rate) : Number(top?.gst_rate ?? 0),
    meta: { sales_order_id: order.id, kind: "cancellation_charge", ...(approvalId ? { approval_id: approvalId } : {}) },
  };
}
