import Link from "next/link";
import { CakeSlice, CalendarPlus, ClipboardList, Plus } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { Pagination } from "@/components/shared/list-controls";
import { MobileList, MobileListItem } from "@/components/shared/mobile-list";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { navModeOf, takesOrders } from "@/components/app/nav";
import { requirePage } from "@/lib/auth/context";
import { dueLabel, isOverdue, itemsSummary, statusLabel } from "@/lib/advances/format";
import { ADVANCE_VIEWS, loadAdvanceCounts, loadAdvanceList, type AdvanceView } from "@/lib/advances/queries";
import type { AdvanceListRow } from "@/lib/advances/types";
import { PAGE_SIZE, pageParam, param, type SearchParams } from "@/lib/list";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";

export const metadata = { title: "Pre-orders" };

function what(r: AdvanceListRow): string {
  if (r.kind === "booking") {
    const parts = [r.party_size ? `${r.party_size} guests` : null, r.tables.length ? r.tables.join(", ") : null].filter(Boolean);
    return parts.join(" · ") || "Table booking";
  }
  return itemsSummary(r.items) || "Custom order";
}

function balanceOf(r: AdvanceListRow): number {
  return Math.max(r.estimate_paise - r.money.availablePaise - r.money.usedPaise, 0);
}

/** Pre-orders and table bookings of the active outlet: today first, then what is coming up. */
export default async function PreordersPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage(["sales.create", "sales.view_all", "orders.take", "kitchen.use", "reports.view"]);
  const sp = await searchParams;
  const page = pageParam(sp);
  const viewParam = param(sp, "view");
  const view: AdvanceView = ADVANCE_VIEWS.some((v) => v.value === viewParam) ? (viewParam as AdvanceView) : "today";
  const outletId = ctx.outlet?.id ?? null;
  const mode = navModeOf(ctx.business.business_type, ctx.outlet?.kind);
  const restaurant = takesOrders(mode);
  const canTake = ctx.can("sales.create");
  const canBook = restaurant && ctx.can(["sales.create", "orders.take"]);

  const [{ rows, total }, counts] = await Promise.all([
    loadAdvanceList(ctx, { view, outletId, page, pageSize: PAGE_SIZE }),
    loadAdvanceCounts(ctx, outletId),
  ]);
  const views = ADVANCE_VIEWS.filter((v) => v.value !== "bookings" || restaurant);

  const actions = (
    <>
      {canTake ? (
        <Button asChild variant="brand">
          <Link href="/app/preorders/new">
            <Plus aria-hidden /> New order
          </Link>
        </Button>
      ) : null}
      {canBook ? (
        <Button asChild variant="outline">
          <Link href="/app/preorders/new?kind=booking">
            <CalendarPlus aria-hidden /> Book a table
          </Link>
        </Button>
      ) : null}
      <Button asChild variant="outline">
        <Link href="/app/preorders/production">
          <ClipboardList aria-hidden /> Production list
        </Link>
      </Button>
    </>
  );

  return (
    <>
      <PageHeader
        title="Pre-orders"
        description={restaurant ? "Custom orders and table bookings, with their advances." : "Custom orders with an advance: cakes, hampers, bulk orders."}
        actions={actions}
      />

      <nav aria-label="Show" className="-mx-4 mb-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
        <div className="flex gap-2">
          {views.map((v) => {
            const count = counts[v.value];
            const active = v.value === view;
            return (
              <Link
                key={v.value}
                href={v.value === "today" ? "/app/preorders" : `/app/preorders?view=${v.value}`}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "inline-flex h-10 shrink-0 items-center gap-1.5 rounded-full border px-4 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                  active ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted",
                )}
              >
                {v.label}
                {count ? <span className={cn("tabular rounded-full px-1.5 text-xs", active ? "bg-white/20" : "bg-muted")}>{count}</span> : null}
              </Link>
            );
          })}
        </div>
      </nav>

      {rows.length === 0 ? (
        <EmptyState
          icon={CakeSlice}
          title={view === "today" ? "Nothing due today" : view === "upcoming" ? "Nothing coming up" : "Nothing here"}
          description={
            view === "today" || view === "upcoming"
              ? "Take a custom order (a birthday cake, a hamper, a bulk order) with an advance. It shows here and on the production list."
              : "Orders show here once they are billed or cancelled."
          }
          action={canTake ? (
            <Button asChild variant="brand">
              <Link href="/app/preorders/new">
                <Plus aria-hidden /> New order
              </Link>
            </Button>
          ) : undefined}
        />
      ) : (
        <>
          <MobileList label="Pre-orders">
            {rows.map((r) => {
              const s = statusLabel(r.status, r.kind, r.fulfilment);
              const late = isOverdue(r.due_at, r.status);
              return (
                <MobileListItem
                  key={r.id}
                  href={`/app/preorders/${r.id}`}
                  title={`#${r.order_no} · ${r.customer_name}`}
                  subtitle={what(r)}
                  value={<span className={cn("text-sm", late && "text-red-700")}>{dueLabel(r.due_at)}</span>}
                  valueHint={r.money.availablePaise > 0 ? `Advance ${formatINR(r.money.availablePaise)}` : undefined}
                  badges={
                    <>
                      <StatusBadge label={s.label} tone={s.tone} />
                      {late ? <StatusBadge label="Late" tone="red" /> : null}
                      {r.kind === "booking" ? <StatusBadge label="Table" tone="gray" /> : null}
                    </>
                  }
                />
              );
            })}
          </MobileList>

          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <table className="w-full min-w-[760px] text-sm">
              <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 font-medium">No.</th>
                  <th scope="col" className="px-3 py-2 font-medium">When</th>
                  <th scope="col" className="px-3 py-2 font-medium">Customer</th>
                  <th scope="col" className="px-3 py-2 font-medium">What</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Total</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Advance</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Balance</th>
                  <th scope="col" className="px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r) => {
                  const s = statusLabel(r.status, r.kind, r.fulfilment);
                  const late = isOverdue(r.due_at, r.status);
                  const open = r.status !== "delivered" && r.status !== "cancelled";
                  return (
                    <tr key={r.id} className="hover:bg-muted/40">
                      <td className="tabular px-3 py-2.5 font-medium">
                        <Link href={`/app/preorders/${r.id}`} className="hover:underline">
                          #{r.order_no}
                        </Link>
                      </td>
                      <td className={cn("px-3 py-2.5 whitespace-nowrap", late && "font-semibold text-red-700")}>{dueLabel(r.due_at)}</td>
                      <td className="max-w-48 px-3 py-2.5">
                        <Link href={`/app/preorders/${r.id}`} className="block truncate font-medium hover:underline">
                          {r.customer_name}
                        </Link>
                      </td>
                      <td className="max-w-72 truncate px-3 py-2.5">{what(r)}</td>
                      <td className="tabular px-3 py-2.5 text-right">{r.estimate_paise > 0 ? formatINR(r.estimate_paise) : "–"}</td>
                      <td className="tabular px-3 py-2.5 text-right">{r.money.receivedPaise > 0 ? formatINR(r.money.receivedPaise - r.money.refundedPaise) : "–"}</td>
                      <td className="tabular px-3 py-2.5 text-right font-semibold">{open && r.estimate_paise > 0 ? formatINR(balanceOf(r)) : "–"}</td>
                      <td className="px-3 py-2.5">
                        <span className="flex flex-wrap gap-1">
                          <StatusBadge label={s.label} tone={s.tone} />
                          {late ? <StatusBadge label="Late" tone="red" /> : null}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} />
        </>
      )}
    </>
  );
}
