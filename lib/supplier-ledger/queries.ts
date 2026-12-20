import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { PURCHASE_PAYMENT_MODE_LABELS, type PurchasePaymentMode } from "@/lib/validation/purchases";
import type { LedgerEntry, OpenBill } from "./ledger";

/**
 * Server loaders for the supplier ledger and the "who I owe" list. They read
 * with the signed-in user's client: purchases.view, bills at outlets the user
 * can access.
 */

type Ctx = Pick<AppContext, "supabase" | "business">;

const OPEN_BILL_COLUMNS = "id, vendor_id, vendor_invoice_number, vendor_invoice_date, due_date, total_paise, amount_paid_paise, returned_paise";

function toOpenBill(r: Record<string, unknown>): OpenBill {
  return {
    id: String(r.id),
    vendor_id: String(r.vendor_id),
    vendor_invoice_number: (r.vendor_invoice_number as string | null) ?? null,
    vendor_invoice_date: (r.vendor_invoice_date as string | null) ?? null,
    due_date: (r.due_date as string | null) ?? null,
    total_paise: Number(r.total_paise),
    amount_paid_paise: Number(r.amount_paid_paise),
    returned_paise: Number(r.returned_paise ?? 0),
  };
}

/** Posted bills not fully settled, for every supplier (or one). */
export async function loadOpenBills(ctx: Ctx, vendorId?: string): Promise<OpenBill[]> {
  let query = ctx.supabase
    .from("purchase_bills")
    .select(OPEN_BILL_COLUMNS)
    .eq("business_id", ctx.business.id)
    .eq("status", "posted")
    .neq("payment_status", "paid")
    .not("vendor_id", "is", null);
  if (vendorId) query = query.eq("vendor_id", vendorId);
  const { data, error } = await query.order("vendor_invoice_date").limit(5000);
  if (error) throw new Error("Could not load what you owe. Please refresh the page.");
  return ((data ?? []) as Record<string, unknown>[]).map(toOpenBill);
}

export interface SupplierPaymentRow {
  id: string;
  amount_paise: number;
  mode: PurchasePaymentMode;
  paid_on: string;
  reference: string | null;
  created_at: string;
  removed_at: string | null;
}

/** Every bill, payment and debit note of a supplier, as ledger entries (oldest first is done by the caller). */
export async function loadVendorLedger(ctx: Ctx, vendorId: string, limit = 500): Promise<{ entries: LedgerEntry[]; supplierPayments: SupplierPaymentRow[] }> {
  const [bills, payments, returns, supplierPayments] = await Promise.all([
    ctx.supabase
      .from("purchase_bills")
      .select("id, vendor_invoice_number, vendor_invoice_date, created_at, total_paise")
      .eq("business_id", ctx.business.id)
      .eq("vendor_id", vendorId)
      .eq("status", "posted")
      .order("vendor_invoice_date", { ascending: false })
      .limit(limit),
    ctx.supabase
      .from("purchase_payments")
      .select("id, amount_paise, mode, paid_on, reference, created_at, supplier_payment_id, bill:purchase_bills!inner(id, vendor_id, status, vendor_invoice_number)")
      .eq("business_id", ctx.business.id)
      .eq("bill.vendor_id", vendorId)
      .eq("bill.status", "posted")
      .order("paid_on", { ascending: false })
      .limit(limit * 3),
    ctx.supabase
      .from("purchase_returns")
      .select("id, document_number, kind, return_date, created_at, total_paise, vendor_total_paise, reason, vendor_credit_note_no")
      .eq("business_id", ctx.business.id)
      .eq("vendor_id", vendorId)
      .eq("status", "posted")
      .order("return_date", { ascending: false })
      .limit(limit),
    ctx.supabase
      .from("supplier_payments")
      .select("id, amount_paise, mode, paid_on, reference, created_at, removed_at")
      .eq("business_id", ctx.business.id)
      .eq("vendor_id", vendorId)
      .order("paid_on", { ascending: false })
      .limit(50),
  ]);
  if (bills.error || payments.error || returns.error) throw new Error("Could not load the supplier ledger. Please refresh the page.");

  const entries: LedgerEntry[] = [];
  for (const b of (bills.data ?? []) as Array<{ id: string; vendor_invoice_number: string | null; vendor_invoice_date: string | null; created_at: string; total_paise: number }>) {
    entries.push({
      id: `bill-${b.id}`,
      date: b.vendor_invoice_date ?? b.created_at.slice(0, 10),
      at: b.created_at,
      kind: "bill",
      ref: b.vendor_invoice_number ?? "Bill",
      debitPaise: Number(b.total_paise),
      creditPaise: 0,
      href: `/app/purchases/${b.id}`,
    });
  }
  // A supplier payment that settled several bills shows as one line.
  const grouped = new Map<string, LedgerEntry>();
  for (const p of (payments.data ?? []) as unknown as Array<{
    id: string;
    amount_paise: number;
    mode: PurchasePaymentMode;
    paid_on: string;
    reference: string | null;
    created_at: string;
    supplier_payment_id: string | null;
    bill: { id: string; vendor_invoice_number: string | null } | null;
  }>) {
    const label = `${PURCHASE_PAYMENT_MODE_LABELS[p.mode] ?? p.mode}${p.reference ? ` · ${p.reference}` : ""}`;
    if (p.supplier_payment_id) {
      const key = `pay-${p.supplier_payment_id}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.creditPaise += Number(p.amount_paise);
        existing.note = `${existing.note}, ${p.bill?.vendor_invoice_number ?? ""}`;
      } else {
        grouped.set(key, {
          id: key,
          date: p.paid_on,
          at: p.created_at,
          kind: "payment",
          ref: label,
          debitPaise: 0,
          creditPaise: Number(p.amount_paise),
          note: `Settled ${p.bill?.vendor_invoice_number ?? ""}`,
        });
      }
    } else {
      entries.push({
        id: `pay-${p.id}`,
        date: p.paid_on,
        at: p.created_at,
        kind: "payment",
        ref: label,
        debitPaise: 0,
        creditPaise: Number(p.amount_paise),
        href: p.bill ? `/app/purchases/${p.bill.id}` : undefined,
        note: p.bill?.vendor_invoice_number ? `On bill ${p.bill.vendor_invoice_number}` : undefined,
      });
    }
  }
  entries.push(...grouped.values());
  for (const r of (returns.data ?? []) as Array<{ id: string; document_number: string; kind: "return" | "shortage" | "rate"; return_date: string; created_at: string; total_paise: number; vendor_total_paise?: number | null; reason: string | null; vendor_credit_note_no: string | null }>) {
    entries.push({
      id: `dn-${r.id}`,
      date: r.return_date,
      at: r.created_at,
      kind: r.kind,
      ref: r.document_number,
      debitPaise: 0,
      // The supplier's own figure when it rounded its credit note (wave 2 stock, D27).
      creditPaise: Number(r.vendor_total_paise ?? r.total_paise),
      href: `/app/purchases/returns/${r.id}`,
      note: r.vendor_credit_note_no ? `Credit note ${r.vendor_credit_note_no}` : r.kind === "shortage" ? "Short supply, waiting for credit note" : (r.reason ?? "Goods returned"),
    });
  }
  return { entries, supplierPayments: (supplierPayments.data ?? []) as SupplierPaymentRow[] };
}
