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
 * Sales by app (net of returns and app refunds, with the part on which the app
 * pays GST for GSTR-1 table 14 / GSTR-3B 3.1.1(ii)), what the apps' payouts
 * paid and kept (fees + GST, TDS, TCS), what they still owe, and sales by brand.
 */
export function SalesByChannel({
  preset,
  from,
  to,
  channels,
  brands,
  showCost,
  showBrands = true,
}: {
  preset: DateRangePreset;
  from: string;
  to: string;
  channels: ChannelSalesRow[];
  brands: BrandSalesRow[];
  showCost: boolean;
  showBrands?: boolean;
}) {
  const operatorTotal = channels.reduce((s, c) => s + c.operator_paise, 0);
  const apps = channels.filter((c) => c.channel_id !== null);
  const paid = apps.filter((c) => c.payouts);
  const tds = paid.reduce((s, c) => s + (c.payouts?.tds_paise ?? 0), 0);
  const tcs = paid.reduce((s, c) => s + (c.payouts?.tcs_paise ?? 0), 0);
  const anyCredit = channels.some((c) => (c.credit_paise ?? 0) > 0);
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
          <table className="w-full min-w-[620px] text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Where</th>
                <th className="px-3 py-2 text-right font-medium">Bills</th>
                {anyCredit ? <th className="px-3 py-2 text-right font-medium">Returns / refunds</th> : null}
                <th className="px-3 py-2 text-right font-medium">Net sales</th>
                <th className="px-3 py-2 text-right font-medium">GST paid by the app (value)</th>
                <th className="px-3 py-2 text-right font-medium">Taxed by you (value)</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {channels.map((c) => (
                <tr key={c.channel_id ?? "own"}>
                  <td className="px-3 py-2 font-medium">{c.name}</td>
                  <td className="tabular px-3 py-2 text-right">{c.bills}</td>
                  {anyCredit ? (
                    <td className="tabular px-3 py-2 text-right">
                      {(c.credit_paise ?? 0) > 0 ? `− ${formatINR(c.credit_paise ?? 0)}` : "—"}
                      {(c.app_refund_paise ?? 0) > 0 ? <span className="block text-xs text-muted-foreground">{formatINR(c.app_refund_paise ?? 0)} refunded by the app</span> : null}
                    </td>
                  ) : null}
                  <td className="tabular px-3 py-2 text-right font-semibold">{formatINR(c.total_paise)}</td>
                  <td className="tabular px-3 py-2 text-right">{c.operator_paise !== 0 ? formatINR(c.operator_paise) : "—"}</td>
                  <td className="tabular px-3 py-2 text-right">{formatINR(c.taxed_paise)}</td>
                </tr>
              ))}
              {channels.length === 0 ? (
                <tr>
                  <td colSpan={anyCredit ? 6 : 5} className="px-3 py-6 text-center text-muted-foreground">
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

      {apps.length > 0 ? (
        <section aria-labelledby="by-payout">
          <h2 id="by-payout" className="mb-2 text-base font-semibold">
            What the apps paid and kept
          </h2>
          <div className="overflow-x-auto rounded-xl border bg-card">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">App</th>
                  <th className="px-3 py-2 text-right font-medium">Orders paid for</th>
                  <th className="px-3 py-2 text-right font-medium">Fees + GST</th>
                  <th className="px-3 py-2 text-right font-medium">TDS</th>
                  <th className="px-3 py-2 text-right font-medium">TCS</th>
                  <th className="px-3 py-2 text-right font-medium">Received</th>
                  <th className="px-3 py-2 text-right font-medium">Still owed</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {apps.map((c) => {
                  const p = c.payouts;
                  const share = p && p.covered_paise > 0 ? ((p.received_paise * 100) / p.covered_paise).toFixed(2) : null;
                  return (
                    <tr key={c.channel_id}>
                      <td className="px-3 py-2 font-medium">{c.name}</td>
                      <td className="tabular px-3 py-2 text-right">{p ? formatINR(p.covered_paise) : "—"}</td>
                      <td className="tabular px-3 py-2 text-right">{p ? formatINR(p.fees_paise + p.fees_gst_paise) : "—"}</td>
                      <td className="tabular px-3 py-2 text-right">{p?.tds_paise ? formatINR(p.tds_paise) : "—"}</td>
                      <td className="tabular px-3 py-2 text-right">{p?.tcs_paise ? formatINR(p.tcs_paise) : "—"}</td>
                      <td className="tabular px-3 py-2 text-right">
                        {p ? formatINR(p.received_paise) : "—"}
                        {share ? <span className="block text-xs text-muted-foreground">{share}% of the orders</span> : null}
                      </td>
                      <td className={cn("tabular px-3 py-2 text-right", (c.unpaid_paise ?? 0) < 0 && "text-red-700")}>
                        {c.unpaid_paise === null || c.unpaid_paise === undefined
                          ? "—"
                          : c.unpaid_paise < 0
                            ? `${formatINR(-c.unpaid_paise)} to give back`
                            : formatINR(c.unpaid_paise)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Payouts paid in this period. &quot;Still owed&quot;: sales since the first recorded payout, less what the payouts covered (all outlets).
            {tds > 0 ? ` TDS ${formatINR(tds)}: claim it in your income-tax return (it shows in Form 26AS).` : ""}
            {tcs > 0 ? ` TCS ${formatINR(tcs)}: claim it in GST once the app files it (it reaches your electronic cash ledger).` : ""}
          </p>
        </section>
      ) : null}

      {showBrands ? (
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
      ) : null}
    </div>
  );
}
