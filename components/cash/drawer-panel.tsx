"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowDownToLine, ArrowUpFromLine, Bike, ChevronDown, Clock, Printer, ReceiptText, ShieldCheck, Undo2, Wallet } from "lucide-react";
import { toast } from "sonner";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  closeShiftAction,
  fixPaymentModeAction,
  openShiftAction,
  recordCashMovementAction,
  voidCashMovementAction,
} from "@/lib/cash/actions";
import { OUT_KIND_WORDS, PAID_OUT_CATEGORIES, PAYMENT_MODE_WORDS, PICKUP_CATEGORIES, entryHref, needsReason, sourceLabel, variance } from "@/lib/cash/drawer";
import type { CashMovement, DrawerDay, DrawerEntry, DrawerModes, ShiftReport } from "@/lib/cash/types";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { NoteCount, type CountValue } from "./note-count";

const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
const signed = (paise: number) => (paise < 0 ? `− ${formatINR(-paise)}` : formatINR(paise));

type MoveKind = CashMovement["kind"];
type DialogState =
  | { kind: "open" }
  | { kind: "move"; move: MoveKind }
  | { kind: "close"; shift: ShiftReport }
  | { kind: "fix"; entry: DrawerEntry }
  | { kind: "void"; movement: CashMovement }
  | null;

export interface DrawerPanelProps {
  outletId: string;
  date: string;
  isToday: boolean;
  day: DrawerDay;
  /** approvals.grant: no PIN needed to take cash out or fix a payment mode. */
  canApprove: boolean;
  /** day.close or approvals.grant: may fix a payment mode (with a manager's PIN). */
  canFixMode: boolean;
  /** Shift open / cash entries (sales.create or day.close). */
  canWorkDrawer: boolean;
}

/**
 * The cash drawer on the Day close screen: the shift (open / close with a count, X
 * report), cash paid out / taken out / put in, and what should be in the drawer with
 * every line tappable down to its bills (a cash payment that was really UPI is fixed
 * from there, with a manager's PIN).
 */
export function DrawerPanel({ outletId, date, isToday, day, canApprove, canFixMode, canWorkDrawer }: DrawerPanelProps) {
  const [dialog, setDialog] = useState<DialogState>(null);
  const live = isToday && !day.closed && canWorkDrawer;
  const shift = day.open_shift;
  const close = () => setDialog(null);

  return (
    <section aria-labelledby="drawer-title" className="rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="drawer-title" className="flex items-center gap-2 font-semibold">
            <Wallet className="size-4 text-navy" aria-hidden /> Cash drawer
          </h2>
          <p className="text-xs text-muted-foreground">
            {shift
              ? `Shift ${shift.shift_no} · ${shift.opened_by_name ?? "Cashier"} · since ${time(shift.opened_at)} · started with ${formatINR(shift.opening_float_paise)}`
              : day.closed
                ? "This day is closed."
                : isToday
                  ? "No shift open. Open one with the cash in the drawer, or just close the day at night."
                  : "A past day."}
          </p>
        </div>
        {live ? (
          shift ? (
            <div className="flex gap-2">
              <Button asChild variant="outline" size="sm" className="h-9">
                <Link href={`/app/day-close/report?date=${date}&shift=${shift.id}`} target="_blank">
                  <Printer aria-hidden /> X report
                </Link>
              </Button>
              <Button size="sm" className="h-9" onClick={() => setDialog({ kind: "close", shift })}>
                Close shift
              </Button>
            </div>
          ) : (
            <Button size="sm" className="h-9" onClick={() => setDialog({ kind: "open" })}>
              Open shift
            </Button>
          )
        ) : null}
      </div>

      {live ? (
        <div className={cn("mb-4 grid gap-2", (day.riders?.length ?? 0) > 0 ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3")}>
          <Button variant="outline" className="h-auto min-h-12 flex-col gap-0.5 py-2 text-xs" onClick={() => setDialog({ kind: "move", move: "paid_out" })}>
            <ArrowUpFromLine className="size-4" aria-hidden />
            Paid out
          </Button>
          <Button variant="outline" className="h-auto min-h-12 flex-col gap-0.5 py-2 text-xs" onClick={() => setDialog({ kind: "move", move: "pickup" })}>
            <Wallet className="size-4" aria-hidden />
            Owner took cash
          </Button>
          <Button variant="outline" className="h-auto min-h-12 flex-col gap-0.5 py-2 text-xs" onClick={() => setDialog({ kind: "move", move: "cash_in" })}>
            <ArrowDownToLine className="size-4" aria-hidden />
            Cash put in
          </Button>
          {(day.riders?.length ?? 0) > 0 ? (
            <Button variant="outline" className="h-auto min-h-12 flex-col gap-0.5 py-2 text-xs" onClick={() => setDialog({ kind: "move", move: "rider_float" })}>
              <Bike className="size-4" aria-hidden />
              Float to rider
            </Button>
          ) : null}
        </div>
      ) : null}

      <DrawerBreakdown day={day} canFix={canFixMode} onFix={(entry) => setDialog({ kind: "fix", entry })} />
      <MoneyByMode modes={day.modes} />

      {day.movements.length > 0 ? (
        <div className="mt-4">
          <h3 className="mb-1.5 text-sm font-semibold">Cash in and out today</h3>
          <ul className="divide-y rounded-xl border">
            {day.movements.map((m) => (
              <li key={m.id} className={cn("flex items-center gap-3 px-3 py-2 text-sm", m.voided && "text-muted-foreground line-through")}>
                <span className="tabular w-16 shrink-0 text-xs text-muted-foreground">{time(m.created_at)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    {m.kind === "paid_out"
                      ? "Paid out"
                      : m.kind === "pickup"
                        ? `Taken by ${m.taken_by_name ?? "owner"}`
                        : m.kind === "rider_float"
                          ? `Float to ${m.rider_name ?? "rider"}`
                          : "Put in"}
                    {m.category && m.kind !== "rider_float" ? ` · ${m.category}` : ""}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {[m.note, m.by_name ? `by ${m.by_name}` : null, m.approved_by_name ? `PIN: ${m.approved_by_name}` : null, m.voided ? `taken back: ${m.void_reason}` : null]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                <span className="tabular shrink-0 font-semibold">{signed(m.kind === "cash_in" ? m.amount_paise : -m.amount_paise)}</span>
                {live && !m.voided ? (
                  <Button variant="ghost" size="icon" className="size-9 shrink-0" aria-label="Take back this entry" onClick={() => setDialog({ kind: "void", movement: m })}>
                    <Undo2 aria-hidden />
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {day.shifts.filter((s) => s.status === "closed").length > 0 ? (
        <div className="mt-4">
          <h3 className="mb-1.5 text-sm font-semibold">Shifts</h3>
          <ul className="divide-y rounded-xl border text-sm">
            {day.shifts
              .filter((s) => s.status === "closed")
              .map((s) => (
                <li key={s.id} className="flex items-center gap-3 px-3 py-2">
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">
                      Shift {s.shift_no} · {s.opened_by_name}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {time(s.opened_at)} to {s.closed_at ? time(s.closed_at) : "now"} · counted {formatINR(s.counted_cash_paise ?? 0)}
                      {s.variance_reason ? ` · ${s.variance_reason}` : ""}
                    </span>
                  </span>
                  <span
                    className={cn(
                      "tabular shrink-0 text-xs font-semibold",
                      (s.difference_paise ?? 0) < 0 ? "text-red-700" : (s.difference_paise ?? 0) > 0 ? "text-amber-700" : "text-emerald-700",
                    )}
                  >
                    {variance(0, s.difference_paise ?? 0, formatINR).text}
                  </span>
                  <Link href={`/app/day-close/report?date=${date}&shift=${s.id}`} target="_blank" className="text-xs text-primary underline-offset-4 hover:underline">
                    X report
                  </Link>
                </li>
              ))}
          </ul>
        </div>
      ) : null}

      <OpenShiftDialog open={dialog?.kind === "open"} onClose={close} outletId={outletId} day={day} />
      <CashMoveDialog
        open={dialog?.kind === "move"}
        kind={dialog?.kind === "move" ? dialog.move : "paid_out"}
        onClose={close}
        outletId={outletId}
        canApprove={canApprove}
        riders={day.riders ?? []}
      />
      <CloseShiftDialog
        shift={dialog?.kind === "close" ? dialog.shift : null}
        onClose={close}
        thresholdPaise={day.settings.variance_reason_paise}
      />
      <FixModeDialog entry={dialog?.kind === "fix" ? dialog.entry : null} onClose={close} outletId={outletId} canApprove={canApprove} />
      <VoidMoveDialog movement={dialog?.kind === "void" ? dialog.movement : null} onClose={close} />
    </section>
  );
}

/** Opening cash + each source = what should be in the drawer. Each line opens its bills. */
export function DrawerBreakdown({
  day,
  canFix,
  onFix,
}: {
  day: Pick<DrawerDay, "drawer" | "entries" | "float">;
  canFix?: boolean;
  onFix?: (entry: DrawerEntry) => void;
}) {
  const [openSource, setOpenSource] = useState<string | null>(null);
  const floatNote =
    day.float.source === "shift" ? "counted when the first shift opened" : day.float.source === "carried" ? "left in the drawer yesterday" : "no shift opened";
  return (
    <dl className="grid gap-1 text-sm">
      <div className="flex items-baseline justify-between gap-3 py-1">
        <dt className="text-muted-foreground">
          Cash at the start <span className="text-xs">({floatNote})</span>
        </dt>
        <dd className="tabular">{formatINR(day.drawer.float_paise)}</dd>
      </div>
      {day.drawer.components.map((c) => {
        const open = openSource === c.source;
        const entries = day.entries.filter((e) => e.source === c.source);
        return (
          <div key={c.source} className="rounded-lg">
            <button
              type="button"
              onClick={() => setOpenSource(open ? null : c.source)}
              aria-expanded={open}
              className="flex w-full items-baseline justify-between gap-3 rounded-lg py-1 text-left outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <dt className={cn("flex items-center gap-1", c.source === "bill_cancelled" ? "font-medium text-red-700" : "text-muted-foreground")}>
                <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} aria-hidden />
                {sourceLabel(c.source)} <span className="text-xs">({c.count})</span>
              </dt>
              <dd className="tabular">{signed(c.amount_paise)}</dd>
            </button>
            {open ? (
              <ul className="mb-2 ml-4 divide-y rounded-lg border bg-background text-xs">
                {entries.length === 0 ? <li className="px-2 py-1.5 text-muted-foreground">Too many to list here. See Sales.</li> : null}
                {entries.map((e) => {
                  const href = entryHref(e);
                  return (
                  <li key={`${e.source}-${e.ref_id}`} className="flex items-center gap-2 px-2 py-1.5">
                    <span className="tabular w-14 shrink-0 text-muted-foreground">{time(e.happened_at)}</span>
                    <span className="min-w-0 flex-1 truncate">
                      {href ? (
                        <Link href={href} className="font-medium text-primary underline-offset-4 hover:underline">
                          {e.label}
                        </Link>
                      ) : (
                        <span className="font-medium">{e.label}</span>
                      )}
                      {e.by_name ? <span className="text-muted-foreground"> · {e.by_name}</span> : null}
                      {e.fixed ? <span className="text-muted-foreground"> · mode fixed</span> : null}
                    </span>
                    <span className="tabular shrink-0">{signed(e.amount_paise)}</span>
                    {canFix && onFix && e.source === "cash_sale" && !e.fixed ? (
                      <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => onFix(e)}>
                        Not cash?
                      </Button>
                    ) : null}
                  </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        );
      })}
      <div className="mt-1 flex items-baseline justify-between gap-3 border-t pt-2.5">
        <dt className="font-semibold">Should be in the drawer</dt>
        <dd className="tabular text-lg font-bold">{formatINR(day.drawer.expected_paise)}</dd>
      </div>
    </dl>
  );
}

/**
 * Every rupee in and out by mode, once: money in (bills, khata, advances), tips, late
 * payments and what went back, refunds / supplier payments / paid-outs, and the net. Only
 * shown when there is more than plain bill money (wave 2).
 */
function MoneyByMode({ modes }: { modes: DrawerModes }) {
  const out = modes.out ?? [];
  const tips = modes.tips ?? [];
  const late = modes.late_payments;
  const checks = modes.checks;
  const extra = out.length > 0 || tips.length > 0 || (late?.in_paise ?? 0) > 0 || (checks?.to_verify_paise ?? 0) > 0 || (checks?.not_received_paise ?? 0) > 0;
  if (!extra) return null;
  const word = (m: string) => PAYMENT_MODE_WORDS[m] ?? m;
  return (
    <details className="mt-4 rounded-xl border px-3 py-2 text-sm">
      <summary className="cursor-pointer font-semibold">Money in and out by mode</summary>
      <dl className="mt-2 grid gap-1">
        {modes.modes.map((m) => (
          <div key={`in-${m.mode}`} className="flex justify-between gap-3">
            <dt className="text-muted-foreground">In · {word(m.mode)}</dt>
            <dd className="tabular">{formatINR(m.amount_paise)}</dd>
          </div>
        ))}
        {tips.map((t) => (
          <div key={`tip-${t.mode}`} className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Tips · {word(t.mode)}</dt>
            <dd className="tabular">{formatINR(t.amount_paise)}</dd>
          </div>
        ))}
        {late && late.in_paise > 0 ? (
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Late payments (not sales)</dt>
            <dd className="tabular">
              {formatINR(late.in_paise)}
              {late.refunded_paise > 0 ? ` · ${formatINR(late.refunded_paise)} given back` : ""}
              {late.open_paise > 0 ? ` · ${formatINR(late.open_paise)} still to give back` : ""}
            </dd>
          </div>
        ) : null}
        {out.map((o) => (
          <div key={`out-${o.mode}-${o.kind}`} className="flex justify-between gap-3">
            <dt className="text-muted-foreground">
              Out · {OUT_KIND_WORDS[o.kind] ?? o.kind} · {word(o.mode)}
            </dt>
            <dd className="tabular">− {formatINR(o.amount_paise)}</dd>
          </div>
        ))}
        {checks && checks.to_verify_paise > 0 ? (
          <div className="flex justify-between gap-3 text-amber-800">
            <dt>UPI taken offline, still to verify ({checks.to_verify_count})</dt>
            <dd className="tabular">{formatINR(checks.to_verify_paise)}</dd>
          </div>
        ) : null}
        {checks && checks.not_received_paise > 0 ? (
          <div className="flex justify-between gap-3 text-red-700">
            <dt>UPI never received (left out above)</dt>
            <dd className="tabular">{formatINR(checks.not_received_paise)}</dd>
          </div>
        ) : null}
        {(modes.net ?? []).length > 0 ? (
          <div className="mt-1 border-t pt-1.5">
            {(modes.net ?? []).map((n) => (
              <div key={`net-${n.mode}`} className="flex justify-between gap-3 font-medium">
                <dt>Net · {word(n.mode)}</dt>
                <dd className="tabular">{signed(n.amount_paise)}</dd>
              </div>
            ))}
          </div>
        ) : null}
      </dl>
    </details>
  );
}

function useRun() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  async function run<T>(fn: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>, success: string): Promise<string | null> {
    setBusy(true);
    try {
      const r = await fn();
      if (!r.ok) return r.error;
      toast.success(success);
      router.refresh();
      return null;
    } catch {
      return "Could not reach the server. Check your connection and try again.";
    } finally {
      setBusy(false);
    }
  }
  return { run, busy };
}

function OpenShiftDialog({ open, onClose, outletId, day }: { open: boolean; onClose: () => void; outletId: string; day: DrawerDay }) {
  const lastCount = [...day.shifts].reverse().find((s) => s.status === "closed")?.counted_cash_paise ?? null;
  const suggested = lastCount ?? day.float.carried_paise ?? null;
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Open shift</DialogTitle>
          <DialogDescription>
            {suggested !== null
              ? `The last count left ${formatINR(suggested)} in the drawer. Count it again if you can.`
              : "Count the change in the drawer before the first bill."}
          </DialogDescription>
        </DialogHeader>
        {open ? <OpenShiftForm outletId={outletId} suggested={suggested} onDone={onClose} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function OpenShiftForm({ outletId, suggested, onDone }: { outletId: string; suggested: number | null; onDone: () => void }) {
  const [count, setCount] = useState<CountValue>({ totalPaise: null, counts: null });
  const [error, setError] = useState<string | null>(null);
  const { run, busy } = useRun();
  const total = count.totalPaise ?? suggested;
  return (
    <form
      className="grid gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (total === null) return setError("Count the cash in the drawer");
        const problem = await run(() => openShiftAction({ outlet_id: outletId, float_paise: total, denominations: count.counts }), "Shift opened");
        if (problem) setError(problem);
        else onDone();
      }}
    >
      <NoteCount id="open-float" value={count} onChange={setCount} defaultMode="total" label="Cash in the drawer now" />
      {suggested !== null && count.totalPaise !== null && count.totalPaise !== suggested ? (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {variance(suggested, count.totalPaise, formatINR).text} against the last count. The owner will see this.
        </p>
      ) : null}
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button type="submit" className="h-11 w-full sm:w-auto" disabled={busy || total === null}>
          Start shift with {formatINR(total ?? 0)}
        </Button>
      </DialogFooter>
    </form>
  );
}

const MOVE_TEXT: Record<MoveKind, { title: string; description: string; button: string }> = {
  paid_out: { title: "Paid out of the drawer", description: "Milk, porter, a small supplier bill: cash that left the drawer.", button: "Save paid out" },
  pickup: { title: "Owner took cash", description: "Cash taken by the owner or sent to the bank. The person taking it confirms with their PIN.", button: "Save" },
  cash_in: { title: "Cash put in", description: "Change or cash added to the drawer.", button: "Save" },
  rider_float: {
    title: "Float to a rider",
    description: "Change a rider takes out for cash-on-delivery. It comes back at his hand-over, so the drawer stays right while he is out.",
    button: "Save float",
  },
};

type Rider = { id: string; name: string; float_paise: number };

function CashMoveDialog({
  open,
  kind,
  onClose,
  outletId,
  canApprove,
  riders,
}: {
  open: boolean;
  kind: MoveKind;
  onClose: () => void;
  outletId: string;
  canApprove: boolean;
  riders: Rider[];
}) {
  const t = MOVE_TEXT[kind];
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t.title}</DialogTitle>
          <DialogDescription>{t.description}</DialogDescription>
        </DialogHeader>
        {open ? <CashMoveForm kind={kind} outletId={outletId} canApprove={canApprove} riders={riders} onDone={onClose} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function CashMoveForm({
  kind,
  outletId,
  canApprove,
  riders,
  onDone,
}: {
  kind: MoveKind;
  outletId: string;
  canApprove: boolean;
  riders: Rider[];
  onDone: () => void;
}) {
  const [riderId, setRiderId] = useState<string | null>(riders.length === 1 ? riders[0].id : null);
  const [amount, setAmount] = useState(kind === "rider_float" && riders.length === 1 && riders[0].float_paise > 0 ? String(riders[0].float_paise / 100) : "");
  const [category, setCategory] = useState<string>(kind === "pickup" ? PICKUP_CATEGORIES[0] : "");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { run, busy } = useRun();
  const approval = useApproval();
  const paise = rupeesToPaise(amount);
  const categories = kind === "paid_out" ? PAID_OUT_CATEGORIES : kind === "pickup" ? PICKUP_CATEGORIES : [];

  async function save() {
    if (paise === null || paise <= 0) return setError("Enter the amount");
    if (kind === "paid_out" && !category && !note.trim()) return setError("Pick what it was paid for");
    if (kind === "rider_float" && !riderId) return setError("Pick the rider");
    let approvalId: string | null = null;
    if (kind === "pickup" && !canApprove) {
      const granted = await approval.request("cash_pickup", {
        outletId,
        amountPaise: paise,
        reason: category || null,
        summary: `${formatINR(paise)} taken out of the drawer${category ? ` (${category})` : ""}. The person taking it types their PIN.`,
      });
      if (!granted) return;
      approvalId = granted.id;
    }
    const problem = await run(
      () =>
        recordCashMovementAction({
          outlet_id: outletId,
          kind,
          amount_paise: paise,
          category: kind === "rider_float" ? null : category || null,
          note: note.trim() || null,
          approval_id: approvalId,
          rider_id: kind === "rider_float" ? riderId : null,
        }),
      `${formatINR(paise)} saved`,
    );
    if (problem) setError(problem);
    else onDone();
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Field label="Amount" htmlFor="move-amount" error={error}>
        <MoneyInput
          id="move-amount"
          autoFocus
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setError(null);
          }}
          className="h-12 text-lg"
        />
      </Field>
      {kind === "rider_float" ? (
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Rider">
          {riders.map((r) => (
            <button
              key={r.id}
              type="button"
              role="radio"
              aria-checked={riderId === r.id}
              onClick={() => {
                setRiderId(r.id);
                if (!amount && r.float_paise > 0) setAmount(String(r.float_paise / 100));
                setError(null);
              }}
              className={cn("min-h-10 rounded-full border px-3 text-sm", riderId === r.id ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted")}
            >
              {r.name}
            </button>
          ))}
        </div>
      ) : null}
      {categories.length > 0 ? (
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="What for">
          {categories.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={category === c}
              onClick={() => setCategory(category === c && kind === "paid_out" ? "" : c)}
              className={cn("min-h-10 rounded-full border px-3 text-sm", category === c ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted")}
            >
              {c}
            </button>
          ))}
        </div>
      ) : null}
      <Field label="Note" htmlFor="move-note" hint="Optional: who was paid, bill number.">
        <Input id="move-note" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {kind === "pickup" && !canApprove ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="size-4" aria-hidden /> Next: the person taking the cash types their PIN.
        </p>
      ) : null}
      {approval.dialog}
      <DialogFooter>
        <Button type="submit" className="h-11 w-full sm:w-auto" disabled={busy}>
          {MOVE_TEXT[kind].button}
        </Button>
      </DialogFooter>
    </form>
  );
}

function CloseShiftDialog({ shift, onClose, thresholdPaise }: { shift: ShiftReport | null; onClose: () => void; thresholdPaise: number }) {
  return (
    <Dialog open={!!shift} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Close shift {shift?.shift_no}</DialogTitle>
          <DialogDescription>Count the drawer. The next shift starts from this count.</DialogDescription>
        </DialogHeader>
        {shift ? <CloseShiftForm shift={shift} thresholdPaise={thresholdPaise} onDone={onClose} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function CloseShiftForm({ shift, thresholdPaise, onDone }: { shift: ShiftReport; thresholdPaise: number; onDone: () => void }) {
  const [count, setCount] = useState<CountValue>({ totalPaise: null, counts: null });
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { run, busy } = useRun();
  const expected = shift.drawer.expected_paise;
  const v = count.totalPaise === null ? null : variance(expected, count.totalPaise, formatINR);
  const reasonNeeded = v !== null && needsReason(v.differencePaise, thresholdPaise);

  return (
    <form
      className="grid gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (count.totalPaise === null) return setError("Count the cash in the drawer");
        if (reasonNeeded && reason.trim().length < 3) return setError("Say why the cash does not match");
        const problem = await run(
          () =>
            closeShiftAction({
              shift_id: shift.id,
              counted_cash_paise: count.totalPaise,
              denominations: count.counts,
              variance_reason: reason.trim() || null,
              expected_cash_paise: expected,
            }),
          "Shift closed",
        );
        if (problem) setError(problem);
        else onDone();
      }}
    >
      <p className="tabular flex items-baseline justify-between rounded-lg border px-3 py-2 text-sm">
        <span className="text-muted-foreground">Should be in the drawer</span>
        <span className="text-lg font-bold">{formatINR(expected)}</span>
      </p>
      <NoteCount id="shift-count" value={count} onChange={setCount} />
      {v ? <VarianceBadge status={v.status} text={v.text} /> : null}
      {reasonNeeded ? (
        <Field label="Why?" htmlFor="shift-reason" required>
          <Textarea id="shift-reason" rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: ₹320 UPI bill noted as cash" />
        </Field>
      ) : null}
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button type="submit" className="h-11 w-full sm:w-auto" disabled={busy || count.totalPaise === null}>
          Close shift
        </Button>
      </DialogFooter>
    </form>
  );
}

export function VarianceBadge({ status, text }: { status: "match" | "short" | "over"; text: string }) {
  return (
    <p
      aria-live="polite"
      className={cn(
        "rounded-lg border px-3 py-2.5 text-base font-semibold",
        status === "match" && "border-emerald-200 bg-emerald-50 text-emerald-800",
        status === "short" && "border-red-200 bg-red-50 text-red-800",
        status === "over" && "border-amber-200 bg-amber-50 text-amber-900",
      )}
    >
      {text}
    </p>
  );
}

function FixModeDialog({ entry, onClose, outletId, canApprove }: { entry: DrawerEntry | null; onClose: () => void; outletId: string; canApprove: boolean }) {
  return (
    <Dialog open={!!entry} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ReceiptText className="size-5" aria-hidden /> Bill {entry?.label}: not cash?
          </DialogTitle>
          <DialogDescription>
            {entry ? `${formatINR(entry.amount_paise)} was saved as cash at ${time(entry.happened_at)}. Pick how it was really paid.` : ""}
          </DialogDescription>
        </DialogHeader>
        {entry ? <FixModeForm entry={entry} outletId={outletId} canApprove={canApprove} onDone={onClose} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function FixModeForm({ entry, outletId, canApprove, onDone }: { entry: DrawerEntry; outletId: string; canApprove: boolean; onDone: () => void }) {
  const [mode, setMode] = useState<"upi" | "card" | "bank_transfer">("upi");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { run, busy } = useRun();
  const approval = useApproval();

  async function save() {
    if (reason.trim().length < 3) return setError("Say how you know, for example: the UPI app shows it");
    let approvalId: string | null = null;
    if (!canApprove) {
      const granted = await approval.request("payment_mode", {
        outletId,
        amountPaise: entry.amount_paise,
        reason: reason.trim(),
        documentType: "payment",
        documentId: entry.ref_id,
        documentLabel: entry.label,
        summary: `Bill ${entry.label}: ${formatINR(entry.amount_paise)} cash → ${PAYMENT_MODE_WORDS[mode]}.`,
      });
      if (!granted) return;
      approvalId = granted.id;
    }
    const problem = await run(
      () => fixPaymentModeAction({ payment_id: entry.ref_id, to_mode: mode, reason: reason.trim(), approval_id: approvalId }),
      `Moved to ${PAYMENT_MODE_WORDS[mode]}`,
    );
    if (problem) setError(problem);
    else onDone();
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1" role="radiogroup" aria-label="Really paid by">
        {(["upi", "card", "bank_transfer"] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={mode === m}
            onClick={() => setMode(m)}
            className={cn("h-11 rounded-md text-sm font-semibold", mode === m ? "bg-background shadow-sm" : "text-muted-foreground")}
          >
            {PAYMENT_MODE_WORDS[m]}
          </button>
        ))}
      </div>
      <Field label="How do you know?" htmlFor="fix-reason" required error={error}>
        <Input id="fix-reason" autoFocus value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="The UPI app shows it" />
      </Field>
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Clock className="size-3.5" aria-hidden /> The old and new mode are kept in the log{canApprove ? "." : ", with the manager's name."}
      </p>
      {approval.dialog}
      <DialogFooter>
        <Button type="submit" className="h-11 w-full sm:w-auto" disabled={busy}>
          {canApprove ? "Fix it" : "Ask manager & fix"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function VoidMoveDialog({ movement, onClose }: { movement: CashMovement | null; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { run, busy } = useRun();
  return (
    <Dialog
      open={!!movement}
      onOpenChange={(next) => {
        if (!next) {
          setReason("");
          setError(null);
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Take back this entry?</DialogTitle>
          <DialogDescription>{movement ? `${formatINR(movement.amount_paise)} ${movement.category ?? ""}. It stays in the log, crossed out.` : ""}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!movement) return;
            const problem = await run(() => voidCashMovementAction({ movement_id: movement.id, reason }), "Entry taken back");
            if (problem) setError(problem);
            else {
              setReason("");
              onClose();
            }
          }}
        >
          <Field label="Why?" htmlFor="void-move-reason" error={error}>
            <Input id="void-move-reason" autoFocus value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder="Typed twice" />
          </Field>
          <DialogFooter>
            <Button type="submit" variant="destructive" disabled={busy || reason.trim().length < 3}>
              Take back
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
