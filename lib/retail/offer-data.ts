import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { categoryOptions, fetchAll, loadCategories } from "@/lib/products/queries";
import type { OfferLookup } from "./offer-describe";
import type { OfferRow } from "./queries";

type Ctx = Pick<AppContext, "supabase" | "business">;

/** What the offer form needs to pick items (kept small: it goes to the browser). */
export interface OfferPickProduct {
  id: string;
  name: string;
  sku: string | null;
  pricePaise: number;
  categoryId: string | null;
}

export interface OfferPickCategory {
  id: string;
  name: string;
  label: string;
  parentId: string | null;
}

interface ProductRow {
  id: string;
  name: string;
  sku: string | null;
  sale_price_paise: number | string;
  category_id: string | null;
}

const toPick = (p: ProductRow): OfferPickProduct => ({
  id: p.id,
  name: p.name,
  sku: p.sku,
  pricePaise: Number(p.sale_price_paise),
  categoryId: p.category_id,
});

const ID_CHUNK = 150;

/** Products by id (any state), for names of items already in offers. */
export async function loadProductsById(ctx: Ctx, ids: string[]): Promise<OfferPickProduct[]> {
  const unique = [...new Set(ids)];
  const out: OfferPickProduct[] = [];
  for (let i = 0; i < unique.length; i += ID_CHUNK) {
    const { data, error } = await ctx.supabase
      .from("products")
      .select("id, name, sku, sale_price_paise, category_id")
      .eq("business_id", ctx.business.id)
      .in("id", unique.slice(i, i + ID_CHUNK));
    if (error) throw new Error("Could not load the items of the offers. Please try again.");
    out.push(...((data ?? []) as ProductRow[]).map(toPick));
  }
  return out;
}

/** Every product id an offer mentions (items, combo items, the reward item). */
export function offerProductIds(row: Pick<OfferRow, "product_ids" | "combo_items" | "reward_product_id">): string[] {
  return [
    ...(row.product_ids ?? []),
    ...(row.combo_items ?? []).map((c) => c.product_id),
    ...(row.reward_product_id ? [row.reward_product_id] : []),
  ];
}

export async function loadPickCategories(ctx: Ctx): Promise<OfferPickCategory[]> {
  const categories = await loadCategories(ctx);
  const byId = new Map(categories.map((c) => [c.id, c]));
  return categoryOptions(categories).map((o) => ({
    id: o.id,
    name: byId.get(o.id)?.name ?? o.label,
    label: o.label,
    parentId: o.parent_id,
  }));
}

export function buildLookup(products: OfferPickProduct[], categories: OfferPickCategory[]): OfferLookup {
  return {
    products: new Map(products.map((p) => [p.id, { name: p.name, pricePaise: p.pricePaise }])),
    categories: new Map(categories.map((c) => [c.id, { name: c.name, parentId: c.parentId }])),
  };
}

/**
 * Everything the offer form needs: the items that can be billed (no menu cards
 * with sizes, no styles), categories, suppliers. `keepIds` adds items an offer
 * already uses even when they were switched off since, so their names show.
 */
export async function loadOfferFormData(
  ctx: Ctx,
  keep: { productIds?: string[]; vendorId?: string | null } = {},
): Promise<{
  products: OfferPickProduct[];
  categories: OfferPickCategory[];
  vendors: Array<{ id: string; name: string }>;
}> {
  const [active, categories, vendorRows] = await Promise.all([
    fetchAll<ProductRow>((from, to) =>
      ctx.supabase
        .from("products")
        .select("id, name, sku, sale_price_paise, category_id")
        .eq("business_id", ctx.business.id)
        .eq("is_active", true)
        // Dishes with sizes are menu cards; a clothing style is offered as a whole (all its sizes).
        .or("has_variants.eq.false,is_style.eq.true")
        .order("name", { ascending: true })
        .order("id")
        .range(from, to),
    ),
    loadPickCategories(ctx),
    ctx.supabase
      .from("vendors")
      .select("id, name, is_active")
      .eq("business_id", ctx.business.id)
      .order("name", { ascending: true })
      .limit(2000),
  ]);

  const products = active.map(toPick);
  const have = new Set(products.map((p) => p.id));
  const missing = (keep.productIds ?? []).filter((id) => !have.has(id));
  if (missing.length) products.push(...(await loadProductsById(ctx, missing)));

  const vendors = ((vendorRows.data ?? []) as Array<{ id: string; name: string; is_active: boolean }>)
    .filter((v) => v.is_active || v.id === keep.vendorId)
    .map((v) => ({ id: v.id, name: v.name }));

  return { products, categories, vendors };
}
