import Link from "next/link";
import { ArrowLeftRight, Plus } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterSelect, Pagination } from "@/components/shared/list-controls";
import { MobileList, MobileListItem } from "@/components/shared/mobile-list";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { NeedTwoOutlets, OutletRoute } from "@/components/transfers/outlet-route";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDate, formatDateTime } from "@/lib/dates";
import { PAGE_SIZE, pageParam, param, type SearchParams } from "@/lib/list";
import { docTitle, itemsLabel, transferState } from "@/lib/transfers/format";
import { WaitingPanel } from "@/components/transfers/waiting-panel";
import { loadTransfers } from "@/lib/transfers/queries";
import type { TransferStatus } from "@/lib/transfers/types";

export const metadata = { title: "Transfers" };

const STATUS_OPTIONS = [
  { value: "", label: "All transfers" },
  { value: "posted", label: "Done" },
  { value: "cancelled", label: "Cancelled" },
];

export default async function TransfersPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("inventory.view");
  const sp = await searchParams;
  const page = pageParam(sp);
  const statusParam = param(sp, "status");
  const status: TransferStatus | "" = statusParam === "posted" || statusParam === "cancelled" ? statusParam : "";
  const outletParam = param(sp, "outlet");
  const outletId = ctx.outlets.some((o) => o.id === outletParam) ? outletParam : "";
  const hasFilters = !!(status || outletId);

  const canMove = ctx.can("inventory.adjust") && ctx.outlets.length >= 2;
  const { rows, total } = await loadTransfers(ctx, { page, status, outletId });

  const newButton = canMove ? (
    <Button asChild>
      <Link href="/app/transfers/new">
        <Plus aria-hidden /> New transfer
      </Link>
    </Button>
  ) : null;

  const empty =
    rows.length > 0 ? null : hasFilters ? (
      <EmptyState
        icon={ArrowLeftRight}
        title="No transfers match"
        description="Try a different outlet or status."
        action={
          <Button variant="outline" asChild>
            <Link href="/app/transfers">Show all transfers</Link>
          </Button>
        }
      />
    ) : ctx.outlets.length < 2 ? (
      <NeedTwoOutlets canManageOutlets={ctx.can("settings.manage")} />
    ) : (
      <EmptyState
        icon={ArrowLeftRight}
        title="No transfers yet"
        description="Move stock from one outlet to another, like a central kitchen sending prepared items to its cafés, or a shop sending packed goods to its café counter."
        action={newButton ?? undefined}
      />
    );

  return (
    <>
      <PageHeader title="Transfers" description="Stock moved between your outlets: delivery challans and tax invoices." actions={newButton} />
      <WaitingPanel ctx={ctx} />

      {total > 0 || hasFilters ? (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <FilterSelect param="status" label="Status" options={STATUS_OPTIONS} />
          {ctx.outlets.length > 1 ? (
            <FilterSelect
              param="outlet"
              label="Outlet"
              options={[{ value: "", label: "All outlets" }, ...ctx.outlets.map((o) => ({ value: o.id, label: o.name }))]}
            />
          ) : null}
        </div>
      ) : null}

      {empty ?? (
        <>
          <MobileList label="Transfers">
            {rows.map((t) => (
              <MobileListItem
                key={t.id}
                href={`/app/transfers/${t.id}`}
                title={<OutletRoute from={t.from_outlet_name} to={t.to_outlet_name} />}
                subtitle={t.summary || itemsLabel(t.itemCount)}
                value={<span className="text-sm">{docTitle(t.doc_kind, t.transfer_no).replace(/ transfer/, "")}</span>}
                valueHint={formatDate(t.created_at)}
                badges={
                  <>
                    <StatusBadge label={transferState(t).label} tone={transferState(t).tone} />
                    <span className="text-xs text-muted-foreground">{itemsLabel(t.itemCount)}</span>
                  </>
                }
              />
            ))}
          </MobileList>

          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <table className="w-full min-w-[720px] text-sm">
              <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 font-medium">No.</th>
                  <th scope="col" className="px-3 py-2 font-medium">From → To</th>
                  <th scope="col" className="px-3 py-2 font-medium">Items</th>
                  <th scope="col" className="px-3 py-2 font-medium">Date</th>
                  <th scope="col" className="px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((t) => (
                  <tr key={t.id} className="hover:bg-muted/40">
                    <td className="tabular px-3 py-2.5 font-medium">
                      <Link href={`/app/transfers/${t.id}`} className="hover:underline">
                        #{t.transfer_no}
                      </Link>
                    </td>
                    <td className="max-w-72 px-3 py-2.5">
                      <Link href={`/app/transfers/${t.id}`} className="block font-medium hover:underline">
                        <OutletRoute from={t.from_outlet_name} to={t.to_outlet_name} />
                      </Link>
                    </td>
                    <td className="max-w-80 px-3 py-2.5">
                      <span className="tabular font-medium">{itemsLabel(t.itemCount)}</span>
                      {t.summary ? <span className="block truncate text-xs text-muted-foreground">{t.summary}</span> : null}
                    </td>
                    <td className="tabular px-3 py-2.5 whitespace-nowrap">{formatDateTime(t.created_at)}</td>
                    <td className="px-3 py-2.5">
                      <StatusBadge label={transferState(t).label} tone={transferState(t).tone} />
                    </td>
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
