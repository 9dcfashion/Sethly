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
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import {
  discountLimitFor,
  discountNote,
  isDiscountSet,
  proposedDiscountPaise,
  proposedDiscountPercent,
  setBillDiscount,
  type CartSummary,
} from "@/lib/pos/cart";
import { discountForTotal, formatRoundFigure } from "@/lib/pos/round-figure";
import type { CartDiscountApproval, CartState, Discount, PosContext } from "@/lib/pos/types";
import { DiscountKindToggle, discountInputValue, parseDiscountInput } from "./cart-lines";
import { RoundFigureChips } from "./round-figure-chips";

/** "discount": a % or ₹ off the bill (F8). "total": the customer pays a round figure (F7). */
export type DiscountMode = "discount" | "total";

/** A round figure for the input box: 124000 → "1240", 123950 → "1239.50". */
function totalInputValue(paise: number): string {
  return paise % 100 === 0 ? String(paise / 100) : paiseToRupees(paise);
}

function DiscountForm({
  cart,
  summary,
  ctx,
  mode,
  presetTotalPaise,
  onApply,
  onApplyLines,
  onClose,
}: {
  cart: CartState;
  summary: CartSummary;
  ctx: PosContext;
  mode: DiscountMode;
  /** Round figure tapped on the bill that is above the cashier's limit: shown here, ready for a manager. */
  presetTotalPaise?: number | null;
  onApply: (discount: Discount, approval?: CartDiscountApproval) => string | null;
  /** The owner approved it for some lines only ("bakery items only"). */
  onApplyLines?: (lineKeys: string[], percent: number, approval: CartDiscountApproval) => string | null;
  onClose: () => void;
}) {
  const roundFigure = mode === "total";
  const preset = roundFigure && typeof presetTotalPaise === "number" ? presetTotalPaise : null;
  const limit = discountLimitFor(cart, ctx);
  // A preset round figure opens with the same error and manager buttons Apply would give (no effect needed).
  const [initial] = useState(() => {
    if (preset === null) return null;
    const solved = discountForTotal(cart, ctx, preset);
    if (!solved.ok) return { error: solved.error, overLimit: null };
    const check = setBillDiscount(cart, solved.discount, ctx);
    if (check.ok) return null;
    const percent = proposedDiscountPercent(cart, solved.discount, ctx);
    return { error: check.error, overLimit: percent > limit.maxPercent ? { discount: solved.discount, percent } : null };
  });
  const [kind, setKind] = useState<Discount["kind"]>(isDiscountSet(cart.billDiscount) ? cart.billDiscount.kind : "percent");
  const [text, setText] = useState(() => (roundFigure ? (preset !== null ? totalInputValue(preset) : "") : discountInputValue(cart.billDiscount)));
  const [error, setError] = useState<string | null>(initial?.error ?? null);
  // Over the limit: the discount waiting for a manager's PIN, and how much of the bill it is.
  const [overLimit, setOverLimit] = useState<{ discount: Discount; percent: number } | null>(initial?.overLimit ?? null);
  const approval = useApproval();
  const lineDiscounts = summary.lineDiscountsPaise.reduce((a, b) => a + b, 0);

  // Round figure: the bill discount that makes the total what was typed, worked out as it is typed.
  const typedTotal = roundFigure ? rupeesToPaise(text) : null;
  const solved = typedTotal !== null && typedTotal > 0 ? discountForTotal(cart, ctx, typedTotal) : null;

  function applyTotal(targetPaise: number | null) {
    if (targetPaise === null || targetPaise <= 0) return setError("Enter the new total");
    const result = discountForTotal(cart, ctx, targetPaise);
    if (!result.ok) {
      setOverLimit(null);
      return setError(result.error);
    }
    apply(result.discount);
  }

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
        if (roundFigure) applyTotal(typedTotal);
        else apply(parseDiscountInput(text, kind));
      }}
    >
      <Field
        label={roundFigure ? "New total the customer pays (₹)" : kind === "percent" ? "Discount on the whole bill (%)" : "Discount on the whole bill (₹)"}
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
          {roundFigure ? null : (
            <DiscountKindToggle
              kind={kind}
              label="Bill discount"
              onChange={(next) => {
                setKind(next);
                setText("");
                setError(null);
              }}
            />
          )}
        </div>
      </Field>
      {roundFigure ? (
        <div className="grid gap-2">
          <RoundFigureChips
            totalPaise={summary.totals.totalPaise}
            onPick={(target) => {
              setText(totalInputValue(target));
              applyTotal(target);
            }}
          />
          <p className="tabular min-h-5 text-sm text-muted-foreground" aria-live="polite">
            {solved?.ok
              ? solved.discountPaise > 0
                ? `${formatINR(solved.discountPaise)} off the bill, before GST is worked out again.`
                : "No bill discount needed."
              : null}
          </p>
        </div>
      ) : null}
      <dl className="grid grid-cols-2 gap-y-1 text-sm text-muted-foreground">
        {roundFigure ? (
          <>
            <dt>Total now</dt>
            <dd className="tabular text-right">{formatINR(summary.totals.totalPaise)}</dd>
          </>
        ) : null}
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
        <Button type="submit">
          {roundFigure ? (solved?.ok ? `Make it ${formatRoundFigure(solved.totalPaise)}` : "Apply") : "Apply discount"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Bill-level discount (F8), as an amount or a percentage, checked against the role's limit.
 * In "total" mode (F7, "Other" next to the round figures) the cashier types the total the
 * customer pays and the bill discount is worked out from it.
 */
export function DiscountDialog({
  open,
  onOpenChange,
  onClosed,
  mode = "discount",
  ...form
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After closing. Return false to let focus go back to the button that opened it (phones). */
  onClosed: () => boolean | void;
  mode?: DiscountMode;
  presetTotalPaise?: number | null;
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
          <DialogTitle>{mode === "total" ? "Round figure" : "Bill discount"}</DialogTitle>
          <DialogDescription>
            {mode === "total"
              ? "The difference comes off as a bill discount, spread across all items before tax is worked out."
              : "Spread across all items before tax is worked out."}
          </DialogDescription>
        </DialogHeader>
        {open ? <DiscountForm {...form} mode={mode} onClose={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}
