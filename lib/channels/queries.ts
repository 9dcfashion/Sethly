import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { ChannelPricing } from "./prices";
import type { BrandRow, ChannelPayoutLineRow, ChannelPayoutRow, ChannelRefundRow, PayoutOrder, SalesChannelRow } from "./types";

/**
 * Server loaders for online channels, brands and payouts. They read with the
 * signed-in user's client: RLS decides what is visible (channels and brands:
 * every member; payouts: reports.view).
 */

type Ctx = Pick<AppContext, "supabase" | "business" | "can">;

const CHANNEL_COLUMNS =
  "id, business_id, name, tax_by_operator, operator_name, operator_gstin, price_markup_percent, packing_charge_paise, " +
  "commission_percent, is_active, sort_order, kind, tcs_percent, tds_percent, fees_itc";
const BRAND_COLUMNS = "id, business_id, name, color, is_active, sort_order";
const PAYOUT_COLUMNS =
  "id, business_id, channel_id, outlet_id, period_from, period_to, paid_on, reference, orders_gross_paise, commission_paise, " +
  "commission_gst_paise, pg_fee_paise, pg_fee_gst_paise, ads_paise, ads_gst_paise, tds_paise, tcs_paise, refunds_paise, " +
  "other_deductions_paise, compensation_paise, net_paid_paise, status, settled_at, note, created_at, shipping_paise, " +
  "shipping_gst_paise, penalty_paise, penalty_gst_paise, fee_invoice_number, fee_bill_id";

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function toChannel(r: Record<string, unknown>): SalesChannelRow {
  const row = r as unknown as SalesChannelRow;
  return {
    ...row,
    price_markup_percent: num(row.price_markup_percent),
    packing_charge_paise: num(row.packing_charge_paise),
    commission_percent: num(row.commission_percent),
    sort_order: num(row.sort_order),
    kind: row.kind === "marketplace" ? "marketplace" : "food_app",
    tcs_percent: num(row.tcs_percent),
    tds_percent: num(row.tds_percent),
    fees_itc: row.fees_itc === true,
  };
}

const byOrderThenName = <T extends { sort_order: number; name: string }>(a: T, b: T) =>
  a.sort_order - b.sort_order || a.name.localeCompare(b.name, "en-IN", { sensitivity: "base" });

/** The business's apps, switched-on ones first (all of them with `includeInactive`). */
export async function loadChannels(ctx: Ctx, opts: { includeInactive?: boolean } = {}): Promise<SalesChannelRow[]> {
  let query = ctx.supabase.from("sales_channels").select(CHANNEL_COLUMNS).eq("business_id", ctx.business.id);
  if (!opts.includeInactive) query = query.eq("is_active", true);
  const { data, error } = await query.limit(100);
  if (error) throw new Error("Could not load the online channels. Please try again.");
  return ((data ?? []) as unknown as Record<string, unknown>[]).map(toChannel).sort(byOrderThenName);
}

export async function loadBrands(ctx: Ctx, opts: { includeInactive?: boolean } = {}): Promise<BrandRow[]> {
  let query = ctx.supabase.from("brands").select(BRAND_COLUMNS).eq("business_id", ctx.business.id);
  if (!opts.includeInactive) query = query.eq("is_active", true);
  const { data, error } = await query.limit(100);
  if (error) throw new Error("Could not load the brands. Please try again.");
  return ((data ?? []) as unknown as BrandRow[]).map((b) => ({ ...b, sort_order: num(b.sort_order) })).sort(byOrderThenName);
}

/** Exact app prices of a channel, by product id. */
export async function loadChannelPrices(ctx: Ctx, channelId: string): Promise<Map<string, number>> {
  const { data, error } = await ctx.supabase
    .from("sales_channel_prices")
    .select("product_id, price_paise")
    .eq("business_id", ctx.business.id)
    .eq("channel_id", channelId)
    .limit(5000);
  if (error) throw new Error("Could not load the app prices. Please try again.");
  return new Map(((data ?? []) as Array<{ product_id: string; price_paise: number }>).map((p) => [p.product_id, num(p.price_paise)]));
}

/** What the order screen needs to show app prices on the menu. Null when the channel is gone. */
export async function loadChannelPricing(ctx: Ctx, channelId: string): Promise<(ChannelPricing & { channel: SalesChannelRow }) | null> {
  const [channels, prices] = await Promise.all([loadChannels(ctx, { includeInactive: true }), loadChannelPrices(ctx, channelId)]);
  const channel = channels.find((c) => c.id === channelId);
  if (!channel) return null;
  return { channel, markupPercent: channel.price_markup_percent, prices };
}

export interface PricedDish {
  id: string;
  /** "Latte (Large)". */
  name: string;
  category_id: string | null;
  category: string | null;
  brand_id: string | null;
  sale_price_paise: number;
}

/** Orderable menu dishes (sizes, not their menu card), for the price list and brands. */
export async function loadMenuDishes(ctx: Ctx): Promise<{ dishes: PricedDish[]; categories: Array<{ id: string; name: string; brand_id: string | null }> }> {
  const [productsRes, categoriesRes] = await Promise.all([
    ctx.supabase
      .from("products")
      .select("id, name, variant_label, variant_of, has_variants, category_id, brand_id, sale_price_paise, menu_sort")
      .eq("business_id", ctx.business.id)
      .eq("is_menu_item", true)
      .eq("is_active", true)
      .order("menu_sort", { ascending: true })
      .limit(3000),
    ctx.supabase.from("product_categories").select("id, name, brand_id").eq("business_id", ctx.business.id).limit(1000),
  ]);
  if (productsRes.error || categoriesRes.error) throw new Error("Could not load the menu. Please try again.");
  const categories = ((categoriesRes.data ?? []) as Array<{ id: string; name: string; brand_id: string | null }>).sort((a, b) =>
    a.name.localeCompare(b.name, "en-IN"),
  );
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const rows = (productsRes.data ?? []) as Array<{
    id: string;
    name: string;
    variant_label: string | null;
    variant_of: string | null;
    has_variants: boolean;
    category_id: string | null;
    brand_id: string | null;
    sale_price_paise: number;
  }>;
  const parents = new Map(rows.map((r) => [r.id, r]));
  const dishes: PricedDish[] = rows
    .filter((r) => !r.has_variants && !rows.some((c) => c.variant_of === r.id))
    .map((r) => {
      const parent = r.variant_of ? parents.get(r.variant_of) : undefined;
      const category = r.category_id ?? parent?.category_id ?? null;
      const label = r.variant_label?.trim();
      return {
        id: r.id,
        name: parent ? `${parent.name}${label ? ` (${label})` : ""}` : r.name,
        category_id: category,
        category: category ? (categoryName.get(category) ?? null) : null,
        brand_id: r.brand_id ?? parent?.brand_id ?? null,
        sale_price_paise: num(r.sale_price_paise),
      };
    });
  return { dishes, categories };
}

/** The app and brand names of an order (for the KOT and the rider slip). Null for an ordinary order. */
export async function loadOrderChannelNames(
  ctx: Ctx,
  order: { sales_channel_id?: string | null; channel_order_ref?: string | null; brand_id?: string | null },
): Promise<{ name: string | null; ref: string | null; brand: string | null } | null> {
  if (!order.sales_channel_id && !order.brand_id) return null;
  const [channelRes, brandRes] = await Promise.all([
    order.sales_channel_id
      ? ctx.supabase.from("sales_channels").select("name").eq("business_id", ctx.business.id).eq("id", order.sales_channel_id).maybeSingle()
      : Promise.resolve({ data: null }),
    order.brand_id
      ? ctx.supabase.from("brands").select("name").eq("business_id", ctx.business.id).eq("id", order.brand_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  return {
    name: (channelRes.data as { name: string } | null)?.name ?? null,
    ref: order.channel_order_ref ?? null,
    brand: (brandRes.data as { name: string } | null)?.name ?? null,
  };
}

export async function loadPayouts(ctx: Ctx, opts: { channelId?: string | null; limit?: number } = {}): Promise<ChannelPayoutRow[]> {
  let query = ctx.supabase.from("channel_payouts").select(PAYOUT_COLUMNS).eq("business_id", ctx.business.id);
  if (opts.channelId) query = query.eq("channel_id", opts.channelId);
  const { data, error } = await query.order("period_to", { ascending: false }).order("created_at", { ascending: false }).limit(opts.limit ?? 50);
  if (error) throw new Error("Could not load the payouts. Please try again.");
  return ((data ?? []) as unknown as ChannelPayoutRow[]).map(toPayout);
}

function toPayout(p: ChannelPayoutRow): ChannelPayoutRow {
  const out = { ...p } as Record<string, unknown>;
  for (const key of Object.keys(out)) if (key.endsWith("_paise")) out[key] = num(out[key]);
  return out as unknown as ChannelPayoutRow;
}

export async function loadPayout(ctx: Ctx, id: string): Promise<{ payout: ChannelPayoutRow; lines: ChannelPayoutLineRow[] } | null> {
  const [payoutRes, linesRes] = await Promise.all([
    ctx.supabase.from("channel_payouts").select(PAYOUT_COLUMNS).eq("business_id", ctx.business.id).eq("id", id).maybeSingle(),
    ctx.supabase
      .from("channel_payout_lines")
      .select("id, payout_id, line_no, channel_order_ref, amount_paise, order_id")
      .eq("business_id", ctx.business.id)
      .eq("payout_id", id)
      .order("line_no", { ascending: true })
      .limit(5000),
  ]);
  if (payoutRes.error || linesRes.error) throw new Error("Could not load the payout. Please try again.");
  if (!payoutRes.data) return null;
  return {
    payout: toPayout(payoutRes.data as unknown as ChannelPayoutRow),
    lines: ((linesRes.data ?? []) as unknown as ChannelPayoutLineRow[]).map((l) => ({ ...l, amount_paise: num(l.amount_paise), line_no: num(l.line_no) })),
  };
}

/** Our orders of a channel for a period (channel_orders_for_payout). */
export async function loadPayoutOrders(
  ctx: Ctx,
  args: { channelId: string; outletId: string | null; from: string; to: string },
): Promise<PayoutOrder[]> {
  const { data, error } = await ctx.supabase.rpc("channel_orders_for_payout", {
    p_channel_id: args.channelId,
    p_outlet_id: args.outletId,
    p_from: args.from,
    p_to: args.to,
  });
  if (error) throw new Error(error.message || "Could not load the orders. Please try again.");
  return ((data ?? []) as PayoutOrder[]).map((o) => ({
    ...o,
    order_no: o.order_no === null || o.order_no === undefined ? null : num(o.order_no),
    total_paise: num(o.total_paise),
    billed_paise: num(o.billed_paise),
    credited_paise: num(o.credited_paise),
    app_refunded_paise: num(o.app_refunded_paise),
    taxable_paise: num(o.taxable_paise),
    expected_compensation_paise: num(o.expected_compensation_paise),
  }));
}

/** App refunds (and claims) recorded on one bill. */
export async function loadChannelRefunds(ctx: Ctx, opts: { invoiceId?: string; openClaims?: boolean } = {}): Promise<ChannelRefundRow[]> {
  let query = ctx.supabase
    .from("channel_refunds")
    .select("id, channel_id, invoice_id, credit_note_id, condition, claim_paise, claim_status, claim_paid_paise, claim_note, created_at")
    .eq("business_id", ctx.business.id);
  if (opts.invoiceId) query = query.eq("invoice_id", opts.invoiceId);
  if (opts.openClaims) query = query.eq("claim_status", "open");
  const { data, error } = await query.order("created_at", { ascending: false }).limit(200);
  if (error) return [];
  return ((data ?? []) as unknown as ChannelRefundRow[]).map((r) => ({ ...r, claim_paise: num(r.claim_paise), claim_paid_paise: num(r.claim_paid_paise) }));
}

export interface OpenClaim extends ChannelRefundRow {
  invoice_number: string;
  channel_order_ref: string | null;
  credit_note_number: string;
}

/** Claims against an app or a courier still waiting (damaged returns and the like). */
export async function loadOpenClaims(ctx: Ctx): Promise<OpenClaim[]> {
  const rows = await loadChannelRefunds(ctx, { openClaims: true });
  if (rows.length === 0) return [];
  const [bills, notes] = await Promise.all([
    ctx.supabase.from("sales_invoices").select("id, invoice_number, channel_order_ref").in("id", rows.map((r) => r.invoice_id)),
    ctx.supabase.from("credit_notes").select("id, credit_note_number").in("id", rows.map((r) => r.credit_note_id)),
  ]);
  const bill = new Map(((bills.data ?? []) as Array<{ id: string; invoice_number: string; channel_order_ref: string | null }>).map((b) => [b.id, b]));
  const note = new Map(((notes.data ?? []) as Array<{ id: string; credit_note_number: string }>).map((n) => [n.id, n.credit_note_number]));
  return rows.map((r) => ({
    ...r,
    invoice_number: bill.get(r.invoice_id)?.invoice_number ?? "",
    channel_order_ref: bill.get(r.invoice_id)?.channel_order_ref ?? null,
    credit_note_number: note.get(r.credit_note_id) ?? "",
  }));
}

/** Switched-on marketplaces, for the billing screen's "Online order" button. */
export async function loadMarketplaces(ctx: Ctx): Promise<Array<{ id: string; name: string }>> {
  try {
    return (await loadChannels(ctx)).filter((c) => c.kind === "marketplace").map((c) => ({ id: c.id, name: c.name }));
  } catch {
    return [];
  }
}

export interface ChannelPayoutTotals {
  count: number;
  covered_paise: number;
  fees_paise: number;
  fees_gst_paise: number;
  tds_paise: number;
  tcs_paise: number;
  other_paise: number;
  compensation_paise: number;
  received_paise: number;
}

export interface ChannelSalesRow {
  channel_id: string | null;
  name: string;
  kind?: "food_app" | "marketplace" | null;
  bills: number;
  /** Bills before credit notes. */
  gross_paise?: number;
  /** Credit notes dated in the period (returns, app refunds). */
  credit_paise?: number;
  app_refund_paise?: number;
  /** Net of credit notes. */
  total_paise: number;
  operator_paise: number;
  taxed_paise: number;
  /** Payouts paid in the period: what they covered, kept and paid. */
  payouts?: ChannelPayoutTotals | null;
  /** All outlets: sales not yet covered by a recorded payout (negative: the app will take it back). */
  unpaid_paise?: number | null;
}

export interface BrandSalesRow {
  brand_id: string | null;
  name: string;
  quantity: number;
  sales_paise: number;
  cost_paise: number | null;
}

/** Sales by channel (the 9(5) part apart) and by brand (channel_brand_sales). */
export async function loadChannelBrandSales(
  ctx: Ctx,
  args: { outletId: string | null; from: string; to: string },
): Promise<{ channels: ChannelSalesRow[]; brands: BrandSalesRow[] }> {
  const { data, error } = await ctx.supabase.rpc("channel_brand_sales", {
    p_business_id: ctx.business.id,
    p_outlet_id: args.outletId,
    p_from: args.from,
    p_to: args.to,
  });
  if (error) throw new Error(error.message || "Could not load the report. Please try again.");
  const r = (data ?? {}) as { channels?: ChannelSalesRow[]; brands?: BrandSalesRow[] };
  return {
    channels: (r.channels ?? []).map((c) => ({
      ...c,
      bills: num(c.bills),
      gross_paise: num(c.gross_paise ?? c.total_paise),
      credit_paise: num(c.credit_paise),
      app_refund_paise: num(c.app_refund_paise),
      total_paise: num(c.total_paise),
      operator_paise: num(c.operator_paise),
      taxed_paise: num(c.taxed_paise),
      payouts: c.payouts
        ? (Object.fromEntries(Object.entries(c.payouts).map(([k, v]) => [k, num(v)])) as unknown as ChannelPayoutTotals)
        : null,
      unpaid_paise: c.unpaid_paise === null || c.unpaid_paise === undefined ? null : num(c.unpaid_paise),
    })),
    brands: (r.brands ?? []).map((b) => ({ ...b, quantity: num(b.quantity), sales_paise: num(b.sales_paise), cost_paise: b.cost_paise === null ? null : num(b.cost_paise) })),
  };
}
