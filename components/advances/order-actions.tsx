"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Ban, ChefHat, CircleCheck, HandCoins, Loader2, MessageCircle, Pencil, Printer, ReceiptText, Undo2, Utensils } from "lucide-react";
import { Field, MoneyInput } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  cancelAdvanceOrderAction,
  refundAdvanceAction,
  seatBookingAction,
  setAdvanceStatusAction,
  takeAdvanceAction,
} from "@/lib/advances/actions";
import { MONEY_MODE_LABELS, MONEY_MODES, nextStep } from "@/lib/advances/format";
import { advanceTax, cancellationSplit, percentOfAdvance } from "@/lib/advances/money";
import type { AdvanceKind, AdvanceStatus, MoneyMode } from "@/lib/advances/types";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { whatsappUrl } from "@/lib/pos/share";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { cancelStartedOrderAction } from "@/lib/controls/preorder-actions";
import { Chips } from "./mode-chips";
import { SettleLeftDialog } from "./order-progress";

const POPUP = "noopener,width=480,height=720";
const rupees = (paise: number) => (paise > 0 ? paiseToRupees(paise).replace(/\.00$/, "") : "");

export interface OrderActionProps {
  order: {
    id: string;
    order_no: number;
    kind: AdvanceKind;
    status: AdvanceStatus;
    customer_phone: string | null;
    restaurant_order_id: string | null;
    supply_kind: "goods" | "service";
    service_gst_rate: number;
    outlet_id?: string;
  };
  /** The table order is still running (pay there, not here). */
  seatedOrder: { id: string; order_no: number } | null;
  estimatePaise: number;
  availablePaise: number;
  chargeTax: boolean;
  shareText: string;
  receiptVoucherId: string | null;
  can: { bill: boolean; takeMoney: boolean; refund: boolean; seat: boolean; status: boolean; edit: boolean; cancel: boolean; approve?: boolean };
}

/** Everything that can be done with an order, biggest step first. */
export function AdvanceOrderActions(props: OrderActionProps) {
  const { order, can, availablePaise, estimatePaise } = props;
  const router = useRouter();
  const { run, pending } = useAction();
  const [dialog, setDialog] = useState<"advance" | "cancel" | "refund" | "settle" | null>(null);
  const seatRequest = useRef<string | null>(null);
  const open = order.status !== "delivered" && order.status !== "cancelled";
  const booking = order.kind === "booking";
  const step = !booking && open ? nextStep(order.status) : null;
  const balance = Math.max(estimatePaise - availablePaise, 0);

  function seat() {
    seatRequest.current ??= newClientUuid();
    run(() => seatBookingAction({ order_id: order.id, client_uuid: seatRequest.current }), {
      success: (d) => `Table order #${d.order_no} is open${d.items_added ? " with the booked menu" : ""}. The advance is taken off at payment.`,
      onSuccess: (d) => {
        seatRequest.current = null;
        router.push(`/app/orders/${d.order_id}`);
      },
    });
  }

  function moveStep() {
    if (!step) return;
    run(() => setAdvanceStatusAction({ order_id: order.id, status: step.status }), {
      success: step.status === "ready" ? "Marked ready" : "Started making it",
      onSuccess: () => router.refresh(),
    });
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap gap-2">
        {props.seatedOrder ? (
          <Button asChild size="lg" variant="brand" className="h-12">
            <Link href={`/app/orders/${props.seatedOrder.id}`}>
              <Utensils aria-hidden /> Open table order #{props.seatedOrder.order_no}
            </Link>
          </Button>
        ) : null}
        {open && booking && can.seat && !props.seatedOrder ? (
          <Button size="lg" variant="brand" className="h-12" disabled={pending} onClick={seat}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Utensils aria-hidden />} Guests arrived: open table
          </Button>
        ) : null}
        {open && can.bill && !props.seatedOrder ? (
          <Button asChild size="lg" variant={booking ? "outline" : "brand"} className="h-12">
            <Link href={`/app/preorders/${order.id}/bill`}>
              <ReceiptText aria-hidden /> {booking ? "Bill without a table" : `${order.status === "ready" ? "Hand over" : "Bill now"}${balance > 0 ? ` · collect ${formatINR(balance)}` : ""}`}
            </Link>
          </Button>
        ) : null}
        {step && can.status ? (
          <Button size="lg" variant="outline" className="h-12" disabled={pending} onClick={moveStep}>
            {step.status === "ready" ? <CircleCheck aria-hidden /> : <ChefHat aria-hidden />} {step.label}
          </Button>
        ) : null}
        {open && can.takeMoney ? (
          <Button size="lg" variant="outline" className="h-12" onClick={() => setDialog("advance")}>
            <HandCoins aria-hidden /> {availablePaise > 0 ? "Take more advance" : "Take advance"}
          </Button>
        ) : null}
        {!open && order.status === "delivered" && availablePaise > 0 && (can.refund || can.bill) ? (
          <Button size="lg" variant="brand" className="h-12" onClick={() => setDialog("settle")}>
            <Undo2 aria-hidden /> Settle {formatINR(availablePaise)} left
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-2">
        {props.receiptVoucherId ? (
          <Button type="button" variant="outline" className="h-11" onClick={() => window.open(`/app/preorders/vouchers/${props.receiptVoucherId}/print`, "_blank", POPUP)}>
            <Printer aria-hidden /> Print receipt
          </Button>
        ) : null}
        <Button asChild variant="outline" className="h-11">
          <a href={whatsappUrl(props.shareText, order.customer_phone)} target="_blank" rel="noopener noreferrer">
            <MessageCircle aria-hidden /> WhatsApp
          </a>
        </Button>
        {open && can.edit ? (
          <Button asChild variant="outline" className="h-11">
            <Link href={`/app/preorders/${order.id}/edit`}>
              <Pencil aria-hidden /> Change
            </Link>
          </Button>
        ) : null}
        {open && can.refund && availablePaise > 0 ? (
          <Button type="button" variant="ghost" className="h-11" onClick={() => setDialog("refund")}>
            <Undo2 aria-hidden /> Refund part
          </Button>
        ) : null}
        {open && can.bill && availablePaise > 0 && !props.seatedOrder ? (
          <Button type="button" variant="ghost" className="h-11" onClick={() => setDialog("settle")}>
            <Undo2 aria-hidden /> Called off: keep part, give back the rest
          </Button>
        ) : null}
        {open && can.cancel ? (
          <Button type="button" variant="ghost" className="h-11 text-destructive" onClick={() => setDialog("cancel")}>
            <Ban aria-hidden /> Cancel {booking ? "booking" : "order"}
          </Button>
        ) : null}
      </div>

      <TakeAdvanceDialog
        open={dialog === "advance"}
        onClose={() => setDialog(null)}
        orderId={order.id}
        suggestedPaise={balance}
        servicePercent={props.chargeTax && order.supply_kind === "service" ? order.service_gst_rate : 0}
      />
      <MoneyBackDialog
        key={`refund-${availablePaise}`}
        kind="refund"
        open={dialog === "refund"}
        onClose={() => setDialog(null)}
        orderId={order.id}
        orderLabel={`${booking ? "booking" : "order"} #${order.order_no}`}
        availablePaise={availablePaise}
        canRefund={can.refund}
      />
      <MoneyBackDialog
        key={`cancel-${availablePaise}`}
        kind="cancel"
        open={dialog === "cancel"}
        onClose={() => setDialog(null)}
        orderId={order.id}
        orderLabel={`${booking ? "booking" : "order"} #${order.order_no}`}
        availablePaise={availablePaise}
        canRefund={can.refund}
        onKeepPart={can.bill ? () => setDialog("settle") : undefined}
        started={!booking && (order.status === "in_production" || order.status === "ready") ? { outletId: order.outlet_id ?? "", orderNo: order.order_no, canApprove: !!can.approve } : null}
      />
      {dialog === "settle" ? (
        <SettleLeftDialog
          open
          onClose={() => setDialog(null)}
          orderId={order.id}
          orderLabel={`${booking ? "Booking" : "Order"} #${order.order_no}`}
          outletId={order.outlet_id ?? ""}
          availablePaise={availablePaise}
          canRefund={can.refund}
          canApprove={!!can.approve}
        />
      ) : null}
    </div>
  );
}

function TakeAdvanceDialog({
  open,
  onClose,
  orderId,
  suggestedPaise,
  servicePercent,
}: {
  open: boolean;
  onClose: () => void;
  orderId: string;
  suggestedPaise: number;
  servicePercent: number;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [amount, setAmount] = useState("");
  const [mode, setMode] = useState<MoneyMode>("upi");
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);
  const request = useRef<string | null>(null);
  const paise = rupeesToPaise(amount) ?? 0;
  const tax = servicePercent > 0 && paise > 0 ? advanceTax(paise, servicePercent) : null;

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (paise <= 0) return setError("Enter the amount");
    setError(null);
    request.current ??= newClientUuid();
    run(() => takeAdvanceAction({ order_id: orderId, amount_paise: paise, mode, reference: reference || null, client_uuid: request.current }), {
      success: (d) => `${formatINR(paise)} received on ${d.voucher_number}`,
      onSuccess: () => {
        request.current = null;
        setAmount("");
        setReference("");
        onClose();
        router.refresh();
      },
      onError: (m) => setError(m),
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Take advance</DialogTitle>
          <DialogDescription>A receipt voucher is made for it. It is taken off the final bill.</DialogDescription>
        </DialogHeader>
        <form noValidate className="grid gap-4" onSubmit={submit}>
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Amount" htmlFor="take-amount" error={error} className="w-40">
              <MoneyInput id="take-amount" className="h-11" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
            {suggestedPaise > 0 ? (
              <Button type="button" variant="outline" className="h-11" onClick={() => setAmount(rupees(suggestedPaise))}>
                Balance {formatINR(suggestedPaise)}
              </Button>
            ) : null}
          </div>
          <Chips label="Paid by" value={mode} onChange={setMode} options={MONEY_MODES.map((m) => ({ value: m, label: MONEY_MODE_LABELS[m] }))} />
          {mode !== "cash" ? <Input className="h-10" placeholder="Reference (optional)" value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} /> : null}
          {tax ? (
            <p className="tabular text-xs text-muted-foreground">
              Includes GST {formatINR(tax.cgstPaise + tax.sgstPaise)} ({servicePercent}%)
            </p>
          ) : null}
          <DialogFooter>
            <SubmitButton pending={pending} pendingText="Saving…" variant="brand" size="lg">
              {paise > 0 ? `Received ${formatINR(paise)}` : "Save"}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Refund part of the advance, or cancel the order (refund all, half, none: the rest is kept). */
function MoneyBackDialog({
  kind,
  open,
  onClose,
  orderId,
  orderLabel,
  availablePaise,
  canRefund,
  onKeepPart,
  started = null,
}: {
  kind: "refund" | "cancel";
  open: boolean;
  onClose: () => void;
  orderId: string;
  orderLabel: string;
  availablePaise: number;
  canRefund: boolean;
  /** Keeping part of the advance goes through "Settle": the kept part is billed with GST. */
  onKeepPart?: () => void;
  /**
   * Wave 3 controls (D23): the order is already being made. Cancelling needs a manager (unless this
   * person approves), is logged for the owner, and prints the cancel slip for the decorating table.
   */
  started?: { outletId: string; orderNo: number; canApprove: boolean } | null;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [amount, setAmount] = useState(() => rupees(availablePaise));
  const [mode, setMode] = useState<MoneyMode>("cash");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const request = useRef<string | null>(null);
  const approval = useApproval();
  const cancel = kind === "cancel";
  const hasAdvance = availablePaise > 0;
  const refundPaise = hasAdvance && canRefund ? (rupeesToPaise(amount) ?? 0) : 0;
  const split = cancellationSplit(availablePaise, refundPaise);

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (cancel && reason.trim().length < 3) return setError("Give a reason (at least 3 letters)");
    if (!cancel && refundPaise <= 0) return setError("Enter the amount to give back");
    if (refundPaise > availablePaise) return setError(`You can give back at most ${formatINR(availablePaise)}`);
    if (cancel && split.keptPaise > 0 && onKeepPart) {
      return setError(`To keep ${formatINR(split.keptPaise)}, use "Keep part" below: the kept part is billed as a cancellation charge with GST.`);
    }
    setError(null);
    request.current ??= newClientUuid();
    const key = request.current;
    if (cancel && started) {
      void cancelStarted(key);
      return;
    }
    if (cancel) {
      run(
        () =>
          cancelAdvanceOrderAction({
            order_id: orderId,
            refund_paise: split.refundPaise,
            mode: split.refundPaise > 0 ? mode : null,
            reason,
            client_uuid: key,
          }),
        {
          success: (d) =>
            `Cancelled${d.refunded_paise > 0 ? `. Give back ${formatINR(d.refunded_paise)} (${d.vouchers.map((v) => v.voucher_number).join(", ")})` : ""}${d.kept_paise > 0 ? `. Kept ${formatINR(d.kept_paise)}` : ""}`,
          onSuccess: () => {
            request.current = null;
            onClose();
            router.refresh();
          },
          onError: (m) => setError(m),
        },
      );
    } else {
      run(() => refundAdvanceAction({ order_id: orderId, amount_paise: refundPaise, mode, reason: reason || null, client_uuid: key }), {
        success: (d) => `Give back ${formatINR(refundPaise)} (${d.vouchers.map((v) => v.voucher_number).join(", ")})`,
        onSuccess: () => {
          request.current = null;
          onClose();
          router.refresh();
        },
        onError: (m) => setError(m),
      });
    }
  }

  // Already at the decorating table: the manager's OK (PIN here or their phone), then the cancel slip.
  async function cancelStarted(key: string) {
    if (!started) return;
    let approvalId: string | null = null;
    if (!started.canApprove) {
      const granted = await approval.request("cancel_order", {
        outletId: started.outletId,
        reason,
        amountPaise: availablePaise > 0 ? availablePaise : null,
        documentType: "cart",
        documentRef: orderId,
        documentLabel: `Order #${started.orderNo}`,
        summary: `Cancel order #${started.orderNo}: it is already being made.${split.refundPaise > 0 ? ` Give back ${formatINR(split.refundPaise)}.` : ""}`,
      });
      if (!granted) return;
      approvalId = granted.id;
    }
    run(
      () =>
        cancelStartedOrderAction({
          order_id: orderId,
          refund_paise: split.refundPaise,
          mode: split.refundPaise > 0 ? mode : null,
          reason,
          client_uuid: key,
          approval_id: approvalId,
        }),
      {
        success: (d) =>
          `Cancelled${d.approvedBy ? ` (approved by ${d.approvedBy})` : ""}${d.refunded_paise > 0 ? `. Give back ${formatINR(d.refunded_paise)} (${d.vouchers.map((v) => v.voucher_number).join(", ")})` : ""}. Cancel slip printing for the decorating table.`,
        onSuccess: (d) => {
          request.current = null;
          if (d.started) window.open(`/app/preorders/${orderId}/cancel-slip`, "_blank", POPUP);
          onClose();
          router.refresh();
        },
        onError: (m) => setError(m),
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{cancel ? `Cancel ${orderLabel}?` : "Refund advance"}</DialogTitle>
          <DialogDescription>
            {hasAdvance
              ? `${formatINR(availablePaise)} advance is with you. ${canRefund ? "A refund voucher is made for what you give back" + (cancel ? "; the rest is kept." : ".") : "Only a manager can cancel an order that has an advance, or give money back."}`
              : "No advance was taken."}
          </DialogDescription>
        </DialogHeader>
        <form noValidate className="grid gap-4" onSubmit={submit}>
          {hasAdvance && canRefund ? (
            <>
              <div className="flex flex-wrap items-end gap-2">
                <Field label="Give back" htmlFor="refund-amount" className="w-40">
                  <MoneyInput id="refund-amount" className="h-11" value={amount} onChange={(e) => setAmount(e.target.value)} />
                </Field>
                <Button type="button" variant="outline" className="h-11" onClick={() => setAmount(rupees(availablePaise))}>
                  All
                </Button>
                <Button type="button" variant="outline" className="h-11" onClick={() => setAmount(rupees(percentOfAdvance(availablePaise, 50)))}>
                  Half
                </Button>
                {cancel ? (
                  <Button type="button" variant="outline" className="h-11" onClick={() => setAmount("")}>
                    None
                  </Button>
                ) : null}
              </div>
              {split.refundPaise > 0 ? (
                <Chips label="Given back by" value={mode} onChange={setMode} options={MONEY_MODES.map((m) => ({ value: m, label: MONEY_MODE_LABELS[m] }))} />
              ) : null}
              {cancel ? (
                <p className="tabular text-sm">
                  Give back <strong>{formatINR(split.refundPaise)}</strong> · keep <strong>{formatINR(split.keptPaise)}</strong>
                  {split.keptPaise > 0 && onKeepPart ? (
                    <Button type="button" variant="link" className="h-auto px-1" onClick={onKeepPart}>
                      Keep part (GST bill)
                    </Button>
                  ) : null}
                </p>
              ) : null}
            </>
          ) : null}
          <Field label={cancel ? "Reason" : "Reason (optional)"} htmlFor="money-back-reason" required={cancel} error={error}>
            <Textarea
              id="money-back-reason"
              rows={2}
              maxLength={300}
              value={reason}
              placeholder={cancel ? "Customer called off the party" : "Cake came out lighter"}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
              {cancel ? "Keep it" : "Close"}
            </Button>
            <SubmitButton pending={pending} pendingText="Saving…" variant={cancel ? "destructive" : "brand"} disabled={hasAdvance && !canRefund}>
              {cancel ? `${started && !started.canApprove ? "Ask manager & cancel" : "Cancel"} ${orderLabel.split(" ")[0]}` : `Give back ${formatINR(refundPaise)}`}
            </SubmitButton>
          </DialogFooter>
        </form>
        {cancel && started ? (
          <p className="text-xs text-muted-foreground">
            Already being made: {started.canApprove ? "it is listed for the owner" : "a manager approves this with their PIN, or from their phone"}, and a cancel slip prints for the
            decorating table.
          </p>
        ) : null}
        {approval.dialog}
      </DialogContent>
    </Dialog>
  );
}
