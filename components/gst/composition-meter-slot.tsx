import Link from "next/link";
import { CalendarClock } from "lucide-react";
import { CompositionMeter } from "@/components/gst/composition-meter";
import type { AppContext } from "@/lib/auth/context";
import { addDays, formatDate, istDateString } from "@/lib/dates";
import { cmp08DueDate, quarterLabel, quarterOf } from "@/lib/gst/cmp08";
import type { CompositionStatus } from "@/lib/gst/composition";

/**
 * Server part of the composition meter (D28): the meter for a business under composition;
 * for a few weeks after it switched to regular, what is still to file (CMP-04, CMP-08, ITC-01)
 * with a link to the figures. Nothing on error.
 */
export async function CompositionMeterSlot({ ctx }: { ctx: AppContext }) {
  if (!ctx.business) return null;
  if (ctx.business.gst_scheme === "regular" && (ctx.can("reports.view") || ctx.can("settings.manage"))) {
    return <AfterSwitch ctx={ctx} businessId={ctx.business.id} />;
  }
  if (ctx.business.gst_scheme !== "composition") return null;
  const { data, error } = await ctx.supabase.rpc("composition_status", { p_business_id: ctx.business.id });
  if (error || !data) return null;
  return <CompositionMeter status={data as CompositionStatus} canManage={ctx.can("settings.manage")} />;
}

async function AfterSwitch({ ctx, businessId }: { ctx: AppContext; businessId: string }) {
  const { data, error } = await ctx.supabase
    .from("gst_scheme_changes")
    .select("effective_from")
    .eq("business_id", businessId)
    .eq("from_scheme", "composition")
    .eq("to_scheme", "regular")
    .order("effective_at", { ascending: false })
    .limit(1);
  const from = !error ? ((data ?? []) as Array<{ effective_from: string }>)[0]?.effective_from : undefined;
  if (!from) return null;
  const today = istDateString();
  const q = quarterOf(from);
  const cmp08By = cmp08DueDate(q.to);
  const itcBy = addDays(from, 30);
  if (today > cmp08By && today > itcBy) return null;
  const items = [
    { by: addDays(from, 7), text: "Tell the GST office you left composition (CMP-04)" },
    { by: itcBy, text: "Claim the GST on stock you held (ITC-01)" },
    { by: cmp08By, text: `Pay composition tax for ${quarterLabel(q.from)} (CMP-08)` },
  ].filter((i) => i.by >= today);
  return (
    <section aria-label="After leaving composition" className="mb-4 rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-950">
      <h2 className="flex items-center gap-1.5 font-semibold">
        <CalendarClock className="size-4" aria-hidden /> Regular GST since {formatDate(from)}: still to file
      </h2>
      <ul className="mt-1 list-disc pl-5">
        {items.map((i) => (
          <li key={i.text}>
            {i.text} by {formatDate(i.by)}
          </li>
        ))}
      </ul>
      <Link href={`/app/reports/gst/composition?month=${from.slice(0, 7)}`} className="mt-2 inline-block font-medium underline underline-offset-4">
        See the amounts →
      </Link>
    </section>
  );
}
