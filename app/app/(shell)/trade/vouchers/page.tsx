import Link from "next/link";
import { PageHeader } from "@/components/shared/page-header";
import { VoucherSellForm } from "@/components/trade/voucher-sell-form";
import { requirePage } from "@/lib/auth/context";
import { formatDate, istDateString } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { loadVoucherSales, loadVoucherTotals } from "@/lib/trade/queries";

export const metadata = { title: "Gift vouchers" };

function oneYearFrom(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

/** Sell vouchers (no GST) and see what is issued, used and still outstanding. */
export default async function VouchersPage() {
  const ctx = await requirePage(["sales.create", "sales.view_all", "reports.view"]);
  const [sales, totals] = await Promise.all([loadVoucherSales(ctx), loadVoucherTotals(ctx)]);
  const today = istDateString();

  return (
    <>
      <PageHeader backHref="/app/trade" title="Gift vouchers" description="Sold without GST. Taken as payment on any bill; what is not used stays on the voucher." />
      <div className="mb-4 grid grid-cols-3 gap-2">
        {[
          { label: "Issued", value: totals.issuedPaise },
          { label: "Still to be used", value: totals.outstandingPaise },
          { label: "Expired unused", value: totals.expiredPaise },
        ].map((t) => (
          <div key={t.label} className="rounded-xl border bg-card p-3">
            <p className="text-xs text-muted-foreground">{t.label}</p>
            <p className="tabular text-lg font-semibold">{formatINR(t.value)}</p>
          </div>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {ctx.can("sales.create") && ctx.outlet ? <VoucherSellForm outletId={ctx.outlet.id} defaultExpiry={oneYearFrom(today)} /> : null}
        <section aria-label="Voucher sales" className="rounded-xl border bg-card p-3 sm:p-4">
          <h2 className="text-base font-semibold">Sold</h2>
          {sales.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">No vouchers sold yet.</p> : null}
          <ul className="mt-2 divide-y">
            {sales.map((s) => (
              <li key={s.id}>
                <Link href={`/app/trade/vouchers/${s.id}`} className="flex items-center gap-3 py-2 hover:bg-muted/50">
                  <span className="min-w-0 flex-1 text-sm">
                    <span className="font-medium">{s.receipt_number}</span> · {s.quantity} × {formatINR(s.value_paise)}
                    <span className="block text-xs text-muted-foreground">
                      {formatDate(s.sale_date)}
                      {s.customer_name ? ` · ${s.customer_name}` : ""}
                      {s.expires_on ? ` · good till ${formatDate(s.expires_on)}` : ""}
                    </span>
                  </span>
                  <span className="tabular text-sm font-semibold">{formatINR(s.total_paise)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </>
  );
}
