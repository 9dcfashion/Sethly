"use server";

import { revalidatePath } from "next/cache";
import { runAction, unwrap } from "@/lib/actions";
import { retailSettingsSchema } from "@/lib/validation/retail-settings";

/**
 * Settings → Shop extras (`public.retail_settings`). One row per business,
 * created on the first save. Needs `settings.manage`; the database writes the
 * audit entry (audit_retail_extras).
 */
export async function saveRetailSettingsAction(input: unknown) {
  return runAction(retailSettingsSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    unwrap(
      await ctx.supabase
        .from("retail_settings")
        .upsert({ business_id: ctx.business.id, ...data, updated_by: ctx.user.id }, { onConflict: "business_id" }),
    );
    revalidatePath("/app/settings/retail");
    // The billing screen reads the scale layout with its catalog.
    revalidatePath("/app/pos");
  });
}
