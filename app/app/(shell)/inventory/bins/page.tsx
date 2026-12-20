import { PackageX, Store } from "lucide-react";
import { OutletFilter } from "@/components/inventory/outlet-filter";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { BinRow } from "@/components/stock-count/bin-row";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { param, type SearchParams } from "@/lib/list";

export const metadata = { title: "Damaged and expired" };

/** The Damaged and Expired bins (D25): counted apart from sellable stock until thrown away, sent back or put back. */
export default async function BinsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("inventory.view");
  const sp = await searchParams;
  const outlet = ctx.outlets.find((o) => o.id === param(sp, "outlet")) ?? ctx.outlet;
  if (!outlet) {
    return (
      <>
        <PageHeader title="Damaged and expired" backHref="/app/inventory" />
        <EmptyState icon={Store} title="No outlet available" description="You need access to an outlet." />
      </>
    );
  }
  const { data } = await ctx.supabase.rpc("stock_bins", { p_outlet_id: outlet.id });
  const rows = (data ?? []) as Array<{ product_id: string; product_name: string; unit_code: string; bin: "damaged" | "expired"; quantity: number | string; since: string }>;
  const canAdjust = ctx.can("inventory.adjust");

  return (
    <>
      <PageHeader
        title="Damaged and expired"
        description={`Kept apart at ${outlet.name}: not sellable, already out of stock. Throw it away, send it back to the supplier, or put it back on the shelf.`}
        backHref="/app/inventory/count"
        actions={<OutletFilter outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))} value={outlet.id} />}
      />
      {rows.length === 0 ? (
        <EmptyState icon={PackageX} title="Nothing kept apart" description="When you count, type the damaged and expired pieces under ⋯ on the row: they come here." />
      ) : (
        <ul className="grid gap-2">
          {rows.map((r) => (
            <BinRow
              key={`${r.product_id}:${r.bin}`}
              outletId={outlet.id}
              productId={r.product_id}
              name={r.product_name}
              unit={r.unit_code}
              bin={r.bin}
              quantity={String(r.quantity)}
              since={formatDate(r.since)}
              canAdjust={canAdjust}
            />
          ))}
        </ul>
      )}
    </>
  );
}
