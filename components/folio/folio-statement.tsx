import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { formatDate, formatDateTime } from "@/lib/dates";
import { folioTotals, sacLabel, sacSummary } from "@/lib/folio/money";
import type { FolioStatement } from "@/lib/folio/types";
import { formatMobile } from "@/lib/gst";
import { PAYMENT_MODE_LABELS } from "@/lib/invoices/view";
import { formatINR, formatQty } from "@/lib/money";
import type { PaymentMode } from "@/lib/types/db";

/**
 * The folio statement on screen: the guest, every bill on the room with its lines (each SAC
 * and its GST shown separately), the money received and what is still owed.
 */
export function FolioStatementView({ statement }: { statement: FolioStatement }) {
  const { folio, bills, payments } = statement;
  const posted = bills.filter((b) => b.status === "posted");
  const totals = folioTotals(bills);
  const sac = sacSummary(posted.flatMap((b) => b.lines));
  const received = payments.reduce((s, p) => s + Number(p.amount_paise), 0);
  const credited = posted.reduce((s, b) => s + b.credit_notes.reduce((x, n) => x + Number(n.total_paise), 0), 0);

  return (
    <div className="grid gap-4">
      <section className="rounded-xl border bg-card p-4 text-sm" aria-label="Guest">
        <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
          <div>
            <dt className="text-xs text-muted-foreground">Guest</dt>
            <dd className="font-medium">
              {folio.guest_name}
              {folio.guest_phone ? <span className="text-muted-foreground"> · {formatMobile(folio.guest_phone)}</span> : null}
            </dd>
          </div>
          {folio.guest_gstin ? (
            <div>
              <dt className="text-xs text-muted-foreground">GST bill to</dt>
              <dd className="font-medium">
                {folio.guest_company} <span className="tabular text-muted-foreground">· {folio.guest_gstin}</span>
              </dd>
            </div>
          ) : null}
          <div>
            <dt className="text-xs text-muted-foreground">Room price</dt>
            <dd>
              {formatINR(folio.nightly_rate_paise)} a night + {folio.room_gst_rate}% GST
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Stay</dt>
            <dd>
              In {formatDateTime(folio.check_in_at)}
              {folio.checked_out_at
                ? ` · out ${formatDateTime(folio.checked_out_at)}`
                : folio.expected_check_out
                  ? ` · leaving ${formatDate(folio.expected_check_out)}`
                  : ""}
            </dd>
          </div>
          {folio.notes ? (
            <div className="sm:col-span-2">
              <dt className="text-xs text-muted-foreground">Note</dt>
              <dd>{folio.notes}</dd>
            </div>
          ) : null}
        </dl>
      </section>

      <section aria-labelledby="folio-bills">
        <h2 id="folio-bills" className="mb-2 text-sm font-semibold">
          Bills on this room
        </h2>
        {bills.length === 0 ? (
          <p className="rounded-xl border border-dashed bg-card p-4 text-sm text-muted-foreground">
            Nothing yet. At billing, tap &quot;Charge to room&quot; and pick room {folio.room_no}.
          </p>
        ) : (
          <ul className="grid gap-2">
            {bills.map((b) => (
              <li key={b.invoice_id} className="rounded-xl border bg-card p-3 text-sm">
                <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
                  <span className="min-w-0">
                    <span className="font-medium">{b.kind === "room" ? "Room nights" : "Room service"}</span>{" "}
                    <Link href={`/app/sales/${b.invoice_id}`} className="tabular text-primary underline-offset-2 hover:underline">
                      {b.invoice_number}
                    </Link>
                    <span className="text-muted-foreground"> · {formatDate(b.invoice_date)} · {b.outlet_name}</span>
                  </span>
                  <span className="flex items-center gap-2">
                    {b.status !== "posted" ? <Badge variant="destructive">Cancelled</Badge> : null}
                    <span className="tabular font-semibold">{formatINR(Number(b.total_paise))}</span>
                  </span>
                </div>
                <ul className="grid gap-0.5 text-xs text-muted-foreground">
                  {b.lines.map((l, i) => (
                    <li key={i} className="flex justify-between gap-3">
                      <span className="min-w-0 truncate">
                        {formatQty(l.quantity)} × {l.description} · SAC {l.hsn_code ?? "—"} · {Number(l.gst_rate)}%
                      </span>
                      <span className="tabular shrink-0">{formatINR(Number(l.total_paise))}</span>
                    </li>
                  ))}
                  <li className="flex justify-between gap-3">
                    <span>
                      Taxable {formatINR(Number(b.taxable_paise))} · CGST {formatINR(Number(b.cgst_paise))} · SGST {formatINR(Number(b.sgst_paise))}
                      {Number(b.igst_paise) > 0 ? ` · IGST ${formatINR(Number(b.igst_paise))}` : ""}
                    </span>
                  </li>
                  {b.kind === "charge" && Number(b.charged_paise) < Number(b.total_paise) ? (
                    <li>Paid at the counter: {formatINR(Number(b.total_paise) - Number(b.charged_paise))}</li>
                  ) : null}
                  {b.credit_notes.map((n) => (
                    <li key={n.number}>
                      Credit note {n.number} · {formatDate(n.date)} · {formatINR(Number(n.total_paise))}
                      {Number(n.taken_off_paise) > 0 ? ` taken off the room` : ""}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </section>

      {sac.length > 0 ? (
        <section aria-labelledby="folio-sac" className="rounded-xl border bg-card p-3">
          <h2 id="folio-sac" className="mb-2 text-sm font-semibold">
            By SAC
          </h2>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[28rem] text-sm">
              <thead className="text-xs text-muted-foreground">
                <tr>
                  <th className="py-1 text-left font-medium">SAC</th>
                  <th className="py-1 text-right font-medium">GST</th>
                  <th className="py-1 text-right font-medium">Taxable</th>
                  <th className="py-1 text-right font-medium">CGST</th>
                  <th className="py-1 text-right font-medium">SGST</th>
                </tr>
              </thead>
              <tbody className="tabular">
                {sac.map((r) => (
                  <tr key={`${r.sac}-${r.rate}`} className="border-t">
                    <td className="py-1">
                      {r.sac} <span className="text-xs text-muted-foreground">{sacLabel(r.sac)}</span>
                    </td>
                    <td className="py-1 text-right">{r.rate}%</td>
                    <td className="py-1 text-right">{formatINR(r.taxablePaise)}</td>
                    <td className="py-1 text-right">{formatINR(r.cgstPaise)}</td>
                    <td className="py-1 text-right">{formatINR(r.sgstPaise)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <section aria-labelledby="folio-money" className="rounded-xl border bg-card p-3 text-sm">
        <h2 id="folio-money" className="mb-2 text-sm font-semibold">
          Money
        </h2>
        <dl className="grid gap-1">
          <div className="flex justify-between gap-3">
            <dt>Bills on this room</dt>
            <dd className="tabular">{formatINR(totals.billsPaise)}</dd>
          </div>
          {credited > 0 ? (
            <div className="flex justify-between gap-3 text-muted-foreground">
              <dt>Credit notes</dt>
              <dd className="tabular">− {formatINR(credited)}</dd>
            </div>
          ) : null}
          {payments.map((p, i) => (
            <div key={i} className="flex justify-between gap-3 text-muted-foreground">
              <dt>
                {PAYMENT_MODE_LABELS[p.mode as PaymentMode] ?? p.mode} · {formatDate(p.received_on)}
                {p.reference ? ` · ${p.reference}` : ""}
                {p.at_check_out ? "" : " (at the counter)"}
              </dt>
              <dd className="tabular">− {formatINR(Number(p.amount_paise))}</dd>
            </div>
          ))}
          <div className="mt-1 flex justify-between gap-3 border-t pt-1.5 text-base font-semibold">
            <dt>{statement.owed_paise > 0 ? "Still owed" : "Balance"}</dt>
            <dd className="tabular">{formatINR(statement.owed_paise)}</dd>
          </div>
          {received === 0 && statement.owed_paise === 0 && bills.length > 0 ? <p className="text-xs text-muted-foreground">Nothing owed.</p> : null}
        </dl>
      </section>
    </div>
  );
}
