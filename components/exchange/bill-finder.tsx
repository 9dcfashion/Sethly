"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Loader2, ReceiptText, Search } from "lucide-react";
import { StatusBadge } from "@/components/shared/status-badge";
import { findBillsForReturnAction } from "@/lib/exchange/actions";
import type { FoundBill } from "@/lib/exchange/types";
import { formatDate } from "@/lib/dates";
import { formatMobile } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";

/**
 * Step 1: find the bill. Type or scan the bill number, or the customer's mobile
 * number or name; recent bills show before anything is typed. Enter opens the
 * bill when there is one clear match.
 */
export function BillFinder({
  recent,
  opening,
  onOpen,
}: {
  recent: FoundBill[];
  /** Id of the bill being loaded. */
  opening: string | null;
  onOpen: (bill: FoundBill) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<FoundBill[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searching, startSearch] = useTransition();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef("");

  /** Enter (or a scanner) on a number: open the bill as soon as the search finds one clear match. */
  function search(text: string, openWhenClear = false) {
    latest.current = text;
    startSearch(async () => {
      const r = await findBillsForReturnAction({ query: text });
      if (latest.current !== text) return; // a newer search is on its way
      if (!r.ok) return setError(r.error);
      setResults(r.data);
      setError(null);
      if (!openWhenClear) return;
      const open = r.data.filter((b) => b.status === "posted" && !b.fullyReturned);
      const exact = open.find((b) => b.invoiceNumber.toUpperCase() === text.toUpperCase());
      if (exact) onOpen(exact);
      else if (open.length === 1) onOpen(open[0]);
    });
  }

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const list = query.trim() ? (results ?? []) : recent;
  const openable = list.filter((b) => b.status === "posted" && !b.fullyReturned);

  return (
    <section aria-label="Find the bill" className="grid gap-3">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <input
          type="text"
          inputMode="search"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-label="Bill number, mobile number or name"
          placeholder="Scan or type the bill number, mobile number or name"
          value={query}
          onChange={(e) => {
            const text = e.target.value;
            setQuery(text);
            if (timer.current) clearTimeout(timer.current);
            if (text.trim().length >= 2) timer.current = setTimeout(() => search(text.trim()), 250);
            else setResults(null);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            const text = query.trim();
            if (!text) return;
            const exact = openable.find((b) => b.invoiceNumber.toUpperCase() === text.toUpperCase());
            if (exact) return onOpen(exact);
            if (results && latest.current === text && openable.length === 1) return onOpen(openable[0]);
            if (timer.current) clearTimeout(timer.current);
            search(text, true);
          }}
          className="h-12 w-full rounded-xl border border-input bg-background pr-10 pl-10 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        />
        {searching ? <Loader2 className="absolute top-1/2 right-3 size-5 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden /> : null}
      </div>

      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      <div className="grid gap-1.5">
        <p className="text-xs font-medium text-muted-foreground">{query.trim() ? "Matching bills" : "Recent bills"}</p>
        {list.length === 0 ? (
          <p className="rounded-xl border border-dashed p-4 text-center text-sm text-muted-foreground">
            {query.trim() ? (searching ? "Searching…" : "No bill found. Check the number, or search by the customer's mobile number.") : "No bills yet."}
          </p>
        ) : (
          <ul className="grid gap-1.5" aria-live="polite">
            {list.map((b) => {
              const disabled = b.status === "cancelled" || b.fullyReturned;
              return (
                <li key={b.id}>
                  <button
                    type="button"
                    disabled={disabled || opening !== null}
                    onClick={() => onOpen(b)}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-xl border bg-card px-3 py-2.5 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50",
                      disabled && "opacity-60",
                    )}
                  >
                    {opening === b.id ? (
                      <Loader2 className="size-5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
                    ) : (
                      <ReceiptText className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-2">
                        <span className="tabular font-medium">{b.invoiceNumber}</span>
                        <span className="text-xs text-muted-foreground">{formatDate(b.invoiceDate)}</span>
                        {b.status === "cancelled" ? <StatusBadge status="cancelled" /> : b.fullyReturned ? <StatusBadge tone="gray" label="All returned" /> : null}
                      </span>
                      <span className="block truncate text-sm text-muted-foreground">
                        {[b.customerName, b.customerPhone ? formatMobile(b.customerPhone) : null].filter(Boolean).join(" · ") || "Walk-in customer"}
                        {" · "}
                        {b.itemCount} {b.itemCount === 1 ? "item" : "items"}
                      </span>
                    </span>
                    <span className="tabular shrink-0 font-semibold">{formatINR(b.totalPaise)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
