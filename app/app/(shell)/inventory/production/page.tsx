import Link from "next/link";
import { CalendarDays, ClipboardCheck, Store } from "lucide-react";
import { OutletFilter } from "@/components/inventory/outlet-filter";
import { CancelProductionDialog } from "@/components/production/cancel-production-dialog";
import { ProductionForm } from "@/components/production/production-form";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDateTime } from "@/lib/dates";
import { param, type SearchParams } from "@/lib/list";
import { formatQty } from "@/lib/money";
import { loadProductionItems, loadTodayProduction } from "@/lib/production/queries";
import { unitShort } from "@/lib/recipes/units";

export const metadata = { title: "Made today" };

export default async function ProductionPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("inventory.adjust");
  const sp = await searchParams;
  const outlet = ctx.outlets.find((o) => o.id === param(sp, "outlet")) ?? ctx.outlet;
  if (!outlet) {
    return (
      <>
        <PageHeader title="Made today" backHref="/app/inventory" />
        <EmptyState icon={Store} title="No outlet available" description="You need access to an outlet to enter what was made there." />
      </>
    );
  }
  const [loaded, today] = await Promise.all([loadProductionItems(ctx, outlet.id), loadTodayProduction(ctx, outlet.id)]);
  // From "Needs attention" (stock below zero, D20): that item first, ready to type what was made.
  const start = param(sp, "product");
  let items = loaded;
  if (/^[0-9a-f-]{36}$/i.test(start)) {
    const found = loaded.find((i) => i.id === start);
    if (found) items = [found, ...loaded.filter((i) => i.id !== start)];
    else {
      const { data } = await ctx.supabase.from("products").select("id, name, unit_code").eq("business_id", ctx.business.id).eq("id", start).maybeSingle();
      const p = data as { id: string; name: string; unit_code: string } | null;
      if (p) items = [{ id: p.id, name: p.name, unitCode: p.unit_code, recipe: [], madeBefore: false }, ...loaded];
    }
  }

  return (
    <>
      <PageHeader
        title="Made today"
        description={`What was baked or made at ${outlet.name}. It goes into stock and the recipe's ingredients come out.`}
        backHref="/app/inventory"
        actions={
          <>
            <OutletFilter outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))} value={outlet.id} />
            <Button variant="outline" asChild>
              <Link href={`/app/inventory/count?outlet=${outlet.id}&view=made`}>
                <ClipboardCheck aria-hidden /> Night count
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link href={`/app/inventory/day-sheet?outlet=${outlet.id}`}>
                <CalendarDays aria-hidden /> Day sheet
              </Link>
            </Button>
          </>
        }
      />
      <ProductionForm key={outlet.id} outletId={outlet.id} items={items} focusId={/^[0-9a-f-]{36}$/i.test(start) ? start : null} />

      {today.length > 0 ? (
        <section className="mt-6" aria-labelledby="today-heading">
          <h2 id="today-heading" className="mb-2 text-sm font-semibold">
            Entered today
          </h2>
          <ul className="grid gap-2">
            {today.map((e) => (
              <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border bg-card px-3 py-2 text-sm">
                <Link href={`/app/inventory/production/${e.id}`} className="font-medium text-primary hover:underline">
                  #{e.entry_no}
                </Link>
                <span className="text-muted-foreground">{formatDateTime(e.created_at)}</span>
                <span className="min-w-0 flex-1 truncate">
                  {e.items.map((i) => `${formatQty(i.quantity)} ${unitShort(i.unit_code)} ${i.product_name}`).join(", ")}
                </span>
                {e.status === "cancelled" ? <StatusBadge status="cancelled" /> : <CancelProductionDialog entryId={e.id} entryNo={e.entry_no} compact />}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
