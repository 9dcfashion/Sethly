import Link from "next/link";
import { CalendarClock, Store, Undo2 } from "lucide-react";
import { WriteOffDialog } from "@/components/batches/write-off-dialog";
import { BatchPriceDialog } from "@/components/batches/batch-price-dialog";
import { OutletFilter } from "@/components/inventory/outlet-filter";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterSelect } from "@/components/shared/list-controls";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { expiryLabel, expiryState, mixedMrpProducts, sellFirst, type BatchLeft } from "@/lib/batches/expiry";
import { formatDate, istDateString } from "@/lib/dates";
import { param, type SearchParams } from "@/lib/list";
import { Decimal, formatINR, formatQty } from "@/lib/money";
import { unitShort } from "@/lib/recipes/units";
import { cn } from "@/lib/utils";

export const metadata = { title: "Expiry" };

const WINDOWS = [
  { value: "", label: "Expired or within 30 days" },
  { value: "7", label: "Expired or within 7 days" },
  { value: "90", label: "Expired or within 90 days" },
  { value: "all", label: "Every batch in stock" },
];

type BatchRow = BatchLeft & { purchase_bill_id: string | null; purchase_bill_item_id: string | null };

export default async function ExpiryPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("inventory.view");
  const sp = await searchParams;
  const outlet = ctx.outlets.find((o) => o.id === param(sp, "outlet")) ?? ctx.outlet;
  if (!outlet) {
    return (
      <>
        <PageHeader title="Expiry" backHref="/app/inventory" />
        <EmptyState icon={Store} title="No outlet available" description="You need access to an outlet to see its batches." />
      </>
    );
  }
  const windowParam = param(sp, "window");
  const all = windowParam === "all";
  const windowDays = windowParam === "7" ? 7 : windowParam === "90" ? 90 : 30;
  const today = istDateString();

  const { data, error } = await ctx.supabase.rpc("batch_stock", { p_business_id: ctx.business.id, p_outlet_id: outlet.id });
  const batches = ((data ?? []) as Array<Record<string, unknown>>).map(
    (r): BatchRow => ({
      batch_id: String(r.batch_id),
      product_id: String(r.product_id),
      batch_no: (r.batch_no as string | null) ?? null,
      expiry_date: (r.expiry_date as string | null) ?? null,
      mrp_paise: r.mrp_paise === null || r.mrp_paise === undefined ? null : Number(r.mrp_paise),
      received_on: String(r.received_on),
      remaining_qty: String(r.remaining_qty),
      purchase_bill_id: (r.purchase_bill_id as string | null) ?? null,
      purchase_bill_item_id: (r.purchase_bill_item_id as string | null) ?? null,
    }),
  );
  const inStock = batches.filter((b) => Number(b.remaining_qty) > 0);
  const shown = (all ? inStock : inStock.filter((b) => ["expired", "soon"].includes(expiryState(b.expiry_date, today, windowDays)))).sort(
    (a, b) => (a.expiry_date ?? "9999").localeCompare(b.expiry_date ?? "9999") || a.received_on.localeCompare(b.received_on),
  );
  const first = sellFirst(inStock, today);
  const mixed = mixedMrpProducts(inStock);

  const productIds = [...new Set(shown.map((b) => b.product_id))];
  const showCost = ctx.can("products.view_cost");
  const [productRows, costRows] = await Promise.all([
    productIds.length ? ctx.supabase.from("products").select("id, name, unit_code").in("id", productIds) : Promise.resolve({ data: [] }),
    showCost && productIds.length ? ctx.supabase.from("product_costs").select("product_id, purchase_price_paise").in("product_id", productIds) : Promise.resolve({ data: [] }),
  ]);
  const products = new Map(((productRows.data ?? []) as { id: string; name: string; unit_code: string }[]).map((p) => [p.id, p]));
  const costs = new Map(((costRows.data ?? []) as { product_id: string; purchase_price_paise: number }[]).map((c) => [c.product_id, Number(c.purchase_price_paise)]));
  const expiredValue = shown
    .filter((b) => expiryState(b.expiry_date, today, windowDays) === "expired")
    .reduce((s, b) => s + (costs.has(b.product_id) ? new Decimal(b.remaining_qty).times(costs.get(b.product_id)!).round().toNumber() : 0), 0);
  const canAdjust = ctx.can("inventory.adjust");
  const canReturn = ctx.can("purchases.post");
  // Revised MRP per batch after a GST cut (D09).
  const canPrice = ctx.can("products.manage");
  const { data: priceRows } = shown.length
    ? await ctx.supabase.from("stock_batch_prices").select("batch_id, sale_mrp_paise").in("batch_id", shown.map((b) => b.batch_id))
    : { data: [] };
  const revised = new Map(((priceRows ?? []) as { batch_id: string; sale_mrp_paise: number }[]).map((r) => [r.batch_id, Number(r.sale_mrp_paise)]));

  return (
    <>
      <PageHeader
        title="Expiry"
        description="Batches on the shelf by expiry date. Sell the marked batch first; return or write off what is past its date."
        backHref="/app/inventory"
        actions={<OutletFilter outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))} value={outlet.id} />}
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <FilterSelect param="window" label="Show" options={WINDOWS} />
        {showCost && expiredValue > 0 ? (
          <p className="text-sm text-red-700">Expired stock worth {formatINR(expiredValue)} at cost</p>
        ) : null}
      </div>
      {error ? (
        <EmptyState icon={CalendarClock} title="Could not load the batches" description="Please refresh the page to try again." />
      ) : shown.length === 0 ? (
        <EmptyState
          icon={CalendarClock}
          title={all ? "No batches in stock" : "Nothing expiring soon"}
          description="Batches come from purchase bills: type the batch number and expiry on the line when you enter the bill."
        />
      ) : (
        <ul className="grid gap-2">
          {shown.map((b) => {
            const p = products.get(b.product_id);
            const state = expiryState(b.expiry_date, today, windowDays);
            const unit = unitShort(p?.unit_code);
            const cost = costs.get(b.product_id);
            return (
              <li key={b.batch_id} className={cn("flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border bg-card px-3 py-2.5", state === "expired" && "border-red-200 bg-red-50/40")}>
                <div className="min-w-0 flex-1 basis-56">
                  <p className="flex flex-wrap items-center gap-2 font-medium">
                    <Link href={`/app/inventory/${b.product_id}?outlet=${outlet.id}`} className="hover:underline">
                      {p?.name ?? "Item"}
                    </Link>
                    {first.get(b.product_id) === b.batch_id ? <StatusBadge label="Sell first" tone="blue" /> : null}
                    {mixed.has(b.product_id) ? <StatusBadge label="Two MRPs on the shelf" tone="amber" /> : null}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    Batch {b.batch_no ?? "–"}
                    {b.mrp_paise !== null ? ` · MRP ${formatINR(b.mrp_paise)}` : ""}
                    {revised.has(b.batch_id) ? ` · sold at ${formatINR(revised.get(b.batch_id)!)}` : ""}
                    {` · bought ${formatDate(b.received_on)}`}
                  </p>
                </div>
                <div className="text-sm">
                  {b.expiry_date ? (
                    <>
                      <span className="tabular block">{formatDate(b.expiry_date)}</span>
                      <span className={cn("block text-xs", state === "expired" ? "font-medium text-red-700" : state === "soon" ? "text-amber-700" : "text-muted-foreground")}>
                        {expiryLabel(b.expiry_date, today)}
                      </span>
                    </>
                  ) : (
                    <span className="text-muted-foreground">No expiry</span>
                  )}
                </div>
                <div className="tabular text-right text-sm">
                  <span className="block font-medium">
                    ~{formatQty(b.remaining_qty)} {unit}
                  </span>
                  {showCost && cost !== undefined ? <span className="block text-xs text-muted-foreground">{formatINR(new Decimal(b.remaining_qty).times(cost).round().toNumber())}</span> : null}
                </div>
                <div className="flex gap-1.5">
                  {canPrice && b.mrp_paise !== null && state !== "expired" ? (
                    <BatchPriceDialog batchId={b.batch_id} batchNo={b.batch_no} mrpPaise={b.mrp_paise} salePaise={revised.get(b.batch_id) ?? null} />
                  ) : null}
                  {canReturn && b.purchase_bill_id && b.purchase_bill_item_id ? (
                    <Button variant="outline" size="sm" asChild>
                      <Link href={`/app/purchases/${b.purchase_bill_id}/return?item=${b.purchase_bill_item_id}`}>
                        <Undo2 aria-hidden /> Return
                      </Link>
                    </Button>
                  ) : null}
                  {canAdjust && state === "expired" ? (
                    <WriteOffDialog outletId={outlet.id} productId={b.product_id} productName={p?.name ?? "Item"} batchNo={b.batch_no} batchId={b.batch_id} left={b.remaining_qty} unit={unit} />
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-4 text-xs text-muted-foreground">
        &quot;~&quot; How much is left of each batch is worked out from the stock, assuming the oldest batch sells first.
      </p>
    </>
  );
}
