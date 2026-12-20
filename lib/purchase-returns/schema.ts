import { z } from "zod";
import { istDateString } from "@/lib/dates";
import { optionalText, quantityRequired, uuid, uuidOptional } from "@/lib/validation/common";

/** Why goods go back. The label is written on the debit note as its reason. */
export const RETURN_REASONS = ["Expired or near expiry", "Damaged", "Wrong item sent", "Not as ordered", "Other"] as const;

export const postReturnSchema = z
  .object({
    client_uuid: uuid,
    purchase_bill_id: uuid,
    reason: optionalText(300),
    items: z
      .array(
        z.object({
          purchase_bill_item_id: uuid,
          quantity: quantityRequired.refine((q) => Number(q) < 1_000_000_000, "That quantity is too large"),
          batch_id: uuidOptional,
        }),
      )
      .min(1, "Type how many go back for at least one item")
      .max(200, "A debit note can have at most 200 items"),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.items.forEach((item, i) => {
      if (seen.has(item.purchase_bill_item_id)) {
        ctx.addIssue({ code: "custom", path: ["items", i, "purchase_bill_item_id"], message: "This item is listed twice" });
      }
      seen.add(item.purchase_bill_item_id);
    });
  });

export type PostReturnInput = z.input<typeof postReturnSchema>;

export const cancelReturnSchema = z.object({
  id: uuid,
  reason: z.string().trim().min(3, "Give a reason (at least 3 letters)").max(200, "Keep the reason under 200 letters"),
});

export const matchReturnSchema = z.object({
  id: uuid,
  credit_note_no: z.string().trim().min(1, "Enter the supplier's credit note number").max(50, "Keep it under 50 letters"),
  credit_note_date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter a valid date")
    .refine((v) => v <= istDateString(), "The date cannot be in the future"),
  /** The amount on the supplier's credit note, when it is our debit note rounded (D27: ₹2,000.04 → ₹2,000.00). */
  vendor_total_paise: z.number().int().min(0).max(99_99_99_99_999).nullish(),
});

export type MatchReturnInput = z.input<typeof matchReturnSchema>;
