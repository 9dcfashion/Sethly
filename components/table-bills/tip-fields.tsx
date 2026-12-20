"use client";

import { HandCoins, X } from "lucide-react";
import { MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { splitTip } from "@/lib/cafe/tips";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { shortINR } from "@/lib/pos/quick-bill";
import { rupeesInput } from "@/lib/settle/payments";
import {
  TIP_MODES,
  TIP_MODE_LABELS,
  TIP_PERCENTS,
  tipChargeText,
  tipFromPercent,
  tipLooksTooBig,
  type TipInput,
  type TipMode,
} from "@/lib/table-bills/tips";
import { cn } from "@/lib/utils";

/** What the cashier has typed for a tip. `mode` null = paid the way the bill is paid. */
export interface TipDraft {
  open: boolean;
  text: string;
  mode: TipMode | null;
}

export function emptyTip(): TipDraft {
  return { open: false, text: "", mode: null };
}

/** The tip in paise (0 when none or not a valid amount). */
export function tipPaise(draft: TipDraft): number {
  if (!draft.open) return 0;
  const paise = rupeesToPaise(draft.text.trim() || "0");
  return paise !== null && paise > 0 ? paise : 0;
}

/** The action input for the tip, or null when there is none. */
export function tipInput(draft: TipDraft, billMode: TipMode): TipInput | null {
  const amount = tipPaise(draft);
  return amount > 0 ? { amount_paise: amount, mode: draft.mode ?? billMode } : null;
}

/**
 * An optional tip, taken with the bill but kept off it (no GST on a voluntary
 * tip). Quick 5 % / 10 % and round amounts, how it is paid (the card machine by
 * default for a card bill), what to charge in all, and "Keep the change" for cash.
 */
export function TipFields({
  value,
  onChange,
  billPaise,
  billMode,
  billPartOnMode,
  changePaise,
  split,
}: {
  value: TipDraft;
  onChange: (next: TipDraft) => void;
  billPaise: number;
  /** How the bill is (mostly) paid: the tip's mode unless the cashier picks another. */
  billMode: TipMode;
  /** The bill amount paid on each mode (to show what the card machine must charge). */
  billPartOnMode: (mode: TipMode) => number;
  /** Cash change due before any tip (offers "Keep the change as a tip"). */
  changePaise: number;
  /** Café: the bill's waiters and what each served; the tip is shared in that proportion. */
  split?: Array<{ name: string; valuePaise: number }>;
}) {
  const amount = tipPaise(value);
  const mode = value.mode ?? billMode;
  const set = (patch: Partial<TipDraft>) => onChange({ ...value, ...patch });

  if (!value.open) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="ghost" className="h-11 px-2 text-muted-foreground" onClick={() => set({ open: true })}>
          <HandCoins aria-hidden /> Add a tip
        </Button>
        {changePaise > 0 ? (
          <Button type="button" variant="outline" className="h-11" onClick={() => onChange({ open: true, text: rupeesInput(changePaise), mode: "cash" })}>
            Keep {formatINR(changePaise)} change as tip
          </Button>
        ) : null}
      </div>
    );
  }

  const quick = [
    ...TIP_PERCENTS.map((p) => ({ label: `${p}%`, paise: tipFromPercent(billPaise, p) })),
    { label: shortINR(2000), paise: 2000 },
    { label: shortINR(5000), paise: 5000 },
    { label: shortINR(10000), paise: 10000 },
  ].filter((q) => q.paise > 0);

  return (
    <div className="grid gap-3 rounded-lg border bg-muted/30 p-3">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="settle-tip" className="flex items-center gap-1.5 text-sm font-medium">
          <HandCoins className="size-4" aria-hidden /> Tip
        </label>
        <Button type="button" variant="ghost" size="sm" className="h-9 text-muted-foreground" onClick={() => onChange({ open: false, text: "", mode: null })}>
          <X aria-hidden /> No tip
        </Button>
      </div>
      <MoneyInput
        id="settle-tip"
        placeholder="0"
        className="h-11"
        value={value.text}
        onFocus={(e) => e.target.select()}
        onChange={(e) => set({ text: e.target.value })}
      />
      <div className="flex flex-wrap gap-1.5">
        {quick.map((q) => (
          <Button
            key={q.label}
            type="button"
            variant={amount === q.paise ? "default" : "outline"}
            className="h-11 min-w-14"
            onClick={() => set({ text: rupeesInput(q.paise) })}
          >
            {q.label}
          </Button>
        ))}
        {changePaise > 0 ? (
          <Button type="button" variant="outline" className="h-11" onClick={() => onChange({ open: true, text: rupeesInput(changePaise), mode: "cash" })}>
            Keep the change
          </Button>
        ) : null}
      </div>
      <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Tip paid by">
        {TIP_MODES.map((m) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={mode === m}
            onClick={() => set({ mode: m })}
            className={cn(
              "h-11 rounded-lg border text-sm font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              mode === m ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
            )}
          >
            {TIP_MODE_LABELS[m]}
          </button>
        ))}
      </div>
      {amount > 0 ? (
        <p className="tabular text-sm" aria-live="polite">
          {mode === "cash" ? `Cash tip ${formatINR(amount)}.` : `Charge ${tipChargeText(mode, billPartOnMode(mode), amount)}.`}{" "}
          <span className="text-muted-foreground">Not part of the bill: no GST on a tip.</span>
        </p>
      ) : null}
      {amount > 0 && split && split.length > 1 ? (
        <p className="tabular text-xs text-muted-foreground">
          Shared by what each served:{" "}
          {splitTip(amount, new Map(split.map((w, i) => [String(i), w.valuePaise])))
            .map((share) => `${split[Number(share.staffId)]?.name ?? "Waiter"} ${formatINR(share.amountPaise)}`)
            .join(" · ")}
        </p>
      ) : null}
      {tipLooksTooBig(billPaise, amount) ? <p className="text-xs text-amber-800">That tip is more than half the bill. Check the amount.</p> : null}
    </div>
  );
}
