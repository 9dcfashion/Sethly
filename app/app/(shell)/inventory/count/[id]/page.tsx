import Link from "next/link";
import { notFound } from "next/navigation";
import { ClipboardCheck } from "lucide-react";
import { StatCard } from "@/components/parties/stat-card";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDateTime } from "@/lib/dates";
import { Decimal, formatINR, formatQty } from "@/lib/money";
import { unitShort } from "@/lib/recipes/units";
import { COUNT_REASON_LABELS, countReasonParts, formatVariance, varianceValuePaise, type CountReason } from "@/lib/stock-count/count";
import { loadCount } from "@/lib/stock-count/queries";
import { cn } from "@/lib/utils";
import { uuid } from "@/lib/validation/common";

/** "5 BOX of 12 + 3" or "150 + 26.150 − 0.150": how the row was counted. */
function countedAs(d: Record<string, string | number> | null | undefined): string | null {
  if (!d) return null;
  if (d.pack_unit) return `${d.packs} ${d.pack_unit} of ${d.factor} + ${d.pieces}`;
  if (d.gross !== undefined) return `${d.full} + ${d.gross} on scale − ${d.tare}`;
  return null;
}

export const metadata = { title: "Stock count" };

export default async function StockCountPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("inventory.view");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const count = await loadCount(ctx, id);
  if (!count) notFound();

  const showCost = ctx.can("products.view_cost");
  const differing = count.lines.filter((l) => !new Decimal(l.variance).isZero());
  const matching = count.lines.length - differing.length;
  const byReason = new Map<CountReason, { qtyLines: number; valuePaise: number }>();
  let totalValue = 0;
  for (const l of differing) {
    totalValue += varianceValuePaise(new Decimal(l.variance), l.cost_paise) ?? 0;
    for (const part of countReasonParts(l)) {
      const entry = byReason.get(part.reason) ?? { qtyLines: 0, valuePaise: 0 };
      entry.qtyLines += 1;
      entry.valuePaise += varianceValuePaise(part.qty, l.cost_paise) ?? 0;
      byReason.set(part.reason, entry);
    }
  }
  // Differences first (biggest loss first), then the rows that matched.
  const lines = [...count.lines].sort((a, b) => {
    const va = new Decimal(a.variance);
    const vb = new Decimal(b.variance);
    if (va.isZero() !== vb.isZero()) return va.isZero() ? 1 : -1;
    return va.comparedTo(vb);
  });

  return (
    <>
      <PageHeader
        title={`Stock count #${count.count_no}`}
        description={`${count.outlet_name} · ${formatDateTime(count.created_at)}${count.note ? ` · ${count.note}` : ""}`}
        backHref="/app/inventory/counts"
        actions={
          ctx.can("inventory.adjust") ? (
            <Button asChild>
              <Link href={`/app/inventory/count?outlet=${count.outlet_id}`}>
                <ClipboardCheck aria-hidden /> New count
              </Link>
            </Button>
          ) : null
        }
      />

      <div className="mb-5 grid gap-3 sm:grid-cols-3">
        <StatCard label="Items counted" value={count.lines.length.toLocaleString("en-IN")} hint={`${matching} matched the stock`} />
        <StatCard label="Corrected" value={differing.length.toLocaleString("en-IN")} hint="Stock corrected by the difference found at counting" tone={differing.length > 0 ? "warning" : "default"} />
        {showCost ? (
          <StatCard label="Value of the differences" value={formatINR(totalValue)} hint="At purchase price, before GST" tone={totalValue < 0 ? "warning" : "default"} />
        ) : null}
      </div>

      {byReason.size > 0 ? (
        <ul className="mb-5 flex flex-wrap gap-2" aria-label="Differences by reason">
          {[...byReason.entries()].map(([reason, v]) => (
            <li key={reason} className="rounded-lg border bg-card px-3 py-1.5 text-sm">
              {COUNT_REASON_LABELS[reason]}: {v.qtyLines} {v.qtyLines === 1 ? "item" : "items"}
              {showCost && v.valuePaise !== 0 ? <span className="tabular text-muted-foreground"> · {formatINR(v.valuePaise)}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full min-w-[560px] text-sm">
          <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">Item</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Stock before</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Counted</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Difference</th>
              <th scope="col" className="px-3 py-2 font-medium">Reason</th>
              {showCost ? <th scope="col" className="px-3 py-2 text-right font-medium">Value</th> : null}
            </tr>
          </thead>
          <tbody className="divide-y">
            {lines.map((l) => {
              const v = new Decimal(l.variance);
              const value = varianceValuePaise(v, l.cost_paise);
              const unit = unitShort(l.unit_code);
              return (
                <tr key={l.product_id}>
                  <td className="max-w-64 truncate px-3 py-2">
                    <Link href={`/app/inventory/${l.product_id}?outlet=${count.outlet_id}`} className="font-medium hover:underline">
                      {l.product_name}
                    </Link>
                  </td>
                  <td className="tabular px-3 py-2 text-right">{formatQty(l.system_qty)} {unit}</td>
                  <td className="tabular px-3 py-2 text-right font-medium">
                    {formatQty(l.counted_qty)} {unit}
                    {countedAs(l.count_detail) ? <span className="block text-xs font-normal text-muted-foreground">{countedAs(l.count_detail)}</span> : null}
                    {Number(l.damaged_qty ?? 0) > 0 ? <span className="block text-xs font-normal text-[#b85f00]">+ {formatQty(l.damaged_qty)} to Damaged</span> : null}
                    {Number(l.expired_qty ?? 0) > 0 ? <span className="block text-xs font-normal text-[#b85f00]">+ {formatQty(l.expired_qty)} to Expired</span> : null}
                  </td>
                  <td className={cn("tabular px-3 py-2 text-right", v.isNegative() ? "text-red-700" : v.isZero() ? "text-muted-foreground" : "text-emerald-700")}>
                    {formatVariance(v)}
                  </td>
                  <td className="px-3 py-2">
                    {v.isZero() ? (
                      <StatusBadge label="Matched" tone="green" />
                    ) : (
                      countReasonParts(l)
                        .map((part, _i, all) => (all.length > 1 ? `${COUNT_REASON_LABELS[part.reason]} ${formatVariance(part.qty)}` : COUNT_REASON_LABELS[part.reason]))
                        .join(" · ")
                    )}
                  </td>
                  {showCost ? <td className="tabular px-3 py-2 text-right">{value ? formatINR(value) : ""}</td> : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
