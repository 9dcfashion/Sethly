"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { formatMobile } from "@/lib/gst";
import { istDateString } from "@/lib/dates";
import { addAdjustmentAction, addLinkedPayerAction, removeLinkedPayerAction, setCreditLimitAction, setOpeningBalanceAction } from "@/lib/khata/actions";
import type { LinkedPayer } from "@/lib/khata/types";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

interface BaseProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customerId: string;
  customerName: string;
}

function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="flex items-start gap-2 text-sm text-destructive" role="alert">
      <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden /> {message}
    </p>
  );
}

function parseAmount(text: string): number | null {
  const paise = rupeesToPaise(text.trim());
  return paise !== null && paise > 0 ? paise : null;
}

// ── Opening balance ─────────────────────────────────────────────────────────

/** The balance from the old paper bahi-khata, entered once with its date. */
export function OpeningBalanceDialog({ open, onOpenChange, customerId, customerName }: BaseProps) {
  const router = useRouter();
  const { run, pending } = useAction();
  const today = istDateString();
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(`${today.slice(0, 7)}-01`);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit() {
    const paise = parseAmount(amount);
    if (!paise) return setError("Enter the amount they owed in the old khata");
    if (date > today) return setError("The date cannot be in the future");
    run(() => setOpeningBalanceAction({ customer_id: customerId, amount_paise: paise, date, note }), {
      success: "Opening balance saved",
      silentError: true,
      onSuccess: () => {
        onOpenChange(false);
        router.refresh();
      },
      onError: setError,
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Opening balance</DialogTitle>
          <DialogDescription>
            What {customerName} owed in your old khata book. It is entered once; later payments clear it first.
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Amount owed" htmlFor="opening-amount" required>
              <MoneyInput id="opening-amount" autoFocus value={amount} onChange={(e) => (setAmount(e.target.value), setError(null))} />
            </Field>
            <Field label="As on" htmlFor="opening-date" required>
              <Input id="opening-date" type="date" max={today} value={date} onChange={(e) => setDate(e.target.value || today)} />
            </Field>
          </div>
          <Field label="Note" htmlFor="opening-note" hint="e.g. page 42 of the old book">
            <Input id="opening-note" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <FormError message={error} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
              Save opening balance
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ── Correction ──────────────────────────────────────────────────────────────

/** Add to the khata (bounced cheque, an old amount found later) or take off the old balance. */
export function AdjustmentDialog({ open, onOpenChange, customerId, customerName }: BaseProps) {
  const router = useRouter();
  const { run, pending } = useAction();
  const today = istDateString();
  const [direction, setDirection] = useState<"debit" | "credit">("debit");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(today);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit() {
    const paise = parseAmount(amount);
    if (!paise) return setError("Enter the amount");
    if (note.trim().length < 3) return setError("Write a reason, e.g. \"Cheque 004512 bounced\"");
    run(() => addAdjustmentAction({ customer_id: customerId, direction, amount_paise: paise, date, note }), {
      success: "Khata corrected",
      silentError: true,
      onSuccess: () => {
        onOpenChange(false);
        router.refresh();
      },
      onError: setError,
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Correct the khata</DialogTitle>
          <DialogDescription>
            For {customerName}. The correction shows on the statement with your reason. To lower a bill, make a return on the bill instead.
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div role="radiogroup" aria-label="Correction" className="grid grid-cols-2 gap-2">
            {(
              [
                ["debit", "Add to khata", "They owe more"],
                ["credit", "Take off", "Lower the old balance"],
              ] as const
            ).map(([value, label, hint]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={direction === value}
                onClick={() => setDirection(value)}
                className={cn(
                  "rounded-lg border px-3 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                  direction === value ? "border-primary bg-primary/10" : "hover:bg-muted",
                )}
              >
                <span className="block text-sm font-medium">{label}</span>
                <span className="block text-xs text-muted-foreground">{hint}</span>
              </button>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Amount" htmlFor="adjust-amount" required>
              <MoneyInput id="adjust-amount" autoFocus value={amount} onChange={(e) => (setAmount(e.target.value), setError(null))} />
            </Field>
            <Field label="Date" htmlFor="adjust-date" required>
              <Input id="adjust-date" type="date" max={today} value={date} onChange={(e) => setDate(e.target.value || today)} />
            </Field>
          </div>
          <Field label="Reason" htmlFor="adjust-note" required>
            <Input
              id="adjust-note"
              maxLength={300}
              placeholder={direction === "debit" ? "e.g. Cheque 004512 bounced" : "e.g. Old book total was wrong"}
              value={note}
              onChange={(e) => (setNote(e.target.value), setError(null))}
            />
          </Field>
          <FormError message={error} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
              Save correction
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ── Credit limit ────────────────────────────────────────────────────────────

export function CreditLimitDialog({
  open,
  onOpenChange,
  customerId,
  customerName,
  limitPaise,
  balancePaise,
}: BaseProps & { limitPaise: number | null; balancePaise: number }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [amount, setAmount] = useState(limitPaise === null ? "" : paiseToRupees(limitPaise));
  const [error, setError] = useState<string | null>(null);

  function save(limit: number | null) {
    run(() => setCreditLimitAction({ customer_id: customerId, limit_paise: limit }), {
      success: limit === null ? "Credit limit removed" : "Credit limit saved",
      silentError: true,
      onSuccess: () => {
        onOpenChange(false);
        router.refresh();
      },
      onError: setError,
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Credit limit</DialogTitle>
          <DialogDescription>
            The most {customerName} may owe. Billing warns when a khata bill goes over it. {customerName} owes {formatINR(Math.max(balancePaise, 0))} now.
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            const text = amount.trim();
            if (text === "") return save(null);
            const paise = rupeesToPaise(text);
            if (paise === null || paise < 0) return setError("Enter a valid amount, or leave it empty for no limit");
            save(paise);
          }}
        >
          <Field label="Limit" htmlFor="limit-amount" hint="Leave empty for no limit. 0 means no khata at all.">
            <MoneyInput id="limit-amount" autoFocus value={amount} onChange={(e) => (setAmount(e.target.value), setError(null))} />
          </Field>
          <FormError message={error} />
          <DialogFooter>
            {limitPaise !== null ? (
              <Button type="button" variant="outline" onClick={() => save(null)} disabled={pending}>
                Remove limit
              </Button>
            ) : null}
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
              Save limit
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ── Linked payers ───────────────────────────────────────────────────────────

/** Other people who buy on this khata (husband, office staff): their number finds the account at billing. */
export function LinkedPayersDialog({
  open,
  onOpenChange,
  customerId,
  customerName,
  payers,
  canManage,
}: BaseProps & { payers: LinkedPayer[]; canManage: boolean }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [error, setError] = useState<string | null>(null);

  function add() {
    if (!name.trim()) return setError("Type their name");
    run(() => addLinkedPayerAction({ customer_id: customerId, name, phone }), {
      success: "Number added",
      silentError: true,
      onSuccess: () => {
        setName("");
        setPhone("");
        setError(null);
        router.refresh();
      },
      onError: setError,
    });
  }

  function remove(id: string) {
    run(() => removeLinkedPayerAction({ id, customer_id: customerId }), {
      onSuccess: () => {
        toast.success("Number removed");
        router.refresh();
      },
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Other numbers on this khata</DialogTitle>
          <DialogDescription>
            Family or office staff who buy on {customerName}&apos;s account. Typing any of these numbers at billing finds this khata.
          </DialogDescription>
        </DialogHeader>
        {payers.length ? (
          <ul className="grid gap-1 rounded-lg border p-1">
            {payers.map((p) => (
              <li key={p.id} className="flex items-center gap-3 rounded-md px-2 py-1.5">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{p.name}</span>
                  <span className="tabular block text-xs text-muted-foreground">{formatMobile(p.phone)}</span>
                </span>
                {canManage ? (
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove ${p.name}`} disabled={pending} onClick={() => remove(p.id)}>
                    <Trash2 aria-hidden />
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No other numbers yet.</p>
        )}
        {canManage ? (
          <form
            noValidate
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              add();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Name" htmlFor="payer-name">
                <Input id="payer-name" maxLength={100} placeholder="e.g. Mr Sharma" value={name} onChange={(e) => (setName(e.target.value), setError(null))} />
              </Field>
              <Field label="Mobile" htmlFor="payer-phone">
                <Input id="payer-phone" inputMode="tel" maxLength={16} value={phone} onChange={(e) => (setPhone(e.target.value), setError(null))} />
              </Field>
            </div>
            <FormError message={error} />
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
              Add number
            </Button>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
