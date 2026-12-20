import type { FoodType } from "@/lib/restaurant/types";

/** A stock item that can go into a recipe. */
export interface RecipeIngredient {
  id: string;
  name: string;
  /** Stock unit: purchase prices and stock levels are in this unit. */
  unit_code: string;
  /** Purchase price per stock unit. Null when unknown or hidden (no products.view_cost). */
  price_paise: number | null;
  is_active: boolean;
  /** False when stock tracking was switched off after the recipe was written. */
  track_inventory: boolean;
}

export interface RecipeLine {
  ingredient_id: string;
  /** For one portion, as typed ("200", "0.25"). */
  quantity: string;
  unit_code: string;
}

/** What a recipe can belong to: the dish itself, or one of its sizes. */
export interface RecipeTarget {
  id: string;
  /** "Cold coffee", "Same for every size", "Large". */
  label: string;
  /** The dish without sizes, or the "same for every size" recipe of a dish with sizes. */
  is_main: boolean;
  /** Selling price; null for the main recipe of a dish with sizes (each size has its own). */
  price_paise: number | null;
  price_includes_tax: boolean;
  gst_rate: number;
  is_active: boolean;
}

export interface RecipeEditorData {
  /** is_menu_item false: a shop's stock item made or re-packed here (D08 rice pouch), not a dish. */
  dish: { id: string; name: string; food_type: FoodType | null; has_sizes: boolean; is_menu_item?: boolean };
  /** The dish (or "same for every size") first, then the sizes in menu order. */
  targets: RecipeTarget[];
  /** Saved lines by target id; a target without lines has no recipe of its own. */
  recipes: Record<string, RecipeLine[]>;
  ingredients: RecipeIngredient[];
}

// ── Food cost report (food_cost_report) ──────────────────────────────────────

export type CostSource = "recipe" | "main_recipe" | "purchase" | "sizes" | null;

export interface FoodCostSize {
  product_id: string;
  label: string;
  quantity: number;
  sales_paise: number;
  cost_source: CostSource;
  cost_per_portion_paise: number | null;
  cost_paise: number | null;
  food_cost_percent: number | null;
  missing_prices: boolean;
}

export interface FoodCostDish {
  product_id: string;
  name: string;
  food_type: FoodType | null;
  quantity: number;
  sales_paise: number;
  cost_source: CostSource;
  cost_per_portion_paise: number | null;
  cost_paise: number | null;
  food_cost_percent: number | null;
  /** Some sizes have a cost and some do not. */
  partly_costed: boolean;
  /** An ingredient has no purchase price (counted as ₹0). */
  missing_prices: boolean;
  sizes: FoodCostSize[];
}

export interface FoodCostTotals {
  dishes: number;
  quantity: number;
  sales_paise: number;
  /** Sales of dishes with a cost: the base of the food cost %. */
  costed_sales_paise: number;
  cost_paise: number;
  food_cost_percent: number | null;
  dishes_without_cost: number;
  dishes_missing_prices: number;
  wastage_paise: number;
  wastage_count: number;
}

export interface FoodCostReport {
  from: string;
  to: string;
  outlet_id: string | null;
  dishes: FoodCostDish[];
  totals: FoodCostTotals;
}

// ── Wastage ──────────────────────────────────────────────────────────────────

export interface WastageRow {
  id: string;
  created_at: string;
  outlet_id: string;
  product_id: string;
  product_name: string;
  unit_code: string;
  /** Positive: how much was thrown away, in the stock unit. */
  quantity: string;
  reason: string | null;
  note: string | null;
  by: string | null;
  /** Null when the purchase price is unknown or hidden. */
  value_paise: number | null;
}

export interface WastageItemOption {
  id: string;
  name: string;
  unit_code: string;
}
