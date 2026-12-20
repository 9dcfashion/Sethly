"use server";

import { revalidatePath } from "next/cache";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import { ilikeTerm } from "@/lib/list";
import { loadStockAt } from "./queries";
import { postTransferInvoice } from "./invoice";
import {
  cancelTransferSchema,
  dispatchTransferSchema,
  invoiceTransferSchema,
  postTransferSchema,
  receiveTransferSchema,
  transferProductSearchSchema,
  transferStockSchema,
} from "./schema";
import type { TransferProductOption } from "./types";

/**
 * Stock transfer actions. Each one validates with the shared Zod schema and
 * checks the permission, then calls the security-definer function as the
 * signed-in user; the function checks inventory.adjust and access to BOTH
 * outlets again, applies the negative-stock rule and writes the audit log.
 */

/** The transfer pages and every stock page (levels and ledgers changed). */
function refresh() {
  revalidatePath("/app/transfers", "layout");
  revalidatePath("/app/inventory", "layout");
}

function outletError(field: "from_outlet_id" | "to_outlet_id"): ActionError {
  const message = "Choose an outlet you have access to";
  return new ActionError(message, { [field]: [message] });
}

/** Move stock from one outlet to another. Safe to retry with the same client_uuid. */
export async function postTransferAction(input: unknown): Promise<ActionResult<{ id: string; transfer_no: number }>> {
  return runAction(postTransferSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    const mine = new Set(ctx.outlets.map((o) => o.id));
    if (!mine.has(data.from_outlet_id)) throw outletError("from_outlet_id");
    if (!mine.has(data.to_outlet_id)) throw outletError("to_outlet_id");

    const result = unwrap(
      await ctx.supabase.rpc("post_stock_transfer", {
        p: {
          client_uuid: data.client_uuid,
          from_outlet_id: data.from_outlet_id,
          to_outlet_id: data.to_outlet_id,
          note: data.note,
          items: data.items.map((i) => ({ product_id: i.product_id, quantity: i.quantity })),
        },
      }),
    ) as { id: string; transfer_no: number };
    refresh();
    return { id: result.id, transfer_no: Number(result.transfer_no) };
  });
}

/** Cancel a transfer: the stock goes back to the outlet it came from. */
export async function cancelTransferAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(cancelTransferSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("cancel_stock_transfer", { p_transfer_id: data.id, p_reason: data.reason }));
    refresh();
    return undefined;
  });
}

/**
 * Stock-tracked products for the transfer form, with their stock at the source.
 * With no search text: what the source outlet has in stock, most recently moved first.
 */
export async function searchTransferProductsAction(input: unknown): Promise<ActionResult<TransferProductOption[]>> {
  return runAction(transferProductSearchSchema, input, { perm: "inventory.adjust" }, async ({ q, outlet_id }, ctx) => {
    if (!ctx.outlets.some((o) => o.id === outlet_id)) throw new ActionError("Choose an outlet you have access to");
    const term = ilikeTerm(q);

    if (!term) {
      const rows = unwrap(
        await ctx.supabase
          .from("stock_levels")
          .select("quantity, product:products!inner(id, name, sku, unit_code, gst_rate, track_inventory, is_active)")
          .eq("business_id", ctx.business.id)
          .eq("outlet_id", outlet_id)
          .gt("quantity", 0)
          .eq("product.track_inventory", true)
          .eq("product.is_active", true)
          .order("updated_at", { ascending: false })
          .limit(12),
      ) as unknown as Array<{ quantity: string | number; product: { id: string; name: string; sku: string | null; unit_code: string; gst_rate: number } | null }> | null;
      const list = (rows ?? []).flatMap(({ quantity, product: p }) =>
        p ? [{ id: p.id, name: p.name, sku: p.sku, unit_code: p.unit_code, gst_rate: Number(p.gst_rate), stock: String(quantity) }] : [],
      );
      return withCosts(ctx, list);
    }

    const products = unwrap(
      await ctx.supabase
        .from("products")
        .select("id, name, sku, unit_code, gst_rate")
        .eq("business_id", ctx.business.id)
        .eq("track_inventory", true)
        .eq("is_active", true)
        .or(`name.ilike.%${term}%,sku.ilike.%${term}%,barcode.ilike.%${term}%`)
        .order("name")
        .limit(10),
    ) as Array<{ id: string; name: string; sku: string | null; unit_code: string; gst_rate: number }> | null;
    const list = products ?? [];
    const stock = await loadStockAt(ctx, outlet_id, list.map((p) => p.id));
    return withCosts(ctx, list.map((p) => ({ ...p, gst_rate: Number(p.gst_rate), stock: stock[p.id] ?? "0" })));
  });
}

/** The cost before tax (for the transfer price), only for people who may see costs. */
async function withCosts(ctx: Pick<AppContext, "can" | "supabase">, list: TransferProductOption[]): Promise<TransferProductOption[]> {
  if (list.length === 0 || !ctx.can("products.view_cost")) return list;
  const { data } = await ctx.supabase.from("product_costs").select("product_id, purchase_price_paise").in("product_id", list.map((p) => p.id));
  const costs = new Map(((data ?? []) as Array<{ product_id: string; purchase_price_paise: number }>).map((c) => [c.product_id, Number(c.purchase_price_paise)]));
  return list.map((p) => ({ ...p, cost_paise: costs.get(p.id) ?? null }));
}

/** Stock of the form's products at an outlet, after the source outlet changes. */
export async function transferStockAction(input: unknown): Promise<ActionResult<Record<string, string>>> {
  return runAction(transferStockSchema, input, { perm: "inventory.adjust" }, async ({ outlet_id, product_ids }, ctx) => {
    if (!ctx.outlets.some((o) => o.id === outlet_id)) throw new ActionError("Choose an outlet you have access to");
    return loadStockAt(ctx, outlet_id, [...new Set(product_ids)]);
  });
}

// ── Wave 2 (D21, D29): challan in transit, tax invoice by GSTIN, receive ─────

/** Same GSTIN: a delivery challan; in transit until the other outlet receives it. Safe to retry. */
export async function dispatchTransferAction(input: unknown): Promise<ActionResult<{ id: string; transfer_no: number; in_transit: boolean }>> {
  return runAction(dispatchTransferSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.from_outlet_id)) throw outletError("from_outlet_id");
    const result = unwrap(
      await ctx.supabase.rpc("dispatch_stock_transfer", {
        p: {
          client_uuid: data.client_uuid,
          from_outlet_id: data.from_outlet_id,
          to_outlet_id: data.to_outlet_id,
          note: data.note,
          vehicle_no: data.vehicle_no,
          dispatched_on: data.dispatched_on ?? null,
          receive_now: data.receive_now,
          items: data.items.map((i) => ({ product_id: i.product_id, quantity: i.quantity })),
        },
      }),
    ) as { id: string; transfer_no: number; in_transit: boolean };
    refresh();
    return { id: result.id, transfer_no: Number(result.transfer_no), in_transit: !!result.in_transit };
  });
}

/** Another GSTIN: a B2B tax invoice at the transfer price; the transfer opens with it. Safe to retry. */
export async function sendTransferInvoiceAction(input: unknown): Promise<ActionResult<{ invoiceId: string; invoiceNumber: string; transferId: string | null }>> {
  return runAction(invoiceTransferSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    if (!ctx.can("sales.create")) throw new ActionError("You are not allowed to make bills");
    if (!ctx.outlets.some((o) => o.id === data.from_outlet_id)) throw outletError("from_outlet_id");
    const result = await postTransferInvoice(ctx, data);
    if (!result.ok) throw new ActionError(result.message);
    refresh();
    revalidatePath("/app/sales", "layout");
    return { invoiceId: result.invoiceId, invoiceNumber: result.invoiceNumber, transferId: result.transferId };
  });
}

/** The other outlet says what arrived; the rest is recorded as damaged / missing on the way. */
export async function receiveTransferAction(input: unknown): Promise<ActionResult<{ notReceived: number }>> {
  return runAction(receiveTransferSchema, input, {}, async (data, ctx) => {
    const result = unwrap(
      await ctx.supabase.rpc("receive_stock_transfer", {
        p: {
          transfer_id: data.transfer_id,
          note: data.note,
          items: data.items.map((i) => ({ item_id: i.item_id, received: i.received, reason: i.reason ?? null, note: i.note })),
        },
      }),
    ) as { not_received: number | string };
    refresh();
    return { notReceived: Number(result.not_received) };
  });
}
