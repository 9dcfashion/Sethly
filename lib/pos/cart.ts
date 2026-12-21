/**
 * POS cart logic. Pure functions only (no React, no network, no storage), so
 * the online POS, the offline POS and the unit tests all run the same code.
 * Every function returns a new cart; nothing is mutated.
 */
import {
  GstEngineError,
  chargesTax,
  computeInvoice,
  discountPercent,
  isInterState,
  isRestaurantServiceCode,
  lineGross,
  normaliseMobile,
  outletRestaurantRate,
  percentOf,
  resolveDocumentType,
  resolvePlaceOfSupply,
  sellerStateCode,
  stateLabel,
  summariseByRate,
  validateGstin,
  type DocumentType,
  type GstScheme,
  type InvoiceTotals,
  type PlaceOfSupplySource,
  type RateSummaryRow,
} from "@/lib/gst";
import { clearanceFor, type ClearanceMatch } from "@/lib/clearance/rules";
import { Decimal, formatINR, formatQty } from "@/lib/money";
import { applyRetailPricing } from "@/lib/retail/pricing";
import { offerPayload, syncRetailLine } from "@/lib/retail/catalog";
import { serialIssue } from "@/lib/trade/serials";
import { istDateString } from "@/lib/dates";
import { couponShortMessage, spreadCoupon } from "@/lib/coupons/engine";
import { syncBatchLine, withPickedBatch } from "./stock-lines";
import type { SaleInput } from "@/lib/validation/sales";
import type {
  CartCustomer,
  CartIssue,
  CartLine,
  CartResult,
  CartState,
  CatalogProduct,
  Discount,
  ManualItemInput,
  PaymentEntry,
  PosContext,
  PosCustomer,
} from "./types";

export const NO_DISCOUNT: Discount = { kind: "amount", paise: 0 };
export const MAX_QUANTITY = 999_999_999;
export const MAX_LINES = 300;

// ── Context ─────────────────────────────────────────────────────────────────

/**
 * The seller side of the tax position, worked out exactly like the server does
 * in lib/sales/post.ts (an unregistered business ignores any GSTIN on file).
 */
export function buildPosContext(args: {
  business: {
    gst_scheme: GstScheme;
    gstin: string | null;
    round_off_enabled: boolean;
    bos_for_exempt_only: boolean;
    allow_negative_stock: boolean;
  };
  outlet: { id: string; gstin: string | null; state_code: string; restaurant_gst_rate?: number | string | null };
  canDiscount: boolean;
  maxDiscountPercent: number;
  canOverridePrice: boolean;
}): PosContext {
  const { business, outlet } = args;
  const usesGstin = business.gst_scheme !== "unregistered";
  return {
    outletId: outlet.id,
    sellerStateCode: sellerStateCode({
      gstin: usesGstin ? (outlet.gstin ?? business.gstin) : null,
      state_code: outlet.state_code,
    }),
    gstScheme: business.gst_scheme,
    roundOff: business.round_off_enabled,
    bosForExemptOnly: business.bos_for_exempt_only,
    allowNegativeStock: business.allow_negative_stock,
    canDiscount: args.canDiscount,
    maxDiscountPercent: args.canDiscount ? Number(args.maxDiscountPercent) || 0 : 0,
    canOverridePrice: args.canOverridePrice,
    restaurantGstRate: outletRestaurantRate(outlet),
  };
}

// ── Cart basics ─────────────────────────────────────────────────────────────

export function emptyCart(clientUuid: string): CartState {
  return {
    clientUuid,
    lines: [],
    billDiscount: NO_DISCOUNT,
    supplyType: "b2c",
    customer: null,
    deliveryStateCode: null,
    placeOfSupplyOverride: null,
    notes: "",
  };
}

export function isCartEmpty(cart: CartState): boolean {
  return cart.lines.length === 0;
}

/** True when clearing the cart would lose something the cashier entered. */
export function hasUnsavedWork(cart: CartState): boolean {
  return cart.lines.length > 0 || cart.customer !== null;
}

const ok = (cart: CartState): CartResult => ({ ok: true, cart });
const fail = (error: string): CartResult => ({ ok: false, error });

/**
 * Parse a quantity typed by the cashier. Whole numbers only unless the unit
 * allows decimals; never more than 3 decimal places. Returns a plain decimal
 * string ("2", "0.25") or an error message.
 */
export function parseQuantity(
  input: string | number,
  allowDecimal: boolean,
): { ok: true; quantity: string } | { ok: false; error: string } {
  let d: Decimal;
  try {
    d = new Decimal(typeof input === "string" ? input.trim() : input);
  } catch {
    return { ok: false, error: "Enter a valid quantity" };
  }
  if (!d.isFinite() || d.lessThanOrEqualTo(0)) return { ok: false, error: "Quantity must be more than zero" };
  if (d.greaterThan(MAX_QUANTITY)) return { ok: false, error: "Quantity is too large" };
  if (!allowDecimal && !d.isInteger()) return { ok: false, error: "This item is sold in whole units only" };
  if (d.decimalPlaces() > 3) return { ok: false, error: "Quantity can have at most 3 decimal places" };
  return { ok: true, quantity: d.toFixed() };
}

function findLine(cart: CartState, key: string): CartLine | undefined {
  return cart.lines.find((l) => l.key === key);
}

function replaceLine(cart: CartState, line: CartLine): CartState {
  return { ...cart, lines: cart.lines.map((l) => (l.key === line.key ? line : l)) };
}

/** True when the line asks for more than the outlet has (only knowable for tracked items with known stock). */
export function exceedsStock(line: Pick<CartLine, "trackInventory" | "stock" | "quantity"> & Pick<Partial<CartLine>, "fulfil">): boolean {
  // Handed over at another outlet: this outlet's shelf is not used (lib/pos/stock-lines).
  if (line.fulfil) return false;
  return line.trackInventory && line.stock !== null && new Decimal(line.quantity).greaterThan(line.stock);
}

/**
 * What is left, in the product's own unit: a box line's stock is a fraction of
 * a box ("0.583 in stock" for 7 biscuit packs, D08), so it is shown in pieces.
 */
export function stockLeft(line: Pick<CartLine, "stock" | "unitFactor">): string {
  const left = Math.max(line.stock ?? 0, 0);
  const factor = line.unitFactor && line.unitFactor !== 1 ? line.unitFactor : 1;
  return new Decimal(left).times(factor).toDecimalPlaces(factor === 1 ? 3 : 2).toFixed();
}

/** The badge on a line that asks for more than the outlet has. */
export function stockShortLabel(line: Pick<CartLine, "stock" | "unitFactor">): string {
  return (line.stock ?? 0) > 0 ? `Only ${formatQty(stockLeft(line))} in stock` : "Out of stock";
}

function stockError(line: CartLine, ctx: PosContext): string | null {
  if (ctx.allowNegativeStock || !exceedsStock(line)) return null;
  const left = Math.max(line.stock ?? 0, 0);
  if (left > 0 && line.unitFactor && line.unitFactor !== 1) {
    return `Not enough stock for "${line.name}": ${stockLeft(line)} left, ${new Decimal(line.quantity).times(line.unitFactor).toFixed()} needed`;
  }
  return left > 0
    ? `Only ${new Decimal(left).toFixed()} ${line.unitCode} of "${line.name}" in stock`
    : `"${line.name}" is out of stock`;
}

export function lineFromProduct(product: CatalogProduct, quantity: string, clearance: ClearanceMatch | null = null): CartLine {
  return {
    key: product.id,
    productId: product.id,
    name: product.name,
    sku: product.sku,
    barcode: product.barcode,
    hsnCode: product.hsn_code,
    unitCode: product.unit_code,
    allowDecimal: product.allow_decimal,
    gstRate: Number(product.gst_rate) || 0,
    cessRate: Number(product.cess_rate) || 0,
    // D09: a price with fractions of a paisa (₹2.0627 a tablet) is billed exactly; line amounts stay whole paise.
    listPricePaise: product.sale_price_exact_paise ?? product.sale_price_paise,
    unitPricePaise: product.sale_price_exact_paise ?? product.sale_price_paise,
    priceIncludesTax: product.price_includes_tax,
    trackInventory: product.track_inventory,
    stock: product.stock,
    mrpPaise: product.mrp_paise ?? null,
    quantity,
    // A timed clearance rule (e.g. 50 % off after 8:30 pm) puts its discount on the line by itself.
    discount: clearance ? { kind: "percent", percent: clearance.percent } : NO_DISCOUNT,
    ...(clearance ? { clearance: { percent: clearance.percent, label: clearance.label } } : {}),
    // Retail extras (lib/retail): offers by category, the clothing slab, box/pack sizes.
    categoryId: product.category_id ?? null,
    styleId: product.style_id ?? null,
    gstSlab: product.gst_slab ?? null,
    baseGstRate: Number(product.gst_rate) || 0,
    packs: product.packs,
    ownStock: product.stock,
    ...(product.requires_prescription ? { requiresPrescription: true } : {}),
  };
}

/**
 * The part of the line discounts that clearance rules gave: it does not count against the
 * cashier's limit. On a line that also has an offer, clearance is the % of what the offer left.
 */
function clearanceDiscountPaise(lines: readonly CartLine[], lineDiscountsPaise: readonly number[]): number {
  return lines.reduce((sum, l, i) => {
    if (!l.clearance) return sum;
    const gross = lineGrossPaise(l);
    const offer = Math.min(Math.max(l.offerDiscountPaise ?? 0, 0), gross);
    return sum + Math.min(Math.max((lineDiscountsPaise[i] ?? 0) - offer, 0), percentOf(gross - offer, l.clearance.percent));
  }, 0);
}

/**
 * Add a product, or increase its quantity when it is already on the bill
 * (scanning the same barcode twice gives one line with quantity 2).
 */
export function addProduct(cart: CartState, product: CatalogProduct, ctx: PosContext, quantity: string | number = 1): CartResult {
  const parsed = parseQuantity(quantity, product.allow_decimal);
  if (!parsed.ok) return fail(parsed.error);

  // The product's own line (a box line or a weighed line of the same product has another key).
  const existing = cart.lines.find((l) => l.key === product.id);
  if (existing) {
    const next = parseQuantity(new Decimal(existing.quantity).plus(parsed.quantity).toFixed(), existing.allowDecimal);
    if (!next.ok) return fail(next.error);
    const line = { ...existing, quantity: next.quantity };
    const error = stockError(line, ctx);
    return error ? fail(error) : ok(replaceLine(cart, line));
  }

  if (cart.lines.length >= MAX_LINES) return fail(`A bill can have at most ${MAX_LINES} lines`);
  // Pharmacy till: the first-expiry batch that is not expired, at no more than its MRP.
  let line = withPickedBatch(
    lineFromProduct(product, parsed.quantity, clearanceFor(ctx.clearance, product.id, ctx.now?.() ?? new Date())),
    product,
    istDateString(ctx.now?.() ?? new Date()),
  );
  // Food (SAC 996331) is taxed at this outlet's restaurant rate when it has one (D19).
  const outletRate = ctx.restaurantGstRate ?? null;
  if (outletRate !== null && isRestaurantServiceCode(product.hsn_code)) line = { ...line, gstRate: outletRate, baseGstRate: outletRate };
  const error = stockError(line, ctx);
  return error ? fail(error) : ok({ ...cart, lines: [...cart.lines, line] });
}

/** True for an item typed in at the counter (not in the product list). */
export function isManualLine(line: Pick<CartLine, "productId">): boolean {
  return line.productId === null;
}

/**
 * Add an item that is not in the product list (nothing in inventory for it).
 * Its price is whatever the cashier types, so it never counts as a price
 * override, and it moves no stock. A new manual line is always a separate row.
 */
export function addManualItem(cart: CartState, input: ManualItemInput, ctx: PosContext): CartResult {
  const name = input.name.trim().replace(/\s+/g, " ");
  if (!name) return fail("Enter the item name");
  if (name.length > 200) return fail("The item name is too long");
  if (!Number.isInteger(input.unitPricePaise) || input.unitPricePaise <= 0) return fail("Enter a price more than zero");
  if (input.unitPricePaise > 99_99_99_999) return fail("The price is too large");
  const parsed = parseQuantity(input.quantity, input.allowDecimal);
  if (!parsed.ok) return fail(parsed.error);
  const chargesTax = ctx.gstScheme === "regular";
  const gstRate = chargesTax ? Number(input.gstRate) : 0;
  if (!Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100) return fail("Select the GST rate");
  const hsn = input.hsnCode.trim();
  if (hsn && !/^(\d{4}|\d{6}|\d{8})$/.test(hsn)) return fail("HSN must be 4, 6 or 8 digits");
  if (!/^[A-Z]{2,4}$/.test(input.unitCode)) return fail("Select a unit");
  if (cart.lines.some((l) => l.key === input.key)) return fail("That item is already on the bill");
  if (cart.lines.length >= MAX_LINES) return fail(`A bill can have at most ${MAX_LINES} lines`);

  const line: CartLine = {
    key: input.key,
    productId: null,
    name,
    sku: null,
    barcode: null,
    hsnCode: hsn || null,
    unitCode: input.unitCode,
    allowDecimal: input.allowDecimal,
    gstRate,
    cessRate: 0,
    listPricePaise: input.unitPricePaise,
    unitPricePaise: input.unitPricePaise,
    priceIncludesTax: chargesTax ? input.priceIncludesTax : true,
    trackInventory: false,
    stock: null,
    quantity: parsed.quantity,
    discount: NO_DISCOUNT,
  };
  return ok({ ...cart, lines: [...cart.lines, line] });
}

export function setQuantity(cart: CartState, key: string, quantity: string | number, ctx: PosContext): CartResult {
  const line = findLine(cart, key);
  if (!line) return fail("That item is no longer on the bill");
  const parsed = parseQuantity(quantity, line.allowDecimal);
  if (!parsed.ok) return fail(parsed.error);
  const next = { ...line, quantity: parsed.quantity };
  // Lowering a quantity is always allowed, even when the line is already above stock.
  if (new Decimal(parsed.quantity).greaterThan(line.quantity)) {
    const error = stockError(next, ctx);
    if (error) return fail(error);
  }
  return ok(replaceLine(cart, next));
}

/** Plus / minus buttons and keys. Going down to zero is refused: use remove instead. */
export function changeQuantity(cart: CartState, key: string, delta: number, ctx: PosContext): CartResult {
  const line = findLine(cart, key);
  if (!line) return fail("That item is no longer on the bill");
  const next = new Decimal(line.quantity).plus(delta);
  if (next.lessThanOrEqualTo(0)) return fail("Quantity cannot go below one. Remove the item instead.");
  return setQuantity(cart, key, next.toFixed(), ctx);
}

export function removeLine(cart: CartState, key: string): CartState {
  return { ...cart, lines: cart.lines.filter((l) => l.key !== key) };
}

/**
 * "Undo" after removing a line: put it back where it was. Does nothing (returns
 * the same cart) when the bill has changed since (saved, cleared or held: a
 * different `clientUuid`), when that item is already back on the bill, or when
 * the bill is full.
 */
export function restoreLine(cart: CartState, removed: { clientUuid: string; line: CartLine; index: number }): CartState {
  if (cart.clientUuid !== removed.clientUuid) return cart;
  if (cart.lines.some((l) => l.key === removed.line.key) || cart.lines.length >= MAX_LINES) return cart;
  const lines = [...cart.lines];
  lines.splice(Math.min(Math.max(removed.index, 0), lines.length), 0, removed.line);
  return { ...cart, lines };
}

/** Change the price charged for a line. Needs `sales.price_override`, except for manual items. */
export function setUnitPrice(cart: CartState, key: string, unitPricePaise: number, ctx: PosContext): CartResult {
  const line = findLine(cart, key);
  if (!line) return fail("That item is no longer on the bill");
  if (!Number.isInteger(unitPricePaise) || unitPricePaise < 0) return fail("Enter a valid price");
  if (unitPricePaise === line.unitPricePaise) return ok(cart);
  // A manual item has no list price to protect: the cashier sets it.
  if (isManualLine(line)) {
    if (unitPricePaise <= 0) return fail("Enter a price more than zero");
    return ok(replaceLine(cart, { ...line, unitPricePaise, listPricePaise: unitPricePaise }));
  }
  if (!ctx.canOverridePrice) return fail("You are not allowed to change prices");
  return ok(replaceLine(cart, { ...line, unitPricePaise }));
}

// ── Discounts ───────────────────────────────────────────────────────────────

export function isDiscountSet(discount: Discount): boolean {
  return discount.kind === "amount" ? discount.paise > 0 : discount.percent > 0;
}

function checkDiscountShape(discount: Discount): string | null {
  if (discount.kind === "amount") {
    return Number.isInteger(discount.paise) && discount.paise >= 0 ? null : "Enter a valid discount amount";
  }
  return Number.isFinite(discount.percent) && discount.percent >= 0 && discount.percent <= 100
    ? null
    : "Discount must be between 0% and 100%";
}

/** A discount in paise against `basePaise`, never more than the base itself. */
export function resolveDiscount(discount: Discount, basePaise: number): number {
  const paise = discount.kind === "amount" ? discount.paise : percentOf(basePaise, discount.percent);
  return Math.min(Math.max(paise, 0), Math.max(basePaise, 0));
}

export function lineGrossPaise(line: Pick<CartLine, "quantity" | "unitPricePaise">): number {
  return lineGross(line.quantity, line.unitPricePaise);
}

/** Offer share (worked out by lib/retail/pricing) plus the cashier's discount on what is left. */
export function lineDiscountPaise(line: Pick<CartLine, "quantity" | "unitPricePaise" | "discount" | "offerDiscountPaise">): number {
  const gross = lineGrossPaise(line);
  const offer = Math.min(Math.max(line.offerDiscountPaise ?? 0, 0), gross);
  return offer + resolveDiscount(line.discount, gross - offer);
}

/** The discount this cart may carry: the role's limit, or more with a manager's approval. */
export function discountLimitFor(cart: Pick<CartState, "discountApproval">, ctx: Pick<PosContext, "canDiscount" | "maxDiscountPercent">) {
  const approved = cart.discountApproval?.percent ?? 0;
  return {
    canDiscount: ctx.canDiscount || approved > 0,
    maxPercent: Math.max(ctx.canDiscount ? ctx.maxDiscountPercent : 0, approved),
  };
}

/** The bill's total discount (in % of the bill) if this bill discount were applied. */
export function proposedDiscountPercent(cart: CartState, discount: Discount, ctx: PosContext): number {
  // The figure the limit and a manager's approval are compared with (offers and clearance left out).
  return computeCart({ ...cart, billDiscount: discount }, ctx).limitDiscountPercent;
}

/** The discount in rupees (offers and clearance left out) if this bill discount were applied: what the manager approves. */
export function proposedDiscountPaise(cart: CartState, discount: Discount, ctx: PosContext): number {
  return computeCart({ ...cart, billDiscount: discount }, ctx).limitDiscountPaise;
}

/**
 * "The bill grew": above the cashier's own limit, the discount is now more rupees than the manager
 * approved. Null when the approval still covers it (or the cashier's own limit does).
 */
export function approvalCapError(
  cart: Pick<CartState, "discountApproval">,
  summary: Pick<CartSummary, "limitDiscountPaise" | "limitDiscountPercent">,
  ctx: Pick<PosContext, "canDiscount" | "maxDiscountPercent">,
): string | null {
  const cap = cart.discountApproval?.amountPaise;
  const { limitDiscountPaise } = summary;
  if (cap === null || cap === undefined || limitDiscountPaise <= cap) return null;
  if (summary.limitDiscountPercent <= (ctx.canDiscount ? ctx.maxDiscountPercent : 0)) return null;
  return `The discount is now ${formatINR(limitDiscountPaise)}, more than the ${formatINR(cap)} the manager approved. Open the discount (F8) and tap Ask again.`;
}

function discountLimitError(cart: CartState, ctx: PosContext): string | null {
  const summary = computeCart(cart, ctx);
  if (summary.limitDiscountPaise === 0) return null;
  const limit = discountLimitFor(cart, ctx);
  if (!limit.canDiscount) return "You are not allowed to give discounts";
  if (summary.limitDiscountPercent > limit.maxPercent) {
    return `Discount of ${summary.limitDiscountPercent}% is above your limit of ${limit.maxPercent}%`;
  }
  return approvalCapError(cart, summary, ctx);
}

/** Line discount as an amount or a percentage. Refused when the bill would go over the role's limit. */
export function setLineDiscount(cart: CartState, key: string, discount: Discount, ctx: PosContext): CartResult {
  const line = findLine(cart, key);
  if (!line) return fail("That item is no longer on the bill");
  const shape = checkDiscountShape(discount);
  if (shape) return fail(shape);
  if (discount.kind === "amount" && discount.paise > lineGrossPaise(line) - Math.min(line.offerDiscountPaise ?? 0, lineGrossPaise(line))) {
    return fail("Discount cannot be more than the line amount");
  }
  const next = replaceLine(cart, { ...line, discount });
  const error = isDiscountSet(discount) ? discountLimitError(next, ctx) : null;
  return error ? fail(error) : ok(next);
}

/** Bill-level discount, spread across the lines by the tax engine. */
export function setBillDiscount(cart: CartState, discount: Discount, ctx: PosContext): CartResult {
  const shape = checkDiscountShape(discount);
  if (shape) return fail(shape);
  const net = cart.lines.reduce((sum, l) => sum + lineGrossPaise(l) - lineDiscountPaise(l), 0);
  if (discount.kind === "amount" && discount.paise > net) return fail("Discount cannot be more than the bill amount");
  const next = { ...cart, billDiscount: discount };
  const error = isDiscountSet(discount) ? discountLimitError(next, ctx) : null;
  return error ? fail(error) : ok(next);
}

// ── Customer and place of supply ────────────────────────────────────────────

export function customerFromRecord(c: PosCustomer): CartCustomer {
  return {
    id: c.id,
    name: c.name ?? "",
    phone: c.phone ?? "",
    email: c.email ?? "",
    gstin: c.gstin ?? "",
    address: c.address ?? "",
    pincode: c.pincode ?? "",
    state_code: c.state_code ?? "",
    whatsapp_opt_in: !!c.whatsapp_opt_in,
    ...(c.bought_by ? { bought_by: c.bought_by } : {}),
  };
}

/** A walk-in whose details are only printed on this bill (no customer record). */
export function walkInCustomer(details: Partial<Omit<CartCustomer, "id">> = {}): CartCustomer {
  return {
    id: null,
    name: details.name ?? "",
    phone: details.phone ?? "",
    email: details.email ?? "",
    gstin: details.gstin ?? "",
    address: details.address ?? "",
    pincode: details.pincode ?? "",
    state_code: details.state_code ?? "",
    whatsapp_opt_in: false,
  };
}

function isBlankCustomer(c: CartCustomer): boolean {
  return !c.id && ![c.name, c.phone, c.email, c.gstin, c.address, c.pincode, c.state_code].some((v) => v.trim());
}

export function setCustomer(cart: CartState, customer: CartCustomer | null): CartState {
  return { ...cart, customer: customer && !isBlankCustomer(customer) ? customer : null };
}

/**
 * Put a customer from lookup or quick-add on the bill. A record without an id
 * (typed in while offline) only prints its details on this bill: no saved customer, so no credit.
 */
export function attachCustomerRecord(cart: CartState, record: PosCustomer): CartState {
  const { id, ...details } = customerFromRecord(record);
  const next = setCustomer(cart, id ? { id, ...details } : walkInCustomer(details));
  // A buyer with a GSTIN gets a B2B tax invoice (their input tax credit); the cashier can still switch it back to B2C.
  return cart.supplyType === "b2c" && details.gstin && validateGstin(details.gstin).valid ? setSupplyType(next, "b2b") : next;
}

/** Edit fields of the customer on the bill (creates a walk-in snapshot when there is none). */
export function patchCustomer(cart: CartState, patch: Partial<Omit<CartCustomer, "id">>): CartState {
  const next = setCustomer(cart, { ...(cart.customer ?? walkInCustomer()), ...patch });
  // A GSTIN typed on the bill makes it B2B, as when the buyer is picked from the list (D26: a registered buyer
  // left on B2C lands in B2CS and loses the input tax credit). Only when the GSTIN turns valid, so the cashier
  // can still switch the bill back to B2C.
  const becameValid = patch.gstin !== undefined && validateGstin(patch.gstin).valid && !validateGstin(cart.customer?.gstin ?? "").valid;
  return cart.supplyType === "b2c" && becameValid ? setSupplyType(next, "b2b") : next;
}

export function setSupplyType(cart: CartState, supplyType: "b2c" | "b2b"): CartState {
  return { ...cart, supplyType };
}

export function setDeliveryState(cart: CartState, stateCode: string | null): CartState {
  return { ...cart, deliveryStateCode: stateCode || null };
}

export function setPlaceOfSupplyOverride(cart: CartState, override: { stateCode: string; reason: string } | null): CartState {
  return { ...cart, placeOfSupplyOverride: override && override.stateCode ? override : null };
}

export function setNotes(cart: CartState, notes: string): CartState {
  return { ...cart, notes };
}

/** What is wrong with the customer for a B2B bill, or null when it is fine. */
export function b2bCustomerError(customer: CartCustomer | null): string | null {
  if (!customer) return "A B2B bill needs a customer with a GSTIN";
  if (!customer.name.trim()) return "A B2B bill needs the customer's name";
  if (!customer.gstin.trim()) return "A B2B bill needs the customer's GSTIN";
  const parsed = validateGstin(customer.gstin);
  return parsed.valid ? null : (parsed.message ?? "The customer's GSTIN is not valid");
}

// ── Totals ──────────────────────────────────────────────────────────────────

export interface CartSummary {
  totals: InvoiceTotals;
  /** Resolved line discounts in paise, in line order. */
  lineDiscountsPaise: number[];
  billDiscountPaise: number;
  placeOfSupply: { stateCode: string; source: PlaceOfSupplySource; label: string };
  interState: boolean;
  /** False for composition and unregistered businesses: no tax rows on the bill. */
  chargeTax: boolean;
  documentType: DocumentType;
  /** Discount as a percentage of the subtotal, offers left out (offers are the shop's own prices). */
  discountPercent: number;
  /** Discount given by offers (part of totals.discountPaise). */
  offerDiscountPaise?: number;
  /** Wave 3: the coupon's amount (part of the line discounts), 0 without one or below its minimum. */
  couponPaise?: number;
  /** Wave 3: the coupon's share on each line, in line order. */
  couponShares?: number[];
  /** Wave 3: why the coupon gives nothing yet ("Add ₹35 more …"), or null. */
  couponProblem?: string | null;
  /**
   * The discount the role limit (or a manager's approval) applies to: everything except
   * what offers and clearance rules gave. post_sales_invoice checks the same figure.
   */
  limitDiscountPaise: number;
  limitDiscountPercent: number;
  rateSummary: RateSummaryRow[];
  itemCount: number;
}

/** Live totals for the cart, with the same engine and inputs the server uses to re-check the bill. */
export function computeCart(cartIn: CartState, ctx: PosContext): CartSummary {
  // Offers, full boxes first and the clothing slab (lib/retail). Idempotent: a priced cart comes back unchanged.
  const cart = applyRetailPricing(cartIn, ctx);
  const chargeTax = chargesTax(ctx.gstScheme);
  const pos = resolvePlaceOfSupply({
    sellerState: ctx.sellerStateCode,
    supplyType: cart.supplyType,
    customerGstin: cart.customer?.gstin,
    customerStateCode: cart.customer?.state_code,
    deliveryStateCode: cart.deliveryStateCode,
    overrideStateCode: cart.placeOfSupplyOverride?.stateCode,
  });
  const interState = isInterState(ctx.sellerStateCode, pos.stateCode);

  const ownLineDiscountsPaise = cart.lines.map(lineDiscountPaise);
  // Wave 3: a coupon is spread over what offers and line discounts left, before the bill discount.
  const couponSpread = cart.coupon
    ? spreadCoupon(cart.coupon, cart.lines.map((l, i) => lineGrossPaise(l) - ownLineDiscountsPaise[i]))
    : null;
  const couponShares = couponSpread?.ok ? couponSpread.shares : cart.lines.map(() => 0);
  const couponPaise = couponSpread?.ok ? couponSpread.paise : 0;
  const lineDiscountsPaise = ownLineDiscountsPaise.map((d, i) => d + couponShares[i]);
  const net = cart.lines.reduce((sum, l, i) => sum + lineGrossPaise(l) - lineDiscountsPaise[i], 0);
  const billDiscountPaise = resolveDiscount(cart.billDiscount, net);

  const totals = computeInvoice({
    lines: cart.lines.map((l, i) => ({
      quantity: l.quantity,
      unitPricePaise: l.unitPricePaise,
      priceIncludesTax: l.priceIncludesTax,
      discountPaise: lineDiscountsPaise[i],
      gstRate: l.gstRate,
      cessRate: l.cessRate,
    })),
    billDiscountPaise,
    chargeTax,
    isInterState: interState,
    roundOff: ctx.roundOff,
  });

  const offerDiscountPaise = cart.lines.reduce((sum, l, i) => sum + Math.min(l.offerDiscountPaise ?? 0, lineDiscountsPaise[i]), 0);
  // What the cashier's limit applies to: neither offers, a listed coupon nor clearance prices count.
  const limitDiscountPaise = Math.max(
    totals.discountPaise - offerDiscountPaise - couponPaise - clearanceDiscountPaise(cart.lines, ownLineDiscountsPaise),
    0,
  );

  return {
    totals,
    lineDiscountsPaise,
    billDiscountPaise,
    placeOfSupply: { ...pos, label: stateLabel(pos.stateCode) },
    interState,
    chargeTax,
    documentType: resolveDocumentType({
      scheme: ctx.gstScheme,
      lineGstRates: totals.lines.map((l) => l.gstRate),
      bosForExemptOnly: ctx.bosForExemptOnly,
    }),
    discountPercent: discountPercent(totals.discountPaise - offerDiscountPaise - couponPaise, totals.subtotalPaise),
    offerDiscountPaise,
    couponPaise,
    couponShares,
    couponProblem: cart.coupon && couponSpread ? couponShortMessage(cart.coupon, couponSpread) : null,
    limitDiscountPaise,
    limitDiscountPercent: discountPercent(limitDiscountPaise, totals.subtotalPaise),
    rateSummary: chargeTax ? summariseByRate(totals.lines) : [],
    itemCount: cart.lines.length,
  };
}

/**
 * What goes in brackets after the bill's discount: the cashier's share as a % ("5%"),
 * or "offers" when only offers gave it. Offers are not a % the cashier gave, so a bill
 * with only an offer must not read "− ₹1,000.00 (0%)".
 */
export function discountNote(summary: Pick<CartSummary, "discountPercent" | "offerDiscountPaise" | "couponPaise">): string {
  const offers = summary.offerDiscountPaise ?? 0;
  const coupon = summary.couponPaise ?? 0;
  // Wave 3: a coupon is named like an offer ("coupon", "coupon ₹50 + 2%").
  if (coupon > 0) {
    if (offers <= 0 && summary.discountPercent <= 0) return "coupon";
    return [offers > 0 ? `offers ${formatINR(offers)}` : null, `coupon ${formatINR(coupon)}`, summary.discountPercent > 0 ? `${summary.discountPercent}%` : null]
      .filter(Boolean)
      .join(" + ");
  }
  if (offers <= 0) return `${summary.discountPercent}%`;
  if (summary.discountPercent <= 0) return "offers";
  return `offers ${formatINR(offers)} + ${summary.discountPercent}%`;
}

/** Everything that would stop this bill from being posted. Empty array = ready to pay. */
export function cartIssues(cartIn: CartState, ctx: PosContext, summary: CartSummary = computeCart(cartIn, ctx)): CartIssue[] {
  const cart = applyRetailPricing(cartIn, ctx);
  const issues: CartIssue[] = [];
  if (cart.lines.length === 0) issues.push({ code: "empty", message: "Add at least one item" });

  if (cart.supplyType === "b2b") {
    const error = b2bCustomerError(cart.customer);
    if (error) issues.push({ code: "b2b_customer", message: error });
  }

  if (summary.limitDiscountPaise > 0) {
    const limit = discountLimitFor(cart, ctx);
    if (!limit.canDiscount) {
      issues.push({ code: "discount_not_allowed", message: "You are not allowed to give discounts" });
    } else if (summary.limitDiscountPercent > limit.maxPercent) {
      issues.push({
        code: "discount_over_limit",
        message: `Discount of ${summary.limitDiscountPercent}% is above your limit of ${limit.maxPercent}%`,
      });
    } else {
      // Items added after the approval: the same % is now more rupees than the manager agreed to.
      const capped = approvalCapError(cart, summary, ctx);
      if (capped) issues.push({ code: "discount_over_limit", message: capped });
    }
  }

  if (cart.placeOfSupplyOverride && cart.placeOfSupplyOverride.reason.trim().length < 3) {
    issues.push({ code: "override_reason", message: "Give a reason for changing the place of supply" });
  }

  // A composition dealer cannot supply to another state (CGST Act s.10(2)(c)).
  if (ctx.gstScheme === "composition" && summary.interState) {
    issues.push({
      code: "composition_inter_state",
      message: `Under the composition scheme you cannot sell to another state (${summary.placeOfSupply.label}). Goods handed over at your shop: set the place of supply to your own state.`,
    });
  }

  for (const line of cart.lines) {
    const error = stockError(line, ctx);
    if (error) issues.push({ code: "insufficient_stock", message: error, lineKey: line.key });
    const serials = serialIssue(line);
    if (serials) issues.push({ code: "invalid_line", message: serials, lineKey: line.key });
    if (line.unitPricePaise !== line.listPricePaise && !ctx.canOverridePrice) {
      issues.push({
        code: "price_override_denied",
        message: `You are not allowed to change the price of "${line.name}"`,
        lineKey: line.key,
      });
    }
  }
  return issues;
}

// ── Catalog refresh ─────────────────────────────────────────────────────────

/**
 * Bring cart lines up to date with a newer catalog: stock, tax rates and list
 * price. A line still at its list price follows the new price; an overridden
 * price is kept. Returns the same cart object when nothing changed.
 */
export function syncCartWithCatalog(
  cart: CartState,
  lookup: (productId: string) => CatalogProduct | undefined,
  /** Quantity sold from this device since the catalog was loaded, per product. */
  soldSinceLoad: (productId: string) => number = () => 0,
  /** The outlet's GST on food (PosContext.restaurantGstRate): food lines keep it (D19). */
  outletRate: number | null = null,
): CartState {
  let changed = false;
  const lines = cart.lines.map((line) => {
    if (line.productId === null) return line;
    const p = lookup(line.productId);
    if (!p) return line;
    const stock = p.stock === null ? null : new Decimal(p.stock).minus(soldSinceLoad(p.id)).toNumber();
    const next: CartLine = {
      ...line,
      name: p.name,
      sku: p.sku,
      barcode: p.barcode,
      hsnCode: p.hsn_code,
      unitCode: p.unit_code,
      allowDecimal: p.allow_decimal,
      gstRate: Number(p.gst_rate) || 0,
      cessRate: Number(p.cess_rate) || 0,
      listPricePaise: p.sale_price_exact_paise ?? p.sale_price_paise,
      unitPricePaise: line.unitPricePaise === line.listPricePaise ? (p.sale_price_exact_paise ?? p.sale_price_paise) : line.unitPricePaise,
      priceIncludesTax: p.price_includes_tax,
      trackInventory: p.track_inventory,
      stock,
      mrpPaise: p.mrp_paise ?? null,
    };
    // Retail fields; a box line keeps its box price and unit (lib/retail/catalog).
    syncRetailLine(next, line, p, stock);
    // Food (SAC 996331) stays at this outlet's rate, as addProduct put it (not the dish's own rate).
    if (outletRate !== null && isRestaurantServiceCode(p.hsn_code)) {
      next.gstRate = outletRate;
      next.baseGstRate = outletRate;
    }
    // Stock extras: the batch (and its price cap) and the hand-over outlet stay on the line.
    const synced = syncBatchLine(next, line, p, istDateString());
    if (line.fulfil) synced.fulfil = line.fulfil;
    if (line.meta && !synced.meta) synced.meta = line.meta;
    const keys = new Set([...Object.keys(synced), ...Object.keys(line)]) as Set<keyof CartLine>;
    const same = [...keys].every((k) => synced[k] === line[k] || (k === "batch" && JSON.stringify(synced.batch) === JSON.stringify(line.batch)));
    if (same) return line;
    changed = true;
    return synced;
  });
  return changed ? { ...cart, lines } : cart;
}

// ── Payments ────────────────────────────────────────────────────────────────

export interface PaymentCheck {
  ok: boolean;
  error: string | null;
  paidPaise: number;
  /** Positive: still to be entered. Negative: entered too much. */
  remainingPaise: number;
}

/** Split payments must add up to exactly the bill total; credit needs a saved customer. */
export function checkPayments(totalPaise: number, payments: PaymentEntry[], opts: { hasCustomerRecord: boolean }): PaymentCheck {
  const used = payments.filter((p) => p.amountPaise !== 0);
  const paidPaise = used.reduce((sum, p) => sum + p.amountPaise, 0);
  const remainingPaise = totalPaise - paidPaise;
  const result = (error: string | null): PaymentCheck => ({ ok: error === null, error, paidPaise, remainingPaise });

  if (used.some((p) => !Number.isInteger(p.amountPaise) || p.amountPaise < 0)) return result("Enter valid payment amounts");
  if (used.length > 10) return result("Too many payment lines on one bill");
  if (used.some((p) => p.mode === "credit") && !opts.hasCustomerRecord) return result("Select a customer to give credit");
  if (remainingPaise > 0) return result("Payments are less than the bill total");
  if (remainingPaise < 0) return result("Payments are more than the bill total");
  return result(null);
}

/**
 * Cash handed over against the cash part of the bill. Only `cashDuePaise`
 * (the net cash that settles the bill) is stored; the change goes back to the customer.
 */
export function cashSettlement(cashDuePaise: number, tenderedPaise: number): { changePaise: number; shortPaise: number } {
  return {
    changePaise: Math.max(tenderedPaise - cashDuePaise, 0),
    shortPaise: Math.max(cashDuePaise - tenderedPaise, 0),
  };
}

// ── The payload ─────────────────────────────────────────────────────────────

export interface BuildSaleOptions {
  /** Queue an email receipt (uses the customer's email on the bill). */
  notifyEmail?: boolean;
  /** Queue a WhatsApp receipt (saved customers with a phone number only). */
  notifyWhatsapp?: boolean;
  /** The customer agreed at the counter to receive bills on WhatsApp. */
  whatsappOptIn?: boolean;
}

export type BuildSaleResult =
  | { ok: true; input: SaleInput; summary: CartSummary }
  | { ok: false; error: string; issues: CartIssue[] };

/**
 * Turn the cart into the exact payload the server accepts (saleInputSchema),
 * including the totals from the shared engine that the server will re-check.
 */
export function buildSaleInput(cartIn: CartState, ctx: PosContext, payments: PaymentEntry[], options: BuildSaleOptions = {}): BuildSaleResult {
  // The bill as priced on screen: box lines, offer shares and slab rates (lib/retail).
  const cart = applyRetailPricing(cartIn, ctx);
  let summary: CartSummary;
  try {
    summary = computeCart(cart, ctx);
  } catch (error) {
    if (error instanceof GstEngineError) {
      const where = error.lineIndex !== undefined ? `Line ${error.lineIndex + 1}: ` : "";
      const message = `${where}${error.message}`;
      return { ok: false, error: message, issues: [{ code: "invalid_line", message }] };
    }
    throw error;
  }

  const issues = cartIssues(cart, ctx, summary);
  if (issues.length > 0) return { ok: false, error: issues[0].message, issues };

  const customer = cart.customer;
  const phone = customer?.phone.trim() ? normaliseMobile(customer.phone) : null;
  if (customer?.phone.trim() && !phone) {
    return { ok: false, error: "The customer's mobile number is not valid", issues: [] };
  }
  const email = customer?.email.trim().toLowerCase() || null;

  const paid = checkPayments(summary.totals.totalPaise, payments, { hasCustomerRecord: !!customer?.id });
  if (!paid.ok) return { ok: false, error: paid.error ?? "Check the payments", issues: [] };

  const notifyEmail = !!options.notifyEmail && !!email;
  const couponOn = !!cart.coupon && (summary.couponPaise ?? 0) > 0;
  const canWhatsapp = !!customer?.id && !!phone && (customer.whatsapp_opt_in || !!options.whatsappOptIn);
  const { totals } = summary;

  const input: SaleInput = {
    client_uuid: cart.clientUuid,
    outlet_id: ctx.outletId,
    supply_type: cart.supplyType,
    customer_id: customer?.id ?? null,
    customer: {
      name: customer?.name.trim() || null,
      phone,
      email,
      gstin: customer?.gstin.trim() ? validateGstin(customer.gstin).gstin : null,
      address: customer?.address.trim() || null,
      pincode: customer?.pincode.trim() || null,
      state_code: customer?.state_code || null,
    },
    delivery_state_code: cart.deliveryStateCode,
    place_of_supply_override: cart.placeOfSupplyOverride
      ? { state_code: cart.placeOfSupplyOverride.stateCode, reason: cart.placeOfSupplyOverride.reason.trim() }
      : null,
    lines: cart.lines.map((l, i) => ({
      product_id: l.productId,
      description: l.clearance ? `${l.name.slice(0, 170)} (${l.clearance.label})` : l.name,
      hsn_code: l.hsnCode,
      quantity: l.quantity,
      unit_code: l.unitCode,
      unit_price_paise: Math.round(l.unitPricePaise),
      ...(Number.isInteger(l.unitPricePaise) ? {} : { unit_price_exact_paise: l.unitPricePaise }),
      price_includes_tax: l.priceIncludesTax,
      discount_paise: summary.lineDiscountsPaise[i],
      gst_rate: l.gstRate,
      cess_rate: l.cessRate,
      offer_discount_paise: Math.min(l.offerDiscountPaise ?? 0, summary.lineDiscountsPaise[i]),
      ...(l.serials?.length ? { serials: l.serials } : {}),
      // Wave-2 seam: per-line facts for the server (batch sold, hand-over outlet …); wave 3: the coupon's share.
      ...(couponOn || (l.meta && Object.keys(l.meta).length > 0)
        ? { meta: { ...(l.meta ?? {}), ...(couponOn ? { coupon_paise: summary.couponShares?.[i] ?? 0 } : {}) } }
        : {}),
    })),
    offers: offerPayload(cart),
    bill_discount_paise: summary.billDiscountPaise,
    payments: payments
      .filter((p) => p.amountPaise > 0)
      .map((p) => ({ mode: p.mode, amount_paise: p.amountPaise, reference: p.reference.trim() || null, ...(p.details ? { details: p.details } : {}) })),
    notify: { email: notifyEmail, whatsapp: !!options.notifyWhatsapp && canWhatsapp },
    whatsapp_opt_in: !!options.whatsappOptIn && !!customer?.id && !customer.whatsapp_opt_in,
    notes: cart.notes.trim() || null,
    approval_id: cart.discountApproval?.id ?? null,
    // Facts for the server (prescription, ...) and, for a marketplace order, the marketplace and its order number.
    ...(cart.channelOrder || couponOn || (cart.meta && Object.keys(cart.meta).length > 0) || (customer?.id && customer.bought_by)
      ? {
          meta: {
            ...(cart.meta ?? {}),
            // Wave 3: the coupon, checked again by the server and recorded by the database.
            ...(couponOn && cart.coupon ? { coupon_id: cart.coupon.id, coupon_code: cart.coupon.code, coupon_paise: summary.couponPaise } : {}),
            // Khata: which family member / staff bought on the account (shown on the statement).
            ...(customer?.id && customer.bought_by ? { bought_by: customer.bought_by.slice(0, 100) } : {}),
            ...(cart.channelOrder
              ? { channel_id: cart.channelOrder.channelId, channel_order_ref: cart.channelOrder.ref.replace(/\s/g, "").replace(/^#+/, "") }
              : {}),
          },
        }
      : {}),
    totals: {
      subtotalPaise: totals.subtotalPaise,
      discountPaise: totals.discountPaise,
      taxablePaise: totals.taxablePaise,
      cgstPaise: totals.cgstPaise,
      sgstPaise: totals.sgstPaise,
      igstPaise: totals.igstPaise,
      cessPaise: totals.cessPaise,
      roundOffPaise: totals.roundOffPaise,
      totalPaise: totals.totalPaise,
    },
  };
  return { ok: true, input, summary };
}
