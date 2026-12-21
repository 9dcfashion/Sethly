"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, BookUser, ShieldCheck } from "lucide-react";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { Button } from "@/components/ui/button";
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
 * When the business refuses bills over the limit, "Ask manager" lets a manager
 * approve this one on the spot with their PIN (lib/approvals, kind credit_limit,
 * for this customer up to the khata total shown); the database then lets the
 * bill through once. `onLimit` reports whether the bill is over the limit (and
 * still refused).
 */
export function KhataCreditNote({
  customerId,
  phone,
  creditPaise,
  className,
  onLimit,
  outletId,
  allowance = null,
  orderRef = null,
}: {
  customerId?: string | null;
  phone?: string | null;
  creditPaise: number;
  className?: string;
  onLimit?: (state: KhataLimitState | null) => void;
  /** Where a manager approves a bill over the limit (default: the outlet the user bills at). */
  outletId?: string | null;
  /** Orders (D12): the owner allowed this order's bills to take the khata up to this much (the database applies it). */
  allowance?: { upToPaise: number; byName: string | null } | null;
  /** Orders (D12): the order this bill is made from, so the approver can allow the whole order more from their phone. */
  orderRef?: { id: string; label: string } | null;
}) {
  const status = useKhataStatus(customerId, phone);
  const check = status ? creditLimitCheck(status.balancePaise, status.limitPaise, creditPaise) : null;
  const approval = useApproval();
  const [granted, setGranted] = useState<{ customerId: string; afterPaise: number; by: string } | null>(null);
  // Approved for this customer up to this khata total (a bigger bill asks again).
  const allowed = !!allowance && !!check && check.afterPaise <= allowance.upToPaise;
  const approved = allowed || (!!granted && !!status && !!check && granted.customerId === status.customerId && check.afterPaise <= granted.afterPaise);
  const blocked = !!status && !!check?.over && status.blockOverLimit && !status.canOverride && !approved;
  const approvalOutlet = outletId ?? status?.outletId ?? null;

  async function askManager() {
    if (!status || !check || !approvalOutlet) return;
    const ok = await approval.request("credit_limit", {
      outletId: approvalOutlet,
      amountPaise: check.afterPaise,
      documentType: "customer",
      documentId: status.customerId,
      documentLabel: orderRef ? `${orderRef.label} · ${status.name}`.slice(0, 200) : status.name,
      ...(orderRef ? { documentRef: `sales_order:${orderRef.id}` } : {}),
      summary: `Put ${formatINR(creditPaise)} on ${status.name}'s khata. It goes to ${formatINR(check.afterPaise)}, ${formatINR(check.overByPaise)} over the limit${
        status.limitPaise !== null ? ` of ${formatINR(status.limitPaise)}` : ""
      }.`,
    });
    if (ok) setGranted({ customerId: status.customerId, afterPaise: check.afterPaise, by: ok.approverName });
  }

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
            ? approvalOutlet
              ? "The bill will be refused: take that much more now, or ask a manager to approve it."
              : "The bill will be refused: take that much more now, or ask the owner or a manager to make the bill."
            : approved
              ? null
              : status.blockOverLimit
                ? "You may still save it."
                : "Take more now if you can."}
        </p>
      ) : null}
      {check.over && approved && granted && !allowed ? (
        <p className="mt-1 flex items-center gap-1.5 text-xs font-medium">
          <ShieldCheck className="size-3.5 shrink-0" aria-hidden /> Approved by {granted.by}. You can save the bill.
        </p>
      ) : null}
      {check.over && allowed && allowance ? (
        <p className="tabular mt-1 flex items-center gap-1.5 text-xs font-medium">
          <ShieldCheck className="size-3.5 shrink-0" aria-hidden /> {allowance.byName ?? "The owner"} allowed this order up to {formatINR(allowance.upToPaise)}. You
          can save the bill.
        </p>
      ) : null}
      {blocked && approvalOutlet ? (
        <Button type="button" variant="outline" size="sm" className="mt-2 h-10 bg-background" onClick={() => void askManager()}>
          <ShieldCheck aria-hidden /> Ask manager
        </Button>
      ) : null}
      {approval.dialog}
    </div>
  );
}
