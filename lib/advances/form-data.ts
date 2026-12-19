import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { loadTableOptions } from "./queries";
import type { TableOption } from "./types";

/** Active GST rates (lowest first) and the outlet's tables, for the order form. */
export async function loadFormReference(ctx: AppContext, outletId: string, withTables: boolean): Promise<{ gstRates: number[]; tables: TableOption[] }> {
  const [rates, tables] = await Promise.all([
    ctx.supabase.from("gst_rates").select("rate").eq("is_active", true).order("rate"),
    withTables ? loadTableOptions(ctx, outletId) : Promise.resolve([]),
  ]);
  const gstRates = [...new Set(((rates.data ?? []) as Array<{ rate: number | string }>).map((r) => Number(r.rate)))].sort((a, b) => a - b);
  return { gstRates: gstRates.length > 0 ? gstRates : [0, 5, 18, 40], tables };
}

/** The default time for a new order: tomorrow 7 pm (a cake) or today two hours from now (a booking), IST. */
export function defaultDue(kind: "preorder" | "booking", now = Date.now()): string {
  if (kind === "booking") {
    const at = new Date(now + 2 * 60 * 60 * 1000);
    at.setUTCMinutes(at.getUTCMinutes() < 30 ? 30 : 60, 0, 0);
    return at.toISOString();
  }
  const istTomorrow = new Date(now + 5.5 * 3600 * 1000 + 24 * 3600 * 1000).toISOString().slice(0, 10);
  return new Date(`${istTomorrow}T19:00:00+05:30`).toISOString();
}
