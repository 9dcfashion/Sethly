import { Decimal } from "@/lib/money";
import { unitFactor } from "@/lib/recipes/units";

/**
 * Pure helpers for the production screen. Ingredient use mirrors
 * post_production (20261219070200_production.sql): made × recipe quantity ×
 * unit factor (g → kg, ml → litre), rounded to the ledger's 3 decimals.
 */

export interface RecipeIngredientLine {
  ingredientId: string;
  name: string;
  /** Per one item made, in `unit`. */
  quantity: string;
  unit: string;
  /** The ingredient's stock unit. */
  stockUnit: string;
}

export interface IngredientUse {
  ingredientId: string;
  name: string;
  quantity: Decimal;
  stockUnit: string;
}

/** Ingredients taken out of stock for `made` items. Lines that do not convert are left out (as the database does). */
export function ingredientUse(recipe: readonly RecipeIngredientLine[], made: string | number): IngredientUse[] {
  let qty: Decimal;
  try {
    qty = new Decimal(String(made).trim() || "0");
  } catch {
    return [];
  }
  if (!qty.isFinite() || qty.lte(0)) return [];
  return recipe.flatMap((line) => {
    const factor = unitFactor(line.unit, line.stockUnit);
    if (!factor) return [];
    const use = qty.times(line.quantity).times(factor).toDecimalPlaces(3, Decimal.ROUND_HALF_UP);
    return use.gt(0) ? [{ ingredientId: line.ingredientId, name: line.name, quantity: use, stockUnit: line.stockUnit }] : [];
  });
}

/** The same ingredient used by several items made in one go, added up. */
export function totalIngredientUse(lines: ReadonlyArray<{ recipe: readonly RecipeIngredientLine[]; made: string }>): IngredientUse[] {
  const totals = new Map<string, IngredientUse>();
  for (const { recipe, made } of lines) {
    for (const use of ingredientUse(recipe, made)) {
      const prev = totals.get(use.ingredientId);
      totals.set(use.ingredientId, prev ? { ...prev, quantity: prev.quantity.plus(use.quantity) } : use);
    }
  }
  return [...totals.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** "40" / "2.5": a made quantity is more than zero with up to 3 decimals. */
export function isMadeQuantity(text: string): boolean {
  return /^\d{1,9}(\.\d{1,3})?$/.test(text.trim()) && Number(text) > 0;
}
