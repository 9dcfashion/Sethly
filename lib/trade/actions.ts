"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import { chargesTax, computeInvoice } from "@/lib/gst";
import { postInvoice } from "@/lib/sales/post";
import { saleInputSchema } from "@/lib/validation/sales";
import { marginLines, normaliseVoucherCode } from "./money";
import { normaliseSerial } from "./serials";
import { findSerials, type SerialHit } from "./queries";
import {
  addSaleSerialSchema,
  cancelVoucherSchema,
  checkVoucherSchema,
  findSerialSchema,
  productSerialsSchema,
  registerSerialsSchema,
  replaceSerialSchema,
  returnSerialSchema,
  saveKitSchema,
  sellUsedSchema,
  sellVouchersSchema,
  serialsInStockSchema,
  setMetalRateSchema,
  setSerialStatusSchema,
  setTradeToolsSchema,
  settleDueSchema,
} from "./schema";

/**
 * Specialist trades: serial numbers, swaps and returns by serial, gift vouchers,
 * finance and bank dues, kits, second-hand sales (margin scheme), gold rates.
 * The database functions re-check every permission; these check first for a clean message.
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

function hasOutlet(ctx: AppContext, outletId: string) {
  return ctx.outlets.some((o) => o.id === outletId);
}

// ── Settings ────────────────────────────────────────────────────────────────

export async function setTradeToolsAction(input: unknown) {
  return runAction(setTradeToolsSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    const { data: tools, error } = await ctx.supabase.rpc("set_trade_tools", { p_business_id: ctx.business.id, p_tools: data.tools });
    if (error) throw rpcError(error, "Could not save the tools");
    revalidatePath("/app", "layout");
    return tools as string[];
  });
}

// ── Serials ─────────────────────────────────────────────────────────────────

export async function registerSerialsAction(input: unknown) {
  return runAction(registerSerialsSchema, input, { perm: ["products.manage", "purchases.create", "inventory.adjust"] }, async (data, ctx) => {
    if (!hasOutlet(ctx, data.outlet_id)) throw new ActionError("You do not have access to this outlet");
    const { data: result, error } = await ctx.supabase.rpc("register_serials", { p: data });
    if (error) throw rpcError(error, "Could not save the serial numbers");
    revalidatePath("/app/trade");
    if (data.purchase_bill_id) revalidatePath(`/app/purchases/${data.purchase_bill_id}`);
    return result as { added: number; already_recorded: string[] };
  });
}

/** Finds a piece by serial / IMEI (either IMEI of a phone), in every product. */
export async function findSerialAction(input: unknown) {
  return runAction(findSerialSchema, input, { perm: ["sales.create", "sales.view_all", "inventory.view", "products.view"] }, async (data, ctx) => {
    return findSerials(ctx, data.code);
  });
}

/** Pieces in stock of one product at an outlet, for the POS serial picker. */
export async function serialsInStockAction(input: unknown) {
  return runAction(serialsInStockSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const { data: rows, error } = await ctx.supabase
      .from("product_serials")
      .select("serial, serial2")
      .eq("business_id", ctx.business.id)
      .eq("product_id", data.product_id)
      .eq("outlet_id", data.outlet_id)
      .eq("status", "in_stock")
      .eq("condition", "new")
      .order("created_at", { ascending: true })
      .limit(200);
    if (error) throw rpcError(error, "Could not load the serial numbers");
    return (rows ?? []).map((r) => r.serial as string);
  });
}

/** One scanned code at the POS: a serial of a piece in stock here, as the product to add. */
export async function scanSerialAtPosAction(input: unknown) {
  return runAction(findSerialSchema, input, { perm: "sales.create" }, async (data, ctx): Promise<{ productId: string; serial: string } | { error: string } | null> => {
    const found: SerialHit[] = await findSerials(ctx, data.code);
    if (found.length === 0) return null;
    const code = normaliseSerial(data.code);
    const exact = found.filter((h) => h.serial === code || h.serial2 === code);
    const hits = exact.length ? exact : found;
    const outletId = ctx.outlet?.id;
    const here = hits.filter((h) => h.status === "in_stock" && h.outlet_id === outletId && h.condition === "new");
    // The last few digits are enough only when they point at one piece.
    if (here.length > 1 && exact.length === 0) return { error: `${here.length} pieces in stock end with ${code}. Scan the full serial.` };
    if (here.length) return { productId: here[0].product_id, serial: here[0].serial };
    const used = hits.find((h) => h.condition === "used" && h.status === "in_stock");
    if (used) return { error: `${used.serial} is a second-hand piece. Sell it from Serials & vouchers → Old items (GST on the margin only).` };
    const first = hits[0];
    return { error: `${first.serial} (${first.product_name}) is ${first.status_text}.` };
  });
}

export async function replaceSerialAction(input: unknown) {
  return runAction(replaceSerialSchema, input, { perm: "sales.credit_note" }, async (data, ctx) => {
    const { data: result, error } = await ctx.supabase.rpc("replace_sale_serial", { p: data });
    if (error) throw rpcError(error, "Could not swap the piece");
    revalidatePath("/app/sales");
    revalidatePath("/app/trade");
    return result as { replacement_id: string; number: string; duplicate: boolean };
  });
}

export async function returnSerialAction(input: unknown) {
  return runAction(returnSerialSchema, input, { perm: "sales.credit_note" }, async (data, ctx) => {
    const { data: noteId, error } = await ctx.supabase.rpc("return_sale_serial", { p: data });
    if (error) throw rpcError(error, "Could not take the piece back");
    revalidatePath("/app/sales");
    revalidatePath("/app/trade");
    return noteId as string;
  });
}

export async function setSerialStatusAction(input: unknown) {
  return runAction(setSerialStatusSchema, input, { perm: "inventory.adjust" }, async (data, ctx) => {
    const { error } = await ctx.supabase.rpc("set_serial_status", { p: data });
    if (error) throw rpcError(error, "Could not change the piece");
    revalidatePath("/app/trade");
    return null;
  });
}

export async function addSaleSerialAction(input: unknown) {
  return runAction(addSaleSerialSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const { error } = await ctx.supabase.rpc("add_sale_serial", { p_invoice_item_id: data.invoice_item_id, p_serial: data.serial });
    if (error) throw rpcError(error, "Could not add the serial number");
    revalidatePath("/app/sales");
    return null;
  });
}

// ── Gift vouchers ───────────────────────────────────────────────────────────

export async function sellVouchersAction(input: unknown) {
  return runAction(sellVouchersSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    if (!hasOutlet(ctx, data.outlet_id)) throw new ActionError("You do not have access to this outlet");
    let customerId: string | null = null;
    if (data.customer.phone) {
      const { data: found } = await ctx.supabase
        .from("customers")
        .select("id")
        .eq("business_id", ctx.business.id)
        .eq("phone", data.customer.phone)
        .maybeSingle<{ id: string }>();
      customerId = found?.id ?? null;
    }
    const { data: result, error } = await ctx.supabase.rpc("sell_gift_vouchers", { p: { ...data, customer_id: customerId } });
    if (error) throw rpcError(error, "Could not sell the vouchers");
    revalidatePath("/app/trade/vouchers");
    return result as { sale_id: string; receipt_number: string; duplicate: boolean };
  });
}

export interface VoucherCheck {
  code: string;
  balancePaise: number;
  valuePaise: number;
  expiresOn: string | null;
  usable: boolean;
  message: string;
}

/** Balance check before a voucher is taken as payment (the database checks again when the bill is saved). */
export async function checkVoucherAction(input: unknown) {
  return runAction(checkVoucherSchema, input, { perm: ["sales.create", "sales.view_all"] }, async (data, ctx): Promise<VoucherCheck> => {
    const code = normaliseVoucherCode(data.code);
    const { data: v, error } = await ctx.supabase
      .from("gift_vouchers")
      .select("code, value_paise, balance_paise, expires_on, status")
      .eq("business_id", ctx.business.id)
      .eq("code", code)
      .maybeSingle<{ code: string; value_paise: number; balance_paise: number; expires_on: string | null; status: string }>();
    if (error) throw rpcError(error, "Could not check the voucher");
    if (!v) return { code, balancePaise: 0, valuePaise: 0, expiresOn: null, usable: false, message: "No voucher has this code" };
    const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const balance = Number(v.balance_paise);
    const base = { code: v.code, balancePaise: balance, valuePaise: Number(v.value_paise), expiresOn: v.expires_on };
    if (v.status === "cancelled") return { ...base, usable: false, message: "This voucher was cancelled" };
    if (v.expires_on && v.expires_on < today) return { ...base, usable: false, message: `This voucher expired on ${v.expires_on}` };
    if (balance <= 0) return { ...base, usable: false, message: "This voucher is used up" };
    return { ...base, usable: true, message: "Good to use" };
  });
}

export async function cancelVoucherAction(input: unknown) {
  return runAction(cancelVoucherSchema, input, { perm: "sales.cancel" }, async (data, ctx) => {
    const { error } = await ctx.supabase.rpc("cancel_gift_voucher", { p_voucher_id: data.voucher_id, p_reason: data.reason });
    if (error) throw rpcError(error, "Could not cancel the voucher");
    revalidatePath("/app/trade/vouchers");
    return null;
  });
}

// ── Finance and bank dues ───────────────────────────────────────────────────

export async function settleDueAction(input: unknown) {
  return runAction(settleDueSchema, input, { perm: "sales.view_all" }, async (data, ctx) => {
    const { error } = await ctx.supabase.rpc("settle_partner_due", { p: data });
    if (error) throw rpcError(error, "Could not mark it received");
    revalidatePath("/app/trade/dues");
    revalidatePath("/app/trade");
    return null;
  });
}

// ── Product: serials and warranty ───────────────────────────────────────────

export async function setProductSerialsAction(input: unknown) {
  return runAction(productSerialsSchema, input, { perm: "products.manage" }, async (data, ctx) => {
    const { error } = await ctx.supabase
      .from("products")
      .update({ track_serials: data.track_serials, warranty_months: data.warranty_months ?? null })
      .eq("id", data.product_id)
      .eq("business_id", ctx.business.id)
      .eq("is_kit", false);
    if (error) throw rpcError(error, "Could not save");
    revalidatePath(`/app/products/${data.product_id}`);
    return null;
  });
}

// ── Kits ────────────────────────────────────────────────────────────────────

export async function saveKitAction(input: unknown) {
  return runAction(saveKitSchema, input, { perm: "products.manage" }, async (data, ctx) => {
    const { data: result, error } = await ctx.supabase.rpc("save_kit", { p_kit_id: data.kit_id, p_items: data.items });
    if (error) throw rpcError(error, "Could not save the kit");
    revalidatePath(`/app/products/${data.kit_id}`);
    revalidatePath("/app/products");
    return result as { is_kit: boolean; gst_rate: number; hsn_code: string | null };
  });
}

// ── Gold rate ───────────────────────────────────────────────────────────────

export async function setMetalRateAction(input: unknown) {
  return runAction(setMetalRateSchema, input, { perm: ["products.manage", "settings.manage"] }, async (data, ctx) => {
    const { error } = await ctx.supabase.rpc("set_metal_rate", { p_business_id: ctx.business.id, p: data });
    if (error) throw rpcError(error, "Could not save the rate");
    revalidatePath("/app/trade");
    revalidatePath("/app/pos");
    return null;
  });
}

// ── Second-hand piece under the margin scheme ───────────────────────────────

/** One screen: price, customer, how paid. The bill carries the purchase value at 0 % and the margin at the item's rate. */
export async function sellUsedItemAction(input: unknown) {
  return runAction(sellUsedSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const outlet = ctx.outlets.find((o) => o.id === data.outlet_id);
    if (!outlet) throw new ActionError("You do not have access to this outlet");
    const { data: piece, error } = await ctx.supabase
      .from("product_serials")
      .select("id, serial, description, hsn_code, gst_rate, cost_paise, status, condition, outlet_id")
      .eq("id", data.serial_id)
      .eq("business_id", ctx.business.id)
      .maybeSingle<{ id: string; serial: string; description: string | null; hsn_code: string | null; gst_rate: number | null; cost_paise: number | null; status: string; condition: string; outlet_id: string }>();
    if (error) throw rpcError(error, "Could not load the item");
    if (!piece || piece.condition !== "used" || piece.cost_paise === null) throw new ActionError("That is not a second-hand piece");
    if (piece.status !== "in_stock") throw new ActionError("This piece is no longer in stock");
    if (piece.outlet_id !== outlet.id) throw new ActionError("This piece is at another outlet");

    // A walk-in buyer at the counter: place of supply is the shop's state (intra-state).
    const taxed = chargesTax(ctx.business.gst_scheme);
    const plan = marginLines(
      { serialId: piece.id, serial: piece.serial, description: piece.description ?? "Second-hand item", hsnCode: piece.hsn_code, gstRate: Number(piece.gst_rate ?? 0), costPaise: Number(piece.cost_paise) },
      data.sale_paise,
      { chargeTax: taxed, isInterState: false },
    );
    const totals = computeInvoice({
      lines: plan.lines.map((l) => ({ quantity: 1, unitPricePaise: l.unit_price_paise, priceIncludesTax: true, discountPaise: 0, gstRate: Number(l.gst_rate), cessRate: 0 })),
      billDiscountPaise: 0,
      chargeTax: taxed,
      isInterState: false,
      roundOff: ctx.business.round_off_enabled,
    });
    const parsed = saleInputSchema.safeParse({
      client_uuid: data.client_uuid,
      outlet_id: outlet.id,
      supply_type: "b2c",
      customer: { name: data.customer.name, phone: data.customer.phone, address: data.customer.address },
      lines: plan.lines,
      payments: [{ mode: data.mode, amount_paise: totals.totalPaise, reference: data.reference }],
      notes: `Second-hand ${piece.serial}`,
      totals: {
        subtotalPaise: totals.subtotalPaise,
        discountPaise: totals.discountPaise,
        taxablePaise: totals.taxablePaise,
        cgstPaise: totals.cgstPaise,
        sgstPaise: totals.sgstPaise,
        igstPaise: totals.igstPaise,
        cessPaise: totals.cessPaise,
        roundOffPaise: totals.roundOffPaise,
        totalPaise: totals.totalPaise,
      },
    });
    if (!parsed.success) throw new ActionError(parsed.error.issues[0]?.message ?? "Check the sale");
    const posted = await postInvoice(ctx, parsed.data, "pos_online");
    if (!posted.ok) throw new ActionError(posted.message);
    revalidatePath("/app/trade/used");
    revalidatePath("/app/sales");
    return { invoiceId: posted.invoiceId, invoiceNumber: posted.invoiceNumber, totalPaise: totals.totalPaise, marginPaise: plan.marginPaise, taxPaise: plan.taxPaise };
  });
}
