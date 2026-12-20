"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction, unwrap, type ActionResult } from "@/lib/actions";
import { uuid } from "@/lib/validation/common";

const outletGstSchema = z.object({
  outlet_id: uuid,
  /** null = each dish keeps its own rate. */
  rate: z.union([z.literal(5), z.literal(18)]).nullable(),
});

/**
 * GST on food served at one outlet (D19): 5 % standalone, 18 % specified premises, or each
 * dish's own rate. The database saves it and re-rates the food on running orders there.
 */
export async function saveOutletRestaurantGstAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(outletGstSchema, input, { perm: "settings.manage" }, async ({ outlet_id, rate }, ctx) => {
    unwrap(await ctx.supabase.rpc("set_outlet_restaurant_gst", { p_outlet_id: outlet_id, p_rate: rate }));
    revalidatePath("/app", "layout");
    return null;
  });
}

const itcTagSchema = z.object({
  item_id: uuid,
  /** null = back to the default (no product → common, product → by use). */
  tag: z.enum(["common", "by_use"]).nullable(),
});

/** Month-end ITC split: count one purchase line as common (split by turnover) or by use. */
export async function setItcLineTagAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(itcTagSchema, input, { perm: "reports.view" }, async ({ item_id, tag }, ctx) => {
    unwrap(await ctx.supabase.rpc("set_itc_line_tag", { p_item_id: item_id, p_tag: tag }));
    revalidatePath("/app/reports/gst", "layout");
    return null;
  });
}

const openingSchema = z.object({
  opening_paise: z.number().int().min(0).max(1_00_000_00_00_000),
  kind: z.enum(["goods", "restaurant", "services"]),
});

/** Composition meter: the year's sales before Sethly, and what the business sells (sets the limit). */
export async function setCompositionOpeningAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(openingSchema, input, { perm: "settings.manage" }, async ({ opening_paise, kind }, ctx) => {
    unwrap(await ctx.supabase.rpc("set_composition_opening", { p_business_id: ctx.business.id, p_opening_paise: opening_paise, p_kind: kind }));
    revalidatePath("/app", "layout");
    return null;
  });
}

const switchSchema = z.object({
  prefix: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]([A-Z0-9-]?[A-Z0-9])?$/, "1 to 3 letters or digits, for example INV"),
});

/**
 * D28: leave composition from this moment. Every outlet starts a new tax-invoice series
 * (INV/25-26/0001) and GST is charged from the next bill.
 */
export async function switchToRegularAction(input: unknown): Promise<ActionResult<{ effectiveFrom: string }>> {
  return runAction(switchSchema, input, { perm: "settings.manage" }, async ({ prefix }, ctx) => {
    const r = unwrap(await ctx.supabase.rpc("switch_to_regular", { p_business_id: ctx.business.id, p_prefix: prefix })) as { effective_from: string };
    revalidatePath("/app", "layout");
    return { effectiveFrom: r.effective_from };
  });
}
