"use client";

import { useState } from "react";
import { IndianRupee } from "lucide-react";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { ReceivePaymentDialog } from "./receive-payment-dialog";
import { useKhataStatus } from "./use-khata-status";

/**
 * One line under the customer at the POS: what they owe on khata (or their
 * advance) and a Receive button, so money brought to the counter is taken
 * without leaving the bill. Shows nothing for a customer with a clear khata.
 */
export function KhataPosBadge({
  customerId,
  customerName,
  customerPhone,
  outletId,
  canReceive,
  className,
}: {
  customerId: string;
  customerName: string;
  customerPhone: string | null;
  outletId: string;
  canReceive: boolean;
  className?: string;
}) {
  const [version, setVersion] = useState(0);
  const [open, setOpen] = useState(false);
  const status = useKhataStatus(customerId, null, version);
  if (!status || (status.balancePaise === 0 && status.limitPaise === null)) return null;
  const over = status.limitPaise !== null && status.balancePaise > status.limitPaise;

  return (
    <>
      <div className={cn("flex h-6 items-center justify-between gap-2 text-xs", className)}>
        <span className={cn("tabular truncate", status.balancePaise > 0 ? (over ? "text-destructive" : "text-amber-700") : "text-emerald-700")}>
          {status.balancePaise > 0
            ? `Khata: owes ${formatINR(status.balancePaise)}`
            : status.balancePaise < 0
              ? `Khata: ${formatINR(-status.balancePaise)} advance`
              : "Khata clear"}
          {status.limitPaise !== null ? ` of ${formatINR(status.limitPaise)} limit` : ""}
        </span>
        {canReceive && status.balancePaise > 0 ? (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="inline-flex shrink-0 items-center gap-1 rounded font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <IndianRupee className="size-3.5" aria-hidden /> Receive
          </button>
        ) : null}
      </div>
      {open ? (
        <ReceivePaymentDialog
          open
          onOpenChange={setOpen}
          customerId={customerId}
          customerName={customerName}
          customerPhone={customerPhone}
          outletId={outletId}
          shopName={status.shopName}
          onSaved={() => setVersion((v) => v + 1)}
          refreshOnSave={false}
        />
      ) : null}
    </>
  );
}
