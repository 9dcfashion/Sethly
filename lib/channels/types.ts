/**
 * Online channels (Swiggy, Zomato, …), brands and payouts: row types of
 * migration 20261219090000_channels.sql. Money is integer paise.
 */

export interface SalesChannelRow {
  id: string;
  business_id: string;
  name: string;
  /** Section 9(5): the app pays the GST on the food; the restaurant charges none. */
  tax_by_operator: boolean;
  operator_name: string | null;
  operator_gstin: string | null;
  price_markup_percent: number;
  packing_charge_paise: number;
  commission_percent: number;
  is_active: boolean;
  sort_order: number;
  /** food_app: restaurant service, the app pays its GST (9(5)). marketplace: a shop's online store (Amazon, ONDC): the shop charges GST, the app collects TCS. */
  kind: ChannelKind;
  /** TCS u/s 52 the operator keeps from a marketplace payout (0.5 %). */
  tcs_percent: number;
  /** Income-tax TDS u/s 194-O the app keeps (0.1 %; 1 % or more without PAN). */
  tds_percent: number;
  /** The GST on the app's fees can be claimed (ITC). False for a restaurant charging 5 % without ITC. */
  fees_itc: boolean;
}

export const CHANNEL_KINDS = ["food_app", "marketplace"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export interface BrandRow {
  id: string;
  business_id: string;
  name: string;
  color: string;
  is_active: boolean;
  sort_order: number;
}

export interface ChannelPayoutRow {
  id: string;
  business_id: string;
  channel_id: string;
  outlet_id: string | null;
  period_from: string;
  period_to: string;
  paid_on: string | null;
  reference: string | null;
  orders_gross_paise: number;
  commission_paise: number;
  commission_gst_paise: number;
  pg_fee_paise: number;
  pg_fee_gst_paise: number;
  ads_paise: number;
  ads_gst_paise: number;
  tds_paise: number;
  tcs_paise: number;
  refunds_paise: number;
  other_deductions_paise: number;
  compensation_paise: number;
  net_paid_paise: number;
  shipping_paise: number;
  shipping_gst_paise: number;
  penalty_paise: number;
  penalty_gst_paise: number;
  fee_invoice_number: string | null;
  /** The purchase bill the fees were booked as (null: not booked). */
  fee_bill_id: string | null;
  status: "open" | "settled";
  settled_at: string | null;
  note: string | null;
  created_at: string;
}

export interface ChannelPayoutLineRow {
  id: string;
  payout_id: string;
  line_no: number;
  channel_order_ref: string;
  amount_paise: number;
  order_id: string | null;
}

/**
 * One of our orders a payout should cover (channel_orders_for_payout): an order from the
 * Orders screen, a marketplace bill made on the billing screen, or a marketplace order
 * cancelled before it was billed. total_paise is net of credit notes.
 */
export interface PayoutOrder {
  kind?: "order" | "bill" | "cancelled_order";
  order_id: string | null;
  order_no: number | null;
  invoice_id?: string | null;
  invoice_number?: string | null;
  order_date: string;
  outlet_id: string;
  channel_order_ref: string | null;
  /** refunded: the app refunded the customer (credit note, nothing paid out by the shop). */
  status: "settled" | "cancelled" | "refunded";
  total_paise: number;
  billed_paise?: number;
  credited_paise?: number;
  app_refunded_paise?: number;
  /** Value before GST (net of credit notes): what TDS and TCS are worked out on. */
  taxable_paise?: number;
  expected_compensation_paise: number;
  cancel_reason: string | null;
}

/** "Refunded by the app" on a bill (channel_refunds), with its claim against the app or courier. */
export interface ChannelRefundRow {
  id: string;
  channel_id: string;
  invoice_id: string;
  credit_note_id: string;
  condition: "restocked" | "damaged" | "not_returned";
  claim_paise: number;
  claim_status: "none" | "open" | "paid" | "refused";
  claim_paid_paise: number;
  claim_note: string | null;
  created_at: string;
}

export const REFUND_CONDITION_LABELS: Record<ChannelRefundRow["condition"], string> = {
  restocked: "Came back fine: back on the shelf",
  damaged: "Came back damaged: kept out of stock",
  not_returned: "Nothing came back (food, or kept by the customer)",
};

/** The ready-made apps offered when adding a channel. The owner adds the app's GSTIN. */
export const CHANNEL_PRESETS = [
  { name: "Swiggy", markup: 15, packing: 20_00, commission: 22 },
  { name: "Zomato", markup: 15, packing: 20_00, commission: 22 },
  { name: "ONDC", markup: 0, packing: 0, commission: 5 },
] as const;

/** Marketplaces for a shop: the shop charges GST, the operator collects TCS 0.5 % and TDS 0.1 %. */
export const MARKETPLACE_PRESETS = [
  { name: "Amazon", commission: 15 },
  { name: "Flipkart", commission: 15 },
  { name: "ONDC store", commission: 5 },
] as const;

/** How an app order was cancelled: what happened to the food. */
export const CANCEL_FOOD = ["not_made", "wasted", "staff_meal", "sold"] as const;
export type CancelFood = (typeof CANCEL_FOOD)[number];

export const CANCEL_FOOD_LABELS: Record<CancelFood, string> = {
  not_made: "Not cooked yet: tell the kitchen to stop",
  wasted: "Cooked: thrown away",
  staff_meal: "Cooked: given to staff",
  sold: "Cooked: sold at the counter",
};

/** Brand colours offered on the brands screen (any #rrggbb is accepted). */
export const BRAND_COLORS = ["#191D3D", "#C2410C", "#0B7F76", "#7C3AED", "#B91C1C", "#0369A1", "#A16207", "#BE185D"] as const;
