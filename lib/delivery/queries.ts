import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { computeOrderBill, isBillableItem, orderBillOptions, type BillItem } from "@/lib/restaurant/bill";
import { itemDisplayName } from "@/lib/restaurant/labels";
import type { ItemStatus, OrderStatus } from "@/lib/restaurant/types";
import { deliveryStage, floatsOutSince, type DeliveryStage, type FloatMove } from "./delivery";

/**
 * Loaders for the delivery board, the riders and the hand-over. They read
 * with the signed-in user's client (RLS: orders need orders.take or
 * sales.create at the outlet; riders: members of the outlet).
 */

type Ctx = Pick<AppContext, "supabase" | "business" | "can">;

export interface RiderRow {
  id: string;
  outlet_id: string;
  name: string;
  phone: string | null;
  float_paise: number;
  is_active: boolean;
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

export async function loadRiders(ctx: Ctx, outletId: string, opts: { includeInactive?: boolean } = {}): Promise<RiderRow[]> {
  let query = ctx.supabase
    .from("riders")
    .select("id, outlet_id, name, phone, float_paise, is_active")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId);
  if (!opts.includeInactive) query = query.eq("is_active", true);
  const { data, error } = await query.order("name", { ascending: true }).limit(200);
  if (error) throw new Error("Could not load the riders. Please try again.");
  return ((data ?? []) as RiderRow[]).map((r) => ({ ...r, float_paise: num(r.float_paise) }));
}

export interface HandoverSummary {
  id: string;
  rider_id: string;
  order_count: number;
  orders_total_paise: number;
  cash_paise: number;
  rider_upi_paise: number;
  float_paise: number;
  short_paise: number;
  created_at: string;
}

/** Hand-overs at the outlet in the last day and a half, newest first. */
export async function loadRecentHandovers(ctx: Ctx, outletId: string): Promise<HandoverSummary[]> {
  const since = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
  const { data, error } = await ctx.supabase
    .from("rider_handovers")
    .select("id, rider_id, order_count, orders_total_paise, cash_paise, rider_upi_paise, float_paise, short_paise, created_at")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(30);
  if (error) return [];
  return ((data ?? []) as HandoverSummary[]).map((h) => ({
    ...h,
    order_count: num(h.order_count),
    orders_total_paise: num(h.orders_total_paise),
    cash_paise: num(h.cash_paise),
    rider_upi_paise: num(h.rider_upi_paise),
    float_paise: num(h.float_paise),
    short_paise: num(h.short_paise),
  }));
}

/**
 * Float each rider took from the drawer ("Float to rider") since his last hand-over, in the last
 * day and a half. The hand-over expects this back, not the rider's usual float: a float that never
 * left the drawer is not his to return (D24: Raju had none, so ₹1,920 due, not ₹2,420).
 */
export async function loadFloatsOut(ctx: Ctx, outletId: string, handovers: HandoverSummary[]): Promise<Record<string, number>> {
  const since = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
  const { data, error } = await ctx.supabase
    .from("cash_movements")
    .select("rider_id, amount_paise, created_at")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .eq("kind", "rider_float")
    .is("voided_at", null)
    .gte("created_at", since)
    .limit(200);
  if (error) return {};
  return floatsOutSince((data ?? []) as FloatMove[], handovers);
}

/** The outlet's delivery charge (outlets.delivery_charge_paise). */
export async function loadDeliveryCharge(ctx: Ctx, outletId: string): Promise<number> {
  const { data } = await ctx.supabase.from("outlets").select("delivery_charge_paise").eq("business_id", ctx.business.id).eq("id", outletId).maybeSingle();
  return num((data as { delivery_charge_paise?: number } | null)?.delivery_charge_paise);
}

export interface DeliveryCard {
  id: string;
  /** The board's outlet (a manager approves a refused delivery there). */
  outlet_id: string;
  order_no: number;
  order_date: string;
  status: OrderStatus;
  stage: DeliveryStage;
  /** The app's name, or null for an own delivery. */
  channel: string | null;
  channel_order_ref: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  address: string | null;
  rider_id: string | null;
  collect_mode: string | null;
  pay_with_paise: number | null;
  created_at: string;
  dispatched_at: string | null;
  delivered_at: string | null;
  refused_at: string | null;
  cancel_reason: string | null;
  /** Every dish sent to the kitchen is ready (or the order has gone). */
  ready: boolean;
  /** Dishes still to send to the kitchen. */
  unsent: number;
  /** "2 x Veg thali, 1 x Paneer butter masala". */
  summary: string;
  total_paise: number;
  /** Every bill is paid. */
  paid: boolean;
}

const BOARD_ITEM_COLUMNS =
  "id, product_id, name, variant_label, unit_price_paise, price_includes_tax, gst_rate, cess_rate, hsn_code, unit_code, " +
  "quantity, modifiers, status, bill_no, is_comp, is_shelf, created_at";

type RawItem = BillItem & { created_at: string; modifiers: BillItem["modifiers"] };

/**
 * Delivery orders of the outlet that the riders still owe for: running ones,
 * and today's (or earlier unfinished) ones not yet handed over. App orders
 * leave the board once picked up and paid.
 */
export async function loadDeliveryBoard(ctx: Ctx, outletId: string): Promise<DeliveryCard[]> {
  const today = istDateString();
  const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await ctx.supabase
    .from("orders")
    .select(
      "id, order_no, order_date, status, sales_channel_id, channel_order_ref, customer_name, customer_phone, delivery_address, rider_id, " +
        "collect_mode, pay_with_paise, created_at, dispatched_at, delivered_at, refused_at, cancel_reason, discount, service_charge_percent, " +
        "tax_by_operator, packing_charge_paise, delivery_charge_paise, rider_handover_id, " +
        `channel:sales_channels!sales_channel_id(name), items:order_items(${BOARD_ITEM_COLUMNS})`,
    )
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .eq("order_type", "delivery")
    .is("rider_handover_id", null)
    .gte("created_at", since)
    .order("created_at", { ascending: true })
    .limit(300);
  if (error) throw new Error("Could not load the deliveries. Please try again.");

  const cards: DeliveryCard[] = [];
  for (const raw of (data ?? []) as unknown as Array<Record<string, unknown>>) {
    const status = raw.status as OrderStatus;
    const channel = (raw.channel as { name: string } | null)?.name ?? null;
    const stage = deliveryStage(raw as { dispatched_at: string | null; delivered_at: string | null; refused_at: string | null });
    // Gone from the board: cancelled (not refused), app orders done, older days that are finished.
    if (status === "cancelled" && !raw.refused_at) continue;
    if (channel && status === "settled" && stage !== "preparing") continue;
    if (raw.order_date !== today && (status === "settled" || status === "cancelled") && !raw.rider_id) continue;

    const items = ((raw.items as RawItem[] | null) ?? [])
      .map((i) => ({ ...i, unit_price_paise: num(i.unit_price_paise), quantity: num(i.quantity), gst_rate: num(i.gst_rate), cess_rate: num(i.cess_rate), bill_no: num(i.bill_no) || 1 }))
      .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
    const live = items.filter((i) => isBillableItem(i));
    let total = 0;
    try {
      total = computeOrderBill(
        items,
        orderBillOptions(
          {
            discount: (raw.discount as never) ?? null,
            service_charge_percent: num(raw.service_charge_percent),
            tax_by_operator: raw.tax_by_operator === true,
            packing_charge_paise: num(raw.packing_charge_paise),
            delivery_charge_paise: num(raw.delivery_charge_paise),
          },
          ctx.business,
        ),
      ).totals.totalPaise;
    } catch {
      total = 0;
    }
    const kitchen = live.filter((i) => !i.is_shelf && (["sent", "preparing", "ready"] as ItemStatus[]).includes(i.status));
    cards.push({
      id: String(raw.id),
      outlet_id: outletId,
      order_no: num(raw.order_no),
      order_date: String(raw.order_date),
      status,
      stage,
      channel,
      channel_order_ref: (raw.channel_order_ref as string | null) ?? null,
      customer_name: (raw.customer_name as string | null) ?? null,
      customer_phone: (raw.customer_phone as string | null) ?? null,
      address: (raw.delivery_address as string | null) ?? null,
      rider_id: (raw.rider_id as string | null) ?? null,
      collect_mode: (raw.collect_mode as string | null) ?? null,
      pay_with_paise: raw.pay_with_paise === null || raw.pay_with_paise === undefined ? null : num(raw.pay_with_paise),
      created_at: String(raw.created_at),
      dispatched_at: (raw.dispatched_at as string | null) ?? null,
      delivered_at: (raw.delivered_at as string | null) ?? null,
      refused_at: (raw.refused_at as string | null) ?? null,
      cancel_reason: (raw.cancel_reason as string | null) ?? null,
      ready: kitchen.every((i) => i.status === "ready"),
      unsent: live.filter((i) => i.status === "new").length,
      summary: live.map((i) => `${Number(i.quantity)} x ${itemDisplayName(i)}`).join(", "),
      total_paise: status === "cancelled" ? 0 : total,
      paid: status === "settled",
    });
  }
  return cards;
}
