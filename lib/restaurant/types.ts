/**
 * Row and view types for the restaurant module (orders, KOTs, tables, menu).
 * Row types mirror the columns of migration 20261208000100_restaurant_core.sql
 * exactly (docs/RESTAURANTS.md §2.1). Money is integer paise; PostgREST returns
 * numeric columns (quantity, rates, percentages) as JSON numbers, and the
 * loaders in ./queries.ts normalise them with Number().
 */

// ── Enumerations ─────────────────────────────────────────────────────────────

export const ORDER_STATUSES = ["pending", "open", "billed", "settled", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Orders that still occupy a table (the partial unique index uses the same list). */
export const ACTIVE_ORDER_STATUSES = ["pending", "open", "billed"] as const satisfies readonly OrderStatus[];

export const ITEM_STATUSES = ["pending", "new", "sent", "preparing", "ready", "served", "void"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

/** Item states the kitchen screen shows (sent to the kitchen, not yet served). */
export const KITCHEN_ITEM_STATUSES = ["sent", "preparing", "ready"] as const satisfies readonly ItemStatus[];

/** Target states `set_item_status` accepts. */
export const SETTABLE_ITEM_STATUSES = ["preparing", "ready", "served"] as const satisfies readonly ItemStatus[];
export type SettableItemStatus = (typeof SETTABLE_ITEM_STATUSES)[number];

export const ORDER_TYPES = ["dine_in", "takeaway", "delivery"] as const;
export type OrderType = (typeof ORDER_TYPES)[number];

export const ORDER_CHANNELS = ["counter", "captain", "qr", "online", "phone"] as const;
export type OrderChannel = (typeof ORDER_CHANNELS)[number];

/** Channels staff can open an order from (`qr` and `online` come from the public pages). */
export const STAFF_ORDER_CHANNELS = ["counter", "captain", "phone"] as const satisfies readonly OrderChannel[];
export type StaffOrderChannel = (typeof STAFF_ORDER_CHANNELS)[number];

export const FOOD_TYPES = ["veg", "non_veg", "egg"] as const;
export type FoodType = (typeof FOOD_TYPES)[number];

export type OutletKind = "shop" | "restaurant";
export type ServiceMode = "counter" | "table" | "both";
export type QrOrdering = "off" | "staff_accept" | "auto";

/** Highest split-bill number (`order_items.bill_no` / `order_bills.bill_no` are 1..20). */
export const MAX_BILL_NO = 20;

// ── Value objects stored as jsonb ────────────────────────────────────────────

/** One chosen add-on, snapshotted on the order item when it is added. */
export interface ItemModifier {
  modifier_id: string;
  group_id: string;
  name: string;
  price_paise: number;
}

/** `orders.discount`: null, a fixed amount, or a percentage of the food value. */
export type OrderDiscount = { kind: "amount"; paise: number } | { kind: "percent"; percent: number };

// ── Rows ─────────────────────────────────────────────────────────────────────

export interface OrderRow {
  id: string;
  business_id: string;
  outlet_id: string;
  /** IST calendar date the order was opened (YYYY-MM-DD). */
  order_date: string;
  /** Daily number per outlet; also the pickup token. */
  order_no: number;
  order_type: OrderType;
  channel: OrderChannel;
  status: OrderStatus;
  table_id: string | null;
  guests: number | null;
  customer_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: string | null;
  note: string | null;
  discount: OrderDiscount | null;
  service_charge_percent: number;
  captain_id: string | null;
  ready_at: string | null;
  handed_over_at: string | null;
  billed_at: string | null;
  settled_at: string | null;
  /** The guest tapped "I have paid by UPI" on the QR page. */
  payment_claimed_at: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  public_token: string;
  client_uuid: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  // Online orders and own delivery (migrations 20261219090000 / 090100, lib/channels).
  /** The app it came in on (Swiggy, Zomato…); null = the restaurant's own order. */
  sales_channel_id?: string | null;
  /** The app's order number, printed on the KOT. */
  channel_order_ref?: string | null;
  /** Section 9(5): the app pays the GST on the food of this order. */
  tax_by_operator?: boolean;
  /** Cloud kitchen: the brand the order came in on. */
  brand_id?: string | null;
  packing_charge_paise?: number;
  delivery_charge_paise?: number;
  expected_compensation_paise?: number | null;
  written_off_paise?: number | null;
  rider_id?: string | null;
  /** How the money comes in for a delivery: cash, rider_upi, upi, card, prepaid. */
  collect_mode?: string | null;
  /** The note the guest pays with (the rider carries the change). */
  pay_with_paise?: number | null;
  dispatched_at?: string | null;
  delivered_at?: string | null;
  refused_at?: string | null;
  rider_handover_id?: string | null;
}

export interface OrderItemRow {
  id: string;
  order_id: string;
  business_id: string;
  outlet_id: string;
  /** Null for an open item (typed in, not on the menu). */
  product_id: string | null;
  name: string;
  variant_label: string | null;
  unit_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number;
  cess_rate: number;
  hsn_code: string | null;
  unit_code: string;
  quantity: number;
  modifiers: ItemModifier[];
  note: string | null;
  station_id: string | null;
  status: ItemStatus;
  kot_id: string | null;
  /** Which split bill the item goes on (1..20). */
  bill_no: number;
  is_comp: boolean;
  comp_reason: string | null;
  void_reason: string | null;
  voided_by: string | null;
  voided_at: string | null;
  sent_at: string | null;
  ready_at: string | null;
  served_at: string | null;
  client_uuid: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /** Shelf goods taken at the counter: handed over, never on a KOT (migration 20261219010000). */
  is_shelf?: boolean;
  /** A cancelled dish the kitchen has seen as cancelled (null = still on the kitchen screen). */
  void_seen_at?: string | null;
  /** Happy hour (20261221050000): the menu price before the happy-hour price in unit_price_paise. */
  list_price_paise?: number | null;
  price_rule_id?: string | null;
  /** The waiter who served the line (tips are split by it). */
  served_by?: string | null;
  /** A shelf item served at the table (restaurant service). */
  restaurant_service?: boolean;
  /** The kitchen could not make it: why, when, and when a waiter saw the alert. */
  kitchen_issue?: string | null;
  kitchen_issue_at?: string | null;
  kitchen_issue_seen_at?: string | null;
  /** Split bills: the line a part was cut from, and "shared by N". */
  split_from?: string | null;
  share_parts?: number | null;
}

export interface KotRow {
  id: string;
  business_id: string;
  outlet_id: string;
  order_id: string;
  kot_date: string;
  kot_no: number;
  created_by: string | null;
  created_at: string;
  printed_at: string | null;
}

export interface OrderBillRow {
  id: string;
  business_id: string;
  outlet_id: string;
  order_id: string;
  bill_no: number;
  /** Passed to postInvoice as the sale's client_uuid, so a retried settle returns the same invoice. */
  client_uuid: string;
  invoice_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface DiningAreaRow {
  id: string;
  business_id: string;
  outlet_id: string;
  name: string;
  sort_order: number;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface DiningTableRow {
  id: string;
  business_id: string;
  outlet_id: string;
  area_id: string | null;
  name: string;
  seats: number;
  sort_order: number;
  is_active: boolean;
  /** Secret in the table's QR code (`/m/{slug}?t={qr_token}`). */
  qr_token: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface KitchenStationRow {
  id: string;
  business_id: string;
  name: string;
  sort_order: number;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ModifierGroupRow {
  id: string;
  business_id: string;
  name: string;
  min_select: number;
  /** Null = no upper limit. */
  max_select: number | null;
  sort_order: number;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ModifierRow {
  id: string;
  business_id: string;
  group_id: string;
  name: string;
  price_paise: number;
  sort_order: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ProductModifierGroupRow {
  product_id: string;
  group_id: string;
  business_id: string;
  sort_order: number;
}

// ── Order screen menu (loadOrderMenu) ────────────────────────────────────────

export interface MenuModifier {
  id: string;
  name: string;
  price_paise: number;
}

export interface MenuModifierGroup {
  id: string;
  name: string;
  min_select: number;
  max_select: number | null;
  modifiers: MenuModifier[];
}

/** One size of a dish: its own product row (`variant_of` = the dish). */
export interface MenuVariant {
  id: string;
  /** "Regular", "Large", "Half"… */
  variant_label: string;
  name: string;
  sale_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number;
  sold_out: boolean;
  /** Stock at the outlet for tracked items the user may see; null otherwise. */
  stock: number | null;
}

export interface MenuDish {
  /** The product to order, or the parent "menu card" when `has_variants` (order one of `variants` then). */
  id: string;
  name: string;
  description: string | null;
  category_id: string | null;
  food_type: FoodType | null;
  image_path: string | null;
  station_id: string | null;
  sale_price_paise: number;
  /** Lowest price across sizes (equals `sale_price_paise` for a dish without sizes). */
  from_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number;
  unit_code: string;
  has_variants: boolean;
  /** Active sizes in menu order (empty unless `has_variants`). */
  variants: MenuVariant[];
  /** Add-on groups that apply to this dish (and its sizes), in display order. */
  modifier_group_ids: string[];
  /** Sold out for today (a dish with sizes: the dish itself, or every size). */
  sold_out: boolean;
  stock: number | null;
  menu_sort: number;
}

export interface MenuCategory {
  /** Null = dishes without a category ("Other"). */
  id: string | null;
  name: string;
  dishes: MenuDish[];
}

export interface OrderMenu {
  categories: MenuCategory[];
  modifier_groups: MenuModifierGroup[];
  /** The IST date sold-out flags were evaluated for. */
  today: string;
}

// ── Loader results (./queries.ts) ────────────────────────────────────────────

export interface OrderTableInfo {
  id: string;
  name: string;
  seats: number;
  area_id: string | null;
  area_name: string | null;
}

export interface OrderDetail {
  order: OrderRow;
  /** Every item, void ones included, oldest first. */
  items: OrderItemRow[];
  kots: KotRow[];
  table: OrderTableInfo | null;
  bills: OrderBillRow[];
}

/** Item counts by status (void items are not counted). */
export type ItemStatusCounts = Partial<Record<ItemStatus, number>>;

/** One order on the orders board. */
export interface ActiveOrder {
  id: string;
  order_no: number;
  order_date: string;
  order_type: OrderType;
  channel: OrderChannel;
  status: OrderStatus;
  table_id: string | null;
  table_name: string | null;
  guests: number | null;
  customer_name: string | null;
  customer_phone: string | null;
  note: string | null;
  captain_id: string | null;
  created_at: string;
  ready_at: string | null;
  billed_at: string | null;
  settled_at: string | null;
  handed_over_at: string | null;
  payment_claimed_at: string | null;
  /** Items that are not void. */
  item_count: number;
  status_counts: ItemStatusCounts;
  /** Running total of every bill of the order, as the check would show it. */
  total_paise: number;
}

/** The active order sitting at a table. */
export interface TableOrderSummary {
  id: string;
  order_no: number;
  status: OrderStatus;
  guests: number | null;
  opened_at: string;
  billed_at: string | null;
  ready_at: string | null;
  payment_claimed_at: string | null;
  item_count: number;
  /** Items added but not yet sent to the kitchen. */
  unsent_count: number;
  total_paise: number;
}

export interface FloorTable {
  id: string;
  area_id: string | null;
  name: string;
  seats: number;
  sort_order: number;
  is_active: boolean;
  order: TableOrderSummary | null;
}

export interface FloorPlan {
  /** Active areas in display order. Group `tables` by `area_id`; tables without a known area go last. */
  areas: Array<Pick<DiningAreaRow, "id" | "name" | "sort_order">>;
  /** Active tables (and inactive ones that still have an order), in display order. */
  tables: FloorTable[];
}

export interface KitchenTicketItem {
  id: string;
  name: string;
  variant_label: string | null;
  quantity: number;
  unit_code: string;
  /** Names of the chosen add-ons, in the order they were picked. */
  modifiers: string[];
  note: string | null;
  status: ItemStatus;
  station_id: string | null;
  sent_at: string | null;
  ready_at: string | null;
  /** Split bills (lib/cafe/kds-parts.ts): the line this part was cut from, and "shared by N". */
  split_from?: string | null;
  share_parts?: number | null;
  /** Every order line this ticket line stands for (parts of one dish); a tap changes them all. */
  part_ids?: string[];
  /** The quantity of each part, in the order of part_ids. */
  part_qty?: number[];
  /** Guests sharing the dish, or null. */
  shared_by?: number | null;
}

/** One KOT on the kitchen screen: the items of that KOT still in the kitchen. */
export interface KitchenTicket {
  kot_id: string;
  kot_no: number;
  order_id: string;
  order_no: number;
  order_type: OrderType;
  channel: OrderChannel;
  table_name: string | null;
  customer_name: string | null;
  order_note: string | null;
  /** When the KOT was sent. */
  created_at: string;
  /** Whole minutes since the KOT was sent, at load time (clients keep counting from `created_at`). */
  age_minutes: number;
  items: KitchenTicketItem[];
  /** Every item on the ticket is ready. */
  all_ready: boolean;
  /** App order: "Swiggy 456789 · Biryani Bros" (lib/channels). */
  channel_label?: string | null;
  /** Taken on a tablet with no internet: its own KOT number ("T1-3"), printed there. */
  offline_label?: string | null;
  /** Sent from the billing screen: the bill's number (wave 3, D20). */
  bill_number?: string | null;
  /** Another tablet sent the same dishes within 2 minutes: that KOT's id, and the kitchen's warning. */
  duplicate_of?: string | null;
  duplicate_note?: string | null;
}
