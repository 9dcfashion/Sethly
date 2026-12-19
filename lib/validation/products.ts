import { z } from "zod";
import { isWeightUnit } from "@/lib/retail/scale";
import { SLAB_LOW_RATE } from "@/lib/retail/slab";
import {
  hsnOptional,
  percentRequired,
  quantityOptional,
  requiredText,
  rupeesOptional,
  rupeesRequired,
  uuid,
  uuidOptional,
} from "./common";

const shortCodeOptional = (label: string) =>
  z
    .string()
    .trim()
    .max(64, `${label} is too long (64 characters at most)`)
    .nullish()
    .transform((v) => (v ? v : null));

/** Blank means 0%. */
const percentOrZero = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => (v === null || v === undefined || String(v).trim() === "" ? 0 : v))
  .pipe(percentRequired);

/** Clothing/footwear ₹2,500 slab ("apparel"). Blank or missing = an ordinary item. */
const gstSlabOptional = z
  .union([z.literal("apparel"), z.literal(""), z.null()])
  .optional()
  .transform((v): "apparel" | null => (v === "apparel" ? "apparel" : null));

/** Weight of the usual container in whole grams. Blank or 0 = none. */
const tareGramsOptional = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v, ctx) => {
    const s = v === null || v === undefined ? "" : String(v).trim();
    if (s === "") return null;
    if (!/^\d+$/.test(s) || Number(s) > 100000) {
      ctx.addIssue({ code: "custom", message: "Enter the container weight in whole grams, e.g. 80" });
      return z.NEVER;
    }
    return Number(s) === 0 ? null : Number(s);
  });

/** The item (PLU) number set on the weighing scale: digits, leading zeros dropped. Blank = none. */
const scaleCodeOptional = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v, ctx) => {
    const s = v === null || v === undefined ? "" : String(v).replace(/\s/g, "");
    if (s === "") return null;
    if (!/^\d+$/.test(s)) {
      ctx.addIssue({ code: "custom", message: "Use digits only, e.g. 123" });
      return z.NEVER;
    }
    const code = s.replace(/^0+/, "");
    if (code === "" || code.length > 6) {
      ctx.addIssue({ code: "custom", message: "Enter the item code from 1 to 999999" });
      return z.NEVER;
    }
    return code;
  });

export const openingStockEntrySchema = z.object({
  outlet_id: uuid,
  quantity: quantityOptional,
});

/**
 * Product create / edit. Used by the form (as the resolver) and by the Server
 * Action. Money fields are rupee strings in the form and integer paise after parsing.
 */
export const productSchema = z.object({
  /** Present when editing. */
  id: uuidOptional,
  name: requiredText("Product name", 150),
  sku: shortCodeOptional("SKU"),
  barcode: shortCodeOptional("Barcode"),
  category_id: uuidOptional,
  hsn_code: hsnOptional,
  unit_code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2,4}$/, "Select a unit"),
  gst_rate: percentRequired,
  cess_rate: percentOrZero,
  sale_price: rupeesRequired("Selling price"),
  price_includes_tax: z.boolean(),
  mrp: rupeesOptional("MRP"),
  /** Only read on the server when the user has products.view_cost. */
  purchase_price: rupeesOptional("Purchase price"),
  track_inventory: z.boolean(),
  low_stock_threshold: quantityOptional,
  is_active: z.boolean(),
  /** Storage path of the product photo (already uploaded by the browser). Blank means no photo. */
  image_path: z
    .string()
    .trim()
    .max(300, "Photo path is too long")
    .nullish()
    .transform((v) => (v ? v : null)),
  /** Create only: one entry per outlet. */
  opening_stock: z.array(openingStockEntrySchema).max(200).optional(),
  /** Retail: "apparel" = the clothing/footwear ₹2,500 rule decides 5 % or 18 % on each bill. */
  gst_slab: gstSlabOptional,
  /** Retail, weight units only: container weight taken off when weighing. */
  tare_grams: tareGramsOptional,
  /** Retail, weight units only: item code printed by the weighing scale. */
  scale_code: scaleCodeOptional,
}).superRefine((v, ctx) => {
  // MRP is the most a shop may charge, tax included.
  if (v.mrp !== null && v.mrp < v.sale_price) {
    ctx.addIssue({ code: "custom", path: ["mrp"], message: "MRP cannot be less than the selling price" });
  }
}).transform((v) => ({
  ...v,
  // The slab decides the rate on each bill; 5 % is stored so reports have a sane default.
  gst_rate: v.gst_slab ? SLAB_LOW_RATE : v.gst_rate,
  // Only items sold by weight have a container or a scale code.
  tare_grams: isWeightUnit(v.unit_code) ? v.tare_grams : null,
  scale_code: isWeightUnit(v.unit_code) ? v.scale_code : null,
}));

export type ProductFormInput = z.input<typeof productSchema>;
export type ProductData = z.output<typeof productSchema>;

export const categorySchema = z.object({
  id: uuidOptional,
  name: requiredText("Category name", 100),
  parent_id: uuidOptional,
});

export type CategoryInput = z.input<typeof categorySchema>;

export const productIdSchema = z.object({ id: uuid });

export const setProductActiveSchema = z.object({ id: uuid, is_active: z.boolean() });
