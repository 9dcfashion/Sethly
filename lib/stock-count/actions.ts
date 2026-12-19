"use server";

import { revalidatePath } from "next/cache";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { postCountSchema } from "./schema";

/**
 * Save a stock count: one document, every typed row at once. post_stock_count
 * checks inventory.adjust and outlet access again, works out each difference
 * from the live stock, writes the movements with their reasons and the audit
 * entry. Safe to retry with the same client_uuid.
 */
export async function postStockCountAction(
  input: unknown,
): Promise<ActionResult<{ id: string; count_no: number; lines: number; changed: number }>> {
  return runAction(postCountSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) {
      throw new ActionError("Choose an outlet you have access to", { outlet_id: ["Choose an outlet you have access to"] });
    }
    const result = unwrap(
      await ctx.supabase.rpc("post_stock_count", {
        p: { client_uuid: data.client_uuid, outlet_id: data.outlet_id, note: data.note, items: data.items },
      }),
    ) as { id: string; count_no: number; lines: number; changed: number };
    revalidatePath("/app/inventory", "layout");
    revalidatePath("/app/wastage");
    return { id: result.id, count_no: Number(result.count_no), lines: Number(result.lines), changed: Number(result.changed) };
  });
}
