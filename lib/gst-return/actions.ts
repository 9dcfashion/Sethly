"use server";

import { revalidatePath } from "next/cache";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { hasEnded, periodFromKey } from "./period";
import { gstSettingsSchema, lockMonthSchema, transportSchema, unlockMonthSchema } from "./schema";

const PACK_PATH = "/app/reports/gst";

/** Owner: lock a month after its return is filed. The database refuses bills dated in it from then on. */
export async function lockMonthAction(input: unknown): Promise<ActionResult<{ label: string }>> {
  return runAction(lockMonthSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    const period = periodFromKey(data.month);
    if (!period) throw new ActionError("Choose a month");
    if (!hasEnded(period)) throw new ActionError(`You can lock ${period.label} only after it has ended`);
    unwrap(await ctx.supabase.rpc("lock_gst_period", { p_business_id: ctx.business.id, p_period: period.from, p_note: data.note }));
    revalidatePath(PACK_PATH);
    return { label: period.label };
  });
}

/** Owner: open a locked month again for a correction. The reason is kept in the audit log. */
export async function unlockMonthAction(input: unknown): Promise<ActionResult<{ label: string }>> {
  return runAction(unlockMonthSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    const period = periodFromKey(data.month);
    if (!period) throw new ActionError("Choose a month");
    unwrap(await ctx.supabase.rpc("unlock_gst_period", { p_business_id: ctx.business.id, p_period: period.from, p_reason: data.reason }));
    revalidatePath(PACK_PATH);
    return { label: period.label };
  });
}

/**
 * Owner: turn e-invoicing (turnover above ₹5 crore) on or off. That turnover also needs 6-digit HSN
 * codes on every tax invoice (notification 78/2020-CT), so bills printing 4 digits move to 6 (D26).
 * Returns the new digits when they changed.
 */
export async function saveGstSettingsAction(input: unknown): Promise<ActionResult<{ hsnDigits: number | null }>> {
  return runAction(gstSettingsSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("save_gst_settings", { p_business_id: ctx.business.id, p_einvoice_enabled: data.einvoice_enabled }));
    let hsnDigits: number | null = null;
    if (data.einvoice_enabled && (ctx.business.hsn_digits ?? 4) < 6) {
      unwrap(await ctx.supabase.from("businesses").update({ hsn_digits: 6 }).eq("id", ctx.business.id));
      hsnDigits = 6;
      revalidatePath("/app", "layout");
    }
    revalidatePath(PACK_PATH);
    return { hsnDigits };
  });
}

/** Ship-to and transport details of a bill (for the e-way bill and the e-invoice). */
export async function saveTransportAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(transportSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const { invoice_id, ...details } = data;
    unwrap(await ctx.supabase.rpc("save_invoice_transport", { p_invoice_id: invoice_id, p: details }));
    revalidatePath(`/app/sales/${invoice_id}`);
    return null;
  });
}
