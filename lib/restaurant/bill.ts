/**
 * Order → invoice lines. Pure functions only (no React, no network), shared by
 * the check print, the settle screen and the settle action, so what the guest
 * sees on the check is exactly what `postInvoice` recomputes (tolerance 0).
 *
 * Rules (docs/RESTAURANTS.md §1, decisions 6–9):
 *  - A dish is a catalog line: product id, the price/GST snapshotted on the order item.
 *  - Every add-on with a price is its own manual line "+ Extra shot" with the
 *    dish's quantity, GST rate, tax-inclusive flag and HSN; cess 0; unit NOS.
 *  - A free (comped) dish is one manual ₹0 line "Masala Dosa (complimentary)".
 *  - The order discount is spread over the food lines as line discounts
 *    (the bill discount stays 0), so it never reaches the service charge.
 *  - The service charge is a manual line on the discounted taxable food value,
 *    taxed like the bill's food: the highest GST rate among its dishes (free
 *    dishes aside), 5% when it has none.
 *  - Manual lines follow `addManualItem` (lib/pos/cart.ts): a seller that does
 *    not charge tax uses GST 0 and tax-inclusive prices, and cess is always 0.
 */
import {
  chargesTax,
  computeInvoice,
  lineGross,
  percentOf,
  type GstScheme,
  type InvoiceTotals,
  type TotalsOnly,
} from "@/lib/gst";
import { Decimal, allocateProportionally, type Paise } from "@/lib/money";
import { couponShortMessage, spreadCoupon, type CouponTerms } from "@/lib/coupons/engine";
import { withShareLabel } from "@/lib/table-bills/share-label";
import { itemDisplayName } from "./labels";
import type { ItemModifier, ItemStatus, OrderDiscount, OrderRow } from "./types";

/** SAC for restaurant service (also printed on the service charge line). */
export const SERVICE_CHARGE_SAC = "996331";
/** GST on the service charge of a bill with no paid dish (the restaurant service rate). */
export const DEFAULT_SERVICE_CHARGE_GST_RATE = 5;
/** GST on restaurant service (SAC 9963) outside "specified premises": a shelf item served at a table. */
export const RESTAURANT_SERVICE_GST_RATE = 5;
/** Unit of add-on and service charge lines. */
export const MANUAL_LINE_UNIT = "NOS";
/** saleLineSchema allows at most 200 characters of description. */
const DESCRIPTION_MAX = 200;
const COMP_SUFFIX = " (complimentary)";

/** The order item fields the bill needs (an `OrderItemRow` fits). */
export interface BillItem {
  id: string;
  product_id: string | null;
  name: string;
  variant_label?: string | null;
  unit_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number | string;
  cess_rate?: number | string | null;
  hsn_code: string | null;
  unit_code: string;
  quantity: number | string;
  modifiers?: readonly ItemModifier[] | null;
  status: ItemStatus;
  bill_no: number;
  is_comp: boolean;
  /** Shelf goods taken at the counter: own HSN and rate, no service charge on them. */
  is_shelf?: boolean;
  /** One of N shares of a dish (`order_items.share_parts`): "(shared by N)" on the bill. */
  share_parts?: number | null;
  /**
   * A shelf item served at the table (`order_items.restaurant_service`): billed as restaurant
   * service (SAC 996331 at the restaurant-service rate), stock from the same product.
   */
  restaurant_service?: boolean | null;
  /** The waiter who served the line (`order_items.served_by`): tips are split by it. */
  served_by?: string | null;
}

/** One invoice line, shaped for `saleInputSchema.lines` (a `SaleLineInput`). */
export interface OrderBillLine {
  /** Null for add-ons, comps, open items and the service charge. */
  product_id: string | null;
  description: string;
  hsn_code: string | null;
  /** Plain decimal string, at most 3 decimals ("2", "0.5"). */
  quantity: string;
  unit_code: string;
  unit_price_paise: number;
  price_includes_tax: boolean;
  discount_paise: number;
  gst_rate: number;
  cess_rate: number;
  /**
   * Facts for this invoice line (sales_invoice_items.meta, wave-2 seam): `served_by` (the
   * waiter, for the tip split) and `restaurant_service` (a shelf item served at the table).
   * Absent when there are none.
   */
  meta?: { served_by?: string; restaurant_service?: true; coupon_paise?: number };
}

export type BillLineKind = "dish" | "addon" | "comp" | "service_charge" | "charge";

/** Where each line came from (same index as `lines`). */
export interface BillLineSource {
  kind: BillLineKind;
  /** The order item, or null for the service charge. */
  itemId: string | null;
}

export interface OrderBillOptions {
  /** Only the items on this split bill. Null or undefined = the whole order. */
  billNo?: number | null;
  /** `chargesTax(business.gst_scheme)`: false for composition and unregistered sellers. */
  chargeTax: boolean;
  /** `business.round_off_enabled`. */
  roundOff: boolean;
  /** IGST instead of CGST + SGST. A walk-in guest is always intra-state. Default false. */
  isInterState?: boolean;
  /** `orders.discount`. A fixed amount is shared between split bills in proportion to their food value. */
  discount?: OrderDiscount | null;
  /** `orders.service_charge_percent` (0 = none). */
  serviceChargePercent?: number | string | null;
  /**
   * GST rate of the service charge line when tax is charged. Leave it unset:
   * by default it follows the bill's food (`serviceChargeGstRateFor`).
   */
  serviceChargeGstRate?: number | null;
  /**
   * Split bills with a discount of their own (`order_bills.discount`, by bill
   * number): it replaces the order discount on that bill, and a fixed order
   * discount is then shared between the other bills only.
   */
  billDiscounts?: Readonly<Record<number, OrderDiscount | null | undefined>> | null;
  /**
   * Section 9(5): an app order whose GST the app pays (`orders.tax_by_operator`). Every
   * restaurant-service line (dishes, add-ons, free dishes, charges) is billed with no GST;
   * packed shelf goods keep their own rate. See lib/channels/gst.ts.
   */
  taxByOperator?: boolean;
  /** `orders.packing_charge_paise`: on the first bill with items (or the whole order), never discounted. */
  packingChargePaise?: number | null;
  /** `orders.delivery_charge_paise`: like the packing charge. */
  deliveryChargePaise?: number | null;
  /**
   * GST rate of a shelf item served at the table (restaurant service). Default 5 %
   * (`RESTAURANT_SERVICE_GST_RATE`); an outlet that is "specified premises" passes 18.
   */
  restaurantServiceGstRate?: number | null;
  /**
   * Wave 3 (coupons): a coupon code applied at payment. It is spread over the food and shelf
   * lines after the order discount (before the service charge), and each covered line carries
   * its share in `meta.coupon_paise` for the server's re-check (lib/coupons).
   */
  coupon?: CouponTerms | null;
}

export interface OrderBill {
  lines: OrderBillLine[];
  sources: BillLineSource[];
  /** The 9 keys of `saleTotalsSchema`, exactly as `postInvoice` recomputes them. */
  totals: TotalsOnly;
  /** The full engine result (per-line tax, `taxPaise`) for the check and the rate summary. */
  computed: InvoiceTotals;
  /** Food value before discount: dishes and priced add-ons that are not free. */
  subtotalPaise: Paise;
  /** Order discount on this bill (the sum of the line discounts). */
  discountPaise: Paise;
  serviceChargePaise: Paise;
  taxPaise: Paise;
  /** Free dishes on this bill, and what they would have cost. */
  compCount: number;
  compValuePaise: Paise;
  /** Order items on this bill (rows, not quantity). */
  itemCount: number;
  /** Packing and delivery charges on this bill, before GST. */
  chargesPaise: Paise;
  /** Same index as `lines`: GST on this line is paid by the app (section 9(5)), none is charged. */
  operatorTaxed: boolean[];
  /** Wave 3: the coupon's amount on this bill (part of the line discounts), 0 without one. */
  couponPaise?: Paise;
  /** Wave 3: the coupon given, or null (none, or the bill is below its minimum). */
  coupon?: { id: string; code: string } | null;
  /** Wave 3: why the coupon gives nothing on this bill ("Add ₹35 more …"), or null. */
  couponProblem?: string | null;
}

/** Charge lines of an order, in print order (lib/invoices/view.ts prints them as charges). */
export const ORDER_CHARGES = [
  { key: "packingChargePaise", description: "Packing charge" },
  { key: "deliveryChargePaise", description: "Delivery charge" },
] as const;

/** Void items are gone; pending items (a QR order not yet accepted) are not part of any bill. */
export function isBillableItem(item: Pick<BillItem, "status">): boolean {
  return item.status !== "void" && item.status !== "pending";
}

/** Split-bill numbers that have billable items, lowest first. */
export function billNumbers(items: readonly Pick<BillItem, "status" | "bill_no">[]): number[] {
  return [...new Set(items.filter(isBillableItem).map((i) => i.bill_no))].sort((a, b) => a - b);
}

/**
 * GST rate of the service charge on a bill: the highest rate among its dishes
 * that are paid for (a free dish does not count), or 5% when there are none.
 * Pass the bill's billable items. A seller that does not charge tax still bills
 * it at 0 (`manualLine`).
 */
export function serviceChargeGstRateFor(items: readonly Pick<BillItem, "gst_rate" | "is_comp">[]): number {
  let rate: number | null = null;
  for (const item of items) {
    if (item.is_comp) continue;
    const r = toNumber(item.gst_rate);
    if (rate === null || r > rate) rate = r;
  }
  return rate ?? DEFAULT_SERVICE_CHARGE_GST_RATE;
}

/** Options for an order, from the order row and the business, with the same tax position the server uses. */
export function orderBillOptions(
  order: Pick<OrderRow, "discount" | "service_charge_percent"> &
    Partial<Pick<OrderRow, "tax_by_operator" | "packing_charge_paise" | "delivery_charge_paise">>,
  business: { gst_scheme: GstScheme; round_off_enabled: boolean },
  extra: Partial<OrderBillOptions> = {},
): OrderBillOptions {
  return {
    chargeTax: chargesTax(business.gst_scheme),
    roundOff: business.round_off_enabled,
    isInterState: false,
    discount: order.discount,
    serviceChargePercent: order.service_charge_percent,
    // Online orders (lib/channels): app orders and own deliveries. Set only when they apply.
    ...(order.tax_by_operator === true ? { taxByOperator: true } : {}),
    ...(Number(order.packing_charge_paise) > 0 ? { packingChargePaise: Number(order.packing_charge_paise) } : {}),
    ...(Number(order.delivery_charge_paise) > 0 ? { deliveryChargePaise: Number(order.delivery_charge_paise) } : {}),
    ...extra,
  };
}

function toQuantity(value: number | string): string {
  try {
    return new Decimal(value).toFixed();
  } catch {
    // The engine reports the bad line with its index.
    return String(value);
  }
}

function toNumber(value: number | string | null | undefined): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Clamp to 0..100 (anything unreadable is 0). */
function toPercent(value: number | string | null | undefined): number {
  return Math.min(Math.max(toNumber(value), 0), 100);
}

function clip(text: string, suffix = ""): string {
  const room = DESCRIPTION_MAX - suffix.length;
  const body = text.length > room ? text.slice(0, room).trimEnd() : text;
  return `${body}${suffix}`;
}

function percentLabel(percent: number): string {
  return new Decimal(percent).toDecimalPlaces(2).toString();
}

/** A line not in the product list, built the way `addManualItem` builds one. */
function manualLine(
  line: {
    description: string;
    quantity: string;
    unitPricePaise: number;
    gstRate: number;
    priceIncludesTax: boolean;
    hsnCode: string | null;
    unitCode: string;
  },
  chargeTax: boolean,
): OrderBillLine {
  return {
    product_id: null,
    description: line.description,
    hsn_code: line.hsnCode || null,
    quantity: line.quantity,
    unit_code: line.unitCode,
    unit_price_paise: line.unitPricePaise,
    price_includes_tax: chargeTax ? line.priceIncludesTax : true,
    discount_paise: 0,
    gst_rate: chargeTax ? line.gstRate : 0,
    cess_rate: 0,
  };
}

function pricedModifiers(item: Pick<BillItem, "modifiers">): ItemModifier[] {
  return (item.modifiers ?? []).filter((m) => Number.isInteger(m.price_paise) && m.price_paise > 0);
}

/** Dish plus priced add-ons, before any discount: what the item would cost. */
function itemValuePaise(item: BillItem): Paise {
  const quantity = toQuantity(item.quantity);
  return pricedModifiers(item).reduce(
    (sum, m) => sum + lineGross(quantity, m.price_paise),
    lineGross(quantity, item.unit_price_paise),
  );
}

/** A discount as paise of `basePaise` (a % of it, or the fixed amount), never more than the base. */
function discountOn(discount: OrderDiscount, basePaise: Paise): Paise {
  if (discount.kind === "percent") return Math.min(percentOf(basePaise, toPercent(discount.percent)), basePaise);
  const amount = Number.isFinite(discount.paise) ? Math.max(Math.floor(discount.paise), 0) : 0;
  return Math.min(amount, basePaise);
}

/**
 * The discount on this bill when split bills have discounts of their own: the
 * bill's own discount, or its share of the order discount (a fixed amount is
 * shared between the bills without one). The whole order (no bill number) is
 * the sum over its bills.
 */
function resolveWithBillDiscounts(
  discount: OrderDiscount | null | undefined,
  basePaise: Paise,
  billNo: number | null | undefined,
  billable: readonly BillItem[],
  billDiscounts: NonNullable<OrderBillOptions["billDiscounts"]>,
): Paise {
  if (basePaise <= 0) return 0;
  const bases = new Map<number, Paise>();
  for (const item of billable) {
    if (item.is_comp) continue;
    bases.set(item.bill_no, (bases.get(item.bill_no) ?? 0) + itemValuePaise(item));
  }
  const numbers = [...bases.keys()].sort((a, b) => a - b);
  const sharing = numbers.filter((n) => !billDiscounts[n]);
  const shareOf = (n: number): Paise => {
    if (!discount) return 0;
    const base = bases.get(n) ?? 0;
    if (discount.kind === "percent") return discountOn(discount, base);
    const pool = sharing.reduce((sum, b) => sum + (bases.get(b) ?? 0), 0);
    const amount = Number.isFinite(discount.paise) ? Math.max(Math.floor(discount.paise), 0) : 0;
    const shares = allocateProportionally(Math.min(amount, pool), sharing.map((b) => bases.get(b) ?? 0));
    const index = sharing.indexOf(n);
    return index < 0 ? 0 : Math.min(shares[index], base);
  };
  const onBill = (n: number): Paise => {
    const own = billDiscounts[n];
    return own ? discountOn(own, bases.get(n) ?? 0) : shareOf(n);
  };
  if (billNo === null || billNo === undefined) {
    return Math.min(numbers.reduce((sum, n) => sum + onBill(n), 0), basePaise);
  }
  return Math.min(onBill(billNo), basePaise);
}

/** The order discount that falls on this bill, in paise, never more than the bill's food value. */
function resolveBillDiscount(
  discount: OrderDiscount | null | undefined,
  basePaise: Paise,
  billNo: number | null | undefined,
  billable: readonly BillItem[],
  billDiscounts?: OrderBillOptions["billDiscounts"],
): Paise {
  if (billDiscounts && Object.values(billDiscounts).some((d) => !!d)) {
    return resolveWithBillDiscounts(discount, basePaise, billNo, billable, billDiscounts);
  }
  if (!discount || basePaise <= 0) return 0;
  if (discount.kind === "percent") {
    return Math.min(percentOf(basePaise, toPercent(discount.percent)), basePaise);
  }
  const amount = Number.isFinite(discount.paise) ? Math.max(Math.floor(discount.paise), 0) : 0;
  if (billNo === null || billNo === undefined) return Math.min(amount, basePaise);

  // Split bills share a fixed discount in proportion to their food value, so the
  // parts always add up to the order's discount.
  const bases = new Map<number, Paise>();
  for (const item of billable) {
    if (item.is_comp) continue;
    bases.set(item.bill_no, (bases.get(item.bill_no) ?? 0) + itemValuePaise(item));
  }
  const numbers = [...bases.keys()].sort((a, b) => a - b);
  const orderBase = numbers.reduce((sum, n) => sum + (bases.get(n) ?? 0), 0);
  const shares = allocateProportionally(
    Math.min(amount, orderBase),
    numbers.map((n) => bases.get(n) ?? 0),
  );
  const index = numbers.indexOf(billNo);
  return index < 0 ? 0 : Math.min(shares[index], basePaise);
}

function engineLines(lines: readonly OrderBillLine[]) {
  return lines.map((l) => ({
    quantity: l.quantity,
    unitPricePaise: l.unit_price_paise,
    priceIncludesTax: l.price_includes_tax,
    discountPaise: l.discount_paise,
    gstRate: l.gst_rate,
    cessRate: l.cess_rate,
  }));
}

const SERVED_SUFFIX = " (served)";

/** A shelf item served at the table (restaurant service), not handed over as goods. */
export function isServedShelf(item: Pick<BillItem, "is_shelf" | "restaurant_service">): boolean {
  return !!item.is_shelf && !!item.restaurant_service;
}

/** The item with the GST rate it is billed at (a served shelf item: the restaurant rate). */
function servedRate<T extends BillItem>(item: T, opts: Pick<OrderBillOptions, "restaurantServiceGstRate">): T {
  return isServedShelf(item) ? { ...item, gst_rate: toNumber(opts.restaurantServiceGstRate ?? RESTAURANT_SERVICE_GST_RATE) } : item;
}

/** Put the item's facts (waiter, restaurant service) on the lines it made, from index `from`. */
function tagLines(lines: OrderBillLine[], from: number, item: BillItem, servedShelf: boolean): void {
  const servedBy = typeof item.served_by === "string" && item.served_by ? item.served_by : null;
  if (!servedBy && !servedShelf) return;
  for (let i = from; i < lines.length; i++) {
    lines[i].meta = { ...(servedBy ? { served_by: servedBy } : {}), ...(servedShelf ? { restaurant_service: true as const } : {}) };
  }
}

/**
 * Turn order items into invoice lines and totals. Feed `lines` and `totals`
 * straight into the sale payload (with `bill_discount_paise: 0`) and post it
 * with the same `chargeTax`, `roundOff` and inter-state flag: the server's
 * recomputation then matches to the paisa. Throws `GstEngineError` for data the
 * engine rejects (it cannot happen for rows the database accepted).
 */
export function computeOrderBill(items: readonly BillItem[], opts: OrderBillOptions): OrderBill {
  const { chargeTax, roundOff } = opts;
  const isInterState = opts.isInterState ?? false;
  const billNo = opts.billNo ?? null;
  const billable = items.filter(isBillableItem);
  const selected = billNo === null ? billable : billable.filter((i) => i.bill_no === billNo);

  const lines: OrderBillLine[] = [];
  const sources: BillLineSource[] = [];
  let compCount = 0;
  let compValuePaise = 0;

  for (const item of selected) {
    const quantity = toQuantity(item.quantity);
    const servedShelf = isServedShelf(item);
    const description = withShareLabel(itemDisplayName(item), item.is_comp ? null : item.share_parts) + (servedShelf ? SERVED_SUFFIX : "");
    // A shelf item served at the table is restaurant service: SAC 996331 at the restaurant rate.
    const gstRate = servedShelf ? toNumber(opts.restaurantServiceGstRate ?? RESTAURANT_SERVICE_GST_RATE) : toNumber(item.gst_rate);
    const hsnCode = servedShelf ? SERVICE_CHARGE_SAC : item.hsn_code;
    const firstLine = lines.length;

    if (item.is_comp) {
      compCount += 1;
      compValuePaise += itemValuePaise(item);
      lines.push(
        manualLine(
          {
            description: clip(description, COMP_SUFFIX),
            quantity,
            unitPricePaise: 0,
            gstRate,
            priceIncludesTax: item.price_includes_tax,
            hsnCode,
            unitCode: item.unit_code,
          },
          chargeTax,
        ),
      );
      sources.push({ kind: "comp", itemId: item.id });
      tagLines(lines, firstLine, item, servedShelf);
      continue;
    }

    if (item.product_id) {
      lines.push({
        product_id: item.product_id,
        description: clip(description),
        hsn_code: hsnCode || null,
        quantity,
        unit_code: item.unit_code,
        unit_price_paise: item.unit_price_paise,
        price_includes_tax: item.price_includes_tax,
        discount_paise: 0,
        gst_rate: gstRate,
        cess_rate: toNumber(item.cess_rate),
      });
    } else {
      // An open item typed in by staff: already a manual line.
      lines.push(
        manualLine(
          {
            description: clip(description),
            quantity,
            unitPricePaise: item.unit_price_paise,
            gstRate,
            priceIncludesTax: item.price_includes_tax,
            hsnCode,
            unitCode: item.unit_code,
          },
          chargeTax,
        ),
      );
    }
    sources.push({ kind: "dish", itemId: item.id });

    for (const modifier of pricedModifiers(item)) {
      lines.push(
        manualLine(
          {
            description: clip(`+ ${modifier.name.trim()}`),
            quantity,
            unitPricePaise: modifier.price_paise,
            gstRate,
            priceIncludesTax: item.price_includes_tax,
            hsnCode,
            unitCode: MANUAL_LINE_UNIT,
          },
          chargeTax,
        ),
      );
      sources.push({ kind: "addon", itemId: item.id });
    }
    tagLines(lines, firstLine, item, servedShelf);
  }

  // ── Order discount → line discounts over the food lines (comps weigh nothing) ──
  const weights = lines.map((l, i) => (sources[i].kind === "comp" ? 0 : lineGross(l.quantity, l.unit_price_paise)));
  const subtotalPaise = weights.reduce((sum, w) => sum + w, 0);
  const discountPaise = resolveBillDiscount(opts.discount, subtotalPaise, billNo, billable, opts.billDiscounts);
  allocateProportionally(discountPaise, weights).forEach((share, i) => {
    lines[i].discount_paise = share;
  });

  // ── Wave 3: a coupon on what is left of the food and shelf lines (free dishes weigh nothing) ──
  let couponPaise = 0;
  let couponProblem: string | null = null;
  if (opts.coupon) {
    const spread = spreadCoupon(
      opts.coupon,
      lines.map((l, i) => (sources[i].kind === "comp" ? 0 : weights[i] - l.discount_paise)),
    );
    couponProblem = couponShortMessage(opts.coupon, spread);
    if (spread.ok) {
      couponPaise = spread.paise;
      lines.forEach((l, i) => {
        if (sources[i].kind === "comp") return;
        l.discount_paise += spread.shares[i];
        l.meta = { ...(l.meta ?? {}), coupon_paise: spread.shares[i] };
      });
    }
  }

  // ── Service charge on the discounted taxable food value (shelf goods are not served: none on them) ──
  let serviceChargePaise = 0;
  const servicePercent = toPercent(opts.serviceChargePercent);
  // Shelf goods served at the table are restaurant service: they count as food here.
  const shelfIds = new Set(selected.filter((i) => i.is_shelf && !isServedShelf(i)).map((i) => i.id));
  const foodLines = lines.filter((_, i) => !shelfIds.has(sources[i].itemId ?? ""));
  if (servicePercent > 0 && subtotalPaise > 0 && foodLines.length > 0) {
    const food = computeInvoice({ lines: engineLines(foodLines), chargeTax, isInterState, roundOff: false });
    serviceChargePaise = percentOf(food.taxablePaise, servicePercent);
    if (serviceChargePaise > 0) {
      lines.push(
        manualLine(
          {
            description: `Service charge (${percentLabel(servicePercent)}%)`,
            quantity: "1",
            unitPricePaise: serviceChargePaise,
            gstRate: toNumber(opts.serviceChargeGstRate ?? serviceChargeGstRateFor(selected.filter((i) => !shelfIds.has(i.id)).map((i) => servedRate(i, opts)))),
            priceIncludesTax: false,
            hsnCode: SERVICE_CHARGE_SAC,
            unitCode: MANUAL_LINE_UNIT,
          },
          chargeTax,
        ),
      );
      sources.push({ kind: "service_charge", itemId: null });
    }
  }

  // ── Packing / delivery charges: on the first bill with items, never discounted, taxed like the food ──
  let chargesPaise = 0;
  const foodItems = selected.filter((i) => !shelfIds.has(i.id)).map((i) => servedRate(i, opts));
  const firstBill = billNumbers(billable)[0];
  if (selected.length > 0 && (billNo === null || billNo === firstBill)) {
    // A menu priced with GST inside gets its charges the same way (₹30 delivery is ₹30 to the guest).
    const inclusive = foodItems.length > 0 && foodItems.every((i) => i.price_includes_tax);
    for (const charge of ORDER_CHARGES) {
      const paise = Math.max(Math.floor(toNumber(opts[charge.key])), 0);
      if (paise <= 0) continue;
      lines.push(
        manualLine(
          {
            description: charge.description,
            quantity: "1",
            unitPricePaise: paise,
            gstRate: serviceChargeGstRateFor(foodItems),
            priceIncludesTax: inclusive,
            hsnCode: SERVICE_CHARGE_SAC,
            unitCode: MANUAL_LINE_UNIT,
          },
          chargeTax,
        ),
      );
      sources.push({ kind: "charge", itemId: null });
      chargesPaise += paise;
    }
  }

  // ── Section 9(5): the app pays GST on restaurant service; packed shelf goods keep their own GST ──
  const operatorTaxed = lines.map((line, i) => {
    if (!opts.taxByOperator) return false;
    const goods = line.product_id !== null && shelfIds.has(sources[i].itemId ?? "");
    if (goods) return false;
    line.gst_rate = 0;
    line.cess_rate = 0;
    return true;
  });

  const computed = computeInvoice({
    lines: engineLines(lines),
    billDiscountPaise: 0,
    chargeTax,
    isInterState,
    roundOff,
  });

  return {
    lines,
    sources,
    totals: {
      subtotalPaise: computed.subtotalPaise,
      discountPaise: computed.discountPaise,
      taxablePaise: computed.taxablePaise,
      cgstPaise: computed.cgstPaise,
      sgstPaise: computed.sgstPaise,
      igstPaise: computed.igstPaise,
      cessPaise: computed.cessPaise,
      roundOffPaise: computed.roundOffPaise,
      totalPaise: computed.totalPaise,
    },
    computed,
    subtotalPaise,
    discountPaise,
    serviceChargePaise,
    taxPaise: computed.taxPaise,
    compCount,
    compValuePaise,
    itemCount: selected.length,
    chargesPaise,
    operatorTaxed,
    couponPaise,
    coupon: opts.coupon && couponPaise > 0 ? { id: opts.coupon.id, code: opts.coupon.code } : null,
    couponProblem,
  };
}
