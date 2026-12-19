import Link from "next/link";
import { ClipboardCheck } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterSelect, Pagination } from "@/components/shared/list-controls";
import { MobileList, MobileListItem } from "@/components/shared/mobile-list";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDateTime } from "@/lib/dates";
import { PAGE_SIZE, pageParam, param, type SearchParams } from "@/lib/list";
import { loadCounts } from "@/lib/stock-count/queries";

export const metadata = { title: "Past stock counts" };

export default async function StockCountsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("inventory.view");
  const sp = await searchParams;
  const page = pageParam(sp);
  const outletParam = param(sp, "outlet");
  const outletId = ctx.outlets.some((o) => o.id === outletParam) ? outletParam : null;
  const { rows, total } = await loadCounts(ctx, { page, outletId });

  return (
    <>
      <PageHeader
        title="Past stock counts"
        description="Every count saved, newest first. Open one to see what changed and why."
        backHref="/app/inventory"
        actions={
          ctx.can("inventory.adjust") ? (
            <Button asChild>
              <Link href="/app/inventory/count">
                <ClipboardCheck aria-hidden /> Count stock
              </Link>
            </Button>
          ) : null
        }
      />
      {ctx.outlets.length > 1 ? (
        <div className="mb-4">
          <FilterSelect param="outlet" label="Outlet" options={[{ value: "", label: "All outlets" }, ...ctx.outlets.map((o) => ({ value: o.id, label: o.name }))]} />
        </div>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState icon={ClipboardCheck} title={page > 1 ? "No more counts" : "No counts yet"} description="Count your shelf on one screen: type what is there, save once." />
      ) : (
        <>
          <MobileList label="Stock counts">
            {rows.map((r) => (
              <MobileListItem
                key={r.id}
                href={`/app/inventory/count/${r.id}`}
                title={`Count #${r.count_no}`}
                subtitle={formatDateTime(r.created_at)}
                value={`${r.line_count} items`}
                valueHint={r.outlet_name}
              />
            ))}
          </MobileList>
          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <table className="w-full text-sm">
              <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 font-medium">Count</th>
                  <th scope="col" className="px-3 py-2 font-medium">When</th>
                  <th scope="col" className="px-3 py-2 font-medium">Outlet</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Items</th>
                  <th scope="col" className="px-3 py-2 font-medium">Note</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-muted/40">
                    <td className="px-3 py-2">
                      <Link href={`/app/inventory/count/${r.id}`} className="font-medium text-primary hover:underline">
                        #{r.count_no}
                      </Link>
                    </td>
                    <td className="tabular px-3 py-2 whitespace-nowrap">{formatDateTime(r.created_at)}</td>
                    <td className="px-3 py-2">{r.outlet_name}</td>
                    <td className="tabular px-3 py-2 text-right">{r.line_count}</td>
                    <td className="max-w-72 truncate px-3 py-2 text-muted-foreground">{r.note ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} />
        </>
      )}
    </>
  );
}
