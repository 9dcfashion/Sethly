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
}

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

/** One of our orders a payout should cover (channel_orders_for_payout). */
export interface PayoutOrder {
  order_id: string;
  order_no: number;
  order_date: string;
  outlet_id: string;
  channel_order_ref: string | null;
  status: "settled" | "cancelled";
  total_paise: number;
  expected_compensation_paise: number;
  cancel_reason: string | null;
}

/** The ready-made apps offered when adding a channel. The owner adds the app's GSTIN. */
export const CHANNEL_PRESETS = [
  { name: "Swiggy", markup: 15, packing: 20_00, commission: 22 },
  { name: "Zomato", markup: 15, packing: 20_00, commission: 22 },
  { name: "ONDC", markup: 0, packing: 0, commission: 5 },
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
