"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { saveCafeRulesAction } from "@/lib/cafe/actions";
import type { ShelfPriceItem } from "@/lib/cafe/queries";
import { formatRate } from "@/lib/gst";
import { formatPrice } from "@/lib/orders/picker";
import { useAction } from "@/lib/use-action";

const toRupees = (paise: number | null) => (paise === null ? "" : String(paise / 100));
function toPaise(text: string): number | null | "bad" {
  const t = text.trim();
  if (!t) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return "bad";
  return Math.round(Number(t) * 100);
}

/**
 * One product, two treatments: a can of Coke from the shelf is goods at its own
 * GST (₹40, 40 %); served at a table it is restaurant service (₹60, 5 %), from
 * the same stock. Here the owner says whether shelf goods on a dine-in order are
 * served at the table by default (the order screen has a one-tap switch per
 * line) and sets the table price of each shelf item.
 */
export function TablePriceCard({
  outlets,
  defaults,
  items,
}: {
  outlets: Array<{ id: string; name: string }>;
  defaults: Record<string, boolean>;
  items: ShelfPriceItem[];
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [prices, setPrices] = useState<Record<string, string>>(() => Object.fromEntries(items.map((i) => [i.id, toRupees(i.served_price_paise)])));
  const [search, setSearch] = useState("");
  const outletId = outlets[0]?.id ?? "";

  const changed = items.filter((i) => (prices[i.id] ?? "") !== toRupees(i.served_price_paise));
  const bad = changed.some((i) => toPaise(prices[i.id] ?? "") === "bad");
  const shown = (search.trim() ? items.filter((i) => i.name.toLowerCase().includes(search.trim().toLowerCase())) : items).slice(0, 300);

  function savePrices() {
    if (!outletId || bad || changed.length === 0) return;
    run(
      () =>
        saveCafeRulesAction({
          outlet_id: outletId,
          served_prices: changed.map((i) => ({ product_id: i.id, served_price_paise: toPaise(prices[i.id] ?? "") as number | null })),
        }),
      { success: "Table prices saved", onSuccess: () => router.refresh() },
    );
  }

  return (
    <div className="space-y-4">
      <ul className="divide-y rounded-xl border bg-background">
        {outlets.map((o) => (
          <li key={o.id} className="flex items-center gap-3 px-3 py-3">
            <div className="min-w-0 flex-1">
              <p className="font-medium">{outlets.length > 1 ? o.name : "Shelf items on a dine-in order are served at the table"}</p>
              <p className="text-sm text-muted-foreground">
                {outlets.length > 1 ? "Shelf items on a dine-in order are served at the table. " : ""}
                On: items with a table price start at the table on a dine-in order (restaurant service at that price); the rest start as goods. Each line switches with one tap. Off: goods at their own GST.
              </p>
            </div>
            <Switch
              checked={!!defaults[o.id]}
              disabled={pending}
              aria-label={`Shelf items served at the table at ${o.name}`}
              onCheckedChange={(v) =>
                run(() => saveCafeRulesAction({ outlet_id: o.id, shelf_served_default: v }), {
                  success: v ? "Shelf items on dine-in orders are served at the table" : "Shelf items stay goods unless you switch a line",
                  onSuccess: () => router.refresh(),
                })
              }
            />
          </li>
        ))}
      </ul>

      {items.length > 0 ? (
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <Input placeholder="Search shelf items" value={search} onChange={(e) => setSearch(e.target.value)} className="max-w-xs" />
            <Button variant="brand" className="ml-auto" disabled={pending || bad || changed.length === 0} onClick={savePrices}>
              Save {changed.length > 0 ? `${changed.length} ` : ""}table {changed.length === 1 ? "price" : "prices"}
            </Button>
          </div>
          {bad ? <p className="mb-2 text-sm text-destructive">Enter prices in rupees, like 60 or 59.50.</p> : null}
          <ul className="divide-y rounded-xl border bg-background">
            {shown.map((i) => (
              <li key={i.id} className="flex items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{i.name}</p>
                  <p className="text-xs text-muted-foreground">
                    Shelf {formatPrice(i.sale_price_paise)} · GST {formatRate(i.gst_rate)}
                  </p>
                </div>
                <label className="flex items-center gap-1.5 text-sm">
                  <span className="text-muted-foreground">At a table ₹</span>
                  <Input
                    inputMode="decimal"
                    className="h-10 w-24"
                    placeholder={toRupees(i.sale_price_paise)}
                    value={prices[i.id] ?? ""}
                    onChange={(e) => setPrices((p) => ({ ...p, [i.id]: e.target.value }))}
                    aria-label={`Table price of ${i.name}`}
                  />
                </label>
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-xs text-muted-foreground">Blank = starts as goods (switched to the table, it bills at the shelf price). Stock always comes from the same item.</p>
        </div>
      ) : null}
    </div>
  );
}
