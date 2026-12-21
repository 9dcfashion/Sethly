import type { ReactNode } from "react";
import type { GstScheme } from "@/lib/gst";
import type { OrderDiscount, OrderItemRow, OrderRow } from "@/lib/restaurant/types";
import type { SettleGuestRecord } from "@/lib/settle/load";
import type { BillLink } from "@/lib/settle/split";
import type { FoodType, PrintFormat } from "@/lib/types/db";

/** What the settle screen needs of the order (plain data from the server page). */
export type SettleOrder = Pick<
  OrderRow,
  | "id"
  | "outlet_id"
  | "order_no"
  | "order_type"
  | "channel"
  | "status"
  | "guests"
  | "customer_id"
  | "customer_name"
  | "customer_phone"
  | "discount"
  | "service_charge_percent"
  | "payment_claimed_at"
  | "created_at"
> & {
  table_name: string | null;
  area_name: string | null;
};

/** An order line with its split columns (a part cut from another line, "shared by N"). */
export type SettleItem = OrderItemRow & { split_from?: string | null; share_parts?: number | null };

export interface SettleSettings {
  businessName: string;
  upiId: string | null;
  defaultPrintFormat: PrintFormat;
  gstScheme: GstScheme;
  roundOff: boolean;
  /** Bills can go out on WhatsApp / by email (business notification settings). */
  whatsappEnabled: boolean;
  emailEnabled: boolean;
  /** The outlet's own service charge (what "Add service charge" restores). */
  outletServiceChargePercent: number;
  /** The outlet prints KOT slips from the browser. */
  kotPrintEnabled: boolean;
  /** The outlet's restaurant GST rate (18 at specified premises, null = each dish's own): a served shelf item is billed at it. */
  restaurantGstRate?: number | null;
  /** The outlet has rooms (lib/folio): "Charge to room" for room service. */
  roomsOutletId?: string | null;
}

export interface SettlePerms {
  /** orders.take: split the bill, remove or add the service charge. */
  editOrder: boolean;
  /** sales.discount (with orders.take): change the order discount. */
  discount: boolean;
  /** The role's discount limit, in percent. */
  maxDiscountPercent: number;
  /** A manager approved this order's discount with their PIN: anyone may take payment for it. */
  approvedDiscount?: boolean;
  /** customers.manage: save the guest and their WhatsApp choices. */
  manageGuests: boolean;
}

/** An invoice of a bill that is already paid (null fields when this user cannot see it). */
export interface PaidInvoiceView {
  id: string;
  invoiceNumber: string | null;
  totalPaise: number | null;
}

export interface SettleScreenProps {
  order: SettleOrder;
  items: SettleItem[];
  links: BillLink[];
  invoices: Record<string, PaidInvoiceView>;
  foodTypes: Record<string, FoodType | null>;
  guest: SettleGuestRecord | null;
  settings: SettleSettings;
  perms: SettlePerms;
  /**
   * Shown above the guest and payment section (the reward points panel), so a
   * reward is given before the Pay button on a phone. Renders nothing when empty.
   */
  rewards?: ReactNode;
  /** Advance paid on the booking this order came from (lib/advances): taken off the bill. */
  advance?: SettleAdvance | null;
  /** Discounts of single split bills, by bill number (order_bills.discount). */
  billDiscounts?: Record<number, OrderDiscount>;
  /** The outlet's state code (for a company bill from another state). */
  sellerState?: string | null;
  /** Café: names of the waiters who served the order's lines (the tip split preview). */
  waiterNames?: Record<string, string>;
}

export interface SettleAdvance {
  voucherNumber: string;
  availablePaise: number;
  bookingNo: number;
  /** The booking (lib/advances): what the bill does not use is settled there (keep part, give back). */
  bookingId?: string;
}
