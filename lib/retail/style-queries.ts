import "server-only";
import { ActionError } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import type { StyleBlocker } from "./styles";

/**
 * Reads for size/colour styles (components/retail/style-panel.tsx and
 * lib/retail/style-actions.ts). Every query runs as the signed-in user (RLS)
 * and is scoped to the active business.
 */

type Ctx = Pick<AppContext, "supabase" | "business" | "memberships" | "can">;

/** A size/colour of a style, as the grid and the actions need it. */
export interface StyleVariantRow {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  sale_price_paise: number;
  mrp_paise: number | null;
  is_active: boolean;
  variant_size: string | null;
  variant_colour: string | null;
  variant_label: string | null;
  menu_sort: number;
  hsn_code: string | null;
  unit_code: string;
  gst_rate: number;
  cess_rate: number;
  gst_slab: string | null;
  category_id: string | null;
  price_includes_tax: boolean;
  /** Stock at the outlet asked for; null when stock was not loaded. */
  stock: number | null;
}

const VARIANT_COLUMNS =
  "id, name, sku, barcode, sale_price_paise, mrp_paise, is_active, variant_size, variant_colour, variant_label, menu_sort, hsn_code, unit_code, gst_rate, cess_rate, gst_slab, category_id, price_includes_tax";

/**
 * Every size/colour of a style (switched-off ones too), with stock at
 * `outletId` in the same request when it is given.
 */
export async function loadStyleVariants(ctx: Ctx, styleId: string, outletId: string | null): Promise<StyleVariantRow[]> {
  let query = ctx.supabase
    .from("products")
    .select(outletId ? `${VARIANT_COLUMNS}, stock_levels!stock_levels_product_id_fkey(quantity)` : VARIANT_COLUMNS)
    .eq("business_id", ctx.business.id)
    .eq("variant_of", styleId);
  if (outletId) query = query.eq("stock_levels.outlet_id", outletId);
  const { data, error } = await query.order("menu_sort", { ascending: true }).order("id", { ascending: true }).limit(500);
  if (error) throw new ActionError("Could not load the sizes of this style. Please try again.");
  type Raw = Omit<StyleVariantRow, "stock"> & { stock_levels?: Array<{ quantity: number | string }> };
  return ((data ?? []) as unknown as Raw[]).map(({ stock_levels: levels, ...v }) => ({
    ...v,
    sale_price_paise: Number(v.sale_price_paise),
    mrp_paise: v.mrp_paise === null ? null : Number(v.mrp_paise),
    menu_sort: Number(v.menu_sort ?? 0),
    gst_rate: Number(v.gst_rate),
    cess_rate: Number(v.cess_rate ?? 0),
    gst_slab: v.gst_slab ?? null,
    stock: outletId ? Number(levels?.[0]?.quantity ?? 0) : null,
  }));
}

/**
 * Why this product cannot become a style itself (empty = it can). Bills and
 * stock are only visible to users who see every bill and every outlet's stock
 * (RLS), so anyone else gets "unknown" and is offered a new style instead.
 */
export async function styleBlockers(ctx: Ctx, productId: string): Promise<StyleBlocker[]> {
  const biz = ctx.business.id;
  const member = ctx.memberships.find((m) => m.businessId === biz);
  const canSeeAll = !!member?.allOutlets && ctx.can("sales.view_all") && ctx.can("inventory.view");
  const none = Promise.resolve({ data: [] as unknown[], error: null });

  const [sales, moves, levels, packs] = await Promise.all([
    canSeeAll ? ctx.supabase.from("sales_invoice_items").select("id").eq("business_id", biz).eq("product_id", productId).limit(1) : none,
    canSeeAll ? ctx.supabase.from("stock_movements").select("id").eq("business_id", biz).eq("product_id", productId).limit(1) : none,
    canSeeAll
      ? ctx.supabase.from("stock_levels").select("product_id").eq("business_id", biz).eq("product_id", productId).neq("quantity", 0).limit(1)
      : none,
    ctx.supabase.from("product_units").select("id").eq("business_id", biz).eq("product_id", productId).limit(1),
  ]);
  if (sales.error || moves.error || levels.error || packs.error) {
    throw new ActionError("Could not check the bills and stock of this product. Please try again.");
  }

  const blockers: StyleBlocker[] = [];
  if (!canSeeAll) blockers.push("unknown");
  if ((sales.data ?? []).length > 0) blockers.push("sales");
  if ((moves.data ?? []).length > 0 || (levels.data ?? []).length > 0) blockers.push("stock");
  if ((packs.data ?? []).length > 0) blockers.push("packs");
  return blockers;
}
