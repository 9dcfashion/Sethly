import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { addDays, istDateString } from "@/lib/dates";
import { mergeCancels } from "@/lib/both/cancels";
import { loadKitchenCancels } from "@/lib/both/load";
import { loadKitchenTickets } from "@/lib/restaurant/queries";
import { KITCHEN_ITEM_STATUSES, type FoodType, type ItemStatus, type OrderRow } from "@/lib/restaurant/types";
import { countPickupItems, isTodaysPickup, pickupWindowStart, type PickupOrder } from "./pickup";
import type { KdsTicket } from "./tickets";

/**
 * Loaders for the kitchen display and the pickup screen. They read with the
 * signed-in user's client, so RLS decides what is visible (orders need
 * `orders.take`, `kitchen.use`, `sales.create` or `sales.view_all` plus access
 * to the outlet; veg marks need `products.view`).
 */

type Ctx = Pick<AppContext, "supabase" | "business" | "can">;

/** Same look-back as loadKitchenTickets: unfinished tickets of the last day. */
const KITCHEN_WINDOW_MS = 24 * 60 * 60 * 1000;
const IN_CHUNK = 100;

export interface KitchenBoardData {
  tickets: KdsTicket[];
  /** Server time when the board was read, so tablets with a wrong clock still time tickets right. */
  serverNow: number;
}

export interface PickupData {
  orders: PickupOrder[];
  serverNow: number;
}

const FOOD_TYPES = new Set<string>(["veg", "non_veg", "egg"]);
const asFoodType = (v: unknown): FoodType | null => (typeof v === "string" && FOOD_TYPES.has(v) ? (v as FoodType) : null);

/**
 * Veg marks of the items on the kitchen screen, by item id. A size takes its
 * main dish's mark when it has none of its own. Best effort: a failure (or a
 * role that cannot see products) only hides the marks, never the tickets.
 */
async function loadTicketFoodTypes(ctx: Ctx, outletId: string): Promise<Map<string, FoodType | null>> {
  const marks = new Map<string, FoodType | null>();
  const since = new Date(Date.now() - KITCHEN_WINDOW_MS).toISOString();
  const { data, error } = await ctx.supabase
    .from("order_items")
    .select("id, product:products!product_id(food_type, variant_of)")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .in("status", [...KITCHEN_ITEM_STATUSES])
    .not("kot_id", "is", null)
    .gte("sent_at", since)
    .limit(2000);
  if (error || !data) return marks;

  const rows = data as unknown as Array<{ id: string; product: { food_type: string | null; variant_of: string | null } | null }>;
  const needParent = new Map<string, string[]>();
  for (const row of rows) {
    const own = asFoodType(row.product?.food_type);
    marks.set(row.id, own);
    if (!own && row.product?.variant_of) {
      const list = needParent.get(row.product.variant_of) ?? [];
      list.push(row.id);
      needParent.set(row.product.variant_of, list);
    }
  }

  const parentIds = [...needParent.keys()];
  for (let i = 0; i < parentIds.length; i += IN_CHUNK) {
    const { data: parents } = await ctx.supabase
      .from("products")
      .select("id, food_type")
      .eq("business_id", ctx.business.id)
      .in("id", parentIds.slice(i, i + IN_CHUNK));
    for (const parent of (parents ?? []) as Array<{ id: string; food_type: string | null }>) {
      const mark = asFoodType(parent.food_type);
      for (const itemId of needParent.get(parent.id) ?? []) marks.set(itemId, mark);
    }
  }
  return marks;
}

/**
 * Every ticket of the outlet still in the kitchen (all stations; the screen filters by station),
 * with the dishes cancelled since that the kitchen has not marked "Seen" (lib/both/cancels.ts).
 */
export async function loadKitchenBoard(ctx: Ctx, outletId: string): Promise<KitchenBoardData> {
  const [tickets, marks, cancels] = await Promise.all([
    loadKitchenTickets(ctx, outletId),
    loadTicketFoodTypes(ctx, outletId).catch(() => new Map<string, FoodType | null>()),
    loadKitchenCancels(ctx, outletId).catch(() => []),
  ]);
  const now = Date.now();
  const board = tickets.map((t) => ({ ...t, items: t.items.map((i) => ({ ...i, food_type: marks.get(i.id) ?? null })) }));
  return {
    tickets: cancels.length > 0 ? mergeCancels(board, cancels, now) : board,
    serverNow: now,
  };
}

type PickupRow = Pick<
  OrderRow,
  "id" | "order_no" | "order_date" | "order_type" | "channel" | "status" | "customer_name" | "created_at" | "ready_at" | "handed_over_at"
> & { items: Array<{ status: ItemStatus }> | null };

/** Most tokens one pickup screen reads (newest first); far more than a counter has in flight. */
const PICKUP_LIMIT = 300;

/**
 * Orders for the pickup screen: today's orders without a table (counter,
 * takeaway, QR / online takeaway), not delivery, not waiting to be accepted or
 * cancelled, that still have food in the kitchen or at the pass (the inner join
 * on sent / preparing / ready items leaves out orders already handed over, so a
 * busy day never pushes the newest tokens past the limit). Late-night tokens
 * from the evening before stay for a few hours after midnight.
 */
export async function loadPickupOrders(ctx: Ctx, outletId: string): Promise<PickupData> {
  const now = Date.now();
  const today = istDateString(now);
  const { data, error } = await ctx.supabase
    .from("orders")
    .select(
      "id, order_no, order_date, order_type, channel, status, customer_name, created_at, ready_at, handed_over_at, items:order_items!inner(status)",
    )
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .is("table_id", null)
    .neq("order_type", "delivery")
    .in("status", ["open", "billed", "settled"])
    .gte("order_date", addDays(today, -1))
    .gte("created_at", pickupWindowStart(today, now))
    .in("items.status", [...KITCHEN_ITEM_STATUSES])
    .order("created_at", { ascending: false })
    .limit(PICKUP_LIMIT);
  if (error) throw new Error("Could not load the pickup screen. Please try again.");

  const orders: PickupOrder[] = [];
  for (const row of (data ?? []) as unknown as PickupRow[]) {
    const order = { ...row, order_no: Number(row.order_no) };
    if (!isTodaysPickup(order, today, now)) continue;
    orders.push({
      id: order.id,
      order_no: order.order_no,
      order_date: order.order_date,
      order_type: order.order_type,
      channel: order.channel,
      status: order.status,
      customer_name: order.customer_name,
      created_at: order.created_at,
      ready_at: order.ready_at,
      handed_over_at: order.handed_over_at,
      ...countPickupItems((row.items ?? []).map((i) => i.status)),
    });
  }
  return { orders, serverNow: now };
}
