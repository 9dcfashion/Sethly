import { z } from "zod";
import { uuid } from "@/lib/validation/common";
import { timeToMinutes } from "./happy-hour";

/** Zod schemas of the café actions (lib/cafe/actions.ts). Limits match 20261221050000_cafe_wave2.sql. */

const clockTime = z
  .string()
  .trim()
  .refine((v) => timeToMinutes(v) !== null, "Enter a time like 16:00");

export const happyHourSchema = z
  .object({
    id: uuid.nullish(),
    name: z.string().trim().min(1, "Give it a name").max(60),
    outlet_id: uuid.nullish(),
    percent_off: z.coerce.number().gt(0, "Enter how much off").max(90, "At most 90 % off"),
    starts_at: clockTime,
    ends_at: clockTime,
    days: z.array(z.number().int().min(1).max(7)).min(1, "Pick at least one day").max(7),
    product_ids: z.array(uuid).max(500).default([]),
    category_ids: z.array(uuid).max(100).default([]),
    is_active: z.boolean().default(true),
  })
  .refine((v) => v.product_ids.length + v.category_ids.length > 0, { message: "Pick the dishes or sections it covers", path: ["product_ids"] })
  .refine((v) => timeToMinutes(v.starts_at) !== timeToMinutes(v.ends_at), { message: "Start and end cannot be the same", path: ["ends_at"] });

export type HappyHourInput = z.input<typeof happyHourSchema>;

export const idSchema = z.object({ id: uuid });

export const cafeRulesSchema = z.object({
  outlet_id: uuid,
  shelf_served_default: z.boolean().optional(),
  served_prices: z
    .array(z.object({ product_id: uuid, served_price_paise: z.number().int().min(0).max(99_999_999_999).nullable() }))
    .max(500)
    .optional(),
});

export const handOverSchema = z
  .object({
    outlet_id: uuid,
    order_ids: z.array(uuid).min(1).max(200).nullish(),
    from_user: uuid.nullish(),
    to_user: uuid,
  })
  .refine((v) => (v.order_ids && v.order_ids.length > 0) || !!v.from_user, { message: "Say whose tables to hand over" });

export const outletSchema = z.object({ outlet_id: uuid });

/** Settings → Restaurant and café: dishes on billing-screen bills go to the kitchen screen (wave 3). */
export const billKotSchema = z.object({ outlet_id: uuid, on: z.boolean() });

/** Write off money still due on a bill (UPI never received, a guest who never paid at pickup). */
export const writeOffDueSchema = z.object({ invoice_id: uuid, reason: z.string().trim().min(3, "Give a reason").max(200) });

export const cannotMakeSchema = z.object({
  item_ids: z.array(uuid).min(1).max(20),
  /** Part of one line ("1 of 3"); null = the whole dish. */
  quantity: z.number().positive().max(9999).nullish(),
  reason: z.string().trim().min(3, "Say why (at least 3 letters)").max(200),
  sold_out: z.boolean().default(false),
});

export const itemIdsSchema = z.object({ item_ids: z.array(uuid).min(1).max(200) });

export const shelfServedSchema = z.object({ item_id: uuid, served: z.boolean() });

export const itemIdSchema = z.object({ item_id: uuid });

export const offlineKotSchema = z.object({
  client_uuid: uuid,
  outlet_id: uuid,
  order_type: z.enum(["dine_in", "takeaway"]),
  order_id: uuid.nullish(),
  table_id: uuid.nullish(),
  customer_name: z.string().trim().max(100).nullish(),
  note: z.string().trim().max(300).nullish(),
  offline_label: z.string().trim().min(1).max(40),
  taken_at: z.iso.datetime({ offset: true }),
  printed: z.boolean(),
  items: z
    .array(
      z.object({
        product_id: uuid,
        quantity: z.number().positive().max(9999),
        modifier_ids: z.array(uuid).max(30).default([]),
        note: z.string().trim().max(200).nullish(),
        client_uuid: uuid,
        name: z.string().trim().max(200).nullish(),
      }),
    )
    .min(1)
    .max(100),
});

export type OfflineKotPayload = z.input<typeof offlineKotSchema>;
