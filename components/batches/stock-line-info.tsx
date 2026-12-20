"use client";

import { FileText, Store, X } from "lucide-react";
import { batchLabel, batchShortHint } from "@/lib/batches/till";
import { formatINR, formatQty } from "@/lib/money";
import type { Prescription } from "@/lib/pos/stock-lines";
import type { CartLine } from "@/lib/pos/types";
import type { ElsewhereStock } from "@/lib/transfers/elsewhere-actions";
import { cn } from "@/lib/utils";

/** What the POS line needs for the stock extras (components/batches/use-pos-stock). */
export interface StockLineExtras {
  hasBatches: (productId: string) => boolean;
  onPickBatch: (key: string) => void;
  /** Stock free to sell at the other outlets (fetched when this outlet is short). */
  elsewhere: (productId: string) => ElsewhereStock[];
  onFulfil: (key: string, outlet: { outletId: string; outletName: string } | null) => void;
  prescription: Partial<Prescription> | null;
  onPrescription: () => void;
}

const chip =
  "inline-flex min-h-8 items-center gap-1 rounded-full border px-2.5 text-xs font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

/**
 * Under a bill line: the batch sold (tap to pick another), "B Vesu has 2 · hand over there" when this
 * outlet is short, and the prescription for a Schedule H medicine. Nothing when none applies.
 */
export function StockLineInfo({ line, extras, short, className }: { line: CartLine; extras?: StockLineExtras; short: boolean; className?: string }) {
  if (!extras || !line.productId) return null;
  const productId = line.productId;
  const batch = line.batch ?? null;
  const factor = line.unitFactor && line.unitFactor !== 1 ? line.unitFactor : 1;
  const hint = batch ? batchShortHint(batch, Number(line.quantity) * factor) : null;
  const others = !line.fulfil && short ? extras.elsewhere(productId) : [];
  const showBatch = !!batch || extras.hasBatches(productId);
  const rx = line.requiresPrescription ? extras.prescription : undefined;
  if (!showBatch && !line.fulfil && others.length === 0 && !line.requiresPrescription) return null;

  return (
    <div className={cn("mt-1 flex flex-wrap items-center gap-1.5", className)}>
      {showBatch ? (
        <button
          type="button"
          tabIndex={-1}
          onClick={() => extras.onPickBatch(line.key)}
          className={cn(chip, batch?.expired ? "border-red-300 bg-red-50 text-red-700" : batch ? "bg-background" : "border-amber-300 bg-amber-50 text-[#b85f00]")}
          aria-label={batch ? `${batchLabel(batch)}. Tap to pick another batch` : "Pick the batch"}
        >
          {batch ? batchLabel(batch) : "Pick batch"}
          {batch?.mrpPaise ? <span className="text-muted-foreground">· MRP {formatINR(batch.mrpPaise)}</span> : null}
          {batch?.expired ? <span>· expired, PIN given</span> : null}
        </button>
      ) : null}
      {hint ? <span className="text-xs font-medium text-[#b85f00]">{hint}</span> : null}
      {line.fulfil ? (
        <span className={cn(chip, "border-primary/30 bg-primary/5 text-primary")}>
          <Store className="size-3.5" aria-hidden /> Hand over at {line.fulfil.outletName}
          <button type="button" tabIndex={-1} className="-mr-1 rounded-full p-0.5 hover:bg-primary/10" aria-label="Give it from this outlet instead" onClick={() => extras.onFulfil(line.key, null)}>
            <X className="size-3.5" aria-hidden />
          </button>
        </span>
      ) : (
        others.map((o) => (
          <button
            key={o.outletId}
            type="button"
            tabIndex={-1}
            className={cn(chip, "border-primary/40 bg-background text-primary")}
            onClick={() => extras.onFulfil(line.key, { outletId: o.outletId, outletName: o.outletName })}
            title="Kept there for this customer and handed over there: it comes out of that outlet's stock, not this one"
          >
            <Store className="size-3.5" aria-hidden /> {o.outletName} has {formatQty(o.available)} · hand over there
          </button>
        ))
      )}
      {line.requiresPrescription ? (
        <button
          type="button"
          tabIndex={-1}
          onClick={extras.onPrescription}
          className={cn(chip, rx ? "bg-background" : "border-amber-300 bg-amber-50 text-[#b85f00]")}
        >
          <FileText className="size-3.5" aria-hidden />
          {rx ? `Rx: ${[rx.doctor, rx.reg_no, rx.patient].filter(Boolean).join(" · ") || "noted"}` : "Add prescription"}
        </button>
      ) : null}
    </div>
  );
}
