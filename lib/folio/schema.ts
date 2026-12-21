import { z } from "zod";
import { gstinOptional, isoDate, mobileOptional, optionalText, requiredText, stateCodeOptional, uuid } from "@/lib/validation/common";
import { MAX_BILL_NO } from "@/lib/restaurant/types";
import { FOLIO_PAY_MODES, MAX_NIGHTS } from "./money";

const paise = z.number().int("Amounts must be whole paise");

/** Guest and room details (check-in and "Change stay"). */
const guestFields = z.object({
  room_no: z
    .string()
    .trim()
    .min(1, "Enter the room number")
    .max(20, "Room number is too long")
    .transform((v) => v.toUpperCase()),
  guest_name: requiredText("Guest's name", 100),
  guest_phone: mobileOptional,
  guest_gstin: gstinOptional,
  guest_company: optionalText(150),
  guest_address: optionalText(300),
  guest_state_code: stateCodeOptional,
  nightly_rate_paise: paise.positive("Enter the room price per night").max(1_00_000_00, "The room price per night is too high"),
  expected_check_out: isoDate.nullish().transform((v) => v ?? null),
  notes: optionalText(500),
});

const companyNamed = (v: { guest_gstin: string | null; guest_company: string | null }) => !v.guest_gstin || !!v.guest_company;
const companyIssue = { message: "Enter the company name for the GST bill", path: ["guest_company"] };

export const checkInSchema = guestFields.extend({ outlet_id: uuid }).refine(companyNamed, companyIssue);
export type CheckInInput = z.input<typeof checkInSchema>;

export const updateFolioSchema = guestFields.extend({ folio_id: uuid }).refine(companyNamed, companyIssue);
export type UpdateFolioInput = z.input<typeof updateFolioSchema>;

export const cancelFolioSchema = z.object({ folio_id: uuid, reason: optionalText(300) });

export const tenderSchema = z.object({
  mode: z.enum(FOLIO_PAY_MODES),
  amount_paise: paise.positive("Payment amount must be more than zero"),
  reference: optionalText(100),
});

export const checkOutSchema = z.object({
  folio_id: uuid,
  nights: z.number().int().min(0).max(MAX_NIGHTS, `At most ${MAX_NIGHTS} nights`),
  /** What the screen showed as the whole folio: refused when the folio changed meanwhile. */
  expected_total_paise: paise.min(0),
  payments: z.array(tenderSchema).max(5),
});
export type CheckOutInput = z.input<typeof checkOutSchema>;

export const collectSchema = z.object({
  folio_id: uuid,
  client_uuid: uuid,
  payments: z.array(tenderSchema).min(1, "Enter the amount received").max(5),
});
export type CollectInput = z.input<typeof collectSchema>;

export const outletRoomsSchema = z.object({ outlet_id: uuid, on: z.boolean() });

export const openRoomsSchema = z.object({ outlet_id: uuid });

/** Room service from an order: put bill `bill_no` on a guest's room (settleOrderToRoomAction). */
export const roomSettleSchema = z.object({
  order_id: uuid,
  bill_no: z.number().int().min(1).max(MAX_BILL_NO),
  /** The total the cashier saw. When the order changed since, nothing is charged. */
  expected_total_paise: paise.min(1, "There is nothing to charge to the room"),
  folio_id: uuid,
});
