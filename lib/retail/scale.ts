/**
 * Weighing-scale labels. A counter scale prints an EAN-13 barcode that starts
 * with 20–29 (codes kept for in-store use), then the item's scale code (PLU),
 * then either the weight or the price, then the check digit:
 *
 *   2 1 | 0 0 1 2 3 | 0 0 7 5 0 | 7      prefix 21, item 123, 0.750 kg
 *
 * The layout (which prefixes, how many code digits, weight or price, weight
 * decimals) is set once in Settings → Shop extras to match the scale.
 */
import { Decimal } from "@/lib/money";
import type { ScaleSettings } from "./types";

export interface ScaleLabel {
  /** Item code as a number (leading zeros dropped), matched to the product's scale code. */
  itemCode: string;
  /** Weight in kg as a decimal string with 3 places, for weight labels. */
  weightKg: string | null;
  /** Price on the label in paise, for price labels. */
  pricePaise: number | null;
}

/** EAN-13 check digit of the first 12 digits. */
export function ean13CheckDigit(first12: string): number {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10;
}

/** Make a valid label (for tests and for printing shelf labels later). */
export function buildScaleBarcode(prefix: string, itemCode: string | number, value: number, codeDigits = 5): string {
  const code = String(itemCode).padStart(codeDigits, "0");
  const val = String(Math.round(value)).padStart(10 - codeDigits, "0");
  const first12 = `${prefix}${code}${val}`;
  return `${first12}${ean13CheckDigit(first12)}`;
}

/** Reads a scale label, or returns null when the code is not one (so normal barcode lookup carries on). */
export function parseScaleBarcode(raw: string, settings: ScaleSettings): ScaleLabel | null {
  if (!settings.enabled) return null;
  const code = raw.trim();
  if (!/^\d{13}$/.test(code)) return null;
  if (!settings.prefixes.includes(code.slice(0, 2))) return null;
  if (ean13CheckDigit(code.slice(0, 12)) !== Number(code[12])) return null;
  const digits = Math.min(Math.max(Math.round(settings.codeDigits), 4), 6);
  const itemCode = String(Number(code.slice(2, 2 + digits)));
  const value = Number(code.slice(2 + digits, 12));
  if (itemCode === "0" || !Number.isFinite(value) || value <= 0) return null;
  if (settings.value === "price") return { itemCode, weightKg: null, pricePaise: value };
  const decimals = Math.min(Math.max(Math.round(settings.weightDecimals), 0), 3);
  const kg = new Decimal(value).dividedBy(new Decimal(10).pow(decimals));
  return { itemCode, weightKg: kg.toFixed(3), pricePaise: null };
}

/** Weight units the scale can feed, with how many of the unit are in one kg. */
const PER_KG: Record<string, number> = { KGS: 1, GMS: 1000 };

export function isWeightUnit(unitCode: string): boolean {
  return unitCode in PER_KG;
}

export type WeighResult = { ok: true; quantity: string } | { ok: false; error: string };

/**
 * Net quantity in the product's unit from a gross weight (kg) less the
 * container (tare, kg). Never negative; at most 3 decimals.
 */
export function netQuantity(grossKg: string | number, tareKg: string | number, unitCode: string): WeighResult {
  let gross: Decimal;
  let tare: Decimal;
  try {
    gross = new Decimal(String(grossKg).trim() || "0");
    tare = new Decimal(String(tareKg).trim() || "0");
  } catch {
    return { ok: false, error: "Enter the weight in kg, for example 1.240" };
  }
  if (!gross.isFinite() || gross.lessThanOrEqualTo(0)) return { ok: false, error: "Enter the weight in kg, for example 1.240" };
  if (!tare.isFinite() || tare.isNegative()) return { ok: false, error: "The container weight cannot be less than zero" };
  const net = gross.minus(tare);
  if (net.lessThanOrEqualTo(0)) return { ok: false, error: "The container weighs more than the total" };
  const perKg = PER_KG[unitCode] ?? 1;
  const qty = net.times(perKg).toDecimalPlaces(3, Decimal.ROUND_HALF_UP);
  if (qty.lessThanOrEqualTo(0)) return { ok: false, error: "That is too little to bill" };
  return { ok: true, quantity: qty.toFixed() };
}

/**
 * Quantity for a price label: label price ÷ price per unit, to 3 decimals.
 * `exact` is false when that quantity times the price does not give the label
 * price to the paisa (the scale has an old price).
 */
export function quantityFromPrice(pricePaise: number, unitPricePaise: number): { quantity: string; exact: boolean } | null {
  if (unitPricePaise <= 0 || pricePaise <= 0) return null;
  const qty = new Decimal(pricePaise).dividedBy(unitPricePaise).toDecimalPlaces(3, Decimal.ROUND_HALF_UP);
  if (qty.lessThanOrEqualTo(0)) return null;
  const back = qty.times(unitPricePaise).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
  return { quantity: qty.toFixed(), exact: back === pricePaise };
}
