"use server";

import { revalidatePath } from "next/cache";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { billNumbers, computeOrderBill, orderBillOptions } from "@/lib/restaurant/bill";
import { loadOrder } from "@/lib/restaurant/queries";
import { settleOrderBillAction } from "@/lib/settle/actions";
import { settleModeFor } from "./delivery";
import { deliveryChargeSchema, handoverSchema, orderIdOnly, refuseDeliverySchema, riderSchema, updateDeliverySchema } from "./schema";

/**
 * Own delivery: the rider, how the guest pays, out for delivery, delivered,
 * refused at the door, the rider's hand-over. The database functions re-check
 * every permission and rule (migration 20261219090100).
 */

interface RpcError {
  message?: string;
  code?: string;
  hint?: string | null;
  details?: string | null;
}

const HINT_MESSAGES: Record<string, string> = {
  rider_required: "Pick the rider first.",
  unsent_items: "Send the new dishes to the kitchen first.",
  order_pending: "Accept this order first.",
  order_closed: "This order is already closed.",
  handed_over: "The rider has already handed over the money for this order.",
};
const OWN_MESSAGE_HINTS = new Set(["invalid", "not_paid", "reason_required"]);

function rpc<T>(result: { data: T; error: RpcError | null }): T {
  const hint = result.error?.hint ?? "";
  if (result.error && OWN_MESSAGE_HINTS.has(hint) && result.error.message) throw new ActionError(result.error.message);
  if (result.error && hint === "handed_over" && result.error.message) throw new ActionError(result.error.message);
  if (result.error && HINT_MESSAGES[hint]) throw new ActionError(HINT_MESSAGES[hint]);
  return unwrap(result);
}

function refresh() {
  revalidatePath("/app/orders", "layout");
  revalidatePath("/app/kitchen");
  revalidatePath("/app/pickup");
}

/** Rider, how the guest pays, the note they pay with. Only what is sent changes. */
export async function updateOrderDeliveryAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(updateDeliverySchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const p: Record<string, unknown> = {};
    if (data.rider_id !== undefined) p.rider_id = data.rider_id;
    if (data.collect_mode !== undefined) p.collect_mode = data.collect_mode;
    if (data.pay_with_paise !== undefined) p.pay_with_paise = data.pay_with_paise;
    rpc(await ctx.supabase.rpc("update_order_delivery", { p_order_id: data.order_id, p }));
    refresh();
    return null;
  });
}

export async function dispatchOrderAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(orderIdOnly, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("dispatch_order", { p_order_id: data.order_id }));
    refresh();
    return null;
  });
}

export async function markDeliveredAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(orderIdOnly, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("mark_delivered", { p_order_id: data.order_id }));
    refresh();
    return null;
  });
}

/** Refused at the door: cancelled, cooked food written off, shelf goods back on the shelf. */
export async function refuseDeliveryAction(input: unknown): Promise<ActionResult<{ written_off_paise: number }>> {
  return runAction(refuseDeliverySchema, input, { perm: "orders.take" }, async (data, ctx) => {
    // With a manager's PIN approval (kind cancel_order): cooked food and a paid bill too (refuse_delivery_approved).
    const result = rpc(
      data.approval_id
        ? await ctx.supabase.rpc("refuse_delivery_approved", { p_order_id: data.order_id, p_reason: data.reason, p_approval_id: data.approval_id })
        : await ctx.supabase.rpc("refuse_delivery", { p_order_id: data.order_id, p_reason: data.reason }),
    ) as {
      written_off_paise?: number;
    } | null;
    refresh();
    revalidatePath("/app/sales");
    return { written_off_paise: Number(result?.written_off_paise ?? 0) };
  });
}

export async function saveRiderAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(riderSchema, input, { perm: "day.close" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const row = { name: data.name, phone: data.phone, float_paise: data.float_paise, is_active: data.is_active };
    const result = data.id
      ? await ctx.supabase.from("riders").update(row).eq("business_id", ctx.business.id).eq("id", data.id).select("id").single()
      : await ctx.supabase
          .from("riders")
          .insert({ ...row, business_id: ctx.business.id, outlet_id: data.outlet_id, created_by: ctx.user.id })
          .select("id")
          .single();
    if (result.error?.code === "23505") throw new ActionError("This outlet already has a rider with this name");
    const saved = unwrap(result) as { id: string };
    revalidatePath("/app/orders", "layout");
    return { id: saved.id };
  });
}

export async function setDeliveryChargeAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(deliveryChargeSchema, input, { perm: "menu.manage" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("set_delivery_charge", { p_outlet_id: data.outlet_id, p_paise: data.delivery_charge_paise }));
    revalidatePath("/app/orders", "layout");
    return null;
  });
}

export interface HandoverResult {
  id: string;
  short_paise: number;
  expected_cash_paise: number;
  expected_rider_upi_paise: number;
  /** Bills posted now, for orders the rider was paid for at the door. */
  billsPosted: number;
  warnings: string[];
}

/**
 * The rider hands over the night's money: each order he was paid for at the
 * door is billed with the way the guest paid (cash, or UPI to his own phone),
 * then the hand-over is recorded. Safe to retry with the same client_uuid:
 * paid orders are skipped and the hand-over is not recorded twice.
 */
export async function riderHandoverAction(input: unknown): Promise<ActionResult<HandoverResult>> {
  return runAction(handoverSchema, input, { perm: ["day.close"] }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const { data: riderRow } = await ctx.supabase
      .from("riders")
      .select("name")
      .eq("business_id", ctx.business.id)
      .eq("id", data.rider_id)
      .maybeSingle();
    const riderName = (riderRow as { name: string } | null)?.name ?? "rider";
    const warnings: string[] = [];
    let billsPosted = 0;

    for (const entry of data.orders) {
      const detail = await loadOrder(ctx, entry.order_id);
      if (!detail) throw new ActionError("An order of this hand-over was not found. Reload and try again.");
      const { order, items } = detail;
      const title = `Order #${order.order_no}`;
      if (order.refused_at) continue;
      if (entry.collect_mode && entry.collect_mode !== order.collect_mode && !order.sales_channel_id) {
        rpc(await ctx.supabase.rpc("update_order_delivery", { p_order_id: order.id, p: { collect_mode: entry.collect_mode } }));
      }
      if (order.status === "settled") continue;
      if (order.status !== "open" && order.status !== "billed") throw new ActionError(`${title} cannot be paid now (it is ${order.status}).`);
      if (!order.delivered_at) rpc(await ctx.supabase.rpc("mark_delivered", { p_order_id: order.id }));

      if (!ctx.can("sales.create")) throw new ActionError(`${title} is not paid yet and your role cannot take payments. Ask a manager.`);
      const { mode, riderUpi } = settleModeFor(entry.collect_mode ?? order.collect_mode);
      const options = orderBillOptions(order, ctx.business);
      const paidBills = new Set(detail.bills.filter((b) => b.invoice_id).map((b) => b.bill_no));
      for (const billNo of billNumbers(items).filter((n) => !paidBills.has(n))) {
        const total = computeOrderBill(items, { ...options, billNo }).totals.totalPaise;
        const settled = await settleOrderBillAction({
          order_id: order.id,
          bill_no: billNo,
          expected_total_paise: total,
          payments: total > 0 ? [{ mode, amount_paise: total, reference: riderUpi ? `Rider UPI · ${riderName}` : null }] : [],
          customer: { name: null, phone: null },
        });
        if (!settled.ok) throw new ActionError(`${title}: ${settled.error}`);
        billsPosted += 1;
        warnings.push(...settled.data.warnings.map((w) => `${title}: ${w}`));
      }
    }

    const result = rpc(
      await ctx.supabase.rpc("record_rider_handover", {
        p: {
          client_uuid: data.client_uuid,
          outlet_id: data.outlet_id,
          rider_id: data.rider_id,
          order_ids: data.orders.map((o) => o.order_id),
          cash_paise: data.cash_paise,
          rider_upi_paise: data.rider_upi_paise,
          float_paise: data.float_paise,
          note: data.note,
        },
      }),
    ) as { id: string; short_paise: number; expected_cash_paise: number; expected_rider_upi_paise: number } | null;
    if (!result?.id) throw new ActionError("The hand-over could not be saved. Please try again.");
    refresh();
    revalidatePath("/app/sales");
    return {
      id: result.id,
      short_paise: Number(result.short_paise),
      expected_cash_paise: Number(result.expected_cash_paise),
      expected_rider_upi_paise: Number(result.expected_rider_upi_paise),
      billsPosted,
      warnings,
    };
  });
}
