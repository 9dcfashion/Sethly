"use client";

import { useState } from "react";
import { MoneyInput } from "@/components/shared/field";
import { Input } from "@/components/ui/input";
import { DENOMINATIONS, countTotalPaise, parseCount, type NoteCounts } from "@/lib/cash/drawer";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { cn } from "@/lib/utils";

export interface CountValue {
  /** Null while nothing (or something invalid) is entered. */
  totalPaise: number | null;
  /** The note counts when counted by notes, else null (a typed total). */
  counts: NoteCounts | null;
}

/**
 * Count the drawer by notes (₹500 … ₹1, the total adds up as you type) or type the
 * total. Phones get a two-column grid with big boxes; the keyboard moves box to box.
 */
export function NoteCount({
  id,
  value,
  onChange,
  defaultMode = "notes",
  label = "Cash counted",
}: {
  id: string;
  value: CountValue;
  onChange: (value: CountValue) => void;
  defaultMode?: "notes" | "total";
  label?: string;
}) {
  const [mode, setMode] = useState<"notes" | "total">(defaultMode);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [total, setTotal] = useState("");

  function changeCount(d: number, text: string) {
    const next: Record<string, string> = { ...texts, [String(d)]: text.replace(/\D/g, "").slice(0, 7) };
    setTexts(next);
    const counts: NoteCounts = {};
    let bad = false;
    let any = false;
    for (const den of DENOMINATIONS) {
      const n = parseCount(next[String(den)] ?? "");
      if (n === null) bad = true;
      else if (n > 0) {
        counts[`${den}`] = n;
        any = true;
      }
    }
    // Nothing typed yet, or a box that is not a whole number: no total.
    onChange(bad || !any ? { totalPaise: null, counts: null } : { totalPaise: countTotalPaise(counts), counts });
  }

  function changeTotal(text: string) {
    setTotal(text);
    const paise = text.trim() === "" ? null : rupeesToPaise(text);
    onChange({ totalPaise: paise === null || paise < 0 ? null : paise, counts: null });
  }

  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{label}</span>
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-0.5 text-xs" role="radiogroup" aria-label="How to count">
          {(["notes", "total"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              onClick={() => {
                setMode(m);
                setTexts({});
                setTotal("");
                onChange({ totalPaise: null, counts: null });
              }}
              className={cn("h-8 rounded-md px-2.5 font-semibold", mode === m ? "bg-background shadow-sm" : "text-muted-foreground")}
            >
              {m === "notes" ? "Count notes" : "Type total"}
            </button>
          ))}
        </div>
      </div>

      {mode === "notes" ? (
        <>
          <div className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3">
            {DENOMINATIONS.map((d) => {
              const n = parseCount(texts[d] ?? "") ?? 0;
              return (
                <label key={d} htmlFor={`${id}-${d}`} className="flex items-center gap-2">
                  <span className="tabular w-12 shrink-0 text-right text-sm font-semibold">₹{d}</span>
                  <span className="text-xs text-muted-foreground" aria-hidden>
                    ×
                  </span>
                  <Input
                    id={`${id}-${d}`}
                    inputMode="numeric"
                    autoComplete="off"
                    enterKeyHint="next"
                    placeholder="0"
                    value={texts[d] ?? ""}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => changeCount(d, e.target.value)}
                    aria-label={`Number of ₹${d} ${d >= 10 ? "notes" : "coins"}`}
                    className="tabular h-10 min-w-0 text-right"
                  />
                  <span className="tabular hidden w-16 shrink-0 text-right text-xs text-muted-foreground sm:inline">
                    {n > 0 ? formatINR(n * d * 100) : ""}
                  </span>
                </label>
              );
            })}
          </div>
          <p className="tabular flex items-baseline justify-between rounded-lg bg-muted/60 px-3 py-2 text-sm">
            <span className="text-muted-foreground">Total of the notes</span>
            <span className="text-lg font-bold">{formatINR(value.totalPaise ?? 0)}</span>
          </p>
        </>
      ) : (
        <MoneyInput
          id={`${id}-total`}
          value={total}
          onChange={(e) => changeTotal(e.target.value)}
          placeholder="0"
          className="h-12 text-lg"
          enterKeyHint="done"
          aria-label={label}
        />
      )}
    </div>
  );
}
