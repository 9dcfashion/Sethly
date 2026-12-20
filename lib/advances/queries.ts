import "server-only";
import type { LineLeft } from "./sales-order";
import type { AppContext } from "@/lib/auth/context";
import { BUCKETS } from "@/lib/storage";
import { bookingEnd, istClock, istDay, reservationVisible } from "./format";
import { summariseMoney } from "./money";
import type {
  AdjustmentRow,
  AdvanceItemRow,
  AdvanceListRow,
  AdvanceMoney,
  AdvanceOrderRow,
  ChangeRow,
  MoneyMode,
  TableOption,
  VoucherRow,
} from "./types";

/**
 * Server loaders for pre-orders and bookings. All read with the signed-in user's
 * client, so RLS decides what is visible (outlet access and the read permissions).
 */

type Ctx = Pick<AppContext, "supabase" | "business">;

const ORDER_COLUMNS =
  "id, business_id, outlet_id, order_no, kind, supply_kind, status, customer_id, customer_name, customer_phone, customer_gstin, customer_address, due_at, ends_at, party_size, fulfilment, delivery_address, note, photo_path, service_gst_rate, estimate_paise, restaurant_order_id, invoice_id, delivered_at, cancelled_at, cancel_reason, client_uuid, created_by, created_at, updated_at";
const ITEM_COLUMNS =
  "id, order_id, line_no, product_id, description, hsn_code, quantity, unit_code, unit_price_paise, price_includes_tax, gst_rate, note, ship_to_customer_id, ship_to_state";
const VOUCHER_COLUMNS =
  "id, business_id, outlet_id, order_id, kind, voucher_number, financial_year, voucher_date, seller_gstin, seller_state_code, place_of_supply_state, is_inter_state, supply_kind, customer_name, customer_phone, customer_gstin, customer_address, description, mode, reference, amount_paise, gst_rate, taxable_paise, cgst_paise, sgst_paise, igst_paise, against_voucher_id, note, created_by, created_at";
const ADJUSTMENT_COLUMNS = "id, order_id, voucher_id, kind, invoice_id, amount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, adjusted_on, reversed_at";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight IST of the day `offset` days from today, as an ISO instant. */
function istMidnight(offset: number, now = Date.now()): string {
  return new Date(`${istDay(now + offset * DAY_MS)}T00:00:00+05:30`).toISOString();
}

async function moneyFor(ctx: Ctx, orderIds: readonly string[]): Promise<Record<string, AdvanceMoney>> {
  const result: Record<string, AdvanceMoney> = {};
  if (orderIds.length === 0) return result;
  const [vouchers, adjustments] = await Promise.all([
    ctx.supabase.from("advance_vouchers").select("order_id, kind, amount_paise").eq("business_id", ctx.business.id).in("order_id", orderIds),
    ctx.supabase
      .from("advance_adjustments")
      .select("order_id, kind, amount_paise, reversed_at")
      .eq("business_id", ctx.business.id)
      .in("order_id", orderIds),
  ]);
  const v = (vouchers.data ?? []) as Array<Pick<VoucherRow, "order_id" | "kind" | "amount_paise">>;
  const a = (adjustments.data ?? []) as Array<Pick<AdjustmentRow, "order_id" | "kind" | "amount_paise" | "reversed_at">>;
  for (const id of orderIds) {
    result[id] = summariseMoney(
      v.filter((x) => x.order_id === id),
      a.filter((x) => x.order_id === id),
    );
  }
  return result;
}

async function listRows(ctx: Ctx, orders: AdvanceOrderRow[]): Promise<AdvanceListRow[]> {
  const ids = orders.map((o) => o.id);
  if (ids.length === 0) return [];
  const [items, tables, money] = await Promise.all([
    ctx.supabase
      .from("advance_order_items")
      .select("order_id, line_no, description, quantity, unit_code, note")
      .eq("business_id", ctx.business.id)
      .in("order_id", ids)
      .order("line_no"),
    ctx.supabase
      .from("advance_order_tables")
      .select("order_id, table:dining_tables(name)")
      .eq("business_id", ctx.business.id)
      .in("order_id", ids),
    moneyFor(ctx, ids),
  ]);
  const itemRows = (items.data ?? []) as Array<Pick<AdvanceItemRow, "order_id" | "description" | "quantity" | "unit_code" | "note">>;
  const tableRows = (tables.data ?? []) as unknown as Array<{ order_id: string; table: { name: string } | null }>;
  return orders.map((o) => ({
    id: o.id,
    order_no: o.order_no,
    kind: o.kind,
    status: o.status,
    customer_name: o.customer_name,
    customer_phone: o.customer_phone,
    due_at: o.due_at,
    ends_at: o.ends_at,
    party_size: o.party_size,
    fulfilment: o.fulfilment,
    estimate_paise: Number(o.estimate_paise),
    note: o.note,
    photo_path: o.photo_path,
    items: itemRows.filter((i) => i.order_id === o.id),
    tables: tableRows.filter((t) => t.order_id === o.id && t.table).map((t) => (t.table as { name: string }).name),
    money: money[o.id] ?? summariseMoney([], []),
  }));
}

export type AdvanceView = "today" | "upcoming" | "bookings" | "done" | "cancelled";

export const ADVANCE_VIEWS: Array<{ value: AdvanceView; label: string }> = [
  { value: "today", label: "Today" },
  { value: "upcoming", label: "Coming up" },
  { value: "bookings", label: "Table bookings" },
  { value: "done", label: "Billed" },
  { value: "cancelled", label: "Cancelled" },
];

/** The list screen: one view at a time, earliest first for open orders, latest first for closed ones. */
export async function loadAdvanceList(
  ctx: Ctx,
  opts: { view: AdvanceView; outletId: string | null; page: number; pageSize: number },
): Promise<{ rows: AdvanceListRow[]; total: number }> {
  let q = ctx.supabase.from("advance_orders").select(ORDER_COLUMNS, { count: "exact" }).eq("business_id", ctx.business.id);
  if (opts.outletId) q = q.eq("outlet_id", opts.outletId);
  const tomorrow = istMidnight(1);
  switch (opts.view) {
    case "today":
      q = q.not("status", "in", "(delivered,cancelled)").lt("due_at", tomorrow).order("due_at", { ascending: true });
      break;
    case "upcoming":
      q = q.not("status", "in", "(delivered,cancelled)").gte("due_at", tomorrow).order("due_at", { ascending: true });
      break;
    case "bookings":
      q = q.eq("kind", "booking").not("status", "in", "(delivered,cancelled)").order("due_at", { ascending: true });
      break;
    case "done":
      q = q.eq("status", "delivered").order("delivered_at", { ascending: false });
      break;
    case "cancelled":
      q = q.eq("status", "cancelled").order("cancelled_at", { ascending: false });
      break;
  }
  const from = (opts.page - 1) * opts.pageSize;
  const { data, count, error } = await q.range(from, from + opts.pageSize - 1);
  if (error) return { rows: [], total: 0 };
  return { rows: await listRows(ctx, (data ?? []) as AdvanceOrderRow[]), total: count ?? 0 };
}

/** Counts for the view tabs (open orders only). */
export async function loadAdvanceCounts(ctx: Ctx, outletId: string | null): Promise<Partial<Record<AdvanceView, number>>> {
  const tomorrow = istMidnight(1);
  const base = () => {
    let q = ctx.supabase
      .from("advance_orders")
      .select("id", { count: "exact", head: true })
      .eq("business_id", ctx.business.id)
      .not("status", "in", "(delivered,cancelled)");
    if (outletId) q = q.eq("outlet_id", outletId);
    return q;
  };
  const [today, upcoming, bookings] = await Promise.all([
    base().lt("due_at", tomorrow),
    base().gte("due_at", tomorrow),
    base().eq("kind", "booking"),
  ]);
  return { today: today.count ?? 0, upcoming: upcoming.count ?? 0, bookings: bookings.count ?? 0 };
}

/** Open orders for the production list: anything late, today and tomorrow. */
export async function loadProduction(ctx: Ctx, outletId: string | null): Promise<AdvanceListRow[]> {
  let q = ctx.supabase
    .from("advance_orders")
    .select(ORDER_COLUMNS)
    .eq("business_id", ctx.business.id)
    .not("status", "in", "(delivered,cancelled)")
    .lt("due_at", istMidnight(2))
    .order("due_at", { ascending: true })
    .limit(200);
  if (outletId) q = q.eq("outlet_id", outletId);
  const { data, error } = await q;
  if (error) return [];
  return listRows(ctx, (data ?? []) as AdvanceOrderRow[]);
}

export interface AdvanceDetail {
  order: AdvanceOrderRow;
  items: AdvanceItemRow[];
  tables: TableOption[];
  vouchers: VoucherRow[];
  adjustments: AdjustmentRow[];
  changes: ChangeRow[];
  money: AdvanceMoney;
  invoiceNumber: string | null;
  restaurantOrder: { id: string; order_no: number; status: string } | null;
  photoUrl: string | null;
  /** The first receipt voucher: the reference used when the advance pays a bill. */
  firstReceipt: VoucherRow | null;
}

export async function loadAdvanceOrder(ctx: Ctx, id: string): Promise<AdvanceDetail | null> {
  const { data: order } = await ctx.supabase
    .from("advance_orders")
    .select(ORDER_COLUMNS)
    .eq("business_id", ctx.business.id)
    .eq("id", id)
    .maybeSingle<AdvanceOrderRow>();
  if (!order) return null;

  const [items, tables, vouchers, adjustments, changes, invoice, running, photo] = await Promise.all([
    ctx.supabase.from("advance_order_items").select(ITEM_COLUMNS).eq("order_id", id).order("line_no"),
    ctx.supabase.from("advance_order_tables").select("table:dining_tables(id, name, seats, area:dining_areas(name))").eq("order_id", id),
    ctx.supabase.from("advance_vouchers").select(VOUCHER_COLUMNS).eq("order_id", id).order("created_at"),
    ctx.supabase.from("advance_adjustments").select(ADJUSTMENT_COLUMNS).eq("order_id", id).order("created_at"),
    ctx.supabase.from("advance_order_changes").select("id, summary, created_by, created_at").eq("order_id", id).order("created_at", { ascending: false }).limit(50),
    order.invoice_id
      ? ctx.supabase.from("sales_invoices").select("invoice_number").eq("id", order.invoice_id).maybeSingle<{ invoice_number: string }>()
      : Promise.resolve({ data: null }),
    order.restaurant_order_id
      ? ctx.supabase.from("orders").select("id, order_no, status").eq("id", order.restaurant_order_id).maybeSingle<{ id: string; order_no: number; status: string }>()
      : Promise.resolve({ data: null }),
    order.photo_path ? ctx.supabase.storage.from(BUCKETS.orderPhotos).createSignedUrl(order.photo_path, 3600) : Promise.resolve({ data: null }),
  ]);

  const changeRows = (changes.data ?? []) as ChangeRow[];
  const people = [...new Set(changeRows.map((c) => c.created_by).filter((x): x is string => !!x))];
  const names: Record<string, string> = {};
  if (people.length > 0) {
    const { data } = await ctx.supabase.from("profiles").select("id, full_name").in("id", people);
    for (const p of (data ?? []) as Array<{ id: string; full_name: string | null }>) if (p.full_name) names[p.id] = p.full_name;
  }

  const voucherRows = ((vouchers.data ?? []) as VoucherRow[]).map((v) => ({ ...v, amount_paise: Number(v.amount_paise) }));
  const adjustmentRows = (adjustments.data ?? []) as AdjustmentRow[];
  const tableRows = (tables.data ?? []) as unknown as Array<{ table: { id: string; name: string; seats: number; area: { name: string } | null } | null }>;
  return {
    order: { ...order, estimate_paise: Number(order.estimate_paise) },
    items: (items.data ?? []) as AdvanceItemRow[],
    tables: tableRows.flatMap((t) => (t.table ? [{ id: t.table.id, name: t.table.name, seats: t.table.seats, area: t.table.area?.name ?? null }] : [])),
    vouchers: voucherRows,
    adjustments: adjustmentRows,
    changes: changeRows.map((c) => ({ ...c, by_name: c.created_by ? (names[c.created_by] ?? null) : null })),
    money: summariseMoney(voucherRows, adjustmentRows),
    invoiceNumber: (invoice.data as { invoice_number: string } | null)?.invoice_number ?? null,
    restaurantOrder: (running.data as { id: string; order_no: number; status: string } | null) ?? null,
    photoUrl: (photo.data as { signedUrl?: string } | null)?.signedUrl ?? null,
    firstReceipt: voucherRows.find((v) => v.kind === "receipt") ?? null,
  };
}

export async function loadVoucher(ctx: Ctx, id: string): Promise<{ voucher: VoucherRow; order: AdvanceOrderRow; against: VoucherRow | null; availablePaise: number } | null> {
  const { data: voucher } = await ctx.supabase
    .from("advance_vouchers")
    .select(VOUCHER_COLUMNS)
    .eq("business_id", ctx.business.id)
    .eq("id", id)
    .maybeSingle<VoucherRow>();
  if (!voucher) return null;
  const [order, against, money] = await Promise.all([
    ctx.supabase.from("advance_orders").select(ORDER_COLUMNS).eq("id", voucher.order_id).maybeSingle<AdvanceOrderRow>(),
    voucher.against_voucher_id
      ? ctx.supabase.from("advance_vouchers").select(VOUCHER_COLUMNS).eq("id", voucher.against_voucher_id).maybeSingle<VoucherRow>()
      : Promise.resolve({ data: null }),
    moneyFor(ctx, [voucher.order_id]),
  ]);
  if (!order.data) return null;
  return {
    voucher: { ...voucher, amount_paise: Number(voucher.amount_paise) },
    order: order.data as AdvanceOrderRow,
    against: (against.data as VoucherRow | null) ?? null,
    availablePaise: money[voucher.order_id]?.availablePaise ?? 0,
  };
}

/** Active tables of an outlet for the booking form. */
export async function loadTableOptions(ctx: Ctx, outletId: string): Promise<TableOption[]> {
  const { data } = await ctx.supabase
    .from("dining_tables")
    .select("id, name, seats, sort_order, area:dining_areas(name)")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .eq("is_active", true)
    .order("sort_order")
    .order("name");
  return ((data ?? []) as unknown as Array<{ id: string; name: string; seats: number; area: { name: string } | null }>).map((t) => ({
    id: t.id,
    name: t.name,
    seats: t.seats,
    area: t.area?.name ?? null,
  }));
}

// ── Orders board seam ───────────────────────────────────────────────────────

export interface BoardBooking {
  id: string;
  order_no: number;
  customer_name: string;
  party_size: number | null;
  due_at: string;
  label: string;
  tables: Array<{ id: string; name: string }>;
  advancePaise: number;
  seated: boolean;
}

/**
 * Today's open bookings at an outlet, for the orders board: a "Reserved 8:00 pm"
 * badge on their tables (from three hours before until they end) and a strip with
 * a "Seat now" button. An error just leaves them out.
 */
export async function loadBoardBookings(ctx: Ctx, outletId: string, now = Date.now()): Promise<{ bookings: BoardBooking[]; reserved: Record<string, string> }> {
  const { data, error } = await ctx.supabase
    .from("advance_orders")
    .select("id, order_no, customer_name, party_size, due_at, ends_at, status, restaurant_order_id")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .eq("kind", "booking")
    .not("status", "in", "(delivered,cancelled)")
    .gte("due_at", istMidnight(0, now))
    .lt("due_at", istMidnight(1, now))
    .order("due_at")
    .limit(50);
  if (error || !data || data.length === 0) return { bookings: [], reserved: {} };
  const rows = data as Array<Pick<AdvanceOrderRow, "id" | "order_no" | "customer_name" | "party_size" | "due_at" | "ends_at" | "status" | "restaurant_order_id">>;
  const ids = rows.map((r) => r.id);
  const [tables, money] = await Promise.all([
    ctx.supabase.from("advance_order_tables").select("order_id, table:dining_tables(id, name)").in("order_id", ids),
    moneyFor(ctx, ids),
  ]);
  const tableRows = (tables.data ?? []) as unknown as Array<{ order_id: string; table: { id: string; name: string } | null }>;
  const reserved: Record<string, string> = {};
  const bookings: BoardBooking[] = [];
  for (const r of rows) {
    if (new Date(bookingEnd(r.due_at, r.ends_at)).getTime() <= now) continue;
    const own = tableRows.filter((t) => t.order_id === r.id && t.table).map((t) => t.table as { id: string; name: string });
    const seated = r.status === "ready" && !!r.restaurant_order_id;
    const label = `Reserved ${istClock(r.due_at)}`;
    if (!seated && reservationVisible(r.due_at, r.ends_at, now)) for (const t of own) reserved[t.id] ??= label;
    bookings.push({
      id: r.id,
      order_no: r.order_no,
      customer_name: r.customer_name,
      party_size: r.party_size,
      due_at: r.due_at,
      label,
      tables: own,
      advancePaise: money[r.id]?.availablePaise ?? 0,
      seated,
    });
  }
  return { bookings, reserved };
}

// ── Table settle seam ───────────────────────────────────────────────────────

export interface OrderAdvance {
  bookingId: string;
  bookingNo: number;
  voucherNumber: string;
  availablePaise: number;
}

/**
 * The advance of the booking a restaurant order was opened from (null when there
 * is none or nothing is left). The settle screen takes it off the bill; the
 * settle action re-reads it before posting.
 */
export async function loadOrderAdvance(ctx: Ctx, restaurantOrderId: string): Promise<OrderAdvance | null> {
  const { data } = await ctx.supabase
    .from("advance_orders")
    .select("id, order_no, status")
    .eq("business_id", ctx.business.id)
    .eq("restaurant_order_id", restaurantOrderId)
    .neq("status", "cancelled")
    .order("created_at")
    .limit(1)
    .maybeSingle<{ id: string; order_no: number; status: string }>();
  if (!data) return null;
  const [money, receipt] = await Promise.all([
    moneyFor(ctx, [data.id]),
    ctx.supabase
      .from("advance_vouchers")
      .select("voucher_number")
      .eq("order_id", data.id)
      .eq("kind", "receipt")
      .order("created_at")
      .limit(1)
      .maybeSingle<{ voucher_number: string }>(),
  ]);
  const available = money[data.id]?.availablePaise ?? 0;
  if (available <= 0 || !receipt.data) return null;
  return { bookingId: data.id, bookingNo: data.order_no, voucherNumber: receipt.data.voucher_number, availablePaise: available };
}

// ── wave 2: deliveries in parts, bills of an order, failed refunds ──────────

export interface OrderProgress {
  lines: LineLeft[];
  bills: Array<{
    invoice_id: string;
    invoice_number: string;
    invoice_date: string;
    status: "posted" | "cancelled";
    total_paise: number;
    customer_name: string | null;
    place_of_supply_state: string;
  }>;
  refund_attempts: Array<{
    id: string;
    amount_paise: number;
    mode: MoneyMode;
    reason: string;
    created_at: string;
    resolved_at: string | null;
    resolved_mode: MoneyMode | null;
  }>;
  rest_closed_at: string | null;
  rest_closed_reason: string | null;
}

/** What is left to deliver on each line, the bills made from the order, failed refunds. */
export async function loadOrderProgress(ctx: Ctx, orderId: string): Promise<OrderProgress | null> {
  const { data, error } = await ctx.supabase.rpc("advance_order_lines_left", { p_order_id: orderId });
  if (error || !data) return null;
  const r = data as OrderProgress;
  return {
    ...r,
    lines: (r.lines ?? []).map((l) => ({ ...l, ordered: Number(l.ordered), delivered: Number(l.delivered), remaining: Number(l.remaining) })),
    bills: (r.bills ?? []).map((b) => ({ ...b, total_paise: Number(b.total_paise) })),
    refund_attempts: (r.refund_attempts ?? []).map((a) => ({ ...a, amount_paise: Number(a.amount_paise) })),
  };
}

/** Outlets this user can bill at under the same GSTIN as the order's outlet (the advance is per GSTIN). */
export function sameGstinOutlets(
  ctx: Pick<AppContext, "outlets" | "business">,
  orderOutletId: string,
): Array<{ id: string; name: string; gstin: string | null; state_code: string }> {
  const home = ctx.outlets.find((o) => o.id === orderOutletId);
  const gstinOf = (o: { gstin: string | null }) => o.gstin ?? ctx.business.gstin ?? null;
  const key = home ? gstinOf(home) : (ctx.business.gstin ?? null);
  return ctx.outlets.filter((o) => gstinOf(o) === key).map((o) => ({ id: o.id, name: o.name, gstin: o.gstin, state_code: o.state_code }));
}

/** Customers an order line can go to: the order's customer and the other members of their group. */
export async function loadShipToOptions(ctx: Ctx, customerId: string | null): Promise<Array<{ id: string; name: string; gstin: string | null; state_code: string | null }>> {
  if (!customerId) return [];
  const { data: member } = await ctx.supabase.from("customer_group_members").select("group_id").eq("customer_id", customerId).maybeSingle<{ group_id: string }>();
  if (!member) return [];
  const { data } = await ctx.supabase
    .from("customer_group_members")
    .select("customer:customers(id, name, gstin, state_code)")
    .eq("group_id", member.group_id);
  return ((data ?? []) as unknown as Array<{ customer: { id: string; name: string; gstin: string | null; state_code: string | null } | null }>)
    .flatMap((m) => (m.customer ? [m.customer] : []))
    .sort((a, b) => Number(b.id === customerId) - Number(a.id === customerId) || a.name.localeCompare(b.name));
}
