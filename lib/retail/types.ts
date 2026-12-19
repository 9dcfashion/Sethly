/**
 * Retail extras (group M): offers, the clothing/footwear GST slab, box-or-piece
 * units, weighing-scale barcodes and size/colour variants.
 *
 * Framework-free on purpose: the POS (online and offline), the server re-check
 * in lib/sales/post.ts and the unit tests all use these shapes.
 */

export type OfferKind =
  /** Buy X get Y (free or at a % off): the same item, or the cheapest of the group. */
  | "buy_get"
  /** A fixed price for a set of items ("1 Coke + 2 bhujia + 1 chocolate for ₹249"). */
  | "combo"
  /** A % off chosen items or categories. */
  | "percent"
  /** Spend ₹X (rest of the bill), get one item at a fixed price ("sugar for ₹1"). */
  | "bill_item"
  /** Spend ₹X, get an amount or a % off the whole bill. */
  | "bill_discount";

export const OFFER_KINDS: readonly OfferKind[] = ["buy_get", "combo", "percent", "bill_item", "bill_discount"];

export interface ComboItem {
  productId: string;
  quantity: number;
}

/** An offer as the POS and the server re-check see it (columns of `public.offers`). */
export interface Offer {
  id: string;
  name: string;
  kind: OfferKind;
  /** buy_get: buy this many… */
  buyQty?: number | null;
  /** buy_get: …get this many… */
  getQty?: number | null;
  /** buy_get: …at this % off (100 = free). */
  getPercent?: number | null;
  /** buy_get: "same" = Y more of the same item; "cheapest" = the cheapest Y of each group. */
  freeItem?: "same" | "cheapest" | null;
  /** percent: % off; bill_discount: % off the bill (when discountPaise is not set). */
  percent?: number | null;
  /** combo: the items in one set. */
  comboItems?: ComboItem[] | null;
  /** combo: price of one set, tax included as the items' prices are. */
  comboPricePaise?: number | null;
  /** bill_item / bill_discount: the rest of the bill must be at least this. */
  minBillPaise?: number | null;
  /** bill_item: the item given at a fixed price. */
  rewardProductId?: string | null;
  /** bill_item: its price. */
  rewardPricePaise?: number | null;
  /** bill_discount: amount off the bill. */
  discountPaise?: number | null;
  /** buy_get / percent: the items it applies to. Both empty = every item in the product list. */
  productIds: string[];
  categoryIds: string[];
  /** Empty = every outlet. */
  outletIds: string[];
  /** Inclusive IST dates, YYYY-MM-DD. Null = no limit. */
  startsOn: string | null;
  endsOn: string | null;
  /** Who pays for the discount: the shop, or the supplier (a claim to raise). */
  fundedBy: "shop" | "supplier";
  vendorId?: string | null;
}

/** One bill line as the offer engine sees it. */
export interface OfferLine {
  key: string;
  /** Null for an item typed in at the counter: never part of an item offer, but counts towards a bill total. */
  productId: string | null;
  categoryId: string | null;
  /** A size of a style: the style's id (an offer on the style covers all its sizes). */
  styleId?: string | null;
  /** True when sold in a box/pack unit instead of the product's own unit (pack lines skip combos and buy-get). */
  isPack: boolean;
  quantity: string;
  unitPricePaise: number;
}

/** A discount one offer gave on one line. */
export interface OfferApplication {
  /** Null for a discount the shop gives by rule, not by an offer record. */
  offerId: string | null;
  name: string;
  kind: OfferKind;
  lineKey: string;
  discountPaise: number;
  fundedBy: "shop" | "supplier";
  vendorId: string | null;
}

export interface OfferHint {
  offerId: string;
  /** Plain words for the cashier, e.g. "Add Sugar 1 kg for ₹1 (bill is over ₹999)". */
  message: string;
  /** "on": the customer qualifies; "near": close to qualifying. */
  tone: "on" | "near";
}

export interface OfferResult {
  /** Offer discount per line key, in paise (0 when none). */
  perLine: Record<string, number>;
  applications: OfferApplication[];
  hints: OfferHint[];
}

/** A box/pack size of a product (row of `public.product_units`). */
export interface PackUnit {
  unitCode: string;
  /** How many of the product's own unit are in one pack (12 pieces in a box, 90 m in a coil). */
  factor: number;
  pricePaise: number;
  mrpPaise: number | null;
  barcode: string | null;
  /** Pieces typed on the bill fill full packs first at the pack price ("15" = 1 box + 3 pieces). */
  autoPack: boolean;
}

/** The ₹2,500 slab for clothing and footwear (GST 2.0): 5 % up to ₹2,500 a piece, else 18 %. */
export type GstSlab = "apparel";

export interface ScaleSettings {
  enabled: boolean;
  /** Two-digit EAN-13 prefixes the scale prints (20–29 are for in-store labels). */
  prefixes: string[];
  /** Digits of the item (PLU) code after the prefix: 4, 5 or 6. */
  codeDigits: number;
  /** What the remaining digits hold. */
  value: "weight" | "price";
  /** Weight labels: decimals in the weight (3 = grams). */
  weightDecimals: number;
  /** True when the scale already took off the container before printing. */
  labelIsNet: boolean;
}

export const DEFAULT_SCALE_SETTINGS: ScaleSettings = {
  enabled: false,
  prefixes: ["20", "21", "22", "23", "24", "25", "26", "27", "28", "29"],
  codeDigits: 5,
  value: "weight",
  weightDecimals: 3,
  labelIsNet: true,
};

/** Retail data the POS needs besides the catalog (built on the server with the POS context). */
export interface RetailPosData {
  offers: Offer[];
  scale: ScaleSettings;
  /** IST date offers are checked against. Unset = today (tests fix it). */
  today?: string;
}

/** Why a line's GST rate is what it is, for the hint on the line. */
export interface SlabNote {
  /** Rate decided for the line. */
  rate: number;
  /** Value of one piece before GST, in paise (at the rate decided). */
  pieceValuePaise: number;
  /** The price per piece falls where neither rate gives a consistent value (₹2,625–₹2,950 incl. GST). */
  deadZone: boolean;
}
