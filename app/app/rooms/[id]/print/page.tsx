import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { PrintToolbar } from "@/components/invoice/print-toolbar";
import { requireContext } from "@/lib/auth/context";
import { formatDate, formatDateTime } from "@/lib/dates";
import { folioTotals, sacLabel, sacSummary } from "@/lib/folio/money";
import { loadFolioStatement } from "@/lib/folio/queries";
import { formatMobile } from "@/lib/gst";
import { PAYMENT_MODE_LABELS } from "@/lib/invoices/view";
import { isUuid } from "@/lib/invoices/token";
import { formatINR, formatQty } from "@/lib/money";
import type { PaymentMode } from "@/lib/types/db";

export const metadata: Metadata = {
  title: "Print room bill",
  robots: { index: false, follow: false },
};

type SearchParams = Record<string, string | string[] | undefined>;
const money = (paise: number) => formatINR(paise, { symbol: false });

/**
 * The folio summary handed to the guest at check-out (A4): every tax invoice of the stay with
 * its lines, each SAC and its GST separately, the money received and the balance.
 */
export default async function FolioPrintPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const ctx = await requireContext();
  if (!ctx.can(["sales.create", "sales.view_all", "reports.view"])) redirect("/app/no-access");
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const sp = await searchParams;
  const statement = await loadFolioStatement(ctx, id);
  if (!statement) notFound();

  const { folio, bills, payments } = statement;
  const posted = bills.filter((b) => b.status === "posted");
  const totals = folioTotals(bills);
  const sac = sacSummary(posted.flatMap((b) => b.lines));
  const credited = posted.reduce((s, b) => s + b.credit_notes.reduce((x, n) => x + Number(n.total_paise), 0), 0);
  const b = ctx.business;
  const outlet = ctx.outlets.find((o) => o.id === folio.outlet_id);
  const shopName = b.trade_name?.trim() || b.legal_name;
  const address = [b.address_line1, b.address_line2, [b.city, b.pincode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const gstin = outlet?.gstin ?? b.gstin;
  const autoPrint = (Array.isArray(sp.print) ? sp.print[0] : sp.print) === "1";

  return (
    <div className="min-h-screen flex-1 bg-zinc-100 print:bg-white">
      <PrintToolbar
        formats={[{ label: "A4", href: `/app/rooms/${folio.id}/print`, active: true }]}
        backHref={`/app/rooms/${folio.id}`}
        autoPrint={autoPrint}
        logoToggle={null}
      />
      <article className="mx-auto my-4 max-w-[210mm] bg-white p-6 text-[12px] leading-snug text-black shadow-sm sm:p-10 print:m-0 print:max-w-none print:p-0 print:shadow-none" aria-label={`Room bill, room ${folio.room_no}`}>
        <header className="mb-4 flex flex-wrap items-start justify-between gap-4 border-b pb-3">
          <div>
            <p className="text-lg font-bold">{shopName}</p>
            {outlet ? <p>{outlet.name}</p> : null}
            {address ? <p>{address}</p> : null}
            {gstin ? <p className="font-semibold">GSTIN: {gstin}</p> : null}
          </div>
          <div className="text-right">
            <p className="text-base font-bold">Guest folio · summary</p>
            <p>Stay {folio.folio_no}</p>
            <p>Printed {formatDateTime(new Date())}</p>
          </div>
        </header>

        <section className="mb-4 grid gap-x-8 gap-y-1 sm:grid-cols-2">
          <p>
            <span className="text-zinc-500">Guest: </span>
            <span className="font-semibold">{folio.guest_name}</span>
            {folio.guest_phone ? ` · ${formatMobile(folio.guest_phone)}` : ""}
          </p>
          <p>
            <span className="text-zinc-500">Room: </span>
            <span className="font-semibold">{folio.room_no}</span> · {formatINR(folio.nightly_rate_paise)} a night + {folio.room_gst_rate}% GST
          </p>
          {folio.guest_gstin ? (
            <p>
              <span className="text-zinc-500">Bill to: </span>
              {folio.guest_company} · GSTIN {folio.guest_gstin}
            </p>
          ) : null}
          <p>
            <span className="text-zinc-500">Check-in: </span>
            {formatDateTime(folio.check_in_at)}
          </p>
          <p>
            <span className="text-zinc-500">Check-out: </span>
            {folio.checked_out_at ? formatDateTime(folio.checked_out_at) : "—"}
            {folio.nights !== null && folio.nights > 0 ? ` · ${folio.nights} ${folio.nights === 1 ? "night" : "nights"}` : ""}
          </p>
        </section>

        <table className="mb-4 w-full border-collapse">
          <thead>
            <tr className="border-y text-left text-[11px] text-zinc-600">
              <th className="py-1 pr-2 font-medium">Date</th>
              <th className="py-1 pr-2 font-medium">Invoice</th>
              <th className="py-1 pr-2 font-medium">Item</th>
              <th className="py-1 pr-2 font-medium">SAC</th>
              <th className="py-1 pr-2 text-right font-medium">GST</th>
              <th className="py-1 pr-2 text-right font-medium">Taxable</th>
              <th className="py-1 pr-2 text-right font-medium">CGST</th>
              <th className="py-1 pr-2 text-right font-medium">SGST</th>
              <th className="py-1 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {posted.flatMap((bill) =>
              bill.lines.map((l, i) => (
                <tr key={`${bill.invoice_id}-${i}`} className="border-b border-zinc-200 align-top">
                  <td className="py-1 pr-2">{i === 0 ? formatDate(bill.invoice_date) : ""}</td>
                  <td className="py-1 pr-2">{i === 0 ? bill.invoice_number : ""}</td>
                  <td className="py-1 pr-2">
                    {formatQty(l.quantity)} × {l.description}
                  </td>
                  <td className="py-1 pr-2">{l.hsn_code ?? "—"}</td>
                  <td className="py-1 pr-2 text-right">{Number(l.gst_rate)}%</td>
                  <td className="py-1 pr-2 text-right">{money(Number(l.taxable_paise))}</td>
                  <td className="py-1 pr-2 text-right">{money(Number(l.cgst_paise))}</td>
                  <td className="py-1 pr-2 text-right">{money(Number(l.sgst_paise))}</td>
                  <td className="py-1 text-right">{money(Number(l.total_paise))}</td>
                </tr>
              )),
            )}
            {posted
              .filter((bill) => Number(bill.round_off_paise) !== 0)
              .map((bill) => (
                <tr key={`${bill.invoice_id}-ro`} className="border-b border-zinc-200 text-zinc-600">
                  <td className="py-1 pr-2" />
                  <td className="py-1 pr-2">{bill.invoice_number}</td>
                  <td className="py-1 pr-2" colSpan={6}>
                    Round off
                  </td>
                  <td className="py-1 text-right">{money(Number(bill.round_off_paise))}</td>
                </tr>
              ))}
          </tbody>
        </table>

        <div className="grid gap-6 sm:grid-cols-2">
          <section>
            <p className="mb-1 font-semibold">GST by SAC</p>
            <table className="w-full border-collapse tabular-nums">
              <thead>
                <tr className="border-y text-left text-[11px] text-zinc-600">
                  <th className="py-1 pr-2 font-medium">SAC</th>
                  <th className="py-1 pr-2 text-right font-medium">GST</th>
                  <th className="py-1 pr-2 text-right font-medium">Taxable</th>
                  <th className="py-1 pr-2 text-right font-medium">CGST</th>
                  <th className="py-1 text-right font-medium">SGST</th>
                </tr>
              </thead>
              <tbody>
                {sac.map((r) => (
                  <tr key={`${r.sac}-${r.rate}`} className="border-b border-zinc-200">
                    <td className="py-1 pr-2">
                      {r.sac} <span className="text-zinc-500">{sacLabel(r.sac)}</span>
                    </td>
                    <td className="py-1 pr-2 text-right">{r.rate}%</td>
                    <td className="py-1 pr-2 text-right">{money(r.taxablePaise)}</td>
                    <td className="py-1 pr-2 text-right">{money(r.cgstPaise)}</td>
                    <td className="py-1 text-right">{money(r.sgstPaise)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="tabular-nums">
            <div className="flex justify-between gap-3 py-0.5">
              <span>Total of invoices</span>
              <span>{formatINR(totals.billsPaise)}</span>
            </div>
            {credited > 0 ? (
              <div className="flex justify-between gap-3 py-0.5">
                <span>Credit notes</span>
                <span>− {formatINR(credited)}</span>
              </div>
            ) : null}
            {payments.map((p, i) => (
              <div key={i} className="flex justify-between gap-3 py-0.5">
                <span>
                  Paid · {PAYMENT_MODE_LABELS[p.mode as PaymentMode] ?? p.mode} · {formatDate(p.received_on)}
                  {p.reference ? ` · ${p.reference}` : ""}
                </span>
                <span>− {formatINR(Number(p.amount_paise))}</span>
              </div>
            ))}
            <div className="mt-1 flex justify-between gap-3 border-t pt-1 text-sm font-bold">
              <span>{statement.owed_paise > 0 ? "Balance due" : "Balance"}</span>
              <span>{formatINR(statement.owed_paise)}</span>
            </div>
          </section>
        </div>

        <p className="mt-6 text-[11px] text-zinc-500">
          This summary lists the tax invoices issued for this stay; each invoice is the GST document. Room: SAC 996311. Food and drinks served: SAC 996331.
        </p>
      </article>
    </div>
  );
}
