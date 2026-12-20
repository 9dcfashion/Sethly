import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { HappyHourRule } from "./happy-hour";

/**
 * Server loaders for the café screens (wave 2). Read with the signed-in user's
 * client, so RLS decides what is visible.
 */

type Ctx = Pick<AppContext, "supabase" | "business" | "can">;

/** Every happy hour of the business, active first. */
export async function loadHappyHours(ctx: Ctx): Promise<HappyHourRule[]> {
  const { data, error } = await ctx.supabase
    .from("price_rules")
    .select("id, name, outlet_id, percent_off, starts_at, ends_at, days, product_ids, category_ids, is_active")
    .eq("business_id", ctx.business.id)
    .order("is_active", { ascending: false })
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) throw new Error("Could not load the happy hours. Please try again.");
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    name: String(r.name ?? ""),
    outlet_id: (r.outlet_id as string | null) ?? null,
    percent_off: Number(r.percent_off ?? 0),
    starts_at: String(r.starts_at ?? "").slice(0, 5),
    ends_at: String(r.ends_at ?? "").slice(0, 5),
    days: ((r.days as number[] | null) ?? []).map(Number),
    product_ids: (r.product_ids as string[] | null) ?? [],
    category_ids: (r.category_ids as string[] | null) ?? [],
    is_active: r.is_active === true,
  }));
}

export interface RulePickDish {
  id: string;
  name: string;
  category_id: string | null;
  price_paise: number;
}

/** Dishes and sections a happy hour can cover. */
export async function loadRuleTargets(ctx: Ctx): Promise<{ dishes: RulePickDish[]; categories: Array<{ id: string; name: string }> }> {
  const [dishes, categories] = await Promise.all([
    ctx.supabase
      .from("products")
      .select("id, name, category_id, sale_price_paise")
      .eq("business_id", ctx.business.id)
      .eq("is_menu_item", true)
      .eq("is_active", true)
      .is("variant_of", null)
      .order("name", { ascending: true })
      .limit(2000),
    ctx.supabase.from("product_categories").select("id, name").eq("business_id", ctx.business.id).order("name", { ascending: true }).limit(500),
  ]);
  const list = ((dishes.data ?? []) as Array<{ id: string; name: string; category_id: string | null; sale_price_paise: number }>).map((d) => ({
    id: d.id,
    name: d.name,
    category_id: d.category_id,
    price_paise: Number(d.sale_price_paise),
  }));
  // Only sections with dishes in them: a "Both" shop's "Shelf" or "Ingredients" is not a happy-hour choice.
  const used = new Set(list.map((d) => d.category_id).filter(Boolean));
  return {
    dishes: list,
    categories: ((categories.data ?? []) as Array<{ id: string; name: string }>).filter((c) => used.has(c.id)),
  };
}

export interface ShelfPriceItem {
  id: string;
  name: string;
  sale_price_paise: number;
  served_price_paise: number | null;
  gst_rate: number;
}

/** Shelf goods (not menu dishes) with their shelf and table prices. */
export async function loadShelfPrices(ctx: Ctx): Promise<ShelfPriceItem[]> {
  if (!ctx.can("products.view")) return [];
  const { data } = await ctx.supabase
    .from("products")
    .select("id, name, sale_price_paise, served_price_paise, gst_rate")
    .eq("business_id", ctx.business.id)
    .eq("is_menu_item", false)
    .eq("is_active", true)
    .eq("has_variants", false)
    .order("name", { ascending: true })
    .limit(2000);
  return ((data ?? []) as Array<Record<string, unknown>>).map((p) => ({
    id: String(p.id),
    name: String(p.name ?? ""),
    sale_price_paise: Number(p.sale_price_paise ?? 0),
    served_price_paise: p.served_price_paise === null || p.served_price_paise === undefined ? null : Number(p.served_price_paise),
    gst_rate: Number(p.gst_rate ?? 0),
  }));
}

/** Each outlet's "shelf goods on a dine-in order are served at the table" setting. */
export async function loadShelfServedDefaults(ctx: Ctx, outletIds: readonly string[]): Promise<Record<string, boolean>> {
  if (outletIds.length === 0) return {};
  const { data } = await ctx.supabase.from("outlets").select("id, shelf_served_default").eq("business_id", ctx.business.id).in("id", [...outletIds]);
  return Object.fromEntries(((data ?? []) as Array<{ id: string; shelf_served_default: boolean | null }>).map((o) => [o.id, o.shelf_served_default === true]));
}

export interface KitchenIssue {
  id: string;
  order_id: string;
  name: string;
  quantity: number;
  reason: string | null;
  at: string;
}

/** Dishes the kitchen could not make that no waiter has seen yet (last day), by order. */
export async function loadKitchenIssues(ctx: Ctx, outletId: string): Promise<Record<string, KitchenIssue[]>> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await ctx.supabase
    .from("order_items")
    .select("id, order_id, name, variant_label, quantity, kitchen_issue, kitchen_issue_at")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .not("kitchen_issue_at", "is", null)
    .is("kitchen_issue_seen_at", null)
    .gte("kitchen_issue_at", since)
    .order("kitchen_issue_at", { ascending: true })
    .limit(200);
  if (error) return {};
  const out: Record<string, KitchenIssue[]> = {};
  for (const r of (data ?? []) as Array<Record<string, unknown>>) {
    const orderId = String(r.order_id);
    const name = [r.name, r.variant_label].filter((v) => typeof v === "string" && v.trim()).join(" ");
    (out[orderId] ??= []).push({
      id: String(r.id),
      order_id: orderId,
      name,
      quantity: Number(r.quantity ?? 0),
      reason: (r.kitchen_issue as string | null) ?? null,
      at: String(r.kitchen_issue_at ?? ""),
    });
  }
  return out;
}

export interface DishWastageRow {
  id: string;
  created_at: string;
  outlet_id: string;
  name: string;
  quantity: number;
  reason: string | null;
  menu_value_paise: number;
  cost_paise: number | null;
  voided_by: string | null;
  approved_by: string | null;
}

/** Dishes cancelled after cooking in a period (the Wastage page). */
export async function loadDishWastage(
  ctx: Ctx,
  opts: { outletId: string | null; since: string; until: string },
): Promise<DishWastageRow[]> {
  let query = ctx.supabase
    .from("dish_wastage")
    .select("id, created_at, outlet_id, name, quantity, reason, menu_value_paise, cost_paise, voided_by, approved_by")
    .eq("business_id", ctx.business.id)
    .gte("created_at", opts.since)
    .lt("created_at", opts.until);
  if (opts.outletId) query = query.eq("outlet_id", opts.outletId);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(200);
  if (error) return [];
  const rows = (data ?? []) as Array<Record<string, unknown>>;
  const ids = [...new Set(rows.flatMap((r) => [r.voided_by, r.approved_by]).filter((v): v is string => typeof v === "string"))];
  const names = new Map<string, string>();
  if (ids.length) {
    const { data: people } = await ctx.supabase.from("profiles").select("id, full_name, email").in("id", ids);
    for (const p of (people ?? []) as Array<{ id: string; full_name: string | null; email: string | null }>) names.set(p.id, p.full_name || p.email || "Team member");
  }
  return rows.map((r) => ({
    id: String(r.id),
    created_at: String(r.created_at),
    outlet_id: String(r.outlet_id),
    name: String(r.name ?? ""),
    quantity: Number(r.quantity ?? 0),
    reason: (r.reason as string | null) ?? null,
    menu_value_paise: Number(r.menu_value_paise ?? 0),
    cost_paise: r.cost_paise === null || r.cost_paise === undefined ? null : Number(r.cost_paise),
    voided_by: typeof r.voided_by === "string" ? (names.get(r.voided_by) ?? "Team member") : null,
    approved_by: typeof r.approved_by === "string" ? (names.get(r.approved_by) ?? "Team member") : null,
  }));
}
