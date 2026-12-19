"use client";

import { Minus, Plus } from "lucide-react";
import { formatQty } from "@/lib/money";

/** Whether to ask how many: a counted dish with more than one on the line. */
export function asksVoidQuantity(quantity: number): boolean {
  return Number.isInteger(quantity) && quantity > 1;
}

/**
 * "How many to cancel?" in the cancel-dish dialog: 1 of 2 cappuccinos goes to
 * the kitchen as "Cappuccino ×1 CANCELLED", the other stays.
 */
export function VoidQuantity({ value, max, onChange }: { value: number; max: number; onChange: (value: number) => void }) {
  const button =
    "flex size-11 shrink-0 items-center justify-center rounded-xl border bg-background outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-40";
  return (
    <div className="flex items-center gap-3 rounded-xl border bg-muted/40 px-3 py-2">
      <span className="flex-1 text-sm font-medium">How many to cancel?</span>
      <button type="button" className={button} aria-label="Cancel one less" disabled={value <= 1} onClick={() => onChange(value - 1)}>
        <Minus className="size-5" aria-hidden />
      </button>
      <span className="tabular min-w-14 text-center text-lg font-semibold" aria-live="polite">
        {formatQty(value)} <span className="text-sm font-normal text-muted-foreground">of {formatQty(max)}</span>
      </span>
      <button type="button" className={button} aria-label="Cancel one more" disabled={value >= max} onClick={() => onChange(value + 1)}>
        <Plus className="size-5" aria-hidden />
      </button>
    </div>
  );
}
