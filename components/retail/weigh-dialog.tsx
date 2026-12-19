"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { lineGross } from "@/lib/gst/engine";
import { Decimal, formatINR, formatQty } from "@/lib/money";
import type { CatalogProduct } from "@/lib/pos/types";
import { unitShort } from "@/lib/recipes/units";
import { netQuantity } from "@/lib/retail/scale";
import { cn } from "@/lib/utils";
import { PosPanel } from "./pos-panel";

function WeighForm({
  product,
  large,
  onAdd,
  onDone,
}: {
  product: CatalogProduct;
  large: boolean;
  onAdd: (product: CatalogProduct, quantity: string, tareKg: string) => string | null;
  onDone: () => void;
}) {
  const defaultTare = product.tare_grams ? new Decimal(product.tare_grams).dividedBy(1000).toFixed(3) : "";
  const [gross, setGross] = useState("");
  const [tare, setTare] = useState(defaultTare);
  const [error, setError] = useState<string | null>(null);

  const net = gross.trim() ? netQuantity(gross, tare, product.unit_code) : null;
  const amount = net?.ok ? lineGross(net.quantity, product.sale_price_paise) : 0;
  const field = large ? "h-14 text-2xl md:text-2xl" : "h-11 text-lg md:text-lg";

  function submit() {
    if (!net) return setError("Type the weight on the scale");
    if (!net.ok) return setError(net.error);
    const problem = onAdd(product, net.quantity, tare.trim() || "0");
    if (problem) return setError(problem);
    onDone();
  }

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <label htmlFor="pos-weigh-gross" className="text-sm font-medium">
            Weight on scale (kg)
          </label>
          <input
            id="pos-weigh-gross"
            autoFocus
            inputMode="decimal"
            enterKeyHint="done"
            autoComplete="off"
            placeholder="1.240"
            value={gross}
            onChange={(e) => {
              setGross(e.target.value);
              setError(null);
            }}
            className={cn(
              "tabular w-full min-w-0 rounded-xl border border-input bg-background px-3 text-right font-semibold outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50",
              field,
            )}
          />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor="pos-weigh-tare" className="text-sm font-medium">
            Container (kg)
          </label>
          <input
            id="pos-weigh-tare"
            inputMode="decimal"
            enterKeyHint="done"
            autoComplete="off"
            placeholder="0"
            value={tare}
            onFocus={(e) => e.target.select()}
            onChange={(e) => {
              setTare(e.target.value);
              setError(null);
            }}
            className={cn(
              "tabular w-full min-w-0 rounded-xl border border-input bg-background px-3 text-right outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50",
              field,
            )}
          />
        </div>
      </div>
      <p className="-mt-2 text-xs text-muted-foreground">
        Box, tin or bag the customer takes: its weight is not charged.{" "}
        {defaultTare ? `This item's usual container is ${formatQty(defaultTare)} kg.` : "Leave 0 when the scale was already set to zero with it."}
      </p>

      <div className="grid gap-1 rounded-xl bg-muted/60 px-3 py-2.5" aria-live="polite">
        <p className="flex items-baseline justify-between gap-3 text-sm text-muted-foreground">
          <span>Net</span>
          <span className="tabular">
            {net?.ok ? `${formatQty(net.quantity)} ${unitShort(product.unit_code)} × ${formatINR(product.sale_price_paise)}` : "—"}
          </span>
        </p>
        <p className="flex items-baseline justify-between gap-3">
          <span className="text-base">Amount</span>
          <span className="tabular text-2xl font-semibold">{formatINR(amount)}</span>
        </p>
      </div>

      <p className={cn("min-h-5 text-sm text-destructive", !error && "invisible")} role={error ? "alert" : undefined}>
        {error ?? "No problem"}
      </p>

      <Button type="submit" size="lg" className={cn("w-full text-lg", large ? "h-14" : "h-12")}>
        Add to bill
      </Button>
    </form>
  );
}

/**
 * Weigh a loose item: the weight on the scale less the container (the
 * customer's tin, the sweet box). Opens when a kg/gram item is added by hand;
 * scale labels skip it.
 */
export function WeighDialog({
  product,
  variant,
  onOpenChange,
  onClosed,
  onAdd,
}: {
  product: CatalogProduct | null;
  variant: "sheet" | "dialog";
  onOpenChange: (open: boolean) => void;
  onClosed: () => boolean | void;
  onAdd: (product: CatalogProduct, quantity: string, tareKg: string) => string | null;
}) {
  return (
    <PosPanel
      open={product !== null}
      variant={variant}
      title={product ? `${product.name} · ${formatINR(product.sale_price_paise)} per ${unitShort(product.unit_code)}` : ""}
      description="Type the weight, then press Enter."
      onOpenChange={onOpenChange}
      onClosed={onClosed}
    >
      {product ? <WeighForm key={product.id} product={product} large={variant === "sheet"} onAdd={onAdd} onDone={() => onOpenChange(false)} /> : null}
    </PosPanel>
  );
}
