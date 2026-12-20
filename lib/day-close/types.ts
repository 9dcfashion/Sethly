/**
 * Shapes returned by `day_close_summary()` and stored in `day_closes.summary`
 * (migration 20261208000300_day_close.sql). Money is integer paise; dates are
 * IST calendar dates ("YYYY-MM-DD"). Read raw JSON with `normalizeSummary()`
 * (./summary.ts), which fills anything missing in an older snapshot.
 */
import type { FoodType, OrderChannel, OrderStatus, OrderType } from "@/lib/restaurant/types";

export type PaymentMode = "cash" | "upi" | "card" | "bank_transfer";

/** Money received in one mode: on the day's bills and as tab payments collected that day. */
export interface DayPaymentMode {
  mode: PaymentMode | string;
  bills_paise: number;
  collections_paise: number;
  /** Advances taken on pre-orders and bookings, less those given back. */
  advances_paise: number;
  total_paise: number;
  count: number;
}

/** Bills paid with an advance taken earlier or a credit note: no money came in for these. */
export interface DaySettledMode {
  mode: string;
  total_paise: number;
  count: number;
}

/** One person's share of discounts, item voids or free dishes. */
export interface DayStaffShare {
  user_id: string | null;
  name: string;
  count: number;
  amount_paise: number;
}

/** An item cancelled after the KOT, or a dish given free. */
export interface DayItemEvent {
  id: string;
  name: string;
  variant_label: string | null;
  food_type: FoodType | null;
  quantity: number;
  amount_paise: number;
  reason: string | null;
  by_name: string;
  order_no: number;
  happened_at: string | null;
}

export interface DayStaffEvents {
  count: number;
  amount_paise: number;
  by_staff: DayStaffShare[];
}

export interface DayItemEvents extends DayStaffEvents {
  /** Newest first, at most 30. */
  items: DayItemEvent[];
}

export interface DayCancelledOrder {
  id: string;
  order_no: number;
  order_type: OrderType;
  channel: OrderChannel;
  reason: string | null;
  by_name: string;
  /** A QR / online order turned down before it was accepted. */
  rejected: boolean;
  /** Items that had already gone to the kitchen. */
  items_sent: number;
  sent_amount_paise: number;
  cancelled_at: string | null;
}

export interface DayRunningOrder {
  id: string;
  order_no: number;
  order_date: string;
  status: Extract<OrderStatus, "pending" | "open" | "billed">;
  order_type: OrderType;
  table_name: string | null;
  /** Menu value of the items still to be billed (not cancelled, not free). */
  amount_paise: number;
  created_at: string;
}

export interface DayTopDish {
  product_id: string;
  name: string;
  food_type: FoodType | null;
  quantity: number;
  total_paise: number;
}

export interface DaySummary {
  version: number;
  date: string;
  outlet: { id: string; name: string };
  generated_at: string | null;
  sales: {
    bill_count: number;
    total_paise: number;
    average_paise: number;
    taxable_paise: number;
    tax_paise: number;
    discount_paise: number;
    /** Still owed on the day's bills (tabs not yet paid). */
    due_paise: number;
  };
  cancelled_bills: { count: number; total_paise: number };
  payments: {
    /** Cash, UPI, card, bank transfer (no "credit"); only modes with money in them. */
    modes: DayPaymentMode[];
    received_paise: number;
    bills_paise: number;
    collections_paise: number;
    advances_paise: number;
    /** Paid with an advance or a credit note (not in received_paise). */
    settled: DaySettledMode[];
    /** Khata cheques received and not cleared yet: not money until they clear (wave 2). */
    cheques_in_hand?: { count: number; amount_paise: number };
  };
  /** Bills (or parts of bills) put on a guest's tab today. */
  tabs: { count: number; total_paise: number };
  cash: {
    bills_paise: number;
    collections_paise: number;
    received_paise: number;
    /** Cash advances taken on pre-orders / bookings, less those given back. */
    advances_paise: number;
    /** Tips left in cash (not part of the bills). */
    tips_paise: number;
    /** Cash handed back on returns (credit notes). */
    refunds_paise: number;
    /** What should be in the drawer: received − refunds. */
    expected_paise: number;
  };
  discounts: DayStaffEvents;
  /** Items cancelled after the KOT (not those of a cancelled order). */
  voids: DayItemEvents;
  /** Dishes given free. */
  comps: DayItemEvents;
  orders: {
    count: number;
    /** Dine-in guests (covers). */
    guests: number;
    by_type: Array<{ order_type: OrderType; count: number; sales_paise: number }>;
    by_channel: Array<{ channel: OrderChannel; count: number }>;
    cancelled: { count: number; after_kot: number; list: DayCancelledOrder[] };
    running: {
      count: number;
      pending: number;
      open: number;
      billed: number;
      amount_paise: number;
      list: DayRunningOrder[];
    };
  };
  top_dishes: DayTopDish[];
}

/** A row of `day_closes`, with the closer's name filled in by the loader. */
export interface DayCloseRecord {
  id: string;
  outlet_id: string;
  close_date: string;
  expected_cash_paise: number;
  counted_cash_paise: number;
  difference_paise: number;
  summary: DaySummary;
  note: string | null;
  closed_by: string | null;
  closed_by_name: string | null;
  created_at: string;
}

/** A line of the "Recent closes" list. */
export interface DayCloseListItem {
  id: string;
  close_date: string;
  expected_cash_paise: number;
  counted_cash_paise: number;
  difference_paise: number;
  sales_paise: number;
  bill_count: number;
  closed_by_name: string | null;
  created_at: string;
}
