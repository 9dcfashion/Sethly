import { z } from "zod";
import {
  MAX_COLOUR_LENGTH,
  MAX_SIZE_LENGTH,
  MAX_STYLE_COLOURS,
  MAX_STYLE_SIZES,
  MAX_STYLE_VARIANTS,
  cleanOption,
  firstRepeat,
  styleCombos,
} from "@/lib/retail/styles";
import { quantityOptional, rupeesOptional, rupeesRequired, uuid } from "./common";

/**
 * Sizes and colours of a style (lib/retail/style-actions.ts). Money is typed in
 * rupees and parsed to integer paise; sizes and colours are trimmed.
 */

const option = (label: string, max: number) =>
  z
    .string()
    .transform(cleanOption)
    .pipe(z.string().min(1, `${label} cannot be blank`).max(max, `${label} can be at most ${max} letters long`));

const sizesList = z
  .array(option("A size", MAX_SIZE_LENGTH))
  .max(MAX_STYLE_SIZES, `A style can have at most ${MAX_STYLE_SIZES} sizes`);

const coloursList = z
  .array(option("A colour", MAX_COLOUR_LENGTH))
  .max(MAX_STYLE_COLOURS, `A style can have at most ${MAX_STYLE_COLOURS} colours`);

/** How many of one size/colour are in the shop right now (blank = none). */
const stockEntry = z.object({
  size: z.string().max(40),
  colour: z.string().max(40).nullable(),
  quantity: quantityOptional,
});

const stockList = z.array(stockEntry).max(MAX_STYLE_VARIANTS).default([]);

function checkOptions(v: { sizes: string[]; colours: string[]; price: number; mrp: number | null }, ctx: z.RefinementCtx) {
  const sizeRepeat = firstRepeat(v.sizes);
  if (sizeRepeat) ctx.addIssue({ code: "custom", path: ["sizes"], message: `Size ${sizeRepeat} is there twice` });
  const colourRepeat = firstRepeat(v.colours);
  if (colourRepeat) ctx.addIssue({ code: "custom", path: ["colours"], message: `Colour ${colourRepeat} is there twice` });
  if (v.mrp !== null && v.mrp < v.price) {
    ctx.addIssue({ code: "custom", path: ["mrp"], message: "MRP cannot be less than the price" });
  }
}

/** Make a product a style ("convert"), or a new style copied from it ("copy"), with its sizes. */
export const makeStyleSchema = z
  .object({
    product_id: uuid,
    mode: z.enum(["convert", "copy"]),
    sizes: sizesList,
    colours: coloursList,
    price: rupeesRequired("Price"),
    mrp: rupeesOptional("MRP"),
    stock: stockList,
  })
  .superRefine((v, ctx) => {
    if (v.sizes.length === 0) ctx.addIssue({ code: "custom", path: ["sizes"], message: "Pick at least one size" });
    checkOptions(v, ctx);
    const count = styleCombos(v.sizes, v.colours).length;
    if (count > MAX_STYLE_VARIANTS) {
      ctx.addIssue({
        code: "custom",
        path: ["sizes"],
        message: `That makes ${count} items; one style can have at most ${MAX_STYLE_VARIANTS}`,
      });
    }
  });

/** Add sizes and/or colours to a style: the missing combinations are created. */
export const addStyleVariantsSchema = z
  .object({
    style_id: uuid,
    sizes: sizesList,
    colours: coloursList,
    price: rupeesRequired("Price"),
    mrp: rupeesOptional("MRP"),
    stock: stockList,
  })
  .superRefine((v, ctx) => {
    if (v.sizes.length === 0 && v.colours.length === 0) {
      ctx.addIssue({ code: "custom", path: ["sizes"], message: "Add a size or a colour" });
    }
    checkOptions(v, ctx);
  });

/** Change one size of a style from the grid. Only the fields sent are changed. */
export const updateStyleVariantSchema = z
  .object({
    id: uuid,
    sale_price: rupeesOptional("Price").optional(),
    barcode: z
      .string()
      .trim()
      .max(64, "A barcode can be at most 64 characters long")
      .nullish()
      .transform((v) => (v ? v : null))
      .optional(),
    is_active: z.boolean().optional(),
  })
  .refine((v) => v.sale_price !== undefined || v.barcode !== undefined || v.is_active !== undefined, "Nothing to change");

export const styleProductSchema = z.object({ product_id: uuid });
export const styleIdSchema = z.object({ style_id: uuid });

export type MakeStyleInput = z.input<typeof makeStyleSchema>;
export type AddStyleVariantsInput = z.input<typeof addStyleVariantsSchema>;
export type UpdateStyleVariantInput = z.input<typeof updateStyleVariantSchema>;
