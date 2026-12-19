"use client";

import { useEffect } from "react";
import { AlertTriangle, BookUser } from "lucide-react";
import { creditLimitCheck } from "@/lib/khata/logic";
import type { KhataStatus } from "@/lib/khata/types";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { useKhataStatus } from "./use-khata-status";

export interface KhataLimitState {
  status: KhataStatus;
  over: boolean;
  overByPaise: number;
  /** The business refuses this bill for this user (no override): the save will fail. */
  blocked: boolean;
}

/**
 * Shown at billing (POS, table settle) when part of the bill goes on khata:
 * what the customer owes now, the limit, and a warning when this bill takes
 * them over it. Blocking is done by the database; this only explains it.
 *
 * `onLimit` is the seam for manager approval: it reports whether the bill is
 * over the limit (and refused), so an approval step can be offered.
 */
export function KhataCreditNote({
  customerId,
  phone,
  creditPaise,
  className,
  onLimit,
}: {
  customerId?: string | null;
  phone?: string | null;
  creditPaise: number;
  className?: string;
  onLimit?: (state: KhataLimitState | null) => void;
}) {
  const status = useKhataStatus(customerId, phone);
  const check = status ? creditLimitCheck(status.balancePaise, status.limitPaise, creditPaise) : null;
  const blocked = !!status && !!check?.over && status.blockOverLimit && !status.canOverride;

  useEffect(() => {
    if (!onLimit) return;
    onLimit(status && check ? { status, over: check.over, overByPaise: check.overByPaise, blocked } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- report only when the figures change
  }, [status, check?.over, check?.overByPaise, blocked]);

  if (!status || !check || creditPaise <= 0) return null;
  const advanceUsed = Math.min(status.advancePaise, creditPaise);

  return (
    <div
      className={cn(
        "rounded-lg border px-3 py-2 text-sm",
        check.over ? (blocked ? "border-red-200 bg-red-50 text-red-900" : "border-amber-200 bg-amber-50 text-amber-900") : "bg-muted/50",
        className,
      )}
      role={check.over ? "alert" : "status"}
    >
      <p className="flex items-start gap-2">
        {check.over ? <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> : <BookUser className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />}
        <span className="tabular min-w-0">
          {status.balancePaise > 0 ? (
            <>
              Khata now <span className="font-semibold">{formatINR(status.balancePaise)}</span>
            </>
          ) : status.balancePaise < 0 ? (
            <>
              Advance <span className="font-semibold">{formatINR(-status.balancePaise)}</span>
            </>
          ) : (
            "Khata is clear"
          )}
          {" · after this bill "}
          <span className="font-semibold">{formatINR(Math.max(check.afterPaise, 0))}</span>
          {status.limitPaise !== null ? <> · limit {formatINR(status.limitPaise)}</> : null}
        </span>
      </p>
      {advanceUsed > 0 ? <p className="mt-1 text-xs">{formatINR(advanceUsed)} of their advance is used on this bill.</p> : null}
      {check.over ? (
        <p className="mt-1 font-medium">
          {formatINR(check.overByPaise)} over the limit.{" "}
          {blocked
            ? "The bill will be refused: take that much more now, or ask the owner or a manager to make the bill."
            : status.blockOverLimit
              ? "You may still save it."
              : "Take more now if you can."}
        </p>
      ) : null}
    </div>
  );
}
