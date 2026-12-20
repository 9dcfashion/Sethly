"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { closeOrderRestAction, refundAfterFailureAction, settleAdvanceLeftAction } from "@/lib/advances/actions";
import { MONEY_MODE_LABELS, MONEY_MODES } from "@/lib/advances/format";
import { percentOfAdvance } from "@/lib/advances/money";
import type { MoneyMode } from "@/lib/advances/types";
import { formatDate } from "@/lib/dates";
import { stateName } from "@/lib/gst";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { Chips } from "./mode-chips";

const rupees = (paise: number) => (paise > 0 ? paiseToRupees(paise).replace(/\.00$/, "") : "");

export interface ProgressLine {
  line_no: number;
  description: string;
  unit: string;
  ordered: number;
  delivered: number;
  remaining: number;
  shipTo: string | null;
}

/** An order delivered in parts: what went, what is left, its bills; failed refunds to pay another way. */
export function OrderProgress({
  orderId,
  outletId,
  lines,
  bills,
  attempts,
  open,
  restClosedReason,
  can,
}: {
  orderId: string;
  outletId: string;
  lines: ProgressLine[];
  bills: Array<{ invoice_id: string; invoice_number: string; invoice_date: string; status: string; total_paise: number; customer_name: string | null; place_of_supply_state: string }>;
  attempts: Array<{ id: string; amount_paise: number; mode: MoneyMode; reason: string; created_at: string; resolved_at: string | null; resolved_mode: MoneyMode | null }>;
  open: boolean;
  restClosedReason: string | null;
  can: { close: boolean; refund: boolean; approve: boolean };
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [closing, setClosing] = useState(false);
  const [reason, setReason] = useState("");
  const [paying, setPaying] = useState<(typeof attempts)[number] | null>(null);
  const partly = lines.some((l) => l.delivered > 0);
  const waiting = attempts.filter((a) => !a.resolved_at);
  if (!partly && bills.length <= 1 && attempts.length === 0) return null;

  return (
    <section className="rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="progress-heading">
      <h2 id="progress-heading" className="mb-3 text-sm font-semibold">
        Deliveries and bills
      </h2>
      {partly ? (
        <ul className="grid gap-1.5 text-sm">
          {lines.map((l) => (
            <li key={l.line_no} className="flex flex-wrap justify-between gap-2">
              <span className="min-w-0">
                {l.description}
                {l.shipTo ? <span className="text-muted-foreground"> · to {l.shipTo}</span> : null}
              </span>
              <span className="tabular shrink-0">
                {l.delivered} of {l.ordered} {l.unit}
                {l.remaining > 0 ? <span className="ml-1 font-medium text-amber-800">{l.remaining} left</span> : <span className="ml-1 text-emerald-700">done</span>}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {restClosedReason ? <p className="mt-2 text-xs text-muted-foreground">Rest closed: {restClosedReason}</p> : null}
      {bills.length ? (
        <ul className="mt-3 grid gap-1.5" aria-label="Bills of this order">
          {bills.map((b) => (
            <li key={b.invoice_id} className="flex flex-wrap justify-between gap-2 rounded-lg border px-3 py-2 text-sm">
              <Link href={`/app/sales/${b.invoice_id}`} className="font-medium underline-offset-2 hover:underline">
                {b.invoice_number}
                {b.status === "cancelled" ? " (cancelled)" : ""}
              </Link>
              <span className="tabular text-muted-foreground">
                {formatDate(b.invoice_date)} · {b.customer_name ?? ""} · {stateName(b.place_of_supply_state)} · {formatINR(b.total_paise)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {open && partly && can.close ? (
        <Button type="button" variant="outline" className="mt-3" onClick={() => setClosing(true)}>
          Nothing more will be delivered
        </Button>
      ) : null}
      {waiting.length ? (
        <ul className="mt-3 grid gap-2">
          {waiting.map((a) => (
            <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <span>
                Refund of {formatINR(a.amount_paise)} by {MONEY_MODE_LABELS[a.mode]} failed: {a.reason}. The money is still with you.
              </span>
              {can.refund ? (
                <Button type="button" size="sm" onClick={() => setPaying(a)}>
                  Give back another way
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <Dialog open={closing} onOpenChange={(o) => !pending && setClosing(o)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Close the rest of the order?</DialogTitle>
            <DialogDescription>What went is billed. What is left will not be delivered, and the order counts as done.</DialogDescription>
          </DialogHeader>
          <Field label="Reason" htmlFor="close-rest-reason">
            <Input id="close-rest-reason" autoFocus maxLength={300} placeholder="Customer cut the order" value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <DialogFooter>
            <Button
              type="button"
              variant="destructive"
              disabled={pending || reason.trim().length < 3}
              onClick={() =>
                run(() => closeOrderRestAction({ order_id: orderId, reason }), {
                  success: "The rest of the order is closed",
                  onSuccess: () => {
                    setClosing(false);
                    router.refresh();
                  },
                })
              }
            >
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Close the rest
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {paying ? <PayAnotherWay attempt={paying} orderId={orderId} outletId={outletId} canApprove={can.approve} onClose={() => setPaying(null)} /> : null}
    </section>
  );
}

function PayAnotherWay({
  attempt,
  orderId,
  outletId,
  canApprove,
  onClose,
}: {
  attempt: { id: string; amount_paise: number; mode: MoneyMode; reason: string };
  orderId: string;
  outletId: string;
  canApprove: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const approval = useApproval();
  const [mode, setMode] = useState<MoneyMode>(attempt.mode === "cash" ? "upi" : "cash");
  const request = useRef(newClientUuid());

  async function submit() {
    let approvalId: string | null = null;
    if (!canApprove) {
      const ok = await approval.request("payment_mode", {
        outletId,
        amountPaise: attempt.amount_paise,
        reason: `${MONEY_MODE_LABELS[attempt.mode]} refund failed: ${attempt.reason}`,
        documentType: "cart",
        documentRef: request.current,
        summary: `Give back ${formatINR(attempt.amount_paise)} by ${MONEY_MODE_LABELS[mode]} instead.`,
      });
      if (!ok) return;
      approvalId = ok.id;
    }
    run(() => refundAfterFailureAction({ attempt_id: attempt.id, order_id: orderId, mode, approval_id: approvalId, client_uuid: request.current }), {
      success: (r) => `Given back on ${r.vouchers.join(", ")}`,
      onSuccess: () => {
        onClose();
        router.refresh();
      },
    });
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Give back {formatINR(attempt.amount_paise)} another way</DialogTitle>
          <DialogDescription>
            The {MONEY_MODE_LABELS[attempt.mode]} refund failed ({attempt.reason}). A refund voucher is made for the way it goes now{canApprove ? "" : "; a manager approves it"}.
          </DialogDescription>
        </DialogHeader>
        <Chips label="Give back by" value={mode} onChange={setMode} options={MONEY_MODES.filter((m) => m !== attempt.mode).map((m) => ({ value: m, label: MONEY_MODE_LABELS[m] }))} />
        <DialogFooter>
          <Button type="button" variant="brand" onClick={submit} disabled={pending}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Given back by {MONEY_MODE_LABELS[mode]}
          </Button>
        </DialogFooter>
        {approval.dialog}
      </DialogContent>
    </Dialog>
  );
}

/**
 * What is left of an advance: keep part as a cancellation charge (a GST bill
 * paid by the advance, manager PIN) and give the rest back, with a "refund
 * failed" path. One screen.
 */
export function SettleLeftDialog({
  open,
  onClose,
  orderId,
  orderLabel,
  outletId,
  availablePaise,
  canRefund,
  canApprove,
}: {
  open: boolean;
  onClose: () => void;
  orderId: string;
  orderLabel: string;
  outletId: string;
  availablePaise: number;
  canRefund: boolean;
  canApprove: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const approval = useApproval();
  const [keep, setKeep] = useState("");
  const [mode, setMode] = useState<MoneyMode>("cash");
  const [failed, setFailed] = useState<{ mode: MoneyMode; reason: string } | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const request = useRef<string | null>(null);
  const keepPaise = Math.min(rupeesToPaise(keep) ?? 0, availablePaise);
  const backPaise = canRefund ? availablePaise - keepPaise : 0;

  async function submit() {
    if (keepPaise <= 0 && backPaise <= 0) return setError("Nothing to settle");
    if (keepPaise > 0 && keepPaise % 100 !== 0) return setError("Keep a charge in whole rupees");
    if (failed && failed.reason.trim().length < 3) return setError("Say why the refund failed");
    if (failed && failed.mode === mode) return setError("Pick another way to give it back");
    setError(null);
    request.current ??= newClientUuid();
    const ticket = request.current;
    let approvalId: string | null = null;
    let refundApproval: string | null = null;
    if (keepPaise > 0 && !canApprove) {
      const ok = await approval.request("other", {
        outletId,
        amountPaise: keepPaise,
        reason: reason || `Cancellation charge on ${orderLabel}`,
        documentType: "cart",
        documentRef: ticket,
        documentLabel: orderLabel,
        summary: `Keep ${formatINR(keepPaise)} of the advance as a cancellation charge (GST bill).`,
      });
      if (!ok) return;
      approvalId = ok.id;
    }
    if (backPaise > 0 && failed && !canApprove) {
      const ok = await approval.request("payment_mode", {
        outletId,
        amountPaise: backPaise,
        reason: `${MONEY_MODE_LABELS[failed.mode]} refund failed: ${failed.reason}`,
        documentType: "cart",
        documentRef: ticket,
        summary: `Give back ${formatINR(backPaise)} by ${MONEY_MODE_LABELS[mode]} instead.`,
      });
      if (!ok) return;
      refundApproval = ok.id;
    }
    run(
      () =>
        settleAdvanceLeftAction({
          order_id: orderId,
          client_uuid: ticket,
          charge_paise: keepPaise,
          approval_id: approvalId,
          refund_paise: backPaise,
          refund_mode: backPaise > 0 ? mode : null,
          refund_failed: backPaise > 0 ? failed : null,
          refund_approval_id: refundApproval,
          reason: reason || null,
        }),
      {
        silentError: true,
        success: (r) =>
          [r.invoiceNumber ? `Charge ${formatINR(r.chargePaise)} billed on ${r.invoiceNumber}` : null, r.vouchers.length ? `${formatINR(r.refundedPaise)} given back (${r.vouchers.join(", ")})` : null, ...r.warnings]
            .filter(Boolean)
            .join(". "),
        onSuccess: () => {
          request.current = null;
          onClose();
          router.refresh();
        },
        onError: setError,
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Settle {formatINR(availablePaise)} left</DialogTitle>
          <DialogDescription>
            Keep part as a cancellation charge (billed with GST{canApprove ? "" : ", manager PIN"}) and give the rest back on a refund voucher.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Keep as cancellation charge" htmlFor="settle-keep" className="w-44">
              <MoneyInput id="settle-keep" className="h-11" placeholder="0" value={keep} onChange={(e) => setKeep(e.target.value)} />
            </Field>
            {[20, 50].map((p) => (
              <Button key={p} type="button" variant="outline" className="h-11" onClick={() => setKeep(rupees(percentOfAdvance(availablePaise, p)))}>
                {p}%
              </Button>
            ))}
            <Button type="button" variant="outline" className="h-11" onClick={() => setKeep("")}>
              None
            </Button>
          </div>
          {backPaise > 0 ? (
            <div className="grid gap-2">
              <p className="tabular text-sm">
                Give back <strong>{formatINR(backPaise)}</strong> by:
              </p>
              <Chips label="Give back by" value={mode} onChange={setMode} options={MONEY_MODES.map((m) => ({ value: m, label: MONEY_MODE_LABELS[m] }))} />
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={!!failed} onCheckedChange={(v) => setFailed(v === true ? { mode: "upi", reason: "" } : null)} />
                The refund was tried another way and failed
              </label>
              {failed ? (
                <div className="grid gap-2 rounded-md border border-amber-300 bg-amber-50 p-2">
                  <Chips
                    label="Tried by"
                    value={failed.mode}
                    onChange={(m) => setFailed({ ...failed, mode: m })}
                    options={MONEY_MODES.filter((m) => m !== "cash").map((m) => ({ value: m, label: MONEY_MODE_LABELS[m] }))}
                  />
                  <Input aria-label="Why it failed" placeholder="Beneficiary account closed" maxLength={300} value={failed.reason} onChange={(e) => setFailed({ ...failed, reason: e.target.value })} />
                </div>
              ) : null}
            </div>
          ) : !canRefund ? (
            <p className="text-sm text-muted-foreground">Only a manager can give money back.</p>
          ) : null}
          <Field label="Reason (optional)" htmlFor="settle-reason">
            <Input id="settle-reason" maxLength={300} placeholder="Guests cut from 40 to 12 less than 7 days before" value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </div>
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="brand" onClick={submit} disabled={pending}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {keepPaise > 0 && backPaise > 0
              ? `Keep ${formatINR(keepPaise)} · give back ${formatINR(backPaise)}`
              : keepPaise > 0
                ? `Keep ${formatINR(keepPaise)}`
                : `Give back ${formatINR(backPaise)}`}
          </Button>
        </DialogFooter>
        {approval.dialog}
      </DialogContent>
    </Dialog>
  );
}
