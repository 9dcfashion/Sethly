import { Receipt } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterDate } from "@/components/shared/list-controls";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { formatDate, istDateString } from "@/lib/dates";
import { param, type SearchParams } from "@/lib/list";
import { formatINR, formatQty } from "@/lib/money";

export const metadata = { title: "Write-offs and GST credit" };

const CATEGORY: Record<string, string> = {
  shortage: "Missing at count",
  damaged: "Damaged",
  expired: "Expired",
  wasted: "Wasted",
  theft: "Theft or loss",
  staff_meal: "Staff meal",
  transit_loss: "Lost on the way",
  other_loss: "Other loss",
};

/**
 * Stock written off in a month and the GST input credit to reverse on it (D25: ₹39.80; GSTR-3B 4(B)(1)).
 * The list from stock_write_off_itc(). GSTR-3B itself takes the reversal from the month-end ITC split
 * (itc_split, which counts the same losses as written off), so each lost piece is reversed once.
 */
export default async function WriteOffsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("reports.view");
  const sp = await searchParams;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(param(sp, "date")) ? param(sp, "date") : istDateString();
  const from = `${day.slice(0, 7)}-01`;
  const next = new Date(`${from}T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  next.setUTCDate(0);
  const to = next.toISOString().slice(0, 10);
  const { data } = await ctx.supabase.rpc("stock_write_off_itc", { p_business_id: ctx.business.id, p_from: from, p_to: to });
  const rows = (data ?? []) as Array<{ day: string; product_name: string; category: string; quantity: string | number; unit_code: string; cost_paise: number; gst_rate: number | string; itc_paise: number }>;
  const showCost = ctx.can("products.view_cost");
  const cost = rows.reduce((a, r) => a + Number(r.cost_paise), 0);
  const itc = rows.reduce((a, r) => a + Number(r.itc_paise), 0);
  return (
    <>
      <PageHeader
        title="Write-offs and GST credit"
        description={`Stock lost, damaged, expired, eaten by staff or lost on the way from ${formatDate(from)} to ${formatDate(to)}, and the GST credit to reverse on it (GSTR-3B 4(B)(1)).`}
        backHref="/app/wastage"
      />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <FilterDate param="date" label="Month of" />
        {rows.length > 0 ? (
          <p className="text-sm">
            {showCost ? <>Written off at cost {formatINR(cost)} · </> : null}
            <span className="font-semibold">GST credit to reverse {formatINR(itc)}</span>
          </p>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <EmptyState icon={Receipt} title="Nothing written off this month" description="Counts, wastage, staff meals and damaged or expired stock show here." />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Date</th>
                <th className="px-3 py-2 font-medium">Item</th>
                <th className="px-3 py-2 font-medium">Why</th>
                <th className="px-3 py-2 text-right font-medium">Qty</th>
                {showCost ? <th className="px-3 py-2 text-right font-medium">At cost</th> : null}
                <th className="px-3 py-2 text-right font-medium">GST</th>
                <th className="px-3 py-2 text-right font-medium">Credit to reverse</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((r, i) => (
                <tr key={i}>
                  <td className="tabular px-3 py-2">{formatDate(r.day)}</td>
                  <td className="px-3 py-2">{r.product_name}</td>
                  <td className="px-3 py-2">{CATEGORY[r.category] ?? r.category}</td>
                  <td className="tabular px-3 py-2 text-right">
                    {formatQty(r.quantity)} {r.unit_code}
                  </td>
                  {showCost ? <td className="tabular px-3 py-2 text-right">{formatINR(Number(r.cost_paise))}</td> : null}
                  <td className="tabular px-3 py-2 text-right">{Number(r.gst_rate)}%</td>
                  <td className="tabular px-3 py-2 text-right">{formatINR(Number(r.itc_paise))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
