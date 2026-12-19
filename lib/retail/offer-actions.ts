"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction, unwrap } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import { offerIdSchema, offerSchema, setOfferActiveSchema } from "@/lib/validation/offers";

const MANAGE = { perm: "products.manage" } as const;

/** PostgREST puts `in (...)` lists in the URL: keep each request short. */
const ID_CHUNK = 150;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function fieldError(field: string, message: string): never {
  throw new ActionError(message, { [field]: [message] });
}

interface ProductRef {
  id: string;
  name: string;
  sale_price_paise: number | string;
}

async function loadProducts(ctx: AppContext, ids: string[]): Promise<Map<string, ProductRef>> {
  const found = new Map<string, ProductRef>();
  for (const part of chunks(ids, ID_CHUNK)) {
    const rows = unwrap(
      await ctx.supabase.from("products").select("id, name, sale_price_paise").eq("business_id", ctx.business.id).in("id", part),
    ) as ProductRef[] | null;
    for (const row of rows ?? []) found.set(row.id, row);
  }
  return found;
}

function revalidateOffers(id?: string) {
  revalidatePath("/app/offers");
  revalidatePath("/app/offers/report");
  if (id) revalidatePath(`/app/offers/${id}`);
  // The till loads live offers with its catalog.
  revalidatePath("/app/pos");
}

/** Create or change an offer. Every item, category, outlet and supplier must belong to this business. */
export async function saveOfferAction(input: unknown) {
  return runAction(offerSchema, input, MANAGE, async (data, ctx) => {
    const { id, ...fields } = data;
    const businessId = ctx.business.id;

    const comboIds = (fields.combo_items ?? []).map((c) => c.product_id);
    const productIds = [
      ...new Set([...fields.product_ids, ...comboIds, ...(fields.reward_product_id ? [fields.reward_product_id] : [])]),
    ];

    const [products, categories, outlets, vendor] = await Promise.all([
      productIds.length ? loadProducts(ctx, productIds) : Promise.resolve(new Map<string, ProductRef>()),
      fields.category_ids.length
        ? ctx.supabase.from("product_categories").select("id, parent_id").eq("business_id", businessId).limit(5000)
        : Promise.resolve({ data: [] as Array<{ id: string; parent_id: string | null }>, error: null }),
      fields.outlet_ids.length
        ? ctx.supabase.from("outlets").select("id").eq("business_id", businessId).in("id", fields.outlet_ids)
        : Promise.resolve({ data: [] as Array<{ id: string }>, error: null }),
      fields.vendor_id
        ? ctx.supabase.from("vendors").select("id").eq("business_id", businessId).eq("id", fields.vendor_id).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);

    if (fields.product_ids.some((pid) => !products.has(pid))) {
      fieldError("product_ids", "An item in this offer was removed from your product list. Take it out and save again.");
    }
    if (comboIds.some((pid) => !products.has(pid))) {
      fieldError("combo_items", "An item in this combo was removed from your product list. Take it out and save again.");
    }
    if (fields.reward_product_id && !products.has(fields.reward_product_id)) {
      fieldError("reward_product_id", "This item was removed from your product list. Pick another one.");
    }

    // A main category covers its sub-categories: the till matches each item's own category.
    let categoryIds = fields.category_ids;
    if (categoryIds.length) {
      const all = (unwrap(categories) ?? []) as Array<{ id: string; parent_id: string | null }>;
      const known = new Set(all.map((c) => c.id));
      if (categoryIds.some((cid) => !known.has(cid))) {
        fieldError("category_ids", "A category in this offer was removed. Take it out and save again.");
      }
      const chosen = new Set(categoryIds);
      for (const c of all) if (c.parent_id && chosen.has(c.parent_id)) chosen.add(c.id);
      categoryIds = [...chosen];
    }

    if (fields.outlet_ids.length) {
      const found = new Set(((unwrap(outlets) ?? []) as Array<{ id: string }>).map((o) => o.id));
      if (fields.outlet_ids.some((oid) => !found.has(oid))) fieldError("outlet_ids", "An outlet in this offer no longer exists");
    }
    if (fields.vendor_id && !unwrap(vendor)) fieldError("vendor_id", "This supplier no longer exists. Pick another one.");

    if (fields.kind === "combo" && fields.combo_items && fields.combo_price_paise !== null) {
      const separate = fields.combo_items.reduce(
        (sum, c) => sum + Number(products.get(c.product_id)?.sale_price_paise ?? 0) * c.quantity,
        0,
      );
      if (fields.combo_price_paise >= separate) {
        const shown = (separate / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
        fieldError("combo_price", `The combo price must be less than ₹${shown}, what the items cost on their own`);
      }
    }
    if (fields.kind === "bill_item" && fields.reward_product_id && fields.reward_price_paise !== null) {
      const price = Number(products.get(fields.reward_product_id)?.sale_price_paise ?? 0);
      if (fields.reward_price_paise >= price) {
        const shown = (price / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
        fieldError("reward_price", `The offer price must be less than the item's own price (₹${shown})`);
      }
    }

    const row = { ...fields, category_ids: categoryIds };
    let savedId: string;
    if (id) {
      const updated = unwrap(
        await ctx.supabase.from("offers").update(row).eq("id", id).eq("business_id", businessId).select("id").maybeSingle(),
      ) as { id: string } | null;
      if (!updated) throw new ActionError("This offer no longer exists");
      savedId = updated.id;
    } else {
      const created = unwrap(
        await ctx.supabase
          .from("offers")
          .insert({ ...row, business_id: businessId, created_by: ctx.user.id })
          .select("id")
          .single(),
      ) as { id: string };
      savedId = created.id;
    }

    revalidateOffers(savedId);
    return { id: savedId };
  });
}

/** Switch an offer on or off (the list's switch). */
export async function setOfferActiveAction(input: unknown) {
  return runAction(setOfferActiveSchema, input, MANAGE, async (data, ctx) => {
    const updated = unwrap(
      await ctx.supabase
        .from("offers")
        .update({ is_active: data.is_active })
        .eq("id", data.id)
        .eq("business_id", ctx.business.id)
        .select("id")
        .maybeSingle(),
    );
    if (!updated) throw new ActionError("This offer no longer exists");
    revalidateOffers(data.id);
    return { id: data.id, is_active: data.is_active };
  });
}

const USED_MESSAGE = "This offer is on past bills, so it cannot be deleted. Switch it off instead: the bills and the offer report keep it.";

/** Delete an offer that was never given on a bill. */
export async function deleteOfferAction(input: unknown) {
  return runAction(offerIdSchema, input, MANAGE, async (data, ctx) => {
    // Bills keep which offer they got (sales_invoice_offers never changes), so a used offer stays.
    const { count } = await ctx.supabase
      .from("sales_invoice_offers")
      .select("id", { count: "exact", head: true })
      .eq("business_id", ctx.business.id)
      .eq("offer_id", data.id);
    if ((count ?? 0) > 0) throw new ActionError(USED_MESSAGE);

    const { data: deleted, error } = await ctx.supabase
      .from("offers")
      .delete()
      .eq("id", data.id)
      .eq("business_id", ctx.business.id)
      .select("id");
    if (error) {
      // Someone who cannot see every bill may miss a use above; the database still refuses.
      if (/append-only|foreign key/i.test(error.message ?? "") || error.code === "23503") throw new ActionError(USED_MESSAGE);
      throw new ActionError(describeDbError(error));
    }
    if (!deleted || deleted.length === 0) throw new ActionError("This offer no longer exists");
    revalidateOffers();
    return { id: data.id };
  });
}
