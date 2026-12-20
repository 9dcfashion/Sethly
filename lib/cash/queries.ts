import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { ClosedDrawer, DrawerDay, Exceptions } from "./types";

type Ctx = Pick<AppContext, "supabase">;

const NO_EXCEPTIONS: Exceptions = {
  approvals: { count: 0, list: [] },
  discounts_approved: 0,
  bills_cancelled: { count: 0, total_paise: 0, after_print: 0, cash_taken: 0, list: [] },
  reprints: { count: 0, bills: 0, list: [] },
  mode_fixes: { count: 0, list: [] },
  cash: { paid_out_paise: 0, pickup_paise: 0, cash_in_paise: 0, voided: 0, shift_differences: [], float_gaps: [] },
};

/** Fill in anything missing so screens never trip over a partial snapshot. */
export function normalizeExceptions(raw: unknown): Exceptions {
  const x = (raw ?? {}) as Partial<Exceptions>;
  return {
    ...(x.refused ? { refused: x.refused } : {}),
    ...(x.flagged_approvals ? { flagged_approvals: x.flagged_approvals } : {}),
    ...(x.events ? { events: x.events } : {}),
    approvals: { ...NO_EXCEPTIONS.approvals, ...(x.approvals ?? {}) },
    discounts_approved: Number(x.discounts_approved ?? 0) || 0,
    bills_cancelled: { ...NO_EXCEPTIONS.bills_cancelled, ...(x.bills_cancelled ?? {}) },
    reprints: { ...NO_EXCEPTIONS.reprints, ...(x.reprints ?? {}) },
    mode_fixes: { ...NO_EXCEPTIONS.mode_fixes, ...(x.mode_fixes ?? {}) },
    cash: { ...NO_EXCEPTIONS.cash, ...(x.cash ?? {}) },
  };
}

/**
 * The drawer for a day at an outlet (`cash_drawer_day`): shifts, expected cash with
 * every source, cash movements, exceptions. Null when it cannot be read (no access, or
 * the database has not got this feature yet): the Day close screen then works as before.
 */
export async function loadDrawerDay(ctx: Ctx, outletId: string, date: string): Promise<DrawerDay | null> {
  const { data, error } = await ctx.supabase.rpc("cash_drawer_day", { p_outlet_id: outletId, p_date: date });
  if (error || !data) return null;
  const d = data as DrawerDay;
  return {
    ...d,
    entries: d.entries ?? [],
    shifts: d.shifts ?? [],
    movements: d.movements ?? [],
    exceptions: normalizeExceptions(d.exceptions),
  };
}

/** The drawer parts of a closed day's snapshot (null fields for days closed before this feature). */
export function closedDrawerOf(summary: unknown): ClosedDrawer {
  const s = (summary ?? {}) as Record<string, unknown>;
  return {
    drawer: (s.drawer as ClosedDrawer["drawer"]) ?? null,
    drawer_modes: (s.drawer_modes as ClosedDrawer["drawer_modes"]) ?? null,
    shifts: Array.isArray(s.shifts) ? (s.shifts as ClosedDrawer["shifts"]) : [],
    exceptions: s.exceptions ? normalizeExceptions(s.exceptions) : null,
    z: (s.z as ClosedDrawer["z"]) ?? null,
  };
}

/** The drawer parts of the closed day's snapshot (the Z report), or null when the day is open. */
export async function loadClosedDrawer(ctx: Ctx & Pick<AppContext, "business">, outletId: string, date: string): Promise<ClosedDrawer | null> {
  const { data, error } = await ctx.supabase
    .from("day_closes")
    .select("summary->drawer, summary->drawer_modes, summary->shifts, summary->exceptions, summary->z")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .eq("close_date", date)
    .maybeSingle();
  if (error || !data) return null;
  return closedDrawerOf(data);
}
