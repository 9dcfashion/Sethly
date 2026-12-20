import { z } from "zod";
import { uuid, uuidOptional } from "@/lib/validation/common";
import { orderDiscountSchema, orderQuantity, reasonText } from "@/lib/validation/restaurant";
import { APPROVAL_DOCUMENT_TYPES, APPROVAL_KINDS, isValidPin, isWeakPin } from "./types";

export const pinText = z
  .string({ message: "Enter the PIN" })
  .trim()
  .refine(isValidPin, "The PIN is 4 to 6 digits");

/** A new PIN: 4 to 6 digits, not 1111 or 1234, typed twice. */
export const newPinSchema = z
  .object({
    pin: pinText.refine((p) => !isWeakPin(p), "Too easy to guess. Avoid 1111 or 1234."),
    confirm: z.string().trim(),
  })
  .refine((v) => v.pin === v.confirm, { message: "The two PINs do not match", path: ["confirm"] });

export const setStaffPinSchema = z.object({
  user_id: uuid,
  pin: pinText.refine((p) => !isWeakPin(p), "Too easy to guess. Avoid 1111 or 1234."),
});

export const listApproversSchema = z.object({
  outlet_id: uuid,
  kind: z.enum(APPROVAL_KINDS),
  percent: z.number().min(0).max(100).nullish(),
});

export const approvalLineSchema = z.object({
  key: z.string().trim().min(1).max(80),
  label: z.string().trim().max(120),
  amount_paise: z.number().int().min(0).max(99_999_999_999),
});

export const grantApprovalSchema = z.object({
  outlet_id: uuid,
  approver_id: uuid,
  pin: pinText,
  kind: z.enum(APPROVAL_KINDS),
  percent: z.number().min(0).max(100).nullish(),
  amount_paise: z.number().int().min(0).max(99_999_999_999).nullish(),
  reason: z.string().trim().max(300).nullish(),
  document_type: z.enum(APPROVAL_DOCUMENT_TYPES).nullish(),
  document_id: uuidOptional,
  document_ref: z.string().trim().max(80).nullish(),
  document_label: z.string().trim().max(200).nullish(),
  /** The device the PIN is typed on (lib/controls/device.ts), for the borrowed-PIN check. */
  device_key: z.string().trim().min(8).max(80).nullish(),
  device_label: z.string().trim().max(80).nullish(),
  /** A discount: the bill's lines (kept with the approval). */
  lines: z.array(approvalLineSchema).max(200).nullish(),
});

export const approvalId = uuid;

export const voidItemApprovedSchema = z.object({
  item_id: uuid,
  reason: reasonText,
  approval_id: approvalId,
  /** Cancel only this many ("1 of 2 cappuccinos"). Unset = the whole line. */
  quantity: orderQuantity.nullish().transform((v) => v ?? null),
});
export const compItemApprovedSchema = z.object({ item_id: uuid, comp: z.boolean(), reason: reasonText, approval_id: approvalId });
export const cancelOrderApprovedSchema = z.object({ order_id: uuid, reason: reasonText, approval_id: approvalId });
export const cancelBillApprovedSchema = z.object({
  invoice_id: uuid,
  reason: z.string().trim().min(3, "Give a reason for cancelling").max(300),
  approval_id: approvalId,
});
export const orderDiscountApprovedSchema = z.object({
  order_id: uuid,
  discount: orderDiscountSchema.nullable(),
  approval_id: approvalId,
});

export const controlSettingsSchema = z.object({
  free_reprints: z.coerce.number().int().min(0, "0 or more").max(20, "At most 20"),
  variance_reason_rupees: z.coerce.number().min(0, "0 or more").max(100000, "Too large"),
  lock_closed_days: z.boolean(),
  /** Wave 2: offline bills older than this need a manager's OK. */
  offline_backdate_hours: z.coerce.number().int().min(1, "At least 1 hour").max(720, "At most 720 hours").optional(),
});
