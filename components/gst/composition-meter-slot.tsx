import { CompositionMeter } from "@/components/gst/composition-meter";
import type { AppContext } from "@/lib/auth/context";
import type { CompositionStatus } from "@/lib/gst/composition";

/** Server part of the composition meter (D28): only for a business under composition. Nothing on error. */
export async function CompositionMeterSlot({ ctx }: { ctx: AppContext }) {
  if (!ctx.business || ctx.business.gst_scheme !== "composition") return null;
  const { data, error } = await ctx.supabase.rpc("composition_status", { p_business_id: ctx.business.id });
  if (error || !data) return null;
  return <CompositionMeter status={data as CompositionStatus} canManage={ctx.can("settings.manage")} />;
}
