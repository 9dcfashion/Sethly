"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { BellRing, ChevronRight, IndianRupee, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDate } from "@/lib/dates";
import { formatMobile } from "@/lib/gst";
import { ageTone, daysBetween, remindablePaise, sortDues, type DuesSort } from "@/lib/khata/logic";
import { MESSAGE_LANGUAGES, isMessageLanguage, reminderMessage } from "@/lib/khata/messages";
import type { DuesFlags, DuesRow } from "@/lib/khata/types";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { ReceivePaymentDialog } from "./receive-payment-dialog";
import { sendKhataWhatsApp, useMessageLanguage } from "./use-khata-share";

const SORTS: Array<{ key: DuesSort; label: string }> = [
  { key: "amount", label: "Biggest first" },
  { key: "oldest", label: "Oldest first" },
  { key: "name", label: "A to Z" },
];

const TONE_CLASS = { fresh: "text-foreground", late: "text-amber-700", old: "text-destructive" } as const;

/** The ageing of one customer's money as small labelled chips (only buckets that hold money). */
function AgeChips({ row }: { row: DuesRow }) {
  const parts = [
    { label: "0-30", paise: row.age_0_30_paise, cls: "bg-emerald-50 text-emerald-800" },
    { label: "31-60", paise: row.age_31_60_paise, cls: "bg-amber-50 text-amber-800" },
    { label: "61-90", paise: row.age_61_90_paise, cls: "bg-orange-50 text-orange-800" },
    { label: "90+", paise: row.age_90_plus_paise, cls: "bg-red-50 text-red-800" },
  ].filter((p) => p.paise > 0);
  if (!parts.length) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {parts.map((p) => (
        <span key={p.label} className={cn("tabular rounded px-1.5 py-0.5 text-xs font-medium", p.cls)}>
          {p.label}d {formatINR(p.paise)}
        </span>
      ))}
    </span>
  );
}

export function DuesList({
  rows,
  today,
  shop,
  outletId,
  canReceive,
  flags = {},
}: {
  rows: DuesRow[];
  today: string;
  shop: { name: string; upiId: string | null };
  outletId: string | null;
  canReceive: boolean;
  /** Cheques returned / waiting, disputes and group per customer (khata_dues_flags). */
  flags?: Record<string, DuesFlags>;
}) {
  const [sort, setSort] = useState<DuesSort>("amount");
  const [query, setQuery] = useState("");
  const [lang, setLang] = useMessageLanguage();
  const [receiving, setReceiving] = useState<DuesRow | null>(null);

  const owing = useMemo(() => {
    const q = query.trim().toLowerCase();
    const digits = q.replace(/\D/g, "");
    const list = rows.filter((r) => r.balance_paise > 0);
    const found = q
      ? list.filter((r) => r.name.toLowerCase().includes(q) || (digits.length >= 3 && (r.phone ?? "").replace(/\D/g, "").includes(digits)))
      : list;
    return sortDues(found, sort);
  }, [rows, sort, query]);

  function remind(row: DuesRow) {
    // The disputed part is left out of the reminder.
    const amount = remindablePaise(row.balance_paise, flags[row.customer_id]?.disputed_paise);
    void sendKhataWhatsApp({
      customerId: row.customer_id,
      phone: row.phone,
      text: (link) =>
        reminderMessage({ shop: shop.name, customerName: row.name, balancePaise: amount, sinceDate: row.oldest_due_date, upiId: shop.upiId, link }, lang),
    });
  }

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name or phone" aria-label="Search name or phone" className="pl-8" />
        </div>
        <div role="radiogroup" aria-label="Sort" className="flex rounded-lg border bg-card p-0.5">
          {SORTS.map((s) => (
            <button
              key={s.key}
              type="button"
              role="radio"
              aria-checked={sort === s.key}
              onClick={() => setSort(s.key)}
              className={cn(
                "rounded-md px-2.5 py-1 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                sort === s.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {s.label}
            </button>
          ))}
        </div>
        <label className="ml-auto flex items-center gap-1.5 text-sm text-muted-foreground">
          Reminder in
          <select value={lang} onChange={(e) => isMessageLanguage(e.target.value) && setLang(e.target.value)} className="h-9 rounded-lg border bg-background px-2 text-sm text-foreground">
            {MESSAGE_LANGUAGES.map((l) => (
              <option key={l.key} value={l.key}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {owing.length === 0 ? (
        <p className="rounded-xl border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">
          {query ? "Nobody matches this search." : "Nobody owes you anything. Khata bills and opening balances show here until they are paid."}
        </p>
      ) : (
        <ul className="grid gap-2" aria-label="Customers who owe you">
          {owing.map((row) => {
            const tone = ageTone(row);
            const days = row.oldest_due_date ? Math.max(0, daysBetween(row.oldest_due_date, today)) : null;
            const overLimit = row.credit_limit_paise !== null && row.balance_paise > row.credit_limit_paise;
            const flag = flags[row.customer_id];
            const remindable = remindablePaise(row.balance_paise, flag?.disputed_paise);
            return (
              <li key={row.customer_id} className="rounded-xl border bg-card px-3 py-2.5 sm:px-4">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <Link href={`/app/customers/${row.customer_id}`} className="group flex min-w-0 flex-1 basis-56 items-center gap-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] font-semibold group-hover:text-primary group-hover:underline">{row.name}</span>
                      <span className="tabular block truncate text-xs text-muted-foreground">
                        {[row.phone ? formatMobile(row.phone) : null, row.last_receipt_date ? `paid ${formatDate(row.last_receipt_date)}` : "no payment yet"]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className={cn("tabular block text-base font-semibold", TONE_CLASS[tone])}>{formatINR(row.balance_paise)}</span>
                      <span className="tabular block text-xs text-muted-foreground">
                        {days === null ? "" : `oldest ${days} ${days === 1 ? "day" : "days"}`}
                        {overLimit ? (
                          <span className="ml-1 font-medium text-destructive">over limit by {formatINR(row.balance_paise - (row.credit_limit_paise ?? 0))}</span>
                        ) : null}
                      </span>
                      {flag && (flag.bounced_cheques > 0 || flag.disputed_paise > 0 || flag.pending_cheque_paise > 0 || flag.group_name) ? (
                        <span className="mt-0.5 flex flex-wrap justify-end gap-1 text-[11px] font-medium">
                          {flag.bounced_cheques > 0 ? <span className="rounded bg-red-50 px-1.5 py-0.5 text-red-800">cheque bounced</span> : null}
                          {flag.pending_cheque_paise > 0 ? (
                            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-800">cheque {formatINR(flag.pending_cheque_paise)} not cleared</span>
                          ) : null}
                          {flag.disputed_paise > 0 ? <span className="rounded bg-muted px-1.5 py-0.5">{formatINR(flag.disputed_paise)} disputed</span> : null}
                          {flag.group_name ? <span className="rounded bg-muted px-1.5 py-0.5">{flag.group_name}</span> : null}
                        </span>
                      ) : null}
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground/70" aria-hidden />
                  </Link>
                  <div className="flex w-full items-center gap-2 sm:w-auto">
                    <div className="min-w-0 flex-1 sm:hidden">
                      <AgeChips row={row} />
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={remindable <= 0}
                      onClick={() => remind(row)}
                      aria-label={`Send ${row.name} a WhatsApp reminder`}
                    >
                      <BellRing aria-hidden /> Remind
                    </Button>
                    {canReceive && outletId ? (
                      <Button type="button" size="sm" onClick={() => setReceiving(row)} aria-label={`Receive payment from ${row.name}`}>
                        <IndianRupee aria-hidden /> Receive
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className="mt-2 hidden sm:block">
                  <AgeChips row={row} />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {receiving && outletId ? (
        <ReceivePaymentDialog
          open
          onOpenChange={(open) => !open && setReceiving(null)}
          customerId={receiving.customer_id}
          customerName={receiving.name}
          customerPhone={receiving.phone}
          outletId={outletId}
          shopName={shop.name}
        />
      ) : null}
    </>
  );
}
