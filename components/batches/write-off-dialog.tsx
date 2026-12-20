"use client";

import { useState } from "react";
import { Trash2 } from "lucide-react";
import { Field } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { writeOffBatchAction } from "@/lib/batches/actions";
import { formatQty } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/** Throw away an expired batch: the quantity left is filled in; it is logged as wastage (expired). */
export function WriteOffDialog({
  outletId,
  productId,
  productName,
  batchNo,
  batchId,
  left,
  unit,
}: {
  outletId: string;
  productId: string;
  productName: string;
  batchNo: string | null;
  /** The batch itself (wave 2): its stock drops exactly. */
  batchId?: string | null;
  left: string;
  unit: string;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [qty, setQty] = useState(left);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setQty(left);
          setError(null);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Trash2 aria-hidden /> Write off
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Throw away {productName}?</DialogTitle>
          <DialogDescription>
            {batchNo ? `Batch ${batchNo}. ` : ""}About {formatQty(left)} {unit} of it should be left. It is logged as wastage (expired) and comes out of stock.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => writeOffBatchAction({ outlet_id: outletId, product_id: productId, quantity: qty, batch_no: batchNo, batch_id: batchId ?? null }), {
              success: `${productName} written off`,
              onSuccess: () => {
                setOpen(false);
                router.refresh();
              },
              onError: (message) => setError(message),
            });
          }}
        >
          <Field label={`How many (${unit})`} htmlFor={`wo-${productId}`} error={error}>
            <Input id={`wo-${productId}`} value={qty} onChange={(e) => setQty(e.target.value)} inputMode="decimal" autoComplete="off" className="tabular h-11 text-lg" autoFocus />
          </Field>
          <DialogFooter>
            <Button type="submit" variant="destructive" className="h-11" disabled={pending}>
              Write off
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
