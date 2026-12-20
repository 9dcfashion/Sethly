import Link from "next/link";
import { History, Store } from "lucide-react";
import { OutletFilter } from "@/components/inventory/outlet-filter";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { CountGrid } from "@/components/stock-count/count-grid";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { param, type SearchParams } from "@/lib/list";
import { loadCountProducts, loadMadeToday } from "@/lib/stock-count/queries";

export const metadata = { title: "Count stock" };

export default async function CountStockPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("inventory.adjust");
  const sp = await searchParams;
  const outlet = ctx.outlets.find((o) => o.id === param(sp, "outlet")) ?? ctx.outlet;

  if (!outlet) {
    return (
      <>
        <PageHeader title="Count stock" backHref="/app/inventory" />
        <EmptyState icon={Store} title="No outlet available" description="You need access to an outlet to count its stock." />
      </>
    );
  }

  const [{ products, truncated }, madeToday, categoryRows] = await Promise.all([
    loadCountProducts(ctx, outlet.id),
    loadMadeToday(ctx, outlet.id),
    ctx.supabase.from("product_categories").select("id, name").eq("business_id", ctx.business.id).order("name"),
  ]);
  const categories = (categoryRows.data ?? []) as { id: string; name: string }[];
  // Recount above this % and the write-off that needs the owner or a manager's PIN (Settings → Stock).
  const { data: settings } = await ctx.supabase
    .from("stock_settings")
    .select("recount_percent, count_approval_paise")
    .eq("business_id", ctx.business.id)
    .maybeSingle<{ recount_percent: number | string; count_approval_paise: number | null }>();

  return (
    <>
      <PageHeader
        title="Count stock"
        description={`Type what is on the shelf at ${outlet.name}. Only the rows you type change; everything is saved at once.`}
        backHref="/app/inventory"
        actions={
          <>
            <OutletFilter outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))} value={outlet.id} />
            <Button variant="outline" asChild>
              <Link href="/app/inventory/counts">
                <History aria-hidden /> Past counts
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link href={`/app/inventory/bins${outlet.id !== ctx.outlet?.id ? `?outlet=${outlet.id}` : ""}`}>Damaged and expired</Link>
            </Button>
          </>
        }
      />
      {products.length === 0 ? (
        <EmptyState
          icon={Store}
          title="No stock items yet"
          description="Products with stock tracking turned on show here. Add a product or post a purchase bill first."
        />
      ) : (
        <CountGrid
          key={outlet.id}
          outletId={outlet.id}
          outletName={outlet.name}
          products={products}
          categories={categories}
          madeToday={madeToday}
          showCost={ctx.can("products.view_cost")}
          truncated={truncated}
          recountPercent={settings ? Number(settings.recount_percent) : 5}
          approvalPaise={settings ? (settings.count_approval_paise === null ? null : Number(settings.count_approval_paise)) : 100_00}
          isOwner={ctx.role.system_key === "owner"}
          startWithMadeToday={param(sp, "view") === "made"}
        />
      )}
    </>
  );
}
