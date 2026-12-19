/**
 * Cart actions for the retail extras (pure, like lib/pos/cart): a box/pack
 * line, a weighed line with the container taken off, a weighing-scale label,
 * and what a scanned code means before the normal barcode lookup.
 */
import { MAX_LINES, lineFromProduct, parseQuantity } from "@/lib/pos/cart";
import type { CartLine, CartResult, CartState, CatalogProduct, PosContext } from "@/lib/pos/types";
import { Decimal } from "@/lib/money";
import { isWeightUnit, netQuantity, parseScaleBarcode, quantityFromPrice } from "./scale";
import { DEFAULT_SCALE_SETTINGS, type PackUnit } from "./types";
import { baseQuantity, makePackLine, packByBarcode, packLineKey } from "./units";

const ok = (cart: CartState): CartResult => ({ ok: true, cart });
const fail = (error: string): CartResult => ({ ok: false, error });

/** Refuse when the product's lines would take more than the outlet has (unless selling below zero is allowed). */
function stockProblem(lines: CartLine[], product: CatalogProduct, ctx: PosContext): string | null {
  if (ctx.allowNegativeStock || !product.track_inventory || product.stock === null) return null;
  const want = lines.filter((l) => l.productId === product.id).reduce((sum, l) => sum.plus(baseQuantity(l)), new Decimal(0));
  if (want.lessThanOrEqualTo(product.stock)) return null;
  const left = Math.max(product.stock, 0);
  return left > 0 ? `Only ${new Decimal(left).toFixed()} ${product.unit_code} of "${product.name}" in stock` : `"${product.name}" is out of stock`;
}

function withLine(cart: CartState, line: CartLine): CartState {
  return cart.lines.some((l) => l.key === line.key)
    ? { ...cart, lines: cart.lines.map((l) => (l.key === line.key ? line : l)) }
    : { ...cart, lines: [...cart.lines, line] };
}

/** Add `quantity` boxes/packs of a product (scanned box barcode, or picked on the line). */
export function addPack(cart: CartState, product: CatalogProduct, pack: PackUnit, ctx: PosContext, quantity: number | string = 1): CartResult {
  const parsed = parseQuantity(quantity, false);
  if (!parsed.ok) return fail(parsed.error);
  const key = packLineKey(product.id, pack.unitCode);
  const existing = cart.lines.find((l) => l.key === key);
  if (!existing && cart.lines.length >= MAX_LINES) return fail(`A bill can have at most ${MAX_LINES} lines`);
  const line = existing
    ? { ...existing, quantity: new Decimal(existing.quantity).plus(parsed.quantity).toFixed() }
    : makePackLine(lineFromProduct(product, "1"), pack, parsed.quantity);
  const next = withLine(cart, line);
  const problem = stockProblem(next.lines, product, ctx);
  return problem ? fail(problem) : ok(next);
}

/**
 * Add a weighed quantity (already net of the container) to the product's own
 * line. `tareKg` is only remembered for the hint on the line.
 */
export function addWeighed(cart: CartState, product: CatalogProduct, quantity: string, ctx: PosContext, tareKg = "0"): CartResult {
  const parsed = parseQuantity(quantity, product.allow_decimal);
  if (!parsed.ok) return fail(parsed.error);
  const existing = cart.lines.find((l) => l.key === product.id);
  if (!existing && cart.lines.length >= MAX_LINES) return fail(`A bill can have at most ${MAX_LINES} lines`);
  const tare = new Decimal(tareKg || "0");
  const base = existing ?? lineFromProduct(product, "0");
  const sum = new Decimal(existing ? existing.quantity : 0).plus(parsed.quantity);
  const qty = parseQuantity(sum.toFixed(), product.allow_decimal);
  if (!qty.ok) return fail(qty.error);
  const priorTare = new Decimal(existing?.tareKg ?? "0");
  const line: CartLine = {
    ...base,
    quantity: qty.quantity,
    tareKg: tare.greaterThan(0) || priorTare.greaterThan(0) ? priorTare.plus(tare).toFixed(3) : (base.tareKg ?? null),
  };
  const next = withLine(cart, line);
  const problem = stockProblem(next.lines, product, ctx);
  return problem ? fail(problem) : ok(next);
}

export type ScanOutcome =
  | { kind: "pack"; product: CatalogProduct; pack: PackUnit }
  | { kind: "scale"; product: CatalogProduct; quantity: string; warning: string | null }
  | { kind: "error"; message: string }
  | { kind: "none" };

/**
 * What a scanned code means for the retail extras, before the normal barcode
 * lookup: a weighing-scale label, or the barcode of a box. "none" = carry on.
 */
export function resolveRetailScan(raw: string, catalog: CatalogProduct[], ctx: PosContext): ScanOutcome {
  const code = raw.trim();
  if (!code) return { kind: "none" };
  const scale = ctx.retail?.scale ?? DEFAULT_SCALE_SETTINGS;
  const label = parseScaleBarcode(code, scale);
  if (label) {
    const product = catalog.find((p) => p.scale_code && String(Number(p.scale_code)) === label.itemCode);
    if (!product) return { kind: "error", message: `No item has scale code ${label.itemCode}. Set it on the product (Products → the item → Scale item code).` };
    if (label.weightKg !== null) {
      if (!isWeightUnit(product.unit_code)) return { kind: "error", message: `"${product.name}" is not sold by weight` };
      const tare = scale.labelIsNet || !product.tare_grams ? "0" : new Decimal(product.tare_grams).dividedBy(1000).toFixed(3);
      const net = netQuantity(label.weightKg, tare, product.unit_code);
      if (!net.ok) return { kind: "error", message: net.error };
      return { kind: "scale", product, quantity: net.quantity, warning: null };
    }
    const q = quantityFromPrice(label.pricePaise ?? 0, product.sale_price_paise);
    if (!q) return { kind: "error", message: `"${product.name}" has no price per ${product.unit_code.toLowerCase()} to work out the weight` };
    const parsed = parseQuantity(q.quantity, product.allow_decimal);
    if (!parsed.ok) return { kind: "error", message: `"${product.name}" is not sold by weight` };
    return {
      kind: "scale",
      product,
      quantity: parsed.quantity,
      warning: q.exact ? null : `The label price differs from today's price of "${product.name}" by a few paise; the bill uses today's price.`,
    };
  }
  const pack = packByBarcode(catalog, code);
  return pack ? { kind: "pack", product: pack.product, pack: pack.pack } : { kind: "none" };
}

/** True for products weighed at the counter (kg or grams): adding one asks for the weight. */
export function isWeighed(product: Pick<CatalogProduct, "unit_code" | "allow_decimal">): boolean {
  return product.allow_decimal && isWeightUnit(product.unit_code);
}
