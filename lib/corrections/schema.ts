import { z } from "zod";
import { gstinOptional, mobileOptional, optionalText, pincodeOptional, stateCodeOptional, uuid, uuidOptional } from "@/lib/validation/common";

const reason = z.string().trim().min(3, "Say why, in a few words").max(200, "Keep the reason under 200 letters");
const paise = z.number().int().positive("Enter an amount more than zero").max(100_000_000_000, "Too large");

export const reissuePlanSchema = z.object({ invoice_id: uuid, customer_id: uuidOptional });

export const reissueSchema = z.object({
  invoice_id: uuid,
  client_uuid: uuid,
  reason,
  customer_id: uuidOptional,
  buyer: z
    .object({
      name: optionalText(150),
      gstin: gstinOptional,
      phone: mobileOptional,
      address: optionalText(200),
      pincode: pincodeOptional,
      state_code: stateCodeOptional,
    })
    .optional(),
  approval_id: uuidOptional,
});

export const saveIrnSchema = z.object({
  invoice_id: uuid,
  irn: z
    .string()
    .trim()
    .transform((v) => v.replace(/\s/g, "").toLowerCase())
    .refine((v) => /^[0-9a-f]{64}$/.test(v), "The IRN is the 64-character number on the IRP's reply"),
  ack_no: z
    .string()
    .trim()
    .transform((v) => v.replace(/\s/g, ""))
    .refine((v) => /^\d{1,20}$/.test(v), "Enter the acknowledgement number (digits only)"),
  ack_date: z.string().trim().min(10, "Enter the acknowledgement date and time"),
  signed_qr: z.string().trim().max(6000, "The signed QR code is too long").nullish(),
  source: z.enum(["manual", "irp_json"]).default("manual"),
});

export const cancelIrnSchema = z.object({
  invoice_id: uuid,
  reason_code: z.number().int().min(1).max(4),
  remark: z.string().trim().max(100).nullish(),
});

export const REFUND_MODES = ["card", "upi", "cash", "bank_transfer", "store_credit"] as const;
export const COMMERCIAL_REFUND_MODES = ["card", "upi", "cash", "bank_transfer"] as const;

export const valueNoteSchema = z.object({
  invoice_id: uuid,
  client_uuid: uuid,
  reason,
  kind: z.enum(["price_drop", "rate_difference", "other"]).default("price_drop"),
  lines: z.array(z.object({ invoice_item_id: uuid, amount_paise: paise })).min(1, "Enter the amount to give back").max(200),
  refund_mode: z.enum(REFUND_MODES).nullish(),
  /** A cash refund above the person's limit: the manager's approval (kind return_override, this bill). */
  approval_id: uuid.nullish(),
});

export const commercialNoteSchema = z.object({
  client_uuid: uuid,
  invoice_id: uuid,
  amount_paise: paise,
  reason,
  refund_mode: z.enum(COMMERCIAL_REFUND_MODES).nullish(),
});

export const amendmentSchema = z.object({
  invoice_id: uuid,
  kind: z.enum(["buyer_gstin", "b2c_to_b2b", "place_of_supply"]),
  gstin: gstinOptional,
  name: optionalText(150),
  address: optionalText(200),
  place_of_supply_state: stateCodeOptional,
  reason,
});

export const withdrawAmendmentSchema = z.object({ id: uuid, reason });
