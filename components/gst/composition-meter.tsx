"use client";

import { useState } from "react";
import { AlertTriangle, Gauge } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDate } from "@/lib/dates";
import { COMPOSITION_KIND_LABELS, meterLevel, type CompositionKind, type CompositionStatus } from "@/lib/gst/composition";
import { setCompositionOpeningAction, switchToRegularAction } from "@/lib/gst-settings/actions";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

const BAR: Record<ReturnType<typeof meterLevel>, string> = {
  ok: "bg-primary",
  warn: "bg-amber-500",
  crossed: "bg-red-600",
};

/**
 * D28: the composition turnover meter on the home screen. Amber from 90 %, red past the
 * limit. "Switch to regular GST" asks once and turns tax on from the next bill with a new
 * bill series: 2 taps. The owner can enter the year's sales from before Sethly.
 */
export function CompositionMeter({ status, canManage }: { status: CompositionStatus; canManage: boolean }) {
  const turnover = Number(status.turnover_paise);
  const limit = Number(status.limit_paise);
  const level = meterLevel(turnover, limit);
  const percent = Math.min(limit > 0 ? (turnover * 100) / limit : 0, 100);
  const [editing, setEditing] = useState(false);

  return (
    <section aria-label="Composition turnover" className={cn("mb-4 rounded-xl border bg-card p-4", level === "crossed" && "border-red-300 bg-red-50/60")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <Gauge className="size-4" aria-hidden /> Composition limit this year
          </h2>
          <p className="tabular mt-0.5 text-lg font-semibold">
            {formatINR(turnover)} <span className="text-sm font-normal text-muted-foreground">of {formatINR(limit)}</span>
          </p>
        </div>
        {canManage ? (
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing((v) => !v)}>
              {editing ? "Close" : "Sales before Sethly"}
            </Button>
            <SwitchButton urgent={level !== "ok"} />
          </div>
        ) : null}
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}>
        <div className={cn("h-full rounded-full", BAR[level])} style={{ width: `${percent}%` }} />
      </div>
      {level !== "ok" ? (
        <p className={cn("mt-2 flex items-start gap-1.5 text-sm", level === "crossed" ? "text-red-800" : "text-amber-900")}>
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {level === "crossed"
            ? "You have crossed the composition limit. From now on every bill must be a tax invoice with GST: switch to regular GST. Then tell the GST office within 7 days and claim the GST on stock you hold within 30 days."
            : `Only ${formatINR(Math.max(limit - turnover, 0))} left before the limit. The bill that crosses it must be a tax invoice.`}
        </p>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          Sales from {status.fy.slice(0, 2)}-{status.fy.slice(2)} so far
          {Number(status.opening_paise) > 0 ? `, including ${formatINR(Number(status.opening_paise))} before Sethly` : ""}. {COMPOSITION_KIND_LABELS[status.kind]}.
        </p>
      )}
      {editing ? <OpeningForm status={status} onDone={() => setEditing(false)} /> : null}
    </section>
  );
}

function OpeningForm({ status, onDone }: { status: CompositionStatus; onDone: () => void }) {
  const [amount, setAmount] = useState(Number(status.opening_paise) > 0 ? paiseToRupees(Number(status.opening_paise)) : "");
  const [kind, setKind] = useState<CompositionKind>(status.kind);
  const [error, setError] = useState<string | null>(null);
  const { run, pending } = useAction();
  return (
    <form
      className="mt-3 grid gap-3 border-t pt-3 sm:grid-cols-[1fr_auto_auto] sm:items-end"
      onSubmit={(e) => {
        e.preventDefault();
        const paise = rupeesToPaise(amount || "0");
        if (paise === null || paise < 0) return setError("Enter an amount in rupees");
        setError(null);
        run(() => setCompositionOpeningAction({ opening_paise: paise, kind }), { success: "Saved", onSuccess: onDone });
      }}
    >
      <div className="grid gap-1">
        <Label htmlFor="cmp-opening">Sales this year before Sethly (₹, before tax)</Label>
        <Input id="cmp-opening" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={!!error} />
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </div>
      <div className="grid gap-1">
        <Label htmlFor="cmp-kind">You sell</Label>
        <select
          id="cmp-kind"
          className="h-9 rounded-md border bg-background px-2 text-sm"
          value={kind}
          onChange={(e) => setKind(e.target.value as CompositionKind)}
        >
          {(Object.keys(COMPOSITION_KIND_LABELS) as CompositionKind[]).map((k) => (
            <option key={k} value={k}>
              {COMPOSITION_KIND_LABELS[k]}
            </option>
          ))}
        </select>
      </div>
      <Button type="submit" disabled={pending}>
        Save
      </Button>
    </form>
  );
}

function SwitchButton({ urgent }: { urgent: boolean }) {
  const [prefix, setPrefix] = useState("INV");
  const { run, pending } = useAction();
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button type="button" size="sm" variant={urgent ? "default" : "outline"}>
          Switch to regular GST
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Switch to regular GST from now?</AlertDialogTitle>
          <AlertDialogDescription>
            From the next bill: tax invoices with GST, a new bill series starting at 1, and sales to other states are allowed. Bills already made stay bills of
            supply. This cannot be undone here.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="grid gap-1">
          <Label htmlFor="cmp-prefix">New bill numbers start with</Label>
          <Input id="cmp-prefix" value={prefix} maxLength={3} onChange={(e) => setPrefix(e.target.value.toUpperCase())} />
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Not now</AlertDialogCancel>
          <AlertDialogAction
            disabled={pending || !prefix.trim()}
            onClick={() =>
              run(() => switchToRegularAction({ prefix }), {
                success: (r) => `Regular GST from ${formatDate(r.effectiveFrom)}. Tell the GST office within 7 days.`,
              })
            }
          >
            Switch now
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
