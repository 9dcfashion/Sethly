"use client";

import { useState } from "react";
import { ShieldCheck, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field } from "@/components/shared/field";
import { Input } from "@/components/ui/input";
import { approvalLinesOf } from "@/lib/controls/line-approval";
import { formatINR } from "@/lib/money";
import { discountLimitFor, discountNote, isDiscountSet, proposedDiscountPaise, proposedDiscountPercent, type CartSummary } from "@/lib/pos/cart";
import type { CartDiscountApproval, CartState, Discount, PosContext } from "@/lib/pos/types";
import { DiscountKindToggle, discountInputValue, parseDiscountInput } from "./cart-lines";

function DiscountForm({
  cart,
  summary,
  ctx,
  onApply,
  onApplyLines,
  onClose,
}: {
  cart: CartState;
  summary: CartSummary;
  ctx: PosContext;
  onApply: (discount: Discount, approval?: CartDiscountApproval) => string | null;
  /** The owner approved it for some lines only ("bakery items only"). */
  onApplyLines?: (lineKeys: string[], percent: number, approval: CartDiscountApproval) => string | null;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<Discount["kind"]>(isDiscountSet(cart.billDiscount) ? cart.billDiscount.kind : "percent");
  const [text, setText] = useState(discountInputValue(cart.billDiscount));
  const [error, setError] = useState<string | null>(null);
  // Over the limit: the discount waiting for a manager's PIN, and how much of the bill it is.
  const [overLimit, setOverLimit] = useState<{ discount: Discount; percent: number } | null>(null);
  const approval = useApproval();
  const lineDiscounts = summary.lineDiscountsPaise.reduce((a, b) => a + b, 0);
  const limit = discountLimitFor(cart, ctx);

  function apply(discount: Discount | null) {
    if (!discount) return setError("Enter a valid discount");
    const problem = onApply(discount);
    if (problem) {
      const percent = isDiscountSet(discount) ? proposedDiscountPercent(cart, discount, ctx) : 0;
      setOverLimit(percent > limit.maxPercent ? { discount, percent } : null);
      return setError(problem);
    }
    onClose();
  }

  // remote: "Ask on their phone" in one tap (D23: the manager is away); otherwise the PIN pad here.
  async function askManager(remote = false) {
    if (!overLimit) return;
    // The manager approves a % AND the rupees it comes to now; items added later that push it higher need a new approval.
    const amountPaise = proposedDiscountPaise(cart, overLimit.discount, ctx);
    const granted = await approval.request("discount", {
      outletId: ctx.outletId,
      percent: overLimit.percent,
      amountPaise,
      documentType: "cart",
      documentRef: cart.clientUuid,
      documentLabel: `POS bill, ${formatINR(summary.totals.subtotalPaise)}`,
      summary: `${overLimit.percent}% off this bill (${formatINR(amountPaise)} before tax, on ${formatINR(summary.totals.subtotalPaise)}). Your limit is ${limit.maxPercent}%.`,
      lines: approvalLinesOf(cart),
      startRemote: remote,
    });
    if (!granted) return;
    // The owner may approve less, or only some items (from her phone): use what she approved.
    const percent = granted.percent !== null && granted.percent < overLimit.percent ? granted.percent : overLimit.percent;
    const cap = granted.amountPaise ?? amountPaise;
    const approved: CartDiscountApproval = { id: granted.id, percent, approverName: granted.approverName, amountPaise: cap };
    let problem: string | null;
    if (granted.lineKeys && granted.lineKeys.length > 0 && onApplyLines) {
      problem = onApplyLines(granted.lineKeys, percent, approved);
    } else if (percent < overLimit.percent) {
      problem = onApply(overLimit.discount.kind === "amount" ? { kind: "amount", paise: cap } : { kind: "percent", percent }, approved);
    } else {
      problem = onApply(overLimit.discount, approved);
    }
    if (problem) return setError(problem);
    if (granted.lineKeys?.length || percent < overLimit.percent) {
      toast.success(`${granted.approverName} approved ${percent}%${granted.lineKeys?.length ? " on some items" : ""} (up to ${formatINR(cap)})`);
    }
    onClose();
  }

  // The bill grew past what the manager approved: ask again for the same % on the same items
  // (typing the % again would add a bill discount on top of the approved item discounts).
  const prev = cart.discountApproval;
  const capExceeded = !!prev && typeof prev.amountPaise === "number" && summary.limitDiscountPaise > prev.amountPaise;
  async function askAgain(remote = false) {
    if (!prev) return;
    const keys = cart.lines.filter((_, i) => (summary.lineDiscountsPaise[i] ?? 0) > 0).map((l) => l.key);
    const amountPaise = summary.limitDiscountPaise;
    const granted = await approval.request("discount", {
      outletId: ctx.outletId,
      percent: prev.percent,
      amountPaise,
      documentType: "cart",
      documentRef: cart.clientUuid,
      documentLabel: `POS bill, ${formatINR(summary.totals.subtotalPaise)}`,
      summary: `Again: the ${prev.percent}% ${prev.approverName} approved now comes to ${formatINR(amountPaise)} (the bill grew to ${formatINR(summary.totals.subtotalPaise)}; approved up to ${formatINR(prev.amountPaise ?? 0)}).`,
      lines: approvalLinesOf(cart).filter((l) => keys.length === 0 || keys.includes(l.key)),
      startRemote: remote,
    });
    if (!granted) return;
    const percent = granted.percent !== null && granted.percent < prev.percent ? granted.percent : prev.percent;
    const approved: CartDiscountApproval = { id: granted.id, percent, approverName: granted.approverName, amountPaise: granted.amountPaise ?? amountPaise };
    const lineKeys = granted.lineKeys?.length ? granted.lineKeys : keys;
    const problem = lineKeys.length > 0 && onApplyLines ? onApplyLines(lineKeys, percent, approved) : onApply({ kind: "percent", percent }, approved);
    if (problem) return setError(problem);
    onClose();
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        apply(parseDiscountInput(text, kind));
      }}
    >
      <Field
        label={kind === "percent" ? "Discount on the whole bill (%)" : "Discount on the whole bill (₹)"}
        htmlFor="pos-bill-discount"
        error={error}
        hint={
          cart.discountApproval
            ? `${cart.discountApproval.approverName} approved up to ${cart.discountApproval.percent}% on this bill.`
            : limit.canDiscount
              ? `Your limit is ${limit.maxPercent}% of the bill, counting discounts on items too. More needs a manager's PIN.`
              : "A manager approves discounts with their PIN."
        }
      >
        <div className="flex items-center gap-1.5">
          <Input
            id="pos-bill-discount"
            autoFocus
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            value={text}
            onFocus={(e) => e.target.select()}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
              setOverLimit(null);
            }}
            className="tabular h-10 text-right text-lg"
          />
          <DiscountKindToggle
            kind={kind}
            label="Bill discount"
            onChange={(next) => {
              setKind(next);
              setText("");
              setError(null);
            }}
          />
        </div>
      </Field>
      <dl className="grid grid-cols-2 gap-y-1 text-sm text-muted-foreground">
        <dt>Subtotal</dt>
        <dd className="tabular text-right">{formatINR(summary.totals.subtotalPaise)}</dd>
        <dt>Discounts on items</dt>
        <dd className="tabular text-right">{formatINR(lineDiscounts)}</dd>
        <dt>Total discount now</dt>
        <dd className="tabular text-right">
          {formatINR(summary.totals.discountPaise)} ({discountNote(summary)})
        </dd>
      </dl>
      {capExceeded && prev && !overLimit ? (
        <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
          <Button type="button" variant="outline" className="h-11 border-saffron text-[#b85f00]" onClick={() => void askAgain(true)}>
            <Smartphone aria-hidden />
            Ask again on their phone: {prev.percent}% on the same items ({formatINR(summary.limitDiscountPaise)} now)
          </Button>
          <Button type="button" variant="ghost" className="h-11" onClick={() => void askAgain(false)}>
            <ShieldCheck aria-hidden /> PIN here
          </Button>
        </div>
      ) : null}
      {overLimit ? (
        <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
          <Button type="button" variant="outline" className="h-11 border-saffron text-[#b85f00]" onClick={() => void askManager(true)}>
            <Smartphone aria-hidden />
            Ask on their phone: {overLimit.percent}%
          </Button>
          <Button type="button" variant="ghost" className="h-11" onClick={() => void askManager(false)}>
            <ShieldCheck aria-hidden /> Manager&apos;s PIN here
          </Button>
        </div>
      ) : null}
      {approval.dialog}
      <DialogFooter>
        {isDiscountSet(cart.billDiscount) ? (
          <Button type="button" variant="outline" onClick={() => apply({ kind: "amount", paise: 0 })}>
            Remove discount
          </Button>
        ) : null}
        <Button type="submit">Apply discount</Button>
      </DialogFooter>
    </form>
  );
}

/** Bill-level discount (F8), as an amount or a percentage, checked against the role's limit. */
export function DiscountDialog({
  open,
  onOpenChange,
  onClosed,
  ...form
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After closing. Return false to let focus go back to the button that opened it (phones). */
  onClosed: () => boolean | void;
  cart: CartState;
  summary: CartSummary;
  ctx: PosContext;
  onApply: (discount: Discount, approval?: CartDiscountApproval) => string | null;
  onApplyLines?: (lineKeys: string[], percent: number, approval: CartDiscountApproval) => string | null;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={(e) => {
          if (onClosed() !== false) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Bill discount</DialogTitle>
          <DialogDescription>Spread across all items before tax is worked out.</DialogDescription>
        </DialogHeader>
        {open ? <DiscountForm {...form} onClose={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}
