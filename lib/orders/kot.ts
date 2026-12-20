import { groupKitchenParts, sharedLabel } from "@/lib/cafe/kds-parts";
import { formatDate, istDateString } from "@/lib/dates";
import { formatQty } from "@/lib/money";
import { ORDER_TYPE, itemDisplayName, orderTitle } from "@/lib/restaurant/labels";
import type { FoodType, KotRow, OrderItemRow, OrderRow } from "@/lib/restaurant/types";
import { formatClock } from "./time";

/**
 * What a printed KOT (kitchen order ticket) shows. Built on the server from the
 * order, the KOT and its items; the slip component only lays it out. No prices:
 * a KOT is not a bill.
 */

export const FOOD_TEXT: Record<FoodType, string> = { veg: "VEG", non_veg: "NON-VEG", egg: "EGG" };

export interface KotLine {
  id: string;
  quantity: string;
  name: string;
  food: string | null;
  addons: string[];
  note: string | null;
}

export interface KotStationGroup {
  /** Null when the slip is not split by station, or for dishes without a station. */
  station: string | null;
  lines: KotLine[];
}

export interface KotView {
  /** "TABLE T4", "TOKEN 12", "DELIVERY #7". */
  heading: string;
  /** "Order #12 · Dine-in · 4 guests". */
  orderLine: string;
  kotNo: number;
  time: string;
  date: string;
  staff: string | null;
  groups: KotStationGroup[];
  /** Dishes of this KOT cancelled since (shown on a reprint so the kitchen stops them). */
  cancelled: KotLine[];
  orderNote: string | null;
  /** Guest name / phone for pickup and delivery. */
  guest: string | null;
  address: string | null;
  /** Dishes to make (sum of quantities). */
  itemTotal: string;
  /** App order: "Swiggy order 123456789 · Biryani Bros" (lib/channels). Null otherwise. */
  channelLine?: string | null;
}

export interface KotInput {
  order: Pick<OrderRow, "order_no" | "order_type" | "guests" | "note" | "customer_name" | "customer_phone" | "delivery_address">;
  tableName: string | null;
  kot: Pick<KotRow, "kot_no" | "created_at">;
  /** The KOT's items (any order; sorted here as they were added). */
  items: ReadonlyArray<
    Pick<OrderItemRow, "id" | "name" | "variant_label" | "quantity" | "modifiers" | "note" | "status" | "station_id" | "product_id" | "created_at"> &
      Partial<Pick<OrderItemRow, "split_from" | "share_parts">>
  >;
  /** Station id → name (active and inactive). */
  stations: ReadonlyMap<string, string>;
  /** Product id → food type. */
  foodTypes: ReadonlyMap<string, FoodType | null>;
  staffName: string | null;
  /** Formats a phone for print (injected to keep this free of display helpers). */
  formatPhone?: (phone: string) => string;
  /** App order (lib/channels): the app, its order number and the brand it came in on. */
  channel?: { name: string | null; ref: string | null; brand: string | null } | null;
}

/** The big line at the top of the slip: "TABLE T4", "TOKEN 12", "DELIVERY #7". */
export function kotHeading(order: Pick<OrderRow, "order_type" | "order_no">, tableName: string | null): string {
  return orderTitle({ order_type: order.order_type, order_no: order.order_no, table_name: tableName }).toUpperCase();
}

function line(item: KotInput["items"][number] & { shared_by?: number | null }, foodTypes: KotInput["foodTypes"]): KotLine {
  const food = item.product_id ? (foodTypes.get(item.product_id) ?? null) : null;
  const shared = sharedLabel(item);
  return {
    id: item.id,
    quantity: formatQty(item.quantity),
    name: shared ? `${itemDisplayName(item)} (${shared})` : itemDisplayName(item),
    food: food ? FOOD_TEXT[food] : null,
    addons: item.modifiers.map((m) => m.name).filter(Boolean),
    note: item.note?.trim() || null,
  };
}

/** Build the slip. Items are grouped by kitchen station when the KOT spans more than one. */
export function buildKotView(input: KotInput): KotView {
  const { order, kot, stations, foodTypes } = input;
  const items = [...input.items].sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  // Split bills cut a dish into parts: the kitchen still reads it once ("1 × Loaded nachos (shared by 3)").
  const live = groupKitchenParts(items.filter((i) => i.status !== "void").map((i) => ({ ...i, quantity: Number(i.quantity) })));
  const cancelled = items.filter((i) => i.status === "void").map((i) => line(i, foodTypes));

  const stationIds = [...new Set(live.map((i) => i.station_id ?? null))];
  const split = stationIds.length > 1;
  const groups: KotStationGroup[] = [];
  if (split) {
    // Stations in name order, dishes without a station last.
    const named = stationIds
      .filter((id): id is string => id !== null)
      .sort((a, b) => (stations.get(a) ?? "").localeCompare(stations.get(b) ?? "", "en-IN"));
    for (const id of [...named, ...(stationIds.includes(null) ? [null] : [])]) {
      groups.push({
        station: id ? (stations.get(id) ?? "Kitchen") : "Other",
        lines: live.filter((i) => (i.station_id ?? null) === id).map((i) => line(i, foodTypes)),
      });
    }
  } else if (live.length > 0) {
    const only = stationIds[0];
    groups.push({ station: only ? (stations.get(only) ?? null) : null, lines: live.map((i) => line(i, foodTypes)) });
  }

  const parts = [`Order #${order.order_no}`, ORDER_TYPE[order.order_type].label];
  if (order.order_type === "dine_in" && order.guests) parts.push(`${order.guests} ${order.guests === 1 ? "guest" : "guests"}`);

  const phone = order.customer_phone ? (input.formatPhone ? input.formatPhone(order.customer_phone) : order.customer_phone) : null;
  const guest = order.order_type === "dine_in" ? null : [order.customer_name?.trim(), phone].filter(Boolean).join(" · ") || null;
  const total = live.reduce((sum, i) => sum + Number(i.quantity), 0);

  // An app order is called out by the app and its number ("SWIGGY 456789"), as the app's rider says it.
  const channel = input.channel;
  const appHeading = channel?.name
    ? `${channel.name}${channel.ref ? ` ${channel.ref.length > 8 ? channel.ref.slice(-6) : channel.ref}` : ""}`.toUpperCase()
    : null;
  const channelLine =
    channel && (channel.name || channel.brand)
      ? [channel.name ? `${channel.name} order${channel.ref ? ` ${channel.ref}` : ""}` : null, channel.brand].filter(Boolean).join(" · ")
      : null;

  return {
    heading: appHeading ?? kotHeading(order, input.tableName),
    channelLine,
    orderLine: parts.join(" · "),
    kotNo: kot.kot_no,
    time: formatClock(kot.created_at),
    date: formatDate(istDateString(kot.created_at)),
    staff: input.staffName?.trim() || null,
    groups,
    cancelled,
    orderNote: order.note?.trim() || null,
    guest,
    address: order.order_type === "delivery" ? order.delivery_address?.trim() || null : null,
    itemTotal: formatQty(total),
  };
}
