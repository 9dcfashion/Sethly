"use server";

import { revalidatePath } from "next/cache";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { formatDate, istDateString } from "@/lib/dates";
import { creditNoteDeadline } from "@/lib/gst-return/period";
import type { ServerClient } from "@/lib/supabase/server";
import { loadPayoutOrders } from "./queries";
import {
  assignBrandSchema,
  brandSchema,
  cancelChannelOrderSchema,
  channelCancelSchema,
  channelPricesSchema,
  channelSchema,
  claimSchema,
  deletePayoutSchema,
  enteredTwiceSchema,
  openChannelOrderSchema,
  payoutPeriodSchema,
  payoutSchema,
  refundChannelBillSchema,
  setOrderChannelSchema,
  setOrderChargesSchema,
  settlePayoutSchema,
} from "./schema";
import type { PayoutOrder } from "./types";

/**
 * Online channels (Swiggy, Zomato…), brands and payouts. Each action validates
 * with Zod and checks the permission; the database functions check it again
 * (migration 20261219090000) and write the audit entries.
 */

interface RpcError {
  message?: string;
  code?: string;
  hint?: string | null;
  details?: string | null;
}

const HINT_MESSAGES: Record<string, string> = {
  channel_invalid: "This app is switched off. Turn it on in Online orders.",
  order_closed: "This order is already paid or cancelled.",
  bill_paid: "A bill of this order is already paid, so this cannot change now.",
  payout_settled: "This payout is marked settled. Open it again to change it.",
  cancel_window_passed: "This bill is too old to cancel.",
};

/** The database message names the order or the app: use it for these. */
const OWN_MESSAGE_HINTS = new Set(["channel_ref_taken", "invalid", "reason_required", "operator_tax"]);

function rpc<T>(result: { data: T; error: RpcError | null }): T {
  const hint = result.error?.hint ?? "";
  if (result.error && OWN_MESSAGE_HINTS.has(hint) && result.error.message) throw new ActionError(result.error.message);
  if (result.error && HINT_MESSAGES[hint]) throw new ActionError(HINT_MESSAGES[hint]);
  return unwrap(result);
}

function refreshOrders() {
  revalidatePath("/app/orders", "layout");
}

// ── App orders ───────────────────────────────────────────────────────────────

/** Enter an app order: the app, its order number, the brand. The same number again opens that order. */
export async function openChannelOrderAction(input: unknown): Promise<ActionResult<{ id: string; order_no: number; existing: boolean }>> {
  return runAction(openChannelOrderSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const result = rpc(await ctx.supabase.rpc("open_channel_order", { p: data })) as { id?: string; order_no?: number; existing?: boolean } | null;
    if (!result?.id) throw new ActionError("The order could not be opened. Please try again.");
    refreshOrders();
    return { id: result.id, order_no: Number(result.order_no), existing: result.existing === true };
  });
}

/** Put an order on an app (or back on the restaurant's own), with the app's order number and brand. */
export async function setOrderChannelAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(setOrderChannelSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(
      await ctx.supabase.rpc("set_order_channel", {
        p_order_id: data.order_id,
        p_channel_id: data.channel_id,
        p_ref: data.channel_order_ref,
        p_brand_id: data.brand_id,
      }),
    );
    refreshOrders();
    return null;
  });
}

/** Packing and delivery charges of an order (null keeps the current one). */
export async function setOrderChargesAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(setOrderChargesSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(
      await ctx.supabase.rpc("set_order_charges", {
        p_order_id: data.order_id,
        p_packing_paise: data.packing_charge_paise ?? null,
        p_delivery_paise: data.delivery_charge_paise ?? null,
      }),
    );
    refreshOrders();
    return null;
  });
}

/** The app cancelled the order: the food (cooked or not), the reason, the compensation it promised. */
export async function cancelChannelOrderAction(input: unknown): Promise<ActionResult<{ written_off_paise: number }>> {
  return runAction(cancelChannelOrderSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    // With a manager's PIN approval (kind cancel_order) the cooked order can be cancelled by
    // someone without orders.void (lib/approvals, cancel_channel_order_approved).
    const args = {
      p_order_id: data.order_id,
      p_reason: data.reason,
      p_compensation_paise: data.compensation_paise ?? null,
      p_food: data.food,
    };
    const result = rpc(
      data.approval_id
        ? await ctx.supabase.rpc("cancel_channel_order_approved", { ...args, p_approval_id: data.approval_id })
        : await ctx.supabase.rpc("cancel_channel_order", args),
    ) as { written_off_paise?: number } | null;
    refreshOrders();
    revalidatePath("/app/kitchen");
    return { written_off_paise: Number(result?.written_off_paise ?? 0) };
  });
}

// ── Set-up: apps, prices, brands ─────────────────────────────────────────────

export async function saveChannelAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(channelSchema, input, { perm: "menu.manage" }, async (data, ctx) => {
    const row = {
      name: data.name,
      tax_by_operator: data.tax_by_operator,
      operator_name: data.operator_name,
      operator_gstin: data.operator_gstin,
      price_markup_percent: data.price_markup_percent,
      packing_charge_paise: data.packing_charge_paise,
      commission_percent: data.commission_percent,
      is_active: data.is_active,
      kind: data.kind,
      tcs_percent: data.tcs_percent,
      tds_percent: data.tds_percent,
      fees_itc: data.fees_itc,
    };
    const result = data.id
      ? await ctx.supabase.from("sales_channels").update(row).eq("business_id", ctx.business.id).eq("id", data.id).select("id").single()
      : await ctx.supabase.from("sales_channels").insert({ ...row, business_id: ctx.business.id, created_by: ctx.user.id }).select("id").single();
    if (result.error?.code === "23505") throw new ActionError("You already have an app with this name");
    const saved = unwrap(result) as { id: string };
    revalidatePath("/app/channels", "layout");
    refreshOrders();
    return { id: saved.id };
  });
}

/** Exact app prices; a null price takes the dish off the list (it follows the markup again). */
export async function saveChannelPricesAction(input: unknown): Promise<ActionResult<{ saved: number; removed: number }>> {
  return runAction(channelPricesSchema, input, { perm: "menu.manage" }, async (data, ctx) => {
    const set = data.prices.filter((p) => p.price_paise !== null);
    const removed = data.prices.filter((p) => p.price_paise === null).map((p) => p.product_id);
    if (set.length > 0) {
      unwrap(
        await ctx.supabase.from("sales_channel_prices").upsert(
          set.map((p) => ({ channel_id: data.channel_id, product_id: p.product_id, business_id: ctx.business.id, price_paise: p.price_paise, updated_by: ctx.user.id })),
          { onConflict: "channel_id,product_id" },
        ),
      );
    }
    if (removed.length > 0) {
      unwrap(
        await ctx.supabase
          .from("sales_channel_prices")
          .delete()
          .eq("business_id", ctx.business.id)
          .eq("channel_id", data.channel_id)
          .in("product_id", removed),
      );
    }
    revalidatePath("/app/channels", "layout");
    return { saved: set.length, removed: removed.length };
  });
}

export async function saveBrandAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(brandSchema, input, { perm: "menu.manage" }, async (data, ctx) => {
    const row = { name: data.name, color: data.color, is_active: data.is_active };
    const result = data.id
      ? await ctx.supabase.from("brands").update(row).eq("business_id", ctx.business.id).eq("id", data.id).select("id").single()
      : await ctx.supabase.from("brands").insert({ ...row, business_id: ctx.business.id, created_by: ctx.user.id }).select("id").single();
    if (result.error?.code === "23505") throw new ActionError("You already have a brand with this name");
    const saved = unwrap(result) as { id: string };
    revalidatePath("/app/channels", "layout");
    return { id: saved.id };
  });
}

/** Put menu categories and dishes under a brand (no brand: take them off). */
export async function assignBrandAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(assignBrandSchema, input, { perm: "menu.manage" }, async (data, ctx) => {
    if (data.category_ids.length === 0 && data.product_ids.length === 0) throw new ActionError("Pick a category or a dish");
    rpc(
      await ctx.supabase.rpc("assign_brand", {
        p_business_id: ctx.business.id,
        p_brand_id: data.brand_id,
        p_category_ids: data.category_ids,
        p_product_ids: data.product_ids,
      }),
    );
    revalidatePath("/app/channels", "layout");
    return null;
  });
}

// ── Payouts ──────────────────────────────────────────────────────────────────

/** Our orders of the app for the payout's period, to match against the statement. */
export async function payoutOrdersAction(input: unknown): Promise<ActionResult<PayoutOrder[]>> {
  return runAction(payoutPeriodSchema, input, { perm: "reports.view" }, async (data, ctx) => {
    if (data.outlet_id && !ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    try {
      return await loadPayoutOrders(ctx, { channelId: data.channel_id, outletId: data.outlet_id, from: data.period_from, to: data.period_to });
    } catch (error) {
      throw new ActionError(error instanceof Error ? error.message : "Could not load the orders. Please try again.");
    }
  });
}

export async function savePayoutAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(payoutSchema, input, { perm: "reports.view" }, async (data, ctx) => {
    // Booking the fees writes a purchase bill: it needs the purchase permissions too.
    if (data.book_fees && !(ctx.can("purchases.create") && ctx.can("purchases.post"))) {
      throw new ActionError("Booking the fees as a purchase needs the purchases permission. Save without booking, or ask the owner.");
    }
    if (data.outlet_id && !ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const id = rpc(await ctx.supabase.rpc("save_channel_payout", { p: data })) as string | null;
    if (!id) throw new ActionError("The payout could not be saved. Please try again.");
    revalidatePath("/app/channels", "layout");
    if (data.book_fees) revalidatePath("/app/purchases");
    return { id };
  });
}

/** Take off a payout typed wrongly (open payouts only); its booked fee bill is cancelled. */
export async function deletePayoutAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(deletePayoutSchema, input, { perm: "reports.view" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("delete_channel_payout", { p_payout_id: data.payout_id }));
    revalidatePath("/app/channels", "layout");
    revalidatePath("/app/purchases");
    return null;
  });
}

// ── Refunds, duplicates, cancelled orders, claims ────────────────────────────

function refreshBill(invoiceId: string) {
  revalidatePath("/app/sales");
  revalidatePath(`/app/sales/${invoiceId}`);
  revalidatePath("/app/channels", "layout");
}

/** s.34(2): a GST credit note cannot reduce tax after 30 Nov following the bill's financial year. */
async function assertCreditNoteAllowed(ctx: { supabase: ServerClient }, invoiceId: string): Promise<void> {
  const { data: bill } = await ctx.supabase
    .from("sales_invoices")
    .select("invoice_number, invoice_date, cgst_paise, sgst_paise, igst_paise, cess_paise")
    .eq("id", invoiceId)
    .maybeSingle<{ invoice_number: string; invoice_date: string; cgst_paise: number; sgst_paise: number; igst_paise: number; cess_paise: number }>();
  if (bill && bill.cgst_paise + bill.sgst_paise + bill.igst_paise + bill.cess_paise > 0) {
    const deadline = creditNoteDeadline(bill.invoice_date);
    if (istDateString() > deadline) {
      throw new ActionError(
        `Bill ${bill.invoice_number} is dated ${formatDate(bill.invoice_date)}. GST credit notes for it were allowed only until ${formatDate(deadline)} (section 34), so its GST cannot be reduced now.`,
      );
    }
  }
}

/**
 * "Refunded by the app": the app refunded the customer and takes it back from its payout.
 * A credit note with nothing paid out by the shop; goods go back on the shelf only when
 * they came back fine; food keeps its cost.
 */
export async function refundChannelBillAction(
  input: unknown,
): Promise<ActionResult<{ creditNoteId: string; creditNoteNumber: string; totalPaise: number }>> {
  return runAction(refundChannelBillSchema, input, { perm: "sales.credit_note" }, async (data, ctx) => {
    await assertCreditNoteAllowed(ctx, data.invoice_id);
    const result = rpc(
      await ctx.supabase.rpc("refund_channel_bill", {
        p: {
          invoice_id: data.invoice_id,
          condition: data.condition,
          reason: data.reason,
          items: data.items,
          claim_paise: data.claim_paise,
        },
      }),
    ) as { credit_note_id?: string; credit_note_number?: string; total_paise?: number } | null;
    if (!result?.credit_note_id) throw new ActionError("The refund could not be recorded. Please try again.");
    refreshBill(data.invoice_id);
    return { creditNoteId: result.credit_note_id, creditNoteNumber: result.credit_note_number ?? "", totalPaise: Number(result.total_paise ?? 0) };
  });
}

/**
 * A bill entered twice (it is not in the app's statement): cancelled, or, when it is too
 * old to cancel, credited in full with nothing paid out.
 */
export async function enteredTwiceAction(input: unknown): Promise<ActionResult<{ cancelled: boolean }>> {
  return runAction(enteredTwiceSchema, input, { perm: "sales.cancel" }, async (data, ctx) => {
    const cancel = await ctx.supabase.rpc("cancel_sales_invoice", {
      p_invoice_id: data.invoice_id,
      p_reason: "Entered twice: not in the app's statement",
    });
    if (!cancel.error) {
      refreshBill(data.invoice_id);
      return { cancelled: true };
    }
    if (cancel.error.hint !== "cancel_window_passed") rpc(cancel);
    if (!ctx.can("sales.credit_note")) throw new ActionError("This bill is too old to cancel. Someone who may issue credit notes can credit it instead.");
    await assertCreditNoteAllowed(ctx, data.invoice_id);
    rpc(
      await ctx.supabase.rpc("refund_channel_bill", {
        p: { invoice_id: data.invoice_id, condition: "restocked", reason: "Entered twice: not in the app's statement" },
      }),
    );
    refreshBill(data.invoice_id);
    return { cancelled: false };
  });
}

/** A marketplace order cancelled before it was billed ("out of stock"): no bill, the reason is kept. */
export async function recordChannelCancelAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(channelCancelSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const id = rpc(await ctx.supabase.rpc("record_channel_order_cancel", { p: data })) as string | null;
    if (!id) throw new ActionError("The cancellation could not be saved. Please try again.");
    revalidatePath("/app/channels", "layout");
    return { id };
  });
}

/** A claim against the app or the courier: paid, refused, or open again. */
export async function settleClaimAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(claimSchema, input, { perm: ["reports.view", "sales.credit_note"] }, async (data, ctx) => {
    rpc(
      await ctx.supabase.rpc("settle_channel_claim", {
        p_refund_id: data.refund_id,
        p_status: data.status,
        p_paid_paise: data.paid_paise ?? null,
        p_note: data.note,
      }),
    );
    revalidatePath("/app/channels", "layout");
    revalidatePath("/app/sales", "layout");
    return null;
  });
}

export async function settlePayoutAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(settlePayoutSchema, input, { perm: "reports.view" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("settle_channel_payout", { p_payout_id: data.payout_id, p_settled: data.settled }));
    revalidatePath("/app/channels", "layout");
    return null;
  });
}
