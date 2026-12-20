import { z } from "zod";
import { normaliseMobile } from "@/lib/gst";
import { gstinOptional, optionalText, quantityRequired, uuid, uuidOptional } from "@/lib/validation/common";

/** Inputs of the pre-order / booking actions (lib/advances/actions.ts), shared with the forms. */

const paise = z.number().int("Amounts must be whole paise").min(0).max(99_99_99_99_999);
const positivePaise = z.number().int("Amounts must be whole paise").positive("Enter an amount more than zero").max(99_99_99_99_999);

export const MONEY_MODE_VALUES = ["cash", "upi", "card", "bank_transfer"] as const;
const moneyMode = z.enum(MONEY_MODE_VALUES, { message: "Pick how the money was paid" });

export const ADVANCE_MAX_ITEMS = 50;

const mobile = z
  .string()
  .nullish()
  .transform((v, ctx) => {
    if (!v || !v.trim()) return null;
    const m = normaliseMobile(v);
    if (!m) {
      ctx.addIssue({ code: "custom", message: "Enter a valid 10-digit mobile number" });
      return z.NEVER;
    }
    return m;
  });

const isoInstant = z
  .string({ message: "Pick the date and time" })
  .trim()
  .refine((v) => !Number.isNaN(new Date(v).getTime()), "Pick the date and time");

export const advanceItemSchema = z.object({
  product_id: uuidOptional,
  description: z.string().trim().min(1, "Say what it is").max(200),
  hsn_code: z
    .string()
    .trim()
    .nullish()
    .transform((v) => (v ? v : null))
    .refine((v) => v === null || /^[0-9]{4,8}$/.test(v), "HSN is 4 to 8 digits"),
  quantity: quantityRequired,
  unit_code: z.string().trim().min(2).max(4).default("PCS"),
  unit_price_paise: paise,
  price_includes_tax: z.boolean().default(true),
  gst_rate: z.coerce.number().min(0).max(100),
  note: optionalText(300),
  /** Goes to another customer of the group (a branch with its own GSTIN). */
  ship_to_customer_id: uuidOptional,
  /** Goes to another state (2-digit code): that state is the place of supply. */
  ship_to_state: z
    .string()
    .trim()
    .nullish()
    .transform((v) => (v ? v : null))
    .refine((v) => v === null || /^[0-9]{2}$/.test(v), "Pick the state"),
});

export const advanceMoneySchema = z.object({
  amount_paise: positivePaise,
  mode: moneyMode,
  reference: optionalText(100),
  client_uuid: uuid,
});

export const saveAdvanceOrderSchema = z
  .object({
    /** Set when changing an order. */
    id: uuidOptional,
    client_uuid: uuid,
    outlet_id: uuid,
    kind: z.enum(["preorder", "booking"]),
    supply_kind: z.enum(["goods", "service"]),
    customer: z.object({
      name: z.string().trim().min(1, "Enter the customer's name").max(100),
      phone: mobile,
      gstin: gstinOptional,
      address: optionalText(400),
    }),
    due_at: isoInstant,
    ends_at: isoInstant.nullish().transform((v) => v ?? null),
    party_size: z.coerce.number().int().min(1, "At least 1 guest").max(999).nullish().transform((v) => v ?? null),
    fulfilment: z.enum(["pickup", "delivery", "dine_in"]).default("pickup"),
    delivery_address: optionalText(400),
    note: optionalText(500),
    photo_path: optionalText(300),
    service_gst_rate: z.coerce.number().min(0).max(100).default(5),
    items: z.array(advanceItemSchema).max(ADVANCE_MAX_ITEMS, `An order can have at most ${ADVANCE_MAX_ITEMS} items`),
    table_ids: z.array(uuid).max(20).default([]),
    /** Advance taken with a new order (ignored when changing one: use "Take advance"). */
    advance: advanceMoneySchema.nullish().transform((v) => v ?? null),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "preorder" && v.items.length === 0) {
      ctx.addIssue({ code: "custom", path: ["items"], message: "Add what the customer ordered" });
    }
    if (v.fulfilment === "delivery" && !v.delivery_address) {
      ctx.addIssue({ code: "custom", path: ["delivery_address"], message: "Enter the delivery address" });
    }
    if (v.ends_at && new Date(v.ends_at).getTime() <= new Date(v.due_at).getTime()) {
      ctx.addIssue({ code: "custom", path: ["ends_at"], message: "The booking must end after it starts" });
    }
  });

export type SaveAdvanceOrderInput = z.input<typeof saveAdvanceOrderSchema>;
export type SaveAdvanceOrderData = z.output<typeof saveAdvanceOrderSchema>;

export const takeAdvanceSchema = advanceMoneySchema.extend({ order_id: uuid });
export type TakeAdvanceInput = z.input<typeof takeAdvanceSchema>;

export const setStatusSchema = z.object({ order_id: uuid, status: z.enum(["pending", "in_production", "ready"]) });

export const refundAdvanceSchema = z.object({
  order_id: uuid,
  amount_paise: positivePaise,
  mode: moneyMode,
  reference: optionalText(100),
  reason: optionalText(300),
  client_uuid: uuid,
});
export type RefundAdvanceInput = z.input<typeof refundAdvanceSchema>;

export const cancelAdvanceSchema = z
  .object({
    order_id: uuid,
    refund_paise: paise.default(0),
    mode: moneyMode.nullish().transform((v) => v ?? null),
    reference: optionalText(100),
    reason: z.string().trim().min(3, "Give a reason (at least 3 letters)").max(300),
    client_uuid: uuid,
  })
  .superRefine((v, ctx) => {
    if (v.refund_paise > 0 && !v.mode) ctx.addIssue({ code: "custom", path: ["mode"], message: "Pick how the money goes back" });
  });
export type CancelAdvanceInput = z.input<typeof cancelAdvanceSchema>;

export const seatBookingSchema = z.object({ order_id: uuid, client_uuid: uuid });

export const billLineSchema = z.object({
  line_no: z.number().int().min(1).max(ADVANCE_MAX_ITEMS),
  quantity: quantityRequired,
  unit_price_paise: paise,
});

export const billAdvanceOrderSchema = z.object({
  order_id: uuid,
  client_uuid: uuid,
  /** Weight / price as finally made (e.g. 1.6 kg instead of 1.5 kg). Lines left out are billed as ordered. */
  lines: z.array(billLineSchema).max(ADVANCE_MAX_ITEMS).default([]),
  /** Extra lines added at billing (delivery charge, candles). */
  extra: z
    .array(
      z.object({
        product_id: uuidOptional,
        description: z.string().trim().min(1).max(200),
        quantity: quantityRequired,
        unit_code: z.string().trim().min(2).max(4).default("PCS"),
        unit_price_paise: paise,
        price_includes_tax: z.boolean().default(true),
        gst_rate: z.coerce.number().min(0).max(100),
        hsn_code: optionalText(8),
      }),
    )
    .max(10)
    .default([]),
  /** The total the cashier saw (the server works it out again and refuses a different one). */
  expected_total_paise: paise,
  /** How the balance is paid (empty when the advance covers the whole bill). */
  payments: z
    .array(z.object({ mode: z.enum([...MONEY_MODE_VALUES, "credit"]), amount_paise: positivePaise, reference: optionalText(100) }))
    .max(4)
    .default([]),
  /** When the advance is more than the bill: give the rest back this way (manager). */
  refund_extra_mode: moneyMode.nullish().transform((v) => v ?? null),
  notify_whatsapp: z.boolean().default(false),
  // ── wave 2 ──
  /** Bill at another outlet of the same GSTIN (the stock leaves that outlet). */
  outlet_id: uuidOptional,
  /** Lines not delivered now (they stay open on the order). */
  skip_lines: z.array(z.number().int().min(1).max(ADVANCE_MAX_ITEMS)).max(ADVANCE_MAX_ITEMS).default([]),
  /** Where this delivery goes when the order has several places (null fields = the order's own customer). */
  ship_to: z.object({ customer_id: uuidOptional, state: z.string().trim().regex(/^[0-9]{2}$/).nullish() }).nullish(),
  /** Keep part of the advance as a cancellation charge (taxed like the supply). A cashier needs a manager's approval. */
  charge: z.object({ amount_paise: positivePaise, approval_id: uuidOptional }).nullish(),
  /** Old item taken in exchange. */
  exchange: z
    .object({ description: z.string().trim().min(1, "Describe the old item").max(200), amount_paise: positivePaise, hsn_code: optionalText(8) })
    .nullish(),
  /** The refund of the extra was tried this way and failed: record it, give it back by refund_extra_mode. */
  refund_failed: z.object({ mode: moneyMode, reason: z.string().trim().min(3, "Say why the refund failed").max(300) }).nullish(),
  /** A manager's approval for giving it back another way (cashier). */
  refund_approval_id: uuidOptional,
  /** Do not give the extra back now (it stays on the order). */
  refund_later: z.boolean().default(false),
  /** Nothing more will be delivered on this order. */
  close_rest: z.boolean().default(false),
});
export type BillAdvanceOrderInput = z.input<typeof billAdvanceOrderSchema>;
export type BillAdvanceOrderData = z.output<typeof billAdvanceOrderSchema>;

export const productSearchSchema = z.object({ q: z.string().trim().max(60).default("") });

// ── wave 2: settle what is left of an advance; failed refunds; close the rest ─

export const settleLeftSchema = z
  .object({
    order_id: uuid,
    client_uuid: uuid,
    /** Kept as a cancellation charge (a tax invoice paid by the advance). */
    charge_paise: paise.default(0),
    approval_id: uuidOptional,
    /** Given back (refund voucher). */
    refund_paise: paise.default(0),
    refund_mode: moneyMode.nullish().transform((v) => v ?? null),
    refund_failed: z.object({ mode: moneyMode, reason: z.string().trim().min(3, "Say why the refund failed").max(300) }).nullish(),
    refund_approval_id: uuidOptional,
    reason: optionalText(300),
  })
  .superRefine((v, ctx) => {
    if (v.charge_paise <= 0 && v.refund_paise <= 0) ctx.addIssue({ code: "custom", path: ["refund_paise"], message: "Enter what to keep or give back" });
    if (v.refund_paise > 0 && !v.refund_mode) ctx.addIssue({ code: "custom", path: ["refund_mode"], message: "Pick how the money goes back" });
  });
export type SettleLeftInput = z.input<typeof settleLeftSchema>;

export const refundAfterFailureSchema = z.object({
  attempt_id: uuid,
  order_id: uuid,
  mode: moneyMode,
  reference: optionalText(100),
  approval_id: uuidOptional,
  client_uuid: uuid,
});

export const closeRestSchema = z.object({ order_id: uuid, reason: z.string().trim().min(3, "Give a reason (at least 3 letters)").max(300) });
