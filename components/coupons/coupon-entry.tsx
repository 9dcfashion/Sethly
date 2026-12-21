"use client";

import { useState } from "react";
import { TicketPercent, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { checkCouponAction, type CheckedCoupon } from "@/lib/coupons/actions";
import { normaliseCouponCode } from "@/lib/coupons/engine";
import { formatINR } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

/**
 * "Coupon code [LOYAL50] Apply" at the till (table settle screen and POS). Typing the code and
 * Enter, or scanning it (a scanner types the code and Enter), applies it in one step. Once
 * applied it shows "Coupon LOYAL50 −₹50.00" with a Remove button, or why it gives nothing yet
 * ("Add ₹35 more …"). The server looks the code up (dates, outlet, uses) and checks it again
 * when the bill is saved.
 */
export function CouponEntry({
  outletId,
  where,
  applied,
  onApplied,
  onRemove,
  customer,
  disabled,
  className,
}: {
  outletId: string;
  /** "cafe" on table bills, "shop" on counter bills. */
  where: "shop" | "cafe";
  /** The coupon on the bill: its code, what it takes off now (0 when below its minimum), and why not. */
  applied: { code: string; paise: number; problem: string | null } | null;
  onApplied: (coupon: CheckedCoupon) => void;
  onRemove: () => void;
  /** Who the customer is, when known (for "once per customer" coupons). */
  customer?: { id?: string | null; phone?: string | null } | null;
  disabled?: boolean;
  className?: string;
}) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { run, pending } = useAction();

  function apply() {
    const typed = normaliseCouponCode(code);
    if (!typed || pending) return;
    setError(null);
    run(
      () =>
        checkCouponAction({
          code: typed,
          outlet_id: outletId,
          where,
          customer_id: customer?.id ?? null,
          phone: customer?.phone ?? null,
        }),
      {
        silentError: true,
        onSuccess: (coupon) => {
          setCode("");
          onApplied(coupon);
        },
        onError: (message) => setError(message),
      },
    );
  }

  if (applied) {
    return (
      <div className={cn("grid gap-1", className)}>
        <div className="flex min-h-9 items-center justify-between gap-3">
          <p className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
            <TicketPercent className="size-4 shrink-0 text-emerald-700" aria-hidden />
            <span className="truncate">
              Coupon <span className="font-medium text-foreground">{applied.code}</span>
            </span>
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" variant="ghost" size="sm" className="h-9 px-2 text-muted-foreground" onClick={onRemove} disabled={disabled}>
              <X aria-hidden /> Remove
            </Button>
            <span className={cn("tabular text-sm", applied.paise > 0 ? "text-emerald-700" : "text-muted-foreground")}>
              {applied.paise > 0 ? `−${formatINR(applied.paise)}` : formatINR(0)}
            </span>
          </div>
        </div>
        {applied.problem ? (
          <p className="text-xs text-amber-700" role="status">
            {applied.problem}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className={cn("grid gap-1", className)}>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        <label htmlFor={`coupon-${where}`} className="sr-only">
          Coupon code
        </label>
        <div className="relative min-w-0 flex-1">
          <TicketPercent className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            id={`coupon-${where}`}
            value={code}
            onChange={(e) => {
              setCode(e.target.value.toUpperCase());
              setError(null);
            }}
            placeholder="Coupon code"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={30}
            className="h-10 pl-8 uppercase placeholder:normal-case"
            disabled={disabled}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `coupon-${where}-error` : undefined}
          />
        </div>
        <Button type="submit" variant="outline" className="h-10" disabled={disabled || pending || !normaliseCouponCode(code)}>
          {pending ? "Checking…" : "Apply"}
        </Button>
      </form>
      {error ? (
        <p id={`coupon-${where}-error`} className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
