import { z } from "zod";
import { MAX_BILL_NO } from "@/lib/restaurant/types";
import { emailOptional, mobileOptional, optionalText, uuid } from "@/lib/validation/common";
import { companyBillSchema } from "@/lib/table-bills/company";
import { tipSchema } from "@/lib/table-bills/tips";
import { SETTLE_MODES } from "./payments";

/**
 * Input of `settleOrderBillAction` (lib/settle/actions.ts), shared by the
 * settle screen and the action. Prices are never sent: the server prices the
 * bill from the order and only checks that the cashier saw the same total.
 */

const paise = z.number().int("Amounts must be whole paise").min(0).max(99_99_99_99_999);

export const settlePaymentSchema = z.object({
  mode: z.enum(SETTLE_MODES, { message: "Pick how the guest paid" }),
  amount_paise: z.number().int().positive("Payment amount must be more than zero").max(99_99_99_99_999),
  reference: optionalText(100),
});

export const settleOrderBillSchema = z
  .object({
    order_id: uuid,
    bill_no: z.coerce
      .number({ message: "Pick a bill" })
      .int("Pick a bill")
      .min(1, "Pick a bill")
      .max(MAX_BILL_NO, `There can be at most ${MAX_BILL_NO} bills`),
    /** The total the cashier saw. When the order changed since, nothing is charged. */
    expected_total_paise: paise,
    payments: z.array(settlePaymentSchema).max(10, "Too many payments on one bill"),
    /** Advance of the booking this order came from, used on this bill (lib/advances). The server checks it. */
    advance_paise: paise.default(0),
    customer: z
      .object({ name: optionalText(100), phone: mobileOptional })
      .default({ name: null, phone: null }),
    email: emailOptional,
    notify: z
      .object({ whatsapp: z.boolean().default(false), email: z.boolean().default(false) })
      .default({ whatsapp: false, email: false }),
    /** The guest agreed to get bills on WhatsApp. */
    whatsapp_opt_in: z.boolean().default(false),
    /** The guest agreed to get offers on WhatsApp. */
    marketing_opt_in: z.boolean().default(false),
    /** A company's GST bill (B2B): name, GSTIN and address on the invoice. */
    company: companyBillSchema.nullish(),
    /** A voluntary tip taken with the bill (not part of the invoice). */
    tip: tipSchema.nullish(),
    /** Wave 3: a coupon code applied on the settle screen (lib/coupons). The server looks it up and prices it. */
    coupon_code: z.string().trim().max(40).nullish(),
  })
  .superRefine((v, ctx) => {
    const sum = v.payments.reduce((s, p) => s + p.amount_paise, 0) + v.advance_paise;
    if (sum !== v.expected_total_paise) {
      ctx.addIssue({ code: "custom", path: ["payments"], message: "The payments must add up to the bill total" });
    }
    if (v.payments.some((p) => p.mode === "credit") && !v.customer.phone && !v.company) {
      ctx.addIssue({
        code: "custom",
        path: ["customer", "phone"],
        message: "Enter the guest's mobile number to put this on a tab",
      });
    }
    if (v.notify.email && !v.email) {
      ctx.addIssue({ code: "custom", path: ["email"], message: "Enter the email address to send the bill to" });
    }
    if ((v.notify.whatsapp || v.marketing_opt_in) && !v.customer.phone) {
      ctx.addIssue({
        code: "custom",
        path: ["customer", "phone"],
        message: "Enter the guest's mobile number to send messages on WhatsApp",
      });
    }
  });

export type SettlePaymentInput = z.input<typeof settlePaymentSchema>;
export type SettleOrderBillInput = z.input<typeof settleOrderBillSchema>;
export type SettleOrderBillData = z.output<typeof settleOrderBillSchema>;
