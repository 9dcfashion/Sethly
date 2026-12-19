import Link from "next/link";
import { CalendarClock } from "lucide-react";
import { StatCard } from "@/components/parties/stat-card";
import { EmptyState } from "@/components/shared/empty-state";
import { MobileList, MobileListItem } from "@/components/shared/mobile-list";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { requirePage } from "@/lib/auth/context";
import { formatDate, istDateString } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { daysBetween, duesByVendor } from "@/lib/supplier-ledger/ledger";
import { loadOpenBills } from "@/lib/supplier-ledger/queries";

export const metadata = { title: "What I owe suppliers" };

export default async function VendorDuesPage() {
  const ctx = await requirePage("purchases.view");
  const today = istDateString();
  const bills = await loadOpenBills(ctx);
  const dues = duesByVendor(bills, today);
  const ids = dues.map((d) => d.vendorId);
  const { data: vendorRows } = ids.length
    ? await ctx.supabase.from("vendors").select("id, name, phone").eq("business_id", ctx.business.id).in("id", ids)
    : { data: [] };
  const vendors = new Map(((vendorRows ?? []) as { id: string; name: string; phone: string | null }[]).map((v) => [v.id, v]));
  const totalDue = dues.reduce((s, d) => s + d.duePaise, 0);
  const totalOverdue = dues.reduce((s, d) => s + d.overduePaise, 0);
  const dueThisWeek = bills.filter((b) => b.due_date && b.due_date >= today && daysBetween(today, b.due_date) <= 7).length;

  const when = (d: (typeof dues)[number]) =>
    d.overduePaise > 0 ? (
      <StatusBadge label={`${d.mostDaysLate} ${d.mostDaysLate === 1 ? "day" : "days"} late`} tone="red" />
    ) : d.nextDue ? (
      <StatusBadge label={`Due ${formatDate(d.nextDue)}`} tone={daysBetween(today, d.nextDue) <= 7 ? "amber" : "gray"} />
    ) : (
      <StatusBadge label="No due date" tone="gray" />
    );

  return (
    <>
      <PageHeader title="What I owe suppliers" description="Late bills first. Open a supplier to pay: the oldest bills are settled first." backHref="/app/vendors" />
      <div className="mb-5 grid gap-3 sm:grid-cols-3 sm:max-w-3xl">
        <StatCard label="Total to pay" value={formatINR(totalDue)} hint={`${dues.length} ${dues.length === 1 ? "supplier" : "suppliers"}`} />
        <StatCard label="Overdue" value={formatINR(totalOverdue)} tone={totalOverdue > 0 ? "warning" : "default"} hint="Past the due date" />
        <StatCard label="Due in 7 days" value={dueThisWeek.toLocaleString("en-IN")} hint={dueThisWeek === 1 ? "bill" : "bills"} />
      </div>
      {dues.length === 0 ? (
        <EmptyState icon={CalendarClock} title="You owe nothing" description="Every posted purchase bill is paid or settled by debit notes." />
      ) : (
        <>
          <MobileList label="Suppliers you owe">
            {dues.map((d) => (
              <MobileListItem
                key={d.vendorId}
                href={`/app/vendors/${d.vendorId}?tab=statement`}
                title={vendors.get(d.vendorId)?.name ?? "Supplier"}
                subtitle={`${d.billCount} ${d.billCount === 1 ? "bill" : "bills"}${d.overduePaise > 0 ? ` · ${formatINR(d.overduePaise)} overdue` : ""}`}
                value={formatINR(d.duePaise)}
                badges={when(d)}
              />
            ))}
          </MobileList>
          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <table className="w-full text-sm">
              <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 font-medium">Supplier</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Bills</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Overdue</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Total to pay</th>
                  <th scope="col" className="px-3 py-2 font-medium">When</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {dues.map((d) => (
                  <tr key={d.vendorId} className="hover:bg-muted/40">
                    <td className="px-3 py-2">
                      <Link href={`/app/vendors/${d.vendorId}?tab=statement`} className="font-medium text-primary hover:underline">
                        {vendors.get(d.vendorId)?.name ?? "Supplier"}
                      </Link>
                      {vendors.get(d.vendorId)?.phone ? <span className="tabular block text-xs text-muted-foreground">{vendors.get(d.vendorId)?.phone}</span> : null}
                    </td>
                    <td className="tabular px-3 py-2 text-right">{d.billCount}</td>
                    <td className="tabular px-3 py-2 text-right text-red-700">{d.overduePaise > 0 ? formatINR(d.overduePaise) : ""}</td>
                    <td className="tabular px-3 py-2 text-right font-medium">{formatINR(d.duePaise)}</td>
                    <td className="px-3 py-2">{when(d)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}
