import Link from "next/link";
import { Undo2 } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterSelect, Pagination } from "@/components/shared/list-controls";
import { MobileList, MobileListItem } from "@/components/shared/mobile-list";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { PAGE_SIZE, pageParam, param, type SearchParams } from "@/lib/list";
import { formatINR } from "@/lib/money";
import { loadReturns, type ReturnListRow } from "@/lib/purchase-returns/queries";

export const metadata = { title: "Debit notes" };

const VIEW_OPTIONS = [
  { value: "", label: "All debit notes" },
  { value: "open", label: "Waiting for credit note" },
  { value: "return", label: "Goods returned" },
  { value: "shortage", label: "Short supply" },
];

function state(r: ReturnListRow) {
  if (r.status === "cancelled") return <StatusBadge status="cancelled" />;
  return r.matched_at ? <StatusBadge label="Settled" tone="green" /> : <StatusBadge label="Waiting" tone="amber" />;
}

export default async function DebitNotesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("purchases.view");
  const sp = await searchParams;
  const page = pageParam(sp);
  const view = param(sp, "view");
  const { rows, total } = await loadReturns(ctx, {
    page,
    open: view === "open",
    kind: view === "return" || view === "shortage" ? view : "",
  });

  return (
    <>
      <PageHeader
        title="Debit notes"
        description="Goods sent back to suppliers and short supplies claimed. Each stays open until the supplier's credit note comes."
        backHref="/app/purchases"
      />
      <div className="mb-4">
        <FilterSelect param="view" label="Show" options={VIEW_OPTIONS} />
      </div>
      {rows.length === 0 ? (
        <EmptyState
          icon={Undo2}
          title={view === "open" ? "Nothing waiting" : "No debit notes yet"}
          description="Open a posted purchase bill and tap Return goods. A short supply on a bill makes one by itself."
        />
      ) : (
        <>
          <MobileList label="Debit notes">
            {rows.map((r) => (
              <MobileListItem
                key={r.id}
                href={`/app/purchases/returns/${r.id}`}
                title={<span className="tabular">{r.document_number}</span>}
                subtitle={`${r.vendor?.name ?? ""} · ${formatDate(r.return_date)}`}
                value={formatINR(r.total_paise)}
                valueHint={r.kind === "shortage" ? "Short supply" : r.kind === "rate" ? "Rate difference" : "Returned"}
                badges={state(r)}
              />
            ))}
          </MobileList>
          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <table className="w-full text-sm">
              <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 font-medium">Number</th>
                  <th scope="col" className="px-3 py-2 font-medium">Date</th>
                  <th scope="col" className="px-3 py-2 font-medium">Supplier</th>
                  <th scope="col" className="px-3 py-2 font-medium">Their bill</th>
                  <th scope="col" className="px-3 py-2 font-medium">Kind</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Amount</th>
                  <th scope="col" className="px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-muted/40">
                    <td className="tabular px-3 py-2">
                      <Link href={`/app/purchases/returns/${r.id}`} className="font-medium text-primary hover:underline">
                        {r.document_number}
                      </Link>
                    </td>
                    <td className="tabular px-3 py-2 whitespace-nowrap">{formatDate(r.return_date)}</td>
                    <td className="px-3 py-2">{r.vendor?.name ?? ""}</td>
                    <td className="tabular px-3 py-2">{r.bill?.vendor_invoice_number ?? ""}</td>
                    <td className="px-3 py-2">{r.kind === "shortage" ? "Short supply" : r.kind === "rate" ? "Rate difference" : "Returned"}</td>
                    <td className="tabular px-3 py-2 text-right whitespace-nowrap">{formatINR(r.total_paise)}</td>
                    <td className="px-3 py-2">{state(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} />
        </>
      )}
    </>
  );
}
