import { notFound } from "next/navigation";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { PrintButton } from "@/components/trade/print-button";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { formatVoucherCode } from "@/lib/trade/money";
import { loadVoucherSale } from "@/lib/trade/queries";

export const metadata = { title: "Gift vouchers" };

const MODE: Record<string, string> = { cash: "Cash", upi: "UPI", card: "Card", bank_transfer: "Bank transfer" };

/** The receipt (not a tax invoice) and one printable card per voucher code. */
export default async function VoucherSalePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage(["sales.create", "sales.view_all", "reports.view"]);
  const { id } = await params;
  const sale = await loadVoucherSale(ctx, id);
  if (!sale) notFound();
  const shop = ctx.business.trade_name || ctx.business.legal_name;

  return (
    <>
      <PageHeader backHref="/app/trade/vouchers" title={`Vouchers ${sale.receipt_number}`} actions={<PrintButton />} />
      <section className="mb-4 rounded-xl border bg-card p-3 text-sm sm:p-4 print:border-0">
        <p className="font-semibold">Receipt for gift vouchers {sale.receipt_number} · {formatDate(sale.sale_date)}</p>
        <p>
          {sale.quantity} × {formatINR(sale.value_paise)} = <span className="font-semibold">{formatINR(sale.total_paise)}</span> · paid by {MODE[sale.mode] ?? sale.mode}
          {sale.customer_name ? ` · ${sale.customer_name}` : ""}
        </p>
        <p className="text-xs text-muted-foreground">Not a tax invoice: no GST is charged on vouchers. GST applies to the goods bought with them.</p>
      </section>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 print:grid-cols-2">
        {sale.vouchers.map((v) => (
          <li key={v.id} className="break-inside-avoid rounded-xl border-2 border-dashed p-4">
            <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{shop} · Gift voucher</p>
            <p className="tabular mt-1 text-2xl font-bold">{formatINR(v.value_paise)}</p>
            <p className="mt-1 font-mono text-lg font-semibold tracking-wider">{formatVoucherCode(v.code)}</p>
            <p className="mt-1 text-xs text-muted-foreground">{v.expires_on ? `Good till ${formatDate(v.expires_on)}` : "No expiry"} · show this code at the counter</p>
            <div className="mt-2 print:hidden">
              {v.status === "cancelled" ? (
                <StatusBadge tone="red" label="Cancelled" />
              ) : v.balance_paise < v.value_paise ? (
                <StatusBadge tone={v.balance_paise === 0 ? "gray" : "amber"} label={v.balance_paise === 0 ? "Used" : `${formatINR(v.balance_paise)} left`} />
              ) : (
                <StatusBadge tone="green" label="Unused" />
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
