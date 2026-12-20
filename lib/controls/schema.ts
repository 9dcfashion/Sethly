import { z } from "zod";
import { APPROVAL_DOCUMENT_TYPES, APPROVAL_KINDS } from "@/lib/approvals/types";
import { approvalLineSchema } from "@/lib/approvals/schema";
import { uuid, uuidOptional } from "@/lib/validation/common";

const deviceKey = z.string().trim().min(8).max(80).nullish();
const deviceLabel = z.string().trim().max(80).nullish();

export const remoteRequestSchema = z.object({
  outlet_id: uuid,
  kind: z.enum(APPROVAL_KINDS),
  percent: z.number().min(0).max(100).nullish(),
  amount_paise: z.number().int().min(0).max(99_999_999_999).nullish(),
  reason: z.string().trim().max(300).nullish(),
  summary: z.string().trim().max(300).nullish(),
  document_type: z.enum(APPROVAL_DOCUMENT_TYPES).nullish(),
  document_id: uuidOptional,
  document_ref: z.string().trim().max(80).nullish(),
  document_label: z.string().trim().max(200).nullish(),
  lines: z.array(approvalLineSchema).max(200).nullish(),
  device_key: deviceKey,
  device_label: deviceLabel,
});

export const requestIdSchema = z.object({ request_id: uuid });

export const decideRequestSchema = z.object({
  request_id: uuid,
  approve: z.boolean(),
  percent: z.number().gt(0, "Enter the discount").max(100).nullish(),
  /** Keys of the lines it covers; null = the whole bill. */
  lines: z.array(z.string().trim().min(1).max(80)).min(1, "Tick at least one item").max(200).nullish(),
  note: z.string().trim().max(200).nullish(),
});

export const heartbeatSchema = z.object({
  device_key: deviceKey,
  device_label: deviceLabel,
  outlet_id: uuidOptional,
});

export const refusalSchema = z.object({
  outlet_id: uuid,
  action: z.string().trim().min(1).max(40),
  document_type: z.string().trim().max(30).nullish(),
  document_id: uuidOptional,
  document_label: z.string().trim().max(200).nullish(),
  device_key: deviceKey,
  detail: z.record(z.string(), z.union([z.string().max(300), z.number(), z.boolean(), z.null()])).nullish(),
});

export const reviewEventSchema = z.object({ event_id: uuid, note: z.string().trim().max(200).nullish() });

export const reviewDuplicateSchema = z.object({ outlet_id: uuid, a: uuid, b: uuid });

export const recordAttemptSchema = z.object({
  outlet_id: uuid,
  mode: z.enum(["upi", "card", "bank_transfer"]),
  amount_paise: z.number().int().min(1, "Enter the amount").max(99_999_999_999),
  client_ref: z.string().trim().max(80).nullish(),
  invoice_id: uuidOptional,
  reference: z.string().trim().max(80).nullish(),
  note: z.string().trim().max(200).nullish(),
  status: z.enum(["pending", "late_success"]).default("pending"),
});

export const updateAttemptSchema = z.object({
  attempt_id: uuid,
  status: z.enum(["success", "failed", "late_success", "refunded", "kept_as_credit", "verified", "not_received"]),
  refund_mode: z.enum(["upi", "card", "bank_transfer", "cash"]).nullish(),
  refund_reference: z.string().trim().max(80).nullish(),
  reference: z.string().trim().max(80).nullish(),
  note: z.string().trim().max(200).nullish(),
});

export const dayEndSchema = z.object({
  outlet_id: uuid,
  day_ends_at: z.string().regex(/^(0[0-7]:(00|30)|08:00)$/, "Pick a time between midnight and 8:00 am"),
});

export const backdateHoursSchema = z.object({
  hours: z.coerce.number().int().min(1, "At least 1 hour").max(720, "At most 30 days"),
});
