import Link from "next/link";
import { AlertTriangle, ArrowRightLeft, FileText, QrCode } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AppContext } from "@/lib/auth/context";
import { AMENDMENT_LABELS } from "@/lib/corrections/gst";
import { IRN_CANCEL_REASONS, irnCancelLeft, irnCancelOpen } from "@/lib/corrections/irn";
import { loadInvoiceCorrections } from "@/lib/corrections/load";
import { switchNoteOf } from "@/lib/gst/composition-sync";
import { formatDate, formatDateTime, istDateString } from "@/lib/dates";
import { loadGstSettings } from "@/lib/gst-return/load";
import { formatINR } from "@/lib/money";
import type { SalesInvoice, SalesInvoiceItem, SalesPayment } from "@/lib/types/db";
import { AmendDialog } from "./amend-dialog";
import { ChangeBuyerDialog } from "./change-buyer-dialog";
import { SendCorrectionButton } from "./send-correction-button";
import { CreditAmountDialog } from "./credit-amount-dialog";
import { AddIrnDialog, CancelIrnDialog } from "./irn-dialogs";
import { WithdrawAmendmentButton } from "./withdraw-amendment";

const MONEY_MODES = ["card", "upi", "cash", "bank_transfer"] as const;
const MODE_WORDS: Record<string, string> = { card: "card", upi: "UPI", cash: "cash", bank_transfer: "bank transfer" };

function monthLabel(date: string): string {
  const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  return d.toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
}

/**
 * On a bill's page: "Change buyer" / "Move to another customer", money back for a price drop,
 * "Correct filed bill" (GST amendment), the e-invoice IRN, and the links between a bill and the
 * bill that replaced it. Renders nothing for someone who can do none of it.
 */
export async function InvoiceCorrections({
  ctx,
  invoice,
  items,
  payments,
}: {
  ctx: AppContext;
  invoice: SalesInvoice;
  items: SalesInvoiceItem[];
  payments: SalesPayment[];
}) {
  const [data, settings, switchedAfter] = await Promise.all([
    loadInvoiceCorrections(ctx, invoice, items),
    loadGstSettings(ctx.supabase, ctx.business.id),
    // D28: a bill of supply made before the business left composition stays one.
    invoice.document_type === "bill_of_supply" && ctx.business.gst_scheme !== "composition"
      ? ctx.supabase
          .from("gst_scheme_changes")
          .select("effective_from")
          .eq("business_id", ctx.business.id)
          .eq("from_scheme", "composition")
          .gt("effective_at", invoice.created_at)
          .order("effective_at", { ascending: false })
          .limit(1)
      : Promise.resolve({ data: null, error: null }),
  ]);
  const compositionSwitch = ((switchedAfter.data ?? []) as Array<{ effective_from: string }>)[0] ?? null;
  // D28: a tablet that had not heard of the switch printed this bill differently.
  const printedNote = switchNoteOf((invoice as { meta?: unknown }).meta);
  const posted = invoice.status === "posted";
  const taxInvoice = invoice.document_type === "tax_invoice";
  const tax = invoice.cgst_paise + invoice.sgst_paise + invoice.igst_paise + invoice.cess_paise;
  const today = istDateString();
  const canChange = posted && !data.replacedBy && !compositionSwitch && (ctx.can("sales.cancel") || ctx.can("sales.create"));
  const canCredit = posted && ctx.can("sales.credit_note");
  const canAmend = posted && taxInvoice && data.monthLocked && ctx.can("settings.manage");
  const showIrn = taxInvoice && (data.irn !== null || (posted && invoice.supply_type === "b2b" && settings.einvoice_enabled));
  const defaultMode = (MONEY_MODES.find((m) => payments.some((p) => p.mode === m && !p.is_collection)) ?? "cash") as (typeof MONEY_MODES)[number];
  const standing = data.amendments.filter((a) => !a.withdrawn_at);
  const latest = standing[standing.length - 1];
  const current = latest?.revised;
  const rates = new Map<number, number>();
  for (const i of items) rates.set(Number(i.gst_rate), (rates.get(Number(i.gst_rate)) ?? 0) + i.taxable_paise);

  if (!canChange && !canCredit && !canAmend && !showIrn && !data.replacedBy && !data.replaces && data.amendments.length === 0 && data.commercial.length === 0 && !compositionSwitch && !printedNote) {
    return null;
  }

  return (
    <section aria-label="Corrections" className="no-print mb-4 grid gap-3">
      {data.replacedBy ? (
        <div className="flex flex-wrap items-start gap-2 rounded-xl border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-900">
          <ArrowRightLeft className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            Buyer changed on {formatDateTime(data.replacedBy.createdAt)}: this bill was{" "}
            {data.replacedBy.method === "cancel" ? "cancelled and replaced by" : "credited in full and replaced by"}{" "}
            <Link href={`/app/sales/${data.replacedBy.otherInvoiceId}`} className="font-semibold underline underline-offset-4">
              {data.replacedBy.otherInvoiceNumber}
            </Link>{" "}
            for {data.replacedBy.newBuyer.name || "the new buyer"}. Reason: {data.replacedBy.reason}
          </p>
          {invoice.customer_id && data.replacedBy.newBuyer.customer_id !== invoice.customer_id ? (
            <SendCorrectionButton
              customerId={invoice.customer_id}
              customerName={invoice.customer_name ?? ""}
              phone={invoice.customer_phone ?? null}
              shopName={ctx.business.trade_name || ctx.business.legal_name}
              invoiceNumber={invoice.invoice_number}
              invoiceDate={invoice.invoice_date}
              totalPaise={invoice.total_paise}
            />
          ) : null}
        </div>
      ) : null}
      {data.replaces ? (
        <div className="flex items-start gap-2 rounded-xl border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-900">
          <ArrowRightLeft className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p>
            Made in place of{" "}
            <Link href={`/app/sales/${data.replaces.otherInvoiceId}`} className="font-semibold underline underline-offset-4">
              {data.replaces.otherInvoiceNumber}
            </Link>{" "}
            ({data.replaces.method === "cancel" ? "cancelled" : "credit note for the full amount"}) for {data.replaces.oldBuyer.name || "a walk-in buyer"}.{" "}
            {payments.some((p) => p.mode !== "credit" && !p.is_collection)
              ? "The payment moved here; nothing was charged again."
              : "Nothing had been paid on it: the unpaid amount is on this customer's khata now."}
          </p>
        </div>
      ) : null}
      {data.replaces && data.replacedIrn ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <AlertTriangle className="size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            Cancel the IRN of {data.replaces.otherInvoiceNumber} on the e-invoice portal{" "}
            {irnCancelOpen(data.replacedIrn.ack_date) ? `(${irnCancelLeft(data.replacedIrn.ack_date)})` : "(the 24 hours are over: it stays, report the fix as an amendment)"}, then mark it here. Get a new IRN
            for this bill.
          </p>
          {irnCancelOpen(data.replacedIrn.ack_date) && ctx.can("sales.cancel") ? (
            <CancelIrnDialog invoiceId={data.replaces.otherInvoiceId} ackDate={data.replacedIrn.ack_date} />
          ) : null}
        </div>
      ) : null}

      {compositionSwitch && posted ? (
        <p className="rounded-xl border border-sky-200 bg-sky-50 p-3 text-sm text-sky-950">
          Made under the composition scheme, before regular GST from {formatDate(compositionSwitch.effective_from)}. It stays a bill of supply: it cannot be turned into
          a tax invoice or made again in the new bill series, so the buyer gets no GST credit on it.
        </p>
      ) : null}
      {printedNote ? (
        <p className="rounded-xl border border-sky-200 bg-sky-50 p-3 text-sm text-sky-950">
          A billing tablet printed this bill as {printedNote.printedAs === "bill_of_supply" ? "a bill of supply" : "a bill"}
          {printedNote.printedNumber ? ` ${printedNote.printedNumber}` : ""} before it picked up regular GST. It is saved as this tax invoice
          {printedNote.renumbered ? " in the regular series" : ""}
          {printedNote.printedAs === "bill_of_supply" ? ", with the GST worked out of the same price" : ""}. Give the customer this bill if they ask.
        </p>
      ) : null}
      {canChange || canCredit || canAmend ? (
        <div className="flex flex-wrap items-center gap-2">
          {canChange ? (
            <ChangeBuyerDialog
              invoiceId={invoice.id}
              invoiceNumber={invoice.invoice_number}
              invoiceDate={invoice.invoice_date}
              outletId={invoice.outlet_id}
              totalPaise={invoice.total_paise}
              shopName={ctx.business.trade_name || ctx.business.legal_name}
              current={{
                customerId: invoice.customer_id,
                name: invoice.customer_name,
                gstin: invoice.customer_gstin,
                phone: invoice.customer_phone,
                supplyType: invoice.supply_type,
              }}
              khata={!!invoice.customer_id && (invoice.amount_due_paise > 0 || payments.some((p) => p.mode === "credit"))}
              canSearchCustomers={ctx.can("customers.view")}
              billOfSupply={invoice.document_type === "bill_of_supply" && ctx.business.gst_scheme === "composition"}
            />
          ) : null}
          {canCredit ? (
            <CreditAmountDialog
              invoiceId={invoice.id}
              invoiceNumber={invoice.invoice_number}
              invoiceDate={invoice.invoice_date}
              today={today}
              interState={invoice.is_inter_state}
              taxed={taxInvoice && tax > 0}
              amountDuePaise={invoice.amount_due_paise}
              lines={data.lines}
              defaultMode={defaultMode}
              outletId={invoice.outlet_id}
            />
          ) : null}
          {canAmend ? (
            <AmendDialog
              invoiceId={invoice.id}
              invoiceNumber={invoice.invoice_number}
              invoiceDateLabel={formatDate(invoice.invoice_date)}
              monthLabel={monthLabel(invoice.invoice_date)}
              reportMonthLabel={monthLabel(today)}
              sellerState={invoice.seller_state_code}
              current={{
                supplyType: current?.supply_type ?? invoice.supply_type,
                gstin: current ? current.customer_gstin : invoice.customer_gstin,
                name: current ? current.customer_name : invoice.customer_name,
                pos: current?.place_of_supply_state ?? invoice.place_of_supply_state,
                interState: current ? current.is_inter_state : invoice.is_inter_state,
                igstPaise: Number(current?.igst_paise ?? invoice.igst_paise),
                cgstPaise: Number(current?.cgst_paise ?? invoice.cgst_paise),
                sgstPaise: Number(current?.sgst_paise ?? invoice.sgst_paise),
                rates: [...rates].map(([rate, taxablePaise]) => ({ rate, taxablePaise })),
              }}
            />
          ) : null}
        </div>
      ) : null}

      {showIrn ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-3 text-sm">
          <QrCode className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          {data.irn ? (
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                E-invoice IRN{data.irn.status === "cancelled" ? " (cancelled)" : ""}: <span className="font-mono text-xs break-all">{data.irn.irn}</span>
              </p>
              <p className="text-muted-foreground">
                Ack {data.irn.ack_no} · {formatDateTime(data.irn.ack_date)}
                {data.irn.signed_qr ? " · QR prints on the bill" : ""}
                {data.irn.status === "cancelled"
                  ? ` · cancelled ${formatDateTime(data.irn.cancelled_at)} (${IRN_CANCEL_REASONS.find((r) => r.code === data.irn?.cancel_reason_code)?.label ?? "other"})`
                  : irnCancelOpen(data.irn.ack_date)
                    ? ` · can be cancelled for ${irnCancelLeft(data.irn.ack_date)?.replace(" left", "")}`
                    : " · more than 24 hours old: it can no longer be cancelled (use Change buyer: it makes a credit note)"}
              </p>
            </div>
          ) : (
            <p className="min-w-0 flex-1 text-muted-foreground">No IRN yet. Get it on the e-invoice portal with the E-invoice JSON, then add it here so it prints.</p>
          )}
          {!data.irn && posted && ctx.can("sales.create") ? <AddIrnDialog invoiceId={invoice.id} invoiceNumber={invoice.invoice_number} /> : null}
          {data.irn?.status === "active" && irnCancelOpen(data.irn.ack_date) && ctx.can("sales.cancel") && !posted ? (
            <CancelIrnDialog invoiceId={invoice.id} ackDate={data.irn.ack_date} />
          ) : null}
        </div>
      ) : null}

      {data.amendments.length > 0 ? (
        <div className="rounded-xl border bg-card">
          <h2 className="border-b px-4 py-2.5 text-sm font-medium">GST corrections of this filed bill</h2>
          <ul className="divide-y">
            {data.amendments.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-sm">
                <div className="min-w-0 flex-1">
                  <p className={a.withdrawn_at ? "font-medium line-through" : "font-medium"}>
                    {AMENDMENT_LABELS[a.kind]}
                    {a.kind === "place_of_supply"
                      ? `: IGST ${formatINR(a.igst_delta_paise)} · CGST ${formatINR(a.cgst_delta_paise)} · SGST ${formatINR(a.sgst_delta_paise)}`
                      : `: ${a.original.customer_gstin ?? "B2C"} → ${a.revised.customer_gstin} (${a.revised.customer_name})`}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {a.withdrawn_at ? "Withdrawn" : `In ${monthLabel(a.report_period)}'s GSTR-1 (Table 9A${a.kind === "b2c_to_b2b" ? " and 10" : ""})`} · {a.reason}
                  </p>
                </div>
                {!a.withdrawn_at ? (
                  <Button variant="outline" size="sm" asChild>
                    <a href={`/app/sales/${invoice.id}/amendment/${a.id}`} target="_blank" rel="noopener">
                      <FileText aria-hidden /> Revised copy
                    </a>
                  </Button>
                ) : null}
                {!a.withdrawn_at && a.id === latest?.id && ctx.can("settings.manage") ? <WithdrawAmendmentButton id={a.id} monthLabel={monthLabel(a.report_period)} /> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {data.commercial.length > 0 ? (
        <div className="rounded-xl border bg-card">
          <h2 className="border-b px-4 py-2.5 text-sm font-medium">Discount notes (outside GST)</h2>
          <ul className="divide-y">
            {data.commercial.map((c) => (
              <li key={c.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="tabular font-medium">{c.note_number}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {formatDate(c.note_date)} · {c.reason}
                    {c.khata_paise > 0 ? ` · ${formatINR(c.khata_paise)} off the khata` : ""}
                    {c.refund_paise > 0 ? ` · ${formatINR(c.refund_paise)} paid back by ${MODE_WORDS[c.refund_mode ?? ""] ?? c.refund_mode}` : ""}
                  </p>
                </div>
                <span className="tabular shrink-0">{formatINR(c.amount_paise)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
