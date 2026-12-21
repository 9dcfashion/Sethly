import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { groupKitchenParts } from "@/lib/cafe/kds-parts";
import { duplicateNote } from "@/lib/cafe/bill-kot";
import { istDateString } from "@/lib/dates";
import { fetchAll } from "@/lib/products/queries";
import { computeOrderBill, isBillableItem, orderBillOptions, type BillItem } from "./bill";
import {
  ACTIVE_ORDER_STATUSES,
  KITCHEN_ITEM_STATUSES,
  type ActiveOrder,
  type FloorPlan,
  type FloorTable,
  type FoodType,
  type ItemModifier,
  type ItemStatus,
  type ItemStatusCounts,
  type KitchenStationRow,
  type KitchenTicket,
  type KotRow,
  type MenuCategory,
  type MenuDish,
  type MenuModifierGroup,
  type MenuVariant,
  type OrderBillRow,
  type OrderDetail,
  type OrderDiscount,
  type OrderItemRow,
  type OrderMenu,
  type OrderRow,
  type OrderTableInfo,
  type TableOrderSummary,
} from "./types";

/**
 * Server loaders for the restaurant screens. They read with the signed-in
 * user's client, so RLS decides what is visible (orders need `orders.take`,
 * `kitchen.use`, `sales.create` or `sales.view_all`, plus access to the outlet).
 * Every query is also filtered by business (and outlet) to stay on the indexes.
 */

type Ctx = Pick<AppContext, "supabase" | "business" | "can">;

const ORDER_COLUMNS =
  "id, business_id, outlet_id, order_date, order_no, order_type, channel, status, table_id, guests, customer_id, " +
  "customer_name, customer_phone, delivery_address, note, discount, service_charge_percent, captain_id, ready_at, " +
  "handed_over_at, billed_at, settled_at, payment_claimed_at, cancelled_at, cancelled_by, cancel_reason, public_token, " +
  "client_uuid, created_by, created_at, updated_at, " +
  // Online orders and own delivery (lib/channels).
  "sales_channel_id, channel_order_ref, tax_by_operator, brand_id, packing_charge_paise, delivery_charge_paise, " +
  "expected_compensation_paise, written_off_paise, rider_id, collect_mode, pay_with_paise, dispatched_at, delivered_at, " +
  "refused_at, rider_handover_id";

const ITEM_COLUMNS =
  "id, order_id, business_id, outlet_id, product_id, name, variant_label, unit_price_paise, price_includes_tax, gst_rate, " +
  "cess_rate, hsn_code, unit_code, quantity, modifiers, note, station_id, status, kot_id, bill_no, is_comp, comp_reason, " +
  "void_reason, voided_by, voided_at, sent_at, ready_at, served_at, client_uuid, created_by, created_at, updated_at, " +
  "is_shelf, void_seen_at, " +
  // Café wave 2 (20261221050000): happy hour, waiter, served at the table, kitchen "can't make".
  "list_price_paise, price_rule_id, served_by, restaurant_service, kitchen_issue, kitchen_issue_at, kitchen_issue_seen_at, split_from, share_parts";

/** What a running total needs (see BillItem). */
const BILL_ITEM_COLUMNS =
  "id, product_id, name, variant_label, unit_price_paise, price_includes_tax, gst_rate, cess_rate, hsn_code, unit_code, " +
  "quantity, modifiers, status, bill_no, is_comp, created_at, is_shelf, restaurant_service, served_by";

const KOT_COLUMNS = "id, business_id, outlet_id, order_id, kot_date, kot_no, created_by, created_at, printed_at";
const BILL_COLUMNS = "id, business_id, outlet_id, order_id, bill_no, client_uuid, invoice_id, created_at, updated_at";
const STATION_COLUMNS = "id, business_id, name, sort_order, is_active, created_by, created_at, updated_at";
const MENU_PRODUCT_COLUMNS =
  "id, name, description, category_id, food_type, image_path, station_id, variant_of, variant_label, has_variants, " +
  "menu_sort, sold_out_on, sale_price_paise, price_includes_tax, gst_rate, unit_code, track_inventory";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How far back the kitchen screen looks for unfinished tickets. */
const KITCHEN_WINDOW_MS = 24 * 60 * 60 * 1000;
const IN_CHUNK = 100;

// ── Normalising PostgREST rows ───────────────────────────────────────────────

type Raw = Record<string, unknown>;

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));

function toDiscount(value: unknown): OrderDiscount | null {
  if (!value || typeof value !== "object") return null;
  const d = value as Raw;
  if (d.kind === "amount") return { kind: "amount", paise: Math.max(Math.round(num(d.paise)), 0) };
  if (d.kind === "percent") return { kind: "percent", percent: Math.min(Math.max(num(d.percent), 0), 100) };
  return null;
}

function toModifiers(value: unknown): ItemModifier[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((m): m is Raw => !!m && typeof m === "object")
    .map((m) => ({
      modifier_id: String(m.modifier_id ?? ""),
      group_id: String(m.group_id ?? ""),
      name: String(m.name ?? ""),
      price_paise: Math.max(Math.round(num(m.price_paise)), 0),
    }));
}

function toOrder(row: Raw): OrderRow {
  const r = row as unknown as OrderRow;
  return {
    ...r,
    order_no: num(r.order_no),
    guests: numOrNull(r.guests),
    discount: toDiscount(r.discount),
    service_charge_percent: num(r.service_charge_percent),
    tax_by_operator: r.tax_by_operator === true,
    packing_charge_paise: num(r.packing_charge_paise),
    delivery_charge_paise: num(r.delivery_charge_paise),
    pay_with_paise: numOrNull(r.pay_with_paise),
  };
}

function toItem(row: Raw): OrderItemRow {
  const r = row as unknown as OrderItemRow;
  return {
    ...r,
    unit_price_paise: num(r.unit_price_paise),
    gst_rate: num(r.gst_rate),
    cess_rate: num(r.cess_rate),
    quantity: num(r.quantity),
    modifiers: toModifiers(r.modifiers),
    bill_no: num(r.bill_no) || 1,
    is_shelf: r.is_shelf === true,
    void_seen_at: r.void_seen_at ?? null,
    list_price_paise: numOrNull(r.list_price_paise),
    restaurant_service: r.restaurant_service === true,
    share_parts: numOrNull(r.share_parts),
  };
}

/** Embedded items come back unordered: use the order screen's order so penny allocations match it exactly. */
function billItemsOf(raw: Raw): Array<BillItem & { created_at: string }> {
  const rows = Array.isArray(raw.items) ? (raw.items as Raw[]) : [];
  return rows
    .map(toBillItem)
    .sort((a, b) => compareText(a.created_at, b.created_at) || compareText(a.id, b.id));
}

function toBillItem(row: Raw): BillItem & { created_at: string } {
  return {
    id: String(row.id),
    product_id: (row.product_id as string | null) ?? null,
    name: String(row.name ?? ""),
    variant_label: (row.variant_label as string | null) ?? null,
    unit_price_paise: num(row.unit_price_paise),
    price_includes_tax: row.price_includes_tax !== false,
    gst_rate: num(row.gst_rate),
    cess_rate: num(row.cess_rate),
    hsn_code: (row.hsn_code as string | null) ?? null,
    unit_code: String(row.unit_code ?? "NOS"),
    quantity: num(row.quantity),
    modifiers: toModifiers(row.modifiers),
    status: row.status as ItemStatus,
    bill_no: num(row.bill_no) || 1,
    is_comp: row.is_comp === true,
    is_shelf: row.is_shelf === true,
    restaurant_service: row.restaurant_service === true,
    served_by: (row.served_by as string | null) ?? null,
    created_at: String(row.created_at ?? ""),
  };
}

/** Plain code-point order, the same as Postgres for ISO timestamps and uuids. */
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byName = (a: string, b: string) => a.localeCompare(b, "en-IN", { numeric: true, sensitivity: "base" });

/** Type a page of rows read with a column list built at runtime (PostgREST cannot infer it). */
function asRows<T>(result: { data: unknown; error: { message: string } | null }): { data: T[] | null; error: { message: string } | null } {
  return { data: (result.data as T[] | null) ?? null, error: result.error };
}

function chunks<T>(list: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** The order's running total as the check would show it (all split bills together). */
function runningTotal(items: readonly BillItem[], order: Pick<OrderRow, "discount" | "service_charge_percent">, ctx: Ctx): number {
  try {
    return computeOrderBill(items, orderBillOptions(order, ctx.business)).totals.totalPaise;
  } catch {
    // Data the engine refuses cannot block the board: fall back to a plain sum.
    return items
      .filter((i) => isBillableItem(i) && !i.is_comp)
      .reduce((sum, i) => sum + Math.round(num(i.quantity) * (i.unit_price_paise + (i.modifiers ?? []).reduce((s, m) => s + m.price_paise, 0))), 0);
  }
}

function statusCounts(items: readonly Pick<BillItem, "status">[]): ItemStatusCounts {
  const counts: ItemStatusCounts = {};
  for (const i of items) {
    if (i.status === "void") continue;
    counts[i.status] = (counts[i.status] ?? 0) + 1;
  }
  return counts;
}

async function loadTableNames(ctx: Ctx, outletId: string): Promise<Map<string, string>> {
  const { data, error } = await ctx.supabase
    .from("dining_tables")
    .select("id, name")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .limit(2000);
  if (error) throw new Error("Could not load the tables. Please try again.");
  return new Map(((data ?? []) as Array<{ id: string; name: string }>).map((t) => [t.id, t.name]));
}

// ── One order ────────────────────────────────────────────────────────────────

/** An order with its items (void ones too), KOTs, table and split-bill links. Null when not visible. */
export async function loadOrder(ctx: Ctx, id: string): Promise<OrderDetail | null> {
  if (!UUID_RE.test(id)) return null;
  const biz = ctx.business.id;
  const [orderRes, itemsRes, kotsRes, billsRes] = await Promise.all([
    ctx.supabase.from("orders").select(ORDER_COLUMNS).eq("business_id", biz).eq("id", id).maybeSingle(),
    ctx.supabase
      .from("order_items")
      .select(ITEM_COLUMNS)
      .eq("business_id", biz)
      .eq("order_id", id)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(1000),
    // KOT numbers restart every day, so an order that runs past midnight is ordered by time.
    ctx.supabase
      .from("kots")
      .select(KOT_COLUMNS)
      .eq("business_id", biz)
      .eq("order_id", id)
      .order("created_at", { ascending: true })
      .order("kot_no", { ascending: true }),
    ctx.supabase.from("order_bills").select(BILL_COLUMNS).eq("business_id", biz).eq("order_id", id).order("bill_no", { ascending: true }),
  ]);
  if (orderRes.error || itemsRes.error || kotsRes.error || billsRes.error) {
    throw new Error("Could not load the order. Please try again.");
  }
  if (!orderRes.data) return null;
  const order = toOrder(orderRes.data as unknown as Raw);

  let table: OrderTableInfo | null = null;
  if (order.table_id) {
    const { data } = await ctx.supabase
      .from("dining_tables")
      .select("id, name, seats, area_id, area:dining_areas!area_id(name)")
      .eq("business_id", biz)
      .eq("id", order.table_id)
      .maybeSingle();
    if (data) {
      const t = data as unknown as { id: string; name: string; seats: number; area_id: string | null; area: { name: string } | null };
      table = { id: t.id, name: t.name, seats: num(t.seats), area_id: t.area_id, area_name: t.area?.name ?? null };
    }
  }

  return {
    order,
    items: ((itemsRes.data ?? []) as unknown as Raw[]).map(toItem),
    kots: ((kotsRes.data ?? []) as unknown as KotRow[]).map((k) => ({ ...k, kot_no: num(k.kot_no) })),
    table,
    bills: ((billsRes.data ?? []) as unknown as OrderBillRow[]).map((b) => ({ ...b, bill_no: num(b.bill_no) })),
  };
}

// ── Orders board ─────────────────────────────────────────────────────────────

/**
 * Orders on the board, oldest first: everything pending / open / billed, plus
 * today's paid token orders (no table: counter, takeaway, delivery) still
 * waiting to be handed over. A paid table order leaves the board at once: the
 * guest has paid and the table is free again.
 */
export async function loadActiveOrders(ctx: Ctx, outletId: string): Promise<ActiveOrder[]> {
  const today = istDateString();
  const [ordersRes, tableNames] = await Promise.all([
    ctx.supabase
      .from("orders")
      .select(`${ORDER_COLUMNS}, items:order_items(${BILL_ITEM_COLUMNS})`)
      .eq("business_id", ctx.business.id)
      .eq("outlet_id", outletId)
      .or(
        `status.in.(${ACTIVE_ORDER_STATUSES.join(",")}),` +
          `and(status.eq.settled,order_date.eq.${today},handed_over_at.is.null,table_id.is.null)`,
      )
      .order("created_at", { ascending: true })
      .limit(500),
    loadTableNames(ctx, outletId),
  ]);
  if (ordersRes.error) throw new Error("Could not load the orders. Please try again.");

  const result: ActiveOrder[] = [];
  for (const raw of (ordersRes.data ?? []) as unknown as Raw[]) {
    const order = toOrder(raw);
    const items = billItemsOf(raw);
    const live = items.filter((i) => i.status !== "void");
    // A paid order leaves the board once nothing is left to cook or hand over
    // (and at once when it had a table: see above).
    if (order.status === "settled" && (order.table_id !== null || !live.some((i) => i.status !== "served"))) continue;
    result.push({
      id: order.id,
      order_no: order.order_no,
      order_date: order.order_date,
      order_type: order.order_type,
      channel: order.channel,
      status: order.status,
      table_id: order.table_id,
      table_name: order.table_id ? (tableNames.get(order.table_id) ?? null) : null,
      guests: order.guests,
      customer_name: order.customer_name,
      customer_phone: order.customer_phone,
      note: order.note,
      captain_id: order.captain_id,
      created_at: order.created_at,
      ready_at: order.ready_at,
      billed_at: order.billed_at,
      settled_at: order.settled_at,
      handed_over_at: order.handed_over_at,
      payment_claimed_at: order.payment_claimed_at,
      item_count: live.length,
      status_counts: statusCounts(items),
      total_paise: runningTotal(items, order, ctx),
    });
  }
  return result;
}

/** Areas and tables of the outlet, each table with the order sitting at it (if any). */
export async function loadTables(ctx: Ctx, outletId: string): Promise<FloorPlan> {
  const biz = ctx.business.id;
  const [areasRes, tablesRes, ordersRes] = await Promise.all([
    ctx.supabase
      .from("dining_areas")
      .select("id, name, sort_order")
      .eq("business_id", biz)
      .eq("outlet_id", outletId)
      .eq("is_active", true)
      .limit(500),
    ctx.supabase
      .from("dining_tables")
      .select("id, area_id, name, seats, sort_order, is_active")
      .eq("business_id", biz)
      .eq("outlet_id", outletId)
      .limit(2000),
    ctx.supabase
      .from("orders")
      .select(
        `id, order_no, status, table_id, guests, discount, service_charge_percent, created_at, billed_at, ready_at, payment_claimed_at, items:order_items(${BILL_ITEM_COLUMNS})`,
      )
      .eq("business_id", biz)
      .eq("outlet_id", outletId)
      .in("status", [...ACTIVE_ORDER_STATUSES])
      .not("table_id", "is", null)
      .limit(2000),
  ]);
  if (areasRes.error || tablesRes.error || ordersRes.error) {
    throw new Error("Could not load the tables. Please try again.");
  }

  const orderByTable = new Map<string, TableOrderSummary>();
  for (const raw of (ordersRes.data ?? []) as unknown as Raw[]) {
    const order = toOrder(raw);
    if (!order.table_id) continue;
    const items = billItemsOf(raw);
    orderByTable.set(order.table_id, {
      id: order.id,
      order_no: order.order_no,
      status: order.status,
      guests: order.guests,
      opened_at: order.created_at,
      billed_at: order.billed_at,
      ready_at: order.ready_at,
      payment_claimed_at: order.payment_claimed_at,
      item_count: items.filter((i) => i.status !== "void").length,
      unsent_count: items.filter((i) => i.status === "new").length,
      total_paise: runningTotal(items, order, ctx),
    });
  }

  const areas = ((areasRes.data ?? []) as Array<{ id: string; name: string; sort_order: number }>)
    .map((a) => ({ id: a.id, name: a.name, sort_order: num(a.sort_order) }))
    .sort((a, b) => a.sort_order - b.sort_order || byName(a.name, b.name));
  const areaRank = new Map(areas.map((a, i) => [a.id, i]));

  const tables: FloorTable[] = ((tablesRes.data ?? []) as Array<Omit<FloorTable, "order">>)
    .map((t) => ({ ...t, seats: num(t.seats), sort_order: num(t.sort_order), order: orderByTable.get(t.id) ?? null }))
    .filter((t) => t.is_active || t.order !== null)
    .sort((a, b) => {
      const ra = a.area_id !== null && areaRank.has(a.area_id) ? areaRank.get(a.area_id)! : areas.length;
      const rb = b.area_id !== null && areaRank.has(b.area_id) ? areaRank.get(b.area_id)! : areas.length;
      return ra - rb || a.sort_order - b.sort_order || byName(a.name, b.name);
    });

  return { areas, tables };
}

// ── Kitchen ──────────────────────────────────────────────────────────────────

/** Kitchen stations of the business in display order (active ones unless asked otherwise). */
export async function loadStations(ctx: Ctx, opts: { includeInactive?: boolean } = {}): Promise<KitchenStationRow[]> {
  let query = ctx.supabase.from("kitchen_stations").select(STATION_COLUMNS).eq("business_id", ctx.business.id);
  if (!opts.includeInactive) query = query.eq("is_active", true);
  const { data, error } = await query.order("sort_order", { ascending: true }).order("name", { ascending: true }).limit(200);
  if (error) throw new Error("Could not load the kitchen stations. Please try again.");
  return ((data ?? []) as unknown as KitchenStationRow[]).map((s) => ({ ...s, sort_order: num(s.sort_order) }));
}

/**
 * Tickets for the kitchen screen: items sent to the kitchen and not yet served
 * (sent / preparing / ready), grouped by KOT, oldest first. With `stationId`,
 * only that station's items. Cancelled orders and tickets older than a day are left out.
 */
export async function loadKitchenTickets(ctx: Ctx, outletId: string, stationId?: string | null): Promise<KitchenTicket[]> {
  // A station id from the URL that is not a uuid would make Postgres fail the whole query: show every station instead.
  const station = stationId && UUID_RE.test(stationId) ? stationId : null;
  const now = Date.now();
  const since = new Date(now - KITCHEN_WINDOW_MS).toISOString();
  let query = ctx.supabase
    .from("order_items")
    .select(
      "id, order_id, kot_id, name, variant_label, quantity, unit_code, modifiers, note, status, station_id, sent_at, ready_at, created_at, " +
        "split_from, share_parts, " +
        "kot:kots!kot_id(id, kot_no, created_at, offline_label, bill_number, duplicate_of), " +
        "order:orders!order_id(id, order_no, order_type, channel, status, table_id, customer_name, note, channel_order_ref, " +
        "sales_channel:sales_channels!sales_channel_id(name), brand:brands!brand_id(name))",
    )
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .in("status", [...KITCHEN_ITEM_STATUSES])
    .not("kot_id", "is", null)
    .gte("sent_at", since);
  if (station) query = query.eq("station_id", station);
  const [itemsRes, tableNames] = await Promise.all([
    query.order("sent_at", { ascending: true }).order("created_at", { ascending: true }).order("id", { ascending: true }).limit(2000),
    loadTableNames(ctx, outletId),
  ]);
  if (itemsRes.error) throw new Error("Could not load the kitchen tickets. Please try again.");

  interface Row {
    id: string;
    order_id: string;
    kot_id: string;
    name: string;
    variant_label: string | null;
    quantity: number;
    unit_code: string;
    modifiers: unknown;
    note: string | null;
    status: ItemStatus;
    station_id: string | null;
    sent_at: string | null;
    ready_at: string | null;
    split_from: string | null;
    share_parts: number | null;
    kot: { id: string; kot_no: number; created_at: string; offline_label?: string | null; bill_number?: string | null; duplicate_of?: string | null } | null;
    order:
      | (Pick<OrderRow, "id" | "order_no" | "order_type" | "channel" | "status" | "table_id" | "customer_name" | "note" | "channel_order_ref"> & {
          sales_channel?: { name: string } | null;
          brand?: { name: string } | null;
        })
      | null;
  }

  const tickets = new Map<string, KitchenTicket>();
  for (const row of (itemsRes.data ?? []) as unknown as Row[]) {
    if (!row.kot || !row.order || row.order.status === "cancelled") continue;
    let ticket = tickets.get(row.kot.id);
    if (!ticket) {
      ticket = {
        kot_id: row.kot.id,
        kot_no: num(row.kot.kot_no),
        order_id: row.order.id,
        order_no: num(row.order.order_no),
        order_type: row.order.order_type,
        channel: row.order.channel,
        table_name: row.order.table_id ? (tableNames.get(row.order.table_id) ?? null) : null,
        customer_name: row.order.customer_name,
        order_note: row.order.note,
        created_at: row.kot.created_at,
        age_minutes: Math.max(0, Math.floor((now - Date.parse(row.kot.created_at)) / 60_000)),
        items: [],
        all_ready: true,
        channel_label: kitchenChannelLabel(row.order),
        offline_label: row.kot.offline_label ?? null,
        // Wave 3 (D20): a KOT sent from the billing screen carries its bill number; a possible repeat from another tablet is marked.
        bill_number: row.kot.bill_number ?? null,
        duplicate_of: row.kot.duplicate_of ?? null,
      };
      tickets.set(row.kot.id, ticket);
    }
    ticket.items.push({
      split_from: row.split_from,
      share_parts: numOrNull(row.share_parts),
      id: row.id,
      name: row.name,
      variant_label: row.variant_label,
      quantity: num(row.quantity),
      unit_code: row.unit_code,
      modifiers: toModifiers(row.modifiers).map((m) => m.name),
      note: row.note,
      status: row.status,
      station_id: row.station_id,
      sent_at: row.sent_at,
      ready_at: row.ready_at,
    });
    if (row.status !== "ready") ticket.all_ready = false;
  }
  // Split bills cut a dish into parts: the kitchen sees it once ("1× Loaded nachos · shared by 3").
  for (const ticket of tickets.values()) ticket.items = groupKitchenParts(ticket.items);
  const board = [...tickets.values()];
  for (const ticket of board) if (ticket.duplicate_of) ticket.duplicate_note = duplicateNote(ticket, board);
  return [...tickets.values()].sort((a, b) => compareText(a.created_at, b.created_at) || a.kot_no - b.kot_no);
}

/** "Swiggy 456789 · Biryani Bros" for an app order's ticket; null otherwise. */
function kitchenChannelLabel(order: { channel_order_ref?: string | null; sales_channel?: { name: string } | null; brand?: { name: string } | null }): string | null {
  const app = order.sales_channel?.name;
  const ref = order.channel_order_ref;
  const parts = [app ? `${app}${ref ? ` ${ref.length > 8 ? ref.slice(-6) : ref}` : ""}` : null, order.brand?.name ?? null].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

// ── Order screen menu ────────────────────────────────────────────────────────

interface MenuProductRow {
  id: string;
  name: string;
  description: string | null;
  category_id: string | null;
  food_type: FoodType | null;
  image_path: string | null;
  station_id: string | null;
  variant_of: string | null;
  variant_label: string | null;
  has_variants: boolean;
  menu_sort: number;
  sold_out_on: string | null;
  sale_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number;
  unit_code: string;
  track_inventory: boolean;
}

async function loadMenuStock(ctx: Ctx, outletId: string, productIds: string[]): Promise<Map<string, number>> {
  const stock = new Map<string, number>();
  if (productIds.length === 0 || !ctx.can("inventory.view")) return stock;
  const results = await Promise.all(
    chunks(productIds).map((ids) =>
      ctx.supabase
        .from("stock_levels")
        .select("product_id, quantity")
        .eq("business_id", ctx.business.id)
        .eq("outlet_id", outletId)
        .in("product_id", ids),
    ),
  );
  for (const { data } of results) {
    for (const row of (data ?? []) as Array<{ product_id: string; quantity: number }>) stock.set(row.product_id, num(row.quantity));
  }
  return stock;
}

/**
 * The menu for the order screen: menu dishes by category (category order, then
 * menu order), each with its sizes and add-on groups, today's sold-out flags
 * (IST) and, for stock-tracked items the user may see, the outlet's stock.
 * Dishes with sizes whose sizes are all inactive are left out.
 */
export async function loadOrderMenu(ctx: Ctx, outletId: string): Promise<OrderMenu> {
  const biz = ctx.business.id;
  const today = istDateString();
  const [dishRows, variantRows, categoriesRes, links, groupsRes, modifiersRes] = await Promise.all([
    fetchAll<MenuProductRow>((from, to) =>
      ctx.supabase
        .from("products")
        .select(MENU_PRODUCT_COLUMNS)
        .eq("business_id", biz)
        .eq("is_active", true)
        .eq("is_menu_item", true)
        .is("variant_of", null)
        .order("id", { ascending: true })
        .range(from, to)
        .then(asRows<MenuProductRow>),
    ),
    fetchAll<MenuProductRow>((from, to) =>
      ctx.supabase
        .from("products")
        .select(MENU_PRODUCT_COLUMNS)
        .eq("business_id", biz)
        .eq("is_active", true)
        .not("variant_of", "is", null)
        .order("id", { ascending: true })
        .range(from, to)
        .then(asRows<MenuProductRow>),
    ),
    ctx.supabase.from("product_categories").select("id, name, parent_id, sort_order").eq("business_id", biz).limit(2000),
    fetchAll<{ product_id: string; group_id: string; sort_order: number }>((from, to) =>
      ctx.supabase
        .from("product_modifier_groups")
        .select("product_id, group_id, sort_order")
        .eq("business_id", biz)
        .order("product_id", { ascending: true })
        .order("group_id", { ascending: true })
        .range(from, to),
    ),
    ctx.supabase
      .from("modifier_groups")
      .select("id, name, min_select, max_select, sort_order")
      .eq("business_id", biz)
      .eq("is_active", true)
      .limit(1000),
    ctx.supabase
      .from("modifiers")
      .select("id, group_id, name, price_paise, sort_order")
      .eq("business_id", biz)
      .eq("is_active", true)
      .limit(5000),
  ]);
  if (categoriesRes.error || groupsRes.error || modifiersRes.error) {
    throw new Error("Could not load the menu. Please try again.");
  }

  // Add-on groups with at least one active add-on, each in display order.
  const modifiersByGroup = new Map<string, Array<{ id: string; name: string; price_paise: number; sort_order: number }>>();
  for (const m of (modifiersRes.data ?? []) as Array<{ id: string; group_id: string; name: string; price_paise: number; sort_order: number }>) {
    const list = modifiersByGroup.get(m.group_id) ?? [];
    list.push({ id: m.id, name: m.name, price_paise: num(m.price_paise), sort_order: num(m.sort_order) });
    modifiersByGroup.set(m.group_id, list);
  }
  const groupRows = ((groupsRes.data ?? []) as Array<{ id: string; name: string; min_select: number; max_select: number | null; sort_order: number }>)
    .map((g) => ({ ...g, sort_order: num(g.sort_order) }))
    .sort((a, b) => a.sort_order - b.sort_order || byName(a.name, b.name));
  const groupRank = new Map(groupRows.map((g, i) => [g.id, i]));
  const modifierGroups: MenuModifierGroup[] = groupRows
    .filter((g) => (modifiersByGroup.get(g.id) ?? []).length > 0)
    .map((g) => ({
      id: g.id,
      name: g.name,
      min_select: num(g.min_select),
      max_select: numOrNull(g.max_select),
      modifiers: (modifiersByGroup.get(g.id) ?? [])
        .sort((a, b) => a.sort_order - b.sort_order || byName(a.name, b.name))
        .map(({ id, name, price_paise }) => ({ id, name, price_paise })),
    }));
  const usableGroups = new Set(modifierGroups.map((g) => g.id));

  const groupsByProduct = new Map<string, Array<{ group_id: string; sort_order: number }>>();
  for (const link of links) {
    if (!usableGroups.has(link.group_id)) continue;
    const list = groupsByProduct.get(link.product_id) ?? [];
    list.push({ group_id: link.group_id, sort_order: num(link.sort_order) });
    groupsByProduct.set(link.product_id, list);
  }
  const groupIdsFor = (productId: string) =>
    (groupsByProduct.get(productId) ?? [])
      .sort((a, b) => a.sort_order - b.sort_order || (groupRank.get(a.group_id) ?? 0) - (groupRank.get(b.group_id) ?? 0))
      .map((l) => l.group_id);

  const dishIds = new Set(dishRows.map((d) => d.id));
  const variants = variantRows.filter((v) => v.variant_of && dishIds.has(v.variant_of));
  const stock = await loadMenuStock(
    ctx,
    outletId,
    [...dishRows, ...variants].filter((p) => p.track_inventory && !p.has_variants).map((p) => p.id),
  );
  const stockOf = (p: MenuProductRow) => (p.track_inventory ? (stock.get(p.id) ?? null) : null);
  const soldOut = (p: MenuProductRow) => p.sold_out_on === today;
  const byMenuOrder = (a: MenuProductRow, b: MenuProductRow) => num(a.menu_sort) - num(b.menu_sort) || byName(a.name, b.name);
  // add_order_items refuses a size when the size or its main dish is sold out today.
  const soldOutDishes = new Set(dishRows.filter(soldOut).map((d) => d.id));

  const variantsByDish = new Map<string, MenuVariant[]>();
  for (const v of [...variants].sort((a, b) => num(a.menu_sort) - num(b.menu_sort) || num(a.sale_price_paise) - num(b.sale_price_paise))) {
    const list = variantsByDish.get(v.variant_of!) ?? [];
    list.push({
      id: v.id,
      variant_label: v.variant_label ?? v.name,
      name: v.name,
      sale_price_paise: num(v.sale_price_paise),
      price_includes_tax: v.price_includes_tax,
      gst_rate: num(v.gst_rate),
      sold_out: soldOut(v) || soldOutDishes.has(v.variant_of!),
      stock: stockOf(v),
    });
    variantsByDish.set(v.variant_of!, list);
  }

  const dishes: MenuDish[] = [];
  for (const d of [...dishRows].sort(byMenuOrder)) {
    const sizes = d.has_variants ? (variantsByDish.get(d.id) ?? []) : [];
    // A menu card whose sizes are all switched off cannot be ordered.
    if (d.has_variants && sizes.length === 0) continue;
    const price = num(d.sale_price_paise);
    dishes.push({
      id: d.id,
      name: d.name,
      description: d.description,
      category_id: d.category_id,
      food_type: d.food_type,
      image_path: d.image_path,
      station_id: d.station_id,
      sale_price_paise: price,
      from_price_paise: sizes.length > 0 ? Math.min(...sizes.map((s) => s.sale_price_paise)) : price,
      price_includes_tax: d.price_includes_tax,
      gst_rate: num(d.gst_rate),
      unit_code: d.unit_code,
      has_variants: d.has_variants,
      variants: sizes,
      modifier_group_ids: groupIdsFor(d.id),
      sold_out: soldOut(d) || (sizes.length > 0 && sizes.every((s) => s.sold_out)),
      stock: d.has_variants ? null : stockOf(d),
      menu_sort: num(d.menu_sort),
    });
  }

  // Sections: each top-level category followed by its sub-categories, then "Other".
  const categoryRows = ((categoriesRes.data ?? []) as Array<{ id: string; name: string; parent_id: string | null; sort_order: number }>).map(
    (c) => ({ ...c, sort_order: num(c.sort_order) }),
  );
  const known = new Set(categoryRows.map((c) => c.id));
  const byCategoryOrder = (a: { sort_order: number; name: string }, b: { sort_order: number; name: string }) =>
    a.sort_order - b.sort_order || byName(a.name, b.name);
  const ordered: Array<{ id: string; name: string }> = [];
  for (const top of categoryRows.filter((c) => !c.parent_id || !known.has(c.parent_id)).sort(byCategoryOrder)) {
    ordered.push(top);
    for (const child of categoryRows.filter((c) => c.parent_id === top.id).sort(byCategoryOrder)) ordered.push(child);
  }

  const dishesByCategory = new Map<string | null, MenuDish[]>();
  for (const dish of dishes) {
    const key = dish.category_id && known.has(dish.category_id) ? dish.category_id : null;
    const list = dishesByCategory.get(key) ?? [];
    list.push(dish);
    dishesByCategory.set(key, list);
  }
  const categories: MenuCategory[] = ordered
    .filter((c) => dishesByCategory.has(c.id))
    .map((c) => ({ id: c.id, name: c.name, dishes: dishesByCategory.get(c.id)! }));
  const other = dishesByCategory.get(null);
  if (other) categories.push({ id: null, name: categories.length > 0 ? "Other" : "Menu", dishes: other });

  return { categories, modifier_groups: modifierGroups, today };
}
