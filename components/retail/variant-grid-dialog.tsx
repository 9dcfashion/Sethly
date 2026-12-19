"use client";

import { formatINR, formatQty } from "@/lib/money";
import type { CatalogProduct } from "@/lib/pos/types";
import { buildStyleGrid } from "@/lib/retail/styles";
import { cn } from "@/lib/utils";
import { PosPanel } from "./pos-panel";

/**
 * The size/colour grid of a style: one tap adds that size to the bill.
 * Opens when the style is searched or its design barcode is scanned; a size's
 * own barcode skips the grid.
 */
export function VariantGridDialog({
  style,
  catalog,
  variant,
  stockOf,
  onPick,
  onOpenChange,
  onClosed,
}: {
  style: CatalogProduct | null;
  catalog: CatalogProduct[];
  variant: "sheet" | "dialog";
  stockOf: (product: CatalogProduct) => number | null;
  /** Returns true when it went into the bill. */
  onPick: (product: CatalogProduct) => boolean;
  onOpenChange: (open: boolean) => void;
  onClosed: () => boolean | void;
}) {
  const sizes = style ? catalog.filter((p) => p.style_id === style.id) : [];
  const grid = buildStyleGrid(
    sizes.map((p) => ({ id: p.id, variant_size: p.variant_size ?? null, variant_colour: p.variant_colour ?? null, product: p })),
  );
  const prices = new Set(sizes.map((p) => p.sale_price_paise));
  const large = variant === "sheet";

  const cell = (p: CatalogProduct, label: string) => {
    const stock = stockOf(p);
    const out = stock !== null && stock <= 0;
    return (
      <button
        key={p.id}
        type="button"
        onClick={() => {
          if (onPick(p)) onOpenChange(false);
        }}
        className={cn(
          "flex min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl border bg-background px-2 text-center outline-none hover:border-primary hover:bg-primary/5 focus-visible:ring-3 focus-visible:ring-ring/50",
          large ? "min-h-16" : "min-h-14",
          out && "border-dashed text-muted-foreground",
        )}
        aria-label={`${p.name}${stock !== null ? `, ${out ? "out of stock" : `${formatQty(stock)} in stock`}` : ""}`}
      >
        <span className={cn("font-semibold [overflow-wrap:anywhere]", large ? "text-lg" : "text-base")}>{label || "—"}</span>
        {prices.size > 1 ? <span className="tabular text-xs">{formatINR(p.sale_price_paise)}</span> : null}
        {stock !== null ? (
          <span className={cn("tabular text-xs", out ? "text-destructive" : "text-muted-foreground")}>{out ? "Out" : `${formatQty(stock)} left`}</span>
        ) : null}
      </button>
    );
  };

  return (
    <PosPanel
      open={style !== null}
      variant={variant}
      title={style ? `${style.name}${prices.size === 1 ? ` · ${formatINR([...prices][0])}` : ""}` : ""}
      description={sizes.length ? "Tap the size to add it to the bill." : "This style has no sizes yet. Add them in Products."}
      onOpenChange={onOpenChange}
      onClosed={onClosed}
    >
      <div className="grid gap-4 pb-2">
        {grid.colours.map((colour, c) => {
          const cells = grid.rows.map((row) => ({ size: row.size, product: row.cells[c]?.product ?? null })).filter((x) => x.product);
          if (cells.length === 0) return null;
          return (
            <section key={colour ?? "none"} aria-label={colour ?? "Sizes"} className="grid gap-2">
              {grid.colours.length > 1 || colour ? <h3 className="text-sm font-medium">{colour ?? "No colour"}</h3> : null}
              <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">{cells.map((x) => cell(x.product as CatalogProduct, x.size))}</div>
            </section>
          );
        })}
        {grid.repeats.length > 0 ? (
          <div className="grid grid-cols-2 gap-2">{grid.repeats.map((r) => cell(r.product, `${r.variant_size ?? ""} ${r.variant_colour ?? ""}`.trim()))}</div>
        ) : null}
      </div>
    </PosPanel>
  );
}
