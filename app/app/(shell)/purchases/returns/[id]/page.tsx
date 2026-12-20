import Link from "next/link";
import { notFound } from "next/navigation";
import { CancelReturnDialog, MatchCreditNoteDialog, PrintButton } from "@/components/purchase-returns/return-actions";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { requirePage } from "@/lib/auth/context";
import { formatDate, formatDateTime, istDateString } from "@/lib/dates";
import { formatRate, stateLabel } from "@/lib/gst";
import { formatINR, formatQty } from "@/lib/money";
import { loadReturn } from "@/lib/purchase-returns/queries";
import { unitShort } from "@/lib/recipes/units";
import { uuid } from "@/lib/validation/common";

export const metadata = { title: "Debit note" };

export default async function DebitNotePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("purchases.view");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const note = await loadReturn(ctx, id);
  if (!note) notFound();

  const canPost = ctx.can("purchases.post");
  const posted = note.status === "posted";
  const matched = !!note.matched_at;
  const business = ctx.business;
  const ourGstin = note.outlet?.gstin ?? business.gstin;
  const title = note.kind === "shortage" ? "Debit note (short supply)" : note.kind === "rate" ? "Rate-difference credit from the supplier" : "Debit note (goods returned)";

  return (
    <>
      <div className="no-print">
        <PageHeader
          title={
            <span className="flex flex-wrap items-center gap-2">
              <span className="tabular">{note.document_number}</span>
              <StatusBadge status={note.status} />
              {posted ? (matched ? <StatusBadge label="Credit note received" tone="green" /> : <StatusBadge label="Waiting for credit note" tone="amber" />) : null}
            </span>
          }
          description={`${title} to ${note.vendor?.name ?? "the supplier"} · ${formatDateTime(note.created_at)}`}
          backHref={note.bill ? `/app/purchases/${note.bill.id}` : "/app/purchases/returns"}
          actions={
            <>
              <PrintButton />
              {posted && canPost && !matched ? <MatchCreditNoteDialog returnId={note.id} today={istDateString()} totalPaise={note.total_paise} /> : null}
              {posted && canPost && (!matched || note.kind === "rate") ? <CancelReturnDialog returnId={note.id} kind={note.kind} /> : null}
            </>
          }
        />
        {!posted && note.cancel_reason ? (
          <p className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">Cancelled: {note.cancel_reason}</p>
        ) : null}
        {posted && !matched ? (
          <p className="mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            Hand this to the supplier&apos;s salesman. When their credit note comes, tap &quot;Credit note received&quot; and type its number.
          </p>
        ) : null}
      </div>

      <article className="rounded-xl border bg-card p-4 text-sm print:border-0 print:p-0">
        <header className="flex flex-wrap justify-between gap-4 border-b pb-3">
          <div>
            <p className="text-base font-semibold">{business.trade_name || business.legal_name}</p>
            {business.trade_name ? <p className="text-xs text-muted-foreground">{business.legal_name}</p> : null}
            <p className="text-xs text-muted-foreground">{[business.address_line1, business.city, business.pincode].filter(Boolean).join(", ")}</p>
            {ourGstin ? <p className="tabular text-xs">GSTIN {ourGstin}</p> : null}
          </div>
          <div className="text-right">
            <p className="text-base font-semibold">{title}</p>
            <p className="tabular">No. {note.document_number}</p>
            <p className="tabular">Date {formatDate(note.return_date)}</p>
          </div>
        </header>
        <dl className="grid gap-3 border-b py-3 sm:grid-cols-3">
          <div>
            <dt className="text-xs text-muted-foreground">To (supplier)</dt>
            <dd>
              {note.vendor?.name ?? ""}
              {note.vendor?.gstin ? <span className="tabular block text-xs">GSTIN {note.vendor.gstin}</span> : null}
              {note.vendor?.state_code ? <span className="block text-xs text-muted-foreground">{stateLabel(note.vendor.state_code)}</span> : null}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Against their invoice</dt>
            <dd className="tabular">
              {note.bill ? (
                <Link href={`/app/purchases/${note.bill.id}`} className="no-print text-primary hover:underline">
                  {note.bill.vendor_invoice_number}
                </Link>
              ) : null}
              <span className="hidden print:inline">{note.bill?.vendor_invoice_number}</span>
              {note.bill?.vendor_invoice_date ? <span className="block text-xs text-muted-foreground">dated {formatDate(note.bill.vendor_invoice_date)}</span> : null}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Reason</dt>
            <dd>{note.reason ?? (note.kind === "shortage" ? "Short supply" : "Goods returned")}</dd>
            {matched ? (
              <dd className="tabular mt-1 text-xs text-emerald-700">
                Settled by credit note {note.vendor_credit_note_no}
                {note.vendor_credit_note_date ? ` of ${formatDate(note.vendor_credit_note_date)}` : ""}
              </dd>
            ) : null}
          </div>
        </dl>
        <div className="overflow-x-auto">
          <table className="tabular w-full min-w-[560px]">
            <thead className="border-b text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="py-2 pr-2 font-medium">#</th>
                <th scope="col" className="py-2 pr-2 font-medium">Item</th>
                <th scope="col" className="py-2 pr-2 font-medium">HSN</th>
                <th scope="col" className="py-2 pr-2 text-right font-medium">Qty</th>
                <th scope="col" className="py-2 pr-2 text-right font-medium">Taxable</th>
                <th scope="col" className="py-2 pr-2 text-right font-medium">GST</th>
                <th scope="col" className="py-2 text-right font-medium">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {note.items.map((i) => (
                <tr key={i.id}>
                  <td className="py-2 pr-2 text-muted-foreground">{i.line_no}</td>
                  <td className="py-2 pr-2 font-sans">{i.description}</td>
                  <td className="py-2 pr-2">{i.hsn_code ?? ""}</td>
                  <td className="py-2 pr-2 text-right whitespace-nowrap">
                    {formatQty(i.quantity)} {unitShort(i.unit_code)}
                  </td>
                  <td className="py-2 pr-2 text-right">{formatINR(i.taxable_paise)}</td>
                  <td className="py-2 pr-2 text-right whitespace-nowrap">
                    {formatINR(Number(i.cgst_paise) + Number(i.sgst_paise) + Number(i.igst_paise) + Number(i.cess_paise))}
                    <span className="block text-xs text-muted-foreground">{formatRate(i.gst_rate)}</span>
                  </td>
                  <td className="py-2 text-right font-medium">{formatINR(i.total_paise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <dl className="tabular ml-auto mt-3 grid max-w-xs grid-cols-[1fr_auto] gap-x-4 gap-y-1 border-t pt-3">
          <dt className="text-muted-foreground">Taxable value</dt>
          <dd className="text-right">{formatINR(note.taxable_paise)}</dd>
          {note.is_inter_state ? (
            <>
              <dt className="text-muted-foreground">IGST</dt>
              <dd className="text-right">{formatINR(note.igst_paise)}</dd>
            </>
          ) : (
            <>
              <dt className="text-muted-foreground">CGST</dt>
              <dd className="text-right">{formatINR(note.cgst_paise)}</dd>
              <dt className="text-muted-foreground">SGST</dt>
              <dd className="text-right">{formatINR(note.sgst_paise)}</dd>
            </>
          )}
          {Number(note.cess_paise) > 0 ? (
            <>
              <dt className="text-muted-foreground">Cess</dt>
              <dd className="text-right">{formatINR(note.cess_paise)}</dd>
            </>
          ) : null}
          <dt className="border-t pt-1 font-semibold">Total</dt>
          <dd className="border-t pt-1 text-right text-base font-semibold">{formatINR(note.total_paise)}</dd>
          {note.vendor_total_paise !== null && note.vendor_total_paise !== undefined ? (
            <>
              <dt className="text-muted-foreground">Supplier&apos;s credit note (rounded)</dt>
              <dd className="text-right">
                {formatINR(note.vendor_total_paise)}
                <span className="block text-xs text-muted-foreground">
                  round-off {Number(note.vendor_total_paise) >= Number(note.total_paise) ? "+" : "−"}
                  {formatINR(Math.abs(Number(note.vendor_total_paise) - Number(note.total_paise)))}
                </span>
              </dd>
            </>
          ) : null}
        </dl>
      </article>
    </>
  );
}
