import { z } from "zod";
import { istDateString } from "@/lib/dates";
import { optionalText, quantityRequired, uuid, uuidOptional } from "@/lib/validation/common";

/**
 * After a purchase bill is posted (D27):
 *   rate cut     the supplier's value-only credit note: "PTR cut from ₹612 to ₹580 for these 6 packs"
 *   landed cost  a courier / freight charge spread over the bill's goods
 * Database: 20261221070000_stock_w2_purchases.sql.
 */

const paise = z.number().int().positive().max(99_99_99_99_999);

export const rateCreditSchema = z.object({
  client_uuid: uuid,
  purchase_bill_id: uuid,
  vendor_credit_note_no: z.string().trim().min(1, "Type the supplier's credit note number").max(50, "Too long"),
  vendor_credit_note_date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter the date on the credit note")
    .refine((d) => d <= istDateString(), "The date cannot be in the future"),
  reason: optionalText(300),
  items: z
    .array(
      z.object({
        purchase_bill_item_id: uuid,
        quantity: quantityRequired,
        /** Less per unit, before GST. */
        rate_cut_paise: paise,
      }),
    )
    .min(1, "Type the new rate for at least one item")
    .max(200),
});
export type RateCreditInput = z.input<typeof rateCreditSchema>;

export const landedCostSchema = z.object({
  client_uuid: uuid,
  purchase_bill_id: uuid,
  amount_paise: paise,
  description: optionalText(120),
  /** The courier bill's expense line, when it was entered as a purchase. */
  source_item_id: uuidOptional,
});
export type LandedCostInput = z.input<typeof landedCostSchema>;

export const cancelLandedCostSchema = z.object({
  id: uuid,
  purchase_bill_id: uuid,
  reason: z.string().trim().min(3, "Give a reason (at least 3 letters)").max(200),
});

/** The rate cut per unit before GST, from the old and the new rate (both before GST). Null when nothing is cut. */
export function rateCutPaise(oldRatePaise: number, newRatePaise: number | null): number | null {
  if (newRatePaise === null || !Number.isFinite(newRatePaise) || newRatePaise < 0) return null;
  const cut = Math.round(oldRatePaise - newRatePaise);
  return cut > 0 ? cut : null;
}

/** GST on a rate-difference credit: CGST = SGST = taxable × half the rate, each rounded; IGST across states. */
export function rateCreditTax(taxablePaise: number, gstRate: number, interState: boolean): { cgst: number; sgst: number; igst: number } {
  if (interState) return { cgst: 0, sgst: 0, igst: Math.round((taxablePaise * gstRate) / 100) };
  const half = Math.round((taxablePaise * gstRate) / 200);
  return { cgst: half, sgst: half, igst: 0 };
}
