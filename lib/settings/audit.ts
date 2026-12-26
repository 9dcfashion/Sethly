import { formatINR } from "@/lib/money";

/** Action groups are the part of the action before the dot ("member.deactivated" → "member"). */
export const AUDIT_GROUPS = [
  { value: "member", label: "Staff" },
  { value: "role", label: "Roles and permissions" },
  { value: "sale", label: "Sales" },
  { value: "order", label: "Restaurant orders" },
  { value: "day", label: "Day close" },
  { value: "purchase", label: "Purchases" },
  { value: "stock", label: "Stock, transfers and wastage" },
  { value: "menu", label: "Menu and recipes" },
  { value: "campaign", label: "WhatsApp offers" },
  { value: "customer", label: "Customers" },
  { value: "loyalty", label: "Rewards" },
  { value: "offer", label: "Offers" },
  { value: "product", label: "Products" },
  { value: "series", label: "Invoice series" },
  { value: "device", label: "POS devices" },
  { value: "business", label: "Business" },
  { value: "gst", label: "GST returns" },
  { value: "channel", label: "Online orders and payouts" },
  { value: "khata", label: "Khata" },
  { value: "advance", label: "Pre-orders and advances" },
  { value: "approval", label: "Manager approvals" },
  { value: "shift", label: "Cash shifts" },
  { value: "cash", label: "Cash drawer" },
  { value: "payment", label: "Payment fixes" },
  { value: "settings", label: "Settings" },
  { value: "serial", label: "Serial / IMEI numbers" },
  { value: "partner_due", label: "Finance and bank dues" },
  { value: "voucher", label: "Gift vouchers" },
  { value: "metal_rate", label: "Gold and silver rates" },
  { value: "folio", label: "Rooms and guest folios" },
] as const;

export const STAFF_AUDIT_GROUPS = ["member", "role"] as const;

export function isAuditGroup(value: string): boolean {
  return AUDIT_GROUPS.some((g) => g.value === value);
}

/** Every action written by write_audit() in the migrations (audit.test.ts checks that none is missing). */
export const ACTION_LABELS: Readonly<Record<string, string>> = {
  "business.created": "Business created",
  "member.joined": "Staff member joined",
  "member.deactivated": "Staff member deactivated",
  "member.reactivated": "Staff member reactivated",
  "member.role_changed": "Role changed",
  "member.outlet_access_changed": "Outlet access changed",
  "role.permission_granted": "Permission granted",
  "role.permission_revoked": "Permission removed",
  "device.registered": "POS device registered",
  "series.gap": "Gap in device bill numbers",
  "sale.cancelled": "Bill cancelled",
  "sale.due_written_off": "Money due on a bill written off",
  "sale.credit_note": "Credit note issued",
  "sale.exchange": "Exchange: items back, new bill",
  "sale.return": "Return taken",
  "sale.return_override": "Return accepted after the return window",
  "sale.no_return_override": "Item that cannot be returned taken back",
  "sale.cash_refund_approved": "Cash refund above the limit approved",
  "sale.refund_failed": "Refund failed, paid another way",
  "sale.price_override": "Selling price changed on a bill",
  "sale.place_of_supply_override": "Place of supply changed on a bill",
  "sale.offline_discount_over_limit": "Offline bill: discount above the role limit",
  "sale.offline_price_mismatch": "Offline bill: price differs from the catalogue",
  "sale.photo_removed": "Photo removed from a bill",
  "sale.public_link_revoked": "Bill link turned off",
  "sale.public_link_restored": "Bill link turned back on",
  "sale.transport_saved": "Ship-to / e-way bill details saved on a bill",
  "order.item_voided": "Item cancelled after the KOT",
  "order.item_comped": "Free dish given or taken back",
  // Café (20261221050000_cafe_wave2.sql)
  "order.dish_wasted": "Cooked dish cancelled: logged as wastage",
  "order.waiter_changed": "Table handed to another waiter",
  "order.kitchen_cannot_make": "Kitchen could not make a dish",
  "order.shelf_served": "Shelf item switched between table and take-away",
  "order.offline_kot_synced": "Offline KOT sent from a tablet",
  "order.bill_kot": "KOT sent from the billing screen",
  "order.bill_kot_failed": "KOT from the billing screen not made",
  "settings.shelf_served_default": "Shelf items at a table: default changed",
  "settings.outlet_rooms": "Rooms at an outlet turned on / off",
  "folio.check_in": "Guest checked in",
  "folio.updated": "Stay changed (room, price or guest)",
  "folio.cancelled": "Stay cancelled (opened by mistake)",
  "folio.check_out": "Guest checked out",
  "folio.payment": "Payment taken for a stay",
  "settings.bill_kot": "Bills to the kitchen screen: switched",
  "product.served_prices": "Table prices of shelf items changed",
  "order.cancelled": "Order cancelled",
  "order.merged": "Orders merged",
  "order.rejected": "Guest order rejected",
  "order.channel_opened": "App order entered (Swiggy, Zomato…)",
  "order.channel_changed": "Order moved to another app",
  "order.channel_cancelled": "App order cancelled after it came in",
  "order.refused_at_door": "Delivery refused at the door",
  "day.rider_handover": "Rider handed over the money",
  "menu.delivery_charge": "Delivery charge changed",
  "channel.payout_saved": "App payout recorded",
  "channel.payout_settled": "App payout marked settled",
  "channel.payout_reopened": "App payout opened again",
  "channel.payout_deleted": "App payout taken off",
  "channel.order_cancelled": "Marketplace order cancelled before billing",
  "channel.refunded_by_app": "Bill refunded by the app (credit note, nothing paid out)",
  "channel.claim_closed": "Claim against an app or courier updated",
  "day.closed": "Day closed",
  "purchase.posted": "Purchase bill posted",
  "purchase.cancelled": "Purchase bill cancelled",
  "stock.adjusted": "Stock adjusted",
  "stock.transfer_posted": "Stock moved between outlets",
  "stock.transfer_cancelled": "Stock transfer cancelled",
  "stock.wastage": "Wastage logged",
  "stock.counted": "Stock counted",
  "stock.production_posted": "Production entered",
  "stock.production_cancelled": "Production cancelled",
  "purchase.shortage_claimed": "Short supply claimed",
  "purchase.returned": "Goods returned to supplier",
  "purchase.return_cancelled": "Debit note cancelled",
  "purchase.return_matched": "Supplier credit note noted",
  "purchase.supplier_paid": "Supplier paid",
  "purchase.supplier_payment_removed": "Supplier payment removed",
  // Wave 2 stock: rate-difference credit, courier in the cost, batches, transfers, kept items, bins, staff meals.
  "purchase.rate_credit": "Supplier rate-difference credit noted",
  "purchase.landed_cost_added": "Courier / freight added to the cost",
  "purchase.landed_cost_removed": "Courier / freight taken out of the cost",
  "purchase.return_rounded": "Supplier's credit note amount noted",
  "stock.batch_price_set": "Batch MRP revised",
  "sale.expired_batch_approved": "Expired batch sold with a manager's PIN",
  "sale.expired_batch_offline": "Expired batch sold offline",
  "sale.batch_ignored": "Batch on a bill line ignored",
  "stock.batch_written_off": "Batch written off",
  "stock.transfer_dispatched": "Stock sent to another outlet",
  "stock.transfer_received": "Stock received from another outlet",
  "stock.reservation_handed_over": "Kept item handed over",
  "stock.reservation_released": "Kept item released",
  "stock.bin_cleared": "Damaged / expired bin cleared",
  "stock.staff_meal": "Staff meal logged",
  "settings.stock_changed": "Stock settings changed",
  "menu.recipe_saved": "Recipe saved",
  "campaign.sent": "WhatsApp offer sent",
  "campaign.cancelled": "WhatsApp offer stopped",
  "customer.marketing_opt_out": "Guest stopped offers by link",
  "loyalty.programme_saved": "Rewards settings changed",
  "loyalty.reward_added": "Reward added",
  "loyalty.reward_changed": "Reward changed",
  "loyalty.reward_removed": "Reward removed",
  "loyalty.redeemed": "Reward given on an order",
  "loyalty.points_adjusted": "Guest points adjusted",
  "gst.period_locked": "GST month locked",
  "gst.period_unlocked": "GST month unlocked",
  "gst.settings_changed": "E-invoice setting changed",
  "gst.outlet_food_rate": "GST on food at an outlet changed",
  "gst.composition_opening": "Sales before Sethly entered (composition limit)",
  "gst.scheme_switched": "Switched from composition to regular GST",
  // Khata
  "khata.payment_received": "Khata payment received",
  "khata.opening_balance": "Khata opening balance set",
  "khata.adjustment": "Khata corrected",
  "khata.credit_limit": "Khata credit limit changed",
  "khata.block_over_limit": "Bills over the khata limit refused / allowed",
  "khata.link_turned_off": "Khata statement link turned off",
  "khata.bill_cancelled_money_returned": "Bill cancelled: its khata payment went back to the account",
  "khata.over_limit_allowed": "Khata limit crossed: allowed by",
  // Corrections: change buyer, credit by amount, GST amendments, IRN
  "sale.reissued": "Buyer changed: bill made again",
  "sale.credit_note_value": "Credit note for an amount (price drop)",
  "sale.commercial_credit_note": "Discount note outside GST",
  "sale.irn_saved": "E-invoice IRN added",
  "sale.irn_cancelled": "E-invoice IRN cancelled",
  "gst.amendment_recorded": "GST correction of a filed bill",
  "gst.amendment_withdrawn": "GST correction withdrawn",
  "khata.cheque_received": "Cheque received (not cleared yet)",
  "khata.cheque_cleared": "Cheque cleared",
  "khata.cheque_bounced": "Cheque returned unpaid",
  "khata.unmatched_received": "Payment with no name received",
  "khata.unmatched_matched": "Payment with no name matched to a customer",
  "khata.unmatched_closed": "Payment with no name closed (not ours)",
  "khata.group_saved": "Customer group saved",
  "khata.group_deleted": "Customer group removed",
  "khata.group_advance_used": "Group advance used on the group's bills",
  "khata.dispute_opened": "Khata amount marked disputed",
  "khata.dispute_resolved": "Khata dispute closed",
  "khata.bill_moved": "Bill moved to another customer",
  "khata.over_limit": "Khata bill over the credit limit",
  // Table bills
  "order.split": "Bill split",
  "order.bill_discount": "Discount on one split bill",
  "sale.tip_recorded": "Tip recorded",
  // Pre-orders, bookings and advances
  "advance.order_created": "Pre-order or booking taken",
  "advance.order_changed": "Pre-order or booking changed",
  "advance.received": "Advance received",
  "advance.refunded": "Advance given back",
  "advance.order_cancelled": "Pre-order or booking cancelled",
  "advance.booking_seated": "Booking seated",
  "advance.refund_failed": "Advance refund failed",
  "advance.refunded_after_failure": "Advance given back another way after a failed refund",
  "advance.cancellation_charge": "Cancellation charge kept from an advance",
  "advance.order_rest_closed": "Rest of an order closed",
  "advance.order_credit_allowed": "More khata credit allowed for one order",
  // Manager approvals, reprints
  "approval.pin_set": "Approval PIN set",
  "approval.pin_locked": "Approval PIN locked after wrong tries",
  "approval.pin_wrong": "Wrong approval PIN",
  "approval.granted": "Manager approved",
  "sale.reprinted": "Bill reprinted",
  // Cash drawer
  "shift.opened": "Shift opened",
  "shift.closed": "Shift closed",
  "cash.paid_out": "Cash paid out",
  "cash.pickup": "Cash taken out",
  "cash.cash_in": "Cash put in",
  "cash.voided": "Cash entry taken back",
  "payment.mode_corrected": "Payment mode fixed",
  // Wave 2 controls: phone approvals, refused attempts, payment tries, night business day
  "approval.requested": "Approval asked on the owner's phone",
  "approval.denied": "Approval refused",
  "approval.event_reviewed": "Alert or refused attempt ticked off",
  "cash.rider_float": "Float given to a rider",
  "payment.late_success": "Payment came in late",
  "payment.attempt_updated": "UPI / card try updated",
  "settings.day_end_set": "Business day end time changed",
  // Daily sales report (20261226010000)
  "settings.report_whatsapp_changed": "WhatsApp number for reports changed",
  "offer.added": "Offer added",
  "offer.changed": "Offer changed",
  "offer.removed": "Offer deleted",
  // Wave 3: coupon codes (lib/coupons)
  "offer.coupon_added": "Coupon code added",
  "offer.coupon_changed": "Coupon code changed",
  "product.pack_size_added": "Box or pack size added",
  "product.pack_size_changed": "Box or pack size changed",
  "product.pack_size_removed": "Box or pack size removed",
  "business.shop_extras_saved": "Shop extras settings changed",
  // Specialist trades (lib/trade)
  "settings.trade_tools": "Tools for your trade changed",
  "serial.received": "Serial numbers received",
  "serial.added_to_bill": "Serial number added to a bill",
  "serial.replaced": "Faulty piece swapped",
  "sale.trade_payments": "Old item, finance or bank offer on a bill",
  "partner_due.received": "Finance or bank due received",
  "voucher.sold": "Gift vouchers sold",
  "voucher.cancelled": "Gift voucher cancelled",
  "product.kit_saved": "Kit or hamper items saved",
  "metal_rate.set": "Gold or silver rate set",
};

export const ENTITY_LABELS: Readonly<Record<string, string>> = {
  businesses: "Business",
  business_members: "Staff member",
  roles: "Role",
  pos_devices: "POS device",
  invoice_series: "Invoice series",
  sales_invoices: "Bill",
  credit_notes: "Credit note",
  exchanges: "Return or exchange",
  purchase_bills: "Purchase bill",
  stock_movements: "Stock",
  stock_levels: "Stock",
  products: "Product",
  customers: "Customer",
  orders: "Order",
  order_items: "Order item",
  kots: "KOT",
  dining_tables: "Table",
  kitchen_stations: "Kitchen station",
  day_closes: "Day close",
  stock_transfers: "Stock transfer",
  stock_counts: "Stock count",
  production_entries: "Production",
  purchase_landed_costs: "Courier / freight in the cost",
  stock_batches: "Batch",
  stock_reservations: "Kept item",
  stock_settings: "Stock settings",
  staff_meals: "Staff meal",
  purchase_returns: "Debit note",
  supplier_payments: "Supplier payment",
  campaigns: "WhatsApp offer",
  loyalty_programs: "Rewards settings",
  loyalty_rewards: "Reward",
  gst_period_locks: "GST month",
  business_gst_settings: "GST settings",
  outlets: "Outlet",
  folios: "Guest folio (room stay)",
  channel_payouts: "App payout",
  channel_cancelled_orders: "Cancelled marketplace order",
  channel_refunds: "App refund",
  rider_handovers: "Rider hand-over",
  customer_receipts: "Khata receipt",
  khata_entries: "Khata entry",
  advance_orders: "Pre-order or booking",
  advance_vouchers: "Advance voucher",
  advance_refund_attempts: "Advance refund attempt",
  unmatched_receipts: "Payment with no name",
  customer_groups: "Customer group",
  khata_disputes: "Khata dispute",
  manager_approvals: "Manager approval",
  cash_shifts: "Cash shift",
  cash_movements: "Cash entry",
  approval_requests: "Approval request",
  control_events: "Alert or refused attempt",
  payment_attempts: "UPI / card try",
  serial_replacements: "Piece swap",
  partner_dues: "Finance or bank due",
  gift_voucher_sales: "Gift voucher sale",
  gift_vouchers: "Gift voucher",
  metal_rates: "Gold or silver rate",
  offers: "Offer",
  coupons: "Coupon code",
  product_units: "Box or pack size",
  retail_settings: "Shop extras settings",
  gst_amendments: "GST correction",
  commercial_credit_notes: "Discount note",
};

function humanise(text: string): string {
  const words = text.replace(/[._]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
}

export function auditActionLabel(action: string): string {
  return ACTION_LABELS[action] ?? humanise(action);
}

export function auditEntityLabel(entity: string): string {
  return ENTITY_LABELS[entity] ?? humanise(entity);
}

type Json = Record<string, unknown> | null | undefined;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Never shown, whatever a future audit entry puts in its payload. */
const HIDDEN_KEYS = /token|secret|key_hash|password|account_number/i;

/** Every id in the before/after payloads, so the page can look up names for them in one go. */
export function collectAuditIds(entries: Array<{ before: Json; after: Json }>): string[] {
  const ids = new Set<string>();
  for (const entry of entries) {
    for (const payload of [entry.before, entry.after]) {
      for (const [key, value] of Object.entries(payload ?? {})) {
        if (key.endsWith("_id") && typeof value === "string" && UUID.test(value)) ids.add(value);
      }
    }
  }
  return [...ids];
}

function keyLabel(key: string): string {
  return humanise(key.replace(/_paise$/, "").replace(/_id$/, ""));
}

function formatValue(key: string, value: unknown, names: Readonly<Record<string, string>>): string {
  if (value === null || value === undefined || value === "") return "none";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return key.endsWith("_paise") ? formatINR(value) : String(value);
  if (typeof value === "string") {
    if (UUID.test(value)) return names[value] ?? "…" + value.slice(-6);
    return value.length > 60 ? `${value.slice(0, 57)}…` : value;
  }
  const json = JSON.stringify(value);
  return json.length > 60 ? `${json.slice(0, 57)}…` : json;
}

/**
 * A compact, readable "before → after" line for one audit entry.
 * `names` maps ids (roles, people, outlets) to display names.
 */
export function summariseChange(before: Json, after: Json, names: Readonly<Record<string, string>> = {}, maxParts = 5): string {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].filter((k) => !HIDDEN_KEYS.test(k));
  const parts: string[] = [];
  for (const key of keys) {
    const hasBefore = before != null && key in before;
    const hasAfter = after != null && key in after;
    const b = hasBefore ? formatValue(key, before![key], names) : null;
    const a = hasAfter ? formatValue(key, after![key], names) : null;
    if (hasBefore && hasAfter) {
      if (b !== a) parts.push(`${keyLabel(key)}: ${b} → ${a}`);
    } else if (hasAfter) {
      parts.push(`${keyLabel(key)}: ${a}`);
    } else {
      parts.push(`${keyLabel(key)}: was ${b}`);
    }
  }
  if (parts.length > maxParts) return `${parts.slice(0, maxParts).join(" · ")} · +${parts.length - maxParts} more`;
  return parts.join(" · ");
}
