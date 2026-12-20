"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { openBillNo } from "@/lib/orders/order-lines";
import { orderTitle } from "@/lib/restaurant/labels";
import type { ItemStatus } from "@/lib/restaurant/types";
import { loadActiveOrders } from "@/lib/restaurant/queries";
import {
  ackKitchenCancelsSchema,
  addShelfItemsSchema,
  moveToOrderSchema,
  outletOrdersSchema,
  removeShelfItemSchema,
  updateShelfItemSchema,
  type JoinableOrder,
} from "./schema";

/**
 * "Both" counter actions: shelf goods on a café order, the POS bill moved onto
 * a running order, and the kitchen's "Seen" on cancelled dishes. Each validates
 * with Zod, checks the permission, then calls the security-definer function as
 * the signed-in user, which checks the permission and the outlet again
 * (migration 20261219010000_both_one_bill.sql).
 */

function refreshOrders() {
  revalidatePath("/app/orders", "layout");
}

/** Add shelf goods to an order: handed over at once, never sent to the kitchen. Safe to retry with the same client_uuid. */
export async function addShelfItemsAction(input: unknown): Promise<ActionResult<{ item_ids: string[]; reopened: boolean }>> {
  return runAction(addShelfItemsSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const result = unwrap(
      await ctx.supabase.rpc("add_order_shelf_items", {
        p_order_id: data.order_id,
        // Quantities as JSON numbers: exact for up to 3 decimals.
        p_items: data.items.map((i) => ({
          product_id: i.product_id,
          quantity: Number(i.quantity),
          bill_no: i.bill_no ?? 1,
          client_uuid: i.client_uuid,
        })),
      }),
    ) as { item_ids?: string[]; reopened?: boolean } | null;
    refreshOrders();
    return { item_ids: result?.item_ids ?? [], reopened: result?.reopened === true };
  });
}

/** Change how many of a shelf item the guest takes (a weighed item: its weight). */
export async function updateShelfItemAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(updateShelfItemSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("update_shelf_item", { p_item_id: data.item_id, p_quantity: Number(data.quantity) }));
    refreshOrders();
    return null;
  });
}

/** Put a shelf item back: it comes off the order (nothing left the stock yet). */
export async function removeShelfItemAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(removeShelfItemSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("remove_shelf_item", { p_item_id: data.item_id }));
    refreshOrders();
    return null;
  });
}

/** The kitchen saw these cancelled dishes: they leave the kitchen screen. */
export async function ackKitchenCancelsAction(input: unknown): Promise<ActionResult<{ count: number }>> {
  return runAction(ackKitchenCancelsSchema, input, { perm: ["kitchen.use", "orders.take"] }, async (data, ctx) => {
    const count = unwrap(await ctx.supabase.rpc("ack_kitchen_cancels", { p_item_ids: data.item_ids })) as number | null;
    revalidatePath("/app/kitchen");
    return { count: Number(count ?? 0) };
  });
}

/** Running orders of the outlet (tables first, then counter tokens), for "Add to a table" on the POS. */
export async function loadJoinableOrdersAction(input: unknown): Promise<ActionResult<JoinableOrder[]>> {
  return runAction(outletOrdersSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const orders = await loadActiveOrders(ctx, data.outlet_id);
    return orders
      .filter((o): o is typeof o & { status: "open" | "billed" } => o.status === "open" || o.status === "billed")
      .sort((a, b) => Number(!a.table_name) - Number(!b.table_name) || a.created_at.localeCompare(b.created_at))
      .map((o) => ({
        id: o.id,
        title: orderTitle(o),
        order_no: o.order_no,
        status: o.status,
        item_count: o.item_count,
        total_paise: o.total_paise,
        created_at: o.created_at,
        customer_name: o.customer_name,
      }));
  });
}

/** A stable request id per line of one move, so a retried move never adds a line twice. */
function lineRequestId(moveId: string, index: number): string {
  const h = createHash("sha256").update(`${moveId}:${index}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Put the POS bill's items on a running order (a table, or a counter token) as
 * shelf goods: handed over at the counter, never sent to the kitchen. The
 * cashier then takes one payment for everything on the order's settle screen.
 */
export async function moveCartToOrderAction(input: unknown): Promise<ActionResult<{ order_id: string; reopened: boolean }>> {
  return runAction(moveToOrderSchema, input, { perm: ["orders.take"] }, async (data, ctx) => {
    // The order's open bill: once bill 1 of a split table is paid, the goods go on the next open bill.
    const [bills, rows] = await Promise.all([
      ctx.supabase.from("order_bills").select("bill_no, invoice_id").eq("order_id", data.order_id),
      ctx.supabase.from("order_items").select("bill_no, status").eq("order_id", data.order_id),
    ]);
    const billNo = openBillNo(
      ((rows.data ?? []) as Array<{ bill_no: number; status: ItemStatus }>).map((r) => ({ bill_no: Number(r.bill_no), status: r.status })),
      ((bills.data ?? []) as Array<{ bill_no: number; invoice_id: string | null }>).map((b) => ({ bill_no: Number(b.bill_no), invoice_id: b.invoice_id })),
    );
    const result = unwrap(
      await ctx.supabase.rpc("add_order_shelf_items", {
        p_order_id: data.order_id,
        p_items: data.lines.map((l, i) => ({
          product_id: l.product_id,
          quantity: Number(l.quantity),
          bill_no: billNo,
          client_uuid: lineRequestId(data.client_uuid, i),
        })),
      }),
    ) as { reopened?: boolean } | null;
    refreshOrders();
    return { order_id: data.order_id, reopened: result?.reopened === true };
  });
}
