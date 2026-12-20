"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { Field } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { batchLabel, batchPricePaise, fefoOrder, isExpired, type PosBatch } from "@/lib/batches/till";
import { istDateString } from "@/lib/dates";
import { formatINR, formatQty } from "@/lib/money";
import { needsPrescription, prescriptionOf, setLineBatch, setLineFulfil, setPrescription, type Prescription } from "@/lib/pos/stock-lines";
import type { CartState, CatalogProduct, PosContext } from "@/lib/pos/types";
import { otherOutletStockAction, type ElsewhereStock } from "@/lib/transfers/elsewhere-actions";
import { cn } from "@/lib/utils";
import type { StockLineExtras } from "./stock-line-info";

/**
 * The POS stock extras in one place (wave 2, stock): pick a batch (expired → manager PIN),
 * "B Vesu has 2 · hand over there", and the prescription for Schedule H items.
 * The POS screen passes `extras` to its line handlers and renders `dialogs`.
 */
export function usePosStock({
  cart,
  setCart,
  byId,
  ctx,
  shortProductIds,
}: {
  cart: CartState;
  setCart: (cart: CartState) => void;
  byId: Map<string, CatalogProduct>;
  ctx: PosContext;
  /** Products on the bill that this outlet does not have enough of. */
  shortProductIds: string[];
}) {
  const approval = useApproval();
  const [batchFor, setBatchFor] = useState<string | null>(null);
  const [rxOpen, setRxOpen] = useState(false);
  // Pay was tapped with a Schedule H medicine and no prescription: after Save, go on to pay.
  const [afterRx, setAfterRx] = useState<(() => void) | null>(null);
  // Set when Save noted the prescription: the pay step it starts (an older render's handler) must not ask again.
  const rxJustNoted = useRef(false);
  const [elsewhere, setElsewhere] = useState<Record<string, ElsewhereStock[]>>({});
  const today = istDateString();

  // Ask once per product when this outlet is short: which other outlet has it (online only).
  const missing = shortProductIds.filter((id) => !(id in elsewhere));
  const missingKey = missing.slice().sort().join(",");
  useEffect(() => {
    if (!missingKey) return;
    let live = true;
    const ids = missingKey.split(",");
    otherOutletStockAction({ outlet_id: ctx.outletId, product_ids: ids })
      .then((r) => {
        if (!live || !r.ok) return;
        setElsewhere((known) => {
          const next = { ...known };
          for (const id of ids) next[id] = r.data.filter((x) => x.productId === id);
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [missingKey, ctx.outletId]);

  const extras: StockLineExtras = {
    hasBatches: (productId) => !!byId.get(productId)?.batches?.length,
    onPickBatch: setBatchFor,
    elsewhere: (productId) => elsewhere[productId] ?? [],
    onFulfil: (key, outlet) => {
      const r = setLineFulfil(cart, key, outlet);
      if (!r.ok) return void toast.error(r.error);
      setCart(r.cart);
      if (outlet) toast.success(`Kept at ${outlet.outletName} for this customer. It comes out of their stock, and they hand it over.`);
    },
    prescription: prescriptionOf(cart),
    onPrescription: () => setRxOpen(true),
  };

  const line = batchFor ? cart.lines.find((l) => l.key === batchFor) : undefined;
  const product = line?.productId ? byId.get(line.productId) : undefined;

  async function pick(batch: PosBatch) {
    if (!line) return;
    let approvalId: string | null = null;
    if (isExpired(batch.expiry, today)) {
      const ok = await approval.request("other", {
        outletId: ctx.outletId,
        documentType: "cart",
        documentRef: cart.clientUuid,
        documentLabel: `${line.name}: expired batch ${batch.batchNo ?? ""}`.slice(0, 200),
        reason: "Sell an expired batch",
        summary: `Sell ${line.name} from batch ${batch.batchNo ?? ""}, expired on ${batch.expiry}.`,
      });
      if (!ok) return;
      approvalId = ok.id;
    }
    const r = setLineBatch(cart, line.key, batch, today, approvalId);
    if (!r.ok) return void toast.error(r.error);
    setCart(r.cart);
    setBatchFor(null);
  }

  const dialogs = (
    <>
      <Dialog open={!!line && !!product} onOpenChange={(open) => !open && setBatchFor(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Which batch?</DialogTitle>
            <DialogDescription>{line?.name}. The one that expires first is picked for you.</DialogDescription>
          </DialogHeader>
          <ul className="grid gap-2">
            {product
              ? fefoOrder(product.batches ?? [], today).map((b) => {
                  const expired = isExpired(b.expiry, today);
                  const price = batchPricePaise(b, line?.unitFactor ?? 1);
                  const current = line?.batch?.id === b.id;
                  return (
                    <li key={b.id}>
                      <button
                        type="button"
                        onClick={() => void pick(b)}
                        className={cn(
                          "flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-3 py-2 text-left text-sm outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50",
                          expired && "border-red-300 bg-red-50",
                          current && "border-primary ring-1 ring-primary",
                        )}
                      >
                        <span className="font-medium">{batchLabel(b)}</span>
                        <span className="text-muted-foreground">{formatQty(b.remaining)} left</span>
                        {price !== null ? <span className="tabular ml-auto">MRP {formatINR(price)}</span> : null}
                        {expired ? <span className="basis-full text-xs font-medium text-red-700">Expired. A pharmacist or manager must approve with a PIN.</span> : null}
                      </button>
                    </li>
                  );
                })
              : null}
          </ul>
        </DialogContent>
      </Dialog>
      <PrescriptionDialog
        open={rxOpen}
        onOpenChange={(open) => {
          setRxOpen(open);
          if (!open) setAfterRx(null);
        }}
        initial={prescriptionOf(cart)}
        onSave={(rx) => {
          setCart(setPrescription(cart, rx));
          setRxOpen(false);
          const next = afterRx;
          setAfterRx(null);
          // Only with a prescription noted: "Remove" or an empty form stays on the bill.
          if (next && rx && [rx.doctor, rx.reg_no, rx.patient].some((v) => v.trim() !== "")) {
            rxJustNoted.current = true;
            setTimeout(next, 0);
          }
        }}
      />
      {approval.dialog}
    </>
  );

  /**
   * Before paying: a Schedule H medicine with no prescription noted opens the prescription first, and
   * Save goes on to pay. True when it did (the caller stops there).
   */
  function askPrescriptionFirst(then: () => void): boolean {
    if (rxJustNoted.current) {
      rxJustNoted.current = false;
      return false;
    }
    if (!needsPrescription(cart)) return false;
    setAfterRx(() => then);
    setRxOpen(true);
    toast.info("A prescription medicine is on the bill: note the doctor and the patient first.");
    return true;
  }

  return { extras, dialogs, askPrescriptionFirst };
}

function PrescriptionDialog({
  open,
  onOpenChange,
  initial,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: Partial<Prescription> | null;
  onSave: (rx: Prescription | null) => void;
}) {
  const [rx, setRx] = useState<Prescription>({ doctor: "", reg_no: "", patient: "", rx_no: "" });
  const [shown, setShown] = useState(false);
  if (open && !shown) {
    setShown(true);
    setRx({ doctor: initial?.doctor ?? "", reg_no: initial?.reg_no ?? "", patient: initial?.patient ?? "", rx_no: initial?.rx_no ?? "" });
  }
  if (!open && shown) setShown(false);
  const field = (key: keyof Prescription, label: string, max: number) => (
    <Field label={label} htmlFor={`rx-${key}`}>
      <Input id={`rx-${key}`} className="h-11" maxLength={max} autoComplete="off" value={rx[key]} onChange={(e) => setRx({ ...rx, [key]: e.target.value })} />
    </Field>
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Prescription</DialogTitle>
          <DialogDescription>For Schedule H medicines: kept with the bill in the prescription register.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            onSave(rx);
          }}
        >
          {field("doctor", "Doctor", 120)}
          <div className="grid grid-cols-2 gap-2">
            {field("reg_no", "Doctor's reg. no.", 40)}
            {field("rx_no", "Rx no. (optional)", 40)}
          </div>
          {field("patient", "Patient", 120)}
          <DialogFooter className="gap-2">
            {initial ? (
              <Button type="button" variant="ghost" onClick={() => onSave(null)}>
                Remove
              </Button>
            ) : null}
            <Button type="submit" className="h-11">
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
