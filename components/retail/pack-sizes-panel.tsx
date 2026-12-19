import type { AppContext } from "@/lib/auth/context";
import { loadUnits } from "@/lib/products/queries";
import { PACK_COLUMNS, rowToPack, type PackRow } from "@/lib/retail/queries";
import type { Product } from "@/lib/types/db";
import { PackSizesList, type PackSizeRow, type PackUnitOption } from "./pack-sizes-list";
import { COMMON_PACK_UNITS, packWord } from "./pack-sizes-text";

/**
 * Box/pack sizes of a product (public.product_units), under the product form.
 * Nothing for menu dishes, styles (sizes/colours) or items with sizes: those
 * are billed another way. Read-only without products.manage.
 */
export async function PackSizesPanel({ ctx, product }: { ctx: AppContext; product: Product }) {
  if (product.is_menu_item || product.is_style || product.has_variants) return null;
  const canManage = ctx.can("products.manage");

  const [{ data, error }, units] = await Promise.all([
    ctx.supabase
      .from("product_units")
      .select(`id, is_active, ${PACK_COLUMNS}`)
      .eq("business_id", ctx.business.id)
      .eq("product_id", product.id)
      .order("factor", { ascending: true }),
    loadUnits(ctx),
  ]);
  // Before the retail migration runs (or on a failed read) the panel stays out of the way.
  if (error) return null;
  const packs: PackSizeRow[] = ((data ?? []) as unknown as Array<PackRow & { id: string; is_active: boolean }>).map((row) => ({
    id: row.id,
    isActive: row.is_active,
    ...rowToPack(row),
  }));
  if (packs.length === 0 && !canManage) return null;

  const ownUnit = units.find((u) => u.code === product.unit_code);
  const used = new Set(packs.map((p) => p.unitCode));
  // Common pack units first (box, pack, carton…), then the rest; never the product's own unit.
  const rank = (code: string) => {
    const i = (COMMON_PACK_UNITS as readonly string[]).indexOf(code);
    return i === -1 ? COMMON_PACK_UNITS.length : i;
  };
  const unitOptions: PackUnitOption[] = units
    .filter((u) => u.code !== product.unit_code && (u.is_active || used.has(u.code)))
    .map((u) => ({ code: u.code, name: u.name, label: packWord(u.code, u.name), common: rank(u.code) < COMMON_PACK_UNITS.length }))
    .sort((a, b) => rank(a.code) - rank(b.code));

  return (
    <PackSizesList
      productId={product.id}
      ownUnit={{
        code: product.unit_code,
        name: ownUnit?.name ?? product.unit_code,
        allowDecimal: ownUnit?.allow_decimal ?? false,
      }}
      salePricePaise={product.sale_price_paise}
      packs={packs}
      units={unitOptions}
      canManage={canManage}
    />
  );
}
