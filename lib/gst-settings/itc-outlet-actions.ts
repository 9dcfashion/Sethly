"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction, unwrap, type ActionResult } from "@/lib/actions";
import { uuid } from "@/lib/validation/common";

const sharesSchema = z.object({
  item_id: uuid,
  shares: z
    .array(z.object({ outlet_id: uuid, percent: z.number().min(0).max(100) }))
    .min(1, "Give each outlet its share")
    .max(50)
    .refine((list) => Math.round(list.reduce((s, x) => s + x.percent, 0) * 100) === 10000, "The shares must add up to 100 %"),
});

/**
 * Month-end ITC split (D19): split one purchase line between outlets ("beans: 40 % hotel café,
 * 60 % Panaji café"). Each outlet's share keeps or gives back its credit by what that outlet sells.
 */
export async function setItcLineOutletsAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(sharesSchema, input, { perm: "reports.view" }, async ({ item_id, shares }, ctx) => {
    const clean = shares.filter((s) => s.percent > 0).map((s) => ({ outlet_id: s.outlet_id, percent: Math.round(s.percent * 100) / 100 }));
    unwrap(await ctx.supabase.rpc("set_itc_line_outlets", { p_item_id: item_id, p_shares: clean }));
    revalidatePath("/app/reports/gst", "layout");
    return null;
  });
}
