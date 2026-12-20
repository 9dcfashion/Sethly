import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { SalesInvoice, SalesInvoiceItem } from "@/lib/types/db";
import type { AmendmentKind, AmendmentSnapshot } from "./gst";
import type { CreditableLine, InvoiceIrn } from "./types";

export interface ReissueLink {
  id: string;
  method: "cancel" | "credit_note";
  reason: string;
  otherInvoiceId: string;
  otherInvoiceNumber: string;
  creditNoteId: string | null;
  irnCancelDue: boolean;
  createdAt: string;
  oldBuyer: { customer_id: string | null; name: string | null; gstin: string | null; phone: string | null };
  newBuyer: { customer_id: string | null; name: string | null; gstin: string | null; phone: string | null };
}

export interface InvoiceAmendment {
  id: string;
  kind: AmendmentKind;
  report_period: string;
  original: AmendmentSnapshot;
  revised: AmendmentSnapshot;
  reason: string;
  created_at: string;
  withdrawn_at: string | null;
  igst_delta_paise: number;
  cgst_delta_paise: number;
  sgst_delta_paise: number;
}

export interface CommercialNote {
  id: string;
  note_number: string;
  note_date: string;
  amount_paise: number;
  khata_paise: number;
  refund_paise: number;
  refund_mode: string | null;
  reason: string;
}

export interface InvoiceCorrectionsData {
  /** This bill was replaced by another (buyer changed). */
  replacedBy: ReissueLink | null;
  /** This bill replaces another (cancelled or credit-noted). */
  replaces: ReissueLink | null;
  irn: InvoiceIrn | null;
  /** The IRN of the bill this one replaces, when it still has to be cancelled on the IRP. */
  replacedIrn: InvoiceIrn | null;
  amendments: InvoiceAmendment[];
  commercial: CommercialNote[];
  monthLocked: boolean;
  lines: CreditableLine[];
}

interface ReissueRow {
  id: string;
  method: "cancel" | "credit_note";
  reason: string;
  old_invoice_id: string;
  new_invoice_id: string;
  credit_note_id: string | null;
  irn_cancel_due: boolean;
  created_at: string;
  old_buyer: ReissueLink["oldBuyer"];
  new_buyer: ReissueLink["newBuyer"];
}

const IRN_COLUMNS = "irn, ack_no, ack_date, signed_qr, source, status, cancel_reason_code, cancelled_at";

/** Everything the bill page's corrections block needs, in one round of queries. */
export async function loadInvoiceCorrections(
  ctx: Pick<AppContext, "supabase" | "business">,
  invoice: SalesInvoice,
  items: SalesInvoiceItem[],
): Promise<InvoiceCorrectionsData> {
  const itemIds = items.map((i) => i.id);
  const [reissues, irn, amendments, commercial, lock, returned, valued] = await Promise.all([
    ctx.supabase
      .from("invoice_reissues")
      .select("id, method, reason, old_invoice_id, new_invoice_id, credit_note_id, irn_cancel_due, created_at, old_buyer, new_buyer")
      .or(`old_invoice_id.eq.${invoice.id},new_invoice_id.eq.${invoice.id}`)
      .returns<ReissueRow[]>(),
    ctx.supabase.from("invoice_irns").select(IRN_COLUMNS).eq("invoice_id", invoice.id).maybeSingle<InvoiceIrn>(),
    ctx.supabase
      .from("gst_amendments")
      .select("id, kind, report_period, original, revised, reason, created_at, withdrawn_at, igst_delta_paise, cgst_delta_paise, sgst_delta_paise")
      .eq("invoice_id", invoice.id)
      .order("created_at", { ascending: true })
      .returns<InvoiceAmendment[]>(),
    ctx.supabase
      .from("commercial_credit_notes")
      .select("id, note_number, note_date, amount_paise, khata_paise, refund_paise, refund_mode, reason")
      .eq("invoice_id", invoice.id)
      .order("created_at", { ascending: true })
      .returns<CommercialNote[]>(),
    ctx.supabase
      .from("gst_period_locks")
      .select("id")
      .eq("business_id", ctx.business.id)
      .eq("period", `${invoice.invoice_date.slice(0, 7)}-01`)
      .is("unlocked_at", null)
      .maybeSingle(),
    itemIds.length
      ? ctx.supabase.from("credit_note_items").select("invoice_item_id, total_paise").in("invoice_item_id", itemIds)
      : Promise.resolve({ data: [] as Array<{ invoice_item_id: string; total_paise: number }> }),
    itemIds.length
      ? ctx.supabase.from("credit_note_value_lines").select("invoice_item_id, amount_paise").in("invoice_item_id", itemIds)
      : Promise.resolve({ data: [] as Array<{ invoice_item_id: string; amount_paise: number }> }),
  ]);

  const rows = reissues.data ?? [];
  const otherIds = rows.map((r) => (r.old_invoice_id === invoice.id ? r.new_invoice_id : r.old_invoice_id));
  const { data: others } = otherIds.length
    ? await ctx.supabase.from("sales_invoices").select("id, invoice_number").in("id", otherIds)
    : { data: [] as Array<{ id: string; invoice_number: string }> };
  const numberOf = (id: string) => (others ?? []).find((o) => o.id === id)?.invoice_number ?? "another bill";
  const link = (r: ReissueRow, otherId: string): ReissueLink => ({
    id: r.id,
    method: r.method,
    reason: r.reason,
    otherInvoiceId: otherId,
    otherInvoiceNumber: numberOf(otherId),
    creditNoteId: r.credit_note_id,
    irnCancelDue: r.irn_cancel_due,
    createdAt: r.created_at,
    oldBuyer: r.old_buyer,
    newBuyer: r.new_buyer,
  });
  const asOld = rows.find((r) => r.old_invoice_id === invoice.id);
  const asNew = rows.find((r) => r.new_invoice_id === invoice.id);

  let replacedIrn: InvoiceIrn | null = null;
  if (asNew?.irn_cancel_due) {
    const { data } = await ctx.supabase.from("invoice_irns").select(IRN_COLUMNS).eq("invoice_id", asNew.old_invoice_id).maybeSingle<InvoiceIrn>();
    replacedIrn = data && data.status === "active" ? data : null;
  }

  const sumBy = (list: Array<{ invoice_item_id: string } & Record<string, unknown>> | null | undefined, key: string) => {
    const m = new Map<string, number>();
    for (const r of list ?? []) m.set(r.invoice_item_id, (m.get(r.invoice_item_id) ?? 0) + Number(r[key] ?? 0));
    return m;
  };
  const returnedBy = sumBy(returned.data as Array<{ invoice_item_id: string; total_paise: number }>, "total_paise");
  const valuedBy = sumBy(valued.data as Array<{ invoice_item_id: string; amount_paise: number }>, "amount_paise");
  const lines: CreditableLine[] = items.map((i) => ({
    id: i.id,
    lineNo: i.line_no,
    description: i.description,
    gstRate: Number(i.gst_rate),
    cessRate: Number(i.cess_rate),
    taxFree: !!(i as SalesInvoiceItem & { tax_by_operator?: boolean }).tax_by_operator,
    totalPaise: i.total_paise,
    leftPaise: Math.max(0, i.total_paise - (returnedBy.get(i.id) ?? 0) - (valuedBy.get(i.id) ?? 0)),
  }));

  return {
    replacedBy: asOld ? link(asOld, asOld.new_invoice_id) : null,
    replaces: asNew ? link(asNew, asNew.old_invoice_id) : null,
    irn: irn.data ?? null,
    replacedIrn,
    amendments: (amendments.data ?? []).map((a) => ({
      ...a,
      igst_delta_paise: Number(a.igst_delta_paise),
      cgst_delta_paise: Number(a.cgst_delta_paise),
      sgst_delta_paise: Number(a.sgst_delta_paise),
    })),
    commercial: (commercial.data ?? []).map((c) => ({
      ...c,
      amount_paise: Number(c.amount_paise),
      khata_paise: Number(c.khata_paise),
      refund_paise: Number(c.refund_paise),
    })),
    monthLocked: !!lock.data,
    lines,
  };
}
