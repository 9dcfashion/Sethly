import { itemDisplayName } from "@/lib/restaurant/labels";

/**
 * Size / colour variants of a style (clothing and footwear).
 *
 * A STYLE is a products row with `is_style` (and `has_variants`) that is never
 * billed. Each size/colour is its own products row with `variant_of` = the
 * style, `variant_size`, `variant_colour` (null when the style has sizes only)
 * and `variant_label` = "L / Blue". Its `name` is the style's name; the shown
 * name adds the label ("Cotton shirt (L / Blue)"), like dish sizes.
 *
 * Framework-free on purpose: the style dialogs, the Server Actions, the POS
 * size grid and the unit tests all use these.
 */

/** Most sizes / colours one style may have, and most items (sizes × colours). */
export const MAX_STYLE_SIZES = 20;
export const MAX_STYLE_COLOURS = 20;
export const MAX_STYLE_VARIANTS = 150;
/** variant_label is at most 40 characters: "<size> / <colour>" = 12 + 3 + 25. */
export const MAX_SIZE_LENGTH = 12;
export const MAX_COLOUR_LENGTH = 25;

/** Ready-made sizes offered as chips in the style dialog. */
export const STYLE_SIZE_PRESETS: ReadonlyArray<{ label: string; sizes: string[] }> = [
  { label: "Clothes", sizes: ["S", "M", "L", "XL", "XXL"] },
  { label: "Waist", sizes: ["28", "30", "32", "34", "36"] },
  { label: "Shoes", sizes: ["6", "7", "8", "9", "10", "11"] },
  { label: "One size", sizes: ["Free size"] },
];

/** Colours offered as chips (any other colour can be typed). */
export const COLOUR_SUGGESTIONS: readonly string[] = ["Black", "White", "Blue", "Navy", "Red", "Green", "Grey", "Maroon", "Pink", "Yellow"];

// ── Names ───────────────────────────────────────────────────────────────────

/** Clean spacing of a typed size or colour ("  sky   blue " → "sky blue"). */
export function cleanOption(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** A size or colour normalised for matching (case and spacing ignored). Null / blank → "". */
export function optionKey(value: string | null | undefined): string {
  return value ? cleanOption(value).toLowerCase() : "";
}

/** "S, M, L" typed or pasted at once → ["S", "M", "L"]. */
export function splitTyped(text: string): string[] {
  return text
    .split(/[,;\n]/)
    .map(cleanOption)
    .filter((v) => v.length > 0);
}

/** "L / Blue", or "L" for a style with sizes only. */
export function variantLabel(size: string | null | undefined, colour: string | null | undefined): string {
  return [size, colour]
    .map((v) => (v ? cleanOption(v) : ""))
    .filter((v) => v.length > 0)
    .join(" / ");
}

/** The name shown for a size: "Cotton shirt (L / Blue)" (the products row keeps the style's name). */
export function variantDisplayName(styleName: string, label: string | null | undefined): string {
  return itemDisplayName({ name: styleName, variant_label: label });
}

/** Key of one size + colour combination. */
export function comboKey(size: string | null | undefined, colour: string | null | undefined): string {
  return `${optionKey(size)}|${optionKey(colour)}`;
}

/**
 * Add typed sizes or colours to a list: keeps the first spelling of each,
 * skips repeats (case-insensitive) and anything past `max`.
 */
export function addOptions(list: readonly string[], typed: readonly string[], max: number): { list: string[]; repeated: string[]; overLimit: string[] } {
  const out = [...list];
  const keys = new Set(out.map(optionKey));
  const repeated: string[] = [];
  const overLimit: string[] = [];
  for (const raw of typed) {
    const value = cleanOption(raw);
    if (!value) continue;
    const key = optionKey(value);
    if (keys.has(key)) {
      repeated.push(value);
      continue;
    }
    if (out.length >= max) {
      overLimit.push(value);
      continue;
    }
    keys.add(key);
    out.push(value);
  }
  return { list: out, repeated, overLimit };
}

/** The first value that appears twice (case-insensitive), or null. */
export function firstRepeat(values: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const v of values) {
    const key = optionKey(v);
    if (seen.has(key)) return cleanOption(v);
    seen.add(key);
  }
  return null;
}

// ── Size order ──────────────────────────────────────────────────────────────

const LETTER_SIZES = ["XXXS", "XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL", "4XL", "5XL", "6XL"];
const SIZE_ALIASES: Record<string, string> = {
  "3XS": "XXXS",
  "2XS": "XXS",
  SMALL: "S",
  MEDIUM: "M",
  LARGE: "L",
  "2XL": "XXL",
  "3XL": "XXXL",
};

function sizeRank(size: string): [number, number] {
  const key = cleanOption(size).toUpperCase().replace(/\s+/g, "");
  const letter = LETTER_SIZES.indexOf(SIZE_ALIASES[key] ?? key);
  if (letter >= 0) return [0, letter];
  if (key === "FREESIZE" || key === "FREE") return [0, LETTER_SIZES.length];
  const number = /^\d+(\.\d+)?/.exec(key);
  if (number) return [1, Number(number[0])];
  return [2, 0];
}

/** Shop order of sizes: XS S M L XL XXL …, then numbers (28 30 32, 6 7 8), then anything else A–Z. */
export function compareSizes(a: string, b: string): number {
  const [ga, va] = sizeRank(a);
  const [gb, vb] = sizeRank(b);
  if (ga !== gb) return ga - gb;
  if (va !== vb) return va - vb;
  return cleanOption(a).localeCompare(cleanOption(b), "en", { numeric: true, sensitivity: "base" });
}

/** Sizes in shop order, repeats dropped. */
export function sortSizes(sizes: readonly string[]): string[] {
  return addOptions([], sizes, Number.MAX_SAFE_INTEGER).list.sort(compareSizes);
}

// ── Combinations ────────────────────────────────────────────────────────────

export interface StyleCombo {
  size: string;
  /** Null for a style with sizes only. */
  colour: string | null;
  label: string;
  key: string;
}

/** Every size × colour, sizes first ("S / Blue", "S / Black", "M / Blue", …). No colours → sizes only. */
export function styleCombos(sizes: readonly string[], colours: ReadonlyArray<string | null>): StyleCombo[] {
  const colourList = colours.length > 0 ? colours : [null];
  const out: StyleCombo[] = [];
  for (const size of sizes) {
    for (const colour of colourList) {
      const c = colour ? cleanOption(colour) : null;
      const s = cleanOption(size);
      out.push({ size: s, colour: c, label: variantLabel(s, c), key: comboKey(s, c) });
    }
  }
  return out;
}

/** A size/colour row as stored (only the parts the plan needs). */
export interface ExistingVariant {
  variant_size: string | null;
  variant_colour: string | null;
}

export interface VariantPlan {
  /** Every size of the style afterwards, in shop order. */
  sizes: string[];
  /** Every colour afterwards: existing ones first, then new ones as typed. Null = "no colour". */
  colours: Array<string | null>;
  /** Combinations to create (the ones the style does not have yet), sizes first. */
  combos: StyleCombo[];
}

/**
 * What adding sizes / colours to a style makes: the missing combinations of
 * (existing + new sizes) × (existing + new colours). With no variants yet this
 * is simply every new size × every new colour. Sizes made without a colour
 * keep their "no colour" column.
 */
export function planNewVariants(existing: readonly ExistingVariant[], newSizes: readonly string[], newColours: readonly string[]): VariantPlan {
  const existingSizes = addOptions(
    [],
    existing.map((v) => v.variant_size ?? "").filter((s) => s.trim() !== ""),
    Number.MAX_SAFE_INTEGER,
  ).list;
  const sizes = sortSizes(addOptions(existingSizes, newSizes, Number.MAX_SAFE_INTEGER).list);

  const colours: Array<string | null> = [];
  const colourKeys = new Set<string>();
  for (const v of existing) {
    const key = optionKey(v.variant_colour);
    if (colourKeys.has(key)) continue;
    colourKeys.add(key);
    colours.push(v.variant_colour ? cleanOption(v.variant_colour) : null);
  }
  for (const raw of newColours) {
    const value = cleanOption(raw);
    const key = optionKey(value);
    if (!value || colourKeys.has(key)) continue;
    colourKeys.add(key);
    colours.push(value);
  }

  const have = new Set(existing.map((v) => comboKey(v.variant_size, v.variant_colour)));
  const combos = styleCombos(sizes, colours).filter((c) => !have.has(c.key));
  return { sizes, colours: colours.length > 0 ? colours : [null], combos };
}

// ── SKUs ────────────────────────────────────────────────────────────────────

/** A size or colour as part of a SKU: "Sky blue" → "SKYBLUE", "8.5" → "8.5". */
export function skuPart(text: string | null | undefined): string {
  return (text ?? "").toUpperCase().replace(/[^A-Z0-9.]+/g, "");
}

/**
 * The start of every size's SKU: the style's own SKU (its design code), cleaned
 * to letters, digits, dots and dashes; else a short form of its name.
 */
export function styleSkuBase(style: { sku: string | null | undefined; name: string }): string {
  const fromSku = (style.sku ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9.-]+/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20)
    .replace(/-+$/g, "");
  if (fromSku) return fromSku;
  const fromName = style.name.toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 10);
  return fromName || "STYLE";
}

/** "<base>-<SIZE>-<COLOUR>", e.g. "KT1042-L-BLUE" (or "KT1042-L" without a colour). */
export function defaultVariantSku(base: string, size: string, colour: string | null, fallback: { size: string; colour: string }): string {
  const parts = [base, skuPart(size) || fallback.size];
  if (colour) parts.push(skuPart(colour) || fallback.colour);
  return parts.join("-");
}

/** The candidate itself when free, else candidate-2, candidate-3, … */
export function uniqueSku(candidate: string, taken: ReadonlySet<string>): string {
  if (!taken.has(candidate)) return candidate;
  for (let n = 2; n < 1000; n++) {
    const next = `${candidate}-${n}`;
    if (!taken.has(next)) return next;
  }
  return `${candidate}-${Date.now().toString(36).toUpperCase()}`;
}

/**
 * Default SKUs for new combinations, unique among `taken` (the business's SKUs
 * that could clash) and among themselves. Sizes or colours with no letters or
 * digits (e.g. typed in Hindi) become S1, S2 … / C1, C2 … by their position.
 */
export function assignVariantSkus(base: string, combos: readonly StyleCombo[], taken: Iterable<string>): string[] {
  const used = new Set(taken);
  const sizeIndex = new Map<string, number>();
  const colourIndex = new Map<string, number>();
  return combos.map((c) => {
    const sk = optionKey(c.size);
    if (!sizeIndex.has(sk)) sizeIndex.set(sk, sizeIndex.size + 1);
    const ck = optionKey(c.colour);
    if (c.colour && !colourIndex.has(ck)) colourIndex.set(ck, colourIndex.size + 1);
    const candidate = defaultVariantSku(base, c.size, c.colour, {
      size: `S${sizeIndex.get(sk)}`,
      colour: `C${colourIndex.get(ck) ?? 1}`,
    });
    const sku = uniqueSku(candidate, used);
    used.add(sku);
    return sku;
  });
}

// ── Grid ────────────────────────────────────────────────────────────────────

export interface GridVariant {
  id: string;
  variant_size: string | null;
  variant_colour: string | null;
  /** Creation order (colours are shown in the order they were added). */
  menu_sort?: number | null;
}

export interface StyleGrid<T extends GridVariant> {
  /** Row headings, in shop order ("" for a row without a size). */
  sizes: string[];
  /** Column headings in the order added; null = no colour. */
  colours: Array<string | null>;
  /** rows[i].cells[j] = the variant of sizes[i] × colours[j], or null when that combination does not exist. */
  rows: Array<{ size: string; cells: Array<T | null> }>;
  /** A second row with the same size and colour (should not happen): listed separately so nothing is hidden. */
  repeats: T[];
}

/** Lay the sizes of a style out as rows (sizes) × columns (colours). */
export function buildStyleGrid<T extends GridVariant>(variants: readonly T[]): StyleGrid<T> {
  const sizeByKey = new Map<string, string>();
  const colourOrder = new Map<string, { value: string | null; sort: number; first: number }>();
  variants.forEach((v, i) => {
    const sk = optionKey(v.variant_size);
    if (!sizeByKey.has(sk)) sizeByKey.set(sk, v.variant_size ? cleanOption(v.variant_size) : "");
    const ck = optionKey(v.variant_colour);
    const sort = Number(v.menu_sort ?? 0);
    const current = colourOrder.get(ck);
    if (!current) colourOrder.set(ck, { value: v.variant_colour ? cleanOption(v.variant_colour) : null, sort, first: i });
    else if (sort < current.sort) current.sort = sort;
  });

  const sizes = [...sizeByKey.values()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : compareSizes(a, b)));
  const colourEntries = [...colourOrder.entries()].sort((a, b) => a[1].sort - b[1].sort || a[1].first - b[1].first);
  const colours = colourEntries.map(([, c]) => c.value);
  const colourKeys = colourEntries.map(([k]) => k);

  const byKey = new Map<string, T>();
  const repeats: T[] = [];
  for (const v of variants) {
    const key = comboKey(v.variant_size, v.variant_colour);
    if (byKey.has(key)) repeats.push(v);
    else byKey.set(key, v);
  }
  const rows = sizes.map((size) => ({
    size,
    cells: colourKeys.map((ck) => byKey.get(`${optionKey(size)}|${ck}`) ?? null),
  }));
  return { sizes, colours, rows, repeats };
}

// ── Details every size shares with its style ───────────────────────────────

export interface StyleDetails {
  name: string;
  hsn_code: string | null;
  unit_code: string;
  gst_rate: number | string;
  cess_rate: number | string;
  gst_slab?: string | null;
  category_id: string | null;
  price_includes_tax: boolean;
}

/** The columns a size copies from its style (prices, codes and stock are its own). */
export function sharedDetails(style: StyleDetails): Required<Omit<StyleDetails, "gst_rate" | "cess_rate">> & { gst_rate: number; cess_rate: number } {
  return {
    name: style.name,
    hsn_code: style.hsn_code ?? null,
    unit_code: style.unit_code,
    gst_rate: Number(style.gst_rate),
    cess_rate: Number(style.cess_rate ?? 0),
    gst_slab: style.gst_slab ?? null,
    category_id: style.category_id ?? null,
    price_includes_tax: style.price_includes_tax,
  };
}

/** How many sizes no longer match the style's name, HSN, unit, GST, cess, slab, category or tax setting. */
export function variantsOutOfStep(style: StyleDetails, variants: readonly StyleDetails[]): number {
  const s = sharedDetails(style);
  return variants.filter((v) => {
    const d = sharedDetails(v);
    return (
      d.name !== s.name ||
      d.hsn_code !== s.hsn_code ||
      d.unit_code !== s.unit_code ||
      d.gst_rate !== s.gst_rate ||
      d.cess_rate !== s.cess_rate ||
      d.gst_slab !== s.gst_slab ||
      d.category_id !== s.category_id ||
      d.price_includes_tax !== s.price_includes_tax
    );
  }).length;
}

// ── Turning a product into a style ──────────────────────────────────────────

/**
 * Why a product cannot become a style itself (its bills and stock would then
 * belong to something that is never sold):
 *   sales   it is on bills
 *   stock   it has stock records or stock
 *   packs   it has box/pack sizes
 *   unknown the user cannot see every bill and all stock, so it cannot be checked
 */
export type StyleBlocker = "sales" | "stock" | "packs" | "unknown";

const BLOCKER_TEXT: Record<Exclude<StyleBlocker, "unknown">, string> = {
  sales: "is on bills",
  stock: "has stock records",
  packs: "has box sizes",
};

/** One plain sentence for the style dialog, or null when the product can become the style. */
export function blockerSentence(blockers: readonly StyleBlocker[]): string | null {
  if (blockers.length === 0) return null;
  if (blockers.includes("unknown")) {
    return "Only someone who can see every bill and all stock can turn this product itself into a style.";
  }
  const parts = blockers.map((b) => BLOCKER_TEXT[b as Exclude<StyleBlocker, "unknown">]).filter(Boolean);
  const joined = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
  return `This product ${joined}, so it stays as it is.`;
}

/** "8 items", "1 item". */
export function itemCount(n: number): string {
  return `${n} ${n === 1 ? "item" : "items"}`;
}
