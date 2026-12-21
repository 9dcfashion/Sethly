/**
 * Turning a pre-order (or a booking billed off the table) into its final bill.
 * Pure: builds the sale exactly as postInvoice will check it (same GST engine,
 * same place-of-supply rules), with the advance as the first payment. Unit tested.
 */
import {
  chargesTax,
  computeInvoice,
  GstEngineError,
  isInterState,
  resolvePlaceOfSupply,
  sellerStateCode,
  type GstScheme,
  type InvoiceTotals,
} from "@/lib/gst";
import type { SaleInput } from "@/lib/validation/sales";
import { settlement } from "./money";
import type { AdvanceItemRow, AdvanceOrderRow } from "./types";

export interface BillLine {
  product_id: string | null;
  description: string;
  hsn_code: string | null;
  quantity: string;
  unit_code: string;
  unit_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number;
  /** Wave-2 seam: the order and line this bill line delivers (meta.sales_order_id / sales_order_line_id), or a cancellation charge. */
  meta?: Record<string, unknown> | null;
}

export interface BillPayment {
  mode: "cash" | "upi" | "card" | "bank_transfer" | "credit";
  amount_paise: number;
  reference: string | null;
}

export interface BillContext {
  business: { gst_scheme: GstScheme; gstin: string | null; round_off_enabled: boolean };
  outlet: { gstin: string | null; state_code: string };
}

/** The order's lines with the weight / price as finally made, plus anything added at billing. */
export function billLines(
  items: ReadonlyArray<Pick<AdvanceItemRow, "line_no" | "product_id" | "description" | "hsn_code" | "quantity" | "unit_code" | "unit_price_paise" | "price_includes_tax" | "gst_rate">>,
  edits: ReadonlyArray<{ line_no: number; quantity: string; unit_price_paise: number }>,
  extra: readonly BillLine[] = [],
): BillLine[] {
  const byLine = new Map(edits.map((e) => [e.line_no, e]));
  return [
    ...items.map((i) => {
      const e = byLine.get(i.line_no);
      return {
        product_id: i.product_id,
        description: i.description,
        hsn_code: i.hsn_code,
        quantity: e ? e.quantity : String(i.quantity),
        unit_code: i.unit_code,
        unit_price_paise: e ? e.unit_price_paise : Number(i.unit_price_paise),
        price_includes_tax: i.price_includes_tax,
        gst_rate: Number(i.gst_rate),
      };
    }),
    ...extra,
  ];
}

export interface BillPlan {
  totals: InvoiceTotals;
  placeOfSupply: string;
  interState: boolean;
  supplyType: "b2b" | "b2c";
  /** Restaurant / catering service to an out-of-state company stays CGST + SGST. */
  overrideReason: string | null;
  advancePaise: number;
  balancePaise: number;
  /** Advance left over when the bill is smaller (to refund). */
  extraPaise: number;
}

export const SERVICE_PLACE_REASON = "Restaurant and catering service is supplied where the outlet is";

/** Totals and tax position of the final bill. Throws GstEngineError for a line that cannot be priced. */
export function planBill(
  ctx: BillContext,
  order: Pick<AdvanceOrderRow, "supply_kind" | "customer_gstin">,
  lines: readonly BillLine[],
  availablePaise: number,
  options: {
    /** Goods sent to another state (a branch's delivery): the place of supply. */
    deliveryStateCode?: string | null;
    /** Old item taken in exchange: paid before the advance, does not lower the taxable value. */
    exchangePaise?: number;
  } = {},
): BillPlan {
  if (lines.length === 0) throw new GstEngineError("Add at least one item to bill");
  const taxed = chargesTax(ctx.business.gst_scheme);
  const sellerState = sellerStateCode({
    gstin: taxed || ctx.business.gst_scheme === "composition" ? (ctx.outlet.gstin ?? ctx.business.gstin) : null,
    state_code: ctx.outlet.state_code,
  });
  const supplyType = order.customer_gstin ? "b2b" : "b2c";
  const natural = resolvePlaceOfSupply({
    sellerState,
    supplyType,
    customerGstin: order.customer_gstin,
    deliveryStateCode: order.supply_kind === "goods" ? options.deliveryStateCode : null,
  });
  // Place of supply of restaurant / catering service = where it is performed (IGST Act s.12(4)).
  const keepLocal = order.supply_kind === "service" && natural.stateCode !== sellerState;
  const placeOfSupply = keepLocal ? sellerState : natural.stateCode;
  const interState = isInterState(sellerState, placeOfSupply);
  const totals = computeInvoice({
    lines: lines.map((l) => ({
      quantity: l.quantity,
      unitPricePaise: l.unit_price_paise,
      priceIncludesTax: l.price_includes_tax,
      gstRate: l.gst_rate,
    })),
    chargeTax: taxed,
    isInterState: interState,
    roundOff: ctx.business.round_off_enabled,
  });
  const exchangePaise = Math.min(Math.max(options.exchangePaise ?? 0, 0), totals.totalPaise);
  const s = settlement(totals.totalPaise - exchangePaise, availablePaise);
  return {
    totals,
    placeOfSupply,
    interState,
    supplyType,
    overrideReason: keepLocal ? SERVICE_PLACE_REASON : null,
    advancePaise: s.advancePaise,
    balancePaise: s.balancePaise,
    extraPaise: s.extraPaise,
  };
}

/** The sale for postInvoice: the order's customer, the lines, the advance first, then the balance. */
export function buildBillSale(args: {
  plan: BillPlan;
  order: Pick<AdvanceOrderRow, "kind" | "order_no" | "outlet_id" | "customer_id" | "customer_name" | "customer_phone" | "customer_gstin" | "customer_address">;
  lines: readonly BillLine[];
  clientUuid: string;
  advanceReference: string | null;
  balancePayments: readonly BillPayment[];
  notifyWhatsapp: boolean;
  /** Bill at another outlet of the same GSTIN (stock leaves that outlet). */
  outletId?: string;
  /** Goods sent to another state. */
  deliveryStateCode?: string | null;
  /** Old item taken in exchange (a trade tender). */
  exchange?: { amountPaise: number; description: string; hsnCode?: string | null } | null;
  /** Facts for the whole bill (sales_invoices.meta): the order it is made from (the order's credit allowance reads it). */
  billMeta?: Record<string, unknown> | null;
}): SaleInput {
  const { plan, order } = args;
  const payments: SaleInput["payments"] = [];
  if (args.exchange && args.exchange.amountPaise > 0) {
    payments.push({
      mode: "exchange",
      amount_paise: args.exchange.amountPaise,
      reference: null,
      details: { description: args.exchange.description, kind: "item", hsn_code: args.exchange.hsnCode ?? null, seller_name: order.customer_name },
    });
  }
  if (plan.advancePaise > 0) {
    payments.push({ mode: "advance", amount_paise: plan.advancePaise, reference: args.advanceReference });
  }
  for (const p of args.balancePayments) {
    if (p.amount_paise > 0) payments.push({ mode: p.mode, amount_paise: p.amount_paise, reference: p.reference });
  }
  const { lines: _lines, ...totals } = plan.totals;
  void _lines;
  return {
    client_uuid: args.clientUuid,
    outlet_id: args.outletId ?? order.outlet_id,
    supply_type: plan.supplyType,
    customer_id: order.customer_id,
    customer: {
      name: order.customer_name,
      phone: order.customer_phone,
      email: null,
      gstin: order.customer_gstin,
      address: order.customer_address,
      pincode: null,
      state_code: order.customer_gstin ? order.customer_gstin.slice(0, 2) : null,
    },
    delivery_state_code: args.deliveryStateCode ?? null,
    place_of_supply_override: plan.overrideReason ? { state_code: plan.placeOfSupply, reason: plan.overrideReason } : null,
    lines: args.lines.map((l) => ({
      product_id: l.product_id,
      description: l.description,
      hsn_code: l.hsn_code,
      quantity: l.quantity,
      unit_code: l.unit_code,
      unit_price_paise: l.unit_price_paise,
      price_includes_tax: l.price_includes_tax,
      discount_paise: 0,
      gst_rate: l.gst_rate,
      cess_rate: 0,
      ...(l.meta ? { meta: l.meta } : {}),
    })),
    bill_discount_paise: 0,
    payments,
    notify: { email: false, whatsapp: args.notifyWhatsapp && !!order.customer_id && !!order.customer_phone },
    whatsapp_opt_in: false,
    notes: `${order.kind === "booking" ? "Booking" : "Pre-order"} #${order.order_no}`,
    totals,
    ...(args.billMeta ? { meta: args.billMeta } : {}),
  };
}

/** The balance payments must cover exactly what the advance does not. */
export function checkBalance(balancePaise: number, payments: ReadonlyArray<{ amount_paise: number }>): string | null {
  const paid = payments.reduce((s, p) => s + p.amount_paise, 0);
  if (paid === balancePaise) return null;
  const diff = balancePaise - paid;
  const rupees = (n: number) => `₹${(Math.abs(n) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return diff > 0 ? `${rupees(diff)} still to collect` : `${rupees(diff)} more than the balance`;
}
