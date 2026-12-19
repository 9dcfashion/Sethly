import { z } from "zod";
import { MAX_BILL_NO } from "@/lib/restaurant/types";
import { gstinOptional, optionalText, uuid, uuidOptional } from "@/lib/validation/common";
import { CANCEL_FOOD } from "./types";

/**
 * Inputs of the online-channel actions (lib/channels/actions.ts). The database
 * functions check everything again (migration 20261219090000).
 */

const paise = (max: number, label = "Amount") =>
  z.number({ message: `${label} must be a number` }).int(`${label} must be whole paise`).min(0, `${label} cannot be negative`).max(max, `${label} is too large`);

/** The app's order number as staff type or paste it ("#1234 5678" → "12345678"). */
export const channelRef = z
  .string()
  .nullish()
  .transform((v) => (v ? v.replace(/\s/g, "").replace(/^#/, "") : null))
  .transform((v) => (v ? v : null))
  .refine((v) => v === null || /^[A-Za-z0-9#/_-]{1,40}$/.test(v), "Type the order number as it shows on the app (letters and digits)");

export const openChannelOrderSchema = z.object({
  client_uuid: uuid,
  outlet_id: uuid,
  channel_id: uuid,
  channel_order_ref: channelRef,
  brand_id: uuidOptional,
  order_type: z.enum(["delivery", "takeaway"]).default("delivery"),
  customer_name: optionalText(100),
  note: optionalText(300),
});

export const setOrderChannelSchema = z.object({
  order_id: uuid,
  channel_id: uuidOptional,
  channel_order_ref: channelRef,
  brand_id: uuidOptional,
});

export const setOrderChargesSchema = z.object({
  order_id: uuid,
  packing_charge_paise: paise(1_00_000_00, "Packing charge").nullish(),
  delivery_charge_paise: paise(1_00_000_00, "Delivery charge").nullish(),
});

export const cancelChannelOrderSchema = z.object({
  order_id: uuid,
  reason: z.string().trim().min(3, "Give a reason (at least 3 letters)").max(200, "Keep the reason under 200 letters"),
  compensation_paise: paise(1_00_000_00, "Compensation").nullish(),
  food: z.enum(CANCEL_FOOD, { message: "Say what happened to the food" }),
  /** A manager's PIN approval (kind cancel_order) when the food was cooked and my role may not cancel. */
  approval_id: uuidOptional,
});

/** Close an app order: the app pays later (lib/settle/actions.ts settleChannelOrderAction). */
export const channelSettleSchema = z.object({
  order_id: uuid,
  bill_no: z.coerce.number().int().min(1).max(MAX_BILL_NO).default(1),
  expected_total_paise: paise(99_99_99_99_999, "Total"),
});

export const channelSchema = z
  .object({
    id: uuidOptional,
    name: z.string().trim().min(1, "Name the app").max(40, "Keep the name under 40 letters"),
    tax_by_operator: z.boolean().default(true),
    operator_name: optionalText(120),
    operator_gstin: gstinOptional,
    price_markup_percent: z.coerce.number({ message: "Markup must be a number" }).min(0, "Markup cannot be negative").max(100, "Markup can be at most 100%"),
    packing_charge_paise: paise(10_000_00, "Packing charge"),
    commission_percent: z.coerce.number({ message: "Commission must be a number" }).min(0).max(60, "Commission can be at most 60%"),
    is_active: z.boolean().default(true),
  });

export const channelPricesSchema = z.object({
  channel_id: uuid,
  /** price_paise null = take the dish off the price list (it follows the markup again). */
  prices: z
    .array(z.object({ product_id: uuid, price_paise: paise(99_99_99_99_999, "Price").nullable() }))
    .min(1, "Change at least one price")
    .max(1000, "Save at most 1,000 prices at a time"),
});

export const brandSchema = z.object({
  id: uuidOptional,
  name: z.string().trim().min(1, "Name the brand").max(60, "Keep the name under 60 letters"),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Pick a colour"),
  is_active: z.boolean().default(true),
});

export const assignBrandSchema = z.object({
  brand_id: uuidOptional,
  category_ids: z.array(uuid).max(500).default([]),
  product_ids: z.array(uuid).max(2000).default([]),
});

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date");

export const payoutSchema = z
  .object({
    id: uuidOptional,
    channel_id: uuid,
    outlet_id: uuidOptional,
    period_from: isoDate,
    period_to: isoDate,
    paid_on: isoDate.nullish().transform((v) => v || null),
    reference: optionalText(60),
    note: optionalText(300),
    orders_gross_paise: paise(1_000_000_000_00),
    commission_paise: paise(1_000_000_000_00),
    commission_gst_paise: paise(1_000_000_000_00),
    pg_fee_paise: paise(1_000_000_000_00),
    pg_fee_gst_paise: paise(1_000_000_000_00),
    ads_paise: paise(1_000_000_000_00),
    ads_gst_paise: paise(1_000_000_000_00),
    tds_paise: paise(1_000_000_000_00),
    tcs_paise: paise(1_000_000_000_00),
    refunds_paise: paise(1_000_000_000_00),
    other_deductions_paise: paise(1_000_000_000_00),
    compensation_paise: paise(1_000_000_000_00),
    net_paid_paise: paise(1_000_000_000_00),
    lines: z
      .array(z.object({ channel_order_ref: z.string().trim().min(1).max(40), amount_paise: z.number().int() }))
      .max(5000, "Paste at most 5,000 order lines")
      .default([]),
  })
  .refine((v) => v.period_to >= v.period_from, { path: ["period_to"], message: "The period ends before it starts" });

export const payoutPeriodSchema = z.object({
  channel_id: uuid,
  outlet_id: uuidOptional,
  period_from: isoDate,
  period_to: isoDate,
});

export const settlePayoutSchema = z.object({ payout_id: uuid, settled: z.boolean() });

export type ChannelInput = z.input<typeof channelSchema>;
export type PayoutInput = z.input<typeof payoutSchema>;
