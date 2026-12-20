import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { PAGE_SIZE, pageRange } from "@/lib/list";

/**
 * Server loaders for debit notes. They read with the signed-in user's client:
 * RLS shows debit notes to purchases.view at outlets the user can access.
 */

type Ctx = Pick<AppContext, "supabase" | "business">;

export type ReturnKind = "return" | "shortage" | "rate";

export interface ReturnRow {
  id: string;
  document_number: string;
  kind: ReturnKind;
  return_date: string;
  purchase_bill_id: string;
  vendor_id: string;
  outlet_id: string;
  is_inter_state: boolean;
  reason: string | null;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  total_paise: number;
  status: "posted" | "cancelled";
  vendor_credit_note_no: string | null;
  vendor_credit_note_date: string | null;
  matched_at: string | null;
  /** The amount on the supplier's credit note when it rounded ours (wave 2 stock, D27); null = the same. */
  vendor_total_paise?: number | null;
  created_by: string | null;
  created_at: string;
  cancelled_at: string | null;
  cancel_reason: string | null;
}

export interface ReturnItemRow {
  id: string;
  line_no: number;
  purchase_bill_item_id: string;
  product_id: string | null;
  batch_id: string | null;
  description: string;
  hsn_code: string | null;
  quantity: string;
  unit_code: string;
  gst_rate: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  total_paise: number;
}

const RETURN_COLUMNS =
  "id, document_number, kind, return_date, purchase_bill_id, vendor_id, outlet_id, is_inter_state, reason, taxable_paise, cgst_paise, " +
  "sgst_paise, igst_paise, cess_paise, total_paise, status, vendor_credit_note_no, vendor_credit_note_date, matched_at, created_by, " +
  "created_at, cancelled_at, cancel_reason, vendor_total_paise";

export type ReturnListRow = ReturnRow & { vendor: { name: string } | null; bill: { vendor_invoice_number: string | null } | null };

export async function loadReturns(
  ctx: Ctx,
  opts: { page: number; kind?: ReturnKind | ""; open?: boolean; vendorId?: string | null },
): Promise<{ rows: ReturnListRow[]; total: number }> {
  const [from, to] = pageRange(opts.page, PAGE_SIZE);
  let query = ctx.supabase
    .from("purchase_returns")
    .select(`${RETURN_COLUMNS}, vendor:vendors(name), bill:purchase_bills(vendor_invoice_number)`, { count: "exact" })
    .eq("business_id", ctx.business.id);
  if (opts.kind) query = query.eq("kind", opts.kind);
  if (opts.open) query = query.eq("status", "posted").is("matched_at", null);
  if (opts.vendorId) query = query.eq("vendor_id", opts.vendorId);
  const { data, count, error } = await query.order("return_date", { ascending: false }).order("created_at", { ascending: false }).range(from, to);
  if (error) throw new Error("Could not load the debit notes. Please refresh the page.");
  return { rows: (data ?? []) as unknown as ReturnListRow[], total: count ?? 0 };
}

export interface ReturnDetail extends ReturnRow {
  items: ReturnItemRow[];
  vendor: { id: string; name: string; gstin: string | null; state_code: string | null; address_line1: string | null; city: string | null } | null;
  bill: { id: string; vendor_invoice_number: string | null; vendor_invoice_date: string | null } | null;
  outlet: { name: string; gstin: string | null; state_code: string } | null;
}

export async function loadReturn(ctx: Ctx, id: string): Promise<ReturnDetail | null> {
  const { data, error } = await ctx.supabase
    .from("purchase_returns")
    .select(
      `${RETURN_COLUMNS}, items:purchase_return_items(id, line_no, purchase_bill_item_id, product_id, batch_id, description, hsn_code, quantity, unit_code, gst_rate, taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise), ` +
        "vendor:vendors(id, name, gstin, state_code, address_line1, city), bill:purchase_bills(id, vendor_invoice_number, vendor_invoice_date), outlet:outlets(name, gstin, state_code)",
    )
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  if (error) throw new Error("Could not load the debit note. Please refresh the page.");
  if (!data) return null;
  const row = data as unknown as ReturnDetail;
  return { ...row, items: [...(row.items ?? [])].sort((a, b) => a.line_no - b.line_no) };
}

/** Debit notes of one bill (for the bill page and the return screen). */
export async function loadBillReturns(ctx: Ctx, billId: string): Promise<(ReturnRow & { items: Pick<ReturnItemRow, "purchase_bill_item_id" | "quantity" | "taxable_paise" | "cgst_paise" | "sgst_paise" | "igst_paise" | "cess_paise">[] })[]> {
  const { data } = await ctx.supabase
    .from("purchase_returns")
    .select(`${RETURN_COLUMNS}, items:purchase_return_items(purchase_bill_item_id, quantity, taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise)`)
    .eq("business_id", ctx.business.id)
    .eq("purchase_bill_id", billId)
    .order("created_at");
  return (data ?? []) as unknown as Awaited<ReturnType<typeof loadBillReturns>>;
}
