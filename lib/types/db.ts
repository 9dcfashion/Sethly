/**
 * Hand-written row types for the tables the app reads most.
 * Once the Supabase project exists these can be replaced with generated types:
 *   pnpm supabase gen types typescript --project-id <ref> > lib/types/database.ts
 * Money columns are bigint in Postgres; PostgREST returns them as JSON numbers.
 */
import type { DocumentType, GstScheme } from "@/lib/gst/config";

export type PrintFormat = "a4" | "thermal_80" | "thermal_58";

/** What the business sells. Drives onboarding and the default outlet kind only. */
export type BusinessType = "retail" | "restaurant" | "both";
/** An outlet is a shop (POS billing) or a restaurant (orders, KOTs, kitchen). */
export type OutletKind = "shop" | "restaurant";
/** How a restaurant outlet takes orders: at the counter, at tables, or both. */
export type ServiceMode = "counter" | "table" | "both";
/** Guest ordering from the table QR: off, staff accept each order, or straight to the kitchen. */
export type QrOrdering = "off" | "staff_accept" | "auto";
/** The FSSAI food mark of a dish. Null on products that are not food. */
export type FoodType = "veg" | "non_veg" | "egg";
export type SystemRoleKey = "owner" | "manager" | "cashier" | "dispatch" | "captain" | "kitchen";

export interface Profile {
  id: string;
  full_name: string;
  phone: string | null;
  email: string | null;
  /** When the first-run tour was finished or skipped; null = show it. */
  tour_completed_at?: string | null;
}

export interface Business {
  id: string;
  legal_name: string;
  trade_name: string | null;
  gst_scheme: GstScheme;
  gstin: string | null;
  pan: string | null;
  state_code: string;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  pincode: string | null;
  phone: string | null;
  email: string | null;
  logo_path: string | null;
  brand_color: string;
  bank_name: string | null;
  bank_account_name: string | null;
  bank_account_number: string | null;
  ifsc: string | null;
  upi_id: string | null;
  invoice_terms: string | null;
  invoice_footer: string | null;
  /** Line under the shop name on the bill, e.g. "Wholesale Dealer in: Fancy Jewellery". */
  invoice_tagline: string | null;
  /** Title printed under "For {shop}", e.g. "Proprietor". */
  signatory_label: string;
  round_off_enabled: boolean;
  allow_negative_stock: boolean;
  hsn_digits: 4 | 6 | 8;
  default_print_format: PrintFormat;
  cancel_window_days: number | null;
  bos_for_exempt_only: boolean;
  stuck_shipment_days: number;
  notify_email_enabled: boolean;
  notify_whatsapp_enabled: boolean;
  /** Owner WhatsApp (+91…) for the daily sales report and the night report (20261226010000). Optional until that migration has run. */
  report_whatsapp?: string | null;
  onboarding_step: number;
  onboarding_completed_at: string | null;
  business_type: BusinessType;
  /** 14-digit FSSAI licence number. Printed on every bill of a restaurant outlet. */
  fssai_number: string | null;
  /** Days a return is accepted for (20261219030100_exchange.sql). Optional until that migration has run. */
  return_window_days?: number;
  /** Null: on for shops and "both", off for restaurants. */
  return_window_on?: boolean | null;
  created_at: string;
}

export interface Outlet {
  id: string;
  business_id: string;
  name: string;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  pincode: string | null;
  state_code: string;
  gstin: string | null;
  phone: string | null;
  is_active: boolean;
  kind: OutletKind;
  /** This outlet's own FSSAI licence; null means the business number applies. */
  fssai_number: string | null;
  service_mode: ServiceMode;
  /** 0 = no service charge (the default). Applies to dine-in only. */
  service_charge_percent: number;
  kot_print_enabled: boolean;
  /** A kitchen ticket turns "late" after this many minutes. */
  kds_alert_minutes: number;
  /** The public menu lives at /m/{public_slug}. */
  public_slug: string | null;
  menu_public: boolean;
  qr_ordering: QrOrdering;
  /** Takeaway orders from the public menu without a table. */
  online_ordering: boolean;
  google_review_url: string | null;
  /** GST on restaurant service here: null = each dish's own rate, 5, or 18 (specified premises). 20261221010100. */
  restaurant_gst_rate?: number | string | null;
  /** The outlet has rooms: guest folios and "Charge to room" (lib/folio, 20261223030000). */
  has_rooms?: boolean;
  /** Café counter: dishes on billing-screen bills go to the kitchen screen (20261223040000). */
  bill_kot?: boolean;
}

export interface Role {
  id: string;
  business_id: string;
  name: string;
  is_system: boolean;
  system_key: SystemRoleKey | null;
  max_discount_percent: number;
}

export interface GstRate {
  id: string;
  rate: number;
  label: string;
  is_active: boolean;
  sort_order: number;
}

export interface Unit {
  code: string;
  name: string;
  allow_decimal: boolean;
  is_active: boolean;
  sort_order: number;
}

export interface ProductCategory {
  id: string;
  business_id: string;
  name: string;
  parent_id: string | null;
  /** Menu order of the category. Optional because not every loader selects it. */
  sort_order?: number;
}

export interface Product {
  id: string;
  business_id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  category_id: string | null;
  hsn_code: string | null;
  unit_code: string;
  gst_rate: number;
  cess_rate: number;
  sale_price_paise: number;
  /** Sale price with fractions of a paisa (206.27 = ₹2.0627), when it has them. 20261221010100. */
  sale_price_exact_paise?: number | string | null;
  /** Menu price when this shelf item is served at a table (restaurant service). 20261221010100. */
  served_price_paise?: number | null;
  price_includes_tax: boolean;
  mrp_paise: number | null;
  track_inventory: boolean;
  low_stock_threshold: number | null;
  is_active: boolean;
  /** Path in the public `product-images` bucket, or null when there is no photo. */
  image_path: string | null;
  /** Veg / non-veg / egg mark. Null = not food (or not shown). */
  food_type: FoodType | null;
  /** Short menu description, up to 300 characters. */
  description: string | null;
  /** Kitchen station its KOT lines go to. */
  station_id: string | null;
  /** Shown on the order screen and the QR menu. */
  is_menu_item: boolean;
  /** Ask for batch / expiry / MRP when bought (stock operations). Optional: older rows. */
  track_batches?: boolean;
  /** Schedule H medicine: the till asks for the prescription (wave 2 stock). */
  requires_prescription?: boolean;
  /** Set on a size row: the parent dish it belongs to. */
  variant_of: string | null;
  /** The size name ("Regular", "Large"). Set exactly when `variant_of` is set. */
  variant_label: string | null;
  /** A parent dish with sizes. It is a menu card only and is never sold itself. */
  has_variants: boolean;
  menu_sort: number;
  /** Sold out for this IST date (YYYY-MM-DD); clears itself the next day. */
  sold_out_on: string | null;
  // ── Retail extras (20261219100000_retail_extras.sql). Optional: older rows/selects lack them. ──
  /** "apparel": 5 % up to ₹2,500 a piece after discounts, else 18 %. */
  gst_slab?: "apparel" | null;
  /** Weight of the usual container, taken off when weighing. */
  tare_grams?: number | null;
  /** Item code printed by the weighing scale. */
  scale_code?: string | null;
  /** A style (design) with sizes/colours; never billed itself (has_variants is also true). */
  is_style?: boolean;
  variant_size?: string | null;
  variant_colour?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Customer {
  id: string;
  business_id: string;
  name: string;
  phone: string | null;
  email: string | null;
  gstin: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  pincode: string | null;
  state_code: string | null;
  whatsapp_opt_in: boolean;
  whatsapp_opt_in_at: string | null;
  /** Agreed to receive offers (campaigns, rewards) on WhatsApp. Stamped by a trigger. */
  marketing_opt_in: boolean;
  marketing_opt_in_at: string | null;
  /** YYYY-MM-DD */
  birthday: string | null;
  /** YYYY-MM-DD */
  anniversary: string | null;
  notes: string | null;
  created_at: string;
}

export interface Vendor {
  id: string;
  business_id: string;
  name: string;
  gstin: string | null;
  phone: string | null;
  email: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  pincode: string | null;
  state_code: string | null;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  /** Default credit period for new bills (days); null = not set. */
  credit_days?: number | null;
}

export type MovementType =
  | "opening"
  | "purchase"
  | "sale"
  | "sale_return"
  | "adjustment"
  | "sale_cancel"
  | "purchase_cancel"
  // restaurant: recipe ingredients used by a sale (and given back when it is cancelled), wastage, transfers
  | "consumption"
  | "consumption_reversal"
  | "wastage"
  | "transfer_out"
  | "transfer_in"
  // stock operations: production (made here / ingredients used), debit notes to suppliers, staff meals
  | "production"
  | "production_use"
  | "purchase_return"
  | "staff_meal";

export interface StockMovement {
  id: string;
  business_id: string;
  outlet_id: string;
  product_id: string;
  quantity_delta: number;
  movement_type: MovementType;
  source_table: string | null;
  source_id: string | null;
  reason: string | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

export interface PurchaseBill {
  id: string;
  business_id: string;
  outlet_id: string;
  vendor_id: string | null;
  vendor_invoice_number: string | null;
  vendor_invoice_date: string | null;
  financial_year: string | null;
  place_of_supply_state: string | null;
  is_inter_state: boolean;
  status: "draft" | "posted" | "cancelled";
  subtotal_paise: number;
  discount_paise: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  round_off_paise: number;
  total_paise: number;
  amount_paid_paise: number;
  payment_status: "unpaid" | "partial" | "paid";
  attachment_paths: string[];
  notes: string | null;
  posted_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  created_at: string;
  /** When the supplier must be paid (bill date + credit days). */
  due_date?: string | null;
  /** Posted debit notes against this bill (returns + shortage claims). Still to pay = total − paid − returned. */
  returned_paise?: number;
}

export interface PurchaseBillItem {
  id: string;
  purchase_bill_id: string;
  line_no: number;
  product_id: string | null;
  description: string;
  hsn_code: string | null;
  quantity: number;
  unit_code: string;
  rate_paise: number;
  price_includes_tax: boolean;
  discount_paise: number;
  taxable_paise: number;
  gst_rate: number;
  cess_rate: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  total_paise: number;
  /** Scheme goods at zero cost ("10 + 1 free"): into stock, not on the amount. */
  free_quantity?: number | string;
  /** Billed but not received: claimed back on a shortage debit note. */
  short_quantity?: number | string;
  /** GST input tax credit can be claimed on this line. False: blocked credit, reversed in GSTR-3B 4(B)(1). */
  itc_eligible?: boolean;
  batch_no?: string | null;
  expiry_date?: string | null;
  mrp_paise?: number | null;
  /** Buy by the box: pieces of the product's own unit in one line unit (null = 1). */
  unit_factor?: number | string | null;
}

export interface PurchasePayment {
  id: string;
  purchase_bill_id: string;
  amount_paise: number;
  mode: "cash" | "upi" | "card" | "bank_transfer" | "cheque";
  paid_on: string;
  reference: string | null;
  created_at: string;
}

export interface PosDevice {
  id: string;
  business_id: string;
  outlet_id: string;
  name: string;
  last_seen_at: string | null;
  is_active: boolean;
  created_at: string;
}

export interface InvoiceSeries {
  id: string;
  business_id: string;
  outlet_id: string;
  pos_device_id: string | null;
  document_type: "invoice" | "credit_note";
  prefix: string;
  /** Custom format such as "B/1312/{N:2}"; null = {PREFIX}/{FY}/{N:5}. */
  number_format: string | null;
  financial_year: string;
  next_number: number;
  is_active: boolean;
}

/** advance: an advance taken earlier on a receipt voucher (pre-orders, bookings), used on this bill.
 * store_credit: a credit note (return/exchange) spent on this bill.
 * channel: an order from an app or a marketplace, paid by its payout later (lib/channels). */
export type PaymentMode = "cash" | "upi" | "card" | "bank_transfer" | "credit" | "advance" | "store_credit" | TradePaymentMode | "channel";
/**
 * Specialist trades (lib/trade): an old item taken in exchange, the part a finance company pays,
 * an offer funded by a bank, a gift voucher. None of them lowers the taxable value of the bill.
 */
export type TradePaymentMode = "exchange" | "finance" | "bank_offer" | "voucher";
export type InvoiceSource = "pos_online" | "pos_offline" | "back_office";

export interface SalesInvoice {
  id: string;
  business_id: string;
  outlet_id: string;
  series_id: string;
  pos_device_id: string | null;
  invoice_number: string;
  financial_year: string;
  document_type: DocumentType;
  invoice_date: string;
  seller_gstin: string | null;
  seller_state_code: string;
  customer_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  customer_gstin: string | null;
  customer_address: string | null;
  customer_pincode: string | null;
  customer_state_code: string | null;
  supply_type: "b2b" | "b2c";
  place_of_supply_state: string;
  pos_override_reason: string | null;
  is_inter_state: boolean;
  reverse_charge: boolean;
  // Online channel and section 9(5) (migration 20261219090000, lib/channels/gst.ts).
  sales_channel_id?: string | null;
  channel_name?: string | null;
  channel_order_ref?: string | null;
  tax_by_operator?: boolean;
  operator_gstin?: string | null;
  operator_name?: string | null;
  brand_id?: string | null;
  subtotal_paise: number;
  discount_paise: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  round_off_paise: number;
  total_paise: number;
  amount_due_paise: number;
  amount_in_words: string;
  notes: string | null;
  status: "posted" | "cancelled";
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  public_token: string;
  public_token_revoked_at: string | null;
  client_uuid: string;
  source: InvoiceSource;
  created_by: string | null;
  created_at: string;
}

export interface SalesInvoiceItem {
  id: string;
  invoice_id: string;
  line_no: number;
  product_id: string | null;
  description: string;
  hsn_code: string | null;
  quantity: number;
  unit_code: string;
  unit_price_paise: number;
  price_includes_tax: boolean;
  discount_paise: number;
  taxable_paise: number;
  gst_rate: number;
  cess_rate: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  total_paise: number;
  /** Printed MRP per unit when the bill was made (null: no MRP). Optional: older loaders do not select it. */
  mrp_paise?: number | null;
  /** Unit price with fractions of a paisa (206.27 = ₹2.0627), when it had them. 20261221010100. */
  unit_price_exact_paise?: number | string | null;
}

export interface SalesPayment {
  id: string;
  invoice_id: string;
  mode: PaymentMode;
  amount_paise: number;
  reference: string | null;
  is_collection: boolean;
  received_on: string;
  created_at: string;
}

export interface CreditNote {
  id: string;
  business_id: string;
  outlet_id: string;
  invoice_id: string;
  credit_note_number: string;
  financial_year: string;
  credit_note_date: string;
  seller_gstin: string | null;
  reason: string;
  restock: boolean;
  is_inter_state: boolean;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  round_off_paise: number;
  total_paise: number;
  adjusted_against_due_paise: number;
  refund_paise: number;
  refund_mode: string | null;
  created_by: string | null;
  created_at: string;
}

export interface CreditNoteItem {
  id: string;
  credit_note_id: string;
  invoice_item_id: string;
  line_no: number;
  product_id: string | null;
  description: string;
  hsn_code: string | null;
  quantity: number;
  unit_code: string;
  unit_price_paise: number;
  taxable_paise: number;
  gst_rate: number;
  cess_rate: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  total_paise: number;
}

export interface SalesInvoicePhoto {
  id: string;
  business_id: string;
  invoice_id: string;
  storage_path: string;
  created_by: string | null;
  created_at: string;
}

export interface NotificationJob {
  id: string;
  business_id: string;
  channel: "email" | "whatsapp";
  template: string;
  recipient: string;
  payload: Record<string, unknown>;
  related_table: string | null;
  related_id: string | null;
  status: "queued" | "sending" | "sent" | "failed";
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  provider_message_id: string | null;
  sent_at: string | null;
  /** Unique per business when set, so the same message is never queued twice. */
  dedupe_key: string | null;
  created_at: string;
}

export interface CourierPartner {
  id: string;
  business_id: string;
  name: string;
  tracking_url_template: string | null;
  is_active: boolean;
}

export type ShipmentStatus = "booked" | "picked_up" | "in_transit" | "delivered" | "rto" | "cancelled";

export interface Shipment {
  id: string;
  business_id: string;
  outlet_id: string;
  invoice_id: string | null;
  customer_id: string | null;
  recipient_name: string;
  recipient_phone: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  pincode: string | null;
  state_code: string | null;
  courier_partner_id: string | null;
  tracking_number: string | null;
  shipped_on: string;
  package_count: number;
  weight_grams: number | null;
  declared_value_paise: number | null;
  receipt_photo_paths: string[];
  status: ShipmentStatus;
  last_status_note: string | null;
  status_changed_at: string;
  notes: string | null;
  created_by: string | null;
  created_at: string;
}

export interface ShipmentEvent {
  id: string;
  shipment_id: string;
  status: ShipmentStatus;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

export interface AuditLogEntry {
  id: string;
  business_id: string;
  actor_id: string | null;
  action: string;
  entity: string;
  entity_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  created_at: string;
}

// ── Restaurant (wave 2) ─────────────────────────────────────────────────────
// Rows as the tables hold them. The screens mostly read these through RPCs with
// their own result types (lib/day-close, lib/feedback, lib/campaigns, lib/loyalty,
// lib/recipes, lib/transfers); these are for direct table reads.

/** One closed day of one outlet (close_day). Never changed afterwards. */
export interface DayClose {
  id: string;
  business_id: string;
  outlet_id: string;
  /** YYYY-MM-DD, Indian calendar day. */
  close_date: string;
  /** Cash that should be in the drawer; can be below zero after cash refunds. */
  expected_cash_paise: number;
  counted_cash_paise: number;
  /** Counted − expected: below zero = short, above zero = over. */
  difference_paise: number;
  /** day_close_build_summary() at the moment of closing. */
  summary: Record<string, unknown>;
  note: string | null;
  closed_by: string | null;
  created_at: string;
}

/** A guest's star rating of one bill. */
export interface GuestFeedback {
  id: string;
  business_id: string;
  outlet_id: string;
  invoice_id: string;
  customer_id: string | null;
  /** 1–5. May be changed from the bill link for 24 hours. */
  rating: number;
  /** The first answer, never changed. */
  first_rating: number;
  comment: string | null;
  created_at: string;
  updated_at: string;
}

export type CampaignSegment = "all" | "slipping_away" | "new_this_month" | "regulars" | "big_spenders" | "birthdays_this_week";

/** A WhatsApp offer sent to a group of guests. */
export interface Campaign {
  id: string;
  business_id: string;
  /** Null: guests of every outlet the sender could open. */
  outlet_id: string | null;
  name: string;
  segment: CampaignSegment;
  /** As typed; {name} becomes each guest's first name. */
  message: string;
  channel: "whatsapp" | "whatsapp_email";
  status: "queued" | "sent" | "cancelled";
  recipients_count: number;
  skipped_count: number;
  client_uuid: string;
  created_by: string | null;
  created_at: string;
  queued_at: string;
  sent_at: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
}

/** One guest an offer went to. The opt-out token is never readable by signed-in users, so it is not here. */
export interface CampaignRecipient {
  id: string;
  campaign_id: string;
  business_id: string;
  customer_id: string;
  phone: string;
  job_id: string | null;
  email_job_id: string | null;
  unsubscribed_at: string | null;
  created_at: string;
}

/** The business's points programme (one row per business). */
export interface LoyaltyProgram {
  business_id: string;
  enabled: boolean;
  /** Points earned per ₹100 billed. */
  points_per_100: number;
  expiry_months: number;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

/** A free dish (or size) guests can take for points. */
export interface LoyaltyReward {
  id: string;
  business_id: string;
  name: string;
  points: number;
  product_id: string;
  is_active: boolean;
  sort_order: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type LoyaltyLedgerKind = "earn" | "redeem" | "refund" | "reverse" | "adjust" | "expire";

/** One change to a guest's points. Never edited; a mistake is fixed with an "adjust" row. */
export interface LoyaltyLedgerEntry {
  id: string;
  business_id: string;
  customer_id: string;
  /** Points added (above zero) or taken (below zero). */
  delta: number;
  kind: LoyaltyLedgerKind;
  invoice_id: string | null;
  order_id: string | null;
  order_item_id: string | null;
  reward_id: string | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

/** One ingredient of a dish, for ONE portion. */
export interface RecipeItem {
  id: string;
  business_id: string;
  /** The dish, a size of it, or a dish with sizes ("same for every size"). */
  product_id: string;
  /** A stock item. */
  ingredient_id: string;
  /** In unit_code: the ingredient's own unit, or GMS / MLT for one counted in KGS / LTR. */
  quantity: number;
  unit_code: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** Stock moved from one outlet to another. Posted at once; cancelling puts the stock back. */
export interface StockTransfer {
  id: string;
  business_id: string;
  /** Counts from 1 per business. */
  transfer_no: number;
  from_outlet_id: string;
  to_outlet_id: string;
  /** Copied when posted: staff of one outlet cannot read the other outlet's row. */
  from_outlet_name: string;
  to_outlet_name: string;
  status: "posted" | "cancelled";
  note: string | null;
  client_uuid: string;
  created_by: string | null;
  created_at: string;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  updated_at: string;
}

export interface StockTransferItem {
  id: string;
  transfer_id: string;
  business_id: string;
  line_no: number;
  product_id: string;
  /** Copied when posted. */
  product_name: string;
  quantity: number;
  unit_code: string;
  created_at: string;
}
