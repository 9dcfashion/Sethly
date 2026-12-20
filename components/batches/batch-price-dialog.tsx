"use client";

import { useState } from "react";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { setBatchPriceAction } from "@/lib/batches/actions";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/**
 * Revised MRP of one batch after a GST cut (D09: old MRP ₹119 at 12 % → ₹111.56 at 5 %). The till then
 * charges no more than it for that batch. "From the GST cut" fills old MRP × 105 ÷ 112.
 */
export function BatchPriceDialog({ batchId, batchNo, mrpPaise, salePaise }: { batchId: string; batchNo: string | null; mrpPaise: number | null; salePaise: number | null }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(salePaise ? paiseToRupees(salePaise) : "");
  const paise = rupeesToPaise(value);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          {salePaise ? `Revised ${formatINR(salePaise)}` : "Revised MRP"}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Revised MRP · batch {batchNo ?? ""}</DialogTitle>
          <DialogDescription>{mrpPaise ? `Printed MRP ${formatINR(mrpPaise)}. ` : ""}The till never charges more than this for this batch.</DialogDescription>
        </DialogHeader>
        <Field label="Revised MRP" htmlFor={`bp-${batchId}`}>
          <MoneyInput id={`bp-${batchId}`} className="h-11" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
        </Field>
        {mrpPaise ? (
          <Button type="button" variant="ghost" className="justify-start" onClick={() => setValue(paiseToRupees(Math.round((mrpPaise * 105) / 112)))}>
            From the GST cut 12 % → 5 %: {formatINR(Math.round((mrpPaise * 105) / 112))}
          </Button>
        ) : null}
        <DialogFooter className="gap-2">
          {salePaise ? (
            <Button
              type="button"
              variant="ghost"
              disabled={pending}
              onClick={() => run(() => setBatchPriceAction({ batch_id: batchId, sale_mrp_paise: null }), { success: "Back to the printed MRP", onSuccess: () => (setOpen(false), router.refresh()) })}
            >
              Use printed MRP
            </Button>
          ) : null}
          <Button
            type="button"
            className="h-11"
            disabled={pending || !paise || paise <= 0}
            onClick={() => run(() => setBatchPriceAction({ batch_id: batchId, sale_mrp_paise: paise }), { success: "Revised MRP saved", onSuccess: () => (setOpen(false), router.refresh()) })}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
