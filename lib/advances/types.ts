/**
 * Pre-orders, table bookings and their advances (supabase/migrations/20261219050100_advances.sql).
 * Row shapes as read from the database (RLS applies) and the plain data the screens use.
 */

export type AdvanceKind = "preorder" | "booking";
export type SupplyKind = "goods" | "service";
export type AdvanceStatus = "pending" | "in_production" | "ready" | "delivered" | "cancelled";
export type Fulfilment = "pickup" | "delivery" | "dine_in";
export type MoneyMode = "cash" | "upi" | "card" | "bank_transfer";
export type VoucherKind = "receipt" | "refund";

export interface AdvanceOrderRow {
  id: string;
  business_id: string;
  outlet_id: string;
  order_no: number;
  kind: AdvanceKind;
  supply_kind: SupplyKind;
  status: AdvanceStatus;
  customer_id: string | null;
  customer_name: string;
  customer_phone: string | null;
  customer_gstin: string | null;
  customer_address: string | null;
  due_at: string;
  ends_at: string | null;
  party_size: number | null;
  fulfilment: Fulfilment;
  delivery_address: string | null;
  note: string | null;
  photo_path: string | null;
  service_gst_rate: number | string;
  estimate_paise: number;
  restaurant_order_id: string | null;
  invoice_id: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  client_uuid: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdvanceItemRow {
  id: string;
  order_id: string;
  line_no: number;
  product_id: string | null;
  description: string;
  hsn_code: string | null;
  quantity: number | string;
  unit_code: string;
  unit_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number | string;
  note: string | null;
  /** Wave 2: where this line goes (a branch's GSTIN, another state). */
  ship_to_customer_id?: string | null;
  ship_to_state?: string | null;
}

export interface VoucherRow {
  id: string;
  business_id: string;
  outlet_id: string;
  order_id: string;
  kind: VoucherKind;
  voucher_number: string;
  financial_year: string;
  voucher_date: string;
  seller_gstin: string | null;
  seller_state_code: string;
  place_of_supply_state: string;
  is_inter_state: boolean;
  supply_kind: SupplyKind;
  customer_name: string | null;
  customer_phone: string | null;
  customer_gstin: string | null;
  customer_address: string | null;
  description: string;
  mode: MoneyMode;
  reference: string | null;
  amount_paise: number;
  gst_rate: number | string;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  against_voucher_id: string | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

export interface AdjustmentRow {
  id: string;
  order_id: string;
  voucher_id: string;
  kind: "invoice" | "kept";
  invoice_id: string | null;
  amount_paise: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  adjusted_on: string;
  reversed_at: string | null;
}

export interface ChangeRow {
  id: string;
  summary: string;
  created_by: string | null;
  created_at: string;
  by_name?: string | null;
}

/** Money on an order, worked out from its vouchers and adjustments. */
export interface AdvanceMoney {
  receivedPaise: number;
  refundedPaise: number;
  /** Used on bills (live adjustments only). */
  usedPaise: number;
  keptPaise: number;
  /** Still available to use or refund. */
  availablePaise: number;
}

/** One row of the pre-orders list or the production list. */
export interface AdvanceListRow {
  id: string;
  order_no: number;
  kind: AdvanceKind;
  status: AdvanceStatus;
  customer_name: string;
  customer_phone: string | null;
  due_at: string;
  ends_at: string | null;
  party_size: number | null;
  fulfilment: Fulfilment;
  estimate_paise: number;
  note: string | null;
  photo_path: string | null;
  items: Array<Pick<AdvanceItemRow, "description" | "quantity" | "unit_code" | "note">>;
  tables: string[];
  money: AdvanceMoney;
}

/** A product or menu item offered in the order form. */
export interface AdvanceProductOption {
  id: string;
  name: string;
  unit_code: string;
  sale_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number;
  hsn_code: string | null;
  is_menu_item: boolean;
  /** Coil / box sizes (D12): the order form bills full packs first, like the POS. */
  packs?: Array<{ unitCode: string; factor: number; pricePaise: number; autoPack: boolean }>;
}

export interface TableOption {
  id: string;
  name: string;
  seats: number;
  area: string | null;
}
