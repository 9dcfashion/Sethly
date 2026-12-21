"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction, type ActionResult } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import { chargesTax, GstEngineError, normaliseMobile } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { sendSoon } from "@/lib/notifications/send-soon";
import { postInvoice } from "@/lib/sales/post";
import { saleInputSchema } from "@/lib/validation/sales";
import { ilikeTerm } from "@/lib/list";
import { z } from "zod";
import { RESTAURANT_SAC } from "@/lib/validation/menu";
import { billLines, buildBillSale, checkBalance, planBill, type BillLine } from "./bill";
import { cancellationChargeLine, nothingLeftAfter, shipToKey } from "./sales-order";
import { describeChanges, refundReference, type ChangeSnapshot } from "./format";
import { orderEstimate } from "./money";
import { loadOrderPacks } from "./order-extras";
import { expandOrderPacks, splitBillPacks } from "./packs";
import { loadAdvanceOrder, loadOrderProgress, loadShipToOptions, sameGstinOutlets, type AdvanceDetail } from "./queries";
import {
  ADVANCE_MAX_ITEMS,
  billAdvanceOrderSchema,
  cancelAdvanceSchema,
  closeRestSchema,
  refundAfterFailureSchema,
  settleLeftSchema,
  productSearchSchema,
  refundAdvanceSchema,
  saveAdvanceOrderSchema,
  seatBookingSchema,
  setStatusSchema,
  takeAdvanceSchema,
  type SaveAdvanceOrderData,
} from "./schema";
import type { AdvanceProductOption } from "./types";

/**
 * Pre-orders and bookings: take, change, move through production, take an
 * advance, bill (advance applied), refund, cancel, seat a booking. The database
 * functions re-check every permission; these check first for a clean message.
 */

interface RpcError {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

function rpcError(error: RpcError | null, fallback: string): ActionError {
  if (!error) return new ActionError(fallback);
  const text = describeDbError(error);
  return new ActionError(text === "Something went wrong" ? fallback : text);
}

function revalidate(id?: string) {
  revalidatePath("/app/preorders");
  if (id) revalidatePath(`/app/preorders/${id}`);
}

function hasOutlet(ctx: AppContext, outletId: string) {
  return ctx.outlets.some((o) => o.id === outletId);
}

/** The customer record for the order: found by mobile number, or saved when this role may add customers. */
async function resolveCustomer(ctx: AppContext, data: SaveAdvanceOrderData): Promise<string | null> {
  const phone = data.customer.phone;
  if (!phone) return null;
  const { data: found } = await ctx.supabase
    .from("customers")
    .select("id")
    .eq("business_id", ctx.business.id)
    .eq("phone", phone)
    .maybeSingle<{ id: string }>();
  if (found) return found.id;
  if (!ctx.can("customers.manage")) return null;
  const { data: created, error } = await ctx.supabase
    .from("customers")
    .insert({
      business_id: ctx.business.id,
      name: data.customer.name,
      phone,
      gstin: data.customer.gstin,
      address_line1: data.customer.address,
      state_code: data.customer.gstin ? data.customer.gstin.slice(0, 2) : null,
      created_by: ctx.user.id,
    })
    .select("id")
    .single<{ id: string }>();
  if (created) return created.id;
  if (error?.code === "23505") {
    const { data: again } = await ctx.supabase.from("customers").select("id").eq("business_id", ctx.business.id).eq("phone", phone).maybeSingle<{ id: string }>();
    return again?.id ?? null;
  }
  return null; // the order is fine without a customer record
}

function snapshotOf(detail: AdvanceDetail): ChangeSnapshot {
  const o = detail.order;
  return {
    customer_name: o.customer_name,
    customer_phone: o.customer_phone,
    due_at: o.due_at,
    ends_at: o.ends_at,
    party_size: o.party_size,
    fulfilment: o.fulfilment,
    delivery_address: o.delivery_address,
    note: o.note,
    photo_path: o.photo_path,
    estimate_paise: Number(o.estimate_paise),
    items: detail.items.map((i) => ({
      description: i.description,
      quantity: i.quantity,
      unit_code: i.unit_code,
      unit_price_paise: Number(i.unit_price_paise),
      note: i.note,
    })),
    tables: detail.tables.map((t) => t.name),
  };
}

export interface SavedAdvanceOrder {
  id: string;
  order_no: number;
  voucher_id: string | null;
  voucher_number: string | null;
}

/** Take a new pre-order / booking (with its advance), or save changes to one. */
export async function saveAdvanceOrderAction(input: unknown): Promise<ActionResult<SavedAdvanceOrder>> {
  return runAction(saveAdvanceOrderSchema, input, { perm: ["sales.create", "orders.take"] }, async (data, ctx) => {
    if (!hasOutlet(ctx, data.outlet_id)) throw new ActionError("You do not have access to this outlet");
    if (data.kind === "preorder" && !ctx.can("sales.create")) throw new ActionError("Your role cannot take pre-orders. Ask the counter.");
    if (data.advance && !data.id && !ctx.can("sales.create")) {
      throw new ActionError("Your role cannot take money. Save the booking without an advance.");
    }
    if (data.photo_path && (!data.photo_path.startsWith(`${ctx.business.id}/`) || data.photo_path.includes(".."))) {
      throw new ActionError("That photo does not belong to this shop");
    }

    // Coils / boxes first, like the POS: 125 m of wire = 1 coil of 90 m + 35 m (D12). A changed order keeps its line numbers.
    const items = expandOrderPacks(data.items, await loadOrderPacks(ctx, data.items.map((i) => i.product_id)), { append: !!data.id });
    if (items.length > ADVANCE_MAX_ITEMS) throw new ActionError(`An order can have at most ${ADVANCE_MAX_ITEMS} items`);
    const estimate = orderEstimate(
      items.map((i) => ({ quantity: i.quantity, unit_price_paise: i.unit_price_paise, price_includes_tax: i.price_includes_tax, gst_rate: i.gst_rate })),
      { chargeTax: chargesTax(ctx.business.gst_scheme), roundOff: ctx.business.round_off_enabled },
    );

    let changeSummary: string | null = null;
    if (data.id) {
      const before = await loadAdvanceOrder(ctx, data.id);
      if (!before) throw new ActionError("This order was not found. Go back and open it again.");
      const tableNames = new Map(before.tables.map((t) => [t.id, t.name]));
      const after: ChangeSnapshot = {
        customer_name: data.customer.name,
        customer_phone: data.customer.phone,
        due_at: data.due_at,
        ends_at: data.ends_at,
        party_size: data.party_size,
        fulfilment: data.fulfilment,
        delivery_address: data.delivery_address,
        note: data.note,
        photo_path: data.photo_path,
        estimate_paise: estimate,
        items: items.map((i) => ({ description: i.description, quantity: i.quantity, unit_code: i.unit_code, unit_price_paise: i.unit_price_paise, note: i.note })),
        tables: data.table_ids.map((id) => tableNames.get(id) ?? "new table"),
      };
      changeSummary = describeChanges(snapshotOf(before), after);
    }

    const customerId = await resolveCustomer(ctx, data);
    const { data: result, error } = await ctx.supabase.rpc("save_advance_order_v2", {
      p: {
        id: data.id,
        client_uuid: data.client_uuid,
        outlet_id: data.outlet_id,
        kind: data.kind,
        supply_kind: data.supply_kind,
        customer_id: customerId,
        customer: data.customer,
        due_at: data.due_at,
        ends_at: data.ends_at,
        party_size: data.party_size,
        fulfilment: data.fulfilment,
        delivery_address: data.delivery_address,
        note: data.note,
        photo_path: data.photo_path,
        service_gst_rate: data.supply_kind === "service" ? data.service_gst_rate : 0,
        estimate_paise: estimate,
        items,
        table_ids: data.kind === "booking" ? data.table_ids : [],
        change_summary: changeSummary,
        advance: data.id ? null : data.advance,
      },
    });
    if (error) throw rpcError(error, "Could not save the order. Please try again.");
    const saved = result as SavedAdvanceOrder;
    revalidate(saved.id);
    if (data.kind === "booking") revalidatePath("/app/orders");
    return saved;
  });
}

export async function takeAdvanceAction(input: unknown): Promise<ActionResult<{ voucher_id: string; voucher_number: string }>> {
  return runAction(takeAdvanceSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const { data: result, error } = await ctx.supabase.rpc("take_advance_payment", {
      p_order_id: data.order_id,
      p: { amount_paise: data.amount_paise, mode: data.mode, reference: data.reference, client_uuid: data.client_uuid },
    });
    if (error) throw rpcError(error, "Could not save the advance. Please try again.");
    revalidate(data.order_id);
    return result as { voucher_id: string; voucher_number: string };
  });
}

export async function setAdvanceStatusAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(setStatusSchema, input, { perm: ["sales.create", "orders.take", "kitchen.use"] }, async (data, ctx) => {
    const { error } = await ctx.supabase.rpc("set_advance_order_status", { p_order_id: data.order_id, p_status: data.status });
    if (error) throw rpcError(error, "Could not change the status. Please try again.");
    revalidate(data.order_id);
    revalidatePath("/app/preorders/production");
    return undefined;
  });
}

export interface RefundResult {
  vouchers: Array<{ id: string; voucher_number: string; amount_paise: number }>;
}

export async function refundAdvanceAction(input: unknown): Promise<ActionResult<RefundResult>> {
  return runAction(refundAdvanceSchema, input, { perm: "sales.credit_note" }, async (data, ctx) => {
    const { data: result, error } = await ctx.supabase.rpc("refund_advance", {
      p_order_id: data.order_id,
      p: { amount_paise: data.amount_paise, mode: data.mode, reference: data.reference, reason: data.reason, client_uuid: data.client_uuid },
    });
    if (error) throw rpcError(error, "Could not refund the advance. Please try again.");
    revalidate(data.order_id);
    return result as RefundResult;
  });
}

export interface CancelResult {
  refunded_paise: number;
  kept_paise: number;
  vouchers: Array<{ id: string; voucher_number: string; amount_paise: number }>;
}

export async function cancelAdvanceOrderAction(input: unknown): Promise<ActionResult<CancelResult>> {
  return runAction(cancelAdvanceSchema, input, { perm: ["sales.create", "orders.take"] }, async (data, ctx) => {
    const { data: result, error } = await ctx.supabase.rpc("cancel_advance_order", {
      p_order_id: data.order_id,
      p: { refund_paise: data.refund_paise, mode: data.mode, reference: data.reference, reason: data.reason, client_uuid: data.client_uuid },
    });
    if (error) throw rpcError(error, "Could not cancel the order. Please try again.");
    revalidate(data.order_id);
    revalidatePath("/app/orders");
    const r = result as CancelResult;
    return { ...r, refunded_paise: Number(r.refunded_paise), kept_paise: Number(r.kept_paise) };
  });
}

/** The party has arrived: open their table order (booked menu loaded, advance attached). */
export async function seatBookingAction(input: unknown): Promise<ActionResult<{ order_id: string; order_no: number; items_added: boolean }>> {
  return runAction(seatBookingSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const { data: result, error } = await ctx.supabase.rpc("seat_booking", { p_order_id: data.order_id, p_client_uuid: data.client_uuid });
    if (error) throw rpcError(error, "Could not open the table. Please try again.");
    revalidate(data.order_id);
    revalidatePath("/app/orders", "layout");
    return result as { order_id: string; order_no: number; items_added: boolean };
  });
}

export interface BilledResult {
  invoiceId: string;
  invoiceNumber: string;
  publicToken: string;
  totalPaise: number;
  advancePaise: number;
  balancePaise: number;
  /** Advance left over and refunded (or still to refund when the role cannot). */
  extraPaise: number;
  extraRefunded: boolean;
  duplicate: boolean;
  warnings: string[];
  /** Something is still to be delivered on the order. */
  orderOpen?: boolean;
}

/** A stable request id per step of one action, so a retry never repeats a refund. */
function stepUuid(base: string, step: string): string {
  const h = createHash("sha256").update(`${base}:${step}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Give back part of an advance. When the first way failed (UPI "account
 * closed"), the failure is recorded and the money goes back another way, with
 * a manager's approval for a cashier. Returns the refund voucher numbers.
 */
async function giveBack(
  ctx: AppContext,
  orderId: string,
  amountPaise: number,
  mode: string,
  failed: { mode: string; reason: string } | null | undefined,
  approvalId: string | null | undefined,
  base: string,
  reason: string,
  reference: string | null = null,
): Promise<string[]> {
  // A cashier who may not refund: one call with the manager's PIN approval (D04, refund_advance_approved).
  if (!ctx.can("sales.credit_note")) {
    if (!approvalId) throw new ActionError("A manager has to approve giving the advance back.");
    const { data, error } = await ctx.supabase.rpc("refund_advance_approved", {
      p_order_id: orderId,
      p: { amount_paise: amountPaise, mode, reference, reason, approval_id: approvalId, failed: failed ?? null, client_uuid: stepUuid(base, "refund-approved") },
    });
    if (error) throw rpcError(error, "The money could not be given back");
    return ((data as { vouchers: Array<{ voucher_number: string }> }).vouchers ?? []).map((v) => v.voucher_number);
  }
  if (failed) {
    const { data: attempt, error } = await ctx.supabase.rpc("record_advance_refund_failure", {
      p_order_id: orderId,
      p: { amount_paise: amountPaise, mode: failed.mode, reason: failed.reason, client_uuid: stepUuid(base, "refund-failed") },
    });
    if (error) throw rpcError(error, "The failed refund could not be recorded");
    const { data, error: e2 } = await ctx.supabase.rpc("refund_advance_after_failure", {
      p_attempt_id: (attempt as { id: string }).id,
      p: { mode, approval_id: approvalId ?? null, client_uuid: stepUuid(base, "refund-again") },
    });
    if (e2) throw rpcError(e2, "The money could not be given back");
    return ((data as { vouchers: Array<{ voucher_number: string }> }).vouchers ?? []).map((v) => v.voucher_number);
  }
  const { data, error } = await ctx.supabase.rpc("refund_advance", {
    p_order_id: orderId,
    p: { amount_paise: amountPaise, mode, reason, reference, client_uuid: stepUuid(base, "refund") },
  });
  if (error) throw rpcError(error, "The money could not be given back");
  return ((data as { vouchers: Array<{ voucher_number: string }> }).vouchers ?? []).map((v) => v.voucher_number);
}

/**
 * Pickup / delivery: bill the order (weight and price as finally made), the
 * advance as the first payment, the balance by the modes given. Wave 2: a part
 * of the order (the rest stays open), to one of several places (a branch's
 * GSTIN, another state), at another outlet of the same GSTIN, with an old item
 * in exchange and/or a cancellation charge kept from the advance. When nothing
 * is left to deliver and the advance is more than the bill, the rest goes back
 * on a refund voucher (a failed refund is recorded and paid another way).
 */
export async function billAdvanceOrderAction(input: unknown): Promise<ActionResult<BilledResult>> {
  return runAction(billAdvanceOrderSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const detail = await loadAdvanceOrder(ctx, data.order_id);
    if (!detail) throw new ActionError("This order was not found. Go back and open it again.");
    const { order } = detail;
    if (order.status === "cancelled") throw new ActionError("This order is cancelled. There is nothing to bill.");
    if (order.status === "delivered") throw new ActionError(`This order is already billed${detail.invoiceNumber ? ` (${detail.invoiceNumber})` : ""}.`);
    const outletId = data.outlet_id ?? order.outlet_id;
    const outlet = ctx.outlets.find((o) => o.id === outletId);
    if (!outlet) throw new ActionError("You do not have access to this outlet");
    if (outletId !== order.outlet_id && !sameGstinOutlets(ctx, order.outlet_id).some((o) => o.id === outletId)) {
      throw new ActionError("The advance was taken under another GSTIN. Bill this order at an outlet with the same GSTIN.");
    }
    if (order.restaurant_order_id && detail.restaurantOrder && ["open", "billed", "pending"].includes(detail.restaurantOrder.status)) {
      throw new ActionError(`This booking is running as table order #${detail.restaurantOrder.order_no}. Take payment there.`);
    }
    const progress = await loadOrderProgress(ctx, order.id);

    // The lines delivered now: not skipped, and going to the chosen place.
    const skip = new Set(data.skip_lines);
    const place = data.ship_to ? shipToKey(data.ship_to.customer_id ?? null, data.ship_to.state ?? null) : null;
    const items = detail.items.filter(
      (i) => !skip.has(i.line_no) && (!place || shipToKey(i.ship_to_customer_id ?? null, i.ship_to_state ?? null) === place),
    );

    // Catalog lines carry the product's current GST rate (postInvoice checks it).
    const productIds = [...new Set([...items.map((i) => i.product_id), ...data.extra.map((e) => e.product_id)].filter((x): x is string => !!x))];
    const rates = new Map<string, number>();
    if (productIds.length > 0) {
      const { data: products } = await ctx.supabase.from("products").select("id, gst_rate").eq("business_id", ctx.business.id).in("id", productIds);
      for (const p of (products ?? []) as Array<{ id: string; gst_rate: number }>) rates.set(p.id, Number(p.gst_rate));
    }
    const extra: BillLine[] = data.extra.map((e) => ({
      product_id: e.product_id,
      description: e.description,
      hsn_code: e.hsn_code,
      quantity: e.quantity,
      unit_code: e.unit_code,
      unit_price_paise: e.unit_price_paise,
      price_includes_tax: e.price_includes_tax,
      gst_rate: e.gst_rate,
      meta: { sales_order_id: order.id },
    }));
    const priced = billLines(items, data.lines, extra).map((l, index) => {
      const withRate = l.product_id && rates.has(l.product_id) ? { ...l, gst_rate: rates.get(l.product_id) as number } : l;
      return index < items.length ? { ...withRate, meta: { sales_order_id: order.id, sales_order_line_id: items[index].id } } : withRate;
    });
    // What goes now per order line (in the line's unit), before coils are split off.
    const billedNow = new Map(items.map((i, index) => [i.line_no, Number(priced[index].quantity)]));
    // A line in metres is billed with full coils first, like the POS (each part counts against the same order line).
    const packs = await loadOrderPacks(ctx, items.map((i) => i.product_id));
    const lines = [...splitBillPacks(priced.slice(0, items.length), packs), ...priced.slice(items.length)];
    if (data.charge) {
      if (data.charge.amount_paise > detail.money.availablePaise) {
        throw new ActionError(`The charge is more than the advance left (${formatINR(detail.money.availablePaise)}).`);
      }
      if (!ctx.can("approvals.grant") && !data.charge.approval_id) throw new ActionError("A manager has to approve the cancellation charge.");
      lines.push(cancellationChargeLine(order, detail.items, data.charge.amount_paise, data.charge.approval_id ?? null, RESTAURANT_SAC));
    }
    if (lines.length === 0) throw new ActionError("Nothing to bill. Pick at least one line.");

    // Who the bill is for: the order's customer, or the branch this delivery goes to.
    let party = order;
    if (data.ship_to?.customer_id && data.ship_to.customer_id !== order.customer_id) {
      const { data: c } = await ctx.supabase
        .from("customers")
        .select("id, name, phone, gstin, address_line1")
        .eq("business_id", ctx.business.id)
        .eq("id", data.ship_to.customer_id)
        .maybeSingle<{ id: string; name: string; phone: string | null; gstin: string | null; address_line1: string | null }>();
      if (!c) throw new ActionError("The customer this delivery goes to was not found");
      party = { ...order, customer_id: c.id, customer_name: c.name, customer_phone: c.phone, customer_gstin: c.gstin, customer_address: c.address_line1 };
    }
    const deliveryState = order.supply_kind === "goods" ? (data.ship_to?.state ?? null) : null;

    let plan;
    try {
      plan = planBill({ business: ctx.business, outlet }, party, lines, detail.money.availablePaise, {
        deliveryStateCode: deliveryState,
        exchangePaise: data.exchange?.amount_paise ?? 0,
      });
    } catch (error) {
      if (error instanceof GstEngineError) {
        const where = error.lineIndex !== undefined ? `Line ${error.lineIndex + 1}: ` : "";
        throw new ActionError(`${where}${error.message}`);
      }
      throw error;
    }
    if (plan.totals.totalPaise !== data.expected_total_paise) {
      throw new ActionError(`The bill has changed. It is now ${formatINR(plan.totals.totalPaise)}. Check it with the customer and try again.`);
    }
    const balanceProblem = checkBalance(plan.balancePaise, data.payments);
    if (balanceProblem) throw new ActionError(balanceProblem);
    if (data.payments.some((p) => p.mode === "credit") && !party.customer_id) {
      throw new ActionError("Save the customer's mobile number on the order to put the balance on credit");
    }
    if (plan.advancePaise > 0 && !detail.firstReceipt) throw new ActionError("The advance receipt was not found. Reload and try again.");

    const sale = buildBillSale({
      plan,
      order: party,
      billMeta: { sales_order_id: order.id },
      lines,
      clientUuid: data.client_uuid,
      advanceReference: detail.firstReceipt?.voucher_number ?? null,
      balancePayments: data.payments.map((p) => ({ mode: p.mode, amount_paise: p.amount_paise, reference: p.reference })),
      notifyWhatsapp: data.notify_whatsapp,
      outletId,
      deliveryStateCode: deliveryState,
      exchange: data.exchange ? { amountPaise: data.exchange.amount_paise, description: data.exchange.description, hsnCode: data.exchange.hsn_code } : null,
    });
    const parsed = saleInputSchema.safeParse(sale);
    if (!parsed.success) throw new ActionError(parsed.error.issues[0]?.message ?? "Please check the bill");

    const posted = await postInvoice(ctx, parsed.data, "pos_online");
    if (!posted.ok) throw new ActionError(posted.message);

    const warnings = posted.warnings.map((w) => w.message);
    // Is anything left to deliver after this bill?
    const finished = !progress || nothingLeftAfter(progress.lines, billedNow);
    if (data.close_rest && !finished && !posted.duplicate) {
      const { error } = await ctx.supabase.rpc("close_advance_order_rest", { p_order_id: order.id, p_reason: "Nothing more will be delivered" });
      if (error) warnings.push(`The bill is saved, but the rest of the order is still open: ${describeDbError(error)}`);
    }
    const orderDone = finished || data.close_rest;

    let extraRefunded = false;
    if (plan.extraPaise > 0 && !posted.duplicate) {
      if (!orderDone) {
        warnings.push(`${formatINR(plan.extraPaise)} of the advance stays on the order for the rest of the delivery.`);
      } else if (data.refund_later) {
        warnings.push(`${formatINR(plan.extraPaise)} of the advance is left. Give it back from the order.`);
      } else if (data.refund_extra_mode && (ctx.can("sales.credit_note") || data.refund_approval_id)) {
        try {
          await giveBack(ctx, order.id, plan.extraPaise, data.refund_extra_mode, data.refund_failed, data.refund_approval_id, data.client_uuid, "Advance more than the bill", refundReference(detail.vouchers, data.refund_extra_mode));
          extraRefunded = true;
        } catch (error) {
          warnings.push(`The bill is saved, but the extra ${formatINR(plan.extraPaise)} could not be given back: ${error instanceof ActionError ? error.message : "try again from the order"}`);
        }
      } else {
        warnings.push(`${formatINR(plan.extraPaise)} of the advance is left. ${ctx.can("sales.credit_note") ? "Refund it from the order." : "Ask a manager to refund it from the order."}`);
      }
    }
    if (parsed.data.notify.whatsapp && ctx.business.notify_whatsapp_enabled && !posted.duplicate) sendSoon();

    revalidate(order.id);
    revalidatePath("/app/sales");
    return {
      invoiceId: posted.invoiceId,
      invoiceNumber: posted.invoiceNumber,
      publicToken: posted.publicToken,
      totalPaise: plan.totals.totalPaise,
      advancePaise: plan.advancePaise,
      balancePaise: plan.balancePaise,
      extraPaise: plan.extraPaise,
      extraRefunded,
      duplicate: posted.duplicate,
      warnings,
      orderOpen: !orderDone,
    };
  });
}

export interface SettleLeftResult {
  invoiceNumber: string | null;
  invoiceId: string | null;
  chargePaise: number;
  refundedPaise: number;
  vouchers: string[];
  warnings: string[];
}

/**
 * What is left of an advance (the booking is cancelled, or the table bill was
 * smaller): keep part as a cancellation charge (a tax invoice paid by the
 * advance, taxed like the supply; a cashier needs a manager's approval) and
 * give the rest back (a failed refund is recorded and paid another way).
 */
export async function settleAdvanceLeftAction(input: unknown): Promise<ActionResult<SettleLeftResult>> {
  return runAction(settleLeftSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const detail = await loadAdvanceOrder(ctx, data.order_id);
    if (!detail) throw new ActionError("This order was not found. Go back and open it again.");
    const { order } = detail;
    if (order.status === "cancelled") throw new ActionError("This order is cancelled.");
    if (detail.restaurantOrder && ["open", "billed", "pending"].includes(detail.restaurantOrder.status)) {
      throw new ActionError(`Take the payment on table order #${detail.restaurantOrder.order_no} first.`);
    }
    const available = detail.money.availablePaise;
    if (data.charge_paise + data.refund_paise > available) throw new ActionError(`Only ${formatINR(available)} of the advance is left.`);
    if (data.refund_paise > 0 && !ctx.can("sales.credit_note") && !data.refund_approval_id) throw new ActionError("Only a manager can give money back. Ask a manager.");
    const outlet = ctx.outlets.find((o) => o.id === order.outlet_id);
    if (!outlet) throw new ActionError("You do not have access to this outlet");
    const warnings: string[] = [];
    let invoice: { id: string; number: string } | null = null;

    if (data.charge_paise > 0) {
      if (!ctx.can("approvals.grant") && !data.approval_id) throw new ActionError("A manager has to approve the cancellation charge.");
      const line = cancellationChargeLine(order, detail.items, data.charge_paise, data.approval_id ?? null, RESTAURANT_SAC);
      let plan;
      try {
        plan = planBill({ business: ctx.business, outlet }, order, [line], available);
      } catch (error) {
        throw new ActionError(error instanceof Error ? error.message : "Check the charge");
      }
      if (plan.balancePaise > 0) throw new ActionError("Enter the charge in whole rupees.");
      const sale = buildBillSale({
        plan,
        order,
        lines: [line],
        clientUuid: data.client_uuid,
        advanceReference: detail.firstReceipt?.voucher_number ?? null,
        balancePayments: [],
        notifyWhatsapp: false,
      });
      const parsed = saleInputSchema.safeParse({ ...sale, notes: `${sale.notes} · cancellation charge${data.reason ? `: ${data.reason}` : ""}`.slice(0, 500) });
      if (!parsed.success) throw new ActionError(parsed.error.issues[0]?.message ?? "Please check the charge");
      const posted = await postInvoice(ctx, parsed.data, "pos_online");
      if (!posted.ok) throw new ActionError(posted.message);
      invoice = { id: posted.invoiceId, number: posted.invoiceNumber };
      warnings.push(...posted.warnings.map((w) => w.message));
    }

    let vouchers: string[] = [];
    if (data.refund_paise > 0 && data.refund_mode) {
      try {
        vouchers = await giveBack(
          ctx,
          order.id,
          data.refund_paise,
          data.refund_mode,
          data.refund_failed,
          data.refund_approval_id,
          data.client_uuid,
          data.reason ?? "Rest of the advance given back",
          refundReference(detail.vouchers, data.refund_mode),
        );
      } catch (error) {
        if (!invoice) throw error;
        warnings.push(`The charge is billed, but the money could not be given back: ${error instanceof ActionError ? error.message : "try again"}`);
      }
    }
    revalidate(order.id);
    revalidatePath("/app/sales");
    return {
      invoiceNumber: invoice?.number ?? null,
      invoiceId: invoice?.id ?? null,
      chargePaise: data.charge_paise,
      refundedPaise: vouchers.length ? data.refund_paise : 0,
      vouchers,
      warnings,
    };
  });
}

/** A refund that failed earlier, given back another way now (cashier: with a manager's approval). */
export async function refundAfterFailureAction(input: unknown): Promise<ActionResult<{ vouchers: string[] }>> {
  return runAction(refundAfterFailureSchema, input, { perm: "sales.credit_note" }, async (data, ctx) => {
    const { data: result, error } = await ctx.supabase.rpc("refund_advance_after_failure", {
      p_attempt_id: data.attempt_id,
      p: { mode: data.mode, reference: data.reference, approval_id: data.approval_id ?? null, client_uuid: data.client_uuid },
    });
    if (error) throw rpcError(error, "Could not give the money back. Please try again.");
    revalidate(data.order_id);
    return { vouchers: ((result as { vouchers: Array<{ voucher_number: string }> }).vouchers ?? []).map((v) => v.voucher_number) };
  });
}

/** Nothing more will be delivered: the order counts as billed with what went. */
export async function closeOrderRestAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(closeRestSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const { error } = await ctx.supabase.rpc("close_advance_order_rest", { p_order_id: data.order_id, p_reason: data.reason });
    if (error) throw rpcError(error, "Could not close the order. Please try again.");
    revalidate(data.order_id);
    return undefined;
  });
}

/** Products and menu items for the order form (name, code or barcode). Empty search: most used first is not tracked, so A–Z. */
export async function searchAdvanceProductsAction(input: unknown): Promise<ActionResult<AdvanceProductOption[]>> {
  return runAction(productSearchSchema, input, { perm: ["sales.create", "orders.take"] }, async ({ q }, ctx) => {
    const term = ilikeTerm(q);
    let query = ctx.supabase
      .from("products")
      .select("id, name, unit_code, sale_price_paise, price_includes_tax, gst_rate, hsn_code, is_menu_item")
      .eq("business_id", ctx.business.id)
      .eq("is_active", true)
      .eq("has_variants", false)
      .order("name")
      .limit(12);
    if (term) query = query.or(`name.ilike.%${term}%,sku.ilike.%${term}%,barcode.ilike.%${term}%`);
    const { data, error } = await query;
    if (error) throw new ActionError("Could not search products. Check your connection.");
    const rows = (data ?? []) as Array<AdvanceProductOption & { gst_rate: number | string }>;
    // Coil / box sizes, so the form prices 125 m as 1 coil + 35 m like the POS (D12).
    const packs = await loadOrderPacks(ctx, rows.filter((p) => !p.is_menu_item).map((p) => p.id));
    return rows.map((p) => ({
      ...p,
      gst_rate: Number(p.gst_rate),
      sale_price_paise: Number(p.sale_price_paise),
      is_menu_item: !!p.is_menu_item,
      ...(packs[p.id] ? { packs: packs[p.id]?.packs } : {}),
    }));
  });
}

const lookupSchema = z.object({
  phone: z
    .string()
    .trim()
    .max(20)
    .transform((v) => normaliseMobile(v)),
});

/** A saved customer's name (and company details) from their mobile number, to fill the order form. */
export async function lookupAdvanceCustomerAction(input: unknown): Promise<
  ActionResult<{
    name: string;
    gstin: string | null;
    address: string | null;
    /** The customer's group (head office + branches), for "Goes to" on each line. */
    group?: Array<{ id: string; name: string; gstin: string | null; state_code: string | null }>;
  } | null>
> {
  return runAction(lookupSchema, input, { perm: ["sales.create", "orders.take"] }, async ({ phone }, ctx) => {
    if (!phone) return null;
    const { data } = await ctx.supabase
      .from("customers")
      .select("id, name, gstin, address_line1")
      .eq("business_id", ctx.business.id)
      .eq("phone", phone)
      .maybeSingle<{ id: string; name: string; gstin: string | null; address_line1: string | null }>();
    if (!data) return null;
    const group = await loadShipToOptions(ctx, data.id);
    return { name: data.name, gstin: data.gstin, address: data.address_line1, group };
  });
}
