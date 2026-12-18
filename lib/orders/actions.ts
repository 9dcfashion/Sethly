"use server";

import { z } from "zod";
import { ActionError, runAction, type ActionResult } from "@/lib/actions";
import { orderTitle } from "@/lib/restaurant/labels";
import { loadActiveOrders, loadTables } from "@/lib/restaurant/queries";
import { uuid } from "@/lib/validation/common";
import type { FloorTarget, MergeTarget } from "./types";

/**
 * Reads the order screen needs only when a dialog opens (change table, merge),
 * so they are not loaded on every live refresh of the order. Writes go through
 * lib/restaurant/actions.ts.
 */

const floorSchema = z.object({ outlet_id: uuid, order_id: uuid });

/** Tables (free or busy) and the other running orders of the outlet, for "Change table" and "Merge". */
export async function loadFloorAction(input: unknown): Promise<ActionResult<{ tables: FloorTarget[]; orders: MergeTarget[] }>> {
  return runAction(floorSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const [plan, orders] = await Promise.all([loadTables(ctx, data.outlet_id), loadActiveOrders(ctx, data.outlet_id)]);
    const areaNames = new Map(plan.areas.map((a) => [a.id, a.name]));
    const tables: FloorTarget[] = plan.tables
      .filter((t) => t.is_active || t.order?.id === data.order_id)
      .map((t) => ({
        id: t.id,
        name: t.name,
        area: t.area_id ? (areaNames.get(t.area_id) ?? null) : null,
        seats: t.seats,
        busyWith: t.order && t.order.id !== data.order_id ? t.order.order_no : null,
        current: t.order?.id === data.order_id,
      }));
    const targets: MergeTarget[] = orders
      .filter((o) => o.id !== data.order_id && o.status === "open")
      .map((o) => ({
        id: o.id,
        order_no: o.order_no,
        title: orderTitle(o),
        status: o.status,
        item_count: o.item_count,
        total_paise: o.total_paise,
        created_at: o.created_at,
      }));
    return { tables, orders: targets };
  });
}

const repeatGuestSchema = z.object({ outlet_id: uuid, phone: z.string().regex(/^\+91[6-9][0-9]{9}$/) });

/**
 * A phone or delivery order from someone who ordered before: their name and the last delivery
 * address, so the cashier does not type them again. Null when the number is new.
 */
export async function lookupRepeatGuestAction(input: unknown): Promise<ActionResult<{ name: string | null; address: string | null } | null>> {
  return runAction(repeatGuestSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const [{ data: last }, { data: saved }] = await Promise.all([
      ctx.supabase
        .from("orders")
        .select("customer_name, delivery_address")
        .eq("business_id", ctx.business.id)
        .eq("customer_phone", data.phone)
        .order("created_at", { ascending: false })
        .limit(5),
      ctx.supabase.from("customers").select("name, address_line1, address_line2, city").eq("business_id", ctx.business.id).eq("phone", data.phone).maybeSingle(),
    ]);
    const rows = (last ?? []) as Array<{ customer_name: string | null; delivery_address: string | null }>;
    const savedRow = saved as { name: string | null; address_line1: string | null; address_line2: string | null; city: string | null } | null;
    const savedAddress = savedRow ? [savedRow.address_line1, savedRow.address_line2, savedRow.city].filter((p) => p?.trim()).join(", ") : "";
    const name = savedRow?.name?.trim() || rows.find((r) => r.customer_name?.trim())?.customer_name?.trim() || null;
    const address = rows.find((r) => r.delivery_address?.trim())?.delivery_address?.trim() || savedAddress || null;
    return name || address ? { name, address } : null;
  });
}
