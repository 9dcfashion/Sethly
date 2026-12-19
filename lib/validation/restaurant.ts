import { z } from "zod";
import {
  MAX_BILL_NO,
  ORDER_TYPES,
  SETTABLE_ITEM_STATUSES,
  STAFF_ORDER_CHANNELS,
} from "@/lib/restaurant/types";
import { mobileOptional, optionalText, quantityRequired, uuid, uuidOptional } from "./common";

/**
 * Inputs of the restaurant RPCs (docs/RESTAURANTS.md §2.1), shared by the order,
 * kitchen and menu screens and by lib/restaurant/actions.ts. Prices of menu
 * items are never sent: the database snapshots them (decision 6).
 */

/** The largest quantity one order line may carry (add_order_items / update_order_item check the same). */
export const MAX_ORDER_QUANTITY = 9_999;
/** Lines one "add items" call may carry. */
export const MAX_ITEMS_PER_CALL = 100;
/** Items one bulk call (kitchen bump, split, sold out) may touch. */
export const MAX_BULK_IDS = 200;

const paise = z.number().int("Amounts must be whole paise").min(0).max(99_99_99_99_999);

/** 1..20, from a number or a form string. */
const billNo = z.coerce
  .number({ message: "Pick a bill" })
  .int("Pick a bill")
  .min(1, "Pick a bill")
  .max(MAX_BILL_NO, `There can be at most ${MAX_BILL_NO} bills`);

/** A reason staff must give (void, comp, cancel, reject): 3..200 characters. */
export const reasonText = z
  .string({ message: "Give a reason" })
  .trim()
  .min(3, "Give a reason (at least 3 characters)")
  .max(200, "Keep the reason under 200 characters");

/** Quantity as a decimal string with up to 3 places, more than zero. */
export const orderQuantity = quantityRequired.refine(
  (q) => Number(q) <= MAX_ORDER_QUANTITY,
  `Quantity can be at most ${MAX_ORDER_QUANTITY}`,
);

/** Number of guests at the table (1..99), blank = not recorded. */
export const guestsOptional = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((v, ctx) => {
    if (v === null || v === undefined || String(v).trim() === "") return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 99) {
      ctx.addIssue({ code: "custom", message: "Guests must be between 1 and 99" });
      return z.NEVER;
    }
    return n;
  });

/**
 * GST rate of an open item, from a number or a form select. Blank stays null
 * (so "Select the GST rate" shows) instead of silently becoming 0%.
 */
const gstRateOptional = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((v, ctx) => {
    if (v === null || v === undefined || String(v).trim() === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      ctx.addIssue({ code: "custom", message: "Select the GST rate" });
      return z.NEVER;
    }
    return n;
  });

const uuidList = (what: string) =>
  z
    .array(uuid)
    .min(1, `Select at least one ${what}`)
    .max(MAX_BULK_IDS, `Select at most ${MAX_BULK_IDS} at a time`)
    .transform((ids) => [...new Set(ids)]);

/** `orders.discount`: a fixed amount in paise or a percentage (0..100, 2 decimals). */
export const orderDiscountSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("amount"), paise }),
  z.object({
    kind: z.literal("percent"),
    percent: z.coerce
      .number()
      .min(0, "Discount must be between 0% and 100%")
      .max(100, "Discount must be between 0% and 100%")
      .transform((n) => Math.round(n * 100) / 100),
  }),
]);

/** Service charge percentage (0..20, 2 decimals). */
export const serviceChargePercent = z.coerce
  .number({ message: "Enter a percentage" })
  .min(0, "Service charge must be between 0% and 20%")
  .max(20, "Service charge must be between 0% and 20%")
  .transform((n) => Math.round(n * 100) / 100);

// ── open_order ───────────────────────────────────────────────────────────────

export const openOrderSchema = z.object({
  client_uuid: uuid,
  outlet_id: uuid,
  order_type: z.enum(ORDER_TYPES, { message: "Pick dine-in, takeaway or delivery" }),
  channel: z.enum(STAFF_ORDER_CHANNELS).default("counter"),
  table_id: uuidOptional,
  guests: guestsOptional,
  customer_id: uuidOptional,
  customer_name: optionalText(100),
  customer_phone: mobileOptional,
  delivery_address: optionalText(400),
  note: optionalText(300),
});

// ── add_order_items ──────────────────────────────────────────────────────────

/**
 * One line to add. A menu item sends `product_id` (+ add-ons); its name, price
 * and GST are taken from the menu by the database. An open item (no product)
 * sends `name`, `unit_price_paise` and `gst_rate` instead.
 */
export const orderItemInputSchema = z
  .object({
    product_id: uuidOptional,
    quantity: orderQuantity,
    modifier_ids: z
      .array(uuid)
      .max(30, "Too many add-ons on one item")
      .nullish()
      .transform((ids) => [...new Set(ids ?? [])]),
    note: optionalText(200),
    bill_no: billNo.nullish().transform((v) => v ?? null),
    client_uuid: uuidOptional,
    name: optionalText(200),
    unit_price_paise: paise.nullish().transform((v) => v ?? null),
    gst_rate: gstRateOptional,
    /** Open items only: is the typed price inclusive of GST? (default yes, like the menu). */
    price_includes_tax: z.boolean().default(true),
  })
  .superRefine((item, ctx) => {
    if (item.product_id) return;
    if (!item.name) ctx.addIssue({ code: "custom", path: ["name"], message: "Enter the item name" });
    if (item.unit_price_paise === null || item.unit_price_paise <= 0) {
      ctx.addIssue({ code: "custom", path: ["unit_price_paise"], message: "Enter a price more than zero" });
    }
    if (item.gst_rate === null) ctx.addIssue({ code: "custom", path: ["gst_rate"], message: "Select the GST rate" });
    if (item.modifier_ids.length > 0) {
      ctx.addIssue({ code: "custom", path: ["modifier_ids"], message: "Add-ons can only go on menu items" });
    }
  })
  .transform((item) =>
    item.product_id
      ? // Never send a price for a menu item: the database snapshots it.
        { ...item, name: null, unit_price_paise: null, gst_rate: null, price_includes_tax: true }
      : item,
  );

export const addOrderItemsSchema = z.object({
  order_id: uuid,
  items: z
    .array(orderItemInputSchema)
    .min(1, "Add at least one item")
    .max(MAX_ITEMS_PER_CALL, `Add at most ${MAX_ITEMS_PER_CALL} items at a time`),
});

// ── item changes ─────────────────────────────────────────────────────────────

/**
 * update_order_item: a null quantity keeps the quantity. The note is always
 * replaced (null or blank clears it), so send the current note with a quantity change.
 */
export const updateOrderItemSchema = z.object({
  item_id: uuid,
  quantity: orderQuantity.nullish().transform((v) => v ?? null),
  note: optionalText(200),
});

export const removeOrderItemSchema = z.object({ item_id: uuid });

export const voidOrderItemSchema = z.object({
  item_id: uuid,
  reason: reasonText,
  /** Cancel only this many ("1 of 2 cappuccinos"). Unset = the whole line. */
  quantity: orderQuantity.nullish().transform((v) => v ?? null),
});

export const compOrderItemSchema = z
  .object({
    item_id: uuid,
    comp: z.boolean(),
    reason: z.string().trim().max(200, "Keep the reason under 200 characters").nullish(),
  })
  .superRefine((v, ctx) => {
    if (v.comp && (v.reason ?? "").length < 3) {
      ctx.addIssue({ code: "custom", path: ["reason"], message: "Give a reason (at least 3 characters)" });
    }
  })
  .transform((v) => ({ ...v, reason: v.comp ? (v.reason ?? null) : null }));

export const setItemStatusSchema = z.object({
  item_ids: uuidList("item"),
  status: z.enum(SETTABLE_ITEM_STATUSES),
});

export const setItemBillSchema = z.object({
  item_ids: uuidList("item"),
  bill_no: billNo,
});

// ── order changes ────────────────────────────────────────────────────────────

/** Every RPC that takes only the order: send_kot, hand_over_order, accept_order. */
export const orderIdSchema = z.object({ order_id: uuid });

export const moveOrderSchema = z.object({
  order_id: uuid,
  /** Null = no table (the takeaway shelf). */
  table_id: uuidOptional,
});

export const mergeOrdersSchema = z
  .object({ from_order_id: uuid, into_order_id: uuid })
  .refine((v) => v.from_order_id !== v.into_order_id, {
    path: ["into_order_id"],
    message: "Pick a different order to merge into",
  });

/**
 * update_order: only the fields present are changed (an explicit null clears
 * one). `discount` needs `sales.discount`; `service_charge_percent` may only be
 * 0 or the outlet's own value (the database checks both).
 */
export const updateOrderSchema = z
  .object({
    order_id: uuid,
    guests: guestsOptional.optional(),
    order_type: z.enum(ORDER_TYPES).optional(),
    customer_id: uuidOptional.optional(),
    customer_name: optionalText(100).optional(),
    customer_phone: mobileOptional.optional(),
    delivery_address: optionalText(400).optional(),
    note: optionalText(300).optional(),
    discount: orderDiscountSchema.nullable().optional(),
    service_charge_percent: serviceChargePercent.optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== "order_id"), { message: "Nothing to change" });

export const setOrderBilledSchema = z.object({ order_id: uuid, billed: z.boolean() });

export const cancelOrderSchema = z.object({ order_id: uuid, reason: reasonText });

export const rejectOrderSchema = z.object({ order_id: uuid, reason: reasonText });

// ── settle (used by the settle flow, not by lib/restaurant/actions.ts) ───────

export const ensureOrderBillSchema = z.object({ order_id: uuid, bill_no: billNo });

export const linkOrderBillSchema = z.object({ order_id: uuid, bill_no: billNo, invoice_id: uuid });

// ── menu ─────────────────────────────────────────────────────────────────────

export const setSoldOutSchema = z.object({
  product_ids: uuidList("dish"),
  sold_out: z.boolean(),
});

// ── Types ────────────────────────────────────────────────────────────────────

export type OrderDiscountInput = z.input<typeof orderDiscountSchema>;
export type OpenOrderInput = z.input<typeof openOrderSchema>;
export type OpenOrderData = z.output<typeof openOrderSchema>;
export type OrderItemInput = z.input<typeof orderItemInputSchema>;
export type OrderItemData = z.output<typeof orderItemInputSchema>;
export type AddOrderItemsInput = z.input<typeof addOrderItemsSchema>;
export type UpdateOrderItemInput = z.input<typeof updateOrderItemSchema>;
export type VoidOrderItemInput = z.input<typeof voidOrderItemSchema>;
export type CompOrderItemInput = z.input<typeof compOrderItemSchema>;
export type SetItemStatusInput = z.input<typeof setItemStatusSchema>;
export type SetItemBillInput = z.input<typeof setItemBillSchema>;
export type MoveOrderInput = z.input<typeof moveOrderSchema>;
export type MergeOrdersInput = z.input<typeof mergeOrdersSchema>;
export type UpdateOrderInput = z.input<typeof updateOrderSchema>;
export type UpdateOrderData = z.output<typeof updateOrderSchema>;
export type CancelOrderInput = z.input<typeof cancelOrderSchema>;
export type RejectOrderInput = z.input<typeof rejectOrderSchema>;
export type SetSoldOutInput = z.input<typeof setSoldOutSchema>;
