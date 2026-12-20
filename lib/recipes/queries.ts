import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { PAGE_SIZE, pageRange } from "@/lib/list";
import { fetchAll } from "@/lib/products/queries";
import type { FoodType } from "@/lib/restaurant/types";
import type {
  FoodCostReport,
  RecipeEditorData,
  RecipeIngredient,
  RecipeLine,
  RecipeTarget,
  WastageItemOption,
  WastageRow,
} from "./types";
import { wastageValuePaise } from "./wastage";

/**
 * Server loaders for recipes, food cost and wastage. They read with the
 * signed-in user's client, so RLS applies: dishes and stock items need
 * `products.view`, purchase prices `products.view_cost`, wastage
 * `inventory.view` plus access to the outlet. Every query is also filtered by
 * business.
 */

type Ctx = Pick<AppContext, "supabase" | "business">;

export class RecipeLoadError extends Error {
  constructor(what = "this page") {
    super(`Could not load ${what}. Please refresh the page.`);
    this.name = "RecipeLoadError";
  }
}

/** product_costs embedded one-to-one: an object, or (older PostgREST) a one-item list, or null. */
function embeddedPrice(cost: unknown): number | null {
  const row = Array.isArray(cost) ? cost[0] : cost;
  if (!row || typeof row !== "object") return null;
  const value = (row as { purchase_price_paise?: unknown }).purchase_price_paise;
  return value === null || value === undefined ? null : Number(value);
}

// ── Recipe editor ────────────────────────────────────────────────────────────

const DISH_COLUMNS =
  "id, name, food_type, variant_of, variant_label, has_variants, is_active, is_menu_item, menu_sort, " +
  "sale_price_paise, price_includes_tax, gst_rate";

interface DishRow {
  id: string;
  name: string;
  food_type: FoodType | null;
  variant_of: string | null;
  variant_label: string | null;
  has_variants: boolean;
  is_active: boolean;
  is_menu_item: boolean;
  menu_sort: number;
  sale_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number;
}

const INGREDIENT_COLUMNS = "id, name, unit_code, is_active, track_inventory";

interface IngredientRow {
  id: string;
  name: string;
  unit_code: string;
  is_active: boolean;
  track_inventory: boolean;
  cost?: unknown;
}

function toIngredient(row: IngredientRow, showCost: boolean): RecipeIngredient {
  return {
    id: row.id,
    name: row.name,
    unit_code: row.unit_code,
    price_paise: showCost ? embeddedPrice(row.cost) : null,
    is_active: !!row.is_active,
    track_inventory: !!row.track_inventory,
  };
}

/**
 * Everything the recipe screen needs for a dish. Returns `{ sizeOf }` when the
 * id is a size (the screen then opens its main dish), or null when not found.
 */
export async function loadRecipeEditor(
  ctx: Ctx,
  dishId: string,
  opts: { showCost: boolean },
): Promise<RecipeEditorData | { sizeOf: string } | null> {
  const biz = ctx.business.id;
  const dishRes = await ctx.supabase.from("products").select(DISH_COLUMNS).eq("business_id", biz).eq("id", dishId).maybeSingle();
  if (dishRes.error) throw new RecipeLoadError("the dish");
  const dish = dishRes.data as unknown as DishRow | null;
  if (!dish) return null;
  if (dish.variant_of) return { sizeOf: dish.variant_of };

  // Sizes taken off the menu (kept only for old bills) are not shown.
  const sizesRes = await ctx.supabase
    .from("products")
    .select(DISH_COLUMNS)
    .eq("business_id", biz)
    .eq("variant_of", dish.id)
    .eq("is_menu_item", true)
    .limit(100);
  if (sizesRes.error) throw new RecipeLoadError("the dish");
  const sizes = ((sizesRes.data ?? []) as unknown as DishRow[]).sort(
    (a, b) => Number(a.menu_sort ?? 0) - Number(b.menu_sort ?? 0) || Number(a.sale_price_paise) - Number(b.sale_price_paise),
  );
  const hasSizes = dish.has_variants && sizes.length > 0;

  const asTarget = (p: DishRow, main: boolean): RecipeTarget => ({
    id: p.id,
    label: main ? (hasSizes ? "Same for every size" : p.name) : (p.variant_label ?? p.name),
    is_main: main,
    price_paise: main && hasSizes ? null : Number(p.sale_price_paise ?? 0),
    price_includes_tax: !!p.price_includes_tax,
    gst_rate: Number(p.gst_rate ?? 0),
    is_active: !!p.is_active,
  });
  const targets = [asTarget(dish, true), ...(hasSizes ? sizes.map((s) => asTarget(s, false)) : [])];
  const targetIds = targets.map((t) => t.id);

  const costColumns = opts.showCost ? `${INGREDIENT_COLUMNS}, cost:product_costs(purchase_price_paise)` : INGREDIENT_COLUMNS;
  const [recipeRes, ingredientRows] = await Promise.all([
    ctx.supabase
      .from("recipe_items")
      .select("product_id, ingredient_id, quantity, unit_code, created_at")
      .eq("business_id", biz)
      .in("product_id", targetIds)
      .order("created_at")
      .limit(50 * targetIds.length),
    fetchAll<IngredientRow>((from, to) =>
      ctx.supabase
        .from("products")
        .select(costColumns)
        .eq("business_id", biz)
        .eq("track_inventory", true)
        .eq("has_variants", false)
        .order("name")
        .order("id")
        .range(from, to) as unknown as PromiseLike<{ data: IngredientRow[] | null; error: { message: string } | null }>,
    ).catch(() => {
      throw new RecipeLoadError("the stock items");
    }),
  ]);
  if (recipeRes.error) throw new RecipeLoadError("the recipe");

  const recipes: Record<string, RecipeLine[]> = Object.fromEntries(targetIds.map((id) => [id, [] as RecipeLine[]]));
  for (const r of (recipeRes.data ?? []) as Array<{ product_id: string; ingredient_id: string; quantity: string | number; unit_code: string }>) {
    recipes[r.product_id]?.push({ ingredient_id: r.ingredient_id, quantity: trimQty(r.quantity), unit_code: r.unit_code });
  }

  // Items a recipe already uses but that are no longer offered (stock tracking switched off).
  const offered = new Map(ingredientRows.filter((r) => !targetIds.includes(r.id)).map((r) => [r.id, toIngredient(r, opts.showCost)]));
  const used = [...new Set(Object.values(recipes).flatMap((lines) => lines.map((l) => l.ingredient_id)))].filter((id) => !offered.has(id));
  if (used.length) {
    const extra = await ctx.supabase.from("products").select(costColumns).eq("business_id", biz).in("id", used);
    if (extra.error) throw new RecipeLoadError("the stock items");
    for (const row of (extra.data ?? []) as unknown as IngredientRow[]) offered.set(row.id, toIngredient(row, opts.showCost));
  }

  return {
    dish: { id: dish.id, name: dish.name, food_type: dish.food_type, has_sizes: hasSizes, is_menu_item: dish.is_menu_item },
    targets,
    recipes,
    ingredients: [...offered.values()],
  };
}

/** "200.0000" → "200", "0.2500" → "0.25". */
function trimQty(value: string | number): string {
  const s = String(value);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

// ── Food cost ────────────────────────────────────────────────────────────────

/** food_cost_report: per dish and totals. Needs reports.view and products.view_cost. */
export async function loadFoodCost(ctx: Ctx, opts: { from: string; to: string; outletId: string | null }): Promise<FoodCostReport> {
  const { data, error } = await ctx.supabase.rpc("food_cost_report", {
    p_business_id: ctx.business.id,
    p_outlet_id: opts.outletId,
    p_from: opts.from,
    p_to: opts.to,
  });
  if (error || !data) throw new RecipeLoadError("the food cost");
  const report = data as FoodCostReport;
  return { ...report, dishes: report.dishes ?? [] };
}

// ── Wastage ──────────────────────────────────────────────────────────────────

/** Start of an IST day as an instant, for created_at filters. */
function istDayStart(date: string): string {
  return `${date}T00:00:00+05:30`;
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

interface WastageRaw {
  id: string;
  created_at: string;
  outlet_id: string;
  product_id: string;
  quantity_delta: string | number;
  reason: string | null;
  note: string | null;
  created_by: string | null;
  product: { name: string; unit_code: string; cost?: unknown } | null;
}

/**
 * Wastage at the outlets the user can see (or one of them), newest first, for
 * IST dates from..to. `totalValuePaise` covers the whole period (not just the
 * page) and is null without products.view_cost.
 */
export async function loadWastage(
  ctx: Ctx,
  opts: { outletId: string | null; from: string; to: string; page: number; showCost: boolean },
): Promise<{ rows: WastageRow[]; total: number; totalValuePaise: number | null }> {
  const [from, to] = pageRange(opts.page, PAGE_SIZE);
  const productColumns = opts.showCost ? "product:products(name, unit_code, cost:product_costs(purchase_price_paise))" : "product:products(name, unit_code)";

  const since = istDayStart(opts.from);
  const until = istDayStart(nextDay(opts.to));

  let pageQuery = ctx.supabase
    .from("stock_movements")
    .select(`id, created_at, outlet_id, product_id, quantity_delta, reason, note, created_by, ${productColumns}`, { count: "exact" })
    .eq("business_id", ctx.business.id)
    .eq("movement_type", "wastage")
    .gte("created_at", since)
    .lt("created_at", until);
  if (opts.outletId) pageQuery = pageQuery.eq("outlet_id", opts.outletId);

  let valueQuery = ctx.supabase
    .from("stock_movements")
    .select("quantity_delta, product:products(cost:product_costs(purchase_price_paise))")
    .eq("business_id", ctx.business.id)
    .eq("movement_type", "wastage")
    .gte("created_at", since)
    .lt("created_at", until);
  if (opts.outletId) valueQuery = valueQuery.eq("outlet_id", opts.outletId);

  const [pageRes, valueRes] = await Promise.all([
    pageQuery.order("created_at", { ascending: false }).order("id", { ascending: false }).range(from, to),
    opts.showCost ? valueQuery.limit(5000) : Promise.resolve(null),
  ]);
  if (pageRes.error || valueRes?.error) throw new RecipeLoadError("the wastage");

  const raw = (pageRes.data ?? []) as unknown as WastageRaw[];
  const userIds = [...new Set(raw.map((r) => r.created_by).filter((v): v is string => !!v))];
  const names = new Map<string, string>();
  if (userIds.length) {
    const profiles = await ctx.supabase.from("profiles").select("id, full_name, email").in("id", userIds);
    for (const p of (profiles.data ?? []) as Array<{ id: string; full_name: string | null; email: string | null }>) {
      names.set(p.id, p.full_name || p.email || "");
    }
  }

  const rows = raw.map((r): WastageRow => {
    const quantity = String(r.quantity_delta).replace(/^-/, "");
    const price = opts.showCost ? embeddedPrice(r.product?.cost) : null;
    return {
      id: r.id,
      created_at: r.created_at,
      outlet_id: r.outlet_id,
      product_id: r.product_id,
      product_name: r.product?.name ?? "Item",
      unit_code: r.product?.unit_code ?? "",
      quantity: trimQty(quantity),
      reason: r.reason,
      note: r.note,
      by: r.created_by ? names.get(r.created_by) || "Team member" : null,
      value_paise: wastageValuePaise(quantity, price),
    };
  });

  let totalValuePaise: number | null = null;
  if (valueRes) {
    totalValuePaise = 0;
    for (const v of (valueRes.data ?? []) as unknown as Array<{ quantity_delta: string | number; product: { cost?: unknown } | null }>) {
      totalValuePaise += wastageValuePaise(String(v.quantity_delta), embeddedPrice(v.product?.cost)) ?? 0;
    }
  }

  return { rows, total: pageRes.count ?? 0, totalValuePaise };
}

/** Stock items that can be logged as wastage (active, stock tracked). */
export async function loadWastageItems(ctx: Ctx): Promise<WastageItemOption[]> {
  const rows = await fetchAll<WastageItemOption>((from, to) =>
    ctx.supabase
      .from("products")
      .select("id, name, unit_code")
      .eq("business_id", ctx.business.id)
      .eq("track_inventory", true)
      .eq("is_active", true)
      .eq("has_variants", false)
      .order("name")
      .order("id")
      .range(from, to) as unknown as PromiseLike<{ data: WastageItemOption[] | null; error: { message: string } | null }>,
  ).catch(() => {
    throw new RecipeLoadError("the stock items");
  });
  return rows;
}
