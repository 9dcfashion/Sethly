import { z } from "zod";
import { optionalText, uuid } from "@/lib/validation/common";
import { COUNT_REASONS } from "./count";

/** The database refuses more lines than this in one count. */
export const COUNT_MAX_LINES = 1000;

export const countLineSchema = z.object({
  product_id: uuid,
  counted: z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .refine((v) => /^\d{1,10}(\.\d{1,3})?$/.test(v), "Enter the counted quantity (0 or more, up to 3 decimals)"),
  reason: z.enum(COUNT_REASONS).default("recount"),
  // When the row was typed; the database ignores anything older than 18 h or in the future.
  counted_at: z.string().max(40).optional(),
  // Wave 2 (D25): counted but not sellable (to the bins), how it was counted, the first count of a recount.
  damaged: z.string().trim().regex(/^\d{1,10}(\.\d{1,3})?$/, "Enter the damaged quantity").optional(),
  expired: z.string().trim().regex(/^\d{1,10}(\.\d{1,3})?$/, "Enter the expired quantity").optional(),
  detail: z
    .record(z.string(), z.union([z.string().max(40), z.number()]))
    .refine((d) => JSON.stringify(d).length <= 500, "Too much detail")
    .optional(),
  first_counted: z.string().trim().regex(/^\d{1,10}(\.\d{1,3})?$/).optional(),
});

export const postCountSchema = z
  .object({
    client_uuid: uuid,
    outlet_id: z.uuid("Choose the outlet you counted"),
    note: optionalText(300),
    /** A manager's PIN approval (kind "other") for write-offs above the limit (Settings → Stock). */
    approval_id: z.uuid().nullish(),
    items: z
      .array(countLineSchema)
      .min(1, "Type the counted quantity for at least one item")
      .max(COUNT_MAX_LINES, `A count can have at most ${COUNT_MAX_LINES} items. Save this part first.`),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.items.forEach((item, i) => {
      if (seen.has(item.product_id)) ctx.addIssue({ code: "custom", path: ["items", i, "product_id"], message: "This item is listed twice" });
      seen.add(item.product_id);
    });
  });

export type PostCountInput = z.input<typeof postCountSchema>;
