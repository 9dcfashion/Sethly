import { z } from "zod";

/**
 * The extra fields a sale carries for specialist trades (validated with the rest of
 * the sale in lib/validation/sales.ts). Kept here so the sale schema only grows by
 * two spread-in lines. The database re-checks all of it (post_sales_invoice_trade).
 */

export const TRADE_PAYMENT_MODES = ["exchange", "finance", "bank_offer", "voucher"] as const;
export type TradeMode = (typeof TRADE_PAYMENT_MODES)[number];

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

/** "tv55-a 1001" -> "TV55-A1001": the shape the database stores. */
export function normaliseSerial(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

export const SERIAL_PATTERN = /^[A-Z0-9][A-Z0-9/._:-]{0,59}$/;

export const serialSchema = z
  .string()
  .transform(normaliseSerial)
  .refine((v) => SERIAL_PATTERN.test(v), "A serial number has letters, digits and - / . _ : only");

export const tradeLineFields = {
  /** One serial (IMEI) per piece of a serial-tracked product. */
  serials: z.array(serialSchema).max(500).optional(),
  /** A second-hand piece sold under the margin scheme: its purchase-value line or its margin line. */
  margin: z.object({ serial_id: z.uuid(), role: z.enum(["cost", "margin"]) }).optional(),
};

/**
 * exchange: the old item (or old gold) taken from the customer.
 * finance / bank_offer: who pays the shop later, and their reference.
 */
export const tradePaymentDetailsSchema = z
  .object({
    description: text(200),
    serial: text(60),
    seller_name: text(150),
    seller_phone: text(20),
    seller_id_proof: text(100),
    hsn_code: text(8),
    gst_rate: z.coerce.number().min(0).max(100).nullish(),
    kind: z.enum(["item", "old_gold"]).nullish(),
    weight_g: z.coerce.number().positive().max(100000).nullish(),
    purity_percent: z.coerce.number().positive().max(100).nullish(),
    rate_per_g_paise: z.number().int().positive().nullish(),
    partner_id: z.uuid().nullish(),
    partner_name: text(80),
    reference: text(100),
  })
  .partial()
  .nullish();

export type TradePaymentDetails = NonNullable<z.input<typeof tradePaymentDetailsSchema>>;
