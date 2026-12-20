import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { PAGE_SIZE, pageRange } from "@/lib/list";

/**
 * Server loaders for the stock count screens. They read with the signed-in
 * user's client, so RLS decides what is visible (inventory.view + outlet
 * access; purchase prices only with products.view_cost).
 */

type Ctx = Pick<AppContext, "supabase" | "business" | "can">;

export interface CountProduct {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  unitCode: string;
  categoryId: string | null;
  /** Stock at the outlet right now, as a decimal string. */
  stock: string;
  /** Purchase price per unit before tax; null when unknown or hidden from this user. */
  costPaise: number | null;
  /** Box / carton sizes: counted as "5 boxes + 3" (D25). */
  packs?: Array<{ unitCode: string; factor: number }>;
}

const CHUNK = 1000;
/** A night count is a working list, not a report: beyond this, filter by category. */
export const COUNT_MAX_PRODUCTS = 5000;

/** Every active stock-tracked product with its stock at the outlet (and price, for those who may see it). */
export async function loadCountProducts(ctx: Ctx, outletId: string): Promise<{ products: CountProduct[]; truncated: boolean }> {
  const showCost = ctx.can("products.view_cost");
  const products: CountProduct[] = [];
  let truncated = false;
  for (let from = 0; from < COUNT_MAX_PRODUCTS; from += CHUNK) {
    const { data, error } = await ctx.supabase
      .from("products")
      .select(`id, name, sku, barcode, unit_code, category_id, stock_levels(quantity)${showCost ? ", product_costs(purchase_price_paise)" : ""}`)
      .eq("business_id", ctx.business.id)
      .eq("track_inventory", true)
      .eq("is_active", true)
      .eq("stock_levels.outlet_id", outletId)
      .order("name")
      .order("id")
      .range(from, from + CHUNK - 1);
    if (error) throw new Error("Could not load the stock. Please refresh the page.");
    const rows = (data ?? []) as unknown as Array<{
      id: string;
      name: string;
      sku: string | null;
      barcode: string | null;
      unit_code: string;
      category_id: string | null;
      stock_levels: { quantity: number | string }[] | null;
      product_costs?: { purchase_price_paise: number } | { purchase_price_paise: number }[] | null;
    }>;
    for (const r of rows) {
      const cost = Array.isArray(r.product_costs) ? r.product_costs[0] : r.product_costs;
      products.push({
        id: r.id,
        name: r.name,
        sku: r.sku,
        barcode: r.barcode,
        unitCode: r.unit_code,
        categoryId: r.category_id,
        stock: String(r.stock_levels?.[0]?.quantity ?? 0),
        costPaise: showCost && cost ? Number(cost.purchase_price_paise) : null,
      });
    }
    if (rows.length < CHUNK) break;
    if (from + CHUNK >= COUNT_MAX_PRODUCTS) truncated = true;
  }
  // Box / carton sizes, so a shelf is counted as cartons + pieces.
  const { data: packRows } = await ctx.supabase
    .from("product_units")
    .select("product_id, unit_code, factor")
    .eq("business_id", ctx.business.id)
    .eq("is_active", true)
    .order("factor", { ascending: false })
    .limit(5000);
  const packs = new Map<string, Array<{ unitCode: string; factor: number }>>();
  for (const u of (packRows ?? []) as Array<{ product_id: string; unit_code: string; factor: number | string }>) {
    packs.set(u.product_id, [...(packs.get(u.product_id) ?? []), { unitCode: u.unit_code, factor: Number(u.factor) }]);
  }
  for (const p of products) if (packs.has(p.id)) p.packs = packs.get(p.id);
  return { products, truncated };
}

/** Products made at the outlet today (production entries), for the bakery's "Made today" filter. */
export async function loadMadeToday(ctx: Ctx, outletId: string): Promise<string[]> {
  const today = istDateString();
  const { data } = await ctx.supabase
    .from("production_entries")
    .select("created_at, items:production_items(product_id)")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .eq("status", "posted")
    .gte("created_at", `${today}T00:00:00+05:30`)
    .limit(100);
  const ids = new Set<string>();
  for (const entry of (data ?? []) as Array<{ items: { product_id: string }[] | null }>) {
    for (const item of entry.items ?? []) ids.add(item.product_id);
  }
  return [...ids];
}

export interface CountListRow {
  id: string;
  count_no: number;
  outlet_name: string;
  note: string | null;
  line_count: number;
  created_at: string;
}

export async function loadCounts(ctx: Ctx, opts: { page: number; outletId?: string | null }): Promise<{ rows: CountListRow[]; total: number }> {
  const [from, to] = pageRange(opts.page, PAGE_SIZE);
  let query = ctx.supabase
    .from("stock_counts")
    .select("id, count_no, outlet_name, note, line_count, created_at", { count: "exact" })
    .eq("business_id", ctx.business.id);
  if (opts.outletId) query = query.eq("outlet_id", opts.outletId);
  const { data, count, error } = await query.order("created_at", { ascending: false }).range(from, to);
  if (error) throw new Error("Could not load the counts. Please refresh the page.");
  return { rows: (data ?? []) as CountListRow[], total: count ?? 0 };
}

export interface CountDetailLine {
  product_id: string;
  product_name: string;
  unit_code: string;
  system_qty: string;
  counted_qty: string;
  variance: string;
  reason: string;
  cost_paise: number | null;
  /** Wave 2 (D25): set aside to the bins, and how it was counted. */
  damaged_qty?: string;
  expired_qty?: string;
  count_detail?: Record<string, string | number> | null;
}

export interface CountDetail {
  id: string;
  count_no: number;
  outlet_id: string;
  outlet_name: string;
  note: string | null;
  line_count: number;
  created_at: string;
  created_by: string | null;
  lines: CountDetailLine[];
}

export async function loadCount(ctx: Ctx, id: string): Promise<CountDetail | null> {
  const { data, error } = await ctx.supabase
    .from("stock_counts")
    .select(
      "id, count_no, outlet_id, outlet_name, note, line_count, created_at, created_by, " +
        "lines:stock_count_items(line_no, product_id, product_name, unit_code, system_qty, counted_qty, variance, reason, damaged_qty, expired_qty, count_detail)",
    )
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  if (error) throw new Error("Could not load the count. Please refresh the page.");
  if (!data) return null;
  const row = data as unknown as Omit<CountDetail, "lines"> & {
    lines: Array<Omit<CountDetailLine, "cost_paise"> & { line_no: number }> | null;
  };
  const lines = [...(row.lines ?? [])].sort((a, b) => a.line_no - b.line_no);
  const costs = new Map<string, number>();
  if (ctx.can("products.view_cost") && lines.length > 0) {
    const { data: costRows } = await ctx.supabase
      .from("product_costs")
      .select("product_id, purchase_price_paise")
      .in("product_id", lines.map((l) => l.product_id));
    for (const c of (costRows ?? []) as { product_id: string; purchase_price_paise: number }[]) costs.set(c.product_id, Number(c.purchase_price_paise));
  }
  return {
    ...row,
    lines: lines.map((l) => ({
      product_id: l.product_id,
      product_name: l.product_name,
      unit_code: l.unit_code,
      system_qty: String(l.system_qty),
      counted_qty: String(l.counted_qty),
      variance: String(l.variance),
      reason: l.reason,
      cost_paise: costs.get(l.product_id) ?? null,
      damaged_qty: l.damaged_qty === undefined ? undefined : String(l.damaged_qty),
      expired_qty: l.expired_qty === undefined ? undefined : String(l.expired_qty),
      count_detail: l.count_detail ?? null,
    })),
  };
}
