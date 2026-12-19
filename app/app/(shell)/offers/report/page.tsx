import { Tag } from "lucide-react";
import { RangeFilters } from "@/components/dashboard/range-filters";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import type { SearchParams } from "@/lib/list";
import { formatINR } from "@/lib/money";
import { parseFilters } from "@/lib/reports/filters";

export const metadata = { title: "Offer report" };

interface Row {
  offer_id: string | null;
  offer_name: string;
  discount_paise: number | string;
  funded_by: "shop" | "supplier";
  vendor_id: string | null;
  invoice_id: string;
  sales_invoices: { invoice_date: string; status: string; outlet_id: string } | null;
}

const PAGE = 1000;

/**
 * What offers gave away in a period: per offer the bills it was on and the
 * discount, and what to claim from suppliers for supplier-paid offers.
 */
export default async function OfferReportPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage(["reports.view", "products.manage"]);
  const sp = await searchParams;
  const filters = parseFilters(sp, ctx.outlets.map((o) => o.id), "30d");

  const rows: Row[] = [];
  for (let page = 0; page < 50; page++) {
    let query = ctx.supabase
      .from("sales_invoice_offers")
      .select("offer_id, offer_name, discount_paise, funded_by, vendor_id, invoice_id, sales_invoices!inner(invoice_date, status, outlet_id)")
      .eq("business_id", ctx.business.id)
      .eq("sales_invoices.status", "posted")
      .gte("sales_invoices.invoice_date", filters.from)
      .lte("sales_invoices.invoice_date", filters.to);
    if (filters.outletId) query = query.eq("sales_invoices.outlet_id", filters.outletId);
    const { data, error } = await query.order("id", { ascending: true }).range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(`Could not load the offer report: ${error.message}`);
    const batch = (data ?? []) as unknown as Row[];
    rows.push(...batch);
    if (batch.length < PAGE) break;
  }

  const vendorIds = [...new Set(rows.map((r) => r.vendor_id).filter((v): v is string => !!v))];
  const { data: vendorRows } = vendorIds.length
    ? await ctx.supabase.from("vendors").select("id, name").eq("business_id", ctx.business.id).in("id", vendorIds)
    : { data: [] };
  const vendorName = new Map(((vendorRows ?? []) as Array<{ id: string; name: string }>).map((v) => [v.id, v.name]));

  // Per offer: bills, discount; per supplier: what to claim.
  const byOffer = new Map<string, { name: string; bills: Set<string>; paise: number; supplier: boolean }>();
  const bySupplier = new Map<string, { name: string; bills: Set<string>; paise: number; offers: Set<string> }>();
  let total = 0;
  for (const r of rows) {
    const paise = Number(r.discount_paise);
    total += paise;
    const key = r.offer_id ?? `name:${r.offer_name}`;
    const o = byOffer.get(key) ?? { name: r.offer_name, bills: new Set<string>(), paise: 0, supplier: r.funded_by === "supplier" };
    o.bills.add(r.invoice_id);
    o.paise += paise;
    byOffer.set(key, o);
    if (r.funded_by === "supplier") {
      const vk = r.vendor_id ?? "none";
      const s = bySupplier.get(vk) ?? {
        name: r.vendor_id ? (vendorName.get(r.vendor_id) ?? "Supplier") : "Supplier not set",
        bills: new Set<string>(),
        paise: 0,
        offers: new Set<string>(),
      };
      s.bills.add(r.invoice_id);
      s.paise += paise;
      s.offers.add(r.offer_name);
      bySupplier.set(vk, s);
    }
  }
  const offers = [...byOffer.values()].sort((a, b) => b.paise - a.paise);
  const suppliers = [...bySupplier.values()].sort((a, b) => b.paise - a.paise);

  return (
    <>
      <PageHeader
        title="Offer report"
        backHref="/app/offers"
        description={`What offers gave from ${formatDate(filters.from)} to ${formatDate(filters.to)}. Cancelled bills are left out.`}
      />
      <RangeFilters outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))} preset={filters.preset} from={filters.from} to={filters.to} />

      {offers.length === 0 ? (
        <EmptyState icon={Tag} title="No offers given in these dates" description="Offers show here once they are given on a bill." />
      ) : (
        <div className="grid gap-6">
          <section aria-label="By offer" className="rounded-xl border bg-card">
            <div className="flex items-baseline justify-between gap-3 border-b px-4 py-3">
              <h2 className="text-sm font-semibold">By offer</h2>
              <p className="tabular text-sm">
                Total given <span className="font-semibold">{formatINR(total)}</span>
              </p>
            </div>
            <ul className="divide-y">
              {offers.map((o) => (
                <li key={o.name + o.paise} className="flex items-center gap-3 px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{o.name}</p>
                    <p className="text-xs text-muted-foreground">
                      On {o.bills.size} {o.bills.size === 1 ? "bill" : "bills"}
                    </p>
                  </div>
                  {o.supplier ? <StatusBadge tone="indigo" label="Paid by supplier" /> : null}
                  <p className="tabular w-28 shrink-0 text-right font-semibold">{formatINR(o.paise)}</p>
                </li>
              ))}
            </ul>
          </section>

          {suppliers.length > 0 ? (
            <section aria-label="To claim from suppliers" className="rounded-xl border bg-card">
              <div className="border-b px-4 py-3">
                <h2 className="text-sm font-semibold">To claim from suppliers</h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Discounts on offers the supplier pays for. GST on the bills was charged on the lower price, as the law allows.
                </p>
              </div>
              <ul className="divide-y">
                {suppliers.map((s) => (
                  <li key={s.name} className="flex items-center gap-3 px-4 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{s.name}</p>
                      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {[...s.offers].join(", ")} · {s.bills.size} {s.bills.size === 1 ? "bill" : "bills"}
                      </p>
                    </div>
                    <p className="tabular w-28 shrink-0 text-right font-semibold">{formatINR(s.paise)}</p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      )}
    </>
  );
}
