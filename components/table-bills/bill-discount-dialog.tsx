"use client";

import { useState } from "react";
import { Percent, ShieldCheck } from "lucide-react";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { approvedDiscount } from "@/lib/controls/types";
import { updateOrderDiscountApprovedAction } from "@/lib/approvals/actions";
import { discountPercent, percentOf } from "@/lib/gst";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { updateOrderAction } from "@/lib/restaurant/actions";
import type { OrderDiscount } from "@/lib/restaurant/types";
import { rupeesInput } from "@/lib/settle/payments";
import { setBillDiscountAction, setBillDiscountApprovedAction } from "@/lib/table-bills/actions";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

type Kind = OrderDiscount["kind"];
type Scope = "bill" | "order";

const QUICK_PERCENTS = [5, 10, 15, 20];

function limitText(percent: number): string {
  return `${Number(percent.toFixed(2))}%`;
}

/**
 * Discount on a split order: on the bill on screen only (family B's 10 %), or
 * on the whole order as before. A bill's own discount replaces the order
 * discount on that bill. The role's limit applies to either.
 *
 * Above the limit, with `outletId`, the button becomes "Ask manager": the
 * manager approves it on this screen with their PIN (lib/approvals, kind
 * discount for the order) and it is saved. `onOverLimit` (without outletId)
 * only reports it.
 */
export function BillDiscountDialog({
  orderId,
  billNo,
  billDiscount,
  orderDiscount,
  billFoodPaise,
  orderFoodPaise,
  maxPercent,
  wholeOrderAllowed,
  outletId,
  onOverLimit,
}: {
  orderId: string;
  billNo: number;
  /** The order's outlet: a discount above the limit is approved there by a manager's PIN. */
  outletId?: string;
  /** This bill's own discount, if it has one. */
  billDiscount: OrderDiscount | null;
  orderDiscount: OrderDiscount | null;
  /** Food value of this bill before discount. */
  billFoodPaise: number;
  /** Food value of the whole order before discount. */
  orderFoodPaise: number;
  maxPercent: number;
  /** The order discount may still change (no bill is paid yet). */
  wholeOrderAllowed: boolean;
  onOverLimit?: (request: { scope: Scope; discount: OrderDiscount; percent: number }) => void;
}) {
  const [open, setOpen] = useState(false);
  const current = billDiscount ?? orderDiscount;
  return (
    <>
      <Button type="button" variant="outline" size="sm" className="h-9" onClick={() => setOpen(true)}>
        {current ? "Change" : "Add"}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Discount</DialogTitle>
            <DialogDescription>On bill {billNo} only, or on the whole order. Whoever takes the payment needs a discount limit at least this high.</DialogDescription>
          </DialogHeader>
          {open ? (
            <DiscountForm
              orderId={orderId}
              billNo={billNo}
              billDiscount={billDiscount}
              orderDiscount={orderDiscount}
              billFoodPaise={billFoodPaise}
              orderFoodPaise={orderFoodPaise}
              maxPercent={maxPercent}
              wholeOrderAllowed={wholeOrderAllowed}
              outletId={outletId}
              onOverLimit={onOverLimit}
              onDone={() => setOpen(false)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function DiscountForm({
  orderId,
  billNo,
  billDiscount,
  orderDiscount,
  billFoodPaise,
  orderFoodPaise,
  maxPercent,
  wholeOrderAllowed,
  outletId,
  onOverLimit,
  onDone,
}: {
  orderId: string;
  billNo: number;
  billDiscount: OrderDiscount | null;
  orderDiscount: OrderDiscount | null;
  billFoodPaise: number;
  orderFoodPaise: number;
  maxPercent: number;
  wholeOrderAllowed: boolean;
  outletId?: string;
  onOverLimit?: (request: { scope: Scope; discount: OrderDiscount; percent: number }) => void;
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const approval = useApproval();
  const [scope, setScope] = useState<Scope>(billDiscount || !orderDiscount || !wholeOrderAllowed ? "bill" : "order");
  const start = scope === "bill" ? billDiscount : orderDiscount;
  const [kind, setKind] = useState<Kind>(start?.kind ?? "percent");
  const [value, setValue] = useState(start?.kind === "amount" ? rupeesInput(start.paise) : start?.kind === "percent" ? String(start.percent) : "");
  const [error, setError] = useState<string | null>(null);

  const foodPaise = scope === "bill" ? billFoodPaise : orderFoodPaise;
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
  const existing = scope === "bill" ? billDiscount : orderDiscount;

  function next(): OrderDiscount {
    return kind === "percent" ? { kind: "percent", percent: percentValue ?? 0 } : { kind: "amount", paise: amountValue ?? 0 };
  }

  function problem(): { message: string; overLimit: boolean } | null {
    if (kind === "percent") {
      if (percentValue === null || !Number.isFinite(percentValue) || percentValue <= 0 || percentValue > 100) {
        return { message: "Enter a percentage between 0 and 100", overLimit: false };
      }
      if (!/^\d{1,3}(\.\d{1,2})?$/.test(text)) return { message: "Use at most 2 decimals", overLimit: false };
    } else {
      if (amountValue === null || amountValue <= 0) return { message: "Enter the discount amount", overLimit: false };
      if (amountValue > foodPaise) return { message: `The discount cannot be more than the food, ${formatINR(foodPaise)}`, overLimit: false };
    }
    if (asPercent > maxPercent) {
      return {
        message:
          maxPercent > 0
            ? `That is more than your limit of ${limitText(maxPercent)}. Ask a manager for a bigger discount.`
            : "Your role cannot give discounts. Ask a manager.",
        overLimit: true,
      };
    }
    return null;
  }

  function save(discount: OrderDiscount | null) {
    const action =
      scope === "bill"
        ? () => setBillDiscountAction({ order_id: orderId, bill_no: billNo, discount })
        : () => updateOrderAction({ order_id: orderId, discount });
    run(action, {
      success: discount ? (scope === "bill" ? `Discount added to bill ${billNo}` : "Discount added") : "Discount removed",
      onSuccess: onDone,
      onError: (message) => setError(message),
      silentError: true,
    });
  }

  async function askManager(discount: OrderDiscount) {
    if (!outletId) return;
    const granted = await approval.request("discount", {
      outletId,
      percent: Math.min(100, Math.ceil(asPercent * 100) / 100),
      amountPaise: discount.kind === "amount" ? discount.paise : offPaise,
      documentType: "order",
      documentId: orderId,
      documentLabel: scope === "bill" ? `Bill ${billNo}` : null,
      summary: `${formatINR(offPaise)} off ${scope === "bill" ? `bill ${billNo}'s food` : "the food"} (${limitText(asPercent)}). ${
        maxPercent > 0 ? `Your limit is ${limitText(maxPercent)}.` : "Your role needs a manager for discounts."
      }`,
    });
    if (!granted) return;
    // From the owner's phone she may approve less than asked.
    const approved = approvedDiscount(discount, Math.min(100, Math.ceil(asPercent * 100) / 100), granted);
    const action =
      scope === "bill"
        ? () => setBillDiscountApprovedAction({ order_id: orderId, bill_no: billNo, discount: approved, approval_id: granted.id })
        : () => updateOrderDiscountApprovedAction({ order_id: orderId, discount: approved, approval_id: granted.id });
    run(action, {
      success: `Discount approved by ${granted.approverName}`,
      onSuccess: onDone,
      onError: (message) => setError(message),
      silentError: true,
    });
  }

  function submit() {
    const why = problem();
    if (why) {
      // Above the limit: the manager approves it here with their PIN, then it is saved.
      if (why.overLimit && outletId) return void askManager(next());
      setError(why.message);
      if (why.overLimit && onOverLimit) onOverLimit({ scope, discount: next(), percent: asPercent });
      return;
    }
    save(next());
  }

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="grid gap-4"
    >
      <fieldset disabled={pending} className="grid gap-4">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1" role="radiogroup" aria-label="Discount on">
          {(["bill", "order"] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={scope === s}
              disabled={s === "order" && !wholeOrderAllowed}
              onClick={() => {
                setScope(s);
                const d = s === "bill" ? billDiscount : orderDiscount;
                setKind(d?.kind ?? "percent");
                setValue(d?.kind === "amount" ? rupeesInput(d.paise) : d?.kind === "percent" ? String(d.percent) : "");
                setError(null);
              }}
              className={cn(
                "h-11 rounded-md text-sm font-semibold transition-colors disabled:opacity-50",
                scope === s ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {s === "bill" ? `Bill ${billNo} only` : "Whole order"}
            </button>
          ))}
        </div>
        {!wholeOrderAllowed ? <p className="-mt-2 text-xs text-muted-foreground">A bill of this order is paid, so the whole-order discount cannot change.</p> : null}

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
          htmlFor="bill-discount"
          error={error}
          hint={maxPercent > 0 && maxPercent < 100 ? `Your limit is ${limitText(maxPercent)} of the food.` : undefined}
        >
          {kind === "percent" ? (
            <div className="relative">
              <Input
                id="bill-discount"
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
              id="bill-discount"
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
            {QUICK_PERCENTS.filter((p) => p <= Math.max(maxPercent, onOverLimit || outletId ? 100 : 0)).map((p) => (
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
                {scope === "bill" ? `bill ${billNo}'s food` : "the food"} ({formatINR(foodPaise)}){kind === "amount" ? `, ${limitText(asPercent)}` : ""}, before GST.
              </span>
            </>
          ) : (
            <span className="text-muted-foreground">The discount comes off the food before GST. Free dishes and the service charge are not discounted.</span>
          )}
        </p>
      </fieldset>

      <DialogFooter className="gap-2 sm:justify-between">
        {existing ? (
          <Button type="button" variant="destructive" className="h-11" disabled={pending} onClick={() => save(null)}>
            Remove discount
          </Button>
        ) : (
          <span />
        )}
        <Button type="submit" variant="brand" className="h-11 min-w-36" disabled={pending}>
          {outletId && asPercent > maxPercent ? <ShieldCheck aria-hidden /> : null}
          {pending ? "Saving…" : outletId && asPercent > maxPercent ? "Ask manager" : "Save discount"}
        </Button>
      </DialogFooter>
      {approval.dialog}
    </form>
  );
}
