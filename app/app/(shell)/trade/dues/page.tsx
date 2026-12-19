import Link from "next/link";
import { Banknote } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { DueReceivedButton } from "@/components/trade/due-received";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { param, type SearchParams } from "@/lib/list";
import { formatINR } from "@/lib/money";
import { loadDues, type DueRow } from "@/lib/trade/queries";
import { cn } from "@/lib/utils";

export const metadata = { title: "Finance and bank dues" };

/** What finance companies and banks still owe (EMI loans, bank-funded offers), grouped by who owes it. */
export default async function DuesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("sales.view_all");
  const sp = await searchParams;
  const view = param(sp, "view") === "received" ? "received" : "open";
  const dues = await loadDues(ctx, view);

  const groups = new Map<string, DueRow[]>();
  for (const d of dues) {
    const key = d.partner?.name ?? "Unknown";
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }

  return (
    <>
      <PageHeader backHref="/app/trade" title="Finance and bank dues" description="The finance company's share of EMI bills and bank-funded offers, until they pay you." />
      <nav aria-label="Show" className="mb-4 flex gap-2">
        {(["open", "received"] as const).map((v) => (
          <Link
            key={v}
            href={v === "open" ? "/app/trade/dues" : "/app/trade/dues?view=received"}
            aria-current={view === v ? "page" : undefined}
            className={cn("inline-flex h-10 items-center rounded-full border px-4 text-sm font-medium", view === v ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted")}
          >
            {v === "open" ? "Still to come" : "Received"}
          </Link>
        ))}
      </nav>

      {dues.length === 0 ? (
        <EmptyState icon={Banknote} title={view === "open" ? "Nobody owes you right now" : "Nothing received yet"} description="A bill paid partly by a finance company (EMI) or a bank offer shows here until they pay." />
      ) : (
        <div className="grid gap-4">
          {[...groups].map(([partner, rows]) => {
            const total = rows.reduce((s, r) => s + r.amount_paise, 0);
            const charges = rows.reduce((s, r) => s + (r.charges_paise ?? 0), 0);
            return (
              <section key={partner} aria-label={partner} className="rounded-xl border bg-card p-3 sm:p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-base font-semibold">{partner}</h2>
                  <p className="tabular text-sm font-semibold">
                    {formatINR(total)}
                    {view === "received" && charges > 0 ? <span className="ml-2 text-xs font-normal text-muted-foreground">charges {formatINR(charges)}</span> : null}
                  </p>
                </div>
                <ul className="mt-2 divide-y">
                  {rows.map((d) => (
                    <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                      <div className="min-w-0 flex-1 text-sm">
                        <p>
                          {d.invoice ? (
                            <Link href={`/app/sales/${d.invoice.id}`} className="font-medium underline-offset-4 hover:underline">
                              {d.invoice.invoice_number}
                            </Link>
                          ) : null}{" "}
                          {d.invoice?.customer_name ? `· ${d.invoice.customer_name}` : ""}{" "}
                          <StatusBadge tone={d.kind === "finance" ? "indigo" : "blue"} label={d.kind === "finance" ? "EMI" : "Bank offer"} />
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {formatDate(d.invoice?.invoice_date ?? d.created_at)}
                          {d.reference ? ` · ${d.reference}` : ""}
                          {d.kind === "finance" && d.customer_paid_paise > 0 ? ` · down payment ${formatINR(d.customer_paid_paise)}` : ""}
                          {view === "received" && d.received_on ? ` · received ${formatDate(d.received_on)}` : ""}
                        </p>
                      </div>
                      <p className="tabular text-sm">{formatINR(view === "received" ? (d.received_paise ?? 0) : d.amount_paise)}</p>
                      {view === "open" ? <DueReceivedButton due={{ id: d.id, amountPaise: d.amount_paise, partner, bill: d.invoice?.invoice_number ?? "the bill" }} /> : null}
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
