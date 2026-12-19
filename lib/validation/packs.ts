import { z } from "zod";
import { rupeesOptional, rupeesRequired, uuid, uuidOptional } from "./common";

/**
 * Box / pack sizes of a product (`public.product_units`): a box of 12 pieces,
 * a coil of 90 m. Stock stays in the product's own unit.
 */

/** Most of the product's own unit one pack may hold (database check). */
export const PACK_FACTOR_MAX = 100000;

/** How many of the product's own unit are in one pack: more than 1, up to 3 decimals. */
export const packFactor = z.union([z.string(), z.number()]).transform((v, ctx) => {
  const s = String(v).trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,3})?$/.test(s)) {
    ctx.addIssue({ code: "custom", message: "Enter how many are in one, e.g. 12 (up to 3 decimals)" });
    return z.NEVER;
  }
  const n = Number(s);
  if (n <= 1) {
    ctx.addIssue({ code: "custom", message: "One must hold more than 1" });
    return z.NEVER;
  }
  if (n > PACK_FACTOR_MAX) {
    ctx.addIssue({ code: "custom", message: "That is too many (1,00,000 at most)" });
    return z.NEVER;
  }
  return n;
});

const barcodeOptional = z
  .string()
  .trim()
  .max(64, "Barcode is too long (64 characters at most)")
  .nullish()
  .transform((v) => (v ? v : null));

export const packSizeSchema = z
  .object({
    /** Present when editing. */
    id: uuidOptional,
    product_id: uuid,
    unit_code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2,4}$/, "Select a unit"),
    factor: packFactor,
    price: rupeesRequired("Price"),
    mrp: rupeesOptional("MRP"),
    barcode: barcodeOptional,
    /** Pieces typed on the bill fill full packs first, at the pack price. */
    auto_pack: z.boolean(),
  })
  .superRefine((v, ctx) => {
    if (v.price <= 0) ctx.addIssue({ code: "custom", path: ["price"], message: "Enter a price above ₹0" });
    if (v.mrp !== null && v.mrp < v.price) {
      ctx.addIssue({ code: "custom", path: ["mrp"], message: "MRP cannot be less than the price" });
    }
  });

export type PackSizeInput = z.input<typeof packSizeSchema>;
export type PackSizeData = z.output<typeof packSizeSchema>;

export const packSizeIdSchema = z.object({ id: uuid });

/**
 * A pack of a product kept in whole units (pieces, pairs) must hold a whole
 * number of them. `ownUnitName` is the plural name, e.g. "pieces".
 */
export function packFactorError(factor: number, ownUnitAllowsDecimal: boolean, ownUnitName: string): string | null {
  if (!ownUnitAllowsDecimal && !Number.isInteger(factor)) return `Enter a whole number of ${ownUnitName}`;
  return null;
}
