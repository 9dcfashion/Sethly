/**
 * Types shared by the POS cart logic and the POS screen.
 * Framework-free on purpose: the offline POS uses exactly the same shapes
 * with a local catalog, a local customer cache and a local queue.
 */
import type { CouponTerms } from "@/lib/coupons/engine";
import type { ClearanceRule } from "@/lib/clearance/rules";
import type { DocumentType, GstScheme } from "@/lib/gst/config";
import type { PaymentMode, PrintFormat } from "@/lib/types/db";
import type { SaleInput } from "@/lib/validation/sales";
import type { GstSlab, OfferApplication, OfferHint, PackUnit, RetailPosData, SlabNote } from "@/lib/retail/types";
import type { TradePaymentDetails } from "@/lib/trade/sale-schema";
import type { PosTrade } from "@/lib/trade/pos";
import type { LineBatch, PosBatch } from "@/lib/batches/till";
import type { BillKot } from "@/lib/cafe/bill-kot";

/** Everything billing needs to know about a product, online or offline. */
export interface CatalogProduct {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  hsn_code: string | null;
  unit_code: string;
  /** From `units.allow_decimal`: whether 0.250 KGS makes sense. */
  allow_decimal: boolean;
  gst_rate: number;
  cess_rate: number;
  sale_price_paise: number;
  /** The price with fractions of a paisa (206.27 for ₹2.0627 a tablet, D09). Optional: older catalogs do not have it. */
  sale_price_exact_paise?: number | null;
  price_includes_tax: boolean;
  track_inventory: boolean;
  /** Stock at the active outlet. Null when unknown (no permission, or not tracked). */
  stock: number | null;
  /** Product photo path. Optional: offline catalogs saved before photos existed do not have it. */
  image_path?: string | null;
  /** Printed MRP. Optional: offline catalogs saved before it was sent do not have it. */
  mrp_paise?: number | null;
  // ── Retail extras (lib/retail). Optional: older offline catalogs do not have them. ──
  category_id?: string | null;
  /** "apparel": 5 % up to ₹2,500 a piece, else 18 %. */
  gst_slab?: GstSlab | null;
  /** Box/pack sizes sold besides the product's own unit. */
  packs?: PackUnit[];
  /** Weight of the usual container, taken off when weighing. */
  tare_grams?: number | null;
  /** Item code printed by the weighing scale. */
  scale_code?: string | null;
  /** A size/colour of a style: the style's product id. */
  style_id?: string | null;
  variant_size?: string | null;
  variant_colour?: string | null;
  /** A style (design) with sizes/colours: never billed itself, it opens the size grid. */
  is_style?: boolean;
  /** Found by barcode or SKU only (sizes of a style are picked from the style's grid). */
  search_hidden?: boolean;
  /** Every piece has its own serial / IMEI: the POS asks for it (lib/trade). Optional like the fields above. */
  track_serials?: boolean;
  /** A kit / hamper made of other products; `stock` is then how many the components make. */
  is_kit?: boolean;
  /** A menu dish (products.is_menu_item): a café's bill sends it to the kitchen (lib/cafe/bill-kot). Optional like the fields above. */
  kitchen?: boolean;
  /** Batches with stock at this outlet, for the pharmacy till (lib/batches/till). Optional like the fields above. */
  batches?: PosBatch[];
  /** Schedule H medicine: the till asks for the prescription. */
  requires_prescription?: boolean;
}

/** A discount typed by the cashier, as an amount or a percentage. */
export type Discount = { kind: "amount"; paise: number } | { kind: "percent"; percent: number };

export interface CartLine {
  /** Row key: the product id, or `manual-…` for an item typed in at the counter. */
  key: string;
  /** Null for a manual item that is not in the product list (no stock is tracked for it). */
  productId: string | null;
  name: string;
  sku: string | null;
  barcode: string | null;
  hsnCode: string | null;
  unitCode: string;
  allowDecimal: boolean;
  gstRate: number;
  cessRate: number;
  /** The product's price in the catalog when the line was added or last refreshed. */
  listPricePaise: number;
  /** The price charged. Differs from the list price only after a price override. */
  unitPricePaise: number;
  priceIncludesTax: boolean;
  trackInventory: boolean;
  stock: number | null;
  /** Printed MRP, shown on the line so the cashier never charges above it. Absent for manual items. */
  mrpPaise?: number | null;
  /** Decimal string with up to 3 places, e.g. "2" or "0.250". */
  quantity: string;
  discount: Discount;
  /** Set when a timed clearance rule gave the discount (shown on the bill; outside the cashier's limit). */
  clearance?: { percent: number; label: string } | null;
  // ── Retail extras (lib/retail). Optional, so held bills saved before them still load. ──
  categoryId?: string | null;
  /** A size of a style: the style's product id (offers on the style cover it). */
  styleId?: string | null;
  gstSlab?: GstSlab | null;
  /** The product's own GST rate (a slab item's gstRate is decided per piece). */
  baseGstRate?: number;
  /** Box/pack sizes, on the line in the product's own unit. */
  packs?: PackUnit[];
  /** A pack line: how many of the product's own unit are in one (12 in a box). Absent = 1. */
  unitFactor?: number;
  /** Worked out by lib/retail/pricing on every change: the offer part of the line discount. */
  offerDiscountPaise?: number;
  offerNames?: string[];
  /** Why a slab item has its rate (set by lib/retail/pricing). */
  slab?: SlabNote | null;
  /** A weighed line: the container weight taken off, in kg (for the hint). */
  tareKg?: string | null;
  /** Outlet stock in the product's own unit; `stock` is this line's share when the product is on several lines. */
  ownStock?: number | null;
  /** A slab line in the ₹2,625–₹2,950 band: the cashier discount (paise) that brings it to ₹2,625 a piece, 5 %. */
  slabFixPaise?: number | null;
  /** Serial-tracked product: one serial (IMEI) per piece, so quantity = serials.length (lib/trade/cart). */
  serials?: string[];
  // ── Stock extras (lib/pos/stock-lines). Optional, so held bills saved before them still load. ──
  /** Facts for the server, copied onto the bill line (items[i].meta): batch_id, handover_outlet_id … */
  meta?: Record<string, unknown>;
  /** The batch sold (pharmacy till). */
  batch?: LineBatch | null;
  /** The line's price before the batch capped it at the batch's MRP. */
  basePricePaise?: number;
  /** Handed over at another outlet of the business: the stock leaves there, not here. */
  fulfil?: { outletId: string; outletName: string } | null;
  /** Schedule H medicine. */
  requiresPrescription?: boolean;
}

/** The customer on the bill. `id` is null for a walk-in whose details were only typed in. */
export interface CartCustomer {
  id: string | null;
  name: string;
  phone: string;
  email: string;
  gstin: string;
  address: string;
  pincode: string;
  state_code: string;
  whatsapp_opt_in: boolean;
  /** Khata: who bought, when the account was found by a linked payer's number (bill meta.bought_by). */
  bought_by?: string;
}

export interface CartState {
  /** Idempotency key for this bill. Generated once and reused on every retry. */
  clientUuid: string;
  lines: CartLine[];
  billDiscount: Discount;
  supplyType: "b2c" | "b2b";
  customer: CartCustomer | null;
  /** Goods shipped to an address in another state. */
  deliveryStateCode: string | null;
  /** Cashier override of the place of supply, with the reason that goes to the audit log. */
  placeOfSupplyOverride: { stateCode: string; reason: string } | null;
  notes: string;
  /** Set by lib/retail/pricing on every change (never typed in): offers given and offers nearly earned. */
  offerApplications?: OfferApplication[];
  offerHints?: OfferHint[];
  /** A manager's PIN approval for a discount above the cashier's limit (this cart only). */
  discountApproval?: CartDiscountApproval | null;
  /** An order from a marketplace (Amazon, ONDC …): billed for it and paid on it (lib/channels/marketplace). */
  channelOrder?: CartChannelOrder | null;
  /** Facts for the server, copied onto the bill (payload meta), e.g. the prescription (lib/pos/stock-lines). */
  meta?: Record<string, unknown>;
  /** Wave 3: a coupon code applied at the till (lib/coupons), spread over the lines after offers. */
  coupon?: CouponTerms | null;
}

/** See lib/channels/marketplace.ts (ChannelOrder). */
export interface CartChannelOrder {
  channelId: string;
  channelName: string;
  ref: string;
  shipToState: string | null;
}

/** See lib/approvals/types.ts. Lets this cart carry a discount up to `percent`. */
export interface CartDiscountApproval {
  id: string;
  percent: number;
  approverName: string;
  /** The discount in rupees the manager saw and approved: a bill that grows past it needs a new approval. */
  amountPaise?: number | null;
}

/** What the cart logic needs to know about the seller and the cashier. */
export interface PosContext {
  outletId: string;
  /** Seller state for tax purposes (outlet GSTIN state, else outlet address state). */
  sellerStateCode: string;
  gstScheme: GstScheme;
  roundOff: boolean;
  bosForExemptOnly: boolean;
  allowNegativeStock: boolean;
  canDiscount: boolean;
  /** The role's limit for the total discount on a bill, in percent. */
  maxDiscountPercent: number;
  canOverridePrice: boolean;
  /** Timed clearance rules of the outlet (lib/clearance). Absent = none. */
  clearance?: ClearanceRule[];
  /** Clock for the clearance rules; tests pass a fixed time. Defaults to now. */
  now?: () => Date;
  /** Offers and the weighing-scale label layout (lib/retail). Absent = no offers. */
  retail?: RetailPosData;
  /** GST on restaurant service (SAC 996331) at this outlet: 5, 18, or null = each dish's own rate (lib/gst/outlet.ts). */
  restaurantGstRate?: number | null;
}

/** Display settings and permissions for the POS screen (not used by the cart maths). */
export interface PosSettings {
  businessId: string;
  businessName: string;
  outletName: string;
  upiId: string | null;
  defaultPrintFormat: PrintFormat;
  canViewCustomers: boolean;
  canManageCustomers: boolean;
  emailReceiptsEnabled: boolean;
  whatsappReceiptsEnabled: boolean;
  /** Active GST rates, for manual items. */
  gstRates: number[];
  /** Active units, for manual items. */
  units: Array<{ code: string; name: string; allow_decimal: boolean }>;
  /** Preset "quick item" buttons (Settings → Quick billing items), in display order. */
  quickItems: QuickItem[];
  /** Specialist trades (lib/trade): tools turned on, finance companies, gold rates. Absent offline and when none is on. */
  trade?: PosTrade;
  /** Switched-on marketplaces (lib/channels): the "Online order" button. Absent offline and when there are none. */
  marketplaces?: Array<{ id: string; name: string }>;
  /** D28: a composition business whose user may switch it to regular GST from the pay screen (the owner). */
  canSwitchScheme?: boolean;
  /** The outlet has rooms (lib/folio): "Charge to room" at payment, for this outlet's open stays. Absent otherwise. */
  roomsOutletId?: string;
}

/**
 * A preset item billed by typing only the rate and quantity (e.g. "Necklace",
 * GST 3%, HSN 7117). It goes on the bill as a manual line: no product, no stock.
 */
export interface QuickItem {
  id: string;
  name: string;
  gstRate: number;
  hsnCode: string | null;
  unitCode: string;
  /** From the unit: whether 0.250 makes sense as a quantity. */
  allowDecimal: boolean;
  priceIncludesTax: boolean;
  defaultRatePaise: number | null;
}

/** An item typed in at the counter because it is not in the product list. */
export interface ManualItemInput {
  /** Unique row key, e.g. `manual-${uuid}` (passed in so the cart logic stays pure). */
  key: string;
  name: string;
  /** Up to 3 decimals when the unit allows it. */
  quantity: string;
  unitPricePaise: number;
  priceIncludesTax: boolean;
  gstRate: number;
  hsnCode: string;
  unitCode: string;
  allowDecimal: boolean;
}

export interface PaymentEntry {
  mode: PaymentMode;
  amountPaise: number;
  reference: string;
  /** Exchange / finance / bank offer: what was taken in or who pays (lib/trade). */
  details?: TradePaymentDetails;
}

export type CartResult = { ok: true; cart: CartState } | { ok: false; error: string };

export interface CartIssue {
  code:
    | "empty"
    | "b2b_customer"
    | "discount_not_allowed"
    | "discount_over_limit"
    | "override_reason"
    | "composition_inter_state"
    | "insufficient_stock"
    | "price_override_denied"
    | "invalid_line";
  message: string;
  lineKey?: string;
}

/** A customer as returned by lookup or quick-add. */
export interface PosCustomer {
  /** Empty for a customer typed in while offline: the details go on the bill only, no record is saved. */
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  gstin: string | null;
  address: string | null;
  pincode: string | null;
  state_code: string | null;
  whatsapp_opt_in: boolean;
  /** Khata: other numbers that buy on this account (set by the customer search when one of them matched). */
  linked_phones?: string[];
  /** Khata: the family member / staff whose own full number was typed (a linked payer), printed as "bought by" on the statement. */
  bought_by?: string;
}

export interface NewCustomerInput {
  name: string;
  phone: string;
  email?: string;
  gstin?: string;
  state_code?: string;
}

/** Simple result for the small POS services (customer lookup, quick-add, email). */
export type ServiceResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** Mirrors `PostResult` from lib/sales/post.ts (which is server-only and cannot be imported here). */
export type SubmitSaleResult =
  | {
      ok: true;
      invoiceId: string;
      invoiceNumber: string;
      publicToken: string;
      duplicate: boolean;
      warnings: Array<{ code: string; message: string }>;
      /** Offline queue only: the bill is saved on this device and will sync later. */
      queued?: boolean;
    }
  | { ok: false; code: string; message: string };

export interface ParkedBill {
  id: string;
  parkedAt: string;
  customerLabel: string;
  itemCount: number;
  totalPaise: number;
  cart: CartState;
}

/** Where held bills live. Online: localStorage. Offline module: Dexie. */
export interface ParkedStore {
  list(): Promise<ParkedBill[]>;
  save(bill: ParkedBill): Promise<void>;
  remove(id: string): Promise<void>;
}

/** Everything the POS screen talks to. Swap these to run the same screen offline. */
export interface PosServices {
  submitSale(input: SaleInput): Promise<SubmitSaleResult>;
  searchCustomers(query: string): Promise<ServiceResult<PosCustomer[]>>;
  createCustomer(input: NewCustomerInput): Promise<ServiceResult<PosCustomer>>;
  sendEmailReceipt(invoiceId: string, email: string): Promise<ServiceResult<null>>;
  parkedStore: ParkedStore;
  /** Offline POS: show and print the slip of a bill saved on this device (no server involved). */
  printQueuedBill?(invoiceId: string): void;
}

export interface PostedBill {
  invoiceId: string;
  invoiceNumber: string;
  publicToken: string;
  totalPaise: number;
  documentType: DocumentType;
  duplicate: boolean;
  queued: boolean;
  warnings: Array<{ code: string; message: string }>;
  emailQueued: boolean;
  whatsappQueued: boolean;
  customerEmail: string;
  /** The customer's mobile on the bill (as typed or saved), for "Send on WhatsApp". Empty when none. */
  customerPhone: string;
  changePaise: number;
  /** A café's bill with dishes: what its KOT slip prints (lib/cafe/bill-kot). */
  kot?: BillKot;
}
