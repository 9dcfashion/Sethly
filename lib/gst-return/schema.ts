import { z } from "zod";
import { gstinOptional, optionalText, pincodeOptional, stateCodeOptional } from "@/lib/validation/common";

/** "2026-11" */
export const monthKey = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Choose a month");

export const lockMonthSchema = z.object({
  month: monthKey,
  note: optionalText(200),
});

export const unlockMonthSchema = z.object({
  month: monthKey,
  reason: z.string().trim().min(3, "Say why the month is being unlocked").max(200, "Keep the reason short"),
});

export const gstSettingsSchema = z.object({
  einvoice_enabled: z.boolean(),
});

const vehicle = z
  .string()
  .nullish()
  .transform((v) => (v ? v.replace(/[^A-Za-z0-9]/g, "").toUpperCase() : null))
  .refine((v) => v === null || v === "" || /^[A-Z0-9]{4,20}$/.test(v), "Enter the vehicle number, e.g. MH12AB1234")
  .transform((v) => v || null);

// The vehicle can be added later (e-way bill part B), so nothing here is required.
export const transportSchema = z.object({
  invoice_id: z.uuid(),
  ship_to_name: optionalText(100),
  ship_to_gstin: gstinOptional,
  ship_to_address: optionalText(200),
  ship_to_city: optionalText(50),
  ship_to_pincode: pincodeOptional,
  ship_to_state_code: stateCodeOptional,
  transporter_id: z
    .string()
    .nullish()
    .transform((v) => (v && v.trim() ? v.trim().toUpperCase() : null))
    .refine((v) => v === null || /^[0-9A-Z]{15}$/.test(v), "Transporter ID is the 15-character GSTIN or TRANSIN"),
  transporter_name: optionalText(100),
  transport_mode: z.enum(["road", "rail", "air", "ship"]).nullish().transform((v) => v ?? null),
  vehicle_number: vehicle,
  vehicle_type: z.enum(["regular", "odc"]).default("regular"),
  distance_km: z
    .union([z.string(), z.number()])
    .nullish()
    .transform((v) => (v === null || v === undefined || v === "" ? null : Number(v)))
    .refine((v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 4000), "Distance is 0 to 4,000 km (0 lets the portal work it out)"),
  transport_doc_number: optionalText(15),
  transport_doc_date: z
    .string()
    .nullish()
    .transform((v) => (v && v.trim() ? v.trim() : null))
    .refine((v) => v === null || /^\d{4}-\d{2}-\d{2}$/.test(v), "Enter a valid date"),
  eway_bill_number: z
    .string()
    .nullish()
    .transform((v) => (v ? v.replace(/\s/g, "") : null))
    .refine((v) => v === null || v === "" || /^\d{12}$/.test(v), "The e-way bill number has 12 digits")
    .transform((v) => v || null),
});

export type TransportInput = z.input<typeof transportSchema>;
