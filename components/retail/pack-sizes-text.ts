/**
 * Words for box / pack sizes: "Box of 12 pieces", "Coil of 90 m",
 * "₹340 (₹28.33 each) · barcode 8901063000120 · Full boxes first".
 * Pure, so the panel, the dialog and the tests share them.
 */
import { Decimal, formatINR, formatQty, roundPaise } from "@/lib/money";
import { unitWord } from "@/lib/retail/units";

/** Units offered first when adding a pack, in this order. */
export const COMMON_PACK_UNITS = ["BOX", "PAC", "CTN", "DOZ", "ROL", "BDL", "BAG", "SET", "PRS", "BTL", "CAN", "DRM"] as const;

/** Measure units written short after a number ("90 m", "5 kg"). */
const SHORT: Record<string, string> = {
  MTR: "m",
  CMS: "cm",
  KGS: "kg",
  GMS: "g",
  LTR: "L",
  MLT: "ml",
  SQF: "sq ft",
  SQM: "sq m",
  SQY: "sq yd",
};

/** "₹340" (no ".00" for whole rupees), "₹28.33". */
export function rupees(paise: number): string {
  return formatINR(paise).replace(/\.00$/, "");
}

function singular(name: string): string {
  const s = name.trim();
  if (/(ch|sh|x|ss)es$/i.test(s)) return s.slice(0, -2);
  if (/[^s]s$/i.test(s)) return s.slice(0, -1);
  return s;
}

export function plural(word: string): string {
  return /(s|x|ch|sh)$/i.test(word) ? `${word}es` : `${word}s`;
}

/** The pack's name: "Box", "Coil", "Carton", or the unit's own name in the singular ("Bales" → "Bale"). */
export function packWord(code: string, unitName?: string | null): string {
  const word = unitWord(code);
  if (word !== code || !unitName) return word;
  return singular(unitName);
}

/** The product's own unit in words, plural and lower case: "pieces", "metres", "kilograms". */
export function ownUnitWords(unitName: string): string {
  return plural(singular(unitName)).toLowerCase();
}

/** The product's own unit after a number: "pieces", but "m" / "kg" for measures. */
export function ownUnitShort(code: string, unitName: string): string {
  return SHORT[code] ?? ownUnitWords(unitName);
}

export interface PackView {
  unitCode: string;
  factor: number;
  pricePaise: number;
  mrpPaise: number | null;
  barcode: string | null;
  autoPack: boolean;
}

export interface OwnUnit {
  code: string;
  /** Name from the units list, e.g. "Pieces", "Metres". */
  name: string;
  /** Measures (metres, kg) take decimals; pieces do not. */
  allowDecimal: boolean;
}

/** "Box of 12 pieces", "Coil of 90 m". */
export function packTitle(pack: Pick<PackView, "unitCode" | "factor">, own: OwnUnit, packUnitName?: string | null): string {
  return `${packWord(pack.unitCode, packUnitName)} of ${formatQty(pack.factor)} ${ownUnitShort(own.code, own.name)}`;
}

/** Price of one of the product's own unit inside the pack: "₹28.33 each", "₹30/m". */
export function perUnitPrice(pricePaise: number, factor: number, own: OwnUnit): string {
  if (!(factor > 0)) return "";
  const each = roundPaise(new Decimal(pricePaise).dividedBy(factor));
  const short = SHORT[own.code];
  return short ? `${rupees(each)}/${short}` : `${rupees(each)} each`;
}

/** "₹340 (₹28.33 each) · MRP ₹360 · barcode 8901063000120 · Full boxes first". */
export function packDetails(pack: PackView, own: OwnUnit, packUnitName?: string | null): string {
  const word = packWord(pack.unitCode, packUnitName);
  const parts = [`${rupees(pack.pricePaise)} (${perUnitPrice(pack.pricePaise, pack.factor, own)})`];
  if (pack.mrpPaise !== null) parts.push(`MRP ${rupees(pack.mrpPaise)}`);
  if (pack.barcode) parts.push(`barcode ${pack.barcode}`);
  if (pack.autoPack && Number.isInteger(pack.factor)) parts.push(`Full ${plural(word).toLowerCase()} first`);
  return parts.join(" · ");
}

/**
 * The hint under "Bill full boxes first", with this pack's numbers:
 * "Typing 15 pieces bills 1 box + 3 pieces at the box price".
 * `factor` is null while the owner has not typed a valid one yet.
 */
export function autoPackHint(factor: number | null, word: string, own: OwnUnit): string {
  const unit = word.toLowerCase();
  const ownWords = ownUnitWords(own.name);
  if (factor !== null && !Number.isInteger(factor)) {
    return `Works only when one ${unit} holds a whole number of ${ownWords}.`;
  }
  const f = factor ?? 12;
  if (f <= 3) return `Typing ${f * 2} ${ownWords} bills 2 ${plural(unit)} at the ${unit} price.`;
  return `Typing ${f + 3} ${ownWords} bills 1 ${unit} + 3 ${ownWords} at the ${unit} price.`;
}

/** A valid factor typed in the form, or null. */
export function typedFactor(value: unknown): number | null {
  const s = String(value ?? "").trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,3})?$/.test(s)) return null;
  const n = Number(s);
  return n > 1 ? n : null;
}
