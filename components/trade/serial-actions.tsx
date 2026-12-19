"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Field, NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { newClientUuid } from "@/lib/pos/uuid";
import { replaceSerialAction, returnSerialAction, setSerialStatusAction } from "@/lib/trade/actions";
import { useAction } from "@/lib/use-action";

const REASONS = ["Dead on arrival", "Display fault", "Not powering on", "Customer did not like it"];

/** Status changes of one piece: faulty, back from the brand, gone. One tap each. */
export function SerialStatusButtons({ serialId, status, canAdjust }: { serialId: string; status: string; canAdjust: boolean }) {
  const { run, pending } = useAction();
  const router = useRouter();
  if (!canAdjust) return null;
  const set = (to: "in_stock" | "defective" | "gone", note: string) =>
    run(() => setSerialStatusAction({ serial_id: serialId, status: to, note }), { success: "Saved", onSuccess: () => router.refresh() });
  return (
    <div className="flex flex-wrap gap-2">
      {status === "in_stock" ? (
        <>
          <Button type="button" variant="outline" disabled={pending} onClick={() => set("defective", "Found faulty")}>
            Mark faulty
          </Button>
          <Button type="button" variant="outline" disabled={pending} onClick={() => set("gone", "Removed from stock")}>
            Remove from stock
          </Button>
        </>
      ) : null}
      {status === "defective" ? (
        <>
          <Button type="button" disabled={pending} onClick={() => set("gone", "Sent back to the brand")}>
            Sent back to the brand
          </Button>
          <Button type="button" variant="outline" disabled={pending} onClick={() => set("in_stock", "Repaired, back in stock")}>
            Repaired: back in stock
          </Button>
        </>
      ) : null}
    </div>
  );
}

/** Take one sold piece back by its serial: a credit note for that piece; a faulty piece is kept apart. */
export function ReturnSerialButton({ serialId, serial }: { serialId: string; serial: string }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [refund, setRefund] = useState<"cash" | "upi" | "card" | "bank_transfer">("cash");
  const [faulty, setFaulty] = useState(false);
  const { run, pending } = useAction();
  const router = useRouter();
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        Take back
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Take back {serial}</DialogTitle>
            <DialogDescription>A credit note is made for this piece and the money goes back to the customer.</DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => returnSerialAction({ serial_id: serialId, reason, refund_mode: refund, defective: faulty }), {
                success: "Taken back: credit note made",
                onSuccess: () => {
                  setOpen(false);
                  router.refresh();
                },
              });
            }}
          >
            <Field label="Reason" htmlFor={`ret-${serialId}`}>
              <Input id={`ret-${serialId}`} autoFocus maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            <div className="flex flex-wrap gap-1.5">
              {REASONS.slice(3).concat(["Changed mind"]).map((r) => (
                <Button key={r} type="button" size="sm" variant="outline" onClick={() => setReason(r)}>
                  {r}
                </Button>
              ))}
            </div>
            <Field label="Money back by" htmlFor={`ret-mode-${serialId}`}>
              <NativeSelect id={`ret-mode-${serialId}`} value={refund} onChange={(e) => setRefund(e.target.value as typeof refund)}>
                <option value="cash">Cash</option>
                <option value="upi">UPI</option>
                <option value="card">Card</option>
                <option value="bank_transfer">Bank transfer</option>
              </NativeSelect>
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={faulty} onChange={(e) => setFaulty(e.target.checked)} />
              It is faulty: keep it apart (not back on sale)
            </label>
            <Button type="submit" disabled={pending || reason.trim().length < 3}>
              Take back
            </Button>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * Dead-on-arrival swap from the bill: scan the new piece, pick a reason. No new bill and no
 * credit note; the bill then shows the new serial and the warranty moves with it.
 */
export function SwapSerialButton({ invoiceItemId, oldSerial }: { invoiceItemId: string; oldSerial: string }) {
  const [open, setOpen] = useState(false);
  const [clientUuid, setClientUuid] = useState(newClientUuid);
  const [newSerial, setNewSerial] = useState("");
  const [reason, setReason] = useState(REASONS[0]);
  const [backInStock, setBackInStock] = useState(false);
  const { run, pending } = useAction();
  const router = useRouter();
  return (
    <>
      <Button type="button" size="sm" onClick={() => setOpen(true)}>
        Swap piece
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Swap {oldSerial}</DialogTitle>
            <DialogDescription>Give the customer another piece of the same model. No new bill, no change in GST.</DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              run(
                () =>
                  replaceSerialAction({
                    client_uuid: clientUuid,
                    invoice_item_id: invoiceItemId,
                    old_serial: oldSerial,
                    new_serial: newSerial,
                    reason,
                    old_goes_to: backInStock ? "in_stock" : "defective",
                  }),
                {
                  success: (r) => `Swapped (${r.number})`,
                  onSuccess: () => {
                    setOpen(false);
                    setNewSerial("");
                    setClientUuid(newClientUuid());
                    router.refresh();
                  },
                },
              );
            }}
          >
            <Field label="New piece" htmlFor={`swap-${invoiceItemId}-${oldSerial}`}>
              <Input
                id={`swap-${invoiceItemId}-${oldSerial}`}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                className="h-11 font-mono"
                placeholder="Scan the serial / IMEI"
                value={newSerial}
                onChange={(e) => setNewSerial(e.target.value)}
              />
            </Field>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Reason">
              {REASONS.slice(0, 3).map((r) => (
                <Button key={r} type="button" size="sm" variant={reason === r ? "default" : "outline"} role="radio" aria-checked={reason === r} onClick={() => setReason(r)}>
                  {r}
                </Button>
              ))}
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={backInStock} onChange={(e) => setBackInStock(e.target.checked)} />
              The old piece is fine: put it back on sale (otherwise it is kept apart for the brand)
            </label>
            <Button type="submit" disabled={pending || newSerial.trim().length < 2}>
              Swap
            </Button>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
