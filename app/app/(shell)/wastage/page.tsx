import Link from "next/link";
import { ChefHat, Trash2 } from "lucide-react";
import { DishWastageList } from "@/components/cafe/dish-wastage-list";
import { WastageDialog } from "@/components/recipes/wastage-dialog";
import { StaffMealDialog } from "@/components/stock-count/staff-meal-dialog";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterSelect, Pagination } from "@/components/shared/list-controls";
import { MobileList, MobileListItem } from "@/components/shared/mobile-list";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDateTime, resolveDateRange, type DateRangePreset } from "@/lib/dates";
import { PAGE_SIZE, pageParam, param, type SearchParams } from "@/lib/list";
import { formatINR, formatQty } from "@/lib/money";
import { loadWastage, loadWastageItems } from "@/lib/recipes/queries";
import { unitShort } from "@/lib/recipes/units";
import { wastageReasonLabel } from "@/lib/recipes/wastage";

export const metadata = { title: "Wastage" };

const RANGE_OPTIONS = [
  { value: "", label: "Last 7 days" },
  { value: "today", label: "Today" },
  { value: "30d", label: "Last 30 days" },
];

export default async function WastagePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("inventory.view");
  const sp = await searchParams;
  const page = pageParam(sp);
  const rangeParam = param(sp, "range");
  const preset: DateRangePreset = rangeParam === "today" || rangeParam === "30d" ? rangeParam : "7d";
  const { from, to } = resolveDateRange(preset);
  const outletParam = param(sp, "outlet");
  const outletId = ctx.outlets.some((o) => o.id === outletParam) ? outletParam : null;
  const hasFilters = !!(rangeParam || outletId);

  const showCost = ctx.can("products.view_cost");
  // Picking the item reads products (products.view); the stock change needs inventory.adjust.
  const canLog = ctx.can("inventory.adjust") && ctx.can("products.view") && ctx.outlets.length > 0;
  const [{ rows, total, totalValuePaise }, items] = await Promise.all([
    loadWastage(ctx, { outletId, from, to, page, showCost }),
    canLog ? loadWastageItems(ctx) : Promise.resolve([]),
  ]);
  const outletNames = new Map(ctx.outlets.map((o) => [o.id, o.name]));
  const manyOutlets = ctx.outlets.length > 1;
  const defaultOutletId = ctx.outlet && outletNames.has(ctx.outlet.id) ? ctx.outlet.id : (ctx.outlets[0]?.id ?? "");

  const logButton = canLog ? (
    <WastageDialog outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))} defaultOutletId={outletId ?? defaultOutletId} items={items} />
  ) : null;

  const period = preset === "today" ? "today" : preset === "30d" ? "in the last 30 days" : "in the last 7 days";

  return (
    <>
      <PageHeader
        title="Wastage"
        description="Stock thrown away: expired, spilled, burnt or made too much. Logging it keeps stock and food cost honest."
        actions={
          <>
            {ctx.can("reports.view") ? (
              <Button variant="outline" asChild>
                <Link href="/app/inventory/write-offs">GST credit on write-offs</Link>
              </Button>
            ) : null}
            {ctx.can("reports.view") && showCost ? (
              <Button variant="outline" asChild>
                <Link href="/app/menu/food-cost">
                  <ChefHat aria-hidden /> Food cost
                </Link>
              </Button>
            ) : null}
            {canLog ? (
              <StaffMealDialog outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))} defaultOutletId={outletId ?? defaultOutletId} items={items} />
            ) : null}
            {logButton}
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <FilterSelect param="range" label="Period" options={RANGE_OPTIONS} />
        {manyOutlets ? (
          <FilterSelect
            param="outlet"
            label="Outlet"
            options={[{ value: "", label: "All outlets" }, ...ctx.outlets.map((o) => ({ value: o.id, label: o.name }))]}
          />
        ) : null}
      </div>

      {total > 0 ? (
        <p className="mb-3 text-sm text-muted-foreground">
          {total === 1 ? "1 entry" : `${total} entries`} {period}
          {totalValuePaise !== null ? (
            <>
              {" · "}
              <span className="tabular font-semibold text-foreground">{formatINR(totalValuePaise)}</span> at purchase price
            </>
          ) : null}
        </p>
      ) : null}

      {rows.length === 0 ? (
        <EmptyState
          icon={Trash2}
          title={hasFilters ? "No wastage in this period" : "No wastage logged this week"}
          description={
            canLog
              ? "When milk spills or food is thrown away, log it here so your stock stays right."
              : "Wastage logged by the team shows up here."
          }
          action={logButton ?? undefined}
        />
      ) : (
        <>
          <MobileList label="Wastage">
            {rows.map((w) => (
              <MobileListItem
                key={w.id}
                title={w.product_name}
                subtitle={[formatDateTime(w.created_at), manyOutlets ? outletNames.get(w.outlet_id) : null, w.by].filter(Boolean).join(" · ")}
                value={`${formatQty(w.quantity)} ${unitShort(w.unit_code)}`}
                valueHint={w.value_paise !== null ? formatINR(w.value_paise) : undefined}
                badges={
                  <>
                    <StatusBadge tone="amber" label={wastageReasonLabel(w.reason) || "Wastage"} />
                    {w.note ? <span className="truncate text-xs text-muted-foreground">{w.note}</span> : null}
                  </>
                }
              />
            ))}
          </MobileList>

          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <table className="w-full min-w-[720px] text-sm">
              <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 font-medium">When</th>
                  <th scope="col" className="px-3 py-2 font-medium">Item</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Quantity</th>
                  {showCost ? <th scope="col" className="px-3 py-2 text-right font-medium">Value</th> : null}
                  <th scope="col" className="px-3 py-2 font-medium">Why</th>
                  {manyOutlets ? <th scope="col" className="px-3 py-2 font-medium">Outlet</th> : null}
                  <th scope="col" className="px-3 py-2 font-medium">By</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((w) => (
                  <tr key={w.id} className="hover:bg-muted/40">
                    <td className="tabular px-3 py-2.5 whitespace-nowrap">{formatDateTime(w.created_at)}</td>
                    <td className="max-w-64 px-3 py-2.5 font-medium">
                      {ctx.can("inventory.view") ? (
                        <Link href={`/app/inventory/${w.product_id}`} className="hover:underline">
                          {w.product_name}
                        </Link>
                      ) : (
                        w.product_name
                      )}
                    </td>
                    <td className="tabular px-3 py-2.5 text-right whitespace-nowrap">
                      {formatQty(w.quantity)} {unitShort(w.unit_code)}
                    </td>
                    {showCost ? (
                      <td className="tabular px-3 py-2.5 text-right">{w.value_paise !== null ? formatINR(w.value_paise) : "—"}</td>
                    ) : null}
                    <td className="max-w-72 px-3 py-2.5">
                      <StatusBadge tone="amber" label={wastageReasonLabel(w.reason) || "Wastage"} />
                      {w.note ? <span className="mt-0.5 block truncate text-xs text-muted-foreground">{w.note}</span> : null}
                    </td>
                    {manyOutlets ? <td className="px-3 py-2.5">{outletNames.get(w.outlet_id) ?? ""}</td> : null}
                    <td className="px-3 py-2.5">{w.by ?? <span className="text-muted-foreground">System</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} />
        </>
      )}
      {/* Café: dishes cancelled after the kitchen made them (their ingredients are in the list above). */}
      <DishWastageList ctx={ctx} outletId={outletId} from={from} to={to} showCost={showCost} />
    </>
  );
}
