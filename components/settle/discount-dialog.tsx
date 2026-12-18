"use client";

import { useState } from "react";
import { Percent } from "lucide-react";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { discountPercent, percentOf } from "@/lib/gst";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { updateOrderAction } from "@/lib/restaurant/actions";
import type { OrderDiscount } from "@/lib/restaurant/types";
import { rupeesInput } from "@/lib/settle/payments";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

type Kind = OrderDiscount["kind"];

const QUICK_PERCENTS = [5, 10, 15, 20];

function limitText(percent: number): string {
  return `${Number(percent.toFixed(2))}%`;
}

function DiscountForm({
  orderId,
  discount,
  foodPaise,
  maxPercent,
  onDone,
}: {
  orderId: string;
  discount: OrderDiscount | null;
  foodPaise: number;
  maxPercent: number;
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const [kind, setKind] = useState<Kind>(discount?.kind ?? "percent");
  const [value, setValue] = useState(
    discount?.kind === "amount" ? rupeesInput(discount.paise) : discount?.kind === "percent" ? String(discount.percent) : "",
  );
  const [error, setError] = useState<string | null>(null);

  const text = value.trim();
  const percentValue = kind === "percent" && text !== "" ? Number(text) : null;
  const amountValue = kind === "amount" && text !== "" ? rupeesToPaise(text) : null;
  const offPaise =
    kind === "percent"
      ? percentValue !== null && Number.isFinite(percentValue) && percentValue > 0
        ? Math.min(percentOf(foodPaise, percentValue), foodPaise)
        : 0
      : Math.min(Math.max(amountValue ?? 0, 0), foodPaise);
  const asPercent = kind === "percent" ? (percentValue ?? 0) : discountPercent(offPaise, foodPaise);

  function problem(): string | null {
    if (kind === "percent") {
      if (percentValue === null || !Number.isFinite(percentValue) || percentValue <= 0 || percentValue > 100) {
        return "Enter a percentage between 0 and 100";
      }
      if (!/^\d{1,3}(\.\d{1,2})?$/.test(text)) return "Use at most 2 decimals";
    } else {
      if (amountValue === null || amountValue <= 0) return "Enter the discount amount";
      if (amountValue > foodPaise) return `The discount cannot be more than the food, ${formatINR(foodPaise)}`;
    }
    if (asPercent > maxPercent) {
      return maxPercent > 0
        ? `That is more than your limit of ${limitText(maxPercent)}. Ask a manager for a bigger discount.`
        : "Your role cannot give discounts.";
    }
    return null;
  }

  function save() {
    const why = problem();
    if (why) return setError(why);
    const next: OrderDiscount =
      kind === "percent" ? { kind: "percent", percent: percentValue ?? 0 } : { kind: "amount", paise: amountValue ?? 0 };
    run(() => updateOrderAction({ order_id: orderId, discount: next }), {
      success: "Discount added",
      onSuccess: onDone,
      onError: (message) => setError(message),
      silentError: true,
    });
  }

  function remove() {
    run(() => updateOrderAction({ order_id: orderId, discount: null }), {
      success: "Discount removed",
      onSuccess: onDone,
      onError: (message) => setError(message),
      silentError: true,
    });
  }

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      className="grid gap-4"
    >
      <fieldset disabled={pending} className="grid gap-4">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1" role="radiogroup" aria-label="Discount type">
          {(["percent", "amount"] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={kind === k}
              onClick={() => {
                setKind(k);
                setValue("");
                setError(null);
              }}
              className={cn(
                "h-11 rounded-md text-sm font-semibold transition-colors",
                kind === k ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {k === "percent" ? "Percent (%)" : "Amount (₹)"}
            </button>
          ))}
        </div>

        <Field
          label={kind === "percent" ? "Discount %" : "Discount amount"}
          htmlFor="settle-discount"
          error={error}
          hint={maxPercent > 0 && maxPercent < 100 ? `Your limit is ${limitText(maxPercent)} of the food.` : undefined}
        >
          {kind === "percent" ? (
            <div className="relative">
              <Input
                id="settle-discount"
                inputMode="decimal"
                autoComplete="off"
                autoFocus
                className="tabular h-11 pr-8"
                value={value}
                aria-invalid={!!error}
                onChange={(e) => {
                  setValue(e.target.value);
                  setError(null);
                }}
              />
              <Percent className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            </div>
          ) : (
            <MoneyInput
              id="settle-discount"
              autoFocus
              className="h-11"
              value={value}
              aria-invalid={!!error}
              onChange={(e) => {
                setValue(e.target.value);
                setError(null);
              }}
            />
          )}
        </Field>

        {kind === "percent" ? (
          <div className="flex flex-wrap gap-2">
            {QUICK_PERCENTS.filter((p) => p <= maxPercent).map((p) => (
              <Button
                key={p}
                type="button"
                variant="outline"
                className="h-11 min-w-16"
                onClick={() => {
                  setValue(String(p));
                  setError(null);
                }}
              >
                {p}%
              </Button>
            ))}
          </div>
        ) : null}

        <p className="tabular rounded-lg bg-muted/60 px-3 py-2 text-sm">
          {offPaise > 0 ? (
            <>
              <span className="font-semibold">{formatINR(offPaise)} off</span>
              <span className="text-muted-foreground">
                {" "}
                the food ({formatINR(foodPaise)}){kind === "amount" ? `, ${limitText(asPercent)}` : ""}. Split bills share it.
              </span>
            </>
          ) : (
            <span className="text-muted-foreground">The discount comes off the food. Free dishes and the service charge are not discounted.</span>
          )}
        </p>
      </fieldset>

      <DialogFooter className="gap-2 sm:justify-between">
        {discount ? (
          <Button type="button" variant="destructive" className="h-11" disabled={pending} onClick={remove}>
            Remove discount
          </Button>
        ) : (
          <span />
        )}
        <Button type="submit" variant="brand" className="h-11 min-w-36" disabled={pending}>
          {pending ? "Saving…" : "Save discount"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Add, change or remove the order discount (amount or %), within the role's limit. */
export function DiscountDialog({
  orderId,
  discount,
  foodPaise,
  maxPercent,
  disabled,
}: {
  orderId: string;
  discount: OrderDiscount | null;
  /** Food value of the whole order before discount (what a % applies to). */
  foodPaise: number;
  maxPercent: number;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" size="sm" className="h-9" disabled={disabled} onClick={() => setOpen(true)}>
        {discount ? "Change" : "Add"}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Discount</DialogTitle>
            <DialogDescription>
              On the whole order, shown on the check and the bill. Whoever takes the payment needs a discount limit at least this high.
            </DialogDescription>
          </DialogHeader>
          {open ? (
            <DiscountForm orderId={orderId} discount={discount} foodPaise={foodPaise} maxPercent={maxPercent} onDone={() => setOpen(false)} />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
