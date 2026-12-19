"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction, unwrap } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import { loadUnits } from "@/lib/products/queries";
import { packFactorError, packSizeIdSchema, packSizeSchema } from "@/lib/validation/packs";

/**
 * Box / pack sizes of a product (`public.product_units`). Part of the product
 * list, so they need `products.manage` like the product itself. The database
 * refuses the product's own unit and a barcode already on a product, and writes
 * the audit entry (audit_retail_extras).
 */

const MANAGE = { perm: "products.manage" } as const;

interface ProductInfo {
  id: string;
  unit_code: string;
  barcode: string | null;
  is_menu_item: boolean;
  has_variants: boolean;
  is_style: boolean | null;
}

interface DbResult<T> {
  data: T;
  error: { message?: string; code?: string; details?: string | null; hint?: string | null } | null;
}

function fieldError(field: string, message: string): never {
  throw new ActionError(message, { [field]: [message] });
}

/** Like unwrap(), but puts duplicate unit / barcode errors on the right field of the dialog. */
function unwrapPack<T>(result: DbResult<T>): T {
  if (!result.error) return result.data;
  const text = `${result.error.message ?? ""} ${result.error.details ?? ""}`;
  if (/product_units_barcode_uniq/.test(text)) fieldError("barcode", "Another box or pack already uses this barcode");
  if (/already on a product/.test(text)) fieldError("barcode", "A product already uses this barcode. Scan the barcode printed on the box.");
  if (/product_units_product_id_unit_code_key/.test(text)) fieldError("unit_code", "This product already has this size. Edit that one instead.");
  if (/other than the product's own unit/.test(text)) fieldError("unit_code", "Pick a unit other than the product's own unit");
  throw new ActionError(describeDbError(result.error));
}

async function loadProduct(ctx: AppContext, productId: string): Promise<ProductInfo> {
  const product = unwrap(
    await ctx.supabase
      .from("products")
      .select("id, unit_code, barcode, is_menu_item, has_variants, is_style")
      .eq("id", productId)
      .eq("business_id", ctx.business.id)
      .maybeSingle(),
  ) as ProductInfo | null;
  if (!product) throw new ActionError("This product no longer exists");
  if (product.is_menu_item || product.has_variants || product.is_style) {
    throw new ActionError("Box and pack sizes are for shelf items, not for menu dishes or items with sizes");
  }
  return product;
}

/** The product page and the billing screen (its catalog carries the packs). */
function refresh(productId: string) {
  revalidatePath(`/app/products/${productId}`);
  revalidatePath("/app/pos");
}

/** Add or change one box / pack size of a product. */
export async function savePackSizeAction(input: unknown) {
  return runAction(packSizeSchema, input, MANAGE, async (data, ctx) => {
    const [product, units] = await Promise.all([loadProduct(ctx, data.product_id), loadUnits(ctx)]);
    if (data.unit_code === product.unit_code) fieldError("unit_code", "Pick a unit other than the product's own unit");
    if (!units.some((u) => u.code === data.unit_code)) fieldError("unit_code", "Select a unit from the list");
    const own = units.find((u) => u.code === product.unit_code);
    const factorProblem = packFactorError(data.factor, own?.allow_decimal ?? false, own ? own.name.toLowerCase() : "units");
    if (factorProblem) fieldError("factor", factorProblem);
    if (data.barcode && data.barcode === product.barcode) {
      fieldError("barcode", "This is the barcode of one piece. Scan the barcode printed on the box, or leave it blank.");
    }

    const row = {
      unit_code: data.unit_code,
      factor: data.factor,
      price_paise: data.price,
      mrp_paise: data.mrp,
      barcode: data.barcode,
      auto_pack: data.auto_pack,
      is_active: true,
    };

    let saved: { id: string } | null;
    if (data.id) {
      saved = unwrapPack(
        await ctx.supabase
          .from("product_units")
          .update(row)
          .eq("id", data.id)
          .eq("product_id", product.id)
          .eq("business_id", ctx.business.id)
          .select("id")
          .maybeSingle(),
      ) as { id: string } | null;
      if (!saved) throw new ActionError("This size no longer exists. Reload the page.");
    } else {
      saved = unwrapPack(
        await ctx.supabase
          .from("product_units")
          .insert({ ...row, business_id: ctx.business.id, product_id: product.id })
          .select("id")
          .single(),
      ) as { id: string };
    }

    refresh(product.id);
    return { id: saved.id };
  });
}

/** Remove a box / pack size. Bills already made keep their lines. */
export async function deletePackSizeAction(input: unknown) {
  return runAction(packSizeIdSchema, input, MANAGE, async ({ id }, ctx) => {
    const deleted = unwrap(
      await ctx.supabase.from("product_units").delete().eq("id", id).eq("business_id", ctx.business.id).select("id, product_id"),
    ) as Array<{ id: string; product_id: string }> | null;
    if (!deleted || deleted.length === 0) throw new ActionError("This size no longer exists. Reload the page.");
    refresh(deleted[0].product_id);
    return { id };
  });
}
