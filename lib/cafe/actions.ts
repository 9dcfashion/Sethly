"use server";

import { revalidatePath } from "next/cache";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { loadOrderMenu, loadTables } from "@/lib/restaurant/queries";
import type { OfflineTable } from "./offline/types";
import type { OrderMenu } from "@/lib/restaurant/types";
import {
  billKotSchema,
  cafeRulesSchema,
  writeOffDueSchema,
  cannotMakeSchema,
  handOverSchema,
  happyHourSchema,
  idSchema,
  itemIdSchema,
  itemIdsSchema,
  offlineKotSchema,
  outletSchema,
  shelfServedSchema,
} from "./schema";

/**
 * Café actions (wave 2): happy hours, the outlet's café rules, table handover,
 * the kitchen's "can't make this", shelf goods served at the table, wastage of
 * a cancelled dish, and offline KOTs. Each validates with Zod, checks the
 * permission, then calls the security-definer function as the signed-in user,
 * which checks the permission and the outlet again (20261221050000_cafe_wave2.sql).
 */

function refreshOrders() {
  revalidatePath("/app/orders", "layout");
}

function refreshKitchen() {
  revalidatePath("/app/kitchen");
  revalidatePath("/app/pickup");
}

const HINTS: Record<string, string> = {
  order_closed: "This order is already paid or cancelled.",
  bill_paid: "This item is on a bill that has been paid.",
  status_invalid: "",
  offline_empty: "None of these dishes are on the menu any more.",
};

/** Like unwrap, with the database's own words for our business-rule errors. */
function rpc<T>(result: { data: T; error: { message?: string; code?: string; hint?: string | null; details?: string | null } | null }): T {
  const hint = result.error?.hint ?? "";
  if (result.error && hint in HINTS) {
    throw new ActionError((result.error.code === "P0001" && result.error.message?.trim()) || HINTS[hint] || "Could not save. Please try again.");
  }
  return unwrap(result);
}

// ── Happy hour ───────────────────────────────────────────────────────────────

/** Add or change a happy hour ("25 % off starters 4–7 pm, Mon–Fri"). */
export async function saveHappyHourAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(happyHourSchema, input, { perm: "menu.manage" }, async (data, ctx) => {
    if (data.outlet_id && !ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const row = {
      business_id: ctx.business.id,
      outlet_id: data.outlet_id ?? null,
      name: data.name,
      percent_off: data.percent_off,
      starts_at: data.starts_at,
      ends_at: data.ends_at,
      days: [...new Set(data.days)].sort(),
      product_ids: [...new Set(data.product_ids)],
      category_ids: [...new Set(data.category_ids)],
      is_active: data.is_active,
    };
    const result = data.id
      ? await ctx.supabase.from("price_rules").update(row).eq("id", data.id).eq("business_id", ctx.business.id).select("id").single()
      : await ctx.supabase.from("price_rules").insert({ ...row, created_by: ctx.user.id }).select("id").single();
    const saved = unwrap(result) as { id: string };
    revalidatePath("/app/menu/happy-hour");
    refreshOrders();
    return { id: saved.id };
  });
}

/** Remove a happy hour. Lines already priced by it keep their price. */
export async function deleteHappyHourAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(idSchema, input, { perm: "menu.manage" }, async (data, ctx) => {
    unwrap(await ctx.supabase.from("price_rules").delete().eq("id", data.id).eq("business_id", ctx.business.id));
    revalidatePath("/app/menu/happy-hour");
    return null;
  });
}

/** Shelf goods on dine-in orders served at the table by default, and table prices of shelf goods. */
export async function saveCafeRulesAction(input: unknown): Promise<ActionResult<{ changed: number }>> {
  return runAction(cafeRulesSchema, input, { perm: "menu.manage" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const result = rpc(await ctx.supabase.rpc("save_cafe_rules", { p: data })) as { changed?: number } | null;
    revalidatePath("/app/menu/happy-hour");
    refreshOrders();
    return { changed: Number(result?.changed ?? 0) };
  });
}

/** "Send dishes on bills to the kitchen screen" for one café outlet (wave 3, D20). */
export async function setBillKotAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(billKotSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    rpc(await ctx.supabase.rpc("set_outlet_bill_kot", { p_outlet_id: data.outlet_id, p_on: data.on }));
    revalidatePath("/app/settings/restaurant");
    revalidatePath("/app/pos");
    return null;
  });
}

/** The owner or a manager writes off what is still due on a bill (D20: ₹220 that never came). Returns the amount. */
export async function writeOffDueAction(input: unknown): Promise<ActionResult<{ written_off_paise: number }>> {
  return runAction(writeOffDueSchema, input, { perm: "approvals.grant" }, async (data, ctx) => {
    const paise = unwrap(await ctx.supabase.rpc("write_off_bill_due", { p_invoice_id: data.invoice_id, p_reason: data.reason })) as number | null;
    revalidatePath("/app/sales");
    revalidatePath(`/app/sales/${data.invoice_id}`);
    return { written_off_paise: Number(paise ?? 0) };
  });
}

// ── Waiters ──────────────────────────────────────────────────────────────────

/** People who take orders at the outlet (for "Hand over to …"). */
export async function loadWaitersAction(input: unknown): Promise<ActionResult<Array<{ id: string; name: string }>>> {
  return runAction(outletSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const rows = (unwrap(await ctx.supabase.rpc("outlet_waiters", { p_outlet_id: data.outlet_id })) ?? []) as Array<{ user_id: string; name: string }>;
    return rows.map((r) => ({ id: r.user_id, name: r.name }));
  });
}

/** Hand tables to another waiter: these orders, or every table `from_user` looks after. Logged. */
export async function handOverTablesAction(input: unknown): Promise<ActionResult<{ moved: number }>> {
  return runAction(handOverSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const result = rpc(
      await ctx.supabase.rpc("hand_over_tables", {
        p_outlet_id: data.outlet_id,
        p_order_ids: data.order_ids ?? null,
        p_from_user: data.order_ids?.length ? null : (data.from_user ?? null),
        p_to_user: data.to_user,
      }),
    ) as { moved?: number } | null;
    refreshOrders();
    return { moved: Number(result?.moved ?? 0) };
  });
}

// ── Kitchen ──────────────────────────────────────────────────────────────────

/** The kitchen cannot make a dish (or part of it): off the bill at once, the waiters are told. */
export async function kitchenCannotMakeAction(input: unknown): Promise<ActionResult<{ item_ids: string[] }>> {
  return runAction(cannotMakeSchema, input, { perm: ["kitchen.use", "orders.take"] }, async (data, ctx) => {
    const result = rpc(
      await ctx.supabase.rpc("kitchen_cannot_make", {
        p_item_ids: data.item_ids,
        p_quantity: data.quantity ?? null,
        p_reason: data.reason,
        p_sold_out: data.sold_out,
      }),
    ) as { item_ids?: string[] } | null;
    refreshKitchen();
    refreshOrders();
    revalidatePath("/app/menu");
    return { item_ids: result?.item_ids ?? [] };
  });
}

/** A waiter saw the kitchen's "can't make" alert. */
export async function ackKitchenIssuesAction(input: unknown): Promise<ActionResult<{ count: number }>> {
  return runAction(itemIdsSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const count = Number(rpc(await ctx.supabase.rpc("ack_kitchen_issues", { p_item_ids: data.item_ids })) ?? 0);
    refreshOrders();
    return { count };
  });
}

// ── Order lines ──────────────────────────────────────────────────────────────

/** A shelf item on the order: served at the table (restaurant service) or taken away (goods). */
export async function setShelfServedAction(input: unknown): Promise<ActionResult<{ unit_price_paise: number }>> {
  return runAction(shelfServedSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const result = rpc(await ctx.supabase.rpc("set_shelf_served", { p_item_id: data.item_id, p_served: data.served })) as {
      unit_price_paise?: number;
    } | null;
    refreshOrders();
    return { unit_price_paise: Number(result?.unit_price_paise ?? 0) };
  });
}

/** A dish cancelled before the kitchen marked it started was already made: log it as wastage. */
export async function recordVoidWastageAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(itemIdSchema, input, { perm: ["orders.take", "orders.void"] }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("record_void_wastage", { p_item_id: data.item_id }));
    revalidatePath("/app/wastage");
    return null;
  });
}

// ── Offline ──────────────────────────────────────────────────────────────────

/** What a tablet saves to keep taking orders offline: the menu and the tables as they are now. */
export async function loadOfflineSnapshotAction(input: unknown): Promise<ActionResult<{ menu: OrderMenu; tables: OfflineTable[] }>> {
  return runAction(outletSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to that outlet");
    const [menu, plan] = await Promise.all([loadOrderMenu(ctx, data.outlet_id), loadTables(ctx, data.outlet_id)]);
    const areas = new Map(plan.areas.map((a) => [a.id, a.name]));
    const tables: OfflineTable[] = plan.tables
      .filter((t) => t.is_active)
      .map((t) => ({
        id: t.id,
        name: t.name,
        area: t.area_id ? (areas.get(t.area_id) ?? null) : null,
        orderId: t.order?.id ?? null,
        orderNo: t.order?.order_no ?? null,
      }));
    return { menu, tables };
  });
}

/** Send one KOT taken offline: one order + KOT on the server, safe to retry. */
export async function syncOfflineKotAction(
  input: unknown,
): Promise<ActionResult<{ order_id: string; order_no: number; kot_id: string; kot_no: number; notes: string[]; duplicate: boolean }>> {
  return runAction(offlineKotSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const result = rpc(await ctx.supabase.rpc("sync_offline_order", { p: data })) as {
      order_id: string;
      order_no: number;
      kot_id: string;
      kot_no: number;
      notes?: string[];
      duplicate?: boolean;
    } | null;
    if (!result?.order_id) throw new ActionError("The KOT could not be sent. It stays on this tablet and is tried again.");
    refreshOrders();
    refreshKitchen();
    return {
      order_id: result.order_id,
      order_no: Number(result.order_no),
      kot_id: result.kot_id,
      kot_no: Number(result.kot_no),
      notes: Array.isArray(result.notes) ? result.notes.map(String) : [],
      duplicate: result.duplicate === true,
    };
  });
}
