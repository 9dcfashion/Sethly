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
