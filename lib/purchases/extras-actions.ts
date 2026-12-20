"use server";

import { revalidatePath } from "next/cache";
import { runAction, unwrap, type ActionResult } from "@/lib/actions";
import { cancelLandedCostSchema, landedCostSchema, rateCreditSchema } from "./extras-schema";

/**
 * Supplier rate-difference credit notes and landed cost (D27). Each calls a
 * security-definer function as the signed-in user, which checks purchases.post
 * and outlet access again, works out the money and writes the audit log.
 */

function refresh(billId: string) {
  revalidatePath(`/app/purchases/${billId}`);
  revalidatePath("/app/purchases", "layout");
  revalidatePath("/app/vendors", "layout");
}

/** The supplier cut the rate on some lines: record its credit note (no stock moves). Safe to retry. */
export async function recordRateCreditAction(input: unknown): Promise<ActionResult<{ id: string; document_number: string; total_paise: number }>> {
  return runAction(rateCreditSchema, input, { perm: "purchases.post" }, async (data, ctx) => {
    const r = unwrap(await ctx.supabase.rpc("post_supplier_rate_credit", { p: data })) as { id: string; document_number: string; total_paise: number };
    refresh(data.purchase_bill_id);
    return { id: r.id, document_number: r.document_number, total_paise: Number(r.total_paise) };
  });
}

/** Spread a courier / freight charge over the bill's goods. Safe to retry. */
export async function addLandedCostAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(landedCostSchema, input, { perm: "purchases.post" }, async (data, ctx) => {
    const r = unwrap(await ctx.supabase.rpc("add_landed_cost", { p: data })) as { id: string };
    refresh(data.purchase_bill_id);
    return { id: r.id };
  });
}

export async function cancelLandedCostAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(cancelLandedCostSchema, input, { perm: "purchases.post" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("cancel_landed_cost", { p_id: data.id, p_reason: data.reason }));
    refresh(data.purchase_bill_id);
    return undefined;
  });
}
