/**
 * "Both" counter: shelf goods on a café order (one bill, one payment) and the
 * POS bill moved onto a table's order. Pure functions, unit tested
 * (shelf.test.ts); the database checks the same rules again
 * (migration 20261219010000_both_one_bill.sql).
 */
import { Decimal, formatINR, formatQty } from "@/lib/money";
import { parseQuantity } from "@/lib/pos/cart";
import { searchCatalog, type CatalogIndex } from "@/lib/pos/search";
import { matchScannedCode } from "@/lib/pos/quick-bill";
import type { CartState, CatalogProduct } from "@/lib/pos/types";
import { unitShort } from "@/lib/recipes/units";
import type { OrderItemRow } from "@/lib/restaurant/types";

/** Shelf goods shown under the dishes while searching on the order screen. */
export const SHELF_RESULTS_LIMIT = 12;

/** Shelf products matching the search box (name, SKU or barcode), best first. Empty without a search. */
export function searchShelf(index: CatalogIndex, query: string, limit = SHELF_RESULTS_LIMIT): CatalogProduct[] {
  return query.trim() ? searchCatalog(index, query, limit) : [];
}

/**
 * Enter in the search box on the order screen (a barcode scanner types the code
 * and presses Enter): the shelf product with exactly that barcode or SKU. Never
 * a guess from a name, so a scan adds exactly the item scanned.
 */
export function scannedShelfProduct(index: CatalogIndex, query: string): CatalogProduct | null {
  return matchScannedCode(index, query);
}

/** A weighed or measured item (kg, litre): staff type the weight instead of tapping. */
export function isWeighed(product: Pick<CatalogProduct, "allow_decimal">): boolean {
  return product.allow_decimal;
}

/** "0.75 kg", "2 pcs". */
export function quantityWithUnit(quantity: number | string, unitCode: string): string {
  return `${formatQty(quantity)} ${unitShort(unitCode)}`;
}

/** "₹45", "₹1,200 per kg". */
export function shelfPriceLabel(product: Pick<CatalogProduct, "sale_price_paise" | "allow_decimal" | "unit_code">): string {
  const price = formatINR(product.sale_price_paise).replace(/\.00$/, "");
  return product.allow_decimal ? `${price} per ${unitShort(product.unit_code)}` : price;
}

/** The MRP note on a line: "MRP ₹45" below the price, or a warning when the price is above the printed MRP. */
export function mrpNote(pricePaise: number, mrpPaise: number | null | undefined): { above: boolean; text: string } | null {
  if (!mrpPaise || mrpPaise === pricePaise) return null;
  const mrp = formatINR(mrpPaise).replace(/\.00$/, "");
  return pricePaise > mrpPaise ? { above: true, text: `Above MRP ${mrp}` } : { above: false, text: `MRP ${mrp}` };
}

/** Why one more of this product cannot go on the order, or null. Same words as the POS. */
export function shelfStockProblem(
  product: Pick<CatalogProduct, "name" | "unit_code" | "track_inventory" | "stock">,
  wanted: number | string,
  allowNegativeStock: boolean,
): string | null {
  if (allowNegativeStock || !product.track_inventory || product.stock === null) return null;
  if (new Decimal(wanted).lessThanOrEqualTo(product.stock)) return null;
  const left = Math.max(product.stock, 0);
  return left > 0 ? `Only ${formatQty(left)} ${unitShort(product.unit_code)} of "${product.name}" in stock` : `"${product.name}" is out of stock`;
}

/** Shelf lines of an order that are not cancelled, oldest first. */
export function shelfLines<T extends Pick<OrderItemRow, "is_shelf" | "status">>(items: readonly T[]): T[] {
  return items.filter((i) => i.is_shelf === true && i.status !== "void");
}

/**
 * The shelf line another tap or scan of this product adds to: same product on
 * bill 1, not given free. Null when a new line is needed. A line served at the
 * table only takes more while it is the line just added (`growServed`, scan twice
 * = 2): goods brought to the counter later get their own line, so the Coke drunk
 * at the table and the two taken home stay apart (D01).
 */
export function shelfLineFor<T extends Pick<OrderItemRow, "id" | "is_shelf" | "status" | "product_id" | "bill_no" | "is_comp" | "restaurant_service">>(
  items: readonly T[],
  productId: string,
  growServed: string | null = null,
): T | null {
  return (
    shelfLines(items).find(
      (i) => i.product_id === productId && i.bill_no === 1 && !i.is_comp && (!i.restaurant_service || i.id === growServed),
    ) ?? null
  );
}

/** How much of this product the order already holds on shelf lines (for the stock check). */
export function shelfQuantityOnOrder(
  items: readonly Pick<OrderItemRow, "is_shelf" | "status" | "product_id" | "quantity">[],
  productId: string,
): number {
  return shelfLines(items)
    .filter((i) => i.product_id === productId)
    .reduce((sum, i) => new Decimal(sum).plus(i.quantity).toNumber(), 0);
}

/** A typed weight or count for a shelf item: a plain decimal string, or why it is not valid. */
export function parseShelfQuantity(input: string, allowDecimal: boolean): { ok: true; quantity: string } | { ok: false; error: string } {
  const parsed = parseQuantity(input.trim() || "0", allowDecimal);
  if (!parsed.ok) return parsed;
  if (Number(parsed.quantity) > 9999) return { ok: false, error: "Quantity can be at most 9999" };
  return parsed;
}

/** Quick weights offered for a weighed item, in its own unit. */
export function weightPresets(unitCode: string): string[] {
  return unitCode === "KGS" || unitCode === "LTR" ? ["0.25", "0.5", "0.75", "1"] : ["1", "2", "5"];
}

// ── The POS bill onto a table's order ────────────────────────────────────────

export interface MoveLine {
  product_id: string;
  quantity: string;
}

/**
 * The lines of a POS bill to put on a running order, or why they cannot move.
 * Only products from the list move, at their own price: the order takes prices
 * from the product list, so a changed price or a discount would be lost.
 */
export function posCartToShelf(cart: Pick<CartState, "lines" | "billDiscount">): { ok: true; lines: MoveLine[] } | { ok: false; error: string } {
  if (cart.lines.length === 0) return { ok: false, error: "Add items to the bill first" };
  const manual = cart.lines.find((l) => !l.productId);
  if (manual) return { ok: false, error: `"${manual.name}" is not in your product list, so it cannot go on a table. Bill it here, or remove it.` };
  const changed = cart.lines.find((l) => l.unitPricePaise !== l.listPricePaise);
  if (changed) return { ok: false, error: `The price of "${changed.name}" was changed. Put the list price back to add it to a table.` };
  const discounted = cart.lines.find((l) => hasDiscount(l.discount));
  if (discounted) return { ok: false, error: `Remove the discount on "${discounted.name}" first. Give it on the table's bill instead.` };
  if (hasDiscount(cart.billDiscount)) return { ok: false, error: "Remove the bill discount first. Give it on the table's bill instead." };
  return { ok: true, lines: cart.lines.map((l) => ({ product_id: l.productId as string, quantity: l.quantity })) };
}

function hasDiscount(d: CartState["billDiscount"]): boolean {
  return d.kind === "amount" ? d.paise > 0 : d.percent > 0;
}
