/**
 * Barcode labels for products: label sizes, what goes on a label, and the list of
 * products and quantities passed from the label screen to the print page in the URL.
 * Pure functions, shared by the server and the browser.
 */

export type LabelSizeId = "100x12" | "50x25" | "38x25" | "a4-65" | "a4-24";

export interface LabelSize {
  id: LabelSizeId;
  name: string;
  hint: string;
  /** One label, in mm. */
  width: number;
  height: number;
  /** Stickers on an A4 sheet; null for a label-printer roll (one label per page). */
  sheet: { cols: number; rows: number; gapX: number; gapY: number } | null;
  /** Widest bar module, in mm (0.25 mm = 2 dots on a 203 dpi label printer). Shrinks to fit long codes. */
  module: number;
  /** Height of the bars, in mm. */
  barHeight: number;
  /** Lines of product name. */
  nameLines: 1 | 2;
  /** Text size factor (1 = 50 × 25 mm label). */
  text: number;
  /**
   * A long, thin tag laid out side by side, in mm from the left edge: text block, gap, barcode
   * bars, then a blank tail (whatever width is left) that wraps round the piece and is never
   * printed on. Null: text above and below the barcode.
   */
  strip: { margin: number; textWidth: number; gap: number; barcodeWidth: number } | null;
}

export const LABEL_SIZES: readonly LabelSize[] = [
  {
    // Rat-tail jewellery tag: the EAN-13 bars fill exactly 33.5 mm (95 modules of 0.3526 mm).
    id: "100x12",
    name: "100 × 12 mm",
    hint: "Jewellery tag roll, blank tail",
    width: 100,
    height: 12,
    sheet: null,
    module: 0.353,
    barHeight: 7.5,
    nameLines: 1,
    text: 1,
    strip: { margin: 2.5, textWidth: 25, gap: 3, barcodeWidth: 33.5 },
  },
  { id: "50x25", name: "50 × 25 mm", hint: "Label printer roll", width: 50, height: 25, sheet: null, module: 0.33, barHeight: 8.5, nameLines: 2, text: 1, strip: null },
  { id: "38x25", name: "38 × 25 mm", hint: "Label printer roll", width: 38, height: 25, sheet: null, module: 0.25, barHeight: 9.5, nameLines: 2, text: 0.88, strip: null },
  {
    id: "a4-65",
    name: "A4 sheet, 65 labels",
    hint: "38 × 21 mm stickers, 5 across",
    width: 38.1,
    height: 21.2,
    sheet: { cols: 5, rows: 13, gapX: 2.5, gapY: 0 },
    module: 0.25,
    barHeight: 8.5,
    nameLines: 1,
    text: 0.84,
    strip: null,
  },
  {
    id: "a4-24",
    name: "A4 sheet, 24 labels",
    hint: "64 × 34 mm stickers, 3 across",
    width: 63.5,
    height: 33.9,
    sheet: { cols: 3, rows: 8, gapX: 2.5, gapY: 0 },
    module: 0.33,
    barHeight: 13.5,
    nameLines: 2,
    text: 1.18,
    strip: null,
  },
];

export const DEFAULT_LABEL_SIZE: LabelSizeId = "100x12";

export function labelSize(id: string | null | undefined): LabelSize {
  return LABEL_SIZES.find((s) => s.id === id) ?? LABEL_SIZES[0];
}

export function isLabelSizeId(id: unknown): id is LabelSizeId {
  return typeof id === "string" && LABEL_SIZES.some((s) => s.id === id);
}

/** Where the label grid starts on an A4 sheet: centred, like standard sticker sheets. */
export function sheetOrigin(size: LabelSize): { left: number; top: number } {
  const s = size.sheet;
  if (!s) return { left: 0, top: 0 };
  const width = s.cols * size.width + (s.cols - 1) * s.gapX;
  const height = s.rows * size.height + (s.rows - 1) * s.gapY;
  return { left: round2((210 - width) / 2), top: round2((297 - height) / 2) };
}

/** Labels per page: one on a roll, cols × rows on a sheet. */
export function labelsPerPage(size: LabelSize): number {
  return size.sheet ? size.sheet.cols * size.sheet.rows : 1;
}

/**
 * Pages of a print run. On a sheet the first `skip` stickers are left blank, so a
 * part-used sheet can go back in the printer. Each page lists its labels by slot.
 */
export function paginateLabels<T>(labels: readonly T[], size: LabelSize, skip = 0): Array<Array<{ slot: number; label: T }>> {
  const perPage = labelsPerPage(size);
  const offset = size.sheet ? Math.max(0, Math.min(Math.floor(skip), perPage - 1)) : 0;
  const pages: Array<Array<{ slot: number; label: T }>> = [];
  labels.forEach((label, i) => {
    const position = offset + i;
    const page = Math.floor(position / perPage);
    (pages[page] ??= []).push({ slot: position % perPage, label });
  });
  return pages;
}

/** Top-left corner of a sticker on the sheet, in mm. */
export function slotPosition(size: LabelSize, slot: number): { left: number; top: number } {
  const s = size.sheet;
  if (!s) return { left: 0, top: 0 };
  const origin = sheetOrigin(size);
  const col = slot % s.cols;
  const row = Math.floor(slot / s.cols);
  return {
    left: round2(origin.left + col * (size.width + s.gapX)),
    top: round2(origin.top + row * (size.height + s.gapY)),
  };
}

// ── What is printed ─────────────────────────────────────────────────────────

export interface LabelOptions {
  /** Business name on top. */
  shop: boolean;
  /** Selling price. */
  price: boolean;
  /** MRP, when the product has one. */
  mrp: boolean;
}

export const DEFAULT_LABEL_OPTIONS: LabelOptions = { shop: true, price: true, mrp: true };
const OPTION_KEYS = ["shop", "price", "mrp"] as const;

/** `show=shop,price` → options. Missing means the defaults; `show=none` turns all off. */
export function parseLabelOptions(raw: string | null | undefined): LabelOptions {
  if (raw === null || raw === undefined || raw === "") return { ...DEFAULT_LABEL_OPTIONS };
  const on = new Set(raw.split(",").map((s) => s.trim()));
  return { shop: on.has("shop"), price: on.has("price"), mrp: on.has("mrp") };
}

export function serializeLabelOptions(options: LabelOptions): string {
  const on = OPTION_KEYS.filter((k) => options[k]);
  return on.length > 0 ? on.join(",") : "none";
}

/** The fields of a product a label needs. */
export interface LabelProduct {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  sale_price_paise: number;
  price_includes_tax: boolean;
  mrp_paise: number | null;
  unit_code: string;
}

export const LABEL_PRODUCT_COLUMNS = "id, name, sku, barcode, sale_price_paise, price_includes_tax, mrp_paise, unit_code";

const RUPEES = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
const RUPEES_PAISE = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Short price for a small label: ₹1,250 or ₹99.50. */
export function labelMoney(paise: number): string {
  const value = Number(paise) / 100;
  return `₹${Number(paise) % 100 === 0 ? RUPEES.format(value) : RUPEES_PAISE.format(value)}`;
}

/**
 * Price text for a label. When MRP and price are the same, only MRP is printed.
 * A price entered before tax says "+ GST" for a business that charges GST.
 */
export function labelPrices(
  product: Pick<LabelProduct, "sale_price_paise" | "price_includes_tax" | "mrp_paise">,
  options: LabelOptions,
  chargesGst: boolean,
): { mrp: string | null; price: string | null; plusGst: boolean } {
  const mrpPaise = product.mrp_paise === null ? null : Number(product.mrp_paise);
  const salePaise = Number(product.sale_price_paise);
  const mrp = options.mrp && mrpPaise !== null && mrpPaise > 0 ? labelMoney(mrpPaise) : null;
  let price = options.price ? labelMoney(salePaise) : null;
  if (mrp !== null && price !== null && mrpPaise === salePaise && product.price_includes_tax) price = null;
  return { mrp, price, plusGst: price !== null && !product.price_includes_tax && chargesGst };
}

// ── Products and quantities in the URL ─────────────────────────────────────

export interface LabelItem {
  id: string;
  qty: number;
}

export const MAX_LABEL_QTY = 999;
export const MAX_LABEL_PRODUCTS = 200;
export const MAX_LABELS = 2000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function clampLabelQty(qty: number): number {
  if (!Number.isFinite(qty)) return 1;
  return Math.max(1, Math.min(MAX_LABEL_QTY, Math.floor(qty)));
}

/**
 * `items=<product id>:<labels>,…` → items in order. Bad entries are dropped, a product
 * listed twice is added up, and the list is capped at MAX_LABEL_PRODUCTS products.
 */
export function parseLabelItems(raw: string | null | undefined): LabelItem[] {
  if (!raw) return [];
  const byId = new Map<string, LabelItem>();
  for (const part of raw.split(",")) {
    const [id, qtyText] = part.trim().split(":");
    if (!id || !UUID_RE.test(id)) continue;
    const qty = qtyText === undefined || qtyText === "" ? 1 : Number(qtyText);
    if (!Number.isFinite(qty) || qty < 1) continue;
    const key = id.toLowerCase();
    const existing = byId.get(key);
    if (existing) existing.qty = clampLabelQty(existing.qty + qty);
    else if (byId.size < MAX_LABEL_PRODUCTS) byId.set(key, { id: key, qty: clampLabelQty(qty) });
  }
  return [...byId.values()];
}

export function serializeLabelItems(items: readonly LabelItem[]): string {
  return items.map((i) => `${i.id}:${clampLabelQty(i.qty)}`).join(",");
}

export function totalLabels(items: readonly LabelItem[]): number {
  return items.reduce((sum, i) => sum + clampLabelQty(i.qty), 0);
}

/** Labels to print for a purchased quantity: one per piece; one for loose quantities (2.5 kg). */
export function labelsForQuantity(quantity: number): number {
  const q = Number(quantity);
  if (!Number.isFinite(q) || q <= 0) return 1;
  return Number.isInteger(q) ? clampLabelQty(q) : 1;
}

export function labelPrintHref(input: { items: readonly LabelItem[]; size: LabelSizeId; options: LabelOptions; skip?: number }): string {
  const params = new URLSearchParams();
  params.set("size", input.size);
  params.set("show", serializeLabelOptions(input.options));
  if (input.skip && labelSize(input.size).sheet) params.set("skip", String(Math.floor(input.skip)));
  params.set("items", serializeLabelItems(input.items));
  return `/app/products/labels/print?${params.toString()}`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
