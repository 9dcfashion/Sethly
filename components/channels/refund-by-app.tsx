"use client";

import { useState } from "react";
import { Loader2, Undo2 } from "lucide-react";
import { Field } from "@/components/shared/field";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { refundChannelBillAction } from "@/lib/channels/actions";
import { REFUND_CONDITION_LABELS, type ChannelRefundRow } from "@/lib/channels/types";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

type Condition = ChannelRefundRow["condition"];

const CLAIM_LABELS: Record<ChannelRefundRow["claim_status"], string> = {
  none: "",
  open: "Claim open",
  paid: "Claim paid",
  refused: "Claim refused",
};

/**
 * On a bill from an app or a marketplace: "Refunded by Zomato / Amazon". The app
 * refunded the customer and takes it back from its payout, so the credit note
 * pays nothing out of the shop. Goods go back on the shelf only when they came
 * back fine; damaged goods stay out of stock and a claim can be raised.
 */
export function RefundByApp({
  invoiceId,
  channelName,
  leftPaise,
  food,
  refunds,
}: {
  invoiceId: string;
  channelName: string;
  /** What is still on the bill after earlier credit notes. */
  leftPaise: number;
  /** The bill is food under 9(5): nothing comes back. */
  food: boolean;
  refunds: ChannelRefundRow[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2 grid gap-2">
      {leftPaise > 0 ? (
        <div>
          <Button variant="outline" onClick={() => setOpen(true)}>
            <Undo2 aria-hidden /> Refunded by {channelName}
          </Button>
        </div>
      ) : null}
      {refunds.map((r) => (
        <p key={r.id} className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          Refunded by {channelName}: {REFUND_CONDITION_LABELS[r.condition].toLowerCase()}
          {r.claim_status !== "none" ? (
            <StatusBadge
              tone={r.claim_status === "open" ? "amber" : r.claim_status === "paid" ? "green" : "red"}
              label={`${CLAIM_LABELS[r.claim_status]} ${formatINR(r.claim_status === "paid" ? r.claim_paid_paise : r.claim_paise)}`}
            />
          ) : null}
        </p>
      ))}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          {open ? <RefundForm invoiceId={invoiceId} channelName={channelName} leftPaise={leftPaise} food={food} onDone={() => setOpen(false)} /> : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function RefundForm({
  invoiceId,
  channelName,
  leftPaise,
  food,
  onDone,
}: {
  invoiceId: string;
  channelName: string;
  leftPaise: number;
  food: boolean;
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const [condition, setCondition] = useState<Condition>(food ? "not_returned" : "restocked");
  const [claim, setClaim] = useState("");
  const [reason, setReason] = useState("");
  const options: Condition[] = food ? ["not_returned"] : ["restocked", "damaged", "not_returned"];

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        run(
          () =>
            refundChannelBillAction({
              invoice_id: invoiceId,
              condition,
              reason: reason.trim() || null,
              claim_paise: claim.trim() ? (rupeesToPaise(claim) ?? -1) : 0,
            }),
          { success: (r) => `Credit note ${r.creditNoteNumber}: ${formatINR(r.totalPaise)} refunded by ${channelName}, nothing paid out`, onSuccess: onDone },
        );
      }}
    >
      <DialogHeader>
        <DialogTitle>Refunded by {channelName}</DialogTitle>
        <DialogDescription>
          {channelName} gave the customer {formatINR(leftPaise)} back and takes it from its payout. A credit note is made; no money leaves your shop.
        </DialogDescription>
      </DialogHeader>
      {options.length > 1 ? (
        <div className="grid gap-2" role="radiogroup" aria-label="What came back">
          {options.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={condition === c}
              onClick={() => {
                setCondition(c);
                if (c === "damaged" && !claim) setClaim(String(leftPaise / 100));
              }}
              className={cn("min-h-11 rounded-xl border px-3 py-2 text-left text-sm", condition === c ? "border-navy bg-navy/5 font-semibold" : "hover:bg-muted")}
            >
              {REFUND_CONDITION_LABELS[c]}
            </button>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Food is not put back in stock: its cost stays.</p>
      )}
      {!food ? (
        <Field label="Claim from the app or courier (₹, optional)" htmlFor="refund-claim" hint="For a damaged return or a refund you dispute. It stays open on the Payouts tab.">
          <Input id="refund-claim" inputMode="decimal" className="h-11" value={claim} onChange={(e) => setClaim(e.target.value)} />
        </Field>
      ) : null}
      <Field label="Reason (optional)" htmlFor="refund-reason">
        <Input id="refund-reason" maxLength={200} className="h-11" placeholder={`Refunded by ${channelName} to the customer`} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <DialogFooter>
        <Button type="submit" size="lg" disabled={pending}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          Make the credit note
        </Button>
      </DialogFooter>
    </form>
  );
}
