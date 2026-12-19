/**
 * A voluntary tip taken with a bill. It is the guest's gift to the staff, not
 * part of the bill: it is not on the invoice, carries no GST and is not in the
 * taxable value. It is recorded on its own (bill_tips) with how it was paid,
 * so the card machine total, the cash drawer and the tip report all add up.
 * Pure functions and the input schema, unit tested.
 */
import { z } from "zod";
import { percentOf } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { optionalText } from "@/lib/validation/common";

export const TIP_MODES = ["card", "upi", "cash"] as const;
export type TipMode = (typeof TIP_MODES)[number];

export const TIP_MODE_LABELS: Record<TipMode, string> = { card: "Card", upi: "UPI", cash: "Cash" };

/** Quick tip choices on the payment screen. */
export const TIP_PERCENTS = [5, 10] as const;

export const tipSchema = z.object({
  amount_paise: z.number().int("Tips are whole paise").positive("Enter a tip more than zero").max(99_99_99_99_999),
  mode: z.enum(TIP_MODES, { message: "Pick how the tip was paid" }),
  reference: optionalText(100),
});

export type TipInput = z.input<typeof tipSchema>;
export type Tip = z.output<typeof tipSchema>;

/** `percent`% of the bill, rounded to the nearest rupee (₹298.60 → ₹299). */
export function tipFromPercent(billPaise: number, percent: number): number {
  if (!Number.isFinite(billPaise) || billPaise <= 0 || !Number.isFinite(percent) || percent <= 0) return 0;
  const exact = percentOf(billPaise, percent);
  return Math.round(exact / 100) * 100;
}

/**
 * How the tip is most likely paid: on the card machine with a card bill, by UPI
 * with a UPI bill, else in cash. For a split payment the card wins, then UPI.
 */
export function defaultTipMode(payments: ReadonlyArray<{ mode: string; amount_paise: number }>): TipMode {
  const has = (mode: string) => payments.some((p) => p.mode === mode && p.amount_paise > 0);
  if (has("card")) return "card";
  if (has("upi")) return "upi";
  return "cash";
}

/** What the guest pays in all on `mode`: their part of the bill plus a tip paid the same way. */
export function totalWithTip(billPartPaise: number, tip: { amount_paise: number; mode: TipMode } | null, mode: TipMode): number {
  return billPartPaise + (tip && tip.mode === mode ? tip.amount_paise : 0);
}

/** A tip over half the bill is probably a typing mistake: ask the cashier to check. */
export function tipLooksTooBig(billPaise: number, tipPaise: number): boolean {
  return billPaise > 0 && tipPaise > billPaise / 2;
}

/** "Card ₹3,186 (bill ₹2,986 + tip ₹200)". */
export function tipChargeText(mode: TipMode, billPartPaise: number, tipPaise: number): string {
  return `${TIP_MODE_LABELS[mode]} ${formatINR(billPartPaise + tipPaise)} (bill ${formatINR(billPartPaise)} + tip ${formatINR(tipPaise)})`;
}
