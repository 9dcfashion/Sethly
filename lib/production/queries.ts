import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import type { RecipeIngredientLine } from "./format";

/**
 * Server loaders for the production screen. Recipes are readable by every
 * member; production entries need inventory.view and outlet access (RLS).
 */

type Ctx = Pick<AppContext, "supabase" | "business">;

export interface ProductionItem {
  id: string;
  name: string;
  unitCode: string;
  /** The recipe used for one item (own, else the main item's). Empty = no recipe: it just goes into stock. */
  recipe: RecipeIngredientLine[];
  /** Made at this outlet before (most recent first ranks higher). */
  madeBefore: boolean;
}

interface RecipeRow {
  product_id: string;
  ingredient_id: string;
  quantity: number | string;
  unit_code: string;
}

/**
 * What a bakery makes: stock items with a recipe, plus anything made at this
 * outlet in the last 60 days. Items made before come first, then by name.
 */
export async function loadProductionItems(ctx: Ctx, outletId: string): Promise<ProductionItem[]> {
  const since = new Date(Date.now() - 60 * 86_400_000).toISOString();
  const [recipes, recent] = await Promise.all([
    ctx.supabase
      .from("recipe_items")
      .select("product_id, ingredient_id, quantity, unit_code")
      .eq("business_id", ctx.business.id)
      .limit(5000),
    ctx.supabase
      .from("production_items")
      .select("product_id, entry:production_entries!inner(outlet_id, created_at)")
      .eq("business_id", ctx.business.id)
      .eq("entry.outlet_id", outletId)
      .gte("entry.created_at", since)
      .limit(2000),
  ]);
  const recipeRows = (recipes.data ?? []) as RecipeRow[];
  const ingredientIds = [...new Set(recipeRows.map((r) => r.ingredient_id))];
  const ingredients = new Map<string, { name: string; unit_code: string }>();
  for (let i = 0; i < ingredientIds.length; i += 300) {
    const { data } = await ctx.supabase
      .from("products")
      .select("id, name, unit_code")
      .eq("business_id", ctx.business.id)
      .in("id", ingredientIds.slice(i, i + 300));
    for (const row of (data ?? []) as { id: string; name: string; unit_code: string }[]) ingredients.set(row.id, row);
  }
  const byProduct = new Map<string, RecipeIngredientLine[]>();
  for (const r of recipeRows) {
    const ingredient = ingredients.get(r.ingredient_id);
    if (!ingredient) continue;
    const list = byProduct.get(r.product_id) ?? [];
    list.push({ ingredientId: r.ingredient_id, name: ingredient.name, quantity: String(r.quantity), unit: r.unit_code, stockUnit: ingredient.unit_code });
    byProduct.set(r.product_id, list);
  }
  const madeBefore = new Set(((recent.data ?? []) as { product_id: string }[]).map((r) => r.product_id));
  const candidateIds = [...new Set([...byProduct.keys(), ...madeBefore])];
  if (candidateIds.length === 0) return [];

  // Recipes can sit on a main item with sizes; the sizes that track stock are what gets made.
  type Row = { id: string; name: string; unit_code: string; variant_of: string | null; track_inventory: boolean; is_active: boolean; has_variants: boolean };
  const products = new Map<string, Row>();
  for (let i = 0; i < candidateIds.length; i += 100) {
    const ids = candidateIds.slice(i, i + 100).join(",");
    const { data } = await ctx.supabase
      .from("products")
      .select("id, name, unit_code, variant_of, track_inventory, is_active, has_variants")
      .eq("business_id", ctx.business.id)
      .or(`id.in.(${ids}),variant_of.in.(${ids})`)
      .limit(1000);
    for (const row of (data ?? []) as Row[]) products.set(row.id, row);
  }
  const items: ProductionItem[] = [];
  for (const p of [...products.values()] as Array<{ id: string; name: string; unit_code: string; variant_of: string | null; track_inventory: boolean; is_active: boolean; has_variants: boolean }>) {
    if (!p.track_inventory || !p.is_active || p.has_variants) continue;
    const recipe = byProduct.get(p.id) ?? (p.variant_of ? byProduct.get(p.variant_of) : undefined) ?? [];
    if (recipe.length === 0 && !madeBefore.has(p.id)) continue;
    items.push({ id: p.id, name: p.name, unitCode: p.unit_code, recipe, madeBefore: madeBefore.has(p.id) });
  }
  return items.sort((a, b) => Number(b.madeBefore) - Number(a.madeBefore) || a.name.localeCompare(b.name));
}

export interface ProductionEntryRow {
  id: string;
  entry_no: number;
  outlet_name: string;
  status: "posted" | "cancelled";
  note: string | null;
  created_at: string;
  items: { product_name: string; quantity: string; unit_code: string; line_no: number }[];
}

/** Entries at the outlet today, newest first. */
export async function loadTodayProduction(ctx: Ctx, outletId: string): Promise<ProductionEntryRow[]> {
  const today = istDateString();
  const { data } = await ctx.supabase
    .from("production_entries")
    .select("id, entry_no, outlet_name, status, note, created_at, items:production_items(product_name, quantity, unit_code, line_no)")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .gte("created_at", `${today}T00:00:00+05:30`)
    .order("created_at", { ascending: false })
    .limit(50);
  return ((data ?? []) as unknown as ProductionEntryRow[]).map((e) => ({ ...e, items: [...(e.items ?? [])].sort((a, b) => a.line_no - b.line_no) }));
}

export interface ProductionDetail extends ProductionEntryRow {
  outlet_id: string;
  cancelled_at: string | null;
  cancel_reason: string | null;
  movements: { product_id: string; quantity_delta: string; movement_type: string; product: { name: string; unit_code: string } | null }[];
}

export async function loadProduction(ctx: Ctx & Pick<AppContext, "can">, id: string): Promise<ProductionDetail | null> {
  const { data } = await ctx.supabase
    .from("production_entries")
    .select("id, entry_no, outlet_id, outlet_name, status, note, created_at, cancelled_at, cancel_reason, items:production_items(product_name, quantity, unit_code, line_no)")
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  if (!data) return null;
  const entry = data as unknown as Omit<ProductionDetail, "movements">;
  const { data: moves } = await ctx.supabase
    .from("stock_movements")
    .select("product_id, quantity_delta, movement_type, product:products(name, unit_code)")
    .eq("business_id", ctx.business.id)
    .eq("source_table", "production_entries")
    .eq("source_id", id)
    .order("created_at");
  return {
    ...entry,
    items: [...(entry.items ?? [])].sort((a, b) => a.line_no - b.line_no),
    movements: ((moves ?? []) as unknown as ProductionDetail["movements"]).map((m) => ({ ...m, quantity_delta: String(m.quantity_delta) })),
  };
}
