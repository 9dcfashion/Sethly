import { z } from "zod";
import { normaliseMobile, isValidGstin, normaliseGstin } from "@/lib/gst";
import { TRADE_TOOLS } from "./tools";
import { serialSchema } from "./sale-schema";

const uuid = z.uuid("Something is missing. Refresh the page and try again.");
const paise = z.number().int("Amounts are in whole paise").min(0).max(99_99_99_99_999);
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));
const reason = z.string().trim().min(3, "Give a reason").max(300);
const moneyMode = z.enum(["cash", "upi", "card", "bank_transfer"], "Say how it was paid");

export const setTradeToolsSchema = z.object({
  tools: z.array(z.enum(TRADE_TOOLS.map((t) => t.key) as [string, ...string[]])).max(TRADE_TOOLS.length),
});

export const registerSerialsSchema = z.object({
  product_id: uuid,
  outlet_id: uuid,
  serials: z.array(serialSchema).min(1, "Scan at least one serial number").max(500, "At most 500 at a time"),
  purchase_bill_id: uuid.nullish(),
  add_stock: z.boolean().default(false),
  note: text(300),
});

export const findSerialSchema = z.object({ code: z.string().trim().min(2, "Scan or type a serial number").max(80) });

export const serialsInStockSchema = z.object({ product_id: uuid, outlet_id: uuid });

export const replaceSerialSchema = z.object({
  client_uuid: uuid,
  invoice_item_id: uuid,
  old_serial: serialSchema,
  new_serial: serialSchema,
  reason,
  old_goes_to: z.enum(["defective", "in_stock"]).default("defective"),
});

export const returnSerialSchema = z.object({
  serial_id: uuid,
  reason,
  refund_mode: moneyMode.default("cash"),
  defective: z.boolean().default(false),
});

export const setSerialStatusSchema = z.object({
  serial_id: uuid,
  status: z.enum(["in_stock", "defective", "gone"]),
  note: text(300),
});

export const addSaleSerialSchema = z.object({ invoice_item_id: uuid, serial: serialSchema });

export const sellVouchersSchema = z.object({
  client_uuid: uuid,
  outlet_id: uuid,
  quantity: z.coerce.number().int("Whole vouchers only").min(1, "At least one voucher").max(500, "At most 500 at a time"),
  value_paise: paise.min(100, "A voucher is worth at least ₹1").max(1_00_000_00, "A voucher is worth at most ₹1,00,000"),
  expires_on: z.iso.date().nullish(),
  customer: z
    .object({
      name: text(150),
      phone: z
        .string()
        .nullish()
        .transform((v) => (v && v.trim() ? normaliseMobile(v) : null)),
      gstin: z
        .string()
        .nullish()
        .transform((v) => (v && v.trim() ? normaliseGstin(v) : null))
        .refine((v) => v === null || isValidGstin(v), "Enter a valid GSTIN"),
    })
    .default({ name: null, phone: null, gstin: null }),
  mode: moneyMode,
  reference: text(100),
  note: text(300),
});

export const checkVoucherSchema = z.object({ code: z.string().trim().min(4, "Type the voucher code").max(40) });

export const cancelVoucherSchema = z.object({ voucher_id: uuid, reason });

export const settleDueSchema = z.object({
  due_id: uuid,
  received_paise: paise,
  received_on: z.iso.date().nullish(),
  mode: z.enum(["bank_transfer", "upi", "cheque", "cash", "card"]).default("bank_transfer"),
  reference: text(100),
  note: text(300),
});

export const saveKitSchema = z.object({
  kit_id: uuid,
  items: z
    .array(z.object({ component_id: uuid, quantity: z.string().trim().regex(/^\d{1,6}(\.\d{1,3})?$/, "Enter how many go in one kit") }))
    .max(30, "A kit can have at most 30 items"),
});

export const setMetalRateSchema = z.object({
  metal: z.enum(["gold", "silver", "platinum"]),
  purity: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[0-9]{2,3}(K|[0-9])?$/, "Purity like 22K, 18K or 916"),
  rate_per_g_paise: paise.min(1, "Enter the rate per gram"),
});

export const sellUsedSchema = z.object({
  client_uuid: uuid,
  outlet_id: uuid,
  serial_id: uuid,
  sale_paise: paise.min(1, "Enter the selling price"),
  customer: z
    .object({
      name: text(150),
      phone: z
        .string()
        .nullish()
        .transform((v) => (v && v.trim() ? normaliseMobile(v) : null)),
      address: text(400),
    })
    .default({ name: null, phone: null, address: null }),
  mode: moneyMode,
  reference: text(100),
});

export const productSerialsSchema = z.object({
  product_id: uuid,
  track_serials: z.boolean(),
  warranty_months: z.coerce.number().int().min(0).max(120).nullish(),
});
