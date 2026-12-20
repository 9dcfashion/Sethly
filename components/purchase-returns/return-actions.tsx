"use client";

import { useState } from "react";
import { Ban, Printer, ReceiptText } from "lucide-react";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cancelPurchaseReturnAction, matchPurchaseReturnAction } from "@/lib/purchase-returns/actions";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

export function PrintButton() {
  return (
    <Button variant="outline" onClick={() => window.print()}>
      <Printer aria-hidden /> Print
    </Button>
  );
}

/**
 * The supplier's credit note arrived: note its number and date. That closes the claim. Its amount is
 * pre-filled with ours; when the supplier rounded it (₹2,000.04 → ₹2,000.00), what is owed follows theirs.
 */
export function MatchCreditNoteDialog({ returnId, today, totalPaise }: { returnId: string; today: string; totalPaise?: number }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [no, setNo] = useState("");
  const [date, setDate] = useState(today);
  const [amount, setAmount] = useState(totalPaise === undefined ? "" : paiseToRupees(totalPaise));
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  const typed = rupeesToPaise(amount);
  const diff = totalPaise !== undefined && typed !== null ? typed - totalPaise : 0;
  const tooFar = Math.abs(diff) > 100;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>
          <ReceiptText aria-hidden /> Credit note received
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Supplier&apos;s credit note</DialogTitle>
          <DialogDescription>Type the number on the credit note the supplier gave you for this. The claim is then closed.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const vendorTotal = totalPaise !== undefined && typed !== null && diff !== 0 && !tooFar ? typed : null;
            run(() => matchPurchaseReturnAction({ id: returnId, credit_note_no: no, credit_note_date: date, vendor_total_paise: vendorTotal }), {
              success: "Credit note noted. The claim is closed.",
              onSuccess: () => {
                setOpen(false);
                router.refresh();
              },
              onError: (_e, fe) => setErrors(fe ?? {}),
            });
          }}
        >
          <Field label="Credit note number" htmlFor="cn-no" error={errors.credit_note_no?.[0]}>
            <Input id="cn-no" value={no} onChange={(e) => setNo(e.target.value)} maxLength={50} autoComplete="off" className="h-11" autoFocus />
          </Field>
          <Field label="Date on it" htmlFor="cn-date" error={errors.credit_note_date?.[0]}>
            <Input id="cn-date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} className="h-11" />
          </Field>
          {totalPaise !== undefined ? (
            <Field
              label="Amount on it"
              htmlFor="cn-amount"
              error={tooFar ? "More than ₹1 away from this debit note: check the items with the supplier." : errors.vendor_total_paise?.[0]}
              hint={diff !== 0 && !tooFar ? `Round-off ${diff > 0 ? "+" : "−"}${formatINR(Math.abs(diff))}: what you owe follows the supplier's figure.` : undefined}
            >
              <MoneyInput id="cn-amount" value={amount} onChange={(e) => setAmount(e.target.value)} className="h-11" />
            </Field>
          ) : null}
          <DialogFooter>
            <Button type="submit" className="h-11" disabled={pending || !no.trim() || tooFar}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Cancel a debit note with a reason. */
export function CancelReturnDialog({ returnId, kind }: { returnId: string; kind: "return" | "shortage" | "rate" }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(kind === "shortage" ? "The goods arrived" : "");
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <Ban aria-hidden /> {kind === "shortage" ? "Goods arrived" : "Cancel debit note"}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{kind === "shortage" ? "The short goods arrived?" : "Cancel this debit note?"}</DialogTitle>
          <DialogDescription>
            {kind === "shortage"
              ? "The claim is cancelled and the goods go into stock now. What you owe the supplier goes back up."
              : "The goods come back into stock and what you owe the supplier goes back up. The number stays used."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => cancelPurchaseReturnAction({ id: returnId, reason }), {
              success: kind === "shortage" ? "Claim cancelled, goods added to stock" : "Debit note cancelled",
              onSuccess: () => {
                setOpen(false);
                router.refresh();
              },
              onError: (message) => setError(message),
            });
          }}
        >
          <Field label="Reason" htmlFor="cancel-reason" error={error}>
            <Input id="cancel-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} className="h-11" autoFocus />
          </Field>
          <DialogFooter>
            <Button type="submit" variant="destructive" className="h-11" disabled={pending || reason.trim().length < 3}>
              {kind === "shortage" ? "Yes, add to stock" : "Cancel debit note"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
