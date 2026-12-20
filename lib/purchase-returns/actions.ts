"use server";

import { revalidatePath } from "next/cache";
import { runAction, unwrap, type ActionResult } from "@/lib/actions";
import { cancelReturnSchema, matchReturnSchema, postReturnSchema } from "./schema";

/**
 * Debit notes (purchase returns and shortage claims). Every write is a
 * security-definer function called as the signed-in user: it checks
 * purchases.post and outlet access again, values the goods, moves stock and
 * writes the audit log.
 */

function refresh(billId?: string) {
  revalidatePath("/app/purchases", "layout");
  revalidatePath("/app/vendors", "layout");
  revalidatePath("/app/inventory", "layout");
  if (billId) revalidatePath(`/app/purchases/${billId}`);
}

/** Send goods back to the supplier against a posted bill. Safe to retry with the same client_uuid. */
export async function postPurchaseReturnAction(input: unknown): Promise<ActionResult<{ id: string; document_number: string; total_paise: number }>> {
  return runAction(postReturnSchema, input, { perm: "purchases.post" }, async (data, ctx) => {
    const result = unwrap(
      await ctx.supabase.rpc("post_purchase_return", {
        p: {
          client_uuid: data.client_uuid,
          purchase_bill_id: data.purchase_bill_id,
          reason: data.reason,
          items: data.items.map((i) => ({ purchase_bill_item_id: i.purchase_bill_item_id, quantity: i.quantity, batch_id: i.batch_id })),
        },
      }),
    ) as { id: string; document_number: string; total_paise: number };
    refresh(data.purchase_bill_id);
    return { id: result.id, document_number: result.document_number, total_paise: Number(result.total_paise) };
  });
}

/** Cancel a debit note. A return puts the goods back in stock; a shortage claim means they arrived. */
export async function cancelPurchaseReturnAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(cancelReturnSchema, input, { perm: "purchases.post" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("cancel_purchase_return", { p_return_id: data.id, p_reason: data.reason }));
    refresh();
    return undefined;
  });
}

/** The supplier's credit note arrived: write its number on the debit note, which closes the claim. */
export async function matchPurchaseReturnAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(matchReturnSchema, input, { perm: "purchases.post" }, async (data, ctx) => {
    unwrap(
      await ctx.supabase.rpc("match_purchase_return", {
        p_return_id: data.id,
        p_credit_note_no: data.credit_note_no,
        p_credit_note_date: data.credit_note_date,
      }),
    );
    // The supplier rounded its credit note (within ₹1): what is owed follows its figure (wave 2 stock, D27).
    if (data.vendor_total_paise !== null && data.vendor_total_paise !== undefined) {
      unwrap(await ctx.supabase.rpc("set_purchase_return_vendor_total", { p_return_id: data.id, p_total_paise: data.vendor_total_paise }));
    }
    refresh();
    return undefined;
  });
}
