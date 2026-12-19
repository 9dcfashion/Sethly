"use client";

import { Package } from "lucide-react";
import { mrpNote, shelfPriceLabel } from "@/lib/both/shelf";
import { formatQty } from "@/lib/money";
import type { CatalogProduct } from "@/lib/pos/types";
import { unitShort } from "@/lib/recipes/units";
import { productImageUrl } from "@/lib/storage";
import { cn } from "@/lib/utils";

/**
 * Shelf goods matching the search on the order screen, under the dishes. A tap
 * adds one (a weighed item asks for the weight); they go on the bill, never to
 * the kitchen.
 */
export function ShelfResults({
  products,
  quantities,
  blocked,
  onPick,
}: {
  products: CatalogProduct[];
  /** Product id → how much the order holds already. */
  quantities: ReadonlyMap<string, number>;
  blocked: boolean;
  onPick: (product: CatalogProduct) => void;
}) {
  if (products.length === 0) return null;
  return (
    <section aria-label="From the shelf">
      <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        <Package className="size-3.5" aria-hidden />
        From the shelf · not sent to the kitchen
      </h3>
      <div className="grid grid-cols-2 gap-2 @lg:grid-cols-3 @3xl:grid-cols-4 @5xl:grid-cols-5">
        {products.map((p) => (
          <ShelfCard key={p.id} product={p} quantity={quantities.get(p.id) ?? 0} blocked={blocked} onPick={onPick} />
        ))}
      </div>
    </section>
  );
}

function ShelfCard({
  product,
  quantity,
  blocked,
  onPick,
}: {
  product: CatalogProduct;
  quantity: number;
  blocked: boolean;
  onPick: (product: CatalogProduct) => void;
}) {
  const photo = productImageUrl(product.image_path ?? null);
  const mrp = mrpNote(product.sale_price_paise, product.mrp_paise);
  const out = product.track_inventory && product.stock !== null && product.stock <= 0;
  const price = shelfPriceLabel(product);
  return (
    <button
      type="button"
      aria-disabled={blocked || undefined}
      onClick={() => onPick(product)}
      aria-label={`${product.name}, ${price}${out ? ", out of stock" : ""}${quantity > 0 ? `, ${formatQty(quantity)} in this order` : ""}`}
      className={cn(
        "relative flex min-h-[88px] min-w-0 flex-col gap-1.5 rounded-xl border border-dashed bg-background p-2.5 text-left outline-none transition-[background-color,transform] focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.98] active:bg-muted motion-reduce:transition-none motion-reduce:active:scale-100",
        quantity > 0 && "border-solid border-navy/50 ring-1 ring-navy/30",
      )}
    >
      <span className="flex min-w-0 items-start gap-2">
        {photo ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={photo} alt="" loading="lazy" decoding="async" className="size-11 shrink-0 rounded-lg bg-muted object-cover" />
        ) : null}
        <span className="line-clamp-2 min-w-0 flex-1 text-sm leading-snug font-semibold [overflow-wrap:anywhere]">{product.name}</span>
      </span>
      <span className="mt-auto flex flex-wrap items-end justify-between gap-1">
        <span className="tabular text-sm font-medium">{price}</span>
        {out ? (
          <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800">No stock</span>
        ) : mrp ? (
          <span className={cn("text-[11px]", mrp.above ? "rounded-md bg-red-100 px-1.5 py-0.5 font-semibold text-red-700" : "text-muted-foreground")}>
            {mrp.text}
          </span>
        ) : product.stock !== null && product.track_inventory ? (
          <span className="tabular text-[11px] text-muted-foreground">
            {formatQty(product.stock)} {unitShort(product.unit_code)} left
          </span>
        ) : null}
      </span>
      {quantity > 0 ? (
        <span className="tabular absolute -top-2 -right-1.5 flex h-6 min-w-6 items-center justify-center rounded-full bg-navy px-1.5 text-xs font-bold text-white shadow-sm">
          {formatQty(quantity)}
        </span>
      ) : null}
    </button>
  );
}
