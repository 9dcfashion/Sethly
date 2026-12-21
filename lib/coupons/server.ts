import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { lineGross, normaliseMobile } from "@/lib/gst";
import { isUuid } from "@/lib/invoices/token";
import { createAdminClient } from "@/lib/supabase/admin";
import type { SaleData } from "@/lib/validation/sales";
import { checkCouponShares, normaliseCouponCode, type CouponTerms, type CouponWhere } from "./engine";
import { COUPON_COLUMNS, availabilityProblem, rowToTerms, usesProblem, type CouponRow } from "./rules";

/**
 * Server side of coupons: finding a code for a bill (with friendly reasons when it cannot
 * be used) and re-checking the coupon on a bill before it is posted. The database is the
 * final word on the use limits (coupon_on_invoice); these checks only say it early.
 */

/** How many bills (not cancelled) used the coupon, in all and by this customer (null when unknown). */
export async function couponUses(
  couponId: string,
  customer: { customerId: string | null; phone: string | null },
): Promise<{ total: number; mine: number | null }> {
  const admin = createAdminClient();
  const known = !!customer.customerId || !!customer.phone;
  const [total, mine] = await Promise.all([
    admin.rpc("coupon_uses", { p_coupon_id: couponId }),
    known
      ? admin.rpc("coupon_uses", { p_coupon_id: couponId, p_customer_id: customer.customerId, p_phone: customer.phone })
      : Promise.resolve({ data: null, error: null }),
  ]);
  return { total: Number(total.data ?? 0), mine: known ? Number(mine.data ?? 0) : null };
}

export type CouponLookup = { ok: true; row: CouponRow; terms: CouponTerms } | { ok: false; message: string };

/**
 * A code typed or scanned for a bill at this outlet: the coupon when it can be used today on
 * this kind of bill and its limits are not reached, else why not. Read with the user's own
 * client (RLS: everyone who bills may read coupons); use counts with the service role.
 */
export async function findCouponForBill(
  ctx: AppContext,
  args: { code: string; outletId: string; where: Exclude<CouponWhere, "any">; customerId?: string | null; phone?: string | null },
): Promise<CouponLookup> {
  const code = normaliseCouponCode(args.code);
  if (!code) return { ok: false, message: "Type or scan the coupon code." };
  const { data, error } = await ctx.supabase
    .from("coupons")
    .select(COUPON_COLUMNS)
    .eq("business_id", ctx.business.id)
    .eq("code", code)
    .maybeSingle<CouponRow>();
  if (error) return { ok: false, message: "Could not check the coupon. Please try again." };
  if (!data) return { ok: false, message: `No coupon ${code} in your list. Check the code.` };
  const problem = availabilityProblem(data, { today: istDateString(), outletId: args.outletId, where: args.where });
  if (problem) return { ok: false, message: problem };
  const phone = normaliseMobile(args.phone ?? null);
  const uses = await couponUses(data.id, { customerId: args.customerId ?? null, phone });
  const limit = usesProblem(data, uses);
  if (limit) return { ok: false, message: limit };
  return { ok: true, row: data, terms: rowToTerms(data) };
}

export interface SaleCouponCheck {
  /** The coupon's share on each line that the server agrees with (0 elsewhere). */
  perLine: number[];
  totalPaise: number;
  /** Things wrong with the coupon on this bill (online: the bill is refused). */
  problems: string[];
  /** The bill's meta to post: the coupon keys made exact, or dropped when the coupon is unknown. */
  meta: Record<string, unknown> | null | undefined;
}

function lineShare(meta: Record<string, unknown> | null | undefined): number | null {
  if (!meta || !("coupon_paise" in meta)) return null;
  const n = Number(meta.coupon_paise);
  return Number.isFinite(n) ? n : -1;
}

/**
 * Re-check the coupon a till put on a bill (lib/sales/post.ts): the coupon must be this
 * business's, usable on the bill's date at this outlet, and its shares on the lines must be
 * exactly what the same terms give. Only then do they count outside the cashier's discount
 * limit. The use limits are left to the database (it locks the coupon while it counts).
 */
export async function verifySaleCoupon(args: { businessId: string; outletId: string; data: SaleData }): Promise<SaleCouponCheck> {
  const { data } = args;
  const meta = data.meta;
  const none: SaleCouponCheck = { perLine: data.lines.map(() => 0), totalPaise: 0, problems: [], meta };
  const rawId = meta && typeof meta.coupon_id === "string" ? meta.coupon_id : null;
  if (!meta || !("coupon_id" in meta)) return none;

  const strip = (): Record<string, unknown> | null => {
    const rest = { ...meta };
    delete rest.coupon_id;
    delete rest.coupon_code;
    delete rest.coupon_paise;
    return Object.keys(rest).length > 0 ? rest : null;
  };
  if (!rawId || !isUuid(rawId)) {
    return { ...none, meta: strip(), problems: ["This coupon is not valid. Remove it and apply it again."] };
  }
  const { data: row, error } = await createAdminClient()
    .from("coupons")
    .select(COUPON_COLUMNS)
    .eq("business_id", args.businessId)
    .eq("id", rawId)
    .maybeSingle<CouponRow>();
  if (error) return { ...none, problems: ["Could not check the coupon. Please try again."] };
  if (!row) return { ...none, meta: strip(), problems: ["This coupon is not in your list any more. Remove it from the bill."] };

  const problems: string[] = [];
  const available = availabilityProblem(row, { today: data.invoice_date ?? istDateString(), outletId: args.outletId, where: null });
  if (available) problems.push(available);

  const check = checkCouponShares(
    rowToTerms(row),
    data.lines.map((l) => ({
      grossPaise: lineGross(l.quantity, l.unit_price_exact_paise ?? l.unit_price_paise),
      discountPaise: l.discount_paise,
      couponPaise: lineShare(l.meta),
      isProduct: !!l.product_id,
    })),
  );
  if (!check.ok) {
    problems.push(check.problem);
    return { ...none, problems, meta: { ...meta, coupon_code: row.code } };
  }
  return {
    perLine: problems.length > 0 ? none.perLine : check.shares,
    totalPaise: problems.length > 0 ? 0 : check.totalPaise,
    problems,
    meta: { ...meta, coupon_id: row.id, coupon_code: row.code, coupon_paise: check.totalPaise },
  };
}

/** The coupon's terms by code, whatever its dates and limits (a retry of a bill already posted with it). */
export async function couponTermsByCode(ctx: AppContext, code: string): Promise<CouponTerms | null> {
  const { data } = await ctx.supabase
    .from("coupons")
    .select(COUPON_COLUMNS)
    .eq("business_id", ctx.business.id)
    .eq("code", normaliseCouponCode(code))
    .maybeSingle<CouponRow>();
  return data ? rowToTerms(data) : null;
}
