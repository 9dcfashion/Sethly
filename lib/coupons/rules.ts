/**
 * Coupon rows and the rules a till checks before it applies one (pure). The
 * database checks the same rules again when the bill is saved (coupon_on_invoice,
 * migration 20261223010000), under a lock, so two tills cannot both use a
 * single-use code.
 */
import { formatDate } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import type { CouponKind, CouponTerms, CouponWhere } from "./engine";

/** Columns of `public.coupons` the app reads. */
export const COUPON_COLUMNS =
  "id, business_id, code, name, kind, amount_paise, percent, max_discount_paise, min_bill_paise, starts_on, ends_on, " +
  "outlet_ids, applies_to, total_uses, uses_per_customer, is_active, created_at";

export interface CouponRow {
  id: string;
  business_id: string;
  code: string;
  name: string | null;
  kind: CouponKind;
  amount_paise: number | string | null;
  percent: number | string | null;
  max_discount_paise: number | string | null;
  min_bill_paise: number | string;
  starts_on: string | null;
  ends_on: string | null;
  outlet_ids: string[] | null;
  applies_to: CouponWhere;
  total_uses: number | null;
  uses_per_customer: number | null;
  is_active: boolean;
  created_at?: string;
}

const num = (v: number | string | null | undefined): number | null => (v === null || v === undefined || v === "" ? null : Number(v));

export function rowToTerms(row: CouponRow): CouponTerms {
  return {
    id: row.id,
    code: row.code,
    kind: row.kind,
    amountPaise: row.kind === "amount" ? num(row.amount_paise) : null,
    percent: row.kind === "percent" ? num(row.percent) : null,
    maxDiscountPaise: row.kind === "percent" ? num(row.max_discount_paise) : null,
    minBillPaise: num(row.min_bill_paise) ?? 0,
  };
}

export type CouponState = "running" | "later" | "ended" | "off";

/** Running now, starting later, or over. Dates are IST, inclusive. */
export function couponState(row: Pick<CouponRow, "is_active" | "starts_on" | "ends_on">, today: string): CouponState {
  if (!row.is_active) return "off";
  if (row.ends_on && row.ends_on < today) return "ended";
  if (row.starts_on && row.starts_on > today) return "later";
  return "running";
}

export const WHERE_LABEL: Record<CouponWhere, string> = {
  any: "Shop and café bills",
  shop: "Shop counter bills only",
  cafe: "Café table bills only",
};

/**
 * Why this coupon cannot be used on this bill today, or null. `where` is the kind of bill
 * ("shop" counter or "cafe" table); null skips that check.
 */
export function availabilityProblem(
  row: Pick<CouponRow, "code" | "is_active" | "starts_on" | "ends_on" | "outlet_ids" | "applies_to">,
  at: { today: string; outletId: string; where: Exclude<CouponWhere, "any"> | null },
): string | null {
  if (!row.is_active) return `Coupon ${row.code} is switched off.`;
  if (row.starts_on && at.today < row.starts_on) return `Coupon ${row.code} starts on ${formatDate(row.starts_on)}.`;
  if (row.ends_on && at.today > row.ends_on) return `Coupon ${row.code} ended on ${formatDate(row.ends_on)}.`;
  const outlets = row.outlet_ids ?? [];
  if (outlets.length > 0 && !outlets.includes(at.outletId)) return `Coupon ${row.code} is not for this outlet.`;
  if (at.where && row.applies_to !== "any" && row.applies_to !== at.where) {
    return row.applies_to === "shop" ? `Coupon ${row.code} is for shop counter bills only.` : `Coupon ${row.code} is for café table bills only.`;
  }
  return null;
}

/** Why the coupon's use limits stop this bill, or null. `mine` = null when the customer is not known. */
export function usesProblem(
  row: Pick<CouponRow, "code" | "total_uses" | "uses_per_customer">,
  uses: { total: number; mine: number | null },
): string | null {
  if (row.total_uses !== null && uses.total >= row.total_uses) {
    return row.total_uses === 1 ? `Coupon ${row.code} has already been used.` : `Coupon ${row.code} has been used ${uses.total} times, its limit.`;
  }
  if (row.uses_per_customer !== null && uses.mine !== null && uses.mine >= row.uses_per_customer) {
    return row.uses_per_customer === 1
      ? `This customer has already used coupon ${row.code}.`
      : `This customer has already used coupon ${row.code} ${row.uses_per_customer} times.`;
  }
  return null;
}

/** "Used 3 of 100 times", "Used 3 times", "Not used yet". */
export function usesLabel(row: Pick<CouponRow, "total_uses">, used: number): string {
  if (row.total_uses !== null) return `Used ${used} of ${row.total_uses} ${row.total_uses === 1 ? "time" : "times"}`;
  return used === 0 ? "Not used yet" : `Used ${used} ${used === 1 ? "time" : "times"}`;
}

/** The limits in words: "Once per customer · 100 uses in all". */
export function limitsLabel(row: Pick<CouponRow, "total_uses" | "uses_per_customer">): string | null {
  const parts: string[] = [];
  if (row.uses_per_customer !== null) parts.push(row.uses_per_customer === 1 ? "Once per customer" : `${row.uses_per_customer} times per customer`);
  if (row.total_uses !== null) parts.push(row.total_uses === 1 ? "Single use" : `${row.total_uses} uses in all`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** The coupon line printed on a bill: "Coupon LOYAL50" with its amount. */
export function couponBillLabel(code: string): string {
  return `Coupon ${code}`;
}

/** The coupon recorded on a saved bill (sales_invoices.meta), or null. */
export function invoiceCoupon(meta: unknown): { code: string; paise: number } | null {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const m = meta as Record<string, unknown>;
  const code = typeof m.coupon_code === "string" ? m.coupon_code.trim() : "";
  const paise = Number(m.coupon_paise);
  if (!code || !Number.isInteger(paise) || paise <= 0) return null;
  return { code, paise };
}

/** "₹50.00 off with coupon LOYAL50" (toasts and the success line). */
export function couponAppliedText(code: string, paise: number): string {
  return `${formatINR(paise)} off with coupon ${code}`;
}

/** What the coupon form holds (strings, as typed). */
export interface CouponFormValues {
  code: string;
  name: string;
  kind: CouponKind;
  amount: string;
  percent: string;
  max_discount: string;
  min_bill: string;
  starts_on: string;
  ends_on: string;
  outlet_ids: string[];
  applies_to: CouponWhere;
  total_uses: string;
  uses_per_customer: string;
  is_active: boolean;
}

export const NEW_COUPON_VALUES: CouponFormValues = {
  code: "",
  name: "",
  kind: "amount",
  amount: "",
  percent: "",
  max_discount: "",
  min_bill: "",
  starts_on: "",
  ends_on: "",
  outlet_ids: [],
  applies_to: "any",
  total_uses: "",
  uses_per_customer: "",
  is_active: true,
};

const rupeesText = (paise: number | string | null | undefined): string => {
  const n = num(paise);
  if (n === null || n <= 0) return "";
  return Number.isInteger(n / 100) ? String(n / 100) : (n / 100).toFixed(2);
};

/** A saved coupon as form values (edit page). */
export function couponRowToValues(row: CouponRow): CouponFormValues {
  return {
    code: row.code,
    name: row.name ?? "",
    kind: row.kind,
    amount: rupeesText(row.amount_paise),
    percent: row.percent === null ? "" : String(Number(row.percent)),
    max_discount: rupeesText(row.max_discount_paise),
    min_bill: rupeesText(row.min_bill_paise),
    starts_on: row.starts_on ?? "",
    ends_on: row.ends_on ?? "",
    outlet_ids: row.outlet_ids ?? [],
    applies_to: row.applies_to,
    total_uses: row.total_uses === null ? "" : String(row.total_uses),
    uses_per_customer: row.uses_per_customer === null ? "" : String(row.uses_per_customer),
    is_active: row.is_active,
  };
}
