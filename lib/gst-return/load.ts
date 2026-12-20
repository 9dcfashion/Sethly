import "server-only";
import { EMPTY_CORRECTIONS, mergeCorrections, type CorrectionsData } from "@/lib/corrections/gst";
import type { ServerClient } from "@/lib/supabase/server";
import { applyEcoDetails, type EcoDetails } from "./eco";
import type { ReturnPeriod } from "./period";
import type { ItcSplitData } from "./itc-split";
import type { GstReturnData, SupplierCreditNotes } from "./types";

export type GstLoadResult = { ok: true; data: GstReturnData } | { ok: false; forbidden: boolean; message: string };

/**
 * Everything the month's pack needs (see gst_return_data), with the suppliers' credit
 * notes for goods returned (gst_supplier_credit_notes) read at the same time.
 */
export async function loadGstReturn(
  supabase: ServerClient,
  businessId: string,
  period: ReturnPeriod,
  gstin: string | null,
): Promise<GstLoadResult> {
  const args = { p_business_id: businessId, p_period: period.from, p_gstin: gstin };
  const [{ data, error }, returns, eco, corrections, split] = await Promise.all([
    supabase.rpc("gst_return_data", args),
    supabase.rpc("gst_supplier_credit_notes", args),
    // Table 14(a) (marketplaces) and the 9(5) part of each bill (lib/gst-return/eco.ts).
    supabase.rpc("gst_eco_details", args),
    supabase.rpc("gst_corrections_data", args),
    // Month-end ITC split (D30): refused (42501) for a role that cannot see purchases.
    supabase.rpc("itc_split", args),
  ]);
  if (error) return { ok: false, forbidden: error.code === "42501", message: error.message };
  const pack = applyEcoDetails(data as GstReturnData, eco.error ? null : (eco.data as EcoDetails | null));
  if (pack.purchases && !returns.error && returns.data) {
    pack.purchases = { ...pack.purchases, supplier_credit_notes: returns.data as SupplierCreditNotes };
  }
  pack.itc_split = pack.purchases && !split.error && split.data ? (split.data as ItcSplitData) : null;
  // Amendments of filed months and credit notes for an amount only (lib/corrections).
  const corr = !corrections.error && corrections.data ? (corrections.data as CorrectionsData) : EMPTY_CORRECTIONS;
  return { ok: true, data: mergeCorrections(pack, corr) };
}

export interface GstSettings {
  einvoice_enabled: boolean;
  eway_bill_threshold_paise: number;
}

export const DEFAULT_GST_SETTINGS: GstSettings = { einvoice_enabled: false, eway_bill_threshold_paise: 50_000_00 };

export async function loadGstSettings(supabase: ServerClient, businessId: string): Promise<GstSettings> {
  const { data } = await supabase
    .from("business_gst_settings")
    .select("einvoice_enabled, eway_bill_threshold_paise")
    .eq("business_id", businessId)
    .maybeSingle<GstSettings>();
  return data ? { einvoice_enabled: data.einvoice_enabled, eway_bill_threshold_paise: Number(data.eway_bill_threshold_paise) } : DEFAULT_GST_SETTINGS;
}

/** "27AAPFU0939F1ZV" when valid in the URL, else null (the business GSTIN is used). */
export function gstinParam(value: string | null | undefined, known: readonly string[]): string | null {
  const v = (value ?? "").trim().toUpperCase();
  return v && known.includes(v) ? v : null;
}
