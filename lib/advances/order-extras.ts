import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { OrderPack, ProductPacks } from "./packs";

/**
 * Server loaders for wave 3 sales orders (D12): the coil / box sizes of the
 * products on an order, and the credit the owner allowed for one order
 * (sales_order_credit_caps, 20261223020000). Read with the signed-in user's
 * client, so RLS decides what is visible.
 */

type Ctx = Pick<AppContext, "supabase" | "business">;

interface UnitRow {
  product_id: string;
  unit_code: string;
  factor: number | string;
  price_paise: number | string;
  auto_pack: boolean;
}

/** Active pack sizes of these products with each product's own unit (products without packs are left out). */
export async function loadOrderPacks(ctx: Ctx, productIds: ReadonlyArray<string | null | undefined>): Promise<Record<string, ProductPacks>> {
  const ids = [...new Set(productIds.filter((x): x is string => !!x))];
  if (ids.length === 0) return {};
  const { data: units, error } = await ctx.supabase
    .from("product_units")
    .select("product_id, unit_code, factor, price_paise, auto_pack")
    .eq("business_id", ctx.business.id)
    .eq("is_active", true)
    .in("product_id", ids);
  if (error || !units || units.length === 0) return {};
  const rows = units as UnitRow[];
  const withPacks = [...new Set(rows.map((r) => r.product_id))];
  const { data: products } = await ctx.supabase.from("products").select("id, unit_code").eq("business_id", ctx.business.id).in("id", withPacks);
  const baseUnit = new Map(((products ?? []) as Array<{ id: string; unit_code: string }>).map((p) => [p.id, p.unit_code]));
  const out: Record<string, ProductPacks> = {};
  for (const r of rows) {
    const unit = baseUnit.get(r.product_id);
    if (!unit) continue;
    const pack: OrderPack = { unitCode: r.unit_code, factor: Number(r.factor), pricePaise: Number(r.price_paise), autoPack: !!r.auto_pack };
    (out[r.product_id] ??= { baseUnit: unit, packs: [] }).packs.push(pack);
  }
  return out;
}

/** The credit allowed for one order: "the khata may go up to ₹90,000 for this order" (null: none, or taken back). */
export interface OrderCreditCap {
  capPaise: number;
  approvedByName: string | null;
  at: string;
  viaPhone: boolean;
}

export async function loadOrderCreditCap(ctx: Ctx, orderId: string): Promise<OrderCreditCap | null> {
  const { data, error } = await ctx.supabase.rpc("order_credit_cap", { p_order_id: orderId });
  if (error || !data) return null;
  const r = data as { cap_paise: number | string; approved_by_name: string | null; created_at: string; via_phone: boolean } | null;
  if (!r || !(Number(r.cap_paise) > 0)) return null;
  return { capPaise: Number(r.cap_paise), approvedByName: r.approved_by_name, at: r.created_at, viaPhone: !!r.via_phone };
}
