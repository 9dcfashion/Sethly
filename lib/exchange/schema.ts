import { z } from "zod";
import { optionalText, quantityRequired, uuid, uuidOptional } from "@/lib/validation/common";
import { saleInputSchema } from "@/lib/validation/sales";
import { REFUND_MODES, RETURN_REASONS } from "./math";

/** One line coming back: how many, why, and whether it can be sold again. */
export const exchangeLineSchema = z.object({
  invoice_item_id: uuid,
  quantity: quantityRequired,
  reason: z.enum(RETURN_REASONS).nullish().transform((v) => v ?? null),
  restock: z.boolean().default(true),
});

/**
 * What the one-screen return/exchange sends. `sale` is the new bill (built with
 * the POS cart logic) when new items are taken; its payments are only what the
 * customer pays now, on top of the credit note.
 */
export const exchangeInputSchema = z
  .object({
    client_uuid: uuid,
    invoice_id: uuid,
    lines: z.array(exchangeLineSchema).min(1, "Pick at least one item that is coming back").max(300),
    /** How money left over is given back; null = keep it as store credit. */
    refund_mode: z.enum(REFUND_MODES).nullable(),
    override_reason: optionalText(200),
    /** A manager's PIN approval (kind return_override) for a bill past the return window. */
    approval_id: uuidOptional,
    note: optionalText(300),
    sale: saleInputSchema.nullable(),
  })
  .superRefine((v, ctx) => {
    if (v.sale && v.sale.client_uuid !== v.client_uuid) {
      ctx.addIssue({ code: "custom", path: ["sale"], message: "The new bill does not belong to this exchange" });
    }
    if (v.sale && v.sale.payments.some((p) => p.mode === "store_credit")) {
      ctx.addIssue({ code: "custom", path: ["sale", "payments"], message: "The credit note is applied by the server" });
    }
    const ids = new Set<string>();
    for (const line of v.lines) {
      if (ids.has(line.invoice_item_id)) ctx.addIssue({ code: "custom", path: ["lines"], message: "The same line was listed twice" });
      ids.add(line.invoice_item_id);
    }
  });

export type ExchangeInput = z.input<typeof exchangeInputSchema>;
export type ExchangeData = z.output<typeof exchangeInputSchema>;

export const findBillsSchema = z.object({ query: z.string().trim().max(60).default("") });

export const storeCreditLookupSchema = z
  .object({
    code: z.string().trim().max(40).default(""),
    customer_id: uuidOptional,
    phone: z.string().trim().max(20).default(""),
  })
  .refine((v) => v.code !== "" || !!v.customer_id || v.phone !== "", "Enter the credit note number");

export const returnWindowSchema = z.object({
  /** Check the window at all. */
  enabled: z.boolean(),
  days: z.coerce.number({ message: "Enter the number of days" }).int("Whole days only").min(0, "0 or more days").max(365, "At most 365 days"),
});
