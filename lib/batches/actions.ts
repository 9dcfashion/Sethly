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
  /** Wave 2 (D09): the batch itself, so its stock drops exactly (write_off_batch). */
  batch_id: z.uuid().nullish(),
});

/** Throw away an expired batch: a wastage entry with reason "expired" (log_wastage checks inventory.adjust). */
export async function writeOffBatchAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(writeOffSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("Choose an outlet you have access to");
    if (data.batch_id) {
      unwrap(await ctx.supabase.rpc("write_off_batch", { p_batch_id: data.batch_id, p_quantity: data.quantity, p_reason: "expired", p_note: null }));
      revalidatePath("/app/inventory", "layout");
      revalidatePath("/app/wastage");
      return undefined;
    }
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

const batchPriceSchema = z.object({
  batch_id: uuid,
  /** Revised MRP in paise (old MRP × 105/112 after the GST cut); null clears it. */
  sale_mrp_paise: z.number().int().positive().max(99_99_99_99_999).nullable(),
});

/** The revised MRP of one batch (D09): the till charges no more than it for that batch. */
export async function setBatchPriceAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(batchPriceSchema, input, { perm: "products.manage" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("set_batch_price", { p_batch_id: data.batch_id, p_sale_mrp_paise: data.sale_mrp_paise }));
    revalidatePath("/app/inventory", "layout");
    revalidatePath("/app/pos");
    return undefined;
  });
}

/** Schedule H / H1 medicine (D09): the till asks for the prescription when it is on a bill. */
export async function setRequiresPrescriptionAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(z.object({ product_id: uuid, value: z.boolean() }), input, { perm: "products.manage" }, async (data, ctx) => {
    unwrap(
      await ctx.supabase
        .from("products")
        .update({ requires_prescription: data.value })
        .eq("id", data.product_id)
        .eq("business_id", ctx.business.id),
    );
    revalidatePath(`/app/products/${data.product_id}`);
    revalidatePath("/app/pos");
    return undefined;
  });
}
