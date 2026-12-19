"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Loader2, Search } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { saveChannelPricesAction } from "@/lib/channels/actions";
import { markedUpPaise, priceDifferenceText } from "@/lib/channels/prices";
import type { PricedDish } from "@/lib/channels/queries";
import type { SalesChannelRow } from "@/lib/channels/types";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

/**
 * An app's prices: every dish at the menu price + the app's markup, unless an
 * exact app price is typed in. Only changed rows are saved; clearing a price
 * puts the dish back on the markup.
 */
export function PriceListPanel({
  channels,
  channel,
  dishes,
  prices,
}: {
  channels: Array<{ id: string; name: string }>;
  channel: SalesChannelRow | null;
  dishes: PricedDish[];
  prices: Record<string, number>;
}) {
  const { run, pending } = useAction();
  const [query, setQuery] = useState("");
  const [edits, setEdits] = useState<Record<string, string>>({});
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? dishes.filter((d) => d.name.toLowerCase().includes(q) || (d.category ?? "").toLowerCase().includes(q)) : dishes;
  }, [dishes, query]);

  if (!channel) return <EmptyState title="Add an app first" description="Add Swiggy or Zomato on the Apps tab, then set its prices here." />;

  const changed = Object.entries(edits).filter(([id, text]) => {
    const now = prices[id];
    const typed = text.trim() ? rupeesToPaise(text) : null;
    return typed !== (now ?? null);
  });
  const invalid = changed.some(([, text]) => text.trim() !== "" && (rupeesToPaise(text) === null || (rupeesToPaise(text) ?? 0) < 0));

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {channels.map((c) => (
          <Link
            key={c.id}
            href={`/app/channels?tab=prices&channel=${c.id}`}
            className={cn(
              "inline-flex min-h-10 items-center rounded-full border px-4 text-sm font-semibold",
              c.id === channel.id ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
            )}
          >
            {c.name}
          </Link>
        ))}
        <span className="text-sm text-muted-foreground">
          {channel.price_markup_percent > 0 ? `Menu price +${channel.price_markup_percent}%, rounded to the rupee, unless you type a price.` : "Menu price unless you type a price."}
        </span>
      </div>
      <div className="relative max-w-sm">
        <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input aria-label="Find a dish" placeholder="Find a dish" className="h-11 pl-9" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>

      <div className="overflow-hidden rounded-xl border bg-card">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Dish</th>
              <th className="hidden px-3 py-2 text-right font-medium sm:table-cell">Menu</th>
              <th className="px-3 py-2 text-right font-medium">{channel.name} price</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {visible.map((d) => {
              const auto = markedUpPaise(d.sale_price_paise, channel.price_markup_percent);
              const exact = prices[d.id];
              const text = edits[d.id] ?? (exact !== undefined ? String(exact / 100) : "");
              const shown = text.trim() ? (rupeesToPaise(text) ?? auto) : auto;
              return (
                <tr key={d.id}>
                  <td className="px-3 py-2">
                    <span className="font-medium">{d.name}</span>
                    {d.category ? <span className="block text-xs text-muted-foreground">{d.category}</span> : null}
                  </td>
                  <td className="tabular hidden px-3 py-2 text-right text-muted-foreground sm:table-cell">{formatINR(d.sale_price_paise)}</td>
                  <td className="px-3 py-2 text-right">
                    <Input
                      aria-label={`${channel.name} price of ${d.name}`}
                      inputMode="decimal"
                      className="ml-auto h-10 w-28 text-right"
                      placeholder={String(auto / 100)}
                      value={text}
                      onChange={(e) => setEdits((prev) => ({ ...prev, [d.id]: e.target.value }))}
                    />
                    <span className="tabular mt-0.5 block text-xs text-muted-foreground">{priceDifferenceText(d.sale_price_paise, shown) ?? "same as menu"}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {visible.length === 0 ? <p className="px-3 py-6 text-center text-sm text-muted-foreground">No dish matches.</p> : null}
      </div>

      <div className="sticky bottom-3 flex justify-end">
        <Button
          size="lg"
          variant="brand"
          disabled={pending || changed.length === 0 || invalid}
          onClick={() =>
            run(
              () =>
                saveChannelPricesAction({
                  channel_id: channel.id,
                  prices: changed.map(([product_id, text]) => ({ product_id, price_paise: text.trim() ? rupeesToPaise(text) : null })),
                }),
              { success: (r) => `${r.saved + r.removed} ${channel.name} prices saved`, onSuccess: () => setEdits({}) },
            )
          }
        >
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          {changed.length > 0 ? `Save ${changed.length} ${changed.length === 1 ? "price" : "prices"}` : "No changes"}
        </Button>
      </div>
    </div>
  );
}
