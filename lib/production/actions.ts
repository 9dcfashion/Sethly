"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { ilikeTerm } from "@/lib/list";
import { cancelProductionSchema, postProductionSchema } from "./schema";

/**
 * Production entries. post_production checks inventory.adjust and outlet access
 * again, adds what was made, takes the recipe's ingredients out and writes the
 * audit log. Safe to retry with the same client_uuid.
 */
export async function postProductionAction(
  input: unknown,
): Promise<ActionResult<{ id: string; entry_no: number; short: Array<{ product: string; quantity: string; unit: string }> }>> {
  return runAction(postProductionSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) {
      throw new ActionError("Choose an outlet you have access to", { outlet_id: ["Choose an outlet you have access to"] });
    }
    const result = unwrap(
      await ctx.supabase.rpc("post_production", {
        p: { client_uuid: data.client_uuid, outlet_id: data.outlet_id, note: data.note, items: data.items },
      }),
    ) as { id: string; entry_no: number; short: Array<{ product: string; quantity: number | string; unit: string }> };
    revalidatePath("/app/inventory", "layout");
    return {
      id: result.id,
      entry_no: Number(result.entry_no),
      short: (result.short ?? []).map((s) => ({ product: s.product, quantity: String(s.quantity), unit: s.unit })),
    };
  });
}

export async function cancelProductionAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(cancelProductionSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("cancel_production", { p_entry_id: data.id, p_reason: data.reason }));
    revalidatePath("/app/inventory", "layout");
    return undefined;
  });
}

/** Any stock item by name, SKU or barcode, with its recipe, for "Add another item". */
export async function searchProductionItemsAction(input: unknown) {
  return runAction(z.object({ q: z.string().trim().max(100) }), input, { perm: "inventory.adjust" }, async ({ q }, ctx) => {
    const term = ilikeTerm(q);
    if (!term) return [];
    const rows = unwrap(
      await ctx.supabase
        .from("products")
        .select("id, name, unit_code")
        .eq("business_id", ctx.business.id)
        .eq("track_inventory", true)
        .eq("is_active", true)
        .or(`name.ilike.%${term}%,sku.ilike.%${term}%,barcode.ilike.%${term}%`)
        .order("name")
        .limit(8),
    ) as { id: string; name: string; unit_code: string }[] | null;
    return rows ?? [];
  });
}
