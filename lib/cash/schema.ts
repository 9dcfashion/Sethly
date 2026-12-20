import { z } from "zod";
import { isoDate, uuid, uuidOptional } from "@/lib/validation/common";
import { DENOMINATIONS } from "./drawer";

const MAX_PAISE = 99_99_99_99_999;

export const paiseAmount = z.number().int().min(0).max(MAX_PAISE);
const positivePaise = z.number().int().min(1, "Enter the amount").max(MAX_PAISE, "That amount is too large");

/** {"500": 4, …}: only real notes, whole counts. */
export const noteCountsSchema = z
  .record(z.string(), z.number().int().min(0).max(1_000_000))
  .refine((v) => Object.keys(v).every((k) => (DENOMINATIONS as readonly number[]).includes(Number(k))), "Count the notes again")
  .nullish();

export const openShiftSchema = z.object({
  outlet_id: uuid,
  float_paise: paiseAmount,
  denominations: noteCountsSchema,
});

export const cashMovementSchema = z.object({
  outlet_id: uuid,
  kind: z.enum(["paid_out", "pickup", "cash_in", "rider_float"]),
  amount_paise: positivePaise,
  category: z.string().trim().max(40).nullish(),
  note: z.string().trim().max(200, "Keep the note under 200 letters").nullish(),
  approval_id: uuidOptional,
  /** rider_float: the rider taking the change out. */
  rider_id: uuidOptional,
});

export const voidMovementSchema = z.object({
  movement_id: uuid,
  reason: z.string().trim().min(3, "Give a short reason").max(200),
});

export const closeShiftSchema = z.object({
  shift_id: uuid,
  counted_cash_paise: paiseAmount,
  denominations: noteCountsSchema,
  variance_reason: z.string().trim().max(300).nullish(),
  expected_cash_paise: z.number().int().nullish(),
});

export const fixPaymentModeSchema = z.object({
  payment_id: uuid,
  to_mode: z.enum(["cash", "upi", "card", "bank_transfer"]),
  amount_paise: positivePaise.nullish(),
  reason: z.string().trim().min(3, "Give a short reason").max(300),
  approval_id: uuidOptional,
});

export const closeDayCountedSchema = z.object({
  outlet_id: uuid,
  date: isoDate,
  counted_cash_paise: paiseAmount,
  denominations: noteCountsSchema,
  variance_reason: z.string().trim().max(300).nullish(),
  note: z.string().trim().max(500).nullish(),
  closing_float_paise: paiseAmount.nullish(),
  expected_cash_paise: z.number().int().nullish(),
});
