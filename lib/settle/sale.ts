/**
 * Settling one bill of an order through the normal sale path: the payload for
 * `saleInputSchema` / `postInvoice`, the note on the invoice, the name a guest
 * saved from a phone number gets, and plain-English messages for every way
 * posting can fail. Pure functions, unit tested.
 */
import { discountPercent, formatMobile, normaliseMobile } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import type { OrderBill } from "@/lib/restaurant/bill";
import { ORDER_TYPE } from "@/lib/restaurant/labels";
import type { OrderType } from "@/lib/restaurant/types";
import type { SaleInput } from "@/lib/validation/sales";
import type { SettlePayment } from "./payments";

/** Who the bill is for. Any field may be blank (a walk-in guest). */
export interface SettleGuest {
  customerId: string | null;
  name: string | null;
  /** E.164 (+91XXXXXXXXXX) or blank. */
  phone: string | null;
  email: string | null;
}

export interface OrderSaleArgs {
  bill: OrderBill;
  /** `order_bills.client_uuid` from ensure_order_bill: a retried settle posts the same invoice. */
  clientUuid: string;
  outletId: string;
  guest: SettleGuest;
  payments: readonly SettlePayment[];
  notify: { email: boolean; whatsapp: boolean };
  /** The guest agreed to get bills on WhatsApp (saved on their record by the database). */
  whatsappOptIn: boolean;
  notes: string | null;
}

/**
 * The sale payload for one bill, built the way `buildSaleInput` (lib/pos/cart.ts)
 * builds the POS one: lines and the 9 totals straight from `computeOrderBill`
 * (the order discount is already spread into line discounts, so the bill
 * discount is 0), walk-in B2C, intra-state.
 */
export function buildOrderSaleInput(args: OrderSaleArgs): SaleInput {
  const { bill, guest } = args;
  const phone = guest.phone ? normaliseMobile(guest.phone) : null;
  const email = guest.email?.trim().toLowerCase() || null;
  const customerId = guest.customerId || null;
  return {
    client_uuid: args.clientUuid,
    outlet_id: args.outletId,
    supply_type: "b2c",
    customer_id: customerId,
    customer: {
      name: guest.name?.trim() || null,
      phone,
      email,
      gstin: null,
      address: null,
      pincode: null,
      state_code: null,
    },
    delivery_state_code: null,
    place_of_supply_override: null,
    lines: bill.lines.map((l) => ({
      product_id: l.product_id,
      description: l.description,
      hsn_code: l.hsn_code,
      quantity: l.quantity,
      unit_code: l.unit_code,
      unit_price_paise: l.unit_price_paise,
      price_includes_tax: l.price_includes_tax,
      discount_paise: l.discount_paise,
      gst_rate: l.gst_rate,
      cess_rate: l.cess_rate,
      // Café: the waiter who served the line (tip split) and "served at the table" (restaurant service).
      ...(l.meta ? { meta: l.meta } : {}),
    })),
    bill_discount_paise: 0,
    // Wave 3 (coupons): the coupon on this bill, checked again by postInvoice and recorded by the database.
    ...(bill.coupon && (bill.couponPaise ?? 0) > 0
      ? { meta: { coupon_id: bill.coupon.id, coupon_code: bill.coupon.code, coupon_paise: bill.couponPaise } }
      : {}),
    payments: args.payments
      .filter((p) => p.amount_paise > 0)
      .map((p) => ({ mode: p.mode, amount_paise: p.amount_paise, reference: p.reference?.trim() || null })),
    notify: {
      email: args.notify.email && !!email,
      // The database also checks the guest's opt-in; without a record there is nobody to send to.
      whatsapp: args.notify.whatsapp && !!customerId && !!phone,
    },
    whatsapp_opt_in: args.whatsappOptIn && !!customerId,
    notes: args.notes,
    totals: { ...bill.totals },
  };
}

/** The note on the invoice: "Order #12 · Table T4", "Order #7 · Takeaway". */
export function orderNotes(order: { order_no: number; order_type: OrderType }, tableName?: string | null): string {
  const table = tableName?.trim();
  const where = table ? (/^table\b/i.test(table) ? table : `Table ${table}`) : ORDER_TYPE[order.order_type].label;
  return `Order #${order.order_no} · ${where}`;
}

const PLACEHOLDER_PREFIX = "Guest …";

/** The name saved for a guest who gave only a mobile number: "Guest …3210". */
export function guestRecordName(name: string | null | undefined, phone: string | null | undefined): string {
  const typed = name?.trim();
  if (typed) return typed.slice(0, 150);
  const e164 = normaliseMobile(phone);
  return e164 ? `${PLACEHOLDER_PREFIX}${e164.slice(-4)}` : "Guest";
}

/** A record saved with only a mobile number, whose name staff may fill in later. */
export function isPlaceholderGuestName(name: string | null | undefined): boolean {
  const n = (name ?? "").trim();
  return n === "Guest" || /^Guest …\d{4}$/.test(n);
}

/** What the guest list shows for a saved guest: their name, or the mobile number. */
export function guestLabel(guest: { name?: string | null; phone?: string | null }): string {
  const name = guest.name?.trim();
  if (name && !isPlaceholderGuestName(name)) return name;
  return guest.phone ? formatMobile(guest.phone) : name || "Guest";
}

/**
 * A `postInvoice` failure in words a cashier can act on. `limitPercent` is the
 * role's discount limit (for discount_over_limit).
 */
export function settleErrorMessage(code: string, message: string, opts: { limitPercent?: number | null } = {}): string {
  switch (code) {
    case "totals_mismatch": {
      // postInvoice refuses a dish whose GST rate in the menu differs from the rate
      // it was ordered at, for every role: only putting the rate back helps.
      if (/GST rate/i.test(message)) {
        const dish = /"([^"]+)"/.exec(message)?.[1];
        return `The GST rate of ${dish ? `"${dish}"` : "a dish"} was changed in the menu after it was ordered. Set the old rate back in the menu to take this payment.`;
      }
      return "Prices changed while you were billing. Reload the bill, check it and try again.";
    }
    case "price_override_denied":
      return "A menu price changed after this was ordered. Ask a manager to take this payment.";
    case "discount_over_limit": {
      const limit = Number(opts.limitPercent ?? 0);
      return limit > 0
        ? `This discount is more than your limit of ${formatLimit(limit)}. Lower it or ask a manager to settle this bill.`
        : "Your role cannot give discounts. Remove the discount or ask a manager to settle this bill.";
    }
    case "insufficient_stock":
      return "There is not enough stock of an item on this bill. Update the stock or ask a manager.";
    case "series_missing":
      return "Bill numbers are not set up for this outlet. Ask the owner to add a bill series in Settings.";
    case "number_conflict":
    case "server_error":
      return "Could not save the bill. Try again. The guest will not be charged twice.";
    default:
      return message || "Could not save the bill. Please try again.";
  }
}

function formatLimit(percent: number): string {
  return `${Number(percent.toFixed(2))}%`;
}

/**
 * Whether the person taking the payment may post this bill's discount. Posting
 * checks the discount against the role of whoever settles (not whoever gave it),
 * exactly like this: % of the bill before discount, against the role's limit
 * (0 without the discount permission).
 */
export function discountWithinLimit(
  bill: Pick<OrderBill, "totals"> & Partial<Pick<OrderBill, "couponPaise">>,
  limitPercent: number,
): { ok: boolean; givenPercent: number; limitPercent: number } {
  const limit = Number.isFinite(limitPercent) ? Math.max(limitPercent, 0) : 0;
  // A listed coupon (wave 3) is the shop's own offer, not the cashier's discount.
  const own = Math.max(bill.totals.discountPaise - (bill.couponPaise ?? 0), 0);
  const given = discountPercent(own, bill.totals.subtotalPaise);
  return { ok: own <= 0 || given <= limit, givenPercent: given, limitPercent: limit };
}

/** Why this user cannot take payment for a discounted bill, or null when they can. */
export function discountBlockMessage(bill: Pick<OrderBill, "totals"> & Partial<Pick<OrderBill, "couponPaise">>, limitPercent: number): string | null {
  const check = discountWithinLimit(bill, limitPercent);
  if (check.ok) return null;
  return check.limitPercent > 0
    ? `This bill has a ${formatLimit(check.givenPercent)} discount, more than your limit of ${formatLimit(check.limitPercent)}. Ask a manager to take this payment, or lower the discount.`
    : `This bill has a ${formatLimit(check.givenPercent)} discount and your role cannot give discounts. Ask a manager to take this payment.`;
}

/** Friendly words for the hints the settle RPCs (ensure / link / send_kot) raise. */
const HINT_MESSAGES: Record<string, string> = {
  order_pending: "Accept this order first. It is still waiting for staff.",
  order_closed: "This order is closed. It was cancelled or paid already.",
  bill_empty: "This bill has no items. Pick another bill.",
  bill_paid: "This bill has already been paid.",
  bill_missing: "The bill was not started. Try again.",
  invoice_mismatch: "This invoice does not belong to this bill. Reload and try again.",
  stale: "This order has just changed. Reload and try again.",
  outlet_inactive: "This outlet is switched off.",
};

export function settleHintMessage(hint: string | null | undefined): string | null {
  return hint ? (HINT_MESSAGES[hint] ?? null) : null;
}

/** The message staff send with a paid bill on WhatsApp. */
export function settleShareText(args: { businessName: string; invoiceNumber: string; totalPaise: number; link?: string | null }): string {
  const place = args.businessName.trim();
  const lines = [
    place ? `Thank you for visiting ${place}.` : "Thank you for visiting us.",
    `Bill ${args.invoiceNumber}: ${formatINR(args.totalPaise)}`,
  ];
  if (args.link) lines.push(`See your bill: ${args.link}`);
  return lines.join("\n");
}

/** What the settle action returns for one paid bill. */
export interface SettleResult {
  invoiceId: string;
  invoiceNumber: string;
  publicToken: string;
  totalPaise: number;
  /** Every bill of the order is now paid. */
  settled: boolean;
  /** Bills of the order still to be paid (split bills), lowest first. */
  remainingBills: Array<{ billNo: number; totalPaise: number }>;
  /** This bill had already been posted by an earlier try (nothing new was charged). */
  duplicate: boolean;
  /** Things staff should know (the bill itself is saved). */
  warnings: string[];
  /** New items went to the kitchen with this payment. */
  kot: { id: string; no: number } | null;
  whatsappQueued: boolean;
  emailQueued: boolean;
  /** The guest's mobile on the bill (E.164), for "Share on WhatsApp". */
  customerPhone: string | null;
  /** The tip taken with the bill (recorded apart from the invoice), or null. */
  tip?: { amountPaise: number; mode: string } | null;
}
