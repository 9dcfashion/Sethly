"use client";

import { useRef, useState } from "react";
import { IndianRupee, Trash2 } from "lucide-react";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { formatDate } from "@/lib/dates";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { payVendorAction, removeSupplierPaymentAction } from "@/lib/supplier-ledger/actions";
import { allocateOldestFirst, balanceOf, type OpenBill } from "@/lib/supplier-ledger/ledger";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { PURCHASE_PAYMENT_MODES, PURCHASE_PAYMENT_MODE_LABELS, type PurchasePaymentMode } from "@/lib/validation/purchases";

/**
 * "Paid the supplier ₹5,000": one amount, the app settles the oldest bills
 * first and shows which before you save. The full amount due is filled in.
 */
export function PayVendorDialog({
  vendorId,
  vendorName,
  openBills,
  today,
}: {
  vendorId: string;
  vendorName: string;
  openBills: OpenBill[];
  today: string;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const due = openBills.reduce((sum, b) => sum + balanceOf(b), 0);
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(paiseToRupees(due));
  const [mode, setMode] = useState<PurchasePaymentMode>("upi");
  const [date, setDate] = useState(today);
  const [reference, setReference] = useState("");
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  const requestId = useRef<string | null>(null);

  const paise = rupeesToPaise(amount);
  const tooMuch = paise !== null && paise > due;
  const plan = paise !== null && paise > 0 && !tooMuch ? allocateOldestFirst(openBills, paise) : [];
  const byId = new Map(openBills.map((b) => [b.id, b]));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setAmount(paiseToRupees(due));
          setErrors({});
          requestId.current = null;
        }
      }}
    >
      <DialogTrigger asChild>
        <Button disabled={due <= 0}>
          <IndianRupee aria-hidden /> Pay supplier
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Pay {vendorName}</DialogTitle>
          <DialogDescription>You owe {formatINR(due)}. The oldest bills are settled first.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            requestId.current ??= newClientUuid();
            run(() => payVendorAction({ client_uuid: requestId.current, vendor_id: vendorId, amount, mode, paid_on: date, reference }), {
              success: (r) => `Paid ${formatINR(r.settled.reduce((s, x) => s + x.amount_paise, 0))}: ${r.settled.length} ${r.settled.length === 1 ? "bill" : "bills"} settled`,
              onSuccess: () => {
                requestId.current = null;
                setOpen(false);
                router.refresh();
              },
              onError: (_m, fe) => setErrors(fe ?? {}),
            });
          }}
        >
          <Field label="Amount paid" htmlFor="pay-amount" error={errors.amount?.[0] ?? (tooMuch ? `That is more than the ${formatINR(due)} you owe` : null)}>
            <MoneyInput id="pay-amount" value={amount} onChange={(e) => setAmount(e.target.value)} onFocus={(e) => e.currentTarget.select()} className="h-12 text-lg font-semibold" autoFocus />
          </Field>
          <div role="radiogroup" aria-label="Paid by" className="flex flex-wrap gap-1.5">
            {PURCHASE_PAYMENT_MODES.map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mode === m}
                onClick={() => setMode(m)}
                className={cn(
                  "min-h-10 rounded-lg border px-3 text-sm",
                  mode === m ? "border-primary bg-primary/10 font-medium text-primary" : "bg-background text-muted-foreground hover:bg-muted",
                )}
              >
                {PURCHASE_PAYMENT_MODE_LABELS[m]}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Paid on" htmlFor="pay-date" error={errors.paid_on?.[0]}>
              <Input id="pay-date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} className="h-11" />
            </Field>
            <Field label="Reference" htmlFor="pay-ref" hint="UTR or cheque no.">
              <Input id="pay-ref" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} autoComplete="off" className="h-11" />
            </Field>
          </div>
          {plan.length > 0 ? (
            <div className="rounded-lg border bg-muted/40 p-2 text-sm">
              <p className="mb-1 text-xs font-medium text-muted-foreground">This settles</p>
              <ul className="grid gap-0.5">
                {plan.map((p) => {
                  const bill = byId.get(p.billId);
                  const full = bill ? p.amountPaise >= balanceOf(bill) : false;
                  return (
                    <li key={p.billId} className="tabular flex justify-between gap-2">
                      <span className="truncate">
                        {bill?.vendor_invoice_number ?? "Bill"}
                        {bill?.vendor_invoice_date ? <span className="text-muted-foreground"> · {formatDate(bill.vendor_invoice_date)}</span> : null}
                      </span>
                      <span>
                        {formatINR(p.amountPaise)} {full ? <span className="text-emerald-700">in full</span> : <span className="text-amber-700">part</span>}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="submit" className="h-11" disabled={pending || paise === null || paise <= 0 || tooMuch}>
              Save payment
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RemoveSupplierPaymentButton({ id, vendorId, label }: { id: string; vendorId: string; label: string }) {
  const router = useRouter();
  const { run } = useAction();
  return (
    <ConfirmDialog
      trigger={
        <Button variant="ghost" size="icon" aria-label={`Remove payment ${label}`}>
          <Trash2 aria-hidden />
        </Button>
      }
      title="Remove this payment?"
      description={`The ${label} payment comes off every bill it settled. Use this only for a payment entered by mistake.`}
      confirmLabel="Remove payment"
      destructive
      onConfirm={() =>
        run(() => removeSupplierPaymentAction({ id, vendor_id: vendorId }), {
          success: "Payment removed",
          onSuccess: () => router.refresh(),
        })
      }
    />
  );
}
