"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BadgeIndianRupee } from "lucide-react";
import { toast } from "sonner";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { commercialCreditNoteAction, valueCreditNoteAction } from "@/lib/corrections/actions";
import type { CreditableLine } from "@/lib/corrections/types";
import { gstCreditDeadline, spreadAmount, valueNoteTotals } from "@/lib/corrections/value-note";
import { formatDate } from "@/lib/dates";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { cn } from "@/lib/utils";

export interface CreditAmountProps {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  today: string;
  interState: boolean;
  /** A tax invoice with GST on it. */
  taxed: boolean;
  amountDuePaise: number;
  lines: CreditableLine[];
  /** The bill's main way of payment: the refund goes back the same way by default. */
  defaultMode: "card" | "upi" | "cash" | "bank_transfer";
  /** The bill's outlet: a cash refund above the cashier's limit asks a manager's PIN here. */
  outletId?: string;
}

const KINDS = [
  { key: "price_drop", label: "Price drop" },
  { key: "rate_difference", label: "Rate difference" },
  { key: "other", label: "Discount after sale" },
] as const;

const MODES = [
  { key: "card", label: "Card" },
  { key: "upi", label: "UPI" },
  { key: "cash", label: "Cash" },
  { key: "bank_transfer", label: "Bank transfer" },
  { key: "store_credit", label: "Store credit" },
] as const;
type Mode = (typeof MODES)[number]["key"];

/** The amount per bill line: all of it on one line, or spread over the lines ("whole bill"). */
function splitParts(paise: number, lineId: string, lines: CreditableLine[]): Array<{ line: CreditableLine; amountPaise: number }> {
  if (paise <= 0) return [];
  if (lineId !== "all") {
    const line = lines.find((l) => l.id === lineId);
    return line ? [{ line, amountPaise: paise }] : [];
  }
  const split = spreadAmount(paise, lines.map((l) => ({ id: l.id, leftPaise: l.leftPaise })));
  return lines.filter((l) => split.has(l.id)).map((l) => ({ line: l, amountPaise: split.get(l.id)! }));
}

/**
 * "Credit by amount": money back for a price drop or a rate difference without taking anything
 * back (no stock or serial moves). A GST credit note works the GST back at the line's rate; after
 * the section 34 deadline (or on a bill without GST) it is a discount outside GST instead.
 */
export function CreditAmountDialog(props: CreditAmountProps) {
  const router = useRouter();
  const deadline = gstCreditDeadline(props.invoiceDate);
  const gst = props.taxed && props.today <= deadline;
  const creditable = props.lines.filter((l) => l.leftPaise > 0);
  const biggest = [...creditable].sort((a, b) => b.leftPaise - a.leftPaise)[0];
  const [open, setOpen] = useState(false);
  const [lineId, setLineId] = useState<string>(biggest?.id ?? "all");
  const [amount, setAmount] = useState("");
  const [kind, setKind] = useState<(typeof KINDS)[number]["key"]>("price_drop");
  const [note, setNote] = useState("");
  const [mode, setMode] = useState<Mode>(props.defaultMode);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const clientUuid = useRef("");
  const approval = useApproval();

  const paise = rupeesToPaise(amount) ?? 0;
  const maxPaise = lineId === "all" ? creditable.reduce((s, l) => s + l.leftPaise, 0) : (creditable.find((l) => l.id === lineId)?.leftPaise ?? 0);
  const parts = splitParts(paise, lineId, creditable);
  const totals = valueNoteTotals(
    parts.map((p) => ({ amountPaise: p.amountPaise, gstRate: p.line.gstRate, cessRate: p.line.cessRate, taxFree: p.line.taxFree })),
    props.interState,
  );
  const offDue = gst ? Math.min(props.amountDuePaise, paise) : 0;
  const back = paise - offDue;
  const label = KINDS.find((k) => k.key === kind)!.label;

  function reset(next: boolean) {
    if (pending) return;
    setOpen(next);
    if (next) {
      clientUuid.current = crypto.randomUUID();
      setAmount("");
      setError(null);
      setNote("");
      setLineId(biggest?.id ?? "all");
      setMode(props.defaultMode);
    }
  }

  async function save(approvalId: string | null = null) {
    setError(null);
    if (paise <= 0) return setError("Enter the amount to give back");
    if (paise > maxPaise) return setError(`Only ${formatINR(maxPaise)} can still be credited`);
    const reason = note.trim() ? `${label}: ${note.trim()}` : label;
    setPending(true);
    if (gst) {
      const r = await valueCreditNoteAction({
        invoice_id: props.invoiceId,
        client_uuid: clientUuid.current,
        reason,
        kind,
        lines: parts.map((p) => ({ invoice_item_id: p.line.id, amount_paise: p.amountPaise })),
        refund_mode: back > 0 ? mode : null,
        approval_id: approvalId,
      }).catch(() => null);
      setPending(false);
      if (!r) return setError("Could not reach the server. Check your connection and try again.");
      if (!r.ok) {
        setError(r.error);
        // Cash back above this person's cash-refund limit: a manager approves on this screen, then it is saved.
        if (!approvalId && props.outletId && mode === "cash" && /need a manager/i.test(r.error)) {
          const ok = await approval.request("return_override", {
            outletId: props.outletId,
            reason,
            amountPaise: back,
            documentType: "bill",
            documentId: props.invoiceId,
            documentLabel: props.invoiceNumber,
            summary: `${label}: ${formatINR(back)} back in cash on ${props.invoiceNumber}`,
          });
          if (ok) await save(ok.id);
        }
        return;
      }
      toast.success(`Credit note ${r.data.credit_note_number} for ${formatINR(r.data.total_paise)}`);
      setOpen(false);
      router.push(`/app/sales/credit-notes/${r.data.credit_note_id}`);
      return;
    }
    const r = await commercialCreditNoteAction({
      client_uuid: clientUuid.current,
      invoice_id: props.invoiceId,
      amount_paise: paise,
      reason,
      refund_mode: mode === "store_credit" ? null : mode,
    }).catch(() => null);
    setPending(false);
    if (!r) return setError("Could not reach the server. Check your connection and try again.");
    if (!r.ok) return setError(r.error);
    toast.success(
      `Discount note ${r.data.note_number}: ${r.data.khata_paise > 0 ? `${formatINR(r.data.khata_paise)} off the khata` : ""}${r.data.khata_paise > 0 && r.data.refund_paise > 0 ? ", " : ""}${r.data.refund_paise > 0 ? `${formatINR(r.data.refund_paise)} paid back` : ""}`,
    );
    setOpen(false);
    router.refresh();
  }

  if (creditable.length === 0) return null;

  return (
    <>
    <Dialog open={open} onOpenChange={reset}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <BadgeIndianRupee aria-hidden /> Price drop / discount
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Money back on {props.invoiceNumber}</DialogTitle>
          <DialogDescription>
            {gst
              ? "Nothing comes back: no stock or serial changes. The GST is worked back at the item's rate on a credit note dated today."
              : props.taxed
                ? `GST credit notes for this bill closed on ${formatDate(deadline)} (section 34). This is a discount outside GST: no GST is reduced and it is not in GSTR-1.`
                : "No GST was charged on this bill, so this is a discount outside GST."}
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="flex flex-wrap gap-2">
            {KINDS.map((k) => (
              <button
                key={k.key}
                type="button"
                aria-pressed={kind === k.key}
                onClick={() => setKind(k.key)}
                className={cn("rounded-full border px-3 py-1.5 text-sm", kind === k.key ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted")}
              >
                {k.label}
              </button>
            ))}
          </div>
          {gst && creditable.length > 1 ? (
            <Field label="On" htmlFor="ca-line">
              <NativeSelect id="ca-line" value={lineId} onChange={(e) => setLineId(e.target.value)}>
                {creditable.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.description} (up to {formatINR(l.leftPaise)})
                  </option>
                ))}
                <option value="all">Whole bill, spread over the items</option>
              </NativeSelect>
            </Field>
          ) : null}
          <Field label="Amount to give back (GST included)" htmlFor="ca-amount" required hint={`Up to ${formatINR(maxPaise)}`}>
            <MoneyInput id="ca-amount" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          {gst && paise > 0 ? (
            <p className="rounded-lg bg-muted px-3 py-2 text-sm tabular">
              Taxable {formatINR(totals.taxablePaise)} ·{" "}
              {props.interState ? `IGST ${formatINR(totals.igstPaise)}` : `CGST ${formatINR(totals.cgstPaise)} · SGST ${formatINR(totals.sgstPaise)}`}
              {totals.cessPaise ? ` · Cess ${formatINR(totals.cessPaise)}` : ""}
              {totals.roundOffPaise ? ` · Round off ${formatINR(totals.roundOffPaise)}` : ""} = {formatINR(paise)}
            </p>
          ) : null}
          {offDue > 0 ? <p className="text-sm">{formatINR(offDue)} comes off what the customer still owes on this bill.</p> : null}
          {back > 0 || !gst ? (
            <div className="grid gap-2">
              <p className="text-sm font-medium">{gst ? `${formatINR(back)} goes back by` : "Paid back by (if more than they owe)"}</p>
              <div className="flex flex-wrap gap-2">
                {MODES.filter((m) => gst || m.key !== "store_credit").map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    aria-pressed={mode === m.key}
                    onClick={() => setMode(m.key)}
                    className={cn("rounded-full border px-3 py-1.5 text-sm", mode === m.key ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted")}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          <Field label="Note (optional)" htmlFor="ca-note">
            <Input id="ca-note" value={note} maxLength={120} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Price protection, new price ₹45,990" />
          </Field>
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Close
            </Button>
            <SubmitButton pending={pending} pendingText="Saving…">
              {gst ? "Make credit note" : "Make discount note"}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {approval.dialog}
    </>
  );
}
