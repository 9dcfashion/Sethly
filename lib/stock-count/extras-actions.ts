"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { optionalText, uuid } from "@/lib/validation/common";

/**
 * Staff meal in one step (D29), the Damaged / Expired bins (D25) and the stock settings.
 * Database: 20261221070400_stock_w2_counts.sql; every function checks the permission again.
 */

const qty = z.string().trim().regex(/^\d{1,9}(\.\d{1,3})?$/, "Enter a quantity").refine((v) => Number(v) > 0, "More than zero");

const staffMealSchema = z.object({
  client_uuid: uuid,
  outlet_id: uuid,
  note: optionalText(200),
  items: z.array(z.object({ product_id: uuid, quantity: qty })).min(1, "Add what the staff ate").max(50),
});

export async function postStaffMealAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(staffMealSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("Choose an outlet you have access to");
    const r = unwrap(await ctx.supabase.rpc("post_staff_meal", { p: data })) as { id: string };
    revalidatePath("/app/wastage");
    revalidatePath("/app/inventory", "layout");
    return { id: r.id };
  });
}

const clearBinSchema = z.object({
  outlet_id: uuid,
  product_id: uuid,
  bin: z.enum(["damaged", "expired"]),
  quantity: qty,
  action: z.enum(["thrown", "returned", "to_shelf"]),
  note: optionalText(200),
});

/** Empty a bin: thrown away, sent back to the supplier, or back on the shelf (sellable again). */
export async function clearStockBinAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(clearBinSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("clear_stock_bin", { p: data }));
    revalidatePath("/app/inventory", "layout");
    return undefined;
  });
}

const settingsSchema = z.object({
  recount_percent: z.coerce.number().min(0, "0 to 100").max(100, "0 to 100"),
  /** Rupees; blank = never ask. */
  count_approval_rupees: z
    .union([z.string(), z.number()])
    .nullish()
    .transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : Number(v)))
    .refine((v) => v === null || (Number.isFinite(v) && v >= 0), "Enter an amount in rupees"),
  transfer_markup_percent: z.coerce.number().min(0, "0 to 500").max(500, "0 to 500"),
});

export async function saveStockSettingsAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(settingsSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    unwrap(
      await ctx.supabase.rpc("save_stock_settings", {
        p: {
          business_id: ctx.business.id,
          recount_percent: data.recount_percent,
          count_approval_paise: data.count_approval_rupees === null ? null : Math.round(data.count_approval_rupees * 100),
          transfer_markup_percent: data.transfer_markup_percent,
        },
      }),
    );
    revalidatePath("/app/settings", "layout");
    revalidatePath("/app/inventory", "layout");
    return undefined;
  });
}
