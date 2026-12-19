import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { fetchAll } from "@/lib/products/queries";
import type { CatalogProduct } from "@/lib/pos/types";
import type { FoodType, OrderChannel, OrderStatus, OrderType } from "@/lib/restaurant/types";
import { cancelReason, type CancelRow } from "./cancels";

/**
 * Server loaders for the "Both" counter: the shelf goods a café order can take,
 * and the cancelled dishes the kitchen has not seen. Read with the signed-in
 * user's client, so RLS decides (products need products.view, stock needs
 * inventory.view, order items need orders.take or kitchen.use and the outlet).
 */

type Ctx = Pick<AppContext, "supabase" | "business" | "can">;

/** Same look-back as the kitchen screen. */
const KITCHEN_WINDOW_MS = 24 * 60 * 60 * 1000;

interface ShelfRow {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  hsn_code: string | null;
  unit_code: string;
  gst_rate: number;
  cess_rate: number;
  sale_price_paise: number;
  mrp_paise: number | null;
  price_includes_tax: boolean;
  track_inventory: boolean;
  image_path: string | null;
}

/**
 * Shelf goods for the order screen: active products that are not menu dishes
 * (packed bread, cold drinks, sweets sold by weight), with the outlet's stock
 * when the user may see it. Same shape as the POS catalog, so the same search
 * and barcode rules apply. Empty when the user cannot see products.
 */
export async function loadShelfCatalog(ctx: Ctx, outletId: string): Promise<CatalogProduct[]> {
  if (!ctx.can("products.view")) return [];
  const showStock = ctx.can("inventory.view");
  const [rows, unitsRes, stockRows] = await Promise.all([
    fetchAll<ShelfRow>((from, to) =>
      ctx.supabase
        .from("products")
        .select("id, name, sku, barcode, hsn_code, unit_code, gst_rate, cess_rate, sale_price_paise, mrp_paise, price_includes_tax, track_inventory, image_path")
        .eq("business_id", ctx.business.id)
        .eq("is_active", true)
        .eq("is_menu_item", false)
        .eq("has_variants", false)
        .is("variant_of", null)
        .order("name", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
        .then((r) => ({ data: (r.data as ShelfRow[] | null) ?? null, error: r.error })),
    ),
    ctx.supabase.from("units").select("code, allow_decimal"),
    // Read alongside the products (not after them): one round trip less on every refresh of the order.
    showStock
      ? fetchAll<{ product_id: string; quantity: number }>((from, to) =>
          ctx.supabase
            .from("stock_levels")
            .select("product_id, quantity")
            .eq("business_id", ctx.business.id)
            .eq("outlet_id", outletId)
            .order("product_id", { ascending: true })
            .range(from, to),
        )
      : Promise.resolve([] as Array<{ product_id: string; quantity: number }>),
  ]);
  const decimalUnits = new Set(
    ((unitsRes.data ?? []) as Array<{ code: string; allow_decimal: boolean }>).filter((u) => u.allow_decimal).map((u) => u.code),
  );

  const stock = new Map(stockRows.map((r) => [r.product_id, Number(r.quantity)]));

  return rows.map((p) => ({
    id: p.id,
    name: p.name,
    sku: p.sku,
    barcode: p.barcode,
    hsn_code: p.hsn_code,
    unit_code: p.unit_code,
    allow_decimal: decimalUnits.has(p.unit_code),
    gst_rate: Number(p.gst_rate),
    cess_rate: Number(p.cess_rate),
    sale_price_paise: Number(p.sale_price_paise),
    price_includes_tax: p.price_includes_tax,
    track_inventory: p.track_inventory,
    // No stock row yet means nothing has been received: zero, not unknown.
    stock: showStock && p.track_inventory ? (stock.get(p.id) ?? 0) : null,
    image_path: p.image_path,
    mrp_paise: p.mrp_paise === null ? null : Number(p.mrp_paise),
  }));
}

const FOOD_TYPES = new Set<string>(["veg", "non_veg", "egg"]);
const asFoodType = (v: unknown): FoodType | null => (typeof v === "string" && FOOD_TYPES.has(v) ? (v as FoodType) : null);

interface CancelDbRow {
  id: string;
  name: string;
  variant_label: string | null;
  quantity: number;
  unit_code: string;
  modifiers: unknown;
  note: string | null;
  station_id: string | null;
  void_reason: string | null;
  voided_at: string | null;
  kot: { id: string; kot_no: number; created_at: string } | null;
  order: {
    id: string;
    order_no: number;
    order_type: OrderType;
    channel: OrderChannel;
    status: OrderStatus;
    customer_name: string | null;
    note: string | null;
    table: { name: string } | null;
  } | null;
  product: { food_type: string | null } | null;
}

/**
 * Dishes the kitchen had that were cancelled in the last day and that it has
 * not marked "Seen", oldest first. A dish already served when it was cancelled
 * is left out (nothing for the kitchen to stop). Best effort: a failure shows
 * no cancellations rather than no tickets.
 */
export async function loadKitchenCancels(ctx: Ctx, outletId: string): Promise<CancelRow[]> {
  const since = new Date(Date.now() - KITCHEN_WINDOW_MS).toISOString();
  const { data, error } = await ctx.supabase
    .from("order_items")
    .select(
      "id, name, variant_label, quantity, unit_code, modifiers, note, station_id, void_reason, voided_at, " +
        "kot:kots!kot_id(id, kot_no, created_at), " +
        "order:orders!order_id(id, order_no, order_type, channel, status, customer_name, note, table:dining_tables!table_id(name)), " +
        "product:products!product_id(food_type)",
    )
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .eq("status", "void")
    .not("kot_id", "is", null)
    .is("served_at", null)
    .is("void_seen_at", null)
    .gte("voided_at", since)
    .order("voided_at", { ascending: true })
    .limit(300);
  if (error || !data) return [];

  const rows: CancelRow[] = [];
  for (const r of data as unknown as CancelDbRow[]) {
    if (!r.kot || !r.order) continue;
    const { reason } = cancelReason(r.void_reason);
    const modifiers = Array.isArray(r.modifiers)
      ? (r.modifiers as Array<{ name?: unknown }>).map((m) => String(m?.name ?? "")).filter(Boolean)
      : [];
    rows.push({
      item: {
        id: r.id,
        name: r.name,
        variant_label: r.variant_label,
        quantity: Number(r.quantity),
        unit_code: r.unit_code,
        modifiers,
        note: r.note,
        station_id: r.station_id,
        reason,
        voided_at: r.voided_at,
        food_type: asFoodType(r.product?.food_type),
      },
      kot: { id: r.kot.id, kot_no: Number(r.kot.kot_no), created_at: r.kot.created_at },
      order: {
        id: r.order.id,
        order_no: Number(r.order.order_no),
        order_type: r.order.order_type,
        channel: r.order.channel,
        status: r.order.status,
        table_name: r.order.table?.name ?? null,
        customer_name: r.order.customer_name,
        note: r.order.note,
      },
    });
  }
  return rows;
}
