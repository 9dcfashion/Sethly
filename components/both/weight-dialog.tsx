"use client";

import { useState } from "react";
import { Field } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { parseShelfQuantity, quantityWithUnit, shelfPriceLabel, weightPresets } from "@/lib/both/shelf";
import { formatINR, roundPaise, Decimal } from "@/lib/money";
import { unitShort } from "@/lib/recipes/units";
import { cn } from "@/lib/utils";

export interface WeightTarget {
  name: string;
  unitCode: string;
  allowDecimal: boolean;
  pricePaise: number;
  /** The quantity shown when the dialog opens ("" for a new weighed item). */
  current: string;
  /** "Add" for a new line, "Save" when changing one already on the order. */
  mode: "add" | "change";
}

/**
 * How much of a shelf item: the weight of a weighed item (0.750 kg) or a count.
 * One field with quick weights; Enter saves. The price is worked out as you type.
 */
export function WeightDialog({
  target,
  onOpenChange,
  onSave,
}: {
  target: WeightTarget | null;
  onOpenChange: (open: boolean) => void;
  /** Returns an error to show, or null when saved. */
  onSave: (quantity: string) => string | null;
}) {
  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">{target ? <WeightForm key={`${target.name}-${target.current}`} target={target} onSave={onSave} onCancel={() => onOpenChange(false)} /> : null}</DialogContent>
    </Dialog>
  );
}

function WeightForm({ target, onSave, onCancel }: { target: WeightTarget; onSave: (quantity: string) => string | null; onCancel: () => void }) {
  const [value, setValue] = useState(target.current);
  const [error, setError] = useState<string | null>(null);
  const unit = unitShort(target.unitCode);
  const parsed = value.trim() ? parseShelfQuantity(value, target.allowDecimal) : null;
  const amount = parsed?.ok ? roundPaise(new Decimal(parsed.quantity).times(target.pricePaise)) : null;

  function submit() {
    const result = parseShelfQuantity(value, target.allowDecimal);
    if (!result.ok) return setError(result.error);
    const problem = onSave(result.quantity);
    if (problem) setError(problem);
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
      <DialogHeader>
        <DialogTitle>{target.name}</DialogTitle>
        <DialogDescription>
          {shelfPriceLabel({ sale_price_paise: target.pricePaise, allow_decimal: target.allowDecimal, unit_code: target.unitCode })}.{" "}
          {target.allowDecimal ? `Type the weight in ${unit}, for example 0.750.` : "How many?"}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Quick amounts">
        {weightPresets(target.unitCode).map((p) => (
          <button
            key={p}
            type="button"
            aria-pressed={value === p}
            onClick={() => {
              setValue(p);
              setError(null);
            }}
            className={cn(
              "min-h-10 rounded-full border px-3 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              value === p ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
            )}
          >
            {quantityWithUnit(p, target.unitCode)}
          </button>
        ))}
      </div>
      <Field label={target.allowDecimal ? `Weight (${unit})` : "Quantity"} htmlFor="shelf-qty" error={error} required>
        <Input
          id="shelf-qty"
          autoFocus
          inputMode="decimal"
          enterKeyHint="done"
          autoComplete="off"
          value={value}
          aria-invalid={!!error}
          placeholder={target.allowDecimal ? "0.750" : "1"}
          className="h-12 text-lg"
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
        />
      </Field>
      {amount !== null ? <p className="tabular -mt-2 text-sm text-muted-foreground">Comes to {formatINR(amount)}</p> : null}
      <DialogFooter>
        <Button type="button" variant="outline" size="lg" onClick={onCancel}>
          Go back
        </Button>
        <Button type="submit" size="lg">
          {target.mode === "add" ? "Add to bill" : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}
