"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertCircle, CheckCircle2, ChevronDown, Loader2, Printer } from "lucide-react";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { istDateString, formatDate } from "@/lib/dates";
import { khataSummaryAction, receivePaymentAction } from "@/lib/khata/actions";
import { previewSettlement, type SettleLine, type SettlePick } from "@/lib/khata/logic";
import { RECEIPT_MODES, RECEIPT_MODE_LABELS, type GroupOpenItem, type KhataSummary, type OpenItem, type ReceiptMode, type ReceivePaymentResult } from "@/lib/khata/types";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";
import { ReceiptShareButton } from "./receipt-share-button";

export interface ReceivePaymentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customerId: string;
  customerName: string;
  customerPhone: string | null;
  /** Where the money is taken (the drawer it goes into). */
  outletId: string;
  shopName: string;
  /** Already loaded (customer page). Otherwise it is fetched when the dialog opens. */
  summary?: KhataSummary | null;
  onSaved?: (result: ReceivePaymentResult) => void;
  /** Refresh the page's server data after saving (off on the POS, which keeps its own state). */
  refreshOnSave?: boolean;
}

const REFERENCE_HINT: Partial<Record<ReceiptMode, string>> = {
  upi: "UPI reference",
  card: "Last 4 digits or slip number",
  cheque: "Cheque number and bank",
  bank_transfer: "Transfer reference",
};

function itemTitle(item: OpenItem): string {
  const base = item.kind === "invoice" ? `Bill ${item.label}` : item.label;
  const member = (item as Partial<GroupOpenItem>).customer_name;
  return member ? `${base} · ${member}` : base;
}

/**
 * "Received" on a khata: amount + how it was paid. It settles the oldest unpaid
 * bills first (the screen shows which, before saving); the shop can pick bills
 * instead. Extra money stays as an advance for the next bill.
 */
export function ReceivePaymentDialog(props: ReceivePaymentDialogProps) {
  const { open, onOpenChange } = props;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        {open ? <ReceiveForm {...props} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function ReceiveForm({
  onOpenChange,
  customerId,
  customerName,
  customerPhone,
  outletId,
  shopName,
  summary: given,
  onSaved,
  refreshOnSave = true,
}: ReceivePaymentDialogProps) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [summary, setSummary] = useState<KhataSummary | null>(given ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [mode, setMode] = useState<ReceiptMode>("cash");
  const [more, setMore] = useState(false);
  const [date, setDate] = useState(() => istDateString());
  const [reference, setReference] = useState("");
  const [payer, setPayer] = useState("");
  const [note, setNote] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [groupOn, setGroupOn] = useState<boolean | null>(null);
  const [done, setDone] = useState<{ result: ReceivePaymentResult; lines: SettleLine[]; amountPaise: number; mode: ReceiptMode; date: string } | null>(null);
  const clientUuid = useRef(newClientUuid());
  const today = istDateString();

  useEffect(() => {
    if (given) return;
    let cancelled = false;
    khataSummaryAction(customerId).then(
      (r) => {
        if (cancelled) return;
        if (r.ok) setSummary(r.data);
        else setLoadError(r.error);
      },
      () => !cancelled && setLoadError("Could not reach the server. You can still save the payment."),
    );
    return () => {
      cancelled = true;
    };
  }, [customerId, given]);

  const items = useMemo(() => summary?.open_items ?? [], [summary]);
  const groupItems = useMemo(() => summary?.group_open_items ?? [], [summary]);
  const group = summary?.group ?? null;
  // A head office usually pays for its branches: settle the group's bills after its own.
  const settleGroup = groupItems.length > 0 && (groupOn ?? group?.head_customer_id === customerId);
  const balance = summary ? Number(summary.balance_paise) : null;
  const amountPaise = amount.trim() === "" ? 0 : rupeesToPaise(amount);
  const amountValid = amountPaise !== null && amountPaise > 0;
  const cheque = mode === "cheque";
  const choosable = [...items, ...groupItems];
  const picks: SettlePick[] = picked.map((id) => ({ kind: choosable.find((i) => i.id === id)?.kind ?? "invoice", id }));
  const preview = previewSettlement(items, amountValid ? amountPaise! : 0, choosing ? picks : [], { groupItems, group: settleGroup });

  function togglePick(id: string) {
    setPicked((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
    setError(null);
  }

  function submit() {
    if (pending) return;
    if (!amountValid) return setError("Enter the amount received");
    if (date > today) return setError("The payment date cannot be in the future");
    setError(null);
    const lines = preview.lines;
    const saved = { amountPaise: amountPaise!, mode, date };
    run(
      () =>
        receivePaymentAction({
          customer_id: customerId,
          outlet_id: outletId,
          amount_paise: amountPaise,
          mode,
          receipt_date: date === today ? undefined : date,
          reference,
          payer_name: payer,
          note,
          client_uuid: clientUuid.current,
          picks: choosing && picks.length ? picks : undefined,
          cheque_pending: cheque ? true : undefined,
          group: settleGroup ? true : undefined,
        }),
      {
        silentError: true,
        onSuccess: (result) => {
          setDone({ result, lines, ...saved });
          onSaved?.(result);
          if (refreshOnSave) router.refresh();
        },
        onError: (message) => setError(message),
      },
    );
  }

  if (done) {
    const { result } = done;
    return (
      <div className="grid gap-4">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CheckCircle2 className="size-5 text-emerald-600" aria-hidden />
            {result.chequePending ? `Cheque ${formatINR(done.amountPaise)} saved` : `${formatINR(done.amountPaise)} received`}
          </DialogTitle>
          <DialogDescription>
            Receipt <span className="tabular font-medium text-foreground">{result.receiptNumber}</span> from {customerName}
            {result.duplicate ? " (already saved earlier)" : ""}.
          </DialogDescription>
        </DialogHeader>
        {result.chequePending ? (
          <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-sm">
            Not cleared yet, so nothing is settled and the credit limit still counts the full khata. When the bank credits it, tap <strong>Cleared</strong> on
            the customer&apos;s khata; if it comes back, tap <strong>Returned</strong>.
          </p>
        ) : (
          <SettledList lines={done.lines} advancePaise={result.advancePaise} />
        )}
        <p className={cn("rounded-lg px-3 py-2.5 text-base font-semibold", result.balanceAfterPaise > 0 ? "bg-amber-50 text-amber-900" : "bg-emerald-50 text-emerald-900")}>
          {result.balanceAfterPaise > 0
            ? `Still owes ${formatINR(result.balanceAfterPaise)}`
            : result.balanceAfterPaise < 0
              ? `Advance with you: ${formatINR(-result.balanceAfterPaise)}`
              : "Khata is clear"}
        </p>
        <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
          <ReceiptShareButton
            customerId={customerId}
            phone={customerPhone}
            message={{
              shop: shopName,
              customerName,
              receiptNumber: result.receiptNumber,
              date: done.date,
              amountPaise: done.amountPaise,
              mode: done.mode,
              settled: result.chequePending ? [] : done.lines.map((l) => ({ label: l.item.kind === "invoice" ? l.item.label : itemTitle(l.item), amountPaise: l.amountPaise })),
              balanceAfterPaise: result.balanceAfterPaise,
              chequePending: result.chequePending,
            }}
          />
          <Button asChild variant="outline" className="self-center">
            <Link href={`/app/khata/receipts/${result.receiptId}?print=1`} target="_blank" rel="noopener">
              <Printer aria-hidden /> Print receipt
            </Link>
          </Button>
        </div>
        <Button type="button" size="lg" onClick={() => onOpenChange(false)} autoFocus>
          Done
        </Button>
      </div>
    );
  }

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>Receive payment</DialogTitle>
        <DialogDescription>
          {customerName}
          {balance === null ? "" : balance > 0 ? ` owes ${formatINR(balance)}` : balance < 0 ? ` has ${formatINR(-balance)} advance` : " owes nothing"}
          {balance !== null && balance > 0 ? ". It settles the oldest bills first." : "."}
        </DialogDescription>
      </DialogHeader>

      <fieldset disabled={pending} className="grid gap-4">
        <Field label="Amount received" htmlFor="khata-amount" required>
          <div className="flex gap-2">
            <div className="min-w-0 flex-1">
              <MoneyInput
                id="khata-amount"
                autoFocus
                placeholder="0"
                className="h-12 text-lg"
                value={amount}
                aria-invalid={amount !== "" && !amountValid ? true : undefined}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setError(null);
                }}
              />
            </div>
            {balance !== null && balance > 0 ? (
              <Button type="button" variant="outline" className="h-12" onClick={() => setAmount(paiseToRupees(balance))}>
                All {formatINR(balance)}
              </Button>
            ) : null}
          </div>
        </Field>

        <div role="radiogroup" aria-label="Paid by" className="grid grid-cols-3 gap-2 sm:grid-cols-5">
          {RECEIPT_MODES.map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              onClick={() => setMode(m)}
              className={cn(
                "h-11 rounded-lg border px-2 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                mode === m ? "border-primary bg-primary/10 text-foreground" : "bg-background text-muted-foreground hover:bg-muted",
              )}
            >
              {RECEIPT_MODE_LABELS[m]}
            </button>
          ))}
        </div>
        {REFERENCE_HINT[mode] ? (
          <Input
            aria-label={REFERENCE_HINT[mode]}
            placeholder={`${REFERENCE_HINT[mode]} (optional)`}
            maxLength={100}
            value={reference}
            onChange={(e) => setReference(e.target.value)}
          />
        ) : null}
        {cheque ? (
          <p className="-mt-2 text-sm text-muted-foreground">
            A cheque is shown on the khata but counted only when it clears. It then settles the bills below.
          </p>
        ) : null}

        {loadError ? (
          <p className="flex items-start gap-2 text-sm text-amber-800">
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden /> {loadError}
          </p>
        ) : !summary ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Loading the khata…
          </p>
        ) : items.length === 0 && groupItems.length === 0 ? (
          <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-sm">Nothing is due. The money stays as an advance and the next khata bill uses it.</p>
        ) : (
          <section aria-label="What this payment settles" className="grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium">{choosing ? "Settles the bills you tick first, then the oldest" : "Settles the oldest first"}</p>
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto px-0"
                onClick={() => {
                  setChoosing(!choosing);
                  setPicked([]);
                }}
              >
                {choosing ? "Oldest first" : "Choose bills"}
              </Button>
            </div>
            {groupItems.length > 0 && group ? (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={settleGroup} onCheckedChange={(v) => setGroupOn(v === true)} />
                Then settle the bills of {group.name} ({groupItems.length} unpaid at other members)
              </label>
            ) : null}
            {choosing ? (
              <ul className="grid max-h-56 gap-1 overflow-y-auto rounded-lg border p-1">
                {choosable.map((item) => {
                  const line = preview.lines.find((l) => l.item.id === item.id);
                  return (
                    <li key={item.id}>
                      <label className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 hover:bg-muted/60">
                        <Checkbox checked={picked.includes(item.id)} onCheckedChange={() => togglePick(item.id)} aria-label={itemTitle(item)} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{itemTitle(item)}</span>
                          <span className="tabular block text-xs text-muted-foreground">
                            {formatDate(item.date)} · {formatINR(item.due_paise)} due
                            {(item.disputed_paise ?? 0) > 0 ? ` · ${formatINR(item.disputed_paise ?? 0)} disputed` : ""}
                          </span>
                        </span>
                        {line ? <span className="tabular text-sm font-medium text-emerald-700">{formatINR(line.amountPaise)}</span> : null}
                      </label>
                    </li>
                  );
                })}
              </ul>
            ) : amountValid ? (
              <SettledList lines={preview.lines} advancePaise={preview.advancePaise} />
            ) : items.length > 0 ? (
              <p className="text-sm text-muted-foreground">
                {items.length} unpaid {items.length === 1 ? "item" : "items"}, oldest {formatDate(items[0].date)}.
              </p>
            ) : null}
            {amountValid ? (
              <p className="tabular text-sm">
                Still due after this: <span className="font-semibold">{formatINR(preview.dueAfterPaise)}</span>
                {preview.advancePaise > 0 ? (
                  <>
                    {" "}
                    · advance <span className="font-semibold">{formatINR(preview.advancePaise)}</span>
                  </>
                ) : null}
              </p>
            ) : null}
          </section>
        )}

        <div>
          <button
            type="button"
            className="inline-flex items-center gap-1 text-sm font-medium text-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            onClick={() => setMore(!more)}
            aria-expanded={more}
          >
            <ChevronDown className={cn("size-4 transition-transform", more && "rotate-180")} aria-hidden />
            Date, who paid, note
          </button>
          {more ? (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="Date received" htmlFor="khata-date">
                <Input id="khata-date" type="date" max={today} value={date} onChange={(e) => setDate(e.target.value || today)} />
              </Field>
              <Field label="Paid by" htmlFor="khata-payer" hint="If someone else brought it">
                <Input id="khata-payer" maxLength={100} placeholder="e.g. Mr Sharma" value={payer} onChange={(e) => setPayer(e.target.value)} />
              </Field>
              <Field label="Note" htmlFor="khata-note" className="sm:col-span-2">
                <Input id="khata-note" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
              </Field>
            </div>
          ) : null}
        </div>
      </fieldset>

      {error ? (
        <p className="flex items-start gap-2 text-sm text-destructive" role="alert">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden /> {error}
        </p>
      ) : null}
      <Button type="submit" variant="brand" size="lg" className="h-12 w-full text-base" disabled={pending} aria-busy={pending}>
        {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
        {pending ? "Saving…" : amountValid ? (cheque ? `Save cheque ${formatINR(amountPaise!)}` : `Save ${formatINR(amountPaise!)} ${RECEIPT_MODE_LABELS[mode]}`) : "Save payment"}
      </Button>
    </form>
  );
}

function SettledList({ lines, advancePaise }: { lines: SettleLine[]; advancePaise: number }) {
  if (lines.length === 0 && advancePaise <= 0) return null;
  return (
    <ul className="grid gap-1 rounded-lg border bg-muted/30 p-2 text-sm">
      {lines.map((l) => (
        <li key={l.item.id} className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate">
            {itemTitle(l.item)} <span className="tabular text-xs text-muted-foreground">{formatDate(l.item.date)}</span>
          </span>
          <span className="tabular shrink-0 text-right">
            {formatINR(l.amountPaise)}{" "}
            <span className={cn("text-xs", l.dueAfterPaise === 0 ? "text-emerald-700" : "text-amber-700")}>
              {l.dueAfterPaise === 0 ? "cleared" : `${formatINR(l.dueAfterPaise)} left`}
            </span>
          </span>
        </li>
      ))}
      {advancePaise > 0 ? (
        <li className="flex items-baseline justify-between gap-3 border-t pt-1">
          <span>Kept as advance</span>
          <span className="tabular font-medium">{formatINR(advancePaise)}</span>
        </li>
      ) : null}
    </ul>
  );
}
