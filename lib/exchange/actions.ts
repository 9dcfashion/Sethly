"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, describeDbError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { normaliseMobile } from "@/lib/gst";
import { postInvoice } from "@/lib/sales/post";
import { createAdminClient } from "@/lib/supabase/admin";
import { uuid } from "@/lib/validation/common";
import { parseExchangeResult, parseFoundBills, parseReturnBill, parseStoreCredits } from "./parse";
import { exchangeInputSchema, findBillsSchema, returnWindowSchema, storeCreditLookupSchema } from "./schema";
import type { ExchangeResult, FoundBill, ReturnBill, StoreCredit } from "./types";

const RETURNS = { perm: ["sales.exchange", "sales.credit_note"] } as const;

/** Bills by number, customer phone or name; recent bills when the box is empty. */
export async function findBillsForReturnAction(input: unknown): Promise<ActionResult<FoundBill[]>> {
  return runAction(findBillsSchema, input, RETURNS, async (data, ctx) => {
    const rows = unwrap(await ctx.supabase.rpc("find_bills_for_return", { p_business_id: ctx.business.id, p_query: data.query || null }));
    return parseFoundBills(rows);
  });
}

/** One bill with its lines and what was already returned. */
export async function loadReturnBillAction(input: unknown): Promise<ActionResult<ReturnBill>> {
  return runAction(z.object({ invoice_id: uuid }), input, RETURNS, async (data, ctx) => {
    const [bill, units] = await Promise.all([
      ctx.supabase.rpc("return_bill", { p_invoice_id: data.invoice_id }),
      ctx.supabase.from("units").select("code, allow_decimal"),
    ]);
    if (bill.error) throw new ActionError(bill.error.code === "42501" ? "Bill not found" : describeDbError(bill.error));
    const decimal = new Set(((units.data ?? []) as Array<{ code: string; allow_decimal: boolean }>).filter((u) => u.allow_decimal).map((u) => u.code));
    return parseReturnBill(bill.data, decimal);
  });
}

/**
 * The one confirm of the return/exchange screen. With new items, the bill goes
 * through postInvoice (same checks as any POS bill: GST recomputed, tax rates,
 * discount limit, stock) into post_exchange, which issues the credit note,
 * applies it to the bill and saves both in one transaction. Safe to retry.
 */
export async function postExchangeAction(input: unknown): Promise<ActionResult<ExchangeResult>> {
  return runAction(exchangeInputSchema, input, RETURNS, async (data, ctx) => {
    const exchange = {
      invoice_id: data.invoice_id,
      lines: data.lines.map((l) => ({ invoice_item_id: l.invoice_item_id, quantity: l.quantity, reason: l.reason, restock: l.restock })),
      refund_mode: data.refund_mode,
      override_reason: data.override_reason,
      note: data.note,
      // Never trusted from the client: post_exchange_approved checks the manager's approval
      // (their PIN was checked when it was granted) and fills in approved_by itself.
      approved_by: null,
      ...(data.approval_id ? { approval_id: data.approval_id } : {}),
    };
    const rpc = data.approval_id ? "post_exchange_approved" : "post_exchange";
    const admin = createAdminClient();

    let duplicate = false;
    let warnings: Array<{ code: string; message: string }> = [];
    if (data.sale) {
      if (!ctx.can("sales.create")) throw new ActionError("You are not allowed to create bills");
      // Exchange bills use the outlet's server series (never a device's offline numbers).
      const sale = { ...data.sale, device: null, invoice_number: null, invoice_date: null };
      const posted = await postInvoice(ctx, sale, "pos_online", { rpc, extra: { exchange } });
      if (!posted.ok) throw new ActionError(posted.message);
      duplicate = posted.duplicate;
      warnings = posted.warnings;
    } else {
      const { data: result, error } = await admin.rpc(rpc, {
        p_actor: ctx.user.id,
        p: { business_id: ctx.business.id, outlet_id: ctx.outlet?.id ?? null, client_uuid: data.client_uuid, exchange },
      });
      if (error) throw new ActionError(describeDbError(error));
      refresh(data.invoice_id);
      return parseExchangeResult(result);
    }

    const { data: row, error: readError } = await admin
      .from("exchanges")
      .select("id")
      .eq("business_id", ctx.business.id)
      .eq("client_uuid", data.client_uuid)
      .maybeSingle();
    if (readError || !row) throw new ActionError("The exchange was saved, but could not be shown. Open Sales to see it.");
    const { data: result, error } = await admin.rpc("exchange_result", { p_exchange_id: row.id, p_duplicate: duplicate, p_warnings: warnings });
    if (error) throw new ActionError("The exchange was saved, but could not be shown. Open Sales to see it.");
    refresh(data.invoice_id);
    return parseExchangeResult(result);
  });
}

function refresh(invoiceId: string) {
  revalidatePath("/app/sales");
  revalidatePath(`/app/sales/${invoiceId}`);
}

/** Store credit with something left, by credit note number, customer or mobile number (for paying a bill). */
export async function findStoreCreditsAction(input: unknown): Promise<ActionResult<StoreCredit[]>> {
  return runAction(storeCreditLookupSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    let query = ctx.supabase
      .from("store_credits")
      .select("id, code, balance_paise, original_paise, customer_name, customer_phone, created_at")
      .eq("business_id", ctx.business.id)
      .gt("balance_paise", 0)
      .order("created_at", { ascending: false })
      .limit(10);
    if (data.code) {
      // Exact number, any case (codes contain "/" and "-", never wildcards).
      query = query.ilike("code", data.code.replace(/[\\%_]/g, (c) => `\\${c}`));
    } else if (data.customer_id) {
      query = query.eq("customer_id", data.customer_id);
    } else {
      const phone = normaliseMobile(data.phone);
      if (!phone) throw new ActionError("Enter a valid mobile number");
      query = query.eq("customer_phone", phone);
    }
    return parseStoreCredits(unwrap(await query));
  });
}

/** Settings: how many days a return is accepted for (or no limit). */
export async function saveReturnWindowAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(returnWindowSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    unwrap(
      await ctx.supabase
        .from("businesses")
        .update({ return_window_on: data.enabled, return_window_days: data.days })
        .eq("id", ctx.business.id),
    );
    revalidatePath("/app", "layout");
    return null;
  });
}
