"use client";

import { useState, useTransition } from "react";
import { AlertTriangle, Loader2, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { ChoiceChips } from "@/components/exchange/choice-chips";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { refundFailedAction } from "@/lib/exchange/actions";
import { GIVE_BACK_LABELS, type GiveBackWay } from "@/lib/exchange/math";
import type { RefundRow } from "@/lib/exchange/types";
import { formatINR } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";

/** What the dialog needs to know about the credit note and the person. */
export interface RefundFailedContext {
  creditNoteId: string;
  creditNoteNumber: string;
  /** The bill returned against: a manager's approval for cash above the limit is for it. */
  invoiceId: string;
  invoiceNumber: string;
  outletId: string;
  /** Most cash this person may give back without a manager (null = no limit). */
  cashRefundLimitPaise: number | null;
  /** The note already has store credit: it cannot become store credit again. */
  hasStoreCredit: boolean;
}

/**
 * "The UPI refund failed": the failed attempt is kept (when, who, why) and the same
 * amount goes back another way. Cash above the person's limit asks a manager for
 * their PIN on this screen. Safe to retry.
 */
export function RefundFailedDialog({
  open,
  onOpenChange,
  refund,
  context,
  canStoreCredit,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  refund: Pick<RefundRow, "id" | "mode" | "amountPaise">;
  context: RefundFailedContext;
  canStoreCredit: boolean;
  onDone: (rows: RefundRow[]) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        {open ? <RefundFailedForm refund={refund} context={context} canStoreCredit={canStoreCredit} onDone={onDone} onCancel={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function RefundFailedForm({
  refund,
  context,
  canStoreCredit,
  onDone,
  onCancel,
}: {
  refund: Pick<RefundRow, "id" | "mode" | "amountPaise">;
  context: RefundFailedContext;
  canStoreCredit: boolean;
  onDone: (rows: RefundRow[]) => void;
  onCancel: () => void;
}) {
  // One request id per dialog: pressing Confirm twice (or after a lost connection) cannot pay twice.
  const [clientUuid] = useState(newClientUuid);
  const [mode, setMode] = useState<GiveBackWay>("cash");
  const [reference, setReference] = useState("");
  const [why, setWhy] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();
  const approval = useApproval();
  const failedLabel = GIVE_BACK_LABELS[refund.mode as GiveBackWay] ?? "The refund";
  const overLimit = mode === "cash" && context.cashRefundLimitPaise !== null && refund.amountPaise > context.cashRefundLimitPaise;

  async function confirm() {
    if (saving) return;
    let approvalId: string | null = null;
    if (overLimit) {
      const ok = await approval.request("return_override", {
        outletId: context.outletId,
        amountPaise: refund.amountPaise,
        reason: why.trim() || `${failedLabel} refund failed`,
        documentType: "bill",
        documentId: context.invoiceId,
        documentLabel: context.invoiceNumber,
        summary: `Give back ${formatINR(refund.amountPaise)} in cash on credit note ${context.creditNoteNumber}: the ${failedLabel} refund failed. Cash refunds above ${formatINR(context.cashRefundLimitPaise ?? 0)} need a manager.`,
      });
      if (!ok) return;
      approvalId = ok.id;
    }
    setError(null);
    startSaving(async () => {
      try {
        const r = await refundFailedAction({
          client_uuid: clientUuid,
          credit_note_id: context.creditNoteId,
          refund_id: refund.id || null,
          mode,
          reference: mode === "upi" || mode === "card" || mode === "bank_transfer" ? reference : "",
          note: why,
          approval_id: approvalId,
        });
        if (!r.ok) return setError(r.error);
        toast.success(
          r.data.mode === "store_credit"
            ? `Saved. ${formatINR(r.data.amountPaise)} kept as store credit${r.data.storeCreditCode ? ` (code ${r.data.storeCreditCode})` : ""}.`
            : `Saved. Give back ${formatINR(r.data.amountPaise)} by ${GIVE_BACK_LABELS[r.data.mode as GiveBackWay] ?? r.data.mode}.`,
        );
        onDone(r.data.refunds);
      } catch {
        setError("Could not reach the server. Nothing is lost: press Confirm again. It cannot be paid twice.");
      }
    });
  }

  const options: Array<{ value: GiveBackWay; label: string }> = [
    { value: "cash", label: "Cash" },
    { value: "upi", label: refund.mode === "upi" ? "UPI again" : "UPI" },
    { value: "card", label: refund.mode === "card" ? "Card again" : "Card" },
    ...(canStoreCredit ? [{ value: "store_credit" as const, label: "Store credit" }] : []),
  ];

  return (
    <>
      <DialogHeader>
        <DialogTitle>{failedLabel} refund failed</DialogTitle>
        <DialogDescription>
          {formatINR(refund.amountPaise)} by {failedLabel} did not reach the customer. It stays on record as failed; give it back another way.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-3">
        <ChoiceChips label="Give it back by" value={mode} onChange={(v) => v && setMode(v)} options={options} />
        {mode === "upi" || mode === "card" ? (
          <Input
            aria-label="Reference of the new refund"
            placeholder={mode === "upi" ? "UPI reference (optional)" : "Slip number (optional)"}
            value={reference}
            maxLength={100}
            onChange={(e) => setReference(e.target.value)}
          />
        ) : null}
        <Input
          aria-label="What happened"
          placeholder="What happened, e.g. bank rejected it (optional)"
          value={why}
          maxLength={200}
          onChange={(e) => setWhy(e.target.value)}
        />
        {overLimit ? (
          <p className="flex items-start gap-1.5 text-xs text-amber-800">
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Cash above {formatINR(context.cashRefundLimitPaise ?? 0)}: a manager approves it with their PIN when you confirm.
          </p>
        ) : null}
        {error ? (
          <p className="flex items-start gap-2 text-sm text-destructive" role="alert">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {error}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>
          Back
        </Button>
        <Button type="button" onClick={() => void confirm()} disabled={saving} aria-busy={saving}>
          {saving ? <Loader2 className="animate-spin" aria-hidden /> : overLimit ? <ShieldCheck aria-hidden /> : null}
          {overLimit ? "Ask manager and confirm" : `Give back ${formatINR(refund.amountPaise)}`}
        </Button>
      </DialogFooter>
      {approval.dialog}
    </>
  );
}
