"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertCircle, Ban, CheckCircle2, Landmark, Loader2, Search, Users, X } from "lucide-react";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { formatDate, istDateString } from "@/lib/dates";
import { formatMobile } from "@/lib/gst";
import {
  applyGroupAdvanceAction,
  bounceChequeAction,
  clearChequeAction,
  closeUnmatchedAction,
  deleteGroupAction,
  matchUnmatchedAction,
  openDisputeAction,
  parkUnmatchedAction,
  resolveDisputeAction,
  saveGroupAction,
  searchKhataCustomersAction,
} from "@/lib/khata/actions";
import { RECEIPT_MODE_LABELS, type KhataSummary, type PendingCheque, type PendingChequeRow, type UnmatchedReceipt } from "@/lib/khata/types";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="flex items-start gap-2 text-sm text-destructive" role="alert">
      <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden /> {message}
    </p>
  );
}

const rupeesText = (paise: number) => (paise > 0 ? paiseToRupees(paise).replace(/\.00$/, "") : "");

// ── Cheques ─────────────────────────────────────────────────────────────────

/** "Cleared" (1 tap) and "Returned" (dialog with the charge pre-filled) for one cheque. */
export function ChequeButtons({
  cheque,
  customerId,
  customerName,
  defaultChargePaise,
  compact = false,
}: {
  cheque: PendingCheque;
  customerId: string;
  customerName: string;
  defaultChargePaise: number | null;
  compact?: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [bouncing, setBouncing] = useState(false);
  return (
    <>
      <div className="flex gap-2">
        <Button
          type="button"
          size={compact ? "sm" : "default"}
          disabled={pending}
          onClick={() =>
            run(() => clearChequeAction({ receipt_id: cheque.id, customer_id: customerId }), {
              success: (r) => `Cheque cleared. ${r.balanceAfterPaise > 0 ? `${customerName} now owes ${formatINR(r.balanceAfterPaise)}` : "Khata is clear"}`,
              onSuccess: () => router.refresh(),
            })
          }
        >
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : <CheckCircle2 aria-hidden />} Cleared
        </Button>
        <Button type="button" variant="outline" size={compact ? "sm" : "default"} onClick={() => setBouncing(true)}>
          <Ban aria-hidden /> Returned
        </Button>
      </div>
      {bouncing ? (
        <BounceChequeDialog
          open
          onOpenChange={setBouncing}
          cheque={cheque}
          customerId={customerId}
          customerName={customerName}
          defaultChargePaise={defaultChargePaise}
        />
      ) : null}
    </>
  );
}

function BounceChequeDialog({
  open,
  onOpenChange,
  cheque,
  customerId,
  customerName,
  defaultChargePaise,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cheque: PendingCheque;
  customerId: string;
  customerName: string;
  defaultChargePaise: number | null;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const today = istDateString();
  const [date, setDate] = useState(today);
  const [charge, setCharge] = useState(rupeesText(defaultChargePaise ?? 0));
  const [error, setError] = useState<string | null>(null);

  function submit() {
    const chargePaise = charge.trim() === "" ? 0 : rupeesToPaise(charge);
    if (chargePaise === null || chargePaise < 0) return setError("Enter the bounce charge, or leave it empty");
    if (date > today || date < cheque.date) return setError(`Pick a day between ${formatDate(cheque.date)} and today`);
    run(() => bounceChequeAction({ receipt_id: cheque.id, customer_id: customerId, bounced_on: date, charge_paise: chargePaise }), {
      silentError: true,
      success: (r) =>
        `Cheque marked returned. ${r.reopened.length ? `${r.reopened.length} ${r.reopened.length === 1 ? "bill is" : "bills are"} due again. ` : ""}${customerName} owes ${formatINR(r.balanceAfterPaise)}.`,
      onSuccess: () => {
        onOpenChange(false);
        router.refresh();
      },
      onError: setError,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Cheque returned unpaid</DialogTitle>
          <DialogDescription>
            {formatINR(cheque.amount_paise)} cheque{cheque.reference ? ` ${cheque.reference}` : ""} from {customerName}, received {formatDate(cheque.date)}. Anything
            it had paid becomes due again with its own date.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Came back on" htmlFor="bounce-date">
            <Input id="bounce-date" type="date" min={cheque.date} max={today} value={date} onChange={(e) => setDate(e.target.value || today)} />
          </Field>
          <Field label="Bounce charge to customer" htmlFor="bounce-charge" hint="No GST on this charge">
            <MoneyInput id="bounce-charge" placeholder="0" value={charge} onChange={(e) => setCharge(e.target.value)} />
          </Field>
        </div>
        <FormError message={error} />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
            Close
          </Button>
          <Button type="button" variant="destructive" onClick={submit} disabled={pending}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Mark returned
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Customer page: cheques waiting, disputes, group ─────────────────────────

/** Shown under the khata cards when there is something to act on. */
export function KhataExtras({
  customer,
  summary,
  can,
}: {
  customer: { id: string; name: string };
  summary: KhataSummary;
  can: { manageKhata: boolean; receive: boolean; manageCustomer: boolean };
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const cheques = summary.pending_cheques ?? [];
  const bounced = summary.bounced_cheques ?? [];
  const disputes = summary.disputes ?? [];
  const group = summary.group ?? null;
  const groupOwes = (group?.members ?? []).filter((m) => m.id !== customer.id && Number(m.balance_paise) > 0);
  const groupAdvance = (group?.members ?? []).reduce((s, m) => s + Math.max(0, -Number(m.balance_paise)), 0);
  if (!cheques.length && !bounced.length && !disputes.length && !group) return null;

  return (
    <div className="mb-4 grid gap-3 lg:grid-cols-2">
      {cheques.length ? (
        <section aria-label="Cheques not cleared" className="rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3">
          <p className="text-sm font-semibold text-amber-900">
            <Landmark className="mr-1 inline size-4" aria-hidden /> Cheques not cleared: {formatINR(Number(summary.pending_cheque_paise ?? 0))} (not taken off yet)
          </p>
          <ul className="mt-2 grid gap-2">
            {cheques.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="tabular text-sm">
                  {formatINR(Number(c.amount_paise))} · {c.reference ? `cheque ${c.reference} · ` : ""}
                  {formatDate(c.date)}
                </span>
                {can.manageKhata ? (
                  <ChequeButtons
                    compact
                    cheque={{ ...c, amount_paise: Number(c.amount_paise) }}
                    customerId={customer.id}
                    customerName={customer.name}
                    defaultChargePaise={summary.cheque_bounce_charge_paise ?? null}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {bounced.length ? (
        <p className="rounded-xl border border-red-200 bg-red-50/60 px-4 py-3 text-sm text-red-900">
          <Ban className="mr-1 inline size-4" aria-hidden />
          Cheque returned unpaid: {bounced.map((b) => `${formatINR(Number(b.amount_paise))} on ${formatDate(b.bounced_on)}`).join(", ")}. Take the next payment in cash or UPI.
        </p>
      ) : null}

      {disputes.length ? (
        <section aria-label="Disputed" className="rounded-xl border bg-card px-4 py-3">
          <p className="text-sm font-semibold">Disputed (left out of reminders and of oldest-first settling)</p>
          <ul className="mt-2 grid gap-2">
            {disputes.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>
                  <span className="tabular font-medium">{formatINR(Number(d.amount_paise))}</span> on {d.kind === "invoice" ? `bill ${d.label}` : d.label} · {d.reason}
                </span>
                {can.manageKhata ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() =>
                      run(() => resolveDisputeAction({ id: d.id, customer_id: customer.id, resolution: "Settled" }), {
                        success: "Dispute closed. The amount is due as normal.",
                        onSuccess: () => router.refresh(),
                      })
                    }
                  >
                    Dispute settled
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {group ? (
        <section aria-label="Group" className="rounded-xl border bg-card px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold">
              <Users className="mr-1 inline size-4" aria-hidden /> Group {group.name}
            </p>
            <Link href={`/app/khata/groups/${group.id}`} className="text-sm font-medium text-primary hover:underline">
              Group statement
            </Link>
          </div>
          <ul className="mt-1.5 grid gap-1 text-sm">
            {group.members.map((m) => (
              <li key={m.id} className="flex justify-between gap-2">
                <Link href={`/app/customers/${m.id}`} className={cn("truncate hover:underline", m.id === customer.id && "font-semibold")}>
                  {m.name}
                  {m.id === group.head_customer_id ? " (head office)" : ""}
                </Link>
                <span className="tabular shrink-0">
                  {Number(m.balance_paise) < 0 ? `${formatINR(-Number(m.balance_paise))} advance` : formatINR(Number(m.balance_paise))}
                </span>
              </li>
            ))}
          </ul>
          {can.receive && groupAdvance > 0 && (groupOwes.length > 0 || Number(summary.balance_paise) > 0) ? (
            <Button
              type="button"
              size="sm"
              className="mt-2"
              disabled={pending}
              onClick={() =>
                run(() => applyGroupAdvanceAction({ group_id: group.id, customer_id: customer.id }), {
                  success: (r) => (r.usedPaise > 0 ? `${formatINR(r.usedPaise)} of advance used on the group's bills` : "Nothing to settle"),
                  onSuccess: () => router.refresh(),
                })
              }
            >
              Use the advance on the group&apos;s bills
            </Button>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

// ── Dispute an amount ───────────────────────────────────────────────────────

export function DisputeDialog({
  open,
  onOpenChange,
  customerId,
  summary,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customerId: string;
  summary: KhataSummary;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const items = summary.open_items.filter((i) => !(i.disputed_paise ?? 0));
  const [itemId, setItemId] = useState(items[items.length - 1]?.id ?? "");
  const item = items.find((i) => i.id === itemId) ?? null;
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit() {
    if (!item) return setError("Pick the bill");
    const paise = amount.trim() === "" ? undefined : rupeesToPaise(amount);
    if (paise === null || (paise !== undefined && (paise <= 0 || paise > Number(item.due_paise)))) {
      return setError(`Enter up to ${formatINR(Number(item.due_paise))}, or leave it empty for all of it`);
    }
    if (reason.trim().length < 3) return setError("Write what the dispute is about");
    run(() => openDisputeAction({ customer_id: customerId, kind: item.kind, id: item.id, amount_paise: paise, reason }), {
      silentError: true,
      success: "Marked as disputed. It stays open and out of reminders.",
      onSuccess: () => {
        onOpenChange(false);
        router.refresh();
      },
      onError: setError,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Mark an amount as disputed</DialogTitle>
          <DialogDescription>The customer does not agree to pay it yet (late delivery, short supply). It stays on the khata, open.</DialogDescription>
        </DialogHeader>
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing unpaid to dispute.</p>
        ) : (
          <div className="grid gap-3">
            <Field label="Bill" htmlFor="dispute-item">
              <select id="dispute-item" className="h-10 rounded-lg border bg-background px-2 text-sm" value={itemId} onChange={(e) => setItemId(e.target.value)}>
                {items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.kind === "invoice" ? `Bill ${i.label}` : i.label} · {formatDate(i.date)} · {formatINR(Number(i.due_paise))} due
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Disputed amount" htmlFor="dispute-amount" hint={item ? `Empty = all ${formatINR(Number(item.due_paise))}` : undefined}>
              <MoneyInput id="dispute-amount" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
            <Field label="Why" htmlFor="dispute-reason">
              <Input id="dispute-reason" maxLength={300} placeholder="Late delivery deduction" value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          </div>
        )}
        <FormError message={error} />
        <DialogFooter>
          <Button type="button" variant="brand" onClick={submit} disabled={pending || items.length === 0}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Mark disputed
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Customer picker (search by name, phone, GSTIN) ──────────────────────────

type CustomerHit = { id: string; name: string; phone: string | null; gstin: string | null };

export function CustomerPicker({ onPick, exclude = [], autoFocus = false }: { onPick: (c: CustomerHit) => void; exclude?: string[]; autoFocus?: boolean }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<CustomerHit[]>([]);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    const n = ++seq.current;
    const t = setTimeout(() => {
      setBusy(true);
      searchKhataCustomersAction({ q: term }).then(
        (r) => {
          if (n !== seq.current) return;
          setBusy(false);
          setHits(r.ok ? r.data : []);
        },
        () => n === seq.current && setBusy(false),
      );
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const shown = q.trim().length < 2 ? [] : hits.filter((h) => !exclude.includes(h.id));
  return (
    <div className="grid gap-1.5">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          type="search"
          autoFocus={autoFocus}
          className="pl-8"
          placeholder="Name, phone or GSTIN"
          aria-label="Find customer"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {busy ? <Loader2 className="absolute top-1/2 right-2.5 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden /> : null}
      </div>
      {shown.length ? (
        <ul className="grid max-h-48 gap-0.5 overflow-y-auto rounded-lg border p-1">
          {shown.map((h) => (
            <li key={h.id}>
              <button
                type="button"
                className="w-full rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
                onClick={() => {
                  onPick(h);
                  setQ("");
                  setHits([]);
                }}
              >
                <span className="font-medium">{h.name}</span>
                <span className="tabular block text-xs text-muted-foreground">{[h.phone ? formatMobile(h.phone) : null, h.gstin].filter(Boolean).join(" · ")}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : q.trim().length >= 2 && !busy ? (
        <p className="text-xs text-muted-foreground">No customer found.</p>
      ) : null}
    </div>
  );
}

// ── Group (head office + branches) ──────────────────────────────────────────

export function GroupDialog({
  open,
  onOpenChange,
  customer,
  group,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customer: { id: string; name: string };
  group: KhataSummary["group"];
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [name, setName] = useState(group?.name ?? customer.name.replace(/\s*\(.*\)\s*$/, ""));
  const headId = group?.head_customer_id ?? customer.id;
  const [members, setMembers] = useState<Array<{ id: string; name: string }>>(
    group ? group.members.filter((m) => m.id !== headId).map((m) => ({ id: m.id, name: m.name })) : [],
  );
  const [error, setError] = useState<string | null>(null);
  const headName = group?.members.find((m) => m.id === headId)?.name ?? customer.name;

  function submit() {
    if (!name.trim()) return setError("Give the group a name");
    run(() => saveGroupAction({ id: group?.id, name, head_customer_id: headId, member_ids: members.map((m) => m.id) }), {
      silentError: true,
      success: "Group saved",
      onSuccess: () => {
        onOpenChange(false);
        router.refresh();
      },
      onError: setError,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{group ? "Group" : "Make a group"}</DialogTitle>
          <DialogDescription>
            A head office and its branches (each its own GSTIN and khata). One payment can settle any member&apos;s bills, and you get one statement for all.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <Field label="Group name" htmlFor="group-name">
            <Input id="group-name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <div className="grid gap-1.5">
            <p className="text-sm font-medium">Members</p>
            <ul className="grid gap-1">
              <li className="flex items-center justify-between rounded-lg border px-3 py-2 text-sm">
                <span>
                  {headName} <span className="text-muted-foreground">(head office)</span>
                </span>
              </li>
              {members.map((m) => (
                <li key={m.id} className="flex items-center justify-between rounded-lg border px-3 py-2 text-sm">
                  <span>{m.name}</span>
                  <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${m.name}`} onClick={() => setMembers((list) => list.filter((x) => x.id !== m.id))}>
                    <X aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
            <CustomerPicker exclude={[headId, ...members.map((m) => m.id)]} onPick={(c) => setMembers((list) => [...list, { id: c.id, name: c.name }])} />
          </div>
        </div>
        <FormError message={error} />
        <DialogFooter className="gap-2 sm:justify-between">
          {group ? (
            <Button
              type="button"
              variant="ghost"
              className="text-destructive"
              disabled={pending}
              onClick={() =>
                run(() => deleteGroupAction({ id: group.id, customer_id: customer.id }), {
                  success: "Group removed. Each khata stays as it is.",
                  onSuccess: () => {
                    onOpenChange(false);
                    router.refresh();
                  },
                })
              }
            >
              Remove group
            </Button>
          ) : (
            <span />
          )}
          <Button type="button" variant="brand" onClick={submit} disabled={pending}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Save group
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Who owes me: money not matched yet, cheques to clear ────────────────────

export function UnmatchedMoney({ rows, outletId, canClose }: { rows: UnmatchedReceipt[]; outletId: string | null; canClose: boolean }) {
  const [adding, setAdding] = useState(false);
  const [matching, setMatching] = useState<UnmatchedReceipt | null>(null);
  return (
    <section aria-label="Money not matched yet" className="mb-4 rounded-xl border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">
          Money not matched yet{rows.length ? `: ${formatINR(rows.reduce((s, r) => s + r.amount_paise, 0))}` : ""}
        </p>
        {outletId ? (
          <Button type="button" size="sm" variant="outline" onClick={() => setAdding(true)}>
            Add a payment with no name
          </Button>
        ) : null}
      </div>
      {rows.length ? (
        <ul className="mt-2 grid gap-2">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="tabular">
                <span className="font-medium">{formatINR(r.amount_paise)}</span> {RECEIPT_MODE_LABELS[r.mode]} · {formatDate(r.received_on)}
                {r.payer_name ? ` · from "${r.payer_name}"` : ""}
                {r.reference ? ` · ${r.reference}` : ""}
              </span>
              <Button type="button" size="sm" onClick={() => setMatching(r)}>
                Match to customer
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-xs text-muted-foreground">A UPI or bank credit with no name goes here until you know whose it is. It is never put on a khata by itself.</p>
      )}
      {adding && outletId ? <ParkDialog open onOpenChange={setAdding} outletId={outletId} /> : null}
      {matching ? <MatchDialog open onOpenChange={(o) => !o && setMatching(null)} row={matching} canClose={canClose} /> : null}
    </section>
  );
}

function ParkDialog({ open, onOpenChange, outletId }: { open: boolean; onOpenChange: (open: boolean) => void; outletId: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const today = istDateString();
  const [amount, setAmount] = useState("");
  const [mode, setMode] = useState<"upi" | "bank_transfer">("upi");
  const [date, setDate] = useState(today);
  const [payer, setPayer] = useState("");
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);
  const request = useRef(newClientUuid());

  function submit() {
    const paise = rupeesToPaise(amount.trim());
    if (!paise || paise <= 0) return setError("Enter the amount that came in");
    run(
      () =>
        parkUnmatchedAction({ outlet_id: outletId, amount_paise: paise, mode, received_on: date, payer_name: payer, reference, client_uuid: request.current }),
      {
        silentError: true,
        success: "Saved. Match it to the customer when you know whose it is.",
        onSuccess: () => {
          onOpenChange(false);
          router.refresh();
        },
        onError: setError,
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Payment with no name</DialogTitle>
          <DialogDescription>Money that came on the shop&apos;s UPI or bank and you do not know whose it is.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Amount" htmlFor="park-amount" required>
            <MoneyInput id="park-amount" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Field label="Came on" htmlFor="park-date">
            <Input id="park-date" type="date" max={today} value={date} onChange={(e) => setDate(e.target.value || today)} />
          </Field>
          <div role="radiogroup" aria-label="How" className="flex gap-2 sm:col-span-2">
            {(["upi", "bank_transfer"] as const).map((m) => (
              <Button key={m} type="button" role="radio" aria-checked={mode === m} size="sm" variant={mode === m ? "default" : "outline"} onClick={() => setMode(m)}>
                {RECEIPT_MODE_LABELS[m]}
              </Button>
            ))}
          </div>
          <Field label="Name shown by the bank / app" htmlFor="park-payer">
            <Input id="park-payer" maxLength={100} placeholder="ROHIT S" value={payer} onChange={(e) => setPayer(e.target.value)} />
          </Field>
          <Field label="Reference" htmlFor="park-ref">
            <Input id="park-ref" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} />
          </Field>
        </div>
        <FormError message={error} />
        <DialogFooter>
          <Button type="button" variant="brand" onClick={submit} disabled={pending}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MatchDialog({ open, onOpenChange, row, canClose }: { open: boolean; onOpenChange: (open: boolean) => void; row: UnmatchedReceipt; canClose: boolean }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [customer, setCustomer] = useState<CustomerHit | null>(null);
  const [closing, setClosing] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const request = useRef(newClientUuid());

  function match() {
    if (!customer) return setError("Pick the customer");
    run(() => matchUnmatchedAction({ id: row.id, customer_id: customer.id, client_uuid: request.current }), {
      silentError: true,
      success: (r) =>
        `${formatINR(row.amount_paise)} put on ${customer.name}'s khata (${r.receiptNumber}). ${r.balanceAfterPaise > 0 ? `Still owes ${formatINR(r.balanceAfterPaise)}.` : r.balanceAfterPaise < 0 ? `Advance ${formatINR(-r.balanceAfterPaise)}.` : "Khata is clear."}`,
      onSuccess: () => {
        onOpenChange(false);
        router.refresh();
      },
      onError: setError,
    });
  }

  function close() {
    if (note.trim().length < 3) return setError("Say what happened to this money");
    run(() => closeUnmatchedAction({ id: row.id, note }), {
      silentError: true,
      success: "Closed",
      onSuccess: () => {
        onOpenChange(false);
        router.refresh();
      },
      onError: setError,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Whose money is this?</DialogTitle>
          <DialogDescription>
            {formatINR(row.amount_paise)} {RECEIPT_MODE_LABELS[row.mode]} on {formatDate(row.received_on)}
            {row.payer_name ? ` from "${row.payer_name}"` : ""}. It settles their oldest bills first, dated the day it came.
          </DialogDescription>
        </DialogHeader>
        {closing ? (
          <Field label="What happened to it" htmlFor="unmatched-note">
            <Input id="unmatched-note" autoFocus maxLength={300} placeholder="Sent back to the payer" value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
        ) : customer ? (
          <div className="flex items-center justify-between rounded-lg border px-3 py-2 text-sm">
            <span>
              <span className="font-medium">{customer.name}</span>
              {customer.phone ? <span className="tabular block text-xs text-muted-foreground">{formatMobile(customer.phone)}</span> : null}
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={() => setCustomer(null)}>
              Change
            </Button>
          </div>
        ) : (
          <CustomerPicker autoFocus onPick={setCustomer} />
        )}
        <FormError message={error} />
        <DialogFooter className="gap-2 sm:justify-between">
          {canClose ? (
            <Button type="button" variant="ghost" onClick={() => (closing ? close() : setClosing(true))} disabled={pending}>
              {closing ? "Close it" : "Not our customer's"}
            </Button>
          ) : (
            <span />
          )}
          {!closing ? (
            <Button type="button" variant="brand" onClick={match} disabled={pending || !customer}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Put on {customer ? `${customer.name}'s` : "the"} khata
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ChequesToClear({ rows, canManage }: { rows: PendingChequeRow[]; canManage: boolean }) {
  if (!rows.length) return null;
  return (
    <section aria-label="Cheques not cleared" className="mb-4 rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3">
      <p className="text-sm font-semibold text-amber-900">
        Cheques not cleared: {formatINR(rows.reduce((s, r) => s + r.amount_paise, 0))} (not taken off any khata yet)
      </p>
      <ul className="mt-2 grid gap-2">
        {rows.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="tabular">
              <Link href={`/app/customers/${c.customer_id}`} className="font-medium hover:underline">
                {c.customer_name}
              </Link>{" "}
              · {formatINR(c.amount_paise)} · {c.reference ? `cheque ${c.reference} · ` : ""}
              {formatDate(c.date)}
            </span>
            {canManage ? <ChequeButtons compact cheque={c} customerId={c.customer_id} customerName={c.customer_name} defaultChargePaise={null} /> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
