"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction, unwrap } from "@/lib/actions";
import { istDateString } from "@/lib/dates";
import type { CouponTerms } from "./engine";
import { couponSchema, checkCouponSchema, setCouponActiveSchema } from "./schema";
import { findCouponForBill } from "./server";
import { COUPON_COLUMNS, availabilityProblem, type CouponRow } from "./rules";

const MANAGE = { perm: "products.manage" } as const;

function revalidateCoupons(id?: string) {
  revalidatePath("/app/offers/coupons");
  if (id) revalidatePath(`/app/offers/coupons/${id}`);
}

/** Create or change a coupon. Outlets must belong to this business; the code is unique in the business. */
export async function saveCouponAction(input: unknown) {
  return runAction(couponSchema, input, MANAGE, async (data, ctx) => {
    const { id, ...fields } = data;
    if (fields.outlet_ids.length > 0) {
      const { data: outlets } = await ctx.supabase.from("outlets").select("id").eq("business_id", ctx.business.id).in("id", fields.outlet_ids);
      if ((outlets ?? []).length !== fields.outlet_ids.length) {
        throw new ActionError("An outlet of this coupon was removed. Pick the outlets again.", { outlet_ids: ["Pick the outlets again"] });
      }
    }
    const result = id
      ? await ctx.supabase.from("coupons").update(fields).eq("id", id).eq("business_id", ctx.business.id).select("id").maybeSingle()
      : await ctx.supabase
          .from("coupons")
          .insert({ ...fields, business_id: ctx.business.id, created_by: ctx.user.id })
          .select("id")
          .single();
    if (result.error) {
      if (result.error.code === "23505") {
        throw new ActionError(`There is already a coupon ${fields.code}. Pick another code.`, { code: ["This code is already in use"] });
      }
      throw new ActionError(describeDbError(result.error));
    }
    const saved = result.data as { id: string } | null;
    if (!saved) throw new ActionError("This coupon no longer exists");
    revalidateCoupons(saved.id);
    return { id: saved.id };
  });
}

/** Switch a coupon on or off (the list's switch). A coupon is never deleted: its uses stay on the bills. */
export async function setCouponActiveAction(input: unknown) {
  return runAction(setCouponActiveSchema, input, MANAGE, async (data, ctx) => {
    const updated = unwrap(
      await ctx.supabase
        .from("coupons")
        .update({ is_active: data.is_active })
        .eq("id", data.id)
        .eq("business_id", ctx.business.id)
        .select("id")
        .maybeSingle(),
    );
    if (!updated) throw new ActionError("This coupon no longer exists");
    revalidateCoupons(data.id);
    return { id: data.id, is_active: data.is_active };
  });
}

export interface CheckedCoupon {
  terms: CouponTerms;
  /** "Loyalty card holders", when the coupon has a note. */
  name: string | null;
}

/**
 * "Apply" at the till (POS or the table settle screen): the coupon when it can be used on this
 * bill today, or why not in plain words. Anyone who takes payments may apply a listed coupon.
 */
export async function checkCouponAction(input: unknown) {
  return runAction(checkCouponSchema, input, { perm: "sales.create" }, async (data, ctx): Promise<CheckedCoupon> => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to this outlet");
    const found = await findCouponForBill(ctx, {
      code: data.code,
      outletId: data.outlet_id,
      where: data.where,
      customerId: data.customer_id,
      phone: data.phone,
    });
    if (!found.ok) throw new ActionError(found.message);
    return { terms: found.terms, name: found.row.name };
  });
}

/**
 * The codes of coupons running today at this outlet for counter bills: the POS checks a scanned
 * code that is no product against this list before it asks the server (no wait for a typo).
 */
export async function listTillCouponCodesAction(input: unknown) {
  return runAction(
    checkCouponSchema.pick({ outlet_id: true, where: true }),
    input,
    { perm: "sales.create" },
    async (data, ctx): Promise<string[]> => {
      const { data: rows } = await ctx.supabase
        .from("coupons")
        .select(COUPON_COLUMNS)
        .eq("business_id", ctx.business.id)
        .eq("is_active", true)
        .limit(500);
      const today = istDateString();
      return ((rows ?? []) as unknown as CouponRow[])
        .filter((r) => availabilityProblem(r, { today, outletId: data.outlet_id, where: data.where }) === null)
        .map((r) => r.code);
    },
  );
}
