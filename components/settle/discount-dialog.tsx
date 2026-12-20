"use client";

import { useState } from "react";
import { Percent, ShieldCheck } from "lucide-react";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { approvedDiscount } from "@/lib/controls/types";
import { discountPercent, percentOf } from "@/lib/gst";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { updateOrderDiscountApprovedAction } from "@/lib/approvals/actions";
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
  outletId,
  discount,
  foodPaise,
  maxPercent,
  onDone,
}: {
  orderId: string;
  outletId: string;
  discount: OrderDiscount | null;
  foodPaise: number;
  maxPercent: number;
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const approval = useApproval();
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
    return null;
  }

  function save() {
    const why = problem();
    if (why) return setError(why);
    const next: OrderDiscount =
      kind === "percent" ? { kind: "percent", percent: percentValue ?? 0 } : { kind: "amount", paise: amountValue ?? 0 };
    // Above the limit: the manager approves it here with their PIN, then it is saved.
    if (asPercent > maxPercent) return void askManager(next);
    run(() => updateOrderAction({ order_id: orderId, discount: next }), {
      success: "Discount added",
      onSuccess: onDone,
      onError: (message) => setError(message),
      silentError: true,
    });
  }

  async function askManager(next: OrderDiscount) {
    const granted = await approval.request("discount", {
      outletId,
      percent: Math.min(100, Math.ceil(asPercent * 100) / 100),
      amountPaise: next.kind === "amount" ? next.paise : offPaise,
      documentType: "order",
      documentId: orderId,
      summary: `${formatINR(offPaise)} off the food (${limitText(asPercent)}). ${
        maxPercent > 0 ? `Your limit is ${limitText(maxPercent)}.` : "Your role needs a manager for discounts."
      } It covers every bill of this order.`,
    });
    if (!granted) return;
    // From the owner's phone she may approve less than asked.
    const approved = approvedDiscount(next, Math.min(100, Math.ceil(asPercent * 100) / 100), granted);
    run(() => updateOrderDiscountApprovedAction({ order_id: orderId, discount: approved, approval_id: granted.id }), {
      success: `Discount approved by ${granted.approverName}`,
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
          hint={
            maxPercent >= 100
              ? undefined
              : maxPercent > 0
                ? `Your limit is ${limitText(maxPercent)} of the food. More needs a manager's PIN.`
                : "A manager approves discounts with their PIN."
          }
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
            {QUICK_PERCENTS.map((p) => (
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
          {asPercent > maxPercent ? <ShieldCheck aria-hidden /> : null}
          {pending ? "Saving…" : asPercent > maxPercent ? "Ask manager" : "Save discount"}
        </Button>
      </DialogFooter>
      {approval.dialog}
    </form>
  );
}

/** Add, change or remove the order discount (amount or %), within the role's limit. */
export function DiscountDialog({
  orderId,
  outletId,
  discount,
  foodPaise,
  maxPercent,
  disabled,
}: {
  orderId: string;
  outletId: string;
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
            <DiscountForm
              orderId={orderId}
              outletId={outletId}
              discount={discount}
              foodPaise={foodPaise}
              maxPercent={maxPercent}
              onDone={() => setOpen(false)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
