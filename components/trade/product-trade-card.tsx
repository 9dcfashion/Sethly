import type { AppContext } from "@/lib/auth/context";
import { loadKit } from "@/lib/trade/queries";
import { hasTool, tradeToolsOf } from "@/lib/trade/tools";
import { navModeOf, sellsGoods } from "@/components/app/nav";
import { KitEditor, ProductSerialsEditor } from "./product-trade-editor";

/**
 * On a product: serial / IMEI numbers with warranty (electronics) and kit items (hampers).
 * Shown only when those tools are turned on in Serials & vouchers.
 */
export async function ProductTradeCard({
  ctx,
  product,
}: {
  ctx: AppContext;
  product: { id: string; is_kit?: boolean; track_serials?: boolean; warranty_months?: number | null; is_second_hand?: boolean; has_variants?: boolean; is_menu_item?: boolean };
}) {
  const tools = tradeToolsOf(ctx.business);
  const serials = hasTool(tools, "serials") && !product.is_kit && !product.is_second_hand;
  const kitsOn = hasTool(tools, "kits");
  // Assorted box / gift pack (wave 2): offered to every shop, folded away unless the kits tool is on or it already is one.
  const kits =
    (kitsOn || sellsGoods(navModeOf(ctx.business.business_type, ctx.outlet?.kind))) &&
    !product.track_serials && !product.is_second_hand && !product.has_variants && !product.is_menu_item;
  if (!serials && !kits) return null;
  const canManage = ctx.can("products.manage");
  const [components, optionsResult] = kits
    ? await Promise.all([
        loadKit(ctx, product.id, ctx.outlet?.id ?? null),
        ctx.supabase
          .from("products")
          .select("id, name, gst_rate, hsn_code")
          .eq("business_id", ctx.business.id)
          .eq("is_active", true)
          .eq("is_kit", false)
          .eq("track_serials", false)
          .eq("is_second_hand", false)
          .eq("has_variants", false)
          .order("name", { ascending: true })
          .limit(1000),
      ])
    : [[], { data: [] }];
  const options = ((optionsResult.data ?? []) as Array<{ id: string; name: string; gst_rate: number; hsn_code: string | null }>).map((o) => ({ ...o, gst_rate: Number(o.gst_rate) }));

  return (
    <section aria-label="Serials and kits" className="mt-4 grid gap-4 rounded-xl border bg-card p-3 sm:p-4">
      {serials ? <ProductSerialsEditor productId={product.id} trackSerials={!!product.track_serials} warrantyMonths={product.warranty_months ?? null} disabled={!canManage} /> : null}
      {kits && (kitsOn || product.is_kit) ? <KitEditor kitId={product.id} initial={components} options={options} disabled={!canManage} /> : null}
      {kits && !kitsOn && !product.is_kit ? (
        <details>
          <summary className="cursor-pointer text-sm font-medium">Sold as an assorted box or gift pack? Add the items inside</summary>
          <p className="mt-1 mb-3 text-sm text-muted-foreground">Each sale of this box then takes the items inside out of stock. GST follows the highest-rate item inside.</p>
          <KitEditor kitId={product.id} initial={components} options={options} disabled={!canManage} />
        </details>
      ) : null}
    </section>
  );
}
