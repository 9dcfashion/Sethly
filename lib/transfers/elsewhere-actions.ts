"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { uuid } from "@/lib/validation/common";

/**
 * Stock at the other outlets, and items kept at this outlet for a bill made at another one (D14).
 * Database: 20261221070300_stock_w2_outlet_stock.sql (outlet_stock_elsewhere, hand_over_reservation,
 * release_reservation), which check the permissions again.
 */

export interface ElsewhereStock {
  productId: string;
  outletId: string;
  outletName: string;
  /** Free to sell there (what is kept for customers billed elsewhere has already left that stock). */
  available: number;
}

/** "B Vesu has 2": stock of these products at the business's other outlets (not `outlet_id`). */
export async function otherOutletStockAction(input: unknown): Promise<ActionResult<ElsewhereStock[]>> {
  return runAction(z.object({ outlet_id: uuid, product_ids: z.array(uuid).min(1).max(200) }), input, {}, async (data, ctx) => {
    if (!ctx.can("sales.create") && !ctx.can("inventory.view")) throw new ActionError("You are not allowed to see stock");
    const rows = unwrap(
      await ctx.supabase.rpc("outlet_stock_elsewhere", { p_business_id: ctx.business.id, p_product_ids: data.product_ids }),
    ) as Array<{ product_id: string; outlet_id: string; outlet_name: string; quantity: number | string; kept: number | string }> | null;
    return (rows ?? [])
      .filter((r) => r.outlet_id !== data.outlet_id)
      .map((r) => ({
        productId: r.product_id,
        outletId: r.outlet_id,
        outletName: r.outlet_name,
        available: Math.max(0, Number(r.quantity)),
      }))
      .filter((r) => r.available > 0);
  });
}

/** The customer collected a kept item here (its stock already left when the bill was made): who and when. */
export async function handOverAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(z.object({ id: uuid }), input, {}, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("hand_over_reservation", { p_reservation_id: data.id }));
    revalidatePath("/app/transfers");
    revalidatePath("/app/inventory", "layout");
    return undefined;
  });
}

/** No longer kept here (given at the billing outlet after all): back on this shelf. Manager only (the database checks). */
export async function releaseKeptAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(
    z.object({ id: uuid, reason: z.string().trim().min(3, "Give a reason (at least 3 letters)").max(200) }),
    input,
    { perm: "inventory.adjust" },
    async (data, ctx) => {
      unwrap(await ctx.supabase.rpc("release_reservation", { p_reservation_id: data.id, p_reason: data.reason }));
      revalidatePath("/app/transfers");
      return undefined;
    },
  );
}
