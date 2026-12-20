import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { PrintToolbar } from "@/components/invoice/print-toolbar";
import { requireContext } from "@/lib/auth/context";
import { AMENDMENT_LABELS, type AmendmentKind, type AmendmentSnapshot } from "@/lib/corrections/gst";
import { formatDate } from "@/lib/dates";
import { displayHsn, formatRate, stateLabel } from "@/lib/gst";
import { loadInvoiceBundle } from "@/lib/invoices/load";
import { formatINR, formatQty } from "@/lib/money";

export const metadata: Metadata = { title: "Revised invoice details", robots: { index: false, follow: false } };

interface AmendmentRow {
  id: string;
  invoice_id: string;
  kind: AmendmentKind;
  report_period: string;
  original: AmendmentSnapshot;
  revised: AmendmentSnapshot;
  reason: string;
  created_at: string;
  withdrawn_at: string | null;
}

function Party({ title, s }: { title: string; s: AmendmentSnapshot }) {
  return (
    <div className="rounded-lg border p-3 text-sm">
      <p className="mb-1 text-xs font-semibold tracking-wide text-zinc-500 uppercase">{title}</p>
      <p className="font-medium">{s.customer_name || "Unregistered buyer (B2C)"}</p>
      {s.customer_gstin ? <p className="tabular">GSTIN: {s.customer_gstin}</p> : null}
      {s.customer_address ? <p className="text-zinc-600">{s.customer_address}</p> : null}
      <p className="text-zinc-600">Place of supply: {stateLabel(s.place_of_supply_state)} ({s.place_of_supply_state})</p>
      <p className="tabular">
        {s.is_inter_state ? `IGST ${formatINR(Number(s.igst_paise))}` : `CGST ${formatINR(Number(s.cgst_paise))} · SGST ${formatINR(Number(s.sgst_paise))}`} · Total{" "}
        {formatINR(Number(s.total_paise))}
      </p>
    </div>
  );
}

/**
 * The customer's copy of a GST amendment: "Amendment of invoice X dated D", the details as
 * first issued and as corrected, and the bill's lines (unchanged). Printed from the bill page.
 */
export default async function AmendmentCopyPage({ params }: { params: Promise<{ id: string; amendmentId: string }> }) {
  const ctx = await requireContext();
  if (!ctx.can(["sales.view_all", "reports.view", "settings.manage"])) redirect("/app/no-access");
  const { id, amendmentId } = await params;
  if (!z.uuid().safeParse(id).success || !z.uuid().safeParse(amendmentId).success) notFound();

  const [bundle, { data: row }] = await Promise.all([
    loadInvoiceBundle(ctx.supabase, { id }),
    ctx.supabase
      .from("gst_amendments")
      .select("id, invoice_id, kind, report_period, original, revised, reason, created_at, withdrawn_at")
      .eq("id", amendmentId)
      .maybeSingle<AmendmentRow>(),
  ]);
  if (!bundle || bundle.invoice.business_id !== ctx.business.id || !row || row.invoice_id !== id) notFound();
  const { invoice, items, business, outlet } = bundle;
  const r = row.revised;
  const sellerAddress = [outlet?.address_line1 ?? business.address_line1, outlet?.city ?? business.city, outlet?.pincode ?? business.pincode].filter(Boolean).join(", ");

  return (
    <div className="min-h-screen flex-1 bg-zinc-100 print:bg-white">
      <PrintToolbar formats={[]} backHref={`/app/sales/${id}`} autoPrint={false} logoToggle={null} />
      <article className="mx-auto my-4 max-w-3xl bg-white p-6 text-zinc-900 shadow-sm print:my-0 print:shadow-none">
        <header className="mb-4 border-b pb-3">
          <p className="text-lg font-semibold">{business.trade_name || business.legal_name}</p>
          {sellerAddress ? <p className="text-sm text-zinc-600">{sellerAddress}</p> : null}
          {invoice.seller_gstin ? <p className="text-sm tabular">GSTIN: {invoice.seller_gstin}</p> : null}
        </header>
        <h1 className="text-base font-semibold uppercase">Revised details of tax invoice</h1>
        <p className="mt-1 text-sm">
          Amendment of invoice <span className="font-semibold tabular">{invoice.invoice_number}</span> dated {formatDate(invoice.invoice_date)} ·{" "}
          {AMENDMENT_LABELS[row.kind]} · recorded {formatDate(row.created_at)}
          {row.withdrawn_at ? " · WITHDRAWN" : ""}
        </p>
        <p className="mt-1 text-sm text-zinc-600">
          The invoice number, date, items and values stay the same. Reported in the GSTR-1 for{" "}
          {new Date(`${row.report_period.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" })} (Table 9A).
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <Party title="As issued" s={row.original} />
          <Party title="As corrected" s={r} />
        </div>
        <table className="mt-4 w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-zinc-500">
              <th className="py-1.5">#</th>
              <th className="py-1.5">Item</th>
              <th className="py-1.5">HSN</th>
              <th className="py-1.5 text-right">Qty</th>
              <th className="py-1.5 text-right">Taxable</th>
              <th className="py-1.5 text-right">GST</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.line_no} className="border-b last:border-0">
                <td className="py-1.5 tabular">{i.line_no}</td>
                <td className="py-1.5">{i.description}</td>
                <td className="py-1.5 tabular">{displayHsn(i.hsn_code, business.hsn_digits) || "-"}</td>
                <td className="py-1.5 text-right tabular">
                  {formatQty(i.quantity)} {i.unit_code}
                </td>
                <td className="py-1.5 text-right tabular">{formatINR(i.taxable_paise)}</td>
                <td className="py-1.5 text-right tabular">{formatRate(i.gst_rate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-3 text-right text-sm tabular">
          Taxable {formatINR(Number(r.taxable_paise))} ·{" "}
          {r.is_inter_state ? `IGST ${formatINR(Number(r.igst_paise))}` : `CGST ${formatINR(Number(r.cgst_paise))} · SGST ${formatINR(Number(r.sgst_paise))}`} ·{" "}
          <span className="font-semibold">Total {formatINR(Number(r.total_paise))}</span>
        </p>
        <p className="mt-4 text-sm">Reason: {row.reason}</p>
        <p className="mt-8 text-right text-sm">For {business.trade_name || business.legal_name}</p>
        <p className="mt-8 text-right text-xs text-zinc-500">{business.signatory_label || "Authorised Signatory"}</p>
      </article>
    </div>
  );
}
