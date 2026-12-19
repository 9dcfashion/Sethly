"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { settleDueAction } from "@/lib/trade/actions";
import { useAction } from "@/lib/use-action";

/**
 * "Received": the amount comes filled in; if the partner paid less (subvention, a fee),
 * type what came and the rest is shown as their charge (the shop's cost). The bill stays as it is.
 */
export function DueReceivedButton({ due }: { due: { id: string; amountPaise: number; partner: string; bill: string } }) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(paiseToRupees(due.amountPaise));
  const [reference, setReference] = useState("");
  const { run, pending } = useAction();
  const router = useRouter();
  const received = rupeesToPaise(amount.trim() || "0");
  const charges = received === null ? null : due.amountPaise - received;

  return (
    <>
      <Button type="button" size="sm" onClick={() => setOpen(true)}>
        Received
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {due.partner} paid for {due.bill}
            </DialogTitle>
            <DialogDescription>Due {formatINR(due.amountPaise)}. Type what actually came in.</DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (received === null || received < 0 || received > due.amountPaise) return;
              run(() => settleDueAction({ due_id: due.id, received_paise: received, reference }), {
                success: "Marked received",
                onSuccess: () => {
                  setOpen(false);
                  router.refresh();
                },
              });
            }}
          >
            <Field label="Received (₹)" htmlFor={`due-${due.id}`} hint={charges !== null && charges > 0 ? `${formatINR(charges)} kept by them (subvention / fee): your finance cost` : undefined}>
              <MoneyInput id={`due-${due.id}`} autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} className="h-11 text-right" />
            </Field>
            <Field label="UTR / reference (optional)" htmlFor={`due-ref-${due.id}`}>
              <Input id={`due-ref-${due.id}`} maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} />
            </Field>
            <Button type="submit" disabled={pending || received === null || received < 0 || received > due.amountPaise}>
              Mark received
            </Button>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
