"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, describeDbError, runAction, type ActionResult } from "@/lib/actions";
import { uuid, uuidOptional } from "@/lib/validation/common";

/**
 * The owner's credit allowance for one sales order (D12): "this order may take
 * Sai's khata up to ₹90,000". Set from the order page or with the answer to a
 * cashier's phone request; every bill of the order within it then goes through
 * (sales_order_credit_caps, 20261223020000). The database re-checks who may.
 */

const setCapSchema = z.object({
  order_id: uuid,
  /** 0 takes it back. */
  cap_paise: z.number().int("Amounts must be whole paise").min(0).max(99_99_99_99_999),
  request_id: uuidOptional,
  note: z.string().trim().max(200).nullish(),
});

export interface SavedCreditCap {
  capPaise: number;
  approvedByName: string | null;
}

export async function setOrderCreditCapAction(input: unknown): Promise<ActionResult<SavedCreditCap>> {
  return runAction(setCapSchema, input, { perm: "approvals.grant" }, async (data, ctx) => {
    if (!ctx.can("khata.manage")) throw new ActionError("Only the owner or a manager who approves khata over the limit can allow more credit.");
    const { data: r, error } = await ctx.supabase.rpc("set_order_credit_cap", {
      p_order_id: data.order_id,
      p_cap_paise: data.cap_paise,
      p_request_id: data.request_id ?? null,
      p_note: data.note ?? null,
    });
    if (error) {
      const text = describeDbError(error);
      throw new ActionError(text === "Something went wrong" ? "Could not save. Please try again." : text);
    }
    revalidatePath(`/app/preorders/${data.order_id}`);
    const row = r as { cap_paise: number | string; approved_by_name: string | null };
    return { capPaise: Number(row.cap_paise), approvedByName: row.approved_by_name };
  });
}

export interface CreditRequestOrder {
  orderId: string;
  orderNo: number;
  customerName: string;
  limitPaise: number | null;
  capPaise: number | null;
}

/** The order a cashier's "khata over the limit" request is for (null when it is not from an order). */
export async function orderCreditRequestAction(input: unknown): Promise<ActionResult<CreditRequestOrder | null>> {
  return runAction(z.object({ request_id: uuid }), input, { perm: "approvals.grant" }, async (data, ctx) => {
    if (!ctx.can("khata.manage")) return null;
    const { data: r, error } = await ctx.supabase.rpc("order_credit_request", { p_request_id: data.request_id });
    if (error || !r) return null;
    const row = r as { order_id: string; order_no: number; customer_name: string; limit_paise: number | string | null; cap_paise: number | string | null };
    return {
      orderId: row.order_id,
      orderNo: Number(row.order_no),
      customerName: row.customer_name,
      limitPaise: row.limit_paise === null ? null : Number(row.limit_paise),
      capPaise: row.cap_paise === null ? null : Number(row.cap_paise),
    };
  });
}
