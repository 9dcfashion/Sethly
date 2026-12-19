"use server";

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
import { billLines, buildBillSale, checkBalance, planBill, type BillLine } from "./bill";
import { describeChanges, type ChangeSnapshot } from "./format";
import { orderEstimate } from "./money";
import { loadAdvanceOrder, type AdvanceDetail } from "./queries";
import {
  billAdvanceOrderSchema,
  cancelAdvanceSchema,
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

    const estimate = orderEstimate(
      data.items.map((i) => ({ quantity: i.quantity, unit_price_paise: i.unit_price_paise, price_includes_tax: i.price_includes_tax, gst_rate: i.gst_rate })),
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
        items: data.items.map((i) => ({ description: i.description, quantity: i.quantity, unit_code: i.unit_code, unit_price_paise: i.unit_price_paise, note: i.note })),
        tables: data.table_ids.map((id) => tableNames.get(id) ?? "new table"),
      };
      changeSummary = describeChanges(snapshotOf(before), after);
    }

    const customerId = await resolveCustomer(ctx, data);
    const { data: result, error } = await ctx.supabase.rpc("save_advance_order", {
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
        items: data.items,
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
}

/**
 * Pickup / delivery: bill the order in full (weight and price as finally made),
 * the advance as the first payment, the balance by the modes given. When the
 * advance is more than the bill, the rest goes back on a refund voucher.
 */
export async function billAdvanceOrderAction(input: unknown): Promise<ActionResult<BilledResult>> {
  return runAction(billAdvanceOrderSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const detail = await loadAdvanceOrder(ctx, data.order_id);
    if (!detail) throw new ActionError("This order was not found. Go back and open it again.");
    const { order } = detail;
    if (order.status === "cancelled") throw new ActionError("This order is cancelled. There is nothing to bill.");
    if (order.status === "delivered") throw new ActionError(`This order is already billed${detail.invoiceNumber ? ` (${detail.invoiceNumber})` : ""}.`);
    const outlet = ctx.outlets.find((o) => o.id === order.outlet_id);
    if (!outlet) throw new ActionError("You do not have access to this outlet");
    if (order.restaurant_order_id && detail.restaurantOrder && ["open", "billed", "pending"].includes(detail.restaurantOrder.status)) {
      throw new ActionError(`This booking is running as table order #${detail.restaurantOrder.order_no}. Take payment there.`);
    }

    // Catalog lines carry the product's current GST rate (postInvoice checks it).
    const productIds = [...new Set([...detail.items.map((i) => i.product_id), ...data.extra.map((e) => e.product_id)].filter((x): x is string => !!x))];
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
    }));
    const lines = billLines(detail.items, data.lines, extra).map((l) =>
      l.product_id && rates.has(l.product_id) ? { ...l, gst_rate: rates.get(l.product_id) as number } : l,
    );

    let plan;
    try {
      plan = planBill({ business: ctx.business, outlet }, order, lines, detail.money.availablePaise);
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
    if (data.payments.some((p) => p.mode === "credit") && !order.customer_id) {
      throw new ActionError("Save the customer's mobile number on the order to put the balance on credit");
    }
    if (plan.advancePaise > 0 && !detail.firstReceipt) throw new ActionError("The advance receipt was not found. Reload and try again.");

    const sale = buildBillSale({
      plan,
      order,
      lines,
      clientUuid: data.client_uuid,
      advanceReference: detail.firstReceipt?.voucher_number ?? null,
      balancePayments: data.payments.map((p) => ({ mode: p.mode, amount_paise: p.amount_paise, reference: p.reference })),
      notifyWhatsapp: data.notify_whatsapp,
    });
    const parsed = saleInputSchema.safeParse(sale);
    if (!parsed.success) throw new ActionError(parsed.error.issues[0]?.message ?? "Please check the bill");

    const posted = await postInvoice(ctx, parsed.data, "pos_online");
    if (!posted.ok) throw new ActionError(posted.message);

    const warnings = posted.warnings.map((w) => w.message);
    let extraRefunded = false;
    if (plan.extraPaise > 0 && !posted.duplicate) {
      if (data.refund_extra_mode && ctx.can("sales.credit_note")) {
        const { error } = await ctx.supabase.rpc("refund_advance", {
          p_order_id: order.id,
          p: { amount_paise: plan.extraPaise, mode: data.refund_extra_mode, reason: "Advance more than the bill", client_uuid: data.client_uuid },
        });
        if (error) warnings.push(`The bill is saved, but the extra ${formatINR(plan.extraPaise)} could not be refunded: ${describeDbError(error)}`);
        else extraRefunded = true;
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
    };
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
    return ((data ?? []) as Array<AdvanceProductOption & { gst_rate: number | string }>).map((p) => ({
      ...p,
      gst_rate: Number(p.gst_rate),
      sale_price_paise: Number(p.sale_price_paise),
      is_menu_item: !!p.is_menu_item,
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
export async function lookupAdvanceCustomerAction(
  input: unknown,
): Promise<ActionResult<{ name: string; gstin: string | null; address: string | null } | null>> {
  return runAction(lookupSchema, input, { perm: ["sales.create", "orders.take"] }, async ({ phone }, ctx) => {
    if (!phone) return null;
    const { data } = await ctx.supabase
      .from("customers")
      .select("name, gstin, address_line1")
      .eq("business_id", ctx.business.id)
      .eq("phone", phone)
      .maybeSingle<{ name: string; gstin: string | null; address_line1: string | null }>();
    return data ? { name: data.name, gstin: data.gstin, address: data.address_line1 } : null;
  });
}
