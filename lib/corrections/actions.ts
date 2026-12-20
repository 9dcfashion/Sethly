"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import {
  amendmentSchema,
  cancelIrnSchema,
  commercialNoteSchema,
  reissuePlanSchema,
  reissueSchema,
  saveIrnSchema,
  valueNoteSchema,
  withdrawAmendmentSchema,
} from "./schema";
import type { CommercialNoteResult, ReissueOutcome, ReissuePlan, ReissueResult, ValueNoteResult } from "./types";

function refreshBill(...invoiceIds: Array<string | null | undefined>) {
  revalidatePath("/app/sales");
  for (const id of invoiceIds) if (id) revalidatePath(`/app/sales/${id}`);
}

function refreshCustomers(...ids: Array<string | null | undefined>) {
  for (const id of ids) if (id) revalidatePath(`/app/customers/${id}`);
}

/** What "Change buyer" will do for this bill (and the picked customer's khata after it). */
export async function reissuePlanAction(input: unknown): Promise<ActionResult<ReissuePlan>> {
  return runAction(reissuePlanSchema, input, { perm: ["sales.view_all", "sales.view_own"] }, async (data, ctx) => {
    const plan = unwrap(await ctx.supabase.rpc("reissue_plan", { p_invoice_id: data.invoice_id, p_customer_id: data.customer_id })) as ReissuePlan | null;
    if (!plan) throw new ActionError("Bill not found");
    return plan;
  });
}

/**
 * Change the buyer of a bill (or move a khata bill to another customer): the database cancels it
 * (or credit-notes it when the month is filed) and reissues the same lines, moving the payments.
 * A cashier without the cancel permission, or a closed day, gets { needsApproval } back first.
 */
export async function reissueAction(input: unknown): Promise<ActionResult<ReissueOutcome>> {
  return runAction(reissueSchema, input, { perm: ["sales.cancel", "sales.create"] }, async (data, ctx) => {
    // Only what was typed goes in: a key left out takes the picked customer's own detail.
    const buyer = Object.fromEntries(Object.entries(data.buyer ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== ""));
    const { data: result, error } = await ctx.supabase.rpc("reissue_sales_invoice", {
      p_invoice_id: data.invoice_id,
      p: {
        client_uuid: data.client_uuid,
        reason: data.reason,
        customer_id: data.customer_id,
        buyer,
        approval_id: data.approval_id,
      },
    });
    if (error) {
      const text = `${error.message ?? ""}`;
      if (error.hint === "needs_approval" || error.hint === "day_locked" || /day has been closed/i.test(text)) {
        return { done: false as const, needsApproval: true as const, message: error.message ?? "A manager has to approve this." };
      }
      throw new ActionError(describeDbError(error));
    }
    const r = result as ReissueResult;
    refreshBill(data.invoice_id, r.new_invoice_id);
    refreshCustomers(r.old_customer_id, r.new_customer_id);
    revalidatePath("/app/orders");
    return { done: true as const, result: r };
  });
}

export async function saveIrnAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(saveIrnSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const at = Date.parse(data.ack_date);
    if (Number.isNaN(at)) throw new ActionError("Enter the acknowledgement date and time");
    unwrap(
      await ctx.supabase.rpc("save_invoice_irn", {
        p_invoice_id: data.invoice_id,
        p: { irn: data.irn, ack_no: data.ack_no, ack_date: new Date(at).toISOString(), signed_qr: data.signed_qr ?? null, source: data.source },
      }),
    );
    refreshBill(data.invoice_id);
    return null;
  });
}

export async function cancelIrnAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(cancelIrnSchema, input, { perm: "sales.cancel" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("cancel_invoice_irn", { p_invoice_id: data.invoice_id, p_reason_code: data.reason_code, p_remark: data.remark ?? null }));
    refreshBill(data.invoice_id);
    return null;
  });
}

/** GST credit note for an amount only (price drop, rate difference). No stock moves. */
export async function valueCreditNoteAction(input: unknown): Promise<ActionResult<ValueNoteResult>> {
  return runAction(valueNoteSchema, input, { perm: "sales.credit_note" }, async (data, ctx) => {
    const p = { client_uuid: data.client_uuid, reason: data.reason, kind: data.kind, lines: data.lines, refund_mode: data.refund_mode ?? null };
    const r = unwrap(
      data.approval_id
        ? await ctx.supabase.rpc("create_value_credit_note_approved", { p_invoice_id: data.invoice_id, p, p_approval_id: data.approval_id })
        : await ctx.supabase.rpc("create_value_credit_note", { p_invoice_id: data.invoice_id, p }),
    ) as ValueNoteResult;
    refreshBill(data.invoice_id);
    revalidatePath("/app/sales/credit-notes");
    return r;
  });
}

/** A discount outside GST (no tax reduced): lowers what the customer owes, the rest is paid back. */
export async function commercialCreditNoteAction(input: unknown): Promise<ActionResult<CommercialNoteResult>> {
  return runAction(commercialNoteSchema, input, { perm: "sales.credit_note" }, async (data, ctx) => {
    const r = unwrap(
      await ctx.supabase.rpc("create_commercial_credit_note", {
        p: {
          client_uuid: data.client_uuid,
          invoice_id: data.invoice_id,
          amount_paise: data.amount_paise,
          reason: data.reason,
          refund_mode: data.refund_mode ?? null,
        },
      }),
    ) as CommercialNoteResult;
    refreshBill(data.invoice_id);
    return r;
  });
}

/** Record a correction of a bill in a filed month (GSTR-1 Table 9A / 10). Owner only. */
export async function recordAmendmentAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(amendmentSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    const id = unwrap(
      await ctx.supabase.rpc("record_gst_amendment", {
        p_invoice_id: data.invoice_id,
        p: {
          kind: data.kind,
          gstin: data.gstin,
          name: data.name,
          address: data.address,
          place_of_supply_state: data.place_of_supply_state,
          reason: data.reason,
        },
      }),
    ) as string;
    refreshBill(data.invoice_id);
    revalidatePath("/app/reports/gst");
    return { id };
  });
}

export async function withdrawAmendmentAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(withdrawAmendmentSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    const { data: row } = await ctx.supabase.from("gst_amendments").select("invoice_id").eq("id", data.id).maybeSingle<{ invoice_id: string }>();
    unwrap(await ctx.supabase.rpc("withdraw_gst_amendment", { p_id: data.id, p_reason: data.reason }));
    refreshBill(row?.invoice_id);
    revalidatePath("/app/reports/gst");
    return null;
  });
}
