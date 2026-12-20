import { z } from "zod";
import { optionalText, quantityRequired, uuid } from "@/lib/validation/common";

/**
 * Zod schemas for stock transfers, shared by the form and the Server Actions.
 * The database function `post_stock_transfer` checks all of this again.
 */

/** The database refuses more lines than this (split a bigger load into two transfers). */
export const TRANSFER_MAX_LINES = 200;

/** numeric(12,3): at most 9 digits before the point. */
const MAX_QUANTITY = 1_000_000_000;

export const transferLineSchema = z.object({
  product_id: uuid,
  quantity: quantityRequired.refine((q) => Number(q) < MAX_QUANTITY, "That quantity is too large"),
});

export const postTransferSchema = z
  .object({
    /** Made once per form; a retried "Move stock" returns the transfer already posted. */
    client_uuid: uuid,
    from_outlet_id: z.uuid("Choose the outlet the stock leaves"),
    to_outlet_id: z.uuid("Choose the outlet the stock goes to"),
    note: optionalText(300),
    items: z
      .array(transferLineSchema)
      .min(1, "Add at least one item to move")
      .max(TRANSFER_MAX_LINES, `A transfer can have at most ${TRANSFER_MAX_LINES} items. Split it into two.`),
  })
  .superRefine((v, ctx) => {
    if (v.from_outlet_id === v.to_outlet_id) {
      ctx.addIssue({ code: "custom", path: ["to_outlet_id"], message: "Pick a different outlet to send to" });
    }
    const seen = new Set<string>();
    v.items.forEach((item, i) => {
      if (seen.has(item.product_id)) {
        ctx.addIssue({ code: "custom", path: ["items", i, "product_id"], message: "This item is already in the list" });
      }
      seen.add(item.product_id);
    });
  });

export type PostTransferInput = z.input<typeof postTransferSchema>;
export type PostTransferData = z.output<typeof postTransferSchema>;

export const cancelTransferSchema = z.object({
  id: uuid,
  reason: z.string().trim().min(3, "Give a reason (at least 3 letters)").max(200, "Keep the reason under 200 letters"),
});

export type CancelTransferInput = z.input<typeof cancelTransferSchema>;

/** Product search in the transfer form: stock-tracked products, with stock at the source outlet. */
export const transferProductSearchSchema = z.object({
  q: z.string().trim().max(100),
  outlet_id: uuid,
});

/** Stock of the listed products at one outlet (when the source outlet changes). */
export const transferStockSchema = z.object({
  outlet_id: uuid,
  product_ids: z.array(uuid).max(TRANSFER_MAX_LINES),
});

// ── Wave 2 (D21, D29): challan in transit, tax invoice by GSTIN, receive ─────

/** Same GSTIN: a delivery challan. The stock leaves now and arrives when the other outlet receives it. */
export const dispatchTransferSchema = z
  .object({
    client_uuid: uuid,
    from_outlet_id: z.uuid("Choose the outlet the stock leaves"),
    to_outlet_id: z.uuid("Choose the outlet the stock goes to"),
    note: optionalText(300),
    vehicle_no: optionalText(20),
    /** The challan's date: today, or up to 7 days back (goods sent last night). */
    dispatched_on: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter a valid date")
      .nullish(),
    /** Same building: received in the same step. */
    receive_now: z.boolean().default(false),
    items: z
      .array(transferLineSchema)
      .min(1, "Add at least one item to send")
      .max(TRANSFER_MAX_LINES, `A transfer can have at most ${TRANSFER_MAX_LINES} items. Split it into two.`),
  })
  .superRefine((v, ctx) => {
    if (v.from_outlet_id === v.to_outlet_id) ctx.addIssue({ code: "custom", path: ["to_outlet_id"], message: "Pick a different outlet to send to" });
    const seen = new Set<string>();
    v.items.forEach((item, i) => {
      if (seen.has(item.product_id)) ctx.addIssue({ code: "custom", path: ["items", i, "product_id"], message: "This item is already in the list" });
      seen.add(item.product_id);
    });
  });
export type DispatchTransferInput = z.input<typeof dispatchTransferSchema>;

/** Another GSTIN: a tax invoice at the transfer price (before GST), posted as a B2B bill. */
export const invoiceTransferSchema = z
  .object({
    client_uuid: uuid,
    from_outlet_id: z.uuid("Choose the outlet the stock leaves"),
    to_outlet_id: z.uuid("Choose the outlet the stock goes to"),
    note: optionalText(300),
    vehicle_no: optionalText(20),
    items: z
      .array(
        transferLineSchema.extend({
          rate_paise: z.number().int("Whole paise").positive("Enter the transfer price").max(99_99_99_99_999),
        }),
      )
      .min(1, "Add at least one item to send")
      .max(TRANSFER_MAX_LINES),
  })
  .superRefine((v, ctx) => {
    if (v.from_outlet_id === v.to_outlet_id) ctx.addIssue({ code: "custom", path: ["to_outlet_id"], message: "Pick a different outlet to send to" });
    const seen = new Set<string>();
    v.items.forEach((item, i) => {
      if (seen.has(item.product_id)) ctx.addIssue({ code: "custom", path: ["items", i, "product_id"], message: "This item is already in the list" });
      seen.add(item.product_id);
    });
  });
export type InvoiceTransferInput = z.input<typeof invoiceTransferSchema>;

export const receiveTransferSchema = z.object({
  transfer_id: uuid,
  note: optionalText(300),
  items: z
    .array(
      z.object({
        item_id: uuid,
        received: z.string().trim().regex(/^\d{1,9}(\.\d{1,3})?$/, "Enter how many arrived"),
        reason: z.enum(["damaged", "spoilt", "short", "rejected"]).nullish(),
        note: optionalText(200),
      }),
    )
    .max(TRANSFER_MAX_LINES)
    .default([]),
});
export type ReceiveTransferInput = z.input<typeof receiveTransferSchema>;
