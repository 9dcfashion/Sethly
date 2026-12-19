import { z } from "zod";

/**
 * Settings → Shop extras (`public.retail_settings`, one row per business).
 * Limits are the database checks of 20261219100000_retail_extras.sql.
 */

/** EAN-13 prefixes kept for in-store labels: what a counter scale prints first. */
export const SCALE_PREFIXES = ["20", "21", "22", "23", "24", "25", "26", "27", "28", "29"] as const;
export const SCALE_CODE_DIGITS = [4, 5, 6] as const;
export const SCALE_WEIGHT_DECIMALS = [3, 2, 1, 0] as const;

const wholeIn = (allowed: readonly number[], message: string) =>
  z.union([z.number(), z.string()]).transform((v, ctx) => {
    const n = Number(String(v).trim());
    if (String(v).trim() === "" || !allowed.includes(n)) {
      ctx.addIssue({ code: "custom", message });
      return z.NEVER;
    }
    return n;
  });

export const retailSettingsSchema = z.object({
  scale_enabled: z.boolean(),
  /** Sorted, no repeats. */
  scale_prefixes: z
    .array(z.enum(SCALE_PREFIXES, { message: "Labels start with 20 to 29" }))
    .min(1, "Pick at least one number the labels start with")
    .max(SCALE_PREFIXES.length)
    .transform((list) => [...new Set(list)].sort()),
  scale_code_digits: wholeIn(SCALE_CODE_DIGITS, "Pick 4, 5 or 6 digits"),
  scale_value: z.enum(["weight", "price"], { message: "Pick weight or price" }),
  scale_weight_decimals: wholeIn(SCALE_WEIGHT_DECIMALS, "Pick how the weight is written"),
  scale_label_is_net: z.boolean(),
});

export type RetailSettingsInput = z.input<typeof retailSettingsSchema>;
export type RetailSettingsData = z.output<typeof retailSettingsSchema>;
