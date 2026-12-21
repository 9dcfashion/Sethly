import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { itemDisplayName } from "@/lib/restaurant/labels";
import { loadPacks } from "@/lib/retail/queries";
import type { PosBatch } from "@/lib/batches/till";
import type { CatalogProduct } from "./types";

/**
 * Loads the POS catalog for one outlet: active products with their price, tax,
 * unit and stock. Used by the POS page and by the "Refresh catalog" action, so
 * the screen and the offline snapshot always have the same shape.
 */

const PAGE = 1000; // PostgREST returns at most 1000 rows per request by default
const MAX_PAGES = 20;

interface ProductRow {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  hsn_code: string | null;
  unit_code: string;
  gst_rate: number;
  cess_rate: number;
  sale_price_paise: number;
  sale_price_exact_paise?: number | string | null;
  price_includes_tax: boolean;
  track_inventory: boolean;
  image_path: string | null;
  mrp_paise: number | null;
  /** Set on a size of a dish ("Large"); null for everything else. */
  variant_label: string | null;
  // Retail extras (lib/retail).
  category_id: string | null;
  gst_slab: "apparel" | null;
  tare_grams: number | null;
  scale_code: string | null;
  variant_of: string | null;
  variant_size: string | null;
  variant_colour: string | null;
  is_style: boolean;
  /** Specialist trades (lib/trade). */
  track_serials?: boolean;
  is_kit?: boolean;
  /** Pharmacy till (20261221070100). */
  track_batches?: boolean;
  requires_prescription?: boolean;
  /** A menu dish: a café's bill sends it to the kitchen (wave 3). */
  is_menu_item?: boolean;
}

async function loadProducts(ctx: AppContext): Promise<ProductRow[]> {
  const rows: ProductRow[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await ctx.supabase
      .from("products")
      .select("id, name, sku, barcode, hsn_code, unit_code, gst_rate, cess_rate, sale_price_paise, sale_price_exact_paise, mrp_paise, price_includes_tax, track_inventory, image_path, variant_label, category_id, gst_slab, tare_grams, scale_code, variant_of, variant_size, variant_colour, is_style, track_serials, is_kit, track_batches, requires_prescription, is_menu_item")
      .eq("business_id", ctx.business.id)
      .eq("is_active", true)
      // Second-hand pieces are sold one by one under the margin scheme (Serials & vouchers → Old items).
      .eq("is_second_hand", false)
      // A dish with sizes is only a menu card; each size is sold as its own product.
      // A style (clothing sizes/colours) comes along: it opens the size grid in billing.
      .or("has_variants.eq.false,is_style.eq.true")
      .order("name", { ascending: true })
      .order("id", { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(`Could not load products: ${error.message}`);
    const batch = (data ?? []) as ProductRow[];
    rows.push(...batch);
    if (batch.length < PAGE) break;
  }
  return rows;
}

async function loadStock(ctx: AppContext, outletId: string): Promise<Map<string, number>> {
  const stock = new Map<string, number>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await ctx.supabase
      .from("stock_levels")
      .select("product_id, quantity")
      .eq("business_id", ctx.business.id)
      .eq("outlet_id", outletId)
      .order("product_id", { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(`Could not load stock: ${error.message}`);
    const batch = (data ?? []) as Array<{ product_id: string; quantity: number }>;
    for (const row of batch) stock.set(row.product_id, Number(row.quantity));
    if (batch.length < PAGE) break;
  }
  return stock;
}

/** Batches with stock at the outlet, for products the till sells by batch. */
async function loadBatches(ctx: AppContext, outletId: string): Promise<Map<string, PosBatch[]>> {
  const out = new Map<string, PosBatch[]>();
  const { data, error } = await ctx.supabase.rpc("pos_batches", { p_outlet_id: outletId });
  if (error) {
    console.error("[pos] could not load batches", error.message);
    return out;
  }
  for (const r of (data ?? []) as Array<{
    batch_id: string;
    product_id: string;
    batch_no: string | null;
    expiry_date: string | null;
    mrp_paise: number | null;
    sale_mrp_paise: number | null;
    unit_factor: number | string;
    remaining_qty: number | string;
  }>) {
    const list = out.get(r.product_id) ?? [];
    list.push({
      id: r.batch_id,
      batchNo: r.batch_no,
      expiry: r.expiry_date,
      mrpPaise: r.mrp_paise === null ? null : Number(r.mrp_paise),
      saleMrpPaise: r.sale_mrp_paise === null ? null : Number(r.sale_mrp_paise),
      unitFactor: Number(r.unit_factor) || 1,
      remaining: Number(r.remaining_qty),
    });
    out.set(r.product_id, list);
  }
  return out;
}

/** How many of each kit the components in stock make (components without stock tracking do not limit it). */
async function loadKitStock(ctx: AppContext, products: ProductRow[], stock: Map<string, number>): Promise<Map<string, number>> {
  const kitIds = products.filter((p) => p.is_kit).map((p) => p.id);
  const result = new Map<string, number>();
  if (kitIds.length === 0) return result;
  const { data } = await ctx.supabase
    .from("kit_components")
    .select("kit_id, component_id, quantity, component:products!kit_components_component_id_fkey(track_inventory)")
    .in("kit_id", kitIds);
  for (const row of (data ?? []) as unknown as Array<{ kit_id: string; component_id: string; quantity: number; component: { track_inventory: boolean } | null }>) {
    if (!row.component?.track_inventory || Number(row.quantity) <= 0) continue;
    const can = Math.max(0, Math.floor((stock.get(row.component_id) ?? 0) / Number(row.quantity)));
    result.set(row.kit_id, Math.min(result.get(row.kit_id) ?? can, can));
  }
  return result;
}

export async function loadPosCatalog(ctx: AppContext, outletId: string): Promise<CatalogProduct[]> {
  if (!ctx.can("products.view")) return [];
  const showStock = ctx.can("inventory.view");
  const [unitsResult, products, stock, packs, batches] = await Promise.all([
    ctx.supabase.from("units").select("code, allow_decimal"),
    loadProducts(ctx),
    showStock ? loadStock(ctx, outletId) : Promise.resolve(new Map<string, number>()),
    loadPacks(ctx.supabase, ctx.business.id),
    showStock ? loadBatches(ctx, outletId) : Promise.resolve(new Map<string, PosBatch[]>()),
  ]);
  const styles = new Set(products.filter((p) => p.is_style).map((p) => p.id));
  const kitStock = await loadKitStock(ctx, products, stock);
  const decimalUnits = new Set(
    ((unitsResult.data ?? []) as Array<{ code: string; allow_decimal: boolean }>).filter((u) => u.allow_decimal).map((u) => u.code),
  );
  return products.map((p) => ({
    id: p.id,
    // A size is its own product; its name goes on the bill, so it carries the size ("Cold coffee (Large)").
    name: itemDisplayName(p),
    sku: p.sku,
    barcode: p.barcode,
    hsn_code: p.hsn_code,
    unit_code: p.unit_code,
    allow_decimal: decimalUnits.has(p.unit_code),
    gst_rate: Number(p.gst_rate),
    cess_rate: Number(p.cess_rate),
    sale_price_paise: Number(p.sale_price_paise),
    sale_price_exact_paise: p.sale_price_exact_paise == null ? null : Number(p.sale_price_exact_paise),
    price_includes_tax: p.price_includes_tax,
    track_inventory: p.track_inventory,
    // No stock row yet means nothing has been received: zero, not unknown.
    stock: showStock && p.track_inventory ? (stock.get(p.id) ?? 0) : null,
    image_path: p.image_path,
    mrp_paise: p.mrp_paise === null ? null : Number(p.mrp_paise),
    // Retail extras: offers by category, the clothing slab, box sizes, weighing, sizes/colours.
    category_id: p.category_id,
    gst_slab: p.gst_slab,
    packs: packs.get(p.id),
    tare_grams: p.tare_grams,
    scale_code: p.scale_code,
    is_style: p.is_style,
    style_id: p.variant_of && styles.has(p.variant_of) ? p.variant_of : null,
    variant_size: p.variant_size,
    variant_colour: p.variant_colour,
    // A size of a style is picked from the style's grid (or scanned), not listed on its own.
    search_hidden: !!p.variant_of && styles.has(p.variant_of),
    ...(p.track_serials ? { track_serials: true } : {}),
    ...(p.is_kit ? kitFields(p.id) : {}),
    // Pharmacy till: the batches on the shelf (first expiry first) and Schedule H.
    ...(p.track_batches && batches.has(p.id) ? { batches: batches.get(p.id) } : {}),
    ...(p.requires_prescription ? { requires_prescription: true } : {}),
    // Café counter (wave 3): menu dishes on a bill go to the kitchen, shelf goods do not.
    kitchen: !!p.is_menu_item,
  }));

  /** A kit has no stock of its own: it shows (and stops at) how many its components make. */
  function kitFields(id: string): Pick<CatalogProduct, "is_kit" | "track_inventory" | "stock"> {
    const makes = kitStock.get(id);
    return showStock && makes !== undefined ? { is_kit: true, track_inventory: true, stock: makes } : { is_kit: true, track_inventory: false, stock: null };
  }
}
