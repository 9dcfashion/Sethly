"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import { formatINR } from "@/lib/money";
import { fetchAll } from "@/lib/products/queries";
import {
  addStyleVariantsSchema,
  makeStyleSchema,
  styleIdSchema,
  styleProductSchema,
  updateStyleVariantSchema,
} from "@/lib/validation/styles";
import { loadStyleVariants, styleBlockers } from "./style-queries";
import {
  MAX_STYLE_COLOURS,
  MAX_STYLE_SIZES,
  MAX_STYLE_VARIANTS,
  assignVariantSkus,
  blockerSentence,
  comboKey,
  planNewVariants,
  sharedDetails,
  styleSkuBase,
  variantDisplayName,
  type StyleBlocker,
  type StyleCombo,
} from "./styles";

/**
 * Server Actions for size/colour styles (components/retail/style-*.tsx).
 *
 * A style and its sizes are `products` rows, so every action needs
 * `products.manage` (the products RLS policies check the same). PostgREST has
 * no multi-statement transactions, so each action writes in the order that
 * leaves a usable product list if a step fails, and undoes rows it just made.
 */

const MANAGE = { perm: "products.manage" } as const;

type Ctx = AppContext;

interface DbError {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

const SOURCE_COLUMNS =
  "id, name, sku, hsn_code, unit_code, gst_rate, cess_rate, gst_slab, category_id, price_includes_tax, sale_price_paise, mrp_paise, is_style, has_variants, variant_of, is_menu_item, is_active";

interface SourceRow {
  id: string;
  name: string;
  sku: string | null;
  hsn_code: string | null;
  unit_code: string;
  gst_rate: number;
  cess_rate: number;
  gst_slab: string | null;
  category_id: string | null;
  price_includes_tax: boolean;
  sale_price_paise: number;
  mrp_paise: number | null;
  is_style: boolean;
  has_variants: boolean;
  variant_of: string | null;
  is_menu_item: boolean;
  is_active: boolean;
}

interface CreatedVariant {
  id: string;
  variant_size: string | null;
  variant_colour: string | null;
  variant_label: string | null;
}

/** "Key (business_id, sku)=(…, KT-L-BLUE) already exists." → "KT-L-BLUE". */
function duplicateValue(error: DbError): string | null {
  const match = /=\([^,]*,\s*(.*)\)\s+already exists/.exec(error.details ?? "");
  return match ? match[1] : null;
}

/** A database error in plain words, naming the SKU or barcode that is already taken. */
function describeVariantError(error: DbError): string {
  const text = `${error.message ?? ""} ${error.details ?? ""}`;
  if (error.code === "23505") {
    const value = duplicateValue(error);
    if (/products_sku_uniq/.test(text)) {
      return value ? `SKU ${value} is already used by another product. Please try again.` : "One of the SKUs is already used by another product. Please try again.";
    }
    if (/products_barcode_uniq/.test(text)) {
      return value ? `Barcode ${value} is already on another product.` : "One of the barcodes is already on another product.";
    }
  }
  return describeDbError(error);
}

async function loadProduct(ctx: Ctx, id: string): Promise<SourceRow> {
  const { data, error } = await ctx.supabase.from("products").select(SOURCE_COLUMNS).eq("id", id).eq("business_id", ctx.business.id).maybeSingle();
  if (error) throw new ActionError(describeDbError(error));
  if (!data) throw new ActionError("This product no longer exists");
  return data as unknown as SourceRow;
}

function assertPlainProduct(p: SourceRow) {
  if (p.is_style) throw new ActionError("This is already a style. Reload the page to see its sizes.");
  if (p.variant_of) throw new ActionError("This is a size of another item, so it cannot have sizes of its own.");
  if (p.is_menu_item || p.has_variants) throw new ActionError("This is a menu dish. Give it sizes in the Menu screen.");
}

function refresh(...productIds: string[]) {
  revalidatePath("/app/products");
  for (const id of productIds) revalidatePath(`/app/products/${id}`);
  revalidatePath("/app/inventory");
}

/**
 * Insert one products row per combination, with the style's shared details,
 * a default SKU each ("<style code>-L-BLUE", unique in the business) and a
 * barcode filled in by the database (products_assign_codes).
 */
async function insertVariants(
  ctx: Ctx,
  style: SourceRow,
  combos: readonly StyleCombo[],
  pricePaise: number,
  mrpPaise: number | null,
  firstSort: number,
): Promise<CreatedVariant[]> {
  const biz = ctx.business.id;
  const base = styleSkuBase(style);
  // The base is only letters, digits, dots and dashes, so it is safe inside LIKE.
  const taken = await fetchAll<{ sku: string }>((from, to) =>
    ctx.supabase.from("products").select("sku").eq("business_id", biz).like("sku", `${base}-%`).order("id", { ascending: true }).range(from, to),
  );
  const skus = assignVariantSkus(
    base,
    combos,
    taken.map((r) => r.sku),
  );
  const shared = sharedDetails(style);
  const rows = combos.map((c, i) => ({
    ...shared,
    business_id: biz,
    created_by: ctx.user.id,
    sku: skus[i],
    variant_of: style.id,
    variant_label: c.label,
    variant_size: c.size,
    variant_colour: c.colour,
    sale_price_paise: pricePaise,
    mrp_paise: mrpPaise,
    track_inventory: true,
    low_stock_threshold: null,
    is_menu_item: false,
    has_variants: false,
    is_style: false,
    is_active: style.is_active,
    menu_sort: firstSort + i * 10,
  }));
  const { data, error } = await ctx.supabase.from("products").insert(rows).select("id, variant_size, variant_colour, variant_label");
  if (error) throw new ActionError(describeVariantError(error));
  return (data ?? []) as CreatedVariant[];
}

/** Opening stock of the new sizes at the current outlet (the same database call as a new product's opening stock). */
async function recordOpeningStock(
  ctx: Ctx,
  created: readonly CreatedVariant[],
  stock: ReadonlyArray<{ size: string; colour: string | null; quantity: string | null }>,
): Promise<string[]> {
  const wanted = new Map<string, string>();
  for (const s of stock) if (s.quantity && Number(s.quantity) > 0) wanted.set(comboKey(s.size, s.colour), s.quantity);
  const jobs = created.filter((v) => wanted.has(comboKey(v.variant_size, v.variant_colour)));
  if (jobs.length === 0) return [];
  const outlet = ctx.outlet;
  if (!outlet) return ["The stock was not saved because no outlet is selected. Add it from Stock."];

  const failed: Array<{ label: string; reason: string }> = [];
  for (let i = 0; i < jobs.length; i += 8) {
    await Promise.all(
      jobs.slice(i, i + 8).map(async (v) => {
        const { error } = await ctx.supabase.rpc("set_opening_stock", {
          p_product_id: v.id,
          p_outlet_id: outlet.id,
          p_quantity: wanted.get(comboKey(v.variant_size, v.variant_colour)),
        });
        if (error) failed.push({ label: v.variant_label ?? "a size", reason: describeDbError(error) });
      }),
    );
  }
  if (failed.length === 0) return [];
  if (failed.length <= 2) return failed.map((f) => `The stock of ${f.label} was not saved: ${f.reason}`);
  return [`The stock of ${failed.length} items was not saved: ${failed[0].reason}`];
}

/** Give the new sizes the purchase price of the product they come from (for profit reports). Best effort. */
async function copyCost(ctx: Ctx, fromProductId: string, variantIds: readonly string[]): Promise<string[]> {
  if (!ctx.can("products.view_cost") || variantIds.length === 0) return [];
  const biz = ctx.business.id;
  const { data, error } = await ctx.supabase
    .from("product_costs")
    .select("purchase_price_paise")
    .eq("product_id", fromProductId)
    .eq("business_id", biz)
    .maybeSingle();
  const paise = Number((data as { purchase_price_paise: number | string } | null)?.purchase_price_paise ?? 0);
  if (error || !(paise > 0)) return [];
  const { error: saveError } = await ctx.supabase.from("product_costs").upsert(
    variantIds.map((id) => ({ product_id: id, business_id: biz, purchase_price_paise: paise, updated_by: ctx.user.id })),
    { onConflict: "product_id" },
  );
  return saveError ? [`The purchase price was not copied to the sizes: ${describeDbError(saveError)}`] : [];
}

// ── Actions ─────────────────────────────────────────────────────────────────

/** Can this product become a style itself? Asked when the sizes dialog opens. */
export async function checkStyleAction(input: unknown) {
  return runAction(styleProductSchema, input, MANAGE, async (data, ctx): Promise<{ blockers: StyleBlocker[] }> => {
    const product = await loadProduct(ctx, data.product_id);
    assertPlainProduct(product);
    return { blockers: await styleBlockers(ctx, product.id) };
  });
}

/**
 * Give a product sizes and colours.
 *   convert  the product itself becomes the style (only when it has no bills,
 *            stock records or box sizes, so no history moves to a row that is
 *            never sold) and one products row is made per size × colour;
 *   copy     a NEW style is made with the product's details and the sizes; the
 *            old product is left exactly as it is.
 */
export async function makeStyleAction(input: unknown) {
  return runAction(makeStyleSchema, input, MANAGE, async (data, ctx) => {
    const biz = ctx.business.id;
    const source = await loadProduct(ctx, data.product_id);
    assertPlainProduct(source);
    if (data.mode === "convert") {
      const sentence = blockerSentence(await styleBlockers(ctx, source.id));
      if (sentence) throw new ActionError(`${sentence} Make a new style from it instead.`);
    }

    const plan = planNewVariants([], data.sizes, data.colours);
    let style = source;
    if (data.mode === "copy") {
      // SKU and barcode are filled in by the database; the photo is not shared (replacing it would remove the old file).
      const { data: created, error } = await ctx.supabase
        .from("products")
        .insert({
          ...sharedDetails(source),
          business_id: biz,
          created_by: ctx.user.id,
          sale_price_paise: data.price,
          mrp_paise: data.mrp,
          is_style: true,
          has_variants: true,
          track_inventory: false,
          low_stock_threshold: null,
          is_menu_item: false,
          is_active: true,
        })
        .select(SOURCE_COLUMNS)
        .single();
      if (error) throw new ActionError(describeVariantError(error));
      style = created as unknown as SourceRow;
    }

    let created: CreatedVariant[];
    try {
      created = await insertVariants(ctx, style, plan.combos, data.price, data.mrp, 10);
      if (data.mode === "convert") {
        const { data: updated, error } = await ctx.supabase
          .from("products")
          .update({
            is_style: true,
            has_variants: true,
            track_inventory: false,
            low_stock_threshold: null,
            sale_price_paise: data.price,
            mrp_paise: data.mrp,
          })
          .eq("id", source.id)
          .eq("business_id", biz)
          .eq("is_style", false)
          .select("id")
          .maybeSingle();
        if (error || !updated) {
          // Nothing uses the new sizes yet: take them away again so the product stays as it was.
          await ctx.supabase.from("products").delete().eq("business_id", biz).in("id", created.map((v) => v.id));
          throw new ActionError(error ? describeDbError(error) : "This product was changed by someone else. Reload the page and try again.");
        }
      }
    } catch (error) {
      if (data.mode === "copy") await ctx.supabase.from("products").delete().eq("id", style.id).eq("business_id", biz);
      throw error;
    }

    const warnings = [
      ...(await recordOpeningStock(ctx, created, data.stock)),
      ...(await copyCost(ctx, source.id, created.map((v) => v.id))),
    ];
    refresh(source.id, style.id);
    return { styleId: style.id, count: created.length, copied: data.mode === "copy", warnings };
  });
}

/** Add sizes and/or colours to a style: every missing size × colour is made. */
export async function addStyleVariantsAction(input: unknown) {
  return runAction(addStyleVariantsSchema, input, MANAGE, async (data, ctx) => {
    const style = await loadProduct(ctx, data.style_id);
    if (!style.is_style) throw new ActionError("This is not a style any more. Reload the page.");
    const existing = await loadStyleVariants(ctx, style.id, null);
    const plan = planNewVariants(existing, data.sizes, data.colours);
    if (plan.combos.length === 0) throw new ActionError("This style already has these sizes and colours.");
    if (plan.sizes.length > MAX_STYLE_SIZES) throw new ActionError(`A style can have at most ${MAX_STYLE_SIZES} sizes`);
    if (plan.colours.length > MAX_STYLE_COLOURS) throw new ActionError(`A style can have at most ${MAX_STYLE_COLOURS} colours`);
    if (existing.length + plan.combos.length > MAX_STYLE_VARIANTS) {
      throw new ActionError(`That makes ${existing.length + plan.combos.length} items; one style can have at most ${MAX_STYLE_VARIANTS}`);
    }

    const firstSort = existing.reduce((max, v) => Math.max(max, v.menu_sort), 0) + 10;
    const created = await insertVariants(ctx, { ...style, is_active: true }, plan.combos, data.price, data.mrp, firstSort);
    const warnings = [
      ...(await recordOpeningStock(ctx, created, data.stock)),
      ...(await copyCost(ctx, style.id, created.map((v) => v.id))),
    ];
    refresh(style.id);
    return { count: created.length, warnings };
  });
}

/** Change the price, barcode or on/off of one size, from the style's grid. */
export async function updateStyleVariantAction(input: unknown) {
  return runAction(updateStyleVariantSchema, input, MANAGE, async (data, ctx) => {
    const biz = ctx.business.id;
    const { data: found, error: findError } = await ctx.supabase
      .from("products")
      .select("id, name, variant_of, variant_label, mrp_paise, barcode")
      .eq("id", data.id)
      .eq("business_id", biz)
      .maybeSingle();
    if (findError) throw new ActionError(describeDbError(findError));
    const row = found as {
      id: string;
      name: string;
      variant_of: string | null;
      variant_label: string | null;
      mrp_paise: number | null;
      barcode: string | null;
    } | null;
    if (!row || !row.variant_of) throw new ActionError("This size no longer exists. Reload the page.");
    const { data: parent } = await ctx.supabase.from("products").select("id, is_style").eq("id", row.variant_of).eq("business_id", biz).maybeSingle();
    if (!(parent as { is_style?: boolean } | null)?.is_style) throw new ActionError("Change the sizes of a dish in the Menu screen.");
    const label = row.variant_label ?? "this size";

    const patch: Record<string, unknown> = {};
    if (data.sale_price !== undefined) {
      if (data.sale_price === null) throw new ActionError(`Type a price for ${label}`, { sale_price: [`Type a price for ${label}`] });
      if (row.mrp_paise !== null && data.sale_price > Number(row.mrp_paise)) {
        const message = `The price of ${label} cannot be more than its MRP (${formatINR(Number(row.mrp_paise))})`;
        throw new ActionError(message, { sale_price: [message] });
      }
      patch.sale_price_paise = data.sale_price;
    }
    if (data.barcode !== undefined) {
      if (data.barcode === null) {
        const message = `Type a barcode for ${label}. Every size keeps one so it can be scanned.`;
        throw new ActionError(message, { barcode: [message] });
      }
      if (data.barcode !== row.barcode) {
        const [onProduct, onPack] = await Promise.all([
          ctx.supabase.from("products").select("name, variant_label").eq("business_id", biz).eq("barcode", data.barcode).neq("id", row.id).limit(1),
          ctx.supabase.from("product_units").select("product_id").eq("business_id", biz).eq("barcode", data.barcode).limit(1),
        ]);
        const other = ((onProduct.data ?? []) as Array<{ name: string; variant_label: string | null }>)[0];
        if (other) {
          const message = `Barcode ${data.barcode} is already on ${variantDisplayName(other.name, other.variant_label)}`;
          throw new ActionError(message, { barcode: [message] });
        }
        const pack = ((onPack.data ?? []) as Array<{ product_id: string }>)[0];
        if (pack) {
          const { data: owner } = await ctx.supabase.from("products").select("name").eq("id", pack.product_id).eq("business_id", biz).maybeSingle();
          const name = (owner as { name: string } | null)?.name;
          const message = name ? `Barcode ${data.barcode} is already on a box size of ${name}` : `Barcode ${data.barcode} is already on a box size`;
          throw new ActionError(message, { barcode: [message] });
        }
        patch.barcode = data.barcode;
      }
    }
    if (data.is_active !== undefined) patch.is_active = data.is_active;
    if (Object.keys(patch).length === 0) return { id: row.id };

    const { data: updated, error } = await ctx.supabase.from("products").update(patch).eq("id", row.id).eq("business_id", biz).select("id").maybeSingle();
    if (error) throw new ActionError(describeVariantError(error));
    if (!updated) throw new ActionError("This size no longer exists. Reload the page.");
    refresh(row.variant_of, row.id);
    return { id: row.id };
  });
}

/** Copy the style's name, HSN, unit, GST, cess, slab, category and tax setting to all its sizes. */
export async function syncStyleDetailsAction(input: unknown) {
  return runAction(styleIdSchema, input, MANAGE, async (data, ctx) => {
    const style = await loadProduct(ctx, data.style_id);
    if (!style.is_style) throw new ActionError("This is not a style any more. Reload the page.");
    const { data: updated, error } = await ctx.supabase
      .from("products")
      .update(sharedDetails(style))
      .eq("business_id", ctx.business.id)
      .eq("variant_of", style.id)
      .select("id");
    if (error) throw new ActionError(describeDbError(error));
    refresh(style.id);
    return { count: ((updated ?? []) as unknown[]).length };
  });
}
