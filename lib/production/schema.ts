import { z } from "zod";
import { optionalText, quantityRequired, uuid } from "@/lib/validation/common";

export const PRODUCTION_MAX_LINES = 200;

export const postProductionSchema = z
  .object({
    client_uuid: uuid,
    outlet_id: z.uuid("Choose the outlet where it was made"),
    note: optionalText(300),
    items: z
      .array(
        z.object({
          product_id: uuid,
          /** Good pieces made. */
          quantity: quantityRequired.refine((q) => Number(q) < 1_000_000_000, "That quantity is too large"),
          /** Burnt / wasted while making (D29: 146 good, 4 burnt): ingredients for both, the wasted ones straight to wastage. */
          wasted: z
            .string()
            .trim()
            .regex(/^\d{1,9}(\.\d{1,3})?$/, "Enter how many were wasted")
            .optional(),
        }),
      )
      .min(1, "Type how many were made for at least one item")
      .max(PRODUCTION_MAX_LINES, `An entry can have at most ${PRODUCTION_MAX_LINES} items`),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.items.forEach((item, i) => {
      if (seen.has(item.product_id)) ctx.addIssue({ code: "custom", path: ["items", i, "product_id"], message: "This item is listed twice" });
      seen.add(item.product_id);
    });
  });

export const cancelProductionSchema = z.object({
  id: uuid,
  reason: z.string().trim().min(3, "Give a reason (at least 3 letters)").max(200, "Keep the reason under 200 letters"),
});
