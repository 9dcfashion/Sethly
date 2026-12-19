import { z } from "zod";
import { mobileOptional, uuid, uuidOptional } from "@/lib/validation/common";
import { COLLECT_MODES } from "./delivery";

/** Inputs of the delivery actions (lib/delivery/actions.ts); the database checks them again. */

const paise = (max: number, label = "Amount") =>
  z.number({ message: `${label} must be a number` }).int(`${label} must be whole paise`).min(0, `${label} cannot be negative`).max(max, `${label} is too large`);

export const orderIdOnly = z.object({ order_id: uuid });

export const updateDeliverySchema = z
  .object({
    order_id: uuid,
    rider_id: uuidOptional.optional(),
    collect_mode: z.enum(COLLECT_MODES).nullable().optional(),
    pay_with_paise: paise(1_00_000_00, "Note").nullable().optional(),
  })
  .refine((v) => v.rider_id !== undefined || v.collect_mode !== undefined || v.pay_with_paise !== undefined, "Nothing to change");

export const refuseDeliverySchema = z.object({
  order_id: uuid,
  reason: z.string().trim().min(3, "Give a reason (at least 3 letters)").max(200, "Keep the reason under 200 letters"),
  /** A manager's PIN approval (kind cancel_order): cooked food and the order's bill. */
  approval_id: uuidOptional,
});

export const riderSchema = z.object({
  id: uuidOptional,
  outlet_id: uuid,
  name: z.string().trim().min(1, "Enter the rider's name").max(60, "Keep the name under 60 letters"),
  phone: mobileOptional,
  float_paise: paise(1_00_000_00, "Float"),
  is_active: z.boolean().default(true),
});

export const deliveryChargeSchema = z.object({ outlet_id: uuid, delivery_charge_paise: paise(10_000_00, "Delivery charge") });

export const handoverSchema = z.object({
  client_uuid: uuid,
  outlet_id: uuid,
  rider_id: uuid,
  orders: z
    .array(z.object({ order_id: uuid, collect_mode: z.enum(COLLECT_MODES).nullable() }))
    .max(200, "Hand over at most 200 orders at a time"),
  cash_paise: paise(1_00_00_000_00, "Cash"),
  rider_upi_paise: paise(1_00_00_000_00, "UPI"),
  float_paise: paise(1_00_000_00, "Float"),
  note: z.string().trim().max(300).nullish().transform((v) => v || null),
});
