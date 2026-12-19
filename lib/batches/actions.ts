"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { quantityRequired, uuid } from "@/lib/validation/common";

const writeOffSchema = z.object({
  outlet_id: uuid,
  product_id: uuid,
  quantity: quantityRequired,
  batch_no: z.string().trim().max(40).nullish(),
});

/** Throw away an expired batch: a wastage entry with reason "expired" (log_wastage checks inventory.adjust). */
export async function writeOffBatchAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(writeOffSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("Choose an outlet you have access to");
    unwrap(
      await ctx.supabase.rpc("log_wastage", {
        p_outlet_id: data.outlet_id,
        p_product_id: data.product_id,
        p_quantity: data.quantity,
        p_reason: "expired",
        p_note: data.batch_no ? `Batch ${data.batch_no} expired` : "Expired batch",
      }),
    );
    revalidatePath("/app/inventory", "layout");
    revalidatePath("/app/wastage");
    return undefined;
  });
}
