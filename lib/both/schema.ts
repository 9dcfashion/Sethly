import { z } from "zod";
import { MAX_BULK_IDS, MAX_ITEMS_PER_CALL, orderQuantity } from "@/lib/validation/restaurant";
import { uuid, uuidOptional } from "@/lib/validation/common";

/** Inputs of the shelf-goods and kitchen-cancel actions (lib/both/actions.ts). Prices are never sent. */

const shelfLine = z.object({
  product_id: uuid,
  quantity: orderQuantity,
  bill_no: z.coerce.number().int().min(1).max(20).nullish(),
  client_uuid: uuidOptional,
});

export const addShelfItemsSchema = z.object({
  order_id: uuid,
  items: z.array(shelfLine).min(1, "Add at least one item").max(MAX_ITEMS_PER_CALL, `Add at most ${MAX_ITEMS_PER_CALL} items at a time`),
});

export const updateShelfItemSchema = z.object({ item_id: uuid, quantity: orderQuantity });

export const removeShelfItemSchema = z.object({ item_id: uuid });

export const ackKitchenCancelsSchema = z.object({ item_ids: z.array(uuid).min(1).max(MAX_BULK_IDS) });

export const outletOrdersSchema = z.object({ outlet_id: uuid });

/** The POS bill moved onto a running order: product and quantity only (the order takes the list price). */
export const moveToOrderSchema = z.object({
  order_id: uuid,
  client_uuid: uuid,
  lines: z
    .array(z.object({ product_id: uuid, quantity: orderQuantity }))
    .min(1, "Add items to the bill first")
    .max(MAX_ITEMS_PER_CALL, `A bill can move at most ${MAX_ITEMS_PER_CALL} lines at a time`),
});

/** A running order the POS bill can join (loadJoinableOrdersAction). */
export interface JoinableOrder {
  id: string;
  title: string;
  order_no: number;
  status: "open" | "billed";
  item_count: number;
  total_paise: number;
  created_at: string;
  customer_name: string | null;
}

export type AddShelfItemsInput = z.input<typeof addShelfItemsSchema>;
export type MoveToOrderInput = z.input<typeof moveToOrderSchema>;
