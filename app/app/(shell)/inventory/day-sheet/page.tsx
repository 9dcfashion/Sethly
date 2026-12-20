import { CalendarDays, Store } from "lucide-react";
import { OutletFilter } from "@/components/inventory/outlet-filter";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterDate } from "@/components/shared/list-controls";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { addDays, formatDate, istDateString } from "@/lib/dates";
import { param, type SearchParams } from "@/lib/list";
import { formatQty, type Decimal } from "@/lib/money";
import { unitShort } from "@/lib/recipes/units";
import { buildDaySheet, type DayMovement } from "@/lib/stock-count/day-sheet";
import { cn } from "@/lib/utils";

export const metadata = { title: "Day sheet" };

const FRESH_TYPES = ["production", "wastage", "staff_meal"];

function Cell({ value, tone }: { value: Decimal; tone?: "red" | "green" }) {
  return (
    <td className={cn("tabular px-3 py-2 text-right", value.isZero() ? "text-muted-foreground" : tone === "red" ? "text-red-700" : tone === "green" ? "text-emerald-700" : "")}>
      {value.isZero() ? "–" : formatQty(value.toString())}
    </td>
  );
}

export default async function DaySheetPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("inventory.view");
  const sp = await searchParams;
  const outlet = ctx.outlets.find((o) => o.id === param(sp, "outlet")) ?? ctx.outlet;
  if (!outlet) {
    return (
      <>
        <PageHeader title="Day sheet" backHref="/app/inventory" />
        <EmptyState icon={Store} title="No outlet available" description="You need access to an outlet to see its day sheet." />
      </>
    );
  }
  const today = istDateString();
  const dateParam = param(sp, "date");
  const day = /^\d{4}-\d{2}-\d{2}$/.test(dateParam) && dateParam <= today ? dateParam : today;
  const from = `${day}T00:00:00+05:30`;
  const to = `${addDays(day, 1)}T00:00:00+05:30`;

  // Fresh items: anything made, wasted or eaten by staff that day.
  const { data: freshRows } = await ctx.supabase
    .from("stock_movements")
    .select("product_id")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outlet.id)
    .in("movement_type", FRESH_TYPES)
    .gte("created_at", from)
    .lt("created_at", to)
    .limit(2000);
  // Plus what another outlet made that day and sent here (Counter B gets croissants from the bakery, D29).
  const { data: madeElsewhere } = await ctx.supabase
    .from("stock_movements")
    .select("product_id")
    .eq("business_id", ctx.business.id)
    .neq("outlet_id", outlet.id)
    .eq("movement_type", "production")
    .gte("created_at", from)
    .lt("created_at", to)
    .limit(2000);
  const elsewhereIds = [...new Set(((madeElsewhere ?? []) as { product_id: string }[]).map((r) => r.product_id))].slice(0, 300);
  const { data: receivedRows } = elsewhereIds.length
    ? await ctx.supabase
        .from("stock_movements")
        .select("product_id")
        .eq("business_id", ctx.business.id)
        .eq("outlet_id", outlet.id)
        .eq("movement_type", "transfer_in")
        .in("product_id", elsewhereIds)
        .gte("created_at", from)
        .lt("created_at", to)
        .limit(2000)
    : { data: [] };
  const productIds = [
    ...new Set([...((freshRows ?? []) as { product_id: string }[]), ...((receivedRows ?? []) as { product_id: string }[])].map((r) => r.product_id)),
  ].slice(0, 300);

  let rows: ReturnType<typeof buildDaySheet> = [];
  const products = new Map<string, { name: string; unit_code: string }>();
  if (productIds.length > 0) {
    const [dayRes, afterRes, levelRes, productRes] = await Promise.all([
      ctx.supabase
        .from("stock_movements")
        .select("product_id, movement_type, quantity_delta, reason, source_table")
        .eq("business_id", ctx.business.id)
        .eq("outlet_id", outlet.id)
        .in("product_id", productIds)
        .gte("created_at", from)
        .lt("created_at", to)
        .limit(20000),
      ctx.supabase
        .from("stock_movements")
        .select("product_id, movement_type, quantity_delta")
        .eq("business_id", ctx.business.id)
        .eq("outlet_id", outlet.id)
        .in("product_id", productIds)
        .gte("created_at", to)
        .limit(50000),
      ctx.supabase.from("stock_levels").select("product_id, quantity").eq("outlet_id", outlet.id).in("product_id", productIds),
      ctx.supabase.from("products").select("id, name, unit_code").in("id", productIds),
    ]);
    for (const p of (productRes.data ?? []) as { id: string; name: string; unit_code: string }[]) products.set(p.id, p);
    rows = buildDaySheet({
      productIds: [...productIds].sort((a, b) => (products.get(a)?.name ?? "").localeCompare(products.get(b)?.name ?? "")),
      day: (dayRes.data ?? []) as DayMovement[],
      after: (afterRes.data ?? []) as DayMovement[],
      closingNow: new Map(((levelRes.data ?? []) as { product_id: string; quantity: number }[]).map((l) => [l.product_id, l.quantity])),
    });
  }

  return (
    <>
      <PageHeader
        title="Day sheet"
        description={`Fresh items at ${outlet.name} on ${formatDate(day)}: made, sold, wasted, staff meals and what is left. It always adds up.`}
        backHref="/app/inventory/production"
        actions={<OutletFilter outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))} value={outlet.id} />}
      />
      <div className="mb-4">
        <FilterDate param="date" label="Day" />
      </div>
      {rows.length === 0 ? (
        <EmptyState icon={CalendarDays} title="Nothing made that day" description="Enter what was made under Made today, and close the day with a stock count." />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full min-w-[900px] text-sm">
            <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Item</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Opening</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Made</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Bought</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Sold</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Wasted</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Staff</th>
                <th scope="col" className="px-3 py-2 text-right font-medium" title="Sent to or received from your other outlets">Sent / in</th>
                <th scope="col" className="px-3 py-2 text-right font-medium" title="Used to make something else">Used to make</th>
                <th scope="col" className="px-3 py-2 text-right font-medium" title="Missing at the stock count">Short at count</th>
                <th scope="col" className="px-3 py-2 text-right font-medium" title="Returns, count surplus and anything else">Other</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Closing</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((r) => (
                <tr key={r.productId}>
                  <td className="px-3 py-2 font-medium">
                    {products.get(r.productId)?.name ?? "Item"}
                    <span className="ml-1 text-xs font-normal text-muted-foreground">{unitShort(products.get(r.productId)?.unit_code)}</span>
                  </td>
                  <Cell value={r.opening} />
                  <Cell value={r.made} tone="green" />
                  <Cell value={r.bought} />
                  <Cell value={r.sold} />
                  <Cell value={r.wasted} tone="red" />
                  <Cell value={r.staff} tone="red" />
                  <Cell value={r.moved} />
                  <Cell value={r.used} />
                  <Cell value={r.short} tone="red" />
                  <Cell value={r.rest} />
                  <td className="tabular px-3 py-2 text-right font-semibold">{formatQty(r.closing.toString())}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
