import type { AppContext } from "@/lib/auth/context";
import { loadStyleVariants } from "@/lib/retail/style-queries";
import type { Product } from "@/lib/types/db";
import { StyleMakeCard, StyleMemberCard, StyleSizesEditor } from "./style-editor";

/**
 * Sizes and colours of a style (products.is_style / variant_of), under the
 * product form. Dishes keep their sizes in the Menu screen, so nothing shows
 * for them here.
 */
export async function StylePanel({ ctx, product }: { ctx: AppContext; product: Product }) {
  if (product.is_menu_item) return null;
  const canManage = ctx.can("products.manage");

  if (product.is_style) {
    const outlet = ctx.can("inventory.view") ? (ctx.outlet ?? null) : null;
    const variants = await loadStyleVariants(ctx, product.id, outlet?.id ?? null);
    return (
      <StyleSizesEditor
        styleId={product.id}
        pricePaise={Number(product.sale_price_paise)}
        variants={variants}
        canManage={canManage}
        outletName={outlet?.name ?? null}
      />
    );
  }

  if (product.variant_of) {
    const { data } = await ctx.supabase
      .from("products")
      .select("id, name, is_style")
      .eq("id", product.variant_of)
      .eq("business_id", ctx.business.id)
      .maybeSingle();
    const style = data as { id: string; name: string; is_style: boolean } | null;
    return style?.is_style ? <StyleMemberCard styleId={style.id} styleName={style.name} label={product.variant_label} /> : null;
  }

  if (product.has_variants || !canManage) return null;
  return <StyleMakeCard productId={product.id} name={product.name} pricePaise={Number(product.sale_price_paise)} />;
}
