import { z } from "zod";
import { rupeesOptional, uuid, uuidOptional } from "@/lib/validation/common";
import { COUPON_CODE_PATTERN, normaliseCouponCode } from "./engine";

/**
 * The coupon form (components/coupons/coupon-form.tsx) and saveCouponAction. Money is typed
 * in rupees and comes out in paise; the parsed result has the columns of `public.coupons`.
 */

const isBlank = (v: unknown) => v === null || v === undefined || String(v).trim() === "";

const wholeOptional = (label: string, min: number, max: number) =>
  z
    .union([z.string(), z.number()])
    .nullish()
    .transform((v, ctx) => {
      if (isBlank(v)) return null;
      const s = String(v).trim();
      if (!/^\d+$/.test(s) || Number(s) < min || Number(s) > max) {
        ctx.addIssue({ code: "custom", message: `${label} must be a whole number from ${min} to ${max}` });
        return z.NEVER;
      }
      return Number(s);
    });

const dateOptional = z
  .string()
  .nullish()
  .transform((v, ctx) => {
    const s = (v ?? "").trim();
    if (!s) return null;
    const ok = /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
    if (!ok) {
      ctx.addIssue({ code: "custom", message: "Enter a valid date" });
      return z.NEVER;
    }
    return s;
  });

export interface CouponData {
  id: string | null;
  code: string;
  name: string | null;
  kind: "amount" | "percent";
  amount_paise: number | null;
  percent: number | null;
  max_discount_paise: number | null;
  min_bill_paise: number;
  starts_on: string | null;
  ends_on: string | null;
  outlet_ids: string[];
  applies_to: "any" | "shop" | "cafe";
  total_uses: number | null;
  uses_per_customer: number | null;
  is_active: boolean;
}

export const couponSchema = z
  .object({
    id: uuidOptional,
    code: z
      .string()
      .transform((v) => normaliseCouponCode(v))
      .refine((v) => v.length > 0, "Enter the code customers will give, like LOYAL50")
      .refine((v) => v.length === 0 || COUPON_CODE_PATTERN.test(v), "Use 3 to 24 letters or digits (a - or _ in between is fine)"),
    name: z
      .string()
      .trim()
      .max(80, "Keep the note under 80 letters")
      .nullish()
      .transform((v) => (v ? v : null)),
    kind: z.enum(["amount", "percent"], "Pick ₹ off or % off"),
    amount: rupeesOptional("Amount off"),
    percent: z
      .union([z.string(), z.number()])
      .nullish()
      .transform((v, ctx) => {
        if (isBlank(v)) return null;
        const s = String(v).trim().replace(/%$/, "").trim();
        const n = Number(s);
        if (!/^\d+(\.\d+)?$/.test(s) || !Number.isFinite(n) || n <= 0 || n > 100) {
          ctx.addIssue({ code: "custom", message: "The % off must be more than 0 and at most 100" });
          return z.NEVER;
        }
        return Math.round(n * 100) / 100;
      }),
    max_discount: rupeesOptional("Most off one bill"),
    min_bill: rupeesOptional("Smallest bill"),
    starts_on: dateOptional,
    ends_on: dateOptional,
    outlet_ids: z
      .array(uuid)
      .max(200)
      .nullish()
      .transform((ids) => [...new Set(ids ?? [])]),
    applies_to: z.enum(["any", "shop", "cafe"]).default("any"),
    total_uses: wholeOptional("Uses in all", 1, 1_000_000),
    uses_per_customer: wholeOptional("Uses per customer", 1, 1000),
    is_active: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    const need = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (v.kind === "amount") {
      if (v.amount === null || v.amount <= 0) need("amount", "Enter the amount off, like 50");
      else if (v.min_bill !== null && v.min_bill > 0 && v.amount >= v.min_bill) need("amount", "The amount off must be less than the smallest bill");
    }
    if (v.kind === "percent" && v.percent === null) need("percent", "Enter the % off, like 10");
    if (v.max_discount !== null && v.max_discount <= 0) need("max_discount", "Leave it blank for no limit, or enter an amount");
    if (v.starts_on && v.ends_on && v.ends_on < v.starts_on) need("ends_on", "The last day cannot be before the first day");
    if (v.total_uses !== null && v.uses_per_customer !== null && v.uses_per_customer > v.total_uses) {
      need("uses_per_customer", "Uses per customer cannot be more than the uses in all");
    }
  })
  .transform(
    (v): CouponData => ({
      id: v.id,
      code: v.code,
      name: v.name,
      kind: v.kind,
      amount_paise: v.kind === "amount" ? v.amount : null,
      percent: v.kind === "percent" ? v.percent : null,
      max_discount_paise: v.kind === "percent" ? v.max_discount : null,
      min_bill_paise: v.min_bill ?? 0,
      starts_on: v.starts_on,
      ends_on: v.ends_on,
      outlet_ids: v.outlet_ids,
      applies_to: v.applies_to,
      total_uses: v.total_uses,
      uses_per_customer: v.uses_per_customer,
      is_active: v.is_active,
    }),
  );

export type CouponInput = z.input<typeof couponSchema>;

export const setCouponActiveSchema = z.object({ id: uuid, is_active: z.boolean() });

/** "Apply" at the till: the code, where, and who the customer is when known. */
export const checkCouponSchema = z.object({
  code: z.string().trim().min(1, "Type or scan the coupon code").max(40),
  outlet_id: uuid,
  where: z.enum(["shop", "cafe"]),
  customer_id: uuidOptional,
  phone: z
    .string()
    .trim()
    .max(20)
    .nullish()
    .transform((v) => (v ? v : null)),
});
export type CheckCouponInput = z.input<typeof checkCouponSchema>;
