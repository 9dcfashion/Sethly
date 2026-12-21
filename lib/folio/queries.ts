import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { FolioRow, FolioStatement, OpenRoom } from "./types";

/** Rooms in use, stays still owed, and the last 30 days' check-outs (folio_list). Null on error. */
export async function loadFolioList(ctx: AppContext, outletId: string | null): Promise<FolioRow[] | null> {
  const { data, error } = await ctx.supabase.rpc("folio_list", { p_business_id: ctx.business.id, p_outlet_id: outletId });
  if (error) {
    console.error("[folio_list]", error.code, error.message);
    return null;
  }
  return ((data ?? []) as FolioRow[]).map((r) => ({
    ...r,
    folio_no: Number(r.folio_no),
    nightly_rate_paise: Number(r.nightly_rate_paise),
    nights: r.nights === null ? null : Number(r.nights),
    bill_count: Number(r.bill_count),
    charged_paise: Number(r.charged_paise),
    owed_paise: Number(r.owed_paise),
  }));
}

/** One stay with every bill, its lines, payments and what is owed (folio_statement). Null when not found / not allowed. */
export async function loadFolioStatement(ctx: AppContext, folioId: string): Promise<FolioStatement | null> {
  const { data, error } = await ctx.supabase.rpc("folio_statement", { p_folio_id: folioId });
  if (error || !data) return null;
  const st = data as FolioStatement;
  return {
    ...st,
    owed_paise: Number(st.owed_paise),
    folio: { ...st.folio, nightly_rate_paise: Number(st.folio.nightly_rate_paise), room_gst_rate: Number(st.folio.room_gst_rate), folio_no: Number(st.folio.folio_no) },
  };
}

/** Open stays at the outlet, for "Charge to room" at the till and the settle screen. */
export async function loadOpenRooms(ctx: AppContext, outletId: string): Promise<OpenRoom[]> {
  const rows = (await loadFolioList(ctx, outletId)) ?? [];
  return rows
    .filter((r) => r.status === "open")
    .map((r) => ({ folioId: r.id, roomNo: r.room_no, guestName: r.guest_name, guestPhone: r.guest_phone, customerId: r.customer_id, owedPaise: r.owed_paise }));
}
