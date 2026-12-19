import Link from "next/link";
import type { BrandSalesRow, ChannelSalesRow } from "@/lib/channels/queries";
import { formatDate, type DateRangePreset } from "@/lib/dates";
import { formatINR, formatQty } from "@/lib/money";
import { cn } from "@/lib/utils";

const RANGES: Array<{ value: DateRangePreset; label: string }> = [
  { value: "today", label: "Today" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
];

/**
 * Sales by app (with the part on which the app pays GST, for GSTR-1 table 14
 * and GSTR-3B 3.1.1(ii)) and by brand, with food cost from recipes.
 */
export function SalesByChannel({
  preset,
  from,
  to,
  channels,
  brands,
  showCost,
}: {
  preset: DateRangePreset;
  from: string;
  to: string;
  channels: ChannelSalesRow[];
  brands: BrandSalesRow[];
  showCost: boolean;
}) {
  const operatorTotal = channels.reduce((s, c) => s + c.operator_paise, 0);
  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center gap-2">
        {RANGES.map((r) => (
          <Link
            key={r.value}
            href={`/app/channels?tab=report&range=${r.value}`}
            className={cn("inline-flex min-h-10 items-center rounded-full border px-4 text-sm font-semibold", preset === r.value ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted")}
          >
            {r.label}
          </Link>
        ))}
        <span className="text-sm text-muted-foreground">
          {formatDate(from)}
          {from !== to ? ` to ${formatDate(to)}` : ""}
        </span>
      </div>

      <section aria-labelledby="by-app">
        <h2 id="by-app" className="mb-2 text-base font-semibold">
          By app
        </h2>
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full min-w-[520px] text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Where</th>
                <th className="px-3 py-2 text-right font-medium">Bills</th>
                <th className="px-3 py-2 text-right font-medium">Total</th>
                <th className="px-3 py-2 text-right font-medium">GST paid by the app (value)</th>
                <th className="px-3 py-2 text-right font-medium">Taxed by you (value)</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {channels.map((c) => (
                <tr key={c.channel_id ?? "own"}>
                  <td className="px-3 py-2 font-medium">{c.name}</td>
                  <td className="tabular px-3 py-2 text-right">{c.bills}</td>
                  <td className="tabular px-3 py-2 text-right">{formatINR(c.total_paise)}</td>
                  <td className="tabular px-3 py-2 text-right">{c.operator_paise > 0 ? formatINR(c.operator_paise) : "—"}</td>
                  <td className="tabular px-3 py-2 text-right">{formatINR(c.taxed_paise)}</td>
                </tr>
              ))}
              {channels.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                    No bills in this period.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {operatorTotal > 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            {formatINR(operatorTotal)} of food was sold through apps that pay its GST (section 9(5)). It goes in GSTR-1 table 14 and GSTR-3B 3.1.1(ii), not in your own tax.
          </p>
        ) : null}
      </section>

      <section aria-labelledby="by-brand">
        <h2 id="by-brand" className="mb-2 text-base font-semibold">
          By brand
        </h2>
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full min-w-[480px] text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Brand</th>
                <th className="px-3 py-2 text-right font-medium">Items</th>
                <th className="px-3 py-2 text-right font-medium">Sales before GST</th>
                {showCost ? <th className="px-3 py-2 text-right font-medium">Food cost</th> : null}
                {showCost ? <th className="px-3 py-2 text-right font-medium">Food cost %</th> : null}
              </tr>
            </thead>
            <tbody className="divide-y">
              {brands.map((b) => (
                <tr key={b.brand_id ?? "none"}>
                  <td className="px-3 py-2 font-medium">{b.name}</td>
                  <td className="tabular px-3 py-2 text-right">{formatQty(b.quantity)}</td>
                  <td className="tabular px-3 py-2 text-right">{formatINR(b.sales_paise)}</td>
                  {showCost ? <td className="tabular px-3 py-2 text-right">{b.cost_paise === null ? "—" : formatINR(b.cost_paise)}</td> : null}
                  {showCost ? (
                    <td className="tabular px-3 py-2 text-right">{b.cost_paise && b.sales_paise > 0 ? `${((b.cost_paise * 100) / b.sales_paise).toFixed(1)}%` : "—"}</td>
                  ) : null}
                </tr>
              ))}
              {brands.length === 0 ? (
                <tr>
                  <td colSpan={showCost ? 5 : 3} className="px-3 py-6 text-center text-muted-foreground">
                    No sales in this period.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {showCost ? <p className="mt-2 text-xs text-muted-foreground">Food cost from recipes at today&apos;s purchase prices.</p> : null}
      </section>
    </div>
  );
}
