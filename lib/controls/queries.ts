import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { EMPTY_ATTENTION, type Attention } from "./types";

type Ctx = Pick<AppContext, "supabase">;

export interface BusinessDay {
  /** The outlet's business day now (yesterday's date at 1 am for a night outlet). */
  today: string;
  /** "05:00"; "00:00" = the calendar day. */
  dayEndsAt: string;
  /** Between an early Day close and the next day's start: new bills go to the next business day. */
  afterClose: boolean;
  closedDate: string | null;
}

/**
 * The outlet's business day (business_day_info). Falls back to the calendar day when the
 * database does not have the wave-2 functions yet, so the screen works either way.
 */
export async function loadBusinessDay(ctx: Ctx, outletId: string): Promise<BusinessDay> {
  const { data, error } = await ctx.supabase.rpc("business_day_info", { p_outlet_id: outletId });
  if (error || !data) return { today: istDateString(), dayEndsAt: "00:00", afterClose: false, closedDate: null };
  const d = data as { today: string; day_ends_at: string; after_close: boolean; closed_date: string | null };
  return { today: d.today, dayEndsAt: d.day_ends_at ?? "00:00", afterClose: !!d.after_close, closedDate: d.closed_date ?? null };
}

/** Everything to check at the outlet now (controls_attention); null when it cannot be read. */
export async function loadAttention(ctx: Ctx, outletId: string): Promise<Attention | null> {
  const { data, error } = await ctx.supabase.rpc("controls_attention", { p_outlet_id: outletId });
  if (error || !data) return null;
  const a = data as Partial<Attention>;
  return {
    ...EMPTY_ATTENTION,
    ...a,
    reprints_today: Number(a.reprints_today ?? 0) || 0,
    count: Number(a.count ?? 0) || 0,
  };
}
