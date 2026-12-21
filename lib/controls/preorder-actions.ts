"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, describeDbError, runAction, type ActionResult } from "@/lib/actions";
import { cancelAdvanceSchema } from "@/lib/advances/schema";
import { uuidOptional } from "@/lib/validation/common";

/**
 * Wave 3 controls (D23 16:05): cancel a pre-order that is already being made (or ready). Someone
 * who cannot approve it brings a manager's approval (PIN here or from the phone); the cancel is
 * logged for the owner and the app then prints the cancel slip for the decorating table.
 * supabase/migrations/20261223050200_controls_w3_preorder_cancel.sql.
 */
const schema = z.intersection(cancelAdvanceSchema, z.object({ approval_id: uuidOptional }));

export interface ControlledCancelResult {
  refunded_paise: number;
  kept_paise: number;
  vouchers: Array<{ id: string; voucher_number: string; amount_paise: number }>;
  /** The order had gone for making: print the cancel slip. */
  started: boolean;
  approvedBy: string | null;
}

export async function cancelStartedOrderAction(input: unknown): Promise<ActionResult<ControlledCancelResult>> {
  return runAction(schema, input, { perm: ["sales.create", "orders.take"] }, async (data, ctx) => {
    const { data: result, error } = await ctx.supabase.rpc("cancel_advance_order_controlled", {
      p_order_id: data.order_id,
      p: { refund_paise: data.refund_paise, mode: data.mode, reference: data.reference, reason: data.reason, client_uuid: data.client_uuid },
      p_approval_id: data.approval_id ?? null,
    });
    if (error) {
      if (error.hint === "approval_required") throw new ActionError("This order is already being made. A manager approves cancelling it.");
      const text = describeDbError(error);
      throw new ActionError(text === "Something went wrong" ? "Could not cancel the order. Please try again." : text);
    }
    revalidatePath("/app/preorders");
    revalidatePath(`/app/preorders/${data.order_id}`);
    revalidatePath("/app/orders");
    const r = result as { refunded_paise: number | string; kept_paise: number | string; vouchers: ControlledCancelResult["vouchers"]; started: boolean; approved_by: string | null };
    return {
      refunded_paise: Number(r.refunded_paise),
      kept_paise: Number(r.kept_paise),
      vouchers: r.vouchers ?? [],
      started: !!r.started,
      approvedBy: r.approved_by ?? null,
    };
  });
}
