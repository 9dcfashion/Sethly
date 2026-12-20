import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { chargesTax, computeInvoice, isInterState, sellerStateCode } from "@/lib/gst";
import { postInvoice } from "@/lib/sales/post";
import { createAdminClient } from "@/lib/supabase/admin";
import { saleInputSchema, type SaleInput } from "@/lib/validation/sales";
import { transferDocKind } from "./pricing";
import type { invoiceTransferSchema } from "./schema";
import type { z } from "zod";

type InvoiceTransferData = z.output<typeof invoiceTransferSchema>;

export type TransferInvoiceResult =
  | { ok: true; invoiceId: string; invoiceNumber: string; transferId: string | null }
  | { ok: false; message: string };

/**
 * Goods to an outlet under another GSTIN (D21): a B2B tax invoice from the sending outlet to the other
 * outlet's GSTIN, at the transfer price, through the normal sale pipeline (numbered, taxed — IGST across
 * states —, in GSTR-1). Paid "on credit" by the other outlet (a customer record with its GSTIN, made once).
 * The bill's meta.stock_transfer makes the database open the in-transit transfer in the same transaction
 * (20261221070200); the other outlet then receives it.
 */
export async function postTransferInvoice(ctx: AppContext, data: InvoiceTransferData): Promise<TransferInvoiceResult> {
  const admin = createAdminClient();
  const { data: outletRows } = await admin
    .from("outlets")
    .select("id, name, state_code, gstin, address_line1, city, pincode, is_active")
    .eq("business_id", ctx.business.id)
    .in("id", [data.from_outlet_id, data.to_outlet_id]);
  type OutletRow = { id: string; name: string; state_code: string; gstin: string | null; address_line1: string | null; city: string | null; pincode: string | null; is_active: boolean };
  const rows = (outletRows ?? []) as OutletRow[];
  const from = rows.find((o) => o.id === data.from_outlet_id);
  const to = rows.find((o) => o.id === data.to_outlet_id);
  if (!from || !to || !to.is_active || !ctx.outlets.some((o) => o.id === from.id)) return { ok: false, message: "Choose two of your active outlets" };
  const fromGstin = from.gstin ?? ctx.business.gstin;
  const toGstin = to.gstin ?? ctx.business.gstin;
  if (!toGstin || transferDocKind(fromGstin, toGstin) !== "tax_invoice") {
    return { ok: false, message: `${to.name} bills under the same GSTIN: send it on a delivery challan.` };
  }

  const ids = data.items.map((i) => i.product_id);
  const { data: productRows } = await admin
    .from("products")
    .select("id, name, hsn_code, unit_code, gst_rate, cess_rate, sale_price_paise, track_inventory")
    .eq("business_id", ctx.business.id)
    .in("id", ids);
  type ProductRow = { id: string; name: string; hsn_code: string | null; unit_code: string; gst_rate: number; cess_rate: number; sale_price_paise: number; track_inventory: boolean };
  const products = new Map(((productRows ?? []) as ProductRow[]).map((p) => [p.id, p]));
  for (const item of data.items) {
    const p = products.get(item.product_id);
    if (!p) return { ok: false, message: "An item on the list was not found. Refresh the page." };
    if (!p.track_inventory) return { ok: false, message: `Stock is not tracked for "${p.name}"` };
  }
  // The transfer price is not the selling price: posting it needs "change the selling price".
  if (data.items.some((i) => i.rate_paise !== Number(products.get(i.product_id)!.sale_price_paise)) && !ctx.can("sales.price_override")) {
    return { ok: false, message: "Only someone allowed to change prices (owner or manager) can send a tax-invoice transfer." };
  }

  // The other outlet as a customer with its GSTIN (found, or made once).
  const { data: found } = await admin
    .from("customers")
    .select("id, name")
    .eq("business_id", ctx.business.id)
    .eq("gstin", toGstin)
    .order("created_at")
    .limit(1)
    .maybeSingle<{ id: string; name: string }>();
  let customerId = found?.id ?? null;
  const customerName = found?.name ?? `${ctx.business.trade_name || ctx.business.legal_name} (${to.name})`.trim();
  if (!customerId) {
    const { data: made, error } = await admin
      .from("customers")
      .insert({
        business_id: ctx.business.id,
        name: customerName.slice(0, 150),
        gstin: toGstin,
        state_code: to.state_code,
        address_line1: to.address_line1,
        city: to.city,
        pincode: to.pincode,
        notes: "Our own outlet (stock transfers on a tax invoice)",
        created_by: ctx.user.id,
      })
      .select("id")
      .single<{ id: string }>();
    if (error || !made) return { ok: false, message: "Could not set up the other outlet as a buyer. Please try again." };
    customerId = made.id;
  }

  const taxed = chargesTax(ctx.business.gst_scheme);
  const sellerState = sellerStateCode({ gstin: fromGstin, state_code: from.state_code });
  const interState = isInterState(sellerState, to.state_code);
  const lines = data.items.map((i) => {
    const p = products.get(i.product_id)!;
    return {
      product_id: p.id,
      description: p.name,
      hsn_code: p.hsn_code,
      quantity: i.quantity,
      unit_code: p.unit_code,
      unit_price_paise: i.rate_paise,
      price_includes_tax: false,
      discount_paise: 0,
      gst_rate: Number(p.gst_rate),
      cess_rate: Number(p.cess_rate),
      offer_discount_paise: 0,
    };
  });
  const totals = computeInvoice({
    lines: lines.map((l) => ({
      quantity: l.quantity,
      unitPricePaise: l.unit_price_paise,
      priceIncludesTax: false,
      discountPaise: 0,
      gstRate: l.gst_rate,
      cessRate: l.cess_rate,
    })),
    billDiscountPaise: 0,
    chargeTax: taxed,
    isInterState: interState,
    roundOff: ctx.business.round_off_enabled,
  });
  const input: SaleInput = {
    client_uuid: data.client_uuid,
    outlet_id: from.id,
    supply_type: "b2b",
    customer_id: customerId,
    customer: {
      name: customerName.slice(0, 150),
      gstin: toGstin,
      state_code: to.state_code,
      address: [to.address_line1, to.city].filter(Boolean).join(", ") || to.name,
      pincode: to.pincode,
    },
    delivery_state_code: to.state_code,
    lines,
    payments: totals.totalPaise > 0 ? [{ mode: "credit", amount_paise: totals.totalPaise, reference: `Transfer to ${to.name}`.slice(0, 100) }] : [],
    notes: data.note ?? `Stock transfer to ${to.name}`,
    meta: { stock_transfer: { to_outlet_id: to.id, ...(data.vehicle_no ? { vehicle_no: data.vehicle_no } : {}), ...(data.note ? { note: data.note } : {}) } },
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
  };
  const parsed = saleInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "The transfer is not valid" };

  const posted = await postInvoice(ctx, parsed.data, "back_office");
  if (!posted.ok) return { ok: false, message: posted.message };
  const { data: transfer } = await admin.from("stock_transfers").select("id").eq("sales_invoice_id", posted.invoiceId).maybeSingle<{ id: string }>();
  return { ok: true, invoiceId: posted.invoiceId, invoiceNumber: posted.invoiceNumber, transferId: transfer?.id ?? null };
}
