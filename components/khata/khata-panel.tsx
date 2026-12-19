import Link from "next/link";
import { BookOpenText } from "lucide-react";
import { StatCard } from "@/components/parties/stat-card";
import { EmptyState } from "@/components/shared/empty-state";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate } from "@/lib/dates";
import { daysBetween, PERIODS, type PeriodKey } from "@/lib/khata/logic";
import { describeRow } from "@/lib/khata/messages";
import type { KhataSummary, Statement, StatementRow } from "@/lib/khata/types";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";

function rowHref(row: StatementRow): string | null {
  if (row.kind === "bill") return `/app/sales/${row.id}`;
  if (row.kind === "return" || row.kind === "store_credit") return `/app/sales/credit-notes/${row.id}`;
  if (row.kind === "receipt") return `/app/khata/receipts/${row.id}`;
  return null;
}

function Money({ paise, className }: { paise: number; className?: string }) {
  return <span className={cn("tabular whitespace-nowrap", className)}>{paise ? formatINR(paise) : ""}</span>;
}

function BalanceText({ paise }: { paise: number }) {
  if (paise < 0) return <span className="tabular whitespace-nowrap text-emerald-700">{formatINR(-paise)} adv</span>;
  return <span className="tabular whitespace-nowrap font-medium">{formatINR(paise)}</span>;
}

/** Balance, limit and age of the money at the top of the customer's khata. */
export function KhataCards({ summary, today }: { summary: KhataSummary; today: string }) {
  const balance = Number(summary.balance_paise);
  const limit = summary.credit_limit_paise === null ? null : Number(summary.credit_limit_paise);
  const oldest = summary.open_items[0] ?? null;
  const used = limit && limit > 0 ? Math.min(100, Math.round((Math.max(balance, 0) * 100) / limit)) : null;
  return (
    <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <StatCard
        label={balance < 0 ? "Advance with you" : "Owes you"}
        value={formatINR(Math.abs(balance))}
        tone={balance > 0 ? "warning" : "default"}
        hint={balance > 0 ? `${summary.open_items.length} unpaid ${summary.open_items.length === 1 ? "item" : "items"}` : balance < 0 ? "Used by the next khata bill" : "Khata is clear"}
      />
      <div className="rounded-xl border bg-card px-4 py-3">
        <p className="text-xs text-muted-foreground">Credit limit</p>
        <p className="tabular mt-0.5 text-lg font-semibold">{limit === null ? "No limit" : formatINR(limit)}</p>
        {used !== null ? (
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted" role="img" aria-label={`${used}% of the limit used`}>
            <div className={cn("h-full rounded-full", used >= 100 ? "bg-destructive" : used >= 80 ? "bg-amber-500" : "bg-emerald-500")} style={{ width: `${used}%` }} />
          </div>
        ) : (
          <p className="mt-0.5 text-xs text-muted-foreground">{limit === 0 ? "No khata allowed" : "Set one from the menu"}</p>
        )}
      </div>
      <StatCard
        label="Oldest unpaid"
        value={oldest ? formatDate(oldest.date) : "-"}
        hint={oldest ? `${Math.max(0, daysBetween(oldest.date, today))} days ago` : undefined}
      />
      <StatCard
        label="Last payment"
        value={summary.last_receipt ? formatINR(Number(summary.last_receipt.amount_paise)) : "-"}
        hint={summary.last_receipt ? formatDate(summary.last_receipt.date) : "None yet"}
      />
    </div>
  );
}

/** Period buttons (links) and a custom range form. */
export function PeriodFilter({ base, active, from, to }: { base: string; active: PeriodKey; from: string; to: string }) {
  const join = base.includes("?") ? "&" : "?";
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <nav aria-label="Statement period" className="flex flex-wrap gap-1 rounded-lg border bg-card p-0.5">
        {PERIODS.map((p) => (
          <Link
            key={p.key}
            href={`${base}${join}p=${p.key}`}
            aria-current={active === p.key ? "page" : undefined}
            className={cn(
              "rounded-md px-2.5 py-1 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              active === p.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {p.label}
          </Link>
        ))}
      </nav>
      <form action={base.split("?")[0]} className="flex flex-wrap items-center gap-1.5 text-sm">
        {base.includes("tab=") ? <input type="hidden" name="tab" value="khata" /> : null}
        <input type="hidden" name="p" value="custom" />
        <label className="sr-only" htmlFor="khata-from">
          From
        </label>
        <input id="khata-from" type="date" name="from" defaultValue={from} className="h-9 rounded-lg border bg-background px-2 text-sm" />
        <span className="text-muted-foreground">to</span>
        <label className="sr-only" htmlFor="khata-to">
          To
        </label>
        <input id="khata-to" type="date" name="to" defaultValue={to} className="h-9 rounded-lg border bg-background px-2 text-sm" />
        <button type="submit" className="h-9 rounded-lg border px-3 font-medium hover:bg-muted">
          Show
        </button>
      </form>
    </div>
  );
}

/** Every entry of the period with a running balance: phone cards, desktop table. */
export function StatementView({ statement }: { statement: Statement }) {
  const rows = statement.rows;
  const isBusiness = !!statement.customer.gstin;
  const bills = rows.filter((r) => r.kind === "bill" || r.kind === "return");
  const taxable = bills.reduce((s, r) => s + Number(r.taxable_paise ?? 0), 0);
  const tax = bills.reduce((s, r) => s + Number(r.tax_paise ?? 0), 0);

  if (rows.length === 0 && statement.opening_paise === 0) {
    return (
      <EmptyState
        icon={BookOpenText}
        title="Nothing in this period"
        description="Khata bills, payments, returns and corrections show here with a running balance. Pick another period above."
      />
    );
  }

  return (
    <>
      {/* Phones */}
      <ol className="grid gap-2 md:hidden" aria-label="Khata entries">
        <li className="flex items-center justify-between rounded-xl border bg-muted/40 px-3 py-2 text-sm">
          <span>Opening on {formatDate(statement.from)}</span>
          <BalanceText paise={Number(statement.opening_paise)} />
        </li>
        {rows.map((row) => {
          const words = describeRow(row);
          const href = rowHref(row);
          const debit = Number(row.debit_paise);
          const credit = Number(row.credit_paise);
          const net = debit - credit;
          const body = (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-[15px] font-semibold">{words.title}</p>
                  <p className="tabular text-xs text-muted-foreground">{formatDate(row.date)}</p>
                </div>
                <div className="shrink-0 text-right">
                  <p className={cn("tabular text-[15px] font-semibold", net > 0 ? "text-amber-700" : net < 0 ? "text-emerald-700" : "")}>
                    {net > 0 ? "+" : net < 0 ? "−" : ""}
                    {formatINR(Math.abs(net))}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Balance <BalanceText paise={Number(row.balance_paise)} />
                  </p>
                </div>
              </div>
              {words.detail ? <p className="mt-1 text-sm text-muted-foreground">{words.detail}</p> : null}
            </>
          );
          return (
            <li key={`${row.kind}-${row.id}`}>
              {href ? (
                <Link href={href} className="block rounded-xl border bg-card px-3 py-2.5 outline-none hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50">
                  {body}
                </Link>
              ) : (
                <div className="rounded-xl border bg-card px-3 py-2.5">{body}</div>
              )}
            </li>
          );
        })}
        <li className="flex items-center justify-between rounded-xl border bg-muted/40 px-3 py-2 text-sm font-semibold">
          <span>Closing on {formatDate(statement.to)}</span>
          <BalanceText paise={Number(statement.closing_paise)} />
        </li>
      </ol>

      {/* Desktop */}
      <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-28">Date</TableHead>
              <TableHead>Details</TableHead>
              <TableHead className="text-right">Owes more (+)</TableHead>
              <TableHead className="text-right">Paid / less (−)</TableHead>
              <TableHead className="text-right">Balance</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow className="bg-muted/30">
              <TableCell className="tabular">{formatDate(statement.from)}</TableCell>
              <TableCell className="font-medium">Opening balance</TableCell>
              <TableCell />
              <TableCell />
              <TableCell className="text-right">
                <BalanceText paise={Number(statement.opening_paise)} />
              </TableCell>
            </TableRow>
            {rows.map((row) => {
              const words = describeRow(row);
              const href = rowHref(row);
              return (
                <TableRow key={`${row.kind}-${row.id}`}>
                  <TableCell className="tabular align-top whitespace-nowrap">{formatDate(row.date)}</TableCell>
                  <TableCell className="max-w-md align-top">
                    {href ? (
                      <Link href={href} className="font-medium text-primary hover:underline">
                        {words.title}
                      </Link>
                    ) : (
                      <span className="font-medium">{words.title}</span>
                    )}
                    {words.detail ? <p className="text-xs whitespace-normal text-muted-foreground">{words.detail}</p> : null}
                  </TableCell>
                  <TableCell className="text-right align-top">
                    <Money paise={Number(row.debit_paise)} />
                  </TableCell>
                  <TableCell className="text-right align-top">
                    <Money paise={Number(row.credit_paise)} className="text-emerald-700" />
                  </TableCell>
                  <TableCell className="text-right align-top">
                    <BalanceText paise={Number(row.balance_paise)} />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
          <TableFooter>
            <TableRow>
              <TableCell />
              <TableCell className="font-semibold">Closing balance on {formatDate(statement.to)}</TableCell>
              <TableCell className="text-right">
                <Money paise={Number(statement.debit_paise)} />
              </TableCell>
              <TableCell className="text-right">
                <Money paise={Number(statement.credit_paise)} />
              </TableCell>
              <TableCell className="text-right">
                <BalanceText paise={Number(statement.closing_paise)} />
              </TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      </div>

      {isBusiness && bills.length ? (
        <p className="mt-3 rounded-xl border bg-card px-4 py-3 text-sm">
          <span className="font-medium">Bills in this period:</span> {rows.filter((r) => r.kind === "bill").length} GST invoices · taxable{" "}
          <span className="tabular">{formatINR(taxable)}</span> · GST <span className="tabular">{formatINR(tax)}</span>. Each bill stays its own tax invoice; the
          PDF lists them for the accounts team.
        </p>
      ) : null}
    </>
  );
}
