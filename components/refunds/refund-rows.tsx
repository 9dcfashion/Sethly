"use client";

import { useState } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/dates";
import { GIVE_BACK_LABELS, type GiveBackWay } from "@/lib/exchange/math";
import type { RefundRow } from "@/lib/exchange/types";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { RefundFailedDialog, type RefundFailedContext } from "./refund-failed-dialog";

const FAILABLE = new Set(["upi", "card", "bank_transfer"]);

/** A UPI / card / bank refund that went through and was not paid another way since. */
export function failableRefund(rows: RefundRow[]): RefundRow | null {
  const replaced = new Set(rows.map((r) => r.replacesId).filter(Boolean));
  return [...rows].reverse().find((r) => r.status === "paid" && FAILABLE.has(r.mode) && !replaced.has(r.id)) ?? null;
}

function label(r: RefundRow): string {
  const way = GIVE_BACK_LABELS[r.mode as GiveBackWay] ?? r.mode;
  if (r.mode === "store_credit") return `Store credit${r.storeCreditCode ? ` (code ${r.storeCreditCode})` : ""}`;
  return r.replacesId ? `${way}, instead` : way;
}

/**
 * How a credit note's money went back, with any refund the bank rejected (kept,
 * struck through, with when / who / why) and a button to pay it another way.
 */
export function RefundRows({
  rows: initial,
  context,
  className,
  /** The note's own refund (older notes without rows): lets "refund failed" work on them too. */
  fallback,
}: {
  rows: RefundRow[];
  context: RefundFailedContext | null;
  className?: string;
  fallback?: { mode: string; amountPaise: number } | null;
}) {
  const [rows, setRows] = useState(initial);
  const [open, setOpen] = useState(false);
  const failable = failableRefund(rows) ?? (rows.length === 0 && fallback && FAILABLE.has(fallback.mode) && fallback.amountPaise > 0
    ? ({ id: "", mode: fallback.mode as RefundRow["mode"], amountPaise: fallback.amountPaise } as RefundRow)
    : null);

  return (
    <div className={cn("grid gap-1.5", className)}>
      {rows.length > 0 ? (
        <ul className="grid gap-1 text-sm">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-baseline justify-between gap-x-4">
              <span className={cn(r.status === "failed" && "text-muted-foreground line-through")}>{label(r)}</span>
              <span className={cn("tabular", r.status === "failed" && "text-muted-foreground line-through")}>{formatINR(r.amountPaise)}</span>
              {r.status === "failed" ? (
                <span className="flex w-full items-start gap-1 text-xs text-amber-800">
                  <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
                  Failed{r.failureNote ? `: ${r.failureNote}` : ""}
                  {r.failedAt ? ` · ${formatDateTime(r.failedAt)}` : ""}
                  {r.failedByName ? ` · ${r.failedByName}` : ""}
                </span>
              ) : r.approvedByName || r.reference ? (
                <span className="w-full text-xs text-muted-foreground">
                  {[r.reference ? `Ref ${r.reference}` : null, r.approvedByName ? `Approved by ${r.approvedByName}` : null].filter(Boolean).join(" · ")}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {context && failable ? (
        <>
          <Button type="button" variant="outline" size="sm" className="no-print justify-self-start" onClick={() => setOpen(true)}>
            <RotateCcw aria-hidden /> {GIVE_BACK_LABELS[failable.mode as GiveBackWay] ?? "Refund"} did not go through? Pay another way
          </Button>
          <RefundFailedDialog
            open={open}
            onOpenChange={setOpen}
            refund={failable}
            context={context}
            canStoreCredit={!rows.some((r) => r.mode === "store_credit" && r.status === "paid") && !context.hasStoreCredit}
            onDone={(next) => {
              setRows(next);
              setOpen(false);
            }}
          />
        </>
      ) : null}
    </div>
  );
}
