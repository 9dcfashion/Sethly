"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { findStoreCreditsAction } from "@/lib/exchange/actions";
import type { StoreCredit } from "@/lib/exchange/types";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";

/**
 * The "Credit note" payment row's helper: type (or pick) the credit note number,
 * see what is left on it, and put up to that much on the bill in one tap. The
 * saved customer's credits are listed straight away. The database checks the
 * balance again when the bill is saved, so it can never go below zero.
 */
export function StoreCreditTender({
  code,
  onCode,
  onUse,
  customerId,
  phone,
  online,
  stillToPayPaise,
}: {
  code: string;
  onCode: (code: string) => void;
  /** Put this credit on the bill: its code and the amount to use. */
  onUse: (code: string, amountPaise: number) => void;
  customerId: string | null;
  phone: string | null;
  online: boolean;
  /** What the bill still needs if this row took all of it. */
  stillToPayPaise: number;
}) {
  const [credits, setCredits] = useState<StoreCredit[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef("");

  // A saved customer's (or a known mobile number's) store credit, once.
  useEffect(() => {
    if (!online || (!customerId && !phone)) return;
    let cancelled = false;
    findStoreCreditsAction(customerId ? { customer_id: customerId } : { phone: phone ?? "" }).then(
      (r) => {
        if (!cancelled && r.ok && r.data.length > 0) setCredits(r.data);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [customerId, phone, online]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  function check(text: string) {
    latest.current = text;
    setChecking(true);
    findStoreCreditsAction({ code: text }).then(
      (r) => {
        if (latest.current !== text) return;
        setChecking(false);
        if (!r.ok) return setMessage(r.error);
        if (r.data.length === 0) return setMessage("No store credit left on this number");
        setMessage(null);
        setCredits((prev) => [...r.data, ...(prev ?? []).filter((c) => !r.data.some((d) => d.id === c.id))]);
      },
      () => {
        setChecking(false);
        setMessage("Could not check. Check the connection.");
      },
    );
  }

  if (!online) return <p className="text-xs text-muted-foreground">Needs internet to check the credit note.</p>;

  const typed = credits?.find((c) => c.code.toUpperCase() === code.trim().toUpperCase()) ?? null;
  return (
    <div className="grid gap-1.5">
      <div className="relative">
        <Input
          aria-label="Credit note number"
          placeholder="Credit note number"
          maxLength={40}
          value={code}
          onChange={(e) => {
            const text = e.target.value;
            onCode(text);
            setMessage(null);
            if (timer.current) clearTimeout(timer.current);
            if (text.trim().length >= 3) timer.current = setTimeout(() => check(text.trim()), 300);
          }}
          className="h-9"
        />
        {checking ? <Loader2 className="absolute top-1/2 right-2 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden /> : null}
      </div>
      {message ? (
        <p className="text-xs text-destructive" role="alert">
          {message}
        </p>
      ) : null}
      {credits && credits.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {credits.map((c) => {
            const use = Math.min(c.balancePaise, Math.max(stillToPayPaise, 0));
            return (
              <button
                key={c.id}
                type="button"
                disabled={use <= 0}
                onClick={() => onUse(c.code, use)}
                className={cn(
                  "rounded-lg border px-2 py-1 text-left text-xs outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50",
                  typed?.id === c.id && "border-primary",
                )}
              >
                <span className="tabular font-medium">{c.code}</span>
                <span className="text-muted-foreground"> · {formatINR(c.balancePaise)} left</span>
                {use > 0 ? <span className="block font-medium text-primary">Use {formatINR(use)}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
