"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { uuid } from "@/lib/validation/common";
import {
  addOrderItemsSchema,
  cancelOrderSchema,
  compOrderItemSchema,
  mergeOrdersSchema,
  moveOrderSchema,
  openOrderSchema,
  orderIdSchema,
  rejectOrderSchema,
  removeOrderItemSchema,
  setItemBillSchema,
  setItemStatusSchema,
  setOrderBilledSchema,
  setSoldOutSchema,
  updateOrderItemSchema,
  updateOrderSchema,
  voidOrderItemSchema,
} from "@/lib/validation/restaurant";

/**
 * Thin wrappers around the restaurant RPCs (docs/RESTAURANTS.md §2.1). Each one
 * validates with the shared Zod schema, checks the permission, then calls the
 * security-definer function as the signed-in user; the function re-checks the
 * permission and outlet access itself. Settling (ensure_order_bill /
 * link_order_bill + postInvoice) lives with the settle screen.
 */

interface RpcError {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

const kotIdSchema = z.object({ kot_id: uuid });

/** Friendly messages for the business-rule hints the RPCs raise. */
const HINT_MESSAGES: Record<string, string> = {
  table_busy: "That table already has an open order. Open it from the orders board or pick another table.",
  order_billed: "The check for this order is already printed. Reopen the order to change it.",
  order_closed: "This order is already paid or cancelled.",
  sold_out: "That dish is sold out today.",
  modifiers_invalid: "Check the add-ons: a required choice is missing or too many are picked.",
  nothing_to_send: "There are no new items to send to the kitchen.",
};

/** Hints whose database message names the dish or group, which is more useful than the generic text. */
const SPECIFIC_HINTS = new Set(["sold_out", "modifiers_invalid"]);

/** Like `unwrap`, but turns a known RPC hint into a message staff can act on. */
function rpc<T>(result: { data: T; error: RpcError | null }): T {
  const hint = result.error?.hint ?? "";
  const friendly = HINT_MESSAGES[hint];
  if (result.error && friendly) {
    const own = result.error.code === "P0001" ? result.error.message?.trim() : "";
    throw new ActionError(SPECIFIC_HINTS.has(hint) && own ? own : friendly);
  }
  return unwrap(result);
}

/** The orders board and every order screen under it (order, check, settle, KOT print). */
function refreshOrders() {
  revalidatePath("/app/orders", "layout");
}

function refreshKitchen() {
  revalidatePath("/app/kitchen");
  revalidatePath("/app/pickup");
}

// ── Orders ───────────────────────────────────────────────────────────────────

/** Open an order (counter, captain or phone). Safe to retry with the same client_uuid. */
export async function openOrderAction(
  input: unknown,
): Promise<ActionResult<{ id: string; order_no: number; public_token: string }>> {
  return runAction(openOrderSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const result = rpc(
      await ctx.supabase.rpc("open_order", {
        p: {
          client_uuid: data.client_uuid,
          outlet_id: data.outlet_id,
          order_type: data.order_type,
          channel: data.channel,
          table_id: data.table_id,
          guests: data.guests,
          customer_id: data.customer_id,
          customer_name: data.customer_name,
          customer_phone: data.customer_phone,
          delivery_address: data.delivery_address,
          note: data.note,
        },
      }),
    ) as { id: string; order_no: number; public_token: string } | null;
    if (!result?.id) throw new ActionError("The order could not be opened. Please try again.");
    refreshOrders();
    return { id: result.id, order_no: Number(result.order_no), public_token: result.public_token };
  });
}

/** Add dishes (with add-ons) or open items. Items with a client_uuid already on the order are skipped. */
export async function addOrderItemsAction(input: unknown): Promise<ActionResult<{ item_ids: string[] }>> {
  return runAction(addOrderItemsSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    if (data.items.some((i) => !i.product_id) && !ctx.can(["sales.price_override", "menu.manage"])) {
      throw new ActionError("You are not allowed to add items that are not on the menu");
    }
    const result = rpc(
      await ctx.supabase.rpc("add_order_items", {
        p_order_id: data.order_id,
        // Quantities go as JSON numbers (exact for up to 3 decimals), which every jsonb read accepts.
        p_items: data.items.map((i) =>
          i.product_id
            ? {
                product_id: i.product_id,
                quantity: Number(i.quantity),
                modifier_ids: i.modifier_ids,
                note: i.note,
                bill_no: i.bill_no,
                client_uuid: i.client_uuid,
              }
            : {
                product_id: null,
                quantity: Number(i.quantity),
                modifier_ids: [],
                note: i.note,
                bill_no: i.bill_no,
                client_uuid: i.client_uuid,
                name: i.name,
                unit_price_paise: i.unit_price_paise,
                gst_rate: i.gst_rate,
                price_includes_tax: i.price_includes_tax,
              },
        ),
      }),
    ) as { item_ids?: string[] } | null;
    refreshOrders();
    return { item_ids: result?.item_ids ?? [] };
  });
}

/** Change the quantity (null keeps it) and the kitchen note (always replaced) of an item not sent yet. */
export async function updateOrderItemAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(updateOrderItemSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("update_order_item", { p_item_id: data.item_id, p_quantity: data.quantity, p_note: data.note }));
    refreshOrders();
    return null;
  });
}

/** Remove an item that has not been sent yet (sent items must be cancelled with a reason). */
export async function removeOrderItemAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(removeOrderItemSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("remove_order_item", { p_item_id: data.item_id }));
    refreshOrders();
    return null;
  });
}

/**
 * Cancel an item after its KOT went to the kitchen, or only part of it (`quantity`). Audited.
 * The kitchen screen shows the cancelled dish struck through until it taps "Seen".
 * Returns the cancelled line (the cancel slip prints it).
 *
 * Seam (manager approval): every cancel after a KOT, whole or part, passes here, so a
 * manager-PIN check for it belongs at the top of this function.
 */
export async function voidOrderItemAction(input: unknown): Promise<ActionResult<{ void_item_id: string }>> {
  return runAction(voidOrderItemSchema, input, { perm: "orders.void" }, async (data, ctx) => {
    let voidItemId = data.item_id;
    if (data.quantity) {
      const result = rpc(
        await ctx.supabase.rpc("void_order_item_part", { p_item_id: data.item_id, p_quantity: Number(data.quantity), p_reason: data.reason }),
      ) as { void_item_id?: string } | null;
      if (result?.void_item_id) voidItemId = result.void_item_id;
    } else {
      rpc(await ctx.supabase.rpc("void_order_item", { p_item_id: data.item_id, p_reason: data.reason }));
    }
    refreshOrders();
    refreshKitchen();
    return { void_item_id: voidItemId };
  });
}

/** Give a dish free (it bills at ₹0), or take that back. Audited. */
export async function compOrderItemAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(compOrderItemSchema, input, { perm: "orders.void" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("comp_order_item", { p_item_id: data.item_id, p_comp: data.comp, p_reason: data.reason }));
    refreshOrders();
    return null;
  });
}

/** Send every new item to the kitchen as one KOT. */
export async function sendKotAction(
  input: unknown,
): Promise<ActionResult<{ kot_id: string; kot_no: number; item_count: number }>> {
  return runAction(orderIdSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const result = rpc(await ctx.supabase.rpc("send_kot", { p_order_id: data.order_id })) as {
      kot_id: string;
      kot_no: number;
      item_count: number;
    } | null;
    if (!result?.kot_id) throw new ActionError("The KOT could not be sent. Please try again.");
    refreshOrders();
    refreshKitchen();
    return { kot_id: result.kot_id, kot_no: Number(result.kot_no), item_count: Number(result.item_count) };
  });
}

/**
 * Record that a KOT went to the printer (the KOT print page calls this once).
 * A reprint keeps the first time. Nothing on screen shows it, so no page is
 * refreshed: that would redraw the print page while it is printing.
 */
export async function markKotPrintedAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(kotIdSchema, input, { perm: ["orders.take", "kitchen.use"] }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("mark_kot_printed", { p_kot_id: data.kot_id }));
    return null;
  });
}

/** Kitchen bump: preparing → ready → served (or back to preparing). */
export async function setItemStatusAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(setItemStatusSchema, input, { perm: ["kitchen.use", "orders.take"] }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("set_item_status", { p_item_ids: data.item_ids, p_status: data.status }));
    refreshKitchen();
    refreshOrders();
    return null;
  });
}

/** The guest collected the order: ready items become served and the pickup screen clears it. */
export async function handOverOrderAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(orderIdSchema, input, { perm: ["orders.take", "kitchen.use"] }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("hand_over_order", { p_order_id: data.order_id }));
    refreshKitchen();
    refreshOrders();
    return null;
  });
}

/** Move an order to another free table (null = no table). */
export async function moveOrderAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(moveOrderSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("move_order", { p_order_id: data.order_id, p_table_id: data.table_id }));
    refreshOrders();
    refreshKitchen();
    return null;
  });
}

/** Move every item of one open order into another; the first is cancelled as merged. */
export async function mergeOrdersAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(mergeOrdersSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(
      await ctx.supabase.rpc("merge_orders", {
        p_from_order_id: data.from_order_id,
        p_into_order_id: data.into_order_id,
      }),
    );
    refreshOrders();
    refreshKitchen();
    return null;
  });
}

/** Change guests, type, customer, note, discount or service charge. Only the fields sent are changed. */
export async function updateOrderAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(updateOrderSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const { order_id, ...patch } = data;
    if ("discount" in patch && !ctx.can("sales.discount")) {
      throw new ActionError("You are not allowed to change discounts");
    }
    rpc(await ctx.supabase.rpc("update_order", { p_order_id: order_id, p: patch }));
    refreshOrders();
    return null;
  });
}

/** Split by item: put items on bill 1, 2, 3… */
export async function setItemBillAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(setItemBillSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("set_item_bill", { p_item_ids: data.item_ids, p_bill_no: data.bill_no }));
    refreshOrders();
    return null;
  });
}

/** Mark the check as printed (billed), or reopen the order. */
export async function setOrderBilledAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(setOrderBilledSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("set_order_billed", { p_order_id: data.order_id, p_billed: data.billed }));
    refreshOrders();
    return null;
  });
}

/** Cancel an unpaid order. The database also asks for `orders.void` once anything was sent to the kitchen. */
export async function cancelOrderAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(cancelOrderSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const result = await ctx.supabase.rpc("cancel_order", { p_order_id: data.order_id, p_reason: data.reason });
    // Without orders.void the database refuses once food went to the kitchen: say why.
    if (result.error?.code === "42501" && !ctx.can("orders.void")) {
      throw new ActionError("You can't cancel this order. Once food has gone to the kitchen, a manager has to cancel it.");
    }
    rpc(result);
    refreshOrders();
    refreshKitchen();
    return null;
  });
}

/** Accept a QR order waiting for staff: it becomes open and its items can go to the kitchen. */
export async function acceptOrderAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(orderIdSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("accept_order", { p_order_id: data.order_id }));
    refreshOrders();
    return null;
  });
}

/** Reject a QR order waiting for staff. Audited. */
export async function rejectOrderAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(rejectOrderSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("reject_order", { p_order_id: data.order_id, p_reason: data.reason }));
    refreshOrders();
    return null;
  });
}

// ── Menu ─────────────────────────────────────────────────────────────────────

/** Mark dishes sold out for today, or back in stock (a dish with sizes: all its sizes). */
export async function setSoldOutAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(setSoldOutSchema, input, { perm: ["menu.manage", "kitchen.use"] }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("set_sold_out", { p_product_ids: data.product_ids, p_sold_out: data.sold_out }));
    revalidatePath("/app/menu");
    refreshOrders();
    refreshKitchen();
    return null;
  });
}
